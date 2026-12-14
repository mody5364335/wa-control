import { sendOne, describeSendError, emit } from './whatsapp.js'
import { sentToday, settingsGet } from './db.js'

/**
 * Placeholders: {name}, {phone}, and one per spreadsheet column letter ({A}, {B}, ...).
 * The reversed form }A{ (what RTL typing often produces) is accepted too.
 */
const TOKEN = /\}\s*([A-Za-z]{1,3}|name|phone|number)\s*\{|\{\s*([A-Za-z]{1,3}|name|phone|number)\s*\}/g

export function renderMessage(body, contact) {
  const fields = contact?.fields || {}
  const missing = new Set()
  const text = String(body || '').replace(TOKEN, (match, left, right) => {
    const key = (left || right).toLowerCase()
    if (key === 'name') return contact?.name || ''
    if (key === 'phone' || key === 'number') return contact?.number || ''
    const value = fields[left || right] ?? fields[(left || right).toUpperCase()]
    if (value === undefined || value === '') {
      missing.add((left || right).toUpperCase())
      return ''
    }
    return String(value)
  })
  return { text, missing: [...missing] }
}

export function findPlaceholders(body) {
  const found = new Set()
  for (const match of String(body || '').matchAll(TOKEN)) {
    found.add((match[1] || match[2]).toLowerCase())
  }
  return [...found]
}

export const run = {
  active: false,
  dryRun: false,
  total: 0,
  index: 0,
  sent: 0,
  failed: 0,
  batchIndex: 0,
  batchCount: 0,
  batchSize: 0,
  current: null,
  waitingUntil: null,
  startedAt: null,
  finishedAt: null,
  aborted: false,
  stopReason: null,
  results: [],
}

let stopRequested = false

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const randomDelay = (min, max) => {
  const lo = Math.max(500, Number(min) || 8000)
  const hi = Math.max(lo, Number(max) || lo)
  return Math.round(lo + Math.random() * (hi - lo))
}

export function stop() {
  if (!run.active) return false
  stopRequested = true
  return true
}

export function summary() {
  return {
    active: run.active,
    dryRun: run.dryRun,
    total: run.total,
    index: run.index,
    sent: run.sent,
    failed: run.failed,
    batchIndex: run.batchIndex,
    batchCount: run.batchCount,
    batchSize: run.batchSize,
    current: run.current,
    waitingUntil: run.waitingUntil,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    aborted: run.aborted,
    stopReason: run.stopReason,
    results: run.results.slice(-300),
  }
}

function chunk(list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/**
 * Sends one message per recipient, in batches: a batch of N, a pause, the next
 * batch. Never in parallel. dryRun walks the same batches and reports what it
 * would have sent, without touching WhatsApp.
 */
export async function start({ recipients, message, image = null, batchSize = 5, batchPauseSec = 60, delayMin = 8000, delayMax = 20000, dryRun = false }) {
  if (run.active) {
    const err = new Error('فيه إرسال شغال بالفعل. أوقفه الأول.')
    err.statusCode = 409
    throw err
  }
  if (!recipients?.length) {
    const err = new Error('مفيش مستلمين متحددين.')
    err.statusCode = 400
    throw err
  }
  if (!String(message || '').trim() && !image) {
    const err = new Error('اكتب رسالة الأول.')
    err.statusCode = 400
    throw err
  }

  const size = Math.max(1, Math.min(Number(batchSize) || 5, 100))
  const batches = chunk(recipients, size)
  // The same ceiling a campaign obeys: one number, one day, however the messages are sent.
  const cap = Math.max(1, Number(settingsGet().maxPerDay) || 500)

  Object.assign(run, {
    active: true,
    dryRun: !!dryRun,
    total: recipients.length,
    index: 0,
    sent: 0,
    failed: 0,
    batchIndex: 0,
    batchCount: batches.length,
    batchSize: size,
    current: null,
    waitingUntil: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    aborted: false,
    stopReason: null,
    results: [],
  })
  stopRequested = false
  emit('send', summary())

  ;(async () => {
    try {
      for (let b = 0; b < batches.length; b += 1) {
        if (stopRequested) {
          run.aborted = true
          break
        }
        run.batchIndex = b + 1
        emit('send', summary())

        for (const r of batches[b]) {
          if (stopRequested) {
            run.aborted = true
            break
          }
          if (!dryRun && sentToday() >= cap) {
            run.aborted = true
            run.stopReason = 'daily-cap'
            run.results.push({
              jid: r.jid,
              name: r.name,
              ok: false,
              error: `وصلت الحد اليومي (${cap} رسالة). الباقي مستني بكرة.`,
              at: new Date().toISOString(),
            })
            run.failed += 0
            emit('send', summary())
            break
          }
          const { text, missing } = renderMessage(message, r)
          run.index += 1
          run.current = { jid: r.jid, name: r.name }
          emit('send', summary())

          if (r.invalid) {
            // A local number has no WhatsApp address. Saying "sent" here is what made a message
            // vanish with the UI reporting success.
            run.failed += 1
            run.results.push({
              jid: r.jid,
              name: r.name,
              ok: false,
              error: 'الرقم مش بصيغة دولية (لازم كود الدولة). عدّله من شاشة جهات الاتصال.',
              at: new Date().toISOString(),
            })
          } else if (dryRun) {
            await sleep(120)
            run.sent += 1
            run.results.push({ jid: r.jid, name: r.name, ok: true, dryRun: true, text, missing, at: new Date().toISOString() })
          } else {
            try {
              // sendOne resolves the recipient through the socket and reports which jid form it
              // actually used; a failure carries the whole error, not just its message.
              const { target } = await sendOne({ to: r.jid, text, image })
              run.sent += 1
              run.results.push({
                jid: r.jid,
                name: r.name,
                ok: true,
                sentTo: target.usedJid,
                form: target.form,
                attempt: target.attempt,
                text,
                missing,
                at: new Date().toISOString(),
              })
            } catch (err) {
              run.failed += 1
              const detail = describeSendError(err)
              // The log file is what gets sent to us when something fails on the phone, so the
              // whole error goes there as well as into the run results.
              console.log(
                `[send] FAILED ${r.jid} -> ${detail.usedJid || '(not resolved)'} | ${detail.message} | status=${detail.statusCode} | wsOpen=${detail.wsOpen} | registered=${detail.registered} | data=${detail.data}`,
              )
              run.results.push({
                jid: r.jid,
                name: r.name,
                ok: false,
                error: detail.message,
                text,
                missing,
                detail,
                at: new Date().toISOString(),
              })
            }
          }
          emit('send', summary())

          const isLastInBatch = batches[b][batches[b].length - 1] === r
          if (!isLastInBatch && !stopRequested) await sleep(dryRun ? 120 : randomDelay(delayMin, delayMax))
        }

        const hasNext = b < batches.length - 1
        if (hasNext && !stopRequested) {
          const pauseMs = dryRun ? 400 : Math.max(1, Number(batchPauseSec) || 60) * 1000
          run.waitingUntil = new Date(Date.now() + pauseMs).toISOString()
          emit('send', summary())
          await sleep(pauseMs)
          run.waitingUntil = null
        }
      }
    } finally {
      run.active = false
      run.current = null
      run.waitingUntil = null
      run.finishedAt = new Date().toISOString()
      emit('send', summary())
    }
  })()

  return { started: true, total: run.total, batchCount: batches.length, batchSize: size }
}
