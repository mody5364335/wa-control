import * as baileys from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR, readJson, writeJson, ensureDataDir } from './store.js'

// Works across baileys majors: v6 exports a default, v7 exports a named function.
const makeWASocket = baileys.makeWASocket || baileys.default
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys

const AUTH_DIR = path.join(DATA_DIR, 'auth')
const CONTACTS_FILE = 'contacts.json'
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

/** jid -> { jid, number, name, notify, isGroup } */
const contacts = new Map()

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
    contactCount: contacts.size,
  }
}

function setState(patch) {
  Object.assign(state, patch)
  emit('status', snapshot())
}

export function numberFromJid(jid) {
  return String(jid || '').split('@')[0].split(':')[0]
}

/* ---------------------------------------------------------------- contacts */

function loadContacts() {
  const saved = readJson(CONTACTS_FILE, [])
  for (const c of saved) {
    if (!c?.jid) continue
    contacts.set(c.jid, {
      jid: c.jid,
      number: c.number || numberFromJid(c.jid),
      name: c.name || '',
      notify: c.notify || '',
      isGroup: !!c.isGroup || c.jid.endsWith('@g.us'),
    })
  }
}

function persistContacts() {
  writeJson(CONTACTS_FILE, [...contacts.values()].sort((a, b) => displayName(a).localeCompare(displayName(b), 'ar')))
}

export function displayName(c) {
  return c.name || c.notify || `+${c.number}`
}

function upsertContacts(incoming) {
  let changed = false
  for (const c of incoming || []) {
    if (!c) continue
    const rawId = c.id || c.jid
    if (!rawId) continue
    // Newer WhatsApp gives a @lid id plus the phone-number jid; always keep the phone jid for sending.
    const jid = c.jid || (rawId.endsWith('@s.whatsapp.net') || rawId.endsWith('@g.us') ? rawId : null)
    if (!jid) continue
    const prev = contacts.get(jid) || { jid, number: numberFromJid(jid), name: '', notify: '', isGroup: jid.endsWith('@g.us') }
    const name = c.name ?? prev.name ?? ''
    const notify = c.notify ?? prev.notify ?? ''
    const isGroup = jid.endsWith('@g.us')
    if (prev.name !== name || prev.notify !== notify || prev.isGroup !== isGroup) changed = true
    contacts.set(jid, { jid, number: numberFromJid(jid), name, notify, isGroup })
  }
  if (changed) {
    persistContacts()
    emit('contacts', { count: contacts.size })
  }
}

export function listContacts({ q = '', includeGroups = false } = {}) {
  const needle = String(q).trim().toLowerCase()
  return [...contacts.values()]
    .filter((c) => (includeGroups ? true : !c.isGroup))
    .filter((c) => {
      if (!needle) return true
      return displayName(c).toLowerCase().includes(needle) || String(c.number).includes(needle)
    })
    .map((c) => ({ jid: c.jid, number: c.number, name: displayName(c), isGroup: c.isGroup }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ar'))
}

export function contactsByJids(jids = []) {
  return jids
    .map((jid) => contacts.get(jid))
    .filter(Boolean)
    .map((c) => ({ jid: c.jid, name: displayName(c) }))
}

/* ------------------------------------------------------------- connection */

function clearAuth() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

export function hasSession() {
  try {
    return fs.existsSync(path.join(AUTH_DIR, 'creds.json'))
  } catch {
    return false
  }
}

export async function connect() {
  if (starting) return snapshot()
  if (sock && ['open', 'connecting', 'qr'].includes(state.status)) return snapshot()

  starting = true
  ensureDataDir()
  try {
    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    const version = (await fetchLatestBaileysVersion().catch(() => ({}))).version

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
          const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 340 })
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
          me: { id: user.id, number: numberFromJid(user.id), name: user.name || user.verifiedName || '' },
        })
        sock
          .groupFetchAllParticipating()
          .then((groups) => upsertContacts(Object.values(groups || {}).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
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
          error: loggedOut ? 'This session was logged out from the phone.' : lastDisconnect?.error?.message || null,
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

    sock.ev.on('contacts.upsert', upsertContacts)
    sock.ev.on('contacts.update', upsertContacts)
    sock.ev.on('groups.upsert', (groups) => upsertContacts((groups || []).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
    sock.ev.on('groups.update', (groups) => upsertContacts((groups || []).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
    sock.ev.on('messaging-history.set', ({ contacts: historyContacts }) => {
      if (historyContacts?.length) upsertContacts(historyContacts)
    })

    setState({ status: 'connecting', error: null })
    return snapshot()
  } finally {
    starting = false
  }
}

export async function requestPairingCode(phone) {
  const digits = String(phone || '').replace(/\D/g, '')
  if (digits.length < 8) throw new Error('Enter the phone number with country code, digits only.')
  if (!sock) await connect()
  // Give the socket a moment to open its websocket before asking for a code.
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
    const err = new Error('WhatsApp is not connected yet. Scan the QR code first.')
    err.statusCode = 409
    throw err
  }
  return sock
}

/* ---------------------------------------------------------------- profile */

export async function getProfile() {
  const s = requireOpen()
  const id = state.me?.id
  let about = null
  try {
    const res = await s.fetchStatus(id)
    const entry = Array.isArray(res) ? res[0] : res
    about = entry?.[id]?.status ?? entry?.status ?? null
  } catch {
    about = null
  }
  let photo = null
  try {
    photo = (await s.profilePictureUrl(id, 'image')) || null
  } catch {
    photo = null
  }
  return { id, number: state.me?.number, name: state.me?.name || '', about, photo }
}

export async function setProfileName(name) {
  const s = requireOpen()
  const clean = String(name || '').trim()
  if (!clean) throw new Error('Name cannot be empty.')
  await s.updateProfileName(clean)
  if (state.me) state.me.name = clean
  emit('status', snapshot())
  return { name: clean }
}

export async function setProfileAbout(about) {
  const s = requireOpen()
  const clean = String(about ?? '').trim()
  if (clean.length > 139) throw new Error('About text is limited to 139 characters.')
  await s.updateProfileStatus(clean)
  return { about: clean }
}

export async function setProfilePhoto(buffer) {
  const s = requireOpen()
  if (!buffer?.length) throw new Error('No image received.')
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
  if (!text.trim() && !image) throw new Error('Add text or an image to post a status.')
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

loadContacts()
