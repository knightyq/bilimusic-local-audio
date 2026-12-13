import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const {outputFiles} = await build({stdin: {contents: "export * from './src/domain/playbackQueue';export * from './src/features/player/queueJournal'", resolveDir: process.cwd()}, bundle: true, platform: 'node', format: 'esm', write: false})
const {QueueJournal, QueueIndex, editEntries, queueToken, replaceOccurrence, trackOccurrence, newQueue, restoreLegacyPlayer} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const track = {id: 'bilibili:BV1000000001:1', source: {provider: 'bilibili', bvid: 'BV1000000001', cid: 1, page: 1}, title: 'A', durationSeconds: 300, liked: false}
const key = 'resonance-player-v1'
function storage(t) {
  const data = new Map()
  globalThis.localStorage = {getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v)}
  t.after(() => {
    delete globalThis.localStorage
    delete globalThis.biliMusicQueueRecoveryReady
  })
  const db = {session: 'session-1'}
  const writes = []
  async function ipc(command, payload) {
    if (command === 'account_session') return db.session
    if (command === 'playback_queue_read') return structuredClone(db)
    const {session, change} = payload
    assert.equal(session, db.session)
    assert.equal(change.expected ?? null, db.stamp ?? null)
    writes.push(change)
    if (change.document) db.document = structuredClone(change.document)
    if (change.legacy) db.legacy = structuredClone(change.legacy)
    db.checkpoint = structuredClone(change.checkpoint)
    db.stamp = 's-' + writes.length
    return db.stamp
  }
  const create = () => new QueueJournal(ipc, new QueueIndex())
  return {ipc, db, writes, create}
}

test('legacy migration keeps repeated positions, switches reads after commit and restores both checkpoints', async t => {
  const {ipc, create, writes} = storage(t)
  const old = {version: 2, state: {current: track, currentIndex: 36, queue: Array.from({length: 3000}, () => track), volume: 0.7, progressSeconds: 31}}
  localStorage.setItem(key, JSON.stringify(old))
  const migrated = await create().read(key, old)
  const doc = migrated.state.occurrences
  assert.equal(doc.entries.length, 3000)
  assert.equal(new Set(doc.entries.map(e => e.queueEntryId)).size, 3000)
  assert.equal(doc.entries[36].queueEntryId, doc.current)
  assert.deepEqual(JSON.parse(localStorage.getItem(key)).state, {volume: 0.7})
  const restart = create()
  const restored = await restart.read(key, old)
  assert.deepEqual(restored.state.occurrences, doc)
  assert.equal(writes.length, 1)
  restart.write(key, {...restored, state: {...restored.state, progressSeconds: 37}})
  await restart.settled()
  assert.equal(writes[1].document, undefined)
  assert.ok(await restoreLegacyPlayer(key, false, ipc))
  assert.equal(JSON.parse(localStorage.getItem(key)).state.progressSeconds, 37)
  assert.ok(await restoreLegacyPlayer(key, true, ipc))
  assert.deepEqual(JSON.parse(localStorage.getItem(key)), old)
})
test('failed migration preserves the old read pointer', async t => {
  storage(t)
  const old = {version: 2, state: {current: track, queue: [track], progressSeconds: 23}}
  localStorage.setItem(key, JSON.stringify(old))
  const db = new QueueJournal(async command => {
    if (command === 'playback_queue_read') return {session: 's'}
    throw Error('transaction failed')
  })
  await assert.rejects(db.read(key, old), /transaction failed/)
  assert.deepEqual(JSON.parse(localStorage.getItem(key)), old)
})
test('an edit addresses one occurrence, manual replacement defeats an earlier binding, replacing identical order changes the token', () => {
  const list = [trackOccurrence(track), trackOccurrence(track)]
  const [a, b] = list.map(row => row.queueEntryId)
  const first = newQueue(list, b)
  const moved = editEntries(first, queueToken(first), {kind: 'move', id: b, where: 0})
  assert.equal(moved.entries[0].queueEntryId, b)
  assert.equal(moved.current, b)
  assert.throws(() => editEntries(moved, queueToken(first), {kind: 'remove', ids: [a]}))
  const changed = replaceOccurrence(moved, b, 0, {track: {...track, id: 'replaced'}, manual: true})
  assert.equal(changed.entries[1].track.id, track.id)
  assert.equal(replaceOccurrence(changed, b, 0, {track}), changed)
  const removed = editEntries(changed, queueToken(changed), {kind: 'remove', ids: [a]})
  assert.equal(removed.entries.length, 1)
  assert.equal(removed.entries[0].track.id, 'replaced')
  assert.notEqual(newQueue(list, b).queueId, first.queueId)
})
test('persistence strips session-only references and never persists an in-flight state', async t => {
  const {create, db} = storage(t)
  const journal = create()
  await journal.read(key, null)
  const bound = trackOccurrence({...track, coverUrl: 'https://example.com/image?secret', audioUrl: 'temporary'})
  const doc = newQueue([bound, {queueEntryId: 'q', sourceEntryId: 's', status: 'resolving', bindingVersion: 0, content: {title: 'B', artwork: 'art-ref', playback: {kind: 'track', track: 'page-ref'}}}])
  journal.write(key, {version: 2, state: {occurrences: doc, queue: [track], current: null}})
  await journal.settled()
  assert.doesNotMatch(JSON.stringify(db), /temporary|secret|page-ref|art-ref|resolving/)
  assert.equal(db.document.entries[1].status, 'pending')
})
