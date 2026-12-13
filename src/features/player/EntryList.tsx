import {ReplacementDialog} from '../library/ReplacementDialog'
import {useOfflinePlayback} from './offlinePlayback'
import {useState, useMemo, useRef, useCallback, type RefObject} from 'react'
import {createPortal} from 'react-dom'
import type {EntryQueue} from '../../domain/playbackQueue'
import {entryPlayer} from './playerStore'
import {rowKey, rowLabel, visibleRows} from './entryPlayer'
import {WindowedRows} from '../../shared/WindowedRows'
import {LocateCurrentButton} from '../../shared/LocateCurrentButton'
import {useLocateCurrentRow} from '../../shared/useLocateCurrentRow'
import {ActionMenu} from '../../shared/ActionMenu'
import {ArrowUp, ArrowDown, Trash2, ListMusic, ListVideo} from '../../shared/icons'
import {PlayingMark} from '../../shared/PlayingMark'
import {formatTrackDuration} from '../../shared/time'
import {isMobile} from '../../services/platform'
import {chooseTrackPlaylist} from '../library/trackActionStore'
import './entry-list.css'

type Props = {queue: EntryQueue; sorting?: boolean; locateHost?: HTMLElement | null; compact?: boolean; list?: RefObject<HTMLDivElement | null>}
export function EntryList({queue, sorting, locateHost, compact, list}: Readonly<Props>) {
  const fallback = useRef<HTMLDivElement>(null)
  const container = list ?? fallback
  const rows = useMemo(() => visibleRows(queue), [queue])
  const [choosing, choose] = useState<string>()
  const offline = useOfflinePlayback(s => s.offline)
  const candidate = choosing && rows.find(r => r.queueEntryId === choosing)
  const current = rows.findIndex(r => r.queueEntryId === queue.current)
  const locate = useLocateCurrentRow(container, true, queue.current)
  const range = useCallback(
    (first: number, end: number) => {
      void entryPlayer.details(rows.slice(first, end)).catch(() => undefined)
    },
    [rows]
  )
  const move = (index: number, direction: number) => {
    const target = rows[index + direction]
    if (!target || entryPlayer.queue !== queue) return
    const where = queue.entries.indexOf(target)
    entryPlayer.change({kind: 'move', id: rows[index].queueEntryId, where})
  }
  return (
    <>
      {!offline && candidate && candidate.content && (
        <ReplacementDialog
          key={candidate.queueEntryId}
          selection={{id: candidate.queueEntryId, song: {title: candidate.content.title, artists: candidate.content.artists ?? [], durationSeconds: candidate.content.durationMs === undefined ? undefined : candidate.content.durationMs / 1000, coverUrl: candidate.track?.coverUrl}}}
          onClose={() => choose(undefined)}
          onSelect={({track}) => {
            entryPlayer.rebind(queue.queueId, candidate.queueEntryId, track)
            choose(undefined)
          }}
        />
      )}
      {locateHost && createPortal(<LocateCurrentButton playingIndex={current} onLocate={() => locate(queue.current)} />, locateHost)}
      <WindowedRows container={container} rows={rows} identity={rowKey} className="entry-queue" estimate={compact ? 42 : 58} onRange={range}>
        {(row, index, measure) => {
          const id = row.queueEntryId
          const selected = id === queue.current
          const title = rowLabel(row, index)
          const names = row.content?.artists
          const suffix = names && names.length > 3 ? ' 等' : ''
          const subtitle = names?.length ? names.slice(0, 3).join(' / ') + suffix : row.track?.artist
          const seconds = row.track?.durationSeconds ?? (row.content?.durationMs ?? 0) / 1000
          const up = index === 0,
            down = index === rows.length - 1
          const select = () => {
            if (entryPlayer.queue?.queueId === queue.queueId) void entryPlayer.select(id)
          }
          return (
            <div {...measure} className="entry-queue-row" data-current-row={selected ? id : undefined}>
              <button type="button" className="entry-queue-play" data-row-primary="" data-focus={'queue-entry-' + id} aria-current={selected || undefined} aria-label={(row.status === 'unavailable' ? '重试 ' : '播放 ') + title} onClick={select}>
                <span>{selected && row.status === 'ready' ? <PlayingMark /> : index + 1}</span>
                <strong>
                  {title}
                  {!compact && <small>{row.status === 'unavailable' ? '点击重试' : subtitle}</small>}
                </strong>
                {!sorting && <small>{seconds ? formatTrackDuration(seconds) : ''}</small>}
              </button>
              {!compact &&
                (sorting ? (
                  <>
                    <button type="button" className="ui-btn ui-btn-ghost" disabled={up} aria-label="上移" onClick={() => move(index, -1)}>
                      <ArrowUp size={16} />
                    </button>
                    <button type="button" className="ui-btn ui-btn-ghost" disabled={down} aria-label="下移" onClick={() => move(index, 1)}>
                      <ArrowDown size={16} />
                    </button>
                  </>
                ) : (
                  <ActionMenu label={'队列操作 ' + title} sheet={isMobile}>
                    {close => (
                      <>
                        {!offline && row.content && (
                          <button
                            type="button"
                            onClick={() => {
                              close()
                              choose(id)
                            }}
                          >
                            <ListVideo size={16} />
                            更换视频
                          </button>
                        )}
                        {row.track && (
                          <button
                            type="button"
                            onClick={() => {
                              close()
                              if (row.track) chooseTrackPlaylist([row.track])
                            }}
                          >
                            <ListMusic size={16} />
                            加入歌单…
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={up}
                          onClick={() => {
                            close()
                            move(index, -1)
                          }}
                        >
                          <ArrowUp size={16} />
                          上移
                        </button>
                        <button
                          type="button"
                          disabled={down}
                          onClick={() => {
                            close()
                            move(index, 1)
                          }}
                        >
                          <ArrowDown size={16} />
                          下移
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            close()
                            if (entryPlayer.queue?.entries.some(item => item.queueEntryId === id)) entryPlayer.change({kind: 'remove', ids: [id]})
                          }}
                        >
                          <Trash2 size={16} />
                          移出队列
                        </button>
                      </>
                    )}
                  </ActionMenu>
                ))}
            </div>
          )
        }}
      </WindowedRows>
    </>
  )
}
