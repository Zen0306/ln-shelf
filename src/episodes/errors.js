/**
 * Structured error taxonomy for the Virtual Episode Engine (Phase 5).
 * Mirrors `StorageError` (Phase 2) and `EpubImportError` (Phase 3) conventions.
 */

export const EPISODE_ERROR_CODES = Object.freeze({
  INVALID_BOOK_ID: 'EPISODE_INVALID_BOOK_ID',
  INVALID_CHAPTER_ID: 'EPISODE_INVALID_CHAPTER_ID',
  INVALID_EPISODE_ID: 'EPISODE_INVALID_EPISODE_ID',
  INVALID_PARAGRAPH_ID: 'EPISODE_INVALID_PARAGRAPH_ID',
  INVALID_SPLIT_POINT: 'EPISODE_INVALID_SPLIT_POINT',
  CROSS_CHAPTER_MERGE: 'EPISODE_CROSS_CHAPTER_MERGE',
  NON_ADJACENT_MERGE: 'EPISODE_NON_ADJACENT_MERGE',
  BOOK_NOT_FOUND: 'EPISODE_BOOK_NOT_FOUND',
  CHAPTER_NOT_FOUND: 'EPISODE_CHAPTER_NOT_FOUND',
  EPISODE_NOT_FOUND: 'EPISODE_EPISODE_NOT_FOUND',
  NO_PARAGRAPHS: 'EPISODE_NO_PARAGRAPHS',
  SEGMENTATION_INVARIANT_VIOLATION: 'EPISODE_SEGMENTATION_INVARIANT_VIOLATION',
});

export class EpisodeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{
   *   userMessage?: string,
   *   recoverable?: boolean,
   *   details?: Record<string, any> | null,
   *   cause?: unknown,
   * }} [options]
   */
  constructor(
    code,
    message,
    { userMessage = '', recoverable = true, details = null, cause = undefined } = {}
  ) {
    super(message);
    this.name = 'EpisodeError';
    this.code = code || EPISODE_ERROR_CODES.SEGMENTATION_INVARIANT_VIOLATION;
    this.userMessage = userMessage || message;
    this.recoverable = Boolean(recoverable);
    this.details = details;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}
