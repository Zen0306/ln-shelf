/**
 * LN Shelf — Offline-First Application Shell Service Worker
 *
 * Policy:
 * - Pre-caches ONLY the explicit static application shell allowlist under a
 *   versioned Cache Storage key (`ln-shelf-shell-v14`).
 * - Resolves all asset URLs relative to `self.registration.scope` so both root
 *   (`/`) and subpath (`/ln-shelf/`) deployments work identically.
 * - Cleans up obsolete `ln-shelf-shell-*` cache versions on activate.
 * - NEVER caches imported EPUB binaries, extracted book assets, or user data;
 *   all book content lives exclusively in IndexedDB (Phase 2+).
 */

const CACHE_PREFIX = 'ln-shelf-shell-';
const CACHE_VERSION = 'v14';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;

const APP_SHELL_ASSETS = Object.freeze([
  './',
  './index.html',
  './manifest.webmanifest',
  './vendor/jszip.min.js',
  './assets/icons/icon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-512.png',
  './src/styles/tokens.css',
  './src/styles/reset.css',
  './src/styles/layout.css',
  './src/styles/components.css',
  './src/styles/library.css',
  './src/styles/reader.css',
  './src/styles/bookmarks.css',
  './src/styles/gallery.css',
  './src/styles/backup.css',
  './src/app.js',
  './src/core/events.js',
  './src/core/ids.js',
  './src/core/viewport.js',
  './src/core/router.js',
  './src/core/native-bridge.js',
  './src/core/update-checker.js',
  './src/core/pwa.js',
  './src/db/errors.js',
  './src/db/schema.js',
  './src/db/migrations.js',
  './src/db/database.js',
  './src/db/settings-store.js',
  './src/db/quota.js',
  './src/epub/errors.js',
  './src/epub/path-utils.js',
  './src/epub/hash.js',
  './src/epub/zip-reader.js',
  './src/epub/opf-parser.js',
  './src/epub/toc-parser.js',
  './src/epub/sanitizer.js',
  './src/epub/chapter-extractor.js',
  './src/epub/asset-extractor.js',
  './src/epub/importer.js',
  './src/episodes/errors.js',
  './src/episodes/duration.js',
  './src/episodes/cold-open.js',
  './src/episodes/segmenter.js',
  './src/episodes/episode-store.js',
  './src/library/query.js',
  './src/library/cover-cache.js',
  './src/library/library-store.js',
  './src/library/fallback-cover.js',
  './src/library/library-view.js',
  './src/library/book-detail-modal.js',
  './src/bookmarks/bookmark-store.js',
  './src/bookmarks/bookmarks-view.js',
  './src/illustrations/illustration-store.js',
  './src/illustrations/lightbox.js',
  './src/illustrations/gallery-view.js',
  './src/backup/backup-schema.js',
  './src/backup/backup-store.js',
  './src/backup/backup-panel.js',
  './src/reader/reader-state.js',
  './src/reader/content-renderer.js',
  './src/reader/vn-mode.js',
  './src/reader/listen-mode.js',
  './src/reader/navigation-sheet.js',
  './src/reader/reader-view.js',
  './src/tts/tts-controller.js',
  './src/ui/icons.js',
  './src/ui/shell.js',
]);

function resolveScopeUrl(relativePath) {
  return new URL(relativePath, self.registration.scope).href;
}

function getAllowlistedUrls() {
  return new Set(APP_SHELL_ASSETS.map(resolveScopeUrl));
}

function normalizeUrlWithoutSearchOrHash(rawUrl) {
  const parsed = new URL(rawUrl);
  parsed.hash = '';
  parsed.search = '';
  return parsed.href;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const urls = APP_SHELL_ASSETS.map(resolveScopeUrl);
      await Promise.all(
        urls.map(async (url) => {
          const response = await fetch(new Request(url, { cache: 'reload' }));
          if (!response.ok) {
            throw new Error(`[SW] Failed to precache ${url} (HTTP ${response.status})`);
          }
          await cache.put(url, response);
        })
      );
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Only handle same-origin HTTP(S) GET requests
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin !== self.location.origin) return;
  if (!url.href.startsWith(self.registration.scope)) return;

  // Explicitly never intercept or cache EPUB archives
  if (url.pathname.toLowerCase().endsWith('.epub')) return;

  const indexUrl = resolveScopeUrl('./index.html');
  const allowlisted = getAllowlistedUrls();

  // Navigation requests: network-first, falling back to cached index.html offline
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const networkResponse = await fetch(request);
          return networkResponse;
        } catch {
          const cache = await caches.open(CACHE_NAME);
          const cachedIndex = await cache.match(indexUrl);
          if (cachedIndex) return cachedIndex;
          return new Response('LN Shelf is offline and the app shell is not cached yet.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  // Allowlisted app-shell static assets: cache-first with clean network fallback
  const normalizedHref = normalizeUrlWithoutSearchOrHash(request.url);
  if (allowlisted.has(normalizedHref)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(normalizedHref);
        if (cached) {
          return cached;
        }
        const networkResponse = await fetch(request);
        if (networkResponse.ok && networkResponse.type === 'basic') {
          await cache.put(normalizedHref, networkResponse.clone());
        }
        return networkResponse;
      })()
    );
  }
});
