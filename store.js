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

export function newId(prefix = 'lst') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

export const lists = {
  all() {
    return readJson('lists.json', [])
  },
  save(all) {
    writeJson('lists.json', all)
  },
  get(id) {
    return lists.all().find((l) => l.id === id) || null
  },
  create(name, ids = []) {
    const all = lists.all()
    const list = { id: newId(), name, ids: [...new Set(ids)], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
    all.push(list)
    lists.save(all)
    return list
  },
  update(id, patch) {
    const all = lists.all()
    const i = all.findIndex((l) => l.id === id)
    if (i === -1) return null
    all[i] = { ...all[i], ...patch, id, updatedAt: new Date().toISOString() }
    lists.save(all)
    return all[i]
  },
  remove(id) {
    const all = lists.all()
    const next = all.filter((l) => l.id !== id)
    lists.save(next)
    return next.length !== all.length
  },
}
