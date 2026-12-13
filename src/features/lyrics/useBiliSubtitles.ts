import {usePlayingChapter} from '../chapters/playingChapter'
import {subtitleCoverageEnd} from '../../domain/subtitleCoverage'
import {formatDuration} from '../../shared/time'
import {accountKeyAt} from '../../services/queryKeys'
import {useEffect, useMemo, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {create} from 'zustand'
import type {TrackSource} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, getStoredLyrics, inDesktopShell} from '../../services/desktopApi'
import type {LyricLine, StoredLyrics} from '../../domain/lyrics'
import {getSubtitles, getSubtitleLines} from '../../services/mediaSources'
import {usePlayerStore} from '../player/playerStore'
import {isPlaybackOffline, useOfflinePlayback} from '../player/offlinePlayback'
import {storedLyricLines} from '../../domain/lyricTimeline'
import {hasTimedLyrics} from '../../domain/lrc'
import {displaySubtitleChoice, lyricSubtitleLanguages, type SubtitleChoice} from '../../domain/subtitleLanguage'
import {readSubtitlePreference, storeSubtitlePreference} from '../../services/subtitlePreference'
import {useAutoLyricAlignment} from './useAutoLyricAlignment'

type SubtitleState = {
  scope: string
  active: boolean
  preferred: boolean
  busy: boolean
  choice?: SubtitleChoice
  choices: SubtitleChoice[]
  lines?: LyricLine[]
  message: string
  select: (language: string) => void
  toggle: () => void
  togglePreference: () => void
  clearOverride: () => void
}
export function subtitleScope(source: TrackSource | undefined, epoch = accountEpoch()) {
  return source?.provider === 'bilibili' ? `${epoch}:${source.bvid}:${source.cid}` : ''
}
export const useSubtitleState = create<SubtitleState>(() => ({scope: '', active: false, preferred: false, busy: false, choices: [], message: '', select: () => {}, toggle: () => {}, togglePreference: () => {}, clearOverride: () => {}}))
// One session survives closing the lyric page, and feeds the page and overlays.
export function useBiliSubtitles() {
  const state = useSubtitleState()
  const source = usePlayerStore(player => player.current?.source)
  return state.scope === subtitleScope(source) ? state : {...state, active: false, busy: false, lines: undefined, choice: undefined, choices: [], message: ''}
}

// The controller remains mounted while switching between the main and mini players.
// Both render the same account-scoped snapshot, including edits to timing and selection.
export function useStoredPlaybackLyrics(trackId: string | undefined, epoch = accountEpoch()) {
  const offline = useOfflinePlayback(player => player.offline)
  const queryKey = accountKeyAt(epoch, 'subtitle-stored-lyrics', trackId)
  const saved = useQuery({queryKey, queryFn: () => getStoredLyrics(trackId!, offline), enabled: inDesktopShell && Boolean(trackId), networkMode: 'always', retry: false})
  const lyrics = useMemo(() => (saved.data ? storedLyricLines(saved.data) : []), [saved.data])
  return {offline, queryKey, saved, lyrics}
}

export function SubtitleController() {
  const current = usePlayerStore(player => player.current)
  const [epoch, setEpoch] = useState(accountEpoch)
  const client = useQueryClient()
  const {offline, queryKey, saved, lyrics} = useStoredPlaybackLyrics(current?.id, epoch)
  useEffect(() => {
    const change = () => setEpoch(accountEpoch())
    const update = (event: Event) => {
      const lyrics = (event as CustomEvent<StoredLyrics>).detail
      if (epoch !== accountEpoch()) return
      const key = accountKeyAt(epoch, 'subtitle-stored-lyrics', lyrics.trackId)
      if (lyrics.trackId !== current?.id) {
        // A match can finish after a skip. Drop that song's cached read (including
        // an in-flight one) so replay loads the saved selection, even within staleTime.
        if (client.getQueryState(key)) client.removeQueries({queryKey: key, exact: true})
        return
      }
      void client.cancelQueries({queryKey: key, exact: true})
      client.setQueryData(key, lyrics)
    }
    window.addEventListener('bilimusic-account-changing', change)
    window.addEventListener('bilimusic-lyrics-updated', update)
    window.addEventListener('bilimusic-lyric-bias', update)
    return () => {
      window.removeEventListener('bilimusic-account-changing', change)
      window.removeEventListener('bilimusic-lyrics-updated', update)
      window.removeEventListener('bilimusic-lyric-bias', update)
    }
  }, [client, epoch, current?.id])
  const chapter = usePlayingChapter()
  const subtitles = useSubtitleSession(current?.source, chapter?.lines ?? lyrics, saved.isLoading, offline)
  useAutoLyricAlignment({
    track: current,
    stored: saved.data,
    lines: lyrics,
    enabled: !chapter && inDesktopShell && hasTimedLyrics(saved.data?.rawText) && !subtitles.active && !isPlaybackOffline(offline),
    manualEnabled: false,
    biasOpen: false,
    onAligned: lyrics => client.setQueryData(queryKey, lyrics),
    onConflict: latest => {
      client.setQueryData(queryKey, latest)
      if (latest) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: latest}))
    }
  })
  useEffect(() => {
    useSubtitleState.setState({...subtitles, scope: subtitleScope(current?.source, epoch)})
  }, [subtitles, current?.source, epoch])
  return null
}

function useSubtitleSession(source: TrackSource | undefined, lyrics: readonly LyricLine[], lyricsLoading: boolean, offline: boolean) {
  const [enabled, setEnabled] = useState(() => localStorage.getItem('lyrics-subtitles') === 'true')
  const scope = subtitleScope(source)
  const [override, setOverride] = useState<string>(() => sessionStorage.getItem('lyrics-subtitles-override') || '')
  const currentScope = scope && scope === override && sessionStorage.getItem('lyrics-subtitles-override') === scope
  const usable = Boolean(inDesktopShell && scope && source && source.cid > 0)
  const [notice, setNotice] = useState('')
  const [languagePreference, setLanguagePreference] = useState(readSubtitlePreference)
  const languages = useMemo(() => lyricSubtitleLanguages(lyrics), [lyrics])
  const active = usable && enabled && (Boolean(currentScope) || (!lyrics.length && !lyricsLoading))
  const bvid = active ? source!.bvid : ''
  const cid = active ? source!.cid : 0
  const epoch = accountEpoch()
  const key = `${epoch}:${bvid}:${cid}`
  const list = useQuery({
    queryKey: accountKeyAt(epoch, 'bili-subtitles', bvid, cid, offline),
    queryFn: () => getSubtitles(bvid, cid, offline),
    enabled: active,
    networkMode: 'always',
    gcTime: 0,
    retry: false
  })
  const choices = list.data?.filter(choice => choice.language) ?? []
  const choice = displaySubtitleChoice(choices, languagePreference, languages)
  const captions = useQuery({
    queryKey: accountKeyAt(epoch, 'bili-subtitle-lines', bvid, cid, choice?.language, offline),
    queryFn: () => getSubtitleLines(bvid, cid, choice.language, offline),
    enabled: active && Boolean(choice),
    networkMode: 'always',
    gcTime: 0,
    retry: false
  })
  const busy = active && (list.isPending || captions.isLoading)
  const error = list.error || captions.error
  const duration = usePlayerStore(state => state.durationSeconds)
  const coverageEnd = subtitleCoverageEnd(captions.data, duration)
  const beyondCoverage = usePlayerStore(state => coverageEnd !== undefined && state.progressSeconds > coverageEnd + 1)
  let message = ''
  if (active && error) message = commandErrorMessage(error)
  else if (active && list.isSuccess && !choice) message = '这段视频暂无字幕'
  else if (active && coverageEnd !== undefined && beyondCoverage) message = `当前字幕只加载到 ${formatDuration(coverageEnd)}`
  useEffect(() => {
    setNotice(message)
    if (!message) return
    const timer = window.setTimeout(() => setNotice(''), 3200)
    return () => window.clearTimeout(timer)
  }, [key, message, list.dataUpdatedAt, captions.errorUpdatedAt])

  const isCurrent = () => epoch === accountEpoch() && usePlayerStore.getState().current?.source === source
  const changePreference = (next: boolean, trackOverride = '') => {
    if (!usable || !isCurrent()) return
    localStorage.setItem('lyrics-subtitles', String(next))
    sessionStorage.setItem('lyrics-subtitles-override', trackOverride)
    setOverride(trackOverride)
    setEnabled(next)
    window.dispatchEvent(new Event('bilimusic-subtitle-preference'))
  }

  return {
    active,
    preferred: enabled,
    busy,
    choice,
    choices,
    lines: active ? captions.data : undefined,
    message: message && notice === message ? notice : '',
    select: (language: string) => {
      if (!active || !isCurrent()) return
      const selected = choices.find(candidate => candidate.language === language)
      if (!selected) return
      setLanguagePreference(selected)
      storeSubtitlePreference(selected)
    },
    toggle: () => changePreference(!active, active ? '' : scope),
    togglePreference: () => changePreference(!enabled),
    clearOverride: () => {
      if (!scope || subtitleScope(usePlayerStore.getState().current?.source) !== scope || sessionStorage.getItem('lyrics-subtitles-override') !== scope) return
      sessionStorage.removeItem('lyrics-subtitles-override')
      setOverride('')
    }
  }
}
