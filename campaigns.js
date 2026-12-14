import crypto from 'node:crypto'
import { db, renderFields } from './db.js'
import { renderMessage } from './broadcast.js'
import { sendText, sendImage, emit, isOpen, describeSendError } from './whatsapp.js'

/**
 * Campaign engine.
 *
 * The no-double-send guarantee comes from the database, not from memory:
 *  - (campaign_id, contact_id) is unique, so a contact can never be queued twice in a campaign.
 *  - a recipient is claimed with a conditional UPDATE (pending -> processing); only the
 *    winner of that update is allowed to send.
 *  - if the process dies while a recipient is 'processing', on the next boot it is marked
 *    'failed' with "interrupted", never re-sent automatically. Losing one message is
 *    acceptable; sending it twice is not.
 */

const now = () => new Date().toISOString()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const randomDelay = (min, max) => {
  const lo = Math.max(500, Number(min) * 1000 || 8000)
  const hi = Math.max(lo, Number(max) * 1000 || lo)
  return Math.round(lo + Math.random() * (hi - lo))
}

const running = new Map() // campaignId -> { stop: bool, pause: bool, dryRun: bool }

export function activeCampaignIds() {
  return [...running.keys()]
}

export function isRunning(id) {
  return running.has(Number(id))
}

/* ------------------------------------------------------------------ CRUD */

export function campaignCreate({ name, message = '', templateId = null, recipients = [], batchSize = 5, batchPauseSec = 60, delayMin = 8, delayMax = 20, scheduledAt = null, status = 'draft' }) {
  const ts = now()
  const info = db
    .prepare(
      `INSERT INTO campaigns (name, message, template_id, status, batch_size, batch_pause_sec, delay_min, delay_max, scheduled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(String(name || '').trim() || 'حملة بدون اسم', message, templateId, status, batchSize, batchPauseSec, delayMin, delayMax, scheduledAt, ts, ts)
  const id = Number(info.lastInsertRowid)
  addRecipients(id, recipients)
  return campaignGet(id)
}

export function addRecipients(campaignId, contactIds = []) {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO campaign_recipients (campaign_id, contact_id, phone, name, status, op_id, created_at, updated_at)
     SELECT ?, c.id, c.phone, c.name, 'pending', ?, ?, ? FROM contacts c WHERE c.id = ? AND c.dnc = 0`,
  )
  const ts = now()
  let added = 0
  for (const contactId of contactIds) {
    const opId = `cmp${campaignId}-c${contactId}-${crypto.randomBytes(4).toString('hex')}`
    const res = stmt.run(campaignId, opId, ts, ts, contactId)
    added += res.changes
  }
  return added
}

export function campaignGet(id) {
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id)
  if (!campaign) return null
  const counts = db
    .prepare(
      `SELECT status, COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? GROUP BY status`,
    )
    .all(id)
  const byStatus = Object.fromEntries(counts.map((r) => [r.status, r.n]))
  const total = counts.reduce((sum, r) => sum + r.n, 0)
  return { ...campaign, counts: { total, ...byStatus } }
}

export function campaignsList() {
  return db
    .prepare(
      `SELECT c.*,
        (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id) AS total,
        (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'sent') AS sent,
        (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'failed') AS failed
       FROM campaigns c ORDER BY c.created_at DESC`,
    )
    .all()
}

export function campaignUpdate(id, patch = {}) {
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id)
  if (!c) return null
  const fields = ['name', 'message', 'batch_size', 'batch_pause_sec', 'delay_min', 'delay_max', 'scheduled_at', 'status']
  const map = { batchSize: 'batch_size', batchPauseSec: 'batch_pause_sec', delayMin: 'delay_min', delayMax: 'delay_max', scheduledAt: 'scheduled_at' }
  const sets = []
  const params = []
  for (const [key, value] of Object.entries(patch)) {
    const column = map[key] || (fields.includes(key) ? key : null)
    if (!column) continue
    sets.push(`${column} = ?`)
    params.push(value)
  }
  if (!sets.length) return campaignGet(id)
  sets.push('updated_at = ?')
  params.push(now(), id)
  db.prepare(`UPDATE campaigns SET ${sets.join(', ')} WHERE id = ?`).run(...params)
  return campaignGet(id)
}

export function campaignDelete(id) {
  return db.prepare('DELETE FROM campaigns WHERE id = ?').run(id).changes > 0
}

export function campaignRecipients(id, { status = '', q = '', limit = 500 } = {}) {
  const where = ['campaign_id = ?']
  const params = [id]
  if (status) {
    where.push('status = ?')
    params.push(status)
  }
  if (q) {
    where.push('(name LIKE ? OR phone LIKE ?)')
    params.push(`%${q}%`, `%${q}%`)
  }
  params.push(limit)
  return db
    .prepare(`SELECT * FROM campaign_recipients WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`)
    .all(...params)
}

/* ---------------------------------------------------------------- engine */

/** On boot: anything left mid-flight is not retried automatically. */
export function recoverInterrupted() {
  const ts = now()
  const res = db
    .prepare(
      `UPDATE campaign_recipients SET status = 'failed', error = 'اتقطع في نص الإرسال — مش هتتبعت تلقائيًا', updated_at = ?
       WHERE status = 'processing'`,
    )
    .run(ts)
  const campaigns = db.prepare(`SELECT id FROM campaigns WHERE status = 'running'`).all()
  for (const c of campaigns) {
    db.prepare(`UPDATE campaigns SET status = 'paused', updated_at = ? WHERE id = ?`).run(ts, c.id)
  }
  return { interrupted: res.changes, campaigns: campaigns.length }
}

function claimNext(campaignId) {
  const next = db
    .prepare(`SELECT * FROM campaign_recipients WHERE campaign_id = ? AND status = 'pending' ORDER BY id LIMIT 1`)
    .get(campaignId)
  if (!next) return null
  const claimed = db
    .prepare(`UPDATE campaign_recipients SET status = 'processing', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'`)
    .run(now(), next.id)
  if (claimed.changes !== 1) return null
  return db.prepare('SELECT * FROM campaign_recipients WHERE id = ?').get(next.id)
}

export async function runCampaign(id, { dryRun = false } = {}) {
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id)
  if (!campaign) throw Object.assign(new Error('الحملة مش موجودة.'), { statusCode: 404 })
  if (running.has(Number(id))) throw Object.assign(new Error('الحملة شغالة بالفعل.'), { statusCode: 409 })
  if (!dryRun && !isOpen()) throw Object.assign(new Error('واتساب مش متصل.'), { statusCode: 409 })

  const control = { stop: false, pause: false, dryRun }
  running.set(Number(id), control)
  db.prepare(`UPDATE campaigns SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?, last_error = NULL WHERE id = ?`).run(now(), now(), id)
  emit('campaign', { id: Number(id), status: 'running' })

  let sentInBatch = 0
  try {
    for (;;) {
      if (control.stop) break
      if (control.pause) {
        db.prepare(`UPDATE campaigns SET status = 'paused', updated_at = ? WHERE id = ?`).run(now(), id)
        emit('campaign', { id: Number(id), status: 'paused' })
        return { paused: true }
      }

      const row = claimNext(id)
      if (!row) break

      const contact = { name: row.name, number: row.phone, fields: renderFields(row.contact_id) }
      const { text, missing } = renderMessage(campaign.message, contact)

      try {
        if (dryRun) {
          await sleep(80)
        } else {
          // sendText resolves the jid through the socket itself; a bare phone number is enough.
          await sendText(row.phone, text)
        }
        db.prepare(`UPDATE campaign_recipients SET status = 'sent', rendered = ?, error = NULL, sent_at = ?, updated_at = ? WHERE id = ?`).run(
          text,
          now(),
          now(),
          row.id,
        )
      } catch (err) {
        const detail = describeSendError(err)
        console.log(`[campaign] send to ${row.phone} failed: ${detail.message} | jid=${detail.usedJid || '-'} | status=${detail.statusCode} | data=${detail.data}`)
        db.prepare(`UPDATE campaign_recipients SET status = 'failed', error = ?, rendered = ?, updated_at = ? WHERE id = ?`).run(
          detail.usedJid ? `${detail.message} [jid: ${detail.usedJid}]` : String(detail.message),
          text,
          now(),
          row.id,
        )
      }

      emit('campaign', { id: Number(id), status: 'running', ...campaignGet(id) })
      sentInBatch += 1

      const more = db.prepare(`SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? AND status = 'pending'`).get(id).n
      if (!more) break

      if (sentInBatch >= campaign.batch_size) {
        sentInBatch = 0
        await sleep(Math.max(1, campaign.batch_pause_sec) * 1000)
      } else {
        await sleep(dryRun ? 60 : randomDelay(campaign.delay_min, campaign.delay_max))
      }
    }

    const remaining = db.prepare(`SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? AND status IN ('pending','processing')`).get(id).n
    const finalStatus = control.stop ? 'cancelled' : remaining ? 'paused' : 'completed'
    db.prepare(`UPDATE campaigns SET status = ?, finished_at = ?, updated_at = ? WHERE id = ?`).run(finalStatus, now(), now(), id)
    emit('campaign', { id: Number(id), status: finalStatus, ...campaignGet(id) })
    return { status: finalStatus, campaign: campaignGet(id) }
  } catch (err) {
    db.prepare(`UPDATE campaigns SET status = 'paused', last_error = ?, updated_at = ? WHERE id = ?`).run(String(err?.message || err), now(), id)
    throw err
  } finally {
    running.delete(Number(id))
  }
}

export function pauseCampaign(id) {
  const control = running.get(Number(id))
  if (control) control.pause = true
  db.prepare(`UPDATE campaigns SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'running'`).run(now(), id)
  return campaignGet(id)
}

export function stopCampaign(id) {
  const control = running.get(Number(id))
  if (control) control.stop = true
  db.prepare(`UPDATE campaign_recipients SET status = 'cancelled', updated_at = ? WHERE campaign_id = ? AND status = 'pending'`).run(now(), id)
  db.prepare(`UPDATE campaigns SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(now(), id)
  return campaignGet(id)
}

/** Retry only failures that never reached the platform (interrupted claims). */
export function retryFailed(id) {
  const res = db
    .prepare(`UPDATE campaign_recipients SET status = 'pending', error = NULL, updated_at = ? WHERE campaign_id = ? AND status = 'failed'`)
    .run(now(), id)
  return { requeued: res.changes }
}

/* ------------------------------------------------------------- scheduler */

let schedulerTimer = null

export function startScheduler() {
  if (schedulerTimer) return
  schedulerTimer = setInterval(() => {
    try {
      const due = db
        .prepare(`SELECT * FROM campaigns WHERE status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ?`)
        .all(now())
      for (const c of due) {
        runCampaign(c.id).catch((err) => {
          db.prepare(`UPDATE campaigns SET status = 'paused', last_error = ?, updated_at = ? WHERE id = ?`).run(String(err?.message || err), now(), c.id)
        })
      }
    } catch {
      /* keep the timer alive */
    }
  }, 30000)
  schedulerTimer.unref?.()
}
