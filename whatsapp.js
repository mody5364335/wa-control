import * as baileys from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import fs from 'node:fs'
import path from 'node:path'
import fs2 from 'node:fs'
import { DATA_DIR, upsertWhatsAppContacts, db } from './db.js'

const makeWASocket = baileys.makeWASocket || baileys.default
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys

const AUTH_DIR = path.join(DATA_DIR, 'auth')
const ensureDataDir = () => fs2.mkdirSync(DATA_DIR, { recursive: true })
const jidNumber = (jid) => String(jid || '').split('@')[0].split(':')[0]
const contactCount = () => db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n
const logger = pino({ level: process.env.WA_LOG_LEVEL || 'silent' })

export const state = {
  status: 'idle', // idle | connecting | qr | open | closed | logged-out
  qr: null,
  pairingCode: null,
  me: null,
  error: null,
  connectedAt: null,
}

let sock = null
let starting = false
let reconnecting = false
const listeners = new Set()

export function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function emit(type, data = {}) {
  const payload = { type, data, at: new Date().toISOString() }
  for (const fn of listeners) {
    try {
      fn(payload)
    } catch {
      /* a dead SSE client must not break the app */
    }
  }
}

export function snapshot() {
  return {
    status: state.status,
    qr: state.qr,
    pairingCode: state.pairingCode,
    me: state.me,
    error: state.error,
    connectedAt: state.connectedAt,
    contactCount: contactCount(),
  }
}

function setState(patch) {
  Object.assign(state, patch)
  emit('status', snapshot())
}

function onContacts(list) {
  const changed = upsertWhatsAppContacts(list)
  if (changed) emit('contacts', { count: contactCount() })
}

export function hasSession() {
  try {
    return fs.existsSync(path.join(AUTH_DIR, 'creds.json'))
  } catch {
    return false
  }
}

function clearAuth() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

export async function connect() {
  if (starting) return snapshot()
  if (sock && ['open', 'connecting', 'qr'].includes(state.status)) return snapshot()

  starting = true
  ensureDataDir()
  try {
    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    // This is a real HTTP call to WhatsApp and axios has no default timeout: if it hangs, the
    // POST /api/connect that triggered it never answers, which the phone shows as "Load failed".
    const version = (await withTimeout(fetchLatestBaileysVersion(), 6000, 'جلب إصدار واتساب').catch(() => ({}))).version

    sock = makeWASocket({
      version,
      auth: authState,
      logger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    })

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update || {}

      if (qr) {
        try {
          const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 })
          setState({ status: 'qr', qr: dataUrl, pairingCode: null, error: null })
        } catch (err) {
          setState({ status: 'qr', error: String(err?.message || err) })
        }
      }

      if (connection === 'open') {
        const user = sock.user || {}
        setState({
          status: 'open',
          qr: null,
          pairingCode: null,
          error: null,
          connectedAt: new Date().toISOString(),
          me: { id: user.id, number: jidNumber(user.id), name: user.name || user.verifiedName || '' },
        })
        sock
          .groupFetchAllParticipating()
          .then((groups) => onContacts(Object.values(groups || {}).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
          .catch(() => {})
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode
        const loggedOut = code === DisconnectReason.loggedOut
        setState({
          status: loggedOut ? 'logged-out' : 'closed',
          qr: null,
          me: null,
          pairingCode: null,
          connectedAt: null,
          error: loggedOut ? 'الجلسة اتقفلت من الموبايل.' : lastDisconnect?.error?.message || null,
        })
        sock = null
        if (loggedOut) {
          clearAuth()
        } else if (!reconnecting) {
          reconnecting = true
          setTimeout(() => {
            reconnecting = false
            connect().catch(() => {})
          }, 3000)
        }
      }
    })

    sock.ev.on('contacts.upsert', onContacts)
    sock.ev.on('contacts.update', onContacts)
    sock.ev.on('groups.upsert', (groups) => onContacts((groups || []).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
    sock.ev.on('groups.update', (groups) => onContacts((groups || []).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
    sock.ev.on('messaging-history.set', ({ contacts }) => {
      if (contacts?.length) onContacts(contacts)
    })

    setState({ status: 'connecting', error: null })
    return snapshot()
  } finally {
    starting = false
  }
}

export async function requestPairingCode(phone) {
  const digits = String(phone || '').replace(/\D/g, '')
  if (digits.length < 8) throw new Error('اكتب الرقم بكود الدولة، أرقام بس.')
  if (!sock) await connect()
  await new Promise((r) => setTimeout(r, 1500))
  const code = await sock.requestPairingCode(digits)
  setState({ pairingCode: code })
  return code
}

export async function logout() {
  try {
    await sock?.logout()
  } catch {
    /* the session may already be dead */
  }
  sock = null
  clearAuth()
  setState({ status: 'logged-out', qr: null, me: null, pairingCode: null, connectedAt: null, error: null })
}

function requireOpen() {
  if (state.status !== 'open' || !sock) {
    const err = new Error('واتساب مش متصل. امسح كود الـ QR الأول.')
    err.statusCode = 409
    throw err
  }
  return sock
}

export function isOpen() {
  return state.status === 'open' && !!sock
}

/**
 * A baileys call that waits on the WhatsApp server can wait forever, and an HTTP handler that
 * never answers is exactly what the phone shows as WebKit's "Load failed" instead of a message.
 * Every call that goes out to WhatsApp and backs a request is bounded with this.
 */
export function withTimeout(promise, ms, label) {
  let timer = null
  const guard = new Promise((_, reject) => {
    // No unref here: an unref'd timer does not fire when the loop has nothing else to do, and
    // then this guard silently never fires. It is cleared in finally() instead.
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${label} مجاش رد خلال ${Math.round(ms / 1000)} ثانية.`), { statusCode: 504 }))
    }, ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

/* ---------------------------------------------------------------- profile */

export async function getProfile() {
  const s = requireOpen()
  const id = state.me?.id
  let about = null
  let photo = null
  if (id) {
    try {
      const res = await withTimeout(s.fetchStatus(id), 8000, 'جلب النبذة')
      const entry = Array.isArray(res) ? res[0] : res
      about = entry?.[id]?.status ?? entry?.status ?? null
    } catch {
      about = null
    }
    try {
      photo = (await withTimeout(s.profilePictureUrl(id, 'image'), 8000, 'جلب صورة البروفايل')) || null
    } catch {
      photo = null
    }
  }
  return { id, number: state.me?.number, name: state.me?.name || '', about, photo }
}

export async function setProfileName(name) {
  const s = requireOpen()
  const clean = String(name || '').trim()
  if (!clean) throw new Error('الاسم ما ينفعش يكون فاضي.')
  await withTimeout(s.updateProfileName(clean), 20000, 'الاسم')
  if (state.me) state.me.name = clean
  emit('status', snapshot())
  return { name: clean }
}

export async function setProfileAbout(about) {
  const s = requireOpen()
  const clean = String(about ?? '').trim()
  if (clean.length > 139) throw new Error('النبذة أقصى حاجة 139 حرف.')
  await s.updateProfileStatus(clean)
  return { about: clean }
}

export async function setProfilePhoto(buffer) {
  const s = requireOpen()
  if (!buffer?.length) throw new Error('مفيش صورة وصلت.')
  await s.updateProfilePicture(state.me.id, buffer)
  return getProfile()
}

export async function removeProfilePhoto() {
  const s = requireOpen()
  await s.removeProfilePicture(state.me.id)
  return getProfile()
}

/* ----------------------------------------------------------------- status */

export async function postStatus({ text = '', image = null, audienceJids = null }) {
  const s = requireOpen()
  if (!text.trim() && !image) throw new Error('اكتب نص أو اختار صورة للستوري.')
  const content = image ? { image, caption: text } : { text }
  const options = audienceJids?.length ? { statusJidList: audienceJids } : {}
  const result = await s.sendMessage('status@broadcast', content, options)
  return { id: result?.key?.id || null }
}

/* --------------------------------------------------------------- messages */

export async function sendText(jid, text, options = {}) {
  const s = requireOpen()
  return s.sendMessage(jid, { text }, options)
}

export async function sendImage(jid, buffer, caption = '', options = {}) {
  const s = requireOpen()
  return s.sendMessage(jid, { image: buffer, caption }, options)
}

/** Asks WhatsApp which of these numbers actually have an account. */
export async function verifyNumbers(jids = []) {
  const s = requireOpen()
  const numbers = [...new Set(jids)].map((jid) => jidNumber(jid)).filter(Boolean)
  if (!numbers.length) return { checked: 0, onWhatsApp: [] }
  const result = await s.onWhatsApp(...numbers)
  const found = (result || []).filter((r) => r?.exists).map((r) => jidNumber(r.jid))
  return { checked: numbers.length, onWhatsApp: found }
}
