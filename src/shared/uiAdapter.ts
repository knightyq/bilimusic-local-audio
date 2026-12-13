import type {RefObject, MouseEvent} from 'react'
import {viewportBounds} from './viewportRuntime'
export type Anchor = {left: number; top: number; anchorTop?: number}
export type Popup = {trigger: HTMLButtonElement | null; panel: HTMLDivElement; anchor: Anchor; matchWidth: boolean}
// The car engine uses native button activation and the directional focus controller.
export function useMenuTrigger(_trigger: RefObject<HTMLButtonElement | null>, activate: () => void, disabled: boolean) {
  return {
    disabled,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      event.stopPropagation()
      activate()
    }
  }
}
export function useControlFocus(close: () => void) {
  return {onBlur: close}
}
export function placeMenu({trigger, panel, anchor, matchWidth}: Popup) {
  const area = viewportBounds(8)
  const width = Math.max(0, area.right - area.left)
  panel.style.maxHeight = Math.max(0, Math.min(440, area.bottom - area.top)) + 'px'
  panel.style.maxWidth = width + 'px'
  if (matchWidth && trigger) panel.style.minWidth = Math.min(width, trigger.getBoundingClientRect().width) + 'px'
  const rect = panel.getBoundingClientRect()
  const maxTop = area.bottom - rect.height
  const above = anchor.anchorTop === undefined ? anchor.top : anchor.anchorTop - rect.height - 6
  const left = anchor.anchorTop === undefined ? anchor.left : anchor.left - rect.width
  panel.style.left = Math.max(area.left, Math.min(area.right - rect.width, left)) + 'px'
  panel.style.top = Math.max(area.top, Math.min(maxTop, anchor.top <= maxTop ? anchor.top : above)) + 'px'
  return () => {}
}
