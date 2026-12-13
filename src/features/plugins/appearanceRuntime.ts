import {invoke} from '@tauri-apps/api/core'
import {subscribeMediaQuery} from '../../shared/subscribeMediaQuery'
import {createExtensionTheme, DEFAULT_EXTENSION_THEME, EXTENSION_THEME_PREFERENCE_KEY, selectExtensionTheme, THEME_SELECTION_EVENT, type ExtensionThemeSelection, type InstalledTheme, type ThemeCandidate, type ThemeDeclaration} from './theme'

declare global {
  interface Window {
    bilimusicRestoreExtensionTheme?: (mode: 'light' | 'dark', plugin?: string, themeId?: string) => true | undefined
  }
}

type Choice = {plugin: string; version: string; theme: ThemeDeclaration; pure?: boolean}
type Ports = {
  sources: () => Choice[]
  ready?: () => boolean
  isDisabled?: (plugin: string) => boolean
  changed: (theme?: {plugin: string; id: string}, backdrop?: 'app' | 'nowPlaying') => void
}
const id = (choice: {plugin: string; version: string; theme: {id: string}}) => `${choice.plugin}:${choice.version}:${choice.theme.id}`

export function installExtensionAppearance({sources, ready = () => true, isDisabled, changed}: Ports) {
  const root = document.documentElement
  const theme = createExtensionTheme(root, document)
  const forcedColors = window.matchMedia('(forced-colors: active)')
  const reducedTransparency = window.matchMedia('(prefers-reduced-transparency: reduce)')
  const moreContrast = window.matchMedia('(prefers-contrast: more)')
  const filters = typeof CSS !== 'undefined' && (CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)'))
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let preference = ''
  try {
    preference = localStorage.getItem(EXTENSION_THEME_PREFERENCE_KEY) ?? ''
  } catch {
    // The current theme can still be changed without storage.
  }
  let [preferredPlugin, preferredId] = preference.split(':')
  let enabled: Map<string, boolean> | undefined
  let applied: ThemeCandidate | undefined
  let request: {key: string} | undefined
  let disposed = false

  function prefer(plugin: string, themeId = '') {
    preferredPlugin = plugin
    preferredId = themeId
    try {
      localStorage.setItem(EXTENSION_THEME_PREFERENCE_KEY, [plugin, themeId].join(':'))
    } catch {
      // Keep the in-memory preference.
    }
  }

  function apply(candidate: ThemeCandidate | undefined, force: boolean) {
    applied = candidate
    const material = filters && root.dataset.layout !== 'large' && !reducedTransparency.matches && !moreContrast.matches && !forcedColors.matches
    if (theme.apply(candidate, forcedColors.matches, material) || force) {
      changed(candidate && {plugin: candidate.plugin, id: candidate.theme.id}, theme.backdropSource)
    }
  }

  function restoreBootPalette(target?: Choice) {
    if (forcedColors.matches) {
      theme.clear()
      return
    }
    const mode = root.dataset.theme === 'light' ? 'light' : 'dark'
    try {
      if (window.bilimusicRestoreExtensionTheme?.(mode, target?.plugin, target?.theme.id)) return
    } catch {
      // Storage can become unavailable between boot and plugin initialization.
    }
    theme.clear()
  }

  function rememberChoices(choices: Choice[], explicit: boolean) {
    const current = new Map(choices.map(item => [item.plugin, Boolean(item.pure)]))
    const previous = enabled
    const added = previous && choices.filter(item => !previous.has(item.plugin))
    const newTheme = added && (added.find(item => item.pure) ?? (preferredPlugin !== DEFAULT_EXTENSION_THEME && !choices.some(item => item.pure) ? added[0] : undefined))
    if (!explicit && newTheme && newTheme.plugin !== preferredPlugin) prefer(newTheme.plugin)
    else if (!explicit && previous?.get(preferredPlugin) && !current.has(preferredPlugin) && isDisabled?.(preferredPlugin)) prefer(DEFAULT_EXTENSION_THEME)
    enabled = current
    if (!preferredPlugin) {
      const initialTheme = choices.find(item => item.pure)
      if (initialTheme) prefer(initialTheme.plugin)
    }
    return current
  }

  function refresh(force = true, explicit = false) {
    if (!ready()) return preferredPlugin === DEFAULT_EXTENSION_THEME ? apply(undefined, force) : restoreBootPalette()
    const choices = sources()
    const current = rememberChoices(choices, explicit)
    if (explicit && preferredPlugin !== DEFAULT_EXTENSION_THEME && !current.has(preferredPlugin)) {
      request = undefined
      return
    }
    const eligible = choices.filter(choice => !preferredPlugin || choice.plugin === preferredPlugin)
    const target = selectExtensionTheme(eligible, preferredPlugin, preferredId)
    if (!target) {
      request = undefined
      apply(undefined, force)
      return
    }

    if (preferredId && preferredId !== target.theme.id) prefer(target.plugin, target.theme.id)
    const key = id(target)
    const appliedKey = applied && id(applied)
    if (appliedKey === key) {
      request = undefined
      apply(applied, force)
      return
    }
    if (applied && !choices.some(choice => id(choice) === appliedKey)) {
      apply(undefined, force)
    }
    if (applied) apply(applied, false)
    else restoreBootPalette(target)
    if (request?.key === key) return

    const currentRequest = {key}
    request = currentRequest
    void loadTheme(target, currentRequest)
  }

  async function loadTheme(target: Choice, currentRequest: {key: string}) {
    try {
      const document = await invoke<InstalledTheme>('extension_theme', {pluginId: target.plugin, version: target.version, themeId: target.theme.id})
      if (disposed || request !== currentRequest) return
      apply(document.id === target.theme.id ? {...target, theme: document} : undefined, true)
    } catch (error) {
      if (request === currentRequest && error && typeof error === 'object' && 'code' in error && error.code === 'not_found') apply(undefined, true)
    } finally {
      if (request === currentRequest) request = undefined
    }
  }

  const observer = new MutationObserver(() => refresh())
  observer.observe(root, {attributes: true, attributeFilter: ['data-theme']})
  const preferences = [forcedColors, reducedTransparency, moreContrast].map(query => subscribeMediaQuery(query, () => refresh()))
  const metricsChanged = () => changed(applied && {plugin: applied.plugin, id: applied.theme.id}, theme.backdropSource)
  const stopReducedMotion = subscribeMediaQuery(reducedMotion, metricsChanged)
  window.addEventListener('bilimusic-text-scale', metricsChanged)
  const choose = (event: Event) => {
    const choice = (event as CustomEvent<ExtensionThemeSelection>).detail
    if (!choice) return
    prefer(choice.plugin, choice.themeId)
    refresh(true, true)
  }
  window.addEventListener(THEME_SELECTION_EVENT, choose)

  return {
    refresh,
    stop() {
      disposed = true
      request = undefined
      observer.disconnect()
      for (const stop of preferences) stop()
      stopReducedMotion()
      window.removeEventListener('bilimusic-text-scale', metricsChanged)
      window.removeEventListener(THEME_SELECTION_EVENT, choose)
      theme.clear()
    }
  }
}
