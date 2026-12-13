import {useControlFocus} from './uiAdapter'
import {Popover} from './Frames'
import {viewportBounds} from './viewportRuntime'
import {useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent} from 'react'
import {createPortal} from 'react-dom'
import {Check, ChevronDown} from './icons'
import {useOverlayDismiss} from './useOverlayDismiss'
import '../styles/components/select-menu.css'

export type SelectOption = {readonly value: string; readonly label: string; readonly disabled?: boolean}

const isLargeLayout = () => typeof document !== 'undefined' && document.documentElement.dataset.layout === 'large'

export function Select({
  id,
  label,
  value,
  options,
  onChange,
  disabled,
  className,
  placeholder,
  wrapLabels = false,
  'data-focus': focusKey
}: {
  readonly id?: string
  readonly label: string
  readonly value: string
  readonly options: readonly SelectOption[]
  readonly onChange: (value: string) => void
  readonly disabled?: boolean
  readonly className?: string
  readonly placeholder?: string
  readonly wrapLabels?: boolean
  readonly 'data-focus'?: string
}) {
  const listId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const anchor = useRef<DOMRect>(null)
  const [active, setActive] = useState<number | null>(null)
  const enabled = options.flatMap((option, index) => (option.disabled ? [] : [index]))
  const selected = options.findIndex(option => option.value === value)
  const open = !disabled && active !== null && enabled.length > 0
  const activeIndex = active !== null && enabled.includes(active) ? active : enabled[0]
  const close = () => setActive(null)
  const focusProps = useControlFocus(close)
  const dismissFromOverlay = () => {
    close()
    if (isLargeLayout() && document.activeElement !== trigger.current) trigger.current?.focus({preventScroll: true})
  }
  useOverlayDismiss(panel, open, dismissFromOverlay, true)

  useLayoutEffect(() => {
    if (!open || !trigger.current || !panel.current) return
    const rect = trigger.current.getBoundingClientRect()
    anchor.current = rect
    const list = panel.current
    const gap = 6
    const {left, right, top, bottom} = viewportBounds(8)
    list.style.width = String(Math.max(0, Math.min(Math.max(rect.width, 160), right - left))) + 'px'
    list.style.left = String(Math.max(left, Math.min(rect.left, right - list.offsetWidth))) + 'px'
    const below = Math.max(0, bottom - rect.bottom - gap)
    const above = Math.max(0, rect.top - top - gap)
    const placeAbove = list.offsetHeight > below && above > below
    list.style.maxHeight = `${Math.min(320, placeAbove ? above : below)}px`
    list.style.top = `${placeAbove ? rect.top - gap - list.offsetHeight : rect.bottom + gap}px`
  }, [open, options.length])

  useLayoutEffect(() => {
    const list = panel.current
    const option = list?.children[activeIndex] as HTMLElement | undefined
    if (!list || !option) return
    const top = option.offsetTop
    const bottom = top + option.offsetHeight
    if (top < list.scrollTop) list.scrollTop = top
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
  }, [open, activeIndex, options.length])

  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      const target = event.target as Node
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) close()
    }
    const scroll = (event: Event) => {
      const scroller = event.target
      const button = trigger.current
      const placed = anchor.current
      if (!button || !placed || (scroller !== window && scroller !== document && !(scroller instanceof Element && scroller.contains(button)))) return
      // A scroll event queued by focusing the trigger may arrive after the popup has opened.
      const rect = button.getBoundingClientRect()
      if (rect.top !== placed.top || rect.left !== placed.left) close()
    }
    const viewport = window.visualViewport
    document.addEventListener('pointerdown', outside)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', close)
    window.addEventListener('bilimusic-viewport', close)
    viewport?.addEventListener('resize', close)
    viewport?.addEventListener('scroll', close)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('bilimusic-viewport', close)
      viewport?.removeEventListener('resize', close)
      viewport?.removeEventListener('scroll', close)
    }
  }, [open])

  const pick = (index: number) => {
    const option = options[index]
    close()
    if (option && !option.disabled && option.value !== value) onChange(option.value)
  }
  const start = (fallback = enabled[0]) => setActive(enabled.includes(selected) ? selected : (fallback ?? null))
  const handleKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const {key} = event
    const large = isLargeLayout()
    if (!open && (large || !['ArrowDown', 'ArrowUp'].includes(key))) return
    const dismiss = key === 'Escape' || (large && ['ArrowLeft', 'ArrowRight'].includes(key))
    if (!dismiss && !['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(key)) return
    event.preventDefault()
    if (dismiss) close()
    else if (key === 'Enter' || key === ' ') pick(activeIndex)
    else if (!open) start(key === 'ArrowUp' ? enabled[enabled.length - 1] : enabled[0])
    else if (key === 'Home') setActive(enabled[0])
    else if (key === 'End') setActive(enabled[enabled.length - 1])
    else setActive(enabled[Math.max(0, Math.min(enabled.length - 1, enabled.indexOf(activeIndex) + (key === 'ArrowDown' ? 1 : -1)))])
  }

  return (
    <>
      <button
        ref={trigger}
        id={id}
        type="button"
        role="combobox"
        className={className ? `ui-select ${className}` : 'ui-select'}
        data-focus={focusKey}
        title={options[selected]?.label}
        disabled={disabled || !enabled.length}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
        {...focusProps}
        onClick={() => {
          if (open) close()
          else {
            if (isLargeLayout()) trigger.current?.focus({preventScroll: true})
            start()
          }
        }}
        onKeyDown={handleKey}
      >
        <span>{options[selected]?.label ?? placeholder ?? ''}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <Popover id={listId} ref={panel} className="ui-select-list" data-wrap-labels={wrapLabels || undefined} role="listbox" aria-label={label} data-overflow-panel>
            {options.map((option, index) => (
              <button
                type="button"
                tabIndex={-1}
                disabled={option.disabled}
                id={`${listId}-${index}`}
                key={option.value}
                role="option"
                aria-selected={index === selected}
                aria-disabled={option.disabled || undefined}
                data-active={index === activeIndex || undefined}
                onMouseDown={event => event.preventDefault()}
                onClick={option.disabled ? undefined : () => pick(index)}
              >
                <span>{option.label}</span>
                {index === selected && <Check size={16} aria-hidden="true" />}
              </button>
            ))}
          </Popover>,
          document.body
        )}
    </>
  )
}
