import {accountQueryKey, accountKeyAt} from '../../services/queryKeys'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {Check, Library, Link2, ListPlus, LoaderCircle, Plus} from '../../shared/icons'
import {useState, type ReactNode} from 'react'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {toTrack} from '../../services/collectionTrack'
import {addTracksToPlaylist, changeLinkedVideo, commandErrorMessage, createLocalAudioPlaylist, FAVORITES_PLAYLIST_ID, getVideoParts, listPlaylists, registerLocalAudio, saveLibraryTrack} from '../../services/desktopApi'
import type {Playlist} from '../../domain/library'
import {linkedFolderKey} from '../../services/linkedFolders'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {usePlayerStore} from '../player/playerStore'
import {playlistCapabilities, type PlaylistSelection} from './playlistSelection'
export function PlaylistPicker({selection, onClose, renderDialog}: {selection: PlaylistSelection; onClose: () => void; renderDialog?: (body: ReactNode, close: () => void) => ReactNode}) {
  const client = useQueryClient()
  const playlists = useQuery({queryKey: accountQueryKey('playlists'), queryFn: listPlaylists, networkMode: 'always'})
  const [epoch] = useState(accountEpoch)
  const lookups = [
    ...new Set(
      selection.items.flatMap(item => {
        if (item.kind === 'video') return [item.bvid]
        return item.track.source.provider === 'bilibili' && !item.track.partCount ? [item.track.source.bvid] : []
      })
    )
  ]
  const details = useQuery({queryKey: accountKeyAt(epoch, 'playlist-selection-parts', lookups), queryFn: () => Promise.all(lookups.map(bvid => getVideoParts(bvid))), enabled: Boolean(lookups.length), retry: false})
  const counts = Object.fromEntries((details.data || []).map(video => [video.bvid, video.parts.length]))
  const capabilities = playlistCapabilities(selection, counts)
  const resolving = Boolean(lookups.length && details.isPending)
  const eligible = (playlists.data || []).filter(playlist => (playlist.biliFolderId ? capabilities.linked : capabilities.local))
  const [added, setAdded] = useState<Playlist | null>(null)
  const [playlistName, setPlaylistName] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [completed, setCompleted] = useState<Record<string, Set<string>>>({})
  const saveTracks = async (playlistId: string): Promise<Track[]> => {
    if (selection.localFiles) return registerLocalAudio(selection.localFiles, playlistId)
    const tracks = selection.items.flatMap(item => {
      if (item.kind === 'track') return [item.track]
      const video = details.data?.find(video => video.bvid === item.bvid)
      return video?.parts.length === 1 ? [toTrack(video, video.parts[0])] : []
    })
    const saved: Track[] = []
    for (const track of tracks) {
      if (epoch !== accountEpoch()) return []
      saved.push(await saveLibraryTrack(track))
    }
    if (epoch === accountEpoch())
      await addTracksToPlaylist(
        playlistId,
        saved.map(track => track.id)
      )
    return saved
  }

  const add = async (target: Playlist | {name: string; files: string[]}) => {
    if (pending || epoch !== accountEpoch()) return
    setPending(true)
    setError('')
    try {
      const creating = 'files' in target
      const playlist = creating ? await createLocalAudioPlaylist(target.name, target.files) : target
      if (epoch !== accountEpoch()) return
      if (creating) {
        setPlaylistName(null)
      } else if (playlist.biliFolderId) {
        const videos = [...new Set(selection.items.map(item => (item.kind === 'video' ? item.bvid : item.track.source.bvid)))]
        for (const bvid of videos) {
          if (epoch !== accountEpoch()) return
          if (completed[playlist.id]?.has(bvid)) continue
          const updated = await changeLinkedVideo(playlist.biliFolderId, bvid, true)
          if (epoch !== accountEpoch()) return
          client.setQueryData(linkedFolderKey(playlist.biliFolderId), updated)
          setCompleted(value => ({...value, [playlist.id]: new Set(value[playlist.id]).add(bvid)}))
        }
      } else {
        const saved = await saveTracks(playlist.id)
        if (epoch !== accountEpoch()) return
        if (playlist.id === FAVORITES_PLAYLIST_ID) for (const track of saved) usePlayerStore.getState().updateTrack({...track, liked: true})
      }
      setAdded(playlist)
      await Promise.all(['playlists', 'library', 'home-recent'].map(key => client.invalidateQueries({queryKey: accountKeyAt(epoch, key)})))
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause))
    } finally {
      setPending(false)
    }
  }
  const single = selection.items.length === 1 ? selection.items[0] : undefined
  const title = single?.kind === 'track' ? single.track.title : single?.title
  const label = title ?? `已选 ${selection.localFiles?.length ?? selection.items.length} 项`
  const close = () => {
    if (!pending) onClose()
  }
  const body = (
    <>
      <p>{label}</p>
      {pending && selection.localFiles && <p role="status">正在读取本地音频…</p>}
      {selection.localFiles && (playlistName === null ? (
        <button type="button" className="ui-btn ui-btn-ghost" disabled={pending} onClick={() => {
          setError('')
          setPlaylistName('')
        }}>
          <Plus size={17} /> 新建歌单
        </button>
      ) : (
        <form className="playlist-picker-create" onSubmit={event => {
          event.preventDefault()
          const name = playlistName.trim()
          if (selection.localFiles && name) void add({name, files: selection.localFiles})
        }}>
          {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the user just opened the playlist name field */}
          <input autoFocus aria-label="歌单名称" placeholder="歌单名称" maxLength={80} value={playlistName} disabled={pending} onChange={event => setPlaylistName(event.target.value)} />
          <div>
            <button type="button" className="ui-btn ui-btn-ghost" disabled={pending} onClick={() => {
              setError('')
              setPlaylistName(null)
            }}>取消</button>
            <button type="submit" className="ui-btn ui-btn-primary" disabled={pending || !playlistName.trim()}>创建并添加</button>
          </div>
        </form>
      ))}
      {playlistName === null && (resolving || playlists.isPending ? (
        <p role="status">
          <LoaderCircle className="spin" size={16} />
          正在读取歌单…
        </p>
      ) : (
        <div className="playlist-destinations">
          {eligible.map(playlist => (
            <button key={playlist.id} disabled={pending || added?.id === playlist.id} onClick={() => void add(playlist)}>
              <span className="playlist-destination-art">{playlist.biliFolderId ? <Link2 size={20} /> : <Library size={20} />}</span>
              <span>
                <strong>{playlist.name}</strong>
                <small>
                  {playlist.trackCount} {playlist.biliFolderId ? '个视频 · B 站同步' : '首歌曲'}
                </small>
              </span>
              {added?.id === playlist.id ? <Check size={18} /> : <ListPlus size={18} />}
            </button>
          ))}
        </div>
      ))}
      {!selection.localFiles && !resolving && !playlists.isPending && !eligible.length && <p className="collection-empty">{capabilities.linked ? '还没有关联歌单，请先导入 B 站收藏夹。' : capabilities.local ? '还没有歌单，请先创建一个。' : '当前选择同时包含整部多 P 视频和单独分 P，请分开收藏。'}</p>}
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
          已收藏到{added.name}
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
