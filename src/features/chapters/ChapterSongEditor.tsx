import {createPortal} from 'react-dom'
import {useEffect, useRef, useState} from 'react'
import {chooseAutomaticLyrics} from '../../domain/automaticLyrics'
import {applyChapterLyrics, boundSong, chapterLength, replaceChapterSong, songDraft} from '../../domain/chapterSongs'
import type {SongSnapshot} from '../../services/bindings.gen'
import {commandErrorMessage, searchLyrics} from '../../services/desktopApi'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {formatDuration} from '../../shared/time'
import {TrackLyricsDialog} from '../lyrics/TrackLyricsDialog'
import {usePlayerStore} from '../player/playerStore'
import type {useChapterSongs} from './useChapterSongs'
import type {PlaybackChapters} from './usePlaybackChapters'

export function ChapterSongEditor({index, model, base, save, onClose}: {readonly index: number; readonly model: PlaybackChapters; readonly base: SongSnapshot; readonly save: ReturnType<typeof useChapterSongs>['save']; readonly onClose: () => void}) {
  const current = usePlayerStore(state => state.current)
  const chapter = model.items[index],
    official = model.origin === 'official'
  const existing = boundSong(base.songs, model.items, index, official)
  const [draft, setDraft] = useState(() => songDraft(chapter, official, existing))
  const [picker, setPicker] = useState(false)
  const [busy, setBusy] = useState(false)
  const [matching, setMatching] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  if (!current || !model.isCurrent()) return null
  const durationSeconds = chapterLength(model.items, index, model.duration)
  const track = {...current, title: draft.title.trim(), artist: draft.artist.trim(), durationSeconds, source: {...current.source, uploaderName: undefined}}
  const match = async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const valid = () => !controller.signal.aborted && model.isCurrent()
    setMatching(true)
    setError('')
    try {
      const result = await searchLyrics(track.title, track.artist || undefined, false, undefined, {durationSeconds, signal: controller.signal, resolvedQuery: true})
      if (!valid()) return
      const best = chooseAutomaticLyrics(track, result.candidates, {title: track.title, artist: track.artist})
      if (!best) throw new Error('未找到合适版本，可手动选择或导入歌词')
      setDraft(applyChapterLyrics(draft, best, true))
    } catch (cause) {
      if (valid()) setError(commandErrorMessage(cause))
    } finally {
      if (valid()) setMatching(false)
    }
  }
  const submit = async (remove: boolean) => {
    if (busy || matching || !model.isCurrent()) return
    setBusy(true)
    setError('')
    try {
      await save(base, replaceChapterSong(base.songs, existing, draft, remove), model.isCurrent)
      if (model.isCurrent()) onClose()
    } catch (cause) {
      if (model.isCurrent()) setError(commandErrorMessage(cause))
    } finally {
      if (model.isCurrent()) setBusy(false)
    }
  }
  if (picker)
    return createPortal(
      <TrackLyricsDialog
        track={track}
        stored={null}
        onClose={() => setPicker(false)}
        onPick={(candidate, metadata) => {
          if (model.isCurrent()) setDraft(applyChapterLyrics(draft, candidate, metadata))
        }}
      />,
      document.body
    )
  const disabled = busy || matching
  const footer = (
    <div className="chapter-song-actions">
      {existing && (
        <button type="button" className="ui-btn ui-btn-danger" disabled={disabled} onClick={() => (confirm ? void submit(true) : setConfirm(true))}>
          {confirm ? '确认移除' : '移除'}
        </button>
      )}
      <button type="button" className="ui-btn" disabled={busy} onClick={onClose}>
        取消
      </button>
      <button type="button" className="ui-btn ui-btn-primary" disabled={disabled || !track.title} onClick={() => void submit(false)}>
        保存
      </button>
    </div>
  )
  return (
    <CollectionDialog className="chapter-song-dialog" title="章节歌曲" stacked canClose={() => !busy} onClose={onClose} scrollLayout={{label: '编辑章节歌曲', footer}}>
      <div className="chapter-song-form">
        <small>
          {formatDuration(chapter.startMs / 1000)} · {chapter.title}
        </small>
        <label>
          歌名
          <input type="text" value={draft.title} maxLength={256} disabled={disabled} onChange={e => setDraft({...draft, title: e.target.value})} />
        </label>
        <label>
          歌手
          <input type="text" value={draft.artist} maxLength={512} disabled={disabled} onChange={e => setDraft({...draft, artist: e.target.value})} />
        </label>
        <div className="chapter-song-actions">
          <button className="ui-btn ui-btn-secondary" type="button" disabled={disabled || !track.title} onClick={() => void match()}>
            {matching ? '匹配中…' : '自动匹配'}
          </button>
          <button
            className="ui-btn"
            type="button"
            disabled={disabled}
            onClick={() => {
              setError('')
              setPicker(true)
            }}
          >
            选择或导入歌词
          </button>
        </div>
        {draft.lyrics && (
          <>
            <div className="chapter-song-preview">
              <span>{draft.lyrics.split(/\r?\n/).filter(Boolean).slice(0, 3).join('\n')}</span>
              <button className="ui-btn ui-btn-ghost" type="button" disabled={disabled} onClick={() => setDraft({...draft, lyrics: '', translation: '', romanization: '', biasMs: 0})}>
                清除歌词
              </button>
            </div>
            <label>
              歌词偏移（毫秒）
              <input type="number" step="100" min="-600000" max="600000" defaultValue={draft.biasMs} key={draft.lyrics} disabled={disabled} onChange={e => setDraft({...draft, biasMs: Math.round(Number(e.target.value))})} />
            </label>
          </>
        )}
        {error && (
          <div role="alert" className="inline-error">
            {error}
          </div>
        )}
      </div>
    </CollectionDialog>
  )
}
