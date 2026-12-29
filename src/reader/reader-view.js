/**
 * Unified Reader View Controller (Phase 6 — Stage 2).
 *
 * Responsibilities:
 * - Mount and manage `#/reader` and `#/reader/<bookId>` inside `#view-root`.
 * - Resolve explicit deep-linked books, auto-resume the most recently read book
 *   on plain `#/reader`, or show an honest Quick-Pick / Empty state.
 * - Render spoiler-safe Episode Cold Open cards (`Previously`, `Up Next`, WPM
 *   duration, illustration count without decoding artwork) vs. mid-episode
 *   exact-beat auto-resume with a subtle `"Resumed here"` indicator.
 * - Implement Mode B (Continuous Scroll) with zero-`innerHTML` content rendering,
 *   managed read-only inline illustration Object URLs, debounced active-beat
 *   scroll tracking, and Episode Complete flows (including Guardrail #3 final-
 *   episode completion with `percent = 100` & `completedAt > 0`).
 * - Present honest Stage 2 Mode Switcher (Refinement #3: `Scroll` active;
 *   `VN Box` and `Listen` clearly disabled & labeled for Stage 3).
 * - Provide persisted Reading Personalization (AMOLED Black + 4 themes, font
 *   size, line spacing, local font stacks, reading width, non-destructive Bionic
 *   Reading) with Guardrail #1 scroll-anchor stability on live typography reflow.
 * - Render zero-`innerHTML` clickable Footnote Popovers with Guardrail #2 Escape
 *   handling and clean trigger focus restoration.
 */

import { createIcon } from '../ui/icons.js';
import {
  SETTING_KEYS,
  DEFAULT_READING_WPM,
  DEFAULT_READER_THEME,
  DEFAULT_READER_FONT_SIZE,
  MIN_READER_FONT_SIZE,
  MAX_READER_FONT_SIZE,
  DEFAULT_READER_LINE_HEIGHT,
  MIN_READER_LINE_HEIGHT,
  MAX_READER_LINE_HEIGHT,
  DEFAULT_READER_FONT_FAMILY,
  DEFAULT_READER_WIDTH,
  DEFAULT_READER_BIONIC,
  DEFAULT_TTS_RATE,
  DEFAULT_TTS_VOICE_URI,
} from '../db/settings-store.js';
import {
  estimateDurationSeconds,
  formatDurationLabel,
} from '../episodes/duration.js';
import {
  renderParagraphContent,
  renderFootnoteContent,
  createIllustrationUrlCache,
} from './content-renderer.js';
import { createTtsController } from '../tts/tts-controller.js';
import { createVnMode } from './vn-mode.js';
import { createListenMode } from './listen-mode.js';
import { createNavigationSheet } from './navigation-sheet.js';
import {
  MAX_QUOTE_LENGTH,
  MAX_NOTE_LENGTH,
} from '../bookmarks/bookmark-store.js';
import { UNLOCK_SOURCES } from '../illustrations/illustration-store.js';

const MODE_LABELS = Object.freeze({
  scroll: 'Continuous Scroll',
  vn: 'VN Box',
  listen: 'Listen (TTS)',
});

const READER_THEME_OPTIONS = Object.freeze([
  Object.freeze({ id: 'inherit', label: 'Match App' }),
  Object.freeze({ id: 'midnight', label: 'Midnight' }),
  Object.freeze({ id: 'dusk', label: 'Dusk' }),
  Object.freeze({ id: 'sepia', label: 'Sepia' }),
  Object.freeze({ id: 'paper', label: 'Paper' }),
  Object.freeze({ id: 'amoled', label: 'AMOLED' }),
]);

const THEME_LABELS = Object.freeze({
  inherit: 'Match App',
  midnight: 'Midnight',
  dusk: 'Dusk',
  sepia: 'Sepia',
  paper: 'Paper',
  amoled: 'AMOLED Black',
});

const FONT_FAMILY_OPTIONS = Object.freeze([
  Object.freeze({ id: 'serif', label: 'Serif' }),
  Object.freeze({ id: 'sans', label: 'Sans' }),
  Object.freeze({ id: 'mono', label: 'Mono' }),
]);

const WIDTH_OPTIONS = Object.freeze([
  Object.freeze({ id: 'narrow', label: 'Narrow' }),
  Object.freeze({ id: 'standard', label: 'Standard' }),
  Object.freeze({ id: 'wide', label: 'Wide' }),
]);

const BOOKMARK_FOCUSABLE_SELECTOR = [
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

function clampTenths(val) {
  const rounded = Math.round(Number(val) * 10) / 10;
  return Math.max(MIN_READER_LINE_HEIGHT, Math.min(MAX_READER_LINE_HEIGHT, rounded));
}

function headingTagForLevel(level) {
  const numeric = Number.isInteger(level) ? level : 2;
  // Clamp beneath the Reader view's h1 so heading order stays valid (h2–h6)
  const clamped = Math.max(2, Math.min(6, numeric + 1));
  return `h${clamped}`;
}

function escapeAttrValue(val) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(String(val));
  }
  return String(val).replace(/["\\]/g, '\\$&');
}

/**
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   readerState: ReturnType<import('./reader-state.js').createReaderState>,
 *   episodeStore?: ReturnType<import('../episodes/episode-store.js').createEpisodeStore> | null,
 *   libraryStore?: ReturnType<import('../library/library-store.js').createLibraryStore> | null,
 *   bookmarkStore?: ReturnType<import('../bookmarks/bookmark-store.js').createBookmarkStore> | null,
 *   illustrationStore?: ReturnType<import('../illustrations/illustration-store.js').createIllustrationStore> | null,
 *   settings?: ReturnType<import('../db/settings-store.js').createSettingsStore> | null,
 *   events?: { on: Function, emit: Function } | null,
 *   router: ReturnType<import('../core/router.js').createRouter>,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 *   getGlobalTheme?: () => string,
 *   onContextChange?: () => void,
 *   mainEl?: HTMLElement | null,
 * }} deps
 */
export function createReaderView({
  db,
  readerState,
  episodeStore = null,
  libraryStore = null,
  bookmarkStore = null,
  illustrationStore = null,
  settings = null,
  viewport = null,
  events = null,
  router,
  announce = () => {},
  showToast = () => {},
  getGlobalTheme = () => 'midnight',
  onContextChange = () => {},
  onRequestCloseShellContext = null,
  mainEl = document.getElementById('main-content'),
}) {
  const illustrationCache = createIllustrationUrlCache({ db });

  let mounted = false;
  let mountSeq = 0;
  let articleRenderSeq = 0;

  /** @type {HTMLElement | null} */
  let containerEl = null;
  /** @type {HTMLElement | null} */
  let stageEl = null;
  /** @type {HTMLElement | null} */
  let headerSlotEl = null;
  /** @type {HTMLElement | null} */
  let workspaceEl = null;
  /** @type {HTMLElement | null} */
  let bodySlotEl = null;
  /** @type {HTMLElement | null} */
  let navSideSlotEl = null;
  /** @type {HTMLElement | null} */
  let articleEl = null;

  // Live DOM references for non-destructive incremental updates
  /** @type {HTMLButtonElement | null} */
  let navPillBtnEl = null;
  /** @type {HTMLElement | null} */
  let navChapterEl = null;
  /** @type {HTMLElement | null} */
  let navMetaEl = null;
  /** @type {HTMLElement | null} */
  let progressFillEl = null;
  /** @type {HTMLButtonElement | null} */
  let bookmarkBtnEl = null;
  /** @type {HTMLElement | null} */
  let appearanceBtnEl = null;
  /** @type {Map<string, HTMLButtonElement>} */
  const modeButtonsByMode = new Map();

  // Popover & dialog state (Escape priority: UnlockAll -> Bookmark -> Footnote -> Appearance -> NavSheet -> Shell)
  /** @type {HTMLElement | null} */
  let appearanceBackdropEl = null;
  /** @type {HTMLElement | null} */
  let appearanceTriggerEl = null;
  /** @type {HTMLElement | null} */
  let footnoteBackdropEl = null;
  /** @type {HTMLElement | null} */
  let footnoteTriggerEl = null;

  // Phase 7 — Stage 2: In-Reader Bookmark/Quote/Note Dialog (Guardrail #1 nested scroll-lock safe)
  /** @type {HTMLElement | null} */
  let bookmarkBackdropEl = null;
  /** @type {HTMLElement | null} */
  let bookmarkDialogEl = null;
  /** @type {HTMLElement | null} */
  let bookmarkTriggerEl = null;
  let bookmarkDialogTrapAttached = false;
  let bookmarkDialogLockAcquired = false;
  let bookmarkDialogPrevOverflow = '';

  // Active-book bookmark & progressive illustration caches
  let annotationsBookId = '';
  let annotationsSeq = 0;
  /** @type {Set<string>} */
  const bookmarkedParagraphIds = new Set();
  let bookBookmarkCount = 0;
  let bookIllustrationTotal = 0;
  let bookIllustrationUnlocked = 0;
  /** @type {Set<string>} */
  const unlockedInSessionIds = new Set();

  // Episode render & illustration lifecycle tracking
  let renderedHeaderBookId = '';
  let renderedEpisodeId = '';
  let renderedEpisodeKey = '';
  /** @type {string[]} */
  let renderedIllustrationIds = [];
  /** @type {Array<Record<string, any>>} */
  let pickerBooks = [];
  let emptyStateLoading = false;

  // Stage 3 & Stage 4 sub-controllers (created per mount, torn down cleanly on unmount)
  /** @type {ReturnType<typeof createTtsController> | null} */
  let ttsController = null;
  /** @type {ReturnType<typeof createVnMode> | null} */
  let vnMode = null;
  /** @type {ReturnType<typeof createListenMode> | null} */
  let listenMode = null;
  /** @type {ReturnType<typeof createNavigationSheet> | null} */
  let navSheet = null;

  // Scroll tracking & Refinement #1 Scroll-mode progressive illustration unlock gating
  /** @type {IntersectionObserver | null} */
  let beatObserver = null;
  /** @type {IntersectionObserver | null} */
  let illustrationUnlockObserver = null;
  /** @type {Map<string, Element>} */
  const observedBeatMap = new Map();
  /** @type {Set<string>} */
  const intersectingIllustrationIds = new Set();
  let scrollInteractionUnlocked = false;
  let scrollStopTimer = null;
  let suppressScrollUntil = 0;
  let scrollListenerAttached = false;

  /** @type {(() => void) | null} */
  let unsubscribeState = null;
  /** @type {(() => void) | null} */
  let unsubscribeBookmarks = null;
  /** @type {(() => void) | null} */
  let unsubscribeIllustrations = null;

  function trackIllustrationId(illId) {
    if (illId && !renderedIllustrationIds.includes(illId)) {
      renderedIllustrationIds.push(illId);
    }
  }

  function isOverlayOpen() {
    return Boolean(
      bookmarkBackdropEl ||
        appearanceBackdropEl ||
        footnoteBackdropEl ||
        navSheet?.isUnlockDialogOpen() ||
        navSheet?.isModalOpen() ||
        navSheet?.containsFocus() ||
        document.getElementById('book-detail-dialog')
    );
  }

  function getPrefs() {
    const readerTheme =
      settings?.get?.(SETTING_KEYS.READER_THEME) ?? DEFAULT_READER_THEME;
    const fontSize =
      settings?.get?.(SETTING_KEYS.READER_FONT_SIZE) ?? DEFAULT_READER_FONT_SIZE;
    const lineHeight =
      settings?.get?.(SETTING_KEYS.READER_LINE_HEIGHT) ?? DEFAULT_READER_LINE_HEIGHT;
    const fontFamily =
      settings?.get?.(SETTING_KEYS.READER_FONT_FAMILY) ?? DEFAULT_READER_FONT_FAMILY;
    const width = settings?.get?.(SETTING_KEYS.READER_WIDTH) ?? DEFAULT_READER_WIDTH;
    const bionicReading = Boolean(
      settings?.get?.(SETTING_KEYS.READER_BIONIC) ?? DEFAULT_READER_BIONIC
    );
    const wpm = settings?.get?.(SETTING_KEYS.READING_WPM) ?? DEFAULT_READING_WPM;
    return {
      readerTheme,
      effectiveTheme: readerTheme === 'inherit' ? getGlobalTheme() : readerTheme,
      fontSize,
      lineHeight,
      fontFamily,
      width,
      bionicReading,
      wpm,
    };
  }

  function suppressScrollTracking(durationMs = 450) {
    suppressScrollUntil = Math.max(suppressScrollUntil, Date.now() + durationMs);
    if (scrollStopTimer !== null) {
      window.clearTimeout(scrollStopTimer);
      scrollStopTimer = null;
    }
  }

  function getStickyHeaderAllowance() {
    const topbar = document.getElementById('shell-topbar');
    const topbarHeight = topbar ? topbar.getBoundingClientRect().height : 58;
    const readerHeader = stageEl?.querySelector('.reader-header');
    let readerHeaderHeight = 0;
    if (readerHeader) {
      const style = window.getComputedStyle(readerHeader);
      if (style.position === 'sticky' || style.position === 'fixed') {
        readerHeaderHeight = readerHeader.getBoundingClientRect().height;
      }
    }
    return topbarHeight + readerHeaderHeight + 20;
  }

  function findBeatElement(paragraphId) {
    if (!articleEl || !paragraphId) return null;
    return articleEl.querySelector(
      `[data-paragraph-id="${escapeAttrValue(paragraphId)}"]`
    );
  }

  function scrollToParagraphId(paragraphId, scrollOffset = 0, { behavior = 'auto' } = {}) {
    const targetEl = findBeatElement(paragraphId);
    if (!targetEl) return false;
    const allowance = getStickyHeaderAllowance();
    const rect = targetEl.getBoundingClientRect();
    const offset = Number.isFinite(scrollOffset) && scrollOffset > 0 ? scrollOffset : 0;
    const targetTop = Math.max(0, Math.round(rect.top + window.scrollY - allowance + offset));
    window.scrollTo({ top: targetTop, behavior });
    return true;
  }

  function applyReaderPresentation({ reanchorScroll = false } = {}) {
    if (!mounted || !stageEl) return;
    const prefs = getPrefs();
    const snap = readerState.getState();
    const anchorParagraphId =
      reanchorScroll && snap.status === 'ready' && !snap.showColdOpen
        ? snap.paragraphId
        : null;

    if (anchorParagraphId) {
      // Guardrail #1: suppress scroll tracking during live typography/bionic reflow
      suppressScrollTracking(500);
    }

    stageEl.dataset.readerTheme = prefs.effectiveTheme;
    stageEl.dataset.readerFont = prefs.fontFamily;
    stageEl.dataset.readerWidth = prefs.width;
    stageEl.style.setProperty('--reader-font-size', `${prefs.fontSize}px`);
    stageEl.style.setProperty('--reader-line-height', String(prefs.lineHeight));

    if (mainEl) {
      mainEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    if (appearanceBackdropEl) {
      appearanceBackdropEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    if (footnoteBackdropEl) {
      footnoteBackdropEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    if (bookmarkBackdropEl) {
      bookmarkBackdropEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    if (bookmarkDialogEl) {
      bookmarkDialogEl.dataset.readerTheme = prefs.effectiveTheme;
    }
    navSheet?.syncTheme();

    const emptyThemeLabel = stageEl.querySelector('#reader-theme-label');
    if (emptyThemeLabel) {
      emptyThemeLabel.textContent = THEME_LABELS[prefs.effectiveTheme] || prefs.effectiveTheme;
    }

    if (anchorParagraphId) {
      window.requestAnimationFrame(() => {
        if (!mounted) return;
        scrollToParagraphId(anchorParagraphId, 0, { behavior: 'auto' });
      });
    }

    onContextChange();
  }

  /* ------------------------------------------------------------------------
     Phase 7 — Stage 2: Active-Book Annotations Sync & Progressive Auto-Unlock
     ------------------------------------------------------------------------ */
  function isParagraphBookmarked(paragraphId) {
    return Boolean(paragraphId && bookmarkedParagraphIds.has(paragraphId));
  }

  function syncBookmarkButtonState(snap = readerState.getState()) {
    if (!bookmarkBtnEl) return;
    const activePid = snap?.status === 'ready' ? snap.paragraphId : '';
    const saved = Boolean(activePid && bookmarkedParagraphIds.has(activePid));
    bookmarkBtnEl.classList.toggle('reader-bookmark-btn--active', saved);
    bookmarkBtnEl.setAttribute('aria-pressed', String(saved));
    const label = saved ? 'Edit bookmark or note on current beat' : 'Bookmark or note current beat';
    bookmarkBtnEl.setAttribute('aria-label', label);
    bookmarkBtnEl.title = label;
    bookmarkBtnEl.replaceChildren(
      createIcon(saved ? 'bookmarkFilled' : 'bookmarks', 'icon icon--sm')
    );
  }

  async function refreshBookAnnotations(bookId, { force = false } = {}) {
    if (!bookId) {
      annotationsBookId = '';
      bookmarkedParagraphIds.clear();
      bookBookmarkCount = 0;
      bookIllustrationTotal = 0;
      bookIllustrationUnlocked = 0;
      unlockedInSessionIds.clear();
      syncBookmarkButtonState();
      onContextChange();
      return;
    }

    if (!force && annotationsBookId === bookId) return;
    const prevBookId = annotationsBookId;
    annotationsBookId = bookId;
    if (prevBookId !== bookId) {
      unlockedInSessionIds.clear();
    }
    const mySeq = ++annotationsSeq;

    try {
      const [bmList, illRes] = await Promise.all([
        bookmarkStore ? bookmarkStore.getBookBookmarks(bookId) : Promise.resolve([]),
        illustrationStore
          ? illustrationStore.getBookIllustrations(bookId)
          : Promise.resolve({ items: [], stats: { total: 0, unlockedCount: 0 } }),
      ]);
      if (!mounted || mySeq !== annotationsSeq || annotationsBookId !== bookId) return;

      bookmarkedParagraphIds.clear();
      for (const bm of Array.isArray(bmList) ? bmList : []) {
        if (bm?.paragraphId) bookmarkedParagraphIds.add(bm.paragraphId);
      }
      bookBookmarkCount = Array.isArray(bmList) ? bmList.length : 0;

      const illItems = Array.isArray(illRes?.items) ? illRes.items : [];
      bookIllustrationTotal = illRes?.stats?.total ?? illItems.length;
      bookIllustrationUnlocked = illRes?.stats?.unlockedCount ?? 0;
      for (const item of illItems) {
        if (item?.unlocked && item.id) {
          unlockedInSessionIds.add(item.id);
        }
      }

      const latest = readerState.getState();
      syncBookmarkButtonState(latest);
      if (latest.status === 'ready' && !latest.showColdOpen && !latest.showEpisodeEnd) {
        if (latest.mode === 'vn' && vnMode?.isMounted()) {
          vnMode.update(latest);
        } else if (latest.mode === 'listen' && listenMode?.isMounted()) {
          listenMode.update(latest);
        }
      }
      onContextChange();
    } catch {
      // Non-fatal; annotations UI remains resilient
    }
  }

  /**
   * Idempotently unlock an illustration when the reader genuinely reaches it
   * in Continuous Scroll, VN Box, or Listen mode.
   */
  function unlockIllustrationFromReading(illustrationId) {
    if (!mounted || !illustrationStore || !illustrationId) return;
    if (unlockedInSessionIds.has(illustrationId)) return;

    const snap = readerState.getState();
    if (!snap || snap.status !== 'ready' || snap.showColdOpen || snap.showEpisodeEnd) {
      return;
    }

    unlockedInSessionIds.add(illustrationId);
    illustrationStore
      .unlockIllustration(illustrationId, { source: UNLOCK_SOURCES.READING })
      .then((res) => {
        if (!mounted) return;
        if (res?.changed) {
          announce('Illustration unlocked in gallery.');
        }
      })
      .catch(() => {
        unlockedInSessionIds.delete(illustrationId);
      });
  }

  /**
   * Refinement #1: Unlock intersecting scroll illustrations strictly when all
   * 4 Scroll-mode gates pass (never during Cold Open, initial layout, or
   * suppressScrollTracking programmatic resume scrolling).
   */
  function tryUnlockIntersectingScrollIllustrations() {
    if (!mounted || !articleEl) return;
    if (Date.now() < suppressScrollUntil) return;
    if (!scrollInteractionUnlocked) return;

    const snap = readerState.getState();
    if (
      !snap ||
      snap.status !== 'ready' ||
      snap.mode !== 'scroll' ||
      snap.showColdOpen ||
      snap.showEpisodeEnd
    ) {
      return;
    }

    for (const illId of intersectingIllustrationIds) {
      unlockIllustrationFromReading(illId);
    }
  }

  /**
   * Guardrail #2: Read `window.getSelection()` only if the selection lies strictly
   * inside active reading content (never UI chrome); otherwise return empty string.
   */
  function getScopedReadingSelectionText() {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return '';
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return '';
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text) return '';

    const readingRoots = [
      articleEl,
      document.getElementById('reader-scroll-article'),
      document.getElementById('vn-beat-body'),
      document.getElementById('listen-spotlight-body'),
    ].filter(Boolean);

    if (readingRoots.length === 0) return '';

    const anchorNode = sel.anchorNode;
    const focusNode = sel.focusNode;
    if (!anchorNode || !focusNode) return '';

    const insideProse = readingRoots.some(
      (root) => root.contains(anchorNode) && root.contains(focusNode)
    );
    return insideProse ? text : '';
  }

  function handleBookmarkDialogFocusTrap(event) {
    if (!bookmarkDialogEl || event.key !== 'Tab') return;
    const focusables = Array.from(
      bookmarkDialogEl.querySelectorAll(BOOKMARK_FOCUSABLE_SELECTOR)
    ).filter((node) => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.hasAttribute('disabled') || node.getAttribute('aria-hidden') === 'true') {
        return false;
      }
      return node.offsetParent !== null || node === document.activeElement;
    });
    if (focusables.length === 0) {
      event.preventDefault();
      bookmarkDialogEl.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const current = document.activeElement;
    if (event.shiftKey) {
      if (current === first || !bookmarkDialogEl.contains(current)) {
        event.preventDefault();
        last.focus();
      }
    } else if (current === last || !bookmarkDialogEl.contains(current)) {
      event.preventDefault();
      first.focus();
    }
  }

  function closeBookmarkDialog({ restoreFocus = true } = {}) {
    const wasOpen = Boolean(bookmarkBackdropEl);
    if (bookmarkDialogTrapAttached && typeof document !== 'undefined') {
      document.removeEventListener('keydown', handleBookmarkDialogFocusTrap, true);
      bookmarkDialogTrapAttached = false;
    }
    if (bookmarkBackdropEl && bookmarkBackdropEl.parentNode) {
      bookmarkBackdropEl.parentNode.removeChild(bookmarkBackdropEl);
    }
    bookmarkBackdropEl = null;
    bookmarkDialogEl = null;

    // Guardrail #1: Only release body scroll lock if this dialog acquired it itself
    if (bookmarkDialogLockAcquired) {
      if (!navSheet?.isModalOpen() && typeof document !== 'undefined' && document.body) {
        document.body.style.overflow = bookmarkDialogPrevOverflow;
      }
      bookmarkDialogPrevOverflow = '';
      bookmarkDialogLockAcquired = false;
    }

    const target = bookmarkTriggerEl;
    bookmarkTriggerEl = null;
    if (wasOpen && restoreFocus && target && target.isConnected) {
      target.focus();
    }
    return wasOpen;
  }

  /**
   * Open the accessible Bookmark / Pin Quote / Scene Note dialog (`#reader-bookmark-dialog`).
   * - Refinement #2: Preloads existing entry on the active `paragraphId` (or explicit
   *   `bookmark` passed from Navigation Sheet Edit) to upgrade/edit in place without duplicates.
   * - Guardrail #2: Prefills quote from `window.getSelection()` strictly when selection is
   *   inside active reading content; otherwise falls back to active beat `paragraph.text`.
   * - Guardrail #3: Completely non-disruptive to active TTS speech in Listen Mode.
   */
  async function openBookmarkDialog({ bookmark = null, triggerEl = null } = {}) {
    if (!mounted || !bookmarkStore) return;
    const snap = readerState.getState();
    if (!snap || snap.status !== 'ready' || !snap.book || !snap.activeChapter) return;

    closeFootnotePopover({ restoreFocus: false });
    closeAppearancePanel({ restoreFocus: false });
    closeBookmarkDialog({ restoreFocus: false });

    const activePara =
      snap.episodeParagraphs[snap.paragraphIndex] || snap.episodeParagraphs[0] || null;
    if (!bookmark && !activePara) return;

    bookmarkTriggerEl =
      triggerEl instanceof HTMLElement ? triggerEl : bookmarkBtnEl;

    // Refinement #2: look up existing entry on active paragraph when not editing explicit record
    let existingRecord = bookmark || null;
    if (!existingRecord && activePara) {
      try {
        const matches = await bookmarkStore.findBookmarksForParagraph(
          snap.book.id,
          activePara.id
        );
        if (!mounted) return;
        existingRecord = matches[0] || null;
      } catch {
        existingRecord = null;
      }
    }

    const targetBookId = existingRecord?.bookId || snap.book.id;
    const targetChapterId = existingRecord?.chapterId || snap.activeChapter.id;
    const targetParagraphId = existingRecord?.paragraphId || activePara.id;
    const targetChapterTitle =
      existingRecord?.chapterTitle || snap.activeChapter.title || 'Chapter';

    // Guardrail #2: Scoped reading-prose selection fallback to active beat text
    const scopedSelection = !existingRecord ? getScopedReadingSelectionText() : '';
    const defaultBeatText = String(activePara?.text || '').replace(/\s+/g, ' ').trim();
    const initialKind = existingRecord?.kind || (scopedSelection ? 'quote' : 'bookmark');
    const initialQuote =
      existingRecord?.quoteText ||
      scopedSelection ||
      defaultBeatText.slice(0, MAX_QUOTE_LENGTH);
    const initialNote = existingRecord?.noteText || '';

    let selectedKind = initialKind;
    let saving = false;
    const prefs = getPrefs();

    const errorEl = el('p', {
      className: 'reader-bm-error',
      id: 'reader-bm-error',
      role: 'alert',
      hidden: true,
    });

    const quoteInput = el('textarea', {
      className: 'reader-bm-textarea',
      id: 'input-bm-quote',
      rows: '3',
      maxlength: String(MAX_QUOTE_LENGTH),
      placeholder: 'Excerpt or favorite line from this beat…',
    });
    quoteInput.value = initialQuote;

    const noteInput = el('textarea', {
      className: 'reader-bm-textarea',
      id: 'input-bm-note',
      rows: '3',
      maxlength: String(MAX_NOTE_LENGTH),
      placeholder: 'Personal thoughts, theories, or scene reminders…',
    });
    noteInput.value = initialNote;

    const quoteGroup = el('div', { className: 'reader-bm-field' }, [
      el('label', {
        className: 'reader-bm-label',
        for: 'input-bm-quote',
        textContent: 'Quote / Excerpt',
      }),
      quoteInput,
    ]);

    const noteGroup = el('div', { className: 'reader-bm-field' }, [
      el('label', {
        className: 'reader-bm-label',
        for: 'input-bm-note',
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
    const kindBtns = new Map();

    const syncKindUi = () => {
      for (const [k, btn] of kindBtns.entries()) {
        btn.setAttribute('aria-pressed', String(k === selectedKind));
      }
      quoteGroup.hidden = selectedKind === 'bookmark';
      noteGroup.hidden = selectedKind !== 'note';
      errorEl.hidden = true;
      errorEl.textContent = '';
    };

    const kindRow = el(
      'div',
      {
        className: 'reader-bm-kind-group',
        role: 'group',
        'aria-label': 'Entry type',
      },
      kindDefs.map((def) => {
        const btn = el(
          'button',
          {
            type: 'button',
            className: 'reader-bm-kind-btn',
            id: `btn-bm-kind-${def.id}`,
            'aria-pressed': String(selectedKind === def.id),
            onClick: () => {
              selectedKind = def.id;
              syncKindUi();
            },
          },
          [createIcon(def.icon, 'icon icon--xs'), el('span', { textContent: def.label })]
        );
        kindBtns.set(def.id, btn);
        return btn;
      })
    );

    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn--primary',
      id: 'btn-bm-save',
      textContent: existingRecord ? 'Save Changes' : 'Save Entry',
    });

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-bm-cancel',
      textContent: 'Cancel',
      onClick: () => {
        closeBookmarkDialog({ restoreFocus: true });
        announce('Closed bookmark dialog.');
      },
    });

    const removeBtn = existingRecord
      ? el(
          'button',
          {
            type: 'button',
            className: 'btn btn--danger reader-bm-remove-btn',
            id: 'btn-bm-remove',
            onClick: async () => {
              if (saving) return;
              saving = true;
              removeBtn.disabled = true;
              saveBtn.disabled = true;
              try {
                await bookmarkStore.deleteBookmark(existingRecord.id);
                closeBookmarkDialog({ restoreFocus: true });
                announce('Bookmark removed.');
                showToast('Bookmark removed');
              } catch (err) {
                saving = false;
                removeBtn.disabled = false;
                saveBtn.disabled = false;
                errorEl.textContent = err?.message || 'Could not remove bookmark.';
                errorEl.hidden = false;
              }
            },
          },
          [createIcon('trash', 'icon icon--xs'), 'Remove']
        )
      : null;

    const form = el(
      'form',
      {
        className: 'reader-bm-form',
        id: 'reader-bm-form',
        onSubmit: async (event) => {
          event.preventDefault();
          if (saving) return;
          errorEl.hidden = true;
          errorEl.textContent = '';

          const payloadQuote = selectedKind === 'bookmark' ? '' : quoteInput.value;
          const payloadNote = selectedKind === 'note' ? noteInput.value : '';

          saving = true;
          saveBtn.disabled = true;
          try {
            if (bookmark?.id) {
              await bookmarkStore.updateBookmark(bookmark.id, {
                kind: selectedKind,
                quoteText: payloadQuote,
                noteText: payloadNote,
                chapterTitle: targetChapterTitle,
              });
            } else {
              await bookmarkStore.upsertForParagraph({
                id: existingRecord?.id,
                bookId: targetBookId,
                chapterId: targetChapterId,
                paragraphId: targetParagraphId,
                charOffset: existingRecord?.charOffset ?? 0,
                kind: selectedKind,
                quoteText: payloadQuote,
                noteText: payloadNote,
                chapterTitle: targetChapterTitle,
              });
            }
            closeBookmarkDialog({ restoreFocus: true });
            const verb = existingRecord ? 'updated' : 'saved';
            const kindWord =
              selectedKind === 'quote'
                ? 'Quote'
                : selectedKind === 'note'
                  ? 'Scene note'
                  : 'Bookmark';
            announce(`${kindWord} ${verb}.`);
            showToast(`${kindWord} ${verb}`);
          } catch (err) {
            saving = false;
            saveBtn.disabled = false;
            errorEl.textContent = err?.message || 'Please check the required fields.';
            errorEl.hidden = false;
          }
        },
      },
      [
        kindRow,
        quoteGroup,
        noteGroup,
        errorEl,
        el('div', { className: 'reader-bm-actions' }, [
          removeBtn,
          el('div', { className: 'reader-bm-actions-end' }, [cancelBtn, saveBtn]),
        ]),
      ]
    );

    syncKindUi();

    bookmarkDialogEl = el(
      'div',
      {
        className: 'reader-bm-dialog',
        id: 'reader-bookmark-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'reader-bm-title',
        tabindex: '-1',
        dataset: { readerTheme: prefs.effectiveTheme },
        onClick: (event) => event.stopPropagation(),
      },
      [
        el('div', { className: 'reader-popover-header' }, [
          el('div', { className: 'reader-bm-title-wrap' }, [
            el('h2', {
              className: 'reader-popover-title',
              id: 'reader-bm-title',
              textContent: existingRecord ? 'Edit Bookmark & Note' : 'Save Bookmark or Note',
            }),
            el('p', {
              className: 'reader-bm-subtitle',
              id: 'reader-bm-subtitle',
              textContent: existingRecord
                ? `Editing saved entry · ${targetChapterTitle}`
                : `${targetChapterTitle} · Episode ${snap.activeEpisodeIndex + 1}`,
            }),
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'icon-btn',
              id: 'btn-close-bm-dialog',
              'aria-label': 'Close bookmark dialog',
              onClick: () => {
                closeBookmarkDialog({ restoreFocus: true });
                announce('Closed bookmark dialog.');
              },
            },
            [createIcon('close', 'icon icon--sm')]
          ),
        ]),
        form,
      ]
    );

    bookmarkBackdropEl = el(
      'div',
      {
        className: 'reader-popover-backdrop reader-bm-backdrop',
        id: 'reader-bookmark-backdrop',
        dataset: { readerTheme: prefs.effectiveTheme },
        onClick: () => {
          closeBookmarkDialog({ restoreFocus: true });
          announce('Closed bookmark dialog.');
        },
      },
      [bookmarkDialogEl]
    );

    // Guardrail #1: Only lock body scroll when modal Navigation Sheet is NOT already holding it
    if (!navSheet?.isModalOpen() && typeof document !== 'undefined' && document.body) {
      bookmarkDialogPrevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      bookmarkDialogLockAcquired = true;
    }

    document.body.appendChild(bookmarkBackdropEl);
    if (!bookmarkDialogTrapAttached && typeof document !== 'undefined') {
      document.addEventListener('keydown', handleBookmarkDialogFocusTrap, true);
      bookmarkDialogTrapAttached = true;
    }

    const initialFocus =
      selectedKind === 'note'
        ? noteInput
        : selectedKind === 'quote'
          ? quoteInput
          : kindBtns.get(selectedKind) || saveBtn;
    initialFocus.focus();
  }

  function teardownScrollTracking() {
    if (beatObserver) {
      beatObserver.disconnect();
      beatObserver = null;
    }
    if (illustrationUnlockObserver) {
      illustrationUnlockObserver.disconnect();
      illustrationUnlockObserver = null;
    }
    observedBeatMap.clear();
    intersectingIllustrationIds.clear();
    scrollInteractionUnlocked = false;
    if (scrollStopTimer !== null) {
      window.clearTimeout(scrollStopTimer);
      scrollStopTimer = null;
    }
    if (scrollListenerAttached) {
      window.removeEventListener('scroll', handleWindowScroll);
      scrollListenerAttached = false;
    }
  }

  function computeActiveBeatFromViewport() {
    if (!articleEl) return null;
    const focalY = getStickyHeaderAllowance() + 12;
    const beats = Array.from(articleEl.querySelectorAll('[data-paragraph-id]'));
    if (beats.length === 0) return null;

    let bestEl = null;
    for (const node of beats) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > focalY && rect.top <= window.innerHeight * 0.72) {
        bestEl = node;
        break;
      }
    }

    if (!bestEl) {
      // If scrolled above first beat, pick first; if scrolled past all, pick last
      const firstRect = beats[0].getBoundingClientRect();
      bestEl = firstRect.top >= focalY ? beats[0] : beats[beats.length - 1];
    }

    const paragraphId = bestEl.getAttribute('data-paragraph-id');
    if (!paragraphId) return null;
    const rect = bestEl.getBoundingClientRect();
    const scrollOffset = Math.max(0, Math.round(focalY - rect.top));
    return { paragraphId, scrollOffset };
  }

  function handleWindowScroll() {
    if (!mounted || !articleEl) return;
    if (Date.now() < suppressScrollUntil) return;

    const snap = readerState.getState();
    if (snap.status !== 'ready' || snap.showColdOpen || snap.showEpisodeEnd) return;

    // Refinement #1: User genuinely scrolled after layout/resume suppression window
    scrollInteractionUnlocked = true;
    tryUnlockIntersectingScrollIllustrations();

    if (scrollStopTimer !== null) {
      window.clearTimeout(scrollStopTimer);
    }
    scrollStopTimer = window.setTimeout(() => {
      scrollStopTimer = null;
      if (!mounted || !articleEl || Date.now() < suppressScrollUntil) return;
      const latest = readerState.getState();
      if (latest.status !== 'ready' || latest.showColdOpen || latest.showEpisodeEnd) return;
      const hit = computeActiveBeatFromViewport();
      if (hit && hit.paragraphId) {
        readerState.setBeat(hit.paragraphId, {
          scrollOffset: hit.scrollOffset,
          immediate: false,
          clearResumeHighlight: hit.paragraphId !== latest.resumedParagraphId,
        });
        // Deterministic fallback: unlock active beat if it is an illustration
        const activePara = latest.episodeParagraphs.find((p) => p.id === hit.paragraphId);
        if (activePara?.type === 'illustration' && activePara.illustrationId) {
          unlockIllustrationFromReading(activePara.illustrationId);
        }
      }
      tryUnlockIntersectingScrollIllustrations();
    }, 200);
  }

  function setupScrollTracking() {
    teardownScrollTracking();
    if (!articleEl) return;

    const beatNodes = Array.from(articleEl.querySelectorAll('[data-paragraph-id]'));
    if (typeof IntersectionObserver === 'function' && beatNodes.length > 0) {
      beatObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const pid = entry.target.getAttribute('data-paragraph-id');
            if (!pid) continue;
            if (entry.isIntersecting) {
              observedBeatMap.set(pid, entry.target);
            } else {
              observedBeatMap.delete(pid);
            }
          }
        },
        { rootMargin: '-18% 0px -65% 0px', threshold: 0 }
      );
      for (const node of beatNodes) {
        beatObserver.observe(node);
      }
    }

    // Refinement #1: Dedicated Scroll-mode illustration unlock observer (strictly gated)
    const illNodes = Array.from(articleEl.querySelectorAll('figure[data-illustration-id]'));
    if (typeof IntersectionObserver === 'function' && illNodes.length > 0) {
      illustrationUnlockObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const illId = entry.target.getAttribute('data-illustration-id');
            if (!illId) continue;
            if (entry.isIntersecting) {
              intersectingIllustrationIds.add(illId);
            } else {
              intersectingIllustrationIds.delete(illId);
            }
          }
          tryUnlockIntersectingScrollIllustrations();
        },
        { threshold: 0.35 }
      );
      for (const node of illNodes) {
        illustrationUnlockObserver.observe(node);
      }
    }

    window.addEventListener('scroll', handleWindowScroll, { passive: true });
    scrollListenerAttached = true;
  }

  function syncActiveBeatDom(snap) {
    if (!articleEl || snap.status !== 'ready') return;
    for (const node of articleEl.querySelectorAll('.reader-beat--active')) {
      node.classList.remove('reader-beat--active');
    }
    const currentEl = findBeatElement(snap.paragraphId);
    if (currentEl) {
      currentEl.classList.add('reader-beat--active');
    }

    // Clear "Resumed here" indicator once readerState clears resumedParagraphId
    if (!snap.resumedParagraphId) {
      for (const node of articleEl.querySelectorAll('.reader-beat--resumed')) {
        node.classList.remove('reader-beat--resumed');
      }
      const badge = articleEl.querySelector('#reader-resumed-badge');
      if (badge) badge.remove();
    }
  }

  function syncHeaderMetaDom(snap) {
    if (!snap || snap.status !== 'ready') return;
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;
    const chapterTitle = snap.activeChapter?.title || snap.book?.title || 'Reading';
    if (navChapterEl) {
      navChapterEl.textContent = chapterTitle;
    }
    if (navMetaEl) {
      navMetaEl.textContent = `Episode ${epNum} of ${epTotal} · ${snap.percent}%`;
    }
    if (navPillBtnEl) {
      navPillBtnEl.setAttribute(
        'aria-label',
        `Open navigation sheet. Current location: ${chapterTitle}, Episode ${epNum} of ${epTotal}, ${snap.percent}% complete.`
      );
      navPillBtnEl.setAttribute('aria-expanded', String(Boolean(navSheet?.isOpen())));
    }
    if (progressFillEl) {
      progressFillEl.style.setProperty('--reader-pct', `${snap.percent}%`);
      const bar = progressFillEl.parentElement;
      if (bar) {
        bar.setAttribute('aria-valuenow', String(snap.percent));
      }
    }
    for (const [modeId, btn] of modeButtonsByMode.entries()) {
      btn.setAttribute('aria-pressed', String(snap.mode === modeId));
    }
    syncBookmarkButtonState(snap);
  }

  function revokePreviousEpisodeIllustrations() {
    if (renderedIllustrationIds.length > 0) {
      illustrationCache.revokeEpisode(renderedIllustrationIds);
      renderedIllustrationIds = [];
    }
  }

  /* ------------------------------------------------------------------------
     Popover 1: Safe Zero-innerHTML Footnote Popover (Guardrail #2)
     ------------------------------------------------------------------------ */
  function closeFootnotePopover({ restoreFocus = true } = {}) {
    if (!footnoteBackdropEl) return false;
    footnoteBackdropEl.remove();
    footnoteBackdropEl = null;
    const targetTrigger = footnoteTriggerEl;
    footnoteTriggerEl = null;
    if (restoreFocus && targetTrigger instanceof HTMLElement && targetTrigger.isConnected) {
      targetTrigger.focus();
    }
    return true;
  }

  function openFootnotePopover(footnote, triggerEl) {
    closeFootnotePopover({ restoreFocus: false });
    navSheet?.closeIfModal({ restoreFocus: false });
    footnoteTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : null;

    const prefs = getPrefs();
    const labelSuffix = footnote?.label ? ` (${footnote.label})` : '';
    const titleText = `Translator Note${labelSuffix}`;

    const bodyNode = el('div', {
      className: 'reader-footnote-body',
      id: 'reader-footnote-body',
    });
    const renderedFragment = renderFootnoteContent(footnote);
    if (renderedFragment.childNodes.length > 0) {
      bodyNode.appendChild(renderedFragment);
    } else {
      bodyNode.textContent = 'No additional note text was embedded in this EPUB.';
    }

    const closeBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        id: 'btn-close-footnote',
        'aria-label': 'Close translator note',
        title: 'Close (Escape)',
        onClick: () => {
          closeFootnotePopover({ restoreFocus: true });
          announce('Closed translator note.');
        },
      },
      [createIcon('close', 'icon')]
    );

    const dialogNode = el(
      'div',
      {
        className: 'reader-footnote-popover',
        id: 'reader-footnote-popover',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'reader-footnote-title',
        tabindex: '-1',
        onClick: (event) => event.stopPropagation(),
      },
      [
        el('div', { className: 'reader-panel-header' }, [
          el('h2', {
            className: 'reader-panel-title',
            id: 'reader-footnote-title',
            textContent: titleText,
          }),
          closeBtn,
        ]),
        bodyNode,
      ]
    );

    footnoteBackdropEl = el(
      'div',
      {
        className: 'reader-footnote-backdrop',
        id: 'reader-footnote-backdrop',
        dataset: { readerTheme: prefs.effectiveTheme },
        onClick: () => {
          closeFootnotePopover({ restoreFocus: true });
          announce('Closed translator note.');
        },
      },
      [dialogNode]
    );

    document.body.appendChild(footnoteBackdropEl);
    closeBtn.focus();
    announce(`Opened ${titleText}.`);
  }

  async function handleInternalLinkClick(targetRef) {
    if (!targetRef?.targetParagraphId) {
      showToast('Linked section is not available in this volume.');
      announce('Linked section is not available in this volume.');
      return;
    }
    const prevEpId = readerState.getState().activeEpisode?.id || '';
    const nextSnap = await readerState.goToAnchor({
      chapterId: targetRef.targetChapterId || null,
      paragraphId: targetRef.targetParagraphId,
    });
    if (nextSnap.status === 'ready') {
      if (nextSnap.activeEpisode?.id === prevEpId) {
        suppressScrollTracking(450);
        scrollToParagraphId(nextSnap.paragraphId, 0, { behavior: 'auto' });
        syncActiveBeatDom(nextSnap);
        syncHeaderMetaDom(nextSnap);
      }
      announce('Jumped to linked section.');
    }
  }

  /* ------------------------------------------------------------------------
     Popover 2: Reading Personalization Drawer (AMOLED, Typography, Bionic)
     ------------------------------------------------------------------------ */
  function closeAppearancePanel({ restoreFocus = true } = {}) {
    if (!appearanceBackdropEl) return false;
    appearanceBackdropEl.remove();
    appearanceBackdropEl = null;
    if (appearanceBtnEl) {
      appearanceBtnEl.setAttribute('aria-expanded', 'false');
    }
    const targetTrigger =
      appearanceTriggerEl instanceof HTMLElement && appearanceTriggerEl.isConnected
        ? appearanceTriggerEl
        : appearanceBtnEl;
    appearanceTriggerEl = null;
    if (restoreFocus && targetTrigger instanceof HTMLElement && targetTrigger.isConnected) {
      targetTrigger.focus();
    }
    return true;
  }

  async function updateReaderSetting(key, value, { reanchorScroll = false, rerenderBionic = false } = {}) {
    const savePromise = settings ? settings.set(key, value) : null;

    if (rerenderBionic) {
      const snap = readerState.getState();
      if (snap.status === 'ready' && !snap.showColdOpen && !snap.showEpisodeEnd) {
        if (snap.mode === 'vn' && vnMode?.isMounted()) {
          vnMode.update(snap);
        } else if (snap.mode === 'listen' && listenMode?.isMounted()) {
          // Visual spotlight re-renders Bionic leads while TTS continues uninterrupted on raw text
          listenMode.update(snap);
        } else {
          // Continuous Scroll: Guardrail #1 scroll-anchor stability on live Bionic reflow
          const anchorPid = snap.paragraphId;
          if (anchorPid) {
            suppressScrollTracking(500);
          }
          renderedEpisodeKey = '';
          renderBodyFromState(snap, { skipInitialScroll: true });
          if (anchorPid) {
            window.requestAnimationFrame(() => {
              if (!mounted) return;
              scrollToParagraphId(anchorPid, 0, { behavior: 'auto' });
            });
          }
        }
      }
      onContextChange();
    } else {
      applyReaderPresentation({ reanchorScroll });
    }

    if (appearanceBackdropEl) {
      refreshAppearancePanelDom();
    }

    if (savePromise) {
      const res = await savePromise;
      if (!res?.persisted) {
        showToast('Appearance updated temporarily (storage unavailable)');
      }
    }
  }

  function buildAppearancePanelContents() {
    const prefs = getPrefs();
    const isPersistent = Boolean(settings?.isPersistent?.());

    const themeButtons = READER_THEME_OPTIONS.map((opt) =>
      el(
        'button',
        {
          type: 'button',
          className: 'reader-theme-chip',
          id: `btn-reader-theme-${opt.id}`,
          dataset: { readerThemeChoice: opt.id },
          'aria-pressed': String(prefs.readerTheme === opt.id),
          onClick: () => {
            updateReaderSetting(SETTING_KEYS.READER_THEME, opt.id);
            announce(`Reader theme set to ${THEME_LABELS[opt.id] || opt.label}.`);
          },
        },
        [
          el('span', {
            className: `reader-theme-dot reader-theme-dot--${opt.id}`,
            'aria-hidden': 'true',
          }),
          el('span', { textContent: opt.label }),
        ]
      )
    );

    const fontSizeSlider = el('input', {
      type: 'range',
      className: 'reader-range',
      id: 'input-reader-font-size',
      min: String(MIN_READER_FONT_SIZE),
      max: String(MAX_READER_FONT_SIZE),
      step: '1',
      value: String(prefs.fontSize),
      'aria-label': 'Font size in pixels',
      onInput: (event) => {
        const nextVal = Number.parseInt(event.target.value, 10);
        if (Number.isInteger(nextVal)) {
          updateReaderSetting(SETTING_KEYS.READER_FONT_SIZE, nextVal, { reanchorScroll: true });
        }
      },
    });

    const lineHeightSlider = el('input', {
      type: 'range',
      className: 'reader-range',
      id: 'input-reader-line-height',
      min: String(MIN_READER_LINE_HEIGHT),
      max: String(MAX_READER_LINE_HEIGHT),
      step: '0.1',
      value: prefs.lineHeight.toFixed(1),
      'aria-label': 'Line spacing multiplier',
      onInput: (event) => {
        const nextVal = clampTenths(Number.parseFloat(event.target.value));
        updateReaderSetting(SETTING_KEYS.READER_LINE_HEIGHT, nextVal, { reanchorScroll: true });
      },
    });

    const persistenceWarning = !isPersistent
      ? el(
          'div',
          {
            className: 'storage-notice storage-notice--warning',
            role: 'alert',
          },
          [
            createIcon('warning', 'icon icon--sm'),
            el('span', {
              textContent:
                'Temporary in-memory mode — reading appearance changes will not survive a page reload.',
            }),
          ]
        )
      : null;

    return [
      el('div', { className: 'reader-panel-header' }, [
        el('h2', {
          className: 'reader-panel-title',
          id: 'reader-appearance-title',
          textContent: 'Reading Appearance',
        }),
        el(
          'button',
          {
            type: 'button',
            className: 'icon-btn',
            id: 'btn-close-appearance',
            'aria-label': 'Close reading appearance panel',
            title: 'Close (Escape)',
            onClick: () => {
              closeAppearancePanel({ restoreFocus: true });
              announce('Closed reading appearance panel.');
            },
          },
          [createIcon('close', 'icon')]
        ),
      ]),

      persistenceWarning,

      // Theme Picker (including AMOLED Black)
      el('div', { className: 'reader-pref-group' }, [
        el('div', { className: 'reader-pref-row-head' }, [
          el('span', { className: 'reader-pref-label', textContent: 'Reader Theme' }),
          el('span', {
            className: 'reader-pref-value',
            id: 'val-reader-theme',
            textContent: THEME_LABELS[prefs.readerTheme] || prefs.readerTheme,
          }),
        ]),
        el(
          'div',
          { className: 'reader-theme-grid', role: 'group', 'aria-label': 'Reader theme selection' },
          themeButtons
        ),
      ]),

      // Font Size
      el('div', { className: 'reader-pref-group' }, [
        el('div', { className: 'reader-pref-row-head' }, [
          el('label', {
            className: 'reader-pref-label',
            for: 'input-reader-font-size',
            textContent: 'Font Size',
          }),
          el('span', {
            className: 'reader-pref-value',
            id: 'val-reader-font-size',
            textContent: `${prefs.fontSize}px`,
          }),
        ]),
        el('div', { className: 'reader-stepper-row' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'reader-step-btn',
              id: 'btn-font-size-dec',
              'aria-label': 'Decrease font size',
              disabled: prefs.fontSize <= MIN_READER_FONT_SIZE,
              onClick: () => {
                const next = Math.max(MIN_READER_FONT_SIZE, prefs.fontSize - 1);
                updateReaderSetting(SETTING_KEYS.READER_FONT_SIZE, next, { reanchorScroll: true });
              },
            },
            [createIcon('minus', 'icon icon--sm')]
          ),
          fontSizeSlider,
          el(
            'button',
            {
              type: 'button',
              className: 'reader-step-btn',
              id: 'btn-font-size-inc',
              'aria-label': 'Increase font size',
              disabled: prefs.fontSize >= MAX_READER_FONT_SIZE,
              onClick: () => {
                const next = Math.min(MAX_READER_FONT_SIZE, prefs.fontSize + 1);
                updateReaderSetting(SETTING_KEYS.READER_FONT_SIZE, next, { reanchorScroll: true });
              },
            },
            [createIcon('plus', 'icon icon--sm')]
          ),
        ]),
      ]),

      // Line Spacing
      el('div', { className: 'reader-pref-group' }, [
        el('div', { className: 'reader-pref-row-head' }, [
          el('label', {
            className: 'reader-pref-label',
            for: 'input-reader-line-height',
            textContent: 'Line Spacing',
          }),
          el('span', {
            className: 'reader-pref-value',
            id: 'val-reader-line-height',
            textContent: prefs.lineHeight.toFixed(1),
          }),
        ]),
        el('div', { className: 'reader-stepper-row' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'reader-step-btn',
              id: 'btn-line-height-dec',
              'aria-label': 'Decrease line spacing',
              disabled: prefs.lineHeight <= MIN_READER_LINE_HEIGHT,
              onClick: () => {
                const next = clampTenths(prefs.lineHeight - 0.1);
                updateReaderSetting(SETTING_KEYS.READER_LINE_HEIGHT, next, { reanchorScroll: true });
              },
            },
            [createIcon('minus', 'icon icon--sm')]
          ),
          lineHeightSlider,
          el(
            'button',
            {
              type: 'button',
              className: 'reader-step-btn',
              id: 'btn-line-height-inc',
              'aria-label': 'Increase line spacing',
              disabled: prefs.lineHeight >= MAX_READER_LINE_HEIGHT,
              onClick: () => {
                const next = clampTenths(prefs.lineHeight + 0.1);
                updateReaderSetting(SETTING_KEYS.READER_LINE_HEIGHT, next, { reanchorScroll: true });
              },
            },
            [createIcon('plus', 'icon icon--sm')]
          ),
        ]),
      ]),

      // Font Family (Local System Stacks Only)
      el('div', { className: 'reader-pref-group' }, [
        el('div', { className: 'reader-pref-row-head' }, [
          el('span', { className: 'reader-pref-label', textContent: 'Typeface (Local)' }),
        ]),
        el(
          'div',
          { className: 'reader-segment-row', role: 'group', 'aria-label': 'Typeface selection' },
          FONT_FAMILY_OPTIONS.map((opt) =>
            el('button', {
              type: 'button',
              className: `reader-segment-btn reader-segment-btn--${opt.id}`,
              id: `btn-reader-font-${opt.id}`,
              'aria-pressed': String(prefs.fontFamily === opt.id),
              textContent: opt.label,
              onClick: () => {
                updateReaderSetting(SETTING_KEYS.READER_FONT_FAMILY, opt.id, {
                  reanchorScroll: true,
                });
                announce(`Typeface set to ${opt.label}.`);
              },
            })
          )
        ),
      ]),

      // Reading Width
      el('div', { className: 'reader-pref-group' }, [
        el('div', { className: 'reader-pref-row-head' }, [
          el('span', { className: 'reader-pref-label', textContent: 'Reading Width' }),
        ]),
        el(
          'div',
          { className: 'reader-segment-row', role: 'group', 'aria-label': 'Reading width selection' },
          WIDTH_OPTIONS.map((opt) =>
            el('button', {
              type: 'button',
              className: 'reader-segment-btn',
              id: `btn-reader-width-${opt.id}`,
              'aria-pressed': String(prefs.width === opt.id),
              textContent: opt.label,
              onClick: () => {
                updateReaderSetting(SETTING_KEYS.READER_WIDTH, opt.id, { reanchorScroll: true });
                announce(`Reading width set to ${opt.label}.`);
              },
            })
          )
        ),
      ]),

      // Non-Destructive Bionic Reading Toggle
      el('div', { className: 'reader-switch-row' }, [
        el('div', { className: 'reader-switch-copy' }, [
          el('span', {
            className: 'reader-switch-title',
            id: 'label-reader-bionic',
            textContent: 'Bionic Reading',
          }),
          el('span', {
            className: 'reader-switch-desc',
            textContent:
              'Emphasizes leading Latin letters visually without altering stored EPUB text or TTS.',
          }),
        ]),
        el(
          'button',
          {
            type: 'button',
            className: 'reader-switch-btn',
            id: 'toggle-reader-bionic',
            role: 'switch',
            'aria-checked': String(prefs.bionicReading),
            'aria-labelledby': 'label-reader-bionic',
            onClick: () => {
              const nextVal = !getPrefs().bionicReading;
              updateReaderSetting(SETTING_KEYS.READER_BIONIC, nextVal, { rerenderBionic: true });
              announce(nextVal ? 'Bionic Reading enabled.' : 'Bionic Reading disabled.');
            },
          },
          [el('span', { className: 'reader-switch-thumb', 'aria-hidden': 'true' })]
        ),
      ]),

      // Reset Footer
      el('div', { className: 'reader-panel-footer' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--ghost',
            id: 'btn-reader-reset-prefs',
            onClick: async () => {
              const wasBionic = getPrefs().bionicReading;
              if (settings) {
                await settings.set(SETTING_KEYS.READER_THEME, DEFAULT_READER_THEME);
                await settings.set(SETTING_KEYS.READER_FONT_SIZE, DEFAULT_READER_FONT_SIZE);
                await settings.set(SETTING_KEYS.READER_LINE_HEIGHT, DEFAULT_READER_LINE_HEIGHT);
                await settings.set(SETTING_KEYS.READER_FONT_FAMILY, DEFAULT_READER_FONT_FAMILY);
                await settings.set(SETTING_KEYS.READER_WIDTH, DEFAULT_READER_WIDTH);
                await settings.set(SETTING_KEYS.READER_BIONIC, DEFAULT_READER_BIONIC);
              }
              if (wasBionic !== DEFAULT_READER_BIONIC) {
                const snap = readerState.getState();
                applyReaderPresentation({ reanchorScroll: false });
                if (snap.status === 'ready' && !snap.showColdOpen && !snap.showEpisodeEnd) {
                  if (snap.mode === 'vn' && vnMode?.isMounted()) {
                    vnMode.update(snap);
                  } else if (snap.mode === 'listen' && listenMode?.isMounted()) {
                    listenMode.update(snap);
                  } else {
                    const anchorPid = snap.paragraphId;
                    if (anchorPid) suppressScrollTracking(500);
                    renderedEpisodeKey = '';
                    renderBodyFromState(snap, { skipInitialScroll: true });
                    if (anchorPid) {
                      window.requestAnimationFrame(() => {
                        if (mounted) scrollToParagraphId(anchorPid, 0, { behavior: 'auto' });
                      });
                    }
                  }
                }
              } else {
                applyReaderPresentation({ reanchorScroll: true });
              }
              refreshAppearancePanelDom();
              announce('Reading appearance reset to defaults.');
              showToast('Reading appearance reset');
            },
          },
          [createIcon('rotateCcw', 'icon icon--sm'), 'Reset Defaults']
        ),
        el('button', {
          type: 'button',
          className: 'btn btn--secondary',
          id: 'btn-appearance-done',
          textContent: 'Done',
          onClick: () => closeAppearancePanel({ restoreFocus: true }),
        }),
      ]),
    ];
  }

  function refreshAppearancePanelDom() {
    if (!appearanceBackdropEl) return;
    const panel = appearanceBackdropEl.querySelector('#reader-settings-panel');
    if (!panel) return;

    const activeId = document.activeElement instanceof HTMLElement ? document.activeElement.id : '';
    const prefs = getPrefs();
    appearanceBackdropEl.dataset.readerTheme = prefs.effectiveTheme;

    panel.replaceChildren(...buildAppearancePanelContents().filter(Boolean));

    if (activeId) {
      const nextTarget = panel.querySelector(`#${escapeAttrValue(activeId)}`);
      if (nextTarget instanceof HTMLElement && !nextTarget.hasAttribute('disabled')) {
        nextTarget.focus();
      }
    }
  }

  function openAppearancePanel(triggerEl) {
    closeFootnotePopover({ restoreFocus: false });
    navSheet?.closeIfModal({ restoreFocus: false });
    if (appearanceBackdropEl) {
      closeAppearancePanel({ restoreFocus: true });
      return;
    }

    appearanceTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : appearanceBtnEl;
    const prefs = getPrefs();

    const panel = el(
      'div',
      {
        className: 'reader-appearance-panel',
        id: 'reader-settings-panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'reader-appearance-title',
        onClick: (event) => event.stopPropagation(),
      },
      buildAppearancePanelContents()
    );

    appearanceBackdropEl = el(
      'div',
      {
        className: 'reader-popover-backdrop',
        id: 'reader-appearance-backdrop',
        dataset: { readerTheme: prefs.effectiveTheme },
        onClick: () => {
          closeAppearancePanel({ restoreFocus: true });
          announce('Closed reading appearance panel.');
        },
      },
      [panel]
    );

    document.body.appendChild(appearanceBackdropEl);
    if (appearanceBtnEl) {
      appearanceBtnEl.setAttribute('aria-expanded', 'true');
    }
    const closeBtn = panel.querySelector('#btn-close-appearance');
    if (closeBtn instanceof HTMLElement) {
      closeBtn.focus();
    }
    announce('Opened reading appearance panel.');
  }

  /* ------------------------------------------------------------------------
     Stage 4: Navigation Sheet Toggle, Jump to Current Spot & Manual Edits
     ------------------------------------------------------------------------ */
  function toggleNavigationSheet(triggerEl) {
    if (!navSheet) return;
    closeFootnotePopover({ restoreFocus: false });
    closeAppearancePanel({ restoreFocus: false });
    navSheet.open(triggerEl || navPillBtnEl);
  }

  function handleJumpToCurrentSpot() {
    if (!mounted) return;
    const snap = readerState.getState();
    if (snap.status !== 'ready' || !snap.activeEpisode) return;

    // Guardrail #3: suppress scroll-observer beat updates during programmatic scroll
    suppressScrollTracking(550);

    let currentSnap = snap;
    if (snap.showColdOpen) {
      currentSnap = readerState.dismissColdOpen();
    } else if (snap.showEpisodeEnd && snap.paragraphId) {
      currentSnap = readerState.setBeat(snap.paragraphId, {
        scrollOffset: 0,
        immediate: false,
        clearResumeHighlight: false,
      });
    }

    const targetPid = currentSnap.paragraphId;
    if (currentSnap.mode === 'scroll' && targetPid) {
      window.requestAnimationFrame(() => {
        if (!mounted) return;
        suppressScrollTracking(450);
        scrollToParagraphId(targetPid, 0, { behavior: 'auto' });
      });
    }

    const epNum = currentSnap.activeEpisodeIndex + 1;
    const beatNum = (currentSnap.paragraphIndex || 0) + 1;
    announce(
      `Jumped to current reading spot: ${currentSnap.activeChapter?.title || 'Chapter'}, Episode ${epNum}, Beat ${beatNum}.`
    );
  }

  async function handleManualEpisodeEdit(action, payload) {
    if (!episodeStore) {
      throw new Error('Virtual episode store is unavailable.');
    }

    // Guardrail #3: synchronously cancel TTS before mutating episode boundaries
    ttsController?.stop();

    const beforeSnap = readerState.getState();
    const wasEpisodeEnd = Boolean(beforeSnap.showEpisodeEnd);

    if (action === 'split') {
      await episodeStore.splitEpisode(
        payload.bookId,
        payload.episodeId,
        payload.splitBeforeParagraphId
      );
    } else if (action === 'merge') {
      await episodeStore.mergeAdjacentEpisodes(
        payload.bookId,
        payload.firstEpisodeId,
        payload.secondEpisodeId
      );
    } else if (action === 'reset') {
      await episodeStore.resetChapterEpisodes(payload.bookId, payload.chapterId);
    } else {
      return;
    }

    // Guardrail #3: suppress scroll tracking across re-anchor DOM rebuild & scroll restore
    suppressScrollTracking(600);

    let reanchored = await readerState.reanchorAfterEpisodeEdit();

    // Guardrail #2: clear any stale Episode Complete screen after boundary mutation
    if ((wasEpisodeEnd || reanchored.showEpisodeEnd) && reanchored.paragraphId) {
      reanchored = readerState.setBeat(reanchored.paragraphId, {
        scrollOffset: 0,
        immediate: true,
        clearResumeHighlight: true,
      });
    }

    // Force fresh episode DOM rebuild even when activeEpisode.id remained identical (e.g., Merge/Reset)
    renderedEpisodeKey = '';
    renderBodyFromState(reanchored);

    if (reanchored.mode === 'scroll' && !reanchored.showColdOpen && reanchored.paragraphId) {
      const anchorPid = reanchored.paragraphId;
      window.requestAnimationFrame(() => {
        if (!mounted) return;
        suppressScrollTracking(500);
        scrollToParagraphId(anchorPid, 0, { behavior: 'auto' });
      });
    }

    navSheet?.syncState(reanchored);
    onContextChange();

    const msgMap = {
      split: 'Episode split at your current beat — reading spot preserved.',
      merge: 'Merged with next episode — reading spot preserved.',
      reset: 'Chapter episodes reset — reading spot preserved.',
    };
    const toastMap = {
      split: 'Episode split at current beat',
      merge: 'Merged with next episode',
      reset: 'Chapter episodes reset',
    };
    announce(msgMap[action] || 'Virtual episodes updated.');
    showToast(toastMap[action] || 'Episodes updated');
  }

  /* ------------------------------------------------------------------------
     Reader Sticky Header (Back, Stage-4 Nav Pill, Mode Switcher, Aa)
     ------------------------------------------------------------------------ */
  function renderReaderHeader(snap) {
    if (!headerSlotEl) return;
    if (!snap || snap.status !== 'ready') {
      headerSlotEl.replaceChildren();
      renderedHeaderBookId = '';
      navPillBtnEl = null;
      navChapterEl = null;
      navMetaEl = null;
      progressFillEl = null;
      appearanceBtnEl = null;
      modeButtonsByMode.clear();
      return;
    }

    renderedHeaderBookId = snap.book?.id || '';
    modeButtonsByMode.clear();
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;
    const chapterTitle = snap.activeChapter?.title || snap.book?.title || 'Reading';

    navChapterEl = el('span', {
      className: 'reader-nav-chapter',
      id: 'reader-header-chapter',
      textContent: chapterTitle,
    });
    navMetaEl = el('span', {
      className: 'reader-nav-meta',
      id: 'reader-header-meta',
      textContent: `Episode ${epNum} of ${epTotal} · ${snap.percent}%`,
    });

    navPillBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'reader-nav-pill',
        id: 'btn-reader-nav-pill',
        'aria-expanded': String(Boolean(navSheet?.isOpen())),
        'aria-controls': 'reader-nav-sheet',
        'aria-label': `Open navigation sheet. Current location: ${chapterTitle}, Episode ${epNum} of ${epTotal}, ${snap.percent}% complete.`,
        title: 'Open Chapters, Episodes & Navigation Sheet',
        onClick: (event) => toggleNavigationSheet(event.currentTarget),
      },
      [
        el('span', { className: 'reader-nav-pill-icon', 'aria-hidden': 'true' }, [
          createIcon('listTree', 'icon icon--sm'),
        ]),
        el('span', { className: 'reader-nav-pill-copy' }, [navChapterEl, navMetaEl]),
      ]
    );

    const isCurrentBookmarked = Boolean(
      snap?.paragraphId && bookmarkedParagraphIds.has(snap.paragraphId)
    );
    bookmarkBtnEl = bookmarkStore
      ? el(
          'button',
          {
            type: 'button',
            className: `reader-bookmark-btn${
              isCurrentBookmarked ? ' reader-bookmark-btn--active' : ''
            }`,
            id: 'btn-reader-bookmark',
            'aria-pressed': String(isCurrentBookmarked),
            'aria-label': isCurrentBookmarked
              ? 'Edit bookmark or note on current beat'
              : 'Bookmark or note current beat',
            title: isCurrentBookmarked
              ? 'Edit bookmark or note on current beat'
              : 'Bookmark or note current beat',
            onClick: (event) => {
              // Guardrail #3: never stops or pauses active TTS playback
              openBookmarkDialog({ triggerEl: event.currentTarget });
            },
          },
          [createIcon(isCurrentBookmarked ? 'bookmarkFilled' : 'bookmarks', 'icon icon--sm')]
        )
      : null;

    appearanceBtnEl = el(
      'button',
      {
        type: 'button',
        className: 'reader-appearance-btn',
        id: 'btn-reader-appearance',
        'aria-label': 'Reading appearance and typography settings',
        'aria-expanded': String(Boolean(appearanceBackdropEl)),
        'aria-controls': 'reader-settings-panel',
        title: 'Reading appearance (theme, typography, Bionic Reading)',
        onClick: (event) => openAppearancePanel(event.currentTarget),
      },
      [
        el('span', { className: 'reader-appearance-aa', 'aria-hidden': 'true', textContent: 'Aa' }),
        createIcon('sliders', 'icon icon--sm'),
      ]
    );

    const modeDefs = [
      { id: 'scroll', label: 'Scroll', icon: 'scrollText', title: 'Continuous Scroll mode' },
      { id: 'vn', label: 'VN Box', icon: 'messageSquare', title: 'Visual Novel Box mode' },
      { id: 'listen', label: 'Listen', icon: 'headphones', title: 'Listen (Web Speech TTS) mode' },
    ];

    const modeSwitcher = el(
      'div',
      {
        className: 'reader-mode-switcher',
        id: 'reader-mode-switcher',
        role: 'group',
        'aria-label': 'Reading mode',
      },
      modeDefs.map((def) => {
        const btn = el(
          'button',
          {
            type: 'button',
            className: 'reader-mode-btn',
            id: `btn-mode-${def.id}`,
            'aria-pressed': String(snap.mode === def.id),
            'aria-label': def.title,
            title: def.title,
            onClick: async () => {
              const cur = readerState.getState();
              if (cur.mode === def.id) return;
              // Guardrail #3: synchronously cancel TTS before switching modes
              ttsController?.stop();
              await readerState.setMode(def.id);
              announce(`Switched to ${MODE_LABELS[def.id] || def.label} mode.`);
            },
          },
          [createIcon(def.icon, 'icon icon--sm'), el('span', { textContent: def.label })]
        );
        modeButtonsByMode.set(def.id, btn);
        return btn;
      })
    );

    const headerBar = el('div', { className: 'reader-header', id: 'reader-header' }, [
      el('div', { className: 'reader-header-primary' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'reader-back-btn',
            id: 'btn-reader-back',
            'aria-label': 'Return to Library',
            title: 'Return to Library',
            onClick: async () => {
              ttsController?.stop();
              await readerState.flushNow().catch(() => {});
              router.navigate('library');
            },
          },
          [
            createIcon('chevronLeft', 'icon icon--sm'),
            el('span', { className: 'reader-back-label', textContent: 'Library' }),
          ]
        ),
        navPillBtnEl,
      ]),
      el('div', { className: 'reader-header-controls' }, [
        modeSwitcher,
        bookmarkBtnEl,
        appearanceBtnEl,
      ]),
    ]);

    progressFillEl = el('span', { className: 'reader-progress-fill' });
    progressFillEl.style.setProperty('--reader-pct', `${snap.percent}%`);
    const progressTrack = el(
      'div',
      {
        className: 'reader-progress-track',
        role: 'progressbar',
        'aria-label': 'Volume reading progress',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(snap.percent),
      },
      [progressFillEl]
    );

    headerSlotEl.replaceChildren(headerBar, progressTrack);
  }

  /* ------------------------------------------------------------------------
     Episode Cold Open Card (Spoiler-Safe)
     ------------------------------------------------------------------------ */
  function buildColdOpenCard(snap) {
    const prefs = getPrefs();
    const ep = snap.activeEpisode;
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;
    const durationSec = estimateDurationSeconds(ep.wordCount || 0, prefs.wpm);
    const durationLabel = formatDurationLabel(durationSec);
    const coldOpen = ep.coldOpen || {};
    const illCount = Number.isInteger(ep.illustrationCount)
      ? ep.illustrationCount
      : Number.isInteger(coldOpen.upNext?.illustrationCount)
        ? coldOpen.upNext.illustrationCount
        : 0;

    const metaPills = [
      el('span', { className: 'cold-open-pill', id: 'cold-open-duration' }, [
        `~${durationLabel} at ${prefs.wpm} WPM`,
      ]),
      el('span', { className: 'cold-open-pill' }, [
        `${ep.wordCount || 0} words · ${ep.paragraphCount || snap.episodeParagraphs.length} beats`,
      ]),
    ];

    if (illCount > 0) {
      metaPills.push(
        el(
          'span',
          {
            className: 'cold-open-pill cold-open-pill--art',
            id: 'cold-open-illustration-count',
          },
          [
            createIcon('image', 'icon icon--sm'),
            illCount === 1
              ? '1 illustration in this episode'
              : `${illCount} illustrations in this episode`,
          ]
        )
      );
    }

    const prevText =
      typeof coldOpen.previously === 'string'
        ? coldOpen.previously.trim()
        : String(coldOpen.previously?.text || '').trim();
    const prevSourceTitle =
      coldOpen.previously && typeof coldOpen.previously === 'object'
        ? String(coldOpen.previously.sourceChapterTitle || '').trim()
        : '';

    const previouslyBlock = prevText
      ? el(
          'div',
          {
            className: 'cold-open-block cold-open-block--previously',
            id: 'cold-open-previously',
          },
          [
            el('span', {
              className: 'cold-open-label',
              textContent: prevSourceTitle ? `Previously · ${prevSourceTitle}` : 'Previously',
            }),
            el('p', { className: 'cold-open-quote', textContent: prevText }),
          ]
        )
      : null;

    const upNextLine =
      typeof coldOpen.upNext === 'string'
        ? coldOpen.upNext.trim()
        : String(coldOpen.upNext?.openingLine || '').trim();
    const upNextHeading =
      coldOpen.upNext && typeof coldOpen.upNext === 'object'
        ? String(coldOpen.upNext.sceneHeading || '').trim()
        : '';
    const upNextDisplayText =
      upNextLine ||
      (illCount > 0
        ? 'This episode features an illustration page.'
        : upNextHeading || '');

    const upNextBlock = upNextDisplayText
      ? el(
          'div',
          {
            className: 'cold-open-block cold-open-block--upnext',
            id: 'cold-open-upnext',
          },
          [
            el('span', {
              className: 'cold-open-label',
              textContent:
                upNextHeading && upNextHeading !== (snap.activeChapter?.title || '')
                  ? `Up Next · ${upNextHeading}`
                  : 'Up Next',
            }),
            el('p', { className: 'cold-open-quote', textContent: upNextDisplayText }),
          ]
        )
      : null;

    const actions = [
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--primary',
          id: 'btn-cold-open-begin',
          onClick: () => {
            readerState.dismissColdOpen();
            announce(`Reading Episode ${epNum}.`);
          },
        },
        [createIcon('bookOpen', 'icon icon--sm'), 'Begin Episode']
      ),
    ];

    if (snap.activeEpisodeIndex > 0) {
      const prevEp = snap.episodes[snap.activeEpisodeIndex - 1];
      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--secondary',
            id: 'btn-cold-open-prev',
            onClick: async () => {
              await readerState.goToEpisode(prevEp.id, { showColdOpen: false });
              window.scrollTo({ top: 0, behavior: 'auto' });
              announce(`Moved to Episode ${snap.activeEpisodeIndex}.`);
            },
          },
          [createIcon('chevronLeft', 'icon icon--sm'), 'Previous Episode']
        )
      );
    }

    return el(
      'section',
      {
        className: 'reader-cold-open',
        id: 'reader-cold-open',
        'aria-labelledby': 'cold-open-heading',
      },
      [
        el('div', { className: 'cold-open-header' }, [
          el('span', {
            className: 'cold-open-book',
            textContent: snap.book?.title || 'Untitled Volume',
          }),
          el('h1', {
            className: 'cold-open-title',
            id: 'cold-open-heading',
            textContent: `Episode ${epNum} of ${epTotal}`,
          }),
          el('p', {
            className: 'cold-open-chapter',
            textContent: snap.activeChapter?.title || ep.title || `Episode ${epNum}`,
          }),
          el('div', { className: 'cold-open-meta-row' }, metaPills),
        ]),
        previouslyBlock,
        upNextBlock,
        el('div', { className: 'cold-open-actions' }, actions),
      ]
    );
  }

  /* ------------------------------------------------------------------------
     Inline Illustration Beat Hydration (Read-Only, Revoked on Transition/Unmount)
     ------------------------------------------------------------------------ */
  function hydrateIllustrationFrame(frameEl, para, myRenderSeq) {
    const illId = para.illustrationId;
    if (!illId) {
      frameEl.replaceChildren(
        el('div', { className: 'reader-illustration-placeholder' }, [
          createIcon('image', 'icon'),
          el('span', { textContent: 'Illustration placeholder' }),
        ])
      );
      return;
    }

    if (!renderedIllustrationIds.includes(illId)) {
      renderedIllustrationIds.push(illId);
    }

    const renderReadyImg = (entry) => {
      const img = document.createElement('img');
      img.className = 'reader-illustration-img';
      img.src = entry.url;
      img.alt = entry.alt || para.text || 'Volume illustration';
      img.decoding = 'async';
      img.loading = 'lazy';
      img.dataset.illustrationId = illId;
      img.addEventListener(
        'error',
        () => {
          illustrationCache.markCorrupted(illId);
          if (frameEl.isConnected) {
            frameEl.replaceChildren(
              el('div', { className: 'reader-illustration-placeholder' }, [
                createIcon('image', 'icon'),
                el('span', { textContent: 'Illustration could not be decoded.' }),
              ])
            );
          }
        },
        { once: true }
      );
      frameEl.replaceChildren(img);
    };

    const peeked = illustrationCache.peek(illId);
    if (peeked) {
      if (peeked.status === 'ready' && peeked.url) {
        renderReadyImg(peeked);
      } else {
        frameEl.replaceChildren(
          el('div', { className: 'reader-illustration-placeholder' }, [
            createIcon('image', 'icon'),
            el('span', { textContent: 'Illustration unavailable.' }),
          ])
        );
      }
      return;
    }

    frameEl.replaceChildren(
      el('div', { className: 'reader-illustration-placeholder', role: 'status' }, [
        createIcon('image', 'icon'),
        el('span', { textContent: 'Loading illustration…' }),
      ])
    );

    illustrationCache
      .getIllustration(illId)
      .then((entry) => {
        if (!mounted || myRenderSeq !== articleRenderSeq || !frameEl.isConnected) return;
        if (entry && entry.status === 'ready' && entry.url) {
          renderReadyImg(entry);
        } else {
          frameEl.replaceChildren(
            el('div', { className: 'reader-illustration-placeholder' }, [
              createIcon('image', 'icon'),
              el('span', { textContent: 'Illustration unavailable.' }),
            ])
          );
        }
      })
      .catch(() => {
        if (!mounted || myRenderSeq !== articleRenderSeq || !frameEl.isConnected) return;
        frameEl.replaceChildren(
          el('div', { className: 'reader-illustration-placeholder' }, [
            createIcon('image', 'icon'),
            el('span', { textContent: 'Illustration unavailable.' }),
          ])
        );
      });
  }

  /* ------------------------------------------------------------------------
     Episode Complete Card (Guardrail #3 Final-Episode Completion Handling)
     ------------------------------------------------------------------------ */
  function buildEpisodeEndCard(snap, { showReviewBeat = false } = {}) {
    const prefs = getPrefs();
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;
    const isLastEpisode = snap.activeEpisodeIndex >= epTotal - 1;
    const isAlreadyCompleted =
      snap.completedEpisodeIds.includes(snap.activeEpisode.id) ||
      (isLastEpisode && snap.completedAt > 0);

    const actions = [];

    if (isLastEpisode) {
      // Guardrail #3: Final episode renders Back to Library & Read from Beginning (NO Next Episode CTA)
      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--primary',
            id: 'btn-episode-finish-library',
            onClick: async () => {
              ttsController?.stop();
              readerState.markCurrentEpisodeComplete();
              await readerState.flushNow({ force: true }).catch(() => {});
              announce(`Completed ${snap.book?.title || 'volume'}. Returning to Library.`);
              showToast('Volume completed — progress saved');
              router.navigate('library');
            },
          },
          [createIcon('checkCircle', 'icon icon--sm'), 'Back to Library']
        )
      );

      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--secondary',
            id: 'btn-episode-restart',
            onClick: async () => {
              ttsController?.stop();
              if (!isAlreadyCompleted) {
                readerState.markCurrentEpisodeComplete();
                await readerState.flushNow({ force: true }).catch(() => {});
              }
              const firstEp = snap.episodes[0];
              if (firstEp) {
                await readerState.goToEpisode(firstEp.id, { showColdOpen: true });
                window.scrollTo({ top: 0, behavior: 'auto' });
                announce('Restarted volume from Episode 1.');
              }
            },
          },
          [createIcon('rotateCcw', 'icon icon--sm'), 'Read from Beginning']
        )
      );
    } else {
      const nextEp = snap.episodes[snap.activeEpisodeIndex + 1];
      const nextSec = estimateDurationSeconds(nextEp.wordCount || 0, prefs.wpm);
      const nextLabel = formatDurationLabel(nextSec);

      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--primary',
            id: 'btn-episode-next',
            onClick: async () => {
              ttsController?.stop();
              readerState.markCurrentEpisodeComplete();
              await readerState.goToEpisode(nextEp.id, { showColdOpen: true });
              window.scrollTo({ top: 0, behavior: 'auto' });
              announce(`Advanced to Episode ${epNum + 1}.`);
            },
          },
          [`Next Episode (~${nextLabel})`, createIcon('chevronRight', 'icon icon--sm')]
        )
      );

      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--secondary',
            id: 'btn-episode-break',
            onClick: async () => {
              ttsController?.stop();
              await readerState.flushNow({ force: true }).catch(() => {});
              announce('Reading progress saved. Returning to Library.');
              showToast('Progress saved — take a break');
              router.navigate('library');
            },
          },
          ['Save & Take a Break']
        )
      );
    }

    if (showReviewBeat) {
      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--ghost',
            id: 'btn-episode-review-beat',
            onClick: () => {
              readerState.prevBeat();
              announce('Returned to episode.');
            },
          },
          [createIcon('chevronLeft', 'icon icon--sm'), 'Review Last Beat']
        )
      );
    }

    if (snap.activeEpisodeIndex > 0) {
      const prevEp = snap.episodes[snap.activeEpisodeIndex - 1];
      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--ghost',
            id: 'btn-episode-prev',
            onClick: async () => {
              ttsController?.stop();
              await readerState.goToEpisode(prevEp.id, { showColdOpen: false });
              window.scrollTo({ top: 0, behavior: 'auto' });
              announce(`Moved to Episode ${epNum - 1}.`);
            },
          },
          [createIcon('chevronLeft', 'icon icon--sm'), 'Previous Episode']
        )
      );
    }

    const titleText = isLastEpisode
      ? 'Volume Complete'
      : `Episode ${epNum} Complete`;
    const subtitleText = isLastEpisode
      ? `You’ve reached the final episode of “${snap.book?.title || 'this volume'}” (${epTotal} ${epTotal === 1 ? 'episode' : 'episodes'}). Select Back to Library to mark the volume 100% completed.`
      : `Episode ${epNum} of ${epTotal} · ${snap.percent}% of volume read.`;

    return el(
      'section',
      {
        className: isAlreadyCompleted
          ? 'reader-episode-end reader-episode-end--completed'
          : 'reader-episode-end',
        id: 'reader-episode-end',
        'aria-labelledby': 'episode-end-heading',
      },
      [
        el('div', { className: 'episode-end-header' }, [
          el('span', { className: 'episode-end-icon', 'aria-hidden': 'true' }, [
            createIcon('checkCircle', 'icon'),
          ]),
          el('div', { className: 'episode-end-copy' }, [
            el('h2', {
              className: 'episode-end-title',
              id: 'episode-end-heading',
              textContent: titleText,
            }),
            el('p', {
              className: 'episode-end-subtitle',
              textContent: subtitleText,
            }),
          ]),
        ]),
        el('div', { className: 'episode-end-actions' }, actions),
      ]
    );
  }

  /* ------------------------------------------------------------------------
     Mode B: Continuous Scroll Article Rendering
     ------------------------------------------------------------------------ */
  function buildScrollView(snap, myRenderSeq) {
    const prefs = getPrefs();
    const ep = snap.activeEpisode;
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;
    const durationLabel = formatDurationLabel(
      estimateDurationSeconds(ep.wordCount || 0, prefs.wpm)
    );
    const chapterFootnotes = Array.isArray(snap.activeChapter?.footnotes)
      ? snap.activeChapter.footnotes
      : [];

    const beatElements = [];

    for (let i = 0; i < snap.episodeParagraphs.length; i += 1) {
      const para = snap.episodeParagraphs[i];
      const isCurrent = para.id === snap.paragraphId;
      const isResumed = Boolean(snap.resumedParagraphId && para.id === snap.resumedParagraphId);

      const baseClasses = ['reader-beat'];
      if (isCurrent) baseClasses.push('reader-beat--active');
      if (isResumed) baseClasses.push('reader-beat--resumed');

      let node;
      if (para.type === 'hr') {
        baseClasses.push('reader-beat--hr');
        node = el(
          'div',
          {
            className: baseClasses.join(' '),
            dataset: { paragraphId: para.id, beatIndex: i },
          },
          [el('hr', { className: 'reader-scene-break' })]
        );
      } else if (para.type === 'illustration') {
        baseClasses.push('reader-beat--illustration');
        const frameEl = el('div', { className: 'reader-illustration-frame' });
        hydrateIllustrationFrame(frameEl, para, myRenderSeq);

        const captionText = String(para.text || '').trim();
        node = el(
          'figure',
          {
            className: baseClasses.join(' '),
            dataset: {
              paragraphId: para.id,
              beatIndex: i,
              illustrationId: para.illustrationId || '',
            },
          },
          [
            isResumed
              ? el('span', {
                  className: 'reader-resumed-badge',
                  id: 'reader-resumed-badge',
                  role: 'status',
                  textContent: 'Resumed here',
                })
              : null,
            frameEl,
            captionText
              ? el('figcaption', {
                  className: 'reader-illustration-caption',
                  textContent: captionText,
                })
              : null,
          ]
        );
      } else {
        let tag = 'p';
        if (para.type === 'heading') {
          tag = headingTagForLevel(para.headingLevel);
          baseClasses.push('reader-beat--heading');
        } else if (para.type === 'blockquote') {
          tag = 'blockquote';
          baseClasses.push('reader-beat--blockquote');
        } else if (para.type === 'footnote') {
          tag = 'aside';
          baseClasses.push('reader-beat--footnote');
        }

        node = el(tag, {
          className: baseClasses.join(' '),
          dataset: { paragraphId: para.id, beatIndex: i },
        });

        if (isResumed) {
          node.appendChild(
            el('span', {
              className: 'reader-resumed-badge',
              id: 'reader-resumed-badge',
              role: 'status',
              textContent: 'Resumed here',
            })
          );
        }

        const contentFragment = renderParagraphContent(para, {
          chapterFootnotes,
          bionicReading: prefs.bionicReading,
          onFootnoteClick: (fn, triggerBtn) => openFootnotePopover(fn, triggerBtn),
          onInternalLinkClick: (targetRef) => handleInternalLinkClick(targetRef),
        });
        node.appendChild(contentFragment);
      }

      node.addEventListener('click', (event) => {
        if (event.target instanceof Element && event.target.closest('button, a')) {
          return;
        }
        const selection = window.getSelection?.();
        if (selection && selection.toString().length > 0) return;
        readerState.setBeat(para.id, {
          scrollOffset: 0,
          immediate: false,
          clearResumeHighlight: para.id !== snap.resumedParagraphId,
        });
      });

      beatElements.push(node);
    }

    articleEl = el(
      'article',
      {
        className: 'reader-article',
        id: 'reader-scroll-article',
        'aria-label': `${snap.activeChapter?.title || 'Chapter'} — Episode ${epNum}`,
      },
      beatElements
    );

    return el('div', { className: 'reader-scroll-shell', id: 'reader-scroll-shell' }, [
      el('header', { className: 'reader-episode-banner' }, [
        el('span', {
          className: 'reader-episode-eyebrow',
          textContent: `${snap.book?.title || 'Untitled Volume'} · Episode ${epNum} of ${epTotal}`,
        }),
        el('h1', {
          className: 'reader-episode-heading',
          id: 'reader-episode-heading',
          tabindex: '-1',
          textContent: snap.activeChapter?.title || ep.title || `Episode ${epNum}`,
        }),
        el('span', {
          className: 'reader-episode-sub',
          textContent: `~${durationLabel} at ${prefs.wpm} WPM · ${ep.wordCount || 0} words`,
        }),
      ]),
      articleEl,
      buildEpisodeEndCard(snap),
    ]);
  }

  /* ------------------------------------------------------------------------
     Loading, Error & Empty / Quick-Start Picker States
     ------------------------------------------------------------------------ */
  function buildLoadingView() {
    return el(
      'section',
      {
        className: 'reader-empty-wrap',
        role: 'status',
        'aria-label': 'Loading volume',
      },
      [
        el('div', { className: 'empty-state' }, [
          el('div', { className: 'empty-state-icon' }, [createIcon('bookOpen', 'icon icon--lg')]),
          el('h1', { className: 'empty-state-title', textContent: 'Preparing volume…' }),
          el('p', {
            className: 'empty-state-body',
            textContent: 'Loading chapters, virtual episodes, and your saved reading position.',
          }),
        ]),
      ]
    );
  }

  function buildErrorView(error) {
    const message =
      error?.userMessage ||
      error?.message ||
      'This volume could not be opened from local IndexedDB storage.';
    return el('section', { className: 'reader-empty-wrap', role: 'alert' }, [
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-state-icon' }, [createIcon('warning', 'icon icon--lg')]),
        el('h1', { className: 'empty-state-title', textContent: 'Unable to open volume' }),
        el('p', { className: 'empty-state-body', textContent: message }),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--primary',
            id: 'btn-reader-error-library',
            onClick: () => router.navigate('library'),
          },
          [createIcon('library', 'icon icon--sm'), 'Return to Library']
        ),
      ]),
    ]);
  }

  function buildEmptyPickerView() {
    const prefs = getPrefs();
    const activeThemeLabel = THEME_LABELS[prefs.effectiveTheme] || prefs.effectiveTheme;

    const pickerListNode =
      pickerBooks.length > 0
        ? el('div', { className: 'reader-picker-list', id: 'reader-picker-list' }, [
            el('h2', {
              className: 'section-label',
              textContent: 'Choose a Volume from Your Shelf',
            }),
            ...pickerBooks.slice(0, 6).map((book) => {
              const pct = book?.reading?.percent;
              const hasPct = pct !== null && pct !== undefined && pct > 0;
              const subParts = [book.author || 'Unknown Author'];
              if (hasPct) subParts.push(`${Math.round(pct)}% read`);
              return el('div', { className: 'reader-picker-item' }, [
                el('div', { className: 'reader-picker-meta' }, [
                  el('span', {
                    className: 'reader-picker-title',
                    textContent: book.title || 'Untitled Volume',
                  }),
                  el('span', {
                    className: 'reader-picker-sub',
                    textContent: subParts.join(' · '),
                  }),
                ]),
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'btn btn--primary',
                    dataset: { pickerBookId: book.id },
                    onClick: () => router.navigate('reader', { param: book.id }),
                  },
                  [createIcon('bookOpen', 'icon icon--sm'), hasPct ? 'Continue' : 'Read']
                ),
              ]);
            }),
          ])
        : null;

    return el('section', { className: 'reader-empty-wrap', id: 'reader-empty-state' }, [
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-state-icon' }, [createIcon('reader', 'icon icon--lg')]),
        el('h1', { className: 'empty-state-title', textContent: 'No volume open' }),
        el('p', { className: 'empty-state-body' }, [
          emptyStateLoading
            ? 'Checking your local library for recently read volumes…'
            : pickerBooks.length > 0
              ? 'Select a volume below to start reading in Continuous Scroll mode, or browse your full bookshelf. Active theme: '
              : 'Import an EPUB in your Library to start reading offline with virtual episodes, typography controls, and exact-position resume. Active theme: ',
          !emptyStateLoading
            ? el('strong', { id: 'reader-theme-label', textContent: activeThemeLabel })
            : null,
          !emptyStateLoading ? '.' : null,
        ]),
        el(
          'button',
          {
            type: 'button',
            className: pickerBooks.length > 0 ? 'btn btn--secondary' : 'btn btn--primary',
            id: 'btn-reader-go-library',
            onClick: () => router.navigate('library'),
          },
          [createIcon('library', 'icon icon--sm'), 'Go to Library']
        ),
      ]),
      pickerListNode,
    ]);
  }

  /* ------------------------------------------------------------------------
     State -> DOM Rendering Orchestrator (Scroll / VN Box / Listen / Cold Open)
     ------------------------------------------------------------------------ */
  function teardownActiveModeViews({ keepIllustrations = false } = {}) {
    // Guardrail #3: synchronously cancel TTS & sleep timers on any mode/episode teardown
    ttsController?.stop();
    vnMode?.unmount();
    listenMode?.unmount();
    teardownScrollTracking();
    articleEl = null;
    bodySlotEl?.replaceChildren();
    if (!keepIllustrations) {
      revokePreviousEpisodeIllustrations();
      renderedEpisodeId = '';
    }
  }

  async function handleListenEpisodeComplete() {
    if (!mounted) return;
    const snap = readerState.getState();
    if (snap.status !== 'ready' || !snap.activeEpisode) return;

    const autoAdvance = Boolean(settings?.get?.(SETTING_KEYS.READER_AUTO_ADVANCE));
    const hasNextEp = snap.activeEpisodeIndex + 1 < snap.episodes.length;

    // Guardrail #1: persist episode/volume completion cleanly first
    readerState.markCurrentEpisodeComplete();

    if (autoAdvance && hasNextEp) {
      const nextEp = snap.episodes[snap.activeEpisodeIndex + 1];
      const nextSnap = await readerState.goToEpisode(nextEp.id, { showColdOpen: false });
      if (mounted && nextSnap.status === 'ready' && nextSnap.mode === 'listen') {
        ttsController?.play(0);
      }
      return;
    }

    announce(
      hasNextEp
        ? `Episode ${snap.activeEpisodeIndex + 1} narration complete.`
        : `Completed ${snap.book?.title || 'volume'}.`
    );
  }

  function renderBodyFromState(snap, { skipInitialScroll = false } = {}) {
    if (!mounted || !bodySlotEl) return;

    if (snap.status === 'loading') {
      closeFootnotePopover({ restoreFocus: false });
      navSheet?.close({ restoreFocus: false });
      teardownActiveModeViews({ keepIllustrations: false });
      renderedEpisodeKey = '';
      renderReaderHeader(snap);
      bodySlotEl.replaceChildren(buildLoadingView());
      onContextChange();
      return;
    }

    if (snap.status === 'error') {
      closeFootnotePopover({ restoreFocus: false });
      navSheet?.close({ restoreFocus: false });
      teardownActiveModeViews({ keepIllustrations: false });
      renderedEpisodeKey = '';
      renderReaderHeader(snap);
      bodySlotEl.replaceChildren(buildErrorView(snap.lastError));
      onContextChange();
      return;
    }

    if (snap.status !== 'ready' || !snap.book || !snap.activeEpisode) {
      closeFootnotePopover({ restoreFocus: false });
      navSheet?.close({ restoreFocus: false });
      teardownActiveModeViews({ keepIllustrations: false });
      renderedEpisodeKey = '';
      renderReaderHeader(snap);
      bodySlotEl.replaceChildren(buildEmptyPickerView());
      onContextChange();
      return;
    }

    const prefs = getPrefs();
    const viewKind = snap.showColdOpen
      ? 'cold'
      : snap.showEpisodeEnd && snap.mode !== 'scroll'
        ? 'end'
        : snap.mode;
    const nextKey = [
      snap.book.id,
      snap.activeEpisode.id,
      snap.activeEpisode.startParagraphId || '',
      snap.activeEpisode.endParagraphId || '',
      String(snap.episodeParagraphs?.length || 0),
      viewKind,
      prefs.bionicReading ? 'b1' : 'b0',
    ].join(':');

    if (!headerSlotEl.firstChild || renderedHeaderBookId !== snap.book.id) {
      renderReaderHeader(snap);
    } else {
      syncHeaderMetaDom(snap);
    }

    // Fast path: beat update within the same mounted view
    if (nextKey === renderedEpisodeKey) {
      if (viewKind === 'scroll' && articleEl) {
        syncActiveBeatDom(snap);
        syncHeaderMetaDom(snap);
        navSheet?.syncState(snap);
        onContextChange();
        return;
      }
      if (viewKind === 'vn' && vnMode?.isMounted()) {
        vnMode.update(snap);
        syncHeaderMetaDom(snap);
        navSheet?.syncState(snap);
        onContextChange();
        return;
      }
      if (viewKind === 'listen' && listenMode?.isMounted()) {
        listenMode.update(snap);
        syncHeaderMetaDom(snap);
        navSheet?.syncState(snap);
        onContextChange();
        return;
      }
    }

    // Transition: keep cached Blob URLs across same-episode mode switches; revoke on episode change
    const sameEpisode = renderedEpisodeId === snap.activeEpisode.id;
    closeFootnotePopover({ restoreFocus: false });
    teardownActiveModeViews({ keepIllustrations: sameEpisode });

    renderedEpisodeId = snap.activeEpisode.id;
    renderedEpisodeKey = nextKey;
    articleRenderSeq += 1;

    if (viewKind === 'cold') {
      bodySlotEl.replaceChildren(buildColdOpenCard(snap));
      window.scrollTo({ top: 0, behavior: 'auto' });
      navSheet?.syncState(snap);
      onContextChange();
      return;
    }

    if (viewKind === 'end') {
      const endShell = el('div', { className: 'reader-scroll-shell', id: 'reader-end-shell' }, [
        buildEpisodeEndCard(snap, { showReviewBeat: true }),
      ]);
      bodySlotEl.replaceChildren(endShell);
      window.scrollTo({ top: 0, behavior: 'auto' });
      navSheet?.syncState(snap);
      onContextChange();
      return;
    }

    if (viewKind === 'vn' && vnMode) {
      vnMode.mount(bodySlotEl, snap);
      window.scrollTo({ top: 0, behavior: 'auto' });
      navSheet?.syncState(snap);
      onContextChange();
      return;
    }

    if (viewKind === 'listen' && listenMode) {
      listenMode.mount(bodySlotEl, snap);
      window.scrollTo({ top: 0, behavior: 'auto' });
      navSheet?.syncState(snap);
      onContextChange();
      return;
    }

    // Default / Mode B: Continuous Scroll
    const scrollShell = buildScrollView(snap, articleRenderSeq);
    bodySlotEl.replaceChildren(scrollShell);
    setupScrollTracking();

    if (!skipInitialScroll) {
      if (snap.resumedMidEpisode && snap.resumedParagraphId) {
        // Auto-resume: suppress observer & restore exact saved beat + scrollOffset
        suppressScrollTracking(550);
        window.requestAnimationFrame(() => {
          if (!mounted) return;
          scrollToParagraphId(snap.resumedParagraphId, snap.scrollOffset, { behavior: 'auto' });
        });
      } else if (snap.paragraphIndex > 0 && snap.paragraphId) {
        suppressScrollTracking(450);
        window.requestAnimationFrame(() => {
          if (!mounted) return;
          scrollToParagraphId(snap.paragraphId, 0, { behavior: 'auto' });
        });
      } else {
        suppressScrollTracking(250);
        window.scrollTo({ top: 0, behavior: 'auto' });
      }
    }

    navSheet?.syncState(snap);
    onContextChange();
  }

  /**
   * Guardrail #3: Synchronously stop TTS when jumping to a bookmark or unlocked
   * illustration scene from the Navigation Sheet, then land on exact `paragraphId`.
   */
  async function handleJumpToAnchor(anchor) {
    if (!mounted || !anchor) return;
    ttsController?.stop();
    suppressScrollTracking(550);
    const nextSnap = await readerState.goToAnchor(anchor);
    if (!mounted || !nextSnap || nextSnap.status !== 'ready') return;
    if (nextSnap.mode === 'scroll' && nextSnap.paragraphId) {
      suppressScrollTracking(550);
      window.requestAnimationFrame(() => {
        if (!mounted) return;
        scrollToParagraphId(nextSnap.paragraphId, 0, { behavior: 'auto' });
      });
    }
    announce('Jumped to saved scene.');
  }

  async function resolveAndOpen(bookIdParam, { anchor = null } = {}) {
    const mySeq = ++mountSeq;
    const targetParam = typeof bookIdParam === 'string' && bookIdParam.trim() ? bookIdParam.trim() : null;

    // Guardrail #3: synchronously stop any active narration when switching books or jumping anchors
    ttsController?.stop();

    if (targetParam) {
      const cur = readerState.getState();
      if (cur.status === 'ready' && cur.book?.id === targetParam && !anchor) {
        refreshBookAnnotations(targetParam);
        renderBodyFromState(cur);
        return;
      }
      try {
        await readerState.openBook(targetParam, anchor ? { anchor } : undefined);
        if (!mounted || mySeq !== mountSeq) return;
        refreshBookAnnotations(targetParam, { force: true });
      } catch (err) {
        if (!mounted || mySeq !== mountSeq) return;
        renderReaderHeader(null);
        bodySlotEl?.replaceChildren(buildErrorView(err));
      }
      return;
    }

    // Plain #/reader without param: auto-resume most recently read book if available
    emptyStateLoading = true;
    pickerBooks = [];
    renderBodyFromState(readerState.getState());

    let recentId = null;
    try {
      recentId = await readerState.getMostRecentBookId();
    } catch {
      recentId = null;
    }
    if (!mounted || mySeq !== mountSeq) return;

    if (recentId) {
      emptyStateLoading = false;
      try {
        await readerState.openBook(recentId);
        if (!mounted || mySeq !== mountSeq) return;
        refreshBookAnnotations(recentId, { force: true });
        return;
      } catch {
        if (!mounted || mySeq !== mountSeq) return;
      }
    }

    // No recent reading progress: load imported books for an honest Quick-Pick state
    try {
      if (libraryStore && !db.isDegraded?.()) {
        const res = await libraryStore.loadLibrary();
        if (!mounted || mySeq !== mountSeq) return;
        pickerBooks = Array.isArray(res?.items) ? res.items : [];
      }
    } catch {
      pickerBooks = [];
    }

    if (!mounted || mySeq !== mountSeq) return;
    emptyStateLoading = false;
    renderBodyFromState(readerState.getState());
  }

  function handlePageHideCleanup() {
    ttsController?.stop();
    closeBookmarkDialog({ restoreFocus: false });
    navSheet?.closeUnlockDialog({ restoreFocus: false });
  }

  /* ------------------------------------------------------------------------
     Public Lifecycle API
     ------------------------------------------------------------------------ */
  function mount(container, bookIdParam = null, { anchor = null } = {}) {
    if (!container) return;
    if (mounted) {
      updateParam(bookIdParam, { anchor });
      return;
    }

    mounted = true;
    containerEl = container;
    renderedEpisodeId = '';
    renderedEpisodeKey = '';

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHideCleanup);
    }

    ttsController = createTtsController({
      initialRate: settings?.get?.(SETTING_KEYS.READER_TTS_RATE) ?? DEFAULT_TTS_RATE,
      initialVoiceUri:
        settings?.get?.(SETTING_KEYS.READER_TTS_VOICE_URI) ?? DEFAULT_TTS_VOICE_URI,
      onStateChange: (ttsSnap) => {
        listenMode?.onTtsStateChange(ttsSnap);
      },
      onBeatStart: (_idx, para) => {
        if (!mounted || !para?.id) return;
        const cur = readerState.getState();
        if (cur.status === 'ready' && cur.paragraphId !== para.id) {
          readerState.setBeat(para.id, {
            scrollOffset: 0,
            immediate: false,
            clearResumeHighlight: para.id !== cur.resumedParagraphId,
          });
        }
      },
      onEpisodeComplete: () => {
        handleListenEpisodeComplete();
      },
      onSleepTimerExpired: () => {
        readerState.flushNow({ force: true }).catch(() => {});
        announce('Sleep timer ended — narration stopped and reading position saved.');
        showToast('Sleep timer ended — position saved');
      },
    });

    vnMode = createVnMode({
      readerState,
      illustrationCache,
      getPrefs,
      onTrackIllustrationId: trackIllustrationId,
      onIllustrationReached: (illId) => unlockIllustrationFromReading(illId),
      onOpenBookmark: (trigger) => openBookmarkDialog({ triggerEl: trigger }),
      isParagraphBookmarked,
      onFootnoteClick: (fn, triggerBtn) => openFootnotePopover(fn, triggerBtn),
      onInternalLinkClick: (targetRef) => handleInternalLinkClick(targetRef),
      isOverlayOpen,
      announce,
    });

    listenMode = createListenMode({
      readerState,
      ttsController,
      settings,
      illustrationCache,
      getPrefs,
      onTrackIllustrationId: trackIllustrationId,
      onIllustrationReached: (illId) => unlockIllustrationFromReading(illId),
      onOpenBookmark: (trigger) => openBookmarkDialog({ triggerEl: trigger }),
      isParagraphBookmarked,
      onFootnoteClick: (fn, triggerBtn) => openFootnotePopover(fn, triggerBtn),
      onInternalLinkClick: (targetRef) => handleInternalLinkClick(targetRef),
      onCompleteEpisode: () => handleListenEpisodeComplete(),
      isOverlayOpen,
      announce,
      showToast,
    });

    navSheet = createNavigationSheet({
      db,
      viewport,
      episodeStore,
      bookmarkStore,
      illustrationStore,
      getReaderState: () => readerState.getState(),
      getPrefs,
      getDesktopSlot: () => navSideSlotEl,
      getWorkspaceEl: () => workspaceEl,
      onSelectEpisode: async (episodeId) => {
        ttsController?.stop();
        await readerState.goToEpisode(episodeId, { showColdOpen: true });
        announce('Jumped to selected episode.');
      },
      onJumpToCurrentSpot: () => handleJumpToCurrentSpot(),
      onJumpToAnchor: (targetAnchor) => handleJumpToAnchor(targetAnchor),
      onOpenBookmarkDialog: (opts) => openBookmarkDialog(opts),
      onManualEpisodeEdit: (action, payload) => handleManualEpisodeEdit(action, payload),
      onOpenChange: ({ open, presentation }) => {
        if (navPillBtnEl) {
          navPillBtnEl.setAttribute('aria-expanded', String(open));
        }
        suppressScrollTracking(450);
        if (open && presentation === 'docked') {
          onRequestCloseShellContext?.();
        }
      },
      announce,
      showToast,
    });

    headerSlotEl = el('div', { className: 'reader-header-slot' });
    bodySlotEl = el('div', { className: 'reader-body-slot' });
    navSideSlotEl = el('div', { className: 'reader-nav-side-slot', id: 'reader-nav-side-slot' });
    workspaceEl = el('div', { className: 'reader-workspace', id: 'reader-workspace' }, [
      bodySlotEl,
      navSideSlotEl,
    ]);
    stageEl = el(
      'section',
      {
        className: 'reader-stage',
        id: 'reader-stage',
        'aria-label': 'Book reader',
      },
      [headerSlotEl, workspaceEl]
    );

    container.replaceChildren(stageEl);
    applyReaderPresentation({ reanchorScroll: false });
    readerState.attachLifecycleFlush();

    if (events) {
      unsubscribeState = events.on('reader:state', ({ reason, state: nextSnap }) => {
        if (!mounted) return;
        if (nextSnap?.status === 'ready' && nextSnap.book?.id && nextSnap.book.id !== annotationsBookId) {
          refreshBookAnnotations(nextSnap.book.id, { force: true });
        }
        if (reason === 'beat') {
          const canFastUpdate =
            !nextSnap.showColdOpen &&
            !nextSnap.showEpisodeEnd &&
            ((nextSnap.mode === 'vn' && vnMode?.isMounted()) ||
              (nextSnap.mode === 'listen' && listenMode?.isMounted()) ||
              (nextSnap.mode === 'scroll' && Boolean(articleEl)));
          if (canFastUpdate) {
            if (nextSnap.mode === 'vn') {
              vnMode.update(nextSnap);
            } else if (nextSnap.mode === 'listen') {
              listenMode.update(nextSnap);
            } else {
              syncActiveBeatDom(nextSnap);
            }
            syncHeaderMetaDom(nextSnap);
            navSheet?.syncState(nextSnap);
            onContextChange();
            return;
          }
        }
        renderBodyFromState(nextSnap);
        if (reason === 'dismiss-cold-open') {
          const heading = bodySlotEl?.querySelector('#reader-episode-heading');
          if (heading instanceof HTMLElement) {
            heading.focus({ preventScroll: true });
          }
          // Refinement #1: If the reader explicitly dismissed Cold Open directly onto
          // an illustration beat (e.g. a 1-beat Color Frontispiece in Scroll mode),
          // unlock that active beat's illustration without unlocking lower beats.
          if (nextSnap?.status === 'ready' && nextSnap.mode === 'scroll' && !nextSnap.showColdOpen) {
            const activePara =
              nextSnap.episodeParagraphs[nextSnap.paragraphIndex] ||
              nextSnap.episodeParagraphs[0];
            if (activePara?.type === 'illustration' && activePara.illustrationId) {
              unlockIllustrationFromReading(activePara.illustrationId);
            }
          }
        }
      });

      unsubscribeBookmarks = events.on('bookmarks:changed', (payload) => {
        if (!mounted) return;
        const curBookId = readerState.getState()?.book?.id;
        if (curBookId && (!payload?.bookId || payload.bookId === curBookId)) {
          refreshBookAnnotations(curBookId, { force: true });
          navSheet?.refreshBookmarks();
        }
      });

      unsubscribeIllustrations = events.on('illustrations:updated', (payload) => {
        if (!mounted) return;
        const curBookId = readerState.getState()?.book?.id;
        if (curBookId && (!payload?.bookId || payload.bookId === curBookId)) {
          refreshBookAnnotations(curBookId, { force: true });
          navSheet?.refreshIllustrations();
        }
      });
    }

    resolveAndOpen(bookIdParam, { anchor });
  }

  function updateParam(bookIdParam = null, { anchor = null } = {}) {
    if (!mounted) return;
    resolveAndOpen(bookIdParam, { anchor });
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    mountSeq += 1;
    articleRenderSeq += 1;

    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHideCleanup);
    }

    closeBookmarkDialog({ restoreFocus: false });
    closeFootnotePopover({ restoreFocus: false });
    closeAppearancePanel({ restoreFocus: false });

    // Guardrail #1: unconditionally release Navigation Sheet scroll lock, unlock dialog, backdrop & listeners
    navSheet?.destroy();
    navSheet = null;

    // Guardrail #3: synchronously cancel TTS, clear sleep timers, remove voiceschanged & sub-modes
    ttsController?.destroy();
    ttsController = null;
    vnMode?.unmount();
    vnMode = null;
    listenMode?.unmount();
    listenMode = null;
    teardownScrollTracking();

    if (unsubscribeState) {
      unsubscribeState();
      unsubscribeState = null;
    }
    if (unsubscribeBookmarks) {
      unsubscribeBookmarks();
      unsubscribeBookmarks = null;
    }
    if (unsubscribeIllustrations) {
      unsubscribeIllustrations();
      unsubscribeIllustrations = null;
    }

    readerState.detachLifecycleFlush();

    // Detach DOM FIRST so zero live <img> references exist before revoking Blob URLs
    if (stageEl && stageEl.parentNode) {
      stageEl.parentNode.removeChild(stageEl);
    }
    stageEl = null;
    headerSlotEl = null;
    workspaceEl = null;
    bodySlotEl = null;
    navSideSlotEl = null;
    articleEl = null;
    containerEl = null;
    navPillBtnEl = null;
    navChapterEl = null;
    navMetaEl = null;
    progressFillEl = null;
    bookmarkBtnEl = null;
    appearanceBtnEl = null;
    modeButtonsByMode.clear();
    renderedHeaderBookId = '';
    renderedEpisodeId = '';
    renderedEpisodeKey = '';
    renderedIllustrationIds = [];
    annotationsBookId = '';
    bookmarkedParagraphIds.clear();
    unlockedInSessionIds.clear();
    bookBookmarkCount = 0;
    bookIllustrationTotal = 0;
    bookIllustrationUnlocked = 0;

    // Restore global theme canvas on #main-content
    if (mainEl) {
      delete mainEl.dataset.readerTheme;
    }

    illustrationCache.revokeAll();
    readerState.closeBook().catch(() => {});
  }

  function handleEscape() {
    if (!mounted) return false;
    // Escape priority: Unlock-All Alert -> Bookmark Dialog -> Footnote -> Appearance -> NavSheet -> Shell
    if (navSheet?.closeUnlockDialog({ restoreFocus: true })) {
      announce('Cancelled unlocking illustrations.');
      return true;
    }
    if (closeBookmarkDialog({ restoreFocus: true })) {
      announce('Closed bookmark dialog.');
      return true;
    }
    if (closeFootnotePopover({ restoreFocus: true })) {
      announce('Closed translator note.');
      return true;
    }
    if (closeAppearancePanel({ restoreFocus: true })) {
      announce('Closed reading appearance panel.');
      return true;
    }
    if (navSheet?.close({ restoreFocus: true })) {
      announce('Closed navigation sheet.');
      return true;
    }
    return false;
  }

  function onGlobalThemeChange() {
    if (!mounted) return;
    applyReaderPresentation({ reanchorScroll: false });
    if (appearanceBackdropEl) {
      refreshAppearancePanelDom();
    }
  }

  function onViewportChange() {
    if (!mounted) return;
    navSheet?.syncViewport();
  }

  function closeDesktopNavPanel({ restoreFocus = false } = {}) {
    if (!mounted) return false;
    return Boolean(navSheet?.closeIfDocked({ restoreFocus }));
  }

  function getContextInfo() {
    const prefs = getPrefs();
    const snap = readerState.getState();
    if (snap.status !== 'ready' || !snap.book || !snap.activeEpisode) {
      return {
        hasBook: false,
        effectiveTheme: THEME_LABELS[prefs.effectiveTheme] || prefs.effectiveTheme,
        wpm: prefs.wpm,
      };
    }
    return {
      hasBook: true,
      bookTitle: snap.book.title || 'Untitled Volume',
      chapterTitle: snap.activeChapter?.title || 'Chapter',
      episodeLabel: `Episode ${snap.activeEpisodeIndex + 1} of ${snap.episodes.length}`,
      percent: snap.percent,
      mode: MODE_LABELS[snap.mode] || 'Continuous Scroll',
      bookmarkCount: bookBookmarkCount,
      illustrationTotal: bookIllustrationTotal,
      illustrationUnlocked: bookIllustrationUnlocked,
      effectiveTheme: THEME_LABELS[prefs.effectiveTheme] || prefs.effectiveTheme,
      wpm: prefs.wpm,
      bionic: prefs.bionicReading,
    };
  }

  return Object.freeze({
    mount,
    updateParam,
    unmount,
    handleEscape,
    onGlobalThemeChange,
    onViewportChange,
    closeDesktopNavPanel,
    getContextInfo,
    isMounted: () => mounted,
  });
}
