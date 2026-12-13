// Comparing the original directory never deletes or modifies the account's saved list.
let original: string | undefined
const listeners = new Set<() => void>()
export function subscribeChapterSource(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export function sourceKey(epoch: number, playback: string, revision?: string) {
  return JSON.stringify([epoch, playback, revision])
}
export const showingOriginal = (key: string) => original === key
export function toggleChapterSource(key: string) {
  original = showingOriginal(key) ? undefined : key
  for (const listener of listeners) listener()
}
