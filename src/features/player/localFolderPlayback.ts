import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {registerLocalAudio, type LocalAudioEntry} from '../../services/desktopApi'
import {completeLocalFolderQueue, playbackIntent, usePlayerStore, type QueueSource} from './playerStore'

type Folder = {
  epoch: number
  source: QueueSource & {localFolder: {uri: string}}
  tracks: Map<string, Track>
  prepared?: Track[]
  preparing?: boolean
  fillIntent?: number
}

export function createLocalFolderPlayback() {
  let folder: Folder | undefined
  let revision = 0

  const ownsQueue = (session: Folder) => session === folder && session.epoch === accountEpoch() && usePlayerStore.getState().queueSource?.localFolder === session.source.localFolder

  async function prepare(session: Folder, readFiles: () => Promise<LocalAudioEntry[]>, onError: (cause: unknown) => void) {
    session.preparing = true
    try {
      const uris = [...new Set((await readFiles()).map(file => file.uri))]
      const missing = uris.filter(uri => !session.tracks.has(uri))
      for (let index = 0; index < missing.length && ownsQueue(session); index += 24) {
        const batch = missing.slice(index, index + 24)
        const tracks = await registerLocalAudio(batch)
        if (tracks.length !== batch.length) throw new Error('文件夹中的歌曲已变化，请刷新列表')
        batch.forEach((uri, index) => session.tracks.set(uri, tracks[index]))
      }
      if (!ownsQueue(session)) return
      session.prepared = uris.flatMap(uri => session.tracks.get(uri) ?? [])
      if (session.fillIntent !== undefined) completeLocalFolderQueue(session.source.localFolder, session.fillIntent, session.prepared)
    } catch (cause) {
      if (ownsQueue(session)) onError(cause)
    } finally {
      session.preparing = false
    }
  }

  return async (uri: string | undefined, directory: {uri: string; name: string}, readFiles: () => Promise<LocalAudioEntry[]>, onError: (cause: unknown) => void) => {
    const request = ++revision
    const epoch = accountEpoch()
    const previousIntent = playbackIntent()
    const current = () => request === revision && epoch === accountEpoch()
    const canStart = () => current() && previousIntent === playbackIntent()
    const session: Folder = folder?.source.localFolder.uri === directory.uri && folder.epoch === epoch
      ? folder
      : {epoch, source: {kind: 'local-folder', title: directory.name, localFolder: {uri: directory.uri}}, tracks: new Map()}
    folder = session

    try {
      const files = uri ? undefined : await readFiles()
      const pickedUri = uri ?? files?.[0]?.uri
      if (!canStart()) return
      if (!pickedUri) throw new Error('此文件夹没有可播放的歌曲')
      const cached = session.tracks.get(pickedUri)
      const track = cached ?? (await registerLocalAudio([pickedUri], undefined, true))[0]
      if (!canStart()) return
      if (!track) throw new Error('找不到所选歌曲')
      session.tracks.set(pickedUri, track)

      const player = usePlayerStore.getState()
      const queued = uri && ownsQueue(session) && player.queue.find(item => item.id === track.id)
      const ordered = files ? files.flatMap(file => session.tracks.get(file.uri) ?? []) : session.prepared
      const complete = ordered && (!files || ordered.length === files.length) && ordered.some(item => item.id === track.id)
      if (queued) await player.play(queued, undefined, false, undefined, true)
      else await player.playFromList(complete ? ordered : [track], track.id, session.source, undefined, false, canStart)

      if (!current() || !ownsQueue(session)) return
      const state = usePlayerStore.getState()
      if (state.current?.id !== track.id || state.status === 'error') return
      if (!complete && state.queue.length === 1 && state.queue[0].id === track.id && !state.queueReversed) {
        session.fillIntent = playbackIntent()
        if (session.prepared && !files) completeLocalFolderQueue(session.source.localFolder, session.fillIntent, session.prepared)
        else if (!session.preparing) void prepare(session, files ? async () => files : readFiles, onError)
      }
    } catch (cause) {
      if (current()) onError(cause)
    }
  }
}
