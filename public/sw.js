// Self-unregistering cleanup Service Worker to neutralize any stale /sw.js
// left on localhost from a prior application. ZoomAlt does not register a SW.
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        if ('caches' in self) {
          const keys = await caches.keys();
          await Promise.all(keys.map((key) => caches.delete(key)));
        }
      } catch {
        // Ignore Cache Storage errors (e.g., SecurityError) so unregister still runs
      } finally {
        await self.registration.unregister();
      }
    })(),
  );
});
