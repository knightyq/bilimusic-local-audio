import assert from 'node:assert/strict'
import test, {after} from 'node:test'
import {createElement} from 'react'
import * as query from '@tanstack/react-query'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
window.matchMedia = () => ({matches: false, addEventListener() {}, removeEventListener() {}})
const {act, cleanup, fireEvent, render} = await import('@testing-library/react')
let epoch = 0
let requests = []
let writes = []
let nativeCommands = []
const {MetadataDialog} = await loadComponent('src/features/library/MetadataDialog.tsx', {
  '@tanstack/react-query': query,
  '@tauri-apps/api/core': {
    isTauri: () => true,
    invoke(command, args) {
      nativeCommands.push(command)
      assert.equal(command, 'plugin:song-recognition|music_lexicon_recognize')
      const {promise, resolve} = Promise.withResolvers()
      requests.push({title: args.title, resolve})
      return promise
    }
  },
  '../../services/accountScope': {accountEpoch: () => epoch},
  '../../services/platform': {isMobile: false},
  '../../services/desktopApi': {
    commandErrorMessage: String,
    async getVideoParts(bvid) {
      return {bvid, title: '恢复的视频标题', parts: [{cid: 42, page: 1, title: '正片'}]}
    },
    async searchMetadataCatalog() {
      return [{trackId: '1', trackName: '所选歌曲', artistName: '所选歌手', source: '测试目录'}]
    },
    async updateStoredMetadata(id, fields) {
      writes.push({id, ...fields})
      return {...track, ...fields}
    }
  }
})
after(() => removeDom(dom))

const track = {
  id: 'bilibili:BV1example:42',
  source: {provider: 'bilibili', bvid: 'BV1example', cid: 42, page: 1, uploaderName: '音乐分享账号'},
  title: '试听《遥远的轨道》',
  artist: '音乐分享账号',
  album: '现有专辑',
  coverUrl: 'https://example.com/cover.jpg',
  durationSeconds: 213,
  liked: false
}
const exact = {title: '遥远的轨道', artist: '轨道乐团', confidence: 'medium', via: 'pg-song-exact'}

function open(t, props = {}) {
  requests = []
  writes = []
  nativeCommands = []
  const client = new query.QueryClient()
  t.after(() => {
    cleanup()
    client.clear()
    assert.ok(nativeCommands.every(command => command === 'plugin:song-recognition|music_lexicon_recognize'))
  })
  const dialog = overrides => createElement(query.QueryClientProvider, {client}, createElement(MetadataDialog, {track, onClose() {}, onSaved() {}, ...props, ...overrides}))
  const view = render(dialog())
  const value = name => view.getByRole('textbox', {name}).value
  return {...view, dialog, value, fields: () => [value('歌曲名'), value('歌手')]}
}

test('an original Bilibili caption provides editable initial fields and saving stays explicit', async t => {
  const caption = '司南《冬眠》百万豪装录音棚大声听'
  const view = open(t, {track: {...track, title: '冬眠', sourceTitleContext: {videoTitle: caption, partTitle: '正片', partCount: 1}}})
  assert.deepEqual(view.fields(), ['冬眠', '司南'])
  assert.equal(view.value('专辑'), track.album)
  assert.equal(view.value('封面地址'), track.coverUrl)
  await act(async () => {})
  assert.deepEqual(requests, [])
  assert.deepEqual(writes, [])
  await act(async () => fireEvent.click(view.getByRole('button', {name: '保存修改'})))
  assert.deepEqual(writes, [{id: track.id, title: '冬眠', artist: '司南', album: track.album, coverUrl: track.coverUrl}])
})

test('manual and trusted metadata bypass recognition; compilations stay as provided', async t => {
  const title = '司南《冬眠》百万豪装录音棚大声听'
  const view = open(t, {track: {...track, title, artist: '', titleOverridden: true}})
  assert.deepEqual(view.fields(), [title, ''])
  view.rerender(view.dialog({track: {...track, title, artist: '可信的原唱'}}))
  assert.deepEqual(view.fields(), [title, '可信的原唱'])
  view.rerender(view.dialog({track: {...track, title, importedEntry: {trackId: track.id, song: {title: '导入歌名', artists: ['导入歌手']}}}}))
  assert.deepEqual(view.fields(), ['导入歌名', '导入歌手'])
  const compilation = '《晴天》+《七里香》串烧'
  view.rerender(view.dialog({track: {...track, title: compilation}}))
  await act(async () => {})
  assert.deepEqual(view.fields(), [compilation, track.artist])
  assert.deepEqual(requests, [])
  assert.deepEqual(writes, [])
})

test('exact recognition fills a still untouched draft after opening, while fuzzy and failed lookups keep it', async t => {
  const view = open(t)
  assert.deepEqual(view.fields(), [track.title, track.artist])
  await act(async () => {})
  assert.equal(requests[0].title, track.title)
  await act(async () => requests[0].resolve(exact))
  assert.deepEqual(view.fields(), [exact.title, exact.artist])
  assert.equal(view.value('专辑'), track.album)
  assert.equal(view.value('封面地址'), track.coverUrl)
  for (const response of [{...exact, via: 'pg-trgm'}, null]) {
    view.rerender(view.dialog({track: {...track}}))
    await act(async () => {})
    await act(async () => requests.at(-1).resolve(response))
    assert.deepEqual(view.fields(), [track.title, track.artist])
  }
  assert.deepEqual(writes, [])
})

for (const [label, intervene, expected] of [
  ['manual input', view => fireEvent.change(view.getByRole('textbox', {name: '歌曲名'}), {target: {value: '自行填写'}}), ['自行填写', track.artist]],
  ['source restore', view => act(async () => fireEvent.click(view.getByRole('button', {name: '恢复 B 站信息'}))), ['恢复的视频标题', '']],
  [
    'catalog selection',
    async view => {
      await act(async () => fireEvent.click(view.getByRole('button', {name: '匹配歌曲信息'})))
      fireEvent.click(view.getByRole('button', {name: /所选歌曲/}))
    },
    ['所选歌曲', '所选歌手']
  ],
  ['same-ID replacement', view => view.rerender(view.dialog({track: {...track, title: '新一轮编辑'}})), ['新一轮编辑', track.artist]],
  ['another track', view => view.rerender(view.dialog({track: {...track, id: 'another-track', title: '另一首歌'}})), ['另一首歌', track.artist]],
  [
    'account change',
    () => {
      epoch++
      window.dispatchEvent(new Event('bilimusic-account-changing'))
    },
    [track.title, track.artist]
  ],
  ['closing', view => fireEvent.click(view.getByRole('button', {name: '取消'})), [track.title, track.artist]]
]) {
  test(`late recognition yields to ${label}`, async t => {
    const view = open(t)
    await act(async () => {})
    const request = requests[0]
    await intervene(view)
    await act(async () => request.resolve(exact))
    assert.deepEqual(view.fields(), expected)
    assert.deepEqual(writes, [])
  })
}

test('the playback scope can expire before the lyrics view unmounts the dialog', async t => {
  let current = true
  const view = open(t, {isCurrent: () => current})
  await act(async () => {})
  current = false
  await act(async () => requests[0].resolve(exact))
  assert.deepEqual(view.fields(), [track.title, track.artist])
  assert.deepEqual(writes, [])
})
