import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import * as queries from '@tanstack/react-query'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

async function importTab(t, getFavoriteFolders) {
  const dom = installDom()
  const testing = await import('@testing-library/react')
  const client = new queries.QueryClient({defaultOptions: {queries: {staleTime: 30_000, retry: false, refetchOnWindowFocus: false}}})
  t.after(() => {
    testing.cleanup()
    client.clear()
    removeDom(dom)
  })
  let epoch = 1
  const {FavoriteFolderImport} = await loadComponent('src/features/library/FavoriteFolderImport.tsx', {
    '@tanstack/react-query': queries,
    '../../services/accountScope': {accountEpoch: () => epoch},
    '../../services/desktopApi': {getAccountProfile: async () => ({loggedIn: true, userId: 1}), getFavoriteFolders},
    '../../services/linkedFolders': {},
    '../../services/mediaSources': {},
    '../../services/playlistImport': {},
    './linkedAutoMatch': {useLinkedAutoMatch: () => null}
  })
  const tab = (active = true, busy = false) => createElement(queries.QueryClientProvider, {client}, createElement(FavoriteFolderImport, {active, busy}))
  const view = testing.render(tab())
  return {testing, view, tab, switchSession: () => epoch++}
}

const original = {id: 1, title: '原收藏夹', media_count: 1}
const added = {id: 2, title: '新收藏夹', media_count: 0}

test('reopening the Bilibili import tab refreshes newly created folders within the normal cache window', async t => {
  let folders = [original]
  const {testing, view, tab} = await importTab(t, async () => folders)
  testing.fireEvent.click(await view.findByText('原收藏夹'))
  view.rerender(tab(false))
  folders = [added]
  view.rerender(tab())
  await view.findByText('新收藏夹')
  assert.equal(Boolean(view.queryByText('原收藏夹')), false)
  assert.equal(view.getByRole('button', {name: '关联收藏夹'}).disabled, true)
})

test('refreshing an open import tab after visiting Bilibili keeps the selection and skips duplicate or unsafe requests', async t => {
  let folders = [original]
  const read = t.mock.fn(async () => folders)
  const {testing, view, tab, switchSession} = await importTab(t, read)
  testing.fireEvent.click(await view.findByText('原收藏夹'))
  const refocus = () => {
    window.dispatchEvent(new Event('blur'))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('focus'))
  }
  folders = [original, added]
  await testing.act(refocus)
  assert.equal(read.mock.callCount(), 2)
  await view.findByText('新收藏夹')
  assert.ok(view.getByText('已选 1 个收藏夹'))

  const hide = hidden => {
    Object.defineProperty(document, 'hidden', {configurable: true, value: hidden})
    document.dispatchEvent(new Event('visibilitychange'))
  }
  folders = [added]
  await testing.act(() => {
    hide(true)
    refocus()
    assert.equal(read.mock.callCount(), 2)
    hide(false)
    window.dispatchEvent(new Event('focus'))
  })
  assert.equal(read.mock.callCount(), 3)
  await testing.waitFor(() => assert.equal(Boolean(view.queryByText('原收藏夹')), false))
  assert.equal(view.getByRole('button', {name: '关联收藏夹'}).disabled, true)
  view.rerender(tab(true, true))
  await testing.act(refocus)
  view.rerender(tab())
  switchSession()
  await testing.act(refocus)
  assert.equal(read.mock.callCount(), 3)
})

test('an earlier folder read cannot overwrite the new list after the window regains focus', async t => {
  const pending = Promise.withResolvers()
  const read = t.mock.fn(async () => [added])
  read.mock.mockImplementationOnce(() => pending.promise)
  const {testing, view} = await importTab(t, read)
  await testing.waitFor(() => assert.equal(read.mock.callCount(), 1))
  await testing.act(() => {
    window.dispatchEvent(new Event('blur'))
    window.dispatchEvent(new Event('focus'))
  })
  await testing.act(async () => pending.resolve([original]))
  assert.equal(read.mock.callCount(), 2)
  await view.findByText('新收藏夹')
  assert.equal(Boolean(view.queryByText('原收藏夹')), false)
})

test('creating a local collection folder while the picker is opening ignores the initial read', async t => {
  const dom = installDom()
  const testing = await import('@testing-library/react')
  const client = new queries.QueryClient({defaultOptions: {queries: {staleTime: 30_000, retry: false}}})
  t.after(() => {
    testing.cleanup()
    client.clear()
    removeDom(dom)
  })
  const pending = Promise.withResolvers()
  const folders = []
  const read = t.mock.fn(async () => ({items: [], folders}))
  read.mock.mockImplementationOnce(() => pending.promise)
  const {CollectionMenu} = await loadComponent('src/features/collections/CollectionMenu.tsx', {
    '@tanstack/react-query': queries,
    '../../shared/ActionMenu': {ActionMenu: ({children}) => children(() => {})},
    '../../shared/CollectionDialog': {CollectionDialog: ({children}) => children},
    './CollectionRemovalDialog': {},
    './CreatorFolderStyleEditor': {},
    '../../services/desktopApi': {commandErrorMessage: String},
    '../../services/collections': {
      listCollections: read,
      changeCollection: async (action, _id, name) => {
        assert.equal(action, 'create')
        folders.push({id: 'new', name})
      }
    }
  })
  const view = testing.render(createElement(queries.QueryClientProvider, {client}, createElement(CollectionMenu, {item: {title: '合集', bvid: 'sample'}})))
  testing.fireEvent.click(view.getByText('收藏到文件夹…'))
  testing.fireEvent.click(view.getByRole('button', {name: '新建收藏夹'}))
  testing.fireEvent.change(view.getByRole('textbox', {name: '收藏夹名称'}), {target: {value: '新收藏夹'}})
  await testing.act(async () => testing.fireEvent.click(view.getByText('确认')))
  await testing.act(async () => pending.resolve({items: [], folders: []}))
  await view.findByRole('button', {name: '新收藏夹'})
  assert.equal(read.mock.callCount(), 2)
})
