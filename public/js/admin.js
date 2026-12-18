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
    summary: null,
    auth: { pinRequired: false, authenticated: true },
    drawerProductId: null,
    drawerMode: 'edit',
    drawerProduct: null,
    drawerSelectedSlot: 0,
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
  var contextMenuItem = null;
  var contextMenuRowEl = null;
  var slotContextIndex = -1;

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
  function showPinGate() {
    var modal = $('pin-gate-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    var inp = $('pin-input');
    if (inp) {
      inp.value = '';
      inp.classList.remove('pin-invalid');
      setTimeout(function () { inp.focus(); }, 30);
    }
  }

  function hidePinGate() {
    var modal = $('pin-gate-modal');
    if (modal) modal.classList.add('hidden');
    var inp = $('pin-input');
    if (inp) inp.classList.remove('pin-invalid');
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
    closeRowContextMenu();
    closeAllToolbarDropdowns();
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

    var catMenu = $('category-dropdown-menu');
    if (catMenu) {
      var currCat = state.category || 'all';
      var menuHtml =
        '<button type="button" class="sort-menu-item' +
        (currCat === 'all' ? ' active' : '') +
        '" data-category-value="all" role="option" aria-selected="' +
        (currCat === 'all' ? 'true' : 'false') +
        '"><span>全部類別</span></button>';
      for (var m = 0; m < categories.length; m++) {
        var cm = categories[m];
        if (!cm || !cm.name) continue;
        var catEsc = escapeHtml(cm.name);
        var isCurr = cm.name === currCat;
        menuHtml +=
          '<button type="button" class="sort-menu-item' +
          (isCurr ? ' active' : '') +
          '" data-category-value="' +
          catEsc +
          '" role="option" aria-selected="' +
          (isCurr ? 'true' : 'false') +
          '"><span>' +
          catEsc +
          '</span></button>';
      }
      catMenu.innerHTML = menuHtml;
    }
    if (typeof syncCategoryDropdownUI === 'function') syncCategoryDropdownUI();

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

  function renderStockCell(item) {
    var cls = 'cell-val';
    if (item.stockStatus === 'out' || Number(item.stock) <= 0) {
      cls = 'cell-val cell-val-danger';
    } else if (item.stockStatus === 'low') {
      cls = 'cell-val cell-val-warn';
    }
    return '<span class="' + cls + '">' + escapeHtml(String(item.stock)) + '</span>';
  }

  function renderExpiryCell(item) {
    var dateText = item.expiryDate ? escapeHtml(item.expiryDate) : '未設定';
    var dateCls =
      item.expiryStatus === 'soon' || item.expiryStatus === 'expired'
        ? 'cell-val cell-val-warn'
        : 'cell-val';
    var badge = item.expiryStatus === 'expired' ? '<span class="badge danger">已過期</span>' : '';
    return (
      '<span class="' +
      dateCls +
      '">' +
      dateText +
      '</span>' +
      (badge ? '<div class="stock-hint">' + badge + '</div>' : '')
    );
  }

  function renderInventoryTable() {
    closeRowContextMenu();
    var tbody = $('inventory-tbody');
    var emptyEl = $('inventory-empty');
    if (!tbody || !emptyEl) return;

    if (state.items.length === 0) {
      tbody.innerHTML = '';
      emptyEl.classList.remove('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    var html = [];
    for (var i = 0; i < state.items.length; i++) {
      var item = state.items[i];
      var idEsc = escapeHtml(item.id);
      var thumb = safeImgSrc(item.thumbnail);
      var thumbHtml = thumb
        ? '<img src="' + escapeHtml(thumb) + '" alt="" class="prod-thumb" loading="lazy" />'
        : '<div class="prod-thumb-empty">無圖</div>';

      html.push(
        '<tr data-id="' + idEsc + '">' +
          '<td class="col-photo">' + thumbHtml + '</td>' +
          '<td class="col-product"><span class="prod-name">' + escapeHtml(item.name) + '</span></td>' +
          '<td class="col-num"><span class="cell-val">' + escapeHtml(String(item.price)) + '</span></td>' +
          '<td class="col-num"><span class="cell-val">' + escapeHtml(String(item.cost)) + '</span></td>' +
          '<td class="col-stock">' + renderStockCell(item) + '</td>' +
          '<td class="col-expiry">' + renderExpiryCell(item) + '</td>' +
        '</tr>'
      );
    }

    tbody.innerHTML = html.join('');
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
  // Delegated Table Events & Row Right-Click Context Menu
  // --------------------------------------------------------------------------
  function findRowItem(id) {
    for (var i = 0; i < state.items.length; i++) {
      if (state.items[i].id === id) return state.items[i];
    }
    return null;
  }

  function closeRowContextMenu() {
    var menu = $('row-context-menu');
    if (menu) menu.classList.add('hidden');
    if (contextMenuRowEl) {
      contextMenuRowEl.classList.remove('ctx-active');
      contextMenuRowEl = null;
    }
    contextMenuItem = null;
  }

  function openRowContextMenu(item, rowEl, clientX, clientY) {
    var menu = $('row-context-menu');
    if (!menu || !item) return;
    closeRowContextMenu();
    closeAllToolbarDropdowns();
    contextMenuItem = item;
    contextMenuRowEl = rowEl || null;
    if (contextMenuRowEl) contextMenuRowEl.classList.add('ctx-active');

    menu.classList.remove('hidden');
    var pad = 8;
    var menuW = menu.offsetWidth || 152;
    var menuH = menu.offsetHeight || 84;
    var maxX = Math.max(pad, (window.innerWidth || 0) - menuW - pad);
    var maxY = Math.max(pad, (window.innerHeight || 0) - menuH - pad);
    var left = Math.min(Math.max(pad, Number(clientX) || 0), maxX);
    var top = Math.min(Math.max(pad, Number(clientY) || 0), maxY);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function positionDropdownMenu(menu, trigger, fallbackW, fallbackH) {
    var rect = trigger.getBoundingClientRect();
    var pad = 8;
    var menuW = menu.offsetWidth || fallbackW || 112;
    var menuH = menu.offsetHeight || fallbackH || 180;
    var winW = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    var winH = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    var left = Math.max(pad, Math.min(rect.right - menuW, winW - menuW - pad));
    var top = rect.bottom + 6;
    if (winH > 0 && top + menuH > winH - pad && rect.top - menuH - 6 >= pad) {
      top = rect.top - menuH - 6;
    }
    menu.style.left = left + 'px';
    menu.style.top = Math.max(pad, top) + 'px';
  }

  function syncCategoryDropdownUI() {
    var sel = $('filter-category');
    var val = state.category || (sel && sel.value) || 'all';
    if (sel && sel.value !== val) sel.value = val;
    var labelEl = $('category-trigger-label');
    var triggerEl = $('btn-category-trigger');
    var activeLabel = val === 'all' ? '全部類別' : val;
    var menu = $('category-dropdown-menu');
    if (menu && typeof menu.querySelectorAll === 'function') {
      var items = menu.querySelectorAll('.sort-menu-item[data-category-value]');
      for (var i = 0; i < items.length; i++) {
        var itemVal = items[i].getAttribute('data-category-value');
        var isMatch = itemVal === val;
        items[i].classList.toggle('active', isMatch);
        items[i].setAttribute('aria-selected', isMatch ? 'true' : 'false');
        if (isMatch) {
          var textSpan = typeof items[i].querySelector === 'function' ? items[i].querySelector('span') : null;
          if (textSpan && textSpan.textContent) activeLabel = textSpan.textContent;
        }
      }
    } else if (sel && sel.options && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex]) {
      activeLabel = sel.options[sel.selectedIndex].textContent || activeLabel;
    }
    if (labelEl) labelEl.textContent = activeLabel;
    if (triggerEl) triggerEl.classList.toggle('has-filter', val !== 'all');
  }

  function closeCategoryDropdown() {
    var menu = $('category-dropdown-menu');
    if (menu) menu.classList.add('hidden');
    var trigger = $('btn-category-trigger');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }

  function openCategoryDropdown() {
    var menu = $('category-dropdown-menu');
    var trigger = $('btn-category-trigger');
    if (!menu || !trigger) return;
    closeRowContextMenu();
    closeSlotContextMenu();
    closeStatusDropdown();
    closeSortDropdown();
    syncCategoryDropdownUI();
    menu.classList.remove('hidden');
    positionDropdownMenu(menu, trigger, 108, 220);
    trigger.setAttribute('aria-expanded', 'true');
  }

  function syncStatusDropdownUI() {
    var sel = $('filter-status');
    var val = state.filter || (sel && sel.value) || 'all';
    if (sel && sel.value !== val) sel.value = val;
    var labelEl = $('status-trigger-label');
    var triggerEl = $('btn-status-trigger');
    var activeLabel = '全部狀態';
    var menu = $('status-dropdown-menu');
    if (menu && typeof menu.querySelectorAll === 'function') {
      var items = menu.querySelectorAll('.sort-menu-item[data-status-value]');
      for (var i = 0; i < items.length; i++) {
        var itemVal = items[i].getAttribute('data-status-value');
        var isMatch = itemVal === val;
        items[i].classList.toggle('active', isMatch);
        items[i].setAttribute('aria-selected', isMatch ? 'true' : 'false');
        if (isMatch) {
          var textSpan = typeof items[i].querySelector === 'function' ? items[i].querySelector('span') : null;
          if (textSpan && textSpan.textContent) activeLabel = textSpan.textContent;
        }
      }
    } else if (sel && sel.options && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex]) {
      activeLabel = sel.options[sel.selectedIndex].textContent || activeLabel;
    }
    if (labelEl) labelEl.textContent = activeLabel;
    if (triggerEl) triggerEl.classList.toggle('has-filter', val !== 'all');
  }

  function closeStatusDropdown() {
    var menu = $('status-dropdown-menu');
    if (menu) menu.classList.add('hidden');
    var trigger = $('btn-status-trigger');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }

  function openStatusDropdown() {
    var menu = $('status-dropdown-menu');
    var trigger = $('btn-status-trigger');
    if (!menu || !trigger) return;
    closeRowContextMenu();
    closeSlotContextMenu();
    closeCategoryDropdown();
    closeSortDropdown();
    syncStatusDropdownUI();
    menu.classList.remove('hidden');
    positionDropdownMenu(menu, trigger, 108, 160);
    trigger.setAttribute('aria-expanded', 'true');
  }

  function syncSortDropdownUI() {
    var sel = $('sort-select');
    var val = state.sort || (sel && sel.value) || 'name_asc';
    if (sel && sel.value !== val) sel.value = val;
    var labelEl = $('sort-trigger-label');
    var activeLabel = '品名排序';
    var menu = $('sort-dropdown-menu');
    if (menu && typeof menu.querySelectorAll === 'function') {
      var items = menu.querySelectorAll('.sort-menu-item[data-sort-value]');
      for (var i = 0; i < items.length; i++) {
        var itemVal = items[i].getAttribute('data-sort-value');
        var isMatch = itemVal === val;
        items[i].classList.toggle('active', isMatch);
        items[i].setAttribute('aria-selected', isMatch ? 'true' : 'false');
        if (isMatch) {
          var textSpan = typeof items[i].querySelector === 'function' ? items[i].querySelector('span') : null;
          if (textSpan && textSpan.textContent) activeLabel = textSpan.textContent;
        }
      }
    } else if (sel && sel.options && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex]) {
      activeLabel = sel.options[sel.selectedIndex].textContent || activeLabel;
    }
    if (labelEl) labelEl.textContent = activeLabel;
  }

  function closeSortDropdown() {
    var menu = $('sort-dropdown-menu');
    if (menu) menu.classList.add('hidden');
    var trigger = $('btn-sort-trigger');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }

  function openSortDropdown() {
    var menu = $('sort-dropdown-menu');
    var trigger = $('btn-sort-trigger');
    if (!menu || !trigger) return;
    closeRowContextMenu();
    closeSlotContextMenu();
    closeCategoryDropdown();
    closeStatusDropdown();
    syncSortDropdownUI();
    menu.classList.remove('hidden');
    positionDropdownMenu(menu, trigger, 108, 280);
    trigger.setAttribute('aria-expanded', 'true');
  }

  function closeAllToolbarDropdowns() {
    closeCategoryDropdown();
    closeStatusDropdown();
    closeSortDropdown();
  }

  function setupTableDelegation() {
    var tbody = $('inventory-tbody');
    if (!tbody) return;

    tbody.addEventListener('contextmenu', function (e) {
      var targetEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
      var tr = targetEl && typeof targetEl.closest === 'function' ? targetEl.closest('tr[data-id]') : null;
      if (!tr) {
        closeRowContextMenu();
        return;
      }
      var id = tr.getAttribute('data-id');
      var item = findRowItem(id);
      if (!item) {
        closeRowContextMenu();
        return;
      }
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      openRowContextMenu(item, tr, e.clientX, e.clientY);
    });

    var scrollBox = typeof tbody.closest === 'function' ? tbody.closest('.table-scroll') : null;
    if (scrollBox && typeof scrollBox.addEventListener === 'function') {
      scrollBox.addEventListener('scroll', closeRowContextMenu, { passive: true });
    }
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
      state.drawerSelectedSlot = 0;

      var nameInp = $('edit-name');
      if (nameInp && typeof nameInp.closest === 'function') {
        var nameGrp = nameInp.closest('.input-inline-group');
        if (nameGrp) nameGrp.classList.remove('field-invalid');
      }
      var expiryCtrl = getEditExpiryControl();
      if (expiryCtrl.groupEl && expiryCtrl.groupEl.classList) {
        expiryCtrl.groupEl.classList.remove('field-invalid');
      }

      $('edit-id').value = p.id || '';
      $('edit-name').value = p.name || '';
      $('edit-price').value = String(p.price != null ? Math.max(0, Math.floor(Number(p.price) || 0)) : 0);
      $('edit-stock').value = String(p.stock != null ? Math.max(0, Math.floor(Number(p.stock) || 0)) : 0);
      setExpiryControlValue(expiryCtrl, p.expiryDate || '');
      $('edit-expiry-warn-days').value = String(p.expiryWarnDays != null ? Math.max(0, Math.floor(Number(p.expiryWarnDays) || 0)) : 30);
      $('edit-cost').value = String(p.cost != null ? Math.max(0, Math.floor(Number(p.cost) || 0)) : 0);
      $('edit-min-stock').value = String(p.minStock != null ? Math.max(0, Math.floor(Number(p.minStock) || 0)) : 5);
      $('edit-category').value = p.category || '';
      $('edit-spec').value = p.spec || '';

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
    closeSlotContextMenu();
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
    if (!grid || !p) return;
    var fullSlots = Array.isArray(p.photoFullSlots) ? p.photoFullSlots : [];
    var thumbSlots = Array.isArray(p.photoSlots) ? p.photoSlots : [];
    var html = [];

    for (var i = 0; i < 10; i++) {
      var fullSrc = safeImgSrc(fullSlots[i] || thumbSlots[i] || '');
      var thumbSrc = safeImgSrc(thumbSlots[i] || fullSlots[i] || '');
      var focusedCls = state.drawerSelectedSlot === i ? ' focused' : '';
      if (thumbSrc) {
        html.push(
          '<div class="reg-photo-slot has-photo' + focusedCls + '" data-slot-index="' + i + '">' +
            '<img src="' + escapeHtml(thumbSrc) + '" data-full="' + escapeHtml(fullSrc) + '" alt="商品縮圖 ' + (i + 1) + '" />' +
          '</div>'
        );
      } else {
        html.push(
          '<div class="reg-photo-slot' + focusedCls + '" data-slot-index="' + i + '">' +
            '<span class="reg-slot-num">' + (i + 1) + '</span>' +
          '</div>'
        );
      }
    }
    grid.innerHTML = html.join('');
  }

  function closeSlotContextMenu() {
    var menu = $('slot-context-menu');
    if (menu) menu.classList.add('hidden');
    slotContextIndex = -1;
  }

  function openSlotContextMenu(slotIdx, clientX, clientY) {
    var menu = $('slot-context-menu');
    if (!menu || slotIdx < 0 || slotIdx >= 10) return;
    closeSlotContextMenu();
    slotContextIndex = slotIdx;

    menu.classList.remove('hidden');
    var pad = 8;
    var menuW = menu.offsetWidth || 148;
    var menuH = menu.offsetHeight || 84;
    var maxX = Math.max(pad, (window.innerWidth || 0) - menuW - pad);
    var maxY = Math.max(pad, (window.innerHeight || 0) - menuH - pad);
    var left = Math.min(Math.max(pad, Number(clientX) || 0), maxX);
    var top = Math.min(Math.max(pad, Number(clientY) || 0), maxY);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  async function deletePhotoSlot(slot) {
    if (!state.drawerProductId || slot < 0 || slot >= 10) return;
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
  }

  function confirmDeletePhotoSlot(slot) {
    if (slot < 0 || slot >= 10) return;
    openActionModal({
      title: '確認刪除相片',
      desc: '確定要刪除第 ' + (slot + 1) + ' 格相片嗎？',
      confirmLabel: '確認刪除',
      danger: true,
      onConfirm: async function () {
        await deletePhotoSlot(slot);
      }
    });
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

  function sanitizeDigitsOnly(raw) {
    return String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
  }

  function bindDigitsOnlyInput(inputEl) {
    if (!inputEl) return;
    var composing = false;
    function sanitize() {
      var raw = String(inputEl.value || '');
      var clean = sanitizeDigitsOnly(raw);
      if (clean !== raw) {
        inputEl.value = clean;
      }
    }
    inputEl.addEventListener('keydown', function (e) {
      if (!e || composing || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key && e.key.length === 1 && /[^0-9]/.test(e.key)) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
      }
    });
    inputEl.addEventListener('beforeinput', function (e) {
      if (!e || composing || e.isComposing) return;
      if (e.inputType === 'insertText' && typeof e.data === 'string' && /[^0-9]/.test(e.data)) {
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
    var d = sanitizeDigitsOnly(txt).slice(0, 8);
    return {
      y: d.slice(0, 4),
      m: d.slice(4, 6),
      d: d.slice(6, 8)
    };
  }

  function composeExpiryFromParts(y, m, d) {
    var ys = sanitizeDigitsOnly(y).slice(0, 4);
    var ms = sanitizeDigitsOnly(m).slice(0, 2);
    var ds = sanitizeDigitsOnly(d).slice(0, 2);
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
    var d = sanitizeDigitsOnly(raw).slice(0, 8);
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

  function getEditExpiryControl() {
    var hiddenEl = $('edit-expiry');
    var groupEl =
      $('edit-expiry-group') ||
      (hiddenEl && typeof hiddenEl.closest === 'function' ? hiddenEl.closest('.input-inline-group') : null);
    return {
      groupEl: groupEl,
      segmentsEl: $('edit-expiry-segments'),
      yearEl: $('edit-expiry-year'),
      monthEl: $('edit-expiry-month'),
      dayEl: $('edit-expiry-day'),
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
          var digits = sanitizeDigitsOnly(clipText);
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
          var cleaned = sanitizeDigitsOnly(rawVal);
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
          var cleaned = sanitizeDigitsOnly(rawVal);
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
          var cleaned = sanitizeDigitsOnly(seg.value).slice(0, maxLens[idx]);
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

  function parseNumericField(raw) {
    var cleaned = sanitizeDigitsOnly(raw);
    if (!cleaned) return 0;
    var num = Number(cleaned);
    return Number.isFinite(num) ? num : 0;
  }

  async function saveDrawerProduct() {
    var nameInp = $('edit-name');
    var nameGrp = nameInp && typeof nameInp.closest === 'function' ? nameInp.closest('.input-inline-group') : null;
    var name = nameInp ? nameInp.value.trim() : '';
    if (!name) {
      if (nameGrp) nameGrp.classList.add('field-invalid');
      showToast('商品名稱為必填', true);
      if (nameInp) nameInp.focus();
      return;
    }
    if (nameGrp) nameGrp.classList.remove('field-invalid');

    var expiryCtrl = getEditExpiryControl();
    var expiryVal = readExpiryControlValue(expiryCtrl);
    var expCheck = validateExpiryDate(expiryVal);
    if (!expCheck.ok) {
      if (expiryCtrl.groupEl && expiryCtrl.groupEl.classList) {
        expiryCtrl.groupEl.classList.add('field-invalid');
      }
      showToast(expCheck.error, true);
      focusInvalidExpirySegment(expiryCtrl, expCheck);
      return;
    }
    if (expiryCtrl.groupEl && expiryCtrl.groupEl.classList) {
      expiryCtrl.groupEl.classList.remove('field-invalid');
    }

    var payload = {
      name: name,
      category: $('edit-category').value.trim() || '一般商品',
      price: Math.max(0, Math.floor(parseNumericField($('edit-price').value))),
      cost: Math.max(0, Math.floor(parseNumericField($('edit-cost').value))),
      stock: Math.max(0, Math.floor(parseNumericField($('edit-stock').value))),
      minStock: Math.max(0, Math.floor(parseNumericField($('edit-min-stock').value))),
      expiryDate: expiryVal,
      expiryWarnDays: Math.max(0, Math.floor(parseNumericField($('edit-expiry-warn-days').value))),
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
    var titleEl = $('action-modal-title');
    if (cfg.titleHtml) {
      titleEl.innerHTML = cfg.titleHtml;
    } else {
      titleEl.textContent = cfg.title || '確認操作';
    }
    titleEl.classList.toggle('modal-title-centered', Boolean(cfg.centerTitle));

    var descEl = $('action-modal-desc');
    var descText = cfg.desc || '';
    descEl.textContent = descText;
    descEl.classList.toggle('hidden', !descText);

    var actionsEl = $('action-modal-actions');
    if (actionsEl) {
      actionsEl.classList.toggle('between', Boolean(cfg.splitActions));
      actionsEl.classList.toggle('end', !cfg.splitActions);
    }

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
      titleHtml: '確定刪除 <span class="modal-title-danger">' + escapeHtml((item && item.name) || '') + '</span> ？',
      centerTitle: true,
      desc: '',
      confirmLabel: '刪除',
      splitActions: true,
      danger: true,
      onConfirm: async function () {
        invalidateCachedEtags();
        var res = await apiFetch('/api/products/' + encodeURIComponent(item.id), {
          method: 'DELETE'
        });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '刪除失敗');
        if (state.drawerProductId === item.id) closeDrawer({ refresh: false });
        showToast('已刪除「' + item.name + '」');
        refreshInventoryNow();
      }
    });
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
      state.filter = targetFilter;
      state.page = 1;
      $('filter-status').value = targetFilter;
      syncKpiActiveCards();
      if (typeof syncStatusDropdownUI === 'function') syncStatusDropdownUI();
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
      syncCategoryDropdownUI();
      state.q = (searchInputEl.value || '').trim();
      state.page = 1;
      refreshInventoryNow();
    });

    $('filter-status').addEventListener('change', function () {
      state.filter = this.value || 'all';
      syncStatusDropdownUI();
      state.page = 1;
      syncKpiActiveCards();
      refreshInventoryNow();
    });

    $('sort-select').addEventListener('change', function () {
      state.sort = this.value || 'name_asc';
      syncSortDropdownUI();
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

    // Drawer
    $('btn-drawer-cancel').addEventListener('click', function () { closeDrawer(); });
    $('drawer-product-form').addEventListener('submit', function (e) {
      e.preventDefault();
      saveDrawerProduct();
    });
    $('btn-drawer-save').addEventListener('click', saveDrawerProduct);
    $('edit-name').addEventListener('input', function () {
      var grp = typeof this.closest === 'function' ? this.closest('.input-inline-group') : null;
      if (grp && this.value.trim()) grp.classList.remove('field-invalid');
    });
    bindDigitsOnlyInput($('edit-price'));
    bindDigitsOnlyInput($('edit-cost'));
    bindDigitsOnlyInput($('edit-stock'));
    bindDigitsOnlyInput($('edit-min-stock'));
    bindExpiryDateInput(getEditExpiryControl());
    bindDigitsOnlyInput($('edit-expiry-warn-days'));

    // 10-slot photo grid actions (click empty -> upload, double-click -> preview, 500ms long-press or right-click -> replace/delete)
    var photoGrid = $('drawer-photo-grid');
    if (photoGrid) {
      var slotPressTimer = null;
      var slotPressEl = null;
      var slotPressStartX = 0;
      var slotPressStartY = 0;
      var slotLongPressFired = false;
      var slotLastTapTime = 0;
      var slotLastTapIdx = -1;

      function cancelSlotPress() {
        if (slotPressTimer) {
          clearTimeout(slotPressTimer);
          slotPressTimer = null;
        }
        if (slotPressEl) {
          slotPressEl.classList.remove('pressing');
          slotPressEl = null;
        }
      }

      function startSlotPress(slotEl, clientX, clientY) {
        cancelSlotPress();
        slotLongPressFired = false;
        if (!slotEl || !slotEl.classList.contains('has-photo')) return;
        var idx = Number(slotEl.getAttribute('data-slot-index'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= 10) return;
        slotPressStartX = clientX;
        slotPressStartY = clientY;
        slotPressEl = slotEl;
        slotPressEl.classList.add('pressing');
        slotPressTimer = setTimeout(function () {
          slotPressTimer = null;
          slotLongPressFired = true;
          slotLastTapTime = 0;
          slotLastTapIdx = -1;
          if (slotPressEl) slotPressEl.classList.remove('pressing');
          slotPressEl = null;
          confirmDeletePhotoSlot(idx);
        }, 500);
      }

      function moveSlotPress(clientX, clientY) {
        if (!slotPressTimer) return;
        if (Math.abs(clientX - slotPressStartX) > 14 || Math.abs(clientY - slotPressStartY) > 14) {
          cancelSlotPress();
        }
      }

      photoGrid.addEventListener('touchstart', function (e) {
        if (!e || !e.touches || e.touches.length !== 1) return;
        var tEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        var slotEl = tEl && typeof tEl.closest === 'function' ? tEl.closest('.reg-photo-slot[data-slot-index]') : null;
        if (!slotEl) return;
        startSlotPress(slotEl, e.touches[0].clientX, e.touches[0].clientY);
      }, { passive: true });
      photoGrid.addEventListener('touchmove', function (e) {
        if (!slotPressTimer || !e || !e.touches || e.touches.length !== 1) return;
        moveSlotPress(e.touches[0].clientX, e.touches[0].clientY);
      }, { passive: true });
      photoGrid.addEventListener('touchend', cancelSlotPress);
      photoGrid.addEventListener('touchcancel', cancelSlotPress);

      photoGrid.addEventListener('mousedown', function (e) {
        if (!e || e.button !== 0) return;
        var tEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        var slotEl = tEl && typeof tEl.closest === 'function' ? tEl.closest('.reg-photo-slot[data-slot-index]') : null;
        if (!slotEl) return;
        startSlotPress(slotEl, e.clientX, e.clientY);
      });
      photoGrid.addEventListener('mousemove', function (e) {
        if (!slotPressTimer) return;
        moveSlotPress(e.clientX, e.clientY);
      });
      photoGrid.addEventListener('mouseup', cancelSlotPress);
      photoGrid.addEventListener('mouseleave', cancelSlotPress);

      photoGrid.addEventListener('click', function (e) {
        if (slotLongPressFired) {
          slotLongPressFired = false;
          return;
        }
        var tEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        var slotEl = tEl && typeof tEl.closest === 'function' ? tEl.closest('.reg-photo-slot[data-slot-index]') : null;
        if (!slotEl) return;
        var idx = Number(slotEl.getAttribute('data-slot-index'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= 10) return;

        closeSlotContextMenu();
        state.drawerSelectedSlot = idx;
        var allSlots = photoGrid.querySelectorAll('.reg-photo-slot');
        for (var k = 0; k < allSlots.length; k++) {
          allSlots[k].classList.toggle('focused', Number(allSlots[k].getAttribute('data-slot-index')) === idx);
        }

        if (slotEl.classList.contains('has-photo')) {
          var now = Date.now();
          var img = slotEl.querySelector('img');
          if (img && slotLastTapIdx === idx && now - slotLastTapTime <= 320) {
            slotLastTapTime = 0;
            slotLastTapIdx = -1;
            openLightbox(img.getAttribute('data-full') || img.src, img.alt);
          } else {
            slotLastTapTime = now;
            slotLastTapIdx = idx;
          }
        } else {
          slotLastTapTime = 0;
          slotLastTapIdx = -1;
          state.pendingUploadSlot = idx;
          var fileInp = $('slot-file-input');
          if (fileInp) {
            fileInp.value = '';
            fileInp.click();
          }
        }
      });

      photoGrid.addEventListener('contextmenu', function (e) {
        var tEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        var slotEl = tEl && typeof tEl.closest === 'function' ? tEl.closest('.reg-photo-slot[data-slot-index]') : null;
        if (!slotEl || !slotEl.classList.contains('has-photo')) {
          closeSlotContextMenu();
          return;
        }
        var idx = Number(slotEl.getAttribute('data-slot-index'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= 10) {
          closeSlotContextMenu();
          return;
        }
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        state.drawerSelectedSlot = idx;
        var allSlots = photoGrid.querySelectorAll('.reg-photo-slot');
        for (var k = 0; k < allSlots.length; k++) {
          allSlots[k].classList.toggle('focused', Number(allSlots[k].getAttribute('data-slot-index')) === idx);
        }
        openSlotContextMenu(idx, e.clientX, e.clientY);
      });
    }

    $('btn-slot-ctx-upload').addEventListener('click', function () {
      var slot = slotContextIndex;
      closeSlotContextMenu();
      if (slot >= 0 && slot < 10) {
        state.pendingUploadSlot = slot;
        var fileInp = $('slot-file-input');
        if (fileInp) {
          fileInp.value = '';
          fileInp.click();
        }
      }
    });
    $('btn-slot-ctx-delete').addEventListener('click', function () {
      var slot = slotContextIndex;
      closeSlotContextMenu();
      if (slot >= 0 && slot < 10) {
        confirmDeletePhotoSlot(slot);
      }
    });
    document.addEventListener('mousedown', function (e) {
      var slotMenu = $('slot-context-menu');
      if (slotMenu && !slotMenu.classList.contains('hidden') && !slotMenu.contains(e.target)) {
        closeSlotContextMenu();
      }
    });
    document.addEventListener('contextmenu', function (e) {
      var slotMenu = $('slot-context-menu');
      if (slotMenu && !slotMenu.classList.contains('hidden') && !slotMenu.contains(e.target)) {
        closeSlotContextMenu();
      }
    });
    window.addEventListener('scroll', closeSlotContextMenu, { passive: true });
    window.addEventListener('resize', closeSlotContextMenu);
    window.addEventListener('blur', closeSlotContextMenu);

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
        state.drawerSelectedSlot = slot;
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
      var tpl = '\uFEFF商品編號(SKU),條碼,品名,類別,售價,成本,存量,安全庫存,單位,儲位,效期,到期預警,備註\r\n' +
                'SKU-0101,4710000000012,範例綠茶,飲品,35,18,24,6,瓶,A-01,2027-06-30,30,無糖 600ml\r\n';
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
    $('pin-input').addEventListener('input', function () {
      this.classList.remove('pin-invalid');
    });

    $('pin-login-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      var pinInp = $('pin-input');
      var pin = pinInp ? pinInp.value : '';
      if (!pin.trim()) {
        if (pinInp) {
          pinInp.classList.add('pin-invalid');
          pinInp.value = '';
          pinInp.focus();
        }
        return;
      }
      try {
        var res = await fetch('/api/admin/auth/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: pin })
        });
        var data = await res.json();
        if (!res.ok || !data.ok) {
          if (pinInp) {
            pinInp.classList.add('pin-invalid');
            pinInp.value = '';
            pinInp.focus();
          }
          return;
        }
        hidePinGate();
        state.auth.authenticated = true;
        if (state.auth.pinRequired) $('btn-auth-logout').classList.remove('hidden');
        invalidateCachedEtags();
        connectSSE();
        loadSummaryAndProducts();
        showToast('已解鎖進入管理後台');
      } catch (_) {
        if (pinInp) {
          pinInp.classList.add('pin-invalid');
          pinInp.focus();
        }
      }
    });

    $('btn-auth-logout').addEventListener('click', async function () {
      await fetch('/api/admin/auth/logout', { method: 'POST', credentials: 'same-origin' });
      state.auth.authenticated = false;
      this.classList.add('hidden');
      showPinGate();
    });

    // Row Right-Click Context Menu
    $('btn-row-ctx-edit').addEventListener('click', function () {
      var targetItem = contextMenuItem;
      closeRowContextMenu();
      if (targetItem && targetItem.id) openEditDrawer(targetItem.id);
    });
    $('btn-row-ctx-delete').addEventListener('click', function () {
      var targetItem = contextMenuItem;
      closeRowContextMenu();
      if (targetItem) confirmDeleteProduct(targetItem);
    });
    document.addEventListener('mousedown', function (e) {
      var menu = $('row-context-menu');
      if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) {
        closeRowContextMenu();
      }
      var catMenu = $('category-dropdown-menu');
      var catTrigger = $('btn-category-trigger');
      if (
        catMenu &&
        !catMenu.classList.contains('hidden') &&
        !catMenu.contains(e.target) &&
        (!catTrigger || !catTrigger.contains(e.target))
      ) {
        closeCategoryDropdown();
      }
      var statusMenu = $('status-dropdown-menu');
      var statusTrigger = $('btn-status-trigger');
      if (
        statusMenu &&
        !statusMenu.classList.contains('hidden') &&
        !statusMenu.contains(e.target) &&
        (!statusTrigger || !statusTrigger.contains(e.target))
      ) {
        closeStatusDropdown();
      }
      var sortMenu = $('sort-dropdown-menu');
      var sortTrigger = $('btn-sort-trigger');
      if (
        sortMenu &&
        !sortMenu.classList.contains('hidden') &&
        !sortMenu.contains(e.target) &&
        (!sortTrigger || !sortTrigger.contains(e.target))
      ) {
        closeSortDropdown();
      }
    });
    document.addEventListener('contextmenu', function (e) {
      var menu = $('row-context-menu');
      if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) {
        closeRowContextMenu();
      }
      var catMenu = $('category-dropdown-menu');
      var catTrigger = $('btn-category-trigger');
      if (
        catMenu &&
        !catMenu.classList.contains('hidden') &&
        !catMenu.contains(e.target) &&
        (!catTrigger || !catTrigger.contains(e.target))
      ) {
        closeCategoryDropdown();
      }
      var statusMenu = $('status-dropdown-menu');
      var statusTrigger = $('btn-status-trigger');
      if (
        statusMenu &&
        !statusMenu.classList.contains('hidden') &&
        !statusMenu.contains(e.target) &&
        (!statusTrigger || !statusTrigger.contains(e.target))
      ) {
        closeStatusDropdown();
      }
      var sortMenu = $('sort-dropdown-menu');
      var sortTrigger = $('btn-sort-trigger');
      if (
        sortMenu &&
        !sortMenu.classList.contains('hidden') &&
        !sortMenu.contains(e.target) &&
        (!sortTrigger || !sortTrigger.contains(e.target))
      ) {
        closeSortDropdown();
      }
    });
    window.addEventListener('scroll', function () {
      closeRowContextMenu();
      closeAllToolbarDropdowns();
    }, { passive: true });
    var tableScrollEl = typeof document.querySelector === 'function' ? document.querySelector('.table-scroll') : null;
    if (tableScrollEl) {
      tableScrollEl.addEventListener('scroll', closeAllToolbarDropdowns, { passive: true });
    }
    window.addEventListener('resize', function () {
      closeRowContextMenu();
      closeAllToolbarDropdowns();
    });
    window.addEventListener('blur', function () {
      closeRowContextMenu();
      closeAllToolbarDropdowns();
    });

    if ($('btn-category-trigger')) {
      $('btn-category-trigger').addEventListener('click', function (e) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        var catMenu = $('category-dropdown-menu');
        if (catMenu && !catMenu.classList.contains('hidden')) {
          closeCategoryDropdown();
        } else {
          openCategoryDropdown();
        }
      });
    }
    if ($('category-dropdown-menu')) {
      $('category-dropdown-menu').addEventListener('click', function (e) {
        var tEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        var itemBtn = tEl && typeof tEl.closest === 'function' ? tEl.closest('.sort-menu-item[data-category-value]') : null;
        if (!itemBtn) return;
        if (typeof searchDebounceTimer !== 'undefined' && searchDebounceTimer) {
          clearTimeout(searchDebounceTimer);
          searchDebounceTimer = null;
        }
        var val = itemBtn.getAttribute('data-category-value') || 'all';
        state.category = val;
        if ($('filter-category')) $('filter-category').value = val;
        syncCategoryDropdownUI();
        closeCategoryDropdown();
        var sInput = $('search-input');
        state.q = ((sInput && sInput.value) || '').trim();
        state.page = 1;
        refreshInventoryNow();
      });
    }
    if ($('btn-status-trigger')) {
      $('btn-status-trigger').addEventListener('click', function (e) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        var statusMenu = $('status-dropdown-menu');
        if (statusMenu && !statusMenu.classList.contains('hidden')) {
          closeStatusDropdown();
        } else {
          openStatusDropdown();
        }
      });
    }
    if ($('status-dropdown-menu')) {
      $('status-dropdown-menu').addEventListener('click', function (e) {
        var tEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        var itemBtn = tEl && typeof tEl.closest === 'function' ? tEl.closest('.sort-menu-item[data-status-value]') : null;
        if (!itemBtn) return;
        var val = itemBtn.getAttribute('data-status-value') || 'all';
        state.filter = val;
        if ($('filter-status')) $('filter-status').value = val;
        syncStatusDropdownUI();
        closeStatusDropdown();
        state.page = 1;
        if (typeof syncKpiActiveCards === 'function') syncKpiActiveCards();
        refreshInventoryNow();
      });
    }

    if ($('btn-sort-trigger')) {
      $('btn-sort-trigger').addEventListener('click', function (e) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        var sortMenu = $('sort-dropdown-menu');
        if (sortMenu && !sortMenu.classList.contains('hidden')) {
          closeSortDropdown();
        } else {
          openSortDropdown();
        }
      });
    }
    if ($('sort-dropdown-menu')) {
      $('sort-dropdown-menu').addEventListener('click', function (e) {
        var tEl = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        var itemBtn = tEl && typeof tEl.closest === 'function' ? tEl.closest('.sort-menu-item[data-sort-value]') : null;
        if (!itemBtn) return;
        var val = itemBtn.getAttribute('data-sort-value') || 'name_asc';
        state.sort = val;
        if ($('sort-select')) $('sort-select').value = val;
        syncSortDropdownUI();
        closeSortDropdown();
        state.page = 1;
        refreshInventoryNow();
      });
    }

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

    // Global Keyboard Shortcuts ('/' focus search, 'Escape' close overlays)
    document.addEventListener('keydown', function (e) {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement && document.activeElement.tagName) || '')) {
        if (state.activeView === 'inventory' && $('pin-gate-modal').classList.contains('hidden')) {
          e.preventDefault();
          $('search-input').focus();
        }
      } else if (e.key === 'Escape') {
        if ($('slot-context-menu') && !$('slot-context-menu').classList.contains('hidden')) {
          closeSlotContextMenu();
        } else if ($('row-context-menu') && !$('row-context-menu').classList.contains('hidden')) {
          closeRowContextMenu();
        } else if (
          ($('category-dropdown-menu') && !$('category-dropdown-menu').classList.contains('hidden')) ||
          ($('status-dropdown-menu') && !$('status-dropdown-menu').classList.contains('hidden')) ||
          ($('sort-dropdown-menu') && !$('sort-dropdown-menu').classList.contains('hidden'))
        ) {
          closeAllToolbarDropdowns();
        } else if (!$('lightbox-modal').classList.contains('hidden')) {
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

  async function init() {
    setupInteractionGuards();
    setupTableDelegation();
    bindEvents();
    syncCategoryDropdownUI();
    syncStatusDropdownUI();
    syncSortDropdownUI();
    var ok = await checkAuthStatus();
    if (ok) {
      connectBroadcastChannel();
      connectSSE();
      await loadSummaryAndProducts();
    }
  }

  init();
})();
