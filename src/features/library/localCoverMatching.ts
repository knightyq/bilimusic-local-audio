import {useSyncExternalStore} from 'react'
import type {QueryClient} from '@tanstack/react-query'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, listLocalAudio, matchLocalAudioCover, type LocalAudioEntry} from '../../services/desktopApi'
import {accountQueryKey} from '../../services/queryKeys'
import {usePlayerStore} from '../player/playerStore'

export const localAudioPresentationKey = (entry: LocalAudioEntry) => accountQueryKey('local-audio-thumbnail', entry.uri, entry.modifiedAt)

type State = {scope?: 'settings' | 'library'; busy: boolean; stopping: boolean; message: string; failed: boolean}
const idle: State = {busy: false, stopping: false, message: '', failed: false}
let snapshot = idle
let cancel = false
const listeners = new Set<() => void>()
function set(state: State) {
  snapshot = state
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
export const useLocalCoverMatching = () => useSyncExternalStore(subscribe, () => snapshot, () => idle)

export function stopLocalCoverMatching() {
  if (!snapshot.busy) return
  cancel = true
  set({...snapshot, stopping: true, message: '正在处理最后一首歌曲…'})
}

export async function matchLocalCovers(client: QueryClient, selection?: LocalAudioEntry[]) {
  if (snapshot.busy) return
  const scope = selection === undefined ? 'settings' : 'library'
  const epoch = accountEpoch()
  const current = () => epoch === accountEpoch()
  cancel = false
  set({scope, busy: true, stopping: false, message: '正在读取本地歌曲…', failed: false})
  let matched = 0, existing = 0, unmatched = 0, failed = 0, completed = 0
  try {
    const entries = selection ?? (await listLocalAudio(undefined, false, true)).entries ?? []
    const songs = [...new Map(entries.filter(entry => !entry.directory).map(entry => [entry.uri, entry])).values()]
    if (!songs.length) throw new Error('没有可匹配的本地歌曲')
    let consecutiveFailures = 0
    for (const song of songs) {
      if (!current() || cancel) break
      set({scope, busy: true, stopping: false, message: `正在匹配 ${completed + 1}/${songs.length} · 已找到 ${matched} 首`, failed: false})
      try {
        const result = await matchLocalAudioCover(song.uri, scope === 'settings')
        if (!current()) break
        consecutiveFailures = 0
        if (result.status === 'matched') {
          matched++
          const track = result.track
          client.setQueryData(localAudioPresentationKey(song), {id: track.id, title: track.title, artist: track.artist, album: track.album, coverUrl: track.coverUrl})
          const player = usePlayerStore.getState()
          if (player.current?.id === track.id || player.queue.some(item => item.id === track.id) || player.queueBase?.some(item => item.id === track.id)) player.updateTrack(track)
        } else if (result.status === 'existing') existing++
        else unmatched++
      } catch (cause) {
        if (!current()) break
        failed++
        if (++consecutiveFailures >= 3 || songs.length === 1) throw cause
      }
      completed++
    }
    if (current()) set({scope, busy: false, stopping: false, failed: false, message: `${cancel ? '已停止' : '匹配完成'}：找到 ${matched} 首，跳过 ${existing} 首，未匹配 ${unmatched} 首${failed ? `，失败 ${failed} 首` : ''}。`})
  } catch (cause) {
    if (current()) set({scope, busy: false, stopping: false, failed: true, message: `${commandErrorMessage(cause, '封面匹配失败')}${matched ? `（已保存 ${matched} 首）` : ''}`})
  } finally {
    if (!current()) set(idle)
    else if (matched) window.dispatchEvent(new Event('bilimusic-data-changed'))
  }
}
