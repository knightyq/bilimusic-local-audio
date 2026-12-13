import {useEffect, useRef} from 'react'
import {invoke} from '@tauri-apps/api/core'
import './playback-cover-wave.css'

const BANDS = 16
const SECTOR_STEPS = 6
const STEPS = BANDS * SECTOR_STEPS
const RAYS_PER_STEP = 3
const RAY_COUNT = STEPS * RAYS_PER_STEP
const CENTER = 60
// The SVG is 116% as wide as the cover; begin each ray at the disc edge.
const DISC_RADIUS = CENTER / 1.16
const DOTS = 10
const DOT_INTERVAL_MS = 135
const RAY_GROUP_SIZE = RAY_COUNT / 3
const LONG_RAYS_PER_GROUP = 6
const MEDIUM_RAYS_PER_GROUP = 23
const RAY_LENGTH_SCALE = 2 / 3
const MIN_SPECTRUM_REACH = 0.85
const MAX_SPECTRUM_REACH = 38

function direction(i: number, count: number) {
  const angle = (i / count) * Math.PI * 2 - Math.PI / 2
  return {x: Math.cos(angle), y: Math.sin(angle)}
}

const directions = Array.from({length: STEPS}, (_, i) => direction(i, STEPS))
const raysAroundDisc = Array.from({length: RAY_COUNT}, (_, i) => {
  const axis = direction(i, RAY_COUNT)
  const step = Math.floor(i / RAYS_PER_STEP)
  const blend = (i % RAYS_PER_STEP) / RAYS_PER_STEP
  // Each 96-ray group has 6 long, 23 medium and 67 short rays.
  // 17 is coprime with 96, so each group uses every slot once.
  const slot = (i * 17 + Math.floor(i / RAY_GROUP_SIZE) * 11) % RAY_GROUP_SIZE
  const spread = (i * 0.618033988749895) % 1
  const minimum = 0.48 + 0.9 * spread
  const medium = slot < LONG_RAYS_PER_GROUP + MEDIUM_RAYS_PER_GROUP ? 0.17 + 0.3 * spread : 0
  const stretch = slot < LONG_RAYS_PER_GROUP ? 0.8 + 0.2 * spread : medium
  return {axis, step, blend, minimum, stretch, start: `M${point(axis, DISC_RADIUS)}L`}
})

function ring(bands: number[]) {
  return directions.map((_, i) => {
    // Mirror the bass-to-treble bands around the circle and leave a quiet baseline.
    const f = (Math.min(i, STEPS - i) / (STEPS / 2)) * (BANDS - 1)
    const band = Math.floor(f), mix = f - band
    const level = (bands[band] ?? 0) * (1 - mix) + (bands[band + 1] ?? 0) * mix
    const radius = 54 + 0.24 * Math.sin(i * Math.PI / 3) + level * (1.7 + 2.6 * Math.sin(i * Math.PI / 6) ** 2)
    return {level, radius}
  })
}

function point({x, y}: {x: number; y: number}, radius: number) {
  return `${(CENTER + radius * x).toFixed(2)},${(CENTER + radius * y).toFixed(2)}`
}

function outline(points: ReturnType<typeof ring>) {
  return points.map(({radius}, i) => `${i === 0 ? 'M' : 'L'}${point(directions[i], radius)}`).join('') + 'Z'
}

function radialSpace(svg: SVGSVGElement, view: Element) {
  const box = svg.getBoundingClientRect()
  const viewport = view.getBoundingClientRect()
  const xCenter = box.left + box.width / 2
  const yCenter = box.top + box.height / 2
  const scale = Math.min(box.width, box.height) / (CENTER * 2)
  // Cap individual rays at the player boundary, without shortening those facing open space.
  return raysAroundDisc.map(({axis: {x, y}}) => {
    const horizontal = (x < 0 ? xCenter - viewport.left : viewport.right - xCenter) - 4
    const vertical = (y < 0 ? yCenter - viewport.top : viewport.bottom - yCenter) - 4
    const limit = Math.min(horizontal / Math.max(0.001, Math.abs(x)), vertical / Math.max(0.001, Math.abs(y)))
    return scale > 0 ? Math.max(DISC_RADIUS, limit / scale) : Infinity
  })
}

function radiation(points: ReturnType<typeof ring>, limits: number[]) {
  if (!points.some(({level}) => level >= 0.04)) return ''
  let lines = ''
  for (let i = 0; i < RAY_COUNT; i++) {
    const {axis, step, blend, minimum, stretch, start} = raysAroundDisc[i]
    const left = points[step], right = points[(step + 1) % STEPS]
    const level = left.level + (right.level - left.level) * blend
    const radius = left.radius + (right.radius - left.radius) * blend
    const room = (limits[i] ?? Infinity) - radius
    if (room <= 0) continue
    const strength = (0.25 + 0.75 * level) * Math.min(1, level * 5)
    const spectrumReach = MIN_SPECTRUM_REACH + (MAX_SPECTRUM_REACH - MIN_SPECTRUM_REACH) * strength
    // Scale the full edge-to-tip length; the segment up to the wave stays fixed.
    const inner = radius - DISC_RADIUS
    const maxReach = Math.max(minimum, (inner + spectrumReach) * RAY_LENGTH_SCALE - inner)
    const reach = (minimum + (maxReach - minimum) * stretch) * Math.min(1, room / (MAX_SPECTRUM_REACH * RAY_LENGTH_SCALE))
    lines += start + point(axis, radius + reach)
  }
  return lines
}

const baseline = outline(ring([]))
type Particle = {start: number; lifetime: number; direction: number; radius: number; distance: number}

function particleLayer(group: SVGGElement) {
  // Reuse a fixed pool; the animation never adds DOM nodes while music plays.
  const dots = [...group.querySelectorAll('circle')]
  const particles = Array<Particle | undefined>(dots.length).fill(undefined)
  let nextSector = 0
  let nextLaunch = 0
  let frame = 0
  let lastDraw = 0

  function clear() {
    window.cancelAnimationFrame(frame)
    frame = 0
    for (let i = 0; i < dots.length; i++) {
      if (particles[i]) dots[i].setAttribute('opacity', '0')
      particles[i] = undefined
    }
    nextSector = 0
    nextLaunch = 0
  }

  function draw(now: number) {
    frame = 0
    // Limit particle drawing to roughly 30 updates per second.
    if (now - lastDraw < 32) {
      frame = window.requestAnimationFrame(draw)
      return
    }
    lastDraw = now
    let moving = false
    for (let i = 0; i < dots.length; i++) {
      const p = particles[i]
      if (!p) continue
      const life = Math.max(0, (now - p.start) / p.lifetime)
      if (life >= 1) {
        dots[i].setAttribute('opacity', '0')
        particles[i] = undefined
        continue
      }
      const {x, y} = directions[p.direction]
      const radius = p.radius + p.distance * life
      dots[i].setAttribute('cx', (CENTER + x * radius).toFixed(2))
      dots[i].setAttribute('cy', (CENTER + y * radius).toFixed(2))
      dots[i].setAttribute('opacity', (0.92 * Math.min(1, (1 - life) / 0.64)).toFixed(2))
      moving = true
    }
    if (moving) frame = window.requestAnimationFrame(draw)
  }

  function emit(points: ReturnType<typeof ring>, limits: number[]) {
    const now = performance.now()
    if (now < nextLaunch) return
    const slot = particles.indexOf(undefined)
    if (slot === -1) return
    // Space out launches so longer flight times do not crowd the ring.
    // Alternate across the ring and keep each dot on its initial heading.
    for (let i = 0; i < BANDS; i++) {
      const direction = nextSector * SECTOR_STEPS + SECTOR_STEPS / 2
      nextSector = (nextSector + 7) % BANDS
      const {level, radius} = points[direction]
      const room = (limits[direction * RAYS_PER_STEP] ?? Infinity) - radius
      const distance = (19 + 9 * level) * Math.min(1, room / 28)
      if (level < 0.12 || distance < 5) continue
      nextLaunch = now + DOT_INTERVAL_MS
      dots[slot].setAttribute('r', (0.42 + 0.72 * Math.random()).toFixed(2))
      particles[slot] = {start: now, lifetime: 900 + 180 * level, direction, radius, distance}
      if (!frame) frame = window.requestAnimationFrame(draw)
      break
    }
  }

  return {clear, emit}
}

export function PlaybackCoverWave({active}: {readonly active: boolean}) {
  const path = useRef<SVGPathElement>(null)
  const rays = useRef<SVGPathElement>(null)
  const dots = useRef<SVGGElement>(null)
  useEffect(() => {
    const line = path.current, radial = rays.current, group = dots.current
    const svg = group?.ownerSVGElement
    if (!active || !line || !radial || !group || !svg) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const particles = particleLayer(group)
    let live = true
    let revision = 0
    let timer = 0
    const previous = Array<number>(BANDS).fill(0)
    const view = svg.closest('.lyrics-view')
    let limits = view ? radialSpace(svg, view) : []
    const observer = view ? new ResizeObserver(() => { limits = radialSpace(svg, view) }) : undefined
    observer?.observe(svg)
    if (view) observer?.observe(view)
    const canAnimate = () => !motion.matches && document.visibilityState === 'visible'
    function reset() {
      previous.fill(0)
      line?.setAttribute('d', baseline)
      radial?.removeAttribute('d')
      particles.clear()
    }
    async function sample() {
      if (!live || !canAnimate()) return
      const version = revision
      try {
        const {bands} = await invoke<{bands: number[]}>('plugin:android-player|control', {action: 'cover-spectrum'})
        if (!live || version !== revision) return
        for (let i = 0; i < BANDS; i++) {
          const value = Number.isFinite(bands[i]) ? Math.min(1, Math.max(0, bands[i])) : 0
          previous[i] += (value - previous[i]) * (value > previous[i] ? 0.68 : 0.31)
        }
        const points = ring(previous)
        line?.setAttribute('d', outline(points))
        radial?.setAttribute('d', radiation(points, limits))
        particles.emit(points, limits)
      } catch {
        if (!live || version !== revision) return
        reset()
      }
      timer = window.setTimeout(() => void sample(), 48)
    }
    function restart() {
      revision++
      window.clearTimeout(timer)
      reset()
      void sample()
    }
    document.addEventListener('visibilitychange', restart)
    motion.addEventListener?.('change', restart)
    void sample()
    return () => {
      live = false
      observer?.disconnect()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', restart)
      motion.removeEventListener?.('change', restart)
      reset()
    }
  }, [active])
  return (
    <svg className="playback-cover-wave" viewBox="0 0 120 120" aria-hidden="true">
      <path ref={rays} className="playback-cover-rays" />
      <path ref={path} d={baseline} />
      <g ref={dots} className="playback-cover-particles">
        {Array.from({length: DOTS}, (_, i) => <circle key={i} opacity="0" />)}
      </g>
    </svg>
  )
}
