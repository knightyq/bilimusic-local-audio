import {useListDataDuringNavigation, useListReveal} from '../../shared/useListMotion'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {useListRows} from '../../shared/useListRows'
import {useRef, useState} from 'react'
import {useListPreferences, playlistEntity} from '../../services/listPreferences'
import {rankList} from '../../services/listOrdering'
import {useOrganizer, type Organizer} from '../../shared/useOrganizer'
import {CreatorsView} from '../collections/CreatorsView'
import {Plus} from '../../shared/icons'
import {CollectionsView} from '../collections/CollectionsView'
import type {Playlist} from '../../domain/library'
import type {Collection} from '../../services/collections'
import {SwipeTabPages} from '../../shared/SwipeTabPages'
import {PlaylistEntry} from './PlaylistEntry'
import {ImportPlaylistButton} from './ImportFavorites'
import {HubToolbar} from './HubToolbar'
import {useCompactLayout} from '../../shared/useCompactLayout'
import {isMobile} from '../../services/platform'
import {usePlayerStore} from '../player/playerStore'
import {playlistReference} from './playlistPlayback'

const tabs = [
  {id: 'playlists', label: '歌单'},
  {id: 'collections', label: '收藏'},
  {id: 'creators', label: '关注'}
] as const

export function PlaylistsView({
  playlists,
  loading,
  onOpen,
  onRemoved,
  onCreate,
  onImport,
  onCollectionOpen,
  onOpenFolder,
  onOpenCreatorFolder,
  section,
  onSectionChange
}: {
  readonly playlists: Playlist[]
  readonly loading?: boolean
  readonly onOpen: (id: string) => void
  readonly onRemoved: (id: string) => void
  readonly onCreate: () => void
  readonly onImport: () => void
  readonly onCollectionOpen: (item: Collection) => void
  readonly onOpenFolder: (id: string) => void
  readonly onOpenCreatorFolder: (id: string) => void
  readonly section: 'playlists' | 'collections' | 'creators'
  readonly onSectionChange: (section: 'playlists' | 'collections' | 'creators') => void
}) {
  const compact = useCompactLayout()
  const playingCollection = usePlayerStore(state => (compact && state.status === 'playing' && state.current ? state.queueSource?.collectionRef : undefined))
  const tabletWide = isMobile && !compact
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null)
  const preferences = useListPreferences()
  const visible = useListDataDuringNavigation(loading ? undefined : playlists, 'playlists')
  const ordered = rankList(visible || [], preferences.data?.preferences || [], playlistEntity)
  const organizer = useOrganizer(
    ordered.map(item => ({id: playlistEntity(item), name: item.name})),
    '整理歌单',
    {layout: 'grid'}
  )
  return (
    <section className="playlists-view listening-library">
      <SwipeTabPages
        tabs={tabs}
        value={section}
        onChange={onSectionChange}
        idPrefix="hub"
        panelId="listening-panel"
        label="个人音乐收藏"
        className="listening-tabs"
        tabActions={tabletWide && <div className="hub-tab-actions" ref={setHeaderActions} />}
        renderPanel={(pane, active) => {
          let actionsHost: HTMLDivElement | null | undefined
          if (tabletWide) actionsHost = active ? headerActions : null
          if (pane === 'creators') return <CreatorsView followed actionsHost={actionsHost} onOpen={onCollectionOpen} onOpenFolder={onOpenCreatorFolder} />
          if (pane === 'collections') return <CollectionsView hideHeading actionsHost={actionsHost} onOpenFolder={onOpenFolder} onOpenLinked={onOpen} onLinkedRemoved={onRemoved} onSelect={onCollectionOpen} />
          return (
            <>
              <HubToolbar
                className="listening-tools"
                summary={visible && `${visible.length} 个歌单`}
                actionsHost={actionsHost}
                actions={
                  <div className="hub-toolbar-actions library-action-rail">
                    {organizer.controls}
                    <button type="button" className="collection-icon library-create-action" aria-label="新建歌单" disabled={organizer.editing} onClick={onCreate}>
                      <Plus size={18} />
                    </button>
                    <ImportPlaylistButton disabled={organizer.editing} onClick={onImport} />
                  </div>
                }
              />
              {organizer.error && (
                <p className="inline-error" role="alert">
                  {organizer.error}
                </p>
              )}
              <PlaylistGrid playlists={organizer.order(ordered, playlistEntity)} organizer={organizer} active={active} loading={!visible} playingCollection={playingCollection} onOpen={onOpen} onRemoved={onRemoved} />
            </>
          )
        }}
      />
    </section>
  )
}

function PlaylistGrid({playlists, organizer, loading, active, playingCollection, onOpen, onRemoved}: {playlists: Playlist[]; loading: boolean; active: boolean; organizer: Organizer; playingCollection?: string; onOpen: (id: string) => void; onRemoved: (id: string) => void}) {
  const root = useRef<HTMLDivElement>(null)
  const rendered = useListRows(playlists, 'playlists', {active, all: organizer.editing})
  useListReveal(root, loading, playlists.length > 0, active)
  return loading ? (
    <ListSkeleton label="正在读取歌单" />
  ) : (
    <div ref={root} className="playlist-grid library-gallery" {...organizer.listProps}>
      {rendered.rows.map(playlist => (
        <PlaylistEntry gallery key={playlist.id} playlist={playlist} playing={playingCollection === playlistReference(playlist.id)} order={{organizer, id: playlistEntity(playlist)}} onOpen={() => onOpen(playlist.id)} onRemoved={() => onRemoved(playlist.id)} />
      ))}
      {rendered.more && <div ref={rendered.tail} className="list-render-tail" aria-hidden="true" />}
    </div>
  )
}
