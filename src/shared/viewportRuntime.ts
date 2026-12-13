import {availableViewport, avoidOcclusion, intersect, type ViewRect} from './viewportGeometry'
import {safeAreaSides} from '../services/safeArea'

type Keyboard = EventTarget & {boundingRect: DOMRect}
let frame: ViewRect | undefined
let content: ViewRect | undefined

// Child WebViews have their own origin. Clip once in CSS pixels, then the
// native bridge rounds the individual edges in device pixels.
export function childViewport(rect: DOMRect) {
  const bounds = {left: rect.left, top: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top}
  const clipped = content ? intersect(bounds, content) : bounds
  return {left: clipped.left, top: clipped.top, right: clipped.left + clipped.width, bottom: clipped.top + clipped.height}
}

export function viewportBounds(gap = 0) {
  const rect = frame ?? {left: 0, top: 0, width: window.innerWidth, height: window.innerHeight}
  return {left: rect.left + gap, top: rect.top + gap, right: rect.left + rect.width - gap, bottom: rect.top + rect.height - gap}
}
function insets(probe: HTMLElement) {
  const style = getComputedStyle(probe)
  return {top: parseFloat(style.paddingTop) || 0, right: parseFloat(style.paddingRight) || 0, bottom: parseFloat(style.paddingBottom) || 0, left: parseFloat(style.paddingLeft) || 0}
}
function measure(probe: HTMLElement, host?: ViewRect, keyboard?: Keyboard) {
  const root = document.documentElement
  const visual = window.visualViewport
  const px = (name: string) => parseFloat(root.style.getPropertyValue(name)) || 0
  const top = Math.max(0, visual?.offsetTop ?? 0, px('--visible-top'))
  const left = Math.max(0, visual?.offsetLeft ?? 0)
  const height = Math.min(visual?.height ?? window.innerHeight, px('--visible-height') || window.innerHeight)
  const visible = {top, left, height, width: visual?.width ?? window.innerWidth}
  // Panned WKWebViews can report innerHeight equal to the reduced viewport.
  const layout = {top: 0, left: 0, width: Math.max(window.innerWidth, visible.width + left), height: Math.max(window.innerHeight, top + height, px('--native-layout-height'))}
  const safe = insets(probe)
  const area = availableViewport(layout, visible, safe, host)
  const cut = keyboard?.boundingRect
  const overlay = cut ? avoidOcclusion(area, cut) : area
  const tail = !host && overlay.top + overlay.height === layout.height - safe.bottom ? safe.bottom : 0
  return {layout, area, overlay, tail}
}
function publish({layout, area, overlay, tail}: ReturnType<typeof measure>) {
  const root = document.documentElement
  const values = {
    'frame-x': area.left,
    'frame-y': area.top,
    'frame-width': area.width,
    'frame-height': area.height,
    'overlay-x': overlay.left,
    'overlay-y': overlay.top,
    'overlay-width': overlay.width,
    'overlay-height': overlay.height,
    'history-limit': Math.min(overlay.height + tail, layout.height * 0.72),
    'sheet-tail': tail,
    'dialog-limit': Math.max(0, Math.min(overlay.height - 24, layout.height * 0.8)),
    'layout-height': layout.height,
    'layout-width': layout.width,
    'overlay-right': Math.max(0, layout.width - overlay.left - overlay.width),
    'overlay-bottom': Math.max(0, layout.height - overlay.top - overlay.height)
  }
  content = area
  frame = overlay
  let changed = false
  for (const [name, n] of Object.entries(values)) {
    const prop = '--ui-' + name
    const value = n + 'px'
    if (root.style.getPropertyValue(prop) === value) continue
    root.style.setProperty(prop, value)
    changed = true
  }
  if (changed) window.dispatchEvent(new Event('bilimusic-viewport'))
  return Object.keys(values)
}
export function installViewport(probe: HTMLElement, host?: ViewRect) {
  const root = document.documentElement
  const keyboard = (navigator as Navigator & {virtualKeyboard?: Keyboard}).virtualKeyboard
  const visual = window.visualViewport
  let pending = 0
  const update = () => {
    pending = 0
    publish(measure(probe, host, keyboard))
  }
  const schedule = () => {
    if (!pending) pending = requestAnimationFrame(update)
  }
  const keys = publish(measure(probe, host, keyboard))
  const signature = () => [...safeAreaSides.flatMap(side => ['--native-safe-' + side, '--safe-tweak-' + side]), '--visible-height', '--visible-top', '--native-layout-height'].map(name => root.style.getPropertyValue(name)).join('/')
  let previous = signature()
  const observer = new MutationObserver(() => {
    const next = signature()
    if (next === previous) return
    previous = next
    schedule()
  })
  observer.observe(root, {attributes: true, attributeFilter: ['style']})
  const events: Array<[EventTarget | undefined | null, string]> = [
    [window, 'resize'],
    [window, 'orientationchange'],
    [visual, 'resize'],
    [visual, 'scroll'],
    [keyboard, 'geometrychange']
  ]
  for (const [target, type] of events) target?.addEventListener(type, schedule)
  return () => {
    observer.disconnect()
    for (const [target, type] of events) target?.removeEventListener(type, schedule)
    cancelAnimationFrame(pending)
    frame = undefined
    content = undefined
    for (const name of keys) root.style.removeProperty('--ui-' + name)
  }
}
