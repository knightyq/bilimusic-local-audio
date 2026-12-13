// Declarative wire shapes shared by the SDK, host and testkit. References
// must point backwards so construction is bounded even for malformed input.
export const minimumApp = '0.6.0'
export const protocols = {'bilimusic.content.browse': 1, 'bilimusic.content.resolve': 1, 'standard-ui': 1, 'standard-navigation': 1, 'player.queue-entries': 1}
export const limits = {pageEntries: 200, batchBytes: 65536, unacknowledged: 4, nodes: 4096, depth: 32, icons: 64, navigationDepth: 8, navigationBytes: 131072}
const choice = (...values) => ({values})
const list = (items, max, min = 0) => ({items, min, max})
const object = (required, optional = {}) => ({required, optional})
const union = (...variants) => ({variants})
const text = (max = 512, min = 1) => ({text: max, min})
const count = (max = Number.MAX_SAFE_INTEGER, min = 0) => ({integer: max, min})
const id = 'localId'
const ref = 'handle'
const flag = 'bool'
const revision = ref
const name = text(160)
const skeleton = choice('list', 'detail', 'grid')
const presentation = choice('page', 'panel', 'dialog')
const position = union(choice('next', 'last'), count())
const icon = 'IconReference'
const space = choice('none', 'small', 'medium', 'large')
const tone = choice('primary', 'secondary', 'accent', 'danger')
const label = text(512)
const common = {id, title: name, presentation}
const video = object({provider: choice('bilibili'), videoId: 'videoId'}, {partId: 'partId', part: count(1_000_000, 1)})
const entry = {sourceEntryId: ref, title: label}
const display = {artists: list(text(200), 48), album: label, artwork: ref, durationMs: count(), subtitle: label}
const scope = {directory: ref, listRevision: revision}
const candidate = union(object({kind: choice('source'), source: video}), object({kind: choice('track'), track: ref}))
const queue = {queueId: ref, revision}
const pending = choice('pending', 'resolving', 'unavailable')
const queueRow = {queueEntryId: ref, sourceEntryId: ref, title: label, bindingVersion: count()}
const identity = {page: ref, sequence: count(), revision}
const node = count(2147483647, 1)
const parent = count(2147483647)
const op = (kind, fields) => object({kind: choice(kind), ...fields})
const component = (props, events = [], children = false, capability) => ({props, events, children, capability})
export const components = {
  Stack: component(object({}, {direction: choice('row', 'column'), gap: space, padding: space}), [], true),
  Grid: component(union(object({columns: count(12, 1)}, {gap: space}), object({minColumnWidth: count(600, 80)}, {gap: space})), [], true),
  Text: component(object({value: text(4096, 0)}, {tone, lines: count(8, 1)})),
  Button: component(object({label}, {icon, disabled: flag, tone}), ['press']),
  Input: component(object({label, value: text(4096, 0)}, {placeholder: label, disabled: flag, labelPosition: choice('hidden', 'above')}), ['input', 'submit']),
  Tabs: component(object({items: list(object({id, label}), 32, 1), selected: id}), ['change']),
  Skeleton: component(object({variant: skeleton}, {rows: count(20, 1)})),
  Artwork: component(object({artwork: ref, label}, {shape: choice('cover', 'avatar')})),
  TrackRow: component(object({snapshot: ref, sourceEntryId: ref}, {rank: count()}), ['press', 'menu', 'selectVideo'], false, 'bilimusic.content.browse'),
  TrackList: component(object({snapshot: ref}, {ranked: flag}), ['range', 'press', 'menu', 'selectVideo'], false, 'bilimusic.content.browse'),
  VideoPicker: component(object({snapshot: ref, sourceEntryId: ref}), ['select', 'cancel'], false, 'catalog.search'),
  Menu: component(object({label, items: list(object({id, label}, {icon, disabled: flag}), 32, 1)}), ['select']),
  Status: component(object({state: choice('loading', 'empty', 'error', 'stale', 'ready')}, {message: label}), ['retry', 'refresh'])
}
export const shapes = {
  IconReference: object({kind: choice('host', 'plugin'), id}),
  IconDeclaration: object({id, entry: 'vectorPath', name: id}),
  ViewDeclaration: union(
    object({...common, entry: 'htmlPath'}, {renderer: choice('webview'), skeleton, icon}),
    object({...common, renderer: choice('standard'), registration: id, uiEntry: 'uiPath'}, {skeleton, icon, fallback: id, components: list(choice(...Object.keys(components)), Object.keys(components).length, 1)})
  ),
  BrowseRequest: object({directory: ref}, {sort: id, filters: list(object({key: id, value: label}), 32), listRevision: revision, cursor: ref, limit: count(limits.pageEntries, 1), orderOffset: count(), entries: list(ref, 32, 1)}),
  ContentPlayback: union(candidate, object({kind: choice('resolve'), resolver: id}), object({kind: choice('match'), title: label, artists: list(text(200), 48)}, {durationMs: count(), album: label})),
  ContentEntry: object(entry, {...display, rank: count(999999, 1), artistCredit: text(8192), artworkUrls: list(text(2048), 3, 1), playback: 'ContentPlayback', directory: ref}),
  BrowseResult: object({...scope, items: list('ContentEntry', limits.pageEntries), reread: flag}, {next: ref, total: count(), continuous: flag, order: object({offset: count(), ids: list(ref, limits.pageEntries), digest: text(64, 64)})}),
  ResolveRequest: object({...scope, sourceEntryId: ref, purpose: choice('play', 'prefetch', 'manual')}),
  ResolveCandidate: candidate,
  ResolveResult: union(op('candidates', {items: list('ResolveCandidate', 50, 1)}), op('unavailable', {}), candidate),
  PlayListRequest: object({snapshot: ref, sourceEntryId: ref}),
  QueuePosition: object(queue, {current: ref}),
  QueueEntry: union(object({...queueRow, status: pending}, display), object({...queueRow, status: choice('ready'), track: ref}, display)),
  QueueEntries: object({...queue, items: list('QueueEntry', limits.pageEntries)}, {current: ref, next: ref}),
  QueueEntryEdit: union(op('addList', {snapshot: ref, where: position}), op('moveEntry', {queueEntryId: ref, where: position}), op('removeEntries', {entryIds: list(ref, 2000, 1)})),
  ...Object.fromEntries(Object.entries(components).map(([key, value]) => [key + 'Props', value.props])),
  StandardNode: union(...Object.keys(components).map(key => object({component: choice(key), props: key + 'Props'}))),
  StandardChange: union(
    op('create', {node, value: 'StandardNode'}),
    op('insert', {parent, node, index: count(limits.nodes)}),
    op('move', {parent, node, index: count(limits.nodes)}),
    op('remove', {node}),
    op('text', {node, value: text(4096, 0)}),
    op('update', {node, value: 'StandardNode'}),
    op('listen', {node, event: id, action: ref}),
    op('unlisten', {node, event: id})
  ),
  StandardBatch: object({...identity, baseRevision: revision, changes: list('StandardChange', limits.nodes, 1)}),
  StandardReply: union(op('ack', identity), op('resync', identity))
}

export const examples = {
  BrowseRequest: {directory: 'songs', sort: 'rank', limit: 50},
  BrowseResult: {directory: 'songs', listRevision: 'v1', items: [{sourceEntryId: 'row-7', title: 'Song', rank: 7, artistCredit: 'A / B', artworkUrls: ['https://images.example.com/7.jpg'], playback: {kind: 'resolve', resolver: 'music'}}], reread: true, total: 1},
  ResolveRequest: {directory: 'songs', listRevision: 'v1', sourceEntryId: 'row-7', purpose: 'play'},
  ResolveResult: {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890', part: 1}},
  PlayListRequest: {snapshot: 'snapshot-1', sourceEntryId: 'row-7'},
  QueuePosition: {queueId: 'q', revision: 'r1', current: 'item-1'},
  QueueEntries: {queueId: 'q', revision: 'r1', items: [{queueEntryId: 'item-1', sourceEntryId: 'row-7', title: 'Song', bindingVersion: 0, status: 'pending'}]},
  QueueEntryEdit: {kind: 'addList', snapshot: 'snapshot-1', where: 'next'},
  StandardBatch: {
    page: 'page-1',
    sequence: 1,
    baseRevision: 'v0',
    revision: 'v1',
    changes: [
      {kind: 'create', node: 1, value: {component: 'Button', props: {label: 'Play'}}},
      {kind: 'insert', parent: 0, node: 1, index: 0}
    ]
  },
  StandardReply: {kind: 'ack', page: 'page-1', sequence: 1, revision: 'v1'}
}

// Portable cases consumed by the host, CLI, native installer and external testkit.
const classic = {id: 'classic', title: 'Simple', presentation: 'page', entry: 'views/home.html'}
const standard = {id: 'songs', title: 'Songs', presentation: 'page', renderer: 'standard', registration: 'home', uiEntry: 'code/ui.js', components: ['TrackList', 'Button'], skeleton: 'list'}
const icons = [{id: 'chart', entry: 'icons/list.json', name: 'bars'}]
const slot = {id: 'chart', title: 'Charts', placement: 'explore.cards', template: 'card', icon: {kind: 'plugin', id: 'chart'}}
const permissions = [{name: 'views.open', scope: {renderers: ['standard']}}, {name: 'views.contribute'}]
const manifest = {format: 'bmplugin/1', id: 'fixture.music', version: '1.0.0', hostApiVersion: 2, minAppVersion: minimumApp, entry: 'code/main.js', platforms: ['ios'], permissions}
const invalid = 'invalid_argument'
const mixed = [{...standard, fallback: classic.id}, classic]
const cases = [
  ['legacy', [classic], {minAppVersion: '0.5.2', permissions: [{name: 'views.open'}]}],
  ['standard', [standard]],
  ['mixed', mixed, {permissions: [{name: 'views.open', scope: {renderers: ['standard', 'webview']}}], minWebView: {ios: '616.1'}}],
  ['content', [standard], {permissions: [...permissions, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}]}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}],
  ['direct-content', [], {permissions: [...permissions, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}]}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}],
  ['direct-missing-provider', [], {}, {}, invalid],
  ['content-no-grant', [standard], {}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}, invalid],
  ['icon-and-slot', [{...standard, icon: {kind: 'host', id: 'play'}}], {}, {icons, slots: [slot]}],
  ['unknown-field', [{...standard, style: 'position:fixed'}], {}, {}, invalid],
  ['duplicate-id', [standard, {...classic, id: standard.id}], {}, {}, invalid],
  ['duplicate-registration', [standard, {...standard, id: 'second'}], {}, {}, invalid],
  ['incompatible-app', [standard], {minAppVersion: '0.5.4'}, {}, invalid],
  ['incompatible-host', [standard], {hostApiVersion: 1}, {}, invalid],
  ['bad-path', [{...standard, uiEntry: 'code/../ui.js'}], {}, {}, invalid],
  ['missing-renderers', [standard], {permissions: [{name: 'views.open'}]}, {}, invalid],
  ['inconsistent-renderers', mixed, {}, {}, invalid],
  ['missing-permission', [standard], {permissions: []}, {}, invalid],
  ['missing-fallback', [mixed[0]], {}, {}, invalid],
  ['duplicate-component', [{...standard, components: ['Text', 'Text']}], {}, {}, invalid],
  ['unknown-component', [{...standard, components: ['Script']}], {}, {}, invalid],
  ['wrong-renderer', [{...classic, renderer: 'standard'}], {}, {}, invalid],
  ['no-webview', [standard], {minWebView: {ios: '616'}}, {}, invalid],
  ['command-icon', [standard], {}, {icons, commands: [{id: 'open', title: 'Open', icon: slot.icon}]}],
  ['missing-command-icon', [standard], {}, {commands: [{id: 'open', title: 'Open', icon: slot.icon}]}, invalid],
  ['missing-icon', [standard], {}, {slots: [slot]}, invalid],
  ['foreign-icon', [standard], {}, {icons, slots: [{...slot, icon: {...slot.icon, plugin: 'other.plugin'}}]}, invalid],
  ['duplicate-icon', [standard], {}, {icons: [...icons, ...icons]}, invalid],
  ['oversized-components', [{...standard, components: Array(14).fill('Grid')}], {}, {}, invalid],
  ['missing-ui-entry', [{...standard, uiEntry: 'code/missing.js'}], {}, {}, 'missing_resource'],
  ['missing-vector', [standard], {}, {icons: [{...icons[0], name: 'absent'}]}, 'missing_resource']
]
export const manifestCases = cases.map(([id, views, base = {}, rest = {}, error = null]) => ({id, manifest: {...manifest, ...base, contributes: {views, ...rest}}, error}))
export const resources = {'code/main.js': 'export function activate() {}', 'code/ui.js': 'export function render() {}', 'views/home.html': '<main></main>', 'icons/list.json': JSON.stringify({format: 'vector-v1', icons: {bars: ['M0 0L5 5']}})}
