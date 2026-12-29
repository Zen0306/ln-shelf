/**
 * Atomic IndexedDB Backup & Restore Store (Phase 8 — Stage 1).
 *
 * Guarantees:
 * - Operates strictly on `ln-shelf-db` v1 (zero DB schema migrations).
 * - NEVER opens `STORES.EPUB_FILES`, `STORES.COVERS`, `STORES.CHAPTERS`, or `STORES.PARAGRAPHS`
 *   in `'readwrite'` mode.
 * - All file reading, JSON validation, dry-run planning, manual episode rebuilding, and
 *   `validateStoreRecord` checks run BEFORE opening the IndexedDB `'readwrite'` transaction.
 * - Executes all restore writes inside ONE strictly synchronous `db.transaction()` callback
 *   (zero `async/await` inside `workFn`, resolving strictly on `tx.oncomplete`, rolling back
 *   atomically on any error).
 * - Updates `STORES.ILLUSTRATIONS` in place inside the synchronous transaction so every raster
 *   Blob remains untouched byte-for-byte.
 * - Post-commit reloads `settings.init()`, refreshes `quota.refresh()`, and emits domain events
 *   (`backup:restored`, `library:changed`, `bookmarks:changed`, `illustrations:updated`).
 */

import { STORES, validateStoreRecord } from '../db/schema.js';
import {
  MAX_BACKUP_BYTES,
  RESTORE_MODES,
  BACKUP_ERROR_CODES,
  BackupError,
  buildBackupPayload,
  parseAndValidateBackupJson,
  planBackupRestore,
} from './backup-schema.js';

const RESTORE_WRITE_STORES = Object.freeze([
  STORES.BOOKS,
  STORES.EPISODES,
  STORES.ILLUSTRATIONS,
  STORES.PROGRESS,
  STORES.BOOKMARKS,
  STORES.SETTINGS,
]);

function formatBackupFilename(timestamp = Date.now()) {
  const d = new Date(timestamp);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `ln-shelf-backup-${yyyy}-${mm}-${dd}.json`;
}

function measureUtf8Bytes(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength;
  }
  return str.length * 2;
}

/**
 * Create the IndexedDB-backed JSON User-State Backup & Restore repository.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   settings?: ReturnType<import('../db/settings-store.js').createSettingsStore> | null,
 *   quota?: ReturnType<import('../db/quota.js').createStorageQuotaManager> | null,
 *   events?: { emit: (name: string, payload?: any) => void } | null,
 * }} deps
 */
export function createBackupStore({ db, settings = null, quota = null, events = null }) {
  if (!db) {
    throw new TypeError('createBackupStore requires a db instance.');
  }

  function assertDatabaseAvailable() {
    const st = db.getState?.();
    if (st && st.degraded) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_STORAGE_UNAVAILABLE,
        'IndexedDB is currently unavailable (degraded mode).',
        {
          userMessage:
            'Offline IndexedDB storage is unavailable in this browser session, so backups cannot be exported or restored.',
        }
      );
    }
  }

  /**
   * Read lightweight user-data summary counts for Settings & Storage Management UI
   * inside one readonly IndexedDB transaction (never decodes Blobs).
   */
  async function getUserDataSummary() {
    assertDatabaseAvailable();
    const raw = await db.transaction(
      [
        STORES.BOOKS,
        STORES.BOOKMARKS,
        STORES.ILLUSTRATIONS,
        STORES.PROGRESS,
        STORES.EPISODES,
      ],
      'readonly',
      (ctx, stores) => {
        const out = {
          books: [],
          bookmarksCount: 0,
          illustrations: [],
          progressCount: 0,
          episodes: [],
        };
        ctx.track(stores[STORES.BOOKS].getAll(), (res) => {
          out.books = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.BOOKMARKS].count(), (res) => {
          out.bookmarksCount = Number.isInteger(res) ? res : 0;
        });
        ctx.track(stores[STORES.ILLUSTRATIONS].getAll(), (res) => {
          out.illustrations = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.PROGRESS].count(), (res) => {
          out.progressCount = Number.isInteger(res) ? res : 0;
        });
        ctx.track(stores[STORES.EPISODES].getAll(), (res) => {
          out.episodes = Array.isArray(res) ? res : [];
        });
        ctx.setResult(out);
      }
    );

    let totalEpubBytes = 0;
    for (const b of raw.books) {
      if (Number.isFinite(b?.byteSize) && b.byteSize > 0) {
        totalEpubBytes += b.byteSize;
      }
    }

    let unlockedIllustrationsCount = 0;
    for (const ill of raw.illustrations) {
      if (Number.isFinite(ill?.unlockedAt) && ill.unlockedAt > 0) {
        unlockedIllustrationsCount += 1;
      }
    }

    const manualChapters = new Set();
    for (const ep of raw.episodes) {
      if (ep?.isManual === true && ep.chapterId) {
        manualChapters.add(ep.chapterId);
      }
    }

    return Object.freeze({
      booksCount: raw.books.length,
      bookmarksCount: raw.bookmarksCount,
      unlockedIllustrationsCount,
      totalIllustrationsCount: raw.illustrations.length,
      progressCount: raw.progressCount,
      manualOverrideChaptersCount: manualChapters.size,
      totalEpubBytes,
    });
  }

  /**
   * Export a memory-safe, versioned JSON User-State Backup (Guardrail #1 allowlist symmetric).
   * Never reads or serializes EPUB, cover, or illustration Blobs.
   */
  async function exportBackupJson({ now = Date.now() } = {}) {
    assertDatabaseAvailable();
    const snapshot = await db.transaction(
      [
        STORES.BOOKS,
        STORES.EPISODES,
        STORES.ILLUSTRATIONS,
        STORES.PROGRESS,
        STORES.BOOKMARKS,
        STORES.SETTINGS,
      ],
      'readonly',
      (ctx, stores) => {
        const out = {
          books: [],
          episodes: [],
          illustrations: [],
          progress: [],
          bookmarks: [],
          settings: [],
        };
        ctx.track(stores[STORES.BOOKS].getAll(), (res) => {
          out.books = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.EPISODES].getAll(), (res) => {
          out.episodes = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.ILLUSTRATIONS].getAll(), (res) => {
          out.illustrations = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.PROGRESS].getAll(), (res) => {
          out.progress = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.BOOKMARKS].getAll(), (res) => {
          out.bookmarks = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.SETTINGS].getAll(), (res) => {
          out.settings = Array.isArray(res) ? res : [];
        });
        ctx.setResult(out);
      }
    );

    const payload = buildBackupPayload({ ...snapshot, exportedAt: now });
    const jsonText = JSON.stringify(payload, null, 2);
    const byteSize = measureUtf8Bytes(jsonText);
    const fileName = formatBackupFilename(payload.exportedAt);

    return Object.freeze({
      payload,
      jsonText,
      byteSize,
      fileName,
      stats: Object.freeze({ ...payload.stats }),
    });
  }

  /**
   * Read the live readonly snapshot needed to build a dry-run restore plan.
   */
  async function readLiveRestoreSnapshot() {
    assertDatabaseAvailable();
    return db.transaction(
      [
        STORES.BOOKS,
        STORES.CHAPTERS,
        STORES.PARAGRAPHS,
        STORES.EPISODES,
        STORES.ILLUSTRATIONS,
        STORES.PROGRESS,
        STORES.BOOKMARKS,
        STORES.SETTINGS,
      ],
      'readonly',
      (ctx, stores) => {
        const out = {
          books: [],
          chapters: [],
          paragraphs: [],
          episodes: [],
          illustrations: [],
          progress: [],
          bookmarks: [],
          settings: [],
        };
        ctx.track(stores[STORES.BOOKS].getAll(), (res) => {
          out.books = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.CHAPTERS].getAll(), (res) => {
          out.chapters = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.PARAGRAPHS].getAll(), (res) => {
          out.paragraphs = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.EPISODES].getAll(), (res) => {
          out.episodes = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.ILLUSTRATIONS].getAll(), (res) => {
          out.illustrations = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.PROGRESS].getAll(), (res) => {
          out.progress = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.BOOKMARKS].getAll(), (res) => {
          out.bookmarks = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.SETTINGS].getAll(), (res) => {
          out.settings = Array.isArray(res) ? res : [];
        });
        ctx.setResult(out);
      }
    );
  }

  /**
   * Parse, strictly validate, and build a side-effect-free Dry-Run Preview Plan
   * from a raw JSON string (performs ZERO database writes).
   *
   * @param {string} rawText
   * @param {{ mode?: 'merge' | 'replace', now?: number }} [options]
   */
  async function inspectBackupText(rawText, { mode = 'merge', now = Date.now() } = {}) {
    if (!RESTORE_MODES.includes(mode)) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Unsupported restore mode: ${String(mode)}`,
        { userMessage: 'Please select Merge or Replace restore mode.' }
      );
    }
    const validated = parseAndValidateBackupJson(rawText);
    const liveSnapshot = await readLiveRestoreSnapshot();
    const plan = planBackupRestore(validated, liveSnapshot, { mode, now });
    return Object.freeze({
      validated,
      plan,
    });
  }

  /**
   * Read and inspect a user-selected File/Blob with upfront 15 MB size guard (ZERO writes).
   *
   * @param {File | Blob} file
   * @param {{ mode?: 'merge' | 'replace', now?: number }} [options]
   */
  async function inspectBackupFile(file, { mode = 'merge', now = Date.now() } = {}) {
    if (!file || typeof file.text !== 'function') {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_JSON,
        'Expected a File or Blob for backup inspection.',
        { userMessage: 'Please select a valid LN Shelf JSON backup file.' }
      );
    }
    if (Number.isFinite(file.size) && file.size > MAX_BACKUP_BYTES) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_OVERSIZED,
        `Backup file (${file.size} bytes) exceeds 15 MB limit.`,
        { userMessage: 'Backup file exceeds the 15 MB safety limit and cannot be imported.' }
      );
    }
    const rawText = await file.text();
    const result = await inspectBackupText(rawText, { mode, now });
    return Object.freeze({
      ...result,
      rawText,
      fileName: typeof file.name === 'string' ? file.name : 'backup.json',
      byteSize: Number.isFinite(file.size) ? file.size : measureUtf8Bytes(rawText),
    });
  }

  /**
   * Atomically apply a validated dry-run restore plan inside ONE strictly synchronous
   * IndexedDB `'readwrite'` transaction across `[BOOKS, EPISODES, ILLUSTRATIONS, PROGRESS, BOOKMARKS, SETTINGS]`.
   *
   * Never opens `EPUB_FILES`, `COVERS`, `CHAPTERS`, or `PARAGRAPHS` in `'readwrite'` mode.
   *
   * @param {ReturnType<typeof planBackupRestore>} plan
   */
  async function applyBackupRestore(plan) {
    assertDatabaseAvailable();
    if (!plan || typeof plan !== 'object' || !plan.writes) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        'applyBackupRestore requires a valid restore plan.',
        { userMessage: 'Restore plan is missing or invalid.' }
      );
    }

    const w = plan.writes;

    // Pre-commit schema validation of every planned record BEFORE opening any transaction
    for (const s of w.settings || []) {
      validateStoreRecord(STORES.SETTINGS, s);
    }
    for (const epRepl of w.episodeReplacements || []) {
      for (const ep of epRepl.episodes || []) {
        validateStoreRecord(STORES.EPISODES, ep);
      }
    }
    for (const p of w.progress || []) {
      validateStoreRecord(STORES.PROGRESS, p);
    }
    for (const bm of w.bookmarks || []) {
      validateStoreRecord(STORES.BOOKMARKS, bm);
    }

    const unlockUpdateMap = new Map(
      (w.illustrationUnlockUpdates || []).map((u) => [u.id, u])
    );

    const committed = await db.transaction(RESTORE_WRITE_STORES, 'readwrite', (ctx, stores) => {
      const booksStore = stores[STORES.BOOKS];
      const episodesStore = stores[STORES.EPISODES];
      const illustrationsStore = stores[STORES.ILLUSTRATIONS];
      const progressStore = stores[STORES.PROGRESS];
      const bookmarksStore = stores[STORES.BOOKMARKS];
      const settingsStore = stores[STORES.SETTINGS];

      // 1. Settings
      if (w.clearSettings) {
        ctx.track(settingsStore.clear());
      }
      for (const s of w.settings || []) {
        ctx.track(settingsStore.put(s));
      }

      // 2. Book user-metadata & episode-count patches (NEVER deletes STORES.BOOKS — Refinement #2)
      for (const item of w.bookPatches || []) {
        ctx.track(booksStore.get(item.bookId), (liveBook) => {
          if (!liveBook) return;
          const nextBook = { ...liveBook, ...item.patch };
          validateStoreRecord(STORES.BOOKS, nextBook);
          ctx.track(booksStore.put(nextBook));
        });
      }

      // 3. Manual / reset episode replacements via synchronous deleteByIndexCursor -> put
      for (const epRepl of w.episodeReplacements || []) {
        ctx.deleteByIndexCursor(
          STORES.EPISODES,
          'by_bookId',
          IDBKeyRange.only(epRepl.bookId),
          () => {
            try {
              for (const ep of epRepl.episodes || []) {
                validateStoreRecord(STORES.EPISODES, ep);
                ctx.track(episodesStore.put(ep));
              }
            } catch (err) {
              ctx.abort(err);
            }
          }
        );
      }

      // 4. Progress
      if (w.clearProgress) {
        ctx.track(progressStore.clear());
      }
      for (const p of w.progress || []) {
        ctx.track(progressStore.put(p));
      }

      // 5. Bookmarks
      if (w.clearBookmarks) {
        ctx.track(bookmarksStore.clear());
      }
      for (const bm of w.bookmarks || []) {
        ctx.track(bookmarksStore.put(bm));
      }

      // 6. Illustration unlocks updated strictly in place (preserving Blob bytes byte-for-byte!)
      if (w.resetAllIllustrationUnlocks) {
        const cursorReq = illustrationsStore.openCursor();
        cursorReq.onsuccess = () => {
          try {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const current = cursor.value;
            const plannedUnlock = unlockUpdateMap.get(current.id) || null;
            const nextUnlockedAt = plannedUnlock ? plannedUnlock.unlockedAt : 0;
            const nextUnlockSource = plannedUnlock ? plannedUnlock.unlockSource : null;
            if (
              current.unlockedAt !== nextUnlockedAt ||
              (current.unlockSource ?? null) !== nextUnlockSource
            ) {
              const nextRec = {
                ...current,
                unlockedAt: nextUnlockedAt,
                unlockSource: nextUnlockSource,
              };
              validateStoreRecord(STORES.ILLUSTRATIONS, nextRec);
              ctx.track(cursor.update(nextRec));
            }
            cursor.continue();
          } catch (err) {
            ctx.abort(err);
          }
        };
        cursorReq.onerror = () => {
          ctx.abort(cursorReq.error);
        };
      } else {
        for (const u of w.illustrationUnlockUpdates || []) {
          ctx.track(illustrationsStore.get(u.id), (current) => {
            if (!current) return;
            const nextRec = {
              ...current,
              unlockedAt: u.unlockedAt,
              unlockSource: u.unlockSource,
            };
            validateStoreRecord(STORES.ILLUSTRATIONS, nextRec);
            ctx.track(illustrationsStore.put(nextRec));
          });
        }
      }

      ctx.setResult({
        mode: plan.mode,
        restoredAt: Date.now(),
        summary: plan.summary,
      });
    });

    // Post-commit synchronization (strictly outside the IDB transaction)
    if (settings && typeof settings.init === 'function') {
      await settings.init();
    }
    if (quota && typeof quota.refresh === 'function') {
      quota.refresh().catch(() => {});
    }

    events?.emit('backup:restored', committed);
    events?.emit('library:changed', { reason: 'backup-restored', mode: plan.mode });
    events?.emit('bookmarks:changed', { reason: 'backup-restored', mode: plan.mode });
    events?.emit('illustrations:updated', { reason: 'backup-restored', mode: plan.mode });

    return Object.freeze(committed);
  }

  /**
   * Convenience helper: inspect a File/Blob and immediately apply the resulting plan.
   *
   * @param {File | Blob} file
   * @param {{ mode?: 'merge' | 'replace', now?: number }} [options]
   */
  async function restoreBackupFile(file, { mode = 'merge', now = Date.now() } = {}) {
    const inspected = await inspectBackupFile(file, { mode, now });
    const committed = await applyBackupRestore(inspected.plan);
    return Object.freeze({
      ...committed,
      plan: inspected.plan,
    });
  }

  return Object.freeze({
    getUserDataSummary,
    exportBackupJson,
    inspectBackupText,
    inspectBackupFile,
    applyBackupRestore,
    restoreBackupFile,
  });
}
