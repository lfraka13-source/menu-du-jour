// Service worker minimal de Menu du jour : rend l'appli installable et
// permet de l'ouvrir même sans réseau (dernière version de la page en cache).
// Stratégie "réseau d'abord" : on sert toujours la version la plus récente
// quand il y a du réseau, le cache ne sert qu'en secours hors ligne.
const CACHE = "mdj-v1";
const OFFLINE_URLS = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(OFFLINE_URLS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const req = event.request;
  const url = new URL(req.url);
  // On ne touche qu'aux pages et fichiers de notre propre site, jamais aux API
  if (req.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok && (req.mode === "navigate" || OFFLINE_URLS.includes(url.pathname))) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req.mode === "navigate" ? "/" : req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req.mode === "navigate" ? "/" : req))
  );
});
