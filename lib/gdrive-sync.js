/**
 * 即庫系統 — Zero-Dependency Google Drive Backup Sync & Restore Engine
 * Reuses permanent Google Cloud Service Account (RS256 JWT) or OAuth2 Refresh Token
 * to compress and sync full portable database snapshots (.json.gz) in-place on Google Drive.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const DEFAULT_FOLDER_ID = '1v9enQ0C-naqv4HCX1zn_p4Wt7NPiOJnd';
const DEFAULT_BACKUP_FILENAME = '即庫系統-資料庫備份.json.gz';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function parseCredentialsObject(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    let text = raw.trim();
    if (!text) return null;
    if (!text.startsWith('{')) {
      text = Buffer.from(text, 'base64').toString('utf8').trim();
    }
    obj = JSON.parse(text);
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('Google Drive 憑證格式不正確');
  }
  const clone = { ...obj };
  if (typeof clone.private_key === 'string') {
    clone.private_key = clone.private_key.replace(/\\n/g, '\n');
  }
  const hasServiceAccount = Boolean(clone.client_email && clone.private_key);
  const hasRefreshToken = Boolean(clone.client_id && clone.client_secret && clone.refresh_token);
  if (!hasServiceAccount && !hasRefreshToken) {
    throw new Error('Google Drive 憑證需包含 Service Account (client_email + private_key) 或 OAuth2 Refresh Token');
  }
  return clone;
}

class GDriveSync {
  constructor(dataDir, opts = {}) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'gdrive-config.json');
    this.buildSnapshot = opts.buildSnapshot || null;
    this.onStatusChange = opts.onStatusChange || null;

    this.syncing = false;
    this.lastSyncAt = null;
    this.lastSyncDirection = null;
    this.lastSyncBytes = 0;
    this.lastSyncDurationMs = 0;
    this.lastSyncedUpdatedAt = 0;
    this.lastError = null;
    this._timer = null;

    this._fileConfig = this._readFileConfig();
    this.restartAutoSyncTimer();
  }

  _getApiBase() {
    return (process.env.GDRIVE_API_BASE || 'https://www.googleapis.com').replace(/\/+$/, '');
  }

  _readFileConfig() {
    try {
      if (!fs.existsSync(this.configPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  _writeFileConfig(cfg) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.configPath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.configPath);
    try {
      fs.chmodSync(this.configPath, 0o600);
    } catch (_) {}
    this._fileConfig = cfg;
  }

  _resolveCredentials() {
    const fileCfg = this._readFileConfig();
    if (fileCfg.credentials) {
      try {
        return { creds: parseCredentialsObject(fileCfg.credentials), source: 'config' };
      } catch (_) {}
    }
    if (process.env.GDRIVE_SERVICE_ACCOUNT_JSON) {
      try {
        return { creds: parseCredentialsObject(process.env.GDRIVE_SERVICE_ACCOUNT_JSON), source: 'env' };
      } catch (_) {}
    }
    if (process.env.GDRIVE_SERVICE_ACCOUNT_FILE) {
      try {
        const raw = fs.readFileSync(process.env.GDRIVE_SERVICE_ACCOUNT_FILE, 'utf8');
        return { creds: parseCredentialsObject(raw), source: 'env_file' };
      } catch (_) {}
    }
    return { creds: null, source: 'none' };
  }

  _getSettings() {
    const fileCfg = this._readFileConfig();
    const folderId = String(
      fileCfg.folderId !== undefined
        ? fileCfg.folderId
        : process.env.GDRIVE_FOLDER_ID || DEFAULT_FOLDER_ID
    ).trim();
    const backupFileId = String(
      fileCfg.backupFileId !== undefined
        ? fileCfg.backupFileId
        : process.env.GDRIVE_BACKUP_FILE_ID || ''
    ).trim();
    const backupFileName =
      String(
        fileCfg.backupFileName !== undefined
          ? fileCfg.backupFileName
          : process.env.GDRIVE_BACKUP_FILENAME || DEFAULT_BACKUP_FILENAME
      ).trim() || DEFAULT_BACKUP_FILENAME;

    const rawInterval =
      fileCfg.autoSyncIntervalSec !== undefined
        ? Number(fileCfg.autoSyncIntervalSec)
        : Number(process.env.GDRIVE_AUTO_SYNC_INTERVAL_SEC || 0);
    const autoSyncIntervalSec =
      Number.isFinite(rawInterval) && rawInterval > 0 ? Math.max(30, Math.floor(rawInterval)) : 0;

    return { folderId, backupFileId, backupFileName, autoSyncIntervalSec };
  }

  _emitStatus() {
    if (typeof this.onStatusChange === 'function') {
      try {
        this.onStatusChange(this.getStatus());
      } catch (_) {}
    }
  }

  saveConfig(patch = {}) {
    const next = { ...this._readFileConfig() };

    if (patch.clearCredentials === true) {
      delete next.credentials;
    } else if (patch.serviceAccountJson !== undefined) {
      const raw = typeof patch.serviceAccountJson === 'string'
        ? patch.serviceAccountJson.trim()
        : patch.serviceAccountJson;
      if (!raw) {
        delete next.credentials;
      } else {
        next.credentials = parseCredentialsObject(raw);
      }
    }

    if (patch.folderId !== undefined) {
      next.folderId = String(patch.folderId || '').trim();
    }
    if (patch.backupFileId !== undefined) {
      next.backupFileId = String(patch.backupFileId || '').trim();
    }
    if (patch.backupFileName !== undefined) {
      next.backupFileName = String(patch.backupFileName || '').trim() || DEFAULT_BACKUP_FILENAME;
    }
    if (patch.autoSyncIntervalSec !== undefined) {
      const n = Number(patch.autoSyncIntervalSec);
      next.autoSyncIntervalSec = Number.isFinite(n) && n > 0 ? Math.max(30, Math.floor(n)) : 0;
    }

    this._writeFileConfig(next);
    this.restartAutoSyncTimer();
    return this.getStatus();
  }

  getStatus(storeUpdatedAt) {
    const { creds, source } = this._resolveCredentials();
    const settings = this._getSettings();
    const principal = creds
      ? creds.client_email || 'OAuth2 Refresh Token'
      : '';
    const dirty = Boolean(storeUpdatedAt && Number(storeUpdatedAt) > this.lastSyncedUpdatedAt);

    return {
      configured: Boolean(creds),
      credentialSource: source,
      principal,
      folderId: settings.folderId,
      backupFileId: settings.backupFileId,
      backupFileName: settings.backupFileName,
      autoSyncIntervalSec: settings.autoSyncIntervalSec,
      syncing: this.syncing,
      lastSyncAt: this.lastSyncAt,
      lastSyncDirection: this.lastSyncDirection,
      lastSyncBytes: this.lastSyncBytes,
      lastSyncDurationMs: this.lastSyncDurationMs,
      lastSyncedUpdatedAt: this.lastSyncedUpdatedAt,
      lastError: this.lastError,
      dirty,
      folderUrl: settings.folderId
        ? `https://drive.google.com/drive/folders/${encodeURIComponent(settings.folderId)}`
        : '',
      fileUrl: settings.backupFileId
        ? `https://drive.google.com/file/d/${encodeURIComponent(settings.backupFileId)}/view`
        : ''
    };
  }

  async _getAccessToken(creds) {
    const apiBase = this._getApiBase();
    const defaultTokenUri =
      apiBase === 'https://www.googleapis.com'
        ? 'https://oauth2.googleapis.com/token'
        : `${apiBase}/token`;
    const tokenUri = process.env.GDRIVE_TOKEN_URI || creds.token_uri || defaultTokenUri;

    if (creds.client_email && creds.private_key) {
      const now = Math.floor(Date.now() / 1000);
      const header = { alg: 'RS256', typ: 'JWT' };
      const payload = {
        iss: creds.client_email,
        scope: 'https://www.googleapis.com/auth/drive',
        aud: tokenUri,
        iat: now,
        exp: now + 3600
      };
      const signingInput =
        base64UrlEncode(JSON.stringify(header)) + '.' + base64UrlEncode(JSON.stringify(payload));
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(signingInput);
      signer.end();
      const signature = base64UrlEncode(signer.sign(creds.private_key));
      const jwt = `${signingInput}.${signature}`;

      const res = await fetch(tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: jwt
        }).toString()
      });
      const data = await res.json();
      if (!res.ok || !data.access_token) {
        throw new Error('Google Service Account 取得存取權杖失敗: ' + JSON.stringify(data));
      }
      return { accessToken: data.access_token, principal: creds.client_email };
    }

    if (creds.client_id && creds.client_secret && creds.refresh_token) {
      const res = await fetch(tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: creds.client_id,
          client_secret: creds.client_secret,
          refresh_token: creds.refresh_token
        }).toString()
      });
      const data = await res.json();
      if (!res.ok || !data.access_token) {
        throw new Error('Google OAuth2 更新權杖失敗: ' + JSON.stringify(data));
      }
      return { accessToken: data.access_token, principal: 'OAuth2 Refresh Token' };
    }

    throw new Error('缺少有效的 Google Drive 憑證');
  }

  async _checkFileAccessible(accessToken, fileId) {
    if (!fileId) return null;
    const apiBase = this._getApiBase();
    const url = `${apiBase}/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,trashed&supportsAllDrives=true`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!res.ok) return null;
    const info = await res.json();
    if (!info || info.trashed) return null;
    return info;
  }

  async _findFileInFolderByName(accessToken, folderId, fileName) {
    if (!folderId || !fileName) return null;
    const apiBase = this._getApiBase();
    const escapedName = fileName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = `'${folderId}' in parents and name = '${escapedName}' and trashed = false`;
    const url =
      `${apiBase}/drive/v3/files?` +
      new URLSearchParams({
        q,
        fields: 'files(id,name)',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      }).toString();
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.files) && data.files.length > 0 ? data.files[0] : null;
  }

  async pushBackup(buildSnapshotFn) {
    const snapshotFn = buildSnapshotFn || this.buildSnapshot;
    if (typeof snapshotFn !== 'function') {
      throw new Error('未提供資料庫快照建構函式');
    }
    if (this.syncing) {
      throw new Error('Google Drive 同步作業進行中，請稍候');
    }

    const { creds } = this._resolveCredentials();
    if (!creds) {
      throw new Error('尚未設定 Google Drive 服務帳戶或 OAuth 憑證');
    }

    const settings = this._getSettings();
    const apiBase = this._getApiBase();
    const started = process.hrtime.bigint();
    this.syncing = true;
    this.lastError = null;
    this._emitStatus();

    try {
      const snapshot = snapshotFn();
      const rawBuf = Buffer.from(JSON.stringify(snapshot), 'utf8');
      const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });

      const { accessToken, principal } = await this._getAccessToken(creds);
      let existing = await this._checkFileAccessible(accessToken, settings.backupFileId);
      if (!existing && settings.folderId) {
        existing = await this._findFileInFolderByName(accessToken, settings.folderId, settings.backupFileName);
      }

      let resolvedFileId = '';
      if (existing && existing.id) {
        const patchUrl = `${apiBase}/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media&supportsAllDrives=true`;
        const upRes = await fetch(patchUrl, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/gzip',
            'Content-Length': String(gzBuf.length)
          },
          body: gzBuf
        });
        const upText = await upRes.text();
        if (!upRes.ok) {
          throw new Error(`覆寫 Google Drive 備份檔失敗 (HTTP ${upRes.status}): ${upText}`);
        }
        resolvedFileId = existing.id;
      } else {
        if (!settings.folderId) {
          throw new Error('尚未指定 Google Drive 資料夾 ID 或備份檔案 ID');
        }
        const boundary = '-------JikuBackupBoundary' + Date.now();
        const metaJson = JSON.stringify({
          name: settings.backupFileName,
          parents: [settings.folderId]
        });
        const preamble = Buffer.from(
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaJson}\r\n--${boundary}\r\nContent-Type: application/gzip\r\n\r\n`,
          'utf8'
        );
        const ending = Buffer.from(`\r\n--${boundary}--`, 'utf8');
        const body = Buffer.concat([preamble, gzBuf, ending]);

        const createUrl = `${apiBase}/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name`;
        const cRes = await fetch(createUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
            'Content-Length': String(body.length)
          },
          body
        });
        const cText = await cRes.text();
        if (!cRes.ok) {
          if (cText.includes('storageQuotaExceeded')) {
            throw new Error(
              `個人 Google 雲端硬碟不允許服務帳戶 (${principal}) 建立全新擁有者檔案；請先在資料夾 (${settings.folderId}) 建立同名空檔「${settings.backupFileName}」並填入其檔案 ID（或設資料夾共用為編輯者）。`
            );
          }
          throw new Error(`建立 Google Drive 備份檔失敗 (HTTP ${cRes.status}): ${cText}`);
        }
        const created = JSON.parse(cText);
        resolvedFileId = created.id || '';
      }

      if (resolvedFileId && resolvedFileId !== settings.backupFileId) {
        const nextCfg = { ...this._readFileConfig(), backupFileId: resolvedFileId };
        this._writeFileConfig(nextCfg);
      }

      const durationMs = +(Number(process.hrtime.bigint() - started) / 1e6).toFixed(1);
      this.lastSyncAt = Date.now();
      this.lastSyncDirection = 'push';
      this.lastSyncBytes = gzBuf.length;
      this.lastSyncDurationMs = durationMs;
      this.lastSyncedUpdatedAt = Number(snapshot.updatedAt) || Date.now();
      this.lastError = null;

      return {
        fileId: resolvedFileId,
        fileName: settings.backupFileName,
        bytes: gzBuf.length,
        rawBytes: rawBuf.length,
        durationMs,
        status: this.getStatus(this.lastSyncedUpdatedAt)
      };
    } catch (err) {
      this.lastError = err && err.message ? err.message : String(err);
      throw err;
    } finally {
      this.syncing = false;
      this._emitStatus();
    }
  }

  async pullBackup() {
    if (this.syncing) {
      throw new Error('Google Drive 同步作業進行中，請稍候');
    }

    const { creds } = this._resolveCredentials();
    if (!creds) {
      throw new Error('尚未設定 Google Drive 服務帳戶或 OAuth 憑證');
    }

    const settings = this._getSettings();
    const apiBase = this._getApiBase();
    const started = process.hrtime.bigint();
    this.syncing = true;
    this.lastError = null;
    this._emitStatus();

    try {
      const { accessToken } = await this._getAccessToken(creds);
      let existing = await this._checkFileAccessible(accessToken, settings.backupFileId);
      if (!existing && settings.folderId) {
        existing = await this._findFileInFolderByName(accessToken, settings.folderId, settings.backupFileName);
      }
      if (!existing || !existing.id) {
        throw new Error(`在 Google Drive 找不到備份檔（${settings.backupFileName}）`);
      }

      const dlUrl = `${apiBase}/drive/v3/files/${encodeURIComponent(existing.id)}?alt=media&supportsAllDrives=true`;
      const dlRes = await fetch(dlUrl, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!dlRes.ok) {
        const errText = await dlRes.text();
        throw new Error(`下載 Google Drive 備份檔失敗 (HTTP ${dlRes.status}): ${errText}`);
      }

      const rawBuf = Buffer.from(await dlRes.arrayBuffer());
      const jsonBuf =
        rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
          ? zlib.gunzipSync(rawBuf)
          : rawBuf;
      const snapshot = JSON.parse(jsonBuf.toString('utf8'));
      if (!snapshot || !Array.isArray(snapshot.products)) {
        throw new Error('雲端備份檔格式無效（缺少 products 陣列）');
      }

      if (existing.id !== settings.backupFileId) {
        const nextCfg = { ...this._readFileConfig(), backupFileId: existing.id };
        this._writeFileConfig(nextCfg);
      }

      const durationMs = +(Number(process.hrtime.bigint() - started) / 1e6).toFixed(1);
      this.lastSyncAt = Date.now();
      this.lastSyncDirection = 'pull';
      this.lastSyncBytes = rawBuf.length;
      this.lastSyncDurationMs = durationMs;
      this.lastError = null;

      return {
        snapshot,
        bytes: rawBuf.length,
        durationMs,
        fileId: existing.id
      };
    } catch (err) {
      this.lastError = err && err.message ? err.message : String(err);
      throw err;
    } finally {
      this.syncing = false;
      this._emitStatus();
    }
  }

  restartAutoSyncTimer(getStoreUpdatedAt) {
    if (getStoreUpdatedAt) {
      this._getStoreUpdatedAt = getStoreUpdatedAt;
    }
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }

    const settings = this._getSettings();
    const { creds } = this._resolveCredentials();
    if (!creds || settings.autoSyncIntervalSec < 30 || typeof this.buildSnapshot !== 'function') {
      return;
    }

    this._timer = setInterval(() => {
      if (this.syncing) return;
      const storeUpdatedAt = typeof this._getStoreUpdatedAt === 'function' ? this._getStoreUpdatedAt() : 0;
      if (!storeUpdatedAt || storeUpdatedAt <= this.lastSyncedUpdatedAt) return;
      this.pushBackup().catch(() => {});
    }, settings.autoSyncIntervalSec * 1000);

    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

module.exports = {
  DEFAULT_FOLDER_ID,
  DEFAULT_BACKUP_FILENAME,
  parseCredentialsObject,
  GDriveSync
};
