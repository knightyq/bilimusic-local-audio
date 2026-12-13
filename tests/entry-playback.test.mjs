import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate} from 'node:timers/promises'
import {entries} from './fixtures/ui-plugin/content.mjs'
import {buildPlayerFixture} from './fixtures/extension-player.mjs'
import {validateProtocolPayload, validateArgs} from '../packages/plugin-sdk/contract.mjs'
const {entryHandlers, EntryPlayer, orderDigest, PluginSession, createContentRegistry, musicHandlers} = await buildPlayerFixture()
const data = entries(3000).map(({sourceEntryId, title, artist}) => ({sourceEntryId, title, artists: [artist], playback: {kind: 'resolve', resolver: 'find'}}))
const ids = data.map(row => row.sourceEntryId)
const digest = await orderDigest(ids)
const track = {id: 'same', durationSeconds: 120, artist: 'artist', title: 'same', source: {bvid: 'BV1234567890', cid: 345, page: 1}}
function setup({continuous = false, block, intercept} = {}) {
  const requests = [],
    played = [],
    errors = []
  const player = {queue: [], current: null, shuffled: false, repeatMode: 'off'}
  const engine = new EntryPlayer({
    read: () => player,
    commit(queue, options) {
      player.occurrences = queue
      player.shuffleState = options.shuffle
      player.queue = queue.entries.flatMap(r => (r.track ? [r.track] : []))
    },
    waiting() {},
    stopped(error) {
      if (error) errors.push(error)
    },
    offline: () => false,
    async play(t) {
      player.current = t
      played.push(t)
    }
  })
  player.editOccurrences = edit => engine.change(edit)
  globalThis.extensionPlayerFixture = {player, engine}
  const providers = ['browse', 'resolve'].map((type, i) => ({contract: 'bilimusic.content.' + type, id: i ? 'find' : 'list', title: 'Music', version: 1}))
  const manifest = {id: 'test.music', hostApiVersion: 2, contributes: {providers}}
  const grants = ['player.control', 'player.read', 'player.queue.write', 'catalog.search'].map(name => ({name}))
  grants.push({name: 'extensions.provide', scope: {contracts: providers.map(p => p.contract)}})
  const session = new PluginSession('instance', manifest, grants)
  const ref = session.handle('track', track, track.id)
  const registry = createContentRegistry(
    async (_id, _kind, {method, input}) => {
      const {directory, entries, limit, cursor, orderOffset = 0} = input
      if (method === 'resolve') {
        requests.push(input.sourceEntryId)
        await block?.(input.sourceEntryId)
        return {kind: 'track', track: ref}
      }
      await intercept?.(input)
      const base = {directory, listRevision: 'v1', reread: !continuous}
      if (continuous) {
        const offset = Number(cursor ?? 0)
        return {...base, continuous: true, items: data.slice(offset, offset + 2), next: String(offset + 2)}
      }
      if (entries) return {...base, total: data.length, items: entries.map(key => data[ids.indexOf(key)]).reverse()}
      return {...base, total: data.length, items: orderOffset ? [] : data.slice(0, limit), order: {offset: orderOffset, ids: ids.slice(orderOffset, orderOffset + 200), digest}}
    },
    () => 0
  )
  registry.reconcile([{manifest, grants, digest: 'b'.repeat(64)}])
  const handlers = {...musicHandlers, ...entryHandlers(registry)}
  function invoke(name, args = [], userInitiated = true) {
    const method = 'player.' + name
    validateArgs(method, args)
    return handlers[method](session, {method, args, context: {userInitiated}, signal: session.signal})
  }
  const play = (i = 36, gesture = true) => invoke('playList', [{snapshot: 'rank', sourceEntryId: ids[i]}], gesture)
  const read = cursor => validateProtocolPayload('QueueEntries', invoke('getQueueEntries', cursor ? [cursor] : []))
  const edit = (revision, edit) => invoke('editQueue', [{revision, edit}])
  return {player, registry, session, grants, play, read, edit, invoke, requests, played, errors, engine}
}

test('one gesture freezes 3000 occurrence IDs, only entry 37 starts, and a repeated video can be moved, rebound and removed independently', async () => {
  const {play, read, edit, invoke, requests, played, engine} = setup()
  const position = validateProtocolPayload('QueuePosition', await play())
  await setImmediate()
  const q = engine.queue
  assert.equal(q.current, q.entries[36].queueEntryId)
  assert.equal(position.current, q.current)
  assert.equal(new Set(q.entries.map(row => row.queueEntryId)).size, 3000)
  assert.equal(await orderDigest(q.entries.map(row => row.sourceEntryId)), digest)
  assert.equal(Object.values(q.sources)[0].orderDigest, digest)
  const page = read()
  assert.equal(page.items.length, 50)
  assert.equal(read(page.next).items[0].sourceEntryId, ids[50])
  await engine.details(q.entries.slice(800, 871))
  assert.equal(engine.queue.entries[862].content.title, data[862].title)
  assert.deepEqual(requests, [ids[36]])
  const legacy = invoke('getQueue')
  assert.equal(legacy.items.length, 1)
  await assert.rejects(edit(page.revision, {kind: 'reorder', entryIds: legacy.items.map(x => x.entryId)}), {code: 'conflict'})
  await engine.advance(1, true)
  assert.deepEqual(played, [track, track])
  assert.throws(() => read(page.next), {code: 'conflict'})
  const row = q.entries[36].queueEntryId
  const move = {kind: 'moveEntry', queueEntryId: row, where: 0}
  await assert.rejects(edit(page.revision, move), {code: 'conflict'})
  await edit(read().revision, move)
  engine.rebind(q.queueId, row, {...track, id: 'other'})
  assert.equal(engine.queue.entries[0].track.id, 'other')
  assert.equal(engine.queue.entries[37].track.id, 'same')
  await edit(read().revision, {kind: 'removeEntries', entryIds: [row]})
  assert.equal(engine.queue.current, q.entries[37].queueEntryId)
  assert.equal(engine.queue.entries.length, 2999)
  assert.equal(engine.queue.entries[36].track.id, 'same')
  await play()
  assert.notEqual(engine.queue.queueId, q.queueId)
})
test('snapshot permissions, gestures and superseded freezes cannot replace the existing queue', async () => {
  const gate = Promise.withResolvers()
  let held = false
  const {play, engine, grants, session} = setup({intercept: req => (held && req.orderOffset === 200 ? gate.promise : undefined)})
  assert.throws(() => play(36, false), {code: 'permission_denied'})
  await play()
  await setImmediate()
  const old = engine.queue
  const permission = grants.splice(3, 1)[0]
  await assert.rejects(play(), {code: 'permission_denied'})
  assert.equal(engine.queue, old)
  grants.push(permission)
  held = true
  const stale = play()
  await setImmediate()
  session.stop()
  gate.resolve()
  await assert.rejects(stale)
  assert.equal(engine.queue, old)
})
test('continuous results extend only at the tail and metadata does not choose the next item', async () => {
  const {play, engine, requests} = setup({continuous: true})
  await play(1)
  await setImmediate()
  assert.equal(engine.queue.entries.length, 2)
  await engine.advance(1, true)
  assert.equal(engine.queue.entries.length, 4)
  assert.deepEqual(requests, ids.slice(1, 3))
  assert.equal(Object.values(engine.queue.sources)[0].orderDigest, await orderDigest(ids.slice(0, 4)))
})
test('queue edits respect next requests, repeat-one, visibility and duplicate bindings', async () => {
  const {play, read, edit, engine, player, requests} = setup({continuous: true})
  await play(0)
  await setImmediate()
  await edit(read().revision, {kind: 'addList', snapshot: 'rank', where: 'next'})
  assert.equal(engine.queue.entries.length, 4)
  const requested = engine.queue.entries[1].queueEntryId
  const first = engine.queue.current
  player.repeatMode = 'one'
  await engine.advance(1, true)
  assert.equal(engine.queue.current, first)
  assert.equal(requests.length, 1)
  await engine.advance(1)
  assert.equal(engine.queue.current, requested)
  engine.change({kind: 'reverse'})
  assert.equal(engine.queue.current, requested)
  engine.filter(() => false)
  assert.equal(engine.queue.entries.filter(row => row.hidden).length, 2)
  engine.filter(() => true)
  assert.ok(engine.queue.entries.every(row => !row.hidden))
  engine.append([track, track], 'next')
  await engine.advance(1)
  assert.equal(requests.length, 2)
  assert.equal(engine.queue.entries.length, 6)
})
test('late resolver cannot overwrite a replacement or start playback after pause, removal or revocation', async () => {
  for (const action of ['manual', 'pause', 'remove', 'revoke']) {
    const gate = Promise.withResolvers()
    const {play, engine, registry, played} = setup({block: () => gate.promise})
    await play()
    const {queueId, current} = engine.queue
    if (action === 'manual') engine.rebind(queueId, current, {...track, id: 'manual'})
    if (action === 'pause') engine.pause()
    if (action === 'remove') engine.change({kind: 'remove', ids: [current]})
    if (action === 'revoke') registry.clear()
    gate.resolve()
    await setImmediate()
    assert.equal(played.length, 0)
    const item = engine.queue.entries.find(row => row.queueEntryId === current)
    assert.equal(item?.track?.id, action === 'manual' ? 'manual' : undefined)
    assert.notEqual(item?.status, 'resolving')
  }
})

test('foreground reconciliation restores skipped reports, keeps manual bindings and never starts audio again', async () => {
  const {engine, play, played} = setup()
  await play()
  await setImmediate()
  const q = engine.queue
  const row = q.entries[48]
  const snapshot = {...track, queueEntryId: row.queueEntryId, queueId: q.queueId, queueRevision: q.revision, bindingVersion: row.bindingVersion + 1, bindingStatus: 'ready'}
  assert.equal(engine.adoptNative({...snapshot, queueId: 'retired'}), undefined)
  assert.equal(engine.adoptNative({...snapshot, bindingVersion: 0}), undefined)
  assert.equal(engine.adoptNative(snapshot).id, track.id)
  assert.equal(engine.queue.current, row.queueEntryId)
  const manual = q.entries[40].queueEntryId
  engine.rebind(q.queueId, manual, {...track, id: 'manual'})
  engine.restoreNative({...q, entries: q.entries.slice(37, 49).map(item => ({...item, track, status: 'ready', bindingVersion: item.bindingVersion + 1}))})
  assert.equal(engine.queue.entries[40].track.id, 'manual')
  assert.equal(engine.queue.entries[41].track.id, track.id)
  assert.equal(engine.queue.current, row.queueEntryId)
  assert.equal(engine.queue.entries[48].track.queueEntryId, undefined)
  assert.equal(played.length, 1)
})

test('an indexed custom page can start beyond the visible page without reading intervening rows', async () => {
  const details = []
  const {play, engine, requests, invoke} = setup({
    intercept: input => {
      if (input.entries) details.push(...input.entries)
    }
  })
  await play(2011)
  await setImmediate()
  const active = engine.queue
  assert.equal(active.current, active.entries[2011].queueEntryId)
  assert.equal(active.entries[2011].content.title, data[2011].title)
  assert.deepEqual(details, [ids[2011]])
  assert.deepEqual(requests, [ids[2011]])
  await assert.rejects(invoke('playList', [{snapshot: 'rank', sourceEntryId: 'not-an-occurrence'}]), {code: 'stale_context'})
  assert.equal(engine.queue.queueId, active.queueId)
})
