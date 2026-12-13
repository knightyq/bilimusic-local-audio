import {readFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import {runInNewContext} from 'node:vm'
import {parse} from 'acorn'
import {build} from 'esbuild'
import {buildProject} from '../packages/plugin-tools/dist/project.mjs'
import {buildPluginArchive, readPluginArchive} from '../packages/plugin-tools/dist/archive.js'

const source = await build({entryPoints: ['src/features/plugins/theme.ts'], bundle: true, platform: 'node', format: 'esm', write: false})
const {createExtensionTheme, isPureTheme, selectExtensionTheme, themePalette} = await import('data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].contents).toString('base64'))
const {manifest, bytes} = await buildProject('plugins/desktop/bilimusic-examples.lantern', {write: false})
const {files} = readPluginArchive(bytes)
const declaration = manifest.contributes.themes[0]
const document = JSON.parse(files.get(declaration.entry))
const assets = Object.fromEntries([...files].filter(([path]) => path.startsWith('assets/')).map(([path, content]) => [path, content.toString('base64')]))
const candidate = {plugin: manifest.id, version: manifest.version, theme: {id: declaration.id, document, assets}}
const bootKey = 'bilimusic-extension-theme-boot'
const preferenceKey = 'bilimusic-extension-theme'
const bootSource = await readFile('public/boot.js', 'utf8')

function bootFixture(initial = []) {
  const properties = new Map()
  const storage = new Map(initial)
  const meta = new Map()
  const media = new Map()
  const localStorage = {getItem: key => storage.get(key), setItem: (...args) => storage.set(...args), removeItem: key => storage.delete(key)}
  const root = {style: {setProperty: (...args) => properties.set(...args), removeProperty: key => properties.delete(key)}, dataset: {}}
  const document = {documentElement: root, fonts: new Set(), querySelector: () => ({setAttribute: (...args) => meta.set(...args)}), addEventListener() {}}
  const window = Object.assign(new EventTarget(), {
    matchMedia(query) {
      if (!media.has(query)) media.set(query, Object.assign(new EventTarget(), {matches: false, media: query}))
      return media.get(query)
    }
  })
  const boot = () => runInNewContext(bootSource, {document, window, localStorage})
  return {root, properties, storage, document, window, localStorage, meta, boot}
}

test('Lantern uses the original plugin ID and declares resource-only support across platforms', () => {
  assert.equal(manifest.id, 'bilimusic-examples.lantern')
  assert.deepEqual(new Set(manifest.platforms), new Set(['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']))
  assert.equal(isPureTheme(manifest), true)
  assert.equal(isPureTheme({...manifest, entry: 'code/main.js'}), false)
  assert.equal(isPureTheme({...manifest, contributes: {...manifest.contributes, views: []}}), false)
  assert.ok(files.has(document.backgrounds.app))
  assert.ok(files.has(document.icons.play))
  assert.ok(files.has(document.fonts.mono))
})

test('theme package validation rejects arbitrary CSS, resources outside its bundle and oversized images', () => {
  function pack(doc, override) {
    return buildPluginArchive(new Map([...files, [declaration.entry, Buffer.from(JSON.stringify(doc))], ...(override ? [override] : [])]))
  }
  assert.throws(() => pack({...document, light: {accent: 'url(https://example.invalid/a.png)'}}), /Invalid plugin theme/)
  assert.throws(() => pack({...document, fonts: {mono: 'https://example.invalid/font.woff2'}}), /Invalid plugin theme/)
  assert.throws(() => pack({...document, icons: {play: 'assets/missing.png'}}), /Missing or invalid/)
  const oversized = Buffer.from(files.get(document.icons.play))
  oversized.writeUInt32BE(8192, 16)
  assert.throws(() => pack(document, [document.icons.play, oversized]), /Missing or invalid/)
})

const material = {
  background: {source: 'nowPlaying', shade: [0.76, 0.56, 0.68], blur: 32, saturation: 1.35},
  chrome: {opacity: 0.74, blur: 10},
  panel: {opacity: 0.78},
  overlay: {opacity: 0.9, blur: 14},
  dark: {background: {shade: 0.79}, chrome: {blur: 6}}
}
test('the documented theme example packages unchanged and restores its shade at boot', async () => {
  const example = await readFile('docs/plugin-platform/examples/material.json')
  const official = await buildProject('plugins/desktop/bilimusic-examples.cover-glass', {write: false})
  assert.equal(official.manifest.minAppVersion, '0.6.0')
  assert.equal(isPureTheme(official.manifest), true)
  assert.deepEqual(official.manifest.permissions, [])
  const entry = official.manifest.contributes.themes[0].entry
  const shipped = await readFile('plugins/packages/bilimusic-examples.cover-glass/1.0.0.bmplugin')
  assert.deepEqual(Buffer.from(official.bytes), shipped)
  assert.deepEqual(JSON.parse(readPluginArchive(shipped).files.get(entry)), JSON.parse(example))
  const fixture = bootFixture([['bilimusic-theme', 'light']])
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {value: fixture.localStorage, configurable: true})
  try {
    const controller = createExtensionTheme(fixture.root, fixture.document)
    controller.apply({...candidate, theme: {...candidate.theme, document: JSON.parse(example)}}, false, true)
    const saved = JSON.parse(fixture.storage.get(bootKey))
    assert.doesNotMatch(JSON.stringify(saved), /nowPlaying|url\(|data:image/)
    saved.appBackdrop = '#000000'
    fixture.storage.set(bootKey, JSON.stringify(saved))
    controller.clear()
    fixture.boot()
    assert.equal(fixture.properties.get('--extension-theme-app-color'), '#b1b3b7')
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  }
})

test('the theme package accepts bounded material layers and rejects CSS, arbitrary sources and unbounded filters', () => {
  const pack = value => buildPluginArchive(new Map([...files, [declaration.entry, Buffer.from(JSON.stringify({...document, material: value}))]]))
  const archive = readPluginArchive(pack(material))
  assert.deepEqual(JSON.parse(archive.files.get(declaration.entry)).material, material)
  for (const value of [
    null,
    {},
    [],
    {background: {source: 'url(https://example.invalid)'}},
    {background: {shade: [0.1, 0.9]}},
    {background: {shade: [0, 1, 1.1]}},
    {background: {blur: 65}},
    {background: {saturation: 2.1}},
    {panel: {blur: 5}},
    {chrome: {blur: 21}},
    {overlay: {blur: 33}},
    {panel: {opacity: -1}},
    {dark: {overlay: {opacity: '0.4'}}},
    {light: {css: 'body{}'}}
  ]) {
    assert.throws(() => pack(value), /Invalid plugin theme/)
  }
})

test('material variables follow mode and clear on reduction, theme replacement and disable', () => {
  const {root, properties, document: doc} = bootFixture()
  const controller = createExtensionTheme(root, doc)
  const themed = {...candidate, theme: {...candidate.theme, document: {material}}}
  root.dataset.theme = 'light'
  controller.apply(themed, false, true)
  assert.equal(controller.backdropSource, 'nowPlaying')
  assert.equal(root.dataset.themeMaterial, 'background chrome panel overlay')
  assert.equal(properties.get('--material-filter'), 'blur(32px) saturate(1.35)')
  assert.equal(properties.get('--material-chrome-filter'), 'blur(10px)')
  assert.match(properties.get('--material-veil'), /linear-gradient\(.+0\.76.+0\.68/)
  assert.equal(properties.has('--material-panel-filter'), false)
  root.dataset.theme = 'dark'
  controller.apply(themed, false, true)
  assert.equal(properties.get('--material-filter'), 'blur(32px) saturate(1.35)')
  assert.equal(properties.get('--material-chrome-filter'), 'blur(6px)')
  assert.match(properties.get('--material-veil'), /0\.79/)
  for (const [next, forced, allow] of [
    [themed, false, false],
    [themed, true, true],
    [{...candidate, version: '3.0.0'}, false, true],
    [undefined, false, true]
  ]) {
    controller.apply(themed, false, true)
    controller.apply(next, forced, allow)
    assert.equal(controller.backdropSource, undefined)
    assert.equal(root.dataset.themeMaterial, undefined)
    assert.ok(![...properties.keys()].some(k => k.startsWith('--material-')))
    if (next && !forced) assert.match(properties.get('--extension-theme-app-shade'), /0\.82/)
  }
})

test('a deliberately transparent theme preserves text contrast over the worst possible cover', async () => {
  const output = await build({entryPoints: ['src/features/plugins/themeMaterial.ts'], bundle: true, platform: 'node', format: 'esm', write: false})
  const {contrast, mix} = await import('data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64'))
  for (const mode of ['light', 'dark']) {
    const {root, properties, document: doc} = bootFixture()
    root.dataset.theme = mode
    const controller = createExtensionTheme(root, doc)
    const extreme = {background: {shade: 0}, chrome: {opacity: 0}, panel: {opacity: 0}, overlay: {opacity: 0}}
    controller.apply({...candidate, theme: {...candidate.theme, document: {material: extreme}}}, false, true)
    assert.equal(controller.backdropSource, 'app')
    for (const key of ['--extension-theme-app-shade', '--material-chrome', '--material-panel', '--material-overlay']) {
      const alpha = Number(properties.get(key).match(/, ([\d.]+)\)$/)[1])
      const background = mix(properties.get(key.endsWith('shade') ? '--base' : '--panel'), mode === 'dark' ? '#ffffff' : '#000000', alpha)
      for (const token of ['--ink', '--muted', '--cyan']) assert.ok(contrast(background, properties.get(token)) >= 4.5)
    }
  }
})

test('theme contrast normalizes unreadable text, accents and colors from the opposing scheme', () => {
  const lowContrast = {background: '#eeeeee', surface: '#151515', surfaceRaised: '#ededed', textPrimary: '#eeeeee', textMuted: '#ffffff', accent: '#dddddd', accentForeground: '#222222'}
  const result = themePalette(lowContrast, 'light')
  assert.equal(result.background, '#eeeeee')
  assert.equal(result.surface, '#ffffff')
  assert.notEqual(result.textPrimary, lowContrast.textPrimary)
  assert.notEqual(result.textMuted, lowContrast.textMuted)
  assert.notEqual(result.accent, lowContrast.accent)
  assert.notEqual(result.accentForeground, lowContrast.accentForeground)
  assert.equal(themePalette(document.dark, 'dark').background, document.dark.background)
  assert.equal(themePalette(document.light, 'light').background, document.light.background)
})

test('desktop theme activation, switching, forced colors and disable only clear occupied variables and fonts', async () => {
  const styles = new Map([['--plugin-accent-dark', '#11cc55']])
  const root = {style: {setProperty: (key, value) => styles.set(key, value), removeProperty: key => styles.delete(key)}, dataset: {theme: 'dark'}}
  const fonts = new Set()
  const loads = []
  const OriginalFontFace = globalThis.FontFace
  globalThis.FontFace = class {
    load() {
      return new Promise(resolve => loads.push(resolve))
    }
  }
  try {
    const controller = createExtensionTheme(root, {fonts})
    assert.equal(controller.apply(candidate, false), true)
    assert.equal(root.dataset.extensionTheme, candidate.plugin)
    assert.equal(styles.get('--base'), '#20160f')
    assert.equal(styles.get('--cyan'), '#ffb573')
    assert.match(styles.get('--extension-theme-backgrounds-app'), /^url\("data:image\/png;base64,/)
    assert.equal(root.dataset.extensionThemeIcons, 'play')
    assert.equal(controller.apply(candidate, false), false)
    loads.shift()()
    await Promise.resolve()
    assert.equal(fonts.size, 1)
    assert.equal(styles.get('--extension-theme-font-mono'), '"BiliMusicExtension-mono"')
    assert.equal(root.dataset.extensionThemeFonts, 'mono')

    root.dataset.theme = 'light'
    assert.equal(controller.apply(candidate, false), true)
    assert.equal(styles.get('--base'), '#fff6e8')
    assert.equal(styles.get('--cyan'), '#993f13')
    const other = {plugin: 'another.theme', version: '1.0.0', theme: {id: 'default', document: {}, assets: {}}}
    assert.equal(selectExtensionTheme([candidate, other], other.plugin), other)
    assert.equal(controller.apply(other, false), true)
    assert.equal(root.dataset.extensionTheme, other.plugin)
    assert.equal(styles.has('--extension-theme-backgrounds-app'), false)
    assert.equal(root.dataset.extensionThemeIcons, undefined)
    loads.shift()()
    await Promise.resolve()
    assert.equal(fonts.size, 0)
    assert.equal(styles.has('--extension-theme-font-mono'), false)

    assert.equal(controller.apply(candidate, false), true)
    assert.equal(controller.apply(candidate, true), true)
    assert.equal(root.dataset.extensionTheme, undefined)
    assert.deepEqual([...styles], [['--plugin-accent-dark', '#11cc55']])

    assert.equal(controller.apply(candidate, false), true)
    assert.equal(controller.apply(undefined, false), true)
    for (const finish of loads) finish()
    await Promise.resolve()
    assert.equal(fonts.size, 0)
    assert.deepEqual([...styles], [['--plugin-accent-dark', '#11cc55']])
  } finally {
    globalThis.FontFace = OriginalFontFace
  }
})

test('both window entries load the ES5 palette before the app paints', async () => {
  assert.doesNotThrow(() => parse(bootSource, {ecmaVersion: 5}))
  for (const entry of ['index.html', 'large-screen.html']) {
    const html = await readFile(entry, 'utf8')
    assert.match(html, /<link rel="stylesheet" href="\/boot.css"\s*\/?>[\s\S]*<script src="\/boot.js"><\/script>[\s\S]*<\/head>/)
  }
})

test('boot paints the sanitized runtime palette and rejects a mismatched, malformed or unsafe snapshot', () => {
  const fixture = bootFixture([[preferenceKey, `${candidate.plugin}:${candidate.theme.id}`]])
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {value: fixture.localStorage, configurable: true})
  try {
    fixture.root.dataset.theme = 'dark'
    createExtensionTheme(fixture.root, fixture.document).apply(candidate, false)
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  }
  const encoded = fixture.storage.get(bootKey)
  assert.ok(encoded.length < 4096)
  assert.doesNotMatch(encoded, /url\(|data:image|fonts|assets/)
  const system = '(prefers-color-scheme: dark)'
  const forced = '(forced-colors: active)'
  for (const dark of [true, false]) {
    const fresh = bootFixture([
      [bootKey, encoded],
      ['bilimusic-theme', 'system']
    ])
    fresh.window.matchMedia(system).matches = dark
    fresh.boot()
    assert.equal(fresh.root.dataset.extensionTheme, candidate.plugin)
    assert.equal(fresh.properties.get('--base'), dark ? document.dark.background : document.light.background)
    assert.equal(fresh.meta.get('content'), fresh.properties.get('--base'))
    assert.ok(fresh.properties.has('--extension-theme-app-shade'))
  }
  const unsafe = JSON.parse(encoded)
  unsafe.dark['--base'] = 'url(https://example.invalid/bg)'
  const badChannel = JSON.parse(encoded)
  badChannel.light['--line'] = 'rgba(999, 0, 0, 0.1)'
  const extraToken = JSON.parse(encoded)
  extraToken.light['--dangerous'] = '#112233'
  const suppressed = [
    ['{', ''],
    [encoded.repeat(10), ''],
    [JSON.stringify(unsafe), ''],
    [JSON.stringify(badChannel), ''],
    [JSON.stringify(extraToken), ''],
    [encoded, 'default:'],
    [encoded, 'other.plugin:'],
    [encoded, `${candidate.plugin}:unknown`],
    [encoded, '', true]
  ]
  for (const [raw, preferred, highContrast] of suppressed) {
    const fresh = bootFixture([
      [bootKey, raw],
      [preferenceKey, preferred]
    ])
    fresh.window.matchMedia(forced).matches = Boolean(highContrast)
    fresh.boot()
    assert.equal(fresh.root.dataset.extensionTheme, undefined)
    assert.equal(fresh.properties.has('--base'), false)
    assert.equal(fresh.meta.get('content'), '#071019')
  }
})

test('theme variants load by scoped version and a superseded response cannot change the installed appearance', async () => {
  const runtime = await build({
    entryPoints: ['src/features/plugins/appearanceRuntime.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    plugins: [
      {
        name: 'test-scoped-ipc',
        setup(builder) {
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'ipc', namespace: 'fixture'}))
          builder.onLoad({filter: /^ipc$/, namespace: 'fixture'}, () => ({contents: 'export const invoke = (...args) => globalThis.extensionThemeTestInvoke(...args)'}))
        }
      }
    ]
  })
  const {installExtensionAppearance} = await import('data:text/javascript;base64,' + Buffer.from(runtime.outputFiles[0].contents).toString('base64'))
  const fixture = bootFixture()
  const {root: body, properties: rootStyle, window, storage} = fixture
  body.dataset.theme = 'dark'
  const pending = []
  const globals = {
    document: fixture.document,
    window,
    localStorage: fixture.localStorage,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CSS: {supports: () => true},
    extensionThemeTestInvoke: (method, args) => new Promise(resolve => pending.push({method, args, resolve}))
  }
  const initial = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, {value, configurable: true})
  const dusk = {plugin: candidate.plugin, version: candidate.version, theme: {...declaration, id: 'dusk'}}
  const dawn = {plugin: candidate.plugin, version: candidate.version, theme: {...declaration, id: 'dawn'}}
  let desktop = [dusk, dawn]
  const chosen = []
  const disabled = new Set()
  const ports = {sources: () => desktop, isDisabled: plugin => disabled.has(plugin), changed: value => chosen.push(value)}
  const layer = installExtensionAppearance(ports)
  try {
    layer.refresh()
    assert.deepEqual(pending[0].args, {pluginId: candidate.plugin, version: candidate.version, themeId: 'dusk'})
    window.dispatchEvent(new CustomEvent('bilimusic-extension-theme-selected', {detail: {plugin: candidate.plugin, themeId: 'dawn'}}))
    assert.deepEqual(pending[1].args, {pluginId: candidate.plugin, version: candidate.version, themeId: 'dawn'})
    pending[1].resolve({...candidate.theme, id: 'dawn', document: {...document, material}})
    await Promise.resolve()
    assert.equal(chosen.at(-1).id, 'dawn')
    for (const preference of ['(prefers-reduced-transparency: reduce)', '(prefers-contrast: more)']) {
      const media = window.matchMedia(preference)
      for (const reduced of [true, false]) {
        media.matches = reduced
        media.dispatchEvent(new Event('change'))
        assert.equal(Boolean(body.dataset.themeMaterial), !reduced)
      }
    }
    body.dataset.layout = 'large'
    layer.refresh()
    assert.equal(body.dataset.themeMaterial, undefined)
    body.dataset.layout = 'desktop'
    layer.refresh()
    assert.ok(body.dataset.themeMaterial)
    pending[0].resolve({...candidate.theme, id: 'dusk', document: {dark: {background: '#000000'}}})
    await Promise.resolve()
    assert.equal(chosen.at(-1).id, 'dawn')
    assert.equal(rootStyle.get('--base'), document.dark.background)
    desktop = []
    layer.refresh()
    assert.equal(chosen.at(-1), undefined)
    assert.equal(rootStyle.size, 0)

    const hybrid = {...dawn, plugin: 'test.hybrid'}
    desktop = [hybrid, {...dusk, pure: true}]
    layer.refresh()
    assert.equal(pending.at(-1).args.pluginId, dusk.plugin)
    pending.at(-1).resolve({...candidate.theme, id: 'dusk'})
    await Promise.resolve()
    assert.equal(chosen.at(-1).plugin, dusk.plugin)

    disabled.add(dusk.plugin)
    desktop = [hybrid]
    layer.refresh()
    assert.equal(chosen.at(-1), undefined)
    assert.equal(storage.get(preferenceKey), 'default:')
    assert.equal(storage.has(bootKey), false)
    const restarted = installExtensionAppearance(ports)
    restarted.refresh()
    assert.equal(chosen.at(-1), undefined)
    restarted.stop()

    const otherTheme = {...dawn, plugin: 'test.other', pure: true}
    window.dispatchEvent(new CustomEvent('bilimusic-extension-theme-selected', {detail: {plugin: otherTheme.plugin, themeId: 'dawn'}}))
    desktop = [hybrid, {...otherTheme, theme: dusk.theme}, otherTheme]
    layer.refresh()
    assert.equal(pending.at(-1).args.themeId, 'dawn')
    pending.at(-1).resolve({...candidate.theme, id: 'dawn'})
    await Promise.resolve()
    assert.equal(chosen.at(-1).plugin, otherTheme.plugin)
    const reopened = installExtensionAppearance(ports)
    reopened.refresh()
    assert.equal(pending.at(-1).args.themeId, 'dawn')
    reopened.stop()

    // A new window paints before the list and full package are available.
    fixture.boot()
    const savedBoot = storage.get(bootKey)
    assert.ok(savedBoot)
    assert.equal(body.dataset.extensionTheme, otherTheme.plugin)
    let ready = false
    const starting = installExtensionAppearance({...ports, ready: () => ready})
    const requestsAtBoot = pending.length
    starting.refresh()
    assert.equal(pending.length, requestsAtBoot)
    assert.equal(storage.get(bootKey), savedBoot)
    assert.equal(rootStyle.get('--base'), document.dark.background)

    body.dataset.theme = 'light'
    starting.refresh()
    assert.equal(fixture.meta.get('content'), document.light.background)
    const forced = window.matchMedia('(forced-colors: active)')
    forced.matches = true
    forced.dispatchEvent(new Event('change'))
    assert.equal(body.dataset.extensionTheme, undefined)
    assert.equal(fixture.meta.get('content'), '#f4f6fa')
    assert.equal(storage.get(bootKey), savedBoot)
    forced.matches = false
    forced.dispatchEvent(new Event('change'))
    assert.equal(rootStyle.get('--base'), document.light.background)

    ready = true
    starting.refresh()
    assert.equal(pending.at(-1).args.themeId, 'dawn')
    assert.equal(rootStyle.get('--base'), document.light.background)
    pending.at(-1).resolve({...candidate.theme, id: 'dawn'})
    await Promise.resolve()
    assert.equal(fixture.meta.get('content'), document.light.background)
    // A confirmed uninstall clears the persisted palette.
    desktop = []
    starting.refresh()
    assert.equal(rootStyle.has('--base'), false)
    assert.equal(storage.has(bootKey), false)
    starting.stop()

    fixture.storage.set(bootKey, savedBoot)
    fixture.boot()
    const beforeList = installExtensionAppearance({...ports, ready: () => false})
    window.dispatchEvent(new CustomEvent('bilimusic-extension-theme-selected', {detail: {plugin: 'default', themeId: ''}}))
    assert.equal(body.dataset.extensionTheme, undefined)
    assert.equal(storage.has(bootKey), false)
    assert.equal(storage.get(preferenceKey), 'default:')
    beforeList.stop()
  } finally {
    layer.stop()
    for (const [key, descriptor] of Object.entries(initial)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('playback icon selectors are compatible with Chrome 66 and cover both host layouts', async () => {
  const files = ['../src/styles/extension-theme.css', '../src/app/App.tsx', '../src/large-screen/Player.tsx', '../src/large-screen/LargeScreenApp.tsx', '../src/large-screen/main.tsx']
  const [css, app, player, car, entry] = await Promise.all(files.map(file => readFile(new URL(file, import.meta.url), 'utf8')))
  assert.doesNotMatch(css, /:has\(/)
  for (const name of ['previous', 'play', 'pause', 'next', 'queue']) {
    assert.ok(css.includes(`[data-theme-icon="${name}"]`))
    assert.ok(app.includes(`<ThemeControlIcon slot="${name}"`))
    assert.ok(player.includes(`<ThemeControlIcon slot="${name}"`))
  }
  assert.ok(car.includes('<ThemeControlIcon slot="queue"'))
  assert.match(entry, /styles\/extension-theme\.css/)
  assert.match(css, /-webkit-mask:/)
})

test('immersive lyric surfaces do not inherit an opaque plugin lyric or dock background', async () => {
  const [extension, immersive, app] = await Promise.all(['../src/styles/extension-theme.css', '../src/styles/immersive.css', '../src/app/App.tsx'].map(path => readFile(new URL(path, import.meta.url), 'utf8')))
  assert.match(extension, /:is\(\.app-shell, \.desktop-lyrics-surface, \.mobile-player-surface\):not\(\.lyrics-immersive\) > \.lyrics-view/)
  assert.equal([...extension.matchAll(/:not\(\.lyrics-immersive\) > \.player-dock/g)].length, 2)
  assert.match(extension, /backgrounds~="lyrics"\] \.immersive-backdrop \{[\s\S]*?--extension-theme-backgrounds-lyrics/)
  assert.match(immersive, /\.lyrics-immersive > \.immersive-backdrop \{[^}]*inset:0/)
  assert.match(immersive, /\.lyrics-immersive \.lyrics-view \{ background:transparent/)
  assert.match(app, /desktop-lyrics-surface lyrics-immersive/)
  assert.match(app, /mobile-player-surface lyrics-immersive/)
})

test('appearance only renders a plugin theme picker when installed theme declarations exist', async () => {
  const {createRequire} = await import('node:module')
  const require = createRequire(import.meta.url)
  const {createElement} = require('react')
  const {renderToStaticMarkup} = require('react-dom/server')
  const output = await build({
    entryPoints: ['src/features/settings/PluginThemeSetting.tsx'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    jsx: 'automatic',
    loader: {'.css': 'empty'},
    external: ['../../services/pluginRegistry', '../plugins/host']
  })
  const module = {exports: {}}
  const plugin = {manifest, package: {id: manifest.id}, trusted: true, compatible: true, revoked: false}
  let installed = []
  const selectedTheme = {plugin: manifest.id, id: declaration.id}
  new Function('module', 'require', output.outputFiles[0].text)(module, id => {
    if (id === '../../services/pluginRegistry') return {usePluginStore: select => select({snapshot: {installed}})}
    if (id === '../plugins/host') return {useDesktopExtensions: select => select({selectedTheme})}
    return require(id)
  })
  const {PluginThemeSetting} = module.exports

  assert.equal(renderToStaticMarkup(createElement(PluginThemeSetting)), '')
  installed = [plugin, {...plugin, package: {id: 'demo.other'}, manifest: {...manifest, id: 'demo.other', contributes: {themes: [{...declaration, title: '另一款主题'}]}}}]
  for (const large of [false, true]) {
    const html = renderToStaticMarkup(createElement(PluginThemeSetting, {large}))
    assert.match(html, /插件主题/)
    assert.match(html, /^<details class="[^"]+">(<summary )/)
    assert.equal(html.includes('large-setting-row'), large)
    assert.doesNotMatch(html, /<button|role="combobox"/)
    assert.match(html, /data-focus="settings-plugin-theme"/)
    assert.ok(html.includes(declaration.title))
    assert.doesNotMatch(html, /另一款主题|<select/)
  }
})

test('extension palettes override component colors only while active and retain legacy engine fallbacks', async () => {
  const css = await readFile('src/styles/extension-theme.css', 'utf8')
  const palette = css.slice(0, css.indexOf(':root[data-extension-theme] :is(code'))
  const [fallback, mixed] = palette.split('@supports (color: color-mix(in srgb, white, black)) {')
  assert.ok(mixed, 'Every mixed color must be guarded by feature detection')
  assert.ok(!fallback.includes('color-mix('))
  for (const line of palette.split('\n').map(line => line.trim())) {
    if (line.startsWith(':root')) assert.ok(line.startsWith(':root[data-extension-theme]'), line)
  }
  for (const selector of ['.hero', '.primary-action', '.search-field', '.settings-card .theme-options', '.settings-card .theme-options > button.selected']) {
    assert.ok(palette.includes(`:root[data-extension-theme] ${selector}`), selector)
    assert.ok(palette.includes(`:root[data-extension-theme][data-theme="light"] ${selector}`), selector)
  }
  assert.match(palette, /\.settings-organized \.settings-icon,[\s\S]*\.settings-statistics-entry \.settings-icon/)
  assert.match(palette, /color: var\(--extension-accent-foreground, #ffffff\);\s+background: var\(--cyan\);/)
  const themedRule = selector =>
    fallback
      .split('}')
      .map(rule => rule.trim().split('{'))
      .find(([selectors]) =>
        selectors
          .split(',')
          .map(part => part.trim())
          .includes(selector)
      )?.[1] ?? ''
  for (const selector of [
    ':root[data-extension-theme] .collection-primary',
    ':root[data-extension-theme] .collection-actions > button.collection-primary',
    ':root[data-extension-theme][data-theme="light"] .collection-actions > button.collection-primary',
    ':root[data-extension-theme][data-layout="large"] .large-primary',
    ':root[data-extension-theme][data-layout="large"] .large-play',
    ':root[data-extension-theme] .primary-action',
    ':root[data-extension-theme] .recommendation-primary'
  ]) {
    const declarations = themedRule(selector)
    assert.match(declarations, /background: var\(--cyan\);/, selector)
    assert.match(declarations, /color: var\(--extension-accent-foreground, #ffffff\);/, selector)
  }
  assert.match(themedRule(':root[data-extension-theme]'), /--brand-accent: var\(--cyan\);/)
  assert.match(themedRule(':root[data-extension-theme] .collection-filters > button[aria-pressed=true]'), /color: var\(--cyan\);/)
  assert.match(themedRule(':root[data-extension-theme] input[type="checkbox"].track-select'), /--checkbox-accent: var\(--cyan\);/)
  assert.doesNotMatch(palette, /var\(--coral\)/)
  for (const [token, base] of [
    ['lyric-active', 'ink'],
    ['lyric-unsung', 'muted'],
    ['blue', 'cyan'],
    ['faint', 'muted'],
    ['range-track', 'panel-raised'],
    ['extension-accent-tint', 'panel-raised'],
    ['extension-accent-hover', 'cyan']
  ]) {
    assert.ok(fallback.includes(`--${token}: var(--${base});`))
    assert.ok(mixed.includes(`--${token}: color-mix(`))
  }
  for (const block of mixed
    .split('}')
    .map(block => block.trim())
    .filter(Boolean)) {
    const [selector, declarations] = block.split('{')
    const selectorKey = selector.trim().replaceAll('\n  ', '\n')
    const legacy = fallback
      .split('}')
      .map(rule => rule.trim().split('{'))
      .find(([selectors]) => selectors.trim() === selectorKey)?.[1]
    assert.ok(legacy, selectorKey)
    for (const declaration of declarations.trim().split('\n')) {
      const property = declaration.trim().split(':')[0]
      assert.ok(
        legacy.split('\n').some(line => line.trim().startsWith(`${property}: `) && line.includes('var(')),
        property
      )
    }
  }
})

test('word highlights follow extension palettes and separate sung words from the background blend', async () => {
  const css = await readFile('src/styles/extension-theme.css', 'utf8')
  const [, mixed] = css.split('@supports (color: color-mix(in srgb, white, black)) {')
  const dark = mixed.match(/:root\[data-extension-theme\] \{([^}]+)}/)[1]
  const light = mixed.match(/:root\[data-extension-theme\]\[data-theme="light"\] \{([^}]+)}/)[1]
  const luminance = channels => channels.reduce((sum, channel, index) => sum + (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][index], 0)
  const contrast = (a, b) => {
    const [low, high] = [luminance(a), luminance(b)].sort((a, b) => a - b)
    return (high + 0.05) / (low + 0.05)
  }
  for (const [name, rule, base, ink, muted, cyan, separation, readability] of [
    ['Nord Dark', dark, '#2e3440', '#eceff4', '#d8dee9', '#88c0d0', 2.4, 3.5],
    ['Nord Light', light, '#eceff4', '#2e3440', '#4c566a', '#4b6a91', 3.8, 2.2],
    ['Solarized Dark', dark, '#002b36', '#93a1a1', '#8b9b9d', '#2ca9a0', 2.3, 2.2],
    ['Gruvbox Dark', dark, '#282828', '#ebdbb2', '#a89984', '#fabd2f', 2.7, 3.4]
  ]) {
    const palette = {base, ink, muted, cyan}
    const rgb = token =>
      palette[token]
        .slice(1)
        .match(/../g)
        .map(channel => parseInt(channel, 16) / 255)
    const mix = (declaration, target) => {
      assert.ok(declaration, `${name} must mix ink toward ${target}`)
      const weight = Number(declaration[1]) / 100
      const other = rgb(target)
      return rgb('ink').map((channel, index) => channel * weight + other[index] * (1 - weight))
    }
    const sung = mix(rule.match(/--lyric-active: color-mix\(in srgb, var\(--ink\) (\d+)%, var\(--cyan\)\);/), 'cyan')
    const unsung = mix(rule.match(/--lyric-unsung: color-mix\(in srgb, var\(--ink\) (\d+)%, var\(--base\)\);/), 'base')
    const background = rgb('base')
    assert.ok(contrast(sung, unsung) >= separation, `${name} sung/unsung separation`)
    assert.ok(contrast(unsung, background) >= readability, `${name} unsung/background readability`)
    assert.ok(contrast(sung, background) > contrast(unsung, background), `${name} sung words have more contrast against the background`)
  }
})

test('boot restores only a six-digit image backdrop and keeps the native theme color in sync', () => {
  const initial = bootFixture()
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {value: initial.localStorage, configurable: true})
  try {
    createExtensionTheme(initial.root, initial.document).apply(candidate, false)
  } finally {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else delete globalThis.localStorage
  }
  const snapshot = JSON.parse(initial.storage.get(bootKey))
  const fixture = bootFixture([['bilimusic-theme', 'light']])
  const backdropToken = '--extension-theme-app-backdrop'
  const compositeToken = '--extension-theme-app-color'
  const restore = appBackdrop => {
    fixture.storage.set(bootKey, JSON.stringify({...snapshot, appBackdrop}))
    fixture.boot()
  }
  restore('#462719')
  assert.equal(fixture.properties.get(backdropToken), '#462719')
  assert.equal(fixture.properties.get(compositeToken), '#ded1c3')
  assert.equal(fixture.meta.get('content'), fixture.properties.get(compositeToken))
  for (const malformed of ['#abc', '#12345678', '#12345g', 'rgba(10, 20, 30, 0.2)', 'url(data:image/png;base64,a)', null, 123456, undefined]) {
    restore(malformed)
    assert.equal(fixture.properties.has(backdropToken), false)
    assert.equal(fixture.properties.has(compositeToken), false)
    assert.equal(fixture.meta.get('content'), document.light.background)
  }
})

test('runtime retains the boot backdrop and decoded image until a matching replacement is ready', async () => {
  const fixture = bootFixture()
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const imageConstructor = Object.getOwnPropertyDescriptor(globalThis, 'Image')
  Object.defineProperty(globalThis, 'Image', {value: class {}, configurable: true})
  Object.defineProperty(globalThis, 'localStorage', {value: fixture.localStorage, configurable: true})
  const backdrop = '--extension-theme-app-backdrop'
  const background = '--extension-theme-backgrounds-app'
  const images = []
  Object.assign(fixture.document, {
    createElement(tag) {
      if (tag === 'img') {
        const image = {}
        images.push(image)
        return image
      }
      return {
        getContext: () => ({
          drawImage(_image, x, y, width, height) {
            assert.deepEqual([x, y, width, height], [0, 0, 16, 16])
          },
          getImageData: () => ({data: [70, 39, 25, 255, 255, 255, 255, 0]})
        })
      }
    }
  })
  try {
    fixture.root.dataset.theme = 'light'
    fixture.root.dataset.extensionTheme = candidate.plugin
    fixture.properties.set(backdrop, '#462719')
    const theme = createExtensionTheme(fixture.root, fixture.document)
    theme.apply(candidate, false)
    assert.equal(fixture.properties.get(backdrop), '#462719')
    assert.equal(fixture.properties.has(background), false)
    images[0].onload()
    await Promise.resolve()
    assert.equal(fixture.properties.get(backdrop), '#462719')
    assert.equal(JSON.parse(fixture.storage.get(bootKey)).appBackdrop, '#462719')
    assert.equal(fixture.meta.get('content'), '#ded1c3')

    const previousImage = fixture.properties.get(background)
    const replacement = {...candidate, version: '2.0.0', theme: {...candidate.theme}}
    theme.apply(replacement, false)
    assert.equal(fixture.properties.get(background), previousImage)
    assert.equal(fixture.properties.get(backdrop), '#462719')
    assert.equal(fixture.root.dataset.extensionThemeBackgrounds.split(' ').includes('app'), true)
    theme.apply(undefined, false)
    images[1].onload()
    await Promise.resolve()
    assert.equal(fixture.properties.has(background), false)
    assert.equal(fixture.properties.has(backdrop), false)
    assert.equal(fixture.storage.has(bootKey), false)

    theme.apply(candidate, false)
    await Promise.resolve()
    fixture.root.dataset.theme = 'dark'
    theme.apply(candidate, false)
    await Promise.resolve()
    assert.equal(images.length, 2)
    assert.equal(fixture.properties.get(background), previousImage)
    assert.equal(fixture.meta.get('content'), '#271911')
  } finally {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else delete globalThis.localStorage
    if (imageConstructor) Object.defineProperty(globalThis, 'Image', imageConstructor)
    else delete globalThis.Image
  }
})

test('the themed canvas and toolbars use a continuous background during startup and selection', async () => {
  const css = await readFile('src/styles/extension-theme.css', 'utf8')
  assert.match(css, /:root\[data-extension-theme\] \.app-shell\s*\{[^}]*var\(--extension-theme-app-backdrop, var\(--base\)\)/)
  assert.doesNotMatch(css, /\.playlist-sticky-toolbar\s*\{[^}]*position:\s*static/)
  const toolbar = await readFile('src/styles/list-toolbar.css', 'utf8')
  assert.match(toolbar, /\.playlist-sticky-toolbar[^{}]*\{[^}]*position:sticky;[^}]*background:var\(--playlist-toolbar-background,var\(--base\)\)/)
})
