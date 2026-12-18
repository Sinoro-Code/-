/**
 * 即庫系統 — Ultra-Light Storage, Binary Media & Indexed Query Engine
 * Zero external dependencies — built purely on Node.js native modules.
 *
 * Capabilities:
 * - Content-addressed SHA-256 binary media externalization (data:image/* -> data/media/<hash>.<ext>)
 * - Revision-aware O(1) Map indexes (byId, bySku, byBarcode, lowercase search blob, category counts)
 * - Lean admin row projections (omits heavy CV descriptors & full-res photo payloads)
 * - Revision-scoped response & ETag cache with pre-compressed Brotli + Gzip buffers
 * - Fixed-size 256-sample Float64Array latency ring buffer & unreffed event-loop lag monitor
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const DATA_URI_RE = /^data:image\/(webp|jpeg|jpg|png|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
const MEDIA_URL_RE = /^\/api\/media\/([a-f0-9]{16,64}\.(?:webp|jpg|jpeg|png|gif))$/i;
const MEDIA_FILE_RE = /^[a-f0-9]{16,64}\.(?:webp|jpg|jpeg|png|gif)$/i;

const MIME_BY_EXT = {
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif'
};

const mediaStatsCache = new Map();

function getMediaDir(dataDir) {
  return path.join(dataDir, 'media');
}

function invalidateMediaStats(dataDir) {
  if (dataDir) {
    const existing = mediaStatsCache.get(dataDir);
    if (existing) {
      existing.dirty = true;
    } else {
      mediaStatsCache.set(dataDir, { dirty: true, fileCount: 0, totalBytes: 0 });
    }
  }
}

function getMediaStats(dataDir) {
  if (!dataDir) return { fileCount: 0, totalBytes: 0 };
  const cached = mediaStatsCache.get(dataDir);
  if (cached && !cached.dirty) {
    return { fileCount: cached.fileCount, totalBytes: cached.totalBytes };
  }

  const mediaDir = getMediaDir(dataDir);
  let fileCount = 0;
  let totalBytes = 0;
  try {
    if (fs.existsSync(mediaDir)) {
      const entries = fs.readdirSync(mediaDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !MEDIA_FILE_RE.test(entry.name)) continue;
        try {
          const st = fs.statSync(path.join(mediaDir, entry.name));
          fileCount++;
          totalBytes += st.size;
        } catch (_) {}
      }
    }
  } catch (_) {}

  mediaStatsCache.set(dataDir, { dirty: false, fileCount, totalBytes });
  return { fileCount, totalBytes };
}

function externalizeDataUri(value, dataDir) {
  if (typeof value !== 'string' || !dataDir) return value;
  const trimmed = value.trim();
  const match = DATA_URI_RE.exec(trimmed);
  if (!match) return value;

  let ext = match[1].toLowerCase();
  if (ext === 'jpeg') ext = 'jpg';

  const base64Clean = match[2].replace(/\s+/g, '');
  if (!base64Clean) return value;
  const buf = Buffer.from(base64Clean, 'base64');
  if (!buf || buf.length === 0) return value;

  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
  const filename = `${hash}.${ext}`;
  const mediaDir = getMediaDir(dataDir);
  const targetPath = path.join(mediaDir, filename);

  if (!fs.existsSync(targetPath)) {
    fs.mkdirSync(mediaDir, { recursive: true });
    const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, targetPath);
    invalidateMediaStats(dataDir);
  } else if (!mediaStatsCache.has(dataDir)) {
    invalidateMediaStats(dataDir);
  }

  return `/api/media/${filename}`;
}

function externalizeProductMedia(product, dataDir) {
  if (!product || typeof product !== 'object' || !dataDir) return product;
  if (Array.isArray(product.photoFullSlots)) {
    product.photoFullSlots = product.photoFullSlots.map((slot) =>
      typeof slot === 'string' ? externalizeDataUri(slot, dataDir) : slot
    );
  }
  return product;
}

function hydrateDataUri(value, dataDir) {
  if (typeof value !== 'string' || !dataDir) return value;
  const match = MEDIA_URL_RE.exec(value.trim());
  if (!match) return value;

  const filename = match[1];
  const resolved = resolveMediaFile(filename, dataDir);
  if (!resolved) return value;

  try {
    if (!fs.existsSync(resolved.filePath)) return value;
    const buf = fs.readFileSync(resolved.filePath);
    return `data:${resolved.mimeType};base64,${buf.toString('base64')}`;
  } catch (_) {
    return value;
  }
}

function hydrateProductMedia(product, dataDir) {
  if (!product || typeof product !== 'object') return product;
  const copy = { ...product };
  if (Array.isArray(product.photoFullSlots)) {
    copy.photoFullSlots = product.photoFullSlots.map((slot) =>
      typeof slot === 'string' ? hydrateDataUri(slot, dataDir) : slot
    );
  }
  return copy;
}

function resolveMediaFile(filename, dataDir) {
  if (typeof filename !== 'string' || !dataDir) return null;
  if (!MEDIA_FILE_RE.test(filename)) return null;

  const mediaDir = path.resolve(getMediaDir(dataDir));
  const filePath = path.resolve(mediaDir, filename);
  if (!filePath.startsWith(mediaDir + path.sep)) return null;

  const ext = path.extname(filename).slice(1).toLowerCase();
  const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream';
  return { filePath, filename, mimeType };
}

function collectMediaRefFromValue(val, refSet) {
  if (typeof val !== 'string') return;
  const match = MEDIA_URL_RE.exec(val.trim());
  if (match) {
    refSet.add(match[1].toLowerCase());
  }
}

function collectOrphanMedia(products, dataDir) {
  if (!dataDir) {
    return { deletedFiles: 0, freedBytes: 0, remainingFiles: 0, totalBytes: 0 };
  }
  const refSet = new Set();
  if (Array.isArray(products)) {
    for (const p of products) {
      if (!p || typeof p !== 'object') continue;
      collectMediaRefFromValue(p.thumbnail, refSet);
      if (Array.isArray(p.photoFullSlots)) {
        for (const s of p.photoFullSlots) collectMediaRefFromValue(s, refSet);
      }
      if (Array.isArray(p.photoSlots)) {
        for (const s of p.photoSlots) collectMediaRefFromValue(s, refSet);
      }
    }
  }

  const mediaDir = getMediaDir(dataDir);
  let deletedFiles = 0;
  let freedBytes = 0;

  if (fs.existsSync(mediaDir)) {
    const entries = fs.readdirSync(mediaDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !MEDIA_FILE_RE.test(entry.name)) continue;
      if (!refSet.has(entry.name.toLowerCase())) {
        const target = path.join(mediaDir, entry.name);
        try {
          const st = fs.statSync(target);
          fs.unlinkSync(target);
          deletedFiles++;
          freedBytes += st.size;
        } catch (_) {}
      }
    }
  }

  invalidateMediaStats(dataDir);
  const stats = getMediaStats(dataDir);
  return {
    deletedFiles,
    freedBytes,
    remainingFiles: stats.fileCount,
    totalBytes: stats.totalBytes
  };
}

function formatLocalDayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const EXPIRY_MIN_YEAR = 2000;
const EXPIRY_MAX_YEAR = 2100;

function getDaysInMonth(year, month) {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function validateExpiryDate(expiryDate) {
  if (typeof expiryDate !== 'string') {
    return { ok: false, empty: false, reason: 'format', error: '效期格式須為 XXXX / XX / XX' };
  }
  const raw = expiryDate.trim();
  if (!raw) {
    return { ok: true, empty: true, error: '' };
  }

  const match = /^(\d{4})\s*[-/.]?\s*(\d{1,2})\s*[-/.]?\s*(\d{1,2})$/.exec(raw);
  if (!match) {
    return { ok: false, empty: false, reason: 'format', error: '效期格式須為 XXXX / XX / XX' };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < EXPIRY_MIN_YEAR || year > EXPIRY_MAX_YEAR) {
    return {
      ok: false,
      empty: false,
      reason: 'year',
      error: `效期年份不合理（須介於 ${EXPIRY_MIN_YEAR}–${EXPIRY_MAX_YEAR} 年）`
    };
  }
  if (month < 1 || month > 12) {
    return { ok: false, empty: false, reason: 'month', error: '效期月份不正確（須為 01–12 月）' };
  }
  const maxDay = getDaysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    return {
      ok: false,
      empty: false,
      reason: 'day',
      error: `${year} 年 ${month} 月僅有 ${maxDay} 天，效期日期不正確`
    };
  }

  return { ok: true, empty: false, year, month, day, error: '' };
}

function evaluateExpiry(expiryDate, warnDays = 30, nowMs = Date.now()) {
  if (typeof expiryDate !== 'string') {
    return { status: 'none', daysToExpiry: null, sortKey: Infinity };
  }
  const check = validateExpiryDate(expiryDate);
  if (!check.ok || check.empty) {
    return { status: 'none', daysToExpiry: null, sortKey: Infinity };
  }

  const expiryDt = new Date(check.year, check.month - 1, check.day);
  if (
    expiryDt.getFullYear() !== check.year ||
    expiryDt.getMonth() !== check.month - 1 ||
    expiryDt.getDate() !== check.day
  ) {
    return { status: 'none', daysToExpiry: null, sortKey: Infinity };
  }

  const nowDt = new Date(nowMs);
  const todayStart = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate()).getTime();
  const expiryStart = expiryDt.getTime();
  const daysToExpiry = Math.round((expiryStart - todayStart) / 86400000);
  const safeWarnDays = Math.max(0, Number.isFinite(Number(warnDays)) ? Number(warnDays) : 30);

  let status = 'ok';
  if (daysToExpiry < 0) {
    status = 'expired';
  } else if (daysToExpiry <= safeWarnDays) {
    status = 'soon';
  }

  return { status, daysToExpiry, sortKey: expiryStart };
}

function resolveProductWarnDays(product, fallbackWarnDays = 30) {
  const baseFallback = Math.max(0, Number.isFinite(Number(fallbackWarnDays)) ? Number(fallbackWarnDays) : 30);
  if (
    product &&
    typeof product === 'object' &&
    product.expiryWarnDays !== undefined &&
    product.expiryWarnDays !== null &&
    product.expiryWarnDays !== ''
  ) {
    const n = Number(product.expiryWarnDays);
    if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  }
  return baseFallback;
}

function safeNonNegNum(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function countProductPhotos(product) {
  if (!product || typeof product !== 'object') return 0;
  const full = Array.isArray(product.photoFullSlots) ? product.photoFullSlots : [];
  const thumbs = Array.isArray(product.photoSlots) ? product.photoSlots : [];
  const maxLen = Math.max(full.length, thumbs.length);
  let count = 0;
  for (let i = 0; i < maxLen; i++) {
    if (Boolean(full[i] || thumbs[i])) count++;
  }
  if (count === 0 && typeof product.thumbnail === 'string') {
    const t = product.thumbnail.trim();
    if (t && !t.startsWith('data:image/svg+xml')) {
      count = 1;
    }
  }
  return count;
}

function getFirstProductPhoto(product) {
  if (!product || typeof product !== 'object') return '';
  const full = Array.isArray(product.photoFullSlots) ? product.photoFullSlots : [];
  const thumbs = Array.isArray(product.photoSlots) ? product.photoSlots : [];
  const maxLen = Math.max(full.length, thumbs.length);
  for (let i = 0; i < maxLen; i++) {
    const candidate = thumbs[i] || full[i];
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && !trimmed.startsWith('data:image/svg+xml')) {
        return trimmed;
      }
    }
  }
  if (typeof product.thumbnail === 'string') {
    const fallback = product.thumbnail.trim();
    if (fallback && !fallback.startsWith('data:image/svg+xml')) {
      return fallback;
    }
  }
  return '';
}

function normalizeSearchText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

function parseSearchNumber(raw) {
  const cleaned = normalizeSearchText(raw)
    .trim()
    .replace(/^(?:nt\$|\$)\s*/i, '');
  if (!cleaned) return null;
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(cleaned)) {
    return null;
  }
  const num = Number(cleaned.replace(/,/g, ''));
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function parseAdminSearchQuery(rawQ) {
  const normalized = normalizeSearchText(rawQ).trim();
  if (!normalized) return null;
  const lower = normalized.toLowerCase();

  const priceMatch = lower.match(/^(?:價格|售價|price)\s*(?:[:=]\s*|\s+)(.+)$/);
  if (priceMatch) {
    const num = parseSearchNumber(priceMatch[1]);
    if (num !== null) {
      return { mode: 'price', num };
    }
  }

  const costMatch = lower.match(/^(?:成本|進價|cost)\s*(?:[:=]\s*|\s+)(.+)$/);
  if (costMatch) {
    const num = parseSearchNumber(costMatch[1]);
    if (num !== null) {
      return { mode: 'cost', num };
    }
  }

  const nameMatch = lower.match(/^(?:品名|名稱|name)\s*[:=]\s*(.+)$/);
  if (nameMatch) {
    const terms = nameMatch[1].trim().split(/\s+/).filter(Boolean);
    if (terms.length > 0) {
      return { mode: 'name', terms };
    }
  }

  const singleNum = parseSearchNumber(lower);
  if (singleNum !== null) {
    return { mode: 'numeric', num: singleNum, exactText: lower };
  }

  const rawTerms = lower.split(/\s+/).filter(Boolean);
  if (rawTerms.length === 1) {
    return { mode: 'name', terms: rawTerms };
  }

  return {
    mode: 'multi',
    terms: rawTerms.map((t) => ({ text: t, num: parseSearchNumber(t) }))
  };
}

class CatalogIndex {
  constructor() {
    this.byId = new Map();
    this.bySku = new Map();
    this.byBarcode = new Map();
    this.categoryById = new Map();
    this.skuById = new Map();
    this.barcodeById = new Map();
    this.nameLowerById = new Map();
    this.categories = new Map();
    this.revision = 0;
    this.dirty = false;
    this.summaryCache = new Map();
    this.responseCache = new Map();
  }

  _bumpRevision() {
    this.revision++;
    this.summaryCache.clear();
    this.responseCache.clear();
  }

  _indexProduct(p) {
    if (!p || typeof p !== 'object' || !p.id) return;
    const id = String(p.id);
    this.byId.set(id, p);

    const skuKey = typeof p.sku === 'string' && p.sku.trim() ? p.sku.trim().toLowerCase() : '';
    if (skuKey) {
      this.bySku.set(skuKey, p);
      this.skuById.set(id, skuKey);
    } else {
      this.skuById.delete(id);
    }

    const bcKey =
      typeof p.barcode === 'string' && p.barcode.trim() ? p.barcode.trim().toLowerCase() : '';
    if (bcKey) {
      this.byBarcode.set(bcKey, p);
      this.barcodeById.set(id, bcKey);
    } else {
      this.barcodeById.delete(id);
    }

    const cat = String(p.category || '一般商品').trim() || '一般商品';
    this.categoryById.set(id, cat);
    this.categories.set(cat, (this.categories.get(cat) || 0) + 1);

    this.nameLowerById.set(id, normalizeSearchText(p.name || '').trim().toLowerCase());
  }

  rebuild(products) {
    this.byId.clear();
    this.bySku.clear();
    this.byBarcode.clear();
    this.categoryById.clear();
    this.skuById.clear();
    this.barcodeById.clear();
    this.nameLowerById.clear();
    this.categories.clear();
    if (Array.isArray(products)) {
      for (const p of products) {
        this._indexProduct(p);
      }
    }
    this.dirty = false;
    this._bumpRevision();
  }

  invalidate() {
    this.dirty = true;
    this._bumpRevision();
  }

  _ensureFresh(products) {
    if (this.dirty || (Array.isArray(products) && this.byId.size !== products.length)) {
      this.rebuild(products);
    }
  }

  onProductUpsert(product, products) {
    if (!product || !product.id) {
      this.rebuild(products || []);
      return;
    }
    if (this.dirty) {
      if (Array.isArray(products)) {
        this.rebuild(products);
        return;
      }
    }
    const id = String(product.id);
    const prev = this.byId.get(id);
    if (prev) {
      const prevSkuKey = this.skuById.get(id);
      if (prevSkuKey && this.bySku.get(prevSkuKey) === prev) {
        this.bySku.delete(prevSkuKey);
      }
      const prevBcKey = this.barcodeById.get(id);
      if (prevBcKey && this.byBarcode.get(prevBcKey) === prev) {
        this.byBarcode.delete(prevBcKey);
      }
      const prevCat = this.categoryById.get(id);
      if (prevCat) {
        const nextCount = (this.categories.get(prevCat) || 0) - 1;
        if (nextCount <= 0) {
          this.categories.delete(prevCat);
        } else {
          this.categories.set(prevCat, nextCount);
        }
      }
    }

    this._indexProduct(product);
    this._bumpRevision();
  }

  onProductDelete(id, products) {
    if (!id) return;
    if (this.dirty && Array.isArray(products)) {
      this.rebuild(products);
      return;
    }
    const strId = String(id);
    const prev = this.byId.get(strId);
    if (prev) {
      this.byId.delete(strId);
      this.nameLowerById.delete(strId);
      const prevSkuKey = this.skuById.get(strId);
      if (prevSkuKey && this.bySku.get(prevSkuKey) === prev) {
        this.bySku.delete(prevSkuKey);
      }
      this.skuById.delete(strId);
      const prevBcKey = this.barcodeById.get(strId);
      if (prevBcKey && this.byBarcode.get(prevBcKey) === prev) {
        this.byBarcode.delete(prevBcKey);
      }
      this.barcodeById.delete(strId);
      const prevCat = this.categoryById.get(strId);
      this.categoryById.delete(strId);
      if (prevCat) {
        const nextCount = (this.categories.get(prevCat) || 0) - 1;
        if (nextCount <= 0) {
          this.categories.delete(prevCat);
        } else {
          this.categories.set(prevCat, nextCount);
        }
      }
    }
    this._bumpRevision();
  }

  getCategories(products) {
    if (Array.isArray(products)) {
      this._ensureFresh(products);
    }
    return Array.from(this.categories.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hant'));
  }

  findById(id) {
    return id ? this.byId.get(String(id)) || null : null;
  }

  findBySku(sku) {
    return typeof sku === 'string' && sku.trim()
      ? this.bySku.get(sku.trim().toLowerCase()) || null
      : null;
  }

  findByBarcode(barcode) {
    return typeof barcode === 'string' && barcode.trim()
      ? this.byBarcode.get(barcode.trim().toLowerCase()) || null
      : null;
  }

  toAdminRow(product, opts = {}) {
    const fallbackWarnDays = opts.warnDays !== undefined ? opts.warnDays : 30;
    const expiryWarnDays = resolveProductWarnDays(product, fallbackWarnDays);
    const includeThumb = opts.includeThumb !== false;
    const nowMs = opts.nowMs || Date.now();
    const stock = safeNonNegNum(product.stock, 0);
    const minStock = safeNonNegNum(product.minStock, 5);
    const price = safeNonNegNum(product.price, 0);
    const cost = safeNonNegNum(product.cost, 0);
    const exp = opts._expiry || evaluateExpiry(product.expiryDate, expiryWarnDays, nowMs);
    const photoCount = opts._photoCount !== undefined ? opts._photoCount : countProductPhotos(product);

    let stockStatus = 'ok';
    if (stock <= 0) {
      stockStatus = 'out';
    } else if (stock <= minStock) {
      stockStatus = 'low';
    }

    const row = {
      id: product.id,
      sku: product.sku || '',
      barcode: product.barcode || '',
      name: product.name || '',
      category: String(product.category || '一般商品').trim() || '一般商品',
      price,
      cost,
      stock,
      minStock,
      unit: product.unit || '件',
      location: product.location || '',
      spec: product.spec || '',
      expiryDate: product.expiryDate || '',
      expiryWarnDays,
      photoCount,
      descriptorCount: Array.isArray(product.descriptors) ? product.descriptors.length : 0,
      neuralCount: Array.isArray(product.neuralDescriptors) ? product.neuralDescriptors.length : 0,
      isCameraRegistered: Boolean(product.isCameraRegistered),
      createdAt: Number(product.createdAt) || 0,
      updatedAt: Number(product.updatedAt) || 0,
      stockStatus,
      expiryStatus: exp.status,
      daysToExpiry: exp.daysToExpiry
    };
    if (includeThumb) {
      row.thumbnail = getFirstProductPhoto(product);
    }
    return row;
  }

  getSummary(products, warnDays = 30, nowMs = Date.now()) {
    const list = Array.isArray(products) ? products : [];
    this._ensureFresh(list);
    const safeWarnDays = Math.max(0, Number.isFinite(Number(warnDays)) ? Number(warnDays) : 30);
    const todayKey = formatLocalDayKey(nowMs);
    const cacheKey = `${this.revision}:${safeWarnDays}:${todayKey}`;
    const hit = this.summaryCache.get(cacheKey);
    if (hit) return hit;

    let totalStockUnits = 0;
    let totalInventoryValue = 0;
    let totalInventoryCost = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;
    let expiredCount = 0;
    let expiringSoonCount = 0;
    let noPhotoCount = 0;
    let maxUpdatedAt = 0;

    for (const p of list) {
      if (!p || typeof p !== 'object') continue;
      const stock = safeNonNegNum(p.stock, 0);
      const minStock = safeNonNegNum(p.minStock, 5);
      const price = safeNonNegNum(p.price, 0);
      const cost = safeNonNegNum(p.cost, 0);
      const positiveStock = Math.max(0, stock);

      totalStockUnits += positiveStock;
      totalInventoryValue += price * positiveStock;
      totalInventoryCost += cost * positiveStock;

      if (stock <= 0) outOfStockCount++;
      if (stock <= minStock) lowStockCount++;

      const exp = evaluateExpiry(p.expiryDate, resolveProductWarnDays(p, safeWarnDays), nowMs);
      if (exp.status === 'expired') expiredCount++;
      else if (exp.status === 'soon') expiringSoonCount++;

      if (countProductPhotos(p) === 0) noPhotoCount++;
      const upd = Number(p.updatedAt) || 0;
      if (upd > maxUpdatedAt) maxUpdatedAt = upd;
    }

    const categories = this.getCategories();

    const summary = {
      totalProducts: list.length,
      totalStockUnits,
      totalInventoryValue: +totalInventoryValue.toFixed(2),
      totalInventoryCost: +totalInventoryCost.toFixed(2),
      lowStockCount,
      outOfStockCount,
      expiredCount,
      expiringSoonCount,
      expiringAlertCount: expiredCount + expiringSoonCount,
      noPhotoCount,
      categories,
      updatedAt: maxUpdatedAt,
      revision: this.revision
    };

    if (this.summaryCache.size > 16) {
      this.summaryCache.clear();
    }
    this.summaryCache.set(cacheKey, summary);
    return summary;
  }

  query(products, opts = {}) {
    const list = Array.isArray(products) ? products : [];
    this._ensureFresh(list);

    const nowMs = opts.nowMs || Date.now();
    const parsedQuery = parseAdminSearchQuery(opts.q);
    const category = String(opts.category || '').trim();
    const filter = String(opts.filter || 'all').trim() || 'all';
    const sort = String(opts.sort || 'name_asc').trim() || 'name_asc';
    const warnDays = Math.max(0, Number.isFinite(Number(opts.warnDays)) ? Number(opts.warnDays) : 30);
    const includeThumb = opts.includeThumb !== false;
    const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 50)));
    const rawPage = Math.max(1, Math.floor(Number(opts.page) || 1));

    const matched = [];
    for (const p of list) {
      if (!p || typeof p !== 'object' || !p.id) continue;

      if (category && category !== 'all') {
        const pCat = String(p.category || '一般商品').trim() || '一般商品';
        if (pCat !== category) continue;
      }

      if (parsedQuery) {
        const nameLower = this.nameLowerById.get(String(p.id)) || '';
        const pPrice = safeNonNegNum(p.price, 0);
        const pCost = safeNonNegNum(p.cost, 0);
        let qMatched = false;

        if (parsedQuery.mode === 'price') {
          qMatched = pPrice === parsedQuery.num;
        } else if (parsedQuery.mode === 'cost') {
          qMatched = pCost === parsedQuery.num;
        } else if (parsedQuery.mode === 'numeric') {
          qMatched =
            pPrice === parsedQuery.num ||
            pCost === parsedQuery.num ||
            nameLower === parsedQuery.exactText;
        } else if (parsedQuery.mode === 'name') {
          qMatched = true;
          for (const t of parsedQuery.terms) {
            if (!nameLower.includes(t)) {
              qMatched = false;
              break;
            }
          }
        } else if (parsedQuery.mode === 'multi') {
          qMatched = true;
          for (const term of parsedQuery.terms) {
            const matchesTerm =
              nameLower.includes(term.text) ||
              (term.num !== null && (pPrice === term.num || pCost === term.num));
            if (!matchesTerm) {
              qMatched = false;
              break;
            }
          }
        }

        if (!qMatched) continue;
      }

      const stock = safeNonNegNum(p.stock, 0);
      const minStock = safeNonNegNum(p.minStock, 5);
      const pWarnDays = resolveProductWarnDays(p, warnDays);
      let exp = null;
      let photoCount;

      if (filter === 'low_stock') {
        if (!(stock <= minStock)) continue;
      } else if (filter === 'out_of_stock') {
        if (!(stock <= 0)) continue;
      } else if (filter === 'expired') {
        exp = evaluateExpiry(p.expiryDate, pWarnDays, nowMs);
        if (exp.status !== 'expired') continue;
      } else if (filter === 'expiring') {
        exp = evaluateExpiry(p.expiryDate, pWarnDays, nowMs);
        if (exp.status !== 'expired' && exp.status !== 'soon') continue;
      } else if (filter === 'no_photo') {
        photoCount = countProductPhotos(p);
        if (photoCount !== 0) continue;
      }

      if (sort === 'expiry_asc' && !exp) {
        exp = evaluateExpiry(p.expiryDate, pWarnDays, nowMs);
      }

      matched.push({ p, exp, photoCount });
    }

    if (sort === 'name_asc') {
      matched.sort((a, b) => String(a.p.name || '').localeCompare(String(b.p.name || ''), 'zh-Hant'));
    } else if (sort === 'cost_desc') {
      matched.sort(
        (a, b) =>
          safeNonNegNum(b.p.cost, 0) - safeNonNegNum(a.p.cost, 0) ||
          (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0)
      );
    } else if (sort === 'cost_asc') {
      matched.sort(
        (a, b) =>
          safeNonNegNum(a.p.cost, 0) - safeNonNegNum(b.p.cost, 0) ||
          (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0)
      );
    } else if (sort === 'stock_asc') {
      matched.sort(
        (a, b) =>
          safeNonNegNum(a.p.stock, 0) - safeNonNegNum(b.p.stock, 0) ||
          (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0)
      );
    } else if (sort === 'stock_desc') {
      matched.sort(
        (a, b) =>
          safeNonNegNum(b.p.stock, 0) - safeNonNegNum(a.p.stock, 0) ||
          (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0)
      );
    } else if (sort === 'price_desc') {
      matched.sort(
        (a, b) =>
          safeNonNegNum(b.p.price, 0) - safeNonNegNum(a.p.price, 0) ||
          (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0)
      );
    } else if (sort === 'price_asc') {
      matched.sort(
        (a, b) =>
          safeNonNegNum(a.p.price, 0) - safeNonNegNum(b.p.price, 0) ||
          (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0)
      );
    } else if (sort === 'expiry_asc') {
      matched.sort((a, b) => {
        const ka = a.exp ? a.exp.sortKey : Infinity;
        const kb = b.exp ? b.exp.sortKey : Infinity;
        if (ka === kb) {
          return (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0);
        }
        return ka - kb;
      });
    } else {
      matched.sort((a, b) => (Number(b.p.updatedAt) || 0) - (Number(a.p.updatedAt) || 0));
    }

    const total = matched.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(rawPage, totalPages);
    const startIdx = (page - 1) * limit;
    const pageSlice = matched.slice(startIdx, startIdx + limit);

    const items = pageSlice.map((entry) =>
      this.toAdminRow(entry.p, {
        warnDays,
        includeThumb,
        nowMs,
        _expiry: entry.exp,
        _photoCount: entry.photoCount
      })
    );

    return {
      items,
      total,
      page,
      limit,
      totalPages,
      revision: this.revision,
      category: category || 'all',
      filter,
      sort,
      q: String(opts.q || '').trim()
    };
  }

  getCachedJsonResponse(cacheKey, builderFn) {
    const existing = this.responseCache.get(cacheKey);
    if (existing) {
      return { entry: existing, hit: true };
    }

    const payload = builderFn();
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const sha1 = crypto.createHash('sha1').update(rawBuf).digest('hex').slice(0, 8);
    const etag = `W/"rev-${this.revision}-${sha1}"`;

    let brBuf = null;
    let gzBuf = null;
    if (rawBuf.length > 512) {
      brBuf = zlib.brotliCompressSync(rawBuf, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
      });
      gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
    }

    const entry = { etag, rawBuf, brBuf, gzBuf, createdAt: Date.now() };
    if (this.responseCache.size >= 64) {
      const oldestKey = this.responseCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.responseCache.delete(oldestKey);
      }
    }
    this.responseCache.set(cacheKey, entry);
    return { entry, hit: false };
  }
}

class LatencyTracker {
  constructor() {
    this.ringSize = 256;
    this.samples = new Float64Array(this.ringSize);
    this.writeIdx = 0;
    this.sampleCount = 0;
    this.totalRequests = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.eventLoopLagMs = 0;

    let lastTick = process.hrtime.bigint();
    this._lagTimer = setInterval(() => {
      const now = process.hrtime.bigint();
      const elapsedMs = Number(now - lastTick) / 1e6;
      const lag = Math.max(0, elapsedMs - 1000);
      this.eventLoopLagMs = +(this.eventLoopLagMs * 0.7 + lag * 0.3).toFixed(2);
      lastTick = now;
    }, 1000);
    if (typeof this._lagTimer.unref === 'function') {
      this._lagTimer.unref();
    }
  }

  record(durationMs, cacheState) {
    const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.samples[this.writeIdx] = safeMs;
    this.writeIdx = (this.writeIdx + 1) % this.ringSize;
    if (this.sampleCount < this.ringSize) {
      this.sampleCount++;
    }
    this.totalRequests++;
    if (cacheState === true || cacheState === 'hit') {
      this.cacheHits++;
    } else if (cacheState === 'miss') {
      this.cacheMisses++;
    }
  }

  snapshot() {
    const count = this.sampleCount;
    let avgMs = 0;
    let p50Ms = 0;
    let p95Ms = 0;
    let maxMs = 0;

    if (count > 0) {
      const active = Array.from(this.samples.subarray(0, count));
      let sum = 0;
      for (let i = 0; i < count; i++) {
        sum += active[i];
        if (active[i] > maxMs) maxMs = active[i];
      }
      avgMs = +(sum / count).toFixed(3);
      active.sort((a, b) => a - b);
      p50Ms = +active[Math.floor((count - 1) * 0.5)].toFixed(3);
      p95Ms = +active[Math.floor((count - 1) * 0.95)].toFixed(3);
      maxMs = +maxMs.toFixed(3);
    }

    const totalCacheLookups = this.cacheHits + this.cacheMisses;
    const cacheHitRate =
      totalCacheLookups > 0 ? +((this.cacheHits / totalCacheLookups) * 100).toFixed(1) : 0;

    return {
      avgMs,
      p50Ms,
      p95Ms,
      maxMs,
      totalRequests: this.totalRequests,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      cacheHitRate,
      eventLoopLagMs: this.eventLoopLagMs
    };
  }
}

module.exports = {
  DATA_URI_RE,
  MEDIA_URL_RE,
  MEDIA_FILE_RE,
  externalizeDataUri,
  externalizeProductMedia,
  hydrateDataUri,
  hydrateProductMedia,
  resolveMediaFile,
  getMediaDir,
  getMediaStats,
  invalidateMediaStats,
  collectOrphanMedia,
  EXPIRY_MIN_YEAR,
  EXPIRY_MAX_YEAR,
  getDaysInMonth,
  validateExpiryDate,
  evaluateExpiry,
  resolveProductWarnDays,
  countProductPhotos,
  getFirstProductPhoto,
  CatalogIndex,
  LatencyTracker
};
