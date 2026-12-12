import ExcelJS from 'exceljs'

/**
 * Turns a spreadsheet (xlsx / csv) into rows we can show him before importing.
 * Nothing here writes to disk: the preview comes first, the import is a second call.
 */

const MAX_ROWS = 5000

function cellText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return String(value)
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'object') {
    if ('text' in value) return String(value.text ?? '').trim()
    if ('result' in value) return String(value.result ?? '').trim()
    if ('richText' in value) return value.richText.map((r) => r.text).join('').trim()
    if ('hyperlink' in value) return String(value.text || value.hyperlink || '').trim()
    if ('formula' in value) return String(value.result ?? '').trim()
  }
  return String(value).trim()
}

function columnLetter(index) {
  // 1 -> A, 26 -> Z, 27 -> AA
  let n = index
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

export async function readWorkbook(buffer) {
  const wb = new ExcelJS.Workbook()
  const ext = (arguments[1] || '').toLowerCase()
  if (ext === 'csv') {
    const { Readable } = await import('node:stream')
    const stream = Readable.from(buffer.toString('utf8'))
    const sheet = await wb.csv.read(stream)
    return [{ name: 'CSV', rows: sheet.getSheetValues().slice(1) }]
  }
  await wb.xlsx.load(buffer)
  return wb.worksheets.map((ws) => {
    const rows = []
    ws.eachRow({ includeEmpty: false }, (row) => {
      const values = []
      row.eachCell({ includeEmpty: true }, (cell) => {
        values.push(cellText(cell.value))
      })
      rows.push(values)
    })
    return { name: ws.name, rows }
  })
}

/** Normalises a phone number to digits with country code. Egyptian local numbers get 20. */
export function normalisePhone(raw, defaultCountry = '20') {
  let digits = String(raw ?? '').replace(/[^\d+]/g, '')
  if (!digits) return null
  if (digits.startsWith('+')) digits = digits.slice(1)
  if (digits.startsWith('00')) digits = digits.slice(2)
  if (!digits) return null
  if (digits.length === 11 && digits.startsWith('0')) {
    // 01xxxxxxxxx -> 201xxxxxxxxx
    return defaultCountry + digits.slice(1)
  }
  if (digits.length === 10 && digits.startsWith('1')) {
    // 1xxxxxxxxx -> 201xxxxxxxxx
    return defaultCountry + digits
  }
  if (digits.length < 8 || digits.length > 15) return null
  return digits
}

export function jidFromPhone(digits) {
  return `${digits}@s.whatsapp.net`
}

function looksLikePhone(value) {
  const digits = String(value || '').replace(/[^\d]/g, '')
  return digits.length >= 8 && digits.length <= 15 && /^[\d\s+()-]+$/.test(String(value || '').trim())
}

/**
 * Reads the sheet, guesses which column holds names and which holds numbers,
 * and returns a preview: header row, a sample of rows and the guess.
 */
export async function previewSheet(buffer, { filename = '' } = {}) {
  const ext = filename.toLowerCase().endsWith('.csv') ? 'csv' : 'xlsx'
  const sheets = await readWorkbook(buffer, ext)
  const sheet = sheets[0]
  if (!sheet || !sheet.rows.length) {
    return { sheets: sheets.map((s) => s.name), error: 'الملف فاضي أو مش مقروء.' }
  }

  const rows = sheet.rows.slice(0, MAX_ROWS)
  const first = rows[0] || []
  const headerLooksLikeData = first.some(looksLikePhone) || first.every((cell) => !cell || cell.length > 40)
  const dataRows = headerLooksLikeData ? rows : rows.slice(1)
  const header = headerLooksLikeData ? first.map((_, i) => columnLetter(i + 1)) : first

  const width = Math.max(...rows.map((r) => r.length), header.length)
  const columns = []
  for (let i = 0; i < width; i += 1) {
    const letter = columnLetter(i + 1)
    const values = dataRows.map((r) => r[i] ?? '').filter(Boolean)
    const phones = values.filter(looksLikePhone).length
    const nonEmpty = values.length
    columns.push({
      letter,
      index: i,
      header: header[i] || letter,
      sample: values.slice(0, 3),
      phoneRatio: nonEmpty ? phones / nonEmpty : 0,
    })
  }

  const phoneCol = columns.find((c) => c.phoneRatio >= 0.6) || columns.find((c) => c.phoneRatio > 0)
  const nameCol = columns.find((c) => c !== phoneCol && c.sample.some((v) => /[a-zA-Z\u0600-\u06FF]/.test(v))) || columns.find((c) => c !== phoneCol)

  const sample = dataRows.slice(0, 8).map((r) => {
    const out = {}
    columns.forEach((c) => {
      out[c.letter] = r[c.index] ?? ''
    })
    return out
  })

  return {
    sheets: sheets.map((s) => s.name),
    sheet: sheet.name,
    hasHeaderRow: !headerLooksLikeData,
    columns,
    sample,
    rowCount: dataRows.length,
    guess: {
      nameColumn: nameCol ? nameCol.letter : null,
      phoneColumn: phoneCol ? phoneCol.letter : null,
    },
    rows: dataRows,
  }
}

/**
 * Builds contact rows from the chosen columns. Column letters become the
 * placeholders he can use in the message ({A}, {B}, ...).
 */
export function buildContacts(preview, { nameColumn, phoneColumn }) {
  const rows = preview.rows || []
  const columns = preview.columns || []
  const phoneIdx = columns.find((c) => c.letter === phoneColumn)?.index
  const nameIdx = columns.find((c) => c.letter === nameColumn)?.index
  if (phoneIdx === undefined) throw new Error('اختار عمود الأرقام.')

  const out = []
  const skipped = []
  const seen = new Set()

  for (const row of rows) {
    const rawPhone = row[phoneIdx]
    const digits = normalisePhone(rawPhone)
    if (!digits) {
      if (String(rawPhone || '').trim()) skipped.push({ value: String(rawPhone), reason: 'رقم غير صالح' })
      continue
    }
    if (seen.has(digits)) continue
    seen.add(digits)
    const fields = {}
    columns.forEach((c) => {
      const value = row[c.index]
      if (value !== undefined && value !== '') fields[c.letter] = value
    })
    out.push({
      jid: jidFromPhone(digits),
      number: digits,
      name: (nameIdx !== undefined ? String(row[nameIdx] || '').trim() : '') || digits,
      fields,
    })
  }

  return { contacts: out, skipped }
}
