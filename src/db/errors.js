/**
 * Normalized IndexedDB and storage error taxonomy for LN Shelf.
 */

export const STORAGE_ERROR_CODES = Object.freeze({
  UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  QUOTA_EXCEEDED: 'STORAGE_QUOTA_EXCEEDED',
  CONSTRAINT_VIOLATION: 'DB_CONSTRAINT_VIOLATION',
  VERSION_CONFLICT: 'DB_VERSION_CONFLICT',
  CONNECTION_CLOSED: 'DB_CONNECTION_CLOSED',
  TRANSACTION_ABORTED: 'DB_TRANSACTION_ABORTED',
  TRANSACTION_ASYNC_MISUSE: 'DB_TRANSACTION_ASYNC_MISUSE',
  BLOCKED: 'DB_BLOCKED',
  MIGRATION_FAILED: 'DB_MIGRATION_FAILED',
  INVALID_RECORD: 'DB_INVALID_RECORD',
  UNKNOWN_STORE: 'DB_UNKNOWN_STORE',
  UNKNOWN: 'STORAGE_UNKNOWN_ERROR',
});

export class StorageError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ userMessage?: string, recoverable?: boolean, cause?: unknown }} [options]
   */
  constructor(code, message, { userMessage, recoverable = true, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'StorageError';
    this.code = code || STORAGE_ERROR_CODES.UNKNOWN;
    this.userMessage = userMessage || 'Local storage encountered an unexpected error.';
    this.recoverable = Boolean(recoverable);
  }
}

/**
 * Translate a native DOMException or Error into a normalized StorageError.
 * @param {unknown} error
 * @param {string} [context]
 * @returns {StorageError}
 */
export function normalizeStorageError(error, context = '') {
  if (error instanceof StorageError) {
    return error;
  }

  const errName = error && typeof error === 'object' ? String(error.name || '') : '';
  const errMsg = error && typeof error === 'object' && 'message' in error
    ? String(error.message || '')
    : String(error || 'Unknown storage error');
  const prefix = context ? `${context}: ` : '';

  switch (errName) {
    case 'QuotaExceededError':
      return new StorageError(
        STORAGE_ERROR_CODES.QUOTA_EXCEEDED,
        `${prefix}${errMsg || 'Storage quota exceeded'}`,
        {
          userMessage:
            'Browser storage quota is full. Free space or remove unused books before saving more data.',
          recoverable: true,
          cause: error,
        }
      );

    case 'ConstraintError':
      return new StorageError(
        STORAGE_ERROR_CODES.CONSTRAINT_VIOLATION,
        `${prefix}${errMsg || 'Unique constraint violated'}`,
        {
          userMessage: 'This record already exists in local storage.',
          recoverable: true,
          cause: error,
        }
      );

    case 'VersionError':
      return new StorageError(
        STORAGE_ERROR_CODES.VERSION_CONFLICT,
        `${prefix}${errMsg || 'Database version conflict'}`,
        {
          userMessage:
            'A newer database version already exists in this browser. Reload LN Shelf to use the latest version.',
          recoverable: false,
          cause: error,
        }
      );

    case 'InvalidStateError':
    case 'TransactionInactiveError':
      return new StorageError(
        STORAGE_ERROR_CODES.CONNECTION_CLOSED,
        `${prefix}${errMsg || 'Database connection or transaction became inactive'}`,
        {
          userMessage: 'The local database connection closed unexpectedly. Please retry.',
          recoverable: true,
          cause: error,
        }
      );

    case 'AbortError':
      return new StorageError(
        STORAGE_ERROR_CODES.TRANSACTION_ABORTED,
        `${prefix}${errMsg || 'Transaction aborted'}`,
        {
          userMessage: 'The storage operation was canceled and rolled back safely.',
          recoverable: true,
          cause: error,
        }
      );

    case 'SecurityError':
    case 'NotAllowedError':
      return new StorageError(
        STORAGE_ERROR_CODES.UNAVAILABLE,
        `${prefix}${errMsg || 'IndexedDB access denied by browser policy'}`,
        {
          userMessage:
            'Browser storage is disabled or restricted in this window. Running in temporary in-memory mode.',
          recoverable: false,
          cause: error,
        }
      );

    case 'NotFoundError':
      return new StorageError(
        STORAGE_ERROR_CODES.UNKNOWN_STORE,
        `${prefix}${errMsg || 'Object store or index not found'}`,
        {
          userMessage: 'Expected local database store was not found.',
          recoverable: false,
          cause: error,
        }
      );

    default:
      if (/quota/i.test(errMsg)) {
        return new StorageError(
          STORAGE_ERROR_CODES.QUOTA_EXCEEDED,
          `${prefix}${errMsg}`,
          {
            userMessage:
              'Browser storage quota is full. Free space before saving additional data.',
            recoverable: true,
            cause: error,
          }
        );
      }
      return new StorageError(
        STORAGE_ERROR_CODES.UNKNOWN,
        `${prefix}${errMsg}`,
        {
          userMessage: 'Local storage encountered an error while accessing your data.',
          recoverable: true,
          cause: error,
        }
      );
  }
}

export function isQuotaExceededError(error) {
  const normalized = normalizeStorageError(error);
  return normalized.code === STORAGE_ERROR_CODES.QUOTA_EXCEEDED;
}

export function isConnectionClosedError(error) {
  const normalized = normalizeStorageError(error);
  return normalized.code === STORAGE_ERROR_CODES.CONNECTION_CLOSED;
}
