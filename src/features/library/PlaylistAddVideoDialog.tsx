import {useState} from 'react'
import {useQueryClient} from '@tanstack/react-query'
import {bilibiliVideoLink} from '../../domain/bilibili'
import type {Playlist} from '../../domain/library'
import {accountEpoch} from '../../services/accountScope'
import {toTrack} from '../../services/collectionTrack'
import {addTracksToPlaylist, changeLinkedVideo, commandErrorMessage, FAVORITES_PLAYLIST_ID, getVideoParts, saveLibraryTrack} from '../../services/desktopApi'
import {linkedFolderKey} from '../../services/linkedFolders'
import {accountKeyAt} from '../../services/queryKeys'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {updatePlaybackFavorites} from '../player/playerStore'

export function PlaylistAddVideoDialog({playlist, onClose}: {readonly playlist: Playlist; readonly onClose: () => void}) {
  const client = useQueryClient()
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function addVideo() {
    if (busy) return
    const value = input.trim()
    if (!bilibiliVideoLink({bvid: value})) {
      setError('请输入有效的视频 BV 号')
      return
    }
    const bvid = `BV${value.slice(2)}`
    const epoch = accountEpoch()
    const current = () => epoch === accountEpoch()
    setBusy(true)
    setError('')
    try {
      if (playlist.biliFolderId) {
        const folder = await changeLinkedVideo(playlist.biliFolderId, bvid, true)
        if (!current()) return
        client.setQueryData(linkedFolderKey(playlist.biliFolderId), folder)
      } else {
        const video = await getVideoParts(bvid)
        if (!video.parts.length) throw new Error('视频没有可添加的分 P')
        const ids: string[] = []
        for (const part of video.parts) {
          if (!current()) return
          ids.push((await saveLibraryTrack(toTrack(video, part))).id)
        }
        if (!current()) return
        await addTracksToPlaylist(playlist.id, ids)
        if (current() && playlist.id === FAVORITES_PLAYLIST_ID) updatePlaybackFavorites(new Map(ids.map(id => [id, true])))
      }
      if (!current()) return
      await Promise.all(['playlists', 'library', 'home-recent'].map(key => client.invalidateQueries({queryKey: accountKeyAt(epoch, key)})))
      if (current()) onClose()
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    } finally {
      if (current()) setBusy(false)
    }
  }

  return (
    <CollectionDialog title="添加视频" mobileSheet canClose={() => !busy} onClose={onClose}>
      <form
        className="playlist-management"
        onSubmit={event => {
          event.preventDefault()
          void addVideo()
        }}
      >
        <input value={input} onChange={event => setInput(event.target.value)} aria-label="视频 BV 号" placeholder="输入视频 BV 号" maxLength={32} disabled={busy} />
        <button type="submit" className="collection-primary" disabled={busy || !input.trim()}>
          {busy ? '正在添加…' : playlist.biliFolderId ? '添加到 B 站收藏夹' : '添加到歌单'}
        </button>
      </form>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </CollectionDialog>
  )
}
