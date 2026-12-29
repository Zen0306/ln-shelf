/**
 * Backup, Restore & User Data Summary UI Controller (Phase 8 — Stage 2).
 *
 * Guarantees:
 * - Zero `innerHTML` / `outerHTML` / `insertAdjacentHTML` (strict DOM builders only).
 * - Zero external URLs; 100% offline-capable.
 * - Stateful controller owned by `shell.js` so staged dry-run preview state survives
 *   Settings re-renders (quota refresh, viewport resize) without data loss.
 * - Guardrail #1 (In-flight busy lock): Disables export/import/mode/apply/confirm controls
 *   with `aria-busy="true"` while an export, inspection, or restore is in flight.
 * - Guardrail #2 (Staged preview freshness): Clears staged preview after successful restore,
 *   and re-plans cleanly against the latest live snapshot whenever `library:changed` or
 *   `epub:imported` fires while a preview is staged.
 * - Deterministic Object-URL revocation for JSON download exports (`URL_SPY leaked === 0`).
 * - Accessible `role="alertdialog"` confirmation for Replace mode (Cancel focused by default,
 *   Tab/Shift+Tab focus trap, Escape with focus restoration, unconditional body scroll-lock
 *   cleanup on close, `unmount()`, and `pagehide`).
 */

import { createIcon } from '../ui/icons.js';
import { formatBytes } from '../db/quota.js';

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

function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => node instanceof HTMLElement && node.offsetParent !== null);
}

function formatDateTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return 'Unknown date';
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString();
  }
}

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Create the stateful Settings Backup & Restore UI controller.
 *
 * @param {{
 *   backupStore: ReturnType<import('./backup-store.js').createBackupStore> | null,
 *   db: ReturnType<import('../db/database.js').createDatabase> | null,
 *   events: { on: (name: string, fn: Function) => () => void },
 *   announce: (msg: string) => void,
 *   showToast: (msg: string) => void,
 *   onSummaryChange?: (summary: Record<string, any> | null) => void,
 * }} deps
 */
export function createBackupPanel({
  backupStore = null,
  db = null,
  events,
  announce,
  showToast,
  onSummaryChange = null,
  onAfterRestore = null,
}) {
  let mounted = false;
  let backupCardHost = null;
  let summaryCardHost = null;

  let busy = false;
  let busyLabel = '';
  let summarySeq = 0;
  let inspectSeq = 0;

  /** @type {Awaited<ReturnType<NonNullable<typeof backupStore>['getUserDataSummary']>> | null} */
  let summary = null;
  let summaryError = '';

  // Staged Dry-Run Preview state (persists across Settings re-renders)
  let stagedRawText = null;
  let stagedFileName = '';
  let stagedByteSize = 0;
  /** @type {'merge' | 'replace'} */
  let selectedMode = 'merge';
  /** @type {Awaited<ReturnType<NonNullable<typeof backupStore>['inspectBackupText']>> | null} */
  let inspected = null;

  let inlineError = '';
  let inlineStatus = '';

  // Replace confirmation alertdialog state
  let replaceDialogOpen = false;
  let replaceBackdropEl = null;
  let replaceDialogEl = null;
  let replaceTriggerEl = null;
  let prevBodyOverflow = null;
  let dialogKeydownHandler = null;

  // Track any active temporary download Object URLs for unconditional revocation
  /** @type {Set<string>} */
  const activeDownloadUrls = new Set();

  /** @type {Array<() => void>} */
  const eventUnsubs = [];

  function isStorageDegraded() {
    return Boolean(!backupStore || !db || db.isDegraded());
  }

  function revokeAllDownloadUrls() {
    for (const url of activeDownloadUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore already-revoked URLs
      }
    }
    activeDownloadUrls.clear();
  }

  function releaseScrollLock() {
    if (prevBodyOverflow !== null && typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = prevBodyOverflow;
      prevBodyOverflow = null;
    }
  }

  function closeReplaceDialog({ restoreFocus = true } = {}) {
    if (!replaceDialogOpen && !replaceBackdropEl) return false;
    replaceDialogOpen = false;

    if (dialogKeydownHandler && typeof document !== 'undefined') {
      document.removeEventListener('keydown', dialogKeydownHandler, true);
      dialogKeydownHandler = null;
    }
    if (replaceBackdropEl) {
      replaceBackdropEl.remove();
      replaceBackdropEl = null;
    }
    replaceDialogEl = null;
    releaseScrollLock();

    const trigger = replaceTriggerEl;
    replaceTriggerEl = null;
    if (restoreFocus && trigger instanceof HTMLElement && trigger.isConnected) {
      trigger.focus();
    } else if (restoreFocus) {
      const fallback = document.getElementById('btn-backup-apply');
      if (fallback instanceof HTMLElement && !fallback.hasAttribute('disabled')) {
        fallback.focus();
      }
    }
    return true;
  }

  function clearStagedPreview() {
    inspectSeq += 1;
    stagedRawText = null;
    stagedFileName = '';
    stagedByteSize = 0;
    selectedMode = 'merge';
    inspected = null;
  }

  async function refreshSummary() {
    const mySeq = ++summarySeq;
    if (isStorageDegraded()) {
      summary = null;
      summaryError = 'Offline storage is currently unavailable.';
      renderSummaryCardContent();
      onSummaryChange?.(null);
      return null;
    }

    try {
      const next = await backupStore.getUserDataSummary();
      if (mySeq !== summarySeq) return null;
      summary = next;
      summaryError = '';
      renderSummaryCardContent();
      onSummaryChange?.(next);
      return next;
    } catch (err) {
      if (mySeq !== summarySeq) return null;
      summaryError = err?.userMessage || err?.message || 'Unable to inspect user data summary.';
      renderSummaryCardContent();
      return null;
    }
  }

  /**
   * Guardrail #2: Re-plan staged backup preview against the latest live snapshot
   * whenever mode switches or library contents change while a preview is open.
   */
  async function replanStagedPreview({ mode = selectedMode, silentError = false } = {}) {
    if (!stagedRawText || !backupStore || isStorageDegraded()) return;
    const mySeq = ++inspectSeq;
    try {
      const next = await backupStore.inspectBackupText(stagedRawText, { mode });
      if (mySeq !== inspectSeq) return;
      selectedMode = mode;
      inspected = next;
      inlineError = '';
      renderBackupCardContent();
    } catch (err) {
      if (mySeq !== inspectSeq) return;
      if (!silentError) {
        inlineError = err?.userMessage || err?.message || 'Could not re-evaluate staged backup.';
        clearStagedPreview();
        renderBackupCardContent();
      }
    }
  }

  async function handleExportClick() {
    if (busy || isStorageDegraded()) return;
    busy = true;
    busyLabel = 'Exporting JSON backup…';
    inlineError = '';
    inlineStatus = '';
    renderBackupCardContent();

    let url = null;
    let anchor = null;
    try {
      const exported = await backupStore.exportBackupJson();
      const blob = new Blob([exported.jsonText], { type: 'application/json;charset=utf-8' });
      url = URL.createObjectURL(blob);
      activeDownloadUrls.add(url);

      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = exported.fileName;
      anchor.rel = 'noopener';
      anchor.className = 'sr-only';
      document.body.appendChild(anchor);
      anchor.click();

      // Allow Chromium's download dispatch microtask/tick to capture the Blob before revoking
      await new Promise((resolve) => setTimeout(resolve, 0));

      const s = exported.stats;
      inlineStatus =
        `Exported ${exported.fileName} (${formatBytes(exported.byteSize)}) — ` +
        `${pluralize(s.books, 'volume')}, ${pluralize(s.progress, 'progress record')}, ` +
        `${pluralize(s.bookmarks, 'bookmark')}, ${pluralize(s.illustrationUnlocks, 'unlocked illustration')}, ` +
        `${pluralize(s.manualEpisodeOverrides, 'manual episode chapter')}, ${pluralize(s.settings, 'setting')}.`;
      announce(`Backup exported as ${exported.fileName}.`);
      showToast(`Exported ${exported.fileName}`);
    } catch (err) {
      inlineError = err?.userMessage || err?.message || 'Failed to export JSON backup.';
      announce(inlineError);
      showToast('Backup export failed');
    } finally {
      if (anchor && anchor.isConnected) {
        anchor.remove();
      }
      if (url && activeDownloadUrls.has(url)) {
        URL.revokeObjectURL(url);
        activeDownloadUrls.delete(url);
      }
      busy = false;
      busyLabel = '';
      renderBackupCardContent();
    }
  }

  async function handleFileSelected(file) {
    if (!file || busy || isStorageDegraded()) return;
    const mySeq = ++inspectSeq;
    busy = true;
    busyLabel = `Validating "${file.name || 'backup.json'}"…`;
    inlineError = '';
    inlineStatus = '';
    closeReplaceDialog({ restoreFocus: false });
    renderBackupCardContent();

    try {
      const result = await backupStore.inspectBackupFile(file, { mode: 'merge' });
      if (mySeq !== inspectSeq) return;
      stagedRawText = result.rawText;
      stagedFileName = result.fileName;
      stagedByteSize = result.byteSize;
      selectedMode = 'merge';
      inspected = { validated: result.validated, plan: result.plan };
      inlineError = '';
      const matched = result.plan.summary.matchedBookCount;
      const unmatched = result.plan.summary.unmatchedBookCount;
      announce(
        `Backup preview ready for ${stagedFileName}: ${pluralize(matched, 'matched volume')}` +
          (unmatched > 0 ? `, ${pluralize(unmatched, 'unmatched volume')}.` : '.')
      );
    } catch (err) {
      if (mySeq !== inspectSeq) return;
      clearStagedPreview();
      inlineError = err?.userMessage || err?.message || 'Selected backup file is invalid.';
      announce(inlineError);
      showToast('Backup file rejected');
    } finally {
      busy = false;
      busyLabel = '';
      renderBackupCardContent();
    }
  }

  async function handleModeSelect(nextMode) {
    if (busy || !stagedRawText || nextMode === selectedMode) return;
    if (nextMode !== 'merge' && nextMode !== 'replace') return;
    busy = true;
    busyLabel = 'Updating restore preview…';
    renderBackupCardContent();
    try {
      await replanStagedPreview({ mode: nextMode });
      announce(
        nextMode === 'merge'
          ? 'Restore mode set to Merge (keep newer and preserve existing data).'
          : 'Restore mode set to Replace User State (confirmation required before applying).'
      );
    } finally {
      busy = false;
      busyLabel = '';
      renderBackupCardContent();
    }
  }

  async function executeRestorePlan() {
    if (busy || !inspected?.plan || isStorageDegraded()) return;
    const planToApply = inspected.plan;
    const appliedMode = planToApply.mode;
    const appliedFileName = stagedFileName;

    busy = true;
    busyLabel = appliedMode === 'replace' ? 'Replacing user state…' : 'Merging backup…';
    inlineError = '';
    syncReplaceDialogBusyState();
    renderBackupCardContent();

    let succeeded = false;
    try {
      const committed = await backupStore.applyBackupRestore(planToApply);
      closeReplaceDialog({ restoreFocus: false });
      // Guardrail #2: Clear staged preview cleanly after a successful restore
      clearStagedPreview();

      const sum = committed.summary;
      const modeWord = appliedMode === 'replace' ? 'Replaced user state' : 'Merged backup';
      inlineStatus =
        `${modeWord} from ${appliedFileName || 'backup file'} — ` +
        `${pluralize(sum.matchedBookCount, 'matched volume')}, ` +
        `${pluralize(sum.progress.added + sum.progress.updated, 'progress update')}, ` +
        `${pluralize(sum.bookmarks.added + sum.bookmarks.updated, 'bookmark update')}, ` +
        `${pluralize(sum.illustrationUnlocks.added + sum.illustrationUnlocks.updated, 'illustration unlock')}` +
        (sum.unmatchedBookCount > 0
          ? ` (${pluralize(sum.unmatchedBookCount, 'unmatched volume')} skipped safely).`
          : '.');

      announce(inlineStatus);
      showToast(appliedMode === 'replace' ? 'Backup replaced user state' : 'Backup merged cleanly');
      await refreshSummary();
      succeeded = true;
    } catch (err) {
      closeReplaceDialog({ restoreFocus: false });
      inlineError = err?.userMessage || err?.message || 'Backup restore failed and rolled back cleanly.';
      announce(inlineError);
      showToast('Backup restore failed');
    } finally {
      busy = false;
      busyLabel = '';
      renderBackupCardContent();
      if (succeeded) {
        onAfterRestore?.();
      }
    }
  }

  function syncReplaceDialogBusyState() {
    if (!replaceDialogEl) return;
    const cancelBtn = replaceDialogEl.querySelector('#btn-backup-replace-cancel');
    const confirmBtn = replaceDialogEl.querySelector('#btn-backup-replace-confirm');
    if (cancelBtn instanceof HTMLButtonElement) {
      cancelBtn.disabled = busy;
    }
    if (confirmBtn instanceof HTMLButtonElement) {
      confirmBtn.disabled = busy;
      confirmBtn.setAttribute('aria-busy', String(busy));
      confirmBtn.textContent = busy ? 'Replacing…' : 'Confirm Replace';
    }
  }

  function openReplaceConfirmDialog(triggerEl) {
    if (!inspected?.plan || busy) return;
    closeReplaceDialog({ restoreFocus: false });

    const plan = inspected.plan;
    const sum = plan.summary;
    replaceTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : document.getElementById('btn-backup-apply');
    replaceDialogOpen = true;

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-backup-replace-cancel',
      textContent: 'Cancel',
      onClick: () => {
        if (busy) return;
        closeReplaceDialog({ restoreFocus: true });
        announce('Replace restore canceled.');
      },
    });

    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn--danger',
      id: 'btn-backup-replace-confirm',
      textContent: 'Confirm Replace',
      'aria-busy': 'false',
      onClick: () => {
        executeRestorePlan();
      },
    });

    const bullets = [
      `Replaces Settings (${sum.settings.cleared} current), Reading Progress (${sum.progress.cleared} current), Bookmarks & Notes (${sum.bookmarks.cleared} current), and Illustration Unlock states (${sum.illustrationUnlocks.reset} currently unlocked) with this backup.`,
      `Your ${pluralize(sum.localBooksPreservedCount, 'imported EPUB volume')} in the Library will NOT be deleted, and original EPUB files & illustration artwork remain untouched.`,
      sum.manualEpisodeOverrides.resetChapters > 0
        ? `${pluralize(sum.manualEpisodeOverrides.resetChapters, 'local chapter')} with manual episode edits not in this backup will be rebuilt cleanly into automatic episodes.`
        : 'All local volumes will retain valid virtual episodes after restore.',
    ];
    if (sum.unmatchedBookCount > 0) {
      bullets.push(
        `${pluralize(sum.unmatchedBookCount, 'backed-up volume')} not imported locally will be skipped safely without creating broken or orphaned entries.`
      );
    }

    replaceDialogEl = el(
      'div',
      {
        className: 'backup-dialog',
        id: 'backup-replace-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': 'backup-replace-title',
        'aria-describedby': 'backup-replace-desc',
      },
      [
        el('div', { className: 'backup-dialog-header' }, [
          el('span', { className: 'backup-dialog-icon', 'aria-hidden': 'true' }, [
            createIcon('shieldAlert', 'icon'),
          ]),
          el('h2', {
            className: 'backup-dialog-title',
            id: 'backup-replace-title',
            textContent: 'Replace Local User State?',
          }),
        ]),
        el('p', {
          className: 'backup-dialog-desc',
          id: 'backup-replace-desc',
          textContent: `Review what replacing user state from "${stagedFileName}" will change before confirming:`,
        }),
        el(
          'ul',
          { className: 'backup-dialog-list' },
          bullets.map((line) => el('li', { textContent: line }))
        ),
        el('div', { className: 'backup-dialog-actions' }, [cancelBtn, confirmBtn]),
      ]
    );

    replaceBackdropEl = el(
      'div',
      {
        className: 'backup-dialog-backdrop',
        id: 'backup-replace-backdrop',
        onClick: (event) => {
          if (event.target === replaceBackdropEl && !busy) {
            closeReplaceDialog({ restoreFocus: true });
            announce('Replace restore canceled.');
          }
        },
      },
      [replaceDialogEl]
    );

    if (document.body) {
      if (prevBodyOverflow === null) {
        prevBodyOverflow = document.body.style.overflow;
      }
      document.body.style.overflow = 'hidden';
      document.body.appendChild(replaceBackdropEl);
    }

    dialogKeydownHandler = (event) => {
      if (!replaceDialogOpen || !replaceDialogEl) return;
      if (event.key === 'Tab') {
        const focusables = getFocusableElements(replaceDialogEl);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey) {
          if (document.activeElement === first || !replaceDialogEl.contains(document.activeElement)) {
            event.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !replaceDialogEl.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', dialogKeydownHandler, true);

    // Default safely to Cancel
    cancelBtn.focus();
    announce('Replace confirmation dialog opened. Cancel is focused by default.');
  }

  function buildPlanMetricTile(label, primaryText, detailText, testId) {
    return el('div', { className: 'backup-plan-tile', id: testId }, [
      el('span', { className: 'backup-plan-label', textContent: label }),
      el('span', { className: 'backup-plan-value', textContent: primaryText }),
      detailText ? el('span', { className: 'backup-plan-detail', textContent: detailText }) : null,
    ]);
  }

  function buildDryRunPreviewNode() {
    if (!inspected?.plan) return null;
    const plan = inspected.plan;
    const sum = plan.summary;
    const isReplace = plan.mode === 'replace';

    const modeMergeBtn = el(
      'button',
      {
        type: 'button',
        className: 'backup-mode-pill',
        id: 'btn-backup-mode-merge',
        'aria-pressed': String(!isReplace),
        disabled: busy,
        onClick: () => handleModeSelect('merge'),
      },
      [
        el('span', { className: 'backup-mode-pill-title', textContent: 'Merge (Recommended)' }),
        el('span', { className: 'backup-mode-pill-sub', textContent: 'Keep newer & preserve existing' }),
      ]
    );

    const modeReplaceBtn = el(
      'button',
      {
        type: 'button',
        className: 'backup-mode-pill',
        id: 'btn-backup-mode-replace',
        'aria-pressed': String(isReplace),
        disabled: busy,
        onClick: () => handleModeSelect('replace'),
      },
      [
        el('span', { className: 'backup-mode-pill-title', textContent: 'Replace User State' }),
        el('span', { className: 'backup-mode-pill-sub', textContent: 'Overwrite state; keep local EPUBs' }),
      ]
    );

    const unmatchedBox =
      plan.unmatchedBooks.length > 0
        ? el('div', { className: 'backup-unmatched-box', id: 'backup-unmatched-box', role: 'status' }, [
            el('div', { className: 'backup-unmatched-head' }, [
              createIcon('warning', 'icon icon--sm'),
              el('strong', {
                textContent: `${pluralize(plan.unmatchedBooks.length, 'backed-up volume')} not imported locally`,
              }),
            ]),
            el('p', {
              className: 'backup-unmatched-copy',
              textContent:
                'These volumes will be skipped safely without creating broken or orphaned entries. Re-import their EPUBs first if you want their reading data restored:',
            }),
            el(
              'ul',
              { className: 'backup-unmatched-list' },
              plan.unmatchedBooks.map((u) =>
                el('li', {
                  textContent: u.fileName ? `${u.title} (${u.fileName})` : u.title,
                })
              )
            ),
          ])
        : null;

    const nonUnmatchedWarnings = plan.warnings.filter(
      (w) => !w.includes('not imported locally and will be skipped')
    );
    const warningsBox =
      nonUnmatchedWarnings.length > 0
        ? el('div', { className: 'backup-warnings-box', id: 'backup-warnings-list', role: 'status' }, [
            el('strong', { textContent: 'Validation notices' }),
            el(
              'ul',
              { className: 'backup-warnings-ul' },
              nonUnmatchedWarnings.map((w) => el('li', { textContent: w }))
            ),
          ])
        : null;

    const progressPrimary = isReplace
      ? `${sum.progress.added + sum.progress.updated} restored`
      : `+${sum.progress.added} added · ${sum.progress.updated} updated`;
    const progressDetail = isReplace
      ? `Replaces ${sum.progress.cleared} local${sum.progress.skipped ? ` · ${sum.progress.skipped} skipped` : ''}`
      : `${sum.progress.preserved} preserved${sum.progress.skipped ? ` · ${sum.progress.skipped} skipped` : ''}`;

    const bmPrimary = isReplace
      ? `${sum.bookmarks.added + sum.bookmarks.updated} restored`
      : `+${sum.bookmarks.added} added · ${sum.bookmarks.updated} updated`;
    const bmDetail = isReplace
      ? `Replaces ${sum.bookmarks.cleared} local${sum.bookmarks.skipped ? ` · ${sum.bookmarks.skipped} skipped` : ''}`
      : `${sum.bookmarks.preserved} preserved${sum.bookmarks.skipped ? ` · ${sum.bookmarks.skipped} skipped` : ''}`;

    const illPrimary = isReplace
      ? `${sum.illustrationUnlocks.added + sum.illustrationUnlocks.updated} unlocked`
      : `+${sum.illustrationUnlocks.added} unlocked · ${sum.illustrationUnlocks.updated} upgraded`;
    const illDetail = isReplace
      ? `Resets ${sum.illustrationUnlocks.reset} local · blobs untouched`
      : `${sum.illustrationUnlocks.preserved} kept · blobs untouched`;

    const epPrimary = `${sum.manualEpisodeOverrides.applied} manual ${sum.manualEpisodeOverrides.applied === 1 ? 'chapter' : 'chapters'}`;
    const epDetail =
      sum.manualEpisodeOverrides.resetChapters > 0
        ? `${sum.manualEpisodeOverrides.resetChapters} local manual reset to auto`
        : sum.manualEpisodeOverrides.skipped > 0
          ? `${sum.manualEpisodeOverrides.skipped} unmatched skipped`
          : 'All chapters valid';

    const settingsPrimary = isReplace
      ? `${sum.settings.added + sum.settings.updated} restored`
      : `${sum.settings.added + sum.settings.updated} updated`;
    const settingsDetail = isReplace
      ? `Replaces ${sum.settings.cleared} local`
      : `${sum.settings.preserved} already matching`;

    const applyBtn = el(
      'button',
      {
        type: 'button',
        className: isReplace ? 'btn btn--danger' : 'btn btn--primary',
        id: 'btn-backup-apply',
        disabled: busy || isStorageDegraded(),
        'aria-busy': String(busy),
        onClick: (event) => {
          if (busy) return;
          if (isReplace) {
            openReplaceConfirmDialog(event.currentTarget);
          } else {
            executeRestorePlan();
          }
        },
      },
      [
        createIcon(isReplace ? 'shieldAlert' : 'checkCircle', 'icon icon--sm'),
        el('span', {
          textContent: busy
            ? busyLabel || 'Applying…'
            : isReplace
              ? 'Replace User State…'
              : 'Apply Merge Restore',
        }),
      ]
    );

    const discardBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-backup-clear',
      disabled: busy,
      textContent: 'Discard Preview',
      onClick: () => {
        if (busy) return;
        clearStagedPreview();
        inlineError = '';
        renderBackupCardContent();
        announce('Backup preview discarded.');
      },
    });

    return el('div', { className: 'backup-preview-panel', id: 'backup-preview-panel' }, [
      el('div', { className: 'backup-preview-header' }, [
        el('div', { className: 'backup-preview-title-group' }, [
          el('h3', { className: 'backup-preview-title', textContent: 'Dry-Run Restore Preview' }),
          el('p', {
            className: 'backup-preview-meta',
            id: 'backup-preview-meta',
            textContent: `${stagedFileName} (${formatBytes(stagedByteSize)}) · Schema v${plan.schemaVersion} · Exported ${formatDateTime(plan.exportedAt)}`,
          }),
        ]),
        el('span', {
          className: 'backup-match-badge',
          id: 'backup-matched-summary',
          textContent: `${sum.matchedBookCount} matched · ${sum.unmatchedBookCount} unmatched`,
        }),
      ]),

      el(
        'div',
        {
          className: 'backup-mode-group',
          role: 'group',
          'aria-label': 'Restore conflict resolution mode',
        },
        [modeMergeBtn, modeReplaceBtn]
      ),

      el('p', {
        className: 'backup-mode-explanation',
        id: 'backup-mode-explanation',
        textContent: isReplace
          ? 'Replace overwrites Settings, Reading Progress, Bookmarks, Illustration Unlocks, and Manual Episode Overrides with this backup. Local EPUB volumes are never deleted, and reset manual overrides rebuild into clean automatic episodes.'
          : 'Merge keeps your newer reading progress and bookmarks, unions illustration unlocks monotonically (preferring reading unlocks), and preserves existing local items not in this backup.',
      }),

      el('div', { className: 'backup-plan-grid', id: 'backup-plan-grid' }, [
        buildPlanMetricTile(
          'Volumes Matched',
          `${sum.matchedBookCount} of ${sum.matchedBookCount + sum.unmatchedBookCount}`,
          `${pluralize(sum.localBooksPreservedCount, 'local volume')} preserved`,
          'plan-tile-books'
        ),
        buildPlanMetricTile('Reading Progress', progressPrimary, progressDetail, 'plan-tile-progress'),
        buildPlanMetricTile('Bookmarks & Notes', bmPrimary, bmDetail, 'plan-tile-bookmarks'),
        buildPlanMetricTile('Illustration Unlocks', illPrimary, illDetail, 'plan-tile-illustrations'),
        buildPlanMetricTile('Manual Episodes', epPrimary, epDetail, 'plan-tile-episodes'),
        buildPlanMetricTile('Settings', settingsPrimary, settingsDetail, 'plan-tile-settings'),
      ]),

      unmatchedBox,
      warningsBox,

      el('div', { className: 'backup-preview-actions' }, [applyBtn, discardBtn]),
    ]);
  }

  function renderBackupCardContent() {
    if (!mounted || !backupCardHost) return;

    const degraded = isStorageDegraded();
    backupCardHost.setAttribute('aria-busy', String(busy));

    const fileInput = el('input', {
      type: 'file',
      id: 'backup-file-input',
      className: 'sr-only',
      accept: '.json,application/json',
      disabled: busy || degraded,
      onChange: (event) => {
        const input = event.currentTarget;
        const file = input?.files?.[0] || null;
        if (input) input.value = '';
        if (file) {
          handleFileSelected(file);
        }
      },
    });

    const exportBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--primary',
        id: 'btn-backup-export',
        disabled: busy || degraded,
        'aria-busy': String(busy),
        onClick: () => handleExportClick(),
      },
      [
        createIcon('download', 'icon icon--sm'),
        el('span', { textContent: busy && busyLabel.startsWith('Exporting') ? 'Exporting…' : 'Export JSON Backup' }),
      ]
    );

    const importBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--secondary',
        id: 'btn-backup-import',
        disabled: busy || degraded,
        'aria-busy': String(busy),
        onClick: () => {
          if (busy || degraded) return;
          fileInput.click();
        },
      },
      [
        createIcon('upload', 'icon icon--sm'),
        el('span', { textContent: busy && busyLabel.startsWith('Validating') ? 'Validating…' : 'Import Backup File…' }),
      ]
    );

    const degradedNotice = degraded
      ? el('div', { className: 'backup-alert backup-alert--error', id: 'backup-degraded-alert', role: 'alert' }, [
          createIcon('warning', 'icon icon--sm'),
          el('span', {
            textContent:
              'Offline IndexedDB storage is unavailable in this session, so backups cannot be exported or restored.',
          }),
        ])
      : null;

    const errorNode = inlineError
      ? el('div', { className: 'backup-alert backup-alert--error', id: 'backup-inline-error', role: 'alert' }, [
          createIcon('warning', 'icon icon--sm'),
          el('span', { textContent: inlineError }),
        ])
      : null;

    const statusNode = inlineStatus
      ? el('div', { className: 'backup-alert backup-alert--success', id: 'backup-inline-status', role: 'status' }, [
          createIcon('checkCircle', 'icon icon--sm'),
          el('span', { textContent: inlineStatus }),
        ])
      : null;

    backupCardHost.replaceChildren(
      ...[
        el('h2', { className: 'card-heading', textContent: 'Backup & Restore' }),
        el('p', {
          className: 'card-caption',
          textContent:
            'Export or restore a memory-safe JSON backup of your reading progress, bookmarks, quotes, scene notes, illustration unlocks, manual episode edits, volume metadata, and settings. Original EPUB binaries stay local and re-link automatically when imported.',
        }),
        degradedNotice,
        el('div', { className: 'backup-actions-row' }, [exportBtn, importBtn, fileInput]),
        errorNode,
        statusNode,
        buildDryRunPreviewNode(),
      ].filter(Boolean)
    );
  }

  function renderSummaryCardContent() {
    if (!mounted || !summaryCardHost) return;

    const s = summary;
    const rows = [
      ['Imported Volumes', s ? String(s.booksCount) : '—', 'summary-books-count'],
      ['Bookmarks, Quotes & Notes', s ? String(s.bookmarksCount) : '—', 'summary-bookmarks-count'],
      [
        'Unlocked Illustrations',
        s ? `${s.unlockedIllustrationsCount} / ${s.totalIllustrationsCount}` : '—',
        'summary-illustrations-count',
      ],
      ['Active Progress Records', s ? String(s.progressCount) : '—', 'summary-progress-count'],
      ['Manual Episode Chapters', s ? String(s.manualOverrideChaptersCount) : '—', 'summary-overrides-count'],
      ['Stored EPUB Footprint', s ? formatBytes(s.totalEpubBytes) : '—', 'summary-epub-footprint'],
    ];

    summaryCardHost.replaceChildren(
      ...[
        el('h2', { className: 'card-heading', textContent: 'User Data Summary' }),
        el('p', {
          className: 'card-caption',
          textContent:
            'Live snapshot of your local reading data included in JSON backups alongside your stored EPUB footprint.',
        }),
        summaryError
          ? el('p', { className: 'backup-summary-note', role: 'alert', textContent: summaryError })
          : null,
        el(
          'dl',
          { className: 'spec-list', id: 'user-data-summary-list' },
          rows.map(([label, val, id]) =>
            el('div', { className: 'spec-row' }, [
              el('dt', { className: 'spec-key', textContent: label }),
              el('dd', { className: 'spec-val', id, textContent: val }),
            ])
          )
        ),
      ].filter(Boolean)
    );
  }

  function attachEventListeners() {
    if (eventUnsubs.length > 0 || !events) return;

    const onLibraryMutated = () => {
      refreshSummary();
      // Guardrail #2: Re-plan any staged dry-run preview against the updated library snapshot
      if (!busy && stagedRawText) {
        replanStagedPreview({ mode: selectedMode, silentError: true });
      }
    };

    const onDataMutated = () => {
      refreshSummary();
    };

    eventUnsubs.push(
      events.on('library:changed', onLibraryMutated),
      events.on('epub:imported', onLibraryMutated),
      events.on('bookmarks:changed', onDataMutated),
      events.on('illustrations:updated', onDataMutated),
      events.on('reader:progress', onDataMutated),
      events.on('backup:restored', onDataMutated)
    );
  }

  /**
   * Create fresh host card elements for `#/settings` and bind the stateful controller.
   * Preserves staged preview state across Settings re-renders.
   */
  function createSettingsCards() {
    mounted = true;
    attachEventListeners();

    backupCardHost = el('div', {
      className: 'surface-card backup-card',
      id: 'card-backup-restore',
      'aria-busy': String(busy),
    });

    summaryCardHost = el('div', {
      className: 'surface-card',
      id: 'card-user-data-summary',
    });

    renderBackupCardContent();
    renderSummaryCardContent();
    refreshSummary();

    return {
      backupCard: backupCardHost,
      summaryCard: summaryCardHost,
    };
  }

  function handleEscape() {
    if (replaceDialogOpen) {
      if (busy) return true;
      closeReplaceDialog({ restoreFocus: true });
      announce('Replace restore canceled.');
      return true;
    }
    return false;
  }

  function isModalOpen() {
    return replaceDialogOpen;
  }

  function unmount() {
    mounted = false;
    backupCardHost = null;
    summaryCardHost = null;
    closeReplaceDialog({ restoreFocus: false });
    revokeAllDownloadUrls();
    for (const unsub of eventUnsubs) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors
      }
    }
    eventUnsubs.length = 0;
  }

  return Object.freeze({
    createSettingsCards,
    refreshSummary,
    getSummary: () => summary,
    handleEscape,
    isModalOpen,
    unmount,
  });
}
