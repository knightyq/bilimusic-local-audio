import assert from 'node:assert/strict'
import {createElement} from 'react'
import {after, afterEach, before, test} from 'node:test'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const tracks = ['BVfirst', 'BVsecond'].map(bvid => ({id: `${bvid}:1`, title: bvid, partCount: 1, source: {provider: 'bilibili', bvid}}))
const selection = {items: tracks.map(track => ({kind: 'track', track}))}
const existing = {id: 'existing', name: '已有歌单', trackCount: 0}
let dom
let testing
let PlaylistPicker
let api
let epoch

before(async () => {
  dom = installDom()
  testing = await import('@testing-library/react')
  ;({PlaylistPicker} = await loadComponent('src/features/library/PlaylistPicker.tsx', {
    '@tanstack/react-query': {
      useQueryClient: () => ({invalidateQueries: async () => {}, setQueryData: () => {}}),
      useQuery: ({queryKey}) => ({data: queryKey[0] === 'playlists' ? [existing] : []})
    },
    '../../services/accountScope': {accountEpoch: () => epoch},
    '../../services/linkedFolders': {linkedFolderKey: id => ['linked-folder', id]},
    '../../shared/CollectionDialog': {},
    '../../services/desktopApi': {
      commandErrorMessage: error => error.message,
      createPlaylist: (...args) => api.createPlaylist(...args),
      createLinkedPlaylist: (...args) => api.createLinkedPlaylist(...args),
      addTracksToPlaylist: (...args) => api.addTracksToPlaylist(...args),
      changeLinkedVideo: (...args) => api.changeLinkedVideo(...args),
      saveLibraryTrack: async track => track
    },
    '../player/playerStore': {}
  }))
})

afterEach(() => testing.cleanup())
after(() => removeDom(dom))

function openCreate() {
  epoch = 0
  const picker = testing.render(createElement(PlaylistPicker, {selection, onClose: () => {}, renderDialog: body => body}))
  testing.fireEvent.click(picker.getByRole('button', {name: /新建歌单/}))
  const name = picker.getByRole('textbox', {name: '歌单名称'})
  testing.fireEvent.change(name, {target: {value: '测试歌单'}})
  return {...picker, name}
}

for (const linked of [false, true]) {
  test(`${linked ? 'B 站同步' : '本地'}歌单创建成功后复用歌单重试收藏`, async t => {
    const addCalls = []
    const playlist = {id: 'created', name: '测试歌单', biliFolderId: linked ? 42 : undefined}
    const create = t.mock.fn(async () => playlist)
    const add = async (...args) => {
      addCalls.push(args)
      if (addCalls.length === (linked ? 2 : 1)) throw new Error('收藏失败')
    }
    api = linked ? {createLinkedPlaylist: create, changeLinkedVideo: add} : {createPlaylist: create, addTracksToPlaylist: add}
    const picker = openCreate()
    if (linked) testing.fireEvent.click(picker.getByRole('checkbox'))
    testing.fireEvent.click(picker.getByRole('button', {name: '创建并收藏'}))
    assert.equal((await picker.findByRole('alert')).textContent, '收藏失败')
    assert.equal(picker.name.readOnly, true)
    testing.fireEvent.click(picker.getByRole('button', {name: '重试收藏'}))
    assert.equal((await picker.findByRole('status')).textContent, '已收藏到测试歌单')
    assert.deepEqual(
      create.mock.calls.map(call => call.arguments),
      [['测试歌单']]
    )
    const localAdd = ['created', tracks.map(track => track.id)]
    assert.deepEqual(
      addCalls,
      linked
        ? [
            [42, 'BVfirst', true],
            [42, 'BVsecond', true],
            [42, 'BVsecond', true]
          ]
        : [localAdd, localAdd]
    )
  })
}

test('创建失败后仍可改名提交，也能选择已有歌单', async t => {
  const create = t.mock.fn(async () => {
    throw new Error('创建失败')
  })
  const add = t.mock.fn(async () => {})
  api = {createPlaylist: create, addTracksToPlaylist: add}
  const picker = openCreate()
  const submit = picker.getByRole('button', {name: '创建并收藏'})
  testing.fireEvent.click(submit)
  assert.equal((await picker.findByRole('alert')).textContent, '创建失败')
  assert.equal(picker.name.readOnly, false)
  testing.fireEvent.change(picker.name, {target: {value: '改名歌单'}})
  await testing.act(async () => testing.fireEvent.click(submit))
  assert.deepEqual(
    create.mock.calls.map(call => call.arguments),
    [['测试歌单'], ['改名歌单']]
  )
  testing.fireEvent.click(picker.getByRole('button', {name: /已有歌单/}))
  assert.equal((await picker.findByRole('status')).textContent, '已收藏到已有歌单')
  assert.deepEqual(add.mock.calls[0].arguments, ['existing', tracks.map(track => track.id)])
})

test('账号会话切换后不向刚创建的歌单收藏', async t => {
  const add = t.mock.fn(async () => {})
  api = {
    createPlaylist: async () => {
      epoch += 1
      return {id: 'old-account', name: '测试歌单'}
    },
    addTracksToPlaylist: add
  }
  const picker = openCreate()
  await testing.act(async () => testing.fireEvent.click(picker.getByRole('button', {name: '创建并收藏'})))
  assert.equal(add.mock.callCount(), 0)
  assert.equal(picker.queryByRole('button', {name: '重试收藏'}), null)
})
