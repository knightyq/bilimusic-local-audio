import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

const {
  outputFiles: [bundle]
} = await build({
  entryPoints: ['src/services/pluginRegistry.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external'
})
const module = {exports: {}}
new Function('module', 'require', bundle.text)(module, createRequire(import.meta.url))
const {marketPlugins, matchingPlugins, pluginCapability, pluginReleases, supportsPluginPermission} = module.exports

const id = 'bilimusic.bili'
const release = (version, platforms = ['car'], minAppVersion = '0.4.7') => ({version, platforms, minAppVersion, format: 'bmplugin/1', hostApiVersion: 2})
const entry = {
  id,
  name: 'B 站热搜',
  author: 'bilimusic',
  description: '点击词条立即搜索',
  category: 'hot-search',
  keywords: ['哔哩哔哩', '榜单'],
  releases: [release('1.2.0', ['macos']), release('1.1.0'), release('1.0.0')]
}
const catalog = {authors: [{id: 'bilimusic', name: 'BiliMusic'}], plugins: [entry], revoked: []}
const snapshot = {catalog, platform: 'car', appVersion: '0.4.7'}
const installed = {
  entry,
  package: {id, version: '1.0.0', contribution: {kind: 'rankedList', provider: 'bilibili'}},
  enabled: true,
  compatible: true,
  trusted: true,
  revoked: false
}

test('the market accepts compact names, exact IDs and multiple search terms', () => {
  for (const value of ['B站热搜', 'bilimusic.bili', '热搜 哔哩', ' BILIMUSIC ']) {
    assert.deepEqual(matchingPlugins(catalog, value, 'all'), [entry])
  }
  assert.deepEqual(matchingPlugins(catalog, '榜单', 'theme'), [])
  assert.deepEqual(matchingPlugins(catalog, '热搜 foo', 'all'), [])
})

test('release selection respects native platform, version and active revocations', () => {
  assert.equal(pluginReleases(snapshot, entry).installable.version, '1.1.0')
  assert.equal(pluginReleases(snapshot, entry, installed).installable.version, '1.1.0')
  assert.equal(pluginReleases({...snapshot, appVersion: '0.4.6'}, entry).installable, undefined)
  const existing = {...installed, package: {...installed.package, version: '1.1.0'}}
  assert.equal(pluginReleases(snapshot, entry, existing).installable, undefined)
  assert.equal(pluginReleases(snapshot, entry, {...existing, trusted: false}).installable.version, '1.1.0')
  const revoked = {...snapshot, catalog: {...catalog, revoked: [{id, version: '1.1.0'}]}}
  assert.equal(pluginReleases(revoked, entry, {...existing, trusted: false}).installable, undefined)
  assert.equal(pluginReleases(revoked, entry, existing).installable, undefined)
  assert.equal(pluginReleases(revoked, entry, {...existing, revoked: true}).installable.version, '1.0.0')
})

test('an executable release requires both author platform support and a native runtime', () => {
  const executable = {
    ...entry,
    releases: [
      {...release('2.0.0', ['android', 'ios']), format: 'bmplugin/1', hostApiVersion: 1},
      {...release('1.0.0', ['macos']), format: 'bmplugin/1', hostApiVersion: 1}
    ]
  }
  assert.equal(pluginReleases({...snapshot, platform: 'android', executableHost: true}, executable).installable.version, '2.0.0')
  assert.equal(pluginReleases({...snapshot, platform: 'macos', executableHost: true}, executable).installable.version, '1.0.0')
  assert.equal(pluginReleases({...snapshot, platform: 'android', executableHost: false}, executable).incompatible, 'runtime')
  assert.equal(pluginReleases({...snapshot, platform: 'car', executableHost: true}, executable).incompatible, 'platform')
})

test('only missing required capabilities that apply to the current platform prevent installation', () => {
  const mobile = {...snapshot, platform: 'ios', executableHost: true, executablePermissions: ['views.open']}
  const required = {name: 'files.read'}
  const version = {...release('1.0.0', ['ios', 'macos']), format: 'bmplugin/1', hostApiVersion: 1}
  const plugin = permissions => ({...entry, releases: [{...version, permissions}]})
  const result = pluginReleases(mobile, plugin([required]))
  assert.equal(result.installable, undefined)
  assert.equal(result.incompatible, 'capability')
  assert.equal(pluginReleases(mobile, plugin([{...required, required: false}])).installable.version, '1.0.0')
  assert.equal(pluginReleases(mobile, plugin([{...required, platforms: ['macos']}])).installable.version, '1.0.0')
  assert.equal(pluginReleases(mobile, plugin([{name: 'views.open'}])).installable.version, '1.0.0')
})

test('a required page selects a compatible signed release using only the active WebView platform', () => {
  const permissions = [{name: 'views.open'}]
  const older = {...release('1.0.0', ['car', 'android']), format: 'bmplugin/1', hostApiVersion: 2, permissions}
  const newer = {...older, version: '2.0.0', minWebView: {car: '74.0.1', android: '110'}}
  const car = {...snapshot, webViewVersion: '74', executablePermissions: ['views.open']}
  assert.equal(pluginReleases(car, {...entry, releases: [older, newer]}).installable?.version, '1.0.0')
  assert.equal(pluginReleases(car, {...entry, releases: [newer]}).incompatible, 'webView')
  assert.equal(pluginReleases({...car, webViewVersion: undefined}, {...entry, releases: [newer]}).incompatible, 'webView')
  assert.equal(pluginReleases({...car, webViewVersion: ['74', '0', '1', '0'].join('.')}, {...entry, releases: [newer]}).installable?.version, '2.0.0')
  const device = {...car, platform: 'android', webViewVersion: '109'}
  const optional = {...newer, permissions: [{name: 'views.open', required: false}, {name: 'views.contribute'}]}
  device.executablePermissions.push('views.contribute')
  assert.equal(pluginReleases(device, {...entry, releases: [optional]}).installable?.version, '2.0.0')
  assert.equal(supportsPluginPermission(device, 'views.open', optional), false)
  assert.equal(supportsPluginPermission(device, 'views.contribute', optional), true)
  assert.deepEqual(pluginCapability(device, {name: 'views.open'}, optional, true), {available: false, granted: false, reason: 'webview_incompatible'})
  assert.deepEqual(pluginCapability(device, {name: 'views.contribute'}, optional, false), {available: true, granted: false, reason: 'permission_required'})
  assert.equal(pluginCapability(device, {name: 'files.write'}, optional, false).reason, 'implementation_missing')
  assert.equal(pluginCapability(device, {name: 'files.write', platforms: ['macos']}, optional, false).reason, 'platform_excluded')
})

test('file-style catalog releases cannot be installed on any supported platform', () => {
  const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
  const older = {...entry, releases: [{...release('1.0.0', platforms), format: 'declaration/1'}]}
  for (const platform of platforms) assert.equal(pluginReleases({...snapshot, platform}, older).incompatible, 'format')
})

test('sorting keeps combined order, breaks rating ties by count and shows downloads in descending order', () => {
  const missing = {...entry, id: 'demo.missing'}
  const higher = {...entry, id: 'demo.higher'}
  const tie = {...entry, id: 'demo.tie'}
  const plugins = [missing, entry, higher, tie]
  const market = {...snapshot, catalog: {...catalog, plugins}}
  const stats = {available: true, counts: {[missing.id]: 500, [tie.id]: 12}, ratings: {[id]: {average: 4.5, count: 2}, [tie.id]: {average: 4.5, count: 8}, [higher.id]: {average: 4.7, count: 1}}}
  const sort = (order, data = stats) => marketPlugins(market, '', 'all', 'all', order, data)
  assert.deepEqual(sort('recommended'), plugins)
  assert.deepEqual(sort('rating'), [higher, tie, entry, missing])
  assert.deepEqual(sort('popular'), [missing, tie, entry, higher])
  assert.deepEqual(sort('rating', {...stats, available: false}), plugins)
  assert.deepEqual(market.catalog.plugins, plugins)
})

test('market combines category and search with current-device or ecosystem platform filters', () => {
  const carTheme = {...entry, id: 'demo.theme', name: '北极', category: 'theme', releases: [release('1.0.0', ['car'], '0.6.0')]}
  const other = {...entry, id: 'demo.windows', category: 'theme', releases: [release('1.0.0', ['windows'])]}
  const market = {...snapshot, catalog: {...catalog, plugins: [entry, carTheme, other]}}
  assert.deepEqual(marketPlugins(market, '', 'all', 'current', 'recommended'), [entry])
  assert.deepEqual(marketPlugins(market, '北极', 'theme', 'car', 'recommended'), [carTheme])
  assert.deepEqual(marketPlugins(market, '', 'theme', 'windows', 'recommended'), [other])
  assert.deepEqual(marketPlugins(market, '', 'theme', 'all', 'recommended'), [carTheme, other])
  market.catalog.revoked = [{id: other.id, version: '1.0.0'}]
  assert.deepEqual(marketPlugins(market, '', 'theme', 'windows', 'recommended'), [])
})

test('mixed packages keep the standard surface without admitting incompatible HTML or an older client', () => {
  const standard = {name: 'views.open', scope: {renderers: ['standard', 'webview']}}
  const current = {...release('2.0.0', ['car'], '0.6.0'), permissions: [standard], minWebView: {car: '110'}}
  const previous = {...release('1.0.0'), permissions: []}
  const plugin = {...entry, releases: [current, previous]}
  const car = {...snapshot, appVersion: '0.6.0', webViewVersion: '74', executableHost: true, executablePermissions: []}
  assert.equal(pluginReleases(car, plugin).installable?.version, '2.0.0')
  assert.equal(pluginReleases({...car, appVersion: '0.5.4'}, plugin).installable?.version, '1.0.0')
  assert.equal(pluginReleases({...car, executableHost: false}, plugin).installable, undefined)
  assert.deepEqual(pluginCapability(car, standard, current, true), {available: true, granted: true})
  assert.equal(pluginCapability(car, {name: 'views.open'}, {...current, permissions: [{name: 'views.open'}]}, true).reason, 'webview_incompatible')
})

test('only installable, strictly newer plugin versions are announced, once per plugin and version', async () => {
  const {availablePluginUpdates, usePluginStore: store, unreadPluginUpdates, markPluginUpdatesSeen} = module.exports
  const live = {...snapshot, status: 'online', installed: [installed]}
  const updates = await availablePluginUpdates(live)
  assert.deepEqual([...updates], [[id, '1.1.0']])
  for (const patch of [{appVersion: '0.4.5'}, {development: true}, {status: 'expired'}, {executableHost: false}, {installed: []}, {installed: [{...installed, trusted: false, package: {id, version: '1.1.0'}}]}, {catalog: {...catalog, revoked: [{id, version: '1.1.0'}]}}]) {
    assert.equal((await availablePluginUpdates({...live, ...patch})).size, 0)
  }
  const dependent = {...entry, releases: [{...release('1.2.0'), dependencies: [{id: 'missing'}]}]}
  const blocked = await availablePluginUpdates({...live, catalog: {...catalog, plugins: [dependent]}}, async () => {
    throw new Error('missing')
  })
  assert.equal(blocked.size, 0)
  store.setState({updates})
  const unread = () => unreadPluginUpdates(store.getState())
  assert.equal(unread(), 1)
  markPluginUpdatesSeen(updates, 'other')
  assert.equal(unread(), 1)
  markPluginUpdatesSeen(updates)
  store.setState({updates: await availablePluginUpdates({...live, status: 'cached'})})
  assert.equal(unread(), 0)
  store.setState({updates: new Map([[id, '1.2.0']])})
  markPluginUpdatesSeen(updates)
  assert.equal(unread(), 1)
  markPluginUpdatesSeen(store.getState().updates)
  store.setState({updates})
  assert.equal(unread(), 0)
  markPluginUpdatesSeen(updates)
  assert.equal(store.getState().seen.get(id), '1.2.0')
})

test('a seen update stays read after restarting with a cached catalogue', async () => {
  const saved = new Map()
  const storage = {getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value)}
  function start() {
    const fresh = {exports: {}}
    new Function('module', 'require', 'localStorage', bundle.text)(fresh, createRequire(import.meta.url), storage)
    return fresh.exports
  }
  const first = start()
  const updates = await first.availablePluginUpdates({...snapshot, status: 'cached', installed: [installed]})
  first.usePluginStore.setState({updates})
  first.markPluginUpdatesSeen(updates, id)
  const second = start()
  second.usePluginStore.setState({updates})
  assert.equal(second.unreadPluginUpdates(second.usePluginStore.getState()), 0)
  assert.equal(second.usePluginStore.getState().seen.get(id), '1.1.0')
})
