import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {test} from 'node:test'
import {build} from 'esbuild'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'

const extensionHost = `
  export const hasExtensionHost = fixture.desktopHost
  export const useDesktopExtensions = select => select({extensions: fixture.extensions, slots: fixture.slots, errors: {}})
  export const slotKey = (plugin, slot) => plugin + ':' + slot
  export const slotArtwork = () => undefined
  export const extensionSlotVisibility = () => { throw new Error('icon should not activate a plugin') }
  export const executeExtension = () => {throw new Error('no command expected')}
`
const mocks = new Map([
  ['../../services/platform', 'export const isLargeScreen = fixture.largeScreen, isMobile = fixture.mobile'],
  ['../plugins/host', extensionHost],
  ['./host', extensionHost],
  ['./workspace', 'export const useExtensionTools = () => null'],
  ['../../shared/useCompactLayout', 'export const useTabletWidth = () => fixture.wide']
])
const {
  outputFiles: [output]
} = await build({
  entryPoints: ['src/features/search/ExploreLanding.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  packages: 'external',
  loader: {'.css': 'empty', '.png': 'dataurl'},
  plugins: [
    {
      name: 'search-extension-view-fixture',
      setup(builder) {
        builder.onResolve({filter: /.*/}, ({path}) => (mocks.has(path) ? {path, namespace: 'fixture'} : undefined))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({
          contents: mocks.get(path),
          resolveDir: process.cwd()
        }))
      }
    }
  ]
})
const load = new Function('module', 'require', 'fixture', 'localStorage', output.text)
const require = createRequire(import.meta.url)

function landing({active = true, wide = true, mobile = !wide, desktopHost = true, largeScreen = false, history = ['旅行'], extensions = [], slots = {}} = {}) {
  const module = {exports: {}}
  load(
    module,
    require,
    {
      wide,
      mobile,
      largeScreen,
      desktopHost,
      extensions,
      slots
    },
    {getItem: () => null}
  )
  const html = renderToStaticMarkup(
    createElement(module.exports.ExploreLanding, {
      active,
      history,
      onClearHistory() {},
      clearingHistory: false,
      onSearch() {}
    })
  )
  return {html}
}

const contributedRanking = (id, title, tabLabel) => ({
  manifest: {id, contributes: {slots: [{id: 'chart', title, tabLabel, placement: 'explore.rankings', template: 'rankedList'}]}}
})
const contributedCard = (id, title) => ({
  manifest: {id, contributes: {slots: [{id: 'card', title, placement: 'explore.cards', template: 'card'}]}}
})

test('the search landing renders only installed executable contributions', () => {
  const empty = landing()
  assert.doesNotMatch(empty.html, /explore-card|explore-hot/)
  assert.match(empty.html, /最近搜索/)
  assert.match(empty.html, /旅行/)
  const daily = landing({extensions: [contributedCard('example.daily', '每日推荐')]})
  assert.match(daily.html, /每日推荐/)
  assert.doesNotMatch(daily.html, /B 站推荐/)
})

test('ranking contributions are isolated by plugin ID and visible at narrow desktop and car widths', () => {
  const extensions = [contributedRanking('example.bili', '热搜', 'B 站'), contributedRanking('example.qq', 'QQ 音乐热搜', 'QQ 音乐')]
  const slots = {
    'example.bili:chart': {rows: [{id: '1', title: 'B 站词条', keyword: 'B 站词条'}]},
    'example.qq:chart': {rows: [{id: '1', title: 'QQ 词条', keyword: 'QQ 词条'}]}
  }
  for (const options of [
    {wide: false, mobile: false},
    {wide: false, largeScreen: true}
  ]) {
    const desktop = landing({...options, extensions, slots})
    assert.equal((desktop.html.match(/aria-label="榜单"/g) ?? []).length, 1)
    assert.doesNotMatch(desktop.html, /role="tablist"/)
    assert.match(desktop.html, /B 站词条/)
    assert.match(desktop.html, /QQ 词条/)
  }
})

test('four independent ranking plugins share phone tabs and control width independently of row columns', () => {
  const extensions = [contributedRanking('bilimusic.bili', '热搜', 'B 站'), contributedRanking('bilimusic.qq', 'QQ 音乐热搜', 'QQ 音乐'), contributedRanking('bilimusic.netease', '网易云音乐热搜', '网易云'), contributedRanking('community.listen', '夏日乐评', '乐评')]
  const slots = {
    'bilimusic.bili:chart': {layout: {maxColumns: 2}, rows: []},
    'bilimusic.qq:chart': {layout: {maxColumns: 2, span: 'auto'}, rows: []},
    'community.listen:chart': {layout: {maxColumns: 1, span: 'full'}, rows: []}
  }
  const desktop = landing({extensions, slots})
  assert.doesNotMatch(desktop.html, /role="tablist"/)
  assert.match(desktop.html, /data-columns="1" data-span="full"><h2>夏日乐评/)
  assert.match(desktop.html, /data-columns="2" data-span="auto"><h2>QQ 音乐热搜/)
  assert.match(desktop.html, /data-columns="2" data-span="full"><h2>热搜/)
  assert.ok(desktop.html.indexOf('夏日乐评') < desktop.html.indexOf('QQ 音乐热搜'))

  const phone = landing({wide: false, mobile: true, extensions, slots})
  assert.equal((phone.html.match(/role="tab"/g) ?? []).length, 4)
  assert.match(phone.html, /aria-selected="false" tabindex="-1">乐评/)
  assert.doesNotMatch(phone.html, /夏日乐评/)

  const oldPlugin = contributedRanking('community.listen', '乐评热搜')
  const oldPhone = landing({wide: false, mobile: true, extensions: [extensions[0], oldPlugin]})
  assert.match(oldPhone.html, /aria-selected="false" tabindex="-1">乐评热搜/)
})

test('an unavailable native host does not render any rankings', () => {
  const view = landing({wide: false, desktopHost: false, extensions: [contributedRanking('example.netease', '网易云音乐热搜')]})
  assert.doesNotMatch(view.html, /榜单|网易云音乐/)
})

test('an inactive search page hides the landing page and search history', () => {
  const view = landing({active: false, extensions: [contributedRanking('example.netease', '网易云音乐热搜')]})
  assert.match(view.html, /class="explore-landing" hidden=""/)
  assert.doesNotMatch(view.html, /最近搜索/)
})

test('a long search history only renders four shortcuts before recommendations and hot searches', () => {
  const history = Array.from({length: 30}, (_, i) => `超长搜索记录-${String(i).padStart(2, '0')}-原声合辑`)
  const extensions = [contributedCard('example.daily', '每日推荐'), contributedRanking('example.bili', '热搜', 'B 站')]
  const {html} = landing({history, extensions})
  assert.match(html, /aria-label="查看最近搜索" aria-haspopup="dialog" aria-expanded="false"/)
  assert.equal((html.match(/title="超长搜索记录-/g) ?? []).length, 4)
  assert.doesNotMatch(html, /超长搜索记录-04-/)
  assert.ok(html.indexOf('search-history-shortcuts') < html.indexOf('explore-recommendations'))
  assert.match(html, /<h2[^>]*>热搜<\/h2>/)
  assert.doesNotMatch(landing({history: [], extensions}).html, /search-history-strip/)
})

test('an offline card uses its own declared icon before a legacy text label', () => {
  const card = contributedCard('demo.charts', '音乐榜')
  card.digest = 'rev1'
  card.manifest.contributes.icons = [{id: 'mark', entry: 'icons/list.json', name: 'chart'}]
  card.manifest.contributes.slots[0].icon = {kind: 'plugin', id: 'mark'}
  card.iconDocuments = {'icons/list.json': {format: 'vector-v1', icons: {chart: ['M1 1L9 9']}}}
  const slots = {'demo.charts:card': {label: '周榜'}}
  const html = landing({extensions: [card], slots}).html
  assert.match(html, /M1 1L9 9/)
  assert.doesNotMatch(html, /周榜|<img/)
  delete card.manifest.contributes.slots[0].icon
  assert.match(landing({extensions: [card], slots}).html, /周榜/)
})
