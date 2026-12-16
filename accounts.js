/**
 * Accounts: one WhatsApp number per account, with its own database and its own session.
 *
 * The whole point is that a number is a closed box. Everything the panel knows — contacts,
 * tags, groups, templates, campaigns, the send log, settings — lives in that number's own
 * database file, and the WhatsApp session lives in that number's own auth folder. Open a
 * number and you see only its data; close it and the panel is empty; open another one and it
 * comes up with that number's data. Nothing is shared and nothing leaks across.
 *
 * On disk:
 *
 *   data/accounts.json                    the registry (which accounts exist, which one is open)
 *   data/accounts/<id>/wa-control.db      that account's database
 *   data/accounts/<id>/auth/              that account's WhatsApp session
 *
 * The registry is a small JSON file written atomically. It is the only shared state, and it
 * holds no message data: a label, a number, and timestamps.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_DIR, openDatabase, closeDatabase, isOpen, databaseFile } from './db.js'

const ACCOUNTS_DIR = path.join(DATA_DIR, 'accounts')
const REGISTRY_FILE = path.join(DATA_DIR, 'accounts.json')

const now = () => new Date().toISOString()

/* ---------------------------------------------------------------- registry */

function blankRegistry() {
  return { version: 1, active: null, accounts: [] }
}

function readRegistry() {
  try {
    const raw = fs.readFileSync(REGISTRY_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || !Array.isArray(parsed.accounts)) return blankRegistry()
    return { version: 1, active: parsed.active || null, accounts: parsed.accounts.filter((a) => a && a.id) }
  } catch {
    return blankRegistry()
  }
}

function writeRegistry(registry) {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const tmp = `${REGISTRY_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2))
  fs.renameSync(tmp, REGISTRY_FILE)
}

/* ------------------------------------------------------------------- paths */

export const accountsDir = () => ACCOUNTS_DIR
export const accountDir = (id) => path.join(ACCOUNTS_DIR, String(id))
export const accountDbPath = (id) => path.join(accountDir(id), 'wa-control.db')
export const accountAuthDir = (id) => path.join(accountDir(id), 'auth')

function safeId(id) {
  const clean = String(id || '')
  if (!/^acc-[a-z0-9]{6,20}$/.test(clean)) {
    throw Object.assign(new Error('الحساب مش معروف.'), { statusCode: 404, code: 'no-account' })
  }
  return clean
}

/* -------------------------------------------------------------------- read */

export function sessionExists(id) {
  try {
    return fs.existsSync(path.join(accountAuthDir(id), 'creds.json'))
  } catch {
    return false
  }
}

export function activeAccountId() {
  const registry = readRegistry()
  if (!registry.active) return null
  if (!registry.accounts.some((a) => a.id === registry.active)) return null
  return registry.active
}

export function accountsList() {
  const registry = readRegistry()
  return registry.accounts
    .map((a) => ({
      id: a.id,
      label: a.label || 'حساب',
      number: a.number || '',
      createdAt: a.createdAt || null,
      lastOpenedAt: a.lastOpenedAt || null,
      session: sessionExists(a.id),
    }))
    // Plain comparison: localeCompare pulls in collation the iOS node may not have, and these are
    // ISO timestamps, where a code-unit comparison is the right order anyway.
    .sort((a, b) => {
      const left = String(b.lastOpenedAt || b.createdAt || '')
      const right = String(a.lastOpenedAt || a.createdAt || '')
      return left < right ? -1 : left > right ? 1 : 0
    })
}

export function accountGet(id) {
  const registry = readRegistry()
  return registry.accounts.find((a) => a.id === id) || null
}

/* ------------------------------------------------------------------- write */

export function accountCreate({ label = '' } = {}) {
  const registry = readRegistry()
  const id = `acc-${crypto.randomBytes(5).toString('hex')}`
  const account = {
    id,
    label: String(label || '').trim() || `حساب ${registry.accounts.length + 1}`,
    number: '',
    createdAt: now(),
    lastOpenedAt: null,
  }
  fs.mkdirSync(accountDir(id), { recursive: true })
  registry.accounts.push(account)
  writeRegistry(registry)
  return account;
}

export function accountUpdate(id, patch = {}) {
  const registry = readRegistry()
  const account = registry.accounts.find((a) => a.id === id)
  if (!account) throw Object.assign(new Error('الحساب مش معروف.'), { statusCode: 404 })
  if (patch.label !== undefined) account.label = String(patch.label).trim() || account.label
  if (patch.number !== undefined) account.number = String(patch.number || '')
  writeRegistry(registry)
  return account
}

/** The number the account turned out to be, taken from WhatsApp when the session opens. */
export function accountSetNumber(id, number) {
  const clean = String(number || '').replace(/\D/g, '')
  if (!clean) return
  const registry = readRegistry()
  const account = registry.accounts.find((a) => a.id === id)
  if (!account) return
  const changed = account.number !== clean
  account.number = clean
  // A label the user typed is left alone; an auto label follows the number.
  if (/^حساب \d+$/.test(account.label || '') || !account.label) account.label = `+${clean}`
  if (changed) writeRegistry(registry)
}

export function accountDelete(id) {
  const registry = readRegistry()
  const index = registry.accounts.findIndex((a) => a.id === id)
  if (index === -1) throw Object.assign(new Error('الحساب مش معروف.'), { statusCode: 404 })
  if (registry.active === id) closeAccount()
  registry.accounts.splice(index, 1)
  if (registry.active === id) registry.active = null
  writeRegistry(registry)
  fs.rmSync(accountDir(id), { recursive: true, force: true })
  return true
}

/* ------------------------------------------------------------------ open */

/**
 * Opens an account: its database becomes the live one and its session folder becomes the one
 * WhatsApp uses. Any other account is closed first, so two numbers are never open at once.
 */
export function openAccount(id) {
  const account = accountGet(id)
  if (!account) throw Object.assign(new Error('الحساب مش معروف.'), { statusCode: 404 })
  if (isOpen() && databaseFile() === accountDbPath(id)) return account

  closeDatabase()
  fs.mkdirSync(accountDir(id), { recursive: true })
  openDatabase(accountDbPath(id))

  const registry = readRegistry()
  const row = registry.accounts.find((a) => a.id === id)
  if (row) {
    row.lastOpenedAt = now()
    registry.active = id
    writeRegistry(registry)
  }
  return account
}

/** Closes whatever is open and leaves the panel with no account at all. */
export function closeAccount() {
  closeDatabase()
  const registry = readRegistry()
  if (registry.active) {
    registry.active = null
    writeRegistry(registry)
  }
  return true
}

/** Re-opens the account that was open when the app last closed, if it still exists. */
export function restoreActive() {
  const id = activeAccountId()
  if (!id) return null
  try {
    openAccount(id)
    return accountGet(id)
  } catch (err) {
    console.error(`could not reopen account ${id}: ${err?.message || err}`)
    return null
  }
}

/* -------------------------------------------------------------- migration */

/**
 * 1.0.7 kept one database and one session in the data folder. Rather than lose his contacts and
 * his linked number on upgrade, that data becomes the first account: the database is copied in,
 * the session folder is moved in, and the old files are left where they are but never used again.
 */
export function migrateLegacySingleAccount() {
  const registry = readRegistry()
  if (registry.accounts.length) return { migrated: false }

  const legacyDb = path.join(DATA_DIR, 'wa-control.db')
  const legacyAuth = path.join(DATA_DIR, 'auth')
  const hasDb = fs.existsSync(legacyDb)
  const hasAuth = fs.existsSync(path.join(legacyAuth, 'creds.json'))
  if (!hasDb && !hasAuth) return { migrated: false }

  const id = `acc-${crypto.randomBytes(5).toString('hex')}`
  fs.mkdirSync(accountDir(id), { recursive: true })
  if (hasDb) {
    fs.copyFileSync(legacyDb, accountDbPath(id))
    for (const suffix of ['-wal', '-shm']) {
      const side = `${legacyDb}${suffix}`
      if (fs.existsSync(side)) fs.copyFileSync(side, `${accountDbPath(id)}${suffix}`)
    }
  }
  if (fs.existsSync(legacyAuth)) {
    try {
      fs.renameSync(legacyAuth, accountAuthDir(id))
    } catch {
      fs.cpSync(legacyAuth, accountAuthDir(id), { recursive: true })
      fs.rmSync(legacyAuth, { recursive: true, force: true })
    }
  }

  registry.accounts.push({
    id,
    label: 'الحساب الأول',
    number: '',
    createdAt: now(),
    lastOpenedAt: now(),
  })
  registry.active = id
  writeRegistry(registry)
  console.log(`  Moved the existing database and session into account ${id}.`)
  return { migrated: true, id }
}

export { safeId }
