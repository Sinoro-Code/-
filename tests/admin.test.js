'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('zlib');

// 1x1 transparent WebP binary in base64
const TINY_WEBP_B64 = 'UklGRlYAAABXRUJQVlA4IEoAAADQAQCdASoBAAEAAUAmJaQAA3AA/vuUAAA=';
const TINY_WEBP_DATA_URI = `data:image/webp;base64,${TINY_WEBP_B64}`;
// Second distinct 1x1 red PNG
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URI = `data:image/png;base64,${TINY_PNG_B64}`;

describe('VisionPOS Web Admin Backend, Media Externalization & Google Drive Sync', () => {
  let tmpDir;
  let serverMod;
  let baseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiku-admin-test-'));
    process.env.VISIONPOS_DATA_DIR = tmpDir;
    delete process.env.VISIONPOS_ADMIN_PIN;

    const serverPath = require.resolve('../server.js');
    delete require.cache[serverPath];
    serverMod = require('../server.js');
    serverMod.adminAuth.resetStateForTests();

    await new Promise((resolve) => {
      serverMod.server.listen(0, '127.0.0.1', () => {
        const addr = serverMod.server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    delete process.env.VISIONPOS_ADMIN_PIN;
    delete process.env.GDRIVE_API_BASE;
    if (serverMod && serverMod.adminAuth) {
      serverMod.adminAuth.resetStateForTests();
    }
    if (serverMod && serverMod.server) {
      await new Promise((resolve) => serverMod.server.close(resolve));
    }
    delete process.env.VISIONPOS_DATA_DIR;
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    delete process.env.VISIONPOS_ADMIN_PIN;
    serverMod.adminAuth.resetStateForTests();
  });

  it('serves /admin HTML page and Brotli/Gzip static assets cleanly', async () => {
    const res = await fetch(`${baseUrl}/admin`);
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/html'));
    const html = await res.text();
    assert.ok(html.includes('<title>即庫後台</title>'));
    assert.ok(html.includes('<h1>即庫後台</h1>'));
    assert.ok(html.includes('>即庫前台</a>'));
    assert.ok(html.includes('>登出</button>'));
    assert.equal(html.includes('即庫系統 · 資料後台'), false);
    assert.equal(html.includes('>前台掃描</a>'), false);
    assert.equal(html.includes('>登出鎖定</button>'), false);
    assert.ok(html.includes('<h2 id="pin-gate-title">身份驗證</h2>'));
    assert.ok(html.includes('id="pin-login-form" novalidate'));
    assert.ok(html.includes('placeholder="輸入 PIN 碼"'));
    assert.ok(html.includes('autocomplete="off"'));
    assert.ok(html.includes('id="btn-pin-submit">解鎖</button>'));
    assert.equal(html.includes('required'), false);
    assert.equal(html.includes('管理員身分驗證'), false);
    assert.equal(html.includes('此伺服器已啟用'), false);
    assert.equal(html.includes('管理員 PIN 碼'), false);
    assert.equal(html.includes('請輸入 PIN 碼'), false);
    assert.equal(html.includes('pin-error-msg'), false);
    assert.equal(html.includes('解鎖進入後台'), false);
    assert.ok(html.includes('/js/admin.js'));
    assert.equal(html.includes('version-chip'), false);
    assert.equal(html.includes('latency-pill'), false);
    assert.equal(html.includes('btn-new-product'), false);
    assert.equal(html.includes('pagination-range'), false);
    assert.equal(html.includes('query-perf-note'), false);
    assert.ok(html.includes('庫存商品'));
    assert.ok(html.includes('庫存成本'));
    assert.ok(html.includes('庫銷總值'));
    assert.ok(html.includes('低庫預警'));
    assert.ok(html.includes('無庫預警'));
    assert.ok(html.includes('效期預警'));
    assert.ok(html.includes('id="kpi-total-products">-- 件</strong>'));
    assert.ok(html.includes('id="kpi-low-stock">-- 件</strong>'));
    assert.ok(html.includes('id="kpi-out-stock">-- 件</strong>'));
    assert.ok(html.includes('id="kpi-expiry-alert">-- 件</strong>'));
    assert.equal(html.includes('kpi-sub'), false);
    assert.equal(html.includes('kpi-total-units'), false);
    assert.equal(html.includes('kpi-total-profit'), false);
    assert.equal(html.includes('kpi-expiry-sub'), false);
    assert.ok(html.includes('placeholder="輸入 品名 / 價格 / 成本 搜尋"'));
    assert.ok(html.includes('id="category-options-list"'));
    assert.ok(html.includes('<option value="low_stock">低庫預警</option>'));
    assert.ok(html.includes('<option value="out_of_stock">無庫預警</option>'));
    assert.ok(html.includes('<option value="expiring">效期預警</option>'));
    assert.equal(html.includes('已過期商品'), false);
    assert.equal(html.includes('無實拍相片'), false);
    assert.equal(html.includes('低庫存預警'), false);
    assert.equal(html.includes('零庫存缺貨'), false);
    assert.equal(html.includes('效期預警 (30天內/逾期)'), false);
    assert.ok(html.includes('<option value="name_asc" selected>品名排序</option>'));
    assert.ok(html.includes('<option value="cost_desc">成本由多到少</option>'));
    assert.ok(html.includes('<option value="cost_asc">成本由少到多</option>'));
    assert.ok(html.includes('<option value="expiry_asc">效期由近到遠</option>'));
    assert.equal(html.includes('最近更新優先'), false);
    assert.equal(html.includes('品名排序 (A→Z)'), false);
    assert.equal(html.includes('效期最近優先'), false);
    assert.equal(html.includes('limit-select'), false);
    assert.equal(html.includes('btn-refresh-list'), false);
    assert.equal(html.includes('toolbar-selects'), false);
    const searchWrapBlock = html.slice(html.indexOf('<div class="search-wrap">'), html.indexOf('<div class="table-shell">'));
    const theadBlock = html.slice(html.indexOf('<thead>'), html.indexOf('</thead>'));
    assert.ok(searchWrapBlock.includes('id="search-input"'));
    assert.ok(searchWrapBlock.includes('class="search-inline-selects"'));
    assert.ok(searchWrapBlock.includes('id="btn-category-trigger"'));
    assert.ok(searchWrapBlock.includes('id="filter-category"'));
    assert.ok(searchWrapBlock.includes('id="btn-status-trigger"'));
    assert.ok(searchWrapBlock.includes('id="filter-status"'));
    assert.ok(searchWrapBlock.indexOf('id="search-input"') < searchWrapBlock.indexOf('class="search-inline-selects"'));
    assert.ok(searchWrapBlock.indexOf('id="btn-category-trigger"') < searchWrapBlock.indexOf('id="btn-status-trigger"'));
    assert.equal(searchWrapBlock.includes('id="sort-select"'), false);
    assert.ok(theadBlock.includes('class="th-expiry-sort"'));
    assert.ok(theadBlock.includes('<span>效期</span>'));
    assert.ok(theadBlock.includes('id="btn-sort-trigger"'));
    assert.ok(theadBlock.includes('id="sort-trigger-label"'));
    assert.ok(theadBlock.includes('id="sort-select"'));
    assert.ok(theadBlock.indexOf('<span>效期</span>') < theadBlock.indexOf('id="btn-sort-trigger"'));
    assert.ok(html.includes('id="sort-dropdown-menu"'));
    assert.ok(html.includes('id="category-dropdown-menu"'));
    assert.ok(html.includes('id="status-dropdown-menu"'));
    assert.equal(html.includes('sort-check'), false);
    assert.ok(html.indexOf('data-sort-value="name_asc"') < html.indexOf('data-sort-value="cost_desc"'));
    assert.ok(html.indexOf('data-sort-value="cost_desc"') < html.indexOf('data-sort-value="cost_asc"'));
    assert.ok(html.indexOf('data-sort-value="cost_asc"') < html.indexOf('data-sort-value="stock_asc"'));
    assert.ok(html.indexOf('data-sort-value="stock_asc"') < html.indexOf('data-sort-value="expiry_asc"'));
    assert.ok(html.includes('<th class="col-photo" aria-label="商品相片"></th>'));
    assert.ok(html.includes('<th class="col-product">品名</th>'));
    assert.ok(html.indexOf('<th class="col-photo" aria-label="商品相片"></th>') < html.indexOf('<th class="col-product">品名</th>'));
    assert.ok(html.includes('<th class="col-stock">存量</th>'));
    assert.equal(html.includes('商品資訊'), false);
    assert.equal(html.includes('存量 / 安全線'), false);
    assert.equal(html.includes('狀態 / 特徵'), false);
    assert.equal(html.includes('col-meta'), false);
    assert.equal(html.includes('col-actions'), false);
    assert.equal(html.includes('col-check'), false);
    assert.equal(html.includes('chk-select-all'), false);
    assert.equal(html.includes('row-check'), false);
    assert.equal(html.includes('batch-bar'), false);
    assert.ok(html.includes('class="pagination-bar hidden" id="pagination-bar"'));
    assert.ok(html.includes('<p class="empty-title">無符合的商品</p>'));
    assert.equal(html.includes('目前沒有符合條件的商品資料'), false);
    assert.equal(html.includes('可於前台建檔同步'), false);
    assert.equal(html.includes('empty-sub'), false);
    assert.ok(html.indexOf('value="name_asc"') < html.indexOf('value="cost_desc"'));
    assert.ok(html.indexOf('value="cost_desc"') < html.indexOf('value="cost_asc"'));
    assert.ok(html.indexOf('value="cost_asc"') < html.indexOf('value="stock_asc"'));
    assert.ok(html.indexOf('value="stock_asc"') < html.indexOf('value="expiry_asc"'));
    assert.ok(html.includes('kpi-card-cost'));
    assert.ok(html.indexOf('kpi-card-all') < html.indexOf('kpi-card-cost'));
    assert.ok(html.indexOf('kpi-card-cost') < html.indexOf('kpi-card-value'));
    assert.ok(html.includes('id="row-context-menu"'));
    assert.ok(html.includes('id="action-modal-actions"'));
    assert.ok(html.includes('id="btn-row-ctx-edit"'));
    assert.ok(html.includes('id="btn-row-ctx-delete"'));
    assert.ok(html.includes('<span>編輯</span>'));
    assert.ok(html.includes('<span>刪除</span>'));
    assert.ok(html.includes('id="edit-name"'));
    assert.ok(html.includes('id="edit-category"'));
    assert.ok(html.includes('id="edit-price"'));
    assert.ok(html.includes('id="edit-stock"'));
    assert.ok(html.includes('id="edit-cost"'));
    assert.ok(html.includes('id="edit-min-stock"'));
    assert.ok(html.includes('id="edit-expiry-group"'));
    assert.ok(html.includes('id="edit-expiry-segments"'));
    assert.ok(html.includes('id="edit-expiry-year"'));
    assert.ok(html.includes('id="edit-expiry-month"'));
    assert.ok(html.includes('id="edit-expiry-day"'));
    assert.ok(html.includes('id="edit-expiry"'));
    assert.ok(html.includes('id="edit-expiry-warn-days"'));
    const editFormHtml = html.slice(html.indexOf('id="drawer-product-form"'), html.indexOf('id="btn-drawer-cancel"'));
    assert.equal(editFormHtml.includes('inputmode="decimal"'), false);
    for (const numFieldId of ['edit-price', 'edit-stock', 'edit-cost', 'edit-min-stock', 'edit-expiry-warn-days']) {
      assert.ok(editFormHtml.includes(`inputmode="numeric" pattern="[0-9]*" id="${numFieldId}"`), `expected digits-only attrs on ${numFieldId}`);
    }
    assert.ok(editFormHtml.includes('inputmode="numeric" pattern="[0-9]*" maxlength="4" id="edit-expiry-year"'));
    assert.ok(editFormHtml.includes('inputmode="numeric" pattern="[0-9]*" maxlength="2" id="edit-expiry-month"'));
    assert.ok(editFormHtml.includes('inputmode="numeric" pattern="[0-9]*" maxlength="2" id="edit-expiry-day"'));
    const editExpiryHtml = editFormHtml.slice(editFormHtml.indexOf('id="edit-expiry-group"'), editFormHtml.indexOf('for="edit-expiry-warn-days"'));
    assert.equal(editExpiryHtml.includes('placeholder='), false);
    assert.equal(editExpiryHtml.includes('XXXX'), false);
    assert.equal(editExpiryHtml.includes('XX'), false);
    assert.equal((editFormHtml.match(/<span class="expiry-sep" aria-hidden="true">\/<\/span>/g) || []).length, 2);
    assert.ok(editFormHtml.includes('<input type="hidden" id="edit-expiry" value="" />'));
    assert.ok(html.includes('id="edit-spec"'));
    assert.ok(html.includes('id="drawer-photo-grid"'));
    assert.ok(html.includes('id="slot-context-menu"'));
    assert.ok(html.includes('edit-modal-shell'));
    assert.ok(html.includes('edit-panel'));
    assert.ok(html.includes('reg-capture-bar'));
    assert.ok(html.includes('reg-photo-grid'));
    assert.ok(html.includes('class="form-grid"'));
    assert.ok(html.includes('form-field field-name input-inline-group'));
    assert.ok(html.includes('form-field field-category input-inline-group'));
    assert.ok(html.includes('form-field field-expiry-warn input-inline-group'));
    assert.ok(html.includes('form-field full field-spec input-inline-group input-inline-textarea'));
    assert.ok(html.includes('input-inline-group'));
    assert.ok(html.includes('form-label-inline'));
    assert.ok(html.includes('input-control-inline'));
    assert.ok(html.includes('edit-modal-actions'));
    assert.ok(html.includes('edit-pill-btn cancel'));
    assert.ok(html.includes('edit-pill-btn save'));
    assert.ok(html.includes('>取消</button>'));
    assert.ok(html.includes('>存檔</button>'));
    assert.ok(html.includes('>品名</label>'));
    assert.ok(html.includes('>類別</label>'));
    assert.ok(html.includes('>價格</label>'));
    assert.ok(html.includes('>存量</label>'));
    assert.ok(html.includes('>成本</label>'));
    assert.ok(html.includes('>低庫提醒</label>'));
    assert.ok(html.includes('>效期</label>'));
    assert.ok(html.includes('>到期預警</label>'));
    assert.ok(html.includes('>備註</label>'));
    assert.ok(html.indexOf('id="drawer-photo-grid"') < html.indexOf('id="drawer-product-form"'));
    assert.ok(html.indexOf('id="edit-name"') < html.indexOf('id="edit-category"'));
    assert.ok(html.indexOf('id="edit-category"') < html.indexOf('id="edit-price"'));
    assert.ok(html.indexOf('id="edit-price"') < html.indexOf('id="edit-stock"'));
    assert.ok(html.indexOf('id="edit-stock"') < html.indexOf('id="edit-cost"'));
    assert.ok(html.indexOf('id="edit-cost"') < html.indexOf('id="edit-min-stock"'));
    assert.ok(html.indexOf('id="edit-min-stock"') < html.indexOf('id="edit-expiry"'));
    assert.ok(html.indexOf('id="edit-expiry"') < html.indexOf('id="edit-expiry-warn-days"'));
    assert.ok(html.indexOf('id="edit-expiry-warn-days"') < html.indexOf('id="edit-spec"'));
    assert.equal(html.includes('drawer-header'), false);
    assert.equal(html.includes('drawer-title'), false);
    assert.equal(html.includes('drawer-meta-line'), false);
    assert.equal(html.includes('btn-close-drawer'), false);
    assert.equal(html.includes('drawer-cv-badge'), false);
    assert.equal(html.includes('基本庫存欄位'), false);
    assert.equal(html.includes('btn-drawer-delete'), false);
    assert.equal(html.includes('儲存變更'), false);
    assert.equal(html.includes('刪除商品'), false);
    assert.equal(html.includes('edit-sku'), false);
    assert.equal(html.includes('edit-barcode'), false);
    assert.equal(html.includes('edit-location'), false);
    assert.equal(html.includes('edit-unit'), false);
    assert.equal(html.includes('商品編號 (SKU)'), false);
    assert.equal(html.includes('國際條碼 / QR'), false);
    assert.equal(html.includes('儲位 / 貨架'), false);
    assert.equal(html.includes('十宮格相片原圖管理'), false);
    assert.equal(html.includes('上傳時自動壓縮產生 128px 縮圖與高解析外置檔'), false);
    assert.equal(html.includes('drawer-new-photo-note'), false);

    const jsRes = await fetch(`${baseUrl}/js/admin.js`);
    assert.equal(jsRes.status, 200);
    assert.ok((jsRes.headers.get('content-type') || '').includes('application/javascript'));
    const jsText = await jsRes.text();
    assert.ok(jsText.includes('function formatCount(val)'));
    assert.ok(jsText.includes('formatCount(s.totalProducts)'));
    assert.ok(jsText.includes('formatCount(s.lowStockCount)'));
    assert.ok(jsText.includes('formatCount(s.outOfStockCount)'));
    assert.ok(jsText.includes('formatCount(s.expiringAlertCount)'));
    assert.ok(jsText.includes('compositionend'));
    assert.ok(jsText.includes('productsRequestSeq'));
    assert.ok(jsText.includes('summaryRequestSeq'));
    assert.ok(jsText.includes('applySearchQueryNow'));
    assert.ok(jsText.includes('function refreshInventoryNow()'));
    assert.ok(jsText.includes('renderCategoryOptions'));
    assert.ok(jsText.includes('applySseCategories'));
    assert.ok(jsText.includes('vision_pos_edge_sync'));
    assert.ok(jsText.includes("sort: 'name_asc'"));
    assert.ok(jsText.includes('state.totalPages > 1'));
    assert.equal(jsText.includes('limit-select'), false);
    assert.equal(jsText.includes('btn-refresh-list'), false);
    assert.equal(jsText.includes('renderStatusBadges'), false);
    assert.equal(jsText.includes('col-meta'), false);
    assert.equal(jsText.includes('col-actions'), false);
    assert.equal(jsText.includes('row-actions'), false);
    assert.equal(jsText.includes('· 安全線'), false);
    assert.equal(jsText.includes('col-check'), false);
    assert.equal(jsText.includes('chk-select-all'), false);
    assert.equal(jsText.includes('row-check'), false);
    assert.equal(jsText.includes('batch-bar'), false);
    assert.equal(jsText.includes('syncSelectAllCheckbox'), false);
    assert.equal(jsText.includes('updateBatchBar'), false);
    assert.equal(jsText.includes('runBatchAction'), false);
    const closeDrawerBlock = jsText.slice(jsText.indexOf('function closeDrawer('), jsText.indexOf('function renderDrawerPhotoGrid('));
    assert.ok(closeDrawerBlock.includes('refreshInventoryNow()'));
    assert.ok(jsText.includes('cell-val'));
    assert.equal(jsText.includes('prod-sub'), false);
    assert.equal(jsText.includes('inline-val'), false);
    assert.equal(jsText.includes('data-inline'), false);
    assert.equal(jsText.includes('beginInlineEdit'), false);
    assert.equal(jsText.includes('patchProductInline'), false);
    assert.equal(jsText.includes('inline-editor'), false);
    assert.equal(jsText.includes('stock-control'), false);
    assert.equal(jsText.includes('btn-step'), false);
    assert.equal(jsText.includes('stock-inc'), false);
    assert.equal(jsText.includes('stock-dec'), false);
    const applySearchBlock = jsText.slice(jsText.indexOf('function applySearchQueryNow('), jsText.indexOf('searchInputEl.addEventListener('));
    assert.ok(applySearchBlock.includes('refreshInventoryNow()'));
    const kpiClickBlock = jsText.slice(jsText.indexOf("$('kpi-strip').addEventListener('click'"), jsText.indexOf('// Search & Filters'));
    assert.equal(kpiClickBlock.includes("targetFilter = 'all'"), false);
    const catChangeBlock = jsText.slice(jsText.indexOf("$('filter-category').addEventListener('change'"), jsText.indexOf("$('filter-status').addEventListener('change'"));
    assert.ok(catChangeBlock.includes('refreshInventoryNow()'));
    const statusChangeBlock = jsText.slice(jsText.indexOf("$('filter-status').addEventListener('change'"), jsText.indexOf("$('sort-select').addEventListener('change'"));
    assert.ok(statusChangeBlock.includes('refreshInventoryNow()'));
    const sortChangeBlock = jsText.slice(jsText.indexOf("$('sort-select').addEventListener('change'"), jsText.indexOf("$('btn-prev-page').addEventListener('click'"));
    assert.ok(sortChangeBlock.includes('refreshInventoryNow()'));
    assert.ok(jsText.includes('function openSortDropdown('));
    assert.ok(jsText.includes('function closeSortDropdown('));
    assert.ok(jsText.includes('function syncSortDropdownUI('));
    assert.ok(jsText.includes("$('sort-dropdown-menu').addEventListener('click'"));
    assert.ok(jsText.includes('function openCategoryDropdown('));
    assert.ok(jsText.includes('function openStatusDropdown('));
    assert.ok(jsText.includes('function syncCategoryDropdownUI('));
    assert.ok(jsText.includes('function syncStatusDropdownUI('));
    assert.ok(jsText.includes("$('category-dropdown-menu').addEventListener('click'"));
    assert.ok(jsText.includes("$('status-dropdown-menu').addEventListener('click'"));
    assert.equal(jsText.includes("c.name) +\n          ' ('"), false);
    assert.equal(jsText.includes('kpi-total-units'), false);
    assert.equal(jsText.includes('kpi-total-profit'), false);
    assert.equal(jsText.includes('kpi-expiry-sub'), false);
    assert.ok(jsText.includes('function setupInteractionGuards()'));
    assert.ok(jsText.includes("document.addEventListener(\n      'contextmenu'"));
    assert.ok(jsText.includes("document.addEventListener(\n      'selectstart'"));
    assert.ok(jsText.includes("document.addEventListener(\n      'dragstart'"));
    const initBlock = jsText.slice(jsText.indexOf('async function init()'));
    assert.ok(initBlock.includes('setupInteractionGuards();'));
    assert.ok(jsText.includes('function openRowContextMenu('));
    assert.ok(jsText.includes('function closeRowContextMenu('));
    assert.ok(jsText.includes("tbody.addEventListener('contextmenu'"));
    assert.ok(jsText.includes('openEditDrawer(targetItem.id)'));
    assert.ok(jsText.includes('confirmDeleteProduct(targetItem)'));
    assert.ok(jsText.includes("'<td class=\"col-photo\">'"));
    assert.ok(jsText.includes("'<td class=\"col-product\"><span class=\"prod-name\">'"));
    assert.equal(jsText.includes('prod-cell'), false);
    assert.equal(jsText.includes('prod-info'), false);
    assert.ok(jsText.includes('reg-photo-slot'));
    assert.ok(jsText.includes('reg-slot-num'));
    assert.ok(jsText.includes('deletePhotoSlot'));
    assert.ok(jsText.includes('confirmDeletePhotoSlot'));
    assert.ok(jsText.includes('openSlotContextMenu'));
    assert.ok(jsText.includes('closeSlotContextMenu'));
    assert.equal(jsText.includes('drawer-title'), false);
    assert.equal(jsText.includes('drawer-meta-line'), false);
    assert.equal(jsText.includes('drawer-cv-badge'), false);
    assert.equal(jsText.includes('btn-close-drawer'), false);
    assert.equal(jsText.includes('btn-drawer-delete'), false);
    assert.ok(jsText.includes("$('edit-min-stock').value"));
    assert.ok(jsText.includes('minStock:'));
    assert.ok(jsText.includes("$('edit-expiry-warn-days').value"));
    assert.ok(jsText.includes('expiryWarnDays:'));
    assert.ok(jsText.includes('function renderStockCell('));
    assert.ok(jsText.includes('cell-val-warn'));
    assert.ok(jsText.includes('cell-val-danger'));
    assert.equal(jsText.includes('天到期'), false);
    assert.equal(jsText.includes('今日到期'), false);
    assert.equal(jsText.includes('slot-controls'), false);
    assert.equal(jsText.includes('slot-btn'), false);
    assert.equal(jsText.includes('data-action="detail"'), false);
    assert.equal(jsText.includes('edit-sku'), false);
    assert.equal(jsText.includes('edit-barcode'), false);
    assert.equal(jsText.includes('edit-location'), false);
    assert.equal(jsText.includes('edit-unit'), false);
    assert.equal(jsText.includes('drawer-new-photo-note'), false);
    assert.equal(jsText.includes('slot-empty-label'), false);
    assert.equal(jsText.includes('+ 上傳'), false);
    assert.equal(jsText.includes('點擊上傳第 '), false);
    assert.equal(jsText.includes('pin-error-msg'), false);
    assert.equal(jsText.includes('已鎖定登出，請重新輸入 PIN 碼'), false);
    assert.equal(jsText.includes('PIN 碼錯誤'), false);
    assert.ok(jsText.includes("pinInp.classList.add('pin-invalid')"));
    assert.ok(jsText.includes("classList.remove('pin-invalid')"));
    assert.equal(jsText.includes('確定要永久刪除「'), false);
    assert.ok(jsText.includes('modal-title-danger'));
    assert.ok(jsText.includes('modal-title-centered'));
    assert.ok(jsText.includes('function sanitizeDigitsOnly('));
    assert.ok(jsText.includes('function bindDigitsOnlyInput('));
    assert.ok(jsText.includes('function formatExpiryDateInput('));
    assert.ok(jsText.includes('function formatStoredExpiryDate('));
    assert.ok(jsText.includes('function bindExpiryDateInput('));
    assert.ok(jsText.includes('function getDaysInMonth('));
    assert.ok(jsText.includes('function validateExpiryDate('));
    assert.ok(jsText.includes('function isPartialExpiryInvalid('));
    assert.ok(jsText.includes('function parseExpiryParts('));
    assert.ok(jsText.includes('function composeExpiryFromParts('));
    assert.ok(jsText.includes('function setExpiryControlValue('));

    const cssRes = await fetch(`${baseUrl}/css/admin.css`);
    assert.equal(cssRes.status, 200);
    const cssText = await cssRes.text();
    assert.ok(cssText.includes('.expiry-segmented-input'));
    assert.ok(cssText.includes('.expiry-sep'));
    const expSepRule = cssText.slice(cssText.indexOf('\n.expiry-sep {'), cssText.indexOf('\n.edit-modal-actions {'));
    assert.ok(expSepRule.includes('user-select: none;'));
    assert.ok(cssText.includes('.btn-row.between'));
    assert.ok(cssText.includes('.modal-card h2.modal-title-centered'));
    assert.ok(cssText.includes('.modal-title-danger'));
    const dangerTitleRule = cssText.slice(cssText.indexOf('\n.modal-title-danger {'), cssText.indexOf('\n.modal-desc {'));
    assert.ok(dangerTitleRule.includes('color: var(--danger);'));
    assert.ok(cssText.includes('.col-photo'));
    assert.ok(cssText.includes('.col-product'));
    assert.ok(cssText.includes('.th-expiry-sort'));
    assert.ok(cssText.includes('.search-inline-selects'));
    assert.ok(cssText.includes('.search-filter-trigger'));
    assert.ok(cssText.includes('.search-wrap:focus-within'));
    assert.ok(cssText.includes('.filter-dropdown-menu'));
    assert.equal(cssText.includes('.toolbar-selects'), false);
    assert.ok(cssText.includes('.th-sort-trigger'));
    assert.ok(cssText.includes('.th-sort-chevron'));
    assert.ok(cssText.includes('.sort-dropdown-menu'));
    const triggerRule = cssText.slice(cssText.indexOf('\n.th-sort-trigger {'), cssText.indexOf('\n.th-sort-trigger:hover {'));
    assert.ok(triggerRule.includes('background-color: transparent;'));
    assert.ok(triggerRule.includes('border: 1px solid transparent;'));
    assert.ok(triggerRule.includes('color: var(--text-secondary);'));
    const menuRule = cssText.slice(cssText.indexOf('\n.sort-dropdown-menu {'), cssText.indexOf('\n.sort-menu-item {'));
    assert.ok(menuRule.includes('width: max-content;'));
    assert.equal(menuRule.includes('min-width: 152px'), false);
    assert.ok(menuRule.includes('background: var(--bg-surface);'));
    assert.ok(menuRule.includes('border: 1px solid var(--accent-border);'));
    const itemRule = cssText.slice(cssText.indexOf('\n.sort-menu-item {'), cssText.indexOf('\n.sort-menu-item:hover {'));
    assert.ok(itemRule.includes('white-space: nowrap;'));
    assert.equal(itemRule.includes('justify-content: space-between'), false);
    const activeItemRule = cssText.slice(cssText.indexOf('\n.sort-menu-item.active {'), cssText.indexOf('\n/* Product Cell */'));
    assert.ok(activeItemRule.includes('background: var(--accent-soft);'));
    assert.ok(activeItemRule.includes('color: var(--accent);'));
    assert.equal(cssText.includes('.sort-check'), false);
    assert.equal(cssText.includes('.prod-cell'), false);
    assert.equal(cssText.includes('.prod-info'), false);
    assert.ok(cssText.includes('scrollbar-width: none;'));
    assert.ok(cssText.includes('-ms-overflow-style: none;'));
    assert.ok(cssText.includes('::-webkit-scrollbar,\n*::-webkit-scrollbar {\n  display: none;\n  width: 0;\n  height: 0;\n}'));
    assert.equal(cssText.includes('::-webkit-scrollbar-thumb'), false);
    assert.ok(cssText.includes('overflow-y: auto;'));
    assert.ok(cssText.includes('overflow-x: auto;'));
    assert.ok(cssText.includes('.edit-panel'));
    assert.ok(cssText.includes('.reg-capture-bar'));
    assert.ok(cssText.includes('.reg-photo-grid'));
    assert.ok(cssText.includes('.reg-photo-slot'));
    assert.ok(cssText.includes('grid-template-columns: repeat(2, minmax(0, 1fr));'));
    assert.ok(cssText.includes('@media (max-width: 599px)'));
    assert.ok(cssText.includes('#drawer-product-form .field-name'));
    assert.ok(cssText.includes('#drawer-product-form .field-cost'));
    assert.ok(cssText.includes('#drawer-product-form .field-stock'));
    assert.ok(cssText.includes('#drawer-product-form .field-min-stock'));
    assert.ok(cssText.includes('#drawer-product-form .field-expiry-warn'));
    const phoneRuleBlock = cssText.slice(cssText.indexOf('@media (max-width: 599px)'));
    assert.ok(phoneRuleBlock.includes('grid-template-columns: 1fr;'));
    assert.ok(phoneRuleBlock.indexOf('.field-cost') < phoneRuleBlock.indexOf('.field-stock'));
    assert.ok(phoneRuleBlock.indexOf('.field-stock') < phoneRuleBlock.indexOf('.field-min-stock'));
    assert.ok(phoneRuleBlock.indexOf('.field-min-stock') < phoneRuleBlock.indexOf('.field-expiry'));
    assert.ok(phoneRuleBlock.indexOf('.field-expiry') < phoneRuleBlock.indexOf('.field-expiry-warn'));
    assert.ok(phoneRuleBlock.indexOf('.field-expiry-warn') < phoneRuleBlock.indexOf('.field-spec'));
    assert.ok(cssText.includes('.input-inline-group'));
    assert.ok(cssText.includes('.form-label-inline'));
    assert.ok(cssText.includes('.input-control-inline'));
    assert.ok(cssText.includes('.edit-pill-btn.cancel'));
    assert.ok(cssText.includes('.edit-pill-btn.save'));
    assert.equal(cssText.includes('.drawer-header'), false);
    assert.equal(cssText.includes('.drawer-footer'), false);
    assert.equal(cssText.includes('.fingerprint-badge'), false);
    assert.equal(cssText.includes('.photo-slots-grid'), false);
    assert.equal(cssText.includes('.slot-controls'), false);
    assert.equal(cssText.includes('.slot-btn'), false);
    assert.ok(cssText.includes('.cell-val'));
    assert.ok(cssText.includes('.cell-val-warn'));
    assert.ok(cssText.includes('.cell-val-danger'));
    assert.ok(cssText.includes('.pin-card #pin-gate-title'));
    assert.ok(cssText.includes('.pin-card .pin-input'));
    assert.ok(cssText.includes('.pin-card .pin-input::placeholder'));
    assert.ok(cssText.includes('.pin-card .pin-input.pin-invalid'));
    assert.ok(cssText.includes('.pin-card .pin-input.pin-invalid:focus'));
    assert.equal(cssText.includes('.pin-error'), false);
    assert.equal(cssText.includes('.prod-sub'), false);
    assert.equal(cssText.includes('.inline-val'), false);
    assert.equal(cssText.includes('.inline-editor'), false);
    assert.equal(cssText.includes('.stock-control'), false);
    assert.equal(cssText.includes('.btn-step'), false);
    assert.equal(cssText.includes('.slot-empty-label'), false);
    assert.equal(cssText.includes('.muted-hint'), false);
    assert.equal(cssText.includes('.drawer-new-note'), false);
    assert.equal(cssText.includes('.prod-name:hover'), false);
    assert.ok(cssText.includes('.row-context-menu'));
    assert.ok(cssText.includes('.row-context-item'));
    assert.ok(cssText.includes('.ctx-active'));
    assert.ok(cssText.includes('--bg-canvas: hsl(154, 28%, 96%)'));
    assert.ok(cssText.includes('--bg-surface: hsl(0, 0%, 100%)'));
    assert.ok(cssText.includes('--accent: hsl(158, 84%, 29%)'));
    assert.ok(cssText.includes('--amber: hsl(34, 92%, 40%)'));
    assert.ok(cssText.includes('box-shadow: inset 0 -2px 0 var(--amber)'));
    for (const legacyToken of ['hsl(162, 30%', 'hsl(162, 26%', 'hsl(216,', 'hsl(215,', 'hsla(214,', 'hsl(198,', '#0b0f14', '#0d1117', '#111827', 'rgba(10, 15, 23', 'rgba(4, 12, 9']) {
      assert.equal(cssText.includes(legacyToken), false, `admin.css should not contain dark/legacy color ${legacyToken}`);
    }

    const appCssRes = await fetch(`${baseUrl}/css/styles.css`);
    assert.equal(appCssRes.status, 200);
    const appCssText = await appCssRes.text();
    assert.ok(appCssText.includes('--bg-canvas: hsl(154, 28%, 96%)'));
    assert.ok(appCssText.includes('--bg-surface: hsl(0, 0%, 100%)'));
    assert.ok(appCssText.includes('--accent-primary: hsl(158, 84%, 29%)'));
    assert.ok(appCssText.includes('--accent-amber: hsl(34, 92%, 40%)'));
    assert.ok(appCssText.includes('--accent-info: var(--accent-amber)'));
    for (const legacyToken of ['hsl(162, 30%', 'hsl(162, 26%', 'hsl(216,', 'hsl(215,', 'hsla(214,', 'hsl(198,', '#05070b', '#060e0b', '#0b0f14', 'rgba(10, 15, 23', 'rgba(6, 9, 14', 'rgba(8, 20, 15', 'rgba(4, 12, 9']) {
      assert.equal(appCssText.includes(legacyToken), false, `styles.css should not contain dark/legacy color ${legacyToken}`);
    }
    const tabStart = appCssText.indexOf('\n.merchant-tab {');
    const tabEnd = appCssText.indexOf('\n.tab-icon {');
    const pillStart = appCssText.indexOf('\n.btn-capture-pill {');
    const pillEnd = appCssText.indexOf('\n.photo-preview-box {');
    assert.ok(tabStart > 0 && tabEnd > tabStart);
    assert.ok(pillStart > 0 && pillEnd > pillStart);
    const tabRuleBlock = appCssText.slice(tabStart, tabEnd);
    const pillRuleBlock = appCssText.slice(pillStart, pillEnd);
    for (const block of [tabRuleBlock, pillRuleBlock]) {
      assert.ok(block.includes('background-color: rgba(255, 255, 255, 0.92);'));
      assert.ok(block.includes('color: hsl(160, 72%, 20%);'));
      assert.ok(block.includes('border: 1.5px solid var(--accent-primary);'));
    }
    assert.equal(appCssText.includes('.merchant-tabs:not(.edit-mode) .merchant-tab.active'), false);
    assert.equal(appCssText.includes('.merchant-tabs.edit-mode #tab-btn-register'), false);

    const adminPageRes = await fetch(`${baseUrl}/admin`);
    assert.equal(adminPageRes.status, 200);
    const adminPageHtml = await adminPageRes.text();
    assert.ok(adminPageHtml.includes('<meta name="theme-color" content="#f2f8f5" />'));

    const frontPageRes = await fetch(`${baseUrl}/`);
    assert.equal(frontPageRes.status, 200);
    const frontPageHtml = await frontPageRes.text();
    assert.ok(frontPageHtml.includes('<meta name="theme-color" content="#f2f8f5" />'));
    assert.ok(frontPageHtml.includes('id="btn-ctx-cancel"'));
    assert.ok(frontPageHtml.includes('id="btn-close-photo-preview"'));

    for (const modalBackdropId of ['product-drawer-backdrop', 'lightbox-modal', 'action-modal', 'pin-gate-modal']) {
      assert.equal(
        jsText.includes(`$('${modalBackdropId}').addEventListener('click'`),
        false,
        `admin.js must not dismiss ${modalBackdropId} on backdrop click`
      );
    }

    const manifestRes = await fetch(`${baseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifestJson = await manifestRes.json();
    assert.equal(manifestJson.background_color, '#f2f8f5');
    assert.equal(manifestJson.theme_color, '#0c885a');
    assert.ok(cssText.includes('-webkit-user-select: none;'));
    assert.ok(cssText.includes('user-select: none;'));
    assert.ok(cssText.includes('-webkit-touch-callout: none;'));
    assert.ok(cssText.includes('-webkit-user-drag: none;'));
    assert.ok(cssText.includes('input, textarea, [contenteditable="true"]'));
    assert.ok(cssText.includes('user-select: text;'));
  });

  it('externalizes data URIs to deduplicated immutable /api/media files, hydrates backups, and GCs orphans', async () => {
    // 1. Two products sharing the exact same image must deduplicate to a single media file
    const p1Res = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'media-p1',
        name: '圖檔外置商品一',
        price: 120,
        stock: 8,
        photoSlots: [TINY_WEBP_DATA_URI],
        photoFullSlots: [TINY_WEBP_DATA_URI]
      })
    });
    assert.equal(p1Res.status, 201);
    const p1Body = await p1Res.json();
    const mediaUrl1 = p1Body.product.photoFullSlots[0];
    assert.match(mediaUrl1, /^\/api\/media\/[a-f0-9]{24}\.webp$/);

    const p2Res = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'media-p2',
        name: '圖檔外置商品二',
        price: 150,
        stock: 4,
        photoSlots: [TINY_WEBP_DATA_URI],
        photoFullSlots: [TINY_WEBP_DATA_URI]
      })
    });
    assert.equal(p2Res.status, 201);
    const p2Body = await p2Res.json();
    assert.equal(p2Body.product.photoFullSlots[0], mediaUrl1);

    // Verify only 1 file created in data/media
    const mediaFiles = fs.readdirSync(path.join(tmpDir, 'media'));
    assert.equal(mediaFiles.length, 1);

    // 2. Serve binary media with immutable Cache-Control and ETag 304
    const mRes = await fetch(`${baseUrl}${mediaUrl1}`);
    assert.equal(mRes.status, 200);
    assert.equal(mRes.headers.get('content-type'), 'image/webp');
    assert.equal(mRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const etag = mRes.headers.get('etag');
    assert.ok(etag);
    const buf = Buffer.from(await mRes.arrayBuffer());
    assert.deepEqual(buf, Buffer.from(TINY_WEBP_B64, 'base64'));

    const m304 = await fetch(`${baseUrl}${mediaUrl1}`, { headers: { 'If-None-Match': etag } });
    assert.equal(m304.status, 304);

    // Block path traversal on /api/media
    const travRes = await fetch(`${baseUrl}/api/media/..%2fstore.json`);
    assert.equal(travRes.status, 403);

    // 3. Hydrate /api/backup back to self-contained base64 data URI
    const bakRes = await fetch(`${baseUrl}/api/backup`);
    assert.equal(bakRes.status, 200);
    const bakJson = await bakRes.json();
    const bakP1 = bakJson.products.find((p) => p.id === 'media-p1');
    assert.equal(bakP1.photoFullSlots[0], TINY_WEBP_DATA_URI);

    // 4. Create an orphan media file via PNG upload then delete both reference or upload distinct and replace
    const upRes = await fetch(`${baseUrl}/api/admin/products/media-p1/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slotIndex: 1,
        fullDataUrl: TINY_PNG_DATA_URI,
        thumbDataUrl: TINY_PNG_DATA_URI
      })
    });
    assert.equal(upRes.status, 200);
    const upData = await upRes.json();
    const pngUrl = upData.product.photoFullSlots[1];
    assert.match(pngUrl, /^\/api\/media\/[a-f0-9]{24}\.png$/);
    assert.equal(fs.readdirSync(path.join(tmpDir, 'media')).length, 2);

    // Delete PNG slot 1 -> orphan file remains until GC runs
    const delSlotRes = await fetch(`${baseUrl}/api/admin/products/media-p1/photos/1`, {
      method: 'DELETE'
    });
    assert.equal(delSlotRes.status, 200);
    const delSlotData = await delSlotRes.json();
    assert.equal(delSlotData.product.photoFullSlots[1], null);

    const gcRes = await fetch(`${baseUrl}/api/admin/media/gc`, { method: 'POST' });
    assert.equal(gcRes.status, 200);
    const gcData = await gcRes.json();
    assert.equal(gcData.deletedFiles, 1);
    assert.ok(gcData.freedBytes > 0);
    assert.equal(gcData.remainingFiles, 1);
  });

  it('resolves admin table row thumbnail from first existing slot photo across upload and delete', async () => {
    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'first-photo-p1',
        name: '首圖順位測試商品',
        price: 99,
        stock: 5,
        thumbnail: '',
        photoSlots: [null, null, null],
        photoFullSlots: [null, null, TINY_PNG_DATA_URI]
      })
    });
    assert.equal(createRes.status, 201);

    const listSlot2Res = await fetch(`${baseUrl}/api/admin/products?q=${encodeURIComponent('首圖順位測試商品')}`);
    assert.equal(listSlot2Res.status, 200);
    const listSlot2Data = await listSlot2Res.json();
    assert.equal(listSlot2Data.items.length, 1);
    const slot2Url = listSlot2Data.items[0].thumbnail;
    assert.match(slot2Url, /^\/api\/media\/[a-f0-9]{24}\.png$/);

    const uploadSlot0Res = await fetch(`${baseUrl}/api/admin/products/first-photo-p1/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slotIndex: 0,
        fullDataUrl: TINY_WEBP_DATA_URI,
        thumbDataUrl: TINY_WEBP_DATA_URI
      })
    });
    assert.equal(uploadSlot0Res.status, 200);

    const listSlot0Res = await fetch(`${baseUrl}/api/admin/products?q=${encodeURIComponent('首圖順位測試商品')}`);
    assert.equal(listSlot0Res.status, 200);
    const listSlot0Data = await listSlot0Res.json();
    assert.equal(listSlot0Data.items[0].thumbnail, TINY_WEBP_DATA_URI);

    const delSlot0Res = await fetch(`${baseUrl}/api/admin/products/first-photo-p1/photos/0`, {
      method: 'DELETE'
    });
    assert.equal(delSlot0Res.status, 200);

    const listFallbackRes = await fetch(`${baseUrl}/api/admin/products?q=${encodeURIComponent('首圖順位測試商品')}`);
    assert.equal(listFallbackRes.status, 200);
    const listFallbackData = await listFallbackRes.json();
    assert.equal(listFallbackData.items[0].thumbnail, slot2Url);

    const delSlot2Res = await fetch(`${baseUrl}/api/admin/products/first-photo-p1/photos/2`, {
      method: 'DELETE'
    });
    assert.equal(delSlot2Res.status, 200);

    const listEmptyRes = await fetch(`${baseUrl}/api/admin/products?q=${encodeURIComponent('首圖順位測試商品')}`);
    assert.equal(listEmptyRes.status, 200);
    const listEmptyData = await listEmptyRes.json();
    assert.equal(listEmptyData.items[0].thumbnail, '');

    const cleanRes = await fetch(`${baseUrl}/api/products/first-photo-p1`, { method: 'DELETE' });
    assert.equal(cleanRes.status, 200);
  });

  it('updates minStock via product edit endpoint and refreshes low-stock alert summary', async () => {
    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'minstock-p1',
        name: '低庫提醒測試商品',
        category: '測試類',
        price: 120,
        cost: 60,
        stock: 8,
        minStock: 5
      })
    });
    assert.equal(createRes.status, 201);

    const detailBeforeRes = await fetch(`${baseUrl}/api/admin/products/minstock-p1`);
    assert.equal(detailBeforeRes.status, 200);
    const detailBefore = await detailBeforeRes.json();
    assert.equal(detailBefore.product.minStock, 5);
    assert.equal(detailBefore.product.stockStatus, 'ok');

    const sumBeforeRes = await fetch(`${baseUrl}/api/admin/summary`);
    assert.equal(sumBeforeRes.status, 200);
    const sumBefore = await sumBeforeRes.json();

    const patchHighRes = await fetch(`${baseUrl}/api/products/minstock-p1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minStock: 10 })
    });
    assert.equal(patchHighRes.status, 200);

    const detailHighRes = await fetch(`${baseUrl}/api/admin/products/minstock-p1`);
    assert.equal(detailHighRes.status, 200);
    const detailHigh = await detailHighRes.json();
    assert.equal(detailHigh.product.minStock, 10);
    assert.equal(detailHigh.product.stockStatus, 'low');

    const sumHighRes = await fetch(`${baseUrl}/api/admin/summary`);
    assert.equal(sumHighRes.status, 200);
    const sumHigh = await sumHighRes.json();
    assert.equal(sumHigh.lowStockCount, sumBefore.lowStockCount + 1);

    const patchZeroRes = await fetch(`${baseUrl}/api/products/minstock-p1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minStock: 0 })
    });
    assert.equal(patchZeroRes.status, 200);

    const detailZeroRes = await fetch(`${baseUrl}/api/admin/products/minstock-p1`);
    assert.equal(detailZeroRes.status, 200);
    const detailZero = await detailZeroRes.json();
    assert.equal(detailZero.product.minStock, 0);
    assert.equal(detailZero.product.stockStatus, 'ok');

    const sumZeroRes = await fetch(`${baseUrl}/api/admin/summary`);
    assert.equal(sumZeroRes.status, 200);
    const sumZero = await sumZeroRes.json();
    assert.equal(sumZero.lowStockCount, sumBefore.lowStockCount);

    const delRes = await fetch(`${baseUrl}/api/products/minstock-p1`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  });

  it('supports per-product expiryWarnDays and highlights low/zero stock and expiring dates in inventory table', async () => {
    const dt20 = new Date(Date.now() + 20 * 86400000);
    const dateIn20Days = `${dt20.getFullYear()}-${String(dt20.getMonth() + 1).padStart(2, '0')}-${String(dt20.getDate()).padStart(2, '0')}`;

    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'expwarn-p1',
        name: '到期預警測試商品',
        category: '測試類',
        price: 150,
        cost: 70,
        stock: 8,
        minStock: 5,
        expiryDate: dateIn20Days
      })
    });
    assert.equal(createRes.status, 201);

    const defDetail = await (await fetch(`${baseUrl}/api/admin/products/expwarn-p1`)).json();
    assert.equal(defDetail.product.expiryWarnDays, 30);
    assert.equal(defDetail.product.expiryStatus, 'soon');

    const sumBefore = await (await fetch(`${baseUrl}/api/admin/summary`)).json();

    // Narrow threshold to 10 days -> 20 days away is now 'ok'
    const patch10Res = await fetch(`${baseUrl}/api/products/expwarn-p1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiryWarnDays: 10 })
    });
    assert.equal(patch10Res.status, 200);

    const detail10 = await (await fetch(`${baseUrl}/api/admin/products/expwarn-p1`)).json();
    assert.equal(detail10.product.expiryWarnDays, 10);
    assert.equal(detail10.product.expiryStatus, 'ok');

    const sum10 = await (await fetch(`${baseUrl}/api/admin/summary`)).json();
    assert.equal(sum10.expiringAlertCount, sumBefore.expiringAlertCount - 1);

    const filterExcl = await (
      await fetch(`${baseUrl}/api/admin/products?filter=expiring&q=${encodeURIComponent('到期預警測試商品')}`)
    ).json();
    assert.equal(filterExcl.total, 0);

    // Raise threshold to 25 days -> 20 days away becomes 'soon'
    const patch25Res = await fetch(`${baseUrl}/api/products/expwarn-p1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiryWarnDays: 25 })
    });
    assert.equal(patch25Res.status, 200);

    const detail25 = await (await fetch(`${baseUrl}/api/admin/products/expwarn-p1`)).json();
    assert.equal(detail25.product.expiryWarnDays, 25);
    assert.equal(detail25.product.expiryStatus, 'soon');

    const sum25 = await (await fetch(`${baseUrl}/api/admin/summary`)).json();
    assert.equal(sum25.expiringAlertCount, sumBefore.expiringAlertCount);

    const filterIncl = await (
      await fetch(`${baseUrl}/api/admin/products?filter=expiring&q=${encodeURIComponent('到期預警測試商品')}`)
    ).json();
    assert.equal(filterIncl.total, 1);

    // Setting expiryWarnDays: 0 must persist as 0 (not fallback to 30)
    const patchZeroRes = await fetch(`${baseUrl}/api/products/expwarn-p1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiryWarnDays: 0 })
    });
    assert.equal(patchZeroRes.status, 200);
    const detailZero = await (await fetch(`${baseUrl}/api/admin/products/expwarn-p1`)).json();
    assert.equal(detailZero.product.expiryWarnDays, 0);
    assert.equal(detailZero.product.expiryStatus, 'ok');

    // Verify table cell warning / danger CSS classes emitted by renderStockCell & renderExpiryCell
    const jsText = await (await fetch(`${baseUrl}/js/admin.js`)).text();
    const fnStart = jsText.indexOf('function renderStockCell(');
    const fnEnd = jsText.indexOf('function renderInventoryTable(');
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const cellBox = {
      escapeHtml: (s) =>
        String(s == null ? '' : s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
    };
    const vm = require('node:vm');
    vm.createContext(cellBox);
    vm.runInContext(jsText.slice(fnStart, fnEnd), cellBox, { filename: 'admin-cell-render.js' });

    const okStockHtml = cellBox.renderStockCell({ stock: 10, stockStatus: 'ok' });
    assert.ok(okStockHtml.includes('class="cell-val"'));
    assert.equal(okStockHtml.includes('cell-val-warn'), false);
    assert.equal(okStockHtml.includes('cell-val-danger'), false);

    const lowStockHtml = cellBox.renderStockCell({ stock: 3, stockStatus: 'low' });
    assert.ok(lowStockHtml.includes('class="cell-val cell-val-warn"'));

    const outStockHtml = cellBox.renderStockCell({ stock: 0, stockStatus: 'out' });
    assert.ok(outStockHtml.includes('class="cell-val cell-val-danger"'));

    const okExpHtml = cellBox.renderExpiryCell({ expiryDate: dateIn20Days, expiryStatus: 'ok', daysToExpiry: 20 });
    assert.ok(okExpHtml.includes('class="cell-val"'));
    assert.equal(okExpHtml.includes('cell-val-warn'), false);

    const soonExpHtml = cellBox.renderExpiryCell({ expiryDate: dateIn20Days, expiryStatus: 'soon', daysToExpiry: 20 });
    assert.ok(soonExpHtml.includes('class="cell-val cell-val-warn"'));
    assert.equal(soonExpHtml.includes('天到期'), false);
    assert.equal(soonExpHtml.includes('今日到期'), false);
    assert.equal(soonExpHtml.includes('badge warn'), false);
    assert.equal(soonExpHtml.includes('stock-hint'), false);

    const todayExpHtml = cellBox.renderExpiryCell({ expiryDate: dateIn20Days, expiryStatus: 'soon', daysToExpiry: 0 });
    assert.ok(todayExpHtml.includes('class="cell-val cell-val-warn"'));
    assert.equal(todayExpHtml.includes('今日到期'), false);
    assert.equal(todayExpHtml.includes('stock-hint'), false);

    const expExpHtml = cellBox.renderExpiryCell({ expiryDate: '2024-01-01', expiryStatus: 'expired', daysToExpiry: -5 });
    assert.ok(expExpHtml.includes('class="cell-val cell-val-warn"'));
    assert.ok(expExpHtml.includes('已過期'));

    const delRes = await fetch(`${baseUrl}/api/products/expwarn-p1`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  });

  it('provides O(1) indexed search, filtering, sorting, pagination, lean rows, ETag 304, and <50ms at 1000 items', async () => {
    await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ products: [] })
    });

    const today = new Date();
    const fmtDate = (offsetDays) => {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offsetDays);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    const batch = [];
    for (let i = 0; i < 1000; i++) {
      let stock = 25 + (i % 50);
      let expiryDate = fmtDate(180);
      let category = i % 2 === 0 ? '飲料' : '零食';
      let thumbnail = i % 10 === 0 ? '' : TINY_WEBP_DATA_URI;
      if (i === 1) {
        stock = 2; // low_stock (minStock 5)
        category = '特調';
        expiryDate = fmtDate(-2); // expired
      } else if (i === 2) {
        stock = 0; // out_of_stock + low_stock
        expiryDate = fmtDate(7); // soon (within 30d)
      }
      batch.push({
        id: `perf-${i}`,
        sku: `SKU-${String(i).padStart(4, '0')}`,
        barcode: i === 1 ? '4710999888777' : '',
        name: i === 1 ? '黃金烏龍拿鐵' : `測試商品-${i}`,
        category,
        price: 30 + (i % 100),
        cost: 15,
        stock,
        minStock: 5,
        location: `B-${(i % 20) + 1}`,
        expiryDate,
        thumbnail,
        descriptors: ['q1:heavy-vec-1', 'q1:heavy-vec-2'],
        neuralDescriptors: ['N2:heavy-neural'],
        photoFullSlots: i % 10 === 0 ? [] : [TINY_WEBP_DATA_URI],
        updatedAt: 1700000000000 + i
      });
    }

    const bulkRes = await fetch(`${baseUrl}/api/products/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ products: batch })
    });
    assert.equal(bulkRes.status, 200);

    // Summary check
    const sumRes = await fetch(`${baseUrl}/api/admin/summary`);
    assert.equal(sumRes.status, 200);
    const sum = await sumRes.json();
    assert.equal(sum.totalProducts, 1000);
    assert.equal(sum.lowStockCount, 2);
    assert.equal(sum.outOfStockCount, 1);
    assert.equal(sum.expiredCount, 1);
    assert.equal(sum.expiringSoonCount, 1);
    assert.equal(sum.noPhotoCount, 100);

    // Search + speed benchmark (< 50ms uncached across 1,000 products)
    const t0 = performance.now();
    const listRes = await fetch(`${baseUrl}/api/admin/products?q=${encodeURIComponent('黃金烏龍拿鐵')}&limit=25`);
    const elapsedUncached = performance.now() - t0;
    assert.equal(listRes.status, 200);
    assert.ok(elapsedUncached < 50, `Expected < 50ms search over 1000 items, took ${elapsedUncached.toFixed(2)}ms`);

    const listData = await listRes.json();
    assert.equal(listData.total, 1);
    assert.equal(listData.items[0].id, 'perf-1');
    assert.equal(listData.items[0].stockStatus, 'low');
    assert.equal(listData.items[0].expiryStatus, 'expired');
    assert.equal(listData.items[0].descriptorCount, 2);
    assert.equal(listData.items[0].neuralCount, 1);
    // Lean projection omits heavy arrays
    assert.equal(listData.items[0].descriptors, undefined);
    assert.equal(listData.items[0].neuralDescriptors, undefined);
    assert.equal(listData.items[0].photoFullSlots, undefined);
    assert.equal(listData.items[0].photoSlots, undefined);

    // ETag 304 cache hit + timing
    const etag = listRes.headers.get('etag');
    assert.ok(etag);
    const cachedHitRes = await fetch(`${baseUrl}/api/admin/products?q=${encodeURIComponent('黃金烏龍拿鐵')}&limit=25`, {
      headers: { 'If-None-Match': etag }
    });
    assert.equal(cachedHitRes.status, 304);
    assert.equal(cachedHitRes.headers.get('x-cache'), 'HIT');

    // Filter checks: out_of_stock, expiring, no_photo, sort stock_asc
    const outRes = await (await fetch(`${baseUrl}/api/admin/products?filter=out_of_stock`)).json();
    assert.equal(outRes.total, 1);
    assert.equal(outRes.items[0].id, 'perf-2');

    const expRes = await (await fetch(`${baseUrl}/api/admin/products?filter=expiring&sort=expiry_asc`)).json();
    assert.equal(expRes.total, 2);
    assert.equal(expRes.items[0].id, 'perf-1');
    assert.equal(expRes.items[1].id, 'perf-2');

    const noPhotoRes = await (await fetch(`${baseUrl}/api/admin/products?filter=no_photo`)).json();
    assert.equal(noPhotoRes.total, 100);

    // Mutation bumps revision and invalidates old ETag
    await fetch(`${baseUrl}/api/products/perf-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stock: 30 })
    });
    const afterMutateRes = await fetch(`${baseUrl}/api/admin/products?q=${encodeURIComponent('黃金烏龍拿鐵')}&limit=25`, {
      headers: { 'If-None-Match': etag }
    });
    assert.equal(afterMutateRes.status, 200);
    const afterMutate = await afterMutateRes.json();
    assert.equal(afterMutate.items[0].stock, 30);
    assert.equal(afterMutate.items[0].stockStatus, 'ok');
  });

  it('searches by exact price, exact cost, and product name scoped within the selected category', async () => {
    await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        products: [
          { id: 'c-1', name: '黃金烏龍拿鐵', category: '飲料', price: 65, cost: 28, stock: 12 },
          { id: 'c-2', name: '黃金烏龍拿鐵', category: '飲料', price: 75, cost: 35, stock: 8 },
          { id: 'c-3', name: '翡翠檸檬綠', category: '飲料', price: 65, cost: 20, stock: 5 },
          { id: 'c-4', name: '四季春青茶', category: '飲料', price: 45, cost: 28, stock: 10 },
          { id: 'c-5', name: '可樂 650ml', category: '飲料', price: 165, cost: 128, spec: '黃金紅茶', stock: 3 },
          { id: 'c-6', name: '免費試喝組', category: '飲料', price: 0, cost: 0, stock: 2 },
          { id: 'c-7', name: '黃金烏龍拿鐵', category: '零食', price: 65, cost: 28, stock: 20 }
        ]
      })
    });

    const drinkCat = encodeURIComponent('飲料');

    // 1. Name search inside selected category matches same-name items only (excludes other category and spec decoy)
    const nameRes = await (
      await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=${encodeURIComponent('黃金烏龍拿鐵')}`)
    ).json();
    assert.deepEqual(nameRes.items.map((x) => x.id).sort(), ['c-1', 'c-2']);

    // 2. Price search inside selected category (supports plain digits, NT$, and fullwidth numbers; rejects 165 & 650ml)
    for (const qVal of ['65', 'NT$ 65', '６５']) {
      const priceRes = await (
        await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=${encodeURIComponent(qVal)}`)
      ).json();
      assert.deepEqual(priceRes.items.map((x) => x.id).sort(), ['c-1', 'c-3']);
    }

    // 3. Cost search inside selected category (excludes 128 and other category)
    const costRes = await (await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=28`)).json();
    assert.deepEqual(costRes.items.map((x) => x.id).sort(), ['c-1', 'c-4']);

    // 4. Zero numeric search works cleanly without falsy bug
    const zeroRes = await (await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=0`)).json();
    assert.deepEqual(zeroRes.items.map((x) => x.id), ['c-6']);

    // 5. Explicit price/cost field prefixes isolate price vs cost strictly
    const onlyPriceRes = await (
      await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=${encodeURIComponent('價格:65')}`)
    ).json();
    assert.deepEqual(onlyPriceRes.items.map((x) => x.id).sort(), ['c-1', 'c-3']);

    const onlyCostRes = await (
      await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=${encodeURIComponent('成本:28')}`)
    ).json();
    assert.deepEqual(onlyCostRes.items.map((x) => x.id).sort(), ['c-1', 'c-4']);

    const missPriceRes = await (
      await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=${encodeURIComponent('價格:28')}`)
    ).json();
    assert.equal(missPriceRes.total, 0);

    const missCostRes = await (
      await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&q=${encodeURIComponent('成本:65')}`)
    ).json();
    assert.equal(missCostRes.total, 0);

    // 6. All-category query includes matching products across both categories
    const allCatRes = await (await fetch(`${baseUrl}/api/admin/products?category=all&q=65`)).json();
    assert.deepEqual(allCatRes.items.map((x) => x.id).sort(), ['c-1', 'c-3', 'c-7']);

    // 7. Cost sorting (cost_desc / cost_asc) and default name_asc + limit=50 pagination behavior
    const costDescRes = await (await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&sort=cost_desc`)).json();
    assert.deepEqual(
      costDescRes.items.map((x) => x.cost),
      [128, 35, 28, 28, 20, 0]
    );
    const costAscRes = await (await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}&sort=cost_asc`)).json();
    assert.deepEqual(
      costAscRes.items.map((x) => x.cost),
      [0, 20, 28, 28, 35, 128]
    );

    const defaultRes = await (await fetch(`${baseUrl}/api/admin/products?category=${drinkCat}`)).json();
    assert.equal(defaultRes.limit, 50);
    assert.equal(defaultRes.totalPages, 1);
    const sortedNames = defaultRes.items.map((x) => x.name);
    assert.deepEqual(
      sortedNames,
      sortedNames.slice().sort((a, b) => a.localeCompare(b, 'zh-Hant'))
    );
  });

  it('supports atomic batch updates, CSV formula-safe export, and RFC 4180 CSV import', async () => {
    await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        products: [
          { id: 'b-1', sku: 'SKU-B1', name: '=CMD()', price: 100, stock: 10, minStock: 5, category: 'A' },
          { id: 'b-2', sku: 'SKU-B2', name: '普通商品,含逗號', price: 200, stock: 4, minStock: 5, category: 'B' }
        ]
      })
    });

    // Batch stock adjust
    const batchAdj = await fetch(`${baseUrl}/api/admin/products/batch`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['b-1', 'b-2'], action: 'adjust_stock', value: 5 })
    });
    assert.equal(batchAdj.status, 200);
    const batchAdjData = await batchAdj.json();
    assert.equal(batchAdjData.affectedCount, 2);

    const b1Detail = await (await fetch(`${baseUrl}/api/admin/products/b-1`)).json();
    assert.equal(b1Detail.product.stock, 15);

    // Export CSV with BOM & formula neutralization
    const expRes = await fetch(`${baseUrl}/api/admin/products/export.csv`);
    assert.equal(expRes.status, 200);
    const csvBuf = Buffer.from(await expRes.arrayBuffer());
    assert.deepEqual(Array.from(csvBuf.subarray(0, 3)), [0xef, 0xbb, 0xbf]);
    const csvOut = csvBuf.toString('utf8');
    assert.ok(csvOut.startsWith('\uFEFFID,商品編號(SKU),'));
    assert.ok(csvOut.includes('"\'=CMD()"'));
    assert.ok(csvOut.includes('"普通商品,含逗號"'));

    // Import CSV (upserts SKU-B1, creates new row with quoted comma spec, skips bad row without name)
    const importCsvPayload = [
      '商品編號(SKU),品名,類別,售價,成本,存量,備註',
      'SKU-B1,=CMD()更新,更新類,120,60,99,"第一行說明,逗號測試"',
      'SKU-NEW,"新品,手工焙茶",茶飲,85,40,12,"含""雙引號""備註"',
      'SKU-BAD,,飲品,50,20,5,缺少品名應跳過'
    ].join('\r\n');

    const impRes = await fetch(`${baseUrl}/api/admin/products/import.csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csv: importCsvPayload })
    });
    assert.equal(impRes.status, 200);
    const impData = await impRes.json();
    assert.equal(impData.created, 1);
    assert.equal(impData.updated, 1);
    assert.equal(impData.skipped, 1);
    assert.equal(impData.errors[0].row, 4);

    const b1After = await (await fetch(`${baseUrl}/api/admin/products/b-1`)).json();
    assert.equal(b1After.product.price, 120);
    assert.equal(b1After.product.stock, 99);
    assert.equal(b1After.product.category, '更新類');

    // Batch delete b-2
    const batchDel = await fetch(`${baseUrl}/api/admin/products/batch`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['b-2'], action: 'delete' })
    });
    assert.equal(batchDel.status, 200);
    const b2Missing = await fetch(`${baseUrl}/api/admin/products/b-2`);
    assert.equal(b2Missing.status, 404);
  });

  it('enforces PIN login sessions, 401 gating on /api/admin/*, 429 brute-force limit, and telemetry metrics', async () => {
    process.env.VISIONPOS_ADMIN_PIN = '1357';

    // Unauthenticated admin request returns 401
    const unauthRes = await fetch(`${baseUrl}/api/admin/products`);
    assert.equal(unauthRes.status, 401);

    const statusUnauth = await (await fetch(`${baseUrl}/api/admin/auth/status`)).json();
    assert.equal(statusUnauth.pinRequired, true);
    assert.equal(statusUnauth.authenticated, false);

    // X-Admin-Pin header still accepted
    const headerOk = await fetch(`${baseUrl}/api/admin/telemetry`, {
      headers: { 'x-admin-pin': '1357' }
    });
    assert.equal(headerOk.status, 200);
    const tel = await headerOk.json();
    assert.equal(tel.ok, true);
    assert.ok(tel.memory && tel.memory.rssMB > 0);
    assert.ok(tel.latency && tel.latency.totalRequests > 0);
    assert.ok(tel.storage && typeof tel.storage.mediaFileCount === 'number');

    // Valid PIN login sets HttpOnly SameSite=Strict cookie
    const loginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1357' })
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('jiku_admin_sid='));
    assert.ok(setCookie.includes('HttpOnly'));
    const cookiePair = setCookie.split(';')[0];

    // Cookie unlocks /api/admin/*
    const cookieSummary = await fetch(`${baseUrl}/api/admin/summary`, {
      headers: { Cookie: cookiePair }
    });
    assert.equal(cookieSummary.status, 200);

    // Logout destroys session
    const logoutRes = await fetch(`${baseUrl}/api/admin/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookiePair }
    });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await fetch(`${baseUrl}/api/admin/summary`, {
      headers: { Cookie: cookiePair }
    });
    assert.equal(afterLogout.status, 401);

    // 8 bad attempts -> 9th attempt triggers 429 rate limit
    for (let i = 0; i < 8; i++) {
      const badLogin = await fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '0000' })
      });
      assert.equal(badLogin.status, 403);
    }
    const lockedRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1357' })
    });
    assert.equal(lockedRes.status, 429);
  });

  it('syncs compressed portable backups to/from mock Google Drive API via RS256 JWT without leaking private keys', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

    // Local mock Google Drive & OAuth2 server
    const driveFiles = new Map();
    let nextFileCounter = 1;
    let createCalls = 0;
    let patchCalls = 0;

    const mockDriveServer = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks);

      if (urlObj.pathname === '/token' && req.method === 'POST') {
        const params = new URLSearchParams(rawBody.toString('utf8'));
        assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
        assert.ok(params.get('assertion'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'mock-access-token-123', expires_in: 3600 }));
        return;
      }

      if (req.headers.authorization !== 'Bearer mock-access-token-123') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      // Check file accessibility GET /drive/v3/files/:id
      if (urlObj.pathname.startsWith('/drive/v3/files/') && req.method === 'GET') {
        const fid = decodeURIComponent(urlObj.pathname.slice('/drive/v3/files/'.length));
        const entry = driveFiles.get(fid);
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        if (urlObj.searchParams.get('alt') === 'media') {
          res.writeHead(200, { 'Content-Type': 'application/gzip' });
          res.end(entry.content);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: entry.id, name: entry.name, trashed: false }));
        return;
      }

      // List files by folder query GET /drive/v3/files
      if (urlObj.pathname === '/drive/v3/files' && req.method === 'GET') {
        const list = Array.from(driveFiles.values()).map((f) => ({ id: f.id, name: f.name }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files: list }));
        return;
      }

      // Create multipart upload POST /upload/drive/v3/files
      if (urlObj.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
        createCalls++;
        const ctype = req.headers['content-type'] || '';
        const bMatch = /boundary=([^;\s]+)/i.exec(ctype);
        assert.ok(bMatch);
        const boundary = bMatch[1];
        const marker = Buffer.from(`Content-Type: application/gzip\r\n\r\n`, 'utf8');
        const endBoundary = Buffer.from(`\r\n--${boundary}--`, 'utf8');
        const startIdx = rawBody.indexOf(marker) + marker.length;
        const endIdx = rawBody.indexOf(endBoundary, startIdx);
        const gzContent = rawBody.subarray(startIdx, endIdx);

        const fid = `mock-gd-file-${nextFileCounter++}`;
        driveFiles.set(fid, { id: fid, name: '即庫系統-資料庫備份.json.gz', content: Buffer.from(gzContent) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: fid, name: '即庫系統-資料庫備份.json.gz' }));
        return;
      }

      // In-place overwrite PATCH /upload/drive/v3/files/:id
      if (urlObj.pathname.startsWith('/upload/drive/v3/files/') && req.method === 'PATCH') {
        patchCalls++;
        const fid = decodeURIComponent(urlObj.pathname.slice('/upload/drive/v3/files/'.length));
        const entry = driveFiles.get(fid);
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        entry.content = Buffer.from(rawBody);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: fid, name: entry.name }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockDriveServer.listen(0, '127.0.0.1', resolve));
    const mockAddr = mockDriveServer.address();
    const mockBase = `http://127.0.0.1:${mockAddr.port}`;
    process.env.GDRIVE_API_BASE = mockBase;

    try {
      // Seed product with externalized image
      await fetch(`${baseUrl}/api/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          products: [
            {
              id: 'gd-prod-1',
              name: '雲端同步測試商品',
              price: 250,
              stock: 18,
              photoSlots: [TINY_WEBP_DATA_URI],
              photoFullSlots: [TINY_WEBP_DATA_URI]
            }
          ]
        })
      });

      const saJson = JSON.stringify({
        type: 'service_account',
        project_id: 'jiku-mock',
        client_email: 'jiku-bot@jiku-mock.iam.gserviceaccount.com',
        private_key: privPem
      });

      // 1. Save config and assert private key is NEVER leaked back
      const cfgRes = await fetch(`${baseUrl}/api/admin/gdrive/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceAccountJson: saJson,
          folderId: 'mock-folder-001',
          autoSyncIntervalSec: 0
        })
      });
      assert.equal(cfgRes.status, 200);
      const cfgRaw = await cfgRes.text();
      assert.equal(cfgRaw.includes('PRIVATE KEY'), false);
      const cfgData = JSON.parse(cfgRaw);
      assert.equal(cfgData.gdrive.configured, true);
      assert.equal(cfgData.gdrive.principal, 'jiku-bot@jiku-mock.iam.gserviceaccount.com');

      // 2. First push creates file with gzip-compressed hydrated snapshot
      const push1 = await (await fetch(`${baseUrl}/api/admin/gdrive/push`, { method: 'POST' })).json();
      assert.equal(push1.ok, true);
      assert.equal(createCalls, 1);
      assert.equal(patchCalls, 0);

      const storedBuf = driveFiles.get(push1.fileId).content;
      const decompressed = JSON.parse(zlib.gunzipSync(storedBuf).toString('utf8'));
      assert.equal(decompressed.products[0].photoFullSlots[0], TINY_WEBP_DATA_URI);

      // 3. Second push overwrites in-place via PATCH
      const push2 = await (await fetch(`${baseUrl}/api/admin/gdrive/push`, { method: 'POST' })).json();
      assert.equal(push2.ok, true);
      assert.equal(createCalls, 1);
      assert.equal(patchCalls, 1);

      // 4. Wipe local store, then pull from Google Drive & verify restoration + media re-externalization
      await fetch(`${baseUrl}/api/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ products: [] })
      });
      const pullRes = await (await fetch(`${baseUrl}/api/admin/gdrive/pull`, { method: 'POST' })).json();
      assert.equal(pullRes.ok, true);
      assert.equal(pullRes.restoredProducts, 1);

      const restored = await (await fetch(`${baseUrl}/api/admin/products/gd-prod-1`)).json();
      assert.equal(restored.product.name, '雲端同步測試商品');
      assert.match(restored.product.photoFullSlots[0], /^\/api\/media\/[a-f0-9]{24}\.webp$/);
    } finally {
      delete process.env.GDRIVE_API_BASE;
      await new Promise((resolve) => mockDriveServer.close(resolve));
    }
  });

  it('real-time syncs frontend-created, edited, bulk-synced, and deleted categories over lite SSE without ghost categories', async () => {
    await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ products: [] })
    });

    const events = [];
    const waiters = [];
    const pushEvent = (evt) => {
      events.push(evt);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(evt)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(evt);
        }
      }
    };
    const nextEvent = (pred) => {
      const existing = events.find(pred);
      if (existing) {
        events.splice(events.indexOf(existing), 1);
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          pred,
          resolve: (evt) => {
            const idx = events.indexOf(evt);
            if (idx >= 0) events.splice(idx, 1);
            resolve(evt);
          },
          timer: setTimeout(() => {
            const wIdx = waiters.indexOf(waiter);
            if (wIdx >= 0) waiters.splice(wIdx, 1);
            reject(new Error('Timed out waiting for SSE category event'));
          }, 2000)
        };
        waiters.push(waiter);
      });
    };

    let sseReq;
    try {
      const initPromise = nextEvent((e) => e.event === 'init');

      await new Promise((resolve, reject) => {
        sseReq = http.get(`${baseUrl}/api/events?deviceType=Admin-Web&lite=1`, (res) => {
          assert.equal(res.statusCode, 200);
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buf += chunk;
            let sepIdx;
            while ((sepIdx = buf.indexOf('\n\n')) !== -1) {
              const rawFrame = buf.slice(0, sepIdx);
              buf = buf.slice(sepIdx + 2);
              let evName = 'message';
              const dataLines = [];
              for (const line of rawFrame.split('\n')) {
                if (line.startsWith(':')) continue;
                if (line.startsWith('event:')) evName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length > 0) {
                pushEvent({ event: evName, data: JSON.parse(dataLines.join('\n')) });
              }
            }
          });
          resolve();
        });
        sseReq.on('error', reject);
      });

      const initEv = await initPromise;
      assert.equal(initEv.data.payload.lite, true);
      assert.deepEqual(initEv.data.payload.categories, []);

      // 1. Frontend registers product with brand-new category (trimmed)
      const upsertWaiter = nextEvent(
        (e) =>
          e.event === 'product_upserted' &&
          e.data.payload.product &&
          e.data.payload.product.id === 'cat-1'
      );
      const createRes = await fetch(`${baseUrl}/api/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'cat-1',
          name: '抹茶蛋糕',
          category: '  手作甜點  ',
          price: 120,
          cost: 50,
          stock: 6
        })
      });
      assert.equal(createRes.status, 201);
      const upsertEv = await upsertWaiter;
      assert.equal(upsertEv.data.payload.lite, true);
      assert.equal(upsertEv.data.payload.product.category, '手作甜點');
      assert.equal(upsertEv.data.payload.product.descriptors, undefined);
      assert.deepEqual(upsertEv.data.payload.categories, [{ name: '手作甜點', count: 1 }]);

      // 2. Editing category in-place removes old category cleanly (zero ghost category)
      const patchWaiter = nextEvent(
        (e) =>
          e.event === 'product_upserted' &&
          e.data.payload.product &&
          e.data.payload.product.category === '季節限定'
      );
      const patchRes = await fetch(`${baseUrl}/api/products/cat-1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: '季節限定' })
      });
      assert.equal(patchRes.status, 200);
      const patchEv = await patchWaiter;
      assert.deepEqual(patchEv.data.payload.categories, [{ name: '季節限定', count: 1 }]);

      // 3. Bulk outbox sync adds second category without sending full products array to lite SSE
      const bulkWaiter = nextEvent(
        (e) =>
          e.event === 'products_synced' &&
          Array.isArray(e.data.payload.categories) &&
          e.data.payload.categories.length === 2
      );
      const bulkRes = await fetch(`${baseUrl}/api/products/bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          products: [
            { id: 'cat-2', name: '芒果雪花冰', category: '冰品', price: 150, cost: 60, stock: 5 }
          ]
        })
      });
      assert.equal(bulkRes.status, 200);
      const bulkEv = await bulkWaiter;
      assert.equal(bulkEv.data.payload.lite, true);
      assert.equal(bulkEv.data.payload.products, undefined);
      assert.deepEqual(
        bulkEv.data.payload.categories.map((c) => c.name).sort(),
        ['冰品', '季節限定']
      );

      // 4. Deleting product removes category from live menu & summary
      const delWaiter = nextEvent(
        (e) => e.event === 'product_deleted' && e.data.payload.id === 'cat-1'
      );
      const delRes = await fetch(`${baseUrl}/api/products/cat-1`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const delEv = await delWaiter;
      assert.deepEqual(delEv.data.payload.categories, [{ name: '冰品', count: 1 }]);

      const sumRes = await (await fetch(`${baseUrl}/api/admin/summary`)).json();
      assert.deepEqual(sumRes.categories, [{ name: '冰品', count: 1 }]);
    } finally {
      for (const w of waiters) clearTimeout(w.timer);
      if (sseReq) sseReq.destroy();
    }
  });

  it('enforces capture-phase contextmenu, selectstart, and dragstart guards while allowing editable targets', async () => {
    const vm = require('node:vm');
    const jsRes = await fetch(`${baseUrl}/js/admin.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();

    const startIdx = jsText.indexOf('function isEditableSelectionTarget(');
    const endIdx = jsText.indexOf('async function init(');
    assert.ok(startIdx > 0 && endIdx > startIdx);
    const guardSource = jsText.slice(startIdx, endIdx);

    const listeners = [];
    const mockDocument = {
      addEventListener(type, fn, capture) {
        listeners.push({ type, fn, capture });
      }
    };
    const sandbox = { document: mockDocument };
    vm.createContext(sandbox);
    vm.runInContext(`${guardSource}\nsetupInteractionGuards();`, sandbox, { filename: 'admin-guards.js' });

    assert.deepEqual(
      listeners.map((l) => [l.type, l.capture]),
      [
        ['contextmenu', true],
        ['selectstart', true],
        ['dragstart', true]
      ]
    );

    const dispatch = (type, target) => {
      const ev = {
        type,
        target,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        }
      };
      for (const l of listeners) {
        if (l.type === type) l.fn(ev);
      }
      return ev;
    };

    assert.equal(dispatch('contextmenu', { tagName: 'DIV' }).defaultPrevented, true);
    assert.equal(dispatch('contextmenu', { tagName: 'TD' }).defaultPrevented, true);
    assert.equal(dispatch('contextmenu', { tagName: 'INPUT' }).defaultPrevented, true);

    assert.equal(dispatch('selectstart', { tagName: 'DIV' }).defaultPrevented, true);
    assert.equal(dispatch('selectstart', { nodeType: 3, parentElement: { tagName: 'TD' } }).defaultPrevented, true);
    assert.equal(dispatch('selectstart', { tagName: 'INPUT' }).defaultPrevented, false);
    assert.equal(dispatch('selectstart', { tagName: 'TEXTAREA' }).defaultPrevented, false);
    assert.equal(dispatch('selectstart', { tagName: 'DIV', isContentEditable: true }).defaultPrevented, false);
    assert.equal(dispatch('selectstart', { nodeType: 3, parentElement: { tagName: 'SPAN', isContentEditable: true } }).defaultPrevented, false);

    assert.equal(dispatch('dragstart', { tagName: 'IMG' }).defaultPrevented, true);
    assert.equal(dispatch('dragstart', { tagName: 'A' }).defaultPrevented, true);
  });

  it('opens row right-click context menu on table items to trigger edit drawer or delete confirmation modal', async () => {
    const vm = require('node:vm');
    const jsRes = await fetch(`${baseUrl}/js/admin.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();

    const tableStart = jsText.indexOf('function findRowItem(');
    const tableEnd = jsText.indexOf('async function openEditDrawer(');
    const bindStart = jsText.indexOf('// Row Right-Click Context Menu');
    const bindEnd = jsText.indexOf('// Generic Action Modal & Lightbox');
    assert.ok(tableStart > 0 && tableEnd > tableStart);
    assert.ok(bindStart > 0 && bindEnd > bindStart);

    const makeClassList = (initial = []) => {
      const set = new Set(initial);
      return {
        add: (...c) => c.forEach((x) => set.add(x)),
        remove: (...c) => c.forEach((x) => set.delete(x)),
        contains: (c) => set.has(c)
      };
    };

    const makeEl = (initialClasses = [], extras = {}) => {
      const listeners = new Map();
      return Object.assign(
        {
          classList: makeClassList(initialClasses),
          style: {},
          attrs: new Map(),
          getAttribute(k) {
            return this.attrs.has(k) ? this.attrs.get(k) : null;
          },
          setAttribute(k, v) {
            this.attrs.set(k, String(v));
          },
          addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
          },
          trigger(type, ev = {}) {
            const list = listeners.get(type) || [];
            for (const fn of list) fn(ev);
          },
          closest() {
            return null;
          }
        },
        extras
      );
    };

    const btnEdit = makeEl();
    const btnDelete = makeEl();
    const rowMenu = makeEl(['hidden'], {
      offsetWidth: 152,
      offsetHeight: 84,
      contains(target) {
        return target === rowMenu || target === btnEdit || target === btnDelete;
      }
    });
    const tbody = makeEl();
    const rowEl = makeEl();
    rowEl.setAttribute('data-id', 'p1');
    rowEl.closest = (sel) => (sel === 'tr[data-id]' || sel === 'tr' ? rowEl : null);
    const cellEl = makeEl([], {
      closest: (sel) => (sel === 'tr[data-id]' || sel === 'tr' ? rowEl : null)
    });

    const docListeners = new Map();
    const winListeners = new Map();
    const openedDrawerIds = [];
    const deletedItems = [];
    const prodItem = { id: 'p1', name: '精品拿鐵', price: 120, cost: 60, stock: 5 };

    const elements = new Map([
      ['inventory-tbody', tbody],
      ['row-context-menu', rowMenu],
      ['btn-row-ctx-edit', btnEdit],
      ['btn-row-ctx-delete', btnDelete]
    ]);

    const sandbox = {
      state: { items: [prodItem] },
      contextMenuItem: null,
      contextMenuRowEl: null,
      $: (id) => elements.get(id) || null,
      openEditDrawer: (id) => openedDrawerIds.push(id),
      confirmDeleteProduct: (item) => deletedItems.push(item),
      document: {
        addEventListener(type, fn) {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        }
      },
      window: {
        innerWidth: 400,
        innerHeight: 300,
        addEventListener(type, fn) {
          if (!winListeners.has(type)) winListeners.set(type, []);
          winListeners.get(type).push(fn);
        }
      }
    };

    const snippet = [
      jsText.slice(tableStart, tableEnd),
      'setupTableDelegation();',
      jsText.slice(bindStart, bindEnd)
    ].join('\n');

    vm.createContext(sandbox);
    vm.runInContext(snippet, sandbox, { filename: 'admin-row-ctx.js' });

    const makeCtxEvent = (target, clientX = 390, clientY = 290) => ({
      type: 'contextmenu',
      target,
      clientX,
      clientY,
      defaultPrevented: false,
      stopPropagationCalled: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.stopPropagationCalled = true;
      }
    });

    // 0. Left-clicking product name or thumbnail does not open the edit drawer
    tbody.trigger('click', { target: cellEl });
    assert.deepEqual(openedDrawerIds, []);

    // 1. Right-clicking near bottom-right corner opens menu clamped within viewport and highlights row
    const openEv = makeCtxEvent(cellEl, 390, 290);
    tbody.trigger('contextmenu', openEv);
    assert.equal(openEv.defaultPrevented, true);
    assert.equal(openEv.stopPropagationCalled, true);
    assert.equal(rowMenu.classList.contains('hidden'), false);
    assert.equal(rowEl.classList.contains('ctx-active'), true);
    assert.equal(rowMenu.style.left, '240px');
    assert.equal(rowMenu.style.top, '208px');

    // 2. Clicking 編輯 closes menu, removes highlight, and opens edit drawer
    btnEdit.trigger('click');
    assert.equal(rowMenu.classList.contains('hidden'), true);
    assert.equal(rowEl.classList.contains('ctx-active'), false);
    assert.deepEqual(openedDrawerIds, ['p1']);

    // 3. Re-opening and clicking 刪除 closes menu and triggers delete confirmation modal
    tbody.trigger('contextmenu', makeCtxEvent(cellEl, 80, 60));
    assert.equal(rowMenu.classList.contains('hidden'), false);
    assert.equal(rowMenu.style.left, '80px');
    assert.equal(rowMenu.style.top, '60px');
    btnDelete.trigger('click');
    assert.equal(rowMenu.classList.contains('hidden'), true);
    assert.equal(deletedItems.length, 1);
    assert.equal(deletedItems[0].id, 'p1');

    // 4. Right-clicking outside a product row dismisses the context menu
    tbody.trigger('contextmenu', makeCtxEvent(cellEl, 80, 60));
    assert.equal(rowMenu.classList.contains('hidden'), false);
    for (const fn of docListeners.get('contextmenu') || []) {
      fn(makeCtxEvent({ tagName: 'DIV' }, 10, 10));
    }
    assert.equal(rowMenu.classList.contains('hidden'), true);

    // 5. Right-clicking inside tbody outside tr[data-id] closes the menu cleanly
    tbody.trigger('contextmenu', makeCtxEvent(cellEl, 80, 60));
    assert.equal(rowMenu.classList.contains('hidden'), false);
    tbody.trigger('contextmenu', makeCtxEvent({ closest: () => null }, 10, 10));
    assert.equal(rowMenu.classList.contains('hidden'), true);
  });

  it('keeps the selected KPI status card active on repeated clicks without reverting to all', async () => {
    const vm = require('node:vm');
    const jsRes = await fetch(`${baseUrl}/js/admin.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();

    const syncStart = jsText.indexOf('function syncKpiActiveCards()');
    const syncEnd = jsText.indexOf('async function loadProducts()');
    const clickStart = jsText.indexOf("$('kpi-strip').addEventListener('click'");
    const clickEnd = jsText.indexOf('// Search & Filters');
    assert.ok(syncStart > 0 && syncEnd > syncStart);
    assert.ok(clickStart > 0 && clickEnd > clickStart);

    const makeCard = (id, filterVal, initialActive = false) => {
      const classes = new Set(initialActive ? ['kpi-card', 'active'] : ['kpi-card']);
      return {
        id,
        classList: {
          toggle(cls, force) {
            if (force) classes.add(cls);
            else classes.delete(cls);
            return classes.has(cls);
          },
          contains: (cls) => classes.has(cls)
        },
        getAttribute(k) {
          return k === 'data-filter' ? filterVal : null;
        }
      };
    };

    const cardAll = makeCard('kpi-card-all', 'all', true);
    const cardCost = makeCard('kpi-card-cost', 'all');
    const cardValue = makeCard('kpi-card-value', 'all');
    const cardLow = makeCard('kpi-card-low', 'low_stock');
    const cardOut = makeCard('kpi-card-out', 'out_of_stock');
    const cardExpiry = makeCard('kpi-card-expiry', 'expiring');
    const allCards = [cardAll, cardCost, cardValue, cardLow, cardOut, cardExpiry];

    const kpiStripListeners = [];
    const kpiStrip = {
      addEventListener(type, fn) {
        if (type === 'click') kpiStripListeners.push(fn);
      }
    };
    const filterStatus = { value: 'all' };
    let refreshCount = 0;

    const elements = new Map([
      ['kpi-strip', kpiStrip],
      ['filter-status', filterStatus]
    ]);

    const sandbox = {
      state: { filter: 'all', page: 3 },
      $: (id) => elements.get(id) || null,
      document: {
        querySelectorAll(sel) {
          return sel === '#kpi-strip .kpi-card' ? allCards : [];
        }
      },
      refreshInventoryNow: () => {
        refreshCount += 1;
      }
    };

    const snippet = [
      jsText.slice(syncStart, syncEnd),
      jsText.slice(clickStart, clickEnd)
    ].join('\n');

    vm.createContext(sandbox);
    vm.runInContext(snippet, sandbox, { filename: 'admin-kpi-click.js' });
    assert.equal(kpiStripListeners.length, 1);

    const clickCard = (card) => {
      kpiStripListeners[0]({
        target: {
          closest(sel) {
            return sel === '.kpi-card' ? card : null;
          }
        }
      });
    };

    // Clicking 低庫預警 3 times always stays on low_stock
    for (let i = 0; i < 3; i++) {
      clickCard(cardLow);
      assert.equal(sandbox.state.filter, 'low_stock');
      assert.equal(sandbox.state.page, 1);
      assert.equal(filterStatus.value, 'low_stock');
      assert.equal(cardLow.classList.contains('active'), true);
      assert.equal(cardAll.classList.contains('active'), false);
    }

    // Clicking 無庫預警 3 times always stays on out_of_stock
    for (let i = 0; i < 3; i++) {
      clickCard(cardOut);
      assert.equal(sandbox.state.filter, 'out_of_stock');
      assert.equal(filterStatus.value, 'out_of_stock');
      assert.equal(cardOut.classList.contains('active'), true);
      assert.equal(cardLow.classList.contains('active'), false);
      assert.equal(cardAll.classList.contains('active'), false);
    }

    // Clicking 效期預警 3 times always stays on expiring
    for (let i = 0; i < 3; i++) {
      clickCard(cardExpiry);
      assert.equal(sandbox.state.filter, 'expiring');
      assert.equal(filterStatus.value, 'expiring');
      assert.equal(cardExpiry.classList.contains('active'), true);
      assert.equal(cardOut.classList.contains('active'), false);
      assert.equal(cardAll.classList.contains('active'), false);
    }

    // Explicitly clicking 庫存商品 returns to all
    clickCard(cardAll);
    assert.equal(sandbox.state.filter, 'all');
    assert.equal(filterStatus.value, 'all');
    assert.equal(cardAll.classList.contains('active'), true);
    assert.equal(cardExpiry.classList.contains('active'), false);
    assert.equal(refreshCount, 10);
  });

  it('populates search-box category & status dropdown menus and updates active filters on selection', async () => {
    const vm = require('node:vm');
    const jsRes = await fetch(`${baseUrl}/js/admin.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();

    const catStart = jsText.indexOf('function renderCategoryOptions(');
    const catEnd = jsText.indexOf('function renderSummary(');
    const helperStart = jsText.indexOf('function positionDropdownMenu(');
    const helperEnd = jsText.indexOf('function setupTableDelegation()');
    const bindStart = jsText.indexOf("if ($('btn-category-trigger')) {");
    const bindEnd = jsText.indexOf('// Generic Action Modal & Lightbox');
    assert.ok(catStart > 0 && catEnd > catStart);
    assert.ok(helperStart > 0 && helperEnd > helperStart);
    assert.ok(bindStart > 0 && bindEnd > bindStart);

    const makeMockEl = (initialClasses = [], extras = {}) => {
      const classes = new Set(initialClasses);
      const attrs = new Map();
      const listeners = new Map();
      return Object.assign(
        {
          style: {},
          textContent: '',
          value: '',
          classList: {
            add: (...c) => c.forEach((x) => classes.add(x)),
            remove: (...c) => c.forEach((x) => classes.delete(x)),
            toggle(cls, force) {
              if (force === undefined) {
                if (classes.has(cls)) classes.delete(cls);
                else classes.add(cls);
              } else if (force) {
                classes.add(cls);
              } else {
                classes.delete(cls);
              }
              return classes.has(cls);
            },
            contains: (c) => classes.has(c)
          },
          getAttribute(k) {
            return attrs.has(k) ? attrs.get(k) : null;
          },
          setAttribute(k, v) {
            attrs.set(k, String(v));
          },
          addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
          },
          trigger(type, ev = {}) {
            for (const fn of listeners.get(type) || []) fn(ev);
          },
          getBoundingClientRect() {
            return { top: 80, bottom: 110, left: 200, right: 320 };
          }
        },
        extras
      );
    };

    const makeOptionBtn = (attrName, val, label) => {
      const btn = makeMockEl(val === 'all' ? ['sort-menu-item', 'active'] : ['sort-menu-item'], {
        closest(sel) {
          return sel === `.sort-menu-item[${attrName}]` ? btn : null;
        },
        querySelector(sel) {
          return sel === 'span' ? { textContent: label } : null;
        }
      });
      btn.setAttribute(attrName, val);
      return btn;
    };

    let catOptionBtns = [makeOptionBtn('data-category-value', 'all', '全部類別')];
    let catMenuHtml = '';
    const catMenu = makeMockEl(['sort-dropdown-menu', 'filter-dropdown-menu', 'hidden'], {
      offsetWidth: 112,
      offsetHeight: 160,
      querySelectorAll(sel) {
        return sel === '.sort-menu-item[data-category-value]' ? catOptionBtns : [];
      }
    });
    Object.defineProperty(catMenu, 'innerHTML', {
      get: () => catMenuHtml,
      set: (val) => {
        catMenuHtml = String(val);
        catOptionBtns = [];
        const re = /data-category-value="([^"]+)"[^>]*><span>([^<]+)<\/span>/g;
        let match;
        while ((match = re.exec(catMenuHtml)) !== null) {
          catOptionBtns.push(makeOptionBtn('data-category-value', match[1], match[2]));
        }
      }
    });

    const statusOptionBtns = [
      makeOptionBtn('data-status-value', 'all', '全部狀態'),
      makeOptionBtn('data-status-value', 'low_stock', '低庫預警'),
      makeOptionBtn('data-status-value', 'out_of_stock', '無庫預警'),
      makeOptionBtn('data-status-value', 'expiring', '效期預警')
    ];
    const statusMenu = makeMockEl(['sort-dropdown-menu', 'filter-dropdown-menu', 'hidden'], {
      offsetWidth: 112,
      offsetHeight: 150,
      querySelectorAll(sel) {
        return sel === '.sort-menu-item[data-status-value]' ? statusOptionBtns : [];
      }
    });

    const filterCategory = makeMockEl([], { value: 'all', innerHTML: '' });
    const filterStatus = makeMockEl([], { value: 'all' });
    const catTrigger = makeMockEl(['search-filter-trigger']);
    const catLabel = makeMockEl([], { textContent: '全部類別' });
    const statusTrigger = makeMockEl(['search-filter-trigger']);
    const statusLabel = makeMockEl([], { textContent: '全部狀態' });
    const sortTrigger = makeMockEl(['th-sort-trigger']);
    const sortMenu = makeMockEl(['sort-dropdown-menu', 'hidden']);
    const sortLabel = makeMockEl([], { textContent: '品名排序' });
    const sortSelect = makeMockEl([], { value: 'name_asc' });
    const searchInput = makeMockEl([], { value: '拿鐵' });

    const elements = new Map([
      ['filter-category', filterCategory],
      ['category-dropdown-menu', catMenu],
      ['btn-category-trigger', catTrigger],
      ['category-trigger-label', catLabel],
      ['filter-status', filterStatus],
      ['status-dropdown-menu', statusMenu],
      ['btn-status-trigger', statusTrigger],
      ['status-trigger-label', statusLabel],
      ['btn-sort-trigger', sortTrigger],
      ['sort-dropdown-menu', sortMenu],
      ['sort-trigger-label', sortLabel],
      ['sort-select', sortSelect],
      ['search-input', searchInput]
    ]);

    let syncKpiCalls = 0;
    let refreshCalls = 0;
    const sandbox = {
      state: { category: 'all', filter: 'all', sort: 'name_asc', q: '', page: 2, categoriesSignature: '' },
      searchDebounceTimer: null,
      clearTimeout,
      escapeHtml: (s) => String(s == null ? '' : s),
      $: (id) => elements.get(id) || null,
      document: { documentElement: { clientWidth: 1024, clientHeight: 768 } },
      window: { innerWidth: 1024, innerHeight: 768 },
      closeRowContextMenu: () => {},
      closeSlotContextMenu: () => {},
      syncKpiActiveCards: () => {
        syncKpiCalls += 1;
      },
      refreshInventoryNow: () => {
        refreshCalls += 1;
      }
    };

    const snippet = [
      jsText.slice(catStart, catEnd),
      jsText.slice(helperStart, helperEnd),
      jsText.slice(bindStart, bindEnd)
    ].join('\n');

    vm.createContext(sandbox);
    vm.runInContext(snippet, sandbox, { filename: 'admin-search-filters.js' });

    // 1. Dynamic category sync populates #category-dropdown-menu and preserves default state
    sandbox.renderCategoryOptions([{ name: '咖啡飲品' }, { name: '烘焙甜點' }]);
    assert.equal(catOptionBtns.length, 3);
    assert.ok(filterCategory.innerHTML.includes('咖啡飲品'));
    assert.equal(catLabel.textContent, '全部類別');
    assert.equal(catTrigger.classList.contains('has-filter'), false);

    // 2. Clicking category trigger opens #category-dropdown-menu; selecting 咖啡飲品 updates filter
    catTrigger.trigger('click');
    assert.equal(catMenu.classList.contains('hidden'), false);
    assert.equal(catTrigger.getAttribute('aria-expanded'), 'true');
    catMenu.trigger('click', { target: catOptionBtns[1] });
    assert.equal(sandbox.state.category, '咖啡飲品');
    assert.equal(sandbox.state.q, '拿鐵');
    assert.equal(sandbox.state.page, 1);
    assert.equal(filterCategory.value, '咖啡飲品');
    assert.equal(catLabel.textContent, '咖啡飲品');
    assert.equal(catTrigger.classList.contains('has-filter'), true);
    assert.equal(catMenu.classList.contains('hidden'), true);
    assert.equal(refreshCalls, 1);

    // 3. Clicking status trigger opens #status-dropdown-menu; selecting 低庫預警 updates state & KPI sync
    statusTrigger.trigger('click');
    assert.equal(statusMenu.classList.contains('hidden'), false);
    assert.equal(statusTrigger.getAttribute('aria-expanded'), 'true');
    statusMenu.trigger('click', { target: statusOptionBtns[1] });
    assert.equal(sandbox.state.filter, 'low_stock');
    assert.equal(filterStatus.value, 'low_stock');
    assert.equal(statusLabel.textContent, '低庫預警');
    assert.equal(statusTrigger.classList.contains('has-filter'), true);
    assert.equal(statusMenu.classList.contains('hidden'), true);
    assert.equal(syncKpiCalls, 1);
    assert.equal(refreshCalls, 2);
  });

  it('renders centered red product name title, hides description, and aligns 取消/刪除 left-right in confirmDeleteProduct modal', async () => {
    const vm = require('node:vm');
    const jsRes = await fetch(`${baseUrl}/js/admin.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();

    const start = jsText.indexOf('function openActionModal(');
    const end = jsText.indexOf('function openLightbox(');
    assert.ok(start > 0 && end > start);

    const makeEl = (initialClasses = [], extras = {}) => {
      const classes = new Set(initialClasses);
      return Object.assign(
        {
          textContent: '',
          innerHTML: '',
          className: '',
          value: '',
          type: 'text',
          placeholder: '',
          classList: {
            add: (...c) => c.forEach((x) => classes.add(x)),
            remove: (...c) => c.forEach((x) => classes.delete(x)),
            toggle(cls, force) {
              if (force === undefined) {
                if (classes.has(cls)) classes.delete(cls);
                else classes.add(cls);
              } else if (force) {
                classes.add(cls);
              } else {
                classes.delete(cls);
              }
              return classes.has(cls);
            },
            contains: (c) => classes.has(c)
          }
        },
        extras
      );
    };

    const titleEl = makeEl();
    const descEl = makeEl(['modal-desc']);
    const actionsEl = makeEl(['btn-row', 'end']);
    const confirmBtn = makeEl();
    const inputWrap = makeEl(['field-group', 'hidden']);
    const inputLabel = makeEl();
    const inputEl = makeEl();
    const modalBackdrop = makeEl(['modal-backdrop', 'hidden']);

    const elements = new Map([
      ['action-modal-title', titleEl],
      ['action-modal-desc', descEl],
      ['action-modal-actions', actionsEl],
      ['btn-action-confirm', confirmBtn],
      ['action-modal-input-wrap', inputWrap],
      ['action-modal-input-label', inputLabel],
      ['action-modal-input', inputEl],
      ['action-modal', modalBackdrop]
    ]);

    const sandbox = {
      activeActionCallback: null,
      $: (id) => elements.get(id) || null,
      escapeHtml: (s) =>
        String(s == null ? '' : s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;'),
      setTimeout
    };

    vm.createContext(sandbox);
    vm.runInContext(jsText.slice(start, end), sandbox, { filename: 'admin-delete-modal.js' });

    sandbox.confirmDeleteProduct({ id: 'p1', name: '精品拿鐵 <測試>' });
    assert.equal(titleEl.innerHTML, '確定刪除 <span class="modal-title-danger">精品拿鐵 &lt;測試&gt;</span> ？');
    assert.equal(titleEl.classList.contains('modal-title-centered'), true);
    assert.equal(descEl.textContent, '');
    assert.equal(descEl.classList.contains('hidden'), true);
    assert.equal(actionsEl.classList.contains('between'), true);
    assert.equal(actionsEl.classList.contains('end'), false);
    assert.equal(confirmBtn.textContent, '刪除');
    assert.equal(confirmBtn.className, 'btn btn-sm btn-danger');
    assert.equal(modalBackdrop.classList.contains('hidden'), false);

    // Subsequent standard openActionModal restores plain title, description, and right-aligned buttons
    sandbox.openActionModal({ title: '一般確認', desc: '詳細說明', confirmLabel: '確定' });
    assert.equal(titleEl.textContent, '一般確認');
    assert.equal(titleEl.classList.contains('modal-title-centered'), false);
    assert.equal(descEl.textContent, '詳細說明');
    assert.equal(descEl.classList.contains('hidden'), false);
    assert.equal(actionsEl.classList.contains('between'), false);
    assert.equal(actionsEl.classList.contains('end'), true);
    assert.equal(confirmBtn.textContent, '確定');
  });

  it('restricts price/cost/stock/minStock/expiryWarnDays to Arabic digits and enforces fixed-slash XXXX / XX / XX expiry in admin drawer', async () => {
    const vm = require('node:vm');
    const storageEngine = require('../lib/storage-engine');
    const jsRes = await fetch(`${baseUrl}/js/admin.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();

    const start = jsText.indexOf('function sanitizeDigitsOnly(');
    const end = jsText.indexOf('function openActionModal(');
    assert.ok(start > 0 && end > start);

    const makeClassList = (initial = []) => {
      const set = new Set(initial);
      return {
        add: (...c) => c.forEach((x) => set.add(x)),
        remove: (...c) => c.forEach((x) => set.delete(x)),
        contains: (c) => set.has(c),
        toggle: (c, force) => {
          const next = force === undefined ? !set.has(c) : Boolean(force);
          if (next) set.add(c);
          else set.delete(c);
          return next;
        }
      };
    };

    let focusedId = null;
    const expiryGroupListeners = new Map();
    const expirySegsListeners = new Map();
    const expiryGroup = {
      id: 'edit-expiry-group',
      classList: makeClassList(),
      addEventListener(type, fn) {
        if (!expiryGroupListeners.has(type)) expiryGroupListeners.set(type, []);
        expiryGroupListeners.get(type).push(fn);
      },
      trigger(type, ev = {}) {
        const eventObj = Object.assign({ type, target: expiryGroup, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, ev);
        for (const fn of expiryGroupListeners.get(type) || []) fn(eventObj);
        return eventObj;
      }
    };
    const expirySegments = {
      id: 'edit-expiry-segments',
      addEventListener(type, fn) {
        if (!expirySegsListeners.has(type)) expirySegsListeners.set(type, []);
        expirySegsListeners.get(type).push(fn);
      },
      trigger(type, ev = {}) {
        const eventObj = Object.assign({ type, target: expirySegments, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, ev);
        for (const fn of expirySegsListeners.get(type) || []) fn(eventObj);
        return eventObj;
      }
    };

    const makeInput = (id, initial = '', customGroup = null) => {
      const listeners = new Map();
      const group = customGroup || { classList: makeClassList() };
      const inp = {
        id,
        value: initial,
        group,
        selectionStart: null,
        selectionEnd: null,
        setSelectionRange(s, e) {
          this.selectionStart = s;
          this.selectionEnd = e;
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        trigger(type, ev = {}) {
          const eventObj = Object.assign({ type, target: inp, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, ev);
          for (const fn of listeners.get(type) || []) fn(eventObj);
          return eventObj;
        },
        closest: (sel) => (sel === '.input-inline-group' ? group : null),
        focus: () => {
          focusedId = id;
        }
      };
      return inp;
    };

    const editName = makeInput('edit-name', '特選咖啡豆');
    const editCategory = makeInput('edit-category', '咖啡');
    const editSpec = makeInput('edit-spec', '中深焙');
    const numericIds = ['edit-price', 'edit-cost', 'edit-stock', 'edit-min-stock', 'edit-expiry-warn-days'];
    const numInputs = Object.fromEntries(numericIds.map((id) => [id, makeInput(id)]));
    const expiryYear = makeInput('edit-expiry-year', '', expiryGroup);
    const expiryMonth = makeInput('edit-expiry-month', '', expiryGroup);
    const expiryDay = makeInput('edit-expiry-day', '', expiryGroup);
    const expiryInp = makeInput('edit-expiry', '', expiryGroup);

    const elements = new Map([
      ['edit-name', editName],
      ['edit-category', editCategory],
      ['edit-spec', editSpec],
      ['edit-expiry-group', expiryGroup],
      ['edit-expiry-segments', expirySegments],
      ['edit-expiry-year', expiryYear],
      ['edit-expiry-month', expiryMonth],
      ['edit-expiry-day', expiryDay],
      ['edit-expiry', expiryInp],
      ...Object.entries(numInputs)
    ]);

    const sentPayloads = [];
    const toastMsgs = [];
    const sandbox = {
      state: { drawerMode: 'edit', drawerProductId: 'p-digit-1' },
      $: (id) => elements.get(id) || null,
      invalidateCachedEtags: () => {},
      apiFetch: async (_url, opts) => {
        sentPayloads.push(JSON.parse(opts.body));
        return { ok: true, json: async () => ({ ok: true }) };
      },
      showToast: (msg, isErr) => { toastMsgs.push({ msg, isErr }); },
      closeDrawer: () => {},
      refreshInventoryNow: () => {}
    };

    const setupSnippet = [
      jsText.slice(start, end),
      'bindDigitsOnlyInput($("edit-price"));',
      'bindDigitsOnlyInput($("edit-cost"));',
      'bindDigitsOnlyInput($("edit-stock"));',
      'bindDigitsOnlyInput($("edit-min-stock"));',
      'bindExpiryDateInput(getEditExpiryControl());',
      'bindDigitsOnlyInput($("edit-expiry-warn-days"));'
    ].join('\n');

    vm.createContext(sandbox);
    vm.runInContext(setupSnippet, sandbox, { filename: 'admin-digits-only.js' });

    const segmentIds = ['edit-expiry-year', 'edit-expiry-month', 'edit-expiry-day'];
    for (const id of [...numericIds, ...segmentIds]) {
      const inp = elements.get(id);
      assert.equal(inp.trigger('keydown', { key: 'a' }).defaultPrevented, true, `${id} blocks letters`);
      assert.equal(inp.trigger('keydown', { key: '-' }).defaultPrevented, true, `${id} blocks hyphen`);
      assert.equal(inp.trigger('keydown', { key: '.' }).defaultPrevented, true, `${id} blocks decimal dot`);
      assert.equal(inp.trigger('keydown', { key: '/' }).defaultPrevented, true, `${id} blocks slash`);
      assert.equal(inp.trigger('keydown', { key: '7' }).defaultPrevented, false, `${id} allows ASCII digit`);
      const expectCrossSlashBackspace = id === 'edit-expiry-month' || id === 'edit-expiry-day';
      assert.equal(
        inp.trigger('keydown', { key: 'Backspace' }).defaultPrevented,
        expectCrossSlashBackspace,
        `${id} Backspace handling`
      );
      assert.equal(inp.trigger('keydown', { key: 'v', ctrlKey: true }).defaultPrevented, false, `${id} allows Ctrl+V`);
      assert.equal(inp.trigger('beforeinput', { inputType: 'insertText', data: '．' }).defaultPrevented, true, `${id} blocks non-ASCII insertText`);
      assert.equal(inp.trigger('beforeinput', { inputType: 'insertText', data: '8' }).defaultPrevented, false, `${id} allows ASCII digit insertText`);
    }

    for (const id of numericIds) {
      const inp = numInputs[id];
      inp.value = 'NT$ １２34.5a-';
      inp.trigger('input');
      assert.equal(inp.value, '345', `${id} strips non-digits and full-width digits on input`);
    }

    // Segmented expiry auto-advances Year -> Month -> Day, syncs hidden value, and caps at 8 digits
    expiryYear.value = '2027';
    expiryYear.setSelectionRange(4, 4);
    expiryYear.trigger('input');
    assert.equal(focusedId, 'edit-expiry-month');
    assert.equal(expiryInp.value, '2027 /  / ');

    // Overflow typing beyond 4 digits in Year spills into Month
    expiryYear.value = '20270';
    expiryYear.trigger('input');
    assert.equal(expiryYear.value, '2027');
    assert.equal(expiryMonth.value, '0');
    assert.equal(focusedId, 'edit-expiry-month');

    expiryMonth.value = '06';
    expiryMonth.setSelectionRange(2, 2);
    expiryMonth.trigger('input');
    assert.equal(focusedId, 'edit-expiry-day');

    expiryDay.value = '01';
    expiryDay.setSelectionRange(2, 2);
    expiryDay.trigger('input');
    assert.equal(expiryInp.value, '2027 / 06 / 01');
    assert.equal(expiryDay.trigger('keydown', { key: '9' }).defaultPrevented, true);

    // Non-deletable slash: Backspace in empty Day deletes Month's last digit without deleting '/'
    expiryDay.value = '';
    expiryDay.trigger('input');
    assert.equal(expiryDay.trigger('keydown', { key: 'Backspace' }).defaultPrevented, true);
    assert.equal(focusedId, 'edit-expiry-month');
    assert.equal(expiryYear.value, '2027');
    assert.equal(expiryMonth.value, '0');
    assert.equal(expiryInp.value, '2027 / 0 / ');

    // Non-deletable slash: Backspace at start of Month deletes Year's last digit without merging Month into Year
    expiryMonth.value = '06';
    expiryMonth.selectionStart = 0;
    expiryMonth.selectionEnd = 0;
    assert.equal(expiryMonth.trigger('keydown', { key: 'Backspace' }).defaultPrevented, true);
    assert.equal(focusedId, 'edit-expiry-year');
    assert.equal(expiryYear.value, '202');
    assert.equal(expiryMonth.value, '06');

    // Delete at end of Year jumps to Month cleanly without touching digits
    expiryYear.value = '2027';
    expiryYear.selectionStart = 4;
    expiryYear.selectionEnd = 4;
    assert.equal(expiryYear.trigger('keydown', { key: 'Delete' }).defaultPrevented, true);
    assert.equal(focusedId, 'edit-expiry-month');
    assert.equal(expiryYear.value, '2027');
    assert.equal(expiryMonth.value, '06');

    // Arrow navigation across fixed slashes & clicking container focuses first incomplete segment
    expiryYear.selectionStart = 4;
    expiryYear.selectionEnd = 4;
    assert.equal(expiryYear.trigger('keydown', { key: 'ArrowRight' }).defaultPrevented, true);
    assert.equal(focusedId, 'edit-expiry-month');
    expiryMonth.selectionStart = 0;
    expiryMonth.selectionEnd = 0;
    assert.equal(expiryMonth.trigger('keydown', { key: 'ArrowLeft' }).defaultPrevented, true);
    assert.equal(focusedId, 'edit-expiry-year');
    expirySegments.trigger('click');
    assert.equal(focusedId, 'edit-expiry-day');

    // Paste full delimited date populates all 3 segments cleanly
    expiryYear.trigger('paste', { clipboardData: { getData: () => '2027-09-15' } });
    assert.equal(expiryYear.value, '2027');
    assert.equal(expiryMonth.value, '09');
    assert.equal(expiryDay.value, '15');
    assert.equal(expiryInp.value, '2027 / 09 / 15');

    // IME composition flow cleans up across segments on compositionend
    sandbox.setExpiryControlValue(sandbox.getEditExpiryControl(), '');
    expiryYear.trigger('compositionstart');
    expiryYear.value = '2027-06-30日';
    expiryYear.trigger('input');
    assert.equal(expiryYear.value, '2027-06-30日');
    expiryYear.trigger('compositionend');
    assert.equal(expiryYear.value, '2027');
    assert.equal(expiryMonth.value, '06');
    assert.equal(expiryDay.value, '30');
    assert.equal(expiryInp.value, '2027 / 06 / 30');

    // Focus transfer between segments must NOT mark incomplete date invalid; leaving box does
    sandbox.setExpiryControlValue(sandbox.getEditExpiryControl(), '');
    expiryYear.value = '2027';
    expiryYear.trigger('input');
    expiryYear.trigger('blur', { relatedTarget: expiryMonth });
    assert.equal(expiryGroup.classList.contains('field-invalid'), false);
    expiryMonth.trigger('blur', { relatedTarget: null });
    assert.equal(expiryGroup.classList.contains('field-invalid'), true);

    // Clearing all segments clears hidden value and invalid state
    expiryYear.value = '';
    expiryYear.trigger('input');
    assert.equal(expiryInp.value, '');
    expiryYear.trigger('blur', { relatedTarget: null });
    assert.equal(expiryGroup.classList.contains('field-invalid'), false);

    // Incomplete expiry rejects save, marks field-invalid, and focuses missing Day segment
    numInputs['edit-price'].value = 'NT$ 1,200';
    numInputs['edit-cost'].value = '650元';
    numInputs['edit-stock'].value = '25件';
    numInputs['edit-min-stock'].value = '5個';
    numInputs['edit-expiry-warn-days'].value = '14天';
    sandbox.setExpiryControlValue(sandbox.getEditExpiryControl(), '2027 / 06');
    focusedId = null;
    await sandbox.saveDrawerProduct();
    assert.equal(sentPayloads.length, 0);
    assert.equal(expiryGroup.classList.contains('field-invalid'), true);
    assert.equal(toastMsgs[0].msg, '效期格式須為 XXXX / XX / XX');
    assert.equal(focusedId, 'edit-expiry-day');

    // Completing date saves formatted XXXX / XX / XX payload cleanly
    sandbox.setExpiryControlValue(sandbox.getEditExpiryControl(), '2027-12-31');
    await sandbox.saveDrawerProduct();
    assert.equal(sentPayloads.length, 1);
    assert.equal(expiryGroup.classList.contains('field-invalid'), false);
    assert.deepEqual(
      {
        price: sentPayloads[0].price,
        cost: sentPayloads[0].cost,
        stock: sentPayloads[0].stock,
        minStock: sentPayloads[0].minStock,
        expiryDate: sentPayloads[0].expiryDate,
        expiryWarnDays: sentPayloads[0].expiryWarnDays
      },
      {
        price: 1200,
        cost: 650,
        stock: 25,
        minStock: 5,
        expiryDate: '2027 / 12 / 31',
        expiryWarnDays: 14
      }
    );

    // Backend evaluateExpiry parses "XXXX / XX / XX" cleanly for expiry alerts & sorting
    const expEval = storageEngine.evaluateExpiry('2027 / 01 / 05', 30, Date.UTC(2026, 11, 20));
    assert.equal(expEval.status, 'soon');
    assert.equal(typeof expEval.daysToExpiry, 'number');
    assert.ok(expEval.daysToExpiry > 0 && expEval.daysToExpiry <= 30);

    // Impossible calendar dates must not trigger false alerts in evaluateExpiry
    assert.equal(storageEngine.evaluateExpiry('2026 / 02 / 29', 30, Date.UTC(2026, 1, 15)).status, 'none');
    assert.equal(storageEngine.evaluateExpiry('2026 / 04 / 31', 30, Date.UTC(2026, 3, 20)).status, 'none');

    // isPartialExpiryInvalid flags impossible segments immediately (including standalone month) while allowing valid prefixes
    assert.equal(sandbox.isPartialExpiryInvalid('1999'), true);
    assert.equal(sandbox.isPartialExpiryInvalid('2026 / 2'), true);
    assert.equal(sandbox.isPartialExpiryInvalid(' / 13 / '), true);
    assert.equal(sandbox.isPartialExpiryInvalid(' / 04 / 31'), true);
    assert.equal(sandbox.isPartialExpiryInvalid('2026 / 02 / 3'), true);
    assert.equal(sandbox.isPartialExpiryInvalid('2028 / 02 / 29'), false);
    assert.equal(sandbox.isPartialExpiryInvalid('2027 / 06'), false);
    assert.equal(sandbox.isPartialExpiryInvalid(''), false);

    // Admin saveDrawerProduct blocks invalid Gregorian calendar dates and focuses offending segment
    const payloadsBefore = sentPayloads.length;
    const badCalendarCases = [
      { date: '1999 / 05 / 01', focus: 'edit-expiry-year' },
      { date: '2101 / 01 / 01', focus: 'edit-expiry-year' },
      { date: '2026 / 13 / 10', focus: 'edit-expiry-month' },
      { date: '2026 / 04 / 31', focus: 'edit-expiry-day' },
      { date: '2026 / 02 / 29', focus: 'edit-expiry-day' },
      { date: '2100 / 02 / 29', focus: 'edit-expiry-day' },
      { date: '2028 / 02 / 30', focus: 'edit-expiry-day' }
    ];
    for (const tc of badCalendarCases) {
      expiryGroup.classList.remove('field-invalid');
      sandbox.setExpiryControlValue(sandbox.getEditExpiryControl(), tc.date);
      focusedId = null;
      await sandbox.saveDrawerProduct();
      assert.equal(sentPayloads.length, payloadsBefore, `saveDrawerProduct must reject ${tc.date}`);
      assert.equal(expiryGroup.classList.contains('field-invalid'), true, `expected field-invalid for ${tc.date}`);
      assert.equal(focusedId, tc.focus, `expected focus on ${tc.focus} for ${tc.date}`);
      const lastToast = toastMsgs[toastMsgs.length - 1];
      assert.ok(lastToast && lastToast.isErr && lastToast.msg, `expected error toast for ${tc.date}`);
    }

    // Valid leap-year date and empty optional date save cleanly and clear field-invalid
    sandbox.setExpiryControlValue(sandbox.getEditExpiryControl(), '2028 / 02 / 29');
    await sandbox.saveDrawerProduct();
    assert.equal(sentPayloads.length, payloadsBefore + 1);
    assert.equal(sentPayloads[sentPayloads.length - 1].expiryDate, '2028 / 02 / 29');
    assert.equal(expiryGroup.classList.contains('field-invalid'), false);

    sandbox.setExpiryControlValue(sandbox.getEditExpiryControl(), '');
    await sandbox.saveDrawerProduct();
    assert.equal(sentPayloads.length, payloadsBefore + 2);
    assert.equal(sentPayloads[sentPayloads.length - 1].expiryDate, '');
    assert.equal(expiryGroup.classList.contains('field-invalid'), false);

    // Backend validateExpiryDate enforces 2000-2100, months 01-12, and actual month lengths + leap years
    assert.equal(storageEngine.validateExpiryDate('').ok, true);
    assert.equal(storageEngine.validateExpiryDate('2028 / 02 / 29').ok, true);
    assert.equal(storageEngine.validateExpiryDate('2026 / 07 / 31').ok, true);
    for (const tc of badCalendarCases) {
      const check = storageEngine.validateExpiryDate(tc.date);
      assert.equal(check.ok, false, `validateExpiryDate should reject ${tc.date}`);
      assert.ok(check.error);
    }

    // Live API POST & PATCH reject invalid calendar dates with HTTP 400 and accept valid leap-year date
    const tempId = `cal-val-${Date.now()}`;
    for (const badApiDate of ['2026 / 02 / 29', '2026 / 13 / 01']) {
      const badPost = await fetch(`${baseUrl}/api/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: tempId,
          name: '效期檢驗測試商品',
          category: '測試分類',
          price: 100,
          cost: 50,
          stock: 10,
          minStock: 2,
          expiryDate: badApiDate
        })
      });
      assert.equal(badPost.status, 400, `POST should reject ${badApiDate}`);
      const badPostJson = await badPost.json();
      assert.equal(badPostJson.ok, false);
    }

    const okPost = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: tempId,
        name: '效期檢驗測試商品',
        category: '測試分類',
        price: 100,
        cost: 50,
        stock: 10,
        minStock: 2,
        expiryDate: '2028 / 02 / 29'
      })
    });
    assert.equal(okPost.status, 201);

    for (const badPatchDate of ['2026 / 02 / 29', '2026 / 04 / 31']) {
      const badPatch = await fetch(`${baseUrl}/api/products/${tempId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiryDate: badPatchDate })
      });
      assert.equal(badPatch.status, 400, `PATCH should reject ${badPatchDate}`);
      const badPatchJson = await badPatch.json();
      assert.equal(badPatchJson.ok, false);
    }

    const okPatch = await fetch(`${baseUrl}/api/products/${tempId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiryDate: '2028 / 02 / 29' })
    });
    assert.equal(okPatch.status, 200);

    const cleanupDel = await fetch(`${baseUrl}/api/products/${tempId}`, { method: 'DELETE' });
    assert.equal(cleanupDel.status, 200);
  });
});
