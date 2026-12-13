import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {JSDOM} from 'jsdom'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = new JSDOM('<!doctype html>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'localStorage', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? dom.window : dom.window[name], configurable: true})
}
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}
localStorage.setItem('bilimusic-floating-lyrics-style-v1', JSON.stringify({fontSize: 48, language: 'bilingual'}))

const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, render, within} = require('@testing-library/react')
let capability
const {FloatingLyricsSettings} = await loadComponent('src/features/settings/FloatingLyricsSettings.tsx', {
  react: require('react'),
  '../../services/floatingLyrics': {
    floatingCapability: async () => capability,
    setFloatingLyrics: async () => {},
    useFloatingLyrics: () => ({enabled: false, busy: false, error: ''})
  },
  '../../services/platform': {isMobile: true, isAndroid: true, isOHOS: false},
  '../../services/desktopApi': {commandErrorMessage: String}
})

test.afterEach(cleanup)
test.after(() => dom.window.close())

async function open(support) {
  capability = {supported: true, enabled: false, ...support}
  const view = render(createElement(FloatingLyricsSettings))
  view.container.querySelector('details').open = true
  await view.findByLabelText('悬浮歌词样式预览')
  return view
}

test('preview and palette precede language, alignment and size, with lock controls below', async () => {
  const view = await open()
  const [top, bottom] = view.container.querySelectorAll('.floating-settings-row')
  const preview = within(top).getByLabelText('悬浮歌词样式预览')
  assert.equal(top.firstElementChild, preview)
  assert.equal(preview.style.getPropertyValue('--preview-font-size'), '48px')
  assert.equal(preview.querySelectorAll('.floating-lyric-viewport').length, 2)
  assert(within(top).getByRole('group', {name: '歌词配色'}))
  assert(within(bottom.firstElementChild).getByRole('group', {name: '悬浮歌词语言'}))
  assert(within(bottom.firstElementChild).getByRole('group', {name: '歌词对齐'}))
  assert.equal(within(bottom.lastElementChild).getByRole('slider', {name: '悬浮歌词字号'}).value, '48')
  const lock = view.getByRole('checkbox', {name: '锁定悬浮歌词位置'})
  assert(bottom.compareDocumentPosition(lock) & window.Node.DOCUMENT_POSITION_FOLLOWING)
})

test('system-disabled colors leave one preview in the first row', async () => {
  const view = await open({colorSupported: false, lockSupported: false})
  const [top, bottom] = view.container.querySelectorAll('.floating-settings-row')
  assert.equal(top.children.length, 1)
  assert.equal(top.firstElementChild, view.getByLabelText('悬浮歌词样式预览'))
  assert.equal(view.queryByRole('group', {name: '歌词配色'}), null)
  assert(within(bottom).getByRole('slider', {name: '悬浮歌词字号'}))
  assert.equal(view.queryByRole('checkbox', {name: '锁定悬浮歌词位置'}), null)
})
