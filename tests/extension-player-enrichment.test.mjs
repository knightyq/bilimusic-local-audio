import assert from 'node:assert/strict'
import test from 'node:test'
import {buildPlayerFixture} from './fixtures/extension-player.mjs'
import {validateArgs} from '../packages/plugin-sdk/contract.mjs'

const {musicHandlers, playerSnapshot, PluginSession, rememberExternalSongs, issueEnrichment, applicationRoutes, chooseImportMatch} = await buildPlayerFixture()

async function fixture(complete) {
  const invokeCalls = []
  const events = []
  const player = {
    queue: [],
    progressSeconds: 0,
    durationSeconds: 0,
    playNext() {
      assert.fail('The SDK default queue action must append at the tail')
    },
    enqueue(tracks) {
      this.queue.push(...tracks)
    }
  }
  const track = {id: 'track-id', title: 'Source title', durationSeconds: 180, source: {bvid: 'BV1234567890', cid: 123}}
  const lyrics = {trackId: track.id, provider: 'netease', providerLyricId: '42'}
  globalThis.window = new EventTarget()
  window.addEventListener('bilimusic-lyrics-updated', event => events.push(event.detail))
  window.addEventListener('bilimusic-data-changed', () => events.push('library'))
  globalThis.extensionPlayerFixture = {
    player,
    invoke(name, input) {
      invokeCalls.push({name, input})
      if (name === 'account_session') return 'authorized-account'
      assert.equal(name, 'extension_enrich_track')
      return complete ? complete(player) : {track: {...track, title: 'Catalog title'}, lyrics, changed: true}
    }
  }
  const session = new PluginSession('test', {id: 'test.extension'}, [{name: 'player.queue.write'}, {name: 'metadata.write'}, {name: 'lyrics.write'}])
  const connection = session.handle('connection', {provider: 'netease'})
  const trackRef = session.handle('track', track, track.id)
  rememberExternalSongs(session, connection, 'netease', {dailySongs: [{id: 42, name: 'Catalog title', ar: [{name: 'Artist'}], al: {picUrl: 'http://p1.music.126.net/art.jpg'}}]}, applicationRoutes.get('netease.daily-songs').musicRecords)
  rememberExternalSongs(session, connection, 'netease', {songs: [{id: '42', title: 'Old title', artists: ['Artist']}]}, applicationRoutes.get('netease.legacy-daily').musicRecords)
  const proof = await issueEnrichment(session, track, {provider: 'netease', recordId: '42', connection}, {title: 'Catalog title', artists: ['Artist']})
  const enrichment = {track: trackRef, revision: proof.revision, evidence: proof.enrichmentEvidence, fields: ['metadata', 'lyrics']}
  const {queueRevision: revision} = playerSnapshot(session)
  const execute = (enrich = [enrichment]) =>
    musicHandlers['player.editQueue'](session, {
      args: [{revision, edit: {kind: 'add', tracks: [trackRef], enrich}}],
      context: {userInitiated: true},
      signal: new AbortController().signal
    })
  return {execute, invokeCalls, player, track, events, lyrics, session, enrichment}
}

test('adding a verified track uses its exact source metadata and dispatches the stored lyric selection', async () => {
  const env = await fixture()
  await env.execute()
  const write = env.invokeCalls.at(-1).input
  assert.equal(write.expectedAccountSession, 'authorized-account')
  assert.equal(write.expectedVersion, 'first')
  assert.equal(write.song.songId, '42')
  assert.equal(write.song.coverUrl, 'https://p1.music.126.net/art.jpg')
  assert.equal(env.player.queue[0].title, 'Catalog title')
  assert.deepEqual(env.events, [env.lyrics, 'library'])
})

test('a native metadata version conflict allows normal queue addition without replacing data', async () => {
  const env = await fixture(() => {
    throw {code: 'conflict'}
  })
  await env.execute()
  assert.deepEqual(env.player.queue, [env.track])
  assert.deepEqual(env.events, [])
})

test('a competing queue edit wins over pending asynchronous enrichment', async () => {
  const env = await fixture(player => {
    player.queue.push({id: 'different'})
    throw {code: 'conflict'}
  })
  await assert.rejects(env.execute(), {code: 'conflict'})
  assert.deepEqual(env.player.queue, [{id: 'different'}])
})

test('forged enrichment proofs and unrelated tracks cannot use the queue to write data', async () => {
  const env = await fixture()
  const other = env.session.handle('track', {...env.track, id: 'different'})
  await assert.rejects(env.execute([env.enrichment, {...env.enrichment, evidence: 'forged'}]), {code: 'stale_context'})
  await assert.rejects(env.execute([env.enrichment, {...env.enrichment, track: other}]), {code: 'invalid_argument'})
  assert.deepEqual(env.invokeCalls, [])
  assert.deepEqual(env.player.queue, [])
})

test('the SDK default add still appends to the end of an existing queue', async () => {
  const env = await fixture()
  env.player.queue.push({id: 'current'}, {id: 'existing-tail'})
  env.player.current = {...env.track, id: 'current'}
  const {queueRevision} = playerSnapshot(env.session)
  await musicHandlers['player.editQueue'](env.session, {
    args: [{revision: queueRevision, edit: {kind: 'add', tracks: [env.session.handle('track', env.track, env.track.id)]}}],
    context: {userInitiated: true},
    signal: new AbortController().signal
  })
  assert.deepEqual(
    env.player.queue.map(track => track.id),
    ['current', 'existing-tail', env.track.id]
  )
})

test('SDK and host accept the same resolved list at the legacy playback and queue limits', async () => {
  const {session, player, track} = await fixture()
  session.grants.push({name: 'player.control', scope: {actions: ['play']}})
  const tracks = Array.from({length: 2000}, (_, index) => session.handle('track', {...track, id: `track-${index}`}))
  const played = []
  player.playFromList = (items, id) => played.push([items.length, id])
  const call = async (method, action) => {
    const args = [action]
    validateArgs(method, args)
    return musicHandlers[method](session, {args, context: {userInitiated: true}, signal: new AbortController().signal})
  }
  await call('player.run', {kind: 'play', tracks, startAt: 1999})
  assert.deepEqual(played, [[2000, 'track-1999']])
  await call('player.editQueue', {revision: playerSnapshot(session).queueRevision, edit: {kind: 'add', tracks}})
  assert.equal(player.queue.length, 2000)
  await assert.rejects(call('player.run', {kind: 'play', tracks: tracks.concat(tracks[0])}), {code: 'invalid_argument'})
  assert.equal(played.length, 1)
})

test('SDK and host preserve all 48 credited artists when matching external music', async () => {
  const session = new PluginSession('test', {id: 'test.extension'}, [{name: 'catalog.search', scope: {kinds: ['video'], providers: ['bilibili']}}])
  const artists = Array.from({length: 48}, (_, index) => `Artist ${index}`)
  let received
  globalThis.extensionPlayerFixture = {
    uploaderAffinities: new Map(),
    findImportCandidates(song) {
      received = song.artists
      return []
    }
  }
  const args = [{title: '合唱', artists}]
  validateArgs('catalog.matchExternal', args)
  const result = await musicHandlers['catalog.matchExternal'](session, {args})
  assert.equal(result.decision, 'missing')
  assert.deepEqual(received, artists)
  assert.throws(() => validateArgs('catalog.matchExternal', [{title: '合唱', artists: [...artists, 'extra']}]), {code: 'invalid_argument'})
})

test('legacy queue operations page handles lazily and validate every entry before changing order', async () => {
  const {session, player, track} = await fixture()
  player.queue = Array.from({length: 3000}, (_, id) => ({...track, id: String(id)}))
  const read = cursor => musicHandlers['player.getQueue'](session, {args: [cursor]})
  const first = read()
  assert.equal(first.items.length, 50)
  const ids = first.items.map(item => item.entryId)
  let next = first.next
  while (ids.length < 501) {
    const page = read(next)
    ids.push(...page.items.map(item => item.entryId))
    next = page.next
  }
  const edit = (revision, kind, entryIds) => {
    const args = [{revision, edit: {kind, entryIds}}]
    validateArgs('player.editQueue', args)
    return musicHandlers['player.editQueue'](session, {args, context: {userInitiated: true}, signal: new AbortController().signal})
  }
  player.queue = player.queue.slice(0, ids.length)
  const current = read().revision
  await assert.rejects(edit(first.revision, 'reorder', ids), {code: 'conflict'})
  await assert.rejects(edit(current, 'reorder', [...ids.slice(1), ids[1]]), {code: 'invalid_argument'})
  assert.equal(player.queue[0].id, '0')
  const revision = await edit(current, 'reorder', ids.reverse())
  assert.equal(player.queue[0].id, String(ids.length - 1))
  let removed
  player.removeQueueRows = rows => {
    removed = rows
  }
  await edit(revision, 'remove', ids)
  assert.deepEqual(
    removed,
    player.queue.map(item => item.id)
  )
})

test('verified source evidence includes every credited artist up to the SDK limit', async () => {
  const {session, track} = await fixture()
  const connection = session.handle('connection', {provider: 'netease'})
  const artists = Array.from({length: 48}, (_, index) => 'Artist ' + index)
  rememberExternalSongs(session, connection, 'netease', {dailySongs: [{id: 43, name: '合唱', ar: artists}]}, applicationRoutes.get('netease.daily-songs').musicRecords)
  const origin = {provider: 'netease', recordId: '43', connection}
  assert.ok((await issueEnrichment(session, track, origin, {title: '合唱', artists})).enrichmentEvidence)
  assert.deepEqual(await issueEnrichment(session, track, origin, {title: '合唱', artists: artists.slice(0, 24)}), {})
})

test('catalog.matchExternal uses comments and local uploader affinity in the choice and reported score', async () => {
  const session = new PluginSession('test', {id: 'test.extension'}, [{name: 'catalog.search', scope: {kinds: ['video'], providers: ['bilibili']}}])
  const song = {title: '再遇见', artists: ['苏打绿'], durationMs: 277_000}
  const choices = [
    {bvid: 'BV1234567891', uploaderId: 1, commentCount: 0},
    {bvid: 'BV1234567892', uploaderId: 2, commentCount: 900},
    {bvid: 'BV1234567893', uploaderId: 3, commentCount: 500}
  ].map(({bvid, uploaderId, commentCount}) => {
    const title = '苏打绿《再遇见》'
    return {
      track: {id: bvid, title, artist: '苏打绿', durationSeconds: 277, source: {bvid, cid: 123, uploaderId}},
      evidence: {bvid, cid: 123, title, partCount: 1, detailsVerified: true, durationSeconds: 277, playCount: 10_000, commentCount, uploaderId}
    }
  })
  const match = uploaderAffinities => {
    globalThis.extensionPlayerFixture = {
      uploaderAffinities,
      findImportCandidates(source, signal, manualKeyword, options) {
        assert.equal(signal, session.signal)
        return [chooseImportMatch(source, choices, options)]
      }
    }
    return musicHandlers['catalog.matchExternal'](session, {args: [song]})
  }
  const comments = await match(new Map())
  assert.equal(comments.candidates[0].track.source.videoId, choices[1].track.id)
  assert.ok(comments.candidates[0].evidence.includes('互动热度高'))
  const preferred = await match(new Map([['id:3', 20]]))
  assert.equal(preferred.decision, 'matched')
  assert.equal(preferred.chosen, preferred.candidates[0].track.ref)
  assert.equal(preferred.candidates[0].track.source.videoId, choices[2].track.id)
  assert.ok(preferred.candidates[0].evidence.includes('互动热度高'))
  assert.ok(preferred.candidates[0].evidence.includes('偏好 UP 主'))
  assert.ok(preferred.candidates[0].score > comments.candidates[0].score)
})

test('catalog.resolve accepts the same bare IDs and Bilibili link shapes', async () => {
  const session = new PluginSession('test', {id: 'test.extension'}, [{name: 'catalog.search', scope: {kinds: ['video'], providers: ['bilibili']}}])
  const detail = {
    bvid: 'BV1234567890',
    title: '视频',
    parts: [
      {cid: 1, page: 1, title: '分P一', durationSeconds: 60, coverUrl: 'https://example.org/a.jpg'},
      {cid: 2, page: 2, title: '分P二', durationSeconds: 60, coverUrl: 'https://example.org/b.jpg'}
    ]
  }
  globalThis.extensionPlayerFixture = {detail}
  const resolve = url => musicHandlers['catalog.resolve'](session, {args: [{url}], context: {}, signal: new AbortController().signal})
  for (const url of ['BV1234567890', 'https://www.bilibili.com/video/BV1234567890', 'm.bilibili.com/video/BV1234567890/', 'https://bilibili.com/video/BV1234567890/?p=2']) {
    const result = await resolve(url)
    assert.equal(result.tracks.length, url.endsWith('p=2') ? 1 : 2, url)
    assert.equal(result.tracks[0].source.videoId, 'BV1234567890', url)
  }
  for (const url of ['BV123456789', 'https://bilibili.com/video/BV1234567890 extra', '//bilibili.com/video/BV1234567890', 'https://evil.test/bilibili.com/video/BV1234567890', 'HTTPS://bilibili.com/video/BV1234567890']) await assert.rejects(resolve(url), {code: 'invalid_argument'}, url)
})

test('cloud, playlist, and listening history evidence uses only the declared record ID and the issuing connection', async () => {
  const session = new PluginSession('app', {id: 'test.author'}, [])
  const ref = session.handle('connection', {provider: 'netease'})
  const other = session.handle('connection', {provider: 'netease'})
  const track = {id: 'video'}
  const song = {id: 42, name: 'Source', ar: [{name: 'Band'}], al: {name: 'Album'}, dt: 190000}
  const issue = (recordId, connection = ref) => issueEnrichment(session, track, {provider: 'netease', connection, recordId}, {title: 'Source', artists: ['Band']})
  for (const [route, data, id] of [
    ['cloud-songs', {data: [{id: 1, songId: 2, simpleSong: song}]}, '42'],
    ['cloud-songs', {data: [{id: 1, songId: 43, songName: 'Source', artist: 'Band', album: 'Album'}]}, '43'],
    ['playlist-detail', {playlist: {tracks: [{...song, id: 44}]}}, '44'],
    ['recent-songs', {weekData: [], allData: [{song: {...song, id: 45}}]}, '45'],
    ['search', {result: {songs: [{...song, id: 46}]}}, '46'],
    ['cloud-songs', {data: [{simpleSong: {id: 47, name: 'Source', ar: [], al: {name: ' '}}, artist: 'Band', album: 'Album'}]}, '47'],
    ['cloud-songs', {data: [{simpleSong: {id: null, name: ' ', ar: [{name: ''}], artists: [{}], album: {name: ''}}, songId: 48, songName: 'Source', artist: 'Band', album: 'Album'}]}, '48'],
    ['cloud-songs', {data: [{simpleSong: {...song, id: 49}, songId: 3, artist: 'Other', album: 'Other'}]}, '49']
  ]) {
    rememberExternalSongs(session, ref, 'netease', data, applicationRoutes.get('netease.' + route).musicRecords)
    const proof = await issue(id)
    const entry = session.read('enrichment', proof.enrichmentEvidence)
    assert.equal(entry.song.songId, id)
    assert.equal(entry.song.album, 'Album')
    assert.deepEqual(entry.song.artists, ['Band'])
    assert.deepEqual(await issue(id, other), {})
  }
  assert.deepEqual(await issue('1'), {})
  assert.deepEqual(await issue('2'), {})
})
