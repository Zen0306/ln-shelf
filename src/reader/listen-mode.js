/**
 * Mode C: Controlled Web Speech API Listen / Auto-Advance TTS View (Phase 6 — Stage 3).
 *
 * Responsibilities:
 * - Present active beat spotlight (or inline illustration) alongside an
 *   interactive highlighted episode transcript synchronized with `readerState`.
 * - Provide transport controls (`Prev`, `Play / Pause / Resume`, `Stop`, `Next`),
 *   persisted speed pills (`1.0×`, `1.25×`, `1.5×`, `1.75×`), async
 *   `voiceschanged` voice picker with fallback, and `15`/`30`-min sleep timer.
 * - Refinement #2: When an episode contains 0 speakable words (illustration-only),
 *   render the illustration cleanly with an honest notice (`#listen-illustration-notice`)
 *   and direct `Next Episode` / `Previous Episode` actions instead of hanging or
 *   silently skipping past the art.
 * - Display an honest mobile background-speech disclosure notice (`#listen-bg-notice`).
 * - Strictly zero `innerHTML` and strictly read-only `STORES.ILLUSTRATIONS`.
 */

import { createIcon } from '../ui/icons.js';
import {
  SETTING_KEYS,
  VALID_TTS_RATES,
} from '../db/settings-store.js';
import {
  estimateDurationSeconds,
  formatDurationLabel,
} from '../episodes/duration.js';
import {
  TTS_STATUSES,
  SLEEP_TIMER_PRESETS,
  prepareSpeakableText,
  formatCountdownSeconds,
} from '../tts/tts-controller.js';
import { renderParagraphContent } from './content-renderer.js';

const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="switch"], [role="dialog"]';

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

function isEditableElement(target) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT')
  );
}

function formatRateLabel(rate) {
  return Number.isInteger(rate) ? `${rate}.0×` : `${rate}×`;
}

function rateButtonId(rate) {
  return `btn-tts-rate-${String(rate).replace('.', '_')}`;
}

function statusBadgeLabel(ttsSnap) {
  if (!ttsSnap.supported || ttsSnap.status === TTS_STATUSES.UNSUPPORTED) {
    return 'Speech Unavailable';
  }
  if (ttsSnap.isIllustrationOnly) {
    return 'Illustration Only';
  }
  switch (ttsSnap.status) {
    case TTS_STATUSES.SPEAKING:
      return 'Speaking';
    case TTS_STATUSES.PAUSED:
      return 'Paused';
    case TTS_STATUSES.ERROR:
      return 'Playback Error';
    case TTS_STATUSES.STOPPED:
      return 'Stopped';
    default:
      return 'Ready';
  }
}

/**
 * @param {{
 *   readerState: ReturnType<import('./reader-state.js').createReaderState>,
 *   ttsController: ReturnType<import('../tts/tts-controller.js').createTtsController>,
 *   settings?: ReturnType<import('../db/settings-store.js').createSettingsStore> | null,
 *   illustrationCache: ReturnType<import('./content-renderer.js').createIllustrationUrlCache>,
 *   getPrefs: () => Record<string, any>,
 *   onTrackIllustrationId?: (illId: string) => void,
 *   onIllustrationReached?: (illId: string) => void,
 *   onOpenBookmark?: (triggerEl: HTMLElement | null) => void,
 *   isParagraphBookmarked?: (paragraphId: string) => boolean,
 *   onFootnoteClick?: (fn: Record<string, any>, btn: HTMLButtonElement) => void,
 *   onInternalLinkClick?: (targetRef: Record<string, any>) => void,
 *   onCompleteEpisode?: () => void,
 *   isOverlayOpen?: () => boolean,
 *   announce?: (msg: string) => void,
 *   showToast?: (msg: string) => void,
 * }} deps
 */
export function createListenMode({
  readerState,
  ttsController,
  settings = null,
  illustrationCache,
  getPrefs,
  onTrackIllustrationId = () => {},
  onIllustrationReached = () => {},
  onOpenBookmark = () => {},
  isParagraphBookmarked = () => false,
  onFootnoteClick = () => {},
  onInternalLinkClick = () => {},
  onCompleteEpisode = () => {},
  isOverlayOpen = () => false,
  announce = () => {},
  showToast = () => {},
}) {
  let mounted = false;
  let renderSeq = 0;
  let loadedEpisodeKey = '';

  /** @type {HTMLElement | null} */
  let containerEl = null;
  /** @type {HTMLElement | null} */
  let rootEl = null;
  /** @type {HTMLElement | null} */
  let statusPillEl = null;
  /** @type {HTMLElement | null} */
  let noticeSlotEl = null;
  /** @type {HTMLElement | null} */
  let spotlightSlotEl = null;
  /** @type {HTMLElement | null} */
  let transportSlotEl = null;
  /** @type {HTMLElement | null} */
  let rateSlotEl = null;
  /** @type {HTMLElement | null} */
  let sleepSlotEl = null;
  /** @type {HTMLSelectElement | null} */
  let voiceSelectEl = null;
  /** @type {HTMLElement | null} */
  let transcriptEl = null;

  let lastVoiceSignature = '';
  let lastSpotlightKey = '';
  let keyListenerAttached = false;

  function hydrateListenIllustration(frameEl, para, mySeq) {
    const illId = para?.illustrationId;
    if (!illId) {
      frameEl.replaceChildren(
        el('div', { className: 'reader-illustration-placeholder' }, [
          createIcon('image', 'icon'),
          el('span', { textContent: 'Illustration placeholder' }),
        ])
      );
      return;
    }

    onTrackIllustrationId(illId);

    const renderImg = (entry) => {
      const img = document.createElement('img');
      img.className = 'listen-illustration-img reader-illustration-img';
      img.src = entry.url;
      img.alt = entry.alt || para.text || 'Volume illustration';
      img.decoding = 'async';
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
        renderImg(peeked);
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
        if (!mounted || mySeq !== renderSeq || !frameEl.isConnected) return;
        if (entry && entry.status === 'ready' && entry.url) {
          renderImg(entry);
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
        if (!mounted || mySeq !== renderSeq || !frameEl.isConnected) return;
        frameEl.replaceChildren(
          el('div', { className: 'reader-illustration-placeholder' }, [
            createIcon('image', 'icon'),
            el('span', { textContent: 'Illustration unavailable.' }),
          ])
        );
      });
  }

  function togglePlayPause() {
    const ttsSnap = ttsController.getState();
    if (!ttsSnap.supported || ttsSnap.isIllustrationOnly) return;
    if (ttsSnap.status === TTS_STATUSES.SPEAKING) {
      ttsController.pause();
      announce('Narration paused.');
    } else if (ttsSnap.status === TTS_STATUSES.PAUSED) {
      ttsController.resume();
      announce('Narration resumed.');
    } else {
      const snap = readerState.getState();
      ttsController.play(snap.paragraphIndex);
      announce('Narration started.');
    }
  }

  function handleKeydown(event) {
    if (!mounted || isOverlayOpen()) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;

    const target = event.target;
    if (isEditableElement(target)) return;

    const snap = readerState.getState();
    if (snap.status !== 'ready' || snap.showColdOpen || snap.showEpisodeEnd) return;

    if (event.key === ' ' || event.code === 'Space') {
      if (target instanceof HTMLElement && target.closest(INTERACTIVE_SELECTOR)) return;
      event.preventDefault();
      togglePlayPause();
      return;
    }

    if (event.key === 'ArrowRight') {
      event.preventDefault();
      ttsController.nextBeat();
      return;
    }

    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      ttsController.prevBeat();
    }
  }

  function renderNotices(snap, ttsSnap) {
    if (!noticeSlotEl) return;
    const notices = [];

    if (!ttsSnap.supported || ttsSnap.status === TTS_STATUSES.UNSUPPORTED) {
      notices.push(
        el(
          'div',
          {
            className: 'storage-notice storage-notice--warning listen-notice',
            id: 'listen-unsupported-banner',
            role: 'status',
          },
          [
            createIcon('warning', 'icon icon--sm'),
            el('span', {
              textContent:
                'Web Speech synthesis is unavailable in this browser. Switch to Scroll or VN Box mode to continue reading offline.',
            }),
          ]
        )
      );
    } else if (ttsSnap.isIllustrationOnly) {
      // Refinement #2: Honest non-speaking notice + direct Next/Prev Episode controls
      const prefs = getPrefs();
      const epNum = snap.activeEpisodeIndex + 1;
      const epTotal = snap.episodes.length;
      const isLastEp = snap.activeEpisodeIndex >= epTotal - 1;
      const nextEp = !isLastEp ? snap.episodes[snap.activeEpisodeIndex + 1] : null;
      const prevEp = snap.activeEpisodeIndex > 0 ? snap.episodes[snap.activeEpisodeIndex - 1] : null;

      const illActions = [];
      if (nextEp) {
        const nextDur = formatDurationLabel(
          estimateDurationSeconds(nextEp.wordCount || 0, prefs.wpm)
        );
        illActions.push(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary',
              id: 'btn-listen-ill-next',
              onClick: async () => {
                readerState.markCurrentEpisodeComplete();
                await readerState.goToEpisode(nextEp.id, { showColdOpen: true });
                announce(`Moved to Episode ${epNum + 1}.`);
              },
            },
            [`Next Episode (~${nextDur})`, createIcon('chevronRight', 'icon icon--sm')]
          )
        );
      } else {
        illActions.push(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary',
              id: 'btn-listen-ill-finish',
              onClick: () => onCompleteEpisode(),
            },
            [createIcon('checkCircle', 'icon icon--sm'), 'Complete Volume']
          )
        );
      }
      if (prevEp) {
        illActions.push(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary',
              id: 'btn-listen-ill-prev',
              onClick: async () => {
                await readerState.goToEpisode(prevEp.id, { showColdOpen: false });
                announce(`Moved to Episode ${epNum - 1}.`);
              },
            },
            [createIcon('chevronLeft', 'icon icon--sm'), 'Previous Episode']
          )
        );
      }

      notices.push(
        el(
          'div',
          {
            className: 'listen-illustration-notice',
            id: 'listen-illustration-notice',
            role: 'status',
          },
          [
            el('div', { className: 'listen-illustration-notice-copy' }, [
              createIcon('image', 'icon'),
              el('div', {}, [
                el('p', {
                  className: 'listen-illustration-notice-title',
                  textContent: 'Illustration-only episode',
                }),
                el('p', {
                  className: 'listen-illustration-notice-body',
                  textContent:
                    'This episode contains artwork with no narration text to read aloud. View the illustration below or continue to the next episode.',
                }),
              ]),
            ]),
            el('div', { className: 'listen-illustration-notice-actions' }, illActions),
          ]
        )
      );
    }

    if (ttsSnap.status === TTS_STATUSES.ERROR && ttsSnap.errorMessage) {
      notices.push(
        el(
          'div',
          {
            className: 'storage-notice storage-notice--warning listen-notice',
            id: 'listen-error-banner',
            role: 'alert',
          },
          [
            createIcon('warning', 'icon icon--sm'),
            el('span', { textContent: ttsSnap.errorMessage }),
          ]
        )
      );
    } else if (ttsSnap.noticeKind === 'sleep-expired') {
      notices.push(
        el(
          'div',
          {
            className: 'storage-notice storage-notice--persistent listen-notice',
            id: 'listen-sleep-expired-banner',
            role: 'status',
          },
          [
            createIcon('clock', 'icon icon--sm'),
            el('span', {
              textContent: 'Sleep timer ended — narration stopped and reading position saved.',
            }),
          ]
        )
      );
    }

    noticeSlotEl.replaceChildren(...notices);
  }

  function renderSpotlight(snap, ttsSnap) {
    if (!spotlightSlotEl) return;
    const prefs = getPrefs();
    const beatIdx = snap.paragraphIndex;
    const beatTotal = snap.episodeParagraphs.length;
    const para = snap.episodeParagraphs[beatIdx] || snap.episodeParagraphs[0];
    if (!para) {
      spotlightSlotEl.replaceChildren();
      return;
    }

    const isResumed = Boolean(snap.resumedParagraphId && para.id === snap.resumedParagraphId);
    const isBookmarked = Boolean(isParagraphBookmarked(para.id));
    const nextSpotKey = `${para.id}:${isResumed ? 1 : 0}:${isBookmarked ? 1 : 0}:${prefs.bionicReading ? 1 : 0}:${ttsSnap.status === TTS_STATUSES.SPEAKING ? 1 : 0}`;
    if (nextSpotKey === lastSpotlightKey && spotlightSlotEl.firstChild) {
      return;
    }
    lastSpotlightKey = nextSpotKey;

    if (
      para.type === 'illustration' &&
      para.illustrationId &&
      !snap.showColdOpen &&
      !snap.showEpisodeEnd
    ) {
      onIllustrationReached(para.illustrationId);
    }

    const chapterFootnotes = Array.isArray(snap.activeChapter?.footnotes)
      ? snap.activeChapter.footnotes
      : [];

    const bodyNode = el('div', {
      className: 'listen-spotlight-body reader-article',
      id: 'listen-spotlight-body',
    });

    if (para.type === 'illustration') {
      const frame = el('div', { className: 'listen-illustration-frame' });
      hydrateListenIllustration(frame, para, renderSeq);
      bodyNode.appendChild(frame);
      const caption = String(para.text || '').trim();
      if (caption) {
        bodyNode.appendChild(
          el('p', { className: 'reader-illustration-caption', textContent: caption })
        );
      }
    } else if (para.type === 'hr') {
      bodyNode.appendChild(
        el('div', { className: 'vn-scene-break-beat' }, [
          el('span', { className: 'vn-scene-break-label', textContent: 'Scene Break' }),
          el('hr', { className: 'reader-scene-break' }),
        ])
      );
    } else {
      bodyNode.appendChild(
        renderParagraphContent(para, {
          chapterFootnotes,
          bionicReading: prefs.bionicReading,
          onFootnoteClick: (fn, triggerBtn) => onFootnoteClick(fn, triggerBtn),
          onInternalLinkClick: (targetRef) => onInternalLinkClick(targetRef),
        })
      );
    }

    const listenBookmarkBtn = el(
      'button',
      {
        type: 'button',
        className: `btn btn--ghost listen-bookmark-btn${
          isBookmarked ? ' listen-bookmark-btn--active' : ''
        }`,
        id: 'btn-listen-bookmark',
        'aria-pressed': String(isBookmarked),
        'aria-label': isBookmarked ? 'Edit bookmark or note on active beat' : 'Bookmark or note active beat',
        title: isBookmarked ? 'Edit bookmark or note' : 'Bookmark or note active beat',
        onClick: () => {
          // Intentionally never stops or pauses active TTS playback
          onOpenBookmark(listenBookmarkBtn);
        },
      },
      [
        createIcon(isBookmarked ? 'bookmarkFilled' : 'bookmarks', 'icon icon--sm'),
        el('span', { textContent: isBookmarked ? 'Saved' : 'Bookmark' }),
      ]
    );

    const spotlightCard = el(
      'div',
      {
        className:
          ttsSnap.status === TTS_STATUSES.SPEAKING
            ? 'listen-spotlight listen-spotlight--speaking'
            : 'listen-spotlight',
        id: 'listen-spotlight',
        dataset: { paragraphId: para.id, beatIndex: beatIdx },
      },
      [
        el('div', { className: 'listen-spotlight-meta' }, [
          el('span', {
            className: 'listen-beat-counter',
            id: 'listen-beat-counter',
            textContent: `Beat ${beatIdx + 1} of ${beatTotal}`,
          }),
          isResumed
            ? el('span', {
                className: 'reader-resumed-badge',
                id: 'reader-resumed-badge',
                role: 'status',
                textContent: 'Resumed here',
              })
            : null,
          listenBookmarkBtn,
        ]),
        bodyNode,
      ]
    );

    spotlightSlotEl.replaceChildren(spotlightCard);
  }

  function renderTransport(ttsSnap) {
    if (!transportSlotEl) return;
    const isSpeaking = ttsSnap.status === TTS_STATUSES.SPEAKING;
    const isPaused = ttsSnap.status === TTS_STATUSES.PAUSED;
    const controlsDisabled = !ttsSnap.supported || ttsSnap.isIllustrationOnly;

    const primaryLabel = isSpeaking ? 'Pause' : isPaused ? 'Resume' : 'Play';
    const primaryIcon = isSpeaking ? 'pause' : 'play';

    transportSlotEl.replaceChildren(
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--secondary listen-ctrl-btn',
          id: 'btn-listen-prev',
          disabled: controlsDisabled || ttsSnap.currentIndex <= 0,
          'aria-label': 'Previous paragraph',
          onClick: () => {
            ttsController.prevBeat();
          },
        },
        [createIcon('skipBack', 'icon icon--sm'), 'Prev']
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--primary listen-play-btn',
          id: 'btn-listen-toggle',
          disabled: controlsDisabled,
          'aria-label': `${primaryLabel} narration`,
          onClick: () => togglePlayPause(),
        },
        [createIcon(primaryIcon, 'icon icon--sm'), primaryLabel]
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--secondary listen-ctrl-btn',
          id: 'btn-listen-stop',
          disabled: controlsDisabled || (!isSpeaking && !isPaused),
          'aria-label': 'Stop narration',
          onClick: () => {
            ttsController.stop();
            readerState.flushNow().catch(() => {});
            announce('Narration stopped.');
          },
        },
        [createIcon('square', 'icon icon--sm'), 'Stop']
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--secondary listen-ctrl-btn',
          id: 'btn-listen-next',
          disabled: controlsDisabled,
          'aria-label': 'Next paragraph',
          onClick: () => {
            ttsController.nextBeat();
          },
        },
        ['Next', createIcon('skipForward', 'icon icon--sm')]
      )
    );
  }

  function renderRatePills(ttsSnap) {
    if (!rateSlotEl) return;
    rateSlotEl.replaceChildren(
      ...VALID_TTS_RATES.map((rate) =>
        el('button', {
          type: 'button',
          className: 'listen-pill-btn',
          id: rateButtonId(rate),
          'aria-pressed': String(ttsSnap.rate === rate),
          disabled: !ttsSnap.supported,
          textContent: formatRateLabel(rate),
          onClick: () => {
            ttsController.setRate(rate);
            settings?.set?.(SETTING_KEYS.READER_TTS_RATE, rate).catch(() => {});
            announce(`Playback speed set to ${formatRateLabel(rate)}.`);
          },
        })
      )
    );
  }

  function renderSleepControls(ttsSnap) {
    if (!sleepSlotEl) return;
    const buttons = SLEEP_TIMER_PRESETS.map((mins) =>
      el('button', {
        type: 'button',
        className: 'listen-pill-btn',
        id: `btn-sleep-${mins}`,
        'aria-pressed': String(ttsSnap.sleepMinutes === mins),
        disabled: !ttsSnap.supported || ttsSnap.isIllustrationOnly,
        textContent: mins === 0 ? 'Off' : `${mins}m`,
        onClick: () => {
          ttsController.setSleepTimer(mins);
          if (mins === 0) {
            announce('Sleep timer turned off.');
            showToast('Sleep timer off');
          } else {
            announce(`Sleep timer set for ${mins} minutes.`);
            showToast(`Sleep timer: ${mins} min`);
          }
        },
      })
    );

    const remainingBadge =
      ttsSnap.sleepMinutes > 0 && ttsSnap.sleepRemainingSeconds > 0
        ? el('span', {
            className: 'listen-sleep-countdown',
            id: 'listen-sleep-remaining',
            'aria-live': 'off',
            textContent: formatCountdownSeconds(ttsSnap.sleepRemainingSeconds),
          })
        : null;

    sleepSlotEl.replaceChildren(...buttons, ...(remainingBadge ? [remainingBadge] : []));
  }

  function syncVoiceOptions(ttsSnap) {
    if (!voiceSelectEl) return;
    const sig = `${ttsSnap.preferredVoiceUri}|${ttsSnap.voices.map((v) => `${v.voiceURI}:${v.name}`).join(',')}`;
    if (sig === lastVoiceSignature) return;
    lastVoiceSignature = sig;

    const opts = [
      el('option', {
        value: '',
        textContent:
          ttsSnap.voices.length > 0
            ? `Browser Default (${ttsSnap.resolvedVoiceName})`
            : 'Browser Default Voice',
      }),
      ...ttsSnap.voices.map((v) =>
        el('option', {
          value: v.voiceURI,
          textContent: `${v.name}${v.lang ? ` (${v.lang})` : ''}${v.localService ? ' · Local' : ''}`,
        })
      ),
    ];

    voiceSelectEl.replaceChildren(...opts);
    const hasSaved = ttsSnap.voices.some((v) => v.voiceURI === ttsSnap.preferredVoiceUri);
    voiceSelectEl.value = hasSaved ? ttsSnap.preferredVoiceUri : '';
    voiceSelectEl.disabled = !ttsSnap.supported || ttsSnap.voices.length === 0;
  }

  function syncTranscriptActiveDom(snap) {
    if (!transcriptEl) return;
    const activePid = snap.paragraphId;
    let activeRow = null;
    for (const btn of transcriptEl.querySelectorAll('.listen-transcript-item')) {
      const isCurrent = btn.getAttribute('data-paragraph-id') === activePid;
      btn.classList.toggle('listen-beat--active', isCurrent);
      btn.setAttribute('aria-current', isCurrent ? 'true' : 'false');
      if (isCurrent) activeRow = btn;
    }

    if (activeRow && typeof activeRow.scrollIntoView === 'function') {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      activeRow.scrollIntoView({
        block: 'nearest',
        behavior: reduced ? 'auto' : 'smooth',
      });
    }
  }

  function buildTranscriptList(snap) {
    const items = snap.episodeParagraphs.map((para, idx) => {
      const rawText = prepareSpeakableText(para);
      const isCurrent = para.id === snap.paragraphId;
      const label =
        para.type === 'illustration'
          ? `[Illustration] ${String(para.text || 'Artwork').trim()}`
          : para.type === 'hr'
            ? '— Scene Break —'
            : rawText || '(Empty beat)';
      const preview = label.length > 180 ? `${label.slice(0, 179).trimEnd()}…` : label;

      return el(
        'button',
        {
          type: 'button',
          className: isCurrent
            ? 'listen-transcript-item listen-beat--active'
            : 'listen-transcript-item',
          dataset: {
            paragraphId: para.id,
            listenBeatIndex: idx,
          },
          'aria-current': isCurrent ? 'true' : 'false',
          onClick: () => {
            ttsController.jumpToBeat(idx, { autoPlayIfSpeaking: true });
          },
        },
        [
          el('span', { className: 'listen-transcript-idx', textContent: String(idx + 1) }),
          el('span', { className: 'listen-transcript-text', textContent: preview }),
        ]
      );
    });

    return el(
      'div',
      {
        className: 'listen-transcript',
        id: 'listen-transcript',
        role: 'region',
        'aria-label': 'Episode transcript paragraphs',
      },
      items
    );
  }

  function syncDynamicSections(snap, ttsSnap) {
    if (!mounted || !rootEl) return;
    if (statusPillEl) {
      statusPillEl.textContent = statusBadgeLabel(ttsSnap);
      statusPillEl.dataset.ttsStatus = ttsSnap.isIllustrationOnly
        ? 'illustration-only'
        : ttsSnap.status;
    }
    renderNotices(snap, ttsSnap);
    renderSpotlight(snap, ttsSnap);
    renderTransport(ttsSnap);
    renderRatePills(ttsSnap);
    renderSleepControls(ttsSnap);
    syncVoiceOptions(ttsSnap);
    syncTranscriptActiveDom(snap);
  }

  function buildStage(snap) {
    if (!mounted || !containerEl) return;
    if (!snap || snap.status !== 'ready' || snap.episodeParagraphs.length === 0) {
      containerEl.replaceChildren();
      rootEl = null;
      return;
    }

    renderSeq += 1;
    lastVoiceSignature = '';
    lastSpotlightKey = '';

    const ep = snap.activeEpisode;
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;
    const epKey = `${snap.book.id}:${ep.id}`;

    if (epKey !== loadedEpisodeKey) {
      loadedEpisodeKey = epKey;
      ttsController.loadEpisode(snap.episodeParagraphs, {
        startIndex: snap.paragraphIndex,
        lang: snap.book?.language || '',
      });
    }

    const ttsSnap = ttsController.getState();
    if (ttsSnap.supported && ttsSnap.voices.length === 0) {
      ttsController.refreshVoices?.({ emit: false });
    }

    statusPillEl = el('span', {
      className: 'listen-status-pill',
      id: 'listen-status-pill',
      dataset: { ttsStatus: ttsSnap.isIllustrationOnly ? 'illustration-only' : ttsSnap.status },
      textContent: statusBadgeLabel(ttsSnap),
    });

    noticeSlotEl = el('div', { className: 'listen-notice-slot' });
    spotlightSlotEl = el('div', { className: 'listen-spotlight-slot' });
    transportSlotEl = el('div', {
      className: 'listen-transport',
      id: 'listen-transport',
      role: 'group',
      'aria-label': 'Narration playback controls',
    });
    rateSlotEl = el('div', {
      className: 'listen-pill-group',
      id: 'listen-rate-group',
      role: 'group',
      'aria-label': 'Playback speed',
    });
    sleepSlotEl = el('div', {
      className: 'listen-pill-group',
      id: 'listen-sleep-group',
      role: 'group',
      'aria-label': 'Sleep timer',
    });

    const retryVoicesIfEmpty = () => {
      const latest = ttsController.getState();
      if (latest.supported && latest.voices.length === 0) {
        ttsController.refreshVoices?.({ emit: false });
      }
    };

    voiceSelectEl = el('select', {
      className: 'listen-voice-select',
      id: 'select-listen-voice',
      'aria-label': 'Narration voice',
      onFocus: retryVoicesIfEmpty,
      onPointerDown: retryVoicesIfEmpty,
      onChange: (event) => {
        const uri = event.target.value || '';
        ttsController.setVoiceUri(uri);
        settings?.set?.(SETTING_KEYS.READER_TTS_VOICE_URI, uri).catch(() => {});
        announce('Narration voice updated.');
      },
    });

    transcriptEl = buildTranscriptList(snap);

    const prefsCard = el('div', { className: 'listen-controls-card' }, [
      transportSlotEl,
      el('div', { className: 'listen-settings-grid' }, [
        el('div', { className: 'listen-setting-col' }, [
          el('span', { className: 'reader-pref-label', textContent: 'Speed' }),
          rateSlotEl,
        ]),
        el('div', { className: 'listen-setting-col' }, [
          el('span', { className: 'reader-pref-label', textContent: 'Sleep Timer' }),
          sleepSlotEl,
        ]),
        el('div', { className: 'listen-setting-col listen-setting-col--voice' }, [
          el('label', {
            className: 'reader-pref-label',
            for: 'select-listen-voice',
            textContent: 'Voice',
          }),
          el('div', { className: 'listen-voice-wrap' }, [
            createIcon('volume2', 'icon icon--sm'),
            voiceSelectEl,
          ]),
        ]),
      ]),
    ]);

    const bgNotice = el(
      'p',
      {
        className: 'listen-bg-notice',
        id: 'listen-bg-notice',
      },
      [
        'Note: Mobile browsers may pause Web Speech API narration when the screen locks or this tab moves to the background. LN Shelf saves your exact beat automatically.',
      ]
    );

    rootEl = el(
      'section',
      {
        className: 'listen-stage',
        id: 'listen-stage',
        'aria-labelledby': 'reader-episode-heading',
      },
      [
        el('header', { className: 'listen-stage-header' }, [
          el('div', { className: 'listen-header-copy' }, [
            el('span', {
              className: 'reader-episode-eyebrow',
              textContent: `${snap.book?.title || 'Untitled Volume'} · Episode ${epNum} of ${epTotal}`,
            }),
            el('h1', {
              className: 'listen-stage-title',
              id: 'reader-episode-heading',
              tabindex: '-1',
              textContent: snap.activeChapter?.title || ep.title || `Episode ${epNum}`,
            }),
          ]),
          statusPillEl,
        ]),
        noticeSlotEl,
        spotlightSlotEl,
        prefsCard,
        el('div', { className: 'listen-transcript-section' }, [
          el('h2', {
            className: 'section-label',
            textContent: `Episode Transcript (${snap.episodeParagraphs.length} beats)`,
          }),
          transcriptEl,
        ]),
        bgNotice,
      ]
    );

    containerEl.replaceChildren(rootEl);
    syncDynamicSections(snap, ttsSnap);
  }

  function mount(container, snap) {
    containerEl = container;
    mounted = true;
    loadedEpisodeKey = '';
    if (!keyListenerAttached) {
      window.addEventListener('keydown', handleKeydown);
      keyListenerAttached = true;
    }
    buildStage(snap);
  }

  function update(snap) {
    if (!mounted) return;
    if (!snap || snap.status !== 'ready') {
      loadedEpisodeKey = '';
      ttsController.stop();
      return;
    }
    const epKey = `${snap.book.id}:${snap.activeEpisode.id}`;
    if (epKey !== loadedEpisodeKey || !rootEl) {
      buildStage(snap);
      return;
    }
    syncDynamicSections(snap, ttsController.getState());
  }

  function onTtsStateChange(ttsSnap) {
    if (!mounted || !rootEl) return;
    const snap = readerState.getState();
    if (snap.status !== 'ready' || snap.showColdOpen || snap.showEpisodeEnd) return;
    syncDynamicSections(snap, ttsSnap);
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    renderSeq += 1;
    loadedEpisodeKey = '';
    lastVoiceSignature = '';
    lastSpotlightKey = '';

    // Guardrail #3: synchronously cancel speech & clear sleep timer on unmount
    ttsController.stop();

    if (keyListenerAttached) {
      window.removeEventListener('keydown', handleKeydown);
      keyListenerAttached = false;
    }
    if (rootEl && rootEl.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    rootEl = null;
    statusPillEl = null;
    noticeSlotEl = null;
    spotlightSlotEl = null;
    transportSlotEl = null;
    rateSlotEl = null;
    sleepSlotEl = null;
    voiceSelectEl = null;
    transcriptEl = null;
    containerEl = null;
  }

  return Object.freeze({
    mount,
    update,
    onTtsStateChange,
    unmount,
    isMounted: () => mounted,
  });
}
