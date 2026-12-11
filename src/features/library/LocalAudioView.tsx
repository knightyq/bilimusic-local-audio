import {useRef, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ArrowLeft, ChevronRight, FolderOpen, FolderPlus, ListChecks, Music2, Play} from '../../shared/icons'
import {FloatingListAction, FloatingListActions} from '../../shared/FloatingListActions'
import {useListRows} from '../../shared/useListRows'
import {commandErrorMessage, listLocalAudio, registerLocalAudio, type LocalAudioEntry} from '../../services/desktopApi'
import {accountEpoch} from '../../services/accountScope'
import {playbackIntent, usePlayerStore} from '../player/playerStore'
import {chooseLocalAudioPlaylist} from './trackActionStore'
import {TrackSelectionSlot, TrackSelectionToolbar} from './TrackSelectionToolbar'

const directoryKey = (parent?: string) => ['local-audio-directory', parent] as const

export function LocalAudioView({active}: {readonly active: boolean}) {
  const client = useQueryClient()
  const [folders, setFolders] = useState<LocalAudioEntry[]>([])
  const parent = folders.at(-1)?.uri
  const directory = useQuery({
    queryKey: directoryKey(parent),
    queryFn: () => listLocalAudio(parent),
    networkMode: 'always',
    enabled: active,
    retry: false
  })
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const operation = useRef(0)
  const entries = directory.data?.entries ?? []
  const picked = entries.filter(entry => selected.has(entry.uri))
  const allSelected = entries.length > 0 && picked.length === entries.length
  const {rows, more, tail, manualMore} = useListRows(entries, 'local-audio:' + (parent ?? directory.data?.directory?.uri ?? ''), {active, manualFallback: true})

  function openFolder(entry?: LocalAudioEntry) {
    setError('')
    setFolders(current => (entry ? [...current, entry] : current.slice(0, -1)))
  }

  function leaveSelection() {
    setSelected(new Set())
    setSelecting(false)
  }

  function toggle(uri: string) {
    setSelected(current => {
      const next = new Set(current)
      if (next.has(uri)) next.delete(uri)
      else next.add(uri)
      return next
    })
  }

  async function chooseFolder() {
    setBusy(true)
    setError('')
    try {
      const result = await listLocalAudio(undefined, true)
      if (!result.cancelled) {
        await client.cancelQueries({queryKey: directoryKey(), exact: true})
        client.setQueryData(directoryKey(), result)
        setFolders([])
        leaveSelection()
      }
    } catch (cause) {
      setError(commandErrorMessage(cause, '无法选择音乐文件夹'))
    } finally {
      setBusy(false)
    }
  }

  async function play(entry: LocalAudioEntry) {
    const request = ++operation.current
    const epoch = accountEpoch()
    const intent = playbackIntent()
    setError('')
    try {
      const [track] = await registerLocalAudio([entry.uri])
      if (track && operation.current === request && epoch === accountEpoch() && intent === playbackIntent()) {
        await usePlayerStore.getState().playFromList([track], track.id)
      }
    } catch (cause) {
      if (operation.current === request && epoch === accountEpoch()) setError(commandErrorMessage(cause, '无法播放本地音频'))
    }
  }

  const message = error || (directory.isError ? commandErrorMessage(directory.error, '无法读取音乐文件夹') : '')
  return (
    <section className="downloads-view library-tab-content local-audio-view" aria-label="本地音乐" data-track-selecting={picked.length > 0 || undefined}>
      <TrackSelectionToolbar
        selecting={selecting}
        actions={
          <div className="track-selection-controls">
            <button type="button" className="ui-btn ui-btn-ghost" onClick={() => setSelected(new Set(allSelected ? [] : entries.map(entry => entry.uri)))}>
              {allSelected ? '取消全选' : '全选'}
            </button>
            <span role="status">已选 {picked.length} 项</span>
            <button type="button" className="ui-btn ui-btn-ghost track-selection-done" onClick={leaveSelection}>
              完成
            </button>
          </div>
        }
      >
        <div className="downloads-toolbar" role="group" aria-label="本地音乐工具栏">
          {parent && (
            <button type="button" className="ui-btn ui-btn-ghost downloads-toolbar-icon" aria-label="返回上级文件夹" disabled={busy} onClick={() => openFolder()}>
              <ArrowLeft size={18} />
            </button>
          )}
          {directory.data?.directory && (
            <h3 className="download-directory-title" title={directory.data.directory.name}>
              {directory.data.directory.name}
            </h3>
          )}
          <button type="button" className="ui-btn ui-btn-ghost download-selection-trigger" disabled={busy || !entries.length} onClick={() => setSelecting(true)}>
            <ListChecks size={16} /> 多选
          </button>
          <button type="button" className="ui-btn ui-btn-ghost download-selection-trigger" disabled={busy} onClick={() => void chooseFolder()}>
            <FolderOpen size={16} /> {directory.data?.directory ? '更换目录' : '选择目录'}
          </button>
        </div>
      </TrackSelectionToolbar>

      {message && (
        <p className="inline-error" role="alert">
          {message}
        </p>
      )}
      {directory.isLoading && <p role="status">正在读取音乐文件夹…</p>}
      {directory.isSuccess && !entries.length && <p className="local-audio-empty">{directory.data.directory ? '此文件夹没有音频或子文件夹' : '请选择存放音乐的文件夹'}</p>}

      <div className="download-list local-audio-list" data-selecting={selecting || undefined}>
        {rows.map(entry => (
          <TrackSelectionSlot key={entry.uri} selecting={selecting} checked={selected.has(entry.uri)} title={entry.name} onSelect={() => toggle(entry.uri)}>
            <button type="button" className="ui-btn download-directory local-audio-row" disabled={busy} aria-label={entry.directory ? '打开文件夹 ' + entry.name : '播放 ' + entry.name} onClick={() => (entry.directory ? openFolder(entry) : void play(entry))}>
              <span className="local-audio-icon" aria-hidden="true">
                {entry.directory ? <FolderOpen size={20} /> : <Music2 size={20} />}
              </span>
              <span className="download-directory-copy">
                <strong>{entry.name}</strong>
              </span>
              <span className="download-directory-action" aria-hidden="true">
                {entry.directory ? <ChevronRight size={18} /> : <Play size={17} />}
              </span>
            </button>
          </TrackSelectionSlot>
        ))}
        {more && <div ref={tail} className="list-render-tail" />}
        {more && typeof IntersectionObserver === 'undefined' && (
          <button type="button" className="ui-btn ui-btn-ghost" onClick={() => manualMore?.()}>
            显示更多
          </button>
        )}
      </div>

      {active && selecting && picked.length > 0 && (
        <FloatingListActions label="本地音乐批量操作">
          <FloatingListAction label="加入歌单" short="加歌单" icon={<FolderPlus />} onClick={() => chooseLocalAudioPlaylist(picked.map(entry => entry.uri))} />
        </FloatingListActions>
      )}
    </section>
  )
}
