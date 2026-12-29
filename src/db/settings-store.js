/**
 * Persisted application settings repository backed by IndexedDB (`settings` store).
 *
 * Explicitly distinguishes persistent IndexedDB storage (`mode: 'indexeddb'`) from
 * temporary in-memory fallback (`mode: 'memory-fallback'`) so the UI can warn users
 * whenever changes may not survive a page reload.
 */

import { STORES } from './schema.js';
import { normalizeStorageError, STORAGE_ERROR_CODES } from './errors.js';

export const VALID_THEMES = Object.freeze(['midnight', 'dusk', 'sepia', 'paper']);
export const DEFAULT_THEME = 'midnight';

export const VALID_LIBRARY_VIEW_MODES = Object.freeze(['grid', 'list']);
export const DEFAULT_LIBRARY_VIEW_MODE = 'grid';

export const VALID_LIBRARY_SORT_KEYS = Object.freeze([
  'recent-added',
  'recent-updated',
  'recent-read',
  'title-asc',
  'title-desc',
  'author-asc',
  'series-order',
]);
export const DEFAULT_LIBRARY_SORT_BY = 'recent-added';

export const DEFAULT_READING_WPM = 220;
export const MIN_READING_WPM = 100;
export const MAX_READING_WPM = 600;

export const DEFAULT_EPISODE_TARGET_WORDS = 700;
export const MIN_EPISODE_TARGET_WORDS = 300;
export const MAX_EPISODE_TARGET_WORDS = 1500;

export const EPISODE_LENGTH_PRESETS = Object.freeze({
  short: 500,
  standard: 700,
  long: 900,
});

export const VALID_READER_MODES = Object.freeze(['scroll', 'vn', 'listen']);
export const DEFAULT_READER_MODE = 'scroll';

export const VALID_READER_THEMES = Object.freeze([
  'inherit',
  'midnight',
  'dusk',
  'sepia',
  'paper',
  'amoled',
]);
export const DEFAULT_READER_THEME = 'inherit';

export const DEFAULT_READER_FONT_SIZE = 18;
export const MIN_READER_FONT_SIZE = 14;
export const MAX_READER_FONT_SIZE = 28;

export const DEFAULT_READER_LINE_HEIGHT = 1.8;
export const MIN_READER_LINE_HEIGHT = 1.4;
export const MAX_READER_LINE_HEIGHT = 2.2;

export const VALID_READER_FONT_FAMILIES = Object.freeze(['serif', 'sans', 'mono']);
export const DEFAULT_READER_FONT_FAMILY = 'serif';

export const VALID_READER_WIDTHS = Object.freeze(['narrow', 'standard', 'wide']);
export const DEFAULT_READER_WIDTH = 'standard';

export const DEFAULT_READER_BIONIC = false;

export const VALID_TTS_RATES = Object.freeze([1, 1.25, 1.5, 1.75]);
export const DEFAULT_TTS_RATE = 1;

export const DEFAULT_TTS_VOICE_URI = '';
export const MAX_TTS_VOICE_URI_LENGTH = 256;

export const DEFAULT_READER_AUTO_ADVANCE = false;

export const SETTING_KEYS = Object.freeze({
  THEME: 'ui.theme',
  LIBRARY_VIEW_MODE: 'library.viewMode',
  LIBRARY_SORT_BY: 'library.sortBy',
  READING_WPM: 'reader.wpm',
  EPISODE_TARGET_WORDS: 'episodes.targetWords',
  READER_MODE: 'reader.mode',
  READER_THEME: 'reader.theme',
  READER_FONT_SIZE: 'reader.fontSize',
  READER_LINE_HEIGHT: 'reader.lineHeight',
  READER_FONT_FAMILY: 'reader.fontFamily',
  READER_WIDTH: 'reader.width',
  READER_BIONIC: 'reader.bionicReading',
  READER_TTS_RATE: 'reader.ttsRate',
  READER_TTS_VOICE_URI: 'reader.ttsVoiceUri',
  READER_AUTO_ADVANCE: 'reader.autoAdvanceEpisode',
});

export const DEFAULT_SETTINGS = Object.freeze({
  [SETTING_KEYS.THEME]: DEFAULT_THEME,
  [SETTING_KEYS.LIBRARY_VIEW_MODE]: DEFAULT_LIBRARY_VIEW_MODE,
  [SETTING_KEYS.LIBRARY_SORT_BY]: DEFAULT_LIBRARY_SORT_BY,
  [SETTING_KEYS.READING_WPM]: DEFAULT_READING_WPM,
  [SETTING_KEYS.EPISODE_TARGET_WORDS]: DEFAULT_EPISODE_TARGET_WORDS,
  [SETTING_KEYS.READER_MODE]: DEFAULT_READER_MODE,
  [SETTING_KEYS.READER_THEME]: DEFAULT_READER_THEME,
  [SETTING_KEYS.READER_FONT_SIZE]: DEFAULT_READER_FONT_SIZE,
  [SETTING_KEYS.READER_LINE_HEIGHT]: DEFAULT_READER_LINE_HEIGHT,
  [SETTING_KEYS.READER_FONT_FAMILY]: DEFAULT_READER_FONT_FAMILY,
  [SETTING_KEYS.READER_WIDTH]: DEFAULT_READER_WIDTH,
  [SETTING_KEYS.READER_BIONIC]: DEFAULT_READER_BIONIC,
  [SETTING_KEYS.READER_TTS_RATE]: DEFAULT_TTS_RATE,
  [SETTING_KEYS.READER_TTS_VOICE_URI]: DEFAULT_TTS_VOICE_URI,
  [SETTING_KEYS.READER_AUTO_ADVANCE]: DEFAULT_READER_AUTO_ADVANCE,
});

function isValidReaderLineHeight(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  const tenths = Math.round(value * 10);
  return Math.abs(value * 10 - tenths) < 1e-6 && tenths >= 14 && tenths <= 22;
}

const KEY_VALIDATORS = Object.freeze({
  [SETTING_KEYS.THEME]: (value) =>
    typeof value === 'string' && VALID_THEMES.includes(value),
  [SETTING_KEYS.LIBRARY_VIEW_MODE]: (value) =>
    typeof value === 'string' && VALID_LIBRARY_VIEW_MODES.includes(value),
  [SETTING_KEYS.LIBRARY_SORT_BY]: (value) =>
    typeof value === 'string' && VALID_LIBRARY_SORT_KEYS.includes(value),
  [SETTING_KEYS.READING_WPM]: (value) =>
    Number.isInteger(value) && value >= MIN_READING_WPM && value <= MAX_READING_WPM,
  [SETTING_KEYS.EPISODE_TARGET_WORDS]: (value) =>
    Number.isInteger(value) &&
    value >= MIN_EPISODE_TARGET_WORDS &&
    value <= MAX_EPISODE_TARGET_WORDS,
  [SETTING_KEYS.READER_MODE]: (value) =>
    typeof value === 'string' && VALID_READER_MODES.includes(value),
  [SETTING_KEYS.READER_THEME]: (value) =>
    typeof value === 'string' && VALID_READER_THEMES.includes(value),
  [SETTING_KEYS.READER_FONT_SIZE]: (value) =>
    Number.isInteger(value) &&
    value >= MIN_READER_FONT_SIZE &&
    value <= MAX_READER_FONT_SIZE,
  [SETTING_KEYS.READER_LINE_HEIGHT]: isValidReaderLineHeight,
  [SETTING_KEYS.READER_FONT_FAMILY]: (value) =>
    typeof value === 'string' && VALID_READER_FONT_FAMILIES.includes(value),
  [SETTING_KEYS.READER_WIDTH]: (value) =>
    typeof value === 'string' && VALID_READER_WIDTHS.includes(value),
  [SETTING_KEYS.READER_BIONIC]: (value) => typeof value === 'boolean',
  [SETTING_KEYS.READER_TTS_RATE]: (value) =>
    typeof value === 'number' && Number.isFinite(value) && VALID_TTS_RATES.includes(value),
  [SETTING_KEYS.READER_TTS_VOICE_URI]: (value) =>
    typeof value === 'string' && value.length <= MAX_TTS_VOICE_URI_LENGTH,
  [SETTING_KEYS.READER_AUTO_ADVANCE]: (value) => typeof value === 'boolean',
});

export function validateSettingValue(key, value) {
  if (typeof key !== 'string' || key.trim().length === 0) {
    return { valid: false, reason: 'Setting key must be a non-empty string.' };
  }
  const validator = KEY_VALIDATORS[key];
  if (validator && !validator(value)) {
    return { valid: false, reason: `Invalid value for "${key}": ${String(value)}` };
  }
  return { valid: true, reason: null };
}

/**
 * @param {{
 *   db: ReturnType<import('./database.js').createDatabase>,
 *   events?: { emit: (name: string, payload?: any) => void },
 * }} deps
 */
export function createSettingsStore({ db, events = null }) {
  /** @type {Map<string, any>} */
  const cache = new Map(Object.entries(DEFAULT_SETTINGS));

  let status = Object.freeze({
    initialized: false,
    mode: 'memory-fallback', // 'indexeddb' | 'memory-fallback'
    persistent: false,
    warning: null,
    lastWriteError: null,
  });

  function updateStatus(patch) {
    status = Object.freeze({ ...status, ...patch });
    events?.emit('settings:status', status);
  }

  /**
   * Load persisted settings from IndexedDB. Falls back cleanly to temporary
   * in-memory defaults with an explicit warning if IndexedDB cannot be opened.
   */
  async function init() {
    try {
      await db.open();
      const records = await db.getAll(STORES.SETTINGS);

      const repairedRecords = [];
      const now = Date.now();

      for (const record of records) {
        if (!record || typeof record.key !== 'string') continue;
        const check = validateSettingValue(record.key, record.value);
        if (check.valid) {
          cache.set(record.key, record.value);
        } else if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, record.key)) {
          const safeDefault = DEFAULT_SETTINGS[record.key];
          cache.set(record.key, safeDefault);
          repairedRecords.push({
            key: record.key,
            value: safeDefault,
            updatedAt: now,
          });
        }
      }

      if (repairedRecords.length > 0) {
        try {
          await db.putMany(STORES.SETTINGS, repairedRecords);
        } catch {
          // Non-fatal repair failure; safe defaults remain active in cache
        }
      }

      updateStatus({
        initialized: true,
        mode: 'indexeddb',
        persistent: true,
        warning: null,
        lastWriteError: null,
      });

      return status;
    } catch (error) {
      const normalized = normalizeStorageError(error, 'Settings initialization failed');
      updateStatus({
        initialized: true,
        mode: 'memory-fallback',
        persistent: false,
        warning:
          normalized.userMessage ||
          'IndexedDB is unavailable. Settings are running in temporary in-memory mode and changes will not survive a reload.',
        lastWriteError: normalized,
      });
      events?.emit('storage:degraded', { error: normalized, source: 'settings' });
      return status;
    }
  }

  function get(key, fallbackValue) {
    if (cache.has(key)) {
      return cache.get(key);
    }
    if (fallbackValue !== undefined) {
      return fallbackValue;
    }
    return Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)
      ? DEFAULT_SETTINGS[key]
      : undefined;
  }

  function getAll() {
    const out = Object.create(null);
    for (const [k, v] of cache.entries()) {
      out[k] = v;
    }
    return Object.freeze(out);
  }

  /**
   * Persist a single setting key.
   * Always reports `{ persisted, mode, value, error }` so callers can warn the user
   * when changes are temporary and may not survive a reload.
   */
  async function set(key, value) {
    const check = validateSettingValue(key, value);
    if (!check.valid) {
      throw new TypeError(check.reason);
    }

    const previousValue = cache.get(key);
    cache.set(key, value);

    if (status.mode !== 'indexeddb') {
      events?.emit('settings:change', {
        key,
        value,
        previousValue,
        persisted: false,
        mode: status.mode,
      });
      return Object.freeze({
        key,
        value,
        persisted: false,
        mode: status.mode,
        error: null,
      });
    }

    try {
      await db.put(STORES.SETTINGS, {
        key,
        value,
        updatedAt: Date.now(),
      });

      if (status.lastWriteError) {
        updateStatus({ lastWriteError: null });
      }

      events?.emit('settings:change', {
        key,
        value,
        previousValue,
        persisted: true,
        mode: 'indexeddb',
      });

      return Object.freeze({
        key,
        value,
        persisted: true,
        mode: 'indexeddb',
        error: null,
      });
    } catch (error) {
      const normalized = normalizeStorageError(error, `Failed to save setting "${key}"`);
      const becameUnavailable = normalized.code === STORAGE_ERROR_CODES.UNAVAILABLE;

      updateStatus({
        mode: becameUnavailable ? 'memory-fallback' : status.mode,
        persistent: !becameUnavailable,
        warning: becameUnavailable
          ? 'IndexedDB became unavailable. Changes are now temporary in-memory only and will not survive a reload.'
          : normalized.userMessage,
        lastWriteError: normalized,
      });

      events?.emit('settings:change', {
        key,
        value,
        previousValue,
        persisted: false,
        mode: status.mode,
        error: normalized,
      });

      return Object.freeze({
        key,
        value,
        persisted: false,
        mode: status.mode,
        error: normalized,
      });
    }
  }

  /**
   * Atomically save multiple settings in one IndexedDB transaction.
   * @param {Record<string, any>} entries
   */
  async function setMany(entries) {
    const pairs = Object.entries(entries || {});
    const now = Date.now();
    const records = [];

    for (const [key, value] of pairs) {
      const check = validateSettingValue(key, value);
      if (!check.valid) {
        throw new TypeError(check.reason);
      }
      records.push({ key, value, updatedAt: now });
    }

    for (const { key, value } of records) {
      cache.set(key, value);
    }

    if (status.mode !== 'indexeddb' || records.length === 0) {
      return Object.freeze({
        persisted: false,
        mode: status.mode,
        count: records.length,
        error: null,
      });
    }

    try {
      await db.putMany(STORES.SETTINGS, records);
      updateStatus({ lastWriteError: null });
      for (const { key, value } of records) {
        events?.emit('settings:change', { key, value, persisted: true, mode: 'indexeddb' });
      }
      return Object.freeze({
        persisted: true,
        mode: 'indexeddb',
        count: records.length,
        error: null,
      });
    } catch (error) {
      const normalized = normalizeStorageError(error, 'Failed to batch-save settings');
      updateStatus({ lastWriteError: normalized, warning: normalized.userMessage });
      return Object.freeze({
        persisted: false,
        mode: status.mode,
        count: records.length,
        error: normalized,
      });
    }
  }

  async function reset(key) {
    if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
      return set(key, DEFAULT_SETTINGS[key]);
    }
    cache.delete(key);
    if (status.mode === 'indexeddb') {
      await db.delete(STORES.SETTINGS, key);
    }
    events?.emit('settings:change', {
      key,
      value: undefined,
      persisted: status.mode === 'indexeddb',
      mode: status.mode,
    });
    return Object.freeze({
      key,
      value: undefined,
      persisted: status.mode === 'indexeddb',
      mode: status.mode,
      error: null,
    });
  }

  /**
   * Export settings as a plain JSON-serializable snapshot (ready for Phase 8 Backup).
   */
  function exportSettings() {
    return {
      schemaVersion: 1,
      exportedAt: Date.now(),
      values: { ...getAll() },
    };
  }

  /**
   * Import a previously exported settings snapshot, ignoring unknown/invalid values safely.
   * @param {{ values?: Record<string, any> }} snapshot
   */
  async function importSettings(snapshot) {
    const rawValues = snapshot && typeof snapshot.values === 'object' ? snapshot.values : {};
    const validEntries = {};
    for (const [key, value] of Object.entries(rawValues)) {
      if (validateSettingValue(key, value).valid) {
        validEntries[key] = value;
      }
    }
    return setMany(validEntries);
  }

  return Object.freeze({
    init,
    get,
    getAll,
    set,
    setMany,
    reset,
    exportSettings,
    importSettings,
    getStatus: () => status,
    getPersistenceMode: () => status.mode,
    isPersistent: () => status.persistent,
  });
}
