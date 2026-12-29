/**
 * Dedicated `#/gallery` Global Progressive Spoiler-Safe Illustration View (Phase 7 — Stage 4).
 *
 * Guarantees:
 * - Strictly zero `innerHTML` (pure DOM construction via `textContent` and `createIcon`).
 * - Strict spoiler shielding: locked items (`!(item.unlocked === true)`) render ZERO `<img>`
 *   elements, ZERO `alt`/`caption`/`href`/chapter-title metadata, and ZERO `URL.createObjectURL` calls.
 * - Unlocked thumbnails are hydrated lazily via a dedicated `GalleryUrlCache` with magic-byte
 *   verification, lock enforcement, active-DOM-safe `prune()` on filter changes, and full
 *   `revokeAll()` on `unmount()` and `pagehide` (`URL_SPY leaked === 0`).
 * - Per-book `"Unlock All (Spoilers)"` confirmation `alertdialog` defaults focus safely to Cancel
 *   and calls `illustrationStore.unlockAllForBook(bookId)` only upon explicit confirmation.
 * - Monotonic `loadSeq` + `hydrateSeq` + `mounted` guards prevent stale async paints.
 * - Live sync on `'illustrations:updated'`, `'library:changed'`, and `'epub:imported'`, plus
 *   Desktop `#context-panel` statistics.
 */

import { createIcon } from '../ui/icons.js';
import {
  GALLERY_STATUS_FILTERS,
  UNLOCK_SOURCES,
  computeIllustrationStats,
  computeBookUnlockSummaries,
  filterGalleryItems,
  createGalleryUrlCache,
} from './illustration-store.js';
import { createIllustrationLightbox } from './lightbox.js';

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') {
      node.className = value;
    } else if (key === 'textContent') {
      node.textContent = value;
    } else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== undefined && dv !== null) {
          node.dataset[dk] = String(dv);
        }
      }
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function sanitizeDomIdFragment(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function truncateText(text, maxChars = 96) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function getFocusableElements(container) {
  if (!container) return [];
  const selector = [
    'button:not([disabled])',
    '[href]',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ');
  return [...container.querySelectorAll(selector)].filter(
    (node) => node instanceof HTMLElement && !node.hidden && node.getClientRects().length > 0
  );
}

/**
 * Create the global `#/gallery` route controller.
 *
 * @param {{
 *   db?: ReturnType<import('../db/database.js').createDatabase> | null,
 *   illustrationStore?: ReturnType<import('./illustration-store.js').createIllustrationStore> | null,
 *   events?: { on: (event: string, fn: (payload?: any) => void) => () => void } | null,
 *   onJumpToAnchor?: (bookId: string, anchor: { chapterId?: string | null, paragraphId?: string | null }) => void,
 *   onOpenLibrary?: () => void,
 *   onStatsChange?: () => void,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 * }} deps
 */
export function createGalleryView({
  db = null,
  illustrationStore = null,
  events = null,
  onJumpToAnchor = () => {},
  onOpenLibrary = () => {},
  onStatsChange = () => {},
  announce = () => {},
  showToast = () => {},
} = {}) {
  const galleryCache = db ? createGalleryUrlCache({ db, maxEntries: 64 }) : null;
  const lightbox = createIllustrationLightbox({
    db,
    onJumpToScene: (item) => {
      if (!item?.bookId || !item?.paragraphId) return;
      onJumpToAnchor(item.bookId, {
        chapterId: item.chapterId || null,
        paragraphId: item.paragraphId,
      });
    },
    announce,
    showToast,
  });

  let mounted = false;
  let loading = false;
  let loadSeq = 0;
  let hydrateSeq = 0;

  // Data state
  /** @type {Array<Record<string, any>>} */
  let allItems = [];
  /** @type {Array<{ id: string, title: string, author: string }>} */
  let allBooks = [];
  let stats = computeIllustrationStats([]);
  /** @type {Map<string, { bookId: string, total: number, unlockedCount: number, lockedCount: number, percentUnlocked: number }>} */
  let perBookStats = new Map();
  /** @type {Array<Record<string, any>>} */
  let visibleItems = [];

  // Filter state
  let selectedBookId = 'all';
  /** @type {'all' | 'unlocked' | 'locked'} */
  let selectedStatus = 'all';

  // DOM refs (stable toolbar + dynamic summaries & results)
  /** @type {HTMLElement | null} */
  let containerEl = null;
  /** @type {HTMLElement | null} */
  let rootEl = null;
  /** @type {HTMLElement | null} */
  let totalBadgeEl = null;
  /** @type {HTMLSelectElement | null} */
  let bookSelectEl = null;
  /** @type {Map<string, HTMLButtonElement>} */
  const statusPillBtns = new Map();
  /** @type {Map<string, HTMLElement>} */
  const statusPillCounts = new Map();
  /** @type {HTMLElement | null} */
  let filterSummaryRowEl = null;
  /** @type {HTMLElement | null} */
  let filterSummaryTextEl = null;
  /** @type {HTMLElement | null} */
  let summariesSlotEl = null;
  /** @type {HTMLElement | null} */
  let resultsSlotEl = null;

  // Unlock All confirmation alertdialog state
  /** @type {HTMLElement | null} */
  let unlockBackdropEl = null;
  /** @type {HTMLElement | null} */
  let unlockDialogEl = null;
  /** @type {HTMLElement | null} */
  let unlockTriggerEl = null;
  let unlockTrapAttached = false;
  let unlockScrollLocked = false;
  let unlockPrevOverflow = '';
  let unlockBusy = false;

  /** @type {Array<() => void>} */
  let unsubscribers = [];

  function lockBodyScroll() {
    if (unlockScrollLocked || typeof document === 'undefined' || !document.body) return;
    unlockPrevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    unlockScrollLocked = true;
  }

  function unlockBodyScroll() {
    if (!unlockScrollLocked) return;
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = unlockPrevOverflow;
    }
    unlockPrevOverflow = '';
    unlockScrollLocked = false;
  }

  function hasActiveFilters() {
    return selectedBookId !== 'all' || selectedStatus !== 'all';
  }

  function handleUnlockFocusTrap(event) {
    if (!unlockDialogEl || event.key !== 'Tab') return;
    const focusables = getFocusableElements(unlockDialogEl);
    if (focusables.length === 0) {
      event.preventDefault();
      unlockDialogEl.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const current = document.activeElement;
    if (event.shiftKey) {
      if (current === first || !unlockDialogEl.contains(current)) {
        event.preventDefault();
        last.focus();
      }
    } else if (current === last || !unlockDialogEl.contains(current)) {
      event.preventDefault();
      first.focus();
    }
  }

  function closeUnlockDialog({ restoreFocus = true } = {}) {
    const wasOpen = Boolean(unlockBackdropEl);
    if (unlockTrapAttached && typeof document !== 'undefined') {
      document.removeEventListener('keydown', handleUnlockFocusTrap, true);
      unlockTrapAttached = false;
    }
    if (unlockBackdropEl && unlockBackdropEl.parentNode) {
      unlockBackdropEl.parentNode.removeChild(unlockBackdropEl);
    }
    unlockBackdropEl = null;
    unlockDialogEl = null;
    unlockBusy = false;
    unlockBodyScroll();

    const trigger = unlockTriggerEl;
    unlockTriggerEl = null;

    if (wasOpen && restoreFocus) {
      if (trigger && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      } else if (bookSelectEl && bookSelectEl.isConnected) {
        bookSelectEl.focus({ preventScroll: true });
      }
    }
    return wasOpen;
  }

  function openUnlockAllDialog(bookId, bookTitle, lockedCount, triggerEl = null) {
    if (!mounted || !illustrationStore || !bookId || lockedCount <= 0) return;
    closeUnlockDialog({ restoreFocus: false });

    unlockTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : null;
    unlockBusy = false;

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-gallery-unlock-cancel',
      textContent: 'Cancel',
      onClick: () => {
        closeUnlockDialog({ restoreFocus: true });
        announce('Cancelled unlocking illustrations.');
      },
    });

    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn--danger',
      id: 'btn-gallery-unlock-confirm',
      textContent: 'Reveal Spoilers',
      onClick: async () => {
        if (unlockBusy) return;
        unlockBusy = true;
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          const res = await illustrationStore.unlockAllForBook(bookId);
          closeUnlockDialog({ restoreFocus: false });
          const count = res?.newlyUnlockedCount ?? 0;
          announce(
            `Unlocked ${count} remaining ${count === 1 ? 'illustration' : 'illustrations'} for ${bookTitle}.`
          );
          showToast(
            count > 0
              ? `Unlocked ${count} ${count === 1 ? 'illustration' : 'illustrations'}`
              : 'All illustrations already unlocked'
          );
          await refresh();
          if (bookSelectEl && bookSelectEl.isConnected) {
            bookSelectEl.focus({ preventScroll: true });
          }
        } catch (err) {
          unlockBusy = false;
          confirmBtn.disabled = false;
          cancelBtn.disabled = false;
          announce(err?.message || 'Could not unlock illustrations.');
          showToast('Could not unlock illustrations');
        }
      },
    });

    unlockDialogEl = el(
      'div',
      {
        className: 'gal-dialog',
        id: 'gallery-unlock-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': 'gallery-unlock-title',
        'aria-describedby': 'gallery-unlock-desc',
        tabindex: '-1',
      },
      [
        el('div', { className: 'gal-dialog-head' }, [
          el('div', { className: 'gal-dialog-title-row' }, [
            el('span', { className: 'gal-dialog-warn-icon', 'aria-hidden': 'true' }, [
              createIcon('warning', 'icon'),
            ]),
            el('h2', {
              className: 'gal-dialog-title',
              id: 'gallery-unlock-title',
              textContent: 'Unlock All Illustrations (Spoilers)?',
            }),
          ]),
        ]),
        el('p', {
          className: 'gal-dialog-desc',
          id: 'gallery-unlock-desc',
          textContent: `Reveal ${lockedCount} locked ${
            lockedCount === 1 ? 'illustration' : 'illustrations'
          } from “${bookTitle}” before reaching those scenes? Previously unlocked reading timestamps will be preserved.`,
        }),
        el('div', { className: 'gal-dialog-actions' }, [cancelBtn, confirmBtn]),
      ]
    );

    unlockBackdropEl = el(
      'div',
      {
        className: 'gal-dialog-backdrop',
        id: 'gallery-unlock-backdrop',
        onClick: (event) => {
          if (event.target === unlockBackdropEl && !unlockBusy) {
            closeUnlockDialog({ restoreFocus: true });
            announce('Cancelled unlocking illustrations.');
          }
        },
      },
      [unlockDialogEl]
    );

    lockBodyScroll();
    document.body.appendChild(unlockBackdropEl);
    document.addEventListener('keydown', handleUnlockFocusTrap, true);
    unlockTrapAttached = true;

    // Safe default focus: Cancel
    cancelBtn.focus({ preventScroll: true });
  }

  function clearFilters({ focusSelect = false } = {}) {
    selectedBookId = 'all';
    selectedStatus = 'all';
    if (bookSelectEl) {
      bookSelectEl.value = 'all';
      if (focusSelect) {
        bookSelectEl.focus({ preventScroll: true });
      }
    }
    applyFiltersAndRender();
    announce('Gallery filters cleared.');
  }

  function syncBookSelectOptions() {
    if (!bookSelectEl) return;
    const booksWithArt = allBooks.filter((b) => perBookStats.has(b.id));

    // Auto-reset if selected volume was deleted or has no artwork
    if (selectedBookId !== 'all' && !perBookStats.has(selectedBookId)) {
      selectedBookId = 'all';
    }

    const opts = [
      el('option', {
        value: 'all',
        textContent: `All Volumes (${stats.unlockedCount}/${stats.total})`,
      }),
      ...booksWithArt.map((book) => {
        const bStat = perBookStats.get(book.id);
        return el('option', {
          value: book.id,
          textContent: `${book.title} (${bStat.unlockedCount}/${bStat.total})`,
        });
      }),
    ];

    bookSelectEl.replaceChildren(...opts);
    bookSelectEl.value = selectedBookId;
  }

  function syncToolbarCounts() {
    if (totalBadgeEl) {
      totalBadgeEl.textContent =
        stats.total > 0
          ? `${stats.unlockedCount} of ${stats.total} unlocked`
          : '0 illustrations';
    }

    // Status pill counts reflect current Volume filter (so user sees exact matches per status)
    const scopedItems =
      selectedBookId === 'all'
        ? allItems
        : allItems.filter((it) => it.bookId === selectedBookId);
    const scopedStats = computeIllustrationStats(scopedItems);
    const countsByStatus = {
      all: scopedStats.total,
      unlocked: scopedStats.unlockedCount,
      locked: scopedStats.lockedCount,
    };

    for (const statusId of GALLERY_STATUS_FILTERS) {
      const btn = statusPillBtns.get(statusId);
      const badge = statusPillCounts.get(statusId);
      if (btn) {
        btn.setAttribute('aria-pressed', String(selectedStatus === statusId));
      }
      if (badge) {
        badge.textContent = String(countsByStatus[statusId] ?? 0);
      }
    }
  }

  function renderBookSummaries() {
    if (!summariesSlotEl) return;
    const booksWithArt = allBooks.filter((b) => perBookStats.has(b.id));
    if (booksWithArt.length === 0) {
      summariesSlotEl.hidden = true;
      summariesSlotEl.replaceChildren();
      return;
    }

    const displayBooks =
      selectedBookId === 'all'
        ? booksWithArt
        : booksWithArt.filter((b) => b.id === selectedBookId);

    const cards = displayBooks.map((book) => {
      const bStat = perBookStats.get(book.id);
      const domFrag = sanitizeDomIdFragment(book.id);

      const fillEl = el('div', { className: 'gal-progress-fill' });
      fillEl.style.width = `${bStat.percentUnlocked}%`;

      const unlockBtn =
        bStat.lockedCount > 0 && illustrationStore
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn--ghost gal-unlock-book-btn',
                id: `btn-gallery-unlock-book-${domFrag}`,
                dataset: { action: 'unlock-all', bookId: book.id },
                onClick: () => {
                  openUnlockAllDialog(book.id, book.title, bStat.lockedCount, unlockBtn);
                },
              },
              [createIcon('unlock', 'icon icon--xs'), 'Unlock All (Spoilers)']
            )
          : el('span', { className: 'gal-complete-chip' }, [
              createIcon('checkCircle', 'icon icon--xs'),
              'All unlocked',
            ]);

      return el(
        'article',
        {
          className: 'gal-book-card',
          id: `gal-book-summary-${domFrag}`,
          dataset: { bookId: book.id },
        },
        [
          el('div', { className: 'gal-book-head' }, [
            el('div', { className: 'gal-book-copy' }, [
              el('h2', { className: 'gal-book-title', textContent: book.title }),
              el('p', {
                className: 'gal-book-meta',
                textContent: `${bStat.unlockedCount} of ${bStat.total} unlocked (${bStat.percentUnlocked}%)`,
              }),
            ]),
            unlockBtn,
          ]),
          el(
            'div',
            {
              className: 'gal-progress-track',
              role: 'progressbar',
              'aria-label': `${book.title} illustration unlock progress`,
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuenow': String(bStat.percentUnlocked),
            },
            [fillEl]
          ),
        ]
      );
    });

    summariesSlotEl.hidden = false;
    summariesSlotEl.replaceChildren(...cards);
  }

  async function hydrateThumbSlot(thumbSlotEl, item, mySeq) {
    if (!galleryCache || !item || item.unlocked !== true) return;
    let res;
    try {
      res = await galleryCache.getImageUrl(item.id);
    } catch {
      res = { status: 'corrupted', url: null };
    }
    if (!mounted || mySeq !== hydrateSeq || !thumbSlotEl.isConnected) return;

    if (res?.status === 'ready' && res.url) {
      const artNum = (Number.isInteger(item.ordinal) ? item.ordinal : 0) + 1;
      const img = el('img', {
        className: 'gal-thumb-img',
        src: res.url,
        alt: item.alt || item.caption || `Illustration #${artNum}`,
        loading: 'lazy',
        decoding: 'async',
      });
      img.addEventListener('error', () => {
        if (!mounted || mySeq !== hydrateSeq || !thumbSlotEl.isConnected) return;
        thumbSlotEl.replaceChildren(
          el('div', { className: 'gal-thumb-fallback', role: 'status' }, [
            createIcon('warning', 'icon'),
            el('span', { textContent: 'Preview unavailable' }),
          ])
        );
        galleryCache.revokeIds([item.id]);
      });
      thumbSlotEl.replaceChildren(img);
    } else {
      thumbSlotEl.replaceChildren(
        el('div', { className: 'gal-thumb-fallback', role: 'status' }, [
          createIcon('warning', 'icon'),
          el('span', { textContent: 'Preview unavailable' }),
        ])
      );
    }
  }

  function applyFiltersAndRender() {
    if (!mounted || !resultsSlotEl) return;

    syncBookSelectOptions();
    syncToolbarCounts();
    renderBookSummaries();

    visibleItems = filterGalleryItems(allItems, {
      bookId: selectedBookId,
      status: selectedStatus,
    });

    onStatsChange();

    if (filterSummaryRowEl && filterSummaryTextEl) {
      if (hasActiveFilters() && allItems.length > 0) {
        filterSummaryRowEl.hidden = false;
        filterSummaryTextEl.textContent = `Showing ${visibleItems.length} of ${allItems.length} ${
          allItems.length === 1 ? 'illustration' : 'illustrations'
        }`;
      } else {
        filterSummaryRowEl.hidden = true;
        filterSummaryTextEl.textContent = '';
      }
    }

    const myHydrateSeq = ++hydrateSeq;

    if (loading && allItems.length === 0) {
      resultsSlotEl.replaceChildren(
        el('div', { className: 'gal-status-card', role: 'status' }, [
          el('p', { className: 'gal-status-text', textContent: 'Loading gallery illustrations…' }),
        ])
      );
      galleryCache?.prune(new Set());
      return;
    }

    if (allItems.length === 0) {
      resultsSlotEl.replaceChildren(
        el('div', { className: 'empty-state', id: 'gallery-empty-state' }, [
          el('div', { className: 'empty-state-icon', 'aria-hidden': 'true' }, [
            createIcon('gallery', 'icon icon--lg'),
          ]),
          el('h2', {
            className: 'empty-state-title',
            textContent: 'No illustrations in your library yet',
          }),
          el('p', {
            className: 'empty-state-body',
            textContent:
              'Import an illustrated EPUB volume in your Library. Artwork starts spoiler-locked and unlocks automatically as you reach each scene while reading.',
          }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary gal-empty-cta',
              id: 'btn-gallery-open-library',
              onClick: () => onOpenLibrary(),
            },
            [createIcon('bookOpen', 'icon icon--sm'), 'Open Library']
          ),
        ])
      );
      galleryCache?.prune(new Set());
      return;
    }

    if (visibleItems.length === 0) {
      resultsSlotEl.replaceChildren(
        el('div', { className: 'empty-state', id: 'gallery-no-match-state' }, [
          el('div', { className: 'empty-state-icon', 'aria-hidden': 'true' }, [
            createIcon('filter', 'icon icon--lg'),
          ]),
          el('h2', {
            className: 'empty-state-title',
            textContent: 'No illustrations match these filters',
          }),
          el('p', {
            className: 'empty-state-body',
            textContent:
              selectedStatus === 'unlocked'
                ? 'Keep reading to unlock illustrations automatically, or switch filters to view locked artwork.'
                : 'Try changing the volume or status filter to view other illustrations.',
          }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary gal-empty-cta',
              id: 'btn-gallery-empty-reset',
              onClick: () => clearFilters({ focusSelect: true }),
            },
            [createIcon('xCircle', 'icon icon--sm'), 'Clear Filters']
          ),
        ])
      );
      galleryCache?.prune(new Set());
      return;
    }

    const visibleUnlockedItems = visibleItems.filter((it) => it.unlocked === true);
    const visibleUnlockedIds = new Set(visibleUnlockedItems.map((it) => it.id));

    const cards = visibleItems.map((item, idx) => {
      const artNum = (Number.isInteger(item.ordinal) ? item.ordinal : idx) + 1;
      const domFrag = sanitizeDomIdFragment(item.id);
      const showBookTitle = selectedBookId === 'all' && Boolean(item.bookTitle);

      if (!item.unlocked) {
        // Strict Spoiler Shield: ZERO <img>, ZERO alt/caption/href/chapter title, ZERO URL.createObjectURL
        return el(
          'article',
          {
            className: 'gal-card gal-card--locked',
            id: `gal-card-${domFrag}`,
            dataset: {
              illustrationId: item.id,
              bookId: item.bookId,
              unlocked: 'false',
            },
          },
          [
            el('div', { className: 'gal-shield', 'aria-hidden': 'true' }, [
              createIcon('lock', 'icon icon--lg'),
              el('span', { className: 'gal-shield-pill', textContent: 'Spoiler Locked' }),
            ]),
            el('div', { className: 'gal-card-body' }, [
              el('div', { className: 'gal-card-title-row' }, [
                el('h3', { className: 'gal-card-title', textContent: `Illustration #${artNum}` }),
              ]),
              showBookTitle
                ? el('p', { className: 'gal-card-book', textContent: item.bookTitle })
                : null,
              el('p', {
                className: 'gal-card-hint',
                textContent: 'Reach this scene while reading to unlock.',
              }),
            ]),
          ]
        );
      }

      const thumbSlot = el('div', { className: 'gal-thumb-slot' }, [
        el('div', { className: 'gal-thumb-fallback', role: 'status' }, [
          createIcon('image', 'icon'),
          el('span', { textContent: 'Loading…' }),
        ]),
      ]);
      hydrateThumbSlot(thumbSlot, item, myHydrateSeq);

      const openBtn = el(
        'button',
        {
          type: 'button',
          className: 'gal-thumb-btn',
          id: `btn-gallery-open-${domFrag}`,
          dataset: { action: 'open-lightbox', illustrationId: item.id },
          'aria-label': `Inspect Illustration #${artNum}${
            item.bookTitle ? ` from ${item.bookTitle}` : ''
          }`,
          onClick: () => {
            lightbox.open({
              items: visibleUnlockedItems,
              initialId: item.id,
              triggerEl: openBtn,
            });
          },
        },
        [thumbSlot]
      );

      const sourceLabel =
        item.unlockSource === UNLOCK_SOURCES.MANUAL_SPOILER ? 'Spoiler override' : 'Unlocked';
      const captionExcerpt = truncateText(item.caption || item.alt || '', 90);

      const jumpBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--secondary gal-card-jump-btn',
          id: `btn-gallery-jump-${domFrag}`,
          dataset: { action: 'jump', illustrationId: item.id },
          onClick: () => {
            onJumpToAnchor(item.bookId, {
              chapterId: item.chapterId || null,
              paragraphId: item.paragraphId,
            });
          },
        },
        [createIcon('locate', 'icon icon--xs'), 'Jump to Scene']
      );

      return el(
        'article',
        {
          className: 'gal-card gal-card--unlocked',
          id: `gal-card-${domFrag}`,
          dataset: {
            illustrationId: item.id,
            bookId: item.bookId,
            unlocked: 'true',
            unlockSource: item.unlockSource || UNLOCK_SOURCES.READING,
          },
        },
        [
          openBtn,
          el('div', { className: 'gal-card-body' }, [
            el('div', { className: 'gal-card-title-row' }, [
              el('h3', { className: 'gal-card-title', textContent: `Illustration #${artNum}` }),
              el('span', {
                className: 'gal-source-chip',
                dataset: { unlockSource: item.unlockSource || UNLOCK_SOURCES.READING },
                textContent: sourceLabel,
              }),
            ]),
            showBookTitle
              ? el('p', { className: 'gal-card-book', textContent: item.bookTitle })
              : null,
            captionExcerpt
              ? el('p', { className: 'gal-card-caption', textContent: captionExcerpt })
              : null,
            el('div', { className: 'gal-card-actions' }, [jumpBtn]),
          ]),
        ]
      );
    });

    // Replace DOM first so any filtered-out <img> elements detach cleanly before pruning cache
    resultsSlotEl.replaceChildren(el('div', { className: 'gal-grid', id: 'gallery-grid' }, cards));
    galleryCache?.prune(visibleUnlockedIds);
  }

  async function refresh() {
    if (!mounted) return;
    const mySeq = ++loadSeq;
    loading = true;
    if (allItems.length === 0) {
      applyFiltersAndRender();
    }

    if (!illustrationStore) {
      loading = false;
      allItems = [];
      allBooks = [];
      stats = computeIllustrationStats([]);
      perBookStats = new Map();
      applyFiltersAndRender();
      return;
    }

    try {
      const res = await illustrationStore.getAllIllustrations();
      if (!mounted || mySeq !== loadSeq) return;
      allItems = Array.isArray(res?.items) ? res.items : [];
      allBooks = Array.isArray(res?.books) ? res.books : [];
      stats = res?.stats || computeIllustrationStats(allItems);
      perBookStats =
        res?.perBookStats instanceof Map
          ? res.perBookStats
          : computeBookUnlockSummaries(allItems);
    } catch {
      if (!mounted || mySeq !== loadSeq) return;
      allItems = [];
      allBooks = [];
      stats = computeIllustrationStats([]);
      perBookStats = new Map();
    } finally {
      if (mounted && mySeq === loadSeq) {
        loading = false;
        applyFiltersAndRender();
      }
    }
  }

  function buildStaticShell() {
    totalBadgeEl = el('span', {
      className: 'gal-total-badge',
      id: 'gallery-total-badge',
      textContent: '0 illustrations',
    });

    const header = el('header', { className: 'gal-header' }, [
      el('div', { className: 'gal-header-copy' }, [
        el('div', { className: 'gal-title-row' }, [
          el('h1', { className: 'view-title', textContent: 'Gallery' }),
          totalBadgeEl,
        ]),
        el('p', {
          className: 'view-subtitle',
          textContent:
            'Spoiler-safe light-novel artwork that unlocks automatically as you reach each illustrated scene.',
        }),
      ]),
    ]);

    bookSelectEl = el(
      'select',
      {
        className: 'gal-select',
        id: 'gallery-book-filter',
        'aria-label': 'Filter gallery by volume',
        onChange: (event) => {
          selectedBookId = event.target.value || 'all';
          applyFiltersAndRender();
        },
      },
      [el('option', { value: 'all', textContent: 'All Volumes (0/0)' })]
    );

    const statusDefs = [
      { id: 'all', label: 'All' },
      { id: 'unlocked', label: 'Unlocked' },
      { id: 'locked', label: 'Locked' },
    ];
    statusPillBtns.clear();
    statusPillCounts.clear();

    const statusGroup = el(
      'div',
      {
        className: 'gal-status-pills',
        role: 'group',
        'aria-label': 'Filter by unlock status',
      },
      statusDefs.map((def) => {
        const countEl = el('span', { className: 'gal-pill-count', textContent: '0' });
        const btn = el(
          'button',
          {
            type: 'button',
            className: 'gal-filter-pill',
            id: `btn-gallery-filter-${def.id}`,
            'aria-pressed': String(selectedStatus === def.id),
            onClick: () => {
              if (selectedStatus === def.id) return;
              selectedStatus = def.id;
              applyFiltersAndRender();
              announce(`Showing ${def.label.toLowerCase()} illustrations.`);
            },
          },
          [el('span', { textContent: def.label }), countEl]
        );
        statusPillBtns.set(def.id, btn);
        statusPillCounts.set(def.id, countEl);
        return btn;
      })
    );

    filterSummaryTextEl = el('p', {
      className: 'gal-filter-summary-text',
      id: 'gallery-filter-summary-text',
      role: 'status',
      'aria-live': 'polite',
    });

    const clearFiltersBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--ghost gal-clear-filters-btn',
        id: 'btn-gallery-clear-filters',
        onClick: () => clearFilters({ focusSelect: true }),
      },
      [createIcon('xCircle', 'icon icon--xs'), 'Clear Filters']
    );

    filterSummaryRowEl = el(
      'div',
      {
        className: 'gal-filter-summary-row',
        id: 'gallery-filter-summary-row',
        hidden: true,
      },
      [filterSummaryTextEl, clearFiltersBtn]
    );

    const toolbar = el('div', { className: 'gal-toolbar surface-card' }, [
      el('div', { className: 'gal-toolbar-row' }, [bookSelectEl, statusGroup]),
      filterSummaryRowEl,
    ]);

    summariesSlotEl = el('section', {
      className: 'gal-book-summaries',
      id: 'gallery-book-summaries',
      'aria-label': 'Per-volume unlock progress',
      hidden: true,
    });

    resultsSlotEl = el('div', { className: 'gal-results', id: 'gallery-results-slot' });

    return el('section', { className: 'view-container gal-view', id: 'gallery-view' }, [
      header,
      toolbar,
      summariesSlotEl,
      resultsSlotEl,
    ]);
  }

  function handlePageHide() {
    lightbox.close({ restoreFocus: false });
    closeUnlockDialog({ restoreFocus: false });
    if (resultsSlotEl) resultsSlotEl.replaceChildren();
    galleryCache?.revokeAll();
  }

  function mount(container) {
    if (!container) return;
    if (mounted && containerEl === container) {
      refresh();
      return;
    }

    mounted = true;
    containerEl = container;
    rootEl = buildStaticShell();
    container.replaceChildren(rootEl);

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }

    unsubscribers = [];
    if (events) {
      const onRefreshEvent = () => {
        if (mounted) refresh();
      };
      unsubscribers.push(events.on('illustrations:updated', onRefreshEvent));
      unsubscribers.push(events.on('library:changed', onRefreshEvent));
      unsubscribers.push(events.on('epub:imported', onRefreshEvent));
    }

    refresh();
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    loadSeq += 1;
    hydrateSeq += 1;

    lightbox.close({ restoreFocus: false });
    closeUnlockDialog({ restoreFocus: false });

    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHide);
    }
    for (const unsub of unsubscribers) {
      try {
        unsub?.();
      } catch {
        // Ignore cleanup errors
      }
    }
    unsubscribers = [];

    // Detach DOM FIRST so no mounted <img> holds a revoked Blob URL
    if (rootEl && rootEl.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    galleryCache?.revokeAll();

    rootEl = null;
    containerEl = null;
    totalBadgeEl = null;
    bookSelectEl = null;
    statusPillBtns.clear();
    statusPillCounts.clear();
    filterSummaryRowEl = null;
    filterSummaryTextEl = null;
    summariesSlotEl = null;
    resultsSlotEl = null;
  }

  function handleEscape() {
    if (!mounted) return false;
    if (lightbox.isOpen()) {
      lightbox.close({ restoreFocus: true });
      announce('Closed illustration viewer.');
      return true;
    }
    if (unlockBackdropEl) {
      closeUnlockDialog({ restoreFocus: true });
      announce('Cancelled unlocking illustrations.');
      return true;
    }
    return false;
  }

  function getContextStats() {
    return Object.freeze({
      total: stats.total,
      unlockedCount: stats.unlockedCount,
      lockedCount: stats.lockedCount,
      percentUnlocked: stats.percentUnlocked,
      bookCount: perBookStats.size,
      shownCount: visibleItems.length,
      filtered: hasActiveFilters(),
    });
  }

  return Object.freeze({
    mount,
    unmount,
    refresh,
    handleEscape,
    isMounted: () => mounted,
    isModalOpen: () => Boolean(unlockBackdropEl || lightbox.isOpen()),
    getContextStats,
  });
}
