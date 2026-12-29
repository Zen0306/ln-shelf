/**
 * Chapter block & canonical paragraph extractor.
 *
 * Walks a parsed chapter document in strict reading order to produce:
 * - Dedicated paragraph records with canonical IDs (`src/core/ids.js`)
 * - Footnote definitions (EPUB 3 `<aside epub:type="footnote|endnote|rearnote">` and role="doc-footnote")
 * - Anchor ID -> canonical `paragraphId` map for TOC & cross-chapter footnote linking
 * - Exact source-position records for local illustrations (`<img>` and `<svg><image>`)
 */

import { createChapterId, createParagraphId } from '../core/ids.js';
import {
  FORBIDDEN_SUBTREE_TAGS,
  auditDroppedSubtree,
  auditElementAttributes,
  extractSafeLocalImagesFromSvg,
  getEpubTypeTokens,
  getLocalTagName,
  parseChapterXhtmlSafely,
  sanitizeInlineBlock,
} from './sanitizer.js';
import { isExternalOrDangerousUrl, resolveEpubPath } from './path-utils.js';

const HEADING_LEVELS = Object.freeze({
  h1: 1,
  h2: 2,
  h3: 3,
  h4: 4,
  h5: 5,
  h6: 6,
});

const CONTAINER_TAGS = new Set([
  'body',
  'main',
  'article',
  'section',
  'div',
  'header',
  'footer',
  'nav',
  'ul',
  'ol',
  'dl',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
]);

const ATOMIC_BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'li', 'dt', 'dd', 'pre', 'td', 'th']);

const FOOTNOTE_TYPES = new Set(['footnote', 'endnote', 'rearnote']);

function countWords(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  // Count both space-delimited words and CJK characters sensibly
  const latinWords = trimmed.split(/\s+/).filter(Boolean).length;
  return latinWords;
}

function isFootnoteContainer(el) {
  const tag = getLocalTagName(el);
  const epubTypes = getEpubTypeTokens(el);
  const role = (el.getAttribute?.('role') || '').toLowerCase();
  if (epubTypes.some((t) => FOOTNOTE_TYPES.has(t))) return true;
  if (role === 'doc-footnote' || role === 'doc-endnote') return true;
  if (tag === 'aside' && (el.getAttribute('id') || '').trim()) return true;
  return false;
}

function hasBlockLevelElementChild(el) {
  for (const child of Array.from(el.children || [])) {
    const tag = getLocalTagName(child);
    if (
      CONTAINER_TAGS.has(tag) ||
      ATOMIC_BLOCK_TAGS.has(tag) ||
      tag === 'hr' ||
      tag === 'figure' ||
      tag === 'aside' ||
      tag === 'svg' ||
      tag === 'img'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Extract structured chapter metadata, ordered paragraphs, footnotes, and image placements
 * from a single untrusted XHTML chapter string.
 *
 * @param {{
 *   rawXhtml: string,
 *   bookId: string,
 *   spineIndex: number,
 *   idref: string,
 *   chapterPath: string,
 *   linear: boolean,
 *   fallbackTitle?: string,
 *   globalParagraphStart: number,
 *   telemetry: ReturnType<import('./sanitizer.js').createSanitizerTelemetry>,
 * }} params
 */
export function extractChapterContent({
  rawXhtml,
  bookId,
  spineIndex,
  idref,
  chapterPath,
  linear,
  fallbackTitle = '',
  globalParagraphStart = 0,
  telemetry,
}) {
  const chapterId = createChapterId(bookId, spineIndex);
  const { body, docTitle } = parseChapterXhtmlSafely(rawXhtml, telemetry);

  const paragraphs = [];
  const rawImagePlacements = [];
  /** @type {Record<string, string>} */
  const anchors = Object.create(null);
  const footnoteDefs = [];

  let firstHeadingTitle = '';
  let ordinal = 0;
  let globalIndex = globalParagraphStart;

  function registerAnchors(ids, paragraphId) {
    for (const id of ids) {
      if (id && !anchors[id]) {
        anchors[id] = paragraphId;
      }
    }
  }

  function pushParagraph({
    type,
    headingLevel = null,
    text = '',
    html = '',
    footnoteRefs = [],
    anchorIds = [],
    pendingImage = null,
    lang = null,
    dir = null,
  }) {
    const paragraphId = createParagraphId(chapterId, ordinal);
    const record = {
      id: paragraphId,
      bookId,
      chapterId,
      chapterIndex: spineIndex,
      ordinal,
      globalIndex,
      type,
      headingLevel,
      text,
      html,
      charCount: text.length,
      wordCount: countWords(text),
      illustrationId: null, // Populated during asset extraction once raster image is verified
      footnoteRefs,
      anchorIds,
      lang,
      dir,
    };

    registerAnchors(anchorIds, paragraphId);

    if (pendingImage) {
      rawImagePlacements.push({
        chapterId,
        chapterIndex: spineIndex,
        paragraphId,
        paragraphOrdinal: ordinal,
        paragraphRecord: record,
        imagePath: pendingImage.path,
        alt: pendingImage.alt || '',
        caption: pendingImage.caption || '',
        isFullPage: Boolean(pendingImage.isFullPage),
      });
    }

    paragraphs.push(record);
    ordinal += 1;
    globalIndex += 1;
    return record;
  }

  function collectPendingAnchors(el, inheritedAnchors) {
    const id = (el.getAttribute?.('id') || '').trim();
    return id ? [...inheritedAnchors, id] : inheritedAnchors;
  }

  function walkNode(node, inheritedAnchors = []) {
    if (node.nodeType !== 1) return;
    const tag = getLocalTagName(node);

    if (FORBIDDEN_SUBTREE_TAGS.has(tag)) {
      auditDroppedSubtree(node, telemetry);
      return;
    }

    const activeAnchors = collectPendingAnchors(node, inheritedAnchors);

    // Footnote definition container (`<aside epub:type="footnote">`, etc.)
    if (isFootnoteContainer(node)) {
      const sanitized = sanitizeInlineBlock(node, chapterPath, telemetry);
      const fnId = (node.getAttribute('id') || '').trim();
      if (sanitized.text) {
        const fnPara = pushParagraph({
          type: 'footnote',
          text: sanitized.text,
          html: sanitized.html,
          footnoteRefs: sanitized.footnoteRefs,
          anchorIds: [...new Set([...activeAnchors, ...sanitized.anchorIds])],
        });
        if (fnId) {
          footnoteDefs.push({
            anchorId: fnId,
            sourcePath: chapterPath,
            chapterId,
            paragraphId: fnPara.id,
            text: sanitized.text,
            html: sanitized.html,
          });
        }
      }
      return;
    }

    // Explicit SVG policy: inspect strictly for local raster <image> wrappers; discard raw SVG
    if (tag === 'svg') {
      const svgImages = extractSafeLocalImagesFromSvg(node, chapterPath, telemetry);
      for (const img of svgImages) {
        pushParagraph({
          type: 'illustration',
          text: img.alt || '',
          html: '',
          anchorIds: activeAnchors,
          pendingImage: { path: img.path, alt: img.alt, caption: '', isFullPage: true },
        });
      }
      return;
    }

    // Standalone <img>
    if (tag === 'img') {
      auditElementAttributes(node, telemetry);
      const src = (node.getAttribute('src') || '').trim();
      const alt = (node.getAttribute('alt') || '').trim();
      if (src && !isExternalOrDangerousUrl(src)) {
        const resolved = resolveEpubPath(chapterPath, src);
        if (resolved?.path) {
          pushParagraph({
            type: 'illustration',
            text: alt,
            html: '',
            anchorIds: activeAnchors,
            pendingImage: { path: resolved.path, alt, caption: '', isFullPage: true },
          });
        }
      }
      return;
    }

    // <figure> with image + optional <figcaption>
    if (tag === 'figure') {
      auditElementAttributes(node, telemetry);
      const captionEl = Array.from(node.children).find((c) => getLocalTagName(c) === 'figcaption');
      const captionSanitized = captionEl
        ? sanitizeInlineBlock(captionEl, chapterPath, telemetry)
        : null;
      const figSanitized = sanitizeInlineBlock(node, chapterPath, telemetry);

      if (figSanitized.inlineImages.length > 0) {
        for (let i = 0; i < figSanitized.inlineImages.length; i += 1) {
          const img = figSanitized.inlineImages[i];
          const captionText = i === 0 ? captionSanitized?.text || '' : '';
          pushParagraph({
            type: 'illustration',
            text: captionText || img.alt || '',
            html: i === 0 ? captionSanitized?.html || '' : '',
            anchorIds: [...new Set([...activeAnchors, ...figSanitized.anchorIds])],
            pendingImage: {
              path: img.path,
              alt: img.alt,
              caption: captionText,
              isFullPage: true,
            },
          });
        }
      } else if (figSanitized.text) {
        pushParagraph({
          type: 'paragraph',
          text: figSanitized.text,
          html: figSanitized.html,
          footnoteRefs: figSanitized.footnoteRefs,
          anchorIds: [...new Set([...activeAnchors, ...figSanitized.anchorIds])],
        });
      }
      return;
    }

    // Scene break <hr>
    if (tag === 'hr') {
      auditElementAttributes(node, telemetry);
      pushParagraph({
        type: 'hr',
        text: '* * *',
        html: '',
        anchorIds: activeAnchors,
      });
      return;
    }

    // Atomic text blocks (p, h1..h6, blockquote, li, etc.)
    if (ATOMIC_BLOCK_TAGS.has(tag)) {
      // Handle <blockquote> or <li> that wraps multiple <p> children
      if ((tag === 'blockquote' || tag === 'li') && hasBlockLevelElementChild(node)) {
        auditElementAttributes(node, telemetry);
        for (const child of Array.from(node.children)) {
          walkNode(child, activeAnchors);
        }
        return;
      }

      const sanitized = sanitizeInlineBlock(node, chapterPath, telemetry);
      const mergedAnchors = [...new Set([...activeAnchors, ...sanitized.anchorIds])];
      const lang = (node.getAttribute('lang') || node.getAttribute('xml:lang') || '').trim() || null;
      const dir = (node.getAttribute('dir') || '').trim() || null;

      if (sanitized.text) {
        const headingLevel = HEADING_LEVELS[tag] || null;
        const blockType = headingLevel
          ? 'heading'
          : tag === 'blockquote'
            ? 'blockquote'
            : tag === 'li'
              ? 'list-item'
              : 'paragraph';

        if (headingLevel && !firstHeadingTitle) {
          firstHeadingTitle = sanitized.text;
        }

        pushParagraph({
          type: blockType,
          headingLevel,
          text: sanitized.text,
          html: sanitized.html,
          footnoteRefs: sanitized.footnoteRefs,
          anchorIds: mergedAnchors,
          lang,
          dir,
        });
      }

      // Emit any inline local images embedded inside the paragraph as explicit illustration blocks
      for (const img of sanitized.inlineImages) {
        pushParagraph({
          type: 'illustration',
          text: img.alt || '',
          html: '',
          anchorIds: sanitized.text ? [] : mergedAnchors,
          pendingImage: {
            path: img.path,
            alt: img.alt,
            caption: '',
            isFullPage: !sanitized.text,
          },
        });
      }
      return;
    }

    // Generic containers (body, section, div, ul, ol, etc.)
    auditElementAttributes(node, telemetry);
    if (hasBlockLevelElementChild(node)) {
      // Capture any loose direct text runs alongside block children safely
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 1) {
          walkNode(child, activeAnchors);
        } else if (child.nodeType === 3) {
          const loose = (child.nodeValue || '').replace(/\s+/g, ' ').trim();
          if (loose) {
            pushParagraph({
              type: 'paragraph',
              text: loose,
              html: sanitizeInlineBlock(
                { nodeType: 1, childNodes: [child] },
                chapterPath,
                telemetry
              ).html,
              anchorIds: activeAnchors,
            });
          }
        }
      }
      return;
    }

    // Leaf container (e.g., <div>Some paragraph text</div>)
    const leaf = sanitizeInlineBlock(node, chapterPath, telemetry);
    const mergedAnchors = [...new Set([...activeAnchors, ...leaf.anchorIds])];
    if (leaf.text) {
      pushParagraph({
        type: 'paragraph',
        text: leaf.text,
        html: leaf.html,
        footnoteRefs: leaf.footnoteRefs,
        anchorIds: mergedAnchors,
      });
    }
    for (const img of leaf.inlineImages) {
      pushParagraph({
        type: 'illustration',
        text: img.alt || '',
        html: '',
        anchorIds: leaf.text ? [] : mergedAnchors,
        pendingImage: { path: img.path, alt: img.alt, caption: '', isFullPage: !leaf.text },
      });
    }
  }

  if (body) {
    walkNode(body, []);
  }

  const resolvedTitle =
    fallbackTitle || firstHeadingTitle || docTitle || `Chapter ${spineIndex + 1}`;

  const wordCount = paragraphs.reduce((sum, p) => sum + p.wordCount, 0);
  const charCount = paragraphs.reduce((sum, p) => sum + p.charCount, 0);

  const chapterRecord = {
    id: chapterId,
    bookId,
    spineIndex,
    idref,
    href: chapterPath,
    title: resolvedTitle,
    linear,
    paragraphCount: paragraphs.length,
    firstParagraphId: paragraphs[0]?.id || null,
    lastParagraphId: paragraphs[paragraphs.length - 1]?.id || null,
    illustrationCount: 0, // Updated after raster verification
    wordCount,
    charCount,
    footnotes: [],
    anchors,
  };

  return {
    chapterRecord,
    paragraphs,
    rawImagePlacements,
    footnoteDefs,
    nextGlobalParagraphIndex: globalIndex,
  };
}

/**
 * Resolve cross-chapter and same-chapter footnote references across all extracted chapters.
 *
 * @param {Array<{ chapterRecord: any, paragraphs: any[], footnoteDefs: any[] }>} extractedChapters
 */
export function linkBookFootnotesAndReferences(extractedChapters) {
  const chapterByLowerPath = new Map();
  const footnoteDefByKey = new Map();

  for (const item of extractedChapters) {
    const lowerPath = item.chapterRecord.href.toLowerCase();
    chapterByLowerPath.set(lowerPath, item);
    for (const fnDef of item.footnoteDefs) {
      footnoteDefByKey.set(`${lowerPath}#${fnDef.anchorId}`, fnDef);
    }
  }

  for (const item of extractedChapters) {
    const attachedFootnotes = [];
    const seenIds = new Set();

    for (const para of item.paragraphs) {
      if (!para.footnoteRefs || para.footnoteRefs.length === 0) continue;

      for (const ref of para.footnoteRefs) {
        const targetLowerPath = String(ref.targetPath || '').toLowerCase();
        const targetChapterEntry = chapterByLowerPath.get(targetLowerPath);
        if (!targetChapterEntry) continue;

        ref.targetChapterId = targetChapterEntry.chapterRecord.id;
        const fragment = ref.targetFragment;
        if (fragment && targetChapterEntry.chapterRecord.anchors[fragment]) {
          ref.targetParagraphId = targetChapterEntry.chapterRecord.anchors[fragment];
        } else {
          ref.targetParagraphId = targetChapterEntry.chapterRecord.firstParagraphId;
        }

        if (fragment) {
          const fnKey = `${targetLowerPath}#${fragment}`;
          let fnDef = footnoteDefByKey.get(fnKey);
          // Fallback: if a `noteref` points to a normal paragraph (common in EPUB 2 notes files)
          if (!fnDef && ref.linkType === 'footnote' && ref.targetParagraphId) {
            const targetPara = targetChapterEntry.paragraphs.find(
              (p) => p.id === ref.targetParagraphId
            );
            if (targetPara && targetPara.text) {
              fnDef = {
                anchorId: fragment,
                sourcePath: targetChapterEntry.chapterRecord.href,
                chapterId: targetChapterEntry.chapterRecord.id,
                paragraphId: targetPara.id,
                text: targetPara.text,
                html: targetPara.html,
              };
            }
          }

          if (fnDef) {
            const uniqueFnId = `${fnDef.chapterId}#${fnDef.anchorId}`;
            ref.footnoteId = uniqueFnId;
            if (!seenIds.has(uniqueFnId)) {
              seenIds.add(uniqueFnId);
              attachedFootnotes.push({
                id: uniqueFnId,
                anchorId: fnDef.anchorId,
                label: ref.label || fnDef.anchorId,
                targetChapterId: fnDef.chapterId,
                targetParagraphId: fnDef.paragraphId,
                text: fnDef.text,
                html: fnDef.html,
              });
            }
          }
        }
      }
    }

    item.chapterRecord.footnotes = attachedFootnotes;
  }
}
