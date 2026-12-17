import { DatabaseSync, engine as dbEngine } from './sqlite-driver.js'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'

// In a packaged executable the data folder sits next to the program, so it survives restarts
// and moves with it; running from source keeps ./data as before.
const PACKAGED_DIR = (() => {
  if (process.pkg) return path.dirname(process.execPath) // pkg-built binary
  // Single-file executables (Node SEA) run from the program's own path. Node 18 (the iOS
  // runtime) has no node:sea, hence the optional lookup.
  try {
    return globalThis.__waIsSea ? path.dirname(process.execPath) : null
  } catch {
    return null
  }
})()
export const DATA_DIR = path.resolve(
  process.env.DATA_DIR || (PACKAGED_DIR ? path.join(PACKAGED_DIR, 'data') : path.join(process.cwd(), 'data')),
)

fs.mkdirSync(DATA_DIR, { recursive: true })

export const ENGINE = dbEngine

const now = () => new Date().toISOString()

/* ---------------------------------------------------------------- schema */

// One database per account, so there is nothing here that says which number a row belongs to:
// the file it lives in is the number. The consent columns of 1.0.7 are gone; an upgraded
// database still carries them, and nothing reads them any more.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,
  alt_phone TEXT,
  name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  source_detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  dnc INTEGER NOT NULL DEFAULT 0,
  dnc_at TEXT,
  dnc_reason TEXT,
  notes TEXT,
  fields TEXT
);
CREATE INDEX IF NOT EXISTS contacts_name_idx ON contacts(name);
CREATE INDEX IF NOT EXISTS contacts_created_idx ON contacts(created_at);

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contact_tags (
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (contact_id, tag_id)
);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  vip INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, contact_id)
);

CREATE TABLE IF NOT EXISTS templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  template_id INTEGER,
  status TEXT NOT NULL DEFAULT 'draft',
  batch_size INTEGER NOT NULL DEFAULT 5,
  batch_pause_sec INTEGER NOT NULL DEFAULT 60,
  delay_min INTEGER NOT NULL DEFAULT 8,
  delay_max INTEGER NOT NULL DEFAULT 20,
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS campaign_recipients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  op_id TEXT NOT NULL UNIQUE,
  rendered TEXT,
  error TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(campaign_id, contact_id)
);
CREATE INDEX IF NOT EXISTS cr_campaign_idx ON campaign_recipients(campaign_id, status);

-- What actually came in and went out on this number. WhatsApp keeps the truth; this table keeps
-- what this account has seen, so a thread can be read inside the app. A message is identified by
-- its WhatsApp id, which is what makes the history sync and a live event store the same row once.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_id TEXT NOT NULL UNIQUE,
  chat_phone TEXT NOT NULL,
  chat_jid TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  body TEXT NOT NULL DEFAULT '',
  status TEXT,
  error TEXT,
  reply_to_id TEXT,
  reply_body TEXT,
  sent_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat_idx ON messages(chat_phone, sent_at DESC);
CREATE INDEX IF NOT EXISTS messages_sent_idx ON messages(sent_at DESC);

-- Every word a message can be found by, so a search across all conversations reads an index
-- instead of re-reading every message. The iOS engine has no full-text search module, so this
-- is a plain table, which behaves the same on both engines.
CREATE TABLE IF NOT EXISTS message_words (
  message_id INTEGER NOT NULL,
  word TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS message_words_idx ON message_words(word, message_id);

-- The automatic reply: what he wrote, what it answers, and one row per incoming message the
-- automation has already considered so the same message can never be answered twice.
CREATE TABLE IF NOT EXISTS auto_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  keyword TEXT NOT NULL,
  word TEXT NOT NULL,
  reply TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS auto_rules_word_idx ON auto_rules(word);

CREATE TABLE IF NOT EXISTS auto_handled (
  message_id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auto_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  rule_id INTEGER,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS auto_log_phone_idx ON auto_log(phone, at DESC);

-- The bot's facts, written by him. The bot answers with the stored text word for word and never
-- makes one up: anything it has no fact for becomes a question waiting for him.
CREATE TABLE IF NOT EXISTS knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  keywords TEXT NOT NULL,
  answer TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  hits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One row per incoming message the bot could not answer, so the gap is visible instead of silent.
CREATE TABLE IF NOT EXISTS auto_misses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  body TEXT NOT NULL,
  at TEXT NOT NULL,
  handled INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS auto_misses_open_idx ON auto_misses(handled, at DESC);

-- The chat list WhatsApp itself sends (chats.set / chats.upsert). Without this the conversation
-- list only knows chats that have a stored message, so a linked device with contacts but no
-- history showed an empty list.
CREATE TABLE IF NOT EXISTS wa_chats (
  phone TEXT PRIMARY KEY,
  name TEXT,
  unread INTEGER NOT NULL DEFAULT 0,
  last_at TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Per conversation: what the list needs that the messages themselves do not say.
CREATE TABLE IF NOT EXISTS chat_state (
  chat_phone TEXT PRIMARY KEY,
  unread INTEGER NOT NULL DEFAULT 0,
  last_read_at TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  auto_off INTEGER NOT NULL DEFAULT 0
);
`

/* ----------------------------------------------------------- open / close */

let handle = null
let dbFile = null

/**
 * Opens one account's database and makes it the live one. Called by the accounts layer, which
 * owns which account is open; nothing else in the app has to know a file name.
 */
export function openDatabase(file) {
  closeDatabase()
  fs.mkdirSync(path.dirname(file), { recursive: true })

  // A restore uploaded in a previous run is applied before the database is opened.
  const incoming = `${file}.incoming`
  if (fs.existsSync(incoming)) {
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.before-restore`)
    fs.copyFileSync(incoming, file)
    fs.rmSync(incoming, { force: true })
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true })
    console.log('  Restored the database from the uploaded backup.')
  }

  handle = new DatabaseSync(file)
  dbFile = file
  try {
    handle.exec('PRAGMA journal_mode = WAL')
  } catch {
    /* the in-memory engine has no journal modes */
  }
  handle.exec('PRAGMA foreign_keys = ON')
  handle.exec(SCHEMA)
  migrateChatColumns(handle)
  migrateSearchIndex(handle)
  return handle
}

/**
 * A database made by an older build has the old tables, and CREATE TABLE IF NOT EXISTS leaves
 * them exactly as they were. Adding a column is the only change so far that a running install
 * needs, so it is done by looking rather than by a version number.
 */
function migrateSearchIndex(conn) {
  try {
    const version = conn.prepare("SELECT value FROM settings WHERE key = 'search_index_version'").get()?.value
    if (String(version || '') === '4') return
    conn.exec('DELETE FROM message_words')
    conn.exec("INSERT INTO settings (key, value) VALUES ('search_index_upto', '0') ON CONFLICT(key) DO UPDATE SET value = '0'")
    conn.exec("INSERT INTO settings (key, value) VALUES ('search_index_version', '4') ON CONFLICT(key) DO UPDATE SET value = '4'")
  } catch (err) {
    console.log(`[db] search index version check failed: ${err?.message || err}`)
  }
}

function migrateChatColumns(conn) {
  const add = (table, column, ddl) => {
    let cols = []
    try {
      cols = conn.prepare(`PRAGMA table_info(${table})`).all()
    } catch {
      return
    }
    if (!cols.some((c) => c.name === column)) {
      try {
        conn.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
      } catch (err) {
        console.log(`[db] adding ${table}.${column} failed: ${err?.message || err}`)
      }
    }
  }
  add('messages', 'reply_to_id', 'reply_to_id TEXT')
  add('messages', 'reply_body', 'reply_body TEXT')
  add('chat_state', 'pinned', 'pinned INTEGER NOT NULL DEFAULT 0')
  add('chat_state', 'auto_off', 'auto_off INTEGER NOT NULL DEFAULT 0')
  // What the answer answered, so the same words twice in a row can be left alone.
  add('auto_log', 'answer_to', 'answer_to TEXT')
}

export function closeDatabase() {
  if (!handle) return
  try {
    if (typeof handle.flush === 'function') handle.flush()
  } catch {
    /* nothing left to save */
  }
  try {
    if (typeof handle.close === 'function') handle.close()
  } catch {
    /* already closed */
  }
  handle = null
  dbFile = null
  resetWordStatement()
}

export const isOpen = () => Boolean(handle)
export const databaseFile = () => dbFile

function live() {
  if (!handle) {
    throw Object.assign(new Error('مفيش حساب مفتوح. افتح حساب الأول.'), { statusCode: 409, code: 'no-account' })
  }
  return handle
}

/**
 * The rest of the app calls db.prepare()/db.exec() exactly as before; this forwards to whatever
 * database is open right now. Statements are prepared per call, so a closed handle is never
 * reused across an account switch.
 */
export const db = {
  prepare: (sql) => live().prepare(sql),
  exec: (sql) => live().exec(sql),
  get flush() {
    return handle && typeof handle.flush === 'function' ? handle.flush.bind(handle) : undefined
  },
}

/** Write everything now. The page calls this when the app goes to the background. */
export function flushDatabase() {
  try {
    if (handle && typeof handle.flush === 'function') handle.flush()
    return true
  } catch (err) {
    console.log(`[db] flush failed: ${err?.message || err}`)
    return false
  }
}

/* --------------------------------------------------------------- helpers */

/**
 * Normalises a phone number to digits with country code. Egyptian local numbers get 20.
 * The Excel import has always done this; manual entry did not, so a number typed the way people
 * actually type it (01001234567) was stored verbatim and then addressed as
 * 01001234567@s.whatsapp.net, which is not a real WhatsApp address: the send "succeeded" and
 * nothing arrived. One normaliser for every path.
 */
export function normalisePhone(raw, defaultCountry = '20') {
  let digits = String(raw ?? '').replace(/[^\d+]/g, '')
  if (!digits) return null
  if (digits.startsWith('+')) digits = digits.slice(1)
  if (digits.startsWith('00')) digits = digits.slice(2)
  if (!digits) return null
  if (digits.length === 11 && digits.startsWith('0')) return defaultCountry + digits.slice(1)
  if (digits.length === 10 && digits.startsWith('1')) return defaultCountry + digits
  if (digits.length < 8 || digits.length > 15) return null
  return digits
}

/**
 * A number WhatsApp can actually address: digits, international, no leading zero, and no longer
 * than 13 digits. Anything longer is a lid, which is an internal id and not an address a message
 * can be delivered to.
 */
export function isSendablePhone(phone) {
  return /^[1-9]\d{7,12}$/.test(String(phone || '').replace(/\D/g, ''))
}

/**
 * How many digits a real number has for a calling code, as [min, max] on the whole international
 * number. Length alone cannot separate a phone number from a WhatsApp LID: a LID is 14 to 16
 * digits and looks exactly like one. The calling code can, because a number that starts with 20
 * and runs to 15 digits is not an Egyptian number. Codes not listed here are treated as unknown
 * and never rejected on length.
 */
const CALLING_CODE_LENGTHS = [
  ['1', 11, 11], ['7', 11, 11], ['20', 12, 12], ['27', 11, 11], ['30', 12, 12], ['31', 11, 11],
  ['32', 11, 11], ['33', 11, 11], ['34', 11, 11], ['36', 11, 11], ['39', 10, 13], ['40', 11, 11],
  ['41', 11, 11], ['43', 12, 12], ['44', 12, 12], ['45', 10, 10], ['46', 11, 11], ['47', 10, 10],
  ['48', 11, 11], ['49', 10, 13], ['51', 11, 11], ['52', 12, 12], ['53', 10, 10], ['54', 12, 12],
  ['55', 12, 13], ['56', 11, 11], ['57', 11, 11], ['58', 12, 12], ['60', 11, 11], ['61', 11, 11],
  ['62', 12, 13], ['63', 12, 12], ['64', 11, 11], ['65', 10, 10], ['66', 11, 11], ['81', 11, 11],
  ['82', 12, 12], ['84', 11, 11], ['86', 13, 13], ['90', 12, 12], ['91', 12, 12], ['92', 12, 12],
  ['93', 11, 11], ['94', 11, 11], ['95', 11, 11], ['98', 12, 12], ['212', 11, 11], ['213', 11, 11],
  ['216', 10, 10], ['218', 11, 11], ['220', 10, 10], ['221', 11, 11], ['233', 11, 11],
  ['234', 12, 12], ['249', 11, 11], ['251', 11, 11], ['254', 11, 11], ['255', 11, 11],
  ['256', 11, 11], ['380', 12, 12], ['375', 12, 12], ['373', 10, 10], ['374', 10, 10],
  ['880', 12, 12], ['886', 11, 11], ['852', 10, 10], ['855', 11, 11], ['856', 11, 11],
  ['961', 10, 10], ['962', 11, 11], ['963', 11, 11], ['964', 12, 12], ['965', 10, 10],
  ['966', 12, 12], ['967', 11, 11], ['968', 10, 10], ['970', 11, 11], ['971', 12, 12],
  ['972', 11, 11], ['973', 10, 10], ['974', 10, 10], ['977', 12, 12], ['994', 11, 11],
  ['995', 11, 11], ['996', 11, 11], ['998', 11, 11],
]

/**
 * One digit of slack on each side of the real range, so a country whose numbering plan I got
 * slightly wrong keeps its contacts. A LID is 14 to 16 digits, so the slack still catches one.
 */
const LENGTH_SLACK = 1

/**
 * True when a stored value could be a real phone number, false when it cannot be one.
 * Unknown calling codes pass on length alone: a number from a country this table does not list is
 * kept rather than guessed at.
 */
export function isPlausiblePhone(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '')
  if (digits.length < 8 || digits.length > 15) return false
  // WhatsApp now hands most contacts over as a lid: a 14 to 16 digit identifier that looks exactly
  // like an international number. They used to land in the contact list as if they were numbers,
  // and the sync skipped them as "not a phone number" on every single run. No real mobile number
  // is longer than 13 digits, so anything longer is a lid and never a contact.
  if (digits.length > 13) return false
  // Longest code first, so 971 (UAE) is not read as 97 (no such code).
  const hit = [...CALLING_CODE_LENGTHS]
    .sort((a, b) => b[0].length - a[0].length)
    .find(([code]) => digits.startsWith(code))
  if (!hit) return true
  return digits.length >= hit[1] - LENGTH_SLACK && digits.length <= hit[2] + LENGTH_SLACK
}

export const jidFor = (phone) => `${String(phone || '').replace(/\D/g, '')}@s.whatsapp.net`
export const phoneFromJid = (jid) => String(jid || '').split('@')[0].split(':')[0]

export function logActivity(kind, detail = '') {
  db.prepare('INSERT INTO activity (kind, detail, at) VALUES (?, ?, ?)').run(kind, String(detail), now())
}

/* ------------------------------------------------------------------ tags */

export function tagsAll() {
  return db.prepare('SELECT id, name, color FROM tags ORDER BY name COLLATE NOCASE').all()
}

export function tagEnsure(name) {
  const clean = String(name || '').trim()
  if (!clean) return null
  const existing = db.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE').get(clean)
  if (existing) return existing.id
  const info = db.prepare('INSERT INTO tags (name, created_at) VALUES (?, ?)').run(clean, now())
  return Number(info.lastInsertRowid)
}

function tagsFor(contactId) {
  return db
    .prepare('SELECT t.id, t.name FROM tags t JOIN contact_tags ct ON ct.tag_id = t.id WHERE ct.contact_id = ? ORDER BY t.name COLLATE NOCASE')
    .all(contactId)
}

function groupsFor(contactId) {
  return db
    .prepare('SELECT g.id, g.name, g.vip FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.contact_id = ? ORDER BY g.name')
    .all(contactId)
}

function shapeContact(row, tags, groups) {
  if (!row) return null
  return {
    id: row.id,
    phone: row.phone,
    jid: jidFor(row.phone),
    altPhone: row.alt_phone || '',
    name: row.name || '',
    source: row.source,
    sourceDetail: row.source_detail || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dnc: !!row.dnc,
    dncAt: row.dnc_at,
    dncReason: row.dnc_reason || '',
    notes: row.notes || '',
    fields: (() => {
      try {
        return row.fields ? JSON.parse(row.fields) : {}
      } catch {
        return {}
      }
    })(),
    tags: tags || tagsFor(row.id),
    groups: groups || groupsFor(row.id),
  }
}

/**
 * Shape a whole page in five queries instead of two per row.
 *
 * Two per row is what killed the app on a big account: 5,000 contacts meant 10,000 statements,
 * and on the phone's portable database engine that is a quarter of a minute of blocked work, so
 * the heartbeat timed out and the whole app showed the error screen.
 */
function shapeContacts(rows) {
  if (!rows.length) return []
  const tagsBy = new Map()
  const groupsBy = new Map()
  for (let start = 0; start < rows.length; start += 400) {
    const ids = rows.slice(start, start + 400).map((r) => r.id)
    const marks = ids.map(() => '?').join(',')
    for (const t of db
      .prepare(
        `SELECT ct.contact_id AS contactId, t.id, t.name FROM tags t JOIN contact_tags ct ON ct.tag_id = t.id
         WHERE ct.contact_id IN (${marks}) ORDER BY t.name COLLATE NOCASE`,
      )
      .all(...ids)) {
      if (!tagsBy.has(t.contactId)) tagsBy.set(t.contactId, [])
      tagsBy.get(t.contactId).push({ id: t.id, name: t.name })
    }
    for (const g of db
      .prepare(
        `SELECT gm.contact_id AS contactId, g.id, g.name, g.vip FROM groups g JOIN group_members gm ON gm.group_id = g.id
         WHERE gm.contact_id IN (${marks}) ORDER BY g.name`,
      )
      .all(...ids)) {
      if (!groupsBy.has(g.contactId)) groupsBy.set(g.contactId, [])
      groupsBy.get(g.contactId).push({ id: g.id, name: g.name, vip: !!g.vip })
    }
  }
  return rows.map((row) => shapeContact(row, tagsBy.get(row.id) || [], groupsBy.get(row.id) || []))
}

/* -------------------------------------------------------------- contacts */

const SORTS = {
  name: 'c.name COLLATE NOCASE ASC',
  name_desc: 'c.name COLLATE NOCASE DESC',
  newest: 'c.created_at DESC',
  oldest: 'c.created_at ASC',
  updated: 'c.updated_at DESC',
}

function contactWhere({ q = '', groupId = null, tagId = null, dnc = null } = {}) {
  const where = []
  const params = []
  if (q) {
    where.push("(c.name LIKE ? OR c.phone LIKE ? OR IFNULL(c.alt_phone, '') LIKE ? OR IFNULL(c.notes, '') LIKE ?)")
    const like = `%${q}%`
    params.push(like, like, like, like)
  }
  if (groupId) {
    where.push('EXISTS (SELECT 1 FROM group_members gm WHERE gm.contact_id = c.id AND gm.group_id = ?)')
    params.push(groupId)
  }
  if (tagId) {
    where.push('EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag_id = ?)')
    params.push(tagId)
  }
  if (dnc === true) where.push('c.dnc = 1')
  if (dnc === false) where.push('c.dnc = 0')
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params }
}

/** The most rows one request may ask for. A page the phone can draw, not the whole account. */
export const CONTACTS_PAGE_MAX = 200

/** Just the ids of every matching contact, so "select all" never has to load the rows. */
export function contactIds({ q = '', sort = 'name', groupId = null, tagId = null, dnc = null } = {}) {
  const filter = contactWhere({ q, groupId, tagId, dnc })
  const order = SORTS[sort] || SORTS.name
  return db.prepare(`SELECT c.id FROM contacts c ${filter.sql} ORDER BY ${order}`).all(...filter.params).map((r) => r.id)
}

export function contactsList({ q = '', sort = 'newest', groupId = null, tagId = null, dnc = null, page = 1, limit = 50 } = {}) {
  const filter = contactWhere({ q, groupId, tagId, dnc })
  const order = SORTS[sort] || SORTS.newest
  const size = Math.min(Math.max(Number(limit) || 50, 1), CONTACTS_PAGE_MAX)
  const offset = (Math.max(Number(page) || 1, 1) - 1) * size

  const total = db.prepare(`SELECT COUNT(*) AS n FROM contacts c ${filter.sql}`).get(...filter.params).n
  const rows = db
    .prepare(`SELECT c.* FROM contacts c ${filter.sql} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...filter.params, size, offset)

  return { total, page: Number(page) || 1, limit: size, contacts: shapeContacts(rows) }
}

/** Every matching contact, for export. No paging: an export that silently stops at 500 is wrong. */
export function contactsAll({ q = '', sort = 'name', groupId = null, tagId = null, dnc = null } = {}) {
  const filter = contactWhere({ q, groupId, tagId, dnc })
  const order = SORTS[sort] || SORTS.name
  return shapeContacts(db.prepare(`SELECT c.* FROM contacts c ${filter.sql} ORDER BY ${order}`).all(...filter.params))
}

export function contactGet(id) {
  return shapeContact(db.prepare('SELECT * FROM contacts WHERE id = ?').get(id))
}

export function contactByPhone(phone) {
  return shapeContact(db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone))
}

export function contactCreate({ name = '', phone, altPhone = '', tags = [], notes = '', source = 'manual', sourceDetail = '', fields = null }) {
  const clean = normalisePhone(phone)
  if (!clean || !isSendablePhone(clean)) {
    throw Object.assign(new Error('الرقم مش مظبوط. اكتبه بكود الدولة من غير أصفار في الأول، مثال: 201001234567.'), {
      statusCode: 400,
    })
  }
  if (contactByPhone(clean)) throw Object.assign(new Error('الرقم ده موجود بالفعل.'), { statusCode: 409 })
  const ts = now()
  const info = db
    .prepare(
      `INSERT INTO contacts (phone, alt_phone, name, source, source_detail, created_at, updated_at, notes, fields)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(clean, altPhone || null, name || '', source, sourceDetail || null, ts, ts, notes || null, fields ? JSON.stringify(fields) : null)
  const id = Number(info.lastInsertRowid)
  setTags(id, tags)
  logActivity('contact.create', `${name} ${clean}`)
  return contactGet(id)
}

export function contactUpdate(id, patch = {}) {
  const current = db.prepare('SELECT * FROM contacts WHERE id = ?').get(id)
  if (!current) throw Object.assign(new Error('جهة الاتصال مش موجودة.'), { statusCode: 404 })
  const ts = now()

  const phone = patch.phone !== undefined ? normalisePhone(patch.phone) : current.phone
  if (patch.phone !== undefined && (!phone || !isSendablePhone(phone))) {
    throw Object.assign(new Error('الرقم مش مظبوط. اكتبه بكود الدولة من غير أصفار في الأول، مثال: 201001234567.'), {
      statusCode: 400,
    })
  }
  if (phone !== current.phone) {
    const clash = contactByPhone(phone)
    if (clash && clash.id !== Number(id)) throw Object.assign(new Error('الرقم ده مستخدم في جهة اتصال تانية.'), { statusCode: 409 })
  }

  const dnc = patch.dnc !== undefined ? (patch.dnc ? 1 : 0) : current.dnc
  const dncAt = patch.dnc !== undefined ? (patch.dnc ? ts : null) : current.dnc_at

  db.prepare(
    `UPDATE contacts SET name = ?, phone = ?, alt_phone = ?, notes = ?, dnc = ?, dnc_at = ?, dnc_reason = ?, updated_at = ? WHERE id = ?`,
  ).run(
    patch.name !== undefined ? patch.name : current.name,
    phone,
    patch.altPhone !== undefined ? patch.altPhone || null : current.alt_phone,
    patch.notes !== undefined ? patch.notes || null : current.notes,
    dnc,
    dncAt,
    patch.dncReason !== undefined ? patch.dncReason || null : current.dnc_reason,
    ts,
    id,
  )

  if (patch.fields !== undefined) {
    db.prepare('UPDATE contacts SET fields = ? WHERE id = ?').run(patch.fields ? JSON.stringify(patch.fields) : null, id)
  }
  if (Array.isArray(patch.tags)) setTags(id, patch.tags)
  logActivity('contact.update', `${id}`)
  return contactGet(id)
}

export function contactDelete(id) {
  const info = db.prepare('DELETE FROM contacts WHERE id = ?').run(id)
  logActivity('contact.delete', `${id}`)
  return info.changes > 0
}

/** Delete a chosen set in one transaction. Returns how many rows actually went. */
export function contactDeleteMany(ids = []) {
  const clean = [...new Set(ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))]
  if (!clean.length) return { removed: 0 }
  let removed = 0
  db.exec('BEGIN')
  try {
    // One statement per few hundred rows, not per row: the phone's engine charges for each call.
    for (let start = 0; start < clean.length; start += 400) {
      const chunk = clean.slice(start, start + 400)
      const marks = chunk.map(() => '?').join(',')
      removed += db.prepare(`DELETE FROM contacts WHERE id IN (${marks})`).run(...chunk).changes
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  logActivity('contact.delete', `${removed} من ${clean.length}`)
  return { removed }
}

/** Contacts that came from WhatsApp but do not hold a number a phone could have. */
export function invalidWhatsAppContacts() {
  if (!isOpen()) return []
  return db
    .prepare("SELECT id, phone, name FROM contacts WHERE source = 'whatsapp'")
    .all()
    .filter((row) => !isPlausiblePhone(row.phone))
}

/**
 * Removes those rows. Only contacts that arrived from WhatsApp are considered, so a number typed
 * in by hand is never touched, and only ones that cannot be a phone number are removed.
 */
export async function purgeInvalidWhatsAppContacts({ chunk = 200 } = {}) {
  if (!isOpen()) return { removed: 0 }
  const rows = invalidWhatsAppContacts()
  if (!rows.length) return { removed: 0 }
  // On a phone the database is sql.js on asm.js and every statement is slow. Deleting five
  // thousand rows in one pass blocks the single thread for minutes, which is what made the
  // heartbeat decide the server was dead. Chunks with a yield between them keep it answering.
  const del = db.prepare('DELETE FROM contacts WHERE id = ?')
  let removed = 0
  for (let i = 0; i < rows.length; i += chunk) {
    db.exec('BEGIN')
    for (const row of rows.slice(i, i + chunk)) {
      del.run(row.id)
      removed += 1
    }
    db.exec('COMMIT')
    await new Promise((resolve) => setImmediate(resolve))
  }
  if (removed) logActivity('contact.purge', `${removed}`)
  return { removed }
}

export function setTags(contactId, tags = []) {
  db.prepare('DELETE FROM contact_tags WHERE contact_id = ?').run(contactId)
  for (const name of tags) {
    const tagId = tagEnsure(name)
    if (tagId) db.prepare('INSERT OR IGNORE INTO contact_tags (contact_id, tag_id) VALUES (?, ?)').run(contactId, tagId)
  }
}

/** Groups contacts that share a phone or an alt phone. */
export function duplicates() {
  const byPhone = db.prepare(`SELECT phone AS key, COUNT(*) AS n, GROUP_CONCAT(id) AS ids FROM contacts GROUP BY phone HAVING n > 1`).all()
  const byAlt = db
    .prepare(
      `SELECT alt_phone AS key, COUNT(*) AS n, GROUP_CONCAT(id) AS ids FROM contacts
       WHERE alt_phone IS NOT NULL AND alt_phone != '' GROUP BY alt_phone HAVING n > 1`,
    )
    .all()
  const seen = new Set()
  const out = []
  for (const row of [...byPhone, ...byAlt]) {
    const ids = String(row.ids)
      .split(',')
      .map(Number)
      .filter(Boolean)
      .sort((a, b) => a - b)
    const key = ids.join('-')
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ key: row.key, contacts: ids.map((id) => contactGet(id)).filter(Boolean) })
  }
  return out
}

export function importContacts(rows = [], { updateExisting = false, sourceDetail = '' } = {}) {
  let added = 0
  let updated = 0
  let duplicates = 0
  let invalid = 0

  for (const row of rows) {
    const phone = String(row.phone || row.number || '').replace(/\D/g, '')
    if (!phone || phone.length < 8 || phone.length > 15) {
      invalid += 1
      continue
    }
    const existing = contactByPhone(phone)
    if (existing) {
      duplicates += 1
      if (updateExisting) {
        contactUpdate(existing.id, {
          name: row.name || existing.name,
          fields: { ...(existing.fields || {}), ...(row.fields || {}) },
        })
        updated += 1
      }
      continue
    }
    contactCreate({
      phone,
      name: row.name || '',
      fields: row.fields || null,
      source: 'import',
      sourceDetail,
    })
    added += 1
  }

  return { total: rows.length, added, updated, duplicates, invalid }
}

export function renderFields(contactId) {
  const row = db.prepare('SELECT fields FROM contacts WHERE id = ?').get(contactId)
  try {
    return row?.fields ? JSON.parse(row.fields) : {}
  } catch {
    return {}
  }
}

/* ---------------------------------------------------------------- groups */

export function groupsAll() {
  return db
    .prepare(
      `SELECT g.id, g.name, g.vip, g.created_at, g.updated_at,
        (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS count
       FROM groups g ORDER BY g.vip DESC, g.name COLLATE NOCASE`,
    )
    .all()
    .map((g) => ({ ...g, vip: !!g.vip }))
}

export function groupCreate({ name, vip = false, contactIds = [] }) {
  const ts = now()
  const info = db.prepare('INSERT INTO groups (name, vip, created_at, updated_at) VALUES (?, ?, ?, ?)').run(String(name).trim(), vip ? 1 : 0, ts, ts)
  const id = Number(info.lastInsertRowid)
  groupAddMembers(id, contactIds)
  logActivity('group.create', name)
  return groupGet(id)
}

export function groupGet(id) {
  const g = db.prepare('SELECT * FROM groups WHERE id = ?').get(id)
  if (!g) return null
  const members = db
    .prepare('SELECT contact_id FROM group_members WHERE group_id = ?')
    .all(id)
    .map((r) => r.contact_id)
  return { ...g, vip: !!g.vip, contactIds: members, count: members.length }
}

export function groupUpdate(id, patch = {}) {
  const g = groupGet(id)
  if (!g) return null
  db.prepare('UPDATE groups SET name = ?, vip = ?, updated_at = ? WHERE id = ?').run(
    patch.name !== undefined ? patch.name : g.name,
    patch.vip !== undefined ? (patch.vip ? 1 : 0) : g.vip ? 1 : 0,
    now(),
    id,
  )
  if (Array.isArray(patch.contactIds)) {
    db.prepare('DELETE FROM group_members WHERE group_id = ?').run(id)
    groupAddMembers(id, patch.contactIds)
  }
  return groupGet(id)
}

export async function groupSetMembersAsync(id, contactIds = []) {
  const g = groupGet(id)
  if (!g) return 0
  db.prepare('DELETE FROM group_members WHERE group_id = ?').run(id)
  const stmt = db.prepare('INSERT OR IGNORE INTO group_members (group_id, contact_id) VALUES (?, ?)')
  let n = 0
  for (let i = 0; i < contactIds.length; i += 1) {
    if (contactIds[i]) {
      stmt.run(id, contactIds[i])
      n += 1
    }
    if ((i + 1) % 200 === 0) await pauseLoop()
  }
  return n
}

export function groupAddMembers(id, contactIds = []) {
  const stmt = db.prepare('INSERT OR IGNORE INTO group_members (group_id, contact_id) VALUES (?, ?)')
  for (const cid of contactIds) if (cid) stmt.run(id, cid)
}

export function groupRemoveMembers(id, contactIds = []) {
  const stmt = db.prepare('DELETE FROM group_members WHERE group_id = ? AND contact_id = ?')
  for (const cid of contactIds) stmt.run(id, cid)
  return groupGet(id)
}

export function tagGroupMembers(groupId, tagName) {
  const tagId = tagEnsure(tagName)
  if (!tagId) return 0
  const members = db.prepare('SELECT contact_id FROM group_members WHERE group_id = ?').all(groupId)
  const stmt = db.prepare('INSERT OR IGNORE INTO contact_tags (contact_id, tag_id) VALUES (?, ?)')
  for (const m of members) stmt.run(m.contact_id, tagId)
  logActivity('group.tag', `${groupId}: ${tagName}`)
  return members.length
}

export function moveMembers(fromGroupId, toGroupId, contactIds = []) {
  const add = db.prepare('INSERT OR IGNORE INTO group_members (group_id, contact_id) VALUES (?, ?)')
  const del = db.prepare('DELETE FROM group_members WHERE group_id = ? AND contact_id = ?')
  for (const id of contactIds) {
    add.run(toGroupId, id)
    if (fromGroupId) del.run(fromGroupId, id)
  }
  logActivity('group.move', `${fromGroupId} -> ${toGroupId}: ${contactIds.length}`)
  return { from: fromGroupId ? groupGet(fromGroupId) : null, to: groupGet(toGroupId) }
}

export function groupDelete(id) {
  const info = db.prepare('DELETE FROM groups WHERE id = ?').run(id)
  return info.changes > 0
}

/* ------------------------------------------------------------- templates */

export function templatesAll() {
  return db.prepare('SELECT * FROM templates ORDER BY updated_at DESC').all()
}

export function templateCreate({ name, body }) {
  const ts = now()
  const info = db
    .prepare('INSERT INTO templates (name, body, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(String(name || '').trim() || 'قالب بدون اسم', String(body || ''), ts, ts)
  return db.prepare('SELECT * FROM templates WHERE id = ?').get(Number(info.lastInsertRowid))
}

export function templateUpdate(id, patch = {}) {
  const t = db.prepare('SELECT * FROM templates WHERE id = ?').get(id)
  if (!t) return null
  db.prepare('UPDATE templates SET name = ?, body = ?, updated_at = ? WHERE id = ?').run(
    patch.name !== undefined ? patch.name : t.name,
    patch.body !== undefined ? patch.body : t.body,
    now(),
    id,
  )
  return db.prepare('SELECT * FROM templates WHERE id = ?').get(id)
}

export function templateDelete(id) {
  return db.prepare('DELETE FROM templates WHERE id = ?').run(id).changes > 0
}

/* --------------------------------------------------------------- settings */

const DEFAULT_SETTINGS = {
  batchSize: 5,
  batchPauseSec: 60,
  delayMin: 8,
  delayMax: 20,
  maxPerRun: 500,
  // A ceiling for one number in one day. Not a WhatsApp rule: a self-imposed limit so a long
  // list cannot turn into a single uninterrupted burst, which is what gets a number reported.
  // It is his to change, and high enough that a normal day never reaches it.
  maxPerDay: 500,
  // Pull the contacts WhatsApp knows for this number when the account opens.
  syncContacts: true,
  // The app lock is off until he sets a PIN. The PIN is stored as a salted hash, never as text.
  lock: { enabled: false, offered: false, pinHash: '', pinSalt: '', idleMinutes: 5 },
  // The automatic reply is off until he sets it up and switches it on himself.
  autoReply: {
    enabled: false,
    rateHours: 12,
    // Up to this many automatic replies per person per window. One was too few: a greeting plus a
    // follow-up question is two replies, and the second one used to be dropped.
    maxReplies: 3,
    useHours: false,
    openFrom: '09:00',
    openTo: '23:00',
    days: [0, 1, 2, 3, 4, 5, 6],
    closedReply: '',
    forbidden: [],
    // A greeting is answered on its own, whatever wording the customer used, and the menu goes
    // after it when the message was only a greeting.
    greetingReply: 'وعليكم السلام ورحمة الله وبركاته 🌿',
    menu: '',
    // An outside bot that answers questions, if he has one. Off until it is switched on, and the
    // local matcher answers whenever it is off, unreachable, or has nothing to say.
    // Ten seconds, because a real menu bot answers in four to six: the old four second default cut
    // off answers that were on their way. A value he already saved is left alone.
    worker: { enabled: false, url: '', key: '', clientId: null, timeoutMs: 10000 },
  },
}

export function settingsGet() {
  const rows = db.prepare('SELECT key, value FROM settings').all()
  const stored = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]))
  const merged = { ...DEFAULT_SETTINGS, ...stored }
  // Settings saved by an older build do not carry the keys added since, and a stored object used to
  // replace the whole default. Without this, a new switch reads as missing on every existing install
  // and the screen shows it blank even though it has a sane default.
  merged.autoReply = { ...DEFAULT_SETTINGS.autoReply, ...(stored.autoReply || {}) }
  merged.lock = { ...DEFAULT_SETTINGS.lock, ...(stored.lock || {}) }
  return merged
}

// Only the settings this app defines can be written. The route is loopback and unauthenticated, so
// without this any key could be invented or overwritten through it.
const SETTINGS_KEYS = new Set(Object.keys(DEFAULT_SETTINGS))

/** A worker address has to be an http(s) URL, or the server would post its key somewhere else. */
function cleanWorker(worker) {
  if (!worker || typeof worker !== 'object') return worker
  const out = { ...worker }
  const url = String(out.url || '').trim()
  if (url && !/^https?:\/\//i.test(url)) {
    console.log(`[settings] refused a worker url that is not http(s): ${url.slice(0, 40)}`)
    out.url = ''
  } else {
    out.url = url
  }
  if (out.clientId !== null && out.clientId !== undefined) out.clientId = String(out.clientId).trim()
  return out
}

export function settingsSave(patch = {}) {
  const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  for (const [key, value] of Object.entries(patch)) {
    if (!SETTINGS_KEYS.has(key)) {
      console.log(`[settings] refused an unknown settings key: ${String(key).slice(0, 40)}`)
      continue
    }
    let clean = value
    if (key === 'autoReply' && value && typeof value === 'object') clean = { ...value, worker: cleanWorker(value.worker) }
    stmt.run(key, JSON.stringify(clean))
  }
  return settingsGet()
}

/* --------------------------------------------------------------- whatsapp */

/** Contacts pushed by the WhatsApp client. Never overwrites a name he set himself. */
const pauseLoop = () => new Promise((resolve) => setTimeout(resolve, 0))

// The iOS engine is single threaded: a few thousand synchronous statements starve the HTTP
// server, the shell heartbeat stops hearing /api/ping and calls the server dead while it is
// fine. Yielding every 200 rows keeps it answering.
export async function upsertWhatsAppContacts(list = []) {
  if (!isOpen()) return { added: 0, skipped: 0 }
  let changed = 0
  let skipped = 0
  const ts = now()
  let seen = 0
  for (const c of list) {
    seen += 1
    if (seen % 200 === 0) await pauseLoop()
    if (!c) continue
    const rawId = c.id || c.jid
    if (!rawId) continue
    // Only a phone address is a contact. WhatsApp also hands out lid, newsletter, broadcast and
    // group addresses; a lid is a 14 to 16 digit identifier that looks exactly like a phone
    // number and used to land in the list as one. Anything that is not a user address is skipped,
    // not stored.
    // WhatsApp may hand the lid over in any of these fields and the phone address in another, so
    // look for the phone address instead of trusting the first field that is set. Taking the first
    // one meant a contact that arrived as { id: <lid>, phoneNumber: <phone> } was skipped even
    // though its real number was right there.
    const options = [c.jid, c.phoneNumber, c.id, rawId].filter((v) => typeof v === 'string' && v)
    const phoneCandidate = options.find((v) => v.endsWith('@s.whatsapp.net'))
    const candidate = String(phoneCandidate || rawId)
    const jid = candidate.includes('@') ? candidate : `${candidate.replace(/\D/g, '')}@s.whatsapp.net`
    if (!jid.endsWith('@s.whatsapp.net')) {
      skipped += 1
      continue
    }
    const phone = phoneFromJid(jid)
    if (!phone || !isPlausiblePhone(phone)) {
      skipped += 1
      continue
    }
    const existing = db.prepare('SELECT id, name FROM contacts WHERE phone = ?').get(phone)
    if (existing) {
      const nextName = c.name || c.notify || ''
      if (nextName && !existing.name) {
        db.prepare('UPDATE contacts SET name = ?, updated_at = ? WHERE id = ?').run(nextName, ts, existing.id)
        changed += 1
      }
      continue
    }
    db.prepare(`INSERT INTO contacts (phone, name, source, source_detail, created_at, updated_at) VALUES (?, ?, 'whatsapp', 'WhatsApp sync', ?, ?)`).run(
      phone,
      c.name || c.notify || '',
      ts,
      ts,
    )
    changed += 1
  }
  return { added: changed, skipped }
}

/* -------------------------------------------------------------- dashboard */

export function dashboard() {
  const count = (sql, ...params) => db.prepare(sql).get(...params).n

  const totalContacts = count('SELECT COUNT(*) AS n FROM contacts')
  const vipContacts = count('SELECT COUNT(DISTINCT gm.contact_id) AS n FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE g.vip = 1')
  const dncCount = count('SELECT COUNT(*) AS n FROM contacts WHERE dnc = 1')
  const groups = count('SELECT COUNT(*) AS n FROM groups')
  const tags = count('SELECT COUNT(*) AS n FROM tags')
  const templates = count('SELECT COUNT(*) AS n FROM templates')
  const last7 = count("SELECT COUNT(*) AS n FROM contacts WHERE created_at >= datetime('now', '-7 days')")

  const bySource = db.prepare('SELECT source, COUNT(*) AS n FROM contacts GROUP BY source ORDER BY n DESC').all()
  const byDay = db
    .prepare("SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM contacts GROUP BY day ORDER BY day DESC LIMIT 14")
    .all()
    .reverse()
  const recentContacts = db.prepare('SELECT * FROM contacts ORDER BY created_at DESC LIMIT 5').all().map(shapeContact)
  const recentActivity = db.prepare('SELECT * FROM activity ORDER BY at DESC LIMIT 10').all()

  return {
    totalContacts,
    vipContacts,
    dncCount,
    groups,
    tags,
    templates,
    last7,
    bySource,
    byDay,
    recentContacts,
    recentActivity,
  }
}

/* ---------------------------------------------------------------- send log */

export function sendLog({ q = '', status = '', campaignId = null, from = '', to = '', page = 1, limit = 100 } = {}) {
  const where = []
  const params = []
  if (q) {
    where.push('(r.name LIKE ? OR r.phone LIKE ? OR c.name LIKE ?)')
    params.push(`%${q}%`, `%${q}%`, `%${q}%`)
  }
  if (status) {
    where.push('r.status = ?')
    params.push(status)
  }
  if (campaignId) {
    where.push('r.campaign_id = ?')
    params.push(Number(campaignId))
  }
  if (from) {
    where.push('r.updated_at >= ?')
    params.push(from)
  }
  if (to) {
    where.push('r.updated_at <= ?')
    params.push(to)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const size = Math.min(Math.max(Number(limit) || 100, 1), 2000)
  const offset = (Math.max(Number(page) || 1, 1) - 1) * size

  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM campaign_recipients r LEFT JOIN campaigns c ON c.id = r.campaign_id ${whereSql}`)
    .get(...params).n
  const rows = db
    .prepare(
      `SELECT r.id, r.campaign_id, c.name AS campaign_name, r.name, r.phone, r.status, r.attempts, r.op_id, r.error, r.rendered, r.sent_at, r.created_at, r.updated_at
       FROM campaign_recipients r LEFT JOIN campaigns c ON c.id = r.campaign_id
       ${whereSql} ORDER BY r.updated_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, size, offset)
  return { total, page: Number(page) || 1, limit: size, rows }
}

export function sendLogAll(filters = {}) {
  const { total, rows } = sendLog({ ...filters, limit: 2000, page: 1 })
  return { total, rows }
}

/* ------------------------------------------------------------ the local day */

/**
 * Egypt's clock, with no ICU. The node inside the iOS app has no Intl at all, so
 * Intl.DateTimeFormat threw the moment anything asked for the local day: the dashboard lost its
 * counters and the screen showed the bare words "Intl is not defined". These are the same rules
 * Egypt uses: +2 all year, and +3 from the last Friday of April at 00:00 until the last Thursday of
 * October at 24:00.
 */
function lastWeekdayOfMonth(year, month, weekday) {
  // month is 0-based, weekday 0 = Sunday. Walk back from the last day of the month.
  const last = new Date(Date.UTC(year, month + 1, 0))
  const back = (last.getUTCDay() - weekday + 7) % 7
  return new Date(Date.UTC(year, month, last.getUTCDate() - back))
}

const HOUR_MS = 3600000

function cairoOffsetMs(instant) {
  const year = instant.getUTCFullYear()
  // DST begins at 00:00 on the last Friday of April, local standard time (+2).
  const dstStart = lastWeekdayOfMonth(year, 3, 5).getTime() - 2 * HOUR_MS
  // DST ends at 24:00 on the last Thursday of October, local daylight time (+3).
  const dstEnd = lastWeekdayOfMonth(year, 9, 4).getTime() + 24 * HOUR_MS - 3 * HOUR_MS
  const at = instant.getTime()
  return (at >= dstStart && at < dstEnd ? 3 : 2) * HOUR_MS
}

/**
 * The start of today and of tomorrow in the user's own timezone, as UTC instants. A cap that resets
 * at UTC midnight is wrong for someone in Cairo: it would hand out a fresh allowance at 2am.
 */
export function dayRange(now = new Date(), timeZone = 'Africa/Cairo') {
  // Cairo is the only zone the app offers. Anything else answers in UTC rather than in a guess.
  const offsetFor = timeZone === 'Africa/Cairo' ? cairoOffsetMs : () => 0
  const offset = offsetFor(now)
  const local = new Date(now.getTime() + offset)
  const startLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
  const from = startLocal - offset
  // The day that ends tomorrow may end on the other side of a clock change, so the end is computed
  // with the offset that applies then.
  const nextLocal = startLocal + 24 * HOUR_MS
  const to = nextLocal - offsetFor(new Date(nextLocal - offset))
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

/**
 * Every message that left this account today, whatever sent it. This used to count campaign
 * recipients only, so a broadcast, a manual reply or an automatic answer never moved the number the
 * daily ceiling is compared against. WhatsApp echoes our own campaign sends back as outgoing
 * messages, so those are excluded by matching them to the campaign row that produced them, and
 * failed sends are not counted at all.
 */
export function sentToday(now = new Date()) {
  const { from, to } = dayRange(now)
  const campaigns = db
    .prepare("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status IN ('sent','delivered') AND COALESCE(sent_at, updated_at) >= ? AND COALESCE(sent_at, updated_at) < ?")
    .get(from, to).n
  const direct = db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m
        WHERE m.direction = 'out'
          AND m.status IN ('sent','delivered','read')
          AND m.sent_at >= ? AND m.sent_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM campaign_recipients r
             WHERE r.phone = m.chat_phone AND r.rendered = m.body AND r.status IN ('sent','delivered')
          )`,
    )
    .get(from, to).n
  return campaigns + direct
}

/** How many more messages may leave today before the daily ceiling is reached. */
export function capLeft(now = new Date()) {
  const cap = Math.max(1, Number(settingsGet().maxPerDay) || 500)
  return Math.max(0, cap - sentToday(now))
}

export function logSummary() {
  const n = (sql, ...params) => db.prepare(sql).get(...params).n
  const day = new Date().toISOString().slice(0, 10)
  return {
    todaySent: n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'sent' AND substr(COALESCE(sent_at, updated_at),1,10) = ?", day),
    todayFailed: n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'failed' AND substr(updated_at,1,10) = ?", day),
    todaySkipped: n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'skipped' AND substr(updated_at,1,10) = ?", day),
    allSent: n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'sent'"),
    allFailed: n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'failed'"),
    pending: n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status IN ('pending','processing')"),
  }
}

export function campaignStats() {
  const n = (sql, ...params) => db.prepare(sql).get(...params).n
  const total = n('SELECT COUNT(*) AS n FROM campaigns')
  const completed = n("SELECT COUNT(*) AS n FROM campaigns WHERE status = 'completed'")
  const running = n("SELECT COUNT(*) AS n FROM campaigns WHERE status = 'running'")
  const sent = n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'sent'")
  const failed = n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'failed'")
  const pending = n("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status IN ('pending','processing')")
  const processed = sent + failed
  return {
    campaigns: total,
    completedCampaigns: completed,
    runningCampaigns: running,
    messagesSent: sent,
    messagesFailed: failed,
    messagesPending: pending,
    successRate: processed ? Math.round((sent / processed) * 1000) / 10 : null,
    recentCampaigns: db.prepare('SELECT id, name, status, created_at, started_at, finished_at FROM campaigns ORDER BY created_at DESC LIMIT 5').all(),
    recentOperations: db
      .prepare(
        `SELECT r.id, r.name, r.phone, r.status, r.error, r.updated_at, c.name AS campaign_name
         FROM campaign_recipients r LEFT JOIN campaigns c ON c.id = r.campaign_id
         ORDER BY r.updated_at DESC LIMIT 8`,
      )
      .all(),
  }
}

export function backupTo(filePath) {
  // The portable engine keeps the database in memory, so a flushed copy is the backup.
  if (typeof db.flush === 'function') {
    db.flush()
    fs.copyFileSync(databaseFile(), filePath)
    return filePath
  }
  db.exec(`VACUUM INTO '${String(filePath).replace(/'/g, "''")}'`)
  return filePath
}

/* -------------------------------------------------------------- migration */

function readLegacy(name, fallback) {
  try {
    const file = path.join(DATA_DIR, name)
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function migrateLegacyJson() {
  if (!isOpen()) return { migrated: false }
  const already = db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n
  if (already > 0) return { migrated: false }

  const legacyContacts = readLegacy('contacts.json', [])
  const legacyGroups = readLegacy('groups.json', [])
  const legacyTemplates = readLegacy('templates.json', [])
  const legacySettings = readLegacy('settings.json', null)

  if (!legacyContacts.length && !legacyGroups.length && !legacyTemplates.length) return { migrated: false }

  let contacts = 0
  for (const c of legacyContacts) {
    const phone = String(c.number || phoneFromJid(c.jid) || '').replace(/\D/g, '')
    if (!phone) continue
    try {
      const created = contactCreate({
        phone,
        name: c.name || c.notify || '',
        source: c.source === 'import' ? 'import' : 'whatsapp',
        sourceDetail: 'legacy',
        fields: c.fields || null,
      })
      if (created) contacts += 1
    } catch {
      /* duplicates are fine */
    }
  }

  let groups = 0
  for (const g of legacyGroups) {
    const ids = (g.ids || [])
      .map((jid) => {
        const phone = phoneFromJid(jid)
        const row = db.prepare('SELECT id FROM contacts WHERE phone = ?').get(phone)
        return row ? row.id : null
      })
      .filter(Boolean)
    groupCreate({ name: g.name, vip: !!g.vip, contactIds: ids })
    groups += 1
  }

  for (const t of legacyTemplates) templateCreate({ name: t.name, body: t.body })
  if (legacySettings) settingsSave(legacySettings)

  return { migrated: true, contacts, groups, templates: legacyTemplates.length }
}

/* ------------------------------------------------------------------ chats */

/** The most rows a chat list or a thread page may return in one request. */
export const CHAT_PAGE_MAX = 60
export const THREAD_PAGE_MAX = 120

const messageKind = (m = {}) => {
  if (m.conversation || m.extendedTextMessage) return 'text'
  if (m.imageMessage) return 'image'
  if (m.videoMessage) return 'video'
  if (m.audioMessage) return 'audio'
  if (m.documentMessage) return 'document'
  if (m.stickerMessage) return 'sticker'
  if (m.locationMessage) return 'location'
  if (m.contactMessage || m.contactsArrayMessage) return 'contact'
  return 'other'
}

const messageText = (m = {}) => {
  if (typeof m.conversation === 'string') return m.conversation
  const extended = m.extendedTextMessage?.text
  if (typeof extended === 'string') return extended
  for (const key of ['imageMessage', 'videoMessage', 'documentMessage']) {
    const caption = m[key]?.caption
    if (typeof caption === 'string' && caption) return caption
  }
  return ''
}

/**
 * The message this one quotes, if it quotes one. WhatsApp puts the quote in the contextInfo of
 * whichever content the message carries, so the first one that has it wins. Only the text and
 * the WhatsApp id are kept: the bubble shows a snippet, and the id is what lets the reply carry
 * the quote back to WhatsApp as well.
 */
const quotedOf = (m = {}) => {
  for (const value of Object.values(m)) {
    const ctx = value?.contextInfo
    if (ctx && ctx.stanzaId && ctx.quotedMessage) {
      const body = messageText(ctx.quotedMessage) || `[${messageKind(ctx.quotedMessage)}]`
      return { id: String(ctx.stanzaId), body: body.slice(0, 240) }
    }
  }
  return null
}

/**
 * Read a WhatsApp message object into the one row this app stores.
 *
 * Only a one-to-one conversation with a real number is kept: a group, a broadcast list or a
 * status post is not a chat between the account and a person, and this screen is about people.
 * A lid address is never stored as a number, exactly like the contact import.
 */
let loggedLidShape = false

export function messageFromBaileys(msg = {}) {
  const key = msg.key || {}
  const fromMe = !!key.fromMe
  // A message that arrived without its content (WhatsApp sends the envelope first and the keys or
  // the body later) is not a message. Storing it used to write kind 'other' under the real message
  // id, and because wa_id is unique the real one was then dropped on retry and the thread kept the
  // stub forever.
  // A group message is not a one-to-one conversation. Its participant field is a phone jid, and
  // taking it as the chat address filed group messages as direct messages from whoever wrote them,
  // counted them unread and let the auto-reply answer them. Groups have no storage of their own yet,
  // so they are left out until they do.
  if (typeof key.remoteJid === 'string' && /@(g\.us|broadcast|newsletter)$/.test(key.remoteJid)) return null
  // A message with no content of its own is a stub: the envelope without the body, or a protocol
  // notice. Only drop it when there is nothing to show - an edit or a revoke carries real text.
  const stub = !msg.message || !Object.keys(msg.message).length
  // Nothing to store, so nothing is stored: without this return an empty envelope was written under
  // the real wa_id as kind 'other' body '[other]', and because wa_id is unique the real message was
  // then dropped on retry and the stub stayed in the thread for good.
  if (stub) return null
  // Every field a message key can carry an address in. Baileys 6.7.x gives senderPn (and, for
  // group traffic, participantPn / participantAlt); remoteJidAlt only exists from 6.8, so reading
  // it alone would miss the phone address on the version this app ships.
  const candidates = fromMe
    ? [key.remoteJid, key.remoteJidAlt]
    : [key.remoteJid, key.remoteJidAlt, key.senderPn, key.senderLid, key.participantPn, key.participantAlt, key.participant]
  const phoneJid = candidates.find((jid) => typeof jid === 'string' && jid.endsWith('@s.whatsapp.net'))
  // WhatsApp addresses most people by a lid now (a long internal id), and only sometimes sends the
  // phone address beside it. A message with no phone address used to be dropped, which is why a new
  // conversation never appeared in the list: the message was thrown away, not hidden. Keep it under
  // the lid address instead, so the conversation exists and can be opened and answered.
  const lidJid = candidates.find((jid) => typeof jid === 'string' && /@(lid|hosted\.lid)$/.test(jid))
  // Once per run, record which fields WhatsApp actually put on a lid-addressed message: that is the
  // only way to know from the phone whether a phone address was available and under which name.
  if (!phoneJid && lidJid && !loggedLidShape) {
    loggedLidShape = true
    console.log(`[chat] a lid-addressed message carried these key fields: ${Object.keys(key).join(', ') || '(none)'}`)
  }
  if (!phoneJid && !lidJid) return null
  const phone = String(phoneJid || lidJid).split('@')[0].replace(/\D/g, '')
  if (!phone) return null
  if (phoneJid && !isPlausiblePhone(phone)) return null
  const body = messageText(msg.message || {})
  const kind = messageKind(msg.message || {})
  const quoted = quotedOf(msg.message || {})
  const seconds = Number(msg.messageTimestamp) || 0
  const at = new Date((seconds || Math.floor(Date.now() / 1000)) * 1000).toISOString()
  return {
    waId: key.id || `${phone}-${at}-${fromMe ? 'out' : 'in'}`,
    phone,
    jid: phoneJid || lidJid,
    isLid: !phoneJid,
    name: String(msg.pushName || '').trim(),
    direction: fromMe ? 'out' : 'in',
    kind,
    body: body || (kind === 'text' ? '' : `[${kind}]`),
    replyTo: quoted?.id || null,
    replyBody: quoted?.body || null,
    sentAt: at,
    status: fromMe ? 'sent' : null,
  }
}

/** Store messages in one transaction, ignoring ones already stored (the same WhatsApp id). */
export function messagesStore(rows = [], { countUnread = true } = {}) {
  if (!rows.length) return { added: 0 }
  const ts = now()
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO messages (wa_id, chat_phone, chat_jid, direction, kind, body, status, reply_to_id, reply_body, sent_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const unread = db.prepare('INSERT INTO chat_state (chat_phone, unread) VALUES (?, 1) ON CONFLICT(chat_phone) DO UPDATE SET unread = unread + 1')
  const readCursor = db.prepare('SELECT last_read_at FROM chat_state WHERE chat_phone = ?')
  // A conversation that only exists under a lid still needs a row in the chat list, with whatever
  // name WhatsApp sent with the message.
  const chatTouchLid = db.prepare(
    `INSERT INTO wa_chats (phone, name, unread, last_at, is_group, updated_at) VALUES (?, ?, 0, ?, 0, ?)
     ON CONFLICT(phone) DO UPDATE SET
       name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE wa_chats.name END,
       last_at = COALESCE(excluded.last_at, wa_chats.last_at),
       updated_at = excluded.updated_at`,
  )
  let added = 0
  db.exec('BEGIN')
  try {
    for (const row of rows) {
      if (!row) continue
      const info = stmt.run(row.waId, row.phone, row.jid || '', row.direction, row.kind || 'text', row.body || '', row.status || null, row.replyTo || null, row.replyBody || null, row.sentAt, ts)
      if (info.changes > 0) {
        added += 1
        // A message counts as unread only when it is newer than the last time this conversation was
        // opened. That is the read cursor, and it makes history sync, replayed batches and a
        // reconnect that re-sends old messages all harmless without a per-source rule.
        // countUnread is what separates a live message from history: a fresh link replays the whole
        // history and every one of those used to land in the badge.
        if (countUnread && row.direction === 'in') {
          const readAt = readCursor.get(row.phone)?.last_read_at || null
          if (!readAt || String(row.sentAt || '') > String(readAt)) unread.run(row.phone)
        }
        if (row.isLid) chatTouchLid.run(row.phone, row.name || '', row.sentAt, ts)
        indexMessageWords(info.lastInsertRowid, row.body)
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return { added }
}

/** One row for a message this app sent, so the thread shows it without waiting for an echo. */
export function messageStoreSent({ phone, jid = '', waId, body = '', kind = 'text', sentAt = null, status = 'sent', error = null, replyTo = null, replyBody = null }) {
  const at = sentAt || now()
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO messages (wa_id, chat_phone, chat_jid, direction, kind, body, status, error, reply_to_id, reply_body, sent_at, created_at)
     VALUES (?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(String(waId || `${phone}-${at}-out`), phone, jid, kind, body, status, error, replyTo, replyBody, at, now())
  if (info?.changes > 0) indexMessageWords(info.lastInsertRowid, body)
  return true
}

export function messageSetStatus(waId, status, error = null) {
  if (!waId) return false
  const info = db.prepare('UPDATE messages SET status = ?, error = IFNULL(?, error) WHERE wa_id = ?').run(status, error, String(waId))
  return info.changes > 0
}

const chatName = (phone) => {
  const row = db.prepare('SELECT name FROM contacts WHERE phone = ?').get(phone)
  return row?.name || ''
}

/**
 * One page of conversations, newest first, with the last message and the unread count.
 * Same discipline as the contacts list: the page is small, and the per-chat detail for it comes
 * from one query, not one query per chat.
 */
/** Stores the chats WhatsApp hands over. Groups keep their subject as the name. */
export function upsertWhatsAppChats(list = []) {
  if (!isOpen()) return { stored: 0 }
  const stmt = db.prepare(
    `INSERT INTO wa_chats (phone, name, unread, last_at, is_group, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(phone) DO UPDATE SET
       name = CASE WHEN excluded.name IS NOT NULL AND excluded.name <> '' THEN excluded.name ELSE wa_chats.name END,
       unread = COALESCE(excluded.unread, wa_chats.unread),
       last_at = COALESCE(excluded.last_at, wa_chats.last_at),
       is_group = excluded.is_group,
       updated_at = excluded.updated_at`,
  )
  let stored = 0
  const at = now()
  for (const chat of list || []) {
    const id = String(chat?.id || chat?.jid || '')
    if (!id || id === 'status@broadcast' || id.startsWith('status@')) continue
    const isGroup = id.endsWith('@g.us')
    const digits = id.split('@')[0].replace(/\D/g, '')
    if (!digits) continue
    const ts = Number(chat?.conversationTimestamp) || 0
    const lastAt = ts ? new Date(ts * 1000).toISOString() : null
    // WhatsApp's own unreadCount is not stored as our count: two numbers that disagree made the row
    // badge and the tab badge tell different stories. The count comes from chat_state alone.
    stmt.run(digits, chat?.name || chat?.subject || '', 0, lastAt, isGroup ? 1 : 0, at)
    stored += 1
  }
  return { stored }
}

/** The lid address a conversation is stored under, when WhatsApp never gave a phone address. */
export function lidJidFor(phone) {
  const row = db.prepare("SELECT chat_jid FROM messages WHERE chat_phone = ? AND chat_jid LIKE '%@lid' ORDER BY id DESC LIMIT 1").get(String(phone))
  return row?.chat_jid || ''
}

/**
 * Contacts that are really lids: a 14 to 16 digit internal id stored as if it were a phone number.
 * They came from the sync before it learned to skip them, and every one of them is a number he
 * cannot send to. Removed once, in one transaction, with their group membership.
 */
export function purgeLidContacts() {
  if (!isOpen()) return { removed: 0 }
  const rows = db.prepare("SELECT id, phone FROM contacts WHERE length(replace(replace(phone, '+', ''), ' ', '')) > 13").all()
  if (!rows.length) return { removed: 0 }
  const delMembers = db.prepare('DELETE FROM group_members WHERE contact_id = ?')
  const delTags = db.prepare('DELETE FROM contact_tags WHERE contact_id = ?')
  const delContact = db.prepare('DELETE FROM contacts WHERE id = ?')
  db.exec('BEGIN')
  try {
    for (const r of rows) {
      delMembers.run(r.id)
      delTags.run(r.id)
      delContact.run(r.id)
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  logActivity('contacts.purge-lids', String(rows.length))
  return { removed: rows.length }
}

export function chatList({ q = '', limit = 40, page = 1 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 40, 1), CHAT_PAGE_MAX)
  const offset = (Math.max(Number(page) || 1, 1) - 1) * size
  const like = `%${q}%`
  const params = q ? [like, like] : []

  // A conversation is either one with a stored message or one WhatsApp itself listed (chats.set /
  // chats.upsert). Only reading the messages table meant a freshly linked phone, which has the
  // contact list but no history yet, showed an empty conversation list.
  const source = `
    SELECT m.chat_phone AS phone, MAX(m.sent_at) AS last_at, IFNULL(MAX(s.pinned), 0) AS pinned, IFNULL(c.name, '') AS name, 0 AS unread
      FROM messages m
      LEFT JOIN contacts c ON c.phone = m.chat_phone
      LEFT JOIN chat_state s ON s.chat_phone = m.chat_phone
     GROUP BY m.chat_phone
    UNION ALL
    SELECT w.phone AS phone, w.last_at AS last_at, IFNULL(MAX(s2.pinned), 0) AS pinned, IFNULL(NULLIF(w.name, ''), IFNULL(c2.name, '')) AS name, IFNULL(MAX(s2.unread), 0) AS unread
      FROM wa_chats w
      LEFT JOIN contacts c2 ON c2.phone = w.phone
      LEFT JOIN chat_state s2 ON s2.chat_phone = w.phone
     GROUP BY w.phone
  `
  const filter = q ? 'WHERE (phone LIKE ? OR name LIKE ?)' : ''

  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM (SELECT phone FROM (${source}) ${filter} GROUP BY phone)`)
    .get(...params).n

  const rows = db
    .prepare(
      `SELECT phone, MAX(last_at) AS lastAt, MAX(pinned) AS pinned, MAX(name) AS chatName, MAX(unread) AS chatUnread
         FROM (${source}) ${filter}
       GROUP BY phone ORDER BY pinned DESC, lastAt DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, size, offset)
  if (!rows.length) return { total, page: Number(page) || 1, limit: size, chats: [] }

  const phones = rows.map((r) => r.phone)
  const marks = phones.map(() => '?').join(',')
  const lastRows = db
    .prepare(
      `SELECT chat_phone AS phone, direction, kind, body, sent_at AS at, status
       FROM messages WHERE id IN (SELECT MAX(id) FROM messages WHERE chat_phone IN (${marks}) GROUP BY chat_phone)`,
    )
    .all(...phones)
  const lastBy = new Map(lastRows.map((r) => [r.phone, r]))
  const unreadRows = db.prepare(`SELECT chat_phone AS phone, unread FROM chat_state WHERE chat_phone IN (${marks})`).all(...phones)
  const unreadBy = new Map(unreadRows.map((r) => [r.phone, r.unread]))
  const names = db.prepare(`SELECT phone, name FROM contacts WHERE phone IN (${marks})`).all(...phones)
  const nameBy = new Map(names.map((r) => [r.phone, r.name]))

  return {
    total,
    page: Number(page) || 1,
    limit: size,
    chats: rows.map((r) => {
      const last = lastBy.get(r.phone) || {}
      return {
        phone: r.phone,
        name: nameBy.get(r.phone) || r.chatName || '',
        lastAt: r.lastAt,
        lastBody: last.body || '',
        lastKind: last.kind || 'text',
        lastDirection: last.direction || 'in',
        lastStatus: last.status || null,
        unread: unreadBy.get(r.phone) ?? r.chatUnread ?? 0,
        pinned: !!r.pinned,
      }
    }),
  }
}

export function chatUnreadTotal() {
  return db.prepare('SELECT IFNULL(SUM(unread), 0) AS n FROM chat_state').get().n
}

/** The inbound messages WhatsApp should be told about when a conversation is opened. */
export function chatUnreadKeys(phone, { limit = 40 } = {}) {
  const rows = db
    .prepare(
      `SELECT wa_id AS id, chat_jid AS jid FROM messages
        WHERE chat_phone = ? AND direction = 'in'
        ORDER BY sent_at DESC LIMIT ?`,
    )
    .all(String(phone), Math.min(Math.max(Number(limit) || 40, 1), 200))
  const lid = lidJidFor(phone)
  return rows.map((r) => ({ remoteJid: lid || r.jid || `${String(phone)}@s.whatsapp.net`, id: r.id, fromMe: false }))
}

export function chatMarkRead(phone) {
  const at = now()
  db.prepare('INSERT INTO chat_state (chat_phone, unread, last_read_at) VALUES (?, 0, ?) ON CONFLICT(chat_phone) DO UPDATE SET unread = 0, last_read_at = ?').run(
    String(phone),
    at,
    at,
  )
  return true
}

/** Pin a conversation to the top of the list, or let it go back to its place in time order. */
export function chatSetPin(phone, pinned) {
  const value = pinned ? 1 : 0
  db.prepare('INSERT INTO chat_state (chat_phone, pinned) VALUES (?, ?) ON CONFLICT(chat_phone) DO UPDATE SET pinned = ?').run(String(phone), value, value)
  return { phone: String(phone), pinned: !!pinned }
}

/** One stored message by its WhatsApp id, for quoting it back when the reply goes out. */
export function chatMessageByWaId(waId) {
  if (!waId) return null
  return db.prepare('SELECT wa_id AS waId, chat_phone AS phone, direction, kind, body FROM messages WHERE wa_id = ?').get(String(waId)) || null
}

/** One page of a thread, newest first. `before` is an ISO timestamp to page back through it. */
export function chatMessages(phone, { limit = 60, before = null, q = '' } = {}) {
  const size = Math.min(Math.max(Number(limit) || 60, 1), THREAD_PAGE_MAX)
  const params = [String(phone)]
  let sql = `SELECT m.wa_id AS waId, m.direction, m.kind, m.body, m.status, m.error, m.sent_at AS at,
                    m.reply_to_id AS replyTo, m.reply_body AS replyBody,
                    q.direction AS replyDirection, q.kind AS replyKind
             FROM messages m LEFT JOIN messages q ON q.wa_id = m.reply_to_id
             WHERE m.chat_phone = ?`
  if (q) {
    sql += ' AND m.body LIKE ?'
    params.push(`%${q}%`)
  }
  if (before) {
    sql += ' AND m.sent_at < ?'
    params.push(String(before))
  }
  sql += ' ORDER BY m.sent_at DESC, m.id DESC LIMIT ?'
  params.push(size)
  const rows = db.prepare(sql).all(...params)
  const total = q
    ? db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_phone = ? AND body LIKE ?').get(String(phone), `%${q}%`).n
    : db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_phone = ?').get(String(phone)).n
  const first = q
    ? null
    : db.prepare('SELECT MIN(sent_at) AS at FROM messages WHERE chat_phone = ?').get(String(phone))?.at || null
  const pinned = !!db.prepare('SELECT pinned FROM chat_state WHERE chat_phone = ?').get(String(phone))?.pinned
  return { total, firstAt: first, phone: String(phone), name: chatName(String(phone)), pinned, messages: rows }
}

/** Everything in one thread, oldest first, for the export. */
export function chatExportRows(phone) {
  return db
    .prepare('SELECT sent_at AS at, direction, kind, body, status FROM messages WHERE chat_phone = ? ORDER BY sent_at ASC, id ASC')
    .all(String(phone))
}

/* ------------------------------------------------- search across all chats */

/**
 * The one form a word is stored and looked up in. Arabic writes the same word several ways -
 * أ إ آ for the same letter, ة or ه at the end, ى or ي, and diacritics nobody types in a search -
 * so both sides of the comparison go through this and the search stops caring which was used.
 */
const ARABIC_MARKS = /[\u0610-\u061A\u064B-\u0652\u0670\u06D6-\u06ED\u0640]/g

export function normalizeWord(value) {
  return String(value || '')
    .replace(ARABIC_MARKS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىئ]/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .toLowerCase()
    .trim()
}

/** The words a message is findable by: at most eight, two characters or more, no repeats. */
/**
 * Splits text into words without a Unicode property escape. The iOS build runs node v18.20.4
 * inside nodejs-mobile, which refuses /[^\p{L}\p{N}]+/ with "Invalid property name in character
 * class" and kills the app before the window opens. These ranges cover the letters this app sees:
 * Latin with accents, Arabic and its supplement, and Arabic presentation forms.
 */
const WORD_SPLIT =
  /[^0-9A-Za-z\u00C0-\u024F\u0621-\u063A\u0641-\u064A\u0660-\u0669\u066E-\u06D3\u06F0-\u06F9\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+/

export function searchTokens(text) {
  const seen = new Set()
  for (const raw of String(text || '').split(WORD_SPLIT)) {
    if (raw.length < 2) continue
    const word = normalizeWord(raw).slice(0, 40)
    if (word.length >= 2) seen.add(word)
    // Twenty, not eight: the rest of a long message used to be unsearchable, which is exactly the
    // part of a message somebody searches for.
    if (seen.size >= 20) break
  }
  return [...seen]
}

/**
 * The forms a word is findable by. Nobody types the article when they search, and ال sits on the
 * front of a large share of Arabic words, so الضهر and ضهر have to find each other. A word is
 * stored under its own form and under the form without a leading ال, and وال / بال the same way,
 * because those two letters there can only be a prefix on top of the article. A bare leading و or
 * ب is not stripped: بيت would become يت and match words it has nothing to do with.
 */
export function wordForms(word) {
  const value = String(word || '')
  const forms = new Set()
  if (!value) return []
  forms.add(value)
  if (value.length >= 5 && value.startsWith('ال')) forms.add(value.slice(2))
  if (value.length >= 6 && /^(وال|بال|كال|فال)/.test(value)) forms.add(value.slice(3))
  // و on its own is almost always the conjunction, so وبكرة is also indexed as بكرة. ب is not
  // stripped alone: it is a root letter in بيت and باب and بريد far more often than a prefix.
  if (value.length >= 5 && value.startsWith('و')) forms.add(value.slice(1))
  // Two-letter words are kept: "لا" and "ما" and the two-letter forms of a stripped article are
  // words somebody types into the search box, and dropping them made those searches find nothing.
  return [...forms].filter((form) => form.length >= 2)
}

let wordsInsert = null
/** A prepared statement belongs to the database that made it, so a switch must drop it. */
function resetWordStatement() {
  wordsInsert = null
}
function indexMessageWords(messageId, body) {
  if (!messageId) return
  const words = searchTokens(body)
  if (!words.length) return
  if (!wordsInsert) wordsInsert = db.prepare('INSERT INTO message_words (message_id, word) VALUES (?, ?)')
  const seen = new Set()
  for (const word of words) {
    for (const form of wordForms(word)) {
      if (seen.has(form)) continue
      seen.add(form)
      wordsInsert.run(Number(messageId), form)
    }
  }
}

/**
 * Index messages that were stored before the index existed, a chunk at a time. Returns done:true
 * when there is nothing left, so the caller can keep yielding to the app between chunks instead of
 * holding the database for the whole backfill.
 */
export function searchIndexBackfill({ chunk = 400 } = {}) {
  const mark = db.prepare("SELECT value FROM settings WHERE key = 'search_index_upto'").get()?.value
  const from = Number(mark || 0)
  const rows = db.prepare('SELECT id, body FROM messages WHERE id > ? ORDER BY id LIMIT ?').all(from, Math.min(Math.max(Number(chunk) || 400, 1), 2000))
  if (!rows.length) return { indexed: 0, done: true, upto: from }
  db.exec('BEGIN')
  try {
    for (const row of rows) indexMessageWords(row.id, row.body)
    const upto = String(rows[rows.length - 1].id)
    db.prepare("INSERT INTO settings (key, value) VALUES ('search_index_upto', ?) ON CONFLICT(key) DO UPDATE SET value = ?").run(upto, upto)
    db.exec('COMMIT')
    return { indexed: rows.length, done: rows.length < chunk, upto: rows[rows.length - 1].id }
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function searchIndexState() {
  const mark = Number(db.prepare("SELECT value FROM settings WHERE key = 'search_index_upto'").get()?.value || 0)
  const total = db.prepare('SELECT COUNT(*) AS n FROM messages').get().n
  const oldest = db.prepare('SELECT MIN(id) AS id FROM messages').get()?.id || 0
  return { upto: mark, total, pending: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id > ?').get(mark).n, oldest }
}

/**
 * Every message in every conversation that matches, newest first, with the filters the list
 * offers. The first word of the query matches as a prefix so a search fills in as it is typed;
 * the rest have to match whole, which is what makes two words narrow the result instead of
 * widening it.
 */
export function messagesSearch({ q = '', filter = '', groupId = null, limit = 40, page = 1 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 40, 1), 60)
  const offset = (Math.max(Number(page) || 1, 1) - 1) * size
  const tokens = searchTokens(q)
  if (!tokens.length) return { total: 0, page: 1, limit: size, query: String(q || ''), messages: [] }

  const filters = []
  const filterParams = []
  if (filter === 'unread') filters.push('EXISTS (SELECT 1 FROM chat_state s WHERE s.chat_phone = m.chat_phone AND s.unread > 0)')
  if (filter === 'vip')
    filters.push(
      'm.chat_phone IN (SELECT c.phone FROM contacts c JOIN group_members gm ON gm.contact_id = c.id JOIN groups g ON g.id = gm.group_id WHERE g.vip = 1)',
    )
  if (filter === 'group' && groupId)
    filters.push('m.chat_phone IN (SELECT c.phone FROM contacts c JOIN group_members gm ON gm.contact_id = c.id WHERE gm.group_id = ?)')
  if (filter === 'group' && groupId) filterParams.push(Number(groupId))
  const extra = filters.length ? ' AND ' + filters.join(' AND ') : ''

  const headForms = wordForms(tokens[0])
  if (!headForms.length) return { total: 0, page: 1, limit: size, query: String(q || ''), messages: [] }
  const headSql = headForms.map(() => '(h.word >= ? AND h.word < ?)').join(' OR ')
  const headParams = headForms.flatMap((form) => [form, form + '\uffff'])
  const restSql = tokens
    .slice(1)
    .map((token) => {
      const forms = wordForms(token)
      if (!forms.length) return ''
      return `EXISTS (SELECT 1 FROM message_words w WHERE w.message_id = m.id AND w.word IN (${forms.map(() => '?').join(',')}))`
    })
    .filter(Boolean)
    .join(' AND ')
  const restParams = tokens.slice(1).flatMap((token) => wordForms(token))
  const where = `FROM message_words h JOIN messages m ON m.id = h.message_id
                 LEFT JOIN contacts c ON c.phone = m.chat_phone
                 WHERE (${headSql})${restSql ? ' AND ' + restSql : ''}${extra}`
  const params = [...headParams, ...restParams, ...filterParams]

  const total = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT m.id ${where} GROUP BY m.id)`).get(...params).n
  const rows = db
    .prepare(
      `SELECT m.id, m.wa_id AS waId, m.chat_phone AS phone, IFNULL(c.name, '') AS name, m.direction, m.kind, m.body, m.sent_at AS at
       ${where} GROUP BY m.id ORDER BY m.sent_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, size, offset)
  return { total, page: Math.max(Number(page) || 1, 1), limit: size, query: String(q || ''), messages: rows }
}

/* ------------------------------------------------------------ auto reply */

export function autoRules() {
  return db
    .prepare('SELECT id, keyword, word, reply, enabled, created_at AS createdAt, updated_at AS updatedAt FROM auto_rules ORDER BY id')
    .all()
    .map((r) => ({ ...r, enabled: !!r.enabled }))
}

export function autoRuleCreate({ keyword = '', reply = '' } = {}) {
  const text = String(keyword || '').trim()
  const body = String(reply || '').trim()
  if (!text || !body) throw Object.assign(new Error('اكتب الكلمة والرد.'), { statusCode: 400 })
  const word = searchTokens(text)[0] || normalizeWord(text)
  if (!word) throw Object.assign(new Error('الكلمة مش واضحة.'), { statusCode: 400 })
  const ts = now()
  const info = db
    .prepare('INSERT INTO auto_rules (keyword, word, reply, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
    .run(text.slice(0, 60), word, body.slice(0, 2000), ts, ts)
  return { id: Number(info.lastInsertRowid), keyword: text, word, reply: body, enabled: true }
}

export function autoRuleUpdate(id, patch = {}) {
  const row = db.prepare('SELECT * FROM auto_rules WHERE id = ?').get(Number(id))
  if (!row) throw Object.assign(new Error('القاعدة مش موجودة.'), { statusCode: 404 })
  const keyword = patch.keyword !== undefined ? String(patch.keyword).trim().slice(0, 60) : row.keyword
  const reply = patch.reply !== undefined ? String(patch.reply).trim().slice(0, 2000) : row.reply
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled
  const word = patch.keyword !== undefined ? searchTokens(keyword)[0] || normalizeWord(keyword) : row.word
  db.prepare('UPDATE auto_rules SET keyword = ?, word = ?, reply = ?, enabled = ?, updated_at = ? WHERE id = ?').run(
    keyword,
    word,
    reply,
    enabled,
    now(),
    Number(id),
  )
  return { id: Number(id), keyword, word, reply, enabled: !!enabled }
}

export function autoRuleDelete(id) {
  db.prepare('DELETE FROM auto_rules WHERE id = ?').run(Number(id))
  return { deleted: true }
}

/** Has this incoming message already been considered? The whole replay guard rests on this. */
export function autoHandled(messageId) {
  if (!messageId) return null
  return db.prepare('SELECT message_id AS messageId, phone, action, at FROM auto_handled WHERE message_id = ?').get(String(messageId)) || null
}

export function autoHandledMark(messageId, phone, action) {
  if (!messageId) return false
  db.prepare('INSERT OR IGNORE INTO auto_handled (message_id, phone, action, at) VALUES (?, ?, ?, ?)').run(String(messageId), String(phone || ''), String(action || 'skipped'), now())
  return true
}

export function autoLogAdd({ phone, ruleId = null, kind = 'keyword', body = '', answerTo = null } = {}) {
  db.prepare('INSERT INTO auto_log (phone, rule_id, kind, body, answer_to, at) VALUES (?, ?, ?, ?, ?, ?)').run(
    String(phone),
    ruleId === null ? null : Number(ruleId),
    String(kind),
    String(body),
    answerTo === null ? null : String(answerTo),
    now(),
  )
}

/** When this contact last had an automatic reply, so the 12-hour limit is per person. */
export function autoLastReplyAt(phone) {
  return db.prepare('SELECT at FROM auto_log WHERE phone = ? ORDER BY at DESC LIMIT 1').get(String(phone))?.at || null
}

/** The last automatic reply this person got, and the question it answered. */
export function autoLastReply(phone) {
  return db.prepare('SELECT at, answer_to AS answerTo FROM auto_log WHERE phone = ? ORDER BY at DESC LIMIT 1').get(String(phone)) || null
}

/** How many automatic replies this person got since a moment. Kept for the report; no longer a gate. */
export function autoRepliesSince(phone, sinceIso) {
  return db.prepare('SELECT COUNT(*) AS n FROM auto_log WHERE phone = ? AND at >= ?').get(String(phone), String(sinceIso)).n
}

export function autoStats() {
  const total = db.prepare('SELECT COUNT(*) AS n FROM auto_log').get().n
  const people = db.prepare('SELECT COUNT(DISTINCT phone) AS n FROM auto_log').get().n
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const week = db.prepare('SELECT COUNT(*) AS n FROM auto_log WHERE at >= ?').get(since).n
  const silenced = db.prepare('SELECT COUNT(*) AS n FROM chat_state WHERE auto_off = 1').get().n
  const stopped = db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE dnc = 1 AND IFNULL(dnc_reason, '') LIKE 'طلب وقف%'").get().n
  const stoppedRecent = db
    .prepare("SELECT phone, IFNULL(name, '') AS name, dnc_at AS at, dnc_reason AS reason FROM contacts WHERE dnc = 1 AND IFNULL(dnc_reason, '') LIKE 'طلب وقف%' ORDER BY dnc_at DESC LIMIT 20")
    .all()
  return { total, people, week, silenced, stopped, stoppedRecent }
}

export function chatSetAutoOff(phone, off) {
  const value = off ? 1 : 0
  db.prepare('INSERT INTO chat_state (chat_phone, auto_off) VALUES (?, ?) ON CONFLICT(chat_phone) DO UPDATE SET auto_off = ?').run(String(phone), value, value)
  return { phone: String(phone), autoOff: !!off }
}

export function chatAutoOff(phone) {
  return !!db.prepare('SELECT auto_off FROM chat_state WHERE chat_phone = ?').get(String(phone))?.auto_off
}

/** Mark a number as do-not-contact from inside the app, creating the contact if he has none. */
export function contactStopByPhone(phone, reason = '') {
  const clean = String(phone || '').replace(/\D/g, '')
  if (!clean) return null
  const ts = now()
  const existing = db.prepare('SELECT id, dnc FROM contacts WHERE phone = ?').get(clean)
  if (existing) {
    if (!existing.dnc) db.prepare('UPDATE contacts SET dnc = 1, dnc_at = ?, dnc_reason = ?, updated_at = ? WHERE id = ?').run(ts, String(reason || ''), ts, existing.id)
    return { id: existing.id, phone: clean, created: false }
  }
  const info = db
    .prepare('INSERT INTO contacts (phone, name, source, source_detail, dnc, dnc_at, dnc_reason, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)')
    .run(clean, '', 'whatsapp', 'وقف الرسائل', ts, String(reason || ''), ts, ts)
  return { id: Number(info.lastInsertRowid), phone: clean, created: true }
}

/* ============================================================ auto reply */


/** Words that mean "stop messaging me". Matched on the normalised text, before anything else. */
const STOP_WORDS = ['وقف', 'ايقاف', 'الغاء', 'الغي', 'الغى', 'بلاش', 'ابطال', 'مش عايز', 'مش عاوز', 'وقف الرسائل']

/** Words that mean "I want a person". Matched after the stop words, never before them. */
const ESCAPE_WORDS = ['موظف', 'موظفه', 'بشري', 'حد يرد', 'اتكلم مع حد', 'مسؤول', 'مدير', 'حد من الفريق', 'خدمه العملاء']

const normalise = (text) => String(text || '')
  .split(WORD_SPLIT)
  .map(normalizeWord)
  .filter(Boolean)
  .join(' ')

const hasPhrase = (text, phrase) => ` ${text} `.includes(` ${phrase} `)

// Every way a customer says hello, normalised the same way the message is. Longest first, so
// "السلام عليكم ورحمه الله" is one greeting and not three.
const GREETING_PHRASES = [
  'السلام عليكم ورحمه الله وبركاته',
  'السلام عليكم ورحمه الله',
  'السلام عليكم',
  'سلام عليكم',
  'السلام',
  'سلام',
  'صباح الخير',
  'صباح النور',
  'مساء الخير',
  'مساء النور',
  'مرحبا بكم',
  'مرحبا',
  'اهلا وسهلا',
  'اهلا بيك',
  'اهلا',
  'هاي',
  'هلا',
  'ازيك',
  'ازيكم',
  'عامل ايه',
  'اخبارك',
  'hello',
  'hi',
  'hey',
  'good morning',
  'good evening',
].map((phrase) => normalise(phrase))

/** The greeting a message opens with, if any. */
function greetingMatch(text) {
  const said = ` ${normalise(text)} `
  return GREETING_PHRASES.find((phrase) => said.includes(` ${phrase} `)) || null
}

/** The message with its greetings taken out, so "السلام عليكم، بتفتحوا امتى" is still a question. */
function stripGreeting(text) {
  let said = ` ${normalise(text)} `
  for (const phrase of GREETING_PHRASES) said = said.split(` ${phrase} `).join(' ')
  return said.replace(/\s+/g, ' ').trim()
}

/**
 * How close two texts are, 0 to 1: word overlap first, then a character-level fallback so a typo
 * or a different word order still matches. This is what stops the bot needing the exact stored
 * wording before it answers anything.
 */
// Words that carry no meaning on their own. Left in, they make two unrelated questions look
// alike: "هو انتو بتفتحوا الساعة كام" and "بتفتحوا امتى" only really share one word.
const MATCH_STOPWORDS = new Set(
  ['هو', 'هي', 'هم', 'انتو', 'انتم', 'انا', 'احنا', 'في', 'من', 'علي', 'عن', 'ايه', 'ايه', 'كام', 'امتي', 'امتي', 'الساعه', 'يا', 'لو', 'هل', 'مع', 'ده', 'دي', 'اللي', 'بس', 'و', 'او', 'ثم', 'كان', 'كانت', 'هو'].map((w) => normalise(w)),
)

const contentWords = (text) =>
  new Set(
    normalise(text)
      .split(' ')
      .filter((w) => w.length >= 2 && !MATCH_STOPWORDS.has(w))
      .map((w) => wordForms(w)[0] || w),
  )

function textSimilarity(a, b) {
  const left = normalise(a)
  const right = normalise(b)
  if (!left || !right) return 0
  if (left === right) return 1
  const wordsA = contentWords(left)
  const wordsB = contentWords(right)
  if (!wordsA.size || !wordsB.size) return 0
  let shared = 0
  for (const w of wordsA) if (wordsB.has(w)) shared += 1
  const dice = (2 * shared) / (wordsA.size + wordsB.size || 1)
  if (shared && (left.includes(right) || right.includes(left))) return Math.max(dice, 0.9)
  if (shared) return dice
  // Nothing in common word for word: fall back to how much of the two strings is the same run of
  // characters, which catches "بتفتحوا امتي" against "بتفتحوا امتى".
  const a2 = left.replace(/\s+/g, '')
  const b2 = right.replace(/\s+/g, '')
  let same = 0
  const short = a2.length <= b2.length ? a2 : b2
  const long = a2.length <= b2.length ? b2 : a2
  for (let i = 0; i < short.length; i += 1) if (long.includes(short.slice(i, i + 3))) same += 1
  return (same / (short.length || 1)) * 0.5
}

const matchAny = (text, list) => list.find((phrase) => hasPhrase(text, phrase)) || null

const insideHours = (config, now = new Date()) => {
  if (!config.useHours) return true
  const days = Array.isArray(config.days) ? config.days : [0, 1, 2, 3, 4, 5, 6]
  if (!days.includes(now.getDay())) return false
  const minutes = now.getHours() * 60 + now.getMinutes()
  const parse = (value, fallback) => {
    const [h, m] = String(value || '').split(':')
    const hours = Number(h)
    const mins = Number(m)
    if (!Number.isFinite(hours)) return fallback
    return hours * 60 + (Number.isFinite(mins) ? mins : 0)
  }
  const from = parse(config.openFrom, 9 * 60)
  const to = parse(config.openTo, 23 * 60)
  return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to
}

/**
 * The rule a message hits, if any. Both sides go through the same forms, so a rule written منيو
 * answers a message that says المنيو, and a message word that only starts with the rule word
 * counts too: منيو answers منيوهات.
 */
function matchingRule(text) {
  const tokens = text.split(' ').filter(Boolean).map((token) => wordForms(token))
  for (const rule of autoRules()) {
    if (!rule.enabled) continue
    const forms = wordForms(rule.word)
    if (!forms.length) continue
    const hit = tokens.some((tokenForms) => tokenForms.some((t) => forms.some((form) => t === form || t.startsWith(form))))
    if (hit) return rule
  }
  return null
}

/**
 * The one place that decides what to say to a message, shared by the live path and the test box so
 * the test can never disagree with what the bot actually does. A greeting is answered whatever its
 * wording; when the message is only a greeting the menu goes after it; when there is a question
 * inside the greeting the greeting opens the answer.
 */
function planAnswer(text, breaksRule) {
  const config = settingsGet().autoReply || {}
  const greetingLine = String(config.greetingReply || '').trim()
  const menu = String(config.menu || '').trim()
  const greet = greetingMatch(text)
  const rest = greet ? stripGreeting(text) : normalise(text)

  const greetOnly = () => {
    const reply = [greetingLine, menu].filter(Boolean).join('\n\n')
    return reply ? { kind: 'greeting', reply, ruleId: null, knowledgeId: null } : { kind: 'none', reply: '' }
  }

  if (greet && !rest) {
    const plan = greetOnly()
    if (plan.reply && breaksRule(plan.reply)) return { kind: 'none', reply: '', blocked: true }
    return plan
  }

  const body = rest || normalise(text)
  const fact = knowledgeMatch(body)
  if (fact) {
    const reply = greet && greetingLine ? `${greetingLine}\n\n${fact.answer}` : fact.answer
    if (!breaksRule(reply)) return { kind: 'knowledge', reply, knowledgeId: fact.id, ruleId: null }
    return { kind: 'none', reply: '', blocked: true }
  }
  const hit = matchingRule(body)
  if (hit) {
    const reply = greet && greetingLine ? `${greetingLine}\n\n${hit.reply}` : hit.reply
    if (!breaksRule(reply)) return { kind: 'keyword', reply, ruleId: hit.id, knowledgeId: null }
    return { kind: 'none', reply: '', blocked: true }
  }
  // A greeting with a question the bot has no answer for: the greeting and the menu are still a
  // real answer, and the question itself goes to the queue for him.
  if (greet) {
    const plan = greetOnly()
    if (plan.reply && !breaksRule(plan.reply)) return { ...plan, unanswered: body }
  }
  return null
}

/**
 * What to do about one incoming message. `messageId` is the WhatsApp id: it is what makes a
 * replayed batch inert, so it must be the real id and not a generated one.
 */
/**
 * Ask the outside bot, if one is configured and switched on. Everything about it is optional: a
 * missing url, a missing key, a slow answer or a server error all come back as null and the local
 * matcher decides instead. Nothing here can block a reply or throw into the caller.
 */
/**
 * One call to the outside bot, reported in full: what came back, or exactly why nothing did.
 * `ok:false` carries a `reason` the screen can turn into a sentence, so a rejected key reads as a
 * rejected key and not as "the bot did not answer".
 */
/**
 * One POST of JSON, over node's own http/https.
 * Not fetch: the iOS runtime has no WebAssembly, so the shell disables fetch, Request and Response
 * before anything is imported (undici needs WebAssembly just to load). A worker call built on fetch
 * threw there and was reported as a network failure, which was our fault and looked like the bot's.
 */
function postJson(urlString, headers, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(urlString)
    } catch (err) {
      reject(new Error(`bad url: ${urlString}`))
      return
    }
    const lib = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null
    if (!lib) {
      reject(new Error(`unsupported protocol: ${target.protocol}`))
      return
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': body.length },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      },
    )
    // A request that hangs is the case the timeout is for: destroy it, and mark why, so the screen
    // can say "did not answer in time" instead of "no connection".
    req.on('timeout', () => {
      const err = new Error(`timed out after ${timeoutMs}ms`)
      err.code = 'ETIMEDOUT'
      req.destroy(err)
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function callWorker(question, config, { requireEnabled = true } = {}) {
  const w = config?.worker || {}
  const url = String(w.url || '').trim()
  const key = String(w.key || '').trim()
  if (!url || !key) return { ok: false, reason: 'not-configured', status: null, raw: '' }
  if (requireEnabled && !w.enabled) return { ok: false, reason: 'off', status: null, raw: '' }
  const endpoint = `${url.replace(/\/+$/, '')}/api/answer`
  // 1 to 15 seconds, and ten when nothing is stored. The screen edits this in seconds.
  const timeout = Math.min(Math.max(Number(w.timeoutMs) || 10000, 1000), 15000)
  try {
    // Whatever the worker calls a client: an id string, a uuid, a number. Sent untouched.
    const res = await postJson(endpoint, { 'x-api-key': key }, { clientId: w.clientId ?? null, question: String(question).slice(0, 1000), lang: 'ar' }, timeout)
    const text = res.text
    const raw = String(text || '').slice(0, 800)
    if (!(res.status >= 200 && res.status < 300)) {
      console.log(`[auto] worker answered ${res.status}`)
      return { ok: false, reason: 'http', status: res.status, raw, timeoutMs: timeout, endpoint }
    }
    let data = null
    try {
      data = raw ? JSON.parse(raw) : null
    } catch {
      return { ok: false, reason: 'not-json', status: res.status, raw, timeoutMs: timeout, endpoint }
    }
    const answer = String(data?.answer || '').trim()
    if (!data?.matched || !answer) return { ok: false, reason: 'no-match', status: res.status, raw, timeoutMs: timeout, endpoint }
    return { ok: true, status: res.status, raw, timeoutMs: timeout, endpoint, hit: { answer, score: Number(data.score) || null, entryId: data.entryId ?? null } }
  } catch (err) {
    const timedOut = err?.code === 'ETIMEDOUT' || err?.name === 'AbortError'
    console.log(`[auto] worker call failed: ${timedOut ? 'timed out' : err?.message || err}`)
    return { ok: false, reason: timedOut ? 'timeout' : 'network', status: null, raw: timedOut ? '' : String(err?.message || err).slice(0, 300), timeoutMs: timeout, endpoint }
  }
}

async function askWorker(question, config) {
  const out = await callWorker(question, config)
  return out.ok ? out.hit : null
}

/**
 * One question straight to the outside bot, for the test button. Nothing is sent to anyone.
 * It runs even while the automatic reply is switched off: the point of the button is to prove the
 * connection works before he turns it on.
 */
export async function askWorkerOnce(question) {
  const config = settingsGet().autoReply || {}
  return callWorker(String(question || ''), config, { requireEnabled: false })
}

export async function decideAutoReply({ messageId, phone, body, sentAt = null, now = new Date() } = {}) {
  const config = settingsGet().autoReply || {}
  const text = normalise(body)

  // Seen before: a reconnect or a re-delivered batch stops here.
  if (autoHandled(messageId)) return { action: 'replay' }

  // A message WhatsApp hands over long after it was written is not a message waiting for an
  // answer. Without this, a reconnect that replays an old batch would answer week-old questions.
  if (sentAt && now.getTime() - new Date(sentAt).getTime() > 15 * 60 * 1000) {
    autoHandledMark(messageId, phone, 'stale')
    return { action: 'stale' }
  }

  // A stop request is honoured whether the automatic reply is on, off, or was never set up. It
  // silences first and answers nothing, on every path a message can arrive on.
  const stop = matchAny(text, STOP_WORDS)
  if (stop) {
    const wasDnc = !!contactByPhone(phone)?.dnc
    contactStopByPhone(phone, `طلب وقف الرسائل: ${stop}`)
    chatSetAutoOff(phone, true)
    autoHandledMark(messageId, phone, 'optout')
    return {
      action: 'optout',
      word: stop,
      notice: wasDnc ? `+${phone} كتب طلب وقف تاني، وهو متسجل ممنوع من الرسائل بالفعل.` : `+${phone} طلب وقف الرسائل، واتحول لقائمة المنع.`,
    }
  }

  if (!config.enabled) {
    autoHandledMark(messageId, phone, 'off')
    return { action: 'off' }
  }

  const contact = contactByPhone(phone)
  if (contact?.dnc) {
    autoHandledMark(messageId, phone, 'dnc')
    return { action: 'dnc' }
  }

  if (chatAutoOff(phone)) {
    autoHandledMark(messageId, phone, 'silenced')
    return { action: 'silenced' }
  }

  const escape = matchAny(text, ESCAPE_WORDS)
  if (escape) {
    chatSetAutoOff(phone, true)
    autoHandledMark(messageId, phone, 'human')
    return { action: 'human', word: escape, notice: `+${phone} طلب حد من الفريق، الرد التلقائي وقف للمحادثة دي.` }
  }

  // Every new message gets its own answer. What used to sit here was a cap of three replies per
  // person per twelve hours, so after the third answer the bot went silent for that person for the
  // rest of the window: "بيرد وبعدين بيعلق". There is no count any more, and no cooldown either: two
  // questions a second apart are two questions, and a timer that swallows the second one is the same
  // bug in a smaller size. The one guard left is about saying the same thing twice.
  const last = autoLastReply(phone)
  if (last?.answerTo && normalise(last.answerTo) === text) {
    autoHandledMark(messageId, phone, 'repeat')
    return { action: 'repeat' }
  }

  if (!insideHours(config, now)) {
    const reply = String(config.closedReply || '').trim()
    if (!reply) {
      autoHandledMark(messageId, phone, 'closed')
      return { action: 'closed' }
    }
    autoHandledMark(messageId, phone, 'closed-reply')
    return { action: 'reply', kind: 'closed', reply, ruleId: null }
  }

  // Anything he wrote as a never-say line stops the answer before it leaves: a reply that contains
  // one is not sent at all, and the question joins the queue for him instead.
  const forbidden = (Array.isArray(config.forbidden) ? config.forbidden : []).map((w) => normalise(w)).filter(Boolean)
  const breaksRule = (reply) => {
    const said = ` ${normalise(reply)} `
    return forbidden.some((phrase) => said.includes(` ${phrase} `))
  }

  // The outside bot gets first say when it is switched on. A reply that breaks a never-say rule is
  // still dropped, and a miss falls through to the local knowledge base.
  const workerHit = await askWorker(body, config)
  if (workerHit && !breaksRule(workerHit.answer)) {
    autoHandledMark(messageId, phone, 'worker')
    return { action: 'reply', kind: 'worker', reply: workerHit.answer, ruleId: null, knowledgeId: null, workerScore: workerHit.score }
  }

  const plan = planAnswer(text, breaksRule)
  if (plan?.reply) {
    if (plan.knowledgeId) knowledgeHit(plan.knowledgeId)
    if (plan.unanswered) autoMissAdd({ phone, body })
    autoHandledMark(messageId, phone, plan.kind)
    return { action: 'reply', kind: plan.kind, reply: plan.reply, ruleId: plan.ruleId || null, knowledgeId: plan.knowledgeId || null }
  }

  // Nothing to answer with. The question is kept so he can see what the bot could not cover.
  autoMissAdd({ phone, body })
  autoHandledMark(messageId, phone, plan?.blocked ? 'forbidden' : 'none')
  return { action: 'none' }
}

/** What a given text would get right now, without touching any state: the test box uses this. */
export function previewAutoReply({ phone = '200000000000', body = '', now = new Date() } = {}) {
  const config = settingsGet().autoReply || {}
  const text = normalise(body)
  const stop = matchAny(text, STOP_WORDS)
  if (stop) return { action: 'optout', word: stop, note: 'هيتمنع من الرسائل ومش هيترد عليه، حتى لو الرد التلقائي مقفول.' }
  if (!config.enabled) return { action: 'off', note: 'الرد التلقائي مقفول.' }
  const contact = contactByPhone(phone)
  if (contact?.dnc) return { action: 'dnc', note: 'الرقم ممنوع من الرسائل، مش هيترد عليه.' }
  const escape = matchAny(text, ESCAPE_WORDS)
  if (escape) return { action: 'human', word: escape, note: 'هيتوقف الرد التلقائي للمحادثة دي، ومش هيتقاله حاجة.' }
  const last = autoLastReply(phone)
  if (last?.answerTo && normalise(last.answerTo) === text) return { action: 'repeat', note: 'نفس الكلام اللي اترد عليه قبل كده بالظبط، مش هيتكرر الرد.' }
  if (!insideHours(config, now)) {
    const reply = String(config.closedReply || '').trim()
    return reply ? { action: 'reply', kind: 'closed', reply } : { action: 'closed', note: 'بره المواعيد ومفيش رد للمواعيد.' }
  }
  const forbidden = (Array.isArray(config.forbidden) ? config.forbidden : []).map((w) => normalise(w)).filter(Boolean)
  const breaksRule = (reply) => {
    const said = ` ${normalise(reply)} `
    return forbidden.some((phrase) => said.includes(` ${phrase} `))
  }
  const plan = planAnswer(text, breaksRule)
  if (plan?.reply) {
    const note =
      plan.kind === 'greeting'
        ? 'رد سلام، ومعه المنيو لو مكتوب.'
        : plan.unanswered
          ? 'رد سلام مع المنيو، والسؤال نفسه هيتحول لك.'
          : plan.kind === 'knowledge'
            ? 'الرد من المعلومات المحفوظة.'
            : 'الرد من كلمة محفوظة.'
    return { action: 'reply', kind: plan.kind, reply: plan.reply, ruleId: plan.ruleId || null, knowledgeId: plan.knowledgeId || null, note }
  }
  if (plan?.blocked) return { action: 'none', note: 'الرد فيه كلمة من الممنوعات، فهيتحول لك بدل ما يتبعت.' }
  return { action: 'none', note: 'مفيش معلومة ولا كلمة قريبة، فالسؤال هيتحول لك.' }
}

/* --------------------------------------------------------- knowledge base */

export function knowledgeList() {
  if (!isOpen()) return []
  return db.prepare('SELECT * FROM knowledge ORDER BY hits DESC, id DESC').all()
}

function knowledgeGet(id) {
  return db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id)
}

export function knowledgeCreate({ keywords = '', answer = '' } = {}) {
  const words = String(keywords)
    .split(/[,\u060C\n]/)
    .map((w) => w.trim())
    .filter(Boolean)
  const text = String(answer || '').trim()
  if (!words.length) throw Object.assign(new Error('اكتب السؤال اللي بيتسأل.'), { statusCode: 400 })
  if (!text) throw Object.assign(new Error('اكتب الرد.'), { statusCode: 400 })
  const ts = now()
  const info = db
    .prepare('INSERT INTO knowledge (keywords, answer, enabled, hits, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)')
    .run(words.join(', '), text, ts, ts)
  return knowledgeGet(Number(info.lastInsertRowid))
}

export function knowledgeUpdate(id, patch = {}) {
  const row = knowledgeGet(id)
  if (!row) throw Object.assign(new Error('المعلومة مش موجودة.'), { statusCode: 404 })
  const keywords = patch.keywords === undefined ? row.keywords : String(patch.keywords).split(/[,\u060C\n]/).map((w) => w.trim()).filter(Boolean).join(', ')
  const answer = patch.answer === undefined ? row.answer : String(patch.answer).trim()
  const enabled = patch.enabled === undefined ? row.enabled : patch.enabled ? 1 : 0
  db.prepare('UPDATE knowledge SET keywords = ?, answer = ?, enabled = ?, updated_at = ? WHERE id = ?').run(keywords, answer, enabled, now(), id)
  return knowledgeGet(id)
}

export function knowledgeDelete(id) {
  const info = db.prepare('DELETE FROM knowledge WHERE id = ?').run(id)
  return { deleted: info.changes }
}

/**
 * The fact that answers this message: the one with the most keyword phrases present. A message
 * that hits nothing gets no answer from here at all, which is the point.
 */
export function knowledgeMatch(text) {
  const tokens = normalise(text).split(' ').filter(Boolean).map((token) => wordForms(token))
  // A phrase like "بتفتحوا امتى" counts only when every one of its words is in the message, so
  // the answer is for the question that was actually asked.
  const phraseHit = (phrase) => {
    const words = normalise(phrase).split(' ').filter(Boolean)
    if (!words.length) return false
    return words.every((word) => {
      const forms = wordForms(word)
      return tokens.some((tokenForms) => tokenForms.some((t) => forms.some((form) => t === form || t.startsWith(form))))
    })
  }
  let best = null
  let bestScore = 0
  for (const item of knowledgeList()) {
    if (!item.enabled) continue
    let score = 0
    for (const phrase of String(item.keywords).split(',')) {
      const clean = phrase.trim()
      if (!clean) continue
      // A phrase whose words are all there counts full. Anything else is scored by how close it
      // is, so a different wording of the same question still finds the answer.
      if (phraseHit(clean)) score = Math.max(score, 1)
      else score = Math.max(score, textSimilarity(text, clean))
    }
    if (score > bestScore) {
      best = item
      bestScore = score
    }
  }
  // Below this the two texts are not the same question, and answering would be a guess.
  return bestScore >= SIMILARITY_FLOOR ? best : null
}

const SIMILARITY_FLOOR = 0.5

function knowledgeHit(id) {
  db.prepare('UPDATE knowledge SET hits = hits + 1 WHERE id = ?').run(id)
}

/* ------------------------------------------------------------ auto misses */

/** A message the bot had no fact for. The same question from the same number is not listed twice. */
export function autoMissAdd({ phone = '', body = '' } = {}) {
  const text = String(body || '').trim().slice(0, 300)
  if (!phone || !text) return null
  const seen = db.prepare('SELECT id FROM auto_misses WHERE phone = ? AND body = ? AND handled = 0').get(phone, text)
  if (seen) return seen
  const info = db.prepare('INSERT INTO auto_misses (phone, body, at, handled) VALUES (?, ?, ?, 0)').run(phone, text, now())
  return { id: Number(info.lastInsertRowid) }
}

export function autoMissList({ limit = 40 } = {}) {
  if (!isOpen()) return []
  return db
    .prepare(
      `SELECT m.id, m.phone, m.body, m.at, IFNULL(c.name, '') AS name
         FROM auto_misses m LEFT JOIN contacts c ON c.phone = m.phone
        WHERE m.handled = 0 ORDER BY m.at DESC LIMIT ?`,
    )
    .all(Math.min(Number(limit) || 40, 200))
}

export function autoMissHandled(id) {
  const info = db.prepare('UPDATE auto_misses SET handled = 1 WHERE id = ?').run(id)
  return { handled: info.changes }
}

/* ----------------------------------------------------------- weekly report */

/**
 * One week in numbers, and the week before it for comparison, so a number has something to be
 * measured against instead of standing alone. Everything here is counted from what this account
 * actually stored; nothing is estimated.
 */
export function weeklyReport({ days = 7 } = {}) {
  const span = Math.max(1, Math.min(Number(days) || 7, 90))
  const nowMs = Date.now()
  const since = new Date(nowMs - span * 86400000).toISOString()
  const before = new Date(nowMs - 2 * span * 86400000).toISOString()
  const one = (sql, ...params) => db.prepare(sql).get(...params)?.n || 0

  const sent = one("SELECT COUNT(*) AS n FROM messages WHERE direction = 'out' AND sent_at >= ?", since)
  const sentBefore = one("SELECT COUNT(*) AS n FROM messages WHERE direction = 'out' AND sent_at >= ? AND sent_at < ?", before, since)
  const received = one("SELECT COUNT(*) AS n FROM messages WHERE direction = 'in' AND sent_at >= ?", since)
  const receivedBefore = one("SELECT COUNT(*) AS n FROM messages WHERE direction = 'in' AND sent_at >= ? AND sent_at < ?", before, since)
  const newContacts = one('SELECT COUNT(*) AS n FROM contacts WHERE created_at >= ?', since)
  const stopped = one("SELECT COUNT(*) AS n FROM contacts WHERE dnc = 1 AND IFNULL(dnc_reason, '') LIKE 'طلب وقف%' AND dnc_at >= ?", since)
  const autoReplies = one('SELECT COUNT(*) AS n FROM auto_log WHERE at >= ?', since)

  const campaigns = db
    .prepare(
      `SELECT c.id, c.name, c.status, c.created_at AS createdAt,
              (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id) AS total,
              (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status IN ('sent','delivered','read')) AS sentCount,
              (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'failed') AS failed,
              (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status IN ('sent','delivered','read')
                 AND EXISTS (SELECT 1 FROM messages m WHERE m.chat_phone = r.phone AND m.direction = 'in' AND m.sent_at > IFNULL(r.sent_at, r.created_at))) AS replied
         FROM campaigns c WHERE c.created_at >= ? ORDER BY c.id DESC`,
    )
    .all(since)

  const topChats = db
    .prepare(
      `SELECT m.chat_phone AS phone, IFNULL(c.name, '') AS name, COUNT(*) AS n,
              SUM(CASE WHEN m.direction = 'in' THEN 1 ELSE 0 END) AS inbound
         FROM messages m LEFT JOIN contacts c ON c.phone = m.chat_phone
        WHERE m.sent_at >= ? GROUP BY m.chat_phone ORDER BY n DESC LIMIT 5`,
    )
    .all(since)

  return {
    days: span,
    since,
    sent,
    sentBefore,
    received,
    receivedBefore,
    newContacts,
    stopped,
    autoReplies,
    campaigns,
    topChats,
  }
    }
