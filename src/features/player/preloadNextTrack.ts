import {useOfflinePlayback} from './offlinePlayback'
import {invoke} from '@tauri-apps/api/core'
import {inDesktopShell} from '../../services/desktopApi'
import {accountEpoch} from '../../services/accountScope'
import {entryPlayer, prepareSeasonQueueEntry, usePlayerStore} from './playerStore'

function successor(state: ReturnType<typeof usePlayerStore.getState>) {
  const {current, queue, occurrences, status, shuffled, repeatMode, progressSeconds, durationSeconds} = state
  if (useOfflinePlayback.getState().offline || !current || status !== 'playing' || durationSeconds <= 0 || repeatMode === 'one') return
  if (progressSeconds < 3 && durationSeconds - progressSeconds > 20) return
  if (occurrences) return entryPlayer.peek()?.track
  if (shuffled) return
  const index = queue.findIndex(track => track.id === current.id)
  if (index >= 0) return queue[index + 1] ?? (repeatMode === 'all' ? queue[0] : undefined)
}
export function startPreloadingNextTrack() {
  if (!inDesktopShell) return
  let active = true
  let scheduled = ''
  let timer: number | undefined

  function update() {
    if (!active) return
    const state = usePlayerStore.getState()
    const current = state.current
    const next = successor(state)
    const source = next?.id !== current?.id && next?.source.provider === 'bilibili' ? next.source : undefined
    const key = source ? `${current?.id}:${source.bvid}:${source.cid}` : ''
    if (scheduled === key) return
    scheduled = key
    window.clearTimeout(timer)
    if (!source || !next) return

    // Warm one predictable successor after playback settles. The backend caps
    // media prefetch to the first/last cache block and reuses normal range requests.
    const entry = next
    const epoch = accountEpoch()
    timer = window.setTimeout(() => {
      void (async () => {
        if (!active || scheduled !== key || epoch !== accountEpoch()) return
        const target = entry.resolveParts ? (await prepareSeasonQueueEntry(entry, () => active))?.source : source
        if (!active || scheduled !== key || epoch !== accountEpoch()) return
        if (target && target.cid > 0) await invoke('bili_warm_playback', {bvid: target.bvid, cid: target.cid})
      })().catch(() => undefined)
    }, 800)
  }

  const unsubscribePlayer = usePlayerStore.subscribe((state, previous) => {
    if (
      state.occurrences !== previous.occurrences ||
      state.current?.id !== previous.current?.id ||
      state.queue !== previous.queue ||
      state.status !== previous.status ||
      state.repeatMode !== previous.repeatMode ||
      state.shuffled !== previous.shuffled ||
      Math.floor(state.progressSeconds) !== Math.floor(previous.progressSeconds)
    )
      update()
  })
  const unsubscribeOffline = useOfflinePlayback.subscribe((state, previous) => {
    if (state.offline !== previous.offline) update()
  })
  document.addEventListener('visibilitychange', update)
  update()
  return () => {
    active = false
    window.clearTimeout(timer)
    document.removeEventListener('visibilitychange', update)
    unsubscribePlayer()
    unsubscribeOffline()
  }
}
