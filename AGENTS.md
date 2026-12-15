# 即庫系統（VisionPOS Edge）專案協作規範

## 每次修改後的強制同步流程（Mandatory Post-Change Release & Sync Workflow）

凡對本儲存庫任何原始碼、組態或功能進行修改後，**必須於結束工作前依序完成以下全部步驟**，確保原始碼、單檔/APK 安裝檔與技術手冊在本地、GitHub 及 Google 雲端硬碟三端保持最新一致：

1. **同步更新技術手冊與文件**：
   - 更新 [docs/TECHNICAL_MANUAL.md](./docs/TECHNICAL_MANUAL.md)（以及視需要更新 [README.md](./README.md)），確保架構、API 規格、環境變數與維運指令與最新程式碼一致。
2. **執行本地全套驗證與單檔重建**：
   - 於專案根目錄執行 `npm run verify`（依序執行 `npm run check`、`npm test` 全套回歸測試，以及 `node build-standalone.js` 重新產出最新 `即庫系統.html`）。
   - 確認全部檢查與測試皆通過且退出碼為 `0`。
3. **提交並推送原始碼至 GitHub (`origin main`)**：
   - 以 `git status -s` 確認僅包含預期追蹤檔案（勿提交 `*.apk`、`即庫系統.html`、`data/` 等 `.gitignore` 忽略項目）。
   - 提交並推送至 `origin main`。
4. **監控 GitHub Actions 自動打包與發布 (`latest`)**：
   - 使用 `gh run list -R Sinoro-Code/- --branch main --limit 5` 找出對應 Commit SHA 的工作流程，並以 `gh run watch <run-id> -R Sinoro-Code/- --exit-status` 等待完成。
   - 確認 `.github/workflows/build-and-sync.yml` 通過回歸測試、`bash ./build-apk.sh` 編譯簽章 `即庫系統.apk`，並將以下三個產物更新至 GitHub Release `latest`：
     - `即庫系統.apk`
     - `即庫系統.html`
     - `即庫系統-技術手冊.md`（對應 `docs/TECHNICAL_MANUAL.md`）
5. **驗證 Google 雲端硬碟三檔同步到位**：
   - 確認 Google Drive 目標資料夾（`1v9enQ0C-naqv4HCX1zn_p4Wt7NPiOJnd`）內以下三個檔案皆已原地更新為最新修改時間與版本：
     - `即庫系統.apk` (`1dZmFn4sKbfw6mg4GbXYtR08YvyjuFIU5`)
     - `即庫系統.html` (`1y4hkJb9nrZS9nlV6l8wELAlIIUpYiLPV`)
     - `即庫系統-技術手冊.md` (`11-B4iw7uhthvygzt2jwjrhkpIymR9PX_`)
   - 若 CI 因未設定 `GDRIVE_SERVICE_ACCOUNT_JSON` 而跳過雲端硬碟同步，立即透過 `gh release download latest` 取得最新 `即庫系統.apk` / `即庫系統.html` 並以 `gdrive mutate update` 原地覆寫上述三個雲端檔案 ID（再以 `gdrive readonly ls` 複查）。
6. **回報同步結果**：
   - 向使用者簡潔列出本次 Commit SHA、GitHub Actions 連結、Release `latest` 產物以及 Google 雲端硬碟三檔更新狀態。
