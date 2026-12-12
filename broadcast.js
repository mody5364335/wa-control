import { sendText, sendImage, emit, contactsByJids } from './whatsapp.js'

export const run = {
  active: false,
  total: 0,
  index: 0,
  sent: 0,
  failed: 0,
  current: null,
  startedAt: null,
  finishedAt: null,
  aborted: false,
  results: [],
}

let stopRequested = false

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function randomDelay(min, max) {
  const lo = Math.max(1000, Number(min) || 8000)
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
    total: run.total,
    index: run.index,
    sent: run.sent,
    failed: run.failed,
    current: run.current,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    aborted: run.aborted,
    results: run.results.slice(-200),
  }
}

/**
 * Sends one message to each recipient, one at a time, with a random pause
 * between them. Never fires in parallel: parallel sends are the fastest way
 * to get a number flagged.
 */
export async function start({ recipients, message, image = null, delayMin = 8000, delayMax = 20000 }) {
  if (run.active) {
    const err = new Error('A broadcast is already running. Stop it first.')
    err.statusCode = 409
    throw err
  }
  const list = contactsByJids(recipients)
  if (!list.length) {
    const err = new Error('No valid recipients selected.')
    err.statusCode = 400
    throw err
  }

  Object.assign(run, {
    active: true,
    total: list.length,
    index: 0,
    sent: 0,
    failed: 0,
    current: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    aborted: false,
    results: [],
  })
  stopRequested = false
  emit('broadcast', summary())

  // Kick the loop off without holding the HTTP request open.
  ;(async () => {
    for (const r of list) {
      if (stopRequested) {
        run.aborted = true
        break
      }
      run.index += 1
      run.current = { jid: r.jid, name: r.name }
      emit('broadcast', summary())
      try {
        if (image) await sendImage(r.jid, image, message)
        else await sendText(r.jid, message)
        run.sent += 1
        run.results.push({ jid: r.jid, name: r.name, ok: true, at: new Date().toISOString() })
      } catch (err) {
        run.failed += 1
        run.results.push({ jid: r.jid, name: r.name, ok: false, error: String(err?.message || err), at: new Date().toISOString() })
      }
      emit('broadcast', summary())
      if (run.index < run.total && !stopRequested) await sleep(randomDelay(delayMin, delayMax))
    }
    run.active = false
    run.current = null
    run.finishedAt = new Date().toISOString()
    emit('broadcast', summary())
  })()

  return { started: true, total: run.total }
}
