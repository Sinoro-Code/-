/**
 * 即庫系統 — Formula-Safe RFC 4180 CSV Exporter & Bilingual Importer
 * Zero external dependencies.
 */
'use strict';

function csvEscape(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = "'" + s;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

function exportProductsCsv(products) {
  const list = Array.isArray(products) ? products : [];
  const header = 'ID,商品編號(SKU),條碼,品名,類別,售價,成本,存量,安全庫存,單位,儲位,效期,到期預警,備註';
  const rows = ['\uFEFF' + header];

  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const stock = Number.isFinite(Number(p.stock)) ? Number(p.stock) : 0;
    const minStock = Number.isFinite(Number(p.minStock)) ? Number(p.minStock) : 5;
    const price = Number.isFinite(Number(p.price)) ? Number(p.price) : 0;
    const cost = Number.isFinite(Number(p.cost)) ? Number(p.cost) : 0;
    const expiryWarnDays =
      p.expiryWarnDays !== undefined && p.expiryWarnDays !== null && p.expiryWarnDays !== '' && Number.isFinite(Number(p.expiryWarnDays))
        ? Math.max(0, Math.floor(Number(p.expiryWarnDays)))
        : 30;
    rows.push(
      [
        csvEscape(p.id || ''),
        csvEscape(p.sku || ''),
        csvEscape(p.barcode || ''),
        csvEscape(p.name || ''),
        csvEscape(p.category || '一般商品'),
        price,
        cost,
        stock,
        minStock,
        csvEscape(p.unit || '件'),
        csvEscape(p.location || ''),
        csvEscape(p.expiryDate || ''),
        expiryWarnDays,
        csvEscape(p.spec || '')
      ].join(',')
    );
  }

  return Buffer.from(rows.join('\r\n'), 'utf8');
}

function parseCsv(text) {
  let str = String(text ?? '');
  if (str.charCodeAt(0) === 0xfeff) {
    str = str.slice(1);
  }

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inQuotes) {
      if (ch === '"') {
        if (str[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (str[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

const HEADER_ALIAS_MAP = {
  id: 'id',
  '商品id': 'id',
  '商品編號(sku)': 'sku',
  '商品編號': 'sku',
  sku: 'sku',
  '料號': 'sku',
  '條碼': 'barcode',
  '國際條碼': 'barcode',
  barcode: 'barcode',
  '品名': 'name',
  '商品名稱': 'name',
  '名稱': 'name',
  name: 'name',
  '類別': 'category',
  '分類': 'category',
  category: 'category',
  '售價': 'price',
  '價格': 'price',
  '單價': 'price',
  price: 'price',
  '成本': 'cost',
  '進價': 'cost',
  cost: 'cost',
  '存量': 'stock',
  '庫存': 'stock',
  '庫存數量': 'stock',
  stock: 'stock',
  '安全庫存': 'minStock',
  '低庫存門檻': 'minStock',
  '最低庫存': 'minStock',
  '低庫提醒': 'minStock',
  minstock: 'minStock',
  min_stock: 'minStock',
  '單位': 'unit',
  unit: 'unit',
  '儲位': 'location',
  '貨架': 'location',
  '位置': 'location',
  location: 'location',
  '效期': 'expiryDate',
  '到期日': 'expiryDate',
  '有效日期': 'expiryDate',
  expirydate: 'expiryDate',
  expiry_date: 'expiryDate',
  expiry: 'expiryDate',
  '到期預警': 'expiryWarnDays',
  '效期預警': 'expiryWarnDays',
  '效期預警天數': 'expiryWarnDays',
  expirywarndays: 'expiryWarnDays',
  expiry_warn_days: 'expiryWarnDays',
  '備註': 'spec',
  '規格': 'spec',
  '說明': 'spec',
  spec: 'spec'
};

function normalizeHeaderKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function parseNumericCell(raw, label) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^NT\$/i, '')
    .replace(/^\$/, '')
    .replace(/,/g, '')
    .trim();
  if (!cleaned) return { provided: false, value: undefined };
  const num = Number(cleaned);
  if (!Number.isFinite(num)) {
    return { provided: true, error: `${label}「${raw}」不是有效數字` };
  }
  return { provided: true, value: num };
}

function parseProductsCsv(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) {
    return { items: [], errors: [{ row: 1, error: 'CSV 內容為空' }] };
  }

  const headerRow = rows[0];
  const colFields = headerRow.map((h) => HEADER_ALIAS_MAP[normalizeHeaderKey(h)] || null);
  if (!colFields.includes('name')) {
    return {
      items: [],
      errors: [{ row: 1, error: 'CSV 標題列缺少必填欄位「品名」或「name」' }]
    };
  }

  const items = [];
  const errors = [];

  for (let rIdx = 1; rIdx < rows.length; rIdx++) {
    const cells = rows[rIdx];
    const rowNum = rIdx + 1;
    if (cells.every((c) => !String(c || '').trim())) continue;

    const record = {};
    let rowError = null;

    for (let c = 0; c < colFields.length; c++) {
      const fieldName = colFields[c];
      if (!fieldName) continue;
      const val = cells[c] !== undefined ? String(cells[c]).trim() : '';

      if (
        fieldName === 'price' ||
        fieldName === 'cost' ||
        fieldName === 'stock' ||
        fieldName === 'minStock' ||
        fieldName === 'expiryWarnDays'
      ) {
        const labels = {
          price: '售價',
          cost: '成本',
          stock: '存量',
          minStock: '安全庫存',
          expiryWarnDays: '到期預警'
        };
        const parsedNum = parseNumericCell(val, labels[fieldName]);
        if (parsedNum.error) {
          rowError = parsedNum.error;
          break;
        }
        if (parsedNum.provided) {
          record[fieldName] =
            fieldName === 'expiryWarnDays'
              ? Math.max(0, Math.floor(parsedNum.value))
              : Math.max(0, parsedNum.value);
        }
      } else if (val !== '') {
        record[fieldName] = val;
      }
    }

    if (rowError) {
      errors.push({ row: rowNum, error: rowError });
      continue;
    }

    if (!record.name) {
      errors.push({ row: rowNum, error: '品名為必填欄位' });
      continue;
    }

    items.push(record);
  }

  return { items, errors };
}

module.exports = {
  csvEscape,
  exportProductsCsv,
  parseCsv,
  parseProductsCsv
};
