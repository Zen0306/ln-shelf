/**
 * Responsive Reader Navigation Sheet & Live Manual Episode Controls (Phase 6 — Stage 4).
 *
 * Presentation across the 3 responsive tiers:
 * - Phone (< 768px): Bottom sheet modal (`role="dialog"`, `aria-modal="true"`, focus trap + scroll lock).
 * - Phone Landscape (max-height: 500px) & Tablet (768px–1199px): Centered modal drawer (`role="dialog"`, `aria-modal="true"`).
 * - Desktop (>= 1200px): Toggleable persistent docked side panel inside `.reader-workspace`
 *   (`role="complementary"`, zero backdrop, zero body scroll lock, reading prose unobstructed).
 *
 * Strict Stage 4 boundaries & guardrails:
 * - Guardrail #1: Unconditional modal scroll-lock, backdrop, and focus-trap cleanup on close,
 *   destroy, `pagehide`, and live viewport re-parenting (`modal <-> docked`).
 * - Guardrail #2: Safe manual Split/Merge/Reset handling during Cold Open and Episode Complete states.
 * - Strictly zero `innerHTML` (pure DOM construction via `textContent` and `createIcon`).
 * - `Bookmarks` and `Illustrations` tabs are strictly honest Phase 7 placeholders (zero writes to
 *   `STORES.BOOKMARKS` or `STORES.ILLUSTRATIONS.unlockedAt`, zero Blob decoding).
 */

import { createIcon } from '../ui/icons.js';
import {
  estimateDurationSeconds,
  formatDurationLabel,
} from '../episodes/duration.js';
import {
  createGalleryUrlCache,
  UNLOCK_SOURCES,
} from '../illustrations/illustration-store.js';
import {
  createIllustrationLightbox,
  closeActiveLightbox,
} from '../illustrations/lightbox.js';

const TABS = Object.freeze([
  Object.freeze({ id: 'chapters', label: 'Chapters & Episodes', icon: 'listTree' }),
  Object.freeze({ id: 'bookmarks', label: 'Bookmarks', icon: 'bookmarks' }),
  Object.freeze({ id: 'illustrations', label: 'Illustrations', icon: 'gallery' }),
]);

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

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

function escapeAttrValue(val) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(String(val));
  }
  return String(val).replace(/["\\]/g, '\\$&');
}

function sanitizeDomIdFragment(raw) {
  return String(raw || 'item').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function truncateText(text, maxLen = 74) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function getEpisodeSubtitle(ep) {
  const upNextText = ep?.coldOpen?.upNext?.text || ep?.upNextText || '';
  if (upNextText) return truncateText(upNextText, 78);
  if (ep?.illustrationCount > 0 && (ep?.wordCount || 0) === 0) {
    return ep.illustrationCount === 1
      ? 'Full-page illustration'
      : `${ep.illustrationCount} illustrations`;
  }
  return `${ep?.wordCount || 0} words · ${ep?.paragraphCount || 0} beats`;
}

function resolveBookmarkLiveEpisode(item, episodes) {
  if (!Array.isArray(episodes) || episodes.length === 0) return null;
  for (let i = 0; i < episodes.length; i += 1) {
    const ep = episodes[i];
    if (Array.isArray(ep?.paragraphIds) && ep.paragraphIds.includes(item.paragraphId)) {
      return { ep, globalIdx: i };
    }
  }
  for (let i = 0; i < episodes.length; i += 1) {
    const ep = episodes[i];
    if (ep?.chapterId === item.chapterId) {
      return { ep, globalIdx: i };
    }
  }
  return null;
}

function bookmarkKindLabel(kind) {
  if (kind === 'quote') return 'Quote';
  if (kind === 'note') return 'Note';
  return 'Bookmark';
}

/**
 * Create the responsive Navigation Sheet controller for the Reader view.
 *
 * @param {{
 *   db?: ReturnType<import('../db/database.js').createDatabase> | null,
 *   viewport?: { getState: () => { tier: string } } | null,
 *   episodeStore?: ReturnType<import('../episodes/episode-store.js').createEpisodeStore> | null,
 *   bookmarkStore?: ReturnType<import('../bookmarks/bookmark-store.js').createBookmarkStore> | null,
 *   illustrationStore?: ReturnType<import('../illustrations/illustration-store.js').createIllustrationStore> | null,
 *   getReaderState: () => Record<string, any>,
 *   getPrefs: () => { effectiveTheme: string, wpm: number },
 *   getDesktopSlot: () => HTMLElement | null,
 *   getWorkspaceEl: () => HTMLElement | null,
 *   onSelectEpisode: (episodeId: string) => Promise<void> | void,
 *   onJumpToCurrentSpot: () => void,
 *   onJumpToAnchor?: (anchor: { chapterId?: string | null, paragraphId?: string | null }) => Promise<void> | void,
 *   onOpenBookmarkDialog?: (opts?: { bookmark?: Record<string, any> | null, triggerEl?: HTMLElement | null }) => void,
 *   onManualEpisodeEdit: (action: 'split' | 'merge' | 'reset', payload: Record<string, any>) => Promise<void>,
 *   onOpenChange?: (state: { open: boolean, presentation: 'modal' | 'docked' | 'closed' }) => void,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 * }} deps
 */
export function createNavigationSheet({
  db = null,
  viewport = null,
  episodeStore = null,
  bookmarkStore = null,
  illustrationStore = null,
  getReaderState,
  getPrefs,
  getDesktopSlot,
  getWorkspaceEl,
  onSelectEpisode,
  onJumpToCurrentSpot,
  onJumpToAnchor = async () => {},
  onOpenBookmarkDialog = () => {},
  onManualEpisodeEdit,
  onOpenChange = () => {},
  announce = () => {},
  showToast = () => {},
}) {
  const galleryCache = db ? createGalleryUrlCache({ db }) : null;
  const navLightbox = createIllustrationLightbox({
    db,
    onJumpToScene: async (item) => {
      if (!item?.paragraphId) return;
      await onJumpToAnchor({
        chapterId: item.chapterId || null,
        paragraphId: item.paragraphId,
      });
      if (presentation === 'modal') {
        close({ restoreFocus: false });
      }
    },
    announce,
    showToast,
  });

  let open = false;
  /** @type {'closed' | 'modal' | 'docked'} */
  let presentation = 'closed';
  /** @type {'chapters' | 'bookmarks' | 'illustrations'} */
  let activeTab = 'chapters';
  let activeBookId = '';
  let lastActiveChapterId = '';
  let mutating = false;
  let manualError = '';
  /** @type {Set<string>} */
  const expandedChapterIds = new Set();

  // Live Bookmarks & Illustrations tab state
  /** @type {Array<Record<string, any>>} */
  let bookBookmarks = [];
  let bookmarksLoadedBookId = '';
  let bookmarksLoading = false;
  let bookmarkLoadSeq = 0;

  /** @type {Array<Record<string, any>>} */
  let bookIllustrations = [];
  let illustrationStats = { total: 0, unlockedCount: 0, lockedCount: 0, percentUnlocked: 0 };
  let illustrationsLoadedBookId = '';
  let illustrationsLoading = false;
  let illustrationLoadSeq = 0;
  let illustrationHydrateSeq = 0;

  // Per-book "Unlock All (Spoilers)" alertdialog state (Guardrail #1 nested scroll-lock safe)
  /** @type {HTMLElement | null} */
  let unlockDialogBackdropEl = null;
  /** @type {HTMLElement | null} */
  let unlockDialogEl = null;
  /** @type {HTMLElement | null} */
  let unlockDialogTriggerEl = null;
  let unlockDialogTrapAttached = false;
  let unlockDialogLockAcquired = false;
  let unlockDialogPrevOverflow = '';
  let unlockAllBusy = false;

  /** @type {HTMLElement | null} */
  let triggerEl = null;
  /** @type {HTMLElement | null} */
  let backdropEl = null;
  /** @type {HTMLElement | null} */
  let sheetEl = null;
  /** @type {HTMLElement | null} */
  let panelBodyEl = null;

  // Guardrail #1: Modal scroll-lock & focus-trap bookkeeping
  let scrollLocked = false;
  let prevBodyOverflow = '';
  let focusTrapAttached = false;

  function resolveDesiredPresentation() {
    const tier = viewport?.getState?.()?.tier;
    if (tier === 'desktop') return 'docked';
    if (tier === 'phone' || tier === 'tablet') return 'modal';
    return typeof window !== 'undefined' && window.innerWidth >= 1200 ? 'docked' : 'modal';
  }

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

  function handleFocusTrapKeydown(event) {
    if (!open || presentation !== 'modal' || !sheetEl) return;
    if (unlockDialogBackdropEl || document.getElementById('reader-bookmark-dialog')) return;
    if (event.key !== 'Tab') return;

    const focusables = Array.from(sheetEl.querySelectorAll(FOCUSABLE_SELECTOR)).filter((node) => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.hasAttribute('disabled') || node.getAttribute('aria-hidden') === 'true') {
        return false;
      }
      return node.offsetParent !== null || node === document.activeElement;
    });

    if (focusables.length === 0) {
      event.preventDefault();
      sheetEl.focus();
      return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const current = document.activeElement;

    if (event.shiftKey) {
      if (current === first || !sheetEl.contains(current)) {
        event.preventDefault();
        last.focus();
      }
    } else if (current === last || !sheetEl.contains(current)) {
      event.preventDefault();
      first.focus();
    }
  }

  function attachFocusTrap() {
    if (focusTrapAttached || typeof document === 'undefined') return;
    document.addEventListener('keydown', handleFocusTrapKeydown, true);
    focusTrapAttached = true;
  }

  function detachFocusTrap() {
    if (!focusTrapAttached || typeof document === 'undefined') return;
    document.removeEventListener('keydown', handleFocusTrapKeydown, true);
    focusTrapAttached = false;
  }

  function revokeGalleryThumbnails() {
    illustrationHydrateSeq += 1;
    galleryCache?.revokeAll();
  }

  // =========================================================================
  // Guardrail #1: Nested "Unlock All (Spoilers)" alertdialog with safe scroll lock
  // =========================================================================
  function handleUnlockDialogFocusTrap(event) {
    if (!unlockDialogEl || event.key !== 'Tab') return;
    const focusables = Array.from(unlockDialogEl.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
      (node) => {
        if (!(node instanceof HTMLElement)) return false;
        if (node.hasAttribute('disabled') || node.getAttribute('aria-hidden') === 'true') {
          return false;
        }
        return node.offsetParent !== null || node === document.activeElement;
      }
    );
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
    const wasOpen = Boolean(unlockDialogBackdropEl);
    if (unlockDialogTrapAttached && typeof document !== 'undefined') {
      document.removeEventListener('keydown', handleUnlockDialogFocusTrap, true);
      unlockDialogTrapAttached = false;
    }
    if (unlockDialogBackdropEl && unlockDialogBackdropEl.parentNode) {
      unlockDialogBackdropEl.parentNode.removeChild(unlockDialogBackdropEl);
    }
    unlockDialogBackdropEl = null;
    unlockDialogEl = null;
    unlockAllBusy = false;

    // Guardrail #1: Only release body scroll lock if this dialog acquired it itself
    // (when modal Navigation Sheet is open underneath on Phone/Tablet, keep its lock intact).
    if (unlockDialogLockAcquired) {
      if (!scrollLocked && typeof document !== 'undefined' && document.body) {
        document.body.style.overflow = unlockDialogPrevOverflow;
      }
      unlockDialogPrevOverflow = '';
      unlockDialogLockAcquired = false;
    }

    const target = unlockDialogTriggerEl;
    unlockDialogTriggerEl = null;
    if (wasOpen && restoreFocus) {
      if (target && target.isConnected) {
        target.focus();
      } else if (sheetEl) {
        const fallback = sheetEl.querySelector('#tab-nav-illustrations');
        if (fallback instanceof HTMLElement) fallback.focus();
      }
    }
    return wasOpen;
  }

  function openUnlockAllDialog(bookId, lockedCount, triggerBtn = null) {
    if (!illustrationStore || !bookId || lockedCount <= 0) return;
    closeUnlockDialog({ restoreFocus: false });

    unlockDialogTriggerEl = triggerBtn instanceof HTMLElement ? triggerBtn : null;
    const prefs = getPrefs();

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-unlock-all-cancel',
      textContent: 'Cancel',
      onClick: () => {
        closeUnlockDialog({ restoreFocus: true });
        announce('Cancelled unlocking illustrations.');
      },
    });

    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn--danger',
      id: 'btn-unlock-all-confirm',
      textContent: `Unlock ${lockedCount} ${lockedCount === 1 ? 'Illustration' : 'Illustrations'}`,
      onClick: async () => {
        if (unlockAllBusy) return;
        unlockAllBusy = true;
        cancelBtn.disabled = true;
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Unlocking…';
        try {
          const summary = await illustrationStore.unlockAllForBook(bookId);
          closeUnlockDialog({ restoreFocus: false });
          await loadIllustrationsForBook(bookId, { force: true });
          const msg =
            summary.newlyUnlockedCount > 0
              ? `Unlocked ${summary.newlyUnlockedCount} remaining ${
                  summary.newlyUnlockedCount === 1 ? 'illustration' : 'illustrations'
                }.`
              : 'All illustrations are already unlocked.';
          announce(msg);
          showToast(msg);
          if (sheetEl) {
            const focusBack = sheetEl.querySelector('#tab-nav-illustrations');
            if (focusBack instanceof HTMLElement) focusBack.focus();
          }
        } catch (err) {
          unlockAllBusy = false;
          cancelBtn.disabled = false;
          confirmBtn.disabled = false;
          confirmBtn.textContent = `Unlock ${lockedCount} ${
            lockedCount === 1 ? 'Illustration' : 'Illustrations'
          }`;
          announce(err?.message || 'Could not unlock illustrations.');
        }
      },
    });

    unlockDialogEl = el(
      'div',
      {
        className: 'reader-confirm-dialog',
        id: 'nav-unlock-all-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': 'nav-unlock-all-title',
        'aria-describedby': 'nav-unlock-all-desc',
        tabindex: '-1',
        dataset: { readerTheme: prefs.effectiveTheme },
        onClick: (event) => event.stopPropagation(),
      },
      [
        el('div', { className: 'reader-confirm-head' }, [
          el('span', { className: 'reader-confirm-icon', 'aria-hidden': 'true' }, [
            createIcon('warning', 'icon'),
          ]),
          el('h3', {
            className: 'reader-confirm-title',
            id: 'nav-unlock-all-title',
            textContent: 'Unlock All Illustrations (Spoilers)?',
          }),
        ]),
        el('p', {
          className: 'reader-confirm-body',
          id: 'nav-unlock-all-desc',
          textContent: `This reveals ${lockedCount} locked ${
            lockedCount === 1 ? 'illustration' : 'illustrations'
          } from scenes you have not read yet. Artwork you already unlocked while reading keeps its original unlock time.`,
        }),
        el('div', { className: 'reader-confirm-actions' }, [cancelBtn, confirmBtn]),
      ]
    );

    unlockDialogBackdropEl = el(
      'div',
      {
        className: 'reader-popover-backdrop reader-confirm-backdrop',
        id: 'nav-unlock-all-backdrop',
        dataset: { readerTheme: prefs.effectiveTheme },
        onClick: () => {
          closeUnlockDialog({ restoreFocus: true });
          announce('Cancelled unlocking illustrations.');
        },
      },
      [unlockDialogEl]
    );

    // Guardrail #1: Only lock body scroll when modal Navigation Sheet is NOT already holding it
    if (!scrollLocked && typeof document !== 'undefined' && document.body) {
      unlockDialogPrevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      unlockDialogLockAcquired = true;
    }

    document.body.appendChild(unlockDialogBackdropEl);
    if (!unlockDialogTrapAttached && typeof document !== 'undefined') {
      document.addEventListener('keydown', handleUnlockDialogFocusTrap, true);
      unlockDialogTrapAttached = true;
    }

    // Safe default: focus Cancel first so accidental Enter/Space never reveals spoilers
    cancelBtn.focus();
  }

  /**
   * Guardrail #1: Unconditionally release modal scroll lock, focus trap, and backdrop.
   */
  function releaseModalState() {
    navLightbox.close({ restoreFocus: false });
    closeUnlockDialog({ restoreFocus: false });
    detachFocusTrap();
    unlockBodyScroll();
    if (backdropEl && backdropEl.parentNode) {
      backdropEl.parentNode.removeChild(backdropEl);
    }
    backdropEl = null;
  }

  function clearDesktopDockState() {
    const slot = getDesktopSlot?.();
    if (slot) {
      slot.replaceChildren();
    }
    const workspace = getWorkspaceEl?.();
    if (workspace) {
      delete workspace.dataset.navDocked;
    }
  }

  function handlePageHide() {
    navLightbox.close({ restoreFocus: false });
    revokeGalleryThumbnails();
    releaseModalState();
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', handlePageHide);
  }

  async function loadBookmarksForBook(bookId, { force = false } = {}) {
    if (!bookmarkStore || !bookId) {
      bookBookmarks = [];
      bookmarksLoadedBookId = bookId || '';
      bookmarksLoading = false;
      return;
    }
    if (!force && bookmarksLoadedBookId === bookId && !bookmarksLoading) return;
    const seq = ++bookmarkLoadSeq;
    bookmarksLoading = true;
    try {
      const list = await bookmarkStore.getBookBookmarks(bookId);
      if (seq !== bookmarkLoadSeq || bookId !== activeBookId) return;
      bookBookmarks = Array.isArray(list) ? list : [];
      bookmarksLoadedBookId = bookId;
    } catch {
      if (seq !== bookmarkLoadSeq) return;
      bookBookmarks = [];
    } finally {
      if (seq === bookmarkLoadSeq) {
        bookmarksLoading = false;
        if (open && activeTab === 'bookmarks') {
          const activeEl = document.activeElement;
          const preserveId =
            sheetEl && activeEl instanceof HTMLElement && sheetEl.contains(activeEl)
              ? activeEl.id
              : '';
          renderSheetContent({ preserveFocusId: preserveId });
        }
      }
    }
  }

  async function loadIllustrationsForBook(bookId, { force = false } = {}) {
    if (!illustrationStore || !bookId) {
      bookIllustrations = [];
      illustrationStats = { total: 0, unlockedCount: 0, lockedCount: 0, percentUnlocked: 0 };
      illustrationsLoadedBookId = bookId || '';
      illustrationsLoading = false;
      return;
    }
    if (!force && illustrationsLoadedBookId === bookId && !illustrationsLoading) return;
    const seq = ++illustrationLoadSeq;
    illustrationsLoading = true;
    try {
      const result = await illustrationStore.getBookIllustrations(bookId);
      if (seq !== illustrationLoadSeq || bookId !== activeBookId) return;
      bookIllustrations = Array.isArray(result?.items) ? result.items : [];
      illustrationStats = result?.stats || {
        total: bookIllustrations.length,
        unlockedCount: 0,
        lockedCount: bookIllustrations.length,
        percentUnlocked: 0,
      };
      illustrationsLoadedBookId = bookId;
    } catch {
      if (seq !== illustrationLoadSeq) return;
      bookIllustrations = [];
      illustrationStats = { total: 0, unlockedCount: 0, lockedCount: 0, percentUnlocked: 0 };
    } finally {
      if (seq === illustrationLoadSeq) {
        illustrationsLoading = false;
        if (open && activeTab === 'illustrations') {
          const activeEl = document.activeElement;
          const preserveId =
            sheetEl && activeEl instanceof HTMLElement && sheetEl.contains(activeEl)
              ? activeEl.id
              : '';
          renderSheetContent({ preserveFocusId: preserveId });
        }
      }
    }
  }

  function ensureBookState(snap) {
    const nextBookId = snap?.book?.id || '';
    const nextChId = snap?.activeChapter?.id || '';
    if (nextBookId && nextBookId !== activeBookId) {
      closeUnlockDialog({ restoreFocus: false });
      revokeGalleryThumbnails();
      activeBookId = nextBookId;
      lastActiveChapterId = nextChId;
      activeTab = 'chapters';
      manualError = '';
      bookBookmarks = [];
      bookmarksLoadedBookId = '';
      bookIllustrations = [];
      illustrationStats = { total: 0, unlockedCount: 0, lockedCount: 0, percentUnlocked: 0 };
      illustrationsLoadedBookId = '';
      expandedChapterIds.clear();
      if (nextChId) {
        expandedChapterIds.add(nextChId);
      }
    } else if (nextChId && nextChId !== lastActiveChapterId) {
      lastActiveChapterId = nextChId;
      expandedChapterIds.add(nextChId);
    }
  }

  function scrollActiveEpisodeIntoView() {
    if (!open || !sheetEl || !panelBodyEl || activeTab !== 'chapters') return;
    const snap = getReaderState();
    const epId = snap?.activeEpisode?.id;
    if (!epId) return;
    const target = sheetEl.querySelector(
      `[data-nav-episode-id="${escapeAttrValue(epId)}"]`
    );
    if (!(target instanceof HTMLElement)) return;
    const bodyRect = panelBodyEl.getBoundingClientRect();
    const itemRect = target.getBoundingClientRect();
    if (itemRect.top < bodyRect.top) {
      panelBodyEl.scrollTop += itemRect.top - bodyRect.top - 8;
    } else if (itemRect.bottom > bodyRect.bottom) {
      panelBodyEl.scrollTop += itemRect.bottom - bodyRect.bottom + 8;
    }
  }

  async function runManualAction(action, payload) {
    if (mutating || !episodeStore) return;
    mutating = true;
    manualError = '';
    renderSheetContent({ preserveFocusId: document.activeElement?.id || '' });

    try {
      await onManualEpisodeEdit(action, payload);
      const freshSnap = getReaderState();
      if (freshSnap?.activeChapter?.id) {
        expandedChapterIds.add(freshSnap.activeChapter.id);
      }
    } catch (err) {
      manualError =
        err?.userMessage || err?.message || 'Unable to update virtual episodes right now.';
      announce(manualError);
    } finally {
      mutating = false;
      if (open) {
        renderSheetContent({ preserveFocusId: '' });
        if (!manualError) {
          window.requestAnimationFrame(() => scrollActiveEpisodeIntoView());
        }
      }
    }
  }

  function buildManualControlsCard(snap) {
    const ep = snap.activeEpisode;
    const chapter = snap.activeChapter;
    const episodes = snap.episodes || [];
    const epNum = snap.activeEpisodeIndex + 1;
    const totalBeats = snap.episodeParagraphs?.length || ep?.paragraphCount || 0;
    const beatNum = Math.min(totalBeats, (snap.paragraphIndex || 0) + 1);

    const nextEp = episodes[snap.activeEpisodeIndex + 1] || null;
    const sameChapterNext = Boolean(nextEp && ep && nextEp.chapterId === ep.chapterId);

    const chapterEps = episodes.filter((item) => item.chapterId === chapter?.id);
    const chapterHasManual = chapterEps.some((item) => Boolean(item.isManual));

    // Guardrail #2: Split disabled at beat 0, on Cold Open, or single-beat episode
    const canSplit =
      !mutating &&
      Boolean(episodeStore) &&
      Boolean(ep) &&
      !snap.showColdOpen &&
      snap.paragraphIndex > 0 &&
      totalBeats >= 2 &&
      Boolean(snap.paragraphId) &&
      snap.paragraphId !== ep.startParagraphId;

    const canMerge =
      !mutating &&
      Boolean(episodeStore) &&
      Boolean(ep) &&
      sameChapterNext;

    const canReset =
      !mutating &&
      Boolean(episodeStore) &&
      Boolean(chapter?.id) &&
      chapterEps.length > 0;

    let splitHint = `Splits Episode ${epNum} before Beat ${beatNum} while keeping your exact spot.`;
    if (snap.showColdOpen) {
      splitHint = 'Begin reading and move past Beat 1 to split this episode at your current beat.';
    } else if (totalBeats < 2) {
      splitHint = 'This episode has only 1 beat and cannot be split further.';
    } else if (snap.paragraphIndex <= 0) {
      splitHint = 'Move past Beat 1 to split this episode at your current reading spot.';
    }

    const mergeHint = sameChapterNext
      ? `Combines Episode ${epNum} with Episode ${epNum + 1} inside this chapter.`
      : 'Final episode in this chapter — cross-chapter merges are disabled to preserve EPUB chapter boundaries.';

    const positionLabel = snap.showColdOpen
      ? `Episode ${epNum} · Cold Open (Beat 1 of ${totalBeats})`
      : snap.showEpisodeEnd
        ? `Episode ${epNum} · Episode Complete (Beat ${beatNum} of ${totalBeats})`
        : `Episode ${epNum} · Beat ${beatNum} of ${totalBeats}`;

    return el(
      'section',
      {
        className: 'nav-manual-card',
        id: 'nav-manual-controls',
        'aria-label': 'Episode boundary controls',
        'aria-busy': mutating ? 'true' : 'false',
      },
      [
        el('div', { className: 'nav-manual-header' }, [
          el('div', { className: 'nav-manual-title-row' }, [
            el('h3', { className: 'nav-manual-title', textContent: 'Adjust Virtual Episodes' }),
            chapterHasManual
              ? el('span', {
                  className: 'nav-badge nav-badge--manual',
                  id: 'nav-chapter-manual-badge',
                  textContent: 'Manual edits',
                })
              : null,
          ]),
          el('p', {
            className: 'nav-manual-spot',
            id: 'nav-manual-spot',
            textContent: positionLabel,
          }),
        ]),

        manualError
          ? el(
              'div',
              {
                className: 'nav-manual-error',
                id: 'nav-manual-error',
                role: 'alert',
              },
              [createIcon('warning', 'icon icon--sm'), el('span', { textContent: manualError })]
            )
          : null,

        el('div', { className: 'nav-manual-actions' }, [
          el('div', { className: 'nav-manual-action-row' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--secondary nav-manual-btn',
                id: 'btn-nav-split-episode',
                disabled: !canSplit,
                'aria-describedby': 'nav-split-hint',
                onClick: () =>
                  runManualAction('split', {
                    bookId: snap.book.id,
                    episodeId: ep.id,
                    splitBeforeParagraphId: snap.paragraphId,
                  }),
              },
              [createIcon('scissors', 'icon icon--sm'), 'Split at Current Beat']
            ),
            el('p', {
              className: 'nav-manual-hint',
              id: 'nav-split-hint',
              textContent: splitHint,
            }),
          ]),

          el('div', { className: 'nav-manual-action-row' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--secondary nav-manual-btn',
                id: 'btn-nav-merge-episode',
                disabled: !canMerge,
                'aria-describedby': 'nav-merge-hint',
                onClick: () =>
                  runManualAction('merge', {
                    bookId: snap.book.id,
                    firstEpisodeId: ep.id,
                    secondEpisodeId: nextEp.id,
                  }),
              },
              [createIcon('merge', 'icon icon--sm'), 'Merge with Next Episode']
            ),
            el('p', {
              className: 'nav-manual-hint',
              id: 'nav-merge-hint',
              textContent: mergeHint,
            }),
          ]),

          el('div', { className: 'nav-manual-action-row' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--ghost nav-manual-btn',
                id: 'btn-nav-reset-chapter',
                disabled: !canReset,
                'aria-describedby': 'nav-reset-hint',
                onClick: () =>
                  runManualAction('reset', {
                    bookId: snap.book.id,
                    chapterId: chapter.id,
                  }),
              },
              [createIcon('rotateCcw', 'icon icon--sm'), 'Reset Chapter Episodes']
            ),
            el('p', {
              className: 'nav-manual-hint',
              id: 'nav-reset-hint',
              textContent:
                'Restores automatic episode breaks for this chapter only while preserving sibling chapters and your exact reading spot.',
            }),
          ]),
        ]),
      ]
    );
  }

  function buildChaptersTabPanel(snap, prefs) {
    const chapters = Array.isArray(snap.chapters) ? snap.chapters : [];
    const episodes = Array.isArray(snap.episodes) ? snap.episodes : [];
    const completedSet = new Set(Array.isArray(snap.completedEpisodeIds) ? snap.completedEpisodeIds : []);

    /** @type {Map<string, Array<{ ep: Record<string, any>, globalIdx: number }>>} */
    const epsByChapter = new Map();
    episodes.forEach((ep, idx) => {
      let bucket = epsByChapter.get(ep.chapterId);
      if (!bucket) {
        bucket = [];
        epsByChapter.set(ep.chapterId, bucket);
      }
      bucket.push({ ep, globalIdx: idx });
    });

    const accordionItems = chapters
      .map((chapter, chIdx) => {
        const list = epsByChapter.get(chapter.id) || [];
        if (list.length === 0) return null;

        const isActiveChapter = snap.activeChapter?.id === chapter.id;
        const isExpanded = expandedChapterIds.has(chapter.id);
        const chapterWords = list.reduce((sum, item) => sum + (item.ep.wordCount || 0), 0);
        const chapterSec = estimateDurationSeconds(chapterWords, prefs.wpm);
        const chapterDur = formatDurationLabel(chapterSec);
        const chapterCompletedCount = list.filter((item) => completedSet.has(item.ep.id)).length;
        const chapterHasManual = list.some((item) => Boolean(item.ep.isManual));
        const bodyId = `nav-ch-panel-${sanitizeDomIdFragment(chapter.id)}`;

        const epNodes = list.map(({ ep, globalIdx }) => {
          const isActiveEp = snap.activeEpisode?.id === ep.id;
          const isCompleted = completedSet.has(ep.id);
          const durSec = estimateDurationSeconds(ep.wordCount || 0, prefs.wpm);
          const durLabel = formatDurationLabel(durSec);
          const illCount = Number.isInteger(ep.illustrationCount) ? ep.illustrationCount : 0;

          const metaChips = [
            el('span', { className: 'nav-ep-meta-chip', textContent: `~${durLabel}` }),
            el('span', {
              className: 'nav-ep-meta-chip',
              textContent: `${ep.wordCount || 0}w`,
            }),
          ];

          if (illCount > 0) {
            metaChips.push(
              el(
                'span',
                {
                  className: 'nav-ep-meta-chip nav-ep-meta-chip--art',
                  'aria-label': `${illCount} ${illCount === 1 ? 'illustration' : 'illustrations'}`,
                },
                [createIcon('image', 'icon icon--xs'), String(illCount)]
              )
            );
          }

          if (ep.isManual) {
            metaChips.push(
              el('span', {
                className: 'nav-ep-meta-chip nav-ep-meta-chip--manual',
                textContent: 'Manual',
              })
            );
          }

          return el(
            'button',
            {
              type: 'button',
              className: `nav-episode-btn${isActiveEp ? ' nav-episode-btn--active' : ''}${
                isCompleted ? ' nav-episode-btn--completed' : ''
              }`,
              id: `btn-nav-ep-${globalIdx}`,
              dataset: {
                navEpisodeId: ep.id,
                completed: String(isCompleted),
                active: String(isActiveEp),
              },
              'aria-current': isActiveEp ? 'location' : undefined,
              disabled: mutating,
              onClick: async () => {
                await onSelectEpisode(ep.id);
                if (presentation === 'modal') {
                  close({ restoreFocus: false });
                }
              },
            },
            [
              el('span', { className: 'nav-ep-status-col', 'aria-hidden': 'true' }, [
                isCompleted
                  ? createIcon('checkCircle', 'icon icon--sm nav-ep-check-icon')
                  : el('span', {
                      className: 'nav-ep-num-badge',
                      textContent: String(globalIdx + 1),
                    }),
              ]),
              el('span', { className: 'nav-ep-body' }, [
                el('span', { className: 'nav-ep-title-row' }, [
                  el('span', {
                    className: 'nav-ep-title',
                    textContent: `Episode ${globalIdx + 1}`,
                  }),
                  isActiveEp
                    ? el('span', { className: 'nav-badge nav-badge--current', textContent: 'Reading' })
                    : isCompleted
                      ? el('span', { className: 'sr-only', textContent: 'Completed' })
                      : null,
                ]),
                el('span', {
                  className: 'nav-ep-snippet',
                  textContent: getEpisodeSubtitle(ep),
                }),
                el('span', { className: 'nav-ep-meta-row' }, metaChips),
              ]),
            ]
          );
        });

        return el(
          'section',
          {
            className: `nav-chapter-item${isActiveChapter ? ' nav-chapter-item--active' : ''}`,
            dataset: { navChapterId: chapter.id },
          },
          [
            el(
              'button',
              {
                type: 'button',
                className: 'nav-chapter-trigger',
                id: `btn-nav-ch-${chIdx}`,
                'aria-expanded': String(isExpanded),
                'aria-controls': bodyId,
                onClick: () => {
                  if (expandedChapterIds.has(chapter.id)) {
                    expandedChapterIds.delete(chapter.id);
                  } else {
                    expandedChapterIds.add(chapter.id);
                  }
                  renderSheetContent({ preserveFocusId: `btn-nav-ch-${chIdx}` });
                },
              },
              [
                el(
                  'span',
                  {
                    className: `nav-chapter-chevron${isExpanded ? ' nav-chapter-chevron--open' : ''}`,
                    'aria-hidden': 'true',
                  },
                  [createIcon('chevronDown', 'icon icon--sm')]
                ),
                el('span', { className: 'nav-chapter-copy' }, [
                  el('span', {
                    className: 'nav-chapter-title',
                    textContent: chapter.title || `Chapter ${chIdx + 1}`,
                  }),
                  el('span', {
                    className: 'nav-chapter-meta',
                    textContent: `${list.length} ${list.length === 1 ? 'episode' : 'episodes'} · ~${chapterDur}${
                      chapterCompletedCount > 0 ? ` · ${chapterCompletedCount}/${list.length} done` : ''
                    }`,
                  }),
                ]),
                chapterHasManual
                  ? el('span', { className: 'nav-badge nav-badge--manual', textContent: 'Edited' })
                  : null,
              ]
            ),
            el(
              'div',
              {
                className: 'nav-chapter-episodes',
                id: bodyId,
                hidden: !isExpanded,
              },
              epNodes
            ),
          ]
        );
      })
      .filter(Boolean);

    return el(
      'div',
      {
        className: 'nav-tab-panel',
        id: 'panel-nav-chapters',
        role: 'tabpanel',
        'aria-labelledby': 'tab-nav-chapters',
        tabindex: '0',
      },
      [
        el('div', { className: 'nav-accordion-section' }, [
          el('div', { className: 'nav-section-head' }, [
            el('h3', { className: 'nav-section-label', textContent: 'Table of Contents' }),
            el('span', {
              className: 'nav-section-count',
              id: 'nav-toc-summary',
              textContent: `${chapters.length} ch · ${episodes.length} eps`,
            }),
          ]),
          el(
            'div',
            { className: 'nav-chapter-accordion', id: 'nav-chapter-accordion' },
            accordionItems
          ),
        ]),
        buildManualControlsCard(snap),
      ]
    );
  }

  function hydrateIllustrationThumb(thumbSlot, item, myHydrateSeq) {
    if (!galleryCache || !item?.unlocked) return;

    const renderThumb = (entry) => {
      const img = document.createElement('img');
      img.className = 'nav-ill-thumb-img';
      img.src = entry.url;
      img.alt = item.alt || item.caption || `Illustration ${item.ordinal + 1}`;
      img.decoding = 'async';
      img.dataset.illustrationId = item.id;
      img.addEventListener(
        'error',
        () => {
          if (thumbSlot.isConnected) {
            thumbSlot.replaceChildren(
              el('div', { className: 'nav-ill-thumb-fallback' }, [
                createIcon('image', 'icon'),
                el('span', { textContent: 'Preview unavailable' }),
              ])
            );
          }
        },
        { once: true }
      );
      thumbSlot.replaceChildren(img);
    };

    const peeked = galleryCache.peek(item.id);
    if (peeked && peeked.status === 'ready' && peeked.url) {
      renderThumb(peeked);
      return;
    }

    galleryCache
      .getImageUrl(item.id)
      .then((entry) => {
        if (!open || myHydrateSeq !== illustrationHydrateSeq || !thumbSlot.isConnected) return;
        if (entry && entry.status === 'ready' && entry.url) {
          renderThumb(entry);
        } else {
          thumbSlot.replaceChildren(
            el('div', { className: 'nav-ill-thumb-fallback' }, [
              createIcon('image', 'icon'),
              el('span', { textContent: 'Preview unavailable' }),
            ])
          );
        }
      })
      .catch(() => {
        if (!open || myHydrateSeq !== illustrationHydrateSeq || !thumbSlot.isConnected) return;
        thumbSlot.replaceChildren(
          el('div', { className: 'nav-ill-thumb-fallback' }, [
            createIcon('image', 'icon'),
            el('span', { textContent: 'Preview unavailable' }),
          ])
        );
      });
  }

  function buildBookmarksTabPanel(snap) {
    const bookId = snap.book?.id || '';
    if (bookId && bookmarksLoadedBookId !== bookId && !bookmarksLoading) {
      loadBookmarksForBook(bookId);
    }

    const episodes = Array.isArray(snap.episodes) ? snap.episodes : [];
    const chaptersById = new Map((snap.chapters || []).map((ch) => [ch.id, ch]));

    const addBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--secondary nav-bm-add-btn',
        id: 'btn-nav-bookmark-current',
        onClick: () => {
          onOpenBookmarkDialog({ bookmark: null, triggerEl: addBtn });
        },
      },
      [createIcon('bookmarks', 'icon icon--xs'), 'Bookmark Current Beat']
    );

    const headRow = el('div', { className: 'nav-section-head nav-section-head--stack' }, [
      el('div', { className: 'nav-section-head-line' }, [
        el('h3', { className: 'nav-section-label', textContent: 'Saved Bookmarks & Notes' }),
        el('span', {
          className: 'nav-section-count',
          id: 'nav-bookmarks-summary',
          textContent: `${bookBookmarks.length} ${bookBookmarks.length === 1 ? 'entry' : 'entries'}`,
        }),
      ]),
      addBtn,
    ]);

    let bodyNode;
    if (bookmarksLoading && bookmarksLoadedBookId !== bookId) {
      bodyNode = el('p', {
        className: 'nav-loading-note',
        role: 'status',
        textContent: 'Loading bookmarks…',
      });
    } else if (bookBookmarks.length === 0) {
      bodyNode = el('div', { className: 'nav-empty-card', id: 'nav-bookmarks-empty' }, [
        el('div', { className: 'nav-placeholder-icon', 'aria-hidden': 'true' }, [
          createIcon('bookmarks', 'icon icon--lg'),
        ]),
        el('h4', { className: 'nav-placeholder-title', textContent: 'No bookmarks in this volume yet' }),
        el('p', {
          className: 'nav-placeholder-body',
          textContent:
            'Save a bookmark, pin a favorite quote, or jot down a scene note on any beat. Entries stay anchored across episode splits, merges, and resets.',
        }),
      ]);
    } else {
      const cards = bookBookmarks.map((item, idx) => {
        const liveEp = resolveBookmarkLiveEpisode(item, episodes);
        const epLabel = liveEp ? `Episode ${liveEp.globalIdx + 1}` : 'Episode';
        const chTitle =
          item.chapterTitle ||
          chaptersById.get(item.chapterId)?.title ||
          'Chapter';
        const isCurrentBeat = snap.paragraphId === item.paragraphId;
        const domFrag = sanitizeDomIdFragment(item.id);
        const kindIcon =
          item.kind === 'quote' ? 'quote' : item.kind === 'note' ? 'note' : 'bookmarkFilled';

        const editBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn--ghost nav-bm-action-btn',
            id: `btn-nav-bm-edit-${domFrag}`,
            dataset: { action: 'edit', bookmarkId: item.id },
            'aria-label': `Edit ${bookmarkKindLabel(item.kind).toLowerCase()} in ${epLabel}`,
            onClick: () => {
              onOpenBookmarkDialog({ bookmark: item, triggerEl: editBtn });
            },
          },
          [createIcon('edit', 'icon icon--xs'), 'Edit']
        );

        const delBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn--ghost nav-bm-action-btn nav-bm-action-btn--danger',
            id: `btn-nav-bm-del-${domFrag}`,
            dataset: { action: 'delete', bookmarkId: item.id },
            'aria-label': `Delete ${bookmarkKindLabel(item.kind).toLowerCase()} in ${epLabel}`,
            onClick: async () => {
              if (!bookmarkStore) return;
              const nextItem = bookBookmarks[idx + 1] || bookBookmarks[idx - 1] || null;
              const nextFocusId = nextItem
                ? `btn-nav-bm-jump-${sanitizeDomIdFragment(nextItem.id)}`
                : 'tab-nav-bookmarks';
              try {
                await bookmarkStore.deleteBookmark(item.id);
                await loadBookmarksForBook(bookId, { force: true });
                announce('Bookmark deleted.');
                showToast('Bookmark deleted');
                if (sheetEl) {
                  const target = sheetEl.querySelector(`#${escapeAttrValue(nextFocusId)}`);
                  if (target instanceof HTMLElement) target.focus({ preventScroll: true });
                }
              } catch (err) {
                announce(err?.message || 'Could not delete bookmark.');
              }
            },
          },
          [createIcon('trash', 'icon icon--xs'), 'Delete']
        );

        return el(
          'article',
          {
            className: `nav-bm-card${isCurrentBeat ? ' nav-bm-card--current' : ''}`,
            dataset: {
              navBookmarkId: item.id,
              bookmarkKind: item.kind,
              paragraphId: item.paragraphId,
            },
          },
          [
            el('div', { className: 'nav-bm-meta-row' }, [
              el('span', { className: `nav-bm-kind nav-bm-kind--${item.kind}` }, [
                createIcon(kindIcon, 'icon icon--xs'),
                bookmarkKindLabel(item.kind),
              ]),
              el('span', {
                className: 'nav-ep-meta-chip nav-bm-ep-chip',
                textContent: epLabel,
              }),
              isCurrentBeat
                ? el('span', { className: 'nav-badge nav-badge--current', textContent: 'Here' })
                : null,
            ]),
            el('p', {
              className: 'nav-bm-chapter',
              textContent: truncateText(chTitle, 64),
            }),
            item.quoteText
              ? el('blockquote', {
                  className: 'nav-bm-quote',
                  textContent: `“${truncateText(item.quoteText, 130)}”`,
                })
              : null,
            item.noteText
              ? el('p', {
                  className: 'nav-bm-note',
                  textContent: truncateText(item.noteText, 160),
                })
              : null,
            el('div', { className: 'nav-bm-actions' }, [
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--secondary nav-bm-jump-btn',
                  id: `btn-nav-bm-jump-${domFrag}`,
                  dataset: { action: 'jump', bookmarkId: item.id },
                  onClick: async () => {
                    await onJumpToAnchor({
                      chapterId: item.chapterId,
                      paragraphId: item.paragraphId,
                    });
                    if (presentation === 'modal') {
                      close({ restoreFocus: false });
                    }
                  },
                },
                [createIcon('locate', 'icon icon--xs'), 'Jump']
              ),
              editBtn,
              delBtn,
            ]),
          ]
        );
      });

      bodyNode = el('div', { className: 'nav-bm-list', id: 'nav-bookmarks-list' }, cards);
    }

    return el(
      'div',
      {
        className: 'nav-tab-panel',
        id: 'panel-nav-bookmarks',
        role: 'tabpanel',
        'aria-labelledby': 'tab-nav-bookmarks',
        tabindex: '0',
      },
      [headRow, bodyNode]
    );
  }

  function buildIllustrationsTabPanel(snap) {
    const bookId = snap.book?.id || '';
    if (bookId && illustrationsLoadedBookId !== bookId && !illustrationsLoading) {
      loadIllustrationsForBook(bookId);
    }

    const total = illustrationStats.total;
    const unlockedCount = illustrationStats.unlockedCount;
    const lockedCount = illustrationStats.lockedCount;
    const myHydrateSeq = ++illustrationHydrateSeq;

    const unlockAllBtn =
      lockedCount > 0 && illustrationStore
        ? el(
            'button',
            {
              type: 'button',
              className: 'btn btn--ghost nav-unlock-all-btn',
              id: 'btn-nav-unlock-all',
              onClick: () => {
                openUnlockAllDialog(bookId, lockedCount, unlockAllBtn);
              },
            },
            [createIcon('unlock', 'icon icon--xs'), 'Unlock All (Spoilers)']
          )
        : null;

    const headRow = el('div', { className: 'nav-section-head nav-section-head--stack' }, [
      el('div', { className: 'nav-section-head-line' }, [
        el('h3', { className: 'nav-section-label', textContent: 'Volume Illustrations' }),
        el('span', {
          className: 'nav-section-count',
          id: 'nav-illustrations-summary',
          textContent:
            total > 0 ? `${unlockedCount} of ${total} unlocked` : '0 illustrations',
        }),
      ]),
      unlockAllBtn,
    ]);

    let bodyNode;
    if (illustrationsLoading && illustrationsLoadedBookId !== bookId) {
      bodyNode = el('p', {
        className: 'nav-loading-note',
        role: 'status',
        textContent: 'Loading illustrations…',
      });
    } else if (bookIllustrations.length === 0) {
      bodyNode = el('div', { className: 'nav-empty-card', id: 'nav-illustrations-empty' }, [
        el('div', { className: 'nav-placeholder-icon', 'aria-hidden': 'true' }, [
          createIcon('gallery', 'icon icon--lg'),
        ]),
        el('h4', { className: 'nav-placeholder-title', textContent: 'No illustrations in this volume' }),
        el('p', {
          className: 'nav-placeholder-body',
          textContent: 'This EPUB does not contain extracted story illustrations.',
        }),
      ]);
    } else {
      const tiles = bookIllustrations.map((item, idx) => {
        const num = (Number.isInteger(item.ordinal) ? item.ordinal : idx) + 1;
        const domFrag = sanitizeDomIdFragment(item.id);

        if (!item.unlocked) {
          // Strict spoiler shield: ZERO <img>, ZERO alt/caption/href, ZERO Object URLs
          return el(
            'article',
            {
              className: 'nav-ill-card nav-ill-card--locked',
              id: `nav-ill-card-${domFrag}`,
              dataset: { navIllId: item.id, unlocked: 'false' },
            },
            [
              el('div', { className: 'nav-ill-shield', 'aria-hidden': 'true' }, [
                createIcon('lock', 'icon'),
                el('span', { className: 'nav-ill-shield-tag', textContent: 'Spoiler Locked' }),
              ]),
              el('div', { className: 'nav-ill-info' }, [
                el('p', { className: 'nav-ill-title', textContent: `Illustration #${num}` }),
                el('p', {
                  className: 'nav-ill-meta',
                  textContent: 'Reach this scene while reading to unlock.',
                }),
              ]),
            ]
          );
        }

        const thumbSlot = el('div', { className: 'nav-ill-thumb' }, [
          el('div', { className: 'nav-ill-thumb-fallback', role: 'status' }, [
            createIcon('image', 'icon'),
            el('span', { textContent: 'Loading…' }),
          ]),
        ]);
        hydrateIllustrationThumb(thumbSlot, item, myHydrateSeq);

        const chapterTitleById = new Map(
          (Array.isArray(snap.chapters) ? snap.chapters : []).map((ch) => [
            ch.id,
            ch.title || '',
          ])
        );
        const openLightboxBtn = el(
          'button',
          {
            type: 'button',
            className: 'nav-ill-thumb-btn',
            id: `btn-nav-ill-open-${domFrag}`,
            dataset: { action: 'open-lightbox', illustrationId: item.id },
            'aria-label': `Inspect Illustration #${num} in full viewer`,
            onClick: () => {
              const latestSnap = getReaderState() || snap;
              const bookTitle = latestSnap?.book?.title || '';
              const enriched = bookIllustrations
                .filter((it) => it && it.unlocked === true)
                .map((it) => ({
                  ...it,
                  bookTitle: it.bookTitle || bookTitle,
                }));
              navLightbox.open({
                items: enriched,
                initialId: item.id,
                triggerEl: openLightboxBtn,
                readerTheme: getPrefs()?.effectiveTheme || '',
                getChapterTitle: (it) => chapterTitleById.get(it.chapterId) || '',
              });
            },
          },
          [thumbSlot]
        );

        const captionText = truncateText(
          item.caption || item.alt || `Illustration #${num}`,
          68
        );
        const sourceLabel =
          item.unlockSource === UNLOCK_SOURCES.MANUAL_SPOILER
            ? 'Spoiler override'
            : 'Unlocked';

        return el(
          'article',
          {
            className: 'nav-ill-card nav-ill-card--unlocked',
            id: `nav-ill-card-${domFrag}`,
            dataset: {
              navIllId: item.id,
              unlocked: 'true',
              unlockSource: item.unlockSource || UNLOCK_SOURCES.READING,
            },
          },
          [
            openLightboxBtn,
            el('div', { className: 'nav-ill-info' }, [
              el('div', { className: 'nav-ill-title-row' }, [
                el('p', { className: 'nav-ill-title', textContent: `Illustration #${num}` }),
                el('span', { className: 'nav-ep-meta-chip', textContent: sourceLabel }),
              ]),
              el('p', { className: 'nav-ill-meta', textContent: captionText }),
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--secondary nav-ill-jump-btn',
                  id: `btn-nav-ill-jump-${domFrag}`,
                  dataset: { action: 'jump-illustration', illustrationId: item.id },
                  onClick: async () => {
                    await onJumpToAnchor({
                      chapterId: item.chapterId,
                      paragraphId: item.paragraphId,
                    });
                    if (presentation === 'modal') {
                      close({ restoreFocus: false });
                    }
                  },
                },
                [createIcon('locate', 'icon icon--xs'), 'Jump to Scene']
              ),
            ]),
          ]
        );
      });

      bodyNode = el('div', { className: 'nav-ill-grid', id: 'nav-illustrations-grid' }, tiles);
    }

    return el(
      'div',
      {
        className: 'nav-tab-panel',
        id: 'panel-nav-illustrations',
        role: 'tabpanel',
        'aria-labelledby': 'tab-nav-illustrations',
        tabindex: '0',
      },
      [headRow, bodyNode]
    );
  }

  function selectTab(nextTabId, { preserveFocusId = '' } = {}) {
    if (activeTab === nextTabId) return;
    const prevTab = activeTab;
    activeTab = nextTabId;
    if (prevTab === 'illustrations' && nextTabId !== 'illustrations') {
      navLightbox.close({ restoreFocus: false });
      closeUnlockDialog({ restoreFocus: false });
      // Render new tab first so any <img> elements detach before revoking Blob URLs
      renderSheetContent({ preserveFocusId });
      revokeGalleryThumbnails();
      return;
    }
    renderSheetContent({ preserveFocusId });
  }

  function handleTabKeydown(event) {
    const currentIdx = TABS.findIndex((t) => t.id === activeTab);
    let nextIdx = -1;
    if (event.key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % TABS.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + TABS.length) % TABS.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = TABS.length - 1;
    }
    if (nextIdx === -1) return;

    event.preventDefault();
    const nextTab = TABS[nextIdx];
    selectTab(nextTab.id, { preserveFocusId: `tab-nav-${nextTab.id}` });
    announce(`${nextTab.label} tab selected.`);
  }

  function renderSheetContent({ preserveFocusId = '' } = {}) {
    if (!sheetEl) return;
    const snap = getReaderState();
    const prefs = getPrefs();
    if (!snap || snap.status !== 'ready' || !snap.book || !snap.activeEpisode) {
      close({ restoreFocus: false });
      return;
    }

    ensureBookState(snap);

    const prevScrollTop = panelBodyEl ? panelBodyEl.scrollTop : 0;
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;

    const header = el('div', { className: 'nav-sheet-header' }, [
      presentation === 'modal'
        ? el('div', { className: 'nav-sheet-handle', 'aria-hidden': 'true' })
        : null,
      el('div', { className: 'nav-sheet-top-row' }, [
        el('div', { className: 'nav-sheet-title-wrap' }, [
          el('h2', {
            className: 'nav-sheet-title',
            id: 'reader-nav-title',
            textContent: snap.book.title || 'Book Navigation',
          }),
          el('p', {
            className: 'nav-sheet-subtitle',
            id: 'reader-nav-subtitle',
            textContent: `Episode ${epNum} of ${epTotal} · ${snap.percent}%`,
          }),
        ]),
        el(
          'button',
          {
            type: 'button',
            className: 'icon-btn nav-sheet-close-btn',
            id: 'btn-close-nav-sheet',
            'aria-label': 'Close navigation sheet',
            onClick: () => {
              close({ restoreFocus: true });
              announce('Closed navigation sheet.');
            },
          },
          [createIcon('close', 'icon icon--sm')]
        ),
      ]),
      el('div', { className: 'nav-sheet-toolbar' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--secondary nav-jump-btn',
            id: 'btn-nav-jump-current',
            'aria-label': 'Jump to current reading spot',
            onClick: () => {
              const wasIll = activeTab === 'illustrations';
              activeTab = 'chapters';
              if (snap.activeChapter?.id) {
                expandedChapterIds.add(snap.activeChapter.id);
              }
              onJumpToCurrentSpot();
              if (presentation === 'modal') {
                close({ restoreFocus: true });
              } else {
                renderSheetContent({ preserveFocusId: 'btn-nav-jump-current' });
                if (wasIll) revokeGalleryThumbnails();
                window.requestAnimationFrame(() => scrollActiveEpisodeIntoView());
              }
            },
          },
          [createIcon('locate', 'icon icon--sm'), 'Jump to Current Spot']
        ),
      ]),
      el(
        'div',
        {
          className: 'nav-tablist',
          id: 'reader-nav-tablist',
          role: 'tablist',
          'aria-label': 'Book navigation sections',
          onKeydown: handleTabKeydown,
        },
        TABS.map((tab) => {
          const isSelected = activeTab === tab.id;
          return el(
            'button',
            {
              type: 'button',
              className: 'nav-tab-btn',
              id: `tab-nav-${tab.id}`,
              role: 'tab',
              'aria-selected': String(isSelected),
              'aria-controls': `panel-nav-${tab.id}`,
              tabindex: isSelected ? '0' : '-1',
              onClick: () => {
                if (activeTab === tab.id) return;
                selectTab(tab.id, { preserveFocusId: `tab-nav-${tab.id}` });
                announce(`${tab.label} tab selected.`);
              },
            },
            [
              createIcon(tab.icon, 'icon icon--xs'),
              el('span', { className: 'nav-tab-label', textContent: tab.label }),
            ]
          );
        })
      ),
    ]);

    let activePanelNode;
    if (activeTab === 'bookmarks') {
      activePanelNode = buildBookmarksTabPanel(snap);
    } else if (activeTab === 'illustrations') {
      activePanelNode = buildIllustrationsTabPanel(snap);
    } else {
      activePanelNode = buildChaptersTabPanel(snap, prefs);
    }

    panelBodyEl = el('div', { className: 'nav-sheet-body', id: 'reader-nav-body' }, [
      activePanelNode,
    ]);

    sheetEl.replaceChildren(header, panelBodyEl);

    if (prevScrollTop > 0) {
      panelBodyEl.scrollTop = prevScrollTop;
    }

    if (preserveFocusId) {
      const nextFocus = sheetEl.querySelector(`#${escapeAttrValue(preserveFocusId)}`);
      if (nextFocus instanceof HTMLElement && !nextFocus.hasAttribute('disabled')) {
        nextFocus.focus({ preventScroll: true });
      }
    }
  }

  function mountIntoPresentation(targetPresentation, { moveFocus = false } = {}) {
    const prefs = getPrefs();

    // Guardrail #1: always clean up previous presentation state unconditionally
    releaseModalState();
    clearDesktopDockState();

    presentation = targetPresentation;

    sheetEl = el('aside', {
      className: `reader-nav-sheet reader-nav-sheet--${presentation}`,
      id: 'reader-nav-sheet',
      tabindex: '-1',
      dataset: {
        presentation,
        readerTheme: prefs.effectiveTheme,
      },
      onClick: (event) => event.stopPropagation(),
    });

    if (presentation === 'modal') {
      sheetEl.setAttribute('role', 'dialog');
      sheetEl.setAttribute('aria-modal', 'true');
      sheetEl.setAttribute('aria-labelledby', 'reader-nav-title');

      backdropEl = el(
        'div',
        {
          className: 'reader-nav-backdrop',
          id: 'reader-nav-backdrop',
          dataset: { readerTheme: prefs.effectiveTheme },
          onClick: () => {
            close({ restoreFocus: true });
            announce('Closed navigation sheet.');
          },
        },
        [sheetEl]
      );

      document.body.appendChild(backdropEl);
      lockBodyScroll();
      attachFocusTrap();
    } else {
      sheetEl.setAttribute('role', 'complementary');
      sheetEl.setAttribute('aria-label', 'Book navigation');

      const slot = getDesktopSlot?.();
      const workspace = getWorkspaceEl?.();
      if (slot && workspace) {
        workspace.dataset.navDocked = 'true';
        slot.replaceChildren(sheetEl);
      } else {
        // Safe fallback if desktop slot unavailable
        presentation = 'modal';
        mountIntoPresentation('modal', { moveFocus });
        return;
      }
    }

    renderSheetContent();

    if (moveFocus) {
      const closeBtn = sheetEl.querySelector('#btn-close-nav-sheet');
      if (closeBtn instanceof HTMLElement) {
        closeBtn.focus({ preventScroll: true });
      }
    }

    window.requestAnimationFrame(() => scrollActiveEpisodeIntoView());
  }

  function openSheet(nextTriggerEl = null) {
    const snap = getReaderState();
    if (!snap || snap.status !== 'ready' || !snap.book || !snap.activeEpisode) {
      return false;
    }

    if (nextTriggerEl instanceof HTMLElement) {
      triggerEl = nextTriggerEl;
    }

    if (open) {
      close({ restoreFocus: true });
      return false;
    }

    ensureBookState(snap);
    if (snap.activeChapter?.id) {
      expandedChapterIds.add(snap.activeChapter.id);
    }
    manualError = '';
    open = true;

    const targetPresentation = resolveDesiredPresentation();
    mountIntoPresentation(targetPresentation, { moveFocus: true });
    onOpenChange({ open: true, presentation });
    announce(
      presentation === 'docked'
        ? 'Opened persistent book navigation side panel.'
        : 'Opened book navigation sheet.'
    );
    return true;
  }

  function close({ restoreFocus = true } = {}) {
    const wasOpen = open;
    // Guardrail #1: release scroll lock & listeners unconditionally even if already closing
    releaseModalState();
    clearDesktopDockState();
    sheetEl = null;
    panelBodyEl = null;
    open = false;
    presentation = 'closed';
    manualError = '';
    // Detach DOM first (above), then revoke all gallery thumbnail Object URLs
    revokeGalleryThumbnails();

    if (wasOpen) {
      onOpenChange({ open: false, presentation: 'closed' });
    }

    const focusTarget = triggerEl;
    if (wasOpen && restoreFocus && focusTarget && focusTarget.isConnected) {
      focusTarget.focus();
    }
    return wasOpen;
  }

  function closeIfModal({ restoreFocus = false } = {}) {
    if (open && presentation === 'modal') {
      return close({ restoreFocus });
    }
    return false;
  }

  function closeIfDocked({ restoreFocus = false } = {}) {
    if (open && presentation === 'docked') {
      return close({ restoreFocus });
    }
    return false;
  }

  function syncState(snap) {
    if (!open) {
      ensureBookState(snap);
      return;
    }
    if (!snap || snap.status !== 'ready' || !snap.book || !snap.activeEpisode) {
      close({ restoreFocus: false });
      return;
    }
    ensureBookState(snap);
    const activeEl = document.activeElement;
    const preserveId =
      sheetEl && activeEl instanceof HTMLElement && sheetEl.contains(activeEl)
        ? activeEl.id
        : '';
    renderSheetContent({ preserveFocusId: preserveId });
  }

  function syncTheme() {
    const prefs = getPrefs();
    navLightbox.syncTheme(prefs.effectiveTheme);
    if (unlockDialogBackdropEl) {
      unlockDialogBackdropEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    if (unlockDialogEl) {
      unlockDialogEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    if (!open) return;
    if (backdropEl) {
      backdropEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    if (sheetEl) {
      sheetEl.dataset.readerTheme = prefs.effectiveTheme;
    }
  }

  function syncViewport() {
    if (!open) return;
    const desired = resolveDesiredPresentation();
    if (desired === presentation) return;

    const activeEl = document.activeElement;
    const hadFocusInside = Boolean(sheetEl && activeEl instanceof HTMLElement && sheetEl.contains(activeEl));
    const focusedId = hadFocusInside ? activeEl.id : '';

    mountIntoPresentation(desired, { moveFocus: false });
    if (focusedId && sheetEl) {
      const restored = sheetEl.querySelector(`#${escapeAttrValue(focusedId)}`);
      if (restored instanceof HTMLElement && !restored.hasAttribute('disabled')) {
        restored.focus({ preventScroll: true });
      }
    }
    onOpenChange({ open: true, presentation });
  }

  function refreshBookmarks() {
    const snap = getReaderState();
    const bookId = snap?.book?.id || activeBookId;
    if (!bookId) return;
    bookmarksLoadedBookId = '';
    if (open && activeTab === 'bookmarks') {
      loadBookmarksForBook(bookId, { force: true });
    }
  }

  function refreshIllustrations() {
    const snap = getReaderState();
    const bookId = snap?.book?.id || activeBookId;
    if (!bookId) return;
    illustrationsLoadedBookId = '';
    if (open && activeTab === 'illustrations') {
      loadIllustrationsForBook(bookId, { force: true });
    }
  }

  function containsFocus() {
    if (navLightbox.isOpen() || navLightbox.containsFocus()) {
      return true;
    }
    if (unlockDialogEl && typeof document !== 'undefined' && unlockDialogEl.contains(document.activeElement)) {
      return true;
    }
    if (!open || !sheetEl || typeof document === 'undefined') return false;
    return Boolean(document.activeElement && sheetEl.contains(document.activeElement));
  }

  function destroy() {
    // Guardrail #1: Orphan-proof Lightbox teardown on Reader/NavSheet destroy
    navLightbox.destroy();
    closeActiveLightbox({ restoreFocus: false });
    close({ restoreFocus: false });
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHide);
    }
    triggerEl = null;
  }

  return Object.freeze({
    open: openSheet,
    close,
    closeIfModal,
    closeIfDocked,
    closeUnlockDialog,
    isUnlockDialogOpen: () => Boolean(unlockDialogBackdropEl),
    refreshBookmarks,
    refreshIllustrations,
    syncState,
    syncTheme,
    syncViewport,
    containsFocus,
    isOpen: () => open,
    isModalOpen: () => open && presentation === 'modal',
    isDockedOpen: () => open && presentation === 'docked',
    getPresentation: () => presentation,
    destroy,
  });
}
