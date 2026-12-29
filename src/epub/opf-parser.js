/**
 * EPUB META-INF/container.xml and OPF (EPUB 2 & EPUB 3) package parser.
 * Parses strictly via detached DOMParser XML documents.
 */

import { EpubImportError, EPUB_ERROR_CODES } from './errors.js';
import { normalizeArchivePath, resolveEpubPath, normalizeSortTitle } from './path-utils.js';

function parseXmlDocument(xmlText, label) {
  if (typeof globalThis.DOMParser !== 'function') {
    throw new EpubImportError(
      EPUB_ERROR_CODES.PARSE_ERROR,
      `DOMParser is unavailable while parsing ${label}.`,
      { recoverable: false }
    );
  }
  const doc = new globalThis.DOMParser().parseFromString(String(xmlText || ''), 'application/xml');
  const parserError = doc.getElementsByTagName('parsererror')[0];
  if (parserError || !doc.documentElement) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.INVALID_OPF,
      `Malformed XML in ${label}: ${parserError?.textContent?.slice(0, 160) || 'empty document'}`,
      {
        userMessage: `This EPUB contains invalid XML in ${label} and cannot be imported.`,
      }
    );
  }
  return doc;
}

function cleanText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function getElementsByLocalName(root, localName) {
  const lower = localName.toLowerCase();
  const matched = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i += 1) {
    if ((all[i].localName || all[i].tagName || '').toLowerCase() === lower) {
      matched.push(all[i]);
    }
  }
  return matched;
}

/**
 * Parse `META-INF/container.xml` and return the normalized archive path of the OPF rootfile.
 * @param {string} containerXmlText
 * @returns {string}
 */
export function parseContainerXml(containerXmlText) {
  if (!containerXmlText || !containerXmlText.trim()) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.MISSING_CONTAINER,
      'META-INF/container.xml is empty.',
      { userMessage: 'This EPUB is missing a valid META-INF/container.xml file.' }
    );
  }

  let doc;
  try {
    doc = parseXmlDocument(containerXmlText, 'META-INF/container.xml');
  } catch (error) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.MISSING_CONTAINER,
      error.message,
      {
        userMessage: 'This EPUB has a corrupted META-INF/container.xml file.',
        cause: error,
      }
    );
  }

  const rootfiles = getElementsByLocalName(doc, 'rootfile');
  const preferred =
    rootfiles.find(
      (el) => (el.getAttribute('media-type') || '').trim().toLowerCase() === 'application/oebps-package+xml'
    ) || rootfiles[0];

  const rawFullPath = preferred?.getAttribute('full-path')?.trim() || '';
  const opfPath = normalizeArchivePath(rawFullPath);
  if (!opfPath) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.MISSING_CONTAINER,
      `Invalid or missing OPF full-path in container.xml: "${rawFullPath}".`,
      { userMessage: 'This EPUB does not point to a valid package OPF file.' }
    );
  }

  return opfPath;
}

/**
 * Parse an EPUB 2 or EPUB 3 OPF package document.
 *
 * @param {string} opfXmlText
 * @param {string} opfPath Normalized archive path to the OPF file
 * @param {string} [fallbackFileName]
 */
export function parseOpfDocument(opfXmlText, opfPath, fallbackFileName = 'Untitled Volume') {
  const doc = parseXmlDocument(opfXmlText, opfPath);
  const pkgEl = doc.documentElement;
  const epubVersion = cleanText(pkgEl.getAttribute('version') || '2.0');

  const metadataEl = getElementsByLocalName(doc, 'metadata')[0] || pkgEl;

  // Build EPUB 3 <meta refines="#id" property="..."> map and standalone <meta> list
  const metaEls = getElementsByLocalName(metadataEl, 'meta');
  /** @type {Map<string, Array<{ property: string, value: string }>>} */
  const refinements = new Map();
  const standaloneMetas = [];

  for (const m of metaEls) {
    const property = cleanText(m.getAttribute('property') || '').toLowerCase();
    const refines = cleanText(m.getAttribute('refines') || '');
    const name = cleanText(m.getAttribute('name') || '').toLowerCase();
    const content = cleanText(m.getAttribute('content') || '');
    const textVal = cleanText(m.textContent || '');

    if (refines && property) {
      const targetId = refines.replace(/^#/, '');
      let list = refinements.get(targetId);
      if (!list) {
        list = [];
        refinements.set(targetId, list);
      }
      list.push({ property, value: textVal || content });
    } else {
      standaloneMetas.push({
        id: cleanText(m.getAttribute('id') || ''),
        property,
        name,
        content,
        value: textVal || content,
      });
    }
  }

  // Titles (prefer main title in EPUB 3)
  const titleEls = getElementsByLocalName(metadataEl, 'title');
  let title = '';
  let fileAsTitle = '';
  for (const tEl of titleEls) {
    const val = cleanText(tEl.textContent);
    if (!val) continue;
    const id = tEl.getAttribute('id') || '';
    const refs = id ? refinements.get(id) || [] : [];
    const titleType = refs.find((r) => r.property === 'title-type')?.value?.toLowerCase();
    const fileAs = refs.find((r) => r.property === 'file-as')?.value;
    if (!title || titleType === 'main') {
      title = val;
      if (fileAs) fileAsTitle = fileAs;
    }
  }
  if (!title) {
    title = cleanText(fallbackFileName.replace(/\.epub$/i, '')) || 'Untitled Volume';
  }

  // Authors / creators
  const creatorEls = getElementsByLocalName(metadataEl, 'creator');
  const authors = [];
  for (const cEl of creatorEls) {
    const val = cleanText(cEl.textContent);
    if (val && !authors.includes(val)) {
      authors.push(val);
    }
  }
  const author = authors.join(', ') || 'Unknown Author';

  const language = cleanText(getElementsByLocalName(metadataEl, 'language')[0]?.textContent || 'und');
  const publisher = cleanText(getElementsByLocalName(metadataEl, 'publisher')[0]?.textContent || '');
  const identifier = cleanText(getElementsByLocalName(metadataEl, 'identifier')[0]?.textContent || '');
  const rawDescription = cleanText(getElementsByLocalName(metadataEl, 'description')[0]?.textContent || '');
  // Strip any stray HTML tags from dc:description so metadata stays clean plain text
  const description = rawDescription.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  // Series & volume metadata (EPUB 3 belongs-to-collection + Calibre fallback)
  let series = '';
  let volume = '';

  const collectionMeta = standaloneMetas.find((m) => m.property === 'belongs-to-collection' && m.value);
  if (collectionMeta) {
    series = collectionMeta.value;
    if (collectionMeta.id) {
      const colRefs = refinements.get(collectionMeta.id) || [];
      const pos = colRefs.find((r) => r.property === 'group-position')?.value;
      if (pos) volume = pos;
    }
  }

  if (!series) {
    const calSeries = standaloneMetas.find((m) => m.name === 'calibre:series' && m.content);
    if (calSeries) series = calSeries.content;
  }
  if (!volume) {
    const calIdx = standaloneMetas.find((m) => m.name === 'calibre:series_index' && m.content);
    if (calIdx) volume = calIdx.content;
  }

  // EPUB 2 cover meta (`<meta name="cover" content="cover-image-id"/>`)
  const epub2CoverMeta = standaloneMetas.find((m) => m.name === 'cover' && m.content)?.content || null;

  // Manifest parsing
  const manifestEl = getElementsByLocalName(doc, 'manifest')[0];
  if (!manifestEl) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.INVALID_OPF,
      `Missing <manifest> element in ${opfPath}.`,
      { userMessage: 'This EPUB package is missing its manifest.' }
    );
  }

  /** @type {Map<string, { id: string, href: string, path: string, mediaType: string, properties: string[] }>} */
  const manifestById = new Map();
  /** @type {Map<string, { id: string, href: string, path: string, mediaType: string, properties: string[] }>} */
  const manifestByPath = new Map();
  let navItem = null;
  let ncxItem = null;
  let epub3CoverItem = null;

  for (const itemEl of getElementsByLocalName(manifestEl, 'item')) {
    const id = cleanText(itemEl.getAttribute('id') || '');
    const href = (itemEl.getAttribute('href') || '').trim();
    const mediaType = cleanText(itemEl.getAttribute('media-type') || '').toLowerCase();
    const properties = cleanText(itemEl.getAttribute('properties') || '')
      .split(/\s+/)
      .filter(Boolean);

    if (!id || !href) continue;
    const resolved = resolveEpubPath(opfPath, href);
    if (!resolved) continue; // Reject external or path-traversal manifest items safely

    const item = Object.freeze({
      id,
      href,
      path: resolved.path,
      mediaType,
      properties: Object.freeze(properties),
    });

    manifestById.set(id, item);
    manifestByPath.set(item.path.toLowerCase(), item);

    if (!navItem && properties.includes('nav')) {
      navItem = item;
    }
    if (!epub3CoverItem && properties.includes('cover-image')) {
      epub3CoverItem = item;
    }
    if (!ncxItem && mediaType === 'application/x-dtbncx+xml') {
      ncxItem = item;
    }
  }

  // Spine parsing
  const spineEl = getElementsByLocalName(doc, 'spine')[0];
  if (!spineEl) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.INVALID_OPF,
      `Missing <spine> element in ${opfPath}.`,
      { userMessage: 'This EPUB package is missing its reading spine.' }
    );
  }

  const spineTocId = cleanText(spineEl.getAttribute('toc') || '');
  if (spineTocId && manifestById.has(spineTocId)) {
    ncxItem = manifestById.get(spineTocId);
  }

  const spine = [];
  const warnings = [];
  for (const refEl of getElementsByLocalName(spineEl, 'itemref')) {
    const idref = cleanText(refEl.getAttribute('idref') || '');
    if (!idref) continue;
    const item = manifestById.get(idref);
    if (!item) {
      warnings.push(`Spine itemref "${idref}" not found in manifest.`);
      continue;
    }
    const linearAttr = cleanText(refEl.getAttribute('linear') || 'yes').toLowerCase();
    spine.push(
      Object.freeze({
        idref,
        path: item.path,
        mediaType: item.mediaType,
        properties: item.properties,
        linear: linearAttr !== 'no',
      })
    );
  }

  if (spine.length === 0) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.NO_READABLE_CHAPTERS,
      `OPF spine in ${opfPath} resolved zero manifest items.`,
      { userMessage: 'This EPUB contains no readable chapters in its spine.' }
    );
  }

  // Optional EPUB 2 <guide> landmarks (e.g. cover page reference)
  const guide = [];
  const guideEl = getElementsByLocalName(doc, 'guide')[0];
  if (guideEl) {
    for (const refEl of getElementsByLocalName(guideEl, 'reference')) {
      const type = cleanText(refEl.getAttribute('type') || '').toLowerCase();
      const href = (refEl.getAttribute('href') || '').trim();
      const resolved = resolveEpubPath(opfPath, href);
      if (type && resolved) {
        guide.push(
          Object.freeze({
            type,
            title: cleanText(refEl.getAttribute('title') || ''),
            path: resolved.path,
            fragment: resolved.fragment,
          })
        );
      }
    }
  }

  return Object.freeze({
    opfPath,
    epubVersion,
    metadata: Object.freeze({
      title,
      sortTitle: normalizeSortTitle(fileAsTitle || title),
      author,
      authors: Object.freeze(authors),
      series,
      volume,
      language,
      publisher,
      identifier,
      description,
    }),
    manifestById,
    manifestByPath,
    spine: Object.freeze(spine),
    navItem,
    ncxItem,
    epub3CoverItem,
    epub2CoverMeta,
    guide: Object.freeze(guide),
    warnings,
  });
}
