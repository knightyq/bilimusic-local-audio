import assert from 'node:assert/strict'
import test from 'node:test'
import {resolve} from 'node:path'
import {buildProject} from '../packages/plugin-tools/dist/project.mjs'
import {readPluginArchive} from '../packages/plugin-tools/dist/archive.js'
import {parseChart} from '../plugins/desktop/shared/hot-chart.mjs'
import {parseFeed} from '../plugins/desktop/bilimusic.feed/code/feed.mjs'
import {activate as bilibiliChart} from '../plugins/desktop/bilimusic.bili/code/main.mjs'
import {activate as feed} from '../plugins/desktop/bilimusic.feed/code/main.mjs'

const title = '遇见 一场电影'
const bilibili = {
  trending: {
    list: [
      {keyword: '电影', show_name: title, icon: '//i0.hdslb.com/bfs/link/lrx9rnKo24.png'},
      {keyword: ' 新曲 ', icon: '//i0.hdslb.com/bfs/link/UF7B1wVKT2.png'},
      {keyword: '电影'},
      {keyword: '自有图标', icon: '//i0.hdslb.com/bfs/link/other.png'},
      ...Array.from({length: 15}, (_, index) => ({keyword: '词条 ' + String(index + 1)}))
    ]
  }
}

const qq = {
  code: 0,
  hotkey: {code: 0, data: {ret_code: 0, vec_hotkey: [{query: '发如雪', description: '新歌'}, {query: '兰亭序', desc_icon_text: '热'}, {query: '兰亭序'}, {jump_url: 'https://example.test/'}, ...Array.from({length: 32}, (_, index) => ({query: '词条 ' + String(index + 1)}))]}}
}

const netease = {
  code: 200,
  data: [{searchWord: ' 汤令山 ', iconType: 4}, {searchWord: 'Time Machine', iconType: 5}, {searchWord: 'time    machine'}, {searchWord: '  '}, {searchWord: '趁早', iconType: 99}]
}

function harness() {
  const commands = new Map()
  const events = new Map()
  const views = new Map()
  const published = []
  const storage = new Map()
  const opened = []
  const posted = []
  const sdk = {
    commands: {bind: (key, fn) => commands.set(key, fn)},
    views: {
      handle: (key, handlers) => views.set(key, handlers),
      on: (key, fn) => events.set(key, fn),
      publishSlot: async (id, model) => {
        published.push({id, model})
      },
      post: async (...args) => {
        posted.push(args)
      },
      open: async (...args) => {
        opened.push(args)
      }
    },
    workspace: {
      open: async target => {
        opened.push(target)
      },
      showActions: async ({target, actions}) => {
        opened.push({target, actions})
      }
    },
    accounts: {on: (key, fn) => events.set(key, fn)},
    storage: {
      get: async keys => keys.filter(key => storage.has(key)).map(key => ({key, value: storage.get(key)})),
      commit: async ({set}) => {
        for (const [key, value] of Object.entries(set)) storage.set(key, value)
      }
    }
  }
  return {sdk, commands, events, views, published, storage, opened, posted}
}

test('the three hot chart parsers keep their ranking, badges, limits and search words', () => {
  const rows = parseChart('bilibili', bilibili)
  assert.deepEqual(rows.slice(0, 3), [
    {keyword: '电影', title, badge: {kind: 'hot', label: '热'}},
    {keyword: '新曲', title: '新曲', badge: {kind: 'new', label: '新'}},
    {keyword: '自有图标', title: '自有图标'}
  ])
  assert.equal(rows.length, 10)
  assert.equal(parseChart('qq', qq).length, 30)
  assert.deepEqual(
    parseChart('qq', qq)
      .slice(0, 2)
      .map(row => row.badge?.label),
    ['新', '热']
  )
  assert.deepEqual(
    parseChart('netease', netease).map(row => [row.keyword, row.badge?.label]),
    [
      ['汤令山', '爆'],
      ['Time Machine', '上升'],
      ['趁早', undefined]
    ]
  )
  assert.throws(() => parseChart('netease', qq))
  assert.throws(() => parseChart('qq', {code: 500}))
  assert.throws(() => parseChart('netease', {code: 200, data: []}))
})

test('chart visibility coalesces refreshes and falls back to the isolated previous cache after an upstream error', async () => {
  const {sdk, commands, events, published, storage, opened} = harness()
  let requests = 0
  sdk.accounts.request = async input => {
    assert.deepEqual(input, {route: 'bilibili.hotsearch'})
    requests++
    return {status: 200, data: bilibili}
  }
  bilibiliChart(sdk)
  await commands.get('refresh')()
  assert.equal(requests, 0)
  const change = events.get('slotVisibilityChanged')
  await Promise.all([change({value: {id: 'chart', visible: true}}), commands.get('refresh')()])
  assert.equal(requests, 1)
  assert.equal(published.at(-1).model.status, 'ready')
  assert.deepEqual(published.at(-1).model.layout, {maxColumns: 2, span: 'full'})
  await commands.get('search')(published.at(-1).model.rows[0].action.args)
  assert.deepEqual(opened[0], {kind: 'search', query: '电影'})
  assert.equal(storage.get('chart').items[0].title, title)

  // Simulate a restart over the same plugin's persisted snapshot.
  storage.get('chart').fetchedAt -= 31 * 60 * 1000
  const restored = harness()
  restored.storage.set('chart', storage.get('chart'))
  let failures = 0
  restored.sdk.accounts.request = async () => {
    failures++
    throw Object.assign(new Error('limit'), {retryAtMs: Date.now() + 90_000})
  }
  bilibiliChart(restored.sdk)
  await restored.events.get('slotVisibilityChanged')({value: {id: 'chart', visible: true}})
  await restored.commands.get('refresh')()
  assert.equal(failures, 1)
  assert.equal(restored.published.at(-1).model.status, 'stale')
  assert.equal(restored.published.at(-1).model.rows[0].title, title)
})

test('hiding a chart aborts its outstanding request without caching or publishing the result', async () => {
  const {sdk, events, published, storage} = harness()
  let finish
  let usedSignal
  const requested = Promise.withResolvers()
  sdk.accounts.request = (_input, {signal}) => {
    usedSignal = signal
    const promise = new Promise(resolve => {
      finish = resolve
    })
    requested.resolve()
    return promise
  }
  bilibiliChart(sdk)
  const change = events.get('slotVisibilityChanged')
  const running = change({value: {id: 'chart', visible: true}})
  await requested.promise
  change({value: {id: 'chart', visible: false}})
  assert.equal(usedSignal.aborted, true)
  finish({status: 200, data: bilibili})
  await running
  assert.deepEqual(
    published.map(item => item.model.status),
    ['loading']
  )
  assert.equal(storage.size, 0)
})

const video = (id, overrides = {}) => ({
  goto: 'av',
  bvid: id,
  title: ' A & B ',
  pic: '//i0.hdslb.com/bfs/archive/cover.jpg',
  duration: 182,
  stat: {view: 567},
  owner: {mid: 43, name: 'UP 主'},
  pubdate: 1795700000,
  ...overrides
})
const first = 'BV1fixtureAB'
const second = 'BV2fixtureAB'

test('feed fixture filters ads and mismatched types and can resume after an all-filtered page', () => {
  const result = parseFeed({item: [video(first), video(first), video(second, {is_ad: true}), video(second, {goto: 'live'}), video('bad')]}, 1)
  assert.deepEqual(result.items, [
    {
      bvid: first,
      title: 'A & B',
      cover: 'https://i0.hdslb.com/bfs/archive/cover.jpg@320w_180h_1c.jpg',
      artist: 'UP 主',
      plays: 567,
      date: 1795700000,
      duration: 182
    }
  ])
  const filtered = parseFeed({item: [video(first)]}, 2, result.seen)
  assert.deepEqual(filtered.items, [])
  assert.equal(filtered.next, 3)
  const next = parseFeed({item: [video(second, {pic: 'https://i3.hdslb.com/bfs/cover.jpg'})]}, 3, filtered.seen)
  assert.equal(next.items[0].cover, '')
  assert.equal(parseFeed({item: []}, 4, next.seen).next, null)
})

test('feed cover URLs accept only the documented image hosts and paths', () => {
  const cover = pic => parseFeed({item: [{goto: 'av', bvid: first, title: 'x', pic, duration: 1, stat: {}, owner: {name: 'x'}, pubdate: 1}]}, 1).items[0]?.cover ?? ''
  assert.equal(cover('//i0.hdslb.com/bfs/archive/cover.jpg'), 'https://i0.hdslb.com/bfs/archive/cover.jpg@320w_180h_1c.jpg')
  assert.equal(cover('HTTP://I2.HDSLB.COM/BFS/COVER.PNG'), 'https://i2.hdslb.com/BFS/COVER.PNG@320w_180h_1c.jpg')
  assert.equal(cover('https://i1.hdslb.com/bfs/a_b-c/d.jpeg'), 'https://i1.hdslb.com/bfs/a_b-c/d.jpeg@320w_180h_1c.jpg')
  for (const pic of ['https://i3.hdslb.com/bfs/cover.jpg', 'https://i0.hdslb.com/bfs/a.b.jpg', 'https://i0.hdslb.com/bfs/cover.jpg?x', 'https://i0.hdslb.com/other/cover.jpg', 'https://i0.hdslb.com/bfs/.jpg', 'https://i0.hdslb.com/bfs/cover.gif', 'ftp://i0.hdslb.com/bfs/cover.jpg', 'i0.hdslb.com/bfs/cover.jpg']) {
    assert.equal(cover(pic), '', pic)
  }
  const longName = `${'a'.repeat(100000)}.jpg`
  assert.equal(cover(`https://i0.hdslb.com/bfs/${longName}`), `https://i0.hdslb.com/bfs/${longName}@320w_180h_1c.jpg`)
  assert.equal(cover(`https://i0.hdslb.com/bfs/${'a'.repeat(100000)}.gif`), '')
})

test('feed view retries failed paging, clears old account data and delegates allowed actions', async () => {
  const {sdk, events, views, opened, posted} = harness()
  let connection
  const seen = []
  const oldPage = Promise.withResolvers()
  let stallPage = false
  sdk.accounts.list = async () => (connection ? [{ref: connection, state: 'connected'}] : [])
  sdk.accounts.request = async input => {
    seen.push([input.connection, input.query.page])
    const entries = seen.length
    if (entries === 1) return {status: 200, data: {item: [video(first)]}}
    if (entries === 2) throw Object.assign(new Error('limit'), {code: 'rate_limited'})
    if (entries === 3) return {status: 200, data: {item: [video(first), video(second)]}}
    if (stallPage) return oldPage.promise
    return {status: 200, data: {item: []}}
  }
  feed(sdk)
  const view = views.get('feed')
  assert.equal((await view.load(null, 'view')).status, 'auth_required')
  connection = 'first-account'
  assert.equal((await view.load(null, 'view')).items[0].bvid, first)
  assert.equal((await view.load(null, 'view')).status, 'rate_limited')
  assert.equal((await view.load(null, 'view')).items[0].bvid, second)
  assert.deepEqual(seen, [
    ['first-account', 1],
    ['first-account', 2],
    ['first-account', 2]
  ])
  await view.open(first, 'view')
  await view.actions(second, 'view')
  assert.equal(opened[0].source.videoId, first)
  assert.deepEqual(opened[1].actions, ['open', 'openCollection', 'play', 'queue', 'playlist', 'bookmark', 'download'])

  stallPage = true
  const pending = view.load(null, 'view')
  await Promise.resolve()
  await events.get('sessionChanged')()
  connection = 'second-account'
  stallPage = false
  oldPage.resolve({status: 200, data: {item: [video(first)]}})
  assert.equal((await pending).status, 'stale_context')
  assert.deepEqual(posted, [['view', 'sessionChanged', null]])
  assert.throws(() => view.open(first, 'view'))
  await view.load(null, 'view')
  assert.deepEqual(seen.at(-1), ['second-account', 1])
})

test('feed list plays a single part and binds multi-part choices to the visible view', async () => {
  const {sdk, views, opened} = harness()
  const played = []
  sdk.accounts.list = async () => [{ref: 'account', state: 'connected'}]
  sdk.accounts.request = async () => ({status: 200, data: {item: [video(first), video(second)]}})
  const capabilities = {'catalog.search': {granted: true}, 'player.control': {granted: true}}
  sdk.host = {getInfo: async () => ({capabilities})}
  sdk.catalog = {
    resolve: async ({source}) => ({
      tracks:
        source.videoId === first
          ? [{ref: 'single', title: '一首歌'}]
          : [
              {ref: 'part-a', title: '第一首'},
              {ref: 'part-b', title: '第二首'}
            ],
      collection: {ref: 'season'}
    })
  }
  sdk.player = {
    run: async input => {
      played.push(input)
    }
  }
  feed(sdk)
  const view = views.get('feed')
  await view.load(null, 'first-view')
  assert.deepEqual(await view.play(first, 'first-view'), {status: 'playing'})
  const select = await view.play(second, 'first-view')
  assert.deepEqual(select.parts, ['第一首', '第二首'])
  assert.equal(select.status, 'choose_part')
  await assert.rejects(() => view.choose({operation: select.operation, part: 1}, 'wrong-view'), /已失效/)
  await view.choose({operation: select.operation, part: 1}, 'first-view')
  await assert.rejects(() => view.choose({operation: select.operation, part: 1}, 'first-view'), /已失效/)
  assert.deepEqual(played, [
    {kind: 'play', tracks: ['single'], collection: 'season'},
    {kind: 'play', tracks: ['part-b'], collection: 'season'}
  ])
  capabilities['catalog.search'].granted = false
  assert.deepEqual(await view.play(first, 'first-view'), {status: 'opened'})
  assert.equal(opened.at(-1).source.videoId, first)
})

test('feed passes only visible, current-view artwork references to the page', async () => {
  const {sdk, views} = harness()
  sdk.accounts.list = async () => [{ref: 'account', state: 'connected'}]
  sdk.accounts.request = async () => ({status: 200, data: {item: [video(first), video(second, {pic: ''})]}})
  const requests = []
  sdk.views.referenceArtwork = async ({url}, {signal}) => {
    requests.push({url, signal})
    return 'artwork-ref'
  }
  sdk.http = {request: () => assert.fail('cover bytes must stay in the native page resource lane')}
  feed(sdk)
  const feedView = views.get('feed')
  await feedView.load(null, 'view')
  assert.deepEqual(requests, [])
  assert.equal(await feedView.cover(first, 'view'), 'artwork-ref')
  assert.equal(requests[0].url, 'https://i0.hdslb.com/bfs/archive/cover.jpg@320w_180h_1c.jpg')
  assert.equal(await feedView.cover(second, 'view'), null)
  await assert.rejects(feedView.cover(first, 'another-view'))
  await feedView.refresh(null, 'view')
  assert.equal(requests[0].signal.aborted, true)
})

test('feed exposes the account settings CTA and defaults to the search list layout until changed', async () => {
  const {sdk, views, opened, storage} = harness()
  feed(sdk)
  const view = views.get('feed')
  await view.account()
  assert.deepEqual(opened, [{kind: 'settings', section: 'account'}])
  assert.equal(await view.columns('load'), 1)
  assert.equal(await view.columns(2), 2)
  assert.equal(storage.get('columns'), 2)
  assert.equal(await view.columns('load'), 2)
})

test('official extensions and the example theme build deterministic packages for every supported platform', async () => {
  for (const id of ['bilimusic.bili', 'bilimusic.qq', 'bilimusic.netease', 'bilimusic.feed', 'bilimusic.daily', 'bilimusic-examples.lantern']) {
    const project = resolve('plugins/desktop', id)
    const firstBuild = await buildProject(project, {write: false})
    const secondBuild = await buildProject(project, {write: false})
    assert.deepEqual(firstBuild.bytes, secondBuild.bytes)
    const {manifest, files} = readPluginArchive(firstBuild.bytes)
    assert.equal(manifest.id, id)
    assert.deepEqual(manifest.platforms, ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'])
    if (manifest.entry) assert.ok(files.has(manifest.entry))
    if (id.endsWith('.feed')) assert.ok(files.has(manifest.contributes.views[0].entry))
  }
})
