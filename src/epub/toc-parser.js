/**
 * EPUB 3 Navigation Document (`nav.xhtml`) and EPUB 2 NCX (`toc.ncx`) TOC parser,
 * with fallback spine TOC synthesis and canonical chapter/paragraph anchor resolution.
 */

import { resolveEpubPath } from './path-utils.js';

function cleanLabel(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function parseDetachedDocument(text, preferXml = true) {
  const parser = new globalThis.DOMParser();
  if (preferXml) {
    const xmlDoc = parser.parseFromString(String(text || ''), 'application/xml');
    if (xmlDoc.documentElement && xmlDoc.getElementsByTagName('parsererror').length === 0) {
      return xmlDoc;
    }
  }
  return parser.parseFromString(String(text || ''), 'text/html');
}

function getAttrIgnoreNs(el, localName) {
  if (!el || !el.attributes) return '';
  const target = localName.toLowerCase();
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i];
    const name = (attr.localName || attr.name || '').toLowerCase();
    if (name === target || attr.name.toLowerCase().endsWith(`:${target}`)) {
      return attr.value || '';
    }
  }
  return '';
}

function parseNavList(olEl, navPath, depth = 0) {
  if (!olEl || depth > 12) return [];
  const entries = [];

  for (const child of Array.from(olEl.children)) {
    if ((child.localName || child.tagName || '').toLowerCase() !== 'li') continue;

    let label = '';
    let resolved = null;
    let nestedOl = null;

    for (const node of Array.from(child.children)) {
      const tag = (node.localName || node.tagName || '').toLowerCase();
      if (tag === 'a' && !label) {
        label = cleanLabel(node.textContent);
        const href = (node.getAttribute('href') || '').trim();
        resolved = resolveEpubPath(navPath, href);
      } else if (tag === 'span' && !label) {
        label = cleanLabel(node.textContent);
      } else if (tag === 'ol' && !nestedOl) {
        nestedOl = node;
      }
    }

    const children = nestedOl ? parseNavList(nestedOl, navPath, depth + 1) : [];
    if (label || children.length > 0) {
      entries.push({
        label: label || 'Untitled Section',
        path: resolved?.path || null,
        fragment: resolved?.fragment || null,
        chapterId: null,
        paragraphId: null,
        children,
      });
    }
  }

  return entries;
}

/**
 * Parse an EPUB 3 Navigation Document (`nav.xhtml`).
 * @param {string} navText
 * @param {string} navPath
 */
export function parseEpub3Nav(navText, navPath) {
  if (!navText || !navText.trim()) return [];
  const doc = parseDetachedDocument(navText, true);
  const navElements = Array.from(doc.getElementsByTagName('*')).filter(
    (el) => (el.localName || el.tagName || '').toLowerCase() === 'nav'
  );

  const tocNav =
    navElements.find((el) => {
      const epubType = getAttrIgnoreNs(el, 'type').toLowerCase().split(/\s+/);
      const role = (el.getAttribute('role') || '').toLowerCase();
      return epubType.includes('toc') || role === 'doc-toc';
    }) || navElements[0];

  if (!tocNav) return [];
  const rootOl = Array.from(tocNav.children).find(
    (el) => (el.localName || el.tagName || '').toLowerCase() === 'ol'
  ) || Array.from(tocNav.getElementsByTagName('*')).find(
    (el) => (el.localName || el.tagName || '').toLowerCase() === 'ol'
  );

  return parseNavList(rootOl, navPath, 0);
}

function parseNcxNavPoints(parentEl, ncxPath, depth = 0) {
  if (!parentEl || depth > 12) return [];
  const entries = [];

  for (const child of Array.from(parentEl.children)) {
    if ((child.localName || child.tagName || '').toLowerCase() !== 'navpoint') continue;

    let label = '';
    let resolved = null;

    for (const sub of Array.from(child.children)) {
      const tag = (sub.localName || sub.tagName || '').toLowerCase();
      if (tag === 'navlabel') {
        const textEl = Array.from(sub.children).find(
          (t) => (t.localName || t.tagName || '').toLowerCase() === 'text'
        );
        label = cleanLabel(textEl?.textContent || sub.textContent);
      } else if (tag === 'content') {
        const src = (sub.getAttribute('src') || '').trim();
        resolved = resolveEpubPath(ncxPath, src);
      }
    }

    const children = parseNcxNavPoints(child, ncxPath, depth + 1);
    if (label || resolved || children.length > 0) {
      entries.push({
        label: label || 'Untitled Section',
        path: resolved?.path || null,
        fragment: resolved?.fragment || null,
        chapterId: null,
        paragraphId: null,
        children,
      });
    }
  }

  return entries;
}

/**
 * Parse an EPUB 2 NCX (`toc.ncx`) navigation file.
 * @param {string} ncxText
 * @param {string} ncxPath
 */
export function parseEpub2Ncx(ncxText, ncxPath) {
  if (!ncxText || !ncxText.trim()) return [];
  const doc = parseDetachedDocument(ncxText, true);
  const navMap = Array.from(doc.getElementsByTagName('*')).find(
    (el) => (el.localName || el.tagName || '').toLowerCase() === 'navmap'
  );
  if (!navMap) return [];
  return parseNcxNavPoints(navMap, ncxPath, 0);
}

/**
 * Build a flat fallback TOC from extracted chapter records.
 * @param {Array<{ id: string, href: string, title: string, firstParagraphId: string | null }>} chapters
 */
export function buildFallbackToc(chapters) {
  return chapters.map((ch, idx) => ({
    label: ch.title || `Chapter ${idx + 1}`,
    path: ch.href,
    fragment: null,
    chapterId: ch.id,
    paragraphId: ch.firstParagraphId || null,
    children: [],
  }));
}

/**
 * Resolve every TOC entry's `(path, fragment)` to canonical `(chapterId, paragraphId)`
 * using extracted chapter records and their `anchors` maps.
 *
 * @param {Array<any>} rawEntries
 * @param {Array<{ id: string, href: string, firstParagraphId: string | null, anchors: Record<string, string> }>} chapters
 */
export function resolveTocTargets(rawEntries, chapters) {
  const chapterByLowerPath = new Map(
    chapters.map((ch) => [String(ch.href || '').toLowerCase(), ch])
  );

  function mapEntry(entry) {
    const targetChapter = entry.path
      ? chapterByLowerPath.get(entry.path.toLowerCase()) || null
      : null;

    let paragraphId = null;
    if (targetChapter) {
      if (entry.fragment && targetChapter.anchors && targetChapter.anchors[entry.fragment]) {
        paragraphId = targetChapter.anchors[entry.fragment];
      } else {
        paragraphId = targetChapter.firstParagraphId || null;
      }
    }

    return {
      label: entry.label,
      path: entry.path || null,
      fragment: entry.fragment || null,
      chapterId: targetChapter?.id || null,
      paragraphId,
      children: (entry.children || []).map(mapEntry),
    };
  }

  return rawEntries.map(mapEntry);
}

/**
 * Build a map of lowercased chapter archive path -> primary TOC label
 * so chapters without an explicit `<h1>` inherit their TOC title.
 * @param {Array<any>} tocEntries
 * @returns {Map<string, string>}
 */
export function buildChapterTitleMapFromToc(tocEntries) {
  const map = new Map();
  function visit(list) {
    for (const entry of list) {
      if (entry.path && entry.label && !entry.fragment) {
        const key = entry.path.toLowerCase();
        if (!map.has(key)) {
          map.set(key, entry.label);
        }
      } else if (entry.path && entry.label) {
        const key = entry.path.toLowerCase();
        if (!map.has(key)) {
          map.set(key, entry.label);
        }
      }
      if (entry.children?.length) {
        visit(entry.children);
      }
    }
  }
  visit(tocEntries);
  return map;
}
