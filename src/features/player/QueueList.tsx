import {EntryList} from './EntryList'
import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {createPortal} from 'react-dom'
import {LocateCurrentButton} from '../../shared/LocateCurrentButton'
import {trackSubtitle, hasSeriesHeading, knownArtist, withoutSeriesPrefix} from '../../domain/sourceTitle'
import {useQueryClient} from '@tanstack/react-query'
import {hydrateSourceTitles} from './sourceTitles'
import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react'
import {ChevronDown, GripVertical, ListMusic, Play, ArrowDown, ArrowUp, Trash2} from '../../shared/icons'
import type {Track} from '../../domain/track'
import {isMobile} from '../../services/platform'
import {ActionMenu} from '../../shared/ActionMenu'
import {useRowContextMenu, type MenuPosition} from '../../shared/useRowContextMenu'
import {useVisibleVideoPages} from '../../shared/useVisibleVideoPages'
import {PlayingMark} from '../../shared/PlayingMark'
import {useLocateCurrentRow} from '../../shared/useLocateCurrentRow'
import {formatTrackDuration} from '../../shared/time'
import {chooseTrackPlaylist} from '../library/trackActionStore'
import {presentQueue} from './queueGroups'
import {prepareSeasonQueueEntry, usePlayerStore} from './playerStore'
import {useQueueDrag} from './useQueueDrag'

type QueueViewMemory = {scroll?: number; expanded: Record<string, boolean>}
type StartDrag = ReturnType<typeof useQueueDrag>['start']
type QueueListProps = {readonly open: boolean; readonly visible: boolean; readonly sorting: boolean; readonly locateHost: HTMLElement | null}

export function QueueList(props: QueueListProps) {
  const occurrences = usePlayerStore(state => state.occurrences)
  const source = usePlayerStore(state => state.queueSource)
  const key = source ? JSON.stringify([source.kind, source.collectionRef, source.creatorMid, source.creatorKeyword, source.title]) : ''
  if (occurrences)
    return props.visible ? (
      <div className="queue-list" data-virtual-scroll="">
        <EntryList key={occurrences.queueId} queue={occurrences} sorting={props.sorting} locateHost={props.locateHost} />
      </div>
    ) : null
  return <QueueListLifetime key={key} {...props} />
}

function QueueListLifetime({open, visible, sorting, locateHost}: QueueListProps) {
  const memory = useRef<QueueViewMemory>({expanded: {}})
  return visible ? <QueueListRows open={open} sorting={sorting} locateHost={locateHost} memory={memory.current} /> : null
}

function QueueListRows({open, sorting, memory, locateHost}: Omit<QueueListProps, 'visible'> & {readonly memory: QueueViewMemory}) {
  const queue = usePlayerStore(state => state.queue)
  const client = useQueryClient()
  useEffect(() => {
    if (open && queue.length)
      void hydrateSourceTitles(
        queue.map(track => track.id),
        client
      )
  }, [open, queue, client])
  const source = usePlayerStore(state => state.queueSource)
  const currentId = usePlayerStore(state => state.current?.id)
  const {structured, groups, partsOnly} = useMemo(() => presentQueue(queue, source?.kind), [queue, source?.kind])
  const root = useRef<HTMLDivElement>(null)
  const drag = useQueueDrag(root, open && sorting, groups)
  const startDrag = sorting ? drag.start.bind(drag) : undefined
  const [expanded, setExpanded] = useState(memory.expanded)
  const restore = useRef(memory.scroll)
  const playingIndex = groups.findIndex(item => item.tracks.some(track => track.id === currentId))
  const activeGroup = groups[playingIndex]
  const activeFolder = activeGroup && activeGroup.tracks.length > 1
  const activeExpanded = activeGroup ? (expanded[activeGroup.key] ?? true) : false
  const rowId = activeFolder && !activeExpanded ? activeGroup.key : activeGroup ? currentId : undefined

  useLayoutEffect(() => {
    if (!root.current || restore.current === undefined) return
    root.current.scrollTop = restore.current
  }, [])
  const locateCurrent = useLocateCurrentRow(root, open && restore.current === undefined, rowId, true)
  const setGroupOpen = (key: string, value: boolean) => {
    // eslint-disable-next-line react-hooks/immutability -- memory is shared state owned by QueueListLifetime's ref; mutating it preserves group expansion after the list unmounts.
    memory.expanded = {...memory.expanded, [key]: value}
    setExpanded(memory.expanded)
  }

  return (
    <div
      className="queue-list queue-tree"
      ref={root}
      {...drag.events}
      onScroll={event => {
        // eslint-disable-next-line react-hooks/immutability -- memory is shared state owned by QueueListLifetime's ref; the scroll offset survives list unmounts.
        memory.scroll = event.currentTarget.scrollTop
      }}
    >
      {locateHost &&
        createPortal(
          <LocateCurrentButton
            className="inline-action"
            playingIndex={playingIndex}
            onLocate={() => {
              if (activeFolder && !activeExpanded) setGroupOpen(activeGroup.key, true)
              locateCurrent(currentId)
            }}
          />,
          locateHost
        )}
      {groups.map((item, index) => {
        const active = item === activeGroup
        return item.tracks.length > 1 ? (
          <QueueVideo key={item.key} id={item.key} tracks={item.tracks} activeId={active ? currentId : undefined} expanded={expanded[item.key] ?? active} onToggle={() => setGroupOpen(item.key, !(expanded[item.key] ?? active))} index={index} count={groups.length} startDrag={startDrag} />
        ) : (
          <QueueTrack key={item.key} track={item.tracks[0]} active={active} observe={open} group={structured} label={partsOnly ? `P${item.tracks[0].source.page}` : String(index + 1)} groupIndex={index} groupCount={groups.length} startDrag={startDrag} />
        )
      })}
      {!queue.length && <p className="queue-empty">队列为空，可以从音乐库或搜索结果添加歌曲。</p>}
    </div>
  )
}

function QueueVideo({id, tracks, activeId, expanded, onToggle, index, count, startDrag}: {readonly id: string; readonly tracks: Track[]; readonly activeId?: string; readonly expanded: boolean; readonly onToggle: () => void; readonly index: number; readonly count: number; readonly startDrag?: StartDrag}) {
  const first = tracks[0]
  const menu = useRowContextMenu()
  const title = withoutSeriesPrefix(first.videoTitle || first.title, first.sourceTitleContext?.season?.title)
  const ids = tracks.map(track => track.id)
  return (
    <div className="queue-video" data-queue-block={first.id}>
      <div className="queue-entry queue-video-heading playing-row" onContextMenu={startDrag ? undefined : menu.onContextMenu} data-current-row={!expanded && activeId ? id : undefined}>
        <button type="button" className="queue-row-main" aria-current={!expanded && activeId ? 'true' : undefined} onClick={() => void usePlayerStore.getState().play(first)}>
          <span className="queue-row-number">{!expanded && activeId ? <PlayingMark /> : index + 1}</span>
          <strong>{title}</strong>
        </button>
        <button type="button" className="queue-parts-toggle" aria-label={expanded ? '收起选集' : '展开选集'} aria-expanded={expanded} onClick={onToggle}>
          <ChevronDown size={16} className={expanded ? 'rotated' : undefined} />
        </button>
        <QueueActions contextPosition={menu.position} title={title} ids={ids} tracks={tracks} onPlay={() => void usePlayerStore.getState().play(first)} group canUp={index > 0} canDown={index < count - 1} startDrag={startDrag} />
      </div>
      {expanded && (
        <div className="queue-video-parts">
          {tracks.map((track, partIndex) => (
            <QueueTrack key={track.id} track={track} active={track.id === activeId} label={`P${track.source.page}`} child groupIndex={partIndex} groupCount={tracks.length} startDrag={startDrag} />
          ))}
        </div>
      )}
    </div>
  )
}

function QueueTrack({
  track,
  active,
  label,
  groupIndex,
  groupCount,
  startDrag,
  child = false,
  observe = false,
  group = false
}: {
  readonly track: Track
  readonly active: boolean
  readonly label: string
  readonly groupIndex: number
  readonly groupCount: number
  readonly startDrag?: StartDrag
  readonly child?: boolean
  readonly observe?: boolean
  readonly group?: boolean
}) {
  const menu = useRowContextMenu()
  const title = track.displayTitle || track.title
  const source = usePlayerStore(state => state.queueSource)
  const season = track.sourceTitleContext?.season
  const subtitle = knownArtist(track) || (season && !hasSeriesHeading(track, source) ? trackSubtitle(track) : undefined)
  const {ref, pages} = useVisibleVideoPages(track.source.bvid, observe && Boolean(track.resolveParts) && track.partCount === undefined)
  useEffect(() => {
    if (observe && track.resolveParts && track.partCount === undefined && pages?.length) void prepareSeasonQueueEntry(track).catch(() => undefined)
  }, [observe, track, pages])
  const play = () => void usePlayerStore.getState().play(track)
  return (
    <div ref={ref} className={`queue-entry queue-track-row playing-row${child ? ' queue-part-row' : ''}`} data-current-row={active ? track.id : undefined} data-queue-block={child ? undefined : track.id} data-queue-part={child ? track.id : undefined} onContextMenu={startDrag ? undefined : menu.onContextMenu}>
      <button type="button" className="queue-row-main" aria-current={active ? 'true' : undefined} aria-label={`播放 ${title}`} onClick={play}>
        <span className="queue-row-number">{active ? <PlayingMark /> : label}</span>
        <strong className="queue-track-title">
          {title}
          {subtitle && <small>{subtitle}</small>}
        </strong>
        <small className="queue-row-duration">{formatTrackDuration(track.durationSeconds)}</small>
      </button>
      <QueueActions contextPosition={menu.position} title={title} ids={[track.id]} tracks={[track]} onPlay={play} group={group} flat={!group && !child} canUp={groupIndex > 0} canDown={groupIndex < groupCount - 1} startDrag={startDrag} />
    </div>
  )
}

function QueueActions({
  contextPosition,
  title,
  ids,
  tracks,
  onPlay,
  group,
  flat = false,
  canUp,
  canDown,
  startDrag
}: {
  readonly contextPosition?: MenuPosition
  readonly title: string
  readonly ids: string[]
  readonly tracks: Track[]
  readonly onPlay: () => void
  readonly group: boolean
  readonly flat?: boolean
  readonly canUp: boolean
  readonly canDown: boolean
  readonly startDrag?: StartDrag
}) {
  const [confirmRemove, setConfirmRemove] = useState(false)
  const move = (direction: -1 | 1) => {
    const state = usePlayerStore.getState()
    if (flat) state.moveInQueue(ids[0], direction)
    else state.moveQueueRows(ids, direction, group)
  }
  if (startDrag && (canUp || canDown))
    return (
      <button
        type="button"
        className="action-menu-trigger queue-drag-handle"
        title="拖动调整顺序"
        aria-label={`调整 ${title} 的顺序`}
        aria-keyshortcuts="ArrowUp ArrowDown"
        onPointerDown={event => startDrag(event, ids, group ? 'group' : flat ? 'track' : 'part')}
        onKeyDown={event => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
          event.preventDefault()
          const up = event.key === 'ArrowUp'
          if (up ? canUp : canDown) move(up ? -1 : 1)
        }}
      >
        <GripVertical size={18} />
      </button>
    )
  return (
    <>
      <ActionMenu sheet={isMobile} contextPosition={contextPosition} label={`队列操作：${title}`}>
        {close => (
          <>
            <button
              onClick={() => {
                close()
                onPlay()
              }}
            >
              <Play size={16} />
              播放
            </button>
            <button
              onClick={() => {
                close()
                chooseTrackPlaylist(tracks)
              }}
            >
              <ListMusic size={16} />
              加入歌单…
            </button>
            <button
              disabled={!canUp}
              onClick={() => {
                close()
                move(-1)
              }}
            >
              <ArrowUp size={16} />
              上移
            </button>
            <button
              disabled={!canDown}
              onClick={() => {
                close()
                move(1)
              }}
            >
              <ArrowDown size={16} />
              下移
            </button>
            <button
              onClick={() => {
                close()
                if (ids.length > 1) setConfirmRemove(true)
                else usePlayerStore.getState().removeQueueRows(ids)
              }}
            >
              <Trash2 size={16} />
              {ids.length > 1 ? '移出这一组' : '移出队列'}
            </button>
          </>
        )}
      </ActionMenu>
      {confirmRemove && (
        <ConfirmRemovalDialog title="移出队列分组" confirmLabel="移出这一组" onClose={() => setConfirmRemove(false)} onConfirm={() => usePlayerStore.getState().removeQueueRows(ids)}>
          从播放队列移出「{title}」及其全部 {ids.length} 首歌曲？
        </ConfirmRemovalDialog>
      )}
    </>
  )
}
