# 即庫系統（VisionPOS Edge `v3.9.0`）完整技術手冊

> **版本與適用範圍**：本手冊對應版本 **`v3.9.0`**（Node.js 零外部相依後端＋極速網頁資料管理後台 `/admin`＋全安卓通用簽章離線 APP `即庫系統.apk`）。整體架構未引入任何第三方 `npm` 套件，全部核心功能僅依賴 Node.js（`>= 18.0.0`）原生標準函式庫與 Vanilla HTML/CSS/JS 實作。

---

## 目錄

1. [系統總覽與架構設計](#1-系統總覽與架構設計)
2. [資料儲存與極速索引引擎](#2-資料儲存與極速索引引擎)
3. [安全認證與防護設計](#3-安全認證與防護設計)
4. [完整 REST API 與 SSE 規格手冊](#4-完整-rest-api-與-sse-規格手冊)
5. [網頁資料後台 (`/admin`) 操作手冊](#5-網頁資料後台-admin-操作手冊)
6. [環境變數完整對照表](#6-環境變數完整對照表)
7. [部署與維運指南（Fedora / Linux / Windows / macOS）](#7-部署與維運指南fedora--linux--windows--macos)
8. [Android APP 視覺引擎與 CI/CD 自動封裝流程](#8-android-app-視覺引擎與-cicd-自動封裝流程)
9. [常見故障排查手冊（Runbook）](#9-常見故障排查手冊runbook)

---

## 1. 系統總覽與架構設計

**即庫系統** 是一套專為門市盤點、即時光學查價建檔與超低延遲庫存管理打造的混合邊緣系統，由兩大部分構成：

- **終端掃描與建檔端（APP / PWA / 單檔 HTML）**：支援即時鏡頭掃描辨識（`CCVD-144 v5` + 離線 MobileNetV2 混合融合）與條碼/QR Code 讀取、10 格多角度拍照建檔，並內建 `IndexedDB v2` 離線優先儲存與 Outbox 斷網補送佇列。
- **零相依資料管理伺服器（Node.js + `/admin`）**：提供二進位圖檔外置串流、`O(1)` 記憶體索引查詢、Brotli/Gzip 預壓縮與 `ETag 304` 快取、管理員 PIN Session 驗證、公式防禦 CSV 批次匯出入、可攜 JSON 備份還原、即時 SSE 多機同步與 Google Drive `.json.gz` 雲端自動備份。

### 系統整體架構圖

```mermaid
flowchart TD
    APP["終端 APP / PWA (Android APK 或瀏覽器)"]
    ADMIN["網頁管理後台 (/admin HTML/CSS/JS)"]
    API["Node.js HTTP/SSE 核心伺服器 (server.js)"]
    AUTH["PIN 驗證與限流模組 (lib/admin-auth.js)"]
    IDX["O(1) 記憶體索引與快取 (CatalogIndex)"]
    MEDIA["二進位圖檔引擎 (data/media/*.webp)"]
    STORE["原子滾動資料檔 (data/store.json + .bak)"]
    LEDGER["每日交易帳本 (data/orders-YYYY-MM-DD.jsonl)"]
    GDRIVE["Google Drive API (json.gz 雲端自動備份/還原)"]

    APP -- "HTTP REST / SSE (/api/events)" --> API
    ADMIN -- "HTTP + ETag 304 / SSE (lite=1)" --> API
    API --> AUTH
    API --> IDX
    IDX -- "SHA-256 外置與去重" --> MEDIA
    API -- "150ms 去抖動原子寫入" --> STORE
    API -- "結帳即時附加寫入" --> LEDGER
    API -- "RS256 JWT / OAuth2 + Gzip" --> GDRIVE
```

### 專案檔案與模組職責表

| 檔案路徑 | 行數 | 核心職責 |
| :--- | :---: | :--- |
| [server.js](../server.js) | 1,822 | HTTP/SSE 伺服器進入點、REST API 路由、Brotli/Gzip 靜態資產快取、原子持久化與 `Server-Timing` 延遲追蹤 |
| [lib/storage-engine.js](../lib/storage-engine.js) | 824 | 二進位圖檔 SHA-256 外置／去重／回填／孤兒垃圾回收、`CatalogIndex` 記憶體索引與預壓縮快取、`LatencyTracker` 環形延遲緩衝區 |
| [lib/admin-auth.js](../lib/admin-auth.js) | 228 | `VISIONPOS_ADMIN_PIN` 常數時間驗證、`HttpOnly` 12 小時滑動 Session Cookie 與單 IP 限流器 |
| [lib/csv-utils.js](../lib/csv-utils.js) | 246 | RFC 4180 CSV 狀態機解析、中英雙語標題對應、UTF-8 BOM 輸出與試算表公式注入中和 |
| [lib/gdrive-sync.js](../lib/gdrive-sync.js) | 549 | `GDriveSync` Service Account RS256 JWT / OAuth2 驗證、`gzip` 備份上傳／下載與背景排程自動同步 |
| [public/admin.html](../public/admin.html) | 557 | 網頁資料管理後台語意化介面結構（庫存總表、匯出入與雲端、效能與裝置、十宮格詳情抽屜） |
| [public/css/admin.css](../public/css/admin.css) | 1,370+ | 零外部資產淺色翡翠綠為主、琥珀色為輔視覺設計系統（前後台一致配色）、等寬數字對齊（`tabular-nums`）與 RWD 響應式斷點 |
| [public/js/admin.js](../public/js/admin.js) | 1,500+ | 事件委派表格、防抖即時搜尋、`ETag 304` 快取追蹤、詳情抽屜編輯、Canvas 相片雙尺寸壓縮與輕量 SSE 同步 |
| [public/index.html](../public/index.html) | 220 | 前台掃描與拍照建檔雙功能極簡介面 |
| [public/js/app.js](../public/js/app.js) | 4,221 | 前台控制器、相機管理、`IndexedDB v2` 儲存、Outbox 佇列與 `BroadcastChannel`/SSE 跨頁同步 |
| [public/js/vision-engine.js](../public/js/vision-engine.js) | 2,443 | `CCVD-144 v5` 視覺指紋、MobileNetV2 神經向量嵌入、雙層融合比對與 16×16 動態休眠省電引擎 |
| [public/sw.js](../public/sw.js) | 90 | Network-First PWA Service Worker（`jiku-system-shell-v390` + ML 模型資產快取 `jiku-ml-assets-v1`） |
| [build-standalone.js](../build-standalone.js) | 86 | 單檔版 HTML 封裝器（內聯 CSS/JS 與 V8 語法校驗），產出 `即庫系統.html` |
| [build-apk.sh](../build-apk.sh) | 111 | 全安卓通用 APK 編譯腳本（API 21–34+、`v1+v2+v3` 三重簽章＋`zipalign`） |
| [MainActivity.java](../android/src/com/visionpos/edge/MainActivity.java) | 556 | Android 原生 WebView 容器（虛擬 HTTPS 來源 `https://visionpos.local/` 與相機/列印橋接） |
| [scripts/gdrive-ci-sync.js](../scripts/gdrive-ci-sync.js) | 272 | GitHub Actions 自動原地覆寫更新 `即庫系統.apk`、`即庫系統.html` 與 `即庫系統-技術手冊.md` 至 Google Drive |
| [docs/TECHNICAL_MANUAL.md](./TECHNICAL_MANUAL.md) | 380+ | 系統完整繁體中文技術手冊（隨版本同步發佈至 GitHub Releases 與 Google Drive） |
| [AGENTS.md](../AGENTS.md) | 30 | 專案協作規範：規範每次修改後必須自動驗證並三端同步原始碼、安裝檔與技術手冊 |
| [tests/admin.test.js](../tests/admin.test.js) 等 | 3,900+ | 4 支自動化測試套件（共 **47 項** 測試） |

---

## 2. 資料儲存與極速索引引擎

### 2.1 雙端資料儲存位置對照

| 運行模式 | 主要資料位置 | 備援 / 輔助儲存 | 適用情境 |
| :--- | :--- | :--- | :--- |
| **Android APK（`即庫系統.apk`）** | 手機 App 私有空間 WebView `IndexedDB` (`vision_pos_idb_v1` v2，來源 `https://visionpos.local`) | `localStorage` (`vision_pos_edge_store_v1`) | 門市單機純離線操作 |
| **單檔版 HTML（`即庫系統.html`）** | 本機瀏覽器 `IndexedDB` (`vision_pos_idb_v1` v2) | `localStorage` 精簡索引 | 免伺服器隨開隨用 |
| **連線 Node.js 後端（[server.js](../server.js)）** | 前端本機 + 伺服器 `data/store.json` ＋ 外置圖檔 `data/media/` | `data/store.json.bak` ＋ 前端離線 Outbox (`vision_pos_outbox_v1`) | 多裝置同步、網頁後台 `/admin` 與長期庫存營運 |

> **單機 APP 資料保留提醒**：Android APP 或單檔 HTML 離線建檔時，資料僅存在裝置私有空間，不會主動上傳 GitHub 或 Google 雲端硬碟；若解除安裝 APP 或清除資料將會遺失資料，建議連線至 `server.js` 後台定期備份或啟用 Google Drive 自動同步。

### 2.2 前端 IndexedDB v2 拆分結構（[public/js/app.js](../public/js/app.js)）

前端採用資料庫 `vision_pos_idb_v1`（Schema v2）拆分三大 Object Store，避免大量高解析圖片拖慢商品清單讀取：
- `products`（`keyPath: 'id'`）：商品中繼資料、縮圖 (`thumbnail` / `photoSlots`) 與 `CCVD-144` / 神經特徵向量。
- `media`（`keyPath: 'productId'`）：拆分存放高解析度原圖 (`photoFullSlots`)，僅在編輯或檢視詳情時按需讀取。
- `kv`：存放 `meta`（`updatedAt`、`schemaVersion: 2`）與斷網待補送 `outbox` 佇列（最多保留最近 150 筆並依商品 ID 合併覆寫）。

### 2.3 後端二進位圖檔外置與垃圾回收（[lib/storage-engine.js](../lib/storage-engine.js)）

```mermaid
sequenceDiagram
    participant Client as "前端 / 後台介面"
    participant Server as "server.js"
    participant Media as "data/media/<hash>.ext"
    participant Store as "data/store.json"

    Client->>Server: "POST /api/products (含 data:image/webp;base64)"
    Server->>Media: "SHA-256 雜湊前 24 碼 (.tmp 原子寫入並去重)"
    Server->>Store: "photoFullSlots[i] 改存 /api/media/<hash>.webp"
    Client->>Server: "GET /api/media/<hash>.webp"
    Server-->>Client: "HTTP 200 (Cache-Control: max-age=31536000, immutable + ETag)"
    Client->>Server: "GET /api/backup 或 Google Drive 備份"
    Server->>Media: "hydrateProductMedia() 讀回 base64"
    Server-->>Client: "自足可攜 JSON 備份檔"
```

- **支援圖片格式**：`webp`、`jpeg`（正規化副檔名為 `.jpg`）、`png`、`gif`。
- **內容定址去重**：兩筆商品共用同一張實拍原圖時，磁碟僅寫入 1 份 `<24-char sha256>.<ext>` 檔案。
- **保留離線相容性**：小型縮圖 `thumbnail` 與 `photoSlots` 維持內嵌，確保連線前台的行動裝置隨時保有離線掃描圖資；僅將體積龐大的 `photoFullSlots` 轉為 `/api/media/...` 外置路徑（測試用非 Data URI 字串如 `'full-0'` 會保持原樣）。
- **孤兒圖檔清理（GC）**：透過 `POST /api/admin/media/gc` 掃描全部商品現存引用，自動刪除未被任何商品引用的 `data/media/*` 檔案並統計釋放空間。

### 2.4 後端寫入可靠性、O(1) 索引與快取機制

1. **防毀損寫入鏈**：所有異動透過 `scheduleSave()` 進行 150 ms 去抖動非同步寫入，流程為「寫入 `store.json.tmp` → 複製原 `store.json` 為滾動備份 `store.json.bak` → 原子 `rename` 取代主檔」。若啟動時 `store.json` 格式損毀，會自動封存為 `store.json.corrupt.<timestamp>` 並由 `store.json.bak` 無縫復原。
2. **交易帳本獨立追加**：POS 結帳訂單（最近 200 筆存於 `store.json`）同時附加寫入每日帳本 `data/orders-YYYY-MM-DD.jsonl`，支援無限天數歷史訂單累積與全量匯出。
3. **O(1) `CatalogIndex`**：
   - 維護 `byId`、`bySku`（小寫正規化）、`byBarcode`、`nameLowerById`（正規化品名）以及 `categoryById`/`skuById`/`barcodeById` 反向追蹤表與 `categories` 計數表（提供 `getCategories()` 即時輸出排序類別清單），任何就地修改或刪除皆能零殘留遞增單調版次 `revision` 並立即失效快取。
   - **精簡列投影（`toAdminRow`）**：管理總表 API 預設剔除 `descriptors`、`neuralDescriptors`、`photoDescriptorSlots`、`photoNeuralSlots`、`photoFullSlots`、`photoSlots` 六項龐大陣列，僅回傳列示所需欄位與計數（`photoCount`、`descriptorCount`、`neuralCount`），實測 1,000 筆商品搜尋與分頁 `< 50 ms`。
   - **版次感知預壓縮回應快取**：`/api/admin/summary` 與 `/api/admin/products` 最多快取 64 組查詢結果，預先生成 `raw`、Brotli（品質 4）與 Gzip（等級 6）緩衝區及弱驗證 `ETag`（格式 `W/"rev-<revision>-<sha1-8>"`）；命中 `If-None-Match` 直接回傳 `304 Not Modified`（`0.1 ms` 級延遲）。
4. **環形效能監控（`LatencyTracker`）**：固定配置 `Float64Array(256)` 環形樣本（無動態記憶體增長），即時統計 P50 / P95 / 平均 / 最大處理時間與事件迴圈延遲（Event Loop Lag），並對每個 API 回應附加 `Server-Timing: app;dur=<ms>` 與 `X-Cache: HIT|MISS`。

---

## 3. 安全認證與防護設計

| 防護面向 | 實作細節 |
| :--- | :--- |
| **管理員 PIN 驗證** | [lib/admin-auth.js](../lib/admin-auth.js) 每次請求動態讀取 `process.env.VISIONPOS_ADMIN_PIN`，以 SHA-256 摘要搭配 `crypto.timingSafeEqual` 進行常數時間比對，防止計時攻擊。未設定該環境變數時，系統處於免密碼模式。 |
| **HttpOnly Session Cookie** | 登入成功簽發 32-byte 隨機 `jiku_admin_sid`，屬性設定 `HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`（12 小時滑動效期，最多 64 組並發 Session；於 HTTPS / `X-Forwarded-Proto: https` 自動附加 `Secure`）。同時相容舊版 `X-Admin-Pin` Header。 |
| **登入暴力破解限流** | 針對來源 IP（支援 `X-Forwarded-For`）追蹤連續失敗次數，5 分鐘內失敗達 **8 次** 起鎖定並回傳 HTTP **`429 Too Many Requests`** 與 `Retry-After` 秒數標頭。 |
| **HTTP 安全標頭** | 所有回應皆帶 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN` 與 `Referrer-Policy: no-referrer`。 |
| **路徑遍歷與請求上限** | 靜態資產與 `/api/media/` 嚴格校驗目錄歸屬與正則檔名格式（封鎖 `..`、斜線與 `%00` 空字元）；請求體限制由 `VISIONPOS_MAX_BODY_BYTES`（預設 `8 MB`）強制檢查並於超限回傳 `413`。 |
| **CSV 公式注入防禦** | [lib/csv-utils.js](../lib/csv-utils.js) 於匯出商品或訂單時，凡以 `=`、`+`、`-`、`@`、`\t`、`\r` 開頭之儲存格自動前置 `'` 予以中和。 |
| **Google Drive 憑證保護** | 自訂服務帳戶金鑰以權限 **`0600`** 保存於 `<dataDir>/gdrive-config.json`；狀態查詢與設定儲存 API **絕不回傳** `private_key`、`client_secret` 或 `refresh_token`。 |

---

## 4. 完整 REST API 與 SSE 規格手冊

### 4.1 認證門檻區分

- **免驗證公開讀取 / 前台寫入**：`/api/health`、`/api/events`、`/api/state`、`/api/products`（POST/PATCH）、`/api/products/bulk`、`/api/checkout`、`/api/orders/export`、`/api/media/:filename`、`/api/admin/auth/*`。
- **需 PIN 驗證之傳統端點（未授權回傳 `403`）**：`DELETE /api/products/:id`、`/api/seed`（強制或非空時）、`/api/backup`、`/api/restore`、`/api/reset`。
- **需 PIN 驗證之後台專屬端點（未授權回傳 `401` `ADMIN_AUTH_REQUIRED`）**：所有其餘 `/api/admin/*` 端點。

### 4.2 前台與系統核心端點

| 方法與路徑 | 說明 | 重點參數 / 回傳欄位 |
| :--- | :--- | :--- |
| `GET /api/events` | SSE 即時事件推播串流 | Query：`deviceId`、`deviceType`、`lite=1`（`lite=1` 時 `init` 及所有異動推播僅傳送輕量 `{ lite: true, revision, categories }`，略過完整 `products`/`orders` 陣列，並即時同步後台類別選單）。<br>推播事件：`init`、`product_upserted`、`product_deleted`、`products_synced`、`checkout_completed`、`devices_updated`、`gdrive_status`。 |
| `GET /api/state` | 取得完整狀態與記憶體遙測 | 回傳 `products`、最近 50 筆 `orders`、`connectedClients`、`serverTelemetry`。 |
| `POST /api/seed` | 初始化或強制覆寫商品清單 | Body：`{ products, force? }`。 |
| `POST /api/products` | 新增或依 `id`/`virtualPresetId` 更新商品 | Body 須含 `name`；會自動外置 `photoFullSlots` 並剝除 `_f32*` 暫存欄位，預設 `descriptorVersion: 5`。 |
| `PATCH /api/products/:id` | 行內更新欄位或庫存增減 | 支援 `stockDelta`、`stock`、`price`、`cost`、`minStock`、`expiryDate`、`name`、`category`、`sku`、`barcode`、`unit`、`location`、`spec`、`newDescriptor`（上限 40 筆）及相片陣列。 |
| `POST /api/products/bulk` | 批次新增／更新（含離線 Outbox 回補） | Body：`{ products: [...] }`，依 `id` 或 `sku` 比對與時間戳保護 (`updatedAt`)。 |
| `DELETE /api/products/:id` | 刪除單一商品（PIN 保護） | 回傳 `{ ok: true, id }`，並觸發 `product_deleted` SSE 廣播。 |
| `POST /api/checkout` | 原子庫存扣減結帳 | 先彙總重複 `productId` 累積數量驗證足額才扣款，依 `body.id` 防重覆執行，並寫入每日 `orders-YYYY-MM-DD.jsonl`。 |
| `GET /api/orders/export` | 匯出全部歷史訂單 CSV | 讀取所有 `orders-*.jsonl` 與記憶體訂單，UTF-8 BOM + 公式安全跳脫。 |
| `GET /api/health` | 健康檢查探針 | 回傳 `{ ok, status: 'healthy', version: '3.9.0', uptimeSec, productCount, orderCount, connectedClients, updatedAt, rssMB }`。 |
| `GET /api/backup` | 下載完整可攜 JSON 備份（PIN 保護） | 自動將 `data/media/` 回填為完整 `data:image/*` Base64，下載檔名 `jiku-backup-YYYY-MM-DD.json`。 |
| `POST /api/restore` | 還原覆寫資料庫（PIN 保護） | Body 須含 `products` 陣列，匯入後自動外置圖檔、重建索引並同步寫盤。 |
| `POST /api/reset` | 重設資料庫內容（PIN 保護） | Body：`{ products?: [...] }`，會清空訂單紀錄。 |
| `GET\|HEAD /api/media/:filename` | 串流外置二進位圖片 | 格式限 `[a-f0-9]{16,64}.(webp|jpg|jpeg|png|gif)`；帶 `immutable` 1 年快取與 `ETag 304`。 |
| `GET /admin` | 網頁資料管理後台頁面 | 由快取提供 [public/admin.html](../public/admin.html)（含 Brotli / Gzip 與 ETag）。 |
| `GET /即庫系統.apk` / `.html` | 直接下載已編譯檔案 | 相容 `/VisionPOS-Android.apk` 與 `/VisionPOS-Xiaomi15.apk` 舊路徑 302 轉址。 |

### 4.3 後台專屬 API（`/api/admin/*`）

| 方法與路徑 | 說明 | 參數與行為 |
| :--- | :--- | :--- |
| `GET /api/admin/auth/status` | 查詢驗證需求與目前登入狀態 | 回傳 `{ ok, pinRequired, authenticated, authMethod, sessionExpiresAt }`。 |
| `POST /api/admin/auth/login` | PIN 碼登入簽發 Cookie | Body：`{ pin }`；失敗 8 次後回 `429`。 |
| `POST /api/admin/auth/logout` | 登出並清除 Session Cookie | 立即刪除伺服器 Session 並設 `Max-Age=0`。 |
| `GET /api/admin/summary` | 取得統計 KPI 與類別分佈 | Query：`warnDays`（預設 `30`）。回傳 `totalProducts`、`totalStockUnits`、`totalInventoryValue`、`totalInventoryCost`、`lowStockCount`、`outOfStockCount`、`expiredCount`、`expiringSoonCount`、`expiringAlertCount`、`noPhotoCount`、`categories`、`revision`（含 ETag 304 快取）。 |
| `GET /api/admin/products` | 高速索引搜尋、篩選、排序與分頁 | Query：`q`（於所選 `category` 範圍內依 **品名／價格／成本** 搜尋：品名為模糊子字串比對、純數字精準比對售價或成本，另支援 `價格:數值` / `成本:數值` 明確前綴）、`category`、`filter`（`all` \| `low_stock` \| `out_of_stock` \| `expiring` \| `expired` \| `no_photo`）、`sort`（預設 `name_asc` \| `cost_desc` \| `cost_asc` \| `stock_asc` \| `stock_desc` \| `price_desc` \| `price_asc` \| `expiry_asc` \| `updated_desc`）、`page`（預設 1）、`limit`（1–200，預設 50）、`warnDays`（預設 30）、`includeThumb`（`0`/`false` 可省略縮圖）。 |
| `GET /api/admin/products/:id` | 取得單筆完整詳情與 10 格圖址 | Query：`includeDescriptors=1` 可附帶原始視覺與神經向量陣列。 |
| `PATCH /api/admin/products/batch` | 批次原子更新或刪除 | Body：`{ ids: [...], action, value }`。`action` 支援 `adjust_stock`、`set_stock`、`set_min_stock`、`set_category`、`delete`。 |
| `POST /api/admin/products/:id/photos` | 上傳／替換單一相片槽位 | Body：`{ slotIndex: 0..9, fullDataUrl, thumbDataUrl }`；高解析圖外置至 `data/media/`，槽位 0 或原無主圖時自動同步 `thumbnail`。 |
| `DELETE /api/admin/products/:id/photos/:slot` | 清除相片槽位 `0..9` | 同時清除該槽之 `photoSlots`、`photoFullSlots`、`photoDescriptorSlots`、`photoNeuralSlots`；清除槽位 0 時自動遞補下一張現存縮圖。 |
| `GET /api/admin/products/export.csv` | 匯出全部商品清冊 CSV | 檔名 `jiku-products-YYYY-MM-DD.csv`，含 UTF-8 BOM 與公式安全轉義。 |
| `POST /api/admin/products/import.csv` | 批次匯入覆寫或新增商品 | 支援 `application/json` (`{ csv }`) 或原始 `text/csv` 請求；依 `id` → `sku` → `barcode` 優先順序比對更新或建立新商品，回傳 `{ created, updated, skipped, errors }`。 |
| `GET /api/admin/telemetry` | 取得系統軟硬體效能與裝置狀態 | 回傳 `memory` (`rssMB`/`heapUsedMB`/`heapTotalMB`/`externalMB`)、`eventLoopLagMs`、`latency` (`avgMs`/`p50Ms`/`p95Ms`/`maxMs`/`totalRequests`)、`cache`、`storage` (`storeFileBytes`/`mediaFileCount`/`mediaTotalBytes`)、`deviceNodes` 與 `gdrive` 狀態。 |
| `POST /api/admin/media/gc` | 執行孤兒圖檔垃圾回收 | 回傳 `{ deletedFiles, freedBytes, remainingFiles, totalBytes }`。 |
| `GET /api/admin/gdrive/status` | 查詢 Google Drive 同步狀態 | 回傳已脫敏之 `gdrive` 狀態（含 `dirty` 標記，不含私鑰）。 |
| `POST /api/admin/gdrive/config` | 儲存憑證與自動同步排程 | Body：`{ serviceAccountJson?, clearCredentials?, folderId?, backupFileId?, backupFileName?, autoSyncIntervalSec? }`（自動排程最小為 `30` 秒或 `0` 關閉）。 |
| `POST /api/admin/gdrive/push` | 立即壓縮備份至 Google Drive | 執行 Gzip 壓縮並原地覆寫或建立雲端 `.json.gz` 備份檔。 |
| `POST /api/admin/gdrive/pull` | 從 Google Drive 拉回還原 | 下載雲端 `.json.gz`，驗證後重建 `store.products`、外置圖檔、寫入磁碟並廣播所有設備更新。 |

### 4.4 商品資料模型與 CSV 雙語欄位對照表

| 資料欄位 (`store.json`) | CSV 支援標題名稱（不分大小寫） | 預設值 / 說明 |
| :--- | :--- | :--- |
| `id` | `ID`, `id`, `商品id` | 自動產生 `prd-<ts>-<hex>` |
| `sku` | `商品編號(SKU)`, `商品編號`, `sku`, `料號` | 自動產生 `SKU-0101...`；CSV 匯入匹配第二順位 |
| `barcode` | `條碼`, `國際條碼`, `barcode` | 國際條碼 / QR；CSV 匯入匹配第三順位 |
| `name` | `品名`, `商品名稱`, `名稱`, `name` | **必填** |
| `category` | `類別`, `分類`, `category` | `'一般商品'` |
| `price` | `售價`, `價格`, `單價`, `price` | `0`（匯入自動剝除 `NT$` 與千分位逗號） |
| `cost` | `成本`, `進價`, `cost` | `0` |
| `stock` | `存量`, `庫存`, `庫存數量`, `stock` | API 新建預設 `10` / CSV 新建預設 `0`（皆支援 `0`） |
| `minStock` | `安全庫存`, `低庫存門檻`, `最低庫存`, `minStock`, `min_stock` | `5`（低於等於此值標記 `low`） |
| `unit` | `單位`, `unit` | `'件'` |
| `location` | `儲位`, `貨架`, `位置`, `location` | `'A-01'` |
| `expiryDate` | `效期`, `到期日`, `有效日期`, `expiryDate`, `expiry` | `''`（支援 `YYYY-MM-DD`、`YYYY/MM/DD`、`YYYY.MM.DD`、`YYYYMMDD`） |
| `spec` | `備註`, `規格`, `說明`, `spec` | `''` |

---

## 5. 網頁資料後台 (`/admin`) 操作手冊

開啟 `http://<伺服器位址>:3000/admin` 後，若已啟用 `VISIONPOS_ADMIN_PIN` 則會顯示精簡置中驗證視窗（標題 **`身份驗證`**、預設綠框且滑鼠懸停不顯示原生提示框的 **`輸入 PIN 碼`** 密碼框與 **`解鎖`** 按鈕，未顯示額外說明文字；輸入錯誤時不彈出提示窗，改將密碼框外框由綠轉紅並於重新輸入時恢復）；解鎖後上方導覽列標題顯示 **`即庫後台`**，右側提供 **`即庫前台`** 返回連結、PIN 啟用時的 **`登出`** 按鈕，以及即時顯示 SSE 連線狀態之標籤（綠燈 **`即時同步中`**／橘燈 `連線中`／紅燈 `離線重連中`）。

1. **庫存總表**：
   - **KPI 預警快篩**：點選上方「庫存商品」、「庫存成本」、「庫銷總值」、「低庫預警」、「無庫預警」或「效期預警」卡片，會檢視對應指標並直接切換下方清單篩選條件（重複點擊同一張狀態卡片會維持該狀態篩選，不會自動跳回「庫存商品」）；其中數量類卡片（「庫存商品」、「低庫預警」、「無庫預警」、「效期預警」）統一以 **`件`** 為單位顯示，金額類卡片（「庫存成本」、「庫銷總值」）則以 **`NT$`** 顯示。
   - **依類別即時搜尋（品名／價格／成本）**：搜尋框（提示詞 `輸入 品名 / 價格 / 成本 搜尋`）右側整合「類別選單」與「狀態選單」行內觸發鈕（搭配緊湊型系統風格懸浮選單 `#category-dropdown-menu`、`#status-dropdown-menu`），會於目前選取的類別範圍內即時過濾渲染下方商品清單；輸入文字比對商品品名，輸入數字則精準比對售價或成本（支援 `NT$`／全形數字與 `價格:`、`成本:` 明確前綴，且整合中文輸入法組字完成即時觸發與請求序號防錯亂機制）；無符合篩選／搜尋條件之商品時，列表顯示「無符合的商品」。
   - **類別選單即時同步**：當於前台註冊新類別或修改商品類別時，後端透過 `lite=1` SSE 與同瀏覽器 `BroadcastChannel` 即時推播最新排序類別清單，零延遲更新搜尋框右側類別篩選選單（`#btn-category-trigger`／`#category-dropdown-menu` 與隱藏同步節點 `#filter-category`，僅顯示乾淨類別名稱）與詳情抽屜類別自動補全清單（`#category-options-list`）。
   - **精簡選單、即時自動重整與自動分頁**：已移除手動「重整」按鈕，且將排序觸發鈕與客製化排序選單（`#btn-sort-trigger` + 緊湊型懸浮選單 `#sort-dropdown-menu`，依選項文字自動貼合寬度、搭配純白卡片與翡翠綠選中底色，無尾部指示圓點）直接整合至資訊列表標題列最右邊的「效期」欄右側，而類別與狀態選單亦直接整合於搜尋框內靠右配置；無論變更類別／狀態／排序選單、輸入或清除搜尋關鍵字，或於儲存／取消抽屜商品編輯後，系統皆自動失效快取並即時重整 KPI 指標與商品資訊列表；狀態選單與上方預警卡片命名一致（「低庫預警」、「無庫預警」、「效期預警」）；排序預設採用「品名排序」，並支援「成本由多到少」、「成本由少到多」、「效期由近到遠」等選項；每頁固定顯示 `50` 筆，僅於商品超過 1 頁時自動顯示上一頁／下一頁與頁碼列。
   - **鍵盤快捷操作**：在任何非輸入焦點按下 **`/`** 快速跳至搜尋欄；開啟燈箱、確認視窗或詳情抽屜時按 **`Escape`** 自動關閉並觸發清單重整。
   - **精簡唯讀列表（含無標題首圖欄與條件色彩警示）、右鍵操作選單與響應式 APP 同款編輯頁**：列表包含「**品名**」前方一欄**不顯示標題名稱的獨立首圖欄**（固定寬度 `64 px`，自動讀取並顯示該商品 0–9 號實拍槽位中順位第一張有效相片；刪除首圖時自動遞補下一張，全數刪除則恢復空圖佔位）以及「**品名**」、「**售價**」、「**成本**」、「**存量**」、「**效期**」合計六欄唯讀欄位（不顯示品名下方副資訊、勾選框、安全線文字、狀態特徵與操作欄，亦不於列表直接修改欄位或加減庫存，點擊品名或縮圖亦不會開啟編輯頁）；列表中數值與效期支援單品條件高對比警示——當商品**存量低於或等於該商品「低庫提醒」數量**時存量文字顯示**橘色**（`--warn`），**存量為 `0`** 時存量文字顯示**紅色**（`--danger`），**剩餘效期天數低於或等於該商品「到期預警」天數**時效期文字顯示**橘色**（`--warn`）且快到期品項不再於下方顯示剩餘天數標籤（已過期品項保留 `已過期` 警示標籤）。**對列表中任一商品列點擊右鍵**即可開啟自訂懸浮功能表（包含「**編輯**」與「**刪除**」），點擊「刪除」跳出精簡刪除提示彈窗（置中標題顯示「確定刪除 <紅色品名> ？」，無多餘說明文字，左側為「取消」、右側為「刪除」按鈕），點擊「編輯」則開啟與 APP 樣式一致的置中商品編輯頁：頂部為 `5×2` 十宮格實拍圖牆（點選空槽即時選圖並壓縮產出 `128×128` 縮圖與長邊不超過 `960 px` 的 WebP/JPEG 上傳至 `data/media/`；雙擊已存相片槽位放大預覽原圖；長按 500ms 或點擊右鍵可更換或刪除該格相片），中段為綠色行內標籤表單並依裝置螢幕尺寸自動切換排版——**平板尺寸以上（`≥ 600 px`）**採左右等寬雙欄平分排列（依序為「品名」、「類別」、「價格」、「存量」、「成本」、「低庫提醒」、「效期」、「到期預警」，而「備註」保留跨兩欄全寬多行輸入框原設定）；**非折疊手機尺寸（`≤ 599 px`）**保留 APP 單欄滿版顯示方式並依序排列為「品名」、「類別」、「價格」、「成本」、「存量」、「低庫提醒」、「效期」、「到期預警」、「備註」，已移除商品編號、國際條碼、貨架與單位欄位（儲存時自動保留後端既有值），底部左右兩側則為對應 APP 樣式的圓角膠囊「取消」與「存檔」按鈕；**前後台商品編輯頁面中的「價格」、「成本」、「存量」、「低庫提醒」、「到期預警」與「效期」欄位皆強制僅可輸入半形阿拉伯數字（`0–9`），其中「效期」欄位採用三段式固定斜線結構（`XXXX / XX / XX` 儲存格式對應年／月／日三欄無預設 `XXXX`/`XX` 提示字之空白輸入框，搭配兩枚不可選取、不可刪除的固定「`/`」分隔符，輸入滿碼自動跳下一欄、支援跨斜線 `Backspace`/`Delete`/方向鍵移動與完整日期貼上解析），並即時檢核年／月／日實際日曆合理性（年份須介於 `2000–2100`、月份 `01–12`、依大小月及平／閏年檢核當月實際天數如 2 月 29 日／30 日與小月 31 日，不合理時立即紅框提示並於送出精準聚焦錯誤欄位及後端 API 層回傳 `400` 擋關）**。
   - **全域互動鎖定、無滾軸顯示與彈窗明確關閉規範（前後台一致）**：整個系統（前台掃描／建檔頁、單檔 HTML、Android APK 與 `/admin` 後台）透過全域 CSS（`scrollbar-width: none`、`-ms-overflow-style: none`、`::-webkit-scrollbar, *::-webkit-scrollbar { display: none; width: 0; height: 0; }`）與 Android WebView 設定（`setVerticalScrollBarEnabled(false)`、`setHorizontalScrollBarEnabled(false)`）隱藏整個系統所有原生滾軸，同時完整保留頁面與各可滾動區塊之觸控／滑鼠滾輪滾動功能；並透過 `user-select: none`、`-webkit-touch-callout: none`、`-webkit-user-drag: none` 與捕獲階段事件攔截器（`contextmenu`、`selectstart`、`dragstart`）禁止長按／左鍵選取文字、圖片與連結拖曳及瀏覽器右鍵預設功能表（`/admin` 商品列改由專屬自訂右鍵選單取代），同時保留 `input`、`textarea` 與 `[contenteditable="true"]` 之輸入編輯與選字功能，並維持前台商品卡與十宮格照片 500ms 長按操作；此外，前後台**所有彈窗、確認視窗、編輯抽屜與放大預覽燈箱皆取消點擊背景空白遮罩關閉功能**（僅能點擊視窗內的「取消」、「確定」或「×」關閉按鈕，或依鍵盤 `Escape`／裝置返回鍵關閉，避免誤觸空白區導致編輯內容或確認流程中斷）。
2. **匯出入與雲端**：
   - 支援下載「匯入範本」以 Excel / LibreOffice Calc 編輯後直接上傳匯入，匯入結果欄會明確回報新增、更新與因格式異常略過的列號。
   - 「Google 雲端硬碟自動備份與還原」展開「連線與排程設定」後，可貼上 Service Account JSON 金鑰、設定目標資料夾 ID 與自動同步頻率（每 1 分鐘至每 1 小時），之後在背景偵測到資料庫異動即自動壓縮上傳，無任何異動時則跳過不耗流量。
3. **效能與裝置**：
   - 僅於切換至此頁且視窗處於前景時，每 5 秒自動更新一次記憶體（RSS / Heap）、事件迴圈延遲、P50/P95 API 速度、快取命中率、磁碟佔用與目前即時連線節點清單，並可一鍵執行「清理孤兒圖檔」。

---

## 6. 環境變數完整對照表

| 環境變數 | 預設值 | 說明 |
| :--- | :--- | :--- |
| `HOST` | `0.0.0.0` | HTTP 伺服器監聽位址（VPS 反向代理範本預設為 `127.0.0.1`） |
| `PORT` | `3000` | HTTP 伺服器監聽埠號 |
| `VISIONPOS_DATA_DIR` | `./data` | `store.json`、`.bak`、`orders-*.jsonl`、`media/` 與 `gdrive-config.json` 儲存根目錄 |
| `VISIONPOS_ADMIN_PIN` | *(未設定)* | 管理員登入與高權限操作（刪除、重設、備份、還原與 `/api/admin/*`）PIN 碼；未設定則免密碼 |
| `VISIONPOS_CORS_ORIGIN` | `*` | 允許跨來源存取的網頁 Origin 清單（支援逗號分隔多來源，回應 `Vary: Origin`） |
| `VISIONPOS_ALLOW_APK_ORIGIN` | `true` | 當 `VISIONPOS_CORS_ORIGIN` 已限制特定網域時，是否自動允許 Android APK 虛擬來源 (`https://visionpos.local`) 跨網域同步；設為 `false` 可停用 |
| `VISIONPOS_MAX_SSE_CLIENTS` | `64` | 同時允許的最大 SSE 即時連線裝置數量上限 |
| `VISIONPOS_MAX_BODY_BYTES` | `8388608` (8 MB) | 單次 API 請求主體上限（最低 `1024`，超限回傳 `413`） |
| `GDRIVE_SERVICE_ACCOUNT_JSON` | *(未設定)* | Google Service Account 金鑰（原始 JSON 字串或 Base64 編碼，可留空改於 `/admin` 介面設定） |
| `GDRIVE_SERVICE_ACCOUNT_FILE` | *(未設定)* | Google Service Account 金鑰 `.json` 本機檔案路徑 |
| `GDRIVE_FOLDER_ID` | `1v9enQ0C-naqv4HCX1zn_p4Wt7NPiOJnd` | Google Drive 雲端同步目標資料夾 ID |
| `GDRIVE_BACKUP_FILE_ID` | *(未設定)* | 指定原地覆寫的雲端資料庫備份檔 ID（留空時依檔名探索並在首次建立後寫入設定） |
| `GDRIVE_BACKUP_FILENAME` | `即庫系統-資料庫備份.json.gz` | 雲端資料庫備份檔案名稱 |
| `GDRIVE_AUTO_SYNC_INTERVAL_SEC` | `0` | 背景定時自動檢查異動並備份秒數（`0` 停用，啟用下限為 `30` 秒） |
| `GDRIVE_API_BASE` | `https://www.googleapis.com` | Google Drive API 基底位址（供本地模擬測試覆寫） |
| `GDRIVE_TOKEN_URI` | `https://oauth2.googleapis.com/token` | OAuth2 Token 交換端點覆寫值（預設依 `GDRIVE_API_BASE` 自動切換） |

---

## 7. 部署與維運指南（Fedora / Linux / Windows / macOS）

### 7.1 初次下載與更新專案

> **避開資料夾名稱 `-` 陷阱**：本專案 GitHub 儲存庫名稱為 `-`。在 Linux/macOS 終端機執行 `cd -` 代表「返回上一個工作目錄」，而非進入名為 `-` 的資料夾！初次下載請直接指定目錄名稱（如 `jiku-system`），或進入既有目錄時明確寫 `cd ~/-`／`cd ./-`。

```bash
# 建議初次下載方式（重新命名為 jiku-system）
git clone https://github.com/Sinoro-Code/-.git jiku-system
cd jiku-system

# 檢查 Node.js 版本（須 >= 18.0.0）
node -v

# 啟動伺服器（無需 npm install）
VISIONPOS_ADMIN_PIN=1003 node server.js
```

### 7.2 各作業系統手動啟動方式

- **Linux / macOS（前景執行）**：`VISIONPOS_ADMIN_PIN=1003 node server.js`
- **Windows PowerShell**：`$env:VISIONPOS_ADMIN_PIN="1003"; node server.js`
- **Windows 命令提示字元 (CMD)**：`set VISIONPOS_ADMIN_PIN=1003 && node server.js`

### 7.3 Fedora / Linux 開機自動啟動（使用者級 `systemd`）

採用 `systemd --user` 搭配 `loginctl enable-linger`，可完整避開 Fedora SELinux 對家目錄執行檔的限制，且開機不須登入桌面即可背景常駐並在當機後 3 秒自動重啟：

```bash
# 若你的專案資料夾名為 ~/jiku-system，請將下方 WorkingDirectory 與 ExecStart 內的 $HOME/- 改為 $HOME/jiku-system
NODE_BIN="$(command -v node)"
mkdir -p ~/.config/systemd/user

cat > ~/.config/jiku-system.env << 'EOF'
PORT=3000
VISIONPOS_ADMIN_PIN=1003
EOF
chmod 600 ~/.config/jiku-system.env

cat > ~/.config/systemd/user/jiku-server.service << EOF
[Unit]
Description=即庫系統 (VisionPOS Edge Server & Web Admin)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$HOME/-
EnvironmentFile=$HOME/.config/jiku-system.env
ExecStart=$NODE_BIN $HOME/-/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

loginctl enable-linger "$USER" 2>/dev/null || sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now jiku-server.service
```

### 7.4 防火牆放行區網連線（供手機／平板訪問）

- **Fedora / RHEL (`firewalld`)**：`sudo firewall-cmd --add-port=3000/tcp --permanent && sudo firewall-cmd --reload`
- **Ubuntu / Debian (`ufw`)**：`sudo ufw allow 3000/tcp`

### 7.5 常用維運管理指令

```bash
systemctl --user status jiku-server          # 查看運行狀態與最後日誌
journalctl --user -u jiku-server -f          # 即時追蹤伺服器日誌輸出
systemctl --user restart jiku-server         # 修改 .env 或更新後重啟服務
systemctl --user disable --now jiku-server   # 停止並取消開機自動啟動

# 更新 GitHub 最新程式碼並重啟服務
cd ~/- && git pull && systemctl --user restart jiku-server
```

### 7.6 Google Drive 個人帳號設定要點

個人免費 Google 帳號（`@gmail.com`）不允許 Service Account 憑空消耗配額新建擁有者檔案，但**允許原地覆寫共用給它的既有檔案**：
1. 在 Google Cloud Console 建立專案並啟用 **Google Drive API**，建立 Service Account 並匯出 JSON 金鑰。
2. 於目標 Google Drive 資料夾點選「共用」，將 Service Account 信箱（`client_email`）加入為 **編輯者（Editor）**。
3. 若為個人 Gmail 帳號，建議先於該資料夾內由本人帳號上傳一個任意小檔或空檔案並命名為 `即庫系統-資料庫備份.json.gz`，複製其檔案 ID 填入 `/admin` 後台的「指定備份檔案 ID」，即可實現無配額限制的原地自動覆寫備份。

### 7.7 方案 C：雲端 VPS + Caddy 自動 HTTPS + Hardened systemd

儲存庫內建 [deploy/](../deploy) 正式部署套件，支援 **Ubuntu / Debian (`apt-get`)** 與 **Fedora / RHEL (`dnf`)**，將 `server.js` 隔離運行於 `127.0.0.1:3000` 並由 Caddy 自動簽發與續期 Let's Encrypt HTTPS 憑證：

| 檔案 | 用途 |
| :--- | :--- |
| [deploy/vps-install.sh](../deploy/vps-install.sh) | 一鍵安裝腳本：安裝 Node.js 22 與 Caddy、建立 `jiku` 系統帳號、部署 `/opt/jiku-system`、寫入 `/etc/jiku-system/jiku-system.env` (`chmod 600`)、配置防火牆開放 `80/443` 並封鎖對外 `3000`、執行 `/api/health` 健康檢查 |
| [deploy/Caddyfile](../deploy/Caddyfile) | 自動 HTTPS、`request_body { max_size 10MB }`、HSTS 標頭，並為 `/api/events*` SSE 串流獨立停用壓縮 (`encode`) 與緩衝 (`flush_interval -1`、零逾時) |
| [deploy/jiku-server.service](../deploy/jiku-server.service) | 強化隔離 systemd 服務：`User=jiku`、`MemoryMax=512M`、`ProtectSystem=strict`、`ProtectHome=true`、`ReadWritePaths=/var/lib/jiku-system`、`NoNewPrivileges=true`、`PrivateTmp=true` |
| [deploy/jiku-system.env.example](../deploy/jiku-system.env.example) | 環境設定範本（`HOST=127.0.0.1`、`VISIONPOS_CORS_ORIGIN`、`VISIONPOS_ALLOW_APK_ORIGIN=true`） |

```bash
# 1. 先於網域 DNS 設定 A / AAAA 紀錄指向 VPS 公網 IP
# 2. 在 VPS 執行一鍵部署（未帶 --pin 時自動產生 6 位隨機數字 PIN）
git clone https://github.com/Sinoro-Code/-.git jiku-src && cd jiku-src
sudo bash deploy/vps-install.sh --domain jiku.yourdomain.com --pin 123456

# 日常更新與維運（沿用既有 PIN 與環境設定）
systemctl status jiku-server caddy
journalctl -u jiku-server -f
sudo bash /opt/jiku-system/deploy/vps-install.sh --domain jiku.yourdomain.com
```

### 7.8 Android APK / 單檔版 HTML 遠端伺服器連線同步

[MainActivity.java](../android/src/com/visionpos/edge/MainActivity.java) 透過虛擬來源 `https://visionpos.local` 離線載入 APP，並於 `AndroidBridge` 新增 `SharedPreferences`（`visionpos_sync_prefs`）持久化橋接方法：`getServerUrl()`、`setServerUrl(url)`、`getServerPin()`、`setServerPin(pin)`。

- **預設離線安全**：未設定伺服器網址時維持 100% 離線單機運作，不發出任何背景連線請求。
- **右上角狀態膠囊與設定視窗**：APK 與單檔版 `即庫系統.html`（`file://`）會在光學取景窗右上角顯示 `離線` / `連線中` / `已連線` 膠囊（一般同源網頁版自動隱藏）。點擊開啟「伺服器連線」彈窗（遵照防誤觸規範，點擊空白背景不關閉，僅能透過 `取消`、`Escape` 或返回手勢關閉）。
- **連線驗證與同步流程**：
  1. 輸入網址（如 `https://jiku.yourdomain.com`，亦相容區網 `http://192.168.x.x:3000`）與選填管理員 PIN 碼。
  2. 儲存前先請求 `GET /api/health`；若有填入 PIN 碼，再透過 `GET /api/admin/auth/status` 攜帶 `X-Admin-Pin` 驗證有效性。
  3. 驗證通過後寫入 `SharedPreferences` + `localStorage` 備援，立即重送離線待同步佇列（Outbox）、拉取 `/api/state` 合併商品資料、建立 SSE 串流（後台裝置清單顯示為 `Android-APK`），並自動為相對路徑 `/api/media/<hash>.<ext>` 圖片補上遠端網址前綴（畫布特徵萃取同步啟用 `img.crossOrigin = 'anonymous'`）。
  4. 刪除商品（`DELETE /api/products/:id`）自動攜帶 `X-Admin-Pin`；若回傳 `403` 會提示至連線設定填入正確 PIN 碼。
  5. 點選「中斷連線」即清除設定、關閉 SSE 並切回離線單機模式。

---

## 8. Android APP 視覺引擎與 CI/CD 自動封裝流程

### 8.1 光學視覺引擎與 Android 原生封裝特性

- **雙模混合引擎（[public/js/vision-engine.js](../public/js/vision-engine.js)）**：
  1. `CCVD-144 v5`：64×64 畫素預先配置 TypedArray 競技場（掃描迴圈零 GC），結合灰世界白平衡、前景色度分佈與空間梯度特徵，單幀運算 `< 1 ms`。
  2. 16×16 動態休眠門檻（2.6）：場景靜止時自動降頻至 `2.5 FPS`，節省行動裝置約 90% 電量；App 退至背景滿 10 秒自動釋放相機感光元件。
  3. 離線 MobileNetV2 混合融合：支援離線神經網路向量快取與 Color Guard 顏色雙重驗證閘門。
- **Android 通用包裝（[MainActivity.java](../android/src/com/visionpos/edge/MainActivity.java) / [AndroidManifest.xml](../android/AndroidManifest.xml)）**：
  - 支援 Android 5.0 (API 21) 至 Android 15/16+（`targetSdkVersion="34"`），透過虛擬來源 `https://visionpos.local/index.html?v=390` 本地掛載打包網頁，使 WebRTC 相機、手電筒補光與 IndexedDB 100% 離線運作，支援透過 `AndroidBridge` 連線至遠端 HTTPS VPS 或區網伺服器，並於 WebView 停用原生 `setOnLongClickListener(v -> true)` 與 `setLongClickable(false)`，避免長按彈出文字選取浮動工具列或右鍵系統選單。
  - [build-apk.sh](../build-apk.sh) 會自動下載輕量 Android Build-Tools 34 與 Platform 34，使用 `aapt2`、`javac --release 11`、`d8`、`zipalign` 及 `apksigner`（同時啟用 **v1 + v2 + v3** 三重簽章）產出 `即庫系統.apk`。
- **全系統一致視覺規範（淺色翡翠綠為主、琥珀色為輔，與統一立體箱體品牌 LOGO）**：
  - 全系統（前台 APP、`/admin` 網頁後台、單檔 `即庫系統.html`、`manifest.json`/`icon.svg` 及 Android APK 啟動圖示與 WebView 殼層）統一採用淺玉綠夜明底色（`#F2F8F5`／`hsl(154, 28%, 96%)` 畫布搭配 `#FFFFFF` 純白卡片浮層）為基調，並於 Android 採用 `Theme.DeviceDefault.Light.NoActionBar` 與深色系統列圖示（API 23+／26+ 自動切換 `LIGHT_STATUS_BAR`／`LIGHT_NAVIGATION_BAR`，低版本維持 `#0C885A` 翡翠綠深底以保對比）；掃描介面光學取景框（`.viewport-container`）在行動裝置（`≤ 860px`，外圍留白 `15px 15px 0`）與平板／桌面雙欄排版皆維持 `1:1` 正方形比例、統一 **`14px`（`var(--radius-lg)`）四角圓角**與完整四邊框；品牌 LOGO 統一對齊即庫後台左上角 `.brand-mark`（135° 翡翠綠轉琥珀柔和漸層 `#D6F0E6 → #FAEFD7` 圓角底框、細玉綠邊框 `#B1DACB` 搭配置中翡翠綠 `#0C885A` 3D 立體箱體線框圖示），同步套用於 `public/icon.svg`（網頁與 PWA 圖示）、`build-standalone.js` 內嵌 Data URI favicon、`android/res/drawable/ic_launcher.xml`（API 21–25 向量備援）與 `android/res/drawable-v26/ic_launcher.xml`（API 26–36+ Adaptive Icon 搭配漸層背景 `ic_launcher_background.xml` 與置中安全區前景 `ic_launcher_foreground.xml`，並於 `AndroidManifest.xml` 設定 `android:roundIcon`）；以**翡翠綠（Emerald `hsl(158, 84%, 29%)`）**作為主要結構、焦點外框與庫銷總值視覺重心，搭配**琥珀色（Amber `hsl(34, 92%, 40%)`）**作為分頁指示、成本／價格高亮、即時同步節點與低庫／效期預警輔助色，並保留危險警示紅（`hsl(352, 78%, 48%)`）專責零庫存、已過期、刪除確認與 PIN 驗證錯誤提示；前台底部懸浮功能鍵（`掃描`、`📸 拍照`、`庫存`、`取消`、`存檔`）全面採用統一的霧玉白翡翠綠邊框膠囊樣式。

### 8.2 本地驗證與 GitHub Actions 自動發布

```bash
npm run check       # 檢查全部前後端與建置 JS 檔案語法 (node --check)
npm test            # 執行 4 支測試套件共 54 項自動化測試
npm run build:html  # 重新封裝單檔即庫系統.html
npm run verify      # 依序執行 check + test + build:html 全套驗證
```

推送至 GitHub `main` 或 `master` 分支後，[build-and-sync.yml](../.github/workflows/build-and-sync.yml) 會自動執行：
1. 設定 Node.js 20 與 Java 17 (Temurin)，執行 `npm run check && npm test`。
2. 執行 `bash ./build-apk.sh` 產出新版 `即庫系統.html` 與簽章 `即庫系統.apk`。
3. 覆寫發佈至 GitHub Release `latest` 固定下載位址（含 **`即庫系統.apk`**、**`即庫系統.html`** 與 **`即庫系統-技術手冊.md`**）。
4. 若有設定 `GDRIVE_SERVICE_ACCOUNT_JSON` Secret，呼叫 [scripts/gdrive-ci-sync.js](../scripts/gdrive-ci-sync.js) 自動將上述三個檔案原地覆寫同步至 Google 雲端硬碟「即庫系統」資料夾（`1v9enQ0C-naqv4HCX1zn_p4Wt7NPiOJnd`）：
   - `即庫系統.apk`（`1dZmFn4sKbfw6mg4GbXYtR08YvyjuFIU5`）
   - `即庫系統.html`（`1y4hkJb9nrZS9nlV6l8wELAlIIUpYiLPV`）
   - `即庫系統-技術手冊.md`（`11-B4iw7uhthvygzt2jwjrhkpIymR9PX_`）

> 本儲存庫之協作規範 [AGENTS.md](../AGENTS.md) 已強制要求：每次原始碼修改完成後，皆須同步更新本手冊、通過 `npm run verify`，並立即推送與確認上述 GitHub Release 及 Google 雲端硬碟三檔同步完成。

---

## 9. 常見故障排查手冊（Runbook）

| 現象 / 錯誤訊息 | 根本原因 | 解決方式 |
| :--- | :--- | :--- |
| `Error: Cannot find module '/home/sinoro/server.js'` | 未進入專案目錄（直接在家目錄執行 `node server.js`），或誤輸入 `cd -` 跳回上個目錄 | 先執行 `cd ~/-` 或 `cd ~/jiku-system`，確認提示字元進入目錄後再執行 `node server.js` |
| 開啟 `/admin` 顯示 `404 Not Found` | 本機 `server.js` 屬於尚未包含 `/admin` 功能的舊版本 | 在專案目錄執行 `git pull` 更新至最新 `main`，停止舊程式後重啟 `server.js` |
| 瀏覽器顯示 `ERR_CONNECTION_REFUSED`（拒絕連線） | 1. 執行中的 `server.js` 終端機已按 `Ctrl+C` 停止或關閉<br>2. 跨裝置連線卻輸入 `127.0.0.1`<br>3. 誤打成 `https://` 或未開通防火牆 | 1. 改用 `systemd --user` 背景常駐並用 `curl -s http://127.0.0.1:3000/api/health` 確認有啟動<br>2. 確認為 `http://` 開頭，本機開 `http://127.0.0.1:3000/admin`，手機改連區網 IP（如 `http://192.168.50.105:3000/admin`）並放行 3000 埠 |
| `EADDRINUSE: address already in use :::3000` | `3000` 埠已被前一個程式佔用 | 執行 `pkill -f "[n]ode server.js"` 清掉舊程式，或改以 `PORT=3001 node server.js` 啟動 |
| 登入回傳 HTTP `429`（錯誤次數過多） | 同一 IP 5 分鐘內輸入錯誤 PIN 達 8 次觸發保護 | 等待 `Retry-After` 指定秒數後再重試；若忘記 PIN 可修改 `.env` 並重啟服務 |
| Google Drive 備份失敗 `storageQuotaExceeded` | 個人 Gmail 不允許 Service Account 直接新建擁有者檔案 | 在目標資料夾先自行上傳建立同名檔案，填入該檔案 ID 讓後台執行原地 `PATCH` 覆寫 |
| 意外斷電導致 `store.json` 無法解析 | 磁碟寫入瞬間斷電 | 重新啟動時伺服器會自動備份損毀檔為 `store.json.corrupt.<ts>` 並自 `store.json.bak` 自動還原；亦可在 `/admin` 由雲端備份還原 |
