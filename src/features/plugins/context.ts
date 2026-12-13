import {ask} from '@tauri-apps/plugin-dialog'
import {invoke} from '@tauri-apps/api/core'
import {accountEpoch} from '../../services/accountScope'
import type {ArtworkSource} from '../../shared/artworkQueue'
import {artworkThumbnail} from '../../shared/artworkThumbnail'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {PluginPlatform} from '../../services/pluginRegistry'

import type {IconReference, IconDeclaration, ViewDeclaration, PluginConfiguration, PluginManifest as SdkManifest, ProviderDeclaration} from '../../../packages/plugin-sdk/sdk.mjs'

export type Data = Record<string, unknown>
export type Call = {request: string; plugin: string; version: string; instance: string; method: string; args: unknown[]; context: Data; manifest: PluginManifest; grants: Grant[]; signal: AbortSignal}
export type PluginManifest = Pick<SdkManifest, 'minWebView'> & {
  id: string
  version: string
  hostApiVersion: 1 | 2
  entry: string | null
  platforms: PluginPlatform[]
  permissions: Permission[]
  contributes?: {
    commands?: {id: string; title: string; icon?: string | IconReference; shortcut?: string; placements?: string[]}[]
    views?: ViewDeclaration[]
    icons?: IconDeclaration[]
    settings?: {id: string; title: string; type: string; default: unknown; options?: string[]; min?: number; max?: number; maxLength?: number}[]
    slots?: ({id: string; title: string; icon?: IconReference; command?: string} & ({placement: 'explore.cards'; template: 'card'} | {placement: 'explore.rankings'; template: 'rankedList'; tabLabel?: string}))[]
    configuration?: PluginConfiguration
    deviceLayout?: NonNullable<NonNullable<SdkManifest['contributes']>['deviceLayout']>
    providers?: ProviderDeclaration[]
    iconThemes?: {id: string; title: string; entry: string}[]
    themes?: {id: string; title: string; entry: string}[]
    activationEvents?: string[]
  }
}
export type Grant = {name: string; scope?: unknown}
export type Permission = Grant & {required?: boolean; platforms?: PluginPlatform[]}

export class PluginCallError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export function failure(code: string, message: string): never {
  throw new PluginCallError(code, message)
}

export function record(input: unknown): Data {
  if (!input || typeof input !== 'object' || Array.isArray(input)) failure('invalid_argument', '缺少有效的请求数据')
  return input as Data
}

// Mirror plugin_io::covers for an early rejection. Native resource loading
// independently checks the actual request URL and network destination.
function coversArtwork(rule: unknown, url: URL) {
  const {origin, pathPrefix, methods} = record(rule)
  if (typeof origin !== 'string' || typeof pathPrefix !== 'string' || !Array.isArray(methods) || !methods.includes('GET')) return false
  let allowed: URL
  try {
    allowed = new URL(origin)
  } catch {
    return false
  }
  if (allowed.origin !== url.origin) return false
  return url.pathname === pathPrefix || url.pathname.startsWith(pathPrefix.endsWith('/') ? pathPrefix : pathPrefix + '/')
}

export function artworkScope(session: PluginSession, source: string) {
  session.grant('views.open')
  const scope = session.grant('http.request').scope
  let url: URL
  try {
    url = new URL(source)
  } catch {
    return failure('invalid_argument', '图片地址无效')
  }
  const ranges = scope && record(scope).allow
  if (url.protocol !== 'https:' || url.username || url.password || source.includes('#') || /%(?:25|2f|5c|2e)/i.test(url.pathname) || !Array.isArray(ranges) || !ranges.some(rule => coversArtwork(rule, url))) {
    failure('permission_denied', '图片地址超出授权范围')
  }
  return scope
}

export function string(input: unknown, max = 512): string {
  if (typeof input !== 'string' || !input.length || input.length > max) failure('invalid_argument', '请求文字无效')
  return input
}

export function integer(input: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) failure('invalid_argument', '请求数值无效')
  return input
}

export function list(input: unknown, limit = 500): unknown[] {
  if (!Array.isArray(input) || input.length > limit) failure('invalid_argument', '请求列表无效')
  return input
}

export function page<T>(items: T[], cursor?: unknown, revision?: string) {
  const offset = cursor === undefined || cursor === null ? 0 : integer(Number(string(cursor, 12)))
  const end = offset + 50
  return {items: items.slice(offset, end), ...(end < items.length && {next: String(end)}), ...(revision && {revision})}
}

const MIB = 1024 * 1024
const artworkLimits = {view: 8 * MIB, instance: 16 * MIB, host: 64 * MIB}
let hostArtworkBytes = 0

export type ArtworkConsumer = {kind: 'page' | 'provider' | 'playback' | 'slot'; id: string; identity?: string; revision?: string; size?: 'thumbnail' | 'preview'}
type Resource = {
  lifetime?: AbortController
  kind: string
  value: unknown
  name?: string
  view?: string
  artworkBytes: number
  release?: () => void
}

export class PluginSession {
  private readonly epoch = accountEpoch()
  private readonly abortController = new AbortController()
  private readonly values = new Map<string, Resource>()
  private readonly handles = new Map<string, string>()
  private readonly viewHandles = new Map<string, Set<string>>()
  private readonly viewArtworkBytes = new Map<string, number>()
  private artworkBytes = 0
  private readonly closedViews = new Set<string>()
  private readonly cleanup = new Set<() => void>()

  constructor(
    readonly instance: string,
    readonly manifest: PluginManifest,
    readonly grants: readonly Grant[]
  ) {}

  get signal() {
    return this.abortController.signal
  }

  check() {
    if (this.signal.aborted) failure('cancelled', '插件已停止')
    if (this.epoch !== accountEpoch()) failure('stale_context', '账号已切换')
  }

  grant(name: string): Grant {
    this.check()
    const grant = this.grants.find(item => item.name === name)
    if (!grant) failure('permission_denied', '此插件尚未获得所需权限')
    return grant
  }

  allow(name: string, key: string, value: unknown) {
    const {scope} = this.grant(name)
    const limit = scope && record(scope)[key]
    if (limit && !list(limit).includes(value)) failure('permission_denied', '此操作超出已授权范围')
  }

  handle<T>(kind: string, value: T, key?: string, release?: () => void) {
    return this.store(kind, value, key, undefined, release)
  }

  private store(kind: string, value: unknown, key?: string, view?: string, release?: () => void) {
    this.check()
    const name = key ? `${kind}:${key}` : undefined
    const existing = name ? this.handles.get(name) : undefined
    const previous = existing ? this.values.get(existing) : undefined
    if (!existing && this.values.size >= 5000) failure('limit_exceeded', '插件持有的资源过多')
    // Charge the maximum UTF-16 storage cost, even on engines that compact ASCII.
    const artworkBytes = kind === 'artwork' && typeof value === 'string' ? value.length * 2 : 0
    const additionalBytes = artworkBytes - (previous?.artworkBytes ?? 0)
    if (hostArtworkBytes + additionalBytes > artworkLimits.host || this.artworkBytes + additionalBytes > artworkLimits.instance || (view && (this.viewArtworkBytes.get(view) ?? 0) + additionalBytes > artworkLimits.view)) {
      failure('limit_exceeded', '插件图片资源已达到内存限额')
    }
    const handle = existing ?? requireRandomUuid()
    if (previous && previous.value !== value) previous.lifetime?.abort()
    const lifetime = previous?.value === value ? previous?.lifetime : undefined
    this.values.set(handle, {kind, value, name, view, artworkBytes, release, lifetime})
    this.accountArtwork(additionalBytes, view)
    if (name) this.handles.set(name, handle)
    return handle
  }

  private accountArtwork(bytes: number, view?: string) {
    if (!bytes) return
    hostArtworkBytes += bytes
    this.artworkBytes += bytes
    if (view) {
      const total = (this.viewArtworkBytes.get(view) ?? 0) + bytes
      if (total) this.viewArtworkBytes.set(view, total)
      else this.viewArtworkBytes.delete(view)
    }
  }

  viewHandle<T>(call: Call, kind: string, value: T, release?: () => void) {
    checkCall(call)
    const view = call.context.view
    if (typeof view !== 'string') return this.handle(kind, value, undefined, release)
    if (this.closedViews.has(view)) failure('stale_context', '当前插件页面已关闭')
    const handle = this.store(kind, value, undefined, view, release)
    const resources = this.viewHandles.get(view) ?? new Set<string>()
    resources.add(handle)
    this.viewHandles.set(view, resources)
    return handle
  }

  read<T>(kind: string, raw: unknown): T {
    this.check()
    const object = this.values.get(string(raw, 64))
    if (object?.kind !== kind) failure('stale_context', '这个资源引用已失效')
    return object.value as T
  }

  artworkSource(raw: unknown, view: unknown) {
    this.check()
    const object = this.values.get(string(raw, 64))
    if (!object || !['artwork', 'remoteArtwork'].includes(object.kind) || (object.view && object.view !== view)) {
      failure('stale_context', '这个图片引用已失效')
    }
    const url = object.value as string
    return object.kind === 'remoteArtwork' ? {url, scope: artworkScope(this, url)} : url
  }

  artworkRequest(ref: string, consumer: ArtworkConsumer): ArtworkSource {
    const view = consumer.kind === 'page' ? consumer.id : undefined
    const source = this.artworkSource(ref, view)
    const resource = this.values.get(ref)!
    const lifetime = (resource.lifetime ??= new AbortController())
    return this.pictureSource(ref, consumer, source, lifetime, () => this.values.get(ref)?.lifetime === lifetime)
  }

  providerArtwork(url: string, consumer: ArtworkConsumer): ArtworkSource {
    if (consumer.kind !== 'provider') failure('invalid_argument', '封面仅限内容目录使用')
    this.allow('extensions.provide', 'contracts', 'bilimusic.content.browse')
    return this.pictureSource(url, consumer, {url, scope: artworkScope(this, url)}, this.abortController, () => true)
  }

  private pictureSource(ref: string, consumer: ArtworkConsumer, source: ReturnType<PluginSession['artworkSource']>, lifetime: AbortController, valid: () => boolean): ArtworkSource {
    const size = consumer.size ?? 'thumbnail'
    const raw = typeof source === 'string' ? source : source.url
    const url = typeof source === 'string' && !raw.startsWith('data:image/') ? artworkThumbnail(raw, size) : raw
    if (!url) failure('invalid_argument', '图片来源不可用')
    const check = () => {
      this.check()
      if (lifetime.signal.aborted || !valid()) failure('stale_context', '图片已失效')
      if (typeof source !== 'string') artworkScope(this, raw)
    }
    return {
      instance: this.instance,
      plugin: this.manifest.id,
      identity: consumer.identity ?? ref,
      revision: JSON.stringify([ref, consumer.revision]),
      size,
      signal: lifetime.signal,
      check,
      read: async signal => {
        check()
        const ticket = requireRandomUuid()
        const input = {instance: this.instance, ticket, consumer: consumer.kind + ':' + consumer.id, source: url, scoped: typeof source !== 'string', size}
        const cancel = () => {
          void invoke('extension_cancel_artwork', {instance: this.instance, ticket}).catch(() => undefined)
        }
        signal.addEventListener('abort', cancel, {once: true})
        try {
          if (signal.aborted) failure('cancelled', '图片已取消')
          const data = await invoke<ArrayBuffer | number[]>('extension_artwork', {input})
          check()
          return new Blob([Array.isArray(data) ? new Uint8Array(data) : data])
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      }
    }
  }

  release(raw: unknown) {
    const handle = string(raw, 64)
    const entry = this.values.get(handle)
    if (!entry) return
    this.values.delete(handle)
    entry.lifetime?.abort()
    if (entry.name) this.handles.delete(entry.name)
    if (entry.view) this.viewHandles.get(entry.view)?.delete(handle)
    this.accountArtwork(-entry.artworkBytes, entry.view)
    entry.release?.()
  }

  closeView(raw: unknown) {
    const view = string(raw, 64)
    this.closedViews.add(view)
    const first = this.closedViews.keys().next().value
    if (this.closedViews.size > 64 && first !== undefined) this.closedViews.delete(first)
    const resources = this.viewHandles.get(view)
    this.viewHandles.delete(view)
    for (const handle of resources ?? []) this.releaseSafely(handle)
  }

  private releaseSafely(handle: string) {
    try {
      this.release(handle)
    } catch {
      /* Continue releasing other resources. */
    }
  }

  onStop(fn: () => void) {
    this.cleanup.add(fn)
    return () => this.cleanup.delete(fn)
  }

  stop() {
    this.abortController.abort()
    for (const handle of this.values.keys()) this.releaseSafely(handle)
    for (const fn of this.cleanup) {
      try {
        fn()
      } catch {
        /* Continue disposing other subscriptions. */
      }
    }
    this.viewHandles.clear()
    this.closedViews.clear()
    this.cleanup.clear()
  }
}

export function checkCall(call: Call) {
  if (call.signal.aborted) failure('cancelled', '插件操作已取消')
}

export function requireAction(call: Call) {
  checkCall(call)
  if (call.context.userInitiated !== true) failure('permission_denied', '需要在使用此插件时主动触发操作')
}

export async function confirm(session: PluginSession, call: Call, detail: string) {
  requireAction(call)
  await invoke('extension_focus_main', {request: call.request})
  checkCall(call)
  if (!(await ask(`插件 ${session.manifest.id} 请求${detail}。`, {title: 'BiliMusic 插件权限', kind: 'warning'}))) failure('user_cancelled', '操作已取消')
  checkCall(call)
  session.check()
}
