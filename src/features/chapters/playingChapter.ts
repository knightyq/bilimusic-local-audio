import {useSyncExternalStore} from 'react'
import type {chapterPlayback} from '../../domain/chapterSongs'

type PlayingSong = ReturnType<typeof chapterPlayback>
let current: {song: PlayingSong; valid: () => boolean} | undefined
const listeners = new Set<() => void>()
export function subscribePlayingChapter(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export const playingChapter = () => (current?.valid() ? current.song : undefined)
export const usePlayingChapter = () => useSyncExternalStore(subscribePlayingChapter, playingChapter, () => undefined)

// Bridge the same scoped snapshot to the subtitle controller and non-React floating window.
export function publishPlayingChapter(song: PlayingSong, valid: () => boolean) {
  const entry = {song, valid}
  current = entry
  for (const listener of listeners) listener()
  return () => {
    if (current !== entry) return
    current = undefined
    queueMicrotask(() => {
      if (!current) for (const listener of listeners) listener()
    })
  }
}
