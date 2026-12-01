// Service Worker de «Mi Gestión Escolar» — Offline-First.
// Para el hospedaje real (GitHub Pages): copia este archivo como `sw.js`
// JUNTO al index.html publicado (misma carpeta). Todas las rutas son
// relativas a su propia ubicación, así funciona en cualquier subcarpeta
// (https://usuario.github.io/mi-gestion-escolar/ incluido).
//
// REGLA DE DESPLIEGUE (B2): sube el número de CACHE en CADA despliegue
// (mge-v2, mge-v3, …). Un equipo que ya abrió la app solo recibe la
// versión nueva si el nombre de la caché cambia; si no, puede seguir
// usando la versión vieja indefinidamente.
//
// Estrategia: los archivos de LÓGICA y CONFIGURACIÓN (.js, .css, .json,
// incluido firebase-config.js) se piden PRIMERO A LA RED y la caché es
// solo el respaldo sin conexión — así un arreglo llega en cuanto el
// equipo vuelve a tener internet. La página y el resto de estáticos
// (íconos, fuentes) también van red-primero con respaldo en caché, para
// que sin internet la app abra al instante desde la copia guardada.
const CACHE = "mge-v20";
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
  // TODO lo demás (lógica, configuración, íconos): RED PRIMERO; la caché
  // solo responde cuando no hay conexión. Nada se sirve viejo habiendo red.
  event.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
        return res;
      })
      .catch(() => caches.match(req))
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
