import crypto from 'node:crypto'
import { db, renderFields, settingsGet, sentToday, isSendablePhone } from './db.js'
import { renderMessage } from './broadcast.js'
import { sendText, emit, isOpen, describeSendError } from './whatsapp.js'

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
 *
 * Safety rules, checked before anything is sent and again while sending:
 *  - nothing starts unless WhatsApp is actually connected;
 *  - a number that cannot be addressed is skipped with a reason instead of being attempted;
 *  - the run stops at the daily ceiling set for this account (settings.maxPerDay);
 *  - one campaign runs at a time;
 *  - delays are randomised inside the configured window, and a run always pauses between
 *    batches.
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
  const counts = db.prepare(`SELECT status, COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? GROUP BY status`).all(id)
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
        (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'failed') AS failed,
        (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'pending') AS pending,
        (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'skipped') AS skipped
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
  return db.prepare(`SELECT * FROM campaign_recipients WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...params)
}

/**
 * Who answered after this campaign went out, and who did not. A reply is any incoming message
 * from that number after the campaign's own send to it, so a person who wrote before the campaign
 * and never again is not counted as having answered it.
 */
export function campaignReplies(id) {
  const campaign = campaignGet(Number(id))
  if (!campaign) return null
  const rows = db
    .prepare(
      `SELECT r.phone, r.name, r.status, r.sent_at AS sentAt, r.created_at AS createdAt,
              (SELECT MIN(m.sent_at) FROM messages m
                WHERE m.chat_phone = r.phone AND m.direction = 'in'
                  AND m.sent_at > IFNULL(r.sent_at, r.created_at)) AS repliedAt
         FROM campaign_recipients r WHERE r.campaign_id = ? ORDER BY r.id`,
    )
    .all(Number(id))
  const sent = rows.filter((r) => r.status === 'sent' || r.status === 'delivered' || r.status === 'read')
  const replied = sent.filter((r) => r.repliedAt)
  const silent = sent.filter((r) => !r.repliedAt)
  return {
    campaign,
    total: sent.length,
    replied: replied.length,
    silent: silent.length,
    repliedPeople: replied.map((r) => ({ phone: r.phone, name: r.name || '', at: r.repliedAt })),
    silentPeople: silent.map((r) => ({ phone: r.phone, name: r.name || '', sentAt: r.sentAt })),
  }
}

/**
 * The follow-up, as a draft and never as a send. It builds a campaign addressed only to the people
 * who were sent the original and did not answer, so he can read the list and the message and
 * decide. Nothing here starts a run.
 */
export function campaignFollowupDraft(id, { message = '', name = '' } = {}) {
  const data = campaignReplies(Number(id))
  if (!data) throw Object.assign(new Error('الحملة مش موجودة.'), { statusCode: 404 })
  const text = String(message || '').trim()
  if (!text) throw Object.assign(new Error('اكتب رسالة المتابعة.'), { statusCode: 400 })
  if (!data.silent) throw Object.assign(new Error('مفيش حد مردّش على الحملة دي، فمفيش متابعة.'), { statusCode: 400 })
  const contacts = db
    .prepare(
      `SELECT c.id FROM contacts c JOIN campaign_recipients r ON r.contact_id = c.id
        WHERE r.campaign_id = ? AND r.status IN ('sent','delivered','read')
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.chat_phone = r.phone AND m.direction = 'in' AND m.sent_at > IFNULL(r.sent_at, r.created_at))`,
    )
    .all(Number(id))
    .map((r) => r.id)
  const campaign = campaignCreate({
    name: name || `متابعة: ${data.campaign.name}`,
    message: text,
    recipients: contacts,
    status: 'draft',
  })
  return { campaign, recipients: contacts.length, silent: data.silent }
}

/* -------------------------------------------------------------- readiness */

/**
 * Everything that decides whether a run is safe to start, in one place, so the screen can show
 * it before the button is pressed and the engine can enforce it when it is.
 */
export function readiness({ recipients = [], campaignId = null, batchSize = 5, batchPauseSec = 60, delayMin = 8, delayMax = 20, dryRun = false } = {}) {
  const settings = settingsGet()
  const usable = recipients.filter((r) => isSendablePhone(r.phone ?? r.number))
  const invalid = recipients.length - usable.length
  const sent = sentToday()
  const cap = Math.max(1, Number(settings.maxPerDay) || 200)
  const left = Math.max(0, cap - sent)
  const busy = campaignId ? [...running.keys()].some((id) => id !== Number(campaignId)) : running.size > 0

  const blocking = []
  const warnings = []

  if (!dryRun && !isOpen()) {
    blocking.push({ code: 'not-connected', text: 'واتساب مش متصل. امسح كود الـ QR من شاشة الحساب الأول.' })
  }
  if (!usable.length) {
    blocking.push({
      code: 'no-recipients',
      text: invalid ? `مفيش أرقام صالحة للإرسال (${invalid} رقم مش بكود الدولة).` : 'مفيش مستلمين متحددين.',
    })
  }
  if (busy) {
    blocking.push({ code: 'busy', text: 'فيه حملة شغالة دلوقتي. استنى تخلص أو أوقفها.' })
  }
  if (!dryRun && left <= 0) {
    blocking.push({ code: 'daily-cap', text: `وصلت الحد اليومي (${cap} رسالة). بكرة تقدر تكمل.` })
  }

  if (invalid) warnings.push({ code: 'invalid', text: `${invalid} رقم مش بصيغة دولية وهيتخطى.` })
  if (!dryRun && usable.length > left) {
    warnings.push({ code: 'daily-cap-partial', text: `هيتبعت ${left} بس النهاردة (الحد اليومي ${cap})، والباقي يفضل مستني.` })
  }
  if (usable.length > 100) warnings.push({ code: 'large', text: `${usable.length} رسالة في الطلب. الأفضل تقسيمها على أكتر من يوم.` })
  if (Number(delayMin) < 5) warnings.push({ code: 'fast-delay', text: 'الفاصل أقل من 5 ثواني، وده أسرع من المعتاد.' })
  if (Number(batchSize) > 20) warnings.push({ code: 'big-batch', text: `دفعة من ${batchSize} رسالة ورا بعض.` })
  if (Number(batchPauseSec) < 30) warnings.push({ code: 'short-pause', text: 'الاستراحة بين الدفعات أقل من 30 ثانية.' })

  return {
    ok: blocking.length === 0,
    blocking,
    warnings,
    counts: {
      total: recipients.length,
      ready: Math.min(usable.length, dryRun ? usable.length : left),
      usable: usable.length,
      invalid,
    },
    daily: { sent, cap, left },
    // Only what the preview needs. Handing the whole settings object back put the lock hash in a
    // response that two routes pass straight to the page.
    settings: {
      maxPerDay: settings.maxPerDay,
      batchSize: settings.batchSize,
      batchPauseSec: settings.batchPauseSec,
      delayMin: settings.delayMin,
      delayMax: settings.delayMax,
    },
  }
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

/**
 * A contact can be marked Do Not Contact after it was queued. That must stop the message, so the
 * pending rows whose contact is DNC now are closed as skipped with the reason, and the claim
 * query below never picks one up.
 */
function skipNewlyBlocked(campaignId) {
  const rows = db
    .prepare(
      `SELECT r.id FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id
       WHERE r.campaign_id = ? AND r.status = 'pending' AND c.dnc = 1`,
    )
    .all(campaignId)
  for (const row of rows) {
    db.prepare(`UPDATE campaign_recipients SET status = 'skipped', error = ?, updated_at = ? WHERE id = ? AND status = 'pending'`).run(
      'الرقم في Do Not Contact',
      now(),
      row.id,
    )
  }
  return rows.length
}

/** The next row a rehearsal would send to, without touching it. */
function peekNext(campaignId) {
  return (
    db
      .prepare(
        `SELECT r.* FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id
         WHERE r.campaign_id = ? AND r.status = 'pending' AND c.dnc = 0 ORDER BY r.id LIMIT 1`,
      )
      .get(campaignId) || null
  )
}

function claimNext(campaignId) {
  const next = db
    .prepare(
      `SELECT r.* FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id
       WHERE r.campaign_id = ? AND r.status = 'pending' AND c.dnc = 0 ORDER BY r.id LIMIT 1`,
    )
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

  const pendingRows = db.prepare(`SELECT phone FROM campaign_recipients WHERE campaign_id = ? AND status = 'pending'`).all(id)
  const check = readiness({
    recipients: pendingRows.map((r) => ({ phone: r.phone })),
    campaignId: id,
    batchSize: campaign.batch_size,
    batchPauseSec: campaign.batch_pause_sec,
    delayMin: campaign.delay_min,
    delayMax: campaign.delay_max,
    dryRun,
  })
  if (!check.ok) {
    const err = new Error(check.blocking.map((b) => b.text).join(' '))
    err.statusCode = 409
    err.blocking = check.blocking
    throw err
  }

  const control = { stop: false, pause: false, dryRun }
  running.set(Number(id), control)
  // A rehearsal does not change the campaign itself: it keeps its status and its started_at, so a
  // test run cannot leave a real campaign looking started or paused.
  const before = dryRun ? campaignGet(id) : null
  if (!dryRun) {
    db.prepare(`UPDATE campaigns SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?, last_error = NULL WHERE id = ?`).run(now(), now(), id)
    emit('campaign', { id: Number(id), status: 'running' })
  }

  const settings = settingsGet()
  const cap = Math.max(1, Number(settings.maxPerDay) || 200)
  let sentThisRun = 0
  let sentInBatch = 0
  let stoppedByCap = false
  // A rehearsal walks a copy of the queue taken once, at the start. Claiming rows one at a time and
  // putting them back made it process a single recipient and stop.
  const rehearsal = dryRun
    ? db
        .prepare(
          `SELECT r.* FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id
            WHERE r.campaign_id = ? AND r.status = 'pending' AND c.dnc = 0 ORDER BY r.id`,
        )
        .all(Number(id))
    : null
  let rehearsalAt = 0

  try {
    for (;;) {
      if (control.stop) break
      if (control.pause) {
        db.prepare(`UPDATE campaigns SET status = 'paused', updated_at = ? WHERE id = ?`).run(now(), id)
        emit('campaign', { id: Number(id), status: 'paused' })
        return { paused: true }
      }
      if (!dryRun && sentToday() >= cap) {
        stoppedByCap = true
        break
      }

      if (!dryRun) skipNewlyBlocked(id)
      // A rehearsal never claims and never writes: claiming sets the row to processing, and taking
      // it back would race with the real run.
      const row = dryRun ? rehearsal[rehearsalAt++] || null : claimNext(id)
      if (!row) break

      const contact = { name: row.name, number: row.phone, fields: renderFields(row.contact_id) }
      const { text, missing } = renderMessage(campaign.message, contact)

      if (!isSendablePhone(row.phone)) {
        // Not attempted at all: a number without a country code has no WhatsApp address, and
        // saying "sent" is what used to make a message vanish while the log showed success. A
        // rehearsal only counts it, it does not touch the row.
        if (dryRun) continue
        db.prepare(`UPDATE campaign_recipients SET status = 'skipped', error = ?, rendered = ?, updated_at = ? WHERE id = ?`).run(
          'الرقم مش بصيغة دولية (لازم كود الدولة)',
          text,
          now(),
          row.id,
        )
        emit('campaign', { id: Number(id), status: 'running', ...campaignGet(id) })
        continue
      }

      try {
        if (dryRun) {
          // A rehearsal must leave the queue exactly as it was: marking the rows sent used to empty
          // the campaign, inflate the daily counter and make the real run send nothing. The row was
          // claimed a moment ago, so it goes back to pending, not to sent.
          await sleep(80)
          sentThisRun += 1
          continue
        }
        // sendText resolves the jid through the socket itself; a bare phone number is enough.
        await sendText(row.phone, text)
        db.prepare(`UPDATE campaign_recipients SET status = 'sent', rendered = ?, error = NULL, sent_at = ?, updated_at = ? WHERE id = ?`).run(
          text,
          now(),
          now(),
          row.id,
        )
        sentThisRun += 1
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
        await sleep(dryRun ? 200 : Math.max(1, campaign.batch_pause_sec) * 1000)
      } else {
        await sleep(dryRun ? 60 : randomDelay(campaign.delay_min, campaign.delay_max))
      }
    }

    if (!dryRun) skipNewlyBlocked(id)
    const remaining = db.prepare(`SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? AND status IN ('pending','processing')`).get(id).n
    const finalStatus = control.stop ? 'cancelled' : remaining ? 'paused' : 'completed'
    db.prepare(`UPDATE campaigns SET status = ?, finished_at = ?, last_error = ?, updated_at = ? WHERE id = ?`).run(
      finalStatus,
      remaining ? null : now(),
      stoppedByCap ? `وصلت الحد اليومي (${cap} رسالة). الباقي مستني بكرة.` : null,
      now(),
      id,
    )
    if (dryRun && before) {
      db.prepare(`UPDATE campaigns SET status = ?, started_at = ?, finished_at = ?, last_error = ?, updated_at = ? WHERE id = ?`).run(
        before.status,
        before.startedAt || null,
        before.finishedAt || null,
        before.lastError || null,
        now(),
        id,
      )
      emit('campaign', { id: Number(id), status: before.status, ...campaignGet(id) })
      return { status: 'rehearsed', sent: sentThisRun, stoppedByCap: false, campaign: campaignGet(id) }
    }
    emit('campaign', { id: Number(id), status: finalStatus, ...campaignGet(id) })
    return { status: finalStatus, sent: sentThisRun, stoppedByCap, campaign: campaignGet(id) }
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

/**
 * Requeues failures that are worth another try. A number that is not on WhatsApp is not one of
 * them: retrying it only burns the account. Two attempts is the ceiling.
 */
export function retryFailed(id) {
  const res = db
    .prepare(
      `UPDATE campaign_recipients SET status = 'pending', error = NULL, updated_at = ?
       WHERE campaign_id = ? AND status = 'failed' AND attempts < 2`,
    )
    .run(now(), id)
  return { requeued: res.changes }
}

/**
 * Starts a campaign and answers at once. The run itself can take an hour, and an HTTP request
 * that waited for it would hit the request timeout and look like a failure while the messages
 * were going out. Everything that can block is checked here, before anything is sent.
 */
export async function startCampaign(id, { dryRun = false } = {}) {
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id)
  if (!campaign) throw Object.assign(new Error('الحملة مش موجودة.'), { statusCode: 404 })
  if (running.has(Number(id))) throw Object.assign(new Error('الحملة شغالة بالفعل.'), { statusCode: 409 })
  const pending = db.prepare(`SELECT phone FROM campaign_recipients WHERE campaign_id = ? AND status = 'pending'`).all(id)
  const check = readiness({
    recipients: pending,
    campaignId: id,
    batchSize: campaign.batch_size,
    batchPauseSec: campaign.batch_pause_sec,
    delayMin: campaign.delay_min,
    delayMax: campaign.delay_max,
    dryRun,
  })
  if (!check.ok) {
    const err = new Error(check.blocking.map((b) => b.text).join(' '))
    err.statusCode = 409
    err.blocking = check.blocking
    throw err
  }
  runCampaign(id, { dryRun }).catch((err) => {
    console.error(`[campaign ${id}] stopped: ${err?.message || err}`)
    try {
      db.prepare(`UPDATE campaigns SET status = 'paused', last_error = ?, updated_at = ? WHERE id = ?`).run(String(err?.message || err), now(), id)
    } catch {
      /* the account may have been closed mid-run */
    }
  })
  return { started: true, campaign: campaignGet(id) }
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

export function stopScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer)
  schedulerTimer = null
}
