/**
 * Unified ReaderState Controller & Exact-Beat Persistence (Phase 6 — Stage 1).
 *
 * Guarantees:
 * - Single canonical reading state shared across Continuous Scroll, VN Box, and
 *   Listen (TTS) modes using stable canonical IDs in `STORES.PROGRESS` (`ln-shelf-db` v1).
 * - Preserves `percent` on the exact `0–100` scale consumed by Phase 4's
 *   `deriveReadingState()` so Library cards, categories, and Book Details stay in sync.
 * - Strictly synchronous IndexedDB writes resolving only on `tx.oncomplete` (never
 *   triggering `DB_TRANSACTION_ASYNC_MISUSE`).
 * - Dirty-only lifecycle flushes on `visibilitychange` (`hidden`) and `pagehide`,
 *   clearing pending debounce timers immediately to prevent duplicate writes.
 * - Preserves `book.updatedAt` when updating `book.lastOpenedAt` on book open, and
 *   never writes to `STORES.EPUB_FILES`, `CHAPTERS`, `PARAGRAPHS`, `ILLUSTRATIONS`,
 *   or `BOOKMARKS`.
 * - Reconciles `completedEpisodeIds` by paragraph coverage whenever episodes are
 *   split, merged, or reset via `episodeStore`, pruning stale deleted episode IDs.
 */

import { isValidBookId, isValidChapterId, isValidParagraphId } from '../core/ids.js';
import { STORES, validateStoreRecord } from '../db/schema.js';
import {
  SETTING_KEYS,
  VALID_READER_MODES,
  DEFAULT_READER_MODE,
} from '../db/settings-store.js';

const DEFAULT_DEBOUNCE_MS = 350;
const DEFAULT_MAX_WAIT_MS = 1500;
const RESUME_SCROLL_THRESHOLD_PX = 24;

/**
 * Compute book reading percentage on the `0..100` scale (1-decimal precision)
 * matching Phase 4 `deriveReadingState()` expectations.
 *
 * Returns `100` strictly when `isBookCompleted === true`, and clamps mid-book
 * progress to `<= 99.9` so entering the final episode does not prematurely mark
 * the book Completed.
 *
 * @param {{
 *   globalParagraphIndex: number,
 *   totalParagraphs: number,
 *   isBookCompleted?: boolean,
 * }} params
 * @returns {number}
 */
export function computeBookProgressPercent({
  globalParagraphIndex,
  totalParagraphs,
  isBookCompleted = false,
}) {
  if (isBookCompleted) return 100;
  if (!Number.isFinite(totalParagraphs) || totalParagraphs <= 0) return 0;
  if (totalParagraphs === 1) return 0;

  const clamped = Math.max(
    0,
    Math.min(
      totalParagraphs - 1,
      Number.isFinite(globalParagraphIndex) ? Math.floor(globalParagraphIndex) : 0
    )
  );
  if (clamped === 0) return 0;
  const raw = Math.round((clamped / totalParagraphs) * 1000) / 10;
  return Math.max(0.1, Math.min(99.9, raw));
}

/**
 * Determine whether the Episode Cold Open card should be displayed.
 * Skips Cold Open when resuming mid-episode (`paragraphIndex > 0` or `scrollOffset > 24`),
 * and shows Cold Open when starting a brand-new episode from beat 0.
 *
 * @param {{
 *   hasSavedProgress: boolean,
 *   paragraphIndex: number,
 *   scrollOffset?: number,
 *   forceColdOpen?: boolean,
 * }} params
 * @returns {boolean}
 */
export function shouldShowColdOpen({
  hasSavedProgress,
  paragraphIndex,
  scrollOffset = 0,
  forceColdOpen = false,
}) {
  if (forceColdOpen) return true;
  if (!hasSavedProgress) return true;
  const midBeat = Number.isInteger(paragraphIndex) && paragraphIndex > 0;
  const midScroll = Number.isFinite(scrollOffset) && scrollOffset > RESUME_SCROLL_THRESHOLD_PX;
  return !(midBeat || midScroll);
}

/**
 * Reconcile `progress.completedEpisodeIds` after episodes are split, merged,
 * reset, or regenerated — pruning stale/deleted episode IDs and preserving
 * completion state accurately by paragraph coverage (Refinement #1).
 *
 * Behavior:
 * - When `previousEpisodes` is non-empty (live split/merge/reset): computes the
 *   exact set of paragraphs covered by previously completed episodes; a new
 *   episode is marked completed iff ALL of its `paragraphIds` were already covered.
 * - When `previousEpisodes` is empty (initial open / stored-list pruning): keeps
 *   only stored episode IDs that still exist in `nextEpisodes`.
 *
 * @param {ReadonlyArray<Record<string, any>> | null | undefined} previousEpisodes
 * @param {ReadonlyArray<string> | null | undefined} previousCompletedIds
 * @param {ReadonlyArray<Record<string, any>>} nextEpisodes
 * @returns {string[]}
 */
export function reconcileCompletedEpisodeIds(
  previousEpisodes,
  previousCompletedIds,
  nextEpisodes
) {
  const prevSet = new Set(
    Array.isArray(previousCompletedIds)
      ? previousCompletedIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
      : []
  );
  if (prevSet.size === 0 || !Array.isArray(nextEpisodes) || nextEpisodes.length === 0) {
    return [];
  }

  const hasPreviousModel = Array.isArray(previousEpisodes) && previousEpisodes.length > 0;

  if (!hasPreviousModel) {
    const out = [];
    for (const ep of nextEpisodes) {
      if (ep?.id && prevSet.has(ep.id)) {
        out.push(ep.id);
      }
    }
    return out;
  }

  const completedParagraphIds = new Set();
  for (const prevEp of previousEpisodes) {
    if (!prevEp?.id || !prevSet.has(prevEp.id)) continue;
    if (Array.isArray(prevEp.paragraphIds)) {
      for (const pid of prevEp.paragraphIds) {
        completedParagraphIds.add(pid);
      }
    }
  }

  if (completedParagraphIds.size === 0) {
    return [];
  }

  const reconciled = [];
  for (const nextEp of nextEpisodes) {
    if (!nextEp?.id || !Array.isArray(nextEp.paragraphIds) || nextEp.paragraphIds.length === 0) {
      continue;
    }
    let allCovered = true;
    for (const pid of nextEp.paragraphIds) {
      if (!completedParagraphIds.has(pid)) {
        allCovered = false;
        break;
      }
    }
    if (allCovered) {
      reconciled.push(nextEp.id);
    }
  }

  return reconciled;
}

function normalizeMode(candidate, fallback = DEFAULT_READER_MODE) {
  if (typeof candidate === 'string' && VALID_READER_MODES.includes(candidate)) {
    return candidate;
  }
  return VALID_READER_MODES.includes(fallback) ? fallback : DEFAULT_READER_MODE;
}

function normalizeScrollOffset(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

function sortParagraphsByOrdinal(list) {
  return [...(Array.isArray(list) ? list : [])].sort(
    (a, b) => (a?.ordinal ?? 0) - (b?.ordinal ?? 0)
  );
}

function sliceEpisodeParagraphs(episode, chapterParagraphs) {
  if (!episode || !Array.isArray(chapterParagraphs) || chapterParagraphs.length === 0) {
    return [];
  }
  if (Array.isArray(episode.paragraphIds) && episode.paragraphIds.length > 0) {
    const byId = new Map(chapterParagraphs.map((p) => [p.id, p]));
    const matched = [];
    for (const pid of episode.paragraphIds) {
      const found = byId.get(pid);
      if (found) matched.push(found);
    }
    if (matched.length > 0) return matched;
  }
  const startOrd = Number.isInteger(episode.startOrdinal) ? episode.startOrdinal : 0;
  const endOrd = Number.isInteger(episode.endOrdinal)
    ? episode.endOrdinal
    : chapterParagraphs.length - 1;
  return chapterParagraphs.filter((p) => p.ordinal >= startOrd && p.ordinal <= endOrd);
}

/**
 * Pure anchor classifier for `openBook(bookId, { anchor })` (Phase 7 — Refinement #3).
 *
 * Resolution order:
 * 1. Exact `paragraphId` belonging to `bookId` found inside `episodes` -> `{ kind: 'paragraph', episode, chapterId, paragraphId }`.
 * 2. Valid `chapterId` (explicit or derived from `paragraphId`) matching a chapter with episodes -> `{ kind: 'chapter-fallback', episode, chapterId }`.
 * 3. Otherwise (missing, malformed, or foreign-book anchor) -> `{ kind: 'fallback-saved' }` so `openBook` degrades safely to saved progress without throwing or corrupting `STORES.PROGRESS`.
 *
 * @param {string} bookId
 * @param {{ chapterId?: string | null, paragraphId?: string | null } | null | undefined} anchor
 * @param {Array<Record<string, any>>} episodes
 * @param {Array<Record<string, any>>} chapters
 */
export function classifyOpenAnchor(bookId, anchor, episodes, chapters = []) {
  if (!anchor || typeof anchor !== 'object' || !isValidBookId(bookId)) {
    return Object.freeze({ kind: 'fallback-saved' });
  }
  const epList = Array.isArray(episodes) ? episodes : [];
  const chList = Array.isArray(chapters) ? chapters : [];

  const rawPid = typeof anchor.paragraphId === 'string' ? anchor.paragraphId.trim() : '';
  const rawCid = typeof anchor.chapterId === 'string' ? anchor.chapterId.trim() : '';

  const validPid =
    isValidParagraphId(rawPid) && rawPid.startsWith(`${bookId}:ch:`) ? rawPid : '';

  if (validPid) {
    const matchedEp = epList.find(
      (ep) => Array.isArray(ep?.paragraphIds) && ep.paragraphIds.includes(validPid)
    );
    if (matchedEp) {
      return Object.freeze({
        kind: 'paragraph',
        episode: matchedEp,
        chapterId: matchedEp.chapterId,
        paragraphId: validPid,
      });
    }
  }

  let candidateChapterId = '';
  if (isValidChapterId(rawCid) && rawCid.startsWith(`${bookId}:ch:`)) {
    candidateChapterId = rawCid;
  } else if (validPid) {
    const idx = validPid.indexOf(':p:');
    if (idx > 0) {
      const derived = validPid.slice(0, idx);
      if (isValidChapterId(derived) && derived.startsWith(`${bookId}:ch:`)) {
        candidateChapterId = derived;
      }
    }
  }

  if (candidateChapterId) {
    const chapterExists =
      chList.length === 0 || chList.some((ch) => ch?.id === candidateChapterId);
    const firstChapterEp = epList.find((ep) => ep?.chapterId === candidateChapterId);
    if (chapterExists && firstChapterEp) {
      return Object.freeze({
        kind: 'chapter-fallback',
        episode: firstChapterEp,
        chapterId: candidateChapterId,
      });
    }
  }

  return Object.freeze({ kind: 'fallback-saved' });
}

/**
 * Create the unified `ReaderState` controller shared by Scroll, VN Box, and Listen modes.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   episodeStore: ReturnType<import('../episodes/episode-store.js').createEpisodeStore>,
 *   settings?: ReturnType<import('../db/settings-store.js').createSettingsStore> | null,
 *   events?: { emit: (name: string, payload?: any) => void } | null,
 *   debounceMs?: number,
 *   maxWaitMs?: number,
 * }} deps
 */
export function createReaderState({
  db,
  episodeStore,
  settings = null,
  events = null,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
}) {
  if (!db) throw new TypeError('createReaderState requires a db instance.');
  if (!episodeStore) throw new TypeError('createReaderState requires an episodeStore instance.');

  let openSeq = 0;
  let dirty = false;
  let debounceTimer = null;
  let maxWaitTimer = null;
  let lifecycleAttached = false;

  /** @type {Map<string, Array<Record<string, any>>>} */
  const chapterParagraphCache = new Map();

  let state = {
    status: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
    book: null,
    chapters: [],
    episodes: [],
    activeChapter: null,
    activeEpisode: null,
    activeEpisodeIndex: -1,
    chapterParagraphs: [],
    episodeParagraphs: [],
    paragraphIndex: 0,
    paragraphId: null,
    globalParagraphIndex: 0,
    totalParagraphs: 0,
    scrollOffset: 0,
    mode: normalizeMode(settings?.get?.(SETTING_KEYS.READER_MODE), DEFAULT_READER_MODE),
    percent: 0,
    completedEpisodeIds: [],
    completedAt: 0,
    showColdOpen: false,
    showEpisodeEnd: false,
    resumedMidEpisode: false,
    resumedParagraphId: null,
    lastError: null,
  };

  function buildSnapshot() {
    return Object.freeze({
      ...state,
      chapters: Object.freeze([...state.chapters]),
      episodes: Object.freeze([...state.episodes]),
      chapterParagraphs: Object.freeze([...state.chapterParagraphs]),
      episodeParagraphs: Object.freeze([...state.episodeParagraphs]),
      completedEpisodeIds: Object.freeze([...state.completedEpisodeIds]),
      dirty,
    });
  }

  function emitState(reason = 'update') {
    const snapshot = buildSnapshot();
    events?.emit('reader:state', { reason, state: snapshot });
    return snapshot;
  }

  function clearSaveTimers() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  function computeTotalParagraphs(book, episodes) {
    if (Number.isInteger(book?.paragraphCount) && book.paragraphCount > 0) {
      return book.paragraphCount;
    }
    return episodes.reduce((sum, ep) => sum + (ep?.paragraphCount || 0), 0);
  }

  function computeGlobalParagraphIndex(episodes, activeEpisodeIndex, activeParagraph, localIndex) {
    if (Number.isInteger(activeParagraph?.globalIndex) && activeParagraph.globalIndex >= 0) {
      return activeParagraph.globalIndex;
    }
    let offset = 0;
    for (let i = 0; i < activeEpisodeIndex; i += 1) {
      offset += episodes[i]?.paragraphCount || 0;
    }
    return offset + Math.max(0, localIndex);
  }

  function buildProgressRecord(now = Date.now()) {
    if (!state.book || !state.activeChapter || !state.activeEpisode || !state.paragraphId) {
      return null;
    }
    return {
      bookId: state.book.id,
      chapterId: state.activeChapter.id,
      episodeId: state.activeEpisode.id,
      paragraphId: state.paragraphId,
      paragraphIndex: state.paragraphIndex,
      globalParagraphIndex: state.globalParagraphIndex,
      scrollOffset: state.scrollOffset,
      mode: state.mode,
      percent: state.percent,
      completedEpisodeIds: [...state.completedEpisodeIds],
      completedAt: state.completedAt,
      updatedAt: now,
    };
  }

  /**
   * Synchronously schedule a `STORES.PROGRESS` write transaction (and optionally
   * update `book.lastOpenedAt` while strictly preserving `book.updatedAt`).
   * Clears pending debounce timers immediately to prevent duplicate writes.
   */
  async function flushNow({ updateLastOpened = false, force = false } = {}) {
    clearSaveTimers();

    if (!force && !updateLastOpened && !dirty) {
      return null;
    }

    const now = Date.now();
    const record = buildProgressRecord(now);
    if (!record) {
      dirty = false;
      return null;
    }

    if (db.isDegraded?.()) {
      return null;
    }

    validateStoreRecord(STORES.PROGRESS, record);
    const wasDirty = dirty;
    dirty = false;

    try {
      if (updateLastOpened) {
        const targetBookId = record.bookId;
        await db.transaction([STORES.PROGRESS, STORES.BOOKS], 'readwrite', (ctx) => {
          ctx.track(ctx.store(STORES.PROGRESS).put(record));
          const booksStore = ctx.store(STORES.BOOKS);
          ctx.track(booksStore.get(targetBookId), (liveBook) => {
            if (!liveBook) return;
            const patched = {
              ...liveBook,
              lastOpenedAt: now,
            };
            validateStoreRecord(STORES.BOOKS, patched);
            ctx.track(booksStore.put(patched));
          });
          ctx.setResult(record);
        });
        if (state.book && state.book.id === targetBookId) {
          state.book = { ...state.book, lastOpenedAt: now };
        }
      } else {
        await db.transaction(STORES.PROGRESS, 'readwrite', (ctx) => {
          ctx.track(ctx.store(STORES.PROGRESS).put(record));
          ctx.setResult(record);
        });
      }

      events?.emit('reader:progress', Object.freeze({ ...record }));
      return record;
    } catch (error) {
      dirty = wasDirty || true;
      throw error;
    }
  }

  function scheduleSave() {
    dirty = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      flushNow().catch((err) => {
        console.warn('[ReaderState] Debounced progress save warning:', err);
      });
    }, debounceMs);

    if (maxWaitTimer === null && maxWaitMs > debounceMs) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (dirty) {
          flushNow().catch((err) => {
            console.warn('[ReaderState] Max-wait progress save warning:', err);
          });
        }
      }, maxWaitMs);
    }
  }

  async function loadChapterParagraphs(chapterId) {
    if (chapterParagraphCache.has(chapterId)) {
      return chapterParagraphCache.get(chapterId);
    }
    const list = await db.getAll(STORES.PARAGRAPHS, {
      indexName: 'by_chapterId',
      query: IDBKeyRange.only(chapterId),
    });
    const ordered = sortParagraphsByOrdinal(list);
    chapterParagraphCache.set(chapterId, ordered);
    return ordered;
  }

  function updateDerivedPercent({ isBookCompleted = false } = {}) {
    const completed = isBookCompleted || state.completedAt > 0;
    state.percent = computeBookProgressPercent({
      globalParagraphIndex: state.globalParagraphIndex,
      totalParagraphs: state.totalParagraphs,
      isBookCompleted: completed,
    });
  }

  /**
   * Query `STORES.PROGRESS` (`by_updatedAt`) for the most recently read book ID
   * (used when opening plain `#/reader` without a bookId URL param).
   */
  async function getMostRecentBookId() {
    if (db.isDegraded?.()) return null;
    const allProgress = await db.getAll(STORES.PROGRESS, { indexName: 'by_updatedAt' });
    if (!Array.isArray(allProgress) || allProgress.length === 0) return null;
    allProgress.sort((a, b) => (b?.updatedAt || 0) - (a?.updatedAt || 0));
    const top = allProgress[0];
    if (!top?.bookId || !isValidBookId(top.bookId)) return null;
    const exists = await db.get(STORES.BOOKS, top.bookId);
    return exists ? top.bookId : null;
  }

  /**
   * Open a volume in the unified reader, ensuring virtual episodes exist,
   * restoring exact beat & scroll offset from `STORES.PROGRESS` (or jumping
   * directly to an explicit `{ chapterId, paragraphId }` anchor from Bookmarks
   * or Gallery), reconciling `completedEpisodeIds` (Guardrail #1), and
   * updating `book.lastOpenedAt`.
   *
   * @param {string} bookId
   * @param {{
   *   modeOverride?: 'scroll' | 'vn' | 'listen',
   *   anchor?: { chapterId?: string | null, paragraphId?: string | null } | null,
   * }} [options]
   */
  async function openBook(bookId, { modeOverride, anchor = null } = {}) {
    if (!isValidBookId(bookId)) {
      throw new TypeError(`Invalid bookId for reader: ${String(bookId)}`);
    }

    // Flush any pending edits from a previously open book before switching
    if (state.book && state.book.id !== bookId && dirty) {
      await flushNow().catch(() => {});
    }

    const mySeq = ++openSeq;
    clearSaveTimers();
    dirty = false;
    chapterParagraphCache.clear();

    state = {
      ...state,
      status: 'loading',
      lastError: null,
    };
    emitState('loading');

    try {
      // Ensure virtual episodes exist (idempotent fast path for Phase 5+ books; lazy for legacy books)
      const ensured = await episodeStore.ensureBookEpisodes(bookId);
      if (mySeq !== openSeq) return buildSnapshot();

      const snapshot = await db.transaction(
        [STORES.BOOKS, STORES.CHAPTERS, STORES.PROGRESS],
        'readonly',
        (ctx) => {
          const out = { book: null, chapters: [], progress: null };
          ctx.track(ctx.store(STORES.BOOKS).get(bookId), (val) => {
            out.book = val || null;
          });
          ctx.track(
            ctx.store(STORES.CHAPTERS).index('by_bookId').getAll(IDBKeyRange.only(bookId)),
            (list) => {
              out.chapters = Array.isArray(list) ? list : [];
            }
          );
          ctx.track(ctx.store(STORES.PROGRESS).get(bookId), (val) => {
            out.progress = val || null;
          });
          ctx.setResult(out);
        }
      );
      if (mySeq !== openSeq) return buildSnapshot();

      if (!snapshot.book) {
        throw new Error(`Book "${bookId}" was not found in IndexedDB.`);
      }

      const chapters = [...snapshot.chapters].sort(
        (a, b) => (a?.spineIndex ?? 0) - (b?.spineIndex ?? 0)
      );
      const episodes = Array.isArray(ensured?.episodes) ? ensured.episodes : [];
      if (episodes.length === 0) {
        throw new Error(`Book "${snapshot.book.title || bookId}" has no readable episodes.`);
      }

      const savedProgress = snapshot.progress;
      const hasSavedProgress = Boolean(savedProgress && typeof savedProgress === 'object');

      // Phase 7 — Refinement #3: classify explicit anchor with graceful fallback
      const anchorPlan = anchor
        ? classifyOpenAnchor(bookId, anchor, episodes, chapters)
        : { kind: 'fallback-saved' };

      let resolvedEpisode = episodes[0];
      let jumpedViaAnchor = false;
      let targetAnchorParagraphId = '';

      if (anchorPlan.kind === 'paragraph') {
        const resolved = await episodeStore.resolveAnchor(bookId, {
          chapterId: anchorPlan.chapterId,
          paragraphId: anchorPlan.paragraphId,
        });
        if (mySeq !== openSeq) return buildSnapshot();
        resolvedEpisode = resolved?.episode || anchorPlan.episode;
        jumpedViaAnchor = true;
        targetAnchorParagraphId = anchorPlan.paragraphId;
      } else if (anchorPlan.kind === 'chapter-fallback') {
        resolvedEpisode = anchorPlan.episode;
        jumpedViaAnchor = true;
      } else if (hasSavedProgress) {
        const resolved = await episodeStore.resolveAnchor(bookId, savedProgress);
        if (mySeq !== openSeq) return buildSnapshot();
        if (resolved?.episode) {
          resolvedEpisode = resolved.episode;
        }
      }

      const activeEpisodeIndex = Math.max(
        0,
        episodes.findIndex((ep) => ep.id === resolvedEpisode.id)
      );
      const activeEpisode = episodes[activeEpisodeIndex];
      const activeChapter =
        chapters.find((ch) => ch.id === activeEpisode.chapterId) || chapters[0];

      const chapterParagraphs = await loadChapterParagraphs(activeChapter.id);
      if (mySeq !== openSeq) return buildSnapshot();

      const episodeParagraphs = sliceEpisodeParagraphs(activeEpisode, chapterParagraphs);
      if (episodeParagraphs.length === 0) {
        throw new Error(`Episode "${activeEpisode.id}" has no readable paragraphs.`);
      }

      let paragraphIndex = 0;
      if (jumpedViaAnchor) {
        if (targetAnchorParagraphId) {
          const anchorIdx = episodeParagraphs.findIndex(
            (p) => p.id === targetAnchorParagraphId
          );
          if (anchorIdx !== -1) {
            paragraphIndex = anchorIdx;
          }
        }
      } else if (hasSavedProgress && savedProgress.paragraphId) {
        const matchIdx = episodeParagraphs.findIndex((p) => p.id === savedProgress.paragraphId);
        if (matchIdx !== -1) {
          paragraphIndex = matchIdx;
        } else if (
          Number.isInteger(savedProgress.paragraphIndex) &&
          savedProgress.paragraphIndex >= 0 &&
          savedProgress.paragraphIndex < episodeParagraphs.length
        ) {
          paragraphIndex = savedProgress.paragraphIndex;
        }
      }

      const activeParagraph = episodeParagraphs[paragraphIndex];
      const scrollOffset = jumpedViaAnchor
        ? 0
        : hasSavedProgress
          ? normalizeScrollOffset(savedProgress.scrollOffset)
          : 0;

      const settingMode = settings?.get?.(SETTING_KEYS.READER_MODE) ?? DEFAULT_READER_MODE;
      const resolvedMode = normalizeMode(
        modeOverride ?? settingMode ?? savedProgress?.mode,
        DEFAULT_READER_MODE
      );

      // Guardrail #1: always preserve & reconcile existing completion history across anchor jumps
      const completedEpisodeIds = reconcileCompletedEpisodeIds(
        [],
        savedProgress?.completedEpisodeIds,
        episodes
      );
      const completedAt =
        hasSavedProgress && Number.isFinite(savedProgress.completedAt) && savedProgress.completedAt > 0
          ? savedProgress.completedAt
          : 0;

      const totalParagraphs = computeTotalParagraphs(snapshot.book, episodes);
      const globalParagraphIndex = computeGlobalParagraphIndex(
        episodes,
        activeEpisodeIndex,
        activeParagraph,
        paragraphIndex
      );

      const showColdOpen = jumpedViaAnchor
        ? false
        : shouldShowColdOpen({
            hasSavedProgress,
            paragraphIndex,
            scrollOffset,
            forceColdOpen: false,
          });
      const resumedMidEpisode = jumpedViaAnchor ? true : hasSavedProgress && !showColdOpen;

      state = {
        status: 'ready',
        book: snapshot.book,
        chapters,
        episodes,
        activeChapter,
        activeEpisode,
        activeEpisodeIndex,
        chapterParagraphs,
        episodeParagraphs,
        paragraphIndex,
        paragraphId: activeParagraph.id,
        globalParagraphIndex,
        totalParagraphs,
        scrollOffset,
        mode: resolvedMode,
        percent: computeBookProgressPercent({
          globalParagraphIndex,
          totalParagraphs,
          isBookCompleted: completedAt > 0,
        }),
        completedEpisodeIds,
        completedAt,
        showColdOpen,
        showEpisodeEnd: false,
        resumedMidEpisode,
        resumedParagraphId: resumedMidEpisode ? activeParagraph.id : null,
        lastError: null,
      };

      dirty = true;
      await flushNow({ updateLastOpened: true, force: true });
      return emitState('open');
    } catch (error) {
      if (mySeq !== openSeq) return buildSnapshot();
      state = {
        ...state,
        status: 'error',
        lastError: error,
      };
      return emitState('error');
    }
  }

  /**
   * Move active reading position to a specific paragraph ID or 0-based beat index
   * within the current episode.
   *
   * @param {string | number} paragraphIdOrIndex
   * @param {{ scrollOffset?: number, immediate?: boolean, clearResumeHighlight?: boolean }} [options]
   */
  function setBeat(
    paragraphIdOrIndex,
    { scrollOffset = 0, immediate = false, clearResumeHighlight = true } = {}
  ) {
    if (state.status !== 'ready' || state.episodeParagraphs.length === 0) {
      return buildSnapshot();
    }

    let nextIndex = state.paragraphIndex;
    if (typeof paragraphIdOrIndex === 'string') {
      const idx = state.episodeParagraphs.findIndex((p) => p.id === paragraphIdOrIndex);
      if (idx === -1) return buildSnapshot();
      nextIndex = idx;
    } else if (Number.isInteger(paragraphIdOrIndex)) {
      nextIndex = Math.max(0, Math.min(state.episodeParagraphs.length - 1, paragraphIdOrIndex));
    }

    const nextPara = state.episodeParagraphs[nextIndex];
    const nextScroll = normalizeScrollOffset(scrollOffset);
    const changed =
      nextIndex !== state.paragraphIndex ||
      nextPara.id !== state.paragraphId ||
      nextScroll !== state.scrollOffset ||
      state.showColdOpen ||
      state.showEpisodeEnd;

    if (!changed) {
      return buildSnapshot();
    }

    state.paragraphIndex = nextIndex;
    state.paragraphId = nextPara.id;
    state.scrollOffset = nextScroll;
    state.showColdOpen = false;
    state.showEpisodeEnd = false;
    if (clearResumeHighlight) {
      state.resumedParagraphId = null;
    }
    state.globalParagraphIndex = computeGlobalParagraphIndex(
      state.episodes,
      state.activeEpisodeIndex,
      nextPara,
      nextIndex
    );
    updateDerivedPercent();

    if (immediate) {
      dirty = true;
      flushNow().catch((err) => {
        console.warn('[ReaderState] Immediate beat flush warning:', err);
      });
    } else {
      scheduleSave();
    }

    return emitState('beat');
  }

  function nextBeat() {
    if (state.status !== 'ready' || state.episodeParagraphs.length === 0) {
      return { advanced: false, reachedEpisodeEnd: false, state: buildSnapshot() };
    }
    if (state.showColdOpen) {
      dismissColdOpen();
      return { advanced: true, reachedEpisodeEnd: false, state: buildSnapshot() };
    }
    if (state.paragraphIndex + 1 < state.episodeParagraphs.length) {
      const next = setBeat(state.paragraphIndex + 1, { scrollOffset: 0, immediate: false });
      return { advanced: true, reachedEpisodeEnd: false, state: next };
    }
    const done = markCurrentEpisodeComplete();
    return { advanced: false, reachedEpisodeEnd: true, state: done };
  }

  function prevBeat() {
    if (state.status !== 'ready' || state.episodeParagraphs.length === 0) {
      return { moved: false, atEpisodeStart: true, state: buildSnapshot() };
    }
    if (state.showEpisodeEnd) {
      state.showEpisodeEnd = false;
      const snap = emitState('dismiss-end');
      return { moved: true, atEpisodeStart: state.paragraphIndex === 0, state: snap };
    }
    if (state.paragraphIndex > 0) {
      const prev = setBeat(state.paragraphIndex - 1, { scrollOffset: 0, immediate: false });
      return { moved: true, atEpisodeStart: prev.paragraphIndex === 0, state: prev };
    }
    return { moved: false, atEpisodeStart: true, state: buildSnapshot() };
  }

  function dismissColdOpen() {
    if (state.status !== 'ready' || !state.showColdOpen) {
      return buildSnapshot();
    }
    state.showColdOpen = false;
    return emitState('dismiss-cold-open');
  }

  function markCurrentEpisodeComplete() {
    if (state.status !== 'ready' || !state.activeEpisode) {
      return buildSnapshot();
    }

    const epId = state.activeEpisode.id;
    if (!state.completedEpisodeIds.includes(epId)) {
      state.completedEpisodeIds = [...state.completedEpisodeIds, epId];
    }

    const isLastEpisode = state.activeEpisodeIndex >= state.episodes.length - 1;
    if (isLastEpisode && state.completedAt === 0) {
      state.completedAt = Date.now();
    }

    state.showColdOpen = false;
    state.showEpisodeEnd = true;
    state.resumedParagraphId = null;
    updateDerivedPercent({ isBookCompleted: isLastEpisode });

    dirty = true;
    flushNow().catch((err) => {
      console.warn('[ReaderState] Episode completion flush warning:', err);
    });

    return emitState('episode-complete');
  }

  /**
   * Jump directly to another episode by `episodeId` (showing Cold Open unless
   * `showColdOpen: false` or `startAtEnd: true`).
   *
   * @param {string} episodeId
   * @param {{ startAtEnd?: boolean, showColdOpen?: boolean }} [options]
   */
  async function goToEpisode(episodeId, { startAtEnd = false, showColdOpen = true } = {}) {
    if (state.status !== 'ready' || !state.book) return buildSnapshot();
    const targetIndex = state.episodes.findIndex((ep) => ep.id === episodeId);
    if (targetIndex === -1) return buildSnapshot();

    const targetEp = state.episodes[targetIndex];
    const targetChapter =
      state.chapters.find((ch) => ch.id === targetEp.chapterId) || state.activeChapter;
    const chapterParagraphs = await loadChapterParagraphs(targetChapter.id);
    const episodeParagraphs = sliceEpisodeParagraphs(targetEp, chapterParagraphs);
    if (episodeParagraphs.length === 0) return buildSnapshot();

    const targetBeatIndex = startAtEnd ? episodeParagraphs.length - 1 : 0;
    const targetPara = episodeParagraphs[targetBeatIndex];

    state.activeEpisodeIndex = targetIndex;
    state.activeEpisode = targetEp;
    state.activeChapter = targetChapter;
    state.chapterParagraphs = chapterParagraphs;
    state.episodeParagraphs = episodeParagraphs;
    state.paragraphIndex = targetBeatIndex;
    state.paragraphId = targetPara.id;
    state.scrollOffset = 0;
    state.showColdOpen = startAtEnd ? false : Boolean(showColdOpen);
    state.showEpisodeEnd = false;
    state.resumedMidEpisode = false;
    state.resumedParagraphId = null;
    state.globalParagraphIndex = computeGlobalParagraphIndex(
      state.episodes,
      targetIndex,
      targetPara,
      targetBeatIndex
    );
    updateDerivedPercent();

    dirty = true;
    await flushNow({ force: true });
    return emitState('episode-change');
  }

  /**
   * Jump directly to any `(chapterId, paragraphId)` anchor in the current book
   * (used by internal links, TOC jumps, and "Jump to Current Spot").
   *
   * @param {{ chapterId?: string | null, paragraphId: string }} anchor
   */
  async function goToAnchor(anchor) {
    if (state.status !== 'ready' || !state.book || !anchor?.paragraphId) {
      return buildSnapshot();
    }
    const resolved = await episodeStore.resolveAnchor(state.book.id, anchor);
    if (!resolved?.episode) return buildSnapshot();

    const targetEp = resolved.episode;
    const targetIndex = state.episodes.findIndex((ep) => ep.id === targetEp.id);
    if (targetIndex === -1) return buildSnapshot();

    const targetChapter =
      state.chapters.find((ch) => ch.id === targetEp.chapterId) || state.activeChapter;
    const chapterParagraphs = await loadChapterParagraphs(targetChapter.id);
    const episodeParagraphs = sliceEpisodeParagraphs(targetEp, chapterParagraphs);
    const beatIdx = Math.max(
      0,
      episodeParagraphs.findIndex((p) => p.id === anchor.paragraphId)
    );
    const targetPara = episodeParagraphs[beatIdx] || episodeParagraphs[0];
    if (!targetPara) return buildSnapshot();

    state.activeEpisodeIndex = targetIndex;
    state.activeEpisode = targetEp;
    state.activeChapter = targetChapter;
    state.chapterParagraphs = chapterParagraphs;
    state.episodeParagraphs = episodeParagraphs;
    state.paragraphIndex = beatIdx;
    state.paragraphId = targetPara.id;
    state.scrollOffset = 0;
    state.showColdOpen = false;
    state.showEpisodeEnd = false;
    state.resumedMidEpisode = false;
    state.resumedParagraphId = null;
    state.globalParagraphIndex = computeGlobalParagraphIndex(
      state.episodes,
      targetIndex,
      targetPara,
      beatIdx
    );
    updateDerivedPercent();

    dirty = true;
    await flushNow({ force: true });
    return emitState('anchor-jump');
  }

  /**
   * Switch active reading mode (`'scroll' | 'vn' | 'listen'`) while preserving
   * the exact active `paragraphId`, `episodeId`, and `paragraphIndex`.
   *
   * @param {'scroll' | 'vn' | 'listen'} nextMode
   */
  async function setMode(nextMode) {
    if (!VALID_READER_MODES.includes(nextMode)) {
      throw new TypeError(`Invalid reader mode: ${String(nextMode)}`);
    }
    const previousMode = state.mode;
    if (nextMode === previousMode) {
      return buildSnapshot();
    }

    state.mode = nextMode;
    settings?.set?.(SETTING_KEYS.READER_MODE, nextMode).catch(() => {});

    if (state.status === 'ready' && state.book) {
      dirty = true;
      await flushNow({ force: true });
    }

    const snap = emitState('mode-change');
    events?.emit('reader:mode', { mode: nextMode, previousMode, state: snap });
    return snap;
  }

  /**
   * Reload virtual episodes after a manual split, merge, chapter reset, or book
   * regeneration — reconciling `completedEpisodeIds` by paragraph coverage
   * (Refinement #1) and re-resolving the active `paragraphId` with zero lost place.
   */
  async function reanchorAfterEpisodeEdit() {
    if (state.status !== 'ready' || !state.book) {
      return buildSnapshot();
    }

    const bookId = state.book.id;
    const previousEpisodes = state.episodes;
    const previousCompletedIds = state.completedEpisodeIds;
    const anchorParagraphId = state.paragraphId;
    const anchorChapterId = state.activeChapter?.id || null;

    const [freshBook, nextEpisodes] = await Promise.all([
      db.get(STORES.BOOKS, bookId),
      episodeStore.getBookEpisodes(bookId),
    ]);

    if (!Array.isArray(nextEpisodes) || nextEpisodes.length === 0) {
      return buildSnapshot();
    }

    const reconciledCompletedIds = reconcileCompletedEpisodeIds(
      previousEpisodes,
      previousCompletedIds,
      nextEpisodes
    );

    const resolved = await episodeStore.resolveAnchor(bookId, {
      chapterId: anchorChapterId,
      paragraphId: isValidParagraphId(anchorParagraphId) ? anchorParagraphId : null,
    });

    const nextEp = resolved?.episode || nextEpisodes[0];
    const nextEpIndex = Math.max(
      0,
      nextEpisodes.findIndex((ep) => ep.id === nextEp.id)
    );
    const nextChapter =
      state.chapters.find((ch) => ch.id === nextEp.chapterId) || state.activeChapter;
    const chapterParagraphs = await loadChapterParagraphs(nextChapter.id);
    const episodeParagraphs = sliceEpisodeParagraphs(nextEp, chapterParagraphs);

    const nextBeatIdx = Math.max(
      0,
      episodeParagraphs.findIndex((p) => p.id === anchorParagraphId)
    );
    const activePara = episodeParagraphs[nextBeatIdx] || episodeParagraphs[0];

    if (freshBook) {
      state.book = freshBook;
    }
    state.episodes = nextEpisodes;
    state.activeEpisode = nextEp;
    state.activeEpisodeIndex = nextEpIndex;
    state.activeChapter = nextChapter;
    state.chapterParagraphs = chapterParagraphs;
    state.episodeParagraphs = episodeParagraphs;
    state.paragraphIndex = nextBeatIdx;
    state.paragraphId = activePara ? activePara.id : state.paragraphId;
    state.completedEpisodeIds = reconciledCompletedIds;
    state.globalParagraphIndex = computeGlobalParagraphIndex(
      nextEpisodes,
      nextEpIndex,
      activePara,
      nextBeatIdx
    );
    updateDerivedPercent();

    dirty = true;
    await flushNow({ force: true });
    return emitState('reanchor');
  }

  function handleVisibilityChange() {
    // Guardrail #3: dirty-only synchronous flush on hide, clearing debounce timers
    if (document.visibilityState === 'hidden' && dirty) {
      flushNow().catch(() => {});
    }
  }

  function handlePageHide() {
    // Guardrail #3: dirty-only synchronous flush on unload/pagehide
    if (dirty) {
      flushNow().catch(() => {});
    }
  }

  function attachLifecycleFlush() {
    if (lifecycleAttached) return;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }
    lifecycleAttached = true;
  }

  function detachLifecycleFlush() {
    if (!lifecycleAttached) return;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHide);
    }
    lifecycleAttached = false;
  }

  async function closeBook() {
    if (dirty && state.status === 'ready') {
      await flushNow().catch(() => {});
    }
    openSeq += 1;
    clearSaveTimers();
    dirty = false;
    chapterParagraphCache.clear();
    state = {
      ...state,
      status: 'idle',
      book: null,
      chapters: [],
      episodes: [],
      activeChapter: null,
      activeEpisode: null,
      activeEpisodeIndex: -1,
      chapterParagraphs: [],
      episodeParagraphs: [],
      paragraphIndex: 0,
      paragraphId: null,
      globalParagraphIndex: 0,
      totalParagraphs: 0,
      scrollOffset: 0,
      percent: 0,
      completedEpisodeIds: [],
      completedAt: 0,
      showColdOpen: false,
      showEpisodeEnd: false,
      resumedMidEpisode: false,
      resumedParagraphId: null,
      lastError: null,
    };
    return emitState('close');
  }

  return Object.freeze({
    getState: buildSnapshot,
    getMostRecentBookId,
    openBook,
    closeBook,
    setBeat,
    nextBeat,
    prevBeat,
    dismissColdOpen,
    markCurrentEpisodeComplete,
    goToEpisode,
    goToAnchor,
    setMode,
    reanchorAfterEpisodeEdit,
    flushNow,
    attachLifecycleFlush,
    detachLifecycleFlush,
  });
}
