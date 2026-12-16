/**
 * 即庫系統 — Web Data Admin Controller
 * Zero external dependencies | Event-delegated table | ETag 304 caching
 * Optimistic inline edits | 10-slot client image resizer | SSE coalesced live sync
 */
(function () {
  'use strict';

  var state = {
    activeView: 'inventory',
    q: '',
    category: 'all',
    filter: 'all',
    sort: 'name_asc',
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
    items: [],
    selectedIds: {},
    summary: null,
    auth: { pinRequired: false, authenticated: true },
    drawerProductId: null,
    drawerMode: 'edit',
    drawerProduct: null,
    pendingUploadSlot: -1,
    summaryEtag: '',
    productsEtag: '',
    productsCacheKey: '',
    categoriesSignature: ''
  };

  var sseSource = null;
  var peerChannel = null;
  var sseReconnectTimer = null;
  var sseBackoffMs = 1500;
  var sseRefreshTimer = null;
  var searchDebounceTimer = null;
  var productsRequestSeq = 0;
  var summaryRequestSeq = 0;
  var telemetryTimer = null;
  var activeActionCallback = null;

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeImgSrc(src) {
    if (typeof src !== 'string') return '';
    var s = src.trim();
    if (s.indexOf('/api/media/') === 0 || s.indexOf('data:image/') === 0) {
      return s;
    }
    return '';
  }

  function formatMoney(val) {
    var n = Number(val) || 0;
    return 'NT$ ' + n.toLocaleString('zh-TW', { maximumFractionDigits: 2 });
  }

  function formatCount(val) {
    var n = Number(val) || 0;
    return n.toLocaleString('zh-TW') + ' 件';
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }

  function formatTime(ts) {
    if (!ts) return '--';
    try {
      return new Date(ts).toLocaleString('zh-TW', { hour12: false });
    } catch (_) {
      return String(ts);
    }
  }

  function showToast(msg, isError) {
    var container = $('toast-container');
    if (!container) return;
    var el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, isError ? 4500 : 2800);
  }

  async function apiFetch(url, options) {
    var opts = options ? Object.assign({}, options) : {};
    opts.credentials = 'same-origin';
    var res = await fetch(url, opts);
    if (res.status === 401) {
      state.auth.pinRequired = true;
      state.auth.authenticated = false;
      showPinGate();
      throw new Error('需要管理員登入驗證');
    }
    return res;
  }

  function invalidateCachedEtags() {
    state.summaryEtag = '';
    state.productsEtag = '';
    state.productsCacheKey = '';
  }

  // --------------------------------------------------------------------------
  // PIN Auth Flow
  // --------------------------------------------------------------------------
  function showPinGate(msg) {
    var modal = $('pin-gate-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    var errEl = $('pin-error-msg');
    if (errEl) {
      if (msg) {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
      } else {
        errEl.classList.add('hidden');
      }
    }
    var inp = $('pin-input');
    if (inp) {
      inp.value = '';
      setTimeout(function () { inp.focus(); }, 30);
    }
  }

  function hidePinGate() {
    var modal = $('pin-gate-modal');
    if (modal) modal.classList.add('hidden');
  }

  async function checkAuthStatus() {
    var res = await fetch('/api/admin/auth/status', { credentials: 'same-origin' });
    var data = await res.json();
    state.auth = {
      pinRequired: Boolean(data.pinRequired),
      authenticated: Boolean(data.authenticated)
    };
    var logoutBtn = $('btn-auth-logout');
    if (logoutBtn) {
      if (state.auth.pinRequired && state.auth.authenticated) {
        logoutBtn.classList.remove('hidden');
      } else {
        logoutBtn.classList.add('hidden');
      }
    }
    if (state.auth.pinRequired && !state.auth.authenticated) {
      showPinGate();
      return false;
    }
    hidePinGate();
    return true;
  }

  // --------------------------------------------------------------------------
  // Navigation & Views
  // --------------------------------------------------------------------------
  function switchView(viewName) {
    state.activeView = viewName;
    var views = ['inventory', 'sync', 'telemetry'];
    for (var i = 0; i < views.length; i++) {
      var v = views[i];
      var sec = $('view-' + v);
      var tab = $('tab-' + v);
      if (sec) sec.classList.toggle('hidden', v !== viewName);
      if (tab) {
        tab.classList.toggle('active', v === viewName);
        tab.setAttribute('aria-selected', v === viewName ? 'true' : 'false');
      }
    }

    if (telemetryTimer) {
      clearInterval(telemetryTimer);
      telemetryTimer = null;
    }

    if (viewName === 'inventory') {
      loadSummaryAndProducts();
    } else if (viewName === 'sync') {
      loadGDriveStatus();
    } else if (viewName === 'telemetry') {
      loadTelemetry();
      telemetryTimer = setInterval(function () {
        if (state.activeView === 'telemetry' && !document.hidden) {
          loadTelemetry();
        }
      }, 5000);
    }
  }

  // --------------------------------------------------------------------------
  // Inventory Summary & Query
  // --------------------------------------------------------------------------
  async function loadSummary() {
    var reqSeq = ++summaryRequestSeq;
    var headers = {};
    if (state.summaryEtag) headers['If-None-Match'] = state.summaryEtag;
    var res = await apiFetch('/api/admin/summary', { headers: headers });
    if (reqSeq !== summaryRequestSeq) return;
    if (res.status === 304) return;
    if (!res.ok) return;
    var etag = res.headers.get('etag');
    var data = await res.json();
    if (reqSeq !== summaryRequestSeq) return;
    if (etag) state.summaryEtag = etag;
    state.summary = data;
    renderSummary(data);
  }

  function renderCategoryOptions(categories) {
    if (!Array.isArray(categories)) return;
    var parts = [];
    for (var i = 0; i < categories.length; i++) {
      var item = categories[i];
      if (!item || !item.name) continue;
      parts.push(String(item.name));
    }
    var signature = parts.join('\u0001');
    if (signature === state.categoriesSignature) {
      return;
    }
    state.categoriesSignature = signature;

    var catSel = $('filter-category');
    if (catSel) {
      var prevVal = state.category || 'all';
      var html = '<option value="all">全部類別</option>';
      var hasPrev = prevVal === 'all';
      for (var j = 0; j < categories.length; j++) {
        var c = categories[j];
        if (!c || !c.name) continue;
        if (c.name === prevVal) hasPrev = true;
        html +=
          '<option value="' +
          escapeHtml(c.name) +
          '">' +
          escapeHtml(c.name) +
          '</option>';
      }
      catSel.innerHTML = html;
      catSel.value = hasPrev ? prevVal : 'all';
      state.category = catSel.value || 'all';
    }

    var catList = $('category-options-list');
    if (catList) {
      var listHtml = '';
      for (var k = 0; k < categories.length; k++) {
        var catItem = categories[k];
        if (!catItem || !catItem.name) continue;
        listHtml += '<option value="' + escapeHtml(catItem.name) + '"></option>';
      }
      catList.innerHTML = listHtml;
    }
  }

  function renderSummary(s) {
    if (!s) return;
    var totalVal = Number(s.totalInventoryValue) || 0;
    var totalCost = Number(s.totalInventoryCost) || 0;
    $('kpi-total-products').textContent = formatCount(s.totalProducts);
    $('kpi-total-cost').textContent = formatMoney(totalCost);
    $('kpi-total-value').textContent = formatMoney(totalVal);
    $('kpi-low-stock').textContent = formatCount(s.lowStockCount);
    $('kpi-out-stock').textContent = formatCount(s.outOfStockCount);
    $('kpi-expiry-alert').textContent = formatCount(s.expiringAlertCount);

    renderCategoryOptions(s.categories);
    syncKpiActiveCards();
  }

  function syncKpiActiveCards() {
    var cards = document.querySelectorAll('#kpi-strip .kpi-card');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var df = card.getAttribute('data-filter');
      var isMatch =
        (state.filter === 'all' && card.id === 'kpi-card-all') ||
        (state.filter !== 'all' && df === state.filter);
      card.classList.toggle('active', isMatch);
    }
  }

  async function loadProducts() {
    var reqSeq = ++productsRequestSeq;
    var params = new URLSearchParams({
      q: state.q,
      category: state.category,
      filter: state.filter,
      sort: state.sort,
      page: String(state.page),
      limit: String(state.limit)
    });
    var key = params.toString();
    var headers = {};
    if (state.productsCacheKey === key && state.productsEtag) {
      headers['If-None-Match'] = state.productsEtag;
    }
    var res = await apiFetch('/api/admin/products?' + key, { headers: headers });
    if (reqSeq !== productsRequestSeq) {
      return;
    }
    if (res.status === 304) {
      return;
    }
    if (!res.ok) return;
    var etag = res.headers.get('etag');
    var data = await res.json();
    if (reqSeq !== productsRequestSeq) {
      return;
    }

    state.productsCacheKey = key;
    state.productsEtag = etag || '';
    state.items = Array.isArray(data.items) ? data.items : [];
    state.total = Number(data.total) || 0;
    state.page = Number(data.page) || 1;
    state.totalPages = Number(data.totalPages) || 1;

    renderInventoryTable();
    renderPagination();
  }

  async function loadSummaryAndProducts() {
    try {
      await Promise.all([loadSummary(), loadProducts()]);
    } catch (err) {
      if (err && err.message !== '需要管理員登入驗證') {
        showToast(err.message || '載入資料失敗', true);
      }
    }
  }

  function refreshInventoryNow() {
    invalidateCachedEtags();
    return loadSummaryAndProducts();
  }

  function renderExpiryCell(item) {
    var dateText = item.expiryDate ? escapeHtml(item.expiryDate) : '未設定';
    var badge = '';
    if (item.expiryStatus === 'expired') {
      badge = '<span class="badge danger">已過期</span>';
    } else if (item.expiryStatus === 'soon') {
      var days = item.daysToExpiry === 0 ? '今日到期' : item.daysToExpiry + ' 天到期';
      badge = '<span class="badge warn">' + escapeHtml(days) + '</span>';
    }
    return (
      '<span class="inline-val" data-inline="expiryDate" title="點擊編輯效期 (YYYY-MM-DD)">' +
      dateText +
      '</span>' +
      (badge ? '<div class="stock-hint">' + badge + '</div>' : '')
    );
  }

  function renderStatusBadges(item) {
    var stockBadge = '<span class="badge ok">庫存充足</span>';
    if (item.stockStatus === 'out') {
      stockBadge = '<span class="badge danger">零庫存缺貨</span>';
    } else if (item.stockStatus === 'low') {
      stockBadge = '<span class="badge warn">低於安全線</span>';
    }
    var feat =
      '<span class="badge">' +
      '圖 ' + (item.photoCount || 0) + ' · 特徵 ' + ((item.descriptorCount || 0) + (item.neuralCount || 0)) +
      '</span>';
    return '<div class="meta-stack">' + stockBadge + feat + '</div>';
  }

  function renderInventoryTable() {
    var tbody = $('inventory-tbody');
    var emptyEl = $('inventory-empty');
    if (!tbody || !emptyEl) return;

    if (state.items.length === 0) {
      tbody.innerHTML = '';
      emptyEl.classList.remove('hidden');
      updateBatchBar();
      return;
    }

    emptyEl.classList.add('hidden');
    var html = [];
    for (var i = 0; i < state.items.length; i++) {
      var item = state.items[i];
      var idEsc = escapeHtml(item.id);
      var checked = Boolean(state.selectedIds[item.id]);
      var thumb = safeImgSrc(item.thumbnail);
      var thumbHtml = thumb
        ? '<img src="' + escapeHtml(thumb) + '" alt="" class="prod-thumb" data-action="detail" loading="lazy" />'
        : '<div class="prod-thumb-empty">無圖</div>';

      var metaBits = [];
      if (item.sku) metaBits.push('<span class="mono">' + escapeHtml(item.sku) + '</span>');
      if (item.barcode) metaBits.push('<span class="mono">#' + escapeHtml(item.barcode) + '</span>');
      metaBits.push('<span>' + escapeHtml(item.category || '一般商品') + '</span>');
      if (item.location) metaBits.push('<span>' + escapeHtml(item.location) + '</span>');

      html.push(
        '<tr data-id="' + idEsc + '"' + (checked ? ' class="selected"' : '') + '>' +
          '<td class="col-check"><input type="checkbox" class="row-check"' + (checked ? ' checked' : '') + ' aria-label="選取 ' + escapeHtml(item.name) + '" /></td>' +
          '<td>' +
            '<div class="prod-cell">' +
              thumbHtml +
              '<div class="prod-info">' +
                '<span class="prod-name" data-action="detail">' + escapeHtml(item.name) + '</span>' +
                '<div class="prod-sub">' + metaBits.join('') + '</div>' +
              '</div>' +
            '</div>' +
          '</td>' +
          '<td class="col-num"><span class="inline-val" data-inline="price" title="點擊修改售價">' + escapeHtml(String(item.price)) + '</span></td>' +
          '<td class="col-num"><span class="inline-val" data-inline="cost" title="點擊修改成本">' + escapeHtml(String(item.cost)) + '</span></td>' +
          '<td class="col-stock">' +
            '<div class="stock-control">' +
              '<button type="button" class="btn-step" data-action="stock-dec" title="存量減 1">&minus;</button>' +
              '<span class="inline-val" data-inline="stock" title="點擊直接輸入存量">' + escapeHtml(String(item.stock)) + '</span>' +
              '<button type="button" class="btn-step" data-action="stock-inc" title="存量加 1">+</button>' +
            '</div>' +
            '<div class="stock-hint">' + escapeHtml(item.unit || '件') + ' · 安全線 ' + escapeHtml(String(item.minStock)) + '</div>' +
          '</td>' +
          '<td class="col-expiry">' + renderExpiryCell(item) + '</td>' +
          '<td class="col-meta">' + renderStatusBadges(item) + '</td>' +
          '<td class="col-actions">' +
            '<div class="row-actions">' +
              '<button type="button" class="btn btn-secondary btn-sm" data-action="detail">詳情</button>' +
              '<button type="button" class="btn btn-danger btn-sm" data-action="delete">刪除</button>' +
            '</div>' +
          '</td>' +
        '</tr>'
      );
    }

    tbody.innerHTML = html.join('');
    syncSelectAllCheckbox();
    updateBatchBar();
  }

  function renderPagination() {
    var bar = $('pagination-bar');
    var hasMultiplePages = state.totalPages > 1;
    if (bar) {
      bar.classList.toggle('hidden', !hasMultiplePages);
    }
    if (!hasMultiplePages) return;
    $('page-indicator').textContent = '第 ' + state.page + ' / ' + state.totalPages + ' 頁';
    $('btn-prev-page').disabled = state.page <= 1;
    $('btn-next-page').disabled = state.page >= state.totalPages;
  }

  // --------------------------------------------------------------------------
  // Delegated Table Events & Optimistic Inline Editing
  // --------------------------------------------------------------------------
  function findRowItem(id) {
    for (var i = 0; i < state.items.length; i++) {
      if (state.items[i].id === id) return state.items[i];
    }
    return null;
  }

  function syncSelectAllCheckbox() {
    var chkAll = $('chk-select-all');
    if (!chkAll) return;
    if (state.items.length === 0) {
      chkAll.checked = false;
      chkAll.indeterminate = false;
      return;
    }
    var count = 0;
    for (var i = 0; i < state.items.length; i++) {
      if (state.selectedIds[state.items[i].id]) count++;
    }
    chkAll.checked = count === state.items.length;
    chkAll.indeterminate = count > 0 && count < state.items.length;
  }

  function updateBatchBar() {
    var ids = Object.keys(state.selectedIds).filter(function (k) { return state.selectedIds[k]; });
    var bar = $('batch-bar');
    if (!bar) return;
    if (ids.length === 0) {
      bar.classList.add('hidden');
    } else {
      bar.classList.remove('hidden');
      $('batch-selected-label').textContent = '已選取 ' + ids.length + ' 筆商品';
    }
  }

  async function patchProductInline(id, patchPayload, rollbackFn) {
    try {
      invalidateCachedEtags();
      var res = await apiFetch('/api/products/' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patchPayload)
      });
      var data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '更新失敗');
      }
      loadSummaryAndProducts();
    } catch (err) {
      if (typeof rollbackFn === 'function') rollbackFn();
      showToast(err.message || '更新失敗', true);
    }
  }

  function beginInlineEdit(spanEl, item, field) {
    if (!spanEl || spanEl.querySelector('input')) return;
    var origVal = item[field] == null ? '' : String(item[field]);
    var isNumeric = field !== 'expiryDate';

    var input = document.createElement('input');
    input.type = isNumeric ? 'number' : 'text';
    if (isNumeric) {
      input.min = '0';
      input.step = field === 'stock' ? '1' : '0.01';
    } else {
      input.placeholder = 'YYYY-MM-DD';
    }
    input.className = 'inline-editor' + (isNumeric ? '' : ' wide');
    input.value = origVal;

    spanEl.textContent = '';
    spanEl.appendChild(input);
    input.focus();
    input.select();

    var finished = false;
    function commit(saveChanges) {
      if (finished) return;
      finished = true;
      var raw = input.value.trim();
      if (!saveChanges) {
        spanEl.textContent = field === 'expiryDate' ? (origVal || '未設定') : origVal;
        refreshInventoryNow();
        return;
      }
      if (isNumeric) {
        if (raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0) {
          spanEl.textContent = origVal;
          showToast('請輸入大於或等於 0 的有效數字', true);
          refreshInventoryNow();
          return;
        }
        var num = field === 'stock' ? Math.floor(Number(raw)) : Number(raw);
        if (num === Number(origVal)) {
          spanEl.textContent = origVal;
          refreshInventoryNow();
          return;
        }
        item[field] = num;
        spanEl.textContent = String(num);
        var patch = {};
        patch[field] = num;
        patchProductInline(item.id, patch, function () {
          item[field] = Number(origVal);
          spanEl.textContent = origVal;
        });
      } else {
        if (raw === origVal) {
          spanEl.textContent = origVal || '未設定';
          refreshInventoryNow();
          return;
        }
        item.expiryDate = raw;
        spanEl.textContent = raw || '未設定';
        patchProductInline(item.id, { expiryDate: raw }, function () {
          item.expiryDate = origVal;
          spanEl.textContent = origVal || '未設定';
        });
      }
    }

    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        commit(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        commit(false);
      }
    });
    input.addEventListener('blur', function () {
      commit(true);
    });
  }

  function setupTableDelegation() {
    var tbody = $('inventory-tbody');
    if (!tbody) return;

    tbody.addEventListener('change', function (e) {
      var chk = e.target.closest('.row-check');
      if (!chk) return;
      var tr = chk.closest('tr');
      var id = tr && tr.getAttribute('data-id');
      if (!id) return;
      if (chk.checked) {
        state.selectedIds[id] = true;
        tr.classList.add('selected');
      } else {
        delete state.selectedIds[id];
        tr.classList.remove('selected');
      }
      syncSelectAllCheckbox();
      updateBatchBar();
    });

    tbody.addEventListener('click', function (e) {
      var tr = e.target.closest('tr');
      if (!tr) return;
      var id = tr.getAttribute('data-id');
      var item = findRowItem(id);
      if (!item) return;

      var inlineSpan = e.target.closest('[data-inline]');
      if (inlineSpan) {
        beginInlineEdit(inlineSpan, item, inlineSpan.getAttribute('data-inline'));
        return;
      }

      var actEl = e.target.closest('[data-action]');
      if (!actEl) return;
      var action = actEl.getAttribute('data-action');
      if (action === 'stock-inc' || action === 'stock-dec') {
        var delta = action === 'stock-inc' ? 1 : -1;
        var prevStock = item.stock;
        var nextStock = Math.max(0, prevStock + delta);
        if (nextStock === prevStock) return;
        item.stock = nextStock;
        var stockSpan = tr.querySelector('[data-inline="stock"]');
        if (stockSpan) stockSpan.textContent = String(nextStock);
        patchProductInline(id, { stockDelta: delta }, function () {
          item.stock = prevStock;
          if (stockSpan) stockSpan.textContent = String(prevStock);
        });
      } else if (action === 'detail') {
        openEditDrawer(id);
      } else if (action === 'delete') {
        confirmDeleteProduct(item);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Product Detail Drawer & 10-Slot Photo Manager
  // --------------------------------------------------------------------------
  async function openEditDrawer(id) {
    try {
      var res = await apiFetch('/api/admin/products/' + encodeURIComponent(id));
      var data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '讀取商品詳情失敗');
      }
      var p = data.product;
      state.drawerMode = 'edit';
      state.drawerProductId = p.id;
      state.drawerProduct = p;

      $('drawer-title').textContent = '編輯商品與相片';
      $('drawer-meta-line').textContent = 'ID: ' + p.id + ' · 更新於 ' + formatTime(p.updatedAt);
      $('drawer-cv-badge').textContent =
        '視覺特徵 ' + (p.descriptorCount || 0) + ' · 神經向量 ' + (p.neuralCount || 0);

      $('edit-id').value = p.id || '';
      $('edit-name').value = p.name || '';
      $('edit-sku').value = p.sku || '';
      $('edit-barcode').value = p.barcode || '';
      $('edit-category').value = p.category || '';
      $('edit-location').value = p.location || '';
      $('edit-price').value = p.price != null ? p.price : 0;
      $('edit-cost').value = p.cost != null ? p.cost : 0;
      $('edit-stock').value = p.stock != null ? p.stock : 0;
      $('edit-min-stock').value = p.minStock != null ? p.minStock : 5;
      $('edit-unit').value = p.unit || '件';
      $('edit-expiry').value = p.expiryDate || '';
      $('edit-spec').value = p.spec || '';

      $('btn-drawer-delete').classList.remove('hidden');
      $('drawer-new-photo-note').classList.add('hidden');
      $('drawer-photo-grid').classList.remove('hidden');
      renderDrawerPhotoGrid(p);

      $('product-drawer-backdrop').classList.remove('hidden');
    } catch (err) {
      if (err && err.message !== '需要管理員登入驗證') {
        showToast(err.message || '開啟詳情失敗', true);
      }
    }
  }

  function closeDrawer(options) {
    var backdrop = $('product-drawer-backdrop');
    var wasOpen = backdrop && !backdrop.classList.contains('hidden');
    if (backdrop) backdrop.classList.add('hidden');
    var shouldRefresh = !(options && options.refresh === false);
    if (wasOpen && shouldRefresh) {
      refreshInventoryNow();
    }
  }

  function renderDrawerPhotoGrid(p) {
    var grid = $('drawer-photo-grid');
    if (!grid) return;
    var fullSlots = Array.isArray(p.photoFullSlots) ? p.photoFullSlots : [];
    var thumbSlots = Array.isArray(p.photoSlots) ? p.photoSlots : [];
    var html = [];

    for (var i = 0; i < 10; i++) {
      var fullSrc = safeImgSrc(fullSlots[i] || thumbSlots[i] || '');
      var thumbSrc = safeImgSrc(thumbSlots[i] || fullSlots[i] || '');
      if (thumbSrc) {
        html.push(
          '<div class="photo-slot" data-slot="' + i + '">' +
            '<span class="slot-num">' + (i + 1) + '</span>' +
            '<img src="' + escapeHtml(thumbSrc) + '" data-full="' + escapeHtml(fullSrc) + '" class="slot-img" alt="第 ' + (i + 1) + ' 張相片" />' +
            '<div class="slot-controls">' +
              '<button type="button" class="slot-btn" data-slot-act="upload" data-slot="' + i + '">更換</button>' +
              '<button type="button" class="slot-btn del" data-slot-act="remove" data-slot="' + i + '">刪除</button>' +
            '</div>' +
          '</div>'
        );
      } else {
        html.push(
          '<div class="photo-slot empty" data-slot-act="upload" data-slot="' + i + '" title="點擊上傳第 ' + (i + 1) + ' 張相片">' +
            '<span class="slot-num">' + (i + 1) + '</span>' +
            '<span class="slot-empty-label">+ 上傳</span>' +
          '</div>'
        );
      }
    }
    grid.innerHTML = html.join('');
  }

  function resizeImageForSlot(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('讀取圖片檔案失敗')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('無法解析此圖片格式')); };
        img.onload = function () {
          try {
            var maxFull = 960;
            var scale = Math.min(1, maxFull / Math.max(img.width || 1, img.height || 1));
            var fw = Math.max(1, Math.round(img.width * scale));
            var fh = Math.max(1, Math.round(img.height * scale));
            var fullCanvas = document.createElement('canvas');
            fullCanvas.width = fw;
            fullCanvas.height = fh;
            fullCanvas.getContext('2d').drawImage(img, 0, 0, fw, fh);

            var fullDataUrl = fullCanvas.toDataURL('image/webp', 0.84);
            if (fullDataUrl.indexOf('data:image/webp') !== 0) {
              fullDataUrl = fullCanvas.toDataURL('image/jpeg', 0.86);
            }

            var thumbCanvas = document.createElement('canvas');
            thumbCanvas.width = 128;
            thumbCanvas.height = 128;
            var tctx = thumbCanvas.getContext('2d');
            var side = Math.min(img.width, img.height);
            var sx = Math.max(0, Math.floor((img.width - side) / 2));
            var sy = Math.max(0, Math.floor((img.height - side) / 2));
            tctx.drawImage(img, sx, sy, side, side, 0, 0, 128, 128);
            var thumbDataUrl = thumbCanvas.toDataURL('image/webp', 0.65);
            if (thumbDataUrl.indexOf('data:image/webp') !== 0) {
              thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);
            }

            resolve({ fullDataUrl: fullDataUrl, thumbDataUrl: thumbDataUrl });
          } catch (err) {
            reject(err);
          }
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function saveDrawerProduct() {
    var name = $('edit-name').value.trim();
    if (!name) {
      showToast('商品名稱為必填', true);
      $('edit-name').focus();
      return;
    }

    var payload = {
      name: name,
      sku: $('edit-sku').value.trim(),
      barcode: $('edit-barcode').value.trim(),
      category: $('edit-category').value.trim() || '一般商品',
      location: $('edit-location').value.trim() || 'A-01',
      price: Math.max(0, Number($('edit-price').value) || 0),
      cost: Math.max(0, Number($('edit-cost').value) || 0),
      stock: Math.max(0, Math.floor(Number($('edit-stock').value) || 0)),
      minStock: Math.max(0, Math.floor(Number($('edit-min-stock').value) || 0)),
      unit: $('edit-unit').value.trim() || '件',
      expiryDate: $('edit-expiry').value.trim(),
      spec: $('edit-spec').value.trim()
    };

    try {
      invalidateCachedEtags();
      var res;
      if (state.drawerMode === 'edit' && state.drawerProductId) {
        res = await apiFetch('/api/products/' + encodeURIComponent(state.drawerProductId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
      } else {
        if (!payload.sku) delete payload.sku;
        res = await apiFetch('/api/products', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
      }
      var data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '儲存商品失敗');
      }
      showToast(state.drawerMode === 'edit' ? '已儲存商品變更' : '已新增商品：「' + name + '」');
      closeDrawer({ refresh: false });
      refreshInventoryNow();
    } catch (err) {
      if (err && err.message !== '需要管理員登入驗證') {
        showToast(err.message || '儲存失敗', true);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Modals (Confirmation & Batch Prompts + Lightbox)
  // --------------------------------------------------------------------------
  function openActionModal(cfg) {
    $('action-modal-title').textContent = cfg.title || '確認操作';
    $('action-modal-desc').textContent = cfg.desc || '';
    var confirmBtn = $('btn-action-confirm');
    confirmBtn.textContent = cfg.confirmLabel || '確定';
    confirmBtn.className = 'btn btn-sm ' + (cfg.danger ? 'btn-danger' : 'btn-primary');

    var wrap = $('action-modal-input-wrap');
    var input = $('action-modal-input');
    if (cfg.showInput) {
      wrap.classList.remove('hidden');
      $('action-modal-input-label').textContent = cfg.inputLabel || '輸入內容';
      input.type = cfg.inputType || 'text';
      input.value = cfg.defaultValue != null ? String(cfg.defaultValue) : '';
      input.placeholder = cfg.placeholder || '';
    } else {
      wrap.classList.add('hidden');
    }

    activeActionCallback = cfg.onConfirm;
    $('action-modal').classList.remove('hidden');
    if (cfg.showInput) {
      setTimeout(function () { input.focus(); input.select(); }, 30);
    }
  }

  function closeActionModal() {
    $('action-modal').classList.add('hidden');
    activeActionCallback = null;
  }

  function confirmDeleteProduct(item) {
    openActionModal({
      title: '確認刪除商品',
      desc: '確定要永久刪除「' + item.name + '」嗎？此動作無法直接復原。',
      confirmLabel: '確認刪除',
      danger: true,
      onConfirm: async function () {
        invalidateCachedEtags();
        var res = await apiFetch('/api/products/' + encodeURIComponent(item.id), {
          method: 'DELETE'
        });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '刪除失敗');
        delete state.selectedIds[item.id];
        if (state.drawerProductId === item.id) closeDrawer({ refresh: false });
        showToast('已刪除「' + item.name + '」');
        refreshInventoryNow();
      }
    });
  }

  function runBatchAction(action) {
    var ids = Object.keys(state.selectedIds).filter(function (k) { return state.selectedIds[k]; });
    if (ids.length === 0) return;

    if (action === 'delete') {
      openActionModal({
        title: '批次刪除商品',
        desc: '確定要刪除選取的 ' + ids.length + ' 筆商品嗎？',
        confirmLabel: '確認批次刪除',
        danger: true,
        onConfirm: async function () {
          await submitBatchPatch(ids, 'delete', null);
          state.selectedIds = {};
        }
      });
      return;
    }

    var meta = {
      adjust_stock: {
        title: '批次加減庫存',
        desc: '針對選取的 ' + ids.length + ' 筆商品增減庫存（可輸入正數或負數，例如 +10 或 -2）。',
        label: '增減數量',
        type: 'number',
        def: '10'
      },
      set_stock: {
        title: '批次指定庫存',
        desc: '將選取的 ' + ids.length + ' 筆商品庫存統一設為指定數量。',
        label: '新庫存數量',
        type: 'number',
        def: '0'
      },
      set_min_stock: {
        title: '批次設定安全庫存',
        desc: '將選取的 ' + ids.length + ' 筆商品安全庫存預警線設為指定值。',
        label: '安全庫存門檻',
        type: 'number',
        def: '5'
      },
      set_category: {
        title: '批次變更類別',
        desc: '將選取的 ' + ids.length + ' 筆商品歸類為指定類別名稱。',
        label: '新類別名稱',
        type: 'text',
        def: '一般商品'
      }
    }[action];

    openActionModal({
      title: meta.title,
      desc: meta.desc,
      showInput: true,
      inputLabel: meta.label,
      inputType: meta.type,
      defaultValue: meta.def,
      onConfirm: async function (val) {
        if (meta.type === 'number') {
          if (val === '' || !Number.isFinite(Number(val))) {
            throw new Error('請輸入有效數字');
          }
          await submitBatchPatch(ids, action, Number(val));
        } else {
          await submitBatchPatch(ids, action, val.trim() || '一般商品');
        }
      }
    });
  }

  async function submitBatchPatch(ids, action, value) {
    invalidateCachedEtags();
    var res = await apiFetch('/api/admin/products/batch', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ids, action: action, value: value })
    });
    var data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || '批次操作失敗');
    }
    showToast('已批次更新 ' + (data.affectedCount || ids.length) + ' 筆商品');
    loadSummaryAndProducts();
  }

  function openLightbox(src, caption) {
    if (!src) return;
    $('lightbox-img').src = src;
    $('lightbox-caption').textContent = caption || '';
    $('lightbox-modal').classList.remove('hidden');
  }

  function closeLightbox() {
    $('lightbox-modal').classList.add('hidden');
    $('lightbox-img').src = '';
  }

  // --------------------------------------------------------------------------
  // CSV / JSON Backup & Google Drive Sync
  // --------------------------------------------------------------------------
  async function loadGDriveStatus() {
    try {
      var res = await apiFetch('/api/admin/gdrive/status');
      if (!res.ok) return;
      var data = await res.json();
      renderGDriveStatus(data.gdrive);
    } catch (_) {}
  }

  function renderGDriveStatus(gd) {
    if (!gd) return;
    var badge = $('gdrive-badge');
    if (gd.syncing) {
      badge.className = 'badge info';
      badge.textContent = '同步進行中…';
    } else if (gd.configured) {
      badge.className = 'badge ok';
      badge.textContent = '已就緒';
    } else {
      badge.className = 'badge warn';
      badge.textContent = '尚未設定金鑰';
    }

    $('gd-principal').textContent = gd.principal || '未設定憑證';
    $('gd-target').textContent =
      (gd.backupFileName || '即庫系統-資料庫備份.json.gz') +
      (gd.folderId ? ' (資料夾 ' + gd.folderId.slice(0, 8) + '…)' : '');

    if (gd.lastSyncAt) {
      var dirLabel = gd.lastSyncDirection === 'pull' ? '雲端還原' : '上傳備份';
      $('gd-last-sync').textContent = formatTime(gd.lastSyncAt) + ' (' + dirLabel + ')';
      $('gd-sync-meta').textContent =
        formatBytes(gd.lastSyncBytes) +
        ' · ' + gd.lastSyncDurationMs + ' ms' +
        (gd.dirty ? ' · 有新異動待備份' : ' · 已同步最新狀態');
    } else {
      $('gd-last-sync').textContent = '尚無同步紀錄';
      $('gd-sync-meta').textContent = gd.dirty ? '目前本機有尚未備份的異動' : '尚無資料';
    }

    var errBanner = $('gd-error-banner');
    if (gd.lastError) {
      errBanner.textContent = gd.lastError;
      errBanner.classList.remove('hidden');
    } else {
      errBanner.classList.add('hidden');
    }

    var folderLink = $('link-gdrive-folder');
    if (gd.folderUrl) {
      folderLink.href = gd.folderUrl;
      folderLink.classList.remove('hidden');
    } else {
      folderLink.classList.add('hidden');
    }

    $('gd-cfg-folder-id').value = gd.folderId || '';
    $('gd-cfg-file-id').value = gd.backupFileId || '';
    $('gd-cfg-filename').value = gd.backupFileName || '即庫系統-資料庫備份.json.gz';
    $('gd-cfg-interval').value = String(gd.autoSyncIntervalSec || 0);
  }

  function downloadFile(url) {
    var a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  // --------------------------------------------------------------------------
  // Telemetry & Media Garbage Collection
  // --------------------------------------------------------------------------
  async function loadTelemetry() {
    try {
      var res = await apiFetch('/api/admin/telemetry');
      if (!res.ok) return;
      var t = await res.json();
      if (!t.ok) return;

      var rss = t.memory ? t.memory.rssMB : 0;
      $('tel-rss').textContent = rss + ' MB';
      $('tel-rss-bar').style.width = Math.min(100, Math.round((rss / 256) * 100)) + '%';
      $('tel-heap').textContent =
        (t.memory ? t.memory.heapUsedMB : 0) + ' / ' + (t.memory ? t.memory.heapTotalMB : 0) + ' MB';
      $('tel-lag').textContent = (t.eventLoopLagMs != null ? t.eventLoopLagMs : 0) + ' ms';
      $('tel-runtime').textContent =
        t.nodeVersion + ' (' + t.platform + '/' + t.arch + ') · 已運行 ' + t.uptimeSec + ' 秒';

      $('tel-p50').textContent = (t.latency ? t.latency.p50Ms : 0) + ' ms';
      $('tel-p95').textContent = (t.latency ? t.latency.p95Ms : 0) + ' ms';
      $('tel-hit-rate').textContent = (t.cache ? t.cache.hitRate : 0) + ' %';
      $('tel-req-rev').textContent =
        (t.latency ? t.latency.totalRequests : 0) + ' 次 · Rev #' + (t.cache ? t.cache.indexRevision : 0);

      if (t.storage) {
        $('tel-store-bytes').textContent = formatBytes(t.storage.storeFileBytes);
        $('tel-media-stats').textContent =
          (t.storage.mediaFileCount || 0) + ' 檔 / ' + formatBytes(t.storage.mediaTotalBytes);
        $('tel-counts').textContent =
          (t.storage.productCount || 0) + ' 商品 / ' + (t.storage.orderCount || 0) + ' 訂單';
        $('tel-data-dir').textContent = t.storage.dataDir || '--';
        $('tel-data-dir').title = t.storage.dataDir || '';
      }

      $('tel-clients-count').textContent = String(t.connectedClients || 0);
      var nodes = Array.isArray(t.deviceNodes) ? t.deviceNodes : [];
      var dTbody = $('devices-tbody');
      if (nodes.length === 0) {
        dTbody.innerHTML = '<tr><td colspan="4" class="muted-cell">目前尚無其他即時連線節點</td></tr>';
      } else {
        dTbody.innerHTML = nodes
          .map(function (n) {
            return (
              '<tr>' +
              '<td class="mono">' + escapeHtml(n.id) + '</td>' +
              '<td>' + escapeHtml(n.deviceType || 'Unknown') + '</td>' +
              '<td class="mono">' + escapeHtml(formatTime(n.connectedAt)) + '</td>' +
              '<td class="mono">' + escapeHtml(formatTime(n.lastSeen)) + '</td>' +
              '</tr>'
            );
          })
          .join('');
      }
    } catch (_) {}
  }

  // --------------------------------------------------------------------------
  // Real-Time SSE Connection (Coalesced Refresh)
  // --------------------------------------------------------------------------
  function scheduleCoalescedRefresh() {
    invalidateCachedEtags();
    if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
    sseRefreshTimer = setTimeout(function () {
      sseRefreshTimer = null;
      if (state.activeView === 'inventory') {
        loadSummaryAndProducts();
      } else if (state.activeView === 'sync') {
        loadGDriveStatus();
      } else if (state.activeView === 'telemetry') {
        loadTelemetry();
      }
    }, 80);
  }

  function applySseCategories(ev) {
    if (!ev || !ev.data) return null;
    try {
      var parsed = JSON.parse(ev.data);
      if (parsed && parsed.payload && Array.isArray(parsed.payload.categories)) {
        renderCategoryOptions(parsed.payload.categories);
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function setSseUiState(online, label) {
    var pill = $('sse-pill');
    var txt = $('sse-label');
    if (pill) {
      pill.classList.toggle('online', Boolean(online));
      pill.classList.toggle('offline', !online);
    }
    if (txt) txt.textContent = label;
  }

  function connectBroadcastChannel() {
    if (typeof BroadcastChannel === 'undefined' || peerChannel) return;
    try {
      peerChannel = new BroadcastChannel('vision_pos_edge_sync');
      peerChannel.onmessage = function (ev) {
        if (ev.data && ev.data.type === 'state_updated' && state.auth.authenticated) {
          scheduleCoalescedRefresh();
        }
      };
    } catch (_) {
      peerChannel = null;
    }
  }

  function connectSSE() {
    if (typeof EventSource === 'undefined') return;
    if (sseSource) {
      try { sseSource.close(); } catch (_) {}
      sseSource = null;
    }
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }

    try {
      var es = new EventSource('/api/events?deviceType=Admin-Web&lite=1');
      sseSource = es;

      es.onopen = function () {
        sseBackoffMs = 1500;
        setSseUiState(true, '即時同步中');
      };

      es.addEventListener('init', function (ev) {
        sseBackoffMs = 1500;
        setSseUiState(true, '即時同步中');
        applySseCategories(ev);
      });

      var onMutateEvent = function (ev) {
        setSseUiState(true, '即時同步中');
        applySseCategories(ev);
        scheduleCoalescedRefresh();
      };
      es.addEventListener('product_upserted', onMutateEvent);
      es.addEventListener('product_deleted', onMutateEvent);
      es.addEventListener('products_synced', onMutateEvent);
      es.addEventListener('checkout_completed', onMutateEvent);

      es.addEventListener('devices_updated', function () {
        setSseUiState(true, '即時同步中');
        if (state.activeView === 'telemetry') loadTelemetry();
      });

      es.addEventListener('gdrive_status', function (ev) {
        try {
          var parsed = JSON.parse(ev.data);
          if (parsed && parsed.payload && parsed.payload.gdrive) {
            renderGDriveStatus(parsed.payload.gdrive);
          }
        } catch (_) {}
      });

      es.onerror = function () {
        if (sseSource !== es) return;
        try { es.close(); } catch (_) {}
        sseSource = null;
        setSseUiState(false, '離線重連中');
        if (document.hidden || sseReconnectTimer) return;
        var waitMs = sseBackoffMs;
        sseBackoffMs = Math.min(30000, Math.round(sseBackoffMs * 1.8));
        sseReconnectTimer = setTimeout(function () {
          sseReconnectTimer = null;
          if (!document.hidden && state.auth.authenticated) connectSSE();
        }, waitMs);
      };
    } catch (_) {
      setSseUiState(false, '未連線');
    }
  }

  // --------------------------------------------------------------------------
  // Bind UI Listeners
  // --------------------------------------------------------------------------
  function bindEvents() {
    // Tabs
    var tabs = document.querySelectorAll('.nav-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].addEventListener('click', function () {
        switchView(this.getAttribute('data-view'));
      });
    }

    // KPI Cards quick filter
    $('kpi-strip').addEventListener('click', function (e) {
      var card = e.target.closest('.kpi-card');
      if (!card) return;
      var targetFilter = card.getAttribute('data-filter') || 'all';
      if (state.filter === targetFilter && card.id !== 'kpi-card-all' && card.id !== 'kpi-card-cost' && card.id !== 'kpi-card-value') {
        targetFilter = 'all';
      }
      state.filter = targetFilter;
      state.page = 1;
      $('filter-status').value = targetFilter;
      syncKpiActiveCards();
      refreshInventoryNow();
    });

    // Search & Filters
    var isSearchComposing = false;
    function applySearchQueryNow(rawVal) {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      var trimmed = String(rawVal == null ? '' : rawVal).trim();
      state.q = trimmed;
      state.page = 1;
      refreshInventoryNow();
    }

    var searchInputEl = $('search-input');
    searchInputEl.addEventListener('compositionstart', function () {
      isSearchComposing = true;
    });

    searchInputEl.addEventListener('compositionend', function () {
      isSearchComposing = false;
      $('btn-clear-search').classList.toggle('hidden', !this.value);
      applySearchQueryNow(this.value);
    });

    searchInputEl.addEventListener('input', function () {
      var val = this.value;
      $('btn-clear-search').classList.toggle('hidden', !val);
      if (isSearchComposing) return;
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(function () {
        applySearchQueryNow(val);
      }, 45);
    });

    searchInputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !isSearchComposing) {
        e.preventDefault();
        applySearchQueryNow(this.value);
      }
    });

    $('btn-clear-search').addEventListener('click', function () {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      isSearchComposing = false;
      searchInputEl.value = '';
      this.classList.add('hidden');
      state.q = '';
      state.page = 1;
      refreshInventoryNow();
      searchInputEl.focus();
    });

    $('filter-category').addEventListener('change', function () {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      state.category = this.value || 'all';
      state.q = (searchInputEl.value || '').trim();
      state.page = 1;
      refreshInventoryNow();
    });

    $('filter-status').addEventListener('change', function () {
      state.filter = this.value || 'all';
      state.page = 1;
      syncKpiActiveCards();
      refreshInventoryNow();
    });

    $('sort-select').addEventListener('change', function () {
      state.sort = this.value || 'name_asc';
      state.page = 1;
      refreshInventoryNow();
    });

    $('btn-prev-page').addEventListener('click', function () {
      if (state.page > 1) {
        state.page--;
        refreshInventoryNow();
      }
    });

    $('btn-next-page').addEventListener('click', function () {
      if (state.page < state.totalPages) {
        state.page++;
        refreshInventoryNow();
      }
    });

    // Select all
    $('chk-select-all').addEventListener('change', function () {
      var check = this.checked;
      for (var j = 0; j < state.items.length; j++) {
        var id = state.items[j].id;
        if (check) state.selectedIds[id] = true;
        else delete state.selectedIds[id];
      }
      renderInventoryTable();
    });

    // Batch actions
    $('btn-batch-adjust').addEventListener('click', function () { runBatchAction('adjust_stock'); });
    $('btn-batch-set-stock').addEventListener('click', function () { runBatchAction('set_stock'); });
    $('btn-batch-set-min').addEventListener('click', function () { runBatchAction('set_min_stock'); });
    $('btn-batch-category').addEventListener('click', function () { runBatchAction('set_category'); });
    $('btn-batch-delete').addEventListener('click', function () { runBatchAction('delete'); });
    $('btn-batch-clear').addEventListener('click', function () {
      state.selectedIds = {};
      renderInventoryTable();
    });

    // Drawer
    $('btn-close-drawer').addEventListener('click', function () { closeDrawer(); });
    $('btn-drawer-cancel').addEventListener('click', function () { closeDrawer(); });
    $('product-drawer-backdrop').addEventListener('click', function (e) {
      if (e.target === this) closeDrawer();
    });
    $('drawer-product-form').addEventListener('submit', function (e) {
      e.preventDefault();
      saveDrawerProduct();
    });
    $('btn-drawer-save').addEventListener('click', saveDrawerProduct);
    $('btn-drawer-delete').addEventListener('click', function () {
      if (state.drawerProduct) confirmDeleteProduct(state.drawerProduct);
    });

    // 10-slot photo grid actions
    $('drawer-photo-grid').addEventListener('click', async function (e) {
      var actBtn = e.target.closest('[data-slot-act]');
      if (actBtn) {
        var act = actBtn.getAttribute('data-slot-act');
        var slot = Number(actBtn.getAttribute('data-slot'));
        if (act === 'upload') {
          state.pendingUploadSlot = slot;
          var fileInp = $('slot-file-input');
          fileInp.value = '';
          fileInp.click();
        } else if (act === 'remove' && state.drawerProductId) {
          try {
            invalidateCachedEtags();
            var res = await apiFetch(
              '/api/admin/products/' + encodeURIComponent(state.drawerProductId) + '/photos/' + slot,
              { method: 'DELETE' }
            );
            var data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || '刪除相片失敗');
            state.drawerProduct = data.product;
            renderDrawerPhotoGrid(data.product);
            loadSummaryAndProducts();
            showToast('已清除第 ' + (slot + 1) + ' 號相片槽位');
          } catch (err) {
            showToast(err.message || '刪除相片失敗', true);
          }
        }
        return;
      }

      var img = e.target.closest('.slot-img');
      if (img) {
        openLightbox(img.getAttribute('data-full') || img.src, img.alt);
      }
    });

    $('slot-file-input').addEventListener('change', async function () {
      var file = this.files && this.files[0];
      if (!file || state.drawerProductId == null || state.pendingUploadSlot < 0) return;
      var slot = state.pendingUploadSlot;
      try {
        var imgs = await resizeImageForSlot(file);
        invalidateCachedEtags();
        var res = await apiFetch(
          '/api/admin/products/' + encodeURIComponent(state.drawerProductId) + '/photos',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slotIndex: slot,
              fullDataUrl: imgs.fullDataUrl,
              thumbDataUrl: imgs.thumbDataUrl
            })
          }
        );
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '上傳相片失敗');
        state.drawerProduct = data.product;
        renderDrawerPhotoGrid(data.product);
        loadSummaryAndProducts();
        showToast('第 ' + (slot + 1) + ' 號相片已外置壓縮並儲存');
      } catch (err) {
        showToast(err.message || '上傳相片失敗', true);
      }
    });

    // CSV & JSON Backup / Restore
    $('btn-export-products-csv').addEventListener('click', function () {
      downloadFile('/api/admin/products/export.csv');
    });
    $('btn-export-orders-csv').addEventListener('click', function () {
      downloadFile('/api/orders/export');
    });
    $('btn-download-csv-template').addEventListener('click', function () {
      var tpl = '\uFEFF商品編號(SKU),條碼,品名,類別,售價,成本,存量,安全庫存,單位,儲位,效期,備註\r\n' +
                'SKU-0101,4710000000012,範例綠茶,飲品,35,18,24,6,瓶,A-01,2027-06-30,無糖 600ml\r\n';
      var blob = new Blob([tpl], { type: 'text/csv;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      downloadFile(url);
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    });

    $('btn-import-csv').addEventListener('click', async function () {
      var inp = $('csv-file-input');
      var file = inp.files && inp.files[0];
      if (!file) {
        showToast('請先選擇要匯入的 .csv 檔案', true);
        return;
      }
      var btn = this;
      btn.disabled = true;
      try {
        var csvText = await file.text();
        invalidateCachedEtags();
        var res = await apiFetch('/api/admin/products/import.csv', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csv: csvText })
        });
        var data = await res.json();
        var box = $('csv-import-result');
        box.classList.remove('hidden');
        if (!res.ok || !data.ok) {
          box.textContent = '匯入失敗：' + (data.error || '格式錯誤');
          showToast(data.error || 'CSV 匯入失敗', true);
          return;
        }
        var msg = '完成匯入：新增 ' + data.created + ' 筆、更新 ' + data.updated + ' 筆、略過 ' + data.skipped + ' 筆。';
        if (Array.isArray(data.errors) && data.errors.length > 0) {
          msg += ' 錯誤列：' + data.errors.slice(0, 5).map(function (er) {
            return '第' + er.row + '列(' + er.error + ')';
          }).join('、');
        }
        box.textContent = msg;
        showToast('CSV 匯入完成');
        loadSummaryAndProducts();
      } catch (err) {
        showToast(err.message || '匯入失敗', true);
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-download-json-backup').addEventListener('click', function () {
      downloadFile('/api/backup');
    });

    $('btn-restore-json').addEventListener('click', function () {
      var file = $('json-restore-input').files && $('json-restore-input').files[0];
      if (!file) {
        showToast('請先選擇 .json 備份檔案', true);
        return;
      }
      openActionModal({
        title: '確認從 JSON 備份還原資料庫',
        desc: '這將會以「' + file.name + '」的內容覆寫目前的全部商品與訂單資料，是否繼續？',
        confirmLabel: '確認還原覆寫',
        danger: true,
        onConfirm: async function () {
          var raw = await file.text();
          var parsed = JSON.parse(raw);
          invalidateCachedEtags();
          var res = await apiFetch('/api/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(parsed)
          });
          var data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || '還原失敗');
          var box = $('json-restore-result');
          box.classList.remove('hidden');
          box.textContent = '還原成功：共還原 ' + data.restoredProducts + ' 筆商品與 ' + data.restoredOrders + ' 筆訂單。';
          showToast('JSON 資料庫還原完成');
          loadSummaryAndProducts();
        }
      });
    });

    // Google Drive Actions
    $('btn-toggle-gdrive-config').addEventListener('click', function () {
      $('gdrive-config-form').classList.toggle('hidden');
    });

    $('gdrive-config-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      var payload = {
        folderId: $('gd-cfg-folder-id').value.trim(),
        backupFileId: $('gd-cfg-file-id').value.trim(),
        backupFileName: $('gd-cfg-filename').value.trim(),
        autoSyncIntervalSec: Number($('gd-cfg-interval').value || 0)
      };
      var saRaw = $('gd-cfg-sa-json').value.trim();
      if (saRaw) payload.serviceAccountJson = saRaw;

      try {
        var res = await apiFetch('/api/admin/gdrive/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '儲存設定失敗');
        $('gd-cfg-sa-json').value = '';
        renderGDriveStatus(data.gdrive);
        showToast('Google Drive 同步設定已儲存');
      } catch (err) {
        showToast(err.message || '儲存設定失敗', true);
      }
    });

    $('btn-gdrive-clear-creds').addEventListener('click', function () {
      openActionModal({
        title: '清除已儲存的 Google Drive 金鑰',
        desc: '將刪除本機 gdrive-config.json 內儲存的服務帳戶金鑰（環境變數設定不受影響）。',
        confirmLabel: '確認清除',
        danger: true,
        onConfirm: async function () {
          var res = await apiFetch('/api/admin/gdrive/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clearCredentials: true })
          });
          var data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || '清除失敗');
          renderGDriveStatus(data.gdrive);
          showToast('已清除本機儲存的雲端金鑰');
        }
      });
    });

    $('btn-gdrive-push').addEventListener('click', async function () {
      var btn = this;
      btn.disabled = true;
      try {
        var res = await apiFetch('/api/admin/gdrive/push', { method: 'POST' });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '雲端備份失敗');
        renderGDriveStatus(data.status);
        showToast('已備份至 Google Drive (' + formatBytes(data.bytes) + ' · ' + data.durationMs + ' ms)');
      } catch (err) {
        showToast(err.message || '雲端備份失敗', true);
        loadGDriveStatus();
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-gdrive-pull').addEventListener('click', function () {
      openActionModal({
        title: '確認從 Google Drive 還原資料庫',
        desc: '系統將從雲端下載最新備份檔並覆寫目前本機資料庫與外置圖檔，是否確定？',
        confirmLabel: '確認還原',
        danger: true,
        onConfirm: async function () {
          invalidateCachedEtags();
          var res = await apiFetch('/api/admin/gdrive/pull', { method: 'POST' });
          var data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || '雲端還原失敗');
          renderGDriveStatus(data.gdrive);
          showToast('已從 Google Drive 還原 ' + data.restoredProducts + ' 筆商品');
          loadSummaryAndProducts();
        }
      });
    });

    // Telemetry & Media GC
    $('btn-refresh-telemetry').addEventListener('click', loadTelemetry);
    $('btn-media-gc').addEventListener('click', async function () {
      try {
        var res = await apiFetch('/api/admin/media/gc', { method: 'POST' });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '清理失敗');
        var box = $('media-gc-result');
        box.classList.remove('hidden');
        box.textContent =
          '清理完成：移除 ' + data.deletedFiles + ' 個孤兒圖檔（釋放 ' + formatBytes(data.freedBytes) +
          '），目前保留 ' + data.remainingFiles + ' 檔。';
        showToast('孤兒圖檔清理完成');
        loadTelemetry();
      } catch (err) {
        showToast(err.message || '清理失敗', true);
      }
    });

    // PIN Login / Logout
    $('pin-login-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      var pin = $('pin-input').value;
      var errEl = $('pin-error-msg');
      errEl.classList.add('hidden');
      try {
        var res = await fetch('/api/admin/auth/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: pin })
        });
        var data = await res.json();
        if (!res.ok || !data.ok) {
          errEl.textContent = data.error || 'PIN 碼錯誤';
          errEl.classList.remove('hidden');
          return;
        }
        hidePinGate();
        state.auth.authenticated = true;
        if (state.auth.pinRequired) $('btn-auth-logout').classList.remove('hidden');
        invalidateCachedEtags();
        connectSSE();
        loadSummaryAndProducts();
        showToast('已解鎖進入管理後台');
      } catch (err) {
        errEl.textContent = err.message || '連線失敗';
        errEl.classList.remove('hidden');
      }
    });

    $('btn-auth-logout').addEventListener('click', async function () {
      await fetch('/api/admin/auth/logout', { method: 'POST', credentials: 'same-origin' });
      state.auth.authenticated = false;
      this.classList.add('hidden');
      showPinGate('已鎖定登出，請重新輸入 PIN 碼');
    });

    // Generic Action Modal & Lightbox
    $('btn-action-cancel').addEventListener('click', closeActionModal);
    $('action-modal-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (typeof activeActionCallback !== 'function') return closeActionModal();
      var cb = activeActionCallback;
      var val = $('action-modal-input').value;
      try {
        await cb(val);
        closeActionModal();
      } catch (err) {
        showToast(err.message || '執行操作失敗', true);
      }
    });

    $('btn-close-lightbox').addEventListener('click', closeLightbox);
    $('lightbox-modal').addEventListener('click', function (e) {
      if (e.target === this) closeLightbox();
    });

    // Global Keyboard Shortcuts ('/' focus search, 'Escape' close overlays)
    document.addEventListener('keydown', function (e) {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement && document.activeElement.tagName) || '')) {
        if (state.activeView === 'inventory' && $('pin-gate-modal').classList.contains('hidden')) {
          e.preventDefault();
          $('search-input').focus();
        }
      } else if (e.key === 'Escape') {
        if (!$('lightbox-modal').classList.contains('hidden')) {
          closeLightbox();
        } else if (!$('action-modal').classList.contains('hidden')) {
          closeActionModal();
        } else if (!$('product-drawer-backdrop').classList.contains('hidden')) {
          closeDrawer();
        }
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.auth.authenticated) {
        if (!sseSource) connectSSE();
        invalidateCachedEtags();
        if (state.activeView === 'inventory') {
          loadSummaryAndProducts();
        } else {
          loadSummary();
        }
      }
    });

    window.addEventListener('pagehide', function () {
      if (peerChannel && typeof peerChannel.close === 'function') {
        try { peerChannel.close(); } catch (_) {}
      }
      peerChannel = null;
    });
  }

  async function init() {
    setupTableDelegation();
    bindEvents();
    var ok = await checkAuthStatus();
    if (ok) {
      connectBroadcastChannel();
      connectSSE();
      await loadSummaryAndProducts();
    }
  }

  init();
})();
