/**
 * Restored App_Window placement (R6.9). Pure, so it runs without Electron.
 *
 * Saved bounds that lie fully within some display's work area are returned
 * unchanged. Otherwise the window is centered on the primary display (keeping
 * its size, shrunk to fit if larger than that display).
 */

export type Rect = { x: number; y: number; width: number; height: number }

export type DisplayInfo = {
  /** The usable area of the display (Electron's `display.workArea`). */
  workArea: Rect
  primary?: boolean
}

function contains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

/** `displays` must be non-empty; the primary is the one flagged, else the first. */
export function fitBounds(saved: Rect, displays: readonly DisplayInfo[]): Rect {
  if (displays.length === 0) return saved
  if (displays.some((d) => contains(d.workArea, saved))) return saved

  const area = (displays.find((d) => d.primary) ?? displays[0]).workArea
  const width = Math.min(saved.width, area.width)
  const height = Math.min(saved.height, area.height)
  return {
    x: area.x + Math.floor((area.width - width) / 2),
    y: area.y + Math.floor((area.height - height) / 2),
    width,
    height,
  }
}
