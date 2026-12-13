import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {build} from 'esbuild'
import {entries} from './fixtures/ui-plugin/content.mjs'
const {outputFiles} = await build({stdin: {contents: "export * from './content'; export * from './contentProviders'", resolveDir: 'src/features/plugins'}, bundle: true, platform: 'node', format: 'esm', write: false})
const {createContentRegistry, ContentDirectory, ContentBindings} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const rows = entries(3000).map(({sourceEntryId, title, artist}) => ({sourceEntryId, title, artists: [artist], playback: {kind: 'resolve', resolver: 'find'}}))
const ids = rows.map(item => item.sourceEntryId)
const digest = createHash('sha256').update(JSON.stringify(ids)).digest('hex')
const signal = new AbortController().signal
const base = {directory: 'music', listRevision: 'v1', total: ids.length}
function make(source) {
  let active = true
  const requests = []
  const provider = {
    key: 'fixture',
    check() {
      if (!active) throw Object.assign(new Error('revoked'), {code: 'permission_denied'})
    },
    async browse(request) {
      requests.push(request)
      return source(request)
    },
    async resolve(id, request) {
      requests.push({id, request})
      return {kind: 'unavailable'}
    }
  }
  const directory = new ContentDirectory(provider, {directory: 'music', sort: 'rank', filters: [{key: 'genre', value: 'pop'}], limit: 100})
  return {
    directory,
    requests,
    revoke: () => {
      active = false
    }
  }
}
function indexed({entries, orderOffset = 0, limit}) {
  if (entries) return {...base, reread: true, items: entries.map(id => rows[ids.indexOf(id)]).reverse()}
  return {...base, reread: true, items: orderOffset ? [] : rows.slice(0, limit), order: {offset: orderOffset, ids: ids.slice(orderOffset, orderOffset + 200), digest}}
}
function cursor({cursor, limit}) {
  const at = Number(cursor ?? 0)
  const items = rows.slice(at, at + limit)
  const next = at + items.length
  return {...base, reread: false, items, ...(next < rows.length && {next: String(next - 1)})}
}
for (const read of [indexed, cursor])
  test(read.name + ' keeps 3000 distinct source positions and never resolves while browsing', async () => {
    const {directory, requests} = make(read)
    const first = await directory.refresh()
    const order = await directory.freeze(first, ids[3], signal)
    assert.deepEqual(order.ids, ids)
    assert.equal(order.digest, digest)
    assert.equal(order.index, 3)
    assert.equal(order.snapshot.items.size, read === indexed ? 100 : 3000)
    assert.deepEqual(await directory.range(order, 98, 60, signal), rows.slice(98, 158))
    assert.equal(requests.filter(r => r.request).length, 0)
    assert.ok(requests.every(r => r.sort === 'rank' && r.filters[0].value === 'pop'))
    const choices = new ContentBindings()
    choices.set(order.snapshot, ids[3], {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890'}})
    assert.equal(choices.get(order.snapshot, ids[4]), undefined)
    assert.equal((await directory.resolve(order.snapshot, 'find', rows[3], 'play', signal)).kind, 'unavailable')
    assert.equal(requests.filter(r => r.request).length, 1)
  })
test('failure and cancelled refresh leave the last readable snapshot intact', async () => {
  let release
  const {directory, revoke} = make(
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  const slow = directory.refresh()
  const old = release
  const current = directory.refresh()
  release(cursor({limit: 5}))
  const first = await current
  old(cursor({limit: 8}))
  await assert.rejects(slow, {code: 'cancelled'})
  assert.equal(directory.current, first)
  const controller = new AbortController()
  const late = directory.refresh({signal: controller.signal})
  controller.abort()
  release(cursor({limit: 12}))
  await assert.rejects(late, {code: 'cancelled'})
  assert.equal(directory.current, first)
  const bad = directory.refresh()
  release({...base, reread: true, items: [rows[0], rows[0]]})
  await assert.rejects(bad, {code: 'invalid_argument'})
  assert.equal(directory.current, first)
  const pending = directory.refresh()
  revoke()
  release(cursor({limit: 5}))
  await assert.rejects(pending, {code: 'permission_denied'})
  assert.throws(() => directory.current, {code: 'permission_denied'})
})
test('revision change refreshes the same query atomically, rejects old cursor and isolates choices', async () => {
  let version = 'v1'
  const {directory, requests} = make(input => ({...cursor(input), listRevision: version}))
  const first = await directory.refresh()
  const choices = new ContentBindings()
  choices.set(first, ids[0], {kind: 'track', track: 'foo'})
  version = 'v2'
  await assert.rejects(directory.more(first), {code: 'stale_context'})
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[0], requests[2])
  assert.equal(first.revision, 'v1')
  assert.equal(directory.current.revision, 'v2')
  assert.equal(choices.get(directory.current, ids[0]), undefined)
  await assert.rejects(directory.more(first), {code: 'stale_context'})
})
test('a forged order or wrong directory cannot reach playback', async () => {
  for (const mutate of [p => ({...p, order: {...p.order, digest: 'a'.repeat(64)}}), p => ({...p, total: 2800})]) {
    const {directory} = make(x => mutate(indexed(x)))
    const page = await directory.refresh()
    await assert.rejects(directory.freeze(page, ids[1], signal), {code: 'stale_context'})
  }
  const {directory} = make(x => ({...indexed(x), directory: 'different'}))
  await assert.rejects(directory.refresh(), {code: 'stale_context'})
})
test('continuous content appends and never claims a fixed end', async () => {
  const {directory} = make(input => {
    const {total, ...page} = cursor(input)
    return {...page, continuous: true}
  })
  const page = await directory.refresh()
  assert.equal((await directory.more(page)).ids.length, 199)
  await assert.rejects(directory.freeze(page, ids[0], signal), {code: 'invalid_argument'})
})
test('host dispatch requires a current package, a contract grant and the declared resolver', async () => {
  const calls = []
  let account = 1
  const registry = createContentRegistry(
    async (plugin, kind, payload) => {
      calls.push({plugin, kind, payload})
      if (payload.method === 'artwork') return 'ref1'
      if (payload.method === 'resolve') return {kind: 'unavailable'}
      return indexed(payload.input)
    },
    () => account
  )
  const contracts = ['bilimusic.content.browse', 'bilimusic.content.resolve']
  const providers = contracts.map((contract, index) => ({id: ['songs', 'find'][index], contract, title: 'Music', version: 1}))
  const plugin = {manifest: {id: 'demo.music', hostApiVersion: 2, contributes: {providers}}, digest: 'abc', grants: [{name: 'extensions.provide', scope: {contracts}}]}
  registry.reconcile([{...plugin, grants: []}])
  assert.throws(() => registry.forPlugin('demo.music'), {code: 'permission_denied'})
  registry.reconcile([plugin])
  assert.throws(() => registry.forPlugin('other.music'), {code: 'permission_denied'})
  const host = registry.forPlugin('demo.music')
  const list = host.open({directory: 'music'})
  const page = await list.refresh()
  assert.equal(host.open({directory: 'music'}).current, page)
  assert.equal(calls[0].payload.digest, 'abc')
  assert.equal(calls[0].payload.id, 'songs')
  assert.equal(calls.length, 1)
  assert.equal(await list.metadata(page, rows[0], 'artwork', signal), 'ref1')
  await assert.rejects(list.resolve(page, 'other', rows[0], 'play', signal), {code: 'permission_denied'})
  await list.resolve(page, 'find', rows[0], 'manual', signal)
  assert.deepEqual(
    calls.map(x => x.payload.method),
    ['browse', 'artwork', 'resolve']
  )
  registry.reconcile([{...plugin, digest: 'def'}])
  assert.equal(host.signal.aborted, true)
  assert.throws(() => list.current, {code: 'stale_context'})
  const prior = registry.forPlugin('demo.music')
  account++
  assert.throws(() => prior.open({directory: 'music'}), {code: 'stale_context'})
  registry.clear()
  assert.equal(prior.signal.aborted, true)
})

test('indexed directories browse pages without freezing or resolving, and reject foreign row objects', async () => {
  const {directory, requests} = make(indexed)
  const first = await directory.refresh()
  const second = await directory.more(first)
  assert.deepEqual(second.ids, ids.slice(0, 200))
  assert.equal(first.items.size, 100)
  assert.equal(requests.filter(r => r.orderOffset !== undefined).length, 1)
  assert.equal(requests.filter(r => r.request).length, 0)
  await assert.rejects(directory.resolve(second, 'find', {...rows[0]}, 'play', signal), {code: 'stale_context'})
  const order = await directory.freeze(second, ids[180], signal)
  const [later] = await directory.range(order, 2222, 1, signal)
  assert.equal((await directory.resolve(second, 'find', later, 'prefetch', signal)).kind, 'unavailable')
})
