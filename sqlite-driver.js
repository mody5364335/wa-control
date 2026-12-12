/**
 * One database API for every place the app runs.
 *
 * Node 22.5+ ships `node:sqlite`, which is what the desktop/server build uses. Node runtimes
 * that do not have it (nodejs-mobile on iOS is Node 18) fall back to the same SQLite engine
 * compiled to WebAssembly (sql.js), behind a driver that mirrors the `node:sqlite` API the
 * rest of the code already calls: prepare().get()/all()/run(), exec(), changes,
 * lastInsertRowid.
 *
 * The fallback keeps the database in memory and writes the file out shortly after each change,
 * so callers never have to think about it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

// Works from ESM source and from the CommonJS bundle used for the single-file executable,
// where import.meta.url is empty and the global require is the one to use.
const nodeRequire = (() => {
  try {
    return createRequire(import.meta.url)
  } catch {
    return require
  }
})()

let native = null
let sqljs = null
try {
  // DB_ENGINE=sqljs forces the portable engine, which is how the iOS build runs.
  if (process.env.DB_ENGINE !== 'sqljs') native = nodeRequire('node:sqlite')
} catch {
  native = null
}

export const engine = native ? 'node:sqlite' : 'sql.js'

class SqlJsDatabase {
  constructor(file) {
    if (!sqljs) {
      throw new Error('The portable database engine is not initialised. Call initPortableEngine() first.')
    }
    this.file = file
    this.pending = null
    this.db = null
    const bytes = fs.existsSync(file) ? fs.readFileSync(file) : null
    this.db = bytes && bytes.length ? new sqljs.Database(bytes) : new sqljs.Database()
  }

  #flush() {
    clearTimeout(this.pending)
    this.pending = setTimeout(() => this.flush(), 150)
    this.pending.unref?.()
  }

  /** Writes the in-memory database to disk. Safe to call any time. */
  flush() {
    if (!this.db) return
    clearTimeout(this.pending)
    this.pending = null
    const data = Buffer.from(this.db.export())
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, this.file)
  }

  exec(sql) {
    this.db.exec(sql)
    this.#flush()
  }

  prepare(sql) {
    const owner = this
    return {
      get: (...params) => owner.#rows(sql, params)[0],
      all: (...params) => owner.#rows(sql, params),
      run: (...params) => {
        owner.db.run(sql, params)
        const changes = owner.db.getRowsModified()
        const row = owner.db.exec('SELECT last_insert_rowid() AS id')
        this.#flush()
        return { changes, lastInsertRowid: row[0]?.values?.[0]?.[0] ?? 0 }
      },
    }
  }

  #rows(sql, params) {
    const stmt = this.db.prepare(sql)
    try {
      if (params.length) stmt.bind(params)
      const rows = []
      while (stmt.step()) rows.push(stmt.getAsObject())
      return rows
    } finally {
      stmt.free()
    }
  }
}

/**
 * Loads the WebAssembly SQLite build used where node:sqlite does not exist (Node 18 on iOS).
 * Runs before the app's own modules are imported; a no-op when node:sqlite is available.
 */
export async function initPortableEngine() {
  if (native || sqljs) return engine
  const initSqlJs = nodeRequire('sql.js')
  const wasmDir = path.dirname(nodeRequire.resolve('sql.js/dist/sql-wasm.wasm'))
  sqljs = await initSqlJs({ locateFile: (name) => path.join(wasmDir, name) })
  return engine
}

export class DatabaseSync {
  constructor(file) {
    if (native) return new native.DatabaseSync(file)
    const fallback = new SqlJsDatabase(file)
    return new Proxy(fallback, {
      get(target, prop) {
        if (prop === 'ready') return target.ready
        if (prop === 'then') return undefined
        if (prop in target) return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]
        return undefined
      },
    })
  }
}
