import {build} from 'esbuild'
import {resolve} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {buildPlayerFixture} from '../../tests/fixtures/extension-player.mjs'
import {dailyDirectory} from '../../plugins/desktop/bilimusic.daily/code/directory.mjs'
const {entryHandlers, EntryPlayer, PluginSession, createContentRegistry, orderDigest} = await buildPlayerFixture()
async function charts(path) {
  const {outputFiles} = await build({entryPoints: [resolve(path, 'src/content.ts')], write: false, platform: 'node', bundle: true, format: 'esm'})
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}
function rows(n) {
  return Array.from({length: n}, (_, i) => ({id: 'r' + i, title: 'Song ' + i, artists: ['A'], rank: i + 1}))
}
async function sample(chart, n) {
  const items = rows(n)
  let directory, provide
  if (chart) {
    const index = {week: '2026-12-12', version: 3, charts: {mandarin: {count: n, rows: []}}}
    const source = chart.chartSource({issue: async () => index, page: async (_, key, i) => items.slice(i, i + 40).map(item => ({...item, artists: [{id: 'a', name: 'A'}]}))})
    directory = source.remember(index) + ':chart:mandarin'
    provide = ({input}) => source.browse(input)
  } else {
    const sdk = {
      views: {
        handle() {},
        open: (_, data) => {
          directory = data.directory
        }
      },
      host: {getInfo: async () => ({protocols: {'standard-ui': 1, 'player.queue-entries': 1}})},
      extensions: {
        provide: (_, fn) => {
          provide = fn
        }
      }
    }
    const daily = dailyDirectory(sdk, {sources: async () => [{state: 'connected'}], load: async () => ({items}), release() {}})
    await daily.open()
  }
  const id = chart ? 'licpp.music-charts' : 'bilimusic.daily'
  const contract = 'bilimusic.content.browse'
  const providers = [{id: 'songs', version: 1, contract, title: 'songs'}]
  const manifest = {id, hostApiVersion: 2, contributes: {providers}}
  const grants = [{name: 'extensions.provide', scope: {contracts: [contract]}}, {name: 'catalog.search'}, {name: 'player.control'}]
  const session = new PluginSession('instance', manifest, grants)
  let epoch = 0
  const registry = createContentRegistry(
    async (_, kind, payload) => provide(payload),
    () => epoch
  )
  const installed = [{manifest, grants, digest: 'a'.repeat(64)}]
  registry.reconcile(installed)
  const owner = registry.forPlugin(id)
  const current = owner.open({directory})
  const player = {current: null, queue: [], shuffled: false, repeatMode: 'off'}
  let max = 0,
    inflight = 0
  const started = [],
    lookups = [],
    errors = []
  const engine = new EntryPlayer({
    read: () => player,
    offline: () => false,
    waiting() {},
    stopped: e => {
      if (e) errors.push(String(e))
    },
    commit(q) {
      player.occurrences = q
    },
    async play(t) {
      started.push(t.title)
      player.current = t
    },
    ahead: () => !!player.current,
    async resolve(q, row) {
      max = Math.max(max, ++inflight)
      const origin = q.sources[row.sourceId]
      const content = row.content ?? (await provide({input: {...origin.query, listRevision: origin.listRevision, entries: [row.sourceEntryId], limit: 1}})).items[0]
      assert.equal(content.sourceEntryId, row.sourceEntryId)
      lookups.push(content.sourceEntryId)
      await setImmediate()
      inflight--
      return {track: {id: content.sourceEntryId, title: content.title, artist: 'A', durationSeconds: 120, source: {bvid: 'BV1234567890', cid: 12, page: 1}}, content}
    }
  })
  globalThis.extensionPlayerFixture = {engine, player}
  entryHandlers(registry)
  const snapshot = await current.ensure()
  assert.equal(lookups.length, 0)
  await registry.actions.play(session, snapshot, 'r36', 'Album')
  const q = engine.queue
  assert.deepEqual(
    q.entries.map(row => row.sourceEntryId),
    items.map(row => row.id)
  )
  assert.equal(q.entries[36].queueEntryId, q.current)
  assert.equal(new Set(q.entries.map(row => row.queueEntryId)).size, n)
  current.close()
  for (let i = 0; i <= 10; i++) {
    if (i) await engine.advance(1, true)
    for (let turn = 0; turn < 5; turn++) await setImmediate()
    assert.deepEqual(errors, [])
    assert.equal(started[i], 'Song ' + (36 + i))
  }
  assert.ok(max <= 2)
  const requests = lookups.length
  await engine.select(q.entries[36].queueEntryId)
  await setImmediate()
  assert.equal(lookups.length, requests)
  epoch++
  registry.reconcile(installed)
  assert.ok(owner.signal.aborted)
  assert.equal(registry.forPlugin(id).directories.size, 0)
  engine.reset()
  registry.clear()
  session.stop()
  return {id, n, first: started[0], afterTen: started[10], digest: await orderDigest(q.entries.map(row => row.sourceEntryId)), max, lookups: requests}
}
const chart = process.argv[2] && (await charts(process.argv[2]))
const results = []
for (const plugin of chart ? [null, chart] : [null]) for (const n of [100, 2001, 3000]) results.push(await sample(plugin, n))
console.log(JSON.stringify(results, null, 2))
