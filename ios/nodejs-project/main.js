/**
 * Entry point for the iOS build. nodejs-mobile starts this file; it prepares the portable
 * database engine, points the app at the app's Documents folder (so the database and the
 * WhatsApp session survive restarts and app updates), then starts the normal server.
 *
 * This file is ES module code: the generated package.json in this folder declares
 * "type": "module", so `require` does not exist here. Every failure is written to
 * Documents/logs/wa-control.log, which the app shows on screen when the server does not answer.
 */
import fs from 'node:fs'
import path from 'node:path'
import { webcrypto } from 'node:crypto'

const home = process.env.WA_CONTROL_HOME || process.env.HOME || process.cwd()
const logDir = path.join(home, 'logs')
const logFile = path.join(logDir, 'wa-control.log')

function log(line) {
  const text = `[node ${new Date().toISOString()}] ${line}\n`
  try {
    fs.mkdirSync(logDir, { recursive: true })
    fs.appendFileSync(logFile, text)
  } catch {
    /* the app log is best effort; console.log below still reaches the same file */
  }
  console.log(text.trimEnd())
}

function describe(err) {
  if (!err) return String(err)
  if (err.stack) return err.stack
  return `${err.name || 'Error'}: ${err.message || err}`
}

/**
 * Node 18 (nodejs-mobile) does not expose `crypto` on the global object; it only became a default
 * global in Node 19. baileys destructures `globalThis.crypto.subtle` at import time, so the app
 * dies there with "Cannot destructure property 'subtle' of 'globalThis.crypto'". The implementation
 * itself is OpenSSL, not WebAssembly, so it works under jitless once it is reachable: it just has
 * to be put on the global before anything imports baileys.
 */
function installWebCrypto() {
  const current = globalThis.crypto
  if (current && current.subtle && typeof current.getRandomValues === 'function') {
    log('crypto: already global')
    return
  }
  try {
    Object.defineProperty(globalThis, 'crypto', {
      value: webcrypto,
      writable: true,
      configurable: true,
      enumerable: true,
    })
    const installed = globalThis.crypto
    log(`crypto: installed node:crypto webcrypto (subtle=${Boolean(installed && installed.subtle)}, ` +
        `getRandomValues=${typeof (installed && installed.getRandomValues)}, ` +
        `randomUUID=${typeof (installed && installed.randomUUID)})`)
    if (!installed || !installed.subtle || typeof installed.getRandomValues !== 'function') {
      log('crypto: WARNING webcrypto is missing subtle or getRandomValues')
    }
  } catch (err) {
    log(`crypto: could not install webcrypto: ${err && err.message}`)
  }
}

/**
 * iOS forbids JIT, so V8 runs jitless there (v8.dev/docs/cross-compile-ios) and jitless V8 has no
 * WebAssembly at all. Node's built-in fetch is undici, and merely reading globalThis.fetch,
 * .Request or .Response loads undici, which calls WebAssembly.compile() as it loads and aborts the
 * whole process with "ReferenceError: WebAssembly is not defined". axios (pulled in by baileys)
 * reads Request and Response at import time, so the app died a few lines into startup.
 *
 * Nothing here needs those APIs: the panel's own fetch calls run in the web view, and axios falls
 * back to its http adapter once fetch is gone. Dropping them before anything is imported is what
 * lets the process get past startup on this runtime. Assigning is safe; reading them is what
 * loads undici.
 */
function dropWebApisThatNeedWebAssembly() {
  const dropped = []
  for (const name of ['fetch', 'Request', 'Response', 'Headers', 'FormData', 'WebSocket', 'EventSource']) {
    try {
      globalThis[name] = undefined
      dropped.push(name)
    } catch {
      /* a frozen global is not worth failing the start over */
    }
  }
  log(`no WebAssembly here, so these globals are disabled: ${dropped.join(', ')}`)
}

process.on('uncaughtException', (err) => {
  // No process.exit here: on iOS that terminates the whole app, which is what hid the failure
  // before. Log it and let the app stay up so it can show this file on screen.
  log(`UNCAUGHT EXCEPTION: ${describe(err)}`)
})
process.on('unhandledRejection', (err) => {
  log(`UNHANDLED REJECTION: ${describe(err)}`)
})

async function main() {
  log(`node ${process.version} starting, cwd=${process.cwd()}`)
  log(`entry ${process.argv[1] || '(none)'}`)

  const dataDir = path.join(home, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  process.env.DATA_DIR = dataDir
  process.env.DB_ENGINE = 'sqljs'
  process.env.HOST = '127.0.0.1'
  process.env.PORT = process.env.PORT || '3000'
  log(`data dir ${dataDir}`)

  // Both must happen before the first import that touches axios/baileys.
  installWebCrypto()
  dropWebApisThatNeedWebAssembly()

  const { initPortableEngine } = await import('./app/sqlite-driver.js')
  log(`database engine: ${await initPortableEngine()}`)

  await import('./app/server.js')
  log('server module loaded')
}

main().catch((err) => {
  log(`STARTUP FAILED: ${describe(err)}`)
  process.exitCode = 1
})
