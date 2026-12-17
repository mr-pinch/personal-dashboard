// Service worker: network-first with cache fallback for the app shell,
// GET /api/todo and GET /api/status(/<id>). POSTs are never intercepted —
// offline writes wait in the pending slot in offline.js.
const CACHE_NAME = 'personal-dashboard-cache';
const NETWORK_TIMEOUT_MS = 3000;

self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
});

function isCacheablePath(pathname) {
    // The app is served both at / and under /personal-dashboard/.
    const p = pathname.replace(/^\/personal-dashboard/, '') || '/';
    return p === '/'
        || p === '/logo.png'
        || p === '/manifest.json'
        || p === '/offline.js'
        || p === '/todo-model.js'
        || p === '/unlocks-model.js'
        || p === '/bank-model.js'
        || p === '/devices-model.js'
        || p === '/api/todo'
        || p === '/api/status'
        || p.startsWith('/api/status/');
}

function fetchWithTimeout(request, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('sw: network timeout')), ms);
        fetch(request).then(
            (response) => { clearTimeout(timer); resolve(response); },
            (error) => { clearTimeout(timer); reject(error); }
        );
    });
}

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') {
        return;
    }
    const url = new URL(request.url);
    if (url.origin !== self.location.origin || !isCacheablePath(url.pathname)) {
        return;
    }
    event.respondWith((async () => {
        const cache = await caches.open(CACHE_NAME);
        try {
            const response = await fetchWithTimeout(request, NETWORK_TIMEOUT_MS);
            if (response.ok) {
                // The cache key ignores the Authorization header, fine for a
                // single-user app.
                cache.put(request, response.clone());
            }
            return response;
        } catch (error) {
            const cached = await cache.match(request);
            if (cached) {
                // Marked so the page can tell it is not live (status age).
                const headers = new Headers(cached.headers);
                headers.set('X-PD-From-Cache', '1');
                return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: headers });
            }
            throw error;
        }
    })());
});
