import {MUSIC_LIMITS} from '../../../packages/plugin-sdk/contract.mjs'
import {invoke} from '@tauri-apps/api/core'
import {fromStoredTrack, lyricMatchVersion, toTrackInput, type StoredLyrics, type StoredTrack} from '../../services/desktopApi'
import type {Track} from '../../domain/track'
import {checkCall, failure, list, record, type Call, type Data, type PluginSession} from './context'

import {dataAt, type MusicRecordFields} from './serviceRoutes'

type SourceSong = {provider: string; songId: string; title: string; artists: string[]; album?: string; coverUrl?: string; durationSeconds?: number}
type Evidence = {song: SourceSong; trackId: string; connection: string; expectedVersion: string; expires: number}
type RememberedSong = {song: SourceSong; live: boolean}
const memory = new WeakMap<PluginSession, Map<string, Map<string, RememberedSong>>>()

export function issueTrackRevision(session: PluginSession, kind: 'metadataRevision' | 'lyricsRevision', id: string, version: string) {
  return session.handle(kind, {id, version}, `${id}:${version}`)
}

export function readTrackRevision(session: PluginSession, kind: 'metadataRevision' | 'lyricsRevision', track: Track, ref: unknown) {
  const {id, version} = session.read<{id: string; version: string}>(kind, ref)
  if (id !== track.id) failure('stale_context', '版本与曲目不一致')
  return version
}

function firstField<T>(item: unknown, paths: string[], read: (value: unknown) => T | undefined) {
  for (const path of paths) {
    const result = read(dataAt(item, path))
    if (result !== undefined) return result
  }
  return undefined
}

function textField(value: unknown) {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function secureCover(value: unknown) {
  const url = textField(value)?.replace(/^(?:http:)?(?=\/\/[^/]+\/)/i, 'https:')
  return url && /^https:\/\//.test(url) ? url : undefined
}

function durationSeconds(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value / 1_000 : undefined
}

function sourceId(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const id = String(value)
  return /^\d{1,20}$/u.test(id) ? id : undefined
}

function artistNames(value: unknown) {
  const artists: unknown[] = Array.isArray(value) ? value : [value]
  const names = artists
    .slice(0, MUSIC_LIMITS.artists)
    .map(part => (typeof part === 'string' ? part : dataAt(part, 'name')))
    .filter((name): name is string => typeof name === 'string' && Boolean(name.trim()))
  return names.length ? names : undefined
}

export function rememberExternalSongs(session: PluginSession, connection: string, provider: string, data: unknown, fields: MusicRecordFields) {
  const rows = firstField(data, fields.lists, (value): unknown[] | undefined => (Array.isArray(value) && value.length ? value : undefined))
  if (!rows) return
  const historical = fields.historical === true
  const known = memory.get(session) ?? new Map<string, Map<string, RememberedSong>>()
  const byId = known.get(connection) ?? new Map<string, RememberedSong>()
  const items: unknown[] = rows.slice(0, 500)
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const songId = firstField(item, fields.id ?? ['id'], sourceId)
    const title = firstField(item, fields.title, textField)
    if (!songId || !title) continue
    if (historical && byId.get(songId)?.live) continue
    const album = firstField(item, fields.album, textField)
    const artists = firstField(item, fields.artists, artistNames) ?? []
    // A live provider result can refresh an existing song; keep the newest rows when pruning.
    byId.delete(songId)
    byId.set(songId, {
      live: !historical,
      song: {
        provider,
        songId,
        title: title.slice(0, 512),
        artists: artists.map((name: string) => name.trim().slice(0, 200)),
        album: album?.slice(0, 512),
        coverUrl: firstField(item, fields.cover, secureCover),
        durationSeconds: firstField(item, fields.durationMs, durationSeconds)
      }
    })
  }
  for (const id of byId.keys()) {
    if (byId.size <= 500) break
    byId.delete(id)
  }
  known.set(connection, byId)
  memory.set(session, known)
}

export async function issueEnrichment(session: PluginSession, track: Track, input: Data | undefined, requested: Pick<SourceSong, 'title' | 'artists'>) {
  if (!input || typeof input.provider !== 'string' || typeof input.connection !== 'string' || typeof input.recordId !== 'string') return {}
  session.read('connection', input.connection)
  const song = memory.get(session)?.get(input.connection)?.get(input.recordId)?.song
  if (!song || input.provider !== song.provider || requested.title !== song.title || JSON.stringify(requested.artists) !== JSON.stringify(song.artists)) return {}
  const expectedVersion = await lyricMatchVersion(track.id)
  session.check()
  return {
    enrichmentEvidence: session.handle<Evidence>('enrichment', {song, trackId: track.id, connection: input.connection, expectedVersion, expires: Date.now() + 120_000}),
    revision: issueTrackRevision(session, 'metadataRevision', track.id, expectedVersion)
  }
}

export function resolveEnrichment(session: PluginSession, input: Data) {
  const track = session.read<Track>('track', input.track)
  const evidence = session.read<Evidence>('enrichment', input.evidence)
  session.read('connection', evidence.connection)
  const version = readTrackRevision(session, 'metadataRevision', track, input.revision)
  if (evidence.trackId !== track.id || evidence.expectedVersion !== version) failure('invalid_argument', '补全凭据与曲目版本不一致')
  const fields = list(input.fields, 2)
  if (!fields.length || fields.some(field => field !== 'metadata' && field !== 'lyrics')) failure('invalid_argument', '补全字段无效')
  for (const field of fields) {
    const permission = session.grant(field === 'metadata' ? 'metadata.write' : 'lyrics.write')
    if (permission.scope && Object.keys(record(permission.scope)).length) failure('permission_denied', '补全曲目需要相应的完整字段权限')
  }
  return {
    prepared: {track: toTrackInput(track), song: evidence.song, fields, expectedVersion: version},
    expires: evidence.expires,
    connection: evidence.connection
  }
}

export function prepareEnrichment(session: PluginSession, input: Data) {
  const {expires, prepared} = resolveEnrichment(session, input)
  if (expires < Date.now()) failure('stale_context', '曲目补全凭据已失效')
  return prepared
}

export async function applyEnrichment(session: PluginSession, {expires, connection, prepared}: ReturnType<typeof resolveEnrichment>, call: Call) {
  checkCall(call)
  if (expires < Date.now()) return
  const expectedAccountSession = await invoke<string>('account_session')
  checkCall(call)
  session.read('connection', connection)
  const result = await invoke<{track: StoredTrack; lyrics?: StoredLyrics; changed: boolean}>('extension_enrich_track', {...prepared, expectedAccountSession}).catch((error: unknown) => {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'conflict') throw error
    return null
  })
  checkCall(call)
  session.check()
  if (!result) return
  if (result.lyrics) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: result.lyrics}))
  if (result.changed) window.dispatchEvent(new Event('bilimusic-data-changed'))
  return fromStoredTrack(result.track)
}
