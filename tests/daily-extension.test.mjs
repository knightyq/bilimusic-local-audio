import test from 'node:test'
import assert from 'node:assert/strict'
import {buildProject} from '../packages/plugin-tools/dist/project.mjs'
import {readPluginArchive} from '../packages/plugin-tools/dist/archive.js'
import {coverThumbnailUrl, identity, mergeBindings, parseSongs, recommendationDay, recommendationDays} from '../plugins/desktop/bilimusic.daily/code/daily.mjs'

const packaged = await buildProject('plugins/desktop/bilimusic.daily', {write: false})
const {manifest, files} = readPluginArchive(packaged.bytes)
const sdkUrl = new URL('../packages/plugin-sdk/sdk.mjs', import.meta.url).href
const pluginSource = files.get(manifest.entry).toString().replaceAll('"@bilimusic/plugin-sdk"', JSON.stringify(sdkUrl))
const {activate} = await import('data:text/javascript;base64,' + Buffer.from(pluginSource).toString('base64'))

const row = {id: 123, name: ' 一首歌 ', ar: [{name: '歌手'}], al: {name: '专辑'}, dt: 240000}
const expected = {id: '123', title: '一首歌', artists: ['歌手'], album: '专辑', durationMs: 240000}

test('daily extension changes dates at 06:00 in Shanghai regardless of system timezone', () => {
  assert.equal(recommendationDay(Date.parse('2026-11-28T21:59:59.999Z')), '2026-11-28')
  assert.equal(recommendationDay(Date.parse('2026-11-28T22:00:00.000Z')), '2026-11-29')
})

test('catalog response aliases have identical song IDs and deduplication', () => {
  for (const wrap of [rows => ({data: {dailySongs: rows}}), rows => ({data: {recommend: rows}}), rows => ({recommend: rows}), rows => ({dailySongs: rows})]) {
    assert.deepEqual(parseSongs(wrap([null, row, row, {id: 'bad'}])), [expected])
  }
  assert.deepEqual(identity(expected), {title: expected.title, artists: expected.artists, album: expected.album, durationMs: expected.durationMs})
  assert.deepEqual(parseSongs({recommend: []}), [])
  assert.throws(() => parseSongs({data: {unrelated: []}}))
})

test('previous manual binding wins when merging a new daily snapshot', () => {
  assert.deepEqual(mergeBindings([expected], {'123': {bvid: 'BV1example01', cid: 123, matchMode: 'manual'}}), [{...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'}])
})

function setup({protocols, legacy = null, upstream = {recommend: [row]}, catalog, player, library, referenceArtwork, capabilities = {}, accounts = [{provider: 'netease', ref: 'local-connection', state: 'connected', label: 'Fixture'}], preferred} = {}) {
  const storage = new Map()
  const stores = new Map([[accounts[0].ref, storage]])
  const storageFor = input => {
    const ref = input?.partition?.connection
    if (!stores.has(ref)) stores.set(ref, new Map())
    return stores.get(ref)
  }
  let version = 0
  const requests = []
  let handlers, open, browse, standard, opened
  const sdk = {
    accounts: {
      list: async () => accounts,
      connect: async () => accounts[0],
      async request({route, connection, query}) {
        requests.push({route, query})
        if (query?.selectionOnly) return {status: 200, data: {selected: connection === preferred}}
        const data = typeof legacy === 'function' ? legacy(query?.day) : legacy
        return {status: 200, data: route === 'netease.legacy-daily' ? data : upstream}
      }
    },
    extensions: {
      provide(_, handler) {
        browse = handler
      }
    },
    commands: {
      bind(_, handler) {
        open = handler
      }
    },
    views: {
      on() {},
      post() {},
      referenceArtwork,
      async open(id, state) {
        opened = {id, state}
        return 'page'
      },
      handle(_id, value) {
        if (_id === 'recommendations') standard = value
        else handlers = value
      }
    },
    host: {getInfo: async () => ({capabilities, protocols})},
    catalog,
    player,
    library,
    storage: {
      async get(keys, input) {
        return keys.map(key => storageFor(input).get(key)).filter(Boolean)
      },
      async commit(input) {
        const partition = storageFor(input)
        for (const [key, expected] of Object.entries(input.expected || {})) {
          if (expected !== (partition.get(key)?.revision ?? null)) throw Object.assign(new Error('conflict'), {code: 'conflict'})
        }
        const revision = String(++version)
        for (const [key, value] of Object.entries(input.set || {})) partition.set(key, {key, revision, value})
        for (const key of input.delete ?? []) partition.delete(key)
      }
    }
  }
  activate(sdk)
  return {handlers, requests, storage, stores, open, browse, standard, page: () => opened}
}

test('album cover references normalize the CDN URL and can be requested after permission is granted', async () => {
  const requests = []
  let granted = false
  const {handlers} = setup({
    upstream: {
      recommend: [
        {...row, al: {...row.al, picUrl: 'http://p2.music.126.net/art==/42.jpg?param=50y50'}},
        {...row, id: 124, album: {picUrl: '//p2.music.126.net/art==/42.jpg'}},
        {...row, id: 125, al: {...row.al, picUrl: 'https://p2.music.126.net.example.com/42.jpg'}}
      ]
    },
    referenceArtwork: async ({url}) => {
      requests.push(url)
      if (!granted) throw Object.assign(new Error('denied'), {code: 'permission_denied'})
      return 'artwork-ref'
    }
  })
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  assert.deepEqual(await handlers.cover('123', 'window'), [])
  granted = true
  const covers = await Promise.all([handlers.cover('123', 'window'), handlers.cover('124', 'window')])
  assert.deepEqual(covers, [['artwork-ref'], ['artwork-ref']])
  assert.deepEqual(await handlers.cover('125', 'window'), [])
  assert.deepEqual(requests, Array(3).fill('https://p2.music.126.net/art==/42.jpg?param=160y160'))
  assert.equal(coverThumbnailUrl('https://user@p2.music.126.net/art.jpg'), undefined)
  assert.equal(coverThumbnailUrl('https://p2.music.126.net:443/art.jpg'), undefined)
})

test('daily cover thumbnails parse the documented host and path grammar', () => {
  const thumb = name => `https://p1.music.126.net/${name}?param=160y160`
  assert.equal(coverThumbnailUrl('https://p1.music.126.net/art.jpg'), thumb('art.jpg'))
  assert.equal(coverThumbnailUrl('//p2.music.126.net/a/b=c-d.jpg'), 'https://p2.music.126.net/a/b=c-d.jpg?param=160y160')
  assert.equal(coverThumbnailUrl('HTTP://P3.MUSIC.126.NET/Art.JPEG?param=1'), 'https://P3.MUSIC.126.NET/Art.JPEG?param=160y160')
  assert.equal(coverThumbnailUrl('https://p4.music.126.net/x.webp#frag'), 'https://p4.music.126.net/x.webp?param=160y160')
  assert.equal(coverThumbnailUrl('https://p1.music.126.net/a.jpg?'), thumb('a.jpg'))
  for (const value of ['https://p5.music.126.net/art.jpg', 'https://p1.music.126.net/art.gif', 'https://p1.music.126.net/.jpg', 'https://p1.music.126.net/art.jpg?a b', 'ftp://p1.music.126.net/art.jpg', 'https:/p1.music.126.net/art.jpg', 'p1.music.126.net/art.jpg', undefined, null]) {
    assert.equal(coverThumbnailUrl(value), undefined, String(value))
  }
  const longName = `${'a'.repeat(100000)}.jpg`
  assert.equal(coverThumbnailUrl(`https://p1.music.126.net/${longName}`), thumb(longName))
  assert.equal(coverThumbnailUrl(`https://p1.music.126.net/${'a'.repeat(100000)}.gif`), undefined)
  assert.equal(coverThumbnailUrl(`https://p1.music.126.net/${'.'.repeat(100000)}.gif`), undefined)
})

test('the daily page receives the album reference before the video fallback without another video lookup', async () => {
  const track = {ref: 'video-ref', source: {videoId: 'BV1example01', partId: '123'}, title: '歌曲 MV', artwork: 'video-artwork-ref'}
  const {handlers} = setup({
    upstream: {recommend: [{...row, al: {picUrl: 'https://p1.music.126.net/art/42.jpg'}}]},
    referenceArtwork: async () => 'album-artwork-ref',
    catalog: {
      resolve: async () => assert.fail('cover needs no extra video lookup'),
      matchExternal: async () => ({decision: 'matched', chosen: track.ref, candidates: [{track}]})
    }
  })
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  assert.deepEqual(await handlers.cover('123', 'window'), ['album-artwork-ref'])
  await handlers.match({id: '123'}, 'window')
  assert.deepEqual(await handlers.cover('123', 'window'), ['album-artwork-ref', track.artwork])
})

test('an old account cannot issue a thumbnail reference after the source changes', async () => {
  const accounts = ['first', 'second'].map(ref => ({provider: 'netease', ref, label: ref, state: 'connected'}))
  const pending = Promise.withResolvers()
  let requestSignal
  const {handlers} = setup({
    accounts,
    upstream: {recommend: [{...row, al: {picUrl: 'https://p1.music.126.net/art/42.jpg'}}]},
    referenceArtwork: (_input, {signal}) => {
      requestSignal = signal
      return pending.promise
    }
  })
  await handlers.sources()
  await handlers.load({connection: 'first'}, 'window')
  const cover = handlers.cover('123', 'window')
  await handlers.load({connection: 'second'}, 'window')
  assert.equal(requestSignal.aborted, true)
  pending.resolve('obsolete-artwork')
  assert.deepEqual(await cover, [])
})

test('legacy daily snapshot is imported once with its existing manual video', async () => {
  const legacy = {day: recommendationDay(), fetchedAt: 100, songs: [{...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'}]}
  const {handlers, requests, storage} = setup({legacy})
  await handlers.sources()
  const first = await handlers.load({connection: 'local-connection'}, 'window1')
  const second = await handlers.load({connection: 'local-connection'}, 'window2')
  assert.equal(first.items[0].bvid, legacy.songs[0].bvid)
  assert.deepEqual(second, first)
  assert.deepEqual(
    requests.filter(request => !request.query.selectionOnly).map(request => request.query.day),
    recommendationDays().reverse()
  )
  assert.equal(storage.get('manual-and-recent').value['123'].matchMode, 'manual')
})

test('manual replacement keeps paging and auditions separate from saving the chosen part', async () => {
  const first = {candidate: 'video-a', title: '完整现场', uploader: '示例 UP', durationMs: 540_000, playCount: 128_000, artwork: 'cover-a'}
  const second = {candidate: 'video-b', title: '另一首', uploader: '', durationMs: 180_000}
  const tracks = [
    {ref: 'first-part', title: '第一首', durationMs: 180_000, source: {videoId: 'BV1example01', partId: '123'}},
    {ref: 'chosen-part', title: '第二首', durationMs: 360_000, source: {videoId: 'BV1example01', partId: '456'}}
  ]
  const queries = []
  const played = []
  const {handlers, storage} = setup({
    catalog: {
      async search(input) {
        queries.push(input)
        return input.cursor ? {items: [first, second]} : {items: [first], next: '2'}
      },
      async resolve({candidate}) {
        return {tracks: candidate === first.candidate ? tracks : tracks.slice(0, 1)}
      }
    },
    player: {
      async run(action) {
        played.push(action)
      }
    }
  })
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  const context = {id: '123', operation: 1}
  assert.deepEqual(await handlers.search({...context, query: ' 一首歌 歌手 '}, 'window'), {items: [first], next: '2'})
  const more = await handlers.search({...context, cursor: '2', query: '不影响翻页'}, 'window')
  assert.deepEqual(
    more.items.map(row => row.candidate),
    [second.candidate]
  )
  assert.deepEqual(
    queries.map(({query, cursor}) => [query, cursor]),
    [
      ['一首歌 歌手', undefined],
      ['一首歌 歌手', '2']
    ]
  )
  await assert.rejects(handlers.parts({...context, candidate: 'unseen'}, 'window'), /候选视频已失效/)
  const parts = await handlers.parts({...context, candidate: first.candidate}, 'window')
  assert.deepEqual(
    parts.map(({ref, selected}) => [ref, selected]),
    [
      ['first-part', false],
      ['chosen-part', false]
    ]
  )
  await handlers.preview({...context, ref: parts[0].ref}, 'window')
  assert.deepEqual(played, [{kind: 'play', tracks: ['first-part']}])
  const single = await handlers.parts({...context, candidate: second.candidate, preview: true}, 'window')
  assert.equal(single[0].ref, 'first-part')
  assert.equal(played.length, 2, 'the request that resolves one part can audition from the same user gesture')
  await handlers.parts({...context, candidate: first.candidate}, 'window')
  assert.equal(storage.get('manual-and-recent'), undefined)
  const saved = await handlers.bind({...context, ref: parts[1].ref}, 'window')
  assert.deepEqual(saved, {title: '第二首', bvid: 'BV1example01', cid: 456})
  assert.equal(storage.get('manual-and-recent').value['123'].matchMode, 'manual')
  assert.equal(storage.get('manual-and-recent').value['123'].cid, 456)
  handlers.closeReplacement(context, 'window')
  await assert.rejects(handlers.preview({...context, ref: parts[0].ref}, 'window'), /搜索结果已失效/)
  assert.equal(await handlers.play({id: '123'}, 'window'), 1)
  assert.deepEqual(played.at(-1), {kind: 'play', tracks: ['chosen-part'], startAt: 0, enrich: []})
})

test('daily imports the previous week atomically, protects its manual picks and retains the most recent day offline', async () => {
  const [today, yesterday, earlier, ...old] = recommendationDays()
  const manual = {bvid: 'BV1example01', cid: 123, matchMode: 'manual'}
  const automatic = {bvid: 'BV2example02', cid: 456, matchMode: 'automatic'}
  const snapshots = new Map([
    [yesterday, {day: yesterday, fetchedAt: 200, songs: [{...expected, ...automatic}]}],
    [earlier, {day: earlier, fetchedAt: 100, songs: [{...expected, ...manual}]}],
    [old.at(-1), {day: old.at(-1), fetchedAt: 10, songs: [{...expected, id: '124'}]}]
  ])
  const {handlers, requests, storage} = setup({legacy: day => snapshots.get(day), upstream: null})
  await handlers.sources()
  const offline = await handlers.load({connection: 'local-connection'}, 'window')
  assert.equal(offline.day, yesterday)
  assert.equal(offline.status, 'stale')
  assert.equal(offline.items[0].bvid, manual.bvid)
  assert.deepEqual(
    storage.get('daily-history-v1').value.map(item => item.day),
    [old.at(-1), earlier]
  )
  assert.equal(storage.get('daily-history-v1').revision, storage.get('manual-and-recent').revision)
  assert.equal(storage.get('daily-history-v1').revision, storage.get('daily').revision)
  await handlers.load({connection: 'local-connection'}, 'second-window')
  assert.deepEqual(
    requests.filter(request => request.route === 'netease.legacy-daily' && !request.query.selectionOnly).map(request => request.query.day),
    recommendationDays(today).reverse()
  )
})

test('daily selects the former preferred account, then remembers an explicit change in its connection partition', async () => {
  const accounts = ['one', 'two'].map(ref => ({provider: 'netease', ref, label: ref, state: 'connected'}))
  const {handlers, stores} = setup({accounts, preferred: 'two'})
  assert.equal((await handlers.sources()).find(row => row.preferred).ref, 'two')
  await handlers.select({connection: 'one'})
  assert.equal((await handlers.sources()).find(row => row.preferred).ref, 'one')
  assert.ok(stores.get('one').get('source-selection-v1').value.selectedAt > 1)
  assert.equal(stores.get('two').get('source-selection-v1'), undefined)
})

test('renaming, clearing and removing a source stays within the daily plugin and does not reimport cleared data', async () => {
  const legacy = {day: recommendationDay(), fetchedAt: 100, songs: [{...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'}]}
  const {handlers, storage} = setup({legacy})
  const connection = 'local-connection'
  await handlers.sources()
  await handlers.load({connection}, 'window')
  assert.equal((await handlers.manageSource({connection, action: 'rename', label: '主账号'}))[0].label, '主账号')
  await handlers.manageSource({connection, action: 'clear'})
  assert.equal(storage.get('daily'), undefined)
  assert.equal(storage.get('manual-and-recent'), undefined)
  assert.equal((await handlers.load({connection}, 'window')).items[0].bvid, undefined)
  assert.deepEqual(await handlers.manageSource({connection, action: 'remove'}), [])
  assert.deepEqual(await handlers.sources(), [])
  assert.equal((await handlers.connect())[0].label, 'Fixture')
  assert.equal(storage.get('source-selection-v1').value.removed, false)
})

test('empty upstream list requires confirmation and retains the saved recommendation meanwhile', async () => {
  const old = {day: recommendationDay(), fetchedAt: 100, songs: [expected]}
  const {handlers, storage} = setup({legacy: old, upstream: {recommend: []}})
  const options = {connection: 'local-connection'}
  await handlers.sources()
  await handlers.load(options, 'window')
  const dialog = await handlers.load({...options, force: true}, 'window')
  assert.equal(dialog.status, 'confirm_empty')
  assert.deepEqual(storage.get('daily').value.songs, [expected])
  const accepted = await handlers.load({...options, force: true, confirmEmpty: true}, 'window')
  assert.equal(accepted.status, 'empty')
  assert.deepEqual(storage.get('daily').value.songs, [])
})

test('daily batch play, queue and playlist use restored video bindings before any manual rematching', async () => {
  const first = {...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'}
  const duplicate = {...first, id: '124', title: '同一个视频'}
  const unmatched = {...expected, id: '125', title: '未匹配的歌曲'}
  const missing = {...first, id: '126', bvid: 'BV2example02'}
  const legacy = {day: recommendationDay(), fetchedAt: 100, songs: [first, duplicate, unmatched, missing]}
  const track = {ref: 'saved-track', title: '已保存的视频', source: {videoId: first.bvid, partId: '123'}}
  const resolved = []
  const actions = []
  const catalog = {
    async resolve({source}) {
      resolved.push(source.videoId)
      if (source.videoId === missing.bvid) throw Object.assign(new Error('missing'), {code: 'not_found'})
      assert.equal(source.partId, '123')
      return {tracks: [track]}
    },
    matchExternal: async (_song, options) => {
      assert.equal(options.candidate, track.ref)
      return {}
    }
  }
  const player = {
    run: async input => actions.push(input),
    getState: async () => ({queueRevision: 'queue-revision'}),
    editQueue: async input => actions.push(input)
  }
  const library = {
    choosePlaylist: async () => ({ref: 'playlist-ref', revision: 'playlist-revision'}),
    commit: async input => {
      actions.push(input.actions[0])
      return {applied: [{index: 0}], rejected: []}
    }
  }
  const {handlers} = setup({legacy, catalog, player, library})
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  assert.deepEqual(resolved, [])
  assert.equal(await handlers.play(null, 'window'), 1)
  assert.equal(await handlers.queue(null, 'window'), 1)
  assert.equal(await handlers.playlist(null, 'window'), 1)
  assert.deepEqual(resolved, [first.bvid, missing.bvid, missing.bvid, missing.bvid])
  assert.deepEqual(actions, [
    {kind: 'play', tracks: ['saved-track'], enrich: []},
    {revision: 'queue-revision', edit: {kind: 'add', tracks: ['saved-track']}},
    {kind: 'playlist.add', playlist: 'playlist-ref', revision: 'playlist-revision', tracks: ['saved-track']}
  ])
})

test('background matching advances one pending song at a time, preserves saved matches and honors retry windows', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-11-29T04:00:00Z')})
  const legacy = {
    day: recommendationDay(),
    fetchedAt: 100,
    songs: [
      {...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'},
      {...expected, id: '124', title: '待匹配'}
    ]
  }
  const requested = []
  const retryAtMs = Date.now() + 120_000
  const track = {ref: 'result', title: '匹配成功', source: {videoId: 'BV2example02', partId: '456'}}
  const catalog = {
    async matchExternal(song) {
      requested.push(song.title)
      if (requested.length === 1) throw Object.assign(new Error('limited'), {code: 'rate_limited', retryAtMs})
      return {decision: 'matched', chosen: track.ref, candidates: [{track}]}
    }
  }
  const {handlers, storage} = setup({legacy, catalog})
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  assert.deepEqual(await handlers.matchNext(null, 'window'), {more: true, retryAt: retryAtMs})
  assert.deepEqual(await handlers.matchNext(null, 'window'), {more: true, retryAt: retryAtMs})
  assert.deepEqual(requested, ['待匹配'])
  t.mock.timers.tick(120_000)
  assert.deepEqual(await handlers.matchNext(null, 'window'), {more: true, id: '124', title: track.title, matched: true})
  assert.deepEqual(await handlers.matchNext(null, 'window'), {more: false})
  assert.deepEqual(requested, ['待匹配', '待匹配'])
  assert.equal(storage.get('manual-and-recent').value['123'].matchMode, 'manual')
  assert.equal(storage.get('manual-and-recent').value['124'].matchMode, 'automatic')
})

test('daily actions obtain a fresh enrichment proof after the old one expires', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-11-29T04:00:00Z')})
  const legacy = {day: recommendationDay(), fetchedAt: 100, songs: [{...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'}]}
  const track = {ref: 'saved-track', source: {videoId: 'BV1example01', partId: '123'}}
  const actions = []
  const catalog = {
    resolve: async () => ({tracks: [track]}),
    matchExternal: async (song, options) => {
      assert.deepEqual(song, identity(expected))
      assert.equal(options.candidate, track.ref)
      return {enrichmentEvidence: `${Date.now()}`, revision: 'stored-revision'}
    }
  }
  const player = {run: async input => actions.push(input.enrich[0])}
  const library = {
    choosePlaylist: async () => ({ref: 'playlist-ref', revision: 'playlist-revision'}),
    commit: async input => {
      actions.push(input.actions[0])
      return {applied: [{index: 0}, {index: 1}], rejected: []}
    }
  }
  const capabilities = {'metadata.write': {granted: true}, 'lyrics.write': {granted: true}}
  const {handlers} = setup({legacy, catalog, player, library, capabilities})
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  await handlers.play(null, 'window')
  const initial = {track: track.ref, evidence: `${Date.now()}`, revision: 'stored-revision', fields: ['metadata', 'lyrics']}
  t.mock.timers.tick(120_001)
  await handlers.playlist(null, 'window')
  assert.deepEqual(actions, [initial, {...initial, kind: 'track.enrich', evidence: `${Date.now()}`, skipIfChanged: true}])
})

test('a cached daily binding reestablishes trusted provenance once for queue, play and playlist', async () => {
  const track = {ref: 'saved-track', source: {videoId: 'BV1example01', partId: '123'}}
  const requestCounts = []
  const actions = []
  const {handlers, storage, requests} = setup({
    catalog: {
      resolve: async () => ({tracks: [track]}),
      matchExternal: async (song, options) => {
        assert.deepEqual(song, identity(expected))
        assert.deepEqual(options, {origin: {provider: 'netease', recordId: '123', connection: 'local-connection'}, candidate: track.ref})
        requestCounts.push(requests.filter(request => request.route === 'netease.daily-songs').length)
        return requestCounts.at(-1) ? {enrichmentEvidence: 'verified', revision: 'stored-revision'} : {}
      }
    },
    capabilities: {'metadata.write': {granted: true}, 'lyrics.write': {granted: true}},
    player: {
      getState: async () => ({queueRevision: 'queue-revision'}),
      editQueue: async input => actions.push(input.edit.enrich[0]),
      run: async input => actions.push(input.enrich[0])
    },
    library: {
      choosePlaylist: async () => ({ref: 'playlist-ref', revision: 'playlist-revision'}),
      commit: async input => {
        actions.push(input.actions[0])
        return {applied: [{index: 0}, {index: 1}], rejected: []}
      }
    }
  })
  for (const [key, value] of Object.entries({
    daily: {day: recommendationDay(), fetchedAt: 100, songs: [expected]},
    'manual-and-recent': {'123': {bvid: track.source.videoId, cid: 123, matchMode: 'manual'}},
    'daily-history-v1': []
  }))
    storage.set(key, {key, revision: '1', value})
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  assert.equal(actions.length, 0)
  await handlers.queue({id: '123'}, 'window')
  await handlers.play({id: '123'}, 'window')
  await handlers.playlist({id: '123'}, 'window')
  const edit = {track: track.ref, evidence: 'verified', revision: 'stored-revision', fields: ['metadata', 'lyrics']}
  assert.deepEqual(actions, [edit, edit, {...edit, kind: 'track.enrich', skipIfChanged: true}])
  assert.deepEqual(requestCounts, [0, 0, 1, 1, 1])
  assert.equal(requests.filter(request => request.route === 'netease.daily-songs').length, 1)
  assert.equal(requests.filter(request => request.route === 'netease.legacy-daily' && !request.query.selectionOnly).length, 1)
})

test('queue enrichment requests only the metadata or lyrics fields the user granted', async () => {
  for (const field of ['metadata', 'lyrics']) {
    const track = {ref: 'saved-track', source: {videoId: 'BV1example01', partId: '123'}}
    const legacy = {day: recommendationDay(), fetchedAt: 100, songs: [{...expected, bvid: track.source.videoId, cid: 123}]}
    const requestFields = []
    const {handlers} = setup({
      legacy,
      catalog: {
        resolve: async () => ({tracks: [track]}),
        matchExternal: async () => ({enrichmentEvidence: 'verified', revision: 'stored-revision'})
      },
      capabilities: {[field + '.write']: {granted: true}},
      player: {
        getState: async () => ({queueRevision: 'queue-revision'}),
        editQueue: async input => requestFields.push(input.edit.enrich[0].fields)
      }
    })
    await handlers.sources()
    await handlers.load({connection: 'local-connection'}, 'window')
    await handlers.queue({id: '123'}, 'window')
    assert.deepEqual(requestFields, [[field]])
  }
})

test('playing a duplicate daily song keeps its own evidence in the deduplicated queue position', async () => {
  const first = {...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'}
  const second = {...first, id: '124', title: '第二个歌曲条目'}
  const track = {ref: 'saved-track', source: {videoId: first.bvid, partId: '123'}}
  const songs = []
  const {handlers} = setup({
    legacy: {day: recommendationDay(), songs: [first, second]},
    catalog: {
      resolve: async () => ({tracks: [track]}),
      matchExternal: async (song, {origin}) => {
        songs.push([origin.recordId, song.title])
        return {enrichmentEvidence: origin.recordId, revision: 'stored-revision'}
      }
    },
    player: {run: async ({tracks}) => assert.deepEqual(tracks, [track.ref])},
    capabilities: {'lyrics.write': {granted: true}}
  })
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  await handlers.play(null, 'window')
  await handlers.play({id: second.id}, 'window')
  assert.deepEqual(songs, [
    [first.id, first.title],
    [second.id, second.title]
  ])
})

test('row playback starts inside the full matched daily queue and excludes unresolved songs', async () => {
  const songs = [
    {...expected, id: '1', bvid: 'BV1example01', cid: 100},
    {...expected, id: '2'},
    {...expected, id: '3', bvid: 'BV1example02', cid: 200, matchMode: 'manual'},
    {...expected, id: '4', bvid: 'BV1example03', cid: 300},
    {...expected, id: '5', bvid: 'BV1example02', cid: 200}
  ]
  const played = []
  let matched
  const {handlers} = setup({
    legacy: {day: recommendationDay(), songs},
    capabilities: {'metadata.write': {granted: true}, 'lyrics.write': {granted: true}},
    catalog: {
      resolve: async ({source}) => ({tracks: [{ref: source.partId, source}]}),
      matchExternal: async (_song, {origin, candidate}) => {
        if (candidate) return {enrichmentEvidence: origin.recordId, revision: 'preserve-existing-edits'}
        if (!matched) return {decision: 'unmatched'}
        return {decision: 'matched', chosen: matched.ref, candidates: [{track: matched}]}
      }
    },
    player: {run: async action => played.push(action)}
  })
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  assert.equal(await handlers.play({id: '2'}, 'window'), 0)
  assert.equal(played.length, 0)
  assert.equal(await handlers.play({id: '3'}, 'window'), 3)
  const evidence = (track, id) => ({track, evidence: id, revision: 'preserve-existing-edits', fields: ['metadata', 'lyrics']})
  assert.deepEqual(played[0], {
    kind: 'play',
    tracks: ['100', '200', '300'],
    startAt: 1,
    enrich: [evidence('100', '1'), evidence('200', '3'), evidence('300', '4')]
  })
  matched = {ref: '400', source: {videoId: 'BV1example04', partId: '400'}}
  assert.equal(await handlers.play({id: '2'}, 'window'), 4)
  assert.deepEqual(played[1].tracks, ['100', '400', '200', '300'])
  assert.equal(played[1].startAt, 1)
  assert.deepEqual(played[1].enrich[1], evidence('400', '2'))
})

test('the 31st matched recommendation receives enrichment when saving the full list', async () => {
  const songs = Array.from({length: 31}, (_, index) => ({
    ...expected,
    id: String(index + 1),
    bvid: `BV1example${String(index).padStart(2, '0')}`,
    cid: 123,
    matchMode: 'manual'
  }))
  const {handlers} = setup({
    legacy: {day: recommendationDay(), songs},
    catalog: {
      resolve: async ({source}) => ({tracks: [{ref: source.videoId, source}]}),
      matchExternal: async (_song, {origin}) => ({enrichmentEvidence: origin.recordId, revision: 'stored-revision'})
    },
    library: {
      choosePlaylist: async () => ({ref: 'playlist-ref', revision: 'playlist-revision'}),
      commit: async ({actions}) => {
        assert.equal(actions.length, 32)
        assert.deepEqual(
          actions.slice(0, -1).map(action => [action.evidence, action.skipIfChanged]),
          songs.map(({id}) => [id, true])
        )
        return {applied: [{index: 31}], rejected: []}
      }
    },
    capabilities: {'metadata.write': {granted: true}, 'lyrics.write': {granted: true}}
  })
  await handlers.sources()
  await handlers.load({connection: 'local-connection'}, 'window')
  assert.equal(await handlers.playlist(null, 'window'), 31)
})

test('daily recommendation builds from the author project at the same identity', async () => {
  const options = {write: false}
  const project = 'plugins/desktop/bilimusic.daily'
  const first = await buildProject(project, options)
  const second = await buildProject(project, options)
  assert.equal(first.manifest.id, 'bilimusic.daily')
  assert.equal(first.manifest.format, 'bmplugin/1')
  assert.equal(first.sha256, second.sha256)
})

test('daily provider keeps manual parts, unmatched rows and permissions independent of the webview', async () => {
  const played = []
  const protocols = {'standard-ui': 1, 'player.queue-entries': 1}
  const songs = [
    {...expected, bvid: 'BV1example01', cid: 123, matchMode: 'manual'},
    {...expected, id: '456', title: '同一首歌', cover: 'https://p1.music.126.net/a/b.jpg'}
  ]
  const {open, browse, handlers, page} = setup({protocols, legacy: {day: recommendationDay(), songs}, player: {playList: async value => played.push(value)}})
  await open()
  const {id, state} = page()
  assert.equal(id, 'recommendations')
  const list = await browse({input: {directory: state.directory, limit: 1}})
  assert.equal(list.total, 2)
  assert.equal(list.items[0].playback.source.partId, '123')
  const tail = await browse({input: {directory: state.directory, cursor: list.next, limit: 1}})
  assert.equal(tail.items[0].playback.kind, 'match')
  assert.deepEqual(tail.items[0].artworkUrls, ['https://p1.music.126.net/a/b.jpg?param=160y160'])
  await handlers.load({connection: 'local-connection'}, 'webview')
  assert.equal(await handlers.play({id: '456'}, 'webview'), 2)
  assert.equal(played[0].sourceEntryId, '456')
  assert.deepEqual((await browse({input: {directory: played[0].snapshot}})).items, [...list.items, ...tail.items])
  assert.throws(() => browse({input: {directory: 'not-mine'}}), {code: 'stale_context'})
  const legacy = setup()
  await legacy.open()
  assert.equal(legacy.page().id, 'daily')
})
