import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {build, transform} from 'esbuild'
import {JSDOM} from 'jsdom'

const stubs = {
  '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = (command, payload) => globalThis.embeddedViewFixture(command, payload)',
  '../../services/desktopApi': 'export const listPlaylists = null',
  './music': 'export const musicHandlers = {}; export const queueNextFromWorkspace = null',
  './library': 'export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null'
}
const {outputFiles} = await build({
  stdin: {
    contents: `
      export * from './src/features/plugins/embeddedView'
      export {createApplicationHandlers} from './src/features/plugins/workspace'
      export {PluginSession} from './src/features/plugins/context'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'embedded-view-fixture',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const {beginEmbeddedView, createApplicationHandlers, dismissEmbeddedView, expireEmbeddedView, forgetEmbeddedView, hideEmbeddedView, layoutEmbeddedView, markEmbeddedViewShown, PluginSession, useEmbeddedExtensionView} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const first = {instance: 'instance-a', view: 'view-a', title: '第一个页面'}
const second = {instance: 'instance-b', view: 'view-b', title: '第二个页面'}

function fixture(t) {
  const operations = [],
    frames = []
  class Origin {
    isConnected = true
    focusCount = 0
    closest() {
      return null
    }
    focus() {
      this.focusCount++
    }
  }
  const origin = new Origin()
  globalThis.HTMLElement = Origin
  globalThis.document = {activeElement: origin, documentElement: {dataset: {}}, getElementById: () => null}
  globalThis.getComputedStyle = () => ({getPropertyValue: () => ''})
  globalThis.window = {matchMedia: () => ({matches: false})}
  globalThis.requestAnimationFrame = callback => frames.push(callback)
  globalThis.embeddedViewFixture = async (command, payload) => operations.push({command, payload})
  t.after(() => {
    dismissEmbeddedView(false)
    for (const key of ['HTMLElement', 'document', 'getComputedStyle', 'window', 'requestAnimationFrame', 'embeddedViewFixture']) delete globalThis[key]
  })
  return {operations, frames, origin}
}

test('a page that finishes opening after navigation closes its native surface', t => {
  const {operations} = fixture(t)
  const finish = beginEmbeddedView()
  dismissEmbeddedView(false)
  assert.equal(finish(first), false)
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
  assert.deepEqual(operations, [{command: 'extension_close_view', payload: {instance: first.instance, view: first.view}}])
})

test('a pending page shows its title before the native view exists and reveals on first show', t => {
  const {operations} = fixture(t)
  const finish = beginEmbeddedView({instance: first.instance, title: first.title})
  const pending = useEmbeddedExtensionView.getState().current
  assert.equal(pending?.instance, first.instance)
  assert.equal(pending?.title, first.title)
  assert.equal(pending?.pending, true)
  assert.deepEqual(operations, [])
  assert.ok(finish(first))
  assert.equal(useEmbeddedExtensionView.getState().current?.pending, undefined)
  assert.equal(useEmbeddedExtensionView.getState().current?.revealed, false)
  markEmbeddedViewShown(first.view)
  assert.equal(useEmbeddedExtensionView.getState().current?.revealed, true)
  assert.deepEqual(operations, [])
})

test('cancelling a pending page clears the skeleton without native commands', t => {
  const {operations} = fixture(t)
  const finish = beginEmbeddedView({instance: first.instance, title: first.title})
  finish.cancel()
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
  dismissEmbeddedView(false)
  assert.deepEqual(operations, [])
})

for (const [name, stopSession, replacePage] of [
  ['clears the placeholder when the session stops', true, false],
  ['clears the placeholder when the call aborts', false, false],
  ['preserves the newer page when the older call aborts', false, true]
]) {
  test(`views.open ${name} before the native handle arrives`, async t => {
    const {operations} = fixture(t)
    const firstOpen = Promise.withResolvers()
    const secondOpen = Promise.withResolvers()
    globalThis.embeddedViewFixture = async (command, payload) => {
      if (command === 'extension_open_view') return payload.id === 'first' ? firstOpen.promise : secondOpen.promise
      operations.push({command, payload})
    }
    const controller = new AbortController()
    const manifest = {
      contributes: {
        views: [
          {id: 'first', title: first.title, presentation: 'page'},
          {id: 'second', title: second.title, presentation: 'page'}
        ]
      }
    }
    const session = new PluginSession(first.instance, manifest, [])
    const open = createApplicationHandlers({})['views.open']
    const call = {args: ['first'], context: {userInitiated: true}, signal: controller.signal}
    const opening = open(session, call)
    assert.equal(useEmbeddedExtensionView.getState().current?.title, first.title)
    assert.equal(useEmbeddedExtensionView.getState().current?.pending, true)

    let newerOpening
    let newerPending
    if (replacePage) {
      newerOpening = open(session, {...call, args: ['second'], signal: new AbortController().signal})
      newerPending = useEmbeddedExtensionView.getState().current
      assert.equal(newerPending?.title, second.title)
      assert.equal(newerPending?.pending, true)
    }
    if (stopSession) session.stop()
    else controller.abort()
    firstOpen.resolve(first.view)

    await assert.rejects(opening, {code: 'cancelled'})
    assert.equal(useEmbeddedExtensionView.getState().current, newerPending)
    assert.deepEqual(operations, [{command: 'extension_close_view', payload: {instance: first.instance, view: first.view}}])

    if (newerOpening) {
      secondOpen.resolve(second.view)
      assert.equal(await newerOpening, second.view)
      assert.equal(useEmbeddedExtensionView.getState().current?.view, second.view)
      assert.equal(operations.length, 1)
    }
  })
}

test('a page shown before the host attaches stays revealed', t => {
  const {operations} = fixture(t)
  const finish = beginEmbeddedView({instance: first.instance, title: first.title})
  markEmbeddedViewShown(first.view)
  assert.ok(finish(first))
  assert.equal(useEmbeddedExtensionView.getState().current?.revealed, true)
  assert.deepEqual(operations, [])
})

test('replacing a page closes only the old surface and back restores the original focus', t => {
  const {operations, frames, origin} = fixture(t)
  assert.ok(beginEmbeddedView()(first))
  globalThis.document.activeElement = null
  assert.ok(beginEmbeddedView()(second))
  forgetEmbeddedView(first.instance, first.view)
  assert.equal(useEmbeddedExtensionView.getState().current?.view, second.view)
  dismissEmbeddedView()
  frames.forEach(frame => frame())
  assert.equal(origin.focusCount, 1)
  assert.deepEqual(
    operations.map(({payload}) => payload.view),
    [first.view, second.view]
  )
})

test('every overlay resume rejects old, foreign and hidden confirmations', async t => {
  const {operations} = fixture(t)
  beginEmbeddedView()(first)
  const active = () => useEmbeddedExtensionView.getState().current
  const bounds = {x: 0, y: 0, width: 390, height: 650}
  let prior
  for (let n = 0; n < 50; n++) {
    await layoutEmbeddedView(first, bounds)
    const revision = operations.at(-1).payload.layout.revision
    await layoutEmbeddedView(first, {...bounds, width: 389})
    markEmbeddedViewShown(first.view, prior)
    markEmbeddedViewShown(first.view, revision, second.instance)
    assert.equal(active().revealed, false)
    markEmbeddedViewShown(first.view, revision, first.instance)
    assert.equal(active().revealed, true)
    hideEmbeddedView(first)
    markEmbeddedViewShown(first.view, revision, first.instance)
    assert.equal(active().revealed, false)
    prior = revision
  }
  assert.ok(operations.every(({command}) => command === 'extension_layout_view'))
})

test('timeouts invalidate late handles and retry rechecks the plugin session', async t => {
  const {operations} = fixture(t)
  const late = beginEmbeddedView(first)
  expireEmbeddedView(useEmbeddedExtensionView.getState().current.view)
  assert.equal(late(first), false)
  assert.equal(useEmbeddedExtensionView.getState().current.failed, true)
  assert.equal(operations[0].command, 'extension_close_view')
  const session = new PluginSession(first.instance, {contributes: {views: [{id: 'home', title: first.title, presentation: 'page', skeleton: 'grid'}]}}, [])
  let count = 0
  globalThis.embeddedViewFixture = async (command, payload) => {
    if (command === 'extension_open_view') return String(++count)
    operations.push({command, payload})
  }
  const open = createApplicationHandlers({})['views.open']
  await open(session, {args: ['home'], context: {userInitiated: true}, signal: new AbortController().signal})
  const active = () => useEmbeddedExtensionView.getState().current
  assert.equal(active().skeleton, 'grid')
  expireEmbeddedView('1')
  assert.equal(active().failed, true)
  assert.equal(operations.at(-1).payload.view, '1')
  await active().retry()
  assert.equal(active().view, '2')
  expireEmbeddedView('2')
  session.stop()
  await assert.rejects(active().retry(), {code: 'cancelled'})
  assert.equal(count, 2)
})

test('native layout requests advance the revision through resize, hide and re-entry', async t => {
  const {operations} = fixture(t)
  assert.ok(beginEmbeddedView()(first))
  const current = useEmbeddedExtensionView.getState().current
  const bounds = {x: 120, y: 180, width: 760, height: 560}
  await layoutEmbeddedView(current, bounds)
  await layoutEmbeddedView(current, null)
  await layoutEmbeddedView(current, bounds, {focus: true})
  assert.deepEqual(
    operations.map(({payload}) => payload.layout.bounds),
    [bounds, null, bounds]
  )
  const revisions = operations.map(({payload}) => payload.layout.revision)
  assert.ok(revisions[0] < revisions[1] && revisions[1] < revisions[2])
  assert.equal(operations[2].payload.layout.focus, true)
})

test('a side drawer changes clipping independently of the page viewport', async t => {
  const {operations} = fixture(t)
  assert.ok(beginEmbeddedView()(first))
  const current = useEmbeddedExtensionView.getState().current
  const bounds = {x: 62, y: 100, width: 800, height: 520}
  await layoutEmbeddedView(current, bounds)
  await layoutEmbeddedView(current, bounds, {clipRight: 560})
  await layoutEmbeddedView(current, bounds)
  assert.deepEqual(
    operations.map(({payload}) => payload.layout.bounds),
    [bounds, bounds, bounds]
  )
  assert.deepEqual(
    operations.map(({payload}) => payload.layout.clipRight),
    [undefined, 560, undefined]
  )
})

test('back begins native exit before teardown and cleanup cannot hide during the fade', async t => {
  const {operations} = fixture(t)
  const end = Promise.withResolvers()
  globalThis.embeddedViewFixture = (command, payload) => {
    operations.push({command, payload})
    return command === 'extension_layout_view' ? end.promise : Promise.resolve()
  }
  assert.ok(beginEmbeddedView()(first))
  const current = useEmbeddedExtensionView.getState().current
  dismissEmbeddedView(false, true)
  hideEmbeddedView(current)
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
  assert.deepEqual(
    operations.map(({payload}) => payload.layout.motion),
    ['exit']
  )
  end.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    operations.map(({command}) => command),
    ['extension_layout_view', 'extension_close_view']
  )
})

test('reduced motion closes the native view immediately', t => {
  const {operations} = fixture(t)
  globalThis.window.matchMedia = () => ({matches: true})
  assert.ok(beginEmbeddedView()(first))
  dismissEmbeddedView(false, true)
  assert.deepEqual(
    operations.map(({command}) => command),
    ['extension_close_view']
  )
})

test('the raw native page initialization script needs no syntax lowering for car WebView 66', async () => {
  const source = await readFile(new URL('../src-tauri/src/plugin_runtime/page.js', import.meta.url), 'utf8')
  const [legacy, modern] = await Promise.all([transform(source, {target: 'chrome66'}), transform(source, {target: 'esnext'})])
  assert.equal(legacy.code, modern.code)
})

test('the native theme bridge seeds the first document root and follows theme changes', async t => {
  const {window} = new JSDOM('', {runScripts: 'outside-only', pretendToBeVisual: true})
  t.after(() => window.close())
  window.document.documentElement.remove()
  window.webkit = {messageHandlers: {ipc: {postMessage() {}}}}
  window.CSS = {supports: (_, value) => /^#[\da-f]{6}$/i.test(value)}
  const appearance = (mode, background) => ({mode, reducedMotion: true, variables: {'--background': background}})
  const script = (await readFile(new URL('../src-tauri/src/plugin_runtime/page.js', import.meta.url), 'utf8'))
    .replace('__BILIMUSIC_PRIVATE_TOKEN__', '"test"')
    .replace('__BILIMUSIC_EMBEDDED_VIEW__', 'true')
    .replace('__BILIMUSIC_VIEW_MOTION_MS__', '160')
    .replace('__BILIMUSIC_INITIAL_APPEARANCE__', JSON.stringify(appearance('dark', '#24314a')))
  window.eval(script)
  const root = window.document.appendChild(window.document.createElement('html'))
  await Promise.resolve()
  assert.equal(root.dataset.theme, 'dark')
  assert.equal(root.style.getPropertyValue('--background'), '#24314a')
  window.__bilimusicPluginViewReceive({type: 'event', event: 'appearanceChanged', payload: appearance('light', '#f2f5fa')})
  assert.equal(root.dataset.theme, 'light')
  assert.equal(root.style.getPropertyValue('--background'), '#f2f5fa')
})

test('legacy native page animations release their filled transform after entry', async () => {
  const source = await readFile(new URL('../src-tauri/src/plugin_runtime/page.js', import.meta.url), 'utf8')
  const animate = source.slice(source.indexOf('  function animateView('), source.indexOf('  const colorVariables'))
  const start = new Function(
    'document',
    'setTimeout',
    `
    const embedded = true, motionDuration = 150, currentAppearance = {}
    let viewAnimation, firstReveal = true
    ${animate}
    return animateView
  `
  )
  const animation = {
    pause() {
      this.playState = 'paused'
    },
    play() {
      this.playState = 'running'
    },
    cancel() {
      this.cancelled = true
    }
  }
  const motion = start({documentElement: {animate: () => animation}}, () => {})
  motion('prepare')
  motion('enter')
  assert.equal(animation.playState, 'running')
  animation.onfinish()
  assert.equal(animation.cancelled, true)
})

test('returning from a car plugin page restores a remounted ranked-list control', t => {
  const {frames, origin} = fixture(t)
  origin.id = 'extension-ranking-author.plugin:chart-row-1'
  assert.ok(beginEmbeddedView()(first))
  origin.isConnected = false
  const replacement = {
    focusCount: 0,
    closest: () => null,
    focus() {
      this.focusCount++
    }
  }
  globalThis.document.getElementById = id => (id === origin.id ? replacement : null)
  dismissEmbeddedView()
  frames.forEach(frame => frame())
  assert.equal(replacement.focusCount, 1)
})

test('the car explore route mounts the two shared slots with directional focus anchors', async () => {
  const [library, landing, slots, car] = await Promise.all(['../src/large-screen/Library.tsx', '../src/features/search/ExploreLanding.tsx', '../src/features/plugins/Contributions.tsx', '../src/large-screen/LargeScreenApp.tsx'].map(path => readFile(new URL(path, import.meta.url), 'utf8')))
  assert.match(library, /showExplore && <ExploreLanding/)
  assert.match(landing, /placement="explore.cards"/)
  assert.match(landing, /<ExploreRankings/)
  assert.match(slots, /data-focus=\{`extension-card-/)
  assert.match(slots, /data-focus=\{`extension-ranking-/)
  assert.match(car, /data-focus="extension-page-back"/)
})
