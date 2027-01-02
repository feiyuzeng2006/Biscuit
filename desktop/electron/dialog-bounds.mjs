// Electron reports both display and window bounds in device-independent pixels.
export const compactHeight = 132;
export const dialogWidth = 744;

export function workArea(display) {
  // Headless Ozone can expose a 1×1 placeholder with no window manager.
  for (const area of [display?.workArea, display?.bounds]) {
    if (area && [area.x, area.y, area.width, area.height].every(Number.isFinite)
        && area.width > 1 && area.height > 1) return area;
  }
  return null;
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(Math.round(value), high));
}

export function constraints(work) {
  // The transparent window already has 12px of shadow padding on each edge.
  const xPad = clamp((work.width - 420) / 2, 0, 12);
  const yPad = clamp((work.height - compactHeight) / 2, 0, 12);
  const width = work.width - 2 * xPad;
  const height = work.height - 2 * yPad;
  return { left: work.x + xPad, top: work.y + yPad, width, height,
    minWidth: Math.min(width, 420), minHeight: Math.min(height, 124) };
}

export function fitDialog(current, requested, work, direction) {
  const { left, top, width, height, minWidth, minHeight } = constraints(work);
  const bottom = top + height;
  const dir = direction ?? (current.y + current.height / 2 <= top + height / 2 ? 'down' : 'up');
  const w = clamp(requested.width || current.width, minWidth, width);
  const h = clamp(requested.height || current.height, minHeight, height);
  const x = clamp(current.x + (current.width - w) / 2, left, left + width - w);
  const edge = dir === 'down' ? current.y : current.y + current.height;
  const room = dir === 'down' ? bottom - edge : edge - top;
  // Keep the composer still unless the menu would have less than two visible rows.
  const floor = Math.min(h, 240);
  const visible = requested.force ? h : clamp(room, floor, h);
  const y = clamp(dir === 'down' ? edge : edge - visible, top, bottom - visible);
  return { x, y, width: w, height: visible, dir };
}
