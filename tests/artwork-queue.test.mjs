import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'
const bundle = await build({entryPoints: ['src/shared/artworkQueue.ts'], write: false, bundle: true, format: 'esm', platform: 'node'})
const {createArtworkQueue} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const tick = () => new Promise(resolve => setImmediate(resolve))
test('host image policies permit the object URLs used by the artwork decoder', () => {
  for (const name of ['tauri', 'tauri.android', 'tauri.large-screen']) {
    const {app} = JSON.parse(readFileSync('src-tauri/' + name + '.conf.json', 'utf8'))
    const imagePolicy = app.security.csp
      .split(';')
      .map(value => value.trim())
      .find(value => value.startsWith('img-src '))
    assert.ok(imagePolicy?.split(/\s+/).includes('blob:'), name)
  }
})

function setup() {
  const controller = new AbortController()
  const log = [],
    pending = [],
    images = [],
    released = []
  const queue = createArtworkQueue(async id => ({url: id, cost: 400, dispose: () => released.push(id)}))
  const submit = (name, visible = true, instance = 'session', revision = '1') =>
    queue.subscribe(
      {
        plugin: name[0],
        instance,
        identity: name,
        revision,
        size: 'thumbnail',
        signal: controller.signal,
        check() {},
        read(signal) {
          log.push(name)
          return new Promise((resolve, reject) => {
            pending.push(() => resolve(name))
            signal.addEventListener('abort', () => reject(new Error('cancelled')), {once: true})
          })
        }
      },
      {
        visible,
        accept: (url, release) => images.push({url, release}),
        failure() {
          assert.fail('unexpected failure')
        }
      }
    )
  return {log, pending, images, released, queue, submit, controller}
}
test('visible artwork precedes buffer, enforcing per plugin and host caps', async () => {
  const {log, pending, queue, submit} = setup()
  const stop = [submit('a0', false), ...['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'b2', 'b3', 'c1', 'c2'].map(id => submit(id))]
  await tick()
  assert.deepEqual(log, ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'c1'])
  assert.equal(queue.stats().active, 8)
  pending[0]()
  await tick()
  assert.equal(log.at(-1), 'a5')
  for (const cancel of stop) cancel()
  await tick()
  assert.equal(queue.stats().active, 0)
  assert.equal(queue.stats().waiting, 0)
})
test('scrolling back reuses the image synchronously until its lifetime ends', async () => {
  const {log, pending, images, released, queue, submit, controller} = setup()
  const detach = submit('a')
  submit('a')
  submit('a')
  await tick()
  detach()
  assert.deepEqual(log, ['a'])
  pending[0]()
  await tick()
  assert.equal(images.length, 2)
  assert.equal(queue.stats().bytes, 400)
  images[0].release()
  images[0].release()
  assert.deepEqual(released, [])
  images[1].release()
  assert.equal(queue.stats().idle, 1)
  submit('a')
  assert.equal(images.length, 3)
  assert.deepEqual(log, ['a'])
  assert.equal(queue.stats().hits, 1)
  images[2].release()
  controller.abort()
  assert.deepEqual(released, ['a'])
  assert.equal(queue.stats().bytes, 0)
})
test('new accounts and versions never join stale work, offscreen readers cancel even when completion races', async () => {
  const {log, pending, images, queue, submit} = setup()
  const old = submit('same'),
    current = submit('same', true, 'new'),
    updated = submit('same', true, 'new', '2')
  await tick()
  assert.equal(log.length, 3)
  pending[0]()
  old()
  current()
  updated()
  await tick()
  assert.deepEqual(images, [])
  assert.equal(queue.stats().aborted, 3)
})
test('closing a page returns all four slots even if the platform never settles the old reads', async () => {
  const controller = new AbortController()
  const pending = [],
    seen = []
  const queue = createArtworkQueue(async url => ({url, cost: 1, dispose() {}}))
  function open() {
    return Array.from({length: 4}, (_, i) =>
      queue.subscribe(
        {
          plugin: 'catalog',
          instance: 'session',
          revision: 'one',
          size: 'thumbnail',
          identity: String(i),
          signal: controller.signal,
          check() {},
          read: () => new Promise(resolve => pending.push(resolve))
        },
        {
          visible: true,
          accept(url, release) {
            seen.push(url)
            release()
          },
          failure() {
            assert.fail('failed current request')
          }
        }
      )
    )
  }
  const old = open()
  await tick()
  for (const stop of old) stop()
  open()
  await tick()
  assert.equal(pending.length, 8)
  for (const done of pending.slice(0, 4)) done('stale')
  await tick()
  assert.equal(queue.stats().active, 4)
  assert.deepEqual(seen, [])
  for (const done of pending.slice(4)) done('current')
  await tick()
  assert.equal(seen.length, 4)
  controller.abort()
  assert.equal(queue.stats().active, 0)
  assert.equal(queue.stats().bytes, 0)
})

test('bounded idle images yield to visible rows and are isolated by version, lifetime and permissions', async () => {
  const controller = new AbortController()
  const scope = {plugin: 'p', instance: 'session', signal: controller.signal, revision: '1', size: 'thumbnail'}
  const released = [],
    accepted = []
  const queue = createArtworkQueue(async url => ({url, cost: 8 * 1024 * 1024, dispose: () => released.push(url)}))
  const source = identity => ({...scope, identity, check() {}, read: async () => identity})
  const item = {visible: true, accept: (url, release) => accepted.push({url, release}), failure: assert.fail}
  queue.subscribe(source('visible'), item)
  queue.subscribe(source('old'), item)
  await tick()
  accepted[1].release()
  queue.subscribe(source('next'), item)
  await tick()
  assert.deepEqual(released, ['old'])
  assert.equal(queue.stats().bytes, 16 * 1024 * 1024)
  assert.equal(queue.has(source('visible')), true)
  for (const change of [{plugin: 'other'}, {instance: 'other'}, {revision: '2'}, {size: 'preview'}, {signal: new AbortController().signal}]) {
    assert.equal(queue.reuse({...source('visible'), ...change}, item), false)
  }
  accepted[2].release()
  assert.equal(
    queue.reuse(
      {
        ...source('next'),
        check: () => {
          throw new Error('revoked')
        }
      },
      item
    ),
    false
  )
  assert.deepEqual(released, ['old', 'next'])
  controller.abort()
  accepted[0].release()
  assert.deepEqual(released, ['old', 'next', 'visible'])
  assert.equal(queue.stats().bytes, 0)
})
test('a failed read does not poison a retry', async () => {
  let reads = 0,
    errors = 0,
    ready = 0
  const queue = createArtworkQueue(async url => ({url, cost: 1, dispose() {}}))
  const source = {
    plugin: 'p',
    instance: 's',
    signal: new AbortController().signal,
    identity: 'item',
    revision: '1',
    size: 'thumbnail',
    check() {},
    async read() {
      if (++reads === 1) throw new Error('network')
      return 'ok'
    }
  }
  const item = {
    visible: true,
    accept(_, release) {
      ready++
      release(true)
    },
    failure() {
      errors++
    }
  }
  queue.subscribe(source, item)
  await tick()
  queue.subscribe(source, item)
  await tick()
  assert.deepEqual([reads, errors, ready, queue.stats().bytes], [2, 1, 1, 0])
})
