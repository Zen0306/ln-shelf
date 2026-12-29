/**
 * Safe local JSZip archive reader with multi-layered ZIP bomb protection,
 * path-traversal rejection, and DRM vs font-obfuscation detection.
 */

import { EpubImportError, EPUB_ERROR_CODES, createCancelError, normalizeEpubError } from './errors.js';
import { normalizeArchivePath } from './path-utils.js';

export const DEFAULT_ARCHIVE_LIMITS = Object.freeze({
  maxFileSizeBytes: 250 * 1024 * 1024,          // 250 MB max compressed EPUB archive
  maxEntries: 5000,                              // Max ZIP entries
  maxSingleTextEntryBytes: 15 * 1024 * 1024,    // 15 MB max per XHTML/XML file
  maxSingleImageEntryBytes: 25 * 1024 * 1024,   // 25 MB max per image entry
  maxTotalExtractedBytes: 300 * 1024 * 1024,    // 300 MB absolute cumulative extracted ceiling
  minRatioCheckBytes: 1024 * 1024,              // Enforce ratio guard on entries >= 1 MB uncompressed
  maxExpansionRatio: 100,                        // Reject entries inflating > 100:1 (>= 1 MB)
  minCumulativeAllowanceBytes: 32 * 1024 * 1024,// Always allow at least 32 MB total for small text-heavy EPUBs
  maxCumulativeExpansionFactor: 25,              // Total extracted <= max(32 MB, 25x archive size)
});

const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#rc',
]);

const FONT_EXT_RE = /\.(?:ttf|otf|woff|woff2|eot)$/i;

/**
 * Validate ZIP local file header magic bytes (`PK\x03\x04`).
 * @param {Uint8Array} bytes
 */
export function hasZipMagicBytes(bytes) {
  return (
    bytes instanceof Uint8Array &&
    bytes.byteLength >= 22 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/**
 * Inspect `META-INF/encryption.xml` markup to distinguish real content DRM from
 * benign IDPF/Adobe font obfuscation.
 *
 * @param {string} encryptionXmlText
 * @returns {{ hasDrm: boolean, encryptedTargets: string[], obfuscatedFonts: string[] }}
 */
export function inspectEncryptionXml(encryptionXmlText) {
  const encryptedTargets = [];
  const obfuscatedFonts = [];

  if (!encryptionXmlText || !encryptionXmlText.trim()) {
    return { hasDrm: false, encryptedTargets, obfuscatedFonts };
  }

  // Parse using DOMParser when available (browser), or safe tag extraction fallback (Node unit tests)
  if (typeof globalThis.DOMParser === 'function') {
    const doc = new globalThis.DOMParser().parseFromString(encryptionXmlText, 'application/xml');
    const parseError = doc.getElementsByTagName('parsererror')[0];
    if (!parseError) {
      const blocks = Array.from(doc.getElementsByTagNameNS('*', 'EncryptedData'));
      for (const block of blocks) {
        const methodEl = block.getElementsByTagNameNS('*', 'EncryptionMethod')[0];
        const cipherRefEl = block.getElementsByTagNameNS('*', 'CipherReference')[0];
        const algorithm = (methodEl?.getAttribute('Algorithm') || '').trim().toLowerCase();
        const uri = (cipherRefEl?.getAttribute('URI') || '').trim();
        if (!uri && !algorithm) continue;

        if (FONT_OBFUSCATION_ALGORITHMS.has(algorithm) && FONT_EXT_RE.test(uri)) {
          obfuscatedFonts.push(uri);
        } else {
          encryptedTargets.push(uri || '(unspecified encrypted entry)');
        }
      }
      return {
        hasDrm: encryptedTargets.length > 0,
        encryptedTargets,
        obfuscatedFonts,
      };
    }
  }

  // Fallback XML block scanner for Node environments without DOMParser
  const blockRe = /<(?:\w+:)?EncryptedData\b[^>]*>([\s\S]*?)<\/(?:\w+:)?EncryptedData>/gi;
  let match;
  while ((match = blockRe.exec(encryptionXmlText))) {
    const body = match[1];
    const algMatch = /<(?:\w+:)?EncryptionMethod\b[^>]*Algorithm=["']([^"']+)["']/i.exec(body);
    const uriMatch = /<(?:\w+:)?CipherReference\b[^>]*URI=["']([^"']+)["']/i.exec(body);
    const algorithm = (algMatch?.[1] || '').trim().toLowerCase();
    const uri = (uriMatch?.[1] || '').trim();
    if (!uri && !algorithm) continue;
    if (FONT_OBFUSCATION_ALGORITHMS.has(algorithm) && FONT_EXT_RE.test(uri)) {
      obfuscatedFonts.push(uri);
    } else {
      encryptedTargets.push(uri || '(unspecified encrypted entry)');
    }
  }

  return {
    hasDrm: encryptedTargets.length > 0,
    encryptedTargets,
    obfuscatedFonts,
  };
}

function getEntryHeaderSizes(zipEntry) {
  const data = zipEntry?._data;
  const uncompressedSize =
    typeof data?.uncompressedSize === 'number' && Number.isFinite(data.uncompressedSize) && data.uncompressedSize >= 0
      ? data.uncompressedSize
      : null;
  const compressedSize =
    typeof data?.compressedSize === 'number' && Number.isFinite(data.compressedSize) && data.compressedSize >= 0
      ? data.compressedSize
      : null;
  return { uncompressedSize, compressedSize };
}

function checkExpansionRatio(entryName, uncompressedSize, compressedSize, limits) {
  if (
    uncompressedSize !== null &&
    uncompressedSize >= limits.minRatioCheckBytes &&
    compressedSize !== null
  ) {
    const ratio = uncompressedSize / Math.max(compressedSize, 1);
    if (ratio > limits.maxExpansionRatio) {
      throw new EpubImportError(
        EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
        `Archive entry "${entryName}" exceeds safe compression ratio (${Math.round(ratio)}:1 > ${limits.maxExpansionRatio}:1).`,
        {
          userMessage:
            'This archive was rejected because it appears to be a compressed ZIP bomb or corrupted file.',
          recoverable: true,
          details: { entryName, uncompressedSize, compressedSize, ratio },
        }
      );
    }
  }
}

/**
 * Stream-inflate a JSZip entry with hard byte-cap enforcement during decompression
 * so even spoofed ZIP headers cannot exhaust memory.
 *
 * @param {any} zipEntry
 * @param {number} entryByteCap
 * @param {number} remainingTotalCap
 * @param {AbortSignal | null} signal
 * @returns {Promise<Uint8Array>}
 */
function inflateEntryWithCap(zipEntry, entryByteCap, remainingTotalCap, signal) {
  const effectiveCap = Math.min(entryByteCap, remainingTotalCap);

  if (typeof zipEntry.internalStream !== 'function') {
    return zipEntry.async('uint8array').then((bytes) => {
      if (bytes.byteLength > effectiveCap) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
          `Archive entry "${zipEntry.name}" exceeded safe byte limit (${bytes.byteLength} > ${effectiveCap}).`,
          {
            userMessage: 'An entry inside this EPUB exceeds safe size limits.',
            recoverable: true,
          }
        );
      }
      return bytes;
    });
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const stream = zipEntry.internalStream('uint8array');

    function fail(err) {
      if (settled) return;
      settled = true;
      try {
        stream.pause();
      } catch {
        // Ignore pause error
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      reject(err);
    }

    const onAbort = () => fail(createCancelError('unpacking'));
    if (signal) {
      if (signal.aborted) {
        fail(createCancelError('unpacking'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    stream
      .on('data', (chunk) => {
        if (settled) return;
        total += chunk.byteLength;
        if (total > effectiveCap) {
          fail(
            new EpubImportError(
              EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
              `Entry "${zipEntry.name}" inflated past safe limit (${total} > ${effectiveCap} bytes).`,
              {
                userMessage:
                  'This EPUB was rejected because an archive entry exceeds safe decompression limits.',
                recoverable: true,
                details: { entryName: zipEntry.name, inflatedBytes: total, cap: effectiveCap },
              }
            )
          );
          return;
        }
        chunks.push(chunk);
      })
      .on('error', (err) => fail(normalizeEpubError(err, `Failed to inflate "${zipEntry.name}"`)))
      .on('end', () => {
        if (settled) return;
        settled = true;
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolve(merged);
      })
      .resume();
  });
}

/**
 * Open and validate an EPUB ZIP archive using locally bundled JSZip.
 *
 * @param {ArrayBuffer | Uint8Array} buffer
 * @param {{
 *   JSZip?: any,
 *   limits?: Partial<typeof DEFAULT_ARCHIVE_LIMITS>,
 *   signal?: AbortSignal | null,
 * }} [options]
 */
export async function openEpubArchive(buffer, options = {}) {
  const limits = Object.freeze({ ...DEFAULT_ARCHIVE_LIMITS, ...(options.limits || {}) });
  const signal = options.signal || null;

  if (signal?.aborted) {
    throw createCancelError('validating');
  }

  const bytes =
    buffer instanceof Uint8Array
      ? buffer
      : buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer)
        : null;

  if (!bytes || bytes.byteLength === 0) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.INVALID_FILE,
      'EPUB file is empty.',
      { userMessage: 'The selected file is empty and cannot be imported.' }
    );
  }

  if (bytes.byteLength > limits.maxFileSizeBytes) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
      `EPUB archive (${bytes.byteLength} bytes) exceeds maximum allowed size (${limits.maxFileSizeBytes} bytes).`,
      {
        userMessage: 'This EPUB file exceeds the maximum supported archive size.',
      }
    );
  }

  if (!hasZipMagicBytes(bytes)) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.INVALID_FILE,
      'File does not start with valid ZIP magic bytes (PK\\x03\\x04).',
      { userMessage: 'This file is not a valid EPUB archive.' }
    );
  }

  const JSZipCtor = options.JSZip || globalThis.JSZip;
  if (!JSZipCtor || typeof JSZipCtor.loadAsync !== 'function') {
    throw new EpubImportError(
      EPUB_ERROR_CODES.JSZIP_UNAVAILABLE,
      'Local JSZip library is not loaded.',
      {
        userMessage: 'EPUB archive support failed to initialize. Reload LN Shelf and try again.',
        recoverable: false,
      }
    );
  }

  let zip;
  try {
    zip = await JSZipCtor.loadAsync(bytes, { createFolders: false });
  } catch (error) {
    throw normalizeEpubError(error, 'Failed to read EPUB ZIP archive');
  }

  if (signal?.aborted) {
    throw createCancelError('unpacking');
  }

  const rawNames = Object.keys(zip.files);
  if (rawNames.length === 0) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.CORRUPT_ARCHIVE,
      'EPUB ZIP archive contains zero entries.',
      { userMessage: 'This EPUB archive is empty or corrupted.' }
    );
  }
  if (rawNames.length > limits.maxEntries) {
    throw new EpubImportError(
      EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
      `Archive contains ${rawNames.length} entries, exceeding cap of ${limits.maxEntries}.`,
      {
        userMessage:
          'This archive contains too many entries and was rejected for safety.',
      }
    );
  }

  /** @type {Map<string, any>} */
  const exactMap = new Map();
  /** @type {Map<string, any>} */
  const lowerMap = new Map();

  const maxAllowedTotalBytes = Math.min(
    limits.maxTotalExtractedBytes,
    Math.max(
      limits.minCumulativeAllowanceBytes,
      bytes.byteLength * limits.maxCumulativeExpansionFactor
    )
  );

  let declaredTotalUncompressed = 0;

  for (const rawName of rawNames) {
    const entry = zip.files[rawName];
    if (entry.dir) continue;

    // Inspect raw untrusted header name (`unsafeOriginalName` preserved by JSZip 3.10+)
    // in addition to `rawName` so path-traversal archives are explicitly rejected.
    const originalHeaderName =
      typeof entry.unsafeOriginalName === 'string' && entry.unsafeOriginalName.length > 0
        ? entry.unsafeOriginalName
        : rawName;

    const normalizedOriginal = normalizeArchivePath(originalHeaderName);
    const normalized = normalizeArchivePath(rawName);
    if (!normalizedOriginal || !normalized) {
      throw new EpubImportError(
        EPUB_ERROR_CODES.PATH_TRAVERSAL,
        `Rejected unsafe archive entry path: "${originalHeaderName}".`,
        {
          userMessage: 'This EPUB contains unsafe file paths and was rejected for security.',
        }
      );
    }

    // Pre-screen declared ZIP header sizes against ratio & total budget
    const { uncompressedSize, compressedSize } = getEntryHeaderSizes(entry);
    checkExpansionRatio(normalized, uncompressedSize, compressedSize, limits);

    const maxEntryCap = Math.max(limits.maxSingleTextEntryBytes, limits.maxSingleImageEntryBytes);
    if (uncompressedSize !== null && uncompressedSize > maxEntryCap) {
      throw new EpubImportError(
        EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
        `Declared entry "${normalized}" size (${uncompressedSize}) exceeds limit (${maxEntryCap}).`,
        {
          userMessage: 'An entry in this EPUB exceeds safe size limits.',
        }
      );
    }

    if (uncompressedSize !== null) {
      declaredTotalUncompressed += uncompressedSize;
      if (declaredTotalUncompressed > maxAllowedTotalBytes) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
          `Archive declared uncompressed total (${declaredTotalUncompressed} bytes) exceeds safe budget (${maxAllowedTotalBytes} bytes).`,
          {
            userMessage:
              'This archive expands past safe memory limits and was rejected as a possible ZIP bomb.',
          }
        );
      }
    }

    exactMap.set(normalized, entry);
    const lower = normalized.toLowerCase();
    if (!lowerMap.has(lower)) {
      lowerMap.set(lower, entry);
    }
  }

  let totalExtractedBytes = 0;
  const textDecoder = new TextDecoder('utf-8', { fatal: false });

  function findEntry(archivePath) {
    const normalized = normalizeArchivePath(archivePath);
    if (!normalized) return null;
    return exactMap.get(normalized) || lowerMap.get(normalized.toLowerCase()) || null;
  }

  function has(archivePath) {
    return Boolean(findEntry(archivePath));
  }

  async function readBytes(archivePath, { maxBytes = limits.maxSingleImageEntryBytes } = {}) {
    if (signal?.aborted) {
      throw createCancelError('unpacking');
    }
    const entry = findEntry(archivePath);
    if (!entry) return null;

    const remainingBudget = maxAllowedTotalBytes - totalExtractedBytes;
    if (remainingBudget <= 0) {
      throw new EpubImportError(
        EPUB_ERROR_CODES.ARCHIVE_LIMIT_EXCEEDED,
        'Cumulative archive extraction budget exhausted.',
        {
          userMessage: 'This archive expanded past safe memory limits and was rejected.',
        }
      );
    }

    const { uncompressedSize, compressedSize } = getEntryHeaderSizes(entry);
    checkExpansionRatio(entry.name, uncompressedSize, compressedSize, limits);

    const inflated = await inflateEntryWithCap(entry, maxBytes, remainingBudget, signal);
    checkExpansionRatio(entry.name, inflated.byteLength, compressedSize, limits);

    totalExtractedBytes += inflated.byteLength;
    return inflated;
  }

  async function readText(archivePath, { maxBytes = limits.maxSingleTextEntryBytes } = {}) {
    const inflated = await readBytes(archivePath, { maxBytes });
    if (!inflated) return null;
    return textDecoder.decode(inflated);
  }

  async function verifyNotDrmProtected() {
    if (has('META-INF/rights.xml')) {
      throw new EpubImportError(
        EPUB_ERROR_CODES.DRM_PROTECTED,
        'Archive contains META-INF/rights.xml indicating DRM protection.',
        {
          userMessage: 'DRM-protected EPUB files cannot be imported.',
        }
      );
    }
    if (has('META-INF/encryption.xml')) {
      const xml = await readText('META-INF/encryption.xml', { maxBytes: 1024 * 1024 });
      const inspection = inspectEncryptionXml(xml || '');
      if (inspection.hasDrm) {
        throw new EpubImportError(
          EPUB_ERROR_CODES.DRM_PROTECTED,
          `Archive encrypts readable content: ${inspection.encryptedTargets.join(', ')}`,
          {
            userMessage:
              'This EPUB is DRM-encrypted and cannot be read. Only DRM-free EPUB files are supported.',
            details: inspection,
          }
        );
      }
      return inspection;
    }
    return { hasDrm: false, encryptedTargets: [], obfuscatedFonts: [] };
  }

  return Object.freeze({
    archiveByteSize: bytes.byteLength,
    entryCount: exactMap.size,
    listPaths: () => Array.from(exactMap.keys()),
    has,
    readBytes,
    readText,
    verifyNotDrmProtected,
    getTotalExtractedBytes: () => totalExtractedBytes,
    maxAllowedTotalBytes,
  });
}
