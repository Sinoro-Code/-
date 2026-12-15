/**
 * 即庫系統 — Network-First Offline-Capable Service Worker (PWA v3.9.0)
 * - Network-First with cache: 'no-store' for UI shell so code/UI updates take effect immediately
 * - Offline cache fallback when LAN / mobile network is disconnected
 * - Network-Only pass-through for /api/events SSE & /api/* mutations (handled by app Outbox Queue)
 */
const CACHE_NAME = 'jiku-system-shell-v390';
const ML_CACHE_NAME = 'jiku-ml-assets-v1';
const ML_CACHE_HOSTS = [
  'cdn.jsdelivr.net',
  'tfhub.dev',
  'storage.googleapis.com',
  'www.kaggle.com'
];
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/css/styles.css?v=390',
  '/js/vision-engine.js?v=390',
  '/js/app.js?v=390',
  '/manifest.json?v=390',
  '/icon.svg'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        SHELL_ASSETS.map((assetUrl) =>
          fetch(assetUrl, { cache: 'no-store' })
            .then((res) => (res && res.status === 200 ? cache.put(assetUrl, res) : null))
            .catch(() => null)
        )
      )
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== ML_CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return;

  if (ML_CACHE_HOSTS.includes(url.hostname)) {
    event.respondWith(
      caches.open(ML_CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && (res.status === 200 || res.type === 'opaque')) {
              cache.put(req, res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  event.respondWith(
    fetch(req, { cache: 'no-store' })
      .then((res) => {
        if (res && res.status === 200 && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
