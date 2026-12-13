import {invoke} from '@tauri-apps/api/core'
import {create} from 'zustand'
import type {StandardAction} from '../../../packages/plugin-ui/index.mjs'
import {PROTOCOL_LIMITS} from '../../../packages/plugin-sdk/contract.mjs'
import type {ViewDeclaration, StandardNode, IconReference} from '../../../packages/plugin-sdk/sdk.mjs'
import type {IconOwner} from '../../shared/icons'
import {requireRandomUuid} from '../../shared/randomUuid'
import {beginEmbeddedView, forgetEmbeddedView, useEmbeddedExtensionView} from './embeddedView'
import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {failure, type PluginSession} from './context'
import type {createContentRegistry} from './contentProviders'
import {StandardSession} from './standardSession'

type Direct = {id: string; title: string; directory: string; ranked: boolean; icon?: IconReference; skeleton?: 'list'; components?: never}
type Declaration = Extract<ViewDeclaration, {renderer: 'standard'}> | Direct
type Registry = ReturnType<typeof createContentRegistry>
type ItemState = {expanded?: string; selected?: string; anchor?: number; input: Map<string, string>}
type Route = {state: unknown; memory: ItemState}
const saved = new WeakMap<PluginSession, Map<string, Route>>()
function copyMemory(memory: ItemState) {
  return {...memory, input: new Map(memory.input)}
}
const navigationEvents = new Set(['press', 'select', 'menu', 'selectVideo', 'submit', 'change'])
type PageState = {loading: boolean; error: boolean; route: number}
export const useStandardPages = create<{pages: StandardPage[]}>(() => ({pages: []}))
const pages = () => useStandardPages.getState().pages
function store(pages: StandardPage[]) {
  useStandardPages.setState({pages})
}
function validIcon(owner: IconOwner, icon?: IconReference) {
  return !icon || icon.kind === 'host' || Boolean(owner.iconDocuments?.[icon.id] && owner.manifest.contributes?.icons?.some(it => it.id === icon.id))
}

// A passive, titled introduction before a track list on a pushed route.
// Ordinary rows, square cover art and interactive controls keep their layout.
export function isDetailHeader(tree: StandardSession['tree'], nested: boolean) {
  if (!nested || tree.roots.length !== 2 || tree.model(tree.roots[1])?.component !== 'TrackList') return false
  const row = tree.row(tree.roots[0])
  if (row?.value.component !== 'Stack' || row.value.props.direction !== 'row') return false
  if (row.children.length === 2) {
    const image = tree.model(row.children[0])
    if (image?.component !== 'Artwork' || image.props.shape !== 'avatar') return false
  } else if (row.children.length !== 1) return false
  const copy = tree.row(row.children[row.children.length - 1])
  if (copy?.value.component !== 'Stack' || copy.value.props.direction !== 'column') return false
  if (!copy.children.length || copy.children.length > 2) return false
  return copy.children.every((id, index) => {
    const text = tree.model(id)
    return text?.component === 'Text' && text.props.tone === (index ? 'secondary' : 'primary')
  })
}

export class StandardPage {
  readonly id = requireRandomUuid()
  readonly runtime: StandardSession
  readonly status = create<PageState>(() => ({loading: true, error: false, route: 0}))
  memory: ItemState = {input: new Map()}
  private readonly history: Route[] = []
  private pushing?: {from: Route; applying: boolean}
  private restoring?: number
  private alive = true
  private active = true
  private opened = false
  private initial: unknown
  private version = 0
  private latest: unknown
  private undeclared = new Set<string>()
  constructor(
    readonly session: PluginSession,
    readonly declaration: Declaration,
    readonly owner: IconOwner,
    private registry: Registry
  ) {
    const prior = saved.get(session)?.get(declaration.id)
    if (prior) {
      this.memory = prior.memory
      this.latest = prior.state
      saved.get(session)?.delete(declaration.id)
    }
    session.signal.addEventListener('abort', this.dispose, {once: true})
    this.runtime = new StandardSession(
      this.id,
      node => this.allowed(node),
      message => this.call(message),
      () => this.check()
    )
  }
  private dispose = () => this.destroy()
  get source() {
    return this.registry.forPlugin(this.session.manifest.id)
  }
  private call<T>(message: Record<string, unknown>): Promise<T> {
    return invoke<T>('extension_standard_view', {instance: this.session.instance, id: this.declaration.id, page: this.id, message})
  }
  check() {
    this.session.check()
    if (!this.alive) failure('stale_context', '页面已关闭')
  }
  // Plain-JS renderers may allocate fresh node IDs when the parent is rebuilt.
  inputKey(node: number, label: string) {
    const tree = this.runtime.tree
    const path: number[] = []
    for (let row = tree.row(node); row; row = tree.row(row.parent)) {
      const siblings = tree.row(row.parent)?.children ?? tree.roots
      path.push(siblings.indexOf(row.id))
    }
    return JSON.stringify([label, path])
  }
  remember(key: 'expanded' | 'selected', value?: string) {
    this.memory[key] = value
  }
  get hasParent() {
    return this.history.length > 0
  }
  get visible() {
    return this.alive && this.active
  }
  play(snapshot: import('./content').Snapshot, id: string) {
    if (!this.visible || !this.registry.actions?.play) return false
    if (!this.session.grants.some(grant => grant.name === 'player.control')) return false
    void this.registry.actions.play(this.session, snapshot, id, this.declaration.title).catch(() => {
      if (this.visible) this.fail()
    })
    return true
  }
  bind(snapshot: import('./content').Snapshot, id: string, track: import('../../domain/track').Track) {
    this.registry.actions?.select?.(this.session, snapshot, id, track)
  }
  get canSelect() {
    return this.session.grants.some(grant => grant.name === 'catalog.search')
  }
  private reportUndeclared(component: string) {
    if (this.undeclared.has(component)) return
    this.undeclared.add(component)
    console.warn('BiliMusic: plugin.standard.undeclared_component', {
      plugin: this.session.manifest.id,
      version: this.session.manifest.version,
      viewId: this.declaration.id,
      component
    })
  }
  private allowed(node: StandardNode) {
    this.check()
    const {components} = this.declaration
    if (components && !components.includes(node.component)) {
      this.reportUndeclared(node.component)
      throw new PluginError('invalid_argument', `组件 ${node.component} 未在 manifest.components 中声明（视图 ${this.declaration.id}）`)
    }
    switch (node.component) {
      case 'VideoPicker':
        return this.canSelect && !this.source.signal.aborted
      case 'TrackList':
      case 'TrackRow':
        return !this.source.signal.aborted
      case 'Artwork':
        this.session.artworkSource(node.props.artwork, this.id)
        return true
      case 'Button':
        return validIcon(this.owner, node.props.icon)
      case 'Menu':
        return node.props.items.every(item => validIcon(this.owner, item.icon))
      default:
        return true
    }
  }
  async show(initial: unknown) {
    this.active = true
    if ('directory' in this.declaration) {
      this.status.setState({loading: false, error: false})
      return
    }
    const revision = ++this.version
    const reset = initial !== undefined && (this.history.length || this.pushing || this.restoring)
    this.pushing = undefined
    this.restoring = undefined
    if (initial !== undefined) this.latest = initial
    this.initial = this.latest
    try {
      if (!this.opened) await this.runtime.open(this.initial)
      else if (initial !== undefined) await this.runtime.update(initial)
      this.opened = true
      this.check()
      if (revision !== this.version) return
      if (reset) {
        this.history.length = 0
        this.commitRoute({state: initial, memory: {input: new Map()}})
      } else this.status.setState({loading: false, error: false})
    } catch {
      if (revision === this.version) this.fail()
    }
  }
  private fail() {
    if (this.alive) this.status.setState({loading: false, error: true})
  }
  async retry() {
    if (!this.opened && !this.runtime.tree.incomplete) return this.show(this.initial)
    try {
      await this.runtime.retry()
      this.opened = true
      this.check()
      this.status.setState({loading: false, error: false})
    } catch {
      this.fail()
    }
  }
  private parentRoute(): Route {
    const memory = copyMemory(this.memory)
    const data = JSON.stringify([this.latest, {...memory, input: [...memory.input]}])
    if (this.history.length >= PROTOCOL_LIMITS.navigationDepth || new TextEncoder().encode(data).length > PROTOCOL_LIMITS.navigationBytes) {
      failure('limit_exceeded', '无法保存更多页面')
    }
    return {state: this.latest, memory}
  }
  private commitRoute(route: Route) {
    this.latest = route.state
    this.memory = route.memory
    this.status.setState(previous => ({route: previous.route + 1, loading: false, error: false}))
  }
  private async restore(route: Route) {
    const revision = ++this.version
    this.restoring = revision
    try {
      this.check()
      await this.runtime.update(route.state)
      if (this.alive && this.version === revision) this.commitRoute(route)
    } catch {
      if (this.alive && this.version === revision) {
        this.history.push(route)
        this.fail()
      }
    } finally {
      if (this.restoring === revision) this.restoring = undefined
    }
  }
  back = () => {
    if (!this.visible) return false
    const pending = this.pushing
    this.pushing = undefined
    if (pending) {
      // A cancelled dispatch must not enter the child later. If the UI update
      // already began, the session serializes restoration after its final ack.
      if (pending.applying) void this.restore(pending.from)
      else ++this.version
      return true
    }
    const previous = this.history.pop()
    if (!previous) return false
    void this.restore(previous)
    return true
  }
  async event(node: number, event: string, value?: unknown, entry?: string) {
    if (!this.visible || this.restoring || this.pushing || !this.runtime.tree.row(node)?.actions[event]) return
    const revision = event === 'range' ? this.version : ++this.version
    try {
      const result = await this.runtime.event(node, event, value, entry)
      if (result == null || !this.visible || revision !== this.version) return
      await this.dispatch(result, event, revision, entry)
    } catch (error) {
      if (this.visible && revision === this.version && (error as {code?: string})?.code !== 'stale_context') this.fail()
    }
  }
  private async dispatch(result: unknown, event: string, revision: number, entry?: string) {
    const request = typeof result === 'string' ? {action: result} : (result as StandardAction)
    if (typeof request.action !== 'string') return
    this.check()
    const push = request.navigation === 'push' && navigationEvents.has(event) ? {from: this.parentRoute(), applying: false} : undefined
    if (push) this.pushing = push
    try {
      const state = await this.call({kind: 'dispatch', action: request.action, payload: 'payload' in request ? request.payload : null, event, entry})
      if (state == null || !this.visible || revision !== this.version) return
      if (push) push.applying = true
      await this.runtime.update(state)
      if (!this.visible || revision !== this.version) return
      if (push) {
        this.history.push(push.from)
        this.commitRoute({state, memory: {input: new Map()}})
      } else this.latest = state
    } finally {
      if (this.pushing === push) this.pushing = undefined
    }
  }
  suspend = () => {
    this.active = false
    if (this.pushing?.applying) void this.restore(this.pushing.from)
    else if (!this.restoring) ++this.version
    this.pushing = undefined
    const hidden = pages().filter(page => !page.active)
    for (const old of hidden.slice(2)) old.destroy(true)
  }
  destroy(retain = false) {
    if (!this.alive) return
    this.alive = false
    this.session.signal.removeEventListener('abort', this.dispose)
    if (retain && this.opened) {
      const records = saved.get(this.session) ?? new Map<string, Route>()
      // If a suspended view is evicted, retain a restorable root, never an orphan child.
      records.set(this.declaration.id, this.history[0] ?? {memory: copyMemory(this.memory), state: this.latest})
      if (records.size > 12) records.delete(records.keys().next().value!)
      saved.set(this.session, records)
    }
    store(pages().filter(item => item !== this))
    forgetEmbeddedView(this.session.instance, this.id)
    this.session.closeView(this.id)
    this.memory.input.clear()
    this.history.length = 0
    this.pushing = undefined
    if ('directory' in this.declaration) this.runtime.tree.close()
    else void this.runtime.close().catch(() => undefined)
  }
}

export function findStandard(session: PluginSession, id: unknown) {
  return pages().find(page => page.session === session && page.id === id)
}
export function discardStandard(session: PluginSession) {
  saved.delete(session)
  for (const page of pages()) if (page.session === session) page.destroy()
}

function sameTarget(a: Declaration, b: Declaration) {
  if ('directory' in a) return 'directory' in b && a.directory === b.directory && a.ranked === b.ranked
  return !('directory' in b)
}

export function openStandard(session: PluginSession, declaration: Declaration, owner: IconOwner, registry: Registry, initial: unknown) {
  session.grant('views.open')
  if ('directory' in declaration) {
    registry.forPlugin(session.manifest.id)
    const scope = session.grant('views.open').scope as {renderers?: unknown}
    if (!Array.isArray(scope?.renderers) || !scope.renderers.includes('standard')) failure('permission_denied', '未授权标准页面')
  }
  const existing = pages().find(page => page.session === session && page.declaration.id === declaration.id && sameTarget(page.declaration, declaration))
  const page = existing ?? new StandardPage(session, declaration, owner, registry)
  store([page, ...pages().filter(it => it !== page)])
  const active = useEmbeddedExtensionView.getState().current
  if (active?.view !== page.id) {
    const decoration = declaration.icon ? {plugin: owner.manifest.id, icon: declaration.icon} : undefined
    const attach = beginEmbeddedView({instance: session.instance, title: declaration.title, decoration})
    if (!attach({instance: session.instance, view: page.id, title: declaration.title, standard: page.suspend, back: page.back})) {
      page.destroy()
      failure('cancelled', '页面已切换')
    }
  }
  // Return the handle before the worker finishes the command that opened it.
  void page.show(initial)
  return page.id
}
