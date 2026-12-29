/**
 * Pure reading-word and duration estimation utilities for Virtual Episodes (Phase 5).
 *
 * - Latin + CJK mixed-script aware without mutating stored `paragraphs` records.
 * - Non-prose blocks (`hr`, `illustration`) count as 0 reading words so
 *   illustration-only chapters/frontispieces cleanly report `wordCount: 0`.
 * - Configurable reading speed (default 220 WPM, valid integer range 100–600).
 */

import {
  DEFAULT_READING_WPM,
  MIN_READING_WPM,
  MAX_READING_WPM,
} from '../db/settings-store.js';

// Hiragana, Katakana, CJK Unified Ideographs (+ Extension A / Compatibility), Hangul syllables
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

/**
 * Clamp and normalize reading speed (words per minute) safely.
 *
 * @param {unknown} wpm
 * @returns {number}
 */
export function normalizeReadingWpm(wpm = DEFAULT_READING_WPM) {
  const num = Number(wpm);
  if (!Number.isFinite(num)) return DEFAULT_READING_WPM;
  const rounded = Math.round(num);
  return Math.max(MIN_READING_WPM, Math.min(MAX_READING_WPM, rounded));
}

/**
 * Estimate effective reading words for a paragraph record or raw string.
 * Combines Latin whitespace-delimited words with CJK character conversion
 * (~2 CJK characters per reading word) without modifying input objects.
 *
 * @param {string | Record<string, any> | null | undefined} paragraphOrText
 * @returns {number}
 */
export function countEffectiveWords(paragraphOrText) {
  if (!paragraphOrText) return 0;

  let text;
  if (typeof paragraphOrText === 'object') {
    const type = String(paragraphOrText.type || '').toLowerCase();
    if (type === 'hr' || type === 'illustration') {
      return 0;
    }
    text = String(paragraphOrText.text ?? '');
  } else {
    text = String(paragraphOrText);
  }

  const trimmed = text.trim();
  if (!trimmed) return 0;

  const cjkMatches = trimmed.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const cjkWords = cjkCount > 0 ? Math.ceil(cjkCount / 2) : 0;

  const nonCjk = cjkCount > 0 ? trimmed.replace(CJK_CHAR_RE, ' ') : trimmed;
  // Strip pure standalone punctuation tokens while keeping words containing letters/digits
  const latinTokens = nonCjk
    .split(/\s+/)
    .filter((token) => /[0-9A-Za-z\u00c0-\u024f\u0400-\u04ff]/.test(token));

  return latinTokens.length + cjkWords;
}

/**
 * Compute estimated reading duration in seconds from an effective word count.
 *
 * @param {number} wordCount
 * @param {number} [wpm]
 * @returns {number}
 */
export function estimateDurationSeconds(wordCount, wpm = DEFAULT_READING_WPM) {
  const safeWords = Number.isFinite(wordCount) && wordCount > 0 ? wordCount : 0;
  if (safeWords === 0) return 0;
  const safeWpm = normalizeReadingWpm(wpm);
  return Math.max(1, Math.ceil((safeWords / safeWpm) * 60));
}

/**
 * Format a duration in seconds as a concise reader-friendly label.
 *
 * @param {number} seconds
 * @param {{ isIllustrationOnly?: boolean }} [options]
 * @returns {string}
 */
export function formatDurationLabel(seconds, { isIllustrationOnly = false } = {}) {
  const safeSec = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  if (isIllustrationOnly && safeSec === 0) {
    return 'Illustration';
  }
  if (safeSec === 0) {
    return '0 min';
  }
  if (safeSec < 60) {
    return '< 1 min';
  }

  const totalMinutes = Math.max(1, Math.round(safeSec / 60));
  if (totalMinutes < 60) {
    return `${totalMinutes} min`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (remMinutes === 0) {
    return `${hours} hr`;
  }
  return `${hours} hr ${remMinutes} min`;
}

/**
 * Estimate total reading duration for a single episode record.
 *
 * @param {Record<string, any> | null | undefined} episode
 * @param {number} [wpm]
 */
export function estimateEpisodeDuration(episode, wpm = DEFAULT_READING_WPM) {
  const safeWpm = normalizeReadingWpm(wpm);
  const words =
    Number.isFinite(episode?.wordCount) && episode.wordCount > 0 ? episode.wordCount : 0;
  const isIllustrationOnly = Boolean(episode?.isIllustrationOnly && words === 0);
  const seconds = estimateDurationSeconds(words, safeWpm);
  const minutes = seconds === 0 ? 0 : Math.round((seconds / 60) * 10) / 10;

  return Object.freeze({
    words,
    seconds,
    minutes,
    formatted: formatDurationLabel(seconds, { isIllustrationOnly }),
    wpm: safeWpm,
  });
}

/**
 * Estimate remaining reading duration inside an episode starting from any
 * `currentParagraphId` (pure and read-only).
 *
 * Behavior when `currentParagraphId` is outside the episode slice:
 * - Missing / null / precedes `episode.startOrdinal` -> full episode remaining duration.
 * - After `episode.endOrdinal` -> 0 remaining words / 0 seconds.
 *
 * @param {Record<string, any>} episode
 * @param {ReadonlyArray<Record<string, any>>} chapterParagraphs Paragraphs of `episode.chapterId` ordered by `ordinal`
 * @param {string | null | undefined} currentParagraphId
 * @param {number} [wpm]
 * @param {{ includeCurrent?: boolean }} [options]
 */
export function estimateRemainingEpisodeDuration(
  episode,
  chapterParagraphs,
  currentParagraphId,
  wpm = DEFAULT_READING_WPM,
  { includeCurrent = true } = {}
) {
  const safeWpm = normalizeReadingWpm(wpm);
  if (!episode || !Array.isArray(chapterParagraphs) || chapterParagraphs.length === 0) {
    return estimateEpisodeDuration(episode, safeWpm);
  }

  const startOrd = Number.isInteger(episode.startOrdinal) ? episode.startOrdinal : 0;
  const endOrd = Number.isInteger(episode.endOrdinal)
    ? Math.min(chapterParagraphs.length - 1, episode.endOrdinal)
    : chapterParagraphs.length - 1;

  if (endOrd < startOrd) {
    return Object.freeze({
      words: 0,
      seconds: 0,
      minutes: 0,
      remainingParagraphs: 0,
      formatted: formatDurationLabel(0, { isIllustrationOnly: Boolean(episode.isIllustrationOnly) }),
      wpm: safeWpm,
    });
  }

  let effectiveStartOrd = startOrd;

  if (typeof currentParagraphId === 'string' && currentParagraphId.trim()) {
    const target = currentParagraphId.trim();
    const matchIndex = chapterParagraphs.findIndex((p) => p?.id === target);
    if (matchIndex !== -1) {
      const matchedOrd = Number.isInteger(chapterParagraphs[matchIndex].ordinal)
        ? chapterParagraphs[matchIndex].ordinal
        : matchIndex;
      if (matchedOrd > endOrd) {
        effectiveStartOrd = endOrd + 1;
      } else if (matchedOrd >= startOrd) {
        effectiveStartOrd = includeCurrent ? matchedOrd : matchedOrd + 1;
      }
    }
  }

  let remainingWords = 0;
  let remainingParagraphs = 0;

  for (let i = 0; i < chapterParagraphs.length; i += 1) {
    const para = chapterParagraphs[i];
    const ord = Number.isInteger(para?.ordinal) ? para.ordinal : i;
    if (ord < effectiveStartOrd || ord > endOrd) continue;
    remainingParagraphs += 1;
    remainingWords += countEffectiveWords(para);
  }

  const isIllustrationOnly = Boolean(episode.isIllustrationOnly && remainingWords === 0);
  const seconds = estimateDurationSeconds(remainingWords, safeWpm);
  const minutes = seconds === 0 ? 0 : Math.round((seconds / 60) * 10) / 10;

  return Object.freeze({
    words: remainingWords,
    seconds,
    minutes,
    remainingParagraphs,
    formatted: formatDurationLabel(seconds, { isIllustrationOnly }),
    wpm: safeWpm,
  });
}

/**
 * Aggregate reading duration statistics across all virtual episodes of a book.
 *
 * @param {ReadonlyArray<Record<string, any>>} episodes
 * @param {number} [wpm]
 */
export function estimateBookReadingStats(episodes, wpm = DEFAULT_READING_WPM) {
  const safeWpm = normalizeReadingWpm(wpm);
  const list = Array.isArray(episodes) ? episodes : [];
  let totalWords = 0;
  let totalIllustrations = 0;

  for (const ep of list) {
    if (Number.isFinite(ep?.wordCount) && ep.wordCount > 0) {
      totalWords += ep.wordCount;
    }
    if (Number.isFinite(ep?.illustrationCount) && ep.illustrationCount > 0) {
      totalIllustrations += ep.illustrationCount;
    }
  }

  const totalSeconds = estimateDurationSeconds(totalWords, safeWpm);
  const totalMinutes = totalSeconds === 0 ? 0 : Math.round((totalSeconds / 60) * 10) / 10;

  return Object.freeze({
    episodeCount: list.length,
    totalWords,
    totalIllustrations,
    totalSeconds,
    totalMinutes,
    formatted: formatDurationLabel(totalSeconds, {
      isIllustrationOnly: totalWords === 0 && totalIllustrations > 0,
    }),
    wpm: safeWpm,
  });
}
