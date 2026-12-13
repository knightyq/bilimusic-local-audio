import type {EntryQueue, Occurrence} from '../../domain/playbackQueue'
import type {Track} from '../../domain/track'
import type {ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {ShuffleDeck, type ShuffleState} from '../../domain/shuffle'
import {orderedQueueTarget} from '../../domain/contentVisibility'
import {nextRequestedId} from '../../domain/playNext'

export type State = {occurrences?: EntryQueue; shuffled: boolean; shuffleState?: ShuffleState; repeatMode: 'off' | 'all' | 'one'}
export type Resolved = {track?: Track; content?: ContentEntry; ref?: string}
export type ResolveTask = (queue: EntryQueue, row: Occurrence, signal: AbortSignal, prefetch: boolean) => Promise<Resolved | undefined>
export const rowKey = (row: Occurrence) => row.queueEntryId
export const visibleRows = (q: EntryQueue) => q.entries.filter(row => !row.hidden)
function requestedIds(q: EntryQueue, rows: Occurrence[]) {
  const requests = q.requested?.map((id, ticket) => ({id, ticket}))
  return nextRequestedId(
    requests,
    rows.map(row => ({id: row.queueEntryId})),
    q.current
  )
}
export function targetEntry(state: State, direction: -1 | 1, ended: boolean, deck: ShuffleDeck) {
  const q = state.occurrences
  if (!q) return
  const rows = visibleRows(q)
  if (ended && state.repeatMode === 'one' && rows.some(row => row.queueEntryId === q.current)) return q.current
  const next = direction === 1 ? requestedIds(q, rows) : undefined
  if (next) return next
  if (state.shuffled) {
    const items = rows.map(row => ({id: row.queueEntryId, bvid: row.track?.source.bvid ?? row.sourceEntryId, artist: row.track?.artist ?? row.content?.artists?.join(' / ') ?? ''}))
    return deck.target(items, q.current ?? '', direction)
  }
  return orderedQueueTarget(q.entries.map(rowKey), rows.map(rowKey), q.current ?? '', direction, !ended || state.repeatMode === 'all')
}

type Step = {id: string; shuffle?: ShuffleState}
export class OrderWindow {
  private steps: Step[] = []
  private current?: string
  private queueId?: string
  private shuffled?: boolean
  private mode?: string
  reset() {
    this.steps = []
  }
  peek(state: State) {
    const q = state.occurrences
    if (!q?.current || state.repeatMode === 'one') return []
    if (this.queueId === q.queueId && this.current === q.current && state.shuffled === this.shuffled && state.repeatMode === this.mode && this.steps.length) return this.steps
    this.queueId = q.queueId
    this.current = q.current
    this.shuffled = state.shuffled
    this.mode = state.repeatMode
    const deck = new ShuffleDeck(Math.random, state.shuffleState)
    let occurrences = q
    this.steps = []
    for (let n = 0; n < 2; n++) {
      const id = targetEntry({...state, occurrences}, 1, true, deck)
      if (!id || id === q.current || this.steps.some(step => step.id === id)) break
      this.steps.push({id, shuffle: state.shuffled ? deck.snapshot() : undefined})
      occurrences = {...q, current: id, requested: occurrences.requested?.filter(key => key !== id)}
    }
    return this.steps
  }
  choose(state: State, direction: 1 | -1, ended: boolean): Step | undefined {
    if (direction === 1) {
      const step = this.peek(state)[0]
      if (step) return step
    }
    const deck = new ShuffleDeck(Math.random, state.shuffleState)
    const id = targetEntry(state, direction, ended, deck)
    if (id) return {id, shuffle: state.shuffled ? deck.snapshot() : undefined}
  }
}

type Pending = {controller: AbortController; version: number; result: Promise<Resolved | undefined>}
export class Matches {
  private running = new Map<string, Pending>()
  private used = new Set<string>()
  retain(ids: string[]) {
    for (const [id, job] of this.running)
      if (!ids.includes(id)) {
        this.running.delete(id)
        job.controller.abort()
      }
    this.used = new Set([...this.used].filter(id => ids.includes(id)))
  }
  cancel(id: string) {
    this.running.get(id)?.controller.abort()
    this.running.delete(id)
    this.used.delete(id)
  }
  get(row: Occurrence, run: (signal: AbortSignal) => Promise<Resolved | undefined>) {
    const id = row.queueEntryId
    const previous = this.running.get(id)
    if (previous?.version === row.bindingVersion) return previous
    this.cancel(id)
    const controller = new AbortController()
    const result = run(controller.signal).finally(() => {
      if (this.running.get(id)?.controller === controller) this.running.delete(id)
    })
    const task = {result, controller, version: row.bindingVersion}
    this.running.set(id, task)
    return task
  }
  schedule(rows: Occurrence[], run: (row: Occurrence, signal: AbortSignal) => Promise<Resolved | undefined>, save: (row: Occurrence, answer: Resolved) => void) {
    this.retain(rows.map(rowKey))
    for (const row of rows) {
      if (row.track || row.status === 'unavailable' || this.used.has(row.queueEntryId)) continue
      const task = this.get(row, signal => run(row, signal))
      this.used.add(row.queueEntryId)
      void task.result
        .then(answer => {
          if (answer?.track && !task.controller.signal.aborted) save(row, answer)
          return undefined
        })
        .catch(() => undefined)
    }
  }
}
