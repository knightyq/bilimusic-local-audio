import {useSyncExternalStore, useState, useCallback, useEffect, useMemo, useRef, type ReactNode} from 'react'
import type {StandardNode, ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {WindowedRows} from '../../shared/WindowedRows'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {Artwork} from '../../shared/Artwork'
import {artworkQueue} from '../../shared/artworkQueue'
import {ChevronDown, ChevronRight, ListVideo, Music2, Check} from '../../shared/icons'
import {ReplacementDialog, ReplacementSearch, type VideoPickerProps} from '../library/ReplacementDialog'
import type {Snapshot} from './content'
import type {StandardPage} from './standardPages'
import {ContentDetails} from './ContentDetails'
import css from './standard.module.css'

type Model = Extract<StandardNode, {component: 'VideoPicker' | 'TrackList' | 'TrackRow'}>
type Props = {page: StandardPage; id: number; model: Model}
const identity = (item: ContentEntry) => item.sourceEntryId
function Cover({entry, page, snapshot}: Readonly<{entry: ContentEntry; page: StandardPage; snapshot: Snapshot}>) {
  const sources = useMemo(() => {
    const consumer = {kind: 'provider' as const, id: page.id, revision: snapshot.revision, identity: entry.sourceEntryId}
    const candidates = [...(entry.artwork ? [{ref: entry.artwork}] : []), ...(entry.artworkUrls ?? []).map(url => ({url}))]
    return candidates.flatMap(candidate => {
      try {
        return ['ref' in candidate ? page.session.artworkRequest(candidate.ref, consumer) : page.session.providerArtwork(candidate.url, consumer)]
      } catch {
        return []
      }
    })
  }, [page, entry, snapshot.revision])
  const [failed, setFailed] = useState<{entry: ContentEntry; index: number}>()
  // A previously successful fallback should not wait on failed candidates
  // again when virtualization remounts a row.
  const initial = useMemo(() => Math.max(0, sources.findIndex(artworkQueue.has)), [sources])
  const index = failed?.entry === entry ? failed.index : initial
  const next = useCallback(() => {
    if (index + 1 < sources.length) setFailed({entry, index: index + 1})
  }, [entry, index, sources.length])
  return <Artwork className={css.cover} resource={sources[index]} fallback={<Music2 />} onError={next} />
}

function useDirectory({model, page, id}: Props) {
  const directory = useMemo(() => page.source.open({directory: model.props.snapshot}), [model.props.snapshot, page])
  const state = useSyncExternalStore(directory.subscribe, () => directory.current)
  const [error, setError] = useState(false)
  const inFlight = useRef(false)
  const load = useCallback(
    async (more?: Snapshot) => {
      if (inFlight.current) return
      inFlight.current = true
      try {
        if (more) await directory.more(more)
        else await directory.ensure()
        page.check()
        setError(false)
      } catch {
        if (!page.visible) return
        const current = directory.current
        setError(!current || current === more)
      } finally {
        inFlight.current = false
      }
    },
    [directory, page]
  )
  useEffect(() => {
    if (!directory.current) void Promise.resolve().then(() => load())
  }, [load, directory])
  const range = useCallback(
    (start: number, end: number) => {
      void page.event(id, 'range', {start, end})
      if (!error && state && end >= state.ids.length - 8 && (state.next || (state.order && state.ids.length < (state.total ?? 0)))) void load(state)
    },
    [page, id, error, state, load]
  )
  return {state, error, load, range}
}

function picker(page: StandardPage, snapshot: Snapshot, entry: ContentEntry, close: () => void, selected: (id: string) => void): VideoPickerProps {
  const {sourceEntryId: id, title, artists, durationMs} = entry
  return {
    selection: {id, song: {title, artists: artists ?? [], durationSeconds: durationMs === undefined ? undefined : durationMs / 1000}, cover: <Cover entry={entry} page={page} snapshot={snapshot} />},
    onClose: close,
    onSelect: ({track}) => {
      page.check()
      if (!page.visible || !page.canSelect) return
      const {bvid, cid, page: part} = track.source
      page.source.bindings.set(snapshot, id, {kind: 'source', source: {provider: 'bilibili', videoId: bvid, partId: String(cid), part}})
      page.bind(snapshot, id, track)
      selected(id)
    }
  }
}

type RowProps = {hasMenu: boolean; owner: StandardPage['owner']; item: ContentEntry; rank?: number; cover: ReactNode; expanded: boolean; selected: boolean; bound: boolean; play: () => void; select?: () => void; toggle: () => void}
function Song({hasMenu, owner, item, rank, cover, expanded, selected, bound, play, select, toggle}: Readonly<RowProps>) {
  const names = item.artists ?? []
  const artists = names.slice(0, 3).join(' / ') + (names.length > 3 ? ' 等' : '')
  const credit = expanded ? (item.artistCredit ?? names.join(' / ')) : artists
  const key = 'content-' + item.sourceEntryId
  const directoryLink = Boolean(item.directory && rank !== undefined && !hasMenu && !item.album && !item.artistCredit)
  return (
    <>
      <div className={css.song} data-place={rank} data-directory={item.directory ? true : undefined} data-open={expanded || undefined}>
        {rank !== undefined && <span className={css.rank}>{rank}</span>}
        <button className={'ui-btn ui-btn-ghost ' + css.primary} type="button" data-focus={key} data-row-primary="" onClick={play} aria-current={selected || undefined}>
          {cover}
          <span className={css.copy} data-expanded={expanded || undefined}>
            <strong>{item.title}</strong>
            {credit ? <small>{credit}</small> : !expanded && item.subtitle && <small>{item.subtitle}</small>}
          </span>
          {directoryLink ? <ChevronRight className={css.next} size={17} aria-hidden="true" /> : <span className={css.match}>{bound && <Check size={14} aria-label="已选择视频" />}</span>}
        </button>
        {select && (
          <button className={'ui-btn ui-btn-ghost ' + css.action} type="button" aria-label={'选择视频 ' + item.title} data-focus={key + '-pick'} onClick={select}>
            <ListVideo size={18} />
          </button>
        )}
        {!directoryLink && (
          <button className={'ui-btn ui-btn-ghost ' + css.action} type="button" aria-label={'展开 ' + item.title} data-focus={key + '-more'} aria-expanded={expanded} onClick={toggle}>
            <ChevronDown size={18} />
          </button>
        )}
      </div>
      {expanded && (item.album || item.subtitle) && (
        <div className={css.details}>
          {item.album && <div>{item.album}</div>}
          {item.subtitle && <ContentDetails owner={owner} text={item.subtitle} />}
        </div>
      )}
    </>
  )
}

export function ContentList(props: Readonly<Props>) {
  const {model, page, id} = props
  const {state, error, load, range} = useDirectory(props)
  const [expanded, setExpanded] = useState(page.memory.expanded)
  const [selected, setSelected] = useState(page.memory.selected)
  const [editing, setEditing] = useState<ContentEntry>()
  const rows = useMemo(() => (state ? Array.from(state.items.values()) : []), [state])
  if (!state && !error) return <ListSkeleton label="正在加载歌曲" immediate />
  if (!state)
    return (
      <button type="button" className="ui-btn" onClick={() => void load()}>
        重试
      </button>
    )
  function row(item: ContentEntry, rank?: number) {
    const key = item.sourceEntryId
    return (
      <Song
        item={item}
        owner={page.owner}
        rank={rank}
        hasMenu={Boolean(page.runtime.tree.row(id)?.actions.menu)}
        cover={<Cover page={page} entry={item} snapshot={state!} />}
        expanded={expanded === key}
        selected={selected === key}
        bound={Boolean(page.source.bindings.get(state!, key))}
        play={() => {
          page.remember('selected', key)
          setSelected(key)
          if (('directory' in page.declaration || !page.runtime.tree.row(id)?.actions.press) && page.play(state!, key)) return
          void page.event(id, 'press', key, key)
        }}
        select={page.canSelect && !item.directory ? () => setEditing(item) : undefined}
        toggle={() => {
          page.remember('expanded', expanded === key ? undefined : key)
          setExpanded(page.memory.expanded)
          if (expanded !== key) void page.event(id, 'menu', key, key)
        }}
      />
    )
  }
  const item = 'sourceEntryId' in model.props ? state.items.get(model.props.sourceEntryId) : undefined
  if (model.component === 'VideoPicker' && item)
    return (
      <div className={css.picker}>
        <ReplacementSearch
          {...picker(
            page,
            state,
            item,
            () => void page.event(id, 'cancel', undefined, item.sourceEntryId),
            key => void page.event(id, 'select', key, key)
          )}
        />
      </div>
    )
  return (
    <>
      {error && (
        <button type="button" className="ui-btn" onClick={() => void load(state)}>
          重试
        </button>
      )}
      {model.component === 'TrackList' ? (
        <WindowedRows rows={rows} identity={identity} onRange={range}>
          {(entry, index, measure) => <article {...measure}>{row(entry, model.props.ranked ? (entry.rank ?? index + 1) : undefined)}</article>}
        </WindowedRows>
      ) : null}
      {model.component === 'TrackRow' && item && row(item, model.props.rank)}
      {(!rows.length || (model.component !== 'TrackList' && !item)) && (
        <div role="status" className={css.status}>
          暂无歌曲
        </div>
      )}
      {editing && state.items.get(editing.sourceEntryId) === editing && (
        <ReplacementDialog
          {...picker(
            page,
            state,
            editing,
            () => setEditing(undefined),
            key => {
              setEditing(undefined)
              void page.event(id, 'selectVideo', key, key)
            }
          )}
        />
      )}
    </>
  )
}
