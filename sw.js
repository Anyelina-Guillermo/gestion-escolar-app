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
// Estrategia (mge-v31, blindaje de diseño; caché mge-v32):
//   · El PAQUETE (bundle JS y la hoja de estilos, ambos con hash en el
//     nombre) se PRECARGA al instalar y se sirve CACHÉ PRIMERO: su
//     nombre cambia con cada versión, así que lo guardado es siempre
//     exactamente lo de esta versión — la página jamás se queda
//     esperando una hoja que no llega para pintarse con su marca.
//   · TODO lo que se guarda en caché pasa la guarda `res.ok`: una
//     respuesta de error (404, 500, la página de error del hospedaje)
//     NUNCA entra en la caché. El service worker anterior guardaba
//     cualquier respuesta, y una bajada fallida de la hoja de estilos
//     podía quedar envenenada y servirse para siempre.
//   · La página y los archivos de LÓGICA y CONFIGURACIÓN (standalone,
//     firebase-config) van RED PRIMERO con respaldo en caché: un
//     arreglo llega en cuanto el equipo vuelve a tener internet, y sin
//     conexión la app abre al instante desde la copia guardada.
const CACHE = "mge-v32";
const CORE = ["./", "./index.html", "./manifest.json", "./assets/index-7q1cpdb4.js", "./assets/index-3mpwcaxw.css", "./icon-192.png", "./icon-512.png"];
// Activos con hash en el nombre: inmutables por versión.
const HASHED_ASSET = /\/assets\/index-[^/]+\.(?:js|css)$/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(CORE.map((url) =>
        fetch(url)
          .then((res) => { if (res.ok) return cache.put(url, res); })
          .catch(() => { /* sin red al instalar: el fetch en vivo lo repone */ })
      )))
      .then(() => self.skipWaiting())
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
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put("./index.html", copy));
          }
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }
  if (HASHED_ASSET.test(url.pathname)) {
    // El paquete con hash: CACHÉ PRIMERO (ya viajó en la precarga de
    // esta versión); si falta, se pide a la red y se guarda SOLO si
    // la respuesta es buena.
    event.respondWith(
      caches.match(req).then((hit) => hit ?? fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      }))
    );
    return;
  }
  // TODO lo demás (lógica, configuración, íconos): RED PRIMERO; la caché
  // solo responde cuando no hay conexión y solo guarda respuestas
  // buenas. Nada se sirve viejo habiendo red, nada malo se guarda.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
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
