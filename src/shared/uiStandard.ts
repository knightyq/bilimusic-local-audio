import type {RefObject, FocusEvent} from 'react'
import {useButton} from '@react-aria/button'
import {useFocusRing} from '@react-aria/focus'
import {computePosition, flip, shift, offset, size} from '@floating-ui/dom'
import type {Popup} from './uiAdapter'
import {viewportBounds} from './viewportRuntime'

export function useMenuTrigger(trigger: RefObject<HTMLButtonElement | null>, activate: () => void, disabled: boolean) {
  const {buttonProps, isPressed} = useButton({isDisabled: disabled, onPress: activate}, trigger)
  return {...buttonProps, 'data-pressed': isPressed || undefined}
}
export function useControlFocus(close: () => void) {
  const {focusProps, isFocusVisible} = useFocusRing()
  return {
    ...focusProps,
    'data-focus-visible': isFocusVisible || undefined,
    onBlur(event: FocusEvent<HTMLButtonElement>) {
      focusProps.onBlur?.(event)
      close()
    }
  }
}
// Use one positioning engine for anchored menus and virtual context points.
// Invalidate async calculations when the anchor moves or the layer closes.
export function placeMenu({trigger, panel, anchor, matchWidth}: Popup) {
  let current = true
  const bounds = viewportBounds(8)
  const width = Math.max(0, bounds.right - bounds.left)
  const height = Math.max(0, bounds.bottom - bounds.top)
  const rootBoundary = {x: bounds.left, y: bounds.top, width, height}
  const options = {rootBoundary, boundary: []}
  const point = anchor.anchorTop === undefined || !trigger
  const reference = point ? {getBoundingClientRect: () => new DOMRect(anchor.left, anchor.top, 0, 0)} : trigger
  if (matchWidth && trigger) panel.style.minWidth = Math.min(width, trigger.getBoundingClientRect().width) + 'px'
  void computePosition(reference, panel, {
    strategy: 'fixed',
    placement: point ? 'bottom-start' : 'bottom-end',
    middleware: [
      offset(point ? 0 : 6),
      flip(options),
      shift({...options, crossAxis: true}),
      size({
        ...options,
        apply({availableWidth, availableHeight}) {
          if (!current) return
          panel.style.maxWidth = Math.max(0, Math.min(width, availableWidth)) + 'px'
          panel.style.maxHeight = Math.max(0, Math.min(440, height, availableHeight)) + 'px'
        }
      })
    ]
  })
    .then(({x, y}) => {
      if (!current || !panel.isConnected) return false
      panel.style.left = x + 'px'
      panel.style.top = y + 'px'
      return true
    })
    .catch((error: unknown) => {
      if (current) console.error('Menu position failed', error)
    })
  return () => {
    current = false
  }
}
