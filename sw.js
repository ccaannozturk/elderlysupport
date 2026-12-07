/**
 * Service Worker: Elderly Support League PWA
 * Cache Version: esl-static-v11
 *
 * EMERGENCY KILL SWITCH:
 * If the service worker ever misbehaves or serves stale assets that cannot be cleared:
 * 1. Change CACHE_NAME below to 'KILL_SWITCH'.
 * 2. Set self.registration.unregister() inside the install event handler.
 * 3. Deploy to production. All clients will automatically unregister the worker on next load.
 */

const CACHE_NAME = 'esl-static-v11';

// Local app shell assets (must always cache independently of CDN availability)
const LOCAL_SHELL_ASSETS = [
  './',
  './index.html',
  './stats-core.js',   // must stay in sync with app.js
  './app.js',
  './manifest.json',
  './logo.jpg'
];

// External CDN assets
const CDN_ASSETS = [
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/js/bootstrap.bundle.min.js',
  'https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore-compat.js',
  'https://www.gstatic.com/firebasejs/9.23.0/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/9.23.0/firebase-functions-compat.js'
];

// Domains/Paths that MUST NEVER be cached by the Service Worker
const EXCLUDED_HOSTS = [
  'firestore.googleapis.com',
  'firebasestorage.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'cloudfunctions.net',
  'generativelanguage.googleapis.com',
  'google.com'
];

const offlineResponse = () => new Response('', { status: 503, statusText: 'Offline' });

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled([
        cache.addAll(LOCAL_SHELL_ASSETS).catch((err) => {
          console.warn('SW: Local shell pre-cache warning:', err);
        }),
        cache.addAll(CDN_ASSETS).catch((err) => {
          console.warn('SW: CDN pre-cache warning:', err);
        })
      ]);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            console.log('SW: Purging obsolete cache:', key);
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // 1. Only handle HTTP(S) GET requests
  if (req.method !== 'GET' || !url.protocol.startsWith('http')) {
    return;
  }

  // 2. NEVER touch Firebase Firestore SDK, Auth, Cloud Functions, or Gemini API
  if (EXCLUDED_HOSTS.some((h) => url.hostname.includes(h))) {
    return; // Pass through to browser network layer
  }

  // 3. HTML / App Shell & Same-Origin JS: NETWORK-FIRST with Cache Fallback
  // (Prevents stale HTML or mismatched app.js/stats-core.js after deploy)
  const isSameOriginJs = url.origin === self.location.origin && url.pathname.endsWith('.js');
  if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname === '/' || isSameOriginJs) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => {
          return caches.match(req).then((cached) => {
            if (cached) return cached;
            if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname === '/') {
              return caches.match('./index.html').then((idx) => idx || offlineResponse());
            }
            return offlineResponse();
          });
        })
    );
    return;
  }

  // 3b. Schedule JSON: NETWORK-FIRST with Cache Fallback so players see latest calendar updates
  if (url.pathname.endsWith('/schedule.json')) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || offlineResponse()))
    );
    return;
  }

  // 4. Static Assets (CSS, CDN JS, Fonts, Images): CACHE-FIRST with Network Fallback
  event.respondWith(
    caches.match(req).then((cachedRes) => {
      if (cachedRes) {
        // Fetch update in background (stale-while-revalidate)
        fetch(req).then((networkRes) => {
          if (networkRes && networkRes.status === 200) {
            caches.open(CACHE_NAME).then((cache) => cache.put(req, networkRes));
          }
        }).catch(() => {});
        return cachedRes;
      }

      return fetch(req).then((networkRes) => {
        if (networkRes && networkRes.status === 200) {
          const copy = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return networkRes;
      }).catch((fetchErr) => {
        console.warn('SW: Network fetch failed for', req.url, fetchErr);
        return offlineResponse();
      });
    })
  );
});
