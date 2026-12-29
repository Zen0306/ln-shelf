/**
 * Structured EPUB import & parsing error taxonomy for LN Shelf.
 */

import { StorageError } from '../db/errors.js';

export const EPUB_ERROR_CODES = Object.freeze({
  INVALID_FILE: 'EPUB_INVALID_FILE',
  CORRUPT_ARCHIVE: 'EPUB_CORRUPT_ARCHIVE',
  ARCHIVE_LIMIT_EXCEEDED: 'EPUB_ARCHIVE_LIMIT_EXCEEDED',
  PATH_TRAVERSAL: 'EPUB_PATH_TRAVERSAL',
  DRM_PROTECTED: 'EPUB_DRM_PROTECTED',
  MISSING_CONTAINER: 'EPUB_MISSING_CONTAINER',
  INVALID_OPF: 'EPUB_INVALID_OPF',
  NO_READABLE_CHAPTERS: 'EPUB_NO_READABLE_CHAPTERS',
  DUPLICATE_BOOK: 'EPUB_DUPLICATE_BOOK',
  IMPORT_CANCELED: 'EPUB_IMPORT_CANCELED',
  JSZIP_UNAVAILABLE: 'EPUB_JSZIP_UNAVAILABLE',
  PARSE_ERROR: 'EPUB_PARSE_ERROR',
});

export class EpubImportError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ userMessage?: string, recoverable?: boolean, details?: Record<string, any>, cause?: unknown }} [options]
   */
  constructor(code, message, { userMessage, recoverable = true, details = null, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'EpubImportError';
    this.code = code || EPUB_ERROR_CODES.PARSE_ERROR;
    this.userMessage = userMessage || 'Could not import this EPUB file.';
    this.recoverable = Boolean(recoverable);
    this.details = details;
  }
}

export function createCancelError(stage = 'import') {
  return new EpubImportError(
    EPUB_ERROR_CODES.IMPORT_CANCELED,
    `EPUB import canceled during ${stage}.`,
    {
      userMessage: 'EPUB import was canceled.',
      recoverable: true,
      details: { stage },
    }
  );
}

/**
 * Normalize an arbitrary thrown error into either a StorageError or EpubImportError.
 * @param {unknown} error
 * @param {string} [context]
 */
export function normalizeEpubError(error, context = '') {
  if (error instanceof EpubImportError || error instanceof StorageError) {
    return error;
  }
  if (error && typeof error === 'object' && error.name === 'AbortError') {
    return createCancelError(context || 'import');
  }
  const msg =
    error && typeof error === 'object' && 'message' in error
      ? String(error.message || '')
      : String(error || 'Unknown EPUB import error');
  const prefix = context ? `${context}: ` : '';

  if (/corrupted zip|end of central directory|not a zip|invalid signature/i.test(msg)) {
    return new EpubImportError(
      EPUB_ERROR_CODES.CORRUPT_ARCHIVE,
      `${prefix}${msg}`,
      {
        userMessage: 'This file is not a valid or complete EPUB ZIP archive.',
        recoverable: true,
        cause: error,
      }
    );
  }

  return new EpubImportError(
    EPUB_ERROR_CODES.PARSE_ERROR,
    `${prefix}${msg}`,
    {
      userMessage: 'Failed to parse this EPUB file safely.',
      recoverable: true,
      cause: error,
    }
  );
}
