/* ZeroPass service worker: installable app + offline start screen. */
const CACHE = 'zeropass-v21';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png?v=2', './icon-512.png?v=2', './icon-maskable-512.png?v=2', './apple-touch-icon.png?v=2', './favicon-32.png?v=2'];
const CDN = [
  'https://cdn.tailwindcss.com',
  'https://cdn.jsdelivr.net/npm/sweetalert2@11',
  'https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800;900&display=swap',
  'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'
];

const OFFLINE_HTML = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ZeroPass — بدون اتصال</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:linear-gradient(135deg,#0f172a,#1e1b4b 50%,#0f172a);color:#f8fafc;
font-family:system-ui,'Segoe UI',Tahoma,sans-serif;text-align:center;padding:24px}
.card{background:rgba(30,41,59,.7);border:1px solid rgba(255,255,255,.12);border-radius:24px;
padding:32px 24px;max-width:420px}.b{font-size:44px}h1{font-size:20px;margin:12px 0 8px}
p{font-size:13px;color:#94a3b8;line-height:1.8;margin:0 0 20px}
button{background:#4f46e5;color:#fff;border:0;border-radius:14px;padding:12px 22px;font-size:14px;font-weight:700}
</style></head><body><div class="card"><div class="b">📴</div>
<h1>لا يوجد اتصال بالإنترنت</h1>
<p>افتح التطبيق مرة واحدة وأنت متصل ليُحفظ على جهازك، بعدها يعمل ويفتح من الشاشة الرئيسية بدون إنترنت.</p>
<button onclick="location.reload()">إعادة المحاولة</button></div></body></html>`;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL).catch(() => {});
    for (const url of CDN) {
      try { await cache.add(new Request(url, { mode: 'cors' })); } catch (e) { /* offline at install */ }
    }
    self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === location.origin) {
    if (req.mode === 'navigate') {
      event.respondWith((async () => {
        try {
          // دايماً من الشبكة، ومش من كاش المتصفح: GitHub Pages بيدّي max-age،
          // فمن غير no-store الموبايل ممكن يفضل يوري النسخة القديمة بعد النشر.
          const fresh = await fetch(new Request(req, { cache: 'no-store' }));
          const cache = await caches.open(CACHE);
          cache.put('./index.html', fresh.clone());
          return fresh;
        } catch (e) {
          const cache = await caches.open(CACHE);
          return (await cache.match('./index.html')) || (await cache.match('./')) ||
            new Response(OFFLINE_HTML, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
        }
      })());
      return;
    }
    event.respondWith(caches.match(req).then(hit => hit || fetch(req)));
    return;
  }

  // CDN assets: serve from cache, refresh in the background
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    const net = fetch(req).then(r => { if (r && r.ok) cache.put(req, r.clone()); return r; }).catch(() => null);
    return hit || (await net) || Response.error();
  })());
});
