// Lets the app open with no signal. Always tries the network first, so updates show up right away.
const CACHE = "thousand-hours-3"
const SHELL = ["/", "/fonts/national-park.woff2", "/manifest.webmanifest", "/icon-192.png"]
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting() })
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())))
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url)
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return
  const net = fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request.mode === "navigate" ? "/" : e.request, copy))) }
    return r
  })
  const saved = () => caches.match(e.request.mode === "navigate" ? "/" : e.request)
  // Weak signal: after 3 seconds, fall back to the saved copy if there is one.
  const slow = new Promise(r => setTimeout(r, 3000)).then(saved).then(r => r || net)
  e.respondWith(Promise.race([net, slow]).catch(() => saved().then(r => r || Response.error())))
})
