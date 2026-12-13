import {useModalFocus} from './useModalFocus'
import {Dialog, Sheet, OverlayRoot} from './Frames'
import {DialogScrollRegion} from './DialogScrollRegion'
import {useOverlayDismiss} from './useOverlayDismiss'
import {useVerticalDismiss} from './useVerticalDismiss'
import {createPortal} from 'react-dom'
import {useCallback, useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {useCompactLayout} from './useCompactLayout'
import {X} from './icons'

export function CollectionDialog({
  title,
  onClose,
  children,
  className = '',
  mobileSheet = false,
  stacked = false,
  canClose,
  scrollLayout
}: {
  mobileSheet?: boolean
  stacked?: boolean
  scrollLayout?: {label: string; footer: ReactNode}
  title: string
  className?: string
  canClose?: () => boolean
  onClose: () => void
  children: ReactNode
}) {
  const compact = useCompactLayout()
  const sheet = mobileSheet && compact
  const layer = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const recoveryFrame = useRef<number | undefined>(undefined)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const canCloseRef = useRef(canClose)
  canCloseRef.current = canClose
  const requestClose = useCallback(() => {
    if (closeTimer.current !== undefined || recoveryFrame.current !== undefined) return
    if (canCloseRef.current && !canCloseRef.current()) return
    const notifyClose = () => {
      recoveryFrame.current = requestAnimationFrame(() => {
        recoveryFrame.current = undefined
        if (layer.current) setClosing(false)
      })
      onCloseRef.current()
    }
    const reduced = typeof window === 'undefined' || typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
      notifyClose()
      return
    }
    setClosing(true)
    closeTimer.current = setTimeout(() => {
      closeTimer.current = undefined
      // A dialog can become busy while the closing animation runs; staying mounted is better than
      // unmounting after the task is already running and cannot report its result.
      if (canCloseRef.current && !canCloseRef.current()) {
        setClosing(false)
        return
      }
      notifyClose()
    }, 155)
  }, [])
  useLayoutEffect(
    () => () => {
      if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
      if (recoveryFrame.current !== undefined) cancelAnimationFrame(recoveryFrame.current)
      closeTimer.current = undefined
      recoveryFrame.current = undefined
    },
    []
  )
  const drag = useVerticalDismiss(panel, sheet && !closing, requestClose)
  useOverlayDismiss(layer, true, requestClose, true)
  useModalFocus(layer)
  const Panel = sheet ? Sheet : Dialog
  return createPortal(
    <OverlayRoot
      mode={sheet ? 'sheet' : 'dialog'}
      ref={layer}
      data-closing={closing || undefined}
      className={`dialog-backdrop collection-dialog-layer${sheet ? ' collection-dialog-sheet-layer' : ''}${stacked ? ' collection-dialog-stacked-layer' : ''}${scrollLayout ? ' dialog-scroll-layer' : ''}`}
      role="presentation"
      onMouseDown={e => {
        if (e.target === e.currentTarget) requestClose()
      }}
    >
      <Panel ref={panel} data-closing={closing || undefined} className={'collection-dialog ' + className + (sheet ? ' collection-dialog-mobile-sheet' : '') + (scrollLayout ? ' dialog-scroll-panel' : '')} role="dialog" aria-modal="true" aria-label={title}>
        {sheet && (
          <button type="button" className="collection-sheet-handle" aria-label={`收起${title}`} {...drag}>
            <span />
          </button>
        )}
        <header>
          <h3>{title}</h3>
          {!sheet && (
            <button className="collection-icon" aria-label="关闭" onClick={requestClose}>
              <X size={19} />
            </button>
          )}
        </header>
        {scrollLayout ? (
          <>
            <DialogScrollRegion label={scrollLayout.label} initialFocus>
              {children}
            </DialogScrollRegion>
            <footer className="dialog-scroll-footer">{scrollLayout.footer}</footer>
          </>
        ) : (
          children
        )}
      </Panel>
    </OverlayRoot>,
    document.body
  )
}
