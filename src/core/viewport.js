/**
 * Responsive layout tier & orientation observer.
 *
 * Layout tiers:
 * - phone:   < 768px
 * - tablet:  768px – 1199.98px
 * - desktop: >= 1200px
 */

export function createViewportObserver(events) {
  const mqDesktop = window.matchMedia('(min-width: 1200px)');
  const mqTablet = window.matchMedia('(min-width: 768px) and (max-width: 1199.98px)');
  const mqLandscape = window.matchMedia('(orientation: landscape)');
  const mqCompactHeight = window.matchMedia('(max-height: 500px)');
  const mqReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function readState() {
    let tier = 'phone';
    if (mqDesktop.matches) {
      tier = 'desktop';
    } else if (mqTablet.matches) {
      tier = 'tablet';
    }

    return Object.freeze({
      tier,
      orientation: mqLandscape.matches ? 'landscape' : 'portrait',
      isCompactHeight: mqCompactHeight.matches,
      prefersReducedMotion: mqReducedMotion.matches,
      width: window.innerWidth,
      height: window.innerHeight,
    });
  }

  let current = readState();

  function applyDocumentAttributes(state) {
    const root = document.documentElement;
    root.dataset.viewportTier = state.tier;
    root.dataset.orientation = state.orientation;
    root.dataset.compactHeight = String(state.isCompactHeight);
  }

  function handleChange() {
    const next = readState();
    const changed =
      next.tier !== current.tier ||
      next.orientation !== current.orientation ||
      next.isCompactHeight !== current.isCompactHeight ||
      next.prefersReducedMotion !== current.prefersReducedMotion ||
      next.width !== current.width ||
      next.height !== current.height;

    current = next;
    applyDocumentAttributes(current);
    if (changed) {
      events.emit('viewport:change', current);
    }
  }

  applyDocumentAttributes(current);

  const queries = [mqDesktop, mqTablet, mqLandscape, mqCompactHeight, mqReducedMotion];
  for (const mq of queries) {
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handleChange);
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(handleChange);
    }
  }

  window.addEventListener('resize', handleChange, { passive: true });
  window.addEventListener('orientationchange', handleChange, { passive: true });

  return Object.freeze({
    getState: () => current,
  });
}
