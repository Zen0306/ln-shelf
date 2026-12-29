/**
 * Strictly opt-in, non-blocking GitHub Releases update checker for LN Shelf.
 *
 * Offline-First Guarantee:
 * - Never executes automatically on boot or during normal reading/library usage.
 * - Only runs when explicitly triggered by the user in `#/settings`.
 * - Short-circuits cleanly with zero `fetch()` calls when offline.
 * - Validates every returned release/APK URL strictly against the official
 *   `https://github.com/Zen0306/ln-shelf/` prefix before exposing it to the UI.
 */

export const APP_VERSION = '1.0.1';
export const REPO_OWNER = 'Zen0306';
export const REPO_NAME = 'ln-shelf';
export const RELEASES_API_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
export const ALLOWED_RELEASE_URL_PREFIX = `https://github.com/${REPO_OWNER}/${REPO_NAME}/`;

const DEFAULT_TIMEOUT_MS = 8000;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Parse a `vX.Y.Z` or `X.Y.Z` version string into numeric components.
 *
 * @param {string} raw
 * @returns {[number, number, number] | null}
 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = SEMVER_RE.exec(trimmed);
  if (!m) return null;
  return [
    Number.parseInt(m[1], 10),
    Number.parseInt(m[2], 10),
    Number.parseInt(m[3], 10),
  ];
}

/**
 * Compare two semver strings.
 * Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal, or `null` if invalid.
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

/**
 * Verify that an external release or APK download URL strictly belongs to the
 * official repository on `https://github.com/Zen0306/ln-shelf/`.
 *
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isSafeReleaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith(ALLOWED_RELEASE_URL_PREFIX)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.pathname.startsWith(`/${REPO_OWNER}/${REPO_NAME}/`)
    );
  } catch {
    return false;
  }
}

/**
 * Manually check GitHub Releases for a newer LN Shelf version.
 *
 * @param {{
 *   currentVersion?: string,
 *   online?: boolean,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   endpoint?: string,
 * }} [options]
 * @returns {Promise<{
 *   status: 'offline' | 'up-to-date' | 'update-available' | 'no-releases' | 'error',
 *   currentVersion: string,
 *   latestVersion: string | null,
 *   releaseUrl: string | null,
 *   apkUrl: string | null,
 *   message: string,
 * }>}
 */
export async function checkForAppUpdate({
  currentVersion = APP_VERSION,
  online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  endpoint = RELEASES_API_URL,
} = {}) {
  if (!online) {
    return Object.freeze({
      status: 'offline',
      currentVersion,
      latestVersion: null,
      releaseUrl: null,
      apkUrl: null,
      message: 'Offline — connect to the internet to check for newer releases.',
    });
  }

  if (typeof fetchImpl !== 'function') {
    return Object.freeze({
      status: 'error',
      currentVersion,
      latestVersion: null,
      releaseUrl: null,
      apkUrl: null,
      message: 'Update check is unavailable in this browser environment.',
    });
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timerId = null;
  if (controller && timeoutMs > 0) {
    timerId = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }, timeoutMs);
  }

  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });

    if (response.status === 404) {
      return Object.freeze({
        status: 'no-releases',
        currentVersion,
        latestVersion: null,
        releaseUrl: null,
        apkUrl: null,
        message: `You are running v${currentVersion}. No published GitHub releases were found yet.`,
      });
    }

    if (response.status === 403) {
      return Object.freeze({
        status: 'error',
        currentVersion,
        latestVersion: null,
        releaseUrl: null,
        apkUrl: null,
        message: 'GitHub API rate limit reached. Try checking again later.',
      });
    }

    if (!response.ok) {
      return Object.freeze({
        status: 'error',
        currentVersion,
        latestVersion: null,
        releaseUrl: null,
        apkUrl: null,
        message: `Could not check for updates (HTTP ${response.status}).`,
      });
    }

    const data = await response.json();
    const rawTag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    const parsedLatest = parseSemver(rawTag);
    if (!parsedLatest) {
      return Object.freeze({
        status: 'error',
        currentVersion,
        latestVersion: null,
        releaseUrl: null,
        apkUrl: null,
        message: 'Latest release metadata did not include a valid version tag.',
      });
    }

    const latestVersion = parsedLatest.join('.');
    const releaseUrl = isSafeReleaseUrl(data?.html_url) ? data.html_url.trim() : null;

    let apkUrl = null;
    if (Array.isArray(data?.assets)) {
      const apkAsset = data.assets.find(
        (asset) =>
          typeof asset?.name === 'string' &&
          asset.name.toLowerCase().endsWith('.apk') &&
          isSafeReleaseUrl(asset?.browser_download_url)
      );
      if (apkAsset) {
        apkUrl = apkAsset.browser_download_url.trim();
      }
    }

    const cmp = compareSemver(latestVersion, currentVersion);
    if (cmp === 1) {
      return Object.freeze({
        status: 'update-available',
        currentVersion,
        latestVersion,
        releaseUrl,
        apkUrl,
        message: `Update available: v${latestVersion} (installed: v${currentVersion}).`,
      });
    }

    return Object.freeze({
      status: 'up-to-date',
      currentVersion,
      latestVersion,
      releaseUrl,
      apkUrl,
      message: `Up to date (v${currentVersion}).`,
    });
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return Object.freeze({
      status: 'error',
      currentVersion,
      latestVersion: null,
      releaseUrl: null,
      apkUrl: null,
      message: isAbort
        ? 'Update check timed out. Offline reading remains unaffected.'
        : 'Unable to reach GitHub right now. Offline reading remains unaffected.',
    });
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}
