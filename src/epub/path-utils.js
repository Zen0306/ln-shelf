/**
 * Archive-safe POSIX path resolution, URL safety classification, and sort-title
 * normalization for EPUB archives.
 */

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DANGEROUS_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * Check whether a URL string uses an external or dangerous scheme
 * (http:, https:, //, javascript:, vbscript:, data:, blob:, file:, mailto:, etc.).
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isExternalOrDangerousUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  // Strip control characters/whitespace when checking obfuscated schemes like "java\tscript:"
  const collapsed = trimmed.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (collapsed.startsWith('//')) return true;
  if (SCHEME_RE.test(collapsed)) return true;
  return false;
}

/**
 * Safely decode percent-encoded archive paths without throwing on malformed % sequences.
 * @param {string} raw
 * @returns {string}
 */
export function safeDecodeUriComponent(raw) {
  const input = String(raw || '');
  try {
    return decodeURIComponent(input);
  } catch {
    // Decode only valid %XX sequences
    return input.replace(/%[0-9a-fA-F]{2}/g, (match) => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match;
      }
    });
  }
}

/**
 * Split a relative href into `{ path, fragment }` while dropping query strings.
 * @param {string} rawHref
 * @returns {{ path: string, fragment: string | null }}
 */
export function splitHrefAndFragment(rawHref) {
  const trimmed = String(rawHref || '').trim();
  const hashIndex = trimmed.indexOf('#');
  const beforeHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const rawFragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : null;
  const queryIndex = beforeHash.indexOf('?');
  const pathPart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  const fragment =
    rawFragment !== null && rawFragment.length > 0
      ? safeDecodeUriComponent(rawFragment)
      : null;

  return { path: pathPart, fragment };
}

/**
 * Normalize an archive-internal path (no leading slash, no `..` traversal above root).
 * Returns `null` if the path attempts directory traversal or contains NUL/control bytes.
 *
 * @param {string} rawPath
 * @returns {string | null}
 */
export function normalizeArchivePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const decoded = safeDecodeUriComponent(rawPath.trim());
  if (!decoded || DANGEROUS_CONTROL_RE.test(decoded)) return null;

  const unified = decoded.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified)) {
    return null;
  }

  const segments = unified.split('/');
  const resolved = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (resolved.length === 0) {
        return null; // Attempted escape above archive root
      }
      resolved.pop();
    } else {
      resolved.push(segment);
    }
  }

  return resolved.length > 0 ? resolved.join('/') : null;
}

/**
 * Return the POSIX parent directory of an archive file path (e.g. `OEBPS/Text/ch1.xhtml` -> `OEBPS/Text`).
 * @param {string} archiveFilePath
 * @returns {string}
 */
export function getArchiveDir(archiveFilePath) {
  const normalized = normalizeArchivePath(archiveFilePath);
  if (!normalized) return '';
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(0, lastSlash) : '';
}

/**
 * Resolve a relative href found inside `baseFilePath` to a normalized archive path.
 * Rejects external URLs, dangerous schemes, and directory traversal outside archive root.
 *
 * @param {string} baseFilePath Archive path of the referring document (e.g. `OEBPS/Text/ch1.xhtml`)
 * @param {string} relativeHref Relative reference (e.g. `../Images/plate%201.png#fig1`)
 * @returns {{ path: string, fragment: string | null } | null}
 */
export function resolveEpubPath(baseFilePath, relativeHref) {
  const trimmed = String(relativeHref || '').trim();
  if (!trimmed) return null;
  if (isExternalOrDangerousUrl(trimmed)) return null;

  const { path: rawTarget, fragment } = splitHrefAndFragment(trimmed);

  // Fragment-only link (e.g. `#fn-1`) stays in the current document
  if (!rawTarget) {
    const baseNormalized = normalizeArchivePath(baseFilePath);
    return baseNormalized ? { path: baseNormalized, fragment } : null;
  }

  const decodedTarget = safeDecodeUriComponent(rawTarget).replace(/\\/g, '/');
  if (DANGEROUS_CONTROL_RE.test(decodedTarget)) return null;

  // Reject absolute filesystem paths or Windows drive letters; allow single leading `/`
  // ONLY if explicitly treated as archive-root-relative? No: reject leading `/` to stay strict.
  if (decodedTarget.startsWith('/') || /^[a-zA-Z]:/.test(decodedTarget)) {
    return null;
  }

  const baseDir = baseFilePath ? getArchiveDir(baseFilePath) : '';
  const combined = baseDir ? `${baseDir}/${decodedTarget}` : decodedTarget;
  const resolved = normalizeArchivePath(combined);
  if (!resolved) return null;

  return { path: resolved, fragment };
}

/**
 * Build a deterministic lowercase sort key for light-novel titles.
 * @param {string} title
 * @returns {string}
 */
export function normalizeSortTitle(title) {
  const cleaned = String(title || '').trim().replace(/\s+/g, ' ');
  return cleaned.replace(/^(?:the|a|an)\s+/i, '').toLowerCase();
}
