/**
 * Strict allowlist XHTML parser & inline HTML sanitizer for untrusted EPUB content.
 *
 * Security invariants:
 * - Parses XHTML in a detached inert `DOMParser` (`application/xhtml+xml`, falling back
 *   to detached `text/html` on malformed markup). Never attaches untrusted nodes to the
 *   live `document`, preventing script execution and preventing outbound network fetches.
 * - Drops entire subtrees for active/dangerous tags (`script`, `style`, `iframe`, `object`,
 *   `embed`, `form`, `link`, `meta`, `base`, `canvas`, `video`, `audio`, `template`, etc.).
 * - Explicit SVG policy: raw `<svg>` tags are NEVER preserved in sanitized HTML. Inline
 *   `<svg>` wrappers are inspected strictly for safe local raster `<image>` references
 *   (outside `<script>`/`<foreignObject>`), and all raw SVG markup is discarded.
 * - Strips every `on*` event handler, `style`, `srcdoc`, `formaction`, and any remote or
 *   dangerous URL (`http:`, `https:`, `//`, `javascript:`, `vbscript:`, `data:`, `blob:`).
 */

import { isExternalOrDangerousUrl, resolveEpubPath } from './path-utils.js';

export const FORBIDDEN_SUBTREE_TAGS = new Set([
  'script',
  'noscript',
  'style',
  'link',
  'meta',
  'base',
  'title',
  'head',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'option',
  'textarea',
  'template',
  'canvas',
  'audio',
  'video',
  'source',
  'track',
  'foreignobject',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'use',
]);

export const ALLOWED_INLINE_TAGS = new Set([
  'em',
  'strong',
  'i',
  'b',
  'u',
  's',
  'del',
  'ins',
  'small',
  'sub',
  'sup',
  'ruby',
  'rb',
  'rt',
  'rp',
  'rtc',
  'br',
  'wbr',
  'code',
  'kbd',
  'q',
  'abbr',
  'cite',
  'span',
]);

export const VOID_INLINE_TAGS = new Set(['br', 'wbr']);

export function createSanitizerTelemetry() {
  return {
    usedHtmlFallback: false,
    strippedScripts: 0,
    strippedHandlers: 0,
    strippedForbiddenElements: 0,
    strippedSvgElements: 0,
    blockedRemoteUrls: 0,
  };
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function getLocalTagName(node) {
  if (!node || node.nodeType !== 1) return '';
  return (node.localName || node.tagName || '').toLowerCase();
}

export function getEpubTypeTokens(el) {
  if (!el || !el.attributes) return [];
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i];
    const name = attr.name.toLowerCase();
    if (name === 'epub:type' || (attr.localName && attr.localName.toLowerCase() === 'type' && name.includes(':'))) {
      return String(attr.value || '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
    }
  }
  return [];
}

/**
 * Audit attributes on an element for security telemetry (`on*` handlers & dangerous URLs).
 */
export function auditElementAttributes(el, telemetry) {
  if (!el || !el.attributes) return;
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i];
    const name = attr.name.toLowerCase();
    if (name.startsWith('on')) {
      telemetry.strippedHandlers += 1;
    } else if (
      (name === 'src' || name === 'href' || name === 'xlink:href' || name === 'poster' || name === 'srcset') &&
      isExternalOrDangerousUrl(attr.value)
    ) {
      telemetry.blockedRemoteUrls += 1;
    }
  }
}

/**
 * Recursively tally forbidden elements/handlers/remote URLs inside a dropped subtree
 * so security telemetry remains accurate even when dropping `<svg>` or `<script>`.
 */
export function auditDroppedSubtree(rootEl, telemetry) {
  const rootTag = getLocalTagName(rootEl);
  if (rootTag === 'script') {
    telemetry.strippedScripts += 1;
  } else if (rootTag === 'svg') {
    telemetry.strippedSvgElements += 1;
  } else if (FORBIDDEN_SUBTREE_TAGS.has(rootTag)) {
    telemetry.strippedForbiddenElements += 1;
  }
  auditElementAttributes(rootEl, telemetry);

  const descendants = rootEl.getElementsByTagName ? rootEl.getElementsByTagName('*') : [];
  for (let i = 0; i < descendants.length; i += 1) {
    const d = descendants[i];
    const tag = getLocalTagName(d);
    if (tag === 'script') {
      telemetry.strippedScripts += 1;
    } else if (tag === 'svg') {
      telemetry.strippedSvgElements += 1;
    } else if (FORBIDDEN_SUBTREE_TAGS.has(tag)) {
      telemetry.strippedForbiddenElements += 1;
    }
    auditElementAttributes(d, telemetry);
  }
}

/**
 * Parse untrusted EPUB XHTML strictly inside a detached `DOMParser` document.
 * Falls back cleanly to detached `text/html` when malformed XML occurs (which never
 * executes scripts and never initiates network requests).
 *
 * @param {string} rawXhtml
 * @param {ReturnType<typeof createSanitizerTelemetry>} telemetry
 * @returns {{ doc: Document, body: Element | null, docTitle: string }}
 */
export function parseChapterXhtmlSafely(rawXhtml, telemetry) {
  const parser = new globalThis.DOMParser();
  const source = String(rawXhtml || '');

  let doc = parser.parseFromString(source, 'application/xhtml+xml');
  const hasXmlError =
    !doc.documentElement ||
    doc.getElementsByTagName('parsererror').length > 0 ||
    getLocalTagName(doc.documentElement) === 'parsererror';

  if (hasXmlError) {
    telemetry.usedHtmlFallback = true;
    doc = parser.parseFromString(source, 'text/html');
  }

  let docTitle = '';
  const titleEl = doc.getElementsByTagName('title')[0];
  if (titleEl && titleEl.textContent) {
    docTitle = titleEl.textContent.replace(/\s+/g, ' ').trim();
  }

  // Locate <body> safely in both XML and HTML parsed docs
  let body = doc.body || null;
  if (!body) {
    const bodies = Array.from(doc.getElementsByTagName('*')).filter(
      (el) => getLocalTagName(el) === 'body'
    );
    body = bodies[0] || doc.documentElement || null;
  }

  // Audit any forbidden <head> elements (e.g. external <link> / <script> / <style>)
  const heads = Array.from(doc.getElementsByTagName('*')).filter(
    (el) => getLocalTagName(el) === 'head'
  );
  for (const head of heads) {
    for (const child of Array.from(head.children)) {
      const tag = getLocalTagName(child);
      if (tag !== 'title') {
        auditDroppedSubtree(child, telemetry);
      }
    }
  }

  return { doc, body, docTitle };
}

/**
 * Explicit SVG handling helper:
 * Inspects an inline `<svg>` strictly for safe local `<image>` references outside
 * `<script>` / `<foreignObject>`. Never preserves raw `<svg>` DOM.
 *
 * @param {Element} svgEl
 * @param {string} chapterPath
 * @param {ReturnType<typeof createSanitizerTelemetry>} telemetry
 * @returns {Array<{ path: string, alt: string }>}
 */
export function extractSafeLocalImagesFromSvg(svgEl, chapterPath, telemetry) {
  const found = [];

  function walk(node) {
    const tag = getLocalTagName(node);
    if (tag === 'script' || tag === 'foreignobject' || FORBIDDEN_SUBTREE_TAGS.has(tag)) {
      auditDroppedSubtree(node, telemetry);
      return;
    }
    auditElementAttributes(node, telemetry);

    if (tag === 'image') {
      const rawHref = (
        node.getAttribute('href') ||
        node.getAttribute('xlink:href') ||
        (typeof node.getAttributeNS === 'function'
          ? node.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
          : '') ||
        ''
      ).trim();

      if (rawHref && !isExternalOrDangerousUrl(rawHref)) {
        const resolved = resolveEpubPath(chapterPath, rawHref);
        if (resolved?.path) {
          const alt = (node.getAttribute('aria-label') || node.getAttribute('alt') || '').trim();
          found.push({ path: resolved.path, alt });
        }
      }
      return;
    }

    for (const child of Array.from(node.children || [])) {
      walk(child);
    }
  }

  telemetry.strippedSvgElements += 1;
  auditElementAttributes(svgEl, telemetry);
  for (const child of Array.from(svgEl.children || [])) {
    walk(child);
  }

  return found;
}

/**
 * Serialize inline sanitized content from a block node into:
 * - `html`: strictly allowlisted safe inline HTML string
 * - `text`: normalized plain text (for TTS, VN Box, search)
 * - `footnoteRefs`: internal/noteref links discovered inside the block
 * - `inlineImages`: verified local `<img>` / `<svg><image>` paths encountered inline
 * - `anchorIds`: original element `id` attributes captured for TOC/footnote resolution
 */
export function sanitizeInlineBlock(rootNode, chapterPath, telemetry) {
  const footnoteRefs = [];
  const inlineImages = [];
  const anchorIds = [];

  function collectId(el) {
    const id = (el.getAttribute?.('id') || '').trim();
    if (id && !anchorIds.includes(id)) {
      anchorIds.push(id);
    }
  }

  function renderChildren(parent) {
    let html = '';
    let text = '';
    for (const child of Array.from(parent.childNodes || [])) {
      const part = renderNode(child);
      html += part.html;
      text += part.text;
    }
    return { html, text };
  }

  function renderNode(node) {
    if (node.nodeType === 3) {
      const raw = node.nodeValue || '';
      return { html: escapeHtml(raw), text: raw };
    }
    if (node.nodeType !== 1) {
      return { html: '', text: '' };
    }

    const tag = getLocalTagName(node);

    // Drop forbidden subtrees completely
    if (FORBIDDEN_SUBTREE_TAGS.has(tag)) {
      auditDroppedSubtree(node, telemetry);
      return { html: '', text: '' };
    }

    // Explicit SVG policy: never pass raw <svg>; extract local raster <image> refs only
    if (tag === 'svg') {
      const svgImages = extractSafeLocalImagesFromSvg(node, chapterPath, telemetry);
      for (const img of svgImages) {
        inlineImages.push(img);
      }
      return { html: '', text: '' };
    }

    collectId(node);
    auditElementAttributes(node, telemetry);

    // Inline <img>: block external URLs; collect verified local archive paths
    if (tag === 'img') {
      const src = (node.getAttribute('src') || '').trim();
      const alt = (node.getAttribute('alt') || '').trim();
      if (src && !isExternalOrDangerousUrl(src)) {
        const resolved = resolveEpubPath(chapterPath, src);
        if (resolved?.path) {
          inlineImages.push({ path: resolved.path, alt });
        }
      }
      return { html: '', text: '' };
    }

    // Void safe inline elements (<br>, <wbr>)
    if (VOID_INLINE_TAGS.has(tag)) {
      return { html: `<${tag}>`, text: tag === 'br' ? '\n' : '' };
    }

    // Anchor links: strip raw href to prevent external/JS navigation; keep inert data-ln-* for internal/footnotes
    if (tag === 'a') {
      const inner = renderChildren(node);
      const rawHref = (node.getAttribute('href') || '').trim();
      if (!rawHref || isExternalOrDangerousUrl(rawHref)) {
        // Render only sanitized child text/formatting; link stripped
        return inner;
      }

      const resolved = resolveEpubPath(chapterPath, rawHref);
      if (!resolved) {
        return inner;
      }

      const epubTypes = getEpubTypeTokens(node);
      const role = (node.getAttribute('role') || '').toLowerCase();
      const isNoteref =
        epubTypes.includes('noteref') ||
        role === 'doc-noteref' ||
        /^(?:\[\d+\]|\d+|\*+|[†‡§])$/.test(inner.text.trim()) ||
        Boolean(node.closest?.('sup'));

      const linkType = isNoteref ? 'footnote' : 'internal';
      const refEntry = {
        linkType,
        targetPath: resolved.path,
        targetFragment: resolved.fragment,
        label: inner.text.trim(),
        targetChapterId: null,
        targetParagraphId: null,
        footnoteId: null,
      };
      footnoteRefs.push(refEntry);

      const attrs = [
        `class="${linkType === 'footnote' ? 'ln-noteref' : 'ln-internal-link'}"`,
        `data-ln-link-type="${linkType}"`,
        `data-ln-target-path="${escapeHtml(resolved.path)}"`,
      ];
      if (resolved.fragment) {
        attrs.push(`data-ln-target-fragment="${escapeHtml(resolved.fragment)}"`);
      }

      return {
        html: `<a ${attrs.join(' ')}>${inner.html}</a>`,
        text: inner.text,
      };
    }

    // Allowed safe inline tags
    if (ALLOWED_INLINE_TAGS.has(tag)) {
      const inner = renderChildren(node);
      if (!inner.html && tag !== 'br') {
        return { html: '', text: '' };
      }
      // Keep plain text clean for furigana: exclude <rt>/<rp> from plain TTS text?
      // Keep base text cleanly while retaining full <ruby><rb><rt><rp> in `html`!
      const plainText = tag === 'rt' || tag === 'rp' ? '' : inner.text;
      if (tag === 'span') {
        // Drop redundant bare spans without special semantics to keep sanitized HTML lean
        return { html: inner.html, text: plainText };
      }
      return { html: `<${tag}>${inner.html}</${tag}>`, text: plainText };
    }

    // Any other non-forbidden wrapper element: unwrap safely into children
    return renderChildren(node);
  }

  collectId(rootNode);
  auditElementAttributes(rootNode, telemetry);
  const rendered = renderChildren(rootNode);

  // Normalize whitespace cleanly while preserving intentional <br> newlines
  const normalizedText = rendered.text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const normalizedHtml = rendered.html
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();

  return {
    html: normalizedHtml,
    text: normalizedText,
    footnoteRefs,
    inlineImages,
    anchorIds,
  };
}
