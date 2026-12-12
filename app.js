const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => [...document.querySelectorAll(sel)]

const state = {
  status: null,
  contacts: [],
  lists: [],
  selected: new Set(JSON.parse(localStorage.getItem('wa-selected') || '[]')),
  broadcast: null,
  images: { photo: null, status: null, message: null },
}

/* ------------------------------------------------------------------ utils */

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { error: text }
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`)
  return data
}

let toastTimer = null
function toast(message, kind = '') {
  const el = $('#toast')
  el.textContent = message
  el.className = `toast ${kind}`
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.hidden = true
  }, 3800)
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('Could not read that file.'))
    reader.readAsDataURL(file)
  })
}

function saveSelection() {
  localStorage.setItem('wa-selected', JSON.stringify([...state.selected]))
  $('#selected-count').textContent = state.selected.size
}

/* ------------------------------------------------------------------- tabs */

$('#tabs').addEventListener('click', (event) => {
  const button = event.target.closest('.tab')
  if (!button) return
  $$('.tab').forEach((t) => t.classList.toggle('active', t === button))
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${button.dataset.tab}`))
  if (button.dataset.tab === 'profile') loadProfile()
  if (button.dataset.tab === 'contacts') loadContacts()
})

/* ----------------------------------------------------------------- status */

const STATUS_LABELS = {
  idle: ['غير متصل', 'pill-idle'],
  connecting: ['بيتصل...', 'pill-qr'],
  qr: ['محتاج مسح الكود', 'pill-qr'],
  open: ['متصل', 'pill-open'],
  closed: ['انقطع الاتصال', 'pill-off'],
  'logged-out': ['خارج الجهاز', 'pill-off'],
}

function renderStatus() {
  const s = state.status || { status: 'idle' }
  const [label, cls] = STATUS_LABELS[s.status] || STATUS_LABELS.idle
  const pill = $('#status-pill')
  pill.textContent = label
  pill.className = `pill ${cls}`

  const me = s.me
  $('#me-label').textContent = me ? `${me.name || 'بدون اسم'} · +${me.number}` : ''

  if (s.qr) {
    $('#qr-image').src = s.qr
    $('#qr-image').hidden = false
    $('#qr-placeholder').hidden = true
  } else {
    $('#qr-image').hidden = true
    $('#qr-placeholder').hidden = false
    $('#qr-placeholder').textContent = s.status === 'open' ? 'متصل بالفعل ✓' : 'لسه مفيش كود'
  }

  if (s.pairingCode) {
    $('#pairing-result').hidden = false
    $('#pairing-result').textContent = s.pairingCode
  }
  if (s.status === 'open') $('#profile-name-title').textContent = me?.name || 'البروفايل'
}

async function refreshStatus() {
  try {
    state.status = await api('/api/status')
    renderStatus()
  } catch (err) {
    toast(err.message, 'err')
  }
}

$('#btn-connect').addEventListener('click', async () => {
  try {
    await api('/api/connect', { method: 'POST' })
    toast('بيتصل بواتساب...')
    refreshStatus()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-logout').addEventListener('click', async () => {
  if (!confirm('ده هيفصل الجهاز ويمسح الجلسة المحفوظة. متأكد؟')) return
  try {
    await api('/api/logout', { method: 'POST' })
    toast('تم الخروج من الجهاز.')
    refreshStatus()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-pairing').addEventListener('click', async () => {
  const phone = $('#pairing-phone').value.trim()
  if (!phone) return toast('اكتب الرقم الأول.', 'err')
  try {
    const { code } = await api('/api/pairing-code', { method: 'POST', body: { phone } })
    $('#pairing-result').hidden = false
    $('#pairing-result').textContent = code
    toast('الكود جاهز، اكتبه في واتساب.')
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* ---------------------------------------------------------------- profile */

async function loadProfile() {
  if (state.status?.status !== 'open') {
    $('#profile-name-title').textContent = 'البروفايل'
    $('#profile-number').textContent = 'اتصل بواتساب الأول من تبويب الاتصال.'
    return
  }
  try {
    const profile = await api('/api/profile')
    $('#profile-name-title').textContent = profile.name || 'بدون اسم'
    $('#profile-number').textContent = profile.number ? `+${profile.number}` : ''
    $('#name-input').value = profile.name || ''
    $('#about-input').value = profile.about || ''
    $('#about-count').textContent = (profile.about || '').length
    if (profile.photo) {
      $('#avatar').src = profile.photo
      $('#avatar').hidden = false
      $('#avatar-empty').hidden = true
    } else {
      $('#avatar').hidden = true
      $('#avatar-empty').hidden = false
    }
  } catch (err) {
    toast(err.message, 'err')
  }
}

$('#photo-input').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  try {
    const image = await readFileAsDataUrl(file)
    await api('/api/profile/photo', { method: 'POST', body: { image } })
    toast('اتغيرت صورة البروفايل.', 'ok')
    loadProfile()
  } catch (err) {
    toast(err.message, 'err')
  } finally {
    event.target.value = ''
  }
})

$('#btn-remove-photo').addEventListener('click', async () => {
  if (!confirm('حذف صورة البروفايل؟')) return
  try {
    await api('/api/profile/photo', { method: 'DELETE' })
    toast('اتشالت الصورة.', 'ok')
    loadProfile()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-save-name').addEventListener('click', async () => {
  try {
    const { name } = await api('/api/profile/name', { method: 'POST', body: { name: $('#name-input').value } })
    $('#profile-name-title').textContent = name
    toast('اتغير الاسم.', 'ok')
    refreshStatus()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#about-input').addEventListener('input', (event) => {
  $('#about-count').textContent = event.target.value.length
})

$('#btn-save-about').addEventListener('click', async () => {
  try {
    await api('/api/profile/about', { method: 'POST', body: { about: $('#about-input').value } })
    toast('اتغيرت النبذة.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* ----------------------------------------------------------------- status */

$('#status-image').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) {
    state.images.status = null
    $('#status-image-name').textContent = ''
    return
  }
  state.images.status = await readFileAsDataUrl(file)
  $('#status-image-name').textContent = file.name
})

$('#status-audience').addEventListener('change', (event) => {
  const isList = event.target.value === 'list'
  $('#status-list').hidden = !isList
  if (isList) renderListOptions($('#status-list'))
  updateStatusHint()
})

function updateStatusHint() {
  const type = $('#status-audience').value
  const hint = $('#status-hint')
  if (type === 'all') hint.textContent = 'هتظهر لكل جهات الاتصال المسموح لها بالستوري في إعدادات واتساب.'
  else if (type === 'list') hint.textContent = 'هتظهر لأعضاء القائمة المحفوظة بس.'
  else hint.textContent = `هتظهر لـ ${state.selected.size} جهة اتصال محددة.`
}

$('#btn-post-status').addEventListener('click', async () => {
  const type = $('#status-audience').value
  const body = {
    text: $('#status-text').value,
    image: state.images.status,
    audience: type === 'list' ? { type, listId: $('#status-list').value } : { type },
  }
  if (!body.text.trim() && !body.image) return toast('اكتب نص أو اختار صورة.', 'err')
  try {
    await api('/api/status-post', { method: 'POST', body })
    toast('اتنشر الستوري.', 'ok')
    $('#status-text').value = ''
    state.images.status = null
    $('#status-image-name').textContent = ''
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* -------------------------------------------------------------- broadcast */

$('#message-image').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) {
    state.images.message = null
    $('#message-image-name').textContent = ''
    return
  }
  state.images.message = await readFileAsDataUrl(file)
  $('#message-image-name').textContent = file.name
})

$$('input[name="target"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    const value = document.querySelector('input[name="target"]:checked').value
    $('#broadcast-list').hidden = value !== 'list'
    $('#groups-wrap').hidden = value !== 'all'
    if (value === 'list') renderListOptions($('#broadcast-list'))
  })
})

function broadcastTarget() {
  const type = document.querySelector('input[name="target"]:checked').value
  const target = { type, limit: Number($('#limit').value) || 100 }
  if (type === 'list') target.listId = $('#broadcast-list').value
  if (type === 'selected') target.ids = [...state.selected]
  if (type === 'all') target.includeGroups = $('#include-groups').checked
  return target
}

function broadcastBody() {
  return {
    message: $('#message-text').value,
    image: state.images.message,
    target: broadcastTarget(),
    delayMin: (Number($('#delay-min').value) || 8) * 1000,
    delayMax: (Number($('#delay-max').value) || 20) * 1000,
  }
}

$('#btn-preview').addEventListener('click', async () => {
  try {
    const { total, recipients } = await api('/api/broadcast', { method: 'POST', body: { ...broadcastBody(), dryRun: true } })
    const names = recipients.slice(0, 12).map((r) => r.name).join('، ')
    alert(`هيتبعت لـ ${total} جهة اتصال:\n${names}${total > 12 ? ' ...' : ''}`)
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-send').addEventListener('click', async () => {
  const body = broadcastBody()
  // Always resolve the real recipient list first, so the confirm names who will get it.
  let preview
  try {
    preview = await api('/api/broadcast', { method: 'POST', body: { ...body, dryRun: true } })
  } catch (err) {
    return toast(err.message, 'err')
  }
  if (!preview.total) return toast('مفيش مستلمين مطابقين.', 'err')
  const names = preview.recipients.slice(0, 15).map((r) => r.name).join('، ')
  const rest = preview.total > 15 ? ` و${preview.total - 15} غيرهم` : ''
  const ok = confirm(
    `هيتبعت لـ ${preview.total} جهة اتصال:\n${names}${rest}\n\nالرسايل بتتبعت واحدة واحدة بفاصل زمني. تأكيد الإرسال؟`,
  )
  if (!ok) return
  try {
    await api('/api/broadcast', { method: 'POST', body })
    $('#send-log').innerHTML = ''
    toast('بدأ الإرسال...', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-stop').addEventListener('click', async () => {
  try {
    await api('/api/broadcast/stop', { method: 'POST' })
    toast('بيوقف بعد الرسالة الحالية...')
  } catch (err) {
    toast(err.message, 'err')
  }
})

function renderBroadcast(run) {
  if (!run) return
  state.broadcast = run
  $('#progress-wrap').hidden = !run.active && !run.total
  const pct = run.total ? Math.round((run.index / run.total) * 100) : 0
  $('#progress-fill').style.width = `${pct}%`
  $('#progress-label').textContent = run.active
    ? `بيتبعت ${run.index} من ${run.total} — ${run.current?.name || ''}`
    : run.total
      ? `خلص: ${run.sent} وصلت، ${run.failed} فشلت${run.aborted ? ' (اتوقف)' : ''}`
      : ''
  $('#btn-stop').disabled = !run.active
  $('#btn-send').disabled = run.active

  if (run.results?.length) {
    $('#send-log').innerHTML = run.results
      .slice()
      .reverse()
      .map(
        (r) =>
          `<li><span>${escapeHtml(r.name)}</span><span class="${r.ok ? 'ok' : 'fail'}">${r.ok ? 'تم ✓' : escapeHtml(r.error || 'فشل')}</span></li>`,
      )
      .join('')
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

/* --------------------------------------------------------------- contacts */

let searchTimer = null
$('#contact-search').addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(loadContacts, 250)
})
$('#show-groups').addEventListener('change', loadContacts)

async function loadContacts() {
  try {
    const q = $('#contact-search').value.trim()
    const groups = $('#show-groups').checked ? '1' : ''
    const { contacts, total } = await api(`/api/contacts?q=${encodeURIComponent(q)}&groups=${groups}`)
    state.contacts = contacts
    renderContacts()
    $('#contacts-count').textContent = `${contacts.length} من ${total}`
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderContacts() {
  const list = $('#contact-list')
  if (!state.contacts.length) {
    list.innerHTML = '<div class="contact"><span class="muted">مفيش جهات اتصال. اتأكد إنك متصل ومزامنة جهات الاتصال خلصت.</span></div>'
    return
  }
  list.innerHTML = state.contacts
    .map(
      (c) => `
      <label class="contact ${c.isGroup ? 'group' : ''}">
        <input type="checkbox" data-jid="${escapeHtml(c.jid)}" ${state.selected.has(c.jid) ? 'checked' : ''} />
        <span class="name">${escapeHtml(c.name)}</span>
        <span class="num">${c.isGroup ? 'جروب' : `+${escapeHtml(c.number)}`}</span>
      </label>`,
    )
    .join('')
}

$('#contact-list').addEventListener('change', (event) => {
  const box = event.target.closest('input[type="checkbox"]')
  if (!box) return
  if (box.checked) state.selected.add(box.dataset.jid)
  else state.selected.delete(box.dataset.jid)
  saveSelection()
})

$('#btn-select-all').addEventListener('click', () => {
  state.contacts.forEach((c) => state.selected.add(c.jid))
  saveSelection()
  renderContacts()
})

$('#btn-select-none').addEventListener('click', () => {
  state.contacts.forEach((c) => state.selected.delete(c.jid))
  saveSelection()
  renderContacts()
})

/* ------------------------------------------------------------------ lists */

async function loadLists() {
  try {
    const { lists } = await api('/api/lists')
    state.lists = lists
    renderLists()
    renderListOptions($('#broadcast-list'))
    renderListOptions($('#status-list'))
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderLists() {
  const el = $('#lists')
  if (!state.lists.length) {
    el.innerHTML = '<li class="muted">مفيش قوائم محفوظة بعد.</li>'
    return
  }
  el.innerHTML = state.lists
    .map(
      (l) => `
      <li>
        <div>
          <strong>${escapeHtml(l.name)}</strong>
          <div class="meta">${l.count} جهة اتصال</div>
        </div>
        <div class="row" style="margin:0">
          <button class="btn" data-load="${l.id}">عرض</button>
          <button class="btn btn-danger-ghost" data-delete="${l.id}">حذف</button>
        </div>
      </li>`,
    )
    .join('')
}

function renderListOptions(select) {
  if (!select) return
  const current = select.value
  select.innerHTML = state.lists.map((l) => `<option value="${l.id}">${escapeHtml(l.name)} (${l.count})</option>`).join('')
  if (current) select.value = current
  updateStatusHint()
}

$('#lists').addEventListener('click', async (event) => {
  const loadBtn = event.target.closest('[data-load]')
  const deleteBtn = event.target.closest('[data-delete]')
  if (loadBtn) {
    const list = state.lists.find((l) => l.id === loadBtn.dataset.load)
    if (!list) return
    state.selected = new Set(list.ids)
    saveSelection()
    await loadContacts()
    toast(`اتحمّلت قائمة ${list.name}.`)
  }
  if (deleteBtn) {
    if (!confirm('حذف القائمة؟')) return
    await api(`/api/lists/${deleteBtn.dataset.delete}`, { method: 'DELETE' })
    loadLists()
  }
})

$('#btn-save-list').addEventListener('click', async () => {
  const name = $('#list-name').value.trim()
  if (!name) return toast('اكتب اسم القائمة.', 'err')
  if (!state.selected.size) return toast('حدد جهات اتصال الأول.', 'err')
  try {
    await api('/api/lists', { method: 'POST', body: { name, ids: [...state.selected] } })
    $('#list-name').value = ''
    toast('اتحفظت القائمة.', 'ok')
    loadLists()
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* -------------------------------------------------------------------- SSE */

function connectEvents() {
  const source = new EventSource('/api/events')
  source.onmessage = (event) => {
    let payload
    try {
      payload = JSON.parse(event.data)
    } catch {
      return
    }
    if (payload.type === 'status') {
      state.status = payload.data
      renderStatus()
      if (payload.data.status === 'open') loadProfile()
    }
    if (payload.type === 'broadcast') renderBroadcast(payload.data)
    if (payload.type === 'contacts') loadContacts()
  }
  source.onerror = () => {
    source.close()
    setTimeout(connectEvents, 3000)
  }
}

/* ------------------------------------------------------------------- boot */

saveSelection()
refreshStatus()
loadLists()
connectEvents()
updateStatusHint()
setInterval(() => {
  if (document.querySelector('.panel.active')?.id === 'tab-connect') refreshStatus()
}, 5000)
