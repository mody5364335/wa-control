import 'dotenv/config'
import express from 'express'
import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as wa from './whatsapp.js'
import * as sender from './broadcast.js'
import * as accounts from './accounts.js'
import {
  DATA_DIR,
  ENGINE,
  db,
  isOpen as dbIsOpen,
  databaseFile,
  contactsList,
  contactsAll,
  contactGet,
  contactCreate,
  contactUpdate,
  contactDelete,
  contactDeleteMany,
  contactIds,
  CONTACTS_PAGE_MAX,
  chatList,
  chatMessages,
  chatMarkRead,
  chatSetPin,
  chatMessageByWaId,
  flushDatabase,
  askWorkerOnce,
  capLeft,
  lidJidFor,
  chatUnreadTotal,
  chatExportRows,
  messagesSearch,
  searchIndexBackfill,
  searchIndexState,
  autoRules,
  autoRuleCreate,
  autoRuleUpdate,
  autoRuleDelete,
  autoStats,
  chatSetAutoOff,
  previewAutoReply,
  knowledgeList,
  knowledgeCreate,
  knowledgeUpdate,
  knowledgeDelete,
  autoMissList,
  autoMissHandled,
  weeklyReport,
  messageStoreSent,
  CHAT_PAGE_MAX,
  THREAD_PAGE_MAX,
  invalidWhatsAppContacts,
  purgeInvalidWhatsAppContacts,
  duplicates,
  importContacts,
  tagsAll,
  groupsAll,
  groupGet,
  groupCreate,
  groupUpdate,
  groupDelete,
  groupAddMembers,
  groupRemoveMembers,
  tagGroupMembers,
  moveMembers,
  templatesAll,
  templateCreate,
  templateUpdate,
  templateDelete,
  settingsGet,
  settingsSave,
  dashboard,
  campaignStats,
  sendLog,
  sendLogAll,
  logSummary,
  sentToday,
  backupTo,
  migrateLegacyJson,
  logActivity,
  jidFor,
  isSendablePhone,
} from './db.js'
import { previewSheet, buildContacts } from './import.js'
import * as camp from './campaigns.js'
import ExcelJS from 'exceljs'

export const VERSION = '1.0.42'
export const BUILD = '50'
const CREDITS = { company: 'Qodra', app: 'Wa.Control', name: 'Mr.Mohamed Badran', nameAr: 'م/ محمد بدران', phone: '+201040580225', copyright: '© 2026 Qodra. كل الحقوق محفوظة.' }

// Works from source (ESM), from a bundled CJS build, and inside a single-file executable.
const APP_DIR = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url))
  } catch {
    return typeof __dirname === 'string' ? __dirname : process.cwd()
  }
})()

// Single-file executables (built with `npm run build:exe`) embed the UI; everywhere else it is
// read from disk.
// node:sea only exists on Node 20.12+. The iOS build runs on Node 18, where importing it throws
// while the module loads, so it is resolved only when the app really is a single-file executable.
// createRequire works from the ES module source and from the CommonJS bundle alike.
const sea = (() => {
  if (!globalThis.__waIsSea) return null
  try {
    return createRequire(process.execPath)('node:sea')
  } catch {
    return null
  }
})()
const isSea = () => Boolean(sea && typeof sea.isSea === 'function' && sea.isSea())
const getAsset = (file) => (sea && typeof sea.getAsset === 'function' ? sea.getAsset(file) : undefined)

// UI files are read from disk when running from source, or from the executable's embedded
// assets when it was built with `npm run build:exe`.
function readUiFile(file) {
  try {
    return fs.readFileSync(path.join(APP_DIR, file))
  } catch (err) {
    if (isSea()) return Buffer.from(getAsset(file))
    throw err
  }
}
const PORT = Number(process.env.PORT || 3000)
const PASSWORD = String(process.env.APP_PASSWORD || '')
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_SHEET_BYTES = 12 * 1024 * 1024

fs.mkdirSync(DATA_DIR, { recursive: true })

/* ---------------------------------------------------------------- startup */

// 1.0.7 kept one database and one session; that becomes the first account so an upgrade loses
// nothing. Then the account that was open last time is reopened, so the app comes back to the
// same number after a restart.
const legacy = accounts.migrateLegacySingleAccount()
const reopened = accounts.restoreActive()
if (reopened) {
  const migrated = migrateLegacyJson()
  if (migrated.migrated) console.log(`  Migrated old JSON data: ${migrated.contacts} contacts, ${migrated.groups} groups.`)
}

const app = express()

// Every request lands in the log file (stdout is redirected into Documents/logs/wa-control.log on
// iOS). If the phone's log has no line for a tap the user made, the request never reached Node:
// that is the difference between a page that cannot talk to its server and a server that is gone.
// Logged when the request arrives, not only when it finishes: a line with "start" and no result
// means the request reached Node and then died, which is the difference between "the phone never
// sent it" and "the handler killed the connection".
app.use((req, res, next) => {
  const startedAt = Date.now()
  const label = `${req.method} ${req.originalUrl}`
  let finished = false
  console.log(`[req] ${label} start`)
  res.on('finish', () => {
    finished = true
    const took = Date.now() - startedAt
    console.log(`[req] ${label} -> ${res.statusCode} ${took}ms`)
    // A route that holds the loop this long is why the phone thinks the server died; name it.
    if (took > 2000) console.log(`[req] SLOW ${label} held the loop for ${took}ms`)
  })
  res.on('close', () => {
    if (!finished) console.error(`[req] ${label} CLOSED without a response after ${Date.now() - startedAt}ms`)
  })
  req.on('aborted', () => console.error(`[req] ${label} aborted by the client`))
  next()
})

// A handler that never answers is what the phone shows as WebKit's "Load failed". Nothing may hang:
// after this long the request gets a real JSON error instead of silence. The event stream is the
// one long-lived response and is exempt.
const REQUEST_TIMEOUT_MS = Number(process.env.WA_REQUEST_TIMEOUT_MS || 15000)
app.use((req, res, next) => {
  if (req.path === '/api/events') return next()
  const timer = setTimeout(() => {
    if (res.headersSent) return
    console.error(`[req] ${req.method} ${req.originalUrl} timed out after ${REQUEST_TIMEOUT_MS}ms`)
    res.status(504).json({ error: `العملية خدت وقت أطول من ${Math.round(REQUEST_TIMEOUT_MS / 1000)} ثانية. جرّب تاني.` })
  }, REQUEST_TIMEOUT_MS)
  // Cleared on finish/close below, and deliberately not unref'd: an unref'd timer never fires
  // when the loop is idle, which is exactly when a hung request needs the guard.
  res.on('finish', () => clearTimeout(timer))
  res.on('close', () => clearTimeout(timer))
  next()
})

app.use(express.json({ limit: '20mb' }))
// A body that will not parse is an answerable error, not a dead connection.
app.use((err, req, res, next) => {
  if (!err) return next()
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    console.error(`[req] ${req.method} ${req.originalUrl} bad JSON body: ${err.message}`)
    return res.status(400).json({ error: 'الطلب وصل بصيغة مش مفهومة (JSON غلط).' })
  }
  if (err.type === 'entity.too.large') {
    console.error(`[req] ${req.method} ${req.originalUrl} body too large`)
    return res.status(413).json({ error: 'حجم الطلب أكبر من المسموح.' })
  }
  return next(err)
})

/* ------------------------------------------------------------------- auth */

function authSecret() {
  const file = path.join(DATA_DIR, '.secret')
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    const secret = crypto.randomBytes(32).toString('hex')
    fs.writeFileSync(file, secret, { mode: 0o600 })
    return secret
  }
}

const SECRET = authSecret()
const cookieValue = () => crypto.createHmac('sha256', SECRET).update('wa-control').digest('hex')

function parseCookies(header = '') {
  return Object.fromEntries(
    String(header)
      .split(';')
      .map((part) => part.trim().split('='))
      .filter((pair) => pair.length === 2),
  )
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

app.get('/login', (req, res) => {
  if (!PASSWORD) return res.redirect('/')
  res.set('Content-Type', 'text/html; charset=utf-8').send(loginPage(req.query.error === '1'))
})

app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  if (!PASSWORD) return res.redirect('/')
  if (safeEqual(req.body?.password || '', PASSWORD)) {
    res.cookie('wa_auth', cookieValue(), { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 30 })
    return res.redirect('/')
  }
  res.redirect('/login?error=1')
})

app.post('/logout', (req, res) => {
  res.clearCookie('wa_auth')
  res.redirect('/login')
})

/**
 * Liveness only: no database, no WhatsApp, nothing that can queue behind other work. The app's
 * wrapper watches this to tell "the server is busy" from "the server is gone".
 */
app.get('/api/ping', (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()) })
})

app.use((req, res, next) => {
  if (!PASSWORD) return next()
  const cookies = parseCookies(req.headers.cookie)
  if (cookies.wa_auth && safeEqual(cookies.wa_auth, cookieValue())) return next()
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'unauthorized' })
  res.redirect('/login')
})

function loginPage(failed) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>دخول</title>
<style>
 body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f8;font-family:system-ui,"Segoe UI",Tahoma,sans-serif;color:#111827}
 form{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:28px;width:320px}
 h1{font-size:17px;margin:0 0 4px}p{color:#6b7280;font-size:13px;margin:0 0 18px}
 input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font:inherit}
 button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:8px;background:#0b7a55;color:#fff;font:inherit;cursor:pointer}
 .err{color:#b42318;font-size:13px;margin-top:10px}
</style></head><body><form method="post" action="/login">
<h1>WA Control</h1><p>الأداة دي محمية بكلمة سر.</p>
<input type="password" name="password" placeholder="كلمة السر" autofocus>
<button type="submit">دخول</button>${failed ? '<div class="err">كلمة السر غلط.</div>' : ''}
</form></body></html>`
}

/* ------------------------------------------------------------------ cors */

// The page is served by this server and every call in app.js is a relative path, so it is
// same-origin and no preflight should ever happen. Answering OPTIONS anyway means a stray
// cross-origin caller (a second web view, a desktop browser tab on another host) gets a real
// answer instead of the connection dying, which the client would show as "Load failed".
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/

app.use((req, res, next) => {
  if (req.method !== 'OPTIONS') return next()
  // The panel is same-origin, so a cross-origin preflight is never needed. Reflecting any Origin
  // meant a page on any website could read this API from the browser; only this machine's own
  // origins are answered now, and no credentials are allowed.
  const origin = String(req.headers.origin || '')
  if (!LOCAL_ORIGIN.test(origin)) {
    console.log(`[req] OPTIONS ${req.originalUrl} refused for origin ${origin || '(none)'}`)
    return res.status(403).end()
  }
  res.set('Access-Control-Allow-Origin', origin)
  res.set('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS')
  res.set('Access-Control-Allow-Headers', 'Content-Type')
  res.set('Access-Control-Max-Age', '600')
  res.set('Vary', 'Origin')
  console.log(`[req] OPTIONS ${req.originalUrl} answered for origin ${origin}`)
  res.status(204).end()
})

// Diagnostics over GET on purpose: if a write is what fails, a GET report still arrives.
// The phone's log then names the page's real origin and the exact request that failed.
// With ?number= it also asks WhatsApp about that number right now, which is the only way to
// tell "the number is not on WhatsApp" apart from "WhatsApp refused our message".
app.get('/api/diag', async (req, res) => {
  const parts = Object.entries(req.query || {}).map(([k, v]) => `${k}=${String(v).slice(0, 300)}`)
  console.log(`[diag] ${parts.join(' ') || '(no fields)'} | origin header: ${req.headers.origin || '(none)'}`)
  const number = typeof req.query.number === 'string' && req.query.number.trim() ? req.query.number : null
  let whatsapp
  try {
    whatsapp = number && !accounts.activeAccountId() ? { error: 'no account open' } : await wa.diagnostics({ number })
  } catch (err) {
    whatsapp = { error: String(err?.message || err) }
  }
  // Into the log file too: the log is what gets sent to us from the phone.
  console.log(`[diag] whatsapp ${JSON.stringify(whatsapp)}`)
  res.json({
    ok: true,
    origin: req.headers.origin || null,
    node: process.version,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    now: new Date().toISOString(),
    version: VERSION,
    account: accounts.activeAccountId(),
    query: req.query || {},
    whatsapp,
  })
})

/* ------------------------------------------------------------------ files */

const UI_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
}
// Read once at boot and serve from memory: works the same from disk and from a packaged executable.
const UI_BODY = Object.fromEntries(Object.entries(UI_FILES).map(([route, [file, type]]) => [route, [readUiFile(file), type]]))
for (const [route, [body, type]] of Object.entries(UI_BODY)) {
  app.get(route, (req, res) => {
    res.set('Content-Type', type)
    res.set('Cache-Control', 'no-cache')
    res.send(body)
  })
}

/* ------------------------------------------------------------------ utils */

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

function dataUrlToBuffer(dataUrl, maxBytes = MAX_IMAGE_BYTES) {
  if (!dataUrl) return null
  const match = /^data:([^;]+);base64,(.*)$/s.exec(String(dataUrl))
  if (!match) throw Object.assign(new Error('الملف لازم يتبعت كـ base64 data URL.'), { statusCode: 400 })
  const buffer = Buffer.from(match[2], 'base64')
  if (buffer.length > maxBytes) throw Object.assign(new Error('الملف أكبر من الحد المسموح.'), { statusCode: 413 })
  return buffer
}

/** Recipients for a target. Contacts marked Do Not Contact are always excluded. */
function resolveTarget(target = {}) {
  const type = target.type || 'selected'
  let rows = []

  if (type === 'all') {
    rows = db.prepare('SELECT * FROM contacts WHERE dnc = 0').all()
  } else if (type === 'vip') {
    rows = db
      .prepare(
        `SELECT DISTINCT c.* FROM contacts c
         JOIN group_members gm ON gm.contact_id = c.id
         JOIN groups g ON g.id = gm.group_id
         WHERE g.vip = 1 AND c.dnc = 0`,
      )
      .all()
  } else if (type === 'group') {
    rows = db
      .prepare(
        `SELECT c.* FROM contacts c JOIN group_members gm ON gm.contact_id = c.id
         WHERE gm.group_id = ? AND c.dnc = 0`,
      )
      .all(Number(target.groupId))
  } else if (type === 'tags') {
    // Labels are the audience: any of the included labels, minus anyone carrying an excluded one.
    const include = (Array.isArray(target.include) ? target.include : []).map(Number).filter(Boolean)
    const exclude = (Array.isArray(target.exclude) ? target.exclude : []).map(Number).filter(Boolean)
    const byInclude = include.length
      ? db
          .prepare(
            `SELECT DISTINCT c.* FROM contacts c JOIN contact_tags ct ON ct.contact_id = c.id
              WHERE ct.tag_id IN (${include.map(() => '?').join(',')})`,
          )
          .all(...include)
      : db.prepare('SELECT * FROM contacts').all()
    const blocked = new Set(
      exclude.length
        ? db
            .prepare(
              `SELECT DISTINCT contact_id FROM contact_tags WHERE tag_id IN (${exclude.map(() => '?').join(',')})`,
            )
            .all(...exclude)
            .map((r) => r.contact_id)
        : [],
    )
    rows = byInclude.filter((c) => !c.dnc && !blocked.has(c.id))
  } else if (type === 'tag') {
    rows = db
      .prepare(
        `SELECT c.* FROM contacts c JOIN contact_tags ct ON ct.contact_id = c.id
         WHERE ct.tag_id = ? AND c.dnc = 0`,
      )
      .all(Number(target.tagId))
  } else {
    const ids = (Array.isArray(target.ids) ? target.ids : []).map(Number).filter(Boolean)
    if (ids.length) {
      rows = db.prepare(`SELECT * FROM contacts WHERE id IN (${ids.map(() => '?').join(',')}) AND dnc = 0`).all(...ids)
    }
  }

  const cap = Math.min(Number(target.limit) || settingsGet().maxPerRun, 1000)
  return rows.slice(0, cap).map((c) => ({
    id: c.id,
    jid: jidFor(c.phone),
    // Contacts created before the phone was normalised can hold a local number, which is not a
    // real WhatsApp address. Flag them so the send reports it instead of pretending to deliver.
    invalid: !isSendablePhone(c.phone),
    number: c.phone,
    name: c.name || c.phone,
    fields: (() => {
      try {
        return c.fields ? JSON.parse(c.fields) : {}
      } catch {
        return {}
      }
    })(),
  }))
}

/* --------------------------------------------------------------- accounts */

function accountPayload() {
  return {
    accounts: accounts.accountsList(),
    active: accounts.activeAccountId(),
  }
}

app.get('/api/accounts', (req, res) => res.json(accountPayload()))

app.post('/api/accounts', (req, res) => {
  const account = accounts.accountCreate({ label: req.body?.label })
  res.json({ account, ...accountPayload() })
})

app.patch('/api/accounts/:id', (req, res) => {
  const account = accounts.accountUpdate(req.params.id, { label: req.body?.label })
  res.json({ account, ...accountPayload() })
})

app.delete('/api/accounts/:id', (req, res) => {
  const id = req.params.id
  if (id === accounts.activeAccountId()) {
    wa.disconnect()
    camp.stopScheduler()
  }
  const deleted = accounts.accountDelete(id)
  if (id === accounts.activeAccountId() || !accounts.activeAccountId()) {
    // nothing open any more
  }
  res.json({ deleted, ...accountPayload() })
})

// Opening a number switches everything: database, session, connection. The old number is closed
// first, so its data can never be shown under another number's name.
app.post('/api/accounts/:id/open', wrap(async (req, res) => {
  const id = req.params.id
  if (accounts.activeAccountId() === id && dbIsOpen()) return res.json({ ...accountPayload(), ...wa.snapshot() })
  wa.disconnect()
  sender.stop()
  camp.stopScheduler()
  accounts.openAccount(id)
  camp.recoverInterrupted()
  camp.startScheduler()
  buildSearchIndex()
  res.json({ ...accountPayload(), ...wa.snapshot(), hasSession: wa.hasSession() })
  // Connecting after the response: a QR scan takes as long as it takes, and the page watches the
  // event stream for the code.
  wa.connect().catch((err) => console.error('could not start WhatsApp:', err?.message || err))
}))

app.post('/api/accounts/close', (req, res) => {
  wa.disconnect()
  sender.stop()
  camp.stopScheduler()
  accounts.closeAccount()
  res.json({ ...accountPayload(), status: 'idle' })
})

app.get('/api/about', (req, res) => {
  res.json({
    version: VERSION,
    build: BUILD,
    credits: CREDITS,
    engine: ENGINE,
    node: process.version,
    dataDir: DATA_DIR,
    database: databaseFile() ? path.basename(databaseFile()) : null,
  })
})

/* ------------------------------------------------------- account guard */

// Everything below needs an open account: with none, the panel is deliberately empty, and a
// route that quietly answered with zero rows would look like an account whose data was lost.
const needsAccount = (req, res, next) => {
  if (!accounts.activeAccountId() || !dbIsOpen()) {
    return res.status(409).json({ error: 'مفيش حساب مفتوح. افتح رقم من شاشة الحساب.', code: 'no-account' })
  }
  next()
}
app.use('/api', (req, res, next) => {
  if (
    req.path === '/state' ||
    req.path === '/about' ||
    req.path === '/events' ||
    req.path === '/diag' ||
    req.path.startsWith('/accounts')
  ) {
    return next()
  }
  return needsAccount(req, res, next)
})

/* ------------------------------------------------------------------ state */

app.get('/api/state', (req, res) => {
  const active = accounts.activeAccountId()
  const base = {
    ...wa.snapshot(),
    ...accountPayload(),
    version: VERSION,
    credits: CREDITS,
    protected: !!PASSWORD,
  }
  if (!active || !dbIsOpen()) {
    return res.json({ ...base, status: 'idle', hasSession: false, counts: { contacts: 0, groups: 0, templates: 0 }, settings: {}, send: sender.summary() })
  }
  const counts = db
    .prepare(`SELECT (SELECT COUNT(*) FROM contacts) AS contacts, (SELECT COUNT(*) FROM groups) AS groups, (SELECT COUNT(*) FROM templates) AS templates`)
    .get()
  res.json({ ...base, hasSession: wa.hasSession(), settings: publicSettings(), counts, send: sender.summary() })
})

/**
 * One dashboard section, on its own. A section that throws must not take the screen with it: the
 * numbers that could be read still render, and the screen can say which part did not, instead of a
 * bare global name reaching him as a toast.
 */
function safeSection(name, failed, fn, fallback = null) {
  try {
    return fn()
  } catch (err) {
    console.log(`[dashboard] ${name} failed: ${err?.message || err}`)
    failed.push(name)
    return fallback
  }
}

app.get('/api/dashboard', (req, res) => {
  const failed = []
  res.json({
    ...safeSection('counts', failed, () => dashboard(), {}),
    campaigns: safeSection('campaigns', failed, () => campaignStats(), {}),
    send: safeSection('sender', failed, () => sender.summary(), {}),
    log: safeSection('log', failed, () => logSummary(), {}),
    daily: safeSection('daily', failed, () => ({ sent: sentToday(), cap: settingsGet().maxPerDay }), { sent: 0, cap: 0 }),
    failed,
  })
})

app.post('/api/connect', wrap(async (req, res) => res.json(await wa.connect())))
app.post('/api/logout', wrap(async (req, res) => {
  await wa.logout()
  res.json(wa.snapshot())
}))
app.post('/api/pairing-code', wrap(async (req, res) => res.json({ code: await wa.requestPairingCode(req.body?.phone) })))

app.get('/api/profile', wrap(async (req, res) => res.json(await wa.getProfile())))
app.post('/api/profile/name', wrap(async (req, res) => res.json(await wa.setProfileName(req.body?.name))))
app.post('/api/profile/about', wrap(async (req, res) => res.json(await wa.setProfileAbout(req.body?.about))))
app.post('/api/profile/photo', wrap(async (req, res) => res.json(await wa.setProfilePhoto(dataUrlToBuffer(req.body?.image)))))
app.delete('/api/profile/photo', wrap(async (req, res) => res.json(await wa.removeProfilePhoto())))
app.post('/api/status', wrap(async (req, res) => {
  const { text = '', image = null } = req.body || {}
  res.json({ ok: true, ...(await wa.postStatus({ text, image: dataUrlToBuffer(image) })) })
}))

/* --------------------------------------------------------------- contacts */

app.get('/api/contacts', (req, res) => {
  res.json(
    contactsList({
      q: req.query.q || '',
      sort: req.query.sort || 'newest',
      groupId: req.query.group ? Number(req.query.group) : null,
      tagId: req.query.tag ? Number(req.query.tag) : null,
      dnc: req.query.dnc === '1' ? true : req.query.dnc === '0' ? false : null,
      page: Number(req.query.page) || 1,
      limit: Math.min(Number(req.query.limit) || 50, CONTACTS_PAGE_MAX),
    }),
  )
})

/** Ids only, for "select all" on a filtered list that is too big to load. */
app.get('/api/contacts/ids', (req, res) => {
  res.json({
    ids: contactIds({
      q: req.query.q || '',
      sort: req.query.sort || 'name',
      groupId: req.query.group ? Number(req.query.group) : null,
      tagId: req.query.tag ? Number(req.query.tag) : null,
      dnc: req.query.dnc === '1' ? true : req.query.dnc === '0' ? false : null,
    }),
  })
})

/** Delete the rows the user ticked, in one call and one transaction. */
app.post('/api/contacts/delete', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : []
  res.json(contactDeleteMany(ids))
})

app.post('/api/contacts', wrap(async (req, res) => res.json({ contact: contactCreate(req.body || {}) })))
app.get('/api/contacts/invalid', (req, res) => {
  const rows = invalidWhatsAppContacts()
  res.json({ count: rows.length, sample: rows.slice(0, 5).map((r) => r.phone) })
})

app.post('/api/contacts/purge-invalid', wrap(async (req, res) => res.json(await purgeInvalidWhatsAppContacts())))

app.get('/api/contacts/export', wrap(async (req, res) => {
  const rows = contactsAll(exportFilters(req))
  await sendTable(res, { filename: `contacts-${Date.now()}`, columns: CONTACT_COLUMNS, rows, format: String(req.query.format || 'csv').toLowerCase() })
}))

/* ------------------------------------------------------------ conversations */

app.get('/api/chats', (req, res) => {
  res.json(
    chatList({
      q: req.query.q || '',
      limit: Math.min(Number(req.query.limit) || 40, CHAT_PAGE_MAX),
      page: Number(req.query.page) || 1,
    }),
  )
})

app.get('/api/chats/unread', (req, res) => res.json({ unread: chatUnreadTotal() }))

/** What is actually stored, so the screen can say where a thread starts instead of guessing. */
app.get('/api/chats/state', (req, res) => res.json(wa.chatIngestState()))

app.get('/api/chats/:phone/messages', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '')
  if (!phone) return res.status(400).json({ error: 'رقم مش مظبوط.' })
  res.json(
    chatMessages(phone, {
      limit: Math.min(Number(req.query.limit) || 60, THREAD_PAGE_MAX),
      before: req.query.before || null,
      q: String(req.query.q || '').trim().slice(0, 80),
    }),
  )
})

/**
 * The search index for conversations stored before it existed. One chunk per turn of the loop, so
 * the panel stays answerable while it catches up instead of freezing on the whole history.
 */
let searchIndexRunning = false
async function buildSearchIndex() {
  if (searchIndexRunning || !dbIsOpen()) return
  searchIndexRunning = true
  try {
    for (let i = 0; i < 400; i += 1) {
      const step = searchIndexBackfill({ chunk: 400 })
      if (step.done) break
      await new Promise((resolve) => setImmediate(resolve))
    }
  } catch (err) {
    console.log(`[search] index build stopped: ${err?.message || err}`)
  } finally {
    searchIndexRunning = false
  }
}

/* ------------------------------------------------------------- auto reply */

const autoConfig = () => settingsGet().autoReply || {}

app.get('/api/auto', (req, res) => {
  res.json({ config: autoConfig(), rules: autoRules(), stats: autoStats(), knowledge: knowledgeList(), misses: autoMissList() })
})

app.get('/api/knowledge', (req, res) => res.json({ items: knowledgeList() }))
app.post('/api/knowledge', (req, res) => res.json({ item: knowledgeCreate(req.body || {}) }))
app.patch('/api/knowledge/:id', (req, res) => res.json({ item: knowledgeUpdate(Number(req.params.id), req.body || {}) }))
app.delete('/api/knowledge/:id', (req, res) => res.json(knowledgeDelete(Number(req.params.id))))

app.get('/api/auto/misses', (req, res) => res.json({ items: autoMissList() }))
app.post('/api/auto/misses/:id/handled', (req, res) => res.json(autoMissHandled(Number(req.params.id))))

app.post('/api/auto/config', (req, res) => {
  const patch = req.body || {}
  const current = autoConfig()
  const next = { ...current, ...patch }
  if (patch.worker) {
    // Merge the outside bot's settings instead of replacing them, and treat an empty key as "keep
    // the one already stored": the page never receives the key, so it cannot send it back.
    next.worker = { ...(current.worker || {}), ...patch.worker }
    if (!next.worker.key) next.worker.key = current.worker?.key || ''
  }
  settingsSave({ autoReply: next })
  res.json({ ok: true, config: publicSettings().autoReply })
})

app.post('/api/auto/rules', (req, res) => res.json({ rule: autoRuleCreate(req.body || {}) }))
app.patch('/api/auto/rules/:id', (req, res) => res.json({ rule: autoRuleUpdate(req.params.id, req.body || {}) }))
app.delete('/api/auto/rules/:id', (req, res) => res.json(autoRuleDelete(req.params.id)))

app.post('/api/auto/preview', (req, res) => {
  res.json(previewAutoReply({ body: String(req.body?.body || '').slice(0, 500) }))
})

app.get('/api/report/weekly', (req, res) => {
  res.json(weeklyReport({ days: Number(req.query.days) || 7 }))
})

app.get('/api/report/weekly/export', (req, res) => {
  const data = weeklyReport({ days: Number(req.query.days) || 7 })
  const rows = [
    ['الفترة', `آخر ${data.days} يوم`],
    ['رسائل اتبعتت', data.sent],
    ['رسائل وصلت', data.received],
    ['أرقام جديدة', data.newContacts],
    ['ردود تلقائية', data.autoReplies],
    ['طلبوا وقف', data.stopped],
    ['', ''],
    ['الحملة', 'اتبعت', 'فشل', 'ردوا', 'نسبة الرد'],
    ...data.campaigns.map((c) => [c.name, c.sentCount, c.failed, c.replied, c.sentCount ? `${Math.round((c.replied / c.sentCount) * 100)}%` : '']),
  ]
  const csv = rows.map((r) => r.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n')
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="wa-control-weekly.csv"`)
  res.send(`\ufeff${csv}`)
})

app.get('/api/search/messages', (req, res) => {
  res.json(
    messagesSearch({
      q: String(req.query.q || '').slice(0, 80),
      filter: String(req.query.filter || ''),
      groupId: req.query.group ? Number(req.query.group) : null,
      limit: Math.min(Number(req.query.limit) || 40, 60),
      page: Number(req.query.page) || 1,
    }),
  )
})

app.get('/api/search/state', (req, res) => res.json(searchIndexState()))

app.post('/api/chats/:phone/read', wrap(async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '')
  chatMarkRead(phone)
  // The local counter is only half of it: WhatsApp keeps its own unread state and sends it back on
  // the next chats.update, which is why a chat he had opened looked unread again.
  await wa.markChatRead(phone).catch(() => false)
  res.json({ ok: true, unread: chatUnreadTotal() })
}))

app.post('/api/chats/:phone/pin', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '')
  if (!phone) return res.status(400).json({ error: 'رقم مش مظبوط.' })
  res.json({ ok: true, ...chatSetPin(phone, !!req.body?.pinned) })
})

/** A reply goes through the same send path as everything else in the app. */
app.post('/api/chats/:phone/send', wrap(async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '')
  const text = String(req.body?.text || '').trim()
  const replyTo = String(req.body?.replyTo || '').trim() || null
  if (!phone) throw Object.assign(new Error('رقم مش مظبوط.'), { statusCode: 400 })
  if (!text) throw Object.assign(new Error('اكتب رسالة الأول.'), { statusCode: 400 })
  // The daily ceiling applies to every path, not only campaigns: a manual send is exactly the kind
  // of steady traffic that gets a number reported when nothing is watching it.
  if (capLeft() <= 0) {
    throw Object.assign(new Error('وصلت حد الإرسال اليومي. الحد بيتجدد بعد نص الليل، وتقدر ترفعه من الإعدادات.'), { statusCode: 429 })
  }

  // A quoted reply carries the original message back to WhatsApp, so the other side sees the
  // quote too. The stored row is the source: an id that is not in this conversation is dropped
  // rather than sent as a quote of something that may not exist.
  let quote = null
  if (replyTo) {
    const original = chatMessageByWaId(replyTo)
    if (original && original.phone === phone) {
      // A conversation that WhatsApp only ever addressed by lid must quote on that address; a phone
      // jid built from lid digits belongs to nobody.
      const quoteJid = lidJidFor(phone) || `${phone}@s.whatsapp.net`
      quote = {
        key: { remoteJid: quoteJid, fromMe: original.direction === 'out', id: original.waId },
        message: original.kind === 'text' ? { conversation: original.body } : { conversation: original.body || `[${original.kind}]` },
      }
    }
  }

  const sentAt = new Date().toISOString()
  let result = null
  try {
    const out = await wa.sendOne({ to: phone, text, options: quote ? { quoted: quote } : {} })
    result = out.result
  } catch (err) {
    messageStoreSent({
      phone,
      waId: `local-${phone}-${Date.now()}`,
      body: text,
      sentAt,
      status: 'failed',
      error: String(err?.message || err),
      replyTo: quote ? replyTo : null,
      replyBody: quote ? (chatMessageByWaId(replyTo)?.body || '').slice(0, 240) : null,
    })
    throw err
  }
  const waId = result?.key?.id || `local-${phone}-${Date.now()}`
  messageStoreSent({
    phone,
    jid: result?.key?.remoteJid || '',
    waId,
    body: text,
    sentAt,
    status: 'sent',
    replyTo: quote ? replyTo : null,
    replyBody: quote ? (chatMessageByWaId(replyTo)?.body || '').slice(0, 240) : null,
  })
  chatMarkRead(phone)
  // He answered himself, so the conversation is his again: a contact the automatic reply went
  // quiet on is re-armed by the fact that he is now typing to them.
  try {
    chatSetAutoOff(phone, false)
  } catch {
    /* the automation flag is not worth failing a send over */
  }
  res.json({
    ok: true,
    message: {
      waId,
      phone,
      direction: 'out',
      kind: 'text',
      body: text,
      status: 'sent',
      at: sentAt,
      replyTo: quote ? replyTo : null,
      replyBody: quote ? (chatMessageByWaId(replyTo)?.body || '').slice(0, 240) : null,
    },
  })
}))

app.get('/api/chats/:phone/export', wrap(async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '')
  const rows = chatExportRows(phone)
  const columns = [
    ['الوقت', (r) => r.at],
    ['الاتجاه', (r) => (r.direction === 'out' ? 'صادر' : 'وارد')],
    ['النوع', (r) => r.kind],
    ['النص', (r) => r.body],
    ['الحالة', (r) => r.status || ''],
  ]
  await sendTable(res, { filename: `chat-${phone}-${Date.now()}`, columns, rows, format: String(req.query.format || 'csv').toLowerCase() })
}))

app.get('/api/contacts/:id', (req, res) => {
  const contact = contactGet(Number(req.params.id))
  if (!contact) return res.status(404).json({ error: 'جهة الاتصال مش موجودة.' })
  res.json({ contact })
})
app.patch('/api/contacts/:id', wrap(async (req, res) => res.json({ contact: contactUpdate(Number(req.params.id), req.body || {}) })))
app.delete('/api/contacts/:id', (req, res) => res.json({ deleted: contactDelete(Number(req.params.id)) }))

app.post('/api/contacts/sync', wrap(async (req, res) => res.json(await wa.syncContacts({ force: true }))))

app.get('/api/duplicates', (req, res) => res.json({ groups: duplicates() }))

app.post('/api/contacts/:id/merge', wrap(async (req, res) => {
  const keep = Number(req.params.id)
  const drop = Number(req.body?.dropId)
  if (!drop || drop === keep) throw Object.assign(new Error('اختار جهة الاتصال المكررة.'), { statusCode: 400 })
  const target = contactGet(keep)
  const source = contactGet(drop)
  if (!target || !source) throw Object.assign(new Error('جهة الاتصال مش موجودة.'), { statusCode: 404 })
  contactUpdate(keep, {
    name: target.name || source.name,
    altPhone: target.altPhone || source.phone,
    notes: target.notes || source.notes,
    tags: [...new Set([...(target.tags || []).map((t) => t.name), ...(source.tags || []).map((t) => t.name)])],
  })
  db.prepare('UPDATE OR IGNORE group_members SET contact_id = ? WHERE contact_id = ?').run(keep, drop)
  contactDelete(drop)
  logActivity('contact.merge', `${keep} <- ${drop}`)
  res.json({ contact: contactGet(keep) })
}))

app.get('/api/tags', (req, res) => res.json({ tags: tagsAll() }))

/* ---------------------------------------------------------------- exports */

const CONTACT_COLUMNS = [
  ['الاسم', (c) => c.name],
  ['الرقم', (c) => `+${c.phone}`],
  ['الرقم البديل', (c) => c.altPhone],
  ['الوسوم', (c) => (c.tags || []).map((t) => t.name).join(' · ')],
  ['المجموعات', (c) => (c.groups || []).map((g) => g.name).join(' · ')],
  ['ممنوع من الرسائل', (c) => (c.dnc ? 'نعم' : 'لا')],
  ['المصدر', (c) => c.source],
  ['ملاحظات', (c) => c.notes],
  ['أضيف في', (c) => c.createdAt],
]

const TEMPLATE_COLUMNS = [
  ['الاسم', (t) => t.name],
  ['النص', (t) => t.body],
  ['آخر تعديل', (t) => t.updated_at],
]

function csvOf(columns, rows) {
  const esc = (cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`
  return [columns.map(([h]) => esc(h)), ...rows.map((row) => columns.map(([, pick]) => esc(pick(row))))]
    .map((line) => line.join(','))
    .join('\r\n')
}

async function sendTable(res, { filename, columns, rows, format }) {
  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('data')
    ws.addRow(columns.map(([h]) => h))
    rows.forEach((row) => ws.addRow(columns.map(([, pick]) => pick(row))))
    ws.getRow(1).font = { bold: true }
    ws.columns.forEach((col) => {
      col.width = 24
    })
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.set('Content-Disposition', `attachment; filename="${filename}.xlsx"`)
    await wb.xlsx.write(res)
    return res.end()
  }
  if (format === 'json') {
    const body = rows.map((row) => Object.fromEntries(columns.map(([header, pick]) => [header, pick(row)])))
    res.set('Content-Type', 'application/json; charset=utf-8')
    res.set('Content-Disposition', `attachment; filename="${filename}.json"`)
    return res.send(JSON.stringify({ exportedAt: new Date().toISOString(), count: body.length, rows: body }, null, 2))
  }
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', `attachment; filename="${filename}.csv"`)
  res.send(`\ufeff${csvOf(columns, rows)}`)
}

const exportFilters = (req) => ({
  q: req.query.q || '',
  sort: req.query.sort || 'name',
  groupId: req.query.group ? Number(req.query.group) : null,
  tagId: req.query.tag ? Number(req.query.tag) : null,
  dnc: req.query.dnc === '1' ? true : req.query.dnc === '0' ? false : null,
})

app.get('/api/templates/export', wrap(async (req, res) => {
  const rows = templatesAll()
  await sendTable(res, { filename: `templates-${Date.now()}`, columns: TEMPLATE_COLUMNS, rows, format: String(req.query.format || 'csv').toLowerCase() })
}))

/* ----------------------------------------------------------------- import */

app.post('/api/import/preview', wrap(async (req, res) => {
  const buffer = dataUrlToBuffer(req.body?.file, MAX_SHEET_BYTES)
  if (!buffer) throw Object.assign(new Error('ارفع ملف إكسل أو CSV.'), { statusCode: 400 })
  const preview = await previewSheet(buffer, { filename: req.body?.filename || '' })
  if (preview.error) return res.status(400).json({ error: preview.error })
  const { rows, ...rest } = preview
  res.json(rest)
}))

/**
 * A big sheet is imported in steps, not in one request.
 *
 * One request that parses the file and writes every row holds the single-threaded engine inside the
 * iOS app for tens of seconds. The browser gives up long before that and shows "the server did not
 * answer", while the server is still working and then has nowhere to reply - which is exactly the
 * error he hit with a large sheet. The file is uploaded and parsed once, then the client asks for one
 * slice at a time: every request is short, the screen can show a real percentage, and a step that
 * fails can be retried without starting over.
 */
const IMPORT_CHUNK = 200
const IMPORT_JOB_TTL_MS = 30 * 60 * 1000
const importJobs = new Map()

function sweepImportJobs() {
  const cutoff = Date.now() - IMPORT_JOB_TTL_MS
  for (const [id, job] of importJobs) if (job.createdAt < cutoff) importJobs.delete(id)
}

/** Everything that happens once the last slice is in: the group, the activity line, the totals. */
const IMPORT_GROUP_CHUNK = 500

function finishImportJob(job) {
  let group = null
  if (job.groupName) {
    // One IN clause cannot carry a whole sheet: SQLite refuses more than about 32,766 bound
    // variables, so a 50,000-row import would write every row and then throw while making the group.
    // Asking in chunks of 500 keeps every statement well inside the limit.
    const numbers = job.numbers
    const ids = []
    for (let i = 0; i < numbers.length; i += IMPORT_GROUP_CHUNK) {
      const slice = numbers.slice(i, i + IMPORT_GROUP_CHUNK)
      const found = db
        .prepare(`SELECT id FROM contacts WHERE phone IN (${slice.map(() => '?').join(',')})`)
        .all(...slice)
      for (const row of found) ids.push(row.id)
    }
    group = groupCreate({ name: job.groupName, vip: job.vip, contactIds: ids })
  }
  logActivity('import', `${job.filename}: ${job.counts.added} added`)
  return group
}

app.post('/api/import/start', wrap(async (req, res) => {
  const { file, filename = '', nameColumn, phoneColumn, groupName = '', vip = false, updateExisting = false } = req.body || {}
  const buffer = dataUrlToBuffer(file, MAX_SHEET_BYTES)
  const preview = await previewSheet(buffer, { filename })
  if (preview.error) return res.status(400).json({ error: preview.error })
  const { contacts, skipped } = buildContacts(preview, { nameColumn, phoneColumn })
  sweepImportJobs()
  const jobId = crypto.randomUUID()
  importJobs.set(jobId, {
    id: jobId,
    rows: contacts,
    numbers: contacts.map((c) => c.number),
    opts: { updateExisting, sourceDetail: filename },
    index: 0,
    filename,
    groupName: String(groupName || '').trim(),
    vip: !!vip,
    skipped,
    // Rows buildContacts threw out are rejected before the import starts, so they belong in the
    // total and in the invalid count from the beginning - otherwise the report's numbers do not add up.
    counts: { total: contacts.length + skipped.length, added: 0, updated: 0, duplicates: 0, invalid: skipped.length },
    createdAt: Date.now(),
  })
  res.json({ jobId, total: contacts.length, invalid: skipped.length, truncated: !!preview.truncated, maxRows: preview.maxRows || null })
}))

app.post('/api/import/step', wrap(async (req, res) => {
  const job = importJobs.get(String(req.body?.jobId || ''))
  if (!job) return res.status(409).json({ error: 'الاستيراد ده وقف أو خلص. ابدأه من الأول.', code: 'import-job-gone' })
  const slice = job.rows.slice(job.index, job.index + IMPORT_CHUNK)
  // One transaction per slice. Without it a throw in the middle of a slice leaves a written prefix
  // that was never counted, and a retry would process those rows again.
  let report
  db.exec('BEGIN')
  try {
    report = importContacts(slice, job.opts)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  job.index += slice.length
  job.counts.added += report.added
  job.counts.updated += report.updated
  job.counts.duplicates += report.duplicates
  job.counts.invalid += report.invalid
  const done = job.index >= job.rows.length
  let group = null
  if (done) {
    group = finishImportJob(job)
    importJobs.delete(job.id)
  }
  const percent = job.rows.length ? Math.min(100, Math.round((job.index / job.rows.length) * 100)) : 100
  res.json({
    done,
    processed: job.index,
    rows: job.rows.length,
    percent,
    ...job.counts,
    skipped: job.skipped.slice(0, 50),
    skippedCount: job.skipped.length,
    group,
  })
}))

app.post('/api/import/cancel', (req, res) => {
  importJobs.delete(String(req.body?.jobId || ''))
  res.json({ ok: true })
})

/** The one-request import, kept for an older app build. It runs the same work in steps internally. */
app.post('/api/import', wrap(async (req, res) => {
  const { file, filename = '', nameColumn, phoneColumn, groupName = '', vip = false, updateExisting = false } = req.body || {}
  const buffer = dataUrlToBuffer(file, MAX_SHEET_BYTES)
  const preview = await previewSheet(buffer, { filename })
  const { contacts, skipped } = buildContacts(preview, { nameColumn, phoneColumn })
  let report = { total: contacts.length, added: 0, updated: 0, duplicates: 0, invalid: 0 }
  for (let i = 0; i < contacts.length; i += IMPORT_CHUNK) {
    const part = importContacts(contacts.slice(i, i + IMPORT_CHUNK), { updateExisting, sourceDetail: filename })
    report = { total: report.total, added: report.added + part.added, updated: report.updated + part.updated, duplicates: report.duplicates + part.duplicates, invalid: report.invalid + part.invalid }
    // Let the server breathe between slices so the app's own heartbeat still gets an answer.
    await new Promise((resolve) => setImmediate(resolve))
  }
  const job = { numbers: contacts.map((c) => c.number), groupName: String(groupName || '').trim(), vip: !!vip, filename, counts: report }
  const group = job.groupName ? finishImportJob(job) : null
  if (!job.groupName) logActivity('import', `${filename}: ${report.added} added`)
  const invalid = report.invalid + skipped.length
  res.json({ ...report, total: report.total + skipped.length, invalid, skipped: skipped.slice(0, 50), skippedCount: skipped.length, group })
}))

/* ----------------------------------------------------------------- groups */

app.get('/api/groups', (req, res) => res.json({ groups: groupsAll() }))
app.get('/api/groups/:id', (req, res) => {
  const group = groupGet(Number(req.params.id))
  if (!group) return res.status(404).json({ error: 'المجموعة مش موجودة.' })
  res.json({ group })
})
app.post('/api/groups', (req, res) => {
  const name = String(req.body?.name || '').trim()
  if (!name) return res.status(400).json({ error: 'اكتب اسم المجموعة.' })
  res.json({ group: groupCreate({ name, vip: !!req.body?.vip, contactIds: req.body?.contactIds || [] }) })
})
app.patch('/api/groups/:id', (req, res) => {
  const group = groupUpdate(Number(req.params.id), req.body || {})
  if (!group) return res.status(404).json({ error: 'المجموعة مش موجودة.' })
  res.json({ group })
})
app.post('/api/groups/:id/tag', (req, res) => {
  const tag = String(req.body?.tag || '').trim()
  if (!tag) return res.status(400).json({ error: 'اكتب الوسم.' })
  res.json({ tagged: tagGroupMembers(Number(req.params.id), tag) })
})

app.post('/api/groups/:id/move', (req, res) => {
  const toGroupId = Number(req.body?.toGroupId)
  if (!toGroupId) return res.status(400).json({ error: 'اختار المجموعة اللي هتنقل لها.' })
  const ids = (req.body?.contactIds || []).map(Number).filter(Boolean)
  if (!ids.length) return res.status(400).json({ error: 'اختار أعضاء.' })
  res.json(moveMembers(Number(req.params.id), toGroupId, ids))
})

app.delete('/api/groups/:id', (req, res) => res.json({ deleted: groupDelete(Number(req.params.id)) }))
app.post('/api/groups/:id/members', (req, res) => {
  groupAddMembers(Number(req.params.id), (req.body?.ids || []).map(Number))
  res.json({ group: groupGet(Number(req.params.id)) })
})
app.delete('/api/groups/:id/members', (req, res) => {
  groupRemoveMembers(Number(req.params.id), (req.body?.ids || []).map(Number))
  res.json({ group: groupGet(Number(req.params.id)) })
})

/* -------------------------------------------------------------- templates */

app.get('/api/templates', (req, res) => res.json({ templates: templatesAll() }))
app.post('/api/templates', (req, res) => {
  const body = String(req.body?.body || '')
  if (!body.trim()) return res.status(400).json({ error: 'القالب فاضي.' })
  res.json({ template: templateCreate({ name: req.body?.name, body }) })
})
app.patch('/api/templates/:id', (req, res) => {
  const template = templateUpdate(Number(req.params.id), req.body || {})
  if (!template) return res.status(404).json({ error: 'القالب مش موجود.' })
  res.json({ template })
})
app.delete('/api/templates/:id', (req, res) => res.json({ deleted: templateDelete(Number(req.params.id)) }))

/* --------------------------------------------------------------- settings */

app.get('/api/settings', (req, res) => {
  const failed = []
  res.json({
    settings: safeSection('settings', failed, () => publicSettings(), {}),
    daily: safeSection('daily', failed, () => ({ sent: sentToday(), cap: settingsGet().maxPerDay }), { sent: 0, cap: 0 }),
    failed,
  })
})
app.post('/api/settings', (req, res) => {
  settingsSave(req.body || {})
  res.json({ settings: publicSettings() })
})

/**
 * Settings as the page may see them. The lock hash and salt never leave the process: they used to
 * be handed out with every /api/state call, which put the stored PIN in the page's memory.
 */
function publicSettings() {
  const s = settingsGet()
  const lock = s.lock || {}
  const worker = s.autoReply?.worker || {}
  return {
    ...s,
    autoReply: {
      ...(s.autoReply || {}),
      // The worker key is a secret: the page may know whether one is set, never what it is.
      worker: { enabled: !!worker.enabled, url: worker.url || '', clientId: worker.clientId ?? null, timeoutMs: worker.timeoutMs || 10000, hasKey: !!worker.key },
    },
    lock: {
      enabled: !!(lock.enabled && lock.pinHash),
      hasPin: !!lock.pinHash,
      offered: !!lock.offered,
      idleMinutes: Number(lock.idleMinutes) || 5,
      pinLength: Number(lock.pinLength) || 0,
    },
  }
}

// The page calls this when the app goes to the background: the portable engine keeps the database
// in memory and writes it on a short timer, so a suspend right after a change could lose it.
// The settings screen's "جرّب" button: one question to the outside bot, and exactly what came back.
app.post('/api/auto/worker/test', wrap(async (req, res) => {
  const question = String(req.body?.question || '').trim()
  if (!question) throw Object.assign(new Error('اكتب سؤال تجربة الأول.'), { statusCode: 400 })
  // The whole answer, including why it failed, so the card can say what happened instead of
  // leaving him to guess whether the key, the address or the bot itself is wrong.
  const out = await askWorkerOnce(question)
  res.json({
    ok: !!out.ok,
    reason: out.reason || null,
    status: out.status ?? null,
    endpoint: out.endpoint || null,
    timeoutMs: out.timeoutMs ?? null,
    raw: out.raw || '',
    hit: out.hit || null,
  })
}))

app.post('/api/flush', (req, res) => res.json({ ok: flushDatabase() }))

/* -------------------------------------------------------------------- lock */

/**
 * The lock guards the screen, not the database: the file on the device is still readable by anyone
 * holding the device, so this is about a borrowed phone showing no chats, and nothing more.
 */
function pinDigest(pin, salt) {
  return crypto.pbkdf2Sync(String(pin), salt, 120000, 32, 'sha256').toString('hex')
}

function lockState() {
  const l = settingsGet().lock || {}
  // The lock screen has to draw exactly as many boxes as the PIN he chose, or a four digit PIN can
  // never be entered on a six box screen. The length is not a secret; the digits still are.
  const pinLength = Number(l.pinLength) || 4
  return { enabled: !!(l.enabled && l.pinHash), hasPin: !!l.pinHash, offered: !!l.offered, idleMinutes: Number(l.idleMinutes) || 5, pinLength }
}

function pinMatches(pin, lock) {
  if (!lock?.pinHash || !lock?.pinSalt) return false
  const given = Buffer.from(pinDigest(pin, lock.pinSalt), 'hex')
  const stored = Buffer.from(lock.pinHash, 'hex')
  return given.length === stored.length && crypto.timingSafeEqual(given, stored)
}

const PIN_SHAPE = /^\d{4,6}$/

app.get('/api/lock', (req, res) => res.json(lockState()))

app.post('/api/lock/verify', (req, res) => {
  const lock = settingsGet().lock || {}
  const pin = String(req.body?.pin || '')
  if (!pinMatches(pin, lock)) return res.status(403).json({ ok: false, error: 'الرقم غلط.' })
  res.json({ ok: true })
})

/** Setting or changing the PIN. Changing one he already set needs the old PIN. */
app.post('/api/lock/set', (req, res) => {
  const lock = settingsGet().lock || {}
  const pin = String(req.body?.pin || '')
  const currentPin = String(req.body?.currentPin || '')
  if (!PIN_SHAPE.test(pin)) return res.status(400).json({ error: 'الرقم السري من 4 لـ 6 أرقام.' })
  if (lock.pinHash && !pinMatches(currentPin, lock)) return res.status(403).json({ error: 'الرقم الحالي غلط.' })
  const salt = crypto.randomBytes(16).toString('hex')
  settingsSave({ lock: { enabled: true, offered: true, pinHash: pinDigest(pin, salt), pinSalt: salt, pinLength: pin.length, idleMinutes: Number(lock.idleMinutes) || 5 } })
  res.json(lockState())
})

app.post('/api/lock/off', (req, res) => {
  const lock = settingsGet().lock || {}
  if (!pinMatches(String(req.body?.pin || ''), lock)) return res.status(403).json({ error: 'الرقم غلط.' })
  settingsSave({ lock: { enabled: false, offered: true, pinHash: '', pinSalt: '', pinLength: 0, idleMinutes: Number(lock.idleMinutes) || 5 } })
  res.json(lockState())
})

/** He saw the first-run screen and said not now. It does not come back on its own. */
app.post('/api/lock/skip', (req, res) => {
  const lock = settingsGet().lock || {}
  settingsSave({ lock: { ...lock, offered: true } })
  res.json(lockState())
})

app.post('/api/lock/idle', (req, res) => {
  const lock = settingsGet().lock || {}
  const idleMinutes = Math.max(0, Math.min(60, Number(req.body?.idleMinutes ?? 5) || 0))
  settingsSave({ lock: { ...lock, idleMinutes } })
  res.json(lockState())
})

/* ---------------------------------------------------------------- preview */

function previewPayload(body = {}) {
  const { message = '', target = {}, batchSize, batchPauseSec, delayMin, delayMax, dryRun = false } = body
  const recipients = resolveTarget(target)
  const sample = recipients.slice(0, 20).map((r) => {
    const { text, missing } = sender.renderMessage(message, r)
    return { id: r.id, name: r.name, number: r.number, text, missing, invalid: r.invalid }
  })
  const missingFields = [...new Set(sample.flatMap((s) => s.missing))]
  const s = settingsGet()
  const size = Math.max(1, Math.min(Number(batchSize) || s.batchSize, 100))
  const readiness = camp.readiness({
    recipients: recipients.map((r) => ({ phone: r.number })),
    batchSize: size,
    batchPauseSec: batchPauseSec ?? s.batchPauseSec,
    delayMin: delayMin ?? s.delayMin,
    delayMax: delayMax ?? s.delayMax,
    dryRun: !!dryRun,
  })
  const audience =
    target.type === 'tags'
      ? (() => {
          const include = (Array.isArray(target.include) ? target.include : []).map(Number).filter(Boolean)
          const exclude = (Array.isArray(target.exclude) ? target.exclude : []).map(Number).filter(Boolean)
          const matched = include.length
            ? db
                .prepare(
                  `SELECT COUNT(DISTINCT contact_id) AS n FROM contact_tags WHERE tag_id IN (${include.map(() => '?').join(',')})`,
                )
                .get(...include)?.n || 0
            : db.prepare('SELECT COUNT(*) AS n FROM contacts').get()?.n || 0
          const excluded = exclude.length
            ? db
                .prepare(
                  `SELECT COUNT(DISTINCT contact_id) AS n FROM contact_tags WHERE tag_id IN (${exclude.map(() => '?').join(',')})`,
                )
                .get(...exclude)?.n || 0
            : 0
          const dnc = include.length
            ? db
                .prepare(
                  `SELECT COUNT(DISTINCT c.id) AS n FROM contacts c JOIN contact_tags ct ON ct.contact_id = c.id
                    WHERE ct.tag_id IN (${include.map(() => '?').join(',')}) AND c.dnc = 1`,
                )
                .get(...include)?.n || 0
            : db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE dnc = 1').get()?.n || 0
          return { matched, excluded, dnc }
        })()
      : null
  return {
    total: recipients.length,
    audience,
    batchSize: size,
    batchCount: Math.ceil(recipients.length / size) || 0,
    sample,
    missingFields,
    placeholders: sender.findPlaceholders(message),
    readiness,
  }
}

app.post('/api/preview', (req, res) => res.json(previewPayload(req.body || {})))

/* ------------------------------------------------------------------- send */

app.post('/api/send', wrap(async (req, res) => {
  const { message = '', image = null, target = {}, batchSize, batchPauseSec, delayMin, delayMax, dryRun = false, confirm = false } = req.body || {}
  if (!dryRun && confirm !== true) {
    throw Object.assign(new Error('الإرسال محتاج تأكيد صريح بعد المعاينة.'), { statusCode: 428 })
  }
  const s = settingsGet()
  const recipients = resolveTarget(target)
  if (!dryRun) {
    const check = camp.readiness({
      recipients: recipients.map((r) => ({ phone: r.number })),
      batchSize: batchSize ?? s.batchSize,
      batchPauseSec: batchPauseSec ?? s.batchPauseSec,
      delayMin: delayMin ?? s.delayMin,
      delayMax: delayMax ?? s.delayMax,
    })
    if (!check.ok) {
      const err = new Error(check.blocking.map((b) => b.text).join(' '))
      err.statusCode = 409
      throw err
    }
  }
  res.json(
    await sender.start({
      recipients,
      message,
      image: dataUrlToBuffer(image),
      batchSize: batchSize ?? s.batchSize,
      batchPauseSec: batchPauseSec ?? s.batchPauseSec,
      delayMin: (delayMin ?? s.delayMin) * 1000,
      delayMax: (delayMax ?? s.delayMax) * 1000,
      dryRun: !!dryRun,
    }),
  )
}))

app.post('/api/send/stop', (req, res) => res.json({ stopping: sender.stop() }))
app.get('/api/send', (req, res) => res.json(sender.summary()))

/* --------------------------------------------------------------- campaigns */

app.get('/api/campaigns', (req, res) => {
  res.json({ campaigns: camp.campaignsList(), running: camp.activeCampaignIds() })
})

app.post('/api/campaigns', (req, res) => {
  const { name, message = '', templateId = null, target = {}, batchSize, batchPauseSec, delayMin, delayMax, scheduledAt = null, saveDraft = false } = req.body || {}
  if (!String(message).trim()) return res.status(400).json({ error: 'اكتب رسالة الحملة.' })
  const recipients = resolveTarget(target).map((r) => r.id)
  const s = settingsGet()
  const campaign = camp.campaignCreate({
    name,
    message,
    templateId,
    recipients,
    batchSize: batchSize ?? s.batchSize,
    batchPauseSec: batchPauseSec ?? s.batchPauseSec,
    delayMin: delayMin ?? s.delayMin,
    delayMax: delayMax ?? s.delayMax,
    scheduledAt,
    status: scheduledAt ? 'scheduled' : 'draft',
  })
  if (!saveDraft && !scheduledAt) {
    camp.startCampaign(campaign.id).catch((err) => console.error('campaign start failed:', err?.message || err))
  }
  res.json({ campaign: camp.campaignGet(campaign.id) })
})

app.get('/api/campaigns/:id', (req, res) => {
  const campaign = camp.campaignGet(Number(req.params.id))
  if (!campaign) return res.status(404).json({ error: 'الحملة مش موجودة.' })
  res.json({ campaign, recipients: camp.campaignRecipients(Number(req.params.id), { status: req.query.status || '', q: req.query.q || '' }) })
})

app.get('/api/campaigns/:id/replies', (req, res) => {
  const data = camp.campaignReplies(Number(req.params.id))
  if (!data) return res.status(404).json({ error: 'الحملة مش موجودة.' })
  res.json(data)
})

/** Builds the follow-up as a draft campaign for the people who did not answer. It never sends. */
app.post('/api/campaigns/:id/followup', wrap(async (req, res) => {
  const out = camp.campaignFollowupDraft(Number(req.params.id), {
    message: String(req.body?.message || ''),
    name: String(req.body?.name || ''),
  })
  res.json({ ok: true, ...out })
}))

app.get('/api/campaigns/:id/preflight', (req, res) => {
  const campaign = camp.campaignGet(Number(req.params.id))
  if (!campaign) return res.status(404).json({ error: 'الحملة مش موجودة.' })
  const pending = db.prepare(`SELECT phone FROM campaign_recipients WHERE campaign_id = ? AND status = 'pending'`).all(campaign.id)
  res.json({
    readiness: camp.readiness({
      recipients: pending,
      campaignId: campaign.id,
      batchSize: campaign.batch_size,
      batchPauseSec: campaign.batch_pause_sec,
      delayMin: campaign.delay_min,
      delayMax: campaign.delay_max,
    }),
  })
})

app.patch('/api/campaigns/:id', (req, res) => {
  const campaign = camp.campaignUpdate(Number(req.params.id), req.body || {})
  if (!campaign) return res.status(404).json({ error: 'الحملة مش موجودة.' })
  res.json({ campaign })
})

app.delete('/api/campaigns/:id', (req, res) => {
  const id = Number(req.params.id)
  if (camp.isRunning(id)) return res.status(409).json({ error: 'الحملة شغالة، أوقفها الأول.' })
  res.json({ deleted: camp.campaignDelete(id) })
})

app.post('/api/campaigns/:id/recipients', (req, res) => {
  const added = camp.addRecipients(Number(req.params.id), (req.body?.ids || []).map(Number))
  res.json({ added, campaign: camp.campaignGet(Number(req.params.id)) })
})

app.post('/api/campaigns/:id/start', wrap(async (req, res) => {
  res.json(await camp.startCampaign(Number(req.params.id), { dryRun: !!req.body?.dryRun }))
}))

app.post('/api/campaigns/:id/pause', (req, res) => res.json({ campaign: camp.pauseCampaign(Number(req.params.id)) }))
app.post('/api/campaigns/:id/stop', (req, res) => res.json({ campaign: camp.stopCampaign(Number(req.params.id)) }))
app.post('/api/campaigns/:id/retry', (req, res) => res.json({ ...camp.retryFailed(Number(req.params.id)), campaign: camp.campaignGet(Number(req.params.id)) }))

/* ---------------------------------------------------------------- send log */

app.get('/api/log', (req, res) => {
  res.json({
    ...sendLog({
      q: req.query.q || '',
      status: req.query.status || '',
      campaignId: req.query.campaign ? Number(req.query.campaign) : null,
      from: req.query.from || '',
      to: req.query.to || '',
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 100,
    }),
    summary: logSummary(),
  })
})

const LOG_COLUMNS = [
  ['المستلم', (r) => r.name],
  ['الرقم', (r) => `+${r.phone}`],
  ['الحملة', (r) => r.campaign_name || ''],
  ['الحالة', (r) => r.status],
  ['المحاولات', (r) => r.attempts],
  ['السبب', (r) => r.error || ''],
  ['معرف العملية', (r) => r.op_id],
  ['وقت الإرسال', (r) => r.sent_at || ''],
  ['آخر تحديث', (r) => r.updated_at],
  ['النص المرسل', (r) => r.rendered || ''],
]

app.get('/api/log/export', wrap(async (req, res) => {
  const { rows } = sendLogAll({
    q: req.query.q || '',
    status: req.query.status || '',
    campaignId: req.query.campaign ? Number(req.query.campaign) : null,
    from: req.query.from || '',
    to: req.query.to || '',
  })
  await sendTable(res, { filename: `send-log-${Date.now()}`, columns: LOG_COLUMNS, rows, format: String(req.query.format || 'csv').toLowerCase() })
}))

/* ------------------------------------------------------------ backup */

app.get('/api/backup', wrap(async (req, res) => {
  const file = path.join(DATA_DIR, `backup-${Date.now()}.db`)
  backupTo(file)
  res.download(file, path.basename(file), () => {
    fs.unlink(file, () => {})
  })
}))

app.post('/api/restore', wrap(async (req, res) => {
  const buffer = dataUrlToBuffer(req.body?.file, 200 * 1024 * 1024)
  if (!buffer) throw Object.assign(new Error('ارفع ملف النسخة الاحتياطية.'), { statusCode: 400 })
  if (buffer.subarray(0, 15).toString('utf8') !== 'SQLite format 3') {
    throw Object.assign(new Error('الملف مش قاعدة بيانات SQLite.'), { statusCode: 400 })
  }
  const incoming = `${databaseFile()}.incoming`
  fs.writeFileSync(incoming, buffer)
  res.json({ ok: true, restartRequired: true, message: 'النسخة اتحفظت للحساب ده. اقفل الأداة وشغّلها تاني عشان تتفعّل.' })
}))

/* -------------------------------------------------------------------- SSE */

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  // Headers go out immediately: a stream the phone thinks is still connecting is a stream it gives
  // up on, which is what the repeated EVENTSOURCE FAILED lines in his log were.
  if (typeof res.flushHeaders === 'function') res.flushHeaders()
  if (req.socket) {
    // No buffering and no idle timeout on this socket: the whole point is that it stays open.
    if (typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true)
    if (typeof req.socket.setTimeout === 'function') req.socket.setTimeout(0)
    if (typeof req.socket.setKeepAlive === 'function') req.socket.setKeepAlive(true)
  }
  const send = (payload) => {
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    } catch {
      /* a client that has gone away must not throw into the event bus */
    }
  }
  send({ type: 'status', data: wa.snapshot() })
  send({ type: 'send', data: sender.summary() })
  const unsubscribe = wa.subscribe(send)
  // Ten seconds, not twenty-five: the phone's web view gives up on a stream that goes quiet, and a
  // short ping also proves the server is alive between real events.
  const heartbeat = setInterval(() => send({ type: 'ping', at: Date.now() }), 10000)
  const stop = () => {
    clearInterval(heartbeat)
    unsubscribe()
  }
  req.on('close', stop)
  req.on('error', stop)
  res.on('error', stop)
})

app.use((err, req, res, next) => {
  const status = err.statusCode || 500
  console.error(`[req] ${req.method} ${req.originalUrl} failed: ${err && err.stack ? err.stack : err}`)
  if (res.headersSent) {
    // Nothing can be sent now, but the request must at least be closed rather than left hanging.
    return res.end()
  }
  res.status(status).json({ error: String((err && err.message) || err), blocking: err.blocking || undefined, code: err.code })
})

// Last line of defence: a throw from a callback outside the promise chain would otherwise take the
// whole process down and leave the page with a dead server.
process.on('uncaughtException', (err) => {
  console.error(`[fatal] uncaught exception: ${err && err.stack ? err.stack : err}`)
})
process.on('unhandledRejection', (err) => {
  console.error(`[fatal] unhandled rejection: ${err && err.stack ? err.stack : err}`)
})

if (dbIsOpen()) {
  const recovered = camp.recoverInterrupted()
  if (recovered.interrupted) console.log(`  ${recovered.interrupted} interrupted sends marked failed (never re-sent automatically).`)
  camp.startScheduler()
}

// Local-first: the panel answers on this machine only. Set HOST=0.0.0.0 to expose it on a
// server (behind HTTPS and APP_PASSWORD).
const HOST = process.env.HOST || '127.0.0.1'

const server = app.listen(PORT, HOST, () => {
  console.log(`\n  Wa.Control ${VERSION} — Qodra:  http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`)
  console.log(PASSWORD ? '  Password protection is ON.' : '  No password set (local use).')
  console.log(`  Data folder: ${DATA_DIR}`)
  if (legacy.migrated) console.log('  Existing data was moved into the first account.')
  if (reopened) console.log(`  Reopened account ${reopened.id}${reopened.number ? ` (+${reopened.number})` : ''}.`)
  console.log('')
  if (reopened) buildSearchIndex()
  if (reopened) wa.connect().catch((err) => console.error('Could not start WhatsApp:', err?.message || err))
})

// A port already taken is the one failure that used to look like "the app is broken" with no
// message anywhere: the process stayed up with no listener and the shell's retry only re-probed
// HTTP. Say it in the log, once, in words that name the port.
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`  The port ${PORT} is already in use. Another Wa.Control is probably still running; close it and start again.`)
  } else {
    console.error(`  The server could not start: ${err?.message || err}`)
  }
  process.exitCode = 1
})

// WebKit pools connections and reuses them. Under jitless a single query can hold the loop for
// seconds, Node drops the socket at its 5s idle timeout, and WebKit then reuses a connection that
// is already closed: the page sees that as "Load failed". Give WebKit far more room than Node's
// default before a socket is closed.
server.keepAliveTimeout = 65000
server.headersTimeout = 66000
// 1.0.34 builds both artefacts from the review fixes.
