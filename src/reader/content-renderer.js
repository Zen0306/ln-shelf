/**
 * Zero-`innerHTML` Safe Paragraph Renderer, Non-Destructive Bionic Reading &
 * Managed Read-Only Illustration Blob Object-URL Cache (Phase 6 — Stage 1).
 *
 * Security & Immutability Contracts:
 * - Never writes untrusted HTML via `innerHTML`, `outerHTML`, or `insertAdjacentHTML`.
 * - Parses Phase 3 sanitized `paragraph.html` inside a detached inert `DOMParser`
 *   (`defaultView === null`) and reconstructs strictly allowlisted DOM nodes via
 *   `document.createElement` / `document.createTextNode`.
 * - Bionic Reading transforms live rendered text nodes ONLY (skipping `<rt>`, `<rp>`,
 *   `<code>`, `<kbd>`, CJK glyphs, and footnote labels) and NEVER mutates stored
 *   `paragraph.text` or `paragraph.html` (preserving pristine text for Web Speech TTS).
 * - `createIllustrationUrlCache` loads Blobs strictly read-only from `STORES.ILLUSTRATIONS`
 *   (never modifying `unlockedAt`, which belongs to Phase 7), verifies binary magic bytes
 *   via `detectSafeRasterMime`, and revokes Object URLs on episode switch / unmount.
 */

import { STORES } from '../db/schema.js';
import {
  ALLOWED_INLINE_TAGS,
  VOID_INLINE_TAGS,
  FORBIDDEN_SUBTREE_TAGS,
} from '../epub/sanitizer.js';
import { detectSafeRasterMime } from '../epub/asset-extractor.js';

const LATIN_LETTER_RE = /[A-Za-z\u00c0-\u024f]/;
const LATIN_WORD_RE = /[A-Za-z\u00c0-\u024f]+(?:['\u2019][A-Za-z\u00c0-\u024f]+)*/g;
const SKIP_BIONIC_TAGS = new Set(['rt', 'rp', 'code', 'kbd']);

/**
 * Compute the leading fixation prefix length to bold for a single Latin word.
 * Pure & DOM-free; returns `0` for 1-character words, digits, or non-Latin/CJK tokens.
 * Counts Latin letters (excluding straight/curly apostrophes) and never includes
 * an apostrophe inside the bolded prefix (e.g., `"Don't"` → `"Do"`, `"we're"` → `"we"`,
 * `"I've"` → `"I"`).
 *
 * @param {string} word
 * @returns {number}
 */
export function computeBionicPrefixLength(word) {
  const str = String(word ?? '');
  if (str.length < 2) return 0;

  let letterCount = 0;
  let firstApostrophe = -1;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "'" || ch === '\u2019') {
      if (firstApostrophe === -1) firstApostrophe = i;
    } else if (LATIN_LETTER_RE.test(ch)) {
      letterCount += 1;
    }
  }
  if (letterCount < 2) return 0;

  let prefixLen;
  if (letterCount <= 3) prefixLen = 1;
  else if (letterCount === 4) prefixLen = 2;
  else if (letterCount <= 6) prefixLen = 3;
  else prefixLen = Math.min(letterCount - 1, Math.ceil(letterCount * 0.45));

  // Never include or cross an apostrophe inside the fixation prefix.
  if (firstApostrophe > 0 && prefixLen > firstApostrophe) {
    prefixLen = firstApostrophe;
  }

  return Math.min(str.length - 1, prefixLen);
}

/**
 * Split a plain text string into lossless `{ text, bold }` segments for
 * non-destructive Bionic Reading. Leaves CJK/Kana/Hangul, digits, punctuation,
 * and whitespace unbolded; joining `segments.map(s => s.text)` always equals `text`.
 *
 * @param {string} text
 * @returns {Array<{ text: string, bold: boolean }>}
 */
export function splitTextForBionic(text) {
  const str = String(text ?? '');
  if (!str) return [];

  const segments = [];
  let cursor = 0;

  LATIN_WORD_RE.lastIndex = 0;
  let match;
  while ((match = LATIN_WORD_RE.exec(str)) !== null) {
    const start = match.index;
    const word = match[0];

    if (start > cursor) {
      segments.push({ text: str.slice(cursor, start), bold: false });
    }

    const prefixLen = computeBionicPrefixLength(word);
    if (prefixLen > 0 && prefixLen < word.length) {
      segments.push({ text: word.slice(0, prefixLen), bold: true });
      segments.push({ text: word.slice(prefixLen), bold: false });
    } else {
      segments.push({ text: word, bold: false });
    }

    cursor = start + word.length;
  }

  if (cursor < str.length) {
    segments.push({ text: str.slice(cursor), bold: false });
  }

  return segments;
}

function appendTextWithOptionalBionic(parent, rawText, bionicReading, doc) {
  if (!rawText) return;
  if (!bionicReading) {
    parent.appendChild(doc.createTextNode(rawText));
    return;
  }
  const parts = splitTextForBionic(rawText);
  for (const part of parts) {
    if (part.bold) {
      const b = doc.createElement('b');
      b.className = 'bionic-lead';
      b.textContent = part.text;
      parent.appendChild(b);
    } else {
      parent.appendChild(doc.createTextNode(part.text));
    }
  }
}

function parseDetachedHtmlBody(rawHtml, ParserCtor = globalThis.DOMParser) {
  if (!rawHtml || typeof ParserCtor !== 'function') return null;
  const parser = new ParserCtor();
  const parsed = parser.parseFromString(
    `<!doctype html><html><body>${rawHtml}</body></html>`,
    'text/html'
  );
  return parsed?.body || null;
}

function findResolvedFootnote(targetPath, targetFragment, paragraph, chapterFootnotes) {
  const lowerPath = String(targetPath || '').toLowerCase();
  const frag = String(targetFragment || '');

  const refs = Array.isArray(paragraph?.footnoteRefs) ? paragraph.footnoteRefs : [];
  const matchedRef =
    refs.find(
      (r) =>
        r?.linkType === 'footnote' &&
        String(r.targetPath || '').toLowerCase() === lowerPath &&
        String(r.targetFragment || '') === frag
    ) ||
    refs.find(
      (r) => r?.linkType === 'footnote' && frag && String(r.targetFragment || '') === frag
    ) ||
    null;

  const list = Array.isArray(chapterFootnotes) ? chapterFootnotes : [];
  if (matchedRef?.footnoteId) {
    const byId = list.find((fn) => fn?.id === matchedRef.footnoteId);
    if (byId) return byId;
  }
  if (frag) {
    const byAnchor = list.find((fn) => fn?.anchorId === frag);
    if (byAnchor) return byAnchor;
  }
  return matchedRef
    ? {
        id: matchedRef.footnoteId || `${lowerPath}#${frag}`,
        anchorId: frag,
        label: matchedRef.label || frag || 'Note',
        targetChapterId: matchedRef.targetChapterId || null,
        targetParagraphId: matchedRef.targetParagraphId || null,
        text: '',
        html: '',
      }
    : null;
}

function findInternalLinkTarget(targetPath, targetFragment, paragraph) {
  const lowerPath = String(targetPath || '').toLowerCase();
  const frag = String(targetFragment || '');
  const refs = Array.isArray(paragraph?.footnoteRefs) ? paragraph.footnoteRefs : [];
  const matched =
    refs.find(
      (r) =>
        String(r.targetPath || '').toLowerCase() === lowerPath &&
        String(r.targetFragment || '') === frag
    ) || null;
  return {
    targetPath,
    targetFragment,
    targetChapterId: matched?.targetChapterId || null,
    targetParagraphId: matched?.targetParagraphId || null,
    label: matched?.label || '',
  };
}

/**
 * Render a paragraph record into a live `DocumentFragment` with ZERO `innerHTML`,
 * honoring Phase 3's allowlisted inline tags, `<ruby><rt>` furigana, optional
 * non-destructive Bionic Reading, and interactive footnote/internal link buttons.
 *
 * @param {Record<string, any>} paragraph
 * @param {{
 *   chapterFootnotes?: ReadonlyArray<Record<string, any>>,
 *   bionicReading?: boolean,
 *   onFootnoteClick?: (footnote: Record<string, any>, triggerEl: HTMLButtonElement) => void,
 *   onInternalLinkClick?: (target: Record<string, any>, triggerEl: HTMLButtonElement) => void,
 *   doc?: Document,
 *   DOMParserCtor?: typeof DOMParser,
 * }} [options]
 * @returns {DocumentFragment}
 */
export function renderParagraphContent(
  paragraph,
  {
    chapterFootnotes = [],
    bionicReading = false,
    onFootnoteClick = null,
    onInternalLinkClick = null,
    doc = globalThis.document,
    DOMParserCtor = globalThis.DOMParser,
  } = {}
) {
  const fragment = doc.createDocumentFragment();
  if (!paragraph || typeof paragraph !== 'object') return fragment;

  const rawHtml = typeof paragraph.html === 'string' && paragraph.html.trim() ? paragraph.html : '';
  if (!rawHtml) {
    appendTextWithOptionalBionic(fragment, String(paragraph.text || ''), Boolean(bionicReading), doc);
    return fragment;
  }

  const detachedBody = parseDetachedHtmlBody(rawHtml, DOMParserCtor);
  if (!detachedBody) {
    appendTextWithOptionalBionic(fragment, String(paragraph.text || ''), Boolean(bionicReading), doc);
    return fragment;
  }

  function cloneSafeNodes(sourceParent, targetParent, skipBionic) {
    for (const child of Array.from(sourceParent.childNodes || [])) {
      if (child.nodeType === 3) {
        appendTextWithOptionalBionic(
          targetParent,
          child.nodeValue || '',
          Boolean(bionicReading) && !skipBionic,
          doc
        );
        continue;
      }
      if (child.nodeType !== 1) continue;

      const tag = (child.localName || child.tagName || '').toLowerCase();

      // Defense-in-depth: drop forbidden/active tags, raw SVG, and raw <img>
      if (FORBIDDEN_SUBTREE_TAGS.has(tag) || tag === 'svg' || tag === 'img') {
        continue;
      }

      if (VOID_INLINE_TAGS.has(tag)) {
        targetParent.appendChild(doc.createElement(tag));
        continue;
      }

      if (tag === 'a') {
        const linkType = (child.getAttribute('data-ln-link-type') || '').toLowerCase();
        const targetPath = child.getAttribute('data-ln-target-path') || '';
        const targetFragment = child.getAttribute('data-ln-target-fragment') || '';

        if (linkType === 'footnote') {
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'ln-noteref-btn';
          btn.setAttribute('aria-haspopup', 'dialog');
          const resolvedFootnote = findResolvedFootnote(
            targetPath,
            targetFragment,
            paragraph,
            chapterFootnotes
          );
          const labelText = (child.textContent || '').trim() || resolvedFootnote?.label || 'Note';
          btn.setAttribute('aria-label', `Translator note ${labelText}`);
          if (resolvedFootnote?.id) {
            btn.dataset.footnoteId = resolvedFootnote.id;
          }
          cloneSafeNodes(child, btn, true);
          btn.addEventListener('click', (event) => {
            event.stopPropagation();
            if (resolvedFootnote) {
              onFootnoteClick?.(resolvedFootnote, btn);
            }
          });
          targetParent.appendChild(btn);
          continue;
        }

        if (linkType === 'internal') {
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'ln-internal-link-btn';
          const targetRef = findInternalLinkTarget(targetPath, targetFragment, paragraph);
          cloneSafeNodes(child, btn, true);
          btn.addEventListener('click', (event) => {
            event.stopPropagation();
            onInternalLinkClick?.(targetRef, btn);
          });
          targetParent.appendChild(btn);
          continue;
        }

        // Unrecognized link: safely unwrap children as inert text/inline nodes
        cloneSafeNodes(child, targetParent, skipBionic);
        continue;
      }

      if (ALLOWED_INLINE_TAGS.has(tag)) {
        const safeEl = doc.createElement(tag);
        const childSkipBionic = skipBionic || SKIP_BIONIC_TAGS.has(tag);
        cloneSafeNodes(child, safeEl, childSkipBionic);
        targetParent.appendChild(safeEl);
        continue;
      }

      // Unknown wrapper tag: unwrap safely into children without preserving the tag
      cloneSafeNodes(child, targetParent, skipBionic);
    }
  }

  cloneSafeNodes(detachedBody, fragment, false);
  return fragment;
}

/**
 * Render a resolved footnote definition safely into a `DocumentFragment` with
 * ZERO `innerHTML` (for Stage 2 Footnote Popovers).
 *
 * @param {Record<string, any>} footnote
 * @param {{ doc?: Document, DOMParserCtor?: typeof DOMParser }} [options]
 * @returns {DocumentFragment}
 */
export function renderFootnoteContent(
  footnote,
  { doc = globalThis.document, DOMParserCtor = globalThis.DOMParser } = {}
) {
  return renderParagraphContent(
    {
      html: footnote?.html || '',
      text: footnote?.text || '',
      footnoteRefs: [],
    },
    {
      chapterFootnotes: [],
      bionicReading: false,
      doc,
      DOMParserCtor,
    }
  );
}

/**
 * Managed read-only Illustration Blob Object-URL cache for inline reader beats.
 *
 * - Strictly read-only: NEVER writes to `STORES.ILLUSTRATIONS` (progressive
 *   unlocking belongs to Phase 7).
 * - Verifies raster binary signatures via `detectSafeRasterMime` before creating
 *   Object URLs.
 * - Explicitly revokes URLs on episode transitions (`revokeEpisode`) and route
 *   unmount / `pagehide` (`revokeAll`).
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   urlApi?: { createObjectURL: (blob: Blob) => string, revokeObjectURL: (url: string) => void },
 * }} deps
 */
export function createIllustrationUrlCache({ db, urlApi = globalThis.URL }) {
  /** @type {Map<string, { url: string | null, alt: string, caption: string, mimeType: string | null, status: 'ready' | 'missing' | 'corrupted' }>} */
  const entries = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inFlight = new Map();
  let revokeEpoch = 0;

  function safeRevoke(url) {
    if (!url || !urlApi || typeof urlApi.revokeObjectURL !== 'function') return;
    try {
      urlApi.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked URLs
    }
  }

  function peek(illustrationId) {
    const existing = entries.get(illustrationId);
    return existing ? Object.freeze({ ...existing }) : null;
  }

  async function getIllustration(illustrationId) {
    if (!illustrationId || typeof illustrationId !== 'string') {
      return Object.freeze({
        url: null,
        alt: '',
        caption: '',
        mimeType: null,
        status: 'missing',
      });
    }

    const existing = entries.get(illustrationId);
    if (existing) {
      return Object.freeze({ ...existing });
    }

    if (inFlight.has(illustrationId)) {
      return inFlight.get(illustrationId);
    }

    const startEpoch = revokeEpoch;
    const loadPromise = (async () => {
      try {
        const record = await db.get(STORES.ILLUSTRATIONS, illustrationId);
        if (startEpoch !== revokeEpoch) {
          return Object.freeze({
            url: null,
            alt: record?.alt || '',
            caption: record?.caption || '',
            mimeType: null,
            status: 'missing',
          });
        }
        if (!record || !(record.blob instanceof Blob) || record.blob.size === 0) {
          const miss = {
            url: null,
            alt: record?.alt || '',
            caption: record?.caption || '',
            mimeType: null,
            status: 'missing',
          };
          entries.set(illustrationId, miss);
          return Object.freeze({ ...miss });
        }

        const headerBuf = await record.blob.slice(0, 16).arrayBuffer();
        if (startEpoch !== revokeEpoch) {
          return Object.freeze({
            url: null,
            alt: record.alt || '',
            caption: record.caption || '',
            mimeType: null,
            status: 'missing',
          });
        }
        const safeMime = detectSafeRasterMime(new Uint8Array(headerBuf));
        if (!safeMime) {
          const corrupt = {
            url: null,
            alt: record.alt || '',
            caption: record.caption || '',
            mimeType: null,
            status: 'corrupted',
          };
          entries.set(illustrationId, corrupt);
          return Object.freeze({ ...corrupt });
        }

        const typedBlob =
          record.blob.type === safeMime
            ? record.blob
            : new Blob([record.blob], { type: safeMime });
        const url = urlApi.createObjectURL(typedBlob);

        const ready = {
          url,
          alt: record.alt || '',
          caption: record.caption || '',
          mimeType: safeMime,
          status: 'ready',
        };
        entries.set(illustrationId, ready);
        return Object.freeze({ ...ready });
      } catch {
        const errEntry = {
          url: null,
          alt: '',
          caption: '',
          mimeType: null,
          status: 'corrupted',
        };
        if (startEpoch === revokeEpoch) {
          entries.set(illustrationId, errEntry);
        }
        return Object.freeze({ ...errEntry });
      } finally {
        inFlight.delete(illustrationId);
      }
    })();

    inFlight.set(illustrationId, loadPromise);
    return loadPromise;
  }

  function markCorrupted(illustrationId) {
    const existing = entries.get(illustrationId);
    if (existing?.url) {
      safeRevoke(existing.url);
    }
    entries.set(illustrationId, {
      url: null,
      alt: existing?.alt || '',
      caption: existing?.caption || '',
      mimeType: null,
      status: 'corrupted',
    });
  }

  /**
   * Revoke cached illustration URLs for a specific set of illustration IDs
   * (e.g. when leaving an episode).
   *
   * @param {Iterable<string>} illustrationIds
   */
  function revokeEpisode(illustrationIds) {
    if (!illustrationIds) return;
    for (const id of illustrationIds) {
      const existing = entries.get(id);
      if (existing) {
        if (existing.url) safeRevoke(existing.url);
        entries.delete(id);
      }
    }
  }

  function revokeAll() {
    revokeEpoch += 1;
    for (const entry of entries.values()) {
      if (entry.url) {
        safeRevoke(entry.url);
      }
    }
    entries.clear();
  }

  function getStats() {
    let activeUrls = 0;
    for (const entry of entries.values()) {
      if (entry.url) activeUrls += 1;
    }
    return Object.freeze({
      entryCount: entries.size,
      activeUrls,
      inFlightCount: inFlight.size,
    });
  }

  return Object.freeze({
    peek,
    getIllustration,
    markCorrupted,
    revokeEpisode,
    revokeAll,
    getStats,
  });
}
