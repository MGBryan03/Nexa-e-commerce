/* Fase 35 PWA — espelha src/lib/pwa-core.ts. Nunca cacheia privado. */
const VERSION = "nexxa-pwa-v2";
const STATIC_CACHE = VERSION + "-static";
const PAGE_CACHE = VERSION + "-pages";
const IMAGE_CACHE = VERSION + "-images";
const PRECACHE = [
  "/offline.html",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/favicon.png",
];
const PRIVATE_PATH =
  /^\/(?:admin|conta|carrinho|meus-pedidos|favoritos|listas|minha-despensa|entregador|reset-password|_serverFn|api)(?:\/|$)|^\/lista\//;
const STATIC_EXT = /\.(?:js|css|woff2?|ttf|otf|png|jpe?g|webp|avif|gif|svg|ico)$/i;
self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((c) => c.addAll(PRECACHE))
      .catch(() => {}),
  );
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      const keep = new Set([STATIC_CACHE, PAGE_CACHE, IMAGE_CACHE]);
      for (const k of await caches.keys()) if (!keep.has(k)) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});
self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
  if (e.data === "CLEAR_PRIVATE") e.waitUntil(caches.delete(PAGE_CACHE));
});
function strategy(req, url) {
  if (req.method !== "GET" || req.headers.has("authorization")) return "network-only";
  if (url.origin !== self.location.origin)
    return /\.(?:png|jpe?g|webp|avif|gif)$/i.test(url.pathname) ? "swr-image" : "network-only";
  if (PRIVATE_PATH.test(url.pathname) || url.searchParams.has("token")) return "network-only";
  if (req.mode === "navigate") return "network-first";
  if (STATIC_EXT.test(url.pathname))
    return url.pathname.startsWith("/assets/") ? "cache-first" : "swr";
  if (url.pathname === "/manifest.webmanifest" || url.pathname === "/offline.html") return "swr";
  return "network-only";
}
async function put(cacheName, req, res) {
  if (res && res.ok && res.type !== "opaque") {
    const c = await caches.open(cacheName);
    await c.put(req, res.clone());
  }
  return res;
}
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const s = strategy(e.request, url);
  if (s === "network-only") return;
  if (s === "cache-first")
    e.respondWith(
      caches
        .match(e.request)
        .then((hit) => hit || fetch(e.request).then((r) => put(STATIC_CACHE, e.request, r))),
    );
  else if (s === "swr" || s === "swr-image")
    e.respondWith(
      caches.match(e.request).then((hit) => {
        const net = fetch(e.request)
          .then((r) => put(s === "swr-image" ? IMAGE_CACHE : STATIC_CACHE, e.request, r))
          .catch(() => hit);
        return hit || net;
      }),
    );
  else if (s === "network-first")
    e.respondWith(
      fetch(e.request)
        .then((r) => put(PAGE_CACHE, e.request, r))
        .catch(
          async () =>
            (await caches.match(e.request)) ||
            (await caches.match("/offline.html")) ||
            Response.error(),
        ),
    );
});
/* Push: só chega aqui com inscrição real (VAPID) criada pelo cliente. */
self.addEventListener("push", (e) => {
  let data = {};
  try {
    data = e.data ? e.data.json() : {};
  } catch {
    data = { title: "Novidade da loja", body: e.data ? e.data.text() : "" };
  }
  const url =
    typeof data.url === "string" &&
    data.url.startsWith("/") &&
    !data.url.startsWith("//") &&
    !data.url.includes("\\")
      ? data.url
      : "/";
  e.waitUntil(
    self.registration.showNotification(String(data.title || "Novidade da loja").slice(0, 80), {
      body: String(data.body || "").slice(0, 180),
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-96.png",
      data: { url },
    }),
  );
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/";
  e.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list)
        if (new URL(c.url).origin === self.location.origin && "focus" in c) {
          c.navigate(url);
          return c.focus();
        }
      return clients.openWindow(url);
    }),
  );
});
