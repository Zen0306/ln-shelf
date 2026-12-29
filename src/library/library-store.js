/**
 * IndexedDB Library repository and domain mutations for LN Shelf (Phase 4).
 *
 * Contracts strictly upheld:
 * - Zero database schema changes (`ln-shelf-db` v1, 10 stores unchanged).
 * - Never writes to `STORES.PROGRESS` (reading progress is strictly read-only here).
 * - Never modifies immutable original EPUB archives in `STORES.EPUB_FILES`.
 * - Preserves original extracted EPUB covers across repeated custom cover replacements
 *   so removing a custom cover restores the original EPUB cover (or fallback when absent).
 * - All IndexedDB transactions schedule requests strictly synchronously and resolve
 *   only on `tx.oncomplete`.
 */

import { STORES, validateStoreRecord } from '../db/schema.js';
import { StorageError, STORAGE_ERROR_CODES } from '../db/errors.js';
import { isValidBookId } from '../core/ids.js';
import { normalizeSortTitle } from '../epub/path-utils.js';
import { detectSafeRasterMime, resolveCoverImageCandidate } from '../epub/asset-extractor.js';
import { openEpubArchive } from '../epub/zip-reader.js';
import { parseContainerXml, parseOpfDocument } from '../epub/opf-parser.js';
import { deriveReadingState, VALID_MANUAL_STATUSES } from './query.js';

export const MAX_COVER_FILE_BYTES = 25 * 1024 * 1024; // 25 MB raster cover ceiling

function cleanMetadataString(value, maxLength = 2000) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function parseAuthorsList(authorString) {
  const cleaned = cleanMetadataString(authorString, 400);
  if (!cleaned) return [];
  return cleaned
    .split(/\s*,\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Validate a candidate user-uploaded cover file using binary magic bytes
 * (JPEG, PNG, WebP, GIF only). Rejects SVG, HTML, executables, and empty/oversized files.
 *
 * @param {File | Blob} file
 * @returns {Promise<{ bytes: Uint8Array, blob: Blob, mimeType: string, byteSize: number }>}
 */
export async function validateCoverFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new StorageError(
      STORAGE_ERROR_CODES.INVALID_RECORD,
      'Expected a File or Blob for cover image.',
      { userMessage: 'Please select a valid image file (JPEG, PNG, WebP, or GIF).' }
    );
  }

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  if (bytes.byteLength === 0) {
    throw new StorageError(
      STORAGE_ERROR_CODES.INVALID_RECORD,
      'Cover image file is empty.',
      { userMessage: 'The selected cover image is empty.' }
    );
  }

  if (bytes.byteLength > MAX_COVER_FILE_BYTES) {
    throw new StorageError(
      STORAGE_ERROR_CODES.INVALID_RECORD,
      `Cover image (${bytes.byteLength} bytes) exceeds 25 MB limit.`,
      { userMessage: 'Cover images must be 25 MB or smaller.' }
    );
  }

  const mimeType = detectSafeRasterMime(bytes);
  if (!mimeType) {
    throw new StorageError(
      STORAGE_ERROR_CODES.INVALID_RECORD,
      'Cover file failed binary raster signature validation (SVG/non-raster rejected).',
      {
        userMessage:
          'Unsupported cover file. Only valid JPEG, PNG, WebP, or GIF images are allowed (SVG and script files are rejected).',
      }
    );
  }

  const blob = new Blob([bytes], { type: mimeType });
  return Object.freeze({
    bytes,
    blob,
    mimeType,
    byteSize: bytes.byteLength,
  });
}

/**
 * Read-only fallback helper that re-extracts the original cover image from the
 * immutable EPUB binary in `STORES.EPUB_FILES` if a legacy custom cover record
 * lacks an inline `originalCover` snapshot. Never modifies `STORES.EPUB_FILES`.
 */
async function tryReextractCoverFromEpub(db, bookId, JSZip) {
  try {
    const epubRecord = await db.get(STORES.EPUB_FILES, bookId);
    if (!epubRecord || !(epubRecord.blob instanceof Blob)) return null;

    const buffer = await epubRecord.blob.arrayBuffer();
    const archive = await openEpubArchive(buffer, { JSZip });
    const containerXml = await archive.readText('META-INF/container.xml', { maxBytes: 1024 * 1024 });
    if (!containerXml) return null;

    const opfPath = parseContainerXml(containerXml);
    const opfXml = await archive.readText(opfPath, { maxBytes: 5 * 1024 * 1024 });
    if (!opfXml) return null;

    const opf = parseOpfDocument(opfXml, opfPath, epubRecord.fileName || '');
    const { coverPath } = resolveCoverImageCandidate(opf, []);
    if (!coverPath) return null;

    const bytes = await archive.readBytes(coverPath);
    if (!bytes) return null;
    const mimeType = detectSafeRasterMime(bytes);
    if (!mimeType) return null;

    return {
      blob: new Blob([bytes], { type: mimeType }),
      mimeType,
      href: coverPath,
      byteSize: bytes.byteLength,
    };
  } catch {
    return null;
  }
}

/**
 * Create the Library IndexedDB store service.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   quota?: ReturnType<import('../db/quota.js').createStorageQuotaManager> | null,
 *   coverCache?: ReturnType<import('./cover-cache.js').createCoverCache> | null,
 *   events?: { emit: (name: string, payload?: any) => void } | null,
 *   JSZip?: any,
 * }} deps
 */
export function createLibraryStore({
  db,
  quota = null,
  coverCache = null,
  events = null,
  JSZip,
}) {
  let loadSeq = 0;
  let latestSnapshot = Object.freeze({
    items: Object.freeze([]),
    loadedAt: 0,
    seq: 0,
  });

  function enrichBook(book, progress) {
    return Object.freeze({
      ...book,
      hasCustomCover: Boolean(book.hasCustomCover),
      coverRevision: String(book.coverUpdatedAt || book.updatedAt || book.addedAt || 0),
      reading: deriveReadingState(book, progress || null),
    });
  }

  /**
   * Load all books joined with their read-only `progress` records in a single
   * readonly IndexedDB transaction. Guarded by a monotonic sequence number so
   * stale async responses cannot overwrite newer snapshots.
   */
  async function loadLibrary() {
    const seq = ++loadSeq;

    const { books, progressList } = await db.transaction(
      [STORES.BOOKS, STORES.PROGRESS],
      'readonly',
      (ctx) => {
        let booksResult = [];
        let progressResult = [];
        ctx.track(ctx.store(STORES.BOOKS).getAll(), (rows) => {
          booksResult = rows || [];
        });
        ctx.track(ctx.store(STORES.PROGRESS).getAll(), (rows) => {
          progressResult = rows || [];
        });
        ctx.setResult({
          get books() {
            return booksResult;
          },
          get progressList() {
            return progressResult;
          },
        });
      }
    );

    const progressByBookId = new Map();
    for (const p of progressList) {
      if (p && typeof p.bookId === 'string') {
        progressByBookId.set(p.bookId, p);
      }
    }

    const items = books.map((book) => enrichBook(book, progressByBookId.get(book.id) || null));
    const isLatest = seq === loadSeq;
    const loadedAt = Date.now();

    if (isLatest) {
      latestSnapshot = Object.freeze({
        items: Object.freeze(items),
        loadedAt,
        seq,
      });
      coverCache?.prune(new Set(items.map((b) => b.id)));
    }

    return Object.freeze({
      items: Object.freeze(items),
      isLatest,
      seq,
      loadedAt,
    });
  }

  /**
   * Read a single book's full detail record (book + read-only progress + cover flags)
   * inside one synchronous readonly transaction.
   *
   * @param {string} bookId
   */
  async function getBookDetail(bookId) {
    if (!isValidBookId(bookId)) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        `Invalid bookId: ${bookId}`,
        { userMessage: 'Invalid book identifier.' }
      );
    }

    const result = await db.transaction(
      [STORES.BOOKS, STORES.PROGRESS, STORES.COVERS],
      'readonly',
      (ctx) => {
        let book = null;
        let progress = null;
        let cover = null;

        ctx.track(ctx.store(STORES.BOOKS).get(bookId), (r) => {
          book = r || null;
        });
        ctx.track(ctx.store(STORES.PROGRESS).get(bookId), (r) => {
          progress = r || null;
        });
        ctx.track(ctx.store(STORES.COVERS).get(bookId), (r) => {
          cover = r || null;
        });

        ctx.setResult({
          get book() {
            return book;
          },
          get progress() {
            return progress;
          },
          get cover() {
            return cover;
          },
        });
      }
    );

    if (!result.book) return null;

    const enriched = enrichBook(result.book, result.progress);
    const hasCustomCover = Boolean(result.cover?.isCustom || result.book.hasCustomCover);
    const hasOriginalEpubCover = Boolean(
      (result.cover && !result.cover.isCustom && result.cover.blob instanceof Blob) ||
        result.cover?.originalCover?.blob instanceof Blob
    );

    return Object.freeze({
      ...enriched,
      coverInfo: Object.freeze({
        hasCover: Boolean(result.book.hasCover && result.cover?.blob instanceof Blob),
        isCustom: hasCustomCover,
        hasOriginalEpubCover,
        mimeType: result.cover?.mimeType || result.book.coverMimeType || null,
        byteSize: result.cover?.byteSize || result.cover?.blob?.size || 0,
      }),
    });
  }

  /**
   * Edit a book's metadata fields and/or optional display-only `manualStatus` override.
   * Preserves all unrelated book metadata, never touches `epubFiles`, and never touches `progress`.
   *
   * @param {string} bookId
   * @param {{
   *   title?: string,
   *   author?: string,
   *   series?: string,
   *   volume?: string,
   *   publisher?: string,
   *   language?: string,
   *   description?: string,
   *   manualStatus?: null | 'not-started' | 'reading' | 'completed',
   * }} patch
   */
  async function updateBookMetadata(bookId, patch = {}) {
    if (!isValidBookId(bookId)) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        `Invalid bookId: ${bookId}`,
        { userMessage: 'Invalid book identifier.' }
      );
    }

    const existing = await db.get(STORES.BOOKS, bookId);
    if (!existing) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        `Book "${bookId}" does not exist.`,
        { userMessage: 'This book could not be found in your library.' }
      );
    }

    const nextTitle =
      'title' in patch ? cleanMetadataString(patch.title, 400) : existing.title;
    if (!nextTitle) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        'Book title is required and cannot be empty.',
        { userMessage: 'Title is required.' }
      );
    }

    let nextManualStatus = existing.manualStatus ?? null;
    if ('manualStatus' in patch) {
      if (patch.manualStatus === null || patch.manualStatus === '' || patch.manualStatus === 'auto') {
        nextManualStatus = null;
      } else if (
        typeof patch.manualStatus === 'string' &&
        VALID_MANUAL_STATUSES.includes(patch.manualStatus)
      ) {
        nextManualStatus = patch.manualStatus;
      } else {
        throw new StorageError(
          STORAGE_ERROR_CODES.INVALID_RECORD,
          `Invalid manualStatus: ${String(patch.manualStatus)}`,
          { userMessage: 'Invalid reading status selection.' }
        );
      }
    }

    const nextAuthor =
      'author' in patch ? cleanMetadataString(patch.author, 400) : existing.author || '';
    const nextAuthors =
      'author' in patch ? parseAuthorsList(nextAuthor) : existing.authors || [];

    const updated = {
      ...existing,
      title: nextTitle,
      sortTitle: normalizeSortTitle(nextTitle),
      author: nextAuthor,
      authors: nextAuthors,
      series: 'series' in patch ? cleanMetadataString(patch.series, 300) : existing.series || '',
      volume: 'volume' in patch ? cleanMetadataString(patch.volume, 80) : existing.volume || '',
      publisher:
        'publisher' in patch ? cleanMetadataString(patch.publisher, 300) : existing.publisher || '',
      language:
        'language' in patch ? cleanMetadataString(patch.language, 64) : existing.language || '',
      description:
        'description' in patch
          ? cleanMetadataString(patch.description, 8000)
          : existing.description || '',
      manualStatus: nextManualStatus,
      updatedAt: Date.now(),
    };

    validateStoreRecord(STORES.BOOKS, updated);
    await db.put(STORES.BOOKS, updated);

    events?.emit('library:changed', {
      reason: 'metadata-updated',
      bookId,
      book: updated,
    });

    return updated;
  }

  /**
   * Replace a book's cover with a binary-validated raster image (`JPEG/PNG/WebP/GIF`).
   * Preserves the extracted EPUB cover across repeated custom replacements and never
   * touches `STORES.EPUB_FILES`.
   *
   * @param {string} bookId
   * @param {File | Blob} file
   */
  async function replaceBookCover(bookId, file) {
    if (!isValidBookId(bookId)) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        `Invalid bookId: ${bookId}`,
        { userMessage: 'Invalid book identifier.' }
      );
    }

    // Perform ALL async validation, file reading, quota checks, and pre-reads BEFORE transaction
    const validated = await validateCoverFile(file);

    if (quota && typeof quota.canStoreBytes === 'function') {
      const budget = await quota.canStoreBytes(validated.byteSize + 4096);
      if (!budget.allowed) {
        throw new StorageError(
          STORAGE_ERROR_CODES.QUOTA_EXCEEDED,
          `Insufficient quota for custom cover: ${budget.reason}`,
          { userMessage: `Not enough storage space to save this cover. ${budget.reason}` }
        );
      }
    }

    const [existingBook, existingCover] = await Promise.all([
      db.get(STORES.BOOKS, bookId),
      db.get(STORES.COVERS, bookId),
    ]);

    if (!existingBook) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        `Book "${bookId}" does not exist.`,
        { userMessage: 'This book could not be found in your library.' }
      );
    }

    // Preserve original extracted EPUB cover across single OR repeated custom replacements
    let preservedOriginal = null;
    if (existingCover) {
      if (existingCover.isCustom) {
        preservedOriginal = existingCover.originalCover || null;
      } else if (existingCover.blob instanceof Blob) {
        preservedOriginal = {
          blob: existingCover.blob,
          mimeType: existingCover.mimeType || 'image/jpeg',
          href: existingCover.href ?? null,
          byteSize: existingCover.byteSize ?? existingCover.blob.size,
        };
      }
    }

    const now = Date.now();
    const nextCover = {
      bookId,
      blob: validated.blob,
      mimeType: validated.mimeType,
      href: null,
      byteSize: validated.byteSize,
      isCustom: true,
      originalCover: preservedOriginal,
      updatedAt: now,
    };

    const nextBook = {
      ...existingBook,
      hasCover: true,
      hasCustomCover: true,
      coverMimeType: validated.mimeType,
      coverUpdatedAt: now,
      updatedAt: now,
    };

    validateStoreRecord(STORES.BOOKS, nextBook);
    validateStoreRecord(STORES.COVERS, nextCover);

    // Single synchronous atomic transaction across books + covers
    await db.transaction([STORES.BOOKS, STORES.COVERS], 'readwrite', (ctx) => {
      ctx.track(ctx.store(STORES.COVERS).put(nextCover));
      ctx.track(ctx.store(STORES.BOOKS).put(nextBook));
      ctx.setResult(true);
    });

    coverCache?.invalidate(bookId);
    await quota?.refresh();

    events?.emit('library:changed', {
      reason: 'cover-replaced',
      bookId,
      book: nextBook,
    });

    return Object.freeze({
      book: nextBook,
      hasOriginalEpubCover: Boolean(preservedOriginal),
    });
  }

  /**
   * Remove a custom cover and restore the extracted EPUB cover when available;
   * otherwise remove `covers[bookId]` so the generated fallback cover displays.
   * Never modifies `STORES.EPUB_FILES`.
   *
   * @param {string} bookId
   */
  async function restoreBookCover(bookId) {
    if (!isValidBookId(bookId)) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        `Invalid bookId: ${bookId}`,
        { userMessage: 'Invalid book identifier.' }
      );
    }

    const [existingBook, existingCover] = await Promise.all([
      db.get(STORES.BOOKS, bookId),
      db.get(STORES.COVERS, bookId),
    ]);

    if (!existingBook) {
      throw new StorageError(
        STORAGE_ERROR_CODES.INVALID_RECORD,
        `Book "${bookId}" does not exist.`,
        { userMessage: 'This book could not be found in your library.' }
      );
    }

    // Safe no-op if the book does not currently have a custom cover
    if (!existingCover?.isCustom && !existingBook.hasCustomCover) {
      return Object.freeze({
        book: existingBook,
        restoredOriginal: Boolean(existingCover?.blob instanceof Blob),
      });
    }

    let originalCover =
      existingCover?.originalCover?.blob instanceof Blob
        ? existingCover.originalCover
        : null;

    // Secondary read-only fallback if originalCover snapshot was not present on a custom record
    if (!originalCover && existingCover?.isCustom) {
      originalCover = await tryReextractCoverFromEpub(db, bookId, JSZip);
    }

    const now = Date.now();
    let restoredCoverRecord = null;
    let nextBook;

    if (originalCover) {
      restoredCoverRecord = {
        bookId,
        blob: originalCover.blob,
        mimeType: originalCover.mimeType,
        href: originalCover.href ?? null,
        byteSize: originalCover.byteSize ?? originalCover.blob.size,
        isCustom: false,
        updatedAt: now,
      };
      nextBook = {
        ...existingBook,
        hasCover: true,
        hasCustomCover: false,
        coverMimeType: originalCover.mimeType,
        coverUpdatedAt: now,
        updatedAt: now,
      };
      validateStoreRecord(STORES.COVERS, restoredCoverRecord);
    } else {
      nextBook = {
        ...existingBook,
        hasCover: false,
        hasCustomCover: false,
        coverMimeType: null,
        coverUpdatedAt: now,
        updatedAt: now,
      };
    }

    validateStoreRecord(STORES.BOOKS, nextBook);

    await db.transaction([STORES.BOOKS, STORES.COVERS], 'readwrite', (ctx) => {
      if (restoredCoverRecord) {
        ctx.track(ctx.store(STORES.COVERS).put(restoredCoverRecord));
      } else {
        ctx.track(ctx.store(STORES.COVERS).delete(bookId));
      }
      ctx.track(ctx.store(STORES.BOOKS).put(nextBook));
      ctx.setResult(true);
    });

    coverCache?.invalidate(bookId);
    await quota?.refresh();

    events?.emit('library:changed', {
      reason: 'cover-restored',
      bookId,
      restoredOriginal: Boolean(restoredCoverRecord),
      book: nextBook,
    });

    return Object.freeze({
      book: nextBook,
      restoredOriginal: Boolean(restoredCoverRecord),
    });
  }

  /**
   * Delete a book and every dependent record across all 10 IndexedDB stores
   * via the verified `db.deleteBookCascade(bookId)`.
   *
   * @param {string} bookId
   */
  async function deleteBook(bookId) {
    const result = await db.deleteBookCascade(bookId);
    coverCache?.invalidate(bookId);
    await quota?.refresh();

    events?.emit('library:changed', {
      reason: 'book-deleted',
      bookId,
      deleted: result.deleted,
    });

    return result;
  }

  return Object.freeze({
    loadLibrary,
    getBookDetail,
    updateBookMetadata,
    validateCoverFile,
    replaceBookCover,
    restoreBookCover,
    deleteBook,
    getLatestSnapshot: () => latestSnapshot,
  });
}
