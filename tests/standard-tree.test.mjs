import {build} from 'esbuild'
import test from 'node:test'
import assert from 'node:assert/strict'
import {defineView, element} from '@bilimusic/plugin-ui'
import {components, preactView} from '@bilimusic/plugin-ui/preact'
import {h} from 'preact'
import {PluginError} from '../packages/plugin-sdk/contract.mjs'

const {outputFiles} = await build({stdin: {contents: "export * from './standardTree'; export * from './standardSession'", resolveDir: 'src/features/plugins'}, bundle: true, format: 'esm', platform: 'node', write: false})
const {StandardTree, StandardSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const {Button, Stack} = components
const data = Array.from({length: 100}, (_, i) => ({id: String(i + 1), label: 'row ' + (i + 1)}))
const buttons = preactView(({state}) => h(Stack, null, ...state.map(({id, label}) => h(Button, {key: id, label, onPress: () => id}))))
async function pump(tree, send, message) {
  let result = await send(message)
  const packets = []
  while (result.batch) {
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65536)
    packets.push(result)
    const reply = tree.receive(result)
    assert.equal(reply.kind, 'ack')
    result = await send(reply)
  }
  return packets
}
test('keyed Preact list sends one changed row, moves it and routes one action to its original ID', async () => {
  const ui = await buttons('p', data)
  const tree = new StandardTree('p', () => true)
  await pump(tree, ui, {kind: 'open'})
  assert.equal(tree.size, 101)
  const rows = tree.row(tree.roots[0]).children
  const notifications = []
  for (const node of rows) tree.subscribe(node, () => notifications.push(node))
  const next = data.slice()
  next[49] = {...next[49], label: 'updated'}
  const packets = await pump(tree, ui, {kind: 'state', value: next})
  assert.equal(packets.length, 1)
  const bytes = Buffer.byteLength(JSON.stringify(packets[0]))
  assert.ok(bytes <= 1024)
  assert.deepEqual(notifications, [rows[49]])
  assert.equal(tree.model(rows[49]).props.label, 'updated')
  const expired = tree.action(rows[49], 'press')
  await pump(tree, ui, {kind: 'state', value: next.reverse()})
  assert.throws(expired, {code: 'stale_context'})
  assert.equal(tree.row(tree.roots[0]).children[50], rows[49])
  assert.equal(tree.model(rows[49]).props.label, 'updated')
  const once = tree.action(rows[49], 'press')
  assert.equal((await ui(once())).result, '50')
  assert.throws(once, {code: 'stale_context'})
  const late = tree.action(rows[49], 'press')
  tree.close()
  assert.throws(late, {code: 'stale_context'})
  assert.equal(tree.listeners, 0)
  assert.equal(tree.size, 0)
  await ui({kind: 'close'})
  await assert.rejects(ui({kind: 'event'}))
  console.log({bytes, changed: packets[0].batch.changes.length})
})
test('fragmented snapshot stays invisible until final ack and dropped frames recover a complete tree', async () => {
  const ui = await buttons(
    'p',
    data.map(x => ({...x, label: '晴'.repeat(350)}))
  )
  const tree = new StandardTree('p', () => true)
  const first = await ui({kind: 'open'})
  assert.equal(first.last, false)
  const ack = tree.receive(first)
  assert.equal(ack.kind, 'ack')
  assert.equal(tree.size, 0)
  const missing = await ui(ack)
  const resync = tree.receive({...missing, batch: {...missing.batch, sequence: 4}})
  assert.equal(resync.kind, 'resync')
  assert.equal(tree.size, 0)
  const frames = await pump(tree, ui, resync)
  assert.ok(frames.length > 1)
  assert.equal(tree.size, 101)
  assert.deepEqual(
    tree.row(1).children,
    data.map((_, i) => i + 2)
  )
  assert.equal(tree.receive(first).kind, 'resync')
  assert.equal(tree.size, 101)
  await pump(tree, ui, tree.retry())
  console.log({fragments: frames.length})
})
test('bad patches never write half a tree, two failed recoveries require retry', async () => {
  const ui = await buttons('p', data.slice(0, 1))
  const tree = new StandardTree('p', v => v.component !== 'Artwork')
  await pump(tree, ui, {kind: 'open'})
  const before = tree.model(2)
  const frame = await ui({kind: 'state', value: [{id: '1', label: 'replacement'}]})
  for (const bad of [
    {kind: 'create', node: 3, value: {component: 'Artwork', props: {artwork: 'foreign', label: 'x'}}},
    {kind: 'move', node: 1, parent: 1, index: 0},
    {kind: 'listen', node: 2, action: 'x', event: 'submit'},
    {kind: 'update', node: 2, value: {component: 'Button', props: {label: 'x', style: 'raw'}}},
    {kind: 'text', node: 2, value: 'x'.repeat(100000)}
  ]) {
    const corrupted = {...frame, batch: {...frame.batch, changes: [...frame.batch.changes, bad]}}
    assert.equal(tree.receive(corrupted).kind, 'resync')
    assert.equal(tree.model(2), before)
    tree.retry()
  }
  const invalid = {...frame, full: true, batch: {...frame.batch, page: 'expired'}}
  assert.equal(tree.receive(invalid).kind, 'resync')
  assert.equal(tree.receive(invalid).kind, 'resync')
  assert.equal(tree.failed, true)
  assert.throws(() => tree.receive(frame))
  await pump(tree, ui, tree.retry())
  assert.equal(tree.model(2).props.label, 'replacement')
})
test('native DOM text updates, resource revocation, targeted subscriptions and release', async () => {
  let granted = true
  const ui = await defineView(root => {
    const text = element('Text', {value: 'a'})
    const row = element('TrackRow', {snapshot: 'owned', sourceEntryId: 'row', onPress: () => true})
    root.append(text, row)
    return {
      update(value) {
        text.model = {value}
        if (value === 'end') row.remove()
      }
    }
  })('page')
  const tree = new StandardTree('page', () => granted)
  await pump(tree, ui, {kind: 'open'})
  assert.throws(() => tree.action(2, 'press', 'other'))
  const action = tree.action(2, 'press', 'row')
  granted = false
  assert.throws(action, {code: 'stale_context'})
  granted = true
  const [frame] = await pump(tree, ui, {kind: 'state', value: 'end'})
  assert.equal(frame.batch.changes[0].kind, 'text')
  assert.equal(tree.model(1).props.value, 'end')
  assert.equal(tree.size, 1)
  assert.equal(tree.model(2), undefined)
})
test('close is independent of acknowledgements', async () => {
  const ui = await buttons('page', data)
  await ui({kind: 'open'})
  await assert.rejects(ui({kind: 'state', value: []}))
  await ui({kind: 'close'})
  await assert.rejects(ui({kind: 'ack', sequence: 1, revision: '1'}))
})
test('session requests a new full snapshot on a gap and never publishes a corrupt frame', async () => {
  let faults = 0
  let target
  const session = new StandardSession(
    'page',
    () => true,
    async msg => {
      if (msg.kind === 'open') target = await buttons('page', msg.value)
      const packet = await target(msg)
      if (packet?.batch && faults > 0) {
        packet.batch.sequence++
        faults--
      }
      return packet
    },
    () => {}
  )
  await session.open(data)
  faults = 1
  await session.update(data.slice(1))
  assert.equal(session.tree.size, 100)
  assert.equal(await session.event(3, 'press'), '2')
  faults = 3
  await assert.rejects(session.update(data), {code: 'invalid_argument'})
  assert.equal(session.tree.failed, true)
  assert.equal(session.tree.size, 100)
  await session.retry()
  assert.equal(session.tree.size, 101)
  await session.close()
})
test('closing an in-flight page discards even a valid late reply', async () => {
  let release
  const pending = new Promise(resolve => {
    release = resolve
  })
  const ui = await buttons('page', data)
  const first = await ui({kind: 'open'})
  const session = new StandardSession(
    'page',
    () => true,
    msg => (msg.kind === 'close' ? ui(msg) : pending),
    () => {}
  )
  const open = session.open(data)
  await Promise.resolve()
  await session.close()
  release(first)
  await assert.rejects(open, {code: 'stale_context'})
  assert.equal(session.tree.size, 0)
})
test('late whole-tree violation keeps the previous receiver and its subscriptions', async () => {
  const tree = new StandardTree('p', () => true)
  const ui = await buttons('p', data.slice(0, 1))
  await pump(tree, ui, {kind: 'open'})
  let touched = 0
  const release = tree.subscribe(1, () => touched++)
  const original = tree.model(1)
  const changes = []
  for (let node = 1; node <= 33; node++) {
    changes.push({kind: 'create', node, value: {component: 'Stack', props: {}}}, {kind: 'insert', node, parent: node - 1, index: 0})
  }
  const send = (sequence, last, changes) => tree.receive({full: true, last, batch: {page: 'p', sequence, revision: String(sequence), baseRevision: String(sequence - 1), changes}})
  assert.equal(send(2, false, changes.slice(0, -2)).kind, 'ack')
  assert.equal(send(3, true, changes.slice(-2)).kind, 'resync')
  assert.equal(tree.model(1), original)
  assert.equal(touched, 0)
  release()
  assert.equal(tree.listeners, 0)
})
test('readable tree survives node overflow across many valid batches', () => {
  const tree = new StandardTree('p', () => true)
  let sequence = 0
  for (let start = 0; start <= 4096; start += 128) {
    const changes = []
    for (let i = start; i < Math.min(4097, start + 128); i++) {
      changes.push({kind: 'create', node: i + 1, value: {component: 'Text', props: {value: 'x'}}}, {kind: 'insert', node: i + 1, parent: 0, index: i})
    }
    const last = start === 4096
    const baseRevision = String(sequence++)
    const result = tree.receive({full: true, last, batch: {sequence, revision: String(sequence), page: 'p', baseRevision, changes}})
    assert.equal(result.kind, last ? 'resync' : 'ack')
    assert.equal(tree.size, 0)
  }
})

test('a rejected node keeps the specific plugin error instead of a generic failure', async () => {
  const ui = await buttons('p', data.slice(0, 2))
  const failure = new PluginError('invalid_argument', '组件 Button 未在 manifest.components 中声明（视图 p）')
  let allowed = false
  const session = new StandardSession(
    'p',
    node => {
      if (!allowed && node.component === 'Button') throw failure
      return true
    },
    ui,
    () => {}
  )
  await assert.rejects(session.open(), error => error === failure)
  const {tree} = session
  assert.equal(tree.failed, true)
  assert.equal(tree.failure, failure)
  assert.throws(() => tree.receive({batch: {page: 'p', sequence: 1, revision: '1', baseRevision: '0', changes: []}, full: true, last: true}), {code: 'stale_context'})
  allowed = true
  await session.retry()
  assert.equal(tree.failed, false)
  assert.equal(tree.failure, undefined)
  assert.equal(tree.size, 3)
  await session.close()
})
