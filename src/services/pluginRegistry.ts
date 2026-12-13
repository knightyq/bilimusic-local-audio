import {invoke, isTauri} from '@tauri-apps/api/core'
import {create} from 'zustand'
import type {CapabilityReason, Platform, PluginManifest} from '../../packages/plugin-sdk/sdk.mjs'
import {meetsWebViewMinimum} from '../../packages/plugin-sdk/webview.mjs'
import {compareVersions} from '../shared/version'
import type {IconThemeSelection} from './extensionIconTheme'
import {permissionLabels as generatedPermissionLabels} from './permissionLabels.generated'
import {readPluginDisplayIndex} from './pluginMarketDisplay'
import {clearLegacyPluginStorage, legacyPluginStorage} from './pluginPrivateStorage'

export type PluginPlatform = Platform
export type PluginCategory = 'hot-search' | 'recommendation' | 'theme' | 'tool' | 'integration' | 'provider'
export type PluginPermission = 'recommendation-account'
export type PluginGrant = {name: string; scope?: unknown}
export type PluginPermissionRequest = PluginGrant & {required?: boolean; platforms?: PluginPlatform[]}
export type PluginPermissionConsent = {
  name: string
  action: 'install' | 'update' | 'grant'
  permissions: readonly PluginPermissionRequest[]
  finish: (accepted: boolean, omitted?: readonly string[]) => void
}
export type PluginAuthor = {id: string; name: string; description: string; homepage?: string}
type WebViewRequirements = Pick<PluginManifest, 'minWebView'> & {permissions?: (string | PluginPermissionRequest)[]}

function offersStandardPage(requirements?: WebViewRequirements) {
  return (
    requirements?.permissions?.some(permission => {
      if (typeof permission === 'string' || permission.name !== 'views.open') return false
      const scope = permission.scope as {renderers?: unknown} | undefined
      return Array.isArray(scope?.renderers) && scope.renderers.includes('standard')
    }) ?? false
  )
}
export type PluginRelease = WebViewRequirements & {
  version: string
  minAppVersion: string
  platforms: PluginPlatform[]
  permissions: (PluginPermission | PluginPermissionRequest)[]
  changelog: string[]
  size: number
  format?: string
  hostApiVersion?: number
  dependencies?: {id: string; range: string; optional?: boolean; platforms?: PluginPlatform[]}[]
}
export type PluginEntry = {id: string; name: string; description: string; author: string; category: PluginCategory; keywords: string[]; icon?: string; screenshots: string[]; releases: PluginRelease[]}

export type InstalledPlugin = {
  entry: PluginEntry
  package: {id: string; version: string; contribution: {kind: 'executable'}}
  enabled: boolean
  revoked: boolean
  compatible: boolean
  trusted: boolean
  authorityIssue?: 'unavailable' | 'invalid' | 'trustChanged' | 'expired' | 'clockMismatch' | 'dependencyMissing'
  executable?: boolean
  manifest?: PluginManifest | null
  grants?: PluginGrant[]
  previousVersion?: string
  pinned?: boolean
}

type Catalog = {expiresAt: number; authors: PluginAuthor[]; plugins: PluginEntry[]; revoked: {id: string; version: string}[]}
type MarketStatus = 'online' | 'cached' | 'expired' | 'unavailable' | 'unconfigured'
export type PluginSnapshot = {selectedIconTheme?: IconThemeSelection | null; catalog: Catalog | null; status: MarketStatus; installed: InstalledPlugin[]; platform: PluginPlatform; appVersion: string; executableHost?: boolean; executablePermissions?: string[]; webViewVersion?: string; development?: boolean}
type DesktopInstalled = Omit<InstalledPlugin, 'entry' | 'package'> & {id: string; version: string; entry?: PluginEntry}
type NativeSnapshot = PluginSnapshot & {desktopCatalog?: Catalog | null; desktopInstalled?: DesktopInstalled[]}
export type PluginRating = {average: number; count: number}
export type PluginStats = {counts: Record<string, number>; ratings: Record<string, PluginRating>; available: boolean; myRatings: Record<string, number>}

export function isPluginActive(plugin: InstalledPlugin | undefined): boolean {
  return Boolean(plugin?.enabled && plugin.compatible && plugin.trusted && !plugin.revoked && plugin.authorityIssue !== 'dependencyMissing')
}

export function matchingPlugins(catalog: Catalog | null | undefined, query: string, filter: PluginCategory | 'all') {
  const normalized = query.trim().toLowerCase()
  const words = normalized.split(/\s+/).filter(Boolean)
  const compact = normalized.replace(/\s+/g, '')
  return (catalog?.plugins ?? []).filter(entry => {
    if (filter !== 'all' && pluginMarketCategory(entry.category) !== pluginMarketCategory(filter)) return false
    const author = catalog?.authors.find(author => author.id === entry.author)
    const fields = [entry.id, entry.name, entry.description, entry.author, author?.name ?? '', ...entry.keywords].map(value => value.toLowerCase())
    const text = fields.join(' ')
    return words.every(word => text.includes(word)) || fields.some(field => field.replace(/\s+/g, '').includes(compact))
  })
}

export function pluginReleases(snapshot: PluginSnapshot, entry: PluginEntry, installed?: InstalledPlugin) {
  const released = entry.releases.filter(release => !snapshot.catalog?.revoked.some(revocation => revocation.id === entry.id && revocation.version === release.version))
  const latest = released.reduce<PluginRelease | undefined>((best, release) => (!best || compareVersions(release.version, best.version) > 0 ? release : best), undefined)
  function incompatibility(release: PluginRelease) {
    if (!release.platforms.includes(snapshot.platform)) return 'platform' as const
    if (compareVersions(release.minAppVersion, snapshot.appVersion) > 0) return 'appVersion' as const
    if (release.format !== 'bmplugin/1') return 'format' as const
    if (snapshot.executableHost === false) return 'runtime' as const
    if (release.hostApiVersion !== 1 && release.hostApiVersion !== 2) return 'hostApi' as const
    const required = applicablePluginPermissions(release, snapshot.platform).filter(permission => permission.required !== false)
    if (required.some(permission => permission.name === 'views.open') && !offersStandardPage(release) && !meetsWebViewMinimum(snapshot.webViewVersion, release.minWebView?.[snapshot.platform])) return 'webView' as const
    if (required.some(permission => !supportsPluginPermission(snapshot, permission.name, release))) return 'capability' as const
  }
  const compatible = released.filter(release => !incompatibility(release))
  const installable = compatible.reduce<PluginRelease | undefined>((best, release) => (!best || compareVersions(release.version, best.version) > 0 ? release : best), undefined)
  if (!installable || !installed || installed.revoked) {
    return {latest, installable, incompatible: !installable && latest ? incompatibility(latest) : undefined}
  }
  const comparison = compareVersions(installable.version, installed.package.version)
  const available = comparison > 0 || (comparison === 0 && !installed.trusted)
  return {latest, installable: available ? installable : undefined, incompatible: undefined}
}

export function pluginMarketCategory(category: PluginCategory) {
  return category === 'integration' ? 'provider' : category
}

export const pluginMarketCategories: Readonly<Record<ReturnType<typeof pluginMarketCategory>, string>> = {
  theme: '外观',
  recommendation: '推荐',
  'hot-search': '热搜',
  tool: '工具',
  provider: '内容来源'
}
export const pluginPlatformLabels: Readonly<Record<PluginPlatform, string>> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android',
  car: '车机 / TV',
  harmony: '鸿蒙'
}

export type PluginSort = 'recommended' | 'rating' | 'popular'
export type PluginPlatformFilter = PluginPlatform | 'current' | 'all'
export const pluginSortLabels: Readonly<Record<PluginSort, string>> = {recommended: '综合', rating: '高评分', popular: '热门'}

export function marketPlugins(snapshot: PluginSnapshot | undefined, query: string, category: PluginCategory | 'all', platform: PluginPlatformFilter, sort: PluginSort, stats?: PluginStats) {
  const catalog = snapshot?.catalog
  const entries = matchingPlugins(catalog, query, category).filter(entry => {
    if (!snapshot || platform === 'all') return true
    if (platform === 'current') return Boolean(pluginReleases(snapshot, entry).installable)
    return entry.releases.some(release => release.platforms.includes(platform) && !catalog?.revoked.some(row => row.id === entry.id && row.version === release.version))
  })
  if (!stats?.available || sort === 'recommended') return entries
  if (sort === 'popular') return entries.sort((a, b) => (stats.counts[b.id] ?? 0) - (stats.counts[a.id] ?? 0))
  const rating = (id: string) => {
    const value = stats.ratings[id]
    return value?.count > 0 && Number.isFinite(value.average) ? value : {average: 0, count: 0}
  }
  return entries.sort((a, b) => {
    const first = rating(a.id)
    const second = rating(b.id)
    return second.average - first.average || second.count - first.count
  })
}

const absent: PluginSnapshot = {catalog: null, status: 'unavailable', installed: [], platform: 'linux', appVersion: '0.0.0'}
export type PluginInstallPlan = {
  id: string
  snapshotDigest: string
  installRevision: string
  optionalIds: string[]
  skipped: Record<string, string>
  packages: {
    id: string
    name: string
    author: {id: string; name: string; homepage?: string}
    version: string
    digest: string
    required: boolean
    alreadyActive: boolean
    permissions: PluginPermissionRequest[]
  }[]
}
export type InstallPlanConsent = {id: string; target: string; version: string; omitted: string[]; grants: Record<string, PluginGrant[]>}
const updateReadKey = 'bilimusic.plugin-updates.seen.v1'
type PluginUpdates = ReadonlyMap<string, string>

function seenVersions() {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(updateReadKey) || '[]')
    const read = new Map<string, string>()
    if (Array.isArray(stored)) {
      for (const pair of stored) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue
        compareVersions(pair[1], '0.0.0')
        read.set(pair[0], pair[1])
      }
    }
    return read
  } catch {
    return new Map<string, string>()
  }
}

export async function availablePluginUpdates(snapshot: PluginSnapshot, preview = (target: string, version: string) => invoke('plugin_install_plan', {target, version, omitted: []})) {
  const updates = new Map<string, string>()
  if (snapshot.development || !snapshot.catalog || !['online', 'cached'].includes(snapshot.status)) return updates
  for (const current of snapshot.installed) {
    const {id, version} = current.package
    const entry = snapshot.catalog.plugins.find(item => item.id === id)
    if (!entry) continue
    const target = pluginReleases(snapshot, entry, current).installable
    if (!target || compareVersions(target.version, version) <= 0) continue
    if (target.dependencies?.some(edge => !edge.platforms || edge.platforms.includes(snapshot.platform))) {
      try {
        await preview(id, target.version)
      } catch {
        continue
      }
    }
    updates.set(id, target.version)
  }
  return updates
}

function newerThanSeen(seen: PluginUpdates, id: string, version: string) {
  const previous = seen.get(id)
  return previous === undefined || compareVersions(version, previous) > 0
}

export function unreadPluginUpdates(state: Pick<PluginState, 'updates' | 'seen'>) {
  let count = 0
  for (const [id, version] of state.updates) if (newerThanSeen(state.seen, id, version)) count++
  return count
}

export function markPluginUpdatesSeen(displayed: PluginUpdates, pluginId?: string) {
  const {updates, seen} = usePluginStore.getState()
  const next = new Map(seen)
  for (const [id, version] of displayed) {
    if ((!pluginId || id === pluginId) && updates.get(id) === version && newerThanSeen(seen, id, version)) next.set(id, version)
  }
  if (![...next].some(([id, version]) => seen.get(id) !== version)) return
  usePluginStore.setState({seen: next})
  try {
    localStorage.setItem(updateReadKey, JSON.stringify([...next]))
  } catch {
    // Keep the acknowledgement in memory if storage is disabled.
  }
}

type PluginState = {
  updates: PluginUpdates
  seen: PluginUpdates
  snapshot?: PluginSnapshot
  lastUninstalled?: {id: string}
  stats?: PluginStats
  display?: ReturnType<typeof readPluginDisplayIndex>
  busy?: string
  error?: string
  errorSource?: string
  developmentErrors?: Record<string, string | undefined>
  permissionConsent?: PluginPermissionConsent
  refresh: () => Promise<boolean>
  install: (id: string, version: string) => Promise<boolean>
  applyInstallPlan: (consent: InstallPlanConsent) => Promise<boolean>
  setEnabled: (id: string, enabled: boolean, source?: string) => Promise<boolean>
  resetTheme: () => Promise<boolean>
  selectIconTheme: (selection: IconThemeSelection | null) => Promise<boolean>
  uninstall: (id: string, retainPrivate?: boolean) => Promise<boolean>
  grantPermission: (id: string, permission: PluginPermissionRequest, signal?: AbortSignal) => Promise<boolean>
  revokePermission: (id: string, name: string) => Promise<boolean>
  rollback: (id: string, revision: string) => Promise<boolean>
  rate: (id: string, score: number) => Promise<void>
}

let initialRead: Promise<boolean> | undefined
const native = isTauri()
const refreshInterval = 30 * 60_000
let lastRefresh = 0
let displayRequest: Promise<void> | undefined
let lastDisplayRefresh = 0
let statsRequest: Promise<void> | undefined
let ratingRevision = 0

const legacyPermissionLabels: Record<string, string> = {
  'recommendation-account': '读取已登录账号的推荐数据'
}

const permissionLabels: Record<string, string> = {...generatedPermissionLabels, ...legacyPermissionLabels}

export function pluginPermissionLabel(permission: PluginPermission | PluginPermissionRequest) {
  const name = typeof permission === 'string' ? permission : permission.name
  return permissionLabels[name] ?? name
}

function requestPermissionConsent(request: Omit<PluginPermissionConsent, 'finish'>, signal?: AbortSignal) {
  const state = usePluginStore.getState()
  if (state.busy || state.permissionConsent || signal?.aborted) return Promise.resolve(undefined)

  return new Promise<ReadonlySet<string> | undefined>(resolve => {
    const cancel = () => finish(false)
    const pending = {...request, finish}
    function finish(accepted: boolean, omitted: readonly string[] = []) {
      if (usePluginStore.getState().permissionConsent !== pending) return
      signal?.removeEventListener('abort', cancel)
      usePluginStore.setState({permissionConsent: undefined})
      resolve(accepted ? new Set(request.permissions.filter(permission => request.action === 'grant' || permission.required !== false || !omitted.includes(permission.name)).map(permission => permission.name)) : undefined)
    }
    signal?.addEventListener('abort', cancel, {once: true})
    usePluginStore.setState({permissionConsent: pending})
  })
}

// Keep the consent preview aligned with native scope inheritance on upgrade.
function coversPermissionScope(previous: unknown, requested: unknown): boolean {
  if (Array.isArray(requested)) {
    return Array.isArray(previous) && requested.every(value => previous.some(existing => coversPermissionScope(existing, value)))
  }
  if (requested && typeof requested === 'object') {
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return false
    const oldScope = previous as Record<string, unknown>
    const fields = Object.entries(requested)
    return fields.length === Object.keys(oldScope).length && fields.every(([key, value]) => Object.prototype.hasOwnProperty.call(oldScope, key) && coversPermissionScope(oldScope[key], value))
  }
  return previous === requested
}

export function applicablePluginPermissions(release: PluginRelease | undefined, platform: PluginPlatform) {
  return (release?.permissions ?? []).filter((permission): permission is PluginPermissionRequest => typeof permission !== 'string' && (!permission.platforms || permission.platforms.includes(platform)))
}

export function supportsPluginPermission(snapshot: PluginSnapshot | undefined, name: string, requirements?: WebViewRequirements): boolean {
  return !missingPluginCapability(snapshot, name, requirements)
}

function missingPluginCapability(snapshot: PluginSnapshot | undefined, name: string, requirements?: WebViewRequirements): CapabilityReason | undefined {
  if (snapshot?.executableHost === false) return 'implementation_missing'
  if (name === 'views.open' && offersStandardPage(requirements)) return
  if (name === 'views.open' && snapshot && !meetsWebViewMinimum(snapshot.webViewVersion, requirements?.minWebView?.[snapshot.platform])) return 'webview_incompatible'
  if (snapshot?.executablePermissions && !snapshot.executablePermissions.includes(name)) return 'implementation_missing'
}

export function pluginCapability(snapshot: PluginSnapshot | undefined, permission: PluginPermissionRequest, requirements: WebViewRequirements, authorized: boolean, runtimeIssue?: CapabilityReason) {
  const excluded = permission.platforms && (!snapshot || !permission.platforms.includes(snapshot.platform))
  const missing: CapabilityReason | undefined = excluded ? 'platform_excluded' : (missingPluginCapability(snapshot, permission.name, requirements) ?? runtimeIssue)
  if (missing) return {available: false, granted: false, reason: missing}
  return authorized ? {available: true, granted: true} : {available: true, granted: false, reason: 'permission_required' as const}
}

function normalizeSnapshot(input: NativeSnapshot): PluginSnapshot {
  const {desktopCatalog, desktopInstalled, ...snapshot} = input
  snapshot.catalog = desktopCatalog
    ? {
        ...desktopCatalog,
        plugins: desktopCatalog.plugins.flatMap(entry => {
          const releases = entry.releases.filter(release => release.format === 'bmplugin/1')
          return releases.length ? [{...entry, releases}] : []
        })
      }
    : null
  snapshot.installed = []
  if (desktopInstalled?.length) {
    const installed = new Map(snapshot.installed.map(plugin => [plugin.package.id, plugin]))
    for (const row of desktopInstalled) {
      const entry = row.entry ?? installed.get(row.id)?.entry ?? {id: row.id, name: row.id, description: '', author: '', category: 'tool', keywords: [], screenshots: [], releases: []}
      installed.set(row.id, {...row, entry, package: {id: row.id, version: row.version, contribution: {kind: 'executable'}}, executable: true})
    }
    snapshot.installed = [...installed.values()]
  }
  return snapshot
}

export async function readPluginSnapshot(): Promise<PluginSnapshot> {
  return native ? normalizeSnapshot(await invoke<NativeSnapshot>('plugin_snapshot')) : absent
}

function updateStats() {
  if (!native) return Promise.resolve()
  if (usePluginStore.getState().snapshot?.development) return Promise.resolve()
  if (statsRequest) return statsRequest
  const revision = ratingRevision
  statsRequest = invoke<PluginStats>('plugin_market_stats')
    .then(stats => {
      if (revision === ratingRevision) usePluginStore.setState({stats})
    })
    .catch(() => undefined)
    .finally(() => {
      statsRequest = undefined
    })
  return statsRequest
}

function updateDisplay() {
  if (!native || usePluginStore.getState().snapshot?.development || displayRequest || Date.now() - lastDisplayRefresh < refreshInterval) return
  displayRequest = invoke<unknown>('plugin_market_display')
    .then(input => {
      const display = readPluginDisplayIndex(input)
      if (!display) return
      lastDisplayRefresh = Date.now()
      usePluginStore.setState({display})
    })
    .catch(() => undefined)
    .finally(() => {
      displayRequest = undefined
    })
}

async function run(command: string, busy: string, args?: Record<string, unknown>): Promise<boolean> {
  const state = usePluginStore.getState()
  if (state.busy || state.permissionConsent) return false
  if (command === 'plugin_market_refresh') lastRefresh = Date.now()
  usePluginStore.setState({busy, error: undefined, errorSource: undefined})
  try {
    const result = native ? normalizeSnapshot(await invoke<NativeSnapshot>(command, args)) : absent
    const previous = usePluginStore.getState().snapshot
    if (command !== 'plugin_market_refresh' && previous?.status === 'online' && result.status === 'cached') {
      result.status = 'online'
    }
    const id = args?.id
    const uninstalled = command === 'plugin_uninstall' && typeof id === 'string' && !result.installed.some(row => row.package.id === id)
    usePluginStore.setState({snapshot: result, ...(uninstalled && {lastUninstalled: {id}})})
    return true
  } catch (error) {
    const message = typeof error === 'object' && error && 'message' in error && typeof error.message === 'string' ? error.message : '插件操作失败，请重试'
    usePluginStore.setState({error: message, errorSource: busy})
    return false
  } finally {
    usePluginStore.setState({busy: undefined})
  }
}

export function initPluginRegistry() {
  initialRead ??= run('plugin_snapshot', 'initial')
  return initialRead
}

export function installPluginMaintenance() {
  if (!native) return () => undefined
  let stopped = false
  let active = false
  const failed = new Map<string, string>()
  const checkUpdates = async (snapshot?: PluginSnapshot) => {
    if (!snapshot) return
    const updates = await availablePluginUpdates(snapshot)
    if (!stopped && usePluginStore.getState().snapshot === snapshot) usePluginStore.setState({updates})
  }
  const stopUpdates = usePluginStore.subscribe((state, previous) => {
    if (previous.snapshot === state.snapshot) return
    if (state.updates.size) usePluginStore.setState({updates: new Map()})
    void checkUpdates(state.snapshot)
  })
  void checkUpdates(usePluginStore.getState().snapshot)
  let developmentTimer: ReturnType<typeof setInterval> | undefined
  const reloadDevelopment = async () => {
    const state = usePluginStore.getState()
    if (stopped || active || !state.snapshot?.development || state.busy || state.permissionConsent) return
    active = true
    try {
      if (!(await run('plugin_market_refresh', 'development'))) return
      const snapshot = usePluginStore.getState().snapshot
      if (stopped || !snapshot?.development) return
      for (const installed of snapshot.installed) {
        if (!installed.executable || !installed.enabled || !installed.trusted || installed.pinned) continue
        const id = installed.package.id
        const entry = snapshot.catalog?.plugins.find(item => item.id === id)
        const next = entry && pluginReleases(snapshot, entry, installed).installable
        if (next?.format !== 'bmplugin/1' || failed.get(id) === next.version) continue
        // The verified native install stages the candidate and reuses only the approved grants.
        const accepted = await run('plugin_executable_install', id, {id, version: next.version, grants: []})
        const message = usePluginStore.getState().error
        if (!accepted) failed.set(id, next.version)
        usePluginStore.setState(state => ({developmentErrors: {...state.developmentErrors, [id]: accepted ? undefined : (message ?? '候选版本加载失败')}}))
      }
    } finally {
      active = false
    }
  }
  const refreshInstalled = () => {
    if (stopped || document.visibilityState !== 'visible' || Date.now() - lastRefresh < refreshInterval) return
    const {snapshot, busy} = usePluginStore.getState()
    if (!busy && snapshot?.status !== 'unconfigured' && snapshot?.installed.length) {
      void run('plugin_market_refresh', 'refresh')
      void updateStats()
    }
  }
  void initPluginRegistry().then(() => {
    if (stopped) return
    if (usePluginStore.getState().snapshot?.development) {
      void reloadDevelopment()
      developmentTimer = setInterval(() => void reloadDevelopment(), 650)
    } else refreshInstalled()
  })
  const timer = window.setInterval(refreshInstalled, refreshInterval)
  document.addEventListener('visibilitychange', refreshInstalled)
  return () => {
    stopped = true
    stopUpdates()
    clearInterval(developmentTimer)
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', refreshInstalled)
  }
}

export const usePluginStore = create<PluginState>(() => ({
  updates: new Map(),
  seen: seenVersions(),
  async refresh() {
    await initPluginRegistry()
    void updateStats()
    updateDisplay()
    return run('plugin_market_refresh', 'refresh')
  },
  async install(id, version) {
    const snapshot = usePluginStore.getState().snapshot
    const entry = snapshot?.catalog?.plugins.find(plugin => plugin.id === id)
    const release = entry?.releases.find(item => item.version === version)
    if (!entry || !snapshot || release?.format !== 'bmplugin/1') return false
    let grants: PluginGrant[] = []
    if (native) {
      const permissions = applicablePluginPermissions(release, snapshot.platform).filter(permission => supportsPluginPermission(snapshot, permission.name, release))
      const current = snapshot.installed.find(plugin => plugin.package.id === id)
      const priorRelease = current?.executable ? current.entry.releases.find(item => item.version === current.package.version) : undefined
      const priorRequests = new Set(applicablePluginPermissions(priorRelease, snapshot.platform).map(permission => permission.name))
      const priorGrants = new Map(current?.grants?.map(grant => [grant.name, grant]))
      const inherited = new Set(
        permissions
          .filter(permission => {
            const grant = priorGrants.get(permission.name)
            return grant && coversPermissionScope(grant.scope, permission.scope)
          })
          .map(permission => permission.name)
      )
      const changed = permissions.filter(permission => !inherited.has(permission.name) && (permission.required !== false || !current?.executable || priorGrants.has(permission.name) || (priorRelease && !priorRequests.has(permission.name))))
      const approved = changed.length ? await requestPermissionConsent({name: entry.name, action: current ? 'update' : 'install', permissions: changed}) : new Set<string>()
      if (!approved) return false
      grants = permissions.filter(permission => approved.has(permission.name) || inherited.has(permission.name)).map(({name, scope}) => ({name, scope}))
    }
    const installed = await run('plugin_executable_install', id, {id, version, grants, legacyStorage: legacyPluginStorage(id)})
    if (installed) void Promise.resolve(statsRequest).then(updateStats)
    return installed
  },
  async applyInstallPlan(consent) {
    const installed = await run('plugin_apply_install_plan', consent.target, {consent})
    if (installed) void Promise.resolve(statsRequest).then(updateStats)
    return installed
  },
  setEnabled: (id, enabled, source = id) => run('plugin_set_enabled', source, {id, enabled}),
  resetTheme: () => run('plugin_reset_theme', 'theme'),
  selectIconTheme: selection => run('plugin_select_icon_theme', 'icon-theme', {selection}),
  async uninstall(id, retainPrivate = true) {
    const removed = await run('plugin_uninstall', id, {id, retainPrivate})
    if (removed && !retainPrivate) clearLegacyPluginStorage(id)
    return removed
  },
  async grantPermission(id, permission, signal) {
    const {snapshot} = usePluginStore.getState()
    const installed = snapshot?.installed.find(item => item.package.id === id)
    const release = installed?.entry.releases.find(item => item.version === installed.package.version)
    const name = installed?.entry.name ?? id
    if (!native || !supportsPluginPermission(snapshot, permission.name, release) || !(await requestPermissionConsent({name, action: 'grant', permissions: [permission]}, signal)) || signal?.aborted) return false
    return run('plugin_executable_grant', id, {id, grant: {name: permission.name, scope: permission.scope}})
  },
  revokePermission: (id, name) => run('plugin_executable_revoke', id, {id, name}),
  rollback: (id, revision) => run('plugin_executable_rollback', id, {id, revision}),
  async rate(id, score) {
    if (!native || usePluginStore.getState().busy || usePluginStore.getState().permissionConsent) return
    usePluginStore.setState({busy: `rate:${id}`, error: undefined})
    try {
      const rating = await invoke<PluginRating & {score: number}>('plugin_rate', {id, score})
      ratingRevision++
      const stats = usePluginStore.getState().stats
      usePluginStore.setState({
        stats: {available: stats?.available ?? false, counts: stats?.counts ?? {}, ratings: {...stats?.ratings, [id]: rating}, myRatings: {...stats?.myRatings, [id]: rating.score}}
      })
      void Promise.resolve(statsRequest).then(updateStats)
    } catch (error) {
      const message = typeof error === 'object' && error && 'message' in error && typeof error.message === 'string' ? error.message : '评分提交失败，请重试'
      usePluginStore.setState({error: message})
    } finally {
      usePluginStore.setState({busy: undefined})
    }
  }
}))
