/* WA Control 1.0.8 — one panel for one WhatsApp number at a time. */
const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]

const state = {
  view: 'dashboard',
  status: {},
  settings: {},
  accounts: [],
  active: null,
  contacts: [],
  picker: [],
  selected: new Set(),
  target: 'selected',
  groupId: '',
  image: null,
  groups: [],
  tags: [],
  templates: [],
  campaigns: [],
  preview: null,
  readiness: null,
  run: null,
  page: 1,
  limit: 25,
  total: 0,
  logPage: 1,
  editingTemplate: null,
  editingContact: null,
  selContacts: new Set(),
  chats: [],
  chatTotal: 0,
  chatPage: 0,
  chatQuery: '',
  threadPhone: null,
  threadName: '',
  threadMessages: [],
  threadFirstAt: null,
  threadTotal: 0,
  threadSending: false,
  threadQuery: '',
  threadPinned: false,
  replyTo: null,
  searchQuery: '',
  searchFilter: '',
  searchGroup: '',
  searchResults: [],
  searchTotal: 0,
  searchPage: 1,
  auto: null,
  statusImage: null,
  isMobile: false,
}

const CLIENT_LOG_KEY = 'wa-client-log'

/* ------------------------------------------------------------------ utils */

function clientLog(line) {
  try {
    const previous = JSON.parse(localStorage.getItem(CLIENT_LOG_KEY) || '[]')
    previous.push(`${new Date().toISOString()} ${line}`)
    localStorage.setItem(CLIENT_LOG_KEY, JSON.stringify(previous.slice(-120)))
  } catch {
    /* storage full or disabled */
  }
}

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

async function api(path, { method = 'GET', body, timeoutMs = 25000, retried = false } = {}) {
  let res
  // A request that never answers leaves the screen waiting with no way to tell that it is stuck, so
  // every call gets a deadline and a message that says so.
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null
  try {
    res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl ? ctrl.signal : undefined,
    })
  } catch (err) {
    const detail = `${method} ${path} -> ${(err && err.name) || 'Error'}: ${(err && err.message) || err}`
    clientLog(`FETCH FAILED ${detail}`)
    reportToServer({ event: 'fetch-failed', method, path, error: detail })
    // A read that failed on the way to the server is tried once more before it reaches the screen:
    // the phone's web view drops a request now and then when the app is woken, and a retry is the
    // difference between a working screen and an error he has to dismiss.
    if (!retried && method === 'GET' && !(err && err.name === 'AbortError')) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      return api(path, { method, body, timeoutMs, retried: true })
    }
    if (err && err.name === 'AbortError') toast('السيرفر مردّش في الوقت. جرّب تاني.', 'err')
    else toast('مفيش اتصال بالسيرفر. جرّب تاني.', 'err')
    throw err
  }
  if (timer) clearTimeout(timer)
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
  if (!res.ok) {
    const err = new Error(data.error || `فشل الطلب (${res.status})`)
    err.code = data.code
    err.blocking = data.blocking
    throw err
  }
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

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])

const pad2 = (n) => String(n).padStart(2, '0')
const fmtDate = (iso) => {
  if (!iso) return '—'
  const d = new Date(iso)
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`
}
const fmtTime = (iso) => {
  if (!iso) return '—'
  const d = new Date(iso)
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} · ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}
/** Arabic counts read wrong without this: 1 رقم، 2 رقمان، 3-10 أرقام، 11+ رقم. */
function count(n, one, two, few, many = one) {
  const value = Number(n) || 0
  if (value === 1) return `${one} ${/[ةه]$/.test(one) ? 'واحدة' : 'واحد'}`
  if (value === 2) return `${two}`
  if (value >= 3 && value <= 10) return `${num(value)} ${few}`
  return `${num(value)} ${many}`
}
const num = (value) => Number(value || 0).toLocaleString('en-US')

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('مش قادر أقرا الملف.'))
    reader.readAsDataURL(file)
  })
}

/* ------------------------------------------------------------------ sheet */

let sheetReturnFocus = null

function openSheet(html) {
  const panel = $('#sheet-panel')
  const sheet = $('#sheet')
  sheetReturnFocus = document.activeElement
  panel.innerHTML = `<div class="sheet-grab"></div>${html}`
  sheet.hidden = false
  // The sheet covers the screen, so it is a dialog for anyone not looking at it: the reader is told
  // what it is and where they are, and the focus moves into it instead of staying on the page behind.
  sheet.setAttribute('role', 'dialog')
  sheet.setAttribute('aria-modal', 'true')
  const heading = panel.querySelector('.sheet-head h2')
  if (heading) {
    if (!heading.id) heading.id = 'sheet-title'
    sheet.setAttribute('aria-labelledby', heading.id)
  }
  panel.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', closeSheet))
  // Cancel comes before confirm: the focus must not land on the button that deletes something.
  const target =
    panel.querySelector('input:not([type=hidden]):not([disabled]), textarea:not([disabled]), select:not([disabled])') ||
    panel.querySelector('.sheet-foot .btn[data-close]') ||
    panel.querySelector('.sheet-foot .btn:not([data-close])') ||
    panel.querySelector('[data-close]')
  if (target) setTimeout(() => { try { target.focus({ preventScroll: true }) } catch { target.focus() } }, 50)
}

function closeSheet() {
  const sheet = $('#sheet')
  sheet.hidden = true
  sheet.removeAttribute('role')
  sheet.removeAttribute('aria-modal')
  sheet.removeAttribute('aria-labelledby')
  $('#sheet-panel').innerHTML = ''
  // Whatever was tapped to open the sheet gets the focus back, so the next key press is not lost.
  const back = sheetReturnFocus
  sheetReturnFocus = null
  if (back && typeof back.focus === 'function') {
    try {
      back.focus({ preventScroll: true })
    } catch {
      /* the element may be gone */
    }
  }
}

$('#sheet').addEventListener('click', (event) => {
  if (event.target.id === 'sheet') closeSheet()
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('#sheet').hidden) closeSheet()
})

function sheetShell({ title, body, foot = '' }) {
  return `<div class="sheet-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close>×</button></div>
    <div class="sheet-body">${body}</div>${foot ? `<div class="sheet-foot">${foot}</div>` : ''}`
}

function confirmSheet({ title, text, confirmLabel = 'تأكيد', danger = false, onConfirm }) {
  openSheet(
    sheetShell({
      title,
      body: `<p class="hint">${esc(text)}</p>`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="confirm-yes">${esc(confirmLabel)}</button>`,
    }),
  )
  const yes = $('#confirm-yes')
  let busy = false
  yes.addEventListener('click', async () => {
    // Two taps before the first answer comes back would run the action twice; the button locks
    // itself until the action finishes.
    if (busy) return
    busy = true
    yes.disabled = true
    try {
      await onConfirm()
      closeSheet()
    } catch (err) {
      toast(err.message, 'err')
    } finally {
      busy = false
      yes.disabled = false
    }
  })
}

/* A load that failed leaves the screen with a sentence and a button, not an empty page that looks
   like there is nothing to show. */
function loadFailed(selector, message, retry) {
  const el = $(selector)
  if (!el) return
  el.innerHTML = `<div class="empty"><div class="empty-title">مش عارف أحمل</div><div class="empty-hint">${esc(message)}</div><button class="btn btn-ghost" type="button" data-act="retry-load">جرّب تاني</button></div>`
  const btn = el.querySelector('[data-act="retry-load"]')
  if (btn)
    btn.addEventListener('click', () => {
      el.innerHTML = '<div class="empty">بيحمّل…</div>'
      retry()
    })
}

/* ------------------------------------------------------------- navigation */

const STAT_TARGETS = ['contacts', 'contacts', 'log:sent', 'log:failed']

const TITLES = {
  dashboard: 'لوحة التحكم',
  chats: 'المحادثات',
  search: 'البحث في الرسائل',
  auto: 'الرد التلقائي',
  report: 'التقرير الأسبوعي',
  thread: 'محادثة',
  contacts: 'جهات الاتصال',
  groups: 'المجموعات',
  templates: 'القوالب',
  campaigns: 'الحملات',
  send: 'الإرسال',
  log: 'السجل',
  account: 'الحساب',
  settings: 'الإعدادات',
  more: 'المزيد',
  none: 'Wa.Control',
}

function switchView(view) {
  if (!state.active && view !== 'none') view = 'none'
  state.view = view
  $$('.nav-item').forEach((item) => item.classList.toggle('is-active', item.dataset.view === view))
  $$('.tab').forEach((item) => item.classList.toggle('is-active', item.dataset.view === view))
  $$('.view').forEach((section) => section.classList.toggle('is-active', section.dataset.view === view))
  $('#mobile-title').textContent = TITLES[view] || 'WA Control'
  $('#scroll').scrollTop = 0
  renderView(view)
}

function renderView(view) {
  if (view === 'none') return renderNoAccount()
  if (view === 'dashboard') return loadDashboard()
  if (view === 'chats') return loadChats()
  if (view === 'search') return openSearchView()
  if (view === 'auto') return loadAutoView()
  if (view === 'report') return loadReportView()
  if (view === 'thread') return renderThread()
  if (view === 'contacts') return loadContacts()
  if (view === 'groups') return loadGroupsView()
  if (view === 'templates') return renderTemplates()
  if (view === 'campaigns') return loadCampaigns()
  if (view === 'send') return loadSendView()
  if (view === 'log') return loadLog()
  if (view === 'account') return loadAccountView()
  // الإعدادات pointed at a section that did not exist, so the row opened a blank screen.
  if (view === 'settings') return loadSettingsView()
  if (view === 'more') return renderMore()
}

/* ----------------------------------------------------------------- status */

const STATUS_TEXT = {
  idle: ['غير متصل', ''],
  connecting: ['جارٍ الاتصال', 'is-warn'],
  qr: ['محتاج مسح الكود', 'is-warn'],
  open: ['متصل', 'is-open'],
  closed: ['انقطع الاتصال', 'is-off'],
  'logged-out': ['خارج الجهاز', 'is-off'],
}

/** The open number, with a way to switch, on the screens he starts from. */
function renderAccountLine() {
  const a = (state.accounts || []).find((x) => x.id === state.active)
  const html = a
    ? `<button class="account-line" data-act="accounts">
        <span class="avatar-sm">${esc((a.label || a.number || '؟').trim().charAt(0))}</span>
        <span class="account-line-body">
          <span class="item-title">${esc(a.label)}</span>
          <span class="item-sub">${a.number ? `+${esc(a.number)}` : 'الرقم لسه مش معروف'}</span>
        </span>
        <span class="account-line-action">تبديل</span>
      </button>`
    : ''
  for (const sel of ['#contacts-account', '#dash-account']) {
    const el = $(sel)
    if (el) el.innerHTML = html
  }
}

function renderStatus() {
  const s = state.status || {}
  const [label, cls] = STATUS_TEXT[s.status] || STATUS_TEXT.idle
  $('#status-text').textContent = label
  $('#status-chip .dot').className = `dot ${cls}`
  $('#mobile-dot').className = `dot ${cls}`
  const active = (state.accounts || []).find((a) => a.id === state.active)
  const name = active ? active.label : 'مفيش حساب'
  const number = active?.number ? `+${active.number}` : s.me?.number ? `+${s.me.number}` : active ? 'الرقم لسه مش معروف' : 'افتح رقم للبدء'
  $('#account-name').textContent = name
  $('#account-number').textContent = number
  $('#account-initial').textContent = (active?.label || name || active?.number || '؟').trim().charAt(0)
  $('#mobile-account-label').textContent = active?.number ? `+${active.number}` : name

  if ($('#qr')) {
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
}

async function refreshState() {
  try {
    const data = await api('/api/state')
    state.status = data
    state.settings = data.settings || {}
    state.accounts = data.accounts || []
    state.active = data.active || null
    renderStatus()
    renderAccountLine()
    applySettings()
    if (state.view === 'none' && state.active) switchView('dashboard')
    if (state.view !== 'none' && !state.active) switchView('none')
  } catch {
    /* the toast already said it */
  }
}

function applySettings() {
  const s = state.settings || {}
  const set = (sel, value) => {
    const el = $(sel)
    if (el && !el.value) el.value = value
  }
  set('#batch-size', s.batchSize ?? 5)
  set('#batch-pause', s.batchPauseSec ?? 60)
  set('#delay-min', s.delayMin ?? 8)
  set('#delay-max', s.delayMax ?? 20)
}

/* ---------------------------------------------------------------- accounts */

async function renderNoAccount() {
  const list = state.accounts || []
  $('#none-accounts').innerHTML = list.length
    ? `<div class="card-head"><h2>أرقام محفوظة</h2><span class="hint">${list.length}</span></div>
       <div class="list">${list
         .map(
           (a) => `<div class="item">
             <div class="item-body">
               <div class="item-title">${esc(a.label)}</div>
               <div class="item-sub">${a.number ? `+${esc(a.number)}` : a.session ? 'جلسة محفوظة' : 'مش مربوط'}</div>
             </div>
             <div class="item-end"><button class="btn btn-primary btn-sm" data-act="open-account" data-id="${a.id}">فتح</button></div>
           </div>`,
         )
         .join('')}</div>`
    : '<div class="empty">مفيش أرقام محفوظة بعد.</div>'
}

function openAccountsSheet() {
  const list = state.accounts || []
  const rows = list
    .map(
      (a) => `<div class="item">
        <div class="item-body">
          <div class="item-title">${esc(a.label)} ${a.id === state.active ? '<span class="pill pill-ok">مفتوح</span>' : ''}</div>
          <div class="item-sub">${a.number ? `+${esc(a.number)}` : a.session ? 'جلسة محفوظة' : 'مش مربوط'}</div>
        </div>
        <div class="item-actions">
          ${a.id === state.active ? '' : `<button data-act="open-account" data-id="${a.id}">فتح</button>`}
          <button data-act="rename-account" data-id="${a.id}">اسم</button>
          <button class="danger" data-act="delete-account" data-id="${a.id}">حذف</button>
        </div>
      </div>`,
    )
    .join('')
  openSheet(
    sheetShell({
      title: 'الحسابات',
      body: `<div class="list">${rows || '<div class="empty">مفيش أرقام محفوظة.</div>'}</div>
        <p class="hint">كل رقم له بياناته لوحده. لما تقفل الحساب الأداة بترجع فاضية.</p>`,
      foot: `<button class="btn btn-ghost" data-act="close-account">قفل الحساب</button><button class="btn btn-primary" data-act="new-account">إضافة رقم</button>`,
    }),
  )
}

function newAccountSheet() {
  openSheet(
    sheetShell({
      title: 'رقم جديد',
      body: `<label>اسم الحساب<input id="new-acc-label" class="field" placeholder="مثال: رقم المتجر" /></label>
        <p class="hint">بعد الإضافة هتفتح الحساب وتمسح كود الـ QR من واتساب على الموبايل.</p>`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="new-acc-save">إضافة وفتح</button>`,
    }),
  )
  $('#new-acc-save').addEventListener('click', async () => {
    try {
      const label = $('#new-acc-label').value.trim()
      const { account } = await api('/api/accounts', { method: 'POST', body: { label } })
      await openAccount(account.id)
    } catch (err) {
      toast(err.message, 'err')
    }
  })
}

async function openAccount(id) {
  closeSheet()
  try {
    await api(`/api/accounts/${id}/open`, { method: 'POST' })
    state.selected.clear()
    // The contacts selection is a separate set from the send picker's, and it was left armed
    // across a switch: a delete on the new account would have hit the old account's ids.
    state.selContacts.clear()
    state.editingTemplate = null
    // A half-written reply in one account's boxes must not be saved to the next account.
    autoDrafts.clear()
    // Everything that belongs to the account has to be re-read on a switch: the saved replies and
    // groups of the previous number used to stay on screen and in the "/" picker.
    state.templates = []
    state.groups = []
    state.tags = []
    state.chats = []
    state.contacts = []
    await refreshState()
    await Promise.all([loadLookups(), loadTemplates()])
    refreshChatBadge()
    switchView('dashboard')
    toast('الحساب اتفتح.')
  } catch (err) {
    toast(err.message, 'err')
  }
}

/* --------------------------------------------------------------- dashboard */

/** Which dashboard parts the server could not read, in words he can act on. */
const DASH_PART_NAMES = { counts: 'الأرقام', campaigns: 'الحملات', sender: 'حالة الإرسال', log: 'سجل الإرسال', daily: 'عداد النهاردة', settings: 'الإعدادات' }

function dashPartsNote(failed) {
  const names = (failed || []).map((key) => DASH_PART_NAMES[key] || key)
  return names.length ? `الجزء ده من لوحة التحكم مجابش: ${names.join('، ')}. باقي الشاشة شغالة.` : ''
}

async function loadDashboard() {
  renderAccountLine()
  try {
    const data = await api('/api/dashboard')
    const c = data.campaigns || {}
    const log = data.log || {}
    const daily = data.daily || { sent: 0, cap: 200 }
    const partsNote = dashPartsNote(data.failed)
    if (partsNote) toast(partsNote, 'err')
    $('#dash-sub').textContent = data.totalContacts ? count(data.totalContacts, 'رقم', 'رقمين', 'أرقام') : 'الحساب فاضي لسه'

    $('#dash-stats').innerHTML = [
      ['جهات الاتصال', num(data.totalContacts), `${num(data.last7)} في آخر 7 أيام`],
      ['VIP', num(data.vipContacts), count(data.groups, 'مجموعة', 'مجموعتين', 'مجموعات')],
      ['اتبعت النهاردة', num(log.todaySent), daily.cap ? `من ${num(daily.cap)}` : ''],
      ['فشل النهاردة', num(log.todayFailed), log.pending ? `${num(log.pending)} في الانتظار` : ''],
    ]
      // Every stat is a way in, not a decoration: tapping the contacts count opens the list, and the
      // two send counters open the log filtered to what they count.
      .map(
        ([label, value, sub], i) => `<button class="stat" data-act="stat-go" data-target="${STAT_TARGETS[i]}">
          <span class="stat-label">${label}</span><span class="stat-value">${value}</span><span class="stat-sub">${sub}</span>
        </button>`,
      )
      .join('')

    const recent = data.recentContacts || []
    $('#dash-contacts').innerHTML = recent.length
      ? `<div class="list">${recent
          .map(
            (row) => `<div class="item"><div class="item-body">
              <div class="item-title">${esc(row.name || 'بدون اسم')}</div>
              <div class="item-sub">+${esc(row.phone)}</div></div>
              <div class="item-end"><span class="hint">${fmtDate(row.createdAt)}</span></div></div>`,
          )
          .join('')}</div>`
      : '<div class="empty">مفيش أرقام بعد.</div>'

    const ops = c.recentOperations || []
    $('#dash-activity').innerHTML = ops.length
      ? ops
          .slice(0, 6)
          .map(
            (o) => `<li><span>${esc(o.name || o.phone)} · ${esc(logStatusLabel(o.status))}</span><span class="when">${fmtTime(o.updated_at)}</span></li>`,
          )
          .join('')
      : '<li class="hint">مفيش عمليات بعد.</li>'
  } catch (err) {
    // The cards already on screen stay where they are: a failed refresh is not a reason to blank
    // the page he was reading.
    toast('لوحة التحكم مجابتش. جرّب تاني.', 'err')
    const stats = $('#dash-stats')
    if (stats && !stats.children.length) loadFailed('#dash-stats', 'الأرقام مجابتش من السيرفر.', () => loadDashboard())
  }
}

/* ----------------------------------------------------------- conversations */

const WEEKDAYS = ['الأحد', 'الاتنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت']

const isSameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

/** The time as a chat list shows it: a clock today, a weekday this week, a date after that. */
function chatStamp(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  const now = new Date()
  if (isSameDay(d, now)) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const days = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000)
  if (days === 1) return 'امبارح'
  if (days > 1 && days < 7) return WEEKDAYS[d.getDay()]
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`
}

function dayLabel(iso) {
  const d = new Date(iso)
  const now = new Date()
  if (isSameDay(d, now)) return 'النهاردة'
  const days = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000)
  if (days === 1) return 'امبارح'
  if (days > 1 && days < 7) return WEEKDAYS[d.getDay()]
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`
}

/** The search term inside a message, marked, with everything else escaped first. */
function highlight(text, term) {
  const safe = esc(text)
  if (!term) return safe
  const needle = esc(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return safe.replace(new RegExp(needle, 'gi'), (hit) => `<mark>${hit}</mark>`)
}

const chatTitle = (chat) => chat.name || `+${chat.phone}`
const avatarText = (chat) => {
  const name = (chat.name || '').trim()
  if (name) return name.slice(0, 1)
  return chat.phone.slice(-2)
}

const KIND_LABEL = { image: 'صورة', video: 'فيديو', audio: 'رسالة صوتية', document: 'ملف', sticker: 'ملصق', location: 'موقع', contact: 'جهة اتصال', other: 'مرفق' }
const previewText = (chat) => {
  const body = (chat.lastBody || '').trim()
  const text = body || KIND_LABEL[chat.lastKind] || ''
  return chat.lastDirection === 'out' ? `أنت: ${text}` : text
}

async function loadChats({ append = false } = {}) {
  const q = ($('#chat-search').value || '').trim()
  const page = append ? (state.chatPage || 1) + 1 : 1
  try {
    const data = await api(`/api/chats?limit=40&page=${page}&q=${encodeURIComponent(q)}`)
    state.chats = append ? [...state.chats, ...data.chats] : data.chats
    state.chatTotal = data.total
    state.chatPage = page
    renderChats()
    refreshChatBadge()
  } catch (err) {
    toast(err.message, 'err')
    if (!append) loadFailed('#chat-list', 'المحادثات مجابتش. جرّب تاني، ولو فضلت كده اتأكد إن النت شغال.', () => loadChats())
  }
}

function renderChats() {
  const rows = state.chats || []
  const el = $('#chat-list')
  if (!rows.length) {
    el.innerHTML = `<div class="empty">${
      ($('#chat-search').value || '').trim() ? 'مفيش محادثة بالاسم أو الرقم ده.' : 'لسه مفيش محادثات. أول رسالة توصل أو تتبعت هتظهر هنا.'
    }</div>`
    $('#chat-more').innerHTML = ''
    $('#chats-sub').textContent = '—'
    return
  }
  el.innerHTML = rows
    .map(
      (c) => `<button class="chat-row${c.unread ? ' is-unread' : ''}${c.pinned ? ' is-pinned' : ''}" data-act="chat-open" data-phone="${esc(c.phone)}" data-name="${esc(c.name || '')}">
        <span class="chat-avatar">${esc(avatarText(c))}</span>
        <span class="chat-main">
          <span class="chat-top"><span class="chat-name">${
            c.pinned
              ? '<span class="chat-pin" aria-label="مثبتة"><svg viewBox="0 0 24 24"><path d="M9 4h6l-1 6 3 3v2h-5v5l-1 2-1-2v-5H5v-2l3-3z"/></svg></span>'
              : ''
          }${esc(chatTitle(c))}</span><span class="chat-time">${esc(chatStamp(c.lastAt))}</span></span>
          <span class="chat-bottom"><span class="chat-preview">${esc(previewText(c))}</span>${
            c.unread ? `<span class="unread">${num(c.unread)}</span>` : ''
          }</span>
        </span>
      </button>`,
    )
    .join('')
  $('#chats-sub').textContent = `${count(state.chatTotal, 'محادثة محفوظة', 'محادثتين محفوظتين', 'محادثات محفوظة')} على الجهاز ده.`
  $('#chat-more').innerHTML =
    rows.length < state.chatTotal
      ? `<button class="btn btn-ghost btn-sm" data-act="chat-more">حمّل ${num(Math.min(40, state.chatTotal - rows.length))} كمان</button><span class="hint">عرض ${num(rows.length)} من ${num(state.chatTotal)}</span>`
      : ''
}

async function refreshChatBadge() {
  try {
    const { unread } = await api('/api/chats/unread')
    for (const id of ['#chat-badge', '#chat-tab-badge']) {
      const badge = $(id)
      if (!badge) continue
      badge.textContent = unread > 99 ? '99+' : String(unread || '')
      badge.hidden = !unread
    }
  } catch {
    /* the badge is decoration; a failure here must not surface */
  }
}

function openSearchView() {
  const groupBox = $('#s-group')
  if (groupBox && !groupBox.options.length) {
    groupBox.innerHTML = state.groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')
  }
  if (!$('#m-search').value.trim()) return renderSearch()
  return loadSearch()
}

async function loadSearch({ append = false } = {}) {
  const q = ($('#m-search')?.value || '').trim()
  state.searchQuery = q
  state.searchFilter = $('#s-filter')?.value || ''
  state.searchGroup = $('#s-group')?.value || ''
  const groupBox = $('#s-group')
  if (groupBox) groupBox.hidden = state.searchFilter !== 'group'
  if (!q) {
    state.searchResults = []
    state.searchTotal = 0
    state.searchPage = 1
    return renderSearch()
  }
  const page = append ? state.searchPage + 1 : 1
  const params = new URLSearchParams({ q, limit: '30', page: String(page) })
  if (state.searchFilter) params.set('filter', state.searchFilter)
  if (state.searchFilter === 'group' && state.searchGroup) params.set('group', state.searchGroup)
  try {
    const data = await api(`/api/search/messages?${params}`)
    state.searchPage = page
    state.searchTotal = data.total
    state.searchResults = append ? [...state.searchResults, ...data.messages] : data.messages
    renderSearch()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderSearch() {
  const el = $('#search-list')
  if (!el) return
  const rows = state.searchResults || []
  if (!state.searchQuery) {
    el.innerHTML =
      '<div class="empty"><div class="empty-title">اكتب كلمة</div><div class="empty-hint">البحث بيجيب الرسائل من كل المحادثات مرة واحدة، وتقدر تحصره في غير المقروءة أو VIP أو مجموعة.</div></div>'
    $('#search-more').innerHTML = ''
    $('#search-sub').textContent = 'ابحث في كل المحادثات مرة واحدة.'
    return
  }
  if (!rows.length) {
    el.innerHTML = `<div class="empty"><div class="empty-title">مفيش رسالة فيها «${esc(state.searchQuery)}»</div><div class="empty-hint">جرّب كلمة أقصر، أو شيل الفلتر.</div></div>`
    $('#search-more').innerHTML = ''
    $('#search-sub').textContent = 'مفيش نتائج.'
    return
  }
  el.innerHTML = rows
    .map((m) => {
      const who = m.name || `+${m.phone}`
      const mine = m.direction === 'out' ? '<span class="search-mine">أنت:</span> ' : ''
      return `<button class="search-row" data-act="chat-open" data-phone="${esc(m.phone)}" data-name="${esc(m.name || '')}">
        <span class="search-top"><span class="search-name">${esc(who)}</span><span class="search-time">${esc(fmtDate(m.at))}</span></span>
        <span class="search-body">${mine}${highlight(m.body || '', state.searchQuery)}</span>
      </button>`
    })
    .join('')
  $('#search-sub').textContent = `${count(state.searchTotal, 'رسالة فيها', 'رسالتين فيهم', 'رسائل فيها')} «${esc(state.searchQuery)}».`
  $('#search-more').innerHTML =
    rows.length < state.searchTotal
      ? `<button class="btn btn-ghost btn-sm" data-act="search-more">حمّل 30 كمان</button><span class="hint">عرض ${num(rows.length)} من ${num(state.searchTotal)}</span>`
      : ''
}

/** A number with the week before it beside it, so it means something on its own. */
const deltaLine = (now, before, noun) => {
  const diff = Number(now) - Number(before)
  if (!before) return 'مفيش أرقام للأسبوع اللي فات'
  if (!diff) return 'زي الأسبوع اللي فات'
  return diff > 0 ? `أكتر من الأسبوع اللي فات بـ ${count(Math.abs(diff), noun, noun + 'ين', noun + 'ات')}` : `أقل من الأسبوع اللي فات بـ ${count(Math.abs(diff), noun, noun + 'ين', noun + 'ات')}`
}

async function loadReportView() {
  try {
    const data = await api('/api/report/weekly')
    state.report = data
    renderReport(data)
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderReport(data) {
  const body = $('#report-body')
  if (!body) return
  const campaigns = data.campaigns || []
  const chats = data.topChats || []
  const card = (label, value, note) =>
    `<div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-value">${num(value)}</div><div class="stat-note">${esc(note)}</div></div>`
  body.innerHTML = `
    <div class="card">
      <div class="report-stats">
        ${card('اتبعت', data.sent, deltaLine(data.sent, data.sentBefore, 'رسالة'))}
        ${card('وصل', data.received, deltaLine(data.received, data.receivedBefore, 'رسالة'))}
        ${card('أرقام جديدة', data.newContacts, 'اتضافت في الأسبوع ده')}
        ${card('ردود تلقائية', data.autoReplies, 'من غير تدخل')}
        ${card('طلبوا وقف', data.stopped, 'اتحولوا لقائمة المنع')}
        ${card('حملات', campaigns.length, 'اتعملت الأسبوع ده')}
      </div>
      <p class="hint" style="margin-top:10px">وصل مش ردود على اتبعت: الرقمين بيعدوا كل رسائل الأسبوع، واحد للي بعته والتاني للي جالك، فممكن اللي جالك يبقى أكتر.</p>
    </div>
    <div class="card">
      <div class="card-head"><h2>الحملات</h2><span class="hint">${campaigns.length ? 'الردود محسوبة من بعد الإرسال' : ''}</span></div>
      ${
        campaigns.length
          ? `<div class="report-table">${campaigns
              .map(
                (c) => `<div class="report-row">
                  <div class="report-main">
                    <div class="item-title">${esc(c.name)}</div>
                    <div class="item-sub">${count(c.sentCount, 'رسالة اتبعتت', 'رسالتين اتبعتوا', 'رسائل اتبعتت')}${c.failed ? ` · ${count(c.failed, 'فشل واحد', 'اتنين فشلوا', 'فشلوا')}` : ''}</div>
                  </div>
                  <div class="report-rate">${c.sentCount ? `${num(Math.round((c.replied / c.sentCount) * 100))}%` : '—'}<span>ردوا</span></div>
                </div>`,
              )
              .join('')}</div>`
          : '<div class="empty"><div class="empty-title">مفيش حملات الأسبوع ده</div><div class="empty-hint">أي حملة تعملها هتظهر هنا بنسبة اللي ردوا عليها.</div></div>'
      }
    </div>
    <div class="card">
      <div class="card-head"><h2>أكتر محادثات</h2></div>
      ${
        chats.length
          ? `<div class="report-table">${chats
              .map(
                (c) => `<button class="report-row" data-act="chat-open" data-phone="${esc(c.phone)}" data-name="${esc(c.name || '')}">
                  <div class="report-main">
                    <div class="item-title">${esc(c.name || `+${c.phone}`)}</div>
                    <div class="item-sub">${count(c.n, 'رسالة', 'رسالتين', 'رسائل')}</div>
                  </div>
                </button>`,
              )
              .join('')}</div>`
          : '<div class="empty">مفيش رسائل في الفترة دي.</div>'
      }
    </div>`
  $('#report-sub').textContent = `آخر ${count(data.days, 'يوم', 'يومين', 'أيام')} لحد النهاردة.`
}

async function loadAutoView() {
  try {
    const data = await api('/api/auto')
    state.auto = data
    renderAutoView()
  } catch (err) {
    toast(err.message, 'err')
    loadFailed('#auto-rules', 'إعدادات الرد التلقائي مجابتش. جرّب تاني.', () => loadAutoView())
  }
}

function renderKnowledge(items) {
  const box = $('#know-list')
  const label = $('#know-count')
  if (label) label.textContent = items.length ? count(items.length, 'معلومة', 'معلومتين', 'معلومات') : 'مفيش معلومات'
  if (!box) return
  box.innerHTML = items.length
    ? items
        .map(
          (k) => `<div class="auto-rule${k.enabled ? '' : ' is-off'}">
        <div class="auto-rule-main">
          <div class="auto-rule-word">${esc(k.keywords)}</div>
          <div class="auto-rule-reply">${esc(k.answer)}</div>
          <div class="hint">${k.hits ? `${count(k.hits, 'رد', 'ردين', 'ردود')} من المعلومة دي` : 'لسه مردّش بيها'}</div>
        </div>
        <div class="row-tight">
          <button class="btn btn-ghost btn-sm" data-act="know-delete" data-id="${k.id}">حذف</button>
        </div>
      </div>`,
        )
        .join('')
    : '<div class="empty"><div class="empty-title">مفيش معلومات لسه</div><div class="empty-hint">اكتب المواعيد والعنوان والتوصيل والأسعار مرة واحدة، والبوت هيرد منها بالحرف من غير ما يخترع.</div></div>'
}

function renderMisses(items) {
  const box = $('#miss-list')
  const label = $('#miss-count')
  if (label) label.textContent = items.length ? count(items.length, 'سؤال', 'سؤالين', 'أسئلة') : 'مفيش أسئلة'
  if (!box) return
  box.innerHTML = items.length
    ? items
        .map(
          (m) => `<div class="item">
        <div class="item-body">
          <div class="item-title">${esc(m.name || `+${m.phone}`)}</div>
          <div class="item-sub ar">${esc(m.body)}</div>
          <div class="item-sub">${esc(fmtTime(m.at))}</div>
        </div>
        <div class="row-tight">
          <button class="btn btn-quiet btn-sm" data-act="miss-teach" data-id="${m.id}" data-body="${esc(m.body)}">علّمها للبوت</button>
          <button class="btn btn-ghost btn-sm" data-act="chat-open" data-phone="${esc(m.phone)}" data-name="${esc(m.name || '')}">رد</button>
          <button class="btn btn-ghost btn-sm" data-act="miss-handled" data-id="${m.id}">شيلها</button>
        </div>
      </div>`,
        )
        .join('')
    : '<div class="empty"><div class="empty-title">مفيش أسئلة محوّلة</div><div class="empty-hint">أي سؤال البوت ميعرفش يرد عليه هيظهر هنا بدل ما يرد بكلام من عنده.</div></div>'
}

/* The value last written into an auto-reply field. A re-render writes only over a field he has not
   touched since, so saving one setting cannot wipe a half-written reply in another box. */
const autoDrafts = new Map()
function setDraft(selector, value) {
  const el = $(selector)
  if (!el) return
  const v = value == null ? '' : String(value)
  const last = autoDrafts.has(selector) ? autoDrafts.get(selector) : ''
  if (el.value !== last && el.value !== v) return
  el.value = v
  autoDrafts.set(selector, v)
}

function renderAutoView() {
  const data = state.auto || { config: {}, rules: [], stats: {} }
  const config = data.config || {}
  const rules = data.rules || []
  const stats = data.stats || {}
  const on = !!config.enabled
  $('#auto-enabled').checked = on
  $('#auto-state').className = on ? 'hint auto-on' : 'hint'
  $('#auto-use-hours').checked = !!config.useHours
  setDraft('#auto-from', config.openFrom || '09:00')
  setDraft('#auto-to', config.openTo || '23:00')
  setDraft('#auto-closed', config.closedReply || '')
  const forb = $('#auto-forbidden')
  if (forb) setDraft('#auto-forbidden', (config.forbidden || []).join('\n'))
  setDraft('#auto-greeting', config.greetingReply || '')
  setDraft('#auto-menu', config.menu || '')
  $('#auto-count').textContent = rules.length ? count(rules.length, 'كلمة', 'كلمتين', 'كلمات') : 'مفيش كلمات'
  // Say the state in one sentence that cannot be read two ways: rules saved but not switched on
  // means nothing is being sent, and the screen has to say exactly that.
  const stateLine = $('#auto-state')
  if (stateLine) {
    if (on) stateLine.textContent = rules.length ? 'شغال، وبيرد على الرسائل الجديدة.' : 'شغال، بس مفيش كلمة مضافة، فمش هيرد على حد.'
    else stateLine.textContent = rules.length ? 'مقفول. الكلمات محفوظة، بس مفيش رد بيتبعت لحد ما تشغله.' : 'مقفول. مفيش رد بيتبعت لحد ما تشغله.'
  }
  $('#auto-sub').textContent = stats.total
    ? `ردّ على ${count(stats.people, 'رقم', 'رقمين', 'أرقام')}، ${count(stats.week, 'رد', 'ردين', 'ردود')} في آخر أسبوع.`
    : 'لسه مردّش على حد.'
  const stopped = stats.stoppedRecent || []
  const stoppedCount = $('#auto-stopped-count')
  if (stoppedCount) stoppedCount.textContent = stats.stopped ? count(stats.stopped, 'رقم', 'رقمين', 'أرقام') : 'مفيش حد'
  const stoppedBox = $('#auto-stopped')
  if (stoppedBox) {
    stoppedBox.innerHTML = stopped.length
      ? stopped
          .map(
            (row) => `<div class="item">
              <div class="item-body">
                <div class="item-title">${esc(row.name || `+${row.phone}`)} <span class="pill pill-off">ممنوع</span></div>
                <div class="item-sub" dir="ltr" style="text-align:start">+${esc(row.phone)}</div>
                <div class="item-sub">${esc(row.reason || '')} · ${esc(fmtDate(row.at))}</div>
              </div>
            </div>`,
          )
          .join('')
      : '<div class="empty"><div class="empty-title">مفيش حد طلب وقف</div><div class="empty-hint">أي حد يكتب وقف أو إلغاء بيتحول هنا، وبيتوقف عنه أي إرسال، سواء الرد التلقائي شغال أو مقفول.</div></div>'
  }
  renderKnowledge(data.knowledge || [])
  renderMisses(data.misses || [])
  const box = $('#auto-rules')
  if (!rules.length) {
    box.innerHTML =
      '<div class="empty"><div class="empty-title">مفيش كلمات لسه</div><div class="empty-hint">ضيف كلمة وردّها تحت. أول ما تشغل الرد التلقائي، أي رسالة فيها الكلمة دي هتاخد الرد.</div></div>'
    return
  }
  box.innerHTML = rules
    .map(
      (r) => `<div class="auto-rule${r.enabled ? '' : ' is-off'}">
        <div class="auto-rule-main">
          <div class="auto-rule-word">${esc(r.keyword)}</div>
          <div class="auto-rule-reply">${esc(r.reply)}</div>
        </div>
        <div class="row-tight">
          <button class="btn btn-ghost btn-sm" data-act="auto-toggle" data-id="${r.id}">${r.enabled ? 'إيقاف' : 'تشغيل'}</button>
          <button class="btn btn-ghost btn-sm" data-act="auto-delete" data-id="${r.id}">حذف</button>
        </div>
      </div>`,
    )
    .join('')
}

async function autoConfig(patch) {
  try {
    const data = await api('/api/auto/config', { method: 'POST', body: patch })
    state.auto = { ...(state.auto || {}), config: data.config }
    renderAutoView()
  } catch (err) {
    toast(err.message, 'err')
  }
}

async function openThread(phone, name = '') {
  state.threadPhone = String(phone)
  state.threadName = name
  state.threadMessages = []
  state.threadFirstAt = null
  state.threadTotal = 0
  state.threadQuery = ''
  state.replyTo = null
  renderReplyQuote()
  if ($('#thread-search-row')) $('#thread-search-row').hidden = true
  if ($('#thread-search-input')) $('#thread-search-input').value = ''
  switchView('thread')
  await loadThread()
  api(`/api/chats/${state.threadPhone}/read`, { method: 'POST' }).then(() => refreshChatBadge()).catch(() => {})
}

async function loadThread({ before = null, keep = false, fromEvent = false } = {}) {
  if (!state.threadPhone) return
  // Was the newest message in view before this refresh? If he scrolled up to read, a message
  // arriving in the background must not yank him back to the bottom.
  const boxBefore = $('#thread-messages')
  const wasAtBottom = !boxBefore || boxBefore.scrollHeight - boxBefore.scrollTop - boxBefore.clientHeight < 80
  const prevTop = boxBefore ? boxBefore.scrollTop : 0
  try {
    const q = state.threadQuery ? `&q=${encodeURIComponent(state.threadQuery)}` : ''
    const data = await api(`/api/chats/${state.threadPhone}/messages?limit=60${before ? `&before=${encodeURIComponent(before)}` : ''}${q}`)
    state.threadName = data.name || state.threadName
    state.threadTotal = data.total
    state.threadFirstAt = data.firstAt
    state.threadPinned = !!data.pinned
    state.threadMessages = keep ? [...data.messages, ...state.threadMessages] : data.messages
    renderThreadPin()
    renderThread()
    if (!before) {
      const box = $('#thread-messages')
      if (box) box.scrollTop = fromEvent && !wasAtBottom ? prevTop : box.scrollHeight
    }
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderThread() {
  const phone = state.threadPhone
  const box = $('#thread-messages')
  if (!box) return
  $('#thread-name').textContent = state.threadName || (phone ? `+${phone}` : '—')
  $('#thread-sub').textContent = phone ? `+${phone}` : '—'
  // On a phone the view heading is hidden and the bar shows the view name, so the thread puts the
  // person's name up there instead: it is the one screen where who you are talking to is the point.
  const title = $('#mobile-title')
  if (title && state.threadName) title.textContent = state.threadName
  const rows = state.threadMessages || []
  if (!rows.length) {
    box.innerHTML = '<div class="empty">مفيش رسائل محفوظة في المحادثة دي.</div>'
  } else {
    const ordered = [...rows].reverse()
    let lastDay = ''
    box.innerHTML = ordered
      .map((m) => {
        const label = dayLabel(m.at)
        const sep = label !== lastDay ? `<div class="day-sep"><span>${esc(label)}</span></div>` : ''
        lastDay = label
        const mine = m.direction === 'out'
        const text = m.body || KIND_LABEL[m.kind] || ''
        const shown = state.threadQuery ? highlight(text, state.threadQuery) : esc(text)
        const tick = mine ? `<span class="tick ${m.status || ''}" title="${esc(m.status || '')}">${m.status === 'read' ? '✓✓' : m.status === 'delivered' ? '✓✓' : m.status === 'failed' ? '!' : '✓'}</span>` : ''
        const quote = m.replyTo
          ? `<div class="bubble-quote">
               <span class="bubble-quote-who">${esc(m.replyDirection === 'out' ? 'أنت' : m.replyDirection === 'in' ? state.threadName || 'هو' : 'رسالة')}</span>
               <span class="bubble-quote-text">${esc(m.replyBody || '')}</span>
             </div>`
          : ''
        return `${sep}<div class="bubble-row ${mine ? 'is-mine' : 'is-theirs'}">
          <div class="bubble ${mine ? 'mine' : 'theirs'}${m.status === 'failed' ? ' failed' : ''}">
            ${quote}
            <div class="bubble-text">${shown}</div>
            <div class="bubble-meta"><button class="bubble-reply" data-act="reply-to" data-wa="${esc(m.waId)}" aria-label="رد على الرسالة"><svg viewBox="0 0 24 24"><path d="M9 7L4 12l5 5"/><path d="M4 12h9a6 6 0 0 1 6 6v1"/></svg></button><span class="bubble-time">${pad2(new Date(m.at).getHours())}:${pad2(new Date(m.at).getMinutes())}</span>${tick}</div>
          </div>
        </div>`
      })
      .join('')
  }
  // Where the thread starts, said plainly instead of pretending the rest exists.
  const firstAt = state.threadFirstAt
  const reachedStart = rows.length >= state.threadTotal
  $('#thread-more').innerHTML = reachedStart
    ? ''
    : `<button class="btn btn-ghost btn-sm" data-act="thread-older">حمّل الأقدم</button>`
  const note = $('#thread-note')
  if (note && state.threadQuery) {
    note.innerHTML = `<p class="thread-note">${count(state.threadTotal, 'رسالة فيها', 'رسالتين فيهم', 'رسائل فيها')} «${esc(state.threadQuery)}».</p>`
    renderReplyState()
    return
  }
  if (note) {
    note.innerHTML =
      reachedStart && firstAt
        ? `<p class="thread-note">المحادثة هنا من أول رسالة محفوظة على الجهاز. واتساب مبيبعتش أرشيف الرقم كامل للجهاز المرتبط، فاللي قبل كده مش موجود.</p>`
        : ''
  }
  renderReplyState()
}

function renderReplyState() {
  const btn = $('#reply-send')
  const area = $('#reply-text')
  if (!btn || !area) return
  const ready = area.value.trim().length > 0 && !state.threadSending
  btn.disabled = !ready
  btn.classList.toggle('is-busy', state.threadSending)
}

/** The strip above the composer that says which message the next send will quote. */
function renderReplyQuote() {
  const box = $('#reply-quote')
  if (!box) return
  const quote = state.replyTo
  box.hidden = !quote
  if (!quote) return
  const text = $('#reply-quote-text')
  if (text) text.textContent = quote.body || 'رسالة'
  const area = $('#reply-text')
  if (area) area.focus()
}

function renderThreadPin() {
  const btn = $('#thread-pin')
  if (!btn) return
  btn.classList.toggle('is-on', !!state.threadPinned)
  btn.setAttribute('aria-pressed', state.threadPinned ? 'true' : 'false')
  btn.setAttribute('aria-label', state.threadPinned ? 'إلغاء تثبيت المحادثة' : 'تثبيت المحادثة')
  btn.title = state.threadPinned ? 'إلغاء التثبيت' : 'تثبيت فوق'
}

async function sendReply() {
  const area = $('#reply-text')
  const text = (area?.value || '').trim()
  if (!text || !state.threadPhone || state.threadSending) return
  state.threadSending = true
  renderReplyState()
  try {
    const replyTo = state.replyTo?.waId || null
    const data = await api(`/api/chats/${state.threadPhone}/send`, { method: 'POST', body: { text, replyTo } })
    area.value = ''
    state.threadMessages = [data.message, ...state.threadMessages]
    state.threadTotal += 1
    state.replyTo = null
    renderReplyQuote()
    renderThread()
    const box = $('#thread-messages')
    if (box) box.scrollTop = box.scrollHeight
  } catch (err) {
    toast(err.message, 'err')
    loadThread()
  } finally {
    state.threadSending = false
    renderReplyState()
  }
}

/* ---------------------------------------------------------------- contacts */

function contactQuery(extra = {}) {
  const params = new URLSearchParams({ q: $('#c-search').value.trim(), sort: $('#c-sort').value })
  if ($('#c-group').value) params.set('group', $('#c-group').value)
  if ($('#c-tag').value) params.set('tag', $('#c-tag').value)
  if ($('#c-dnc').value) params.set('dnc', $('#c-dnc').value)
  for (const [key, value] of Object.entries(extra)) params.set(key, value)
  return params
}

async function loadContacts() {
  renderAccountLine()
  const params = contactQuery({ page: state.page, limit: state.limit })
  try {
    const data = await api(`/api/contacts?${params}`)
    state.contacts = data.contacts
    state.total = data.total
    renderContacts()
    const from = data.total ? (data.page - 1) * data.limit + 1 : 0
    const to = Math.min(data.page * data.limit, data.total)
    $('#contacts-info').textContent = `${num(from)}–${num(to)} من ${num(data.total)}`
    $('#contacts-sub').textContent = `${count(data.total, 'رقم محفوظ', 'رقمين محفوظين', 'أرقام محفوظة')} في الحساب ده.`
    renderInvalidBanner(data.total)
    $('#c-prev').disabled = data.page <= 1
    $('#c-next').disabled = to >= data.total
  } catch (err) {
    toast(err.message, 'err')
    loadFailed('#contacts-list', 'الأرقام مجابتش. جرّب تاني.', () => loadContacts())
  }
}

/**
 * Contacts WhatsApp sent us that are not phone numbers (a lid is a long identifier, not a
 * number). They are already in the list, so the screen says how many and offers to remove them
 * in one action instead of leaving him to delete 5,000 rows by hand.
 */
async function renderInvalidBanner(total) {
  const el = $('#contacts-invalid')
  if (!el) return
  try {
    const r = await api('/api/contacts/invalid')
    if (!r.count) {
      el.innerHTML = ''
      return
    }
    const real = Number.isFinite(total) ? total - r.count : null
    el.innerHTML = `<div class="card">
      <div class="card-head"><h2>${num(r.count)} رقم مش رقم تليفون</h2></div>
      <p class="hint">دي معرّفات واتساب اتحفظت كأرقام غلط، مش أرقام حقيقية.${
        real === null ? '' : ` بعد ما تمسحهم هيفضل ${num(Math.max(real, 0))} رقم حقيقي.`
      } الأرقام الحقيقية نفسها مش هتتأثر.</p>
      <div class="row"><button class="btn btn-danger btn-sm" data-act="purge-invalid">امسح ${num(r.count)} رقم</button></div>
    </div>`
  } catch {
    el.innerHTML = ''
  }
}

async function purgeInvalidContacts() {
  try {
    const pre = await api('/api/contacts/invalid')
    if (!pre.count) return toast('مفيش أرقام غلط.', 'ok')
    confirmSheet({
      title: 'مسح الأرقام الغلط',
      text: `هيتشال ${num(pre.count)} رقم مش صالح من جهات الاتصال. الأرقام الحقيقية اللي في القائمة مش هتتأثر.`,
      confirmLabel: `امسح ${num(pre.count)}`,
      danger: true,
      onConfirm: async () => {
        try {
          const r = await api('/api/contacts/purge-invalid', { method: 'POST' })
          toast(`اتشال ${num(r.removed)} رقم مش صالح.`, 'ok')
          await Promise.all([loadLookups(), loadContacts()])
        } catch (err) {
          toast(err.message, 'err')
        }
      },
    })
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderContacts() {
  const rows = state.contacts
  if (!rows.length) {
    // An empty list that does not say why reads as a broken screen. If a search or a filter is on,
    // say that, and how to get back to everything.
    const filtered = ['#c-search', '#c-group', '#c-tag', '#c-dnc'].some((sel) => ($(sel)?.value || '').trim())
    $('#contacts-list').innerHTML = filtered
      ? '<div class="empty">مفيش نتائج بالبحث أو الفلتر ده. امسح البحث أو اختار «كل الأرقام» تشوف الكل.</div>'
      : '<div class="empty">مفيش أرقام محفوظة في الحساب ده لسه. ضيف رقم من «إضافة»، أو استورد ملف، أو اعمل مزامنة من الحساب.</div>'
    return
  }
  $('#contacts-list').innerHTML = rows
    .map((c) => {
      const meta = [c.tags.map((t) => t.name).join(' · '), c.groups.map((g) => g.name).join(' · ')].filter(Boolean).join(' — ')
      const picked = state.selContacts.has(c.id)
      return `<div class="item is-contact${picked ? ' is-picked' : ''}">
        <label class="pick-box"><input type="checkbox" data-act="pick-contact" data-id="${c.id}" ${picked ? 'checked' : ''} aria-label="تحديد" /></label>
        <div class="item-body">
          <div class="item-title">${esc(c.name || 'بدون اسم')} ${c.dnc ? '<span class="pill pill-off">ممنوع</span>' : ''}</div>
          <div class="item-sub">+${esc(c.phone)}</div>
          ${c.dnc && c.dncReason ? `<div class="item-sub">${esc(c.dncReason)}</div>` : ''}
          ${meta ? `<div class="item-sub ar">${esc(meta)}</div>` : ''}
        </div>
        <div class="item-actions">
          <button data-act="contact-chat" data-id="${c.id}" data-phone="${esc(c.phone)}" data-name="${esc(c.name || '')}">المحادثة</button>
          <button data-act="edit-contact" data-id="${c.id}">تعديل</button>
          <button data-act="toggle-dnc" data-id="${c.id}">${c.dnc ? 'إلغاء' : 'منع'}</button>
        </div>
      </div>`
    })
    .join('')
  renderContactsSelBar()
}

/** The bar that appears once something is ticked: the count, select-all, and one delete. */
function renderContactsSelBar() {
  const countEl = $('#contacts-selcount')
  if (countEl) countEl.textContent = state.selContacts.size ? `محدد: ${count(state.selContacts.size, 'رقم', 'رقمين', 'أرقام')}` : 'مفيش حد محدد'
  const el = $('#contacts-selbar')
  if (!el) return
  const n = state.selContacts.size
  if (!n) {
    el.innerHTML = ''
    return
  }
  el.innerHTML = `<div class="selbar">
    <span class="selbar-count">محدد: ${count(n, 'رقم', 'رقمين', 'أرقام')}</span>
    <div class="row-tight">
      <button class="btn btn-ghost btn-sm" data-act="pick-all">تحديد كل النتائج</button>
      <button class="btn btn-ghost btn-sm" data-act="pick-none">مسح التحديد</button>
      <button class="btn btn-danger btn-sm" data-act="delete-picked">مسح المحدد</button>
    </div>
  </div>`
}

async function deletePickedContacts() {
  const ids = [...state.selContacts]
  if (!ids.length) return
  confirmSheet({
    title: 'مسح الأرقام المحددة',
    text: `هيتشال ${count(ids.length, 'رقم', 'رقمين', 'أرقام')} من جهات الاتصال نهائي، ومن أي مجموعة أو وسم.`,
    confirmLabel: `امسح ${num(ids.length)}`,
    danger: true,
    onConfirm: async () => {
      try {
        const r = await api('/api/contacts/delete', { method: 'POST', body: { ids } })
        state.selContacts.clear()
        toast(`اتشال ${count(r.removed, 'رقم', 'رقمين', 'أرقام')}.`, 'ok')
        await loadContacts()
        loadLookups()
      } catch (err) {
        toast(err.message, 'err')
      }
    },
  })
}

function contactFormSheet(contact = null) {
  const tags = (contact?.tags || []).map((t) => t.name)
  openSheet(
    sheetShell({
      title: contact ? 'تعديل رقم' : 'رقم جديد',
      body: `<div class="form-grid">
          <label>الاسم<input id="f-name" class="field" value="${esc(contact?.name || '')}" /></label>
          <label>الرقم<input id="f-phone" class="field" inputmode="tel" dir="ltr" value="${esc(contact?.phone || '')}" placeholder="201001234567" /></label>
          <label>رقم بديل<input id="f-alt" class="field" inputmode="tel" dir="ltr" value="${esc(contact?.altPhone || '')}" /></label>
        </div>
        <h3 style="font-size:13px;margin:16px 0 6px">الوسوم</h3>
        <div class="row" id="tag-box"></div>
        <div class="row"><input id="f-tag" class="field slim" placeholder="وسم جديد" /><button class="btn btn-quiet btn-sm" id="add-tag">إضافة</button></div>
        <h3 style="font-size:13px;margin:16px 0 6px">ملاحظات</h3>
        <textarea id="f-notes" class="field textarea" rows="2">${esc(contact?.notes || '')}</textarea>
        <div class="form-error" id="f-error"></div>`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="save-contact">${contact ? 'حفظ' : 'إضافة'}</button>`,
    }),
  )

  const drawTags = () => {
    $('#tag-box').innerHTML = tags.length
      ? tags.map((t, i) => `<span class="pill">${esc(t)} <button class="icon-btn" style="font-size:14px" data-tag-i="${i}">×</button></span>`).join('')
      : '<span class="hint">مفيش وسوم</span>'
  }
  drawTags()
  $('#tag-box').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-tag-i]')
    if (!btn) return
    tags.splice(Number(btn.dataset.tagI), 1)
    drawTags()
  })
  $('#add-tag').addEventListener('click', () => {
    const value = $('#f-tag').value.trim()
    if (value && !tags.includes(value)) tags.push(value)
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
    }
    try {
      if (contact) await api(`/api/contacts/${contact.id}`, { method: 'PATCH', body })
      else await api('/api/contacts', { method: 'POST', body })
      closeSheet()
      toast(contact ? 'اتحفظ.' : 'اتضاف الرقم.', 'ok')
      await Promise.all([loadContacts(), loadLookups()])
    } catch (err) {
      $('#f-error').textContent = err.message
    }
  })
}

function exportMenu(kind) {
  const base = kind === 'contacts' ? '/api/contacts/export' : kind === 'templates' ? '/api/templates/export' : '/api/log/export'
  const extra = kind === 'contacts' ? `?${contactQuery()}` : ''
  const joiner = extra ? '&' : '?'
  openSheet(
    sheetShell({
      title: 'تصدير',
      body: `<div class="list">
        <div class="item"><div class="item-body"><div class="item-title">CSV</div><div class="item-sub ar">يفتح في إكسل وأي برنامج جداول</div></div><div class="item-end"><button class="btn btn-ghost btn-sm" data-act="do-export" data-url="${base}${extra}${joiner}format=csv">تنزيل</button></div></div>
        <div class="item"><div class="item-body"><div class="item-title">Excel</div><div class="item-sub ar">ملف xlsx منسق</div></div><div class="item-end"><button class="btn btn-ghost btn-sm" data-act="do-export" data-url="${base}${extra}${joiner}format=xlsx">تنزيل</button></div></div>
        <div class="item"><div class="item-body"><div class="item-title">JSON</div><div class="item-sub ar">نسخة كاملة للنسخ الاحتياطي</div></div><div class="item-end"><button class="btn btn-ghost btn-sm" data-act="do-export" data-url="${base}${extra}${joiner}format=json">تنزيل</button></div></div>
      </div>`,
    }),
  )
}

/* ------------------------------------------------------------------ groups */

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
  if (!state.groups.length) {
    el.innerHTML =
      '<div class="card"><div class="empty"><div class="empty-title">مفيش مجموعات لسه</div><div class="empty-hint">اجمع الأرقام في مجموعة، وعلّم اللي تحبه VIP وابعت للمجموعة من شاشة الإرسال في خطوة واحدة.</div></div></div>'
    return
  }
  el.innerHTML = state.groups
    .map(
      (g) => `<div class="card" style="margin-bottom:8px;padding:12px 14px">
        <div class="card-head" style="margin:0">
          <div>
            <div class="item-title">${esc(g.name)} ${g.vip ? '<span class="pill pill-ok">VIP</span>' : ''}</div>
            <div class="item-sub ar">${num(g.count)} رقم</div>
          </div>
          <div class="item-actions">
            <button data-act="group-members" data-id="${g.id}">الأعضاء</button>
            <button data-act="group-vip" data-id="${g.id}">${g.vip ? 'إلغاء VIP' : 'VIP'}</button>
            <button data-act="group-rename" data-id="${g.id}">اسم</button>
            <button class="danger" data-act="group-delete" data-id="${g.id}">حذف</button>
          </div>
        </div>
      </div>`,
    )
    .join('')
}

function renderGroupSelects() {
  const options = state.groups.map((g) => `<option value="${g.id}">${esc(g.name)}${g.vip ? ' · VIP' : ''} (${g.count})</option>`).join('')
  if ($('#group-select')) $('#group-select').innerHTML = options
  if ($('#c-group')) {
    const current = $('#c-group').value
    $('#c-group').innerHTML = `<option value="">كل المجموعات</option>${options}`
    if (current) $('#c-group').value = current
  }
  if (state.groupId && $('#group-select')) $('#group-select').value = state.groupId
}

async function openMembersSheet(group) {
  const full = await api(`/api/groups/${group.id}`)
  const chosen = new Set(full.group.contactIds)
  let rows = []
  let total = 0
  let page = 0
  openSheet(
    sheetShell({
      title: `أعضاء ${group.name}`,
      body: `<input id="m-search" class="field" placeholder="ابحث" />
        <div class="list picker" id="m-list"></div>
        <div id="m-more"></div>`,
      foot: `<button class="btn btn-ghost" data-close>إغلاق</button><button class="btn btn-primary" id="m-save">حفظ</button>`,
    }),
  )
  const draw = () => {
    $('#m-list').innerHTML = rows.length
      ? rows
          .map(
            (c) => `<label class="item pick"><input type="checkbox" data-id="${c.id}" ${chosen.has(c.id) ? 'checked' : ''} />
              <span class="item-body"><span class="item-title">${esc(c.name || 'بدون اسم')}</span><span class="item-sub">+${esc(c.phone)}</span></span></label>`,
          )
          .join('')
      : '<div class="empty">مفيش نتائج.</div>'
    $('#m-more').innerHTML =
      rows.length < total
        ? `<button class="btn btn-ghost btn-sm" id="m-load">حمّل ${num(Math.min(PICKER_PAGE, total - rows.length))} كمان</button> <span class="hint">عرض ${num(rows.length)} من ${num(total)}</span>`
        : ''
    if ($('#m-load')) $('#m-load').addEventListener('click', () => load(true))
  }
  const load = async (append = false) => {
    const q = ($('#m-search').value || '').trim()
    const next = append ? page + 1 : 1
    try {
      const data = await api(`/api/contacts?limit=${PICKER_PAGE}&sort=name&page=${next}&q=${encodeURIComponent(q)}`)
      rows = append ? [...rows, ...data.contacts] : data.contacts
      total = data.total
      page = next
      draw()
    } catch (err) {
      toast(err.message, 'err')
    }
  }
  await load()
  $('#m-search').addEventListener('input', () => {
    clearTimeout(window.__mTimer)
    window.__mTimer = setTimeout(() => load(), 300)
  })
  $('#m-list').addEventListener('change', (event) => {
    const box = event.target.closest('input[type="checkbox"]')
    if (!box) return
    if (box.checked) chosen.add(Number(box.dataset.id))
    else chosen.delete(Number(box.dataset.id))
  })
  $('#m-save').addEventListener('click', async () => {
    await api(`/api/groups/${group.id}`, { method: 'PATCH', body: { contactIds: [...chosen] } })
    closeSheet()
    toast('اتحفظ الأعضاء.', 'ok')
    loadGroupsView()
  })
}

/* --------------------------------------------------------------- templates */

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
  $('#tpl-chips').innerHTML = state.templates
    .slice(0, 8)
    .map((t) => `<button class="chip" data-act="use-tpl" data-id="${t.id}">${esc(t.name)}</button>`)
    .join('')
}

function renderTemplates() {
  if ($('#tpl-editor-title')) {
    $('#tpl-editor-title').textContent = state.editingTemplate ? 'تعديل قالب' : 'قالب جديد'
    $('#tpl-cancel').hidden = !state.editingTemplate
  }
  const el = $('#tpl-list')
  if (!el) return
  if (!state.templates.length) {
    el.innerHTML = '<div class="card"><div class="empty"><div class="empty-title">مفيش قوالب لسه</div><div class="empty-hint">احفظ الرسائل اللي بتكتبها كتير هنا، وبعدين اختار القالب من شاشة الإرسال بدل ما تكتبه من الأول كل مرة.</div></div></div>'
    return
  }
  el.innerHTML = state.templates
    .map(
      (t) => `<div class="card" style="margin-bottom:8px;padding:12px 14px">
        <div class="card-head" style="margin:0 0 6px">
          <div class="item-title">${esc(t.name)}</div>
          <div class="item-actions">
            <button data-act="use-tpl" data-id="${t.id}">استخدام</button>
            <button data-act="edit-tpl" data-id="${t.id}">تعديل</button>
            <button class="danger" data-act="delete-tpl" data-id="${t.id}">حذف</button>
          </div>
        </div>
        <div class="hint" style="white-space:pre-wrap">${esc(t.body)}</div>
      </div>`,
    )
    .join('')
}

/* -------------------------------------------------------------------- send */

/** The two label lists: every label he has, in both the include and the exclude picker. */
function fillAudienceTags() {
  const inc = $('#tags-include')
  const exc = $('#tags-exclude')
  if (!inc || !exc) return
  const keep = (sel) => new Set([...sel.selectedOptions].map((o) => o.value))
  const incKeep = keep(inc)
  const excKeep = keep(exc)
  const options = (state.tags || [])
    .map((t) => `<option value="${t.id}">${esc(t.name)}</option>`)
    .join('')
  inc.innerHTML = options
  exc.innerHTML = options
  for (const o of inc.options) o.selected = incKeep.has(o.value)
  for (const o of exc.options) o.selected = excKeep.has(o.value)
}


function targetBody() {
  const picked = (sel) => [...(document.querySelector(sel)?.selectedOptions || [])].map((o) => Number(o.value)).filter(Boolean)
  return {
    type: state.target,
    groupId: state.target === 'group' ? Number(state.groupId) : undefined,
    ids: state.target === 'selected' ? [...state.selected] : undefined,
    include: state.target === 'tags' ? picked('#tags-include') : undefined,
    exclude: state.target === 'tags' ? picked('#tags-exclude') : undefined,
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

async function loadSendView() {
  await loadPicker()
  renderTplChips()
  renderPlan()
}

const PICKER_PAGE = 200

/**
 * One page of contacts at a time, filtered on the server.
 *
 * Loading the whole account into the browser is what used to hang the app: 5,000 rows meant
 * 10,000 queries and a blocked server. The list now asks for a page, and search goes to the
 * server too, so the work stays small no matter how many contacts the account holds.
 */
async function loadPicker({ append = false } = {}) {
  const q = ($('#contact-search').value || '').trim()
  const page = append ? (state.pickerPage || 1) + 1 : 1
  try {
    const data = await api(`/api/contacts?limit=${PICKER_PAGE}&sort=name&page=${page}&q=${encodeURIComponent(q)}`)
    state.picker = append ? [...(state.picker || []), ...data.contacts] : data.contacts
    state.pickerTotal = data.total
    state.pickerPage = page
    renderPicker()
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderPicker() {
  const list = state.picker || []
  const el = $('#contact-list')
  el.innerHTML = list.length
    ? list
        .map(
          (c) => `<label class="item pick">
            <input type="checkbox" data-act="toggle-pick" data-id="${c.id}" ${state.selected.has(c.id) ? 'checked' : ''} ${c.dnc ? 'disabled' : ''} />
            <span class="item-body">
              <span class="item-title">${esc(c.name || 'بدون اسم')} ${c.dnc ? '<span class="pill pill-off">ممنوع</span>' : ''}</span>
              <span class="item-sub">+${esc(c.phone)}</span>
            </span>
          </label>`,
        )
        .join('')
    : '<div class="empty">مفيش أرقام.</div>'
  const total = state.pickerTotal || list.length
  if (list.length < total) {
    el.innerHTML += `<div class="row-tight" style="padding:10px 0"><button class="btn btn-ghost btn-sm" data-act="picker-more">حمّل ${num(Math.min(PICKER_PAGE, total - list.length))} كمان</button><span class="hint">عرض ${num(list.length)} من ${num(total)}</span></div>`
  } else if (total > PICKER_PAGE) {
    el.innerHTML += `<div class="hint" style="padding:10px 0">كل ${num(total)} ظاهرين.</div>`
  }
  $('#dnc-note').textContent = ''
  renderPickerCount()
}

function renderPickerCount() {
  const selected = state.selected.size
  const blockedLoaded = (state.picker || []).filter((c) => state.selected.has(c.id) && c.dnc).length
  const usable = selected - blockedLoaded
  const el = $('#picker-count')
  el.textContent = selected
    ? `محدد: ${count(usable, 'رقم', 'رقمين', 'أرقام')}${selected !== usable ? ` (منهم ${count(selected - usable, 'رقم ممنوع', 'رقمين ممنوعين', 'أرقام ممنوعة')})` : ''}`
    : 'مفيش حد محدد'
  el.classList.toggle('has', selected > 0)
}

let planTimer = null
function renderPlan() {
  clearTimeout(planTimer)
  planTimer = setTimeout(async () => {
    try {
      const data = await api('/api/preview', {
        method: 'POST',
        body: { message: $('#message').value, target: targetBody(), ...sendOptions(), dryRun: false },
      })
      state.preview = data
      state.readiness = data.readiness
      const r = data.readiness || { counts: {}, blocking: [], warnings: [] }
      $('#plan-summary').textContent = data.total
        ? `${count(data.total, 'مستلم', 'مستلمين', 'مستلمين', 'مستلم')} · ${count(data.batchCount, 'دفعة', 'دفعتين', 'دفعات')} · ${num(data.batchSize)} في الدفعة`
        : 'مفيش مستلمين مطابقين.'
      renderReadiness($('#readiness'), data.readiness, false)
      const note = $('#tags-note')
      if (note && data.audience) {
        const a = data.audience
        note.textContent = `الوسوم دي عليها ${count(a.matched, 'رقم', 'رقمين', 'أرقام')}، واستنيت ${count(a.excluded, 'رقم', 'رقمين', 'أرقام')}، فيهم ${count(a.dnc, 'ممنوع', 'ممنوعين', 'ممنوعين')} من الرسائل، فهيوصل ${count(data.total, 'رقم', 'رقمين', 'أرقام')}.`
      } else if (note && state.target === 'tags') {
        note.textContent = 'سيب «ياخد» فاضي لو عايز كل الأرقام ما عدا المستثنين. الممنوعين من الرسائل بيتشالوا لوحدهم.'
      }
      $('#msg-count').textContent = $('#message').value.trim() ? `${num($('#message').value.trim().length)} حرف` : ''
    } catch {
      /* ignore */
    }
  }, 260)
}

function renderReadiness(el, readiness, compact) {
  if (!el) return
  if (!readiness) {
    el.innerHTML = ''
    return
  }
  const blocks = (readiness.blocking || []).map((b) => `<div class="check-line is-block"><span class="check-dot"></span><span>${esc(b.text)}</span></div>`)
  const warns = (readiness.warnings || []).map((w) => `<div class="check-line is-warn"><span class="check-dot"></span><span>${esc(w.text)}</span></div>`)
  const ok = []
  if (readiness.counts?.usable) ok.push(`${num(readiness.counts.usable)} رقم جاهز للإرسال`)
  if (readiness.daily) ok.push(`اتبعت النهاردة ${num(readiness.daily.sent)} من ${num(readiness.daily.cap)}`)
  const okLines = compact ? [] : ok.map((t) => `<div class="check-line is-ok"><span class="check-dot"></span><span>${esc(t)}</span></div>`)
  el.innerHTML = `<div class="checks">${blocks.join('')}${warns.join('')}${okLines.join('')}</div>`
}

async function openReview({ dryRun = false } = {}) {
  const message = $('#message').value
  if (!message.trim() && !state.image) return toast('اكتب رسالة الأول.', 'err')
  let data
  try {
    data = await api('/api/preview', { method: 'POST', body: { message, target: targetBody(), ...sendOptions(), dryRun } })
  } catch (err) {
    return toast(err.message, 'err')
  }
  if (!data.total) return toast('مفيش مستلمين مطابقين.', 'err')
  state.preview = data
  const r = data.readiness || { blocking: [], warnings: [] }
  const canSend = dryRun || r.blocking.length === 0
  openSheet(
    sheetShell({
      title: dryRun ? 'تجربة بدون إرسال' : 'تأكيد الإرسال',
      body: `<p class="summary">${num(data.total)} مستلم · ${num(data.batchCount)} دفعة · ${num(data.batchSize)} في الدفعة</p>
        ${data.missingFields.length ? `<p class="hint">متغيرات فاضية عند بعض الأرقام: ${esc(data.missingFields.join(', '))}</p>` : ''}
        <div class="preview">${esc(data.sample[0]?.text || '(مفيش نص)')}</div>
        <div class="list" style="max-height:180px;overflow:auto;margin-top:10px">${data.sample
          .slice(0, 12)
          .map(
            (s) => `<div class="item"><div class="item-body"><div class="item-title">${esc(s.name)}</div><div class="item-sub">+${esc(s.number)}</div></div></div>`,
          )
          .join('')}</div>
        <div id="review-checks"></div>
        ${
          canSend
            ? `<label class="check" style="margin-top:14px"><input type="checkbox" id="confirm-box" /> راجعت المستلمين والنص</label>`
            : ''
        }
        <div class="form-error" id="send-error"></div>`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="confirm-send" ${canSend ? 'disabled' : 'disabled'}>${
        dryRun ? 'ابدأ التجربة' : 'إرسال'
      }</button>`,
    }),
  )
  renderReadiness($('#review-checks'), data.readiness, true)
  if (canSend) {
    $('#confirm-box').addEventListener('change', (event) => {
      $('#confirm-send').disabled = !event.target.checked
    })
    $('#confirm-send').addEventListener('click', async () => {
      try {
        await api('/api/send', { method: 'POST', body: { message, image: state.image, target: targetBody(), ...sendOptions(), dryRun, confirm: !dryRun } })
        closeSheet()
        $('#progress-card').hidden = false
        toast(dryRun ? 'التجربة بدأت.' : 'الإرسال بدأ.', 'ok')
      } catch (err) {
        $('#send-error').textContent = err.message
      }
    })
  }
}

function renderSendState(run) {
  if (!run) return
  state.run = run
  const card = $('#progress-card')
  if (!card) return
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
      : `الدفعة ${run.batchIndex} من ${run.batchCount}`
    : run.stopReason === 'daily-cap'
      ? `اتوقف عند الحد اليومي: ${num(run.sent)} تم، ${num(run.total - run.index)} مستني بكرة`
      : `خلص: ${num(run.sent)} تم، ${num(run.failed)} فشل${run.aborted ? ' · اتوقف' : ''}`
  $('#progress-counts').textContent = `${num(run.index)}/${num(run.total)}`
  if (run.results?.length) {
    $('#run-log').innerHTML = run.results
      .slice()
      .reverse()
      .slice(0, 80)
      .map(
        (r) => `<li><span>${esc(r.name)}</span><span class="${r.ok ? 'ok' : 'fail'}">${r.ok ? (r.dryRun ? 'تجربة' : 'تم') : esc(r.error || 'فشل')}</span></li>`,
      )
      .join('')
  }
}

/* --------------------------------------------------------------- campaigns */

const CAMPAIGN_STATUS = {
  draft: ['مسودة', ''],
  scheduled: ['مجدولة', 'pill-warn'],
  running: ['شغالة', 'pill-ok'],
  paused: ['متوقفة', 'pill-warn'],
  completed: ['مكتملة', 'pill-ok'],
  cancelled: ['ملغاة', 'pill-off'],
}

async function loadCampaigns() {
  try {
    const [{ campaigns }, daily] = await Promise.all([api('/api/campaigns'), api('/api/settings')])
    state.campaigns = campaigns
    renderCampaigns()
    fillCampaignFilter(campaigns)
    const d = daily.daily || { sent: 0, cap: 200 }
    const pct = d.cap ? Math.min(100, Math.round((d.sent / d.cap) * 100)) : 0
    $('#campaign-readiness').innerHTML = `
      <div class="card-head">
        <h2>الاستعداد للإرسال</h2>
        <span class="pill ${state.status.status === 'open' ? 'pill-ok' : 'pill-off'}">${
          state.status.status === 'open' ? 'واتساب متصل' : 'واتساب مش متصل'
        }</span>
      </div>
      <div class="bar${pct > 85 ? ' is-high' : ''}"><i style="width:${pct}%"></i></div>
      <p class="hint" style="margin-top:8px">اترسلت ${num(d.sent)} من ${num(d.cap)} رسالة النهاردة. الحملة بتوقف لوحدها عند الحد.</p>`
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderCampaigns() {
  const el = $('#campaign-list')
  if (!state.campaigns?.length) {
    el.innerHTML =
      '<div class="card"><div class="empty"><div class="empty-title">مفيش حملات لسه</div><div class="empty-hint">اكتب رسالة من شاشة الإرسال، اختار المستلمين، واحفظها كحملة تتابع حالتها من هنا.</div></div></div>'
    return
  }
  el.innerHTML = state.campaigns
    .map((c) => {
      const [label, cls] = CAMPAIGN_STATUS[c.status] || [c.status, '']
      const pct = c.total ? Math.round((c.sent / c.total) * 100) : 0
      return `<div class="card" style="margin-bottom:8px;padding:12px 14px">
        <div class="card-head" style="margin:0 0 6px">
          <div>
            <div class="item-title">${esc(c.name)} <span class="pill ${cls}">${label}</span></div>
            <div class="item-sub ar">${num(c.total)} مستلم · ${num(c.sent)} تم · ${num(c.failed)} فشل${
              c.skipped ? ` · ${num(c.skipped)} متخطي` : ''
            }${c.scheduled_at ? ` · ${fmtTime(c.scheduled_at)}` : ''}</div>
          </div>
          <div class="item-actions">
            ${['draft', 'scheduled', 'paused'].includes(c.status) ? `<button data-act="campaign-start" data-id="${c.id}">تشغيل</button>` : ''}
            ${c.status === 'running' ? `<button data-act="campaign-pause" data-id="${c.id}">إيقاف مؤقت</button>` : ''}
            ${['running', 'paused', 'scheduled'].includes(c.status) ? `<button data-act="campaign-stop" data-id="${c.id}">إيقاف</button>` : ''}
            ${c.failed ? `<button data-act="campaign-retry" data-id="${c.id}">إعادة الفاشل</button>` : ''}
            <button data-act="campaign-open" data-id="${c.id}">التفاصيل</button>
            <button class="danger" data-act="campaign-delete" data-id="${c.id}">حذف</button>
          </div>
        </div>
        <div class="progress"><div class="progress-fill" style="width:${pct}%"></div></div>
        ${c.last_error ? `<p class="hint" style="margin-top:6px">${esc(c.last_error)}</p>` : ''}
      </div>`
    })
    .join('')
}

const CAMPAIGN_STARTABLE = ['draft', 'scheduled', 'paused']

/**
 * The preflight answers one question: can this run start right now? On a finished or running
 * campaign there is nothing to start, and its blocking lines ("WhatsApp is not connected") read as
 * if the run that already finished had failed. Those campaigns get their own outcome line instead.
 */
function campaignOutcome(campaign, counts) {
  const sent = `${count(counts.sent || 0, 'رسالة اتبعتت', 'رسالتين اتبعتوا', 'رسائل اتبعتت')}`
  if (campaign.status === 'running') return `<p class="hint">شغالة دلوقتي · ${num(counts.sent || 0)} من ${num(counts.total)} خلصوا</p>`
  if (campaign.status === 'completed')
    return `<p class="hint">خلصت${campaign.finished_at ? ` ${fmtTime(campaign.finished_at)}` : ''} · ${sent}</p>`
  if (campaign.status === 'cancelled') return `<p class="hint">اتلغت · ${sent} قبل الإلغاء</p>`
  return ''
}

async function openCampaign(id) {
  try {
    const { campaign, recipients } = await api(`/api/campaigns/${id}`)
    const [label] = CAMPAIGN_STATUS[campaign.status] || [campaign.status]
    const counts = campaign.counts || {}
    const canStart = CAMPAIGN_STARTABLE.includes(campaign.status) && (counts.pending || 0) > 0
    const pre = canStart ? await api(`/api/campaigns/${id}/preflight`).catch(() => null) : null
    // Replies are only a question once something has actually gone out.
    const replies = (counts.sent || 0) > 0 ? await api(`/api/campaigns/${id}/replies`).catch(() => null) : null
    openSheet(
      sheetShell({
        title: `${campaign.name} · ${label}`,
        body: `<p class="summary">${count(counts.total, 'مستلم', 'مستلمين', 'مستلمين', 'مستلم')} · ${num(counts.sent || 0)} تم · ${num(counts.failed || 0)} فشل${
          counts.skipped ? ` · ${num(counts.skipped)} متخطي` : ''
        } · ${num(counts.pending || 0)} متبقي</p>
          ${replies ? `<div class="camp-replies"><span>ردّوا: ${num(replies.replied)} من ${num(replies.total)}</span>${
            replies.silent
              ? `<button class="btn btn-ghost btn-sm" data-act="camp-followup" data-id="${campaign.id}">متابعة اللي مردّوش (${num(replies.silent)})</button>`
              : '<span class="hint">الكل رد</span>'
          }</div>` : ''}
          ${pre ? '<div id="camp-checks"></div>' : campaignOutcome(campaign, counts)}
          <div class="list" style="max-height:46vh;overflow:auto;margin-top:10px">${recipients
            .map((r) => {
              const [st, cls] = LOG_STATUS[r.status] || [r.status, '']
              return `<div class="item"><div class="item-body">
                <div class="item-title">${esc(r.name || '—')} <span class="pill ${cls}">${esc(st)}</span></div>
                <div class="item-sub">+${esc(r.phone)}${r.error ? ` · ${esc(r.error)}` : ''}</div>
              </div><div class="item-end"><span class="hint">${r.sent_at ? fmtTime(r.sent_at) : ''}</span></div></div>`
            })
            .join('')}</div>`,
        foot: `<button class="btn btn-ghost" data-close>إغلاق</button>`,
      }),
    )
    if (pre) renderReadiness($('#camp-checks'), pre.readiness, true)
  } catch (err) {
    toast(err.message, 'err')
  }
}

function saveCampaignSheet() {
  const message = $('#message').value
  if (!message.trim()) return toast('اكتب رسالة الأول.', 'err')
  const total = state.preview?.total || 0
  openSheet(
    sheetShell({
      title: 'حفظ كحملة',
      body: `<div class="form-grid">
          <label>اسم الحملة<input id="cmp-name" class="field" placeholder="مثال: عرض ديسمبر" /></label>
          <label>موعد التشغيل (اختياري)<input id="cmp-when" class="field" type="datetime-local" /></label>
        </div>
        <p class="summary">${num(total)} مستلم</p>
        <p class="hint">لو سبت الموعد فاضي بتتحفظ كمسودة وتشغلها بنفسك.</p>`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="cmp-save">حفظ</button>`,
    }),
  )
  $('#cmp-save').addEventListener('click', async () => {
    const when = $('#cmp-when').value
    try {
      await api('/api/campaigns', {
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
      closeSheet()
      toast(when ? 'اتجدولت الحملة.' : 'اتحفظت كمسودة.', 'ok')
      switchView('campaigns')
    } catch (err) {
      toast(err.message, 'err')
    }
  })
}

/* --------------------------------------------------------------------- log */

const LOG_STATUS = {
  pending: ['في الانتظار', ''],
  processing: ['جاري الإرسال', 'pill-warn'],
  sent: ['اتبعتت', 'pill-ok'],
  delivered: ['اتسلمت', 'pill-ok'],
  failed: ['فشلت', 'pill-off'],
  skipped: ['اتخطت', 'pill-warn'],
  cancelled: ['اتلغت', 'pill-off'],
}
const logStatusLabel = (status) => (LOG_STATUS[status] || [status, ''])[0]

/** Today, the last week, the last month, or the two dates he picks. */
function logRange() {
  const preset = $('#log-range') ? $('#log-range').value : ''
  const day = (offset) => {
    const d = new Date()
    d.setDate(d.getDate() - offset)
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  }
  if (preset === 'today') return { from: day(0), to: day(0) }
  if (preset === '7') return { from: day(6), to: day(0) }
  if (preset === '30') return { from: day(29), to: day(0) }
  if (preset === 'custom') return { from: $('#log-from').value, to: $('#log-to').value }
  return { from: '', to: '' }
}

function fillCampaignFilter(campaigns) {
  const select = $('#log-campaign')
  if (!select) return
  const current = select.value
  select.innerHTML = `<option value="">كل الحملات</option>${campaigns
    .map((c) => `<option value="${c.id}">${esc(c.name)}</option>`)
    .join('')}`
  if (current) select.value = current
}

async function loadLog() {
  if ($('#log-campaign') && $('#log-campaign').options.length <= 1) {
    try {
      const { campaigns } = await api('/api/campaigns')
      fillCampaignFilter(campaigns)
    } catch {
      /* the filter stays empty */
    }
  }
  const params = new URLSearchParams({
    q: $('#log-search').value.trim(),
    status: $('#log-status').value,
    page: state.logPage || 1,
    limit: 50,
  })
  if ($('#log-campaign').value) params.set('campaign', $('#log-campaign').value)
  const range = logRange()
  if (range.from) params.set('from', `${range.from}T00:00:00`)
  if (range.to) params.set('to', `${range.to}T23:59:59`)

  try {
    const data = await api(`/api/log?${params}`)
    state.log = data
    renderLog()
    const s = data.summary || {}
    $('#log-stats').innerHTML = [
      ['اتبعت النهاردة', num(s.todaySent), ''],
      ['فشل النهاردة', num(s.todayFailed), ''],
      ['في الانتظار', num(s.pending), ''],
    ]
      .map(([label, value, sub]) => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${value}</div><div class="stat-sub">${sub}</div></div>`)
      .join('')
    const from = data.total ? (data.page - 1) * data.limit + 1 : 0
    const to = Math.min(data.page * data.limit, data.total)
    $('#log-info').textContent = `${num(from)}–${num(to)} من ${num(data.total)}`
    $('#log-prev').disabled = data.page <= 1
    $('#log-next').disabled = to >= data.total
  } catch (err) {
    toast(err.message, 'err')
  }
}

function renderLog() {
  const rows = state.log?.rows || []
  const el = $('#log-table')
  if (!rows.length) {
    el.innerHTML = '<div class="empty">مفيش عمليات مطابقة.</div>'
    return
  }
  el.innerHTML = `<div class="list">${rows
    .map((r) => {
      const [label, cls] = LOG_STATUS[r.status] || [r.status, '']
      return `<div class="item" data-act="log-detail" data-id="${r.id}">
        <div class="item-body">
          <div class="item-title">${esc(r.name || '—')} <span class="pill ${cls}">${esc(label)}</span></div>
          <div class="item-sub">+${esc(r.phone)}${r.campaign_name ? ` · ${esc(r.campaign_name)}` : ''}</div>
          ${r.error ? `<div class="item-sub ar">${esc(r.error)}</div>` : ''}
        </div>
        <div class="item-end"><span class="hint">${fmtTime(r.sent_at || r.updated_at)}</span></div>
      </div>`
    })
    .join('')}</div>`
}

function logDetailSheet(id) {
  const row = (state.log?.rows || []).find((r) => r.id === Number(id))
  if (!row) return
  const [label, cls] = LOG_STATUS[row.status] || [row.status, '']
  openSheet(
    sheetShell({
      title: 'تفاصيل العملية',
      body: `<div class="list">
        <div class="item"><div class="item-body"><div class="item-sub ar">المستلم</div><div class="item-title">${esc(row.name || '—')}</div></div></div>
        <div class="item"><div class="item-body"><div class="item-sub ar">الرقم</div><div class="item-title" dir="ltr">+${esc(row.phone)}</div></div></div>
        <div class="item"><div class="item-body"><div class="item-sub ar">الحالة</div><div class="item-title"><span class="pill ${cls}">${esc(label)}</span></div></div></div>
        <div class="item"><div class="item-body"><div class="item-sub ar">الحملة</div><div class="item-title">${esc(row.campaign_name || 'إرسال مباشر')}</div></div></div>
        <div class="item"><div class="item-body"><div class="item-sub ar">المحاولات</div><div class="item-title">${num(row.attempts)}</div></div></div>
        <div class="item"><div class="item-body"><div class="item-sub ar">آخر تحديث</div><div class="item-title">${fmtTime(row.updated_at)}</div></div></div>
        ${row.error ? `<div class="item"><div class="item-body"><div class="item-sub ar">السبب</div><div class="item-title">${esc(row.error)}</div></div></div>` : ''}
      </div>
      ${row.rendered ? `<div class="preview">${esc(row.rendered)}</div>` : ''}
      <p class="hint" style="margin-top:10px;direction:ltr;text-align:start">${esc(row.op_id || '')}</p>`,
      foot: `<button class="btn btn-ghost" data-close>إغلاق</button>`,
    }),
  )
}

/* ----------------------------------------------------------------- account */

async function loadAccountView() {
  const active = (state.accounts || []).find((a) => a.id === state.active)
  const s = state.status || {}
  const [label] = STATUS_TEXT[s.status] || STATUS_TEXT.idle
  $('#account-card').innerHTML = active
    ? `<div class="card-head"><h2>${esc(active.label)}</h2><span class="pill ${s.status === 'open' ? 'pill-ok' : 'pill-warn'}">${esc(label)}</span></div>
      <div class="item-sub">${active.number ? `+${esc(active.number)}` : 'الرقم لسه مش معروف'}</div>
      <p class="hint" style="margin-top:6px">${active.session ? 'جلسة محفوظة على الجهاز.' : 'مفيش جلسة، امسح الكود تحت.'}</p>
      <div class="row">
        <button class="btn btn-ghost btn-sm" data-act="rename-account" data-id="${active.id}">تغيير الاسم</button>
        <button class="btn btn-ghost btn-sm" data-act="accounts">تبديل الحساب</button>
        <button class="btn btn-ghost btn-sm" data-act="logout-device">خروج من الجهاز</button>
        <button class="btn btn-ghost btn-sm" data-act="close-account">قفل الحساب</button>
      </div>`
    : '<div class="empty">مفيش حساب مفتوح.</div>'
  $('#account-sub').textContent = active?.number ? `الرقم +${active.number}` : 'الربط والبروفايل والنسخ الاحتياطي.'
  if ($('#set-max-day')) $('#set-max-day').value = state.settings.maxPerDay ?? 500
  if ($('#set-sync')) $('#set-sync').checked = state.settings.syncContacts !== false
  renderLockCard()
  renderStatus()
  // The worker card lives on this screen, so it is filled here. Without this its fields opened empty
  // even when a bot was already saved, and pressing save would have cleared the stored address.
  renderWorkerCard()
  if (s.status === 'open') loadProfile()
  loadAbout()
}

/** الإعدادات: الإرسال والقفل. The cards live in their own section now, so this fills them. */
async function loadSettingsView() {
  if ($('#set-max-day')) $('#set-max-day').value = state.settings.maxPerDay ?? 500
  if ($('#set-sync')) $('#set-sync').checked = state.settings.syncContacts !== false
  if ($('#settings-status')) $('#settings-status').textContent = ''
  renderLockCard()
  renderWorkerCard()
}

/** The optional outside bot: what is set, never the key itself. */
/* What the test button says. Each failure has one sentence that names the thing to fix, and the
   exact answer from the bot is always shown underneath so nothing has to be guessed. */
function workerTestMessage(res) {
  const raw = String(res?.raw || '').trim()
  const shown = raw ? `\n\nالرد زي ما رجع: ${raw.slice(0, 400)}` : ''
  if (res?.ok && res.hit) return `البوت رد على السؤال.\nالجواب: ${res.hit.answer}\nدرجة المطابقة: ${res.hit.score ?? 'مش مذكورة'}${shown}`
  switch (res?.reason) {
    case 'not-configured':
      return 'مفيش رابط بوت أو مفتاح محفوظ. حط الاتنين في الخانات اللي فوق واحفظ، وبعدين جرّب تاني.'
    case 'http':
      if (res.status === 401 || res.status === 403)
        return `البوت رفض المفتاح (${res.status}). المفتاح اللي في الخانة مش هو اللي متسجل عند البوت.${shown}`
      if (res.status === 404) return `مفيش مسار /api/answer على الرابط ده (404). اتأكد إن الرابط هو رابط البوت نفسه.${shown}`
      if (res.status >= 500) return `البوت وقع أو عنده مشكلة (${res.status}). جرّب تاني بعد شوية.${shown}`
      return `البوت رد بخطأ ${res.status}.${shown}`
    case 'timeout':
      return `البوت مفتحش السؤال في ${Math.round((res.timeoutMs || 4000) / 1000)} ثانية. يا إما النت بطيء، يا إما البوت واقف. جرّب تاني.`
    case 'network':
      return `مش عارف أوصل للبوت أصلاً. اتأكد إن الرابط مكتوب صح وإن فيه نت.${shown}`
    case 'not-json':
      return `البوت رد بحاجة مش JSON، فمش قادر أقرا الجواب.${shown}`
    case 'no-match':
      return `البوت شغال ورد، بس مفيش جواب مطابق للسؤال ده.${shown}`
    default:
      return `مفيش رد واضح من البوت.${shown}`
  }
}

function renderWorkerCard() {
  const w = state.settings.autoReply?.worker || {}
  if ($('#worker-url')) $('#worker-url').value = w.url || ''
  if ($('#worker-client')) $('#worker-client').value = w.clientId ?? ''
  if ($('#worker-enabled')) $('#worker-enabled').checked = !!w.enabled
  // Seconds on screen, milliseconds in the stored settings. A stored value he already chose is shown
  // as it is; a worker with no stored timeout shows the default the app actually uses.
  const timeoutField = $('#worker-timeout')
  if (timeoutField) timeoutField.value = String(Math.round((Number(w.timeoutMs) || 10000) / 1000))
  const key = $('#worker-key')
  if (key) {
    key.value = ''
    key.placeholder = w.hasKey ? 'مفتاح محفوظ. سيب المكان فاضي لو مش عايز تغيّره' : 'المفتاح، بيتحفظ على الجهاز بس'
  }
  const stateEl = $('#worker-state')
  if (stateEl) stateEl.textContent = w.enabled ? (w.hasKey ? 'شغال' : 'شغال، بس مفيش مفتاح') : 'مقفول'
}

async function loadProfile() {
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

/** A number the way a card should read it: +20 10 4058 0225, not a wall of digits. */
function prettyPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '')
  if (digits.startsWith('20') && digits.length === 12) return `+20 ${digits.slice(2, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`
  return digits ? `+${digits}` : ''
}

async function loadAbout() {
  try {
    const about = await api('/api/about')
    const html = `
      <div class="credit-card">
        <div class="credit-top">
          <span class="credit-mark"><svg viewBox="0 0 1024 1024" aria-hidden="true"><path d="M182 352 L342 712 L462 464 L582 712 L717 505" fill="none" stroke="currentColor" stroke-width="92" stroke-linejoin="miter" stroke-linecap="butt"/><path d="M842 312 L799 612 L585 473 Z" fill="currentColor"/></svg></span>
          <span class="credit-id"><span class="credit-app">Wa.Control</span><span class="credit-company">Qodra</span></span>
        </div>
        <div class="credit-who">
          <span class="credit-eyebrow">تم التطوير بواسطة</span>
          <span class="credit-name">${esc(about.credits.name)}</span>
          <span class="credit-ar">${esc(about.credits.nameAr)}</span>
        </div>
        <div class="credit-links">
          <a class="credit-phone" href="tel:${esc(about.credits.phone)}" dir="ltr">${esc(prettyPhone(about.credits.phone))}</a>
          <a class="credit-ig" href="https://instagram.com/qodra.studio" target="_blank" rel="noopener" dir="ltr">instagram.com/qodra.studio</a>
        </div>
        <div class="credit-meta">
          <span><bdi dir="ltr">© 2026 Qodra.</bdi> كل الحقوق محفوظة.</span>
          <span dir="ltr">v${esc(about.version)}</span>
        </div>
      </div>`
    if ($('#about-card')) $('#about-card').innerHTML = html
    if ($('#more-about')) $('#more-about').innerHTML = html
    if ($('#version-line')) $('#version-line').textContent = about.version
  } catch {
    /* ignore */
  }
}

async function saveSettings() {
  try {
    const maxPerDay = Math.max(50, Math.min(5000, Number($('#set-max-day').value) || 500))
    await api('/api/settings', { method: 'POST', body: { maxPerDay, syncContacts: $('#set-sync').checked } })
    state.settings = { ...state.settings, maxPerDay, syncContacts: $('#set-sync').checked }
    $('#settings-status').textContent = 'اتحفظ.'
    toast('اتحفظت الإعدادات.', 'ok')
  } catch (err) {
    $('#settings-status').textContent = err.message
  }
}

async function syncContacts() {
  const el = $('#sync-status')
  el.textContent = 'بيسحب…'
  try {
    const r = await api('/api/contacts/sync', { method: 'POST' })
    if (!r.ok) {
      el.textContent = r.reason === 'disabled' ? 'المزامنة التلقائية متوقفة.' : 'محتاج واتساب متصل.'
      return
    }
    el.textContent = `${num(r.total)} رقم · ${num(r.groupCount)} في «${r.group}»${r.skipped ? ` · ${num(r.skipped)} اتخطوا (مش أرقام)` : ''}`
    toast('اتسحبت جهات واتساب.', 'ok')
    await Promise.all([loadLookups(), loadContacts()])
  } catch (err) {
    el.textContent = err.message
  }
}

/* -------------------------------------------------------------------- more */

function renderMore() {
  const active = (state.accounts || []).find((a) => a.id === state.active)
  $('#more-sub').innerHTML = active?.number ? `<bdi dir="ltr">+${esc(active.number)}</bdi>` : '—'
  // Every screen that is not one of the four tabs has to be reachable from here, or it does not
  // exist on a phone: the auto-reply screen (and with it the knowledge base and the queue of
  // questions waiting for him) was missing from this list.
  const rows = [
    ['auto', 'الرد التلقائي', 'معلومات البوت والأسئلة المحتاجة ردك'],
    ['report', 'التقرير الأسبوعي', 'آخر ٧ أيام'],
    ['account', 'الحساب', active?.label || 'مفيش حساب'],
    ['campaigns', 'الحملات', `${num(state.campaigns?.length || 0)} حملة`],
    ['templates', 'القوالب', `${num(state.templates.length)} قالب`],
    ['groups', 'المجموعات', `${num(state.groups.length)} مجموعة`],
    ['search', 'البحث', 'في كل الرسائل'],
    ['log', 'السجل', 'كل عملية إرسال'],
    ['settings', 'الإعدادات', 'الإرسال والقفل والنسخ'],
  ]
  $('#more-list').innerHTML = rows
    .map(
      ([view, title, sub]) => `<div class="item" data-act="nav" data-view="${view}">
        <div class="item-body"><div class="item-title">${title}</div><div class="item-sub ar">${esc(sub)}</div></div>
        <span class="chevron" aria-hidden="true"></span>
      </div>`,
    )
    .join('')
  loadAbout()
}

/* ------------------------------------------------------------------ import */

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

function openImportSheet() {
  openSheet(
    sheetShell({
      title: 'استيراد من إكسل',
      body: `<div id="imp-step1">
          <label class="drop file-btn" style="display:flex;align-items:center;justify-content:center;height:92px;border:1px dashed var(--line-strong);border-radius:10px;color:var(--muted)">
            <input type="file" id="imp-file" accept=".xlsx,.csv" hidden />
            <span id="imp-label">اختار ملف .xlsx أو .csv</span>
          </label>
        </div>
        <div id="imp-step2" hidden>
          <div class="form-grid">
            <label>عمود الأسماء<select id="imp-name-col" class="field"></select></label>
            <label>عمود الأرقام<select id="imp-phone-col" class="field"></select></label>
            <label>ضيفهم في مجموعة<input id="imp-group" class="field" placeholder="اختياري" /></label>
          </div>
          <div class="row">
            <label class="check"><input type="checkbox" id="imp-vip" /> مجموعة VIP</label>
            <label class="check"><input type="checkbox" id="imp-update" /> حدّث الموجودين</label>
          </div>
          <div class="list" id="imp-table" style="margin-top:10px;max-height:220px;overflow:auto"></div>
          <p class="hint" id="imp-info"></p>
        </div>
        <div id="imp-step3" hidden>
          <div class="stats" id="imp-report"></div>
          <div class="list" id="imp-skipped" style="max-height:180px;overflow:auto"></div>
        </div>
        <div id="imp-progress" hidden style="margin-top:12px">
          <div class="progress"><span id="imp-bar-fill"></span></div>
          <div class="row" style="margin-top:6px;justify-content:space-between">
            <span class="hint" id="imp-percent">0%</span>
            <button class="btn btn-quiet btn-sm" id="imp-cancel" type="button">وقف الاستيراد</button>
          </div>
        </div>
        <div class="form-error" id="imp-error"></div>`,
      foot: `<button class="btn btn-ghost" data-close>إغلاق</button><button class="btn btn-quiet" id="imp-download" hidden>تقرير</button><button class="btn btn-primary" id="imp-run" hidden>استيراد</button>`,
    }),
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
      .map((c) => `<option value="${c.letter}">${c.letter} — ${esc(c.header || '')}${c.sample.length ? ` (${esc(c.sample[0])})` : ''}</option>`)
      .join('')
    $('#imp-name-col').innerHTML = options
    $('#imp-phone-col').innerHTML = options
    if (preview.guess.nameColumn) $('#imp-name-col').value = preview.guess.nameColumn
    if (preview.guess.phoneColumn) $('#imp-phone-col').value = preview.guess.phoneColumn
    const letters = preview.columns.map((c) => c.letter)
    $('#imp-table').innerHTML = preview.sample
      .map(
        (row) =>
          `<div class="item"><div class="item-body">${letters
            .map((l) => `<div class="item-sub ar">${esc(l)}: ${esc(row[l] || '')}</div>`)
            .join('')}</div></div>`,
      )
      .join('')
    $('#imp-info').textContent = `${num(preview.rowCount)} صف · ${preview.sheet || ''}`
    $('#imp-step2').hidden = false
    $('#imp-run').hidden = false
  }

  $('#imp-file').addEventListener('change', (event) => {
    const chosen = event.target.files?.[0]
    if (chosen) readAndPreview(chosen)
  })

  // The import runs in steps so the screen can show a real percentage and no single request has to
  // stay open for minutes: the file is uploaded and parsed once, then one slice at a time is written.
  let cancelling = false
  $('#imp-cancel').addEventListener('click', async () => {
    cancelling = true
    const jobId = $('#imp-progress').dataset.jobId
    if (jobId) api('/api/import/cancel', { method: 'POST', body: { jobId } }).catch(() => {})
    $('#imp-percent').textContent = 'بيوقف…'
  })

  const paintProgress = (percent, processed, total) => {
    const pct = Math.max(0, Math.min(100, Math.round(percent || 0)))
    const fill = $('#imp-bar-fill')
    if (fill) fill.style.width = `${pct}%`
    if ($('#imp-percent')) $('#imp-percent').textContent = total ? `${num(pct)}% · ${num(processed)} من ${num(total)}` : `${num(pct)}%`
  }

  const showReport = async () => {
    $('#imp-step1').hidden = true
    $('#imp-step2').hidden = true
    $('#imp-step3').hidden = false
    // The import is finished, so the bar and the stop button go away instead of sitting at 100% over
    // a finished report.
    $('#imp-progress').hidden = true
    $('#imp-run').hidden = true
    $('#imp-download').hidden = false
    $('#imp-report').innerHTML = [
      ['إجمالي الصفوف', report.total],
      ['جديدة', report.added],
      ['اتحدثت', report.updated || 0],
      ['مكررة', report.duplicates],
      ['غير صالحة', report.invalid],
    ]
      .map(([label, value]) => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${num(value)}</div></div>`)
      .join('')
    $('#imp-skipped').innerHTML = (report.skipped || [])
      .map((s) => `<div class="item"><div class="item-body"><div class="item-title">${esc(s.value)}</div><div class="item-sub ar">${esc(s.reason)}</div></div></div>`)
      .join('')
    await Promise.all([loadContacts(), loadLookups(), loadPicker()])
  }

  $('#imp-run').addEventListener('click', async () => {
    if (!file) return
    cancelling = false
    $('#imp-error').textContent = ''
    $('#imp-run').disabled = true
    $('#imp-progress').hidden = false
    paintProgress(0, 0, 0)
    try {
      // Parsing a large sheet on the phone takes a while, so the upload gets its own long deadline;
      // the steps after it are short.
      const started = await api('/api/import/start', {
        method: 'POST',
        timeoutMs: 180000,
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
      $('#imp-progress').dataset.jobId = started.jobId
      // He may have pressed stop while the file was still being parsed. The job id only exists now,
      // so the cancel has to be sent here, or the parsed job sits in memory with nothing using it.
      if (cancelling) {
        api('/api/import/cancel', { method: 'POST', body: { jobId: started.jobId } }).catch(() => {})
      }
      if (started.truncated) $('#imp-error').textContent = `الملف فيه صفوف أكتر من ${num(started.maxRows)}، والباقي مش هيتستورد.`
      paintProgress(0, 0, started.total)
      for (;;) {
        if (cancelling) break
        const step = await api('/api/import/step', { method: 'POST', body: { jobId: started.jobId } })
        report = { ...step, total: step.total, skipped: step.skipped || [] }
        paintProgress(step.percent, step.processed, step.rows)
        if (step.done) break
        // One paint between steps, so the bar moves instead of appearing at the end.
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (cancelling) {
        $('#imp-error').textContent = 'الاستيراد وقف. اللي دخل لحد دلوقتي متسجل.'
        $('#imp-run').disabled = false
        $('#imp-progress').hidden = true
        await Promise.all([loadContacts(), loadLookups(), loadPicker()])
        return
      }
      await showReport()
    } catch (err) {
      $('#imp-error').textContent = err.message
      $('#imp-run').disabled = false
    }
  })

  $('#imp-download').addEventListener('click', () => {
    if (!report) return
    downloadCsv(`import-report-${Date.now()}.csv`, [
      ['إجمالي الصفوف', 'جديدة', 'مكررة', 'غير صالحة'],
      [report.total, report.added, report.duplicates, report.invalid],
      [],
      ['قيمة مرفوضة', 'السبب'],
      ...(report.skipped || []).map((s) => [s.value, s.reason]),
    ])
  })
}

/* -------------------------------------------------------------- lookups */

async function loadLookups() {
  if (!state.active) return
  try {
    const [groups, tags] = await Promise.all([api('/api/groups'), api('/api/tags')])
    state.groups = groups.groups
    state.tags = tags.tags
    renderGroupSelects()
    if ($('#c-tag')) {
      const current = $('#c-tag').value
      $('#c-tag').innerHTML = `<option value="">كل الوسوم</option>${state.tags
        .map((t) => `<option value="${t.id}">${esc(t.name)}</option>`)
        .join('')}`
      if (current) $('#c-tag').value = current
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------- delegation */

document.addEventListener('click', async (event) => {
  const el = event.target.closest('[data-act]')
  if (!el) return
  // A second tap while the first is still working used to fire the same request again: two saves,
  // two sends. One action per control at a time, and the control shows it while it runs. The work
  // is awaited, so the flag clears when the action has actually finished, not when it starts.
  if (el.dataset.busy === '1') return
  const act = el.dataset.act
  const id = el.dataset.id ? Number(el.dataset.id) : null
  const busy = act !== 'nav'
  if (busy) {
    el.dataset.busy = '1'
    el.classList.add('is-busy')
    el.setAttribute('aria-busy', 'true')
  }
  try {
    await dispatchAct(el, act, id)
  } catch (err) {
    toast(err.message, 'err')
  } finally {
    if (busy) {
      delete el.dataset.busy
      el.classList.remove('is-busy')
      el.removeAttribute('aria-busy')
    }
  }
})

/** Every data-act control in the app, one switch. Resolves when the action it started is done. */
async function dispatchAct(el, act, id) {
  if (act === 'nav') return switchView(el.dataset.view)
  if (act === 'accounts') return openAccountsSheet()
  if (act === 'new-account') return newAccountSheet()
  if (act === 'open-account') return openAccount(el.dataset.id)
  if (act === 'close-account') {
    return confirmSheet({
      title: 'قفل الحساب',
      text: 'هيقفل الرقم وترجع الأداة فاضية. البيانات والجلسة بتفضل محفوظة وتقدر تفتحه تاني.',
      confirmLabel: 'قفل',
      onConfirm: async () => {
        await api('/api/accounts/close', { method: 'POST' })
        state.selected.clear()
        await refreshState()
        switchView('none')
      },
    })
  }
  if (act === 'rename-account') {
    const account = (state.accounts || []).find((a) => a.id === el.dataset.id)
    openSheet(
      sheetShell({
        title: 'اسم الحساب',
        body: `<label>الاسم<input id="acc-label" class="field" value="${esc(account?.label || '')}" /></label>`,
        foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="acc-save">حفظ</button>`,
      }),
    )
    $('#acc-save').addEventListener('click', async () => {
      await api(`/api/accounts/${el.dataset.id}`, { method: 'PATCH', body: { label: $('#acc-label').value.trim() } })
      closeSheet()
      await refreshState()
      if (state.view === 'account') loadAccountView()
      if (state.view === 'more') renderMore()
    })
    return
  }
  if (act === 'delete-account') {
    const account = (state.accounts || []).find((a) => a.id === el.dataset.id)
    return confirmSheet({
      title: 'حذف حساب',
      text: `هتحذف <b>${esc(account?.label || '')}</b> وكل بياناته: الأرقام والقوالب والحملات والسجل. مش هينفع ترجع.`,
      confirmLabel: 'حذف نهائي',
      danger: true,
      onConfirm: async () => {
        await api(`/api/accounts/${el.dataset.id}`, { method: 'DELETE' })
        await refreshState()
        switchView(state.active ? state.view : 'none')
      },
    })
  }

  /* contacts */
  if (act === 'contacts-prev') {
    if (state.page > 1) {
      state.page -= 1
      loadContacts()
    }
    return
  }
  if (act === 'contacts-next') {
    state.page += 1
    loadContacts()
    return
  }
  if (act === 'new-contact') return contactFormSheet(null)
  if (act === 'edit-contact') return contactFormSheet(state.contacts.find((c) => c.id === id))
  if (act === 'toggle-dnc') {
    const contact = state.contacts.find((c) => c.id === id)
    await api(`/api/contacts/${id}`, { method: 'PATCH', body: { dnc: !contact.dnc, dncReason: contact.dnc ? '' : 'ممنوع من الرسائل' } })
    toast(contact.dnc ? 'اتشال المنع.' : 'اتمنع من الرسائل.', 'ok')
    return loadContacts()
  }
  if (act === 'delete-contact') {
    const contact = state.contacts.find((c) => c.id === id)
    return confirmSheet({
      title: 'حذف رقم',
      text: `هتحذف <b>${esc(contact?.name || contact?.phone || '')}</b> نهائي.`,
      confirmLabel: 'حذف',
      danger: true,
      onConfirm: async () => {
        await api(`/api/contacts/${id}`, { method: 'DELETE' })
        toast('اتحذف.', 'ok')
        loadContacts()
      },
    })
  }
  if (act === 'export-menu') return exportMenu(el.dataset.kind)
  if (act === 'do-export') {
    window.location.href = el.dataset.url
    closeSheet()
    return
  }
  if (act === 'import-open') return openImportSheet()

  /* groups */
  if (act === 'create-group') {
    const name = $('#new-group-name').value.trim()
    if (!name) return toast('اكتب اسم المجموعة.', 'err')
    await api('/api/groups', { method: 'POST', body: { name, vip: $('#new-group-vip').checked } })
    $('#new-group-name').value = ''
    $('#new-group-vip').checked = false
    toast('اتعملت المجموعة.', 'ok')
    return loadGroupsView()
  }
  if (act === 'group-members') return openMembersSheet(state.groups.find((g) => g.id === id))
  if (act === 'group-vip') {
    const g = state.groups.find((x) => x.id === id)
    await api(`/api/groups/${id}`, { method: 'PATCH', body: { vip: !g.vip } })
    return loadGroupsView()
  }
  if (act === 'group-rename') {
    const g = state.groups.find((x) => x.id === id)
    openSheet(
      sheetShell({
        title: 'اسم المجموعة',
        body: `<input id="g-name" class="field" value="${esc(g?.name || '')}" />`,
        foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="g-save">حفظ</button>`,
      }),
    )
    $('#g-save').addEventListener('click', async () => {
      await api(`/api/groups/${id}`, { method: 'PATCH', body: { name: $('#g-name').value.trim() } })
      closeSheet()
      loadGroupsView()
    })
    return
  }
  if (act === 'group-delete') {
    const g = state.groups.find((x) => x.id === id)
    return confirmSheet({
      title: 'حذف المجموعة',
      text: `حذف <b>${esc(g?.name || '')}</b>؟ الأرقام نفسها مش هتتحذف.`,
      confirmLabel: 'حذف',
      danger: true,
      onConfirm: async () => {
        await api(`/api/groups/${id}`, { method: 'DELETE' })
        loadGroupsView()
      },
    })
  }

  /* templates */
  if (act === 'save-tpl') {
    const name = $('#tpl-name').value.trim()
    const body = $('#tpl-body').value
    if (!body.trim()) return toast('اكتب نص القالب.', 'err')
    if (state.editingTemplate) await api(`/api/templates/${state.editingTemplate}`, { method: 'PATCH', body: { name, body } })
    else await api('/api/templates', { method: 'POST', body: { name, body } })
    state.editingTemplate = null
    $('#tpl-name').value = ''
    $('#tpl-body').value = ''
    $('#tpl-status').textContent = 'اتحفظ على الحساب ده.'
    await loadTemplates()
    toast('اتحفظ القالب.', 'ok')
    return
  }
  if (act === 'edit-tpl') {
    const t = state.templates.find((x) => x.id === id)
    state.editingTemplate = t.id
    $('#tpl-name').value = t.name
    $('#tpl-body').value = t.body
    renderTemplates()
    return
  }
  if (act === 'tpl-cancel') {
    state.editingTemplate = null
    $('#tpl-name').value = ''
    $('#tpl-body').value = ''
    return renderTemplates()
  }
  if (act === 'delete-tpl') {
    return confirmSheet({
      title: 'حذف قالب',
      text: 'هيتحذف من الحساب ده نهائي.',
      confirmLabel: 'حذف',
      danger: true,
      onConfirm: async () => {
        await api(`/api/templates/${id}`, { method: 'DELETE' })
        loadTemplates()
      },
    })
  }
  if (act === 'use-tpl') {
    const t = state.templates.find((x) => x.id === id)
    if (!t) return
    const box = $('#message')
    const typed = box ? box.value.trim() : ''
    // A template replaces the message box. If he already wrote something else there, say what is
    // about to happen instead of throwing his words away on one tap.
    if (typed && typed !== t.body.trim()) {
      confirmSheet({
        title: 'تحط القالب بدل الرسالة؟',
        text: `الرسالة اللي كتبتها هتتشال وتتحط مكانها رسالة القالب «${t.name}».`,
        confirmLabel: 'حط القالب',
        onConfirm: async () => {
          switchView('send')
          $('#message').value = t.body
          renderPlan()
        },
      })
      return
    }
    switchView('send')
    $('#message').value = t.body
    renderPlan()
    return
  }

  /* send */
  if (act === 'target') {
    state.target = el.dataset.target
    $$('#target-seg button').forEach((b) => b.classList.toggle('is-active', b === el))
    $('#group-row').hidden = state.target !== 'group'
    $('#picker-block').hidden = state.target !== 'selected'
    const tagsRow = $('#tags-row')
    if (tagsRow) tagsRow.hidden = state.target !== 'tags'
    if (state.target === 'tags') fillAudienceTags()
    renderPlan()
    return
  }
  if (act === 'worker-save') {
    const status = $('#worker-status')
    const url = ($('#worker-url')?.value || '').trim()
    const keyInput = ($('#worker-key')?.value || '').trim()
    // Their client ids are strings, so this stays a string: coercing it to a number would send null.
    const clientId = String($('#worker-client')?.value ?? '').trim() || null
    const enabled = !!$('#worker-enabled')?.checked
    if (enabled && !url) return (status.textContent = 'اكتب عنوان البوت الأول.')
    const current = state.settings.autoReply?.worker || {}
    // Seconds on screen, clamped to what the call itself allows (1 to 15), so the field cannot store
    // a number the worker call would silently ignore.
    const secondsInput = Number(String($('#worker-timeout')?.value ?? '').trim())
    const seconds = Number.isFinite(secondsInput) && secondsInput > 0 ? Math.min(Math.max(Math.round(secondsInput), 1), 15) : Math.round((Number(current.timeoutMs) || 10000) / 1000)
    const worker = { enabled, url, clientId, timeoutMs: seconds * 1000, key: keyInput || undefined }
    try {
      const out = await api('/api/auto/config', { method: 'POST', body: { worker: { ...current, ...worker, ...(keyInput ? { key: keyInput } : {}) } } })
      state.settings = { ...state.settings, autoReply: out.config || state.settings.autoReply }
      renderWorkerCard()
      status.textContent = 'اتحفظ.'
      toast('البوت الخارجي اتحفظ.', 'ok')
    } catch (err) {
      status.textContent = err.message
    }
    return
  }
  if (act === 'worker-test') {
    const out = $('#worker-test-out')
    const question = ($('#worker-test-q')?.value || '').trim()
    if (!question) return (out.textContent = 'اكتب سؤال تجربة الأول.')
    out.textContent = 'بيسأل البوت…'
    try {
      const res = await api('/api/auto/worker/test', { method: 'POST', body: { question } })
      out.textContent = workerTestMessage(res)
    } catch (err) {
      out.textContent = `مش عارف أوصل للسيرفر: ${err.message}`
    }
    return
  }
  if (act === 'stat-go') {
    const [view, status] = String(el.dataset.target || '').split(':')
    switchView(view)
    if (view === 'log') {
      const sel = $('#log-status')
      if (sel) sel.value = status === 'failed' ? 'failed' : ''
      loadLog()
    }
    return
  }
  if (act === 'select-all') {
    // Every match on the server, not just the rows loaded: the account can hold thousands.
    const q = ($('#contact-search').value || '').trim()
    try {
      const { ids } = await api(`/api/contacts/ids?dnc=0&sort=name&q=${encodeURIComponent(q)}`)
      ids.forEach((id) => state.selected.add(id))
      renderPicker()
      renderPlan()
      toast(`اتحدد ${count(ids.length, 'رقم', 'رقمين', 'أرقام')}.`, 'ok')
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'picker-more') {
    loadPicker({ append: true })
    return
  }
  if (act === 'pick-contact') {
    const cid = Number(el.dataset.id)
    if (el.checked) state.selContacts.add(cid)
    else state.selContacts.delete(cid)
    const row = el.closest('.item')
    if (row) row.classList.toggle('is-picked', el.checked)
    renderContactsSelBar()
    return
  }
  if (act === 'pick-all') {
    try {
      const params = contactQuery()
      params.set('sort', params.get('sort') || 'name')
      const { ids } = await api(`/api/contacts/ids?${params}`)
      ids.forEach((cid) => state.selContacts.add(cid))
      renderContacts()
      toast(`اتحدد ${count(ids.length, 'رقم', 'رقمين', 'أرقام')}.`, 'ok')
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'pick-none') {
    // A tap that does nothing reads as a broken button, so an empty selection says so.
    if (!state.selContacts.size) return toast('مفيش حد محدد.', 'err')
    state.selContacts.clear()
    renderContacts()
    return
  }
  if (act === 'delete-picked') {
    return deletePickedContacts()
  }
  if (act === 'contact-chat') {
    return openThread(el.dataset.phone, el.dataset.name || '')
  }
  if (act === 'chat-open') {
    return openThread(el.dataset.phone, el.dataset.name || '')
  }
  if (act === 'chat-more') {
    return loadChats({ append: true })
  }
  if (act === 'thread-back') {
    state.threadPhone = null
    state.threadMessages = []
    return switchView('chats')
  }
  if (act === 'thread-older') {
    const oldest = state.threadMessages[state.threadMessages.length - 1]
    return oldest ? loadThread({ before: oldest.at, keep: true }) : undefined
  }
  if (act === 'thread-search') {
    const row = $('#thread-search-row')
    row.hidden = !row.hidden
    if (!row.hidden) $('#thread-search-input')?.focus()
    return
  }
  if (act === 'thread-search-clear') {
    state.threadQuery = ''
    if ($('#thread-search-input')) $('#thread-search-input').value = ''
    $('#thread-search-row').hidden = true
    return loadThread()
  }
  if (act === 'thread-export') {
    return window.open(`/api/chats/${state.threadPhone}/export?format=csv`, '_blank')
  }
  if (act === 'reply-send') {
    return sendReply()
  }
  if (act === 'auto-add') {
    const keyword = ($('#auto-keyword')?.value || '').trim()
    const reply = ($('#auto-reply')?.value || '').trim()
    if (!keyword || !reply) return toast('اكتب الكلمة والرد.', 'err')
    try {
      await api('/api/auto/rules', { method: 'POST', body: { keyword, reply } })
      $('#auto-keyword').value = ''
      $('#auto-reply').value = ''
      await loadAutoView()
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'know-add') {
    const keywords = ($('#know-keywords')?.value || '').trim()
    const answer = ($('#know-answer')?.value || '').trim()
    if (!keywords || !answer) return toast('اكتب السؤال والرد.', 'err')
    try {
      await api('/api/knowledge', { method: 'POST', body: { keywords, answer } })
      $('#know-keywords').value = ''
      $('#know-answer').value = ''
      await loadAutoView()
      toast('اتحفظت المعلومة.', 'ok')
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'know-delete') {
    try {
      await api(`/api/knowledge/${id}`, { method: 'DELETE' })
      await loadAutoView()
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'miss-teach') {
    // The question he could not answer is the best keyword he has: it is how the customer actually
    // words it. One sheet turns it into a knowledge entry and clears it from the queue.
    const body = el.dataset.body || ''
    openSheet(
      sheetShell({
        title: 'علّمها للبوت',
        body: `<p class="summary">السؤال زي ما العميل كتبه، والرد اللي هيتبعت. بعد كده البوت هيعرف يرد على أي سؤال قريب منه.</p>
          <label>السؤال<input id="teach-q" class="field" value="${esc(body)}" /></label>
          <label style="margin-top:10px">الرد<textarea id="teach-a" class="field" rows="3" placeholder="اكتب الرد اللي يتبعت"></textarea></label>
          <p class="hint" id="teach-status"></p>`,
        foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" data-act="miss-teach-save" data-id="${el.dataset.id}">احفظ</button>`,
      }),
    )
    return
  }
  if (act === 'miss-teach-save') {
    const keywords = ($('#teach-q')?.value || '').trim()
    const answer = ($('#teach-a')?.value || '').trim()
    const status = $('#teach-status')
    if (!keywords) return (status.textContent = 'اكتب السؤال.')
    if (!answer) return (status.textContent = 'اكتب الرد.')
    try {
      await api('/api/knowledge', { method: 'POST', body: { keywords, answer } })
      await api(`/api/auto/misses/${Number(el.dataset.id)}/handled`, { method: 'POST' })
      closeSheet()
      toast('اتعلمتها. هترد على الأسئلة القريبة منها.', 'ok')
      await loadAutoView()
    } catch (err) {
      status.textContent = err.message
    }
    return
  }
  if (act === 'miss-handled') {
    try {
      await api(`/api/auto/misses/${id}/handled`, { method: 'POST' })
      await loadAutoView()
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'auto-toggle' || act === 'auto-delete') {
    const rule = (state.auto?.rules || []).find((r) => r.id === id)
    if (!rule) return
    try {
      if (act === 'auto-delete') await api(`/api/auto/rules/${id}`, { method: 'DELETE' })
      else await api(`/api/auto/rules/${id}`, { method: 'PATCH', body: { enabled: !rule.enabled } })
      await loadAutoView()
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'auto-save-greeting') {
    const status = $('#auto-greeting-status')
    const greetingReply = ($('#auto-greeting')?.value || '').trim()
    const menu = ($('#auto-menu')?.value || '').trim()
    if (!greetingReply && !menu) {
      if (status) status.textContent = 'اكتب رد السلام الأول.'
      return
    }
    try {
      await api('/api/auto/config', { method: 'POST', body: { greetingReply, menu } })
      if (status) status.textContent = 'اتحفظ.'
      toast('الترحيب اتحفظ.', 'ok')
    } catch (err) {
      if (status) status.textContent = err.message
    }
    return
  }
  if (act === 'auto-save-forbidden') {
    const forbidden = ($('#auto-forbidden')?.value || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    return autoConfig({ forbidden })
  }
  if (act === 'auto-save') {
    return autoConfig({
      useHours: $('#auto-use-hours').checked,
      openFrom: $('#auto-from').value.trim(),
      openTo: $('#auto-to').value.trim(),
      closedReply: $('#auto-closed').value.trim(),
    })
  }
  if (act === 'auto-test') {
    const body = ($('#auto-test')?.value || '').trim()
    if (!body) return toast('اكتب رسالة تجربها.', 'err')
    try {
      const out = await api('/api/auto/preview', { method: 'POST', body: { body } })
      $('#auto-test-out').innerHTML =
        out.action === 'reply'
          ? `<div class="auto-test-out"><span class="pill pill-ok">هيرد</span><div class="auto-test-body">${esc(out.reply)}</div></div>`
          : `<div class="auto-test-out"><span class="pill pill-off">مش هيرد</span><div class="auto-test-body">${esc(out.note || '')}</div></div>`
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'report-export') {
    return window.open('/api/report/weekly/export', '_blank')
  }
  if (act === 'search-open') {
    return switchView('search')
  }
  if (act === 'search-more') {
    return loadSearch({ append: true })
  }
  if (act === 'slash-pick') return pickSavedReply(id)
  if (act === 'reply-to') {
    const target = (state.threadMessages || []).find((m) => m.waId === el.dataset.wa)
    if (!target) return
    state.replyTo = { waId: target.waId, body: target.body || '' }
    return renderReplyQuote()
  }
  if (act === 'reply-cancel') {
    state.replyTo = null
    return renderReplyQuote()
  }
  if (act === 'thread-pin') {
    if (!state.threadPhone) return
    const next = !state.threadPinned
    try {
      await api(`/api/chats/${state.threadPhone}/pin`, { method: 'POST', body: { pinned: next } })
      state.threadPinned = next
      renderThreadPin()
      toast(next ? 'المحادثة اتثبتت فوق.' : 'المحادثة رجعت لترتيبها.')
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'select-none') {
    state.selected.clear()
    renderPicker()
    renderPlan()
    return
  }
  if (act === 'insert-token') {
    const area = $('#message')
    const insert = el.dataset.token
    const start = area.selectionStart ?? area.value.length
    area.value = area.value.slice(0, start) + insert + area.value.slice(area.selectionEnd ?? start)
    area.focus()
    area.selectionStart = area.selectionEnd = start + insert.length
    renderPlan()
    return
  }
  if (act === 'review') return openReview({ dryRun: false })
  if (act === 'dry-run') return openReview({ dryRun: true })
  if (act === 'save-campaign') return saveCampaignSheet()
  if (act === 'stop-send') {
    await api('/api/send/stop', { method: 'POST' })
    toast('هيقف بعد الرسالة الحالية.')
    return
  }

  /* campaigns */
  if (act === 'campaign-start') {
    toast('بتبدأ…')
    await api(`/api/campaigns/${id}/start`, { method: 'POST', body: {} })
    return loadCampaigns()
  }
  if (act === 'campaign-pause') {
    await api(`/api/campaigns/${id}/pause`, { method: 'POST' })
    return loadCampaigns()
  }
  if (act === 'campaign-stop') {
    await api(`/api/campaigns/${id}/stop`, { method: 'POST' })
    return loadCampaigns()
  }
  if (act === 'campaign-retry') {
    const r = await api(`/api/campaigns/${id}/retry`, { method: 'POST' })
    toast(`اتجدول ${num(r.requeued)} للمحاولة تاني.`, 'ok')
    return loadCampaigns()
  }
  if (act === 'campaign-open') return openCampaign(id)
  if (act === 'camp-followup') {
    try {
      const data = await api(`/api/campaigns/${id}/replies`)
      const silent = data.silentPeople || []
      openSheet(
        sheetShell({
          title: 'متابعة اللي مردّوش',
          body: `<p class="summary">الحملة اتبعتت لـ${count(silent.length, 'رقم', 'رقمين', 'أرقام')} ومفيش رد منهم. المتابعة بتتحفظ كحملة مسودة، ومش بتتبعت لحد ما تفتحها وتشغّلها بنفسك.</p>
            <div class="list" style="max-height:34vh;overflow:auto;margin:10px 0">${silent
              .map(
                (r) => `<div class="item"><div class="item-body">
                  <div class="item-title">${esc(r.name || '—')}</div>
                  <div class="item-sub" style="direction:ltr;text-align:start">+${esc(r.phone)}</div>
                </div></div>`,
              )
              .join('')}</div>
            <label>رسالة المتابعة<textarea id="fu-message" class="field" rows="3" placeholder="مثال: لو محتاج أي حاجة مننا قولّي."></textarea></label>`,
          foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" data-act="camp-followup-save" data-id="${id}">احفظها كحملة</button>`,
        }),
      )
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'camp-followup-save') {
    const message = ($('#fu-message')?.value || '').trim()
    if (!message) return toast('اكتب رسالة المتابعة.', 'err')
    try {
      const out = await api(`/api/campaigns/${id}/followup`, { method: 'POST', body: { message } })
      closeSheet()
      toast(`اتحفظت حملة مسودة لـ ${count(out.recipients, 'رقم', 'رقمين', 'أرقام')}. افتحها من الحملات وشغّلها لما تكون جاهز.`, 'ok')
      loadCampaigns()
    } catch (err) {
      toast(err.message, 'err')
    }
    return
  }
  if (act === 'campaign-delete') {
    return confirmSheet({
      title: 'حذف الحملة',
      text: 'هتتحذف الحملة وسجل مستلميها.',
      confirmLabel: 'حذف',
      danger: true,
      onConfirm: async () => {
        await api(`/api/campaigns/${id}`, { method: 'DELETE' })
        loadCampaigns()
      },
    })
  }

  /* log */
  if (act === 'log-prev') {
    if ((state.logPage || 1) > 1) {
      state.logPage -= 1
      loadLog()
    }
    return
  }
  if (act === 'log-next') {
    state.logPage = (state.logPage || 1) + 1
    loadLog()
    return
  }
  if (act === 'log-detail') return logDetailSheet(id)
  if (act === 'export-log') {
    const params = new URLSearchParams({ q: $('#log-search').value.trim(), status: $('#log-status').value })
    if ($('#log-campaign').value) params.set('campaign', $('#log-campaign').value)
    const range = logRange()
    if (range.from) params.set('from', `${range.from}T00:00:00`)
    if (range.to) params.set('to', `${range.to}T23:59:59`)
    openSheet(
      sheetShell({
        title: 'تصدير السجل',
        body: `<div class="list">
          <div class="item"><div class="item-body"><div class="item-title">CSV</div></div><div class="item-end"><button class="btn btn-ghost btn-sm" data-act="do-export" data-url="/api/log/export?${params}&format=csv">تنزيل</button></div></div>
          <div class="item"><div class="item-body"><div class="item-title">Excel</div></div><div class="item-end"><button class="btn btn-ghost btn-sm" data-act="do-export" data-url="/api/log/export?${params}&format=xlsx">تنزيل</button></div></div>
          <div class="item"><div class="item-body"><div class="item-title">JSON</div></div><div class="item-end"><button class="btn btn-ghost btn-sm" data-act="do-export" data-url="/api/log/export?${params}&format=json">تنزيل</button></div></div>
        </div>`,
      }),
    )
    return
  }

  /* account */
  if (act === 'connect') {
    await api('/api/connect', { method: 'POST' })
    return refreshState()
  }
  if (act === 'pair') {
    const { code } = await api('/api/pairing-code', { method: 'POST', body: { phone: $('#pair-phone').value } })
    $('#pair-code').textContent = code
    return
  }
  if (act === 'logout-device') {
    return confirmSheet({
      title: 'خروج من الجهاز',
      text: 'هتفصل الجلسة عن الحساب ده. هتحتاج تمسح الكود تاني.',
      confirmLabel: 'خروج',
      danger: true,
      onConfirm: async () => {
        await api('/api/logout', { method: 'POST' })
        await refreshState()
      },
    })
  }
  if (act === 'remove-photo') {
    await api('/api/profile/photo', { method: 'DELETE' })
    await loadProfile()
    toast('اتشالت الصورة.', 'ok')
    return
  }
  if (act === 'preview-profile') {
    const field = el.dataset.field
    const value = field === 'name' ? $('#profile-name').value : $('#profile-about').value
    openSheet(
      sheetShell({
        title: 'معاينة',
        body: `<div class="preview">${esc(value || '(فاضي)')}</div>`,
        foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="apply-profile">حفظ</button>`,
      }),
    )
    $('#apply-profile').addEventListener('click', async () => {
      await api(`/api/profile/${field}`, { method: 'POST', body: { [field]: value } })
      closeSheet()
      toast('اتحفظ.', 'ok')
      refreshState()
    })
    return
  }
  if (act === 'preview-status') {
    const text = $('#status-body').value
    if (!text.trim() && !state.statusImage) return toast('اكتب نص أو اختار صورة.', 'err')
    openSheet(
      sheetShell({
        title: 'معاينة الستوري',
        body: `${state.statusImage ? `<img src="${state.statusImage}" alt="" style="width:100%;border-radius:10px;border:1px solid var(--line)" />` : ''}
          ${text.trim() ? `<div class="preview">${esc(text)}</div>` : ''}
          <p class="hint">الجمهور في واتساب إعداد على مستوى الحساب، مش لكل ستوري.</p>`,
        foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="do-status">نشر</button>`,
      }),
    )
    $('#do-status').addEventListener('click', async () => {
      $('#do-status').disabled = true
      try {
        await api('/api/status', { method: 'POST', body: { text, image: state.statusImage } })
        closeSheet()
        $('#status-body').value = ''
        state.statusImage = null
        $('#status-image-name').textContent = ''
        $('#status-result').textContent = 'تم النشر.'
        toast('تم النشر.', 'ok')
      } catch (err) {
        closeSheet()
        $('#status-result').textContent = `فشل النشر: ${err.message}`
      }
    })
    return
  }
  if (act === 'save-settings') return saveSettings()
  if (act === 'lock-intro-setup') return lockIntroSetup()
  if (act === 'lock-intro-skip') return skipLockIntro()
  if (act === 'lock-setup') return lockSetupSheet()
  if (act === 'lock-setup-save') return lockSetupSave()
  if (act === 'lock-off') return lockOffSheet()
  if (act === 'lock-off-save') return lockOffSave()
  if (act === 'lock-idle-save') return lockIdleSave()
  if (act === 'sync-contacts') return syncContacts()
  if (act === 'purge-invalid') return purgeInvalidContacts()
  if (act === 'backup') {
    $('#backup-status').textContent = 'بيتنزل…'
    window.location.href = '/api/backup'
    setTimeout(() => {
      $('#backup-status').textContent = 'اتنزلت.'
    }, 1500)
    return
  }
}

/* ----------------------------------------------------------- input events */

$('#contact-list').addEventListener('change', (event) => {
  const box = event.target.closest('input[type="checkbox"]')
  if (!box) return
  const id = Number(box.dataset.id)
  if (box.checked) state.selected.add(id)
  else state.selected.delete(id)
  renderPickerCount()
  renderPlan()
})

$('#chat-search').addEventListener('input', () => {
  clearTimeout(window.__chatTimer)
  window.__chatTimer = setTimeout(() => loadChats(), 250)
})
$('#thread-search-input').addEventListener('input', (event) => {
  const value = event.target.value.trim()
  clearTimeout(window.__threadSearch)
  window.__threadSearch = setTimeout(() => {
    state.threadQuery = value
    loadThread()
  }, 300)
})
$('#auto-enabled').addEventListener('change', (event) => autoConfig({ enabled: event.target.checked }))
$('#m-search').addEventListener('input', (event) => {
  const value = event.target.value.trim()
  clearTimeout(window.__msgSearch)
  window.__msgSearch = setTimeout(() => {
    if (value.length >= 2) loadSearch()
    else {
      state.searchQuery = value
      state.searchResults = []
      state.searchTotal = 0
      renderSearch()
    }
  }, 320)
})
$('#s-filter').addEventListener('change', () => {
  const groupBox = $('#s-group')
  if (groupBox) groupBox.hidden = $('#s-filter').value !== 'group'
  loadSearch()
})
$('#s-group').addEventListener('change', () => loadSearch())
$('#reply-text').addEventListener('input', (event) => {
  const area = event.target
  area.style.height = 'auto'
  area.style.height = `${Math.min(area.scrollHeight, 120)}px`
  renderReplyState()
  updateSlashMenu()
})
$('#reply-text').addEventListener('keydown', (event) => {
  // While the / list is open it owns the arrow keys and Enter, so a pick never sends by accident.
  if (slash.open) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      const n = slash.items.length
      if (n) slash.index = (slash.index + step + n) % n
    renderSlashMenu()
    const active = $('#slash-menu .slash-item.is-active')
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' })
      renderSlashMenu()
      return
    }
    if (event.key === 'Enter' && slash.items.length) {
      event.preventDefault()
      pickSavedReply(slash.items[slash.index].id)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      slash.open = false
      renderSlashMenu()
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey && !state.isMobile) {
    event.preventDefault()
    sendReply()
  }
})
$('#contact-search').addEventListener('input', () => {
  clearTimeout(window.__pickerTimer)
  window.__pickerTimer = setTimeout(() => loadPicker(), 300)
})
$('#message').addEventListener('input', renderPlan)
;['#batch-size', '#batch-pause', '#delay-min', '#delay-max'].forEach((sel) => $(sel).addEventListener('input', renderPlan))
;['#tags-include', '#tags-exclude'].forEach((sel) => {
  const el = $(sel)
  if (el) el.addEventListener('change', renderPlan)
})
$('#group-select').addEventListener('change', (event) => {
  state.groupId = event.target.value
  const group = state.groups.find((g) => g.id === Number(state.groupId))
  $('#group-count').textContent = group ? `${num(group.count)} عضو` : ''
  renderPlan()
})
$('#c-search').addEventListener('input', () => {
  state.page = 1
  clearTimeout(window.__searchTimer)
  window.__searchTimer = setTimeout(loadContacts, 250)
})
;['#c-sort', '#c-group', '#c-tag', '#c-dnc'].forEach((sel) => {
  $(sel).addEventListener('change', () => {
    state.page = 1
    loadContacts()
  })
})
$('#log-search').addEventListener('input', () => {
  state.logPage = 1
  clearTimeout(window.__logTimer)
  window.__logTimer = setTimeout(loadLog, 250)
})
$('#log-range').addEventListener('change', () => {
  $('#log-custom').hidden = $('#log-range').value !== 'custom'
  state.logPage = 1
  loadLog()
})
;['#log-status', '#log-campaign', '#log-from', '#log-to'].forEach((sel) => {
  $(sel).addEventListener('change', () => {
    state.logPage = 1
    loadLog()
  })
})

$('#image').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  state.image = await readFile(file)
  $('#attach').hidden = false
  $('#attach').textContent = `صورة مرفقة: ${file.name}`
})

$('#photo').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  const image = await readFile(file)
  openSheet(
    sheetShell({
      title: 'صورة البروفايل',
      body: `<img src="${image}" alt="" style="width:150px;height:150px;border-radius:50%;object-fit:cover;display:block;margin:0 auto;border:1px solid var(--line)" />`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" id="do-photo">حفظ</button>`,
    }),
  )
  $('#do-photo').addEventListener('click', async () => {
    try {
      await api('/api/profile/photo', { method: 'POST', body: { image } })
      closeSheet()
      await loadProfile()
      toast('اتغيرت الصورة.', 'ok')
    } catch (err) {
      closeSheet()
      $('#profile-status').textContent = `فشل: ${err.message}`
    }
  })
})

$('#status-image').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) {
    state.statusImage = null
    $('#status-image-name').textContent = ''
    return
  }
  state.statusImage = await readFile(file)
  $('#status-image-name').textContent = file.name
})

$('#restore-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  try {
    const dataUrl = await readFile(file)
    const result = await api('/api/restore', { method: 'POST', body: { file: dataUrl } })
    $('#backup-status').textContent = result.message
  } catch (err) {
    $('#backup-status').textContent = `فشل: ${err.message}`
  }
})

/* ------------------------------------------------------------------- viewport */

/* The visible height changes with the keyboard and the address bar. --vh carries it so the thread
   can size itself to what is actually on screen instead of what the layout thinks is there. */
function syncViewportHeight() {
  const vv = window.visualViewport
  const h = Math.round((vv && vv.height) || window.innerHeight || 0)
  if (h > 0) document.documentElement.style.setProperty('--vh', `${h}px`)
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncViewportHeight)
  window.visualViewport.addEventListener('scroll', syncViewportHeight)
}
window.addEventListener('resize', syncViewportHeight)
window.addEventListener('orientationchange', () => setTimeout(syncViewportHeight, 150))
syncViewportHeight()

/* ------------------------------------------------------------------- SSE */

let eventRetryMs = 3000
let eventSource = null
let eventOpenedAt = 0

function connectEvents() {
  const source = new EventSource('/api/events')
  eventSource = source
  source.onopen = () => {
    eventOpenedAt = Date.now()
    eventRetryMs = 3000
    // After a gap the screen may have missed events, so it re-reads instead of trusting what it has.
    if (state.view === 'chats') loadChats()
    if (state.view === 'thread' && state.threadPhone) loadThread({ fromEvent: true })
    refreshChatBadge()
  }
  source.onerror = () => {
    clientLog('EVENTSOURCE FAILED /api/events')
    source.close()
    // A stream that stayed up for a while is a fresh failure, so start the backoff from the bottom;
    // one that keeps dropping backs off instead of reconnecting every three seconds forever.
    const lived = eventOpenedAt ? Date.now() - eventOpenedAt : 0
    eventOpenedAt = 0
    const wait = lived > 30000 ? 3000 : Math.min(eventRetryMs, 30000)
    eventRetryMs = Math.min(eventRetryMs * 2, 30000)
    setTimeout(connectEvents, wait)
  }
  source.onmessage = (event) => {
    let payload
    try {
      payload = JSON.parse(event.data)
    } catch {
      return
    }
    if (payload.type === 'status') {
      const before = state.status.status
      state.status = { ...state.status, ...payload.data }
      renderStatus()
      if (payload.data.status === 'open' && before !== 'open') {
        refreshState()
        if (state.view === 'account') loadProfile()
        if (state.view === 'dashboard') loadDashboard()
      }
    }
    if (payload.type === 'send') renderSendState(payload.data)
    if (payload.type === 'chat') {
      refreshChatBadge()
      if (state.view === 'chats') {
        clearTimeout(window.__chatReload)
        window.__chatReload = setTimeout(() => loadChats(), 700)
      }
      if (state.view === 'thread' && payload.data?.phone === state.threadPhone) loadThread({ fromEvent: true })
    }
    if (payload.type === 'campaign' && state.view === 'campaigns') loadCampaigns()
    // A ping only proves the stream is alive; there is nothing to render.
  }
}

/* --------------------------------------------------------------- app lock */

const lockUi = { pin: '', resolve: null, busy: false, state: { enabled: false, hasPin: false, offered: true, idleMinutes: 5, pinLength: 4 }, hiddenAt: 0 }

/** How many boxes the screen draws: exactly the length of the PIN he actually saved. */
function lockLength() {
  const n = Number(lockUi.state?.pinLength)
  return n >= 4 && n <= 6 ? n : 4
}

function renderLockDots() {
  const el = $('#lock-dots')
  if (!el) return
  el.innerHTML = Array.from({ length: lockLength() }, (_, i) => `<i class="${i < lockUi.pin.length ? '' : 'dot-off'}"></i>`).join('')
}

/** Covers the screen with an opaque sheet until the PIN comes back right. */
function showLock(sub) {
  lockUi.pin = ''
  const el = $('#lock-screen')
  if (!el) return Promise.resolve()
  el.hidden = false
  $('#lock-error').textContent = ''
  $('#lock-sub').textContent = sub || 'اكتب الرقم السري.'
  renderLockDots()
  return new Promise((resolve) => {
    lockUi.resolve = resolve
  })
}

async function submitLockPin() {
  const pin = lockUi.pin
  const want = lockLength()
  // One check at a time: the pad used to fire a verify per tap, so a few taps in a row became a
  // burst of 403s that read like a lockout in the log.
  if (lockUi.busy) return
  if (pin.length !== want) {
    $('#lock-error').textContent = want === 4 ? 'الرقم 4 أرقام.' : `الرقم ${want} أرقام.`
    return
  }
  lockUi.busy = true
  try {
    await api('/api/lock/verify', { method: 'POST', body: { pin } })
    $('#lock-screen').hidden = true
    $('#lock-error').textContent = ''
    lockUi.pin = ''
    const done = lockUi.resolve
    lockUi.resolve = null
    if (done) done(true)
  } catch (err) {
    lockUi.pin = ''
    renderLockDots()
    $('#lock-error').textContent = err.message || 'الرقم غلط.'
  } finally {
    lockUi.busy = false
  }
}

function renderLockCard() {
  const s = lockUi.state
  const pill = $('#lock-pill')
  if (pill) {
    pill.textContent = s.enabled ? 'مفعّل' : 'متوقف'
    pill.className = `pill ${s.enabled ? 'pill-ok' : ''}`
  }
  if ($('#lock-setup-btn')) $('#lock-setup-btn').textContent = s.hasPin ? 'تغيير الرقم السري' : 'اختار رقم سري'
  if ($('#lock-off-btn')) $('#lock-off-btn').hidden = !s.enabled
  const idle = $('#set-lock-idle')
  if (idle && !idle.value) idle.value = s.idleMinutes ?? 5
}

async function loadLockState() {
  try {
    lockUi.state = await api('/api/lock')
  } catch {
    lockUi.state = { enabled: false, hasPin: false, idleMinutes: 5 }
  }
  if (lockUi.state.enabled) await showLock('اكتب الرقم السري.')
  renderLockCard()
}

/** The first-run offer. He can skip it, and then it never comes back on its own. */
function maybeShowLockIntro() {
  const el = $('#lock-intro')
  if (!el) return
  if (lockUi.state.enabled || lockUi.state.offered || !state.active) {
    el.hidden = true
    return
  }
  el.hidden = false
}

async function skipLockIntro() {
  const el = $('#lock-intro')
  if (el) el.hidden = true
  try {
    lockUi.state = await api('/api/lock/skip', { method: 'POST' })
  } catch {
    /* if it fails he sees the screen again next launch, which is the safe side */
  }
}

function lockIntroSetup() {
  const el = $('#lock-intro')
  if (el) el.hidden = true
  lockSetupSheet()
}

function lockSetupSheet() {
  const s = lockUi.state
  openSheet(
    sheetShell({
      title: s.hasPin ? 'تغيير الرقم السري' : 'اختار رقم سري',
      body: `<p class="summary">الرقم من 4 لـ 6 أرقام، وشاشة القفل بتظهر بعدد أرقامه بالظبط. بيتحفظ مشفّر على الجهاز، ومفيش نسخة على السيرفر، فلو نسيته مفيش طريقة نرجّعه.</p>
        ${s.hasPin ? '<label>الرقم الحالي<input id="lock-cur" class="field" type="password" inputmode="numeric" maxlength="6" autocomplete="off" /></label>' : ''}
        <label style="margin-top:10px">الرقم الجديد<input id="lock-new" class="field" type="password" inputmode="numeric" maxlength="6" autocomplete="off" /></label>
        <label style="margin-top:10px">تأكيد الرقم<input id="lock-new2" class="field" type="password" inputmode="numeric" maxlength="6" autocomplete="off" /></label>
        <p class="hint" id="lock-form-status"></p>`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" data-act="lock-setup-save">احفظ</button>`,
    }),
  )
}

async function lockSetupSave() {
  const pin = ($('#lock-new')?.value || '').trim()
  const again = ($('#lock-new2')?.value || '').trim()
  const currentPin = ($('#lock-cur')?.value || '').trim()
  const status = $('#lock-form-status')
  if (!/^\d{4,6}$/.test(pin)) return (status.textContent = 'الرقم من 4 لـ 6 أرقام.')
  if (pin !== again) return (status.textContent = 'الرقمين مش زي بعض.')
  try {
    lockUi.state = await api('/api/lock/set', { method: 'POST', body: { pin, currentPin } })
    closeSheet()
    const intro = $('#lock-intro')
    if (intro) intro.hidden = true
    renderLockCard()
    toast('القفل اتفعّل.', 'ok')
  } catch (err) {
    status.textContent = err.message
  }
}

function lockOffSheet() {
  openSheet(
    sheetShell({
      title: 'إيقاف القفل',
      body: `<p class="summary">اكتب الرقم السري عشان نوقف القفل.</p>
        <label>الرقم السري<input id="lock-off-pin" class="field" type="password" inputmode="numeric" maxlength="6" autocomplete="off" /></label>
        <p class="hint" id="lock-form-status"></p>`,
      foot: `<button class="btn btn-ghost" data-close>إلغاء</button><button class="btn btn-primary" data-act="lock-off-save">أوقف القفل</button>`,
    }),
  )
}

async function lockOffSave() {
  const pin = ($('#lock-off-pin')?.value || '').trim()
  const status = $('#lock-form-status')
  try {
    lockUi.state = await api('/api/lock/off', { method: 'POST', body: { pin } })
    closeSheet()
    renderLockCard()
    toast('القفل اتوقف.', 'ok')
  } catch (err) {
    status.textContent = err.message
  }
}

async function lockIdleSave() {
  const idleMinutes = Math.max(0, Math.min(60, Number($('#set-lock-idle').value) || 0))
  try {
    lockUi.state = await api('/api/lock/idle', { method: 'POST', body: { idleMinutes } })
    $('#lock-status').textContent = 'اتحفظ.'
    renderLockCard()
  } catch (err) {
    $('#lock-status').textContent = err.message
  }
}

/* ------------------------------------------------------------------ boot */

function detectMobile() {
  state.isMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) || window.matchMedia('(max-width: 899px)').matches
  document.documentElement.dataset.ui = state.isMobile ? 'mobile' : 'desktop'
}

async function boot() {
  detectMobile()
  await loadLockState()
  await refreshState()
  if (state.active) {
    await Promise.all([loadLookups(), loadTemplates()])
    refreshChatBadge()
    switchView('dashboard')
    maybeShowLockIntro()
  } else {
    switchView('none')
  }
  connectEvents()
  loadAbout()
}

boot()

/* ------------------------------------------------------- saved replies (/) */

const slash = { open: false, items: [], index: 0, start: 0 }

/** The "/word" being typed just before the caret, if there is one. */
function slashToken(area) {
  const upto = area.value.slice(0, area.selectionStart)
  const m = /(?:^|\s)\/([^\s/]*)$/.exec(upto)
  if (!m) return null
  return { query: m[1], start: area.selectionStart - m[0].length + (m[0].startsWith('/') ? 0 : 1) }
}

/** A saved message with the contact's own values filled in, and any leftover placeholder left visible. */
/** Arabic matching for the picker: alef and hamza forms, teh marbuta, and the diacritics people
 *  type differently all have to match, or a saved reply is "not found" for a spelling that is the
 *  same word. */
function normaliseArabic(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/\s+/g, ' ')
    .trim()
}

function fillSavedReply(body) {
  const name = state.threadName || ''
  const phone = state.threadPhone || ''
  return String(body || '')
    .replace(/\{name\}/gi, name)
    .replace(/\{phone\}/gi, phone)
}

function renderSlashMenu() {
  const menu = $('#slash-menu')
  if (!menu) return
  menu.hidden = !slash.open
  if (!slash.open) return
  if (!slash.items.length) {
    menu.innerHTML = '<div class="slash-empty">مفيش رد محفوظ بالاسم ده.</div>'
    return
  }
  menu.innerHTML = slash.items
    .map(
      (t, i) => `<button class="slash-item${i === slash.index ? ' is-active' : ''}" data-act="slash-pick" data-id="${t.id}">
        <span class="slash-name">${esc(t.name)}</span>
        <span class="slash-body">${esc(String(t.body || '').slice(0, 70))}</span>
      </button>`,
    )
    .join('')
}

function updateSlashMenu() {
  const area = $('#reply-text')
  if (!area) return
  const token = slashToken(area)
  if (!token) {
    slash.open = false
    renderSlashMenu()
    return
  }
  const q = normaliseArabic(token.query.trim())
  const all = state.templates || []
  slash.items = (q ? all.filter((t) => normaliseArabic(`${t.name} ${t.body}`).includes(q)) : all).slice(0, 6)
  // Keep the highlighted row when it is still in the list, so typing one more letter does not jump
  // the selection back to the top.
  const keep = slash.open ? slash.items[Math.min(slash.index, slash.items.length - 1)] : null
  const keptIndex = keep ? slash.items.indexOf(keep) : -1
  slash.index = keptIndex >= 0 ? keptIndex : 0
  slash.start = token.start
  slash.open = true
  renderSlashMenu()
}

/** Puts the saved message into the draft in place of the /word. It is a draft: nothing is sent. */
function pickSavedReply(id) {
  const area = $('#reply-text')
  const tpl = (state.templates || []).find((t) => t.id === Number(id))
  if (!area || !tpl) return
  const before = area.value.slice(0, slash.start)
  const after = area.value.slice(area.selectionStart)
  const text = fillSavedReply(tpl.body)
  area.value = `${before}${text}${after}`
  const caret = before.length + text.length
  area.focus()
  area.setSelectionRange(caret, caret)
  slash.open = false
  renderSlashMenu()
  area.dispatchEvent(new Event('input'))
}

/* The pad and the background timer live outside the click dispatcher. */
const lockPadEl = $('#lock-pad')
if (lockPadEl) {
  lockPadEl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lock-key]')
    if (!b) return
    const k = b.dataset.lockKey
    if (k === 'back') lockUi.pin = lockUi.pin.slice(0, -1)
    else if (k === 'ok') return submitLockPin()
    else if (lockUi.pin.length < lockLength()) lockUi.pin += k
    renderLockDots()
    $('#lock-error').textContent = ''
    // Typing the last digit opens it, the way a phone lock works. The دخول button still works too.
    if (k !== 'back' && k !== 'ok' && lockUi.pin.length === lockLength()) return submitLockPin()
  })
}

document.addEventListener('visibilitychange', () => {
  // Going to the background: ask the server to write the database to disk now. The phone's engine
  // keeps it in memory and writes on a short timer, and a suspend can land inside that window.
  if (document.visibilityState === 'hidden') {
    try {
      fetch('/api/flush', { method: 'POST', keepalive: true }).catch(() => {})
    } catch {
      /* nothing to do if the request cannot even be made */
    }
  }
  if (!lockUi.state.enabled) return
  if (document.visibilityState === 'hidden') {
    lockUi.hiddenAt = Date.now()
    return
  }
  if (!lockUi.hiddenAt) return
  const awayMinutes = (Date.now() - lockUi.hiddenAt) / 60000
  lockUi.hiddenAt = 0
  if (awayMinutes >= (Number(lockUi.state.idleMinutes) || 0)) showLock('التطبيق اتقفل. اكتب الرقم السري.')
})
