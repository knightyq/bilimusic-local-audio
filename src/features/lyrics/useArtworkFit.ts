import {useCallback, useLayoutEffect, useRef, useState, type CSSProperties} from 'react'

export function fitArtwork(width: number, height: number, ratio: number, compact: boolean) {
  if (width <= 0 || height <= 0 || !Number.isFinite(ratio) || ratio <= 0) return undefined
  const fittedWidth = compact ? Math.min(width, height * ratio) : Math.min(width * 0.88, 480, Math.min(height * 0.86, 320) * ratio)
  return {width: fittedWidth, height: fittedWidth / ratio}
}

// Reserve one media stage for both modes, but fit the cover's actual frame to its image.
export function useArtworkFit(src: string | undefined, enabled: boolean, compact: boolean, square = false) {
  const stage = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({width: 0, height: 0})
  const [image, setImage] = useState({src, ratio: 1})
  useLayoutEffect(() => {
    const element = stage.current
    if (!element) return
    const update = (width: number, height: number) => {
      setSize(previous => (Math.abs(previous.width - width) < 0.5 && Math.abs(previous.height - height) < 0.5 ? previous : {width, height}))
    }
    const style = getComputedStyle(element)
    update(element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom))
    const observer = new ResizeObserver(([{contentRect}]) => update(contentRect.width, contentRect.height))
    observer.observe(element)
    return () => observer.disconnect()
  }, [enabled, src])
  const ratio = !square && image.src === src ? image.ratio : 1
  const fit = enabled ? fitArtwork(size.width, size.height, ratio, compact) : undefined
  const onRatio = useCallback((ratio: number) => setImage({src, ratio}), [src])
  return {stage, onRatio, style: fit ? ({...fit, flexShrink: 0} as CSSProperties) : undefined}
}
