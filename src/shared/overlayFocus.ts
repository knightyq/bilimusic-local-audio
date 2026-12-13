import {isTopOverlay, lockDialogBackground} from './overlayStack'

const interactive = 'button:not(:disabled),input:not(:disabled):not([type="hidden"]),textarea:not(:disabled),select:not(:disabled),[contenteditable="true"],summary,a[href],[tabindex="0"]'
export function focusReturn(previous: HTMLElement | null) {
  const owner = previous?.closest<HTMLElement>('[data-focus],[data-row-id]')
  const key = owner?.dataset.focus ?? owner?.dataset.rowId
  const list = previous?.closest<HTMLElement>('[role="list"],[role="listbox"],[data-focus-list],.stage-scroll,.mobile-page-content')
  return () => {
    if (previous?.isConnected && !previous.closest('[inert]')) {
      previous.focus({preventScroll: true})
      if (document.activeElement === previous) return
    }
    const root = list?.isConnected ? list : document
    const match = key && Array.from(root.querySelectorAll<HTMLElement>('[data-focus],[data-row-id]')).find(el => (el.dataset.focus ?? el.dataset.rowId) === key)
    let target = list?.isConnected ? list : null
    if (match) target = match.matches(interactive) ? match : match.querySelector<HTMLElement>(interactive)
    if (!target || target.closest('[inert]')) return
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
    target.focus({preventScroll: true})
  }
}
export function trapTab(event: KeyboardEvent, layer: HTMLElement) {
  if (event.key !== 'Tab' || event.defaultPrevented || !isTopOverlay(layer)) return
  const items = Array.from(layer.querySelectorAll<HTMLElement>(interactive)).filter(el => el.tabIndex >= 0 && !el.closest('[hidden],[inert]') && el.getClientRects().length > 0)
  const index = items.indexOf(document.activeElement as HTMLElement)
  if (index < 0 || (event.shiftKey ? index === 0 : index === items.length - 1)) {
    event.preventDefault()
    items[event.shiftKey ? items.length - 1 : 0]?.focus()
  }
}
export function lockSiblings(element: HTMLElement) {
  const unlock: Array<() => void> = []
  for (let node: HTMLElement | null = element; node && node !== document.body; node = node.parentElement) {
    for (const sibling of Array.from(node.parentElement?.children ?? [])) {
      if (sibling === node || !(sibling instanceof HTMLElement) || sibling.matches('script,style,link,[role=status]')) continue
      unlock.push(lockDialogBackground(sibling))
    }
  }
  return () => {
    for (const release of unlock) release()
  }
}
