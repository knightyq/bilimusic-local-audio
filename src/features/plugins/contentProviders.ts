import {PluginError, HOST_CONTRACTS} from '../../../packages/plugin-sdk/contract.mjs'
import type {ProviderDeclaration} from '../../../packages/plugin-sdk/sdk.mjs'
import type {InstalledExtension} from './host'
import {ContentBindings, ContentDirectory, type DirectoryQuery, type DirectorySource} from './content'

const browse = 'bilimusic.content.browse'
const resolve = 'bilimusic.content.resolve'
type Dispatch = (plugin: string, kind: 'extension', payload: Record<string, unknown>) => Promise<unknown>
function permitted(extension: InstalledExtension, contract: string) {
  return extension.grants.some(grant => {
    if (grant.name !== 'extensions.provide') return false
    const scope = grant.scope as {contracts?: unknown}
    return Array.isArray(scope?.contracts) && scope.contracts.includes(contract)
  })
}
function declaration(extension: InstalledExtension, contract: string) {
  if (!permitted(extension, contract)) return
  return extension.manifest.contributes?.providers?.find(p => p.contract === contract && p.version === HOST_CONTRACTS[contract])
}
function denied(): never {
  throw new PluginError('permission_denied', '此来源未授权')
}
type Source = {key: string; plugin: string; digest: string; signal: AbortSignal; directories: Map<string, ContentDirectory>; bindings: ContentBindings; open: (query: DirectoryQuery) => ContentDirectory; close: () => void}
function makeSource(extension: InstalledExtension, provider: ProviderDeclaration, key: string, send: Dispatch, valid: () => boolean): Source {
  const controller = new AbortController()
  const {signal} = controller
  const plugin = extension.manifest.id
  const directories = new Map<string, ContentDirectory>()
  const bindings = new ContentBindings()
  const resolver = declaration(extension, resolve)
  function check() {
    if (signal.aborted || !valid()) throw new PluginError('stale_context', '内容授权已更新')
  }
  async function call(target: ProviderDeclaration, method: string, input: unknown, cancel: AbortSignal) {
    check()
    if (cancel.aborted) throw new PluginError('cancelled', '请求已取消')
    const {contract, id, version} = target
    const value = await send(plugin, 'extension', {contract, id, version, digest: extension.digest, method, input})
    check()
    if (cancel.aborted) throw new PluginError('cancelled', '请求已取消')
    return value
  }
  const source: DirectorySource = {
    key,
    check,
    browse: (input, cancel) => call(provider, 'browse', input, cancel),
    metadata: (kind, input, cancel) => call(provider, kind, input, cancel),
    resolve: resolver ? (id, input, cancel) => (id === resolver.id ? call(resolver, 'resolve', input, cancel) : denied()) : undefined
  }
  function open(query: DirectoryQuery) {
    check()
    const directory = new ContentDirectory(source, query)
    const cached = directories.get(directory.key)
    if (cached) directories.delete(directory.key)
    directories.set(directory.key, cached ?? directory)
    if (directories.size > 24) {
      const oldest = directories.keys().next().value
      if (oldest !== undefined) directories.delete(oldest)
    }
    return cached ?? directory
  }
  function close() {
    controller.abort()
    for (const directory of directories.values()) directory.close()
    directories.clear()
    bindings.clear()
  }
  return {key, plugin, digest: extension.digest!, signal, directories, bindings, open, close}
}

export function createContentRegistry(send: Dispatch, epoch: () => number) {
  const installed = new Map<string, {fingerprint: string; source: Source}>()
  let generation = 0
  function reconcile(extensions: InstalledExtension[]) {
    const remaining = new Set(installed.keys())
    const account = epoch()
    for (const extension of extensions) {
      const {manifest, digest, grants} = extension
      const provider = declaration(extension, browse)
      if (!provider || !digest || manifest.hostApiVersion !== 2) continue
      const plugin = manifest.id
      remaining.delete(plugin)
      const fingerprint = JSON.stringify([account, digest, grants])
      const previous = installed.get(plugin)
      if (previous?.fingerprint === fingerprint) continue
      previous?.source.close()
      const key = JSON.stringify([plugin, provider.id, digest, account, ++generation])
      const source = makeSource(extension, provider, key, send, () => epoch() === account)
      installed.set(plugin, {fingerprint, source})
    }
    for (const id of remaining) {
      installed.get(id)?.source.close()
      installed.delete(id)
    }
  }
  function forPlugin(owner: string) {
    return installed.get(owner)?.source ?? denied()
  }
  type Session = import('./context').PluginSession
  type Snapshot = import('./content').Snapshot
  const actions: {
    play?: (session: Session, snapshot: Snapshot, id: string, title: string) => Promise<void>
    select?: (session: Session, snapshot: Snapshot, id: string, track: import('../../domain/track').Track) => void
  } = {}
  return {reconcile, forPlugin, actions, clear: () => reconcile([])}
}
