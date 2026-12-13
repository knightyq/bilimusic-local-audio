import {invoke} from '@tauri-apps/api/core'
import {create} from 'zustand'
import type {Provider, SettingsSnapshot, SettingsUpdate} from '../../../packages/plugin-sdk/sdk.mjs'
import {listPlaylists, type Playlist} from '../../services/desktopApi'
import {accountEpoch} from '../../services/accountScope'
import {isLargeScreen, isMobile} from '../../services/platform'
import type {RecommendationSource} from '../../domain/recommendation'
import {artworkThumbnail} from '../../shared/artworkThumbnail'
import {dispatchBack} from '../../shared/overlayStack'
import {requireRandomUuid} from '../../shared/randomUuid'
import {MUSIC_LIMITS} from '../../../packages/plugin-sdk/contract.mjs'
import {artworkScope, checkCall, failure, confirm, integer, list, page, record, requireAction, string, type Call, type Data, type Grant, type PluginManifest, type PluginSession} from './context'
import {musicHandlers, queueNextFromWorkspace, type Handler} from './music'
import {libraryHandlers, playlistInfo, pluginPlaylistTracks} from './library'
import {extensionAppearance} from './theme'
import {createTaskScheduler} from './tasks'
import {openStandard, findStandard, discardStandard} from './standardPages'
import {beginEmbeddedView, closeNativeView, forgetEmbeddedView, markEmbeddedViewShown, useEmbeddedExtensionView} from './embeddedView'

type Prompt = {token: string; plugin: string; kind: string; title: string; detail: string; options?: Data; finish: (value: unknown) => void}
type Progress = {token: string; plugin: string; title: string; detail: string; completed?: number; total?: number}
type Notice = {token: string; plugin: string; severity: string; message: string; command?: string}
type Sampling = {plugin: string; detail: string; stop: () => void}
type ToolsState = {prompt?: Prompt; sampling?: Sampling; progress: Progress[]; notices: Notice[]}
export const useExtensionTools = create<ToolsState>(() => ({progress: [], notices: []}))

export function showAudioSampling(plugin: string, detail: string, stop: () => void) {
  if (useExtensionTools.getState().sampling) failure('busy', '已有插件正在采样')
  const sampling = {plugin, detail, stop}
  useExtensionTools.setState({sampling})
  return () => {
    if (useExtensionTools.getState().sampling === sampling) useExtensionTools.setState({sampling: undefined})
  }
}

export const EXTENSION_NAVIGATION = 'bilimusic-extension-navigation'
type Ports = {
  send: (session: PluginSession, event: string, payload: unknown) => void
  broadcast: (event: string, payload: (session: PluginSession) => unknown) => void
  run: (id: string, kind: string, payload: Data, callerRequest?: string) => Promise<unknown>
  contentProviders: typeof import('./host').contentProviders
  installed: () => {manifest: PluginManifest; grants: Grant[]}[]
  isInstalled: (id: string) => boolean
}
const taskScheduler = createTaskScheduler({
  account: () => invoke('extension_task_scope'),
  epoch: accountEpoch,
  read: key => localStorage.getItem(key),
  write: (key, value) => localStorage.setItem(key, value)
})
type Provision = {contract: string; version: number}
const providers = new Map<PluginSession, Map<string, Provision>>()
const diagnostics = new WeakMap<PluginSession, Data[]>()

export function appearance() {
  const root = document.documentElement
  const mode = root.dataset.theme === 'dark' ? 'dark' : 'light'
  return {theme: root.dataset.extensionTheme ?? mode, mode, reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches, variables: extensionAppearance(root)}
}

export function disposeHostedState(session: PluginSession, ports: Ports) {
  discardStandard(session)
  const plugin = session.manifest.id
  const removed = providers.get(session)
  providers.delete(session)
  for (const contract of new Set([...(removed?.values() ?? [])].map(entry => entry.contract))) providerChanged(ports, plugin, contract)
  const {prompt, sampling} = useExtensionTools.getState()
  if (prompt?.plugin === plugin) prompt.finish(null)
  if (sampling?.plugin === plugin) sampling.stop()
  useExtensionTools.setState(state => ({
    progress: state.progress.filter(item => item.plugin !== plugin),
    notices: state.notices.filter(item => item.plugin !== plugin)
  }))
}

async function prompt(session: PluginSession, call: Call, data: Data) {
  session.check()
  await invoke('extension_focus_main', {request: call.request})
  checkCall(call)
  const old = useExtensionTools.getState().prompt
  if (old) failure('conflict', '请先结束当前插件对话框')
  const token = requireRandomUuid()
  return new Promise<unknown>(resolve => {
    const cancel = () => finish(null)
    const unsubscribe = session.onStop(cancel)
    call.signal.addEventListener('abort', cancel, {once: true})
    function finish(value: unknown) {
      unsubscribe()
      call.signal.removeEventListener('abort', cancel)
      if (useExtensionTools.getState().prompt?.token === token) useExtensionTools.setState({prompt: undefined})
      resolve(value)
    }
    useExtensionTools.setState({prompt: {token, plugin: session.manifest.id, kind: string(data.kind), title: string(data.title), detail: typeof data.detail === 'string' ? data.detail : '', options: data.options ? record(data.options) : undefined, finish}})
  })
}

export const requestServiceSecret = (session: PluginSession, call: Call, title: string, detail: string) => prompt(session, call, {kind: 'secret', title, detail})

export async function requestPluginFiles(session: PluginSession, call: Call, extensions: string[], multiple: boolean) {
  const files = (await prompt(session, call, {kind: 'files', title: '选择文件', options: {accept: extensions.map(extension => `.${extension}`).join(','), multiple}})) as File[] | null
  session.check()
  checkCall(call)
  if (!files?.length) failure('user_cancelled', '已取消文件操作')
  return files
}

export async function requestNeteaseLogin(session: PluginSession, call: Call) {
  requireAction(call)
  const source = (await prompt(session, call, {kind: 'netease-login', title: '添加网易云音乐推荐源'})) as RecommendationSource | null
  checkCall(call)
  session.check()
  if (!source) failure('user_cancelled', '已取消网易云登录')
  return source
}

function values<T>(key: string, fallback: T): T {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    return (stored ?? fallback) as T
  } catch {
    return fallback
  }
}

function settingKey(plugin: string) {
  return `bilimusic.plugin.settings:${plugin}`
}

function declaredCommand(session: PluginSession, input: unknown) {
  const id = string(input, 64)
  if (!session.manifest.contributes?.commands?.some(command => command.id === id)) failure('not_found', '插件清单中没有此命令')
  return id
}

export function reconcileScheduledTasks(extensions: {manifest: PluginManifest; grants: Grant[]}[], callbacks: Parameters<typeof taskScheduler.reconcile>[1]) {
  taskScheduler.reconcile(extensions, callbacks)
}

export function suspendScheduledTasks() {
  taskScheduler.suspend()
}

async function taskOwner(session: PluginSession, call: Call) {
  await taskScheduler.ready()
  checkCall(call)
  session.grant('tasks.background')
  return session.manifest.id
}

function accessList(session: PluginSession, permission: string, key: string, value: unknown) {
  const {scope} = session.grant(permission)
  const restriction = scope && record(scope)[key]
  if (restriction && !list(restriction).includes(value)) failure('permission_denied', '超出授权的范围')
}

function hostContent(contract: string) {
  return contract === 'bilimusic.content.browse' || contract === 'bilimusic.content.resolve'
}

function visibleProviders(session: PluginSession, contract: string, ports: Ports): Provider[] {
  accessList(session, 'extensions.call', 'contracts', contract)
  if (hostContent(contract)) return []
  const declaration = session.grant('extensions.call').scope
  const allowed = declaration && record(declaration).providers
  const allowedProvider = (provider: string) => provider !== session.manifest.id && (!allowed || list(allowed).includes(provider))
  const declared = ports.installed().flatMap(({manifest, grants}) => {
    if (!allowedProvider(manifest.id) || !providesContract(grants, contract)) return []
    return (manifest.contributes?.providers ?? []).filter(entry => entry.contract === contract).map(entry => ({provider: manifest.id, ...entry}))
  })
  const legacy = [...providers].flatMap(([owner, entries]) => {
    const provider = owner.manifest.id
    if (owner.manifest.hostApiVersion === 2 || !ports.isInstalled(provider) || owner.signal.aborted || !allowedProvider(provider)) return []
    return [...entries.values()].filter(entry => entry.contract === contract).map(entry => ({provider, ...entry}))
  })
  return [...declared, ...legacy]
}

export function providesContract(grants: Grant[], contract: string) {
  return grants.some(grant => grant.name === 'extensions.provide' && grant.scope && Array.isArray((grant.scope as Data).contracts) && ((grant.scope as Data).contracts as unknown[]).includes(contract))
}

function providerChanged(ports: Ports, provider: string, contract: string) {
  ports.broadcast('extensions.providersChanged', session => {
    accessList(session, 'extensions.call', 'providers', provider)
    return {contract, providers: visibleProviders(session, contract, ports)}
  })
}

function bytesData(value: unknown) {
  const data = record(value)
  const mime = string(data.mime, 32)
  const bytes = string(record(data.bytes).$bytes, 1_048_576)
  const header = atob(bytes.slice(0, 24))
  if (!((mime === 'image/png' && header.startsWith('\x89PNG\r\n\x1a\n')) || (mime === 'image/jpeg' && header.startsWith('\xff\xd8\xff')) || (mime === 'image/webp' && header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP'))) failure('invalid_argument', '图片格式不符合声明')
  return `data:${mime};base64,${bytes}`
}

function openContent(session: PluginSession, id: string, initial: unknown, ports: Ports) {
  const provider = session.manifest.contributes?.providers?.find(item => item.id === id && item.contract === 'bilimusic.content.browse')
  if (!provider) failure('not_found', '插件未声明该页面')
  const data = initial == null ? {} : record(initial)
  if (Object.keys(data).some(key => key !== 'directory' && key !== 'ranked') || (data.ranked !== undefined && typeof data.ranked !== 'boolean')) failure('invalid_argument', '目录参数无效')
  const directory = data.directory === undefined ? id : string(data.directory)
  return openStandard(session, {id, title: provider.title, directory, ranked: data.ranked === true}, {manifest: session.manifest}, ports.contentProviders, undefined)
}
export function createApplicationHandlers(ports: Ports): Record<string, Handler> {
  const handlers: Record<string, Handler> = {
    'workspace.getAppearance': appearance,
    async 'downloads.request'(session, call) {
      requireAction(call)
      const target = record(record(call.args[0]).target)
      if (target.tracks) return libraryHandlers['downloads.request'](session, call)

      const resolved = record(await musicHandlers['catalog.resolve'](session, {...call, args: [{source: target.video}]}))
      const choices = list(resolved.tracks, 5000).map(item => {
        const track = record(item)
        return {value: string(track.ref), label: string(track.title, 2048)}
      })
      if (!choices.length) failure('not_found', '未找到可下载的视频分 P')
      const all = '$allParts'
      const selected =
        choices.length === 1
          ? choices[0].value
          : await prompt(session, call, {
              kind: 'select',
              title: '选择要下载的分 P',
              options: {items: [...(choices.length <= MUSIC_LIMITS.downloads ? [{value: all, label: '全部分 P'}] : []), ...choices]}
            })
      if (!selected) failure('user_cancelled', '已取消下载')
      const tracks = selected === all && choices.length <= MUSIC_LIMITS.downloads ? choices.map(item => item.value) : choices.filter(item => item.value === selected).map(item => item.value)
      if (!tracks.length) failure('invalid_argument', '请选择该视频中的分 P')
      return libraryHandlers['downloads.request'](session, {...call, args: [{target: {tracks}}]})
    },
    async 'workspace.open'(session, call) {
      requireAction(call)
      const target = record(call.args[0])
      if (target.kind === 'settings') {
        if (target.section !== 'account') failure('unsupported', '该设置页无法由插件打开')
        window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'account'}}))
        return
      }
      if (target.kind === 'external') {
        const url = new URL(string(target.url, 8192))
        if (url.protocol !== 'https:' || url.username || url.password) failure('permission_denied', '只能打开已授权的 HTTPS 网站')
        accessList(session, 'workspace.external', 'origins', url.origin)
        await confirm(session, call, `打开 ${url.origin}`)
        return invoke('extension_open_external', {url: url.href})
      }
      if (target.kind === 'video') {
        const source = record(target.source)
        const id = string(source.videoId, 32)
        if (!/^BV[a-zA-Z0-9]{10}$/.test(id)) failure('invalid_argument', '视频编号无效')
        window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'search', query: id}}))
        return
      }
      const detail =
        target.kind === 'track'
          ? {kind: 'search', query: session.read<{source: {bvid: string}}>('track', target.track).source.bvid}
          : target.kind === 'playlist'
            ? {kind: 'playlist', id: session.read<Playlist>('playlist', target.playlist).id}
            : target.kind === 'collection'
              ? {kind: 'collection', collection: session.read('collection', target.collection)}
              : {kind: 'search', query: string(target.query)}
      window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail}))
    },
    async 'workspace.showActions'(session, call) {
      requireAction(call)
      const input = record(call.args[0])
      const targets = record(input.target)
      const names: Record<string, string> = {open: '打开视频', openCollection: '打开合集', play: '播放', queue: '下一首播放', playlist: '添加到歌单', bookmark: '收藏合集', download: '下载'}
      const actions = (input.actions ? list(input.actions, 7) : ['open']).filter(action => {
        if (action === 'open') return true
        if (action === 'openCollection' || action === 'bookmark') return targets.kind === 'video' || targets.kind === 'collection'
        return targets.kind === 'track' || targets.kind === 'video'
      })
      if (!actions.length) failure('unsupported', '这个内容没有可用的操作')
      const selection = await prompt(session, call, {kind: 'select', title: '选择操作', options: {items: actions.map(action => ({value: action, label: names[String(action)]}))}})
      if (!selection) failure('user_cancelled', '操作已取消')
      if (selection === 'open') {
        await handlers['workspace.open'](session, {...call, args: [targets]})
        return {action: selection}
      }
      if (selection === 'download' && targets.kind === 'video') {
        session.grant('downloads.request')
        const result = await handlers['downloads.request'](session, {...call, args: [{target: {video: targets.source}}]})
        return {action: selection, result}
      }
      let collection = targets.collection
      let track = targets.track
      if (targets.kind === 'video') {
        session.grant('catalog.search')
        const resolved = (await musicHandlers['catalog.resolve'](session, {...call, args: [{source: targets.source}]})) as {tracks: {ref: string; title: string}[]; collection?: {ref: string}}
        const parts = resolved.tracks
        collection = resolved.collection?.ref
        if (selection !== 'bookmark' && selection !== 'openCollection') {
          track = parts.length === 1 ? parts[0].ref : await prompt(session, call, {kind: 'select', title: '选择视频分 P', options: {items: parts.map(part => ({value: part.ref, label: part.title}))}})
        }
      }
      if (selection === 'openCollection') {
        if (!collection) failure('not_found', '此视频没有关联的合集')
        await handlers['workspace.open'](session, {...call, args: [{kind: 'collection', collection}]})
        return {action: selection}
      }
      if (selection === 'bookmark') {
        if (!collection) failure('not_found', '此视频没有关联的合集')
        const result = await libraryHandlers['library.commit'](session, {...call, args: [{operationId: requireRandomUuid(), actions: [{kind: 'collection.bookmark', target: collection, enabled: true}]}]})
        return {action: selection, result}
      }
      if (!track) failure('user_cancelled', '未选择曲目')
      if (selection === 'play') await musicHandlers['player.run'](session, {...call, args: [{kind: 'play', tracks: [track], collection}]})
      if (selection === 'queue') {
        const state = musicHandlers['player.getState'](session, call) as {queueRevision: string}
        await queueNextFromWorkspace(session, call, track, state.queueRevision)
      }
      if (selection === 'playlist') {
        const playlist = (await handlers['library.choosePlaylist'](session, {...call, args: [{title: '选择添加到的歌单'}]})) as {ref: string; revision: string} | null
        if (!playlist) failure('user_cancelled', '未选择歌单')
        const result = await libraryHandlers['library.commit'](session, {...call, args: [{operationId: requireRandomUuid(), actions: [{kind: 'playlist.add', playlist: playlist.ref, revision: playlist.revision, tracks: [track]}]}]})
        return {action: selection, result}
      }
      if (selection === 'download') {
        session.grant('downloads.request')
        const result = await libraryHandlers['downloads.request'](session, {...call, args: [{target: {tracks: [track]}}]})
        return {action: selection, result}
      }
      return {action: selection}
    },
    'workspace.notify'(session, call) {
      const input = record(call.args[0])
      const item = {token: requireRandomUuid(), plugin: session.manifest.id, severity: string(input.severity), message: string(input.message, 1024), command: input.command ? declaredCommand(session, input.command) : undefined}
      useExtensionTools.setState(state => ({notices: [...state.notices.slice(-3), item]}))
      const timer = setTimeout(() => {
        detach()
        useExtensionTools.setState(state => ({notices: state.notices.filter(value => value !== item)}))
      }, 6000)
      const detach = session.onStop(() => clearTimeout(timer))
    },
    async 'workspace.prompt'(session, call) {
      requireAction(call)
      const input = record(call.args[0])
      if (input.kind !== 'progress') return prompt(session, call, input)
      const value = {token: requireRandomUuid(), plugin: session.manifest.id, title: string(input.title), detail: typeof input.detail === 'string' ? input.detail : ''}
      useExtensionTools.setState(state => ({progress: [...state.progress.filter(item => item.plugin !== value.plugin), value]}))
      return session.handle('progress', value.token)
    },
    'workspace.updateProgress'(session, call) {
      const token = session.read<string>('progress', call.args[0])
      const update = record(call.args[1])
      useExtensionTools.setState(state => ({
        progress: state.progress.flatMap(item => {
          if (item.token !== token) return [item]
          if (update.done) return []
          return [{...item, detail: typeof update.message === 'string' ? update.message : item.detail, completed: update.completed as number | undefined, total: update.total as number | undefined}]
        })
      }))
      if (update.done) session.release(call.args[0])
    },
    async 'settings.read'(session, call) {
      return invoke<SettingsSnapshot>('plugin_settings', {plugin: session.manifest.id, request: call.request})
    },
    'settings.get'(session, call) {
      if (session.manifest.hostApiVersion !== 1) failure('unsupported', '请使用 settings.read')
      const saved = values<Data>(settingKey(session.manifest.id), {})
      const keys = call.args[0] ? list(call.args[0], 200) : undefined
      return Object.fromEntries((session.manifest.contributes?.settings ?? []).filter(item => !keys || keys.includes(item.id)).map(item => [item.id, Object.hasOwn(saved, item.id) ? saved[item.id] : item.default]))
    },
    async 'settings.update'(session, call) {
      if (session.manifest.hostApiVersion === 2) {
        const snapshot = await invoke<SettingsSnapshot>('plugin_settings', {
          plugin: session.manifest.id,
          request: call.request,
          update: call.args[0] as SettingsUpdate
        })
        checkCall(call)
        session.check()
        ports.send(session, 'settings.changed', snapshot)
        window.dispatchEvent(new CustomEvent('bilimusic-plugin-settings-changed', {detail: session.manifest.id}))
        return snapshot
      }
      const data = record(call.args[0])
      for (const [key, value] of Object.entries(data)) {
        const setting = session.manifest.contributes?.settings?.find(item => item.id === key)
        if (!setting || (setting.type === 'enum' ? !setting.options?.includes(String(value)) : typeof value !== setting.type)) failure('invalid_argument', '设置值不符合插件清单')
        if (typeof value === 'number' && (value < (setting.min ?? -1e12) || value > (setting.max ?? 1e12))) failure('invalid_argument', '数值超出范围')
        if (typeof value === 'string' && value.length > (setting.maxLength ?? 16_384)) failure('limit_exceeded', '设置值过长')
      }
      const key = settingKey(session.manifest.id)
      localStorage.setItem(key, JSON.stringify({...values<Data>(key, {}), ...data}))
      for (const [key, value] of Object.entries(data)) ports.send(session, 'settings.changed', {key, value})
    },
    'diagnostics.log'(session, call) {
      const [level, event, fields] = call.args
      const old = diagnostics.get(session) ?? []
      const safe = fields ? Object.fromEntries(Object.entries(record(fields)).filter(([key, value]) => /^(code|elapsedMs|count|stage|result)$/.test(key) && (typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && /^[\w.-]{1,64}$/.test(value))))) : {}
      diagnostics.set(session, [...old.slice(-199), {level, event, fields: safe, atMs: Date.now()}])
    },
    'diagnostics.readOwn'(session, call) {
      return page(diagnostics.get(session) ?? [], call.args[0])
    },
    async 'library.choosePlaylist'(session, call) {
      requireAction(call)
      const options = call.args[0] ? record(call.args[0]) : {}
      const items = (await listPlaylists()).filter(item => !item.isSystem && (!options.mode || (item.biliFolderId ? 'linked' : 'local') === options.mode))
      session.check()
      const key = await prompt(session, call, {kind: 'select', title: options.title ?? '选择歌单', options: {items: [...items.map(item => ({value: item.id, label: item.name})), ...(options.allowCreate ? [{value: '$create', label: '新建歌单'}] : [])]}})
      if (key === '$create') {
        const name = await prompt(session, call, {kind: 'input', title: '新建歌单'})
        if (!name) return null
        const result = (await libraryHandlers['library.commit'](session, {...call, args: [{operationId: requireRandomUuid(), actions: [{kind: 'playlist.create', mode: options.mode ?? 'local', name}]}]})) as {
          applied: {ref?: string}[]
          rejected: {code: string}[]
        }
        const ref = result.applied[0]?.ref
        if (!ref) failure(result.rejected[0]?.code ?? 'internal', '无法创建歌单')
        const playlist = session.read<Playlist>('playlist', ref)
        const tracks = await pluginPlaylistTracks(playlist)
        return playlistInfo(
          session,
          playlist,
          tracks.map(track => track.id)
        )
      }
      const selected = items.find(item => item.id === key)
      if (!selected) return null
      const tracks = await pluginPlaylistTracks(selected)
      session.check()
      return playlistInfo(
        session,
        selected,
        tracks.map(track => track.id)
      )
    },
    async 'views.open'(session, call) {
      requireAction(call)
      const id = string(call.args[0], 64)
      const declaration = session.manifest.contributes?.views?.find(view => view.id === id)
      if (!declaration) return openContent(session, id, call.args[1], ports)
      if (declaration.renderer === 'standard') {
        const owner = ports.installed().find(extension => extension.manifest.id === session.manifest.id)
        if (!owner) failure('stale_context', '插件已停用')
        return openStandard(session, declaration, owner, ports.contentProviders, call.args[1])
      }
      const decoration = declaration.icon ? {plugin: session.manifest.id, icon: declaration.icon} : undefined
      const embedded = declaration.presentation === 'page' || isMobile || isLargeScreen
      const instance = session.instance
      const initialState = call.args[1]
      const open = async (retrying: boolean): Promise<string> => {
        session.check()
        const retry = async () => {
          await open(true)
        }
        const attach = embedded ? beginEmbeddedView({instance, title: declaration.title, decoration, skeleton: declaration.skeleton, retry}) : undefined
        let view: string
        try {
          view = await invoke<string>('extension_open_view', {instance, id, initialState, appearance: appearance()})
        } catch (error) {
          attach?.cancel()
          throw error
        }
        try {
          session.check()
          if (!retrying) checkCall(call)
        } catch (error) {
          attach?.cancel()
          closeNativeView({instance, view})
          throw error
        }
        if (attach && !attach({instance, view, title: declaration.title})) failure('cancelled', '页面已切换')
        return view
      }
      return open(false)
    },
    'views.close': (session, call) => {
      const standard = findStandard(session, call.args[0])
      if (standard) return standard.destroy()
      return invoke('extension_close_view', {instance: session.instance, view: call.args[0]})
    },
    'views.post': (session, call) => {
      const standard = findStandard(session, call.args[0])
      if (standard) {
        if ('directory' in standard.declaration) failure('unsupported', '内容目录不接收状态消息')
        void standard.runtime.update(call.args[2]).catch(() => standard.status.setState({error: true}))
        return
      }
      return invoke('extension_post_view', {instance: session.instance, view: call.args[0], event: call.args[1], payload: call.args[2]})
    },
    'views.createArtwork'(session, call) {
      return session.viewHandle(call, 'artwork', bytesData(call.args[0]))
    },
    'views.referenceArtwork'(session, call) {
      if (typeof call.context.view !== 'string' || !call.context.view) failure('invalid_argument', '图片引用需要属于已打开的插件页面')
      const url = string(record(call.args[0]).url, 2048)
      artworkScope(session, url)
      return session.viewHandle(call, 'remoteArtwork', url)
    },
    '$artwork'(session, call) {
      const source = session.artworkSource(call.args[0], call.context.view)
      const size = call.args[1] === 'preview' ? 'preview' : 'thumbnail'
      return typeof source === 'string' && !source.startsWith('data:image/') ? (artworkThumbnail(source, size) ?? null) : source
    },
    '$viewClosed'(session, call) {
      const view = string(record(call.args[0]).instance)
      forgetEmbeddedView(session.instance, view)
      session.closeView(view)
      ports.send(session, 'views.closed', call.args[0])
    },
    '$viewOpened'(session, call) {
      ports.send(session, 'views.opened', call.args[0])
    },
    '$viewShown'(session, call) {
      const event = record(call.args[0])
      markEmbeddedViewShown(string(event.instance), integer(event.revision, 1), session.instance)
    },
    '$viewBack'(session, call) {
      const view = useEmbeddedExtensionView.getState().current
      if (view?.instance === session.instance && view.view === record(call.args[0]).instance && document.querySelector('.embedded-extension-view:not([aria-hidden="true"])')) dispatchBack()
    },
    async 'tasks.schedule'(session, call) {
      const input = record(call.args[0])
      const command = declaredCommand(session, input.command)
      const plugin = await taskOwner(session, call)
      return taskScheduler.schedule(plugin, {
        id: string(input.id, 64),
        command,
        args: input.args,
        atMs: integer(input.atMs),
        repeatMs: input.repeatMs === undefined ? undefined : integer(input.repeatMs, 1_000)
      })
    },
    async 'tasks.list'(session, call) {
      return taskScheduler.list(await taskOwner(session, call))
    },
    async 'tasks.cancel'(session, call) {
      taskScheduler.cancel(await taskOwner(session, call), string(call.args[0], 64))
    },
    'extensions.list'(session, call) {
      const contract = string(call.args[0], 128)
      return visibleProviders(session, contract, ports)
    },
    'extensions.call'(session, call) {
      const input = record(call.args[0])
      const provider = string(input.provider, 100)
      const contract = string(input.contract, 128)
      const version = integer(input.version, 1, 65535)
      const id = input.id === undefined ? undefined : string(input.id, 64)
      if (hostContent(contract)) failure('permission_denied', '此内容接口仅供宿主使用')
      accessList(session, 'extensions.call', 'contracts', contract)
      accessList(session, 'extensions.call', 'providers', provider)
      if (provider === session.manifest.id || call.context.fromExtension) failure('conflict', '插件不能递归调用扩展接口')
      if (!visibleProviders(session, contract, ports).some(item => item.provider === provider && item.version === version && (id === undefined || item.id === id))) failure('not_found', '扩展接口不兼容或已退出')
      return ports.run(provider, 'extension', input, call.request)
    },
    '$registerExtension'(session, call) {
      const descriptor = record(call.args[2])
      const contract = string(descriptor.contract, 128)
      accessList(session, 'extensions.provide', 'contracts', contract)
      const version = integer(descriptor.version, 1, 65535)
      if (session.manifest.hostApiVersion === 2 && !session.manifest.contributes?.providers?.some(item => item.id === descriptor.id && item.contract === contract && item.version === version)) failure('permission_denied', '请先在清单中声明此扩展接口')
      const owned = providers.get(session) ?? new Map<string, Provision>()
      const key = `${contract}@${version}`
      if (!owned.has(key)) {
        owned.set(key, {contract, version})
        providers.set(session, owned)
        providerChanged(ports, session.manifest.id, contract)
      }
    },
    '$unregister'(session, call) {
      if (call.args[0] !== 'extension') return
      const id = string(call.args[1], 120)
      const owned = providers.get(session)
      const removed = owned?.get(id)
      if (removed) {
        owned?.delete(id)
        providerChanged(ports, session.manifest.id, removed.contract)
      }
    }
  }
  return handlers
}
