/**
 * Hash-based client-side SPA router with browser history support.
 *
 * Uses `#/<route>` URLs so navigation works reliably at root (`/`) and under
 * repository subpaths (e.g. `/ln-shelf/`) as well as offline via Service Worker.
 */

export const ROUTES = Object.freeze([
  Object.freeze({
    id: 'library',
    label: 'Library',
    title: 'Library',
    shortcutKey: '1',
    shortcutLabel: 'Alt+1',
    description: 'Browse, import, and organize your offline EPUB shelf.',
  }),
  Object.freeze({
    id: 'reader',
    label: 'Reader',
    title: 'Reader',
    shortcutKey: '2',
    shortcutLabel: 'Alt+2',
    description: 'Read in Continuous Scroll, VN Box, or Listen mode from one shared state.',
  }),
  Object.freeze({
    id: 'bookmarks',
    label: 'Bookmarks',
    title: 'Bookmarks',
    shortcutKey: '3',
    shortcutLabel: 'Alt+3',
    description: 'Review reading bookmarks and notes anchored to exact paragraphs.',
  }),
  Object.freeze({
    id: 'gallery',
    label: 'Gallery',
    title: 'Gallery',
    shortcutKey: '4',
    shortcutLabel: 'Alt+4',
    description: 'Explore illustrations progressively unlocked as you read.',
  }),
  Object.freeze({
    id: 'settings',
    label: 'Settings',
    title: 'Settings',
    shortcutKey: '5',
    shortcutLabel: 'Alt+5',
    description: 'Configure themes, reading preferences, storage, and offline diagnostics.',
  }),
]);

export const DEFAULT_ROUTE_ID = 'library';

const ROUTE_MAP = new Map(ROUTES.map((route) => [route.id, route]));

/**
 * Parse a location hash into `{ routeId, param }`.
 * Returns `null` when the hash is an in-page focus anchor (e.g. `#main-content`).
 * Wraps `decodeURIComponent` safely so malformed percent-encoded hashes never throw.
 *
 * @param {string} hashValue
 * @returns {{ routeId: string, param: string | null } | null}
 */
export function parseHash(hashValue) {
  const raw = String(hashValue || '').trim();
  if (!raw || raw === '#' || raw === '#/') {
    return { routeId: DEFAULT_ROUTE_ID, param: null };
  }
  if (!raw.startsWith('#/')) {
    return null;
  }

  const withoutPrefix = raw.slice(2).split(/[?#]/)[0];
  const segments = withoutPrefix.split('/');
  const routeSegment = (segments[0] || '').toLowerCase();

  if (!ROUTE_MAP.has(routeSegment)) {
    return { routeId: DEFAULT_ROUTE_ID, param: null };
  }

  const rawParam = segments[1] ? segments[1].trim() : '';
  if (!rawParam) {
    return { routeId: routeSegment, param: null };
  }

  let decodedParam = null;
  try {
    const decoded = decodeURIComponent(rawParam).trim();
    decodedParam = decoded || null;
  } catch {
    // Guardrail #1: malformed percent-encoding degrades safely to null param
    decodedParam = null;
  }

  return { routeId: routeSegment, param: decodedParam };
}

function buildRouteHash(routeId, param = null) {
  const cleanParam =
    typeof param === 'string' && param.trim().length > 0 ? param.trim() : null;
  return cleanParam ? `#/${routeId}/${encodeURIComponent(cleanParam)}` : `#/${routeId}`;
}

export function createRouter(events) {
  const initialParsed = parseHash(window.location.hash) || {
    routeId: DEFAULT_ROUTE_ID,
    param: null,
  };
  let currentRouteId = initialParsed.routeId;
  let currentRouteParam = initialParsed.param;

  function getRoute(routeId = currentRouteId) {
    return ROUTE_MAP.get(routeId) || ROUTE_MAP.get(DEFAULT_ROUTE_ID);
  }

  function applyRoute(nextId, { param = null, emitEvent = true } = {}) {
    const resolved = ROUTE_MAP.has(nextId) ? nextId : DEFAULT_ROUTE_ID;
    const normalizedParam =
      typeof param === 'string' && param.trim().length > 0 ? param.trim() : null;
    const previousId = currentRouteId;
    const previousParam = currentRouteParam;
    currentRouteId = resolved;
    currentRouteParam = normalizedParam;
    const route = getRoute(resolved);
    document.title = `LN Shelf — ${route.title}`;

    if (emitEvent) {
      events.emit('router:change', {
        route,
        previousId,
        param: currentRouteParam,
        previousParam,
      });
    }
    return route;
  }

  function navigate(routeId, { replace = false, param = null } = {}) {
    const targetId = ROUTE_MAP.has(routeId) ? routeId : DEFAULT_ROUTE_ID;
    const normalizedParam =
      typeof param === 'string' && param.trim().length > 0 ? param.trim() : null;
    const targetHash = buildRouteHash(targetId, normalizedParam);

    if (
      targetId === currentRouteId &&
      normalizedParam === currentRouteParam &&
      window.location.hash === targetHash
    ) {
      return getRoute(targetId);
    }

    const stateObj = { routeId: targetId, param: normalizedParam };
    if (replace) {
      window.history.replaceState(stateObj, '', targetHash);
    } else {
      window.history.pushState(stateObj, '', targetHash);
    }

    return applyRoute(targetId, { param: normalizedParam, emitEvent: true });
  }

  function handleLocationChange() {
    const parsed = parseHash(window.location.hash);
    if (!parsed) {
      // Preserve current route for in-page focus anchors such as #main-content
      return;
    }
    if (parsed.routeId !== currentRouteId || parsed.param !== currentRouteParam) {
      applyRoute(parsed.routeId, { param: parsed.param, emitEvent: true });
    }
  }

  function start() {
    const initial = parseHash(window.location.hash) || {
      routeId: DEFAULT_ROUTE_ID,
      param: null,
    };
    const expectedHash = buildRouteHash(initial.routeId, initial.param);
    if (window.location.hash !== expectedHash) {
      window.history.replaceState(
        { routeId: initial.routeId, param: initial.param },
        '',
        expectedHash
      );
    }
    applyRoute(initial.routeId, { param: initial.param, emitEvent: true });

    window.addEventListener('popstate', handleLocationChange);
    window.addEventListener('hashchange', handleLocationChange);
  }

  return Object.freeze({
    routes: ROUTES,
    start,
    navigate,
    getRoute,
    getCurrentRouteId: () => currentRouteId,
    getRouteParam: () => currentRouteParam,
  });
}
