/**
 * LN Shelf — Application Bootstrap (Phase 5)
 *
 * Startup order:
 * 1. Initialize core event bus, viewport observer, router, and PWA controller.
 * 2. Initialize IndexedDB (`ln-shelf-db`), persisted settings, quota manager,
 *    EPUB importer (backed by locally bundled JSZip), virtual episode store,
 *    cover cache, and library store.
 * 3. Mount the responsive shell with persisted preferences applied, start routing,
 *    register the Service Worker, and initialize storage quota monitoring.
 */

import { createEventBus } from './core/events.js';
import { createViewportObserver } from './core/viewport.js';
import { createRouter } from './core/router.js';
import { createPwaController } from './core/pwa.js';
import { attachHardwareBackButton } from './core/native-bridge.js';
import { createDatabase } from './db/database.js';
import { createSettingsStore } from './db/settings-store.js';
import { createStorageQuotaManager } from './db/quota.js';
import { createEpubImporter } from './epub/importer.js';
import { createEpisodeStore } from './episodes/episode-store.js';
import { createCoverCache } from './library/cover-cache.js';
import { createLibraryStore } from './library/library-store.js';
import { createBookmarkStore } from './bookmarks/bookmark-store.js';
import { createIllustrationStore } from './illustrations/illustration-store.js';
import { createBackupStore } from './backup/backup-store.js';
import { createReaderState } from './reader/reader-state.js';
import { createAppShell } from './ui/shell.js';

async function bootstrap() {
  const events = createEventBus();
  const viewport = createViewportObserver(events);
  const router = createRouter(events);
  const pwa = createPwaController(events);

  const db = createDatabase({ events });
  const settings = createSettingsStore({ db, events });
  const quota = createStorageQuotaManager({ events, db });
  const epubImporter = createEpubImporter({ db, quota, settings, events });
  const episodeStore = createEpisodeStore({ db, settings, events });
  const coverCache = createCoverCache({ db });
  const libraryStore = createLibraryStore({ db, quota, coverCache, events });
  const bookmarkStore = createBookmarkStore({ db, events });
  const illustrationStore = createIllustrationStore({ db, events });
  const backupStore = createBackupStore({ db, settings, quota, events });

  // Load persisted settings (ui.theme, library.*, reader.*, episodes.targetWords)
  // before initializing reader state and rendering the initial route.
  await settings.init();

  const readerState = createReaderState({ db, episodeStore, settings, events });

  const shell = createAppShell({
    events,
    router,
    viewport,
    pwa,
    db,
    settings,
    quota,
    epubImporter,
    episodeStore,
    coverCache,
    libraryStore,
    bookmarkStore,
    illustrationStore,
    backupStore,
    readerState,
  });
  shell.start();
  router.start();
  pwa.start();

  const backButtonHandle = attachHardwareBackButton((info) =>
    shell.handleHardwareBack(info)
  );
  if (backButtonHandle.active) {
    window.addEventListener(
      'pagehide',
      () => {
        backButtonHandle.destroy();
      },
      { once: true }
    );
  }

  // Monitor quota & request persistent storage asynchronously without blocking first paint
  quota.init({ requestPersist: true }).catch((error) => {
    console.warn('[LN Shelf] Quota initialization warning:', error);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      bootstrap().catch((error) => {
        console.error('[LN Shelf] Fatal bootstrap error:', error);
      });
    },
    { once: true }
  );
} else {
  bootstrap().catch((error) => {
    console.error('[LN Shelf] Fatal bootstrap error:', error);
  });
}
