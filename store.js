import fs from 'node:fs'
import path from 'node:path'

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'))

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true })
}

export function readJson(name, fallback) {
  try {
    const file = path.join(DATA_DIR, name)
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(name, value) {
  ensureDataDir()
  const file = path.join(DATA_DIR, name)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

export function newId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

/* ----------------------------------------------------------------- contacts */

/**
 * { jid, number, name, notify, isGroup, source: 'whatsapp' | 'import', fields: { A: '...' }, addedAt }
 */
let contactMap = null

function load() {
  if (contactMap) return contactMap
  contactMap = new Map()
  for (const c of readJson('contacts.json', [])) {
    if (c?.jid) contactMap.set(c.jid, normaliseContact(c))
  }
  return contactMap
}

function normaliseContact(c) {
  return {
    jid: c.jid,
    number: String(c.number || jidNumber(c.jid)),
    name: c.name || '',
    notify: c.notify || '',
    isGroup: !!c.isGroup || String(c.jid).endsWith('@g.us'),
    source: c.source || 'whatsapp',
    fields: c.fields && typeof c.fields === 'object' ? c.fields : {},
    addedAt: c.addedAt || null,
  }
}

export function jidNumber(jid) {
  return String(jid || '').split('@')[0].split(':')[0]
}

export function displayName(c) {
  return c.name || c.notify || `+${c.number}`
}

export function persistContacts() {
  const list = [...load().values()].sort((a, b) => displayName(a).localeCompare(displayName(b), 'ar'))
  writeJson('contacts.json', list)
}

/** Contacts pushed by the WhatsApp client. Never clobbers an imported contact's fields. */
export function upsertWhatsAppContacts(incoming) {
  const map = load()
  let changed = false
  for (const c of incoming || []) {
    if (!c) continue
    const rawId = c.id || c.jid
    if (!rawId) continue
    const jid = c.jid || (rawId.endsWith('@s.whatsapp.net') || rawId.endsWith('@g.us') ? rawId : null)
    if (!jid) continue
    const prev = map.get(jid)
    const next = normaliseContact({
      ...(prev || {}),
      jid,
      name: c.name ?? prev?.name ?? '',
      notify: c.notify ?? prev?.notify ?? '',
      isGroup: jid.endsWith('@g.us'),
      source: prev?.source || 'whatsapp',
    })
    if (!prev || prev.name !== next.name || prev.notify !== next.notify || prev.isGroup !== next.isGroup) changed = true
    map.set(jid, next)
  }
  if (changed) persistContacts()
  return changed
}

export function upsertImportedContacts(rows) {
  const map = load()
  let added = 0
  let updated = 0
  for (const row of rows) {
    const prev = map.get(row.jid)
    if (prev) {
      map.set(row.jid, { ...prev, name: row.name || prev.name, fields: { ...prev.fields, ...row.fields }, source: prev.source === 'whatsapp' ? 'whatsapp' : 'import' })
      updated += 1
    } else {
      map.set(row.jid, normaliseContact({ ...row, source: 'import', addedAt: new Date().toISOString() }))
      added += 1
    }
  }
  persistContacts()
  return { added, updated }
}

export function allContacts({ includeGroups = false } = {}) {
  return [...load().values()].filter((c) => includeGroups || !c.isGroup)
}

export function searchContacts({ q = '', includeGroups = false } = {}) {
  const needle = String(q).trim().toLowerCase()
  return allContacts({ includeGroups })
    .filter((c) => !needle || displayName(c).toLowerCase().includes(needle) || String(c.number).includes(needle))
    .map(toPublic)
    .sort((a, b) => a.name.localeCompare(b.name, 'ar'))
}

export function getContact(jid) {
  const c = load().get(jid)
  return c ? toPublic(c) : null
}

export function toPublic(c) {
  return { jid: c.jid, number: c.number, name: displayName(c), isGroup: c.isGroup, source: c.source, fields: c.fields || {} }
}

export function resolveRecipients(jids = []) {
  const map = load()
  return [...new Set(jids)]
    .map((jid) => map.get(jid))
    .filter((c) => c && !c.isGroup)
    .map((c) => ({ ...toPublic(c), fields: c.fields || {} }))
}

export function removeContact(jid) {
  const map = load()
  const had = map.delete(jid)
  if (had) persistContacts()
  return had
}

/* ------------------------------------------------------------------ groups */

export const groups = {
  all() {
    return readJson('groups.json', []).map((g) => ({ ...g, count: (g.ids || []).length }))
  },
  get(id) {
    return readJson('groups.json', []).find((g) => g.id === id) || null
  },
  create({ name, ids = [], vip = false }) {
    const all = readJson('groups.json', [])
    const group = {
      id: newId('grp'),
      name: String(name).trim(),
      vip: !!vip,
      ids: [...new Set(ids.filter(Boolean))],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    all.push(group)
    writeJson('groups.json', all)
    return group
  },
  update(id, patch) {
    const all = readJson('groups.json', [])
    const i = all.findIndex((g) => g.id === id)
    if (i === -1) return null
    all[i] = {
      ...all[i],
      ...patch,
      id,
      ids: patch.ids ? [...new Set(patch.ids.filter(Boolean))] : all[i].ids,
      updatedAt: new Date().toISOString(),
    }
    writeJson('groups.json', all)
    return all[i]
  },
  addMembers(id, ids = []) {
    const group = groups.get(id)
    if (!group) return null
    return groups.update(id, { ids: [...new Set([...(group.ids || []), ...ids.filter(Boolean)])] })
  },
  removeMembers(id, ids = []) {
    const group = groups.get(id)
    if (!group) return null
    const drop = new Set(ids)
    return groups.update(id, { ids: (group.ids || []).filter((jid) => !drop.has(jid)) })
  },
  remove(id) {
    const all = readJson('groups.json', [])
    const next = all.filter((g) => g.id !== id)
    writeJson('groups.json', next)
    return next.length !== all.length
  },
}

/* --------------------------------------------------------------- templates */

export const templates = {
  all() {
    return readJson('templates.json', [])
  },
  create({ name, body }) {
    const all = readJson('templates.json', [])
    const item = {
      id: newId('tpl'),
      name: String(name || '').trim() || 'قالب بدون اسم',
      body: String(body || ''),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    all.push(item)
    writeJson('templates.json', all)
    return item
  },
  update(id, patch) {
    const all = readJson('templates.json', [])
    const i = all.findIndex((t) => t.id === id)
    if (i === -1) return null
    all[i] = { ...all[i], ...patch, id, updatedAt: new Date().toISOString() }
    writeJson('templates.json', all)
    return all[i]
  },
  remove(id) {
    const all = readJson('templates.json', [])
    const next = all.filter((t) => t.id !== id)
    writeJson('templates.json', next)
    return next.length !== all.length
  },
}

/* ---------------------------------------------------------------- settings */

const DEFAULT_SETTINGS = {
  batchSize: 5,
  batchPauseSec: 60,
  delayMin: 8,
  delayMax: 20,
  maxPerRun: 500,
}

export const settings = {
  get() {
    return { ...DEFAULT_SETTINGS, ...readJson('settings.json', {}) }
  },
  save(patch = {}) {
    const next = { ...settings.get(), ...patch }
    writeJson('settings.json', next)
    return next
  },
}
