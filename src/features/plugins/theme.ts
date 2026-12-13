import {contrast, defaultShade, hexColor, legible, luminance, mix, opacity, resolveMaterial} from './themeMaterial'
import {THEME_ASSET_SLOTS, THEME_LIMITS, validateThemeDocument, validThemeAsset, type ThemeDocument, type ThemePalette} from '../../../packages/plugin-sdk/theme.mjs'

export type InstalledTheme = {id: string; document: unknown; assets: Record<string, string>}
export type ThemeCandidate = {plugin: string; version: string; theme: InstalledTheme}
export type ThemeDeclaration = {id: string; title: string; entry: string}
export type ExtensionThemeSelection = {plugin: string; themeId: string}
const bootSnapshotKey = 'bilimusic-extension-theme-boot'
const appBackdrop = '--extension-theme-app-backdrop'
const appCanvasColor = '--extension-theme-app-color'
const appBackground = '--extension-theme-backgrounds-app'
export const EXTENSION_THEME_PREFERENCE_KEY = 'bilimusic-extension-theme'
export const DEFAULT_EXTENSION_THEME = 'default'
export const THEME_SELECTION_EVENT = 'bilimusic-extension-theme-selected'
type Mode = 'light' | 'dark'
type FontSlot = (typeof THEME_ASSET_SLOTS.fonts)[number]

const defaults = {
  light: {background: '#f2f5fa', surface: '#ffffff', surfaceRaised: '#edf2f8', textPrimary: '#233346', textMuted: '#5d7084', accent: '#087d91', danger: '#ba4334', warning: '#825d1e', success: '#29734f'},
  dark: {background: '#071019', surface: '#0b1721', surfaceRaised: '#10202c', textPrimary: '#e9f0f5', textMuted: '#a1afba', accent: '#51dbea', danger: '#ff7358', warning: '#e5b761', success: '#83d6a7'}
} as const

const variables: Record<keyof ThemePalette, string> = {
  background: '--base',
  surface: '--panel',
  surfaceRaised: '--panel-raised',
  textPrimary: '--ink',
  textMuted: '--muted',
  border: '--line',
  accent: '--cyan',
  accentForeground: '--extension-theme-accent-text',
  selection: '--extension-theme-selection',
  focus: '--extension-theme-focus',
  danger: '--extension-theme-danger',
  warning: '--extension-theme-warning',
  success: '--extension-theme-success'
}

export function themePalette(palette: ThemePalette = {}, mode: Mode, materialSurfaces: string[] = []) {
  const fallback = defaults[mode]
  const surface = (key: 'background' | 'surface' | 'surfaceRaised') => {
    const input = palette[key]
    return input && (mode === 'dark' ? luminance(input) <= 0.12 : luminance(input) >= 0.62) ? input : fallback[key]
  }
  const background = surface('background')
  const panel = surface('surface')
  const raised = surface('surfaceRaised')
  const surfaces = [background, panel, raised]
  const monochrome = mode === 'dark' ? '#ffffff' : '#000000'
  const readable = (input: string | undefined, alternative: string, ratio: number) => {
    if (materialSurfaces.length) return legible(input ?? alternative, [...surfaces, ...materialSurfaces], monochrome, ratio)
    return [input, alternative, monochrome].find(candidate => candidate && surfaces.every(surface => contrast(candidate, surface) >= ratio)) ?? monochrome
  }
  const textPrimary = readable(palette.textPrimary, fallback.textPrimary, 4.5)
  const accent = readable(palette.accent, fallback.accent, 4.5)
  const accentForeground = palette.accentForeground && contrast(palette.accentForeground, accent) >= 4.5 ? palette.accentForeground : contrast('#ffffff', accent) >= 4.5 ? '#ffffff' : '#000000'
  return {
    background,
    surface: panel,
    surfaceRaised: raised,
    textPrimary,
    accent,
    accentForeground,
    textMuted: readable(palette.textMuted, fallback.textMuted, 4.5),
    border: palette.border ?? opacity(textPrimary, 0.15),
    selection: palette.selection && contrast(textPrimary, palette.selection) >= 4.5 ? palette.selection : opacity(textPrimary, 0.1),
    focus: readable(palette.focus, accent, 3),
    danger: readable(palette.danger, fallback.danger, 4.5),
    warning: readable(palette.warning, fallback.warning, 4.5),
    success: readable(palette.success, fallback.success, 4.5)
  }
}

function paletteTokens(declaration: ThemeDocument, mode: Mode, enabled = false) {
  const initial = themePalette(declaration[mode], mode)
  const material = resolveMaterial(enabled ? declaration.material : undefined, mode, initial.background, initial.surface)
  const palette = material.surfaces.length ? themePalette(declaration[mode], mode, material.surfaces) : initial
  const appShade = material.shade
  const tokens: Record<string, string> = {
    ...Object.fromEntries(Object.entries(palette).map(([name, value]) => [variables[name as keyof ThemePalette], value])),
    '--extension-theme-app-shade': appShade === 1 ? palette.background : opacity(palette.background, appShade),
    '--extension-theme-player-shade': opacity(palette.surface, 0.84),
    '--extension-theme-lyrics-shade': opacity(palette.background, 0.88)
  }
  return {tokens, material}
}

function saveBootTheme(candidate?: ThemeCandidate, declaration?: ThemeDocument, backdrop?: string, enabled = false) {
  try {
    if (candidate && declaration) {
      localStorage.setItem(bootSnapshotKey, JSON.stringify({v: 1, plugin: candidate.plugin, themeId: candidate.theme.id, appBackdrop: backdrop, light: paletteTokens(declaration, 'light', enabled).tokens, dark: paletteTokens(declaration, 'dark', enabled).tokens}))
    } else {
      localStorage.removeItem(bootSnapshotKey)
    }
  } catch {
    // Theme application also works with storage disabled.
  }
}

export function selectExtensionTheme<T extends {plugin: string; theme: {id: string}}>(candidates: T[], preferred?: string, themeId?: string) {
  return candidates.find(candidate => candidate.plugin === preferred && candidate.theme.id === themeId) ?? candidates.find(candidate => candidate.plugin === preferred) ?? candidates[0]
}

export function themeDeclarations(input: ThemeDeclaration[] | undefined) {
  if (!Array.isArray(input)) return []
  return input.filter(theme => typeof theme?.id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(theme.id) && typeof theme.title === 'string' && theme.title.length <= 120)
}

export function isPureTheme(manifest: {entry: string | null; contributes?: {themes?: ThemeDeclaration[]}}) {
  return manifest.entry === null && Object.keys(manifest.contributes ?? {}).length === 1 && Boolean(manifest.contributes?.themes?.length)
}

export function requestExtensionTheme(choice?: ExtensionThemeSelection) {
  window.dispatchEvent(new CustomEvent(THEME_SELECTION_EVENT, {detail: choice ?? {plugin: DEFAULT_EXTENSION_THEME, themeId: ''}}))
}

function decodeAsset(raw: unknown, maximum: number) {
  if (typeof raw !== 'string' || raw.length > Math.ceil(maximum / 3) * 4 || raw.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(raw)) return
  try {
    return Uint8Array.from(atob(raw), letter => letter.charCodeAt(0))
  } catch {
    return undefined
  }
}

function sampleAppBackground(document: Document, source: string) {
  return new Promise<{backdrop?: string} | undefined>(resolve => {
    const image = document.createElement('img')
    image.onerror = () => resolve(undefined)
    image.onload = () => {
      const size = 16
      try {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = size
        const context = canvas.getContext('2d')
        if (context) {
          context.drawImage(image, 0, 0, size, size)
          const {data} = context.getImageData(0, 0, size, size)
          const channels = [0, 0, 0]
          let weight = 0
          for (let index = 0; index < data.length; index += 4) {
            const alpha = data[index + 3]
            weight += alpha
            for (let channel = 0; channel < 3; channel++) channels[channel] += data[index + channel] * alpha
          }
          if (weight) return resolve({backdrop: hexColor(channels.map(sum => sum / weight))})
        }
      } catch {
        // A browser can block canvas reads even when the image is usable.
      }
      resolve({})
    }
    image.src = source
  })
}

export function createExtensionTheme(root: HTMLElement, document: Document) {
  const paletteKeys = new Set(Object.keys(paletteTokens({}, 'dark').tokens))
  const appProperties = [appBackdrop, appCanvasColor, appBackground]
  const properties = new Set<string>()
  const samples = new WeakMap<InstalledTheme, ReturnType<typeof sampleAppBackground>>()
  const themeColor = (color: string) => document.querySelector?.('meta[name="theme-color"]')?.setAttribute('content', color)
  const typefaces = new Map<FontSlot, FontFace>()
  let current = ''
  let revision = 0
  let shade = defaultShade
  let backdropSource: 'app' | 'nowPlaying' | undefined

  function set(name: string, value: string) {
    root.style.setProperty(name, value)
    properties.add(name)
  }

  function clear(preservePalette = false) {
    revision++
    if (root.dataset.extensionTheme) for (const key of [...paletteKeys, ...appProperties]) properties.add(key)
    for (const property of properties) {
      if (preservePalette && (paletteKeys.has(property) || appProperties.includes(property))) continue
      root.style.removeProperty(property)
      properties.delete(property)
    }
    for (const face of typefaces.values()) document.fonts.delete(face)
    typefaces.clear()
    backdropSource = undefined
    delete root.dataset.themeMaterial
    delete root.dataset.extensionThemeIcons
    backgroundSlots(preservePalette && hasAppBackground() ? ['app'] : [])
    delete root.dataset.extensionThemeFonts
    if (!preservePalette) {
      delete root.dataset.extensionTheme
      themeColor(root.dataset.theme === 'light' ? '#f4f6fa' : '#071019')
    }
    current = ''
  }

  function hasAppBackground() {
    return Boolean(root.dataset.extensionThemeBackgrounds?.split(' ').includes('app'))
  }

  function backgroundSlots(slots: string[]) {
    if (slots.length) root.dataset.extensionThemeBackgrounds = slots.join(' ')
    else delete root.dataset.extensionThemeBackgrounds
  }

  function setAppBackground(source: string | undefined, base: string, backdrop?: string) {
    const slots = root.dataset.extensionThemeBackgrounds?.split(' ').filter(slot => slot !== 'app') ?? []
    if (source) {
      set(appBackground, `url("${source}")`)
      slots.push('app')
    } else {
      root.style.removeProperty(appBackground)
      properties.delete(appBackground)
    }
    backgroundSlots(slots)
    if (backdrop) {
      set(appBackdrop, backdrop)
      const color = mix(base, backdrop, shade)
      set(appCanvasColor, color)
      themeColor(color)
    } else {
      for (const property of [appBackdrop, appCanvasColor]) {
        root.style.removeProperty(property)
        properties.delete(property)
      }
      themeColor(base)
    }
  }

  function apply(candidate: ThemeCandidate | undefined, highContrast: boolean, allowMaterial = false) {
    const mode = root.dataset.theme === 'light' ? 'light' : 'dark'
    const key = candidate ? `${candidate.plugin}:${candidate.version}:${candidate.theme.id}:${mode}:${highContrast}:${allowMaterial}` : ''
    if (candidate && current === key) return false
    const hadTheme = Boolean(current || root.dataset.extensionTheme)
    if (!candidate) {
      clear()
      saveBootTheme()
      return hadTheme
    }
    const {theme} = candidate
    let declaration: ThemeDocument
    try {
      declaration = validateThemeDocument(theme.document)
    } catch {
      clear()
      saveBootTheme()
      return hadTheme
    }
    const preservePalette = !highContrast && root.dataset.extensionTheme === candidate.plugin
    clear(preservePalette)
    current = key
    const {tokens: palette, material} = paletteTokens(declaration, mode, allowMaterial)
    shade = material.shade
    const base = palette['--base'] ?? defaults[mode].background
    if (!highContrast) {
      root.dataset.extensionTheme = candidate.plugin
      backdropSource = material.source
      if (material.zones) root.dataset.themeMaterial = material.zones
      for (const [name, value] of Object.entries({...palette, ...material.tokens})) set(name, value)
      if (!preservePalette) themeColor(base)
      applyAssets(theme, declaration)
    }

    applyAppBackground(candidate, declaration, base, highContrast, allowMaterial)
    return true
  }

  function applyAppBackground(candidate: ThemeCandidate, declaration: ThemeDocument, base: string, highContrast: boolean, allowMaterial: boolean) {
    const {theme} = candidate
    const path = declaration.backgrounds?.app
    const raw = path && theme.assets[path]
    const source = validThemeAsset('backgrounds', decodeAsset(raw, THEME_LIMITS.backgrounds)) ? `data:image/png;base64,${raw}` : undefined
    const finish = (image: string | undefined, backdrop?: string) => {
      if (!highContrast) setAppBackground(image, base, backdrop)
      saveBootTheme(candidate, declaration, backdrop, allowMaterial)
    }
    if (!source || typeof Image === 'undefined') {
      finish(source)
      return
    }
    let sample = samples.get(theme)
    if (!sample) {
      sample = sampleAppBackground(document, source)
      samples.set(theme, sample)
    }
    const expected = revision
    void sample.then(result => {
      if (revision !== expected) return undefined
      return finish(result ? source : undefined, result?.backdrop)
    })
  }

  function applyAssets(theme: InstalledTheme, declaration: ThemeDocument) {
    const backgrounds = {...declaration.backgrounds}
    delete backgrounds.app
    const resources = {backgrounds, icons: declaration.icons}
    const loaded = {backgrounds: hasAppBackground() ? ['app'] : [], icons: [] as string[]}
    for (const kind of ['backgrounds', 'icons'] as const) {
      for (const [slot, path] of Object.entries(resources[kind] ?? {})) {
        const base64 = theme.assets[path]
        if (validThemeAsset(kind, decodeAsset(base64, THEME_LIMITS[kind]))) {
          set(`--extension-theme-${kind}-${slot}`, `url("data:image/png;base64,${base64}")`)
          loaded[kind].push(slot)
        }
      }
    }
    if (loaded.icons.length) root.dataset.extensionThemeIcons = loaded.icons.join(' ')
    backgroundSlots(loaded.backgrounds)
    const resolvedFonts: string[] = []
    for (const slot of THEME_ASSET_SLOTS.fonts) {
      const path = declaration.fonts?.[slot]
      const bytes = path && decodeAsset(theme.assets[path], THEME_LIMITS.fonts)
      if (!validThemeAsset('fonts', bytes) || typeof FontFace === 'undefined') continue
      const family = `BiliMusicExtension-${slot}`
      try {
        const face = new FontFace(family, bytes)
        typefaces.set(slot, face)
        void face.load().then(
          () => {
            if (typefaces.get(slot) !== face) return
            document.fonts.add(face)
            set(`--extension-theme-font-${slot}`, `"${family}"`)
            resolvedFonts.push(slot)
            root.dataset.extensionThemeFonts = resolvedFonts.join(' ')
          },
          () => undefined
        )
      } catch {
        // Platform font validation can reject otherwise well-formed resources.
      }
    }
  }
  return {
    apply,
    clear,
    get backdropSource() {
      return backdropSource
    }
  }
}

export function extensionAppearance(root: HTMLElement) {
  const style = getComputedStyle(root)
  const aliases: Record<string, string> = {
    '--background': '--base',
    '--surface': '--panel',
    '--surface-raised': '--panel-raised',
    '--text': '--ink',
    '--muted': '--muted',
    '--line': '--line',
    '--accent': '--cyan',
    '--accent-foreground': '--extension-theme-accent-text',
    '--selection': '--extension-theme-selection',
    '--focus': '--extension-theme-focus',
    '--danger': '--extension-theme-danger',
    '--warning': '--extension-theme-warning',
    '--success': '--extension-theme-success',
    '--font-body': '--type-body',
    '--font-control': '--type-control',
    '--text-scale': '--text-scale',
    '--space-xs': '--space-xs',
    '--space-sm': '--space-sm',
    '--space-md': '--space-md',
    '--space-lg': '--space-lg',
    '--radius-control': '--radius-control',
    '--radius-panel': '--radius-panel',
    '--control-height': '--control-height',
    '--motion-feedback': '--motion-feedback',
    '--motion-panel': '--motion-panel'
  }
  return Object.fromEntries(
    Object.entries(aliases).flatMap(([key, property]) => {
      const value = style.getPropertyValue(property).trim()
      return value && value.length <= 128 ? [[key, value]] : []
    })
  )
}
