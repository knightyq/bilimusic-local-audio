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
globalThis.ResizeObserver = class {observe() {} disconnect() {}}
const {act, cleanup, fireEvent, render, waitFor, within} = await import('@testing-library/react')
const root = {uri: 'content://music/root', directory: true, name: 'Music'}
const folder = {uri: 'content://music/album', directory: true, name: '专辑'}
const song = {uri: 'content://music/song', directory: false, name: '歌曲 2.mp3', parent: folder.uri, modifiedAt: 20}
const nextSong = {uri: 'content://music/next', directory: false, name: '歌曲 10.mp3', parent: folder.uri, modifiedAt: 10}
const rootSong = {uri: 'content://music/root-song', directory: false, name: '根目录.mp3', parent: root.uri, modifiedAt: 30}
const nested = {uri: 'content://music/nested', directory: true, name: '下级目录', parent: folder.uri}
const embeddedCover = 'data:image/jpeg;base64,AA=='
let excluded = false
let createdPlaylist
let createdFromFolder
let editedTrack
let createAttempts = 0
const matchRequests = []
const matchedCover = 'data:image/jpeg;base64,AQ=='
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
const prepared = []
const registered = []
const nextUp = []
let releaseBatch
const batchGate = new Promise(resolve => { releaseBatch = resolve })
const player = {
  intent: 0,
  queue: [],
  current: null,
  playFromList(tracks, id, source, _start, _resume, canStart) {
    if (!canStart()) return
    this.queue = tracks
    this.queueSource = {...source}
    this.play(tracks.find(track => track.id === id))
  },
  play(track) {
    ++this.intent
    this.current = track
    played.push(track.id)
  },
  playNext(tracks) {
    nextUp.push(...tracks.map(track => track.id))
  },
  updateTrack(track) {
    if (this.current?.id === track.id) this.current = track
  }
}
globalThis.localAudioPlayer = player
globalThis.finishLocalAudioQueue = (folder, intent, tracks) => {
  if (player.queueSource?.localFolder !== folder || player.intent !== intent) return
  player.queue = tracks
  prepared.push(tracks.map(track => track.id))
}
let chosen = false
window.__TAURI_INTERNALS__ = {
  async invoke(command, args) {
    if (command === 'local_audio_browse') {
      if (args.choose) {
        chosen = true
        return {directory: root, entries: [folder, rootSong]}
      }
      if (args.settingsOnly) return chosen ? {directory: root, excluded: excluded ? [folder] : []} : {}
      if (!chosen) await new Promise(resolve => setTimeout(resolve, 50))
      if (args.parent === folder.uri) return {directory: folder, entries: args.filesOnly ? [nextSong, song] : [nested, nextSong, song]}
      const entries = args.recursive ? [rootSong, ...(!excluded ? [song, nextSong] : [])] : [...(!excluded ? [folder] : []), rootSong]
      return chosen ? {directory: root, entries} : {}
    }
    if (command === 'local_audio_exclusion') {
      assert.equal(args.uri, folder.uri)
      excluded = args.excluded
      return null
    }
    if (command === 'account_session') return 'test-session'
    if (command === 'local_audio_thumbnail') {
      if (args.uri === nextSong.uri) return {id: nextTrack.id, coverUrl: embeddedCover}
      if (args.uri === song.uri) return {id: localTrack.id, title: editedTrack?.title, artist: editedTrack?.artist}
      return {}
    }
    if (command === 'local_audio_match_cover') {
      assert.equal(args.expectedAccountSession, 'test-session')
      matchRequests.push([args.uri, args.missingOnly])
      if (args.uri !== song.uri) return {status: args.uri === nextSong.uri && args.missingOnly ? 'existing' : 'not-found'}
      if (args.missingOnly) return {status: 'existing'}
      return {status: 'matched', track: {...localTrack, ...editedTrack, coverUrl: matchedCover}}
    }
    if (command === 'library_update_metadata') {
      assert.equal(args.trackId, localTrack.id)
      editedTrack = {...localTrack, title: args.patch.title, artist: args.patch.artist}
      return editedTrack
    }
    if (command === 'playlists_list')
      return [
        ...(createdPlaylist ? [createdPlaylist] : []),
        {id: 'mix', name: '混合歌单', trackCount: 1},
        {id: 'bili', name: '关联收藏夹', trackCount: 1, biliFolderId: 4}
      ]
    if (command === 'local_audio_register') {
      assert.equal(args.expectedAccountSession, 'test-session')
      if (args.playlistName === folder.name) {
        assert.deepEqual(args.selection, [song.uri, nextSong.uri])
        createdFromFolder = {id: 'folder', name: folder.name, trackCount: 2}
        return {tracks: [], playlist: createdFromFolder}
      }
      if (args.playlistName) {
        assert.equal(args.playlistName, '本地歌单')
        assert.deepEqual(args.selection, [folder.uri, rootSong.uri])
        assert.equal(args.playlistId, undefined)
        if (++createAttempts === 1) throw new Error('暂时无法读取文件')
        createdPlaylist = {id: 'new', name: args.playlistName, trackCount: 2}
        return {tracks: [localTrack], playlist: createdPlaylist}
      }
      if (args.playlistId) {
        assert.equal(args.playlistId, 'mix')
        assert.deepEqual(args.selection, [folder.uri, rootSong.uri])
        return {tracks: [localTrack], playlist: null}
      }
      registered.push({selection: args.selection, singleTrack: args.singleTrack})
      if (!args.singleTrack) await batchGate
      const tracks = new Map([[song.uri, editedTrack ?? localTrack], [nextSong.uri, nextTrack]])
      return {tracks: args.selection.map(uri => tracks.get(uri)), playlist: null}
    }
    throw new Error(command)
  }
}

const output = await build({
  stdin: {
    contents:
      "export {LocalAudioView} from './src/features/library/LocalAudioView'; export {LocalAudioSettings} from './src/features/settings/LocalAudioSettings'; export {dispatchBack, installOverlayBack} from './src/shared/overlayStack'; export {PlaylistPicker} from './src/features/library/PlaylistPicker'; export {useTrackActions} from './src/features/library/trackActionStore'; export {offlineEntries} from './src/features/player/offlinePlayback'; export {playlistCapabilities} from './src/features/library/playlistSelection'",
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
        builder.onResolve({filter: /^(?:\.\.\/player|\.)\/playerStore$/}, () => ({path: 'player-store', namespace: 'fixture'}))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, () => ({
          contents: `
            const state = globalThis.localAudioPlayer
            export const playbackIntent = () => state.intent
            export const usePlayerStore = Object.assign(selector => selector(state), {getState: () => state})
            export const completeLocalFolderQueue = (...args) => globalThis.finishLocalAudioQueue(...args)
          `
        }))
      }
    }
  ]
})
const module = {exports: {}}
new Function('require', 'module', 'exports', output.outputFiles[0].text)(require, module, module.exports)
const {LocalAudioView, LocalAudioSettings, PlaylistPicker, useTrackActions, offlineEntries, playlistCapabilities, dispatchBack, installOverlayBack} = module.exports
installOverlayBack()

test('selects a music directory, browses a child, plays a file and chooses several entries for a playlist', async t => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
  t.after(() => client.clear())
  const back = {current: null}
  let rootRevision = 0
  let backToRoot = 0
  const library = active => h(QueryClientProvider, {client}, h('main', {className: 'mobile-page', hidden: !active}, h(LocalAudioView, {active, back, rootRevision})))
  const view = render(library(true))
  const resetRoot = () => {
    ++rootRevision
    view.rerender(library(true))
  }
  const settings = render(h(QueryClientProvider, {client}, h(LocalAudioSettings, {
    onDirectoryChanged: resetRoot,
    onReturnToLocalRoot: () => {
      ++backToRoot
      resetRoot()
    }
  })))
  const button = name => view.getByRole('button', {name})
  const openMenu = async title => {
    const name = '更多操作 ' + title
    fireEvent.click(button(name))
    return within(await view.findByRole('menu', {name}))
  }
  assert.equal(within(view.container).queryAllByRole('button', {name: /选择目录|更换目录|已排除/}).length, 0)
  await view.findByText('在「我的 → 功能」中选择音乐文件夹')
  fireEvent.click(settings.getByRole('button', {name: '选择目录'}))
  fireEvent.click(await view.findByRole('button', {name: '打开文件夹 专辑'}))
  await view.findByRole('heading', {name: '专辑'})
  await settings.findByRole('button', {name: '更换目录'})
  fireEvent.click(settings.getByRole('button', {name: '已排除文件夹'}))
  await settings.findByRole('dialog', {name: '已排除文件夹'})
  act(() => assert.equal(dispatchBack(), true))
  await view.findByRole('heading', {name: 'Music'})
  assert.equal(backToRoot, 1)
  fireEvent.click(await view.findByRole('button', {name: '打开文件夹 专辑'}))
  await view.findByRole('heading', {name: '专辑'})
  const coveredRow = button('播放 歌曲 10.mp3')
  const coverlessRow = button('播放 歌曲 2.mp3')
  await waitFor(() => assert.equal(coveredRow.querySelector('img')?.getAttribute('src'), embeddedCover))
  assert.ok(coverlessRow.querySelector('.local-audio-cover'))
  assert.ok(!coverlessRow.querySelector('img'))
  fireEvent.click(button('播放 歌曲 10.mp3'))
  await waitFor(() => assert.equal(played.length, 1))
  assert.equal(played[0], nextTrack.id)
  assert.deepEqual(player.queue.map(track => track.id), [nextTrack.id])
  await waitFor(() => assert.equal(registered.length, 2))
  fireEvent.click(button('播放 歌曲 2.mp3'))
  await waitFor(() => assert.equal(played.length, 2))
  assert.equal(played[1], localTrack.id)
  assert.equal(registered.filter(request => !request.singleTrack).length, 1)
  assert.ok(!view.queryByText('正在准备文件夹播放队列…'))
  await act(async () => releaseBatch())
  await waitFor(() => assert.equal(prepared.length, 1))
  assert.deepEqual(prepared[0], [localTrack.id, nextTrack.id])
  const registrationCount = registered.length
  fireEvent.click(button('播放 歌曲 10.mp3'))
  await waitFor(() => assert.equal(played.length, 3))
  assert.equal(registered.length, registrationCount)

  const songMenu = await openMenu('歌曲 2.mp3')
  assert.deepEqual(songMenu.getAllByRole('menuitem').map(item => item.textContent.trim()), ['多选', '播放', '下一首播放', '收藏到歌单…', '重新匹配封面', '编辑歌曲信息'])
  fireEvent.click(songMenu.getByRole('menuitem', {name: '下一首播放'}))
  await waitFor(() => assert.deepEqual(nextUp, [localTrack.id]))
  fireEvent.click((await openMenu('歌曲 2.mp3')).getByRole('menuitem', {name: '收藏到歌单…'}))
  assert.deepEqual(useTrackActions.getState().adding.localFiles, [song.uri])
  fireEvent.click((await openMenu('歌曲 2.mp3')).getByRole('menuitem', {name: '多选'}))
  assert.equal(view.getByRole('checkbox', {name: '选择 歌曲 2.mp3'}).checked, true)
  act(() => assert.equal(back.current(false), false))
  view.rerender(library(false))
  assert.ok(!back.current)
  view.rerender(library(true))
  assert.ok(view.getByRole('heading', {name: '专辑'}))
  assert.ok(!view.queryByRole('checkbox', {name: '选择 歌曲 2.mp3'}))
  fireEvent.click(button('多选'))
  assert.equal(view.getByRole('checkbox', {name: '选择 歌曲 2.mp3'}).checked, false)
  fireEvent.click(view.getByRole('checkbox', {name: '选择 歌曲 2.mp3'}))
  act(() => assert.equal(back.current(true), true))
  assert.ok(view.getByRole('heading', {name: '专辑'}))
  assert.ok(!view.queryByRole('checkbox', {name: '选择 歌曲 2.mp3'}))
  act(() => assert.equal(back.current(true), true))
  await view.findByRole('heading', {name: 'Music'})
  const folderMenu = await openMenu(folder.name)
  assert.deepEqual(folderMenu.getAllByRole('menuitem').map(item => item.textContent.trim()), ['播放', '保存为歌单', '隐藏文件夹'])
  fireEvent.click(folderMenu.getByRole('menuitem', {name: '保存为歌单'}))
  await view.findByText('已保存到歌单「专辑」')
  assert.equal(createdFromFolder.trackCount, 2)
  fireEvent.click((await openMenu(folder.name)).getByRole('menuitem', {name: '播放'}))
  await waitFor(() => assert.equal(played.length, 4))
  assert.equal(played[3], localTrack.id)
  fireEvent.click(button('搜索本地音乐'))
  fireEvent.change(await view.findByRole('searchbox', {name: '搜索本地音乐'}), {target: {value: '歌曲 2'}})
  await view.findByRole('button', {name: '播放 歌曲 2.mp3'})
  assert.ok(!view.queryByRole('button', {name: '播放 根目录.mp3'}))
  fireEvent.click((await openMenu('歌曲 2.mp3')).getByRole('menuitem', {name: '编辑歌曲信息'}))
  const editor = within(await view.findByRole('dialog', {name: '编辑歌曲信息'}))
  fireEvent.change(editor.getByRole('textbox', {name: '歌曲名'}), {target: {value: '改名后的歌曲'}})
  fireEvent.change(editor.getByRole('textbox', {name: '歌手'}), {target: {value: '本地歌手'}})
  fireEvent.click(editor.getByRole('button', {name: '保存修改'}))
  await view.findByRole('button', {name: '播放 改名后的歌曲'})
  fireEvent.click((await openMenu('改名后的歌曲')).getByRole('menuitem', {name: '重新匹配封面'}))
  await view.findByText(/匹配完成：找到 1 首/)
  assert.equal(button('播放 改名后的歌曲').querySelector('img')?.getAttribute('src'), matchedCover)
  assert.deepEqual(matchRequests.splice(0), [[song.uri, false]])
  fireEvent.click((await openMenu('改名后的歌曲')).getByRole('menuitem', {name: '多选'}))
  fireEvent.click(button('匹配图片'))
  await view.findByText(/匹配完成：找到 1 首/)
  assert.deepEqual(matchRequests.splice(0), [[song.uri, false]])
  fireEvent.click(settings.getByRole('button', {name: '开始补图'}))
  await settings.findByText(/匹配完成：找到 0 首，跳过 2 首，未匹配 1 首/)
  assert.deepEqual(matchRequests.splice(0), [[rootSong.uri, true], [song.uri, true], [nextSong.uri, true]])
  assert.ok(view.getByText('本地歌手'))
  fireEvent.click(button('关闭列表搜索'))
  fireEvent.click((await openMenu(folder.name)).getByRole('menuitem', {name: '隐藏文件夹'}))
  await waitFor(() => assert.ok(!view.queryByRole('button', {name: '打开文件夹 专辑'})))
  fireEvent.click(settings.getByRole('button', {name: '已排除文件夹'}))
  const excludedPage = within(await settings.findByRole('dialog', {name: '已排除文件夹'}))
  fireEvent.click(await excludedPage.findByRole('button', {name: '恢复显示 专辑'}))
  await excludedPage.findByText('没有排除的文件夹')
  fireEvent.click(excludedPage.getByRole('button', {name: '返回'}))
  await view.findByRole('button', {name: '打开文件夹 专辑'})
  assert.equal(backToRoot, 2)
  fireEvent.click(button('多选'))
  assert.ok(button('切换选择 根目录.mp3'))
  fireEvent.click(view.getByRole('checkbox', {name: '选择 专辑'}))
  act(() => assert.equal(back.current(true), true))
  assert.ok(view.getByRole('heading', {name: 'Music'}))
  assert.equal(back.current(true), false)
  fireEvent.click(button('多选'))
  assert.equal(view.getByRole('checkbox', {name: '选择 专辑'}).checked, false)
  fireEvent.click(view.getByRole('checkbox', {name: '选择 专辑'}))
  fireEvent.click(view.getByRole('checkbox', {name: '选择 根目录.mp3'}))
  fireEvent.click(within(view.getByRole('group', {name: '本地音乐批量操作'})).getByRole('button', {name: '加入歌单'}))
  const selection = useTrackActions.getState().adding
  assert.deepEqual(selection.localFiles, [folder.uri, rootSong.uri])
  assert.deepEqual(playlistCapabilities(selection, {}), {local: true, linked: false})
  view.unmount()
  settings.unmount()
  const picker = render(h(QueryClientProvider, {client}, h(PlaylistPicker, {selection, onClose: () => {}, renderDialog: body => body})))
  const mix = await picker.findByRole('button', {name: /混合歌单/})
  assert.equal(picker.queryByRole('button', {name: /关联收藏夹/}), null)
  fireEvent.click(mix)
  await picker.findByText('已收藏到混合歌单')
  fireEvent.click(picker.getByRole('button', {name: '新建歌单'}))
  const name = picker.getByRole('textbox', {name: '歌单名称'})
  fireEvent.change(name, {target: {value: '  本地歌单  '}})
  fireEvent.click(picker.getByRole('button', {name: '创建并添加'}))
  await picker.findByText('暂时无法读取文件')
  assert.equal(name.value, '  本地歌单  ')
  assert.equal(createdPlaylist, undefined)
  fireEvent.click(picker.getByRole('button', {name: '创建并添加'}))
  await picker.findByText('已收藏到本地歌单')
  const created = await picker.findByRole('button', {name: /本地歌单/})
  assert.equal(created.disabled, true)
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
  delete globalThis.localAudioPlayer
  delete globalThis.finishLocalAudioQueue
  delete globalThis.ResizeObserver
  delete globalThis.isTauri
})
