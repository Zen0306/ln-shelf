/**
 * Responsive Library & Bookshelf View Controller (Phase 4 — Stage 2).
 *
 * Responsibilities:
 * - Main Library header (title, live total/filtered book count, Import EPUB trigger,
 *   persisted Grid/List view toggle).
 * - Six real-data library categories (All Books, Recently Added, Recently Read,
 *   Currently Reading, Completed, Series) derived strictly from IndexedDB data.
 * - Real-time search (title, author, series), 7 sort options (persisted), and
 *   uncluttered combinable filters (status, author, series, cover presence) with Reset.
 * - Grid View, List View, and Series Organization with numeric volume sorting and
 *   accessible series drill-down & focus restoration.
 * - Incremental pagination (`DEFAULT_PAGE_SIZE = 24`) paired with safe CoverCache
 *   Object-URL pruning (never revoking URLs attached to mounted `<img>` nodes;
 *   revoking all cached URLs cleanly on route unmount).
 * - Zero `innerHTML`, zero external CDNs, strict CSP compliance, and zero writes
 *   to `STORES.PROGRESS`.
 */

import { createIcon } from '../ui/icons.js';
import {
  SETTING_KEYS,
  DEFAULT_LIBRARY_VIEW_MODE,
  DEFAULT_LIBRARY_SORT_BY,
  VALID_LIBRARY_VIEW_MODES,
  VALID_LIBRARY_SORT_KEYS,
} from '../db/settings-store.js';
import {
  READING_STATUSES,
  DEFAULT_PAGE_SIZE,
  filterAndSortBooks,
  groupBooksBySeries,
  computeCategoryCounts,
  extractFacetOptions,
  paginateItems,
} from './query.js';
import { createFallbackCoverElement } from './fallback-cover.js';

const MAX_CACHED_COVER_URLS = 72;

const CATEGORY_DEFS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All Books' }),
  Object.freeze({ id: 'recent-added', label: 'Recently Added' }),
  Object.freeze({ id: 'recent-read', label: 'Recently Read' }),
  Object.freeze({ id: 'reading', label: 'Currently Reading' }),
  Object.freeze({ id: 'completed', label: 'Completed' }),
  Object.freeze({ id: 'series', label: 'Series' }),
]);

const SORT_OPTIONS = Object.freeze([
  Object.freeze({ value: 'recent-added', label: 'Recently Added' }),
  Object.freeze({ value: 'recent-updated', label: 'Recently Updated' }),
  Object.freeze({ value: 'recent-read', label: 'Recently Read' }),
  Object.freeze({ value: 'title-asc', label: 'Title A–Z' }),
  Object.freeze({ value: 'title-desc', label: 'Title Z–A' }),
  Object.freeze({ value: 'author-asc', label: 'Author A–Z' }),
  Object.freeze({ value: 'series-order', label: 'Series Order' }),
]);

const STATUS_LABELS = Object.freeze({
  [READING_STATUSES.NOT_STARTED]: 'Not Started',
  [READING_STATUSES.READING]: 'Currently Reading',
  [READING_STATUSES.COMPLETED]: 'Completed',
});

const SHORT_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

/**
 * Small safe DOM builder helper. Never uses innerHTML.
 */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') {
      node.className = value;
    } else if (key === 'textContent') {
      node.textContent = value;
    } else if (key === 'dataset' && typeof value === 'object') {
      for (const [dKey, dVal] of Object.entries(value)) {
        node.dataset[dKey] = String(dVal);
      }
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(value));
    }
  }

  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function formatAddedDate(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 'Date unknown';
  try {
    return SHORT_DATE_FORMAT.format(new Date(timestamp));
  } catch {
    return 'Date unknown';
  }
}

function formatSeriesVolume(book) {
  const series = String(book?.series ?? '').trim();
  const vol = String(book?.volume ?? '').trim();
  if (!series && !vol) return '';
  const volText = vol
    ? /^vol/i.test(vol) || vol.startsWith('#')
      ? vol
      : `Vol. ${vol}`
    : '';
  if (series && volText) return `${series} · ${volText}`;
  return series || volText;
}

function getCoverRevision(book) {
  return `${book?.coverUpdatedAt || book?.updatedAt || 0}:${book?.hasCover ? 1 : 0}:${book?.hasCustomCover ? 1 : 0}`;
}

function buildBookAccessibleLabel(book) {
  const title = String(book?.title || 'Untitled Volume').trim();
  const author = String(book?.author || 'Unknown Author').trim();
  const seriesText = formatSeriesVolume(book);
  const status = STATUS_LABELS[book?.reading?.displayStatus] || 'Not Started';
  const progressPart =
    book?.reading?.percent !== null && book?.reading?.percent !== undefined
      ? `, ${Math.round(book.reading.percent)}% read`
      : '';
  const seriesPart = seriesText ? `, ${seriesText}` : '';
  return `${title} by ${author}${seriesPart}. Status: ${status}${progressPart}.`;
}

function normalizeSeriesKey(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * @param {{
 *   libraryStore: ReturnType<import('./library-store.js').createLibraryStore>,
 *   coverCache: ReturnType<import('./cover-cache.js').createCoverCache>,
 *   settings?: ReturnType<import('../db/settings-store.js').createSettingsStore> | null,
 *   events?: { on: Function, emit: Function } | null,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 *   onImportFile?: (file: File) => void,
 *   onCancelImport?: () => void,
 *   getImportState?: () => { importJob: any, importFeedback: any, storageUnavailable: boolean },
 *   onDismissImportFeedback?: () => void,
 *   onOpenBook?: (book: any, triggerEl: HTMLElement | null) => void,
 *   onStatsChange?: () => void,
 * }} deps
 */
export function createLibraryView({
  libraryStore,
  coverCache,
  settings = null,
  events = null,
  announce = () => {},
  showToast = () => {},
  onImportFile = () => {},
  onCancelImport = () => {},
  getImportState = () => ({ importJob: null, importFeedback: null, storageUnavailable: false }),
  onDismissImportFeedback = () => {},
  onOpenBook = () => {},
  onStatsChange = () => {},
}) {
  let mounted = false;
  let rootEl = null;
  let renderToken = 0;
  let searchFrameId = null;
  let announceTimerId = null;

  // Data state
  let books = [];
  let loading = true;
  let loadError = null;
  let hasLoadedOnce = false;

  // Query / UI state (preserved across Grid/List toggles and data refreshes)
  let viewMode = DEFAULT_LIBRARY_VIEW_MODE;
  let sortBy = DEFAULT_LIBRARY_SORT_BY;
  let activeCategory = 'all';
  let searchQuery = '';
  let filtersOpen = false;
  let filters = {
    status: 'all',
    author: 'all',
    series: 'all',
    cover: 'all',
  };
  let visibleCount = DEFAULT_PAGE_SIZE;

  // Series drill-down state (Guardrail #2)
  let selectedSeriesKey = null;
  let selectedSeriesTitle = '';
  let lastSeriesTriggerKey = null;
  let userOverrodeSortInSeries = false;

  // Cached DOM references (persist across query updates so focus never drops)
  let totalCountEl = null;
  let fileInputEl = null;
  let importBtnEl = null;
  let importSlotEl = null;
  let btnViewGridEl = null;
  let btnViewListEl = null;
  let searchInputEl = null;
  let clearSearchBtnEl = null;
  let sortSelectEl = null;
  let filterToggleBtnEl = null;
  let filterCountBadgeEl = null;
  let toolbarResetBtnEl = null;
  let filterPanelEl = null;
  let filterStatusEl = null;
  let filterAuthorEl = null;
  let filterSeriesEl = null;
  let filterCoverEl = null;
  let filterSummaryEl = null;
  let resultsRegionEl = null;
  /** @type {Map<string, { btn: HTMLButtonElement, countEl: HTMLSpanElement }>} */
  const categoryNodes = new Map();

  function loadPersistedPreferences() {
    if (!settings) return;
    const savedMode = settings.get(SETTING_KEYS.LIBRARY_VIEW_MODE, DEFAULT_LIBRARY_VIEW_MODE);
    if (VALID_LIBRARY_VIEW_MODES.includes(savedMode)) {
      viewMode = savedMode;
    }
    const savedSort = settings.get(SETTING_KEYS.LIBRARY_SORT_BY, DEFAULT_LIBRARY_SORT_BY);
    if (VALID_LIBRARY_SORT_KEYS.includes(savedSort)) {
      sortBy = savedSort;
    }
  }

  function getActiveFilterCount() {
    let count = 0;
    if (filters.status !== 'all') count += 1;
    if (filters.author !== 'all') count += 1;
    if (filters.series !== 'all') count += 1;
    if (filters.cover !== 'all') count += 1;
    return count;
  }

  function hasActiveSearchOrFilters() {
    return searchQuery.trim().length > 0 || getActiveFilterCount() > 0;
  }

  function clearPendingTimers() {
    if (searchFrameId !== null) {
      window.cancelAnimationFrame(searchFrameId);
      searchFrameId = null;
    }
    if (announceTimerId !== null) {
      window.clearTimeout(announceTimerId);
      announceTimerId = null;
    }
  }

  function schedulePoliteAnnouncement(message) {
    if (announceTimerId !== null) {
      window.clearTimeout(announceTimerId);
    }
    announceTimerId = window.setTimeout(() => {
      announceTimerId = null;
      if (mounted) {
        announce(message);
      }
    }, 180);
  }

  /**
   * Guardrail #1: Prune cached cover Object URLs ONLY for entries not rendered in
   * the active Library DOM when active URL count exceeds the 72-URL threshold.
   * Never revokes an Object URL still attached to any live `<img>` in `rootEl`.
   *
   * @param {Set<string>} renderedBookIds
   */
  function pruneOffscreenCoversSafely(renderedBookIds) {
    if (!coverCache || typeof coverCache.getStats !== 'function') return;
    const stats = coverCache.getStats();
    if (stats.activeUrlCount <= MAX_CACHED_COVER_URLS) return;

    const keepIds = new Set(renderedBookIds);
    if (rootEl) {
      for (const img of rootEl.querySelectorAll('img[data-cover-book-id]')) {
        const bookId = img.dataset.coverBookId;
        if (bookId) keepIds.add(bookId);
      }
    }
    coverCache.prune(keepIds);
  }

  /**
   * Populate a cover frame slot with either a cached/loaded raster cover `<img>`
   * or a deterministic typographic fallback cover (including `onerror` self-healing).
   *
   * @param {HTMLElement} slot
   * @param {Record<string, any>} book
   * @param {number} token
   * @param {{ compact?: boolean }} [options]
   */
  function hydrateCoverSlot(slot, book, token, { compact = false } = {}) {
    const fallbackEl = createFallbackCoverElement(book, { compact });
    slot.replaceChildren(fallbackEl);

    if (!book?.hasCover || !coverCache) {
      return;
    }

    const revision = getCoverRevision(book);

    const createCoverImg = (url) => {
      const img = document.createElement('img');
      img.className = 'book-cover-img';
      img.src = url;
      img.alt = '';
      img.decoding = 'async';
      img.dataset.coverBookId = book.id;
      img.addEventListener(
        'error',
        () => {
          coverCache.markCorrupted(book.id);
          if (slot.isConnected) {
            slot.replaceChildren(createFallbackCoverElement(book, { compact }));
          }
        },
        { once: true }
      );
      return img;
    };

    // Synchronous fast path: attach cached image immediately during card construction (zero flicker)
    const peeked = coverCache.peek(book.id, revision);
    if (peeked) {
      if (peeked.status === 'ready' && peeked.url) {
        slot.replaceChildren(createCoverImg(peeked.url));
      }
      return;
    }

    // Async path: guard against stale renders or detached slots after IndexedDB read
    coverCache
      .getCover(book.id, revision)
      .then((result) => {
        if (!mounted || token !== renderToken || !slot.isConnected) return;
        if (result && result.status === 'ready' && result.url) {
          slot.replaceChildren(createCoverImg(result.url));
        }
      })
      .catch(() => {
        // Fallback cover remains safely displayed
      });
  }

  function getFilteredItemsForCurrentView() {
    if (activeCategory === 'series' && selectedSeriesKey) {
      const effectiveSort = userOverrodeSortInSeries ? sortBy : 'series-order';
      const inSeries = filterAndSortBooks(books, {
        category: 'series',
        search: searchQuery,
        sortBy: effectiveSort,
        filters,
      });
      return inSeries.filter((item) => normalizeSeriesKey(item.series) === selectedSeriesKey);
    }

    return filterAndSortBooks(books, {
      category: activeCategory,
      search: searchQuery,
      sortBy,
      filters,
    });
  }

  function getOverviewStats() {
    const counts = computeCategoryCounts(books);
    let notStartedCount = 0;
    for (const book of books) {
      if (book?.reading?.displayStatus === READING_STATUSES.NOT_STARTED) {
        notStartedCount += 1;
      }
    }
    const filtered = getFilteredItemsForCurrentView();
    return Object.freeze({
      totalBooks: books.length,
      filteredCount: filtered.length,
      seriesCount: counts.series,
      readingCount: counts.reading,
      completedCount: counts.completed,
      notStartedCount,
      activeCategory,
      activeFilterCount: getActiveFilterCount(),
      searchQuery: searchQuery.trim(),
      viewMode,
      sortBy,
      selectedSeriesTitle,
    });
  }

  function updateToolbarControlsDom() {
    if (!mounted) return;

    // Update category counts and aria-pressed
    const counts = computeCategoryCounts(books);
    for (const def of CATEGORY_DEFS) {
      const entry = categoryNodes.get(def.id);
      if (!entry) continue;
      entry.btn.setAttribute('aria-pressed', String(activeCategory === def.id));
      entry.countEl.textContent = String(counts[def.id] ?? 0);
    }

    // Update Grid/List segmented toggle
    if (btnViewGridEl) {
      btnViewGridEl.setAttribute('aria-pressed', String(viewMode === 'grid'));
    }
    if (btnViewListEl) {
      btnViewListEl.setAttribute('aria-pressed', String(viewMode === 'list'));
    }

    // Update sort select value
    if (sortSelectEl && sortSelectEl.value !== sortBy) {
      sortSelectEl.value = sortBy;
    }

    // Update clear-search button visibility
    if (clearSearchBtnEl) {
      clearSearchBtnEl.hidden = searchQuery.length === 0;
    }

    // Update filter badge & reset button
    const filterCount = getActiveFilterCount();
    if (filterCountBadgeEl) {
      filterCountBadgeEl.textContent = String(filterCount);
      filterCountBadgeEl.hidden = filterCount === 0;
    }
    if (filterToggleBtnEl) {
      filterToggleBtnEl.setAttribute('aria-expanded', String(filtersOpen));
      filterToggleBtnEl.classList.toggle('library-filter-btn--active', filterCount > 0 || filtersOpen);
    }
    if (filterPanelEl) {
      filterPanelEl.hidden = !filtersOpen;
    }
    if (toolbarResetBtnEl) {
      toolbarResetBtnEl.hidden = !hasActiveSearchOrFilters();
    }
    if (filterSummaryEl) {
      filterSummaryEl.textContent =
        filterCount === 0
          ? 'No active filters'
          : `${filterCount} ${filterCount === 1 ? 'filter' : 'filters'} active`;
    }
  }

  function syncFacetOptionsDom() {
    if (!mounted || !filterAuthorEl || !filterSeriesEl) return;
    const facets = extractFacetOptions(books);

    // Keep current filter values valid if dataset changed
    if (
      filters.author !== 'all' &&
      !facets.authors.some((a) => a.toLowerCase() === filters.author.toLowerCase())
    ) {
      filters.author = 'all';
    }
    if (
      filters.series !== 'all' &&
      !facets.series.some((s) => s.toLowerCase() === filters.series.toLowerCase())
    ) {
      filters.series = 'all';
    }

    const rebuildSelect = (selectEl, allLabel, options, currentVal) => {
      const nodes = [el('option', { value: 'all', textContent: allLabel })];
      for (const opt of options) {
        nodes.push(el('option', { value: opt, textContent: opt }));
      }
      selectEl.replaceChildren(...nodes);
      selectEl.value = currentVal;
    };

    rebuildSelect(filterAuthorEl, 'All authors', facets.authors, filters.author);
    rebuildSelect(filterSeriesEl, 'All series', facets.series, filters.series);
    if (filterStatusEl) filterStatusEl.value = filters.status;
    if (filterCoverEl) filterCoverEl.value = filters.cover;
  }

  function syncImportUi() {
    if (!mounted) return;
    const { importJob, importFeedback, storageUnavailable } = getImportState();

    if (fileInputEl) {
      fileInputEl.disabled = Boolean(storageUnavailable || importJob);
    }
    if (importBtnEl) {
      importBtnEl.disabled = Boolean(storageUnavailable || importJob);
      if (importJob) {
        importBtnEl.setAttribute('aria-busy', 'true');
      } else {
        importBtnEl.removeAttribute('aria-busy');
      }
    }

    if (!importSlotEl) return;
    const nodes = [];

    if (importJob) {
      const progressFill = el('div', {
        className: 'quota-meter-fill',
        id: 'epub-import-progress-fill',
      });
      progressFill.style.setProperty('--quota-pct', `${importJob.percent}%`);

      nodes.push(
        el('div', { className: 'import-progress-card', id: 'epub-import-progress' }, [
          el('div', { className: 'import-progress-header' }, [
            el('span', {
              className: 'import-progress-msg',
              id: 'epub-import-progress-msg',
              textContent: importJob.message,
            }),
            el('span', {
              className: 'import-progress-pct',
              id: 'epub-import-progress-pct',
              textContent: `${importJob.percent}%`,
            }),
          ]),
          el(
            'div',
            {
              className: 'quota-meter',
              id: 'epub-import-progress-bar',
              role: 'progressbar',
              'aria-label': 'EPUB import progress',
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuenow': String(importJob.percent),
            },
            [progressFill]
          ),
          el('div', { className: 'import-controls-row' }, [
            el('button', {
              type: 'button',
              className: 'btn btn--secondary',
              id: 'btn-cancel-import',
              textContent: 'Cancel Import',
              onClick: () => onCancelImport(),
            }),
          ]),
        ])
      );
    }

    if (importFeedback) {
      nodes.push(
        el(
          'div',
          {
            className:
              importFeedback.kind === 'success'
                ? 'storage-notice storage-notice--persistent library-feedback-banner'
                : 'storage-notice storage-notice--warning library-feedback-banner',
            id: 'epub-import-feedback',
            role: importFeedback.kind === 'error' ? 'alert' : 'status',
          },
          [
            createIcon(
              importFeedback.kind === 'success' ? 'check' : 'warning',
              'icon icon--sm'
            ),
            el('span', { className: 'library-feedback-text', textContent: importFeedback.message }),
            el(
              'button',
              {
                type: 'button',
                className: 'icon-btn library-feedback-dismiss',
                'aria-label': 'Dismiss notice',
                onClick: () => {
                  onDismissImportFeedback();
                  syncImportUi();
                },
              },
              [createIcon('close', 'icon icon--sm')]
            ),
          ]
        )
      );
    }

    importSlotEl.replaceChildren(...nodes);
  }

  function updateImportProgressDom() {
    if (!mounted) return;
    const { importJob } = getImportState();
    if (!importJob) return;
    const msgEl = document.getElementById('epub-import-progress-msg');
    const pctEl = document.getElementById('epub-import-progress-pct');
    const barEl = document.getElementById('epub-import-progress-bar');
    const fillEl = document.getElementById('epub-import-progress-fill');
    if (msgEl) msgEl.textContent = importJob.message;
    if (pctEl) pctEl.textContent = `${importJob.percent}%`;
    if (barEl) barEl.setAttribute('aria-valuenow', String(importJob.percent));
    if (fillEl) fillEl.style.setProperty('--quota-pct', `${importJob.percent}%`);
  }

  function updateHeaderCount(visibleMatchedCount) {
    if (!totalCountEl) return;
    const total = books.length;
    const noun = total === 1 ? 'volume' : 'volumes';
    const isNarrowed =
      hasActiveSearchOrFilters() ||
      (activeCategory !== 'all' && activeCategory !== 'recent-added');

    if (loading && !hasLoadedOnce) {
      totalCountEl.textContent = 'Loading…';
    } else if (isNarrowed && visibleMatchedCount !== total) {
      totalCountEl.textContent = `${visibleMatchedCount} of ${total} ${noun}`;
    } else {
      totalCountEl.textContent = `${total} ${noun}`;
    }
  }

  function buildStatusBadge(reading) {
    const status = reading?.displayStatus || READING_STATUSES.NOT_STARTED;
    const label = STATUS_LABELS[status] || 'Not Started';
    return el('span', {
      className: `book-status-badge book-status-badge--${status}`,
      textContent: label,
      title:
        reading?.statusSource === 'manual'
          ? `${label} (manually set)`
          : label,
    });
  }

  function buildProgressBar(reading, bookTitle) {
    if (reading?.percent === null || reading?.percent === undefined) {
      return null;
    }
    const pct = Math.max(0, Math.min(100, Math.round(reading.percent)));
    const fill = el('span', { className: 'book-progress-fill' });
    fill.style.setProperty('--book-pct', `${pct}%`);
    return el(
      'div',
      {
        className: 'book-progress-bar',
        role: 'progressbar',
        'aria-label': `Reading progress for ${bookTitle}: ${pct}%`,
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(pct),
      },
      [fill]
    );
  }

  function buildGridBookCard(book, token) {
    const reading = book.reading;
    const coverSlot = el('div', { className: 'book-card-cover-slot' });
    hydrateCoverSlot(coverSlot, book, token, { compact: false });

    const seriesText = formatSeriesVolume(book);
    const hasPercent = reading?.percent !== null && reading?.percent !== undefined;
    const progressEl = buildProgressBar(reading, book.title || 'Untitled Volume');

    const coverFrameChildren = [coverSlot];
    if (hasPercent) {
      coverFrameChildren.push(
        el('span', {
          className: 'book-cover-pct-chip',
          'aria-hidden': 'true',
          textContent: `${Math.round(reading.percent)}%`,
        })
      );
    }

    const triggerBtn = el(
      'button',
      {
        type: 'button',
        className: 'book-card-trigger',
        id: `library-book-${book.id}`,
        dataset: { bookId: book.id },
        'aria-label': buildBookAccessibleLabel(book),
        onClick: (event) => onOpenBook(book, event.currentTarget),
      },
      [
        el('div', { className: 'book-card-cover-frame' }, coverFrameChildren),
        el('div', { className: 'book-card-body' }, [
          el('h3', {
            className: 'book-card-title',
            textContent: book.title || 'Untitled Volume',
          }),
          el('p', {
            className: 'book-card-author',
            textContent: book.author || 'Unknown Author',
          }),
          seriesText
            ? el('p', { className: 'book-card-series', textContent: seriesText })
            : null,
          el('div', { className: 'book-card-footer' }, [
            buildStatusBadge(reading),
          ]),
          progressEl,
        ]),
      ]
    );

    return el(
      'article',
      {
        className: 'book-card',
        dataset: { bookId: book.id },
      },
      [triggerBtn]
    );
  }

  function buildListBookRow(book, token) {
    const reading = book.reading;
    const coverSlot = el('div', { className: 'book-row-cover-slot' });
    hydrateCoverSlot(coverSlot, book, token, { compact: true });

    const seriesText = formatSeriesVolume(book);
    const addedLabel = formatAddedDate(book.addedAt);
    const hasPercent = reading?.percent !== null && reading?.percent !== undefined;
    const progressText = hasPercent ? `${Math.round(reading.percent)}% read` : null;
    const progressEl = buildProgressBar(reading, book.title || 'Untitled Volume');

    const mainBtn = el(
      'button',
      {
        type: 'button',
        className: 'book-row-main',
        id: `library-book-${book.id}`,
        dataset: { bookId: book.id },
        'aria-label': buildBookAccessibleLabel(book),
        onClick: (event) => onOpenBook(book, event.currentTarget),
      },
      [
        el('div', { className: 'book-row-thumb' }, [coverSlot]),
        el('div', { className: 'book-row-info' }, [
          el('div', { className: 'book-row-title-line' }, [
            el('h3', {
              className: 'book-row-title',
              textContent: book.title || 'Untitled Volume',
            }),
          ]),
          el('p', {
            className: 'book-row-author',
            textContent: seriesText
              ? `${book.author || 'Unknown Author'} · ${seriesText}`
              : book.author || 'Unknown Author',
          }),
          el('div', { className: 'book-row-meta' }, [
            buildStatusBadge(reading),
            progressText
              ? el('span', { className: 'book-row-progress-text', textContent: progressText })
              : null,
            el('span', {
              className: 'book-row-date',
              textContent: `Added ${addedLabel}`,
            }),
          ]),
          progressEl,
        ]),
      ]
    );

    const actionsBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn book-row-actions-btn',
        dataset: { bookAction: book.id },
        'aria-label': `More actions for ${book.title || 'Untitled Volume'}`,
        title: 'Book details and actions',
        onClick: (event) => onOpenBook(book, event.currentTarget),
      },
      [createIcon('moreVertical', 'icon icon--sm')]
    );

    return el(
      'article',
      {
        className: 'book-row',
        dataset: { bookId: book.id },
      },
      [mainBtn, actionsBtn]
    );
  }

  function buildSeriesCard(group, token, renderedIds) {
    const previewSlots = group.previewBooks.map((book, idx) => {
      renderedIds.add(book.id);
      const slot = el('div', { className: 'series-cover-mini-slot' });
      hydrateCoverSlot(slot, book, token, { compact: true });
      return el('div', { className: `series-cover-mini series-cover-mini--${idx}` }, [slot]);
    });

    const volLabels = group.books
      .slice(0, 6)
      .map((book) => {
        const vol = String(book?.volume ?? '').trim();
        return vol ? (/^vol/i.test(vol) || vol.startsWith('#') ? vol : `Vol. ${vol}`) : 'Unnumbered';
      });
    if (group.volumeCount > 6) {
      volLabels.push(`+${group.volumeCount - 6} more`);
    }

    const volumeNoun = group.volumeCount === 1 ? 'volume' : 'volumes';
    let progressCopy = `${group.volumeCount} ${volumeNoun}`;
    if (group.completedCount > 0) {
      progressCopy += ` · ${group.completedCount} completed`;
    } else if (group.readingCount > 0) {
      progressCopy += ` · ${group.readingCount} reading`;
    }

    const seriesProgressBar =
      group.hasRealProgress && group.averageProgress !== null
        ? (() => {
            const pct = Math.max(0, Math.min(100, Math.round(group.averageProgress)));
            const fill = el('span', { className: 'book-progress-fill' });
            fill.style.setProperty('--book-pct', `${pct}%`);
            return el(
              'div',
              {
                className: 'book-progress-bar',
                role: 'progressbar',
                'aria-label': `Reading progress for series ${group.title}: ${pct}%`,
                'aria-valuemin': '0',
                'aria-valuemax': '100',
                'aria-valuenow': String(pct),
              },
              [fill]
            );
          })()
        : null;

    const btn = el(
      'button',
      {
        type: 'button',
        className: 'series-card-trigger',
        dataset: { seriesKey: group.key },
        'aria-label': `Open series ${group.title}, ${progressCopy}`,
        onClick: () => enterSeriesDrillDown(group),
      },
      [
        el('div', { className: 'series-card-covers', 'aria-hidden': 'true' }, previewSlots),
        el('div', { className: 'series-card-body' }, [
          el('h3', { className: 'series-card-title', textContent: group.title }),
          el('p', { className: 'series-card-meta', textContent: progressCopy }),
          el(
            'div',
            { className: 'series-vol-chips', 'aria-label': 'Volumes in series' },
            volLabels.map((label) =>
              el('span', { className: 'series-vol-chip', textContent: label })
            )
          ),
          seriesProgressBar,
        ]),
      ]
    );

    return el('article', { className: 'series-card', dataset: { seriesKey: group.key } }, [btn]);
  }

  function enterSeriesDrillDown(group) {
    lastSeriesTriggerKey = group.key;
    selectedSeriesKey = group.key;
    selectedSeriesTitle = group.title;
    userOverrodeSortInSeries = false;
    visibleCount = DEFAULT_PAGE_SIZE;
    renderResults();
    onStatsChange();

    const backBtn = document.getElementById('btn-series-back');
    if (backBtn) {
      backBtn.focus();
    }
    const noun = group.volumeCount === 1 ? 'volume' : 'volumes';
    announce(`Viewing series ${group.title}, ${group.volumeCount} ${noun}.`);
  }

  function exitSeriesDrillDown({ restoreFocus = true } = {}) {
    if (!selectedSeriesKey) return false;
    const prevKey = lastSeriesTriggerKey || selectedSeriesKey;
    const prevTitle = selectedSeriesTitle;
    selectedSeriesKey = null;
    selectedSeriesTitle = '';
    userOverrodeSortInSeries = false;
    visibleCount = DEFAULT_PAGE_SIZE;
    renderResults();
    onStatsChange();

    if (restoreFocus && rootEl) {
      const targetCard = Array.from(
        rootEl.querySelectorAll('button.series-card-trigger[data-series-key]')
      ).find((node) => node.dataset.seriesKey === prevKey);
      if (targetCard) {
        targetCard.focus();
      } else {
        categoryNodes.get('series')?.btn?.focus();
      }
    }
    announce(prevTitle ? `Returned to all series from ${prevTitle}.` : 'Returned to all series.');
    return true;
  }

  function buildPaginationFooter(page, itemNoun, onLoadMore) {
    if (!page || page.totalCount === 0) return null;
    const showingText = `Showing ${page.visibleCount} of ${page.totalCount} ${itemNoun}`;
    const children = [
      el('span', {
        className: 'library-pagination-meta',
        id: 'library-pagination-meta',
        textContent: showingText,
      }),
    ];

    if (page.hasMore) {
      const nextBatch = Math.min(page.pageSize, page.remainingCount);
      children.push(
        el('button', {
          type: 'button',
          className: 'btn btn--secondary',
          id: 'btn-load-more',
          textContent: `Load ${nextBatch} more (${page.remainingCount} remaining)`,
          onClick: onLoadMore,
        })
      );
    }

    return el(
      'div',
      { className: 'library-pagination', id: 'library-pagination' },
      children
    );
  }

  function resetSearchAndFilters({ announceReset = true } = {}) {
    searchQuery = '';
    if (searchInputEl) searchInputEl.value = '';
    filters = {
      status: 'all',
      author: 'all',
      series: 'all',
      cover: 'all',
    };
    if (filterStatusEl) filterStatusEl.value = 'all';
    if (filterAuthorEl) filterAuthorEl.value = 'all';
    if (filterSeriesEl) filterSeriesEl.value = 'all';
    if (filterCoverEl) filterCoverEl.value = 'all';
    visibleCount = DEFAULT_PAGE_SIZE;
    updateToolbarControlsDom();
    renderResults();
    onStatsChange();
    if (announceReset) {
      announce('Search and filters cleared.');
    }
  }

  function renderResults() {
    if (!mounted || !resultsRegionEl) return;
    renderToken += 1;
    const token = renderToken;
    const renderedIds = new Set();

    const { storageUnavailable, importJob } = getImportState();

    // 1. Initial Loading State
    if (loading && !hasLoadedOnce) {
      updateHeaderCount(0);
      resultsRegionEl.replaceChildren(
        el(
          'div',
          {
            className: 'library-loading-grid',
            id: 'library-loading-state',
            role: 'status',
            'aria-label': 'Loading library',
          },
          Array.from({ length: 6 }, () =>
            el('div', { className: 'library-skeleton-card', 'aria-hidden': 'true' }, [
              el('div', { className: 'library-skeleton-cover' }),
              el('div', { className: 'library-skeleton-line library-skeleton-line--title' }),
              el('div', { className: 'library-skeleton-line library-skeleton-line--meta' }),
            ])
          )
        )
      );
      return;
    }

    // 2. Database / Storage Error State
    if (loadError) {
      updateHeaderCount(0);
      resultsRegionEl.replaceChildren(
        el('div', { className: 'empty-state library-empty-state', id: 'library-error-state', role: 'alert' }, [
          el('div', { className: 'empty-state-icon' }, [createIcon('warning', 'icon icon--lg')]),
          el('h2', { className: 'empty-state-title', textContent: 'Unable to read local library' }),
          el('p', {
            className: 'empty-state-body',
            textContent:
              loadError.userMessage ||
              loadError.message ||
              'IndexedDB encountered an error while loading your books.',
          }),
          el('button', {
            type: 'button',
            className: 'btn btn--primary',
            id: 'btn-retry-library',
            textContent: 'Retry Loading Library',
            onClick: () => refresh({ preservePage: false }),
          }),
        ])
      );
      return;
    }

    // 3. Empty Library State (0 books stored)
    if (books.length === 0) {
      updateHeaderCount(0);
      resultsRegionEl.replaceChildren(
        el('div', { className: 'empty-state library-empty-state', id: 'library-empty-state' }, [
          el('div', { className: 'empty-state-icon' }, [createIcon('library', 'icon icon--lg')]),
          el('h2', { className: 'empty-state-title', textContent: 'Your bookshelf is empty' }),
          el('p', {
            className: 'empty-state-body',
            textContent: storageUnavailable
              ? 'IndexedDB storage is currently unavailable. EPUB imports require local IndexedDB access.'
              : 'Import DRM-free EPUB light novels from your device or drop a file anywhere on this page. Books, covers, and chapters are stored locally for offline reading.',
          }),
          el('div', { className: 'library-empty-actions' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--primary',
                id: 'btn-empty-import-epub',
                disabled: Boolean(storageUnavailable || importJob),
                onClick: () => fileInputEl?.click(),
              },
              [createIcon('upload', 'icon icon--sm'), 'Import Your First EPUB']
            ),
          ]),
        ])
      );
      pruneOffscreenCoversSafely(renderedIds);
      return;
    }

    // 4. Series Overview Mode (Category === 'series' && not drilled into a specific series)
    if (activeCategory === 'series' && !selectedSeriesKey) {
      const matchedSeriesBooks = filterAndSortBooks(books, {
        category: 'series',
        search: searchQuery,
        sortBy: 'series-order',
        filters,
      });
      const seriesGroups = groupBooksBySeries(matchedSeriesBooks);
      const standaloneCount = books.filter((b) => !String(b?.series ?? '').trim()).length;

      updateHeaderCount(matchedSeriesBooks.length);

      if (seriesGroups.length === 0) {
        const isFiltered = hasActiveSearchOrFilters();
        resultsRegionEl.replaceChildren(
          el('div', { className: 'empty-state library-empty-state', id: 'library-no-results' }, [
            el('div', { className: 'empty-state-icon' }, [createIcon('layers', 'icon icon--lg')]),
            el('h2', {
              className: 'empty-state-title',
              textContent: isFiltered ? 'No matching series found' : 'No grouped series yet',
            }),
            el('p', {
              className: 'empty-state-body',
              textContent: isFiltered
                ? 'Try adjusting your search query or active filters.'
                : 'Books with matching series metadata are grouped here automatically. Standalone volumes remain accessible under All Books.',
            }),
            el('div', { className: 'library-empty-actions' }, [
              isFiltered
                ? el('button', {
                    type: 'button',
                    className: 'btn btn--primary',
                    id: 'btn-empty-reset-filters',
                    textContent: 'Clear Search & Filters',
                    onClick: () => resetSearchAndFilters(),
                  })
                : el('button', {
                    type: 'button',
                    className: 'btn btn--secondary',
                    id: 'btn-switch-all-books',
                    textContent: 'Browse All Books',
                    onClick: () => selectCategory('all'),
                  }),
            ]),
          ])
        );
        pruneOffscreenCoversSafely(renderedIds);
        return;
      }

      const page = paginateItems(seriesGroups, visibleCount, DEFAULT_PAGE_SIZE);
      const seriesGrid = el(
        'div',
        { className: 'series-grid', id: 'library-series-grid' },
        page.visibleItems.map((group) => buildSeriesCard(group, token, renderedIds))
      );

      const children = [seriesGrid];
      if (standaloneCount > 0 && !hasActiveSearchOrFilters()) {
        children.push(
          el('div', { className: 'series-standalone-note' }, [
            el('span', {
              textContent: `${standaloneCount} standalone ${standaloneCount === 1 ? 'volume' : 'volumes'} without series metadata ${standaloneCount === 1 ? 'remains' : 'remain'} in All Books.`,
            }),
            el('button', {
              type: 'button',
              className: 'btn btn--ghost library-inline-btn',
              textContent: 'View All Books',
              onClick: () => selectCategory('all'),
            }),
          ])
        );
      }

      const paginationNode = buildPaginationFooter(
        page,
        page.totalCount === 1 ? 'series' : 'series',
        () => loadMoreItems(seriesGroups.length, 'series')
      );
      if (paginationNode) children.push(paginationNode);

      resultsRegionEl.replaceChildren(...children);
      pruneOffscreenCoversSafely(renderedIds);
      return;
    }

    // 5. Standard Book Shelf (Grid or List) — including Series Drill-Down
    const matchedBooks = getFilteredItemsForCurrentView();
    updateHeaderCount(matchedBooks.length);

    const fragmentChildren = [];

    // Optional Series Drill-Down Header Bar
    if (activeCategory === 'series' && selectedSeriesKey) {
      const fullSeriesBooks = books.filter(
        (b) => normalizeSeriesKey(b.series) === selectedSeriesKey
      );
      const totalInSeries = fullSeriesBooks.length;
      const noun = totalInSeries === 1 ? 'volume' : 'volumes';

      fragmentChildren.push(
        el('div', { className: 'series-drilldown-bar', id: 'series-drilldown-bar' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary series-back-btn',
              id: 'btn-series-back',
              onClick: () => exitSeriesDrillDown({ restoreFocus: true }),
            },
            [createIcon('chevronLeft', 'icon icon--sm'), 'All Series']
          ),
          el('div', { className: 'series-drilldown-copy' }, [
            el('h2', {
              className: 'series-drilldown-title',
              id: 'series-drilldown-title',
              textContent: selectedSeriesTitle || 'Series',
            }),
            el('span', {
              className: 'series-drilldown-meta',
              textContent:
                matchedBooks.length !== totalInSeries
                  ? `${matchedBooks.length} matching of ${totalInSeries} ${noun}`
                  : `${totalInSeries} ${noun} · Ordered by volume`,
            }),
          ]),
        ])
      );
    }

    if (matchedBooks.length === 0) {
      const isFiltered = hasActiveSearchOrFilters();
      const emptyActions = [];
      if (isFiltered) {
        emptyActions.push(
          el('button', {
            type: 'button',
            className: 'btn btn--primary',
            id: 'btn-empty-reset-filters',
            textContent: 'Clear Search & Filters',
            onClick: () => resetSearchAndFilters(),
          })
        );
      }
      if (activeCategory === 'series' && selectedSeriesKey) {
        emptyActions.push(
          el('button', {
            type: 'button',
            className: 'btn btn--secondary',
            id: 'btn-empty-back-series',
            textContent: 'Back to All Series',
            onClick: () => exitSeriesDrillDown({ restoreFocus: true }),
          })
        );
      } else if (activeCategory !== 'all') {
        emptyActions.push(
          el('button', {
            type: 'button',
            className: 'btn btn--secondary',
            id: 'btn-switch-all-books',
            textContent: 'Show All Books',
            onClick: () => selectCategory('all'),
          })
        );
      }

      const categoryLabel =
        CATEGORY_DEFS.find((c) => c.id === activeCategory)?.label || 'Library';
      fragmentChildren.push(
        el('div', { className: 'empty-state library-empty-state', id: 'library-no-results' }, [
          el('div', { className: 'empty-state-icon' }, [createIcon('search', 'icon icon--lg')]),
          el('h2', {
            className: 'empty-state-title',
            textContent: isFiltered
              ? 'No matching books found'
              : `No books in ${categoryLabel}`,
          }),
          el('p', {
            className: 'empty-state-body',
            textContent: isFiltered
              ? 'No imported volumes match your current search and filter combination.'
              : activeCategory === 'recent-read' || activeCategory === 'reading' || activeCategory === 'completed'
                ? 'Reading categories reflect actual stored progress from IndexedDB and stay empty until books have matching reading progress.'
                : 'No books match this view yet.',
          }),
          emptyActions.length > 0
            ? el('div', { className: 'library-empty-actions' }, emptyActions)
            : null,
        ])
      );

      resultsRegionEl.replaceChildren(...fragmentChildren);
      pruneOffscreenCoversSafely(renderedIds);
      return;
    }

    const page = paginateItems(matchedBooks, visibleCount, DEFAULT_PAGE_SIZE);
    for (const book of page.visibleItems) {
      renderedIds.add(book.id);
    }

    if (viewMode === 'list') {
      fragmentChildren.push(
        el(
          'div',
          {
            className: 'library-list',
            id: 'library-book-list',
            'aria-label': 'Library books list',
          },
          page.visibleItems.map((book) => buildListBookRow(book, token))
        )
      );
    } else {
      fragmentChildren.push(
        el(
          'div',
          {
            className: 'library-grid',
            id: 'library-book-grid',
            'aria-label': 'Library books grid',
          },
          page.visibleItems.map((book) => buildGridBookCard(book, token))
        )
      );
    }

    const paginationNode = buildPaginationFooter(
      page,
      page.totalCount === 1 ? 'volume' : 'volumes',
      () => loadMoreItems(matchedBooks.length, 'volumes')
    );
    if (paginationNode) {
      fragmentChildren.push(paginationNode);
    }

    resultsRegionEl.replaceChildren(...fragmentChildren);
    pruneOffscreenCoversSafely(renderedIds);
  }

  function loadMoreItems(totalCount, itemNoun) {
    const prevCount = visibleCount;
    visibleCount = Math.min(totalCount, visibleCount + DEFAULT_PAGE_SIZE);
    const added = visibleCount - prevCount;
    renderResults();

    // Preserve predictable keyboard focus after incremental page load
    const loadMoreBtn = document.getElementById('btn-load-more');
    if (loadMoreBtn) {
      loadMoreBtn.focus();
    } else if (resultsRegionEl) {
      const focusables = resultsRegionEl.querySelectorAll(
        'button.book-card-trigger, button.book-row-main, button.series-card-trigger'
      );
      const firstNew = focusables[prevCount];
      if (firstNew instanceof HTMLElement) {
        firstNew.focus();
      }
    }

    announce(`Loaded ${added} more ${itemNoun}. Showing ${visibleCount} of ${totalCount}.`);
  }

  function selectCategory(nextCategory) {
    if (activeCategory === nextCategory && !selectedSeriesKey) return;
    activeCategory = nextCategory;
    selectedSeriesKey = null;
    selectedSeriesTitle = '';
    userOverrodeSortInSeries = false;
    visibleCount = DEFAULT_PAGE_SIZE;
    updateToolbarControlsDom();
    renderResults();
    onStatsChange();

    const label = CATEGORY_DEFS.find((c) => c.id === nextCategory)?.label || nextCategory;
    announce(`Showing category: ${label}.`);
  }

  async function setViewMode(nextMode) {
    if (!VALID_LIBRARY_VIEW_MODES.includes(nextMode) || nextMode === viewMode) return;
    viewMode = nextMode;
    updateToolbarControlsDom();
    renderResults();
    onStatsChange();

    if (settings) {
      const res = await settings.set(SETTING_KEYS.LIBRARY_VIEW_MODE, nextMode);
      if (!res.persisted) {
        showToast(`View: ${nextMode === 'grid' ? 'Grid' : 'List'} (temporary — will not survive reload)`);
      }
    }
    announce(`Switched library to ${nextMode === 'grid' ? 'Grid' : 'List'} view.`);
  }

  async function setSortBy(nextSort) {
    if (!VALID_LIBRARY_SORT_KEYS.includes(nextSort)) return;
    sortBy = nextSort;
    if (activeCategory === 'series' && selectedSeriesKey) {
      userOverrodeSortInSeries = true;
    }
    visibleCount = DEFAULT_PAGE_SIZE;
    updateToolbarControlsDom();
    renderResults();
    onStatsChange();

    if (settings) {
      const res = await settings.set(SETTING_KEYS.LIBRARY_SORT_BY, nextSort);
      if (!res.persisted) {
        showToast('Sort preference applied temporarily');
      }
    }
    const label = SORT_OPTIONS.find((s) => s.value === nextSort)?.label || nextSort;
    announce(`Sorted library by ${label}.`);
  }

  function scheduleSearchRender() {
    visibleCount = DEFAULT_PAGE_SIZE;
    updateToolbarControlsDom();
    if (searchFrameId !== null) {
      window.cancelAnimationFrame(searchFrameId);
    }
    searchFrameId = window.requestAnimationFrame(() => {
      searchFrameId = null;
      if (!mounted) return;
      renderResults();
      onStatsChange();
      const matchedCount = getFilteredItemsForCurrentView().length;
      const trimmed = searchQuery.trim();
      if (trimmed) {
        schedulePoliteAnnouncement(
          `${matchedCount} ${matchedCount === 1 ? 'book' : 'books'} matching "${trimmed}".`
        );
      } else {
        schedulePoliteAnnouncement(`Search cleared. Showing ${matchedCount} books.`);
      }
    });
  }

  function handleFilterChange(key, value) {
    filters = { ...filters, [key]: value };
    // Avoid dead-end when changing series filter while drilled into a different series
    if (key === 'series' && selectedSeriesKey) {
      if (value === 'all' || normalizeSeriesKey(value) !== selectedSeriesKey) {
        selectedSeriesKey = null;
        selectedSeriesTitle = '';
        userOverrodeSortInSeries = false;
      }
    }
    visibleCount = DEFAULT_PAGE_SIZE;
    updateToolbarControlsDom();
    renderResults();
    onStatsChange();

    const matchedCount = getFilteredItemsForCurrentView().length;
    announce(`Filter updated. ${matchedCount} ${matchedCount === 1 ? 'volume' : 'volumes'} shown.`);
  }

  function buildViewDom() {
    categoryNodes.clear();

    fileInputEl = el('input', {
      type: 'file',
      id: 'epub-file-input',
      className: 'sr-only',
      accept: '.epub,application/epub+zip',
      multiple: true,
      onChange: (event) => {
        const input = event.target;
        const selected = Array.from(input.files || []);
        input.value = '';
        if (selected.length > 0) {
          onImportFile(selected);
        }
      },
    });

    totalCountEl = el('span', {
      className: 'library-count-pill',
      id: 'library-total-count',
      textContent: 'Loading…',
    });

    importBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--primary library-import-btn',
        id: 'btn-import-epub',
        onClick: () => fileInputEl?.click(),
      },
      [createIcon('upload', 'icon icon--sm'), el('span', { textContent: 'Import EPUB' })]
    );

    btnViewGridEl = el(
      'button',
      {
        type: 'button',
        className: 'library-view-btn',
        id: 'btn-view-grid',
        'aria-label': 'Grid view',
        'aria-pressed': String(viewMode === 'grid'),
        title: 'Grid view',
        onClick: () => setViewMode('grid'),
      },
      [createIcon('grid', 'icon icon--sm')]
    );

    btnViewListEl = el(
      'button',
      {
        type: 'button',
        className: 'library-view-btn',
        id: 'btn-view-list',
        'aria-label': 'List view',
        'aria-pressed': String(viewMode === 'list'),
        title: 'List view',
        onClick: () => setViewMode('list'),
      },
      [createIcon('list', 'icon icon--sm')]
    );

    const viewToggleGroup = el(
      'div',
      {
        className: 'library-view-toggle',
        role: 'group',
        'aria-label': 'Library view mode',
      },
      [btnViewGridEl, btnViewListEl]
    );

    const header = el('header', { className: 'library-header' }, [
      el('div', { className: 'library-header-title-row' }, [
        el('div', { className: 'library-heading-group' }, [
          el('h1', { className: 'view-title', id: 'library-heading', textContent: 'Library' }),
          totalCountEl,
        ]),
        el('div', { className: 'library-header-actions' }, [
          fileInputEl,
          importBtnEl,
          viewToggleGroup,
        ]),
      ]),
    ]);

    importSlotEl = el('div', { className: 'library-import-slot', id: 'library-import-slot' });

    // Category pills with horizontal scroll on phone & Left/Right arrow navigation
    const categoryButtons = CATEGORY_DEFS.map((def, idx) => {
      const countEl = el('span', {
        className: 'library-cat-count',
        id: `cat-count-${def.id}`,
        textContent: '0',
      });
      const btn = el(
        'button',
        {
          type: 'button',
          className: 'library-cat-pill',
          id: `cat-${def.id}`,
          dataset: { category: def.id },
          'aria-pressed': String(activeCategory === def.id),
          onClick: () => selectCategory(def.id),
          onKeydown: (event) => {
            if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') {
              return;
            }
            event.preventDefault();
            let nextIdx = idx;
            if (event.key === 'ArrowRight') nextIdx = (idx + 1) % CATEGORY_DEFS.length;
            else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + CATEGORY_DEFS.length) % CATEGORY_DEFS.length;
            else if (event.key === 'Home') nextIdx = 0;
            else if (event.key === 'End') nextIdx = CATEGORY_DEFS.length - 1;
            const nextDef = CATEGORY_DEFS[nextIdx];
            categoryNodes.get(nextDef.id)?.btn?.focus();
          },
        },
        [el('span', { className: 'library-cat-label', textContent: def.label }), countEl]
      );
      categoryNodes.set(def.id, { btn, countEl });
      return btn;
    });

    const categoryNav = el(
      'nav',
      {
        className: 'library-categories',
        id: 'library-categories',
        'aria-label': 'Library categories',
      },
      categoryButtons
    );

    // Search + Sort + Filters toolbar
    searchInputEl = el('input', {
      type: 'search',
      id: 'library-search-input',
      className: 'library-search-input',
      placeholder: 'Search title, author, or series…',
      autocomplete: 'off',
      spellcheck: 'false',
      value: searchQuery,
      onInput: (event) => {
        searchQuery = event.target.value;
        scheduleSearchRender();
      },
      onKeydown: (event) => {
        if (event.key === 'Escape' && searchQuery.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          searchQuery = '';
          searchInputEl.value = '';
          scheduleSearchRender();
        }
      },
    });

    clearSearchBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn library-search-clear',
        id: 'btn-clear-search',
        'aria-label': 'Clear search',
        hidden: searchQuery.length === 0,
        onClick: () => {
          searchQuery = '';
          searchInputEl.value = '';
          searchInputEl.focus();
          scheduleSearchRender();
        },
      },
      [createIcon('xCircle', 'icon icon--sm')]
    );

    const searchField = el('div', { className: 'library-search-field' }, [
      el('label', {
        className: 'sr-only',
        for: 'library-search-input',
        textContent: 'Search library by title, author, or series',
      }),
      el('span', { className: 'library-search-icon', 'aria-hidden': 'true' }, [
        createIcon('search', 'icon icon--sm'),
      ]),
      searchInputEl,
      clearSearchBtnEl,
    ]);

    sortSelectEl = el(
      'select',
      {
        id: 'library-sort-select',
        className: 'library-select',
        'aria-label': 'Sort books',
        onChange: (event) => setSortBy(event.target.value),
      },
      SORT_OPTIONS.map((opt) =>
        el('option', {
          value: opt.value,
          textContent: opt.label,
          selected: opt.value === sortBy,
        })
      )
    );

    filterCountBadgeEl = el('span', {
      className: 'library-filter-badge',
      id: 'library-filter-count',
      hidden: getActiveFilterCount() === 0,
      textContent: String(getActiveFilterCount()),
    });

    filterToggleBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--secondary library-filter-btn',
        id: 'btn-toggle-filters',
        'aria-expanded': String(filtersOpen),
        'aria-controls': 'library-filter-panel',
        onClick: () => {
          filtersOpen = !filtersOpen;
          updateToolbarControlsDom();
          announce(filtersOpen ? 'Filters panel opened.' : 'Filters panel closed.');
        },
      },
      [
        createIcon('filter', 'icon icon--sm'),
        el('span', { textContent: 'Filters' }),
        filterCountBadgeEl,
      ]
    );

    toolbarResetBtnEl = el('button', {
      type: 'button',
      className: 'btn btn--ghost library-reset-btn',
      id: 'btn-reset-toolbar',
      hidden: !hasActiveSearchOrFilters(),
      textContent: 'Reset',
      onClick: () => resetSearchAndFilters(),
    });

    const toolbar = el('div', { className: 'library-toolbar', id: 'library-toolbar' }, [
      searchField,
      el('div', { className: 'library-toolbar-controls' }, [
        el('div', { className: 'library-sort-wrap' }, [
          el('label', {
            className: 'sr-only',
            for: 'library-sort-select',
            textContent: 'Sort library',
          }),
          sortSelectEl,
        ]),
        filterToggleBtnEl,
        toolbarResetBtnEl,
      ]),
    ]);

    // Filter Panel
    filterStatusEl = el(
      'select',
      {
        id: 'filter-status',
        className: 'library-select library-select--full',
        onChange: (event) => handleFilterChange('status', event.target.value),
      },
      [
        el('option', { value: 'all', textContent: 'All statuses' }),
        el('option', { value: READING_STATUSES.NOT_STARTED, textContent: 'Not Started' }),
        el('option', { value: READING_STATUSES.READING, textContent: 'Currently Reading' }),
        el('option', { value: READING_STATUSES.COMPLETED, textContent: 'Completed' }),
      ]
    );

    filterAuthorEl = el(
      'select',
      {
        id: 'filter-author',
        className: 'library-select library-select--full',
        onChange: (event) => handleFilterChange('author', event.target.value),
      },
      [el('option', { value: 'all', textContent: 'All authors' })]
    );

    filterSeriesEl = el(
      'select',
      {
        id: 'filter-series',
        className: 'library-select library-select--full',
        onChange: (event) => handleFilterChange('series', event.target.value),
      },
      [el('option', { value: 'all', textContent: 'All series' })]
    );

    filterCoverEl = el(
      'select',
      {
        id: 'filter-cover',
        className: 'library-select library-select--full',
        onChange: (event) => handleFilterChange('cover', event.target.value),
      },
      [
        el('option', { value: 'all', textContent: 'All books' }),
        el('option', { value: 'with-cover', textContent: 'With Cover' }),
        el('option', { value: 'without-cover', textContent: 'Without Cover' }),
      ]
    );

    filterSummaryEl = el('span', {
      className: 'library-filter-summary',
      id: 'library-filter-summary',
      textContent: 'No active filters',
    });

    filterPanelEl = el(
      'section',
      {
        className: 'library-filter-panel',
        id: 'library-filter-panel',
        'aria-label': 'Library filters',
        hidden: !filtersOpen,
      },
      [
        el('div', { className: 'library-filter-grid' }, [
          el('div', { className: 'library-filter-field' }, [
            el('label', { className: 'library-filter-label', for: 'filter-status', textContent: 'Reading Status' }),
            filterStatusEl,
          ]),
          el('div', { className: 'library-filter-field' }, [
            el('label', { className: 'library-filter-label', for: 'filter-author', textContent: 'Author' }),
            filterAuthorEl,
          ]),
          el('div', { className: 'library-filter-field' }, [
            el('label', { className: 'library-filter-label', for: 'filter-series', textContent: 'Series' }),
            filterSeriesEl,
          ]),
          el('div', { className: 'library-filter-field' }, [
            el('label', { className: 'library-filter-label', for: 'filter-cover', textContent: 'Cover' }),
            filterCoverEl,
          ]),
        ]),
        el('div', { className: 'library-filter-footer' }, [
          filterSummaryEl,
          el('button', {
            type: 'button',
            className: 'btn btn--ghost',
            id: 'btn-reset-filters',
            textContent: 'Reset Filters',
            onClick: () => resetSearchAndFilters(),
          }),
        ]),
      ]
    );

    resultsRegionEl = el('div', {
      className: 'library-results-region',
      id: 'library-results-region',
    });

    // Root section also supports direct drag-and-drop EPUB importing anywhere on the Library page
    let dragDepth = 0;
    const section = el(
      'section',
      {
        className: 'view-container library-view',
        id: 'epub-dropzone',
        'aria-labelledby': 'library-heading',
        onDragenter: (event) => {
          event.preventDefault();
          const { storageUnavailable, importJob } = getImportState();
          if (storageUnavailable || importJob) return;
          dragDepth += 1;
          section.classList.add('library-view--dragover');
        },
        onDragover: (event) => {
          event.preventDefault();
        },
        onDragleave: () => {
          dragDepth = Math.max(0, dragDepth - 1);
          if (dragDepth === 0) {
            section.classList.remove('library-view--dragover');
          }
        },
        onDrop: (event) => {
          event.preventDefault();
          dragDepth = 0;
          section.classList.remove('library-view--dragover');
          const { storageUnavailable, importJob } = getImportState();
          if (storageUnavailable || importJob) return;
          const dropped = Array.from(event.dataTransfer?.files || []);
          if (dropped.length > 0) {
            onImportFile(dropped);
          }
        },
      },
      [header, importSlotEl, categoryNav, toolbar, filterPanelEl, resultsRegionEl]
    );

    return section;
  }

  async function refresh({ preservePage = true } = {}) {
    if (!libraryStore) return;
    if (!hasLoadedOnce) {
      loading = true;
      loadError = null;
      if (mounted) renderResults();
    }

    try {
      const result = await libraryStore.loadLibrary();
      if (!result || result.isLatest === false) return;

      books = Array.isArray(result.items) ? result.items : [];
      loading = false;
      loadError = null;
      hasLoadedOnce = true;

      if (!preservePage) {
        visibleCount = DEFAULT_PAGE_SIZE;
      }

      // Guardrail #2: If drilled into a series that no longer has any books
      // (e.g., last book deleted or moved to another series), exit drill-down cleanly.
      if (
        selectedSeriesKey &&
        !books.some((b) => normalizeSeriesKey(b.series) === selectedSeriesKey)
      ) {
        selectedSeriesKey = null;
        selectedSeriesTitle = '';
        userOverrodeSortInSeries = false;
      }

      if (mounted) {
        syncFacetOptionsDom();
        updateToolbarControlsDom();
        syncImportUi();
        renderResults();
      }
      onStatsChange();
    } catch (error) {
      loading = false;
      loadError = error;
      if (mounted) {
        updateToolbarControlsDom();
        syncImportUi();
        renderResults();
      }
      onStatsChange();
    }
  }

  function getBookRenderIndex(bookId) {
    if (!mounted || !resultsRegionEl || !bookId) return -1;
    const buttons = Array.from(
      resultsRegionEl.querySelectorAll('button.book-card-trigger, button.book-row-main')
    );
    return buttons.findIndex((btn) => btn.dataset.bookId === bookId);
  }

  /**
   * Restore keyboard focus to a live, visible Library control after closing
   * Book Details, editing metadata (which may move a book out of a series or filter),
   * or deleting a book (Guardrail #2).
   *
   * @param {string | null} bookId
   * @param {{ preferAction?: boolean, fallbackIndex?: number, preferredSeries?: string }} [options]
   */
  function focusBookOrFallback(
    bookId,
    { preferAction = false, fallbackIndex = 0, preferredSeries = '' } = {}
  ) {
    if (!mounted || !rootEl) return false;

    // 1. Prefer the refreshed live control for the same book if still in the current view
    if (bookId && resultsRegionEl) {
      if (preferAction) {
        const actionBtn = Array.from(
          resultsRegionEl.querySelectorAll('button[data-book-action]')
        ).find((node) => node.dataset.bookAction === bookId);
        if (actionBtn instanceof HTMLElement) {
          actionBtn.focus();
          return true;
        }
      }
      const bookBtn = Array.from(
        resultsRegionEl.querySelectorAll('button.book-card-trigger, button.book-row-main')
      ).find((node) => node.dataset.bookId === bookId);
      if (bookBtn instanceof HTMLElement) {
        bookBtn.focus();
        return true;
      }
    }

    // 2. If the book was deleted or moved out of the active view/series, focus an adjacent visible book
    if (resultsRegionEl) {
      const remainingBooks = Array.from(
        resultsRegionEl.querySelectorAll('button.book-card-trigger, button.book-row-main')
      );
      if (remainingBooks.length > 0) {
        const safeIdx = Math.max(0, Math.min(fallbackIndex, remainingBooks.length - 1));
        remainingBooks[safeIdx].focus();
        return true;
      }

      // 3. If an orphaned series drill-down exited back to Series overview, focus preferred or first series card
      const seriesCards = Array.from(
        resultsRegionEl.querySelectorAll('button.series-card-trigger[data-series-key]')
      );
      if (seriesCards.length > 0) {
        const prefKey = normalizeSeriesKey(preferredSeries);
        const preferred = prefKey
          ? seriesCards.find((node) => node.dataset.seriesKey === prefKey)
          : null;
        (preferred || seriesCards[0]).focus();
        return true;
      }

      // 4. Series back button or empty-state primary action
      const fallbackAction = resultsRegionEl.querySelector(
        '#btn-series-back, #btn-empty-import-epub, #btn-empty-reset-filters, #btn-switch-all-books'
      );
      if (fallbackAction instanceof HTMLElement && !fallbackAction.hasAttribute('disabled')) {
        fallbackAction.focus();
        return true;
      }
    }

    // 5. Final fallback to active category pill or Import EPUB button
    const catBtn = categoryNodes.get(activeCategory)?.btn;
    if (catBtn instanceof HTMLElement) {
      catBtn.focus();
      return true;
    }
    if (importBtnEl instanceof HTMLElement && !importBtnEl.disabled) {
      importBtnEl.focus();
      return true;
    }
    return false;
  }

  function mount(container) {
    if (!container) return;
    loadPersistedPreferences();
    mounted = true;
    rootEl = buildViewDom();
    container.replaceChildren(rootEl);

    syncFacetOptionsDom();
    updateToolbarControlsDom();
    syncImportUi();
    renderResults();
    refresh({ preservePage: true });
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    renderToken += 1;
    clearPendingTimers();

    // Detach all library DOM nodes FIRST so zero mounted `<img>` references remain
    if (rootEl && rootEl.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    rootEl = null;
    resultsRegionEl = null;
    categoryNodes.clear();

    // Guardrail #1: Release all cover Object URLs cleanly upon leaving Library route
    coverCache?.revokeAll();
  }

  function handleEscape() {
    if (!mounted || !selectedSeriesKey) return false;
    return exitSeriesDrillDown({ restoreFocus: true });
  }

  // Subscribe once to library data mutations
  if (events) {
    events.on('library:changed', () => {
      if (mounted) {
        refresh({ preservePage: true });
      }
    });
  }

  return Object.freeze({
    mount,
    unmount,
    refresh,
    syncImportUi,
    updateImportProgressDom,
    getOverviewStats,
    getBookRenderIndex,
    focusBookOrFallback,
    handleEscape,
    isMounted: () => mounted,
  });
}
