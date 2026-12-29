/**
 * Accessible Spoiler-Safe Illustration Lightbox Viewer (Phase 7 — Stage 4).
 *
 * Guarantees:
 * - Strictly zero `innerHTML` (pure DOM construction via `textContent` and `createIcon`).
 * - Strictly refuses to open or step onto locked illustrations (`item.unlocked === true` only).
 * - Full dialog accessibility: `role="dialog"`, `aria-modal="true"`, `Tab`/`Shift+Tab` focus trap,
 *   `ArrowLeft`/`ArrowRight` unlocked-only stepping, trigger focus restoration, and nested
 *   body scroll-lock safety (preserves an underlying Phone/Tablet modal Navigation Sheet's lock).
 * - Dedicated `GalleryUrlCache` revoked unconditionally on `close()`, `destroy()`, and `pagehide`
 *   after detaching `<img>` nodes (`URL_SPY leaked === 0`).
 * - Guardrail #1: Module-level coordinator (`isAnyLightboxOpen`, `closeActiveLightbox`) enables
 *   orphan-proof teardown across route/history changes and unified Escape / `Alt+1..5` blocking.
 * - Guardrail #2: Graceful fallback panel inside `#illustration-lightbox` if artwork resolves
 *   `'corrupted'`/`'missing'` or fires `img.onerror`, keeping Prev/Next, Close, and Jump usable.
 */

import { STORES } from '../db/schema.js';
import { createIcon } from '../ui/icons.js';
import { createGalleryUrlCache, UNLOCK_SOURCES } from './illustration-store.js';

/** @type {{ isOpen: () => boolean, close: (opts?: { restoreFocus?: boolean }) => boolean } | null} */
let activeLightboxHandle = null;

/**
 * Returns true if any Lightbox overlay is currently mounted and open.
 */
export function isAnyLightboxOpen() {
  return Boolean(activeLightboxHandle && activeLightboxHandle.isOpen());
}

/**
 * Close whichever Lightbox is currently open (used by shell.js Escape, route changes, and pagehide).
 *
 * @param {{ restoreFocus?: boolean }} [options]
 * @returns {boolean}
 */
export function closeActiveLightbox({ restoreFocus = true } = {}) {
  if (!activeLightboxHandle || !activeLightboxHandle.isOpen()) return false;
  return activeLightboxHandle.close({ restoreFocus });
}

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
 * Create a reusable accessible Lightbox viewer instance.
 *
 * @param {{
 *   db?: ReturnType<import('../db/database.js').createDatabase> | null,
 *   onJumpToScene?: (item: Record<string, any>) => Promise<void> | void,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 * }} deps
 */
export function createIllustrationLightbox({
  db = null,
  onJumpToScene = () => {},
  announce = () => {},
  showToast = () => {},
} = {}) {
  const urlCache = db ? createGalleryUrlCache({ db, maxEntries: 6 }) : null;

  let open = false;
  let renderSeq = 0;
  /** @type {Array<Record<string, any>>} */
  let unlockedItems = [];
  let activeIndex = 0;
  let currentTheme = '';
  /** @type {((item: Record<string, any>) => string | null | undefined) | null} */
  let chapterTitleResolver = null;
  /** @type {Map<string, string>} */
  const chapterTitleCache = new Map();

  /** @type {HTMLElement | null} */
  let backdropEl = null;
  /** @type {HTMLElement | null} */
  let dialogEl = null;
  /** @type {HTMLElement | null} */
  let triggerNode = null;
  /** @type {HTMLElement | null} */
  let titleEl = null;
  /** @type {HTMLElement | null} */
  let counterEl = null;
  /** @type {HTMLButtonElement | null} */
  let closeBtnEl = null;
  /** @type {HTMLButtonElement | null} */
  let prevBtnEl = null;
  /** @type {HTMLButtonElement | null} */
  let nextBtnEl = null;
  /** @type {HTMLElement | null} */
  let mediaSlotEl = null;
  /** @type {HTMLElement | null} */
  let bookEl = null;
  /** @type {HTMLElement | null} */
  let chapterEl = null;
  /** @type {HTMLElement | null} */
  let sourceBadgeEl = null;
  /** @type {HTMLElement | null} */
  let captionEl = null;
  /** @type {HTMLButtonElement | null} */
  let jumpBtnEl = null;

  let acquiredScrollLock = false;
  let prevBodyOverflow = '';
  let keyListenerAttached = false;
  let pageHideAttached = false;

  function lockBodyScrollIfUnheld() {
    if (acquiredScrollLock || typeof document === 'undefined' || !document.body) return;
    if (document.body.style.overflow !== 'hidden') {
      prevBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      acquiredScrollLock = true;
    }
  }

  function releaseBodyScrollIfOwned() {
    if (!acquiredScrollLock) return;
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = prevBodyOverflow;
    }
    prevBodyOverflow = '';
    acquiredScrollLock = false;
  }

  function buildFallbackNode(message) {
    return el('div', { className: 'lb-fallback', id: 'lightbox-fallback', role: 'status' }, [
      el('div', { className: 'lb-fallback-icon', 'aria-hidden': 'true' }, [
        createIcon('warning', 'icon icon--lg'),
      ]),
      el('p', { className: 'lb-fallback-title', textContent: 'Artwork could not be displayed' }),
      el('p', { className: 'lb-fallback-body', textContent: message }),
    ]);
  }

  async function resolveChapterTitle(item) {
    if (!item || item.unlocked !== true) return '';
    if (typeof item.chapterTitle === 'string' && item.chapterTitle.trim()) {
      return item.chapterTitle.trim();
    }
    if (typeof chapterTitleResolver === 'function') {
      const provided = chapterTitleResolver(item);
      if (typeof provided === 'string' && provided.trim()) {
        return provided.trim();
      }
    }
    if (item.chapterId && chapterTitleCache.has(item.chapterId)) {
      return chapterTitleCache.get(item.chapterId) || '';
    }
    if (db && item.chapterId) {
      try {
        const ch = await db.get(STORES.CHAPTERS, item.chapterId);
        if (ch && typeof ch.title === 'string' && ch.title.trim()) {
          chapterTitleCache.set(item.chapterId, ch.title.trim());
          return ch.title.trim();
        }
      } catch {
        // Non-fatal; degrade cleanly to Chapter N
      }
    }
    const chNum = (Number.isInteger(item.chapterIndex) ? item.chapterIndex : 0) + 1;
    return `Chapter ${chNum}`;
  }

  async function renderActiveItem({ announceChange = false } = {}) {
    if (!open || !dialogEl || !mediaSlotEl) return;
    const item = unlockedItems[activeIndex];
    if (!item || item.unlocked !== true) {
      close({ restoreFocus: true });
      return;
    }

    const mySeq = ++renderSeq;
    const artNum = (Number.isInteger(item.ordinal) ? item.ordinal : activeIndex) + 1;
    const totalUnlocked = unlockedItems.length;
    const fallbackCh = `Chapter ${(Number.isInteger(item.chapterIndex) ? item.chapterIndex : 0) + 1}`;
    const captionText =
      (typeof item.caption === 'string' && item.caption.trim()) ||
      (typeof item.alt === 'string' && item.alt.trim()) ||
      '';
    const sourceLabel =
      item.unlockSource === UNLOCK_SOURCES.MANUAL_SPOILER ? 'Spoiler override' : 'Unlocked';

    dialogEl.dataset.illustrationId = item.id;
    dialogEl.dataset.activeIndex = String(activeIndex);

    if (titleEl) {
      titleEl.textContent = `Illustration #${artNum}`;
    }
    if (counterEl) {
      counterEl.textContent = `${activeIndex + 1} of ${totalUnlocked} unlocked`;
    }
    if (bookEl) {
      bookEl.textContent = item.bookTitle || 'Volume Artwork';
    }
    if (chapterEl) {
      chapterEl.textContent =
        (typeof item.chapterTitle === 'string' && item.chapterTitle.trim()) ||
        (typeof chapterTitleResolver === 'function' && chapterTitleResolver(item)) ||
        fallbackCh;
    }
    if (sourceBadgeEl) {
      sourceBadgeEl.textContent = sourceLabel;
      sourceBadgeEl.dataset.unlockSource = item.unlockSource || UNLOCK_SOURCES.READING;
    }
    if (captionEl) {
      captionEl.textContent = captionText;
      captionEl.hidden = !captionText;
    }

    const multi = totalUnlocked > 1;
    if (prevBtnEl) prevBtnEl.disabled = !multi;
    if (nextBtnEl) nextBtnEl.disabled = !multi;
    if (jumpBtnEl) {
      jumpBtnEl.disabled = !item.bookId || !item.paragraphId;
    }

    // Detach previous <img> before replacing and pruning cache
    mediaSlotEl.replaceChildren(
      el('div', { className: 'lb-loading', role: 'status' }, [
        createIcon('image', 'icon icon--lg'),
        el('span', { textContent: 'Loading artwork…' }),
      ])
    );

    if (announceChange) {
      announce(`Showing illustration ${activeIndex + 1} of ${totalUnlocked} unlocked.`);
    }

    // Resolve chapter title asynchronously (strictly readonly & unlocked-only)
    resolveChapterTitle(item).then((resolvedTitle) => {
      if (!open || mySeq !== renderSeq || !chapterEl) return;
      if (resolvedTitle) {
        chapterEl.textContent = resolvedTitle;
      }
    });

    if (!urlCache) {
      mediaSlotEl.replaceChildren(
        buildFallbackNode('Artwork storage is unavailable in this session.')
      );
      return;
    }

    let result;
    try {
      result = await urlCache.getImageUrl(item.id);
    } catch {
      result = { status: 'corrupted', url: null };
    }

    if (!open || mySeq !== renderSeq || !mediaSlotEl) return;

    if (result?.status === 'ready' && result.url) {
      const img = el('img', {
        className: 'lb-image',
        id: 'lightbox-image',
        src: result.url,
        alt: item.alt || item.caption || `Illustration #${artNum}`,
        decoding: 'async',
      });
      img.addEventListener('error', () => {
        if (!open || mySeq !== renderSeq || !mediaSlotEl) return;
        mediaSlotEl.replaceChildren(
          buildFallbackNode(
            'This image appears corrupted or unsupported by your browser, but you can still step to other unlocked artwork or jump to its scene.'
          )
        );
        urlCache.revokeIds([item.id]);
      });
      mediaSlotEl.replaceChildren(img);
      // Prune non-active cached Lightbox URLs safely now that only `item.id` is mounted
      urlCache.prune(new Set([item.id]), 1);
    } else {
      // Guardrail #2: Graceful corrupted/missing artwork fallback
      const reasonMsg =
        result?.status === 'missing'
          ? 'The stored image binary is missing for this entry, but navigation and Jump to Scene remain available.'
          : 'This illustration failed raster verification or could not be decoded. You can still browse other unlocked artwork or jump to its scene.';
      mediaSlotEl.replaceChildren(buildFallbackNode(reasonMsg));
      urlCache.prune(new Set(), 0);
    }
  }

  function stepBy(delta) {
    if (!open || unlockedItems.length <= 1) return;
    activeIndex = (activeIndex + delta + unlockedItems.length) % unlockedItems.length;
    renderActiveItem({ announceChange: true });
  }

  function handleKeydown(event) {
    if (!open || !dialogEl) return;

    if (event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      stepBy(1);
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      stepBy(-1);
      return;
    }
    if (event.key !== 'Tab') return;

    const focusables = getFocusableElements(dialogEl);
    if (focusables.length === 0) {
      event.preventDefault();
      dialogEl.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const current = document.activeElement;
    if (event.shiftKey) {
      if (current === first || !dialogEl.contains(current)) {
        event.preventDefault();
        last.focus();
      }
    } else if (current === last || !dialogEl.contains(current)) {
      event.preventDefault();
      first.focus();
    }
  }

  function handlePageHide() {
    close({ restoreFocus: false });
  }

  function close({ restoreFocus = true } = {}) {
    const wasOpen = open;
    open = false;
    renderSeq += 1;

    if (keyListenerAttached && typeof document !== 'undefined') {
      document.removeEventListener('keydown', handleKeydown, true);
      keyListenerAttached = false;
    }
    if (pageHideAttached && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHide);
      pageHideAttached = false;
    }

    // Detach DOM FIRST so no live <img> holds a revoked Blob URL
    if (backdropEl && backdropEl.parentNode) {
      backdropEl.parentNode.removeChild(backdropEl);
    }
    backdropEl = null;
    dialogEl = null;
    titleEl = null;
    counterEl = null;
    closeBtnEl = null;
    prevBtnEl = null;
    nextBtnEl = null;
    mediaSlotEl = null;
    bookEl = null;
    chapterEl = null;
    sourceBadgeEl = null;
    captionEl = null;
    jumpBtnEl = null;

    urlCache?.revokeAll();
    releaseBodyScrollIfOwned();

    if (activeLightboxHandle === api) {
      activeLightboxHandle = null;
    }

    const focusTarget = triggerNode;
    triggerNode = null;
    unlockedItems = [];
    chapterTitleResolver = null;

    if (wasOpen && restoreFocus && focusTarget && focusTarget.isConnected) {
      focusTarget.focus({ preventScroll: true });
    }
    return wasOpen;
  }

  /**
   * Open the Lightbox strictly for an unlocked illustration.
   *
   * @param {{
   *   items: Array<Record<string, any>>,
   *   initialId: string,
   *   triggerEl?: HTMLElement | null,
   *   readerTheme?: string,
   *   getChapterTitle?: ((item: Record<string, any>) => string | null | undefined) | null,
   * }} options
   * @returns {boolean}
   */
  function openLightbox({
    items,
    initialId,
    triggerEl = null,
    readerTheme = '',
    getChapterTitle = null,
  }) {
    if (typeof document === 'undefined' || !document.body) return false;

    // Strictly filter to unlocked artwork ONLY — locked artwork can never enter the Lightbox
    const safeUnlocked = (Array.isArray(items) ? items : []).filter(
      (it) => it && it.unlocked === true && typeof it.id === 'string' && it.id.length > 0
    );
    const startIdx = safeUnlocked.findIndex((it) => it.id === initialId);
    if (startIdx < 0) {
      showToast('Reach this illustration while reading to unlock it.');
      return false;
    }

    if (activeLightboxHandle && activeLightboxHandle !== api) {
      activeLightboxHandle.close({ restoreFocus: false });
    } else if (open) {
      close({ restoreFocus: false });
    }

    unlockedItems = safeUnlocked;
    activeIndex = startIdx;
    triggerNode = triggerEl instanceof HTMLElement ? triggerEl : null;
    currentTheme = typeof readerTheme === 'string' ? readerTheme : '';
    chapterTitleResolver = typeof getChapterTitle === 'function' ? getChapterTitle : null;
    open = true;

    titleEl = el('h2', { className: 'lb-title', id: 'lightbox-title', textContent: 'Illustration' });
    counterEl = el('span', { className: 'lb-counter', id: 'lightbox-counter', textContent: '' });

    closeBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn lb-close-btn',
        id: 'btn-lightbox-close',
        'aria-label': 'Close illustration viewer',
        onClick: () => {
          close({ restoreFocus: true });
          announce('Closed illustration viewer.');
        },
      },
      [createIcon('close', 'icon icon--sm')]
    );

    prevBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn lb-nav-btn lb-nav-btn--prev',
        id: 'btn-lightbox-prev',
        'aria-label': 'Previous unlocked illustration',
        onClick: () => stepBy(-1),
      },
      [createIcon('chevronLeft', 'icon')]
    );

    nextBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn lb-nav-btn lb-nav-btn--next',
        id: 'btn-lightbox-next',
        'aria-label': 'Next unlocked illustration',
        onClick: () => stepBy(1),
      },
      [createIcon('chevronRight', 'icon')]
    );

    mediaSlotEl = el('div', { className: 'lb-media-slot', id: 'lightbox-media-slot' });

    bookEl = el('p', { className: 'lb-meta-book', id: 'lightbox-book' });
    chapterEl = el('p', { className: 'lb-meta-chapter', id: 'lightbox-chapter' });
    sourceBadgeEl = el('span', { className: 'lb-source-badge', id: 'lightbox-source-badge' });
    captionEl = el('p', { className: 'lb-meta-caption', id: 'lightbox-caption', hidden: true });

    jumpBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--primary lb-jump-btn',
        id: 'btn-lightbox-jump',
        onClick: async () => {
          const item = unlockedItems[activeIndex];
          if (!item) return;
          close({ restoreFocus: false });
          await onJumpToScene(item);
        },
      },
      [createIcon('locate', 'icon icon--xs'), 'Jump to Scene']
    );

    dialogEl = el(
      'div',
      {
        className: 'lb-dialog',
        id: 'illustration-lightbox',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'lightbox-title',
        'aria-describedby': 'lightbox-meta',
        tabindex: '-1',
        dataset: currentTheme ? { readerTheme: currentTheme } : {},
      },
      [
        el('header', { className: 'lb-header' }, [
          el('div', { className: 'lb-header-copy' }, [titleEl, counterEl]),
          closeBtnEl,
        ]),
        el('div', { className: 'lb-stage', id: 'lightbox-stage' }, [
          prevBtnEl,
          mediaSlotEl,
          nextBtnEl,
        ]),
        el('footer', { className: 'lb-footer' }, [
          el('div', { className: 'lb-meta', id: 'lightbox-meta' }, [
            el('div', { className: 'lb-meta-line' }, [bookEl, sourceBadgeEl]),
            chapterEl,
            captionEl,
          ]),
          el('div', { className: 'lb-footer-actions' }, [jumpBtnEl]),
        ]),
      ]
    );

    backdropEl = el(
      'div',
      {
        className: 'lb-backdrop',
        id: 'illustration-lightbox-backdrop',
        dataset: currentTheme ? { readerTheme: currentTheme } : {},
        onClick: (event) => {
          if (event.target === backdropEl) {
            close({ restoreFocus: true });
            announce('Closed illustration viewer.');
          }
        },
      },
      [dialogEl]
    );

    lockBodyScrollIfUnheld();
    document.body.appendChild(backdropEl);

    document.addEventListener('keydown', handleKeydown, true);
    keyListenerAttached = true;
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
      pageHideAttached = true;
    }

    activeLightboxHandle = api;
    renderActiveItem({ announceChange: false });
    closeBtnEl.focus({ preventScroll: true });
    announce(`Opened illustration viewer. ${activeIndex + 1} of ${unlockedItems.length} unlocked.`);
    return true;
  }

  function syncTheme(themeId) {
    currentTheme = typeof themeId === 'string' ? themeId : '';
    if (!open) return;
    if (backdropEl) {
      if (currentTheme) backdropEl.dataset.readerTheme = currentTheme;
      else delete backdropEl.dataset.readerTheme;
    }
    if (dialogEl) {
      if (currentTheme) dialogEl.dataset.readerTheme = currentTheme;
      else delete dialogEl.dataset.readerTheme;
    }
  }

  function containsFocus() {
    if (!open || !dialogEl || typeof document === 'undefined') return false;
    return Boolean(document.activeElement && dialogEl.contains(document.activeElement));
  }

  function destroy() {
    close({ restoreFocus: false });
    chapterTitleCache.clear();
  }

  const api = Object.freeze({
    open: openLightbox,
    close,
    syncTheme,
    containsFocus,
    isOpen: () => open,
    destroy,
  });

  return api;
}
