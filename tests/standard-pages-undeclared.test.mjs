import assert from 'node:assert/strict'
import test from 'node:test'
import {h} from 'preact'
import {create} from 'zustand'
import {components, preactView} from '@bilimusic/plugin-ui/preact'
import {loadComponent} from './helpers/component-fixture.mjs'

const {Button, Stack} = components
const view = preactView(() => h(Stack, null, h(Button, {label: '刷新'})))
const pageId = '11111111-1111-4111-8111-111111111111'

async function open(t, components) {
  const ui = await view(pageId, undefined)
  const messages = []
  const {openStandard, findStandard} = await loadComponent('src/features/plugins/standardPages.ts', {
    zustand: {create},
    '@tauri-apps/api/core': {
      invoke: async (_, {message}) => {
        messages.push(message.kind)
        return ui(message)
      }
    },
    '../../shared/randomUuid': {requireRandomUuid: () => pageId},
    './embeddedView': {
      beginEmbeddedView: () => () => true,
      forgetEmbeddedView: () => {},
      useEmbeddedExtensionView: {getState: () => ({current: undefined})}
    },
    './context': {
      failure: (code, message) => {
        throw Object.assign(new Error(message), {code})
      }
    },
    './contentProviders': {}
  })
  const manifest = {id: 'test.standard', version: '1.0.0'}
  const session = {
    manifest,
    instance: 'instance',
    signal: new AbortController().signal,
    grants: [],
    grant() {},
    check() {},
    closeView() {}
  }
  const declaration = {id: 'daily', title: '每日推荐', renderer: 'standard', registration: 'daily', uiEntry: 'ui.js', components}
  const handle = openStandard(session, declaration, {manifest}, {}, undefined)
  assert.equal(handle, pageId)
  const page = findStandard(session, handle)
  t.after(() => page.destroy())
  assert.equal(page.status.getState().loading, true)
  await new Promise(resolve => {
    const unsubscribe = page.status.subscribe(state => {
      if (!state.loading) {
        unsubscribe()
        resolve()
      }
    })
  })
  return {page, messages}
}

test('the handle precedes render failure and the host warns only once across resync and retry', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const {page, messages} = await open(t, ['Stack'])
  assert.equal(page.status.getState().error, true)
  assert.ok(messages.includes('resync'))
  assert.equal(page.runtime.tree.size, 0)
  assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  assert.match(page.runtime.tree.failure.message, /Button 未在 manifest\.components 中声明（视图 daily）/)
  const before = messages.length
  await page.retry()
  assert.ok(messages.length > before)
  assert.equal(page.status.getState().error, true)
  assert.deepEqual(
    warn.mock.calls.map(call => call.arguments),
    [['BiliMusic: plugin.standard.undeclared_component', {plugin: 'test.standard', version: '1.0.0', viewId: 'daily', component: 'Button'}]]
  )
})

for (const components of [['Stack', 'Button'], undefined]) {
  test('standard view renders with the component list ' + (components ? 'complete' : 'omitted'), async t => {
    const {page, messages} = await open(t, components)
    assert.deepEqual(messages, ['open', 'ack'])
    assert.equal(page.status.getState().error, false)
    assert.equal(page.runtime.tree.failure, undefined)
  })
}
