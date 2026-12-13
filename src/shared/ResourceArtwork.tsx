import {useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {artworkQueue, type ArtworkSource} from './artworkQueue'
import type {ReleaseArtwork} from './artworkCache'

type Lease = {owner: string; url: string; release: ReleaseArtwork}
export function ResourceArtwork({source, fallback, className = '', onError}: {readonly source: ArtworkSource; readonly fallback?: ReactNode; readonly className?: string; readonly onError?: () => void}) {
  const ref = useRef<HTMLSpanElement>(null)
  const shown = useRef<Lease | undefined>(undefined)
  const [url, setUrl] = useState<string>()
  useLayoutEffect(
    () => () => {
      shown.current?.release()
      shown.current = undefined
    },
    []
  )
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const owner = JSON.stringify([source.instance, source.plugin, source.identity])
    let stop: (() => void) | undefined
    let visible = false,
      near: boolean | undefined,
      ready = false,
      disposed = false
    function clear() {
      shown.current?.release()
      shown.current = undefined
      setUrl(undefined)
    }
    if (shown.current?.owner !== owner) clear()
    const item = {
      visible: false,
      accept(next: string, release: ReleaseArtwork) {
        if (disposed || source.signal.aborted) {
          release()
          return
        }
        ready = true
        const previous = shown.current
        const lease = {
          owner,
          url: next,
          release: (discard?: boolean) => {
            source.signal.removeEventListener('abort', clear)
            release(discard)
          }
        }
        previous?.release(previous.url !== next)
        shown.current = lease
        source.signal.addEventListener('abort', clear, {once: true})
        setUrl(next)
      },
      failure() {
        if (!disposed) onError?.()
      }
    }
    function update() {
      item.visible = visible
      if (disposed) return
      if (near || visible) {
        if (ready) return
        stop ??= artworkQueue.subscribe(source, item)
      } else if (near === false) {
        ready = false
        clear()
        stop?.()
        stop = undefined
      }
    }
    function cancel() {
      disposed = true
      stop?.()
    }
    if (source.signal.aborted) {
      clear()
      return
    }
    artworkQueue.reuse(source, item)
    const watchers: IntersectionObserver[] = []
    if (typeof IntersectionObserver === 'undefined') {
      visible = true
      update()
    } else {
      watchers.push(
        new IntersectionObserver(([entry]) => {
          visible = entry.isIntersecting
          update()
        })
      )
      watchers.push(
        new IntersectionObserver(
          ([entry]) => {
            near = entry.isIntersecting
            update()
          },
          // Expand around the clipping scroller, not just the outer viewport.
          {root: element.closest('[data-virtual-scroll]'), rootMargin: '240px'}
        )
      )
      for (const watcher of watchers) watcher.observe(element)
    }
    source.signal.addEventListener('abort', cancel, {once: true})
    return () => {
      source.signal.removeEventListener('abort', cancel)
      for (const watcher of watchers) watcher.disconnect()
      cancel()
    }
  }, [source, onError])
  return (
    <span className={`artwork ${className}`} ref={ref}>
      {url ? (
        <img
          key={url}
          alt=""
          src={url}
          onError={() => {
            if (shown.current?.url !== url) return
            shown.current.release(true)
            shown.current = undefined
            setUrl(undefined)
            onError?.()
          }}
        />
      ) : (
        fallback
      )}
    </span>
  )
}
