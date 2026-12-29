/**
 * Pure Versioned JSON Backup Schema, Security Validator & Dry-Run Restore Planner (Phase 8 — Stage 1).
 *
 * Security & architecture guarantees:
 * - Zero database schema migration (`ln-shelf-db` v1, 10 stores unchanged).
 * - Zero `innerHTML`, zero external URLs, zero DOM mutations, zero caller input mutations.
 * - Prototype-pollution defense: rejects `__proto__`, `constructor`, and `prototype` keys
 *   anywhere in JSON via `JSON.parse` reviver + recursive plain-object depth walk (`<= 12`).
 * - Size guard: rejects raw backups exceeding `MAX_BACKUP_BYTES` (15 MB).
 * - Guardrail #1 (Export/import allowlist symmetry): `buildBackupPayload` and
 *   `parseAndValidateBackupJson` share `isAllowlistedSettingKey` + `isValidAllowlistedSetting`
 *   so every exported JSON backup round-trips cleanly with zero warnings.
 * - Refinement #2 (Unmatched-volume safety in Replace mode): `planBackupRestore` never schedules
 *   `STORES.BOOKS` deletions and never creates orphaned `PROGRESS`/`BOOKMARKS`/`ILLUSTRATIONS`/`EPISODES`
 *   records for backed-up volumes absent locally.
 * - Guardrail #2 (Local-book episode safety in Replace mode): When `replace` mode resets manual
 *   episode overrides on any local volume (including volumes absent from the backup), chapters are
 *   cleanly rebuilt into valid automatic episodes via `segmentChapterIntoEpisodes` + `validateEpisodePartition`
 *   so no local book is ever left with 0 episodes.
 */

import {
  isValidBookId,
  isValidChapterId,
  isValidParagraphId,
  isValidEpisodeId,
  isValidIllustrationId,
  isValidBookmarkId,
} from '../core/ids.js';
import { STORES, DB_VERSION, validateStoreRecord } from '../db/schema.js';
import {
  SETTING_KEYS,
  DEFAULT_SETTINGS,
  DEFAULT_EPISODE_TARGET_WORDS,
  VALID_READER_MODES,
  DEFAULT_READER_MODE,
  validateSettingValue,
} from '../db/settings-store.js';
import { normalizeSortTitle } from '../epub/path-utils.js';
import { VALID_MANUAL_STATUSES } from '../library/query.js';
import { normalizeBookmarkInput } from '../bookmarks/bookmark-store.js';
import { UNLOCK_SOURCES } from '../illustrations/illustration-store.js';
import {
  normalizeTargetWords,
  buildEpisodesFromBoundaries,
  segmentChapterIntoEpisodes,
  validateEpisodePartition,
  resolveAnchorToEpisode,
} from '../episodes/segmenter.js';
import { buildEpisodeColdOpen } from '../episodes/cold-open.js';
import {
  computeBookProgressPercent,
  reconcileCompletedEpisodeIds,
} from '../reader/reader-state.js';

export const BACKUP_FORMAT = 'ln-shelf-backup';
export const BACKUP_SCHEMA_VERSION = 1;
export const MAX_BACKUP_BYTES = 15 * 1024 * 1024; // 15 MB ceiling
export const MAX_JSON_NESTING_DEPTH = 12;
export const RESTORE_MODES = Object.freeze(['merge', 'replace']);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CANONICAL_SETTING_KEYS = new Set(Object.values(SETTING_KEYS));
const BOOK_SCOPED_SETTING_RE = /^book:(bk_[0-9a-f]{16}):([a-zA-Z0-9._-]{1,64})$/;
const VALID_UNLOCK_SOURCE_SET = new Set(Object.values(UNLOCK_SOURCES));
const EPISODE_ALGORITHM_VERSION = 1;

export const BACKUP_ERROR_CODES = Object.freeze({
  BACKUP_OVERSIZED: 'BACKUP_OVERSIZED',
  BACKUP_INVALID_JSON: 'BACKUP_INVALID_JSON',
  BACKUP_POLLUTION_DETECTED: 'BACKUP_POLLUTION_DETECTED',
  BACKUP_INVALID_FORMAT: 'BACKUP_INVALID_FORMAT',
  BACKUP_UNSUPPORTED_VERSION: 'BACKUP_UNSUPPORTED_VERSION',
  BACKUP_INVALID_SCHEMA: 'BACKUP_INVALID_SCHEMA',
  BACKUP_STORAGE_UNAVAILABLE: 'BACKUP_STORAGE_UNAVAILABLE',
  BACKUP_RESTORE_FAILED: 'BACKUP_RESTORE_FAILED',
});

export class BackupError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ userMessage?: string, cause?: unknown, details?: Record<string, any> }} [options]
   */
  constructor(code, message, { userMessage, cause, details } = {}) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
    this.userMessage = userMessage || message;
    if (cause !== undefined) this.cause = cause;
    if (details !== undefined) this.details = details;
  }
}

function measureUtf8Bytes(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength;
  }
  return str.length * 2;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clampString(value, maxLen) {
  return String(value ?? '').trim().slice(0, maxLen);
}

function parseAuthorsList(authorString) {
  const cleaned = clampString(authorString, 400);
  if (!cleaned) return [];
  return cleaned
    .split(/\s*,\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function toNonNegTimestamp(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
}

/**
 * Shared settings allowlist predicate used identically on BOTH export and import (Guardrail #1).
 *
 * @param {string} key
 * @returns {boolean}
 */
export function isAllowlistedSettingKey(key) {
  if (typeof key !== 'string' || !key || FORBIDDEN_KEYS.has(key)) return false;
  if (CANONICAL_SETTING_KEYS.has(key)) return true;
  const m = BOOK_SCOPED_SETTING_RE.exec(key);
  if (!m) return false;
  const [, bookId, suffix] = m;
  return isValidBookId(bookId) && !FORBIDDEN_KEYS.has(suffix);
}

/**
 * Validate both key allowlist membership and value safety for export & import symmetry (Guardrail #1).
 *
 * @param {string} key
 * @param {any} value
 * @returns {boolean}
 */
export function isValidAllowlistedSetting(key, value) {
  if (!isAllowlistedSettingKey(key)) return false;
  if (CANONICAL_SETTING_KEYS.has(key)) {
    return validateSettingValue(key, value).valid;
  }
  // Book-scoped scalar preference (`book:<bookId>:<suffix>`)
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= 256;
  return false;
}

/**
 * Check object tree depth and reject prototype-pollution keys at every level.
 */
function assertSafeObjectTree(node, depth = 0) {
  if (depth > MAX_JSON_NESTING_DEPTH) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_JSON,
      `Backup JSON exceeds maximum nesting depth of ${MAX_JSON_NESTING_DEPTH}.`,
      { userMessage: 'Backup file structure is too deeply nested and was rejected for safety.' }
    );
  }
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertSafeObjectTree(node[i], depth + 1);
    }
    return;
  }
  if (!isPlainObject(node)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'Backup JSON contains a non-plain object.',
      { userMessage: 'Backup file contains unsupported object types.' }
    );
  }
  const keys = Object.keys(node);
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_POLLUTION_DETECTED,
        `Forbidden key "${k}" detected in backup payload.`,
        { userMessage: 'Backup file was rejected because it contains unsafe property names.' }
      );
    }
    assertSafeObjectTree(node[k], depth + 1);
  }
}

/**
 * Group chapter paragraphs sorted by ordinal.
 */
function groupParagraphsByChapter(paragraphs) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const map = new Map();
  for (const p of Array.isArray(paragraphs) ? paragraphs : []) {
    if (!p?.chapterId) continue;
    let list = map.get(p.chapterId);
    if (!list) {
      list = [];
      map.set(p.chapterId, list);
    }
    list.push(p);
  }
  for (const list of map.values()) {
    list.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  }
  return map;
}

/**
 * Derive compact manual chapter boundary overrides from stored episodes.
 * Only chapters containing manual edits (`ep.isManual === true`) are exported.
 */
function extractManualOverridesFromEpisodes(episodes) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const byChapter = new Map();
  for (const ep of Array.isArray(episodes) ? episodes : []) {
    if (!ep?.bookId || !ep?.chapterId) continue;
    let list = byChapter.get(ep.chapterId);
    if (!list) {
      list = [];
      byChapter.set(ep.chapterId, list);
    }
    list.push(ep);
  }

  const overrides = [];
  for (const [chapterId, eps] of byChapter.entries()) {
    const ordered = [...eps].sort((a, b) => (a.localIndex ?? 0) - (b.localIndex ?? 0));
    if (!ordered.some((e) => e.isManual === true)) continue;
    const bookId = ordered[0].bookId;
    if (!isValidBookId(bookId) || !isValidChapterId(chapterId)) continue;

    const ranges = [];
    let cursor = 0;
    let validContiguous = true;
    for (const ep of ordered) {
      const len = Array.isArray(ep.paragraphIds) ? ep.paragraphIds.length : 0;
      if (len <= 0) {
        validContiguous = false;
        break;
      }
      ranges.push({
        startIdx: cursor,
        endIdx: cursor + len - 1,
        boundaryReason: typeof ep.boundaryReason === 'string' ? ep.boundaryReason : 'manual',
      });
      cursor += len;
    }

    if (validContiguous && ranges.length > 0) {
      overrides.push({
        bookId,
        chapterId,
        ranges,
      });
    }
  }

  overrides.sort((a, b) => a.chapterId.localeCompare(b.chapterId));
  return overrides;
}

/**
 * Build a clean, deterministic, versioned JSON User-State Backup payload from a readonly IDB snapshot.
 * Enforces Guardrail #1 (settings filtered through the exact same allowlist used on import).
 * Never includes EPUB, cover, or illustration Blobs or spoiler metadata for locked artwork.
 *
 * @param {{
 *   books?: Array<Record<string, any>>,
 *   episodes?: Array<Record<string, any>>,
 *   illustrations?: Array<Record<string, any>>,
 *   progress?: Array<Record<string, any>>,
 *   bookmarks?: Array<Record<string, any>>,
 *   settings?: Array<Record<string, any>>,
 *   exportedAt?: number,
 * }} snapshot
 */
export function buildBackupPayload({
  books = [],
  episodes = [],
  illustrations = [],
  progress = [],
  bookmarks = [],
  settings = [],
  exportedAt = Date.now(),
} = {}) {
  const safeSettings = {};
  const sortedSettings = [...(Array.isArray(settings) ? settings : [])]
    .filter((rec) => rec && typeof rec.key === 'string')
    .sort((a, b) => a.key.localeCompare(b.key));
  for (const rec of sortedSettings) {
    if (isValidAllowlistedSetting(rec.key, rec.value)) {
      safeSettings[rec.key] = rec.value;
    }
  }

  const safeBooks = [...(Array.isArray(books) ? books : [])]
    .filter((b) => b && isValidBookId(b.id) && typeof b.contentHash === 'string' && b.contentHash.length >= 16)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((b) => ({
      id: b.id,
      contentHash: b.contentHash,
      title: clampString(b.title || 'Untitled Volume', 400),
      author: clampString(b.author || '', 400),
      series: clampString(b.series || '', 300),
      volume: clampString(b.volume || '', 80),
      publisher: clampString(b.publisher || '', 300),
      language: clampString(b.language || '', 64),
      description: clampString(b.description || '', 8000),
      manualStatus:
        typeof b.manualStatus === 'string' && VALID_MANUAL_STATUSES.includes(b.manualStatus)
          ? b.manualStatus
          : null,
      lastOpenedAt: toNonNegTimestamp(b.lastOpenedAt, 0),
      updatedAt: toNonNegTimestamp(b.updatedAt, 0),
      fileName: clampString(b.fileName || '', 260),
    }));

  const safeProgress = [...(Array.isArray(progress) ? progress : [])]
    .filter(
      (p) =>
        p &&
        isValidBookId(p.bookId) &&
        isValidChapterId(p.chapterId) &&
        isValidParagraphId(p.paragraphId)
    )
    .sort((a, b) => a.bookId.localeCompare(b.bookId))
    .map((p) => ({
      bookId: p.bookId,
      chapterId: p.chapterId,
      episodeId: isValidEpisodeId(p.episodeId) ? p.episodeId : null,
      paragraphId: p.paragraphId,
      paragraphIndex: Number.isInteger(p.paragraphIndex) && p.paragraphIndex >= 0 ? p.paragraphIndex : 0,
      scrollOffset:
        Number.isFinite(p.scrollOffset) && p.scrollOffset >= 0 ? Math.round(p.scrollOffset) : 0,
      charOffset: Number.isInteger(p.charOffset) && p.charOffset >= 0 ? p.charOffset : 0,
      percent:
        Number.isFinite(p.percent) && p.percent >= 0
          ? Math.min(100, Math.round(p.percent * 10) / 10)
          : 0,
      mode:
        typeof p.mode === 'string' && VALID_READER_MODES.includes(p.mode)
          ? p.mode
          : DEFAULT_READER_MODE,
      completedEpisodeIds: Array.isArray(p.completedEpisodeIds)
        ? p.completedEpisodeIds.filter((id) => isValidEpisodeId(id))
        : [],
      completedAt: toNonNegTimestamp(p.completedAt, 0),
      updatedAt: toNonNegTimestamp(p.updatedAt, 0),
    }));

  const safeBookmarks = [];
  for (const bm of Array.isArray(bookmarks) ? bookmarks : []) {
    if (!bm || !isValidBookmarkId(bm.id)) continue;
    try {
      const norm = normalizeBookmarkInput(bm);
      safeBookmarks.push({
        id: bm.id,
        bookId: norm.bookId,
        chapterId: norm.chapterId,
        paragraphId: norm.paragraphId,
        kind: norm.kind,
        quoteText: norm.quoteText,
        noteText: norm.noteText,
        chapterTitle: norm.chapterTitle,
        createdAt: toNonNegTimestamp(bm.createdAt, 0),
        updatedAt: toNonNegTimestamp(bm.updatedAt, toNonNegTimestamp(bm.createdAt, 0)),
      });
    } catch {
      // Skip malformed legacy bookmark records cleanly
    }
  }
  safeBookmarks.sort((a, b) => a.id.localeCompare(b.id));

  // Strictly unlocked illustrations ONLY — zero Blobs, zero spoiler text
  const safeIllustrationUnlocks = [...(Array.isArray(illustrations) ? illustrations : [])]
    .filter(
      (ill) =>
        ill &&
        isValidIllustrationId(ill.id) &&
        isValidBookId(ill.bookId) &&
        ill.id.startsWith(`${ill.bookId}:`) &&
        Number.isFinite(ill.unlockedAt) &&
        ill.unlockedAt > 0
    )
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((ill) => ({
      id: ill.id,
      bookId: ill.bookId,
      unlockedAt: Math.trunc(ill.unlockedAt),
      unlockSource: VALID_UNLOCK_SOURCE_SET.has(ill.unlockSource)
        ? ill.unlockSource
        : UNLOCK_SOURCES.READING,
    }));

  const manualEpisodeOverrides = extractManualOverridesFromEpisodes(episodes);

  return {
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appDbVersion: DB_VERSION,
    exportedAt: toNonNegTimestamp(exportedAt, Date.now()),
    stats: {
      books: safeBooks.length,
      progress: safeProgress.length,
      bookmarks: safeBookmarks.length,
      illustrationUnlocks: safeIllustrationUnlocks.length,
      manualEpisodeOverrides: manualEpisodeOverrides.length,
      settings: Object.keys(safeSettings).length,
    },
    data: {
      settings: safeSettings,
      books: safeBooks,
      progress: safeProgress,
      bookmarks: safeBookmarks,
      illustrationUnlocks: safeIllustrationUnlocks,
      manualEpisodeOverrides,
    },
  };
}

/**
 * Strictly parse and validate a raw backup JSON string with size, depth, prototype-pollution,
 * schema version, canonical ID, and allowlisted settings checks.
 *
 * @param {string} rawText
 * @returns {{
 *   format: string,
 *   schemaVersion: number,
 *   appDbVersion: number,
 *   exportedAt: number,
 *   data: {
 *     settings: Record<string, any>,
 *     books: Array<Record<string, any>>,
 *     progress: Array<Record<string, any>>,
 *     bookmarks: Array<Record<string, any>>,
 *     illustrationUnlocks: Array<Record<string, any>>,
 *     manualEpisodeOverrides: Array<Record<string, any>>,
 *   },
 *   warnings: string[],
 *   ignoredSettingsCount: number,
 * }}
 */
export function parseAndValidateBackupJson(rawText) {
  if (typeof rawText !== 'string') {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_JSON,
      'Backup input must be a non-empty JSON string.',
      { userMessage: 'The selected backup file is empty or unreadable.' }
    );
  }

  const byteLength = measureUtf8Bytes(rawText);
  if (byteLength > MAX_BACKUP_BYTES) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_OVERSIZED,
      `Backup file (${byteLength} bytes) exceeds 15 MB limit.`,
      { userMessage: 'Backup file exceeds the 15 MB safety limit and cannot be imported.' }
    );
  }

  if (rawText.trim().length === 0) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_JSON,
      'Backup input must be a non-empty JSON string.',
      { userMessage: 'The selected backup file is empty or unreadable.' }
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new BackupError(
          BACKUP_ERROR_CODES.BACKUP_POLLUTION_DETECTED,
          `Forbidden key "${key}" detected in backup JSON.`,
          { userMessage: 'Backup file was rejected because it contains unsafe property names.' }
        );
      }
      return value;
    });
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_JSON,
      `Malformed backup JSON: ${err?.message || 'parse error'}`,
      {
        cause: err,
        userMessage: 'This file is not valid JSON. Please choose an LN Shelf JSON backup file.',
      }
    );
  }

  if (!isPlainObject(parsed)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_JSON,
      'Backup JSON root must be a plain object.',
      { userMessage: 'Backup file root must be a JSON object.' }
    );
  }

  assertSafeObjectTree(parsed, 0);

  if (parsed.format !== BACKUP_FORMAT) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_FORMAT,
      `Unsupported backup format: ${String(parsed.format)}`,
      { userMessage: 'This JSON file is not a valid LN Shelf backup.' }
    );
  }

  if (parsed.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_UNSUPPORTED_VERSION,
      `Unsupported backup schemaVersion: ${String(parsed.schemaVersion)}`,
      {
        userMessage: `Unsupported backup schema version (${String(parsed.schemaVersion)}). This version of LN Shelf supports schema v${BACKUP_SCHEMA_VERSION}.`,
      }
    );
  }

  if (!isPlainObject(parsed.data)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'Backup payload is missing a valid "data" object.',
      { userMessage: 'Backup file is missing its data section.' }
    );
  }

  const rawData = parsed.data;
  const warnings = [];

  // 1. Settings (strict allowlist)
  if (rawData.settings !== undefined && !isPlainObject(rawData.settings)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'data.settings must be a plain object.',
      { userMessage: 'Backup settings section is invalid.' }
    );
  }
  const cleanSettings = Object.create(null);
  let ignoredSettingsCount = 0;
  for (const [k, v] of Object.entries(rawData.settings || {})) {
    if (isValidAllowlistedSetting(k, v)) {
      cleanSettings[k] = v;
    } else {
      ignoredSettingsCount += 1;
    }
  }
  if (ignoredSettingsCount > 0) {
    warnings.push(
      `Ignored ${ignoredSettingsCount} unrecognized or invalid ${
        ignoredSettingsCount === 1 ? 'setting' : 'settings'
      } in backup.`
    );
  }

  // 2. Books
  if (!Array.isArray(rawData.books)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'data.books must be an array.',
      { userMessage: 'Backup books list is missing or malformed.' }
    );
  }
  const seenBookIds = new Set();
  const cleanBooks = [];
  for (const b of rawData.books) {
    if (!isPlainObject(b) || !isValidBookId(b.id)) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid book entry or bookId: ${String(b?.id)}`,
        { userMessage: 'Backup contains an invalid volume identifier.' }
      );
    }
    if (typeof b.contentHash !== 'string' || b.contentHash.trim().length < 16) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid contentHash for book ${b.id}.`,
        { userMessage: 'Backup contains a volume entry with an invalid content hash.' }
      );
    }
    if (seenBookIds.has(b.id)) continue;
    seenBookIds.add(b.id);

    const manualStatus =
      b.manualStatus === null || b.manualStatus === undefined || b.manualStatus === ''
        ? null
        : typeof b.manualStatus === 'string' && VALID_MANUAL_STATUSES.includes(b.manualStatus)
          ? b.manualStatus
          : null;
    if (
      b.manualStatus !== null &&
      b.manualStatus !== undefined &&
      b.manualStatus !== '' &&
      manualStatus === null
    ) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid manualStatus "${String(b.manualStatus)}" for book ${b.id}.`,
        { userMessage: 'Backup contains an invalid reading status value.' }
      );
    }

    cleanBooks.push({
      id: b.id,
      contentHash: b.contentHash.trim(),
      title: clampString(b.title || 'Untitled Volume', 400) || 'Untitled Volume',
      author: clampString(b.author || '', 400),
      series: clampString(b.series || '', 300),
      volume: clampString(b.volume || '', 80),
      publisher: clampString(b.publisher || '', 300),
      language: clampString(b.language || '', 64),
      description: clampString(b.description || '', 8000),
      manualStatus,
      lastOpenedAt: toNonNegTimestamp(b.lastOpenedAt, 0),
      updatedAt: toNonNegTimestamp(b.updatedAt, 0),
      fileName: clampString(b.fileName || '', 260),
    });
  }

  // 3. Progress
  if (!Array.isArray(rawData.progress)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'data.progress must be an array.',
      { userMessage: 'Backup reading progress list is missing or malformed.' }
    );
  }
  const seenProgressBookIds = new Set();
  const cleanProgress = [];
  for (const p of rawData.progress) {
    if (
      !isPlainObject(p) ||
      !isValidBookId(p.bookId) ||
      !isValidChapterId(p.chapterId) ||
      !isValidParagraphId(p.paragraphId)
    ) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid progress entry for bookId=${String(p?.bookId)}`,
        { userMessage: 'Backup contains a reading progress entry with invalid IDs.' }
      );
    }
    if (!p.chapterId.startsWith(`${p.bookId}:`) || !p.paragraphId.startsWith(`${p.chapterId}:`)) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Mismatched progress ID hierarchy for bookId=${p.bookId}`,
        { userMessage: 'Backup contains inconsistent chapter/paragraph progress anchors.' }
      );
    }
    if (p.mode !== undefined && (typeof p.mode !== 'string' || !VALID_READER_MODES.includes(p.mode))) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid reader mode "${String(p.mode)}" in progress.`,
        { userMessage: 'Backup contains an unsupported reading mode.' }
      );
    }
    if (seenProgressBookIds.has(p.bookId)) continue;
    seenProgressBookIds.add(p.bookId);

    const completedEpisodeIds = Array.isArray(p.completedEpisodeIds)
      ? p.completedEpisodeIds.filter((epId) => isValidEpisodeId(epId) && epId.startsWith(`${p.bookId}:`))
      : [];

    cleanProgress.push({
      bookId: p.bookId,
      chapterId: p.chapterId,
      episodeId:
        typeof p.episodeId === 'string' &&
        isValidEpisodeId(p.episodeId) &&
        p.episodeId.startsWith(`${p.bookId}:`)
          ? p.episodeId
          : null,
      paragraphId: p.paragraphId,
      paragraphIndex:
        Number.isInteger(p.paragraphIndex) && p.paragraphIndex >= 0 ? p.paragraphIndex : 0,
      scrollOffset:
        Number.isFinite(p.scrollOffset) && p.scrollOffset >= 0 ? Math.round(p.scrollOffset) : 0,
      charOffset: Number.isInteger(p.charOffset) && p.charOffset >= 0 ? p.charOffset : 0,
      percent:
        Number.isFinite(p.percent) && p.percent >= 0
          ? Math.min(100, Math.round(p.percent * 10) / 10)
          : 0,
      mode: VALID_READER_MODES.includes(p.mode) ? p.mode : DEFAULT_READER_MODE,
      completedEpisodeIds,
      completedAt: toNonNegTimestamp(p.completedAt, 0),
      updatedAt: toNonNegTimestamp(p.updatedAt, 0),
    });
  }

  // 4. Bookmarks
  if (!Array.isArray(rawData.bookmarks)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'data.bookmarks must be an array.',
      { userMessage: 'Backup bookmarks list is missing or malformed.' }
    );
  }
  const seenBookmarkIds = new Set();
  const cleanBookmarks = [];
  for (const bm of rawData.bookmarks) {
    if (!isPlainObject(bm) || !isValidBookmarkId(bm.id)) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid bookmark ID: ${String(bm?.id)}`,
        { userMessage: 'Backup contains an invalid bookmark identifier.' }
      );
    }
    if (seenBookmarkIds.has(bm.id)) continue;
    seenBookmarkIds.add(bm.id);

    let normalized;
    try {
      normalized = normalizeBookmarkInput(bm);
    } catch (err) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid bookmark record ${bm.id}: ${err?.message || 'validation error'}`,
        { cause: err, userMessage: 'Backup contains a malformed bookmark or note record.' }
      );
    }

    const createdAt = toNonNegTimestamp(bm.createdAt, 0);
    const updatedAt = toNonNegTimestamp(bm.updatedAt, createdAt);
    cleanBookmarks.push({
      id: bm.id,
      bookId: normalized.bookId,
      chapterId: normalized.chapterId,
      paragraphId: normalized.paragraphId,
      kind: normalized.kind,
      quoteText: normalized.quoteText,
      noteText: normalized.noteText,
      chapterTitle: normalized.chapterTitle,
      createdAt,
      updatedAt,
    });
  }

  // 5. Illustration Unlocks
  if (!Array.isArray(rawData.illustrationUnlocks)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'data.illustrationUnlocks must be an array.',
      { userMessage: 'Backup illustration unlocks list is missing or malformed.' }
    );
  }
  const seenIllIds = new Set();
  const cleanIllustrationUnlocks = [];
  for (const ill of rawData.illustrationUnlocks) {
    if (
      !isPlainObject(ill) ||
      !isValidIllustrationId(ill.id) ||
      !isValidBookId(ill.bookId) ||
      !ill.id.startsWith(`${ill.bookId}:`)
    ) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid illustration unlock entry: ${String(ill?.id)}`,
        { userMessage: 'Backup contains an invalid illustration unlock entry.' }
      );
    }
    const unlockedAt = toNonNegTimestamp(ill.unlockedAt, 0);
    if (unlockedAt <= 0) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Illustration unlock ${ill.id} must have unlockedAt > 0.`,
        { userMessage: 'Backup contains an illustration unlock with an invalid timestamp.' }
      );
    }
    if (!VALID_UNLOCK_SOURCE_SET.has(ill.unlockSource)) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid unlockSource "${String(ill.unlockSource)}" for ${ill.id}.`,
        { userMessage: 'Backup contains an unsupported illustration unlock source.' }
      );
    }
    if (seenIllIds.has(ill.id)) continue;
    seenIllIds.add(ill.id);

    cleanIllustrationUnlocks.push({
      id: ill.id,
      bookId: ill.bookId,
      unlockedAt,
      unlockSource: ill.unlockSource,
    });
  }

  // 6. Manual Episode Overrides
  if (
    rawData.manualEpisodeOverrides !== undefined &&
    !Array.isArray(rawData.manualEpisodeOverrides)
  ) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      'data.manualEpisodeOverrides must be an array.',
      { userMessage: 'Backup manual episode overrides section is malformed.' }
    );
  }
  const seenOverrideChapters = new Set();
  const cleanOverrides = [];
  for (const ov of rawData.manualEpisodeOverrides || []) {
    if (
      !isPlainObject(ov) ||
      !isValidBookId(ov.bookId) ||
      !isValidChapterId(ov.chapterId) ||
      !ov.chapterId.startsWith(`${ov.bookId}:`) ||
      !Array.isArray(ov.ranges) ||
      ov.ranges.length === 0
    ) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
        `Invalid manualEpisodeOverride for chapter ${String(ov?.chapterId)}`,
        { userMessage: 'Backup contains malformed manual episode boundary data.' }
      );
    }
    if (seenOverrideChapters.has(ov.chapterId)) continue;
    seenOverrideChapters.add(ov.chapterId);

    const ranges = [];
    let expectedStart = 0;
    for (const r of ov.ranges) {
      if (
        !isPlainObject(r) ||
        !Number.isInteger(r.startIdx) ||
        !Number.isInteger(r.endIdx) ||
        r.startIdx !== expectedStart ||
        r.endIdx < r.startIdx
      ) {
        throw new BackupError(
          BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
          `Non-contiguous episode range in manual override for ${ov.chapterId}.`,
          { userMessage: 'Backup contains invalid or overlapping episode ranges.' }
        );
      }
      ranges.push({
        startIdx: r.startIdx,
        endIdx: r.endIdx,
        boundaryReason:
          typeof r.boundaryReason === 'string' && r.boundaryReason.trim()
            ? r.boundaryReason.trim().slice(0, 32)
            : 'manual',
      });
      expectedStart = r.endIdx + 1;
    }

    cleanOverrides.push({
      bookId: ov.bookId,
      chapterId: ov.chapterId,
      ranges,
    });
  }

  return Object.freeze({
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appDbVersion: Number.isInteger(parsed.appDbVersion) ? parsed.appDbVersion : DB_VERSION,
    exportedAt: toNonNegTimestamp(parsed.exportedAt, 0),
    data: Object.freeze({
      settings: Object.freeze(cleanSettings),
      books: Object.freeze(cleanBooks),
      progress: Object.freeze(cleanProgress),
      bookmarks: Object.freeze(cleanBookmarks),
      illustrationUnlocks: Object.freeze(cleanIllustrationUnlocks),
      manualEpisodeOverrides: Object.freeze(cleanOverrides),
    }),
    warnings: Object.freeze(warnings),
    ignoredSettingsCount,
  });
}

/**
 * Rebuild a complete, schema-validated episode list for a single local book,
 * applying manual overrides where specified and automatic segmentation where reset,
 * and refreshing all cross-chapter Cold Opens.
 */
function rebuildBookEpisodesList({
  book,
  chapters,
  paragraphsByChapter,
  existingEpisodesByChapter,
  overrideRangesByChapter,
  resetAllOtherManual,
  targetWords,
  now,
  warnings,
}) {
  const orderedChapters = [...chapters].sort((a, b) => (a.spineIndex ?? 0) - (b.spineIndex ?? 0));
  const rawBookEpisodes = [];
  let appliedOverrideCount = 0;
  let resetChapterCount = 0;
  let hasAnyManual = false;

  for (const ch of orderedChapters) {
    const chParagraphs = paragraphsByChapter.get(ch.id) || [];
    if (chParagraphs.length === 0) continue;

    const existingChEps = [...(existingEpisodesByChapter.get(ch.id) || [])].sort(
      (a, b) => (a.localIndex ?? 0) - (b.localIndex ?? 0)
    );
    const existingHasManual = existingChEps.some((e) => e.isManual === true);
    const overrideRanges = overrideRangesByChapter.get(ch.id) || null;

    let chEpisodes = null;

    if (overrideRanges) {
      const lastRange = overrideRanges[overrideRanges.length - 1];
      if (lastRange.endIdx === chParagraphs.length - 1) {
        try {
          const built = buildEpisodesFromBoundaries({
            bookId: book.id,
            chapter: ch,
            paragraphs: chParagraphs,
            ranges: overrideRanges,
            globalIndexStart: rawBookEpisodes.length,
            now,
            isManual: true,
          });
          validateEpisodePartition(ch, chParagraphs, built);
          chEpisodes = built;
          appliedOverrideCount += 1;
          hasAnyManual = true;
        } catch (err) {
          warnings.push(
            `Skipped manual episode override for chapter "${ch.title || ch.id}" (${err?.message || 'partition mismatch'}).`
          );
        }
      } else {
        warnings.push(
          `Skipped manual episode override for chapter "${ch.title || ch.id}" (paragraph count mismatch: expected ${lastRange.endIdx + 1}, found ${chParagraphs.length}).`
        );
      }
    }

    if (!chEpisodes) {
      const needsAutoRebuild =
        (resetAllOtherManual && existingHasManual) || existingChEps.length === 0;
      if (needsAutoRebuild) {
        const autoEps = segmentChapterIntoEpisodes({
          bookId: book.id,
          chapter: ch,
          paragraphs: chParagraphs,
          targetWords,
          globalIndexStart: rawBookEpisodes.length,
          now,
        });
        validateEpisodePartition(ch, chParagraphs, autoEps);
        chEpisodes = autoEps;
        if (existingHasManual) {
          resetChapterCount += 1;
        }
      } else {
        chEpisodes = existingChEps.map((ep) => ({ ...ep }));
        if (existingHasManual) {
          hasAnyManual = true;
        }
      }
    }

    for (const ep of chEpisodes) {
      rawBookEpisodes.push(ep);
    }
  }

  // Renumber contiguous globalIndex + refresh cross-chapter Cold Opens
  const finalEpisodes = rawBookEpisodes.map((ep, idx) => {
    const prevEp = idx > 0 ? rawBookEpisodes[idx - 1] : null;
    const chParagraphs = paragraphsByChapter.get(ep.chapterId) || [];
    const prevChParagraphs = prevEp ? paragraphsByChapter.get(prevEp.chapterId) || [] : null;
    const coldOpen = buildEpisodeColdOpen(ep, chParagraphs, prevEp, prevChParagraphs);
    const finalized = {
      ...ep,
      globalIndex: idx,
      coldOpen,
    };
    validateStoreRecord(STORES.EPISODES, finalized);
    return finalized;
  });

  return {
    episodes: finalEpisodes,
    appliedOverrideCount,
    resetChapterCount,
    hasAnyManual,
  };
}

/**
 * Compute a deterministic, side-effect-free Dry-Run Restore Plan from a validated backup
 * and a live readonly IndexedDB snapshot.
 *
 * Enforces:
 * - Refinement #2: Never deletes `STORES.BOOKS` and never inserts orphaned records for unmatched volumes.
 * - Guardrail #2: Rebuilds reset manual chapters into valid automatic episodes on every local book
 *   (including local books absent from the backup) so no book ever ends up with 0 episodes.
 *
 * @param {ReturnType<typeof parseAndValidateBackupJson>} validatedBackup
 * @param {{
 *   books: Array<Record<string, any>>,
 *   chapters: Array<Record<string, any>>,
 *   paragraphs: Array<Record<string, any>>,
 *   episodes: Array<Record<string, any>>,
 *   illustrations: Array<Record<string, any>>,
 *   progress: Array<Record<string, any>>,
 *   bookmarks: Array<Record<string, any>>,
 *   settings: Array<Record<string, any>>,
 * }} liveSnapshot
 * @param {{ mode?: 'merge' | 'replace', now?: number }} [options]
 */
export function planBackupRestore(
  validatedBackup,
  liveSnapshot,
  { mode = 'merge', now = Date.now() } = {}
) {
  if (!RESTORE_MODES.includes(mode)) {
    throw new BackupError(
      BACKUP_ERROR_CODES.BACKUP_INVALID_SCHEMA,
      `Unsupported restore mode: ${String(mode)}`,
      { userMessage: 'Please choose either Merge or Replace restore mode.' }
    );
  }

  const warnings = [...(validatedBackup.warnings || [])];
  const bData = validatedBackup.data;

  const localBooks = Array.isArray(liveSnapshot?.books) ? liveSnapshot.books : [];
  const localChapters = Array.isArray(liveSnapshot?.chapters) ? liveSnapshot.chapters : [];
  const localParagraphs = Array.isArray(liveSnapshot?.paragraphs) ? liveSnapshot.paragraphs : [];
  const localEpisodes = Array.isArray(liveSnapshot?.episodes) ? liveSnapshot.episodes : [];
  const localIllustrations = Array.isArray(liveSnapshot?.illustrations)
    ? liveSnapshot.illustrations
    : [];
  const localProgress = Array.isArray(liveSnapshot?.progress) ? liveSnapshot.progress : [];
  const localBookmarks = Array.isArray(liveSnapshot?.bookmarks) ? liveSnapshot.bookmarks : [];
  const localSettings = Array.isArray(liveSnapshot?.settings) ? liveSnapshot.settings : [];

  // Index local records
  const localBookById = new Map(localBooks.map((b) => [b.id, b]));
  const localBookByHash = new Map(localBooks.map((b) => [b.contentHash, b]));
  const localChaptersByBook = new Map();
  for (const ch of localChapters) {
    let arr = localChaptersByBook.get(ch.bookId);
    if (!arr) {
      arr = [];
      localChaptersByBook.set(ch.bookId, arr);
    }
    arr.push(ch);
  }
  const paragraphsByChapter = groupParagraphsByChapter(localParagraphs);
  const localParagraphIdSet = new Set(localParagraphs.map((p) => p.id));
  const localParagraphsByBook = new Map();
  for (const p of localParagraphs) {
    let arr = localParagraphsByBook.get(p.bookId);
    if (!arr) {
      arr = [];
      localParagraphsByBook.set(p.bookId, arr);
    }
    arr.push(p);
  }
  const localEpisodesByBook = new Map();
  const localEpisodesByChapter = new Map();
  for (const ep of localEpisodes) {
    let bArr = localEpisodesByBook.get(ep.bookId);
    if (!bArr) {
      bArr = [];
      localEpisodesByBook.set(ep.bookId, bArr);
    }
    bArr.push(ep);
    let cArr = localEpisodesByChapter.get(ep.chapterId);
    if (!cArr) {
      cArr = [];
      localEpisodesByChapter.set(ep.chapterId, cArr);
    }
    cArr.push(ep);
  }
  const localIllById = new Map(localIllustrations.map((ill) => [ill.id, ill]));
  const localProgressByBook = new Map(localProgress.map((p) => [p.bookId, p]));
  const localBookmarkById = new Map(localBookmarks.map((bm) => [bm.id, bm]));
  const localSettingByKey = new Map(localSettings.map((s) => [s.key, s]));

  // 1. Match backed-up books against locally imported volumes
  const matchedBooks = [];
  const unmatchedBooks = [];
  /** @type {Map<string, Record<string, any>>} backupBookId -> localBook */
  const matchedLocalBookByBackupId = new Map();
  /** @type {Map<string, Record<string, any>>} localBookId -> backupBook */
  const backupBookByLocalId = new Map();

  for (const bBook of bData.books) {
    const localMatch = localBookById.get(bBook.id) || localBookByHash.get(bBook.contentHash) || null;
    if (localMatch) {
      matchedLocalBookByBackupId.set(bBook.id, localMatch);
      backupBookByLocalId.set(localMatch.id, bBook);
      matchedBooks.push(
        Object.freeze({
          id: localMatch.id,
          title: localMatch.title || bBook.title,
          backupTitle: bBook.title,
        })
      );
    } else {
      unmatchedBooks.push(
        Object.freeze({
          id: bBook.id,
          title: bBook.title,
          fileName: bBook.fileName || '',
          contentHash: bBook.contentHash,
        })
      );
    }
  }

  if (unmatchedBooks.length > 0) {
    warnings.push(
      `${unmatchedBooks.length} backed-up ${
        unmatchedBooks.length === 1 ? 'volume is' : 'volumes are'
      } not imported locally and will be skipped without creating broken entries. Re-import ${
        unmatchedBooks.length === 1 ? 'its EPUB' : 'those EPUBs'
      } to restore their reading data.`
    );
  }

  // Helper to resolve a backup bookId to its matched local bookId (if any)
  function resolveMatchedLocalBookId(backupBookId) {
    const matched = matchedLocalBookByBackupId.get(backupBookId);
    if (matched) return matched.id;
    // Also allow records referencing a local book directly even if omitted from data.books
    if (localBookById.has(backupBookId)) return backupBookId;
    return null;
  }

  // 2. Plan Settings
  const settingsWrites = [];
  let settingsAdded = 0;
  let settingsUpdated = 0;
  let settingsPreserved = 0;
  const effectiveSettingsMap = new Map(Object.entries(DEFAULT_SETTINGS));
  for (const s of localSettings) {
    effectiveSettingsMap.set(s.key, s.value);
  }

  if (mode === 'replace') {
    // Write canonical defaults merged with validated backup settings
    const nextSettingsObj = { ...DEFAULT_SETTINGS, ...bData.settings };
    for (const [k, v] of Object.entries(nextSettingsObj)) {
      if (!isValidAllowlistedSetting(k, v)) continue;
      // Drop book-scoped settings for books not present locally in Replace mode
      const m = BOOK_SCOPED_SETTING_RE.exec(k);
      if (m && !localBookById.has(m[1])) continue;
      const rec = { key: k, value: v, updatedAt: now };
      validateStoreRecord(STORES.SETTINGS, rec);
      settingsWrites.push(rec);
      effectiveSettingsMap.set(k, v);
      if (Object.prototype.hasOwnProperty.call(bData.settings, k)) {
        if (localSettingByKey.has(k)) settingsUpdated += 1;
        else settingsAdded += 1;
      }
    }
  } else {
    for (const [k, v] of Object.entries(bData.settings)) {
      const m = BOOK_SCOPED_SETTING_RE.exec(k);
      if (m && !localBookById.has(m[1])) continue;
      const existing = localSettingByKey.get(k);
      if (!existing || existing.value !== v) {
        const rec = { key: k, value: v, updatedAt: now };
        validateStoreRecord(STORES.SETTINGS, rec);
        settingsWrites.push(rec);
        effectiveSettingsMap.set(k, v);
        if (existing) settingsUpdated += 1;
        else settingsAdded += 1;
      } else {
        settingsPreserved += 1;
      }
    }
  }

  const effectiveTargetWords = normalizeTargetWords(
    effectiveSettingsMap.get(SETTING_KEYS.EPISODE_TARGET_WORDS) ?? DEFAULT_EPISODE_TARGET_WORDS
  ).targetWords;

  // 3. Plan Manual Episode Overrides (and Guardrail #2 automatic resets in Replace mode)
  /** @type {Map<string, Map<string, Array<Record<string, any>>>>} localBookId -> (chapterId -> ranges) */
  const backupOverridesByLocalBook = new Map();
  let overridesSkippedUnmatched = 0;

  for (const ov of bData.manualEpisodeOverrides) {
    const localBookId = resolveMatchedLocalBookId(ov.bookId);
    if (!localBookId) {
      overridesSkippedUnmatched += 1;
      continue;
    }
    const existingChEps = localEpisodesByChapter.get(ov.chapterId) || [];
    const localHasManual = existingChEps.some((e) => e.isManual === true);
    if (mode === 'merge' && localHasManual) {
      // Preserve existing local manual episode boundaries in Merge mode
      continue;
    }
    let chMap = backupOverridesByLocalBook.get(localBookId);
    if (!chMap) {
      chMap = new Map();
      backupOverridesByLocalBook.set(localBookId, chMap);
    }
    chMap.set(ov.chapterId, ov.ranges);
  }

  /** @type {Array<{ bookId: string, episodes: Array<Record<string, any>>, episodeCount: number, hasManualEpisodeEdits: boolean, episodesGeneratedAt: number, targetWords: number }>} */
  const episodeReplacements = [];
  /** @type {Map<string, Array<Record<string, any>>>} post-restore episodes per local bookId */
  const postRestoreEpisodesByBook = new Map();
  let episodeOverridesApplied = 0;
  let episodeChaptersReset = 0;

  for (const book of localBooks) {
    const chList = localChaptersByBook.get(book.id) || [];
    const existingBookEps = [...(localEpisodesByBook.get(book.id) || [])].sort(
      (a, b) => (a.globalIndex ?? 0) - (b.globalIndex ?? 0)
    );
    const chOverrideMap = backupOverridesByLocalBook.get(book.id) || new Map();
    const localHasAnyManual =
      existingBookEps.some((e) => e.isManual === true) || Boolean(book.hasManualEpisodeEdits);
    const bookHasParagraphs = (localParagraphsByBook.get(book.id) || []).length > 0;
    const needsRebuild =
      chOverrideMap.size > 0 ||
      (mode === 'replace' && (localHasAnyManual || (bookHasParagraphs && existingBookEps.length === 0)));

    if (!needsRebuild) {
      postRestoreEpisodesByBook.set(book.id, existingBookEps);
      continue;
    }

    const rebuilt = rebuildBookEpisodesList({
      book,
      chapters: chList,
      paragraphsByChapter,
      existingEpisodesByChapter: localEpisodesByChapter,
      overrideRangesByChapter: chOverrideMap,
      resetAllOtherManual: mode === 'replace',
      targetWords: effectiveTargetWords,
      now,
      warnings,
    });

    if (bookHasParagraphs && rebuilt.episodes.length === 0) {
      throw new BackupError(
        BACKUP_ERROR_CODES.BACKUP_RESTORE_FAILED,
        `Refused to leave book ${book.id} with 0 episodes.`,
        { userMessage: 'Restore aborted to protect episode integrity.' }
      );
    }

    postRestoreEpisodesByBook.set(book.id, rebuilt.episodes);
    episodeOverridesApplied += rebuilt.appliedOverrideCount;
    episodeChaptersReset += rebuilt.resetChapterCount;

    if (
      rebuilt.appliedOverrideCount > 0 ||
      rebuilt.resetChapterCount > 0 ||
      (mode === 'replace' && existingBookEps.length === 0 && rebuilt.episodes.length > 0)
    ) {
      episodeReplacements.push({
        bookId: book.id,
        episodes: rebuilt.episodes,
        episodeCount: rebuilt.episodes.length,
        hasManualEpisodeEdits: rebuilt.hasAnyManual,
        episodesGeneratedAt: now,
        targetWords: effectiveTargetWords,
      });
    }
  }

  const episodeReplacementByBook = new Map(episodeReplacements.map((r) => [r.bookId, r]));

  // 4. Plan Book User-Metadata Patches (NEVER deletes STORES.BOOKS — Refinement #2)
  const bookPatches = [];
  let booksUpdated = 0;
  let booksPreserved = 0;

  for (const localBook of localBooks) {
    const bBook = backupBookByLocalId.get(localBook.id) || null;
    const epRepl = episodeReplacementByBook.get(localBook.id) || null;
    const patch = {};
    let metaChanged = false;

    if (bBook) {
      const localUpdatedAt = toNonNegTimestamp(localBook.updatedAt, 0);
      const shouldApplyMeta = mode === 'replace' || bBook.updatedAt > localUpdatedAt;

      if (shouldApplyMeta) {
        patch.title = bBook.title;
        patch.sortTitle = normalizeSortTitle(bBook.title);
        patch.author = bBook.author;
        patch.authors = parseAuthorsList(bBook.author);
        patch.series = bBook.series;
        patch.volume = bBook.volume;
        patch.publisher = bBook.publisher;
        patch.language = bBook.language;
        patch.description = bBook.description;
        patch.manualStatus = bBook.manualStatus;
        patch.updatedAt = bBook.updatedAt || now;
        metaChanged = true;
      }

      const nextLastOpened =
        mode === 'replace'
          ? bBook.lastOpenedAt
          : Math.max(toNonNegTimestamp(localBook.lastOpenedAt, 0), bBook.lastOpenedAt);
      if (nextLastOpened !== toNonNegTimestamp(localBook.lastOpenedAt, 0)) {
        patch.lastOpenedAt = nextLastOpened;
        metaChanged = true;
      }
    }

    if (epRepl) {
      patch.episodeCount = epRepl.episodeCount;
      patch.hasManualEpisodeEdits = epRepl.hasManualEpisodeEdits;
      patch.episodesGeneratedAt = epRepl.episodesGeneratedAt;
      patch.episodeSettingsSnapshot = {
        targetWords: epRepl.targetWords,
        algorithmVersion: EPISODE_ALGORITHM_VERSION,
      };
    }

    if (metaChanged || epRepl) {
      bookPatches.push({ bookId: localBook.id, patch });
      if (metaChanged) booksUpdated += 1;
      else booksPreserved += 1;
    } else if (bBook) {
      booksPreserved += 1;
    }
  }

  // 5. Plan Reading Progress (Refinement #2: matched books ONLY; re-anchored & reconciled)
  const progressWrites = [];
  let progressAdded = 0;
  let progressUpdated = 0;
  let progressPreserved = 0;
  let progressSkipped = 0;

  for (const bProg of bData.progress) {
    const localBookId = resolveMatchedLocalBookId(bProg.bookId);
    if (!localBookId) {
      progressSkipped += 1;
      continue;
    }
    const targetEpisodes = postRestoreEpisodesByBook.get(localBookId) || [];
    if (targetEpisodes.length === 0) {
      progressSkipped += 1;
      continue;
    }

    const existing = localProgressByBook.get(localBookId) || null;
    const localPrevEps = localEpisodesByBook.get(localBookId) || [];

    // Reconcile backup completedEpisodeIds against post-restore episodes
    const backupCompletedReconciled = reconcileCompletedEpisodeIds(
      null,
      bProg.completedEpisodeIds,
      targetEpisodes
    );
    const localCompletedReconciled = existing
      ? reconcileCompletedEpisodeIds(localPrevEps, existing.completedEpisodeIds, targetEpisodes)
      : [];

    if (mode === 'merge' && existing && existing.updatedAt >= bProg.updatedAt) {
      // Local progress is newer or equal — preserve position, union completedEpisodeIds if backup adds any
      const mergedCompleted = [...new Set([...localCompletedReconciled, ...backupCompletedReconciled])];
      const existingReanchored = resolveAnchorToEpisode(targetEpisodes, {
        chapterId: existing.chapterId,
        paragraphId: existing.paragraphId,
      });
      const reanchoredEp = existingReanchored?.episode || null;
      const needsUpdate =
        mergedCompleted.length !== (existing.completedEpisodeIds?.length || 0) ||
        (reanchoredEp !== null && reanchoredEp.id !== existing.episodeId);

      if (needsUpdate && reanchoredEp) {
        const ep = reanchoredEp;
        const pIdx = Math.max(0, ep.paragraphIds.indexOf(existing.paragraphId));
        const rec = {
          ...existing,
          bookId: localBookId,
          chapterId: ep.chapterId,
          episodeId: ep.id,
          paragraphIndex: pIdx,
          completedEpisodeIds: mergedCompleted,
          completedAt: Math.max(
            toNonNegTimestamp(existing.completedAt, 0),
            toNonNegTimestamp(bProg.completedAt, 0)
          ),
        };
        validateStoreRecord(STORES.PROGRESS, rec);
        progressWrites.push(rec);
        progressUpdated += 1;
      } else {
        progressPreserved += 1;
      }
      continue;
    }

    // Apply backup progress (either Replace mode, missing locally, or backup is newer)
    const resolvedAnchor = resolveAnchorToEpisode(targetEpisodes, {
      chapterId: bProg.chapterId,
      paragraphId: bProg.paragraphId,
    });
    const ep = resolvedAnchor?.episode || targetEpisodes[0] || null;

    if (!ep) {
      progressSkipped += 1;
      continue;
    }

    const resolvedPid = localParagraphIdSet.has(bProg.paragraphId)
      ? bProg.paragraphId
      : ep.startParagraphId;
    const pIdx = Math.max(0, ep.paragraphIds.indexOf(resolvedPid));
    const totalBookParas = (localParagraphsByBook.get(localBookId) || []).length;
    const mergedCompleted =
      mode === 'merge'
        ? [...new Set([...localCompletedReconciled, ...backupCompletedReconciled])]
        : backupCompletedReconciled;

    let globalParaIdx = 0;
    for (const item of targetEpisodes) {
      if (item.id === ep.id) {
        globalParaIdx += pIdx;
        break;
      }
      globalParaIdx += Array.isArray(item.paragraphIds) ? item.paragraphIds.length : 0;
    }

    const completedAt =
      mode === 'merge'
        ? Math.max(
            toNonNegTimestamp(existing?.completedAt, 0),
            toNonNegTimestamp(bProg.completedAt, 0)
          )
        : bProg.completedAt;

    const percent =
      completedAt > 0
        ? 100
        : totalBookParas > 0
          ? computeBookProgressPercent({
              globalParagraphIndex: globalParaIdx,
              totalParagraphs: totalBookParas,
              isBookCompleted: false,
            })
          : bProg.percent;

    const nextProgress = {
      bookId: localBookId,
      chapterId: ep.chapterId,
      episodeId: ep.id,
      paragraphId: resolvedPid,
      paragraphIndex: pIdx,
      globalParagraphIndex: globalParaIdx,
      scrollOffset: resolvedPid === bProg.paragraphId ? bProg.scrollOffset : 0,
      charOffset: resolvedPid === bProg.paragraphId ? bProg.charOffset : 0,
      percent,
      mode: bProg.mode,
      completedEpisodeIds: mergedCompleted,
      completedAt,
      updatedAt: bProg.updatedAt || now,
    };
    validateStoreRecord(STORES.PROGRESS, nextProgress);
    progressWrites.push(nextProgress);
    if (existing) progressUpdated += 1;
    else progressAdded += 1;
  }

  // In Merge mode, also re-anchor any existing local progress whose book's episodes changed
  if (mode === 'merge') {
    const writtenProgressBooks = new Set(progressWrites.map((p) => p.bookId));
    for (const epRepl of episodeReplacements) {
      if (writtenProgressBooks.has(epRepl.bookId)) continue;
      const existing = localProgressByBook.get(epRepl.bookId);
      if (!existing) continue;
      const resolved = resolveAnchorToEpisode(epRepl.episodes, {
        chapterId: existing.chapterId,
        paragraphId: existing.paragraphId,
      });
      const resolvedEp = resolved?.episode || null;
      if (!resolvedEp) continue;
      const localPrevEps = localEpisodesByBook.get(epRepl.bookId) || [];
      const rec = {
        ...existing,
        chapterId: resolvedEp.chapterId,
        episodeId: resolvedEp.id,
        paragraphIndex: Math.max(0, resolvedEp.paragraphIds.indexOf(existing.paragraphId)),
        completedEpisodeIds: reconcileCompletedEpisodeIds(
          localPrevEps,
          existing.completedEpisodeIds,
          epRepl.episodes
        ),
      };
      validateStoreRecord(STORES.PROGRESS, rec);
      progressWrites.push(rec);
    }
  }

  // 6. Plan Bookmarks (Refinement #2: matched books & valid local paragraphIds ONLY)
  const bookmarkWrites = [];
  let bookmarksAdded = 0;
  let bookmarksUpdated = 0;
  let bookmarksPreserved = 0;
  let bookmarksSkipped = 0;

  for (const bBm of bData.bookmarks) {
    const localBookId = resolveMatchedLocalBookId(bBm.bookId);
    if (!localBookId || !localParagraphIdSet.has(bBm.paragraphId)) {
      bookmarksSkipped += 1;
      continue;
    }

    const existing = localBookmarkById.get(bBm.id) || null;
    if (mode === 'merge' && existing) {
      if (bBm.updatedAt > toNonNegTimestamp(existing.updatedAt, 0)) {
        const nextBm = {
          ...bBm,
          bookId: localBookId,
          createdAt: toNonNegTimestamp(existing.createdAt, bBm.createdAt || now),
          updatedAt: bBm.updatedAt,
        };
        validateStoreRecord(STORES.BOOKMARKS, nextBm);
        bookmarkWrites.push(nextBm);
        bookmarksUpdated += 1;
      } else {
        bookmarksPreserved += 1;
      }
    } else {
      const nextBm = {
        ...bBm,
        bookId: localBookId,
        createdAt: bBm.createdAt || now,
        updatedAt: bBm.updatedAt || bBm.createdAt || now,
      };
      validateStoreRecord(STORES.BOOKMARKS, nextBm);
      bookmarkWrites.push(nextBm);
      if (existing) bookmarksUpdated += 1;
      else bookmarksAdded += 1;
    }
  }

  // 7. Plan Illustration Unlocks (in-place metadata updates ONLY — Blob bytes untouched)
  /** @type {Array<{ id: string, bookId: string, unlockedAt: number, unlockSource: string }>} */
  const illustrationUnlockUpdates = [];
  let unlocksAdded = 0;
  let unlocksUpdated = 0;
  let unlocksPreserved = 0;
  let unlocksSkipped = 0;

  for (const bIll of bData.illustrationUnlocks) {
    const localBookId = resolveMatchedLocalBookId(bIll.bookId);
    const localIll = localBookId ? localIllById.get(bIll.id) : null;
    if (!localBookId || !localIll) {
      unlocksSkipped += 1;
      continue;
    }

    if (mode === 'replace') {
      illustrationUnlockUpdates.push({
        id: localIll.id,
        bookId: localBookId,
        unlockedAt: bIll.unlockedAt,
        unlockSource: bIll.unlockSource,
      });
      if (localIll.unlockedAt > 0) unlocksUpdated += 1;
      else unlocksAdded += 1;
      continue;
    }

    // Merge mode: strictly monotonic unlock union, preferring 'reading' over 'manual-spoiler-override'
    const localUnlocked = Number.isFinite(localIll.unlockedAt) && localIll.unlockedAt > 0;
    if (!localUnlocked) {
      illustrationUnlockUpdates.push({
        id: localIll.id,
        bookId: localBookId,
        unlockedAt: bIll.unlockedAt,
        unlockSource: bIll.unlockSource,
      });
      unlocksAdded += 1;
    } else {
      const localIsReading = localIll.unlockSource === UNLOCK_SOURCES.READING;
      const backupIsReading = bIll.unlockSource === UNLOCK_SOURCES.READING;
      if (!localIsReading && backupIsReading) {
        // Upgrade manual spoiler override to genuine reading unlock timestamp
        illustrationUnlockUpdates.push({
          id: localIll.id,
          bookId: localBookId,
          unlockedAt: bIll.unlockedAt,
          unlockSource: UNLOCK_SOURCES.READING,
        });
        unlocksUpdated += 1;
      } else {
        unlocksPreserved += 1;
      }
    }
  }

  const replacedLocalUnlockedCount =
    mode === 'replace'
      ? localIllustrations.filter((ill) => Number.isFinite(ill.unlockedAt) && ill.unlockedAt > 0)
          .length
      : 0;

  return Object.freeze({
    mode,
    exportedAt: validatedBackup.exportedAt,
    schemaVersion: validatedBackup.schemaVersion,
    matchedBooks: Object.freeze(matchedBooks),
    unmatchedBooks: Object.freeze(unmatchedBooks),
    warnings: Object.freeze(warnings),
    summary: Object.freeze({
      matchedBookCount: matchedBooks.length,
      unmatchedBookCount: unmatchedBooks.length,
      localBooksPreservedCount: localBooks.length, // Refinement #2: NEVER deleted
      books: Object.freeze({ updated: booksUpdated, preserved: booksPreserved }),
      settings: Object.freeze({
        added: settingsAdded,
        updated: settingsUpdated,
        preserved: settingsPreserved,
        cleared: mode === 'replace' ? localSettings.length : 0,
      }),
      progress: Object.freeze({
        added: progressAdded,
        updated: progressUpdated,
        preserved: progressPreserved,
        skipped: progressSkipped,
        cleared: mode === 'replace' ? localProgress.length : 0,
      }),
      bookmarks: Object.freeze({
        added: bookmarksAdded,
        updated: bookmarksUpdated,
        preserved: bookmarksPreserved,
        skipped: bookmarksSkipped,
        cleared: mode === 'replace' ? localBookmarks.length : 0,
      }),
      illustrationUnlocks: Object.freeze({
        added: unlocksAdded,
        updated: unlocksUpdated,
        preserved: unlocksPreserved,
        skipped: unlocksSkipped,
        reset: replacedLocalUnlockedCount,
      }),
      manualEpisodeOverrides: Object.freeze({
        applied: episodeOverridesApplied,
        resetChapters: episodeChaptersReset,
        skipped: overridesSkippedUnmatched,
      }),
    }),
    writes: Object.freeze({
      clearSettings: mode === 'replace',
      clearProgress: mode === 'replace',
      clearBookmarks: mode === 'replace',
      resetAllIllustrationUnlocks: mode === 'replace',
      settings: Object.freeze(settingsWrites),
      bookPatches: Object.freeze(bookPatches),
      episodeReplacements: Object.freeze(episodeReplacements),
      progress: Object.freeze(progressWrites),
      bookmarks: Object.freeze(bookmarkWrites),
      illustrationUnlockUpdates: Object.freeze(illustrationUnlockUpdates),
    }),
  });
}
