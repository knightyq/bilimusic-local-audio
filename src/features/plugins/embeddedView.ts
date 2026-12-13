import {invoke} from '@tauri-apps/api/core'
import {create} from 'zustand'

type Decoration = {plugin: string; icon: import('../../../packages/plugin-sdk/sdk.mjs').IconReference}
type Presentation = {
  skeleton?: 'list' | 'detail' | 'grid'
  retry?: () => Promise<void>
}
export type EmbeddedExtensionView = Presentation & {
  display?: number
  failed?: boolean
  decoration?: Decoration
  view: string
  instance: string
  title: string
  focusOrigin: HTMLElement | null
  pending?: boolean
  revealed?: boolean
  standard?: () => void
  back?: () => boolean
}

type Attachment = Pick<EmbeddedExtensionView, 'view' | 'instance' | 'title' | 'standard' | 'back'>
export type AttachEmbeddedView = ((view: Attachment) => boolean) & {cancel: () => void}
type EmbeddedViewHandle = Pick<EmbeddedExtensionView, 'instance' | 'view' | 'pending' | 'standard'>

export const useEmbeddedExtensionView = create<{current?: EmbeddedExtensionView}>(() => ({}))
let navigation = 0
let layoutRevision = 0
let retiringView: EmbeddedExtensionView | undefined
let revealedView: string | undefined

const pendingHandle = (revision: number) => `pending:${revision}`

export function beginEmbeddedView(pending?: Presentation & {instance: string; title: string; decoration?: Decoration}) {
  const revision = ++navigation
  const current = useEmbeddedExtensionView.getState().current
  const focusOrigin = current?.focusOrigin ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  const presentation = {skeleton: pending?.skeleton, retry: pending?.retry}
  if (pending && (!current || current.pending)) {
    useEmbeddedExtensionView.setState({current: {...presentation, view: pendingHandle(revision), instance: pending.instance, title: pending.title, decoration: pending.decoration, focusOrigin, pending: true}})
  }
  const attach = (view: Attachment) => {
    if (revision !== navigation) {
      closeNativeView(view)
      return false
    }
    if (retiringView) {
      closeNativeView(retiringView)
      retiringView = undefined
    }
    const previous = useEmbeddedExtensionView.getState().current
    const revealed = view.view === revealedView
    if (revealed) revealedView = undefined
    useEmbeddedExtensionView.setState({current: {...presentation, ...view, decoration: pending?.decoration, focusOrigin, revealed}})
    if (previous && !previous.pending) closeNativeView(previous)
    return true
  }
  attach.cancel = () => {
    if (revision !== navigation) return
    const active = useEmbeddedExtensionView.getState().current
    if (active?.pending && active.view === pendingHandle(revision)) {
      ++navigation
      useEmbeddedExtensionView.setState({current: undefined})
      restoreFocus(active)
    }
  }
  return attach as AttachEmbeddedView
}

export function markEmbeddedViewShown(view: string, revision?: number, instance?: string) {
  const current = useEmbeddedExtensionView.getState().current
  if (revision === undefined && !instance && current?.view !== view) revealedView = view
  if (!current || current.view !== view || current.pending || current.revealed || (instance && current.instance !== instance)) return
  // Resizing the same visible surface must not discard its in-flight frame.
  if (current.display === undefined ? revision !== undefined : !current.display || !revision || revision < current.display || revision > layoutRevision) return
  useEmbeddedExtensionView.setState({current: {...current, revealed: true}})
}

export function expireEmbeddedView(handle: string) {
  const current = useEmbeddedExtensionView.getState().current
  if (!current || current.view !== handle || current.revealed || current.failed || current.standard) return
  const view = pendingHandle(++navigation)
  useEmbeddedExtensionView.setState({current: {...current, view, pending: true, failed: true, display: 0}})
  closeNativeView(current)
}

export function closeNativeView(view: EmbeddedViewHandle) {
  if (view.standard) return view.standard()
  if (!view.pending) void invoke('extension_close_view', {instance: view.instance, view: view.view}).catch(() => undefined)
}

function restoreFocus(view: EmbeddedExtensionView) {
  requestAnimationFrame(() => {
    const origin = view.focusOrigin?.isConnected ? view.focusOrigin : view.focusOrigin?.id ? document.getElementById(view.focusOrigin.id) : null
    if (!useEmbeddedExtensionView.getState().current && origin && !origin.closest('[inert], [hidden]')) {
      origin.focus({preventScroll: true})
    }
  })
}

// Explicit route changes and plugin shutdown bypass child navigation.
export function backEmbeddedView(animate = false) {
  if (!useEmbeddedExtensionView.getState().current?.back?.()) dismissEmbeddedView(true, animate)
}

export function dismissEmbeddedView(focus = true, animate = false) {
  ++navigation
  if (retiringView) {
    closeNativeView(retiringView)
    retiringView = undefined
  }
  const view = useEmbeddedExtensionView.getState().current
  if (!view) return
  if (revealedView === view.view) revealedView = undefined
  if (view.pending) {
    useEmbeddedExtensionView.setState({current: undefined})
    if (focus) restoreFocus(view)
    return
  }
  const transition = !view.standard && animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (transition) retiringView = view
  useEmbeddedExtensionView.setState({current: undefined})
  if (transition) {
    void layoutEmbeddedView(view, null, {motion: 'exit'})
      .catch(() => undefined)
      .finally(() => {
        if (retiringView !== view) return
        retiringView = undefined
        closeNativeView(view)
      })
  } else closeNativeView(view)
  if (focus) restoreFocus(view)
}

export function forgetEmbeddedView(instance: string, id?: string) {
  const current = useEmbeddedExtensionView.getState().current
  if (current?.instance !== instance || (id && current.view !== id)) return
  if (revealedView === current.view) revealedView = undefined
  useEmbeddedExtensionView.setState({current: undefined})
  restoreFocus(current)
}

export function layoutEmbeddedView(view: EmbeddedViewHandle, bounds: {x: number; y: number; width: number; height: number} | null, {focus = false, motion, clipRight}: {focus?: boolean; motion?: 'exit'; clipRight?: number} = {}) {
  if (view.pending || view.standard) return Promise.resolve()
  const revision = ++layoutRevision
  const current = useEmbeddedExtensionView.getState().current
  if (current?.view === view.view && current.instance === view.instance && !current.pending && (!bounds || !current.display)) {
    useEmbeddedExtensionView.setState({current: {...current, display: bounds ? revision : 0, revealed: bounds ? current.revealed : false}})
  }
  return invoke('extension_layout_view', {instance: view.instance, view: view.view, layout: {bounds, focus, motion, clipRight, revision}})
}

export function hideEmbeddedView(view: EmbeddedViewHandle) {
  if (!view.pending && retiringView?.view !== view.view) void layoutEmbeddedView(view, null).catch(() => undefined)
}
