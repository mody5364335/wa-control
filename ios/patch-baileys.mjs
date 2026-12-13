#!/usr/bin/env node
/**
 * One-line fix for baileys' image-processing fallback, applied only to the iOS node project.
 *
 * baileys 6.7.24 picks its image library like this:
 *
 *     if (sharp) return { sharp }
 *     if ('jimp' in lib && typeof lib.jimp?.Jimp === 'object') { ... jimp path ... }
 *     throw new Boom('No image processing library available')
 *
 * jimp 1.x (the version baileys declares as its own peer dependency) exports `Jimp` as a class,
 * so `typeof Jimp` is 'function' and the jimp branch never runs. sharp cannot load on iOS at all,
 * so on the phone every image path threw "No image processing library available" even with jimp
 * installed. Accepting a function as well as an object is enough: the branch then uses
 * `Jimp.read`, `crop`, `resize` and `getBuffer`, which are all jimp 1.x API and are awaited.
 *
 * Windows and desktop are untouched: this only rewrites the copy installed under
 * ios/nodejs-project, and it fails the build if baileys changes shape underneath it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Resolved from this file, so it works whatever directory the build step runs it from.
const here = path.dirname(fileURLToPath(import.meta.url))
const target = path.join(here, 'nodejs-project/node_modules/@whiskeysockets/baileys/lib/Utils/messages-media.js')
if (!fs.existsSync(target)) {
  console.error(`patch-baileys: ${target} not found (run npm install in ios/nodejs-project first)`)
  process.exit(1)
}

const before = `typeof lib.jimp?.Jimp === 'object'`
const after = `(typeof lib.jimp?.Jimp === 'object' || typeof lib.jimp?.Jimp === 'function')`

const source = fs.readFileSync(target, 'utf8')
// baileys has this guard in two places: the thumbnail path and the profile-picture path.
const occurrences = source.split(before).length - 1
if (occurrences === 0) {
  if (source.includes(after)) {
    console.log('patch-baileys: already patched')
    process.exit(0)
  }
  console.error('patch-baileys: the jimp guard is not where it was expected; baileys changed. Fix this before shipping.')
  process.exit(1)
}

fs.writeFileSync(target, source.split(before).join(after))
console.log(`patch-baileys: jimp fallback enabled in ${occurrences} place(s)`)
