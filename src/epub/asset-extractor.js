/**
 * Safe raster cover and story illustration extractor.
 *
 * Explicit SVG / Binary Security Policy:
 * - Only verified raster images (`image/jpeg`, `image/png`, `image/webp`, `image/gif`)
 *   validated by binary magic bytes are accepted into `covers` and `illustrations`.
 * - Standalone `.svg` (`image/svg+xml`) and disguised HTML/script files with image
 *   extensions are strictly rejected so zero scriptable images can enter IndexedDB.
 */

import { createIllustrationId } from '../core/ids.js';
import { createCancelError } from './errors.js';

const RASTER_MIME_ALLOWLIST = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

/**
 * Inspect binary magic bytes to verify an image is a real raster image.
 * Returns normalized MIME type or `null` for SVG, HTML, scripts, or unsupported formats.
 *
 * @param {Uint8Array} bytes
 * @returns {'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | null}
 */
export function detectSafeRasterMime(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Determine candidate cover image archive path using the 4-tier EPUB 2 & 3 cascade.
 *
 * @param {ReturnType<import('./opf-parser.js').parseOpfDocument>} opf
 * @param {Array<{ chapterRecord: any, paragraphs: any[], rawImagePlacements: any[] }>} extractedChapters
 * @returns {{ coverPath: string | null, coverWrapperChapterId: string | null }}
 */
export function resolveCoverImageCandidate(opf, extractedChapters) {
  let coverPath = null;
  let coverWrapperChapterId = null;

  // Tier 1: EPUB 3 `properties="cover-image"`
  if (opf.epub3CoverItem && RASTER_MIME_ALLOWLIST.has(opf.epub3CoverItem.mediaType)) {
    coverPath = opf.epub3CoverItem.path;
  }

  // Tier 2: EPUB 2 `<meta name="cover" content="id-or-href"/>`
  if (!coverPath && opf.epub2CoverMeta) {
    const byId = opf.manifestById.get(opf.epub2CoverMeta);
    if (byId && RASTER_MIME_ALLOWLIST.has(byId.mediaType)) {
      coverPath = byId.path;
    } else {
      const byLower = opf.manifestByPath.get(opf.epub2CoverMeta.toLowerCase());
      if (byLower && RASTER_MIME_ALLOWLIST.has(byLower.mediaType)) {
        coverPath = byLower.path;
      }
    }
  }

  // Detect cover-only XHTML spine wrapper (via <guide type="cover"> or first spine item)
  const guideCover = opf.guide.find((g) => g.type === 'cover');
  const candidateWrapper =
    (guideCover
      ? extractedChapters.find(
          (c) => c.chapterRecord.href.toLowerCase() === guideCover.path.toLowerCase()
        )
      : null) || extractedChapters[0];

  if (candidateWrapper) {
    const textParas = candidateWrapper.paragraphs.filter((p) => p.type !== 'illustration');
    const isCoverNamed = /cover/i.test(candidateWrapper.chapterRecord.href) ||
      /cover/i.test(candidateWrapper.chapterRecord.idref) ||
      Boolean(guideCover && candidateWrapper.chapterRecord.href.toLowerCase() === guideCover.path.toLowerCase());

    if (
      textParas.length === 0 &&
      candidateWrapper.rawImagePlacements.length === 1
    ) {
      const onlyImg = candidateWrapper.rawImagePlacements[0];
      if (!coverPath && isCoverNamed) {
        coverPath = onlyImg.imagePath;
        coverWrapperChapterId = candidateWrapper.chapterRecord.id;
      } else if (
        coverPath &&
        onlyImg.imagePath.toLowerCase() === coverPath.toLowerCase()
      ) {
        coverWrapperChapterId = candidateWrapper.chapterRecord.id;
      }
    }
  }

  // Tier 4: Manifest filename/id heuristic fallback
  if (!coverPath) {
    for (const item of opf.manifestById.values()) {
      if (
        RASTER_MIME_ALLOWLIST.has(item.mediaType) &&
        (/cover/i.test(item.id) || /(?:^|\/)cover\.[^/]+$/i.test(item.path))
      ) {
        coverPath = item.path;
        break;
      }
    }
  }

  return { coverPath, coverWrapperChapterId };
}

/**
 * Extract verified raster cover and story illustrations into IndexedDB-ready records
 * with exact `(chapterId, chapterIndex, paragraphId, paragraphOrdinal, ordinal)` mapping.
 *
 * @param {{
 *   bookId: string,
 *   archive: Awaited<ReturnType<import('./zip-reader.js').openEpubArchive>>,
 *   opf: ReturnType<import('./opf-parser.js').parseOpfDocument>,
 *   extractedChapters: Array<{ chapterRecord: any, paragraphs: any[], rawImagePlacements: any[] }>,
 *   signal?: AbortSignal | null,
 * }} params
 */
export async function extractBookAssets({
  bookId,
  archive,
  opf,
  extractedChapters,
  signal = null,
}) {
  const rejectedAssets = [];
  /** @type {Map<string, { blob: Blob, mimeType: string, byteSize: number } | null>} */
  const decodedCache = new Map();

  async function loadVerifiedRaster(imagePath) {
    if (signal?.aborted) {
      throw createCancelError('extracting-assets');
    }
    const key = imagePath.toLowerCase();
    if (decodedCache.has(key)) {
      return decodedCache.get(key);
    }

    const bytes = await archive.readBytes(imagePath);
    if (!bytes) {
      decodedCache.set(key, null);
      return null;
    }

    const verifiedMime = detectSafeRasterMime(bytes);
    if (!verifiedMime) {
      rejectedAssets.push({ path: imagePath, reason: 'Unsupported or non-raster image format (SVG/script rejected)' });
      decodedCache.set(key, null);
      return null;
    }

    const result = {
      blob: new Blob([bytes], { type: verifiedMime }),
      mimeType: verifiedMime,
      byteSize: bytes.byteLength,
    };
    decodedCache.set(key, result);
    return result;
  }

  // 1. Cover extraction
  const { coverPath, coverWrapperChapterId } = resolveCoverImageCandidate(opf, extractedChapters);
  let coverRecord = null;
  let extractedImageBytesTotal = 0;

  if (coverPath) {
    const raster = await loadVerifiedRaster(coverPath);
    if (raster) {
      extractedImageBytesTotal += raster.byteSize;
      coverRecord = {
        bookId,
        blob: raster.blob,
        mimeType: raster.mimeType,
        href: coverPath,
        byteSize: raster.byteSize,
        updatedAt: Date.now(),
      };
    }
  }

  // 2. Story illustrations extraction in exact reading order
  const illustrations = [];
  let illustrationOrdinal = 0;

  for (const ch of extractedChapters) {
    // Skip cover-only wrapper page so cover is not duplicated as a locked gallery spoiler
    if (coverWrapperChapterId && ch.chapterRecord.id === coverWrapperChapterId) {
      continue;
    }

    let chIllustrationCount = 0;
    for (const placement of ch.rawImagePlacements) {
      const raster = await loadVerifiedRaster(placement.imagePath);
      if (!raster) continue;

      const illustrationId = createIllustrationId(bookId, illustrationOrdinal);
      placement.paragraphRecord.illustrationId = illustrationId;
      extractedImageBytesTotal += raster.byteSize;

      illustrations.push({
        id: illustrationId,
        bookId,
        chapterId: placement.chapterId,
        chapterIndex: placement.chapterIndex,
        paragraphId: placement.paragraphId,
        paragraphOrdinal: placement.paragraphOrdinal,
        ordinal: illustrationOrdinal,
        href: placement.imagePath,
        alt: placement.alt,
        caption: placement.caption,
        mimeType: raster.mimeType,
        blob: raster.blob,
        byteSize: raster.byteSize,
        isFullPage: placement.isFullPage,
        unlockedAt: 0, // Locked by default; Phase 7 unlocks progressively while reading
      });

      illustrationOrdinal += 1;
      chIllustrationCount += 1;
    }

    ch.chapterRecord.illustrationCount = chIllustrationCount;

    // Drop any illustration-only placeholder blocks whose image failed raster validation
    // (e.g., rejected .svg or disguised HTML-in-.png) so Reader never sees empty image boxes.
    const beforeLen = ch.paragraphs.length;
    ch.paragraphs = ch.paragraphs.filter(
      (p) => !(p.type === 'illustration' && !p.illustrationId)
    );
    if (ch.paragraphs.length !== beforeLen) {
      ch.chapterRecord.paragraphCount = ch.paragraphs.length;
      ch.chapterRecord.firstParagraphId = ch.paragraphs[0]?.id || null;
      ch.chapterRecord.lastParagraphId =
        ch.paragraphs[ch.paragraphs.length - 1]?.id || null;
    }
  }

  return {
    coverRecord,
    illustrations,
    coverWrapperChapterId,
    extractedImageBytesTotal,
    rejectedAssets,
  };
}
