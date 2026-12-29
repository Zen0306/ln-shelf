/**
 * Declarative IndexedDB schema definition for LN Shelf (`ln-shelf-db` v1).
 *
 * Ten object stores:
 * 1. books         — Lightweight book catalog metadata
 * 2. epubFiles     — Immutable original EPUB archive Blob (1:1 with books)
 * 3. covers        — Extracted cover image Blob (0..1:1 with books)
 * 4. chapters      — Sanitized chapter metadata (N:1 with books)
 * 5. paragraphs    — Dedicated sanitized paragraph store with reading-order indexes
 * 6. episodes      — Non-destructive virtual episode ranges (N:1 with books & chapters)
 * 7. illustrations — Extracted story artwork Blobs + numeric unlock timestamps
 * 8. progress      — Single canonical shared reading position per book
 * 9. bookmarks     — Exact-anchor bookmarks and personal reading notes
 * 10. settings     — Persisted application and reader preferences
 *
 * All record ID validators reuse `src/core/ids.js` directly to guarantee zero
 * conflicting ID formats across modules.
 */

import {
  isValidBookId,
  isValidChapterId,
  isValidParagraphId,
  isValidEpisodeId,
  isValidIllustrationId,
  isValidBookmarkId,
} from '../core/ids.js';
import { StorageError, STORAGE_ERROR_CODES } from './errors.js';

export const DB_NAME = 'ln-shelf-db';
export const DB_VERSION = 1;

export const STORES = Object.freeze({
  BOOKS: 'books',
  EPUB_FILES: 'epubFiles',
  COVERS: 'covers',
  CHAPTERS: 'chapters',
  PARAGRAPHS: 'paragraphs',
  EPISODES: 'episodes',
  ILLUSTRATIONS: 'illustrations',
  PROGRESS: 'progress',
  BOOKMARKS: 'bookmarks',
  SETTINGS: 'settings',
});

/**
 * Complete declarative schema for version 1.
 * Note: IndexedDB prohibits boolean keys in indexes; all indexed fields use
 * string, number, or compound arrays of strings/numbers.
 */
export const SCHEMA_V1 = Object.freeze({
  [STORES.BOOKS]: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      Object.freeze({ name: 'by_contentHash', keyPath: 'contentHash', unique: true }),
      Object.freeze({ name: 'by_addedAt', keyPath: 'addedAt', unique: false }),
      Object.freeze({ name: 'by_lastOpenedAt', keyPath: 'lastOpenedAt', unique: false }),
      Object.freeze({ name: 'by_title', keyPath: 'sortTitle', unique: false }),
    ]),
  }),

  [STORES.EPUB_FILES]: Object.freeze({
    keyPath: 'bookId',
    indexes: Object.freeze([]),
  }),

  [STORES.COVERS]: Object.freeze({
    keyPath: 'bookId',
    indexes: Object.freeze([]),
  }),

  [STORES.CHAPTERS]: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      Object.freeze({ name: 'by_bookId', keyPath: 'bookId', unique: false }),
      Object.freeze({ name: 'by_book_spine', keyPath: ['bookId', 'spineIndex'], unique: true }),
    ]),
  }),

  [STORES.PARAGRAPHS]: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      Object.freeze({ name: 'by_bookId', keyPath: 'bookId', unique: false }),
      Object.freeze({ name: 'by_chapterId', keyPath: 'chapterId', unique: false }),
      Object.freeze({ name: 'by_chapter_order', keyPath: ['chapterId', 'ordinal'], unique: true }),
      Object.freeze({
        name: 'by_book_order',
        keyPath: ['bookId', 'chapterIndex', 'ordinal'],
        unique: true,
      }),
    ]),
  }),

  [STORES.EPISODES]: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      Object.freeze({ name: 'by_bookId', keyPath: 'bookId', unique: false }),
      Object.freeze({ name: 'by_chapterId', keyPath: 'chapterId', unique: false }),
      Object.freeze({ name: 'by_book_order', keyPath: ['bookId', 'globalIndex'], unique: true }),
    ]),
  }),

  [STORES.ILLUSTRATIONS]: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      Object.freeze({ name: 'by_bookId', keyPath: 'bookId', unique: false }),
      Object.freeze({ name: 'by_chapterId', keyPath: 'chapterId', unique: false }),
      Object.freeze({ name: 'by_book_ordinal', keyPath: ['bookId', 'ordinal'], unique: true }),
    ]),
  }),

  [STORES.PROGRESS]: Object.freeze({
    keyPath: 'bookId',
    indexes: Object.freeze([
      Object.freeze({ name: 'by_updatedAt', keyPath: 'updatedAt', unique: false }),
    ]),
  }),

  [STORES.BOOKMARKS]: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      Object.freeze({ name: 'by_bookId', keyPath: 'bookId', unique: false }),
      Object.freeze({ name: 'by_book_chapter', keyPath: ['bookId', 'chapterId'], unique: false }),
      Object.freeze({ name: 'by_createdAt', keyPath: 'createdAt', unique: false }),
      Object.freeze({ name: 'by_updatedAt', keyPath: 'updatedAt', unique: false }),
    ]),
  }),

  [STORES.SETTINGS]: Object.freeze({
    keyPath: 'key',
    indexes: Object.freeze([]),
  }),
});

export const ALL_STORE_NAMES = Object.freeze(Object.values(STORES));

export const BOOK_SCOPED_STORES = Object.freeze([
  STORES.BOOKS,
  STORES.EPUB_FILES,
  STORES.COVERS,
  STORES.CHAPTERS,
  STORES.PARAGRAPHS,
  STORES.EPISODES,
  STORES.ILLUSTRATIONS,
  STORES.PROGRESS,
  STORES.BOOKMARKS,
]);

function assertNonNegativeInteger(value, fieldName, storeName) {
  if (!Number.isInteger(value) || value < 0) {
    throw new StorageError(
      STORAGE_ERROR_CODES.INVALID_RECORD,
      `Store "${storeName}" requires non-negative integer "${fieldName}".`,
      { recoverable: true }
    );
  }
}

function assertValid(condition, message) {
  if (!condition) {
    throw new StorageError(STORAGE_ERROR_CODES.INVALID_RECORD, message, {
      recoverable: true,
    });
  }
}

/**
 * Validate key integrity and canonical ID format before writing a record.
 * Reuses `src/core/ids.js` validators so every store stays consistent.
 *
 * @param {string} storeName
 * @param {Record<string, any>} record
 */
export function validateStoreRecord(storeName, record) {
  assertValid(
    record !== null && typeof record === 'object',
    `Store "${storeName}" expects an object record.`
  );

  switch (storeName) {
    case STORES.BOOKS:
      assertValid(isValidBookId(record.id), `Invalid books.id: ${record.id}`);
      assertValid(
        typeof record.contentHash === 'string' && record.contentHash.length >= 16,
        'books.contentHash must be a non-empty hash string.'
      );
      break;

    case STORES.EPUB_FILES:
    case STORES.COVERS:
    case STORES.PROGRESS:
      assertValid(
        isValidBookId(record.bookId),
        `Invalid ${storeName}.bookId: ${record.bookId}`
      );
      break;

    case STORES.CHAPTERS:
      assertValid(isValidChapterId(record.id), `Invalid chapters.id: ${record.id}`);
      assertValid(isValidBookId(record.bookId), `Invalid chapters.bookId: ${record.bookId}`);
      assertNonNegativeInteger(record.spineIndex, 'spineIndex', storeName);
      break;

    case STORES.PARAGRAPHS:
      assertValid(isValidParagraphId(record.id), `Invalid paragraphs.id: ${record.id}`);
      assertValid(isValidBookId(record.bookId), `Invalid paragraphs.bookId: ${record.bookId}`);
      assertValid(
        isValidChapterId(record.chapterId),
        `Invalid paragraphs.chapterId: ${record.chapterId}`
      );
      assertNonNegativeInteger(record.chapterIndex, 'chapterIndex', storeName);
      assertNonNegativeInteger(record.ordinal, 'ordinal', storeName);
      break;

    case STORES.EPISODES:
      assertValid(isValidEpisodeId(record.id), `Invalid episodes.id: ${record.id}`);
      assertValid(isValidBookId(record.bookId), `Invalid episodes.bookId: ${record.bookId}`);
      assertValid(
        isValidChapterId(record.chapterId),
        `Invalid episodes.chapterId: ${record.chapterId}`
      );
      assertNonNegativeInteger(record.globalIndex, 'globalIndex', storeName);
      break;

    case STORES.ILLUSTRATIONS:
      assertValid(
        isValidIllustrationId(record.id),
        `Invalid illustrations.id: ${record.id}`
      );
      assertValid(
        isValidBookId(record.bookId),
        `Invalid illustrations.bookId: ${record.bookId}`
      );
      assertNonNegativeInteger(record.ordinal, 'ordinal', storeName);
      break;

    case STORES.BOOKMARKS:
      assertValid(isValidBookmarkId(record.id), `Invalid bookmarks.id: ${record.id}`);
      assertValid(isValidBookId(record.bookId), `Invalid bookmarks.bookId: ${record.bookId}`);
      assertValid(
        isValidChapterId(record.chapterId),
        `Invalid bookmarks.chapterId: ${record.chapterId}`
      );
      assertValid(
        isValidParagraphId(record.paragraphId),
        `Invalid bookmarks.paragraphId: ${record.paragraphId}`
      );
      break;

    case STORES.SETTINGS:
      assertValid(
        typeof record.key === 'string' && record.key.trim().length > 0,
        'settings.key must be a non-empty string.'
      );
      break;

    default:
      throw new StorageError(
        STORAGE_ERROR_CODES.UNKNOWN_STORE,
        `Unknown IndexedDB store: ${storeName}`,
        { recoverable: false }
      );
  }
}
