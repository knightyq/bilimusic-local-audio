import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  '@tauri-apps/api/core': 'export const invoke = (...args) => globalThis.extensionLibraryFixture.invoke(...args)',
  '@tauri-apps/plugin-dialog': 'export const open = () => globalThis.extensionLibraryFixture.directory ?? null; export const ask = (...args) => globalThis.extensionLibraryFixture.ask(...args)',
  '../../services/accountScope': 'export const accountEpoch = () => 0',
  '../../services/desktopApi': `
    export const toTrackInput = track => track
    export const fromStoredTrack = track => track
    export const listPlaylists = async () => []
    export const listPlaylistTracks = async () => []
    export const getLinkedFolder = async () => null
    export const saveLibraryTrack = track => globalThis.extensionLibraryFixture.save(track)
    export const downloadTrack = track => globalThis.extensionLibraryFixture.download(track)
    export const listDownloads = () => globalThis.extensionLibraryFixture.downloads
    const unexpected = () => { throw new Error('Unexpected library service call') }
    export {
      unexpected as changeLinkedVideo, unexpected as checkHistoryDeletionScope,
      unexpected as createLinkedPlaylist,
      unexpected as getStoredLyrics, unexpected as getVideoParts,
      unexpected as listLibraryTracks, unexpected as listRecentTracks, unexpected as lyricMatchVersion,
      unexpected as removeDownloads, unexpected as removeHistoryRecords
    }
  `,
  '../player/playerStore': 'export const usePlayerStore = {getState: () => ({updateTrack() {}})}',
  './music': `
    export const artwork = () => undefined
    export const lyricLine = line => line
    export const trackInfo = (session, track) => ({ref: session.handle('track', track, track.id), title: track.title})
  `,
  './selection': 'export const resolveSelection = () => undefined',
  './externalEvidence': `
    export const issueTrackRevision = (session, kind, id, version) => session.handle(kind, {id,version})
    export const readTrackRevision = (session, kind, track, token) => {
      const revision = session.read(kind, token)
      if (revision.id !== track.id) throw Object.assign(new Error('wrong track'), {code: 'stale_context'})
      return revision.version
    }
    export const prepareEnrichment = () => undefined
  `
}

const {outputFiles} = await build({
  stdin: {
    contents: "export {libraryHandlers, playlistInfo} from './src/features/plugins/library'; export {PluginSession} from './src/features/plugins/context'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'extension-library-fixture',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const {libraryHandlers, playlistInfo, PluginSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

function fixture(grants, native) {
  const requests = []
  const prompts = []
  globalThis.window = new EventTarget()
  globalThis.extensionLibraryFixture = {
    ask(message) {
      prompts.push(message)
      return true
    },
    invoke(name, args) {
      requests.push({name, args})
      if (name === 'extension_focus_main') return
      if (name === 'extension_library_commit') return native(args)
      assert.fail(`Unexpected native call: ${name}`)
    }
  }
  const session = new PluginSession('local-instance', {id: 'author.library'}, grants)
  const track = {id: 'track-id', title: 'Source song', source: {bvid: 'BV1234567890', cid: 123}}
  const trackRef = session.handle('track', track)
  const metadataRevision = session.handle('metadataRevision', {id: track.id, version: 'previous'})
  const playlist = playlistInfo(session, {id: 'one', name: 'Evening', trackCount: 0})
  const call = actions =>
    libraryHandlers['library.commit'](session, {
      request: 'authorized-request',
      args: [{operationId: 'test-operation', actions}],
      context: {userInitiated: true},
      signal: new AbortController().signal
    })
  const actions = [
    {kind: 'track.metadata', track: trackRef, revision: metadataRevision, patch: {title: 'Edited title', artwork: null}},
    {kind: 'playlist.add', playlist: playlist.ref, revision: playlist.revision, tracks: [trackRef]}
  ]
  return {call, actions, requests, prompts, session, track}
}

test('a library batch confirms the actual targets and uses one native transaction for metadata and playlist', async () => {
  const permissions = [
    {name: 'metadata.write', scope: {fields: ['title', 'artwork']}},
    {name: 'library.write', scope: {actions: ['playlist.add'], targets: ['local']}}
  ]
  const env = fixture(permissions, ({request, operation, actions}) => {
    assert.equal(request, 'authorized-request')
    assert.equal(operation, 'test-operation')
    assert.deepEqual(actions[0], {kind: 'metadata', id: 'track-id', expected: 'previous', patch: {title: 'Edited title', artwork: null}})
    assert.deepEqual(actions[1].expected, {id: 'one', name: 'Evening', tracks: []})
    return {
      applied: [
        {track: env.track, revision: 'new-version'},
        {playlist: {id: 'one', name: 'Evening', trackCount: 1}, ids: ['track-id']}
      ]
    }
  })
  const result = await env.call(env.actions)
  assert.match(env.prompts[0], /Source song、Evening/)
  assert.deepEqual(
    env.requests.map(item => item.name),
    ['extension_focus_main', 'extension_library_commit']
  )
  assert.deepEqual(
    result.applied.map(item => item.index),
    [0, 1]
  )
  assert.ok(result.applied.every(item => item.ref && item.revision))
  assert.deepEqual(await env.call(env.actions), result)
  assert.equal(env.prompts.length, 1)
})

test('a narrower metadata grant rejects all planned actions before the confirmation or native write', async () => {
  const env = fixture([{name: 'metadata.write', scope: {fields: ['title']}}, {name: 'library.write'}], () => assert.fail('transaction must never start'))
  assert.deepEqual((await env.call(env.actions)).rejected, [
    {index: 0, code: 'permission_denied'},
    {index: 1, code: 'cancelled'}
  ])
  assert.deepEqual(env.requests, [])
  assert.deepEqual(env.prompts, [])
})

test('a failure from the native transaction reports the failing index and no applied rows', async () => {
  const env = fixture([{name: 'metadata.write'}, {name: 'library.write'}], () => ({failure: {index: 1, code: 'conflict'}}))
  const result = await env.call(env.actions)
  assert.deepEqual(result.applied, [])
  assert.deepEqual(result.rejected, [
    {index: 0, code: 'cancelled'},
    {index: 1, code: 'conflict'}
  ])
})

test('a download batch accepts 200 tracks and checks cancellation and revocation before writing each file', async () => {
  const grants = [{name: 'downloads.request'}]
  const {session, track} = fixture(grants)
  const env = globalThis.extensionLibraryFixture
  env.directory = 'example'
  env.downloads = []
  env.save = item => item
  env.download = item => env.downloads.push({trackId: item.id, id: item.id})
  const tracks = Array.from({length: 200}, (_, index) => session.handle('track', {...track, id: String(index)}))
  const controller = new AbortController()
  const run = refs => libraryHandlers['downloads.request'](session, {args: [{target: {tracks: refs}}], request: 'test', context: {userInitiated: true}, signal: controller.signal})
  await assert.rejects(run([...tracks, tracks[0]]), {code: 'invalid_argument'})
  assert.equal((await run(tracks)).items.length, 200)
  env.save = item => {
    grants.pop()
    return item
  }
  await assert.rejects(run(tracks), {code: 'permission_denied'})
  grants.push({name: 'downloads.request'})
  env.save = item => {
    controller.abort()
    return item
  }
  await assert.rejects(run(tracks), {code: 'cancelled'})
  assert.equal(env.downloads.length, 200)
  session.stop()
})
