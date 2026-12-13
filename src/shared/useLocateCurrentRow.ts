import {useLayoutEffect, useRef, type RefObject} from 'react'

function scrollToCurrentRow(host: HTMLElement | null, rowId: string, manual = false) {
  const row = host?.querySelector<HTMLElement>(`[data-current-row="${CSS.escape(rowId)}"]`)
  if (!row && host?.dispatchEvent && host.ownerDocument?.defaultView) {
    const jump = new host.ownerDocument.defaultView.CustomEvent('locate-row', {cancelable: true, detail: rowId})
    return !host.dispatchEvent(jump)
  }
  const scroller = row?.closest<HTMLElement>('.queue-list, .mini-queue, .mobile-page-content, .stage-scroll, .collection-dialog, .large-dialog, .large-main')
  if (!row || !scroller?.clientHeight || !row.getClientRects().length) return false
  const viewport = scroller.getBoundingClientRect()
  const bounds = row.getBoundingClientRect()
  const toolbar = row.closest('.library-view')?.querySelector('.playlist-sticky-toolbar') ?? scroller.querySelector('.large-queue-tools, .large-playlist-heading')
  const top = Math.min(viewport.bottom, Math.max(viewport.top, toolbar?.getBoundingClientRect().bottom ?? viewport.top))
  if (manual || bounds.top < top + 8 || bounds.bottom > viewport.bottom - 8) {
    const offset = bounds.top - top - (viewport.bottom - top - row.offsetHeight) / 2
    if (manual && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      scroller.scrollTo({top: scroller.scrollTop + offset, behavior: 'smooth'})
      row.classList.remove('located-current-row')
      if (row.offsetWidth) row.classList.add('located-current-row')
    } else {
      scroller.scrollTop += offset
    }
  }
  return true
}

export function useLocateCurrentRow(root: RefObject<HTMLElement | null>, open: boolean, rowId?: string, keepLocation = false) {
  const located = useRef(false)
  const manualFrame = useRef(0)
  useLayoutEffect(() => () => cancelAnimationFrame(manualFrame.current), [root])
  useLayoutEffect(() => {
    if (!open) {
      if (!keepLocation) located.current = false
      return
    }
    if (!rowId || located.current) return
    const frame = requestAnimationFrame(() => {
      located.current = scrollToCurrentRow(root.current, rowId)
    })
    return () => cancelAnimationFrame(frame)
  }, [root, open, rowId, keepLocation])

  return (target = rowId) => {
    if (!target) return
    cancelAnimationFrame(manualFrame.current)
    manualFrame.current = requestAnimationFrame(() => {
      if (scrollToCurrentRow(root.current, target, true)) located.current = true
    })
  }
}
