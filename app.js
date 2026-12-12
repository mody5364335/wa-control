const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => [...document.querySelectorAll(sel)]

const state = {
  view: 'send',
  status: {},
  settings: {},
  contacts: [],
  groups: [],
  templates: [],
  selected: new Set(),
  target: 'selected',
  groupId: '',
  image: null,
  send: null,
  importPreview: null,
  importFile: null,
  importFilename: '',
  editingTemplate: null,
  bulk: new Set(),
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
  if (res.status === 401) {
    window.location.href = '/login'
    throw new Error('unauthorized')
  }
  if (!res.ok) throw new Error(data.error || `فشل الطلب (${res.status})`)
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
  }, 3600)
}

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])

function readFile(file, as = 'dataUrl') {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('مش قادر أقرا الملف.'))
    if (as === 'text') reader.readAsText(file)
    else reader.readAsDataURL(file)
  })
}

/* ------------------------------------------------------------------- nav */

function switchView(view) {
  state.view = view
  $$('.nav-item').forEach((item) => item.classList.toggle('is-active', item.dataset.view === view))
  $$('.view').forEach((section) => section.classList.toggle('is-active', section.id === `view-${view}`))
  if (view === 'contacts') loadContactsView()
  if (view === 'groups') loadGroupsView()
  if (view === 'templates') renderTemplates()
  if (view === 'account') loadProfile()
}

$('#nav').addEventListener('click', (event) => {
  const item = event.target.closest('.nav-item')
  if (item) switchView(item.dataset.view)
})

/* ---------------------------------------------------------------- status */

const STATUS_TEXT = {
  idle: ['غير متصل', ''],
  connecting: ['جارٍ الاتصال', 'is-warn'],
  qr: ['محتاج مسح الكود', 'is-warn'],
  open: ['متصل', 'is-open'],
  closed: ['انقطع الاتصال', 'is-off'],
  'logged-out': ['خارج الجهاز', 'is-off'],
}

function renderStatus() {
  const s = state.status || {}
  const [label, cls] = STATUS_TEXT[s.status] || STATUS_TEXT.idle
  $('#status-text').textContent = label
  $('#status-chip .dot').className = `dot ${cls}`
  $('#side-number').textContent = s.me?.number ? `+${s.me.number}` : ''

  if (s.qr) {
    $('#qr').src = s.qr
    $('#qr').hidden = false
    $('#qr-empty').hidden = true
  } else {
    $('#qr').hidden = true
    $('#qr-empty').hidden = false
    $('#qr-empty').textContent = s.status === 'open' ? 'متصل بالفعل' : 'مفيش كود'
  }
  if (s.pairingCode) $('#pair-code').textContent = s.pairingCode
}

async function refreshState() {
  try {
    const data = await api('/api/state')
    state.status = data
    state.settings = data.settings || {}
    renderStatus()
    applySettingsToInputs()
    renderSendState(data.send)
  } catch {
    /* ignore */
  }
}

/* -------------------------------------------------------------- settings */

function applySettingsToInputs() {
  const s = state.settings || {}
  if (!$('#batch-size').value) $('#batch-size').value = s.batchSize ?? 5
  if (!$('#batch-pause').value) $('#batch-pause').value = s.batchPauseSec ?? 60
  if (!$('#delay-min').value) $('#delay-min').value = s.delayMin ?? 8
  if (!$('#delay-max').value) $('#delay-max').value = s.delayMax ?? 20
  renderPlan()
}

/* ---------------------------------------------------------------- send UI */

function currentRecipientsCount() {
  if (state.target === 'selected') return state.selected.size
  if (state.target === 'all') return state.contacts.length
  if (state.target === 'vip') {
    const ids = new Set()
    state.groups.filter((g) => g.vip).forEach((g) => (g.ids || []).forEach((jid) => ids.add(jid)))
    return ids.size
  }
  if (state.target === 'group') {
    const group = state.groups.find((g) => g.id === state.groupId)
    return group ? (group.ids || []).length : 0
  }
  return 0
}

function renderPlan() {
  const total = currentRecipientsCount()
  const size = Math.max(1, Number($('#batch-size').value) || 5)
  const batches = total ? Math.ceil(total / size) : 0
  const pause = Number($('#batch-pause').value) || 60
  $('#plan-summary').textContent = total
    ? `${total} مستلم · ${batches} دفعة · انتظار ${pause} ثانية بين كل دفعة ودفعة`
    : 'مفيش مستلمين متحددين لسه.'
}

function targetBody() {
  return {
    type: state.target,
    groupId: state.target === 'group' ? state.groupId : undefined,
    ids: state.target === 'selected' ? [...state.selected] : undefined,
  }
}

function sendOptions() {
  return {
    batchSize: Number($('#batch-size').value) || 5,
    batchPauseSec: Number($('#batch-pause').value) || 60,
    delayMin: Number($('#delay-min').value) || 8,
    delayMax: Number($('#delay-max').value) || 20,
  }
}

$('#target-seg').addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (!button) return
  state.target = button.dataset.target
  $$('#target-seg button').forEach((b) => b.classList.toggle('is-active', b === button))
  $('#group-row').hidden = state.target !== 'group'
  $('#picker-row').hidden = state.target !== 'selected'
  $('#contact-list').hidden = state.target !== 'selected'
  renderPlan()
})

$('#group-select').addEventListener('change', (event) => {
  state.groupId = event.target.value
  const group = state.groups.find((g) => g.id === state.groupId)
  $('#group-count').textContent = group ? `${(group.ids || []).length} عضو` : ''
  renderPlan()
})

const PLAN_INPUTS = ['#batch-size', '#batch-pause', '#delay-min', '#delay-max']
PLAN_INPUTS.forEach((sel) => {
  $(sel).addEventListener('input', renderPlan)
})

$('#message').addEventListener('input', renderTokenHint)

function renderTokenHint() {
  const tokens = [...$('#message').value.matchAll(/\}\s*([A-Za-z]{1,3}|name|phone|number)\s*\{|\{\s*([A-Za-z]{1,3}|name|phone|number)\s*\}/g)].map((m) =>
    (m[1] || m[2]).toLowerCase(),
  )
  const unique = [...new Set(tokens)]
  $('#token-hint').textContent = unique.length ? `المتغيرات: ${unique.join(' · ')}` : ''
}

$('#tokens').addEventListener('click', (event) => {
  const token = event.target.closest('.token')
  if (!token) return
  const area = $('#message')
  const insert = token.dataset.token
  const start = area.selectionStart ?? area.value.length
  area.value = area.value.slice(0, start) + insert + area.value.slice(area.selectionEnd ?? start)
  area.focus()
  area.selectionStart = area.selectionEnd = start + insert.length
  renderTokenHint()
})

$('#image').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  state.image = await readFile(file)
  $('#attach').hidden = false
  $('#attach').textContent = `صورة مرفقة: ${file.name}`
})

/* -------------------------------------------------------------- contacts */

async function loadContacts() {
  try {
    const { contacts } = await api('/api/contacts')
    state.contacts = contacts
    renderPicker()
    renderPlan()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderPicker() {
  const q = ($('#contact-search').value || '').trim().toLowerCase()
  const list = state.contacts.filter((c) => !q || c.name.toLowerCase().includes(q) || c.number.includes(q))
  const el = $('#contact-list')
  if (!list.length) {
    el.innerHTML = '<div class="empty">مفيش جهات اتصال. اربط واتساب أو استورد ملف من تبويب جهات الاتصال.</div>'
    return
  }
  el.innerHTML = list
    .map(
      (c) => `<label class="contact">
        <input type="checkbox" data-jid="${escapeHtml(c.jid)}" ${state.selected.has(c.jid) ? 'checked' : ''} />
        <span class="name">${escapeHtml(c.name)}</span>
        ${c.source === 'import' ? '<span class="badge">إكسل</span>' : ''}
        <span class="num">+${escapeHtml(c.number)}</span>
      </label>`,
    )
    .join('')
}

$('#contact-search').addEventListener('input', renderPicker)
$('#contact-list').addEventListener('change', (event) => {
  const box = event.target.closest('input[type="checkbox"]')
  if (!box) return
  if (box.checked) state.selected.add(box.dataset.jid)
  else state.selected.delete(box.dataset.jid)
  renderPlan()
})
$('#btn-select-none').addEventListener('click', () => {
  state.selected.clear()
  renderPicker()
  renderPlan()
})

/* ---------------------------------------------------------------- review */

let previewData = null

async function openReview({ dryRun = false } = {}) {
  const message = $('#message').value
  if (!message.trim() && !state.image) return toast('اكتب رسالة الأول.', 'err')
  const total = currentRecipientsCount()
  if (!total) return toast('اختار مستلمين الأول.', 'err')

  try {
    previewData = await api('/api/preview', {
      method: 'POST',
      body: { message, target: targetBody(), batchSize: sendOptions().batchSize },
    })
  } catch (err) {
    return toast(err.message, 'err')
  }

  $('#modal-summary').textContent = `${previewData.total} مستلم · ${previewData.batchCount} دفعة · ${previewData.batchSize} في الدفعة`
  $('#modal-preview').textContent = previewData.sample[0]?.text || '(مفيش نص)'
  $('#modal-list').innerHTML = previewData.sample
    .map(
      (s) => `<div class="contact"><span class="name">${escapeHtml(s.name)}</span><span class="num">+${escapeHtml(s.number)}</span></div>`,
    )
    .join('')
  if (previewData.missingFields.length) {
    $('#modal-summary').textContent += ` · متغيرات فاضية: ${previewData.missingFields.join(', ')}`
  }
  $('#modal-confirm').checked = false
  $('#modal-send').disabled = true
  $('#modal').hidden = false
  $('#modal').dataset.dryRun = dryRun ? '1' : ''
}

$('#btn-review').addEventListener('click', () => openReview({ dryRun: false }))
$('#btn-dry').addEventListener('click', () => openReview({ dryRun: true }))
$('#modal-close').addEventListener('click', () => ($('#modal').hidden = true))
$('#modal-cancel').addEventListener('click', () => ($('#modal').hidden = true))
$('#modal-confirm').addEventListener('change', (event) => {
  $('#modal-send').disabled = !event.target.checked
})

$('#modal-send').addEventListener('click', async () => {
  const dryRun = $('#modal').dataset.dryRun === '1'
  $('#modal').hidden = true
  try {
    await api('/api/send', {
      method: 'POST',
      body: {
        message: $('#message').value,
        image: state.image,
        target: targetBody(),
        ...sendOptions(),
        dryRun,
        confirm: !dryRun,
      },
    })
    $('#progress-card').hidden = false
    toast(dryRun ? 'تجربة بدون إرسال بدأت.' : 'بدأ الإرسال.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-stop').addEventListener('click', async () => {
  try {
    await api('/api/send/stop', { method: 'POST' })
    toast('هيقف بعد الرسالة الحالية.')
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* -------------------------------------------------------------- progress */

function renderSendState(run) {
  if (!run) return
  state.send = run
  const card = $('#progress-card')
  if (!run.active && !run.total) {
    card.hidden = true
    return
  }
  card.hidden = false
  const pct = run.total ? Math.round((run.index / run.total) * 100) : 0
  $('#progress-fill').style.width = `${pct}%`
  $('#progress-title').textContent = run.active
    ? run.dryRun
      ? 'تجربة بدون إرسال'
      : 'جارٍ الإرسال'
    : run.dryRun
      ? 'خلصت التجربة'
      : 'خلص الإرسال'
  $('#progress-label').textContent = run.active
    ? run.waitingUntil
      ? `استراحة قبل الدفعة ${run.batchIndex + 1}`
      : `الدفعة ${run.batchIndex} من ${run.batchCount} · ${run.current?.name || ''}`
    : `خلص: ${run.sent} تم، ${run.failed} فشل${run.aborted ? ' · اتوقف' : ''}`
  $('#progress-counts').textContent = `${run.index}/${run.total}`
  $('#btn-stop').disabled = !run.active

  if (run.results?.length) {
    $('#log').innerHTML = run.results
      .slice()
      .reverse()
      .slice(0, 120)
      .map(
        (r) =>
          `<li><span>${escapeHtml(r.name)}</span><span class="${r.ok ? 'ok' : 'fail'}">${
            r.ok ? (r.dryRun ? 'تجربة' : 'تم') : escapeHtml(r.error || 'فشل')
          }</span></li>`,
      )
      .join('')
  }
}

/* -------------------------------------------------------- contacts view */

async function loadContactsView() {
  try {
    const { contacts, total } = await api('/api/contacts')
    state.contacts = contacts
    $('#contacts-total').textContent = `${total} جهة اتصال`
    renderContactsView()
    renderBulkGroupSelect()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderContactsView() {
  const q = ($('#contacts-search').value || '').trim().toLowerCase()
  const list = state.contacts.filter((c) => !q || c.name.toLowerCase().includes(q) || c.number.includes(q))
  $('#contacts-list').innerHTML = list.length
    ? list
        .map(
          (c) => `<label class="contact">
            <input type="checkbox" data-bulk="${escapeHtml(c.jid)}" ${state.bulk.has(c.jid) ? 'checked' : ''} />
            <span class="name">${escapeHtml(c.name)}</span>
            ${c.source === 'import' ? '<span class="badge">إكسل</span>' : ''}
            <span class="num">+${escapeHtml(c.number)}</span>
          </label>`,
        )
        .join('')
    : '<div class="empty">مفيش جهات اتصال بعد.</div>'
  $('#bulk-row').hidden = state.bulk.size === 0
  $('#bulk-count').textContent = `${state.bulk.size} محدد`
}

$('#contacts-search').addEventListener('input', renderContactsView)
$('#contacts-list').addEventListener('change', (event) => {
  const box = event.target.closest('input[type="checkbox"]')
  if (!box) return
  if (box.checked) state.bulk.add(box.dataset.bulk)
  else state.bulk.delete(box.dataset.bulk)
  renderContactsView()
})

function renderBulkGroupSelect() {
  $('#bulk-group').innerHTML = state.groups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('')
}

$('#btn-add-to-group').addEventListener('click', async () => {
  const groupId = $('#bulk-group').value
  if (!groupId) return toast('اعمل مجموعة الأول.', 'err')
  try {
    await api(`/api/groups/${groupId}/members`, { method: 'POST', body: { ids: [...state.bulk] } })
    toast('اتضافوا للمجموعة.', 'ok')
    await loadGroups()
    state.bulk.clear()
    renderContactsView()
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* --------------------------------------------------------------- import */

$('#btn-import-toggle').addEventListener('click', () => {
  $('#import-card').hidden = !$('#import-card').hidden
})

$('#sheet').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  await previewImport(file)
})

$('#drop').addEventListener('dragover', (event) => event.preventDefault())
$('#drop').addEventListener('drop', async (event) => {
  event.preventDefault()
  const file = event.dataTransfer?.files?.[0]
  if (file) await previewImport(file)
})

async function previewImport(file) {
  try {
    const dataUrl = await readFile(file)
    const preview = await api('/api/import/preview', { method: 'POST', body: { file: dataUrl, filename: file.name } })
    state.importPreview = preview
    state.importFile = dataUrl
    state.importFilename = file.name
    $('#drop-label').textContent = file.name
    $('#import-preview').hidden = false

    const options = preview.columns
      .map((c) => `<option value="${c.letter}">${c.letter} — ${escapeHtml(c.header || '')}${c.sample.length ? ` (${escapeHtml(c.sample[0])})` : ''}</option>`)
      .join('')
    $('#name-col').innerHTML = options
    $('#phone-col').innerHTML = options
    if (preview.guess.nameColumn) $('#name-col').value = preview.guess.nameColumn
    if (preview.guess.phoneColumn) $('#phone-col').value = preview.guess.phoneColumn

    const letters = preview.columns.map((c) => c.letter)
    $('#import-table').innerHTML =
      `<thead><tr>${letters.map((l) => `<th>${l}</th>`).join('')}</tr></thead><tbody>${preview.sample
        .map((row) => `<tr>${letters.map((l) => `<td>${escapeHtml(row[l] || '')}</td>`).join('')}</tr>`)
        .join('')}</tbody>`
    $('#import-info').textContent = `${preview.rowCount} صف · ${preview.sheet || ''}`
  } catch (err) {
    toast(err.message, 'err')
  }
}

$('#btn-import').addEventListener('click', async () => {
  if (!state.importFile) return
  try {
    const result = await api('/api/import', {
      method: 'POST',
      body: {
        file: state.importFile,
        filename: state.importFilename,
        nameColumn: $('#name-col').value,
        phoneColumn: $('#phone-col').value,
        groupName: $('#import-group').value,
        vip: $('#import-vip').checked,
      },
    })
    toast(`تم: ${result.added} جديد، ${result.updated} موجود${result.skippedCount ? `، ${result.skippedCount} اتخطى` : ''}`, 'ok')
    $('#import-preview').hidden = true
    $('#import-card').hidden = true
    $('#import-group').value = ''
    state.importFile = null
    await loadContacts()
    await loadGroups()
    await loadContactsView()
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* --------------------------------------------------------------- groups */

async function loadGroups() {
  try {
    const { groups } = await api('/api/groups')
    state.groups = groups
    renderGroupSelects()
    renderPlan()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderGroupSelects() {
  const options = state.groups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)}${g.vip ? ' · VIP' : ''} (${g.count ?? (g.ids || []).length})</option>`).join('')
  $('#group-select').innerHTML = options
  $('#status-group').innerHTML = options
  $('#bulk-group').innerHTML = options
  if (state.groupId) $('#group-select').value = state.groupId
}

async function loadGroupsView() {
  await loadGroups()
  const el = $('#group-list')
  el.innerHTML = state.groups.length
    ? state.groups
        .map(
          (g) => `<div class="group-item">
            <div class="group-head">
              <div>
                <div class="group-name">${escapeHtml(g.name)}${g.vip ? '<span class="tag">VIP</span>' : ''}</div>
                <div class="group-meta">${g.count ?? (g.ids || []).length} عضو</div>
              </div>
              <div class="group-actions">
                <button class="btn btn-quiet" data-vip="${g.id}">${g.vip ? 'إلغاء VIP' : 'تعيين VIP'}</button>
                <button class="btn btn-quiet" data-del="${g.id}">حذف</button>
              </div>
            </div>
          </div>`,
        )
        .join('')
    : '<div class="empty">مفيش مجموعات بعد. اعمل واحدة فوق.</div>'
}

$('#btn-create-group').addEventListener('click', async () => {
  const name = $('#new-group-name').value.trim()
  if (!name) return toast('اكتب اسم المجموعة.', 'err')
  try {
    await api('/api/groups', { method: 'POST', body: { name, vip: $('#new-group-vip').checked } })
    $('#new-group-name').value = ''
    $('#new-group-vip').checked = false
    await loadGroupsView()
    toast('اتعملت المجموعة.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#group-list').addEventListener('click', async (event) => {
  const vipBtn = event.target.closest('[data-vip]')
  const delBtn = event.target.closest('[data-del]')
  try {
    if (vipBtn) {
      const group = state.groups.find((g) => g.id === vipBtn.dataset.vip)
      await api(`/api/groups/${group.id}`, { method: 'PATCH', body: { vip: !group.vip } })
      await loadGroupsView()
    }
    if (delBtn) {
      if (!confirm('حذف المجموعة؟ جهات الاتصال نفسها مش هتتحذف.')) return
      await api(`/api/groups/${delBtn.dataset.del}`, { method: 'DELETE' })
      await loadGroupsView()
    }
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* ------------------------------------------------------------- templates */

async function loadTemplates() {
  try {
    const { templates } = await api('/api/templates')
    state.templates = templates
    renderTemplates()
    renderTplChips()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderTplChips() {
  $('#tpl-chips').innerHTML = state.templates.map((t) => `<button class="chip" data-tpl="${t.id}">${escapeHtml(t.name)}</button>`).join('')
}

$('#tpl-chips').addEventListener('click', (event) => {
  const chip = event.target.closest('[data-tpl]')
  if (!chip) return
  const template = state.templates.find((t) => t.id === chip.dataset.tpl)
  if (!template) return
  $('#message').value = template.body
  renderTokenHint()
  toast(`اتحمّل قالب: ${template.name}`)
})

function renderTemplates() {
  $('#tpl-list').innerHTML = state.templates.length
    ? state.templates
        .map(
          (t) => `<div class="tpl-item">
            <div class="tpl-head">
              <span class="tpl-name">${escapeHtml(t.name)}</span>
              <span class="group-actions">
                <button class="btn btn-quiet" data-use="${t.id}">استخدام</button>
                <button class="btn btn-quiet" data-edit="${t.id}">تعديل</button>
                <button class="btn btn-quiet" data-deltpl="${t.id}">حذف</button>
              </span>
            </div>
            <div class="tpl-body">${escapeHtml(t.body)}</div>
          </div>`,
        )
        .join('')
    : '<div class="empty">مفيش قوالب بعد.</div>'
}

$('#btn-save-tpl').addEventListener('click', async () => {
  const name = $('#tpl-name').value.trim()
  const body = $('#tpl-body').value
  if (!body.trim()) return toast('اكتب نص القالب.', 'err')
  try {
    if (state.editingTemplate) {
      await api(`/api/templates/${state.editingTemplate}`, { method: 'PATCH', body: { name, body } })
      state.editingTemplate = null
    } else {
      await api('/api/templates', { method: 'POST', body: { name, body } })
    }
    $('#tpl-name').value = ''
    $('#tpl-body').value = ''
    await loadTemplates()
    toast('اتحفظ القالب.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#tpl-list').addEventListener('click', async (event) => {
  const useBtn = event.target.closest('[data-use]')
  const editBtn = event.target.closest('[data-edit]')
  const delBtn = event.target.closest('[data-deltpl]')
  try {
    if (useBtn) {
      const template = state.templates.find((t) => t.id === useBtn.dataset.use)
      $('#message').value = template.body
      switchView('send')
      renderTokenHint()
    }
    if (editBtn) {
      const template = state.templates.find((t) => t.id === editBtn.dataset.edit)
      state.editingTemplate = template.id
      $('#tpl-name').value = template.name
      $('#tpl-body').value = template.body
    }
    if (delBtn) {
      await api(`/api/templates/${delBtn.dataset.deltpl}`, { method: 'DELETE' })
      await loadTemplates()
    }
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* --------------------------------------------------------------- account */

async function loadProfile() {
  if (state.status.status !== 'open') return
  try {
    const profile = await api('/api/profile')
    $('#profile-name').value = profile.name || ''
    $('#profile-about').value = profile.about || ''
    if (profile.photo) {
      $('#avatar').src = profile.photo
      $('#avatar').hidden = false
      $('#avatar-empty').hidden = true
    } else {
      $('#avatar').hidden = true
      $('#avatar-empty').hidden = false
    }
  } catch {
    /* not connected */
  }
}

$('#btn-connect').addEventListener('click', async () => {
  try {
    await api('/api/connect', { method: 'POST' })
    refreshState()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-pair').addEventListener('click', async () => {
  try {
    const { code } = await api('/api/pairing-code', { method: 'POST', body: { phone: $('#pair-phone').value } })
    $('#pair-code').textContent = code
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-logout').addEventListener('click', async () => {
  if (!confirm('فصل الجهاز ومسح الجلسة؟')) return
  try {
    await api('/api/logout', { method: 'POST' })
    refreshState()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#photo').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  try {
    await api('/api/profile/photo', { method: 'POST', body: { image: await readFile(file) } })
    await loadProfile()
    toast('اتغيرت الصورة.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-remove-photo').addEventListener('click', async () => {
  try {
    await api('/api/profile/photo', { method: 'DELETE' })
    await loadProfile()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-save-name').addEventListener('click', async () => {
  try {
    await api('/api/profile/name', { method: 'POST', body: { name: $('#profile-name').value } })
    toast('اتغير الاسم.', 'ok')
    refreshState()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-save-about').addEventListener('click', async () => {
  try {
    await api('/api/profile/about', { method: 'POST', body: { about: $('#profile-about').value } })
    toast('اتغيرت النبذة.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#status-target').addEventListener('change', (event) => {
  $('#status-group').hidden = event.target.value !== 'group'
})

$('#btn-post-status').addEventListener('click', async () => {
  const type = $('#status-target').value
  try {
    await api('/api/status', {
      method: 'POST',
      body: {
        text: $('#status-text').value,
        audience: type === 'group' ? { type, groupId: $('#status-group').value } : { type },
      },
    })
    $('#status-text').value = ''
    toast('اتنشر الستوري.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* ------------------------------------------------------------------- SSE */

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
      state.status = { ...state.status, ...payload.data }
      renderStatus()
      if (payload.data.status === 'open' && state.view === 'account') loadProfile()
    }
    if (payload.type === 'send') renderSendState(payload.data)
    if (payload.type === 'contacts') loadContacts()
  }
  source.onerror = () => {
    source.close()
    setTimeout(connectEvents, 3000)
  }
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  await refreshState()
  await Promise.all([loadContacts(), loadGroups(), loadTemplates()])
  connectEvents()
  renderPlan()
  renderTokenHint()
}

boot()
