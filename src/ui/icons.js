/**
 * Lightweight local inline SVG icon factory (zero external icon libraries).
 * Uses createElementNS directly so no HTML string parsing is required.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** @type {Record<string, Array<[string, Record<string, string>]>>} */
const ICON_PATHS = Object.freeze({
  brand: [
    ['path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H12v17H6.5A2.5 2.5 0 0 0 4 22V5.5Z' }],
    ['path', { d: 'M20 5.5A2.5 2.5 0 0 0 17.5 3H12v17h5.5a2.5 2.5 0 0 1 2.5 2V5.5Z' }],
    ['path', { d: 'M15 3v6.5l1.75-1.2L18.5 9.5V3' }],
  ],
  library: [
    ['path', { d: 'M4 19.5V5a2 2 0 0 1 2-2h3.5a2 2 0 0 1 2 2v14.5' }],
    ['path', { d: 'M11.5 19.5V6a2 2 0 0 1 2-2H17a2 2 0 0 1 2 2v13.5' }],
    ['path', { d: 'M3 19.5h18' }],
    ['path', { d: 'M6.5 7h2' }],
    ['path', { d: 'M14 8h2' }],
  ],
  reader: [
    ['path', { d: 'M2 5.5A2.5 2.5 0 0 1 4.5 3H10a2 2 0 0 1 2 2v15a1.5 1.5 0 0 0-1.5-1.5H4.5A2.5 2.5 0 0 0 2 21V5.5Z' }],
    ['path', { d: 'M22 5.5A2.5 2.5 0 0 0 19.5 3H14a2 2 0 0 0-2 2v15a1.5 1.5 0 0 1 1.5-1.5h6A2.5 2.5 0 0 1 22 21V5.5Z' }],
  ],
  bookmarks: [
    ['path', { d: 'M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18l-6-4-6 4V4Z' }],
  ],
  gallery: [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['circle', { cx: '8.5', cy: '9.5', r: '1.5' }],
    ['path', { d: 'm21 16-5-5-4.5 4.5L9 13l-6 6' }],
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    [
      'path',
      {
        d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
      },
    ],
  ],
  theme: [
    ['circle', { cx: '12', cy: '12', r: '8.5' }],
    ['path', { d: 'M12 3.5v17a8.5 8.5 0 0 0 0-17Z', fill: 'currentColor', stroke: 'none' }],
  ],
  panelLeftClose: [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['path', { d: 'M9 4v16' }],
    ['path', { d: 'm15 9-3 3 3 3' }],
  ],
  panelLeftOpen: [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['path', { d: 'M9 4v16' }],
    ['path', { d: 'm13 9 3 3-3 3' }],
  ],
  panelRight: [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['path', { d: 'M15 4v16' }],
  ],
  close: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ],
  offline: [
    ['path', { d: 'M2 2 22 22' }],
    ['path', { d: 'M8.5 16.5a5 5 0 0 1 7 0' }],
    ['path', { d: 'M5 12.859a10 10 0 0 1 5.17-2.69' }],
    ['path', { d: 'M19 12.859a10 10 0 0 0-2.007-1.523' }],
    ['circle', { cx: '12', cy: '20', r: '1', fill: 'currentColor', stroke: 'none' }],
  ],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }],
    ['path', { d: 'M21 3v6h-6' }],
  ],
  bookOutline: [
    ['path', { d: 'M5 4.5A2.5 2.5 0 0 1 7.5 2H19v18H7.5A2.5 2.5 0 0 0 5 22V4.5Z' }],
    ['path', { d: 'M5 18.5A2.5 2.5 0 0 1 7.5 16H19' }],
  ],
  warning: [
    ['path', { d: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z' }],
    ['line', { x1: '12', y1: '9', x2: '12', y2: '13' }],
    ['line', { x1: '12', y1: '17', x2: '12.01', y2: '17' }],
  ],
  database: [
    ['ellipse', { cx: '12', cy: '5', rx: '9', ry: '3' }],
    ['path', { d: 'M3 5v14a9 3 0 0 0 18 0V5' }],
    ['path', { d: 'M3 12a9 3 0 0 0 18 0' }],
  ],
  upload: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '17 8 12 3 7 8' }],
    ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }],
  ],
  trash: [
    ['polyline', { points: '3 6 5 6 21 6' }],
    ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '7.5' }],
    ['line', { x1: '20.5', y1: '20.5', x2: '16.4', y2: '16.4' }],
  ],
  grid: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
  ],
  list: [
    ['line', { x1: '8', y1: '6', x2: '21', y2: '6' }],
    ['line', { x1: '8', y1: '12', x2: '21', y2: '12' }],
    ['line', { x1: '8', y1: '18', x2: '21', y2: '18' }],
    ['circle', { cx: '4', cy: '6', r: '1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '4', cy: '12', r: '1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '4', cy: '18', r: '1', fill: 'currentColor', stroke: 'none' }],
  ],
  filter: [
    ['polygon', { points: '22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3' }],
  ],
  layers: [
    ['polygon', { points: '12 2 2 7 12 12 22 7 12 2' }],
    ['polyline', { points: '2 12 12 17 22 12' }],
    ['polyline', { points: '2 17 12 22 22 17' }],
  ],
  moreVertical: [
    ['circle', { cx: '12', cy: '5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '12', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '12', cy: '19', r: '1.5', fill: 'currentColor', stroke: 'none' }],
  ],
  chevronLeft: [
    ['polyline', { points: '15 18 9 12 15 6' }],
  ],
  check: [
    ['polyline', { points: '20 6 9 17 4 12' }],
  ],
  xCircle: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['line', { x1: '15', y1: '9', x2: '9', y2: '15' }],
    ['line', { x1: '9', y1: '9', x2: '15', y2: '15' }],
  ],
  edit: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z' }],
  ],
  image: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
    ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }],
    ['path', { d: 'm21 15-5-5L5 21' }],
  ],
  bookOpen: [
    ['path', { d: 'M2 5.5A2.5 2.5 0 0 1 4.5 3H10a2 2 0 0 1 2 2v15a1.5 1.5 0 0 0-1.5-1.5H4.5A2.5 2.5 0 0 0 2 21V5.5Z' }],
    ['path', { d: 'M22 5.5A2.5 2.5 0 0 0 19.5 3H14a2 2 0 0 0-2 2v15a1.5 1.5 0 0 1 1.5-1.5h6A2.5 2.5 0 0 1 22 21V5.5Z' }],
  ],
  rotateCcw: [
    ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
    ['path', { d: 'M3 3v5h5' }],
  ],
  chevronRight: [
    ['polyline', { points: '9 18 15 12 9 6' }],
  ],
  sliders: [
    ['line', { x1: '4', y1: '6', x2: '20', y2: '6' }],
    ['circle', { cx: '9', cy: '6', r: '2', fill: 'var(--bg-surface, currentColor)' }],
    ['line', { x1: '4', y1: '12', x2: '20', y2: '12' }],
    ['circle', { cx: '15', cy: '12', r: '2', fill: 'var(--bg-surface, currentColor)' }],
    ['line', { x1: '4', y1: '18', x2: '20', y2: '18' }],
    ['circle', { cx: '11', cy: '18', r: '2', fill: 'var(--bg-surface, currentColor)' }],
  ],
  scrollText: [
    ['path', { d: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z' }],
    ['line', { x1: '7', y1: '9', x2: '17', y2: '9' }],
    ['line', { x1: '7', y1: '13', x2: '17', y2: '13' }],
    ['line', { x1: '7', y1: '17', x2: '13', y2: '17' }],
  ],
  messageSquare: [
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z' }],
  ],
  headphones: [
    ['path', { d: 'M3 18v-6a9 9 0 0 1 18 0v6' }],
    ['path', { d: 'M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3Z' }],
    ['path', { d: 'M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3Z' }],
  ],
  listTree: [
    ['line', { x1: '4', y1: '6', x2: '20', y2: '6' }],
    ['line', { x1: '8', y1: '12', x2: '20', y2: '12' }],
    ['line', { x1: '8', y1: '18', x2: '17', y2: '18' }],
    ['circle', { cx: '4.5', cy: '12', r: '1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '4.5', cy: '18', r: '1', fill: 'currentColor', stroke: 'none' }],
  ],
  checkCircle: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['polyline', { points: '8.5 12.5 11 15 16 9.5' }],
  ],
  sparkles: [
    ['path', { d: 'm12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6Z' }],
    ['path', { d: 'M19 15l.7 1.8L21.5 17.5l-1.8.7L19 20l-.7-1.8-1.8-.7 1.8-.7Z' }],
  ],
  minus: [
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  plus: [
    ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  play: [
    ['polygon', { points: '6 4 20 12 6 20 6 4', fill: 'currentColor', stroke: 'currentColor' }],
  ],
  pause: [
    ['rect', { x: '6', y: '4', width: '4', height: '16', rx: '1', fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: '14', y: '4', width: '4', height: '16', rx: '1', fill: 'currentColor', stroke: 'none' }],
  ],
  square: [
    ['rect', { x: '5', y: '5', width: '14', height: '14', rx: '2', fill: 'currentColor', stroke: 'none' }],
  ],
  skipBack: [
    ['polygon', { points: '19 20 9 12 19 4 19 20' }],
    ['line', { x1: '5', y1: '19', x2: '5', y2: '5' }],
  ],
  skipForward: [
    ['polygon', { points: '5 4 15 12 5 20 5 4' }],
    ['line', { x1: '19', y1: '5', x2: '19', y2: '19' }],
  ],
  clock: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['polyline', { points: '12 7 12 12 15.5 14' }],
  ],
  volume2: [
    ['polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }],
    ['path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07' }],
    ['path', { d: 'M19.07 4.93a10 10 0 0 1 0 14.14' }],
  ],
  chevronDown: [
    ['polyline', { points: '6 9 12 15 18 9' }],
  ],
  scissors: [
    ['circle', { cx: '6', cy: '6', r: '3' }],
    ['circle', { cx: '6', cy: '18', r: '3' }],
    ['line', { x1: '20', y1: '4', x2: '8.12', y2: '15.88' }],
    ['line', { x1: '14.47', y1: '14.48', x2: '20', y2: '20' }],
    ['line', { x1: '8.12', y1: '8.12', x2: '12', y2: '12' }],
  ],
  merge: [
    ['path', { d: 'M8 6h8' }],
    ['path', { d: 'M8 18h8' }],
    ['path', { d: 'M12 6v12' }],
    ['polyline', { points: '9 9 12 12 15 9' }],
    ['polyline', { points: '9 15 12 12 15 15' }],
  ],
  locate: [
    ['circle', { cx: '12', cy: '12', r: '6' }],
    ['circle', { cx: '12', cy: '12', r: '2', fill: 'currentColor', stroke: 'none' }],
    ['line', { x1: '12', y1: '2', x2: '12', y2: '6' }],
    ['line', { x1: '12', y1: '18', x2: '12', y2: '22' }],
    ['line', { x1: '2', y1: '12', x2: '6', y2: '12' }],
    ['line', { x1: '18', y1: '12', x2: '22', y2: '12' }],
  ],
  bookmarkFilled: [
    ['path', { d: 'M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18l-6-4-6 4V4Z', fill: 'currentColor' }],
  ],
  quote: [
    ['path', { d: 'M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5' }],
    ['path', { d: 'M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5' }],
  ],
  note: [
    ['path', { d: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z' }],
    ['polyline', { points: '14 3 14 9 20 9' }],
    ['line', { x1: '8', y1: '13', x2: '16', y2: '13' }],
    ['line', { x1: '8', y1: '17', x2: '13', y2: '17' }],
  ],
  lock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }],
  ],
  unlock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 7.4-2.1' }],
  ],
  download: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '7 10 12 15 17 10' }],
    ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }],
  ],
  shieldAlert: [
    ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z' }],
    ['line', { x1: '12', y1: '8', x2: '12', y2: '12' }],
    ['line', { x1: '12', y1: '16', x2: '12.01', y2: '16' }],
  ],
});

/**
 * Create a crisp inline SVG element for the requested icon name.
 * @param {string} name
 * @param {string} [className]
 * @returns {SVGSVGElement}
 */
export function createIcon(name, className = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className);

  const shapes = ICON_PATHS[name] || ICON_PATHS.bookOutline;
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, value);
    }
    svg.appendChild(node);
  }
  return svg;
}
