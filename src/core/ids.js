/**
 * Canonical stable identifier builders and validators for LN Shelf.
 *
 * Hierarchy:
 * - Book:         bk_<16 lowercase hex chars derived from EPUB SHA-256>
 * - Chapter:      <bookId>:ch:<0000-padded spine index>
 * - Paragraph:    <chapterId>:p:<00000-padded ordinal>
 * - Episode:      <chapterId>:ep:<000-padded local episode index>
 * - Illustration: <bookId>:img:<0000-padded ordinal>
 * - Bookmark:     bm_<base36 timestamp>_<8 lowercase hex chars>
 */

const BOOK_ID_RE = /^bk_[0-9a-f]{16}$/;
const CHAPTER_ID_RE = /^bk_[0-9a-f]{16}:ch:\d{4,}$/;
const PARAGRAPH_ID_RE = /^bk_[0-9a-f]{16}:ch:\d{4,}:p:\d{5,}$/;
const EPISODE_ID_RE = /^bk_[0-9a-f]{16}:ch:\d{4,}:ep:\d{3,}$/;
const ILLUSTRATION_ID_RE = /^bk_[0-9a-f]{16}:img:\d{4,}$/;
const BOOKMARK_ID_RE = /^bm_[0-9a-z]+_[0-9a-f]{8}$/;

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer.`);
  }
}

export function createBookIdFromHash(sha256Hex) {
  const normalized = String(sha256Hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{16,}$/.test(normalized)) {
    throw new TypeError('sha256Hex must contain at least 16 hexadecimal characters.');
  }
  return `bk_${normalized.slice(0, 16)}`;
}

export function createChapterId(bookId, spineIndex) {
  if (!isValidBookId(bookId)) {
    throw new TypeError(`Invalid bookId: ${bookId}`);
  }
  assertNonNegativeInteger(spineIndex, 'spineIndex');
  return `${bookId}:ch:${String(spineIndex).padStart(4, '0')}`;
}

export function createParagraphId(chapterId, ordinal) {
  if (!isValidChapterId(chapterId)) {
    throw new TypeError(`Invalid chapterId: ${chapterId}`);
  }
  assertNonNegativeInteger(ordinal, 'ordinal');
  return `${chapterId}:p:${String(ordinal).padStart(5, '0')}`;
}

export function createEpisodeId(chapterId, episodeIndex) {
  if (!isValidChapterId(chapterId)) {
    throw new TypeError(`Invalid chapterId: ${chapterId}`);
  }
  assertNonNegativeInteger(episodeIndex, 'episodeIndex');
  return `${chapterId}:ep:${String(episodeIndex).padStart(3, '0')}`;
}

export function createIllustrationId(bookId, ordinal) {
  if (!isValidBookId(bookId)) {
    throw new TypeError(`Invalid bookId: ${bookId}`);
  }
  assertNonNegativeInteger(ordinal, 'ordinal');
  return `${bookId}:img:${String(ordinal).padStart(4, '0')}`;
}

export function createBookmarkId() {
  const timePart = Date.now().toString(36);
  const bytes = new Uint8Array(4);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const randHex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `bm_${timePart}_${randHex}`;
}

export function isValidBookId(id) {
  return typeof id === 'string' && BOOK_ID_RE.test(id);
}

export function isValidChapterId(id) {
  return typeof id === 'string' && CHAPTER_ID_RE.test(id);
}

export function isValidParagraphId(id) {
  return typeof id === 'string' && PARAGRAPH_ID_RE.test(id);
}

export function isValidEpisodeId(id) {
  return typeof id === 'string' && EPISODE_ID_RE.test(id);
}

export function isValidIllustrationId(id) {
  return typeof id === 'string' && ILLUSTRATION_ID_RE.test(id);
}

export function isValidBookmarkId(id) {
  return typeof id === 'string' && BOOKMARK_ID_RE.test(id);
}
