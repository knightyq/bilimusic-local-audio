import {useListRows} from '../../shared/useListRows'
import {useListDataDuringNavigation, useListReveal} from '../../shared/useListMotion'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {accountQueryKey} from '../../services/queryKeys'
import {DiagnosticsViewer} from '../settings/DiagnosticsSettings'
import {chooseDownload} from './downloadRequest'
import {Artwork} from '../../shared/Artwork'
import {accountEpoch} from '../../services/accountScope'
import {useOfflinePlayback} from '../player/offlinePlayback'
import {useDownloadDirectories, type DownloadMode} from './useDownloadDirectories'
import {directoryRows, downloadQueueSource, downloadCount, downloadTitle, matchesDirectoryName, matchesDownload, matchesDownloadDirectory, matchesDownloadTrack, type DirectoryRow} from '../../domain/downloadDirectories'
import {isIOS, isAndroid, isOHOS, isMobile} from '../../services/platform'
import {cancelDownload, pauseActiveDownload, removeQueuedTrack, resumeDownload, useDownloadBatch, visibleDownloadQueue} from './downloadBatch'
import {focusSearch} from '../../shared/focusSearch'
import {FloatingListAction} from '../../shared/FloatingListActions'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ArrowLeft, Check, CheckCircle2, ChevronRight, Download, Folder, FolderOutput, ListChecks, LoaderCircle, Minus, Pause, Play, RotateCcw, Search, Share, Trash2, TriangleAlert, X} from '../../shared/icons'
import {useEffect, useMemo, useRef, useState, type MouseEvent} from 'react'
import {commandErrorMessage, exportDownloads, listDownloads} from '../../services/desktopApi'
import type {DownloadRecord} from '../../domain/downloads'
import type {Track} from '../../domain/track'
import {usePlayerStore} from '../player/playerStore'
import {TrackMenuButton} from '../library/TrackMenuButton'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {showTrackMenu} from '../library/trackActionStore'
import {canRemoveDownload, canRetryDownload, DownloadRemovalDetails, DownloadSelectButton, DownloadSelectionBar, useDownloadRemoval} from './DownloadRemoval'

const modes: {id: DownloadMode; label: string}[] = [
  {id: 'all', label: '全部'},
  {id: 'collections', label: '按合集'},
  {id: 'playlists', label: '按歌单'}
]
const emptyRecords: DownloadRecord[] = []

const statusName: Record<DownloadRecord['status'], string> = {
  completed: '已下载',
  failed: '下载失败',
  missing: '文件已丢失',
  queued: '等待下载',
  downloading: '下载中',
  paused: '已暂停'
}

function DownloadStateIcon({status, preparing}: {readonly status: DownloadRecord['status']; readonly preparing: boolean}) {
  if (status === 'completed') return <CheckCircle2 />
  if (status === 'paused') return <Pause />
  if (status === 'failed' || status === 'missing') return <TriangleAlert />
  if (status === 'downloading' || preparing) return <LoaderCircle className="spin" />
  return <Download />
}

export function DownloadsView({active = true}: {active?: boolean} = {}) {
  const client = useQueryClient()
  const {batch, busy, queued, active: activeItem, pausedId, controlling} = useDownloadBatch()
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [notice, setNotice] = useState('')
  const [diagnostics, setDiagnostics] = useState(false)
  const [mode, setMode] = useState<DownloadMode>('all')
  const [selection, setSelection] = useState<{id: string; epoch: number}>()
  const [showAll, setShowAll] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [retrying, setRetrying] = useState<string | null>(null)
  const downloads = useQuery({
    queryKey: accountQueryKey('downloads'),
    queryFn: listDownloads,
    networkMode: 'always',
    refetchOnMount: 'always',
    refetchOnWindowFocus: active ? 'always' : false,
    refetchInterval: query => (busy || query.state.data?.some(item => item.status === 'queued' || item.status === 'downloading') ? 1000 : false)
  })
  const wasActive = useRef(active)
  const refetchDownloads = downloads.refetch
  useEffect(() => {
    const opened = active && !wasActive.current
    wasActive.current = active
    if (opened) void refetchDownloads({cancelRefetch: false})
  }, [active, refetchDownloads])
  const stored = useListDataDuringNavigation(downloads.data, 'downloads') ?? emptyRecords
  const records = useMemo(() => visibleDownloadQueue(stored, queued, activeItem), [stored, queued, activeItem])
  const queuedIds = useMemo(() => new Set(queued.map(item => item.id)), [queued])
  const epoch = accountEpoch()
  const selectedId = selection?.epoch === epoch ? selection.id : undefined
  const offline = useOfflinePlayback()
  const keyword = search.trim().toLowerCase()
  const directories = useDownloadDirectories(records, mode, active, Boolean(keyword && mode === 'all'), Boolean(selectedId && showAll))
  const groups = mode === 'collections' ? directories.collectionGroups : directories.playlistGroups
  const group = groups.find(item => item.id === selectedId)
  const atDirectory = mode !== 'all' && !group
  const relatedIds = useMemo(() => {
    return new Set([...directories.collectionGroups, ...directories.playlistGroups].filter(item => matchesDirectoryName(item, keyword)).flatMap(item => item.records.map(record => record.id)))
  }, [directories.collectionGroups, directories.playlistGroups, keyword])
  const visibleGroups = useMemo(() => groups.filter(item => matchesDownloadDirectory(item, keyword)), [groups, keyword])
  const directoryEntries = useMemo((): DirectoryRow[] => {
    if (group) return directoryRows(group, showAll)
    if (mode !== 'all') return []
    return records.map(record => ({kind: 'download', record}))
  }, [group, showAll, mode, records])
  const rows = useMemo(() => {
    if (group && matchesDirectoryName(group, keyword)) return directoryEntries
    return directoryEntries.filter(entry => (entry.kind === 'download' ? matchesDownload(entry.record, keyword) || (!group && relatedIds.has(entry.record.id)) : matchesDownloadTrack(entry.track, keyword)))
  }, [directoryEntries, group, keyword, relatedIds])
  const visibleRecords = useMemo(() => {
    if (atDirectory) return [...new Map(visibleGroups.flatMap(item => item.records.map(record => [record.id, record]))).values()]
    return rows.flatMap(row => (row.kind === 'download' ? [row.record] : []))
  }, [atDirectory, rows, visibleGroups])
  const scope = `downloads:${mode}:${group?.id ?? ''}`
  const removal = useDownloadRemoval(visibleRecords, `${scope}:${keyword}`)
  const loading = (!records.length && (downloads.isLoading || Boolean(downloads.data && stored === emptyRecords))) || (!group && directories.loading)
  const list = useRef<HTMLDivElement>(null)
  const modeButton = useRef<HTMLButtonElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const searchButton = useRef<HTMLButtonElement>(null)
  const selectButton = useRef<HTMLButtonElement>(null)
  const directoryFocus = useRef(false)
  const restoreSelectionFocus = useRef(false)
  const {selecting} = removal
  useEffect(() => {
    if (restoreSelectionFocus.current) selectButton.current?.focus({preventScroll: true})
    restoreSelectionFocus.current = false
  }, [selecting])
  const toggleSelection = (event: MouseEvent<HTMLButtonElement>) => {
    restoreSelectionFocus.current = event.detail === 0
    if (selecting) removal.finish()
    else removal.enter()
  }
  const closeSearch = () => {
    setSearch('')
    setSearchOpen(false)
    requestAnimationFrame(() => searchButton.current?.focus({preventScroll: true}))
  }
  useEffect(() => {
    if (!directoryFocus.current) return
    directoryFocus.current = false
    ;(group ? backButton : modeButton).current?.focus({preventScroll: true})
  }, [group])
  const changeDirectory = (id?: string) => {
    directoryFocus.current = true
    setSelection(id ? {id, epoch} : undefined)
    setShowAll(false)
    setSearch('')
    setSearchOpen(false)
  }
  const showBulkActions = active && removal.selecting && removal.selectedCount > 0
  const rendered = useListRows(rows, scope, {active, manualFallback: true})
  const renderedGroups = useListRows(visibleGroups, `${mode}:directories`, {active: active && atDirectory, manualFallback: true})
  useListReveal(list, loading, Boolean(atDirectory ? visibleGroups.length : rows.length), active)
  const catalogPlayback = useMemo(() => {
    const library = offline.library ?? directories.local
    const result = new Map<string, Track[]>()
    for (const row of directoryEntries) {
      if (row.kind !== 'catalog' || !library) continue
      const {track} = row
      const exact = library.byId.get(track.id)
      const entries = track.resolveParts || track.source.cid <= 0 ? library.byVideo.get(track.source.bvid) : exact && [exact]
      if (entries?.length) result.set(track.id, entries)
    }
    return result
  }, [directoryEntries, offline.library, directories.local])
  const playableTracks = useMemo(
    () => [
      ...new Map(
        directoryEntries
          .flatMap(row => {
            if (row.kind === 'catalog') return catalogPlayback.get(row.track.id) ?? []
            return row.record.status === 'completed' && row.record.track ? [row.record.track] : []
          })
          .map(track => [track.id, track])
      ).values()
    ],
    [directoryEntries, catalogPlayback]
  )
  const playLocal = (track: Track) => usePlayerStore.getState().playFromList(playableTracks, track.id, downloadQueueSource(group))
  const control = async (item: DownloadRecord, operation: 'pause' | 'cancel') => {
    setError('')
    try {
      if (operation === 'pause') await pauseActiveDownload(item, client)
      else await cancelDownload(item, client)
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause))
    }
  }
  const act = async (item: DownloadRecord) => {
    const track = item.track
    if (!track) {
      setError('歌曲信息未加载，请稍后重试')
      return
    }
    const current = () => epoch === accountEpoch()
    setRetrying(item.id)
    setError('')
    try {
      if (item.status === 'completed') await playLocal(track)
      else chooseDownload([track], item.status === 'missing' ? undefined : retryDirectory(item))
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    } finally {
      if (current()) setRetrying(null)
    }
  }
  const exportFiles = async (items: DownloadRecord[]) => {
    const current = () => epoch === accountEpoch()
    setError('')
    setNotice('')
    setExporting(true)
    try {
      await exportDownloads(items.map(item => item.id))
      if (current() && isOHOS) setNotice('已保存到文件管理 → 下载 → app.bilimusic.harmony')
      if (current() && isAndroid) setNotice('已保存到下载目录，可在系统文件管理器中查看')
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    } finally {
      if (current()) setExporting(false)
    }
  }
  useEffect(() => {
    const reset = () => {
      setExporting(false)
      setRetrying(null)
      setError('')
      setNotice('')
      setSearch('')
      setSearchOpen(false)
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => window.removeEventListener('bilimusic-account-changing', reset)
  }, [])
  const selectedExports = removal.selected.filter(item => item.status === 'completed')
  const selectedRetries = removal.selected.filter(item => item.track && canRetryDownload(item))
  const retrySelected = () => {
    const tracks = selectedRetries.flatMap(item => (item.track ? [item.track] : []))
    const destinations = Object.fromEntries(selectedRetries.flatMap(item => (item.status === 'failed' ? [[item.trackId, retryDirectory(item)]] : [])))
    chooseDownload(tracks, undefined, destinations)
  }
  const visibleList = atDirectory ? renderedGroups : rendered
  let batchStatus = busy ? '下载任务' : '下载完成'
  if (pausedId) batchStatus = '下载已暂停'
  const emptyTitle = group ? '此目录暂无下载' : '还没有下载'
  return (
    <section className="downloads-view library-tab-content">
      <div className="downloads-toolbar" role="group" aria-label="下载工具栏">
        {removal.selecting ? (
          <>
            <button type="button" className="ui-btn ui-btn-ghost" onClick={removal.toggleAll} disabled={!removal.eligibleCount || removal.removing}>
              {removal.eligibleCount > 0 && removal.selectedCount === removal.eligibleCount ? '取消全选' : '全选'}
            </button>
            <span className="download-selection-count" role="status">
              已选 {removal.selectedCount} 项
            </span>
            <button ref={selectButton} type="button" className="ui-btn ui-btn-ghost download-selection-done" data-focus="download-selection" disabled={removal.removing} onClick={toggleSelection}>
              完成
            </button>
          </>
        ) : (
          <>
            {group && (
              <button ref={backButton} className="ui-btn ui-btn-ghost downloads-toolbar-icon" type="button" aria-label="返回下载目录" data-focus="download-back" onClick={() => changeDirectory()}>
                <ArrowLeft size={18} />
              </button>
            )}
            {searchOpen ? (
              <div className="collections-search downloads-search">
                <Search size={16} aria-hidden="true" />
                <input
                  ref={searchInput}
                  type="search"
                  aria-label="搜索下载"
                  placeholder="搜索歌曲、目录或 BV 号"
                  value={search}
                  onChange={event => setSearch(event.currentTarget.value)}
                  onKeyDown={event => {
                    if (event.key === 'Escape') {
                      event.stopPropagation()
                      closeSearch()
                    }
                  }}
                />
                <button type="button" className="ui-btn ui-btn-ghost" aria-label="关闭搜索" onClick={closeSearch}>
                  <X size={16} />
                </button>
              </div>
            ) : (
              <>
                {group ? (
                  <h3 className="download-directory-title" title={group.title}>
                    {group.title}
                  </h3>
                ) : (
                  <div className="downloads-switch" role="group" aria-label="下载视图">
                    {modes.map(option => (
                      <button
                        key={option.id}
                        type="button"
                        ref={option.id === mode ? modeButton : undefined}
                        className="ui-btn ui-btn-ghost"
                        aria-pressed={mode === option.id}
                        onClick={() => {
                          if (option.id === mode) return
                          setMode(option.id)
                          setSelection(undefined)
                          setShowAll(false)
                        }}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                )}
                <button ref={searchButton} type="button" className="ui-btn ui-btn-ghost downloads-toolbar-icon downloads-search-trigger" aria-label="搜索下载" data-focus="download-search" onClick={() => focusSearch(() => setSearchOpen(true), searchInput)}>
                  <Search size={18} />
                </button>
              </>
            )}
            <button ref={selectButton} type="button" className="ui-btn ui-btn-ghost download-selection-trigger" data-focus="download-selection" disabled={!removal.eligibleCount} onClick={toggleSelection}>
              <ListChecks size={16} aria-hidden="true" />
              多选
            </button>
          </>
        )}
      </div>
      {group && (
        <div className="download-directory-meta">
          <small>{downloadCount(group)}</small>
          {group.tracks && (
            <div className="downloads-switch" role="group" aria-label="目录显示范围">
              <button className="ui-btn ui-btn-ghost" type="button" aria-pressed={!showAll} disabled={removal.selecting} onClick={() => setShowAll(false)}>
                仅看已下载
              </button>
              <button className="ui-btn ui-btn-ghost" type="button" aria-pressed={showAll} disabled={removal.selecting} onClick={() => setShowAll(true)}>
                全部曲目
              </button>
            </div>
          )}
        </div>
      )}
      {showBulkActions && (
        <DownloadSelectionBar removal={removal} onMatched={() => void refetchDownloads({cancelRefetch: false})}>
          {selectedRetries.length > 0 && <FloatingListAction label="重试所选" short="重试" icon={<RotateCcw />} disabled={removal.removing || offline.offline} onClick={retrySelected} />}
          {isMobile && selectedExports.length > 0 && <FloatingListAction label="导出" short="导出" icon={isIOS ? <Share /> : <FolderOutput />} disabled={exporting || removal.removing} onClick={() => void exportFiles(selectedExports)} />}
        </DownloadSelectionBar>
      )}
      {notice && (
        <p className="batch-message" role="status">
          {notice}
        </p>
      )}
      {error && <p className="inline-error">{error}</p>}
      {directories.error && <p className="inline-error">{commandErrorMessage(directories.error, '部分下载目录暂时无法读取')}</p>}
      {downloads.isError && !records.length ? (
        <div className="download-empty">{commandErrorMessage(downloads.error)}</div>
      ) : loading ? (
        <ListSkeleton label="正在读取下载" />
      ) : visibleList.rows.length ? (
        <div className="download-list" ref={list} data-selecting={showBulkActions || undefined}>
          {atDirectory &&
            renderedGroups.rows.map(item => {
              const eligible = item.records.filter(canRemoveDownload)
              const selected = eligible.filter(record => removal.ids.has(record.id)).length
              let checked: boolean | 'mixed' = selected > 0 && selected === eligible.length
              if (selected > 0 && selected < eligible.length) checked = 'mixed'
              const Mark = checked === 'mixed' ? Minus : Check
              return (
                <button
                  key={item.id}
                  className="ui-btn download-directory"
                  type="button"
                  role={removal.selecting ? 'checkbox' : undefined}
                  aria-checked={removal.selecting ? checked : undefined}
                  disabled={removal.selecting && (!eligible.length || removal.removing)}
                  onClick={() => (removal.selecting ? removal.toggleGroup(item.records) : changeDirectory(item.id))}
                >
                  <Artwork src={item.coverUrl} fallback={<Folder size={20} aria-hidden="true" />} variant="thumbnail" />
                  <span className="download-directory-copy">
                    <strong title={item.title}>{item.title}</strong>
                    <small>
                      {item.type && <span>{item.type}</span>}
                      {item.folder && (
                        <span className="download-folder-badge" title={item.folder}>
                          {item.folder}
                        </span>
                      )}
                      <span>{downloadCount(item)}</span>
                    </small>
                  </span>
                  <span className="download-directory-action" aria-hidden="true">
                    {removal.selecting ? <span className="download-check">{checked && <Mark size={13} />}</span> : <ChevronRight size={17} />}
                  </span>
                </button>
              )
            })}
          {!atDirectory &&
            rendered.rows.map(row => {
              if (row.kind === 'catalog') {
                const track = row.track
                const playable = catalogPlayback.get(track.id)?.[0]
                const title = track.displayTitle || track.title
                return (
                  <article key={`catalog:${track.id}`} className="download-row download-catalog-row" data-offline-unavailable={!playable || undefined}>
                    <Artwork src={track.coverUrl} variant="thumbnail" />
                    <div className="download-copy">
                      <strong title={title}>{title}</strong>
                      <small>
                        {track.artist || track.source.uploaderName || track.source.bvid} · {playable ? '已缓存' : '未下载'}
                      </small>
                    </div>
                    <div className="row-actions" data-slots={playable ? 2 : 1}>
                      {!removal.selecting && (
                        <>
                          {playable && (
                            <button className="icon-action" type="button" aria-label={`播放 ${title}`} onClick={() => void playLocal(playable)}>
                              <Play size={17} />
                            </button>
                          )}
                          <button className="icon-action" type="button" aria-label={`下载 ${title}`} disabled={offline.offline} onClick={() => chooseDownload([track])}>
                            <Download size={17} />
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                )
              }
              const item = row.record
              const track = item.track
              const title = downloadTitle(item)
              const completed = item.status === 'completed'
              const exportable = completed && isMobile
              const canRemove = canRemoveDownload(item)
              const retryable = canRetryDownload(item)
              const status = retryable ? commandErrorMessage(item.errorMessage, statusName[item.status]) : statusName[item.status]
              const completedFormat = completed ? downloadFormat(item.targetPath) : ''
              const detail = item.status === 'queued' ? '' : [completedFormat, item.receivedBytes > 0 ? formatBytes(item.receivedBytes) : '', item.totalBytes && !completed ? formatBytes(item.totalBytes) : ''].filter(Boolean).join(item.totalBytes && !completed ? ' / ' : ' · ')
              const selecting = removal.selecting && canRemove
              const queuedLocally = queuedIds.has(item.id)
              const preparing = item.status === 'queued' && activeItem?.id === item.id
              const resumable = item.status === 'paused' && item.track && item.options
              const taskDisabled = controlling || preparing || (item.status === 'paused' && activeItem?.id === item.id)
              const menu = completed && track ? {play: () => void act(item), removeDownload: () => removal.request([item])} : undefined
              return (
                <article
                  className="download-row"
                  key={item.id}
                  data-download-selected={(selecting && removal.ids.has(item.id)) || undefined}
                  onContextMenu={
                    removal.selecting
                      ? undefined
                      : event => {
                          if (track && menu) showTrackMenu(event, track, undefined, playableTracks, menu)
                        }
                  }
                >
                  <span className={'download-state ' + item.status} aria-hidden="true">
                    <DownloadStateIcon status={item.status} preparing={preparing} />
                  </span>
                  <div className="download-copy">
                    <strong title={title}>{title}</strong>
                    <small title={retryable ? status : item.targetPath}>
                      {preparing ? '准备下载' : status}
                      {detail ? ` · ${detail}` : ''}
                    </small>
                    {item.totalBytes && item.status === 'downloading' ? <progress aria-label="下载进度" max={item.totalBytes} value={item.receivedBytes} /> : null}
                  </div>
                  <div className="row-actions" data-slots={exportable ? 3 : 2}>
                    {removal.selecting ? (
                      canRemove && <DownloadSelectButton record={item} removal={removal} />
                    ) : (
                      <>
                        {(completed || retryable) && (
                          <button type="button" className="icon-action" disabled={Boolean(retrying) || (retryable && offline.offline)} aria-label={completed ? '播放下载的歌曲' : '重试'} onClick={() => void act(item)}>
                            {completed ? <Play size={17} /> : <RotateCcw size={17} />}
                          </button>
                        )}
                        {exportable && (
                          <button type="button" className="icon-action" disabled={exporting} aria-label={isIOS ? '分享或导出歌曲' : '导出到下载目录'} onClick={() => void exportFiles([item])}>
                            {isIOS ? <Share size={17} /> : <FolderOutput size={17} />}
                          </button>
                        )}
                        {completed && track && <TrackMenuButton track={track} tracks={playableTracks} actions={menu} label="更多下载操作" />}
                        {(retryable || (completed && !track)) && (
                          <button type="button" className="icon-action" aria-label="删除下载" title="删除下载" disabled={Boolean(retrying) || removal.removing} onClick={() => removal.request([item])}>
                            <Trash2 size={17} />
                          </button>
                        )}
                        {item.status === 'downloading' && (
                          <button type="button" className="icon-action" aria-label="暂停下载" title="暂停下载" disabled={taskDisabled} onClick={() => void control(item, 'pause')}>
                            <Pause size={17} />
                          </button>
                        )}
                        {resumable && (
                          <button type="button" className="icon-action" aria-label="继续下载" title="继续下载" disabled={taskDisabled || Boolean(activeItem) || Boolean(pausedId && pausedId !== item.id) || offline.offline} onClick={() => resumeDownload(item, client)}>
                            <Play size={17} />
                          </button>
                        )}
                        {(item.status === 'queued' || item.status === 'downloading' || item.status === 'paused') && (
                          <button
                            type="button"
                            className="icon-action"
                            aria-label={item.status === 'downloading' ? '取消下载' : '移除下载任务'}
                            title={item.status === 'downloading' ? '取消下载' : '移除下载任务'}
                            disabled={taskDisabled}
                            onClick={() => (queuedLocally ? removeQueuedTrack(item.trackId) : void control(item, 'cancel'))}
                          >
                            {item.status === 'paused' ? <Trash2 size={17} /> : <X size={17} />}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </article>
              )
            })}
          {visibleList.manualMore ? (
            <div ref={visibleList.tail}>
              <button type="button" className="collection-flat-button" onClick={visibleList.manualMore}>
                加载更多
              </button>
            </div>
          ) : (
            visibleList.more && <div ref={visibleList.tail} className="list-render-tail" aria-hidden="true" />
          )}
        </div>
      ) : (
        <div className="download-empty">
          <Download />
          <h3>{keyword ? '没有匹配的下载' : emptyTitle}</h3>
          {!keyword && !group && <p>在音乐库中点击歌曲右侧的下载按钮。</p>}
        </div>
      )}
      {diagnostics && <DiagnosticsViewer initialArea="download" onClose={() => setDiagnostics(false)} />}
      {removal.pending && (
        <CollectionDialog title="删除下载" onClose={removal.cancel} canClose={removal.canClose} className="download-removal-dialog">
          {batch && (busy || pausedId || batch.failures.length > 0) && (
            <div className="batch-message" role="status">
              {batchStatus}
              {' · '}
              {batch.completed} / {batch.total}
              {batch.skipped > 0 && ` · 跳过 ${batch.skipped}`}
              {batch.failures.length > 0 && ` · 失败 ${batch.failures.length}`}
              {!!batch.failures.length && (
                <details>
                  <summary>查看失败原因</summary>
                  {batch.failures.map((failure, index) => (
                    <p key={index}>{failure}</p>
                  ))}
                  <button type="button" className="collection-flat-button" onClick={() => setDiagnostics(true)}>
                    下载诊断
                  </button>
                </details>
              )}
            </div>
          )}
          <DownloadRemovalDetails removal={removal} keepsExportedFiles={isAndroid || isOHOS} />
          <footer>
            <button type="button" className="collection-flat-button" disabled={removal.removing} onClick={removal.cancel}>
              取消
            </button>
            <button type="button" className="collection-primary" disabled={removal.removing} onClick={() => void removal.confirm()}>
              {removal.removing ? '正在删除…' : '删除'}
            </button>
          </footer>
        </CollectionDialog>
      )}
    </section>
  )
}
const formatBytes = (bytes: number) => (bytes < 1024 * 1024 ? (bytes / 1024).toFixed(0) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB')

const downloadFormat = (path: string) => ({m4a: 'M4A', flac: 'FLAC', aac: 'AAC', mp3: 'MP3', wav: 'WAV'})[path.split('.').pop()?.toLowerCase() || ''] || '音频'

const retryDirectory = (item: DownloadRecord) => item.targetPath.replace(/[\\/][^\\/]+$/, '')
