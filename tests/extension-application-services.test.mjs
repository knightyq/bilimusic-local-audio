import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  '@tauri-apps/api/core': 'export const invoke = (...args) => globalThis.extensionServiceProbe(...args)',
  '@tauri-apps/plugin-dialog': 'export const open = null, save = null, ask = null',
  '../../services/accountScope': 'export const accountEpoch = () => 1',
  '../../services/desktopApi': 'export const getAccountProfile = null, getTrackPlaybackPlan = null, fromStoredTrack = null, lyricMatchVersion = null, toTrackInput = null',
  '../../services/pluginPrivateStorage': 'export const legacyPluginRows = null',
  '../../services/recommendations': 'export const listRecommendationSources = null',
  '../player/playerStore': 'export const logicalPlaybackIdentity = null, usePlayerStore = null',
  '../../services/platform': 'export const isMobile = false, isLargeScreen = false',
  './workspace': 'export const requestNeteaseLogin = null, requestPluginFiles = null, requestServiceSecret = null, showAudioSampling = null'
}
const {outputFiles} = await build({
  stdin: {contents: "export {ioHandlers} from './io'; export {PluginSession} from './context'", resolveDir: 'src/features/plugins'},
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'service-fixture',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const {ioHandlers, PluginSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const route = 'netease.legacy-daily'
const input = {route, query: {day: '2026-11-29'}}
const connection = {provider: 'netease', uid: 'account', credential: 'credential', label: '测试帐号'}
const grant = {name: 'accounts.request', scope: {routes: [route]}}
const request = (session, payload, signal = new AbortController().signal) => ioHandlers['accounts.request'](session, {args: [payload], signal})
const snapshot = {
  source: {credentialToken: 'credential', session: 'private-session'},
  day: '2026-11-29',
  fetchedAt: 123,
  songs: [{neteaseSongId: '42', title: '晚风来信', artists: ['北岸电台'], durationSeconds: 203.1, secret: 'token'}]
}

test('two independent plugins can read the same scoped account resource, with separate non-transferable handles', async t => {
  const calls = []
  t.mock.method(globalThis, 'extensionServiceProbe', async (...args) => {
    calls.push(args)
    return snapshot
  })
  const first = new PluginSession('a', {id: 'test-author.first'}, [grant])
  const second = new PluginSession('b', {id: 'test-author.second'}, [grant])
  const firstRef = first.handle('connection', connection)
  const secondRef = second.handle('connection', connection)
  await assert.rejects(request(second, {...input, connection: firstRef}), {code: 'stale_context'})
  for (const [session, ref] of [
    [first, firstRef],
    [second, secondRef]
  ]) {
    const result = await request(session, {...input, connection: ref})
    assert.deepEqual(result, {
      status: 200,
      data: {
        day: '2026-11-29',
        fetchedAt: 123,
        songs: [{id: '42', title: '晚风来信', artists: ['北岸电台'], durationMs: 203100}]
      }
    })
  }
  assert.deepEqual(calls, Array(2).fill(['recommendation_daily', {day: '2026-11-29', sourceId: 'account'}]))
})

test('the resource gateway refuses unapproved routes, arbitrary arguments, and stale credentials', async t => {
  const calls = []
  t.mock.method(globalThis, 'extensionServiceProbe', async (...args) => {
    calls.push(args)
    return {...snapshot, source: {credentialToken: 'new-credential'}}
  })
  const allowed = new PluginSession('a', {id: 'test-author.authorized'}, [grant])
  const blocked = new PluginSession('b', {id: 'test-author.blocked'}, [])
  const ref = allowed.handle('connection', connection)
  await assert.rejects(request(blocked, {...input, connection: blocked.handle('connection', connection)}), {code: 'permission_denied'})
  await assert.rejects(request(allowed, {...input, connection: ref, query: {...input.query, sourceId: 'another-account'}}), {code: 'invalid_argument'})
  await assert.rejects(request(allowed, {...input, connection: ref}), {code: 'stale_context'})
  assert.equal(calls.length, 1)
})

globalThis.extensionServiceProbe = async () => null

test('built-in services preserve the feed page without accepting unlisted queries, params or bodies', async t => {
  const calls = []
  t.mock.method(globalThis, 'extensionServiceProbe', async (...args) => {
    calls.push(args)
    return {status: 200, data: {}}
  })
  const route = 'bilibili.personalized-feed'
  const session = new PluginSession('app', {id: 'test.author'}, [{name: 'accounts.request', scope: {routes: [route]}}])
  const ref = session.handle('connection', {provider: 'bilibili', session: 'valid'})
  const payload = {route, connection: ref}
  for (const extra of [{query: {url: 'https://example.org/'}}, {params: {ps: 100}}, {body: {}}, {body: null}]) {
    await assert.rejects(request(session, {...payload, ...extra}), {code: 'permission_denied'})
  }
  await assert.rejects(request(session, {...payload, query: {page: 1.5}}), {code: 'invalid_argument'})
  await request(session, {...payload, query: {page: 5}})
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'extension_service')
  assert.equal(calls[0][1].page, 5)
  assert.equal(calls[0][1].session, 'valid')
})

test('remote reads whitelist route parameters and keep account identity and endpoint selection native', async t => {
  const calls = []
  t.mock.method(globalThis, 'extensionServiceProbe', async (command, input) => {
    calls.push([command, input])
    return {status: 200, data: {}}
  })
  const routes = ['cloud-songs', 'user-playlists', 'recent-songs', 'playlist-detail', 'song-detail', 'album-detail', 'artist-songs', 'similar-songs', 'search'].map(id => 'netease.' + id)
  const session = new PluginSession('app', {id: 'test.author'}, [{name: 'accounts.request', scope: {routes}}])
  const ref = session.handle('connection', connection)
  const read = (id, params, extra) =>
    ioHandlers['accounts.request'](session, {
      request: 'pending-call',
      args: [{route: 'netease.' + id, connection: ref, params, ...extra}],
      signal: new AbortController().signal
    })
  for (const [name, params, extra] of [
    ['user-playlists', {uid: 17}],
    ['recent-songs', {uid: 1, type: 0}],
    ['cloud-songs', {csrf_token: 'x'}],
    ['cloud-songs', {}, {query: {limit: 1}}],
    ['cloud-songs', {}, {body: {offset: 100}}],
    ['playlist-detail', {id: 1, n: 10000}],
    ['album-detail', {id: 1, url: 'https://test.invalid/'}],
    ['song-detail', {c: [{id: 1}], cookie: 'x'}],
    ['liked-songs', {}]
  ]) {
    await assert.rejects(read(name, params, extra), {code: 'permission_denied'})
  }
  for (const [id, params] of [
    ['cloud-songs', {limit: 201}],
    ['cloud-songs', {limit: 0}],
    ['cloud-songs', {offset: 100001}],
    ['artist-songs', {id: 1, order: 'random'}],
    ['playlist-detail', {}],
    ['playlist-detail', {id: -1}],
    ['playlist-detail', {id: Number.MAX_SAFE_INTEGER + 1}],
    ['playlist-detail', {id: '1e1'}],
    ['album-detail', {id: '../1'}],
    ['album-detail', {id: '1%2F2'}],
    ['recent-songs', {type: 2}],
    ['similar-songs', {songid: 2, limit: 51}],
    ['search', {type: 1, s: ' '}],
    ['search', {s: 'hi'}],
    ['search', {type: 1002, s: 'me'}],
    ['search', {type: 1, s: 'a\nb'}],
    ['search', {type: 1, s: '界'.repeat(101)}],
    ['search', {type: 1, s: '歌', limit: 101}],
    ...[[], [null], [{id: 0}], [{id: -1}], [{id: '1'}], [{id: 0.1}], [{id: 1, uid: 7}], '[]', Array(201).fill({id: 5})].map(c => ['song-detail', {c}])
  ]) {
    await assert.rejects(read(id, params), {code: 'invalid_argument'})
  }
  await assert.rejects(read('cloud-songs', {}, {connection: undefined}), {code: 'auth_required'})
  await assert.rejects(read('cloud-songs', {}, {connection: session.handle('connection', {provider: 'bilibili'})}), {code: 'auth_required'})
  assert.equal(calls.length, 0)
  await read('user-playlists')
  await read('cloud-songs', {limit: 200, offset: 100000})
  await read('song-detail', {c: Array(200).fill({id: 5})})
  await read('search', {s: '歌 & 🙂', type: 1})
  await read('album-detail', {id: '43'})
  assert.equal(calls.length, 5)
  for (const [command, input] of calls) {
    assert.equal(command, 'extension_service')
    assert.equal(input.request, 'pending-call')
    assert.equal(input.sourceId, 'account')
    assert.equal(input.credential, 'credential')
    assert.equal(input.params.uid, undefined)
    assert.equal(input.path, undefined)
  }
  assert.deepEqual(calls[0][1].params, {})
  assert.deepEqual(calls[1][1].params, {limit: 200, offset: 100000})
})

test('revocation wins over service replies and service errors', async t => {
  const route = 'netease.cloud-songs'
  const session = new PluginSession('app', {id: 'test.author'}, [{name: 'accounts.request', scope: {routes: [route]}}])
  let ref
  let failed = false
  t.mock.method(globalThis, 'extensionServiceProbe', async () => {
    session.release(ref)
    if (failed) throw new Error('upstream unavailable')
    return {status: 200, data: {}}
  })
  for (failed of [false, true]) {
    ref = session.handle('connection', connection)
    await assert.rejects(request(session, {route, connection: ref}), {code: 'stale_context'})
  }
})
