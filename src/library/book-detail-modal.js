/**
 * Responsive Book Details, Metadata Editor, Cover Management & Delete Confirmation
 * Modal / Side-Panel / Bottom-Sheet Controller (Phase 4 — Stage 3).
 *
 * Contracts strictly upheld:
 * - Zero `innerHTML`, zero inline scripts/styles, zero external CDNs (strict CSP).
 * - Never writes to `STORES.PROGRESS` (reading progress is strictly read-only).
 * - Never modifies immutable EPUB binaries in `STORES.EPUB_FILES`.
 * - Live cover preview runs Stage 1 binary validation first AND guards `<img>`
 *   decode via `onload`/`onerror`, immediately revoking any failed preview URL
 *   and blocking Save (Guardrail #1).
 * - Full dialog accessibility: `role="dialog"`/`"alertdialog"`, `aria-modal`,
 *   `inert` on `#app-shell`, `Tab`/`Shift+Tab` focus trap, `Escape` hierarchy,
 *   scroll lock, and resilient focus restoration after edits/deletes (Guardrail #2).
 * - Honest disabled Phase 6 placeholder for Read / Continue Reading.
 */

import { createIcon } from '../ui/icons.js';
import { formatBytes } from '../db/quota.js';
import { READING_STATUSES, VALID_MANUAL_STATUSES } from './query.js';
import { createFallbackCoverElement } from './fallback-cover.js';

const DETAIL_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

const STATUS_LABELS = Object.freeze({
  [READING_STATUSES.NOT_STARTED]: 'Not Started',
  [READING_STATUSES.READING]: 'Currently Reading',
  [READING_STATUSES.COMPLETED]: 'Completed',
});

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * Pure date formatting helper for Book Details specifications.
 * @param {unknown} timestamp
 * @param {string} [emptyLabel]
 * @returns {string}
 */
export function formatDetailDate(timestamp, emptyLabel = 'Unknown') {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return emptyLabel;
  try {
    return DETAIL_DATE_FORMAT.format(new Date(timestamp));
  } catch {
    return emptyLabel;
  }
}

/**
 * Pure client-side validation for Metadata Editor form inputs.
 * Mirrors Stage 1 `libraryStore.updateBookMetadata` rules.
 *
 * @param {Record<string, any>} values
 */
export function validateMetadataFormInput(values = {}) {
  const title = String(values.title ?? '').trim();
  if (!title) {
    return Object.freeze({
      valid: false,
      field: 'title',
      error: 'Title is required and cannot be empty.',
      patch: null,
    });
  }

  const rawManual = String(values.manualStatus ?? 'auto').trim();
  let manualStatus = null;
  if (rawManual && rawManual !== 'auto') {
    if (!VALID_MANUAL_STATUSES.includes(rawManual)) {
      return Object.freeze({
        valid: false,
        field: 'manualStatus',
        error: 'Invalid reading status selection.',
        patch: null,
      });
    }
    manualStatus = rawManual;
  }

  return Object.freeze({
    valid: true,
    field: null,
    error: null,
    patch: Object.freeze({
      title,
      author: String(values.author ?? '').trim(),
      series: String(values.series ?? '').trim(),
      volume: String(values.volume ?? '').trim(),
      publisher: String(values.publisher ?? '').trim(),
      language: String(values.language ?? '').trim(),
      description: String(values.description ?? '').trim(),
      manualStatus,
    }),
  });
}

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

function getCoverRevision(book) {
  return `${book?.coverUpdatedAt || book?.updatedAt || 0}:${book?.hasCover ? 1 : 0}:${book?.hasCustomCover ? 1 : 0}`;
}

function formatSeriesLine(book) {
  const series = String(book?.series ?? '').trim();
  const vol = String(book?.volume ?? '').trim();
  if (!series && !vol) return '';
  const volLabel = vol
    ? /^vol/i.test(vol) || vol.startsWith('#')
      ? vol
      : `Vol. ${vol}`
    : '';
  if (series && volLabel) return `${series} · ${volLabel}`;
  return series || volLabel;
}

function formatEpisodeCountLabel(bookDetail, episodeLoadState) {
  if (Number.isInteger(bookDetail?.episodeCount)) {
    return bookDetail.hasManualEpisodeEdits
      ? `${bookDetail.episodeCount} (customized)`
      : String(bookDetail.episodeCount);
  }
  if (episodeLoadState === 'generating') {
    return 'Generating…';
  }
  return 'Not generated yet';
}

/**
 * @param {{
 *   libraryStore: ReturnType<import('./library-store.js').createLibraryStore>,
 *   coverCache: ReturnType<import('./cover-cache.js').createCoverCache>,
 *   episodeStore?: ReturnType<import('../episodes/episode-store.js').createEpisodeStore> | null,
 *   appShell?: HTMLElement | null,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 *   onSyncLibrary?: () => Promise<void> | void,
 *   onEpisodesGenerated?: (bookId: string) => void,
 *   onReadBook?: ((bookId: string) => void) | null,
 *   onAfterClose?: (info: { bookId: string | null, deleted: boolean, preferAction: boolean, fallbackIndex: number, preferredSeries: string }) => void,
 *   getBookRenderIndex?: (bookId: string) => number,
 * }} deps
 */
export function createBookDetailModal({
  libraryStore,
  coverCache,
  episodeStore = null,
  appShell = document.getElementById('app-shell'),
  announce = () => {},
  showToast = () => {},
  onSyncLibrary = async () => {},
  onEpisodesGenerated = null,
  onReadBook = null,
  onAfterClose = () => {},
  getBookRenderIndex = () => 0,
}) {
  let isOpenState = false;
  let openSeq = 0;
  let previewSeq = 0;
  let busy = false;

  /** @type {'details' | 'edit' | 'cover' | 'delete'} */
  let mode = 'details';
  /** @type {string | null} */
  let activeBookId = null;
  /** @type {Record<string, any> | null} */
  let detail = null;
  /** @type {string | null} */
  let loadErrorMsg = null;
  /** @type {'idle' | 'generating' | 'ready' | 'unavailable'} */
  let episodeLoadState = 'idle';

  // Trigger metadata for resilient focus restoration (Guardrail #2)
  let triggerPreferAction = false;
  let triggerFallbackIndex = 0;
  let preferredSeriesAfterClose = '';

  // Staged cover preview state (strictly isolated from coverCache)
  /** @type {File | null} */
  let stagedFile = null;
  /** @type {string | null} */
  let stagedPreviewUrl = null;
  let stagedDecodeReady = false;
  let stagedMetaText = '';
  let coverErrorMsg = null;

  // Mounted DOM nodes
  let backdropEl = null;
  let dialogEl = null;

  function revokeStagedPreview() {
    previewSeq += 1;
    if (stagedPreviewUrl) {
      try {
        URL.revokeObjectURL(stagedPreviewUrl);
      } catch {
        // Ignore revoke errors
      }
      stagedPreviewUrl = null;
    }
    stagedFile = null;
    stagedDecodeReady = false;
    stagedMetaText = '';
  }

  function getFocusableElements() {
    if (!dialogEl) return [];
    return Array.from(dialogEl.querySelectorAll(FOCUSABLE_SELECTOR)).filter((node) => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.closest('[hidden]')) return false;
      if (node.classList.contains('sr-only')) return false;
      const style = window.getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden';
    });
  }

  function handleDialogKeydown(event) {
    if (!isOpenState || !dialogEl) return;
    if (event.key !== 'Tab') return;

    const focusables = getFocusableElements();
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

  function setBackgroundLocked(locked) {
    document.documentElement.classList.toggle('modal-open', locked);
    if (appShell) {
      if (locked) {
        appShell.setAttribute('aria-hidden', 'true');
        appShell.inert = true;
      } else {
        appShell.removeAttribute('aria-hidden');
        appShell.inert = false;
      }
    }
  }

  function hydrateDetailCover(slot, book, seq) {
    slot.replaceChildren(createFallbackCoverElement(book, { compact: false }));
    if (!book?.hasCover || !coverCache) return;

    const revision = getCoverRevision(book);
    const makeImg = (url) => {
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
            slot.replaceChildren(createFallbackCoverElement(book, { compact: false }));
          }
        },
        { once: true }
      );
      return img;
    };

    const peeked = coverCache.peek(book.id, revision);
    if (peeked) {
      if (peeked.status === 'ready' && peeked.url) {
        slot.replaceChildren(makeImg(peeked.url));
      }
      return;
    }

    coverCache
      .getCover(book.id, revision)
      .then((res) => {
        if (!isOpenState || seq !== openSeq || !slot.isConnected) return;
        if (res && res.status === 'ready' && res.url) {
          slot.replaceChildren(makeImg(res.url));
        }
      })
      .catch(() => {
        // Fallback cover stays rendered
      });
  }

  function buildModalHeader(titleText, { showBack = false, backId = 'btn-detail-back' } = {}) {
    const startChildren = [];
    if (showBack) {
      startChildren.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--ghost book-modal-back-btn',
            id: backId,
            disabled: busy,
            onClick: () => {
              if (busy) return;
              revokeStagedPreview();
              coverErrorMsg = null;
              mode = 'details';
              renderModalContent({ focusSelector: '#btn-close-book-detail' });
              announce('Returned to book details.');
            },
          },
          [createIcon('chevronLeft', 'icon icon--sm'), 'Details']
        )
      );
    }
    startChildren.push(
      el('h2', {
        className: 'book-modal-heading',
        id: 'book-detail-heading',
        textContent: titleText,
      })
    );

    return el('header', { className: 'book-modal-header' }, [
      el('div', { className: 'book-modal-header-start' }, startChildren),
      el(
        'button',
        {
          type: 'button',
          className: 'icon-btn book-modal-close-btn',
          id: 'btn-close-book-detail',
          'aria-label': 'Close book details',
          title: 'Close (Escape)',
          disabled: busy,
          onClick: () => close({ restoreFocus: true }),
        },
        [createIcon('close', 'icon')]
      ),
    ]);
  }

  function buildDetailsView() {
    if (loadErrorMsg) {
      return [
        buildModalHeader('Book Details'),
        el('div', { className: 'book-modal-body' }, [
          el('div', { className: 'storage-notice storage-notice--warning', role: 'alert' }, [
            createIcon('warning', 'icon icon--sm'),
            el('span', { textContent: loadErrorMsg }),
          ]),
        ]),
      ];
    }

    if (!detail) {
      return [
        buildModalHeader('Book Details'),
        el('div', { className: 'book-modal-body', role: 'status', 'aria-label': 'Loading book details' }, [
          el('div', { className: 'detail-loading-placeholder', textContent: 'Loading book details…' }),
        ]),
      ];
    }

    const reading = detail.reading;
    const statusKey = reading?.displayStatus || READING_STATUSES.NOT_STARTED;
    const statusLabel = STATUS_LABELS[statusKey] || 'Not Started';
    const hasPercent = reading?.percent !== null && reading?.percent !== undefined;
    const percentRounded = hasPercent ? Math.max(0, Math.min(100, Math.round(reading.percent))) : null;
    const seriesLine = formatSeriesLine(detail);

    const coverSlot = el('div', { className: 'detail-cover-slot', id: 'detail-cover-slot' });
    hydrateDetailCover(coverSlot, detail, openSeq);

    const coverBadges = [];
    if (detail.coverInfo?.isCustom) {
      coverBadges.push(
        el('span', {
          className: 'detail-custom-cover-tag',
          id: 'detail-custom-cover-tag',
          textContent: 'Custom Cover',
        })
      );
    }

    const progressSection = hasPercent
      ? (() => {
          const fill = el('span', { className: 'book-progress-fill' });
          fill.style.setProperty('--book-pct', `${percentRounded}%`);
          return el('div', { className: 'detail-progress-block', id: 'detail-book-progress' }, [
            el('div', { className: 'detail-progress-labels' }, [
              el('span', { textContent: 'Reading progress' }),
              el('span', { className: 'detail-progress-pct', textContent: `${percentRounded}%` }),
            ]),
            el(
              'div',
              {
                className: 'book-progress-bar detail-progress-bar',
                role: 'progressbar',
                'aria-label': `Reading progress: ${percentRounded}%`,
                'aria-valuemin': '0',
                'aria-valuemax': '100',
                'aria-valuenow': String(percentRounded),
              },
              [fill]
            ),
          ]);
        })()
      : el('p', {
          className: 'detail-progress-none',
          id: 'detail-book-progress',
          textContent: 'No reading progress yet',
        });

    const isContinue =
      (hasPercent && percentRounded > 0 && percentRounded < 100) ||
      statusKey === READING_STATUSES.READING;
    const readBtnLabel = isContinue ? 'Continue Reading' : 'Read Volume';

    const statusDetailText =
      reading?.statusSource === 'manual'
        ? `${statusLabel} (manual override · display only)`
        : `${statusLabel} (automatic)`;

    const specRows = [
      ['Author', detail.author || 'Unknown Author', 'detail-spec-author'],
      ['Series', detail.series || 'Standalone', 'detail-spec-series'],
      ['Volume', detail.volume || '—', 'detail-spec-volume'],
      ['Publisher', detail.publisher || 'Not specified', 'detail-spec-publisher'],
      ['Language', detail.language || 'Not specified', 'detail-spec-language'],
      ['Date Added', formatDetailDate(detail.addedAt, 'Unknown'), 'detail-spec-added'],
      ['Last Opened', formatDetailDate(reading?.lastReadAt, 'Not opened yet'), 'detail-spec-opened'],
      ['Chapters', String(detail.chapterCount ?? 0), 'detail-spec-chapters'],
      ['Episodes', formatEpisodeCountLabel(detail, episodeLoadState), 'detail-spec-episodes'],
      ['Paragraphs', String(detail.paragraphCount ?? 0), 'detail-spec-paragraphs'],
      ['Illustrations', String(detail.illustrationCount ?? 0), 'detail-spec-illustrations'],
      [
        'Reading Progress',
        hasPercent ? `${percentRounded}%` : 'No reading progress yet',
        'detail-spec-progress',
      ],
      ['Reading Status', statusDetailText, 'detail-spec-status'],
    ];

    return [
      buildModalHeader('Book Details'),
      el('div', { className: 'book-modal-body' }, [
        el('div', { className: 'detail-hero' }, [
          el('div', { className: 'detail-cover-wrap' }, [
            el('div', { className: 'detail-cover-frame' }, [coverSlot]),
            ...coverBadges,
          ]),
          el('div', { className: 'detail-hero-summary' }, [
            el('h3', {
              className: 'detail-book-title',
              id: 'detail-book-title',
              textContent: detail.title || 'Untitled Volume',
            }),
            el('p', {
              className: 'detail-book-author',
              id: 'detail-book-author',
              textContent: detail.author || 'Unknown Author',
            }),
            seriesLine
              ? el('p', {
                  className: 'detail-book-series',
                  id: 'detail-book-series',
                  textContent: seriesLine,
                })
              : null,
            el('div', { className: 'detail-status-row' }, [
              el('span', {
                className: `book-status-badge book-status-badge--${statusKey}`,
                id: 'detail-book-status',
                textContent: statusLabel,
              }),
              reading?.statusSource === 'manual'
                ? el('span', {
                    className: 'detail-manual-note',
                    textContent: 'Manual status',
                  })
                : null,
            ]),
            progressSection,
          ]),
        ]),

        el('div', { className: 'detail-read-cta-box' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary detail-read-btn',
              id: 'btn-detail-read',
              disabled: !onReadBook,
              onClick: () => {
                if (!detail?.id || !onReadBook) return;
                const targetBookId = detail.id;
                const targetTitle = detail.title || 'volume';
                close({ restoreFocus: false, force: true });
                announce(`Opening ${targetTitle} in Reader.`);
                onReadBook(targetBookId);
              },
            },
            [createIcon('bookOpen', 'icon icon--sm'), readBtnLabel]
          ),
        ]),

        el('div', { className: 'detail-action-grid', role: 'group', 'aria-label': 'Book management actions' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary',
              id: 'btn-detail-edit',
              onClick: () => {
                mode = 'edit';
                renderModalContent({ focusSelector: '#edit-title' });
                announce('Editing book metadata.');
              },
            },
            [createIcon('edit', 'icon icon--sm'), 'Edit Metadata']
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary',
              id: 'btn-detail-cover',
              onClick: () => {
                revokeStagedPreview();
                coverErrorMsg = null;
                mode = 'cover';
                renderModalContent({ focusSelector: '#btn-choose-cover' });
                announce('Managing book cover.');
              },
            },
            [createIcon('image', 'icon icon--sm'), 'Change Cover']
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--danger-outline',
              id: 'btn-detail-delete',
              onClick: () => {
                mode = 'delete';
                renderModalContent({ focusSelector: '#btn-delete-cancel' });
                announce(`Confirm deletion of ${detail.title || 'this book'}.`);
              },
            },
            [createIcon('trash', 'icon icon--sm'), 'Delete Book']
          ),
        ]),

        el('section', { className: 'detail-section', 'aria-labelledby': 'detail-meta-heading' }, [
          el('h3', {
            className: 'section-label detail-section-heading',
            id: 'detail-meta-heading',
            textContent: 'Book Information',
          }),
          el(
            'dl',
            { className: 'detail-spec-grid' },
            specRows.map(([label, val, id]) =>
              el('div', { className: 'detail-spec-item' }, [
                el('dt', { className: 'detail-spec-key', textContent: label }),
                el('dd', { className: 'detail-spec-val', id, textContent: val }),
              ])
            )
          ),
        ]),

        el('section', { className: 'detail-section', 'aria-labelledby': 'detail-desc-heading' }, [
          el('h3', {
            className: 'section-label detail-section-heading',
            id: 'detail-desc-heading',
            textContent: 'Description',
          }),
          el('p', {
            className: detail.description
              ? 'detail-description'
              : 'detail-description detail-description--empty',
            id: 'detail-book-description',
            textContent: detail.description || 'No description provided.',
          }),
        ]),
      ]),
    ];
  }

  function buildEditView() {
    if (!detail) return buildDetailsView();

    const formErrorBanner = el('div', {
      className: 'storage-notice storage-notice--warning detail-inline-alert',
      id: 'metadata-form-error',
      role: 'alert',
      hidden: true,
    });

    const titleError = el('p', {
      className: 'detail-field-error',
      id: 'edit-title-error',
      role: 'alert',
      hidden: true,
    });

    const titleInput = el('input', {
      type: 'text',
      id: 'edit-title',
      name: 'title',
      className: 'detail-input',
      required: true,
      maxlength: '400',
      value: detail.title || '',
      onInput: () => {
        titleInput.removeAttribute('aria-invalid');
        titleInput.removeAttribute('aria-describedby');
        titleError.hidden = true;
        titleError.textContent = '';
        formErrorBanner.hidden = true;
      },
    });

    const authorInput = el('input', {
      type: 'text',
      id: 'edit-author',
      name: 'author',
      className: 'detail-input',
      maxlength: '400',
      value: detail.author || '',
      placeholder: 'Unknown Author',
    });

    const seriesInput = el('input', {
      type: 'text',
      id: 'edit-series',
      name: 'series',
      className: 'detail-input',
      maxlength: '300',
      value: detail.series || '',
      placeholder: 'Optional series name',
    });

    const volumeInput = el('input', {
      type: 'text',
      id: 'edit-volume',
      name: 'volume',
      className: 'detail-input',
      maxlength: '80',
      value: detail.volume || '',
      placeholder: 'e.g. 1, 2.5',
    });

    const publisherInput = el('input', {
      type: 'text',
      id: 'edit-publisher',
      name: 'publisher',
      className: 'detail-input',
      maxlength: '300',
      value: detail.publisher || '',
      placeholder: 'Optional publisher',
    });

    const languageInput = el('input', {
      type: 'text',
      id: 'edit-language',
      name: 'language',
      className: 'detail-input',
      maxlength: '64',
      value: detail.language || '',
      placeholder: 'e.g. en, ja',
    });

    const currentManual = detail.reading?.manualStatus || 'auto';
    const manualStatusSelect = el(
      'select',
      {
        id: 'edit-manual-status',
        name: 'manualStatus',
        className: 'library-select library-select--full',
        'aria-describedby': 'edit-manual-status-hint',
      },
      [
        el('option', {
          value: 'auto',
          textContent: `Automatic (${STATUS_LABELS[detail.reading?.automaticStatus] || 'Not Started'} from progress)`,
          selected: currentManual === 'auto',
        }),
        el('option', {
          value: READING_STATUSES.NOT_STARTED,
          textContent: 'Not Started (manual display)',
          selected: currentManual === READING_STATUSES.NOT_STARTED,
        }),
        el('option', {
          value: READING_STATUSES.READING,
          textContent: 'Currently Reading (manual display)',
          selected: currentManual === READING_STATUSES.READING,
        }),
        el('option', {
          value: READING_STATUSES.COMPLETED,
          textContent: 'Completed (manual display)',
          selected: currentManual === READING_STATUSES.COMPLETED,
        }),
      ]
    );

    const descInput = el('textarea', {
      id: 'edit-description',
      name: 'description',
      className: 'detail-textarea',
      rows: '5',
      maxlength: '8000',
      placeholder: 'Optional synopsis or notes about this volume…',
    });
    descInput.value = detail.description || '';

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-edit-cancel',
      textContent: 'Cancel',
      onClick: () => {
        if (busy) return;
        mode = 'details';
        renderModalContent({ focusSelector: '#btn-detail-edit' });
        announce('Canceled metadata editing.');
      },
    });

    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn--primary',
      id: 'btn-edit-save',
      textContent: 'Save Changes',
    });

    const handleSubmit = async (event) => {
      event.preventDefault();
      if (busy || !activeBookId) return;

      const check = validateMetadataFormInput({
        title: titleInput.value,
        author: authorInput.value,
        series: seriesInput.value,
        volume: volumeInput.value,
        publisher: publisherInput.value,
        language: languageInput.value,
        description: descInput.value,
        manualStatus: manualStatusSelect.value,
      });

      if (!check.valid) {
        if (check.field === 'title') {
          titleInput.setAttribute('aria-invalid', 'true');
          titleInput.setAttribute('aria-describedby', 'edit-title-error');
          titleError.textContent = check.error;
          titleError.hidden = false;
          titleInput.focus();
        } else {
          formErrorBanner.replaceChildren(
            createIcon('warning', 'icon icon--sm'),
            el('span', { textContent: check.error })
          );
          formErrorBanner.hidden = false;
        }
        announce(check.error);
        return;
      }

      busy = true;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      cancelBtn.disabled = true;
      const closeBtn = document.getElementById('btn-close-book-detail');
      const backBtn = document.getElementById('btn-edit-back');
      if (closeBtn) closeBtn.setAttribute('disabled', '');
      if (backBtn) backBtn.setAttribute('disabled', '');

      try {
        await libraryStore.updateBookMetadata(activeBookId, check.patch);
        const fresh = await libraryStore.getBookDetail(activeBookId);
        await onSyncLibrary();
        busy = false;
        if (fresh) {
          detail = fresh;
          preferredSeriesAfterClose = fresh.series || '';
        }
        mode = 'details';
        renderModalContent({ focusSelector: '#btn-detail-edit' });
        announce(`Saved metadata for "${detail?.title || check.patch.title}".`);
        showToast('Metadata saved');
      } catch (error) {
        busy = false;
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Changes';
        cancelBtn.disabled = false;
        if (closeBtn) closeBtn.removeAttribute('disabled');
        if (backBtn) backBtn.removeAttribute('disabled');
        const msg = error?.userMessage || error?.message || 'Failed to save metadata changes.';
        formErrorBanner.replaceChildren(
          createIcon('warning', 'icon icon--sm'),
          el('span', { textContent: msg })
        );
        formErrorBanner.hidden = false;
        announce(msg);
      }
    };

    const form = el(
      'form',
      {
        className: 'detail-form',
        id: 'metadata-edit-form',
        novalidate: true,
        onSubmit: handleSubmit,
      },
      [
        el('p', {
          className: 'detail-form-hint-banner',
          textContent:
            'Updates local library metadata only. Your original EPUB file is preserved untouched.',
        }),
        formErrorBanner,
        el('div', { className: 'detail-field' }, [
          el('label', { className: 'detail-field-label', for: 'edit-title' }, [
            'Title ',
            el('span', { className: 'detail-required-mark', 'aria-hidden': 'true', textContent: '*' }),
          ]),
          titleInput,
          titleError,
        ]),
        el('div', { className: 'detail-field' }, [
          el('label', { className: 'detail-field-label', for: 'edit-author', textContent: 'Author' }),
          authorInput,
        ]),
        el('div', { className: 'detail-field-row' }, [
          el('div', { className: 'detail-field' }, [
            el('label', { className: 'detail-field-label', for: 'edit-series', textContent: 'Series' }),
            seriesInput,
          ]),
          el('div', { className: 'detail-field' }, [
            el('label', { className: 'detail-field-label', for: 'edit-volume', textContent: 'Volume Number' }),
            volumeInput,
          ]),
        ]),
        el('div', { className: 'detail-field-row' }, [
          el('div', { className: 'detail-field' }, [
            el('label', { className: 'detail-field-label', for: 'edit-publisher', textContent: 'Publisher' }),
            publisherInput,
          ]),
          el('div', { className: 'detail-field' }, [
            el('label', { className: 'detail-field-label', for: 'edit-language', textContent: 'Language' }),
            languageInput,
          ]),
        ]),
        el('div', { className: 'detail-field' }, [
          el('label', {
            className: 'detail-field-label',
            for: 'edit-manual-status',
            textContent: 'Reading Status (Display Override)',
          }),
          manualStatusSelect,
          el('p', {
            className: 'detail-field-hint',
            id: 'edit-manual-status-hint',
            textContent:
              'Optional display override for bookshelf organization. Never alters stored reading progress.',
          }),
        ]),
        el('div', { className: 'detail-field' }, [
          el('label', { className: 'detail-field-label', for: 'edit-description', textContent: 'Description' }),
          descInput,
        ]),
        el('div', { className: 'book-modal-footer' }, [cancelBtn, saveBtn]),
      ]
    );

    return [
      buildModalHeader('Edit Metadata', { showBack: true, backId: 'btn-edit-back' }),
      el('div', { className: 'book-modal-body' }, [form]),
    ];
  }

  function buildCoverView() {
    if (!detail) return buildDetailsView();

    const previewSlot = el('div', { className: 'cover-preview-slot', id: 'cover-preview-slot' });
    const previewMeta = el('p', {
      className: 'cover-preview-meta',
      id: 'cover-preview-meta',
      textContent: stagedMetaText || (detail.coverInfo?.isCustom
        ? 'Showing current custom cover.'
        : detail.coverInfo?.hasCover
          ? 'Showing original extracted EPUB cover.'
          : 'No cover stored — showing generated fallback cover.'),
    });

    const errorBanner = el(
      'div',
      {
        className: 'storage-notice storage-notice--warning detail-inline-alert',
        id: 'cover-error-alert',
        role: 'alert',
        hidden: !coverErrorMsg,
      },
      coverErrorMsg
        ? [createIcon('warning', 'icon icon--sm'), el('span', { textContent: coverErrorMsg })]
        : []
    );

    const saveBtn = el('button', {
      type: 'button',
      className: 'btn btn--primary',
      id: 'btn-cover-save',
      disabled: !stagedDecodeReady || !stagedFile || busy,
      textContent: 'Save Cover',
    });

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-cover-cancel',
      disabled: busy,
      textContent: 'Cancel',
      onClick: () => {
        if (busy) return;
        revokeStagedPreview();
        coverErrorMsg = null;
        mode = 'details';
        renderModalContent({ focusSelector: '#btn-detail-cover' });
        announce('Canceled cover changes.');
      },
    });

    const showCoverError = (message) => {
      coverErrorMsg = message;
      errorBanner.replaceChildren(
        createIcon('warning', 'icon icon--sm'),
        el('span', { textContent: message })
      );
      errorBanner.hidden = false;
      announce(message);
    };

    const clearCoverError = () => {
      coverErrorMsg = null;
      errorBanner.hidden = true;
      errorBanner.replaceChildren();
    };

    const renderCurrentCoverInPreview = () => {
      hydrateDetailCover(previewSlot, detail, openSeq);
      previewMeta.textContent = detail.coverInfo?.isCustom
        ? 'Showing current custom cover.'
        : detail.coverInfo?.hasCover
          ? 'Showing original extracted EPUB cover.'
          : 'No cover stored — showing generated fallback cover.';
    };

    if (stagedPreviewUrl && stagedDecodeReady) {
      const stagedImg = el('img', {
        className: 'book-cover-img',
        id: 'cover-preview-img',
        src: stagedPreviewUrl,
        alt: 'Staged new cover preview',
      });
      previewSlot.replaceChildren(stagedImg);
    } else {
      renderCurrentCoverInPreview();
    }

    const handleCandidateFile = async (file) => {
      if (!file || busy) return;
      revokeStagedPreview();
      clearCoverError();
      saveBtn.disabled = true;

      const myPreviewSeq = previewSeq;

      try {
        // Binary magic-byte validation BEFORE allocating any preview Object URL
        const validated = await libraryStore.validateCoverFile(file);
        if (!isOpenState || mode !== 'cover' || myPreviewSeq !== previewSeq) return;

        const objectUrl = URL.createObjectURL(validated.blob);
        stagedPreviewUrl = objectUrl;
        stagedFile = file;
        stagedDecodeReady = false;
        previewMeta.textContent = 'Decoding image preview…';

        // Guardrail #1: Verify real browser image decode before enabling Save
        const previewImg = document.createElement('img');
        previewImg.className = 'book-cover-img';
        previewImg.id = 'cover-preview-img';
        previewImg.alt = 'Preview of selected replacement cover';
        previewImg.decoding = 'async';

        previewImg.addEventListener(
          'load',
          () => {
            if (!isOpenState || mode !== 'cover' || myPreviewSeq !== previewSeq || stagedPreviewUrl !== objectUrl) {
              return;
            }
            stagedDecodeReady = true;
            stagedMetaText = `Preview ready · ${validated.mimeType} · ${formatBytes(validated.byteSize)} · ${previewImg.naturalWidth}×${previewImg.naturalHeight}px`;
            previewMeta.textContent = stagedMetaText;
            saveBtn.disabled = false;
            announce('Cover preview ready to save.');
          },
          { once: true }
        );

        previewImg.addEventListener(
          'error',
          () => {
            if (stagedPreviewUrl === objectUrl) {
              revokeStagedPreview();
            }
            saveBtn.disabled = true;
            if (previewSlot.isConnected) {
              renderCurrentCoverInPreview();
            }
            showCoverError(
              'This image appears corrupted or truncated and could not be decoded. Please choose a valid JPEG, PNG, WebP, or GIF image.'
            );
          },
          { once: true }
        );

        previewImg.src = objectUrl;
        previewSlot.replaceChildren(previewImg);
      } catch (error) {
        revokeStagedPreview();
        saveBtn.disabled = true;
        renderCurrentCoverInPreview();
        showCoverError(
          error?.userMessage ||
            error?.message ||
            'Unsupported cover image. Choose a valid JPEG, PNG, WebP, or GIF file.'
        );
      }
    };

    const fileInput = el('input', {
      type: 'file',
      id: 'cover-file-input',
      className: 'sr-only',
      accept: '.jpg,.jpeg,.png,.webp,.gif,image/jpeg,image/png,image/webp,image/gif',
      onChange: (event) => {
        const input = event.target;
        const picked = input.files && input.files[0];
        input.value = '';
        if (picked) {
          handleCandidateFile(picked);
        }
      },
    });

    saveBtn.addEventListener('click', async () => {
      if (busy || !activeBookId || !stagedFile || !stagedDecodeReady) return;
      const fileToSave = stagedFile;
      busy = true;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      cancelBtn.disabled = true;
      const closeBtn = document.getElementById('btn-close-book-detail');
      const backBtn = document.getElementById('btn-cover-back');
      const restoreBtn = document.getElementById('btn-restore-cover');
      if (closeBtn) closeBtn.setAttribute('disabled', '');
      if (backBtn) backBtn.setAttribute('disabled', '');
      if (restoreBtn) restoreBtn.setAttribute('disabled', '');

      try {
        await libraryStore.replaceBookCover(activeBookId, fileToSave);
        revokeStagedPreview();
        const fresh = await libraryStore.getBookDetail(activeBookId);
        await onSyncLibrary();
        busy = false;
        if (fresh) detail = fresh;
        mode = 'details';
        renderModalContent({ focusSelector: '#btn-detail-cover' });
        announce(`Updated cover for "${detail?.title || 'book'}".`);
        showToast('Cover updated');
      } catch (error) {
        busy = false;
        saveBtn.disabled = !stagedDecodeReady || !stagedFile;
        saveBtn.textContent = 'Save Cover';
        cancelBtn.disabled = false;
        if (closeBtn) closeBtn.removeAttribute('disabled');
        if (backBtn) backBtn.removeAttribute('disabled');
        if (restoreBtn) restoreBtn.removeAttribute('disabled');
        showCoverError(error?.userMessage || error?.message || 'Failed to save replacement cover.');
      }
    });

    const restoreSection = detail.coverInfo?.isCustom
      ? el('div', { className: 'cover-restore-box' }, [
          el('p', {
            className: 'cover-restore-copy',
            textContent: detail.coverInfo.hasOriginalEpubCover
              ? 'A custom cover is active. Removing it will restore the original cover extracted from your EPUB.'
              : 'A custom cover is active. Removing it will restore the generated typographic fallback cover.',
          }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary',
              id: 'btn-restore-cover',
              disabled: busy,
              onClick: async () => {
                if (busy || !activeBookId) return;
                busy = true;
                revokeStagedPreview();
                const btn = document.getElementById('btn-restore-cover');
                if (btn) btn.setAttribute('disabled', '');
                saveBtn.disabled = true;
                cancelBtn.disabled = true;
                try {
                  const res = await libraryStore.restoreBookCover(activeBookId);
                  const fresh = await libraryStore.getBookDetail(activeBookId);
                  await onSyncLibrary();
                  busy = false;
                  if (fresh) detail = fresh;
                  mode = 'details';
                  renderModalContent({ focusSelector: '#btn-detail-cover' });
                  const msg = res.restoredOriginal
                    ? 'Restored original EPUB cover.'
                    : 'Removed custom cover; using generated fallback cover.';
                  announce(msg);
                  showToast(msg);
                } catch (error) {
                  busy = false;
                  if (btn) btn.removeAttribute('disabled');
                  cancelBtn.disabled = false;
                  showCoverError(
                    error?.userMessage || error?.message || 'Failed to restore original cover.'
                  );
                }
              },
            },
            [
              createIcon('rotateCcw', 'icon icon--sm'),
              detail.coverInfo.hasOriginalEpubCover
                ? 'Restore Original EPUB Cover'
                : 'Remove Custom Cover (Use Fallback)',
            ]
          ),
        ])
      : null;

    const dropArea = el(
      'div',
      {
        className: 'cover-manage-stage',
        id: 'cover-dropzone',
        onDragover: (event) => {
          event.preventDefault();
          if (!busy) event.currentTarget.classList.add('cover-manage-stage--dragover');
        },
        onDragleave: (event) => {
          event.currentTarget.classList.remove('cover-manage-stage--dragover');
        },
        onDrop: (event) => {
          event.preventDefault();
          event.currentTarget.classList.remove('cover-manage-stage--dragover');
          if (busy) return;
          const dropped = event.dataTransfer?.files?.[0];
          if (dropped) {
            handleCandidateFile(dropped);
          }
        },
      },
      [
        el('div', { className: 'cover-preview-frame' }, [previewSlot]),
        previewMeta,
        fileInput,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--secondary',
            id: 'btn-choose-cover',
            disabled: busy,
            onClick: () => fileInput.click(),
          },
          [createIcon('image', 'icon icon--sm'), 'Choose Image File']
        ),
        el('p', {
          className: 'detail-field-hint',
          textContent:
            'Accepted formats: JPEG, PNG, WebP, or GIF (up to 25 MB). Validated via binary headers; SVG and script files are rejected. Original EPUB is never modified.',
        }),
      ]
    );

    return [
      buildModalHeader('Change Cover', { showBack: true, backId: 'btn-cover-back' }),
      el('div', { className: 'book-modal-body' }, [
        errorBanner,
        dropArea,
        restoreSection,
        el('div', { className: 'book-modal-footer' }, [cancelBtn, saveBtn]),
      ]),
    ];
  }

  function buildDeleteView() {
    if (!detail) return buildDetailsView();

    const errorBanner = el('div', {
      className: 'storage-notice storage-notice--warning detail-inline-alert',
      id: 'delete-error-alert',
      role: 'alert',
      hidden: true,
    });

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn--secondary',
      id: 'btn-delete-cancel',
      disabled: busy,
      textContent: 'Cancel',
      onClick: () => {
        if (busy) return;
        mode = 'details';
        renderModalContent({ focusSelector: '#btn-detail-delete' });
        announce('Deletion canceled.');
      },
    });

    const confirmBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--danger',
        id: 'btn-delete-confirm',
        disabled: busy,
        onClick: async () => {
          if (busy || !activeBookId) return;
          const bookIdToDelete = activeBookId;
          const deletedTitle = detail?.title || 'Book';
          busy = true;
          confirmBtn.disabled = true;
          confirmBtn.textContent = 'Deleting…';
          cancelBtn.disabled = true;
          const closeBtn = document.getElementById('btn-close-book-detail');
          const backBtn = document.getElementById('btn-delete-back');
          if (closeBtn) closeBtn.setAttribute('disabled', '');
          if (backBtn) backBtn.setAttribute('disabled', '');

          try {
            await libraryStore.deleteBook(bookIdToDelete);
            await onSyncLibrary();
            busy = false;
            close({ restoreFocus: true, deleted: true, force: true });
            announce(`Deleted "${deletedTitle}" and all associated stored data.`);
            showToast(`Deleted: ${deletedTitle}`);
          } catch (error) {
            busy = false;
            confirmBtn.disabled = false;
            confirmBtn.replaceChildren(createIcon('trash', 'icon icon--sm'), 'Delete Permanently');
            cancelBtn.disabled = false;
            if (closeBtn) closeBtn.removeAttribute('disabled');
            if (backBtn) backBtn.removeAttribute('disabled');
            const msg = error?.userMessage || error?.message || 'Failed to delete book from IndexedDB.';
            errorBanner.replaceChildren(
              createIcon('warning', 'icon icon--sm'),
              el('span', { textContent: msg })
            );
            errorBanner.hidden = false;
            announce(msg);
          }
        },
      },
      [createIcon('trash', 'icon icon--sm'), 'Delete Permanently']
    );

    return [
      buildModalHeader('Delete Book', { showBack: true, backId: 'btn-delete-back' }),
      el('div', { className: 'book-modal-body' }, [
        errorBanner,
        el('div', { className: 'delete-confirm-card' }, [
          el('div', { className: 'delete-confirm-icon' }, [createIcon('warning', 'icon icon--lg')]),
          el('h3', {
            className: 'delete-confirm-title',
            textContent: `Delete "${detail.title || 'Untitled Volume'}"?`,
          }),
          el('p', {
            className: 'delete-confirm-body',
            id: 'delete-confirm-desc',
            textContent: `This permanently deletes the imported EPUB file along with all stored chapters (${detail.chapterCount ?? 0}), paragraphs (${detail.paragraphCount ?? 0}), illustrations (${detail.illustrationCount ?? 0}), covers, bookmarks, and reading progress for this book from IndexedDB. Unrelated books and global settings remain untouched.`,
          }),
        ]),
        el('div', { className: 'book-modal-footer' }, [cancelBtn, confirmBtn]),
      ]),
    ];
  }

  function renderModalContent({ focusSelector = null } = {}) {
    if (!isOpenState || !dialogEl) return;

    const isAlert = mode === 'delete';
    dialogEl.setAttribute('role', isAlert ? 'alertdialog' : 'dialog');
    dialogEl.setAttribute('aria-labelledby', 'book-detail-heading');
    if (isAlert) {
      dialogEl.setAttribute('aria-describedby', 'delete-confirm-desc');
    } else {
      dialogEl.removeAttribute('aria-describedby');
    }

    let children;
    if (mode === 'edit') {
      children = buildEditView();
    } else if (mode === 'cover') {
      children = buildCoverView();
    } else if (mode === 'delete') {
      children = buildDeleteView();
    } else {
      children = buildDetailsView();
    }

    dialogEl.replaceChildren(...children);

    if (focusSelector) {
      const target = dialogEl.querySelector(focusSelector);
      if (target instanceof HTMLElement && !target.hasAttribute('disabled')) {
        target.focus();
        return;
      }
    }
    const closeBtn = dialogEl.querySelector('#btn-close-book-detail');
    if (closeBtn instanceof HTMLElement) {
      closeBtn.focus();
    } else {
      dialogEl.focus();
    }
  }

  function mountPortalDom() {
    if (backdropEl && backdropEl.isConnected) return;

    dialogEl = el('div', {
      className: 'book-modal-panel',
      id: 'book-detail-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'book-detail-heading',
      tabindex: '-1',
      onKeydown: handleDialogKeydown,
    });

    backdropEl = el(
      'div',
      {
        className: 'book-modal-backdrop',
        id: 'book-detail-backdrop',
        onClick: (event) => {
          if (event.target === backdropEl && !busy) {
            close({ restoreFocus: true });
          }
        },
      },
      [dialogEl]
    );

    const toastRegion = document.getElementById('toast-region');
    if (toastRegion && toastRegion.parentNode) {
      toastRegion.parentNode.insertBefore(backdropEl, toastRegion);
    } else {
      document.body.appendChild(backdropEl);
    }
  }

  async function hydrateLegacyEpisodes(targetBookId, seq) {
    if (!episodeStore || typeof episodeStore.ensureBookEpisodes !== 'function') {
      return;
    }
    try {
      const ensured = await episodeStore.ensureBookEpisodes(targetBookId);
      if (!isOpenState || seq !== openSeq || activeBookId !== targetBookId) return;

      const count = Number.isInteger(ensured?.book?.episodeCount)
        ? ensured.book.episodeCount
        : Array.isArray(ensured?.episodes)
          ? ensured.episodes.length
          : null;

      episodeLoadState = count !== null ? 'ready' : 'unavailable';

      if (detail && detail.id === targetBookId && count !== null) {
        detail = Object.freeze({
          ...detail,
          episodeCount: count,
          episodesGeneratedAt: ensured?.book?.episodesGeneratedAt ?? detail.episodesGeneratedAt,
          episodeSettingsSnapshot:
            ensured?.book?.episodeSettingsSnapshot ?? detail.episodeSettingsSnapshot,
          hasManualEpisodeEdits: Boolean(ensured?.book?.hasManualEpisodeEdits),
        });
      }

      // Guardrail #1: only patch DOM text in place if still on Details subview AND node is connected
      if (mode === 'details') {
        const epNode = document.getElementById('detail-spec-episodes');
        if (epNode && epNode.isConnected) {
          epNode.textContent = formatEpisodeCountLabel(detail, episodeLoadState);
        }
      }

      if (ensured?.generated) {
        onEpisodesGenerated?.(targetBookId);
      }
    } catch {
      if (!isOpenState || seq !== openSeq || activeBookId !== targetBookId) return;
      episodeLoadState = 'unavailable';
      if (mode === 'details') {
        const epNode = document.getElementById('detail-spec-episodes');
        if (epNode && epNode.isConnected) {
          epNode.textContent = formatEpisodeCountLabel(detail, episodeLoadState);
        }
      }
    }
  }

  async function open(bookId, triggerEl = null) {
    if (!bookId || !libraryStore) return;
    if (busy) return;

    const mySeq = ++openSeq;
    revokeStagedPreview();
    coverErrorMsg = null;
    loadErrorMsg = null;
    episodeLoadState = 'idle';
    activeBookId = bookId;
    detail = null;
    mode = 'details';

    triggerPreferAction = Boolean(
      triggerEl instanceof HTMLElement && triggerEl.hasAttribute('data-book-action')
    );
    const idx = getBookRenderIndex(bookId);
    triggerFallbackIndex = idx >= 0 ? idx : 0;
    preferredSeriesAfterClose = '';

    isOpenState = true;
    mountPortalDom();
    setBackgroundLocked(true);
    renderModalContent({ focusSelector: '#btn-close-book-detail' });

    try {
      const loaded = await libraryStore.getBookDetail(bookId);
      if (!isOpenState || mySeq !== openSeq) return;
      let needsLazyEpisodes = false;
      if (!loaded) {
        loadErrorMsg = 'This book could not be found in IndexedDB.';
        detail = null;
        episodeLoadState = 'idle';
      } else {
        detail = loaded;
        preferredSeriesAfterClose = loaded.series || '';
        if (Number.isInteger(loaded.episodeCount)) {
          episodeLoadState = 'ready';
        } else if (episodeStore && typeof episodeStore.ensureBookEpisodes === 'function') {
          episodeLoadState = 'generating';
          needsLazyEpisodes = true;
        } else {
          episodeLoadState = 'unavailable';
        }
      }
      renderModalContent({ focusSelector: '#btn-close-book-detail' });
      if (loaded) {
        announce(`Opened details for "${loaded.title}".`);
        if (needsLazyEpisodes) {
          hydrateLegacyEpisodes(bookId, mySeq);
        }
      }
    } catch (error) {
      if (!isOpenState || mySeq !== openSeq) return;
      loadErrorMsg = error?.userMessage || error?.message || 'Failed to load book details.';
      renderModalContent({ focusSelector: '#btn-close-book-detail' });
      announce(loadErrorMsg);
    }
  }

  function close({ restoreFocus = true, deleted = false, force = false } = {}) {
    if (!isOpenState) return false;
    if (busy && !force) return false;

    const closedBookId = activeBookId;
    const preferAction = triggerPreferAction;
    const fallbackIndex = triggerFallbackIndex;
    const preferredSeries = preferredSeriesAfterClose;

    openSeq += 1;
    isOpenState = false;
    busy = false;
    activeBookId = null;
    detail = null;
    mode = 'details';
    loadErrorMsg = null;
    coverErrorMsg = null;
    episodeLoadState = 'idle';
    revokeStagedPreview();

    if (backdropEl && backdropEl.parentNode) {
      backdropEl.parentNode.removeChild(backdropEl);
    }
    backdropEl = null;
    dialogEl = null;

    setBackgroundLocked(false);

    if (restoreFocus) {
      onAfterClose({
        bookId: deleted ? null : closedBookId,
        deleted,
        preferAction,
        fallbackIndex,
        preferredSeries,
      });
    }
    return true;
  }

  function handleEscape() {
    if (!isOpenState) return false;
    if (busy) return true; // Consume Escape safely while a write transaction is in flight
    if (mode !== 'details') {
      revokeStagedPreview();
      coverErrorMsg = null;
      const returnSelector =
        mode === 'edit'
          ? '#btn-detail-edit'
          : mode === 'cover'
            ? '#btn-detail-cover'
            : '#btn-detail-delete';
      mode = 'details';
      renderModalContent({ focusSelector: returnSelector });
      announce('Returned to book details.');
      return true;
    }
    close({ restoreFocus: true });
    announce('Closed book details.');
    return true;
  }

  function cleanup() {
    revokeStagedPreview();
  }

  return Object.freeze({
    open,
    close,
    handleEscape,
    cleanup,
    isOpen: () => isOpenState,
  });
}
