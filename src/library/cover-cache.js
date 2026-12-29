/**
 * Responsible cover Object-URL cache for LN Shelf.
 *
 * Guarantees:
 * - Caches at most one live Object URL per `(bookId, revision)` so search, filter,
 *   sort, and Grid/List toggles do not repeatedly read IndexedDB or re-decode images.
 * - Validates stored cover Blobs via binary magic bytes (`detectSafeRasterMime`)
 *   before creating object URLs, degrading corrupted or non-raster Blobs cleanly.
 * - Revokes superseded or removed object URLs immediately via `URL.revokeObjectURL`.
 */

import { STORES } from '../db/schema.js';
import { detectSafeRasterMime } from '../epub/asset-extractor.js';

/**
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   urlApi?: { createObjectURL: (blob: Blob) => string, revokeObjectURL: (url: string) => void },
 * }} deps
 */
export function createCoverCache({ db, urlApi = globalThis.URL }) {
  /** @type {Map<string, { url: string | null, revision: string, status: 'ready' | 'missing' | 'corrupted' }>} */
  const entries = new Map();
  /** @type {Map<string, Promise<{ url: string | null, status: 'ready' | 'missing' | 'corrupted' }>>} */
  const inFlight = new Map();

  function safeRevoke(url) {
    if (!url || !urlApi || typeof urlApi.revokeObjectURL !== 'function') return;
    try {
      urlApi.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors on already-released URLs
    }
  }

  /**
   * Read and cache a safe raster cover Object URL for `bookId`.
   *
   * @param {string} bookId
   * @param {string | number} [revision] Revision token (e.g. `book.coverUpdatedAt || book.updatedAt || 0`)
   * @returns {Promise<{ url: string | null, status: 'ready' | 'missing' | 'corrupted' }>}
   */
  async function getCover(bookId, revision = '0') {
    const revKey = String(revision ?? '0');
    const existing = entries.get(bookId);

    if (existing && existing.revision === revKey) {
      return Object.freeze({ url: existing.url, status: existing.status });
    }

    // Revoke stale URL if cover revision changed
    if (existing && existing.url) {
      safeRevoke(existing.url);
      entries.delete(bookId);
    }

    const inflightKey = `${bookId}::${revKey}`;
    if (inFlight.has(inflightKey)) {
      return inFlight.get(inflightKey);
    }

    const loadPromise = (async () => {
      try {
        const record = await db.get(STORES.COVERS, bookId);
        if (!record || !(record.blob instanceof Blob) || record.blob.size === 0) {
          const miss = Object.freeze({ url: null, status: 'missing' });
          entries.set(bookId, { url: null, revision: revKey, status: 'missing' });
          return miss;
        }

        // Fast 16-byte header magic-byte check without copying the entire image
        const headerBuf = await record.blob.slice(0, 16).arrayBuffer();
        const safeMime = detectSafeRasterMime(new Uint8Array(headerBuf));
        if (!safeMime) {
          const corrupt = Object.freeze({ url: null, status: 'corrupted' });
          entries.set(bookId, { url: null, revision: revKey, status: 'corrupted' });
          return corrupt;
        }

        const typedBlob =
          record.blob.type === safeMime
            ? record.blob
            : new Blob([record.blob], { type: safeMime });
        const objectUrl = urlApi.createObjectURL(typedBlob);

        // Guard against race if book was invalidated while loading
        if (inFlight.get(inflightKey) !== loadPromise) {
          safeRevoke(objectUrl);
          return Object.freeze({ url: null, status: 'missing' });
        }

        entries.set(bookId, { url: objectUrl, revision: revKey, status: 'ready' });
        return Object.freeze({ url: objectUrl, status: 'ready' });
      } catch {
        entries.set(bookId, { url: null, revision: revKey, status: 'corrupted' });
        return Object.freeze({ url: null, status: 'corrupted' });
      } finally {
        if (inFlight.get(inflightKey) === loadPromise) {
          inFlight.delete(inflightKey);
        }
      }
    })();

    inFlight.set(inflightKey, loadPromise);
    return loadPromise;
  }

  /**
   * Synchronous cache lookup for instant rendering without microtask flicker.
   */
  function peek(bookId, revision = '0') {
    const existing = entries.get(bookId);
    if (!existing || existing.revision !== String(revision ?? '0')) {
      return null;
    }
    return Object.freeze({ url: existing.url, status: existing.status });
  }

  /**
   * Mark a cover as corrupted (e.g., if `<img>` triggers `onerror` on a truncated image)
   * and immediately revoke its broken Object URL.
   */
  function markCorrupted(bookId) {
    const existing = entries.get(bookId);
    if (!existing) return;
    if (existing.url) {
      safeRevoke(existing.url);
    }
    entries.set(bookId, { url: null, revision: existing.revision, status: 'corrupted' });
  }

  /**
   * Revoke and drop the cached cover entry for `bookId` (called on cover change or book delete).
   */
  function invalidate(bookId) {
    const existing = entries.get(bookId);
    if (existing?.url) {
      safeRevoke(existing.url);
    }
    entries.delete(bookId);
    for (const key of Array.from(inFlight.keys())) {
      if (key.startsWith(`${bookId}::`)) {
        inFlight.delete(key);
      }
    }
  }

  /**
   * Revoke and remove cached entries whose `bookId` is no longer in `activeBookIds`.
   * @param {Set<string> | Iterable<string>} activeBookIds
   */
  function prune(activeBookIds) {
    const keep = activeBookIds instanceof Set ? activeBookIds : new Set(activeBookIds);
    for (const [bookId, entry] of Array.from(entries.entries())) {
      if (!keep.has(bookId)) {
        if (entry.url) safeRevoke(entry.url);
        entries.delete(bookId);
      }
    }
  }

  function revokeAll() {
    for (const entry of entries.values()) {
      if (entry.url) safeRevoke(entry.url);
    }
    entries.clear();
    inFlight.clear();
  }

  function getStats() {
    let activeUrlCount = 0;
    let corruptedCount = 0;
    for (const entry of entries.values()) {
      if (entry.url) activeUrlCount += 1;
      if (entry.status === 'corrupted') corruptedCount += 1;
    }
    return Object.freeze({
      cachedCount: entries.size,
      activeUrlCount,
      corruptedCount,
    });
  }

  return Object.freeze({
    getCover,
    peek,
    markCorrupted,
    invalidate,
    prune,
    revokeAll,
    getStats,
  });
}
