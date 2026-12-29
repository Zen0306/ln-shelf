/**
 * End-to-end secure EPUB import orchestrator for LN Shelf.
 *
 * Cancellation & Transaction Semantics:
 * - Pre-Commit Stages (validating -> hashing -> unpacking -> parsing-metadata ->
 *   extracting-chapters -> extracting-assets -> segmenting-episodes -> checking-quota):
 *   Cooperatively cancellable via `AbortSignal` between every stage, chapter, and asset,
 *   plus a final check immediately before opening the IndexedDB transaction. Canceling
 *   in any pre-commit stage aborts cleanly with `EPUB_IMPORT_CANCELED` and ZERO DB writes.
 * - Atomic Commit Stage (`saving`):
 *   Runs inside ONE strictly synchronous `db.transaction([...], 'readwrite', (ctx) => ...)`
 *   across `books`, `epubFiles`, `covers`, `chapters`, `paragraphs`, `episodes`, and
 *   `illustrations`. Resolves strictly on `tx.oncomplete` and rolls back 100% atomically
 *   on any failure. Once `tx.oncomplete` commits, the import is durable and cannot be
 *   retroactively canceled.
 */

import { STORES, validateStoreRecord } from '../db/schema.js';
import { StorageError, STORAGE_ERROR_CODES } from '../db/errors.js';
import {
  SETTING_KEYS,
  DEFAULT_EPISODE_TARGET_WORDS,
} from '../db/settings-store.js';
import {
  normalizeTargetWords,
  segmentBookIntoEpisodes,
} from '../episodes/segmenter.js';
import { EPISODE_ALGORITHM_VERSION } from '../episodes/episode-store.js';
import {
  EpubImportError,
  EPUB_ERROR_CODES,
  createCancelError,
  normalizeEpubError,
} from './errors.js';
import { hashEpubBuffer } from './hash.js';
import { openEpubArchive } from './zip-reader.js';
import { parseContainerXml, parseOpfDocument } from './opf-parser.js';
import {
  parseEpub3Nav,
  parseEpub2Ncx,
  buildFallbackToc,
  resolveTocTargets,
  buildChapterTitleMapFromToc,
} from './toc-parser.js';
import { createSanitizerTelemetry } from './sanitizer.js';
import {
  extractChapterContent,
  linkBookFootnotesAndReferences,
} from './chapter-extractor.js';
import { extractBookAssets } from './asset-extractor.js';

function yieldToEventLoop() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function checkAborted(signal, stage) {
  if (signal?.aborted) {
    throw createCancelError(stage);
  }
}

/**
 * Create an EPUB importer service wired to IndexedDB, quota manager, settings, and event bus.
 *
 * @param {{
 *   db: ReturnType<import('../db/database.js').createDatabase>,
 *   quota?: ReturnType<import('../db/quota.js').createStorageQuotaManager> | null,
 *   settings?: ReturnType<import('../db/settings-store.js').createSettingsStore> | null,
 *   events?: { emit: (name: string, payload?: any) => void } | null,
 *   JSZip?: any,
 *   archiveLimits?: Partial<import('./zip-reader.js').DEFAULT_ARCHIVE_LIMITS>,
 * }} deps
 */
export function createEpubImporter({
  db,
  quota = null,
  settings = null,
  events = null,
  JSZip,
  archiveLimits,
}) {
  /**
   * Import a File or Blob representing an EPUB volume into IndexedDB.
   *
   * @param {File | Blob} file
   * @param {{
   *   fileName?: string,
   *   signal?: AbortSignal | null,
   *   onProgress?: (progress: { stage: string, percent: number, current?: number, total?: number, message: string }) => void,
   *   targetWords?: number,
   * }} [options]
   */
  async function importFile(
    file,
    { fileName, signal = null, onProgress = null, targetWords } = {}
  ) {
    function report(stage, percent, message, extra = {}) {
      const payload = Object.freeze({
        stage,
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        message,
        ...extra,
      });
      if (typeof onProgress === 'function') {
        try {
          onProgress(payload);
        } catch {
          // Isolate UI progress listener errors
        }
      }
      events?.emit('epub:import-progress', payload);
    }

    try {
      // ------------------------------------------------------------------
      // Stage 1: Validate input & IndexedDB availability
      // ------------------------------------------------------------------
      checkAborted(signal, 'validating');
      report('validating', 4, 'Validating EPUB file…');

      if (!file || typeof file.arrayBuffer !== 'function') {
        throw new EpubImportError(
          EPUB_ERROR_CODES.INVALID_FILE,
          'Expected a File or Blob instance to import.',
          { userMessage: 'Please select a valid .epub file.' }
        );
      }

      if (db.isDegraded()) {
        throw new StorageError(
          STORAGE_ERROR_CODES.UNAVAILABLE,
          'Cannot import EPUB while IndexedDB storage is unavailable.',
          {
            userMessage:
              'Offline storage is unavailable in this browser window, so EPUBs cannot be saved.',
            recoverable: false,
          }
        );
      }

      const resolvedFileName =
        String(fileName || ('name' in file ? file.name : '') || 'book.epub').trim();
      const buffer = await file.arrayBuffer();
      checkAborted(signal, 'validating');

      if (!buffer || buffer.byteLength === 0) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.INVALID_FILE,
          'EPUB file has zero bytes.',
          { userMessage: 'The selected file is empty and cannot be imported.' }
        );
      }

      // Preserve exact unmodified original bytes in an immutable Blob
      const originalBlob = new Blob([buffer], { type: 'application/epub+zip' });

      // ------------------------------------------------------------------
      // Stage 2: SHA-256 content hash & duplicate check
      // ------------------------------------------------------------------
      checkAborted(signal, 'hashing');
      report('hashing', 14, 'Computing SHA-256 content hash…');

      const { sha256, bookId } = await hashEpubBuffer(buffer);
      checkAborted(signal, 'hashing');

      const existingByHash = await db.getAll(STORES.BOOKS, {
        indexName: 'by_contentHash',
        query: sha256,
        limit: 1,
      });
      const existingBook = existingByHash[0] || (await db.get(STORES.BOOKS, bookId));
      if (existingBook) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.DUPLICATE_BOOK,
          `Book "${existingBook.title}" (${existingBook.id}) is already imported.`,
          {
            userMessage: `"${existingBook.title}" is already in your library.`,
            recoverable: true,
            details: { existingBook, sha256, bookId },
          }
        );
      }

      // ------------------------------------------------------------------
      // Stage 3: Unpack & verify ZIP security (ZIP bomb + path traversal + DRM)
      // ------------------------------------------------------------------
      checkAborted(signal, 'unpacking');
      report('unpacking', 24, 'Unpacking and inspecting EPUB archive…');

      const archive = await openEpubArchive(buffer, {
        JSZip,
        limits: archiveLimits,
        signal,
      });
      checkAborted(signal, 'unpacking');

      const encryptionReport = await archive.verifyNotDrmProtected();
      checkAborted(signal, 'unpacking');

      // ------------------------------------------------------------------
      // Stage 4: container.xml, OPF metadata, manifest, spine & TOC
      // ------------------------------------------------------------------
      report('parsing-metadata', 34, 'Parsing OPF metadata and navigation…');

      const containerXml = await archive.readText('META-INF/container.xml', {
        maxBytes: 1024 * 1024,
      });
      if (!containerXml) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.MISSING_CONTAINER,
          'META-INF/container.xml is missing from EPUB archive.',
          { userMessage: 'This archive is missing META-INF/container.xml and is not a valid EPUB.' }
        );
      }

      const opfPath = parseContainerXml(containerXml);
      const opfXml = await archive.readText(opfPath, { maxBytes: 5 * 1024 * 1024 });
      if (!opfXml) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.INVALID_OPF,
          `OPF package file "${opfPath}" not found in archive.`,
          { userMessage: 'This EPUB references a missing OPF package file.' }
        );
      }

      const opf = parseOpfDocument(opfXml, opfPath, resolvedFileName);
      checkAborted(signal, 'parsing-metadata');

      // Parse EPUB 3 Nav first, falling back to EPUB 2 NCX
      let rawToc = [];
      if (opf.navItem) {
        const navText = await archive.readText(opf.navItem.path, { maxBytes: 5 * 1024 * 1024 });
        if (navText) {
          rawToc = parseEpub3Nav(navText, opf.navItem.path);
        }
      }
      if (rawToc.length === 0 && opf.ncxItem) {
        const ncxText = await archive.readText(opf.ncxItem.path, { maxBytes: 5 * 1024 * 1024 });
        if (ncxText) {
          rawToc = parseEpub2Ncx(ncxText, opf.ncxItem.path);
        }
      }

      const tocTitleMap = buildChapterTitleMapFromToc(rawToc);

      // ------------------------------------------------------------------
      // Stage 5: Extract & sanitize chapters + canonical paragraphs
      // ------------------------------------------------------------------
      const telemetry = createSanitizerTelemetry();
      const extractedChapters = [];
      let globalParagraphCursor = 0;
      const totalSpine = opf.spine.length;

      for (let i = 0; i < totalSpine; i += 1) {
        checkAborted(signal, 'extracting-chapters');
        const spineItem = opf.spine[i];
        const chapterPct = 40 + ((i + 1) / Math.max(totalSpine, 1)) * 35;
        report(
          'extracting-chapters',
          chapterPct,
          `Sanitizing chapter ${i + 1} of ${totalSpine}…`,
          { current: i + 1, total: totalSpine }
        );

        // Skip non-HTML spine items safely (rare edge case)
        const isXhtmlLike =
          !spineItem.mediaType ||
          spineItem.mediaType.includes('html') ||
          spineItem.mediaType.includes('xml');
        if (!isXhtmlLike) continue;

        const rawXhtml = await archive.readText(spineItem.path);
        if (rawXhtml === null) {
          continue;
        }

        const extracted = extractChapterContent({
          rawXhtml,
          bookId,
          spineIndex: extractedChapters.length,
          idref: spineItem.idref,
          chapterPath: spineItem.path,
          linear: spineItem.linear,
          fallbackTitle: tocTitleMap.get(spineItem.path.toLowerCase()) || '',
          globalParagraphStart: globalParagraphCursor,
          telemetry,
        });

        // Keep non-empty chapters (including illustration-only frontispieces/plates)
        if (extracted.paragraphs.length > 0) {
          extractedChapters.push(extracted);
          globalParagraphCursor = extracted.nextGlobalParagraphIndex;
        }

        // Yield cooperatively so progress paints and Cancel clicks remain responsive
        await yieldToEventLoop();
      }

      if (extractedChapters.length === 0) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.NO_READABLE_CHAPTERS,
          'No readable text or illustrations could be extracted from EPUB spine chapters.',
          {
            userMessage: 'No readable chapters were found inside this EPUB file.',
          }
        );
      }

      // Resolve cross-chapter and same-chapter footnotes & internal references
      linkBookFootnotesAndReferences(extractedChapters);

      // ------------------------------------------------------------------
      // Stage 6: Extract verified raster cover & story illustrations
      // ------------------------------------------------------------------
      checkAborted(signal, 'extracting-assets');
      report('extracting-assets', 78, 'Extracting cover and illustrations…');

      const {
        coverRecord,
        illustrations,
        extractedImageBytesTotal,
        rejectedAssets,
      } = await extractBookAssets({
        bookId,
        archive,
        opf,
        extractedChapters,
        signal,
      });

      const chapters = extractedChapters.map((c) => c.chapterRecord);
      const paragraphs = extractedChapters.flatMap((c) => c.paragraphs);
      const toc =
        rawToc.length > 0 ? resolveTocTargets(rawToc, chapters) : buildFallbackToc(chapters);

      const totalWords = chapters.reduce((sum, ch) => sum + ch.wordCount, 0);
      const totalChars = chapters.reduce((sum, ch) => sum + ch.charCount, 0);
      const now = Date.now();

      // ------------------------------------------------------------------
      // Stage 6.5: Generate non-destructive virtual episodes pre-commit
      // ------------------------------------------------------------------
      checkAborted(signal, 'segmenting-episodes');
      report('segmenting-episodes', 82, 'Generating virtual episodes…');

      const rawTargetWords =
        targetWords !== undefined && targetWords !== null
          ? targetWords
          : settings?.get?.(SETTING_KEYS.EPISODE_TARGET_WORDS) ?? DEFAULT_EPISODE_TARGET_WORDS;
      const resolvedTargetWords = normalizeTargetWords(rawTargetWords).targetWords;

      const paragraphsByChapter = new Map();
      for (const entry of extractedChapters) {
        paragraphsByChapter.set(entry.chapterRecord.id, entry.paragraphs);
      }

      const episodes = segmentBookIntoEpisodes({
        bookId,
        chapters,
        paragraphsByChapter,
        targetWords: resolvedTargetWords,
        now,
      });
      checkAborted(signal, 'segmenting-episodes');

      const bookRecord = {
        id: bookId,
        contentHash: sha256,
        title: opf.metadata.title,
        sortTitle: opf.metadata.sortTitle,
        author: opf.metadata.author,
        authors: [...opf.metadata.authors],
        series: opf.metadata.series,
        volume: opf.metadata.volume,
        language: opf.metadata.language,
        publisher: opf.metadata.publisher,
        identifier: opf.metadata.identifier,
        description: opf.metadata.description,
        epubVersion: opf.epubVersion,
        toc,
        chapterCount: chapters.length,
        episodeCount: episodes.length,
        episodesGeneratedAt: now,
        episodeSettingsSnapshot: {
          targetWords: resolvedTargetWords,
          algorithmVersion: EPISODE_ALGORITHM_VERSION,
        },
        hasManualEpisodeEdits: false,
        paragraphCount: paragraphs.length,
        illustrationCount: illustrations.length,
        wordCount: totalWords,
        charCount: totalChars,
        byteSize: originalBlob.size,
        hasCover: Boolean(coverRecord),
        coverMimeType: coverRecord?.mimeType || null,
        fileName: resolvedFileName,
        addedAt: now,
        lastOpenedAt: 0,
        updatedAt: now,
      };

      const epubFileRecord = {
        bookId,
        blob: originalBlob,
        fileName: resolvedFileName,
        mimeType: 'application/epub+zip',
        byteSize: originalBlob.size,
        sha256,
        storedAt: now,
      };

      // ------------------------------------------------------------------
      // Stage 7: Pre-flight quota check & schema validation BEFORE transaction
      // ------------------------------------------------------------------
      checkAborted(signal, 'checking-quota');
      report('checking-quota', 86, 'Verifying available offline storage quota…');

      // Estimate total IndexedDB bytes: original EPUB + extracted raster assets + parsed text + virtual episode metadata
      const estimatedRequiredBytes =
        originalBlob.size +
        extractedImageBytesTotal +
        Math.ceil(totalChars * 2.5) +
        episodes.length * 1024 +
        65536;

      if (quota && typeof quota.canStoreBytes === 'function') {
        const budget = await quota.canStoreBytes(estimatedRequiredBytes);
        if (!budget.allowed) {
          throw new StorageError(
            STORAGE_ERROR_CODES.QUOTA_EXCEEDED,
            `Pre-flight quota check rejected import: ${budget.reason}`,
            {
              userMessage: `Not enough browser storage to import "${bookRecord.title}". ${budget.reason}`,
              recoverable: true,
            }
          );
        }
      }

      // Validate all records synchronously BEFORE opening IndexedDB transaction
      validateStoreRecord(STORES.BOOKS, bookRecord);
      validateStoreRecord(STORES.EPUB_FILES, epubFileRecord);
      if (coverRecord) {
        validateStoreRecord(STORES.COVERS, coverRecord);
      }
      for (const ch of chapters) {
        validateStoreRecord(STORES.CHAPTERS, ch);
      }
      for (const p of paragraphs) {
        validateStoreRecord(STORES.PARAGRAPHS, p);
      }
      for (const ep of episodes) {
        validateStoreRecord(STORES.EPISODES, ep);
      }
      for (const ill of illustrations) {
        validateStoreRecord(STORES.ILLUSTRATIONS, ill);
      }

      // Final pre-commit cancellation check right before opening the atomic transaction
      checkAborted(signal, 'saving');
      report('saving', 92, 'Saving volume atomically to IndexedDB…');

      // ------------------------------------------------------------------
      // Stage 8: Single synchronous atomic IndexedDB commit (tx.oncomplete)
      // ------------------------------------------------------------------
      const targetStores = [
        STORES.BOOKS,
        STORES.EPUB_FILES,
        STORES.COVERS,
        STORES.CHAPTERS,
        STORES.PARAGRAPHS,
        STORES.EPISODES,
        STORES.ILLUSTRATIONS,
      ];

      await db.transaction(targetStores, 'readwrite', (ctx) => {
        if (signal?.aborted) {
          ctx.abort(createCancelError('saving'));
          return;
        }

        // Strict add() on books enforces atomic duplicate protection via unique by_contentHash
        ctx.track(ctx.store(STORES.BOOKS).add(bookRecord));
        ctx.track(ctx.store(STORES.EPUB_FILES).put(epubFileRecord));

        if (coverRecord) {
          ctx.track(ctx.store(STORES.COVERS).put(coverRecord));
        }

        const chStore = ctx.store(STORES.CHAPTERS);
        for (const ch of chapters) {
          ctx.track(chStore.put(ch));
        }

        const pStore = ctx.store(STORES.PARAGRAPHS);
        for (const p of paragraphs) {
          ctx.track(pStore.put(p));
        }

        const epStore = ctx.store(STORES.EPISODES);
        for (const ep of episodes) {
          ctx.track(epStore.put(ep));
        }

        const illStore = ctx.store(STORES.ILLUSTRATIONS);
        for (const ill of illustrations) {
          ctx.track(illStore.put(ill));
        }

        if (signal?.aborted) {
          ctx.abort(createCancelError('saving'));
          return;
        }

        ctx.setResult(bookRecord.id);
      });

      // Refresh quota diagnostics asynchronously after durable commit
      await quota?.refresh();

      const summary = Object.freeze({
        book: bookRecord,
        chapterCount: chapters.length,
        episodeCount: episodes.length,
        paragraphCount: paragraphs.length,
        illustrationCount: illustrations.length,
        hasCover: Boolean(coverRecord),
        telemetry: Object.freeze({ ...telemetry }),
        encryption: Object.freeze(encryptionReport),
        rejectedAssets: Object.freeze(rejectedAssets),
        warnings: Object.freeze([...opf.warnings]),
      });

      report('complete', 100, `Imported "${bookRecord.title}".`);
      events?.emit('epub:imported', summary);
      return summary;
    } catch (error) {
      const normalized = normalizeEpubError(error, 'EPUB import failed');
      // Map race-condition ConstraintError on books to clean duplicate error
      if (
        normalized instanceof StorageError &&
        normalized.code === STORAGE_ERROR_CODES.CONSTRAINT_VIOLATION
      ) {
        const dup = new EpubImportError(
          EPUB_ERROR_CODES.DUPLICATE_BOOK,
          'This EPUB is already present in IndexedDB.',
          {
            userMessage: 'This EPUB is already in your library.',
            recoverable: true,
            cause: normalized,
          }
        );
        events?.emit('epub:import-error', { error: dup });
        throw dup;
      }

      events?.emit('epub:import-error', { error: normalized });
      throw normalized;
    }
  }

  return Object.freeze({
    importFile,
  });
}
