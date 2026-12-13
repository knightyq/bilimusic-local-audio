import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate} from 'node:timers/promises'
import {build} from 'esbuild'
const {outputFiles} = await build({stdin: {contents: "export * from './entryPlayer'; export * from './queueSchedule';export * from './queueJournal'", resolveDir: 'src/features/player'}, format: 'esm', platform: 'node', bundle: true, write: false})
const {EntryPlayer, QueueJournal} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const track = id => ({id, source: {provider: 'bilibili', bvid: 'BV1234567890', page: 1, cid: 7}, artist: 'artist', title: id, durationSeconds: 180})
const queue = (id = 'q') => ({queueId: id, revision: 1, sources: {s: {plugin: 'music', digest: 'abc'}}, managed: true, entries: ['a', 'b', 'c', 'd', 'e', 'f'].map(key => ({queueEntryId: key, sourceEntryId: key, sourceId: 's', bindingVersion: 0, status: 'pending'}))})
function fixture(auto = true) {
  const auth = new AbortController()
  const calls = [],
    played = [],
    errors = []
  const state = {repeatMode: 'off', shuffled: false, playing: false, offline: false}
  const engine = new EntryPlayer({
    read: () => state,
    commit(q, options) {
      state.occurrences = q
      if (options.shuffle) state.shuffleState = options.shuffle
    },
    waiting() {
      state.playing = false
    },
    stopped(error) {
      state.playing = false
      if (error) errors.push(error)
    },
    async play(t) {
      state.playing = true
      played.push(t.id)
    },
    offline: () => state.offline,
    ahead: () => auto && state.playing,
    async resolve(q, row, signal, prefetch) {
      const gate = Promise.withResolvers()
      const id = row.queueEntryId
      calls.push({id, signal, prefetch, finish: (value = id) => gate.resolve({track: track(value)}), fail: () => gate.reject(Error('offline'))})
      return gate.promise
    }
  })
  const install = id => engine.install(queue(id), 'songs', 's', {signal: auth.signal})
  install('q')
  return {engine, state, calls, played, errors, auth, install}
}
test('schedules the actual next two, promotes an in-flight request, and cancels stale positions after edits', async () => {
  const {engine, calls, played, state} = fixture()
  const start = engine.select('a')
  assert.deepEqual(
    calls.map(c => c.id),
    ['a']
  )
  calls[0].finish()
  await start
  assert.deepEqual(
    calls.map(c => [c.id, c.prefetch]),
    [
      ['a', false],
      ['b', true],
      ['c', true]
    ]
  )
  const next = engine.advance(1, true)
  assert.equal(calls.length, 3)
  calls[1].finish()
  await next
  assert.deepEqual(played, ['a', 'b'])
  assert.deepEqual(
    calls.map(c => c.id),
    ['a', 'b', 'c', 'd']
  )
  engine.change({kind: 'move', id: 'f', where: 'next'})
  assert.equal(engine.peek().queueEntryId, 'f')
  assert.ok(calls.at(-1).id === 'f')
  assert.ok(calls.filter(c => !c.signal.aborted && c.prefetch && c.id !== 'b').length <= 2)
  state.repeatMode = 'one'
  engine.schedule()
  const total = calls.length
  await engine.advance(1, true)
  assert.equal(calls.length, total)
  assert.deepEqual(played, ['a', 'b', 'b'])
})
test('shuffle lookahead leaves deck intact and play-next takes precedence', async () => {
  const {engine, state, calls, played} = fixture()
  state.shuffled = true
  state.repeatMode = 'all'
  const before = (state.shuffleState = {version: 1, played: ['a'], history: ['a'], cursor: 0, remaining: ['f', 'd', 'e', 'b', 'c']})
  const start = engine.select('a')
  calls[0].finish()
  await start
  for (let n = 0; n < 100; n++) assert.equal(engine.peek().queueEntryId, 'f')
  assert.deepEqual(
    calls.map(c => c.id),
    ['a', 'f', 'd']
  )
  assert.deepEqual(before.remaining, ['f', 'd', 'e', 'b', 'c'])
  calls[1].finish()
  calls[2].finish()
  await setImmediate()
  await engine.advance(1, true)
  assert.deepEqual(played, ['a', 'f'])
  assert.equal(engine.peek().queueEntryId, 'd')
  engine.append([track('request')], 'next')
  assert.equal(engine.peek().track.id, 'request')
  await engine.advance(1, true)
  assert.equal(played.at(-1), 'request')
})
function interrupt(action, {engine, state, auth, install}) {
  const newer = []
  if (action === 'manual') engine.rebind('q', 'a', track('manual'))
  if (action === 'A-B-A') newer.push(engine.select('b'), engine.select('a'))
  if (action === 'pause') engine.pause()
  if (action === 'revoke') auth.abort()
  if (action === 'replace') install('replacement')
  if (action === 'account') {
    engine.reset()
    state.occurrences = undefined
  }
  if (action === 'remove') engine.change({kind: 'remove', ids: ['a']})
  if (action === 'clear') engine.change({kind: 'remove', ids: engine.queue.entries.map(r => r.queueEntryId)})
  return newer
}
for (const action of ['manual', 'A-B-A', 'pause', 'revoke', 'replace', 'account', 'remove', 'clear'])
  test(action + ' ignores stale completions and failures 100 times', async () => {
    for (let n = 0; n < 100; n++) {
      const {engine, state, calls, played, auth, install, errors} = fixture(false)
      const pending = engine.select('a')
      const newer = interrupt(action, {engine, state, auth, install})
      assert.equal(calls[0].signal.aborted, true)
      if (n % 2) calls[0].fail()
      else calls[0].finish('late')
      for (const call of calls.slice(1)) call.finish()
      await Promise.all([pending, ...newer])
      assert.deepEqual(played, action === 'A-B-A' ? ['a'] : [])
      assert.equal(errors.length, 0)
      const row = engine.queue?.entries.find(r => r.queueEntryId === 'a')
      assert.notEqual(row?.track?.id, 'late')
      if (action === 'manual') assert.equal(row.track.id, 'manual')
      else if (action !== 'A-B-A') assert.ok(!row?.track)
    }
  })
test('offline never requests matching; one traversal stops even when the whole list fails', async () => {
  const {engine, state, calls, errors} = fixture(false)
  state.offline = true
  await engine.select('a')
  assert.equal(calls.length, 0)
  state.offline = false
  state.repeatMode = 'all'
  const pending = engine.advance(1, true)
  for (let i = 0; i < 6; i++) {
    await setImmediate()
    calls[i].fail()
  }
  await pending
  assert.deepEqual(
    calls.map(c => c.id),
    ['b', 'c', 'd', 'e', 'f', 'a']
  )
  assert.equal(errors.length, 2)
})
test('journal only invokes native resolution after the queue transaction and cancels by ticket', async () => {
  const calls = []
  const gate = Promise.withResolvers()
  const q = queue()
  const journal = new QueueJournal(async (cmd, args) => {
    calls.push({cmd, args})
    if (cmd === 'playback_queue_read') return {session: 's', stamp: 'stamp', document: q, checkpoint: {}}
    if (cmd === 'playback_queue_resolve') return gate.promise
  })
  await journal.read('key', null)
  const abort = new AbortController()
  const pending = journal.resolve(q, q.entries[2], abort.signal, true)
  await setImmediate()
  assert.deepEqual(calls[1].args.target, {entryId: 'c', queueId: 'q', session: 's', bindingVersion: 0, prefetch: true})
  abort.abort()
  assert.equal(calls[2].cmd, 'playback_queue_cancel')
  assert.equal(calls[2].args.ticket, calls[1].args.ticket)
  gate.resolve({track: track('late')})
  assert.equal(await pending, undefined)
})
