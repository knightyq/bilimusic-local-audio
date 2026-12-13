import {Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject} from 'react'
import {defaultRangeExtractor, useVirtualizer, type Range, type VirtualItem} from '@tanstack/react-virtual'

type Measure = {'data-index': number; ref?: (el: HTMLElement | null) => void}
type Props<T> = {
  rows: readonly T[]
  identity: (row: T) => string
  children: (row: T, index: number, measure: Measure) => ReactNode
  estimate?: number
  container?: RefObject<HTMLDivElement | null>
  className?: string
  attributes?: HTMLAttributes<HTMLDivElement>
  enabled?: boolean
  onRange?: (start: number, end: number) => void
}
const roots = '[data-virtual-scroll], .swipe-pages-fill .swipe-pane-content, .mobile-page-content, .stage-scroll, .collection-dialog, .library-panel, .large-dialog, .large-main'
const focusSelector = '[data-row-primary],button:not([disabled]),[tabindex="0"]'
const indexOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('[data-index]')?.dataset.index : undefined)

function useGeometry(host: HTMLDivElement | null) {
  const [box, setBox] = useState<{scroll: HTMLElement | null; margin: number; gap: number} | undefined>(undefined)
  useLayoutEffect(() => {
    if (!host) return
    const scroll = host.parentElement?.closest<HTMLElement>(roots) ?? null
    const read = () => {
      const style = getComputedStyle(host)
      const gap = parseFloat(style.rowGap) || 0
      const margin = scroll ? host.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientTop + scroll.scrollTop + (parseFloat(style.paddingTop) || 0) : 0
      setBox(old => (old?.scroll === scroll && old.gap === gap && Math.abs(old.margin - margin) < 0.25 ? old : {scroll, margin, gap}))
    }
    read()
    if (!scroll || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    for (let el: HTMLElement | null = host; el && el !== scroll; el = el.parentElement) observer.observe(el)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [host])
  return box
}

function rangeWithFocus(range: Range, focus: number) {
  const indexes = defaultRangeExtractor(range)
  if (focus >= 0 && focus < range.count && !indexes.includes(focus)) {
    if (focus < indexes[0]) indexes.unshift(focus)
    else indexes.push(focus)
  }
  return indexes
}
function navigation(event: KeyboardEvent, index: number, count: number) {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented || (event.target as Element).closest('input, textarea, [contenteditable]')) return
  const target = {ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: count - 1}[event.key]
  if (target !== undefined && target >= 0 && target < count) return target
}
// A non-zero transition duration (including the reduced-motion reset) can
// leave the old spacer height in layout for one frame and clamp the next scroll.
function spacer(key: string, height: number) {
  return <div key={key} aria-hidden="true" style={{height, transitionProperty: 'none'}} />
}
function renderWindow<T>(props: Props<T>, items: VirtualItem[], total: number, margin: number, gap: number, measure: Measure['ref']) {
  let end = margin
  const output: ReactNode[] = []
  for (const item of items) {
    const space = item.start - end
    if (space > gap + 0.5) output.push(spacer('before:' + item.index, space - gap))
    output.push(<Fragment key={'item:' + String(item.key)}>{props.children(props.rows[item.index], item.index, {'data-index': item.index, ref: measure})}</Fragment>)
    end = item.end + gap
  }
  const remaining = total + margin - end
  if (remaining > 0.5) output.push(spacer('after', remaining))
  return output
}

export function WindowedRows<T>(props: Readonly<Props<T>>) {
  const {rows, identity, enabled = true, container, estimate = 64, onRange} = props
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      if (container) container.current = node
      setHost(node)
    },
    [container]
  )
  const geometry = useGeometry(host)
  const scroll = geometry?.scroll
  const margin = geometry?.margin ?? 0
  const gap = geometry?.gap ?? 0
  const keys = useMemo(() => rows.map(identity), [rows, identity])
  const getItemKey = useCallback((index: number) => keys[index], [keys])
  const [focused, setFocused] = useState<string>()
  const focus = focused === undefined ? -1 : keys.indexOf(focused)
  const rangeExtractor = useCallback((range: Range) => rangeWithFocus(range, focus), [focus])
  const active = Boolean(enabled && scroll)
  // eslint-disable-next-line react-hooks/incompatible-library -- virtual measurements are read synchronously on every render, never memoized.
  const virtual = useVirtualizer<HTMLElement, HTMLElement>({
    count: rows.length,
    enabled: active,
    getScrollElement: () => scroll ?? null,
    estimateSize: () => estimate,
    getItemKey,
    overscan: 8,
    rangeExtractor,
    scrollMargin: margin,
    gap
  })
  useLayoutEffect(() => {
    // Reordering may look like a backward scroll. Preserve the first visible
    // item when measurements of fully hidden rows above it change.
    virtual.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, list) => item.end <= (list.scrollOffset ?? 0)
    return () => {
      virtual.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [virtual])
  const items = virtual.getVirtualItems()
  const total = virtual.getTotalSize()
  const position = useRef<{key: string; offset: number; index: number} | undefined>(undefined)
  const frame = useRef(0)
  useLayoutEffect(() => {
    if (!scroll || !active) return
    const previous = position.current
    // A refresh can commit between a user scroll and its scroll event.
    // Only restore the anchor when the row actually changed position.
    if (previous && keys[previous.index] !== previous.key) {
      const index = keys.indexOf(previous.key)
      const measurement = virtual.measurementsCache[index]
      if (measurement && Math.abs(scroll.scrollTop - measurement.start - previous.offset) > 1) scroll.scrollTop = measurement.start + previous.offset
    }
    const remember = () => {
      const item = virtual.getVirtualItemForOffset(scroll.scrollTop)
      position.current = item && scroll.scrollTop >= margin ? {key: String(item.key), offset: scroll.scrollTop - item.start, index: item.index} : undefined
    }
    remember()
    scroll.addEventListener('scroll', remember, {passive: true})
    return () => scroll.removeEventListener('scroll', remember)
  }, [active, keys, margin, scroll, virtual])
  useLayoutEffect(() => {
    if (!host || !active) return
    const jump = (event: Event) => {
      const index = keys.indexOf((event as CustomEvent<string>).detail)
      if (index < 0) return
      event.preventDefault()
      virtual.scrollToIndex(index, {align: 'center'})
    }
    host.addEventListener('locate-row', jump)
    return () => {
      host.removeEventListener('locate-row', jump)
      cancelAnimationFrame(frame.current)
    }
  }, [active, keys, host, virtual])
  const first = virtual.range ? Math.max(0, virtual.range.startIndex - 8) : undefined
  const last = virtual.range ? Math.min(rows.length - 1, virtual.range.endIndex + 8) : undefined
  const sent = useRef<{start: number; end: number; handler: Props<T>['onRange']} | undefined>(undefined)
  useLayoutEffect(() => {
    if (!onRange || first === undefined || last === undefined) return
    const prior = sent.current
    if (prior?.handler === onRange && Math.abs(prior.start - first) < 4 && Math.abs(prior.end - last) < 4 && last !== rows.length - 1) return
    sent.current = {start: first, end: last, handler: onRange}
    onRange(first, last + 1)
  }, [first, last, rows.length, onRange])
  useLayoutEffect(() => {
    if (!host || !active) return
    function onKeyDown(event: KeyboardEvent) {
      const current = indexOf(event.target)
      if (current === undefined || !active) return
      const target = navigation(event, Number(current), rows.length)
      if (target === undefined) return
      event.preventDefault()
      virtual.scrollToIndex(target, {align: 'auto'})
      cancelAnimationFrame(frame.current)
      const focusTarget = () =>
        host
          ?.querySelector<HTMLElement>('[data-index="' + target + '"]')
          ?.querySelector<HTMLElement>(focusSelector)
          ?.focus({preventScroll: true})
      frame.current = requestAnimationFrame(() => {
        frame.current = requestAnimationFrame(focusTarget)
      })
    }
    host.addEventListener('keydown', onKeyDown)
    return () => host.removeEventListener('keydown', onKeyDown)
  }, [host, active, rows.length, virtual])
  const limit = !enabled || geometry?.scroll === null ? rows.length : 20
  return (
    <div
      ref={attach}
      className={props.className}
      {...props.attributes}
      // The virtualizer already compensates for row height changes. Native
      // anchoring would also move the viewport when it replaces spacers.
      style={active ? {...props.attributes?.style, overflowAnchor: 'none'} : props.attributes?.style}
      onFocusCapture={event => setFocused(keys[Number(indexOf(event.target))])}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined)
      }}
    >
      {active && items.length ? renderWindow(props, items, total, margin, gap, virtual.measureElement) : rows.slice(0, limit).map((row, index) => <Fragment key={'item:' + keys[index]}>{props.children(row, index, {'data-index': index})}</Fragment>)}
    </div>
  )
}
