// Service Worker de «Mi Gestión Escolar» — Offline-First.
// Para el hospedaje real (GitHub Pages): copia este archivo como `sw.js`
// JUNTO al index.html publicado (misma carpeta). Todas las rutas son
// relativas a su propia ubicación, así funciona en cualquier subcarpeta
// (https://usuario.github.io/mi-gestion-escolar/ incluido).
// Estrategia: la app y sus archivos se guardan en caché al abrir con red
// (cache-first para estáticos) y las llamadas de datos van red-primero con
// respaldo en caché; sin internet la app abre al instante desde la caché.
const CACHE = "mge-v1";
const CORE = ["./", "./index.html", "./manifest.json"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return; // los guardados los maneja la app (bandeja local)
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === "navigate") {
    // La página: red primero; sin red, la copia guardada (abre al instante).
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put("./index.html", copy));
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }
  // Estáticos (JS/CSS/íconos/fuentes del propio sitio): caché primero.
  event.respondWith(
    caches.match(req).then((hit) => hit ?? fetch(req).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((cache) => cache.put(req, copy));
      return res;
    }))
  );
});

// Las notificaciones locales de recordatorios se muestran por esta vía
// cuando la app instalada las programa (ver «Activar avisos» en Calendario).
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window" }).then((wins) => {
    if (wins.length > 0) return wins[0].focus();
    return self.clients.openWindow("./");
  }));
});
