// App shell cache (network first, so deploys land) plus the share-target inbox.
const VERSION = 'calories-v1';
const SHELL = ['./', 'index.html', 'app.js', 'estimator.js', 'db.js', 'manifest.webmanifest', 'vendor/anthropic-sdk-1.17.0.js', 'icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION && k !== 'share-inbox') await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  const scope = new URL(self.registration.scope);

  if (req.method === 'POST' && url.origin === scope.origin && url.pathname === `${scope.pathname}share`) {
    event.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;

  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy));
      }
      return res;
    } catch {
      return (await caches.match(req, { ignoreSearch: true })) || (await caches.match('./')) || Response.error();
    }
  })());
});

async function receiveShare(req) {
  const form = await req.formData();
  const inbox = await caches.open('share-inbox');
  let i = 0;
  for (const f of form.getAll('photos')) {
    if (!(f instanceof File)) continue;
    await inbox.put(new Request(`share-inbox/${Date.now()}-${i++}`), new Response(f, {
      headers: { 'content-type': f.type || 'image/jpeg', 'x-name': encodeURIComponent(f.name || 'photo.jpg'), 'x-last-modified': String(f.lastModified || Date.now()) },
    }));
  }
  const text = [form.get('title'), form.get('text')].filter((x) => typeof x === 'string' && x.trim()).join(' ');
  if (text) await inbox.put(new Request('share-inbox/text'), new Response(text));
  return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
}
