/**
 * Mode A: Visual Novel (VN Box) Mode Controller (Phase 6 — Stage 3).
 *
 * Responsibilities:
 * - Render strictly ONE paragraph/beat at a time inside a bottom-anchored
 *   dialogue card responsive across Phone, Tablet, and Desktop.
 * - Support one-handed tap-to-advance on the lower dialogue area, touch swipe
 *   right (prev beat) / swipe left (next beat), and keyboard navigation
 *   (`Space`, `ArrowRight`, `ArrowLeft`).
 * - Enforce strict interactive-control click isolation: buttons, links,
 *   footnotes, popovers, text selections, and open overlays NEVER advance beats.
 * - Guardrail #2: Call `event.preventDefault()` on `Space` when advancing a beat
 *   so the browser never jump-scrolls behind the dialogue card.
 * - Render inline illustration beats via the shared read-only
 *   `IllustrationUrlCache` (never mutating `STORES.ILLUSTRATIONS.unlockedAt`).
 * - Support zero-`innerHTML` content rendering, non-destructive Bionic Reading,
 *   and clickable Footnote Popovers.
 */

import { createIcon } from '../ui/icons.js';
import { renderParagraphContent } from './content-renderer.js';

const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="switch"], [role="dialog"], .ln-noteref-btn, .ln-internal-link-btn';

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

/**
 * @param {{
 *   readerState: ReturnType<import('./reader-state.js').createReaderState>,
 *   illustrationCache: ReturnType<import('./content-renderer.js').createIllustrationUrlCache>,
 *   getPrefs: () => Record<string, any>,
 *   onTrackIllustrationId?: (illId: string) => void,
 *   onIllustrationReached?: (illId: string) => void,
 *   onOpenBookmark?: (triggerEl: HTMLElement | null) => void,
 *   isParagraphBookmarked?: (paragraphId: string) => boolean,
 *   onFootnoteClick?: (fn: Record<string, any>, btn: HTMLButtonElement) => void,
 *   onInternalLinkClick?: (targetRef: Record<string, any>) => void,
 *   isOverlayOpen?: () => boolean,
 *   announce?: (msg: string) => void,
 * }} deps
 */
export function createVnMode({
  readerState,
  illustrationCache,
  getPrefs,
  onTrackIllustrationId = () => {},
  onIllustrationReached = () => {},
  onOpenBookmark = () => {},
  isParagraphBookmarked = () => false,
  onFootnoteClick = () => {},
  onInternalLinkClick = () => {},
  isOverlayOpen = () => false,
  announce = () => {},
}) {
  let mounted = false;
  let renderSeq = 0;
  /** @type {HTMLElement | null} */
  let containerEl = null;
  /** @type {HTMLElement | null} */
  let rootEl = null;
  let keyListenerAttached = false;

  // Touch swipe tracking & synthetic-click guard
  let touchStartX = 0;
  let touchStartY = 0;
  let touchActive = false;
  let suppressTapUntil = 0;

  function hydrateVnIllustration(frameEl, para, mySeq) {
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
      img.className = 'vn-illustration-img reader-illustration-img';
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

  function advanceBeat() {
    const res = readerState.nextBeat();
    if (res.reachedEpisodeEnd) {
      announce('Episode complete.');
    }
  }

  function reverseBeat() {
    const res = readerState.prevBeat();
    if (!res.moved) {
      announce('At the beginning of this episode.');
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
      // Never intercept Space when user focused an explicit button/link/switch
      if (target instanceof HTMLElement && target.closest(INTERACTIVE_SELECTOR)) {
        return;
      }
      // Guardrail #2: prevent page jump-scroll behind the dialogue card
      event.preventDefault();
      advanceBeat();
      return;
    }

    if (event.key === 'ArrowRight') {
      event.preventDefault();
      advanceBeat();
      return;
    }

    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      reverseBeat();
    }
  }

  function handleTouchStart(event) {
    if (!mounted || isOverlayOpen()) return;
    if (!event.touches || event.touches.length !== 1) {
      touchActive = false;
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest(INTERACTIVE_SELECTOR)) {
      touchActive = false;
      return;
    }
    touchStartX = event.touches[0].clientX;
    touchStartY = event.touches[0].clientY;
    touchActive = true;
  }

  function handleTouchEnd(event) {
    if (!touchActive || !mounted || isOverlayOpen()) {
      touchActive = false;
      return;
    }
    touchActive = false;
    const touch = event.changedTouches?.[0];
    if (!touch) return;

    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      suppressTapUntil = Date.now() + 350;
      if (dx > 0) {
        reverseBeat();
      } else {
        advanceBeat();
      }
    }
  }

  function render(snap) {
    if (!mounted || !containerEl) return;
    if (!snap || snap.status !== 'ready' || snap.episodeParagraphs.length === 0) {
      containerEl.replaceChildren();
      rootEl = null;
      return;
    }

    renderSeq += 1;
    const mySeq = renderSeq;
    const prefs = getPrefs();
    const ep = snap.activeEpisode;
    const epNum = snap.activeEpisodeIndex + 1;
    const epTotal = snap.episodes.length;
    const beatIdx = snap.paragraphIndex;
    const beatTotal = snap.episodeParagraphs.length;
    const para = snap.episodeParagraphs[beatIdx] || snap.episodeParagraphs[0];
    const isResumed = Boolean(snap.resumedParagraphId && para.id === snap.resumedParagraphId);
    const chapterFootnotes = Array.isArray(snap.activeChapter?.footnotes)
      ? snap.activeChapter.footnotes
      : [];
    const beatPct = Math.round(((beatIdx + 1) / Math.max(1, beatTotal)) * 100);

    // Top metadata & visual stage (illustration or subtle preceding beat context)
    const visualChildren = [];

    if (para.type === 'illustration') {
      if (para.illustrationId && !snap.showColdOpen && !snap.showEpisodeEnd) {
        onIllustrationReached(para.illustrationId);
      }
      const frameEl = el('div', { className: 'vn-illustration-frame' });
      hydrateVnIllustration(frameEl, para, mySeq);
      visualChildren.push(
        el('div', { className: 'vn-illustration-stage', id: 'vn-illustration-stage' }, [frameEl])
      );
    } else if (beatIdx > 0) {
      const prevPara = snap.episodeParagraphs[beatIdx - 1];
      const prevPreview = String(prevPara?.text || '').replace(/\s+/g, ' ').trim();
      if (prevPreview && prevPara?.type !== 'hr') {
        const trimmed =
          prevPreview.length > 150 ? `${prevPreview.slice(0, 149).trimEnd()}…` : prevPreview;
        visualChildren.push(
          el('div', { className: 'vn-prev-context', 'aria-hidden': 'true' }, [
            el('span', { className: 'vn-prev-context-label', textContent: 'Previous beat' }),
            el('p', { className: 'vn-prev-context-text', textContent: trimmed }),
          ])
        );
      }
    }

    // Active dialogue beat body (zero innerHTML via Stage 1 content-renderer)
    const beatContentEl = el('div', {
      className: `vn-beat-body reader-article${
        para.type === 'heading'
          ? ' vn-beat-body--heading'
          : para.type === 'blockquote'
            ? ' vn-beat-body--blockquote'
            : ''
      }`,
      id: 'vn-beat-body',
      dataset: { paragraphId: para.id, beatIndex: beatIdx },
    });

    if (para.type === 'hr') {
      beatContentEl.appendChild(
        el('div', { className: 'vn-scene-break-beat' }, [
          el('span', { className: 'vn-scene-break-label', textContent: 'Scene Break' }),
          el('hr', { className: 'reader-scene-break' }),
        ])
      );
    } else if (para.type === 'illustration') {
      const caption = String(para.text || '').trim();
      beatContentEl.appendChild(
        el('p', {
          className: 'vn-illustration-caption',
          textContent: caption || 'Illustration — tap below or press Space to continue.',
        })
      );
    } else {
      const frag = renderParagraphContent(para, {
        chapterFootnotes,
        bionicReading: prefs.bionicReading,
        onFootnoteClick: (fn, triggerBtn) => onFootnoteClick(fn, triggerBtn),
        onInternalLinkClick: (targetRef) => onInternalLinkClick(targetRef),
      });
      beatContentEl.appendChild(frag);
    }

    const isBookmarked = Boolean(isParagraphBookmarked(para.id));
    const vnBookmarkBtn = el(
      'button',
      {
        type: 'button',
        className: `btn btn--ghost vn-bookmark-btn${isBookmarked ? ' vn-bookmark-btn--active' : ''}`,
        id: 'btn-vn-bookmark',
        'aria-pressed': String(isBookmarked),
        'aria-label': isBookmarked ? 'Edit bookmark or note on this beat' : 'Bookmark or note this beat',
        title: isBookmarked ? 'Edit bookmark or note' : 'Bookmark or note this beat',
        onClick: (event) => {
          event.stopPropagation();
          onOpenBookmark(vnBookmarkBtn);
        },
      },
      [
        createIcon(isBookmarked ? 'bookmarkFilled' : 'bookmarks', 'icon icon--sm'),
        el('span', { className: 'vn-bookmark-label', textContent: isBookmarked ? 'Saved' : 'Note' }),
      ]
    );

    const dialogueCard = el(
      'div',
      {
        className: isResumed
          ? 'vn-dialogue-card vn-dialogue-card--resumed'
          : 'vn-dialogue-card',
        id: 'vn-dialogue-card',
        dataset: { paragraphId: para.id, beatIndex: beatIdx },
        role: 'region',
        'aria-label': `Dialogue beat ${beatIdx + 1} of ${beatTotal}. Tap lower area to advance.`,
        onClick: (event) => {
          if (isOverlayOpen()) return;
          if (Date.now() < suppressTapUntil) return;
          if (event.target instanceof Element && event.target.closest(INTERACTIVE_SELECTOR)) {
            return;
          }
          const sel = window.getSelection?.();
          if (sel && sel.toString().trim().length > 0) return;
          advanceBeat();
        },
      },
      [
        el('div', { className: 'vn-card-top-row' }, [
          el('span', {
            className: 'vn-beat-counter',
            id: 'vn-beat-counter',
            textContent: `Beat ${beatIdx + 1} / ${beatTotal}`,
          }),
          isResumed
            ? el('span', {
                className: 'reader-resumed-badge',
                id: 'reader-resumed-badge',
                role: 'status',
                textContent: 'Resumed here',
              })
            : null,
          el('span', { className: 'vn-card-top-actions' }, [
            el('span', {
              className: 'vn-tap-hint',
              'aria-hidden': 'true',
              textContent: beatIdx + 1 >= beatTotal ? 'Tap to finish episode' : 'Tap to continue',
            }),
            vnBookmarkBtn,
          ]),
        ]),
        beatContentEl,
      ]
    );

    const beatFill = el('span', { className: 'vn-progress-fill' });
    beatFill.style.setProperty('--vn-pct', `${beatPct}%`);

    // Bottom VN transport & episode controls
    const hasPrevEp = snap.activeEpisodeIndex > 0;
    const hasNextEp = snap.activeEpisodeIndex + 1 < epTotal;
    const isLastBeat = beatIdx + 1 >= beatTotal;

    const controlsBar = el(
      'div',
      { className: 'vn-controls', id: 'vn-controls', role: 'group', 'aria-label': 'VN Beat Controls' },
      [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--secondary vn-ctrl-btn',
            id: 'btn-vn-prev',
            disabled: beatIdx === 0,
            'aria-label': 'Previous beat',
            onClick: () => reverseBeat(),
          },
          [createIcon('chevronLeft', 'icon icon--sm'), 'Back']
        ),
        hasPrevEp
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn--ghost vn-ep-btn',
                id: 'btn-vn-prev-ep',
                'aria-label': `Previous episode (Episode ${epNum - 1})`,
                onClick: async () => {
                  const prevEp = snap.episodes[snap.activeEpisodeIndex - 1];
                  if (prevEp) {
                    await readerState.goToEpisode(prevEp.id, { showColdOpen: false });
                    announce(`Moved to Episode ${epNum - 1}.`);
                  }
                },
              },
              [createIcon('skipBack', 'icon icon--sm'), 'Prev Ep']
            )
          : null,
        hasNextEp
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn--ghost vn-ep-btn',
                id: 'btn-vn-next-ep',
                'aria-label': `Next episode (Episode ${epNum + 1})`,
                onClick: async () => {
                  const nextEp = snap.episodes[snap.activeEpisodeIndex + 1];
                  if (nextEp) {
                    await readerState.goToEpisode(nextEp.id, { showColdOpen: true });
                    announce(`Moved to Episode ${epNum + 1}.`);
                  }
                },
              },
              ['Next Ep', createIcon('skipForward', 'icon icon--sm')]
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--primary vn-ctrl-btn',
            id: 'btn-vn-next',
            'aria-label': isLastBeat ? 'Finish episode' : 'Next beat',
            onClick: () => advanceBeat(),
          },
          [isLastBeat ? 'Finish Episode' : 'Next', createIcon('chevronRight', 'icon icon--sm')]
        ),
      ]
    );

    rootEl = el(
      'section',
      {
        className: 'vn-stage',
        id: 'vn-stage',
        dataset: { paragraphId: para.id, beatIndex: beatIdx },
        'aria-labelledby': 'reader-episode-heading',
      },
      [
        el('header', { className: 'vn-stage-header' }, [
          el('span', {
            className: 'reader-episode-eyebrow',
            textContent: `${snap.book?.title || 'Untitled Volume'} · Episode ${epNum} of ${epTotal}`,
          }),
          el('h1', {
            className: 'vn-stage-title',
            id: 'reader-episode-heading',
            tabindex: '-1',
            textContent: snap.activeChapter?.title || ep.title || `Episode ${epNum}`,
          }),
          el(
            'div',
            {
              className: 'vn-progress-track',
              role: 'progressbar',
              'aria-label': 'Episode beat progress',
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuenow': String(beatPct),
            },
            [beatFill]
          ),
        ]),
        el('div', { className: 'vn-visual-area' }, visualChildren),
        el('div', { className: 'vn-lower-deck' }, [dialogueCard, controlsBar]),
      ]
    );

    rootEl.addEventListener('touchstart', handleTouchStart, { passive: true });
    rootEl.addEventListener('touchend', handleTouchEnd, { passive: true });

    containerEl.replaceChildren(rootEl);
  }

  function mount(container, snap) {
    containerEl = container;
    mounted = true;
    if (!keyListenerAttached) {
      window.addEventListener('keydown', handleKeydown);
      keyListenerAttached = true;
    }
    render(snap);
  }

  function update(snap) {
    if (!mounted) return;
    render(snap);
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    renderSeq += 1;
    touchActive = false;
    if (keyListenerAttached) {
      window.removeEventListener('keydown', handleKeydown);
      keyListenerAttached = false;
    }
    if (rootEl && rootEl.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    rootEl = null;
    containerEl = null;
  }

  return Object.freeze({
    mount,
    update,
    unmount,
    isMounted: () => mounted,
  });
}
