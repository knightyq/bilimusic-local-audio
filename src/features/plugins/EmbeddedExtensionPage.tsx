import {childViewport} from '../../shared/viewportRuntime'
import {useLayoutEffect, useRef, useSyncExternalStore, type RefObject} from 'react'
import {hasActiveOverlay, subscribeOverlayPresence} from '../../shared/overlayStack'
import {subscribeMediaQuery} from '../../shared/subscribeMediaQuery'
import {dismissEmbeddedView, expireEmbeddedView, hideEmbeddedView, useEmbeddedExtensionView, layoutEmbeddedView, type EmbeddedExtensionView} from './embeddedView'
import './embedded-view.css'

export function EmbeddedExtensionPage({
  view,
  blocked,
  sidePanel
}: Readonly<{
  view: EmbeddedExtensionView
  blocked: boolean
  sidePanel?: RefObject<HTMLElement | null>
}>) {
  const viewport = useRef<HTMLDivElement>(null)
  const overlayOpen = useSyncExternalStore(subscribeOverlayPresence, () => hasActiveOverlay(sidePanel?.current))
  const hidden = blocked || overlayOpen
  const {instance, view: handle, pending, revealed} = view
  const loading = !view.failed && Boolean(hidden || pending || !revealed)
  useLayoutEffect(() => {
    if (!loading || hidden) return
    const timer = window.setTimeout(() => expireEmbeddedView(handle), 5000)
    return () => window.clearTimeout(timer)
  }, [handle, hidden, loading])
  useLayoutEffect(() => () => hideEmbeddedView({instance, view: handle, pending}), [instance, handle, pending])

  useLayoutEffect(() => {
    const element = viewport.current
    if (!element || pending || hidden) {
      hideEmbeddedView({instance, view: handle, pending})
      return
    }
    let frame = 0
    let last = ''
    let panelMoving = false
    let unsubscribeResolution: (() => void) | undefined
    const panel = sidePanel?.current
    const update = (focus = false) => {
      const rect = childViewport(element.getBoundingClientRect())
      const panelLeft = panel?.getBoundingClientRect().left
      const scale = window.devicePixelRatio || 1
      const x = Math.ceil(rect.left * scale)
      const y = Math.ceil(rect.top * scale)
      const width = Math.floor(rect.right * scale) - x
      const height = Math.floor(rect.bottom * scale) - y
      const bounds = width > 0 && height > 0 ? {x, y, width, height} : null
      const clipRight = panelLeft !== undefined && panelLeft < rect.right ? Math.floor(panelLeft * scale) : undefined
      const signature = bounds ? [x, y, width, height, clipRight].join(',') : ''
      if (!focus && signature === last) return
      last = signature
      void layoutEmbeddedView({instance, view: handle, pending}, bounds, {focus, clipRight}).catch(() => undefined)
    }
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        update()
        if (panelMoving) schedule()
      })
    }
    const trackPanel = (event: TransitionEvent) => {
      if (event.target !== event.currentTarget || event.propertyName !== 'transform') return
      panelMoving = event.type === 'transitionrun'
      schedule()
    }
    const onResolution = () => {
      unsubscribeResolution?.()
      const resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      unsubscribeResolution = subscribeMediaQuery(resolution, onResolution)
      schedule()
    }
    const focus = () => update(true)
    const observer = new ResizeObserver(schedule)
    observer.observe(element)
    if (panel) {
      observer.observe(panel)
      panel.addEventListener('transitionrun', trackPanel)
      panel.addEventListener('transitionend', trackPanel)
      panel.addEventListener('transitioncancel', trackPanel)
    }
    window.addEventListener('resize', schedule)
    window.addEventListener('bilimusic-viewport', schedule)
    window.addEventListener('scroll', schedule, true)
    element.addEventListener('focus', focus)
    onResolution()
    update()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      unsubscribeResolution?.()
      panel?.removeEventListener('transitionrun', trackPanel)
      panel?.removeEventListener('transitionend', trackPanel)
      panel?.removeEventListener('transitioncancel', trackPanel)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('bilimusic-viewport', schedule)
      window.removeEventListener('scroll', schedule, true)
      element.removeEventListener('focus', focus)
    }
  }, [instance, handle, pending, hidden, sidePanel])

  return (
    <div ref={viewport} className="stage-scroll embedded-extension-view" aria-label={view.title} aria-busy={loading || undefined} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : 0}>
      {view.failed && !hidden && (
        <div className="embedded-extension-error" role="alert">
          <p>插件页面未能显示</p>
          {view.retry && (
            <button
              type="button"
              className="ui-btn ui-btn-primary"
              data-focus="extension-retry"
              onClick={() =>
                void view.retry?.().catch(() => {
                  if (useEmbeddedExtensionView.getState().current?.view === handle) dismissEmbeddedView()
                })
              }
            >
              重试
            </button>
          )}
          <button type="button" className="ui-btn" data-focus="extension-close" onClick={() => dismissEmbeddedView()}>
            关闭
          </button>
        </div>
      )}
      {loading && (
        <div className="embedded-extension-skeleton" data-variant={view.skeleton} aria-hidden="true">
          <span className="embedded-extension-skeleton-hero" />
          {[68, 54, 62, 47, 59].map(width => (
            <span className="embedded-extension-skeleton-row" key={width}>
              <span className="embedded-extension-skeleton-art" />
              <span className="embedded-extension-skeleton-lines">
                <span style={{width: `${width}%`}} />
                <span />
              </span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
