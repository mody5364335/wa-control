#!/usr/bin/env node
/**
 * Builds a single-file executable of wa-control with Node's SEA (single executable
 * applications) support. The app is bundled with esbuild, the bundle is embedded into a
 * copy of the Node binary, and the result is one file the user can double-click.
 *
 *   node build/build-exe.mjs --target win --node-exe /path/to/node.exe --out dist/wa-control.exe
 *   node build/build-exe.mjs --target linux                      # test build on this machine
 *
 * Data (SQLite database + WhatsApp session) lives in a `data` folder next to the program.
 * The UI files (index.html, styles.css) are embedded in the executable as SEA assets.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyWindowsResources } from './win-resources.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const getArg = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}

const target = getArg('target', process.platform === 'win32' ? 'win' : 'linux')
const out = path.resolve(ROOT, getArg('out', target === 'win' ? 'dist/wa-control.exe' : 'dist/wa-control'))
const nodeExe = getArg('node-exe', target === 'win' ? null : process.execPath)
if (!nodeExe || !fs.existsSync(nodeExe)) {
  console.error(
    target === 'win'
      ? 'Pass --node-exe <path to a Windows node.exe of the same version as this Node>.\n' +
        `Download it from https://nodejs.org/dist/v${process.versions.node}/win-x64/node.exe`
      : `Node binary not found: ${nodeExe}`,
  )
  process.exit(1)
}

const work = path.join(ROOT, 'build', '.work')
fs.rmSync(work, { recursive: true, force: true })
fs.mkdirSync(work, { recursive: true })
fs.mkdirSync(path.dirname(out), { recursive: true })

const run = (cmd, argv) => execFileSync(cmd, argv, { cwd: ROOT, stdio: 'inherit' })

// 1. Bundle the server into one CommonJS file (esbuild resolves every dependency statically).
console.log('· bundling')
run('npx', [
  'esbuild',
  'server.js',
  '--bundle',
  '--platform=node',
  '--format=cjs',
  '--target=node22',
  `--outfile=${path.join(work, 'app.cjs')}`,
  '--external:sharp',
  '--external:bufferutil',
  '--external:utf-8-validate',
  // Marks the bundle as a single-file executable so db.js keeps its data folder next to the program.
  '--banner:js=globalThis.__waIsSea = true;',
  '--log-level=warning',
])

// 2. SEA config: embed the bundle plus the UI files.
const seaConfig = {
  main: path.join(work, 'app.cjs'),
  output: path.join(work, 'app.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false, // keeps the blob usable for a Windows binary built on Linux
  assets: {
    'index.html': path.join(ROOT, 'index.html'),
    'styles.css': path.join(ROOT, 'styles.css'),
    'app.js': path.join(ROOT, 'app.js'),
  },
}
const seaConfigPath = path.join(work, 'sea-config.json')
fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2))
console.log('· generating SEA blob')
run(process.execPath, ['--experimental-sea-config', seaConfigPath])

// 3. Copy the Node binary and inject the blob.
const exePath = path.join(work, target === 'win' ? 'wa-control.exe' : 'wa-control')
fs.copyFileSync(nodeExe, exePath)
fs.chmodSync(exePath, 0o755)
console.log('· injecting blob into', path.basename(nodeExe))
run('npx', [
  'postject',
  exePath,
  'NODE_SEA_BLOB',
  path.join(work, 'app.blob'),
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
])

// On macOS the signature has to be redone after injection; harmless elsewhere.
if (target === 'mac' || process.platform === 'darwin') {
  try {
    run('codesign', ['--sign', '-', exePath])
  } catch {
    console.warn('  (codesign skipped)')
  }
}

// 4. Windows icon and file properties. Best effort on purpose: an exe without a custom icon is
// still a working exe, so a resource step that fails must not take the whole build down.
if (target === 'win') {
  try {
    await applyWindowsResources(exePath)
    console.log('· icon and file properties applied')
  } catch (err) {
    console.warn(`  (icon step skipped: ${err.message})`)
  }
}

fs.copyFileSync(exePath, out)
fs.chmodSync(out, 0o755)
const mb = (fs.statSync(out).size / 1024 / 1024).toFixed(1)
console.log(`✔ ${path.relative(ROOT, out)}  ${mb} MB`)
