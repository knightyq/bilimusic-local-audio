import {invoke} from '@tauri-apps/api/core'
import {dismissEmbeddedView, useEmbeddedExtensionView} from '/src/features/plugins/embeddedView'
import {usePluginStore} from '/src/services/pluginRegistry'
import {useDesktopExtensions} from '/src/features/plugins/host'
import {firstPlayableRow} from './bench-row.mjs'
import {attach, clear} from './bench-player.mjs'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const view = () => useEmbeddedExtensionView.getState().current
function api(path, body) {
  return fetch('/bench/' + path, {method: 'POST', body: JSON.stringify(body)}).then(r => r.json())
}
async function until(test, label) {
  const deadline = performance.now() + 8000
  do {
    const value = await test()
    if (value) return value
    await sleep(8)
  } while (performance.now() < deadline)
  throw Error(label + ' timed out ' + document.body.innerText.slice(-100))
}
async function install(modern) {
  const {desktopCatalog, desktopInstalled} = await invoke('plugin_market_refresh')
  for (const id of modern ? ['fixture.html', 'fixture.library'] : ['fixture.html']) {
    const release = desktopCatalog?.plugins.find(row => row.id === id)?.releases[0]
    if (!release) throw Error('Catalog ' + id)
    if (desktopInstalled?.some(item => item.id === id)) {
      const snapshot = await invoke('plugin_uninstall', {id, retainPrivate: false})
      usePluginStore.setState({snapshot})
      await until(() => !useDesktopExtensions.getState().extensions.some(p => p.manifest.id === id), 'remove fixture')
    }
    const grants = release.permissions.map(({name, scope}) => (scope ? {name, scope} : {name}))
    const snapshot = await invoke('plugin_executable_install', {id, grants, version: release.version})
    usePluginStore.setState({snapshot})
    await until(() => useDesktopExtensions.getState().extensions.some(p => p.manifest.id === id), 'install')
  }
}
async function flush() {
  dismissEmbeddedView(false, false)
  clear()
  await invoke('extension_stop_all', {reason: 'accountChanged'})
  await sleep(35)
  if (view()) throw Error('View present after close')
}
function theme(name) {
  const root = document.documentElement
  root.dataset.theme = name === 'light' ? 'light' : 'dark'
  if (name === 'plugin') {
    root.dataset.extensionTheme = 'bench'
    root.style.setProperty('--cyan', '#deb986')
    root.style.setProperty('--base', '#211b18')
  } else {
    delete root.dataset.extensionTheme
    root.style.removeProperty('--cyan')
    root.style.removeProperty('--base')
  }
}
async function sample(step, play) {
  const {entry, round, condition} = step
  const html = entry === 'html'
  const pluginId = html ? 'fixture.html' : 'fixture.library'
  const nonce = String(round) + step.theme + condition
  function command(id, args = null) {
    return invoke('extension_dispatch', {pluginId, kind: 'command', payload: {id, args, context: {trigger: 'menu', userInitiated: true}}})
  }
  if (condition === 'cold') await flush()
  theme(step.theme)
  const start = performance.now()
  await command(html ? 'open' : entry, html ? {nonce} : null)
  const dispatched = performance.now() - start
  let timings
  if (html) {
    await until(async () => {
      const report = await command('read')
      return report?.key === 'item-1' && report.nonce === nonce && view()?.revealed
    }, 'HTML confirmation')
    timings = {ready: performance.now() - start}
  } else {
    const target = await until(firstPlayableRow, 'playable row')
    timings = await play(target, nonce, start)
  }
  dismissEmbeddedView(false, false)
  await sleep(45)
  return {...timings, dispatched}
}
async function run() {
  await until(() => document.querySelector('.rail-nav button'), 'shell')
  await sleep(900)
  const {modern} = await api('init')
  await install(modern)
  const play = attach()
  let result = null
  for (;;) {
    const step = await api('next', result)
    if (step.end) return
    if (step.clear) {
      await flush()
      result = {cleared: true}
      continue
    }
    if (step.acceleration !== undefined) {
      const enabled = await invoke('extension_page_acceleration', {enabled: step.acceleration, purge: true})
      if (enabled !== step.acceleration) throw Error('Acceleration switch failed')
    }
    result = await sample(step, play)
  }
}
if (window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'main') {
  void run().catch(e => api('error', {error: String(e?.message ?? JSON.stringify(e)).slice(0, 300)}))
}
