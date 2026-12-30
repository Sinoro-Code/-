'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ENGINE_CODE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vision-engine.js'), 'utf8');
const APP_CODE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

function paintScenePattern(pixels, width, height, patternId) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      let r = 20;
      let g = 25;
      let b = 30;
      const nx = x / width;
      const ny = y / height;
      const inCenter = nx > 0.25 && nx < 0.75 && ny > 0.25 && ny < 0.75;

      if (patternId === 'coffee') {
        if (inCenter) {
          const stripe = ((x >> 3) + (y >> 3)) % 2 === 0;
          r = stripe ? 210 : 120;
          g = stripe ? 130 : 60;
          b = stripe ? 30 : 15;
        } else {
          r = 35; g = 40; b = 48;
        }
      } else if (patternId === 'matcha') {
        if (inCenter) {
          const ring = Math.abs(nx - 0.5) + Math.abs(ny - 0.5) < 0.22;
          r = ring ? 230 : 25;
          g = ring ? 250 : 175;
          b = ring ? 235 : 70;
        } else {
          r = 25; g = 32; b = 38;
        }
      } else if (patternId === 'berry') {
        if (inCenter) {
          const check = ((x >> 4) % 2) ^ ((y >> 4) % 2);
          r = check ? 225 : 65;
          g = check ? 40 : 15;
          b = check ? 190 : 120;
        } else {
          r = 30; g = 24; b = 36;
        }
      }
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    }
  }
}

function makeClassList(initial) {
  const set = new Set(initial || []);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains: (c) => set.has(c)
  };
}

function createCanvasCtx(canvas) {
  function ensurePixels() {
    const w = Math.max(1, canvas.width | 0);
    const h = Math.max(1, canvas.height | 0);
    if (!canvas._pixels || canvas._pixels.length !== w * h * 4) {
      canvas._pixels = new Uint8ClampedArray(w * h * 4);
    }
    return { w, h, buf: canvas._pixels };
  }

  return {
    fillStyle: '#000',
    strokeStyle: '#000',
    font: '12px sans-serif',
    textAlign: 'center',
    lineWidth: 1,
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    fillRect: (x, y, w, h) => {
      ensurePixels();
    },
    fillText: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arc: () => {},
    ellipse: () => {},
    roundRect: () => {},
    quadraticCurveTo: () => {},
    closePath: () => {},
    fill: () => {},
    stroke: () => {},
    save: () => {},
    restore: () => {},
    translate: () => {},
    rotate: () => {},
    scale: () => {},
    drawImage: function (...args) {
      const dstInfo = ensurePixels();
      const src = args[0];
      if (!src) return;
      const srcW = src.videoWidth || src.naturalWidth || src.width || 640;
      const srcH = src.videoHeight || src.naturalHeight || src.height || 480;
      let sx = 0, sy = 0, sw = srcW, sh = srcH;
      let dx = 0, dy = 0, dw = dstInfo.w, dh = dstInfo.h;
      if (args.length === 9) {
        [, sx, sy, sw, sh, dx, dy, dw, dh] = args;
      } else if (args.length === 5) {
        [, dx, dy, dw, dh] = args;
      } else if (args.length === 3) {
        [, dx, dy] = args;
        dw = srcW;
        dh = srcH;
      }
      const srcPix = src._pixels;
      if (!srcPix) return;

      for (let y = 0; y < dh; y++) {
        const ty = dy + y;
        if (ty < 0 || ty >= dstInfo.h) continue;
        const fy = Math.min(srcH - 1, Math.max(0, Math.floor(sy + ((y + 0.5) * sh) / Math.max(1, dh))));
        for (let x = 0; x < dw; x++) {
          const tx = dx + x;
          if (tx < 0 || tx >= dstInfo.w) continue;
          const fx = Math.min(srcW - 1, Math.max(0, Math.floor(sx + ((x + 0.5) * sw) / Math.max(1, dw))));
          const sp = (fy * srcW + fx) * 4;
          const dp = (ty * dstInfo.w + tx) * 4;
          dstInfo.buf[dp] = srcPix[sp];
          dstInfo.buf[dp + 1] = srcPix[sp + 1];
          dstInfo.buf[dp + 2] = srcPix[sp + 2];
          dstInfo.buf[dp + 3] = 255;
        }
      }
    },
    getImageData: (x, y, w, h) => {
      const { buf } = ensurePixels();
      return { data: buf };
    }
  };
}

function createMockElement(id, tagName = 'DIV', onFocus = null) {
  const listeners = new Map();
  const attrs = new Map();
  const styleProps = new Map();
  let _innerHTML = '';

  const elem = {
    id,
    tagName,
    value: '',
    textContent: '',
    selectionStart: null,
    selectionEnd: null,
    width: id === 'stage-canvas' ? 640 : 128,
    height: id === 'stage-canvas' ? 480 : 128,
    videoWidth: 640,
    videoHeight: 480,
    readyState: 4,
    srcObject: null,
    _pixels: id.includes('video') ? new Uint8ClampedArray(640 * 480 * 4) : null,
    classList: makeClassList(
      id === 'view-register' ||
        id === 'view-form-modal' ||
        id === 'recognized-product-card' ||
        id === 'card-context-menu-backdrop' ||
        id === 'delete-confirm-backdrop' ||
        id === 'photo-preview-backdrop' ||
        id === 'btn-modal-delete'
        ? ['hidden']
        : []
    ),
    style: {
      setProperty: (k, v) => styleProps.set(k, v),
      getPropertyValue: (k) => styleProps.get(k) || ''
    },
    parentNode: {
      classList: makeClassList()
    },
    closest: (sel) => (sel === '.input-inline-group' ? elem.parentNode : null),
    setSelectionRange: (s, e) => {
      elem.selectionStart = s;
      elem.selectionEnd = e;
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (ev) => {
      const type = typeof ev === 'string' ? ev : ev.type;
      const eventObj = typeof ev === 'string' ? { type } : ev;
      if (!eventObj.target) eventObj.target = elem;
      if (!eventObj.preventDefault) eventObj.preventDefault = () => {};
      if (!eventObj.stopPropagation) eventObj.stopPropagation = () => {};
      const list = listeners.get(type) || [];
      for (const fn of list) fn(eventObj);
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (k === 'src' ? elem._src || '' : attrs.get(k) || null),
    removeAttribute: (k) => attrs.delete(k),
    focus: () => {
      if (typeof onFocus === 'function') onFocus(elem);
    },
    blur: () => {},
    reset: () => {},
    play: () => Promise.resolve(),
    querySelectorAll: (sel) => {
      if (sel === '.roi-corner') {
        return [{ style: {} }, { style: {} }, { style: {} }, { style: {} }];
      }
      return [];
    },
    getContext: () => createCanvasCtx(elem),
    toDataURL: (mime) => {
      const type = mime || 'image/png';
      // Sample 8x8 pixels so Image mock can reconstruct distinct patterns for neural extraction
      const w = Math.max(1, elem.width | 0);
      const h = Math.max(1, elem.height | 0);
      const sample = new Uint8Array(8 * 8 * 3);
      if (elem._pixels) {
        let p = 0;
        for (let sy = 0; sy < 8; sy++) {
          const iy = Math.floor(((sy + 0.5) * h) / 8);
          for (let sx = 0; sx < 8; sx++) {
            const ix = Math.floor(((sx + 0.5) * w) / 8);
            const idx = (iy * w + ix) * 4;
            sample[p++] = elem._pixels[idx];
            sample[p++] = elem._pixels[idx + 1];
            sample[p++] = elem._pixels[idx + 2];
          }
        }
      }
      return `data:${type};base64,${Buffer.from(sample).toString('base64')}`;
    }
  };

  Object.defineProperty(elem, 'src', {
    get() {
      return elem._src || '';
    },
    set(val) {
      elem._src = val;
    }
  });
  Object.defineProperty(elem, 'innerHTML', {
    get() {
      return _innerHTML;
    },
    set(val) {
      _innerHTML = String(val || '');
    }
  });
  return elem;
}

function createHarness(options = {}) {
  const localMap = options.localMap || new Map();
  const idbStores = options.idbStores || {
    kv: options.idbMap || new Map(),
    products: new Map(),
    media: new Map()
  };
  const idbState = options.idbState || {
    version:
      options.initialIdbVersion !== undefined
        ? options.initialIdbVersion
        : idbStores.kv.has('meta') || idbStores.products.size > 0
          ? 2
          : 1
  };
  const storeMeta = new Map([
    ['kv', {}],
    ['products', { keyPath: 'id' }],
    ['media', { keyPath: 'productId' }]
  ]);
  const createdStores = new Set(['kv']);
  if (idbState.version >= 2) {
    createdStores.add('products');
    createdStores.add('media');
  }

  const elements = new Map();
  const windowListeners = new Map();
  const docListeners = new Map();
  const headChildren = [];
  const timers = new Map();
  let nextTimerId = 1;
  let timeOffsetMs = 0;

  const MockDate = function (...args) {
    if (args.length === 0) return new Date(Date.now() + timeOffsetMs);
    return new Date(...args);
  };
  MockDate.prototype = Date.prototype;
  MockDate.now = () => Date.now() + timeOffsetMs;
  MockDate.parse = Date.parse;
  MockDate.UTC = Date.UTC;

  let focusedId = null;
  const knownIds = [
    'merchant-workspace', 'viewport-section', 'viewport-container', 'camera-video', 'stage-canvas',
    'hud-overlay', 'hud-scan-dot', 'hud-live-label', 'hud-live-badge', 'roi-reticle',
    'merchant-bottom-nav', 'tab-btn-scan', 'tab-btn-register', 'tab-label-scan', 'tab-label-register',
    'view-scan', 'view-register', 'view-form-modal', 'inventory-cards-list',
    'recognized-product-card', 'rec-img', 'rec-name', 'rec-price', 'rec-stock', 'rec-expiry', 'rec-cost',
    'floating-capture-dock', 'btn-jump-register',
    'card-context-menu-backdrop', 'card-context-menu', 'btn-ctx-edit', 'btn-ctx-delete', 'btn-ctx-cancel',
    'delete-confirm-backdrop', 'delete-confirm-modal', 'delete-confirm-text', 'delete-confirm-prod-name',
    'btn-cancel-delete', 'btn-confirm-delete',
    'reg-capture-bar', 'reg-camera-video', 'reg-photo-grid',
    'reg-slot-0', 'reg-slot-1', 'reg-slot-2', 'reg-slot-3', 'reg-slot-4',
    'reg-slot-5', 'reg-slot-6', 'reg-slot-7', 'reg-slot-8', 'reg-slot-9',
    'btn-capture-frame', 'register-product-form', 'reg-id', 'reg-name', 'reg-price', 'reg-stock',
    'reg-expiry-group', 'reg-expiry-segments', 'reg-expiry-year', 'reg-expiry-month', 'reg-expiry-day',
    'reg-expiry', 'reg-cost', 'reg-sku', 'reg-barcode', 'reg-category', 'reg-unit', 'reg-location',
    'reg-spec', 'btn-submit-reg', 'btn-reset-reg-form', 'btn-modal-delete',
    'photo-preview-backdrop', 'btn-close-photo-preview', 'photo-preview-img',
    'btn-server-sync', 'hud-sync-dot', 'hud-sync-label',
    'server-sync-backdrop', 'server-sync-modal', 'server-sync-title', 'server-sync-status',
    'server-sync-form', 'server-sync-url', 'server-sync-pin', 'server-sync-feedback',
    'btn-server-sync-cancel', 'btn-server-sync-disconnect', 'btn-server-sync-save',
    'toast-stack'
  ];

  for (const id of knownIds) {
    const tag =
      id.startsWith('reg-') &&
      !id.startsWith('reg-slot') &&
      !id.includes('video') &&
      !id.includes('bar') &&
      !id.includes('grid') &&
      !id.includes('group') &&
      !id.includes('segments')
        ? 'INPUT'
        : id === 'server-sync-url' || id === 'server-sync-pin'
          ? 'INPUT'
          : 'DIV';
    elements.set(id, createMockElement(id, tag, (focusedEl) => { focusedId = focusedEl.id; }));
  }

  for (const hiddenId of ['btn-server-sync', 'server-sync-backdrop', 'server-sync-feedback', 'btn-server-sync-disconnect']) {
    elements.get(hiddenId).classList.add('hidden');
  }

  const expiryGroupEl = elements.get('reg-expiry-group');
  for (const expChildId of ['reg-expiry', 'reg-expiry-year', 'reg-expiry-month', 'reg-expiry-day', 'reg-expiry-segments']) {
    elements.get(expChildId).parentNode = expiryGroupEl;
  }

  paintScenePattern(elements.get('camera-video')._pixels, 640, 480, options.initialPattern || 'coffee');
  elements.get('reg-camera-video')._pixels = elements.get('camera-video')._pixels;

  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const mockIndexedDB = {
    open: (_name, requestedVersion = 1) => {
      const req = {
        result: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null
      };
      const db = {
        objectStoreNames: {
          contains: (storeName) => createdStores.has(storeName)
        },
        createObjectStore: (storeName, opts = {}) => {
          createdStores.add(storeName);
          if (!idbStores[storeName]) idbStores[storeName] = new Map();
          if (opts && opts.keyPath) {
            storeMeta.set(storeName, { keyPath: opts.keyPath });
          } else if (!storeMeta.has(storeName)) {
            storeMeta.set(storeName, {});
          }
          return { name: storeName };
        },
        transaction: (storeNames, mode = 'readonly') => {
          const allowed = Array.isArray(storeNames) ? storeNames : [storeNames];
          let pendingAsync = 0;
          let initDone = false;
          let completed = false;
          const tx = {
            mode,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: (storeName) => {
              if (!allowed.includes(storeName) || !createdStores.has(storeName)) {
                throw new Error('Store not in transaction: ' + storeName);
              }
              const storeMap = idbStores[storeName] || (idbStores[storeName] = new Map());
              const meta = storeMeta.get(storeName) || {};
              return {
                get: (k) => {
                  const r = { result: null, onsuccess: null, onerror: null };
                  pendingAsync++;
                  queueMicrotask(() => {
                    r.result = storeMap.has(k) ? cloneVal(storeMap.get(k)) : undefined;
                    if (r.onsuccess) r.onsuccess({ target: { result: r.result } });
                    pendingAsync--;
                    maybeComplete();
                  });
                  return r;
                },
                put: (val, explicitKey) => {
                  const cloned = cloneVal(val);
                  const key = meta.keyPath ? cloned[meta.keyPath] : explicitKey;
                  storeMap.set(key, cloned);
                  return { result: key };
                },
                delete: (k) => {
                  storeMap.delete(k);
                  return { result: undefined };
                },
                clear: () => {
                  storeMap.clear();
                  return { result: undefined };
                },
                openCursor: () => {
                  const r = { result: null, onsuccess: null, onerror: null };
                  const snapshot = Array.from(storeMap.values()).map((v) => cloneVal(v));
                  let idx = 0;
                  pendingAsync++;
                  function stepCursor() {
                    queueMicrotask(() => {
                      if (idx < snapshot.length) {
                        const value = snapshot[idx];
                        const cursor = {
                          value,
                          continue: () => {
                            idx++;
                            stepCursor();
                          }
                        };
                        r.result = cursor;
                        if (r.onsuccess) r.onsuccess({ target: { result: cursor } });
                      } else {
                        r.result = null;
                        if (r.onsuccess) r.onsuccess({ target: { result: null } });
                        pendingAsync--;
                        maybeComplete();
                      }
                    });
                  }
                  stepCursor();
                  return r;
                }
              };
            }
          };
          function maybeComplete() {
            if (!initDone || pendingAsync > 0 || completed) return;
            completed = true;
            queueMicrotask(() => {
              if (tx.oncomplete) tx.oncomplete();
            });
          }
          queueMicrotask(() => {
            initDone = true;
            maybeComplete();
          });
          return tx;
        }
      };

      queueMicrotask(() => {
        req.result = db;
        if (requestedVersion > idbState.version) {
          if (req.onupgradeneeded) {
            req.onupgradeneeded({ target: { result: db } });
          }
          idbState.version = requestedVersion;
        }
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    }
  };

  class MockImage {
    constructor() {
      this._src = '';
      this.naturalWidth = 128;
      this.naturalHeight = 128;
      this.width = 128;
      this.height = 128;
      this._pixels = new Uint8ClampedArray(128 * 128 * 4);
      this.onload = null;
      this.onerror = null;
    }
    get src() {
      return this._src;
    }
    set src(val) {
      this._src = String(val || '');
      const b64Idx = this._src.indexOf('base64,');
      if (b64Idx !== -1) {
        try {
          const sample = Buffer.from(this._src.slice(b64Idx + 7), 'base64');
          if (sample.length >= 8 * 8 * 3) {
            for (let y = 0; y < 128; y++) {
              const sy = Math.floor((y * 8) / 128);
              for (let x = 0; x < 128; x++) {
                const sx = Math.floor((x * 8) / 128);
                const sp = (sy * 8 + sx) * 3;
                const dp = (y * 128 + x) * 4;
                this._pixels[dp] = sample[sp];
                this._pixels[dp + 1] = sample[sp + 1];
                this._pixels[dp + 2] = sample[sp + 2];
                this._pixels[dp + 3] = 255;
              }
            }
          }
        } catch (_) {}
      }
      queueMicrotask(() => {
        if (this.onload) this.onload();
      });
    }
  }

  const localStorage = {
    getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
    setItem: (k, v) => {
      if (options.onLocalStorageSet) options.onLocalStorageSet(k, v);
      localMap.set(k, String(v));
    },
    removeItem: (k) => {
      localMap.delete(k);
    }
  };

  const neuralMetrics = {
    loadCalls: 0,
    inferCalls: 0,
    dataCalls: 0,
    dataSyncCalls: 0,
    disposeCalls: 0
  };
  let deferNextData = false;
  const pendingDataResolvers = [];

  const streamLog = [];
  let deferGetUserMedia = Boolean(options.deferGetUserMedia);
  const deferredGetUserMedia = [];

  function computeNeuralFeature(inputElem) {
    const vec = new Float32Array(1280);
    const pix = inputElem && inputElem._pixels;
    if (!pix || pix.length === 0) return vec;
    let sumR = 0, sumG = 0, sumB = 0, cnt = 0;
    for (let i = 0; i < pix.length; i += 64) {
      sumR += pix[i];
      sumG += pix[i + 1];
      sumB += pix[i + 2];
      cnt++;
    }
    const mr = sumR / Math.max(1, cnt);
    const mg = sumG / Math.max(1, cnt);
    const mb = sumB / Math.max(1, cnt);
    for (let k = 0; k < 1280; k++) {
      const phase = (k / 1280) * Math.PI * 2;
      vec[k] =
        Math.sin(phase + mr * 0.025) +
        Math.cos(phase * 2 + mg * 0.025) +
        Math.sin(phase * 3 + mb * 0.025);
    }
    return vec;
  }

  function createMockNeuralGlobals() {
    const tfObj = {
      setBackend: async () => true,
      ready: async () => true,
      backend: () => null,
      tidy: (fn) => fn(),
      zeros: () => ({}),
      io: {
        listModels: async () => ({})
      }
    };
    const mobilenetObj = {
      load: async () => {
        neuralMetrics.loadCalls++;
        return {
          model: { save: async () => ({}) },
          infer: (inputElem) => {
            neuralMetrics.inferCalls++;
            const hasPixels = Boolean(inputElem && inputElem._pixels);
            return {
              data: () => {
                neuralMetrics.dataCalls++;
                const vec = computeNeuralFeature(inputElem);
                if (deferNextData && hasPixels) {
                  deferNextData = false;
                  return new Promise((resolve) => {
                    pendingDataResolvers.push(() => resolve(vec));
                  });
                }
                return Promise.resolve(vec);
              },
              dataSync: () => {
                neuralMetrics.dataSyncCalls++;
                return computeNeuralFeature(inputElem);
              },
              dispose: () => {
                neuralMetrics.disposeCalls++;
              }
            };
          }
        };
      }
    };
    return { tf: tfObj, mobilenet: mobilenetObj };
  }

  const sandbox = {
    Buffer,
    console,
    Math,
    Date: MockDate,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    Map,
    Set,
    Promise,
    Error,
    Float32Array,
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    performance,
    encodeURIComponent,
    decodeURIComponent,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, delay: Number(delay) || 0 });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    indexedDB: mockIndexedDB,
    localStorage,
    URL,
    EventSource: options.EventSource,
    VisionPOSAndroid: options.VisionPOSAndroid,
    fetch: options.fetch,
    Image: MockImage,
    location: options.location || { protocol: 'https:', hostname: 'visionpos.local' },
    navigator: {
      userAgent: 'Android Test Harness',
      mediaDevices: {
        getUserMedia: () => {
          const entry = {
            id: streamLog.length + 1,
            stopCalls: 0
          };
          streamLog.push(entry);
          const streamObj = {
            _id: entry.id,
            getTracks: () => [
              {
                stop: () => {
                  entry.stopCalls++;
                },
                label: 'camera2 0, facing back',
                getCapabilities: () => ({})
              }
            ],
            getVideoTracks: () => [
              {
                stop: () => {
                  entry.stopCalls++;
                },
                label: 'camera2 0, facing back',
                getCapabilities: () => ({})
              }
            ]
          };
          if (deferGetUserMedia) {
            return new Promise((resolve, reject) => {
              deferredGetUserMedia.push({
                entry,
                resolve: () => resolve(streamObj),
                reject
              });
            });
          }
          return Promise.resolve(streamObj);
        }
      }
    },
    document: {
      hidden: false,
      activeElement: null,
      head: {
        appendChild: (node) => {
          node.parentNode = {
            removeChild: (child) => {
              const idx = headChildren.indexOf(child);
              if (idx >= 0) headChildren.splice(idx, 1);
              child.parentNode = null;
            }
          };
          headChildren.push(node);
          if (node && typeof node.onerror === 'function') {
            queueMicrotask(() => node.onerror(new Error('offline')));
          }
        }
      },
      documentElement: { clientHeight: 800, scrollHeight: 800, scrollTop: 0 },
      body: { scrollHeight: 800, scrollTop: 0 },
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => {
        const m = /script\[data-neural-src="([^"]+)"\]/.exec(sel || '');
        if (m) {
          return headChildren.find((n) => n.getAttribute && n.getAttribute('data-neural-src') === m[1]) || null;
        }
        return null;
      },
      createElement: (tag) => {
        if (tag === 'canvas') return createMockElement('offscreen-' + Math.random(), 'CANVAS');
        const attrs = new Map();
        const listeners = new Map();
        return {
          tagName: String(tag || 'DIV').toUpperCase(),
          setAttribute: (k, v) => attrs.set(k, String(v)),
          getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
          removeAttribute: (k) => attrs.delete(k),
          addEventListener: (t, fn) => {
            if (!listeners.has(t)) listeners.set(t, []);
            listeners.get(t).push(fn);
          }
        };
      },
      addEventListener: (type, fn) => {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      }
    }
  };

  if (options.withNeuralModel) {
    const mocks = createMockNeuralGlobals();
    sandbox.tf = mocks.tf;
    sandbox.mobilenet = mocks.mobilenet;
  }

  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, []);
    windowListeners.get(type).push(fn);
  };

  vm.createContext(sandbox);
  vm.runInContext(ENGINE_CODE, sandbox, { filename: 'vision-engine.js' });
  vm.runInContext(APP_CODE, sandbox, { filename: 'app.js' });

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async function boot() {
    const domHandlers = windowListeners.get('DOMContentLoaded') || [];
    for (const h of domHandlers) {
      await h();
    }
    await flushMicrotasks(16);
  }

  async function runMatchingTimers(predicate) {
    const matching = Array.from(timers.values()).filter(predicate);
    for (const t of matching) {
      if (timers.has(t.id)) {
        timers.delete(t.id);
        t.fn();
        await flushMicrotasks(12);
      }
    }
    return matching.length;
  }

  return {
    sandbox,
    elements,
    timers,
    localMap,
    idbMap: idbStores.kv,
    idbStores,
    idbState,
    neuralMetrics,
    streamLog,
    deferredGetUserMedia,
    boot,
    flushMicrotasks,
    runMatchingTimers,
    advanceTime: (ms) => {
      timeOffsetMs += Number(ms) || 0;
    },
    attachMockNeuralModels: () => {
      const mocks = createMockNeuralGlobals();
      sandbox.tf = mocks.tf;
      sandbox.mobilenet = mocks.mobilenet;
    },
    setDeferNextNeuralData: (val) => {
      deferNextData = Boolean(val);
    },
    setDeferGetUserMedia: (val) => {
      deferGetUserMedia = Boolean(val);
    },
    resolveGetUserMediaAt: async (index) => {
      const item = deferredGetUserMedia[index];
      if (item && item.resolve) {
        item.resolve();
      }
      await flushMicrotasks(16);
    },
    resolvePendingNeuralData: async () => {
      while (pendingDataResolvers.length > 0) {
        const fn = pendingDataResolvers.shift();
        fn();
      }
      await flushMicrotasks(12);
    },
    dispatchWindowEvent: async (type) => {
      const list = windowListeners.get(type) || [];
      for (const fn of list) fn({ type });
      await flushMicrotasks(16);
    },
    dispatchDocEvent: async (type, eventInit = {}) => {
      const ev = Object.assign({ type, defaultPrevented: false }, eventInit);
      if (typeof ev.preventDefault !== 'function') {
        ev.preventDefault = () => {
          ev.defaultPrevented = true;
        };
      }
      const list = docListeners.get(type) || [];
      for (const fn of list) fn(ev);
      await flushMicrotasks(16);
      return ev;
    },
    setCameraPattern: (patternId) => {
      paintScenePattern(elements.get('camera-video')._pixels, 640, 480, patternId);
    },
    getFocusedId: () => focusedId,
    clearFocusedId: () => {
      focusedId = null;
    }
  };
}

describe('app.js Phase 1 & Phase 2 suite', () => {
  it('1. New and edited products persist neuralDescriptors, photoDescriptorSlots, photoNeuralSlots, and v5 without _f32* leaks while splitting high-res media to IDB', async () => {
    const h = createHarness({ withNeuralModel: true, initialPattern: 'coffee' });
    await h.boot();

    // Click 📸 拍照 on scan tab (captures slot 0 & opens form tab)
    h.elements.get('btn-jump-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(12);

    // Capture a second angle in slot 1
    h.setCameraPattern('matcha');
    h.elements.get('btn-capture-frame').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(12);

    // Fill required fields and save
    h.elements.get('reg-name').value = '精品拿鐵豆';
    h.elements.get('reg-price').value = '480';
    h.elements.get('reg-stock').value = '12';
    h.elements.get('reg-expiry').value = '2027-06-01';
    h.elements.get('reg-cost').value = '250';
    h.elements.get('reg-category').value = '咖啡';

    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(16);

    const rawStored = h.localMap.get('vision_pos_edge_store_v1');
    assert.ok(rawStored);
    assert.equal(rawStored.includes('_f32Neural'), false);
    assert.equal(rawStored.includes('_f32Descs'), false);

    const saved = JSON.parse(rawStored).products[0];
    assert.equal(saved.name, '精品拿鐵豆');
    assert.equal(saved.descriptorVersion, 5);
    assert.equal(saved.neuralDescriptors.length, 2);
    assert.ok(saved.neuralDescriptors[0].startsWith('N2:'));
    assert.equal(saved.photoFullSlots, undefined);
    assert.equal(saved.photoDescriptorSlots.filter(Boolean).length, 2);
    assert.equal(saved.photoNeuralSlots.filter(Boolean).length, 2);

    const idbProd = h.idbStores.products.get(saved.id);
    assert.ok(idbProd);
    assert.equal(idbProd.photoFullSlots, undefined);
    assert.equal(idbProd.descriptorVersion, 5);

    const idbMedia = h.idbStores.media.get(saved.id);
    assert.ok(idbMedia && Array.isArray(idbMedia.photoFullSlots));
    assert.equal(idbMedia.photoFullSlots.filter(Boolean).length, 2);

    // Run scan so recognized card binds, then long-press (500ms) -> 編輯 -> save again
    await h.runMatchingTimers((t) => t.delay === 0);
    h.elements.get('recognized-product-card').dispatchEvent({ type: 'mousedown', button: 0, clientX: 10, clientY: 10 });
    await h.runMatchingTimers((t) => t.delay === 500);
    h.elements.get('btn-ctx-edit').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(12);

    h.elements.get('reg-name').value = '精品拿鐵豆(改)';
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(16);

    const updated = JSON.parse(h.localMap.get('vision_pos_edge_store_v1')).products[0];
    assert.equal(updated.name, '精品拿鐵豆(改)');
    assert.equal(updated.descriptorVersion, 5);
    assert.equal(updated.neuralDescriptors.length, 2);
    assert.equal(updated.photoDescriptorSlots.filter(Boolean).length, 2);
    assert.equal(updated.photoNeuralSlots.filter(Boolean).length, 2);

    const updatedMedia = h.idbStores.media.get(saved.id);
    assert.ok(updatedMedia && updatedMedia.photoFullSlots.filter(Boolean).length === 2);
    assert.equal(h.neuralMetrics.dataSyncCalls, 0);
  });

  it('2. Editing legacy product and deleting or adding photos preserves existing CCVD descriptors across slots', async () => {
    const h0 = createHarness({ withNeuralModel: false, initialPattern: 'coffee' });
    const ve = h0.sandbox.VisionEngine;
    const legacyDescs = [];
    for (let i = 0; i < 12; i++) {
      const vec = new Float32Array(ve.DESCRIPTOR_DIM);
      vec[i * 3] = 1.0;
      vec[i * 3 + 1] = 0.5;
      legacyDescs.push(ve.packDescriptorInt8(vec));
    }

    // Seed matching coffee pattern descriptor in slot 0 so scan matches the legacy product immediately
    const camEl = h0.elements.get('camera-video');
    const sig = ve.captureFrameSignature(camEl, { sx: 171, sy: 91, sw: 298, sh: 298 }, true);
    legacyDescs[0] = sig.descriptor;

    const localMap = new Map();
    localMap.set(
      'vision_pos_edge_store_v1',
      JSON.stringify({
        updatedAt: Date.now(),
        products: [
          {
            id: 'legacy-1',
            name: '舊版三圖商品',
            price: 199,
            cost: 90,
            stock: 8,
            expiryDate: '2027-01-01',
            category: '測試',
            thumbnail: 'data:image/webp;base64,AAAA',
            photoSlots: ['data:image/webp;base64,AAA1', 'data:image/webp;base64,AAA2', 'data:image/webp;base64,AAA3', null, null, null, null, null, null, null],
            descriptors: legacyDescs,
            isCameraRegistered: true
          }
        ]
      })
    );

    const h = createHarness({ withNeuralModel: false, initialPattern: 'coffee', localMap });
    await h.boot();
    await h.runMatchingTimers((t) => t.delay === 0);

    // Open edit via long-press on recognized product card
    assert.equal(h.elements.get('recognized-product-card').classList.contains('hidden'), false);
    h.elements.get('recognized-product-card').dispatchEvent({ type: 'mousedown', button: 0, clientX: 10, clientY: 10 });
    await h.runMatchingTimers((t) => t.delay === 500);
    h.elements.get('btn-ctx-edit').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();

    // Delete slot 0 via 500ms long press + confirm
    h.elements.get('reg-slot-0').dispatchEvent({ type: 'mousedown', button: 0, clientX: 5, clientY: 5 });
    await h.runMatchingTimers((t) => t.delay === 500);
    h.elements.get('btn-confirm-delete').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();

    // Save edited product: slots 1 & 2 (8 remaining descriptors) must NOT be wiped or truncated to 4
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(12);

    const saved = JSON.parse(h.localMap.get('vision_pos_edge_store_v1')).products[0];
    assert.equal(saved.descriptors.length, 8);
  });

  it('3. Startup upgrade converts products to CCVD v5 + MobileNetV2 without ReferenceError and persists to IDB v2', async () => {
    const h0 = createHarness({ withNeuralModel: true, initialPattern: 'matcha' });
    const camEl = h0.elements.get('camera-video');
    const sig = h0.sandbox.VisionEngine.captureFrameSignature(camEl, { sx: 171, sy: 91, sw: 298, sh: 298 }, true);

    const c = h0.sandbox.document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    c.getContext('2d').drawImage(camEl, 171, 91, 298, 298, 0, 0, 128, 128);
    const thumbUrl = c.toDataURL('image/webp', 0.6);

    const localMap = new Map();
    localMap.set(
      'vision_pos_edge_store_v1',
      JSON.stringify({
        updatedAt: Date.now(),
        products: [
          {
            id: 'upgrade-1',
            name: '待升級抹茶粉',
            price: 650,
            cost: 380,
            stock: 20,
            expiryDate: '2027-08-01',
            category: '茶飲',
            thumbnail: thumbUrl,
            photoSlots: [thumbUrl, null, null, null, null, null, null, null, null, null],
            descriptors: sig.augmentedDescriptors,
            descriptorVersion: 4,
            isCameraRegistered: true
          }
        ]
      })
    );

    const h = createHarness({ withNeuralModel: true, initialPattern: 'matcha', localMap });
    await h.boot();
    await h.flushMicrotasks(30);

    const upgraded = JSON.parse(h.localMap.get('vision_pos_edge_store_v1')).products[0];
    assert.equal(upgraded.descriptorVersion, 5);
    assert.ok(Array.isArray(upgraded.neuralDescriptors) && upgraded.neuralDescriptors.length === 1);
    assert.ok(upgraded.neuralDescriptors[0].startsWith('N2:'));
    assert.ok(Array.isArray(upgraded.photoNeuralSlots) && upgraded.photoNeuralSlots[0] === upgraded.neuralDescriptors[0]);

    const idbProd = h.idbStores.products.get('upgrade-1');
    assert.ok(idbProd);
    assert.equal(idbProd.descriptorVersion, 5);
    assert.equal(idbProd.neuralDescriptors.length, 1);
  });

  it('4. Switching away from scan tab cancels and halts background recognition scheduling', async () => {
    const h = createHarness({ withNeuralModel: false, initialPattern: 'coffee' });
    await h.boot();

    assert.ok(h.timers.size > 0, 'Expected recognition timer scheduled on scan tab');
    await h.runMatchingTimers((t) => t.delay === 0);
    assert.ok(
      Array.from(h.timers.values()).some((t) => t.delay === 55 || t.delay === 400),
      'Expected continuous loop timer on scan tab'
    );

    h.elements.get('tab-btn-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();
    assert.equal(h.timers.size, 0, 'Expected no recognition timers while on register tab');

    h.elements.get('btn-jump-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();
    assert.equal(h.timers.size, 0, 'Expected no recognition timers while on form tab');

    h.elements.get('tab-btn-scan').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();
    assert.equal(h.timers.size, 0, 'Expected no recognition timers after returning to register tab');

    h.elements.get('tab-btn-scan').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();
    assert.ok(h.timers.size > 0, 'Expected recognition timer to resume on scan tab');
  });

  it('5. Neural-ready engine asynchronously recognizes or falls back to CCVD without calling dataSync()', async () => {
    const h0 = createHarness({ withNeuralModel: true, initialPattern: 'coffee' });
    const ve = h0.sandbox.VisionEngine;
    await ve.initNeuralEngine();

    const camEl = h0.elements.get('camera-video');
    const roi = { sx: 171, sy: 91, sw: 298, sh: 298 };
    const coffeeSig = ve.captureFrameSignature(camEl, roi, true);
    const coffeeNeural = await ve.extractNeuralEmbeddingAsync(camEl, roi, true);

    h0.setCameraPattern('berry');
    const berrySig = ve.captureFrameSignature(camEl, roi, true);

    const localMap = new Map();
    localMap.set(
      'vision_pos_edge_store_v1',
      JSON.stringify({
        updatedAt: Date.now(),
        products: [
          {
            id: 'prod-coffee',
            name: '神經咖啡豆',
            price: 480,
            cost: 200,
            stock: 10,
            expiryDate: '2027-01-01',
            category: '咖啡',
            thumbnail: coffeeSig.thumbnail,
            descriptors: coffeeSig.augmentedDescriptors,
            descriptorVersion: 5,
            neuralDescriptors: [coffeeNeural],
            isCameraRegistered: true
          },
          {
            id: 'prod-berry-ccvd-only',
            name: '純CCVD莓果乾',
            price: 220,
            cost: 100,
            stock: 15,
            expiryDate: '2027-02-01',
            category: '零食',
            thumbnail: '',
            descriptors: berrySig.augmentedDescriptors,
            descriptorVersion: 5,
            isCameraRegistered: true
          }
        ]
      })
    );

    const h = createHarness({ withNeuralModel: true, initialPattern: 'berry', localMap });
    await h.boot();
    await h.runMatchingTimers((t) => t.delay === 0);
    await h.runMatchingTimers((t) => t.delay === 55);

    assert.equal(h.elements.get('recognized-product-card').classList.contains('hidden'), false);
    assert.equal(h.elements.get('rec-name').textContent, '純CCVD莓果乾');
    assert.equal(h.neuralMetrics.dataSyncCalls, 0);
    assert.ok(h.neuralMetrics.dataCalls > 0);
  });

  it('6. QuotaExceededError falls back to pointer-only localStorage while IndexedDB v2 retains full products & media across reboot', async () => {
    const localMap = new Map();
    const idbStores = { kv: new Map(), products: new Map(), media: new Map() };
    const idbState = { version: 2 };
    let throwOnProducts = true;

    const h = createHarness({
      withNeuralModel: false,
      initialPattern: 'matcha',
      localMap,
      idbStores,
      idbState,
      onLocalStorageSet: (_k, v) => {
        if (throwOnProducts && v.includes('"products"')) {
          const err = new Error('QuotaExceededError');
          err.name = 'QuotaExceededError';
          throw err;
        }
      }
    });
    await h.boot();

    h.elements.get('btn-jump-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();

    h.elements.get('reg-name').value = '配額保護商品';
    h.elements.get('reg-price').value = '300';
    h.elements.get('reg-stock').value = '5';
    h.elements.get('reg-expiry').value = '2027-03-01';
    h.elements.get('reg-cost').value = '150';
    h.elements.get('reg-category').value = '測試';

    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(16);

    const pointerParsed = JSON.parse(localMap.get('vision_pos_edge_store_v1'));
    assert.equal(pointerParsed.storageEngine, 'idb_v2');
    assert.equal(pointerParsed.count, 1);
    assert.equal(pointerParsed.products, undefined);

    assert.equal(idbStores.products.size, 1);
    const savedProd = Array.from(idbStores.products.values())[0];
    assert.equal(savedProd.name, '配額保護商品');
    assert.equal(savedProd.photoFullSlots, undefined);

    const savedMedia = idbStores.media.get(savedProd.id);
    assert.ok(savedMedia && Array.isArray(savedMedia.photoFullSlots) && savedMedia.photoFullSlots[0]);

    // Reboot fresh instance sharing localMap + idbStores + idbState
    throwOnProducts = false;
    const h2 = createHarness({
      withNeuralModel: false,
      initialPattern: 'matcha',
      localMap,
      idbStores,
      idbState
    });
    await h2.boot();
    await h2.runMatchingTimers((t) => t.delay === 0);

    assert.equal(h2.elements.get('recognized-product-card').classList.contains('hidden'), false);
    h2.elements.get('recognized-product-card').dispatchEvent({ type: 'mousedown', button: 0, clientX: 10, clientY: 10 });
    await h2.runMatchingTimers((t) => t.delay === 500);
    h2.elements.get('btn-ctx-edit').dispatchEvent({ type: 'click' });
    await h2.flushMicrotasks(12);
    h2.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h2.flushMicrotasks(16);

    const preservedMedia = idbStores.media.get(savedProd.id);
    assert.ok(preservedMedia && preservedMedia.photoFullSlots[0], 'Expected photoFullSlots preserved in IDB media after edit');
    const localAfterRecovery = JSON.parse(localMap.get('vision_pos_edge_store_v1'));
    assert.equal(localAfterRecovery.products.length, 1);
    assert.equal(localAfterRecovery.products[0].photoFullSlots, undefined);
  });

  it('7. Migrates legacy IndexedDB v1 kv snapshot into v2 split stores and hydrates high-res media during edit', async () => {
    const h0 = createHarness({ withNeuralModel: false, initialPattern: 'coffee' });
    const camEl = h0.elements.get('camera-video');
    const sig = h0.sandbox.VisionEngine.captureFrameSignature(camEl, { sx: 171, sy: 91, sw: 298, sh: 298 }, true);

    const c = h0.sandbox.document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    c.getContext('2d').drawImage(camEl, 171, 91, 298, 298, 0, 0, 128, 128);
    const thumbUrl = c.toDataURL('image/webp', 0.6);
    const fullDataUrl = 'data:image/jpeg;base64,' + 'Q'.repeat(120);

    const idbStores = {
      kv: new Map([
        [
          'store',
          {
            updatedAt: 5000,
            products: [
              {
                id: 'mig-1',
                name: '舊庫v1商品',
                price: 250,
                cost: 120,
                stock: 5,
                expiryDate: '2027-05-01',
                category: '飲料',
                thumbnail: thumbUrl,
                photoSlots: [thumbUrl, null, null, null, null, null, null, null, null, null],
                photoFullSlots: [fullDataUrl, null, null, null, null, null, null, null, null, null],
                descriptors: sig.augmentedDescriptors,
                descriptorVersion: 5,
                isCameraRegistered: true
              }
            ]
          }
        ]
      ]),
      products: new Map(),
      media: new Map()
    };

    const h = createHarness({
      withNeuralModel: false,
      initialPattern: 'coffee',
      idbStores,
      initialIdbVersion: 1
    });
    await h.boot();

    assert.equal(h.idbState.version, 2);
    assert.equal(idbStores.kv.get('meta').schemaVersion, 2);
    const migProd = idbStores.products.get('mig-1');
    assert.ok(migProd);
    assert.equal(migProd.photoFullSlots, undefined);
    const migMedia = idbStores.media.get('mig-1');
    assert.ok(migMedia && migMedia.photoFullSlots[0] === fullDataUrl);

    await h.runMatchingTimers((t) => t.delay === 0);
    h.elements.get('recognized-product-card').dispatchEvent({ type: 'mousedown', button: 0, clientX: 10, clientY: 10 });
    await h.runMatchingTimers((t) => t.delay === 500);
    h.elements.get('btn-ctx-edit').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(12);

    h.elements.get('reg-price').value = '280';
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(16);

    assert.equal(idbStores.products.get('mig-1').price, 280);
    assert.equal(idbStores.media.get('mig-1').photoFullSlots[0], fullDataUrl);
  });

  it('8. O(1) product delete removes both product metadata and media without touching sibling products', async () => {
    const h0 = createHarness({ withNeuralModel: false, initialPattern: 'coffee' });
    const camEl = h0.elements.get('camera-video');
    const coffeeSig = h0.sandbox.VisionEngine.captureFrameSignature(camEl, { sx: 171, sy: 91, sw: 298, sh: 298 }, true);

    const idbStores = {
      kv: new Map([['meta', { updatedAt: 1000, schemaVersion: 2 }]]),
      products: new Map([
        [
          'del-1',
          {
            id: 'del-1',
            name: '待刪除咖啡',
            price: 180,
            cost: 90,
            stock: 4,
            expiryDate: '2027-01-01',
            category: '咖啡',
            thumbnail: '',
            photoSlots: ['data:image/webp;base64,AAA1'],
            descriptors: coffeeSig.augmentedDescriptors,
            descriptorVersion: 5,
            isCameraRegistered: true,
            updatedAt: 2000
          }
        ],
        [
          'keep-2',
          {
            id: 'keep-2',
            name: '保留商品',
            price: 320,
            cost: 160,
            stock: 9,
            expiryDate: '2027-09-01',
            category: '茶飲',
            thumbnail: '',
            photoSlots: ['data:image/webp;base64,BBB1'],
            descriptors: [],
            descriptorVersion: 5,
            isCameraRegistered: true,
            updatedAt: 1500
          }
        ]
      ]),
      media: new Map([
        ['del-1', { productId: 'del-1', photoFullSlots: ['full-del-1'] }],
        ['keep-2', { productId: 'keep-2', photoFullSlots: ['full-keep-2'] }]
      ])
    };

    const h = createHarness({
      withNeuralModel: false,
      initialPattern: 'coffee',
      idbStores,
      initialIdbVersion: 2
    });
    await h.boot();
    await h.runMatchingTimers((t) => t.delay === 0);

    assert.equal(h.elements.get('rec-name').textContent, '待刪除咖啡');
    h.elements.get('recognized-product-card').dispatchEvent({ type: 'mousedown', button: 0, clientX: 10, clientY: 10 });
    await h.runMatchingTimers((t) => t.delay === 500);
    h.elements.get('btn-ctx-delete').dispatchEvent({ type: 'click' });
    h.elements.get('btn-confirm-delete').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(16);

    assert.equal(idbStores.products.has('del-1'), false);
    assert.equal(idbStores.media.has('del-1'), false);
    assert.equal(idbStores.products.has('keep-2'), true);
    assert.equal(idbStores.media.get('keep-2').photoFullSlots[0], 'full-keep-2');
  });

  it('9. Async neural scan throttles within 260ms, discards late results after tab switch, and resets neuralInFlight', async () => {
    const h0 = createHarness({ withNeuralModel: true, initialPattern: 'matcha' });
    const ve = h0.sandbox.VisionEngine;
    await ve.initNeuralEngine();

    const camEl = h0.elements.get('camera-video');
    const roi = { sx: 171, sy: 91, sw: 298, sh: 298 };
    const matchaSig = ve.captureFrameSignature(camEl, roi, true);
    const matchaNeural = await ve.extractNeuralEmbeddingAsync(camEl, roi, true);

    const idbStores = {
      kv: new Map([['meta', { updatedAt: 1000, schemaVersion: 2 }]]),
      products: new Map([
        [
          'n-matcha',
          {
            id: 'n-matcha',
            name: '非同步抹茶商品',
            price: 650,
            cost: 350,
            stock: 10,
            expiryDate: '2027-07-01',
            category: '茶飲',
            thumbnail: matchaSig.thumbnail,
            descriptors: matchaSig.augmentedDescriptors,
            descriptorVersion: 5,
            neuralDescriptors: [matchaNeural],
            isCameraRegistered: true,
            updatedAt: 1000
          }
        ]
      ]),
      media: new Map()
    };

    // Start looking at coffee (no match), so card stays hidden
    const h = createHarness({
      withNeuralModel: true,
      initialPattern: 'coffee',
      idbStores,
      initialIdbVersion: 2
    });
    await h.boot();
    const baseInfers = h.neuralMetrics.inferCalls;

    // Tick 1: forceEval -> runs neural infer #1
    await h.runMatchingTimers((t) => t.delay === 0);
    assert.equal(h.neuralMetrics.inferCalls, baseInfers + 1);
    assert.equal(h.neuralMetrics.dataSyncCalls, 0);
    assert.equal(h.elements.get('recognized-product-card').classList.contains('hidden'), true);

    // Tick 2 within 260ms throttle -> must NOT run another MobileNet infer
    await h.runMatchingTimers((t) => t.delay === 55);
    assert.equal(h.neuralMetrics.inferCalls, baseInfers + 1);

    // Advance clock past 260ms, point camera at matcha, defer emb.data(), launch Tick 3
    h.advanceTime(300);
    h.setCameraPattern('matcha');
    h.setDeferNextNeuralData(true);
    await h.runMatchingTimers((t) => t.delay === 55);
    assert.equal(h.neuralMetrics.inferCalls, baseInfers + 2);

    // Switch away to register tab BEFORE deferred emb.data() resolves
    h.elements.get('tab-btn-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(8);
    await h.resolvePendingNeuralData();

    // Result must be discarded while off scan tab
    assert.equal(h.elements.get('recognized-product-card').classList.contains('hidden'), true);
    assert.notEqual(h.elements.get('rec-name').textContent, '非同步抹茶商品');

    // Return to scan tab and advance >260ms -> neuralInFlight must be clear so new tick matches cleanly
    h.advanceTime(300);
    h.elements.get('tab-btn-scan').dispatchEvent({ type: 'click' });
    await h.runMatchingTimers((t) => t.delay === 0);
    assert.equal(h.neuralMetrics.inferCalls, baseInfers + 3);
    assert.equal(h.elements.get('recognized-product-card').classList.contains('hidden'), false);
    assert.equal(h.elements.get('rec-name').textContent, '非同步抹茶商品');
  });

  it('10. Retries neural engine initialization and upgrades existing catalog when online event fires', async () => {
    const h0 = createHarness({ withNeuralModel: false, initialPattern: 'matcha' });
    const camEl = h0.elements.get('camera-video');
    const matchaSig = h0.sandbox.VisionEngine.captureFrameSignature(camEl, { sx: 171, sy: 91, sw: 298, sh: 298 }, true);

    const c = h0.sandbox.document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    c.getContext('2d').drawImage(camEl, 171, 91, 298, 298, 0, 0, 128, 128);
    const thumbUrl = c.toDataURL('image/webp', 0.6);

    const idbStores = {
      kv: new Map([['meta', { updatedAt: 1000, schemaVersion: 2 }]]),
      products: new Map([
        [
          'off-1',
          {
            id: 'off-1',
            name: '離線待補升級茶飲',
            price: 420,
            cost: 210,
            stock: 6,
            expiryDate: '2027-10-01',
            category: '茶飲',
            thumbnail: thumbUrl,
            photoSlots: [thumbUrl, null, null, null, null, null, null, null, null, null],
            descriptors: matchaSig.augmentedDescriptors,
            descriptorVersion: 5,
            isCameraRegistered: true,
            updatedAt: 1000
          }
        ]
      ]),
      media: new Map()
    };

    const h = createHarness({
      withNeuralModel: false,
      initialPattern: 'matcha',
      idbStores,
      initialIdbVersion: 2
    });
    await h.boot();

    assert.equal(h.sandbox.VisionEngine.isNeuralReady(), false);
    assert.equal(h.sandbox.VisionEngine.getNeuralStatus(), 'offline');
    assert.equal(idbStores.products.get('off-1').neuralDescriptors, undefined);

    // Network recovers -> attach mock TFJS/MobileNet and fire online event
    h.attachMockNeuralModels();
    await h.dispatchWindowEvent('online');
    await h.flushMicrotasks(40);

    assert.equal(h.sandbox.VisionEngine.isNeuralReady(), true);
    assert.equal(h.sandbox.VisionEngine.getNeuralStatus(), 'ready');
    const upgradedOff = idbStores.products.get('off-1');
    assert.ok(Array.isArray(upgradedOff.neuralDescriptors) && upgradedOff.neuralDescriptors.length === 1);
    assert.ok(upgradedOff.neuralDescriptors[0].startsWith('N2:'));
  });

  it('11. Lazy inventory rendering skips off-tab DOM updates and sanitizes unsafe image URLs and quotes', async () => {
    const idbStores = {
      kv: new Map([['meta', { updatedAt: 1000, schemaVersion: 2 }]]),
      products: new Map([
        [
          'xss-1',
          {
            id: 'xss-1',
            name: `<script>'xss'</script>`,
            price: 100,
            cost: 50,
            stock: 3,
            expiryDate: '2027-01-01',
            category: '測試',
            thumbnail: 'javascript:alert(1)',
            descriptors: [],
            descriptorVersion: 5,
            isCameraRegistered: true,
            updatedAt: 1000
          }
        ]
      ]),
      media: new Map()
    };

    const h = createHarness({
      withNeuralModel: false,
      initialPattern: 'coffee',
      idbStores,
      initialIdbVersion: 2
    });
    await h.boot();

    // Must remain empty while on 'scan' tab (lazy defer)
    assert.equal(h.elements.get('inventory-cards-list').innerHTML, '');

    // Switching to 'register' tab renders with lazy img + escaped apostrophe + sanitized fallback image src
    h.elements.get('tab-btn-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();

    const listHtml = h.elements.get('inventory-cards-list').innerHTML;
    assert.ok(listHtml.includes('loading="lazy"'), 'Expected lazy-loaded thumbnail images');
    assert.ok(listHtml.includes('&lt;script&gt;&#39;xss&#39;&lt;/script&gt;'), 'Expected single quotes & HTML escaped');
    assert.equal(listHtml.includes('javascript:alert(1)'), false, 'Expected unsafe image URL to be stripped');
    assert.ok(listHtml.includes('data:image/svg+xml'), 'Expected safe fallback thumbnail data URI');
  });

  it('12. Offline outbox coalesces duplicate IDs, strips heavy media under QuotaExceededError via IDB mirror, and replays on online', async () => {
    const localMap = new Map();
    let onlineMode = false;
    const postCalls = [];

    const mockFetch = async (url, init = {}) => {
      if (!onlineMode) {
        if (String(url).includes('/api/state')) {
          return { ok: true, json: async () => ({ ok: true, products: [] }) };
        }
        throw new Error('offline');
      }
      if (String(url).includes('/api/products') && init.method === 'POST') {
        const parsed = JSON.parse(init.body || '{}');
        postCalls.push(parsed);
        return { ok: true, status: 201, json: async () => ({ ok: true, product: parsed }) };
      }
      return { ok: true, json: async () => ({ ok: true, products: [] }) };
    };

    const h = createHarness({
      withNeuralModel: false,
      initialPattern: 'coffee',
      localMap,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      fetch: mockFetch,
      onLocalStorageSet: (k, v) => {
        if (k === 'vision_pos_outbox_v1' && v.includes('photoFullSlots')) {
          const err = new Error('QuotaExceededError');
          err.name = 'QuotaExceededError';
          throw err;
        }
      }
    });
    await h.boot();

    // 1. Offline create
    h.elements.get('btn-jump-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();
    h.elements.get('reg-name').value = '離線隊列商品';
    h.elements.get('reg-price').value = '150';
    h.elements.get('reg-stock').value = '5';
    h.elements.get('reg-expiry').value = '2027-06-01';
    h.elements.get('reg-cost').value = '80';
    h.elements.get('reg-category').value = '飲料';
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(16);

    // 2. Offline edit same product -> should coalesce into 1 outbox op
    h.elements.get('recognized-product-card').dispatchEvent({ type: 'mousedown', button: 0, clientX: 10, clientY: 10 });
    await h.runMatchingTimers((t) => t.delay === 500);
    h.elements.get('btn-ctx-edit').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(12);
    h.elements.get('reg-name').value = '離線隊列商品(修)';
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(16);

    const localOutbox = JSON.parse(localMap.get('vision_pos_outbox_v1'));
    assert.equal(localOutbox.length, 1);
    assert.equal(localOutbox[0].payload.name, '離線隊列商品(修)');
    assert.equal(localOutbox[0].payload.photoFullSlots, undefined);

    const idbOutbox = h.idbStores.kv.get('outbox');
    assert.ok(Array.isArray(idbOutbox) && idbOutbox.length === 1);
    assert.ok(Array.isArray(idbOutbox[0].payload.photoFullSlots));

    // 3. Reconnect -> online event replays coalesced queue and clears both localStorage & IDB outbox
    onlineMode = true;
    await h.dispatchWindowEvent('online');
    await h.flushMicrotasks(24);

    assert.equal(postCalls.length, 1);
    assert.equal(postCalls[0].name, '離線隊列商品(修)');
    assert.equal(localMap.has('vision_pos_outbox_v1'), false);
    assert.deepEqual(h.idbStores.kv.get('outbox'), []);
  });

  it('13. Double-submit lock prevents duplicate product creation when submit is triggered twice rapidly', async () => {
    const h = createHarness({ withNeuralModel: true, initialPattern: 'coffee' });
    await h.boot();

    h.elements.get('btn-jump-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(12);

    h.setCameraPattern('matcha');
    h.setDeferNextNeuralData(true);
    h.elements.get('btn-capture-frame').dispatchEvent({ type: 'click' });

    h.elements.get('reg-name').value = '防連點商品';
    h.elements.get('reg-price').value = '200';
    h.elements.get('reg-stock').value = '10';
    h.elements.get('reg-expiry').value = '2027-08-01';
    h.elements.get('reg-cost').value = '100';
    h.elements.get('reg-category').value = '測試';

    // Dispatch two submits synchronously before async neural extraction finishes
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });

    await h.resolvePendingNeuralData();
    await h.flushMicrotasks(20);

    assert.equal(h.idbStores.products.size, 1);
    const onlyProd = Array.from(h.idbStores.products.values())[0];
    assert.equal(onlyProd.name, '防連點商品');
  });

  it('14. startWebcamStream sequence guard stops superseded streams and pagehide stops active camera tracks', async () => {
    const h = createHarness({ withNeuralModel: false, initialPattern: 'coffee' });
    await h.boot();

    // Boot stream (#0) is active
    assert.equal(h.streamLog.length, 1);
    assert.equal(h.streamLog[0].stopCalls, 0);

    // Background release stops boot stream cleanly
    h.sandbox.document.hidden = true;
    await h.dispatchDocEvent('visibilitychange');
    await h.runMatchingTimers((t) => t.delay === 10000);
    assert.ok(h.streamLog[0].stopCalls >= 1);

    // Trigger two overlapping camera starts while getUserMedia is deferred
    h.setDeferGetUserMedia(true);
    h.sandbox.document.hidden = false;
    await h.dispatchDocEvent('visibilitychange'); // starts getUserMedia #1 (streamLog[1])
    h.elements.get('tab-btn-scan').dispatchEvent({ type: 'click' }); // starts getUserMedia #2 (streamLog[2])
    await h.flushMicrotasks(4);

    assert.equal(h.deferredGetUserMedia.length, 2);

    // Resolve the newer request (#2) first -> becomes active stream
    await h.resolveGetUserMediaAt(1);
    assert.equal(h.streamLog[2].stopCalls, 0);

    // Resolve the stale request (#1) second -> sequence guard must stop its tracks immediately
    await h.resolveGetUserMediaAt(0);
    assert.ok(h.streamLog[1].stopCalls >= 1, 'Expected superseded camera stream tracks to be stopped immediately');
    assert.equal(h.streamLog[2].stopCalls, 0, 'Expected newer active camera stream to remain alive');

    // Firing pagehide tears down the active stream and stops its tracks
    await h.dispatchWindowEvent('pagehide');
    assert.ok(h.streamLog[2].stopCalls >= 1, 'Expected pagehide to stop active camera tracks');
  });

  it('15. Global interaction guards disable contextmenu, non-editable text selection, dragstart, and Android WebView long-click while preserving input editing', async () => {
    const h = createHarness({ withNeuralModel: false, initialPattern: 'coffee' });
    await h.boot();

    const ctxDiv = await h.dispatchDocEvent('contextmenu', { target: { tagName: 'DIV' } });
    assert.equal(ctxDiv.defaultPrevented, true);
    const ctxInput = await h.dispatchDocEvent('contextmenu', { target: { tagName: 'INPUT' } });
    assert.equal(ctxInput.defaultPrevented, true);

    const selDiv = await h.dispatchDocEvent('selectstart', { target: { tagName: 'DIV' } });
    assert.equal(selDiv.defaultPrevented, true);
    const selTextDiv = await h.dispatchDocEvent('selectstart', {
      target: { nodeType: 3, parentElement: { tagName: 'DIV' } }
    });
    assert.equal(selTextDiv.defaultPrevented, true);

    const selInput = await h.dispatchDocEvent('selectstart', { target: { tagName: 'INPUT' } });
    assert.equal(selInput.defaultPrevented, false);
    const selTextarea = await h.dispatchDocEvent('selectstart', { target: { tagName: 'TEXTAREA' } });
    assert.equal(selTextarea.defaultPrevented, false);
    const selEditable = await h.dispatchDocEvent('selectstart', {
      target: { tagName: 'DIV', isContentEditable: true }
    });
    assert.equal(selEditable.defaultPrevented, false);
    const selEditableText = await h.dispatchDocEvent('selectstart', {
      target: { nodeType: 3, parentElement: { tagName: 'SPAN', isContentEditable: true } }
    });
    assert.equal(selEditableText.defaultPrevented, false);

    const dragImg = await h.dispatchDocEvent('dragstart', { target: { tagName: 'IMG' } });
    assert.equal(dragImg.defaultPrevented, true);
    const dragLink = await h.dispatchDocEvent('dragstart', { target: { tagName: 'A' } });
    assert.equal(dragLink.defaultPrevented, true);

    const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'styles.css'), 'utf8');
    assert.ok(stylesCss.includes('-webkit-user-select: none;'));
    assert.ok(stylesCss.includes('user-select: none;'));
    assert.ok(stylesCss.includes('-webkit-touch-callout: none;'));
    assert.ok(stylesCss.includes('-webkit-user-drag: none;'));
    assert.ok(stylesCss.includes('input, textarea, [contenteditable="true"]'));
    assert.ok(stylesCss.includes('user-select: text;'));
    assert.ok(stylesCss.includes('scrollbar-width: none;'));
    assert.ok(stylesCss.includes('-ms-overflow-style: none;'));
    assert.ok(stylesCss.includes('::-webkit-scrollbar,\n*::-webkit-scrollbar {\n  display: none;\n  width: 0;\n  height: 0;\n}'));

    const mainActivity = fs.readFileSync(
      path.join(__dirname, '..', 'android', 'src', 'com', 'visionpos', 'edge', 'MainActivity.java'),
      'utf8'
    );
    assert.ok(mainActivity.includes('webView.setVerticalScrollBarEnabled(false);'));
    assert.ok(mainActivity.includes('webView.setHorizontalScrollBarEnabled(false);'));
    const listenerIdx = mainActivity.indexOf('webView.setOnLongClickListener(v -> true);');
    const longClickableIdx = mainActivity.indexOf('webView.setLongClickable(false);');
    assert.ok(listenerIdx > 0 && longClickableIdx > listenerIdx);

    // Unified Web Admin 3D cube brand logo across icon.svg, Android launcher icons, and manifest
    const rootDir = path.join(__dirname, '..');
    const iconSvg = fs.readFileSync(path.join(rootDir, 'public', 'icon.svg'), 'utf8');
    const fallbackIconXml = fs.readFileSync(path.join(rootDir, 'android', 'res', 'drawable', 'ic_launcher.xml'), 'utf8');
    const bgIconXml = fs.readFileSync(path.join(rootDir, 'android', 'res', 'drawable', 'ic_launcher_background.xml'), 'utf8');
    const fgIconXml = fs.readFileSync(path.join(rootDir, 'android', 'res', 'drawable', 'ic_launcher_foreground.xml'), 'utf8');
    const adaptiveIconXml = fs.readFileSync(path.join(rootDir, 'android', 'res', 'drawable-v26', 'ic_launcher.xml'), 'utf8');
    const manifestXml = fs.readFileSync(path.join(rootDir, 'android', 'AndroidManifest.xml'), 'utf8');

    assert.ok(iconSvg.includes('#d6f0e6') && iconSvg.includes('#faefd7') && iconSvg.includes('#0c885a'));
    assert.ok(iconSvg.includes('M21 8a2 2 0 0 0-1-1.73') && iconSvg.includes('M12 22V12'));
    assert.equal(iconSvg.includes('r="76"'), false);

    assert.ok(fallbackIconXml.includes('#0C885A') && fallbackIconXml.includes('M21,8 a2,2 0 0,0 -1,-1.73') && fallbackIconXml.includes('M12,22 V12'));
    assert.equal(fallbackIconXml.includes('M34,39 L43,39'), false);
    assert.ok(bgIconXml.includes('#D6F0E6') && bgIconXml.includes('#FAEFD7') && bgIconXml.includes('android:angle="315"'));
    assert.ok(fgIconXml.includes('#0C885A') && fgIconXml.includes('M21,8 a2,2 0 0,0 -1,-1.73') && fgIconXml.includes('M12,22 V12'));
    assert.ok(adaptiveIconXml.includes('@drawable/ic_launcher_background') && adaptiveIconXml.includes('@drawable/ic_launcher_foreground'));
    assert.ok(manifestXml.includes('android:roundIcon="@drawable/ic_launcher"'));

    // Modals/popups must not dismiss on backdrop click and must close via explicit buttons
    const ctxBackdrop = h.elements.get('card-context-menu-backdrop');
    const delBackdrop = h.elements.get('delete-confirm-backdrop');
    const previewBackdrop = h.elements.get('photo-preview-backdrop');
    ctxBackdrop.classList.remove('hidden');
    delBackdrop.classList.remove('hidden');
    previewBackdrop.classList.remove('hidden');

    ctxBackdrop.dispatchEvent({ type: 'click', target: ctxBackdrop });
    delBackdrop.dispatchEvent({ type: 'click', target: delBackdrop });
    previewBackdrop.dispatchEvent({ type: 'click', target: previewBackdrop });
    await h.flushMicrotasks();

    assert.equal(ctxBackdrop.classList.contains('hidden'), false);
    assert.equal(delBackdrop.classList.contains('hidden'), false);
    assert.equal(previewBackdrop.classList.contains('hidden'), false);

    h.elements.get('btn-ctx-cancel').dispatchEvent({ type: 'click' });
    h.elements.get('btn-cancel-delete').dispatchEvent({ type: 'click' });
    h.elements.get('btn-close-photo-preview').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();

    assert.equal(ctxBackdrop.classList.contains('hidden'), true);
    assert.equal(delBackdrop.classList.contains('hidden'), true);
    assert.equal(previewBackdrop.classList.contains('hidden'), true);
  });

  it('16. Frontend edit/register numeric fields enforce Arabic digits only and fixed-slash expiry formats strictly as XXXX / XX / XX', async () => {
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'styles.css'), 'utf8');
    for (const id of ['reg-price', 'reg-stock', 'reg-cost']) {
      assert.ok(indexHtml.includes(`inputmode="numeric" pattern="[0-9]*" id="${id}"`), `expected numeric attrs on ${id}`);
    }
    assert.ok(indexHtml.includes('id="reg-expiry-group"'));
    assert.ok(indexHtml.includes('id="reg-expiry-segments"'));
    assert.ok(indexHtml.includes('inputmode="numeric" pattern="[0-9]*" maxlength="4" id="reg-expiry-year"'));
    assert.ok(indexHtml.includes('inputmode="numeric" pattern="[0-9]*" maxlength="2" id="reg-expiry-month"'));
    assert.ok(indexHtml.includes('inputmode="numeric" pattern="[0-9]*" maxlength="2" id="reg-expiry-day"'));
    const expiryBlockHtml = indexHtml.slice(indexHtml.indexOf('id="reg-expiry-group"'), indexHtml.indexOf('for="reg-cost"'));
    assert.equal(expiryBlockHtml.includes('placeholder='), false);
    assert.equal(expiryBlockHtml.includes('XXXX'), false);
    assert.equal(expiryBlockHtml.includes('XX'), false);
    assert.equal((expiryBlockHtml.match(/<span class="expiry-sep" aria-hidden="true">\/<\/span>/g) || []).length, 2);
    assert.ok(expiryBlockHtml.includes('<input type="hidden" id="reg-expiry" value="" />'));
    assert.ok(stylesCss.includes('.expiry-segmented-input'));
    const sepCss = stylesCss.slice(stylesCss.indexOf('.expiry-sep {'), stylesCss.indexOf('@media (max-width: 480px)'));
    assert.ok(sepCss.includes('user-select: none;') && sepCss.includes('pointer-events: none;'));

    const h = createHarness({ withNeuralModel: true, initialPattern: 'coffee' });
    await h.boot();

    const yearEl = h.elements.get('reg-expiry-year');
    const monthEl = h.elements.get('reg-expiry-month');
    const dayEl = h.elements.get('reg-expiry-day');
    const expEl = h.elements.get('reg-expiry');
    const expGroupEl = h.elements.get('reg-expiry-group');
    const expSegmentsEl = h.elements.get('reg-expiry-segments');

    for (const id of ['reg-price', 'reg-cost', 'reg-stock', 'reg-expiry-year', 'reg-expiry-month', 'reg-expiry-day']) {
      const inp = h.elements.get(id);
      const letterEv = { type: 'keydown', key: 'a', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      inp.dispatchEvent(letterEv);
      assert.equal(letterEv.defaultPrevented, true, `${id} prevents letter keydown`);

      const dashEv = { type: 'keydown', key: '-', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      inp.dispatchEvent(dashEv);
      assert.equal(dashEv.defaultPrevented, true, `${id} prevents hyphen keydown`);

      const dotEv = { type: 'keydown', key: '.', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      inp.dispatchEvent(dotEv);
      assert.equal(dotEv.defaultPrevented, true, `${id} prevents dot keydown`);

      const digitEv = { type: 'keydown', key: '9', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      inp.dispatchEvent(digitEv);
      assert.equal(digitEv.defaultPrevented, false, `${id} allows ASCII digit keydown`);

      const biBad = { type: 'beforeinput', inputType: 'insertText', data: '/', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      inp.dispatchEvent(biBad);
      assert.equal(biBad.defaultPrevented, true, `${id} prevents slash insertText`);
    }

    for (const id of ['reg-price', 'reg-cost', 'reg-stock']) {
      const inp = h.elements.get(id);
      inp.value = '２０ab27-06/01';
      inp.dispatchEvent({ type: 'input' });
      assert.equal(inp.value, '270601', `${id} strips non-ASCII and punctuation on input`);
    }

    // Segmented expiry auto-advances Year -> Month -> Day, syncs #reg-expiry, and caps at 8 digits
    yearEl.value = '2027';
    yearEl.dispatchEvent({ type: 'input' });
    assert.equal(h.getFocusedId(), 'reg-expiry-month');
    assert.equal(expEl.value, '2027 /  / ');

    yearEl.value = '20270';
    yearEl.dispatchEvent({ type: 'input' });
    assert.equal(yearEl.value, '2027');
    assert.equal(monthEl.value, '0');
    assert.equal(h.getFocusedId(), 'reg-expiry-month');

    monthEl.value = '06';
    monthEl.setSelectionRange(2, 2);
    monthEl.dispatchEvent({ type: 'input' });
    assert.equal(h.getFocusedId(), 'reg-expiry-day');

    dayEl.value = '01';
    dayEl.dispatchEvent({ type: 'input' });
    assert.equal(expEl.value, '2027 / 06 / 01');

    // Blocks typing 9th digit when 8 digits are already filled
    const ninthDigitEv = { type: 'keydown', key: '5', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    dayEl.dispatchEvent(ninthDigitEv);
    assert.equal(ninthDigitEv.defaultPrevented, true);

    // Non-deletable slash: Backspace in empty Day deletes last digit of Month without removing '/'
    dayEl.value = '';
    dayEl.dispatchEvent({ type: 'input' });
    const bsDayEv = { type: 'keydown', key: 'Backspace', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    dayEl.dispatchEvent(bsDayEv);
    assert.equal(bsDayEv.defaultPrevented, true);
    assert.equal(h.getFocusedId(), 'reg-expiry-month');
    assert.equal(monthEl.value, '0');
    assert.equal(expEl.value, '2027 / 0 / ');

    // Non-deletable slash: Backspace at start of Month deletes last digit of Year while keeping Month intact
    monthEl.value = '06';
    monthEl.selectionStart = 0;
    monthEl.selectionEnd = 0;
    const bsMonthEv = { type: 'keydown', key: 'Backspace', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    monthEl.dispatchEvent(bsMonthEv);
    assert.equal(bsMonthEv.defaultPrevented, true);
    assert.equal(h.getFocusedId(), 'reg-expiry-year');
    assert.equal(yearEl.value, '202');
    assert.equal(monthEl.value, '06');

    // Delete at end of Year jumps to Month without removing '/'
    yearEl.value = '2027';
    yearEl.selectionStart = 4;
    yearEl.selectionEnd = 4;
    const delYearEv = { type: 'keydown', key: 'Delete', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    yearEl.dispatchEvent(delYearEv);
    assert.equal(delYearEv.defaultPrevented, true);
    assert.equal(h.getFocusedId(), 'reg-expiry-month');
    assert.equal(yearEl.value, '2027');
    assert.equal(monthEl.value, '06');

    // ArrowLeft / ArrowRight cross fixed slashes and click on container focuses first incomplete segment
    yearEl.selectionStart = 4;
    yearEl.selectionEnd = 4;
    const arRightEv = { type: 'keydown', key: 'ArrowRight', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    yearEl.dispatchEvent(arRightEv);
    assert.equal(arRightEv.defaultPrevented, true);
    assert.equal(h.getFocusedId(), 'reg-expiry-month');

    monthEl.selectionStart = 0;
    monthEl.selectionEnd = 0;
    const arLeftEv = { type: 'keydown', key: 'ArrowLeft', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    monthEl.dispatchEvent(arLeftEv);
    assert.equal(arLeftEv.defaultPrevented, true);
    assert.equal(h.getFocusedId(), 'reg-expiry-year');

    expSegmentsEl.dispatchEvent({ type: 'click', target: expSegmentsEl });
    assert.equal(h.getFocusedId(), 'reg-expiry-day');

    // Paste delimited date populates all 3 segments cleanly
    yearEl.dispatchEvent({
      type: 'paste',
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      clipboardData: { getData: () => '2027-09-15' }
    });
    assert.equal(yearEl.value, '2027');
    assert.equal(monthEl.value, '09');
    assert.equal(dayEl.value, '15');
    assert.equal(expEl.value, '2027 / 09 / 15');

    // IME composition cleans up across segments on compositionend
    yearEl.value = '';
    monthEl.value = '';
    dayEl.value = '';
    yearEl.dispatchEvent({ type: 'input' });
    yearEl.dispatchEvent({ type: 'compositionstart' });
    yearEl.value = '2027-09-15';
    yearEl.dispatchEvent({ type: 'input' });
    assert.equal(yearEl.value, '2027-09-15');
    yearEl.dispatchEvent({ type: 'compositionend' });
    assert.equal(yearEl.value, '2027');
    assert.equal(monthEl.value, '09');
    assert.equal(dayEl.value, '15');
    assert.equal(expEl.value, '2027 / 09 / 15');

    // Focus transfer between segments must NOT mark incomplete date invalid; leaving box marks invalid
    yearEl.value = '2027';
    monthEl.value = '';
    dayEl.value = '';
    yearEl.dispatchEvent({ type: 'input' });
    yearEl.dispatchEvent({ type: 'blur', relatedTarget: monthEl });
    assert.equal(expGroupEl.classList.contains('field-invalid'), false);
    monthEl.dispatchEvent({ type: 'blur', relatedTarget: null });
    assert.equal(expGroupEl.classList.contains('field-invalid'), true);

    // Incomplete expiry marks reg-expiry-group as field-invalid and focuses Day segment on submit
    h.elements.get('btn-jump-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks();
    h.elements.get('reg-name').value = '測試商品';
    h.elements.get('reg-price').value = '100';
    h.elements.get('reg-stock').value = '5';
    h.elements.get('reg-cost').value = '50';
    h.elements.get('reg-category').value = '飲品';
    yearEl.value = '2027';
    monthEl.value = '09';
    dayEl.value = '';
    h.clearFocusedId();
    h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
    await h.flushMicrotasks(8);
    assert.equal(expGroupEl.classList.contains('field-invalid'), true);
    assert.equal(h.getFocusedId(), 'reg-expiry-day');
    assert.equal(h.idbStores.products.size, 0);

    // Real-time input marks impossible partial or full calendar segments invalid and clears on valid leap-year date
    const badSegmentCases = [
      { y: '1999', m: '', d: '', trigger: 'year' },
      { y: '2026', m: '2', d: '', trigger: 'month' },
      { y: '', m: '13', d: '', trigger: 'month' },
      { y: '', m: '04', d: '31', trigger: 'day' },
      { y: '2026', m: '02', d: '3', trigger: 'day' },
      { y: '2026', m: '02', d: '29', trigger: 'day' },
      { y: '2026', m: '04', d: '31', trigger: 'day' }
    ];
    for (const sample of badSegmentCases) {
      yearEl.value = sample.y;
      monthEl.value = sample.m;
      dayEl.value = sample.d;
      const targetEl = sample.trigger === 'year' ? yearEl : (sample.trigger === 'month' ? monthEl : dayEl);
      targetEl.dispatchEvent({ type: 'input' });
      assert.equal(expGroupEl.classList.contains('field-invalid'), true, `expected invalid for ${JSON.stringify(sample)}`);
    }

    yearEl.value = '2028';
    monthEl.value = '02';
    dayEl.value = '29';
    dayEl.dispatchEvent({ type: 'input' });
    assert.equal(expGroupEl.classList.contains('field-invalid'), false);

    // Submit blocks invalid year, month, non-leap Feb 29, and April 31 while focusing the offending segment
    const submitInvalidCases = [
      { y: '1999', m: '05', d: '01', focus: 'reg-expiry-year' },
      { y: '2026', m: '13', d: '10', focus: 'reg-expiry-month' },
      { y: '2026', m: '02', d: '29', focus: 'reg-expiry-day' },
      { y: '2026', m: '04', d: '31', focus: 'reg-expiry-day' }
    ];
    for (const badFull of submitInvalidCases) {
      expGroupEl.classList.remove('field-invalid');
      yearEl.value = badFull.y;
      monthEl.value = badFull.m;
      dayEl.value = badFull.d;
      h.clearFocusedId();
      h.elements.get('register-product-form').dispatchEvent({ type: 'submit' });
      await h.flushMicrotasks(8);
      assert.equal(expGroupEl.classList.contains('field-invalid'), true, `expected submit blocked for ${JSON.stringify(badFull)}`);
      assert.equal(h.getFocusedId(), badFull.focus, `expected focus ${badFull.focus}`);
      assert.equal(h.idbStores.products.size, 0);
    }
  });

  it('17. Android APK remote server sync modal, PIN auth, outbox replay, SSE, media URL prefixing, and Scheme C deploy assets', async () => {
    const bridgePrefs = { url: '', pin: '' };
    const eventSources = [];
    const fetchCalls = [];

    class MockEventSource {
      constructor(url) {
        this.url = url;
        this.closed = false;
        this.listeners = new Map();
        this.onopen = null;
        this.onerror = null;
        eventSources.push(this);
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      close() {
        this.closed = true;
      }
    }

    const remoteProduct = {
      id: 'srv-prod-1',
      name: '雲端抹茶拿鐵',
      price: 85,
      cost: 35,
      stock: 12,
      category: '飲品',
      thumbnail: '/api/media/abc123.webp',
      photoSlots: ['/api/media/abc123.webp']
    };

    const mockFetch = async (url, init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      const headers = init.headers || {};
      fetchCalls.push({ url, method, headers, body: init.body });

      if (url === 'https://jiku.example.com/api/health' && method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === 'https://jiku.example.com/api/admin/auth/status' && method === 'GET') {
        const pin = headers['X-Admin-Pin'];
        const authenticated = pin === '1003';
        return { ok: true, status: 200, json: async () => ({ ok: true, pinRequired: true, authenticated }) };
      }
      if (url === 'https://jiku.example.com/api/products' && method === 'POST') {
        return { ok: true, status: 201, json: async () => ({ ok: true }) };
      }
      if (url === 'https://jiku.example.com/api/state' && method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ok: true, products: [remoteProduct] }) };
      }
      if (url.startsWith('https://jiku.example.com/api/products/') && method === 'DELETE') {
        if (headers['X-Admin-Pin'] === '1003') {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: false, status: 403, json: async () => ({ ok: false }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };

    const localMap = new Map();
    localMap.set(
      'vision_pos_outbox_v1',
      JSON.stringify([
        {
          type: 'upsert_product',
          payload: { id: 'offline-p1', name: '離線待同步商品', price: 45, stock: 3, cost: 20, category: '食品' }
        }
      ])
    );

    const h = createHarness({
      withNeuralModel: false,
      localMap,
      fetch: mockFetch,
      EventSource: MockEventSource,
      VisionPOSAndroid: {
        getServerUrl: () => bridgePrefs.url,
        setServerUrl: (v) => { bridgePrefs.url = String(v || ''); },
        getServerPin: () => bridgePrefs.pin,
        setServerPin: (v) => { bridgePrefs.pin = String(v || ''); }
      }
    });

    await h.boot();

    // 1. Default unconfigured APK stays 100% offline with zero fetch calls and visible HUD sync pill
    assert.equal(fetchCalls.length, 0);
    const syncBtn = h.elements.get('btn-server-sync');
    assert.equal(syncBtn.classList.contains('hidden'), false);
    assert.equal(syncBtn.classList.contains('state-offline'), true);
    assert.equal(h.elements.get('hud-sync-label').textContent, '離線');

    // 2. Open modal -> blank backdrop click MUST NOT close modal
    syncBtn.dispatchEvent({ type: 'click' });
    const backdrop = h.elements.get('server-sync-backdrop');
    assert.equal(backdrop.classList.contains('hidden'), false);
    backdrop.dispatchEvent({ type: 'click', target: backdrop });
    assert.equal(backdrop.classList.contains('hidden'), false);

    // 3. Invalid URL shows error feedback and does not persist
    h.elements.get('server-sync-url').value = 'ftp://bad.host';
    h.elements.get('server-sync-form').dispatchEvent({ type: 'submit', preventDefault() {} });
    await h.flushMicrotasks(12);
    assert.equal(h.elements.get('server-sync-feedback').classList.contains('error'), true);
    assert.equal(bridgePrefs.url, '');

    // 4. Wrong PIN is rejected before saving
    h.elements.get('server-sync-url').value = 'https://jiku.example.com/admin';
    h.elements.get('server-sync-pin').value = '9999';
    h.elements.get('server-sync-form').dispatchEvent({ type: 'submit', preventDefault() {} });
    await h.flushMicrotasks(16);
    assert.equal(h.elements.get('server-sync-feedback').classList.contains('error'), true);
    assert.equal(bridgePrefs.url, '');
    assert.equal(bridgePrefs.pin, '');

    // 5. Valid HTTPS URL + PIN verifies health & auth, saves prefs, flushes outbox, pulls state, connects SSE
    h.elements.get('server-sync-url').value = 'https://jiku.example.com/admin';
    h.elements.get('server-sync-pin').value = '1003';
    h.elements.get('server-sync-form').dispatchEvent({ type: 'submit', preventDefault() {} });
    await h.flushMicrotasks(24);

    assert.equal(bridgePrefs.url, 'https://jiku.example.com');
    assert.equal(bridgePrefs.pin, '1003');
    assert.equal(backdrop.classList.contains('hidden'), true);
    assert.equal(syncBtn.classList.contains('state-connected'), true);
    assert.equal(h.elements.get('hud-sync-label').textContent, '已連線');
    assert.equal(eventSources.length, 1);
    assert.equal(eventSources[0].url, 'https://jiku.example.com/api/events?deviceType=Android-APK');

    // Outbox replayed & emptied
    assert.ok(fetchCalls.some((c) => c.url === 'https://jiku.example.com/api/products' && c.method === 'POST'));
    assert.equal(JSON.parse(h.localMap.get('vision_pos_outbox_v1') || '[]').length, 0);

    // Relative /api/media/ image URL is prefixed with remote VPS origin in inventory card HTML
    const listHtml = h.elements.get('inventory-cards-list').innerHTML;
    assert.ok(
      listHtml.includes('https://jiku.example.com/api/media/abc123.webp'),
      `expected prefixed media URL in inventory list HTML: ${listHtml}`
    );

    // 6. Deleting a synced product sends DELETE with X-Admin-Pin header
    h.elements.get('tab-btn-register').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(6);
    h.elements.get('inventory-cards-list').dispatchEvent({
      type: 'mousedown',
      button: 0,
      clientX: 10,
      clientY: 10,
      target: {
        dataset: { productId: 'srv-prod-1' },
        getAttribute: (k) => (k === 'data-product-id' ? 'srv-prod-1' : null),
        parentNode: null
      }
    });
    await h.runMatchingTimers((t) => t.delay === 500);
    h.elements.get('btn-ctx-delete').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(6);
    h.elements.get('btn-confirm-delete').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(16);

    const deleteCall = fetchCalls.find(
      (c) => c.url === 'https://jiku.example.com/api/products/srv-prod-1' && c.method === 'DELETE'
    );
    assert.ok(deleteCall, 'expected remote DELETE request');
    assert.equal(deleteCall.headers['X-Admin-Pin'], '1003');

    // 7. Disconnect clears prefs, closes SSE, and reverts pill to offline
    syncBtn.dispatchEvent({ type: 'click' });
    h.elements.get('btn-server-sync-disconnect').dispatchEvent({ type: 'click' });
    await h.flushMicrotasks(8);
    assert.equal(bridgePrefs.url, '');
    assert.equal(bridgePrefs.pin, '');
    assert.equal(eventSources[0].closed, true);
    assert.equal(syncBtn.classList.contains('state-offline'), true);
    assert.equal(h.elements.get('hud-sync-label').textContent, '離線');

    // 8. Static integrity checks for AndroidBridge methods and Scheme C VPS deploy assets
    const repoRoot = path.join(__dirname, '..');
    const javaSrc = fs.readFileSync(path.join(repoRoot, 'android/src/com/visionpos/edge/MainActivity.java'), 'utf8');
    for (const marker of ['visionpos_sync_prefs', 'getServerUrl()', 'setServerUrl(', 'getServerPin()', 'setServerPin(']) {
      assert.ok(javaSrc.includes(marker), `MainActivity.java missing ${marker}`);
    }
    const caddyfile = fs.readFileSync(path.join(repoRoot, 'deploy/Caddyfile'), 'utf8');
    assert.ok(caddyfile.includes('handle /api/events*'));
    assert.ok(caddyfile.includes('flush_interval -1'));
    assert.ok(caddyfile.includes('max_size 10MB'));

    const unitFile = fs.readFileSync(path.join(repoRoot, 'deploy/jiku-server.service'), 'utf8');
    assert.ok(unitFile.includes('ProtectSystem=strict'));
    assert.ok(unitFile.includes('MemoryMax=512M'));
    assert.ok(unitFile.includes('NoNewPrivileges=true'));

    const installScript = fs.readFileSync(path.join(repoRoot, 'deploy/vps-install.sh'), 'utf8');
    assert.ok(installScript.includes('VISIONPOS_ALLOW_APK_ORIGIN=true'));
    assert.ok(installScript.includes('/api/health'));

    const stylesCss = fs.readFileSync(path.join(repoRoot, 'public/css/styles.css'), 'utf8');
    assert.ok(stylesCss.includes('border-radius: var(--radius-lg);'));
    assert.equal(stylesCss.includes('border-radius: 0 0 var(--radius-lg) var(--radius-lg)'), false);
    assert.equal(stylesCss.includes('border-top: none !important;'), false);
    assert.ok(stylesCss.includes('padding: 15px 15px 0;'));
  });
});
