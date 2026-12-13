import type {ChapterSong} from '../services/bindings.gen'
import type {PlaybackChapter} from './playbackChapters'
import type {LyricCandidate, LyricLine} from './lyrics'
import {firstSongQuery} from './songIdentity'
import {hasTimedLyrics, parseLrc, attachSupplementalLyrics} from './lrc'

export function chapterLength(items: readonly PlaybackChapter[], index: number, duration: number) {
  const item = items[index]
  return Math.max(0, Math.min(duration * 1000, item.endMs ?? Infinity, items[index + 1]?.startMs ?? Infinity) - item.startMs) / 1000
}

// Only accept a moved marker when both the old and new directories identify it uniquely.
export function boundSong(songs: readonly ChapterSong[], items: readonly PlaybackChapter[], index: number, official: boolean) {
  const chapter = items[index]
  if (!chapter) return
  const matches = songs.filter(s => s.official === official && s.chapterTitle === chapter.title)
  return matches.find(s => s.startMs === chapter.startMs) ?? (matches.length === 1 && items.filter(i => i.title === chapter.title).length === 1 ? matches[0] : undefined)
}

export function songDraft(chapter: PlaybackChapter, official: boolean, saved?: ChapterSong): ChapterSong {
  if (saved) return {...saved, startMs: chapter.startMs}
  const parsed = firstSongQuery({title: chapter.title})
  return {official, startMs: chapter.startMs, chapterTitle: chapter.title, title: parsed?.title || chapter.title, artist: parsed?.artist || '', lyrics: '', translation: '', romanization: '', biasMs: 0}
}

export function applyChapterLyrics(draft: ChapterSong, candidate: LyricCandidate, metadata: boolean): ChapterSong {
  const lyrics = hasTimedLyrics(candidate.syncedLyrics) ? candidate.syncedLyrics : candidate.plainLyrics
  if (!lyrics?.trim()) throw new Error('这个版本没有可显示的歌词')
  return {...draft, ...(metadata ? {title: candidate.trackName, artist: candidate.artistName} : {}), lyrics, translation: candidate.translatedLyrics || '', romanization: candidate.romanizedLyrics || '', biasMs: 0}
}

export function replaceChapterSong(songs: readonly ChapterSong[], previous: ChapterSong | undefined, draft: ChapterSong, remove: boolean) {
  const kept = songs.filter(s => s !== previous && !(s.official === draft.official && s.startMs === draft.startMs))
  if (!remove) kept.push({...draft, title: draft.title.trim(), artist: draft.artist.trim()})
  return kept
}

// Keep the player and all seek operations on the original video clock.
export function chapterPlayback(songs: readonly ChapterSong[], items: readonly PlaybackChapter[], index: number, official: boolean, duration: number) {
  const song = boundSong(songs, items, index, official)
  if (!song) return
  const start = items[index].startMs
  const end = start + chapterLength(items, index, duration) * 1000
  const offset = start + song.biasMs
  const timed = parseLrc(song.lyrics)
  const clamp = (ms: number) => Math.max(start, Math.min(end, ms + offset))
  const lines: LyricLine[] = timed.length
    ? attachSupplementalLyrics(timed, song.translation, song.romanization)
        .filter(line => line.timeMs + offset < end)
        .map(line => ({...line, timeMs: clamp(line.timeMs), endTimeMs: line.endTimeMs === undefined ? undefined : clamp(line.endTimeMs), words: line.words?.map(word => ({...word, startTimeMs: clamp(word.startTimeMs), endTimeMs: clamp(word.endTimeMs)}))}))
    : song.lyrics
        .split(/\r?\n/)
        .filter(Boolean)
        .map((text, i) => ({text, timeMs: start + i * 4000}))
  return {index, title: song.title, artist: song.artist, timed: timed.length > 0, lines}
}
