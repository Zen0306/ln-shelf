/**
 * Pure, DOM-free Library query, reading-status precedence, sorting, filtering,
 * series grouping, and incremental pagination utilities.
 *
 * Reading-status precedence contract:
 * 1. `automaticStatus` derives exclusively from read-only `progress` store records.
 * 2. Optional `book.manualStatus` affects `displayStatus` only (`statusSource: 'manual'`)
 *    and NEVER alters `progress` records or fabricates reading percentages.
 */

export const READING_STATUSES = Object.freeze({
  NOT_STARTED: 'not-started',
  READING: 'reading',
  COMPLETED: 'completed',
});

export const VALID_MANUAL_STATUSES = Object.freeze([
  READING_STATUSES.NOT_STARTED,
  READING_STATUSES.READING,
  READING_STATUSES.COMPLETED,
]);

export const LIBRARY_CATEGORIES = Object.freeze([
  'all',
  'recent-added',
  'recent-read',
  'reading',
  'completed',
  'series',
]);

export const DEFAULT_PAGE_SIZE = 24;

function normalizeText(value) {
  return String(value ?? '').trim();
}

function normalizeKey(value) {
  return normalizeText(value).replace(/\s+/g, ' ').toLowerCase();
}

function compareStrings(a, b) {
  return String(a ?? '').localeCompare(String(b ?? ''), undefined, {
    sensitivity: 'base',
    numeric: true,
  });
}

function isMissingAuthor(author) {
  const cleaned = normalizeKey(author);
  return cleaned === '' || cleaned === 'unknown author' || cleaned === 'unknown';
}

/**
 * Derive automatic and effective display reading status from a book and its
 * real IndexedDB `progress` record (read-only). Never fabricates progress.
 *
 * @param {Record<string, any>} book
 * @param {Record<string, any> | null} [progress]
 */
export function deriveReadingState(book, progress = null) {
  const hasRealProgress = Boolean(progress && typeof progress === 'object');
  const rawPercent = hasRealProgress && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Math.round(progress.percent * 10) / 10))
    : null;

  let automaticStatus = READING_STATUSES.NOT_STARTED;
  if (hasRealProgress) {
    const completedFlag =
      (rawPercent !== null && rawPercent >= 100) ||
      (Number.isFinite(progress.completedAt) && progress.completedAt > 0);
    const readingFlag =
      (rawPercent !== null && rawPercent > 0) ||
      Boolean(progress.paragraphId) ||
      Boolean(progress.chapterId);

    if (completedFlag) {
      automaticStatus = READING_STATUSES.COMPLETED;
    } else if (readingFlag) {
      automaticStatus = READING_STATUSES.READING;
    }
  }

  const manualStatus =
    typeof book?.manualStatus === 'string' && VALID_MANUAL_STATUSES.includes(book.manualStatus)
      ? book.manualStatus
      : null;

  const displayStatus = manualStatus || automaticStatus;
  const statusSource = manualStatus ? 'manual' : 'automatic';

  const bookOpened = Number.isFinite(book?.lastOpenedAt) && book.lastOpenedAt > 0
    ? book.lastOpenedAt
    : 0;
  const progressUpdated =
    hasRealProgress && Number.isFinite(progress.updatedAt) && progress.updatedAt > 0
      ? progress.updatedAt
      : 0;
  const lastReadAt = Math.max(bookOpened, progressUpdated);

  return Object.freeze({
    automaticStatus,
    displayStatus,
    statusSource,
    manualStatus,
    percent: rawPercent,
    lastReadAt,
    hasProgress: hasRealProgress,
  });
}

/**
 * Extract numeric volume order from strings such as `"1"`, `"02"`, `"1.5"`,
 * `"Vol. 10"`, `"#3.5"`, or `"Volume 12"`. Returns `null` when non-numeric/missing.
 *
 * @param {unknown} rawVolume
 * @returns {number | null}
 */
export function parseVolumeNumber(rawVolume) {
  if (typeof rawVolume === 'number' && Number.isFinite(rawVolume) && rawVolume >= 0) {
    return rawVolume;
  }
  const text = normalizeText(rawVolume);
  if (!text) return null;
  const match = text.match(/(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function getEffectiveReading(item) {
  if (item?.reading && typeof item.reading === 'object') {
    return item.reading;
  }
  return deriveReadingState(item, null);
}

function getSortTitle(item) {
  return normalizeKey(item?.sortTitle || item?.title || '');
}

/**
 * Deterministic comparator across all 7 Library sort options, handling missing
 * metadata and duplicate titles gracefully.
 *
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 * @param {string} sortBy
 */
export function compareBooks(a, b, sortBy = 'recent-added') {
  const titleCmp = compareStrings(getSortTitle(a), getSortTitle(b));
  const idCmp = compareStrings(a?.id || '', b?.id || '');
  const volA = parseVolumeNumber(a?.volume);
  const volB = parseVolumeNumber(b?.volume);

  function compareVolumes() {
    if (volA !== null && volB !== null && volA !== volB) return volA - volB;
    if (volA !== null && volB === null) return -1;
    if (volA === null && volB !== null) return 1;
    const rawVolCmp = compareStrings(normalizeText(a?.volume), normalizeText(b?.volume));
    if (rawVolCmp !== 0) return rawVolCmp;
    return 0;
  }

  switch (sortBy) {
    case 'recent-added': {
      const diff = (Number(b?.addedAt) || 0) - (Number(a?.addedAt) || 0);
      return diff !== 0 ? diff : titleCmp || idCmp;
    }

    case 'recent-updated': {
      const timeA = Number(a?.updatedAt) || Number(a?.addedAt) || 0;
      const timeB = Number(b?.updatedAt) || Number(b?.addedAt) || 0;
      const diff = timeB - timeA;
      return diff !== 0 ? diff : titleCmp || idCmp;
    }

    case 'recent-read': {
      const readA = getEffectiveReading(a).lastReadAt;
      const readB = getEffectiveReading(b).lastReadAt;
      if (readA > 0 && readB === 0) return -1;
      if (readA === 0 && readB > 0) return 1;
      if (readA !== readB) return readB - readA;
      const addedDiff = (Number(b?.addedAt) || 0) - (Number(a?.addedAt) || 0);
      return addedDiff !== 0 ? addedDiff : titleCmp || idCmp;
    }

    case 'title-asc': {
      if (titleCmp !== 0) return titleCmp;
      const volCmp = compareVolumes();
      return volCmp !== 0 ? volCmp : idCmp;
    }

    case 'title-desc': {
      if (titleCmp !== 0) return -titleCmp;
      const volCmp = compareVolumes();
      return volCmp !== 0 ? -volCmp : -idCmp;
    }

    case 'author-asc': {
      const missA = isMissingAuthor(a?.author);
      const missB = isMissingAuthor(b?.author);
      if (missA && !missB) return 1;
      if (!missA && missB) return -1;
      const authCmp = compareStrings(normalizeText(a?.author), normalizeText(b?.author));
      if (authCmp !== 0) return authCmp;
      return titleCmp || compareVolumes() || idCmp;
    }

    case 'series-order': {
      const seriesA = normalizeText(a?.series);
      const seriesB = normalizeText(b?.series);
      if (seriesA && !seriesB) return -1;
      if (!seriesA && seriesB) return 1;
      if (seriesA && seriesB) {
        const sCmp = compareStrings(seriesA, seriesB);
        if (sCmp !== 0) return sCmp;
        const volCmp = compareVolumes();
        if (volCmp !== 0) return volCmp;
      }
      return titleCmp || idCmp;
    }

    default: {
      const diff = (Number(b?.addedAt) || 0) - (Number(a?.addedAt) || 0);
      return diff !== 0 ? diff : titleCmp || idCmp;
    }
  }
}

/**
 * Group books sharing exact trimmed series metadata (case-insensitive key,
 * preserving first-seen display name). Never auto-merges unrelated titles.
 *
 * @param {Array<Record<string, any>>} items
 */
export function groupBooksBySeries(items) {
  /** @type {Map<string, { key: string, title: string, books: Array<Record<string, any>> }>} */
  const groups = new Map();

  for (const item of items || []) {
    const rawSeries = normalizeText(item?.series);
    if (!rawSeries) continue;
    const key = normalizeKey(rawSeries);
    let group = groups.get(key);
    if (!group) {
      group = { key, title: rawSeries, books: [] };
      groups.set(key, group);
    }
    group.books.push(item);
  }

  const result = [];
  for (const group of groups.values()) {
    const sortedBooks = [...group.books].sort((a, b) => compareBooks(a, b, 'series-order'));

    let completedCount = 0;
    let readingCount = 0;
    let latestAddedAt = 0;
    let latestReadAt = 0;
    let progressSum = 0;
    let progressSamples = 0;

    for (const book of sortedBooks) {
      const r = getEffectiveReading(book);
      if (r.displayStatus === READING_STATUSES.COMPLETED) completedCount += 1;
      if (r.displayStatus === READING_STATUSES.READING) readingCount += 1;
      if ((Number(book.addedAt) || 0) > latestAddedAt) latestAddedAt = Number(book.addedAt) || 0;
      if (r.lastReadAt > latestReadAt) latestReadAt = r.lastReadAt;
      if (r.percent !== null) {
        progressSum += r.percent;
        progressSamples += 1;
      }
    }

    const averageProgress =
      progressSamples > 0
        ? Math.round((progressSum / sortedBooks.length) * 10) / 10
        : null;

    result.push(
      Object.freeze({
        key: group.key,
        title: group.title,
        volumeCount: sortedBooks.length,
        completedCount,
        readingCount,
        averageProgress,
        hasRealProgress: progressSamples > 0,
        latestAddedAt,
        latestReadAt,
        books: Object.freeze(sortedBooks),
        previewBooks: Object.freeze(sortedBooks.slice(0, 3)),
      })
    );
  }

  result.sort((a, b) => compareStrings(a.title, b.title));
  return result;
}

/**
 * Compute accurate live category counts directly from real library items.
 * @param {Array<Record<string, any>>} items
 */
export function computeCategoryCounts(items) {
  const list = items || [];
  let recentRead = 0;
  let reading = 0;
  let completed = 0;
  const seriesKeys = new Set();

  for (const item of list) {
    const r = getEffectiveReading(item);
    if (r.lastReadAt > 0) recentRead += 1;
    if (r.displayStatus === READING_STATUSES.READING) reading += 1;
    if (r.displayStatus === READING_STATUSES.COMPLETED) completed += 1;
    const sKey = normalizeKey(item?.series);
    if (sKey) seriesKeys.add(sKey);
  }

  return Object.freeze({
    all: list.length,
    'recent-added': list.length,
    'recent-read': recentRead,
    reading,
    completed,
    series: seriesKeys.size,
  });
}

/**
 * Extract sorted distinct Author and Series filter facet values from items.
 * @param {Array<Record<string, any>>} items
 */
export function extractFacetOptions(items) {
  /** @type {Map<string, string>} */
  const authorMap = new Map();
  /** @type {Map<string, string>} */
  const seriesMap = new Map();

  for (const item of items || []) {
    const author = normalizeText(item?.author);
    if (author && !isMissingAuthor(author)) {
      const aKey = normalizeKey(author);
      if (!authorMap.has(aKey)) authorMap.set(aKey, author);
    }

    const series = normalizeText(item?.series);
    if (series) {
      const sKey = normalizeKey(series);
      if (!seriesMap.has(sKey)) seriesMap.set(sKey, series);
    }
  }

  return Object.freeze({
    authors: Object.freeze(Array.from(authorMap.values()).sort(compareStrings)),
    series: Object.freeze(Array.from(seriesMap.values()).sort(compareStrings)),
  });
}

/**
 * Apply category, real-time multi-token search (title/author/series),
 * combinable filters (status, author, series, cover), and sorting.
 *
 * @param {Array<Record<string, any>>} items
 * @param {{
 *   category?: string,
 *   search?: string,
 *   sortBy?: string,
 *   filters?: {
 *     status?: string,
 *     author?: string,
 *     series?: string,
 *     cover?: string,
 *   },
 * }} [queryState]
 */
export function filterAndSortBooks(items, queryState = {}) {
  const category = queryState.category || 'all';
  const sortBy = queryState.sortBy || 'recent-added';
  const filters = queryState.filters || {};
  const searchTokens = normalizeKey(queryState.search || '')
    .split(' ')
    .filter(Boolean);

  const filterStatus = filters.status || 'all';
  const filterAuthorKey = filters.author && filters.author !== 'all' ? normalizeKey(filters.author) : '';
  const filterSeriesKey = filters.series && filters.series !== 'all' ? normalizeKey(filters.series) : '';
  const filterCover = filters.cover || 'all';

  const matched = [];

  for (const item of items || []) {
    const reading = getEffectiveReading(item);

    // Category gate
    if (category === 'recent-read' && reading.lastReadAt <= 0) continue;
    if (category === 'reading' && reading.displayStatus !== READING_STATUSES.READING) continue;
    if (category === 'completed' && reading.displayStatus !== READING_STATUSES.COMPLETED) continue;
    if (category === 'series' && !normalizeText(item?.series)) continue;

    // Combinable filters
    if (filterStatus !== 'all' && reading.displayStatus !== filterStatus) continue;
    if (filterAuthorKey && normalizeKey(item?.author) !== filterAuthorKey) continue;
    if (filterSeriesKey && normalizeKey(item?.series) !== filterSeriesKey) continue;
    if (filterCover === 'with-cover' && !item?.hasCover) continue;
    if (filterCover === 'without-cover' && Boolean(item?.hasCover)) continue;

    // Multi-token search across title, author, and series
    if (searchTokens.length > 0) {
      const haystack = `${normalizeKey(item?.title)} ${normalizeKey(item?.author)} ${normalizeKey(item?.series)}`;
      let allMatch = true;
      for (const token of searchTokens) {
        if (!haystack.includes(token)) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;
    }

    matched.push(item);
  }

  // Category-specific natural default ordering when requested
  const effectiveSort =
    category === 'recent-read' && !queryState.sortBy
      ? 'recent-read'
      : category === 'series' && !queryState.sortBy
        ? 'series-order'
        : sortBy;

  matched.sort((a, b) => compareBooks(a, b, effectiveSort));
  return matched;
}

/**
 * Incremental pagination helper for smooth rendering of large libraries.
 *
 * @template T
 * @param {ReadonlyArray<T>} items
 * @param {number} [visibleCount]
 * @param {number} [pageSize]
 */
export function paginateItems(items, visibleCount = DEFAULT_PAGE_SIZE, pageSize = DEFAULT_PAGE_SIZE) {
  const list = Array.isArray(items) ? items : [];
  const safePageSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE;
  const totalCount = list.length;

  if (totalCount === 0) {
    return Object.freeze({
      visibleItems: Object.freeze([]),
      totalCount: 0,
      visibleCount: 0,
      pageSize: safePageSize,
      hasMore: false,
      remainingCount: 0,
    });
  }

  const clampedVisible = Math.min(
    totalCount,
    Math.max(safePageSize, Number.isInteger(visibleCount) ? visibleCount : safePageSize)
  );
  const visibleItems = list.slice(0, clampedVisible);
  const remainingCount = totalCount - visibleItems.length;

  return Object.freeze({
    visibleItems: Object.freeze(visibleItems),
    totalCount,
    visibleCount: visibleItems.length,
    pageSize: safePageSize,
    hasMore: remainingCount > 0,
    remainingCount,
  });
}
