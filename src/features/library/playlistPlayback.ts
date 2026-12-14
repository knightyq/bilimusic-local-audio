import {useQuery} from '@tanstack/react-query'
import type {Playlist} from '../../domain/library'
import type {Track} from '../../domain/track'
import {commands} from '../../services/bindings.gen'
import {accountQueryKey} from '../../services/queryKeys'
import {useCollectionProgressUpdates} from '../player/useCollectionProgressUpdates'
import type {QueueSource} from '../player/playerStore'

export const playlistReference = (id: string) => `playlist:${id}`

export function playlistPlaybackSource(playlist: Playlist): QueueSource {
  const collectionRef = playlistReference(playlist.id)
  return playlist.biliFolderId ? {kind: 'season', title: playlist.name, collectionRef, origin: 'linked-favorite'} : {kind: 'playlist', title: playlist.name, collectionRef, visibilityManaged: false}
}

export function usePlaylistLastTrack(playlistId: string | undefined, active = true) {
  const enabled = Boolean(playlistId) && active
  const query = useQuery({
    queryKey: accountQueryKey('playlist-last-track', playlistId),
    queryFn: () => commands.playlistLastTrack(playlistId!),
    enabled,
    networkMode: 'always',
    staleTime: 0
  })
  useCollectionProgressUpdates(playlistId ? playlistReference(playlistId) : '', enabled, query.refetch)
  return query
}

export function playlistStart(tracks: readonly Track[], lastTrackId: string | null | undefined, canPlay: (track: Track) => boolean) {
  const resume = lastTrackId ? tracks.find(track => canPlay(track) && (track.id === lastTrackId || (track.resolveParts && lastTrackId.startsWith(`bilibili:${track.source.bvid}:`)))) : undefined
  return {entry: resume ?? tracks.find(canPlay), resumeTrackId: resume ? lastTrackId : undefined}
}
