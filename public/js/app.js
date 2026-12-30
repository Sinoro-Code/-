/**
 * VisionPOS Edge — Merchant Product Scan & Registration Controller
 * Streamlined Store-Facing Edition:
 * 1. Direct Top Optical Viewport (Zero blocks above viewfinder)
 * 2. Two Core Merchant Functions ONLY:
 *    - 掃描 (Scan): Lists full product info if registered; displays "未建檔" if unregistered
 *    - 庫存 (Inventory): 128x128 WebP thumbnail + CCVD-144 v3 descriptors + Barcode/QR registration
 * 3. Universal Android 5.0 (API 21) – Android 15/16+ WebView & Browser Compatibility (ES6-safe)
 * 4. 10-Second Background Camera Sensor Auto-Release & 16x16 Motion-Gated Eco Power Saving
 */

(function () {
  'use strict';

  var STORAGE_KEY = 'vision_pos_edge_store_v1';
  var OUTBOX_STORAGE_KEY = 'vision_pos_outbox_v1';
  var BG_CAMERA_RELEASE_MS = 10000; // 10 seconds background auto-release for camera sensor power saving
  var STATIC_MOTION_DELTA = 2.6; // Unified motion-gate & continuous-AF ISP noise floor threshold
  var LONG_PRESS_MS = 500; // 0.5-second long-press duration to open product card context menu (編輯 / 刪除)
  var SWIPE_MIN_DX = 48; // Minimum horizontal swipe distance (px) to switch between 掃描 and 庫存
  var SWIPE_MAX_MS = 900; // Maximum swipe gesture duration (ms)
  var REG_PHOTO_SLOT_COUNT = 10; // 2x5 thumbnail grid slots (top 12345, bottom 678910)
  var NEURAL_SCAN_INTERVAL_MS = 260;
  var NEURAL_LOW_BATTERY_INTERVAL_MS = 400;

  // Clean light jade SVG placeholder so broken image icons never render before first capture
  var EMPTY_THUMB_DATA_URI =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">' +
        '<rect width="128" height="128" rx="14" fill="#ebf5f0"/>' +
        '<rect x="28" y="34" width="72" height="60" rx="10" fill="none" stroke="#9cc7b6" stroke-width="4"/>' +
        '<circle cx="64" cy="64" r="15" fill="none" stroke="#0c885a" stroke-width="4"/>' +
        '<circle cx="64" cy="64" r="5" fill="#e0840b"/>' +
      '</svg>'
    );

  var state = {
    activeTab: 'scan', // 'scan' | 'register' | 'form'
    navHistory: [],
    sourceMode: 'webcam', // 'webcam' | 'photo' | 'standby'
    products: [],
    threshold: 0.80,
    ecoGateEnabled: true,

    // Current Recognition Result & 3-Frame Temporal Hysteresis + Barcode
    currentMatch: null,
    currentSimilarity: 0,
    topCandidates: [],
    liveDescriptor: null,
    matchHistory: [],
    pendingHysteresis: false,
    lastDetectedBarcode: '',
    lastBarcodeTime: 0,
    barcodeTickCounter: 0,
    lastVibratedProductId: null,
    neuralInFlight: false,
    lastNeuralRunMs: 0,
    lastNeuralMatchRes: null,
    lastNeuralMatchTime: 0,

    // Registration Draft (10-slot 2x5 photo grid)
    regDescriptors: [],
    regNeuralDescriptors: [],
    regThumbnail: '',
    regPhotoSlots: [null, null, null, null, null, null, null, null, null, null],
    regSelectedSlot: -1,
    regManualCaptured: false,
    lastLiveRegPreviewTime: 0,
    _localUpdatedAt: 0,

    // Webcam State
    mediaStream: null,
    facingMode: 'environment',
    selectedDeviceId: '',
    resolutionHeight: 480,
    autoPausedWebcamInBg: false,

    // Long-Press Context Menu & Delete Confirmation Modal State
    contextMenuProduct: null,
    pendingDeleteProduct: null,
    pendingDeleteReturnTab: null,
    pendingDeleteSlotIndex: null,
    formOriginTab: 'scan',
    formHasScrolled: false,
    armedConfirmMap: {},

    // Eco & Telemetry State
    staticFrameStreak: 0,
    lastActiveMotionMs: 0,
    hasEvaluatedFrame: false,
    isActivelyMoving: false,
    isEcoSleeping: false,
    lowBatteryMode: false,
    forceNextEval: true,
    lastInferenceMs: 0.12,
    lastMotionDelta: 0,
    connectedNodes: 1
  };
  var neuralCcvdSnapshot = null;

  // Exact DOM Elements cache matching public/index.html
  var el = {};
  var roiCorners = [];
  function bindElements() {
    var ids = [
      'merchant-workspace', 'viewport-section', 'viewport-container', 'camera-video', 'stage-canvas',
      'hud-overlay', 'hud-scan-dot', 'hud-live-label', 'hud-live-badge',
      'roi-reticle',
      'merchant-bottom-nav', 'tab-btn-scan', 'tab-btn-register', 'tab-label-scan', 'tab-label-register',
      'view-scan', 'view-register', 'view-form-modal', 'inventory-cards-list',
      'recognized-product-card', 'rec-img',
      'rec-name', 'rec-price', 'rec-stock', 'rec-expiry', 'rec-cost',
      'floating-capture-dock', 'btn-jump-register',
      'card-context-menu-backdrop', 'card-context-menu', 'btn-ctx-edit', 'btn-ctx-delete', 'btn-ctx-cancel',
      'delete-confirm-backdrop', 'delete-confirm-modal', 'delete-confirm-text', 'delete-confirm-prod-name',
      'btn-cancel-delete', 'btn-confirm-delete',
      'reg-capture-bar', 'reg-camera-video', 'reg-photo-grid',
      'reg-slot-0', 'reg-slot-1', 'reg-slot-2', 'reg-slot-3', 'reg-slot-4',
      'reg-slot-5', 'reg-slot-6', 'reg-slot-7', 'reg-slot-8', 'reg-slot-9',
      'btn-capture-frame',
      'register-product-form', 'reg-id', 'reg-name', 'reg-price', 'reg-stock',
      'reg-expiry-group', 'reg-expiry-segments', 'reg-expiry-year', 'reg-expiry-month', 'reg-expiry-day',
      'reg-expiry', 'reg-cost',
      'reg-sku', 'reg-barcode', 'reg-category', 'reg-unit', 'reg-location',
      'reg-spec', 'btn-submit-reg', 'btn-reset-reg-form', 'btn-modal-delete',
      'photo-preview-backdrop', 'btn-close-photo-preview',
      'photo-preview-img',
      'btn-server-sync', 'hud-sync-dot', 'hud-sync-label',
      'server-sync-backdrop', 'server-sync-modal', 'server-sync-title', 'server-sync-status',
      'server-sync-form', 'server-sync-url', 'server-sync-pin', 'server-sync-feedback',
      'btn-server-sync-cancel', 'btn-server-sync-disconnect', 'btn-server-sync-save',
      'toast-stack'
    ];
    for (var i = 0; i < ids.length; i++) {
      el[ids[i]] = document.getElementById(ids[i]);
    }
    roiCorners =
      el['roi-reticle'] && typeof el['roi-reticle'].querySelectorAll === 'function'
        ? el['roi-reticle'].querySelectorAll('.roi-corner')
        : [];
    if (el['rec-img']) el['rec-img'].src = EMPTY_THUMB_DATA_URI;
    if (el['reg-preview-img']) el['reg-preview-img'].src = EMPTY_THUMB_DATA_URI;
  }

  // Subtle WebAudio Feedback + Optional Android Haptic Feedback
  var audioCtx = null;
  function playTone(freq, durationMs, type) {
    try {
      var f = freq || 880;
      var dur = durationMs || 55;
      var wave = type || 'sine';
      if (!audioCtx) {
        var AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return;
        audioCtx = new AudioContextClass();
      }
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = wave;
      osc.frequency.setValueAtTime(f, audioCtx.currentTime);
      gain.gain.setValueAtTime(0.05, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur / 1000);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + dur / 1000);
    } catch (_) {}
  }

  function triggerHaptic(ms) {
    try {
      if (window.VisionPOSAndroid && typeof window.VisionPOSAndroid.vibrate === 'function') {
        window.VisionPOSAndroid.vibrate(ms || 25);
      } else if (navigator && typeof navigator.vibrate === 'function') {
        navigator.vibrate(ms || 25);
      }
    } catch (_) {}
  }

  function showToast() {}

  // Filter out legacy synthetic virtual demo items so only genuine merchant items remain
  function isMerchantProduct(p) {
    if (!p || !p.name) return false;
    if (p.virtualPresetId && !p.isCameraRegistered) return false;
    return true;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  var REMOTE_SERVER_STORAGE_KEY = 'visionpos_remote_server_v1';
  var remoteServerConfig = {
    url: '',
    pin: '',
    state: 'offline'
  };

  function isSameOriginServer() {
    var proto = window.location && window.location.protocol;
    var host = window.location && window.location.hostname;
    return (proto === 'http:' || proto === 'https:') && host !== 'visionpos.local';
  }

  function isStandaloneOrApkRuntime() {
    var proto = window.location && window.location.protocol;
    var host = window.location && window.location.hostname;
    return (
      proto === 'file:' ||
      host === 'visionpos.local' ||
      Boolean(window.VisionPOSAndroid && typeof window.VisionPOSAndroid.getServerUrl === 'function')
    );
  }

  function normalizeRemoteServerUrl(raw) {
    var text = String(raw || '').trim();
    if (!text) return '';
    var candidate = text;
    if (!/^https?:\/\//i.test(candidate)) {
      if (/^(localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(candidate)) {
        candidate = 'http://' + candidate;
      } else {
        candidate = 'https://' + candidate;
      }
    }
    try {
      if (typeof URL === 'function') {
        var parsed = new URL(candidate);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
        if (!parsed.host) return '';
        return parsed.protocol + '//' + parsed.host;
      }
    } catch (_) {
      return '';
    }
    var m = candidate.match(/^(https?:\/\/[^\/\s?#]+)/i);
    return m ? m[1] : '';
  }

  function getRemoteServerBase() {
    if (isSameOriginServer()) return '';
    return remoteServerConfig.url || '';
  }

  function isServerSyncEnabled() {
    return isSameOriginServer() || Boolean(remoteServerConfig.url);
  }

  function buildApiUrl(path) {
    var p = String(path || '');
    if (/^https?:\/\//i.test(p)) return p;
    var normalized = p.charAt(0) === '/' ? p : '/' + p;
    var base = getRemoteServerBase();
    return base ? base + normalized : normalized;
  }

  function buildApiHeaders(baseHeaders, includeAdminPin) {
    var headers = {};
    if (baseHeaders && typeof baseHeaders === 'object') {
      for (var k in baseHeaders) {
        if (Object.prototype.hasOwnProperty.call(baseHeaders, k)) {
          headers[k] = baseHeaders[k];
        }
      }
    }
    if (includeAdminPin && remoteServerConfig.pin) {
      headers['X-Admin-Pin'] = remoteServerConfig.pin;
    }
    return headers;
  }

  function loadRemoteServerConfig() {
    var url = '';
    var pin = '';
    if (window.VisionPOSAndroid && typeof window.VisionPOSAndroid.getServerUrl === 'function') {
      try {
        url = String(window.VisionPOSAndroid.getServerUrl() || '');
      } catch (_) {}
    }
    if (window.VisionPOSAndroid && typeof window.VisionPOSAndroid.getServerPin === 'function') {
      try {
        pin = String(window.VisionPOSAndroid.getServerPin() || '');
      } catch (_) {}
    }
    if (!url) {
      try {
        var raw = localStorage.getItem(REMOTE_SERVER_STORAGE_KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.url === 'string') url = parsed.url;
            if (!pin && typeof parsed.pin === 'string') pin = parsed.pin;
          }
        }
      } catch (_) {}
    }
    remoteServerConfig.url = normalizeRemoteServerUrl(url);
    remoteServerConfig.pin = String(pin || '').trim();
    remoteServerConfig.state = 'offline';
    return remoteServerConfig;
  }

  function saveRemoteServerConfig(url, pin) {
    var cleanUrl = normalizeRemoteServerUrl(url);
    var cleanPin = cleanUrl ? String(pin || '').trim() : '';
    remoteServerConfig.url = cleanUrl;
    remoteServerConfig.pin = cleanPin;
    if (window.VisionPOSAndroid && typeof window.VisionPOSAndroid.setServerUrl === 'function') {
      try {
        window.VisionPOSAndroid.setServerUrl(cleanUrl);
      } catch (_) {}
    }
    if (window.VisionPOSAndroid && typeof window.VisionPOSAndroid.setServerPin === 'function') {
      try {
        window.VisionPOSAndroid.setServerPin(cleanPin);
      } catch (_) {}
    }
    try {
      if (cleanUrl) {
        localStorage.setItem(REMOTE_SERVER_STORAGE_KEY, JSON.stringify({ url: cleanUrl, pin: cleanPin }));
      } else {
        localStorage.removeItem(REMOTE_SERVER_STORAGE_KEY);
      }
    } catch (_) {}
    return remoteServerConfig;
  }

  function updateRemoteSyncBadge(statusOverride) {
    if (statusOverride === 'connected' || statusOverride === 'connecting' || statusOverride === 'offline') {
      remoteServerConfig.state = statusOverride;
    }
    var btn = el['btn-server-sync'];
    var label = el['hud-sync-label'];
    var statusEl = el['server-sync-status'];
    var disconnectBtn = el['btn-server-sync-disconnect'];

    if (disconnectBtn) {
      if (remoteServerConfig.url) {
        disconnectBtn.classList.remove('hidden');
      } else {
        disconnectBtn.classList.add('hidden');
      }
    }

    if (statusEl) {
      if (!remoteServerConfig.url) {
        statusEl.textContent = '目前為離線單機模式';
      } else if (remoteServerConfig.state === 'connecting') {
        statusEl.textContent = '正在連線至 ' + remoteServerConfig.url + '...';
      } else if (remoteServerConfig.state === 'connected') {
        statusEl.textContent = '已連線至 ' + remoteServerConfig.url;
      } else {
        statusEl.textContent = '已設定但暫時無法連線：' + remoteServerConfig.url;
      }
    }

    if (!btn) return;
    if (!isStandaloneOrApkRuntime()) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    btn.classList.remove('state-connected', 'state-connecting', 'state-offline');
    if (remoteServerConfig.state === 'connecting') {
      btn.classList.add('state-connecting');
      if (label) label.textContent = '連線中';
    } else if (remoteServerConfig.url && remoteServerConfig.state === 'connected') {
      btn.classList.add('state-connected');
      if (label) label.textContent = '已連線';
    } else if (remoteServerConfig.url) {
      btn.classList.add('state-offline');
      if (label) label.textContent = '未連線';
    } else {
      btn.classList.add('state-offline');
      if (label) label.textContent = '離線';
    }
  }

  function setServerSyncFeedback(message, kind) {
    var fb = el['server-sync-feedback'];
    if (!fb) return;
    fb.classList.remove('error', 'ok');
    if (!message) {
      fb.textContent = '';
      fb.classList.add('hidden');
      return;
    }
    fb.textContent = message;
    fb.classList.add(kind === 'ok' ? 'ok' : 'error');
    fb.classList.remove('hidden');
  }

  function openServerSyncModal() {
    if (!el['server-sync-backdrop']) return;
    if (el['server-sync-url']) el['server-sync-url'].value = remoteServerConfig.url || '';
    if (el['server-sync-pin']) el['server-sync-pin'].value = remoteServerConfig.pin || '';
    setServerSyncFeedback('', 'ok');
    updateRemoteSyncBadge();
    el['server-sync-backdrop'].classList.remove('hidden');
    if (el['server-sync-url'] && typeof el['server-sync-url'].focus === 'function') {
      try {
        el['server-sync-url'].focus();
      } catch (_) {}
    }
  }

  function closeServerSyncModal() {
    if (el['server-sync-backdrop']) {
      el['server-sync-backdrop'].classList.add('hidden');
    }
    setServerSyncFeedback('', 'ok');
  }

  async function handleServerSyncSubmit(ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    var rawUrl = el['server-sync-url'] ? el['server-sync-url'].value : '';
    var rawPin = el['server-sync-pin'] ? String(el['server-sync-pin'].value || '').trim() : '';
    var normalizedUrl = normalizeRemoteServerUrl(rawUrl);
    if (!normalizedUrl) {
      setServerSyncFeedback('請輸入有效的伺服器網址（例如 https://jiku.yourdomain.com）', 'error');
      return;
    }

    var saveBtn = el['btn-server-sync-save'];
    if (saveBtn) saveBtn.disabled = true;
    var prevUrl = remoteServerConfig.url;
    var prevState = remoteServerConfig.state;
    setServerSyncFeedback('正在測試連線...', 'ok');
    updateRemoteSyncBadge('connecting');

    try {
      var healthRes = await fetch(normalizedUrl + '/api/health', { method: 'GET' });
      if (!healthRes || !healthRes.ok) {
        throw new Error('health_failed');
      }
      var healthData = await healthRes.json();
      if (!healthData || healthData.ok !== true) {
        throw new Error('health_invalid');
      }

      if (rawPin) {
        var authRes = await fetch(normalizedUrl + '/api/admin/auth/status', {
          method: 'GET',
          headers: { 'X-Admin-Pin': rawPin }
        });
        if (authRes && authRes.ok) {
          var authData = await authRes.json();
          if (authData && authData.pinRequired && !authData.authenticated) {
            updateRemoteSyncBadge(prevUrl ? prevState : 'offline');
            setServerSyncFeedback('管理員 PIN 碼不正確，請重新確認', 'error');
            return;
          }
        }
      }

      saveRemoteServerConfig(normalizedUrl, rawPin);
      if (el['server-sync-url']) el['server-sync-url'].value = normalizedUrl;
      await flushOutboxToServer();
      try {
        var stateRes = await fetch(buildApiUrl('/api/state'));
        if (stateRes && stateRes.ok) {
          var stateData = await stateRes.json();
          if (stateData && Array.isArray(stateData.products)) {
            mergeServerProducts(stateData.products);
            normalizeLoadedProducts();
            saveToLocalStorage();
            updateCatalogBadge();
            invalidateRecognitionUICache();
            renderInventoryCardsList(true);
          }
        }
      } catch (_) {}

      connectSSE();
      updateRemoteSyncBadge('connected');
      closeServerSyncModal();
      showToast('已連線並同步雲端資料', 'ok');
    } catch (_) {
      updateRemoteSyncBadge(prevUrl ? 'offline' : 'offline');
      setServerSyncFeedback('無法連線至伺服器，請確認網址、HTTPS 憑證與網路狀態', 'error');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  function handleServerSyncDisconnect() {
    closeActiveSSE();
    saveRemoteServerConfig('', '');
    updateRemoteSyncBadge('offline');
    if (el['server-sync-url']) el['server-sync-url'].value = '';
    if (el['server-sync-pin']) el['server-sync-pin'].value = '';
    invalidateRecognitionUICache();
    renderInventoryCardsList(true);
    closeServerSyncModal();
    showToast('已中斷連線，切換回離線單機模式', 'warn');
  }

  function sanitizeImageSrc(url, fallback) {
    var fb = fallback !== undefined ? fallback : EMPTY_THUMB_DATA_URI;
    if (!url || typeof url !== 'string') return fb;
    var trimmed = url.trim();
    if (!trimmed) return fb;
    if (/^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml)(?:[;,])/i.test(trimmed)) {
      return trimmed;
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }
    if (trimmed.charAt(0) === '/' && trimmed.charAt(1) !== '/') {
      var remoteBase = getRemoteServerBase();
      return remoteBase ? remoteBase + trimmed : trimmed;
    }
    return fb;
  }

  var inventoryListDirty = true;
  var lastInventoryRenderKey = '';
  var hasRenderedInventoryOnce = false;

  function renderInventoryCardsList(force) {
    var container = el['inventory-cards-list'];
    if (!container) return;
    if (!force && state.activeTab !== 'register') {
      inventoryListDirty = true;
      return;
    }

    var keyParts = [];
    for (var k = 0; k < state.products.length; k++) {
      var kp = state.products[k];
      if (!kp) continue;
      keyParts.push(
        [
          kp.id || '',
          kp.name || '',
          kp.price || 0,
          kp.stock || 0,
          kp.unit || '',
          kp.expiryDate || '',
          kp.cost || 0,
          (kp.thumbnail || '').length
        ].join(':')
      );
    }
    var nextKey = getRemoteServerBase() + '||' + keyParts.join('|');
    if (!force && hasRenderedInventoryOnce && !inventoryListDirty && lastInventoryRenderKey === nextKey) {
      return;
    }

    var htmlParts = [];
    for (var i = 0; i < state.products.length; i++) {
      var p = state.products[i];
      if (!p) continue;
      var thumbSrc = sanitizeImageSrc(p.thumbnail, EMPTY_THUMB_DATA_URI);
      var priceNum = Number(p.price) || 0;
      var stockNum = Number.isFinite(Number(p.stock)) ? Number(p.stock) : 0;
      var unitStr = p.unit || '件';
      var expiryStr = p.expiryDate && String(p.expiryDate).trim() ? String(p.expiryDate).trim() : '--';
      var costNum = Number(p.cost) || 0;

      htmlParts.push(
        '<div class="panel merchant-card inventory-item-card" data-product-id="' + escapeHtml(p.id) + '">' +
          '<div class="panel-body">' +
            '<div class="product-card-layout">' +
              '<img class="product-card-thumb" loading="lazy" decoding="async" src="' + escapeHtml(thumbSrc) + '" alt="商品縮圖" />' +
              '<div class="product-card-details">' +
                '<div class="product-card-row">' +
                  '<span class="product-card-label">品名</span>' +
                  '<strong class="product-card-val name-val">' + escapeHtml(p.name) + '</strong>' +
                '</div>' +
                '<div class="product-card-row">' +
                  '<span class="product-card-label">價格</span>' +
                  '<strong class="product-card-val price-val">NT$ ' + priceNum.toLocaleString() + '</strong>' +
                '</div>' +
                '<div class="product-card-row">' +
                  '<span class="product-card-label">存量</span>' +
                  '<strong class="product-card-val">' + stockNum + ' ' + escapeHtml(unitStr) + '</strong>' +
                '</div>' +
                '<div class="product-card-row">' +
                  '<span class="product-card-label">效期</span>' +
                  '<strong class="product-card-val">' + escapeHtml(expiryStr) + '</strong>' +
                '</div>' +
                '<div class="product-card-row">' +
                  '<span class="product-card-label">成本</span>' +
                  '<strong class="product-card-val mono">NT$ ' + costNum.toLocaleString() + '</strong>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</div>'
      );
    }
    container.innerHTML = htmlParts.join('');
    inventoryListDirty = false;
    hasRenderedInventoryOnce = true;
    lastInventoryRenderKey = nextKey;
  }

  function updateCatalogBadge() {
    inventoryListDirty = true;
    if (state.activeTab === 'register') {
      renderInventoryCardsList();
    }
  }

  // ==========================================================================
  // IndexedDB Async Store + LocalStorage + Offline Outbox + SSE Multi-Device Sync
  // ==========================================================================
  var IDBStore = (function () {
    var dbPromise = null;
    function openDB() {
      if (dbPromise) return dbPromise;
      if (typeof indexedDB === 'undefined') return Promise.resolve(null);
      dbPromise = new Promise(function (resolve) {
        try {
          var req = indexedDB.open('vision_pos_idb_v1', 2);
          req.onupgradeneeded = function (e) {
            var db = e.target.result;
            if (!db.objectStoreNames.contains('kv')) {
              db.createObjectStore('kv');
            }
            if (!db.objectStoreNames.contains('products')) {
              db.createObjectStore('products', { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains('media')) {
              db.createObjectStore('media', { keyPath: 'productId' });
            }
          };
          req.onsuccess = function () {
            var db = req.result;
            if (db) {
              db.onversionchange = function () {
                try {
                  db.close();
                } catch (_) {}
                dbPromise = null;
              };
            }
            resolve(db);
          };
          req.onerror = function () {
            dbPromise = null;
            resolve(null);
          };
        } catch (_) {
          dbPromise = null;
          resolve(null);
        }
      });
      return dbPromise;
    }

    function splitProductRecord(product) {
      if (!product || typeof product !== 'object' || !product.id) {
        return { meta: null, media: null, hasMediaArray: false };
      }
      var meta = {};
      for (var k in product) {
        if (Object.prototype.hasOwnProperty.call(product, k) && k !== 'photoFullSlots' && k.charAt(0) !== '_') {
          meta[k] = product[k];
        }
      }
      var hasMediaArray = Array.isArray(product.photoFullSlots);
      var hasAnyMedia = false;
      if (hasMediaArray) {
        for (var i = 0; i < product.photoFullSlots.length; i++) {
          if (product.photoFullSlots[i]) {
            hasAnyMedia = true;
            break;
          }
        }
      }
      var media = hasAnyMedia
        ? {
            productId: String(meta.id),
            photoFullSlots: product.photoFullSlots.slice(),
            updatedAt: Number(meta.updatedAt) || Date.now()
          }
        : null;
      return { meta: meta, media: media, hasMediaArray: hasMediaArray };
    }

    function bindWriteTx(tx, resolve, successVal) {
      var settled = false;
      function done(val) {
        if (settled) return;
        settled = true;
        resolve(val);
      }
      tx.oncomplete = function () {
        done(successVal);
      };
      tx.onerror = function () {
        done(false);
      };
      tx.onabort = function () {
        done(false);
      };
    }

    return {
      get: function (key) {
        return openDB().then(function (db) {
          if (!db || !db.objectStoreNames.contains('kv')) return null;
          return new Promise(function (resolve) {
            try {
              var tx = db.transaction('kv', 'readonly');
              var req = tx.objectStore('kv').get(key);
              req.onsuccess = function () {
                resolve(req.result || null);
              };
              req.onerror = function () {
                resolve(null);
              };
            } catch (_) {
              resolve(null);
            }
          });
        });
      },
      set: function (key, val) {
        return openDB().then(function (db) {
          if (!db || !db.objectStoreNames.contains('kv')) return false;
          return new Promise(function (resolve) {
            try {
              var tx = db.transaction('kv', 'readwrite');
              bindWriteTx(tx, resolve, true);
              tx.objectStore('kv').put(val, key);
            } catch (_) {
              resolve(false);
            }
          });
        });
      },
      getAllProducts: function () {
        return openDB().then(function (db) {
          if (!db || !db.objectStoreNames.contains('products')) return [];
          return new Promise(function (resolve) {
            try {
              var tx = db.transaction('products', 'readonly');
              var store = tx.objectStore('products');
              var list = [];
              var req = store.openCursor();
              req.onsuccess = function (e) {
                var cursor = e.target.result;
                if (cursor) {
                  if (cursor.value) list.push(cursor.value);
                  cursor.continue();
                } else {
                  list.sort(function (a, b) {
                    var ta = Number((a && (a.updatedAt || a.createdAt)) || 0);
                    var tb = Number((b && (b.updatedAt || b.createdAt)) || 0);
                    return tb - ta;
                  });
                  resolve(list);
                }
              };
              req.onerror = function () {
                resolve([]);
              };
            } catch (_) {
              resolve([]);
            }
          });
        });
      },
      putProduct: function (product, updatedAtTs) {
        var split = splitProductRecord(product);
        if (!split.meta) return Promise.resolve(false);
        return openDB().then(function (db) {
          if (!db || !db.objectStoreNames.contains('products')) return false;
          return new Promise(function (resolve) {
            try {
              var tx = db.transaction(['products', 'media', 'kv'], 'readwrite');
              bindWriteTx(tx, resolve, true);
              tx.objectStore('products').put(split.meta);
              if (split.media) {
                tx.objectStore('media').put(split.media);
              } else if (split.hasMediaArray) {
                tx.objectStore('media').delete(split.meta.id);
              }
              tx.objectStore('kv').put(
                { updatedAt: Number(updatedAtTs) || Date.now(), schemaVersion: 2 },
                'meta'
              );
            } catch (_) {
              resolve(false);
            }
          });
        });
      },
      deleteProduct: function (productId, updatedAtTs) {
        if (!productId) return Promise.resolve(false);
        return openDB().then(function (db) {
          if (!db || !db.objectStoreNames.contains('products')) return false;
          return new Promise(function (resolve) {
            try {
              var tx = db.transaction(['products', 'media', 'kv'], 'readwrite');
              bindWriteTx(tx, resolve, true);
              tx.objectStore('products').delete(productId);
              tx.objectStore('media').delete(productId);
              tx.objectStore('kv').put(
                { updatedAt: Number(updatedAtTs) || Date.now(), schemaVersion: 2 },
                'meta'
              );
            } catch (_) {
              resolve(false);
            }
          });
        });
      },
      putAllProducts: function (list, replaceAll, updatedAtTs) {
        var items = Array.isArray(list) ? list : [];
        return openDB().then(function (db) {
          if (!db || !db.objectStoreNames.contains('products')) return false;
          return new Promise(function (resolve) {
            try {
              var tx = db.transaction(['products', 'media', 'kv'], 'readwrite');
              bindWriteTx(tx, resolve, true);
              var productsStore = tx.objectStore('products');
              var mediaStore = tx.objectStore('media');
              if (replaceAll) {
                productsStore.clear();
                if (items.length === 0) {
                  mediaStore.clear();
                }
              }
              for (var i = 0; i < items.length; i++) {
                var split = splitProductRecord(items[i]);
                if (!split.meta) continue;
                productsStore.put(split.meta);
                if (split.media) {
                  mediaStore.put(split.media);
                }
              }
              tx.objectStore('kv').put(
                { updatedAt: Number(updatedAtTs) || Date.now(), schemaVersion: 2 },
                'meta'
              );
            } catch (_) {
              resolve(false);
            }
          });
        });
      },
      getProductMedia: function (productId) {
        if (!productId) return Promise.resolve(null);
        return openDB().then(function (db) {
          if (!db || !db.objectStoreNames.contains('media')) return null;
          return new Promise(function (resolve) {
            try {
              var tx = db.transaction('media', 'readonly');
              var req = tx.objectStore('media').get(productId);
              req.onsuccess = function () {
                resolve(req.result || null);
              };
              req.onerror = function () {
                resolve(null);
              };
            } catch (_) {
              resolve(null);
            }
          });
        });
      }
    };
  })();

  var broadcastChannel = null;
  try {
    if ('BroadcastChannel' in window) {
      broadcastChannel = new BroadcastChannel('vision_pos_edge_sync');
      broadcastChannel.onmessage = function (ev) {
        if (ev.data && ev.data.type === 'state_updated') {
          Promise.all([IDBStore.get('meta'), IDBStore.getAllProducts()])
            .then(function (pair) {
              var idbMeta = pair[0];
              var idbProds = pair[1];
              if (idbMeta && idbMeta.schemaVersion >= 2) {
                state.products = (Array.isArray(idbProds) ? idbProds : []).filter(isMerchantProduct);
                state._localUpdatedAt = Number(idbMeta.updatedAt) || Date.now();
              } else {
                loadFromLocalStorage();
              }
              normalizeLoadedProducts(true);
              updateCatalogBadge();
              invalidateRecognitionUICache();
              scheduleRecognition(true);
            })
            .catch(function () {
              loadFromLocalStorage();
              normalizeLoadedProducts(true);
              updateCatalogBadge();
              invalidateRecognitionUICache();
              scheduleRecognition(true);
            });
        }
      };
    }
  } catch (_) {
    broadcastChannel = null;
  }

  function getOutboxQueue() {
    try {
      var raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function stripOutboxPayload(payload, stripFullMedia) {
    if (!payload || typeof payload !== 'object') return payload;
    var copy = {};
    for (var k in payload) {
      if (!Object.prototype.hasOwnProperty.call(payload, k)) continue;
      if (k.charAt(0) === '_') continue;
      if (stripFullMedia && k === 'photoFullSlots') continue;
      copy[k] = payload[k];
    }
    return copy;
  }

  function saveOutboxQueue(list) {
    var trimmed = Array.isArray(list) ? list.slice(-150) : [];
    IDBStore.set('outbox', trimmed);
    if (trimmed.length === 0) {
      try {
        if (typeof localStorage.removeItem === 'function') {
          localStorage.removeItem(OUTBOX_STORAGE_KEY);
        } else {
          localStorage.setItem(OUTBOX_STORAGE_KEY, '[]');
        }
      } catch (_) {
        try {
          localStorage.setItem(OUTBOX_STORAGE_KEY, '[]');
        } catch (_e2) {}
      }
      return;
    }
    try {
      localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(trimmed));
    } catch (_) {
      try {
        var compactQueue = trimmed.map(function (item) {
          if (!item || typeof item !== 'object') return item;
          var compactItem = {};
          for (var k in item) {
            if (Object.prototype.hasOwnProperty.call(item, k)) {
              compactItem[k] = k === 'payload' ? stripOutboxPayload(item.payload, true) : item[k];
            }
          }
          return compactItem;
        });
        localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(compactQueue));
      } catch (_e3) {}
    }
  }

  function enqueueOutbox(op) {
    if (!op || typeof op !== 'object') return;
    var list = getOutboxQueue();
    var copy = {};
    for (var k in op) {
      if (Object.prototype.hasOwnProperty.call(op, k)) {
        copy[k] = k === 'payload' ? stripOutboxPayload(op.payload, false) : op[k];
      }
    }
    copy.queuedAt = Date.now();
    var targetId = copy.id || (copy.payload && copy.payload.id) || '';
    if (targetId) {
      list = list.filter(function (prev) {
        if (!prev) return false;
        var prevId = prev.id || (prev.payload && prev.payload.id) || '';
        if (prevId !== targetId) return true;
        if (copy.type === 'delete_product') {
          return prev.type !== 'upsert_product' && prev.type !== 'patch_product' && prev.type !== 'delete_product';
        }
        if (copy.type === 'upsert_product') {
          return prev.type !== 'upsert_product' && prev.type !== 'patch_product';
        }
        if (copy.type === 'patch_product') {
          return prev.type !== 'patch_product';
        }
        return true;
      });
    }
    list.push(copy);
    saveOutboxQueue(list);
  }

  var isFlushingOutbox = false;
  async function flushOutboxToServer() {
    if (isFlushingOutbox || !isServerSyncEnabled()) return;
    isFlushingOutbox = true;
    try {
      var queue = getOutboxQueue();
      if (queue.length === 0) {
        var idbQueue = await IDBStore.get('outbox');
        if (Array.isArray(idbQueue) && idbQueue.length > 0) {
          queue = idbQueue;
        }
      }
      if (queue.length === 0) return;
      var remaining = [];
      for (var i = 0; i < queue.length; i++) {
        var item = queue[i];
        try {
          if (item.type === 'upsert_product') {
            var r1 = await fetch(buildApiUrl('/api/products'), {
              method: 'POST',
              headers: buildApiHeaders({ 'Content-Type': 'application/json' }, false),
              body: JSON.stringify(item.payload)
            });
            if (!r1.ok && r1.status >= 500) remaining.push(item);
          } else if (item.type === 'patch_product') {
            var r2 = await fetch(buildApiUrl('/api/products/' + encodeURIComponent(item.id)), {
              method: 'PATCH',
              headers: buildApiHeaders({ 'Content-Type': 'application/json' }, false),
              body: JSON.stringify(item.payload)
            });
            if (!r2.ok && r2.status >= 500) remaining.push(item);
          } else if (item.type === 'delete_product') {
            var r3 = await fetch(buildApiUrl('/api/products/' + encodeURIComponent(item.id)), {
              method: 'DELETE',
              headers: buildApiHeaders({}, true)
            });
            if (r3.status === 403) {
              showToast('需要正確的管理員 PIN 碼才能從伺服器刪除商品', 'warn');
            } else if (!r3.ok && r3.status >= 500) {
              remaining.push(item);
            }
          }
        } catch (_) {
          remaining.push(item);
        }
      }
      saveOutboxQueue(remaining);
    } finally {
      isFlushingOutbox = false;
    }
  }

  function stripVolatileProductKeys(p) {
    if (!p || typeof p !== 'object') return p;
    var copy = {};
    for (var k in p) {
      if (Object.prototype.hasOwnProperty.call(p, k) && k !== 'photoFullSlots' && k.charAt(0) !== '_') {
        copy[k] = p[k];
      }
    }
    return copy;
  }

  function writeCompactLocalMirror(nowTs) {
    var ts = Number(nowTs) || Date.now();
    try {
      var compactProducts = state.products.map(stripVolatileProductKeys);
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          products: compactProducts,
          updatedAt: ts
        })
      );
    } catch (_) {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            updatedAt: ts,
            storageEngine: 'idb_v2',
            count: state.products.length
          })
        );
      } catch (_e2) {}
    }
  }

  function saveToLocalStorage(changedProduct) {
    var nowTs = Date.now();
    state._localUpdatedAt = nowTs;
    if (changedProduct && changedProduct.id) {
      IDBStore.putProduct(changedProduct, nowTs);
    } else {
      IDBStore.putAllProducts(state.products, true, nowTs);
    }
    writeCompactLocalMirror(nowTs);
  }

  function persistDeleteProduct(productId) {
    var nowTs = Date.now();
    state._localUpdatedAt = nowTs;
    if (productId) {
      IDBStore.deleteProduct(productId, nowTs);
    } else {
      IDBStore.putAllProducts(state.products, true, nowTs);
    }
    writeCompactLocalMirror(nowTs);
  }

  function loadFromLocalStorage() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.updatedAt !== undefined) {
        state._localUpdatedAt = Number(parsed.updatedAt) || 0;
      }
      if (parsed && Array.isArray(parsed.products)) {
        state.products = parsed.products
          .filter(isMerchantProduct)
          .map(function (p, idx) {
            if (!p.id) p.id = 'prd-repaired-' + idx + '-' + Date.now().toString(36);
            return p;
          });
        return true;
      }
    } catch (_) {}
    return false;
  }

  function normalizeLoadedProducts(skipPersist) {
    var changed = false;
    state.products = state.products.filter(isMerchantProduct);
    state.products.forEach(function (p) {
      if (
        Object.prototype.propertyIsEnumerable.call(p, '_f32Neural') ||
        Object.prototype.propertyIsEnumerable.call(p, '_f32NeuralLen') ||
        Object.prototype.propertyIsEnumerable.call(p, '_f32NeuralSource')
      ) {
        delete p._f32Neural;
        delete p._f32NeuralLen;
        delete p._f32NeuralSource;
        changed = true;
      }
      if (
        Object.prototype.propertyIsEnumerable.call(p, '_f32Descs') ||
        Object.prototype.propertyIsEnumerable.call(p, '_centroid')
      ) {
        delete p._f32Descs;
        delete p._centroid;
        delete p._f32Source;
        delete p._f32Len;
        changed = true;
      }
      if (Array.isArray(p.descriptors) && p.descriptors.length > 0) {
        if (typeof p.descriptors[0] !== 'string') {
          p.descriptors = VisionEngine.deduplicateDescriptors(p.descriptors, 16);
          p.descriptorVersion = 2;
          changed = true;
        }
        VisionEngine.ensureProductCache(p);
      }
      if (
        Array.isArray(p.neuralDescriptors) &&
        p.neuralDescriptors.length > 0 &&
        typeof VisionEngine.ensureProductNeuralCache === 'function'
      ) {
        VisionEngine.ensureProductNeuralCache(p);
      }
      if (p.thumbnail && p.thumbnail.length > 14000) {
        VisionEngine.extractDescriptorsFromThumbnail(p.thumbnail, function (newDescs, thumb128) {
          if (thumb128 && thumb128.length < p.thumbnail.length) {
            p.thumbnail = thumb128;
            if ((!p.descriptors || p.descriptors.length === 0) && Array.isArray(newDescs)) {
              p.descriptors = newDescs;
              VisionEngine.ensureProductCache(p);
            }
            saveToLocalStorage(p);
          }
        });
      }
    });
    if (changed && !skipPersist) {
      saveToLocalStorage();
    }
    updateCatalogBadge();
  }

  function mergeServerProducts(serverProducts) {
    if (!Array.isArray(serverProducts)) return;
    var byId = new Map();
    for (var i = 0; i < serverProducts.length; i++) {
      var sp = serverProducts[i];
      if (isMerchantProduct(sp) && sp.id) {
        byId.set(sp.id, sp);
      }
    }
    if (getOutboxQueue().length > 0) {
      for (var j = 0; j < state.products.length; j++) {
        var lp = state.products[j];
        if (!isMerchantProduct(lp) || !lp.id) continue;
        var existing = byId.get(lp.id);
        if (!existing || (lp.updatedAt || 0) > (existing.updatedAt || 0)) {
          byId.set(lp.id, lp);
        }
      }
    }
    state.products = Array.from(byId.values());
  }

  async function initDataStore() {
    var hasLocal = loadFromLocalStorage();
    var localUpdatedAt = state._localUpdatedAt || 0;
    var idbMeta = await IDBStore.get('meta');
    var hasV2Schema = !!(idbMeta && idbMeta.schemaVersion >= 2);

    if (hasV2Schema) {
      var idbUpdatedAt = Number(idbMeta.updatedAt) || 0;
      if (hasLocal && localUpdatedAt > idbUpdatedAt) {
        await IDBStore.putAllProducts(state.products, true, localUpdatedAt);
        state._localUpdatedAt = localUpdatedAt;
      } else {
        var idbProducts = await IDBStore.getAllProducts();
        state.products = idbProducts
          .filter(isMerchantProduct)
          .map(function (p, idx) {
            if (!p.id) p.id = 'prd-repaired-' + idx + '-' + Date.now().toString(36);
            return p;
          });
        state._localUpdatedAt = idbUpdatedAt;
        hasLocal = true;
      }
    } else {
      var legacySnap = await IDBStore.get('store');
      var legacyUpdatedAt = legacySnap ? Number(legacySnap.updatedAt) || 0 : 0;
      if (legacySnap && Array.isArray(legacySnap.products) && (!hasLocal || legacyUpdatedAt >= localUpdatedAt)) {
        state.products = legacySnap.products
          .filter(isMerchantProduct)
          .map(function (p, idx) {
            if (!p.id) p.id = 'prd-repaired-' + idx + '-' + Date.now().toString(36);
            return p;
          });
        state._localUpdatedAt = legacyUpdatedAt;
        hasLocal = true;
      }
      var migrationTs = state._localUpdatedAt || Date.now();
      var migratedOk = false;
      if (state.products.length > 0 || (legacySnap && Array.isArray(legacySnap.products))) {
        migratedOk = await IDBStore.putAllProducts(state.products, true, migrationTs);
        if (migratedOk) {
          state.products.forEach(function (p) {
            if (p && p.photoFullSlots) delete p.photoFullSlots;
          });
          writeCompactLocalMirror(migrationTs);
        }
      } else {
        await IDBStore.set('meta', { updatedAt: 0, schemaVersion: 2 });
      }
    }
    normalizeLoadedProducts();

    loadRemoteServerConfig();
    updateRemoteSyncBadge();

    if (isServerSyncEnabled()) {
      try {
        updateRemoteSyncBadge('connecting');
        await flushOutboxToServer();
        var res = await fetch(buildApiUrl('/api/state'));
        if (res.ok) {
          var data = await res.json();
          if (Array.isArray(data.products)) {
            mergeServerProducts(data.products);
            normalizeLoadedProducts();
            saveToLocalStorage();
          }
          updateRemoteSyncBadge('connected');
          connectSSE();
        } else {
          updateRemoteSyncBadge('offline');
        }
      } catch (_) {
        updateRemoteSyncBadge('offline');
      }
    }

    updateCatalogBadge();
    invalidateRecognitionUICache();
    updateRecognitionUI({
      matched: false,
      exactBarcode: false,
      product: null,
      bestCandidate: null,
      similarity: 0,
      margin: 0,
      topCandidates: []
    });
  }

  var activeEventSource = null;
  var sseReconnectTimer = null;
  var sseBackoffMs = 2000;

  function closeActiveSSE() {
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    if (activeEventSource) {
      try {
        activeEventSource.close();
      } catch (_) {}
      activeEventSource = null;
    }
  }

  function connectSSE() {
    closeActiveSSE();
    if (!isServerSyncEnabled() || typeof EventSource === 'undefined') return;
    try {
      var devType = window.VisionPOSAndroid
        ? 'Android-APK'
        : /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)
          ? 'Merchant-Mobile'
          : 'Merchant-Terminal';
      var es = new EventSource(buildApiUrl('/api/events?deviceType=' + encodeURIComponent(devType)));
      activeEventSource = es;

      es.onopen = function () {
        sseBackoffMs = 2000;
        updateRemoteSyncBadge('connected');
      };

      es.addEventListener('init', async function (e) {
        sseBackoffMs = 2000;
        updateRemoteSyncBadge('connected');
        await flushOutboxToServer();
        var msg = JSON.parse(e.data);
        var payload = msg.payload || {};
        if (Array.isArray(payload.products)) {
          mergeServerProducts(payload.products);
          normalizeLoadedProducts();
          saveToLocalStorage();
          invalidateRecognitionUICache();
          scheduleRecognition(true);
        }
      });

      es.addEventListener('product_upserted', function (e) {
        var msg = JSON.parse(e.data);
        var prod = msg.payload && msg.payload.product;
        if (!isMerchantProduct(prod)) return;
        VisionEngine.ensureProductCache(prod);
        if (Array.isArray(prod.neuralDescriptors) && prod.neuralDescriptors.length > 0 && typeof VisionEngine.ensureProductNeuralCache === 'function') {
          VisionEngine.ensureProductNeuralCache(prod);
        }
        var idx = state.products.findIndex(function (p) {
          return p.id === prod.id;
        });
        if (idx >= 0) {
          state.products[idx] = prod;
        } else {
          state.products.unshift(prod);
        }
        updateCatalogBadge();
        saveToLocalStorage(prod);
        invalidateRecognitionUICache();
        scheduleRecognition(true);
      });

      es.addEventListener('product_deleted', function (e) {
        var msg = JSON.parse(e.data);
        var delId = msg.payload && msg.payload.id;
        if (!delId) return;
        state.products = state.products.filter(function (p) {
          return p.id !== delId;
        });
        if (state.currentMatch && state.currentMatch.id === delId) {
          state.currentMatch = null;
        }
        updateCatalogBadge();
        persistDeleteProduct(delId);
        invalidateRecognitionUICache();
        scheduleRecognition(true);
      });

      es.addEventListener('products_synced', function (e) {
        var msg = JSON.parse(e.data);
        var payload = msg.payload || {};
        if (Array.isArray(payload.products)) {
          state.products = payload.products.filter(isMerchantProduct);
          normalizeLoadedProducts();
          saveToLocalStorage();
          invalidateRecognitionUICache();
          scheduleRecognition(true);
        }
      });

      es.onerror = function () {
        if (activeEventSource !== es) return;
        try {
          es.close();
        } catch (_) {}
        activeEventSource = null;
        updateRemoteSyncBadge('offline');
        if (document.hidden || sseReconnectTimer || !isServerSyncEnabled()) return;
        var waitMs = sseBackoffMs;
        sseBackoffMs = Math.min(30000, Math.round(sseBackoffMs * 1.8));
        sseReconnectTimer = setTimeout(function () {
          sseReconnectTimer = null;
          if (!document.hidden && isServerSyncEnabled()) {
            connectSSE();
          }
        }, waitMs);
      };
    } catch (_) {
      activeEventSource = null;
      updateRemoteSyncBadge('offline');
    }
  }

  function notifyPeers(changedProduct) {
    saveToLocalStorage(changedProduct);
    updateCatalogBadge();
    if (broadcastChannel) {
      try {
        broadcastChannel.postMessage({ type: 'state_updated', timestamp: Date.now() });
      } catch (_) {}
    }
  }

  // ==========================================================================
  // Optical Camera Pipeline (Live WebRTC Primary 1x Rear Lens + Native Photo)
  // ==========================================================================
  var bgCameraReleaseTimer = null;
  var stageCanvasCtx = null;

  function clearBgCameraReleaseTimer() {
    if (bgCameraReleaseTimer) {
      clearTimeout(bgCameraReleaseTimer);
      bgCameraReleaseTimer = null;
    }
  }

  function syncRegCameraVideo() {
    var regVideo = el['reg-camera-video'];
    if (!regVideo) return;
    if (state.mediaStream) {
      if (regVideo.srcObject !== state.mediaStream) {
        regVideo.srcObject = state.mediaStream;
      }
      regVideo.classList.toggle('mirrored', state.facingMode === 'user');
      if (typeof regVideo.play === 'function') {
        try {
          var p = regVideo.play();
          if (p && typeof p.catch === 'function') p.catch(function () {});
        } catch (_) {}
      }
    } else {
      regVideo.srcObject = null;
    }
  }

  var webcamStartSeq = 0;

  function stopStreamTracks(s) {
    if (!s || typeof s.getTracks !== 'function') return;
    try {
      s.getTracks().forEach(function (t) {
        if (t && typeof t.stop === 'function') t.stop();
      });
    } catch (_) {}
  }

  function stopWebcamStream() {
    webcamStartSeq++;
    cancelVideoFrameSync();
    if (state.mediaStream) {
      stopStreamTracks(state.mediaStream);
      state.mediaStream = null;
    }
    if (el['camera-video']) {
      el['camera-video'].srcObject = null;
    }
    syncRegCameraVideo();
    state.hasEvaluatedFrame = false;
    state.isActivelyMoving = false;
    updateHudCameraStatus();
  }

  async function startWebcamStream(isSilentOrAuto) {
    stopWebcamStream();
    clearBgCameraReleaseTimer();
    var mySeq = ++webcamStartSeq;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (mySeq !== webcamStartSeq) return;
      state.sourceMode = 'standby';
      renderStageCanvasFrame();
      updateHudCameraStatus();
      if (!isSilentOrAuto) {
        showToast('⚠️ 此環境不支援即時相機串流', 'warn');
      }
      return;
    }

    var height = state.resolutionHeight || 480;
    var width = Math.round(height * (4 / 3));
    var videoConstraints = {
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: 24, max: 30 }
    };

    if (state.selectedDeviceId) {
      videoConstraints.deviceId = { exact: state.selectedDeviceId };
    } else {
      videoConstraints.facingMode = { ideal: state.facingMode };
    }

    var stream = null;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false
        });
      } catch (_) {
        if (mySeq !== webcamStartSeq) return;
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false
        });
      }
      if (mySeq !== webcamStartSeq) {
        stopStreamTracks(stream);
        return;
      }

      // Multi-Lens Android Flagship Guard (Samsung, Xiaomi, OPPO, vivo, Pixel, Sony):
      // Automatically switch away from ultra-wide/macro/depth auxiliary lenses to the primary 1x rear camera.
      if (state.facingMode === 'environment' && !state.selectedDeviceId && navigator.mediaDevices.enumerateDevices) {
        try {
          var firstTrack = stream.getVideoTracks()[0];
          var label0 = ((firstTrack && firstTrack.label) || '').toLowerCase();
          var caps0 = firstTrack && firstTrack.getCapabilities ? firstTrack.getCapabilities() : {};
          var looksAuxiliary = /ultra|wide-angle|0\.5|0\.6|macro|tele|depth|tof|mono/i.test(label0);
          if (looksAuxiliary || (!caps0.torch && /camera2\s+[2-9]/i.test(label0))) {
            var allDevs = await navigator.mediaDevices.enumerateDevices();
            if (mySeq !== webcamStartSeq) {
              stopStreamTracks(stream);
              return;
            }
            var backCams = allDevs.filter(function (d) {
              return (
                d.kind === 'videoinput' &&
                /back|rear|environment|後|0/i.test(d.label || '') &&
                !/front|user|前|ultra|macro|tele|depth|tof/i.test(d.label || '')
              );
            });
            var primaryRear =
              backCams.find(function (d) {
                return /camera2\s*0|main|0,\s*facing\s*back/i.test(d.label || '');
              }) || backCams[0];
            var firstDevId =
              firstTrack && firstTrack.getSettings ? firstTrack.getSettings().deviceId : '';
            if (primaryRear && primaryRear.deviceId && primaryRear.deviceId !== firstDevId) {
              var betterStream = await navigator.mediaDevices.getUserMedia({
                video: {
                  deviceId: { exact: primaryRear.deviceId },
                  width: { ideal: width },
                  height: { ideal: height },
                  frameRate: { ideal: 24, max: 30 }
                },
                audio: false
              });
              if (mySeq !== webcamStartSeq) {
                stopStreamTracks(betterStream);
                stopStreamTracks(stream);
                return;
              }
              stopStreamTracks(stream);
              stream = betterStream;
            }
          }
        } catch (_) {}
      }

      if (mySeq !== webcamStartSeq) {
        stopStreamTracks(stream);
        return;
      }

      // Enable Continuous Autofocus / Exposure / White-Balance on Android Camera2 WebRTC tracks
      try {
        var activeTrack = stream.getVideoTracks()[0];
        if (activeTrack && activeTrack.getCapabilities && activeTrack.applyConstraints) {
          var caps = activeTrack.getCapabilities();
          var adv = {};
          if (Array.isArray(caps.focusMode) && caps.focusMode.indexOf('continuous') !== -1) {
            adv.focusMode = 'continuous';
          }
          if (Array.isArray(caps.exposureMode) && caps.exposureMode.indexOf('continuous') !== -1) {
            adv.exposureMode = 'continuous';
          }
          if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.indexOf('continuous') !== -1) {
            adv.whiteBalanceMode = 'continuous';
          }
          if (Object.keys(adv).length > 0) {
            activeTrack.applyConstraints({ advanced: [adv] }).catch(function () {});
          }
        }
      } catch (_) {}

      state.mediaStream = stream;
      state.sourceMode = 'webcam';
      state.autoPausedWebcamInBg = false;
      state.hasEvaluatedFrame = false;
      state.pendingHysteresis = false;
      state.isActivelyMoving = false;
      state.isEcoSleeping = false;
      state.staticFrameStreak = 0;
      state.lastActiveMotionMs = Date.now();

      var video = el['camera-video'];
      if (video) {
        video.srcObject = stream;
        video.removeAttribute('style');
        video.classList.toggle('mirrored', state.facingMode === 'user');
        video.classList.remove('hidden');
        await video.play();
        if (mySeq !== webcamStartSeq) {
          stopStreamTracks(stream);
          if (state.mediaStream === stream) {
            state.mediaStream = null;
          }
          return;
        }
      }
      syncRegCameraVideo();
      if (el['stage-canvas']) el['stage-canvas'].classList.add('hidden');

      VisionEngine.resetMotionGate();
      updateHudCameraStatus();
      scheduleRecognition(true);
      if (!isSilentOrAuto) {
        showToast('✅ 已啟動即時辨識');
      }
    } catch (_) {
      stopStreamTracks(stream);
      if (mySeq !== webcamStartSeq) return;
      state.mediaStream = null;
      state.sourceMode = 'standby';
      state.hasEvaluatedFrame = false;
      state.pendingHysteresis = false;
      state.isActivelyMoving = false;
      if (el['camera-video']) el['camera-video'].classList.add('hidden');
      if (el['stage-canvas']) el['stage-canvas'].classList.remove('hidden');
      renderStageCanvasFrame();
      updateHudCameraStatus();

      if (!isSilentOrAuto) {
        showToast('⚠️ 無法存取相機鏡頭，請確認已允許相機權限', 'warn');
      }
    }
  }

  function renderStageCanvasFrame() {
    var canvas = el['stage-canvas'];
    var video = el['camera-video'];
    if (!canvas) return;

    if (
      state.sourceMode === 'webcam' &&
      state.mediaStream &&
      video &&
      video.readyState >= 2 &&
      video.videoWidth > 0
    ) {
      video.classList.remove('hidden');
      canvas.classList.add('hidden');
      return;
    }

    if (video) video.classList.add('hidden');
    canvas.classList.remove('hidden');
    if (!stageCanvasCtx) {
      stageCanvasCtx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    }
    var ctx = stageCanvasCtx;
    var w = canvas.width;
    var h = canvas.height;

    // Clean Merchant Camera Standby Canvas (Zero fake demo items)
    var grad = ctx.createRadialGradient(w * 0.5, h * 0.48, 24, w * 0.5, h * 0.5, w * 0.72);
    grad.addColorStop(0, '#f7fbf9');
    grad.addColorStop(1, '#e2f0e9');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = 'rgba(18, 43, 36, 0.90)';
    ctx.font = '600 17px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(
      state.autoPausedWebcamInBg ? '省電待機中（返回畫面即自動恢復辨識）' : '正在啟動相機鏡頭（請確認已允許相機權限）',
      w * 0.5,
      h * 0.5 - 6
    );
    ctx.fillStyle = 'rgba(71, 102, 93, 0.85)';
    ctx.font = '13px system-ui, -apple-system, sans-serif';
    ctx.fillText('將商品或條碼置於中央取景框即可自動比對建檔資料', w * 0.5, h * 0.5 + 20);
  }

  function getActiveVideoSourceElement() {
    if (
      state.activeTab === 'form' &&
      state.sourceMode === 'webcam' &&
      state.mediaStream &&
      el['reg-camera-video'] &&
      el['reg-camera-video'].readyState >= 2 &&
      el['reg-camera-video'].videoWidth > 0
    ) {
      return el['reg-camera-video'];
    }
    if (
      state.sourceMode === 'webcam' &&
      state.mediaStream &&
      el['camera-video'] &&
      el['camera-video'].readyState >= 2 &&
      el['camera-video'].videoWidth > 0
    ) {
      return el['camera-video'];
    }
    return el['stage-canvas'];
  }

  function hasValidOpticalSource() {
    var camEl =
      state.activeTab === 'form' &&
      el['reg-camera-video'] &&
      el['reg-camera-video'].readyState >= 2 &&
      el['reg-camera-video'].videoWidth > 0
        ? el['reg-camera-video']
        : el['camera-video'];
    return Boolean(
      state.sourceMode === 'webcam' &&
      state.mediaStream &&
      camEl &&
      camEl.readyState >= 2 &&
      camEl.videoWidth > 0
    );
  }

  // Exact 1:1 square object-fit:cover ROI mapping aligned with square viewport & thumbnails
  function getRoiRect(sourceElem) {
    if (sourceElem === el['camera-video'] || sourceElem === el['reg-camera-video']) {
      var vw = sourceElem.videoWidth || 640;
      var vh = sourceElem.videoHeight || 480;
      var visSide = Math.min(vw, vh);
      var visX = (vw - visSide) * 0.5;
      var visY = (vh - visSide) * 0.5;
      var roiSide = Math.round(visSide * 0.62);
      var sx = Math.round(visX + (visSide - roiSide) * 0.5);
      var sy = Math.round(visY + (visSide - roiSide) * 0.5);
      return { sx: sx, sy: sy, sw: roiSide, sh: roiSide };
    }

    var sw = (sourceElem && sourceElem.width) || 640;
    var sh = (sourceElem && sourceElem.height) || 480;
    var side = Math.round(Math.min(sw, sh) * 0.62);
    return {
      sx: Math.round((sw - side) * 0.5),
      sy: Math.round((sh - side) * 0.5),
      sw: side,
      sh: side
    };
  }

  // ==========================================================================
  // Event-Driven Scan Loop, 16x16 Motion Gate & 10s Background Auto-Release
  // ==========================================================================
  var scanTimerId = null;
  var videoFrameCallbackId = null;

  function cancelVideoFrameSync() {
    if (
      videoFrameCallbackId !== null &&
      el['camera-video'] &&
      typeof el['camera-video'].cancelVideoFrameCallback === 'function'
    ) {
      try {
        el['camera-video'].cancelVideoFrameCallback(videoFrameCallbackId);
      } catch (_) {}
    }
    videoFrameCallbackId = null;
  }

  function cancelScheduledRecognition() {
    if (scanTimerId !== null) {
      clearTimeout(scanTimerId);
      scanTimerId = null;
    }
    cancelVideoFrameSync();
  }

  function isContinuousSourceActive() {
    if (document.hidden || state.activeTab !== 'scan') return false;
    return state.sourceMode === 'webcam' && Boolean(state.mediaStream);
  }

  var lastHudVisualKey = '';

  function wakeFromEcoSleep() {
    state.staticFrameStreak = 0;
    state.lastActiveMotionMs = Date.now();
    if (state.isEcoSleeping) {
      state.isEcoSleeping = false;
      updateHudCameraStatus();
    }
  }

  function updateHudCameraStatus() {
    var overlay = el['hud-overlay'];
    var dot = el['hud-scan-dot'];
    var label = el['hud-live-label'];
    var liveBadge = el['hud-live-badge'];
    var reticle = el['roi-reticle'];
    var isLiveReady = isContinuousSourceActive() && hasValidOpticalSource();
    var isMatched = Boolean(state.currentMatch);

    // Strict 3-State Indicator Light & 4-Corner Reticle Binding:
    // 1. 'standby'      -> 橘燈 (#f59f1f) + 待機中 + 橘色四角 (相機未就緒 / 背景暫停 / 無匹配靜止 >= 2.5s)
    // 2. 'registered'   -> 綠燈 (#17bf82) + 辨識中 + 綠色四角 (即時掃描判斷為已建檔)
    // 3. 'unregistered' -> 紅燈 (#eb3b52) + 未建檔 + 紅色四角 (即時掃描判斷為未建檔)
    var mode = 'standby';
    if (
      state.autoPausedWebcamInBg ||
      document.hidden ||
      !isLiveReady ||
      !state.hasEvaluatedFrame
    ) {
      mode = 'standby';
    } else if (isMatched) {
      mode = 'registered';
    } else if (state.isEcoSleeping) {
      mode = 'standby';
    } else {
      mode = 'unregistered';
    }

    if (lastHudVisualKey === mode) return;
    lastHudVisualKey = mode;

    var signalHex = '#f59f1f';
    if (mode === 'standby') {
      signalHex = '#f59f1f';
      if (overlay) overlay.className = 'hud-overlay signal-amber';
      if (dot) dot.className = 'status-dot eco';
      if (label) label.textContent = '待機中';
      if (liveBadge) liveBadge.className = 'hud-status-badge state-standby';
      if (reticle) reticle.className = 'roi-reticle state-standby';
    } else if (mode === 'registered') {
      signalHex = '#17bf82';
      if (overlay) overlay.className = 'hud-overlay signal-green';
      if (dot) dot.className = 'status-dot active';
      if (label) label.textContent = '辨識中';
      if (liveBadge) liveBadge.className = 'hud-status-badge state-active';
      if (reticle) reticle.className = 'roi-reticle state-active';
    } else {
      signalHex = '#eb3b52';
      if (overlay) overlay.className = 'hud-overlay signal-red';
      if (dot) dot.className = 'status-dot unregistered';
      if (label) label.textContent = '未建檔';
      if (liveBadge) liveBadge.className = 'hud-status-badge state-unregistered';
      if (reticle) reticle.className = 'roi-reticle state-unregistered';
    }

    // Direct DOM inline color synchronization so the dot and all 4 reticle corners never desync
    if (overlay && overlay.style && typeof overlay.style.setProperty === 'function') {
      overlay.style.setProperty('--hud-signal-color', signalHex);
    }
    if (dot && dot.style) {
      dot.style.backgroundColor = signalHex;
    }
    if (liveBadge && liveBadge.style) {
      liveBadge.style.borderColor = signalHex;
    }
    if (
      (!roiCorners || roiCorners.length === 0) &&
      reticle &&
      typeof reticle.querySelectorAll === 'function'
    ) {
      roiCorners = reticle.querySelectorAll('.roi-corner');
    }
    if (roiCorners && roiCorners.length) {
      for (var c = 0; c < roiCorners.length; c++) {
        if (roiCorners[c] && roiCorners[c].style) {
          roiCorners[c].style.borderColor = signalHex;
        }
      }
    }
  }

  function scheduleRecognition(forceImmediate) {
    if (state.activeTab !== 'scan') {
      cancelScheduledRecognition();
      updateHudCameraStatus();
      return;
    }

    if (forceImmediate) {
      state.forceNextEval = true;
      wakeFromEcoSleep();
      if (!document.hidden) {
        cancelScheduledRecognition();
        scanTimerId = setTimeout(runRecognitionTick, 0);
      }
      return;
    }

    if (!isContinuousSourceActive()) {
      cancelScheduledRecognition();
      updateHudCameraStatus();
      return;
    }

    if (scanTimerId !== null || videoFrameCallbackId !== null) return;

    var nextInterval = state.isEcoSleeping ? 400 : (state.lowBatteryMode ? 100 : 55);
    scanTimerId = setTimeout(function () {
      scanTimerId = null;
      var video = el['camera-video'];
      if (
        state.sourceMode === 'webcam' &&
        state.mediaStream &&
        !state.isEcoSleeping &&
        video &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        typeof video.requestVideoFrameCallback === 'function'
      ) {
        videoFrameCallbackId = video.requestVideoFrameCallback(function () {
          videoFrameCallbackId = null;
          runRecognitionTick();
        });
      } else {
        runRecognitionTick();
      }
    }, nextInterval);
  }

  function runRecognitionTick() {
    scanTimerId = null;
    videoFrameCallbackId = null;

    if (document.hidden || state.activeTab !== 'scan') {
      cancelScheduledRecognition();
      updateHudCameraStatus();
      return;
    }

    var continuous = isContinuousSourceActive();
    if (!state.forceNextEval && !continuous) {
      updateHudCameraStatus();
      return;
    }

    var forceEval = state.forceNextEval;
    state.forceNextEval = false;

    renderStageCanvasFrame();

    if (!hasValidOpticalSource()) {
      state.hasEvaluatedFrame = false;
      state.pendingHysteresis = false;
      state.isActivelyMoving = false;
      state.lastNeuralMatchRes = null;
      state.lastNeuralMatchTime = 0;
      updateHudCameraStatus();
      updateRecognitionUI({
        matched: false,
        exactBarcode: false,
        product: null,
        bestCandidate: null,
        similarity: 0,
        margin: 0,
        topCandidates: []
      });
      // Keep polling while camera stream is warming up (e.g. Android Camera2 readyState < 2 at t=0ms)
      if (continuous) {
        state.forceNextEval = true;
        scheduleRecognition(false);
      }
      return;
    }

    var sourceElem = getActiveVideoSourceElement();
    var roiRect = getRoiRect(sourceElem);

    var t0 = performance.now();
    var sig = VisionEngine.captureFrameSignature(sourceElem, roiRect, false, {
      skipIfStatic:
        state.ecoGateEnabled &&
        !forceEval &&
        continuous &&
        !state.isActivelyMoving &&
        !state.pendingHysteresis,
      staticThreshold: STATIC_MOTION_DELTA,
      skipIfBlankOrBlurry: !forceEval && continuous,
      minTextureEnergy: 3.0
    });
    state.lastMotionDelta = sig.motionDelta;

    if (sig.isStaticSkip) {
      state.isActivelyMoving = false;
      state.staticFrameStreak++;
      if (
        !state.isEcoSleeping &&
        state.staticFrameStreak >= 12 &&
        Date.now() - state.lastActiveMotionMs >= 2500
      ) {
        state.isEcoSleeping = true;
      }
      updateHudCameraStatus();
      scheduleRecognition(false);
      return;
    }

    // Genuine inter-frame camera pan (exclude first-frame reset sentinel 255)
    state.isActivelyMoving = Boolean(continuous && sig.motionDelta >= 10 && sig.motionDelta < 250);

    if (state.ecoGateEnabled && continuous && sig.motionDelta < STATIC_MOTION_DELTA) {
      state.staticFrameStreak++;
      if (
        !state.isEcoSleeping &&
        state.staticFrameStreak >= 12 &&
        Date.now() - state.lastActiveMotionMs >= 2500
      ) {
        state.isEcoSleeping = true;
      }
    } else {
      wakeFromEcoSleep();
    }

    var freshBarcode = '';
    var rawMatchRes = null;

    if (sig.isBlankOrBlurry) {
      state.lastNeuralMatchRes = null;
      state.lastNeuralMatchTime = 0;
      rawMatchRes = {
        matched: false,
        exactBarcode: false,
        product: null,
        bestCandidate: null,
        similarity: 0,
        margin: 0,
        topCandidates: []
      };
    } else {
      // Parallel Non-Blocking Hardware BarcodeDetector Probe (ONLY when at least one product has a barcode)
      var hasAnyBarcodeProduct = false;
      for (var bp = 0; bp < state.products.length; bp++) {
        if (state.products[bp] && state.products[bp].barcode) {
          hasAnyBarcodeProduct = true;
          break;
        }
      }
      if (hasAnyBarcodeProduct && state.sourceMode === 'webcam' && typeof VisionEngine.detectBarcode === 'function') {
        state.barcodeTickCounter = (state.barcodeTickCounter + 1) & 3;
        if (state.barcodeTickCounter === 0) {
          VisionEngine.detectBarcode(sourceElem).then(function (codeObj) {
            if (codeObj && codeObj.rawValue) {
              var isNewBarcode = state.lastDetectedBarcode !== codeObj.rawValue;
              state.lastDetectedBarcode = codeObj.rawValue;
              state.lastBarcodeTime = Date.now();
              if (isNewBarcode) {
                scheduleRecognition(true);
              }
            }
          });
        }
      }

      freshBarcode =
        hasAnyBarcodeProduct && state.lastDetectedBarcode && Date.now() - state.lastBarcodeTime < 1500
          ? state.lastDetectedBarcode
          : '';

      if (
        !freshBarcode &&
        typeof VisionEngine.isNeuralReady === 'function' &&
        VisionEngine.isNeuralReady() &&
        typeof VisionEngine.extractNeuralEmbeddingAsync === 'function' &&
        typeof VisionEngine.matchNeuralProducts === 'function'
      ) {
        var hasAnyNeuralProduct = false;
        var nonNeuralProducts = [];
        for (var np = 0; np < state.products.length; np++) {
          var candP = state.products[np];
          if (!candP) continue;
          if (candP.virtualPresetId && !candP.isCameraRegistered) continue;
          var nCached =
            typeof VisionEngine.ensureProductNeuralCache === 'function'
              ? VisionEngine.ensureProductNeuralCache(candP)
              : null;
          if (nCached && nCached.length > 0) {
            hasAnyNeuralProduct = true;
          } else {
            nonNeuralProducts.push(candP);
          }
        }

        if (hasAnyNeuralProduct) {
          var nowTickMs = Date.now();
          var neuralInterval = state.lowBatteryMode ? NEURAL_LOW_BATTERY_INTERVAL_MS : NEURAL_SCAN_INTERVAL_MS;
          var shouldLaunchNeural =
            !state.neuralInFlight &&
            (forceEval || !state.lastNeuralRunMs || nowTickMs - state.lastNeuralRunMs >= neuralInterval);

          if (shouldLaunchNeural) {
            state.neuralInFlight = true;
            state.lastNeuralRunMs = nowTickMs;
            if (sig.descriptor) {
              if (!neuralCcvdSnapshot || neuralCcvdSnapshot.length !== sig.descriptor.length) {
                neuralCcvdSnapshot = new Float32Array(sig.descriptor.length);
              }
              neuralCcvdSnapshot.set(sig.descriptor);
            } else {
              neuralCcvdSnapshot = null;
            }
            var ccvdSnapCopy = neuralCcvdSnapshot;
            var nonNeuralCopy = nonNeuralProducts;
            var sourceModeSnap = state.sourceMode === 'photo' ? 'photo' : 'webcam';
            var neuralT0 = t0;

            VisionEngine.extractNeuralEmbeddingAsync(sourceElem, roiRect, false)
              .then(function (liveNeuralVec) {
                if (document.hidden || state.activeTab !== 'scan') {
                  return;
                }
                var asyncMatchRes = null;
                if (liveNeuralVec) {
                  var neuralRes = VisionEngine.matchNeuralProducts(
                    liveNeuralVec,
                    state.products,
                    0.58,
                    ccvdSnapCopy
                  );
                  if (neuralRes && neuralRes.matched) {
                    asyncMatchRes = neuralRes;
                  } else if (neuralRes && neuralRes.skippedCount > 0 && nonNeuralCopy.length > 0) {
                    var fallbackRes = VisionEngine.matchProducts(
                      ccvdSnapCopy,
                      nonNeuralCopy,
                      state.threshold,
                      null,
                      {
                        sourceMode: sourceModeSnap,
                        virtualPresetId: null,
                        detectedBarcode: ''
                      }
                    );
                    asyncMatchRes = fallbackRes && fallbackRes.matched ? fallbackRes : neuralRes;
                  } else if (neuralRes) {
                    asyncMatchRes = neuralRes;
                  }
                }
                if (!asyncMatchRes) {
                  asyncMatchRes = VisionEngine.matchProducts(
                    ccvdSnapCopy,
                    state.products,
                    state.threshold,
                    null,
                    {
                      sourceMode: sourceModeSnap,
                      virtualPresetId: null,
                      detectedBarcode: ''
                    }
                  );
                }
                state.lastNeuralMatchRes = asyncMatchRes;
                state.lastNeuralMatchTime = Date.now();
                applyRecognitionResult(asyncMatchRes, '', performance.now() - neuralT0, ccvdSnapCopy);
              })
              .catch(function () {})
              .then(function () {
                state.neuralInFlight = false;
              });

            scheduleRecognition(false);
            return;
          }

          if (state.lastNeuralMatchRes && nowTickMs - (state.lastNeuralMatchTime || 0) < 1200) {
            rawMatchRes = state.lastNeuralMatchRes;
          }
        }
      }

      if (!rawMatchRes) {
        rawMatchRes = VisionEngine.matchProducts(
          sig.descriptor,
          state.products,
          state.threshold,
          sig.queryDescriptors,
          {
            sourceMode: state.sourceMode === 'photo' ? 'photo' : 'webcam',
            virtualPresetId: null,
            detectedBarcode: freshBarcode
          }
        );
      }
    }

    applyRecognitionResult(rawMatchRes, freshBarcode, performance.now() - t0, sig.descriptor);
    scheduleRecognition(false);
  }

  function applyRecognitionResult(rawMatchRes, freshBarcode, elapsedMs, liveDesc) {
    if (!rawMatchRes) return;
    // 3-Frame Temporal Hysteresis on live webcam stream (instant 1-frame lock on barcode or high confidence)
    var matchRes = rawMatchRes;
    var isHighConfidenceInstantLock =
      rawMatchRes.exactBarcode ||
      (rawMatchRes.matched && rawMatchRes.similarity >= 0.88 && rawMatchRes.margin >= 0.06);
    if (state.sourceMode === 'webcam' && !isHighConfidenceInstantLock) {
      var frameId = rawMatchRes.matched && rawMatchRes.product ? rawMatchRes.product.id : null;
      state.matchHistory.push(frameId);
      if (state.matchHistory.length > 3) state.matchHistory.shift();

      if (state.matchHistory.length >= 2) {
        var consensusId;
        var hasConsensus = false;
        for (var i = 0; i < state.matchHistory.length; i++) {
          var candId = state.matchHistory[i];
          var cnt = 0;
          for (var j = 0; j < state.matchHistory.length; j++) {
            if (state.matchHistory[j] === candId) cnt++;
          }
          if (cnt >= 2) {
            consensusId = candId;
            hasConsensus = true;
            break;
          }
        }
        if (hasConsensus && consensusId !== frameId) {
          if (consensusId === null) {
            matchRes = {
              matched: false,
              exactBarcode: false,
              product: null,
              bestCandidate: rawMatchRes.bestCandidate,
              similarity: rawMatchRes.similarity,
              margin: rawMatchRes.margin,
              topCandidates: rawMatchRes.topCandidates
            };
          } else {
            var heldProd = state.products.find(function (p) {
              return p.id === consensusId;
            });
            if (heldProd) {
              matchRes = {
                matched: true,
                exactBarcode: false,
                product: heldProd,
                bestCandidate: heldProd,
                similarity: rawMatchRes.similarity,
                margin: rawMatchRes.margin,
                topCandidates: rawMatchRes.topCandidates
              };
            }
          }
        }
      }

      // Ensure static-skip never freezes matchHistory while transitioning between states
      var allSame = state.matchHistory.length >= 2;
      for (var hIdx = 0; hIdx < state.matchHistory.length; hIdx++) {
        if (state.matchHistory[hIdx] !== frameId) {
          allSame = false;
          break;
        }
      }
      state.pendingHysteresis = !allSame;
    } else {
      var instantId = rawMatchRes.matched && rawMatchRes.product ? rawMatchRes.product.id : null;
      state.matchHistory = [instantId, instantId];
      state.pendingHysteresis = false;
    }

    state.lastInferenceMs = +(typeof elapsedMs === 'number' ? elapsedMs : 0).toFixed(2);
    if (liveDesc) {
      state.liveDescriptor = liveDesc;
    }
    state.currentMatch = matchRes.matched ? matchRes.product : null;
    state.currentSimilarity = matchRes.similarity;
    state.topCandidates = matchRes.topCandidates || [];
    state.hasEvaluatedFrame = true;

    if (matchRes.matched && matchRes.product) {
      if (state.lastVibratedProductId !== matchRes.product.id) {
        state.lastVibratedProductId = matchRes.product.id;
        triggerHaptic(22);
      }
    } else {
      state.lastVibratedProductId = null;
    }

    updateRecognitionUI(matchRes, freshBarcode || '');
  }

  // State-diffed Merchant Recognition UI Updater
  var lastUIState = {
    matched: null,
    renderKey: ''
  };

  function invalidateRecognitionUICache() {
    lastUIState.renderKey = '';
    lastUIState.matched = null;
    lastHudVisualKey = '';
  }

  function updateRecognitionUI(matchRes) {
    var isMatched = Boolean(matchRes && matchRes.matched && matchRes.product);

    lastUIState.matched = isMatched;
    updateHudCameraStatus();

    if (isMatched) {
      var p = matchRes.product;
      var priceNum = Number(p.price) || 0;
      var stockNum = Number.isFinite(Number(p.stock)) ? Number(p.stock) : 0;
      var unitStr = p.unit || '件';
      var expiryStr = p.expiryDate && String(p.expiryDate).trim() ? String(p.expiryDate).trim() : '--';
      var costNum = Number(p.cost) || 0;

      var pKey = [
        p.id, p.name, priceNum, stockNum, unitStr, expiryStr, costNum, (p.thumbnail || '').length
      ].join('|');

      if (lastUIState.renderKey !== pKey) {
        lastUIState.renderKey = pKey;

        if (el['recognized-product-card']) {
          el['recognized-product-card'].classList.remove('hidden');
          if (typeof el['recognized-product-card'].setAttribute === 'function') {
            el['recognized-product-card'].setAttribute('data-product-id', p.id);
          }
        }

        var thumbSrc = sanitizeImageSrc(p.thumbnail, EMPTY_THUMB_DATA_URI);
        if (el['rec-img'] && el['rec-img'].getAttribute('src') !== thumbSrc) {
          el['rec-img'].src = thumbSrc;
        }
        if (el['rec-name']) el['rec-name'].textContent = p.name;
        if (el['rec-price']) el['rec-price'].textContent = 'NT$ ' + priceNum.toLocaleString();
        if (el['rec-stock']) el['rec-stock'].textContent = stockNum + ' ' + unitStr;
        if (el['rec-expiry']) el['rec-expiry'].textContent = expiryStr;
        if (el['rec-cost']) el['rec-cost'].textContent = 'NT$ ' + costNum.toLocaleString();

        resetDeleteButtonUI();
      } else if (el['recognized-product-card']) {
        el['recognized-product-card'].classList.remove('hidden');
      }
    } else {
      lastUIState.renderKey = '__UNREG__';
      if (el['recognized-product-card']) {
        el['recognized-product-card'].classList.add('hidden');
      }
    }
  }

  // ==========================================================================
  // Merchant Product Registration & 10-Slot (2x5) Photo Grid Workflow
  // ==========================================================================
  function createEmptyPhotoSlots() {
    var arr = [];
    for (var i = 0; i < REG_PHOTO_SLOT_COUNT; i++) arr.push(null);
    return arr;
  }

  function rebuildRegAggregatesFromSlots() {
    var firstThumb = '';
    var mergedDesc = [];
    var mergedNeural = [];
    var filledDescSlots = 0;
    for (var c = 0; c < REG_PHOTO_SLOT_COUNT; c++) {
      var cSlot = state.regPhotoSlots[c];
      if (cSlot && Array.isArray(cSlot.descriptors) && cSlot.descriptors.length > 0) {
        filledDescSlots++;
      }
    }
    var perSlotQuota =
      filledDescSlots > 0 ? Math.max(4, Math.min(12, Math.floor(40 / filledDescSlots))) : 40;
    for (var i = 0; i < REG_PHOTO_SLOT_COUNT; i++) {
      var slot = state.regPhotoSlots[i];
      if (slot && slot.thumbnail) {
        if (!firstThumb) firstThumb = slot.thumbnail;
        if (Array.isArray(slot.descriptors) && slot.descriptors.length > 0) {
          var slotQuota = VisionEngine.deduplicateDescriptors(slot.descriptors, perSlotQuota);
          mergedDesc = mergedDesc.concat(slotQuota);
        }
        if (slot.neuralDescriptor) {
          mergedNeural.push(slot.neuralDescriptor);
        }
      }
    }
    state.regThumbnail = firstThumb;
    state.regDescriptors =
      mergedDesc.length > 0 ? VisionEngine.deduplicateDescriptors(mergedDesc, 40) : [];
    state.regNeuralDescriptors = mergedNeural;
  }

  function renderRegPhotoGrid() {
    for (var i = 0; i < REG_PHOTO_SLOT_COUNT; i++) {
      var slotEl = el['reg-slot-' + i];
      if (!slotEl) continue;
      var slotData = state.regPhotoSlots[i];
      var hasPhoto = Boolean(slotData && slotData.thumbnail);
      slotEl.classList.toggle('focused', state.regSelectedSlot === i);
      slotEl.classList.toggle('has-photo', hasPhoto);
      if (hasPhoto) {
        slotEl.innerHTML =
          '<img src="' +
          escapeHtml(sanitizeImageSrc(slotData.thumbnail, EMPTY_THUMB_DATA_URI)) +
          '" alt="商品縮圖 ' +
          (i + 1) +
          '" />';
      } else {
        slotEl.innerHTML = '<span class="reg-slot-num">' + (i + 1) + '</span>';
      }
    }
  }

  function captureFullSquarePhoto(sourceElem, roiRect) {
    try {
      if (!sourceElem || !roiRect || !roiRect.sw || !roiRect.sh) return null;
      var side = Math.max(256, Math.min(480, Math.round(Math.min(roiRect.sw, roiRect.sh))));
      var c = document.createElement('canvas');
      c.width = side;
      c.height = side;
      var ctx = c.getContext('2d', { alpha: false });
      if (!ctx) return null;
      ctx.drawImage(sourceElem, roiRect.sx, roiRect.sy, roiRect.sw, roiRect.sh, 0, 0, side, side);
      return c.toDataURL('image/jpeg', 0.80);
    } catch (_) {
      return null;
    }
  }

  function findFirstEmptyPhotoSlot() {
    for (var i = 0; i < REG_PHOTO_SLOT_COUNT; i++) {
      if (!state.regPhotoSlots[i] || !state.regPhotoSlots[i].thumbnail) {
        return i;
      }
    }
    return -1;
  }

  function findNextEmptyPhotoSlot(afterIdx) {
    var start = typeof afterIdx === 'number' && afterIdx >= 0 ? afterIdx + 1 : 0;
    for (var i = start; i < REG_PHOTO_SLOT_COUNT; i++) {
      if (!state.regPhotoSlots[i] || !state.regPhotoSlots[i].thumbnail) {
        return i;
      }
    }
    for (var j = 0; j < start && j < REG_PHOTO_SLOT_COUNT; j++) {
      if (!state.regPhotoSlots[j] || !state.regPhotoSlots[j].thumbnail) {
        return j;
      }
    }
    return -1;
  }

  function captureForRegistration(appendAngle, isManual, targetSlotIndex) {
    renderStageCanvasFrame();
    if (!hasValidOpticalSource()) {
      return false;
    }

    var slotIdx =
      typeof targetSlotIndex === 'number' && targetSlotIndex >= 0 && targetSlotIndex < REG_PHOTO_SLOT_COUNT
        ? targetSlotIndex
        : state.regSelectedSlot;
    if (slotIdx < 0 || slotIdx >= REG_PHOTO_SLOT_COUNT) {
      slotIdx = findFirstEmptyPhotoSlot();
      if (slotIdx < 0) slotIdx = 0;
    }

    var wasEmpty = !state.regPhotoSlots[slotIdx] || !state.regPhotoSlots[slotIdx].thumbnail;

    var sourceElem = getActiveVideoSourceElement();
    var roiRect = getRoiRect(sourceElem);
    var sig = VisionEngine.captureFrameSignature(sourceElem, roiRect, true);
    var fullImage = captureFullSquarePhoto(sourceElem, roiRect) || sig.thumbnail || EMPTY_THUMB_DATA_URI;
    if (isManual) {
      state.regManualCaptured = true;
    }

    var extracted = sig.augmentedDescriptors || [sig.descriptor];
    var slotObj = {
      thumbnail: sig.thumbnail || EMPTY_THUMB_DATA_URI,
      fullImage: fullImage,
      descriptors: VisionEngine.deduplicateDescriptors(extracted, 12),
      neuralDescriptor: null
    };
    state.regPhotoSlots[slotIdx] = slotObj;
    if (typeof VisionEngine.isNeuralReady === 'function' && VisionEngine.isNeuralReady()) {
      if (typeof VisionEngine.extractNeuralEmbeddingAsync === 'function') {
        slotObj._neuralPromise = VisionEngine.extractNeuralEmbeddingAsync(sourceElem, roiRect, true)
          .then(function (nDesc) {
            if (nDesc && state.regPhotoSlots[slotIdx] === slotObj) {
              slotObj.neuralDescriptor = nDesc;
              rebuildRegAggregatesFromSlots();
            }
          })
          .catch(function () {});
      } else if (typeof VisionEngine.extractNeuralEmbedding === 'function') {
        slotObj.neuralDescriptor = VisionEngine.extractNeuralEmbedding(sourceElem, roiRect, true);
      }
    }
    if (wasEmpty) {
      state.regSelectedSlot = findNextEmptyPhotoSlot(slotIdx);
    }
    rebuildRegAggregatesFromSlots();
    renderRegPhotoGrid();

    // Pre-fill detected barcode if barcode input is currently blank
    if (
      el['reg-barcode'] &&
      !el['reg-barcode'].value.trim() &&
      state.lastDetectedBarcode &&
      Date.now() - state.lastBarcodeTime < 8000
    ) {
      el['reg-barcode'].value = state.lastDetectedBarcode;
    }

    playTone(1040, 45, 'triangle');
    return true;
  }

  var EXPIRY_DATE_FULL_RE = /^\d{4} \/ \d{2} \/ \d{2}$/;
  var EXPIRY_MIN_YEAR = 2000;
  var EXPIRY_MAX_YEAR = 2100;

  function getDaysInMonth(year, month) {
    if (month === 2) {
      var isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      return isLeap ? 29 : 28;
    }
    if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
    return 31;
  }

  function validateExpiryDate(raw) {
    var txt = String(raw == null ? '' : raw).trim();
    if (!txt) return { ok: true, empty: true, error: '' };
    if (!EXPIRY_DATE_FULL_RE.test(txt)) {
      return { ok: false, empty: false, reason: 'format', error: '效期格式須為 XXXX / XX / XX' };
    }
    var parts = txt.split(' / ');
    var year = Number(parts[0]);
    var month = Number(parts[1]);
    var day = Number(parts[2]);
    if (year < EXPIRY_MIN_YEAR || year > EXPIRY_MAX_YEAR) {
      return {
        ok: false,
        empty: false,
        reason: 'year',
        error: '效期年份不合理（須介於 ' + EXPIRY_MIN_YEAR + '–' + EXPIRY_MAX_YEAR + ' 年）'
      };
    }
    if (month < 1 || month > 12) {
      return { ok: false, empty: false, reason: 'month', error: '效期月份不正確（須為 01–12 月）' };
    }
    var maxDay = getDaysInMonth(year, month);
    if (day < 1 || day > maxDay) {
      return {
        ok: false,
        empty: false,
        reason: 'day',
        error: year + ' 年 ' + month + ' 月僅有 ' + maxDay + ' 天，效期日期不正確'
      };
    }
    return { ok: true, empty: false, year: year, month: month, day: day, error: '' };
  }

  function parseExpiryParts(raw) {
    var txt = String(raw == null ? '' : raw).trim();
    if (!txt) return { y: '', m: '', d: '' };
    var m3 = /^(\d{0,4})\s*[-/.]\s*(\d{0,2})\s*[-/.]\s*(\d{0,2})$/.exec(txt);
    if (m3) {
      return { y: m3[1], m: m3[2], d: m3[3] };
    }
    var m2 = /^(\d{0,4})\s*[-/.]\s*(\d{0,2})$/.exec(txt);
    if (m2) {
      return { y: m2[1], m: m2[2], d: '' };
    }
    var d = txt.replace(/[^0-9]/g, '').slice(0, 8);
    return {
      y: d.slice(0, 4),
      m: d.slice(4, 6),
      d: d.slice(6, 8)
    };
  }

  function composeExpiryFromParts(y, m, d) {
    var ys = String(y == null ? '' : y).replace(/[^0-9]/g, '').slice(0, 4);
    var ms = String(m == null ? '' : m).replace(/[^0-9]/g, '').slice(0, 2);
    var ds = String(d == null ? '' : d).replace(/[^0-9]/g, '').slice(0, 2);
    if (!ys && !ms && !ds) return '';
    return ys + ' / ' + ms + ' / ' + ds;
  }

  function isPartialExpiryInvalid(raw) {
    var p = parseExpiryParts(raw);
    if (!p.y && !p.m && !p.d) return false;
    var year = null;
    if (p.y.length === 1) {
      if (p.y !== '2') return true;
    } else if (p.y.length === 2) {
      var y2 = Number(p.y);
      if (y2 < 20 || y2 > 21) return true;
    } else if (p.y.length === 3) {
      var y3 = Number(p.y);
      if (y3 < 200 || y3 > 210) return true;
    } else if (p.y.length === 4) {
      year = Number(p.y);
      if (year < EXPIRY_MIN_YEAR || year > EXPIRY_MAX_YEAR) return true;
    }

    var month = null;
    if (p.m.length === 1) {
      if (Number(p.m) > 1) return true;
    } else if (p.m.length === 2) {
      month = Number(p.m);
      if (month < 1 || month > 12) return true;
    }

    if (p.d.length > 0) {
      var maxDay = 31;
      if (month !== null) {
        maxDay = year !== null ? getDaysInMonth(year, month) : (month === 2 ? 29 : getDaysInMonth(2024, month));
      }
      if (p.d.length === 1) {
        if (Number(p.d) > Math.floor(maxDay / 10)) return true;
      } else if (p.d.length === 2) {
        var day = Number(p.d);
        if (day < 1 || day > maxDay) return true;
      }
    }
    return false;
  }

  function formatExpiryDateInput(raw) {
    var d = String(raw == null ? '' : raw).replace(/[^0-9]/g, '').slice(0, 8);
    if (d.length <= 4) return d;
    if (d.length <= 6) return d.slice(0, 4) + ' / ' + d.slice(4);
    return d.slice(0, 4) + ' / ' + d.slice(4, 6) + ' / ' + d.slice(6, 8);
  }

  function formatStoredExpiryDate(raw) {
    var p = parseExpiryParts(raw);
    if (!p.y && !p.m && !p.d) return '';
    if (p.y.length === 4 && p.m.length >= 1 && p.d.length >= 1) {
      return (
        p.y +
        ' / ' +
        (p.m.length === 1 ? '0' + p.m : p.m) +
        ' / ' +
        (p.d.length === 1 ? '0' + p.d : p.d)
      );
    }
    return composeExpiryFromParts(p.y, p.m, p.d);
  }

  function getRegExpiryControl() {
    var hiddenEl = el['reg-expiry'];
    var groupEl = el['reg-expiry-group'] || (hiddenEl ? hiddenEl.parentNode : null);
    return {
      groupEl: groupEl,
      segmentsEl: el['reg-expiry-segments'],
      yearEl: el['reg-expiry-year'],
      monthEl: el['reg-expiry-month'],
      dayEl: el['reg-expiry-day'],
      hiddenEl: hiddenEl
    };
  }

  function setExpiryControlValue(ctrl, raw) {
    var formatted = formatStoredExpiryDate(raw || '');
    if (!ctrl) return formatted;
    var p = parseExpiryParts(formatted);
    if (ctrl.yearEl) ctrl.yearEl.value = p.y;
    if (ctrl.monthEl) ctrl.monthEl.value = p.m;
    if (ctrl.dayEl) ctrl.dayEl.value = p.d;
    if (ctrl.hiddenEl) {
      ctrl.hiddenEl.value = formatted;
      ctrl.hiddenEl._lastSyncedExpiry = formatted;
    }
    return formatted;
  }

  function readExpiryControlValue(ctrl) {
    if (!ctrl || !ctrl.hiddenEl) return '';
    if (!ctrl.yearEl || !ctrl.monthEl || !ctrl.dayEl) {
      return formatStoredExpiryDate(ctrl.hiddenEl.value || '');
    }
    var hiddenVal = String(ctrl.hiddenEl.value || '');
    if (hiddenVal !== String(ctrl.hiddenEl._lastSyncedExpiry || '')) {
      setExpiryControlValue(ctrl, hiddenVal);
      return String(ctrl.hiddenEl.value || '');
    }
    var val = composeExpiryFromParts(ctrl.yearEl.value, ctrl.monthEl.value, ctrl.dayEl.value);
    ctrl.hiddenEl.value = val;
    ctrl.hiddenEl._lastSyncedExpiry = val;
    return val;
  }

  function focusInvalidExpirySegment(ctrl, validation) {
    if (!ctrl) return;
    var p = parseExpiryParts(readExpiryControlValue(ctrl));
    var reason = validation && validation.reason;
    var target = null;
    if (reason === 'year' || p.y.length < 4) {
      target = ctrl.yearEl;
    } else if (reason === 'month' || p.m.length < 2) {
      target = ctrl.monthEl;
    } else if (reason === 'day' || p.d.length < 2) {
      target = ctrl.dayEl;
    } else {
      target = ctrl.yearEl;
    }
    if (target && typeof target.focus === 'function') {
      try {
        target.focus();
      } catch (_) {}
    }
  }

  function bindExpiryDateInput(ctrl) {
    if (!ctrl || !ctrl.yearEl || !ctrl.monthEl || !ctrl.dayEl) return;
    var segs = [ctrl.yearEl, ctrl.monthEl, ctrl.dayEl];
    var maxLens = [4, 2, 2];
    var prevLens = [
      String(ctrl.yearEl.value || '').length,
      String(ctrl.monthEl.value || '').length,
      String(ctrl.dayEl.value || '').length
    ];

    function focusAt(segIdx, pos) {
      var target = segs[segIdx];
      if (!target) return;
      if (typeof target.focus === 'function') {
        try {
          target.focus();
        } catch (_) {}
      }
      if (typeof pos === 'number' && typeof target.setSelectionRange === 'function') {
        var clamped = Math.max(0, Math.min(String(target.value || '').length, pos));
        try {
          target.setSelectionRange(clamped, clamped);
        } catch (_) {}
      }
    }

    function syncFromSegments() {
      var val = composeExpiryFromParts(segs[0].value, segs[1].value, segs[2].value);
      if (ctrl.hiddenEl) {
        ctrl.hiddenEl.value = val;
        ctrl.hiddenEl._lastSyncedExpiry = val;
      }
      if (ctrl.groupEl && ctrl.groupEl.classList) {
        ctrl.groupEl.classList.toggle('field-invalid', isPartialExpiryInvalid(val));
      }
      return val;
    }

    var clickTarget = ctrl.segmentsEl || ctrl.groupEl;
    if (clickTarget && typeof clickTarget.addEventListener === 'function') {
      clickTarget.addEventListener('mousedown', function (e) {
        if (!e) return;
        if (e.target === segs[0] || e.target === segs[1] || e.target === segs[2]) return;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        var firstEmptyIdx = segs[0].value.length < 4 ? 0 : (segs[1].value.length < 2 ? 1 : 2);
        focusAt(firstEmptyIdx, segs[firstEmptyIdx].value.length);
      });
      clickTarget.addEventListener('click', function (e) {
        if (!e) return;
        if (e.target === segs[0] || e.target === segs[1] || e.target === segs[2]) return;
        var firstEmptyIdx = segs[0].value.length < 4 ? 0 : (segs[1].value.length < 2 ? 1 : 2);
        focusAt(firstEmptyIdx, segs[firstEmptyIdx].value.length);
      });
    }

    for (var sIdx = 0; sIdx < segs.length; sIdx++) {
      (function (seg, idx) {
        var composing = false;
        seg.addEventListener('keydown', function (e) {
          if (!e || composing || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
          var val = String(seg.value || '');
          var sStart = typeof seg.selectionStart === 'number' ? seg.selectionStart : null;
          var sEnd = typeof seg.selectionEnd === 'number' ? seg.selectionEnd : null;

          var isBackspace = e.key === 'Backspace' || e.keyCode === 8 || e.which === 8;
          if (isBackspace && idx > 0 && sStart === sEnd && (val === '' || sStart === 0)) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            var targetIdx = idx - 1;
            if (val === '') {
              while (targetIdx > 0 && String(segs[targetIdx].value || '') === '') {
                targetIdx--;
              }
            }
            var targetSeg = segs[targetIdx];
            var targetVal = String(targetSeg.value || '');
            if (targetVal.length > 0) {
              targetSeg.value = targetVal.slice(0, -1);
              prevLens[targetIdx] = targetSeg.value.length;
            }
            focusAt(targetIdx, String(targetSeg.value || '').length);
            syncFromSegments();
            return;
          }

          if (e.key === 'Delete' && idx < 2 && sStart !== null && sStart === sEnd && sStart === val.length) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            focusAt(idx + 1, 0);
            return;
          }

          if (e.key === 'ArrowLeft' && idx > 0 && sStart === 0 && sEnd === 0) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            focusAt(idx - 1, String(segs[idx - 1].value || '').length);
            return;
          }

          if (e.key === 'ArrowRight' && idx < 2 && sStart !== null && sStart === sEnd && sStart === val.length) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            focusAt(idx + 1, 0);
            return;
          }

          if (e.key && e.key.length === 1) {
            if (/[^0-9]/.test(e.key)) {
              if (typeof e.preventDefault === 'function') e.preventDefault();
              return;
            }
            var hasSelection = sStart !== null && sEnd !== null && sEnd > sStart;
            if (val.length >= maxLens[idx] && !hasSelection) {
              if (typeof e.preventDefault === 'function') e.preventDefault();
              if (
                (sStart === null || sStart === maxLens[idx]) &&
                idx < 2 &&
                String(segs[idx + 1].value || '').length < maxLens[idx + 1]
              ) {
                var nextSeg = segs[idx + 1];
                nextSeg.value = (String(nextSeg.value || '') + e.key).slice(0, maxLens[idx + 1]);
                prevLens[idx + 1] = nextSeg.value.length;
                if (nextSeg.value.length === maxLens[idx + 1] && idx + 1 < 2 && String(segs[idx + 2].value || '') === '') {
                  focusAt(idx + 2, 0);
                } else {
                  focusAt(idx + 1, nextSeg.value.length);
                }
                syncFromSegments();
              }
            }
          }
        });

        seg.addEventListener('beforeinput', function (e) {
          if (!e || composing || e.isComposing) return;
          if (e.inputType === 'insertText' && typeof e.data === 'string' && /[^0-9]/.test(e.data)) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
          }
        });

        seg.addEventListener('paste', function (e) {
          var clipText =
            e && e.clipboardData && typeof e.clipboardData.getData === 'function'
              ? e.clipboardData.getData('text')
              : '';
          if (!clipText) return;
          var hasDelimiter = /[-/.]/.test(clipText);
          var digits = String(clipText).replace(/[^0-9]/g, '');
          if (hasDelimiter || digits.length > maxLens[idx]) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            var targetStr = hasDelimiter ? formatStoredExpiryDate(clipText) : formatExpiryDateInput(digits);
            var parsed = parseExpiryParts(targetStr);
            segs[0].value = parsed.y;
            segs[1].value = parsed.m;
            segs[2].value = parsed.d;
            for (var pi = 0; pi < 3; pi++) prevLens[pi] = segs[pi].value.length;
            syncFromSegments();
            var lastIdx = parsed.d ? 2 : (parsed.m ? 1 : 0);
            focusAt(lastIdx, segs[lastIdx].value.length);
          }
        });

        seg.addEventListener('compositionstart', function () {
          composing = true;
        });

        seg.addEventListener('compositionend', function () {
          composing = false;
          var rawVal = String(seg.value || '');
          var cleaned = rawVal.replace(/[^0-9]/g, '');
          if (cleaned.length > maxLens[idx]) {
            var cursorSeg = idx;
            var rem = cleaned;
            for (var k = idx; k < 3; k++) {
              var take = rem.slice(0, maxLens[k]);
              segs[k].value = take;
              prevLens[k] = take.length;
              rem = rem.slice(maxLens[k]);
              cursorSeg = k;
              if (!rem) break;
            }
            focusAt(cursorSeg, segs[cursorSeg].value.length);
          } else {
            seg.value = cleaned;
            prevLens[idx] = cleaned.length;
          }
          syncFromSegments();
        });

        seg.addEventListener('input', function () {
          if (composing) return;
          var rawVal = String(seg.value || '');
          var cleaned = rawVal.replace(/[^0-9]/g, '');
          if (cleaned.length > maxLens[idx]) {
            var cursorSeg = idx;
            var rem = cleaned;
            for (var k = idx; k < 3; k++) {
              var take = rem.slice(0, maxLens[k]);
              segs[k].value = take;
              prevLens[k] = take.length;
              rem = rem.slice(maxLens[k]);
              cursorSeg = k;
              if (!rem) break;
            }
            if (rem === '' && cursorSeg < 2 && prevLens[cursorSeg] === maxLens[cursorSeg]) {
              focusAt(cursorSeg + 1, 0);
            } else {
              focusAt(cursorSeg, segs[cursorSeg].value.length);
            }
            syncFromSegments();
            return;
          }
          if (cleaned !== rawVal) {
            seg.value = cleaned;
          }
          var prevLen = prevLens[idx];
          prevLens[idx] = cleaned.length;
          var sEnd = typeof seg.selectionEnd === 'number' ? seg.selectionEnd : null;
          if (
            cleaned.length === maxLens[idx] &&
            prevLen < maxLens[idx] &&
            idx < 2 &&
            (sEnd === null || sEnd === cleaned.length)
          ) {
            focusAt(idx + 1, 0);
          }
          syncFromSegments();
        });

        seg.addEventListener('blur', function (e) {
          composing = false;
          var cleaned = String(seg.value || '').replace(/[^0-9]/g, '').slice(0, maxLens[idx]);
          if (cleaned !== String(seg.value || '')) {
            seg.value = cleaned;
          }
          prevLens[idx] = cleaned.length;
          var val = composeExpiryFromParts(segs[0].value, segs[1].value, segs[2].value);
          if (ctrl.hiddenEl) {
            ctrl.hiddenEl.value = val;
            ctrl.hiddenEl._lastSyncedExpiry = val;
          }
          var related = e && e.relatedTarget ? e.relatedTarget : null;
          if (related && segs.indexOf(related) !== -1) {
            return;
          }
          if (ctrl.groupEl && ctrl.groupEl.classList) {
            if (val !== '') {
              ctrl.groupEl.classList.toggle('field-invalid', !validateExpiryDate(val).ok);
            } else {
              ctrl.groupEl.classList.remove('field-invalid');
            }
          }
        });
      })(segs[sIdx], sIdx);
    }
  }

  var isSubmittingRegistration = false;

  async function handleRegistrationSubmit(e) {
    if (e && typeof e.preventDefault === 'function') {
      e.preventDefault();
    }
    if (isSubmittingRegistration) return;
    isSubmittingRegistration = true;
    try {

    var numericRegIds = ['reg-price', 'reg-stock', 'reg-cost'];
    for (var nIdx = 0; nIdx < numericRegIds.length; nIdx++) {
      var numInp = el[numericRegIds[nIdx]];
      if (numInp) {
        numInp.value = String(numInp.value || '').replace(/[^0-9]/g, '');
      }
    }
    var regExpiryCtrl = getRegExpiryControl();
    var regExpiryRaw = readExpiryControlValue(regExpiryCtrl);

    var expiryValidation = regExpiryCtrl.hiddenEl
      ? validateExpiryDate(regExpiryRaw)
      : { ok: true, empty: true, error: '' };
    var requiredIds = ['reg-name', 'reg-price', 'reg-stock', 'reg-expiry', 'reg-cost', 'reg-category'];
    var firstInvalidEl = null;
    for (var rIdx = 0; rIdx < requiredIds.length; rIdx++) {
      var reqInput = el[requiredIds[rIdx]];
      if (!reqInput) continue;
      var groupEl = requiredIds[rIdx] === 'reg-expiry' ? regExpiryCtrl.groupEl : reqInput.parentNode;
      var valStr = requiredIds[rIdx] === 'reg-expiry' ? regExpiryRaw : String(reqInput.value || '').trim();
      var isFieldInvalid =
        requiredIds[rIdx] === 'reg-expiry' ? expiryValidation.empty || !expiryValidation.ok : !valStr;
      if (groupEl && groupEl.classList) {
        groupEl.classList.toggle('field-invalid', isFieldInvalid);
      }
      if (isFieldInvalid && !firstInvalidEl) {
        firstInvalidEl = reqInput;
      }
    }
    if (firstInvalidEl) {
      triggerHaptic(45);
      if (firstInvalidEl === el['reg-expiry']) {
        if (!expiryValidation.empty && !expiryValidation.ok) {
          showToast('⚠️ ' + expiryValidation.error, 'warn');
        }
        focusInvalidExpirySegment(regExpiryCtrl, expiryValidation);
      } else if (typeof firstInvalidEl.focus === 'function') {
        try {
          firstInvalidEl.focus();
        } catch (_) {}
      }
      return;
    }

    // Ensure visual signature is captured if an optical source is active and no samples exist yet
    if (state.regDescriptors.length === 0 && hasValidOpticalSource()) {
      captureForRegistration(false, true, state.regSelectedSlot);
    }

    var pendingNeural = [];
    for (var pni = 0; pni < state.regPhotoSlots.length; pni++) {
      var pSlot = state.regPhotoSlots[pni];
      if (pSlot && pSlot._neuralPromise && typeof pSlot._neuralPromise.then === 'function') {
        pendingNeural.push(pSlot._neuralPromise);
      }
    }
    if (pendingNeural.length > 0) {
      await Promise.all(pendingNeural);
      rebuildRegAggregatesFromSlots();
    }

    var editingId = el['reg-id'] ? el['reg-id'].value.trim() : '';
    var rawName = el['reg-name'] ? el['reg-name'].value.trim() : '';
    var prodName = rawName || ('店家商品 #' + (state.products.length + 1));

    var rawPrice = el['reg-price'] ? String(el['reg-price'].value || '').replace(/[^0-9]/g, '') : '';
    var prodPrice = rawPrice !== '' ? Math.max(0, Math.floor(Number(rawPrice) || 0)) : 0;

    var rawStock = el['reg-stock'] ? String(el['reg-stock'].value || '').replace(/[^0-9]/g, '') : '';
    var prodStock = rawStock !== '' ? Math.max(0, Math.floor(Number(rawStock) || 0)) : 10;

    var prodExpiry = regExpiryCtrl.hiddenEl ? formatStoredExpiryDate(regExpiryRaw) : '';
    var rawCost = el['reg-cost'] ? String(el['reg-cost'].value || '').replace(/[^0-9]/g, '') : '';
    var prodCost = rawCost !== '' ? Math.max(0, Math.floor(Number(rawCost) || 0)) : 0;

    var now = Date.now();
    var rawSku = el['reg-sku'] ? el['reg-sku'].value.trim() : '';
    var prodSku = rawSku || ('SKU-' + String(state.products.length + 101).padStart(4, '0'));
    var prodBarcode = el['reg-barcode'] ? el['reg-barcode'].value.trim() : '';
    var prodCategory = (el['reg-category'] && el['reg-category'].value.trim()) || '一般商品';
    var prodUnit = (el['reg-unit'] && el['reg-unit'].value.trim()) || '件';
    var prodLocation = (el['reg-location'] && el['reg-location'].value.trim()) || 'A-01';
    var prodSpec = el['reg-spec'] ? el['reg-spec'].value.trim() : '';

    var descriptors = VisionEngine.deduplicateDescriptors(state.regDescriptors || [], 40);
    if (descriptors.length === 0 && !prodBarcode) {
      showToast('⚠️ 請先拍照擷取商品畫面或輸入條碼再儲存建檔', 'warn');
      return;
    }

    var persistedPhotoSlots = state.regPhotoSlots.map(function (s) {
      return s && s.thumbnail ? s.thumbnail : null;
    });
    var persistedPhotoFullSlots = state.regPhotoSlots.map(function (s) {
      return s && (s.fullImage || s.thumbnail) ? (s.fullImage || s.thumbnail) : null;
    });
    if (editingId && typeof IDBStore.getProductMedia === 'function') {
      var needsMediaFallback = false;
      for (var si = 0; si < state.regPhotoSlots.length; si++) {
        var slotObj = state.regPhotoSlots[si];
        if (slotObj && slotObj.thumbnail && (!slotObj.fullImage || slotObj.fullImage === slotObj.thumbnail)) {
          needsMediaFallback = true;
          break;
        }
      }
      if (needsMediaFallback) {
        var prevMedia = await IDBStore.getProductMedia(editingId);
        if (prevMedia && Array.isArray(prevMedia.photoFullSlots)) {
          var existingProdForEdit = state.products.find(function (p) {
            return p.id === editingId;
          });
          for (var mi = 0; mi < persistedPhotoFullSlots.length; mi++) {
            var curSlot = state.regPhotoSlots[mi];
            if (
              curSlot &&
              curSlot.thumbnail &&
              (!curSlot.fullImage || curSlot.fullImage === curSlot.thumbnail) &&
              prevMedia.photoFullSlots[mi] &&
              (!existingProdForEdit ||
                !Array.isArray(existingProdForEdit.photoSlots) ||
                existingProdForEdit.photoSlots[mi] === curSlot.thumbnail)
            ) {
              persistedPhotoFullSlots[mi] = prevMedia.photoFullSlots[mi];
            }
          }
        }
      }
    }
    var persistedPhotoDescriptorSlots = state.regPhotoSlots.map(function (s) {
      return s && Array.isArray(s.descriptors) && s.descriptors.length > 0
        ? VisionEngine.deduplicateDescriptors(s.descriptors, 12)
        : null;
    });
    var persistedPhotoNeuralSlots = state.regPhotoSlots.map(function (s) {
      return s && s.neuralDescriptor ? s.neuralDescriptor : null;
    });
    var currentDescVer = VisionEngine.CCVD_DESCRIPTOR_VERSION || 5;

    var payload = {
      name: prodName,
      price: prodPrice,
      cost: prodCost,
      stock: prodStock,
      expiryDate: prodExpiry,
      sku: prodSku,
      barcode: prodBarcode,
      category: prodCategory,
      unit: prodUnit,
      location: prodLocation,
      spec: prodSpec,
      thumbnail: state.regThumbnail || EMPTY_THUMB_DATA_URI,
      photoSlots: persistedPhotoSlots,
      photoFullSlots: persistedPhotoFullSlots,
      photoDescriptorSlots: persistedPhotoDescriptorSlots,
      photoNeuralSlots: persistedPhotoNeuralSlots,
      descriptors: descriptors,
      neuralDescriptors: Array.isArray(state.regNeuralDescriptors) ? state.regNeuralDescriptors.slice() : [],
      descriptorVersion: currentDescVer,
      isCameraRegistered: true,
      virtualPresetId: null
    };

    var savedProduct = null;
    var existingIdx = editingId
      ? state.products.findIndex(function (p) {
          return p.id === editingId;
        })
      : -1;

    if (existingIdx >= 0) {
      var existing = state.products[existingIdx];
      savedProduct = {
        id: existing.id,
        name: payload.name,
        price: payload.price,
        cost: payload.cost,
        stock: payload.stock,
        expiryDate: payload.expiryDate,
        sku: payload.sku,
        barcode: payload.barcode,
        category: payload.category,
        unit: payload.unit,
        location: payload.location,
        spec: payload.spec,
        thumbnail: payload.thumbnail || existing.thumbnail,
        photoSlots: payload.photoSlots,
        photoFullSlots: payload.photoFullSlots,
        photoDescriptorSlots: payload.photoDescriptorSlots,
        photoNeuralSlots: payload.photoNeuralSlots,
        descriptors: payload.descriptors.length > 0 ? payload.descriptors : (existing.descriptors || []),
        neuralDescriptors: payload.neuralDescriptors,
        descriptorVersion: currentDescVer,
        isCameraRegistered: true,
        virtualPresetId: null,
        createdAt: existing.createdAt || now,
        updatedAt: now
      };
      state.products[existingIdx] = savedProduct;
    } else {
      savedProduct = {
        id: 'prd-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 6),
        name: payload.name,
        price: payload.price,
        cost: payload.cost,
        stock: payload.stock,
        expiryDate: payload.expiryDate,
        sku: payload.sku,
        barcode: payload.barcode,
        category: payload.category,
        unit: payload.unit,
        location: payload.location,
        spec: payload.spec,
        thumbnail: payload.thumbnail,
        photoSlots: payload.photoSlots,
        photoFullSlots: payload.photoFullSlots,
        photoDescriptorSlots: payload.photoDescriptorSlots,
        photoNeuralSlots: payload.photoNeuralSlots,
        descriptors: payload.descriptors,
        neuralDescriptors: payload.neuralDescriptors,
        descriptorVersion: currentDescVer,
        isCameraRegistered: true,
        virtualPresetId: null,
        createdAt: now,
        updatedAt: now
      };
      state.products.unshift(savedProduct);
    }

    VisionEngine.ensureProductCache(savedProduct);
    if (typeof VisionEngine.ensureProductNeuralCache === 'function') {
      VisionEngine.ensureProductNeuralCache(savedProduct);
    }
    notifyPeers(savedProduct);

    // Async persist to server (or Offline Outbox if offline / standalone APK)
    if (isServerSyncEnabled()) {
      try {
        var res = await fetch(buildApiUrl('/api/products'), {
          method: 'POST',
          headers: buildApiHeaders({ 'Content-Type': 'application/json' }, false),
          body: JSON.stringify(savedProduct)
        });
        if (res.ok) {
          var data = await res.json();
          if (data && data.product) {
            if (!Array.isArray(data.product.photoSlots)) {
              data.product.photoSlots = savedProduct.photoSlots;
            }
            if (!Array.isArray(data.product.photoFullSlots)) {
              data.product.photoFullSlots = savedProduct.photoFullSlots;
            }
            if (!Array.isArray(data.product.photoDescriptorSlots)) {
              data.product.photoDescriptorSlots = savedProduct.photoDescriptorSlots;
            }
            if (!Array.isArray(data.product.photoNeuralSlots)) {
              data.product.photoNeuralSlots = savedProduct.photoNeuralSlots;
            }
            if (!Array.isArray(data.product.neuralDescriptors)) {
              data.product.neuralDescriptors = savedProduct.neuralDescriptors;
            }
            VisionEngine.ensureProductCache(data.product);
            if (typeof VisionEngine.ensureProductNeuralCache === 'function') {
              VisionEngine.ensureProductNeuralCache(data.product);
            }
            var sIdx = state.products.findIndex(function (p) {
              return p.id === savedProduct.id || p.id === data.product.id;
            });
            if (sIdx >= 0) state.products[sIdx] = data.product;
            savedProduct = data.product;
            saveToLocalStorage(savedProduct);
            renderInventoryCardsList();
          }
        } else if (res.status >= 500) {
          enqueueOutbox({ type: 'upsert_product', payload: savedProduct });
        }
      } catch (_) {
        enqueueOutbox({ type: 'upsert_product', payload: savedProduct });
      }
    }

    resetRegistrationForm();
    switchTab('scan', true);

    // Immediately show the newly registered product's complete info on Scan View
    state.currentMatch = savedProduct;
    state.currentSimilarity = 0.998;
    state.matchHistory = [savedProduct.id, savedProduct.id];
    state.pendingHysteresis = false;
    wakeFromEcoSleep();
    state.hasEvaluatedFrame = true;
    state.isActivelyMoving = false;
    invalidateRecognitionUICache();
    updateRecognitionUI({
      matched: true,
      exactBarcode: Boolean(savedProduct.barcode && savedProduct.barcode === state.lastDetectedBarcode),
      product: savedProduct,
      bestCandidate: savedProduct,
      similarity: 0.998,
      margin: 1.0,
      topCandidates: [{ product: savedProduct, similarity: 0.998 }]
    });

      triggerHaptic(35);
      playTone(1320, 75, 'sine');
      showToast('✅ 建檔完成：「' + savedProduct.name + '」已儲存！');
    } finally {
      isSubmittingRegistration = false;
    }
  }

  function clearFormInvalidHighlights() {
    var ids = ['reg-name', 'reg-price', 'reg-stock', 'reg-expiry', 'reg-cost', 'reg-category', 'reg-spec'];
    for (var i = 0; i < ids.length; i++) {
      var inputEl = el[ids[i]];
      if (inputEl && inputEl.parentNode && inputEl.parentNode.classList) {
        inputEl.parentNode.classList.remove('field-invalid');
      }
    }
    var regExpiryCtrl = getRegExpiryControl();
    if (regExpiryCtrl.groupEl && regExpiryCtrl.groupEl.classList) {
      regExpiryCtrl.groupEl.classList.remove('field-invalid');
    }
  }

  function resetRegistrationForm() {
    clearFormInvalidHighlights();
    if (el['register-product-form']) el['register-product-form'].reset();
    if (el['reg-id']) el['reg-id'].value = '';
    if (el['reg-name']) el['reg-name'].value = '';
    if (el['reg-price']) el['reg-price'].value = '';
    if (el['reg-stock']) el['reg-stock'].value = '';
    setExpiryControlValue(getRegExpiryControl(), '');
    if (el['reg-cost']) el['reg-cost'].value = '';
    if (el['reg-sku']) el['reg-sku'].value = '';
    if (el['reg-barcode']) el['reg-barcode'].value = '';
    if (el['reg-category']) el['reg-category'].value = '';
    if (el['reg-unit']) el['reg-unit'].value = '件';
    if (el['reg-location']) el['reg-location'].value = 'A-01';
    if (el['reg-spec']) el['reg-spec'].value = '';
    if (el['btn-submit-reg']) el['btn-submit-reg'].textContent = '✅ 儲存商品建檔';
    if (el['btn-modal-delete']) {
      el['btn-modal-delete'].classList.add('hidden');
      el['btn-modal-delete'].classList.remove('btn-danger');
      el['btn-modal-delete'].textContent = '🗑️ 刪除';
    }

    state.regDescriptors = [];
    state.regNeuralDescriptors = [];
    state.regThumbnail = '';
    state.regPhotoSlots = createEmptyPhotoSlots();
    state.regSelectedSlot = findFirstEmptyPhotoSlot();
    state.regManualCaptured = false;
    renderRegPhotoGrid();
  }

  function openEditForProduct(p) {
    if (!p) return;
    switchTab('form', true);
    if (el['reg-id']) el['reg-id'].value = p.id;
    if (el['reg-name']) el['reg-name'].value = p.name || '';
    if (el['reg-price']) el['reg-price'].value = String(Math.max(0, Math.floor(Number(p.price) || 0)));
    if (el['reg-stock']) el['reg-stock'].value = String(Number.isFinite(Number(p.stock)) ? Math.max(0, Math.floor(Number(p.stock))) : 0);
    setExpiryControlValue(getRegExpiryControl(), p.expiryDate || '');
    if (el['reg-cost']) el['reg-cost'].value = p.cost !== undefined && p.cost !== '' ? String(Math.max(0, Math.floor(Number(p.cost) || 0))) : '';
    if (el['reg-sku']) el['reg-sku'].value = p.sku || '';
    if (el['reg-barcode']) el['reg-barcode'].value = p.barcode || '';
    if (el['reg-category']) el['reg-category'].value = p.category || '一般商品';
    if (el['reg-unit']) el['reg-unit'].value = p.unit || '件';
    if (el['reg-location']) el['reg-location'].value = p.location || 'A-01';
    if (el['reg-spec']) el['reg-spec'].value = p.spec || '';
    if (el['btn-submit-reg']) el['btn-submit-reg'].textContent = '💾 儲存建檔修改';
    if (el['btn-modal-delete']) {
      el['btn-modal-delete'].classList.remove('hidden');
      el['btn-modal-delete'].classList.remove('btn-danger');
      el['btn-modal-delete'].textContent = '🗑️ 刪除';
    }

    var existingDescriptors = Array.isArray(p.descriptors) ? p.descriptors.slice() : [];
    state.regPhotoSlots = createEmptyPhotoSlots();
    var existingNeural = Array.isArray(p.neuralDescriptors) ? p.neuralDescriptors.slice() : [];
    var hasPerSlotDesc = Array.isArray(p.photoDescriptorSlots) && p.photoDescriptorSlots.length > 0;
    var hasPerSlotNeural = Array.isArray(p.photoNeuralSlots) && p.photoNeuralSlots.length > 0;
    var neuralCursor = 0;
    if (Array.isArray(p.photoSlots) && p.photoSlots.length > 0) {
      var restoreLen = Math.min(p.photoSlots.length, REG_PHOTO_SLOT_COUNT);
      var filledIndices = [];
      for (var fi = 0; fi < restoreLen; fi++) {
        if (p.photoSlots[fi]) filledIndices.push(fi);
      }
      var anyRestoredDesc = false;
      for (var i = 0; i < restoreLen; i++) {
        if (p.photoSlots[i]) {
          var restoredFull =
            Array.isArray(p.photoFullSlots) && p.photoFullSlots[i]
              ? p.photoFullSlots[i]
              : p.photoSlots[i];
          var restoredDescs =
            hasPerSlotDesc && Array.isArray(p.photoDescriptorSlots[i])
              ? p.photoDescriptorSlots[i].slice()
              : [];
          if (restoredDescs.length > 0) anyRestoredDesc = true;
          var restoredNeural = hasPerSlotNeural
            ? p.photoNeuralSlots[i] || null
            : neuralCursor < existingNeural.length
              ? existingNeural[neuralCursor++]
              : null;
          state.regPhotoSlots[i] = {
            thumbnail: p.photoSlots[i],
            fullImage: restoredFull,
            descriptors: restoredDescs,
            neuralDescriptor: restoredNeural
          };
        }
      }
      if (!anyRestoredDesc && filledIndices.length > 0 && existingDescriptors.length > 0) {
        var chunkSize = Math.ceil(existingDescriptors.length / filledIndices.length);
        for (var k = 0; k < filledIndices.length; k++) {
          var slotAt = state.regPhotoSlots[filledIndices[k]];
          if (slotAt) {
            slotAt.descriptors = existingDescriptors.slice(k * chunkSize, (k + 1) * chunkSize);
          }
        }
      }
    } else if (p.thumbnail) {
      state.regPhotoSlots[0] = {
        thumbnail: p.thumbnail,
        fullImage: (Array.isArray(p.photoFullSlots) && p.photoFullSlots[0]) || p.thumbnail,
        descriptors: existingDescriptors,
        neuralDescriptor:
          (hasPerSlotNeural && p.photoNeuralSlots[0]) ||
          (existingNeural.length > 0 ? existingNeural[0] : null)
      };
    }

    state.regSelectedSlot = findFirstEmptyPhotoSlot();
    state.regDescriptors = existingDescriptors;
    state.regNeuralDescriptors = existingNeural;
    state.regThumbnail = p.thumbnail || EMPTY_THUMB_DATA_URI;
    state.regManualCaptured = true;

    renderRegPhotoGrid();
    syncRegCameraVideo();

    if (p.id && typeof IDBStore.getProductMedia === 'function') {
      var editingProdId = p.id;
      var origPhotoSlots = Array.isArray(p.photoSlots) ? p.photoSlots.slice() : null;
      IDBStore.getProductMedia(editingProdId).then(function (mediaRec) {
        if (!mediaRec || !Array.isArray(mediaRec.photoFullSlots)) return;
        if (!el['reg-id'] || el['reg-id'].value.trim() !== editingProdId) return;
        for (var hi = 0; hi < REG_PHOTO_SLOT_COUNT; hi++) {
          var fullUrl = mediaRec.photoFullSlots[hi];
          var curSlot = state.regPhotoSlots[hi];
          if (!fullUrl || !curSlot || !curSlot.thumbnail) continue;
          if (curSlot.fullImage === curSlot.thumbnail) {
            if (!origPhotoSlots || origPhotoSlots[hi] === curSlot.thumbnail || hi === 0) {
              curSlot.fullImage = fullUrl;
            }
          }
        }
      });
    }

    showToast('✏️ 正在編輯「' + p.name + '」');
  }

  function resetDeleteButtonUI() {
    if (el['btn-modal-delete']) {
      el['btn-modal-delete'].classList.remove('btn-danger');
      el['btn-modal-delete'].textContent = '🗑️ 刪除';
    }
  }

  function openCardContextMenu(product) {
    if (!product) return;
    if (typeof cancelActiveTabSwipe === 'function') cancelActiveTabSwipe();
    state.contextMenuProduct = product;
    if (el['card-context-menu-backdrop']) {
      el['card-context-menu-backdrop'].classList.remove('hidden');
    }
    triggerHaptic(35);
    playTone(960, 45, 'sine');
  }

  function closeCardContextMenu() {
    state.contextMenuProduct = null;
    if (el['card-context-menu-backdrop']) {
      el['card-context-menu-backdrop'].classList.add('hidden');
    }
  }

  function openDeleteConfirmModal(product, returnToTab) {
    if (!product) return;
    state.pendingDeleteSlotIndex = null;
    state.pendingCancelEditTargetTab = null;
    state.pendingDeleteProduct = product;
    state.pendingDeleteReturnTab = returnToTab || null;
    if (state.deleteModalWasCancelEdit && el['delete-confirm-text']) {
      el['delete-confirm-text'].innerHTML =
        '確定刪除 <span class="delete-confirm-name" id="delete-confirm-prod-name"></span> ?';
      el['delete-confirm-prod-name'] = document.getElementById('delete-confirm-prod-name');
      state.deleteModalWasCancelEdit = false;
    }
    if (el['delete-confirm-prod-name']) {
      el['delete-confirm-prod-name'].textContent = product.name || '';
    }
    if (el['delete-confirm-backdrop']) {
      el['delete-confirm-backdrop'].classList.remove('hidden');
    }
    triggerHaptic(25);
  }

  function openDeleteSlotConfirmModal(slotIndex) {
    if (typeof slotIndex !== 'number' || slotIndex < 0 || slotIndex >= REG_PHOTO_SLOT_COUNT) return;
    if (!state.regPhotoSlots[slotIndex] || !state.regPhotoSlots[slotIndex].thumbnail) return;
    state.pendingDeleteProduct = null;
    state.pendingDeleteReturnTab = null;
    state.pendingCancelEditTargetTab = null;
    state.pendingDeleteSlotIndex = slotIndex;
    if (state.deleteModalWasCancelEdit && el['delete-confirm-text']) {
      el['delete-confirm-text'].innerHTML =
        '確定刪除 <span class="delete-confirm-name" id="delete-confirm-prod-name"></span> ?';
      el['delete-confirm-prod-name'] = document.getElementById('delete-confirm-prod-name');
      state.deleteModalWasCancelEdit = false;
    }
    if (el['delete-confirm-prod-name']) {
      el['delete-confirm-prod-name'].textContent = '照片 ' + (slotIndex + 1);
    }
    if (el['delete-confirm-backdrop']) {
      el['delete-confirm-backdrop'].classList.remove('hidden');
    }
    triggerHaptic(25);
  }

  function openCancelEditConfirmModal(targetTab) {
    if (!el['delete-confirm-backdrop']) return;
    state.pendingDeleteProduct = null;
    state.pendingDeleteReturnTab = null;
    state.pendingDeleteSlotIndex = null;
    state.pendingCancelEditTargetTab = targetTab || 'scan';
    state.deleteModalWasCancelEdit = true;
    if (el['delete-confirm-text']) {
      el['delete-confirm-text'].innerHTML =
        '<span class="delete-confirm-name">確定取消編輯?</span>';
    }
    el['delete-confirm-backdrop'].classList.remove('hidden');
    triggerHaptic(25);
  }

  function closeDeleteConfirmModal() {
    state.pendingDeleteProduct = null;
    state.pendingDeleteReturnTab = null;
    state.pendingDeleteSlotIndex = null;
    state.pendingCancelEditTargetTab = null;
    if (el['delete-confirm-backdrop']) {
      el['delete-confirm-backdrop'].classList.add('hidden');
    }
  }

  async function executeDeleteProduct(product, returnToTab) {
    if (!product) return;
    var deletedId = product.id;
    var deletedName = product.name;

    delete state.armedConfirmMap['del:' + deletedId];
    resetDeleteButtonUI();

    state.products = state.products.filter(function (p) {
      return p.id !== deletedId;
    });
    if (state.currentMatch && state.currentMatch.id === deletedId) {
      state.currentMatch = null;
      state.matchHistory = [null, null];
      state.pendingHysteresis = false;
    }
    wakeFromEcoSleep();
    state.hasEvaluatedFrame = true;
    state.isActivelyMoving = false;
    persistDeleteProduct(deletedId);
    updateCatalogBadge();
    if (broadcastChannel) {
      try {
        broadcastChannel.postMessage({ type: 'state_updated', timestamp: Date.now() });
      } catch (_) {}
    }
    invalidateRecognitionUICache();

    if (!state.currentMatch) {
      updateRecognitionUI({
        matched: false,
        exactBarcode: false,
        product: null,
        bestCandidate: null,
        similarity: 0,
        margin: 0,
        topCandidates: []
      });
    }

    if (returnToTab) {
      resetRegistrationForm();
      switchTab(returnToTab, true);
    } else if (state.activeTab === 'register') {
      renderInventoryCardsList();
    }

    if (isServerSyncEnabled()) {
      try {
        var r = await fetch(buildApiUrl('/api/products/' + encodeURIComponent(deletedId)), {
          method: 'DELETE',
          headers: buildApiHeaders({}, true)
        });
        if (r.status === 403) {
          showToast('需要管理員 PIN 碼才能刪除伺服器端商品，請先於右上角連線設定填入 PIN 碼', 'warn');
        } else if (!r.ok && r.status >= 500) {
          enqueueOutbox({ type: 'delete_product', id: deletedId });
        }
      } catch (_) {
        enqueueOutbox({ type: 'delete_product', id: deletedId });
      }
    }

    triggerHaptic(35);
    showToast('🗑️ 已刪除「' + deletedName + '」建檔資料', 'warn');
  }

  // Bind 1-second (1000ms) Long-Press Gesture to a Product Card or Card Container
  function bindLongPressCardMenu(containerEl, resolveTargetFn) {
    if (!containerEl) return;
    var longPressTimer = null;
    var activeCardEl = null;
    var startX = 0;
    var startY = 0;

    function clearPressState() {
      if (longPressTimer !== null) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      if (activeCardEl && activeCardEl.classList) {
        activeCardEl.classList.remove('pressing');
      }
      activeCardEl = null;
    }

    function getCoords(ev) {
      if (ev && ev.touches && ev.touches.length > 0) {
        return { x: ev.touches[0].clientX || 0, y: ev.touches[0].clientY || 0 };
      }
      return { x: (ev && ev.clientX) || 0, y: (ev && ev.clientY) || 0 };
    }

    function onPressStart(ev) {
      if (ev && ev.type === 'mousedown' && ev.button && ev.button !== 0) return;
      var resolved = resolveTargetFn(ev);
      if (!resolved || !resolved.product) return;

      clearPressState();
      var pt = getCoords(ev);
      startX = pt.x;
      startY = pt.y;
      activeCardEl = resolved.cardEl || containerEl;
      if (activeCardEl && activeCardEl.classList) {
        activeCardEl.classList.add('pressing');
      }

      var targetProd = resolved.product;
      longPressTimer = setTimeout(function () {
        longPressTimer = null;
        if (activeCardEl && activeCardEl.classList) {
          activeCardEl.classList.remove('pressing');
        }
        activeCardEl = null;
        openCardContextMenu(targetProd);
      }, LONG_PRESS_MS);
    }

    function onPressMove(ev) {
      if (longPressTimer === null) return;
      var pt = getCoords(ev);
      if (Math.abs(pt.x - startX) > 12 || Math.abs(pt.y - startY) > 12) {
        clearPressState();
      }
    }

    function onPressEnd() {
      clearPressState();
    }

    containerEl.addEventListener('touchstart', onPressStart, { passive: true });
    containerEl.addEventListener('touchmove', onPressMove, { passive: true });
    containerEl.addEventListener('touchend', onPressEnd);
    containerEl.addEventListener('touchcancel', onPressEnd);
    containerEl.addEventListener('mousedown', onPressStart);
    containerEl.addEventListener('mousemove', onPressMove);
    containerEl.addEventListener('mouseup', onPressEnd);
    containerEl.addEventListener('mouseleave', onPressEnd);
    containerEl.addEventListener('contextmenu', function (ev) {
      if (ev && typeof ev.preventDefault === 'function') {
        ev.preventDefault();
      }
    });
  }

  // Bind Full-Screen Horizontal Swipe (Left / Right) to Switch Between 掃描 and 庫存
  var cancelActiveTabSwipe = function () {};
  function bindHorizontalTabSwipe() {
    var tracking = false;
    var lockedAxis = '';
    var startX = 0;
    var startY = 0;
    var lastX = 0;
    var lastY = 0;
    var startTime = 0;
    var lastSwipeSwitchMs = 0;

    function resetSwipe() {
      tracking = false;
      lockedAxis = '';
    }
    cancelActiveTabSwipe = resetSwipe;

    function isInteractiveInput(target) {
      var node = target;
      while (node && node !== document) {
        var tag = node.tagName ? String(node.tagName).toUpperCase() : '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
          return true;
        }
        node = node.parentNode;
      }
      return false;
    }

    function canSwipeNow() {
      if (state.activeTab !== 'scan' && state.activeTab !== 'register') return false;
      if (state.contextMenuProduct || state.pendingDeleteProduct) return false;
      if (
        el['card-context-menu-backdrop'] &&
        !el['card-context-menu-backdrop'].classList.contains('hidden')
      ) {
        return false;
      }
      if (
        el['delete-confirm-backdrop'] &&
        !el['delete-confirm-backdrop'].classList.contains('hidden')
      ) {
        return false;
      }
      if (
        el['server-sync-backdrop'] &&
        !el['server-sync-backdrop'].classList.contains('hidden')
      ) {
        return false;
      }
      return true;
    }

    function onStart(x, y, target) {
      if (!canSwipeNow() || isInteractiveInput(target)) {
        resetSwipe();
        return;
      }
      tracking = true;
      lockedAxis = '';
      startX = x;
      startY = y;
      lastX = x;
      lastY = y;
      startTime = Date.now();
    }

    function onMove(x, y) {
      if (!tracking) return;
      if (!canSwipeNow()) {
        resetSwipe();
        return;
      }
      lastX = x;
      lastY = y;
      var dx = x - startX;
      var dy = y - startY;
      var absDx = Math.abs(dx);
      var absDy = Math.abs(dy);

      if (lockedAxis === '') {
        if (absDy > 12 && absDy >= absDx) {
          lockedAxis = 'y';
          tracking = false;
          return;
        }
        if (absDx > 14 && absDx > absDy * 1.25) {
          lockedAxis = 'x';
        }
      }
    }

    function onEnd(x, y) {
      if (!tracking) return;
      var wasLockedY = lockedAxis === 'y';
      var sX = startX;
      var sY = startY;
      var sT = startTime;
      resetSwipe();

      if (wasLockedY || !canSwipeNow()) return;

      var now = Date.now();
      var dt = now - sT;
      if (dt > SWIPE_MAX_MS || now - lastSwipeSwitchMs < 240) return;

      var dx = x - sX;
      var dy = y - sY;
      var absDx = Math.abs(dx);
      var absDy = Math.abs(dy);

      if (absDx < SWIPE_MIN_DX || absDx <= absDy * 1.35) return;

      // Non-cyclic horizontal pager: [ 掃描 (left) | 庫存 (right) ]
      // - On 掃描 (scan): only swipe LEFT (dx <= -SWIPE_MIN_DX) switches to 庫存 (register)
      // - On 庫存 (register): only swipe RIGHT (dx >= SWIPE_MIN_DX) switches to 掃描 (scan)
      if (state.activeTab === 'scan' && dx <= -SWIPE_MIN_DX) {
        lastSwipeSwitchMs = now;
        switchTab('register', true);
        triggerHaptic(18);
      } else if (state.activeTab === 'register' && dx >= SWIPE_MIN_DX) {
        lastSwipeSwitchMs = now;
        switchTab('scan', false);
        if (!state.mediaStream) {
          startWebcamStream(true);
        }
        triggerHaptic(18);
      }
    }

    document.addEventListener(
      'touchstart',
      function (ev) {
        if (!ev || !ev.touches || ev.touches.length !== 1) {
          resetSwipe();
          return;
        }
        onStart(ev.touches[0].clientX || 0, ev.touches[0].clientY || 0, ev.target);
      },
      { passive: true }
    );

    document.addEventListener(
      'touchmove',
      function (ev) {
        if (!tracking) return;
        if (!ev || !ev.touches || ev.touches.length !== 1) {
          resetSwipe();
          return;
        }
        onMove(ev.touches[0].clientX || 0, ev.touches[0].clientY || 0);
      },
      { passive: true }
    );

    document.addEventListener(
      'touchend',
      function (ev) {
        if (!tracking) return;
        var endX = lastX;
        var endY = lastY;
        if (ev && ev.changedTouches && ev.changedTouches.length > 0) {
          endX = ev.changedTouches[0].clientX !== undefined ? ev.changedTouches[0].clientX : lastX;
          endY = ev.changedTouches[0].clientY !== undefined ? ev.changedTouches[0].clientY : lastY;
        }
        onEnd(endX, endY);
      },
      { passive: true }
    );

    document.addEventListener('touchcancel', resetSwipe, { passive: true });

    // Also support mouse horizontal drag for desktop / WebView testing
    document.addEventListener('mousedown', function (ev) {
      if (!ev || (ev.button && ev.button !== 0)) return;
      onStart(ev.clientX || 0, ev.clientY || 0, ev.target);
    });

    document.addEventListener('mousemove', function (ev) {
      if (!tracking || !ev) return;
      onMove(ev.clientX || 0, ev.clientY || 0);
    });

    document.addEventListener('mouseup', function (ev) {
      if (!tracking) return;
      var endX = ev && ev.clientX !== undefined ? ev.clientX : lastX;
      var endY = ev && ev.clientY !== undefined ? ev.clientY : lastY;
      onEnd(endX, endY);
    });

    document.addEventListener(
      'click',
      function (ev) {
        if (ev && lastSwipeSwitchMs > 0 && Date.now() - lastSwipeSwitchMs < 260) {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        }
      },
      true
    );
  }

  // ==========================================================================
  // Tab Switching, Bottom-Scroll Reveal & Event Bindings
  // ==========================================================================
  function isScrolledToPageBottom() {
    var docEl = document.documentElement;
    var body = document.body;
    var scrollTop =
      window.pageYOffset !== undefined
        ? window.pageYOffset
        : (docEl && docEl.scrollTop) || (body && body.scrollTop) || 0;
    var viewportH = window.innerHeight || (docEl && docEl.clientHeight) || 0;
    var scrollH = Math.max(
      (docEl && docEl.scrollHeight) || 0,
      (body && body.scrollHeight) || 0
    );
    if (scrollTop > 0) {
      state.formHasScrolled = true;
    }
    if (!scrollH || !viewportH) {
      return Boolean(state.formHasScrolled && scrollTop > 0);
    }
    if (state.formCameraVisible !== false) {
      return false;
    }
    var scrollableDistance = scrollH - viewportH;
    if (scrollableDistance <= 20) {
      // Short viewport / tall screen: reveal once user scrolls or swipes down
      return Boolean(state.formHasScrolled);
    }
    return scrollTop + viewportH >= scrollH - 16;
  }

  function setFormCameraVisible(visible) {
    state.formCameraVisible = Boolean(visible);
    state.formCameraToggleTime = Date.now();
    if (state.formCameraVisible) {
      state.formHasScrolled = false;
    }
    if (el['reg-capture-bar']) {
      el['reg-capture-bar'].classList.toggle('camera-scroll-hidden', !state.formCameraVisible);
    }
  }

  function updateFormBottomNavVisibility() {
    var nav = el['merchant-bottom-nav'];
    if (nav) {
      if (state.activeTab !== 'form') {
        nav.classList.remove('scroll-hidden');
      } else {
        var atBottom = isScrolledToPageBottom();
        nav.classList.toggle('scroll-hidden', !atBottom);
      }
    }
    if (el['reg-capture-bar']) {
      if (state.activeTab !== 'form') {
        el['reg-capture-bar'].classList.remove('camera-scroll-hidden');
      } else {
        var scrollTop =
          window.pageYOffset ||
          (document.documentElement ? document.documentElement.scrollTop : 0) ||
          (document.body ? document.body.scrollTop : 0) ||
          0;
        if (state.formCameraVisible !== false && scrollTop > 12) {
          setFormCameraVisible(false);
          if (nav) {
            nav.classList.toggle('scroll-hidden', !isScrolledToPageBottom());
          }
        }
      }
    }
  }

  function switchTab(tabName, skipAutoCapture, isBackNav) {
    closeCardContextMenu();
    closeDeleteConfirmModal();
    var prevTab = state.activeTab;
    var nextTab = tabName === 'form' ? 'form' : tabName === 'register' ? 'register' : 'scan';

    if (!isBackNav && prevTab && prevTab !== nextTab) {
      if (state.navHistory.length === 0 || state.navHistory[state.navHistory.length - 1] !== prevTab) {
        state.navHistory.push(prevTab);
        if (state.navHistory.length > 20) {
          state.navHistory.shift();
        }
      }
    }

    if (prevTab === 'form' && nextTab !== 'form') {
      clearFormInvalidHighlights();
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        try {
          document.activeElement.blur();
        } catch (_) {}
      }
    }

    if (nextTab === 'form') {
      if (prevTab === 'scan' || prevTab === 'register') {
        state.formOriginTab = prevTab;
      }
      state.activeTab = 'form';
      state.formHasScrolled = false;
      setFormCameraVisible(true);
      if (typeof window.scrollTo === 'function') {
        try {
          window.scrollTo(0, 0);
        } catch (_) {}
      }
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        try {
          document.activeElement.blur();
        } catch (_) {}
      }
    } else if (nextTab === 'register') {
      state.activeTab = 'register';
    } else {
      state.activeTab = 'scan';
    }

    var isForm = state.activeTab === 'form';
    if (el['merchant-bottom-nav']) {
      el['merchant-bottom-nav'].classList.toggle('edit-mode', isForm);
    }
    if (el['tab-label-scan']) {
      el['tab-label-scan'].textContent = isForm ? '取消' : '掃描';
    }
    if (el['tab-label-register']) {
      el['tab-label-register'].textContent = isForm ? '存檔' : '庫存';
    }

    if (el['tab-btn-scan']) {
      el['tab-btn-scan'].classList.toggle('active', state.activeTab === 'scan');
    }
    if (el['tab-btn-register']) {
      // On form mode, right button is '存檔' (highlighted primary emerald); on register mode, '庫存' is active
      el['tab-btn-register'].classList.toggle(
        'active',
        state.activeTab === 'register' || state.activeTab === 'form'
      );
    }
    if (el['view-scan']) {
      el['view-scan'].classList.toggle('hidden', state.activeTab !== 'scan');
    }
    if (el['view-register']) {
      el['view-register'].classList.toggle('hidden', state.activeTab !== 'register');
    }
    if (el['view-form-modal']) {
      el['view-form-modal'].classList.toggle('hidden', state.activeTab !== 'form');
    }

    // Hide top optical viewport on 庫存 (register) and 商品編輯/建檔頁面 (form); show ONLY on 掃描 (scan)
    var hideViewport = state.activeTab !== 'scan';
    if (el['viewport-section']) {
      el['viewport-section'].classList.toggle('hidden', hideViewport);
    }
    if (el['merchant-workspace']) {
      el['merchant-workspace'].classList.toggle('inventory-only', hideViewport);
    }

    if (state.activeTab === 'register') {
      renderInventoryCardsList();
    }

    updateFormBottomNavVisibility();
    updateHudCameraStatus();
    if (state.activeTab === 'form') {
      syncRegCameraVideo();
      if (!skipAutoCapture && hasValidOpticalSource()) {
        captureForRegistration(false, false, state.regSelectedSlot);
      }
    }
    if (state.activeTab === 'scan') {
      VisionEngine.resetMotionGate();
      scheduleRecognition(true);
    } else {
      cancelScheduledRecognition();
    }
  }

  function isEditableSelectionTarget(target) {
    var node = target && target.nodeType === 3 ? target.parentElement : target;
    if (!node) return false;
    var tag = node.tagName ? String(node.tagName).toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
    return Boolean(node.isContentEditable);
  }

  function setupInteractionGuards() {
    document.addEventListener(
      'contextmenu',
      function (ev) {
        if (ev && typeof ev.preventDefault === 'function') {
          ev.preventDefault();
        }
      },
      true
    );
    document.addEventListener(
      'selectstart',
      function (ev) {
        if (!ev || isEditableSelectionTarget(ev.target)) return;
        if (typeof ev.preventDefault === 'function') {
          ev.preventDefault();
        }
      },
      true
    );
    document.addEventListener(
      'dragstart',
      function (ev) {
        if (ev && typeof ev.preventDefault === 'function') {
          ev.preventDefault();
        }
      },
      true
    );
  }

  function setupEvents() {
    setupInteractionGuards();
    if (el['btn-server-sync']) {
      el['btn-server-sync'].addEventListener('click', function () {
        openServerSyncModal();
      });
    }
    if (el['btn-server-sync-cancel']) {
      el['btn-server-sync-cancel'].addEventListener('click', function () {
        closeServerSyncModal();
      });
    }
    if (el['btn-server-sync-disconnect']) {
      el['btn-server-sync-disconnect'].addEventListener('click', function () {
        handleServerSyncDisconnect();
      });
    }
    if (el['server-sync-form']) {
      el['server-sync-form'].addEventListener('submit', function (ev) {
        handleServerSyncSubmit(ev);
      });
    }
    window.__resumeLiveCamera = function () {
      if (!state.mediaStream) {
        startWebcamStream(true);
      }
    };

    // Reveal 取消 / 存檔 bottom buttons in edit mode when user scrolls to the bottom of the page
    var onFormScrollCheck = function () {
      if (state.activeTab === 'form') {
        state.formHasScrolled = true;
        updateFormBottomNavVisibility();
      }
    };
    window.addEventListener('scroll', onFormScrollCheck, { passive: true });
    window.addEventListener('resize', updateFormBottomNavVisibility);
    document.addEventListener('scroll', onFormScrollCheck, { passive: true });

    // Also detect downward/upward swipe & wheel so camera collapses smoothly on scroll-down and re-expands at top
    var formTouchStartY = null;
    document.addEventListener(
      'touchstart',
      function (ev) {
        if (state.activeTab === 'form' && ev && ev.touches && ev.touches.length === 1) {
          formTouchStartY = ev.touches[0].clientY;
        }
      },
      { passive: true }
    );
    document.addEventListener(
      'touchmove',
      function (ev) {
        if (
          state.activeTab === 'form' &&
          formTouchStartY !== null &&
          ev &&
          ev.touches &&
          ev.touches.length === 1
        ) {
          var dy = ev.touches[0].clientY - formTouchStartY;
          if (dy < -18) {
            state.formHasScrolled = true;
            if (state.formCameraVisible !== false) {
              setFormCameraVisible(false);
            }
            updateFormBottomNavVisibility();
          } else if (dy > 24) {
            var scrollTop =
              window.pageYOffset ||
              (document.documentElement ? document.documentElement.scrollTop : 0) ||
              (document.body ? document.body.scrollTop : 0) ||
              0;
            if (scrollTop <= 4 && state.formCameraVisible === false) {
              setFormCameraVisible(true);
              updateFormBottomNavVisibility();
            }
          }
        }
      },
      { passive: true }
    );
    document.addEventListener(
      'wheel',
      function (ev) {
        if (state.activeTab === 'form' && ev) {
          if (ev.deltaY > 0) {
            state.formHasScrolled = true;
            if (state.formCameraVisible !== false) {
              setFormCameraVisible(false);
            }
            updateFormBottomNavVisibility();
          } else if (ev.deltaY < 0) {
            var scrollTop =
              window.pageYOffset ||
              (document.documentElement ? document.documentElement.scrollTop : 0) ||
              (document.body ? document.body.scrollTop : 0) ||
              0;
            if (scrollTop <= 4 && state.formCameraVisible === false) {
              setFormCameraVisible(true);
              updateFormBottomNavVisibility();
            }
          }
        }
      },
      { passive: true }
    );

    // Trigger immediate evaluation the exact millisecond hardware video frame decoding completes
    if (el['camera-video']) {
      var onVideoFrameReady = function () {
        if (isContinuousSourceActive() && !state.hasEvaluatedFrame) {
          scheduleRecognition(true);
        }
      };
      el['camera-video'].addEventListener('loadeddata', onVideoFrameReady);
      el['camera-video'].addEventListener('playing', onVideoFrameReady);
    }

    // 1. Two Merchant Tabs at Bottom Corners:
    //    - Default: 左下角「掃描」 & 右下角「庫存」 (Click + Non-Cyclic Horizontal Swipe)
    //    - Edit Page (form): 左下角「取消」 & 右下角「存檔」 (Revealed after scrolling to bottom)
    //    - 4-Edge Inward Swipe from any outer screen edge -> return to previous page (no-op if none)
    function navigateBack() {
      if (el['server-sync-backdrop'] && !el['server-sync-backdrop'].classList.contains('hidden')) {
        closeServerSyncModal();
        return true;
      }
      if (el['photo-preview-backdrop'] && !el['photo-preview-backdrop'].classList.contains('hidden')) {
        el['photo-preview-backdrop'].classList.add('hidden');
        if (el['photo-preview-img']) el['photo-preview-img'].src = '';
        return true;
      }
      if (el['delete-confirm-backdrop'] && !el['delete-confirm-backdrop'].classList.contains('hidden')) {
        closeDeleteConfirmModal();
        return true;
      }
      if (el['card-context-menu-backdrop'] && !el['card-context-menu-backdrop'].classList.contains('hidden')) {
        closeCardContextMenu();
        return true;
      }
      if (state.activeTab === 'form') {
        var targetTab =
          state.navHistory && state.navHistory.length > 0
            ? state.navHistory[state.navHistory.length - 1]
            : state.formOriginTab === 'register'
              ? 'register'
              : 'scan';
        openCancelEditConfirmModal(targetTab);
        return true;
      }
      if (!state.navHistory || state.navHistory.length === 0) {
        return false;
      }
      var prevTab = state.navHistory.pop();
      if (!prevTab || prevTab === state.activeTab) {
        return false;
      }
      switchTab(prevTab, true, true);
      if (prevTab === 'scan' && !state.mediaStream) {
        startWebcamStream(true);
      }
      return true;
    }

    window.__handleAppBack = navigateBack;

    (function bindLeftRightEdgeBackGesture() {
      var EDGE_ZONE = 28;
      var INWARD_MIN = 52;
      var MAX_MS = 700;
      var edge = null;
      var sx = 0;
      var sy = 0;
      var st = 0;

      document.addEventListener(
        'touchstart',
        function (ev) {
          edge = null;
          if (!ev || !ev.touches || ev.touches.length !== 1) return;
          var t = ev.touches[0];
          var vw = window.innerWidth || (document.documentElement ? document.documentElement.clientWidth : 0) || 0;
          if (!vw) return;
          sx = t.clientX;
          sy = t.clientY;
          st = Date.now();
          if (sx <= EDGE_ZONE) edge = 'left';
          else if (sx >= vw - EDGE_ZONE) edge = 'right';
        },
        { passive: true }
      );

      document.addEventListener(
        'touchend',
        function (ev) {
          if (!edge || !ev || !ev.changedTouches || ev.changedTouches.length !== 1) {
            edge = null;
            return;
          }
          var t = ev.changedTouches[0];
          var dx = t.clientX - sx;
          var dy = t.clientY - sy;
          var dt = Date.now() - st;
          var activeEdge = edge;
          edge = null;
          if (dt > MAX_MS) return;
          var triggered =
            (activeEdge === 'left' && dx >= INWARD_MIN && Math.abs(dx) > Math.abs(dy)) ||
            (activeEdge === 'right' && dx <= -INWARD_MIN && Math.abs(dx) > Math.abs(dy));
          if (triggered) {
            navigateBack();
          }
        },
        { passive: true }
      );
    })();

    bindHorizontalTabSwipe();
    if (el['tab-btn-scan']) {
      el['tab-btn-scan'].addEventListener('click', function () {
        if (state.activeTab === 'form') {
          var targetTab = state.formOriginTab === 'register' ? 'register' : 'scan';
          resetRegistrationForm();
          switchTab(targetTab, true);
          if (targetTab === 'scan' && !state.mediaStream) {
            startWebcamStream(true);
          }
          return;
        }
        switchTab('scan', false);
        if (!state.mediaStream) {
          startWebcamStream(true);
        }
      });
    }
    if (el['tab-btn-register']) {
      el['tab-btn-register'].addEventListener('click', function () {
        if (state.activeTab === 'form') {
          handleRegistrationSubmit({ preventDefault: function () {} });
          return;
        }
        switchTab('register', true);
      });
    }

    // 2. Fixed Bottom Centered Capture Pill -> Capture current frame FIRST into slot 1, then open Form View with top camera hidden (📸 拍照)
    if (el['btn-jump-register']) {
      el['btn-jump-register'].addEventListener('click', function () {
        if (!state.mediaStream) {
          startWebcamStream(true);
        }
        resetRegistrationForm();
        captureForRegistration(false, true, 0);
        switchTab('form', true);
      });
    }

    // 4. Long-Press 0.5s (500ms) on Product Cards -> Open Context Menu (由上至下：編輯、刪除)
    bindLongPressCardMenu(el['recognized-product-card'], function () {
      if (!state.currentMatch) return null;
      return {
        cardEl: el['recognized-product-card'],
        product: state.currentMatch
      };
    });

    bindLongPressCardMenu(el['inventory-cards-list'], function (ev) {
      var target = ev ? ev.target : null;
      while (target && target !== el['inventory-cards-list']) {
        if (target.getAttribute && target.getAttribute('data-product-id')) {
          var pid = target.getAttribute('data-product-id');
          var prod = state.products.find(function (p) {
            return p.id === pid;
          });
          if (prod) {
            return { cardEl: target, product: prod };
          }
          return null;
        }
        target = target.parentNode;
      }
      return null;
    });

    if (el['btn-ctx-edit']) {
      el['btn-ctx-edit'].addEventListener('click', function () {
        var prod = state.contextMenuProduct;
        closeCardContextMenu();
        if (prod) {
          openEditForProduct(prod);
        }
      });
    }
    if (el['btn-ctx-delete']) {
      el['btn-ctx-delete'].addEventListener('click', function () {
        var prod = state.contextMenuProduct;
        closeCardContextMenu();
        if (prod) {
          openDeleteConfirmModal(prod, null);
        }
      });
    }
    if (el['btn-ctx-cancel']) {
      el['btn-ctx-cancel'].addEventListener('click', function () {
        closeCardContextMenu();
      });
    }

    if (el['btn-cancel-delete']) {
      el['btn-cancel-delete'].addEventListener('click', function () {
        closeDeleteConfirmModal();
      });
    }
    if (el['btn-confirm-delete']) {
      el['btn-confirm-delete'].addEventListener('click', function () {
        if (state.pendingCancelEditTargetTab !== null) {
          var cancelTarget = state.pendingCancelEditTargetTab;
          closeDeleteConfirmModal();
          if (state.navHistory && state.navHistory.length > 0 && state.navHistory[state.navHistory.length - 1] === cancelTarget) {
            state.navHistory.pop();
          }
          resetRegistrationForm();
          switchTab(cancelTarget, true, true);
          if (cancelTarget === 'scan' && !state.mediaStream) {
            startWebcamStream(true);
          }
          return;
        }
        if (state.pendingDeleteSlotIndex !== null) {
          var slotIdx = state.pendingDeleteSlotIndex;
          closeDeleteConfirmModal();
          if (slotIdx >= 0 && slotIdx < REG_PHOTO_SLOT_COUNT) {
            state.regPhotoSlots[slotIdx] = null;
            rebuildRegAggregatesFromSlots();
            renderRegPhotoGrid();
            showToast('🗑️ 已移除照片 ' + (slotIdx + 1));
          }
          return;
        }
        var prod = state.pendingDeleteProduct;
        var retTab = state.pendingDeleteReturnTab;
        closeDeleteConfirmModal();
        if (prod) {
          executeDeleteProduct(prod, retTab);
        }
      });
    }

    if (el['btn-modal-delete']) {
      el['btn-modal-delete'].addEventListener('click', function () {
        var editId = el['reg-id'] ? el['reg-id'].value.trim() : '';
        if (!editId) return;
        var prod = state.products.find(function (p) {
          return p.id === editId;
        });
        if (prod) {
          openDeleteConfirmModal(prod, 'register');
        }
      });
    }

    function openPhotoPreviewModal(src) {
      var safeSrc = sanitizeImageSrc(src, '');
      if (!safeSrc || !el['photo-preview-backdrop'] || !el['photo-preview-img']) return;
      el['photo-preview-img'].src = safeSrc;
      el['photo-preview-backdrop'].classList.remove('hidden');
    }

    function closePhotoPreviewModal() {
      if (el['photo-preview-backdrop']) {
        el['photo-preview-backdrop'].classList.add('hidden');
      }
      if (el['photo-preview-img']) {
        el['photo-preview-img'].src = '';
      }
    }

    if (el['btn-close-photo-preview']) {
      el['btn-close-photo-preview'].addEventListener('click', function () {
        closePhotoPreviewModal();
      });
    }

    // 5. Inventory Registration Form Controls (3x3 Photo Grid + Live Camera Preview)
    for (var slotIndex = 0; slotIndex < REG_PHOTO_SLOT_COUNT; slotIndex++) {
      (function (idx) {
        var slotEl = el['reg-slot-' + idx];
        if (!slotEl) return;
        var pressTimer = null;
        var startX = 0;
        var startY = 0;
        var longPressFired = false;
        var lastTapTime = 0;

        function cancelSlotPress() {
          if (pressTimer) {
            clearTimeout(pressTimer);
            pressTimer = null;
          }
          slotEl.classList.remove('pressing');
        }

        function startSlotPress(clientX, clientY) {
          cancelSlotPress();
          longPressFired = false;
          startX = clientX;
          startY = clientY;
          if (!state.regPhotoSlots[idx]) return;
          slotEl.classList.add('pressing');
          pressTimer = setTimeout(function () {
            pressTimer = null;
            longPressFired = true;
            lastTapTime = 0;
            slotEl.classList.remove('pressing');
            triggerHaptic(35);
            openDeleteSlotConfirmModal(idx);
          }, LONG_PRESS_MS);
        }

        function moveSlotPress(clientX, clientY) {
          if (!pressTimer) return;
          if (Math.abs(clientX - startX) > 14 || Math.abs(clientY - startY) > 14) {
            cancelSlotPress();
          }
        }

        slotEl.addEventListener('click', function () {
          if (longPressFired) {
            longPressFired = false;
            return;
          }
          state.regSelectedSlot = idx;
          renderRegPhotoGrid();
          var now = Date.now();
          var slotData = state.regPhotoSlots[idx];
          if (slotData && (slotData.fullImage || slotData.thumbnail) && now - lastTapTime <= 320) {
            lastTapTime = 0;
            openPhotoPreviewModal(slotData.fullImage || slotData.thumbnail);
          } else {
            lastTapTime = now;
          }
        });

        slotEl.addEventListener(
          'touchstart',
          function (ev) {
            if (!ev || !ev.touches || ev.touches.length !== 1) return;
            startSlotPress(ev.touches[0].clientX, ev.touches[0].clientY);
          },
          { passive: true }
        );
        slotEl.addEventListener(
          'touchmove',
          function (ev) {
            if (!ev || !ev.touches || ev.touches.length !== 1) return;
            moveSlotPress(ev.touches[0].clientX, ev.touches[0].clientY);
          },
          { passive: true }
        );
        slotEl.addEventListener('touchend', cancelSlotPress);
        slotEl.addEventListener('touchcancel', cancelSlotPress);

        slotEl.addEventListener('mousedown', function (ev) {
          if (ev && ev.button !== 0) return;
          startSlotPress(ev ? ev.clientX : 0, ev ? ev.clientY : 0);
        });
        slotEl.addEventListener('mousemove', function (ev) {
          if (!pressTimer) return;
          moveSlotPress(ev ? ev.clientX : 0, ev ? ev.clientY : 0);
        });
        slotEl.addEventListener('mouseup', cancelSlotPress);
        slotEl.addEventListener('mouseleave', cancelSlotPress);
        slotEl.addEventListener('contextmenu', function (ev) {
          if (ev && ev.preventDefault) ev.preventDefault();
        });
      })(slotIndex);
    }

    if (el['btn-capture-frame']) {
      el['btn-capture-frame'].addEventListener('click', function () {
        if (!hasValidOpticalSource()) {
          if (!state.mediaStream) startWebcamStream(true);
          showToast('⚠️ 相機尚未就緒，請確認已允許相機權限', 'warn');
          return;
        }
        if (captureForRegistration(false, true, state.regSelectedSlot)) {
          showToast('📸 已拍攝並放入第 ' + (state.regSelectedSlot + 1) + ' 格');
        }
      });
    }
    if (el['btn-add-angle-sample']) {
      el['btn-add-angle-sample'].addEventListener('click', function () {
        if (!hasValidOpticalSource()) {
          if (!state.mediaStream) startWebcamStream(true);
          showToast('⚠️ 相機尚未就緒，請確認已允許相機權限', 'warn');
          return;
        }
        captureForRegistration(true, true, state.regSelectedSlot);
      });
    }
    if (el['btn-reset-reg-form']) {
      el['btn-reset-reg-form'].addEventListener('click', function () {
        resetRegistrationForm();
        if (hasValidOpticalSource()) {
          captureForRegistration(false, false, 0);
        }
      });
    }
    if (el['register-product-form']) {
      el['register-product-form'].addEventListener('submit', handleRegistrationSubmit);
    }

    // Input character restrictions (IME composition-safe for Android Chinese keyboards):
    // - 品名 / 類別 / 備註: Chinese, English, and digits only
    // - 價格 / 存量 / 效期 / 成本: ASCII Arabic digits (0-9) only
    function bindInputFilter(inputEl, stripRegex) {
      if (!inputEl) return;
      var composing = false;
      function sanitize() {
        var raw = String(inputEl.value || '');
        var clean = raw.replace(stripRegex, '');
        if (clean !== raw) {
          inputEl.value = clean;
        }
      }
      inputEl.addEventListener('keydown', function (e) {
        if (!e || composing || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key && e.key.length === 1 && e.key.replace(stripRegex, '') !== e.key) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
        }
      });
      inputEl.addEventListener('beforeinput', function (e) {
        if (!e || composing || e.isComposing) return;
        if (e.inputType === 'insertText' && typeof e.data === 'string' && e.data.replace(stripRegex, '') !== e.data) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
        }
      });
      inputEl.addEventListener('compositionstart', function () {
        composing = true;
      });
      inputEl.addEventListener('compositionend', function () {
        composing = false;
        sanitize();
      });
      inputEl.addEventListener('input', function () {
        if (!composing) sanitize();
      });
      inputEl.addEventListener('blur', function () {
        composing = false;
        sanitize();
      });
    }

    var digitsOnlyRegex = /[^0-9]/g;
    bindInputFilter(el['reg-price'], digitsOnlyRegex);
    bindInputFilter(el['reg-stock'], digitsOnlyRegex);
    bindExpiryDateInput(getRegExpiryControl());
    bindInputFilter(el['reg-cost'], digitsOnlyRegex);

    var requiredFieldIds = ['reg-name', 'reg-price', 'reg-stock', 'reg-cost', 'reg-category'];
    for (var rf = 0; rf < requiredFieldIds.length; rf++) {
      (function (reqEl) {
        if (!reqEl) return;
        reqEl.addEventListener('input', function () {
          var valStr = String(reqEl.value || '').trim();
          if (reqEl.parentNode && reqEl.parentNode.classList && Boolean(valStr)) {
            reqEl.parentNode.classList.remove('field-invalid');
          }
        });
      })(el[requiredFieldIds[rf]]);
    }

    // 8. USB / Bluetooth HID Barcode Scanner Keyboard Wedge (<55ms keystrokes + Enter)
    var hidBuffer = '';
    var hidLastKeyTime = 0;
    window.addEventListener('keydown', function (e) {
      if (
        e.key === 'Escape' &&
        el['server-sync-backdrop'] &&
        !el['server-sync-backdrop'].classList.contains('hidden')
      ) {
        e.preventDefault();
        closeServerSyncModal();
        return;
      }
      var activeTag = document.activeElement ? document.activeElement.tagName : '';
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;

      var now = performance.now();
      if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (now - hidLastKeyTime > 55) {
          hidBuffer = '';
        }
        hidBuffer += e.key;
        hidLastKeyTime = now;
        return;
      }

      if (e.key === 'Enter' && hidBuffer.length >= 4 && now - hidLastKeyTime < 80) {
        e.preventDefault();
        var rawCode = hidBuffer.trim();
        var codeLower = rawCode.toLowerCase();
        hidBuffer = '';
        state.lastDetectedBarcode = rawCode;
        state.lastBarcodeTime = Date.now();

        if (state.activeTab === 'form' && el['reg-barcode']) {
          el['reg-barcode'].value = rawCode;
          showToast('⚡ 已帶入條碼：' + rawCode);
          return;
        }

        var matchedProd = state.products.find(function (p) {
          return (
            (p.barcode && String(p.barcode).trim().toLowerCase() === codeLower) ||
            (p.sku && String(p.sku).trim().toLowerCase() === codeLower)
          );
        });

        switchTab('scan', true);
        wakeFromEcoSleep();
        state.hasEvaluatedFrame = true;
        state.pendingHysteresis = false;
        state.isActivelyMoving = false;
        invalidateRecognitionUICache();
        if (matchedProd) {
          state.currentMatch = matchedProd;
          state.currentSimilarity = 1.0;
          state.matchHistory = [matchedProd.id, matchedProd.id];
          updateRecognitionUI({
            matched: true,
            exactBarcode: true,
            product: matchedProd,
            bestCandidate: matchedProd,
            similarity: 1.0,
            margin: 1.0,
            topCandidates: [{ product: matchedProd, similarity: 1.0 }]
          });
          triggerHaptic(25);
          playTone(1080, 55, 'sine');
        } else {
          state.currentMatch = null;
          state.matchHistory = [null, null];
          updateRecognitionUI(
            {
              matched: false,
              exactBarcode: false,
              product: null,
              bestCandidate: null,
              similarity: 0,
              margin: 0,
              topCandidates: []
            },
            rawCode
          );
          triggerHaptic(45);
          playTone(440, 85, 'sawtooth');
          showToast('⚠️ 條碼「' + rawCode + '」未建檔', 'warn');
        }
      }
    });

    // 9. Automatic Offline Outbox Replay, SSE Reconnect & Deferred Neural Init on Network Recovery
    window.addEventListener('online', function () {
      flushOutboxToServer();
      if (isServerSyncEnabled() && !activeEventSource) {
        connectSSE();
      }
      if (typeof VisionEngine.isNeuralReady === 'function' && !VisionEngine.isNeuralReady()) {
        initNeuralAndUpgradeProducts();
      }
    });

    window.addEventListener('pagehide', function () {
      cancelScheduledRecognition();
      clearBgCameraReleaseTimer();
      stopWebcamStream();
      closeActiveSSE();
      if (broadcastChannel && typeof broadcastChannel.close === 'function') {
        try {
          broadcastChannel.close();
        } catch (_) {}
        broadcastChannel = null;
      }
    });

    // 10. 10-Second Background Camera Sensor Auto-Release & Seamless Foreground Resume
    document.addEventListener('visibilitychange', async function () {
      if (document.hidden) {
        cancelScheduledRecognition();
        clearBgCameraReleaseTimer();
        updateHudCameraStatus();

        if (state.sourceMode === 'webcam' && state.mediaStream) {
          bgCameraReleaseTimer = setTimeout(function () {
            bgCameraReleaseTimer = null;
            if (document.hidden && state.sourceMode === 'webcam' && state.mediaStream) {
              stopWebcamStream();
              state.autoPausedWebcamInBg = true;
              state.torchOn = false;
              if (el['btn-toggle-torch']) el['btn-toggle-torch'].classList.remove('active');
              renderStageCanvasFrame();
              updateHudCameraStatus();
            }
          }, BG_CAMERA_RELEASE_MS);
        }
      } else {
        clearBgCameraReleaseTimer();
        if (state.autoPausedWebcamInBg && state.sourceMode === 'webcam') {
          state.autoPausedWebcamInBg = false;
          await startWebcamStream(true);
        }
        if (isServerSyncEnabled() && !activeEventSource) {
          connectSSE();
        }
        VisionEngine.resetMotionGate();
        scheduleRecognition(true);
      }
    });

    // 11. Battery Status API Integration (< 20% unplugged -> 10 FPS Battery Saver)
    if (navigator && typeof navigator.getBattery === 'function') {
      navigator
        .getBattery()
        .then(function (battery) {
          var syncBatteryState = function () {
            state.lowBatteryMode = !battery.charging && battery.level <= 0.20;
            updateHudCameraStatus();
          };
          syncBatteryState();
          battery.addEventListener('levelchange', syncBatteryState);
          battery.addEventListener('chargingchange', syncBatteryState);
        })
        .catch(function () {});
    }
  }

  function isValidImageFeatureSource(src) {
    if (!src || typeof src !== 'string' || src === EMPTY_THUMB_DATA_URI) return false;
    if (/^data:image\//i.test(src)) return src.length >= 64;
    if (src.indexOf('/api/media/') === 0 || /^https?:\/\//i.test(src)) return true;
    return src.length >= 64;
  }

  function extractCcvdFromDataUrl(srcUrl) {
    var resolvedSrc = sanitizeImageSrc(srcUrl, '');
    if (!isValidImageFeatureSource(resolvedSrc)) {
      return Promise.resolve(null);
    }
    if (typeof Image === 'undefined') {
      if (typeof VisionEngine.extractDescriptorsFromThumbnail === 'function') {
        return new Promise(function (resolve) {
          try {
            VisionEngine.extractDescriptorsFromThumbnail(resolvedSrc, function (newDescs) {
              resolve(Array.isArray(newDescs) && newDescs.length > 0 ? newDescs : null);
            });
          } catch (_) {
            resolve(null);
          }
        });
      }
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      try {
        var img = new Image();
        if (/^https?:\/\//i.test(resolvedSrc)) {
          img.crossOrigin = 'anonymous';
        }
        img.onload = function () {
          try {
            var w = img.naturalWidth || img.width || 0;
            var h = img.naturalHeight || img.height || 0;
            if (w <= 0 || h <= 0) {
              resolve(null);
              return;
            }
            var sig = VisionEngine.captureFrameSignature(img, { sx: 0, sy: 0, sw: w, sh: h }, true);
            var rawList = sig && (sig.augmentedDescriptors || (sig.descriptor ? [sig.descriptor] : null));
            var deduped =
              Array.isArray(rawList) && rawList.length > 0
                ? VisionEngine.deduplicateDescriptors(rawList, 12)
                : null;
            resolve(deduped && deduped.length > 0 ? deduped : null);
          } catch (_) {
            resolve(null);
          }
        };
        img.onerror = function () {
          resolve(null);
        };
        img.src = resolvedSrc;
      } catch (_) {
        resolve(null);
      }
    });
  }

  var ccvdUpgradeRunning = false;
  async function upgradeProductsCCVDv5() {
    if (ccvdUpgradeRunning) return;
    ccvdUpgradeRunning = true;
    try {
      var targetVersion = VisionEngine.CCVD_DESCRIPTOR_VERSION || 5;
      var list = state.products.slice();
      var upgradedAny = false;
      for (var i = 0; i < list.length; i++) {
        var prod = list[i];
        if (!prod || !prod.id) continue;
        if ((Number(prod.descriptorVersion) || 0) >= targetVersion) continue;

        var mediaRec = typeof IDBStore.getProductMedia === 'function' ? await IDBStore.getProductMedia(prod.id) : null;
        var slotSources = createEmptyPhotoSlots();
        var anySlotSource = false;
        for (var s = 0; s < REG_PHOTO_SLOT_COUNT; s++) {
          var idbFull = mediaRec && Array.isArray(mediaRec.photoFullSlots) ? mediaRec.photoFullSlots[s] : null;
          var inlineFull = Array.isArray(prod.photoFullSlots) ? prod.photoFullSlots[s] : null;
          var thumbSrc = Array.isArray(prod.photoSlots) ? prod.photoSlots[s] : null;
          var picked = idbFull || inlineFull || thumbSrc || null;
          if (isValidImageFeatureSource(picked)) {
            slotSources[s] = picked;
            anySlotSource = true;
          }
        }
        if (
          !anySlotSource &&
          isValidImageFeatureSource(prod.thumbnail)
        ) {
          slotSources[0] = prod.thumbnail;
          anySlotSource = true;
        }
        if (!anySlotSource) continue;

        var newDescriptors = [];
        var newPhotoDescSlots = createEmptyPhotoSlots();
        var extractedAny = false;
        for (var u = 0; u < REG_PHOTO_SLOT_COUNT; u++) {
          if (!slotSources[u]) continue;
          var slotDescs = await extractCcvdFromDataUrl(slotSources[u]);
          if (Array.isArray(slotDescs) && slotDescs.length > 0) {
            extractedAny = true;
            newPhotoDescSlots[u] = VisionEngine.deduplicateDescriptors(slotDescs, 12);
            for (var d = 0; d < slotDescs.length; d++) {
              newDescriptors.push(slotDescs[d]);
            }
          }
        }

        if (extractedAny && newDescriptors.length > 0) {
          prod.descriptors = VisionEngine.deduplicateDescriptors(newDescriptors, 40);
          prod.photoDescriptorSlots = newPhotoDescSlots;
          prod.descriptorVersion = targetVersion;
          delete prod._f32Descs;
          delete prod._centroid;
          delete prod._f32Source;
          delete prod._f32Len;
          VisionEngine.ensureProductCache(prod);
          saveToLocalStorage(prod);
          upgradedAny = true;
        }
      }
      if (upgradedAny) {
        scheduleRecognition(true);
      }
    } catch (_) {
    } finally {
      ccvdUpgradeRunning = false;
    }
  }

  var neuralBootRunning = false;
  function initNeuralAndUpgradeProducts() {
    if (neuralBootRunning || typeof VisionEngine.initNeuralEngine !== 'function') {
      return Promise.resolve(false);
    }
    neuralBootRunning = true;
    return VisionEngine.initNeuralEngine()
      .then(async function (ready) {
        if (!ready || typeof VisionEngine.extractNeuralFromDataUrl !== 'function') return false;
        var changed = false;
        var list = state.products.slice();
        for (var pIdx = 0; pIdx < list.length; pIdx++) {
          var prod = list[pIdx];
          if (!prod || !prod.id) continue;
          var hasV2Neural =
            Array.isArray(prod.neuralDescriptors) &&
            prod.neuralDescriptors.length > 0 &&
            typeof prod.neuralDescriptors[0] === 'string' &&
            prod.neuralDescriptors[0].indexOf('N2:') === 0;
          if (hasV2Neural) continue;

          var mediaRec = typeof IDBStore.getProductMedia === 'function' ? await IDBStore.getProductMedia(prod.id) : null;
          var slotSources = createEmptyPhotoSlots();
          var anySlotSource = false;
          for (var s = 0; s < REG_PHOTO_SLOT_COUNT; s++) {
            var idbFull = mediaRec && Array.isArray(mediaRec.photoFullSlots) ? mediaRec.photoFullSlots[s] : null;
            var fullSrc = Array.isArray(prod.photoFullSlots) ? prod.photoFullSlots[s] : null;
            var thumbSrc = Array.isArray(prod.photoSlots) ? prod.photoSlots[s] : null;
            var picked = idbFull || fullSrc || thumbSrc || null;
            if (isValidImageFeatureSource(picked)) {
              slotSources[s] = picked;
              anySlotSource = true;
            }
          }
          if (
            !anySlotSource &&
            isValidImageFeatureSource(prod.thumbnail)
          ) {
            slotSources[0] = prod.thumbnail;
          }

          var extractedNeural = [];
          var newPhotoNeuralSlots = createEmptyPhotoSlots();
          for (var u = 0; u < REG_PHOTO_SLOT_COUNT; u++) {
            if (!slotSources[u]) continue;
            var nVec = await VisionEngine.extractNeuralFromDataUrl(sanitizeImageSrc(slotSources[u], ''));
            if (nVec) {
              extractedNeural.push(nVec);
              newPhotoNeuralSlots[u] = nVec;
            }
          }
          if (extractedNeural.length > 0) {
            prod.neuralDescriptors = extractedNeural;
            prod.photoNeuralSlots = newPhotoNeuralSlots;
            delete prod._f32Neural;
            delete prod._f32NeuralSource;
            delete prod._f32NeuralLen;
            if (typeof VisionEngine.ensureProductNeuralCache === 'function') {
              VisionEngine.ensureProductNeuralCache(prod);
            }
            saveToLocalStorage(prod);
            changed = true;
          }
        }
        if (changed) {
          if (typeof VisionEngine.ensureFlatNeuralIndex === 'function') {
            VisionEngine.ensureFlatNeuralIndex(state.products);
          }
          scheduleRecognition(true);
        }
        return true;
      })
      .catch(function () {
        return false;
      })
      .then(function (ok) {
        neuralBootRunning = false;
        return ok;
      });
  }

  // Boot Merchant Application
  window.addEventListener('DOMContentLoaded', async function () {
    bindElements();
    setupEvents();
    renderStageCanvasFrame();
    await initDataStore();

    // Register Network-First PWA Service Worker & force update check on HTTP/HTTPS server origins
    if (
      'serviceWorker' in navigator &&
      (window.location.protocol === 'http:' || window.location.protocol === 'https:') &&
      window.location.hostname !== 'visionpos.local'
    ) {
      navigator.serviceWorker
        .register('/sw.js')
        .then(function (reg) {
          if (reg && typeof reg.update === 'function') {
            reg.update().catch(function () {});
          }
        })
        .catch(function () {});
    }

    // Automatically start live optical camera on launch (gracefully falls back to standby guide if unavailable)
    await startWebcamStream(true);
    // Upgrade legacy CCVD descriptors to v5 and start MobileNetV2 asynchronously (non-blocking)
    upgradeProductsCCVDv5();
    initNeuralAndUpgradeProducts();
  });
})();
