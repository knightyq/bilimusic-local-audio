import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {validateManifest} from '../packages/plugin-sdk/contract.mjs'
import {ICON_THEME_LIMIT, validateIconThemeDocument} from '../packages/plugin-sdk/theme.mjs'
import {buildPluginArchive, readPluginArchive} from '../packages/plugin-tools/dist/archive.js'
import {buildProject} from '../packages/plugin-tools/dist/project.mjs'
import {verifyExecutableManifest} from '../scripts/plugins/catalog.mjs'
import {isLevelZeroIconTheme} from '../scripts/plugins/scan-submission.mjs'

const corpus = JSON.parse(await readFile(new URL('./fixtures/icon-themes.json', import.meta.url)))
const id = 'bilimusic-examples.material-icons'
const metadata = JSON.parse(await readFile(`plugins/packages/${id}/plugin.json`))
const sample = await buildProject(`plugins/desktop/${id}`, {write: false})
const {files} = readPluginArchive(sample.bytes)
const entry = sample.manifest.contributes.iconThemes[0].entry
const material = JSON.parse(files.get(entry))

test('icon documents share strict structural, path and viewport validation with Rust', () => {
  for (const document of corpus.valid) assert.equal(validateIconThemeDocument(document), document)
  for (const document of corpus.invalid) assert.throws(() => validateIconThemeDocument(document), /Invalid plugin icon theme/, JSON.stringify(document))
  for (const paths of [['M0 0'.repeat(2049)], Array(17).fill('M0 0')]) {
    assert.throws(() => validateIconThemeDocument({format: 'vector-v1', icons: {play: paths}}), /Invalid plugin icon theme/)
  }
  const data = Buffer.from('{"format":"vector-v1","icons":{}}')
  const padded = Buffer.alloc(ICON_THEME_LIMIT, ' ')
  data.copy(padded)
  assert.doesNotThrow(() => buildPluginArchive(new Map([...files, [entry, padded]])))
  assert.throws(() => buildPluginArchive(new Map([...files, [entry, Buffer.concat([padded, Buffer.from(' ')])]])), /size limit/)
})

test('declarations require unique IDs, package JSON, existing files and bounded lists', () => {
  const manifest = sample.manifest
  const declaration = manifest.contributes.iconThemes[0]
  const configure = iconThemes => ({...manifest, contributes: {iconThemes}})
  assert.throws(() => validateManifest(configure([declaration, declaration])))
  assert.throws(() => validateManifest(configure(Array.from({length: 26}, (_, index) => ({...declaration, id: `theme-${index}`})))))
  for (const entry of ['assets/rounded.json', 'icons/../rounded.json', 'icons/rounded.svg']) {
    assert.throws(() => validateManifest(configure([{...declaration, entry}])))
  }
  const archive = path =>
    buildPluginArchive(
      new Map([
        ['manifest.json', Buffer.from(JSON.stringify(configure([{...declaration, entry: path}])))],
        [entry, files.get(entry)]
      ])
    )
  assert.throws(() => archive('icons/missing.json'), /Missing plugin package resource/)
  assert.doesNotThrow(() =>
    buildPluginArchive(
      new Map([
        ['manifest.json', Buffer.from(JSON.stringify(configure([{...declaration, entry: 'icons/rounded.json'}])))],
        ['icons/rounded.json', files.get(entry)]
      ])
    )
  )
})

const output = await build({
  stdin: {
    contents: "export * from './src/shared/icons'; export * from './src/services/extensionIconTheme'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  packages: 'external'
})
const module = {exports: {}}
const pending = []
const require = createRequire(import.meta.url)
new Function('require', 'module', 'exports', output.outputFiles[0].text)(name => (name === '@tauri-apps/api/core' ? {invoke: (command, args) => new Promise((resolve, reject) => pending.push({command, args, resolve, reject}))} : require(name)), module, module.exports)
const {ICON_SLOTS, ResourceIcon, Play, Heart, X, createExtensionIconTheme, useExtensionIconTheme} = module.exports
const render = (Icon, props) => renderToStaticMarkup(createElement(Icon, props))

test('Atom Material package is deterministic, L0, and covers all documented icon slots', async () => {
  const packaged = await readFile(`plugins/packages/${id}/${sample.manifest.version}.bmplugin`)
  assert.deepEqual(packaged, sample.bytes)
  assert.equal(metadata.author, 'bilimusic')
  assert.equal(sample.manifest.entry, null)
  assert.deepEqual(sample.manifest.permissions, [])
  assert.equal(isLevelZeroIconTheme(await verifyExecutableManifest(packaged, metadata, metadata.releases[0])), true)
  assert.equal(isLevelZeroIconTheme({manifest: sample.manifest, files: new Map([...files, ['views/index.html', Buffer.from('<p>view</p>')]])}), false)
  for (const contributes of [{themes: [{id: 'palette', title: 'Palette', entry: 'themes/palette.json'}]}, {...sample.manifest.contributes, themes: [{id: 'palette', title: 'Palette', entry: 'themes/palette.json'}]}]) {
    const manifest = {...sample.manifest, contributes}
    const bytes = buildPluginArchive(new Map([...files, ['manifest.json', Buffer.from(JSON.stringify(manifest))], ['themes/palette.json', Buffer.from('{}')]]))
    assert.deepEqual((await verifyExecutableManifest(bytes, metadata, metadata.releases[0])).manifest.contributes, contributes)
  }
  assert.equal(ICON_SLOTS.length, 152)
  assert.deepEqual(Object.keys(material.icons).sort(), [...ICON_SLOTS].sort())
  for (const [slot, shape] of Object.entries(material.icons)) {
    const paths = Array.isArray(shape) ? shape : [...shape.paths, ...(shape.filled ?? [])]
    assert.ok(
      paths.some(path => path.darkFill || path.darkStroke),
      slot
    )
    assert.ok(new Set(paths.flatMap(path => [path.fill, path.stroke]).filter(paint => paint?.startsWith('#'))).size >= 2, slot)
  }
  assert.equal(sample.manifest.minAppVersion, '0.5.2')
  assert.match(files.get('themes/NOTICE.txt').toString(), /Google LLC/)
  const docs = await readFile('docs/plugin-platform/ICON_THEMES.md', 'utf8')
  ICON_SLOTS.forEach(slot => assert.ok(docs.includes(`\`${slot}\``), slot))
})

test('icons preserve Lucide fallback, render mixed shapes and honor filled states and SVG props', () => {
  assert.equal(render(Play, {size: 15}), render(require('lucide-react').Play, {size: 15}))
  const theme = corpus.valid[2]
  assert.equal(render(X, {theme}), render(require('lucide-react').X))
  const normal = render(Heart, {theme, size: 18, className: 'spin', fill: 'none', 'aria-label': 'Like', style: {color: 'red'}})
  for (const attr of ['width="18"', 'viewBox="0,0,24,24"', 'fill="currentColor"', 'stroke="none"', 'lucide-heart spin', 'aria-label="Like"', 'style="color:red"', 'fill-rule="evenodd"', 'opacity="0.45"']) assert.ok(normal.includes(attr), attr)
  for (const props of [{fill: 'currentColor'}, {active: true}, {'aria-pressed': true}, {className: 'liked'}]) {
    assert.match(render(Heart, {theme, ...props}), /data-icon-filled="true"/)
  }
  const stroke = {...theme, icons: {play: ['M0 0L24 24']}, defaults: {mode: 'stroke', viewBox: '0 0 48 48'}}
  assert.match(render(Play, {theme: stroke, strokeWidth: 3}), /fill="none" stroke="currentColor" stroke-width="6"/)
  assert.match(render(Play, {theme: stroke, absoluteStrokeWidth: true, size: 12}), /stroke-width="4"/)
})

test('vector rendering keeps distinct path paints, host contrast and path widths', () => {
  const markup = render(Play, {theme: corpus.valid[3], size: 12, absoluteStrokeWidth: true})
  for (const attr of ['data-icon-multicolor="true"', 'fill="#AbC"', 'stroke="#ABCDEF"', 'stroke-width="1.5"', 'opacity="0.6"']) {
    assert.ok(markup.includes(attr), attr)
  }
  assert.match(markup, /fill:var\(--icon-theme-solid-foreground, #AbC\);stroke:var\(--icon-theme-solid-foreground, #ABCDEF\)/)
  assert.doesNotMatch(render(Play, {theme: corpus.valid[1]}), /data-icon-multicolor/)
  assert.match(render(Heart, {theme: material, active: true}), /data-icon-filled="true" data-icon-multicolor="true"/)
})

test('late switched or disabled bridge reads cannot replace the current icon pack', async () => {
  const controller = createExtensionIconTheme()
  const flush = () => new Promise(resolve => setImmediate(resolve))
  controller.refresh({plugin: id, version: '1.0.0', id: 'first'})
  controller.refresh({plugin: id, version: '1.0.0', id: 'second'})
  const [one, two] = pending.splice(0)
  assert.equal(two.args.themeId, 'second')
  two.resolve(corpus.valid[2])
  one.resolve(corpus.valid[1])
  await flush()
  assert.equal(useExtensionIconTheme.getState().document, corpus.valid[2])
  controller.refresh({plugin: id, version: '1.0.0', id: 'second'})
  controller.refresh()
  pending.shift().resolve(corpus.valid[1])
  await flush()
  assert.equal(useExtensionIconTheme.getState().document, undefined)
})

test('package icons switch variant and revision without a bridge call', () => {
  const icon = {kind: 'plugin', id: 'chart'}
  const owner = {manifest: {id: 'example.chart', contributes: {icons: [{id: 'chart', entry: 'icons/list.json', name: 'bars'}]}}, digest: 'first', iconDocuments: {'icons/list.json': {format: 'vector-v1', icons: {bars: {paths: ['M0 0L1 1'], filled: ['M2 2L3 3']}}}}}
  const count = pending.length
  assert.match(render(ResourceIcon, {owner, icon}), /M0 0L1 1/)
  assert.match(render(ResourceIcon, {owner, icon, active: true}), /M2 2L3 3/)
  assert.match(render(ResourceIcon, {owner, icon: {kind: 'host', id: 'play'}}), /lucide-play/)
  const upgraded = {...owner, digest: 'second', iconDocuments: {}}
  assert.equal(render(ResourceIcon, {owner: upgraded, icon, fallback: '默认'}), '默认')
  assert.equal(pending.length, count)
})
