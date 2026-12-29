/**
 * Global Bookmarks, Pinned Quotes & Scene Notes Route (`#/bookmarks`) — Phase 7 Stage 3.
 *
 * Architectural & accessibility guarantees:
 * - Zero `innerHTML` (pure safe DOM construction via `textContent` and local inline SVG icons).
 * - Stable two-region DOM shell so live multi-token search never destroys or blurs
 *   `#bookmarks-search-input` while typing.
 * - Guardrail #1: Monotonic `loadSeq` + `mounted` guard inside `refresh()` prevents stale
 *   overlapping async results from painting into detached DOM.
 * - Guardrail #2: Exposes `isModalOpen()` so `shell.js` blocks `Alt+1..5` while Edit or Delete
 *   modals are open, and unconditionally releases body scroll lock, focus-trap listeners,
 *   backdrops, and event subscriptions on `close`, `unmount()`, and `pagehide`.
 * - Strictly delegates all writes to `bookmarkStore` (`STORES.BOOKMARKS` only; zero writes to
 *   `EPUB_FILES`, `CHAPTERS`, `PARAGRAPHS`, `COVERS`, `EPISODES`, `PROGRESS`, or `ILLUSTRATIONS`).
 */

import { createIcon } from '../ui/icons.js';
import {
  BOOKMARK_KINDS,
  BOOKMARK_SORTS,
  MAX_QUOTE_LENGTH,
  MAX_NOTE_LENGTH,
  filterAndSortBookmarks,
  computeBookmarkStats,
} from './bookmark-store.js';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const KIND_TABS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All' }),
  Object.freeze({ id: 'bookmark', label: 'Bookmarks' }),
  Object.freeze({ id: 'quote', label: 'Pinned Quotes' }),
  Object.freeze({ id: 'note', label: 'Scene Notes' }),
]);

const SORT_OPTIONS = Object.freeze([
  Object.freeze({ id: 'newest', label: 'Newest' }),
  Object.freeze({ id: 'oldest', label: 'Oldest' }),
  Object.freeze({ id: 'book', label: 'By Volume' }),
]);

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

function sanitizeDomIdFragment(raw) {
  return String(raw || 'item').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function escapeAttrValue(val) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(String(val));
  }
  return String(val).replace(/["\\]/g, '\\$&');
}

function formatTimestamp(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function kindLabel(kind) {
  if (kind === 'quote') return 'Pinned Quote';
  if (kind === 'note') return 'Scene Note';
  return 'Bookmark';
}

function kindIcon(kind) {
  if (kind === 'quote') return 'quote';
  if (kind === 'note') return 'note';
  return 'bookmarkFilled';
}

function truncate(text, maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Create the mountable global `#/bookmarks` route controller.
 *
 * @param {{
 *   bookmarkStore: ReturnType<import('./bookmark-store.js').createBookmarkStore> | null,
 *   events?: { on: Function, emit?: Function } | null,
 *   onJumpToAnchor: (bookId: string, anchor: { chapterId?: string | null, paragraphId?: string | null }) => void,
 *   onOpenLibrary: () => void,
 *   onStatsChange?: () => void,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 * }} deps
 */
export function createBookmarksView({
  bookmarkStore = null,
  events = null,
  onJumpToAnchor,
  onOpenLibrary,
  onStatsChange = () => {},
  announce = () => {},
  showToast = () => {},
}) {
  let mounted = false;
  let loadSeq = 0;
  let loading = false;

  // Data snapshot
  /** @type {Array<Record<string, any>>} */
  let allItems = [];
  /** @type {Array<{ id: string, title: string, author: string }>} */
  let allBooks = [];
  let stats = computeBookmarkStats([]);
  /** @type {Array<Record<string, any>>} */
  let visibleItems = [];

  // Live filter/sort state (preserved cleanly across refreshes while mounted)
  let searchQuery = '';
  let selectedBookId = 'all';
  let selectedKind = 'all';
  let sortBy = 'newest';

  // Stable DOM references (never torn down during live search/filtering)
  /** @type {HTMLElement | null} */
  let containerEl = null;
  /** @type {HTMLElement | null} */
  let rootEl = null;
  /** @type {HTMLElement | null} */
  let totalBadgeEl = null;
  /** @type {HTMLInputElement | null} */
  let searchInputEl = null;
  /** @type {HTMLButtonElement | null} */
  let searchClearBtnEl = null;
  /** @type {HTMLSelectElement | null} */
  let bookSelectEl = null;
  /** @type {HTMLSelectElement | null} */
  let sortSelectEl = null;
  /** @type {Map<string, HTMLButtonElement>} */
  const kindPillBtns = new Map();
  /** @type {Map<string, HTMLElement>} */
  const kindPillCounts = new Map();
  /** @type {HTMLElement | null} */
  let filterSummaryRowEl = null;
  /** @type {HTMLElement | null} */
  let filterSummaryTextEl = null;
  /** @type {HTMLElement | null} */
  let resultsSlotEl = null;

  // Modal state (Edit dialog & Delete alertdialog — Guardrail #2)
  /** @type {HTMLElement | null} */
  let activeModalBackdropEl = null;
  /** @type {HTMLElement | null} */
  let activeModalDialogEl = null;
  /** @type {HTMLElement | null} */
  let activeModalTriggerEl = null;
  /** @type {'edit' | 'delete' | null} */
  let activeModalKind = null;
  let modalTrapAttached = false;
  let scrollLocked = false;
  let prevBodyOverflow = '';

  /** @type {Array<() => void>} */
  let unsubscribers = [];

  /* ------------------------------------------------------------------------
     Modal Scroll-Lock & Focus-Trap Helpers (Guardrail #2)
     ------------------------------------------------------------------------ */
  function lockBodyScroll() {
    if (scrollLocked || typeof document === 'undefined' || !document.body) return;
    prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    scrollLocked = true;
  }

  function unlockBodyScroll() {
    if (!scrollLocked) return;
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = prevBodyOverflow;
    }
    prevBodyOverflow = '';
    scrollLocked = false;
  }

  function handleModalFocusTrap(event) {
    if (!activeModalDialogEl || event.key !== 'Tab') return;
    const focusables = Array.from(
      activeModalDialogEl.querySelectorAll(FOCUSABLE_SELECTOR)
    ).filter((node) => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.hasAttribute('disabled') || node.getAttribute('aria-hidden') === 'true') {
        return false;
      }
      return node.offsetParent !== null || node === document.activeElement;
    });

    if (focusables.length === 0) {
      event.preventDefault();
      activeModalDialogEl.focus();
      return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const current = document.activeElement;
    if (event.shiftKey) {
      if (current === first || !activeModalDialogEl.contains(current)) {
        event.preventDefault();
        last.focus();
      }
    } else if (current === last || !activeModalDialogEl.contains(current)) {
      event.preventDefault();
      first.focus();
    }
  }

  function closeModal({ restoreFocus = true, focusSelector = '' } = {}) {
    const wasOpen = Boolean(activeModalBackdropEl);
    if (modalTrapAttached && typeof document !== 'undefined') {
      document.removeEventListener('keydown', handleModalFocusTrap, true);
      modalTrapAttached = false;
    }
    if (activeModalBackdropEl && activeModalBackdropEl.parentNode) {
      activeModalBackdropEl.parentNode.removeChild(activeModalBackdropEl);
    }
    activeModalBackdropEl = null;
    activeModalDialogEl = null;
    activeModalKind = null;
    unlockBodyScroll();

    const trigger = activeModalTriggerEl;
    activeModalTriggerEl = null;

    if (wasOpen && restoreFocus) {
      if (focusSelector && rootEl) {
        const nextEl = rootEl.querySelector(focusSelector);
        if (nextEl instanceof HTMLElement && nextEl.isConnected) {
          nextEl.focus({ preventScroll: true });
          return wasOpen;
        }
      }
      if (trigger && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      } else if (searchInputEl && searchInputEl.isConnected) {
        searchInputEl.focus({ preventScroll: true });
      }
    }
    return wasOpen;
  }

  function handlePageHide() {
    closeModal({ restoreFocus: false });
  }

  /* ------------------------------------------------------------------------
     Accessible Edit Modal Dialog (#bookmarks-edit-dialog)
     ------------------------------------------------------------------------ */
  function openEditDialog(item, triggerEl = null) {
    if (!mounted || !bookmarkStore || !item?.id) return;
    closeModal({ restoreFocus: false });

    activeModalTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : null;
    activeModalKind = 'edit';

    let selectedEditKind = BOOKMARK_KINDS.includes(item.kind) ? item.kind : 'bookmark';
    let saving = false;

    const errorEl = el('p', {
      className: 'bm-dialog-error',
      id: 'bookmarks-edit-error',
      role: 'alert',
      hidden: true,
    });

    const quoteInput = el('textarea', {
      className: 'bm-dialog-textarea',
      id: 'input-bm-edit-quote',
      rows: '3',
      maxlength: String(MAX_QUOTE_LENGTH),
      placeholder: 'Excerpt or favorite line from this scene…',
    });
    quoteInput.value = item.quoteText || '';

    const noteInput = el('textarea', {
      className: 'bm-dialog-textarea',
      id: 'input-bm-edit-note',
      rows: '4',
      maxlength: String(MAX_NOTE_LENGTH),
      placeholder: 'Personal thoughts, foreshadowing notes, or reminders…',
    });
    noteInput.value = item.noteText || '';

    const quoteGroup = el('div', { className: 'bm-dialog-field' }, [
      el('label', {
        className: 'bm-dialog-label',
        for: 'input-bm-edit-quote',
        textContent: 'Quote / Excerpt',
      }),
      quoteInput,
    ]);

    const noteGroup = el('div', { className: 'bm-dialog-field' }, [
      el('label', {
        className: 'bm-dialog-label',
        for: 'input-bm-edit-note',
        textContent: 'Scene Note',
      }),
      noteInput,
    ]);

    const kindDefs = [
      { id: 'bookmark', label: 'Bookmark', icon: 'bookmarkFilled' },
      { id: 'quote', label: 'Pin Quote', icon: 'quote' },
      { id: 'note', label: 'Scene Note', icon: 'note' },
    ];
    /** @type {Map<string, HTMLButtonElement>} */
    const editKindBtns = new Map();

    const syncEditKindUi = () => {
      for (const [k, btn] of editKindBtns.entries()) {
        btn.setAttribute('aria-pressed', String(k === selectedEditKind));
      }
      quoteGroup.hidden = selectedEditKind === 'bookmark';
      noteGroup.hidden = selectedEditKind !== 'note';
      errorEl.hidden = true;
      errorEl.textContent = '';
    };

    const kindGroup = el(
      'div',
      {
        className: 'bm-dialog-kind-group',
        role: 'group',
        'aria-label': 'Entry type',
      },
      kindDefs.map((def) => {
        const btn = el(
          'button',
          {
            type: 'button',
            className: 'bm-dialog-kind-btn',
            id: `btn-bm-edit-kind-${def.id}`,
            'aria-pressed': String(selectedEditKind === def.id),
            onClick: () => {
              selectedEditKind = def.id;
              syncEditKindUi();
            },
          },
          [createIcon(def.icon, 'icon icon--xs'), el('span', { textContent: def.label })]
        );
        editKindBtns.set(def.id, btn);
        return btn;
      })
    );

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-bm-edit-cancel',
      textContent: 'Cancel',
      onClick: () => {
        closeModal({ restoreFocus: true });
        announce('Closed edit dialog.');
      },
    });

    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn--primary',
      id: 'btn-bm-edit-save',
      textContent: 'Save Changes',
    });

    const form = el(
      'form',
      {
        className: 'bm-dialog-form',
        id: 'bookmarks-edit-form',
        onSubmit: async (event) => {
          event.preventDefault();
          if (saving) return;
          errorEl.hidden = true;
          errorEl.textContent = '';

          const payloadQuote = selectedEditKind === 'bookmark' ? '' : quoteInput.value;
          const payloadNote = selectedEditKind === 'note' ? noteInput.value : '';

          saving = true;
          saveBtn.disabled = true;
          try {
            await bookmarkStore.updateBookmark(item.id, {
              kind: selectedEditKind,
              quoteText: payloadQuote,
              noteText: payloadNote,
            });
            const focusBackSel = `#btn-bm-edit-${escapeAttrValue(sanitizeDomIdFragment(item.id))}`;
            await refresh();
            closeModal({ restoreFocus: true, focusSelector: focusBackSel });
            announce('Bookmark updated.');
            showToast('Bookmark updated');
          } catch (err) {
            saving = false;
            saveBtn.disabled = false;
            errorEl.textContent = err?.message || 'Please check the required fields.';
            errorEl.hidden = false;
          }
        },
      },
      [
        kindGroup,
        quoteGroup,
        noteGroup,
        errorEl,
        el('div', { className: 'bm-dialog-actions' }, [cancelBtn, saveBtn]),
      ]
    );

    syncEditKindUi();

    const subtitleText = [item.bookTitle || 'Untitled Volume', item.chapterTitle || '']
      .filter(Boolean)
      .join(' · ');

    activeModalDialogEl = el(
      'div',
      {
        className: 'bm-modal-dialog',
        id: 'bookmarks-edit-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'bookmarks-edit-title',
        tabindex: '-1',
        onClick: (event) => event.stopPropagation(),
      },
      [
        el('div', { className: 'bm-dialog-header' }, [
          el('div', { className: 'bm-dialog-title-wrap' }, [
            el('h2', {
              className: 'bm-dialog-title',
              id: 'bookmarks-edit-title',
              textContent: 'Edit Bookmark & Note',
            }),
            el('p', {
              className: 'bm-dialog-subtitle',
              id: 'bookmarks-edit-subtitle',
              textContent: subtitleText,
            }),
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'icon-btn',
              id: 'btn-bm-edit-close',
              'aria-label': 'Close edit dialog',
              onClick: () => {
                closeModal({ restoreFocus: true });
                announce('Closed edit dialog.');
              },
            },
            [createIcon('close', 'icon icon--sm')]
          ),
        ]),
        form,
      ]
    );

    activeModalBackdropEl = el(
      'div',
      {
        className: 'bm-modal-backdrop',
        id: 'bookmarks-edit-backdrop',
        onClick: () => {
          closeModal({ restoreFocus: true });
          announce('Closed edit dialog.');
        },
      },
      [activeModalDialogEl]
    );

    lockBodyScroll();
    document.body.appendChild(activeModalBackdropEl);
    if (!modalTrapAttached && typeof document !== 'undefined') {
      document.addEventListener('keydown', handleModalFocusTrap, true);
      modalTrapAttached = true;
    }

    const firstFocus =
      selectedEditKind === 'note'
        ? noteInput
        : selectedEditKind === 'quote'
          ? quoteInput
          : editKindBtns.get(selectedEditKind) || saveBtn;
    firstFocus.focus();
  }

  /* ------------------------------------------------------------------------
     Accessible Delete Confirmation alertdialog (#bookmarks-delete-dialog)
     ------------------------------------------------------------------------ */
  function openDeleteDialog(item, triggerEl = null, itemIndex = 0) {
    if (!mounted || !bookmarkStore || !item?.id) return;
    closeModal({ restoreFocus: false });

    activeModalTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : null;
    activeModalKind = 'delete';
    let deleting = false;

    const previewText = item.noteText
      ? truncate(item.noteText, 120)
      : item.quoteText
        ? `“${truncate(item.quoteText, 120)}”`
        : `${item.bookTitle || 'Untitled Volume'} — ${item.chapterTitle || 'Saved location'}`;

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-bm-delete-cancel',
      textContent: 'Cancel',
      onClick: () => {
        closeModal({ restoreFocus: true });
        announce('Cancelled deleting bookmark.');
      },
    });

    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn--danger',
      id: 'btn-bm-delete-confirm',
      textContent: 'Delete Entry',
      onClick: async () => {
        if (deleting) return;
        deleting = true;
        cancelBtn.disabled = true;
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Deleting…';
        try {
          const neighbor = visibleItems[itemIndex + 1] || visibleItems[itemIndex - 1] || null;
          const nextFocusSelector = neighbor
            ? `#btn-bm-jump-${escapeAttrValue(sanitizeDomIdFragment(neighbor.id))}`
            : '#bookmarks-search-input';
          await bookmarkStore.deleteBookmark(item.id);
          await refresh();
          closeModal({ restoreFocus: true, focusSelector: nextFocusSelector });
          announce('Bookmark deleted.');
          showToast('Bookmark deleted');
        } catch (err) {
          deleting = false;
          cancelBtn.disabled = false;
          confirmBtn.disabled = false;
          confirmBtn.textContent = 'Delete Entry';
          announce(err?.message || 'Could not delete bookmark.');
        }
      },
    });

    activeModalDialogEl = el(
      'div',
      {
        className: 'bm-modal-dialog bm-modal-dialog--confirm',
        id: 'bookmarks-delete-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': 'bookmarks-delete-title',
        'aria-describedby': 'bookmarks-delete-desc',
        tabindex: '-1',
        onClick: (event) => event.stopPropagation(),
      },
      [
        el('div', { className: 'bm-confirm-head' }, [
          el('span', { className: 'bm-confirm-icon', 'aria-hidden': 'true' }, [
            createIcon('warning', 'icon'),
          ]),
          el('div', { className: 'bm-dialog-title-wrap' }, [
            el('h2', {
              className: 'bm-dialog-title',
              id: 'bookmarks-delete-title',
              textContent: `Delete ${kindLabel(item.kind)}?`,
            }),
            el('p', {
              className: 'bm-dialog-subtitle',
              textContent: [item.bookTitle || 'Untitled Volume', item.chapterTitle || '']
                .filter(Boolean)
                .join(' · '),
            }),
          ]),
        ]),
        el('p', {
          className: 'bm-confirm-body',
          id: 'bookmarks-delete-desc',
          textContent: `This permanently removes this entry from IndexedDB without affecting your EPUB or reading progress. Preview: ${previewText}`,
        }),
        el('div', { className: 'bm-dialog-actions' }, [cancelBtn, confirmBtn]),
      ]
    );

    activeModalBackdropEl = el(
      'div',
      {
        className: 'bm-modal-backdrop',
        id: 'bookmarks-delete-backdrop',
        onClick: () => {
          closeModal({ restoreFocus: true });
          announce('Cancelled deleting bookmark.');
        },
      },
      [activeModalDialogEl]
    );

    lockBodyScroll();
    document.body.appendChild(activeModalBackdropEl);
    if (!modalTrapAttached && typeof document !== 'undefined') {
      document.addEventListener('keydown', handleModalFocusTrap, true);
      modalTrapAttached = true;
    }

    // Safe default: focus Cancel first
    cancelBtn.focus();
  }

  /* ------------------------------------------------------------------------
     Toolbar & Results Rendering (Focus-Preserving Updates)
     ------------------------------------------------------------------------ */
  function hasActiveFilters() {
    return (
      searchQuery.trim().length > 0 ||
      selectedBookId !== 'all' ||
      selectedKind !== 'all'
    );
  }

  function clearFilters({ focusSearch = false } = {}) {
    searchQuery = '';
    selectedBookId = 'all';
    selectedKind = 'all';
    if (searchInputEl) searchInputEl.value = '';
    if (bookSelectEl) bookSelectEl.value = 'all';
    applyFiltersAndRender();
    announce('Cleared bookmark filters.');
    if (focusSearch && searchInputEl && searchInputEl.isConnected) {
      searchInputEl.focus();
    }
  }

  function syncToolbarState() {
    if (totalBadgeEl) {
      totalBadgeEl.textContent = `${stats.total} ${stats.total === 1 ? 'entry' : 'entries'}`;
    }
    if (searchClearBtnEl) {
      searchClearBtnEl.hidden = searchQuery.length === 0;
    }

    const countsByTab = {
      all: stats.total,
      bookmark: stats.bookmarkCount,
      quote: stats.quoteCount,
      note: stats.noteCount,
    };
    for (const tab of KIND_TABS) {
      const btn = kindPillBtns.get(tab.id);
      if (btn) {
        btn.setAttribute('aria-pressed', String(selectedKind === tab.id));
      }
      const badge = kindPillCounts.get(tab.id);
      if (badge) {
        badge.textContent = String(countsByTab[tab.id] ?? 0);
      }
    }

    if (bookSelectEl) {
      // Only show volumes that exist (and preserve selection if still valid)
      const bookIdsWithBookmarks = new Set(allItems.map((i) => i.bookId));
      const relevantBooks = allBooks.filter((b) => bookIdsWithBookmarks.has(b.id));
      const validIds = new Set(relevantBooks.map((b) => b.id));
      if (selectedBookId !== 'all' && !validIds.has(selectedBookId)) {
        selectedBookId = 'all';
      }

      const opts = [
        el('option', {
          value: 'all',
          textContent:
            relevantBooks.length > 0
              ? `All Volumes (${relevantBooks.length})`
              : 'All Volumes',
        }),
        ...relevantBooks.map((b) =>
          el('option', { value: b.id, textContent: b.title || 'Untitled Volume' })
        ),
      ];
      bookSelectEl.replaceChildren(...opts);
      bookSelectEl.value = selectedBookId;
      bookSelectEl.disabled = relevantBooks.length === 0;
    }

    if (sortSelectEl) {
      sortSelectEl.value = sortBy;
    }
  }

  function renderResultsList() {
    if (!resultsSlotEl) return;

    const filtersActive = hasActiveFilters();
    if (filterSummaryRowEl && filterSummaryTextEl) {
      if (allItems.length > 0 && filtersActive) {
        filterSummaryRowEl.hidden = false;
        filterSummaryTextEl.textContent = `Showing ${visibleItems.length} of ${allItems.length} ${
          allItems.length === 1 ? 'entry' : 'entries'
        }`;
      } else {
        filterSummaryRowEl.hidden = true;
        filterSummaryTextEl.textContent = '';
      }
    }

    if (loading && allItems.length === 0) {
      resultsSlotEl.replaceChildren(
        el('div', { className: 'bm-status-card', role: 'status' }, [
          el('p', { className: 'bm-status-text', textContent: 'Loading saved bookmarks and notes…' }),
        ])
      );
      return;
    }

    if (allItems.length === 0) {
      resultsSlotEl.replaceChildren(
        el('div', { className: 'empty-state', id: 'bookmarks-empty-state' }, [
          el('div', { className: 'empty-state-icon', 'aria-hidden': 'true' }, [
            createIcon('bookmarks', 'icon icon--lg'),
          ]),
          el('h2', { className: 'empty-state-title', textContent: 'No bookmarks or notes yet' }),
          el('p', {
            className: 'empty-state-body',
            textContent:
              'Save a bookmark, pin a favorite quote, or write a scene note while reading in Scroll, VN Box, or Listen mode. Every entry stays anchored to its exact paragraph across episode edits.',
          }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary bm-empty-cta',
              id: 'btn-bookmarks-open-library',
              onClick: () => onOpenLibrary(),
            },
            [createIcon('bookOpen', 'icon icon--sm'), 'Open Library']
          ),
        ])
      );
      return;
    }

    if (visibleItems.length === 0) {
      resultsSlotEl.replaceChildren(
        el('div', { className: 'empty-state', id: 'bookmarks-no-match-state' }, [
          el('div', { className: 'empty-state-icon', 'aria-hidden': 'true' }, [
            createIcon('search', 'icon icon--lg'),
          ]),
          el('h2', { className: 'empty-state-title', textContent: 'No matching bookmarks or notes' }),
          el('p', {
            className: 'empty-state-body',
            textContent:
              'Try adjusting your search keywords, volume filter, or entry type filter.',
          }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary bm-empty-cta',
              id: 'btn-bookmarks-empty-reset',
              onClick: () => clearFilters({ focusSearch: true }),
            },
            [createIcon('xCircle', 'icon icon--sm'), 'Clear Filters']
          ),
        ])
      );
      return;
    }

    const cards = visibleItems.map((item, idx) => {
      const domFrag = sanitizeDomIdFragment(item.id);
      const dateStr = formatTimestamp(item.updatedAt || item.createdAt);

      const jumpBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--primary bm-card-btn bm-card-btn--jump',
          id: `btn-bm-jump-${domFrag}`,
          dataset: { action: 'jump', bookmarkId: item.id },
          onClick: () => {
            onJumpToAnchor(item.bookId, {
              chapterId: item.chapterId,
              paragraphId: item.paragraphId,
            });
          },
        },
        [createIcon('locate', 'icon icon--xs'), 'Jump to Scene']
      );

      const editBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--secondary bm-card-btn',
          id: `btn-bm-edit-${domFrag}`,
          dataset: { action: 'edit', bookmarkId: item.id },
          'aria-label': `Edit ${kindLabel(item.kind).toLowerCase()} in ${item.bookTitle || 'volume'}`,
          onClick: () => openEditDialog(item, editBtn),
        },
        [createIcon('edit', 'icon icon--xs'), 'Edit']
      );

      const deleteBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--ghost bm-card-btn bm-card-btn--delete',
          id: `btn-bm-delete-${domFrag}`,
          dataset: { action: 'delete', bookmarkId: item.id },
          'aria-label': `Delete ${kindLabel(item.kind).toLowerCase()} in ${item.bookTitle || 'volume'}`,
          onClick: () => openDeleteDialog(item, deleteBtn, idx),
        },
        [createIcon('trash', 'icon icon--xs'), 'Delete']
      );

      return el(
        'article',
        {
          className: 'bm-card',
          id: `bm-card-${domFrag}`,
          dataset: {
            bookmarkId: item.id,
            bookId: item.bookId,
            bookmarkKind: item.kind,
            paragraphId: item.paragraphId,
          },
        },
        [
          el('div', { className: 'bm-card-top' }, [
            el('span', { className: `bm-kind-pill bm-kind-pill--${item.kind}` }, [
              createIcon(kindIcon(item.kind), 'icon icon--xs'),
              el('span', { textContent: kindLabel(item.kind) }),
            ]),
            dateStr
              ? el('time', {
                  className: 'bm-card-date',
                  dateTime: new Date(item.updatedAt || item.createdAt).toISOString(),
                  textContent: dateStr,
                })
              : null,
          ]),
          el('div', { className: 'bm-card-source' }, [
            el('h2', {
              className: 'bm-card-book',
              textContent: item.bookTitle || 'Untitled Volume',
            }),
            item.chapterTitle
              ? el('p', {
                  className: 'bm-card-chapter',
                  textContent: item.chapterTitle,
                })
              : null,
          ]),
          item.quoteText
            ? el('blockquote', {
                className: 'bm-card-quote',
                textContent: `“${item.quoteText}”`,
              })
            : null,
          item.noteText
            ? el('p', {
                className: 'bm-card-note',
                textContent: item.noteText,
              })
            : null,
          !item.quoteText && !item.noteText
            ? el('p', {
                className: 'bm-card-placeholder',
                textContent: 'Saved reading spot anchored to exact paragraph.',
              })
            : null,
          el('div', { className: 'bm-card-actions' }, [jumpBtn, editBtn, deleteBtn]),
        ]
      );
    });

    resultsSlotEl.replaceChildren(
      el('div', { className: 'bm-grid', id: 'bookmarks-grid' }, cards)
    );
  }

  function applyFiltersAndRender() {
    if (!mounted) return;
    syncToolbarState();
    visibleItems = filterAndSortBookmarks(allItems, {
      query: searchQuery,
      bookId: selectedBookId,
      kind: selectedKind,
      sortBy,
    });
    renderResultsList();
    onStatsChange();
  }

  /**
   * Guardrail #1: Monotonic `loadSeq` + `mounted` check ensures overlapping async
   * refreshes or rapid route unmounts never overwrite live state or touch detached DOM.
   */
  async function refresh() {
    if (!mounted) return;
    const mySeq = ++loadSeq;

    if (!bookmarkStore) {
      allItems = [];
      allBooks = [];
      stats = computeBookmarkStats([]);
      visibleItems = [];
      loading = false;
      applyFiltersAndRender();
      return;
    }

    loading = true;
    if (allItems.length === 0) {
      renderResultsList();
    }

    try {
      const res = await bookmarkStore.getAllBookmarks();
      if (!mounted || mySeq !== loadSeq) return;
      allItems = Array.isArray(res?.items) ? res.items : [];
      allBooks = Array.isArray(res?.books) ? res.books : [];
      stats = res?.stats || computeBookmarkStats(allItems);
    } catch {
      if (!mounted || mySeq !== loadSeq) return;
      allItems = [];
      allBooks = [];
      stats = computeBookmarkStats([]);
    } finally {
      if (mounted && mySeq === loadSeq) {
        loading = false;
        applyFiltersAndRender();
      }
    }
  }

  function buildStaticShell() {
    totalBadgeEl = el('span', {
      className: 'bm-total-badge',
      id: 'bookmarks-total-badge',
      textContent: '0 entries',
    });

    const header = el('header', { className: 'bm-header' }, [
      el('div', { className: 'bm-header-copy' }, [
        el('div', { className: 'bm-title-row' }, [
          el('h1', { className: 'view-title', textContent: 'Bookmarks' }),
          totalBadgeEl,
        ]),
        el('p', {
          className: 'view-subtitle',
          textContent:
            'Search, organize, and jump straight back to your saved spots, pinned quotes, and scene notes across every volume.',
        }),
      ]),
    ]);

    searchInputEl = el('input', {
      type: 'search',
      className: 'bm-search-input',
      id: 'bookmarks-search-input',
      placeholder: 'Search quotes, notes, chapters, or titles…',
      'aria-label': 'Search bookmarks, quotes, and notes',
      autocomplete: 'off',
      spellcheck: 'false',
      onInput: (event) => {
        searchQuery = event.target.value || '';
        applyFiltersAndRender();
      },
    });
    searchInputEl.value = searchQuery;

    searchClearBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn bm-search-clear-btn',
        id: 'btn-bookmarks-search-clear',
        'aria-label': 'Clear search query',
        hidden: searchQuery.length === 0,
        onClick: () => {
          searchQuery = '';
          if (searchInputEl) {
            searchInputEl.value = '';
            searchInputEl.focus();
          }
          applyFiltersAndRender();
          announce('Search query cleared.');
        },
      },
      [createIcon('close', 'icon icon--xs')]
    );

    const searchWrap = el('div', { className: 'bm-search-wrap' }, [
      el('span', { className: 'bm-search-icon', 'aria-hidden': 'true' }, [
        createIcon('search', 'icon icon--sm'),
      ]),
      searchInputEl,
      searchClearBtnEl,
    ]);

    bookSelectEl = el(
      'select',
      {
        className: 'bm-select',
        id: 'bookmarks-book-filter',
        'aria-label': 'Filter by volume',
        onChange: (event) => {
          selectedBookId = event.target.value || 'all';
          applyFiltersAndRender();
          announce('Updated volume filter.');
        },
      },
      [el('option', { value: 'all', textContent: 'All Volumes' })]
    );

    sortSelectEl = el(
      'select',
      {
        className: 'bm-select',
        id: 'bookmarks-sort-select',
        'aria-label': 'Sort bookmarks',
        onChange: (event) => {
          const val = event.target.value;
          sortBy = BOOKMARK_SORTS.includes(val) ? val : 'newest';
          applyFiltersAndRender();
          announce(`Sorted bookmarks by ${val}.`);
        },
      },
      SORT_OPTIONS.map((opt) =>
        el('option', { value: opt.id, textContent: `Sort: ${opt.label}` })
      )
    );
    sortSelectEl.value = sortBy;

    kindPillBtns.clear();
    kindPillCounts.clear();
    const kindPillsRow = el(
      'div',
      {
        className: 'bm-kind-pills',
        id: 'bookmarks-kind-pills',
        role: 'group',
        'aria-label': 'Filter by entry type',
      },
      KIND_TABS.map((tab) => {
        const countEl = el('span', {
          className: 'bm-kind-pill-count',
          textContent: '0',
        });
        const btn = el(
          'button',
          {
            type: 'button',
            className: 'bm-filter-pill',
            id: `btn-bm-filter-${tab.id}`,
            'aria-pressed': String(selectedKind === tab.id),
            onClick: () => {
              if (selectedKind === tab.id) return;
              selectedKind = tab.id;
              applyFiltersAndRender();
              announce(`Filtered to ${tab.label}.`);
            },
          },
          [el('span', { textContent: tab.label }), countEl]
        );
        kindPillBtns.set(tab.id, btn);
        kindPillCounts.set(tab.id, countEl);
        return btn;
      })
    );

    const toolbar = el('section', { className: 'bm-toolbar', 'aria-label': 'Bookmark filters and search' }, [
      el('div', { className: 'bm-toolbar-top' }, [
        searchWrap,
        el('div', { className: 'bm-select-group' }, [bookSelectEl, sortSelectEl]),
      ]),
      kindPillsRow,
    ]);

    filterSummaryTextEl = el('span', {
      className: 'bm-filter-summary-text',
      id: 'bookmarks-filter-summary',
      'aria-live': 'polite',
    });

    filterSummaryRowEl = el(
      'div',
      {
        className: 'bm-filter-summary-row',
        id: 'bookmarks-filter-summary-row',
        hidden: true,
      },
      [
        filterSummaryTextEl,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--ghost bm-clear-filters-btn',
            id: 'btn-bookmarks-clear-filters',
            onClick: () => clearFilters({ focusSearch: true }),
          },
          [createIcon('xCircle', 'icon icon--xs'), 'Clear Filters']
        ),
      ]
    );

    resultsSlotEl = el('div', {
      className: 'bm-results-slot',
      id: 'bookmarks-results-slot',
    });

    return el('section', { className: 'view-container bm-view', id: 'bookmarks-view' }, [
      header,
      toolbar,
      filterSummaryRowEl,
      resultsSlotEl,
    ]);
  }

  /* ------------------------------------------------------------------------
     Public Lifecycle API
     ------------------------------------------------------------------------ */
  function mount(container) {
    if (!container) return;
    if (mounted) {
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
      unsubscribers.push(events.on('bookmarks:changed', onRefreshEvent));
      unsubscribers.push(events.on('library:changed', onRefreshEvent));
      unsubscribers.push(events.on('epub:imported', onRefreshEvent));
    }

    refresh();
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    loadSeq += 1;

    closeModal({ restoreFocus: false });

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

    if (rootEl && rootEl.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    rootEl = null;
    containerEl = null;
    totalBadgeEl = null;
    searchInputEl = null;
    searchClearBtnEl = null;
    bookSelectEl = null;
    sortSelectEl = null;
    kindPillBtns.clear();
    kindPillCounts.clear();
    filterSummaryRowEl = null;
    filterSummaryTextEl = null;
    resultsSlotEl = null;
  }

  function handleEscape() {
    if (!mounted) return false;
    if (activeModalBackdropEl) {
      const msg =
        activeModalKind === 'delete'
          ? 'Cancelled deleting bookmark.'
          : 'Closed edit dialog.';
      closeModal({ restoreFocus: true });
      announce(msg);
      return true;
    }
    return false;
  }

  function getContextStats() {
    return Object.freeze({
      total: stats.total,
      bookmarkCount: stats.bookmarkCount,
      quoteCount: stats.quoteCount,
      noteCount: stats.noteCount,
      bookCount: stats.bookCount,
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
    isModalOpen: () => Boolean(activeModalBackdropEl),
    getContextStats,
  });
}
