/**
 * Entry point for the iOS build. nodejs-mobile starts this file; it prepares the portable
 * database engine, points the app at the app's Documents folder (so the database and the
 * WhatsApp session survive restarts and app updates), then starts the normal server.
 */
const path = require('node:path')
const fs = require('node:fs')

// nodejs-mobile passes the Documents folder through this environment variable.
const home = process.env.WA_CONTROL_HOME || process.env.HOME || __dirname
const dataDir = path.join(home, 'data')
fs.mkdirSync(dataDir, { recursive: true })
process.env.DATA_DIR = dataDir
process.env.HOST = '127.0.0.1'
process.env.PORT = process.env.PORT || '3000'

async function main() {
  const { initPortableEngine } = await import('./app/sqlite-driver.js')
  await initPortableEngine()
  await import('./app/server.js')
}

main().catch((err) => {
  console.error('WA Control failed to start:', err)
})
