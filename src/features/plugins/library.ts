import {MUSIC_LIMITS, permissionsForCall} from '../../../packages/plugin-sdk/contract.mjs'
import {invoke} from '@tauri-apps/api/core'
import {open} from '@tauri-apps/plugin-dialog'
import * as library from '../../services/desktopApi'
import {favoriteVideoTrack, getSeason, seasonCollection} from '../../services/mediaSources'
import {toTrack} from '../../services/collectionTrack'
import {usePlayerStore} from '../player/playerStore'
import {candidateLines} from '../../domain/lrc'
import type {Track} from '../../domain/track'
import type {LyricCandidate, LyricLine, Playlist} from '../../services/desktopApi'
import {checkCall, confirm, failure, integer, list, page, record, requireAction, string, type Call, type Data, type PluginSession} from './context'
import {lyricLine, trackInfo, type Handler} from './music'
import {issueTrackRevision, prepareEnrichment, readTrackRevision} from './externalEvidence'
import {resolveSelection} from './selection'
import type {DownloadStatus} from '../../../packages/plugin-sdk/sdk.mjs'

export function downloadStatus(item: library.DownloadRecord): DownloadStatus {
  return item.status === 'queued' || item.status === 'paused' ? 'pending' : item.status
}

export function downloadInfo(session: PluginSession, item: library.DownloadRecord, removed = false) {
  const status = downloadStatus(item)
  return {
    ref: session.handle('download', item, item.id),
    status,
    track: item.track ? trackInfo(session, item.track) : null,
    downloadedBytes: item.receivedBytes,
    totalBytes: item.totalBytes,
    ...(status === 'failed' && {error: 'upstream_error'}),
    ...(status === 'missing' && {error: 'not_found'}),
    ...(removed && {removed: true})
  }
}

type PlaylistVersion = {id: string; name: string; tracks: string[]}

export function playlistInfo(session: PluginSession, playlist: Playlist, ids: string[] = []) {
  const signature: PlaylistVersion = {id: playlist.id, name: playlist.name, tracks: ids}
  return {
    ref: session.handle('playlist', playlist, playlist.id),
    name: playlist.name,
    itemCount: playlist.trackCount,
    kind: playlistKind(playlist),
    revision: session.handle('playlistRevision', signature, JSON.stringify(signature))
  }
}

function playlistKind(playlist: Playlist) {
  return playlist.biliFolderId ? 'linked' : playlist.isSystem ? 'favorite' : 'local'
}

function selectedPlaylist(session: PluginSession, input: Data) {
  const playlist = session.read<Playlist>('playlist', input.playlist)
  session.allow('library.write', 'targets', playlistKind(playlist))
  const expected = session.read<PlaylistVersion>('playlistRevision', input.revision)
  if (expected.id !== playlist.id) failure('stale_context', '版本与歌单不一致')
  return {playlist, expected}
}

function selectTracks(session: PluginSession, items: unknown, limit: number = MUSIC_LIMITS.tracks) {
  return list(items, limit).map(ref => session.read<Track>('track', ref))
}

async function materializeTracks(session: PluginSession, tracks: Track[]) {
  const result = []
  for (let track of tracks) {
    if (track.source.cid <= 0) {
      const detail = await library.getVideoParts(track.source.bvid)
      session.check()
      const part = detail.parts[0]
      if (!part) failure('not_found', '视频没有可用分 P')
      track = toTrack(detail, part)
    }
    result.push(library.toTrackInput(track))
  }
  return result
}

export async function pluginPlaylistTracks(playlist: Playlist) {
  if (!playlist.biliFolderId) return library.listPlaylistTracks(playlist.id)
  return (await library.getLinkedFolder(playlist.biliFolderId))?.videos.map(favoriteVideoTrack) ?? []
}

type RemoteItemResult = {videoId: string; code?: string}
async function editLinkedVideos(session: PluginSession, id: number, tracks: Track[], add: boolean, present: ReadonlySet<string>) {
  const results: RemoteItemResult[] = []
  const videos = [...new Set(tracks.map(track => track.source.bvid))]
  let blocked: string | undefined
  for (const videoId of videos) {
    session.check()
    if (present.has(videoId) === add) {
      results.push({videoId})
      continue
    }
    if (blocked) {
      results.push({videoId, code: blocked})
      continue
    }
    try {
      await library.changeLinkedVideo(id, videoId, add)
      results.push({videoId})
    } catch (error) {
      session.check()
      const code = errorCode(error)
      results.push({videoId, code})
      if (['rate_limited', 'auth_required', 'verification_required', 'stale_context'].includes(code)) blocked = code
    }
  }
  return results
}

function writeGrant(session: PluginSession, name: string, action: unknown) {
  session.allow(name, 'actions', action)
}

function lyricEdit(session: PluginSession, action: Data) {
  const change = record(action.change)
  session.allow('lyrics.write', 'actions', change.kind)
  if (change.kind === 'offset') return {kind: 'offset', milliseconds: integer(change.offsetMs, -86400000, 86400000)}
  if (change.kind === 'clear') return {kind: 'clear'}
  if (change.kind === 'select') {
    const candidate = session.read<LyricCandidate>('lyrics', change.candidate)
    return {
      kind: 'save',
      lyrics: {
        provider: candidate.provider,
        providerLyricId: String(candidate.id),
        rawText: candidate.syncedLyrics || candidate.plainLyrics || '',
        parsedJson: JSON.stringify(candidateLines(candidate))
      }
    }
  }
  if (change.kind !== 'replace') failure('invalid_argument', '歌词操作无效')
  const lines = list(change.lines, 10000).map(value => {
    const line = record(value)
    const timeMs = integer(line.startMs)
    const endTimeMs = line.endMs === undefined ? undefined : integer(line.endMs, timeMs)
    if (typeof line.text !== 'string' || line.text.length > 16384) failure('invalid_argument', '歌词文字无效')
    return {
      timeMs,
      endTimeMs,
      text: line.text,
      translation: line.translation,
      romanization: line.romanization,
      words:
        line.words === undefined
          ? undefined
          : list(line.words, 512).map(value => {
              const word = record(value)
              const start = integer(word.startMs, timeMs, endTimeMs)
              return {text: string(word.text, 16384), startTimeMs: start, endTimeMs: integer(word.endMs, start, endTimeMs)}
            })
    }
  })
  for (let index = 1; index < lines.length; index++) {
    if (lines[index].timeMs < lines[index - 1].timeMs) failure('invalid_argument', '歌词需要按时间排序')
  }
  const rawText = lines
    .map(({timeMs, text}) => {
      const minutes = Math.floor(timeMs / 60000)
      const seconds = String(Math.floor((timeMs % 60000) / 1000)).padStart(2, '0')
      return `[${minutes}:${seconds}.${String(timeMs % 1000).padStart(3, '0')}]${text.replace(/[\r\n]/g, ' ')}`
    })
    .join('\n')
  return {kind: 'save', lyrics: {provider: 'local', providerLyricId: '0', rawText, parsedJson: JSON.stringify(lines)}}
}

async function bookmarkItem(session: PluginSession, action: Data) {
  if (typeof action.target === 'string') return seasonCollection(session.read<Awaited<ReturnType<typeof getSeason>>['summary']>('collection', action.target))
  const source = record(action.target)
  if (source.provider !== 'bilibili') failure('unsupported', '不支持此收藏来源')
  if (source.kind === 'season') {
    const mid = integer(Number(source.creatorId), 1)
    const id = integer(Number(source.collectionId), 1)
    const season = await getSeason(mid, id)
    session.check()
    return seasonCollection(season.summary)
  }
  const data = await library.getVideoParts(string(source.videoId, 12))
  session.check()
  return {bvid: data.bvid, title: data.title, uploaderName: data.uploaderName ?? '', coverUrl: data.coverUrl ?? '', folderId: ''}
}

type Plan = {local: Data; target: string} | {remote: () => Promise<unknown>; target: string}

async function planAction(session: PluginSession, action: Data): Promise<Plan> {
  for (const permission of permissionsForCall('library.commit', [{actions: [action]}])) session.grant(permission)
  const kind = string(action.kind)
  if (kind === 'track.enrich') {
    const {track, song, expectedVersion, fields} = prepareEnrichment(session, action)
    return {local: {kind: 'enrich', track, expected: expectedVersion, song, fields, ...(action.skipIfChanged === true && {skipIfChanged: true})}, target: track.title}
  }
  if (kind !== 'track.metadata' && kind !== 'track.lyrics') writeGrant(session, 'library.write', kind)
  if (kind === 'playlist.create') {
    const name = string(action.name, 160).trim()
    if (name.length < 1 || [...name].length > 80) failure('invalid_argument', '歌单名称需为 1 到 80 个字符')
    const tracks = action.tracks ? selectTracks(session, action.tracks) : []
    session.allow('library.write', 'targets', action.mode)
    if (action.mode !== 'linked') return {local: {kind: 'create', name, tracks: await materializeTracks(session, tracks)}, target: name}
    return {
      target: name,
      async remote() {
        const playlist = await library.createLinkedPlaylist(name)
        session.check()
        if (!playlist.biliFolderId) failure('internal', '未能读取新建的关联收藏夹')
        const entries = await editLinkedVideos(session, playlist.biliFolderId, tracks, true, new Set())
        const [fresh, items] = await Promise.all([library.listPlaylists(), pluginPlaylistTracks(playlist)])
        const info = playlistInfo(
          session,
          fresh.find(item => item.id === playlist.id) ?? playlist,
          items.map(item => item.id)
        )
        return {ref: info.ref, revision: info.revision, items: entries}
      }
    }
  }
  if (kind.startsWith('playlist.')) {
    const {playlist, expected} = selectedPlaylist(session, action)
    const editKind = kind.slice('playlist.'.length)
    const tracks = ['add', 'remove', 'reorder'].includes(editKind) ? selectTracks(session, action.tracks, editKind === 'reorder' ? MUSIC_LIMITS.reorder : MUSIC_LIMITS.tracks) : []
    const position = action.position === undefined ? undefined : integer(action.position)
    const folderId = playlist.biliFolderId
    if (!folderId) {
      const edit = {kind: editKind, ...(editKind === 'rename' && {name: string(action.name, 160)}), ...(['add', 'remove', 'reorder'].includes(editKind) && {tracks: editKind === 'add' ? await materializeTracks(session, tracks) : tracks.map(track => track.id)}), ...(editKind === 'add' && {position})}
      return {local: {kind: 'playlist', expected, edit}, target: playlist.name}
    }
    if (!['add', 'remove'].includes(editKind)) failure('read_only', '关联收藏夹只支持添加和移除曲目')
    if (position !== undefined) failure('unsupported', 'B 站收藏夹的位置按远程规则排列')
    return {
      target: playlist.name,
      async remote() {
        const [playlists, rows] = await Promise.all([library.listPlaylists(), pluginPlaylistTracks(playlist)])
        const current = playlists.find(item => item.id === playlist.id)
        session.check()
        if (!current || JSON.stringify(expected) !== JSON.stringify({id: current.id, name: current.name, tracks: rows.map(row => row.id)})) failure('conflict', '歌单已更新，请重新读取')
        const items = await editLinkedVideos(session, folderId, tracks, editKind === 'add', new Set(rows.map(row => row.source.bvid)))
        const after = await pluginPlaylistTracks(playlist)
        const info = playlistInfo(
          session,
          {...current, trackCount: after.length},
          after.map(row => row.id)
        )
        return {ref: info.ref, revision: info.revision, items}
      }
    }
  }
  if (kind === 'collection.bookmark') {
    session.allow('library.write', 'targets', 'collection')
    const item = await bookmarkItem(session, action)
    return {local: {kind: 'bookmark', item, enabled: action.enabled}, target: item.title}
  }
  const track = session.read<Track>('track', action.track)
  if (kind === 'track.favorite') {
    session.allow('library.write', 'targets', 'favorite')
    const [source] = await materializeTracks(session, [track])
    return {local: {kind: 'favorite', track: source, enabled: action.enabled}, target: track.title}
  }
  if (kind === 'history.remove') {
    session.allow('library.write', 'targets', 'recent')
    const {canSync} = await library.checkHistoryDeletionScope()
    session.check()
    return canSync ? {remote: () => library.removeHistoryRecords([track.id]), target: track.title} : {local: {kind: 'history', id: track.id}, target: track.title}
  }
  if (kind === 'track.metadata') {
    const expected = readTrackRevision(session, 'metadataRevision', track, action.revision)
    const patch = record(action.patch)
    session.grant('metadata.write')
    const changes = Object.fromEntries(
      ['title', 'artist', 'album', 'artwork'].flatMap(field => {
        const value = patch[field]
        if (value === undefined) return []
        session.allow('metadata.write', 'fields', field)
        return [[field, value === null ? null : field === 'artwork' ? session.read<string>('artwork', value) : string(value, 2000)]]
      })
    )
    return {local: {kind: 'metadata', id: track.id, expected, patch: changes}, target: track.title}
  }
  if (kind === 'track.lyrics') {
    const expected = readTrackRevision(session, 'lyricsRevision', track, action.revision)
    return {local: {kind: 'lyrics', id: track.id, expected, edit: lyricEdit(session, action)}, target: track.title}
  }
  return failure('invalid_argument', '音乐库操作无效')
}

type LocalResult = {playlist?: Playlist; ids?: string[]; track?: library.StoredTrack; lyrics?: library.StoredLyrics; revision?: string; skipped?: boolean}
type LocalCommit = {applied?: LocalResult[]; failure?: {index: number; code: string}; replayed?: boolean}

const completed = new WeakMap<PluginSession, Map<string, {actions: string; result: Promise<unknown>}>>()

function errorCode(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error)) return 'internal'
  switch (error.code) {
    case 'invalid_input':
      return 'invalid_argument'
    case 'bili_rate_limited':
      return 'rate_limited'
    case 'bili_auth_required':
      return 'auth_required'
    case 'bili_verification_required':
      return 'verification_required'
    case 'account_changed':
      return 'stale_context'
    case 'provider_error':
    case 'bili_write_unconfirmed':
      return 'upstream_error'
    case 'database_error':
      return 'internal'
    default:
      return typeof error.code === 'string' ? error.code : 'internal'
  }
}

function commit(session: PluginSession, call: Call) {
  requireAction(call)
  const input = record(call.args[0])
  const id = string(input.operationId, 256)
  const actions = list(input.actions, 200).map(record)
  if (!actions.length) failure('invalid_argument', '请选择音乐库操作')
  let requests = completed.get(session)
  if (!requests) {
    requests = new Map()
    completed.set(session, requests)
  }
  const prior = requests.get(id)
  const signature = JSON.stringify(actions)
  if (prior) {
    if (prior.actions !== signature) failure('conflict', '同一操作编号的内容已变更')
    return prior.result
  }
  if (requests.size >= 1000) failure('limit_exceeded', '插件写入次数过多')
  const operation = async () => {
    const plans: Plan[] = []
    for (const [index, action] of actions.entries()) {
      checkCall(call)
      try {
        plans.push(await planAction(session, action))
        session.check()
      } catch (error) {
        session.check()
        checkCall(call)
        return {operationId: id, applied: [], rejected: actions.map((_, item) => ({index: item, code: item === index ? errorCode(error) : 'cancelled'}))}
      }
    }
    const targets = [...new Set(plans.map(plan => plan.target))]
    const preview = targets
      .slice(0, 4)
      .map(target => target.slice(0, 60))
      .join('、')
    const remaining = targets.length > 4 ? '等 ' + targets.length + ' 个目标' : ''
    await confirm(session, call, `提交 ${actions.length} 项音乐库修改（${preview}${remaining}）`)
    const local = plans.flatMap((plan, index) => ('local' in plan ? [{index, action: plan.local}] : []))
    const applied: {index: number; ref?: string; revision?: string; items?: RemoteItemResult[]}[] = []
    const rejected: {index: number; code: string}[] = []
    if (local.length) {
      const result = await invoke<LocalCommit>('extension_library_commit', {request: call.request, operation: id, actions: local.map(item => item.action)})
      session.check()
      checkCall(call)
      if (result.failure) {
        const {index, code} = result.failure
        return {operationId: id, applied, rejected: actions.map((_, item) => ({index: item, code: local[index].index === item ? code : 'cancelled'}))}
      }
      const changedTracks = new Map<string, Track>()
      result.applied?.forEach((value, offset) => {
        const {index, action} = local[offset]
        if (value.lyrics && !result.replayed) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: value.lyrics}))
        if (value.skipped) {
          rejected.push({index, code: 'conflict'})
        } else if (value.playlist) {
          const info = playlistInfo(session, value.playlist, value.ids)
          applied.push({index, ref: info.ref, revision: info.revision})
        } else if (value.track && value.revision) {
          const track = library.fromStoredTrack(value.track)
          if (['favorite', 'metadata', 'enrich'].includes(String(action.kind))) changedTracks.set(track.id, track)
          const {ref} = trackInfo(session, track)
          const kind = action.kind === 'lyrics' ? 'lyricsRevision' : 'metadataRevision'
          applied.push({index, ref, revision: issueTrackRevision(session, kind, value.track.id, value.revision)})
        } else applied.push({index})
      })
      if (!result.replayed) {
        for (const track of changedTracks.values()) usePlayerStore.getState().updateTrack(track)
        window.dispatchEvent(new Event('bilimusic-data-changed'))
        if (local.some(item => item.action.kind === 'history')) window.dispatchEvent(new Event('bilimusic-recent-changed'))
      }
    }
    for (const [index, plan] of plans.entries()) {
      if (!('remote' in plan)) continue
      checkCall(call)
      session.check()
      try {
        const result = await plan.remote()
        if (result && typeof result === 'object' && 'ref' in result && typeof result.ref === 'string') {
          applied.push({index, ref: result.ref, ...('revision' in result && typeof result.revision === 'string' && {revision: result.revision}), ...('items' in result && {items: result.items as RemoteItemResult[]})})
        } else applied.push({index})
      } catch (error) {
        session.check()
        rejected.push({index, code: errorCode(error)})
      }
    }
    applied.sort((a, b) => a.index - b.index)
    return {operationId: id, applied, rejected}
  }
  const result = operation()
  const cache = requests
  cache.set(id, {actions: signature, result})
  void result.then(
    value => {
      if (value.applied.length === 0) cache.delete(id)
    },
    () => cache.delete(id)
  )
  return result
}

export const libraryHandlers: Record<string, Handler> = {
  async 'library.listPlaylists'(session, {args: [cursor]}) {
    const playlists = await library.listPlaylists()
    session.check()
    const {items, next} = page(playlists, cursor)
    return {
      next,
      items: await Promise.all(
        items.map(async playlist =>
          playlistInfo(
            session,
            playlist,
            (await pluginPlaylistTracks(playlist)).map(track => track.id)
          )
        )
      )
    }
  },
  async 'library.listTracks'(session, {args: [raw]}) {
    const query = record(raw)
    session.allow('library.read', 'kinds', query.kind)
    const tracks = query.kind === 'playlist' ? await pluginPlaylistTracks(session.read<Playlist>('playlist', query.playlist)) : query.kind === 'recent' ? await library.listRecentTracks() : await library.listLibraryTracks(query.kind === 'favorites', query.kind === 'saved')
    session.check()
    const {items, next} = page(tracks, query.cursor)
    return {next, items: items.map(track => trackInfo(session, track))}
  },
  'library.resolveSelection'(session, call) {
    const selected = resolveSelection(session, call)
    return {
      tracks: selected.tracks.map(track => trackInfo(session, track)),
      ...(selected.playlist && {
        playlist: playlistInfo(
          session,
          selected.playlist,
          selected.tracks.map(track => track.id)
        )
      })
    }
  },
  'library.commit': commit,
  async 'metadata.read'(session, {args: [ref]}) {
    const track = session.read<Track>('track', ref)
    const fresh = (await library.listLibraryTracks()).find(candidate => candidate.id === track.id) ?? track
    const revision = await library.lyricMatchVersion(track.id)
    session.check()
    const scope = session.grant('metadata.read').scope
    const fields = scope && record(scope).fields ? list(record(scope).fields) : undefined
    const visible = (name: string) => !fields || fields.includes(name)
    const publicTrack = trackInfo(session, fresh)
    return {
      track: {...publicTrack, artist: visible('artist') ? publicTrack.artist : undefined, album: visible('album') ? publicTrack.album : undefined, artwork: visible('artwork') ? publicTrack.artwork : undefined, title: visible('title') ? publicTrack.title : ''},
      original: {title: visible('title') ? track.videoTitle || track.title : '', artists: visible('artist') && track.artist ? [track.artist] : [], album: visible('album') ? track.album : undefined},
      manual: fresh.titleOverridden && visible('title') ? ['title'] : [],
      revision: issueTrackRevision(session, 'metadataRevision', track.id, revision)
    }
  },
  async 'lyrics.read'(session, {args: [ref]}) {
    const track = session.read<Track>('track', ref)
    const lyrics = await library.getStoredLyrics(track.id)
    const revision = await library.lyricMatchVersion(track.id)
    session.check()
    if (!lyrics) return null
    let lines: LyricLine[] = []
    try {
      lines = JSON.parse(lyrics.parsedJson) as LyricLine[]
    } catch {
      /* Legacy raw rows may not have timed lines. */
    }
    return {selection: {provider: lyrics.provider, id: lyrics.providerLyricId}, lines: lines.map(lyricLine), offsetMs: lyrics.biasMs, revision: issueTrackRevision(session, 'lyricsRevision', track.id, revision)}
  },
  async 'downloads.list'(session, {args: [raw]}) {
    const filter = raw ? record(raw) : {}
    const downloads = await library.listDownloads()
    session.check()
    const {items, next} = page(
      downloads.filter(row => !filter.status || downloadStatus(row) === filter.status),
      filter.cursor
    )
    return {next, items: items.map(item => downloadInfo(session, item))}
  },
  async 'downloads.request'(session, call) {
    requireAction(call)
    const target = record(record(call.args[0]).target)
    if (!target.tracks) failure('invalid_argument', '请先解析并选择视频分 P')
    const tracks = list(target.tracks, MUSIC_LIMITS.downloads).map(ref => session.read<Track>('track', ref))
    await confirm(session, call, `下载 ${tracks.length} 首歌曲`)
    const directory = await open({directory: true, multiple: false, title: '选择下载目录'})
    if (!directory) failure('user_cancelled', '已取消下载')
    checkCall(call)
    const items: string[] = []
    const unavailable: string[] = []
    for (const track of tracks) {
      checkCall(call)
      session.grant('downloads.request')
      try {
        const saved = await library.saveLibraryTrack(track)
        checkCall(call)
        session.grant('downloads.request')
        await library.downloadTrack(saved, directory, true)
        const result = (await library.listDownloads()).find(item => item.trackId === track.id)
        session.check()
        if (result) {
          items.push(session.handle('download', result, result.id))
          continue
        }
      } catch {
        checkCall(call)
        session.grant('downloads.request')
      }
      unavailable.push(session.handle('track', track, track.id))
    }
    return {items, unavailable}
  },
  async 'downloads.manage'(session, call) {
    const input = record(call.args[0])
    writeGrant(session, 'downloads.manage', input.action)
    await confirm(session, call, input.action === 'remove' ? '删除所选下载项' : '重试所选下载项')
    const items = list(input.items, MUSIC_LIMITS.downloads).map(ref => ({ref, download: session.read<library.DownloadRecord>('download', ref)}))
    if (input.action === 'remove') {
      const result = await library.removeDownloads(items.map(({download}) => download.id))
      session.check()
      const failed = new Set(result.failed.map(row => row.id))
      return items.map(({ref, download}) => ({ref, ...(failed.has(download.id) && {error: 'internal'})}))
    }
    if (input.action !== 'retry') failure('invalid_argument', '下载操作无效')
    const results = []
    for (const {ref, download} of items) {
      checkCall(call)
      writeGrant(session, 'downloads.manage', input.action)
      if (!download.track) {
        results.push({ref, error: 'not_found'})
        continue
      }
      const directory = download.targetPath.slice(0, Math.max(download.targetPath.lastIndexOf('/'), download.targetPath.lastIndexOf('\\')))
      try {
        await library.downloadTrack(download.track, directory)
        results.push({ref})
      } catch {
        session.check()
        results.push({ref, error: 'upstream_error'})
      }
    }
    return results
  }
}
