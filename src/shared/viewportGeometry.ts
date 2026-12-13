import type {SafeAreaTweak} from '../services/safeArea'

export type ViewRect = {left: number; top: number; width: number; height: number}
export function intersect(a: ViewRect, b: ViewRect): ViewRect {
  const left = Math.max(a.left, b.left),
    top = Math.max(a.top, b.top)
  return {left, top, width: Math.max(0, Math.min(a.left + a.width, b.left + b.width) - left), height: Math.max(0, Math.min(a.top + a.height, b.top + b.height) - top)}
}
// CSS pixels only. A native host allocation is already clipped in layout coordinates.
export function availableViewport(layout: ViewRect, visible: ViewRect, safe: SafeAreaTweak, host: ViewRect = layout) {
  return intersect(intersect(visible, host), {left: layout.left + safe.left, top: layout.top + safe.top, width: layout.width - safe.left - safe.right, height: layout.height - safe.top - safe.bottom})
}
// A floating IME only affects surfaces that actually intersect it.
export function avoidOcclusion(area: ViewRect, occlusion: ViewRect) {
  const cut = intersect(area, occlusion)
  if (!cut.width || !cut.height) return area
  const below = cut.top + cut.height,
    right = cut.left + cut.width
  const candidates = [
    {...area, height: cut.top - area.top},
    {...area, top: below, height: area.top + area.height - below},
    {...area, width: cut.left - area.left},
    {...area, left: right, width: area.left + area.width - right}
  ]
  return candidates.reduce((best, rect) => (rect.width * rect.height > best.width * best.height ? rect : best), candidates[0])
}
