import {OverlayRoot} from '../../shared/Frames'
import {useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {isLargeScreen, isMobile} from '../../services/platform'
import {useTabletWidth} from '../../shared/useCompactLayout'
import {useModalFocus} from '../../shared/useModalFocus'
import {subscribeMediaQuery} from '../../shared/subscribeMediaQuery'
import {useOverlayDismiss} from '../../shared/useOverlayDismiss'
import {usePanelReveal} from '../../shared/usePanelReveal'
import {useVerticalDismiss} from '../../shared/useVerticalDismiss'

const mobileQuery = '(max-width: 960px)'
function subscribeToLayout(listener: () => void) {
  return subscribeMediaQuery(window.matchMedia(mobileQuery), listener)
}
const isMobileLayout = () => window.matchMedia(mobileQuery).matches

export function CommentsSurface({
  children,
  open,
  previewOpen,
  onClose,
  onBackFromThread,
  onBackFromComposer,
  video,
  chapterEditor
}: {
  readonly children: ReactNode
  readonly open: boolean
  readonly previewOpen: boolean
  readonly onClose: () => void
  readonly onBackFromThread?: () => void
  readonly onBackFromComposer?: () => void
  readonly video?: HTMLElement | null
  readonly chapterEditor?: boolean
}) {
  const compact = useSyncExternalStore(subscribeToLayout, isMobileLayout)
  const tablet = useTabletWidth() && isMobile && !isLargeScreen
  const mobile = compact || tablet
  const [expanded, setExpanded] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const layer = useRef<HTMLDivElement>(null)
  const shift = useRef(0)
  useLayoutEffect(() => {
    if (!mobile || tablet || !panel.current) return
    const sheet = panel.current
    const update = () => {
      const overlay = sheet.parentElement?.getBoundingClientRect()
      const height = overlay?.height ?? window.innerHeight
      const videoBottom = video ? video.getBoundingClientRect().bottom - (overlay?.top ?? 0) : 0
      const collapsed = video ? Math.max(180, height - videoBottom) : Math.min(680, height * 0.74)
      shift.current = Math.max(0, height - collapsed)
      const value = `${collapsed}px`
      if (sheet.style.getPropertyValue('--comments-collapsed-height') !== value) {
        sheet.style.setProperty('--comments-collapsed-height', value)
      }
    }
    update()
    const observer = new ResizeObserver(update)
    if (sheet.parentElement) observer.observe(sheet.parentElement)
    if (video) observer.observe(video)
    window.addEventListener('resize', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [mobile, tablet, video])
  const forceExpanded = tablet || Boolean(onBackFromThread)
  const back = () => {
    if (onBackFromComposer) onBackFromComposer()
    else if (onBackFromThread) onBackFromThread()
    else if (!tablet && expanded) setExpanded(false)
    else onClose()
  }
  const drag = useVerticalDismiss(panel, open && mobile, back, {
    expand: tablet ? undefined : () => setExpanded(true),
    upLimit: () => (expanded || forceExpanded ? 0 : shift.current),
    tap: tablet
      ? back
      : () => {
          if (!forceExpanded) setExpanded(value => !value)
        }
  })
  useOverlayDismiss(layer, open && mobile, back, true)
  useOverlayDismiss(panel, open && !mobile, back)
  usePanelReveal(layer, open && mobile)
  usePanelReveal(panel, open && !mobile)
  useModalFocus(layer, mobile && open, panel)

  if (!mobile)
    return (
      <aside ref={panel} className="comments-panel" inert={!open || previewOpen} aria-label="歌曲评论">
        {children}
      </aside>
    )

  return createPortal(
    <OverlayRoot
      mode="comments"
      ref={layer}
      inert={!open || previewOpen}
      className="comments-sheet-overlay"
      role="presentation"
      data-open={open || undefined}
      data-tablet={tablet || undefined}
      data-video={video && !expanded && !forceExpanded ? true : undefined}
      onClick={event => {
        if (event.target === event.currentTarget) back()
      }}
    >
      <section
        ref={panel}
        className={`comments-panel comments-sheet${expanded || forceExpanded ? ' expanded' : ''} mobile-comments`}
        data-chapter-editor={chapterEditor || undefined}
        role="dialog"
        aria-modal="true"
        aria-label="歌曲评论"
        tabIndex={-1}
        onFocusCapture={event => {
          if (!tablet && !chapterEditor && event.target instanceof HTMLElement && event.target.matches('input,textarea,[contenteditable="true"]')) setExpanded(true)
        }}
      >
        <button className="comments-sheet-handle" type="button" aria-label={tablet ? '返回' : expanded ? '收起评论面板' : '展开评论面板'} aria-expanded={tablet ? undefined : expanded} {...drag}>
          <span />
        </button>
        {children}
      </section>
    </OverlayRoot>,
    document.body
  )
}
