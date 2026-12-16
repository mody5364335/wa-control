#!/usr/bin/env node
/**
 * Loads every server module on the Node the iOS build runs (v18.20.4 inside nodejs-mobile) and
 * exercises the word splitter. A regex or syntax the older engine refuses is a load-time crash on
 * the phone, before the window opens, so this check runs on every Windows build as the guard.
 *
 *   node build/node18-check.mjs
 */
import { webcrypto } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (!globalThis.crypto) globalThis.crypto = webcrypto

const modules = ['db.js', 'accounts.js', 'broadcast.js', 'campaigns.js', 'import.js', 'whatsapp.js']
let failed = 0
for (const file of modules) {
  try {
    await import(pathToFileURL(path.join(ROOT, file)).href)
    console.log(`load ok   ${file}`)
  } catch (err) {
    failed += 1
    console.log(`LOAD FAIL ${file} -> ${err.message}`)
  }
}

const db = await import(pathToFileURL(path.join(ROOT, 'db.js')).href)
const tokens = db.searchTokens('الضهر، بتفتحوا امتى؟ 10am')
console.log('searchTokens', JSON.stringify(tokens))
if (tokens.includes('الضهر،') || tokens.includes('امتي؟')) {
  failed += 1
  console.log('SPLIT FAIL the word splitter kept the Arabic punctuation')
}

if (failed) {
  console.log(`node ${process.versions.node}: ${failed} problem(s)`)
  process.exit(1)
}
console.log(`node ${process.versions.node}: all modules load`)
