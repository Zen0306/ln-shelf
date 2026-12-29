/**
 * Deterministic, theme-aware typographic fallback cover generator (Phase 4).
 *
 * Used whenever a book has no extracted cover, a missing cover Blob, or a
 * corrupted image Blob. Builds strictly via `document.createElement` (never
 * `innerHTML`) and relies on CSS tokens in `src/styles/library.css` so every
 * theme (Midnight, Dusk, Sepia, Paper) maintains WCAG AA contrast.
 */

export const FALLBACK_PALETTES = Object.freeze([
  'slate',
  'indigo',
  'umber',
  'pine',
  'plum',
  'ochre',
]);

/**
 * Deterministic 32-bit FNV-1a hash for stable per-book palette selection.
 * @param {string} input
 * @returns {number}
 */
function hashString(input) {
  let hash = 0x811c9dc5;
  const text = String(input || 'ln-shelf');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Safely extract a 1–2 grapheme/codepoint monogram from a title without
 * splitting UTF-16 surrogate pairs or breaking CJK/non-Latin titles.
 * @param {string} title
 * @returns {string}
 */
function extractMonogram(title) {
  const cleaned = String(title || '').trim();
  if (!cleaned) return 'LN';

  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const firstChar = Array.from(words[0])[0] || '';
    const secondChar = Array.from(words[1])[0] || '';
    const pair = `${firstChar}${secondChar}`.trim();
    if (pair) return pair.toUpperCase();
  }

  const chars = Array.from(cleaned);
  return chars.slice(0, 2).join('').toUpperCase() || 'LN';
}

/**
 * Pure, DOM-free specification for a book's fallback cover plate.
 *
 * @param {Record<string, any>} book
 */
export function getFallbackCoverSpec(book) {
  const rawTitle = String(book?.title ?? '').trim();
  const title = rawTitle || 'Untitled Volume';
  const rawAuthor = String(book?.author ?? '').trim();
  const author = rawAuthor || 'Unknown Author';
  const rawSeries = String(book?.series ?? '').trim();
  const rawVolume = String(book?.volume ?? '').trim();

  const seed = `${String(book?.id ?? '')}|${rawSeries || title}`;
  const palette = FALLBACK_PALETTES[hashString(seed) % FALLBACK_PALETTES.length];

  let volumeBadge = '';
  if (rawVolume) {
    volumeBadge = /^vol/i.test(rawVolume) || rawVolume.startsWith('#')
      ? rawVolume
      : `Vol. ${rawVolume}`;
  }

  let seriesLine = '';
  if (rawSeries && volumeBadge) {
    seriesLine = `${rawSeries} · ${volumeBadge}`;
  } else if (rawSeries) {
    seriesLine = rawSeries;
  } else if (volumeBadge) {
    seriesLine = volumeBadge;
  }

  return Object.freeze({
    palette,
    title,
    author,
    seriesLine,
    volumeBadge,
    monogram: extractMonogram(title),
  });
}

/**
 * Build a crisp 2:3 typographic book-cover DOM element for a volume without
 * an image cover (or whose cover Blob is missing/corrupted).
 *
 * @param {Record<string, any>} book
 * @param {{ compact?: boolean }} [options]
 * @returns {HTMLDivElement}
 */
export function createFallbackCoverElement(book, { compact = false } = {}) {
  const spec = getFallbackCoverSpec(book);

  const root = document.createElement('div');
  root.className = compact ? 'fallback-cover fallback-cover--compact' : 'fallback-cover';
  root.dataset.palette = spec.palette;
  root.setAttribute('aria-hidden', 'true');

  const spine = document.createElement('span');
  spine.className = 'fallback-cover-spine';
  root.appendChild(spine);

  const inner = document.createElement('div');
  inner.className = 'fallback-cover-inner';

  if (compact) {
    const monogram = document.createElement('span');
    monogram.className = 'fallback-cover-monogram';
    monogram.textContent = spec.monogram;
    inner.appendChild(monogram);

    if (spec.volumeBadge) {
      const vol = document.createElement('span');
      vol.className = 'fallback-cover-vol';
      vol.textContent = spec.volumeBadge;
      inner.appendChild(vol);
    }
  } else {
    const topMeta = document.createElement('div');
    topMeta.className = 'fallback-cover-top';

    const label = document.createElement('span');
    label.className = 'fallback-cover-label';
    label.textContent = spec.seriesLine || 'LN SHELF';
    topMeta.appendChild(label);
    inner.appendChild(topMeta);

    const titleEl = document.createElement('span');
    titleEl.className = 'fallback-cover-title';
    titleEl.textContent = spec.title;
    inner.appendChild(titleEl);

    const rule = document.createElement('span');
    rule.className = 'fallback-cover-rule';
    inner.appendChild(rule);

    const authorEl = document.createElement('span');
    authorEl.className = 'fallback-cover-author';
    authorEl.textContent = spec.author;
    inner.appendChild(authorEl);
  }

  root.appendChild(inner);
  return root;
}
