import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {createElement as h} from 'react'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const require = createRequire(import.meta.url)
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const dom = installDom()
window.matchMedia = query => ({matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}})
globalThis.isTauri = true
const {act, cleanup, fireEvent, render, waitFor, within} = await import('@testing-library/react')
const root = {uri: 'content://music/root', directory: true, name: 'Music'}
const folder = {uri: 'content://music/album', directory: true, name: '专辑'}
const song = {uri: 'content://music/song', directory: false, name: '歌曲 2.mp3', parent: folder.uri, modifiedAt: 20}
const nextSong = {uri: 'content://music/next', directory: false, name: '歌曲 10.mp3', parent: folder.uri, modifiedAt: 10}
const rootSong = {uri: 'content://music/root-song', directory: false, name: '根目录.mp3', parent: root.uri, modifiedAt: 30}
let excluded = false
const localTrack = {
  id: 'local:android:song',
  bvid: 'local:android:song',
  provider: 'local',
  cid: 0,
  page: 1,
  title: '歌曲',
  durationSeconds: 85,
  liked: false
}
const nextTrack = {...localTrack, id: 'local:android:next', title: '歌曲 10'}
const played = []
globalThis.recordLocalAudioPlay = (...args) => played.push(args)
let chosen = false
window.__TAURI_INTERNALS__ = {
  async invoke(command, args) {
    if (command === 'local_audio_browse') {
      if (args.choose) {
        chosen = true
        return {directory: root, entries: [folder, rootSong]}
      }
      if (!chosen) await new Promise(resolve => setTimeout(resolve, 50))
      if (args.parent === folder.uri) return {directory: folder, entries: [nextSong, song]}
      const entries = args.recursive ? [rootSong, ...(!excluded ? [song, nextSong] : [])] : [...(!excluded ? [folder] : []), rootSong]
      return chosen ? {directory: root, entries, excluded: excluded ? [folder] : []} : {}
    }
    if (command === 'local_audio_exclusion') {
      assert.equal(args.uri, folder.uri)
      excluded = args.excluded
      return null
    }
    if (command === 'account_session') return 'test-session'
    if (command === 'playlists_list')
      return [
        {id: 'mix', name: '混合歌单', trackCount: 1},
        {id: 'bili', name: '关联收藏夹', trackCount: 1, biliFolderId: 4}
      ]
    if (command === 'local_audio_register') {
      assert.equal(args.expectedAccountSession, 'test-session')
      if (args.playlistId) {
        assert.equal(args.playlistId, 'mix')
        assert.deepEqual(args.selection, [folder.uri, rootSong.uri])
        return [localTrack]
      }
      assert.deepEqual(args.selection, [song.uri, nextSong.uri])
      return [localTrack, nextTrack]
    }
    throw new Error(command)
  }
}

const output = await build({
  stdin: {
    contents:
      "export {LocalAudioView} from './src/features/library/LocalAudioView'; export {PlaylistPicker} from './src/features/library/PlaylistPicker'; export {useTrackActions} from './src/features/library/trackActionStore'; export {offlineEntries} from './src/features/player/offlinePlayback'; export {playlistCapabilities} from './src/features/library/playlistSelection'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', '@tanstack/react-query'],
  plugins: [
    {
      name: 'local-audio-player-fixture',
      setup(builder) {
        builder.onResolve({filter: /^\.\.\/player\/playerStore$/}, () => ({path: 'player-store', namespace: 'fixture'}))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, () => ({
          contents: 'export const playbackIntent = () => 0; export const usePlayerStore = {getState: () => ({playFromList: globalThis.recordLocalAudioPlay})}'
        }))
      }
    }
  ]
})
const module = {exports: {}}
new Function('require', 'module', 'exports', output.outputFiles[0].text)(require, module, module.exports)
const {LocalAudioView, PlaylistPicker, useTrackActions, offlineEntries, playlistCapabilities} = module.exports

test('selects a music directory, browses a child, plays a file and chooses several entries for a playlist', async t => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
  t.after(() => client.clear())
  const back = {current: null}
  const view = render(h(QueryClientProvider, {client}, h('main', {className: 'mobile-page'}, h(LocalAudioView, {active: true, back}))))
  const button = name => view.getByRole('button', {name})
  fireEvent.click(button('选择目录'))
  fireEvent.click(await view.findByRole('button', {name: '打开文件夹 专辑'}))
  await view.findByRole('heading', {name: '专辑'})
  fireEvent.click(button('播放 歌曲 10.mp3'))
  await waitFor(() => assert.equal(played.length, 1))
  assert.deepEqual(
    played[0][0].map(track => track.id),
    [localTrack.id, nextTrack.id]
  )
  assert.equal(played[0][1], nextTrack.id)
  act(() => assert.equal(back.current(), true))
  await view.findByRole('heading', {name: 'Music'})
  fireEvent.click(button('搜索本地音乐'))
  fireEvent.change(await view.findByRole('searchbox', {name: '搜索本地音乐'}), {target: {value: '歌曲 2'}})
  await view.findByRole('button', {name: '播放 歌曲 2.mp3'})
  assert.ok(!view.queryByRole('button', {name: '播放 根目录.mp3'}))
  fireEvent.click(button('关闭列表搜索'))
  fireEvent.click(button('排除文件夹 专辑'))
  fireEvent.click(await view.findByRole('button', {name: '已排除'}))
  assert.ok(!view.queryByRole('button', {name: '打开文件夹 专辑'}))
  fireEvent.click(button('恢复显示 专辑'))
  await view.findByText('没有排除的文件夹')
  fireEvent.click(button('已排除'))
  fireEvent.click(button('多选'))
  assert.ok(button('切换选择 根目录.mp3'))
  fireEvent.click(view.getByRole('checkbox', {name: '选择 专辑'}))
  fireEvent.click(view.getByRole('checkbox', {name: '选择 根目录.mp3'}))
  fireEvent.click(within(view.getByRole('group', {name: '本地音乐批量操作'})).getByRole('button', {name: '加入歌单'}))
  const selection = useTrackActions.getState().adding
  assert.deepEqual(selection.localFiles, [folder.uri, rootSong.uri])
  assert.deepEqual(playlistCapabilities(selection, {}), {local: true, linked: false})
  view.unmount()
  const picker = render(h(QueryClientProvider, {client}, h(PlaylistPicker, {selection, onClose: () => {}, renderDialog: body => body})))
  const mix = await picker.findByRole('button', {name: /混合歌单/})
  assert.equal(picker.queryByRole('button', {name: /关联收藏夹/}), null)
  fireEvent.click(mix)
  await picker.findByText('已收藏到混合歌单')
  picker.unmount()
  client.clear()
})

test('local songs stay in an offline queue without a cached Bilibili video', () => {
  const track = {id: localTrack.id, source: {provider: 'local', cid: 0, bvid: '', page: 1}}
  const state = {offline: true, library: null}
  assert.deepEqual(offlineEntries(track, state), [track])
  assert.deepEqual(offlineEntries({...track, source: {...track.source, provider: 'bilibili'}}, state), [])
})

test.after(() => {
  cleanup()
  removeDom(dom)
  delete globalThis.recordLocalAudioPlay
  delete globalThis.isTauri
})
