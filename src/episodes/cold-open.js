/**
 * Spoiler-safe deterministic "Cold Open" extractors for Virtual Episodes (Phase 5).
 *
 * Contract:
 * - Pure, synchronous, read-only functions that never mutate input records.
 * - "Previously": strictly reads the closing 1–2 narrative/dialogue lines of the
 *   preceding episode (same chapter or immediately preceding chapter), skipping
 *   non-prose blocks (`hr`, `illustration`, `footnote`, standalone scene dividers).
 * - "Up Next": strictly inspects only the opening blocks of the episode (never
 *   peeking deep into the episode body to avoid spoilers), and reports illustration
 *   presence/count strictly from `illustrationCount` / `illustrationId` references
 *   without ever accessing `STORES.ILLUSTRATIONS` Blobs, alt text, or captions.
 */

const DEFAULT_PREVIOUSLY_MAX_CHARS = 200;
const DEFAULT_UP_NEXT_MAX_CHARS = 160;
const MAX_SCENE_HEADING_CHARS = 80;
const SHORT_CLOSING_LINE_CHARS = 45;
const MAX_UP_NEXT_SCAN_BLOCKS = 6;
const MAX_UP_NEXT_SUBSTANTIVE_BLOCKS = 3;

const SCENE_DIVIDER_RE =
  /^[*\u2022\u00b7\u2027\u25e6\u25cb\u25cf\u25c7\u25c6\u25c8\u2726\u2727\u2605\u2606\u2756\u2766\u2767\u00a7\u203b\u2020\u2021~\u301c\uff5e\-\u2013\u2014\u2015\u2500\u2501=\u2550_#/\\|\u30fb\u00d7\u2715\u2716\u25a0\u25a1\u25b2\u25b3\u25bc\u25bd\u2660\u2665\u2666\u2663\u273f\u2740\u2741\u273d\u273e\u22c6\u2217\u2042\s]+$/;

const STRONG_ORNAMENT_RE =
  /[\u25c7\u25c6\u25c8\u2726\u2727\u2605\u2606\u2756\u2766\u2767\u203b\u2042\u2022\u25cb\u25cf\u25a0\u25a1\u273f\u2740\u2741]/;

const SENTENCE_END_CHARS = new Set(['.', '!', '?', '\u3002', '\uff01', '\uff1f', '\u300d', '\u300f', '\u201d']);

function normalizeText(raw) {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isStandaloneDividerText(text) {
  const trimmed = normalizeText(text);
  if (!trimmed || trimmed.length > 24) return false;
  if (!SCENE_DIVIDER_RE.test(trimmed)) return false;
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length >= 2) return true;
  return STRONG_ORNAMENT_RE.test(compact);
}

function isNonProseBlock(paragraph) {
  if (!paragraph || typeof paragraph !== 'object') return true;
  const type = String(paragraph.type || 'paragraph').toLowerCase();
  if (type === 'hr' || type === 'illustration' || type === 'footnote') {
    return true;
  }
  const text = normalizeText(paragraph.text);
  if (!text) return true;
  if (type !== 'heading' && isStandaloneDividerText(text)) {
    return true;
  }
  return false;
}

/**
 * Split normalized text into sentences preserving both Latin and CJK punctuation.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitSentences(text) {
  const normalized = normalizeText(text);
  if (!normalized) return [];

  const sentences = [];
  let start = 0;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    const isLatinEnd = ch === '.' || ch === '!' || ch === '?';
    const isCjkEnd = ch === '\u3002' || ch === '\uff01' || ch === '\uff1f';

    if (!isLatinEnd && !isCjkEnd) continue;

    // Consume repeated punctuation (e.g., "...", "?!") and closing quotes/brackets
    let end = i;
    while (
      end + 1 < normalized.length &&
      /[.!?'"\u201d\u2019\u300d\u300f)\]\u3002\uff01\uff1f]/.test(normalized[end + 1])
    ) {
      end += 1;
    }

    const nextChar = normalized[end + 1];
    // For Latin '.', require end-of-string or following space so abbreviations/decimals stay intact
    if (isLatinEnd && ch === '.' && nextChar && !/\s/.test(nextChar)) {
      i = end;
      continue;
    }

    const piece = normalized.slice(start, end + 1).trim();
    if (piece) {
      sentences.push(piece);
    }
    start = end + 1;
    while (start < normalized.length && /\s/.test(normalized[start])) {
      start += 1;
    }
    i = Math.max(end, start - 1);
  }

  if (start < normalized.length) {
    const tail = normalized.slice(start).trim();
    if (tail) {
      sentences.push(tail);
    }
  }

  return sentences;
}

/**
 * Trim text from the start to at most `maxChars` Unicode code points, respecting
 * sentence or word boundaries cleanly.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function trimHead(text, maxChars) {
  const normalized = normalizeText(text);
  if (!normalized) return '';
  const limit = Math.max(20, Math.floor(maxChars));
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;

  // Try keeping complete leading sentence(s) if they fit comfortably
  const sentences = splitSentences(normalized);
  if (sentences.length > 1) {
    let acc = '';
    for (const sentence of sentences) {
      const candidate = acc ? `${acc} ${sentence}` : sentence;
      if (Array.from(candidate).length <= limit) {
        acc = candidate;
      } else {
        break;
      }
    }
    if (acc && Array.from(acc).length >= Math.floor(limit * 0.45)) {
      return acc;
    }
  }

  const budget = limit - 1;
  const rawSlice = chars.slice(0, budget).join('');

  // Prefer ending cleanly at a sentence boundary in the upper portion
  for (let i = rawSlice.length - 1; i >= Math.floor(rawSlice.length * 0.55); i -= 1) {
    if (SENTENCE_END_CHARS.has(rawSlice[i])) {
      return rawSlice.slice(0, i + 1).trim();
    }
  }

  // Otherwise trim back to last whitespace (for spaced scripts) within reasonable distance
  const lastSpace = rawSlice.lastIndexOf(' ');
  const cut =
    lastSpace >= Math.floor(rawSlice.length * 0.6)
      ? rawSlice.slice(0, lastSpace)
      : rawSlice;

  const cleaned = cut.replace(/[,;:\-\u2014(\[\u300c\u300e\s]+$/u, '').trim();
  return `${cleaned || rawSlice.trim()}\u2026`;
}

/**
 * Trim text from the end (keeping the closing words/sentences) to at most `maxChars`
 * Unicode code points, suitable for "Previously" cliffhanger recaps.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function trimTail(text, maxChars) {
  const normalized = normalizeText(text);
  if (!normalized) return '';
  const limit = Math.max(20, Math.floor(maxChars));
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;

  // Prefer keeping complete trailing sentence(s) that fit within maxChars
  const sentences = splitSentences(normalized);
  if (sentences.length > 1) {
    let acc = '';
    for (let i = sentences.length - 1; i >= 0; i -= 1) {
      const candidate = acc ? `${sentences[i]} ${acc}` : sentences[i];
      if (Array.from(candidate).length <= limit) {
        acc = candidate;
      } else {
        break;
      }
    }
    if (acc) {
      return acc;
    }
  }

  // Single long sentence: take trailing slice cleanly at a word boundary
  const budget = limit - 1;
  const rawTail = chars.slice(chars.length - budget).join('');
  const firstSpace = rawTail.indexOf(' ');
  const cut =
    firstSpace > 0 && firstSpace <= Math.floor(rawTail.length * 0.35)
      ? rawTail.slice(firstSpace + 1)
      : rawTail;

  const cleaned = cut.replace(/^[,;:\-\u2014)\]\u300d\u300f\s]+/u, '').trim();
  return `\u2026${cleaned || rawTail.trim()}`;
}

/**
 * Slice the ordered paragraphs belonging to an episode without mutating inputs.
 *
 * @param {Record<string, any>} episode
 * @param {ReadonlyArray<Record<string, any>>} chapterParagraphs
 * @returns {Array<Record<string, any>>}
 */
function sliceEpisodeParagraphs(episode, chapterParagraphs) {
  if (!episode || !Array.isArray(chapterParagraphs) || chapterParagraphs.length === 0) {
    return [];
  }

  const startOrd = Number.isInteger(episode.startOrdinal) ? episode.startOrdinal : 0;
  const endOrd = Number.isInteger(episode.endOrdinal)
    ? episode.endOrdinal
    : chapterParagraphs.length - 1;

  if (endOrd < startOrd) return [];

  const result = [];
  for (let i = 0; i < chapterParagraphs.length; i += 1) {
    const para = chapterParagraphs[i];
    if (!para) continue;
    const ord = Number.isInteger(para.ordinal) ? para.ordinal : i;
    if (ord >= startOrd && ord <= endOrd) {
      result.push(para);
    }
  }

  result.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  return result;
}

/**
 * Extract a spoiler-safe "Previously" recap excerpt strictly from the end of the
 * immediately preceding episode (same chapter or prior chapter).
 *
 * @param {Record<string, any> | null | undefined} prevEpisode
 * @param {ReadonlyArray<Record<string, any>> | null | undefined} prevChapterParagraphs
 * @param {{ maxChars?: number }} [options]
 * @returns {Readonly<{
 *   text: string,
 *   sourceEpisodeId: string,
 *   sourceChapterId: string,
 *   sourceChapterTitle: string,
 * }> | null}
 */
export function extractPreviouslyExcerpt(
  prevEpisode,
  prevChapterParagraphs,
  { maxChars = DEFAULT_PREVIOUSLY_MAX_CHARS } = {}
) {
  if (!prevEpisode || !Array.isArray(prevChapterParagraphs) || prevChapterParagraphs.length === 0) {
    return null;
  }

  const slice = sliceEpisodeParagraphs(prevEpisode, prevChapterParagraphs);
  if (slice.length === 0) return null;

  let closingPrimary = null;
  let closingPrimaryIndex = -1;

  // Walk backward from endOrdinal to startOrdinal, preferring prose/dialogue over headings
  for (let i = slice.length - 1; i >= 0; i -= 1) {
    const para = slice[i];
    if (isNonProseBlock(para)) continue;
    const type = String(para.type || 'paragraph').toLowerCase();
    if (type === 'heading') continue;
    closingPrimary = normalizeText(para.text);
    closingPrimaryIndex = i;
    break;
  }

  // Fallback to a closing heading only if no prose existed at all
  if (!closingPrimary) {
    for (let i = slice.length - 1; i >= 0; i -= 1) {
      const para = slice[i];
      if (isNonProseBlock(para)) continue;
      closingPrimary = normalizeText(para.text);
      closingPrimaryIndex = i;
      break;
    }
  }

  if (!closingPrimary) return null;

  let combined = closingPrimary;

  // If final line is a brief punchy line (< 45 chars), pull one preceding prose line for context
  if (Array.from(closingPrimary).length < SHORT_CLOSING_LINE_CHARS && closingPrimaryIndex > 0) {
    for (let i = closingPrimaryIndex - 1; i >= 0; i -= 1) {
      const para = slice[i];
      if (isNonProseBlock(para)) continue;
      const type = String(para.type || 'paragraph').toLowerCase();
      if (type === 'heading') break;
      const priorText = normalizeText(para.text);
      if (priorText) {
        combined = `${priorText} ${closingPrimary}`;
        break;
      }
    }
  }

  const excerptText = trimTail(combined, maxChars);
  if (!excerptText) return null;

  return Object.freeze({
    text: excerptText,
    sourceEpisodeId: String(prevEpisode.id || ''),
    sourceChapterId: String(prevEpisode.chapterId || ''),
    sourceChapterTitle: String(prevEpisode.chapterTitle || ''),
  });
}

/**
 * Extract a spoiler-safe "Up Next" opening hook strictly from the opening blocks of
 * an episode, plus illustration count/indicator without exposing image data or captions.
 *
 * @param {Record<string, any>} episode
 * @param {ReadonlyArray<Record<string, any>>} chapterParagraphs
 * @param {{ maxChars?: number }} [options]
 * @returns {Readonly<{
 *   sceneHeading: string | null,
 *   openingLine: string,
 *   hasIllustrations: boolean,
 *   illustrationCount: number,
 * }>}
 */
export function extractUpNextHook(
  episode,
  chapterParagraphs,
  { maxChars = DEFAULT_UP_NEXT_MAX_CHARS } = {}
) {
  const slice = sliceEpisodeParagraphs(episode, chapterParagraphs);

  let illustrationCount = 0;
  if (Number.isInteger(episode?.illustrationCount) && episode.illustrationCount >= 0) {
    illustrationCount = episode.illustrationCount;
  } else {
    for (const para of slice) {
      if (para?.illustrationId) {
        illustrationCount += 1;
      }
    }
  }

  const hasIllustrations = illustrationCount > 0;

  let sceneHeading = null;
  let openingLine = '';

  const maxScan = Math.min(slice.length, MAX_UP_NEXT_SCAN_BLOCKS);
  let substantiveSeen = 0;

  for (let i = 0; i < maxScan && substantiveSeen < MAX_UP_NEXT_SUBSTANTIVE_BLOCKS; i += 1) {
    const para = slice[i];
    if (isNonProseBlock(para)) continue;

    const type = String(para.type || 'paragraph').toLowerCase();
    const text = normalizeText(para.text);
    if (!text) continue;

    substantiveSeen += 1;

    if (type === 'heading') {
      if (!sceneHeading) {
        sceneHeading = trimHead(text, MAX_SCENE_HEADING_CHARS);
      }
      continue;
    }

    // Strictly take the first prose/dialogue opening block; never look further into the episode
    const sentences = splitSentences(text);
    const hookCandidate =
      sentences.length > 0 && Array.from(sentences[0]).length >= 35
        ? sentences[0]
        : text;
    openingLine = trimHead(hookCandidate, maxChars);
    break;
  }

  // Illustration-only episodes explicitly never leak image alt/caption/href/blob as openingLine
  if (episode?.isIllustrationOnly && !openingLine) {
    openingLine = '';
  }

  return Object.freeze({
    sceneHeading,
    openingLine,
    hasIllustrations,
    illustrationCount,
  });
}

/**
 * Build the combined spoiler-safe Cold Open object for an episode.
 *
 * @param {Record<string, any>} episode
 * @param {ReadonlyArray<Record<string, any>>} chapterParagraphs
 * @param {Record<string, any> | null} [prevEpisode]
 * @param {ReadonlyArray<Record<string, any>> | null} [prevChapterParagraphs]
 * @param {{ previouslyMaxChars?: number, upNextMaxChars?: number }} [options]
 * @returns {Readonly<{
 *   previously: ReturnType<typeof extractPreviouslyExcerpt>,
 *   upNext: ReturnType<typeof extractUpNextHook>,
 * }>}
 */
export function buildEpisodeColdOpen(
  episode,
  chapterParagraphs,
  prevEpisode = null,
  prevChapterParagraphs = null,
  options = {}
) {
  const previously = extractPreviouslyExcerpt(prevEpisode, prevChapterParagraphs, {
    maxChars: options.previouslyMaxChars ?? DEFAULT_PREVIOUSLY_MAX_CHARS,
  });

  const upNext = extractUpNextHook(episode, chapterParagraphs, {
    maxChars: options.upNextMaxChars ?? DEFAULT_UP_NEXT_MAX_CHARS,
  });

  return Object.freeze({
    previously,
    upNext,
  });
}
