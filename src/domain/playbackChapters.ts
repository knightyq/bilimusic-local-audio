export type PlaybackChapter = {startMs: number; title: string; endMs?: number}

export function chapterIndexAt(chapters: readonly PlaybackChapter[], timeMs: number) {
  let low = 0
  let high = chapters.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (chapters[middle].startMs <= timeMs) low = middle + 1
    else high = middle
  }
  const chapter = chapters[low - 1]
  return chapter && (chapter.endMs === undefined || timeMs < chapter.endMs) ? low - 1 : -1
}

export function chaptersWithinDuration(chapters: readonly PlaybackChapter[], durationSeconds: number) {
  return durationSeconds > 0 ? chapters.filter(chapter => chapter.startMs < durationSeconds * 1000) : chapters
}

export function resolveChapters(official: readonly PlaybackChapter[], saved: readonly PlaybackChapter[], duration: number, original: boolean) {
  const native = chaptersWithinDuration(official, duration)
  const custom = chaptersWithinDuration(saved, duration)
  const canSwitch = !!(native.length && custom.length)
  const useSaved = custom.length > 0 && !(original && native.length)
  if (useSaved) return {items: custom, origin: 'comment', canSwitch} as const
  return {items: native, origin: native.length ? 'official' : undefined, canSwitch} as const
}
