import {orderDigest, type ContentBindings, type ContentDirectory, type FixedOrder, type Snapshot} from './content'
import type {ContentEntry, ResolveCandidate} from '../../../packages/plugin-sdk/sdk.mjs'
import type {Occurrence} from '../../domain/playbackQueue'
import {newQueue} from '../../domain/playbackQueue'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {QueueSourceAdapter} from '../player/entryPlayer'
import type {Track} from '../../domain/track'
type Owner = {
  plugin: string
  digest: string
  signal: AbortSignal
  bindings: ContentBindings
}
export type Candidate = ResolveCandidate | Extract<NonNullable<ContentEntry['playback']>, {kind: 'match'}>
export type Materialize = (input: Candidate, signal: AbortSignal) => Promise<Track | undefined>

async function fixed(directory: ContentDirectory, shown: Snapshot, id: string, signal: AbortSignal): Promise<FixedOrder> {
  if (!shown.continuous) return directory.freeze(shown, id, signal)
  const index = shown.ids.indexOf(id)
  if (index < 0) throw new Error('列表已更新')
  const digest = await orderDigest(shown.ids)
  return {snapshot: shown, ids: shown.ids, index, digest}
}

export async function prepareSource(owner: Owner, directory: ContentDirectory, shown: Snapshot, selected: string, signal: AbortSignal, materialize: Materialize) {
  const order = await fixed(directory, shown, selected, signal)
  let current = order.snapshot
  if (signal.aborted || owner.signal.aborted || directory.current !== current) throw new Error('列表已更新')
  const id = requireRandomUuid()
  const indices = new Map(order.ids.map((key, i) => [key, i]))
  const loaded = new Map(current.items)
  // An HTML view can select an occurrence outside the host’s first page.
  // Validate its identity and permissions before replacing the installed queue.
  if (!loaded.has(selected)) {
    const [item] = await directory.entries(order, [selected], signal)
    if (signal.aborted || owner.signal.aborted || directory.current !== current) throw new Error('列表已更新')
    loaded.set(selected, item)
  }
  const choices = new Map(order.ids.map(key => [key, owner.bindings.get(current, key)]))
  const occurrence = (sourceEntryId: string): Occurrence => ({
    sourceEntryId,
    sourceId: id,
    queueEntryId: requireRandomUuid(),
    bindingVersion: 0,
    status: 'pending',
    content: choices.has(sourceEntryId) && choices.get(sourceEntryId) && loaded.has(sourceEntryId) ? {...loaded.get(sourceEntryId)!, playback: choices.get(sourceEntryId)} : loaded.get(sourceEntryId),
    manual: choices.get(sourceEntryId) ? true : undefined
  })
  const adapter: QueueSourceAdapter = {
    signal: owner.signal,
    origin: {plugin: owner.plugin, digest: owner.digest, query: directory.query, listRevision: current.revision, orderDigest: order.digest, continuous: current.continuous},
    async details(ids, cancel) {
      const missing = ids.filter(key => !loaded.has(key))
      if (missing.length) {
        if (missing.some(key => !indices.has(key))) throw new Error('条目不在所选列表')
        for (const item of await directory.entries(order, missing, cancel)) loaded.set(item.sourceEntryId, item)
      }
      return ids.map(key => loaded.get(key)!)
    },
    async resolve(entry, cancel) {
      const key = entry.sourceEntryId
      const target = choices.get(key) ?? entry.playback
      if (!target || cancel.aborted || owner.signal.aborted) return
      if (target.kind !== 'resolve') return materialize(target, cancel)
      const result = await directory.resolve(current, target.resolver, entry, 'play', cancel)
      if (result.kind === 'unavailable') return
      const choice = result.kind === 'candidates' ? result.items[0] : result
      if (choice && !cancel.aborted && !owner.signal.aborted) return materialize(choice, cancel)
    },
    more: current.continuous
      ? async cancel => {
          if (!current.next) return []
          const next = directory.current === current ? await directory.more(current, {signal: cancel}) : directory.current
          if (!next || next.revision !== current.revision || !next.continuous || current.ids.some((key, index) => next.ids[index] !== key)) throw new Error('连续列表已更新')
          const added = next.ids.slice(current.ids.length)
          const digest = await orderDigest(next.ids)
          if (cancel.aborted || owner.signal.aborted || current === next) return []
          current = next
          adapter.origin = {...adapter.origin, orderDigest: digest}
          for (const key of added) {
            choices.set(key, owner.bindings.get(next, key))
            loaded.set(key, next.items.get(key)!)
          }
          return added.map(occurrence)
        }
      : undefined
  }
  const rows = order.ids.map(occurrence)
  const queue = newQueue(rows, rows[order.index].queueEntryId, {[id]: adapter.origin})
  return {queue, id, adapter}
}
