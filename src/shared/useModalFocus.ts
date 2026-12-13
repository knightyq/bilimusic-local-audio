import {useLayoutEffect, type RefObject} from 'react'
import {focusReturn, lockSiblings, trapTab} from './overlayFocus'
export function useModalFocus(layer: RefObject<HTMLElement | null>, open = true, initial?: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = layer.current
    if (!element || !open) return
    const restore = focusReturn(document.activeElement as HTMLElement | null)
    const unlock = lockSiblings(element)
    const key = (e: KeyboardEvent) => trapTab(e, element)
    document.addEventListener('keydown', key, true)
    const focus = initial?.current ?? element.querySelector<HTMLElement>('[data-dialog-autofocus]') ?? element.querySelector<HTMLElement>('header button,.collection-sheet-handle,input:not([type=hidden]),button:not(:disabled)')
    if (!element.contains(document.activeElement)) focus?.focus({preventScroll: true})
    return () => {
      document.removeEventListener('keydown', key, true)
      unlock()
      restore()
    }
  }, [layer, open, initial])
}
