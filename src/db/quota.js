/**
 * Persistent storage & quota monitor for LN Shelf.
 *
 * Uses standard StorageManager APIs:
 * - `navigator.storage.persisted()` / `navigator.storage.persist()`
 * - `navigator.storage.estimate()`
 *
 * Also provides pre-flight byte-budget verification (`canStoreBytes`) for Phase 3+
 * EPUB imports and combines browser quota estimates with IndexedDB diagnostics.
 */

export const QUOTA_THRESHOLDS = Object.freeze({
  WARNING_PERCENT: 75,
  CRITICAL_PERCENT: 90,
  DEFAULT_SAFETY_RATIO: 0.05,
});

/**
 * Format a byte count into a clean human-readable string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** idx;
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

/**
 * Classify quota pressure level from percentage used.
 * @param {number | null} percentUsed
 * @returns {'normal' | 'warning' | 'critical' | 'unknown'}
 */
export function classifyPressure(percentUsed) {
  if (percentUsed === null || !Number.isFinite(percentUsed) || percentUsed < 0) {
    return 'unknown';
  }
  if (percentUsed >= QUOTA_THRESHOLDS.CRITICAL_PERCENT) {
    return 'critical';
  }
  if (percentUsed >= QUOTA_THRESHOLDS.WARNING_PERCENT) {
    return 'warning';
  }
  return 'normal';
}

/**
 * Evaluate whether `byteCount` can safely fit in available storage with a safety margin.
 * Pure helper exported for unit testing and Phase 3 EPUB pre-flight checks.
 *
 * @param {{ supported: boolean, usage: number | null, quota: number | null, available: number | null }} estimate
 * @param {number} byteCount
 * @param {number} [safetyRatio]
 */
export function evaluateStorageBudget(
  estimate,
  byteCount,
  safetyRatio = QUOTA_THRESHOLDS.DEFAULT_SAFETY_RATIO
) {
  if (!Number.isFinite(byteCount) || byteCount < 0) {
    return Object.freeze({
      allowed: false,
      reason: 'Invalid byte count.',
      requiredBytes: 0,
      availableBytes: estimate?.available ?? null,
      headroomBytes: 0,
    });
  }

  if (!estimate || !estimate.supported || estimate.quota === null || estimate.available === null) {
    return Object.freeze({
      allowed: true,
      reason: 'Storage quota estimate unavailable; proceeding with write-time quota guards.',
      requiredBytes: byteCount,
      availableBytes: null,
      headroomBytes: 0,
    });
  }

  const headroomBytes = Math.ceil(estimate.quota * Math.max(0, safetyRatio));
  const usableAvailable = Math.max(0, estimate.available - headroomBytes);
  const allowed = byteCount <= usableAvailable;

  return Object.freeze({
    allowed,
    reason: allowed
      ? 'Sufficient storage available.'
      : `Needs ${formatBytes(byteCount)}, but only ${formatBytes(usableAvailable)} is safely available.`,
    requiredBytes: byteCount,
    availableBytes: estimate.available,
    headroomBytes,
  });
}

/**
 * Create a StorageQuotaManager instance.
 *
 * @param {{
 *   events?: { emit: (name: string, payload?: any) => void },
 *   db?: ReturnType<import('./database.js').createDatabase>,
 *   storageApi?: StorageManager | null,
 * }} [deps]
 */
export function createStorageQuotaManager({ events = null, db = null, storageApi } = {}) {
  function getStorageApi() {
    if (storageApi !== undefined) return storageApi;
    return typeof navigator !== 'undefined' && navigator.storage ? navigator.storage : null;
  }

  let state = Object.freeze({
    supported: Boolean(getStorageApi()),
    persistence: 'unknown', // 'granted' | 'not-granted' | 'unsupported' | 'unknown'
    persistenceRequested: false,
    estimateSupported: false,
    usage: null,
    quota: null,
    available: null,
    percentUsed: null,
    pressure: 'unknown',
    formattedUsage: 'Checking…',
    formattedQuota: 'Checking…',
    formattedAvailable: 'Checking…',
    usageDetails: null,
    dbDiagnostics: null,
    lastUpdatedAt: null,
    lastError: null,
  });

  function updateState(patch) {
    state = Object.freeze({ ...state, ...patch });
    events?.emit('storage:status', state);
    return state;
  }

  async function readPersistence() {
    const api = getStorageApi();
    if (!api || typeof api.persisted !== 'function') {
      return 'unsupported';
    }
    try {
      const granted = await api.persisted();
      return granted ? 'granted' : 'not-granted';
    } catch {
      return 'unsupported';
    }
  }

  async function readEstimate() {
    const api = getStorageApi();
    if (!api || typeof api.estimate !== 'function') {
      return {
        estimateSupported: false,
        usage: null,
        quota: null,
        available: null,
        percentUsed: null,
        pressure: 'unknown',
        formattedUsage: 'Unsupported',
        formattedQuota: 'Unsupported',
        formattedAvailable: 'Unsupported',
        usageDetails: null,
      };
    }

    try {
      const raw = await api.estimate();
      const usage = Number.isFinite(raw?.usage) ? raw.usage : 0;
      const quota = Number.isFinite(raw?.quota) && raw.quota > 0 ? raw.quota : null;
      const available = quota !== null ? Math.max(0, quota - usage) : null;
      const percentUsed =
        quota !== null ? Math.min(100, Number(((usage / quota) * 100).toFixed(2))) : null;
      const pressure = classifyPressure(percentUsed);

      return {
        estimateSupported: true,
        usage,
        quota,
        available,
        percentUsed,
        pressure,
        formattedUsage: formatBytes(usage),
        formattedQuota: quota !== null ? formatBytes(quota) : 'Unknown',
        formattedAvailable: available !== null ? formatBytes(available) : 'Unknown',
        usageDetails: raw?.usageDetails ? { ...raw.usageDetails } : null,
      };
    } catch (error) {
      return {
        estimateSupported: false,
        usage: null,
        quota: null,
        available: null,
        percentUsed: null,
        pressure: 'unknown',
        formattedUsage: 'Unavailable',
        formattedQuota: 'Unavailable',
        formattedAvailable: 'Unavailable',
        usageDetails: null,
        error: error?.message || String(error),
      };
    }
  }

  async function refresh() {
    const api = getStorageApi();
    const [persistence, estimate, dbDiagnostics] = await Promise.all([
      readPersistence(),
      readEstimate(),
      db ? db.getDiagnostics() : Promise.resolve(null),
    ]);

    return updateState({
      supported: Boolean(api),
      persistence,
      estimateSupported: estimate.estimateSupported,
      usage: estimate.usage,
      quota: estimate.quota,
      available: estimate.available,
      percentUsed: estimate.percentUsed,
      pressure: estimate.pressure,
      formattedUsage: estimate.formattedUsage,
      formattedQuota: estimate.formattedQuota,
      formattedAvailable: estimate.formattedAvailable,
      usageDetails: estimate.usageDetails,
      dbDiagnostics,
      lastUpdatedAt: Date.now(),
      lastError: estimate.error || null,
    });
  }

  /**
   * Request persistent storage from the browser via `navigator.storage.persist()`.
   */
  async function requestPersistence() {
    const api = getStorageApi();
    if (!api || typeof api.persist !== 'function') {
      return updateState({
        persistence: 'unsupported',
        persistenceRequested: true,
      });
    }

    try {
      const granted = await api.persist();
      const nextStatus = granted ? 'granted' : 'not-granted';
      const next = updateState({
        persistence: nextStatus,
        persistenceRequested: true,
        lastUpdatedAt: Date.now(),
      });
      return next;
    } catch (error) {
      return updateState({
        persistenceRequested: true,
        lastError: error?.message || 'Persistent storage request was declined.',
      });
    }
  }

  /**
   * Initialize storage monitoring and request persistent storage if not yet granted.
   */
  async function init({ requestPersist = true } = {}) {
    await refresh();
    if (requestPersist && state.persistence === 'not-granted') {
      await requestPersistence();
    }
    return state;
  }

  async function canStoreBytes(byteCount, safetyRatio = QUOTA_THRESHOLDS.DEFAULT_SAFETY_RATIO) {
    const latest = await refresh();
    return evaluateStorageBudget(
      {
        supported: latest.estimateSupported,
        usage: latest.usage,
        quota: latest.quota,
        available: latest.available,
      },
      byteCount,
      safetyRatio
    );
  }

  return Object.freeze({
    init,
    refresh,
    requestPersistence,
    canStoreBytes,
    getState: () => state,
  });
}
