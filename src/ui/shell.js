/**
 * Responsive Application Shell Controller (Phase 2)
 *
 * Responsibilities:
 * - Synchronize navigation across Phone bottom bar, Tablet left rail, and Desktop sidebar.
 * - Manage collapsible Desktop sidebar and toggleable Desktop right contextual panel.
 * - Handle keyboard shortcuts (Alt+1..5, Escape) and accessible live announcements.
 * - Persist theme selection via IndexedDB (`settings` store), clearly distinguishing
 *   persistent IndexedDB storage from temporary in-memory fallback with explicit user warnings.
 * - Surface live IndexedDB diagnostics, persistent storage requests, and quota monitoring in Settings.
 */

import { createIcon } from './icons.js';
import {
  SETTING_KEYS,
  DEFAULT_READING_WPM,
  MIN_READING_WPM,
  MAX_READING_WPM,
  DEFAULT_EPISODE_TARGET_WORDS,
  MIN_EPISODE_TARGET_WORDS,
  MAX_EPISODE_TARGET_WORDS,
  EPISODE_LENGTH_PRESETS,
  validateSettingValue,
} from '../db/settings-store.js';
import {
  estimateDurationSeconds,
  formatDurationLabel,
} from '../episodes/duration.js';
import { formatBytes } from '../db/quota.js';
import { ALL_STORE_NAMES } from '../db/schema.js';
import { createLibraryView } from '../library/library-view.js';
import { createBookDetailModal } from '../library/book-detail-modal.js';
import { createReaderView } from '../reader/reader-view.js';
import { createBookmarksView } from '../bookmarks/bookmarks-view.js';
import { createGalleryView } from '../illustrations/gallery-view.js';
import { isAnyLightboxOpen, closeActiveLightbox } from '../illustrations/lightbox.js';
import { createBackupPanel } from '../backup/backup-panel.js';
import { getRuntimeLabel } from '../core/native-bridge.js';
import { APP_VERSION, checkForAppUpdate } from '../core/update-checker.js';

export const THEMES = Object.freeze([
  Object.freeze({
    id: 'midnight',
    label: 'Midnight',
    themeColor: '#0f131a',
    description: 'Default deep ink-slate canvas tuned for low-glare reading.',
  }),
  Object.freeze({
    id: 'dusk',
    label: 'Dusk',
    themeColor: '#1d222b',
    description: 'Soft twilight slate with balanced contrast for evening sessions.',
  }),
  Object.freeze({
    id: 'sepia',
    label: 'Sepia',
    themeColor: '#f3ebd8',
    description: 'Warm archival book paper with rich umber ink.',
  }),
  Object.freeze({
    id: 'paper',
    label: 'Paper',
    themeColor: '#f9f7f2',
    description: 'Crisp editorial ivory for bright daytime reading.',
  }),
]);

const THEME_MAP = new Map(THEMES.map((theme) => [theme.id, theme]));
export const DEFAULT_THEME_ID = 'midnight';

const ROUTE_CONTEXT_NOTES = Object.freeze({
  library: {
    heading: 'Shelf Context',
    summary:
      'Live overview of your local IndexedDB bookshelf, series groupings, and reading status counts alongside keyboard shortcuts.',
  },
  reader: {
    heading: 'Reader Context',
    summary:
      'Live overview of your active reading session, virtual episode progress, and typography settings. Use the Reader header pill to open Chapters, Episodes, and manual episode controls.',
  },
  bookmarks: {
    heading: 'Bookmarks Overview',
    summary:
      'Live summary of your saved bookmarks, pinned quotes, and scene notes across every volume. All entries stay anchored to exact paragraph IDs across episode edits.',
  },
  gallery: {
    heading: 'Gallery Inspector',
    summary:
      'Live spoiler-safe artwork unlock progress across your library. Unlocked illustrations open in the accessible Lightbox and jump straight back to their anchored scenes.',
  },
  settings: {
    heading: 'Backup & Runtime',
    summary:
      'Live user-data snapshot, offline IndexedDB storage quota, JSON backup & restore status, and keyboard shortcuts.',
  },
});

const PERSISTENCE_LABELS = Object.freeze({
  granted: 'Granted (protected)',
  'not-granted': 'Not granted (best-effort)',
  unsupported: 'Unsupported by browser',
  unknown: 'Checking…',
});

/**
 * Small safe DOM builder helper. Uses textContent for strings; never uses innerHTML.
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

export function createAppShell({
  events,
  router,
  viewport,
  pwa,
  db = null,
  settings = null,
  quota = null,
  epubImporter = null,
  episodeStore = null,
  coverCache = null,
  libraryStore = null,
  bookmarkStore = null,
  illustrationStore = null,
  backupStore = null,
  readerState = null,
}) {
  let activeThemeId = DEFAULT_THEME_ID;
  let sidebarCollapsed = false;
  let contextOpen = false;
  let toastTimer = null;
  let quotaExceededNotice = null;
  let readerView = null;
  let backupPanel = null;
  /** @type {{ bookId: string, anchor: { chapterId?: string | null, paragraphId?: string | null } } | null} */
  let pendingReaderAnchor = null;
  /** @type {{ controller: AbortController, fileName: string, stage: string, percent: number, message: string } | null} */
  let importJob = null;
  /** @type {{ kind: 'success' | 'error' | 'warning', message: string } | null} */
  let importFeedback = null;
  /** @type {{ checking: boolean, result: Awaited<ReturnType<typeof checkForAppUpdate>> | null }} */
  let updateCheckState = { checking: false, result: null };

  // Shell DOM references
  const appShell = document.getElementById('app-shell');
  const skipLink = document.getElementById('skip-to-main');
  const mainEl = document.getElementById('main-content');
  const viewRoot = document.getElementById('view-root');
  const bannerSlot = document.getElementById('shell-banner-slot');
  const topbarTitle = document.getElementById('topbar-route-title');
  const sidebarBrandIcon = document.getElementById('sidebar-brand-icon');
  const topbarBrandIcon = document.getElementById('topbar-brand-icon');
  const sidebarNavList = document.getElementById('sidebar-nav-list');
  const bottomNavList = document.getElementById('bottom-nav-list');
  const btnCollapseSidebar = document.getElementById('btn-collapse-sidebar');
  const btnCycleTheme = document.getElementById('btn-cycle-theme');
  const btnToggleContext = document.getElementById('btn-toggle-context');
  const btnCloseContext = document.getElementById('btn-close-context');
  const contextPanel = document.getElementById('context-panel');
  const contextPanelTitle = document.getElementById('context-panel-title');
  const contextPanelBody = document.getElementById('context-panel-body');
  const liveStatus = document.getElementById('aria-live-status');
  const toastRegion = document.getElementById('toast-region');
  const metaThemeColor = document.getElementById('meta-theme-color');
  const connectivityPills = [
    document.getElementById('sidebar-connectivity-pill'),
    document.getElementById('topbar-connectivity-pill'),
  ].filter(Boolean);

  /** @type {Map<string, HTMLAnchorElement[]>} */
  const navLinksByRoute = new Map();

  function isSettingsPersistent() {
    return Boolean(settings && settings.isPersistent());
  }

  function getStorageSummaryLabel() {
    if (!db || !settings) return 'In-memory (no DB)';
    const dbState = db.getState();
    if (dbState.degraded || !settings.isPersistent()) {
      return 'In-memory fallback (temporary)';
    }
    if (dbState.blocked) {
      return `ln-shelf-db v${dbState.version} (blocked)`;
    }
    return `IndexedDB v${dbState.version} (persistent)`;
  }

  function getThemeStateText(themeId = activeThemeId) {
    if (isSettingsPersistent()) {
      return `${themeId} (IndexedDB)`;
    }
    return `${themeId} (temporary in-memory)`;
  }

  function announce(message) {
    if (!liveStatus) return;
    liveStatus.textContent = '';
    window.requestAnimationFrame(() => {
      liveStatus.textContent = message;
    });
  }

  function showToast(message) {
    if (!toastRegion) return;
    toastRegion.replaceChildren(
      el('div', { className: 'toast', role: 'status', textContent: message })
    );
    if (toastTimer) {
      window.clearTimeout(toastTimer);
    }
    toastTimer = window.setTimeout(() => {
      toastRegion.replaceChildren();
      toastTimer = null;
    }, 3000);
  }

  function applyThemeToDom(themeId) {
    const theme = THEME_MAP.get(themeId) || THEME_MAP.get(DEFAULT_THEME_ID);
    activeThemeId = theme.id;
    document.documentElement.dataset.theme = theme.id;

    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', theme.themeColor);
    }

    if (btnCycleTheme) {
      btnCycleTheme.replaceChildren(
        createIcon('theme', 'icon'),
        el('span', { className: 'theme-quick-label', textContent: theme.label })
      );
      btnCycleTheme.setAttribute('aria-label', `Switch theme (current: ${theme.label})`);
      btnCycleTheme.setAttribute('title', `Theme: ${theme.label} — click to cycle`);
    }

    for (const btn of document.querySelectorAll('[data-theme-choice]')) {
      const isSelected = btn.getAttribute('data-theme-choice') === theme.id;
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    const settingsThemeVal = document.getElementById('settings-theme-state-val');
    if (settingsThemeVal) {
      settingsThemeVal.textContent = getThemeStateText(theme.id);
    }

    const readerThemeLabel = document.getElementById('reader-theme-label');
    if (readerThemeLabel && !readerView?.isMounted()) {
      readerThemeLabel.textContent = theme.label;
    }

    readerView?.onGlobalThemeChange();
    renderContextPanel();
    return theme;
  }

  async function setTheme(themeId, { silent = false } = {}) {
    const theme = applyThemeToDom(themeId);

    if (silent) {
      events.emit('theme:change', { theme, persisted: isSettingsPersistent() });
      return;
    }

    let persisted = false;
    if (settings) {
      const result = await settings.set(SETTING_KEYS.THEME, theme.id);
      persisted = Boolean(result.persisted);
      const settingsThemeVal = document.getElementById('settings-theme-state-val');
      if (settingsThemeVal) {
        settingsThemeVal.textContent = getThemeStateText(theme.id);
      }
      if (persisted) {
        quota?.refresh();
      } else {
        renderBanners();
      }
    }

    if (persisted) {
      announce(`Theme saved as ${theme.label}.`);
      showToast(`Theme saved: ${theme.label}`);
    } else {
      announce(
        `Theme switched to ${theme.label} temporarily. Storage is unavailable and changes will not survive a reload.`
      );
      showToast(`Theme: ${theme.label} (temporary — will not survive reload)`);
    }

    events.emit('theme:change', { theme, persisted });
  }

  function cycleTheme() {
    const index = THEMES.findIndex((t) => t.id === activeThemeId);
    const next = THEMES[(index + 1) % THEMES.length];
    setTheme(next.id);
  }

  function setSidebarCollapsed(nextCollapsed) {
    sidebarCollapsed = Boolean(nextCollapsed);
    appShell.dataset.sidebarCollapsed = String(sidebarCollapsed);
    if (btnCollapseSidebar) {
      btnCollapseSidebar.setAttribute('aria-expanded', String(!sidebarCollapsed));
      const label = sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar';
      btnCollapseSidebar.setAttribute('aria-label', label);
      btnCollapseSidebar.setAttribute('title', label);
      btnCollapseSidebar.replaceChildren(
        createIcon(sidebarCollapsed ? 'panelLeftOpen' : 'panelLeftClose', 'icon')
      );
    }
    announce(sidebarCollapsed ? 'Sidebar collapsed.' : 'Sidebar expanded.');
  }

  function setContextOpen(nextOpen, { returnFocus = false } = {}) {
    contextOpen = Boolean(nextOpen);
    const isDesktop = viewport.getState().tier === 'desktop';
    const effectiveOpen = contextOpen && isDesktop;
    if (effectiveOpen) {
      readerView?.closeDesktopNavPanel?.({ restoreFocus: false });
    }
    appShell.dataset.contextOpen = String(effectiveOpen);

    if (btnToggleContext) {
      btnToggleContext.setAttribute('aria-expanded', String(effectiveOpen));
    }
    if (contextPanel) {
      contextPanel.setAttribute('aria-hidden', String(!effectiveOpen));
    }
    if (returnFocus && !effectiveOpen && btnToggleContext && isDesktop) {
      btnToggleContext.focus();
    }
  }

  function rerenderSettingsPreservingFocus() {
    if (router.getCurrentRouteId() !== 'settings') return;
    if (backupPanel?.isModalOpen()) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement &&
      active.closest('#card-reading-pace')
    ) {
      return;
    }
    const focusedId = active instanceof HTMLElement ? active.id : '';
    renderCurrentRoute();
    if (focusedId) {
      const target = document.getElementById(focusedId);
      if (target && !target.hasAttribute('disabled')) {
        target.focus();
      }
    }
  }

  function updateConnectivityIndicators() {
    const pwaState = pwa.getState();
    const isOnline = pwaState.online;

    for (const pill of connectivityPills) {
      pill.classList.toggle('status-pill--online', isOnline);
      pill.classList.toggle('status-pill--offline', !isOnline);
      const textEl = pill.querySelector('.status-text');
      if (textEl) {
        textEl.textContent = isOnline ? 'Online' : 'Offline';
      }
      pill.setAttribute(
        'aria-label',
        isOnline ? 'Online connection active' : 'Offline mode active'
      );
    }

    renderBanners();
    renderContextPanel();
    rerenderSettingsPreservingFocus();
  }

  function renderBanners() {
    if (!bannerSlot) return;
    const pwaState = pwa.getState();
    const dbState = db ? db.getState() : null;
    const settingsStatus = settings ? settings.getStatus() : null;
    const quotaState = quota ? quota.getState() : null;
    const banners = [];

    if (!pwaState.online) {
      banners.push(
        el('div', { className: 'shell-banner shell-banner--offline', role: 'status' }, [
          el('div', { className: 'shell-banner-text' }, [
            createIcon('offline', 'icon icon--sm'),
            el('span', {
              textContent:
                'You are currently offline. The LN Shelf app shell is running from local cache.',
            }),
          ]),
        ])
      );
    }

    if (
      (settingsStatus && settingsStatus.initialized && !settingsStatus.persistent) ||
      (dbState && dbState.degraded)
    ) {
      const warningCopy =
        settingsStatus?.warning ||
        dbState?.lastError?.userMessage ||
        'IndexedDB storage is unavailable. Settings are running in temporary in-memory mode and changes will not survive a page reload.';
      banners.push(
        el(
          'div',
          {
            className: 'shell-banner shell-banner--warning',
            id: 'banner-storage-degraded',
            role: 'alert',
          },
          [
            el('div', { className: 'shell-banner-text' }, [
              createIcon('warning', 'icon icon--sm'),
              el('span', { textContent: warningCopy }),
            ]),
          ]
        )
      );
    } else if (dbState && dbState.blocked) {
      banners.push(
        el(
          'div',
          {
            className: 'shell-banner shell-banner--warning',
            id: 'banner-db-blocked',
            role: 'alert',
          },
          [
            el('div', { className: 'shell-banner-text' }, [
              createIcon('warning', 'icon icon--sm'),
              el('span', {
                textContent:
                  'Another LN Shelf tab is holding an older database connection. Close other tabs or reload to complete upgrade.',
              }),
            ]),
          ]
        )
      );
    }

    if (
      quotaExceededNotice ||
      (quotaState && (quotaState.pressure === 'warning' || quotaState.pressure === 'critical'))
    ) {
      const quotaText =
        quotaExceededNotice ||
        `Browser storage is ${quotaState.pressure === 'critical' ? 'critically low' : 'running low'} (${quotaState.percentUsed}% used — ${quotaState.formattedAvailable} remaining).`;
      banners.push(
        el(
          'div',
          {
            className: 'shell-banner shell-banner--offline',
            id: 'banner-quota-warning',
            role: 'alert',
          },
          [
            el('div', { className: 'shell-banner-text' }, [
              createIcon('warning', 'icon icon--sm'),
              el('span', { textContent: quotaText }),
            ]),
          ]
        )
      );
    }

    if (pwaState.updateAvailable) {
      banners.push(
        el('div', { className: 'shell-banner', role: 'status' }, [
          el('div', { className: 'shell-banner-text' }, [
            createIcon('refresh', 'icon icon--sm'),
            el('span', { textContent: 'A newer version of LN Shelf is ready.' }),
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn--primary',
            id: 'btn-apply-sw-update',
            textContent: 'Reload to update',
            onClick: () => pwa.applyUpdate(),
          }),
        ])
      );
    }

    bannerSlot.replaceChildren(...banners);
  }

  function buildNavigation() {
    if (sidebarBrandIcon) {
      sidebarBrandIcon.replaceChildren(createIcon('brand', 'icon'));
    }
    if (topbarBrandIcon) {
      topbarBrandIcon.replaceChildren(createIcon('brand', 'icon'));
    }

    const sidebarItems = [];
    const bottomItems = [];

    for (const route of router.routes) {
      const routeLinks = [];

      const onRouteClick = (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        event.preventDefault();
        router.navigate(route.id);
      };

      const sideLink = el(
        'a',
        {
          href: `#/${route.id}`,
          className: 'sidebar-nav-link',
          id: `nav-side-${route.id}`,
          dataset: { routeLink: route.id },
          title: `${route.label} (${route.shortcutLabel})`,
          onClick: onRouteClick,
        },
        [
          createIcon(route.id, 'icon'),
          el('span', { className: 'sidebar-nav-label', textContent: route.label }),
          el('span', {
            className: 'sidebar-shortcut',
            'aria-hidden': 'true',
            textContent: route.shortcutLabel,
          }),
        ]
      );
      routeLinks.push(sideLink);
      sidebarItems.push(el('li', { className: 'sidebar-nav-item' }, [sideLink]));

      const bottomLink = el(
        'a',
        {
          href: `#/${route.id}`,
          className: 'bottom-nav-link',
          id: `nav-bottom-${route.id}`,
          dataset: { routeLink: route.id },
          onClick: onRouteClick,
        },
        [
          createIcon(route.id, 'icon'),
          el('span', { className: 'bottom-nav-label', textContent: route.label }),
        ]
      );
      routeLinks.push(bottomLink);
      bottomItems.push(el('li', { className: 'bottom-nav-item' }, [bottomLink]));

      navLinksByRoute.set(route.id, routeLinks);
    }

    sidebarNavList?.replaceChildren(...sidebarItems);
    bottomNavList?.replaceChildren(...bottomItems);

    for (const brandLink of document.querySelectorAll('[data-route-link="library"]')) {
      if (
        brandLink.classList.contains('sidebar-nav-link') ||
        brandLink.classList.contains('bottom-nav-link')
      ) {
        continue;
      }
      brandLink.addEventListener('click', (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        router.navigate('library');
      });
    }

    if (btnCollapseSidebar) {
      btnCollapseSidebar.replaceChildren(createIcon('panelLeftClose', 'icon'));
      btnCollapseSidebar.addEventListener('click', () => {
        setSidebarCollapsed(!sidebarCollapsed);
      });
    }

    if (btnCycleTheme) {
      btnCycleTheme.addEventListener('click', cycleTheme);
    }

    if (btnToggleContext) {
      btnToggleContext.replaceChildren(createIcon('panelRight', 'icon'));
      btnToggleContext.addEventListener('click', () => {
        setContextOpen(!contextOpen);
      });
    }

    if (btnCloseContext) {
      btnCloseContext.replaceChildren(createIcon('close', 'icon'));
      btnCloseContext.addEventListener('click', () => {
        setContextOpen(false, { returnFocus: true });
      });
    }

    if (skipLink && mainEl) {
      skipLink.addEventListener('click', (event) => {
        event.preventDefault();
        mainEl.focus();
      });
    }
  }

  function syncActiveNavLinks(activeRouteId) {
    for (const [routeId, links] of navLinksByRoute.entries()) {
      const isCurrent = routeId === activeRouteId;
      for (const link of links) {
        if (isCurrent) {
          link.setAttribute('aria-current', 'page');
        } else {
          link.removeAttribute('aria-current');
        }
      }
    }
  }

  function buildViewHeader(title, subtitle, badgeText) {
    return el('header', { className: 'view-header' }, [
      el('div', { className: 'view-header-copy' }, [
        el('h1', { className: 'view-title', textContent: title }),
        el('p', { className: 'view-subtitle', textContent: subtitle }),
      ]),
      el('div', { className: 'view-actions' }, [
        el('span', { className: 'phase-badge', textContent: badgeText }),
      ]),
    ]);
  }

  let bookDetailModal = null;

  async function startEpubImport(fileOrFiles) {
    if (!fileOrFiles || !epubImporter || importJob) return;
    const queue = (
      Array.isArray(fileOrFiles)
        ? fileOrFiles
        : typeof fileOrFiles.length === 'number' && typeof fileOrFiles !== 'string'
          ? Array.from(fileOrFiles)
          : [fileOrFiles]
    ).filter(Boolean);
    if (queue.length === 0) return;

    const total = queue.length;
    const isBatch = total > 1;
    importFeedback = null;

    // Single-file fast path preserves exact existing messaging & UX
    if (!isBatch) {
      const file = queue[0];
      const controller = new AbortController();
      importJob = {
        controller,
        canceled: false,
        total: 1,
        currentIndex: 0,
        fileName: file.name || 'book.epub',
        stage: 'validating',
        percent: 2,
        message: `Preparing "${file.name || 'book.epub'}"…`,
      };
      libraryView.syncImportUi();

      try {
        const summary = await epubImporter.importFile(file, {
          signal: controller.signal,
          onProgress: (progress) => {
            if (!importJob) return;
            importJob.stage = progress.stage;
            importJob.percent = progress.percent;
            importJob.message = progress.message;
            libraryView.updateImportProgressDom();
          },
        });

        importJob = null;
        const epCount = Number.isInteger(summary.episodeCount) ? summary.episodeCount : 0;
        const epLabel = epCount === 1 ? '1 episode' : `${epCount} episodes`;
        const illLabel =
          summary.illustrationCount === 1
            ? '1 illustration'
            : `${summary.illustrationCount} illustrations`;
        importFeedback = {
          kind: 'success',
          message: `Imported "${summary.book.title}" — ${summary.chapterCount} chapters, ${epLabel}, ${summary.paragraphCount} paragraphs, ${illLabel}.`,
        };
        announce(importFeedback.message);
        showToast(`Imported: ${summary.book.title}`);
        libraryView.syncImportUi();
        await libraryView.refresh({ preservePage: true });
      } catch (error) {
        importJob = null;
        const isWarning =
          error?.code === 'EPUB_DUPLICATE_BOOK' || error?.code === 'EPUB_IMPORT_CANCELED';
        importFeedback = {
          kind: isWarning ? 'warning' : 'error',
          message: error?.userMessage || error?.message || 'Failed to import EPUB file.',
        };
        announce(importFeedback.message);
        showToast(importFeedback.message);
        libraryView.syncImportUi();
      }
      return;
    }

    // Strictly sequential RAM-safe batch queue (never Promise.all — decompresses 1 EPUB at a time)
    const importedTitles = [];
    const skippedDuplicates = [];
    const failedFiles = [];
    let canceledCount = 0;

    importJob = {
      controller: new AbortController(),
      canceled: false,
      total,
      currentIndex: 0,
      fileName: queue[0].name || 'book.epub',
      stage: 'validating',
      percent: 1,
      message: `Importing 1 of ${total}: ${queue[0].name || 'book.epub'}…`,
    };
    libraryView.syncImportUi();

    for (let i = 0; i < total; i += 1) {
      if (!importJob || importJob.canceled) {
        canceledCount = total - i;
        break;
      }

      const file = queue[i];
      const fileName = file.name || `book-${i + 1}.epub`;
      const fileController = new AbortController();
      importJob.controller = fileController;
      importJob.currentIndex = i;
      importJob.fileName = fileName;
      importJob.stage = 'validating';
      importJob.percent = Math.max(1, Math.min(99, Math.round((i / total) * 100)));
      importJob.message = `Importing ${i + 1} of ${total}: ${fileName}…`;
      libraryView.updateImportProgressDom();

      try {
        const summary = await epubImporter.importFile(file, {
          signal: fileController.signal,
          onProgress: (progress) => {
            if (!importJob || importJob.currentIndex !== i) return;
            const fileFrac = Math.max(0, Math.min(1, (Number(progress.percent) || 0) / 100));
            importJob.stage = progress.stage;
            importJob.percent = Math.max(
              1,
              Math.min(99, Math.round(((i + fileFrac) / total) * 100))
            );
            importJob.message = `Importing ${i + 1} of ${total}: ${fileName} — ${progress.message}`;
            libraryView.updateImportProgressDom();
          },
        });
        importedTitles.push(summary.book.title || fileName);
      } catch (error) {
        if (error?.code === 'EPUB_IMPORT_CANCELED' || importJob?.canceled) {
          canceledCount = total - i;
          break;
        }
        if (error?.code === 'EPUB_DUPLICATE_BOOK') {
          skippedDuplicates.push(fileName);
        } else {
          const reason = error?.userMessage || error?.message || 'Invalid EPUB';
          failedFiles.push(`${fileName} (${reason})`);
        }
      }
    }

    importJob = null;

    const importedCount = importedTitles.length;
    const dupCount = skippedDuplicates.length;
    const failCount = failedFiles.length;

    const parts = [
      `${importedCount} ${importedCount === 1 ? 'volume' : 'volumes'} imported`,
    ];
    if (dupCount > 0) {
      parts.push(`${dupCount} ${dupCount === 1 ? 'duplicate' : 'duplicates'} skipped`);
    }
    if (failCount > 0) {
      const previewFailed = failedFiles.slice(0, 3).join('; ');
      const extraFailed = failCount > 3 ? ` (+${failCount - 3} more)` : '';
      parts.push(`${failCount} failed: ${previewFailed}${extraFailed}`);
    }
    if (canceledCount > 0) {
      parts.push(`${canceledCount} canceled`);
    }

    const kind =
      failCount > 0 && importedCount === 0
        ? 'error'
        : dupCount > 0 || failCount > 0 || canceledCount > 0
          ? 'warning'
          : 'success';

    importFeedback = {
      kind,
      message: `Batch import complete — ${parts.join(', ')}.`,
    };
    announce(importFeedback.message);
    showToast(
      importedCount > 0
        ? `Imported ${importedCount} of ${total} volumes`
        : importFeedback.message
    );
    libraryView.syncImportUi();
    if (importedCount > 0) {
      await libraryView.refresh({ preservePage: true });
    }
  }

  function cancelActiveImport() {
    if (!importJob) return;
    importJob.canceled = true;
    importJob.controller.abort();
    announce('Canceling EPUB import…');
  }

  const libraryView = createLibraryView({
    libraryStore,
    coverCache,
    settings,
    events,
    announce,
    showToast,
    onImportFile: startEpubImport,
    onCancelImport: cancelActiveImport,
    getImportState: () => ({
      importJob,
      importFeedback,
      storageUnavailable: Boolean(!db || db.isDegraded()),
    }),
    onDismissImportFeedback: () => {
      importFeedback = null;
    },
    onOpenBook: (book, triggerEl) => {
      if (book?.id) {
        bookDetailModal?.open(book.id, triggerEl);
      }
    },
    onStatsChange: () => renderContextPanel(),
  });

  bookDetailModal = createBookDetailModal({
    libraryStore,
    coverCache,
    episodeStore,
    appShell,
    announce,
    showToast,
    onSyncLibrary: async () => {
      await libraryView.refresh({ preservePage: true });
      renderContextPanel();
    },
    onEpisodesGenerated: () => {
      quota?.refresh();
      libraryView.refresh({ preservePage: true });
    },
    onReadBook: (bookId) => {
      if (bookId) {
        router.navigate('reader', { param: bookId });
      }
    },
    getBookRenderIndex: (bookId) => libraryView.getBookRenderIndex(bookId),
    onAfterClose: ({ bookId, preferAction, fallbackIndex, preferredSeries }) => {
      libraryView.focusBookOrFallback(bookId, {
        preferAction,
        fallbackIndex,
        preferredSeries,
      });
    },
  });

  readerView = readerState
    ? createReaderView({
        db,
        readerState,
        episodeStore,
        libraryStore,
        bookmarkStore,
        illustrationStore,
        settings,
        viewport,
        events,
        router,
        announce,
        showToast,
        getGlobalTheme: () => activeThemeId,
        onContextChange: () => renderContextPanel(),
        onRequestCloseShellContext: () => setContextOpen(false),
        mainEl,
      })
    : null;

  const bookmarksView = createBookmarksView({
    bookmarkStore,
    events,
    onJumpToAnchor: (bookId, anchor) => openReaderAtAnchor(bookId, anchor),
    onOpenLibrary: () => router.navigate('library'),
    onStatsChange: () => renderContextPanel(),
    announce,
    showToast,
  });

  const galleryView = createGalleryView({
    db,
    illustrationStore,
    events,
    onJumpToAnchor: (bookId, anchor) => openReaderAtAnchor(bookId, anchor),
    onOpenLibrary: () => router.navigate('library'),
    onStatsChange: () => renderContextPanel(),
    announce,
    showToast,
  });

  backupPanel = createBackupPanel({
    backupStore,
    db,
    events,
    announce,
    showToast,
    onSummaryChange: () => renderContextPanel(),
    onAfterRestore: () => rerenderSettingsPreservingFocus(),
  });

  function renderStorageQuotaCard() {
    const dbState = db ? db.getState() : null;
    const settingsStatus = settings ? settings.getStatus() : null;
    const quotaState = quota ? quota.getState() : null;
    const persistentSettings = Boolean(settingsStatus && settingsStatus.persistent);

    const dbStatusText = !dbState
      ? 'Not configured'
      : dbState.degraded
        ? 'Degraded (in-memory fallback)'
        : dbState.blocked
          ? `${dbState.dbName} v${dbState.version} · Blocked`
          : `${dbState.dbName} v${dbState.version} · Ready`;

    const persistenceKey = quotaState?.persistence || 'unknown';
    const persistenceText = PERSISTENCE_LABELS[persistenceKey] || persistenceKey;
    const percentUsed =
      quotaState && typeof quotaState.percentUsed === 'number' ? quotaState.percentUsed : 0;

    const meterFill = el('div', {
      className:
        quotaState?.pressure === 'critical'
          ? 'quota-meter-fill quota-meter-fill--critical'
          : quotaState?.pressure === 'warning'
            ? 'quota-meter-fill quota-meter-fill--warning'
            : 'quota-meter-fill',
    });
    meterFill.style.setProperty('--quota-pct', `${Math.max(0, Math.min(100, percentUsed))}%`);

    const storageRows = [
      ['Database', dbStatusText, 'storage-db-status'],
      [
        'Settings Persistence',
        persistentSettings ? 'IndexedDB (survives reload)' : 'Temporary in-memory only',
        'storage-settings-mode',
      ],
      ['Persistent Storage', persistenceText, 'storage-persist-status'],
      ['Used / Quota', `${quotaState?.formattedUsage || 'Checking…'} / ${quotaState?.formattedQuota || 'Checking…'}`, 'storage-usage-val'],
      ['Available Space', quotaState?.formattedAvailable || 'Checking…', 'storage-available-val'],
      ['Quota Pressure', quotaState?.pressure || 'unknown', 'storage-pressure-val'],
    ];

    const persistDisabled = persistenceKey === 'granted' || persistenceKey === 'unsupported';
    const persistLabel =
      persistenceKey === 'granted'
        ? 'Persistent Storage Granted'
        : persistenceKey === 'unsupported'
          ? 'Persistence Unsupported'
          : 'Request Persistent Storage';

    const counts = quotaState?.dbDiagnostics?.counts || null;
    const storeChips = counts
      ? el(
          'div',
          {
            className: 'store-counts-grid',
            id: 'store-counts-grid',
            'aria-label': 'IndexedDB object store record counts',
          },
          ALL_STORE_NAMES.map((storeName) =>
            el('div', { className: 'store-count-chip' }, [
              el('span', { className: 'store-count-name', textContent: storeName }),
              el('span', {
                className: 'store-count-num',
                id: `store-count-${storeName}`,
                textContent: String(counts[storeName] ?? 0),
              }),
            ])
          )
        )
      : null;

    return el('div', { className: 'surface-card', id: 'card-storage-quota' }, [
      el('h2', { className: 'card-heading', textContent: 'Offline Storage & Quota' }),
      el('p', {
        className: 'card-caption',
        textContent:
          'Local IndexedDB status, persistent browser storage protection, and available quota for offline books.',
      }),

      el('div', { className: 'quota-meter-block' }, [
        el('div', { className: 'quota-meter-labels' }, [
          el('span', {
            textContent: quotaState?.estimateSupported
              ? `Storage usage: ${percentUsed}%`
              : 'Storage usage estimate unavailable',
          }),
          el('span', {
            textContent: `${quotaState?.formattedUsage || '—'} of ${quotaState?.formattedQuota || '—'}`,
          }),
        ]),
        el(
          'div',
          {
            className: 'quota-meter',
            role: 'progressbar',
            'aria-label': 'Browser storage usage percentage',
            'aria-valuemin': '0',
            'aria-valuemax': '100',
            'aria-valuenow': String(Math.round(percentUsed)),
          },
          [meterFill]
        ),
      ]),

      el(
        'dl',
        { className: 'spec-list' },
        storageRows.map(([key, val, valId]) =>
          el('div', { className: 'spec-row' }, [
            el('dt', { className: 'spec-key', textContent: key }),
            el('dd', { className: 'spec-val', id: valId, textContent: val }),
          ])
        )
      ),

      el('div', { className: 'storage-actions-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn--primary',
          id: 'btn-request-persist',
          disabled: persistDisabled,
          textContent: persistLabel,
          onClick: async () => {
            if (!quota) return;
            const next = await quota.requestPersistence();
            const granted = next.persistence === 'granted';
            announce(
              granted
                ? 'Persistent browser storage granted.'
                : 'Persistent browser storage was not granted by the browser.'
            );
            showToast(
              granted
                ? 'Persistent storage granted'
                : 'Browser kept best-effort storage'
            );
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn--secondary',
          id: 'btn-refresh-storage',
          textContent: 'Refresh Diagnostics',
          onClick: async () => {
            if (!quota) return;
            await quota.refresh();
            announce('Storage diagnostics refreshed.');
            showToast('Storage diagnostics updated');
          },
        }),
      ]),

      storeChips,
    ]);
  }

  function getReadingWpm() {
    const val = settings ? settings.get(SETTING_KEYS.READING_WPM) : DEFAULT_READING_WPM;
    return Number.isInteger(val) ? val : DEFAULT_READING_WPM;
  }

  function getEpisodeTargetWords() {
    const val = settings
      ? settings.get(SETTING_KEYS.EPISODE_TARGET_WORDS)
      : DEFAULT_EPISODE_TARGET_WORDS;
    return Number.isInteger(val) ? val : DEFAULT_EPISODE_TARGET_WORDS;
  }

  function formatReadingPacePreview(targetWords, wpm) {
    const seconds = estimateDurationSeconds(targetWords, wpm);
    const durationText = formatDurationLabel(seconds);
    return `Estimated episode length: ~${targetWords} words (~${durationText} at ${wpm} WPM)`;
  }

  function parseStrictWholeNumber(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    return Number.parseInt(trimmed, 10);
  }

  function renderReadingPaceCard() {
    const persistent = isSettingsPersistent();
    const initialWpm = getReadingWpm();
    const initialTargetWords = getEpisodeTargetWords();

    const presetDefs = [
      { id: 'short', label: 'Short', words: EPISODE_LENGTH_PRESETS.short, meta: '500 words' },
      {
        id: 'standard',
        label: 'Standard',
        words: EPISODE_LENGTH_PRESETS.standard,
        meta: '700 words · Default',
      },
      { id: 'long', label: 'Long', words: EPISODE_LENGTH_PRESETS.long, meta: '900 words' },
    ];

    const paceNotice = persistent
      ? el(
          'div',
          {
            className: 'storage-notice storage-notice--persistent',
            id: 'settings-pace-persistence-notice',
            role: 'status',
          },
          [
            createIcon('database', 'icon icon--sm'),
            el('span', {
              textContent:
                'Persisted in IndexedDB — reading pace and episode length preferences survive reloads and offline sessions.',
            }),
          ]
        )
      : el(
          'div',
          {
            className: 'storage-notice storage-notice--warning',
            id: 'settings-pace-persistence-notice',
            role: 'alert',
          },
          [
            createIcon('warning', 'icon icon--sm'),
            el('span', {
              textContent:
                'Temporary in-memory mode — IndexedDB is unavailable, so reading pace and episode length changes will not survive a page reload.',
            }),
          ]
        );

    const errorEl = el('div', {
      className: 'pace-validation-error',
      id: 'settings-pace-error',
      role: 'alert',
      hidden: true,
    });

    const previewEl = el('span', {
      className: 'pace-preview-text',
      id: 'settings-pace-preview',
      textContent: formatReadingPacePreview(initialTargetWords, initialWpm),
    });

    const wpmRangeEl = el('input', {
      type: 'range',
      className: 'pace-range-input',
      id: 'settings-wpm-range',
      min: String(MIN_READING_WPM),
      max: String(MAX_READING_WPM),
      step: '10',
      value: String(initialWpm),
      'aria-label': 'Reading speed slider in words per minute',
    });

    const wpmNumberEl = el('input', {
      type: 'number',
      className: 'pace-number-input',
      id: 'settings-wpm-number',
      min: String(MIN_READING_WPM),
      max: String(MAX_READING_WPM),
      step: '10',
      inputmode: 'numeric',
      value: String(initialWpm),
      'aria-describedby': 'settings-wpm-hint',
    });

    const targetNumberEl = el('input', {
      type: 'number',
      className: 'pace-number-input',
      id: 'settings-target-words-number',
      min: String(MIN_EPISODE_TARGET_WORDS),
      max: String(MAX_EPISODE_TARGET_WORDS),
      step: '50',
      inputmode: 'numeric',
      value: String(initialTargetWords),
      'aria-describedby': 'settings-episode-scope-note',
    });

    /** @type {HTMLButtonElement[]} */
    const presetButtons = [];

    const resetBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-reset-reading-pace',
      textContent: 'Reset Defaults',
      disabled:
        initialWpm === DEFAULT_READING_WPM &&
        initialTargetWords === DEFAULT_EPISODE_TARGET_WORDS,
    });

    function setValidationError(message) {
      if (!message) {
        errorEl.textContent = '';
        errorEl.hidden = true;
      } else {
        errorEl.textContent = message;
        errorEl.hidden = false;
      }
    }

    function syncInPlaceUi(wpmVal, targetVal) {
      wpmRangeEl.value = String(wpmVal);
      if (document.activeElement !== wpmNumberEl) {
        wpmNumberEl.value = String(wpmVal);
      }
      if (document.activeElement !== targetNumberEl) {
        targetNumberEl.value = String(targetVal);
      }
      for (const btn of presetButtons) {
        const presetWords = Number.parseInt(btn.dataset.episodePreset || '0', 10);
        btn.setAttribute('aria-pressed', String(presetWords === targetVal));
      }
      previewEl.textContent = formatReadingPacePreview(targetVal, wpmVal);
      resetBtn.disabled =
        wpmVal === DEFAULT_READING_WPM && targetVal === DEFAULT_EPISODE_TARGET_WORDS;
    }

    async function persistReadingWpm(nextWpm) {
      const check = validateSettingValue(SETTING_KEYS.READING_WPM, nextWpm);
      if (!check.valid) {
        setValidationError(
          `Reading speed must be a whole number between ${MIN_READING_WPM} and ${MAX_READING_WPM} WPM.`
        );
        return false;
      }
      setValidationError('');

      let persisted = false;
      if (settings) {
        const res = await settings.set(SETTING_KEYS.READING_WPM, nextWpm);
        persisted = Boolean(res.persisted);
      }

      const activeTarget = getEpisodeTargetWords();
      wpmNumberEl.value = String(nextWpm);
      syncInPlaceUi(nextWpm, activeTarget);

      if (persisted) {
        announce(`Reading speed saved as ${nextWpm} words per minute.`);
        showToast(`Reading speed saved: ${nextWpm} WPM`);
      } else {
        renderBanners();
        announce(
          `Reading speed set to ${nextWpm} WPM temporarily. Storage is unavailable and changes will not survive a reload.`
        );
        showToast(`Reading speed: ${nextWpm} WPM (temporary — will not survive reload)`);
      }
      return true;
    }

    async function persistTargetWords(nextTarget) {
      const check = validateSettingValue(SETTING_KEYS.EPISODE_TARGET_WORDS, nextTarget);
      if (!check.valid) {
        setValidationError(
          `Target episode length must be a whole number between ${MIN_EPISODE_TARGET_WORDS} and ${MAX_EPISODE_TARGET_WORDS} words.`
        );
        return false;
      }
      setValidationError('');

      let persisted = false;
      if (settings) {
        const res = await settings.set(SETTING_KEYS.EPISODE_TARGET_WORDS, nextTarget);
        persisted = Boolean(res.persisted);
      }

      const activeWpm = getReadingWpm();
      targetNumberEl.value = String(nextTarget);
      syncInPlaceUi(activeWpm, nextTarget);

      if (persisted) {
        announce(`Target episode length saved as ${nextTarget} words.`);
        showToast(`Target episode length saved: ${nextTarget} words`);
      } else {
        renderBanners();
        announce(
          `Target episode length set to ${nextTarget} words temporarily. Storage is unavailable and changes will not survive a reload.`
        );
        showToast(`Episode length: ${nextTarget} words (temporary — will not survive reload)`);
      }
      return true;
    }

    for (const preset of presetDefs) {
      const btn = el(
        'button',
        {
          type: 'button',
          className: 'episode-preset-btn',
          id: `episode-preset-${preset.id}`,
          dataset: { episodePreset: String(preset.words) },
          'aria-pressed': String(initialTargetWords === preset.words),
          onClick: () => {
            persistTargetWords(preset.words);
          },
        },
        [
          el('span', { className: 'episode-preset-name', textContent: preset.label }),
          el('span', { className: 'episode-preset-meta', textContent: preset.meta }),
        ]
      );
      presetButtons.push(btn);
    }

    wpmRangeEl.addEventListener('input', () => {
      const parsed = parseStrictWholeNumber(wpmRangeEl.value);
      if (validateSettingValue(SETTING_KEYS.READING_WPM, parsed).valid) {
        setValidationError('');
        wpmNumberEl.value = String(parsed);
        previewEl.textContent = formatReadingPacePreview(getEpisodeTargetWords(), parsed);
      }
    });

    wpmRangeEl.addEventListener('change', () => {
      const parsed = parseStrictWholeNumber(wpmRangeEl.value);
      persistReadingWpm(parsed);
    });

    wpmNumberEl.addEventListener('input', () => {
      const parsed = parseStrictWholeNumber(wpmNumberEl.value);
      if (validateSettingValue(SETTING_KEYS.READING_WPM, parsed).valid) {
        setValidationError('');
        wpmRangeEl.value = String(parsed);
        previewEl.textContent = formatReadingPacePreview(getEpisodeTargetWords(), parsed);
      } else if (wpmNumberEl.value.trim() !== '') {
        setValidationError(
          `Reading speed must be a whole number between ${MIN_READING_WPM} and ${MAX_READING_WPM} WPM.`
        );
      }
    });

    wpmNumberEl.addEventListener('change', () => {
      const parsed = parseStrictWholeNumber(wpmNumberEl.value);
      persistReadingWpm(parsed);
    });

    targetNumberEl.addEventListener('input', () => {
      const parsed = parseStrictWholeNumber(targetNumberEl.value);
      if (validateSettingValue(SETTING_KEYS.EPISODE_TARGET_WORDS, parsed).valid) {
        setValidationError('');
        for (const btn of presetButtons) {
          const presetWords = Number.parseInt(btn.dataset.episodePreset || '0', 10);
          btn.setAttribute('aria-pressed', String(presetWords === parsed));
        }
        previewEl.textContent = formatReadingPacePreview(parsed, getReadingWpm());
      } else if (targetNumberEl.value.trim() !== '') {
        setValidationError(
          `Target episode length must be a whole number between ${MIN_EPISODE_TARGET_WORDS} and ${MAX_EPISODE_TARGET_WORDS} words.`
        );
      }
    });

    targetNumberEl.addEventListener('change', () => {
      const parsed = parseStrictWholeNumber(targetNumberEl.value);
      persistTargetWords(parsed);
    });

    resetBtn.addEventListener('click', async () => {
      setValidationError('');
      let persisted = true;
      if (settings) {
        const r1 = await settings.set(SETTING_KEYS.READING_WPM, DEFAULT_READING_WPM);
        const r2 = await settings.set(
          SETTING_KEYS.EPISODE_TARGET_WORDS,
          DEFAULT_EPISODE_TARGET_WORDS
        );
        persisted = Boolean(r1.persisted && r2.persisted);
      }
      wpmNumberEl.value = String(DEFAULT_READING_WPM);
      targetNumberEl.value = String(DEFAULT_EPISODE_TARGET_WORDS);
      syncInPlaceUi(DEFAULT_READING_WPM, DEFAULT_EPISODE_TARGET_WORDS);
      if (persisted) {
        announce('Reading pace and target episode length reset to defaults.');
        showToast('Reading pace reset to defaults');
      } else {
        renderBanners();
        announce('Reading pace reset to defaults temporarily.');
        showToast('Reading pace reset (temporary — will not survive reload)');
      }
    });

    return el('div', { className: 'surface-card', id: 'card-reading-pace' }, [
      el('h2', { className: 'card-heading', textContent: 'Reading Pace & Virtual Episodes' }),
      el('p', {
        className: 'card-caption',
        textContent:
          'Configure your estimated reading speed and default virtual episode length for imported light novels.',
      }),
      paceNotice,

      el('div', { className: 'pace-settings-grid' }, [
        el('div', { className: 'pace-field-group' }, [
          el('div', { className: 'pace-field-header' }, [
            el('label', {
              className: 'pace-field-label',
              for: 'settings-wpm-number',
              textContent: 'Reading Speed',
            }),
            el('span', {
              className: 'pace-field-hint',
              id: 'settings-wpm-hint',
              textContent: `${MIN_READING_WPM}–${MAX_READING_WPM} WPM (Default ${DEFAULT_READING_WPM})`,
            }),
          ]),
          el('div', { className: 'pace-range-row' }, [
            wpmRangeEl,
            el('div', { className: 'pace-number-wrap' }, [
              wpmNumberEl,
              el('span', { className: 'pace-number-unit', textContent: 'WPM' }),
            ]),
          ]),
        ]),

        el('div', { className: 'pace-field-group' }, [
          el('div', { className: 'pace-field-header' }, [
            el('span', {
              className: 'pace-field-label',
              id: 'settings-target-words-heading',
              textContent: 'Target Episode Length',
            }),
            el('span', {
              className: 'pace-field-hint',
              textContent: `${MIN_EPISODE_TARGET_WORDS}–${MAX_EPISODE_TARGET_WORDS} words`,
            }),
          ]),
          el(
            'div',
            {
              className: 'episode-preset-group',
              role: 'group',
              'aria-labelledby': 'settings-target-words-heading',
            },
            presetButtons
          ),
          el('div', { className: 'pace-custom-row' }, [
            el('label', {
              className: 'pace-field-hint',
              for: 'settings-target-words-number',
              textContent: 'Custom target length',
            }),
            el('div', { className: 'pace-number-wrap' }, [
              targetNumberEl,
              el('span', { className: 'pace-number-unit', textContent: 'words' }),
            ]),
          ]),
        ]),
      ]),

      errorEl,

      el('div', { className: 'pace-preview-bar' }, [previewEl, resetBtn]),

      el('p', {
        className: 'episode-scope-note',
        id: 'settings-episode-scope-note',
        textContent:
          'Changing target episode length applies only to newly imported books and explicit chapter or book episode resets. Existing books and manual episode edits are never silently overwritten.',
      }),
    ]);
  }

  function renderSettingsView() {
    const vp = viewport.getState();
    const pwaState = pwa.getState();
    const persistent = isSettingsPersistent();

    const themeButtons = THEMES.map((theme) =>
      el(
        'button',
        {
          type: 'button',
          className: 'theme-option',
          id: `theme-choice-${theme.id}`,
          dataset: { themeChoice: theme.id },
          'aria-pressed': String(theme.id === activeThemeId),
          onClick: () => setTheme(theme.id),
        },
        [
          el('div', { className: 'theme-swatch-row' }, [
            el('span', { className: 'theme-swatch-pair', 'aria-hidden': 'true' }, [
              el('span', { className: `theme-swatch theme-swatch--${theme.id}-bg` }),
              el('span', { className: `theme-swatch theme-swatch--${theme.id}-accent` }),
            ]),
            theme.id === DEFAULT_THEME_ID
              ? el('span', { className: 'section-label', textContent: 'Default' })
              : null,
          ]),
          el('span', { className: 'theme-option-name', textContent: theme.label }),
          el('span', { className: 'theme-option-desc', textContent: theme.description }),
        ]
      )
    );

    const persistenceNotice = persistent
      ? el(
          'div',
          {
            className: 'storage-notice storage-notice--persistent',
            id: 'settings-persistence-notice',
            role: 'status',
          },
          [
            createIcon('database', 'icon icon--sm'),
            el('span', {
              textContent:
                'Persisted in IndexedDB — theme preferences survive reloads and offline sessions.',
            }),
          ]
        )
      : el(
          'div',
          {
            className: 'storage-notice storage-notice--warning',
            id: 'settings-persistence-notice',
            role: 'alert',
          },
          [
            createIcon('warning', 'icon icon--sm'),
            el('span', {
              textContent:
                'Temporary in-memory mode — IndexedDB is unavailable, so theme changes will not survive a page reload.',
            }),
          ]
        );

    const diagnosticsRows = [
      ['App Version', `v${APP_VERSION}`, 'settings-app-version-val'],
      ['Runtime', getRuntimeLabel(), 'settings-runtime-val'],
      ['Layout Tier', `${vp.tier} (${vp.width}×${vp.height})`, null],
      [
        'Orientation',
        vp.isCompactHeight ? `${vp.orientation} (compact height)` : vp.orientation,
        null,
      ],
      ['Connectivity', pwaState.online ? 'online' : 'offline', null],
      ['Service Worker', pwaState.swStatus, null],
      ['SW Scope', pwaState.swScope || 'pending', null],
      ['Theme State', getThemeStateText(activeThemeId), 'settings-theme-state-val'],
    ];

    async function handleCheckForUpdates() {
      if (updateCheckState.checking) return;
      updateCheckState = { checking: true, result: updateCheckState.result };
      rerenderSettingsPreservingFocus();

      const res = await checkForAppUpdate({
        currentVersion: APP_VERSION,
        online: pwa.getState().online,
      });
      updateCheckState = { checking: false, result: res };
      rerenderSettingsPreservingFocus();
      announce(res.message);
    }

    const updateRes = updateCheckState.result;
    const updateNoticeEl = updateRes
      ? el(
          'div',
          {
            className:
              updateRes.status === 'update-available' || updateRes.status === 'up-to-date'
                ? 'storage-notice storage-notice--ok'
                : 'storage-notice storage-notice--warning',
            id: 'settings-update-status',
            role: updateRes.status === 'error' ? 'alert' : 'status',
          },
          [
            createIcon(
              updateRes.status === 'update-available' || updateRes.status === 'up-to-date'
                ? 'check'
                : 'warning',
              'icon icon--sm'
            ),
            el('span', { textContent: updateRes.message }),
            updateRes.status === 'update-available' && (updateRes.apkUrl || updateRes.releaseUrl)
              ? el('a', {
                  className: 'btn btn--primary',
                  id: 'link-update-download',
                  href: updateRes.apkUrl || updateRes.releaseUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  textContent: updateRes.apkUrl ? 'Download APK' : 'View Release',
                })
              : null,
          ]
        )
      : null;

    const { backupCard, summaryCard } = backupPanel.createSettingsCards();

    return el('section', { className: 'view-container' }, [
      buildViewHeader(
        'Settings',
        'Persisted appearance themes, reading pace & virtual episodes, JSON backup & restore, offline storage, and runtime status.',
        'Offline Ready'
      ),

      el('div', { className: 'settings-stack' }, [
        el('div', { className: 'surface-card' }, [
          el('h2', { className: 'card-heading', textContent: 'Appearance Theme' }),
          el('p', {
            className: 'card-caption',
            textContent:
              'Midnight is the default shell theme. True AMOLED Black is available inside the Reader Appearance panel.',
          }),
          persistenceNotice,
          el(
            'div',
            { className: 'theme-grid', role: 'group', 'aria-label': 'Theme selection' },
            themeButtons
          ),
        ]),

        renderReadingPaceCard(),

        backupCard,

        renderStorageQuotaCard(),

        el('div', { className: 'card-grid' }, [
          summaryCard,

          el('div', { className: 'surface-card' }, [
            el('h2', { className: 'card-heading', textContent: 'PWA & Viewport Status' }),
            el('p', {
              className: 'card-caption',
              textContent: 'Live shell telemetry reflecting current device tier and offline readiness.',
            }),
            el(
              'dl',
              { className: 'spec-list' },
              diagnosticsRows.map(([key, val, valId]) =>
                el('div', { className: 'spec-row' }, [
                  el('dt', { className: 'spec-key', textContent: key }),
                  el('dd', { className: 'spec-val', id: valId, textContent: val }),
                ])
              )
            ),
            el('div', { className: 'install-action-row' }, [
              el('button', {
                type: 'button',
                className: 'btn btn--secondary',
                id: 'btn-check-updates',
                disabled: updateCheckState.checking,
                'aria-busy': updateCheckState.checking ? 'true' : null,
                textContent: updateCheckState.checking ? 'Checking…' : 'Check for Updates',
                onClick: handleCheckForUpdates,
              }),
              pwaState.canInstall
                ? el('button', {
                    type: 'button',
                    className: 'btn btn--primary',
                    id: 'btn-install-pwa',
                    textContent: 'Install LN Shelf App',
                    onClick: () => pwa.promptInstall(),
                  })
                : null,
            ]),
            updateNoticeEl,
          ]),
        ]),
      ]),
    ]);
  }

  function renderContextPanel() {
    if (!contextPanelBody || !contextPanelTitle) return;
    const route = router.getRoute();
    const note = ROUTE_CONTEXT_NOTES[route.id] || ROUTE_CONTEXT_NOTES.library;
    const vp = viewport.getState();
    const pwaState = pwa.getState();

    contextPanelTitle.textContent = note.heading;

    const shortcutRows = router.routes.map((r) =>
      el('div', { className: 'spec-row' }, [
        el('dt', { className: 'spec-key', textContent: r.label }),
        el('dd', {}, [el('kbd', { className: 'kbd', textContent: r.shortcutLabel })]),
      ])
    );

    const libraryStatsCard =
      route.id === 'library'
        ? (() => {
            const stats = libraryView.getOverviewStats();
            return el('div', { className: 'surface-card surface-card--elevated', id: 'context-library-stats' }, [
              el('h3', { className: 'section-label context-subhead', textContent: 'Library Overview' }),
              el('dl', { className: 'spec-list' }, [
                el('div', { className: 'spec-row' }, [
                  el('dt', { className: 'spec-key', textContent: 'Total Volumes' }),
                  el('dd', { className: 'spec-val', textContent: String(stats.totalBooks) }),
                ]),
                el('div', { className: 'spec-row' }, [
                  el('dt', { className: 'spec-key', textContent: 'Series' }),
                  el('dd', { className: 'spec-val', textContent: String(stats.seriesCount) }),
                ]),
                el('div', { className: 'spec-row' }, [
                  el('dt', { className: 'spec-key', textContent: 'Reading' }),
                  el('dd', { className: 'spec-val', textContent: String(stats.readingCount) }),
                ]),
                el('div', { className: 'spec-row' }, [
                  el('dt', { className: 'spec-key', textContent: 'Completed' }),
                  el('dd', { className: 'spec-val', textContent: String(stats.completedCount) }),
                ]),
                el('div', { className: 'spec-row' }, [
                  el('dt', { className: 'spec-key', textContent: 'View Mode' }),
                  el('dd', { className: 'spec-val', textContent: stats.viewMode }),
                ]),
                el('div', { className: 'spec-row' }, [
                  el('dt', { className: 'spec-key', textContent: 'Active Filters' }),
                  el('dd', {
                    className: 'spec-val',
                    textContent:
                      stats.activeFilterCount > 0 || stats.searchQuery
                        ? `${stats.filteredCount} shown`
                        : 'none',
                  }),
                ]),
              ]),
            ]);
          })()
        : null;

    const readerContextCard =
      route.id === 'reader' && readerView
        ? (() => {
            const info = readerView.getContextInfo();
            const rows = info.hasBook
              ? [
                  ['Volume', info.bookTitle],
                  ['Chapter', info.chapterTitle],
                  ['Episode', info.episodeLabel],
                  ['Progress', `${info.percent}%`],
                  ['Mode', info.mode],
                  ['Bookmarks', String(info.bookmarkCount ?? 0)],
                  [
                    'Illustrations',
                    info.illustrationTotal > 0
                      ? `${info.illustrationUnlocked} / ${info.illustrationTotal} unlocked`
                      : 'None',
                  ],
                  ['Reader Theme', info.effectiveTheme],
                  ['Bionic', info.bionic ? 'On' : 'Off'],
                ]
              : [
                  ['Active Volume', 'None'],
                  ['Reader Theme', info.effectiveTheme],
                  ['Reading Speed', `${info.wpm} WPM`],
                ];
            return el(
              'div',
              { className: 'surface-card surface-card--elevated', id: 'context-reader-stats' },
              [
                el('h3', {
                  className: 'section-label context-subhead',
                  textContent: 'Reader Session',
                }),
                el(
                  'dl',
                  { className: 'spec-list' },
                  rows.map(([k, v]) =>
                    el('div', { className: 'spec-row' }, [
                      el('dt', { className: 'spec-key', textContent: k }),
                      el('dd', { className: 'spec-val', textContent: v }),
                    ])
                  )
                ),
              ]
            );
          })()
        : null;

    const bookmarksContextCard =
      route.id === 'bookmarks'
        ? (() => {
            const bmStats = bookmarksView.getContextStats();
            const rows = [
              ['Total Saved', String(bmStats.total)],
              ['Bookmarks', String(bmStats.bookmarkCount)],
              ['Pinned Quotes', String(bmStats.quoteCount)],
              ['Scene Notes', String(bmStats.noteCount)],
              ['Volumes', String(bmStats.bookCount)],
            ];
            if (bmStats.filtered) {
              rows.push(['Showing', `${bmStats.shownCount} of ${bmStats.total}`]);
            }
            return el(
              'div',
              { className: 'surface-card surface-card--elevated', id: 'context-bookmarks-stats' },
              [
                el('h3', {
                  className: 'section-label context-subhead',
                  textContent: 'Bookmarks & Notes',
                }),
                el(
                  'dl',
                  { className: 'spec-list' },
                  rows.map(([k, v]) =>
                    el('div', { className: 'spec-row' }, [
                      el('dt', { className: 'spec-key', textContent: k }),
                      el('dd', { className: 'spec-val', textContent: v }),
                    ])
                  )
                ),
              ]
            );
          })()
        : null;

    const galleryContextCard =
      route.id === 'gallery'
        ? (() => {
            const gStats = galleryView.getContextStats();
            const rows = [
              ['Total Artwork', String(gStats.total)],
              ['Unlocked', String(gStats.unlockedCount)],
              ['Locked', String(gStats.lockedCount)],
              ['Completion', `${gStats.percentUnlocked}%`],
              ['Volumes', String(gStats.bookCount)],
            ];
            if (gStats.filtered) {
              rows.push(['Showing', `${gStats.shownCount} of ${gStats.total}`]);
            }
            return el(
              'div',
              { className: 'surface-card surface-card--elevated', id: 'context-gallery-stats' },
              [
                el('h3', {
                  className: 'section-label context-subhead',
                  textContent: 'Gallery Progress',
                }),
                el(
                  'dl',
                  { className: 'spec-list' },
                  rows.map(([k, v]) =>
                    el('div', { className: 'spec-row' }, [
                      el('dt', { className: 'spec-key', textContent: k }),
                      el('dd', { className: 'spec-val', textContent: v }),
                    ])
                  )
                ),
              ]
            );
          })()
        : null;

    const settingsContextCard =
      route.id === 'settings' && backupPanel
        ? (() => {
            const s = backupPanel.getSummary();
            const rows = [
              ['Volumes', s ? String(s.booksCount) : '—'],
              ['Bookmarks & Notes', s ? String(s.bookmarksCount) : '—'],
              [
                'Illustrations',
                s ? `${s.unlockedIllustrationsCount} / ${s.totalIllustrationsCount}` : '—',
              ],
              ['Progress Records', s ? String(s.progressCount) : '—'],
              ['Manual Overrides', s ? String(s.manualOverrideChaptersCount) : '—'],
              ['EPUB Footprint', s ? formatBytes(s.totalEpubBytes) : '—'],
            ];
            return el(
              'div',
              { className: 'surface-card surface-card--elevated', id: 'context-settings-stats' },
              [
                el('h3', {
                  className: 'section-label context-subhead',
                  textContent: 'User Data Snapshot',
                }),
                el(
                  'dl',
                  { className: 'spec-list' },
                  rows.map(([k, v]) =>
                    el('div', { className: 'spec-row' }, [
                      el('dt', { className: 'spec-key', textContent: k }),
                      el('dd', { className: 'spec-val', textContent: v }),
                    ])
                  )
                ),
              ]
            );
          })()
        : null;

    contextPanelBody.replaceChildren(
      el('div', { className: 'context-section' }, [
        el('p', { className: 'reading-prose-muted', textContent: note.summary }),
        libraryStatsCard,
        readerContextCard,
        bookmarksContextCard,
        galleryContextCard,
        settingsContextCard,
        el('div', { className: 'surface-card surface-card--elevated' }, [
          el('h3', { className: 'section-label context-subhead', textContent: 'Shell State' }),
          el('dl', { className: 'spec-list' }, [
            el('div', { className: 'spec-row' }, [
              el('dt', { className: 'spec-key', textContent: 'Tier' }),
              el('dd', { className: 'spec-val', textContent: vp.tier }),
            ]),
            el('div', { className: 'spec-row' }, [
              el('dt', { className: 'spec-key', textContent: 'Theme' }),
              el('dd', { className: 'spec-val', textContent: activeThemeId }),
            ]),
            el('div', { className: 'spec-row' }, [
              el('dt', { className: 'spec-key', textContent: 'Storage' }),
              el('dd', { className: 'spec-val', textContent: getStorageSummaryLabel() }),
            ]),
            el('div', { className: 'spec-row' }, [
              el('dt', { className: 'spec-key', textContent: 'Network' }),
              el('dd', { className: 'spec-val', textContent: pwaState.online ? 'online' : 'offline' }),
            ]),
            el('div', { className: 'spec-row' }, [
              el('dt', { className: 'spec-key', textContent: 'Worker' }),
              el('dd', { className: 'spec-val', textContent: pwaState.swStatus }),
            ]),
          ]),
        ]),
        el('div', { className: 'surface-card surface-card--elevated' }, [
          el('h3', {
            className: 'section-label context-subhead',
            textContent: 'Keyboard Shortcuts',
          }),
          el('dl', { className: 'spec-list' }, [
            ...shortcutRows,
            el('div', { className: 'spec-row' }, [
              el('dt', { className: 'spec-key', textContent: 'Close Panel' }),
              el('dd', {}, [el('kbd', { className: 'kbd', textContent: 'Esc' })]),
            ]),
          ]),
        ]),
      ])
    );
  }

  function renderCurrentRoute() {
    const route = router.getRoute();
    if (topbarTitle) {
      topbarTitle.textContent = route.title;
    }
    syncActiveNavLinks(route.id);

    if (route.id !== 'settings') {
      backupPanel?.unmount();
    }

    if (route.id === 'library') {
      if (readerView?.isMounted()) {
        readerView.unmount();
      }
      if (bookmarksView.isMounted()) {
        bookmarksView.unmount();
      }
      if (galleryView.isMounted()) {
        galleryView.unmount();
      }
      if (!libraryView.isMounted()) {
        libraryView.mount(viewRoot);
      } else {
        libraryView.syncImportUi();
      }
      renderContextPanel();
      return;
    }

    if (libraryView.isMounted()) {
      libraryView.unmount();
    }

    if (route.id === 'reader' && readerView) {
      if (bookmarksView.isMounted()) {
        bookmarksView.unmount();
      }
      if (galleryView.isMounted()) {
        galleryView.unmount();
      }
      const bookIdParam = router.getRouteParam?.() ?? null;
      let anchor = null;
      if (pendingReaderAnchor && (!bookIdParam || pendingReaderAnchor.bookId === bookIdParam)) {
        anchor = pendingReaderAnchor.anchor;
        pendingReaderAnchor = null;
      }
      if (!readerView.isMounted()) {
        readerView.mount(viewRoot, bookIdParam, { anchor });
      } else {
        readerView.updateParam(bookIdParam, { anchor });
      }
      renderContextPanel();
      return;
    }

    if (readerView?.isMounted()) {
      readerView.unmount();
    }

    if (route.id === 'bookmarks') {
      if (galleryView.isMounted()) {
        galleryView.unmount();
      }
      if (!bookmarksView.isMounted()) {
        bookmarksView.mount(viewRoot);
      } else {
        bookmarksView.refresh();
      }
      renderContextPanel();
      return;
    }

    if (bookmarksView.isMounted()) {
      bookmarksView.unmount();
    }

    if (route.id === 'gallery') {
      if (!galleryView.isMounted()) {
        galleryView.mount(viewRoot);
      } else {
        galleryView.refresh();
      }
      renderContextPanel();
      return;
    }

    if (galleryView.isMounted()) {
      galleryView.unmount();
    }

    let viewNode;
    switch (route.id) {
      case 'settings':
        viewNode = renderSettingsView();
        break;
      default:
        libraryView.mount(viewRoot);
        renderContextPanel();
        return;
    }

    viewRoot?.replaceChildren(viewNode);
    renderContextPanel();
  }

  /**
   * Dismiss the highest-priority open overlay, modal, popover, or drill-down.
   * Shared by both keyboard `Escape` and Capacitor Android hardware Back.
   *
   * @param {{ isEditable?: boolean }} [options]
   * @returns {boolean} True if an overlay was dismissed.
   */
  function handleDismissTopOverlay({ isEditable = false } = {}) {
    // Highest priority across both #/gallery and #/reader Navigation Sheet
    if (closeActiveLightbox({ restoreFocus: true })) {
      announce('Closed illustration viewer.');
      return true;
    }
    if (backupPanel?.handleEscape()) {
      return true;
    }
    if (bookDetailModal?.handleEscape()) {
      return true;
    }
    // Guardrail #2: Close Reader Footnote Popover, Bookmark Dialog, Appearance Drawer, or Nav Sheet
    if (readerView?.handleEscape()) {
      return true;
    }
    if (bookmarksView.handleEscape()) {
      return true;
    }
    if (galleryView.handleEscape()) {
      return true;
    }
    if (!isEditable && libraryView.handleEscape()) {
      return true;
    }
    if (contextOpen) {
      setContextOpen(false, { returnFocus: true });
      announce('Contextual panel closed.');
      return true;
    }
    return false;
  }

  /**
   * Handle Android hardware Back button presses routed through `src/core/native-bridge.js`.
   *
   * @param {{ canGoBack?: boolean }} [info]
   * @returns {'dismissed' | 'navigate-back' | 'exit'}
   */
  function handleHardwareBack({ canGoBack = false } = {}) {
    if (handleDismissTopOverlay({ isEditable: false })) {
      return 'dismissed';
    }
    if (router.getCurrentRouteId() !== 'library') {
      if (canGoBack) {
        return 'navigate-back';
      }
      router.navigate('library');
      return 'dismissed';
    }
    return 'exit';
  }

  function handleKeydown(event) {
    const target = event.target;
    const isEditable =
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT');

    if (event.key === 'Escape') {
      if (handleDismissTopOverlay({ isEditable })) {
        event.preventDefault();
        return;
      }
    }

    if (
      backupPanel?.isModalOpen() ||
      bookDetailModal?.isOpen() ||
      bookmarksView.isModalOpen() ||
      galleryView.isModalOpen() ||
      isAnyLightboxOpen()
    ) {
      return;
    }
    if (isEditable) return;

    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const matchedRoute = router.routes.find(
        (route) =>
          event.key === route.shortcutKey || event.code === `Digit${route.shortcutKey}`
      );
      if (matchedRoute) {
        event.preventDefault();
        router.navigate(matchedRoute.id);
      }
    }
  }

  function start() {
    buildNavigation();
    const initialTheme = settings ? settings.get(SETTING_KEYS.THEME) : DEFAULT_THEME_ID;
    applyThemeToDom(initialTheme);

    events.on('router:change', ({ route, previousId }) => {
      // Guardrail #1: Orphan-proof Lightbox teardown on route/history transitions
      closeActiveLightbox({ restoreFocus: false });
      if (previousId !== route.id && bookDetailModal?.isOpen()) {
        bookDetailModal.close({ restoreFocus: false, force: true });
      }
      renderCurrentRoute();
      if (previousId !== route.id) {
        if (route.id !== 'reader') {
          window.scrollTo({ top: 0, behavior: 'auto' });
        }
        announce(`Navigated to ${route.title}.`);
      }
    });

    events.on('viewport:change', () => {
      setContextOpen(contextOpen);
      readerView?.onViewportChange?.();
      const routeId = router.getCurrentRouteId();
      if (routeId === 'settings') {
        rerenderSettingsPreservingFocus();
      } else {
        // Library, Reader, Bookmarks & Gallery reflow purely via CSS so active focus is never disrupted
        renderContextPanel();
      }
    });

    events.on('pwa:state', updateConnectivityIndicators);
    events.on('pwa:connectivity', ({ online }) => {
      announce(online ? 'Back online.' : 'You are offline. Cached app shell active.');
      showToast(online ? 'Connection restored' : 'Offline mode active');
    });

    events.on('storage:status', () => {
      renderBanners();
      renderContextPanel();
      rerenderSettingsPreservingFocus();
    });

    events.on('settings:status', () => {
      renderBanners();
      renderContextPanel();
      rerenderSettingsPreservingFocus();
    });

    events.on('db:state', () => {
      renderBanners();
      renderContextPanel();
      rerenderSettingsPreservingFocus();
      libraryView.syncImportUi();
    });

    events.on('storage:quota-exceeded', ({ error }) => {
      quotaExceededNotice =
        error?.userMessage ||
        'Browser storage quota exceeded. Free space before saving additional data.';
      renderBanners();
      showToast('Storage quota exceeded');
      quota?.refresh();
    });

    events.on('epub:imported', () => {
      libraryView.refresh({ preservePage: true });
    });

    events.on('reader:progress', () => {
      if (libraryView.isMounted()) {
        libraryView.refresh({ preservePage: true });
      }
      renderContextPanel();
      quota?.refresh();
    });

    events.on('bookmarks:changed', () => {
      renderContextPanel();
    });

    events.on('illustrations:updated', () => {
      renderContextPanel();
    });

    // Phase 8 — Refinement #3: Post-restore cross-route & Desktop #context-panel synchronization
    events.on('backup:restored', () => {
      const restoredTheme = settings ? settings.get(SETTING_KEYS.THEME) : DEFAULT_THEME_ID;
      applyThemeToDom(restoredTheme);
      // Clear cached pre-restore Reader session so next #/reader visit loads restored progress,
      // restored/reset episode boundaries, and restored reader typography/preferences fresh.
      readerState?.closeBook?.().catch(() => {});
      if (libraryView.isMounted()) {
        libraryView.refresh({ preservePage: true });
      }
      renderBanners();
      renderContextPanel();
      queueMicrotask(() => {
        rerenderSettingsPreservingFocus();
      });
    });

    window.addEventListener('keydown', handleKeydown);
    window.addEventListener('pagehide', () => {
      closeActiveLightbox({ restoreFocus: false });
      backupPanel?.unmount();
      readerView?.unmount();
      bookmarksView.unmount();
      galleryView.unmount();
      bookDetailModal?.cleanup();
      coverCache?.revokeAll();
    });
    updateConnectivityIndicators();
  }

  /**
   * Navigate directly into `#/reader/<bookId>` at a canonical `(chapterId, paragraphId)`
   * anchor (used by Navigation Sheet and Stages 3–4 `#/bookmarks` & `#/gallery` routes).
   *
   * @param {string} bookId
   * @param {{ chapterId?: string | null, paragraphId?: string | null }} anchor
   */
  function openReaderAtAnchor(bookId, anchor) {
    if (!bookId || !readerView) return;
    const isSameReaderBook =
      router.getCurrentRouteId() === 'reader' &&
      router.getRouteParam?.() === bookId &&
      readerView.isMounted();
    if (isSameReaderBook) {
      pendingReaderAnchor = null;
      readerView.updateParam(bookId, { anchor });
      return;
    }
    pendingReaderAnchor = { bookId, anchor };
    router.navigate('reader', { param: bookId });
  }

  return Object.freeze({
    start,
    setTheme,
    getTheme: () => activeThemeId,
    setSidebarCollapsed,
    setContextOpen,
    openReaderAtAnchor,
    handleHardwareBack,
  });
}
