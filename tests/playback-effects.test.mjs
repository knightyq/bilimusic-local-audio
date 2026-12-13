import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {transformSync} from 'esbuild'

const preferences = readFileSync('src/services/playbackEffectPreferences.ts', 'utf8')
function setup(savedEntries = []) {
  const saved = new Map(savedEntries)
  const window = new EventTarget()
  const localStorage = {getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value)}
  const module = {exports: {}}
  const stores = []
  const react = {useSyncExternalStore(subscribe, snapshot) {
    const changes = []
    const stop = subscribe(() => changes.push(snapshot()))
    stores.push({changes, stop})
    return snapshot()
  }}
  new Function('require', 'module', 'localStorage', 'window', transformSync(preferences, {loader: 'ts', format: 'cjs'}).code)(() => react, module, localStorage, window)
  return {saved, window, stores, ...module.exports}
}

test('unconfigured and invalid playback effects preserve the prior Android fix appearance', () => {
  for (const app of [setup(), setup([['playback-cover-effect', 'invalid'], ['playback-background-effect', 'invalid']])]) {
    assert.equal(app.readCoverEffect(), 'rhythm')
    assert.equal(app.readBackgroundEffect(), 'default')
  }
})

test('cover and background choices are independent and survive recreating the app', () => {
  const app = setup()
  app.setBackgroundEffect('glow')
  assert.equal(app.readCoverEffect(), 'rhythm')
  for (const cover of ['square', 'record', 'rhythm']) {
    app.setCoverEffect(cover)
    const restored = setup(app.saved)
    assert.equal(restored.readCoverEffect(), cover)
    assert.equal(restored.readBackgroundEffect(), 'glow')
  }
  app.setBackgroundEffect('default')
  assert.equal(setup(app.saved).readBackgroundEffect(), 'default')
})

test('live playback surfaces receive preference changes and unsubscribe when removed', () => {
  const app = setup()
  assert.equal(app.useCoverEffect(), 'rhythm')
  assert.equal(app.useBackgroundEffect(), 'default')
  app.setCoverEffect('record')
  app.setBackgroundEffect('glow')
  assert.deepEqual(app.stores[0].changes, ['record', 'record'])
  assert.deepEqual(app.stores[1].changes, ['default', 'glow'])
  app.stores[0].stop()
  app.stores[1].stop()
  app.setCoverEffect('square')
  app.window.dispatchEvent(new Event('storage'))
  assert.deepEqual(app.stores[0].changes, ['record', 'record'])
  assert.deepEqual(app.stores[1].changes, ['default', 'glow'])
})
