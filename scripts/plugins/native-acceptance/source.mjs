import {createHash, generateKeyPairSync} from 'node:crypto'
import {copyFile, cp, lstat, mkdir, readFile, symlink, writeFile} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {buildProject} from '../../../packages/plugin-tools/dist/project.mjs'
import {PLUGIN_PLATFORMS} from '../../../packages/plugin-sdk/contract.mjs'
import {getPublicKeyBytes} from '../catalog.mjs'
import {addArtworkFixture, addArtworkTransport} from './artwork.mjs'

const exec = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
export const id = 'native-qa.page'
export const releaseVersion = '1.0.0'
export const repository = fileURLToPath(new URL('../../../', import.meta.url))
const json = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export async function prepareSource(directory, {mobile = false, probe = 'probe.mjs', checkArtwork = false, checkBusiness = false, checkClipboard = false, nodeModules = join(repository, 'node_modules')} = {}) {
  const {stdout} = await exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {cwd: repository, maxBuffer: 8 * 1024 * 1024})
  const originals = Array.from(new Set(stdout.split('\0').filter(Boolean))).sort()
  const source = join(directory, 'source')
  const sourceDigests = {}
  for (const path of originals) {
    const original = join(repository, path)
    const file = await lstat(original).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (!file?.isFile()) continue
    const copy = join(source, path)
    const bytes = await readFile(original)
    await mkdir(dirname(copy), {recursive: true})
    await writeFile(copy, bytes)
    sourceDigests[path] = sha256(bytes)
  }
  await symlink(nodeModules, join(source, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  await copyFile(join(here, probe), join(source, 'native-probe.mjs'))
  if (checkBusiness) await copyFile(join(here, 'business-transport.mjs'), join(source, 'native-business-transport.mjs'))
  if (checkClipboard)
    await writeFile(
      join(source, 'native-dialog-transport.mjs'),
      `
import {ask as actualAsk} from 'fixture-real-dialog'
export * from 'fixture-real-dialog'
export function ask(message, options) {
  const ownRequest = /^插件 native-qa\\.clipboard 请求[读写][取入]此设备的剪贴板。$/.test(message)
  return ownRequest ? Promise.resolve(true) : actualAsk(message, options)
}
`
    )
  await writeFile(
    join(source, 'vite-native-probe.mts'),
    `
import {defineConfig, mergeConfig} from 'vite'
import {resolve} from 'node:path'
import base from './vite.config'
export default defineConfig(env => mergeConfig(base(env), {
  plugins: [{
    name: 'native-plugin-acceptance',
    ${
      checkBusiness || checkClipboard
        ? `enforce: 'pre',
    resolveId(id) {
      ${
        checkBusiness
          ? `if (id === '@tauri-apps/api/core') return resolve('native-business-transport.mjs')
      if (id === 'fixture-real-tauri') return resolve('node_modules/@tauri-apps/api/core.js')`
          : ''
      }
      ${
        checkClipboard
          ? `if (id === '@tauri-apps/plugin-dialog') return resolve('native-dialog-transport.mjs')
      if (id === 'fixture-real-dialog') return resolve('node_modules/@tauri-apps/plugin-dialog/dist-js/index.js')`
          : ''
      }
    },`
        : ''
    }
    transformIndexHtml: {
      order: 'pre',
      handler: html => html.replace('</body>', '<script type="module" src="/native-probe.mjs"></script></body>')
    }
  }]
}))
`
  )
  const manifest = join(source, 'src-tauri/Cargo.toml')
  if (!mobile) {
    const cargo = await readFile(manifest, 'utf8')
    await writeFile(manifest, cargo.replace('crate-type = ["staticlib", "cdylib", "rlib"]', 'crate-type = ["rlib"]'))
  }
  const stateFile = join(source, 'src-tauri/src/interface/plugin_platform.rs')
  const lib = join(source, 'src-tauri/src/lib.rs')
  const library = await readFile(lib, 'utf8')
  const register = '            interface::plugin_platform::extension_dispatch,'
  if (!library.includes(register)) throw Error('Extension command registration is missing')
  await writeFile(
    stateFile,
    (await readFile(stateFile, 'utf8')) +
      `
#[tauri::command]
pub fn fixture_account(
    database: State<'_, crate::infrastructure::database::Database>,
    uid: i64,
) -> Result<(), String> {
    database.switch(Some(uid), None)
}

#[tauri::command]
pub async fn fixture_runtime_instances(host: State<'_, PluginHost>) -> Result<usize, PluginFailure> {
    Ok(host.instances.lock().await.len())
}
`
  )
  await writeFile(
    lib,
    library.replace(
      register,
      register +
        '\n            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]\n            interface::plugin_platform::fixture_runtime_instances,\n            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]\n            interface::plugin_platform::fixture_account,'
    )
  )
  if (checkArtwork || checkBusiness) await addArtworkTransport(source)
  await json(join(directory, 'source-digests.json'), sourceDigests)
  return source
}

export async function prepareRegistry(directory, {checkPlatforms = false, checkFilePicker = false, checkClipboard = false, checkArtwork = false, checkFault = false, checkBusiness = false} = {}) {
  const targets = PLUGIN_PLATFORMS
  const registry = join(directory, 'registry-source')
  const project = join(directory, 'plugin')
  const packages = join(registry, 'packages', id)
  const authors = join(registry, 'authors')
  await Promise.all([packages, authors, join(project, 'code'), join(project, 'views')].map(path => mkdir(path, {recursive: true})))
  const manifest = {
    format: 'bmplugin/1',
    hostApiVersion: 1,
    id,
    version: releaseVersion,
    minAppVersion: '0.4.8',
    platforms: targets,
    entry: 'code/main.js',
    permissions: [{name: 'views.open'}],
    minWebView: Object.fromEntries(targets.map(platform => [platform, '1'])),
    contributes: {
      commands: ['open', 'read'].map(id => ({id, title: id, placements: ['plugin.tools']})),
      views: [{id: 'probe', title: '原生页面验收', entry: 'views/index.html', presentation: 'page'}]
    }
  }
  await json(join(project, 'manifest.json'), manifest)
  await writeFile(
    join(project, 'code/main.mjs'),
    `
export function activate(sdk) {
  let report
  sdk.commands.bind('open', input => { report = null; return sdk.views.open('probe', input) })
  sdk.commands.bind('read', () => report)
  sdk.views.handle('probe', { report(data) { report = data; return true } })
}
`
  )
  await writeFile(join(project, 'views/index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>原生页面验收</title><main></main><script type="module" src="main.js"></script></html>')
  await copyFile(join(here, 'page.mjs'), join(project, 'views/main.mjs'))
  const bundle = await buildProject(project, {write: false})
  const {format, hostApiVersion, version, minAppVersion, platforms, permissions, minWebView} = bundle.manifest
  await json(join(authors, 'native-qa.json'), {id: 'native-qa', name: '本机验收', description: '原生宿主测试插件'})
  await json(join(registry, 'registry.json'), {schemaVersion: 1, revoked: []})
  await json(join(packages, 'plugin.json'), {
    id,
    author: 'native-qa',
    name: '原生页面验收',
    description: '验证导航和插件回收',
    category: 'tool',
    keywords: [],
    releases: [{format, hostApiVersion, version, minAppVersion, platforms, permissions, minWebView, changelog: ['本机验收。']}]
  })
  await writeFile(join(packages, version + '.bmplugin'), bundle.bytes)
  const futureId = 'native-qa.future-page'
  const futureMinimum = Object.fromEntries(targets.map(platform => [platform, '999999999']))
  const futurePackage = join(registry, 'packages', futureId)
  await mkdir(futurePackage, {recursive: true})
  await json(join(project, 'manifest.json'), {...manifest, id: futureId, minWebView: futureMinimum})
  const {bytes: futureBytes} = await buildProject(project, {write: false})
  await json(join(futurePackage, 'plugin.json'), {
    id: futureId,
    author: 'native-qa',
    name: '较新引擎要求',
    description: '验证宿主拒绝当前 WebView 无法运行的签名包',
    category: 'tool',
    keywords: [],
    releases: [{format, hostApiVersion, version, minAppVersion, platforms, permissions, minWebView: futureMinimum, changelog: ['本机验收。']}]
  })
  await writeFile(join(futurePackage, version + '.bmplugin'), futureBytes)
  const optionalId = 'native-qa.optional-page'
  const optionalPermissions = [{name: 'views.open', required: false}]
  const optionalPackage = join(registry, 'packages', optionalId)
  await mkdir(optionalPackage, {recursive: true})
  await json(join(project, 'manifest.json'), {...manifest, id: optionalId, minWebView: futureMinimum, permissions: optionalPermissions, contributes: {...manifest.contributes, commands: [{id: 'check', title: '检查页面能力'}]}})
  const firstSource = await readFile(join(project, 'code/main.mjs'))
  await writeFile(
    join(project, 'code/main.mjs'),
    `
export function activate(sdk) {
  sdk.commands.bind('check', async () => {
    const {capabilities} = await sdk.host.getInfo()
    const code = await sdk.views.open('probe').then(() => null, error => error.code)
    return {page: capabilities['views.open'], code}
  })
}`
  )
  const {bytes: optionalBytes} = await buildProject(project, {write: false})
  await json(join(optionalPackage, 'plugin.json'), {
    id: optionalId,
    author: 'native-qa',
    name: '可选页面能力',
    description: '验证引擎条件只影响对应页面',
    category: 'tool',
    keywords: [],
    releases: [{format, hostApiVersion, version, minAppVersion, platforms, permissions: optionalPermissions, minWebView: futureMinimum, changelog: ['本机验收。']}]
  })
  await writeFile(join(optionalPackage, version + '.bmplugin'), optionalBytes)
  await writeFile(join(project, 'code/main.mjs'), firstSource)
  await json(join(project, 'manifest.json'), manifest)
  if (checkFilePicker) {
    const pluginId = 'native-qa.file-reader'
    const permissions = [{name: 'files.read', scope: {types: ['text/plain']}}]
    const destination = join(registry, 'packages', pluginId)
    await mkdir(destination, {recursive: true})
    await json(join(project, 'manifest.json'), {
      format,
      hostApiVersion: 2,
      id: pluginId,
      version,
      minAppVersion,
      platforms,
      entry: 'code/main.js',
      permissions,
      contributes: {commands: [{id: 'read', title: '读取验收文件', placements: ['plugin.tools']}]}
    })
    await writeFile(
      join(project, 'code/main.mjs'),
      `
export function activate(sdk) {
  sdk.commands.bind('read', async () => {
    const [selection] = await sdk.files.pick({mode: 'open', types: ['text/plain']})
    const data = await sdk.files.read(selection.file, {offset: 1, length: 3})
    await sdk.files.release(selection.file)
    let released = false
    try { await sdk.files.read(selection.file, {length: 1}) }
    catch (error) { released = error.code === 'stale_context' || error.code === 'permission_denied' }
    return {name: selection.name, size: selection.size, bytes: Array.from(data), pathExposed: 'path' in selection, released}
  })
}`
    )
    const {bytes} = await buildProject(project, {write: false})
    await json(join(destination, 'plugin.json'), {
      id: pluginId,
      author: 'native-qa',
      name: '文件读取验收',
      description: '使用系统文件选择器读取限定范围的字节',
      category: 'tool',
      keywords: [],
      releases: [{format, hostApiVersion: 2, version, minAppVersion, platforms, permissions, changelog: ['本机验收。']}]
    })
    await writeFile(join(destination, version + '.bmplugin'), bytes)
  }
  if (checkClipboard) {
    const pluginId = 'native-qa.clipboard'
    const platforms = ['ios']
    const permissions = ['clipboard.read', 'clipboard.write'].map(name => ({name, scope: {types: ['text']}}))
    const destination = join(registry, 'packages', pluginId)
    await mkdir(destination, {recursive: true})
    await json(join(project, 'manifest.json'), {
      format,
      hostApiVersion: 2,
      id: pluginId,
      version,
      minAppVersion,
      platforms,
      entry: 'code/main.js',
      permissions,
      contributes: {commands: [{id: 'roundtrip', title: '验证剪贴板', placements: ['plugin.tools']}]}
    })
    await writeFile(
      join(project, 'code/main.mjs'),
      `
export function activate(sdk) {
  sdk.commands.bind('roundtrip', async () => {
    const {capabilities} = await sdk.host.getInfo()
    await sdk.clipboard.write({type: 'text', value: 'BiliMusic QA · 剪贴板'})
    const value = await sdk.clipboard.read({type: 'text'})
    return {value, capabilities}
  })
}`
    )
    const {bytes} = await buildProject(project, {write: false})
    await json(join(destination, 'plugin.json'), {
      id: pluginId,
      author: 'native-qa',
      name: '剪贴板验收',
      description: '测试 iOS 原生剪贴板',
      category: 'tool',
      keywords: [],
      releases: [{format, hostApiVersion: 2, version, minAppVersion, platforms, permissions, changelog: ['本机验收。']}]
    })
    await writeFile(join(destination, version + '.bmplugin'), bytes)
  }
  if (checkPlatforms) {
    const logic = `export function activate(sdk) {
  sdk.commands.bind('show', async () => {
    await sdk.views.publishSlot('ranking', {status: 'ready', rows: [{id: 'sample', title: '平台验证'}]})
    return 'ranking-ready'
  })
}`
    await writeFile(join(project, 'code/main.mjs'), logic)
    for (const [pluginId, platforms] of [
      ['native-qa.ranking', targets],
      ['native-qa.desktop-only', ['macos', 'windows', 'linux']]
    ]) {
      const manifest = {
        format,
        hostApiVersion: 2,
        id: pluginId,
        version,
        minAppVersion,
        platforms,
        entry: 'code/main.js',
        permissions: [{name: 'views.contribute'}],
        contributes: {
          commands: [{id: 'show', title: '显示榜单', placements: ['plugin.tools']}],
          slots: [{id: 'ranking', title: '平台验证', placement: 'explore.rankings', template: 'rankedList'}]
        }
      }
      await json(join(project, 'manifest.json'), manifest)
      const {bytes} = await buildProject(project, {write: false})
      const destination = join(registry, 'packages', pluginId)
      await mkdir(destination, {recursive: true})
      await json(join(destination, 'plugin.json'), {
        id: pluginId,
        author: 'native-qa',
        name: pluginId,
        description: '验证插件作者声明的平台及宿主榜单能力',
        category: 'tool',
        keywords: [],
        releases: [{format, hostApiVersion: 2, version, minAppVersion, platforms, permissions: manifest.permissions, changelog: ['本机验收。']}]
      })
      await writeFile(join(destination, version + '.bmplugin'), bytes)
    }
  }
  if (checkPlatforms || checkBusiness) {
    await json(join(authors, 'bilimusic.json'), {id: 'bilimusic', name: 'BiliMusic', description: '本机迁移验收'})
    let pluginDirectory = join(repository, 'plugins/desktop')
    if (checkBusiness) {
      const fixtureDirectory = join(directory, 'business-plugins')
      await mkdir(fixtureDirectory)
      for (const name of ['shared', 'bilimusic.daily', 'bilimusic.feed']) {
        await cp(join(pluginDirectory, name), join(fixtureDirectory, name), {recursive: true})
      }
      pluginDirectory = fixtureDirectory
      const dailyPage = join(pluginDirectory, 'bilimusic.daily/views/main.mjs')
      await writeFile(
        dailyPage,
        (await readFile(dailyPage, 'utf8')) +
          `
view.on('fixtureOpenReplacement', async () => {
  document.querySelector('button[title="更换 B 站视频"]')?.click()
  const modal = document.querySelector('#choices')
  const start = performance.now()
  while (performance.now() - start < 6000 && !modal.querySelector('.replacement-result')) {
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  const rect = modal.getBoundingClientRect()
  await view.request('fixture-modal', {open: modal.open, top: rect.top, bottom: rect.bottom, height: innerHeight,
    results: modal.querySelectorAll('.replacement-result').length, pageTransform: getComputedStyle(document.documentElement).transform})
})
`
      )
      const logicPath = join(pluginDirectory, 'bilimusic.daily/code/main.mjs')
      const logic = await readFile(logicPath, 'utf8')
      const binding = '  sdk.views.handle(VIEW, {'
      if (!logic.includes(binding)) throw Error('Daily recommendation view handlers moved')
      await writeFile(
        logicPath,
        logic.replace(
          binding,
          `  let fixtureModal
  sdk.commands.bind('fixture-modal', () => fixtureModal)
${binding}
    'fixture-modal'(report) { fixtureModal = report; return true },`
        )
      )
      const manifestPath = join(pluginDirectory, 'bilimusic.daily/manifest.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      manifest.contributes.commands.push({id: 'fixture-modal', title: '检查更换视频弹窗'})
      await json(manifestPath, manifest)
    }
    for (const id of ['bilimusic.daily', 'bilimusic.feed']) {
      const {bytes, manifest} = await buildProject(join(pluginDirectory, id), {write: false})
      const {format, version, hostApiVersion, platforms, minAppVersion, permissions} = manifest
      const destination = join(registry, 'packages', id)
      await mkdir(destination, {recursive: true})
      await json(join(destination, 'plugin.json'), {
        id,
        author: 'bilimusic',
        name: id,
        description: '验证迁移后的实际页面',
        category: 'recommendation',
        keywords: [],
        releases: [{format, version, hostApiVersion, platforms, minAppVersion, permissions, changelog: ['本机验收。']}]
      })
      await writeFile(join(destination, version + '.bmplugin'), bytes)
    }
  }
  if (checkFault) {
    const permissions = []
    for (const [name, body] of [
      ['loop', 'for (;;) {}'],
      ['ping', 'return "responsive"']
    ]) {
      const pluginId = 'native-qa.' + name
      const destination = join(registry, 'packages', pluginId)
      await mkdir(destination, {recursive: true})
      await json(join(project, 'manifest.json'), {
        format,
        hostApiVersion: 2,
        id: pluginId,
        version,
        minAppVersion,
        platforms,
        entry: 'code/main.js',
        permissions,
        contributes: {commands: [{id: name, title: name, placements: ['plugin.tools']}]}
      })
      await writeFile(
        join(project, 'code/main.mjs'),
        `export function activate(sdk) {
  sdk.commands.bind(${JSON.stringify(name)}, function () { ${body} })
}`
      )
      const {bytes} = await buildProject(project, {write: false})
      await json(join(destination, 'plugin.json'), {
        id: pluginId,
        author: 'native-qa',
        name: pluginId,
        description: '验收失控插件的中断和主应用响应',
        category: 'tool',
        keywords: [],
        releases: [{format, hostApiVersion: 2, version, minAppVersion, platforms, permissions, changelog: ['本机验收。']}]
      })
      await writeFile(join(destination, version + '.bmplugin'), bytes)
    }
  }
  if (checkArtwork) await addArtworkFixture(registry, project)
  return {registry, packageSha256: bundle.sha256}
}

export async function generateKeys(directory) {
  return Object.fromEntries(
    await Promise.all(
      ['root', 'old', 'new'].map(async name => {
        const {privateKey, publicKey} = generateKeyPairSync('ed25519')
        const privatePath = join(directory, name + '.pem')
        const publicPath = join(directory, name + '.pub')
        await writeFile(privatePath, privateKey.export({format: 'pem', type: 'pkcs8'}), {flag: 'wx', mode: 0o600})
        await writeFile(publicPath, publicKey.export({format: 'pem', type: 'spki'}), {flag: 'wx'})
        return [name, {privatePath, publicPath, raw: getPublicKeyBytes(publicKey).toString('base64')}]
      })
    )
  )
}
