// Offline shell. Bump VERSION on every release so phones pick up the new files.
const VERSION = 'shelf-1.4.0';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/db.js', 'js/epub.js', 'js/pdf.js', 'js/library.js', 'js/reader.js', 'js/ui.js', 'js/quotecard.js', 'js/text.js', 'js/listen.js', 'js/ask.js', 'js/review.js', 'js/translate.js',
  'vendor/jszip.min.js', 'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs',
  'fonts/literata-latin-400-normal.woff2', 'fonts/literata-latin-400-italic.woff2', 'fonts/literata-latin-600-normal.woff2', 'fonts/literata-latin-600-italic.woff2',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'
];
const COVERS = 'shelf-covers';
const EXTRAS = 'shelf-pdf-extras'; // pdf.js fonts, character maps and decoders: cached the first time a PDF needs them
const INBOX = 'shelf-inbox';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== COVERS && k !== EXTRAS && k !== INBOX).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/share-target')) {
    e.respondWith(takeShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  if (url.origin === location.origin) {
    if (req.mode === 'navigate') {
      e.respondWith(fetch(req).then(r => { if (r.ok && r.type === 'basic') { const copy = r.clone(); caches.open(VERSION).then(c => c.put('index.html', copy)); } return r; }).catch(() => caches.match('index.html')));
      return;
    }
    if (url.pathname.includes('/vendor/pdfjs/')) {
      e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req).then(r => { if (r.ok) { const copy = r.clone(); caches.open(EXTRAS).then(c => c.put(req, copy)); } return r; })));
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

// Files shared to Shelf from another app land here; the page picks them up from the cache.
async function takeShare(req) {
  try {
    const form = await req.formData();
    const c = await caches.open(INBOX);
    let k = 0;
    for (const f of form.getAll('books')) {
      if (!f || typeof f === 'string' || !/\.(epub|pdf|zip)$/i.test(f.name)) continue;
      await c.put(new Request(`inbox/${Date.now()}-${k++}/${encodeURIComponent(f.name)}`), new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream' } }));
    }
  } catch (e) { /* nothing usable was shared */ }
  return Response.redirect('./?shared=1', 303);
}
