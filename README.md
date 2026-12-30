# 即庫系統 — 店家端商品光學掃描查詢與相機建檔系統

專為**店家端日常盤點、查價與商品建檔**打造的極速邊緣視覺與條碼辨識系統，全面支援**所有 Android 系統手機與商用手持設備**（涵蓋 **Android 5.0 API 21 至 Android 15 / 16+**，包含 Samsung、Google Pixel、OPPO、vivo、ASUS、Sony、Xiaomi/Redmi/POCO、Realme、Honor/Huawei、Motorola、Sharp，以及 Sunmi / iMin / Urovo / Zebra 等安卓商用機）、平板、摺疊機與電腦瀏覽器。

## 核心設計與功能

- **📷 開啟即取景與三色綁定光學框（零頂部干擾、零底部遮擋）**：
  - 取景窗左上方配置不可點擊的三態燈號提示（即時掃描判斷為**已建檔亮綠燈** `辨識中`／**未建檔亮紅燈** `未建檔`／**待機中亮橘燈** `待機中`），中央取景框四個角落顏色嚴格綁定燈號顏色（綠／紅／橘），右上方配置無文字彈窗干擾的靜默 **`閃光燈 ICON`** 補光開關。
- **🏪 純粹面向店家端兩大核心功能**：
  1. **`掃描`**：
     - **有建檔**：立即列出完整店家商品資訊（商品名稱、銷售單價、庫存數量與 `−1 / +1` 快速盤點調整、存放儲位、商品編號 SKU、國際條碼/QR Code、商品分類、商品介紹/規格備註），並提供 **編輯建檔資料、補拍多角度特徵、刪除建檔** 快捷維護。
     - **無建檔**：明確顯示 **`未建檔`** 提示卡（搭配紅燈與紅色四角取景框），並支援一鍵「📸 擷取目前畫面並建檔」。
  2. **`庫存`（搭配專屬庫存貨箱圖示）**：
     - 直接由即時光學取景窗擷取 `128×128` WebP (`0.60`) 超輕量縮圖 (`~1.8–3.2 KB`) 與多尺度 `CCVD-144 v3` 144 維抗色溫視覺指紋（支援多角度補拍與國際條碼自動帶入），儲存建檔與維護店家商品庫存資料。
- **📱 全安卓通用簽章 APK (`即庫系統.apk` v3.2.7)**：
  - 支援 **Android 5.0 至 Android 15/16+** 全世代系統、全 CPU 架構通用，具備 **APK Signature Scheme `v1 + v2 + v3` 三重數位簽章**與 `4-byte zipalign` 對齊。
  - 多鏡頭旗艦機自動避開超廣角/微距副鏡頭，精準鎖定 `1x` 主對焦 + 補光燈後置鏡頭並啟用連續自動對焦 (`Continuous AF`)。
- **🌱 極速低延遲與省電保護**：
  - `CCVD-144 v3` 灰世界白平衡 + 邊框前景顯著性演算法 + 平坦質心矩陣（`5,000` 筆商品比對 `< 10 ms`）。
  - `16×16` 畫面靜止智慧休眠 (`2.5 FPS`)，以及切換至背景滿 **`10 秒`** 自動釋放相機感光元件、返回前景自動恢復。

## 快速啟動與封裝指令

```bash
# 啟動本地/區網低延遲同步伺服器 (Brotli + ETag + SSE 多機即時同步)
node server.js

# 重新封裝全安卓通用單檔版 HTML (即庫系統.html)
node build-standalone.js

# 重新編譯並執行 v1+v2+v3 三重簽章全安卓通用安裝檔 (即庫系統.apk)
bash build-apk.sh

# 一鍵同步 HTML + APK 至 Google 雲端硬碟 (原地更新並清理重複舊檔) 與 GitHub
bash sync.sh
```

## 極速網頁資料後台 (`/admin`)

啟動 `node server.js` 後，除了前台掃描畫面 (`http://localhost:3000/`) 外，同時提供零相依、低記憶體佔用與亞毫秒反應速度的網頁資料管理後台 (`http://localhost:3000/admin`)：

- **二進位圖檔外置與 O(1) 記憶體索引**：高解析度實拍原圖自動以 SHA-256 去重並外置為 `data/media/<hash>.<ext>` 搭配不可變 HTTP 快取 (`immutable`)；清單查詢與統計 KPI 皆走記憶體索引、ETag `304` 與預先壓縮的 Brotli / Gzip 回應快取。
- **核心後台功能**：管理員 PIN 碼登入驗證 (`HttpOnly` Cookie Session 與暴力破解限流)、行內即時改價/盤點/效期維護、低庫存與效期預警、批次庫存/類別調整、十宮格原圖上傳刪除與孤兒圖檔垃圾回收 (GC)、公式防禦 CSV 批次匯出入、完整 `.json` 可攜備份還原，以及多裝置 SSE 即時同步與資源延遲監控。
- **Google 雲端硬碟備份同步**：後台可一鍵或定時將完整資料庫以 `.json.gz` 原地覆寫備份至 Google Drive 資料夾（或從雲端一鍵還原）。

### 常用環境變數設定

| 環境變數 | 說明 | 預設值 |
| :--- | :--- | :--- |
| `HOST` | 伺服器監聽介面（VPS 範本為 `127.0.0.1`） | `0.0.0.0` |
| `PORT` | 伺服器監聽埠號 | `3000` |
| `VISIONPOS_DATA_DIR` | 資料庫 (`store.json` / `media/`) 存放目錄 | `./data` |
| `VISIONPOS_ADMIN_PIN` | 管理員登入與敏感操作保護 PIN 碼 | 未設定（免密碼模式） |
| `VISIONPOS_CORS_ORIGIN` | 允許的跨來源 Origin（逗號分隔） | `*` |
| `VISIONPOS_ALLOW_APK_ORIGIN` | 限制網域時是否自動允許 Android APK (`https://visionpos.local`) | `true` |
| `GDRIVE_SERVICE_ACCOUNT_JSON` | Google Service Account 金鑰 JSON（亦可於 `/admin` 介面貼上設定） | 未設定 |
| `GDRIVE_FOLDER_ID` | Google Drive 備份目標資料夾 ID | `1v9enQ0C-naqv4HCX1zn_p4Wt7NPiOJnd` |
| `GDRIVE_BACKUP_FILE_ID` | 指定原地覆寫的雲端備份檔案 ID（選填） | 自動比對檔名 |
| `GDRIVE_AUTO_SYNC_INTERVAL_SEC` | 背景自動檢查異動並備份的間隔秒數（`0` 為關閉，啟用最低 `30`） | `0` |

## 方案 C：雲端 VPS + Caddy 自動 HTTPS 一鍵部署與 Android APK 連線

儲存庫內建 [deploy/](./deploy) 部署套件（支援 Ubuntu / Debian 與 Fedora / RHEL）：

```bash
# 先將網域 A/AAAA DNS 指向 VPS，再執行一鍵安裝腳本
sudo bash deploy/vps-install.sh --domain jiku.yourdomain.com --pin 123456
```

- 包含 [deploy/Caddyfile](./deploy/Caddyfile)（自動 HTTPS、`10MB` 請求上限、`/api/events*` SSE 停用壓縮與緩衝）、[deploy/jiku-server.service](./deploy/jiku-server.service)（強化隔離 systemd、`MemoryMax=512M`、`ProtectSystem=strict`）與 [deploy/jiku-system.env.example](./deploy/jiku-system.env.example)。
- **Android APK / 單檔版 `即庫系統.html` 連線**：開啟 App 後點選取景窗右上角 `離線` 狀態膠囊，輸入 VPS 網址（例如 `https://jiku.yourdomain.com`）與選填管理員 PIN 碼（供刪除商品時攜帶 `X-Admin-Pin`），驗證成功即自動重送離線待同步佇列並開啟 SSE 即時同步（後台裝置名稱顯示為 `Android-APK`）。未設定網址時維持 100% 離線單機運作。
