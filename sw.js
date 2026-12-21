/* 오프라인용: 앱 파일을 캐시해 두고 캐시 우선으로 응답. 파일을 바꾸면 VERSION 을 올린다. */
const VERSION = 'clv-2';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'library.js', 'clip-worker.js',
  'vendor/sql-wasm.js', 'vendor/sql-wasm.wasm', 'fonts/Galmuri11.woff2', 'fonts/Galmuri11-Bold.woff2',
  'manifest.webmanifest', 'icons/icon-64.png', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
