import {PluginError, PROTOCOL_LIMITS, validateProtocolPayload} from '../../../packages/plugin-sdk/contract.mjs'
import type {BrowseRequest, BrowseResult, ContentEntry, ResolveCandidate, ResolveRequest, ResolveResult} from '../../../packages/plugin-sdk/sdk.mjs'

export type DirectoryQuery = Pick<BrowseRequest, 'directory' | 'sort' | 'filters' | 'limit'>
type RequestOptions = {signal?: AbortSignal}
export type DirectorySource = {
  readonly key: string
  check: () => void
  browse: (query: BrowseRequest, signal: AbortSignal) => Promise<unknown>
  metadata?: (kind: 'artwork' | 'lyrics' | 'details', input: {directory: string; listRevision: string; sourceEntryId: string; resource?: string}, signal: AbortSignal) => Promise<unknown>
  resolve?: (id: string, query: ResolveRequest, signal: AbortSignal) => Promise<unknown>
}
export type Snapshot = {
  readonly owner: string
  readonly query: string
  readonly revision: string
  readonly ids: readonly string[]
  readonly items: ReadonlyMap<string, ContentEntry>
  readonly next?: string
  readonly total?: number
  readonly continuous: boolean
  readonly reread: boolean
  readonly order?: NonNullable<BrowseResult['order']>
}
export type FixedOrder = {snapshot: Snapshot; ids: readonly string[]; digest: string; index: number}

function invalid(reason: string): never {
  throw new PluginError('invalid_argument', reason)
}
function stale(): never {
  throw new PluginError('stale_context', '目录已更新')
}
function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new PluginError('cancelled', '目录读取已取消')
}
function queryFor(input: DirectoryQuery): DirectoryQuery {
  const {directory, sort, filters, limit} = input
  const ordered = filters?.map(({key, value}) => ({key, value})).sort((a, b) => a.key.localeCompare(b.key) || a.value.localeCompare(b.value))
  return validateProtocolPayload('BrowseRequest', {directory, ...(sort !== undefined && {sort}), ...(ordered && {filters: ordered}), limit: limit ?? PROTOCOL_LIMITS.pageEntries})
}
export async function orderDigest(ids: readonly string[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(ids))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
}
function checkedPage(request: BrowseRequest, raw: unknown) {
  const page = validateProtocolPayload('BrowseResult', raw)
  if (page.directory !== request.directory || (request.listRevision !== undefined && request.listRevision !== page.listRevision)) stale()
  if (page.items.length > (request.limit ?? PROTOCOL_LIMITS.pageEntries)) invalid('来源返回了超出请求范围的条目')
  if (page.continuous && (page.order || page.total !== undefined)) invalid('连续目录不能声明固定顺序')
  return page
}
function checkContinuity(previous: Snapshot | undefined, page: BrowseResult, total: number | undefined, continuous: boolean) {
  if (!previous) return
  if (previous.reread !== page.reread || previous.continuous !== continuous || (previous.total !== undefined && previous.total !== total)) stale()
}
function appendPage(owner: string, query: string, page: BrowseResult, previous?: Snapshot): Snapshot {
  const continuous = page.continuous ?? previous?.continuous ?? false
  const total = page.total ?? previous?.total
  checkContinuity(previous, page, total, continuous)
  const items = new Map(previous?.items)
  for (const entry of page.items) {
    const duplicate = items.get(entry.sourceEntryId)
    if (duplicate && duplicate.title !== entry.title) stale()
    if (!duplicate) items.set(entry.sourceEntryId, entry)
  }
  if (previous && page.next && items.size === previous.items.size) invalid('目录分页没有新增条目')
  if (total !== undefined && (items.size > total || (!page.next && items.size !== total && !page.order))) invalid('目录条目数与声明不符')
  const order = previous?.order ?? page.order
  if (order && (!page.reread || total === undefined || continuous || order.offset !== 0)) invalid('顺序清单需要可重读的固定目录')
  return Object.freeze({owner, query, revision: page.listRevision, items, ids: Object.freeze([...items.keys()]), next: page.next, total, reread: page.reread, continuous, order})
}
function checkChunk(part: BrowseResult, offset: number, first: Snapshot) {
  const chunk = part.order
  if (!chunk || !part.reread || chunk.offset !== offset || chunk.digest !== first.order?.digest || part.total !== first.total || !chunk.ids.length) stale()
  return chunk.ids
}

// A directory object belongs to one authorization and one canonical query.
// Readers keep the last committed snapshot until an entire reply has passed.
export class ContentDirectory {
  private state?: Snapshot
  private readonly listeners = new Set<() => void>()
  private first?: Promise<Snapshot>
  subscribe = (callback: () => void) => {
    this.listeners.add(callback)
    return () => {
      this.listeners.delete(callback)
    }
  }
  ensure() {
    if (this.current) return Promise.resolve(this.current)
    this.first ??= this.refresh().finally(() => {
      this.first = undefined
    })
    return this.first
  }
  private readonly loaded = new WeakMap<Snapshot, WeakSet<ContentEntry>>()
  private pending?: AbortController
  private cursors = new Set<string>()
  readonly query: DirectoryQuery
  readonly key: string
  constructor(
    private readonly source: DirectorySource,
    input: DirectoryQuery
  ) {
    this.query = queryFor(input)
    this.key = JSON.stringify([source.key, this.query])
  }
  get current() {
    this.source.check()
    return this.state
  }
  close() {
    this.pending?.abort()
    this.state = undefined
    this.cursors.clear()
    this.listeners.clear()
  }
  private async request(input: BrowseRequest, signal: AbortSignal) {
    checkSignal(signal)
    this.source.check()
    const data = await this.source.browse(validateProtocolPayload('BrowseRequest', input), signal)
    this.source.check()
    checkSignal(signal)
    return checkedPage(input, data)
  }
  private async readIds(snapshot: Snapshot, entries: string[], signal: AbortSignal) {
    const request = {...this.query, listRevision: snapshot.revision, entries, limit: entries.length}
    const page = await this.request(request, signal)
    if (!page.reread || (page.total !== undefined && page.total !== snapshot.total) || page.items.length !== entries.length || page.items.some(item => !entries.includes(item.sourceEntryId))) stale()
    const lookup = new Map(page.items.map(item => [item.sourceEntryId, item]))
    return entries.map(id => lookup.get(id) ?? stale())
  }
  private async fetchPage(previous: Snapshot | undefined, signal: AbortSignal): Promise<BrowseResult> {
    if (!previous) return this.request(this.query, signal)
    const input = {...this.query, listRevision: previous.revision}
    if (previous.next) return this.request({...input, cursor: previous.next}, signal)
    const offset = previous.ids.length
    const part = await this.request({...input, orderOffset: offset}, signal)
    const ids = checkChunk(part, offset, previous).slice(0, this.query.limit ?? PROTOCOL_LIMITS.pageEntries)
    if (ids.some(id => previous.items.has(id)) || new Set(ids).size !== ids.length) stale()
    const items: ContentEntry[] = []
    for (let i = 0; i < ids.length; i += 32) items.push(...(await this.readIds(previous, ids.slice(i, i + 32), signal)))
    return {...part, order: previous.order, items}
  }
  private async update(previous: Snapshot | undefined, {signal}: RequestOptions) {
    checkSignal(signal)
    this.source.check()
    if (previous && previous !== this.state) stale()
    this.pending?.abort()
    const task = new AbortController()
    this.pending = task
    const stop = () => task.abort()
    signal?.addEventListener('abort', stop, {once: true})
    try {
      const page = await this.fetchPage(previous, task.signal)
      this.source.check()
      if (task !== this.pending || task.signal.aborted) stale()
      const cursors = previous ? new Set(this.cursors) : new Set<string>()
      if (page.next && cursors.has(page.next)) invalid('目录游标重复')
      if (page.next) cursors.add(page.next)
      const next = appendPage(this.source.key, this.key, page, previous)
      this.cursors = cursors
      this.state = next
      for (const notify of this.listeners) notify()
      return next
    } finally {
      signal?.removeEventListener('abort', stop)
      if (this.pending === task) this.pending = undefined
    }
  }
  refresh(options: RequestOptions = {}) {
    return this.update(undefined, options)
  }
  async more(expected: Snapshot, options: RequestOptions = {}) {
    if (expected !== this.current) stale()
    if (!expected.next && !(expected.order && expected.total !== undefined && expected.items.size < expected.total)) return expected
    try {
      return await this.update(expected, options)
    } catch (error) {
      if ((error as {code?: string})?.code === 'stale_context' && this.state === expected && !this.pending) {
        await this.refresh(options)
      }
      throw error
    }
  }
  private requireSnapshot(snapshot: Snapshot) {
    this.source.check()
    if (snapshot.owner !== this.source.key || snapshot.query !== this.key) stale()
  }
  private async ordered(snapshot: Snapshot, signal: AbortSignal) {
    const total = snapshot.total
    if (total === undefined || !snapshot.order) invalid('缺少顺序清单')
    const ids = [...snapshot.order.ids]
    if (!ids.length && total) invalid('空的顺序分块')
    while (ids.length < total) {
      const chunk = await this.request({...this.query, listRevision: snapshot.revision, orderOffset: ids.length}, signal)
      ids.push(...checkChunk(chunk, ids.length, snapshot))
    }
    if (ids.length !== total || new Set(ids).size !== total || snapshot.ids.some((id, i) => id !== ids[i])) invalid('目录顺序与已显示内容不一致')
    return ids
  }
  async freeze(snapshot: Snapshot, selected: string, signal: AbortSignal): Promise<FixedOrder> {
    this.requireSnapshot(snapshot)
    if (snapshot.continuous) invalid('连续目录使用追加播放')
    if (!snapshot.order && !snapshot.items.has(selected)) stale()
    let current = snapshot
    if (!snapshot.order) {
      while (current.next) current = await this.more(current, {signal})
    }
    const ids = snapshot.order ? await this.ordered(snapshot, signal) : [...current.ids]
    const digest = await orderDigest(ids)
    checkSignal(signal)
    this.source.check()
    if (current !== this.state || (snapshot.order && digest !== snapshot.order.digest)) stale()
    const index = ids.indexOf(selected)
    if (index < 0) stale()
    return {snapshot: current, ids: Object.freeze(ids), digest, index}
  }
  async range(order: FixedOrder, start: number, count: number, signal: AbortSignal) {
    const {snapshot} = order
    this.requireSnapshot(snapshot)
    checkSignal(signal)
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 0) invalid('读取位置无效')
    const ids = order.ids.slice(start, start + count)
    return this.entries(order, ids, signal)
  }
  async entries(order: FixedOrder, ids: readonly string[], signal: AbortSignal) {
    const {snapshot} = order
    this.requireSnapshot(snapshot)
    checkSignal(signal)
    const data = new Map<string, ContentEntry>()
    const missing = ids.filter(id => !snapshot.items.has(id))
    for (let offset = 0; offset < missing.length; offset += 32) {
      const entries = missing.slice(offset, offset + 32)
      const loaded = this.loaded.get(snapshot) ?? new WeakSet<ContentEntry>()
      this.loaded.set(snapshot, loaded)
      for (const item of await this.readIds(snapshot, entries, signal)) {
        data.set(item.sourceEntryId, item)
        loaded.add(item)
      }
    }
    return ids.map(id => snapshot.items.get(id) ?? data.get(id) ?? stale())
  }
  private checkEntry(snapshot: Snapshot, entry: ContentEntry) {
    this.requireSnapshot(snapshot)
    if (snapshot.items.get(entry.sourceEntryId) !== entry && !this.loaded.get(snapshot)?.has(entry)) stale()
  }
  async metadata(snapshot: Snapshot, entry: ContentEntry, kind: 'artwork' | 'lyrics' | 'details', signal: AbortSignal) {
    this.checkEntry(snapshot, entry)
    checkSignal(signal)
    if (!this.source.metadata) return
    const input = {directory: this.query.directory, listRevision: snapshot.revision, sourceEntryId: entry.sourceEntryId, ...(kind === 'artwork' && entry.artwork && {resource: entry.artwork})}
    const result = await this.source.metadata(kind, input, signal)
    this.source.check()
    checkSignal(signal)
    if (kind === 'artwork' && result !== null && (typeof result !== 'string' || result.length > 64)) invalid('封面需要返回当前来源的图片引用')
    return result
  }
  async resolve(snapshot: Snapshot, id: string, entry: ContentEntry, purpose: ResolveRequest['purpose'], signal: AbortSignal): Promise<ResolveResult> {
    this.checkEntry(snapshot, entry)
    checkSignal(signal)
    if (!this.source.resolve) throw new PluginError('unsupported', '来源未声明解析能力')
    const input = validateProtocolPayload('ResolveRequest', {directory: this.query.directory, listRevision: snapshot.revision, sourceEntryId: entry.sourceEntryId, purpose})
    const result = await this.source.resolve(id, input, signal)
    this.source.check()
    checkSignal(signal)
    return validateProtocolPayload('ResolveResult', result)
  }
}

// Bind manual choices to occurrence IDs, not to a title or shared track.
export class ContentBindings {
  private readonly choices = new Map<string, ResolveCandidate>()
  private key(snapshot: Snapshot, id: string) {
    return JSON.stringify([snapshot.owner, snapshot.query, snapshot.revision, id])
  }
  set(snapshot: Snapshot, id: string, value: ResolveCandidate) {
    this.choices.set(this.key(snapshot, id), validateProtocolPayload('ResolveCandidate', value))
  }
  get(snapshot: Snapshot, id: string) {
    return this.choices.get(this.key(snapshot, id))
  }
  clear() {
    this.choices.clear()
  }
}
