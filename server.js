import 'dotenv/config'
import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as wa from './whatsapp.js'
import * as broadcast from './broadcast.js'
import { lists, ensureDataDir } from './store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 3000)
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

ensureDataDir()

const app = express()
app.use(express.json({ limit: '15mb' }))

// Only the three UI files are served: the source, the lockfile and .env stay off the web.
const UI_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
}
for (const [route, [file, type]] of Object.entries(UI_FILES)) {
  app.get(route, (req, res) => res.set('Content-Type', type).sendFile(path.join(__dirname, file)))
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

function dataUrlToBuffer(dataUrl) {
  if (!dataUrl) return null
  const match = /^data:([^;]+);base64,(.*)$/s.exec(String(dataUrl))
  if (!match) throw Object.assign(new Error('Image must be a base64 data URL.'), { statusCode: 400 })
  const buffer = Buffer.from(match[2], 'base64')
  if (buffer.length > MAX_IMAGE_BYTES) throw Object.assign(new Error('Image is larger than 8 MB.'), { statusCode: 413 })
  return buffer
}

function resolveRecipients(target = {}) {
  const type = target.type || 'selected'
  let jids = []
  if (type === 'all') {
    jids = wa.listContacts({ includeGroups: !!target.includeGroups }).map((c) => c.jid)
  } else if (type === 'list') {
    const list = lists.get(target.listId)
    if (!list) throw Object.assign(new Error('That saved list no longer exists.'), { statusCode: 404 })
    jids = list.ids
  } else {
    jids = Array.isArray(target.ids) ? target.ids : []
  }
  jids = [...new Set(jids)].filter(Boolean)
  const limit = Math.min(Number(target.limit) || 500, 1000)
  return jids.slice(0, limit)
}

/* ------------------------------------------------------------------ status */

app.get('/api/status', (req, res) => {
  res.json({ ...wa.snapshot(), hasSession: wa.hasSession() })
})

app.post('/api/connect', wrap(async (req, res) => {
  res.json(await wa.connect())
}))

app.post('/api/logout', wrap(async (req, res) => {
  await wa.logout()
  res.json(wa.snapshot())
}))

app.post('/api/pairing-code', wrap(async (req, res) => {
  const code = await wa.requestPairingCode(req.body?.phone)
  res.json({ code })
}))

/* ----------------------------------------------------------------- profile */

app.get('/api/profile', wrap(async (req, res) => {
  res.json(await wa.getProfile())
}))

app.post('/api/profile/name', wrap(async (req, res) => {
  res.json(await wa.setProfileName(req.body?.name))
}))

app.post('/api/profile/about', wrap(async (req, res) => {
  res.json(await wa.setProfileAbout(req.body?.about))
}))

app.post('/api/profile/photo', wrap(async (req, res) => {
  const buffer = dataUrlToBuffer(req.body?.image)
  res.json(await wa.setProfilePhoto(buffer))
}))

app.delete('/api/profile/photo', wrap(async (req, res) => {
  res.json(await wa.removeProfilePhoto())
}))

/* ---------------------------------------------------------------- contacts */

app.get('/api/contacts', (req, res) => {
  res.json({
    contacts: wa.listContacts({ q: req.query.q || '', includeGroups: req.query.groups === '1' }),
    total: wa.listContacts({ includeGroups: true }).length,
  })
})

/* ------------------------------------------------------------------- lists */

app.get('/api/lists', (req, res) => {
  const all = lists.all().map((l) => ({ ...l, count: l.ids.length }))
  res.json({ lists: all })
})

app.post('/api/lists', (req, res) => {
  const name = String(req.body?.name || '').trim()
  if (!name) return res.status(400).json({ error: 'List name is required.' })
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : []
  res.json({ list: lists.create(name, ids) })
})

app.patch('/api/lists/:id', (req, res) => {
  const patch = {}
  if (typeof req.body?.name === 'string') patch.name = req.body.name.trim()
  if (Array.isArray(req.body?.ids)) patch.ids = [...new Set(req.body.ids.filter(Boolean))]
  const list = lists.update(req.params.id, patch)
  if (!list) return res.status(404).json({ error: 'List not found.' })
  res.json({ list })
})

app.delete('/api/lists/:id', (req, res) => {
  res.json({ deleted: lists.remove(req.params.id) })
})

/* ------------------------------------------------------------------ status */

app.post('/api/status-post', wrap(async (req, res) => {
  const { text = '', image = null, audience = {} } = req.body || {}
  const audienceJids = audience.type === 'all' ? null : resolveRecipients(audience)
  const result = await wa.postStatus({ text, image: dataUrlToBuffer(image), audienceJids })
  res.json({ ok: true, ...result })
}))

/* --------------------------------------------------------------- broadcast */

app.post('/api/broadcast', wrap(async (req, res) => {
  const { message = '', image = null, target = {}, delayMin = 8000, delayMax = 20000, dryRun = false } = req.body || {}
  const recipients = resolveRecipients(target)

  if (!String(message).trim() && !image) throw Object.assign(new Error('Write a message first.'), { statusCode: 400 })
  if (dryRun) return res.json({ dryRun: true, total: recipients.length, recipients: wa.contactsByJids(recipients) })

  res.json(await broadcast.start({ recipients, message, image: dataUrlToBuffer(image), delayMin, delayMax }))
}))

app.post('/api/broadcast/stop', (req, res) => {
  res.json({ stopping: broadcast.stop() })
})

app.get('/api/broadcast', (req, res) => {
  res.json(broadcast.summary())
})

/* -------------------------------------------------------------------- SSE */

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`)
  send({ type: 'status', data: wa.snapshot() })
  send({ type: 'broadcast', data: broadcast.summary() })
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
  console.log(`\n  WA Control is running:  http://localhost:${PORT}\n`)
  console.log('  Open that link, then scan the QR code from WhatsApp on your phone.\n')
  wa.connect().catch((err) => console.error('Could not start WhatsApp:', err?.message || err))
})
