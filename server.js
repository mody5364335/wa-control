import 'dotenv/config'
import express from 'express'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as wa from './whatsapp.js'
import * as sender from './broadcast.js'
import {
  DATA_DIR,
  ensureDataDir,
  groups,
  templates,
  settings,
  searchContacts,
  resolveRecipients,
  allContacts,
  upsertImportedContacts,
  removeContact,
  getContact,
} from './store.js'
import { previewSheet, buildContacts } from './import.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 3000)
const PASSWORD = String(process.env.APP_PASSWORD || '')
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_SHEET_BYTES = 12 * 1024 * 1024

ensureDataDir()

const app = express()
app.use(express.json({ limit: '20mb' }))

/* ------------------------------------------------------------------- auth */

function authSecret() {
  const file = path.join(DATA_DIR, '.secret')
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    const secret = crypto.randomBytes(32).toString('hex')
    fs.writeFileSync(file, secret, { mode: 0o600 })
    return secret
  }
}

const SECRET = authSecret()

function cookieValue() {
  return crypto.createHmac('sha256', SECRET).update('wa-control').digest('hex')
}

function parseCookies(header = '') {
  return Object.fromEntries(
    String(header)
      .split(';')
      .map((part) => part.trim().split('='))
      .filter((pair) => pair.length === 2),
  )
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

app.get('/login', (req, res) => {
  if (!PASSWORD) return res.redirect('/')
  res.set('Content-Type', 'text/html; charset=utf-8').send(loginPage(req.query.error === '1'))
})

app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  if (!PASSWORD) return res.redirect('/')
  if (safeEqual(req.body?.password || '', PASSWORD)) {
    res.cookie('wa_auth', cookieValue(), { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 30 })
    return res.redirect('/')
  }
  res.redirect('/login?error=1')
})

app.post('/logout', (req, res) => {
  res.clearCookie('wa_auth')
  res.redirect('/login')
})

// Everything below needs the password when one is configured.
app.use((req, res, next) => {
  if (!PASSWORD) return next()
  const cookies = parseCookies(req.headers.cookie)
  if (cookies.wa_auth && safeEqual(cookies.wa_auth, cookieValue())) return next()
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'unauthorized' })
  res.redirect('/login')
})

function loginPage(failed) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>دخول</title>
<style>
 body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f8;font-family:system-ui,"Segoe UI",Tahoma,sans-serif;color:#111827}
 form{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:28px;width:320px}
 h1{font-size:17px;margin:0 0 4px}p{color:#6b7280;font-size:13px;margin:0 0 18px}
 input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font:inherit}
 button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:8px;background:#0b7a55;color:#fff;font:inherit;cursor:pointer}
 .err{color:#b42318;font-size:13px;margin-top:10px}
</style></head><body><form method="post" action="/login">
<h1>WA Control</h1><p>الأداة دي محمية بكلمة سر.</p>
<input type="password" name="password" placeholder="كلمة السر" autofocus>
<button type="submit">دخول</button>${failed ? '<div class="err">كلمة السر غلط.</div>' : ''}
</form></body></html>`
}

/* ------------------------------------------------------------------ files */

const UI_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
}
for (const [route, [file, type]] of Object.entries(UI_FILES)) {
  app.get(route, (req, res) => res.set('Content-Type', type).sendFile(path.join(__dirname, file)))
}

/* ------------------------------------------------------------------ utils */

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

function dataUrlToBuffer(dataUrl, maxBytes = MAX_IMAGE_BYTES) {
  if (!dataUrl) return null
  const match = /^data:([^;]+);base64,(.*)$/s.exec(String(dataUrl))
  if (!match) throw Object.assign(new Error('الملف لازم يتبعت كـ base64 data URL.'), { statusCode: 400 })
  const buffer = Buffer.from(match[2], 'base64')
  if (buffer.length > maxBytes) throw Object.assign(new Error('الملف أكبر من الحد المسموح.'), { statusCode: 413 })
  return buffer
}

function resolveTarget(target = {}) {
  const type = target.type || 'selected'
  let jids = []
  if (type === 'all') jids = allContacts().map((c) => c.jid)
  else if (type === 'vip') {
    const vipGroups = groups.all().filter((g) => g.vip)
    jids = vipGroups.flatMap((g) => g.ids || [])
  } else if (type === 'group') {
    const group = groups.get(target.groupId)
    if (!group) throw Object.assign(new Error('المجموعة دي مش موجودة.'), { statusCode: 404 })
    jids = group.ids || []
  } else {
    jids = Array.isArray(target.ids) ? target.ids : []
  }
  const cap = Math.min(Number(target.limit) || settings.get().maxPerRun, 1000)
  return resolveRecipients(jids).slice(0, cap)
}

/* ------------------------------------------------------------------ state */

app.get('/api/state', (req, res) => {
  res.json({
    ...wa.snapshot(),
    hasSession: wa.hasSession(),
    settings: settings.get(),
    protected: !!PASSWORD,
    counts: {
      contacts: allContacts().length,
      groups: groups.all().length,
      templates: templates.all().length,
    },
    send: sender.summary(),
  })
})

app.post('/api/connect', wrap(async (req, res) => res.json(await wa.connect())))
app.post('/api/logout', wrap(async (req, res) => {
  await wa.logout()
  res.json(wa.snapshot())
}))
app.post('/api/pairing-code', wrap(async (req, res) => {
  res.json({ code: await wa.requestPairingCode(req.body?.phone) })
}))

app.get('/api/profile', wrap(async (req, res) => res.json(await wa.getProfile())))
app.post('/api/profile/name', wrap(async (req, res) => res.json(await wa.setProfileName(req.body?.name))))
app.post('/api/profile/about', wrap(async (req, res) => res.json(await wa.setProfileAbout(req.body?.about))))
app.post('/api/profile/photo', wrap(async (req, res) => res.json(await wa.setProfilePhoto(dataUrlToBuffer(req.body?.image)))))
app.delete('/api/profile/photo', wrap(async (req, res) => res.json(await wa.removeProfilePhoto())))
app.post('/api/status', wrap(async (req, res) => {
  const { text = '', image = null, audience = {} } = req.body || {}
  const audienceJids = audience.type === 'all' ? null : resolveTarget(audience).map((r) => r.jid)
  res.json({ ok: true, ...(await wa.postStatus({ text, image: dataUrlToBuffer(image), audienceJids })) })
}))

/* --------------------------------------------------------------- contacts */

app.get('/api/contacts', (req, res) => {
  res.json({
    contacts: searchContacts({ q: req.query.q || '', includeGroups: req.query.groups === '1' }),
    total: allContacts().length,
  })
})

app.delete('/api/contacts/:jid', (req, res) => {
  res.json({ deleted: removeContact(decodeURIComponent(req.params.jid)) })
})

app.post('/api/contacts/verify', wrap(async (req, res) => {
  const jids = Array.isArray(req.body?.ids) ? req.body.ids : []
  const result = await wa.verifyNumbers(jids)
  const onWhatsApp = new Set(result.onWhatsApp)
  res.json({
    checked: result.checked,
    onWhatsApp: result.onWhatsApp,
    missing: jids.filter((jid) => !onWhatsApp.has(String(jid).split('@')[0])).map((jid) => getContact(jid)?.name || jid),
  })
}))

/* ----------------------------------------------------------------- import */

app.post('/api/import/preview', wrap(async (req, res) => {
  const buffer = dataUrlToBuffer(req.body?.file, MAX_SHEET_BYTES)
  if (!buffer) throw Object.assign(new Error('ارفع ملف إكسل أو CSV.'), { statusCode: 400 })
  const preview = await previewSheet(buffer, { filename: req.body?.filename || '' })
  if (preview.error) return res.status(400).json({ error: preview.error })
  const { rows, ...rest } = preview
  res.json(rest)
}))

app.post('/api/import', wrap(async (req, res) => {
  const { file, filename = '', nameColumn, phoneColumn, groupName, vip = false } = req.body || {}
  const buffer = dataUrlToBuffer(file, MAX_SHEET_BYTES)
  const preview = await previewSheet(buffer, { filename })
  const { contacts, skipped } = buildContacts(preview, { nameColumn, phoneColumn })
  if (!contacts.length) throw Object.assign(new Error('مفيش أرقام صالحة في العمود ده.'), { statusCode: 400 })
  const { added, updated } = upsertImportedContacts(contacts)
  let group = null
  if (groupName && String(groupName).trim()) {
    group = groups.create({ name: String(groupName).trim(), ids: contacts.map((c) => c.jid), vip: !!vip })
  }
  res.json({ added, updated, skipped: skipped.slice(0, 50), skippedCount: skipped.length, group })
}))

/* ----------------------------------------------------------------- groups */

app.get('/api/groups', (req, res) => res.json({ groups: groups.all() }))

app.post('/api/groups', (req, res) => {
  const name = String(req.body?.name || '').trim()
  if (!name) return res.status(400).json({ error: 'اكتب اسم المجموعة.' })
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : []
  res.json({ group: groups.create({ name, ids, vip: !!req.body?.vip }) })
})

app.patch('/api/groups/:id', (req, res) => {
  const patch = {}
  if (typeof req.body?.name === 'string') patch.name = req.body.name.trim()
  if (typeof req.body?.vip === 'boolean') patch.vip = req.body.vip
  if (Array.isArray(req.body?.ids)) patch.ids = req.body.ids.filter(Boolean)
  const group = groups.update(req.params.id, patch)
  if (!group) return res.status(404).json({ error: 'المجموعة مش موجودة.' })
  res.json({ group })
})

app.post('/api/groups/:id/members', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : []
  const group = groups.addMembers(req.params.id, ids)
  if (!group) return res.status(404).json({ error: 'المجموعة مش موجودة.' })
  res.json({ group })
})

app.delete('/api/groups/:id/members', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : []
  const group = groups.removeMembers(req.params.id, ids)
  if (!group) return res.status(404).json({ error: 'المجموعة مش موجودة.' })
  res.json({ group })
})

app.delete('/api/groups/:id', (req, res) => res.json({ deleted: groups.remove(req.params.id) }))

/* -------------------------------------------------------------- templates */

app.get('/api/templates', (req, res) => res.json({ templates: templates.all() }))
app.post('/api/templates', (req, res) => {
  const body = String(req.body?.body || '')
  if (!body.trim()) return res.status(400).json({ error: 'القالب فاضي.' })
  res.json({ template: templates.create({ name: req.body?.name, body }) })
})
app.patch('/api/templates/:id', (req, res) => {
  const template = templates.update(req.params.id, {
    ...(typeof req.body?.name === 'string' ? { name: req.body.name } : {}),
    ...(typeof req.body?.body === 'string' ? { body: req.body.body } : {}),
  })
  if (!template) return res.status(404).json({ error: 'القالب مش موجود.' })
  res.json({ template })
})
app.delete('/api/templates/:id', (req, res) => res.json({ deleted: templates.remove(req.params.id) }))

/* --------------------------------------------------------------- settings */

app.get('/api/settings', (req, res) => res.json({ settings: settings.get() }))
app.post('/api/settings', (req, res) => res.json({ settings: settings.save(req.body || {}) }))

/* ------------------------------------------------------------------ preview */

app.post('/api/preview', (req, res) => {
  const { message = '', target = {} } = req.body || {}
  const recipients = resolveTarget(target)
  const sample = recipients.slice(0, 20).map((r) => {
    const { text, missing } = sender.renderMessage(message, r)
    return { jid: r.jid, name: r.name, number: r.number, text, missing }
  })
  const missingFields = [...new Set(sample.flatMap((s) => s.missing))]
  const s = settings.get()
  const batchSize = Math.max(1, Math.min(Number(req.body?.batchSize) || s.batchSize, 100))
  res.json({
    total: recipients.length,
    batchSize,
    batchCount: Math.ceil(recipients.length / batchSize) || 0,
    sample,
    missingFields,
    placeholders: sender.findPlaceholders(message),
  })
})

/* --------------------------------------------------------------------- send */

app.post('/api/send', wrap(async (req, res) => {
  const {
    message = '',
    image = null,
    target = {},
    batchSize,
    batchPauseSec,
    delayMin,
    delayMax,
    dryRun = false,
    confirm = false,
  } = req.body || {}

  if (!dryRun && confirm !== true) {
    throw Object.assign(new Error('الإرسال محتاج تأكيد صريح بعد المعاينة.'), { statusCode: 428 })
  }

  const s = settings.get()
  const recipients = resolveTarget(target)
  res.json(
    await sender.start({
      recipients,
      message,
      image: dataUrlToBuffer(image),
      batchSize: batchSize ?? s.batchSize,
      batchPauseSec: batchPauseSec ?? s.batchPauseSec,
      delayMin: (delayMin ?? s.delayMin) * 1000,
      delayMax: (delayMax ?? s.delayMax) * 1000,
      dryRun: !!dryRun,
    }),
  )
}))

app.post('/api/send/stop', (req, res) => res.json({ stopping: sender.stop() }))
app.get('/api/send', (req, res) => res.json(sender.summary()))

/* --------------------------------------------------------------------- SSE */

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`)
  send({ type: 'status', data: wa.snapshot() })
  send({ type: 'send', data: sender.summary() })
  const unsubscribe = wa.subscribe(send)
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000)
  req.on('close', () => {
    clearInterval(heartbeat)
    unsubscribe()
  })
})

app.use((err, req, res, next) => {
  const status = err.statusCode || 500
  if (status >= 500) console.error(err)
  res.status(status).json({ error: String(err.message || err) })
})

app.listen(PORT, () => {
  console.log(`\n  WA Control:  http://localhost:${PORT}`)
  console.log(PASSWORD ? '  Password protection is ON.' : '  No password set (local use).')
  console.log('  Open the link and scan the QR from WhatsApp on your phone.\n')
  wa.connect().catch((err) => console.error('Could not start WhatsApp:', err?.message || err))
})
