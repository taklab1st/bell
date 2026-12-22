/* 発表ベル — オフラインでも開けるようにする Service Worker
 * ネットにつながるときは常に最新版を取りに行き（3 秒で諦める）、つながらないときは保存した版を使う。 */
const CACHE = 'presentation-bell-v4';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  const fromNetwork = fetch(req).then((res) => {
    if (res && res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy));
    }
    return res;
  });
  const fromCache = () => caches.match(req, { ignoreSearch: true })
    .then((r) => r || (req.mode === 'navigate' ? caches.match('./index.html') : undefined));
  const timeout = new Promise((resolve) => setTimeout(resolve, 3000));

  event.respondWith((async () => {
    try {
      const res = await Promise.race([fromNetwork, timeout.then(() => null)]);
      if (res) return res;
      const cached = await fromCache();
      return cached || await fromNetwork;
    } catch (_) {
      const cached = await fromCache();
      if (cached) return cached;
      throw _;
    }
  })());
});
