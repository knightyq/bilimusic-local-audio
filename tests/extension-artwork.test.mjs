import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
const stubs = {
  '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = () => { throw new Error("image bytes must not go through frontend IPC") }',
  '../../services/desktopApi': 'export const listPlaylists = null',
  './music': 'export const queueNextFromWorkspace = () => null; export const musicHandlers = {}',
  './library': 'export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null'
}
const {outputFiles} = await build({
  stdin: {
    contents: "export {createApplicationHandlers} from './workspace'; export {PluginSession} from './context'",
    resolveDir: 'src/features/plugins'
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'extension-artwork-fixture',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const {createApplicationHandlers, PluginSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

test('plugin pages submit image sources to the native resource channel without fetching bytes', async () => {
  const httpScope = {allow: [{origin: 'https://images.example.com', pathPrefix: '/covers/', methods: ['GET']}]}
  const owner = new PluginSession('owner', {id: 'author.owner'}, [{name: 'http.request', scope: httpScope}, {name: 'views.open'}])
  const other = new PluginSession('other', {id: 'author.other'}, [])
  const handlers = createApplicationHandlers({})
  const resolver = handlers.$artwork
  const source = 'https://i0.hdslb.com/bfs/archive/cover.jpg'
  const call = (ref, view = 'page', size = 'thumbnail') => ({args: [ref, size], context: {view}, signal: owner.signal})
  const cover = owner.handle('artwork', source)
  try {
    assert.throws(() => resolver(owner, call(source)), {code: 'stale_context'})
    assert.throws(() => resolver(other, call(cover)), {code: 'stale_context'})
    assert.equal(resolver(owner, call(owner.handle('artwork', 'https://example.org/cover.jpg'))), null)
    assert.equal(resolver(owner, call(owner.handle('artwork', dataUrl))), dataUrl)
    assert.equal(resolver(owner, call(cover)), source + '@160w.jpg')
    assert.equal(resolver(owner, call(cover, 'page', 'preview')), source + '@320w.jpg')
    const generated = owner.viewHandle(call(cover), 'artwork', dataUrl)
    assert.throws(() => resolver(owner, call(generated, 'other-page')), {code: 'stale_context'})
    const url = 'https://images.example.com/covers/art.jpg'
    const remote = handlers['views.referenceArtwork'](owner, {args: [{url}], context: {view: 'page'}, signal: owner.signal})
    assert.deepEqual(resolver(owner, call(remote)), {url, scope: httpScope})
    assert.throws(() => resolver(owner, call(remote, 'other-page')), {code: 'stale_context'})
    const request = owner.artworkRequest(remote, {kind: 'page', id: 'page'})
    for (const kind of ['provider', 'playback', 'slot']) assert.throws(() => owner.artworkRequest(remote, {kind, id: 'page'}), {code: 'stale_context'})
    assert.equal(request.signal.aborted, false)
    owner.closeView('page')
    assert.equal(request.signal.aborted, true)
    assert.throws(() => request.check(), {code: 'stale_context'})
    assert.throws(() => resolver(owner, call(remote)), {code: 'stale_context'})
  } finally {
    owner.stop()
    other.stop()
  }
})

test('plugin artwork quotas account for view, instance and host lifetimes', () => {
  const mib = 1024 * 1024
  const image = 'a'.repeat(mib / 2)
  const sessions = Array.from({length: 5}, (_, index) => new PluginSession(String(index), {id: `author.test${index}`}, []))
  const fill = (session, view) => {
    const call = {context: {view}, signal: session.signal}
    for (let index = 0; index < 8; index++) session.viewHandle(call, 'artwork', image)
    assert.throws(() => session.viewHandle(call, 'artwork', image), {code: 'limit_exceeded'})
  }
  try {
    for (const session of sessions.slice(0, 4)) {
      fill(session, 'first')
      fill(session, 'second')
      assert.throws(() => session.handle('artwork', image), {code: 'limit_exceeded'})
    }
    const fifth = sessions[4]
    assert.throws(() => fifth.handle('artwork', image), {code: 'limit_exceeded'})
    sessions[0].closeView('first')
    assert.equal(typeof fifth.handle('artwork', image), 'string')
    sessions[0].stop()
    const named = fifth.handle('artwork', image, 'named')
    assert.equal(fifth.handle('artwork', image + image, 'named'), named)
    fifth.release(named)
    fifth.release(named)
    fill(fifth, 'first')
  } finally {
    for (const session of sessions) session.stop()
  }
})

test('an error in one cleanup callback does not prevent other resources from releasing', () => {
  const session = new PluginSession('cleanup', {id: 'author.cleanup'}, [])
  const released = []
  session.handle('file', {}, undefined, () => {
    throw new Error('resource error')
  })
  session.handle('file', {}, undefined, () => released.push('file'))
  session.onStop(() => {
    throw new Error('callback error')
  })
  session.onStop(() => released.push('subscription'))
  session.stop()
  assert.deepEqual(released, ['file', 'subscription'])
})

test('closing a page releases all its resources even if a release hook fails', () => {
  const session = new PluginSession('cleanup', {id: 'author.cleanup'}, [])
  const call = {context: {view: 'first'}, signal: session.signal}
  const released = []
  try {
    session.viewHandle(call, 'file', {}, () => {
      throw new Error('resource error')
    })
    const handle = session.viewHandle(call, 'file', {}, () => released.push('first'))
    const other = session.viewHandle({...call, context: {view: 'second'}}, 'file', {}, () => released.push('second'))
    session.closeView('first')
    assert.deepEqual(released, ['first'])
    assert.throws(() => session.read('file', handle), {code: 'stale_context'})
    assert.deepEqual(session.read('file', other), {})
  } finally {
    session.stop()
  }
  assert.deepEqual(released, ['first', 'second'])
})

test('remote artwork checks the owning page and scoped GET on issue and on read', () => {
  const rule = {origin: 'https://images.example.com', pathPrefix: '/covers', methods: ['GET']}
  const grants = [{name: 'http.request', scope: {allow: [rule]}}, {name: 'views.open'}]
  const owner = new PluginSession('owner', {id: 'author.owner'}, grants)
  const handlers = createApplicationHandlers({})
  const create = (url, view = 'page') => handlers['views.referenceArtwork'](owner, {args: [{url}], context: {view}, signal: owner.signal})
  const good = rule.origin + '/covers/song.jpg?size=120'
  try {
    assert.throws(() => create(good, null), {code: 'invalid_argument'})
    assert.throws(() => create('bad url'), {code: 'invalid_argument'})
    for (const url of [rule.origin + '/covers-other', rule.origin + '/covers/a%2Fb', rule.origin + '/covers/../private', good + '#more', 'https://user@images.example.com/covers/song.jpg', 'http://images.example.com/covers/song.jpg', 'https://other.example.com/covers/song.jpg']) {
      assert.throws(() => create(url), {code: 'permission_denied'})
    }
    const ref = create(good)
    const read = () => handlers.$artwork(owner, {args: [ref], context: {view: 'page'}, signal: owner.signal})
    assert.equal(read().url, good)
    rule.methods = ['POST']
    assert.throws(() => create(good), {code: 'permission_denied'})
    assert.throws(read, {code: 'permission_denied'})
    rule.methods = ['GET']
    grants.pop()
    assert.throws(() => create(good), {code: 'permission_denied'})
    assert.throws(read, {code: 'permission_denied'})
    grants.push({name: 'views.open'})
    grants.shift()
    assert.throws(() => create(good), {code: 'permission_denied'})
    assert.throws(read, {code: 'permission_denied'})
  } finally {
    owner.stop()
  }
})

test('content covers keep plugin and network scopes independent of the open view', () => {
  const permissions = [{name: 'views.open'}, {name: 'http.request', scope: {allow: [{origin: 'https://images.example.com', pathPrefix: '/covers/', methods: ['GET']}]}}]
  const owner = new PluginSession('owner', {id: 'author.owner'}, [...permissions, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}])
  const other = new PluginSession('other', {id: 'author.other'}, permissions)
  const consumer = {kind: 'provider', id: 'songs', identity: 'entry-1'}
  const url = 'https://images.example.com/covers/1.jpg'
  try {
    assert.throws(() => other.providerArtwork(url, consumer), {code: 'permission_denied'})
    assert.throws(() => owner.providerArtwork(url.replace('covers', 'other'), consumer), {code: 'permission_denied'})
    assert.throws(() => owner.providerArtwork(url, {...consumer, kind: 'page'}), {code: 'invalid_argument'})
    const source = owner.providerArtwork(url, consumer)
    owner.closeView('songs')
    source.check()
    owner.stop()
    assert.equal(source.signal.aborted, true)
    assert.throws(source.check, {code: 'cancelled'})
  } finally {
    other.stop()
    owner.stop()
  }
})
