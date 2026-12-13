const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => [...document.querySelectorAll(sel)]

const state = {
  view: 'dashboard',
  status: {},
  settings: {},
  contacts: [],
  groups: [],
  tags: [],
  templates: [],
  selected: new Set(),
  target: 'selected',
  groupId: '',
  image: null,
  send: null,
  page: 1,
  limit: 25,
  total: 0,
  editing: null,
  editingTemplate: null,
  importFile: null,
  importFilename: '',
  importPreview: null,
}

/* ------------------------------------------------------------------ utils */

// A failed fetch is the one error this page cannot report to the server, so it is kept here and
// the native side reads it out of localStorage and writes it into the same log file.
const CLIENT_LOG_KEY = 'wa-client-log'

// Sent over GET on purpose: if writes are the thing that fails, this report still reaches the
// server and lands in the phone's log with the page's real origin in it.
function reportToServer(fields) {
  try {
    const query = Object.entries(fields)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value).slice(0, 300))}`)
      .join('&')
    fetch(`/api/diag?${query}`, { cache: 'no-store' }).catch(() => {})
  } catch {
    /* reporting must never break the page */
  }
}

reportToServer({ event: 'page-load', origin: location.origin, href: location.href, ua: navigator.userAgent })

function clientLog(line) {
  try {
    const previous = JSON.parse(localStorage.getItem(CLIENT_LOG_KEY) || '[]')
    previous.push(`${new Date().toISOString()} ${line}`)
    localStorage.setItem(CLIENT_LOG_KEY, JSON.stringify(previous.slice(-120)))
  } catch {
    /* storage full or disabled: the failure is already on screen */
  }
}

async function api(path, { method = 'GET', body } = {}) {
  let res
  try {
    res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch (err) {
    const detail = `${method} ${path} -> ${(err && err.name) || 'Error'}: ${(err && err.message) || err}`
    clientLog(`FETCH FAILED ${detail} (origin ${location.origin})`)
    console.error(`[api] ${detail} (origin ${location.origin})`)
    reportToServer({ event: 'fetch-failed', method, path, origin: location.origin, error: `${(err && err.name) || 'Error'}: ${(err && err.message) || err}` })
    toast(`مفيش اتصال بالسيرفر: ${detail}`, 'err')
    throw err
  }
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

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString('ar-EG', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—')
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('ar-EG', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—')

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('مش قادر أقرا الملف.'))
    reader.readAsDataURL(file)
  })
}

/* ------------------------------------------------------------------ modal */

function openModal(html, { wide = false } = {}) {
  const panel = $('#modal-panel')
  panel.className = `modal-panel${wide ? ' wide' : ''}`
  panel.innerHTML = html
  $('#modal').hidden = false
  panel.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', closeModal))
}

function closeModal() {
  $('#modal').hidden = true
  $('#modal-panel').innerHTML = ''
}

$('#modal').addEventListener('click', (event) => {
  if (event.target.id === 'modal') closeModal()
})

/* ------------------------------------------------------------------- nav */

function switchView(view) {
  state.view = view
  $$('.nav-item').forEach((item) => item.classList.toggle('is-active', item.dataset.view === view))
  $$('.view').forEach((section) => section.classList.toggle('is-active', section.id === `view-${view}`))
  if (view === 'dashboard') loadDashboard()
  if (view === 'contacts') loadContacts()
  if (view === 'groups') loadGroupsView()
  if (view === 'templates') renderTemplates()
  if (view === 'campaigns') loadCampaigns()
  if (view === 'log') loadLog()
  if (view === 'account') loadProfile()
}

$('#nav').addEventListener('click', (event) => {
  const item = event.target.closest('.nav-item')
  if (item) switchView(item.dataset.view)
})

document.addEventListener('click', (event) => {
  const goto = event.target.closest('[data-goto]')
  if (goto) switchView(goto.dataset.goto)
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
    applySettings()
    renderSendState(data.send)
  } catch {
    /* ignore */
  }
}

function applySettings() {
  const s = state.settings || {}
  if (!$('#batch-size').value) $('#batch-size').value = s.batchSize ?? 5
  if (!$('#batch-pause').value) $('#batch-pause').value = s.batchPauseSec ?? 60
  if (!$('#delay-min').value) $('#delay-min').value = s.delayMin ?? 8
  if (!$('#delay-max').value) $('#delay-max').value = s.delayMax ?? 20
  renderPlan()
}

/* ------------------------------------------------------------- dashboard */

async function loadDashboard() {
  try {
    const data = await api('/api/dashboard')
    const c = data.campaigns || {}
    const cards = [
      ['جهات الاتصال', data.totalContacts, `${data.last7} في آخر 7 أيام`],
      ['المجموعات', data.groups, `${data.tags} وسم`],
      ['VIP', data.vipContacts, 'داخل مجموعات VIP'],
      ['موافقون', data.withConsent, `${data.dncCount} في Do Not Contact`],
      ['الحملات', c.campaigns ?? 0, `${c.completedCampaigns ?? 0} مكتملة · ${c.runningCampaigns ?? 0} شغالة`],
      ['رسائل تمت', c.messagesSent ?? 0, `${c.messagesFailed ?? 0} فشلت`],
      ['نسبة النجاح', c.successRate == null ? '—' : `${c.successRate}%`, `${c.messagesPending ?? 0} في الانتظار`],
    ]
    $('#stats').innerHTML = cards
      .map(
        ([label, value, sub]) =>
          `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${value}</div><div class="stat-sub">${sub}</div></div>`,
      )
      .join('')

    const max = Math.max(...data.byDay.map((d) => d.n), 1)
    $('#chart').innerHTML = data.byDay.length
      ? data.byDay
          .map((d) => {
            const h = Math.max(4, Math.round((d.n / max) * 100))
            return `<div class="chart-bar${d.n === max ? ' is-high' : ''}" style="height:${h}%"><span>${d.day.slice(5)}</span></div>`
          })
          .join('')
      : '<div class="empty">مفيش بيانات بعد.</div>'

    $('#activity').innerHTML = data.recentActivity.length
      ? data.recentActivity
          .map((a) => `<li><span>${escapeHtml(a.detail || a.kind)}</span><span class="when">${fmtTime(a.at)}</span></li>`)
          .join('')
      : '<li class="hint">مفيش نشاط بعد.</li>'

    const ops = c.recentOperations || []
    if (ops.length) {
      $('#activity').innerHTML = ops
        .map(
          (o) => `<li><span>${escapeHtml(o.name || o.phone)} · ${escapeHtml(o.campaign_name || '')} · ${escapeHtml(logStatusLabel(o.status))}</span><span class="when">${fmtTime(o.updated_at)}</span></li>`,
        )
        .join('')
    }

    $('#recent-contacts').innerHTML = data.recentContacts.length
      ? `<thead><tr><th>الاسم</th><th>الرقم</th><th>المصدر</th><th>أضيف في</th></tr></thead><tbody>${data.recentContacts
          .map(
            (c) =>
              `<tr><td>${escapeHtml(c.name || '—')}</td><td class="num">+${escapeHtml(c.phone)}</td><td class="muted-cell">${escapeHtml(c.source)}</td><td class="muted-cell">${fmtDate(c.createdAt)}</td></tr>`,
          )
          .join('')}</tbody>`
      : '<tbody><tr><td class="muted-cell">مفيش جهات اتصال بعد.</td></tr></tbody>'
  } catch (err) {
    toast(err.message, 'err')
  }
}

/* -------------------------------------------------------------- contacts */

async function loadContacts() {
  const params = new URLSearchParams({
    q: $('#c-search').value.trim(),
    sort: $('#c-sort').value,
    page: state.page,
    limit: state.limit,
  })
  if ($('#c-group').value) params.set('group', $('#c-group').value)
  if ($('#c-tag').value) params.set('tag', $('#c-tag').value)
  if ($('#c-consent').value) params.set('consent', $('#c-consent').value)
  if ($('#c-dnc').value) params.set('dnc', $('#c-dnc').value)

  try {
    const data = await api(`/api/contacts?${params}`)
    state.contacts = data.contacts
    state.total = data.total
    renderContactsTable()
    const from = data.total ? (data.page - 1) * data.limit + 1 : 0
    const to = Math.min(data.page * data.limit, data.total)
    $('#contacts-info').textContent = `${from}–${to} من ${data.total}`
    $('#c-prev').disabled = data.page <= 1
    $('#c-next').disabled = to >= data.total
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderContactsTable() {
  const table = $('#contacts-table')
  if (!state.contacts.length) {
    table.innerHTML = '<tbody><tr><td class="empty">مفيش نتائج.</td></tr></tbody>'
    return
  }
  table.innerHTML = `
    <thead><tr><th>الاسم</th><th>الرقم</th><th>الوسوم</th><th>المجموعات</th><th>الموافقة</th><th>المصدر</th><th>أضيف في</th><th></th></tr></thead>
    <tbody>
      ${state.contacts
        .map(
          (c) => `<tr>
        <td>${escapeHtml(c.name || '—')}${c.dnc ? ' <span class="pill-tag pill-off">DNC</span>' : ''}</td>
        <td class="num">+${escapeHtml(c.phone)}${c.altPhone ? `<div class="muted-cell">بديل: ${escapeHtml(c.altPhone)}</div>` : ''}</td>
        <td>${c.tags.map((t) => `<span class="pill-tag">${escapeHtml(t.name)}</span>`).join('') || '<span class="muted-cell">—</span>'}</td>
        <td>${c.groups.map((g) => `<span class="pill-tag${g.vip ? ' pill-ok' : ''}">${escapeHtml(g.name)}</span>`).join('') || '<span class="muted-cell">—</span>'}</td>
        <td>${c.consent ? `<span class="pill-tag pill-ok">موافق</span>` : `<span class="pill-tag pill-warn">غير موافق</span>`}</td>
        <td class="muted-cell">${escapeHtml(c.source)}</td>
        <td class="muted-cell">${fmtDate(c.createdAt)}</td>
        <td><div class="row-actions">
          <button data-edit="${c.id}">تعديل</button>
          <button data-dnc="${c.id}">${c.dnc ? 'إلغاء DNC' : 'DNC'}</button>
          <button class="danger" data-del="${c.id}">حذف</button>
        </div></td>
      </tr>`,
        )
        .join('')}
    </tbody>`
}

$('#c-search').addEventListener('input', () => {
  state.page = 1
  clearTimeout(window.__searchTimer)
  window.__searchTimer = setTimeout(loadContacts, 250)
})
;['#c-sort', '#c-group', '#c-tag', '#c-consent', '#c-dnc'].forEach((sel) => {
  $(sel).addEventListener('change', () => {
    state.page = 1
    loadContacts()
  })
})
$('#c-prev').addEventListener('click', () => {
  if (state.page > 1) {
    state.page -= 1
    loadContacts()
  }
})
$('#c-next').addEventListener('click', () => {
  state.page += 1
  loadContacts()
})

$('#contacts-table').addEventListener('click', async (event) => {
  const edit = event.target.closest('[data-edit]')
  const del = event.target.closest('[data-del]')
  const dnc = event.target.closest('[data-dnc]')
  if (edit) openContactModal(Number(edit.dataset.edit))
  if (dnc) {
    const contact = state.contacts.find((c) => c.id === Number(dnc.dataset.dnc))
    try {
      await api(`/api/contacts/${contact.id}`, { method: 'PATCH', body: { dnc: !contact.dnc, dncReason: contact.dnc ? '' : 'طلب إيقاف الرسائل' } })
      toast(contact.dnc ? 'اتشال من DNC.' : 'اتضاف لـ Do Not Contact.', 'ok')
      loadContacts()
    } catch (err) {
      toast(err.message, 'err')
    }
  }
  if (del) {
    const contact = state.contacts.find((c) => c.id === Number(del.dataset.del))
    openModal(`
      <div class="modal-head"><h2>حذف جهة اتصال</h2><button class="icon-btn" data-close>×</button></div>
      <div class="modal-body"><p>هتحذف <strong>${escapeHtml(contact.name || contact.phone)}</strong> نهائي. مش هينفع ترجع.</p></div>
      <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-danger" id="confirm-del">حذف</button></div>
    `)
    $('#confirm-del').addEventListener('click', async () => {
      try {
        await api(`/api/contacts/${contact.id}`, { method: 'DELETE' })
        closeModal()
        toast('اتحذفت.', 'ok')
        loadContacts()
      } catch (err) {
        toast(err.message, 'err')
      }
    })
  }
})

function openContactModal(id = null) {
  const contact = id ? state.contacts.find((c) => c.id === id) : null
  const tags = (contact?.tags || []).map((t) => t.name)
  openModal(
    `
    <div class="modal-head"><h2>${contact ? 'تعديل جهة اتصال' : 'جهة اتصال جديدة'}</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <div class="form-grid">
        <label>الاسم<input id="f-name" class="field" value="${escapeHtml(contact?.name || '')}" /></label>
        <label>الرقم<input id="f-phone" class="field" inputmode="numeric" value="${escapeHtml(contact?.phone || '')}" ${contact ? '' : 'placeholder="01001234567"'} /></label>
        <label>رقم بديل<input id="f-alt" class="field" inputmode="numeric" value="${escapeHtml(contact?.altPhone || '')}" /></label>
        <label>المصدر<input class="field" value="${escapeHtml(contact?.source || 'manual')}" disabled /></label>
      </div>
      <h3>الوسوم</h3>
      <div class="tag-input" id="tag-box"></div>
      <div class="row"><input id="f-tag" class="field slim" placeholder="وسم جديد" /><button class="btn btn-quiet" id="add-tag">إضافة</button></div>
      <h3>الموافقة</h3>
      <label class="check"><input type="checkbox" id="f-consent" ${contact?.consent ? 'checked' : ''} /> موافق على استقبال الرسائل</label>
      <div class="row"><input id="f-consent-source" class="field" placeholder="مصدر الموافقة (مثال: طلب على واتساب)" value="${escapeHtml(contact?.consentSource || '')}" /></div>
      <h3>ملاحظات</h3>
      <textarea id="f-notes" class="field textarea" rows="2">${escapeHtml(contact?.notes || '')}</textarea>
      <div class="modal-error" id="f-error"></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" data-close>إلغاء</button>
      <button class="btn btn-primary" id="save-contact">${contact ? 'حفظ التعديلات' : 'إضافة'}</button>
    </div>
  `,
  )

  const tagBox = $('#tag-box')
  const drawTags = () => {
    tagBox.innerHTML = tags.length
      ? tags.map((t, i) => `<span class="tag-chip">${escapeHtml(t)}<button data-i="${i}">×</button></span>`).join('')
      : '<span class="hint">مفيش وسوم</span>'
  }
  drawTags()

  tagBox.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-i]')
    if (!btn) return
    tags.splice(Number(btn.dataset.i), 1)
    drawTags()
  })

  $('#add-tag').addEventListener('click', () => {
    const value = $('#f-tag').value.trim()
    if (!value) return
    if (!tags.includes(value)) tags.push(value)
    $('#f-tag').value = ''
    drawTags()
  })

  $('#save-contact').addEventListener('click', async () => {
    const body = {
      name: $('#f-name').value.trim(),
      phone: $('#f-phone').value.trim(),
      altPhone: $('#f-alt').value.trim(),
      notes: $('#f-notes').value,
      tags,
      consent: $('#f-consent').checked,
      consentSource: $('#f-consent-source').value.trim(),
    }
    try {
      if (contact) await api(`/api/contacts/${contact.id}`, { method: 'PATCH', body })
      else await api('/api/contacts', { method: 'POST', body })
      closeModal()
      toast(contact ? 'اتحفظت التعديلات.' : 'اتضافت جهة الاتصال.', 'ok')
      await loadContacts()
      await loadLookups()
    } catch (err) {
      $('#f-error').textContent = err.message
    }
  })
}

$('#btn-new-contact').addEventListener('click', () => openContactModal(null))

$('#btn-duplicates').addEventListener('click', async () => {
  try {
    const { groups } = await api('/api/duplicates')
    openModal(
      `
      <div class="modal-head"><h2>الأرقام المكررة</h2><button class="icon-btn" data-close>×</button></div>
      <div class="modal-body">
        ${groups.length ? groups
          .map(
            (g) => `<div class="dup-row">
              <div class="hint">${g.contacts.map((c) => escapeHtml(c.name || c.phone)).join(' · ')}</div>
              <div class="row">${g.contacts.map((c, i) => `<button class="btn btn-quiet" data-merge="${c.id}" data-drop="${g.contacts[1 - i]?.id ?? ''}">احتفظ بـ ${escapeHtml(c.name || c.phone)}</button>`).join('')}</div>
            </div>`,
          )
          .join('') : '<div class="empty">مفيش تكرار.</div>'}
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" data-close>إغلاق</button></div>
    `,
    )
    $('#modal-panel').addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-merge]')
      if (!btn) return
      try {
        await api(`/api/contacts/${btn.dataset.merge}/merge`, { method: 'POST', body: { dropId: Number(btn.dataset.drop) } })
        closeModal()
        toast('اتدمجوا.', 'ok')
        loadContacts()
      } catch (err) {
        toast(err.message, 'err')
      }
    })
  } catch (err) {
    toast(err.message, 'err')
  }
})

async function loadLookups() {
  try {
    const [groups, tags] = await Promise.all([api('/api/groups'), api('/api/tags')])
    state.groups = groups.groups
    state.tags = tags.tags
    $('#c-group').innerHTML = `<option value="">كل المجموعات</option>${state.groups
      .map((g) => `<option value="${g.id}">${escapeHtml(g.name)} (${g.count})</option>`)
      .join('')}`
    $('#c-tag').innerHTML = `<option value="">كل الوسوم</option>${state.tags
      .map((t) => `<option value="${t.id}">${escapeHtml(t.name)}</option>`)
      .join('')}`
  } catch {
    /* ignore */
  }
}

/* ---------------------------------------------------------------- groups */

async function loadGroupsView() {
  try {
    const { groups } = await api('/api/groups')
    state.groups = groups
    renderGroups()
    renderGroupSelects()
    await loadLookups()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderGroups() {
  const el = $('#group-list')
  el.innerHTML = state.groups.length
    ? state.groups
        .map(
          (g) => `<div class="group-item">
            <div class="group-head">
              <div>
                <div class="group-name">${escapeHtml(g.name)}${g.vip ? '<span class="tag">VIP</span>' : ''}</div>
                <div class="group-meta">${g.count} جهة اتصال</div>
              </div>
              <div class="group-actions">
                <button class="btn btn-quiet" data-members="${g.id}">الأعضاء</button>
                <button class="btn btn-quiet" data-tag="${g.id}">وسم الكل</button>
                <button class="btn btn-quiet" data-move="${g.id}">نقل أعضاء</button>
                <button class="btn btn-quiet" data-vip="${g.id}">${g.vip ? 'إلغاء VIP' : 'VIP'}</button>
                <button class="btn btn-quiet" data-rename="${g.id}">تعديل الاسم</button>
                <button class="btn btn-quiet" data-del="${g.id}">حذف</button>
              </div>
            </div>
          </div>`,
        )
        .join('')
    : '<div class="empty">مفيش مجموعات بعد.</div>'
}

function renderGroupSelects() {
  const options = state.groups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)}${g.vip ? ' · VIP' : ''} (${g.count})</option>`).join('')
  $('#group-select').innerHTML = options
  if (state.groupId) $('#group-select').value = state.groupId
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
  const vip = event.target.closest('[data-vip]')
  const del = event.target.closest('[data-del]')
  const rename = event.target.closest('[data-rename]')
  const members = event.target.closest('[data-members]')
  const group = (id) => state.groups.find((g) => g.id === Number(id))

  try {
    if (vip) {
      const g = group(vip.dataset.vip)
      await api(`/api/groups/${g.id}`, { method: 'PATCH', body: { vip: !g.vip } })
      await loadGroupsView()
    }
    if (rename) {
      const g = group(rename.dataset.rename)
      openModal(`
        <div class="modal-head"><h2>اسم المجموعة</h2><button class="icon-btn" data-close>×</button></div>
        <div class="modal-body"><input id="g-name" class="field" value="${escapeHtml(g.name)}" /></div>
        <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="g-save">حفظ</button></div>
      `)
      $('#g-save').addEventListener('click', async () => {
        await api(`/api/groups/${g.id}`, { method: 'PATCH', body: { name: $('#g-name').value.trim() } })
        closeModal()
        loadGroupsView()
      })
    }
    if (del) {
      const g = group(del.dataset.del)
      openModal(`
        <div class="modal-head"><h2>حذف المجموعة</h2><button class="icon-btn" data-close>×</button></div>
        <div class="modal-body"><p>حذف <strong>${escapeHtml(g.name)}</strong>؟ جهات الاتصال نفسها مش هتتحذف.</p></div>
        <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-danger" id="g-del">حذف</button></div>
      `)
      $('#g-del').addEventListener('click', async () => {
        await api(`/api/groups/${g.id}`, { method: 'DELETE' })
        closeModal()
        loadGroupsView()
      })
    }
    if (members) await openMembersModal(group(members.dataset.members))
    const tagBtn = event.target.closest('[data-tag]')
    const moveBtn = event.target.closest('[data-move]')
    if (tagBtn) await openGroupTagModal(group(tagBtn.dataset.tag))
    if (moveBtn) await openGroupMoveModal(group(moveBtn.dataset.move))
  } catch (err) {
    toast(err.message, 'err')
  }
})

async function openMembersModal(group) {
  const data = await api('/api/contacts?limit=500&sort=name')
  const inGroup = new Set((await api(`/api/groups/${group.id}`)).group.contactIds)
  openModal(
    `
    <div class="modal-head"><h2>أعضاء ${escapeHtml(group.name)}</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <input id="m-search" class="field" placeholder="ابحث" />
      <div class="contact-list tall" id="m-list"></div>
    </div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إغلاق</button><button class="btn btn-primary" id="m-save">حفظ الأعضاء</button></div>
  `,
    { wide: true },
  )

  const chosen = new Set(inGroup)
  const draw = () => {
    const q = ($('#m-search').value || '').toLowerCase()
    const rows = data.contacts.filter((c) => !q || (c.name || '').toLowerCase().includes(q) || c.phone.includes(q))
    $('#m-list').innerHTML = rows.length
      ? rows
          .map(
            (c) => `<label class="contact"><input type="checkbox" data-id="${c.id}" ${chosen.has(c.id) ? 'checked' : ''} />
              <span class="name">${escapeHtml(c.name || '—')}</span><span class="num">+${escapeHtml(c.phone)}</span></label>`,
          )
          .join('')
      : '<div class="empty">مفيش نتائج.</div>'
  }
  draw()
  $('#m-search').addEventListener('input', draw)
  $('#m-list').addEventListener('change', (event) => {
    const box = event.target.closest('input[type="checkbox"]')
    if (!box) return
    if (box.checked) chosen.add(Number(box.dataset.id))
    else chosen.delete(Number(box.dataset.id))
  })
  $('#m-save').addEventListener('click', async () => {
    await api(`/api/groups/${group.id}`, { method: 'PATCH', body: { contactIds: [...chosen] } })
    closeModal()
    loadGroupsView()
    toast('اتحفظ الأعضاء.', 'ok')
  })
}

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
  const template = state.templates.find((t) => t.id === Number(chip.dataset.tpl))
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
  const use = event.target.closest('[data-use]')
  const edit = event.target.closest('[data-edit]')
  const del = event.target.closest('[data-deltpl]')
  try {
    if (use) {
      const t = state.templates.find((x) => x.id === Number(use.dataset.use))
      $('#message').value = t.body
      switchView('send')
      renderTokenHint()
    }
    if (edit) {
      const t = state.templates.find((x) => x.id === Number(edit.dataset.edit))
      state.editingTemplate = t.id
      $('#tpl-name').value = t.name
      $('#tpl-body').value = t.body
    }
    if (del) {
      await api(`/api/templates/${del.dataset.deltpl}`, { method: 'DELETE' })
      await loadTemplates()
    }
  } catch (err) {
    toast(err.message, 'err')
  }
})

/* ------------------------------------------------------------------- send */

function targetBody() {
  return {
    type: state.target,
    groupId: state.target === 'group' ? Number(state.groupId) : undefined,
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
  const group = state.groups.find((g) => g.id === Number(state.groupId))
  $('#group-count').textContent = group ? `${group.count} عضو` : ''
  renderPlan()
})

let planTimer = null
function renderPlan() {
  clearTimeout(planTimer)
  planTimer = setTimeout(async () => {
    try {
      const data = await api('/api/preview', { method: 'POST', body: { message: $('#message').value, target: targetBody(), ...sendOptions() } })
      state.preview = data
      $('#plan-summary').textContent = data.total
        ? `${data.total} مستلم · ${data.batchCount} دفعة · ${data.batchSize} في الدفعة`
        : 'مفيش مستلمين مطابقين.'
    } catch {
      /* ignore */
    }
  }, 250)
}

const PLAN_INPUTS = ['#batch-size', '#batch-pause', '#delay-min', '#delay-max']
PLAN_INPUTS.forEach((sel) => {
  $(sel).addEventListener('input', renderPlan)
})

$('#message').addEventListener('input', () => {
  renderTokenHint()
  renderPlan()
})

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

async function loadPicker() {
  try {
    const { contacts } = await api('/api/contacts?limit=500&sort=name')
    state.picker = contacts
    renderPicker()
    renderPlan()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderPicker() {
  const q = ($('#contact-search').value || '').trim().toLowerCase()
  const list = (state.picker || []).filter((c) => !q || (c.name || '').toLowerCase().includes(q) || c.phone.includes(q))
  const el = $('#contact-list')
  if (!list.length) {
    el.innerHTML = '<div class="empty">مفيش جهات اتصال.</div>'
    return
  }
  el.innerHTML = list
    .map(
      (c) => `<label class="contact">
        <input type="checkbox" data-id="${c.id}" ${state.selected.has(c.id) ? 'checked' : ''} ${c.dnc ? 'disabled' : ''} />
        <span class="name">${escapeHtml(c.name || '—')}</span>
        ${c.dnc ? '<span class="pill-tag pill-off">DNC</span>' : ''}
        <span class="num">+${escapeHtml(c.phone)}</span>
      </label>`,
    )
    .join('')
  const blocked = (state.picker || []).filter((c) => c.dnc).length
  $('#dnc-note').textContent = blocked ? `${blocked} جهة اتصال في Do Not Contact ومش هتتبعت لها.` : ''
}

$('#contact-search').addEventListener('input', renderPicker)
$('#contact-list').addEventListener('change', (event) => {
  const box = event.target.closest('input[type="checkbox"]')
  if (!box) return
  if (box.checked) state.selected.add(Number(box.dataset.id))
  else state.selected.delete(Number(box.dataset.id))
  renderPlan()
})
$('#btn-select-none').addEventListener('click', () => {
  state.selected.clear()
  renderPicker()
  renderPlan()
})

let reviewData = null

async function openReview({ dryRun = false } = {}) {
  const message = $('#message').value
  if (!message.trim() && !state.image) return toast('اكتب رسالة الأول.', 'err')
  try {
    reviewData = await api('/api/preview', { method: 'POST', body: { message, target: targetBody(), ...sendOptions() } })
  } catch (err) {
    return toast(err.message, 'err')
  }
  if (!reviewData.total) return toast('مفيش مستلمين مطابقين.', 'err')

  openModal(
    `
    <div class="modal-head"><h2>تأكيد الإرسال</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <p class="summary">${reviewData.total} مستلم · ${reviewData.batchCount} دفعة · ${reviewData.batchSize} في الدفعة${reviewData.missingFields.length ? ` · متغيرات فاضية: ${reviewData.missingFields.join(', ')}` : ''}</p>
      <div class="preview">${escapeHtml(reviewData.sample[0]?.text || '(مفيش نص)')}</div>
      <div class="modal-list">${reviewData.sample
        .map((s) => `<div class="contact"><span class="name">${escapeHtml(s.name)}</span><span class="num">+${escapeHtml(s.number)}</span></div>`)
        .join('')}</div>
      <label class="check"><input type="checkbox" id="confirm-box" /> راجعت المستلمين والنص، وأكد الإرسال.</label>
      <div class="modal-error" id="send-error"></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" data-close>إلغاء</button>
      <button class="btn btn-primary" id="confirm-send" disabled>${dryRun ? 'ابدأ التجربة' : 'إرسال'}</button>
    </div>
  `,
  )

  $('#confirm-box').addEventListener('change', (event) => {
    $('#confirm-send').disabled = !event.target.checked
  })

  $('#confirm-send').addEventListener('click', async () => {
    try {
      await api('/api/send', {
        method: 'POST',
        body: { message, image: state.image, target: targetBody(), ...sendOptions(), dryRun, confirm: !dryRun },
      })
      closeModal()
      $('#progress-card').hidden = false
      toast(dryRun ? 'التجربة بدأت.' : 'الإرسال بدأ.', 'ok')
    } catch (err) {
      $('#send-error').textContent = err.message
    }
  })
}

$('#btn-review').addEventListener('click', () => openReview({ dryRun: false }))
$('#btn-dry').addEventListener('click', () => openReview({ dryRun: true }))

$('#btn-stop').addEventListener('click', async () => {
  try {
    await api('/api/send/stop', { method: 'POST' })
    toast('هيقف بعد الرسالة الحالية.')
  } catch (err) {
    toast(err.message, 'err')
  }
})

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
  $('#progress-title').textContent = run.active ? (run.dryRun ? 'تجربة بدون إرسال' : 'جارٍ الإرسال') : run.dryRun ? 'خلصت التجربة' : 'خلص الإرسال'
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
      .map((r) => `<li><span>${escapeHtml(r.name)}</span><span class="${r.ok ? 'ok' : 'fail'}">${r.ok ? (r.dryRun ? 'تجربة' : 'تم') : escapeHtml(r.error || 'فشل')}</span></li>`)
      .join('')
  }
}

/* ---------------------------------------------------------------- account */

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
  openModal(`
    <div class="modal-head"><h2>خروج من الجهاز</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body"><p>هتفصل الجهاز وتمسح الجلسة. هتحتاج تمسح الـ QR تاني.</p></div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-danger" id="do-logout">خروج</button></div>
  `)
  $('#do-logout').addEventListener('click', async () => {
    try {
      await api('/api/logout', { method: 'POST' })
      closeModal()
      refreshState()
    } catch (err) {
      toast(err.message, 'err')
    }
  })
})

$('#photo').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  const image = await readFile(file)
  openModal(`
    <div class="modal-head"><h2>معاينة صورة البروفايل</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body"><img src="${image}" alt="" style="width:160px;height:160px;border-radius:50%;object-fit:cover;display:block;margin:0 auto;border:1px solid var(--line)" /></div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="do-photo">حفظ الصورة</button></div>
  `)
  $('#do-photo').addEventListener('click', async () => {
    try {
      await api('/api/profile/photo', { method: 'POST', body: { image } })
      closeModal()
      await loadProfile()
      $('#profile-status').textContent = 'اتغيرت الصورة.'
      toast('اتغيرت الصورة.', 'ok')
    } catch (err) {
      closeModal()
      $('#profile-status').textContent = `فشل تغيير الصورة: ${err.message}`
    }
  })
})

$('#btn-remove-photo').addEventListener('click', async () => {
  try {
    await api('/api/profile/photo', { method: 'DELETE' })
    await loadProfile()
    toast('اتشالت الصورة.', 'ok')
  } catch (err) {
    toast(err.message, 'err')
  }
})

function previewProfile(field) {
  const name = $('#profile-name').value
  const about = $('#profile-about').value
  openModal(`
    <div class="modal-head"><h2>معاينة</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <div class="preview">${escapeHtml(field === 'name' ? name || '(فاضي)' : about || '(فاضي)')}</div>
      <p class="hint">${field === 'name' ? 'الاسم بيظهر لجهات اتصالك.' : 'النبذة بتظهر تحت اسمك.'}</p>
    </div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="apply-profile">حفظ</button></div>
  `)
  $('#apply-profile').addEventListener('click', async () => {
    try {
      if (field === 'name') await api('/api/profile/name', { method: 'POST', body: { name } })
      else await api('/api/profile/about', { method: 'POST', body: { about } })
      closeModal()
      $('#profile-status').textContent = field === 'name' ? 'اتغير الاسم.' : 'اتغيرت النبذة.'
      refreshState()
    } catch (err) {
      $('#profile-status').textContent = `فشل: ${err.message}`
    }
  })
}

$('#btn-preview-name').addEventListener('click', () => previewProfile('name'))
$('#btn-preview-about').addEventListener('click', () => previewProfile('about'))

let statusImage = null

$('#status-image').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) {
    statusImage = null
    $('#status-image-name').textContent = ''
    return
  }
  statusImage = await readFile(file)
  $('#status-image-name').textContent = file.name
})

$('#btn-preview-status').addEventListener('click', () => {
  const text = $('#status-body').value
  if (!text.trim() && !statusImage) return toast('اكتب نص أو اختار صورة.', 'err')
  openModal(`
    <div class="modal-head"><h2>معاينة الستوري</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      ${statusImage ? `<img src="${statusImage}" alt="" style="width:100%;border-radius:10px;border:1px solid var(--line)" />` : ''}
      ${text.trim() ? `<div class="preview">${escapeHtml(text)}</div>` : ''}
      <p class="hint">الجمهور مش بيختار لكل ستوري: واتساب بيستخدم إعداد الخصوصية على مستوى الحساب (جهات الاتصال / جهات الاتصال ما عدا… / المخصصين). الأداة بتنشر على الإعداد الموجود في حسابك.</p>
    </div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="do-status">نشر</button></div>
  `)
  $('#do-status').addEventListener('click', async () => {
    $('#do-status').disabled = true
    try {
      await api('/api/status', { method: 'POST', body: { text, image: statusImage } })
      closeModal()
      $('#status-result').textContent = 'تم النشر.'
      $('#status-result').className = 'hint'
      $('#status-body').value = ''
      statusImage = null
      $('#status-image-name').textContent = ''
    } catch (err) {
      $('#status-result').textContent = `فشل النشر: ${err.message}`
      closeModal()
    }
  })
})

/* ------------------------------------------------------------------- SSE */

function connectEvents() {
  const source = new EventSource('/api/events')
  source.onerror = () => clientLog('EVENTSOURCE FAILED /api/events (readyState ' + source.readyState + ')')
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
    if (payload.type === 'contacts' && state.view === 'contacts') loadContacts()
  }
  source.onerror = () => {
    source.close()
    setTimeout(connectEvents, 3000)
  }
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  await refreshState()
  await Promise.all([loadLookups(), loadTemplates(), loadPicker(), loadDashboard()])
  connectEvents()
  renderPlan()
  renderTokenHint()
}

boot()

/* ---------------------------------------------------------------- import */

function downloadCsv(filename, rows) {
  const csv = rows.map((row) => row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n')
  const blob = new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function openImportModal() {
  openModal(
    `
    <div class="modal-head"><h2>استيراد من إكسل</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <div id="imp-step1">
        <label class="drop" id="imp-drop">
          <input type="file" id="imp-file" accept=".xlsx,.csv" hidden />
          <span id="imp-label">اختار ملف .xlsx أو .csv أو اسحبه هنا</span>
        </label>
      </div>
      <div id="imp-step2" hidden>
        <div class="grid-3">
          <label>عمود الأسماء<select id="imp-name-col" class="field"></select></label>
          <label>عمود الأرقام<select id="imp-phone-col" class="field"></select></label>
          <label>حطهم في مجموعة<input id="imp-group" class="field" placeholder="اختياري" /></label>
        </div>
        <div class="row">
          <label class="check"><input type="checkbox" id="imp-vip" /> مجموعة VIP</label>
          <label class="check"><input type="checkbox" id="imp-update" /> حدّث بيانات الموجودين</label>
        </div>
        <div class="table-wrap"><table class="table" id="imp-table"></table></div>
        <p class="hint" id="imp-info"></p>
      </div>
      <div id="imp-step3" hidden>
        <div class="stats" id="imp-report"></div>
        <div class="table-wrap" id="imp-skipped-wrap" hidden><table class="table" id="imp-skipped"></table></div>
      </div>
      <div class="modal-error" id="imp-error"></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" data-close>إغلاق</button>
      <button class="btn btn-quiet" id="imp-download" hidden>تحميل التقرير</button>
      <button class="btn btn-primary" id="imp-run" hidden>استيراد</button>
    </div>
  `,
    { wide: true },
  )

  let file = null
  let filename = ''
  let preview = null
  let report = null

  const readAndPreview = async (chosen) => {
    file = await readFile(chosen)
    filename = chosen.name
    $('#imp-label').textContent = filename
    try {
      preview = await api('/api/import/preview', { method: 'POST', body: { file, filename } })
    } catch (err) {
      $('#imp-error').textContent = err.message
      return
    }
    const options = preview.columns
      .map((c) => `<option value="${c.letter}">${c.letter} — ${escapeHtml(c.header || '')}${c.sample.length ? ` (${escapeHtml(c.sample[0])})` : ''}</option>`)
      .join('')
    $('#imp-name-col').innerHTML = options
    $('#imp-phone-col').innerHTML = options
    if (preview.guess.nameColumn) $('#imp-name-col').value = preview.guess.nameColumn
    if (preview.guess.phoneColumn) $('#imp-phone-col').value = preview.guess.phoneColumn
    const letters = preview.columns.map((c) => c.letter)
    $('#imp-table').innerHTML = `<thead><tr>${letters.map((l) => `<th>${l}</th>`).join('')}</tr></thead><tbody>${preview.sample
      .map((row) => `<tr>${letters.map((l) => `<td>${escapeHtml(row[l] || '')}</td>`).join('')}</tr>`)
      .join('')}</tbody>`
    $('#imp-info').textContent = `${preview.rowCount} صف · ${preview.sheet || ''}`
    $('#imp-step2').hidden = false
    $('#imp-run').hidden = false
  }

  $('#imp-file').addEventListener('change', (event) => {
    const chosen = event.target.files?.[0]
    if (chosen) readAndPreview(chosen)
  })
  const drop = $('#imp-drop')
  drop.addEventListener('dragover', (event) => event.preventDefault())
  drop.addEventListener('drop', (event) => {
    event.preventDefault()
    const chosen = event.dataTransfer?.files?.[0]
    if (chosen) readAndPreview(chosen)
  })

  $('#imp-run').addEventListener('click', async () => {
    if (!file) return
    $('#imp-error').textContent = ''
    $('#imp-run').disabled = true
    try {
      report = await api('/api/import', {
        method: 'POST',
        body: {
          file,
          filename,
          nameColumn: $('#imp-name-col').value,
          phoneColumn: $('#imp-phone-col').value,
          groupName: $('#imp-group').value,
          vip: $('#imp-vip').checked,
          updateExisting: $('#imp-update').checked,
        },
      })
      $('#imp-step1').hidden = true
      $('#imp-step2').hidden = true
      $('#imp-step3').hidden = false
      $('#imp-run').hidden = true
      $('#imp-download').hidden = false
      $('#imp-report').innerHTML = [
        ['إجمالي الصفوف', report.total],
        ['أرقام صحيحة', report.added + report.duplicates + report.updated],
        ['جديدة', report.added],
        ['مكررة', report.duplicates],
        ['غير صالحة', report.invalid],
      ]
        .map(([label, value]) => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${value}</div></div>`)
        .join('')
      if (report.skippedCount) {
        $('#imp-skipped-wrap').hidden = false
        $('#imp-skipped').innerHTML = `<thead><tr><th>القيمة</th><th>السبب</th></tr></thead><tbody>${report.skipped
          .map((s) => `<tr><td>${escapeHtml(s.value)}</td><td class="muted-cell">${escapeHtml(s.reason)}</td></tr>`)
          .join('')}</tbody>`
      }
      await Promise.all([loadContacts(), loadLookups(), loadPicker()])
    } catch (err) {
      $('#imp-error').textContent = err.message
      $('#imp-run').disabled = false
    }
  })

  $('#imp-download').addEventListener('click', () => {
    if (!report) return
    downloadCsv(`import-report-${Date.now()}.csv`, [
      ['إجمالي الصفوف', 'أرقام صحيحة', 'جديدة', 'مكررة', 'غير صالحة', 'تم تحديثها'],
      [report.total, report.added + report.duplicates + report.updated, report.added, report.duplicates, report.invalid, report.updated],
      [],
      ['قيمة مرفوضة', 'السبب'],
      ...report.skipped.map((s) => [s.value, s.reason]),
    ])
  })
}

$('#btn-import-open').addEventListener('click', openImportModal)

/* ------------------------------------------------------- group bulk ops */

async function openGroupTagModal(group) {
  openModal(`
    <div class="modal-head"><h2>وسم كل أعضاء ${escapeHtml(group.name)}</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body"><input id="gt-tag" class="field" placeholder="اسم الوسم" /></div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="gt-save">إضافة الوسم</button></div>
  `)
  $('#gt-save').addEventListener('click', async () => {
    try {
      const { tagged } = await api(`/api/groups/${group.id}/tag`, { method: 'POST', body: { tag: $('#gt-tag').value } })
      closeModal()
      toast(`اتضاف الوسم لـ ${tagged} جهة اتصال.`, 'ok')
      loadContacts()
    } catch (err) {
      toast(err.message, 'err')
    }
  })
}

async function openGroupMoveModal(group) {
  const data = await api(`/api/groups/${group.id}`)
  const others = state.groups.filter((g) => g.id !== group.id)
  if (!others.length) return toast('محتاج مجموعة تانية تنقل لها.', 'err')
  const members = await api('/api/contacts?limit=500&group=' + group.id)
  openModal(
    `
    <div class="modal-head"><h2>نقل أعضاء من ${escapeHtml(group.name)}</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <label>المجموعة الهدف<select id="gm-target" class="field">${others.map((g) => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('')}</select></label>
      <div class="contact-list tall" id="gm-list">${members.contacts
        .map(
          (c) => `<label class="contact"><input type="checkbox" data-id="${c.id}" /><span class="name">${escapeHtml(c.name || '—')}</span><span class="num">+${escapeHtml(c.phone)}</span></label>`,
        )
        .join('')}</div>
    </div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="gm-go">نقل</button></div>
  `,
    { wide: true },
  )
  const chosen = new Set()
  $('#gm-list').addEventListener('change', (event) => {
    const box = event.target.closest('input[type="checkbox"]')
    if (!box) return
    if (box.checked) chosen.add(Number(box.dataset.id))
    else chosen.delete(Number(box.dataset.id))
  })
  $('#gm-go').addEventListener('click', async () => {
    try {
      await api(`/api/groups/${group.id}/move`, { method: 'POST', body: { toGroupId: Number($('#gm-target').value), contactIds: [...chosen] } })
      closeModal()
      toast('اتنقلوا.', 'ok')
      loadGroupsView()
    } catch (err) {
      toast(err.message, 'err')
    }
  })
  void data
}

/* -------------------------------------------------------------- campaigns */

const CAMPAIGN_STATUS = {
  draft: ['مسودة', ''],
  scheduled: ['مجدولة', 'pill-warn'],
  running: ['شغالة', 'pill-ok'],
  paused: ['متوقفة', 'pill-warn'],
  completed: ['مكتملة', 'pill-ok'],
  cancelled: ['ملغاة', 'pill-off'],
}

function fillCampaignFilter(campaigns) {
  const select = $('#log-campaign')
  if (!select) return
  const current = select.value
  select.innerHTML = `<option value="">كل الحملات</option>${campaigns
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join('')}`
  if (current) select.value = current
}

async function loadCampaigns() {
  try {
    const { campaigns } = await api('/api/campaigns')
    state.campaigns = campaigns
    renderCampaigns()
    fillCampaignFilter(campaigns)
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderCampaigns() {
  const el = $('#campaign-list')
  if (!state.campaigns?.length) {
    el.innerHTML = '<div class="empty">مفيش حملات بعد. اكتب رسالة من شاشة الإرسال واحفظها كحملة.</div>'
    return
  }
  el.innerHTML = state.campaigns
    .map((c) => {
      const [label, cls] = CAMPAIGN_STATUS[c.status] || [c.status, '']
      const pct = c.total ? Math.round((c.sent / c.total) * 100) : 0
      return `<div class="group-item">
        <div class="group-head">
          <div>
            <div class="group-name">${escapeHtml(c.name)} <span class="pill-tag ${cls}">${label}</span></div>
            <div class="group-meta">${c.total} مستلم · ${c.sent} تم · ${c.failed} فشل${c.scheduled_at ? ` · مجدولة ${fmtTime(c.scheduled_at)}` : ''} · ${fmtDate(c.created_at)}</div>
            <div class="progress" style="margin-top:8px;max-width:320px"><div class="progress-fill" style="width:${pct}%"></div></div>
          </div>
          <div class="group-actions">
            ${['draft', 'scheduled', 'paused'].includes(c.status) ? `<button class="btn btn-quiet" data-cstart="${c.id}">تشغيل</button>` : ''}
            ${c.status === 'running' ? `<button class="btn btn-quiet" data-cpause="${c.id}">إيقاف مؤقت</button>` : ''}
            ${['running', 'paused', 'scheduled'].includes(c.status) ? `<button class="btn btn-quiet" data-cstop="${c.id}">إيقاف نهائي</button>` : ''}
            ${c.failed ? `<button class="btn btn-quiet" data-cretry="${c.id}">إعادة الفاشل</button>` : ''}
            <button class="btn btn-quiet" data-copen="${c.id}">التفاصيل</button>
            <button class="btn btn-quiet" data-cdel="${c.id}">حذف</button>
          </div>
        </div>
      </div>`
    })
    .join('')
}

$('#campaign-list').addEventListener('click', async (event) => {
  const start = event.target.closest('[data-cstart]')
  const pause = event.target.closest('[data-cpause]')
  const stop = event.target.closest('[data-cstop]')
  const retry = event.target.closest('[data-cretry]')
  const open = event.target.closest('[data-copen]')
  const del = event.target.closest('[data-cdel]')
  try {
    if (start) {
      toast('بتبدأ…')
      await api(`/api/campaigns/${start.dataset.cstart}/start`, { method: 'POST', body: {} }).catch((err) => toast(err.message, 'err'))
      await loadCampaigns()
    }
    if (pause) {
      await api(`/api/campaigns/${pause.dataset.cpause}/pause`, { method: 'POST' })
      await loadCampaigns()
    }
    if (stop) {
      await api(`/api/campaigns/${stop.dataset.cstop}/stop`, { method: 'POST' })
      await loadCampaigns()
    }
    if (retry) {
      const r = await api(`/api/campaigns/${retry.dataset.cretry}/retry`, { method: 'POST' })
      toast(`اتجدول ${r.requeued} للمحاولة تاني.`, 'ok')
      await loadCampaigns()
    }
    if (open) await openCampaign(Number(open.dataset.copen))
    if (del) {
      if (!confirm('حذف الحملة وسجلها؟')) return
      await api(`/api/campaigns/${del.dataset.cdel}`, { method: 'DELETE' })
      await loadCampaigns()
    }
  } catch (err) {
    toast(err.message, 'err')
  }
})

async function openCampaign(id) {
  const { campaign, recipients } = await api(`/api/campaigns/${id}`)
  const [label] = CAMPAIGN_STATUS[campaign.status] || [campaign.status]
  openModal(
    `
    <div class="modal-head"><h2>${escapeHtml(campaign.name)} · ${label}</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <p class="summary">${campaign.counts.total} مستلم · ${campaign.counts.sent || 0} تم · ${campaign.counts.failed || 0} فشل · ${campaign.counts.pending || 0} متبقي</p>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>الاسم</th><th>الرقم</th><th>الحالة</th><th>المحاولات</th><th>السبب</th><th>الوقت</th></tr></thead>
        <tbody>${recipients
          .map(
            (r) => `<tr><td>${escapeHtml(r.name || '—')}</td><td class="num">+${escapeHtml(r.phone)}</td>
            <td><span class="pill-tag ${(LOG_STATUS[r.status] || ['', ''])[1]}">${escapeHtml(logStatusLabel(r.status))}</span></td>
            <td class="muted-cell">${r.attempts}</td><td class="muted-cell" title="${escapeHtml(r.error || '')}">${escapeHtml(r.error || '—')}</td>
            <td class="muted-cell">${r.sent_at ? fmtTime(r.sent_at) : '—'}</td></tr>`,
          )
          .join('')}</tbody>
      </table></div>
    </div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إغلاق</button></div>
  `,
    { wide: true },
  )
}

$('#btn-save-campaign').addEventListener('click', () => {
  const message = $('#message').value
  if (!message.trim()) return toast('اكتب رسالة الأول.', 'err')
  const total = state.preview?.total || 0
  openModal(`
    <div class="modal-head"><h2>حفظ كحملة</h2><button class="icon-btn" data-close>×</button></div>
    <div class="modal-body">
      <div class="form-grid">
        <label>اسم الحملة<input id="cmp-name" class="field" placeholder="مثال: عرض ديسمبر" /></label>
        <label>جدولة (اختياري)<input id="cmp-when" class="field" type="datetime-local" /></label>
      </div>
      <p class="summary">${total} مستلم · ${Math.ceil(total / (Number($('#batch-size').value) || 5))} دفعة</p>
      <p class="hint">لو سبت التاريخ فاضي بتتحفظ كمسودة وتشغلها بنفسك من شاشة الحملات.</p>
    </div>
    <div class="modal-foot"><button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="cmp-save">حفظ</button></div>
  `)
  $('#cmp-save').addEventListener('click', async () => {
    const when = $('#cmp-when').value
    try {
      const { campaign } = await api('/api/campaigns', {
        method: 'POST',
        body: {
          name: $('#cmp-name').value,
          message,
          target: targetBody(),
          ...sendOptions(),
          scheduledAt: when ? new Date(when).toISOString() : null,
          saveDraft: true,
        },
      })
      closeModal()
      toast(when ? 'اتجدولت الحملة.' : 'اتحفظت كمسودة.', 'ok')
      state.campaigns = null
      switchView('campaigns')
      await loadCampaigns()
      void campaign
    } catch (err) {
      toast(err.message, 'err')
    }
  })
})

/* --------------------------------------------------------------- send log */

// 'delivered' is here only because the platform may report it; the app never writes it itself.
const LOG_STATUS = {
  pending: ['في الانتظار', ''],
  processing: ['جاري الإرسال', 'pill-warn'],
  sent: ['اتبعتت', 'pill-ok'],
  delivered: ['اتسلمت', 'pill-ok'],
  failed: ['فشلت', 'pill-off'],
  skipped: ['متخطاة', ''],
  cancelled: ['اتلغت', 'pill-off'],
}

const logStatusLabel = (status) => (LOG_STATUS[status] || [status, ''])[0]

async function loadLog() {
  if ($('#log-campaign') && $('#log-campaign').options.length <= 1) {
    try {
      const { campaigns } = await api('/api/campaigns')
      fillCampaignFilter(campaigns)
    } catch {
      /* the filter stays on "كل الحملات" if this fails */
    }
  }
  const params = new URLSearchParams({
    q: $('#log-search').value.trim(),
    status: $('#log-status').value,
    page: state.logPage || 1,
    limit: 50,
  })
  if ($('#log-campaign').value) params.set('campaign', $('#log-campaign').value)
  if ($('#log-from').value) params.set('from', `${$('#log-from').value}T00:00:00`)
  if ($('#log-to').value) params.set('to', `${$('#log-to').value}T23:59:59`)

  try {
    const data = await api(`/api/log?${params}`)
    state.log = data
    renderLog()
    const from = data.total ? (data.page - 1) * data.limit + 1 : 0
    const to = Math.min(data.page * data.limit, data.total)
    $('#log-info').textContent = `${from}–${to} من ${data.total}`
    $('#log-prev').disabled = data.page <= 1
    $('#log-next').disabled = to >= data.total
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderLog() {
  const rows = state.log?.rows || []
  const table = $('#log-table')
  if (!rows.length) {
    table.innerHTML = '<tbody><tr><td class="empty">مفيش عمليات مطابقة.</td></tr></tbody>'
    return
  }
  table.innerHTML = `
    <thead><tr><th>المستلم</th><th>الرقم</th><th>الحملة</th><th>الحالة</th><th>المحاولات</th><th>السبب</th><th>آخر تحديث</th><th>معرف العملية</th></tr></thead>
    <tbody>${rows
      .map((r) => {
        const [label, cls] = LOG_STATUS[r.status] || [r.status, '']
        return `<tr>
          <td>${escapeHtml(r.name || '—')}</td>
          <td class="num">+${escapeHtml(r.phone)}</td>
          <td class="muted-cell">${escapeHtml(r.campaign_name || '—')}</td>
          <td><span class="pill-tag ${cls}">${label}</span></td>
          <td class="muted-cell">${r.attempts}</td>
          <td class="muted-cell">${escapeHtml(r.error || '—')}</td>
          <td class="muted-cell">${fmtTime(r.updated_at)}</td>
          <td class="muted-cell" style="direction:ltr;font-size:11px" title="${escapeHtml(r.op_id)}">${escapeHtml(String(r.op_id || '').slice(-8))}</td>
        </tr>`
      })
      .join('')}</tbody>`
}

$('#log-search').addEventListener('input', () => {
  state.logPage = 1
  clearTimeout(window.__logTimer)
  window.__logTimer = setTimeout(loadLog, 250)
})
;['#log-status', '#log-campaign', '#log-from', '#log-to'].forEach((sel) => {
  $(sel).addEventListener('change', () => {
    state.logPage = 1
    loadLog()
  })
})
$('#log-prev').addEventListener('click', () => {
  if ((state.logPage || 1) > 1) {
    state.logPage = (state.logPage || 1) - 1
    loadLog()
  }
})
$('#log-next').addEventListener('click', () => {
  state.logPage = (state.logPage || 1) + 1
  loadLog()
})

function logExportUrl(format) {
  const params = new URLSearchParams({ format, q: $('#log-search').value.trim(), status: $('#log-status').value })
  if ($('#log-campaign').value) params.set('campaign', $('#log-campaign').value)
  if ($('#log-from').value) params.set('from', `${$('#log-from').value}T00:00:00`)
  if ($('#log-to').value) params.set('to', `${$('#log-to').value}T23:59:59`)
  return `/api/log/export?${params}`
}

$('#btn-export-csv').addEventListener('click', () => {
  window.location.href = logExportUrl('csv')
})
$('#btn-export-xlsx').addEventListener('click', () => {
  window.location.href = logExportUrl('xlsx')
})

/* ---------------------------------------------------------------- backup */

$('#btn-backup').addEventListener('click', () => {
  $('#backup-status').textContent = 'بيتنزل…'
  window.location.href = '/api/backup'
  setTimeout(() => {
    $('#backup-status').textContent = 'اتنزلت.'
  }, 1500)
})

$('#restore-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  if (!confirm('الاستعادة هتستبدل قاعدة البيانات الحالية بعد إعادة التشغيل. متأكد؟')) {
    event.target.value = ''
    return
  }
  try {
    const dataUrl = await readFile(file)
    const result = await api('/api/restore', { method: 'POST', body: { file: dataUrl } })
    $('#backup-status').textContent = result.message
  } catch (err) {
    $('#backup-status').textContent = `فشل: ${err.message}`
  }
})
