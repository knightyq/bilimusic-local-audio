import {deepStrictEqual, doesNotThrow, equal, match, notEqual, rejects, throws} from 'node:assert/strict'
import {createPublicKey, verify} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {createSdk, encodeSdkValue} from '../plugin-sdk/sdk.mjs'
import {PLUGIN_PLATFORMS, validateManifest} from '../plugin-sdk/contract.mjs'
import {PLUGIN_VIEW_TARGETS} from '../plugin-sdk/webview.mjs'
import {buildPluginArchive, LIMITS, readPluginArchive} from './dist/archive.js'
import {desktopDevelopmentCommands, initializeProject, runCli} from './dist/cli.mjs'
import {startDevelopment} from './dist/dev.mjs'
import type {DevelopmentUpdate} from './dist/dev.mjs'
import {buildProject} from './dist/project.mjs'
import {readEditedChapters as readUpdatedChapters} from './examples/chapters-update/timeline.js'

async function independentProject(t) {
  const working = await mkdtemp(join(tmpdir(), 'bilimusic-sdk-author-'))
  t.after(() => rm(working, {recursive: true, force: true}))
  await initializeProject(working, {id: 'test-author.chapters', platforms: ['macos']})
  return working
}

test('initializes, validates, tests and reproducibly bundles an independent author project', async t => {
  const working = await independentProject(t)
  await stat(join(working, 'vendor/plugin-sdk/sdk.mjs'))
  await stat(join(working, 'vendor/plugin-sdk/dist/sdk.d.mts'))
  await stat(join(working, 'vendor/plugin-sdk/permissions.mjs'))
  await runCli(['validate'], working)
  await runCli(['test'], working)
  const first = await buildProject(working)
  const second = await buildProject(working, {write: false})
  deepStrictEqual(await readFile(first.path), second.bytes)
  equal(first.sha256, second.sha256)
  const {manifest, files} = readPluginArchive(first.bytes)
  equal(manifest.id, 'test-author.chapters')
  deepStrictEqual([...files.keys()], ['code/main.js', 'manifest.json', 'views/editor/editor.js', 'views/editor/index.html', 'views/editor/style.css'])
  match(files.get('code/main.js')!.toString(), /@bilimusic\/plugin-sdk/)
  match(files.get('views/editor/editor.js')!.toString(), /__bilimusicPluginView/)
  await rejects(initializeProject(working, {id: 'test.overwrite'}), /empty project directory/)
})

test('normalizes package metadata and rejects corrupt and unsafe ZIP layouts', async t => {
  const working = await independentProject(t)
  const bytes = Buffer.from((await buildProject(working, {write: false})).bytes)
  const {files} = readPluginArchive(bytes)
  deepStrictEqual(buildPluginArchive(new Map([...files].reverse())), bytes)
  const copy = (input: Uint8Array) => Buffer.from(input)
  const badRecord = copy(bytes)
  badRecord.writeUInt16LE(1, 6)
  throws(() => readPluginArchive(badRecord), /metadata differ/)
  const centralAt = bytes.readUInt32LE(bytes.length - 6)
  const badPath = copy(bytes)
  badPath.write('../', centralAt + 46)
  throws(() => readPluginArchive(badPath), /package path/)
  const symlink = copy(bytes)
  symlink.writeUInt32LE(0xa1ff0000, centralAt + 38)
  throws(() => readPluginArchive(symlink), /regular files/)
  const corrupt = copy(bytes)
  corrupt[30 + bytes.readUInt16LE(26) + 5] ^= 0xff
  throws(() => readPluginArchive(corrupt))
  files.set('views/editor/../../proxy.js', Buffer.from(''))
  throws(() => buildPluginArchive(files), /package path/)
})

test('enforces the entry source window only when a manifest declares code', () => {
  const manifest = {id: 'test.entry-source', version: '1.0.0', format: 'bmplugin/1', hostApiVersion: 2, minAppVersion: '0.5.0', platforms: ['macos'], entry: 'code/main.js', permissions: []}
  const packageFiles = source =>
    new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['code/main.js', source]
    ])
  doesNotThrow(() => buildPluginArchive(packageFiles(Buffer.alloc(LIMITS.entrySource, 0x20))))
  throws(() => buildPluginArchive(packageFiles(Buffer.concat([Buffer.alloc(LIMITS.entrySource, 0x20), Buffer.from(' ')]))), /entry source exceeds its limit: code\/main\.js \(\d+ bytes, limit \d+ bytes\)/)
  throws(() => buildPluginArchive(packageFiles(Buffer.alloc(0))), /entry source is empty/)
  throws(() => buildPluginArchive(packageFiles(Buffer.from([0xff, 0xfe]))), /not valid UTF-8/)
  const withAsset = packageFiles(Buffer.from('export function activate() {}\n'))
  withAsset.set('assets/data.bin', Buffer.alloc(LIMITS.entrySource + 1))
  doesNotThrow(() => buildPluginArchive(withAsset))
  const themeOnly = new Map([['manifest.json', Buffer.from(JSON.stringify({...manifest, entry: null}))]])
  doesNotThrow(() => buildPluginArchive(themeOnly))
})

test('compiles the same plugin page down to the declared Android and car browser baselines', async t => {
  const working = await independentProject(t)
  const manifestPath = join(working, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const file = 'views/compatibility.js'
  await writeFile(join(working, 'views/compatibility.mjs'), 'export const value = window.fixture?.label ?? "fallback"')
  for (const platform of ['android', 'car']) {
    await writeFile(manifestPath, JSON.stringify({...manifest, platforms: [platform]}))
    const {bytes} = await buildProject(working, {write: false})
    const page = readPluginArchive(bytes).files.get(file)!.toString()
    equal(page.includes('?.'), platform === 'android')
    equal(page.includes('??'), platform === 'android')
    match(page, /window\.fixture/)
  }
})

test('scaffolds one repeatable all-platform package and validates optional WebView requirements', async t => {
  const working = await mkdtemp(join(tmpdir(), 'bilimusic-sdk-portable-'))
  t.after(() => rm(working, {recursive: true, force: true}))
  const manifest = await initializeProject(working, {id: 'test-author.portable'})
  deepStrictEqual(manifest.platforms, PLUGIN_PLATFORMS)
  deepStrictEqual(Object.keys(PLUGIN_VIEW_TARGETS), PLUGIN_PLATFORMS)
  const minWebView = {macos: '19620.1.1.11.8', windows: '120', linux: '2.48', ios: '8618.1', android: '110', car: '74', harmony: '6.0'}
  await writeFile(join(working, 'manifest.json'), JSON.stringify({...manifest, minWebView}))
  const built = await buildProject(working, {write: false})
  deepStrictEqual(readPluginArchive(built.bytes).manifest.minWebView, minWebView)
  equal((await buildProject(working, {write: false})).sha256, built.sha256)
  const nested = join(working, 'deeper', 'checkout')
  await mkdir(nested, {recursive: true})
  for (const name of ['manifest.json', 'code', 'views']) await cp(join(working, name), join(nested, name), {recursive: true})
  equal((await buildProject(nested, {write: false})).sha256, built.sha256)
  for (const badMinimum of [{}, {car: '74.0.00'}, {car: '74\n'}, {car: 74}, {web: '91'}]) {
    throws(() => validateManifest({...manifest, minWebView: badMinimum}), {field: 'minWebView'})
  }
  throws(() => validateManifest({...manifest, platforms: ['car'], minWebView: {ios: '8618'}}), {field: 'minWebView'})
  throws(() => validateManifest({...manifest, contributes: {}, minWebView}), {field: 'minWebView'})
})

test('development watcher publishes a second v4 release and preserves it after a malformed edit', async t => {
  const working = await independentProject(t)
  const changes: DevelopmentUpdate[] = []
  const errors: Error[] = []
  const development = await startDevelopment(working, {onUpdate: entry => changes.push(entry), onError: error => errors.push(error)})
  t.after(development.stop)
  const key = createPublicKey({type: 'spki', format: 'der', key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(development.publicKey, 'base64')])})
  async function assertCatalogue(revision) {
    const trust = (await (await fetch(new URL('trust-desktop.json', development.url))).json()) as {payload: string; signature: string}
    const authority = Buffer.from(trust.payload, 'base64')
    equal(verify(null, authority, key, Buffer.from(trust.signature, 'base64')), true)
    const online = createPublicKey({type: 'spki', format: 'der', key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from((JSON.parse(authority.toString()) as {publicKey: string}).publicKey, 'base64')])})
    const {payload, signature} = (await (await fetch(new URL('catalog-v4.json', development.url))).json()) as {payload: string; signature: string}
    const bytes = Buffer.from(payload, 'base64')
    equal(verify(null, bytes, online, Buffer.from(signature, 'base64')), true)
    equal((JSON.parse(bytes.toString()) as {revision: number}).revision, revision)
    const index = await fetch(new URL('index-v4.json', development.url))
    deepStrictEqual(Buffer.from(await index.arrayBuffer()), bytes)
  }
  const until = async check => {
    for (let i = 0; i < 60; i++) {
      if (check()) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('Development watcher did not react within three seconds')
  }
  await assertCatalogue(1)
  equal((await fetch(new URL('/plugin-registry/catalog-v4.json', development.url))).status, 404)
  const path = join(working, 'views', 'editor', 'index.html')
  await writeFile(path, (await readFile(path, 'utf8')).replace('章节编辑器', '新版章节编辑器'))
  await until(() => changes.length === 2)
  const edit = changes[1]
  equal(edit.version, '1.0.1')
  notEqual(changes[0].sha256, edit.sha256)
  await assertCatalogue(2)
  const bytes = Buffer.from(await (await fetch(new URL(`packages/test-author.chapters/1.0.1/${edit.sha256}.bmplugin`, development.url))).arrayBuffer())
  match(readPluginArchive(bytes).files.get('views/editor/index.html')!.toString(), /新版章节编辑器/)
  equal(await development.refresh(), undefined)
  await writeFile(join(working, 'manifest.json'), '{')
  await until(() => errors.length > 0)
  await assertCatalogue(2)
})

async function loadAuthorLogic(directory, request, version?) {
  const bundle = await buildProject(directory, {write: false, version})
  const {manifest, files} = readPluginArchive(bundle.bytes)
  const sdkModule = new URL('../plugin-sdk/sdk.mjs', import.meta.url)
  const source = files.get(manifest.entry!)!.toString().replaceAll('"@bilimusic/plugin-sdk"', JSON.stringify(sdkModule.href))
  const plugin = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const {sdk, dispatch} = createSdk({request})
  await plugin.activate(sdk, {reason: 'command'})
  return {dispatch, bundle}
}

test('the separately built chapter update owns the changed parsing behavior', async t => {
  const working = await independentProject(t)
  const update = fileURLToPath(new URL('./examples/chapters-update/timeline.js', import.meta.url))
  const requests: [string, unknown][] = []
  const transport = (method, args) => {
    requests.push([method, args])
    return true
  }
  const original = await loadAuthorLogic(working, transport)
  const view = {id: 'editor', action: 'save', window: 'view', payload: {editToken: 'edit', timeline: '0:01.250|序曲'}}
  await rejects(original.dispatch('view', view), {code: 'invalid_argument'})
  equal(requests.length, 0)
  await cp(update, join(working, 'code', 'timeline.js'))
  const next = await loadAuthorLogic(working, transport, '1.0.1')
  notEqual(next.bundle.sha256, original.bundle.sha256)
  equal(await next.dispatch('view', view), true)
  deepStrictEqual(requests, [['chapters.commit', [{editToken: 'edit', entries: [{startMs: 1250, title: '序曲'}]}]]])
})

test('the chapter update example parses milliseconds and pipe separators without ambiguous backtracking', () => {
  deepStrictEqual(readUpdatedChapters('0:01.250|序曲'), [{startMs: 1250, title: '序曲'}])
  deepStrictEqual(readUpdatedChapters('1:02:03.5 标题'), [{startMs: 3_723_500, title: '标题'}])
  deepStrictEqual(readUpdatedChapters('12:34 标题'), [{startMs: 754_000, title: '标题'}])
  deepStrictEqual(readUpdatedChapters('1:23 |标题'), [{startMs: 83_000, title: '标题'}])
  deepStrictEqual(readUpdatedChapters(`1:23 ${'标'.repeat(160)}`), [{startMs: 83_000, title: '标'.repeat(160)}])
  for (const timeline of ['1:23', '1:23 ', '1:23.4567 标题', '1:60 标题', '1234:56 标题', '1:23.4.5 标题', '-1:23 标题']) {
    throws(() => readUpdatedChapters(timeline), /需要时间和标题/, timeline)
  }
  throws(() => readUpdatedChapters('1:60:00 标题'), /需要时间和标题/)
  throws(() => readUpdatedChapters(`1:23 ${'标'.repeat(161)}`), /标题过长/)
  throws(() => readUpdatedChapters(`${'9'.repeat(100000)}:00 标题`), /需要时间和标题/)
})

test('external file and waveform examples exercise only the documented SDK', async () => {
  const example = name => fileURLToPath(new URL(`./examples/${name}/`, import.meta.url))
  const writes: {data: Buffer; commit?: boolean}[] = []
  const input = new TextEncoder().encode('歌手\ttwo,three\n"four"\tfive')
  const files = await loadAuthorLogic(example('file-converter'), (method, args) => {
    switch (method) {
      case 'host.getInfo':
        return {limits: {fileChunkBytes: 4}}
      case 'files.pick':
        return [{file: args[0].mode, name: 'sample.tsv', mime: 'text/plain'}]
      case 'files.read': {
        const {offset, length} = args[1]
        return encodeSdkValue(input.subarray(offset, offset + length))
      }
      case 'files.write': {
        const data = Buffer.from(args[1].$bytes, 'base64')
        writes.push({data, ...args[2]})
        return {size: args[2].offset + data.length, committed: args[2].commit}
      }
      case 'files.release':
        return null
      default:
        throw Error(`Unexpected file SDK operation: ${method}`)
    }
  })
  const shown = (await files.dispatch('view', {id: 'converter', action: 'select', window: 'open'})) as {preview: string}
  equal(shown.preview, '歌手,"two,three"\r\n"""four""",five')
  await files.dispatch('view', {id: 'converter', action: 'export', window: 'open'})
  equal(Buffer.concat(writes.map(chunk => chunk.data)).toString(), shown.preview)
  equal(writes.filter(chunk => chunk.commit).length, 1)
  equal(writes.at(-1)!.commit, true)
  await rejects(files.dispatch('view', {id: 'converter', action: 'export', window: 'another'}), {code: 'not_found'})

  const audio = await loadAuthorLogic(example('audio-waveform'), (method, args) => {
    if (method === 'host.requestPermission') return args[0] === 'audio.current' ? 'granted' : 'denied'
    if (method === 'audio.sample') return encodeSdkValue({bytes: Uint8Array.of(0, 0x40, 0, 0x80), channels: 1, sampleRate: 8_000, durationMs: 1})
    throw Error(`Unexpected audio SDK operation: ${method}`)
  })
  const peak = await audio.dispatch('view', {id: 'waveform', action: 'current', window: 'audio'})
  deepStrictEqual(peak, {peaks: [0.5, 1], channels: 1, sampleRate: 8_000, durationMs: 1})
  await rejects(audio.dispatch('view', {id: 'waveform', action: 'microphone', window: 'audio'}), {code: 'permission_denied'})
})

test('dev provides copyable commands for Unix and PowerShell with the isolated desktop ID', () => {
  const commands = desktopDevelopmentCommands({
    BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY: 'temporaryKey=',
    BILIMUSIC_PLUGIN_DEV_SESSION: 'author-demo',
    BILIMUSIC_PLUGIN_REGISTRY_URL: 'http://127.0.0.1:12345/plugin-registry/',
    BILIMUSIC_PLUGIN_REGISTRY_MIRROR_URL: 'http://127.0.0.1:12345/plugin-registry/'
  })
  equal(commands.identifier, 'app.resonance.plugin-dev-author-demo')
  match(commands.sh, /^env .*BILIMUSIC_PLUGIN_DEV_SESSION='author-demo'.* npm run tauri -- dev$/)
  match(commands.powershell, /^\$env:.*REGISTRY_URL = 'http:\/\/127\.0\.0\.1:12345\/plugin-registry\/';.* npm run tauri -- dev$/)
})

test('standard entries reject missing, ambiguous, privileged and non-default modules', async t => {
  const root = await independentProject(t)
  const fixture = JSON.parse(await readFile(new URL('../../tests/fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
  const {manifest} = fixture.manifestCases.find(item => item.id === 'standard')
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest))
  await rm(join(root, 'code'), {recursive: true})
  await mkdir(join(root, 'code'))
  await writeFile(join(root, 'code/main.ts'), 'export function activate(){}')
  const ui = join(root, 'code/ui.ts')
  const compile = () => buildProject(root, {write: false})
  await rejects(compile, /one source file/)
  await writeFile(ui, 'export const Page=()=>{}')
  await rejects(compile, /default view/)
  for (const specifier of ['node:fs', '@bilimusic/plugin-sdk']) {
    await writeFile(ui, 'import "' + specifier + '"; export default ()=>{}')
    await rejects(compile, /Standard UI cannot import/)
  }
  await writeFile(join(root, 'code/ui.js'), 'export default ()=>{}')
  await rejects(compile, /one source file/)
})
