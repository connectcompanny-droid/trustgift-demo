// Minimal service worker: makes the site installable. It does not cache anything,
// so visitors always get the latest version of the site.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
// A real fetch handler (network passthrough for page loads) is what Chrome looks for to allow installing.
self.addEventListener("fetch", event => {
  if (event.request.mode === "navigate") event.respondWith(fetch(event.request));
});
