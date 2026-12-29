/**
 * Versioned IndexedDB migration engine for LN Shelf.
 *
 * Production currently defines schema version 1 (`DB_VERSION = 1`).
 * Future phases requiring schema changes will bump `DB_VERSION` and register
 * an incremental migration function under `MIGRATIONS[n]`.
 */

import { SCHEMA_V1 } from './schema.js';
import { StorageError, STORAGE_ERROR_CODES } from './errors.js';

/**
 * Idempotently ensure a declarative store/index specification exists on `db`.
 * Safe to invoke strictly synchronously inside an `onupgradeneeded` handler.
 *
 * @param {IDBDatabase} db
 * @param {IDBTransaction} transaction
 * @param {Record<string, { keyPath: string, indexes: ReadonlyArray<{ name: string, keyPath: string | string[], unique?: boolean, multiEntry?: boolean }> }>} schema
 */
export function applyDeclarativeSchema(db, transaction, schema) {
  for (const [storeName, spec] of Object.entries(schema)) {
    const store = db.objectStoreNames.contains(storeName)
      ? transaction.objectStore(storeName)
      : db.createObjectStore(storeName, { keyPath: spec.keyPath });

    for (const indexSpec of spec.indexes || []) {
      if (!store.indexNames.contains(indexSpec.name)) {
        store.createIndex(indexSpec.name, indexSpec.keyPath, {
          unique: Boolean(indexSpec.unique),
          multiEntry: Boolean(indexSpec.multiEntry),
        });
      }
    }
  }
}

/**
 * Schema v1 migration (v0 -> v1): initializes all 10 LN Shelf object stores
 * and their indexes.
 */
function migrateToV1(db, transaction) {
  applyDeclarativeSchema(db, transaction, SCHEMA_V1);
}

/**
 * Production migration registry.
 * Keys represent target integer schema versions (1, 2, ...).
 */
export const MIGRATIONS = Object.freeze({
  1: migrateToV1,
});

/**
 * Execute sequential synchronous schema migrations from `oldVersion + 1` through `newVersion`.
 * Accepts an optional `registry` parameter so the migration framework itself can be
 * unit-tested independently without shipping fake production versions.
 *
 * @param {IDBDatabase} db
 * @param {IDBTransaction} transaction
 * @param {number} oldVersion
 * @param {number} newVersion
 * @param {Record<number, (db: IDBDatabase, tx: IDBTransaction) => void>} [registry]
 * @returns {number[]} List of migration versions executed
 */
export function runMigrations(db, transaction, oldVersion, newVersion, registry = MIGRATIONS) {
  if (!Number.isInteger(oldVersion) || oldVersion < 0) {
    throw new StorageError(
      STORAGE_ERROR_CODES.MIGRATION_FAILED,
      `Invalid oldVersion: ${oldVersion}`,
      { recoverable: false }
    );
  }
  if (!Number.isInteger(newVersion) || newVersion < oldVersion) {
    throw new StorageError(
      STORAGE_ERROR_CODES.MIGRATION_FAILED,
      `Invalid newVersion (${newVersion}) for oldVersion (${oldVersion}).`,
      { recoverable: false }
    );
  }

  const executed = [];
  for (let targetVersion = oldVersion + 1; targetVersion <= newVersion; targetVersion += 1) {
    const step = registry[targetVersion];
    if (typeof step !== 'function') {
      throw new StorageError(
        STORAGE_ERROR_CODES.MIGRATION_FAILED,
        `Missing IndexedDB migration step for version ${targetVersion}.`,
        {
          userMessage: 'Local database upgrade could not run because a migration step is missing.',
          recoverable: false,
        }
      );
    }

    try {
      const result = step(db, transaction);
      if (result && typeof result.then === 'function') {
        throw new StorageError(
          STORAGE_ERROR_CODES.TRANSACTION_ASYNC_MISUSE,
          `Migration v${targetVersion} returned a Promise; upgrade steps must schedule IDB operations synchronously.`,
          { recoverable: false }
        );
      }
      executed.push(targetVersion);
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(
        STORAGE_ERROR_CODES.MIGRATION_FAILED,
        `Migration to version ${targetVersion} failed: ${error?.message || String(error)}`,
        {
          userMessage: 'Failed to upgrade local database schema.',
          recoverable: false,
          cause: error,
        }
      );
    }
  }

  return executed;
}
