import type {PersistStorage, StorageValue} from 'zustand/middleware'
import {accountEpoch} from '../../services/accountScope'
import {QueueJournal} from './queueJournal'
import type {QueueDraft} from '../../domain/playbackQueue'
import {packQueueBase} from '../../domain/contentVisibility'
import {withoutLocalThumbnail, type Track} from '../../domain/track'
import {isOfflineVideoRow} from './offlinePlayback'

type SnapshotQueue = QueueDraft & {offlineQueue?: boolean}

function queueForOfflineSnapshot(queue: Track[], base: Track[]) {
  const baseById = new Map(base.map(track => [track.id, track]))
  return queue.flatMap(track => {
    const original = baseById.get(track.id)
    // A downloaded first part may have the same ID as its unresolved video.
    return original ? [isOfflineVideoRow(original) ? original : track] : []
  })
}

export function createPlayerSnapshotStorage<Draft extends SnapshotQueue>() {
  const shell = Boolean((globalThis as {isTauri?: boolean}).isTauri)
  const auxiliary = shell && ['lyrics', 'lyrics-unlock', 'tray'].includes(new URLSearchParams(window.location.search).get('window') ?? '')
  const journal = shell && !auxiliary ? new QueueJournal() : undefined
  let hydration: Promise<unknown> | undefined
  let persistTimer: ReturnType<typeof setTimeout> | undefined
  let pendingSnapshot: {key: string; value: StorageValue<Draft>} | undefined
  let snapshotQueue: Track[] | undefined
  let snapshotCurrent: string | undefined

  function flush() {
    clearTimeout(persistTimer)
    persistTimer = undefined
    const pending = pendingSnapshot
    pendingSnapshot = undefined
    if (!pending) return

    if (journal) {
      journal.write(pending.key, pending.value)
      return
    }
    const {queueBase, offlineQueue, ...state} = pending.value.state
    const base = queueBase ?? state.queue
    const queue = offlineQueue ? queueForOfflineSnapshot(state.queue, base) : state.queue
    const {queueOrder, hiddenQueueTracks} = packQueueBase(queue, base)
    const saved = {...state, queueOrder, hiddenQueueTracks: hiddenQueueTracks.map(withoutLocalThumbnail), queue: queue.map(withoutLocalThumbnail)}
    try {
      localStorage.setItem(pending.key, JSON.stringify({state: saved, version: pending.value.version}))
    } catch {
      /* Playback remains usable when storage is full. */
    }
  }

  const storage: PersistStorage<Draft> = {
    getItem(key) {
      const value = localStorage.getItem(key)
      const previous = value === null ? null : (JSON.parse(value) as StorageValue<Draft>)
      if (!journal) return previous
      const epoch = accountEpoch()
      const loading = journal.read(key, previous).catch((error: unknown) => {
        console.warn('BiliMusic: 读取本机播放队列失败', error)
        return epoch === 0 && epoch === accountEpoch() ? previous : null
      }) as Promise<StorageValue<Draft> | null>
      hydration = loading
      return loading
    },
    setItem(key, value) {
      if (auxiliary) return
      const {queue, current} = value.state
      const urgent = queue !== snapshotQueue || current?.id !== snapshotCurrent
      snapshotQueue = queue
      snapshotCurrent = current?.id
      pendingSnapshot = {key, value}
      if (urgent) flush()
      else persistTimer ??= setTimeout(flush, 1000)
    },
    removeItem(key) {
      if (pendingSnapshot?.key === key) {
        clearTimeout(persistTimer)
        persistTimer = undefined
        pendingSnapshot = undefined
      }
      localStorage.removeItem(key)
    }
  }
  return {storage, flush, journal, ready: () => hydration ?? Promise.resolve()}
}
