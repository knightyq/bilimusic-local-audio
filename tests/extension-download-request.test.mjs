import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = async () => null',
  '../../services/desktopApi': 'export const listPlaylists = null; export const listPlaylistTracks = null',
  './music': "export const queueNextFromWorkspace = () => null; export const musicHandlers = {'catalog.resolve': (...args) => globalThis.testPluginDownload.resolve(...args)}",
  './library': "export const playlistInfo = null; export const pluginPlaylistTracks = null; export const libraryHandlers = {'downloads.request': (...args) => globalThis.testPluginDownload.download(...args)}",
  './context': `
    export const artworkScope = null
    export const failure = (code, message) => { throw Object.assign(new Error(message), {code}) }
    export const requireAction = call => { if (!call.context.userInitiated) failure('permission_denied', 'Requires activation') }
    export const checkCall = call => { if (call.signal.aborted) failure('cancelled', 'Cancelled') }
    export const record = value => value
    export const string = value => value
    export const list = value => value
    export const integer = value => value
    export const confirm = null
    export const page = null
  `
}
const {outputFiles} = await build({
  entryPoints: ['src/features/plugins/workspace.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'extension-download-request-fixture',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const {createApplicationHandlers, useExtensionTools} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const tick = () => new Promise(resolve => setImmediate(resolve))

test('SDK video download resolves a source and passes only the user-selected parts to the shared download handler', async () => {
  const entries = [
    {ref: 'p1', title: '第一段'},
    {ref: 'p2', title: '第二段'}
  ]
  const video = {provider: 'bilibili', videoId: 'BV1uU3v62ENe'}
  const calls = []
  const session = {check() {}, onStop: () => () => {}, manifest: {id: 'author.test'}}
  const call = {request: 'request', signal: new AbortController().signal, context: {userInitiated: true}, args: [{target: {video}}]}
  const handlers = createApplicationHandlers({})
  globalThis.testPluginDownload = {
    resolve(owner, request) {
      assert.equal(owner, session)
      assert.deepEqual(request.args, [{source: video}])
      return {tracks: entries}
    },
    download(owner, request) {
      assert.equal(owner, session)
      assert.equal(request.signal, call.signal)
      calls.push(request.args)
      return {items: ['download-handle'], unavailable: []}
    }
  }
  try {
    await assert.rejects(handlers['downloads.request'](session, {...call, context: {userInitiated: false}}), {code: 'permission_denied'})
    const response = handlers['downloads.request'](session, call)
    await tick()
    const prompt = useExtensionTools.getState().prompt
    assert.equal(prompt.title, '选择要下载的分 P')
    assert.deepEqual(
      prompt.options.items.map(item => item.label),
      ['全部分 P', '第一段', '第二段']
    )
    assert.deepEqual(calls, [])
    prompt.finish('p2')
    assert.deepEqual(await response, {items: ['download-handle'], unavailable: []})
    assert.deepEqual(calls, [[{target: {tracks: ['p2']}}]])

    const cancelled = handlers['downloads.request'](session, call)
    await tick()
    useExtensionTools.getState().prompt.finish(null)
    await assert.rejects(cancelled, {code: 'user_cancelled'})
    assert.equal(calls.length, 1)
  } finally {
    delete globalThis.testPluginDownload
  }
})
