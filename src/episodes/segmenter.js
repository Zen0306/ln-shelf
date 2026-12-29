/**
 * Pure Virtual Episode Segmentation Engine for LN Shelf (Phase 5).
 *
 * Non-destructive contract:
 * - Virtual episodes are lightweight reference windows (`startOrdinal..endOrdinal`
 *   and `paragraphIds[]`) pointing at immutable `STORES.PARAGRAPHS` records.
 * - Never mutates caller-supplied chapters, paragraphs, or EPUB binaries.
 * - Strictly preserves official EPUB chapter boundaries (never merges across chapters).
 * - Uses canonical ID builders from `src/core/ids.js` and validates every generated
 *   record against `validateStoreRecord(STORES.EPISODES, ...)`.
 */

import {
  createEpisodeId,
  isValidBookId,
  isValidChapterId,
  isValidParagraphId,
} from '../core/ids.js';
import { STORES, validateStoreRecord } from '../db/schema.js';
import {
  DEFAULT_EPISODE_TARGET_WORDS,
  MIN_EPISODE_TARGET_WORDS,
  MAX_EPISODE_TARGET_WORDS,
} from '../db/settings-store.js';
import { countEffectiveWords } from './duration.js';
import { buildEpisodeColdOpen } from './cold-open.js';
import { EpisodeError, EPISODE_ERROR_CODES } from './errors.js';

const SCENE_DIVIDER_RE =
  /^[*\u2022\u00b7\u2027\u25e6\u25cb\u25cf\u25c7\u25c6\u25c8\u2726\u2727\u2605\u2606\u2756\u2766\u2767\u00a7\u203b\u2020\u2021~\u301c\uff5e\-\u2013\u2014\u2015\u2500\u2501=\u2550_#/\\|\u30fb\u00d7\u2715\u2716\u25a0\u25a1\u25b2\u25b3\u25bc\u25bd\u2660\u2665\u2666\u2663\u273f\u2740\u2741\u273d\u273e\u22c6\u2217\u2042\s]+$/;

const STRONG_ORNAMENT_RE =
  /[\u25c7\u25c6\u25c8\u2726\u2727\u2605\u2606\u2756\u2766\u2767\u203b\u2042\u2022\u25cb\u25cf\u25a0\u25a1\u273f\u2740\u2741]/;

const DIALOGUE_START_RE = /^[\s]*["\u201c\u201d\u2018\u300c\u300e\u00ab\u2014\u2015]/;
const DIALOGUE_END_RE = /["\u201d\u2019\u300d\u300f\u00bb][\s]*$/;
const SHORT_DIALOGUE_MAX_WORDS = 35;
const PARAGRAPH_ORDINAL_SUFFIX_RE = /:p:(\d+)$/;

/**
 * Clamp target episode words to [300, 1500] and compute derived segmentation bounds.
 *
 * For default `targetWords = 700`:
 * - minWords: 504, maxWords: 896 (squarely in the ~500–900 word sweet spot)
 * - hardMaxWords: 1015
 * - minSceneBreakWords: 210
 * - minTailWords: 245
 *
 * @param {unknown} [targetWords]
 */
export function normalizeTargetWords(targetWords = DEFAULT_EPISODE_TARGET_WORDS) {
  const num = Number(targetWords);
  const clamped = Number.isFinite(num)
    ? Math.max(MIN_EPISODE_TARGET_WORDS, Math.min(MAX_EPISODE_TARGET_WORDS, Math.round(num)))
    : DEFAULT_EPISODE_TARGET_WORDS;

  return Object.freeze({
    targetWords: clamped,
    minWords: Math.round(clamped * 0.72),
    maxWords: Math.round(clamped * 1.28),
    hardMaxWords: Math.round(clamped * 1.45),
    minSceneBreakWords: Math.max(150, Math.round(clamped * 0.3)),
    minTailWords: Math.max(120, Math.round(clamped * 0.35)),
  });
}

/**
 * Determine whether a paragraph acts as a horizontal rule or standalone ornamental
 * scene-break divider (e.g. `<hr>`, `* * *`, `◇ ◇ ◇`, `———`, `※ ※ ※`).
 * Avoids false positives on light-novel dialogue/reaction beats like `"..."` or `?!`.
 *
 * @param {Record<string, any> | null | undefined} paragraph
 * @returns {boolean}
 */
export function isSceneBreakParagraph(paragraph) {
  if (!paragraph || typeof paragraph !== 'object') return false;
  const type = String(paragraph.type || 'paragraph').toLowerCase();
  if (type === 'hr') return true;
  if (type === 'illustration' || type === 'heading' || type === 'footnote') {
    return false;
  }

  const trimmed = String(paragraph.text ?? '').trim();
  if (!trimmed || trimmed.length > 24) return false;
  if (!SCENE_DIVIDER_RE.test(trimmed)) return false;

  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length >= 2) return true;
  return STRONG_ORNAMENT_RE.test(compact);
}

/**
 * Heuristic check for whether a paragraph is a spoken dialogue line
 * (English straight/curly quotes, Japanese 「」/『』, guillemets «», or em-dash speech).
 *
 * @param {Record<string, any> | null | undefined} paragraph
 * @returns {boolean}
 */
export function isDialogueParagraph(paragraph) {
  if (!paragraph || typeof paragraph !== 'object') return false;
  const type = String(paragraph.type || 'paragraph').toLowerCase();
  if (type === 'hr' || type === 'illustration' || type === 'heading' || type === 'footnote') {
    return false;
  }

  const trimmed = String(paragraph.text ?? '').trim();
  if (!trimmed) return false;
  if (isSceneBreakParagraph(paragraph)) return false;

  return DIALOGUE_START_RE.test(trimmed) || DIALOGUE_END_RE.test(trimmed);
}

function getOrderedParagraphs(paragraphs) {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return [];
  return [...paragraphs].sort((a, b) => {
    const ordA = Number.isInteger(a?.ordinal) ? a.ordinal : 0;
    const ordB = Number.isInteger(b?.ordinal) ? b.ordinal : 0;
    return ordA - ordB;
  });
}

function buildEpisodeTitle(chapter, localIndex, totalInChapter) {
  const base = String(chapter?.title || '').trim() || `Chapter ${(chapter?.spineIndex ?? 0) + 1}`;
  if (totalInChapter <= 1) {
    return base;
  }
  return `${base} \u2014 Episode ${localIndex + 1}`;
}

/**
 * Construct canonical, schema-validated virtual episode records for a chapter from
 * explicit `[startIdx, endIdx]` inclusive slice ranges over `paragraphs`.
 *
 * Reused both by automatic segmentation and Stage 2 manual split/merge operations.
 *
 * @param {{
 *   bookId: string,
 *   chapter: Record<string, any>,
 *   paragraphs: ReadonlyArray<Record<string, any>>,
 *   ranges: ReadonlyArray<{ startIdx: number, endIdx: number, boundaryReason?: string }>,
 *   globalIndexStart?: number,
 *   now?: number,
 *   isManual?: boolean,
 * }} params
 * @returns {Array<Record<string, any>>}
 */
export function buildEpisodesFromBoundaries({
  bookId,
  chapter,
  paragraphs,
  ranges,
  globalIndexStart = 0,
  now = Date.now(),
  isManual = false,
}) {
  if (!isValidBookId(bookId)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_BOOK_ID,
      `Invalid bookId for episode generation: ${String(bookId)}`
    );
  }
  if (!chapter || !isValidChapterId(chapter.id)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_CHAPTER_ID,
      `Invalid chapter record for episode generation: ${String(chapter?.id)}`
    );
  }

  const ordered = getOrderedParagraphs(paragraphs);
  if (ordered.length === 0) {
    if (!ranges || ranges.length === 0) return [];
    throw new EpisodeError(
      EPISODE_ERROR_CODES.NO_PARAGRAPHS,
      `Chapter "${chapter.id}" has no paragraphs to partition.`
    );
  }

  if (!Array.isArray(ranges) || ranges.length === 0) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
      `Chapter "${chapter.id}" requires at least one episode range.`
    );
  }

  const chapterIndex = Number.isInteger(chapter.spineIndex) ? chapter.spineIndex : 0;
  const chapterTitle = String(chapter.title || '').trim();
  const totalInChapter = ranges.length;
  const episodes = [];

  for (let localIndex = 0; localIndex < totalInChapter; localIndex += 1) {
    const range = ranges[localIndex];
    const startIdx = range?.startIdx;
    const endIdx = range?.endIdx;

    if (
      !Number.isInteger(startIdx) ||
      !Number.isInteger(endIdx) ||
      startIdx < 0 ||
      endIdx < startIdx ||
      endIdx >= ordered.length
    ) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Invalid slice range [${String(startIdx)}, ${String(endIdx)}] for chapter "${chapter.id}" (len=${ordered.length}).`
      );
    }

    const slice = ordered.slice(startIdx, endIdx + 1);
    const paragraphIds = [];
    const illustrationIds = [];
    let wordCount = 0;
    let charCount = 0;

    for (const para of slice) {
      paragraphIds.push(para.id);
      wordCount += countEffectiveWords(para);
      if (Number.isFinite(para.charCount) && para.charCount >= 0) {
        charCount += para.charCount;
      } else {
        charCount += String(para.text ?? '').length;
      }
      if (para.illustrationId) {
        illustrationIds.push(para.illustrationId);
      }
    }

    const first = slice[0];
    const last = slice[slice.length - 1];
    const episodeId = createEpisodeId(chapter.id, localIndex);

    const record = {
      id: episodeId,
      bookId,
      chapterId: chapter.id,
      chapterIndex,
      chapterTitle,
      localIndex,
      globalIndex: globalIndexStart + localIndex,
      title: buildEpisodeTitle(chapter, localIndex, totalInChapter),
      startOrdinal: Number.isInteger(first.ordinal) ? first.ordinal : startIdx,
      endOrdinal: Number.isInteger(last.ordinal) ? last.ordinal : endIdx,
      startParagraphId: first.id,
      endParagraphId: last.id,
      paragraphIds,
      paragraphCount: paragraphIds.length,
      wordCount,
      charCount,
      illustrationIds,
      illustrationCount: illustrationIds.length,
      hasIllustrations: illustrationIds.length > 0,
      isIllustrationOnly: wordCount === 0 && illustrationIds.length > 0,
      boundaryReason: range.boundaryReason || (isManual ? 'manual' : 'chapter'),
      isManual: Boolean(isManual),
      coldOpen: null,
      createdAt: now,
      updatedAt: now,
    };

    const prevEpisode = localIndex > 0 ? episodes[localIndex - 1] : null;
    record.coldOpen = buildEpisodeColdOpen(
      record,
      ordered,
      prevEpisode,
      prevEpisode ? ordered : null
    );

    validateStoreRecord(STORES.EPISODES, record);
    episodes.push(record);
  }

  validateEpisodePartition(chapter, ordered, episodes);
  return episodes;
}

/**
 * Precompute O(1) prefix sums and structural flags for a chapter's ordered paragraphs.
 */
function analyzeChapterParagraphs(ordered) {
  const n = ordered.length;
  const words = new Int32Array(n);
  const prefixWords = new Int32Array(n + 1);
  const isBreak = new Uint8Array(n);
  const isHeading = new Uint8Array(n);
  const isDialogue = new Uint8Array(n);
  const isFootnote = new Uint8Array(n);
  const hasFootnoteRefs = new Uint8Array(n);

  for (let i = 0; i < n; i += 1) {
    const para = ordered[i];
    const w = countEffectiveWords(para);
    words[i] = w;
    prefixWords[i + 1] = prefixWords[i] + w;

    const type = String(para?.type || 'paragraph').toLowerCase();
    if (isSceneBreakParagraph(para)) isBreak[i] = 1;
    if (type === 'heading') isHeading[i] = 1;
    if (isDialogueParagraph(para)) isDialogue[i] = 1;
    if (type === 'footnote') isFootnote[i] = 1;
    if (Array.isArray(para?.footnoteRefs) && para.footnoteRefs.length > 0) {
      hasFootnoteRefs[i] = 1;
    }
  }

  return {
    n,
    words,
    prefixWords,
    isBreak,
    isHeading,
    isDialogue,
    isFootnote,
    hasFootnoteRefs,
    rangeWords(startIdx, endIdx) {
      if (endIdx < startIdx) return 0;
      return prefixWords[endIdx + 1] - prefixWords[startIdx];
    },
  };
}

/**
 * Find the first natural scene break (`hr`/divider or interior sub-heading) within a
 * target word cap, ensuring both the closing episode and remaining chapter have at
 * least `minSceneBreakWords`.
 */
function findNaturalSceneBreak(meta, startIdx, maxCapWords, minSceneBreakWords) {
  const { n, isBreak, isHeading, rangeWords } = meta;

  for (let k = startIdx; k < n - 1; k += 1) {
    // Case A: horizontal rule / ornamental divider closes the current episode
    if (isBreak[k]) {
      // Group consecutive dividers into the closing episode
      let endIdx = k;
      while (endIdx + 1 < n - 1 && isBreak[endIdx + 1]) {
        endIdx += 1;
      }
      const beforeWords = rangeWords(startIdx, endIdx);
      const afterWords = rangeWords(endIdx + 1, n - 1);
      if (beforeWords > maxCapWords) break;
      if (beforeWords >= minSceneBreakWords && afterWords >= minSceneBreakWords) {
        return { endIdx, boundaryReason: 'scene-break' };
      }
      k = endIdx;
      continue;
    }

    // Case B: interior sub-heading starts the next episode (ignore consecutive headings)
    if (k > startIdx && isHeading[k] && !isHeading[k - 1]) {
      const beforeWords = rangeWords(startIdx, k - 1);
      const afterWords = rangeWords(k, n - 1);
      if (beforeWords > maxCapWords) break;
      if (beforeWords >= minSceneBreakWords && afterWords >= minSceneBreakWords) {
        return { endIdx: k - 1, boundaryReason: 'subheading' };
      }
    }

    if (rangeWords(startIdx, k) > maxCapWords) {
      break;
    }
  }

  return null;
}

/**
 * Score candidate paragraph boundaries inside a target window to avoid awkward splits
 * inside short dialogue exchanges, footnotes, or stranded headings.
 */
function chooseBestParagraphBoundary(meta, startIdx, bounds, options = {}) {
  const {
    n,
    words,
    isBreak,
    isHeading,
    isDialogue,
    isFootnote,
    hasFootnoteRefs,
    rangeWords,
  } = meta;

  const idealTarget = options.idealTarget ?? bounds.targetWords;
  const windowMin = options.windowMin ?? bounds.minWords;
  const windowMax = options.windowMax ?? bounds.hardMaxWords;
  const requireMinTail = options.requireMinTail ?? 0;

  const candidates = [];
  let lastBelowMin = -1;
  let firstAboveMax = -1;

  for (let endIdx = startIdx; endIdx < n - 1; endIdx += 1) {
    const cumWords = rangeWords(startIdx, endIdx);
    const tailWords = rangeWords(endIdx + 1, n - 1);

    if (cumWords < windowMin) {
      lastBelowMin = endIdx;
      continue;
    }

    if (cumWords > windowMax) {
      firstAboveMax = endIdx;
      break;
    }

    if (requireMinTail > 0 && tailWords < requireMinTail) {
      continue;
    }

    candidates.push(endIdx);
  }

  // Fallback when a single giant paragraph jumps right over [windowMin, windowMax]
  if (candidates.length === 0) {
    if (lastBelowMin >= startIdx && rangeWords(startIdx, lastBelowMin) > 0) {
      candidates.push(lastBelowMin);
    }
    if (firstAboveMax >= startIdx && firstAboveMax < n - 1) {
      candidates.push(firstAboveMax);
    }
    if (candidates.length === 0) {
      return { endIdx: startIdx, boundaryReason: 'word-target' };
    }
  }

  let bestEnd = candidates[0];
  let bestScore = Number.POSITIVE_INFINITY;
  let bestReason = 'word-target';

  for (const endIdx of candidates) {
    const cumWords = rangeWords(startIdx, endIdx);
    const tailWords = rangeWords(endIdx + 1, n - 1);
    const nextIdx = endIdx + 1;

    let score = (Math.abs(cumWords - idealTarget) / Math.max(1, idealTarget)) * 100;
    let reason = 'word-target';

    if (cumWords > bounds.maxWords) {
      score += ((cumWords - bounds.maxWords) / Math.max(1, bounds.targetWords)) * 120;
    }

    // Protect short back-and-forth dialogue exchanges
    if (isDialogue[endIdx] && isDialogue[nextIdx]) {
      const bothShort =
        words[endIdx] <= SHORT_DIALOGUE_MAX_WORDS &&
        words[nextIdx] <= SHORT_DIALOGUE_MAX_WORDS;
      score += bothShort ? 140 : 65;
    }

    // Never orphan a footnote at the start of the next episode or detach from footnoteRefs
    if (isFootnote[nextIdx]) {
      score += 250;
    }
    if (hasFootnoteRefs[endIdx]) {
      const footnoteNearby =
        isFootnote[nextIdx] || (nextIdx + 1 < n && isFootnote[nextIdx + 1]);
      if (footnoteNearby) {
        score += 220;
      }
    }

    // Never strand a heading at the very end of an episode
    if (isHeading[endIdx]) {
      score += 300;
    }

    // Avoid starting an episode with a horizontal rule / scene divider
    if (isBreak[nextIdx]) {
      score += 240;
    }

    // Never leave a zero-word tail or tiny orphan tail when avoidable
    if (tailWords === 0) {
      score += 300;
    } else if (tailWords < bounds.minTailWords) {
      score += 180;
    }

    // Subtle preference bonuses for clean structural boundaries
    if (isBreak[endIdx]) {
      score -= 30;
      reason = 'scene-break';
    } else if (isHeading[nextIdx] && !isHeading[endIdx]) {
      score -= 25;
      reason = 'subheading';
    } else if (!isDialogue[nextIdx] && !isFootnote[nextIdx] && !isBreak[nextIdx]) {
      score -= 8;
    }

    if (score < bestScore) {
      bestScore = score;
      bestEnd = endIdx;
      bestReason = reason;
    }
  }

  return { endIdx: bestEnd, boundaryReason: bestReason };
}

/**
 * Segment a single EPUB chapter into one or more non-destructive Virtual Episodes.
 *
 * @param {{
 *   bookId: string,
 *   chapter: Record<string, any>,
 *   paragraphs: ReadonlyArray<Record<string, any>>,
 *   targetWords?: number,
 *   globalIndexStart?: number,
 *   now?: number,
 * }} params
 * @returns {Array<Record<string, any>>}
 */
export function segmentChapterIntoEpisodes({
  bookId,
  chapter,
  paragraphs,
  targetWords = DEFAULT_EPISODE_TARGET_WORDS,
  globalIndexStart = 0,
  now = Date.now(),
}) {
  if (!isValidBookId(bookId)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_BOOK_ID,
      `Invalid bookId: ${String(bookId)}`
    );
  }
  if (!chapter || !isValidChapterId(chapter.id)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_CHAPTER_ID,
      `Invalid chapter: ${String(chapter?.id)}`
    );
  }

  const ordered = getOrderedParagraphs(paragraphs);
  if (ordered.length === 0) {
    return [];
  }

  const bounds = normalizeTargetWords(targetWords);
  const meta = analyzeChapterParagraphs(ordered);
  const { n, words, rangeWords } = meta;

  const ranges = [];
  let startIdx = 0;

  while (startIdx < n) {
    const remainingWords = rangeWords(startIdx, n - 1);

    // Illustration-only / zero-word chapter or tail -> single episode
    if (remainingWords === 0) {
      ranges.push({
        startIdx,
        endIdx: n - 1,
        boundaryReason: 'chapter',
      });
      break;
    }

    // Check for natural scene breaks first when there is enough prose for at least 2 scenes
    if (remainingWords >= bounds.minSceneBreakWords * 2) {
      const naturalInWindow = findNaturalSceneBreak(
        meta,
        startIdx,
        bounds.maxWords,
        bounds.minSceneBreakWords
      );
      if (naturalInWindow) {
        ranges.push({
          startIdx,
          endIdx: naturalInWindow.endIdx,
          boundaryReason: naturalInWindow.boundaryReason,
        });
        startIdx = naturalInWindow.endIdx + 1;
        continue;
      }
    }

    // Remaining chapter fits cleanly in a single episode
    if (remainingWords <= bounds.maxWords) {
      ranges.push({
        startIdx,
        endIdx: n - 1,
        boundaryReason: 'chapter',
      });
      break;
    }

    // Single oversized paragraph (>= hardMaxWords) -> isolate without mid-paragraph split
    if (words[startIdx] >= bounds.hardMaxWords) {
      let endIdx = startIdx;
      // Attach trailing zero-word blocks (e.g., illustration/hr) if nothing else follows
      if (endIdx + 1 < n && rangeWords(endIdx + 1, n - 1) === 0) {
        endIdx = n - 1;
      }
      ranges.push({
        startIdx,
        endIdx,
        boundaryReason: 'oversized-paragraph',
      });
      startIdx = endIdx + 1;
      continue;
    }

    // Check slightly extended scene break up to hardMaxWords before arbitrary mid-scene split
    if (remainingWords >= bounds.minSceneBreakWords * 2) {
      const naturalHard = findNaturalSceneBreak(
        meta,
        startIdx,
        bounds.hardMaxWords,
        bounds.minSceneBreakWords
      );
      if (naturalHard) {
        ranges.push({
          startIdx,
          endIdx: naturalHard.endIdx,
          boundaryReason: naturalHard.boundaryReason,
        });
        startIdx = naturalHard.endIdx + 1;
        continue;
      }
    }

    // Standard scored paragraph boundary selection inside [minWords, hardMaxWords]
    let pick = chooseBestParagraphBoundary(meta, startIdx, bounds);
    let tailWords = rangeWords(pick.endIdx + 1, n - 1);

    // Zero-word trailing tail (e.g. closing illustration/hr) -> absorb cleanly
    if (tailWords === 0) {
      ranges.push({
        startIdx,
        endIdx: n - 1,
        boundaryReason: 'chapter',
      });
      break;
    }

    // Anti-orphan tail balancing
    if (tailWords < bounds.minTailWords) {
      if (remainingWords <= bounds.hardMaxWords) {
        ranges.push({
          startIdx,
          endIdx: n - 1,
          boundaryReason: 'chapter',
        });
        break;
      }

      // Rebalance near the midpoint so both closing episodes feel well-paced
      const halfTarget = Math.round(remainingWords / 2);
      const balancedMin = Math.max(bounds.minTailWords, Math.round(halfTarget * 0.7));
      const balancedMax = Math.min(bounds.maxWords, Math.round(halfTarget * 1.3));
      if (balancedMin <= balancedMax) {
        pick = chooseBestParagraphBoundary(meta, startIdx, bounds, {
          idealTarget: halfTarget,
          windowMin: balancedMin,
          windowMax: balancedMax,
          requireMinTail: bounds.minTailWords,
        });
      }
    }

    ranges.push({
      startIdx,
      endIdx: pick.endIdx,
      boundaryReason: pick.boundaryReason,
    });
    startIdx = pick.endIdx + 1;
  }

  return buildEpisodesFromBoundaries({
    bookId,
    chapter,
    paragraphs: ordered,
    ranges,
    globalIndexStart,
    now,
    isManual: false,
  });
}

/**
 * Segment an entire book across all spine-ordered chapters, assigning contiguous
 * `globalIndex` values and linking cross-chapter "Previously" Cold Open excerpts.
 *
 * @param {{
 *   bookId: string,
 *   chapters: ReadonlyArray<Record<string, any>>,
 *   paragraphsByChapter: Map<string, ReadonlyArray<Record<string, any>>> | Record<string, ReadonlyArray<Record<string, any>>>,
 *   targetWords?: number,
 *   now?: number,
 * }} params
 * @returns {Array<Record<string, any>>}
 */
export function segmentBookIntoEpisodes({
  bookId,
  chapters,
  paragraphsByChapter,
  targetWords = DEFAULT_EPISODE_TARGET_WORDS,
  now = Date.now(),
}) {
  if (!isValidBookId(bookId)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_BOOK_ID,
      `Invalid bookId: ${String(bookId)}`
    );
  }

  const orderedChapters = Array.isArray(chapters)
    ? [...chapters].sort((a, b) => (a?.spineIndex ?? 0) - (b?.spineIndex ?? 0))
    : [];

  const getParagraphs = (chapterId) => {
    if (paragraphsByChapter instanceof Map) {
      return paragraphsByChapter.get(chapterId) || [];
    }
    if (paragraphsByChapter && typeof paragraphsByChapter === 'object') {
      return paragraphsByChapter[chapterId] || [];
    }
    return [];
  };

  const allEpisodes = [];
  let globalIndex = 0;
  let prevEpisode = null;
  let prevParagraphs = null;

  for (const chapter of orderedChapters) {
    const chapterParagraphs = getOrderedParagraphs(getParagraphs(chapter.id));
    if (chapterParagraphs.length === 0) continue;

    const chapterEpisodes = segmentChapterIntoEpisodes({
      bookId,
      chapter,
      paragraphs: chapterParagraphs,
      targetWords,
      globalIndexStart: globalIndex,
      now,
    });

    // Attach cross-chapter "Previously" excerpt onto the first episode of subsequent chapters
    if (chapterEpisodes.length > 0 && prevEpisode && prevParagraphs) {
      chapterEpisodes[0].coldOpen = buildEpisodeColdOpen(
        chapterEpisodes[0],
        chapterParagraphs,
        prevEpisode,
        prevParagraphs
      );
    }

    for (const ep of chapterEpisodes) {
      allEpisodes.push(ep);
    }

    globalIndex += chapterEpisodes.length;
    if (chapterEpisodes.length > 0) {
      prevEpisode = chapterEpisodes[chapterEpisodes.length - 1];
      prevParagraphs = chapterParagraphs;
    }
  }

  return allEpisodes;
}

/**
 * Strictly verify that a chapter's episodes form an exact, gap-free, overlap-free
 * partition of the chapter's ordered paragraphs with canonical schema-valid records.
 *
 * @param {Record<string, any>} chapter
 * @param {ReadonlyArray<Record<string, any>>} paragraphs
 * @param {ReadonlyArray<Record<string, any>>} chapterEpisodes
 */
export function validateEpisodePartition(chapter, paragraphs, chapterEpisodes) {
  if (!chapter || !isValidChapterId(chapter.id)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.INVALID_CHAPTER_ID,
      `Invalid chapter for partition validation: ${String(chapter?.id)}`
    );
  }
  if (!Array.isArray(chapterEpisodes)) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
      'chapterEpisodes must be an array.'
    );
  }

  const ordered = getOrderedParagraphs(paragraphs);
  if (ordered.length === 0) {
    if (chapterEpisodes.length !== 0) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Empty chapter "${chapter.id}" cannot have ${chapterEpisodes.length} episode(s).`
      );
    }
    return Object.freeze({ valid: true, episodeCount: 0, paragraphCount: 0 });
  }

  const expectedIds = ordered.map((p) => p.id);
  const seenIds = [];

  for (let i = 0; i < chapterEpisodes.length; i += 1) {
    const ep = chapterEpisodes[i];
    validateStoreRecord(STORES.EPISODES, ep);

    if (ep.chapterId !== chapter.id) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Episode "${ep.id}" belongs to "${ep.chapterId}", expected "${chapter.id}".`
      );
    }
    if (chapter.bookId && ep.bookId !== chapter.bookId) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Episode "${ep.id}" belongs to book "${ep.bookId}", expected "${chapter.bookId}".`
      );
    }
    if (ep.localIndex !== i) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Episode "${ep.id}" has localIndex ${ep.localIndex}, expected ${i}.`
      );
    }
    if (!Array.isArray(ep.paragraphIds) || ep.paragraphIds.length === 0) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Episode "${ep.id}" has no paragraphIds.`
      );
    }
    if (ep.paragraphCount !== ep.paragraphIds.length) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Episode "${ep.id}" paragraphCount mismatch (${ep.paragraphCount} vs ${ep.paragraphIds.length}).`
      );
    }
    if (
      ep.startParagraphId !== ep.paragraphIds[0] ||
      ep.endParagraphId !== ep.paragraphIds[ep.paragraphIds.length - 1]
    ) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Episode "${ep.id}" start/end paragraphId mismatch.`
      );
    }
    if (
      !Number.isInteger(ep.startOrdinal) ||
      !Number.isInteger(ep.endOrdinal) ||
      ep.startOrdinal > ep.endOrdinal
    ) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Episode "${ep.id}" has invalid ordinal range [${ep.startOrdinal}, ${ep.endOrdinal}].`
      );
    }

    for (const pid of ep.paragraphIds) {
      seenIds.push(pid);
    }
  }

  if (seenIds.length !== expectedIds.length) {
    throw new EpisodeError(
      EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
      `Partition paragraph count mismatch for "${chapter.id}": got ${seenIds.length}, expected ${expectedIds.length}.`
    );
  }

  for (let i = 0; i < expectedIds.length; i += 1) {
    if (seenIds[i] !== expectedIds[i]) {
      throw new EpisodeError(
        EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION,
        `Partition mismatch at index ${i} in "${chapter.id}": got "${seenIds[i]}", expected "${expectedIds[i]}".`
      );
    }
  }

  return Object.freeze({
    valid: true,
    episodeCount: chapterEpisodes.length,
    paragraphCount: expectedIds.length,
  });
}

/**
 * Find the virtual episode containing a specific paragraph ID or ordinal within a chapter.
 *
 * @param {ReadonlyArray<Record<string, any>>} episodes
 * @param {string | null | undefined} chapterId
 * @param {string | number | null | undefined} paragraphIdOrOrdinal
 * @returns {Record<string, any> | null}
 */
export function findEpisodeForParagraph(episodes, chapterId, paragraphIdOrOrdinal) {
  if (!Array.isArray(episodes) || episodes.length === 0) return null;

  const scoped = chapterId
    ? episodes.filter((ep) => ep?.chapterId === chapterId)
    : episodes;

  if (scoped.length === 0) return null;

  if (typeof paragraphIdOrOrdinal === 'string' && paragraphIdOrOrdinal.trim()) {
    const pid = paragraphIdOrOrdinal.trim();
    const direct = scoped.find(
      (ep) => Array.isArray(ep?.paragraphIds) && ep.paragraphIds.includes(pid)
    );
    if (direct) return direct;

    // Fallback: extract ordinal from canonical paragraphId if paragraphIds array is absent
    if (isValidParagraphId(pid)) {
      const match = pid.match(PARAGRAPH_ORDINAL_SUFFIX_RE);
      if (match) {
        const ord = Number.parseInt(match[1], 10);
        const byOrd = scoped.find(
          (ep) =>
            Number.isInteger(ep?.startOrdinal) &&
            Number.isInteger(ep?.endOrdinal) &&
            ord >= ep.startOrdinal &&
            ord <= ep.endOrdinal
        );
        if (byOrd) return byOrd;
      }
    }
    return null;
  }

  if (Number.isInteger(paragraphIdOrOrdinal) && paragraphIdOrOrdinal >= 0) {
    return (
      scoped.find(
        (ep) =>
          Number.isInteger(ep?.startOrdinal) &&
          Number.isInteger(ep?.endOrdinal) &&
          paragraphIdOrOrdinal >= ep.startOrdinal &&
          paragraphIdOrOrdinal <= ep.endOrdinal
      ) || null
    );
  }

  return null;
}

/**
 * Resolve a reading anchor (bookmark or progress record) to its containing virtual
 * episode, proving anchor stability across episode splits, merges, and regenerations.
 *
 * @param {ReadonlyArray<Record<string, any>>} episodes
 * @param {{
 *   chapterId?: string | null,
 *   paragraphId?: string | null,
 *   paragraphOrdinal?: number | null,
 *   episodeId?: string | null,
 * } | null | undefined} anchor
 * @returns {Readonly<{
 *   episode: Record<string, any> | null,
 *   matchedBy: 'paragraphId' | 'ordinal' | 'chapterFallback' | 'episodeId' | null,
 * }>}
 */
export function resolveAnchorToEpisode(episodes, anchor) {
  if (!Array.isArray(episodes) || episodes.length === 0 || !anchor) {
    return Object.freeze({ episode: null, matchedBy: null });
  }

  const chapterId = anchor.chapterId || null;

  if (typeof anchor.paragraphId === 'string' && anchor.paragraphId.trim()) {
    const byPid = findEpisodeForParagraph(episodes, chapterId, anchor.paragraphId);
    if (byPid) {
      return Object.freeze({ episode: byPid, matchedBy: 'paragraphId' });
    }
    // If chapterId was omitted or mismatched, still search across all episodes by stable paragraphId
    if (chapterId) {
      const globalPid = findEpisodeForParagraph(episodes, null, anchor.paragraphId);
      if (globalPid) {
        return Object.freeze({ episode: globalPid, matchedBy: 'paragraphId' });
      }
    }
  }

  if (Number.isInteger(anchor.paragraphOrdinal) && anchor.paragraphOrdinal >= 0 && chapterId) {
    const byOrd = findEpisodeForParagraph(episodes, chapterId, anchor.paragraphOrdinal);
    if (byOrd) {
      return Object.freeze({ episode: byOrd, matchedBy: 'ordinal' });
    }
  }

  if (chapterId) {
    const firstInChapter = episodes.find((ep) => ep?.chapterId === chapterId) || null;
    if (firstInChapter) {
      return Object.freeze({ episode: firstInChapter, matchedBy: 'chapterFallback' });
    }
  }

  if (typeof anchor.episodeId === 'string' && anchor.episodeId.trim()) {
    const byEpId = episodes.find((ep) => ep?.id === anchor.episodeId.trim()) || null;
    if (byEpId) {
      return Object.freeze({ episode: byEpId, matchedBy: 'episodeId' });
    }
  }

  return Object.freeze({ episode: null, matchedBy: null });
}
