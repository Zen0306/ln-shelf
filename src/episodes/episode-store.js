/**
 * Atomic IndexedDB Virtual Episode Repository & Manual Boundary Orchestrator (Phase 5).
 *
 * Non-destructive & synchronous-transaction guarantees:
 * - Only `STORES.EPISODES` and `STORES.BOOKS` are ever opened in `'readwrite'` mode.
 * - Never writes to `STORES.EPUB_FILES`, `STORES.COVERS`, `STORES.CHAPTERS`,
 *   `STORES.PARAGRAPHS`, `STORES.ILLUSTRATIONS`, `STORES.PROGRESS`, `STORES.BOOKMARKS`,
 *   or `STORES.SETTINGS`.
 * - Preserves `liveBook.updatedAt` and all user-edited metadata inside `STORES.BOOKS`
 *   by reading the live book record inside the same readwrite transaction and updating
 *   only the 4 additive episode metadata fields (`episodeCount`, `episodesGeneratedAt`,
 *   `episodeSettingsSnapshot`, `hasManualEpisodeEdits`).
 * - Strictly synchronous `db.transaction()` callbacks driven by IDB `onsuccess` /
 *   `openKeyCursor` callbacks (`deleteByIndexCursor` → `put`), never triggering
 *   `DB_TRANSACTION_ASYNC_MISUSE` or `by_book_order` unique-index `ConstraintError`.
 * - Per-book serialization lock (`withBookLock`) prevents concurrent races and recovers
 *   cleanly after any rejected call without poisoning subsequent operations.
 */

import {
  isValidBookId,
  isValidChapterId,
  isValidEpisodeId,
  isValidParagraphId,
} from '../core/ids.js';
import { STORES, validateStoreRecord } from '../db/schema.js';
import {
  SETTING_KEYS,
  DEFAULT_EPISODE_TARGET_WORDS,
} from '../db/settings-store.js';
import {
  normalizeTargetWords,
  buildEpisodesFromBoundaries,
  segmentChapterIntoEpisodes,
  segmentBookIntoEpisodes,
  validateEpisodePartition,
  resolveAnchorToEpisode,
} from './segmenter.js';
import { buildEpisodeColdOpen } from './cold-open.js';
import { EpisodeError, EPISODE_ERROR_CODES } from './errors.js';

export const EPISODE_ALGORITHM_VERSION = 1;

function assertBookId(bookId) {
  if (!isValidBookId(bookId)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_BOOK_ID,
      `Invalid bookId: ${String(bookId)}`,
      { userMessage: 'Invalid book identifier.' }
    );
  }
}

function assertChapterId(chapterId) {
  if (!isValidChapterId(chapterId)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_CHAPTER_ID,
      `Invalid chapterId: ${String(chapterId)}`,
      { userMessage: 'Invalid chapter identifier.' }
    );
  }
}

function assertEpisodeId(episodeId) {
  if (!isValidEpisodeId(episodeId)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_EPISODE_ID,
      `Invalid episodeId: ${String(episodeId)}`,
      { userMessage: 'Invalid episode identifier.' }
    );
  }
}

function assertParagraphId(paragraphId) {
  if (!isValidParagraphId(paragraphId)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_PARAGRAPH_ID,
      `Invalid paragraphId: ${String(paragraphId)}`,
      { userMessage: 'Invalid paragraph identifier.' }
    );
  }
}

function sortChaptersBySpine(chapters) {
  return [...(Array.isArray(chapters) ? chapters : [])].sort(
    (a, b) => (a?.spineIndex ?? 0) - (b?.spineIndex ?? 0)
  );
}

function sortParagraphsByOrdinal(paragraphs) {
  return [...(Array.isArray(paragraphs) ? paragraphs : [])].sort(
    (a, b) => (a?.ordinal ?? 0) - (b?.ordinal ?? 0)
  );
}

function sortEpisodesByGlobal(episodes) {
  return [...(Array.isArray(episodes) ? episodes : [])].sort(
    (a, b) => (a?.globalIndex ?? 0) - (b?.globalIndex ?? 0)
  );
}

function sortEpisodesByLocal(episodes) {
  return [...(Array.isArray(episodes) ? episodes : [])].sort(
    (a, b) => (a?.localIndex ?? 0) - (b?.localIndex ?? 0)
  );
}

function makeBookOrderRange(bookId) {
  return IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
}

function groupParagraphsByChapter(paragraphs) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const map = new Map();
  for (const para of paragraphs || []) {
    if (!para?.chapterId) continue;
    let list = map.get(para.chapterId);
    if (!list) {
      list = [];
      map.set(para.chapterId, list);
    }
    list.push(para);
  }
  for (const [cid, list] of map.entries()) {
    map.set(cid, sortParagraphsByOrdinal(list));
  }
  return map;
}

function groupEpisodesByChapter(episodes) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const map = new Map();
  for (const ep of episodes || []) {
    if (!ep?.chapterId) continue;
    let list = map.get(ep.chapterId);
    if (!list) {
      list = [];
      map.set(ep.chapterId, list);
    }
    list.push(ep);
  }
  for (const [cid, list] of map.entries()) {
    map.set(cid, sortEpisodesByLocal(list));
  }
  return map;
}

/**
 * Reconstruct exact `[startIdx, endIdx]` inclusive paragraph index ranges for a
 * chapter's existing episodes so manual splits/merges preserve sibling boundaries.
 *
 * @param {ReadonlyArray<Record<string, any>>} chapterEpisodes
 * @param {ReadonlyArray<Record<string, any>>} orderedParagraphs
 * @param {string} chapterId
 */
function buildRangesFromChapterEpisodes(chapterEpisodes, orderedParagraphs, chapterId) {
  const indexByParagraphId = new Map();
  for (let i = 0; i < orderedParagraphs.length; i += 1) {
    indexByParagraphId.set(orderedParagraphs[i].id, i);
  }

  const orderedEps = sortEpisodesByLocal(chapterEpisodes);
  const ranges = [];

  for (const ep of orderedEps) {
    const startIdx = indexByParagraphId.get(ep.startParagraphId);
    const endIdx = indexByParagraphId.get(ep.endParagraphId);
    if (startIdx === undefined || endIdx === undefined || startIdx > endIdx) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Stored episode "${ep.id}" references missing or inverted paragraph range in chapter "${chapterId}".`
      );
    }
    ranges.push({
      startIdx,
      endIdx,
      boundaryReason: ep.boundaryReason || 'chapter',
    });
  }

  return { orderedEps, ranges, indexByParagraphId };
}

/**
 * Create the Virtual Episode IndexedDB repository.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   settings?: ReturnType<import('../db/settings-store.js').createSettingsStore> | null,
 *   events?: { emit: (name: string, payload?: any) => void } | null,
 * }} deps
 */
export function createEpisodeStore({ db, settings = null, events = null }) {
  if (!db) {
    throw new TypeError('createEpisodeStore requires a db instance.');
  }

  /** @type {Map<string, Promise<void>>} */
  const bookLocks = new Map();

  /**
   * Serialize mutating/lazy-generating operations per `bookId` while allowing
   * different books to proceed concurrently. Recovers cleanly after any rejected
   * task so a failed call never poisons or deadlocks subsequent operations.
   *
   * @template T
   * @param {string} bookId
   * @param {() => Promise<T>} taskFn
   * @returns {Promise<T>}
   */
  function withBookLock(bookId, taskFn) {
    const previous = bookLocks.get(bookId) || Promise.resolve();
    const run = previous.then(
      () => taskFn(),
      () => taskFn()
    );
    const tail = run.then(
      () => {
        if (bookLocks.get(bookId) === tail) {
          bookLocks.delete(bookId);
        }
      },
      () => {
        if (bookLocks.get(bookId) === tail) {
          bookLocks.delete(bookId);
        }
      }
    );
    bookLocks.set(bookId, tail);
    return run;
  }

  function resolveTargetWords(explicitTargetWords) {
    const raw =
      explicitTargetWords !== undefined && explicitTargetWords !== null
        ? explicitTargetWords
        : settings?.get?.(SETTING_KEYS.EPISODE_TARGET_WORDS) ?? DEFAULT_EPISODE_TARGET_WORDS;
    return normalizeTargetWords(raw).targetWords;
  }

  /**
   * Read a book and all its stored episodes in one readonly transaction.
   */
  async function readBookAndEpisodes(bookId) {
    return db.transaction([STORES.BOOKS, STORES.EPISODES], 'readonly', (ctx) => {
      const out = { book: null, episodes: [] };

      ctx.track(ctx.store(STORES.BOOKS).get(bookId), (val) => {
        out.book = val || null;
      });
      ctx.track(
        ctx.store(STORES.EPISODES).index('by_book_order').getAll(makeBookOrderRange(bookId)),
        (list) => {
          out.episodes = Array.isArray(list) ? list : [];
        }
      );

      ctx.setResult(out);
    });
  }

  /**
   * Read a book's chapters and paragraphs in one readonly transaction.
   */
  async function readBookChaptersAndParagraphs(bookId) {
    const snapshot = await db.transaction(
      [STORES.BOOKS, STORES.CHAPTERS, STORES.PARAGRAPHS],
      'readonly',
      (ctx) => {
        const out = { book: null, chapters: [], paragraphs: [] };
        ctx.track(ctx.store(STORES.BOOKS).get(bookId), (val) => {
          out.book = val || null;
        });
        ctx.track(
          ctx.store(STORES.CHAPTERS).index('by_bookId').getAll(IDBKeyRange.only(bookId)),
          (list) => {
            out.chapters = Array.isArray(list) ? list : [];
          }
        );
        ctx.track(
          ctx.store(STORES.PARAGRAPHS).index('by_bookId').getAll(IDBKeyRange.only(bookId)),
          (list) => {
            out.paragraphs = Array.isArray(list) ? list : [];
          }
        );
        ctx.setResult(out);
      }
    );

    return {
      book: snapshot.book,
      chapters: sortChaptersBySpine(snapshot.chapters),
      paragraphsByChapter: groupParagraphsByChapter(snapshot.paragraphs),
    };
  }

  /**
   * Read a book, its spine-ordered chapters, and all existing episodes in one
   * readonly transaction.
   */
  async function readBookChaptersAndEpisodes(bookId) {
    const snapshot = await db.transaction(
      [STORES.BOOKS, STORES.CHAPTERS, STORES.EPISODES],
      'readonly',
      (ctx) => {
        const out = { book: null, chapters: [], episodes: [] };
        ctx.track(ctx.store(STORES.BOOKS).get(bookId), (val) => {
          out.book = val || null;
        });
        ctx.track(
          ctx.store(STORES.CHAPTERS).index('by_bookId').getAll(IDBKeyRange.only(bookId)),
          (list) => {
            out.chapters = Array.isArray(list) ? list : [];
          }
        );
        ctx.track(
          ctx.store(STORES.EPISODES).index('by_book_order').getAll(makeBookOrderRange(bookId)),
          (list) => {
            out.episodes = Array.isArray(list) ? list : [];
          }
        );
        ctx.setResult(out);
      }
    );

    return {
      book: snapshot.book,
      chapters: sortChaptersBySpine(snapshot.chapters),
      episodes: sortEpisodesByGlobal(snapshot.episodes),
    };
  }

  /**
   * Read paragraphs for a small set of specific chapters (at most 3 for adjacent
   * Cold Open refreshes) in a single readonly transaction via `by_chapterId`.
   *
   * @param {ReadonlyArray<string>} chapterIds
   * @returns {Promise<Map<string, Array<Record<string, any>>>>}
   */
  async function readParagraphsForChapters(chapterIds) {
    const uniqueIds = [...new Set(chapterIds.filter(Boolean))];
    if (uniqueIds.length === 0) return new Map();

    const collected = await db.transaction(STORES.PARAGRAPHS, 'readonly', (ctx) => {
      const idx = ctx.store(STORES.PARAGRAPHS).index('by_chapterId');
      /** @type {Map<string, Array<Record<string, any>>>} */
      const map = new Map();
      for (const cid of uniqueIds) {
        ctx.track(idx.getAll(IDBKeyRange.only(cid)), (list) => {
          map.set(cid, sortParagraphsByOrdinal(list));
        });
      }
      ctx.setResult(map);
    });

    return collected;
  }

  /**
   * Atomically replace all virtual episodes for `bookId` and update the 4 additive
   * episode metadata fields on `STORES.BOOKS` inside ONE strictly synchronous
   * readwrite transaction (`booksStore.get` → `openKeyCursor` deletes → `put`).
   *
   * Never mutates `liveBook.updatedAt` or any unrelated metadata, and never touches
   * any store outside `[STORES.EPISODES, STORES.BOOKS]`.
   *
   * @param {{
   *   bookId: string,
   *   nextEpisodes: ReadonlyArray<Record<string, any>>,
   *   now: number,
   *   episodeSettingsSnapshot: { targetWords: number, algorithmVersion: number },
   *   hasManualEpisodeEdits: boolean,
   * }} payload
   */
  async function replaceBookEpisodesTransaction({
    bookId,
    nextEpisodes,
    now,
    episodeSettingsSnapshot,
    hasManualEpisodeEdits,
  }) {
    assertBookId(bookId);

    if (!Array.isArray(nextEpisodes)) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        'nextEpisodes must be an array.'
      );
    }

    // Pre-validate every episode record & contiguous globalIndex BEFORE opening write tx
    for (let i = 0; i < nextEpisodes.length; i += 1) {
      const ep = nextEpisodes[i];
      validateStoreRecord(STORES.EPISODES, ep);
      if (ep.bookId !== bookId) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
          `Episode "${ep.id}" belongs to book "${ep.bookId}", expected "${bookId}".`
        );
      }
      if (ep.globalIndex !== i) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
          `Episode "${ep.id}" has globalIndex ${ep.globalIndex}, expected contiguous ${i}.`
        );
      }
    }

    try {
      return await db.transaction([STORES.EPISODES, STORES.BOOKS], 'readwrite', (ctx) => {
        const booksStore = ctx.store(STORES.BOOKS);
        const episodesStore = ctx.store(STORES.EPISODES);

        // 1. Read live book record first; abort cleanly if book no longer exists
        ctx.track(booksStore.get(bookId), (liveBook) => {
          if (!liveBook) {
            ctx.abort(
              new EpisodeError(
                EPISODE_ERROR_CODES.BOOK_NOT_FOUND,
                `Book "${bookId}" was not found in IndexedDB.`,
                { userMessage: 'This book could not be found in your library.' }
              )
            );
            return;
          }

          // 2. Delete all prior episode keys for bookId via cursorReq.onsuccess before any put
          ctx.deleteByIndexCursor(STORES.EPISODES, 'by_bookId', bookId, (deletedCount) => {
            try {
              // 3. Queue all new episodes in contiguous globalIndex order (zero ConstraintError)
              for (const ep of nextEpisodes) {
                ctx.track(episodesStore.put(ep));
              }

              // 4. Patch ONLY the 4 additive episode fields, preserving liveBook.updatedAt & metadata
              const updatedBook = {
                ...liveBook,
                episodeCount: nextEpisodes.length,
                episodesGeneratedAt: now,
                episodeSettingsSnapshot: {
                  targetWords: episodeSettingsSnapshot.targetWords,
                  algorithmVersion: episodeSettingsSnapshot.algorithmVersion,
                },
                hasManualEpisodeEdits: Boolean(hasManualEpisodeEdits),
              };
              validateStoreRecord(STORES.BOOKS, updatedBook);
              ctx.track(booksStore.put(updatedBook));

              ctx.setResult({
                book: updatedBook,
                episodes: [...nextEpisodes],
                deletedCount,
              });
            } catch (err) {
              ctx.abort(err);
            }
          });
        });
      });
    } catch (err) {
      if (err?.cause instanceof EpisodeError) {
        throw err.cause;
      }
      throw err;
    }
  }

  /**
   * Re-stitch a book's episodes after replacing a single chapter's episodes:
   * - Preserves every other chapter's existing episodes & manual edits intact
   * - Reassigns strictly contiguous `globalIndex` (`0..M-1`)
   * - Refreshes cross-chapter `coldOpen.previously` for the modified chapter's
   *   opening episode (from prior chapter's closing episode) AND for the next
   *   non-empty chapter's opening episode (from the modified chapter's closing episode)
   */
  function stitchSingleChapterUpdate({
    orderedChapters,
    episodesByChapter,
    modifiedChapterId,
    newChapterEpisodes,
    paragraphsByChapter,
    now,
  }) {
    const nextByChapter = new Map();
    for (const ch of orderedChapters) {
      if (ch.id === modifiedChapterId) {
        nextByChapter.set(
          ch.id,
          newChapterEpisodes.map((ep) => ({ ...ep }))
        );
      } else {
        const existing = episodesByChapter.get(ch.id) || [];
        nextByChapter.set(
          ch.id,
          existing.map((ep) => ({ ...ep }))
        );
      }
    }

    // Identify non-empty chapters in spine order so cross-chapter Cold Opens link accurately
    const nonEmptyChapterIds = orderedChapters
      .map((ch) => ch.id)
      .filter((cid) => (nextByChapter.get(cid) || []).length > 0);

    const modPos = nonEmptyChapterIds.indexOf(modifiedChapterId);

    // Refresh cross-chapter "Previously" on modifiedChapter's first episode
    if (modPos > 0) {
      const prevCid = nonEmptyChapterIds[modPos - 1];
      const prevEps = nextByChapter.get(prevCid);
      const modEps = nextByChapter.get(modifiedChapterId);
      const prevParas = paragraphsByChapter.get(prevCid) || [];
      const modParas = paragraphsByChapter.get(modifiedChapterId) || [];
      if (prevEps?.length && modEps?.length && modParas.length) {
        modEps[0] = {
          ...modEps[0],
          coldOpen: buildEpisodeColdOpen(
            modEps[0],
            modParas,
            prevEps[prevEps.length - 1],
            prevParas
          ),
        };
      }
    }

    // Refresh cross-chapter "Previously" on the next non-empty chapter's first episode
    if (modPos !== -1 && modPos + 1 < nonEmptyChapterIds.length) {
      const nextCid = nonEmptyChapterIds[modPos + 1];
      const modEps = nextByChapter.get(modifiedChapterId);
      const nextEps = nextByChapter.get(nextCid);
      const modParas = paragraphsByChapter.get(modifiedChapterId) || [];
      const nextParas = paragraphsByChapter.get(nextCid) || [];
      if (modEps?.length && nextEps?.length && nextParas.length) {
        nextEps[0] = {
          ...nextEps[0],
          coldOpen: buildEpisodeColdOpen(
            nextEps[0],
            nextParas,
            modEps[modEps.length - 1],
            modParas
          ),
          updatedAt: now,
        };
      }
    }

    // Flatten in spine order with strictly contiguous globalIndex 0..M-1
    const flattened = [];
    let globalIndex = 0;
    for (const ch of orderedChapters) {
      const list = nextByChapter.get(ch.id) || [];
      for (const ep of list) {
        const reindexed =
          ep.globalIndex === globalIndex
            ? ep
            : { ...ep, globalIndex, updatedAt: now };
        flattened.push(reindexed);
        globalIndex += 1;
      }
    }

    return {
      allEpisodes: flattened,
      chapterEpisodes: flattened.filter((ep) => ep.chapterId === modifiedChapterId),
      hasManualEpisodeEdits: flattened.some((ep) => Boolean(ep.isManual)),
    };
  }

  /**
   * Determine adjacent non-empty chapter IDs around `chapterId` so we only read
   * paragraphs for the modified chapter and its immediate neighbors.
   */
  function findAdjacentChapterIds(orderedChapters, episodesByChapter, targetChapterId) {
    const nonEmptyBefore = [];
    const nonEmptyAfter = [];
    let seenTarget = false;

    for (const ch of orderedChapters) {
      if (ch.id === targetChapterId) {
        seenTarget = true;
        continue;
      }
      const hasEps = (episodesByChapter.get(ch.id) || []).length > 0;
      if (!hasEps) continue;
      if (!seenTarget) {
        nonEmptyBefore.push(ch.id);
      } else {
        nonEmptyAfter.push(ch.id);
      }
    }

    return {
      prevChapterId: nonEmptyBefore.length > 0 ? nonEmptyBefore[nonEmptyBefore.length - 1] : null,
      nextChapterId: nonEmptyAfter.length > 0 ? nonEmptyAfter[0] : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Public Read / Lookup APIs
  // ---------------------------------------------------------------------------

  async function getBookEpisodes(bookId) {
    assertBookId(bookId);
    const list = await db.getAll(STORES.EPISODES, {
      indexName: 'by_book_order',
      query: makeBookOrderRange(bookId),
    });
    return sortEpisodesByGlobal(list);
  }

  async function getChapterEpisodes(bookId, chapterId) {
    assertBookId(bookId);
    assertChapterId(chapterId);
    const list = await db.getAll(STORES.EPISODES, {
      indexName: 'by_chapterId',
      query: IDBKeyRange.only(chapterId),
    });
    return sortEpisodesByLocal(list.filter((ep) => ep?.bookId === bookId));
  }

  async function getEpisode(episodeId) {
    assertEpisodeId(episodeId);
    const record = await db.get(STORES.EPISODES, episodeId);
    return record || null;
  }

  async function resolveAnchor(bookId, anchor, { ensure = false } = {}) {
    assertBookId(bookId);
    const episodes = ensure
      ? (await ensureBookEpisodes(bookId)).episodes
      : await getBookEpisodes(bookId);
    return resolveAnchorToEpisode(episodes, anchor);
  }

  // ---------------------------------------------------------------------------
  // Public Lazy Generation & Manual Boundary APIs
  // ---------------------------------------------------------------------------

  /**
   * Idempotently ensure virtual episodes exist for `bookId`.
   * - Fast path: if episodes already exist (or an empty book was already marked
   *   generated), performs zero writes and returns `{ book, episodes, generated: false }`.
   * - Lazy path: segments the book from `STORES.CHAPTERS` + `STORES.PARAGRAPHS`
   *   and commits atomically.
   *
   * @param {string} bookId
   * @param {{ targetWords?: number }} [options]
   */
  async function ensureBookEpisodes(bookId, options = {}) {
    assertBookId(bookId);

    return withBookLock(bookId, async () => {
      const initial = await readBookAndEpisodes(bookId);
      if (!initial.book) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.BOOK_NOT_FOUND,
          `Book "${bookId}" not found.`,
          { userMessage: 'This book could not be found in your library.' }
        );
      }

      const existing = sortEpisodesByGlobal(initial.episodes);
      if (existing.length > 0 || Number.isFinite(initial.book.episodesGeneratedAt)) {
        return {
          book: initial.book,
          episodes: existing,
          generated: false,
        };
      }

      const { book, chapters, paragraphsByChapter } = await readBookChaptersAndParagraphs(bookId);
      if (!book) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.BOOK_NOT_FOUND,
          `Book "${bookId}" not found.`,
          { userMessage: 'This book could not be found in your library.' }
        );
      }

      const targetWords = resolveTargetWords(options.targetWords);
      const now = Date.now();
      const generatedEpisodes = segmentBookIntoEpisodes({
        bookId,
        chapters,
        paragraphsByChapter,
        targetWords,
        now,
      });

      const committed = await replaceBookEpisodesTransaction({
        bookId,
        nextEpisodes: generatedEpisodes,
        now,
        episodeSettingsSnapshot: {
          targetWords,
          algorithmVersion: EPISODE_ALGORITHM_VERSION,
        },
        hasManualEpisodeEdits: false,
      });

      events?.emit('episodes:updated', {
        bookId,
        reason: 'generated',
        episodeCount: committed.episodes.length,
        hasManualEpisodeEdits: false,
      });

      return {
        book: committed.book,
        episodes: committed.episodes,
        generated: true,
      };
    });
  }

  /**
   * Manually split an existing episode right before `splitBeforeParagraphId`.
   * Preserves all stable `paragraphId`s and untouched sibling chapters.
   *
   * @param {string} bookId
   * @param {string} episodeId
   * @param {string} splitBeforeParagraphId
   */
  async function splitEpisode(bookId, episodeId, splitBeforeParagraphId) {
    assertBookId(bookId);
    assertEpisodeId(episodeId);
    assertParagraphId(splitBeforeParagraphId);

    return withBookLock(bookId, async () => {
      const { book, chapters, episodes } = await readBookChaptersAndEpisodes(bookId);
      if (!book) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.BOOK_NOT_FOUND,
          `Book "${bookId}" not found.`,
          { userMessage: 'This book could not be found in your library.' }
        );
      }

      const targetEp = episodes.find((ep) => ep.id === episodeId && ep.bookId === bookId);
      if (!targetEp) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.EPISODE_NOT_FOUND,
          `Episode "${episodeId}" was not found in book "${bookId}".`,
          { userMessage: 'The selected episode could not be found.' }
        );
      }

      const chapter = chapters.find((ch) => ch.id === targetEp.chapterId);
      if (!chapter) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.CHAPTER_NOT_FOUND,
          `Chapter "${targetEp.chapterId}" was not found for episode "${episodeId}".`
        );
      }

      const localOffset = Array.isArray(targetEp.paragraphIds)
        ? targetEp.paragraphIds.indexOf(splitBeforeParagraphId)
        : -1;
      if (localOffset <= 0 || localOffset >= targetEp.paragraphIds.length) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.INVALID_SPLIT_POINT,
          `Paragraph "${splitBeforeParagraphId}" is not an interior split point of episode "${episodeId}".`,
          {
            userMessage:
              'Choose a paragraph after the first paragraph of this episode to split.',
            details: { episodeId, splitBeforeParagraphId, localOffset },
          }
        );
      }

      const episodesByChapter = groupEpisodesByChapter(episodes);
      const { prevChapterId, nextChapterId } = findAdjacentChapterIds(
        chapters,
        episodesByChapter,
        chapter.id
      );

      const paragraphsByChapter = await readParagraphsForChapters([
        chapter.id,
        prevChapterId,
        nextChapterId,
      ]);
      const chapterParagraphs = paragraphsByChapter.get(chapter.id) || [];
      if (chapterParagraphs.length === 0) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.NO_PARAGRAPHS,
          `Chapter "${chapter.id}" has no paragraphs.`
        );
      }

      const existingChapterEps = episodesByChapter.get(chapter.id) || [];
      const { orderedEps, ranges, indexByParagraphId } = buildRangesFromChapterEpisodes(
        existingChapterEps,
        chapterParagraphs,
        chapter.id
      );

      const targetPos = orderedEps.findIndex((ep) => ep.id === episodeId);
      const splitIdx = indexByParagraphId.get(splitBeforeParagraphId);
      if (targetPos === -1 || splitIdx === undefined) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.INVALID_SPLIT_POINT,
          `Unable to locate paragraph "${splitBeforeParagraphId}" in chapter "${chapter.id}".`
        );
      }

      const targetRange = ranges[targetPos];
      if (splitIdx <= targetRange.startIdx || splitIdx > targetRange.endIdx) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.INVALID_SPLIT_POINT,
          `Split paragraph index ${splitIdx} is outside interior of [${targetRange.startIdx}, ${targetRange.endIdx}].`
        );
      }

      const nextRanges = [
        ...ranges.slice(0, targetPos),
        { startIdx: targetRange.startIdx, endIdx: splitIdx - 1, boundaryReason: 'manual' },
        { startIdx: splitIdx, endIdx: targetRange.endIdx, boundaryReason: 'manual' },
        ...ranges.slice(targetPos + 1),
      ];

      const now = Date.now();
      const rebuiltChapterEps = buildEpisodesFromBoundaries({
        bookId,
        chapter,
        paragraphs: chapterParagraphs,
        ranges: nextRanges,
        globalIndexStart: 0,
        now,
        isManual: true,
      });
      validateEpisodePartition(chapter, chapterParagraphs, rebuiltChapterEps);

      const stitched = stitchSingleChapterUpdate({
        orderedChapters: chapters,
        episodesByChapter,
        modifiedChapterId: chapter.id,
        newChapterEpisodes: rebuiltChapterEps,
        paragraphsByChapter,
        now,
      });

      const snapshotTarget =
        book.episodeSettingsSnapshot?.targetWords ?? resolveTargetWords();

      const committed = await replaceBookEpisodesTransaction({
        bookId,
        nextEpisodes: stitched.allEpisodes,
        now,
        episodeSettingsSnapshot: {
          targetWords: snapshotTarget,
          algorithmVersion: EPISODE_ALGORITHM_VERSION,
        },
        hasManualEpisodeEdits: stitched.hasManualEpisodeEdits,
      });

      events?.emit('episodes:updated', {
        bookId,
        chapterId: chapter.id,
        reason: 'split',
        episodeCount: committed.episodes.length,
        hasManualEpisodeEdits: stitched.hasManualEpisodeEdits,
      });

      return {
        book: committed.book,
        episodes: committed.episodes,
        chapterEpisodes: stitched.chapterEpisodes,
        splitEpisodes: [
          stitched.chapterEpisodes[targetPos],
          stitched.chapterEpisodes[targetPos + 1],
        ],
      };
    });
  }

  /**
   * Manually merge two adjacent virtual episodes within the SAME chapter.
   * Rejects cross-chapter merges (`EPISODE_CROSS_CHAPTER_MERGE`) and non-adjacent
   * or self-merges (`EPISODE_NON_ADJACENT_MERGE`).
   *
   * @param {string} bookId
   * @param {string} firstEpisodeId
   * @param {string} secondEpisodeId
   */
  async function mergeAdjacentEpisodes(bookId, firstEpisodeId, secondEpisodeId) {
    assertBookId(bookId);
    assertEpisodeId(firstEpisodeId);
    assertEpisodeId(secondEpisodeId);

    if (firstEpisodeId === secondEpisodeId) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.NON_ADJACENT_MERGE,
        `Cannot merge episode "${firstEpisodeId}" with itself.`,
        { userMessage: 'Select two different adjacent episodes to merge.' }
      );
    }

    return withBookLock(bookId, async () => {
      const { book, chapters, episodes } = await readBookChaptersAndEpisodes(bookId);
      if (!book) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.BOOK_NOT_FOUND,
          `Book "${bookId}" not found.`,
          { userMessage: 'This book could not be found in your library.' }
        );
      }

      const epA = episodes.find((ep) => ep.id === firstEpisodeId && ep.bookId === bookId);
      const epB = episodes.find((ep) => ep.id === secondEpisodeId && ep.bookId === bookId);
      if (!epA || !epB) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.EPISODE_NOT_FOUND,
          `One or both episodes ("${firstEpisodeId}", "${secondEpisodeId}") were not found in book "${bookId}".`,
          { userMessage: 'The selected episodes could not be found.' }
        );
      }

      if (epA.chapterId !== epB.chapterId) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.CROSS_CHAPTER_MERGE,
          `Cannot merge "${firstEpisodeId}" (${epA.chapterId}) with "${secondEpisodeId}" (${epB.chapterId}) across chapter boundaries.`,
          {
            userMessage: 'Episodes from different chapters cannot be merged.',
            details: { firstChapterId: epA.chapterId, secondChapterId: epB.chapterId },
          }
        );
      }

      const [leftEp, rightEp] =
        epA.localIndex < epB.localIndex ? [epA, epB] : [epB, epA];
      if (rightEp.localIndex !== leftEp.localIndex + 1) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.NON_ADJACENT_MERGE,
          `Episodes "${leftEp.id}" (localIndex=${leftEp.localIndex}) and "${rightEp.id}" (localIndex=${rightEp.localIndex}) are not adjacent.`,
          { userMessage: 'Only immediately adjacent episodes can be merged.' }
        );
      }

      const chapter = chapters.find((ch) => ch.id === leftEp.chapterId);
      if (!chapter) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.CHAPTER_NOT_FOUND,
          `Chapter "${leftEp.chapterId}" was not found.`
        );
      }

      const episodesByChapter = groupEpisodesByChapter(episodes);
      const { prevChapterId, nextChapterId } = findAdjacentChapterIds(
        chapters,
        episodesByChapter,
        chapter.id
      );

      const paragraphsByChapter = await readParagraphsForChapters([
        chapter.id,
        prevChapterId,
        nextChapterId,
      ]);
      const chapterParagraphs = paragraphsByChapter.get(chapter.id) || [];
      if (chapterParagraphs.length === 0) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.NO_PARAGRAPHS,
          `Chapter "${chapter.id}" has no paragraphs.`
        );
      }

      const existingChapterEps = episodesByChapter.get(chapter.id) || [];
      const { orderedEps, ranges } = buildRangesFromChapterEpisodes(
        existingChapterEps,
        chapterParagraphs,
        chapter.id
      );

      const leftPos = orderedEps.findIndex((ep) => ep.id === leftEp.id);
      const rightPos = orderedEps.findIndex((ep) => ep.id === rightEp.id);
      if (leftPos === -1 || rightPos !== leftPos + 1) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.NON_ADJACENT_MERGE,
          `Episodes "${leftEp.id}" and "${rightEp.id}" are no longer adjacent.`
        );
      }

      const nextRanges = [
        ...ranges.slice(0, leftPos),
        {
          startIdx: ranges[leftPos].startIdx,
          endIdx: ranges[rightPos].endIdx,
          boundaryReason: 'manual',
        },
        ...ranges.slice(rightPos + 1),
      ];

      const now = Date.now();
      const rebuiltChapterEps = buildEpisodesFromBoundaries({
        bookId,
        chapter,
        paragraphs: chapterParagraphs,
        ranges: nextRanges,
        globalIndexStart: 0,
        now,
        isManual: true,
      });
      validateEpisodePartition(chapter, chapterParagraphs, rebuiltChapterEps);

      const stitched = stitchSingleChapterUpdate({
        orderedChapters: chapters,
        episodesByChapter,
        modifiedChapterId: chapter.id,
        newChapterEpisodes: rebuiltChapterEps,
        paragraphsByChapter,
        now,
      });

      const snapshotTarget =
        book.episodeSettingsSnapshot?.targetWords ?? resolveTargetWords();

      const committed = await replaceBookEpisodesTransaction({
        bookId,
        nextEpisodes: stitched.allEpisodes,
        now,
        episodeSettingsSnapshot: {
          targetWords: snapshotTarget,
          algorithmVersion: EPISODE_ALGORITHM_VERSION,
        },
        hasManualEpisodeEdits: stitched.hasManualEpisodeEdits,
      });

      events?.emit('episodes:updated', {
        bookId,
        chapterId: chapter.id,
        reason: 'merge',
        episodeCount: committed.episodes.length,
        hasManualEpisodeEdits: stitched.hasManualEpisodeEdits,
      });

      return {
        book: committed.book,
        episodes: committed.episodes,
        chapterEpisodes: stitched.chapterEpisodes,
        mergedEpisode: stitched.chapterEpisodes[leftPos],
      };
    });
  }

  /**
   * Reset a single chapter back to automatic virtual episode segmentation while
   * preserving every other chapter's existing episodes and manual edits.
   *
   * @param {string} bookId
   * @param {string} chapterId
   * @param {{ targetWords?: number }} [options]
   */
  async function resetChapterEpisodes(bookId, chapterId, options = {}) {
    assertBookId(bookId);
    assertChapterId(chapterId);

    return withBookLock(bookId, async () => {
      const { book, chapters, episodes } = await readBookChaptersAndEpisodes(bookId);
      if (!book) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.BOOK_NOT_FOUND,
          `Book "${bookId}" not found.`,
          { userMessage: 'This book could not be found in your library.' }
        );
      }

      const chapter = chapters.find((ch) => ch.id === chapterId);
      if (!chapter) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.CHAPTER_NOT_FOUND,
          `Chapter "${chapterId}" was not found in book "${bookId}".`,
          { userMessage: 'The requested chapter could not be found.' }
        );
      }

      const targetWords = resolveTargetWords(options.targetWords);
      const now = Date.now();

      // If no episodes exist yet for this book at all, segment the entire book cleanly
      if (episodes.length === 0) {
        const full = await readBookChaptersAndParagraphs(bookId);
        const generated = segmentBookIntoEpisodes({
          bookId,
          chapters: full.chapters,
          paragraphsByChapter: full.paragraphsByChapter,
          targetWords,
          now,
        });
        const committed = await replaceBookEpisodesTransaction({
          bookId,
          nextEpisodes: generated,
          now,
          episodeSettingsSnapshot: {
            targetWords,
            algorithmVersion: EPISODE_ALGORITHM_VERSION,
          },
          hasManualEpisodeEdits: false,
        });
        events?.emit('episodes:updated', {
          bookId,
          chapterId,
          reason: 'reset-chapter',
          episodeCount: committed.episodes.length,
          hasManualEpisodeEdits: false,
        });
        return {
          book: committed.book,
          episodes: committed.episodes,
          chapterEpisodes: committed.episodes.filter((ep) => ep.chapterId === chapterId),
        };
      }

      const episodesByChapter = groupEpisodesByChapter(episodes);
      const { prevChapterId, nextChapterId } = findAdjacentChapterIds(
        chapters,
        episodesByChapter,
        chapterId
      );

      const paragraphsByChapter = await readParagraphsForChapters([
        chapterId,
        prevChapterId,
        nextChapterId,
      ]);
      const chapterParagraphs = paragraphsByChapter.get(chapterId) || [];

      const autoChapterEps = segmentChapterIntoEpisodes({
        bookId,
        chapter,
        paragraphs: chapterParagraphs,
        targetWords,
        globalIndexStart: 0,
        now,
      });

      const stitched = stitchSingleChapterUpdate({
        orderedChapters: chapters,
        episodesByChapter,
        modifiedChapterId: chapterId,
        newChapterEpisodes: autoChapterEps,
        paragraphsByChapter,
        now,
      });

      const snapshotTarget =
        options.targetWords !== undefined
          ? targetWords
          : book.episodeSettingsSnapshot?.targetWords ?? targetWords;

      const committed = await replaceBookEpisodesTransaction({
        bookId,
        nextEpisodes: stitched.allEpisodes,
        now,
        episodeSettingsSnapshot: {
          targetWords: snapshotTarget,
          algorithmVersion: EPISODE_ALGORITHM_VERSION,
        },
        hasManualEpisodeEdits: stitched.hasManualEpisodeEdits,
      });

      events?.emit('episodes:updated', {
        bookId,
        chapterId,
        reason: 'reset-chapter',
        episodeCount: committed.episodes.length,
        hasManualEpisodeEdits: stitched.hasManualEpisodeEdits,
      });

      return {
        book: committed.book,
        episodes: committed.episodes,
        chapterEpisodes: stitched.chapterEpisodes,
      };
    });
  }

  /**
   * Explicitly regenerate automatic virtual episodes for an entire book using an
   * explicit `targetWords` override or the user's current `episodes.targetWords`
   * setting, clearing `hasManualEpisodeEdits`.
   *
   * @param {string} bookId
   * @param {{ targetWords?: number }} [options]
   */
  async function regenerateBookEpisodes(bookId, options = {}) {
    assertBookId(bookId);

    return withBookLock(bookId, async () => {
      const { book, chapters, paragraphsByChapter } = await readBookChaptersAndParagraphs(bookId);
      if (!book) {
        throw new EpisodeError(
          EPISODE_ERROR_CODES.BOOK_NOT_FOUND,
          `Book "${bookId}" not found.`,
          { userMessage: 'This book could not be found in your library.' }
        );
      }

      const targetWords = resolveTargetWords(options.targetWords);
      const now = Date.now();
      const regenerated = segmentBookIntoEpisodes({
        bookId,
        chapters,
        paragraphsByChapter,
        targetWords,
        now,
      });

      const committed = await replaceBookEpisodesTransaction({
        bookId,
        nextEpisodes: regenerated,
        now,
        episodeSettingsSnapshot: {
          targetWords,
          algorithmVersion: EPISODE_ALGORITHM_VERSION,
        },
        hasManualEpisodeEdits: false,
      });

      events?.emit('episodes:updated', {
        bookId,
        reason: 'regenerate-book',
        episodeCount: committed.episodes.length,
        hasManualEpisodeEdits: false,
      });

      return {
        book: committed.book,
        episodes: committed.episodes,
      };
    });
  }

  return Object.freeze({
    EPISODE_ALGORITHM_VERSION,
    getBookEpisodes,
    getChapterEpisodes,
    getEpisode,
    resolveAnchor,
    ensureBookEpisodes,
    splitEpisode,
    mergeAdjacentEpisodes,
    resetChapterEpisodes,
    regenerateBookEpisodes,
  });
}
