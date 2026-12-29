/**
 * Progressive Spoiler-Safe Illustration Repository & Managed Gallery Cache (Phase 7 — Stage 1).
 *
 * Security & spoiler-safety guarantees:
 * - Operates strictly on `STORES.ILLUSTRATIONS` in `ln-shelf-db` v1 (no DB schema migration).
 * - Strict spoiler redaction (`toSafeIllustrationItem`): locked records (`!(unlockedAt > 0)`)
 *   NEVER expose `blob`, `alt`, `caption`, `href`, `mimeType`, or `byteSize`.
 * - Progressive unlocking (`unlockIllustration`) is strictly idempotent: once `unlockedAt > 0`,
 *   subsequent calls perform zero IndexedDB writes and never alter the original unlock timestamp.
 * - Explicit per-book reveal (`unlockAllForBook`) validates `bookId` upfront, runs
 *   `validateStoreRecord(STORES.ILLUSTRATIONS, nextRecord)` on each newly unlocked record inside
 *   a synchronous `openCursor` loop, preserves every Blob byte-for-byte, and preserves existing
 *   `'reading'` unlock timestamps untouched (Guardrail #2).
 * - `createGalleryUrlCache` enforces BOTH `record.unlockedAt > 0` AND binary raster magic-byte
 *   validation (`detectSafeRasterMime`) before calling `URL.createObjectURL`, with active-ID-safe
 *   pruning and complete `revokeAll()` cleanup (`URL_SPY leaked === 0`).
 */

import { isValidBookId, isValidIllustrationId } from '../core/ids.js';
import { STORES, validateStoreRecord } from '../db/schema.js';
import { detectSafeRasterMime } from '../epub/asset-extractor.js';

export const GALLERY_STATUS_FILTERS = Object.freeze(['all', 'unlocked', 'locked']);
export const UNLOCK_SOURCES = Object.freeze({
  READING: 'reading',
  MANUAL_SPOILER: 'manual-spoiler-override',
});

/**
 * Project a raw `STORES.ILLUSTRATIONS` record into a spoiler-safe UI view item.
 * Locked items strictly strip `blob`, `alt`, `caption`, `href`, `mimeType`, and `byteSize`.
 * Unlocked items expose safe display metadata while still omitting the raw `blob`
 * (Blobs are decoded strictly on demand via `createGalleryUrlCache`).
 *
 * @param {Record<string, any> | null | undefined} record
 * @param {{ bookTitle?: string, bookAuthor?: string }} [extra]
 */
export function toSafeIllustrationItem(record, { bookTitle = '', bookAuthor = '' } = {}) {
  if (!record || typeof record !== 'object') return null;

  const unlockedAt =
    Number.isFinite(record.unlockedAt) && record.unlockedAt > 0
      ? Math.trunc(record.unlockedAt)
      : 0;
  const unlocked = unlockedAt > 0;

  const base = {
    id: record.id || '',
    bookId: record.bookId || '',
    chapterId: record.chapterId || '',
    chapterIndex: Number.isInteger(record.chapterIndex) ? record.chapterIndex : 0,
    paragraphId: record.paragraphId || '',
    paragraphOrdinal: Number.isInteger(record.paragraphOrdinal) ? record.paragraphOrdinal : 0,
    ordinal: Number.isInteger(record.ordinal) ? record.ordinal : 0,
    isFullPage: Boolean(record.isFullPage),
    unlocked,
    unlockedAt,
    unlockSource: unlocked ? record.unlockSource || UNLOCK_SOURCES.READING : null,
  };

  if (bookTitle) base.bookTitle = bookTitle;
  if (bookAuthor) base.bookAuthor = bookAuthor;

  if (!unlocked) {
    return Object.freeze(base);
  }

  return Object.freeze({
    ...base,
    alt: typeof record.alt === 'string' ? record.alt : '',
    caption: typeof record.caption === 'string' ? record.caption : '',
    mimeType: typeof record.mimeType === 'string' ? record.mimeType : '',
    byteSize: Number.isFinite(record.byteSize) ? record.byteSize : 0,
  });
}

/**
 * Pure aggregate unlock statistics for a list of safe illustration items.
 *
 * @param {Array<Record<string, any>>} items
 */
export function computeIllustrationStats(items) {
  const list = Array.isArray(items) ? items : [];
  let unlockedCount = 0;
  for (const item of list) {
    if (item && item.unlocked === true) {
      unlockedCount += 1;
    }
  }
  const total = list.length;
  const lockedCount = total - unlockedCount;
  const percentUnlocked = total > 0 ? Math.round((unlockedCount / total) * 100) : 0;

  return Object.freeze({
    total,
    unlockedCount,
    lockedCount,
    percentUnlocked,
  });
}

/**
 * Pure per-book unlock progress map for gallery summaries and Context panels.
 *
 * @param {Array<Record<string, any>>} items
 */
export function computeBookUnlockSummaries(items) {
  const list = Array.isArray(items) ? items : [];
  /** @type {Map<string, { bookId: string, total: number, unlockedCount: number, lockedCount: number, percentUnlocked: number }>} */
  const buckets = new Map();

  for (const item of list) {
    if (!item?.bookId) continue;
    let b = buckets.get(item.bookId);
    if (!b) {
      b = { bookId: item.bookId, total: 0, unlockedCount: 0 };
      buckets.set(item.bookId, b);
    }
    b.total += 1;
    if (item.unlocked === true) b.unlockedCount += 1;
  }

  const out = new Map();
  for (const [bookId, b] of buckets.entries()) {
    const lockedCount = b.total - b.unlockedCount;
    const percentUnlocked = b.total > 0 ? Math.round((b.unlockedCount / b.total) * 100) : 0;
    out.set(
      bookId,
      Object.freeze({
        bookId,
        total: b.total,
        unlockedCount: b.unlockedCount,
        lockedCount,
        percentUnlocked,
      })
    );
  }
  return out;
}

/**
 * Pure gallery filter preserving deterministic book-title & reading-ordinal order.
 *
 * @param {Array<Record<string, any>>} items
 * @param {{ bookId?: string, status?: 'all' | 'unlocked' | 'locked' }} [options]
 */
export function filterGalleryItems(items, { bookId = 'all', status = 'all' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const normBook =
    typeof bookId === 'string' && bookId !== 'all' && bookId.trim() ? bookId.trim() : 'all';
  const normStatus = GALLERY_STATUS_FILTERS.includes(status) ? status : 'all';

  return list
    .filter((item) => {
      if (!item || typeof item !== 'object') return false;
      if (normBook !== 'all' && item.bookId !== normBook) return false;
      if (normStatus === 'unlocked' && item.unlocked !== true) return false;
      if (normStatus === 'locked' && item.unlocked === true) return false;
      return true;
    })
    .sort((a, b) => {
      const titleA = String(a.bookTitle || '').toLowerCase();
      const titleB = String(b.bookTitle || '').toLowerCase();
      const titleCmp = titleA.localeCompare(titleB);
      if (titleCmp !== 0) return titleCmp;
      const bookCmp = String(a.bookId || '').localeCompare(String(b.bookId || ''));
      if (bookCmp !== 0) return bookCmp;
      return (a.ordinal ?? 0) - (b.ordinal ?? 0);
    });
}

/**
 * Managed Object-URL cache exclusively for UNLOCKED illustrations in `#/gallery`,
 * Lightbox, and the Navigation Sheet `"Illustrations"` tab.
 *
 * Double defense:
 * 1. Refuses to create any Object URL when `!(record.unlockedAt > 0)` (`status: 'locked'`).
 * 2. Verifies binary raster magic bytes via `detectSafeRasterMime` (`JPEG`, `PNG`, `GIF`, `WebP`)
 *    before calling `URL.createObjectURL`.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   urlApi?: { createObjectURL: (blob: Blob) => string, revokeObjectURL: (url: string) => void },
 * }} deps
 */
export function createGalleryUrlCache({ db, urlApi = globalThis.URL }) {
  /** @type {Map<string, { url: string | null, status: 'ready' | 'locked' | 'missing' | 'corrupted', mimeType: string | null }>} */
  const entries = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inFlight = new Map();
  let revokeEpoch = 0;

  function safeRevoke(url) {
    if (!url || !urlApi || typeof urlApi.revokeObjectURL !== 'function') return;
    try {
      urlApi.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked URLs
    }
  }

  function peek(illustrationId) {
    const existing = entries.get(illustrationId);
    return existing ? Object.freeze({ ...existing }) : null;
  }

  async function getImageUrl(illustrationId) {
    if (!isValidIllustrationId(illustrationId)) {
      return Object.freeze({ url: null, status: 'missing', mimeType: null });
    }

    const existing = entries.get(illustrationId);
    if (existing && existing.status === 'ready' && existing.url) {
      return Object.freeze({ ...existing });
    }

    if (inFlight.has(illustrationId)) {
      return inFlight.get(illustrationId);
    }

    const startEpoch = revokeEpoch;
    const loadPromise = (async () => {
      try {
        const record = await db.get(STORES.ILLUSTRATIONS, illustrationId);
        if (!record) {
          return Object.freeze({ url: null, status: 'missing', mimeType: null });
        }

        // Defense 1: Strictly refuse locked artwork — zero Blob reads, zero Object URLs
        if (!(Number.isFinite(record.unlockedAt) && record.unlockedAt > 0)) {
          return Object.freeze({ url: null, status: 'locked', mimeType: null });
        }

        if (!(record.blob instanceof Blob) || record.blob.size === 0) {
          const corrupted = Object.freeze({ url: null, status: 'corrupted', mimeType: null });
          if (startEpoch === revokeEpoch) entries.set(illustrationId, corrupted);
          return corrupted;
        }

        // Defense 2: Magic-byte raster verification (JPEG / PNG / GIF / WebP only)
        const headerBuf = await record.blob.slice(0, 16).arrayBuffer();
        const safeMime = detectSafeRasterMime(new Uint8Array(headerBuf));
        if (!safeMime) {
          const corrupted = Object.freeze({ url: null, status: 'corrupted', mimeType: null });
          if (startEpoch === revokeEpoch) entries.set(illustrationId, corrupted);
          return corrupted;
        }

        if (startEpoch !== revokeEpoch) {
          return Object.freeze({ url: null, status: 'missing', mimeType: null });
        }

        const safeBlob =
          record.blob.type === safeMime
            ? record.blob
            : new Blob([record.blob], { type: safeMime });
        const objectUrl = urlApi.createObjectURL(safeBlob);
        const ready = Object.freeze({ url: objectUrl, status: 'ready', mimeType: safeMime });
        entries.set(illustrationId, ready);
        return ready;
      } catch {
        return Object.freeze({ url: null, status: 'corrupted', mimeType: null });
      } finally {
        inFlight.delete(illustrationId);
      }
    })();

    inFlight.set(illustrationId, loadPromise);
    return loadPromise;
  }

  function revokeIds(ids) {
    if (!Array.isArray(ids)) return 0;
    let count = 0;
    for (const id of ids) {
      const entry = entries.get(id);
      if (!entry) continue;
      if (entry.url) {
        safeRevoke(entry.url);
        count += 1;
      }
      entries.delete(id);
    }
    return count;
  }

  /**
   * Prune inactive entries above `maxEntries` without ever revoking URLs in `activeIds`.
   *
   * @param {Iterable<string>} activeIds
   * @param {number} [maxEntries]
   */
  function prune(activeIds = [], maxEntries = 72) {
    const keep = new Set(activeIds || []);
    if (entries.size <= maxEntries) return 0;
    let revoked = 0;
    for (const [id, entry] of entries.entries()) {
      if (entries.size <= maxEntries) break;
      if (keep.has(id)) continue;
      if (entry.url) {
        safeRevoke(entry.url);
        revoked += 1;
      }
      entries.delete(id);
    }
    return revoked;
  }

  function revokeAll() {
    revokeEpoch += 1;
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.url) {
        safeRevoke(entry.url);
        count += 1;
      }
    }
    entries.clear();
    inFlight.clear();
    return count;
  }

  return Object.freeze({
    peek,
    getImageUrl,
    revokeIds,
    prune,
    revokeAll,
    size: () => entries.size,
  });
}

/**
 * Create the IndexedDB-backed Progressive Spoiler-Safe Illustration store.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   events?: { emit: (event: string, payload?: any) => void } | null,
 * }} deps
 */
export function createIllustrationStore({ db, events = null }) {
  function emitUpdated(reason, payload = {}) {
    events?.emit('illustrations:updated', { reason, ...payload });
  }

  async function getBookIllustrations(bookId) {
    if (!isValidBookId(bookId)) {
      throw new TypeError(`Invalid bookId: ${String(bookId)}`);
    }
    const raw = await db.getAll(STORES.ILLUSTRATIONS, {
      indexName: 'by_book_ordinal',
      query: IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]),
    });
    const items = raw
      .map((rec) => toSafeIllustrationItem(rec))
      .filter(Boolean)
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    return {
      items,
      stats: computeIllustrationStats(items),
    };
  }

  /**
   * Read all illustrations across the library (spoiler-redacted for locked items)
   * joined with lightweight `STORES.BOOKS` titles inside one synchronous `'readonly'` tx.
   */
  async function getAllIllustrations() {
    const joined = await db.transaction(
      [STORES.ILLUSTRATIONS, STORES.BOOKS],
      'readonly',
      (ctx, stores) => {
        const out = { illustrations: [], books: [] };
        ctx.track(stores[STORES.ILLUSTRATIONS].getAll(), (res) => {
          out.illustrations = Array.isArray(res) ? res : [];
        });
        ctx.track(stores[STORES.BOOKS].getAll(), (res) => {
          out.books = Array.isArray(res) ? res : [];
        });
        ctx.setResult(out);
      }
    );

    const bookMap = new Map();
    const books = [];
    for (const b of joined.books) {
      if (!b?.id) continue;
      const summary = Object.freeze({
        id: b.id,
        title: b.title || 'Untitled Volume',
        author: b.author || '',
      });
      bookMap.set(b.id, summary);
      books.push(summary);
    }
    books.sort((a, b) => a.title.localeCompare(b.title));

    const items = joined.illustrations
      .map((rec) => {
        const book = bookMap.get(rec.bookId);
        return toSafeIllustrationItem(rec, {
          bookTitle: book?.title || 'Untitled Volume',
          bookAuthor: book?.author || '',
        });
      })
      .filter(Boolean);

    const sorted = filterGalleryItems(items, { bookId: 'all', status: 'all' });
    return {
      items: sorted,
      books,
      stats: computeIllustrationStats(sorted),
      perBookStats: computeBookUnlockSummaries(sorted),
    };
  }

  /**
   * Idempotently unlock a single illustration when the reader genuinely reaches it.
   * Performs zero writes if `unlockedAt > 0` is already set.
   *
   * @param {string} illustrationId
   * @param {{ source?: string }} [options]
   */
  async function unlockIllustration(
    illustrationId,
    { source = UNLOCK_SOURCES.READING } = {}
  ) {
    if (!isValidIllustrationId(illustrationId)) {
      throw new TypeError(`Invalid illustrationId: ${String(illustrationId)}`);
    }

    const now = Date.now();
    const resolvedSource =
      source === UNLOCK_SOURCES.MANUAL_SPOILER
        ? UNLOCK_SOURCES.MANUAL_SPOILER
        : UNLOCK_SOURCES.READING;

    const result = await db.transaction([STORES.ILLUSTRATIONS], 'readwrite', (ctx, stores) => {
      const store = stores[STORES.ILLUSTRATIONS];
      ctx.track(store.get(illustrationId), (existing) => {
        if (!existing) {
          ctx.setResult({
            found: false,
            unlocked: false,
            changed: false,
            bookId: null,
            item: null,
          });
          return;
        }

        if (Number.isFinite(existing.unlockedAt) && existing.unlockedAt > 0) {
          ctx.setResult({
            found: true,
            unlocked: true,
            changed: false,
            bookId: existing.bookId,
            item: toSafeIllustrationItem(existing),
          });
          return;
        }

        const nextRecord = {
          ...existing,
          unlockedAt: now,
          unlockSource: resolvedSource,
        };
        validateStoreRecord(STORES.ILLUSTRATIONS, nextRecord);
        ctx.track(store.put(nextRecord));
        ctx.setResult({
          found: true,
          unlocked: true,
          changed: true,
          bookId: existing.bookId,
          item: toSafeIllustrationItem(nextRecord),
        });
      });
    });

    if (result.changed) {
      emitUpdated('unlock-one', {
        bookId: result.bookId,
        illustrationId,
        item: result.item,
      });
    }

    return result;
  }

  /**
   * Explicitly unlock all remaining locked illustrations for a single book
   * (used only after explicit user confirmation of the spoiler warning).
   *
   * Guardrail #2: Validates `bookId` upfront, runs `validateStoreRecord` on each newly
   * unlocked record inside the synchronous `openCursor` loop, preserves all Blob bytes,
   * and preserves any existing `'reading'` unlock timestamps untouched.
   *
   * @param {string} bookId
   */
  async function unlockAllForBook(bookId) {
    if (!isValidBookId(bookId)) {
      throw new TypeError(`Invalid bookId: ${String(bookId)}`);
    }

    const now = Date.now();
    const summary = await db.transaction([STORES.ILLUSTRATIONS], 'readwrite', (ctx, stores) => {
      const store = stores[STORES.ILLUSTRATIONS];
      const idx = store.index('by_bookId');
      let totalCount = 0;
      let alreadyUnlockedCount = 0;
      let newlyUnlockedCount = 0;

      const cursorReq = idx.openCursor(IDBKeyRange.only(bookId));
      cursorReq.onsuccess = () => {
        try {
          const cursor = cursorReq.result;
          if (!cursor) {
            ctx.setResult({
              bookId,
              totalCount,
              newlyUnlockedCount,
              unlockedCount: alreadyUnlockedCount + newlyUnlockedCount,
            });
            return;
          }

          totalCount += 1;
          const current = cursor.value;
          if (Number.isFinite(current.unlockedAt) && current.unlockedAt > 0) {
            alreadyUnlockedCount += 1;
            cursor.continue();
            return;
          }

          const nextRecord = {
            ...current,
            unlockedAt: now,
            unlockSource: UNLOCK_SOURCES.MANUAL_SPOILER,
          };
          validateStoreRecord(STORES.ILLUSTRATIONS, nextRecord);
          newlyUnlockedCount += 1;
          ctx.track(cursor.update(nextRecord));
          cursor.continue();
        } catch (err) {
          ctx.abort(err);
        }
      };
      cursorReq.onerror = () => {
        ctx.abort(cursorReq.error);
      };
    });

    if (summary.newlyUnlockedCount > 0) {
      emitUpdated('unlock-all', summary);
    }
    return Object.freeze(summary);
  }

  return Object.freeze({
    getBookIllustrations,
    getAllIllustrations,
    unlockIllustration,
    unlockAllForBook,
  });
}
