import {useEffect, useRef} from 'react'
import {invoke} from '@tauri-apps/api/core'
import './playback-cover-wave.css'

const BANDS = 16
const steps = 96
const center = 60
function wave(bands: number[]) {
  let points = ''
  for (let i = 0; i < steps; i++) {
    const angle = i / steps * Math.PI * 2 - Math.PI / 2
    // Mirror the bass-to-treble bands around the circle and leave a quiet baseline.
    const f = Math.min(i, steps - i) / (steps / 2) * (BANDS - 1)
    const band = Math.floor(f), mix = f - band
    const level = (bands[band] ?? 0) * (1 - mix) + (bands[band + 1] ?? 0) * mix
    const radius = 54 + 0.24 * Math.sin(i * Math.PI / 3) + level * (1.7 + 2.6 * Math.sin(i * Math.PI / 6) ** 2)
    points += `${i === 0 ? 'M' : 'L'}${(center + radius * Math.cos(angle)).toFixed(2)},${(center + radius * Math.sin(angle)).toFixed(2)}`
  }
  return points + 'Z'
}
const baseline = wave([])

export function PlaybackCoverWave({active}: {readonly active: boolean}) {
  const path = useRef<SVGPathElement>(null)
  useEffect(() => {
    if (!active || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let live = true
    let timer = 0
    const previous = Array<number>(BANDS).fill(0)
    async function sample() {
      if (!live) return
      if (document.visibilityState === 'visible') {
        try {
          const {bands} = await invoke<{bands: number[]}>('plugin:android-player|control', {action: 'cover-spectrum'})
          if (!live) return
          for (let i = 0; i < BANDS; i++) {
            const value = Math.min(1, Math.max(0, bands[i] ?? 0))
            previous[i] += (value - previous[i]) * (value > previous[i] ? 0.68 : 0.31)
          }
          path.current?.setAttribute('d', wave(previous))
        } catch {
          if (!live) return
          path.current?.setAttribute('d', baseline)
        }
      }
      timer = window.setTimeout(() => void sample(), 48)
    }
    void sample()
    return () => {
      live = false
      window.clearTimeout(timer)
      path.current?.setAttribute('d', baseline)
    }
  }, [active])
  return <svg className="playback-cover-wave" viewBox="0 0 120 120" aria-hidden="true"><path ref={path} d={baseline} /></svg>
}
