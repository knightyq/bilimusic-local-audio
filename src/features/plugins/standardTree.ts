import {ROOT_ID, type RemoteMutationRecord, type RemoteElementSerialization, MUTATION_TYPE_INSERT_CHILD as insert, MUTATION_TYPE_REMOVE_CHILD as remove, MUTATION_TYPE_UPDATE_PROPERTY as update} from '@remote-dom/core'
import {RemoteReceiver, type RemoteReceiverElement} from '@remote-dom/core/receivers'
import {PluginError, STANDARD_COMPONENTS, PROTOCOL_LIMITS, validateProtocolPayload} from '../../../packages/plugin-sdk/contract.mjs'
import type {StandardBatch, StandardChange, StandardNode, StandardReply} from '../../../packages/plugin-sdk/sdk.mjs'

export type Permission = (value: StandardNode) => boolean
type Row = {id: number; parent: number; children: number[]; value: StandardNode; actions: Record<string, string>}
type Forest = {rows: Map<number, Row>; roots: number[]}
type Packet = {batch: StandardBatch; full: boolean; last: boolean}
type Subscription = () => void
function empty(): Forest {
  return {rows: new Map(), roots: []}
}
function reject(): never {
  throw new PluginError('invalid_argument', '标准页面更新无效')
}
function stopped(): never {
  throw new PluginError('stale_context', '页面已失效')
}
const key = (id: number) => (id ? String(id) : ROOT_ID)

// Plan every mutation privately. No listener, receiver or host capability is
// touched until the final fragment has passed validation.
class Transaction {
  readonly graph: Forest
  readonly changes: RemoteMutationRecord[] = []
  readonly dirty = new Set<number>()
  private operations = 0
  private serialized = 0
  private bytes = 0
  account(batch: StandardBatch) {
    this.bytes += new TextEncoder().encode(JSON.stringify(batch)).length
    if (this.bytes > 8 * 1024 * 1024) reject()
  }
  constructor(
    readonly full: boolean,
    base: Forest,
    private readonly allowed: Permission
  ) {
    this.graph = full ? empty() : {rows: new Map(base.rows), roots: base.roots}
  }
  private get(id: number) {
    return this.graph.rows.get(id) ?? reject()
  }
  private edit(id: number) {
    if (!this.dirty.has(id)) {
      const row = this.get(id)
      this.graph.rows.set(id, {...row, children: row.children.slice(), actions: {...row.actions}})
      this.dirty.add(id)
    }
    return this.get(id)
  }
  private children(parent: number) {
    if (parent) {
      const target = this.edit(parent)
      if (!STANDARD_COMPONENTS[target.value.component].children) reject()
      return target.children
    }
    if (!this.dirty.has(0)) {
      this.graph.roots = this.graph.roots.slice()
      this.dirty.add(0)
    }
    return this.graph.roots
  }
  private serialize(id: number, depth = 1): RemoteElementSerialization {
    if (++this.serialized > PROTOCOL_LIMITS.nodes * 8 || depth > PROTOCOL_LIMITS.depth) reject()
    const row = this.get(id)
    return {type: 1, id: key(id), element: 'bm-' + row.value.component.toLowerCase(), properties: {model: row.value}, children: row.children.map(child => this.serialize(child, depth + 1))}
  }
  private detach(row: Row) {
    const siblings = this.children(row.parent)
    const index = siblings.indexOf(row.id)
    if (index < 0) reject()
    siblings.splice(index, 1)
    this.changes.push([remove, key(row.parent), index])
  }
  private drop(id: number) {
    const pending = [id]
    while (pending.length) {
      const current = pending.pop()!
      pending.push(...this.get(current).children)
      this.graph.rows.delete(current)
      this.dirty.add(current)
    }
  }
  private place(row: Row, parent: number, index: number) {
    let depth = 1
    for (let id = parent; id; id = this.get(id).parent) {
      if (id === row.id || ++depth > PROTOCOL_LIMITS.depth) reject()
    }
    const children = this.children(parent)
    if (index > children.length) reject()
    row.parent = parent
    children.splice(index, 0, row.id)
    this.changes.push([insert, key(parent), this.serialize(row.id, depth), index])
  }
  apply(change: StandardChange) {
    if (++this.operations > PROTOCOL_LIMITS.nodes * 8) reject()
    const {kind, node} = change
    if (kind === 'create') {
      if (!this.allowed(change.value) || this.graph.rows.size >= PROTOCOL_LIMITS.nodes || this.graph.rows.has(node)) reject()
      this.graph.rows.set(node, {id: node, parent: -1, children: [], value: change.value, actions: {}})
      this.dirty.add(node)
      return
    }
    const row = this.edit(node)
    if (kind === 'insert') {
      if (row.parent !== -1) reject()
      this.place(row, change.parent, change.index)
      return
    }
    if (row.parent === -1) reject()
    this.mutate(row, change)
  }
  private mutate(row: Row, change: Exclude<StandardChange, {kind: 'create' | 'insert'}>) {
    const {kind, node} = change
    switch (kind) {
      case 'move':
        this.detach(row)
        this.place(row, change.parent, change.index)
        break
      case 'remove':
        this.detach(row)
        this.drop(node)
        break
      case 'text':
      case 'update': {
        const value = kind === 'text' ? {component: 'Text' as const, props: {...row.value.props, value: change.value}} : change.value
        if (value.component !== row.value.component || !this.allowed(value)) reject()
        row.value = value
        this.changes.push([update, key(node), 'model', value])
        break
      }
      case 'listen':
      case 'unlisten': {
        const events: readonly string[] = STANDARD_COMPONENTS[row.value.component].events
        if (!events.includes(change.event)) reject()
        if (kind === 'listen') row.actions[change.event] = change.action
        else delete row.actions[change.event]
        break
      }
    }
  }
  check() {
    const used = new Set<string>()
    for (const row of this.graph.rows.values()) {
      if (row.parent < 0 || !this.allowed(row.value)) reject()
      for (const action of Object.values(row.actions)) {
        if (used.has(action)) reject()
        used.add(action)
      }
    }
  }
}

export class StandardTree {
  private receiver = new RemoteReceiver()
  private graph = empty()
  private pending?: Transaction
  private subscriptions = new Map<number | 'commit', Set<Subscription>>()
  private sequence = 0
  private revision = '0'
  private closed = false
  private failures = 0
  private recovery = false
  private generation = 0
  private rejection?: PluginError
  constructor(
    readonly page: string,
    private readonly allowed: Permission
  ) {}
  get roots() {
    return this.graph.roots as readonly number[]
  }
  get size() {
    return this.graph.rows.size
  }
  get listeners() {
    return this.subscriptions.size
  }
  get incomplete() {
    return this.recovery || Boolean(this.pending)
  }
  get failed() {
    return this.failures >= 2
  }
  get failure() {
    return this.rejection
  }
  row(id: number) {
    return this.graph.rows.get(id)
  }
  model(id: number) {
    return this.receiver.get<RemoteReceiverElement>({id: key(id)})?.properties.model as StandardNode | undefined
  }
  subscribe(id: number | 'commit', callback: Subscription) {
    if (this.closed) stopped()
    const group = this.subscriptions.get(id) ?? new Set()
    group.add(callback)
    this.subscriptions.set(id, group)
    return () => {
      group.delete(callback)
      if (!group.size && this.subscriptions.get(id) === group) this.subscriptions.delete(id)
    }
  }
  private reply(kind: StandardReply['kind']): StandardReply {
    return {kind, page: this.page, sequence: this.sequence, revision: this.revision}
  }
  private commit(transaction: Transaction) {
    transaction.check()
    const next = transaction.full ? new RemoteReceiver() : this.receiver
    next.connection.mutate(transaction.changes)
    this.graph = transaction.graph
    this.receiver = next
    this.pending = undefined
    this.failures = 0
    this.recovery = false
    this.rejection = undefined
    this.generation++
    for (const [id, callbacks] of this.subscriptions) if (id === 'commit' || transaction.full || transaction.dirty.has(id)) for (const notify of callbacks) notify()
  }
  receive(packet: Packet): StandardReply {
    if (this.closed || this.failed) stopped()
    try {
      const {batch, full, last} = packet
      validateProtocolPayload('StandardBatch', batch)
      if (typeof full !== 'boolean' || typeof last !== 'boolean' || batch.page !== this.page || batch.sequence !== this.sequence + 1 || batch.baseRevision !== this.revision || batch.revision === this.revision) reject()
      if ((this.pending && full !== this.pending.full) || (this.recovery && !full)) reject()
      const transaction = (this.pending ??= new Transaction(full, this.graph, this.allowed))
      transaction.account(batch)
      for (const change of batch.changes) transaction.apply(change)
      if (last) this.commit(transaction)
      this.sequence = batch.sequence
      this.revision = batch.revision
      return this.reply('ack')
    } catch (error) {
      this.pending = undefined
      this.rejection = error instanceof Error && typeof (error as PluginError).code === 'string' ? (error as PluginError) : undefined
      if (this.recovery) this.failures++
      this.recovery = true
      return this.reply('resync')
    }
  }
  retry() {
    if (this.closed) stopped()
    this.failures = 0
    this.pending = undefined
    this.recovery = true
    this.rejection = undefined
    return this.reply('resync')
  }
  action(id: number, event: string, entry?: string) {
    const row = this.row(id) ?? stopped()
    const action = row.actions[event] ?? stopped()
    const generation = this.generation
    let consumed = false
    const props = row.value.props
    if (('disabled' in props && props.disabled) || ('sourceEntryId' in props && props.sourceEntryId !== entry)) stopped()
    return (value?: unknown) => {
      if (consumed || this.closed || this.pending || this.recovery || this.generation !== generation || !this.allowed(row.value)) stopped()
      consumed = true
      return {kind: 'event', page: this.page, revision: this.revision, action, event, entry, value}
    }
  }
  close() {
    this.closed = true
    this.pending = undefined
    this.subscriptions.clear()
    this.receiver = new RemoteReceiver()
    this.graph = empty()
  }
}
