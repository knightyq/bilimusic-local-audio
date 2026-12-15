import {useState, type ComponentProps} from 'react'
import {useQueryClient} from '@tanstack/react-query'
import {Album, FolderOpen, Heart, Link2, ListPlus, Pencil, Play, Plus, RefreshCw, ScanSearch, Trash2, Unlink2} from '../../shared/icons'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, deletePlaylist, listPlaylistTracks, renamePlaylist, unlinkBiliFolder} from '../../services/desktopApi'
import type {Playlist} from '../../domain/library'
import {linkedFolderKey, reloadLinkedFolder} from '../../services/linkedFolders'
import {ActionMenu} from '../../shared/ActionMenu'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {PlayingMark} from '../../shared/PlayingMark'
import type {MenuPosition} from '../../shared/useRowContextMenu'
import {usePlayerStore} from '../player/playerStore'
import {ExtensionCommands} from '../plugins/Contributions'
import {LibraryArtworkEntry} from './LibraryArtworkEntry'
import {PlaylistAddVideoDialog} from './PlaylistAddVideoDialog'
import {playlistPlaybackSource} from './playlistPlayback'

export function PlaylistMenu({
  playlist,
  onOpen,
  onRemoved,
  onRefresh,
  onRematch,
  onFindDuplicates,
  allowAddVideo,
  missingCount,
  contextPosition,
  listActions,
  disabled
}: {
  readonly playlist: Playlist
  readonly listActions?: {play: () => void; playNext: () => void; disabled: boolean}
  readonly onOpen?: () => void
  readonly onRemoved?: () => void
  readonly onRefresh?: () => Promise<unknown>
  readonly onRematch?: () => void
  readonly onFindDuplicates?: () => void
  readonly allowAddVideo?: boolean
  readonly missingCount?: number
  readonly contextPosition?: MenuPosition
  readonly disabled?: boolean
}) {
  const client = useQueryClient()
  const [action, setAction] = useState<'rename' | 'delete' | 'unlink'>()
  const [addingVideo, setAddingVideo] = useState(false)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const folderId = playlist.biliFolderId
  const label = '歌单'
  const title = action === 'rename' ? '重命名歌单' : action === 'unlink' ? '解除关联' : '删除歌单'
  const prepare = (next: typeof action) => {
    setName(playlist.name)
    setError('')
    setAction(next)
  }
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (cause) {
      setError(commandErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  const play = (queueNext: boolean) =>
    run(async () => {
      const epoch = accountEpoch()
      const tracks = await listPlaylistTracks(playlist.id)
      if (epoch !== accountEpoch()) return
      const player = usePlayerStore.getState()
      if (queueNext) player.playNext(tracks)
      else if (tracks[0]) await player.playFromList(tracks, tracks[0].id, playlistPlaybackSource(playlist), 0)
    })
  return (
    <>
      <ActionMenu sheet label={`${label}操作：${playlist.name}`} contextPosition={contextPosition} disabled={disabled}>
        {close => (
          <>
            <ExtensionCommands placement="playlist.context" menu onInvoke={close} getSelection={async () => ({playlist, tracks: await listPlaylistTracks(playlist.id)})} />
            {onOpen && (
              <button
                role="menuitem"
                onClick={() => {
                  close()
                  onOpen()
                }}
              >
                <FolderOpen size={16} />
                打开{label}
              </button>
            )}
            {allowAddVideo && (
              <button
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  close()
                  setAddingVideo(true)
                }}
              >
                <Plus size={16} />
                添加视频
              </button>
            )}
            {folderId ? (
              <>
                <button
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    close()
                    void run(() => (onRefresh ? onRefresh() : reloadLinkedFolder(client, folderId)))
                  }}
                >
                  <RefreshCw size={16} />
                  刷新收藏夹
                </button>
                <button
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    close()
                    prepare('unlink')
                  }}
                >
                  <Unlink2 size={16} />
                  解除关联
                </button>
              </>
            ) : (
              <>
                <button
                  role="menuitem"
                  disabled={busy || (listActions ? listActions.disabled : !playlist.trackCount)}
                  onClick={() => {
                    close()
                    if (listActions) listActions.play()
                    else void play(false)
                  }}
                >
                  <Play size={16} />
                  播放全部
                </button>
                <button
                  role="menuitem"
                  disabled={busy || (listActions ? listActions.disabled : !playlist.trackCount)}
                  onClick={() => {
                    close()
                    if (listActions) listActions.playNext()
                    else void play(true)
                  }}
                >
                  <ListPlus size={16} />
                  下一首播放
                </button>
                {onRematch && (
                  <button
                    role="menuitem"
                    disabled={busy}
                    onClick={() => {
                      close()
                      onRematch()
                    }}
                  >
                    <RefreshCw size={16} />
                    补全未匹配{missingCount ? ` · ${missingCount}` : ''}
                  </button>
                )}
                {onFindDuplicates && (
                  <button
                    role="menuitem"
                    disabled={busy}
                    onClick={() => {
                      close()
                      onFindDuplicates()
                    }}
                  >
                    <ScanSearch size={16} />
                    查找重复
                  </button>
                )}
                {!playlist.isSystem && (
                  <>
                    <button
                      role="menuitem"
                      disabled={busy}
                      onClick={() => {
                        close()
                        prepare('rename')
                      }}
                    >
                      <Pencil size={16} />
                      重命名歌单
                    </button>
                    <button
                      role="menuitem"
                      disabled={busy}
                      onClick={() => {
                        close()
                        prepare('delete')
                      }}
                    >
                      <Trash2 size={16} />
                      删除歌单
                    </button>
                  </>
                )}
              </>
            )}
          </>
        )}
      </ActionMenu>
      {addingVideo && <PlaylistAddVideoDialog playlist={playlist} onClose={() => setAddingVideo(false)} />}
      {error && !action && (
        <button type="button" className="library-toast" aria-live="assertive" onClick={() => setError('')}>
          {error}
        </button>
      )}
      {action && (
        <CollectionDialog
          title={title}
          canClose={() => !busy}
          onClose={() => {
            if (!busy) setAction(undefined)
          }}
        >
          <form
            onSubmit={event => {
              event.preventDefault()
              if (busy || (action === 'rename' && !name.trim())) return
              void run(async () => {
                const epoch = accountEpoch()
                if (action === 'rename') await renamePlaylist(playlist.id, name.trim())
                else if (action === 'unlink' && folderId) await unlinkBiliFolder(folderId)
                else await deletePlaylist(playlist.id)
                if (epoch !== accountEpoch()) return
                if (folderId) client.setQueryData(linkedFolderKey(folderId), null)
                setAction(undefined)
                if (action !== 'rename') onRemoved?.()
                await Promise.all(['playlists', 'library', 'home-recent'].map(key => client.invalidateQueries({queryKey: [key]})))
              })
            }}
          >
            {action === 'rename' ? <input aria-label="歌单名称" maxLength={80} value={name} onChange={event => setName(event.target.value)} /> : <p>{action === 'unlink' ? `解除「${playlist.name}」的关联？B 站原收藏夹会保留。` : `删除「${playlist.name}」？歌曲、播放记录和其他歌单会保留。`}</p>}
            {error && (
              <p className="inline-error" role="alert">
                {error}
              </p>
            )}
            <footer>
              <button type="button" className="collection-flat-button" disabled={busy} onClick={() => setAction(undefined)}>
                取消
              </button>
              <button type="submit" className={action === 'rename' ? 'collection-primary' : 'collection-flat-button action-danger'} disabled={busy || (action === 'rename' && !name.trim())}>
                {busy ? '处理中…' : title}
              </button>
            </footer>
          </form>
        </CollectionDialog>
      )}
    </>
  )
}

export function PlaylistEntry({
  playlist,
  sidebar = false,
  gallery = false,
  active = false,
  playing = false,
  order,
  onOpen,
  onRemoved
}: {
  readonly playlist: Playlist
  readonly sidebar?: boolean
  readonly gallery?: boolean
  readonly active?: boolean
  readonly playing?: boolean
  readonly order?: NonNullable<ComponentProps<typeof LibraryArtworkEntry>['order']>
  readonly onOpen: () => void
  readonly onRemoved?: () => void
}) {
  const subtitle = `${playlist.trackCount}${playlist.biliFolderId ? ' 个视频' : ' 首'}`
  return (
    <LibraryArtworkEntry
      gallery={gallery}
      className={playing ? 'playlist-playing' : undefined}
      coverUrl={playlist.coverUrl}
      artwork={{
        className: playlist.isSystem ? 'favorites-playlist-artwork' : undefined,
        fallback: playlist.isSystem ? <Heart size={17} fill="currentColor" /> : playlist.biliFolderId ? <Link2 aria-hidden="true" /> : <Album size={17} />,
        imageOverlay: playlist.isSystem ? (
          <span className="favorites-heart-overlay" aria-hidden="true">
            <Heart fill="none" strokeWidth={2.2} />
          </span>
        ) : undefined
      }}
      title={playlist.name}
      trailingAdornment={
        playing && (
          <span className="playlist-playing-label">
            <PlayingMark />
            正在播放
          </span>
        )
      }
      coverBadge={playlist.biliFolderId ? 'linked' : undefined}
      subtitle={subtitle}
      sidebar={sidebar}
      active={active}
      order={order}
      onOpen={onOpen}
      coverClassName={playlist.isSystem ? 'favorites-cover' : undefined}
      menu={position => <PlaylistMenu playlist={playlist} contextPosition={position} onOpen={onOpen} onRemoved={onRemoved} />}
    />
  )
}
