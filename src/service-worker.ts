const CACHE_NAME = "wash-cache";
const urlsToCache = [
  "./process.js",
  "./syscalls.js",
  "./utils.js",
  "./process-manager.js",
  "./types.js",
  "./devices.js",
  "./filesystem/proc-filesystem/proc-filesystem.js",
  "./filesystem/proc-filesystem/proc-tree.js",
  "./filesystem/proc-filesystem/proc-descriptors.js",
  "./filesystem/top-level-fs.js",
  "./filesystem/filesystem.js",
  "./filesystem/fsa-filesystem/utils.js",
  "./filesystem/fsa-filesystem/fsa-filesystem.js",
  "./filesystem/fsa-filesystem/fsa-descriptors.js",
  "./filesystem/fsa-filesystem/metadata.js",
  "./filesystem/virtual-filesystem/virtual-filesystem.js",
  "./filesystem/virtual-filesystem/terminals/hterm-terminal.js",
  "./filesystem/virtual-filesystem/terminals/terminal.js",
  "./filesystem/virtual-filesystem/terminals/termios.js",
  "./filesystem/virtual-filesystem/devices/driver-manager.js",
  "./filesystem/virtual-filesystem/devices/device-filesystem.js",
  "./filesystem/virtual-filesystem/devices/fifo.js",
  "./filesystem/virtual-filesystem/devices/wget-device.js",
  "./filesystem/virtual-filesystem/devices/mem-devices.js",
  "./filesystem/virtual-filesystem/devices/abstract-device-descriptor.js",
  "./jswasi.js",
  "./constants.js",
  "./service-worker.js",
  "./third_party/hterm.js",
  "./third_party/vfs.js",
  "./third_party/idb-keyval.js",
];

self.addEventListener("install", async () => {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(urlsToCache);
});

async function invalidateCache(): Promise<void> {
  // There is little use in explicitly caching javascript sources between
  // page reloads. This only leads to potential compatibility problems when
  // updating jswasi upstream. This ensures that the caching takes effect
  // only when loading the sources for starting web workers (which is the
  // only reasonable use case of this cache)
  const keys = await caches.keys();
  await Promise.all(keys.map(key => { caches.delete(key); }));
}

async function handleFetch(request: Request): Promise<Response> {
  if (request.mode === "navigate") {
    await invalidateCache();
  }

  return caches.match(request).then(async (response: Response) => {
    if (response === undefined) {
      response = await fetch(request);
    }

    if (response.status === 0)
      return response;

    const headers = new Headers(response.headers);
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    headers.set("Cross-Origin-Opener-Policy", "same-origin");

    return new Response(
      response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
  });
}

self.addEventListener("fetch", (event: Event) => {
  const fetchEvent = event as FetchEvent;
  const request = fetchEvent.request;
  if (request.mode === "navigate" && crossOriginIsolated) {
    invalidateCache();
    return;
  }
  fetchEvent.respondWith(handleFetch(request));
});
