/**
 * Core IndexedDB connection & atomic transaction manager for LN Shelf.
 *
 * Guarantees:
 * - Strict synchronous scheduling inside active IDBTransactions (rejects async/Promise
 *   work functions to prevent premature auto-commit or TransactionInactiveError).
 * - Resolves transaction Promises ONLY on `tx.oncomplete` (never prematurely on request success).
 * - Rolls back all mutations atomically via `tx.abort()` on any synchronous error or request error.
 * - Handles multi-tab `versionchange`, `blocked`, unexpected `close`, and unavailable IndexedDB
 *   with clean degraded-mode reporting and single-retry connection recovery.
 */

import {
  DB_NAME,
  DB_VERSION,
  STORES,
  ALL_STORE_NAMES,
  validateStoreRecord,
} from './schema.js';
import { runMigrations } from './migrations.js';
import {
  StorageError,
  STORAGE_ERROR_CODES,
  normalizeStorageError,
  isConnectionClosedError,
  isQuotaExceededError,
} from './errors.js';
import { isValidBookId } from '../core/ids.js';

const STORE_SET = new Set(ALL_STORE_NAMES);

function normalizeStoreNames(storeNames) {
  const names = Array.isArray(storeNames) ? storeNames : [storeNames];
  if (names.length === 0) {
    throw new StorageError(
      STORAGE_ERROR_CODES.UNKNOWN_STORE,
      'At least one object store name is required for a transaction.',
      { recoverable: false }
    );
  }
  for (const name of names) {
    if (!STORE_SET.has(name)) {
      throw new StorageError(
        STORAGE_ERROR_CODES.UNKNOWN_STORE,
        `Unknown object store: ${name}`,
        { recoverable: false }
      );
    }
  }
  return names;
}

/**
 * Create a database controller instance.
 *
 * @param {{
 *   events?: { emit: (name: string, payload?: any) => void },
 *   dbName?: string,
 *   version?: number,
 *   idbFactory?: IDBFactory | null,
 *   migrationsRegistry?: Record<number, (db: IDBDatabase, tx: IDBTransaction) => void>,
 * }} [options]
 */
export function createDatabase({
  events = null,
  dbName = DB_NAME,
  version = DB_VERSION,
  idbFactory,
  migrationsRegistry,
} = {}) {
  /** @type {IDBDatabase | null} */
  let dbInstance = null;
  /** @type {Promise<IDBDatabase> | null} */
  let openPromise = null;

  let state = Object.freeze({
    dbName,
    version,
    status: 'idle', // 'idle' | 'opening' | 'ready' | 'blocked' | 'degraded' | 'closed'
    degraded: false,
    blocked: false,
    lastError: null,
    migratedFrom: null,
    migratedTo: null,
  });

  function getIndexedDB() {
    if (idbFactory !== undefined) return idbFactory;
    return typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null;
  }

  function updateState(patch) {
    state = Object.freeze({ ...state, ...patch });
    events?.emit('db:state', state);
  }

  function emitStorageError(error) {
    if (isQuotaExceededError(error)) {
      events?.emit('storage:quota-exceeded', { error });
    }
    events?.emit('db:error', { error });
  }

  function attachDatabaseListeners(db) {
    db.onversionchange = (event) => {
      db.close();
      if (dbInstance === db) {
        dbInstance = null;
      }
      updateState({ status: 'closed' });
      events?.emit('db:versionchange', {
        oldVersion: event.oldVersion,
        newVersion: event.newVersion,
      });
    };

    db.onclose = () => {
      if (dbInstance === db) {
        dbInstance = null;
      }
      updateState({ status: 'closed' });
      events?.emit('db:closed');
    };

    db.onabort = (event) => {
      const err = normalizeStorageError(event?.target?.error, 'Database abort');
      emitStorageError(err);
    };
  }

  /**
   * Open (or return the active) IndexedDB connection.
   * Deduplicates concurrent open calls.
   * @returns {Promise<IDBDatabase>}
   */
  function open() {
    if (dbInstance) {
      return Promise.resolve(dbInstance);
    }
    if (openPromise) {
      return openPromise;
    }

    const factory = getIndexedDB();
    if (!factory || typeof factory.open !== 'function') {
      const err = new StorageError(
        STORAGE_ERROR_CODES.UNAVAILABLE,
        'IndexedDB is not available in this browser environment.',
        {
          userMessage:
            'IndexedDB storage is unavailable. Settings will run in temporary in-memory mode and will not survive a reload.',
          recoverable: false,
        }
      );
      updateState({ status: 'degraded', degraded: true, lastError: err });
      events?.emit('storage:degraded', { error: err });
      return Promise.reject(err);
    }

    updateState({ status: 'opening', blocked: false });

    openPromise = new Promise((resolve, reject) => {
      let request;
      try {
        request = factory.open(dbName, version);
      } catch (error) {
        const normalized = normalizeStorageError(error, 'Failed to invoke indexedDB.open');
        openPromise = null;
        updateState({ status: 'degraded', degraded: true, lastError: normalized });
        events?.emit('storage:degraded', { error: normalized });
        reject(normalized);
        return;
      }

      let migrationFailure = null;
      let migratedFrom = null;
      let migratedTo = null;

      request.onupgradeneeded = (event) => {
        const upgradeDb = request.result;
        const upgradeTx = request.transaction;
        const oldVer = event.oldVersion || 0;
        const newVer = event.newVersion || version;
        migratedFrom = oldVer;
        migratedTo = newVer;

        try {
          if (migrationsRegistry) {
            runMigrations(upgradeDb, upgradeTx, oldVer, newVer, migrationsRegistry);
          } else {
            runMigrations(upgradeDb, upgradeTx, oldVer, newVer);
          }
        } catch (error) {
          migrationFailure = normalizeStorageError(error, 'Database migration failed');
          try {
            upgradeTx?.abort();
          } catch {
            // Transaction already aborting
          }
        }
      };

      request.onblocked = (event) => {
        const err = new StorageError(
          STORAGE_ERROR_CODES.BLOCKED,
          `Opening "${dbName}" v${version} is blocked by another open connection.`,
          {
            userMessage:
              'Another LN Shelf tab is holding an older database connection. Close other tabs or reload to complete upgrade.',
            recoverable: true,
          }
        );
        updateState({ status: 'blocked', blocked: true, lastError: err });
        events?.emit('db:blocked', {
          oldVersion: event.oldVersion,
          newVersion: event.newVersion,
          error: err,
        });
      };

      request.onsuccess = () => {
        const db = request.result;
        openPromise = null;
        dbInstance = db;
        attachDatabaseListeners(db);
        updateState({
          status: 'ready',
          degraded: false,
          blocked: false,
          lastError: null,
          version: db.version,
          migratedFrom,
          migratedTo,
        });
        resolve(db);
      };

      request.onerror = () => {
        openPromise = null;
        const err =
          migrationFailure ||
          normalizeStorageError(request.error, `Failed to open "${dbName}"`);
        updateState({
          status: 'degraded',
          degraded: true,
          blocked: false,
          lastError: err,
        });
        events?.emit('storage:degraded', { error: err });
        reject(err);
      };
    });

    return openPromise;
  }

  /**
   * Execute a strictly synchronous IndexedDB transaction callback.
   *
   * Rules enforced:
   * - `workFn` MUST schedule IndexedDB requests synchronously (or via IDB request
   *   `onsuccess` callbacks such as cursors) and MUST NOT return a Promise.
   * - The outer Promise resolves ONLY inside `tx.oncomplete`.
   * - Any error triggers `tx.abort()` so all writes roll back atomically.
   *
   * @template T
   * @param {string | string[]} storeNames
   * @param {'readonly' | 'readwrite'} mode
   * @param {(ctx: {
   *   store: (name: string) => IDBObjectStore,
   *   track: <R>(req: IDBRequest<R>, onSuccess?: (val: R) => void) => IDBRequest<R>,
   *   setResult: (val: T) => void,
   *   deleteByIndexCursor: (storeName: string, indexName: string, query: IDBValidKey | IDBKeyRange) => void,
   *   abort: (reason?: unknown) => void,
   * }, stores: Record<string, IDBObjectStore>, tx: IDBTransaction) => void} workFn
   * @returns {Promise<T>}
   */
  async function transaction(storeNames, mode, workFn) {
    const names = normalizeStoreNames(storeNames);
    if (typeof workFn !== 'function') {
      throw new TypeError('database.transaction requires a synchronous workFn callback.');
    }

    async function runOnce() {
      const db = await open();

      return new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(names, mode);
        } catch (error) {
          reject(normalizeStorageError(error, 'Failed to create transaction'));
          return;
        }

        /** @type {Record<string, IDBObjectStore>} */
        const stores = Object.create(null);
        for (const name of names) {
          stores[name] = tx.objectStore(name);
        }

        let settled = false;
        let hasExplicitResult = false;
        let explicitResult = undefined;
        let lastTrackedResult = undefined;
        let abortCause = null;

        function safeAbort(reason) {
          if (!abortCause && reason) {
            abortCause = reason;
          }
          try {
            tx.abort();
          } catch {
            // Transaction already inactive or aborting
          }
        }

        function rejectOnce(reason) {
          if (settled) return;
          settled = true;
          const normalized = normalizeStorageError(reason, `Transaction (${names.join(', ')})`);
          emitStorageError(normalized);
          reject(normalized);
        }

        const ctx = Object.freeze({
          store(name) {
            const target = stores[name];
            if (!target) {
              throw new StorageError(
                STORAGE_ERROR_CODES.UNKNOWN_STORE,
                `Store "${name}" is not included in this transaction (${names.join(', ')}).`,
                { recoverable: false }
              );
            }
            return target;
          },

          setResult(val) {
            hasExplicitResult = true;
            explicitResult = val;
          },

          track(req, onSuccess) {
            req.onsuccess = () => {
              lastTrackedResult = req.result;
              if (typeof onSuccess === 'function') {
                try {
                  onSuccess(req.result);
                } catch (error) {
                  safeAbort(error);
                }
              }
            };
            req.onerror = () => {
              abortCause = abortCause || req.error;
              // Allow default abort propagation so transaction rolls back atomically
            };
            return req;
          },

          deleteByIndexCursor(storeName, indexName, query, onCount) {
            const targetStore = ctx.store(storeName);
            const idx = targetStore.index(indexName);
            let deletedCount = 0;
            const cursorReq = idx.openKeyCursor(query);
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (cursor) {
                deletedCount += 1;
                const delReq = targetStore.delete(cursor.primaryKey);
                delReq.onerror = () => {
                  abortCause = abortCause || delReq.error;
                };
                cursor.continue();
              } else if (typeof onCount === 'function') {
                onCount(deletedCount);
              }
            };
            cursorReq.onerror = () => {
              abortCause = abortCause || cursorReq.error;
            };
            return cursorReq;
          },

          abort(reason) {
            safeAbort(
              reason ||
                new StorageError(
                  STORAGE_ERROR_CODES.TRANSACTION_ABORTED,
                  'Transaction explicitly aborted by caller.',
                  { recoverable: true }
                )
            );
          },
        });

        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve(hasExplicitResult ? explicitResult : lastTrackedResult);
        };

        tx.onabort = () => {
          rejectOnce(abortCause || tx.error || new DOMException('Transaction aborted', 'AbortError'));
        };

        tx.onerror = () => {
          abortCause = abortCause || tx.error;
          // tx.onabort will follow for uncaught request errors; guard fallback if not
          if (!settled && tx.error && tx.error.name !== 'AbortError') {
            rejectOnce(abortCause);
          }
        };

        try {
          const maybePromise = workFn(ctx, stores, tx);
          if (maybePromise && typeof maybePromise.then === 'function') {
            safeAbort(
              new StorageError(
                STORAGE_ERROR_CODES.TRANSACTION_ASYNC_MISUSE,
                'database.transaction workFn must be synchronous and must not return a Promise or await external async operations.',
                { recoverable: false }
              )
            );
          }
        } catch (error) {
          safeAbort(error);
        }
      });
    }

    try {
      return await runOnce();
    } catch (error) {
      // Single automatic reconnect retry if connection closed externally
      if (isConnectionClosedError(error) && !state.degraded) {
        if (dbInstance) {
          try {
            dbInstance.close();
          } catch {
            // Ignore close failure
          }
          dbInstance = null;
        }
        return runOnce();
      }
      throw error;
    }
  }

  function get(storeName, key) {
    return transaction(storeName, 'readonly', (ctx) => {
      ctx.track(ctx.store(storeName).get(key));
    });
  }

  function getAll(storeName, { indexName, query, limit } = {}) {
    return transaction(storeName, 'readonly', (ctx) => {
      const source = indexName ? ctx.store(storeName).index(indexName) : ctx.store(storeName);
      const req =
        limit !== undefined ? source.getAll(query ?? null, limit) : source.getAll(query ?? null);
      ctx.track(req);
    });
  }

  function getAllKeys(storeName, { indexName, query, limit } = {}) {
    return transaction(storeName, 'readonly', (ctx) => {
      const source = indexName ? ctx.store(storeName).index(indexName) : ctx.store(storeName);
      const req =
        limit !== undefined
          ? source.getAllKeys(query ?? null, limit)
          : source.getAllKeys(query ?? null);
      ctx.track(req);
    });
  }

  function count(storeName, { indexName, query } = {}) {
    return transaction(storeName, 'readonly', (ctx) => {
      const source = indexName ? ctx.store(storeName).index(indexName) : ctx.store(storeName);
      ctx.track(query !== undefined ? source.count(query) : source.count());
    });
  }

  function put(storeName, record) {
    validateStoreRecord(storeName, record);
    return transaction(storeName, 'readwrite', (ctx) => {
      ctx.track(ctx.store(storeName).put(record));
    });
  }

  function add(storeName, record) {
    validateStoreRecord(storeName, record);
    return transaction(storeName, 'readwrite', (ctx) => {
      ctx.track(ctx.store(storeName).add(record));
    });
  }

  function putMany(storeName, records) {
    if (!Array.isArray(records)) {
      return Promise.reject(
        new StorageError(
          STORAGE_ERROR_CODES.INVALID_RECORD,
          `putMany("${storeName}") requires an array of records.`,
          { recoverable: true }
        )
      );
    }
    // Validate every record BEFORE opening the IndexedDB transaction
    for (const record of records) {
      validateStoreRecord(storeName, record);
    }
    if (records.length === 0) {
      return Promise.resolve(0);
    }
    return transaction(storeName, 'readwrite', (ctx) => {
      const store = ctx.store(storeName);
      for (const record of records) {
        ctx.track(store.put(record));
      }
      ctx.setResult(records.length);
    });
  }

  function remove(storeName, key) {
    return transaction(storeName, 'readwrite', (ctx) => {
      ctx.track(ctx.store(storeName).delete(key));
      ctx.setResult(true);
    });
  }

  function deleteByIndex(storeName, indexName, query) {
    return transaction(storeName, 'readwrite', (ctx) => {
      ctx.deleteByIndexCursor(storeName, indexName, query, (deletedCount) => {
        ctx.setResult(deletedCount);
      });
    });
  }

  function clear(storeName) {
    return transaction(storeName, 'readwrite', (ctx) => {
      ctx.track(ctx.store(storeName).clear());
      ctx.setResult(true);
    });
  }

  /**
   * Atomically remove a book and every dependent record across all 10 object stores
   * (books, epubFiles, covers, chapters, paragraphs, episodes, illustrations,
   * progress, bookmarks, and any per-book `book:<bookId>:*` keys in settings)
   * in one readwrite transaction, while leaving global settings and other books intact.
   *
   * @param {string} bookId
   * @returns {Promise<{ bookId: string, deleted: Record<string, number> }>}
   */
  function deleteBookCascade(bookId) {
    if (!isValidBookId(bookId)) {
      return Promise.reject(
        new StorageError(
          STORAGE_ERROR_CODES.INVALID_RECORD,
          `deleteBookCascade requires a valid canonical bookId, received: ${bookId}`,
          { recoverable: true }
        )
      );
    }

    const bookSettingsPrefix = `book:${bookId}:`;
    const bookSettingsRange = IDBKeyRange.bound(
      bookSettingsPrefix,
      `${bookSettingsPrefix}\uffff`
    );

    return transaction([...ALL_STORE_NAMES], 'readwrite', (ctx) => {
      const deleted = {
        books: 0,
        epubFiles: 0,
        covers: 0,
        chapters: 0,
        paragraphs: 0,
        episodes: 0,
        illustrations: 0,
        progress: 0,
        bookmarks: 0,
        settings: 0,
      };

      const directStores = [STORES.BOOKS, STORES.EPUB_FILES, STORES.COVERS, STORES.PROGRESS];
      for (const sName of directStores) {
        ctx.track(ctx.store(sName).count(bookId), (n) => {
          deleted[sName] = n;
        });
        ctx.track(ctx.store(sName).delete(bookId));
      }

      const indexedStores = [
        STORES.CHAPTERS,
        STORES.PARAGRAPHS,
        STORES.EPISODES,
        STORES.ILLUSTRATIONS,
        STORES.BOOKMARKS,
      ];
      for (const sName of indexedStores) {
        ctx.deleteByIndexCursor(sName, 'by_bookId', bookId, (countRemoved) => {
          deleted[sName] = countRemoved;
        });
      }

      // Remove any per-book scoped settings (`book:<bookId>:*`) without touching global settings
      const settingsStore = ctx.store(STORES.SETTINGS);
      const settingsCursorReq = settingsStore.openKeyCursor(bookSettingsRange);
      settingsCursorReq.onsuccess = () => {
        const cursor = settingsCursorReq.result;
        if (cursor) {
          deleted.settings += 1;
          ctx.track(settingsStore.delete(cursor.primaryKey));
          cursor.continue();
        }
      };
      settingsCursorReq.onerror = () => {
        ctx.abort(settingsCursorReq.error);
      };

      ctx.setResult({ bookId, deleted });
    });
  }

  /**
   * Snapshot database health and record counts across all 10 object stores in a
   * single readonly transaction.
   */
  async function getDiagnostics() {
    if (state.degraded) {
      return Object.freeze({
        dbName: state.dbName,
        version: state.version,
        status: state.status,
        degraded: true,
        blocked: state.blocked,
        lastError: state.lastError,
        storeCount: ALL_STORE_NAMES.length,
        counts: null,
      });
    }

    try {
      const counts = await transaction([...ALL_STORE_NAMES], 'readonly', (ctx) => {
        /** @type {Record<string, number>} */
        const totals = {};
        for (const storeName of ALL_STORE_NAMES) {
          ctx.track(ctx.store(storeName).count(), (n) => {
            totals[storeName] = n;
          });
        }
        ctx.setResult(totals);
      });

      return Object.freeze({
        dbName: state.dbName,
        version: state.version,
        status: state.status,
        degraded: false,
        blocked: state.blocked,
        lastError: null,
        storeCount: ALL_STORE_NAMES.length,
        counts: Object.freeze(counts),
      });
    } catch (error) {
      const normalized = normalizeStorageError(error, 'Failed to read DB diagnostics');
      return Object.freeze({
        dbName: state.dbName,
        version: state.version,
        status: state.status,
        degraded: state.degraded,
        blocked: state.blocked,
        lastError: normalized,
        storeCount: ALL_STORE_NAMES.length,
        counts: null,
      });
    }
  }

  function close() {
    if (dbInstance) {
      dbInstance.close();
      dbInstance = null;
      updateState({ status: 'closed' });
    }
  }

  function deleteDatabase() {
    close();
    const factory = getIndexedDB();
    if (!factory || typeof factory.deleteDatabase !== 'function') {
      return Promise.resolve(false);
    }
    return new Promise((resolve, reject) => {
      const req = factory.deleteDatabase(dbName);
      req.onsuccess = () => {
        updateState({ status: 'idle', degraded: false, blocked: false, lastError: null });
        resolve(true);
      };
      req.onerror = () => reject(normalizeStorageError(req.error, `Failed to delete "${dbName}"`));
      req.onblocked = () => {
        reject(
          new StorageError(
            STORAGE_ERROR_CODES.BLOCKED,
            `Deleting "${dbName}" is blocked by another open connection.`,
            { recoverable: true }
          )
        );
      };
    });
  }

  return Object.freeze({
    STORES,
    open,
    close,
    deleteDatabase,
    transaction,
    get,
    getAll,
    getAllKeys,
    count,
    put,
    add,
    putMany,
    delete: remove,
    deleteByIndex,
    clear,
    deleteBookCascade,
    getDiagnostics,
    getState: () => state,
    isDegraded: () => state.degraded,
  });
}
