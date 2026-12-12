// Offline shell. Bump VERSION on every release so phones pick up the new files.
const VERSION = 'shelf-1.0.1';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/db.js', 'js/epub.js', 'js/library.js', 'js/reader.js', 'js/ui.js', 'js/quotecard.js',
  'vendor/jszip.min.js',
  'fonts/literata-latin-400-normal.woff2', 'fonts/literata-latin-400-italic.woff2', 'fonts/literata-latin-600-normal.woff2', 'fonts/literata-latin-600-italic.woff2',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'
];
const COVERS = 'shelf-covers';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== COVERS).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (req.mode === 'navigate') {
      e.respondWith(fetch(req).then(r => { if (r.ok && r.type === 'basic') { const copy = r.clone(); caches.open(VERSION).then(c => c.put('index.html', copy)); } return r; }).catch(() => caches.match('index.html')));
      return;
    }
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req)));
    return;
  }
  // Book covers looked up online: keep a copy so they show offline.
  if (url.hostname === 'books.google.com' || url.hostname.endsWith('.googleusercontent.com')) {
    e.respondWith(caches.open(COVERS).then(c => c.match(req).then(hit => hit || fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }))));
  }
});
