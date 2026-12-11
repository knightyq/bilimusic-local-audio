import {useEffect, useRef, useState, type RefObject} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ArrowLeft, ArrowUpDown, CalendarDays, Check, ChevronRight, EyeOff, FolderOpen, FolderPlus, ListChecks, Play, Type} from '../../shared/icons'
import {ActionMenu} from '../../shared/ActionMenu'
import {Artwork} from '../../shared/Artwork'
import {FloatingListAction, FloatingListActions} from '../../shared/FloatingListActions'
import {ListSearch, matchesListSearch} from '../../shared/ListSearch'
import {useListRows} from '../../shared/useListRows'
import {commandErrorMessage, getLocalAudioThumbnail, listLocalAudio, registerLocalAudio, setLocalAudioExclusion, type LocalAudioEntry} from '../../services/desktopApi'
import {accountEpoch} from '../../services/accountScope'
import {accountQueryKey} from '../../services/queryKeys'
import {playbackIntent, usePlayerStore} from '../player/playerStore'
import {chooseLocalAudioPlaylist} from './trackActionStore'
import {TrackSelectionSlot, TrackSelectionToolbar} from './TrackSelectionToolbar'

const directoryKey = (parent?: string, recursive = false) => accountQueryKey('local-audio-directory', parent, recursive)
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

function LocalAudioCover({entry, index, active}: {readonly entry: LocalAudioEntry; readonly index: number; readonly active: boolean}) {
  const ref = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active || visible || !ref.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([item]) => {
      if (item.isIntersecting) {
        setVisible(true)
        observer.disconnect()
      }
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [active, visible])

  const cover = useQuery({
    queryKey: accountQueryKey('local-audio-thumbnail', entry.uri, entry.modifiedAt),
    queryFn: () => getLocalAudioThumbnail(entry.uri),
    enabled: active && (visible || typeof IntersectionObserver === 'undefined'),
    staleTime: 5 * 60_000,
    networkMode: 'always',
    retry: false
  })
  return (
    <span ref={ref} className={`local-audio-cover tone-${index % 4}`} aria-hidden="true">
      {cover.data && <Artwork src={cover.data} fallback={null} />}
    </span>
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
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState('')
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
      if (fromBack && selecting) {
        leaveSelection()
        return true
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

  function changeLocation(uri?: string) {
    ++operation.current
    setPreparing(false)
    setError('')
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

  async function play(entry: LocalAudioEntry) {
    const request = ++operation.current
    const epoch = accountEpoch()
    const intent = playbackIntent()
    const current = () => operation.current === request && epoch === accountEpoch() && intent === playbackIntent()
    setError('')
    setPreparing(true)
    try {
      const folder = entry.parent && entry.parent !== directory.data?.directory?.uri ? await listLocalAudio(entry.parent) : directory.data
      if (!current()) return
      const songs = sortEntries(
        (folder?.entries ?? []).filter(item => !item.directory),
        sort
      )
      const uris = [...new Set(songs.map(item => item.uri))]
      const index = uris.indexOf(entry.uri)
      if (index < 0) throw new Error('找不到该歌曲，请刷新目录')
      const tracks = await registerLocalAudio(uris)
      const track = tracks[index]
      if (track && current()) await usePlayerStore.getState().playFromList(tracks, track.id)
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause, '无法播放本地音频'))
    } finally {
      if (operation.current === request) setPreparing(false)
    }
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
      {preparing && <p role="status">正在准备文件夹播放队列…</p>}
      {!showExcluded && result.isSuccess && !entries.length && <p className="local-audio-empty">{searching ? '没有匹配的音乐' : folder ? '此文件夹没有可显示的音乐' : '请选择存放音乐的文件夹'}</p>}

      {showExcluded ? (
        <div className="download-list local-audio-list" aria-label="已排除的文件夹">
          {excludedEntries.map(entry => (
            <div key={entry.uri} className="local-audio-entry">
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
        <div className="download-list local-audio-list" data-selecting={selecting || undefined}>
          {rows.map((entry, index) => (
            <div className="local-audio-entry" key={entry.uri}>
              <button
                type="button"
                className="ui-btn download-directory local-audio-row"
                disabled={busy}
                aria-label={selecting ? '切换选择 ' + entry.name : (entry.directory ? '打开文件夹 ' : '播放 ') + entry.name}
                onClick={() => (selecting ? toggle(entry.uri) : entry.directory ? changeLocation(entry.uri) : void play(entry))}
              >
                {entry.directory ? (
                  <span className="local-audio-icon" aria-hidden="true">
                    <FolderOpen size={20} />
                  </span>
                ) : (
                  <LocalAudioCover entry={entry} index={index} active={active} />
                )}
                <span className="download-directory-copy">
                  <strong>{entry.name}</strong>
                </span>
                {!selecting && (
                  <span className="download-directory-action" aria-hidden="true">
                    {entry.directory ? <ChevronRight size={18} /> : <Play size={17} />}
                  </span>
                )}
              </button>
              {(selecting || entry.directory) && (
                <TrackSelectionSlot selecting={selecting} checked={selected.has(entry.uri)} title={entry.name} onSelect={() => toggle(entry.uri)}>
                  {entry.directory && (
                    <button type="button" className="ui-btn ui-btn-ghost local-audio-exclude" disabled={busy} title="排除文件夹" aria-label={'排除文件夹 ' + entry.name} onClick={() => void updateExclusion(entry, true)}>
                      <EyeOff size={18} />
                    </button>
                  )}
                </TrackSelectionSlot>
              )}
            </div>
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
    </section>
  )
}
