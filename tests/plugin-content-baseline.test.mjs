import assert from 'node:assert/strict'
import test from 'node:test'
import {validateArgs, validateManifest} from '../packages/plugin-sdk/contract.mjs'
import {validateIconThemeDocument} from '../packages/plugin-sdk/theme.mjs'
import {contentFixture, entries, scenarios} from './fixtures/ui-plugin/content.mjs'

const invalid = {code: 'invalid_argument'}
const slot = {id: 'list', title: '列表', placement: 'explore.cards', template: 'card'}
const manifest = {format: 'bmplugin/1', hostApiVersion: 2, id: 'example.music', version: '1.0.0', minAppVersion: '0.5.2', platforms: ['macos'], entry: 'code/main.js', permissions: [{name: 'views.contribute'}], contributes: {slots: [slot]}}

test('legacy card contracts accept artwork but reject undeclared icon names', () => {
  assert.equal(validateManifest(manifest), manifest)
  validateArgs('views.publishSlot', [slot.id, {title: slot.title, artwork: 'opaque'}])
  const document = {format: 'vector-v1', icons: {'chart-bars': ['M3 11H7V21H3Z M10 3H14V21H10Z M17 7H21V21H17Z']}}
  assert.equal(validateIconThemeDocument(document), document)
  assert.throws(() => validateManifest({...manifest, contributes: {slots: [{...slot, icon: 'chart-bars'}]}}), invalid)
  assert.throws(() => validateArgs('views.publishSlot', [slot.id, {title: slot.title, icon: 'chart-bars'}]), invalid)
})

test('legacy play and queue-add expect resolved handles and bound the array independently of the source list', () => {
  const handles = entries(2001).map((_, index) => `track-${index}`)
  const actions = [tracks => validateArgs('player.run', [{kind: 'play', tracks}]), tracks => validateArgs('player.editQueue', [{revision: 'revision', edit: {kind: 'add', tracks}}])]
  for (const action of actions) {
    action(handles.slice(0, 2000))
    assert.throws(() => action(handles), invalid)
    assert.throws(() => action([{title: '歌曲', artists: ['歌手']}]), invalid)
  }
})

function clock(t) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: scenarios.clockMs})
  return t.mock.timers
}

for (const size of scenarios.sizes) {
  test(`read ${size} ordered entries without resolving or dropping duplicate songs`, async t => {
    const timers = clock(t)
    const fixture = contentFixture(size)
    const actual = []
    let cursor
    do {
      const reply = fixture.request({kind: 'browse', cursor, limit: 47})
      timers.tick(scenarios.responseMs)
      const page = await reply
      assert.equal(page.total, size)
      assert.equal(page.revision, scenarios.revision)
      actual.push(...page.items.map(entry => entry.sourceEntryId))
      cursor = page.next
    } while (cursor)
    assert.deepEqual(
      actual,
      Array.from({length: size}, (_, i) => `item-${i + 1}`)
    )
    assert.ok(fixture.calls.every(call => call.kind === 'browse'))
  })
}

test('a delayed page retains its revision while old cursors are rejected after reorder', async t => {
  const timers = clock(t)
  const fixture = contentFixture(100)
  const request = {kind: 'browse', limit: 20}
  const first = fixture.request(request, {delay: 100})
  fixture.reverse()
  const reordered = fixture.request(request)
  timers.tick(50)
  assert.equal((await reordered).items[0].sourceEntryId, 'item-100')
  timers.tick(50)
  const old = await first
  assert.equal(old.items[0].sourceEntryId, 'item-1')
  const stale = fixture.request({...request, cursor: old.next})
  timers.tick(50)
  assert.deepEqual(await stale, {error: 'stale_context'})
})

test('controlled resolution includes cancellation, manual choice, rate limiting and distinct video parts', async t => {
  const timers = clock(t)
  const fixture = contentFixture(100)
  const controller = new AbortController()
  const resolve = (position, options) => fixture.request({kind: 'resolve', id: `item-${position}`}, options)
  const cancelled = assert.rejects(resolve(1, {signal: controller.signal}), {name: 'AbortError'})
  controller.abort()
  const replies = Promise.all([...scenarios.duplicatePositions, scenarios.partPosition, scenarios.rateLimitedPosition].map(id => resolve(id)))
  timers.tick(50)
  await cancelled
  const [first, duplicate, part, limited] = await replies
  assert.deepEqual(first, duplicate)
  assert.equal(part.source.bvid, first.source.bvid)
  assert.notEqual(part.trackId, first.trackId)
  assert.equal(limited.error, 'rate_limited')
  assert.equal(entries(100)[scenarios.manualPosition - 1].manual, true)
})
