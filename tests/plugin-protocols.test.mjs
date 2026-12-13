import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {manifestResources, validateManifest, validateArgs, validateProtocolPayload, permissionsForCall, PROTOCOL_LIMITS, PROTOCOL_VERSIONS} from '../packages/plugin-sdk/contract.mjs'
import {buildPluginArchive, readPluginArchive} from '../packages/plugin-tools/dist/archive.js'

const {protocols, limits, examples, manifestCases, resources} = JSON.parse(await readFile(new URL('./fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
const invalid = {code: 'invalid_argument'}
test('generated request, result and UI fixtures reject undeclared fields', () => {
  assert.deepEqual(PROTOCOL_VERSIONS, protocols)
  assert.deepEqual(PROTOCOL_LIMITS, limits)
  for (const [kind, value] of Object.entries(examples)) {
    assert.equal(validateProtocolPayload(kind, value), value)
    assert.throws(() => validateProtocolPayload(kind, {...value, unknown: true}), invalid)
  }
})
test('only host controlled sources, component properties and events cross the bridge', () => {
  const reject = (type, value) => assert.throws(() => validateProtocolPayload(type, value), invalid)
  reject('ResolveResult', {kind: 'source', source: {provider: 'bilibili', url: 'https://example.test/track'}})
  reject('ResolveResult', {kind: 'candidates', items: [{kind: 'track', track: 'ref', url: 'https://example.test/track'}]})
  reject('BrowseResult', {...examples.BrowseResult, items: Array(limits.pageEntries + 1).fill(examples.BrowseResult.items[0])})
  reject('StandardNode', {component: 'Text', props: {value: 'abc', style: 'color:red'}})
  reject('StandardNode', {component: 'Button', props: {label: 'abc', onClick: 'run()'}})
  validateProtocolPayload('StandardNode', {component: 'Input', props: {label: '搜索', value: '', labelPosition: 'above'}})
  reject('StandardNode', {component: 'Input', props: {label: '搜索', value: '', labelPosition: 'inline'}})
  validateProtocolPayload('StandardNode', {component: 'Grid', props: {columns: 3}})
  validateProtocolPayload('StandardNode', {component: 'Grid', props: {minColumnWidth: 180}})
  reject('StandardNode', {component: 'Grid', props: {columns: 3, minColumnWidth: 180}})
  reject('StandardNode', {component: 'Grid', props: {}})
  reject('StandardNode', {component: 'Grid', props: {minColumnWidth: 79}})
  reject('StandardNode', {component: 'Grid', props: {minColumnWidth: 601}})
  reject('StandardNode', {component: 'iframe', props: {}})
  reject('StandardBatch', {...examples.StandardBatch, changes: [{kind: 'remove', node: 0}]})
  reject('QueueEntry', {...examples.QueueEntries.items[0], status: 'ready'})
  reject('QueueEntry', {...examples.QueueEntries.items[0], track: 'ref'})
  reject('constructor', {})
})
test('list playback, read and queue editing use independent permissions and revisions', () => {
  const play = examples.PlayListRequest
  const edit = {revision: 'r1', edit: examples.QueueEntryEdit}
  for (const [method, args, name] of [
    ['player.playList', [play], 'player.control'],
    ['player.getQueueEntries', [], 'player.read'],
    ['player.editQueue', [edit], 'player.queue.write']
  ]) {
    validateArgs(method, args)
    assert.deepEqual(permissionsForCall(method, args), [name])
  }
  assert.throws(() => validateArgs('player.playList', [{snapshot: 's'}]), invalid)
  assert.throws(() => validateArgs('player.editQueue', [{edit: edit.edit}]), invalid)
  assert.throws(() => validateArgs('player.editQueue', [{...edit, edit: {kind: 'addList', snapshot: 's'}}]), invalid)
})
for (const {id, manifest, error} of manifestCases) {
  test('shared manifest and archive case ' + id, () => {
    if (error === 'invalid_argument') assert.throws(() => validateManifest(manifest), invalid)
    else assert.equal(validateManifest(manifest), manifest)
    const files = Object.entries({'manifest.json': JSON.stringify(manifest), ...resources}).map(([key, content]) => [key, Buffer.from(content)])
    if (error) {
      assert.throws(() => buildPluginArchive(files), error === 'invalid_argument' ? invalid : /Missing plugin package resource|Unknown vector icon/)
      return
    }
    assert.deepEqual(readPluginArchive(buildPluginArchive(files)).manifest, manifest)
    if (id === 'standard') assert.deepEqual(manifestResources(manifest), ['code/main.js', 'code/ui.js'])
    if (id === 'mixed') assert.deepEqual(manifestResources(manifest), ['code/main.js', 'code/ui.js', 'views/home.html'])
  })
}

test('batch bytes include UTF-8 expansion, and list identity follows occurrences', () => {
  const change = {kind: 'text', node: 1, value: '歌'.repeat(4000)}
  assert.throws(() => validateProtocolPayload('StandardBatch', {...examples.StandardBatch, changes: Array(6).fill(change)}), {code: 'limit_exceeded'})
  validateProtocolPayload('StandardBatch', {...examples.StandardBatch, changes: Array(5).fill(change)})
  const item = examples.BrowseResult.items[0]
  const page = {...examples.BrowseResult, items: [item, {...item, sourceEntryId: 'row-8'}]}
  assert.throws(() => validateProtocolPayload('BrowseResult', page), invalid)
  validateProtocolPayload('BrowseResult', {...page, total: 2})
  assert.throws(() => validateProtocolPayload('BrowseResult', {...page, total: 2, items: [item, item]}), invalid)
})
