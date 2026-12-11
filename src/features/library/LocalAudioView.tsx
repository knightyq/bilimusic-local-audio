import {useEffect, useRef, useState, type ReactNode, type RefObject} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ArrowLeft, ArrowUpDown, CalendarDays, Check, EyeOff, FolderOpen, FolderPlus, ListChecks, ListMusic, MoreHorizontal, Pencil, Play, Type} from '../../shared/icons'
import {ActionMenu} from '../../shared/ActionMenu'
import {Artwork} from '../../shared/Artwork'
import {FloatingListAction, FloatingListActions} from '../../shared/FloatingListActions'
import {ListSearch, matchesListSearch} from '../../shared/ListSearch'
import {useListRows} from '../../shared/useListRows'
import {commandErrorMessage, createLocalAudioPlaylist, getLocalAudioThumbnail, listLocalAudio, registerLocalAudio, setLocalAudioExclusion, type LocalAudioEntry} from '../../services/desktopApi'
import {accountEpoch} from '../../services/accountScope'
import {accountQueryKey} from '../../services/queryKeys'
import type {Track} from '../../domain/track'
import {createLocalFolderPlayback} from '../player/localFolderPlayback'
import {playbackIntent, usePlayerStore} from '../player/playerStore'
import {chooseLocalAudioPlaylist} from './trackActionStore'
import {MetadataDialog} from './MetadataDialog'
import {TrackSelectionSlot, TrackSelectionToolbar} from './TrackSelectionToolbar'

const directoryKey = (parent?: string, recursive = false) => accountQueryKey('local-audio-directory', parent, recursive)
const presentationKey = (entry: LocalAudioEntry) => accountQueryKey('local-audio-thumbnail', entry.uri, entry.modifiedAt)
const collator = new Intl.Collator('zh-CN', {numeric: true, sensitivity: 'base'})
type SortField = 'name' | 'modifiedAt'
type Sort = {field: SortField; descending: boolean}

function sortEntries(entries: LocalAudioEntry[], sort: Sort) {
  return [...entries].sort((a, b) => {
    if (a.directory !== b.directory) return a.directory ? -1 : 1
    const byName = collator.compare(a.name, b.name) || collator.compare(a.uri, b.uri)
    const value = sort.field === 'name' ? byName : (a.modifiedAt ?? 0) - (b.modifiedAt ?? 0) || byName
    return sort.descending ? -value : value
  })
}

function LocalSort({sort, onChange}: {readonly sort: Sort; readonly onChange: (field: SortField) => void}) {
  return (
    <span className="list-sort-control">
      <ActionMenu label="列表排序" icon={<ArrowUpDown size={18} />} panelClassName="list-sort-menu">
        {close =>
          [
            {field: 'name' as const, label: '名称', Icon: Type},
            {field: 'modifiedAt' as const, label: '修改时间', Icon: CalendarDays}
          ].map(({field, label, Icon}) => (
            <button
              type="button"
              key={field}
              role="menuitemradio"
              aria-checked={sort.field === field}
              onClick={() => {
                onChange(field)
                close()
              }}
            >
              <Icon size={17} />
              <span>{label}</span>
              {sort.field === field && (
                <>
                  <small>{sort.descending ? '倒序' : '正序'}</small>
                  <Check size={16} />
                </>
              )}
            </button>
          ))
        }
      </ActionMenu>
    </span>
  )
}

type RowAction = {label: string; icon: ReactNode; run: () => void}
function LocalAudioRow({entry, index, active, busy, selecting, checked, onClick, onSelect, onExclude, actions}: {
  readonly entry: LocalAudioEntry
  readonly index: number
  readonly active: boolean
  readonly busy: boolean
  readonly selecting: boolean
  readonly checked: boolean
  readonly onClick: () => void
  readonly onSelect: () => void
  readonly onExclude?: () => void
  readonly actions: RowAction[]
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (entry.directory || !active || visible || !ref.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([item]) => {
      if (item.isIntersecting) {
        setVisible(true)
        observer.disconnect()
      }
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [entry.directory, active, visible])

  const {data} = useQuery({
    queryKey: presentationKey(entry),
    queryFn: () => getLocalAudioThumbnail(entry.uri),
    enabled: active && !entry.directory && (visible || typeof IntersectionObserver === 'undefined'),
    staleTime: 5 * 60_000,
    networkMode: 'always',
    retry: false
  })
  const playing = usePlayerStore(state => Boolean(data?.id && state.current?.id === data.id))
  const title = data?.title || entry.name
  const subtitle = [data?.artist, data?.album].filter(Boolean).join(' · ')
  return (
    <article className={playing ? 'library-track local-audio-entry playing-row' : 'library-track local-audio-entry'} data-current-row={playing || undefined}>
      <button
        type="button"
        className="local-audio-row"
        disabled={busy}
        aria-label={(selecting ? '切换选择 ' : entry.directory ? '打开文件夹 ' : '播放 ') + title}
        aria-current={playing || undefined}
        aria-pressed={selecting ? checked : undefined}
        onClick={onClick}
      >
        <span ref={ref} className="library-art" aria-hidden="true">
          {entry.directory ? <span className="local-audio-icon"><FolderOpen size={22} /></span> : (
            <span className={`local-audio-cover tone-${index % 4}`}>
              {data?.coverUrl && <Artwork src={data.coverUrl} fallback={null} />}
            </span>
          )}
        </span>
        <span className="library-copy">
          <strong>{title}</strong>
          {subtitle && <small>{subtitle}</small>}
        </span>
      </button>
      <TrackSelectionSlot selecting={selecting} checked={checked} title={title} onSelect={onSelect}>
        <div className="local-audio-row-actions">
          {onExclude && <button type="button" className="icon-action" disabled={busy} title="排除文件夹" aria-label={'排除文件夹 ' + entry.name} onClick={onExclude}><EyeOff size={17} /></button>}
          <ActionMenu label={'更多操作 ' + title} triggerClassName="icon-action" icon={<MoreHorizontal size={17} />} disabled={busy}>
            {close => actions.map(({label, icon, run}) => (
              <button type="button" key={label} role="menuitem" onClick={() => {
                close()
                run()
              }}>
                {icon} {label}
              </button>
            ))}
          </ActionMenu>
        </div>
      </TrackSelectionSlot>
    </article>
  )
}

export function LocalAudioView({active, back}: {readonly active: boolean; readonly back?: RefObject<((fromBack: boolean) => boolean) | null>}) {
  const client = useQueryClient()
  const [parent, setParent] = useState<string>()
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<Sort>({field: 'name', descending: false})
  const [showExcluded, setShowExcluded] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [editing, setEditing] = useState<{entry: LocalAudioEntry; track: Track}>()
  const [playFolder] = useState(createLocalFolderPlayback)
  const operation = useRef(0)
  const searching = Boolean(filter.trim())
  const recursive = searching && !parent
  const directory = useQuery({
    queryKey: directoryKey(parent),
    queryFn: () => listLocalAudio(parent),
    networkMode: 'always',
    enabled: active,
    retry: false
  })
  const allFiles = useQuery({
    queryKey: directoryKey(undefined, true),
    queryFn: () => listLocalAudio(undefined, false, true),
    networkMode: 'always',
    enabled: active && recursive,
    retry: false
  })
  const result = recursive ? allFiles : directory
  const entries = sortEntries(
    (result.data?.entries ?? []).filter(entry => !searching || (!entry.directory && matchesListSearch(filter, entry.name))),
    sort
  )
  const excludedEntries = directory.data?.excluded ?? []
  const picked = entries.filter(entry => selected.has(entry.uri))
  const allSelected = entries.length > 0 && picked.length === entries.length
  const {rows, more, tail, manualMore} = useListRows(entries, 'local-audio:' + (parent ?? directory.data?.directory?.uri ?? ''), {active, manualFallback: true})

  useEffect(() => {
    if (!active || !back) return
    const handleBack = (fromBack: boolean) => {
      if (selecting) {
        leaveSelection()
        return fromBack
      }
      if (!parent) return false
      changeLocation()
      return true
    }
    back.current = handleBack
    return () => {
      if (back.current === handleBack) back.current = null
    }
  }, [active, parent, selecting, back])

  useEffect(() => {
    const clear = () => {
      ++operation.current
      setEditing(undefined)
      setNotice('')
      setError('')
    }
    window.addEventListener('bilimusic-account-changing', clear)
    return () => window.removeEventListener('bilimusic-account-changing', clear)
  }, [])

  function changeLocation(uri?: string) {
    ++operation.current
    setError('')
    setNotice('')
    setEditing(undefined)
    setParent(uri)
    setFilter('')
    setShowExcluded(false)
    leaveSelection()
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
        await client.cancelQueries({queryKey: accountQueryKey('local-audio-directory')})
        client.setQueryData(directoryKey(), result)
        await client.invalidateQueries({queryKey: accountQueryKey('local-audio-directory'), refetchType: 'none'})
        changeLocation()
      }
    } catch (cause) {
      setError(commandErrorMessage(cause, '无法选择音乐文件夹'))
    } finally {
      setBusy(false)
    }
  }

  async function updateExclusion(entry: LocalAudioEntry, excluded: boolean) {
    setBusy(true)
    setError('')
    try {
      await setLocalAudioExclusion(entry.uri, excluded)
      await client.invalidateQueries({queryKey: accountQueryKey('local-audio-directory')})
    } catch (cause) {
      setError(commandErrorMessage(cause, '无法保存文件夹排除设置'))
    } finally {
      setBusy(false)
    }
  }

  async function readFiles(uri: string) {
    const result = uri === directory.data?.directory?.uri ? directory.data : await listLocalAudio(uri, false, false, true)
    return sortEntries((result?.entries ?? []).filter(item => !item.directory), sort)
  }

  function play(entry: LocalAudioEntry) {
    const uri = entry.directory ? entry.uri : entry.parent ?? folder?.uri
    if (!uri) return
    setError('')
    setNotice('')
    const name = entry.directory ? entry.name : folder?.uri === uri ? folder.name : '本地音乐'
    void playFolder(entry.directory ? undefined : entry.uri, {uri, name}, () => readFiles(uri), cause => setError(commandErrorMessage(cause, '无法播放本地音频')))
  }

  function refreshLibrary() {
    for (const key of ['playlists', 'library', 'home-recent']) void client.invalidateQueries({queryKey: accountQueryKey(key)})
  }

  async function saveFolder(entry: LocalAudioEntry) {
    const epoch = accountEpoch()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const files = await readFiles(entry.uri)
      if (epoch !== accountEpoch()) return
      if (!files.length) throw new Error('此文件夹没有可保存的歌曲')
      const playlist = await createLocalAudioPlaylist(entry.name, files.map(file => file.uri))
      if (epoch === accountEpoch()) {
        refreshLibrary()
        setNotice('已保存到歌单「' + playlist.name + '」')
      }
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause, '无法将文件夹保存为歌单'))
    } finally {
      setBusy(false)
    }
  }

  async function withSong(entry: LocalAudioEntry, action: (track: Track) => void) {
    const epoch = accountEpoch()
    const request = ++operation.current
    const current = () => request === operation.current && epoch === accountEpoch()
    setError('')
    try {
      const [track] = await registerLocalAudio([entry.uri], undefined, true)
      if (!current()) return
      if (!track) throw new Error('找不到所选歌曲')
      action(track)
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause, '无法读取本地音频'))
    }
  }

  function rowActions(entry: LocalAudioEntry): RowAction[] {
    const playAction = {label: '播放', icon: <Play size={15} />, run: () => play(entry)}
    if (entry.directory) return [playAction, {label: '保存为歌单', icon: <FolderPlus size={15} />, run: () => void saveFolder(entry)}]
    return [
      {label: '多选', icon: <ListChecks size={17} />, run: () => {
        setSelected(new Set([entry.uri]))
        setSelecting(true)
      }},
      playAction,
      {label: '下一首播放', icon: <ListMusic size={15} />, run: () => {
        const intent = playbackIntent()
        void withSong(entry, track => {
          if (intent === playbackIntent()) usePlayerStore.getState().playNext([track])
        })
      }},
      {label: '收藏到歌单…', icon: <FolderPlus size={15} />, run: () => chooseLocalAudioPlaylist([entry.uri])},
      {label: '编辑歌曲信息', icon: <Pencil size={15} />, run: () => void withSong(entry, track => setEditing({entry, track}))}
    ]
  }

  const loading = result.isLoading
  const message = error || (result.isError ? commandErrorMessage(result.error, '无法读取音乐文件夹') : '')
  const folder = directory.data?.directory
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
        <div className="local-audio-toolbar" role="group" aria-label="本地音乐工具栏">
          <div className="local-audio-directory-actions">
            {parent && (
              <button type="button" className="ui-btn ui-btn-ghost" aria-label="返回根目录" disabled={busy} onClick={() => changeLocation()}>
                <ArrowLeft size={18} />
              </button>
            )}
            {folder && (
              <h3 className="download-directory-title" title={folder.name}>
                {folder.name}
              </h3>
            )}
            {(excludedEntries.length > 0 || showExcluded) && (
              <button type="button" className="ui-btn ui-btn-ghost" aria-pressed={showExcluded} onClick={() => setShowExcluded(!showExcluded)}>
                已排除
              </button>
            )}
            <button type="button" className="ui-btn ui-btn-ghost download-selection-trigger" disabled={busy} onClick={() => void chooseFolder()}>
              <FolderOpen size={16} /> {folder ? '更换目录' : '选择目录'}
            </button>
          </div>
          {folder && !showExcluded && (
            <div className="library-toolbar-icons local-audio-tools">
              <LocalSort sort={sort} onChange={field => setSort(value => ({field, descending: field === value.field ? !value.descending : field === 'modifiedAt'}))} />
              <ListSearch key={parent ?? ''} query={filter} onChange={setFilter} count={entries.length} label="搜索本地音乐" disabled={busy} />
              <button type="button" className="ui-btn ui-btn-ghost download-selection-trigger" disabled={busy || !entries.length} onClick={() => setSelecting(true)}>
                <ListChecks size={16} /> 多选
              </button>
            </div>
          )}
        </div>
      </TrackSelectionToolbar>

      {message && (
        <p className="inline-error" role="alert">
          {message}
        </p>
      )}
      {loading && <p role="status">正在读取音乐文件夹…</p>}
      {notice && <p role="status" className="local-audio-empty">{notice}</p>}
      {!showExcluded && result.isSuccess && !entries.length && <p className="local-audio-empty">{searching ? '没有匹配的音乐' : folder ? '此文件夹没有可显示的音乐' : '请选择存放音乐的文件夹'}</p>}

      {showExcluded ? (
        <div className="download-list local-audio-list" aria-label="已排除的文件夹">
          {excludedEntries.map(entry => (
            <div key={entry.uri} className="local-audio-excluded-entry">
              <span className="download-directory-copy">
                <strong>{entry.name}</strong>
              </span>
              <button type="button" className="ui-btn ui-btn-ghost" disabled={busy} aria-label={'恢复显示 ' + entry.name} onClick={() => void updateExclusion(entry, false)}>
                恢复显示
              </button>
            </div>
          ))}
          {!excludedEntries.length && <p className="local-audio-empty">没有排除的文件夹</p>}
        </div>
      ) : (
        <div className="library-grid local-audio-list" data-selecting={selecting || undefined}>
          {rows.map((entry, index) => (
            <LocalAudioRow
              key={entry.uri}
              entry={entry}
              index={index}
              active={active}
              busy={busy}
              selecting={selecting}
              checked={selected.has(entry.uri)}
              onClick={() => selecting ? toggle(entry.uri) : entry.directory ? changeLocation(entry.uri) : play(entry)}
              onSelect={() => toggle(entry.uri)}
              onExclude={entry.directory ? () => void updateExclusion(entry, true) : undefined}
              actions={rowActions(entry)}
            />
          ))}
          {more && <div ref={tail} className="list-render-tail" />}
          {more && typeof IntersectionObserver === 'undefined' && (
            <button type="button" className="ui-btn ui-btn-ghost" onClick={() => manualMore?.()}>
              显示更多
            </button>
          )}
        </div>
      )}

      {active && selecting && picked.length > 0 && (
        <FloatingListActions label="本地音乐批量操作">
          <FloatingListAction label="加入歌单" short="加歌单" icon={<FolderPlus />} onClick={() => chooseLocalAudioPlaylist(picked.map(entry => entry.uri))} />
        </FloatingListActions>
      )}
      {active && editing && (
        <MetadataDialog track={editing.track} onClose={() => setEditing(undefined)} onSaved={track => {
          usePlayerStore.getState().updateTrack(track)
          client.setQueryData(presentationKey(editing.entry), {id: track.id, title: track.title, artist: track.artist, album: track.album, coverUrl: track.coverUrl})
          setEditing(undefined)
          refreshLibrary()
        }} />
      )}
    </section>
  )
}
