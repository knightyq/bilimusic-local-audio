import './playlist-picker.css'
import {accountQueryKey, accountKeyAt} from '../../services/queryKeys'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {Check, Library, Link2, ListPlus, LoaderCircle, Plus} from '../../shared/icons'
import {useRef, useState, type ReactNode} from 'react'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {toTrack} from '../../services/collectionTrack'
import {addTracksToPlaylist, changeLinkedVideo, commandErrorMessage, createLinkedPlaylist, createLocalAudioPlaylist, createPlaylist, FAVORITES_PLAYLIST_ID, getVideoParts, listPlaylists, registerLocalAudio, saveLibraryTrack} from '../../services/desktopApi'
import type {Playlist} from '../../domain/library'
import {linkedFolderKey} from '../../services/linkedFolders'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {usePlayerStore} from '../player/playerStore'
import {playlistCapabilities, type PlaylistSelection} from './playlistSelection'
export function PlaylistPicker({selection, onClose, renderDialog}: {selection: PlaylistSelection; onClose: () => void; renderDialog?: (body: ReactNode, close: () => void) => ReactNode}) {
  const client = useQueryClient()
  const playlists = useQuery({queryKey: accountQueryKey('playlists'), queryFn: listPlaylists, networkMode: 'always'})
  const epoch = useRef(accountEpoch()).current
  const lookups = [...new Set(selection.items.flatMap(item => (item.kind === 'video' ? [item.bvid] : item.track.source.provider === 'bilibili' && !item.track.partCount ? [item.track.source.bvid] : [])))]
  const details = useQuery({queryKey: accountKeyAt(epoch, 'playlist-selection-parts', lookups), queryFn: () => Promise.all(lookups.map(bvid => getVideoParts(bvid))), enabled: Boolean(lookups.length), retry: false})
  const counts = Object.fromEntries((details.data || []).map(video => [video.bvid, video.parts.length]))
  const capabilities = playlistCapabilities(selection, counts)
  const resolving = Boolean(lookups.length && details.isPending)
  const [added, setAdded] = useState<string | null>(null)
  const [addedName, setAddedName] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [syncLinked, setSyncLinked] = useState(false)
  const [createdPlaylist, setCreatedPlaylist] = useState<Playlist | null>(null)
  const eligible = (playlists.data || []).filter(playlist => playlist.id !== createdPlaylist?.id && (playlist.biliFolderId ? capabilities.linked : capabilities.local))
  // 整部多 P 视频只能进与 B 站同步的收藏夹，这时勾选框直接锁在勾选状态。
  const linkedOnly = !capabilities.local
  const willSync = linkedOnly || syncLinked
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [completed, setCompleted] = useState<Record<string, Set<string>>>({})
  const markFavorites = (playlistId: string, tracks: Track[]) => {
    if (playlistId === FAVORITES_PLAYLIST_ID) for (const track of tracks) usePlayerStore.getState().updateTrack({...track, liked: true})
  }
  const addToLocalPlaylist = async (playlistId: string) => {
    if (epoch !== accountEpoch()) return
    if (selection.localFiles) {
      const saved = await registerLocalAudio(selection.localFiles, playlistId)
      if (epoch === accountEpoch()) markFavorites(playlistId, saved)
      return
    }
    const tracks = selection.items.flatMap(item => {
      if (item.kind === 'track') return [item.track]
      const video = details.data?.find(video => video.bvid === item.bvid)
      return video?.parts.length === 1 ? [toTrack(video, video.parts[0])] : []
    })
    const saved: Track[] = []
    for (const track of tracks) {
      if (epoch !== accountEpoch()) return
      saved.push(await saveLibraryTrack(track))
    }
    if (epoch !== accountEpoch()) return
    await addTracksToPlaylist(
      playlistId,
      saved.map(track => track.id)
    )
    if (epoch !== accountEpoch()) return
    markFavorites(playlistId, saved)
  }
  const addToLinkedPlaylist = async (playlistId: string, folderId: number) => {
    const videos = [...new Set(selection.items.map(item => (item.kind === 'video' ? item.bvid : item.track.source.bvid)))]
    for (const bvid of videos) {
      if (epoch !== accountEpoch()) return
      if (completed[playlistId]?.has(bvid)) continue
      const updated = await changeLinkedVideo(folderId, bvid, true)
      if (epoch !== accountEpoch()) return
      client.setQueryData(linkedFolderKey(folderId), updated)
      setCompleted(value => ({...value, [playlistId]: new Set(value[playlistId]).add(bvid)}))
    }
  }
  const finishAdd = async (playlist: Playlist) => {
    if (epoch !== accountEpoch()) return false
    setAdded(playlist.id)
    setAddedName(playlist.name)
    await Promise.all(['playlists', 'library', 'home-recent'].map(key => client.invalidateQueries({queryKey: accountKeyAt(epoch, key)})))
    return epoch === accountEpoch()
  }
  const performAdd = async (playlist: Playlist) => {
    if (epoch !== accountEpoch()) return
    setError('')
    try {
      await (playlist.biliFolderId ? addToLinkedPlaylist(playlist.id, playlist.biliFolderId) : addToLocalPlaylist(playlist.id))
      return await finishAdd(playlist)
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause))
      return false
    }
  }
  const add = async (playlist: Playlist) => {
    if (pending || epoch !== accountEpoch()) return
    setPending(true)
    try {
      await performAdd(playlist)
    } finally {
      setPending(false)
    }
  }
  const resetCreateForm = () => {
    setCreating(false)
    setNewName('')
    setSyncLinked(false)
    setCreatedPlaylist(null)
  }
  const createAndAdd = async () => {
    const name = newName.trim()
    if (pending || epoch !== accountEpoch() || (!createdPlaylist && !name)) return
    setPending(true)
    setError('')
    try {
      // Folder registration and local playlist creation share one database transaction.
      if (selection.localFiles) {
        const created = await createLocalAudioPlaylist(name, selection.localFiles)
        if (await finishAdd(created)) resetCreateForm()
        return
      }
      let playlist = createdPlaylist
      if (!playlist) {
        playlist = await (willSync ? createLinkedPlaylist(name) : createPlaylist(name))
        if (epoch !== accountEpoch()) return
        setCreatedPlaylist(playlist)
        await client.invalidateQueries({queryKey: accountKeyAt(epoch, 'playlists')})
      }
      if (await performAdd(playlist)) resetCreateForm()
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause))
    } finally {
      setPending(false)
    }
  }
  const label = selection.items.length === 1 ? (selection.items[0].kind === 'video' ? selection.items[0].title : selection.items[0].track.title) : `已选 ${selection.localFiles?.length ?? selection.items.length} 项`
  const close = () => {
    if (!pending) onClose()
  }
  const submitLabel = createdPlaylist ? '重试收藏' : selection.localFiles ? '创建并添加' : '创建并收藏'
  const pendingLabel = createdPlaylist ? '收藏中…' : '创建中…'
  const body = (
    <>
      <p>{label}</p>
      {resolving || playlists.isPending ? (
        <p role="status">
          <LoaderCircle className="spin" size={16} />
          正在读取歌单…
        </p>
      ) : (
        <div className="playlist-destinations">
          {eligible.map(playlist => (
            <button key={playlist.id} disabled={pending || added === playlist.id} onClick={() => void add(playlist)}>
              <span className="playlist-destination-art">{playlist.biliFolderId ? <Link2 size={20} /> : <Library size={20} />}</span>
              <span>
                <strong>{playlist.name}</strong>
                <small>
                  {playlist.trackCount} {playlist.biliFolderId ? '个视频 · B 站同步' : '首歌曲'}
                </small>
              </span>
              {added === playlist.id ? <Check size={18} /> : <ListPlus size={18} />}
            </button>
          ))}
          {(capabilities.local || capabilities.linked) &&
            (creating ? (
              <form
                className="playlist-create-inline"
                onSubmit={event => {
                  event.preventDefault()
                  void createAndAdd()
                }}
              >
                <input
                  autoFocus // eslint-disable-line jsx-a11y/no-autofocus -- focus the name field when the inline form opens
                  aria-label="歌单名称"
                  maxLength={willSync ? 40 : 80}
                  placeholder="歌单名称"
                  value={createdPlaylist?.name ?? newName}
                  readOnly={Boolean(createdPlaylist)}
                  disabled={pending}
                  onChange={event => setNewName(event.target.value)}
                />
                {capabilities.linked && !createdPlaylist && (
                  <label className="create-linked-option">
                    <input type="checkbox" checked={willSync} disabled={linkedOnly || pending} onChange={event => setSyncLinked(event.target.checked)} />
                    <span>
                      与 B 站收藏夹同步
                      <small>{linkedOnly ? '整部多 P 视频只能在 B 站账号下新建私密收藏夹' : '在 B 站账号下新建私密收藏夹'}</small>
                    </span>
                  </label>
                )}
                <button type="button" className="ui-btn ui-btn-ghost" disabled={pending} onClick={resetCreateForm}>
                  取消
                </button>
                <button type="submit" className="ui-btn ui-btn-primary large-primary" data-focus="playlist-create-submit" disabled={pending || (!createdPlaylist && !newName.trim())}>
                  {pending ? pendingLabel : submitLabel}
                </button>
              </form>
            ) : (
              <button type="button" className="playlist-destination-create" disabled={pending} onClick={() => setCreating(true)}>
                <span className="playlist-destination-art">
                  <Plus size={20} />
                </span>
                <span>
                  <strong>新建歌单</strong>
                  <small>{capabilities.local ? '创建歌单并收藏' : '在 B 站账号下新建私密收藏夹并收藏'}</small>
                </span>
                <Plus size={18} />
              </button>
            ))}
        </div>
      )}
      {!resolving && !playlists.isPending && !eligible.length && !capabilities.local && !capabilities.linked && <p className="collection-empty">当前选择同时包含整部多 P 视频和单独分 P，请分开收藏。</p>}
      {selection.items.some(item => item.kind === 'video' && counts[item.bvid] > 1) && <small className="playlist-capability-note">整部多 P 视频可收藏到与 B 站同步的歌单；单独分 P 可收藏到本地歌单。</small>}
      {(error || playlists.error || details.error) && (
        <p role="alert" className="inline-error">
          {error || commandErrorMessage(playlists.error || details.error)}
          {details.isError && (
            <button type="button" onClick={() => void details.refetch()}>
              重新读取视频信息
            </button>
          )}
        </p>
      )}
      {added && (
        <p role="status" className="playlist-added">
          <Check size={16} />
          已收藏到{addedName || playlists.data?.find(item => item.id === added)?.name}
        </p>
      )}
    </>
  )
  return renderDialog ? (
    renderDialog(body, close)
  ) : (
    <CollectionDialog title="收藏到歌单" onClose={close} canClose={() => !pending} className="unified-playlist-picker">
      {body}
    </CollectionDialog>
  )
}
