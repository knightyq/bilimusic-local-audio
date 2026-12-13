import {PLUGIN_VIEW_TARGETS, validMinimumWebView} from './webview.mjs'
import type {ErrorCode, Json, LyricsSearchMatch, MethodName, PermissionName, Platform, PluginManifest, ProtocolPayloads} from './sdk.mjs'

export {PLUGIN_VIEW_TARGETS}
export const HOST_API_VERSION = 2
export const MUSIC_LIMITS = Object.freeze({artists: 48, tracks: 2_000, reorder: 10_000, downloads: 200})
export const FILE_CHUNK_BYTES = 512 * 1024
export const PACKAGE_FORMAT = 'bmplugin/1'
export const DESKTOP_PLATFORMS: readonly Platform[] = Object.freeze(['macos', 'windows', 'linux'])
export const PLUGIN_PLATFORMS: readonly Platform[] = Object.freeze([...DESKTOP_PLATFORMS, 'ios', 'android', 'car', 'harmony'])

export const HOST_CONTRACTS: Readonly<Record<string, number>> = Object.freeze({
  'catalog.video-search': 1,
  'catalog.recording-search': 1,
  'catalog.lyrics-search': 1,
  'bilimusic.content.browse': 1,
  'bilimusic.content.resolve': 1
})

// Open cross-plugin contract namespace: the host owns the names above and the
// `bilimusic.*` prefix; third-party providers use `<plugin-id>.<name>`.
export type ContractName = string & {readonly __contractName: true}

export const ERROR_CODES: readonly ErrorCode[] = Object.freeze([
  'invalid_argument',
  'unsupported',
  'not_found',
  'permission_denied',
  'user_cancelled',
  'cancelled',
  'stale_context',
  'conflict',
  'read_only',
  'auth_required',
  'verification_required',
  'offline',
  'upstream_error',
  'rate_limited',
  'busy',
  'limit_exceeded',
  'storage_full',
  'storage_too_large',
  'blob_revision_conflict',
  'storage_migrating',
  'storage_insufficient_space',
  'timeout',
  'internal'
])

export class PluginError extends Error {
  readonly code: ErrorCode
  readonly field?: string
  readonly retryAtMs?: number

  constructor(code: ErrorCode, message: string, details: {field?: string; retryAtMs?: number} = {}) {
    super(message)
    this.name = 'PluginError'
    this.code = ERROR_CODES.includes(code) ? code : 'internal'
    if (typeof details.field === 'string') this.field = details.field
    const retryAtMs = details.retryAtMs
    if (typeof retryAtMs === 'number' && Number.isSafeInteger(retryAtMs) && retryAtMs >= 0) this.retryAtMs = retryAtMs
  }

  toJSON(): {code: ErrorCode; message: string; field?: string; retryAtMs?: number} {
    const {code, message, field, retryAtMs} = this
    return {code, message, field, retryAtMs}
  }
}

type Check = (value: unknown) => boolean
type CheckMap = Record<string, Check>

const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])
const own = (value: unknown, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)
const plain = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) && Object.keys(value).every(key => !forbiddenKeys.has(key))
}
const text =
  (max = 4096, min = 1): Check =>
  value =>
    typeof value === 'string' && value.length >= min && value.length <= max && !value.includes('\0')
const integer =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Check =>
  value =>
    Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
const number =
  (min: number, max: number): Check =>
  value =>
    typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const bool: Check = value => typeof value === 'boolean'
const one =
  (...values: readonly unknown[]): Check =>
  value =>
    values.includes(value)
const any =
  (...checks: Check[]): Check =>
  value =>
    checks.some(check => check(value))
const array =
  (check: Check, max: number, min = 0): Check =>
  value =>
    Array.isArray(value) && value.length >= min && value.length <= max && value.every(check)
const object =
  (required: CheckMap, optional: CheckMap = {}): Check =>
  value =>
    plain(value) && Object.entries(required).every(([key, check]) => own(value, key) && check(value[key])) && Object.keys(value).every(key => own(required, key) || (own(optional, key) && (value[key] === undefined || optional[key](value[key]))))
const alternatives =
  (key: string, variants: CheckMap): Check =>
  value =>
    plain(value) && typeof value[key] === 'string' && own(variants, value[key]) && variants[value[key]](value)
const record =
  (check: Check, limit = 128): Check =>
  value =>
    plain(value) && Object.keys(value).length <= limit && Object.entries(value).every(([key, entry]) => text(256)(key) && check(entry))
const handle = text(512)
// Blob keys are limited in UTF-8 bytes, not UTF-16 code units, so the SDK and
// the host reject the same keys: 256 Chinese characters are 768 bytes.
const blobKey: Check = value => typeof value === 'string' && text(256)(value) && !value.includes('\0') && new TextEncoder().encode(value).length <= 256 && !value.includes('..') && !value.includes('\\') && !value.includes(':') && !value.startsWith('/')
const blobPrefix: Check = value => typeof value === 'string' && !value.includes('\0') && new TextEncoder().encode(value).length <= 256
const timestamp = integer()
const statisticsTimestamp = integer(0, 253_402_185_599_999)
const statisticsInput = object(
  {
    startMs: statisticsTimestamp,
    endMs: statisticsTimestamp,
    dimension: one('summary', 'day', 'track', 'artist')
  },
  {cursor: text(64)}
)
const localId = (value: unknown): boolean => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
const boundName = (value: unknown): boolean => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,127}$/.test(value)
const labelCharacters = /^[a-z0-9-]+$/
const lowerAlphaCharacter = /^[a-z]$/
const lowerAlphaNumericCharacter = /^[a-z0-9]$/
const pluginLabel = (value: unknown): boolean => typeof value === 'string' && value.length > 0 && value.length <= 48 && labelCharacters.test(value) && lowerAlphaCharacter.test(value[0]) && lowerAlphaNumericCharacter.test(value.at(-1) as string)
const pluginId = (value: unknown): boolean => {
  if (typeof value !== 'string') return false
  const labels = value.split('.')
  return labels.length === 2 && labels.every(pluginLabel)
}
const versionComponent = /^[1-9]\d{0,8}$/
const version = (value: unknown): boolean => {
  if (typeof value !== 'string') return false
  const parts = value.split('.')
  return parts.length === 3 && parts.every(part => part === '0' || versionComponent.test(part))
}
const byteMarker = (value: unknown): boolean => object({$bytes: value => typeof value === 'string' && value.length <= 24 * 1024 * 1024 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value)})(value)
const bytes = (value: unknown): boolean => (value instanceof Uint8Array ? value.byteLength <= 16 * 1024 * 1024 : byteMarker(value))
const json = (value: unknown, depth = 0): boolean => {
  if (depth > 32) return false
  if (value === null || bool(value) || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.length <= 10_000 && value.every(item => json(item, depth + 1))
  if (!plain(value)) return false
  if (own(value, '$bytes')) return byteMarker(value)
  return Object.keys(value).length <= 2_048 && Object.values(value).every(item => json(item, depth + 1))
}

const htmlPath = (value: unknown) => isPackagePath(value) && /^views\/.+\.html$/.test(value)
const uiPath = (value: unknown) => isPackagePath(value) && /^code\/.+\.js$/.test(value)
const vectorPath = (value: unknown) => isPackagePath(value) && /^icons\/.+\.json$/.test(value)
const videoId = (value: unknown) => typeof value === 'string' && /^BV[A-Za-z0-9]{10}$/.test(value)
const partId = (value: unknown) => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)

// <generated-contracts>
// Generated by npm run plugins:contracts from scripts/plugins/contracts.mjs
const checkIconReference: Check = object({kind: one('host', 'plugin'), id: localId})
const checkIconDeclaration: Check = object({id: localId, entry: vectorPath, name: localId})
const checkViewDeclaration: Check = any(
  object({id: localId, title: text(160, 1), presentation: one('page', 'panel', 'dialog'), entry: htmlPath}, {renderer: one('webview'), skeleton: one('list', 'detail', 'grid'), icon: checkIconReference}),
  object(
    {id: localId, title: text(160, 1), presentation: one('page', 'panel', 'dialog'), renderer: one('standard'), registration: localId, uiEntry: uiPath},
    {skeleton: one('list', 'detail', 'grid'), icon: checkIconReference, fallback: localId, components: array(one('Stack', 'Grid', 'Text', 'Button', 'Input', 'Tabs', 'Skeleton', 'Artwork', 'TrackRow', 'TrackList', 'VideoPicker', 'Menu', 'Status'), 13, 1)}
  )
)
const checkBrowseRequest: Check = object({directory: handle}, {sort: localId, filters: array(object({key: localId, value: text(512, 1)}), 32, 0), listRevision: handle, cursor: handle, limit: integer(1, 200), orderOffset: integer(0, 9007199254740991), entries: array(handle, 32, 1)})
const checkContentPlayback: Check = any(
  any(object({kind: one('source'), source: object({provider: one('bilibili'), videoId: videoId}, {partId: partId, part: integer(1, 1000000)})}), object({kind: one('track'), track: handle})),
  object({kind: one('resolve'), resolver: localId}),
  object({kind: one('match'), title: text(512, 1), artists: array(text(200, 1), 48, 0)}, {durationMs: integer(0, 9007199254740991), album: text(512, 1)})
)
const checkContentEntry: Check = object(
  {sourceEntryId: handle, title: text(512, 1)},
  {artists: array(text(200, 1), 48, 0), album: text(512, 1), artwork: handle, durationMs: integer(0, 9007199254740991), subtitle: text(512, 1), rank: integer(1, 999999), artistCredit: text(8192, 1), artworkUrls: array(text(2048, 1), 3, 1), playback: checkContentPlayback, directory: handle}
)
const checkBrowseResult: Check = object({directory: handle, listRevision: handle, items: array(checkContentEntry, 200, 0), reread: bool}, {next: handle, total: integer(0, 9007199254740991), continuous: bool, order: object({offset: integer(0, 9007199254740991), ids: array(handle, 200, 0), digest: text(64, 64)})})
const checkResolveRequest: Check = object({directory: handle, listRevision: handle, sourceEntryId: handle, purpose: one('play', 'prefetch', 'manual')})
const checkResolveCandidate: Check = any(object({kind: one('source'), source: object({provider: one('bilibili'), videoId: videoId}, {partId: partId, part: integer(1, 1000000)})}), object({kind: one('track'), track: handle}))
const checkResolveResult: Check = any(
  object({kind: one('candidates'), items: array(checkResolveCandidate, 50, 1)}),
  object({kind: one('unavailable')}),
  any(object({kind: one('source'), source: object({provider: one('bilibili'), videoId: videoId}, {partId: partId, part: integer(1, 1000000)})}), object({kind: one('track'), track: handle}))
)
const checkPlayListRequest: Check = object({snapshot: handle, sourceEntryId: handle})
const checkQueuePosition: Check = object({queueId: handle, revision: handle}, {current: handle})
const checkQueueEntry: Check = any(
  object({queueEntryId: handle, sourceEntryId: handle, title: text(512, 1), bindingVersion: integer(0, 9007199254740991), status: one('pending', 'resolving', 'unavailable')}, {artists: array(text(200, 1), 48, 0), album: text(512, 1), artwork: handle, durationMs: integer(0, 9007199254740991), subtitle: text(512, 1)}),
  object({queueEntryId: handle, sourceEntryId: handle, title: text(512, 1), bindingVersion: integer(0, 9007199254740991), status: one('ready'), track: handle}, {artists: array(text(200, 1), 48, 0), album: text(512, 1), artwork: handle, durationMs: integer(0, 9007199254740991), subtitle: text(512, 1)})
)
const checkQueueEntries: Check = object({queueId: handle, revision: handle, items: array(checkQueueEntry, 200, 0)}, {current: handle, next: handle})
const checkQueueEntryEdit: Check = any(
  object({kind: one('addList'), snapshot: handle, where: any(one('next', 'last'), integer(0, 9007199254740991))}),
  object({kind: one('moveEntry'), queueEntryId: handle, where: any(one('next', 'last'), integer(0, 9007199254740991))}),
  object({kind: one('removeEntries'), entryIds: array(handle, 2000, 1)})
)
const checkStackProps: Check = object({}, {direction: one('row', 'column'), gap: one('none', 'small', 'medium', 'large'), padding: one('none', 'small', 'medium', 'large')})
const checkGridProps: Check = any(object({columns: integer(1, 12)}, {gap: one('none', 'small', 'medium', 'large')}), object({minColumnWidth: integer(80, 600)}, {gap: one('none', 'small', 'medium', 'large')}))
const checkTextProps: Check = object({value: text(4096, 0)}, {tone: one('primary', 'secondary', 'accent', 'danger'), lines: integer(1, 8)})
const checkButtonProps: Check = object({label: text(512, 1)}, {icon: checkIconReference, disabled: bool, tone: one('primary', 'secondary', 'accent', 'danger')})
const checkInputProps: Check = object({label: text(512, 1), value: text(4096, 0)}, {placeholder: text(512, 1), disabled: bool, labelPosition: one('hidden', 'above')})
const checkTabsProps: Check = object({items: array(object({id: localId, label: text(512, 1)}), 32, 1), selected: localId})
const checkSkeletonProps: Check = object({variant: one('list', 'detail', 'grid')}, {rows: integer(1, 20)})
const checkArtworkProps: Check = object({artwork: handle, label: text(512, 1)}, {shape: one('cover', 'avatar')})
const checkTrackRowProps: Check = object({snapshot: handle, sourceEntryId: handle}, {rank: integer(0, 9007199254740991)})
const checkTrackListProps: Check = object({snapshot: handle}, {ranked: bool})
const checkVideoPickerProps: Check = object({snapshot: handle, sourceEntryId: handle})
const checkMenuProps: Check = object({label: text(512, 1), items: array(object({id: localId, label: text(512, 1)}, {icon: checkIconReference, disabled: bool}), 32, 1)})
const checkStatusProps: Check = object({state: one('loading', 'empty', 'error', 'stale', 'ready')}, {message: text(512, 1)})
const checkStandardNode: Check = any(
  object({component: one('Stack'), props: checkStackProps}),
  object({component: one('Grid'), props: checkGridProps}),
  object({component: one('Text'), props: checkTextProps}),
  object({component: one('Button'), props: checkButtonProps}),
  object({component: one('Input'), props: checkInputProps}),
  object({component: one('Tabs'), props: checkTabsProps}),
  object({component: one('Skeleton'), props: checkSkeletonProps}),
  object({component: one('Artwork'), props: checkArtworkProps}),
  object({component: one('TrackRow'), props: checkTrackRowProps}),
  object({component: one('TrackList'), props: checkTrackListProps}),
  object({component: one('VideoPicker'), props: checkVideoPickerProps}),
  object({component: one('Menu'), props: checkMenuProps}),
  object({component: one('Status'), props: checkStatusProps})
)
const checkStandardChange: Check = any(
  object({kind: one('create'), node: integer(1, 2147483647), value: checkStandardNode}),
  object({kind: one('insert'), parent: integer(0, 2147483647), node: integer(1, 2147483647), index: integer(0, 4096)}),
  object({kind: one('move'), parent: integer(0, 2147483647), node: integer(1, 2147483647), index: integer(0, 4096)}),
  object({kind: one('remove'), node: integer(1, 2147483647)}),
  object({kind: one('text'), node: integer(1, 2147483647), value: text(4096, 0)}),
  object({kind: one('update'), node: integer(1, 2147483647), value: checkStandardNode}),
  object({kind: one('listen'), node: integer(1, 2147483647), event: localId, action: handle}),
  object({kind: one('unlisten'), node: integer(1, 2147483647), event: localId})
)
const checkStandardBatch: Check = object({page: handle, sequence: integer(0, 9007199254740991), revision: handle, baseRevision: handle, changes: array(checkStandardChange, 4096, 1)})
const checkStandardReply: Check = any(object({kind: one('ack'), page: handle, sequence: integer(0, 9007199254740991), revision: handle}), object({kind: one('resync'), page: handle, sequence: integer(0, 9007199254740991), revision: handle}))
const protocolChecks: Record<keyof ProtocolPayloads, Check> = {
  IconReference: checkIconReference,
  IconDeclaration: checkIconDeclaration,
  ViewDeclaration: checkViewDeclaration,
  BrowseRequest: checkBrowseRequest,
  ContentPlayback: checkContentPlayback,
  ContentEntry: checkContentEntry,
  BrowseResult: checkBrowseResult,
  ResolveRequest: checkResolveRequest,
  ResolveCandidate: checkResolveCandidate,
  ResolveResult: checkResolveResult,
  PlayListRequest: checkPlayListRequest,
  QueuePosition: checkQueuePosition,
  QueueEntry: checkQueueEntry,
  QueueEntries: checkQueueEntries,
  QueueEntryEdit: checkQueueEntryEdit,
  StackProps: checkStackProps,
  GridProps: checkGridProps,
  TextProps: checkTextProps,
  ButtonProps: checkButtonProps,
  InputProps: checkInputProps,
  TabsProps: checkTabsProps,
  SkeletonProps: checkSkeletonProps,
  ArtworkProps: checkArtworkProps,
  TrackRowProps: checkTrackRowProps,
  TrackListProps: checkTrackListProps,
  VideoPickerProps: checkVideoPickerProps,
  MenuProps: checkMenuProps,
  StatusProps: checkStatusProps,
  StandardNode: checkStandardNode,
  StandardChange: checkStandardChange,
  StandardBatch: checkStandardBatch,
  StandardReply: checkStandardReply
}
export const PROTOCOL_MIN_APP = '0.6.0'
export const PROTOCOL_VERSIONS = Object.freeze({'bilimusic.content.browse': 1, 'bilimusic.content.resolve': 1, 'standard-ui': 1, 'standard-navigation': 1, 'player.queue-entries': 1} as const)
export const PROTOCOL_LIMITS = Object.freeze({'pageEntries': 200, 'batchBytes': 65536, 'unacknowledged': 4, 'nodes': 4096, 'depth': 32, 'icons': 64, 'navigationDepth': 8, 'navigationBytes': 131072} as const)
export const STANDARD_COMPONENTS = Object.freeze({
  'Stack': {'events': [], 'children': true},
  'Grid': {'events': [], 'children': true},
  'Text': {'events': [], 'children': false},
  'Button': {'events': ['press'], 'children': false},
  'Input': {'events': ['input', 'submit'], 'children': false},
  'Tabs': {'events': ['change'], 'children': false},
  'Skeleton': {'events': [], 'children': false},
  'Artwork': {'events': [], 'children': false},
  'TrackRow': {'events': ['press', 'menu', 'selectVideo'], 'children': false, 'capability': 'bilimusic.content.browse'},
  'TrackList': {'events': ['range', 'press', 'menu', 'selectVideo'], 'children': false, 'capability': 'bilimusic.content.browse'},
  'VideoPicker': {'events': ['select', 'cancel'], 'children': false, 'capability': 'catalog.search'},
  'Menu': {'events': ['select'], 'children': false},
  'Status': {'events': ['retry', 'refresh'], 'children': false}
} as const)
// </generated-contracts>

// QuickJS has no browser TextEncoder. Measure the JSON actually sent over
// the bridge, including escaped control characters and multi-byte glyphs.
function batchWithinLimit(value: unknown) {
  let length = 0
  for (const char of JSON.stringify(value)) {
    const point = char.codePointAt(0)!
    if (point < 128) length++
    else if (point < 2048) length += 2
    else if (point < 65536) length += 3
    else length += 4
    if (length > PROTOCOL_LIMITS.batchBytes) return false
  }
  return true
}

function validatePageOrder(page: ProtocolPayloads['BrowseResult']) {
  if (page.total !== undefined && page.items.length > page.total) throw new PluginError('invalid_argument', 'Content page exceeds the declared total', {field: 'total'})
  if (!unique(page.items.map(item => item.sourceEntryId))) throw new PluginError('invalid_argument', 'Duplicate entry in content page', {field: 'sourceEntryId'})
}

export function validateProtocolPayload<K extends keyof ProtocolPayloads>(kind: K, value: unknown): ProtocolPayloads[K] {
  if (!own(protocolChecks, kind) || !protocolChecks[kind](value)) throw new PluginError('invalid_argument', 'Invalid protocol payload', {field: kind})
  if (kind === 'StandardBatch' && !batchWithinLimit(value)) throw new PluginError('limit_exceeded', 'Standard UI batch exceeds the byte budget', {field: kind})
  if (kind === 'BrowseResult') validatePageOrder(value as ProtocolPayloads['BrowseResult'])
  return value as ProtocolPayloads[K]
}

const source = object({provider: boundName}, {videoId: handle, partId: handle, part: integer(1)})
const collection = object({provider: boundName, kind: one('season', 'series'), creatorId: handle, collectionId: handle})
const song = object({title: text(), artists: array(text(), MUSIC_LIMITS.artists)}, {album: text(), durationMs: timestamp})
const word = object({startMs: timestamp, endMs: timestamp, text: text(4096, 0)})
const lyric = object({startMs: timestamp, text: text(16_384, 0)}, {endMs: timestamp, translation: text(16_384, 0), romanization: text(16_384, 0), words: array(word, 512)})
const chapter = object({startMs: timestamp, title: text(160)})
const enrichFields = {track: handle, revision: handle, evidence: handle, fields: array(one('metadata', 'lyrics'), 2, 1)}
const partition = any(one('device', 'account'), object({connection: handle}))
const target = alternatives('kind', {
  search: object({kind: one('search'), query: text()}),
  track: object({kind: one('track'), track: handle}),
  video: object({kind: one('video'), source}),
  playlist: object({kind: one('playlist'), playlist: handle}),
  collection: object({kind: one('collection'), collection: handle}),
  settings: object({kind: one('settings'), section: one('account')}),
  external: object({kind: one('external'), url: text(8192)})
})
const playerModes = ['ordered', 'repeat', 'single', 'shuffle']
const action = alternatives('kind', {
  play: object({kind: one('play'), tracks: array(handle, MUSIC_LIMITS.tracks, 1)}, {startAt: integer(), collection: handle, enrich: array(object(enrichFields, {kind: one('track.enrich')}), MUSIC_LIMITS.tracks)}),
  resume: object({kind: one('resume')}),
  pause: object({kind: one('pause')}),
  seek: object({kind: one('seek'), positionMs: timestamp}),
  skip: object({kind: one('skip'), direction: one('previous', 'next')}),
  setVolume: object({kind: one('setVolume'), volume: number(0, 1)}),
  setSpeed: object({kind: one('setSpeed'), speed: number(0.25, 4)}),
  setMode: object({kind: one('setMode'), mode: one(...playerModes)})
})
const queueEdit = alternatives('kind', {
  add: object({kind: one('add'), tracks: array(handle, MUSIC_LIMITS.tracks, 1)}, {where: any(one('next', 'last'), integer()), enrich: array(object(enrichFields), MUSIC_LIMITS.tracks)}),
  remove: object({kind: one('remove'), entryIds: array(handle, MUSIC_LIMITS.tracks, 1)}),
  reorder: object({kind: one('reorder'), entryIds: array(handle, MUSIC_LIMITS.reorder)}),
  clear: object({kind: one('clear')})
})
const libraryAction = alternatives('kind', {
  'playlist.create': object({kind: one('playlist.create'), name: text(160), mode: one('local', 'linked')}, {tracks: array(handle, MUSIC_LIMITS.tracks)}),
  'playlist.rename': object({kind: one('playlist.rename'), playlist: handle, revision: handle, name: text(160)}),
  'playlist.delete': object({kind: one('playlist.delete'), playlist: handle, revision: handle}),
  'playlist.add': object({kind: one('playlist.add'), playlist: handle, revision: handle, tracks: array(handle, MUSIC_LIMITS.tracks, 1)}, {position: integer()}),
  'playlist.remove': object({kind: one('playlist.remove'), playlist: handle, revision: handle, tracks: array(handle, MUSIC_LIMITS.tracks, 1)}),
  'playlist.reorder': object({kind: one('playlist.reorder'), playlist: handle, revision: handle, tracks: array(handle, MUSIC_LIMITS.reorder)}),
  'collection.bookmark': object({kind: one('collection.bookmark'), target: any(handle, source), enabled: bool}),
  'track.favorite': object({kind: one('track.favorite'), track: handle, enabled: bool}, {revision: handle}),
  'history.remove': object({kind: one('history.remove'), track: handle}, {revision: handle}),
  'track.metadata': object({kind: one('track.metadata'), track: handle, revision: handle, patch: object({}, {title: any(text(), one(null)), artist: any(text(), one(null)), album: any(text(), one(null)), artwork: any(handle, one(null))})}),
  'track.lyrics': object({
    kind: one('track.lyrics'),
    track: handle,
    revision: handle,
    change: alternatives('kind', {
      select: object({kind: one('select'), candidate: handle}),
      replace: object({kind: one('replace'), lines: array(lyric, 10_000)}),
      offset: object({kind: one('offset'), offsetMs: integer(-86_400_000, 86_400_000)}),
      clear: object({kind: one('clear')})
    })
  }),
  'track.enrich': object({kind: one('track.enrich'), ...enrichFields}, {skipIfChanged: bool})
})
const slotStatus = one('loading', 'ready', 'empty', 'stale', 'error')
const slotAction = object({command: localId}, {args: json})
const card = object({title: text(160)}, {description: text(1_024), label: text(100), artwork: handle, status: slotStatus, action: slotAction})
const rankRow = object({id: handle, title: text(512)}, {subtitle: text(512), artwork: handle, badge: object({kind: one('hot', 'new', 'rising', 'info')}, {label: text(48)}), action: slotAction})
const rankedList = object({status: slotStatus, rows: array(rankRow, 200)}, {message: text(1_024), layout: object({}, {maxColumns: one(1, 2), initialVisibleRows: integer(1, 200), span: one('auto', 'full')}), retry: slotAction, more: slotAction})
const httpMethod = one('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')
const providerContract = object({contract: boundName, version: integer(1, 65535)}, {id: localId})

const lyricSearchMatch = object(
  {id: integer(1), title: text(512), artist: text(512, 0)},
  {
    album: text(512, 0),
    durationMs: timestamp,
    plain: text(16_384),
    synced: text(16_384),
    translation: text(16_384),
    romanization: text(16_384)
  }
)
const lyricSearchResults = array(value => {
  const item = value as {synced?: unknown; plain?: unknown}
  return lyricSearchMatch(item) && Boolean(item.synced || item.plain)
}, 12)

export function validateLyricsSearchResult(value: unknown): LyricsSearchMatch[] {
  const items = value as LyricsSearchMatch[]
  if (!lyricSearchResults(items) || !unique(items.map(item => item.id))) {
    throw new PluginError('invalid_argument', '插件返回的歌词格式无效')
  }
  return items
}

const define = (permission: PermissionName | undefined, required: readonly Check[] = [], optional: readonly Check[] = [], local = false) => Object.freeze({permission, required: Object.freeze(required), optional: Object.freeze(optional), local})
const owned = (required: readonly Check[] = [], optional: readonly Check[] = [], local = false) => define(undefined, required, optional, local)

export const METHODS: Readonly<Record<MethodName, Readonly<{permission?: PermissionName; local: boolean; required: readonly ((value: unknown) => boolean)[]; optional: readonly ((value: unknown) => boolean)[]}>>> = Object.freeze({
  'host.getInfo': owned(),
  'host.requestPermission': owned([boundName]),
  'commands.bind': define(undefined, [localId, value => typeof value === 'function'], [], true),
  'commands.execute': define(undefined, [localId], [json], true),
  'views.open': define('views.open', [localId], [json]),
  'views.close': owned([handle]),
  'views.handle': define(undefined, [localId, record(value => typeof value === 'function')], [], true),
  'views.post': owned([handle, boundName, json]),
  'views.createArtwork': define('views.open', [object({bytes, mime: one('image/png', 'image/jpeg', 'image/webp')})]),
  'views.referenceArtwork': define('http.request', [object({url: text(2048)})]),
  'views.publishSlot': define('views.contribute', [localId, any(card, rankedList, one(null))]),
  'workspace.open': owned([target]),
  'workspace.showActions': owned([object({target}, {actions: array(one('open', 'openCollection', 'play', 'queue', 'playlist', 'bookmark', 'download'), 7)})]),
  'workspace.notify': define('workspace.notify', [object({severity: one('info', 'warning', 'error', 'success'), message: text(1_024)}, {command: localId})]),
  'notifications.send': define('notifications.send', [object({title: text(160)}, {body: text(1_024, 0)})]),
  'workspace.prompt': owned([object({kind: one('confirm', 'select', 'input', 'progress'), title: text(160), detail: text(2_048, 0)}, {options: record(json)})]),
  'workspace.updateProgress': owned([handle, object({}, {completed: integer(), total: integer(), message: text(1_024, 0), done: bool})]),
  'workspace.getAppearance': owned(),
  'settings.get': owned([], [array(localId, 200)]),
  'settings.read': owned(),
  'settings.update': owned([any(object({expectedRevision: text(64), patch: record(any(bool, text(16_384, 0), integer(-Number.MAX_SAFE_INTEGER)), 200)}), record(json, 200))]),
  'diagnostics.log': owned([one('debug', 'info', 'warning', 'error'), boundName], [record(json, 32)]),
  'diagnostics.readOwn': owned([], [handle]),
  'player.getState': define('player.read'),
  'player.getQueue': define('player.read', [], [handle]),
  'player.getQueueEntries': define('player.read', [], [handle]),
  'player.playList': define('player.control', [checkPlayListRequest]),
  'player.run': define('player.control', [action]),
  'player.editQueue': define('player.queue.write', [object({revision: handle, edit: any(queueEdit, checkQueueEntryEdit)})]),
  'catalog.search': define('catalog.search', [
    alternatives('kind', {
      video: object({kind: one('video'), query: text()}, {cursor: handle, provider: boundName}),
      recording: object({kind: one('recording'), query: song}, {cursor: handle, provider: boundName}),
      lyrics: object({kind: one('lyrics'), query: song}, {cursor: handle, provider: boundName})
    })
  ]),
  'catalog.resolve': define('catalog.search', [any(object({candidate: handle}), object({url: text(8_192)}), object({source}))]),
  'catalog.readCollection': define('catalog.search', [any(handle, collection)], [handle]),
  'catalog.matchExternal': define('catalog.search', [song], [object({}, {origin: object({provider: boundName, recordId: handle}, {connection: handle}), candidate: handle})]),
  'library.listPlaylists': define('library.read', [], [handle]),
  'library.listTracks': define('library.read', [object({kind: one('saved', 'favorites', 'recent', 'playlist')}, {playlist: handle, cursor: handle})]),
  'library.resolveSelection': owned([handle]),
  'library.choosePlaylist': owned([], [object({}, {mode: one('local', 'linked'), title: text(160), allowCreate: bool})]),
  'library.commit': owned([object({operationId: handle, actions: array(libraryAction, 200, 1)})]),
  'metadata.read': define('metadata.read', [handle]),
  'lyrics.read': define('lyrics.read', [handle]),
  'chapters.readCurrent': define('chapters.read'),
  'chapters.commit': define('chapters.write', [object({editToken: handle, entries: any(array(chapter, 200, 1), one(null))})]),
  'statistics.query': define('statistics.read', [
    value => {
      const input = value as {startMs: number; endMs: number}
      return statisticsInput(input) && input.startMs < input.endMs
    }
  ]),
  'downloads.list': define('downloads.read', [], [object({}, {cursor: handle, status: one('pending', 'downloading', 'completed', 'failed', 'missing')})]),
  'downloads.request': define('downloads.request', [object({target: any(object({tracks: array(handle, MUSIC_LIMITS.downloads, 1)}), object({video: source}))})]),
  'downloads.manage': define('downloads.manage', [object({action: one('retry', 'remove'), items: array(handle, MUSIC_LIMITS.downloads, 1)})]),
  'files.pick': owned([object({mode: one('open', 'save')}, {types: array(text(128), 48), multiple: bool, suggestedName: text(256)})]),
  'files.read': define('files.read', [handle], [object({}, {offset: integer(), length: integer(1, FILE_CHUNK_BYTES)})]),
  'files.write': define('files.write', [handle, bytes], [object({}, {offset: integer(), commit: bool})]),
  'files.release': owned([handle]),
  'clipboard.read': define('clipboard.read', [object({type: one('text', 'image')})]),
  'clipboard.write': define('clipboard.write', [
    alternatives('type', {
      text: object({type: one('text'), value: text(1_024 * 1024, 0)}),
      image: object({type: one('image'), value: bytes})
    })
  ]),
  'audio.probe': define('audio.decode', [object({file: handle})]),
  'audio.sample': owned([
    alternatives('source', {
      microphone: object({source: one('microphone'), durationMs: integer(1, 60_000)}),
      current: object({source: one('current'), durationMs: integer(1, 60_000)}, {startMs: timestamp}),
      file: object({source: one('file'), file: handle, durationMs: integer(1, 60_000)}, {startMs: timestamp})
    })
  ]),
  'http.request': define('http.request', [object({url: text(8_192), method: httpMethod, responseType: one('json', 'text', 'bytes')}, {headers: record(text(4_096), 32), body: any(json, bytes)})]),
  'accounts.list': define('accounts.connect', [boundName]),
  'accounts.connect': define('accounts.connect', [boundName]),
  'accounts.disconnect': define('accounts.connect', [handle]),
  'accounts.request': define('accounts.request', [object({route: boundName}, {connection: handle, params: record(json), query: record(json), body: json})]),
  'storage.get': owned([array(text(256), 200, 1)], [object({}, {partition})]),
  'storage.scan': owned([object({}, {prefix: text(256, 0), cursor: handle, partition})]),
  'storage.commit': owned([object({}, {partition, set: record(json, 200), delete: array(text(256), 200), expected: record(any(handle, one(null)), 200)})]),
  'blob.put': define('storage.blob', [object({key: blobKey, bytes}, {contentType: text(255), cache: bool, expected: any(handle, one(null))})]),
  'blob.createUpload': define('storage.blob', [object({key: blobKey}, {sizeHint: integer(0), contentType: text(255), cache: bool, expected: any(handle, one(null))})]),
  'blob.write': define('storage.blob', [object({uploadId: handle, offset: integer(), bytes})]),
  'blob.finish': define('storage.blob', [object({uploadId: handle})]),
  'blob.get': define('storage.blob', [object({key: blobKey}, {offset: integer(), length: integer(1)})]),
  'blob.openRead': define('storage.blob', [object({key: blobKey})]),
  'blob.read': define('storage.blob', [object({readId: handle, offset: integer(), length: integer(1, 1_048_576)})]),
  'blob.closeRead': define('storage.blob', [object({readId: handle})]),
  'blob.stat': define('storage.blob', [object({key: blobKey})]),
  'blob.list': define('storage.blob', [], [object({}, {prefix: blobPrefix, cursor: handle, limit: integer(1, 1_000)})]),
  'blob.delete': define('storage.blob', [object({key: blobKey}, {expected: any(handle, one(null))})]),
  'blob.usage': define('storage.blob'),
  'tasks.schedule': define('tasks.background', [object({id: localId, command: localId, atMs: timestamp}, {args: json, repeatMs: integer(1_000)})]),
  'tasks.list': define('tasks.background'),
  'tasks.cancel': define('tasks.background', [localId]),
  'extensions.provide': define('extensions.provide', [providerContract, value => typeof value === 'function'], [], true),
  'extensions.list': define('extensions.call', [boundName]),
  'extensions.call': define('extensions.call', [object({provider: pluginId, contract: boundName, version: integer(1, 65535), method: boundName, input: json}, {id: localId})])
}) as Readonly<Record<MethodName, Readonly<{permission?: PermissionName; local: boolean; required: readonly ((value: unknown) => boolean)[]; optional: readonly ((value: unknown) => boolean)[]}>>>

// Additional grants depend on the actual input. Paths start at args[0] and
// traverse arrays element by element. An omitted value matches presence.
type PermissionRule = Readonly<{permission: PermissionName; path?: string; values?: readonly string[]}>
const enrichmentGrants = (path: string): PermissionRule[] => [
  {permission: 'metadata.write', path, values: ['metadata']},
  {permission: 'lyrics.write', path, values: ['lyrics']}
]
const permissionRules: Partial<Record<MethodName, PermissionRule[]>> = {
  'views.referenceArtwork': [{permission: 'views.open'}],
  'workspace.open': [{permission: 'workspace.external', path: 'kind', values: ['external']}],
  'files.pick': [
    {permission: 'files.read', path: 'mode', values: ['open']},
    {permission: 'files.write', path: 'mode', values: ['save']}
  ],
  'audio.sample': [
    {permission: 'audio.capture', path: 'source', values: ['microphone']},
    {permission: 'audio.current', path: 'source', values: ['current']},
    {permission: 'audio.decode', path: 'source', values: ['file']}
  ],
  'downloads.request': [{permission: 'catalog.search', path: 'target.video'}],
  'player.run': enrichmentGrants('enrich.fields'),
  'player.editQueue': enrichmentGrants('edit.enrich.fields'),
  'library.commit': [
    {permission: 'library.write', path: 'actions.kind', values: ['playlist.create', 'playlist.rename', 'playlist.delete', 'playlist.add', 'playlist.remove', 'playlist.reorder', 'collection.bookmark', 'track.favorite', 'history.remove']},
    {permission: 'metadata.write', path: 'actions.kind', values: ['track.metadata']},
    {permission: 'lyrics.write', path: 'actions.kind', values: ['track.lyrics']},
    ...enrichmentGrants('actions.fields')
  ]
}

for (const rules of Object.values(permissionRules)) {
  for (const rule of rules) {
    if (rule.values) Object.freeze(rule.values)
    Object.freeze(rule)
  }
  Object.freeze(rules)
}
export const PARAMETER_LEVEL_PERMISSIONS: Readonly<Partial<Record<MethodName, readonly PermissionRule[]>>> = Object.freeze(permissionRules)

function matchesPermission(input: unknown, rule: PermissionRule) {
  let values: unknown[] = [input]
  for (const key of rule.path?.split('.') ?? []) {
    values = values.flatMap(value => {
      if (!plain(value) || !own(value, key)) return []
      const field = value[key]
      return Array.isArray(field) ? field : [field]
    })
  }
  return values.some(value => !rule.values || (typeof value === 'string' && rule.values.includes(value)))
}

// This is the grant set for validated input. Resource ownership, scopes,
// user gestures and choices made in a host dialog are checked at use time.
export function permissionsForCall(method: MethodName, args: readonly unknown[]): PermissionName[] {
  const required = new Set<PermissionName>()
  const base = METHODS[method]?.permission
  if (base) required.add(base)
  for (const rule of PARAMETER_LEVEL_PERMISSIONS[method] ?? []) {
    if (matchesPermission(args[0], rule)) required.add(rule.permission)
  }
  return [...required]
}

export const EVENTS: Readonly<Record<string, PermissionName | undefined>> = Object.freeze({
  'host.permissionChanged': undefined,
  'workspace.appearanceChanged': undefined,
  'workspace.visibilityChanged': undefined,
  'settings.changed': undefined,
  'storage.changed': 'storage.blob',
  'views.opened': 'views.open',
  'views.closed': 'views.open',
  'views.slotVisibilityChanged': 'views.contribute',
  'player.trackChanged': 'player.read',
  'player.stateChanged': 'player.read',
  'player.positionChanged': 'player.read',
  'player.queueChanged': 'player.read',
  'library.changed': 'library.read',
  'chapters.changed': 'chapters.read',
  'downloads.changed': 'downloads.read',
  'accounts.connectionChanged': 'accounts.connect',
  'accounts.sessionChanged': undefined,
  'tasks.changed': 'tasks.background',
  'extensions.providersChanged': 'extensions.call'
})

export const PERMISSIONS: readonly PermissionName[] = Object.freeze(
  [
    ...new Set([
      ...Object.values(METHODS)
        .map(method => method.permission)
        .filter(Boolean),
      ...Object.values(PARAMETER_LEVEL_PERMISSIONS).flatMap(rules => rules.map(rule => rule.permission))
    ])
  ].sort() as PermissionName[]
)

export function validateArgs(method: string, args: unknown): void {
  const definition = own(METHODS, method) ? METHODS[method as MethodName] : undefined
  if (!definition) throw new PluginError('unsupported', 'Unknown plugin SDK method')
  const count = definition.required.length
  if (!Array.isArray(args) || args.length < count || args.length > count + definition.optional.length) {
    throw new PluginError('invalid_argument', 'Invalid number of SDK arguments')
  }
  const invalidIndex = args.findIndex((arg, index) => (index < count ? !definition.required[index](arg) : arg !== null && arg !== undefined && !definition.optional[index - count](arg)))
  if (invalidIndex >= 0) throw new PluginError('invalid_argument', 'Invalid SDK argument', {field: String(invalidIndex)})
}

const windowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function isPackagePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240 || !/^[A-Za-z0-9._/-]+$/.test(value)) return false
  const parts = value.split('/')
  return parts.every(part => part.length > 0 && part.length <= 120 && !part.startsWith('.') && !part.endsWith('.') && !windowsDevice.test(part))
}

const resource = (value: unknown): value is string => isPackagePath(value) && /^(?:assets|views|themes)\//.test(value)
const code = uiPath
const unique = (values: readonly unknown[]): boolean => new Set(values).size === values.length
const platform = one(...PLUGIN_PLATFORMS)
const platformList: Check = value => array(platform, PLUGIN_PLATFORMS.length, 1)(value) && unique(value as unknown[])
const authorityHost = /^[A-Za-z0-9.-]+$/
const authorityPort = /^[1-9]\d{0,4}$/
const origin: Check = value => {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false
  const authority = value.slice('https://'.length)
  const separator = authority.indexOf(':')
  if (separator < 0) return authorityHost.test(authority)
  return authorityHost.test(authority.slice(0, separator)) && authorityPort.test(authority.slice(separator + 1))
}
const range = object({origin, pathPrefix: value => typeof value === 'string' && value.startsWith('/') && !/[?#\\]/.test(value) && value === value.trim(), methods: array(httpMethod, 7, 1)})
const permissionScopes: Record<string, Check> = {
  'views.open': object({}, {renderers: array(one('standard', 'webview'), 2, 1)}),
  'http.request': object({allow: array(range, 64, 1)}),
  'accounts.connect': object({providers: array(boundName, 64, 1)}),
  'accounts.request': object({routes: array(boundName, 64, 1)}),
  'workspace.external': object({origins: array(origin, 64, 1)}),
  'tasks.background': object({commands: array(localId, 64, 1)}),
  'extensions.provide': object({contracts: array(boundName, 64, 1)}),
  'extensions.call': object({contracts: array(boundName, 64, 1)}, {providers: array(pluginId, 64, 1)})
}
const scopeRequired = new Set(['http.request', 'accounts.connect', 'accounts.request', 'workspace.external', 'tasks.background', 'extensions.provide', 'extensions.call'])
const scopeKeys: Record<string, readonly string[]> = {
  'player.control': ['actions'],
  'player.queue.write': ['actions'],
  'catalog.search': ['providers', 'kinds'],
  'library.read': ['kinds'],
  'library.write': ['actions', 'targets'],
  'metadata.read': ['fields'],
  'metadata.write': ['fields'],
  'lyrics.read': ['fields'],
  'lyrics.write': ['actions'],
  'downloads.manage': ['actions'],
  'files.read': ['types'],
  'files.write': ['types'],
  'clipboard.read': ['types'],
  'clipboard.write': ['types'],
  'audio.capture': ['maxDurationMs'],
  'audio.current': ['maxDurationMs'],
  'audio.decode': ['types', 'maxDurationMs']
}
const permission: Check = value => {
  if (!object({name: one(...PERMISSIONS)}, {required: bool, platforms: platformList, scope: plain})(value)) return false
  const item = value as {name: PermissionName; scope?: Record<string, unknown>}
  if (!item.scope) return !scopeRequired.has(item.name)
  const checkScope = permissionScopes[item.name]
  if (checkScope) return checkScope(item.scope)
  const scope = item.scope
  return Object.keys(scope).every(key => (scopeKeys[item.name] || []).includes(key) && (key === 'maxDurationMs' ? integer(1, 60_000)(scope[key]) : array(text(128), 64, 1)(scope[key])))
}
const placement = one('commandPalette', 'player.toolbar', 'track.context', 'playlist.context', 'plugin.tools')
const titled = {id: localId, title: text(160)}
const activation = one('player.trackChanged', 'library.changed', 'accounts.connectionChanged', 'workspace.visibilityChanged')
const shortTabLabel: Check = value => text(80)(value) && /\P{White_Space}/u.test(value as string)
const settingIdentity = {key: (value: unknown) => localId(value) && !forbiddenKeys.has(value as string), label: text(160), scope: one('account', 'device')}
const settingField = alternatives('type', {
  boolean: object({...settingIdentity, type: one('boolean'), default: bool}),
  enum: object({...settingIdentity, type: one('enum'), values: array(text(256), 200, 1), default: text(256)}),
  integer: object({...settingIdentity, type: one('integer'), min: integer(-Number.MAX_SAFE_INTEGER), max: integer(-Number.MAX_SAFE_INTEGER), default: integer(-Number.MAX_SAFE_INTEGER)}),
  string: object({...settingIdentity, type: one('string'), maxLength: integer(1, 16_384), default: text(16_384, 0)})
})
const contributions = object(
  {},
  {
    commands: array(object(titled, {description: text(1_024), icon: any(resource, checkIconReference), shortcut: text(64), placements: array(placement, 5)}), 100),
    views: array(checkViewDeclaration, 50),
    icons: array(checkIconDeclaration, PROTOCOL_LIMITS.icons, 1),
    slots: array(object({...titled, placement: one('explore.cards', 'explore.rankings'), template: one('card', 'rankedList')}, {command: localId, tabLabel: shortTabLabel, icon: checkIconReference}), 50),
    settings: array(object({...titled, type: one('boolean', 'number', 'string', 'enum'), default: json}, {description: text(1_024), min: number(-1e12, 1e12), max: number(-1e12, 1e12), maxLength: integer(1, 16_384), options: array(text(256), 200, 1)}), 200),
    providers: array(object({...titled, title: value => text(160)(value) && /\P{White_Space}/u.test(value as string), contract: boundName, version: integer(1, 65535)}), 50, 1),
    configuration: object({settingsVersion: integer(1, 0xffff_ffff), fields: array(settingField, 200, 1)}),
    iconThemes: array(object({...titled, entry: value => isPackagePath(value) && /^(?:themes|icons)\//.test(value) && value.endsWith('.json')}), 25),
    themes: array(object({...titled, entry: value => resource(value) && value.endsWith('.json')}), 25),
    activationEvents: array(activation, 4),
    deviceLayout: object({safeArea: object({title: value => text(160)(value) && /\P{White_Space}/u.test(value as string)})})
  }
)
const dependencyComponent = /^(?:0|[1-9]\d{0,8}|[*xX])$/
function dependencyVersion(value: string): boolean {
  const parts = value
    .trim()
    .replace(/^(?:[<>]=?|[=~^])/, '')
    .trim()
    .split('.')
  return parts.length <= 3 && parts.every(part => part.trim() === part && dependencyComponent.test(part))
}
const dependencyRequirement: Check = value => typeof value === 'string' && value.length <= 160 && value.split(',').every(dependencyVersion)
const dependencies = array(object({id: pluginId, range: dependencyRequirement}, {optional: bool, platforms: platformList}), 24)

const manifestShape = object(
  {
    format: one(PACKAGE_FORMAT),
    id: pluginId,
    version,
    hostApiVersion: one(1, HOST_API_VERSION),
    minAppVersion: version,
    platforms: platformList,
    entry: any(one(null), code),
    permissions: array(permission, PERMISSIONS.length)
  },
  {contributes: contributions, dependencies, minWebView: plain}
)

type Contributes = NonNullable<PluginManifest['contributes']>
type PermissionRequest = PluginManifest['permissions'][number]

const contributionSections = (contributes: Contributes) => [contributes.commands, contributes.views, contributes.slots, contributes.settings, contributes.themes, contributes.providers, contributes.iconThemes, contributes.icons]

function assertWebViewRequirement(manifest: PluginManifest, platforms: Platform[], permissions: PermissionRequest[], contributes: Contributes): void {
  if (manifest.minWebView !== undefined && (!contributes.views?.some(view => view.renderer !== 'standard') || !validMinimumWebView(manifest.minWebView, platforms, permissions))) {
    throw new PluginError('invalid_argument', 'WebView requirements require a declared page and matching platforms', {field: 'minWebView'})
  }
}

function assertUniquePermissionNames(permissions: PermissionRequest[]): void {
  if (!unique(permissions.map(item => item.name))) throw new PluginError('invalid_argument', 'Duplicate manifest permission', {field: 'permissions'})
}

function assertPermissionPlatforms(permissions: PermissionRequest[], platforms: Platform[]): void {
  if (permissions.some(item => item.platforms?.some(platform => !platforms.includes(platform)))) {
    throw new PluginError('invalid_argument', 'Permission targets an undeclared platform', {field: 'permissions.platforms'})
  }
}

function assertDependencies(manifest: PluginManifest, platforms: Platform[]): void {
  if (manifest.dependencies && (manifest.hostApiVersion !== 2 || !unique(manifest.dependencies.map(item => item.id)) || manifest.dependencies.some(item => item.id === manifest.id || item.platforms?.some(platform => !platforms.includes(platform))))) {
    throw new PluginError('invalid_argument', 'Invalid plugin dependencies', {field: 'dependencies'})
  }
}

function assertDeviceLayout(manifest: PluginManifest, platforms: Platform[], contributes: Contributes): void {
  if (!contributes.deviceLayout) return
  const [major, minor, patch] = manifest.minAppVersion.split('.').map(Number)
  if (manifest.hostApiVersion !== 2 || (major === 0 && (minor < 5 || (minor === 5 && patch < 2))) || !platforms.some(platform => platform === 'android' || platform === 'harmony')) {
    throw new PluginError('invalid_argument', 'Device layout requires SDK v2, app 0.5.2 and a supported platform', {field: 'contributes.deviceLayout'})
  }
}

function assertUniqueContributionIds(contributes: Contributes): void {
  if (contributionSections(contributes).some(section => section && !unique(section.map(item => item.id)))) {
    throw new PluginError('invalid_argument', 'Duplicate contribution ID', {field: 'contributes'})
  }
}

function assertSlotContributions(contributes: Contributes): void {
  const commands = new Set(contributes.commands?.map(item => item.id))
  if (
    contributes.slots?.some(slot => {
      const entry = slot as {placement: string; template: string; command?: string; tabLabel?: string}
      return (entry.placement === 'explore.cards') !== (entry.template === 'card') || (entry.command && !commands.has(entry.command)) || (entry.tabLabel !== undefined && entry.template !== 'rankedList')
    })
  ) {
    throw new PluginError('invalid_argument', 'Invalid slot placement, command, or tab label', {field: 'contributes.slots'})
  }
}

function assertUniqueActivationEvents(contributes: Contributes): void {
  if (contributes.activationEvents && !unique(contributes.activationEvents)) {
    throw new PluginError('invalid_argument', 'Duplicate activation event', {field: 'contributes.activationEvents'})
  }
}

function assertEntryForExecutableContributions(entry: string | null, contributes: Contributes): void {
  if (
    entry === null &&
    (contributionSections(contributes)
      .slice(0, 3)
      .some(section => section?.length) ||
      contributes.activationEvents?.length)
  ) {
    throw new PluginError('invalid_argument', 'Executable contributions require a code entry', {field: 'entry'})
  }
}

function assertSettingDefaults(contributes: Contributes): void {
  if (contributes.settings?.some(setting => !validSettingDefault(setting))) {
    throw new PluginError('invalid_argument', 'Invalid setting default or constraint', {field: 'contributes.settings'})
  }
}

function assertProviders(manifest: PluginManifest, entry: string | null, contributes: Contributes): void {
  if (contributes.providers && (manifest.hostApiVersion !== 2 || entry === null || !unique(contributes.providers.map(provider => `${provider.contract}@${provider.version}`)))) {
    throw new PluginError('invalid_argument', 'Invalid provider declarations', {field: 'contributes.providers'})
  }
}

function assertViewRenderers(manifest: PluginManifest, views: NonNullable<Contributes['views']>) {
  const renderers = manifest.permissions.find(permission => permission.name === 'views.open')?.scope?.renderers
  const declared = new Set(views.map(view => view.renderer ?? 'webview'))
  const direct = manifest.contributes?.providers?.some(provider => provider.contract === 'bilimusic.content.browse')
  if (direct && Array.isArray(renderers) && renderers.includes('standard')) declared.add('standard')
  if (declared.has('standard') || renderers !== undefined) {
    if (!Array.isArray(renderers) || renderers.length !== declared.size || ![...declared].every(renderer => renderers.includes(renderer))) throw new PluginError('invalid_argument', 'View renderer scope must match the declared pages', {field: 'permissions'})
  }
  return renderers !== undefined
}

function assertProtocolDeclarations(manifest: PluginManifest, contributes: Contributes): void {
  const {views = [], icons = [], slots = [], providers = []} = contributes
  const iconRefs = [...views, ...slots, ...(contributes.commands ?? [])].map(item => item.icon).filter(icon => icon !== undefined && typeof icon !== 'string')
  const contracts = providers.filter(provider => provider.contract === 'bilimusic.content.browse' || provider.contract === 'bilimusic.content.resolve')
  const hasScope = assertViewRenderers(manifest, views)
  if (!hasScope && !icons.length && !iconRefs.length && !contracts.length && !views.some(view => view.renderer || view.skeleton)) return
  const [major, minor, patch] = manifest.minAppVersion.split('.').map(Number)
  const [a, b, c] = PROTOCOL_MIN_APP.split('.').map(Number)
  if (manifest.hostApiVersion !== 2 || major < a || (major === a && (minor < b || (minor === b && patch < c)))) {
    throw new PluginError('invalid_argument', 'Extended contributions require host API v2 and app ' + PROTOCOL_MIN_APP, {field: 'minAppVersion'})
  }
  if (iconRefs.some(ref => ref.kind === 'plugin' && !icons.some(icon => icon.id === ref.id))) throw new PluginError('invalid_argument', 'Undeclared plugin icon', {field: 'contributes.icons'})
  const provided = manifest.permissions.find(permission => permission.name === 'extensions.provide')?.scope as {contracts?: string[]} | undefined
  if (contracts.some(provider => !provided?.contracts?.includes(provider.contract))) throw new PluginError('invalid_argument', 'Content contract requires extensions.provide', {field: 'permissions'})
  if (contracts.some(provider => provider.version !== PROTOCOL_VERSIONS[provider.contract as keyof typeof PROTOCOL_VERSIONS])) throw new PluginError('invalid_argument', 'Unsupported content contract version', {field: 'contributes.providers'})
  const registrations = new Set<string>()
  for (const view of views) {
    if (view.renderer !== 'standard') continue
    if (registrations.has(view.registration) || view.uiEntry === manifest.entry || !unique(view.components ?? []) || (view.fallback && !views.some(other => other.id === view.fallback && other.renderer !== 'standard'))) {
      throw new PluginError('invalid_argument', 'Invalid standard view registration, components or fallback', {field: 'contributes.views'})
    }
    registrations.add(view.registration)
  }
}

function assertConfiguration(manifest: PluginManifest, contributes: Contributes): void {
  const fields = contributes.configuration?.fields
  if (
    fields &&
    (manifest.hostApiVersion !== 2 ||
      !unique(fields.map(field => field.key)) ||
      fields.some(field => {
        const entry = field as {type: string; default: Json; values?: string[]; min?: number; max?: number; maxLength?: number}
        if (entry.type === 'enum') return !unique(entry.values ?? []) || !(entry.values ?? []).includes(entry.default as string)
        if (entry.type === 'integer') return (entry.default as number) < (entry.min as number) || (entry.default as number) > (entry.max as number)
        return entry.type === 'string' && (entry.default as string).length > (entry.maxLength as number)
      }))
  )
    throw new PluginError('invalid_argument', 'Invalid plugin configuration', {field: 'contributes.configuration'})
}

export function validateManifest(manifest: unknown): PluginManifest {
  if (!manifestShape(manifest)) throw new PluginError('invalid_argument', 'Invalid plugin manifest')
  const typed = manifest as PluginManifest
  const {entry, platforms, permissions, contributes = {}} = typed
  assertWebViewRequirement(typed, platforms, permissions, contributes)
  assertUniquePermissionNames(permissions)
  assertPermissionPlatforms(permissions, platforms)
  assertDependencies(typed, platforms)
  assertDeviceLayout(typed, platforms, contributes)
  assertUniqueContributionIds(contributes)
  assertSlotContributions(contributes)
  assertUniqueActivationEvents(contributes)
  assertEntryForExecutableContributions(entry, contributes)
  assertSettingDefaults(contributes)
  assertProviders(typed, entry, contributes)
  assertConfiguration(typed, contributes)
  assertProtocolDeclarations(typed, contributes)
  if (contributes.settings && typed.hostApiVersion === 2) throw new PluginError('invalid_argument', 'Use contributes.configuration for SDK v2', {field: 'contributes.settings'})
  return typed
}

type Setting = NonNullable<Contributes['settings']>[number]

function validSettingDefault(setting: Setting): boolean {
  if (setting.type === 'enum') return Boolean(setting.options && unique(setting.options) && setting.options.includes(setting.default as string))
  if (typeof setting.default !== setting.type || setting.options) return false
  if (setting.type === 'number') return number(setting.min ?? -1e12, setting.max ?? 1e12)(setting.default) && setting.maxLength === undefined
  if (setting.min !== undefined || setting.max !== undefined) return false
  return setting.type === 'string' ? text(setting.maxLength ?? 16_384, 0)(setting.default) : setting.maxLength === undefined
}

export function manifestResources(manifest: PluginManifest): string[] {
  const {entry, contributes = {}} = manifest
  return [
    ...new Set(
      [
        entry,
        ...(contributes.commands || []).map(item => item.icon).filter(icon => typeof icon === 'string'),
        ...(contributes.views || []).map(item => (item.renderer === 'standard' ? item.uiEntry : item.entry)),
        ...(contributes.icons || []).map(item => item.entry),
        ...(contributes.themes || []).map(item => item.entry),
        ...(contributes.iconThemes || []).map(item => item.entry)
      ].filter(Boolean)
    )
  ] as string[]
}
