// Minimal service worker: makes the site installable. It does not cache anything,
// so visitors always get the latest version of the site.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
