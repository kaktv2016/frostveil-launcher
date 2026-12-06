import type {WindowBounds} from '../shared/lifecycle';

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_WINDOW_WIDTH = 1180;
export const DEFAULT_WINDOW_HEIGHT = 720;
export const MIN_WINDOW_WIDTH = 980;
export const MIN_WINDOW_HEIGHT = 640;

/**
 * Clamp persisted window bounds into the nearest valid display workArea so
 * disconnecting a secondary monitor or changing DPI scaling never places
 * Frostveil Launcher off-screen.
 */
export function clampWindowBounds(
  saved: WindowBounds | undefined,
  displays: DisplayWorkArea[]
): WindowBounds {
  const primary = displays[0] ?? {x: 0, y: 0, width: 1920, height: 1080};
  if (!saved) {
    const width = Math.min(DEFAULT_WINDOW_WIDTH, primary.width);
    const height = Math.min(DEFAULT_WINDOW_HEIGHT, primary.height);
    return {
      x: Math.round(primary.x + (primary.width - width) / 2),
      y: Math.round(primary.y + (primary.height - height) / 2),
      width,
      height,
      maximized: false,
    };
  }

  // Pick display with largest intersection area, falling back to primary
  let target = primary;
  let bestArea = 0;
  for (const d of displays) {
    const ix = Math.max(0, Math.min(saved.x + saved.width, d.x + d.width) - Math.max(saved.x, d.x));
    const iy = Math.max(0, Math.min(saved.y + saved.height, d.y + d.height) - Math.max(saved.y, d.y));
    const area = ix * iy;
    if (area > bestArea) {
      bestArea = area;
      target = d;
    }
  }

  const width = Math.max(Math.min(MIN_WINDOW_WIDTH, target.width), Math.min(saved.width, target.width));
  const height = Math.max(Math.min(MIN_WINDOW_HEIGHT, target.height), Math.min(saved.height, target.height));
  const maxX = target.x + Math.max(0, target.width - width);
  const maxY = target.y + Math.max(0, target.height - height);
  const x = Math.max(target.x, Math.min(saved.x, maxX));
  const y = Math.max(target.y, Math.min(saved.y, maxY));

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    maximized: Boolean(saved.maximized),
  };
}
