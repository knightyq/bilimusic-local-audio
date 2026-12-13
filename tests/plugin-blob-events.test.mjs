import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {loadComponent} from './helpers/component-bundle.mjs'

const grant = {name: 'storage.blob'}
const manifest = {id: 'test.blob', version: '1.0.0', permissions: [grant]}
const snapshot = usedBytes => ({usedBytes, limitBytes: 100, objectCount: usedBytes ? 1 : 0, physicalBytes: usedBytes})
const noop = () => {}

// Drive the real host through the same request and completion events as a plugin.
// Hold quota responses independently of writes to reproduce slow IPC deterministically.
async function fixture(t) {
  const listeners = new Map()
  const replies = new Map()
  const keys = new Set()
  const quota = []
  const sent = []
  let serial = 0
  let epoch = 0
  const store = {getState: () => ({}), subscribe: () => noop}
  async function invoke(name, args) {
    switch (name) {
      case 'extension_active':
        return []
      case 'extension_stop_all':
        return
      case 'extension_complete': {
        const reply = replies.get(args.request)
        replies.delete(args.request)
        if (args.error) reply.reject(args.error)
        else reply.resolve(args.result)
        return
      }
      case 'plugin_blob': {
        const {kind, key} = args.operation
        if (kind === 'delete') return keys.delete(key)
        if (key === 'full') throw Object.assign(new Error('full'), {code: 'storage_full'})
        if (kind === 'put') keys.add(key)
        return {}
      }
      case 'plugin_blob_quota': {
        const request = Promise.withResolvers()
        quota.push(request)
        return request.promise
      }
      case 'extension_dispatch':
        sent.push(args)
        return
      default:
        throw new Error(name)
    }
  }
  const host = await loadComponent('src/features/plugins/host.ts', {
    '@tauri-apps/api/core': {invoke},
    '@tauri-apps/api/event': {
      listen: async (name, callback) => {
        listeners.set(name, callback)
        return noop
      }
    },
    '@tauri-apps/plugin-dialog': {},
    '../../services/accountScope': {accountEpoch: () => epoch},
    '../../services/desktopApi': {inDesktopShell: true},
    '../../services/pluginPrivateStorage': {},
    '../../services/recommendations': {},
    '../../services/platform': {},
    '../../services/pluginRegistry': {usePluginStore: store, pluginCapability: () => ({available: true})},
    '../../services/extensionIconTheme': {createExtensionIconTheme: () => ({refresh: noop}), useExtensionIconTheme: store},
    '../../services/systemNotifications': {},
    '../player/playerStore': {usePlayerStore: store},
    './entryHandlers': {entryHandlers: () => ({})},
    './contentProviders': {createContentRegistry: () => ({clear: noop, reconcile: noop})},
    './music': {},
    './library': {},
    './notifications': {},
    './theme': {},
    './selection': {},
    './appearanceRuntime': {installExtensionAppearance: () => ({stop: noop, refresh: noop})},
    './downloadEvents': {installDownloadEvents: () => ({stop: noop, refresh: noop})},
    './embeddedView': {dismissEmbeddedView: noop, forgetEmbeddedView: noop},
    './workspace': {createApplicationHandlers: () => ({}), suspendScheduledTasks: noop, disposeHostedState: noop, reconcileScheduledTasks: noop}
  })
  globalThis.window = new EventTarget()
  globalThis.document = new EventTarget()
  const stop = host.installExtensionHost()
  t.after(() => {
    stop()
    delete globalThis.window
    delete globalThis.document
  })
  function call(method, args, instance = 'one', grants = [grant]) {
    const request = String(++serial)
    const reply = Promise.withResolvers()
    replies.set(request, reply)
    listeners.get('bilimusic-extension-request')({payload: {request, instance, method, args, manifest, grants, context: {}}})
    return reply.promise
  }
  return {
    quota,
    sent,
    call,
    subscribe: (instance, grants) => call('$subscribe', ['storage.changed'], instance, grants),
    put: (instance, key = 'art') => call('blob.put', [{key, bytes: {$bytes: 'AQID'}}], instance),
    remove: () => call('blob.delete', [{key: 'art'}]),
    dispose: instance => listeners.get('bilimusic-extension-stopped')({payload: instance}),
    fire: (name, payload) => listeners.get(name)({payload}),
    switchAccount: () => epoch++
  }
}

test('Blob events skip unsubscribed, failed and no-op mutations and keep delete void', async t => {
  const {subscribe, put, remove, sent, quota} = await fixture(t)
  await assert.rejects(subscribe('denied', []), {code: 'permission_denied'})
  await put()
  await subscribe()
  await assert.rejects(put('one', 'full'), {code: 'storage_full'})
  assert.equal(quota.length, 0)
  assert.equal(await remove(), null)
  quota[0].resolve(snapshot(0))
  await tick()
  assert.equal(await remove(), null)
  assert.equal(quota.length, 1)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].payload.payload.value, {kind: 'delete', ...snapshot(0)})
})

test('Blob changes coalesce while a quota query is pending and never publish the stale snapshot', async t => {
  const {subscribe, put, call, remove, sent, quota} = await fixture(t)
  await subscribe()
  await put()
  await call('blob.finish', [{uploadId: 'upload'}])
  await remove()
  assert.equal(quota.length, 1)
  quota[0].resolve(snapshot(3))
  await tick()
  assert.equal(sent.length, 0)
  assert.equal(quota.length, 2)
  quota[1].resolve(snapshot(0))
  await tick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].expectedInstance, 'one')
  assert.equal(sent[0].pluginId, manifest.id)
  assert.equal(sent[0].payload.event, 'storage.changed')
  assert.deepEqual(sent[0].payload.payload.value, {kind: 'delete', ...snapshot(0)})
})

test('Blob responses cannot cross resubscription, restart or account changes', async t => {
  const {subscribe, put, call, dispose, switchAccount, quota, sent} = await fixture(t)
  await subscribe()
  await put()
  await call('$unsubscribe', ['storage.changed'])
  await subscribe()
  quota[0].resolve(snapshot(1))
  await tick()
  assert.equal(sent.length, 0)
  await put()
  dispose('one')
  await subscribe('two')
  await put('two')
  quota[2].resolve(snapshot(3))
  await tick()
  quota[1].resolve(snapshot(2))
  await put('two')
  switchAccount()
  quota[3].resolve(snapshot(4))
  await tick()
  assert.deepEqual(
    sent.map(event => event.expectedInstance),
    ['two']
  )
})

test('A failed quota lookup does not block a newer upload notification', async t => {
  const {subscribe, put, call, quota, sent} = await fixture(t)
  await subscribe()
  await put()
  await call('blob.finish', [{uploadId: 'upload'}])
  quota[0].reject(new Error('quota unavailable'))
  await tick()
  quota[1].resolve(snapshot(6))
  await tick()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].payload.payload.value, {kind: 'write', ...snapshot(6)})
})

test('Host GC and migration signals only notify subscribed instances of that plugin', async t => {
  const {subscribe, fire, quota, sent} = await fixture(t)
  await subscribe()
  fire('plugin-blob-changed', {plugin: 'other.plugin', kind: 'gc'})
  assert.equal(quota.length, 0)
  fire('plugin-blob-changed', {plugin: manifest.id, kind: 'gc'})
  assert.equal(quota.length, 1)
  quota[0].resolve(snapshot(4))
  await tick()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].payload.payload.value, {kind: 'gc', ...snapshot(4)})
  fire('plugin-blob-changed', {plugin: manifest.id, kind: 'migration'})
  assert.equal(quota.length, 2)
  quota[1].resolve(snapshot(0))
  await tick()
  assert.deepEqual(sent[1].payload.payload.value, {kind: 'migration', ...snapshot(0)})
})
