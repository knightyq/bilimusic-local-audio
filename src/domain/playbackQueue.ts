import type {ContentEntry, BrowseRequest} from '../../packages/plugin-sdk/sdk.mjs'
import type {Track} from './track'
import {requireRandomUuid} from '../shared/randomUuid'

export type QueueOrigin = {
  plugin: string
  digest: string
  query: Pick<BrowseRequest, 'directory' | 'filters' | 'sort'>
  listRevision: string
  orderDigest: string
  continuous?: boolean
}
export type Occurrence = {
  queueEntryId: string
  sourceEntryId: string
  sourceId?: string
  bindingVersion: number
  status: 'ready' | 'pending' | 'resolving' | 'unavailable'
  content?: ContentEntry
  track?: Track
  manual?: boolean
  hidden?: boolean
}
export type EntryQueue = {
  queueId: string
  revision: number
  sources: Record<string, QueueOrigin>
  entries: Occurrence[]
  current?: string
  requested?: string[]
  managed?: boolean
}

export const queueToken = (queue: EntryQueue) => queue.queueId + '/' + queue.revision
export function newQueue(entries: Occurrence[], current?: string, sources: EntryQueue['sources'] = {}): EntryQueue {
  return {queueId: requireRandomUuid(), revision: 1, entries, current, sources, managed: true}
}
export function trackOccurrence(track: Track, entryId = requireRandomUuid()): Occurrence {
  return {queueEntryId: entryId, sourceEntryId: track.importedEntry?.entryId ?? track.id, track, bindingVersion: 0, status: 'ready'}
}

type Edit = {kind: 'move'; id: string; where: number | 'next' | 'last'} | {kind: 'insert'; rows: Occurrence[]; sources?: EntryQueue['sources']; where: number | 'next' | 'last'} | {kind: 'remove'; ids: string[]} | {kind: 'reverse'} | {kind: 'order'; ids: string[]}

function place(entries: Occurrence[], current: string | undefined, where: number | 'next' | 'last') {
  if (where === 'next') return entries.findIndex(row => row.queueEntryId === current) + 1
  if (where === 'last') return entries.length
  if (!Number.isSafeInteger(where) || where < 0 || where > entries.length) throw new RangeError('无效队列位置')
  return where
}
function ordered(entries: Occurrence[], ids: string[]) {
  const map = new Map(entries.map(row => [row.queueEntryId, row]))
  if (ids.length !== map.size || new Set(ids).size !== ids.length) throw new RangeError('队列顺序已变化')
  return ids.map(id => {
    const row = map.get(id)
    if (!row) throw new RangeError('队列项已失效')
    return row
  })
}
function applyEdit(queue: EntryQueue, edit: Edit) {
  const {entries, current} = queue
  switch (edit.kind) {
    case 'reverse':
      return [...entries].reverse()
    case 'order':
      return ordered(entries, edit.ids)
    case 'remove': {
      const drop = new Set(edit.ids)
      const next = entries.filter(row => !drop.has(row.queueEntryId))
      if (!drop.size || drop.size !== edit.ids.length || next.length + drop.size !== entries.length) throw new RangeError('队列项已变化')
      return next
    }
    case 'move': {
      const i = entries.findIndex(e => e.queueEntryId === edit.id)
      if (i < 0 || (edit.where === 'next' && edit.id === current)) throw new RangeError('队列项已失效')
      const result = entries.slice()
      const [moving] = result.splice(i, 1)
      result.splice(place(result, current, edit.where), 0, moving)
      return result
    }
    case 'insert': {
      const result = entries.slice()
      result.splice(place(result, current, edit.where), 0, ...edit.rows)
      if (!edit.rows.length || new Set(result.map(r => r.queueEntryId)).size !== result.length) throw new RangeError('队列项重复')
      return result
    }
  }
}

export function editEntries(queue: EntryQueue, expected: string, edit: Edit): EntryQueue {
  if (queueToken(queue) !== expected) throw new Error('队列已更新')
  const entries = applyEdit(queue, edit)
  const remaining = new Set(entries.map(row => row.queueEntryId))
  const sources = edit.kind === 'insert' ? {...queue.sources, ...edit.sources} : {...queue.sources}
  const used = new Set(entries.map(row => row.sourceId))
  for (const id of Object.keys(sources)) if (!used.has(id)) delete sources[id]
  const current = queue.current && remaining.has(queue.current) ? queue.current : undefined
  let requested = queue.requested?.filter(id => remaining.has(id))
  if (edit.kind === 'move' || edit.kind === 'reverse' || edit.kind === 'order') requested = undefined
  if (edit.kind === 'insert' && edit.where === 'next') requested = [...edit.rows.map(r => r.queueEntryId), ...(requested ?? [])]
  return {...queue, managed: true, revision: queue.revision + 1, entries, sources, current, requested}
}

export function replaceOccurrence(queue: EntryQueue, id: string, version: number, change: Partial<Pick<Occurrence, 'status' | 'content' | 'track' | 'manual'>>): EntryQueue {
  const index = queue.entries.findIndex(e => e.queueEntryId === id)
  const before = queue.entries[index]
  if (!before || before.bindingVersion !== version) return queue
  const next = {...before, ...change, bindingVersion: version + ('track' in change ? 1 : 0)}
  if ((next.status === 'ready') !== !!next.track) throw new Error('队列来源与状态不匹配')
  const entries = queue.entries.slice()
  entries[index] = next
  return {...queue, entries, revision: queue.revision + 1}
}

export function readyTracks(queue: EntryQueue) {
  return queue.entries.flatMap(row => (row.track && !row.hidden ? [row.track] : []))
}

export type QueueDraft = {
  queue: Track[]
  current: Track | null
  queueBase?: Track[]
  queueOrder?: string[]
  hiddenQueueTracks?: Track[]
  currentIndex?: number
  queueId?: string
  occurrences?: EntryQueue
}

// The old player stores a base order plus hidden rows. Consume each ID once
// per position, including repeated occurrences in older snapshots.
function baseRows(state: QueueDraft) {
  if (state.queueBase) return state.queueBase
  if (!state.queueOrder) return state.queue
  const buckets = new Map<string, Track[]>()
  for (const item of [...state.queue, ...(state.hiddenQueueTracks ?? [])]) {
    const bucket = buckets.get(item.id) ?? []
    bucket.push(item)
    buckets.set(item.id, bucket)
  }
  const rows: Track[] = []
  for (const id of state.queueOrder) {
    const track = buckets.get(id)?.shift()
    if (track) rows.push(track)
  }
  return rows.concat(...buckets.values())
}

export function legacyQueue(state: QueueDraft, previous?: EntryQueue): EntryQueue {
  const queueId = state.queueId ?? requireRandomUuid()
  const tracks = baseRows(state)
  const active = new Set(state.queue.map(t => t.id))
  const kept = new Map(previous?.queueId === queueId ? previous.entries.map(row => [row.track?.id, row.queueEntryId]) : [])
  const entries = tracks.map((t, i) => {
    const row = trackOccurrence(t, kept.get(t.id) ?? queueId + '-' + (previous?.revision ?? 0) + '-' + i)
    kept.delete(t.id)
    if (!active.has(t.id)) row.hidden = true
    return row
  })
  const chosen = state.currentIndex !== undefined && tracks[state.currentIndex]?.id === state.current?.id ? state.currentIndex : tracks.findIndex(t => t.id === state.current?.id)
  const current = entries[chosen]?.queueEntryId
  const managed = new Set(tracks.map(t => t.id)).size !== tracks.length
  const revision = previous?.queueId === queueId ? previous.revision + 1 : 1
  return {queueId, revision, current, sources: {}, entries, managed}
}
