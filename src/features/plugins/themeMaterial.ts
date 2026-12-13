import type {ThemeMaterial} from '../../../packages/plugin-sdk/theme.mjs'

function rgb(color: string) {
  return [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16))
}

export function luminance(color: string) {
  const [red, green, blue] = rgb(color)
    .map(value => value / 255)
    .map(channel => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return red * 0.2126 + green * 0.7152 + blue * 0.0722
}

export function opacity(color: string, alpha: number) {
  return `rgba(${rgb(color).join(', ')}, ${alpha})`
}

export function contrast(a: string, b: string) {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((left, right) => right - left)
  return (lighter + 0.05) / (darker + 0.05)
}

export function hexColor(channels: number[]) {
  return '#' + channels.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')
}

export function mix(base: string, backdrop: string, appShade: number) {
  const underlay = rgb(backdrop)
  return hexColor(rgb(base).map((channel, index) => channel * appShade + underlay[index] * (1 - appShade)))
}

type Mode = 'light' | 'dark'
export const defaultShade = 0.82

// Bound contrast against the worst possible image pixel, even for cross-origin
// covers. Calculated on theme changes only, independent of the playing track.
export function resolveMaterial(material: ThemeMaterial | undefined, mode: Mode, base: string, panel: string) {
  const alternate = material?.[mode]
  const layer = <T extends object>(common?: T, override?: T) => (override ? {...common, ...override} : common)
  const background = layer(material?.background, alternate?.background)
  const tokens: Record<string, string> = {}
  const zones: string[] = []
  const surfaces: string[] = []
  const worst = mode === 'dark' ? '#ffffff' : '#000000'
  function safeAlpha(color: string, requested: number) {
    let percent = Math.round(requested * 100)
    while (percent < 100 && contrast(mix(color, worst, percent / 100), worst) < 7) percent++
    const alpha = percent / 100
    surfaces.push(mix(color, worst, alpha))
    return alpha
  }
  let shade = defaultShade
  if (background) {
    const stops = background.shade ?? defaultShade
    const alphas = (typeof stops === 'number' ? [stops, stops, stops] : stops).map(stop => safeAlpha(base, stop))
    shade = alphas[0]
    const blur = background.blur ?? 0
    tokens['--material-veil'] = 'linear-gradient(' + alphas.map(alpha => opacity(base, alpha)).join(', ') + ')'
    tokens['--material-filter'] = 'blur(' + blur + 'px) saturate(' + (background.saturation ?? 1) + ')'
    tokens['--material-bleed'] = -2 * blur + 'px'
    zones.push('background')
  }
  for (const [name, spec, fallback] of [
    ['chrome', layer(material?.chrome, alternate?.chrome), 0.8],
    ['panel', layer(material?.panel, alternate?.panel), 0.86],
    ['overlay', layer(material?.overlay, alternate?.overlay), 0.94]
  ] as const) {
    if (!spec) continue
    zones.push(name)
    tokens['--material-' + name] = opacity(panel, safeAlpha(panel, spec.opacity ?? fallback))
    if (name !== 'panel') tokens['--material-' + name + '-filter'] = 'blur' in spec && spec.blur ? 'blur(' + spec.blur + 'px)' : 'none'
  }
  const source = background ? (background.source ?? 'app') : undefined
  return {tokens, zones: zones.join(' '), surfaces, shade, source}
}

export function legible(color: string, surfaces: string[], monochrome: string, ratio: number) {
  for (let step = 0; step < 20; step++) {
    const candidate = step ? mix(monochrome, color, step / 20) : color
    if (surfaces.every(surface => contrast(candidate, surface) >= ratio)) return candidate
  }
  return monochrome
}
