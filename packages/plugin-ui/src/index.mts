import {Window} from '@remote-dom/polyfill'
import {bindings, limits, type Models} from './registry.mjs'
import {transfer, type Change} from './transfer.mjs'

export type {Models} from './registry.mjs'
export type StandardAction<T = unknown> = {action: string; payload?: T; navigation?: 'push'}

type Binding = {
  readonly events: readonly string[]
  readonly children: boolean
  readonly capability?: string
}

const components = new Map<string, {name: keyof Models; schema: Binding}>()
for (const [name, schema] of Object.entries(bindings) as [keyof Models, Binding][]) {
  components.set('bm-' + name.toLowerCase(), {name, schema})
}

let domReady = false

// Importing this module must stay free of DOM side effects: the build tool
// evaluates it in Node to read component metadata without a QuickJS host.
// Create the Remote DOM globals and register the custom elements only when a
// view actually mounts.
function ensureDom() {
  if (domReady) return
  if (typeof document === 'undefined') Window.setGlobalThis(new Window())
  for (const tag of components.keys()) {
    if (!customElements.get(tag)) {
      customElements.define(
        tag,
        class extends HTMLElement {
          model: Record<string, unknown> = {}
        }
      )
    }
  }
  domReady = true
}

export type View<T> = (page: string, initial: T) => Promise<(message: unknown) => Promise<unknown>>
type Lifecycle<T> = {update?: (value: T) => unknown; close?: () => unknown}

export function element<K extends keyof Models>(component: K, model: Models[K], ...children: Element[]): HTMLElement {
  ensureDom()
  const el = document.createElement('bm-' + component.toLowerCase()) as HTMLElement & {model: Models[K]}
  el.model = model
  el.append(...children)
  return el
}

type TreeRow = {
  node: number
  parent: number
  value: {component: string; props: Record<string, unknown>}
  listeners: Record<string, string>
  children: number[]
  serialized: string
}
type Tree = {nodes: Map<number, TreeRow>; children: number[]; callbacks: Map<string, (value: unknown) => unknown>}

function readTree(root: Element, identity: (el: Element) => number): Tree {
  const nodes = new Map<number, TreeRow>()
  const callbacks = new Map<string, (value: unknown) => unknown>()
  function visit(el: Element, parent: number, depth: number): number {
    if (depth > limits.depth || nodes.size >= limits.nodes) throw new RangeError('Standard view too large')
    const node = identity(el)
    const tag = components.get(el.localName)
    if (!tag) throw new Error('Unsupported standard component')
    const {name: component, schema} = tag
    const props: Record<string, unknown> = {...((el as HTMLElement & {model?: Record<string, unknown>}).model ?? {})}
    delete props.children
    const listeners: Record<string, string> = {}
    for (const event of schema.events) {
      const key = 'on' + event[0].toUpperCase() + event.slice(1)
      const handler = props[key]
      delete props[key]
      if (handler == null) continue
      if (typeof handler !== 'function') throw new TypeError(key)
      const action = node + '-' + event
      listeners[event] = action
      callbacks.set(action, handler as (value: unknown) => unknown)
    }
    const value = {component, props}
    const row: TreeRow = {node, parent, value, listeners, children: [], serialized: JSON.stringify(value)}
    nodes.set(node, row)
    for (const child of el.children) row.children.push(visit(child, node, depth + 1))
    return node
  }
  const children = Array.from(root.children, el => visit(el, 0, 1))
  return {nodes, children, callbacks}
}

// Track DOM identity, including moves within and between keyed lists.
// Detach a subtree only after moving all descendants that survive it.
function diff(previous: Tree, next: Tree): Change[] {
  const changes: Change[] = []
  const groups = new Map<number, number[]>([[0, previous.children.slice()]])
  for (const row of previous.nodes.values()) groups.set(row.node, row.children.slice())
  function updateValue(node: number, row: TreeRow, old?: TreeRow) {
    const {value} = row
    if (!old) {
      changes.push({kind: 'create', node, value})
      groups.set(node, [])
    } else if (old.serialized !== row.serialized) {
      changes.push(
        value.component === 'Text' && Object.keys(value.props).length === 1 && Object.keys(old.value.props).length === 1
          ? {kind: 'text', node, value: value.props.value}
          : {kind: 'update', node, value}
      )
    }
  }
  function place(node: number, old: TreeRow | undefined, parent: number, group: number[], index: number) {
    if (!old || old.parent !== parent || group[index] !== node) {
      if (old) {
        const siblings = groups.get(old.parent)!
        siblings.splice(siblings.indexOf(node), 1)
      }
      group.splice(index, 0, node)
      changes.push({kind: old ? 'move' : 'insert', node, parent, index})
    }
  }
  function listen(node: number, listeners: Record<string, string>, old?: Record<string, string>) {
    for (const event of Object.keys(old ?? {})) if (!listeners[event]) changes.push({kind: 'unlisten', node, event})
    for (const [event, action] of Object.entries(listeners)) if (!old?.[event]) changes.push({kind: 'listen', node, event, action})
  }
  function walk(parent: number, children: number[]) {
    const group = groups.get(parent)!
    for (const [index, node] of children.entries()) {
      const old = previous.nodes.get(node)
      const row = next.nodes.get(node)!
      updateValue(node, row, old)
      place(node, old, parent, group, index)
      listen(node, row.listeners, old?.listeners)
      walk(node, row.children)
    }
  }
  walk(0, next.children)
  for (const {node, parent} of previous.nodes.values())
    if (!next.nodes.has(node) && (!parent || next.nodes.has(parent))) changes.push({kind: 'remove', node})
  return changes
}

export function defineView<T>(mount: (root: HTMLElement, initial: T) => void | Lifecycle<T> | Promise<void | Lifecycle<T>>): View<T> {
  return async function open(page: string, initial: T) {
    ensureDom()
    const root = document.createElement('div')
    const lifecycle = await mount(root, initial)
    const empty: Tree = {children: [], nodes: new Map(), callbacks: new Map()}
    let tree = empty
    let nextId = 0
    const ids = new WeakMap<Element, number>()
    const identity = (el: Element) => {
      if (!ids.has(el)) ids.set(el, ++nextId)
      return ids.get(el)!
    }
    const channel = transfer(page)
    let closed = false
    return async (raw: unknown) => {
      const message = raw as {kind?: string; action?: string; revision?: string; sequence?: number; value?: unknown}
      if (closed) throw new Error('Closed page')
      const {kind} = message
      if (kind === 'close') {
        closed = true
        tree = empty
        channel.clear()
        await lifecycle?.close?.()
        root.replaceChildren()
        return null
      }
      if (kind === 'ack') return channel.ack({sequence: message.sequence as number, revision: message.revision as string})
      const full = kind === 'resync'
      if (full) channel.reset({sequence: message.sequence as number, revision: message.revision as string})
      if (channel.pending) throw new Error('Unacknowledged batch')
      let result
      if (kind === 'event') {
        const callback = tree.callbacks.get(message.action as string)
        if (!callback || message.revision !== channel.revision) throw new Error('Stale action')
        result = await callback(message.value)
      } else if (kind === 'state') await lifecycle?.update?.(message.value as T)
      else if (kind !== 'open' && !full) throw new Error('Unknown view message')
      await Promise.resolve()
      const next = readTree(root, identity)
      const changes = diff(full ? empty : tree, next)
      tree = next
      return {...channel.send(changes, full), result}
    }
  }
}
