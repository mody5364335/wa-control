/**
 * Windows icon and file properties for the single-file exe.
 *
 * The icon comes from the same 1024 png the iOS build uses (ios/icon-1024.png.b64), so one logo
 * change lands in both places. Kept in its own file so it can be exercised against an already
 * built binary without re-running the whole build.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** The version the app reports, so the exe's file properties match the program inside it. */
function readVersion() {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8')
  return {
    version: src.match(/export const VERSION = '([^']+)'/)?.[1] || '0.0.0',
    build: src.match(/export const BUILD = '([^']+)'/)?.[1] || '0',
  }
}

/**
 * One .ico out of one square png. Windows accepts PNG frames inside an icon from Vista on, so
 * every size is just the source rendered at that size rather than a BMP mask.
 */
async function buildIco(png) {
  const sharp = (await import('sharp')).default
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const frames = []
  for (const size of sizes) {
    frames.push({ size, data: await sharp(png).resize(size, size, { fit: 'cover' }).png().toBuffer() })
  }
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(frames.length, 4)
  const dir = Buffer.alloc(16 * frames.length)
  let offset = 6 + dir.length
  frames.forEach((frame, i) => {
    const at = i * 16
    dir.writeUInt8(frame.size === 256 ? 0 : frame.size, at)
    dir.writeUInt8(frame.size === 256 ? 0 : frame.size, at + 1)
    dir.writeUInt8(0, at + 2)
    dir.writeUInt8(0, at + 3)
    dir.writeUInt16LE(1, at + 4)
    dir.writeUInt16LE(32, at + 6)
    dir.writeUInt32LE(frame.data.length, at + 8)
    dir.writeUInt32LE(offset, at + 12)
    offset += frame.data.length
  })
  return Buffer.concat([header, dir, ...frames.map((f) => f.data)])
}

/**
 * Puts the app's own icon and file properties on the Windows binary. The icon comes from the same
 * 1024 png the iOS build uses, so a logo change lands in both places from one file.
 */
export async function applyWindowsResources(exePath) {
  const require = createRequire(import.meta.url)
  const R = require('resedit')
  const png = Buffer.from(fs.readFileSync(path.join(ROOT, 'ios', 'icon-1024.png.b64'), 'utf8'), 'base64')
  const ico = await buildIco(png)

  const before = fs.readFileSync(exePath)
  const fuse = Buffer.from('NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2')
  const exe = R.NtExecutable.from(before, { ignoreCert: true })
  const res = R.NtExecutableResource.from(exe)

  // Replace the Node icon group outright: leaving a second group behind makes Explorer pick
  // whichever one it likes.
  for (const group of R.Resource.IconGroupEntry.fromEntries(res.entries)) {
    res.entries = res.entries.filter((e) => !(e.type === 14 && e.id === group.id))
  }
  res.entries = res.entries.filter((e) => e.type !== 3)
  const iconFile = R.Data.IconFile.from(ico)
  R.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    1,
    1033,
    iconFile.icons.map((i) => i.data),
  )

  const { version, build } = readVersion()
  const vi = R.Resource.VersionInfo.create({
    lang: 1033,
    fixedInfo: { fileOS: 0x40004, fileType: 1 },
    strings: [
      {
        lang: 1033,
        codepage: 1200,
        values: {
          CompanyName: 'Qodra',
          FileDescription: 'Wa.Control',
          FileVersion: `${version}.${build}`,
          InternalName: 'Wa.Control',
          LegalCopyright: '\u00a9 Qodra 2026',
          OriginalFilename: 'Wa.Control.exe',
          ProductName: 'Wa.Control',
          ProductVersion: `${version}.${build}`,
        },
      },
    ],
  })
  vi.setFileVersion(version)
  vi.setProductVersion(version)
  vi.outputToResourceEntries(res.entries)

  res.outputResource(exe)
  fs.writeFileSync(exePath, Buffer.from(exe.generate()))

  // The resource rewrite must not touch anything but the resource section. If the payload moved
  // or the file changed shape, put the untouched binary back and let the build carry on without
  // the icon rather than ship an exe that may not start.
  const after = fs.readFileSync(exePath)
  if (after.length !== before.length || after.indexOf(fuse) !== before.indexOf(fuse)) {
    fs.writeFileSync(exePath, before)
    throw new Error('the resource rewrite moved the embedded app; original exe restored')
  }
}
