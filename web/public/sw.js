// Live, authenticated runs must never be stored in a service-worker cache.
// Only app navigations get an offline explanation; auth, APIs, streams and assets stay untouched.
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== "GET" || request.mode !== "navigate" || url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/auth/") || url.pathname.startsWith("/status") || url.pathname.startsWith("/webhooks/"))
    return;

  event.respondWith(
    fetch(request).catch(
      () =>
        new Response(
          `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light dark" />
    <title>Offline · mike-factory</title>
  </head>
  <body>
    <main>
      <h1>mike-factory is offline</h1>
      <p>Connect to the internet and try again. Live runs need a connection to the server.</p>
      <a href="">Try again</a>
    </main>
  </body>
</html>`,
          { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
        ),
    ),
  );
});
