/**
 * 即庫系統 — Zero-Dependency Admin PIN Authentication & HttpOnly Session Manager
 * - Dynamically reads process.env.VISIONPOS_ADMIN_PIN on every check
 * - SHA-256 + crypto.timingSafeEqual constant-time comparison
 * - HttpOnly + SameSite=Strict sliding 12-hour cookie sessions (max 64 concurrent sessions)
 * - Per-IP login brute-force rate limiter (8 failures per 5 minutes)
 */
'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'jiku_admin_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 64;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURES = 8;

const sessions = new Map();
const failures = new Map();

const pruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [sid, sess] of sessions.entries()) {
    if (!sess || sess.expiresAt <= now) {
      sessions.delete(sid);
    }
  }
  for (const [ip, rec] of failures.entries()) {
    if (!rec || rec.resetAt <= now) {
      failures.delete(ip);
    }
  }
}, 5 * 60 * 1000);
if (typeof pruneTimer.unref === 'function') {
  pruneTimer.unref();
}

function getConfiguredPin() {
  return process.env.VISIONPOS_ADMIN_PIN || '';
}

function isPinRequired() {
  return Boolean(getConfiguredPin());
}

function verifyPin(provided) {
  const required = getConfiguredPin();
  if (!required) return true;
  if (typeof provided !== 'string' || !provided) return false;
  const h1 = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const h2 = crypto.createHash('sha256').update(String(required), 'utf8').digest();
  return crypto.timingSafeEqual(h1, h2);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch (_) {
      out[key] = val;
    }
  }
  return out;
}

function getClientIp(req) {
  const fwd = req && req.headers && req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return (req && req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(req) {
  const ip = getClientIp(req);
  const rec = failures.get(ip);
  const now = Date.now();
  if (!rec) return { locked: false, retryAfterSec: 0 };
  if (rec.resetAt <= now) {
    failures.delete(ip);
    return { locked: false, retryAfterSec: 0 };
  }
  if (rec.count >= MAX_FAILURES) {
    return {
      locked: true,
      retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000))
    };
  }
  return { locked: false, retryAfterSec: 0 };
}

function recordFailure(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const rec = failures.get(ip);
  if (!rec || rec.resetAt <= now) {
    failures.set(ip, { count: 1, resetAt: now + FAIL_WINDOW_MS });
    return 1;
  }
  rec.count++;
  return rec.count;
}

function clearFailures(req) {
  const ip = getClientIp(req);
  failures.delete(ip);
}

function isSecureRequest(req) {
  if (!req) return false;
  if (req.socket && req.socket.encrypted) return true;
  const proto = req.headers && req.headers['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

function createSession(req, res) {
  const now = Date.now();
  if (sessions.size >= MAX_SESSIONS) {
    for (const [k, s] of sessions.entries()) {
      if (!s || s.expiresAt <= now) sessions.delete(k);
    }
    if (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) sessions.delete(oldestKey);
    }
  }

  const sid = crypto.randomBytes(32).toString('hex');
  const expiresAt = now + SESSION_TTL_MS;
  sessions.set(sid, { createdAt: now, expiresAt });

  if (res && typeof res.setHeader === 'function') {
    const attrs = [
      `${COOKIE_NAME}=${sid}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
    ];
    if (isSecureRequest(req)) attrs.push('Secure');
    res.setHeader('Set-Cookie', attrs.join('; '));
  }
  return { sid, expiresAt };
}

function destroySession(req, res) {
  const cookies = parseCookies(req && req.headers && req.headers.cookie);
  const sid = cookies[COOKIE_NAME];
  if (sid) {
    sessions.delete(sid);
  }
  if (res && typeof res.setHeader === 'function') {
    const attrs = [
      `${COOKIE_NAME}=`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      'Max-Age=0'
    ];
    if (isSecureRequest(req)) attrs.push('Secure');
    res.setHeader('Set-Cookie', attrs.join('; '));
  }
}

function isAuthenticated(req) {
  if (!isPinRequired()) {
    return { ok: true, method: 'open', sessionExpiresAt: null };
  }

  const headerPin = req && req.headers && req.headers['x-admin-pin'];
  if (typeof headerPin === 'string' && headerPin && verifyPin(headerPin)) {
    return { ok: true, method: 'pin_header', sessionExpiresAt: null };
  }

  const cookies = parseCookies(req && req.headers && req.headers.cookie);
  const sid = cookies[COOKIE_NAME];
  if (sid) {
    const sess = sessions.get(sid);
    const now = Date.now();
    if (sess && sess.expiresAt > now) {
      sess.expiresAt = now + SESSION_TTL_MS;
      return { ok: true, method: 'cookie', sessionExpiresAt: sess.expiresAt };
    }
    if (sess) sessions.delete(sid);
  }

  return { ok: false, method: null, sessionExpiresAt: null };
}

function getStatus(req) {
  const pinRequired = isPinRequired();
  const auth = isAuthenticated(req);
  return {
    ok: true,
    pinRequired,
    authenticated: auth.ok,
    authMethod: auth.method,
    sessionExpiresAt: auth.sessionExpiresAt
  };
}

function resetStateForTests() {
  sessions.clear();
  failures.clear();
}

module.exports = {
  COOKIE_NAME,
  isPinRequired,
  verifyPin,
  parseCookies,
  checkRateLimit,
  recordFailure,
  clearFailures,
  createSession,
  destroySession,
  isAuthenticated,
  getStatus,
  resetStateForTests
};
