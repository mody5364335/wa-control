import * as baileys from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import fs from 'node:fs'
import path from 'node:path'
import fs2 from 'node:fs'
import { createRequire } from 'node:module'
import {
  upsertWhatsAppContacts,
  groupSetMembersAsync,
  lidJidFor,
  chatMessageByWaId,
  capLeft,
  chatUnreadKeys,
  purgeLidContacts,
  upsertWhatsAppChats,
  db,
  isOpen as dbIsOpen,
  groupCreate,
  groupGet,
  groupUpdate,
  groupsAll,
  settingsGet,
  settingsSave,
  messageFromBaileys,
  messagesStore,
  messageSetStatus,
  messageStoreSent,
  chatMarkRead,
  autoLogAdd,
  decideAutoReply,
} from './db.js'
import { activeAccountId, accountAuthDir, accountSetNumber } from './accounts.js'

const makeWASocket = baileys.makeWASocket || baileys.default
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys

const jidNumber = (jid) => String(jid || '').split('@')[0].split(':')[0]
const contactCount = () => (dbIsOpen() ? db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n : 0)

/**
 * The session folder of the account that is open right now. A session belongs to a number, so
 * it moves with the account: opening another number must never reuse this one's credentials.
 */
function authDir() {
  const id = activeAccountId()
  if (!id) throw Object.assign(new Error('مفيش حساب مفتوح. افتح حساب الأول.'), { statusCode: 409, code: 'no-account' })
  return accountAuthDir(id)
}
const ensureDataDir = () => {
  fs2.mkdirSync(authDir(), { recursive: true })
}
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
// Retry counts live in memory: they only matter for the session that is running, and the point is
// to give up on a message that cannot be decrypted rather than to remember it forever.
const retryCounterCache = {
  store: new Map(),
  get(key) {
    return this.store.get(key) || 0
  },
  set(key, value) {
    this.store.set(key, value)
    if (this.store.size > 2000) this.store.delete(this.store.keys().next().value)
    return this
  },
}

let connectedVersion = null // the version array handed to makeWASocket, reported by /api/diag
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
    accountId: activeAccountId(),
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

/**
 * Contacts WhatsApp has told us about in this session. A linked device is not given the phone's
 * address book: WhatsApp shares the contacts it has a relationship with (people in your chats,
 * contacts saved on the phone that WhatsApp itself synced, and group participants). That is the
 * whole of what any linked client can see, and it is what this collects.
 */
const seenContacts = new Map()

/** The phone address of a contact, when WhatsApp gives one next to a lid address. */
function phoneAddress(c) {
  const raw = String(c?.phoneNumber || '')
  const digits = raw.split('@')[0].replace(/\D/g, '')
  return digits ? `${digits}@s.whatsapp.net` : null
}

function rememberContacts(list) {
  for (const c of list || []) {
    const id = c?.id || c?.jid
    if (!id) continue
    // Newer WhatsApp hands contacts over under a lid, with the phone address beside it. Keep the
    // phone address when there is one, so a real contact is not lost with the lid.
    const phone = phoneAddress(c)
    if (phone) seenContacts.set(phone, { ...c, id: phone, jid: phone })
    else seenContacts.set(String(id), c)
  }
}

/**
 * Puts every contact this number knows into one group, and refreshes that group each time the
 * account opens. Numbers WhatsApp never shared are not invented: they are simply not there.
 */
export async function syncContacts({ force = false } = {}) {
  if (!dbIsOpen()) return { ok: false, reason: 'no-account' }
  const settings = settingsGet()
  if (!force && settings.syncContacts === false) return { ok: false, reason: 'disabled' }

  // Group participants are the other reliable source: WhatsApp always sends those.
  const extra = []
  try {
    if (sock) {
      const groups = await withTimeout(sock.groupFetchAllParticipating(), 12000, 'جلب المجموعات').catch(() => null)
      for (const g of Object.values(groups || {})) {
        for (const p of g.participants || []) {
          // A participant can be listed under a lid too; phoneNumber is the address to keep.
          const addr = p.phoneNumber || p.id
          extra.push({ id: addr, jid: addr, name: p.name || p.notify || '' })
        }
      }
    }
  } catch {
    /* groups are a bonus, not a requirement */
  }

  const list = [...seenContacts.values(), ...extra]
  const { added, skipped } = await upsertWhatsAppContacts(list)
  // Rows saved before the sync learned to skip lids are numbers he cannot send to; drop them once.
  try {
    const purged = purgeLidContacts()
    if (purged.removed) console.log(`[sync] removed ${purged.removed} lid row(s) that were stored as contacts`)
  } catch (err) {
    console.log(`[sync] lid cleanup failed: ${err?.message || err}`)
  }

  const number = state.me?.number ? `+${state.me.number}` : ''
  const groupName = number ? `جهات واتساب · ${number}` : 'جهات واتساب'
  const ids = db
    .prepare("SELECT id FROM contacts WHERE source = 'whatsapp'")
    .all()
    .map((r) => r.id)

  let groupId = settings.waGroupId || null
  let group = groupId ? groupGet(groupId) : null
  if (!group) {
    const existing = groupsAll().find((g) => g.name === groupName)
    group = existing ? groupGet(existing.id) : groupCreate({ name: groupName })
  } else if (group.name !== groupName) {
    group = groupUpdate(group.id, { name: groupName })
  }
  if (group && ids.length) await groupSetMembersAsync(group.id, ids)
  if (group) settingsSave({ waGroupId: group.id })

  const total = db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n
  const result = { ok: true, added, skipped, total, group: group?.name || groupName, groupCount: ids.length, at: new Date().toISOString() }
  console.log(`[sync] ${added} new, ${skipped} not a phone number, ${ids.length} in the group, ${total} contacts total`)
  emit('contacts', { count: total, synced: result })
  return result
}

async function onContacts(list) {
  const { added } = await upsertWhatsAppContacts(list)
  if (added) emit('contacts', { count: contactCount() })
}

/** Tell WhatsApp the conversation was read, so its own badge does not come back on the next sync. */
export async function markChatRead(phone) {
  const s = sock
  if (!s) return false
  const digits = digitsOf(phone)
  if (!digits) return false
  try {
    const keys = chatUnreadKeys(digits)
    if (!keys.length) return false
    await s.readMessages(keys)
    return true
  } catch (err) {
    console.log(`[chat] read receipt for ${digits} failed: ${err?.message || err}`)
    return false
  }
}

export function hasSession() {
  try {
    const id = activeAccountId()
    if (!id) return false
    return fs.existsSync(path.join(accountAuthDir(id), 'creds.json'))
  } catch {
    return false
  }
}

function clearAuth() {
  try {
    fs.rmSync(authDir(), { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------- conversations */

/**
 * What can honestly be shown as a conversation.
 *
 * Two sources, and nothing else: messages that arrive while this socket is up, and whatever
 * history WhatsApp chose to send when the account was linked. There is no way to ask WhatsApp
 * for the whole archive of a number from a linked device, so a thread starts where those two
 * sources start and the screen says so rather than pretending the rest is missing.
 */
let ingestCount = 0
let lastIngestAt = null

function ingestMessages(list = [], source = 'live') {
  if (!dbIsOpen() || !list?.length) return { added: 0 }
  const rows = []
  for (const msg of list) {
    const row = messageFromBaileys(msg)
    if (row) rows.push(row)
  }
  let added = 0
  try {
    added = messagesStore(rows, { countUnread: source === 'live' }).added
  } catch (err) {
    console.log(`[chat] storing ${rows.length} message(s) failed: ${err?.message || err}`)
    return { added: 0 }
  }
  if (added) {
    ingestCount += added
    lastIngestAt = new Date().toISOString()
    emit('chat', { added, source, phone: rows[rows.length - 1]?.phone || null })
    // Only a message WhatsApp hands over as it arrives can be answered automatically. The batch
    // it sends when the account is linked is history, and answering it would reply to old
    // questions. The engine keeps its own guard as well; this is the first of the two.
    if (source === 'live') autoReplyFor(rows)
  }
  return { added }
}

/**
 * Answer what should be answered, one message at a time. Nothing here decides policy: the engine
 * does that and this only carries out the answer, logs it, and tells the screen what happened.
 */
async function autoReplyFor(rows = []) {
  for (const row of rows) {
    if (!row || row.direction !== 'in' || !row.body) continue
    // The same daily ceiling the campaigns and the composer obey. When it is reached the automatic
    // reply stays silent and the question is queued, instead of quietly sending past the cap.
    if (capLeft() <= 0) {
      console.log('[auto] daily send cap reached, not answering automatically')
      break
    }
    let decision = null
    try {
      decision = await decideAutoReply({ messageId: row.waId, phone: row.phone, body: row.body, sentAt: row.sentAt })
    } catch (err) {
      console.log(`[auto] decision failed for ${row.waId}: ${err?.message || err}`)
      continue
    }
    if (decision?.notice) emit('notice', { text: decision.notice, phone: row.phone, kind: decision.action })
    if (decision?.action !== 'reply' || !decision.reply) continue
    try {
      const { result } = await sendOne({ to: row.phone, text: decision.reply })
      const waId = result?.key?.id || `local-${row.phone}-${Date.now()}`
      const sentAt = new Date().toISOString()
      messageStoreSent({ phone: row.phone, jid: result?.key?.remoteJid || '', waId, body: decision.reply, sentAt, status: 'sent' })
      // The question is recorded with the answer, so the next identical message can be left alone.
      autoLogAdd({ phone: row.phone, ruleId: decision.ruleId, kind: decision.kind, body: decision.reply, answerTo: row.body })
      emit('chat', { added: 1, source: 'auto', phone: row.phone })
      console.log(`[auto] replied to ${row.phone} (${decision.kind})`)
    } catch (err) {
      console.log(`[auto] reply to ${row.phone} failed: ${err?.message || err}`)
    }
  }
}

/** WhatsApp's numeric ack status, in the words the screen uses. */
const ACK = { 0: 'failed', 1: 'pending', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' }

function applyAck(updates = []) {
  if (!dbIsOpen()) return
  for (const update of updates) {
    const id = update?.key?.id
    const status = ACK[update?.update?.status]
    if (id && status) messageSetStatus(id, status)
  }
}

export function chatIngestState() {
  return { stored: dbIsOpen() ? db.prepare('SELECT COUNT(*) AS n FROM messages').get().n : 0, ingestCount, lastIngestAt }
}

export async function connect() {
  if (starting) return snapshot()
  if (sock && ['open', 'connecting', 'qr'].includes(state.status)) return snapshot()

  starting = true
  ensureDataDir()
  try {
    const { state: authState, saveCreds } = await useMultiFileAuthState(authDir())
    // This is a real HTTP call to WhatsApp and axios has no default timeout: if it hangs, the
    // POST /api/connect that triggered it never answers, which the phone shows as "Load failed".
    const fetched = await withTimeout(fetchLatestBaileysVersion(), 6000, 'جلب إصدار واتساب').catch(() => ({}))
    const version = fetched.version
    if (version) connectedVersion = version

    sock = makeWASocket({
      version,
      auth: authState,
      logger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      // The full history sync is what carries the contact list for this number. Without it
      // WhatsApp sends only the chats it decides to, and the contact sync has nothing to read.
      syncFullHistory: true,
      generateHighQualityLinkPreview: false,
      // When WhatsApp asks for a message again (a retry receipt), Baileys has to hand it back.
      // Without getMessage it answers with nothing, the other side keeps asking, and the session
      // ends in the bad-request loop that shows up as an unhandled rejection. The stored messages
      // are the source, so the answer survives a restart.
      getMessage: async (key) => {
        try {
          const row = key?.id ? chatMessageByWaId(key.id) : null
          // Only a text message can be handed back as text. An image or a voice note is stored with
          // a placeholder body ("[image]"), and resending that placeholder as the message would put
          // a lie in the other person's thread. Anything else answers undefined, which is how Baileys
          // says "I do not have it" - an empty message would be sent as a real empty message.
          if (row && row.kind === 'text' && row.body) return { conversation: row.body }
        } catch {
          /* a lookup failure must never throw into Baileys */
        }
        return undefined
      },
      // Count the asks, so a message that keeps failing is given up on instead of retried forever.
      msgRetryCounterCache: retryCounterCache,
      // Status broadcasts and newsletters are not conversations and there is nobody to answer.
      shouldIgnoreJid: (jid) => typeof jid === 'string' && (jid === 'status@broadcast' || jid.endsWith('@newsletter')),
    })

    // Baileys emits these without awaiting our handlers, so a throw inside one becomes an
    // unhandled rejection that reads like a crash. Wrapping the emitter once covers every handler,
    // including any added later, and never swallows the error: it is logged with its event name.
    const rawOn = sock.ev.on.bind(sock.ev)
    sock.ev.on = (event, listener) =>
      rawOn(event, (...args) => {
        try {
          const out = listener(...args)
          if (out && typeof out.catch === 'function') out.catch((err) => console.log(`[wa] ${event}: ${err?.message || err}`))
        } catch (err) {
          console.log(`[wa] ${event}: ${err?.message || err}`)
        }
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
        // The account now knows which number it is, which is what the account list shows.
        accountSetNumber(activeAccountId(), jidNumber(user.id))
        // WhatsApp streams the history (and with it the contacts) just after the socket opens.
        setTimeout(() => {
          syncContacts().catch((err) => console.log(`[sync] ${err?.message || err}`))
        }, 6000)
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

    sock.ev.on('contacts.upsert', (list) => {
      rememberContacts(list)
      onContacts(list)
    })
    sock.ev.on('contacts.update', onContacts)
    sock.ev.on('groups.upsert', (groups) => onContacts((groups || []).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
    sock.ev.on('groups.update', (groups) => onContacts((groups || []).map((g) => ({ id: g.id, jid: g.id, name: g.subject }))))
    // WhatsApp's own chat list. It arrives before any history and is what makes the conversation
    // screen fill on a freshly linked phone, where the messages table is still empty.
    const onChats = (list, label) => {
      try {
        const { stored } = upsertWhatsAppChats(list)
        if (stored) {
          console.log(`[chat] ${label}: ${stored} chat(s) stored`)
          emit('chats', { stored })
        }
      } catch (err) {
        console.log(`[chat] ${label}: ${err?.message || err}`)
      }
    }
    sock.ev.on('chats.set', ({ chats }) => onChats(chats, 'chats.set'))
    sock.ev.on('chats.upsert', (chats) => onChats(chats, 'chats.upsert'))
    sock.ev.on('chats.update', (chats) => onChats(chats, 'chats.update'))

    sock.ev.on('messaging-history.set', ({ contacts, messages, isLatest }) => {
      if (contacts?.length) {
        rememberContacts(contacts)
        onContacts(contacts)
      }
      // The history WhatsApp sends on link is the only archive a linked device is given.
      if (messages?.length) {
        const { added } = ingestMessages(messages, 'history')
        if (added) console.log(`[chat] history: ${added} message(s) stored`)
      }
      if (isLatest) syncContacts().catch((err) => console.log(`[sync] after history: ${err?.message || err}`))
    })
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      ingestMessages(messages, type === 'append' ? 'append' : 'live')
    })
    sock.ev.on('messages.update', (updates) => applyAck(updates))
    sock.ev.on('message-receipt.update', (updates) => {
      if (!dbIsOpen()) return
      for (const u of updates || []) {
        const id = u?.key?.id
        if (!id) continue
        if (u.receipt?.readTimestamp) messageSetStatus(id, 'read')
        else if (u.receipt?.receiptTimestamp) messageSetStatus(id, 'delivered')
      }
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

/**
 * Drops the socket without logging the number out: used when switching to another account, so
 * the session stays on disk and the number can be opened again without a new QR scan.
 */
export function disconnect() {
  try {
    if (sock && typeof sock.end === 'function') sock.end(new Error('account switched'))
    else if (sock && typeof sock.ws?.close === 'function') sock.ws.close()
  } catch {
    /* the socket may already be gone */
  }
  sock = null
  reconnecting = false
  Object.assign(state, { status: 'idle', qr: null, pairingCode: null, me: null, connectedAt: null, error: null })
  emit('status', snapshot())
  return snapshot()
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

/* ---------------------------------------------------------- jid resolution */

const JID_TTL_MS = 10 * 60 * 1000
const jidCache = new Map() // digits -> { at, exists, jid, lid }

function digitsOf(value) {
  const raw = String(value || '')
  const user = raw.includes('@') ? raw.split('@')[0].split(':')[0] : raw
  return user.replace(/\D/g, '')
}

/**
 * WhatsApp does not accept a hand-built `<digits>@s.whatsapp.net` for every account any more,
 * and when it refuses one it answers with a bare "bad-request" that says nothing about why.
 * So every recipient is looked up through the socket first and the send goes to the jid
 * WhatsApp itself handed back (its phone jid, or the LID it now uses for that account).
 * The lookup is cached for ten minutes so a broadcast does not repeat it per message.
 */
export async function resolveJid(input, { fresh = false } = {}) {
  const s = requireOpen()
  const digits = digitsOf(input)
  if (!digits) throw Object.assign(new Error('مفيش رقم في المستلم ده.'), { statusCode: 400 })
  // A 14 to 16 digit "number" is a lid: an internal WhatsApp id, not a phone. Looking it up as a
  // number is how a message ended up addressed to a long number that belongs to nobody.
  if (digits.length > 13) {
    const err = new Error('الرقم ده معرّف داخلي من واتساب مش رقم موبايل، فمش هينفع نبعتله. امسحه من الجهات واختار الرقم الحقيقي.')
    err.statusCode = 400
    err.lid = digits
    throw err
  }

  if (!fresh) {
    const cached = jidCache.get(digits)
    if (cached && Date.now() - cached.at < JID_TTL_MS) return { ...cached, cached: true }
  }

  const raw = await withTimeout(s.onWhatsApp(digits), 12000, 'التحقق من الرقم')
  const list = Array.isArray(raw) ? raw : []
  // onWhatsApp only returns entries it found a contact for, so an empty list means this number
  // has no WhatsApp account (or the lookup itself was refused).
  const hit = list.find((r) => r && digitsOf(r.jid) === digits) || list[0] || null
  if (!hit) {
    const err = new Error(`الرقم +${digits} مش على واتساب (التحقق من واتساب رجع فاضي).`)
    err.statusCode = 400
    err.waLookup = { number: digits, found: false, returned: list.length }
    throw err
  }

  const found = { at: Date.now(), exists: Boolean(hit.exists), jid: hit.jid, lid: hit.lid || null }
  jidCache.set(digits, found)
  return { ...found, cached: false }
}

const isBadRequest = (err) =>
  /bad-request/i.test(String(err?.message || '')) || (err?.output?.statusCode ?? err?.statusCode) === 400

const jidForm = (jid) => String(jid || '').split('@')[1] || 'unknown'

/**
 * One message to one recipient: resolve the jid, send to it, and if WhatsApp answers
 * "bad-request" while it also knows a LID for that account, retry once on the LID. A 400 means
 * the server refused the stanza, so nothing was delivered and the retry cannot double-send.
 * The target comes back with the result so the caller can record which form actually worked.
 */
export async function sendOne({ to, text = '', image = null, options = {} }) {
  const s = requireOpen()
  const digits = digitsOf(to)
  // A conversation WhatsApp only ever addressed by lid: reply on the lid address it used. This is
  // the one case where the lid is the right address, because it is the same conversation.
  const lidJid = digits ? lidJidFor(digits) : ''
  if (lidJid) {
    const content = image ? { image, caption: text } : { text }
    console.log(`[send] -> ${lidJid} (form=lid-chat)`)
    const result = await s.sendMessage(lidJid, content, options)
    return { result, target: { jid: lidJid, lid: lidJid, form: 'lid', cached: false, usedJid: lidJid, attempt: 'lid-chat' } }
  }
  const target = await resolveJid(to)
  const content = image ? { image, caption: text } : { text }
  const base = { jid: target.jid, lid: target.lid, form: jidForm(target.jid), cached: target.cached }
  console.log(`[send] -> ${target.jid} (form=${base.form}, lid=${target.lid || '-'}, cached=${target.cached})`)

  try {
    const result = await s.sendMessage(target.jid, content, options)
    return { result, target: { ...base, usedJid: target.jid, attempt: 'jid' } }
  } catch (err) {
    if (!isBadRequest(err) || !target.lid || target.lid === target.jid) {
      err.waTarget = { ...base, usedJid: target.jid, attempt: 'jid' }
      throw err
    }
    console.log(`[send] ${target.jid} answered "${err?.message}" - retrying once on lid ${target.lid}`)
    try {
      const result = await s.sendMessage(target.lid, content, options)
      return { result, target: { ...base, usedJid: target.lid, attempt: 'lid' } }
    } catch (err2) {
      err2.waTarget = { ...base, usedJid: target.lid, attempt: 'lid' }
      throw err2
    }
  }
}

export async function sendText(to, text, options = {}) {
  const { result } = await sendOne({ to, text, options })
  return result
}

export async function sendImage(to, buffer, caption = '', options = {}) {
  const { result } = await sendOne({ to, image: buffer, text: caption, options })
  return result
}

/* ------------------------------------------------------------- diagnostics */

const safeJson = (value, limit = 1500) => {
  if (value === undefined || value === null) return null
  try {
    const seen = new WeakSet()
    const text = JSON.stringify(value, (key, v) => {
      if (typeof v === 'bigint') return String(v)
      if (v && typeof v === 'object') {
        if (v.type === 'Buffer' && Array.isArray(v.data)) return `<Buffer ${v.data.length}b>`
        if (seen.has(v)) return '<cycle>'
        seen.add(v)
      }
      return v
    })
    return text && text.length > limit ? `${text.slice(0, limit)}...` : text
  } catch (err) {
    return `<unserialisable: ${String(err?.message || err)}>`
  }
}

export function wsOpen() {
  const ws = sock?.ws
  if (!ws) return false
  if (typeof ws.isOpen === 'boolean') return ws.isOpen
  if (typeof ws.isOpen === 'function') {
    try {
      return Boolean(ws.isOpen())
    } catch {
      return false
    }
  }
  return ws.readyState === 1
}

/** Everything a failed send can say about itself, so a report names the cause instead of guessing. */
export function describeSendError(err) {
  const target = err?.waTarget || {}
  return {
    message: String(err?.message ?? err),
    statusCode: err?.output?.statusCode ?? err?.statusCode ?? null,
    payload: safeJson(err?.output?.payload),
    data: safeJson(err?.data),
    lookup: safeJson(err?.waLookup),
    jid: target.jid || null,
    usedJid: target.usedJid || null,
    form: target.form || null,
    attempt: target.attempt || null,
    lid: target.lid || null,
    wsOpen: wsOpen(),
    wsReadyState: sock?.ws?.socket?.readyState ?? null,
    user: sock?.user ? { id: sock.user.id || null, name: sock.user.name || null } : null,
    registered: Boolean(sock?.authState?.creds?.registered),
    stack: String(err?.stack || '').split('\n').slice(0, 5).join(' | ') || null,
  }
}

function authDirInfo() {
  const dir = authDir()
  try {
    const files = fs
      .readdirSync(dir)
      .sort()
      .map((name) => {
        let size = null
        try {
          size = fs.statSync(path.join(dir, name)).size
        } catch {
          size = null
        }
        return size === null ? name : `${name} (${size}b)`
      })
    return { dir, exists: true, count: files.length, files }
  } catch (err) {
    return { dir, exists: false, error: String(err?.message || err), count: 0, files: [] }
  }
}

let baileysPackageVersion = null

/**
 * The send path's live state in one GET: what the socket is, whether the session is
 * registered, which baileys is really loaded, what is on disk in the auth dir, and - when a
 * number is passed - what WhatsApp says about that number right now.
 */
export async function diagnostics({ number = null } = {}) {
  if (baileysPackageVersion === null) {
    try {
      baileysPackageVersion = createRequire(import.meta.url)('@whiskeysockets/baileys/package.json').version || 'unknown'
    } catch (err) {
      baileysPackageVersion = `unreadable: ${String(err?.message || err)}`
    }
  }
  const out = {
    status: state.status,
    connectedAt: state.connectedAt,
    lastError: state.error,
    me: state.me,
    user: sock?.user ? { id: sock.user.id || null, name: sock.user.name || null, phone: jidNumber(sock.user.id) } : null,
    wsOpen: wsOpen(),
    wsReadyState: sock?.ws?.socket?.readyState ?? null,
    registered: Boolean(sock?.authState?.creds?.registered),
    waVersion: connectedVersion,
    baileys: baileysPackageVersion,
    auth: authDirInfo(),
    probe: null,
  }
  if (number) {
    const digits = digitsOf(number)
    try {
      const target = await resolveJid(digits, { fresh: true })
      out.probe = { number: digits, ok: true, exists: target.exists, jid: target.jid, lid: target.lid }
    } catch (err) {
      out.probe = {
        number: digits,
        ok: false,
        error: String(err?.message || err),
        statusCode: err?.statusCode ?? null,
        lookup: safeJson(err?.waLookup),
      }
    }
  }
  return out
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
