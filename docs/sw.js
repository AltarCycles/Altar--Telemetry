/* Offline copy of the app. One cache per build, filled in full before it is used, so the page never runs a mix of two builds.
 * A new build is picked up when the browser re-checks this file (every visit with signal): it installs beside the old one,
 * takes over at once, and the page reloads itself when it is not in the middle of something.
 * BUILD must change with every release (tests/link.test.mjs checks it against the page header). */
const BUILD = 6;
const CACHE = 'altar-telemetry-build-' + BUILD;
const FILES = ['./', 'atl.js', 'getrun.js', 'store.js', 'analysis.js', 'cal.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];

self.addEventListener('install', function (ev) {
  ev.waitUntil(caches.open(CACHE).then(function (c) {
    // cache: 'reload' goes past the browser's own HTTP cache, which may still hold the previous build's files
    return c.addAll(FILES.map(function (f) { return new Request(f, { cache: 'reload' }); }));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (ev) {
  ev.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('altar-telemetry-build-') === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (ev) {
  const rq = ev.request;
  if (rq.method !== 'GET' || new URL(rq.url).origin !== self.location.origin) return;
  ev.respondWith(caches.open(CACHE).then(function (c) {
    const key = rq.mode === 'navigate' ? './' : rq;       // any way of opening the app gets the one page
    return c.match(key, { ignoreSearch: true }).then(function (hit) { return hit || fetch(rq); });
  }));
});
self.addEventListener('message', function (ev) { if (ev.data === 'build' && ev.ports[0]) ev.ports[0].postMessage(BUILD); });
