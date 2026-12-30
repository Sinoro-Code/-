/**
 * VisionPOS Ultra-Light Real-Time Server
 * Zero external dependencies — built purely on Node.js native http, fs, and crypto modules
 * for minimum memory footprint (<18MB RSS), sub-millisecond latency, and maximum energy efficiency.
 *
 * Features:
 * - Server-Sent Events (SSE) real-time push (<1ms broadcast across all phones, tablets, PCs, and CCTV nodes)
 * - Atomic non-blocking persistence to data/store.json
 * - REST API for Products (with CCVD-144 visual descriptors), Inventory adjustments, and POS Orders
 * - Static file server with gzip/cache headers & CORS support for IP cameras
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const {
  externalizeDataUri,
  externalizeProductMedia,
  hydrateProductMedia,
  resolveMediaFile,
  getMediaStats,
  collectOrphanMedia,
  getFirstProductPhoto,
  validateExpiryDate,
  CatalogIndex,
  LatencyTracker
} = require('./lib/storage-engine');
const adminAuth = require('./lib/admin-auth');
const csvUtils = require('./lib/csv-utils');
const { GDriveSync } = require('./lib/gdrive-sync');

const APP_VERSION = '3.9.0';
const HOST = process.env.HOST || '0.0.0.0';
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.VISIONPOS_DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'store.json');
const DB_BACKUP_FILE = DB_FILE + '.bak';
const MAX_SSE_CLIENTS = Math.max(1, Number(process.env.VISIONPOS_MAX_SSE_CLIENTS) || 64);

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer'
};

const DEFAULT_APK_ORIGIN = 'https://visionpos.local';

function getAllowedCorsOrigins() {
  const raw = String(process.env.VISIONPOS_CORS_ORIGIN || '').trim();
  if (!raw || raw === '*') {
    return ['*'];
  }
  const origins = raw
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (process.env.VISIONPOS_ALLOW_APK_ORIGIN !== 'false' && !origins.includes(DEFAULT_APK_ORIGIN)) {
    origins.push(DEFAULT_APK_ORIGIN);
  }
  return origins;
}

function getCorsOrigin(req) {
  const allowed = getAllowedCorsOrigins();
  if (allowed.includes('*')) {
    return '*';
  }
  const reqOrigin = req && req.headers && typeof req.headers.origin === 'string'
    ? req.headers.origin.trim().replace(/\/+$/, '')
    : '';
  if (reqOrigin && allowed.includes(reqOrigin)) {
    return reqOrigin;
  }
  return allowed[0] || '*';
}

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function stripRuntimeCacheFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const clean = {};
  for (const key of Object.keys(obj)) {
    if (!key.startsWith('_')) {
      clean[key] = obj[key];
    }
  }
  return clean;
}

function hasFiniteNumber(val) {
  return val !== undefined && val !== null && val !== '' && Number.isFinite(Number(val));
}

function tryParseStoreFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.products)) {
      return null;
    }
    parsed.products = parsed.products
      .filter((p) => p && typeof p === 'object')
      .map(stripRuntimeCacheFields);
    parsed.orders = Array.isArray(parsed.orders) ? parsed.orders : [];
    parsed.deviceNodes = parsed.deviceNodes && typeof parsed.deviceNodes === 'object' ? parsed.deviceNodes : {};
    return parsed;
  } catch (_) {
    return null;
  }
}

// Default initial state (populated with seed products on first load from client if empty)
let store = {
  version: 2,
  updatedAt: Date.now(),
  products: [],
  orders: [],
  deviceNodes: {}
};

if (fs.existsSync(DB_FILE)) {
  const primaryStore = tryParseStoreFile(DB_FILE);
  if (primaryStore) {
    store = primaryStore;
  } else {
    try {
      fs.copyFileSync(DB_FILE, DB_FILE + '.corrupt.' + Date.now());
    } catch (_) {}
    const backupStore = tryParseStoreFile(DB_BACKUP_FILE);
    if (backupStore) {
      store = backupStore;
      console.error('[VisionPOS] Corrupted store.json detected; recovered from backup file.');
    } else {
      console.error('[VisionPOS] Failed to parse existing store.json, starting fresh.');
    }
  }
} else if (fs.existsSync(DB_BACKUP_FILE)) {
  const backupStore = tryParseStoreFile(DB_BACKUP_FILE);
  if (backupStore) {
    store = backupStore;
    console.error('[VisionPOS] Restored store from backup file.');
  }
}

for (const p of store.products) {
  externalizeProductMedia(p, DATA_DIR);
}

const catalogIndex = new CatalogIndex();
catalogIndex.rebuild(store.products);
const latencyTracker = new LatencyTracker();

// Serialized debounced async disk write with rolling .bak backup to avoid data loss on crashes
let saveTimer = null;
let isWritingDisk = false;
let writeQueued = false;

function flushDiskWrite() {
  if (isWritingDisk) {
    writeQueued = true;
    return;
  }
  isWritingDisk = true;
  writeQueued = false;
  const payloadStr = JSON.stringify(store);
  const tmpFile = DB_FILE + '.tmp';
  fs.writeFile(tmpFile, payloadStr, 'utf8', (err) => {
    if (err) {
      console.error('[VisionPOS] Failed to write store.json.tmp:', err.message);
      isWritingDisk = false;
      if (writeQueued) flushDiskWrite();
      return;
    }
    fs.copyFile(DB_FILE, DB_BACKUP_FILE, () => {
      fs.rename(tmpFile, DB_FILE, (renameErr) => {
        if (renameErr) {
          console.error('[VisionPOS] Failed to rename store.json.tmp:', renameErr.message);
        }
        isWritingDisk = false;
        if (writeQueued) flushDiskWrite();
      });
    });
  });
}

function flushDiskWriteSync() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    catalogIndex.rebuild(store.products);
    const payloadStr = JSON.stringify(store);
    const tmpFile = DB_FILE + '.tmp';
    fs.writeFileSync(tmpFile, payloadStr, 'utf8');
    try {
      fs.copyFileSync(DB_FILE, DB_BACKUP_FILE);
    } catch (_) {}
    fs.renameSync(tmpFile, DB_FILE);
  } catch (err) {
    console.error('[VisionPOS] Failed synchronous store flush:', err.message);
  }
}

function scheduleSave() {
  store.updatedAt = Date.now();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushDiskWrite();
  }, 150);
  if (typeof saveTimer.unref === 'function') {
    saveTimer.unref();
  }
}

function getLocalDayKey(ts = Date.now()) {
  const d = new Date(ts);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function appendOrderJsonl(order) {
  try {
    const dayKey = getLocalDayKey(order.createdAt || Date.now());
    const logPath = path.join(DATA_DIR, `orders-${dayKey}.jsonl`);
    fs.appendFile(logPath, JSON.stringify(order) + '\n', 'utf8', () => {});
  } catch (_) {}
}

function checkAdminAuth(req) {
  return adminAuth.isAuthenticated(req).ok;
}

function buildBackupSnapshot() {
  return {
    ok: true,
    schemaVersion: 2,
    version: APP_VERSION,
    exportedAt: Date.now(),
    updatedAt: store.updatedAt,
    products: store.products.map((p) => hydrateProductMedia(p, DATA_DIR)),
    orders: store.orders
  };
}

function normalizeCategory(val, fallback = '一般商品') {
  return String(val || '').trim() || fallback;
}

// Active SSE Clients for instant cross-device synchronization
const sseClients = new Set();

function buildLiteSyncPayload(extra = {}) {
  return {
    lite: true,
    revision: catalogIndex.revision,
    categories: catalogIndex.getCategories(store.products),
    ...extra
  };
}

function broadcastEvent(type, payload, litePayload) {
  let fullMessage = null;
  let liteMessage = null;
  const ts = Date.now();
  for (const res of sseClients) {
    try {
      const useLite = Boolean(res._isLiteStream && litePayload !== undefined);
      if (useLite) {
        if (liteMessage === null) {
          liteMessage = `event: ${type}\ndata: ${JSON.stringify({
            type,
            timestamp: ts,
            payload: litePayload
          })}\n\n`;
        }
        res.write(liteMessage);
      } else {
        if (fullMessage === null) {
          fullMessage = `event: ${type}\ndata: ${JSON.stringify({
            type,
            timestamp: ts,
            payload
          })}\n\n`;
        }
        res.write(fullMessage);
      }
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

const gdriveSync = new GDriveSync(DATA_DIR, {
  buildSnapshot: buildBackupSnapshot,
  onStatusChange: (status) => {
    broadcastEvent('gdrive_status', { gdrive: status });
  }
});
gdriveSync.restartAutoSyncTimer(() => store.updatedAt);

// Heartbeat every 25s to keep SSE connections alive with minimal network traffic
const sseHeartbeatTimer = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n');
    } catch (_) {
      sseClients.delete(res);
    }
  }
}, 25000);
sseHeartbeatTimer.unref();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.apk': 'application/vnd.android.package-archive',
  '.ico': 'image/x-icon'
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.svg', '.csv']);
const staticAssetCache = new Map();

function recordRequestTiming(req, headers, cacheState = null) {
  if (!req || !req._startNs) return 0;
  const durMs = +(Number(process.hrtime.bigint() - req._startNs) / 1e6).toFixed(3);
  if (headers) {
    headers['Server-Timing'] = `app;dur=${durMs.toFixed(2)}`;
  }
  latencyTracker.record(durMs, cacheState);
  return durMs;
}

function sendJSON(res, statusCode, data, extraHeaders = null, cacheState = null) {
  const rawBuf = Buffer.from(JSON.stringify(data), 'utf8');
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Vary': 'Origin, Accept-Encoding',
    'Access-Control-Allow-Origin': getCorsOrigin(res.req),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin',
    ...(extraHeaders || {})
  };
  recordRequestTiming(res.req, headers, cacheState);

  const acceptEnc = (res.req && res.req.headers && res.req.headers['accept-encoding']) || '';
  if (rawBuf.length > 1024) {
    if (acceptEnc.includes('br')) {
      const br = zlib.brotliCompressSync(rawBuf, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
      });
      headers['Content-Encoding'] = 'br';
      headers['Content-Length'] = br.length;
      res.writeHead(statusCode, headers);
      res.end(br);
      return;
    }
    if (acceptEnc.includes('gzip')) {
      const gz = zlib.gzipSync(rawBuf, { level: 6 });
      headers['Content-Encoding'] = 'gzip';
      headers['Content-Length'] = gz.length;
      res.writeHead(statusCode, headers);
      res.end(gz);
      return;
    }
  }

  headers['Content-Length'] = rawBuf.length;
  res.writeHead(statusCode, headers);
  res.end(rawBuf);
}

function sendCachedJsonEntry(req, res, entry, cacheHit) {
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'ETag': entry.etag,
    'Vary': 'Origin, Accept-Encoding',
    'X-Cache': cacheHit ? 'HIT' : 'MISS',
    'Access-Control-Allow-Origin': getCorsOrigin(req),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin'
  };

  if (req.headers['if-none-match'] === entry.etag) {
    recordRequestTiming(req, headers, 'hit');
    headers['X-Cache'] = 'HIT';
    res.writeHead(304, headers);
    res.end();
    return;
  }

  recordRequestTiming(req, headers, cacheHit ? 'hit' : 'miss');
  const acceptEnc = (req.headers && req.headers['accept-encoding']) || '';
  if (entry.brBuf && acceptEnc.includes('br')) {
    headers['Content-Encoding'] = 'br';
    headers['Content-Length'] = entry.brBuf.length;
    res.writeHead(200, headers);
    res.end(entry.brBuf);
    return;
  }
  if (entry.gzBuf && acceptEnc.includes('gzip')) {
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = entry.gzBuf.length;
    res.writeHead(200, headers);
    res.end(entry.gzBuf);
    return;
  }

  headers['Content-Length'] = entry.rawBuf.length;
  res.writeHead(200, headers);
  res.end(entry.rawBuf);
}

function sendError(res, err, fallbackStatus = 400) {
  const status = err && Number.isInteger(err.statusCode) ? err.statusCode : fallbackStatus;
  return sendJSON(res, status, { ok: false, error: (err && err.message) || 'Request failed' });
}

function parseRawBody(req) {
  return new Promise((resolve, reject) => {
    const maxBytes = Math.max(1024, Number(process.env.VISIONPOS_MAX_BODY_BYTES) || 8 * 1024 * 1024);
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function parseBody(req) {
  const str = await parseRawBody(req);
  try {
    return str ? JSON.parse(str) : {};
  } catch (e) {
    e.statusCode = 400;
    throw e;
  }
}

const server = http.createServer(async (req, res) => {
  req._startNs = process.hrtime.bigint();
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...SECURITY_HEADERS,
      'Vary': 'Origin',
      'Access-Control-Allow-Origin': getCorsOrigin(req),
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin'
    });
    res.end();
    return;
  }

  // 1. Server-Sent Events (SSE) Real-Time Stream
  if (pathname === '/api/events' && req.method === 'GET') {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      return sendJSON(res, 503, { ok: false, error: '連線裝置數已達上限' });
    }
    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
    const deviceId = urlObj.searchParams.get('deviceId') || ('node-' + crypto.randomBytes(3).toString('hex'));
    const deviceType = urlObj.searchParams.get('deviceType') || 'Unknown Device';

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Vary': 'Origin',
      'Access-Control-Allow-Origin': getCorsOrigin(req)
    });

    store.deviceNodes[deviceId] = {
      id: deviceId,
      deviceType,
      connectedAt: Date.now(),
      lastSeen: Date.now()
    };

    sseClients.add(res);

    // Send initial state snapshot immediately on connect (include live categories for lite=1 admin console)
    const isLiteStream = urlObj.searchParams.get('lite') === '1';
    res._isLiteStream = isLiteStream;
    const initPayload = isLiteStream
      ? buildLiteSyncPayload({
          connectedClients: sseClients.size,
          deviceNodes: Object.values(store.deviceNodes)
        })
      : {
          products: store.products,
          orders: store.orders.slice(0, 50),
          connectedClients: sseClients.size,
          deviceNodes: Object.values(store.deviceNodes)
        };
    res.write(`event: init\ndata: ${JSON.stringify({
      type: 'init',
      timestamp: Date.now(),
      payload: initPayload
    })}\n\n`);

    broadcastEvent('devices_updated', {
      connectedClients: sseClients.size,
      deviceNodes: Object.values(store.deviceNodes)
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      sseClients.delete(res);
      delete store.deviceNodes[deviceId];
      broadcastEvent('devices_updated', {
        connectedClients: sseClients.size,
        deviceNodes: Object.values(store.deviceNodes)
      });
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    return;
  }

  // 2. REST API: Full State & Telemetry
  if (pathname === '/api/state' && req.method === 'GET') {
    const mem = process.memoryUsage();
    return sendJSON(res, 200, {
      ok: true,
      updatedAt: store.updatedAt,
      products: store.products,
      orders: store.orders.slice(0, 50),
      connectedClients: sseClients.size,
      serverTelemetry: {
        rssMB: +(mem.rss / 1048576).toFixed(2),
        heapUsedMB: +(mem.heapUsed / 1048576).toFixed(2),
        uptimeSec: Math.floor(process.uptime())
      }
    });
  }

  // 3. Seed or Sync Initial Products (if store is empty or upgrading descriptorVersion)
  if (pathname === '/api/seed' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      if ((body.force || store.products.length > 0) && !checkAdminAuth(req)) {
        return sendJSON(res, 403, { ok: false, error: '需要管理員權限 PIN 碼' });
      }
      if ((store.products.length === 0 || body.force) && Array.isArray(body.products) && body.products.length > 0) {
        store.products = body.products
          .filter((p) => p && typeof p === 'object' && p.name)
          .map(stripRuntimeCacheFields)
          .map((p) => externalizeProductMedia(p, DATA_DIR));
        store.version = 2;
        catalogIndex.rebuild(store.products);
        scheduleSave();
        broadcastEvent('products_synced', { products: store.products }, buildLiteSyncPayload());
      }
      return sendJSON(res, 200, { ok: true, products: store.products });
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  // 4. Create or Update Product (Camera Photo Registration)
  if (pathname === '/api/products' && req.method === 'POST') {
    try {
      const product = stripRuntimeCacheFields(await parseBody(req));
      if (!product.name) {
        return sendJSON(res, 400, { ok: false, error: '產品名稱為必填' });
      }
      if (product.expiryDate !== undefined && String(product.expiryDate).trim() !== '') {
        const expCheck = validateExpiryDate(String(product.expiryDate));
        if (!expCheck.ok) {
          return sendJSON(res, 400, { ok: false, error: expCheck.error });
        }
      }
      const now = Date.now();
      const existingIdx = store.products.findIndex(
        (p) =>
          (product.id && p.id === product.id) ||
          (product.virtualPresetId && p.virtualPresetId === product.virtualPresetId)
      );

      if (existingIdx >= 0) {
        const existing = store.products[existingIdx];
        const updated = externalizeProductMedia(
          {
            ...existing,
            ...product,
            id: existing.id,
            category:
              product.category !== undefined
                ? normalizeCategory(product.category)
                : normalizeCategory(existing.category),
            price: Number(product.price ?? existing.price),
            cost: Number(product.cost ?? existing.cost ?? 0),
            stock: Number(product.stock ?? existing.stock),
            expiryDate: product.expiryDate !== undefined ? String(product.expiryDate) : (existing.expiryDate || ''),
            expiryWarnDays: hasFiniteNumber(product.expiryWarnDays)
              ? Math.max(0, Math.floor(Number(product.expiryWarnDays)))
              : (hasFiniteNumber(existing.expiryWarnDays) ? Math.max(0, Math.floor(Number(existing.expiryWarnDays))) : 30),
            minStock: hasFiniteNumber(product.minStock)
              ? Number(product.minStock)
              : (hasFiniteNumber(existing.minStock) ? Number(existing.minStock) : 5),
            photoSlots: Array.isArray(product.photoSlots) ? product.photoSlots : (existing.photoSlots || []),
            photoFullSlots: Array.isArray(product.photoFullSlots) ? product.photoFullSlots : (existing.photoFullSlots || []),
            photoDescriptorSlots: Array.isArray(product.photoDescriptorSlots)
              ? product.photoDescriptorSlots
              : (existing.photoDescriptorSlots || []),
            photoNeuralSlots: Array.isArray(product.photoNeuralSlots)
              ? product.photoNeuralSlots
              : (existing.photoNeuralSlots || []),
            descriptors: Array.isArray(product.descriptors) && product.descriptors.length > 0
              ? product.descriptors
              : existing.descriptors,
            neuralDescriptors: Array.isArray(product.neuralDescriptors)
              ? product.neuralDescriptors
              : (existing.neuralDescriptors || []),
            descriptorVersion: product.descriptorVersion || existing.descriptorVersion || 5,
            isCameraRegistered: Boolean(product.isCameraRegistered ?? existing.isCameraRegistered),
            updatedAt: now
          },
          DATA_DIR
        );
        store.products[existingIdx] = updated;
        catalogIndex.onProductUpsert(updated, store.products);
        scheduleSave();
        broadcastEvent(
          'product_upserted',
          { product: updated },
          buildLiteSyncPayload({
            product: { id: updated.id, category: updated.category, updatedAt: updated.updatedAt }
          })
        );
        return sendJSON(res, 200, { ok: true, product: updated, mode: 'updated' });
      } else {
        const newProduct = externalizeProductMedia(
          {
            id: product.id || ('prd-' + now.toString(36) + '-' + crypto.randomBytes(2).toString('hex')),
            sku: product.sku || ('SKU-' + String(store.products.length + 101).padStart(4, '0')),
            barcode: product.barcode || '',
            name: String(product.name).trim(),
            category: normalizeCategory(product.category),
            price: Number(product.price) || 0,
            cost: Number(product.cost) || 0,
            stock: hasFiniteNumber(product.stock) ? Number(product.stock) : 10,
            expiryDate: product.expiryDate ? String(product.expiryDate).trim() : '',
            expiryWarnDays: hasFiniteNumber(product.expiryWarnDays)
              ? Math.max(0, Math.floor(Number(product.expiryWarnDays)))
              : 30,
            minStock: hasFiniteNumber(product.minStock) ? Number(product.minStock) : 5,
            unit: product.unit || '件',
            location: product.location || 'A-01',
            spec: product.spec || '',
            description: product.description || '',
            thumbnail: product.thumbnail || '',
            photoSlots: Array.isArray(product.photoSlots) ? product.photoSlots : [],
            photoFullSlots: Array.isArray(product.photoFullSlots) ? product.photoFullSlots : [],
            photoDescriptorSlots: Array.isArray(product.photoDescriptorSlots) ? product.photoDescriptorSlots : [],
            photoNeuralSlots: Array.isArray(product.photoNeuralSlots) ? product.photoNeuralSlots : [],
            descriptors: Array.isArray(product.descriptors) ? product.descriptors : [],
            neuralDescriptors: Array.isArray(product.neuralDescriptors) ? product.neuralDescriptors : [],
            descriptorVersion: product.descriptorVersion || 5,
            isCameraRegistered: Boolean(product.isCameraRegistered),
            colorAccent: product.colorAccent || '#10b981',
            virtualPresetId: product.virtualPresetId || null,
            createdAt: now,
            updatedAt: now
          },
          DATA_DIR
        );
        store.products.unshift(newProduct);
        catalogIndex.onProductUpsert(newProduct, store.products);
        scheduleSave();
        broadcastEvent(
          'product_upserted',
          { product: newProduct },
          buildLiteSyncPayload({
            product: { id: newProduct.id, category: newProduct.category, updatedAt: newProduct.updatedAt }
          })
        );
        return sendJSON(res, 201, { ok: true, product: newProduct, mode: 'created' });
      }
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  // 5. Adjust Inventory Stock or Append Extra Angle Descriptor
  if (pathname.startsWith('/api/products/') && req.method === 'PATCH') {
    try {
      const id = decodeURIComponent(pathname.slice('/api/products/'.length));
      const body = stripRuntimeCacheFields(await parseBody(req));
      const product = catalogIndex.findById(id) || store.products.find((p) => p.id === id);
      if (!product) {
        return sendJSON(res, 404, { ok: false, error: '找不到該產品' });
      }
      if (typeof body.stockDelta === 'number') {
        product.stock = Math.max(0, product.stock + body.stockDelta);
      } else if (typeof body.stock === 'number') {
        product.stock = Math.max(0, body.stock);
      }
      if (typeof body.price === 'number') product.price = Math.max(0, body.price);
      if (typeof body.cost === 'number') product.cost = Math.max(0, body.cost);
      const nextExpiryDate = typeof body.expiryDate === 'string' ? body.expiryDate.trim() : null;
      if (nextExpiryDate) {
        const expCheck = validateExpiryDate(nextExpiryDate);
        if (!expCheck.ok) {
          return sendJSON(res, 400, { ok: false, error: expCheck.error });
        }
      }
      if (hasFiniteNumber(body.minStock)) product.minStock = Math.max(0, Number(body.minStock));
      if (hasFiniteNumber(body.expiryWarnDays)) {
        product.expiryWarnDays = Math.max(0, Math.floor(Number(body.expiryWarnDays)));
      }
      if (nextExpiryDate !== null) product.expiryDate = nextExpiryDate;
      if (typeof body.name === 'string' && body.name.trim()) product.name = body.name.trim();
      if (typeof body.category === 'string') product.category = normalizeCategory(body.category);
      if (typeof body.sku === 'string') product.sku = body.sku.trim();
      if (typeof body.barcode === 'string') product.barcode = body.barcode.trim();
      if (typeof body.unit === 'string') product.unit = body.unit.trim() || '件';
      if (typeof body.location === 'string') product.location = body.location;
      if (typeof body.spec === 'string') product.spec = body.spec;
      if (Array.isArray(body.descriptors) && body.descriptors.length > 0) {
        product.descriptors = body.descriptors.slice(-40);
      } else if (
        Array.isArray(body.newDescriptor) ||
        (typeof body.newDescriptor === 'string' && body.newDescriptor.startsWith('q1:'))
      ) {
        product.descriptors = product.descriptors || [];
        product.descriptors.push(body.newDescriptor);
        if (product.descriptors.length > 40) {
          product.descriptors = product.descriptors.slice(-40);
        }
      }
      if (Array.isArray(body.neuralDescriptors)) {
        product.neuralDescriptors = body.neuralDescriptors.slice(-40);
      }
      if (Array.isArray(body.photoSlots)) product.photoSlots = body.photoSlots;
      if (Array.isArray(body.photoFullSlots)) product.photoFullSlots = body.photoFullSlots;
      if (Array.isArray(body.photoDescriptorSlots)) product.photoDescriptorSlots = body.photoDescriptorSlots;
      if (Array.isArray(body.photoNeuralSlots)) product.photoNeuralSlots = body.photoNeuralSlots;
      if (typeof body.descriptorVersion === 'number') product.descriptorVersion = body.descriptorVersion;
      if (body.thumbnail) product.thumbnail = body.thumbnail;
      externalizeProductMedia(product, DATA_DIR);
      product.updatedAt = Date.now();

      catalogIndex.onProductUpsert(product, store.products);
      scheduleSave();
      broadcastEvent(
        'product_upserted',
        { product },
        buildLiteSyncPayload({
          product: { id: product.id, category: product.category, updatedAt: product.updatedAt }
        })
      );
      return sendJSON(res, 200, { ok: true, product });
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  // 5b. Bulk Upsert Products (CSV/JSON Batch Import & Offline Outbox Flush)
  if (pathname === '/api/products/bulk' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      const list = Array.isArray(body.products) ? body.products : [];
      const now = Date.now();
      let upsertedCount = 0;
      for (const rawItem of list) {
        if (!rawItem || !rawItem.name) continue;
        const item = stripRuntimeCacheFields(rawItem);
        const idx = store.products.findIndex(
          (p) => (item.id && p.id === item.id) || (item.sku && p.sku === item.sku)
        );
        const hasStock = hasFiniteNumber(item.stock);
        const hasMinStock = hasFiniteNumber(item.minStock);
        const hasExpiryWarnDays = hasFiniteNumber(item.expiryWarnDays);
        if (idx >= 0) {
          const existing = store.products[idx];
          if (!item.updatedAt || !existing.updatedAt || item.updatedAt >= existing.updatedAt) {
            store.products[idx] = externalizeProductMedia(
              {
                ...existing,
                ...item,
                id: existing.id,
                category:
                  item.category !== undefined
                    ? normalizeCategory(item.category)
                    : normalizeCategory(existing.category),
                price: hasFiniteNumber(item.price) ? Number(item.price) : (Number(existing.price) || 0),
                cost: hasFiniteNumber(item.cost) ? Number(item.cost) : (Number(existing.cost) || 0),
                stock: hasStock ? Number(item.stock) : (Number(existing.stock) || 0),
                expiryDate: item.expiryDate !== undefined ? String(item.expiryDate) : (existing.expiryDate || ''),
                expiryWarnDays: hasExpiryWarnDays
                  ? Math.max(0, Math.floor(Number(item.expiryWarnDays)))
                  : (hasFiniteNumber(existing.expiryWarnDays) ? Math.max(0, Math.floor(Number(existing.expiryWarnDays))) : 30),
                photoSlots: Array.isArray(item.photoSlots) ? item.photoSlots : (existing.photoSlots || []),
                photoFullSlots: Array.isArray(item.photoFullSlots) ? item.photoFullSlots : (existing.photoFullSlots || []),
                photoDescriptorSlots: Array.isArray(item.photoDescriptorSlots)
                  ? item.photoDescriptorSlots
                  : (existing.photoDescriptorSlots || []),
                photoNeuralSlots: Array.isArray(item.photoNeuralSlots)
                  ? item.photoNeuralSlots
                  : (existing.photoNeuralSlots || []),
                descriptors:
                  Array.isArray(item.descriptors) && item.descriptors.length > 0
                    ? item.descriptors
                    : existing.descriptors,
                neuralDescriptors: Array.isArray(item.neuralDescriptors)
                  ? item.neuralDescriptors
                  : (existing.neuralDescriptors || []),
                descriptorVersion: item.descriptorVersion || existing.descriptorVersion || 5,
                updatedAt: item.updatedAt || now
              },
              DATA_DIR
            );
            upsertedCount++;
          }
        } else {
          store.products.unshift(
            externalizeProductMedia(
              {
                id: item.id || ('prd-' + now.toString(36) + '-' + crypto.randomBytes(2).toString('hex')),
                sku: item.sku || ('SKU-' + String(store.products.length + 101).padStart(4, '0')),
                barcode: item.barcode || '',
                name: String(item.name).trim(),
                category: normalizeCategory(item.category),
                price: Number(item.price) || 0,
                cost: Number(item.cost) || 0,
                stock: hasStock ? Number(item.stock) : 10,
                expiryDate: item.expiryDate ? String(item.expiryDate).trim() : '',
                expiryWarnDays: hasExpiryWarnDays
                  ? Math.max(0, Math.floor(Number(item.expiryWarnDays)))
                  : 30,
                minStock: hasMinStock ? Number(item.minStock) : 5,
                unit: item.unit || '件',
                location: item.location || 'A-01',
                spec: item.spec || '',
                thumbnail: item.thumbnail || '',
                photoSlots: Array.isArray(item.photoSlots) ? item.photoSlots : [],
                photoFullSlots: Array.isArray(item.photoFullSlots) ? item.photoFullSlots : [],
                photoDescriptorSlots: Array.isArray(item.photoDescriptorSlots) ? item.photoDescriptorSlots : [],
                photoNeuralSlots: Array.isArray(item.photoNeuralSlots) ? item.photoNeuralSlots : [],
                descriptors: Array.isArray(item.descriptors) ? item.descriptors : [],
                neuralDescriptors: Array.isArray(item.neuralDescriptors) ? item.neuralDescriptors : [],
                descriptorVersion: item.descriptorVersion || 5,
                isCameraRegistered: Boolean(item.isCameraRegistered),
                virtualPresetId: item.virtualPresetId || null,
                createdAt: item.createdAt || now,
                updatedAt: item.updatedAt || now
              },
              DATA_DIR
            )
          );
          upsertedCount++;
        }
      }
      catalogIndex.rebuild(store.products);
      scheduleSave();
      broadcastEvent('products_synced', { products: store.products }, buildLiteSyncPayload());
      return sendJSON(res, 200, { ok: true, upsertedCount, products: store.products });
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  // 6. Delete Product
  if (pathname.startsWith('/api/products/') && req.method === 'DELETE') {
    if (!checkAdminAuth(req)) {
      return sendJSON(res, 403, { ok: false, error: '需要管理員權限 PIN 碼' });
    }
    const id = decodeURIComponent(pathname.slice('/api/products/'.length));
    const idx = store.products.findIndex((p) => p.id === id);
    if (idx === -1) {
      return sendJSON(res, 404, { ok: false, error: '找不到該產品' });
    }
    const [removed] = store.products.splice(idx, 1);
    catalogIndex.onProductDelete(removed.id, store.products);
    scheduleSave();
    broadcastEvent('product_deleted', { id: removed.id }, buildLiteSyncPayload({ id: removed.id }));
    return sendJSON(res, 200, { ok: true, id: removed.id });
  }

  // 7. POS Checkout (Atomic Stock Deduction + Append-Only Daily JSONL Ledger + Broadcast)
  if (pathname === '/api/checkout' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) {
        return sendJSON(res, 400, { ok: false, error: '購物車是空的' });
      }

      // Deduplicate replay of an already synced offline order ID
      if (body.id && store.orders.some((o) => o.id === body.id)) {
        const existingOrder = store.orders.find((o) => o.id === body.id);
        return sendJSON(res, 200, { ok: true, order: existingOrder, updatedProducts: [], deduplicated: true });
      }

      // First pass: validate all items and cumulative per-product quantities before mutating any stock (strict atomicity)
      const validated = [];
      const qtyByProductId = new Map();
      for (const item of items) {
        const product = catalogIndex.findById(item.productId) || store.products.find((p) => p.id === item.productId);
        if (!product) {
          return sendJSON(res, 400, { ok: false, error: `產品不存在: ${item.name || item.productId}` });
        }
        const qty = Math.max(1, Math.floor(Number(item.quantity) || 1));
        const cumulative = (qtyByProductId.get(product.id) || 0) + qty;
        if (product.stock < cumulative) {
          return sendJSON(res, 400, {
            ok: false,
            error: `「${product.name}」庫存不足（剩餘 ${product.stock} ${product.unit || '件'}，欲購買 ${cumulative} 件）`
          });
        }
        qtyByProductId.set(product.id, cumulative);
        validated.push({ product, qty });
      }

      // Second pass: commit stock deductions
      const updatedProducts = [];
      const updatedProductSet = new Set();
      let subtotal = 0;
      const orderItems = [];
      for (const { product, qty } of validated) {
        product.stock -= qty;
        product.updatedAt = Date.now();
        if (!updatedProductSet.has(product.id)) {
          updatedProductSet.add(product.id);
          updatedProducts.push(product);
        }

        const lineTotal = +(product.price * qty).toFixed(2);
        subtotal += lineTotal;
        orderItems.push({
          productId: product.id,
          sku: product.sku,
          name: product.name,
          price: product.price,
          quantity: qty,
          unit: product.unit || '件',
          lineTotal
        });
      }

      for (const up of updatedProducts) {
        catalogIndex.onProductUpsert(up, store.products);
      }

      const discount = Math.max(0, Number(body.discount) || 0);
      const total = Math.max(0, +(subtotal - discount).toFixed(2));
      const order = {
        id: body.id || ('ORD-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase()),
        createdAt: body.createdAt || Date.now(),
        paymentMethod: body.paymentMethod || 'cash',
        deviceSource: body.deviceSource || 'POS Terminal',
        items: orderItems,
        totalQty: orderItems.reduce((acc, i) => acc + i.quantity, 0),
        subtotal,
        discount,
        total
      };

      store.orders.unshift(order);
      if (store.orders.length > 200) store.orders.length = 200;

      // Durable unlimited daily JSONL append log (data/orders-YYYY-MM-DD.jsonl)
      appendOrderJsonl(order);
      scheduleSave();
      broadcastEvent(
        'checkout_completed',
        {
          order,
          updatedProducts
        },
        buildLiteSyncPayload({ orderId: order.id })
      );

      return sendJSON(res, 201, { ok: true, order, updatedProducts });
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  // 7b. Export Complete Order Ledger as UTF-8 BOM CSV (Reads all daily orders-*.jsonl + memory)
  if (pathname === '/api/orders/export' && req.method === 'GET') {
    try {
      const seenIds = new Set();
      const allOrders = [];
      const files = fs.readdirSync(DATA_DIR).filter((f) => /^orders-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
      for (const f of files) {
        const lines = fs.readFileSync(path.join(DATA_DIR, f), 'utf8').split('\n');
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const ord = JSON.parse(line);
            if (ord && ord.id && !seenIds.has(ord.id)) {
              seenIds.add(ord.id);
              allOrders.push(ord);
            }
          } catch (_) {}
        }
      }
      for (const ord of store.orders) {
        if (ord && ord.id && !seenIds.has(ord.id)) {
          seenIds.add(ord.id);
          allOrders.push(ord);
        }
      }
      allOrders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const rows = ['\uFEFF訂單編號,交易時間,付款方式,總件數,小計(NT$),折扣(NT$),實收總額(NT$),購買明細'];
      for (const o of allOrders) {
        const dt = new Date(o.createdAt || Date.now()).toISOString();
        const detail = (o.items || []).map((i) => `${i.name}x${i.quantity}`).join('; ');
        rows.push([
          csvUtils.csvEscape(o.id),
          csvUtils.csvEscape(dt),
          csvUtils.csvEscape(o.paymentMethod || 'cash'),
          o.totalQty || 0,
          o.subtotal || 0,
          o.discount || 0,
          o.total || 0,
          csvUtils.csvEscape(detail)
        ].join(','));
      }
      const csvBuf = Buffer.from(rows.join('\r\n'), 'utf8');
      const headers = {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="visionpos-orders-${getLocalDayKey()}.csv"`,
        'Content-Length': csvBuf.length,
        'Cache-Control': 'no-store'
      };
      recordRequestTiming(req, headers);
      res.writeHead(200, headers);
      res.end(csvBuf);
      return;
    } catch (err) {
      return sendJSON(res, 500, { ok: false, error: err.message });
    }
  }

  // 7c. Service Health Probe
  if (pathname === '/api/health' && req.method === 'GET') {
    const mem = process.memoryUsage();
    return sendJSON(res, 200, {
      ok: true,
      status: 'healthy',
      version: APP_VERSION,
      uptimeSec: Math.floor(process.uptime()),
      productCount: store.products.length,
      orderCount: store.orders.length,
      connectedClients: sseClients.size,
      updatedAt: store.updatedAt,
      rssMB: +(mem.rss / 1048576).toFixed(2)
    });
  }

  // 7d. Full Store Backup Export (Admin PIN protected when configured)
  if (pathname === '/api/backup' && req.method === 'GET') {
    if (!checkAdminAuth(req)) {
      return sendJSON(res, 403, { ok: false, error: '需要管理員權限 PIN 碼' });
    }
    const backupPayload = buildBackupSnapshot();
    const buf = Buffer.from(JSON.stringify(backupPayload), 'utf8');
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="jiku-backup-${getLocalDayKey()}.json"`,
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'Vary': 'Origin',
      'Access-Control-Allow-Origin': getCorsOrigin(req)
    };
    recordRequestTiming(req, headers);
    res.writeHead(200, headers);
    res.end(buf);
    return;
  }

  // 7e. Full Store Backup Restore (Admin PIN protected when configured)
  if (pathname === '/api/restore' && req.method === 'POST') {
    if (!checkAdminAuth(req)) {
      return sendJSON(res, 403, { ok: false, error: '需要管理員權限 PIN 碼' });
    }
    try {
      const body = await parseBody(req);
      if (!body || !Array.isArray(body.products)) {
        return sendJSON(res, 400, { ok: false, error: '備份檔案缺少 products 陣列' });
      }
      store.products = body.products
        .filter((p) => p && typeof p === 'object' && p.name)
        .map(stripRuntimeCacheFields)
        .map((p) => externalizeProductMedia(p, DATA_DIR));
      if (Array.isArray(body.orders)) {
        store.orders = body.orders
          .filter((o) => o && typeof o === 'object')
          .slice(0, 200);
      }
      store.version = 2;
      store.updatedAt = Date.now();
      catalogIndex.rebuild(store.products);
      flushDiskWriteSync();
      broadcastEvent(
        'products_synced',
        {
          products: store.products,
          orders: store.orders.slice(0, 50)
        },
        buildLiteSyncPayload()
      );
      return sendJSON(res, 200, {
        ok: true,
        restoredProducts: store.products.length,
        restoredOrders: store.orders.length
      });
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  // 8. Reset Demo Data
  if (pathname === '/api/reset' && req.method === 'POST') {
    if (!checkAdminAuth(req)) {
      return sendJSON(res, 403, { ok: false, error: '需要管理員權限 PIN 碼' });
    }
    try {
      const body = await parseBody(req);
      store.products = Array.isArray(body.products)
        ? body.products
            .filter((p) => p && typeof p === 'object' && p.name)
            .map(stripRuntimeCacheFields)
            .map((p) => externalizeProductMedia(p, DATA_DIR))
        : [];
      store.orders = [];
      catalogIndex.rebuild(store.products);
      scheduleSave();
      broadcastEvent('products_synced', { products: store.products, orders: [] }, buildLiteSyncPayload());
      return sendJSON(res, 200, { ok: true, products: store.products });
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  // 8a. Binary Media Streaming (/api/media/:filename) with Content-Addressed Immutable Cache
  if (pathname.startsWith('/api/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
    let rawMediaName = '';
    try {
      rawMediaName = decodeURIComponent(pathname.slice('/api/media/'.length));
    } catch (_) {
      return sendJSON(res, 400, { ok: false, error: 'Invalid media path' });
    }
    if (rawMediaName.includes('..') || rawMediaName.includes('/') || rawMediaName.includes('\\')) {
      return sendJSON(res, 403, { ok: false, error: 'Forbidden media path' });
    }
    const resolved = resolveMediaFile(rawMediaName, DATA_DIR);
    if (!resolved) {
      return sendJSON(res, 404, { ok: false, error: '找不到媒體檔案' });
    }
    fs.stat(resolved.filePath, (statErr, stats) => {
      if (statErr || !stats.isFile()) {
        return sendJSON(res, 404, { ok: false, error: '找不到媒體檔案' });
      }
      const etag = `"${resolved.filename}"`;
      const headers = {
        ...SECURITY_HEADERS,
        'Content-Type': resolved.mimeType,
        'Content-Length': stats.size,
        'Cache-Control': 'public, max-age=31536000, immutable',
        ETag: etag,
        'Vary': 'Origin',
        'Access-Control-Allow-Origin': getCorsOrigin(req)
      };
      if (req.headers['if-none-match'] === etag) {
        recordRequestTiming(req, headers, 'hit');
        res.writeHead(304, headers);
        res.end();
        return;
      }
      recordRequestTiming(req, headers);
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
      } else {
        fs.createReadStream(resolved.filePath).pipe(res);
      }
    });
    return;
  }

  // 8a-admin. Web Admin Auth & High-Speed Indexed Data Management API (/api/admin/*)
  if (pathname === '/api/admin/auth/status' && req.method === 'GET') {
    return sendJSON(res, 200, adminAuth.getStatus(req));
  }

  if (pathname === '/api/admin/auth/login' && req.method === 'POST') {
    try {
      const limit = adminAuth.checkRateLimit(req);
      if (limit.locked) {
        return sendJSON(
          res,
          429,
          { ok: false, error: `錯誤次數過多，請於 ${limit.retryAfterSec} 秒後再試`, retryAfterSec: limit.retryAfterSec },
          { 'Retry-After': String(limit.retryAfterSec) }
        );
      }
      const body = await parseBody(req);
      if (!adminAuth.isPinRequired()) {
        const sess = adminAuth.createSession(req, res);
        return sendJSON(res, 200, {
          ok: true,
          pinRequired: false,
          authenticated: true,
          authMethod: 'open',
          sessionExpiresAt: sess.expiresAt
        });
      }
      const pin = typeof body.pin === 'string' ? body.pin : '';
      if (!adminAuth.verifyPin(pin)) {
        adminAuth.recordFailure(req);
        return sendJSON(res, 403, { ok: false, error: '管理員 PIN 碼錯誤' });
      }
      adminAuth.clearFailures(req);
      const sess = adminAuth.createSession(req, res);
      return sendJSON(res, 200, {
        ok: true,
        pinRequired: true,
        authenticated: true,
        authMethod: 'cookie',
        sessionExpiresAt: sess.expiresAt
      });
    } catch (err) {
      return sendError(res, err, 400);
    }
  }

  if (pathname === '/api/admin/auth/logout' && req.method === 'POST') {
    adminAuth.destroySession(req, res);
    return sendJSON(res, 200, { ok: true, authenticated: false });
  }

  if (pathname.startsWith('/api/admin/')) {
    if (!adminAuth.isAuthenticated(req).ok) {
      return sendJSON(res, 401, {
        ok: false,
        error: '需要管理員登入驗證',
        code: 'ADMIN_AUTH_REQUIRED'
      });
    }

    if (pathname === '/api/admin/summary' && req.method === 'GET') {
      const warnDays = Math.max(0, Number(urlObj.searchParams.get('warnDays') || 30));
      catalogIndex._ensureFresh(store.products);
      const cacheKey = `summary:${warnDays}:${getLocalDayKey()}`;
      const { entry, hit } = catalogIndex.getCachedJsonResponse(cacheKey, () => ({
        ok: true,
        ...catalogIndex.getSummary(store.products, warnDays)
      }));
      return sendCachedJsonEntry(req, res, entry, hit);
    }

    if (pathname === '/api/admin/products' && req.method === 'GET') {
      const q = urlObj.searchParams.get('q') || '';
      const category = urlObj.searchParams.get('category') || 'all';
      const filter = urlObj.searchParams.get('filter') || 'all';
      const sort = urlObj.searchParams.get('sort') || 'name_asc';
      const page = Math.max(1, Number(urlObj.searchParams.get('page') || 1));
      const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('limit') || 50)));
      const warnDays = Math.max(0, Number(urlObj.searchParams.get('warnDays') || 30));
      const thumbParam = urlObj.searchParams.get('includeThumb');
      const includeThumb = thumbParam !== '0' && thumbParam !== 'false';

      catalogIndex._ensureFresh(store.products);
      const cacheKey = `products:${q}|${category}|${filter}|${sort}|${page}|${limit}|${warnDays}|${includeThumb ? 1 : 0}|${getLocalDayKey()}`;
      const { entry, hit } = catalogIndex.getCachedJsonResponse(cacheKey, () => ({
        ok: true,
        ...catalogIndex.query(store.products, {
          q,
          category,
          filter,
          sort,
          page,
          limit,
          warnDays,
          includeThumb
        })
      }));
      return sendCachedJsonEntry(req, res, entry, hit);
    }

    if (pathname === '/api/admin/products/export.csv' && req.method === 'GET') {
      const csvBuf = csvUtils.exportProductsCsv(store.products);
      const headers = {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="jiku-products-${getLocalDayKey()}.csv"`,
        'Content-Length': csvBuf.length,
        'Cache-Control': 'no-store'
      };
      recordRequestTiming(req, headers);
      res.writeHead(200, headers);
      res.end(csvBuf);
      return;
    }

    if (pathname === '/api/admin/products/import.csv' && req.method === 'POST') {
      try {
        const rawText = await parseRawBody(req);
        let csvText = rawText;
        const ctype = String((req.headers && req.headers['content-type']) || '').toLowerCase();
        if (ctype.includes('application/json') || rawText.trim().startsWith('{')) {
          let parsedJson;
          try {
            parsedJson = JSON.parse(rawText || '{}');
          } catch (e) {
            e.statusCode = 400;
            throw e;
          }
          csvText = typeof parsedJson.csv === 'string' ? parsedJson.csv : '';
        }

        const { items, errors } = csvUtils.parseProductsCsv(csvText);
        if (items.length === 0 && errors.length > 0 && errors[0].row === 1) {
          return sendJSON(res, 400, { ok: false, error: errors[0].error, errors });
        }

        const now = Date.now();
        let created = 0;
        let updated = 0;
        for (const item of items) {
          const matched =
            (item.id && (catalogIndex.findById(item.id) || store.products.find((p) => p.id === item.id))) ||
            (item.sku && catalogIndex.findBySku(item.sku)) ||
            (item.barcode && catalogIndex.findByBarcode(item.barcode)) ||
            null;

          if (matched) {
            if (item.name) matched.name = item.name;
            if (item.sku !== undefined) matched.sku = item.sku;
            if (item.barcode !== undefined) matched.barcode = item.barcode;
            if (item.category !== undefined) matched.category = normalizeCategory(item.category);
            if (item.price !== undefined) matched.price = item.price;
            if (item.cost !== undefined) matched.cost = item.cost;
            if (item.stock !== undefined) matched.stock = item.stock;
            if (item.minStock !== undefined) matched.minStock = item.minStock;
            if (item.unit !== undefined) matched.unit = item.unit || '件';
            if (item.location !== undefined) matched.location = item.location;
            if (item.expiryDate !== undefined) matched.expiryDate = item.expiryDate;
            if (item.expiryWarnDays !== undefined) {
              matched.expiryWarnDays = Math.max(0, Math.floor(item.expiryWarnDays));
            }
            if (item.spec !== undefined) matched.spec = item.spec;
            matched.updatedAt = now;
            updated++;
          } else {
            const newProd = {
              id: item.id || ('prd-' + now.toString(36) + '-' + crypto.randomBytes(2).toString('hex')),
              sku: item.sku || ('SKU-' + String(store.products.length + 101).padStart(4, '0')),
              barcode: item.barcode || '',
              name: item.name,
              category: normalizeCategory(item.category),
              price: item.price !== undefined ? item.price : 0,
              cost: item.cost !== undefined ? item.cost : 0,
              stock: item.stock !== undefined ? item.stock : 0,
              minStock: item.minStock !== undefined ? item.minStock : 5,
              unit: item.unit || '件',
              location: item.location || 'A-01',
              expiryDate: item.expiryDate || '',
              expiryWarnDays:
                item.expiryWarnDays !== undefined ? Math.max(0, Math.floor(item.expiryWarnDays)) : 30,
              spec: item.spec || '',
              description: '',
              thumbnail: '',
              photoSlots: [],
              photoFullSlots: [],
              photoDescriptorSlots: [],
              photoNeuralSlots: [],
              descriptors: [],
              neuralDescriptors: [],
              descriptorVersion: 5,
              isCameraRegistered: false,
              colorAccent: '#10b981',
              virtualPresetId: null,
              createdAt: now,
              updatedAt: now
            };
            store.products.unshift(newProd);
            created++;
          }
        }

        catalogIndex.rebuild(store.products);
        scheduleSave();
        broadcastEvent('products_synced', { products: store.products }, buildLiteSyncPayload());
        return sendJSON(res, 200, {
          ok: true,
          created,
          updated,
          skipped: errors.length,
          errors
        });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }

    if (pathname === '/api/admin/products/batch' && req.method === 'PATCH') {
      try {
        const body = await parseBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
        const action = String(body.action || '');
        if (ids.length === 0) {
          return sendJSON(res, 400, { ok: false, error: '請至少選擇一筆商品' });
        }
        const allowedActions = new Set(['adjust_stock', 'set_stock', 'set_category', 'set_min_stock', 'delete']);
        if (!allowedActions.has(action)) {
          return sendJSON(res, 400, { ok: false, error: '不支援的批次操作類型' });
        }
        if (action === 'adjust_stock' || action === 'set_stock' || action === 'set_min_stock') {
          if (!hasFiniteNumber(body.value)) {
            return sendJSON(res, 400, { ok: false, error: '批次數值必須為有效數字' });
          }
        }

        const idSet = new Set(ids);
        const now = Date.now();
        let affectedCount = 0;

        if (action === 'delete') {
          const beforeLen = store.products.length;
          store.products = store.products.filter((p) => !idSet.has(String(p.id)));
          affectedCount = beforeLen - store.products.length;
        } else {
          const numVal = Number(body.value);
          for (const p of store.products) {
            if (!idSet.has(String(p.id))) continue;
            if (action === 'adjust_stock') {
              p.stock = Math.max(0, (Number(p.stock) || 0) + numVal);
            } else if (action === 'set_stock') {
              p.stock = Math.max(0, numVal);
            } else if (action === 'set_min_stock') {
              p.minStock = Math.max(0, numVal);
            } else if (action === 'set_category') {
              p.category = normalizeCategory(body.value);
            }
            p.updatedAt = now;
            affectedCount++;
          }
        }

        catalogIndex.rebuild(store.products);
        scheduleSave();
        broadcastEvent('products_synced', { products: store.products }, buildLiteSyncPayload());
        return sendJSON(res, 200, { ok: true, action, affectedCount });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }

    if (pathname.startsWith('/api/admin/products/')) {
      const subPath = pathname.slice('/api/admin/products/'.length);
      const photoPostMatch = /^([^/]+)\/photos$/.exec(subPath);
      const photoDelMatch = /^([^/]+)\/photos\/(\d+)$/.exec(subPath);
      const detailMatch = /^([^/]+)$/.exec(subPath);

      if (photoPostMatch && req.method === 'POST') {
        try {
          const id = decodeURIComponent(photoPostMatch[1]);
          const product = catalogIndex.findById(id) || store.products.find((p) => p.id === id);
          if (!product) {
            return sendJSON(res, 404, { ok: false, error: '找不到該產品' });
          }
          const body = await parseBody(req);
          const slot = Number(body.slotIndex);
          if (!Number.isInteger(slot) || slot < 0 || slot > 9) {
            return sendJSON(res, 400, { ok: false, error: '相片槽位必須為 0 到 9 之間的整數' });
          }
          if (!body.fullDataUrl && !body.thumbDataUrl) {
            return sendJSON(res, 400, { ok: false, error: '請提供相片資料' });
          }

          if (!Array.isArray(product.photoFullSlots)) product.photoFullSlots = new Array(10).fill(null);
          while (product.photoFullSlots.length <= slot) product.photoFullSlots.push(null);
          if (!Array.isArray(product.photoSlots)) product.photoSlots = new Array(10).fill(null);
          while (product.photoSlots.length <= slot) product.photoSlots.push(null);

          const storedFull = body.fullDataUrl ? externalizeDataUri(String(body.fullDataUrl), DATA_DIR) : null;
          const storedThumb = body.thumbDataUrl ? String(body.thumbDataUrl) : storedFull;

          product.photoFullSlots[slot] = storedFull;
          product.photoSlots[slot] = storedThumb;
          product.thumbnail = getFirstProductPhoto(product);
          product.isCameraRegistered = true;
          product.updatedAt = Date.now();

          catalogIndex.onProductUpsert(product, store.products);
          scheduleSave();
          broadcastEvent(
            'product_upserted',
            { product },
            buildLiteSyncPayload({
              product: { id: product.id, category: product.category, updatedAt: product.updatedAt }
            })
          );

          const row = catalogIndex.toAdminRow(product);
          return sendJSON(res, 200, {
            ok: true,
            slotIndex: slot,
            product: {
              ...row,
              photoSlots: product.photoSlots,
              photoFullSlots: product.photoFullSlots
            }
          });
        } catch (err) {
          return sendError(res, err, 400);
        }
      }

      if (photoDelMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(photoDelMatch[1]);
        const slot = Number(photoDelMatch[2]);
        if (!Number.isInteger(slot) || slot < 0 || slot > 9) {
          return sendJSON(res, 400, { ok: false, error: '相片槽位必須為 0 到 9 之間的整數' });
        }
        const product = catalogIndex.findById(id) || store.products.find((p) => p.id === id);
        if (!product) {
          return sendJSON(res, 404, { ok: false, error: '找不到該產品' });
        }

        if (Array.isArray(product.photoFullSlots) && slot < product.photoFullSlots.length) {
          product.photoFullSlots[slot] = null;
        }
        if (Array.isArray(product.photoSlots) && slot < product.photoSlots.length) {
          product.photoSlots[slot] = null;
        }
        if (Array.isArray(product.photoDescriptorSlots) && slot < product.photoDescriptorSlots.length) {
          product.photoDescriptorSlots[slot] = null;
        }
        if (Array.isArray(product.photoNeuralSlots) && slot < product.photoNeuralSlots.length) {
          product.photoNeuralSlots[slot] = null;
        }

        product.thumbnail = '';
        product.thumbnail = getFirstProductPhoto(product);

        product.updatedAt = Date.now();
        catalogIndex.onProductUpsert(product, store.products);
        scheduleSave();
        broadcastEvent(
          'product_upserted',
          { product },
          buildLiteSyncPayload({
            product: { id: product.id, category: product.category, updatedAt: product.updatedAt }
          })
        );

        const row = catalogIndex.toAdminRow(product);
        return sendJSON(res, 200, {
          ok: true,
          slotIndex: slot,
          product: {
            ...row,
            photoSlots: Array.isArray(product.photoSlots) ? product.photoSlots : [],
            photoFullSlots: Array.isArray(product.photoFullSlots) ? product.photoFullSlots : []
          }
        });
      }

      if (detailMatch && req.method === 'GET') {
        const id = decodeURIComponent(detailMatch[1]);
        catalogIndex._ensureFresh(store.products);
        const product = catalogIndex.findById(id) || store.products.find((p) => p.id === id);
        if (!product) {
          return sendJSON(res, 404, { ok: false, error: '找不到該產品' });
        }
        const includeDescriptors = urlObj.searchParams.get('includeDescriptors') === '1';
        const row = catalogIndex.toAdminRow(product);
        const detail = {
          ...row,
          photoSlots: Array.isArray(product.photoSlots) ? product.photoSlots : [],
          photoFullSlots: Array.isArray(product.photoFullSlots) ? product.photoFullSlots : []
        };
        if (includeDescriptors) {
          detail.descriptors = Array.isArray(product.descriptors) ? product.descriptors : [];
          detail.neuralDescriptors = Array.isArray(product.neuralDescriptors) ? product.neuralDescriptors : [];
          detail.photoDescriptorSlots = Array.isArray(product.photoDescriptorSlots) ? product.photoDescriptorSlots : [];
          detail.photoNeuralSlots = Array.isArray(product.photoNeuralSlots) ? product.photoNeuralSlots : [];
        }
        return sendJSON(res, 200, { ok: true, product: detail });
      }
    }

    if (pathname === '/api/admin/telemetry' && req.method === 'GET') {
      const mem = process.memoryUsage();
      let storeFileBytes = 0;
      try {
        if (fs.existsSync(DB_FILE)) storeFileBytes = fs.statSync(DB_FILE).size;
      } catch (_) {}
      const mediaStats = getMediaStats(DATA_DIR);
      const lat = latencyTracker.snapshot();

      return sendJSON(res, 200, {
        ok: true,
        version: APP_VERSION,
        uptimeSec: Math.floor(process.uptime()),
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        memory: {
          rssMB: +(mem.rss / 1048576).toFixed(2),
          heapUsedMB: +(mem.heapUsed / 1048576).toFixed(2),
          heapTotalMB: +(mem.heapTotal / 1048576).toFixed(2),
          externalMB: +(mem.external / 1048576).toFixed(2)
        },
        eventLoopLagMs: lat.eventLoopLagMs,
        latency: {
          avgMs: lat.avgMs,
          p50Ms: lat.p50Ms,
          p95Ms: lat.p95Ms,
          maxMs: lat.maxMs,
          totalRequests: lat.totalRequests
        },
        cache: {
          hits: lat.cacheHits,
          misses: lat.cacheMisses,
          hitRate: lat.cacheHitRate,
          responseCacheEntries: catalogIndex.responseCache.size,
          staticAssetCacheEntries: staticAssetCache.size,
          indexRevision: catalogIndex.revision
        },
        storage: {
          dataDir: DATA_DIR,
          storeFileBytes,
          mediaFileCount: mediaStats.fileCount,
          mediaTotalBytes: mediaStats.totalBytes,
          productCount: store.products.length,
          orderCount: store.orders.length
        },
        connectedClients: sseClients.size,
        deviceNodes: Object.values(store.deviceNodes),
        gdrive: gdriveSync.getStatus(store.updatedAt)
      });
    }

    if (pathname === '/api/admin/media/gc' && req.method === 'POST') {
      const result = collectOrphanMedia(store.products, DATA_DIR);
      return sendJSON(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/admin/gdrive/status' && req.method === 'GET') {
      return sendJSON(res, 200, { ok: true, gdrive: gdriveSync.getStatus(store.updatedAt) });
    }

    if (pathname === '/api/admin/gdrive/config' && req.method === 'POST') {
      try {
        const body = await parseBody(req);
        const status = gdriveSync.saveConfig(body || {});
        return sendJSON(res, 200, { ok: true, gdrive: status });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }

    if (pathname === '/api/admin/gdrive/push' && req.method === 'POST') {
      try {
        const result = await gdriveSync.pushBackup(buildBackupSnapshot);
        return sendJSON(res, 200, { ok: true, ...result });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }

    if (pathname === '/api/admin/gdrive/pull' && req.method === 'POST') {
      try {
        const result = await gdriveSync.pullBackup();
        store.products = result.snapshot.products
          .filter((p) => p && typeof p === 'object' && p.name)
          .map(stripRuntimeCacheFields)
          .map((p) => externalizeProductMedia(p, DATA_DIR));
        if (Array.isArray(result.snapshot.orders)) {
          store.orders = result.snapshot.orders
            .filter((o) => o && typeof o === 'object')
            .slice(0, 200);
        }
        store.version = 2;
        store.updatedAt = Date.now();
        catalogIndex.rebuild(store.products);
        flushDiskWriteSync();
        gdriveSync.lastSyncedUpdatedAt = store.updatedAt;
        broadcastEvent(
          'products_synced',
          {
            products: store.products,
            orders: store.orders.slice(0, 50)
          },
          buildLiteSyncPayload()
        );
        return sendJSON(res, 200, {
          ok: true,
          restoredProducts: store.products.length,
          restoredOrders: store.orders.length,
          bytes: result.bytes,
          durationMs: result.durationMs,
          fileId: result.fileId,
          gdrive: gdriveSync.getStatus(store.updatedAt)
        });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }

    return sendJSON(res, 404, { ok: false, error: '找不到指定的後台 API 端點' });
  }

  // 8b. Direct Download Route for Universal Signed Android APK (即庫系統.apk) & Standalone HTML (即庫系統.html)
  let decodedPathname = pathname;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch (_) {
    res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request');
    return;
  }
  if (decodedPathname.indexOf('\0') !== -1) {
    res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request');
    return;
  }

  if (
    (decodedPathname === '/VisionPOS-Xiaomi15.apk' ||
      decodedPathname === '/VisionPOS-Xiaomi15.html' ||
      decodedPathname === '/VisionPOS-Android.apk' ||
      decodedPathname === '/VisionPOS-Android.html') &&
    (req.method === 'GET' || req.method === 'HEAD')
  ) {
    const redirectTarget = decodedPathname.endsWith('.apk')
      ? '/' + encodeURIComponent('即庫系統.apk')
      : '/' + encodeURIComponent('即庫系統.html');
    res.writeHead(302, { ...SECURITY_HEADERS, Location: redirectTarget });
    res.end();
    return;
  }
  if (
    (decodedPathname === '/即庫系統.apk' || decodedPathname === '/即庫系統.html') &&
    (req.method === 'GET' || req.method === 'HEAD')
  ) {
    const bundleName = decodedPathname.slice(1);
    const bundlePath = path.join(__dirname, bundleName);
    if (fs.existsSync(bundlePath)) {
      const stat = fs.statSync(bundlePath);
      const isApk = bundleName.endsWith('.apk');
      const asciiFallback = isApk ? 'JiKu-System.apk' : 'JiKu-System.html';
      const utf8Encoded = encodeURIComponent(bundleName);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': isApk ? 'application/vnd.android.package-archive' : 'text/html; charset=utf-8',
        'Content-Length': stat.size,
        'Content-Disposition': isApk
          ? `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`
          : `inline; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
        'Cache-Control': 'no-cache'
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        fs.createReadStream(bundlePath).pipe(res);
      }
      return;
    }
  }

  // 9. Static File Serving with In-Memory Brotli/Gzip Pre-Compression & ETag 304 Revalidation
  const publicRoot = path.resolve(PUBLIC_DIR);
  let targetStaticPath = decodedPathname;
  if (targetStaticPath === '/') {
    targetStaticPath = '/index.html';
  } else if (targetStaticPath === '/admin' || targetStaticPath === '/admin/') {
    targetStaticPath = '/admin.html';
  }
  const relPath = path.posix.normalize(targetStaticPath).replace(/^\/+/, '');
  const filePath = path.resolve(publicRoot, relPath || 'index.html');

  if (filePath !== publicRoot && !filePath.startsWith(publicRoot + path.sep)) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const etag = `W/"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        ...SECURITY_HEADERS,
        ETag: etag,
        'Cache-Control': 'public, max-age=0, must-revalidate'
      });
      res.end();
      return;
    }

    if (COMPRESSIBLE_EXTS.has(ext) && stats.size <= 2 * 1024 * 1024) {
      let cached = staticAssetCache.get(filePath);
      if (!cached || cached.mtimeMs !== stats.mtimeMs || cached.size !== stats.size) {
        try {
          const rawBuf = fs.readFileSync(filePath);
          const brBuf = zlib.brotliCompressSync(rawBuf, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 }
          });
          const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
          cached = { mtimeMs: stats.mtimeMs, size: stats.size, etag, rawBuf, brBuf, gzBuf };
          staticAssetCache.set(filePath, cached);
        } catch (_) {
          cached = null;
        }
      }

      if (cached) {
        const acceptEnc = req.headers['accept-encoding'] || '';
        const headers = {
          ...SECURITY_HEADERS,
          'Content-Type': contentType,
          ETag: etag,
          'Cache-Control': 'public, max-age=0, must-revalidate',
          Vary: 'Accept-Encoding'
        };
        if (acceptEnc.includes('br')) {
          headers['Content-Encoding'] = 'br';
          headers['Content-Length'] = cached.brBuf.length;
          res.writeHead(200, headers);
          res.end(cached.brBuf);
          return;
        }
        if (acceptEnc.includes('gzip')) {
          headers['Content-Encoding'] = 'gzip';
          headers['Content-Length'] = cached.gzBuf.length;
          res.writeHead(200, headers);
          res.end(cached.gzBuf);
          return;
        }
        headers['Content-Length'] = cached.rawBuf.length;
        res.writeHead(200, headers);
        res.end(cached.rawBuf);
        return;
      }
    }

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      ETag: etag,
      'Cache-Control': 'public, max-age=0, must-revalidate'
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.on('close', () => {
  gdriveSync.stop();
  clearInterval(sseHeartbeatTimer);
  if (latencyTracker && latencyTracker._lagTimer) {
    clearInterval(latencyTracker._lagTimer);
  }
  for (const clientRes of sseClients) {
    try {
      clientRes.end();
    } catch (_) {}
  }
  sseClients.clear();
});

if (require.main === module) {
  const shutdown = () => {
    flushDiskWriteSync();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(PORT, HOST, () => {
    const displayHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
    console.log(`[VisionPOS] Ultra-Low-Latency Edge Server running on http://${displayHost}:${PORT}`);
    console.log(`[VisionPOS] Web Admin Console available at http://${displayHost}:${PORT}/admin`);
  });
}

module.exports = {
  server,
  store,
  flushDiskWriteSync,
  catalogIndex,
  adminAuth,
  gdriveSync
};
