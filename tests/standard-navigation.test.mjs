import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {defineView, element} from '@bilimusic/plugin-ui'

const {outputFiles} = await build({
  stdin: {contents: "export * from './standardPages'; export * from './embeddedView'; export {PluginSession} from './context'", resolveDir: 'src/features/plugins'},
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'ipc',
      setup(plugin) {
        plugin.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'ipc', namespace: 'ipc'}))
        plugin.onLoad({filter: /.*/, namespace: 'ipc'}, () => ({contents: 'export const isTauri = () => false;export const invoke = (_, args) => globalThis.send(args)'}))
      }
    }
  ]
})
const {isDetailHeader, openStandard, useStandardPages, backEmbeddedView, useEmbeddedExtensionView, PluginSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const tick = () => new Promise(resolve => setImmediate(resolve))
async function setup(t, dispatch, navigation = 'push') {
  const session = new PluginSession('session', {id: 'example'}, [{name: 'views.open'}])
  const create = defineView((root, initial) => {
    const button = element('Button', {})
    const update = title => {
      button.model = {label: title, onPress: () => ({action: 'open', payload: title, navigation})}
    }
    update(initial)
    root.append(button)
    return {update}
  })
  let worker
  // Initialize the lazy Remote DOM before the host captures the focus origin.
  element('Stack', {})
  globalThis.requestAnimationFrame = () => 0
  globalThis.send = async ({page, message}) => {
    if (message.kind === 'open') worker = await create(page, message.value)
    if (message.kind === 'dispatch') return dispatch(message)
    return worker(message)
  }
  t.after(() => {
    session.stop()
    delete globalThis.send
    delete globalThis.requestAnimationFrame
  })
  openStandard(session, {id: 'demo', title: 'Demo', renderer: 'standard'}, {manifest: session.manifest}, {}, 'Home')
  await tick()
  const page = useStandardPages.getState().pages[0]
  const tree = page.runtime.tree
  const current = () => tree.model(tree.roots[0])?.props.label
  const press = () => page.event(tree.roots[0], 'press')
  assert.equal(current(), 'Home')
  return {page, current, press, session}
}
test('standard page restores local state on first back and exits only at root', async t => {
  const {page, current, press} = await setup(t, () => 'Detail')
  page.memory.anchor = 1234
  page.memory.input.set('title', 'text')
  page.remember('expanded', 'first')
  await press()
  assert.equal(current(), 'Detail')
  assert.ok(page.hasParent)
  assert.equal(page.memory.anchor, undefined)
  assert.equal(page.memory.input.size, 0)
  backEmbeddedView(true)
  await tick()
  assert.equal(current(), 'Home')
  assert.equal(page.hasParent, false)
  assert.equal(page.memory.anchor, 1234)
  assert.equal(page.memory.input.get('title'), 'text')
  assert.equal(page.memory.expanded, 'first')
  backEmbeddedView(true)
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
})
test('back during dispatch consumes the pending push and ignores the late child', async t => {
  let complete
  const {current, press} = await setup(
    t,
    () =>
      new Promise(resolve => {
        complete = resolve
      })
  )
  const request = press()
  await tick()
  backEmbeddedView()
  complete('Detail')
  await request
  assert.equal(current(), 'Home')
  assert.ok(useEmbeddedExtensionView.getState().current)
  backEmbeddedView()
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
})
test('ordinary actions retain existing back behavior', async t => {
  const {current, press} = await setup(t, () => 'Other', null)
  await press()
  assert.equal(current(), 'Other')
  backEmbeddedView()
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
})
test('empty or failed actions never add a level, and stopping a plugin invalidates pending work', async t => {
  let complete,
    count = 0
  const {current, press, session, page} = await setup(t, () => {
    if (++count === 1) return null
    if (count === 2) throw new Error('failed')
    return new Promise(resolve => {
      complete = resolve
    })
  })
  await press()
  await press()
  assert.equal(current(), 'Home')
  assert.equal(page.back(), false)
  const request = press()
  await tick()
  session.stop()
  complete('Detail')
  await request
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
  assert.equal(useStandardPages.getState().pages.length, 0)
})

test('only a passive avatar and title group above a nested track list becomes a detail heading', () => {
  const node = (component, props = {}, children = []) => ({value: {component, props}, children})
  const rows = [node('Stack', {direction: 'row'}, [2, 3]), node('TrackList'), node('Artwork', {shape: 'avatar'}), node('Stack', {direction: 'column'}, [4, 5]), node('Text', {tone: 'primary'}), node('Text', {tone: 'secondary'}), node('Button')]
  const tree = {roots: [0, 1], row: id => rows[id], model: id => rows[id].value}
  assert.equal(isDetailHeader(tree, false), false)
  assert.equal(isDetailHeader(tree, true), true)
  rows[2].value.props.shape = 'cover'
  assert.equal(isDetailHeader(tree, true), false)
  rows[0].children = [3]
  assert.equal(isDetailHeader(tree, true), true)
  rows[3].children = [4]
  assert.equal(isDetailHeader(tree, true), true)
  rows[3].children = [4, 6]
  assert.equal(isDetailHeader(tree, true), false)
  rows[3].children = [5]
  assert.equal(isDetailHeader(tree, true), false)
  rows[3].children = [4]
  tree.roots = [0, 6]
  assert.equal(isDetailHeader(tree, true), false)
})
