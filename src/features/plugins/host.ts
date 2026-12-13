import {invoke} from '@tauri-apps/api/core'
import {emit, listen} from '@tauri-apps/api/event'
import {create} from 'zustand'
import {EVENTS, FILE_CHUNK_BYTES, HOST_API_VERSION, HOST_CONTRACTS, PROTOCOL_VERSIONS, permissionsForCall, validateArgs} from '../../../packages/plugin-sdk/contract.mjs'
import type {BlobUsage, MethodName} from '../../../packages/plugin-sdk/sdk.mjs'
import {inDesktopShell} from '../../services/desktopApi'
import {networkServeCapability} from '../../services/hostCapabilities'
import {isAndroid, isIOS, isMobile, isOHOS} from '../../services/platform'
import {isPluginActive, pluginCapability, readPluginSnapshot, supportsPluginPermission, usePluginStore} from '../../services/pluginRegistry'
import {createExtensionIconTheme, ICON_THEME_CHANGED, useExtensionIconTheme} from '../../services/extensionIconTheme'
import {STANDARD_COMPONENTS} from '../../../packages/plugin-sdk/contract.mjs'
import {entryHandlers} from './entryHandlers'
import {createContentRegistry} from './contentProviders'
import {accountEpoch} from '../../services/accountScope'
import {usePlayerStore} from '../player/playerStore'
import {musicHandlers, playerSnapshot, trackInfo, type Handler} from './music'
import {downloadInfo, libraryHandlers} from './library'
import {audioCaptureAvailable, disconnectedAccountView, ioHandlers} from './io'
import {appearance, createApplicationHandlers, disposeHostedState, reconcileScheduledTasks, suspendScheduledTasks} from './workspace'
import {notificationHandlers} from './notifications'
import {requestSystemNotificationPermission, systemNotificationPermission} from '../../services/systemNotifications'
import {checkCall, failure, PluginCallError, PluginSession, record, requireAction, string, type Call, type Data, type Grant, type PluginManifest} from './context'
import {installExtensionAppearance} from './appearanceRuntime'
import {isPureTheme, themeDeclarations} from './theme'
import {holdSelection, type ExtensionSelection} from './selection'
import {installDownloadEvents} from './downloadEvents'
import {dismissEmbeddedView, forgetEmbeddedView} from './embeddedView'

export type SlotAction = {command: string; args?: unknown}
export type SlotModel = {
  title?: string
  description?: string
  label?: string
  artwork?: string
  status?: string
  message?: string
  action?: SlotAction
  rows?: {id: string; title: string; subtitle?: string; artwork?: string; badge?: {kind: string; label?: string}; action?: SlotAction}[]
  layout?: {maxColumns?: 1 | 2; initialVisibleRows?: number; span?: 'auto' | 'full'}
  retry?: SlotAction
  more?: SlotAction
}

export type InstalledExtension = Pick<import('../../shared/icons').IconOwner, 'digest' | 'iconDocuments'> & {manifest: PluginManifest; grants: Grant[]}
export const useDesktopExtensions = create<{extensions: InstalledExtension[]; slots: Record<string, SlotModel | undefined>; errors: Record<string, string | undefined>; themeBackdrop?: 'app' | 'nowPlaying'; selectedTheme?: {plugin: string; id: string}}>(() => ({extensions: [], slots: {}, errors: {}}))
export const hasExtensionHost = inDesktopShell && (isAndroid || isIOS || isOHOS || !isMobile)
export const slotKey = (plugin: string, slot: string) => `${plugin}:${slot}`

const REQUEST_EVENT = 'bilimusic-extension-request'
const REQUEST_CANCELLED_EVENT = 'bilimusic-extension-request-cancelled'
const STOPPED_EVENT = 'bilimusic-extension-stopped'
const BLOB_CHANGED_EVENT = 'plugin-blob-changed'
const RECOVERED_EVENT = 'bilimusic-extension-recovered'
type IncomingRequest = Omit<Call, 'signal'>
type RequestIdentity = Pick<Call, 'request' | 'instance'>
const sessions = new Map<string, PluginSession>()
const subscriptions = new Map<string, Set<string>>()
const permissionListeners = new Set<string>()
const sequence = new Map<string, number>()
let refreshDownloadEvents = () => {}
let epoch = 0

export const contentProviders = createContentRegistry(invokeExtension, accountEpoch)

export function findPluginSession(instance: string) {
  return sessions.get(instance)
}

export function slotArtwork(plugin: string, ref?: string) {
  if (!ref) return undefined
  const session = [...sessions.values()].find(item => item.manifest.id === plugin)
  try {
    return session?.artworkRequest(ref, {kind: 'slot', id: plugin})
  } catch {
    return undefined
  }
}

export function publishSlot(session: PluginSession, id: string, model: SlotModel | undefined) {
  useDesktopExtensions.setState(state => ({slots: {...state.slots, [slotKey(session.manifest.id, id)]: model}}))
}

function dispose(instance: string) {
  const session = sessions.get(instance)
  if (!session) return
  forgetEmbeddedView(instance)
  session.stop()
  sessions.delete(instance)
  subscriptions.delete(instance)
  pendingStorage.delete(session)
  sequence.delete(instance)
  disposeHostedState(session, ports)
  useDesktopExtensions.setState(state => ({slots: Object.fromEntries(Object.entries(state.slots).filter(([key]) => !key.startsWith(`${session.manifest.id}:`)))}))
}

const platformHandlers: Record<string, Handler> = {
  async 'host.getInfo'(session, call) {
    const snapshot = usePluginStore.getState().snapshot ?? (await readPluginSnapshot())
    session.check()
    checkCall(call)
    const capabilities = await Promise.all(
      session.manifest.permissions.map(async permission => {
        const granted = session.grants.some(grant => grant.name === permission.name)
        const audio = ['audio.current', 'audio.decode'].includes(permission.name)
        const unavailable = permission.name === 'audio.capture' ? !audioCaptureAvailable() : audio && typeof AudioContext !== 'function'
        const systemIssue = permission.name === 'notifications.send' && granted && (await systemNotificationPermission()) !== 'granted' ? ('system_permission_required' as const) : undefined
        return [permission.name, pluginCapability(snapshot, permission, session.manifest, granted, unavailable ? 'implementation_missing' : systemIssue)] as const
      })
    )
    return {
      platform: snapshot.platform,
      appVersion: snapshot.appVersion,
      hostApiVersion: HOST_API_VERSION,
      locale: navigator.language,
      protocols: {...HOST_CONTRACTS, 'standard-ui': PROTOCOL_VERSIONS['standard-ui'], 'standard-navigation': PROTOCOL_VERSIONS['standard-navigation'], ...(handlers['player.playList'] && handlers['player.getQueueEntries'] ? {'player.queue-entries': PROTOCOL_VERSIONS['player.queue-entries']} : {})},
      components: Object.keys(STANDARD_COMPONENTS),
      features: Object.keys(handlers).filter(key => !key.startsWith('$')),
      capabilities: {...Object.fromEntries(capabilities), 'network.serve': networkServeCapability},
      limits: {fileChunkBytes: FILE_CHUNK_BYTES, audioDurationMs: 15000}
    }
  },
  async 'host.requestPermission'(session, call) {
    requireAction(call)
    const name = string(call.args[0], 64)
    const permission = session.manifest.permissions.find(entry => entry.name === name)
    const snapshot = usePluginStore.getState().snapshot
    const platform = snapshot?.platform
    if (!permission || (permission.platforms && (!platform || !permission.platforms.includes(platform)))) return 'denied'
    if (!supportsPluginPermission(snapshot, name, session.manifest)) return 'denied'
    const systemGranted = async () => name !== 'notifications.send' || (await requestSystemNotificationPermission()) === 'granted'
    if (session.grants.some(entry => entry.name === name)) return (await systemGranted()) ? 'granted' : 'denied'
    await invoke('extension_focus_main', {request: call.request})
    checkCall(call)
    const granted = await usePluginStore.getState().grantPermission(session.manifest.id, permission, call.signal)
    return granted && (await systemGranted()) ? 'granted' : 'denied'
  },
  'views.publishSlot'(session, call) {
    const id = string(call.args[0], 64)
    const declared = session.manifest.contributes?.slots?.find(slot => slot.id === id)
    if (!declared) failure('permission_denied', '只能更新本插件声明的内容')
    const model = call.args[1]
    if (model !== null) {
      const data = record(model) as SlotModel
      if ((declared.template === 'rankedList') !== Array.isArray(data.rows)) {
        failure('invalid_argument', '内容与声明的插槽类型不一致')
      }
      for (const row of data.rows ?? []) if (row.artwork) session.artworkSource(row.artwork, undefined)
      if (data.artwork) session.artworkSource(data.artwork, undefined)
      publishSlot(session, id, data)
    } else publishSlot(session, id, undefined)
    return null
  },
  '$subscribe'(session, call) {
    const name = string(call.args[0], 100)
    if (!Object.hasOwn(EVENTS, name)) failure('invalid_argument', '宿主未公开此事件')
    const permission = EVENTS[name]
    if (permission) session.grant(permission)
    const previous = subscriptions.get(session.instance) ?? new Set()
    previous.add(name)
    subscriptions.set(session.instance, previous)
    if (name === 'host.permissionChanged') permissionListeners.add(session.manifest.id)
    if (name === 'downloads.changed') refreshDownloadEvents()
    return null
  },
  '$unsubscribe'(session, call) {
    const name = string(call.args[0], 100)
    subscriptions.get(session.instance)?.delete(name)
    if (name === 'storage.changed') pendingStorage.delete(session)
    if (name === 'host.permissionChanged') permissionListeners.delete(session.manifest.id)
    if (name === 'downloads.changed') refreshDownloadEvents()
    return null
  },
  '$register'(session, call) {
    const [kind, raw] = call.args
    if (kind === 'extension') return applicationHandlers.$registerExtension(session, call)
    const id = string(raw, 64)
    if (kind === 'command' && session.manifest.contributes?.commands?.some(entry => entry.id === id)) return null
    if (kind === 'view' && session.manifest.contributes?.views?.some(entry => entry.id === id)) return null
    failure('permission_denied', '请先在插件清单中声明入口')
  }
}

const ports = {
  send(session: PluginSession, event: string, value: unknown) {
    if (subscriptions.get(session.instance)?.has(event)) {
      const payload = {event, payload: eventValue(session.instance, value)}
      if (event === 'settings.changed' || event === 'storage.changed') {
        return invoke<void>('extension_dispatch', {pluginId: session.manifest.id, kind: 'event', payload, expectedInstance: session.instance}).catch(() => undefined)
      } else {
        void dispatchExtension(session.manifest.id, 'event', payload)
      }
    }
  },
  broadcast: pluginEvent,
  run: invokeExtension,
  contentProviders,
  installed: () => useDesktopExtensions.getState().extensions,
  isInstalled: (id: string) => useDesktopExtensions.getState().extensions.some(item => item.manifest.id === id)
}
type StorageChange = 'write' | 'delete' | 'quota' | 'cleanup' | 'gc' | 'migration'
type StorageBatch = {next?: StorageChange}
const pendingStorage = new WeakMap<PluginSession, StorageBatch>()

// Keep at most one quota read and one pending change per subscriber. Unsubscribing
// invalidates the batch even if the same instance subscribes again immediately.
async function notifyStorageChanged(session: PluginSession, change: StorageChange) {
  if (!subscriptions.get(session.instance)?.has('storage.changed')) return
  const pending = pendingStorage.get(session)
  if (pending) {
    pending.next = change
    return
  }
  const batch: StorageBatch = {next: change}
  pendingStorage.set(session, batch)
  while (batch.next && pendingStorage.get(session) === batch) {
    const kind = batch.next
    batch.next = undefined
    try {
      session.check()
      const usage = await invoke<BlobUsage>('plugin_blob_quota', {id: session.manifest.id})
      session.check()
      if (batch.next || pendingStorage.get(session) !== batch) continue
      await ports.send(session, 'storage.changed', {kind, ...usage})
    } catch {
      // A failed snapshot must not drop a change queued during the read.
    }
  }
  if (pendingStorage.get(session) === batch) pendingStorage.delete(session)
}

/// Tells every running instance of a plugin that its Blob grant or data
/// changed. The settings page calls this after `plugin_blob_grant` and
/// `plugin_blob_clear`; plugins without the subscription cost no query.
export async function notifyPluginBlobChanged(plugin: string, kind: 'quota' | 'cleanup') {
  await Promise.all([...sessions.values()].filter(item => item.manifest.id === plugin).map(session => notifyStorageChanged(session, kind)))
}

export function notifyPluginSettingsChanged(plugin: string, snapshot: unknown) {
  const session = [...sessions.values()].find(item => item.manifest.id === plugin)
  if (!session) return
  try {
    session.check()
    void ports.send(session, 'settings.changed', snapshot)
  } catch (error) {
    if (!(error instanceof PluginCallError)) throw error
  }
}

const applicationHandlers = createApplicationHandlers(ports)
const handlers: Record<string, Handler> = {...musicHandlers, ...libraryHandlers, ...ioHandlers, ...applicationHandlers, ...notificationHandlers, ...platformHandlers, ...entryHandlers(contentProviders)}

function checkPermissions(session: PluginSession, call: Call) {
  // Commits report a rejection per action. Their grants are checked in
  // planAction, before any part of the batch can be applied.
  if (call.method === 'library.commit') return
  const permissions = permissionsForCall(call.method as MethodName, call.args)
  for (const permission of permissions) {
    const snapshot = usePluginStore.getState().snapshot
    const declared = session.manifest.permissions.find(item => item.name === permission)
    const capability = declared && pluginCapability(snapshot, declared, session.manifest, false)
    if (capability && !capability.available && capability.reason !== 'platform_excluded') {
      return failure('unsupported', '当前设备未提供此插件能力')
    }
    session.grant(permission)
  }
}

async function request(call: Call) {
  checkCall(call)
  const handler = Object.hasOwn(handlers, call.method) && handlers[call.method]
  if (!handler) return failure('unsupported', '当前环境未提供此插件接口')
  let session = sessions.get(call.instance)
  if (!session) {
    session = new PluginSession(call.instance, call.manifest, call.grants)
    sessions.set(call.instance, session)
  }
  session.check()
  if (!call.method.startsWith('$')) {
    validateArgs(call.method, call.args)
    checkPermissions(session, call)
  }
  const disconnected = call.method === 'accounts.disconnect' ? disconnectedAccountView(session, call.args[0]) : undefined
  const result = await handler(session, call)
  session.check()
  checkCall(call)
  if (call.method === 'accounts.connect') void ports.send(session, 'accounts.connectionChanged', result)
  if (disconnected) void ports.send(session, 'accounts.connectionChanged', disconnected)
  if (call.method === 'blob.put' || call.method === 'blob.finish') void notifyStorageChanged(session, 'write')
  if (call.method === 'blob.delete') {
    if (result === true) void notifyStorageChanged(session, 'delete')
    return null
  }
  return result ?? null
}

export function executeExtension(plugin: string, action: SlotAction, selection?: ExtensionSelection, trigger: 'menu' | 'shortcut' = 'menu') {
  const command = useDesktopExtensions
    .getState()
    .extensions.find(item => item.manifest.id === plugin)
    ?.manifest.contributes?.commands?.find(item => item.id === action.command)
  if (!command) return Promise.resolve(undefined)
  const selected = selection && holdSelection(plugin, selection)
  return dispatchExtension(plugin, 'command', {id: action.command, args: action.args ?? null, context: {trigger, userInitiated: true, selection: selected?.id}}).finally(() => selected?.release())
}

export function extensionSlotVisibility(plugin: string, slot: string, visible: boolean) {
  const name = 'views.slotVisibilityChanged'
  const bound = [...sessions.values()].find(session => session.manifest.id === plugin)
  if (!visible && !bound) return
  const instance = bound?.instance ?? plugin
  const value = {id: slot, visible}
  void dispatchExtension(plugin, 'event', {event: name, payload: eventValue(instance, value)})
}

function invokeExtension(plugin: string, kind: string, payload: Data, callerRequest?: string) {
  return invoke('extension_dispatch', {pluginId: plugin, kind, payload, callerRequest})
}

async function dispatchExtension(plugin: string, kind: string, payload: Data) {
  try {
    const result = await invokeExtension(plugin, kind, payload)
    if (useDesktopExtensions.getState().errors[plugin]) useDesktopExtensions.setState(state => ({errors: {...state.errors, [plugin]: undefined}}))
    return result
  } catch (error) {
    const details = error && typeof error === 'object' && 'message' in error ? String(error.message) : '插件运行失败'
    useDesktopExtensions.setState(state => ({errors: {...state.errors, [plugin]: details}}))
    return undefined
  }
}

function eventValue(instance: string, value: unknown) {
  const number = (sequence.get(instance) ?? 0) + 1
  sequence.set(instance, number)
  return {sequence: number, atMs: Date.now(), value}
}

export function pluginEvent(name: string, value: (session: PluginSession) => unknown) {
  for (const extension of useDesktopExtensions.getState().extensions) {
    const session = [...sessions.values()].find(item => item.manifest.id === extension.manifest.id)
    if (!session) {
      if (extension.manifest.contributes?.activationEvents?.includes(name)) {
        void dispatchExtension(extension.manifest.id, 'event', {event: name, payload: eventValue(extension.manifest.id, {activated: true})})
      }
      continue
    }
    try {
      session.check()
      if (subscriptions.get(session.instance)?.has(name)) {
        const payload = value(session)
        if (payload !== undefined) void ports.send(session, name, payload)
      }
    } catch (error) {
      if (!(error instanceof PluginCallError)) throw error
    }
  }
}

export function installExtensionHost() {
  if (!hasExtensionHost) return () => undefined
  const physical = ++epoch
  const downloadEvents = installDownloadEvents(
    () => [...subscriptions.values()].some(events => events.has('downloads.changed')),
    (row, removed) => pluginEvent('downloads.changed', session => downloadInfo(session, row, removed))
  )
  refreshDownloadEvents = downloadEvents.refresh
  let appearanceReady = false
  const themes = installExtensionAppearance({
    ready: () => appearanceReady,
    sources: () => useDesktopExtensions.getState().extensions.flatMap(({manifest}) => themeDeclarations(manifest.contributes?.themes).map(theme => ({plugin: manifest.id, version: manifest.version, theme, pure: isPureTheme(manifest)}))),
    isDisabled(plugin) {
      const snapshot = usePluginStore.getState().snapshot
      return Boolean(snapshot && !snapshot.installed.some(row => row.package.id === plugin && row.enabled))
    },
    changed(selectedTheme, themeBackdrop) {
      useDesktopExtensions.setState({selectedTheme, themeBackdrop})
      const value = appearance()
      pluginEvent('workspace.appearanceChanged', () => value)
      void invoke('extension_view_appearance', {appearance: value}).catch(() => undefined)
    }
  })
  const icons = createExtensionIconTheme()
  const stopIconUpdates = useExtensionIconTheme.subscribe((current, previous) => {
    if (!isMobile && current.document !== previous.document) void emit(ICON_THEME_CHANGED).catch(() => undefined)
  })
  let snapshot = 0
  let recoverySnapshot = 0
  let accountChanging = false
  const taskPorts: Parameters<typeof reconcileScheduledTasks>[1] = {
    run: ports.run,
    changed(plugin, event, taskAccount) {
      const name = 'tasks.changed'
      const session = [...sessions.values()].find(item => item.manifest.id === plugin && !item.signal.aborted && subscriptions.get(item.instance)?.has(name))
      if (session) void invokeExtension(plugin, 'event', {event: name, payload: eventValue(session.instance, event), taskAccount}).catch(() => undefined)
    }
  }
  const refresh = () => {
    const current = ++snapshot
    const pluginSnapshot = usePluginStore.getState().snapshot
    const selection = pluginSnapshot?.selectedIconTheme
    const selected = selection && pluginSnapshot.installed.find(row => row.package.id === selection.plugin)
    icons.refresh(selection && selected && isPluginActive(selected) && selected.manifest?.contributes?.iconThemes?.some(theme => theme.id === selection.id) ? {...selection, version: selected.package.version} : undefined)
    void invoke<InstalledExtension[]>('extension_active')
      .then(extensions => {
        if (current !== snapshot || epoch !== physical) return
        const previous = useDesktopExtensions.getState().extensions
        if (!accountChanging) contentProviders.reconcile(extensions)
        useDesktopExtensions.setState({extensions})
        appearanceReady = true
        themes.refresh()
        if (!accountChanging) reconcileScheduledTasks(extensions, taskPorts)
        for (const extension of extensions) {
          const {id, permissions} = extension.manifest
          if (!permissionListeners.has(id)) continue
          const before = previous.find(item => item.manifest.id === id)
          if (!before) continue
          for (const request of permissions) {
            const old = before.grants.find(grant => grant.name === request.name)
            const next = extension.grants.find(grant => grant.name === request.name)
            if (JSON.stringify(old ?? null) === JSON.stringify(next ?? null)) continue
            const currentHost = usePluginStore.getState().snapshot
            const status = {name: request.name, ...pluginCapability(currentHost, request, extension.manifest, Boolean(next))}
            void dispatchExtension(id, 'event', {event: 'host.permissionChanged', payload: eventValue(id, status)})
          }
        }
      })
      .catch(() => undefined)
  }
  const inFlight = new Map<string, {instance: string; controller: AbortController}>()
  const cancelled = new Map<string, string>()
  const stopped = new Set<string>()
  const trim = (keys: Set<string> | Map<string, string>, maximum: number) => {
    const first = keys.keys().next().value
    if (keys.size > maximum && first !== undefined) keys.delete(first)
  }
  const cancel = ({request, instance}: RequestIdentity) => {
    const pending = inFlight.get(request)
    if (pending?.instance === instance) pending.controller.abort()
    else {
      cancelled.set(request, instance)
      trim(cancelled, 64)
    }
  }
  const stopInstance = (instance: string) => {
    stopped.add(instance)
    trim(stopped, 256)
    for (const pending of inFlight.values()) if (pending.instance === instance) pending.controller.abort()
    dispose(instance)
  }
  const listeners = Promise.all([
    listen<RequestIdentity>(REQUEST_CANCELLED_EVENT, ({payload}) => cancel(payload)),
    listen<IncomingRequest>(REQUEST_EVENT, ({payload}) => {
      if (epoch !== physical || stopped.has(payload.instance)) return
      if (cancelled.get(payload.request) === payload.instance) {
        cancelled.delete(payload.request)
        return
      }
      const controller = new AbortController()
      inFlight.set(payload.request, {instance: payload.instance, controller})
      void request({...payload, signal: controller.signal})
        .then(result => {
          if (!controller.signal.aborted) return invoke('extension_complete', {request: payload.request, result})
        })
        .catch(async (error: unknown) => {
          if (controller.signal.aborted) return
          const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'internal'
          const message = error instanceof PluginCallError ? error.message : code === 'rate_limited' ? '服务暂时限制了请求' : '插件操作失败'
          try {
            await invoke('extension_complete', {request: payload.request, error: {code, message}})
          } catch {
            // The plugin instance may already be gone.
          }
        })
        .finally(() => inFlight.delete(payload.request))
    }),
    listen<string>(STOPPED_EVENT, ({payload}) => stopInstance(payload)),
    listen<{plugin: string; kind: 'gc' | 'migration'}>(BLOB_CHANGED_EVENT, ({payload}) => {
      for (const session of sessions.values()) if (session.manifest.id === payload.plugin) void notifyStorageChanged(session, payload.kind)
    }),
    listen<{plugin: string; version: string}>(RECOVERED_EVENT, ({payload}) => {
      const before = usePluginStore.getState().snapshot
      const current = ++recoverySnapshot
      void readPluginSnapshot()
        .then(result => {
          if (epoch !== physical || current !== recoverySnapshot || usePluginStore.getState().snapshot !== before) return
          if (!result.installed.some(item => item.package.id === payload.plugin && item.package.version === payload.version)) return
          const status = before?.status === 'online' && result.status === 'cached' ? 'online' : result.status
          usePluginStore.setState({snapshot: {...result, status}})
        })
        .catch(() => undefined)
    })
  ])
  const unsubscribe = usePluginStore.subscribe((current, previous) => {
    if (current.snapshot !== previous.snapshot) refresh()
  })
  const closeSessions = (reason: 'accountChanged' | 'shutdown') => {
    contentProviders.clear()
    dismissEmbeddedView(false)
    suspendScheduledTasks()
    for (const pending of inFlight.values()) pending.controller.abort()
    for (const id of sessions.keys()) stopInstance(id)
    cancelled.clear()
    void invoke('extension_stop_all', {reason}).catch(() => undefined)
  }
  const account = () => {
    accountChanging = true
    const current = accountEpoch()
    pluginEvent('accounts.sessionChanged', () => ({generation: current}))
    closeSessions('accountChanged')
    refreshDownloadEvents()
  }
  const accountChanged = () => {
    accountChanging = false
    refresh()
  }
  const dataChange = () => {
    pluginEvent('library.changed', () => ({domains: ['library']}))
    pluginEvent('chapters.changed', () => ({}))
  }
  const disposePlayer = usePlayerStore.subscribe((current, previous) => {
    if (current.current?.id !== previous.current?.id) pluginEvent('player.trackChanged', session => (current.current ? trackInfo(session, current.current) : null))
    if (current.status !== previous.status) pluginEvent('player.stateChanged', playerSnapshot)
    if (current.queue !== previous.queue || current.queueId !== previous.queueId || current.occurrences?.revision !== previous.occurrences?.revision) pluginEvent('player.queueChanged', session => ({revision: playerSnapshot(session).queueRevision}))
    if (Math.floor(current.progressSeconds) !== Math.floor(previous.progressSeconds)) pluginEvent('player.positionChanged', () => ({positionMs: Math.round(current.progressSeconds * 1000), durationMs: Math.round(current.durationSeconds * 1000)}))
  })
  const purgePages = () => {
    void invoke('extension_page_acceleration', {purge: true}).catch(() => undefined)
  }
  window.addEventListener('memorypressure', purgePages)
  window.addEventListener('pagehide', purgePages)
  const visibility = () => pluginEvent('workspace.visibilityChanged', () => ({visible: document.visibilityState === 'visible'}))
  document.addEventListener('visibilitychange', visibility)
  const refreshSafeMode = () => {
    contentProviders.clear()
    icons.refresh()
    refresh()
  }
  window.addEventListener('bilimusic-plugin-safe-mode-changed', refreshSafeMode)
  window.addEventListener('bilimusic-account-changing', account)
  window.addEventListener('bilimusic-account-changed', accountChanged)
  window.addEventListener('bilimusic-data-changed', dataChange)
  void listeners.then(refresh)
  return () => {
    if (epoch !== physical) return
    epoch++
    window.removeEventListener('bilimusic-plugin-safe-mode-changed', refreshSafeMode)
    closeSessions('shutdown')
    void listeners.then(items => items.forEach(unlisten => unlisten()))
    unsubscribe()
    disposePlayer()
    stopIconUpdates()
    icons.refresh()
    themes.stop()
    useDesktopExtensions.setState({themeBackdrop: undefined})
    permissionListeners.clear()
    downloadEvents.stop()
    refreshDownloadEvents = () => {}
    window.removeEventListener('memorypressure', purgePages)
    window.removeEventListener('pagehide', purgePages)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('bilimusic-account-changing', account)
    window.removeEventListener('bilimusic-account-changed', accountChanged)
    window.removeEventListener('bilimusic-data-changed', dataChange)
  }
}
