/**
 * Bookmarks, Pinned Quotes & Scene Notes Repository (Phase 7 — Stage 1).
 *
 * Architectural & data-integrity guarantees:
 * - Persists strictly in `STORES.BOOKMARKS` on `ln-shelf-db` v1 (no DB schema migration).
 * - Anchors every record canonically to `(bookId, chapterId, paragraphId, charOffset)`
 *   reusing `src/core/ids.js` and `validateStoreRecord(STORES.BOOKMARKS, ...)`.
 * - Never persists a mutable `episodeId` as canonical state; callers resolve the live
 *   episode dynamically via `episodeStore.resolveAnchor(bookId, anchor)` so entries remain
 *   100% stable across virtual episode splits, merges, resets, and regenerations.
 * - Refinement #2: `upsertForParagraph()` updates/upgrades an existing entry on the active
 *   `paragraphId` in place by default, preventing accidental duplicate bookmarks on rapid
 *   or repeated quick-action clicks.
 * - Strictly synchronous `db.transaction()` callbacks (zero async/await inside active tx).
 */

import {
  createBookmarkId,
  isValidBookmarkId,
  isValidBookId,
  isValidChapterId,
  isValidParagraphId,
} from '../core/ids.js';
import { STORES, validateStoreRecord } from '../db/schema.js';

export const BOOKMARK_KINDS = Object.freeze(['bookmark', 'quote', 'note']);
export const BOOKMARK_SORTS = Object.freeze(['newest', 'oldest', 'book']);
export const MAX_QUOTE_LENGTH = 500;
export const MAX_NOTE_LENGTH = 2000;
export const MAX_CHAPTER_TITLE_LENGTH = 200;

function trimUnicode(text, maxChars) {
  const raw = String(text ?? '');
  const cps = Array.from(raw);
  if (cps.length <= maxChars) return raw;
  return cps.slice(0, maxChars).join('').trimEnd();
}

function normalizeQuoteText(raw) {
  const collapsed = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return trimUnicode(collapsed, MAX_QUOTE_LENGTH);
}

function normalizeNoteText(raw) {
  const normalized = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  return trimUnicode(normalized, MAX_NOTE_LENGTH);
}

function normalizeChapterTitle(raw) {
  const collapsed = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return trimUnicode(collapsed, MAX_CHAPTER_TITLE_LENGTH);
}

/**
 * Pure validator & normalizer for bookmark, pinned-quote, and scene-note payloads.
 * Throws a descriptive `TypeError` / `RangeError` on invalid IDs or required fields.
 *
 * @param {Record<string, any>} input
 */
export function normalizeBookmarkInput(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Bookmark input must be an object.');
  }

  const bookId = typeof input.bookId === 'string' ? input.bookId.trim() : '';
  const chapterId = typeof input.chapterId === 'string' ? input.chapterId.trim() : '';
  const paragraphId = typeof input.paragraphId === 'string' ? input.paragraphId.trim() : '';

  if (!isValidBookId(bookId)) {
    throw new TypeError(`Invalid bookId for bookmark: ${String(input.bookId)}`);
  }
  if (!isValidChapterId(chapterId)) {
    throw new TypeError(`Invalid chapterId for bookmark: ${String(input.chapterId)}`);
  }
  if (!isValidParagraphId(paragraphId)) {
    throw new TypeError(`Invalid paragraphId for bookmark: ${String(input.paragraphId)}`);
  }
  if (!chapterId.startsWith(`${bookId}:ch:`)) {
    throw new RangeError(`chapterId "${chapterId}" does not belong to book "${bookId}".`);
  }
  if (!paragraphId.startsWith(`${chapterId}:p:`)) {
    throw new RangeError(`paragraphId "${paragraphId}" does not belong to chapter "${chapterId}".`);
  }

  const rawOffset = input.charOffset ?? 0;
  const charOffset =
    Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

  const quoteText = normalizeQuoteText(input.quoteText ?? '');
  const noteText = normalizeNoteText(input.noteText ?? '');
  const chapterTitle = normalizeChapterTitle(input.chapterTitle ?? '');

  let kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
  if (!kind) {
    if (noteText.length > 0) kind = 'note';
    else if (quoteText.length > 0) kind = 'quote';
    else kind = 'bookmark';
  }
  if (!BOOKMARK_KINDS.includes(kind)) {
    throw new TypeError(`Invalid bookmark kind: ${String(input.kind)}`);
  }

  if (kind === 'quote' && quoteText.length === 0) {
    throw new RangeError('Pinned quotes require non-empty quote text.');
  }
  if (kind === 'note' && noteText.length === 0) {
    throw new RangeError('Scene notes require non-empty note text.');
  }

  return Object.freeze({
    bookId,
    chapterId,
    paragraphId,
    charOffset,
    kind,
    quoteText,
    noteText,
    chapterTitle,
  });
}

/**
 * Pure multi-token search, volume/kind filtering, and deterministic sorting
 * for bookmarks, pinned quotes, and scene notes.
 *
 * @param {Array<Record<string, any>>} items
 * @param {{
 *   query?: string,
 *   bookId?: string,
 *   kind?: string,
 *   sortBy?: string,
 *   bookTitleById?: Map<string, string> | Record<string, string> | null,
 * }} [options]
 */
export function filterAndSortBookmarks(
  items,
  {
    query = '',
    bookId = 'all',
    kind = 'all',
    sortBy = 'newest',
    bookTitleById = null,
  } = {}
) {
  const source = Array.isArray(items) ? items : [];
  const resolveBookTitle = (item) => {
    if (typeof item?.bookTitle === 'string' && item.bookTitle.trim()) {
      return item.bookTitle.trim();
    }
    if (bookTitleById instanceof Map) {
      return bookTitleById.get(item?.bookId) || '';
    }
    if (bookTitleById && typeof bookTitleById === 'object') {
      return bookTitleById[item?.bookId] || '';
    }
    return '';
  };

  const tokens = String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const normalizedKind = BOOKMARK_KINDS.includes(kind) ? kind : 'all';
  const normalizedBookId =
    typeof bookId === 'string' && bookId !== 'all' && bookId.trim() ? bookId.trim() : 'all';
  const normalizedSort = BOOKMARK_SORTS.includes(sortBy) ? sortBy : 'newest';

  const filtered = source.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (normalizedBookId !== 'all' && item.bookId !== normalizedBookId) {
      return false;
    }
    if (normalizedKind !== 'all' && item.kind !== normalizedKind) {
      return false;
    }
    if (tokens.length > 0) {
      const haystack = [
        item.quoteText || '',
        item.noteText || '',
        item.chapterTitle || '',
        resolveBookTitle(item),
      ]
        .join(' ')
        .toLowerCase();
      for (const token of tokens) {
        if (!haystack.includes(token)) return false;
      }
    }
    return true;
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (normalizedSort === 'oldest') {
      const createdDiff = (a.createdAt || 0) - (b.createdAt || 0);
      if (createdDiff !== 0) return createdDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    }

    if (normalizedSort === 'book') {
      const titleA = resolveBookTitle(a).toLowerCase();
      const titleB = resolveBookTitle(b).toLowerCase();
      const titleCmp = titleA.localeCompare(titleB);
      if (titleCmp !== 0) return titleCmp;
      const chCmp = String(a.chapterId || '').localeCompare(String(b.chapterId || ''));
      if (chCmp !== 0) return chCmp;
      const pCmp = String(a.paragraphId || '').localeCompare(String(b.paragraphId || ''));
      if (pCmp !== 0) return pCmp;
      return (a.createdAt || 0) - (b.createdAt || 0);
    }

    // Default: 'newest'
    const updatedDiff = (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    if (updatedDiff !== 0) return updatedDiff;
    const createdDiff = (b.createdAt || 0) - (a.createdAt || 0);
    if (createdDiff !== 0) return createdDiff;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });

  return sorted;
}

/**
 * Pure summary counts for the global `#/bookmarks` route & Desktop Context panel.
 *
 * @param {Array<Record<string, any>>} items
 */
export function computeBookmarkStats(items) {
  const list = Array.isArray(items) ? items : [];
  let bookmarkCount = 0;
  let quoteCount = 0;
  let noteCount = 0;
  const bookIds = new Set();

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.bookId) bookIds.add(item.bookId);
    if (item.kind === 'quote') quoteCount += 1;
    else if (item.kind === 'note') noteCount += 1;
    else bookmarkCount += 1;
  }

  return Object.freeze({
    total: list.length,
    bookmarkCount,
    quoteCount,
    noteCount,
    bookCount: bookIds.size,
  });
}

function chapterIdFromParagraphId(paragraphId) {
  const idx = String(paragraphId || '').indexOf(':p:');
  return idx > 0 ? paragraphId.slice(0, idx) : '';
}

function freezeBookmarkRecord(record) {
  return Object.freeze({ ...record });
}

/**
 * Create the IndexedDB-backed Bookmark, Pinned Quote & Scene Note store.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   events?: { emit: (event: string, payload?: any) => void } | null,
 * }} deps
 */
export function createBookmarkStore({ db, events = null }) {
  function emitChange(reason, payload = {}) {
    events?.emit('bookmarks:changed', { reason, ...payload });
  }

  async function getBookmarkById(id) {
    if (!isValidBookmarkId(id)) {
      throw new TypeError(`Invalid bookmark id: ${String(id)}`);
    }
    const rec = await db.get(STORES.BOOKMARKS, id);
    return rec ? freezeBookmarkRecord(rec) : null;
  }

  async function getBookBookmarks(bookId) {
    if (!isValidBookId(bookId)) {
      throw new TypeError(`Invalid bookId: ${String(bookId)}`);
    }
    const list = await db.getAll(STORES.BOOKMARKS, {
      indexName: 'by_bookId',
      query: IDBKeyRange.only(bookId),
    });
    return filterAndSortBookmarks(list, { sortBy: 'newest' }).map(freezeBookmarkRecord);
  }

  async function findBookmarksForParagraph(bookId, paragraphId) {
    if (!isValidBookId(bookId)) {
      throw new TypeError(`Invalid bookId: ${String(bookId)}`);
    }
    if (!isValidParagraphId(paragraphId)) {
      throw new TypeError(`Invalid paragraphId: ${String(paragraphId)}`);
    }
    const chapterId = chapterIdFromParagraphId(paragraphId);
    const chapterList = await db.getAll(STORES.BOOKMARKS, {
      indexName: 'by_book_chapter',
      query: IDBKeyRange.only([bookId, chapterId]),
    });
    return filterAndSortBookmarks(
      chapterList.filter((rec) => rec && rec.paragraphId === paragraphId),
      { sortBy: 'newest' }
    ).map(freezeBookmarkRecord);
  }

  /**
   * Read all bookmarks across the library joined with lightweight book titles/authors
   * inside one synchronous `'readonly'` transaction.
   */
  async function getAllBookmarks() {
    const joined = await db.transaction(
      [STORES.BOOKMARKS, STORES.BOOKS],
      'readonly',
      (ctx, stores) => {
        const out = { bookmarks: [], books: [] };
        ctx.track(stores[STORES.BOOKMARKS].getAll(), (res) => {
          out.bookmarks = Array.isArray(res) ? res : [];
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

    const enriched = joined.bookmarks.map((rec) => {
      const book = bookMap.get(rec.bookId);
      return freezeBookmarkRecord({
        ...rec,
        bookTitle: book?.title || 'Untitled Volume',
        bookAuthor: book?.author || '',
      });
    });

    const sorted = filterAndSortBookmarks(enriched, { sortBy: 'newest' });
    return {
      items: sorted,
      books,
      stats: computeBookmarkStats(sorted),
    };
  }

  /**
   * Explicitly create a new bookmark, pinned quote, or scene note.
   *
   * @param {Record<string, any>} input
   */
  async function createBookmark(input) {
    const clean = normalizeBookmarkInput(input);
    const now = Date.now();
    const record = {
      id: createBookmarkId(),
      bookId: clean.bookId,
      chapterId: clean.chapterId,
      paragraphId: clean.paragraphId,
      charOffset: clean.charOffset,
      kind: clean.kind,
      quoteText: clean.quoteText,
      noteText: clean.noteText,
      chapterTitle: clean.chapterTitle,
      createdAt: now,
      updatedAt: now,
    };
    validateStoreRecord(STORES.BOOKMARKS, record);

    const saved = await db.transaction([STORES.BOOKMARKS], 'readwrite', (ctx, stores) => {
      ctx.track(stores[STORES.BOOKMARKS].put(record));
      ctx.setResult(record);
    });

    const frozen = freezeBookmarkRecord(saved);
    emitChange('create', { bookId: frozen.bookId, bookmarkId: frozen.id, record: frozen });
    return frozen;
  }

  /**
   * Refinement #2 — Active-beat upsert for the Reader quick popover.
   * Scans `by_book_chapter` synchronously inside one `'readwrite'` transaction:
   * - If an entry already exists on `paragraphId` (or matching `input.id`) and
   *   `allowDuplicate !== true`, updates/upgrades it in place preserving `id` & `createdAt`.
   * - Otherwise inserts a new canonical record.
   *
   * @param {Record<string, any>} input
   * @param {{ allowDuplicate?: boolean }} [options]
   */
  async function upsertForParagraph(input, { allowDuplicate = false } = {}) {
    const clean = normalizeBookmarkInput(input);
    const explicitId =
      typeof input?.id === 'string' && isValidBookmarkId(input.id) ? input.id : null;
    const now = Date.now();

    const result = await db.transaction([STORES.BOOKMARKS], 'readwrite', (ctx, stores) => {
      const store = stores[STORES.BOOKMARKS];
      const idx = store.index('by_book_chapter');
      const lookupReq = idx.getAll(IDBKeyRange.only([clean.bookId, clean.chapterId]));

      ctx.track(lookupReq, (chapterRecords) => {
        const list = Array.isArray(chapterRecords) ? chapterRecords : [];
        let existing = null;
        if (explicitId) {
          existing = list.find((rec) => rec.id === explicitId) || null;
        } else if (!allowDuplicate) {
          const matches = list
            .filter((rec) => rec.paragraphId === clean.paragraphId)
            .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
          existing = matches[0] || null;
        }

        const nextRecord = existing
          ? {
              ...existing,
              charOffset: clean.charOffset,
              kind: clean.kind,
              quoteText: clean.quoteText || existing.quoteText || '',
              noteText: clean.noteText,
              chapterTitle: clean.chapterTitle || existing.chapterTitle || '',
              updatedAt: now,
            }
          : {
              id: createBookmarkId(),
              bookId: clean.bookId,
              chapterId: clean.chapterId,
              paragraphId: clean.paragraphId,
              charOffset: clean.charOffset,
              kind: clean.kind,
              quoteText: clean.quoteText,
              noteText: clean.noteText,
              chapterTitle: clean.chapterTitle,
              createdAt: now,
              updatedAt: now,
            };

        validateStoreRecord(STORES.BOOKMARKS, nextRecord);
        ctx.track(store.put(nextRecord));
        ctx.setResult({
          record: nextRecord,
          action: existing ? 'updated' : 'created',
        });
      });
    });

    const frozen = freezeBookmarkRecord(result.record);
    emitChange(result.action === 'updated' ? 'update' : 'create', {
      bookId: frozen.bookId,
      bookmarkId: frozen.id,
      record: frozen,
    });
    return {
      record: frozen,
      action: result.action,
    };
  }

  /**
   * Update an existing bookmark's editable fields (`kind`, `quoteText`, `noteText`,
   * `chapterTitle`) while preserving canonical `(id, bookId, chapterId, paragraphId, createdAt)`.
   *
   * @param {string} id
   * @param {Record<string, any>} patch
   */
  async function updateBookmark(id, patch = {}) {
    if (!isValidBookmarkId(id)) {
      throw new TypeError(`Invalid bookmark id: ${String(id)}`);
    }
    if (!patch || typeof patch !== 'object') {
      throw new TypeError('Bookmark update patch must be an object.');
    }

    const now = Date.now();
    const updated = await db.transaction([STORES.BOOKMARKS], 'readwrite', (ctx, stores) => {
      const store = stores[STORES.BOOKMARKS];
      ctx.track(store.get(id), (existing) => {
        if (!existing) {
          throw new Error(`Bookmark "${id}" was not found.`);
        }
        const merged = normalizeBookmarkInput({
          bookId: existing.bookId,
          chapterId: existing.chapterId,
          paragraphId: existing.paragraphId,
          charOffset: existing.charOffset ?? 0,
          kind: patch.kind !== undefined ? patch.kind : existing.kind,
          quoteText: patch.quoteText !== undefined ? patch.quoteText : existing.quoteText,
          noteText: patch.noteText !== undefined ? patch.noteText : existing.noteText,
          chapterTitle:
            patch.chapterTitle !== undefined ? patch.chapterTitle : existing.chapterTitle,
        });

        const nextRecord = {
          ...existing,
          kind: merged.kind,
          quoteText: merged.quoteText,
          noteText: merged.noteText,
          chapterTitle: merged.chapterTitle,
          updatedAt: now,
        };
        validateStoreRecord(STORES.BOOKMARKS, nextRecord);
        ctx.track(store.put(nextRecord));
        ctx.setResult(nextRecord);
      });
    });

    const frozen = freezeBookmarkRecord(updated);
    emitChange('update', { bookId: frozen.bookId, bookmarkId: frozen.id, record: frozen });
    return frozen;
  }

  /**
   * Delete a bookmark by canonical `id`.
   *
   * @param {string} id
   */
  async function deleteBookmark(id) {
    if (!isValidBookmarkId(id)) {
      throw new TypeError(`Invalid bookmark id: ${String(id)}`);
    }

    const result = await db.transaction([STORES.BOOKMARKS], 'readwrite', (ctx, stores) => {
      const store = stores[STORES.BOOKMARKS];
      ctx.track(store.get(id), (existing) => {
        if (!existing) {
          ctx.setResult({ deleted: false, bookId: null });
          return;
        }
        ctx.track(store.delete(id));
        ctx.setResult({ deleted: true, bookId: existing.bookId });
      });
    });

    if (result.deleted) {
      emitChange('delete', { bookId: result.bookId, bookmarkId: id });
    }
    return result;
  }

  return Object.freeze({
    getBookmarkById,
    getBookBookmarks,
    findBookmarksForParagraph,
    getAllBookmarks,
    createBookmark,
    upsertForParagraph,
    updateBookmark,
    deleteBookmark,
  });
}
