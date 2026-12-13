import {generateKeyPairSync} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {initializeProject} from '../../packages/plugin-tools/dist/cli.mjs'
import {buildProject} from '../../packages/plugin-tools/dist/project.mjs'
import {buildCatalog, getPublicKeyBytes, verifyDistribution} from './catalog.mjs'
import {compareVersions} from './schema.mjs'

const repository = fileURLToPath(new URL('../../', import.meta.url))
const maturePlugins = ['bilimusic.bili', 'bilimusic.qq', 'bilimusic.netease', 'bilimusic.feed', 'bilimusic.daily', 'bilimusic-examples.lantern']
const examples = {
  'audio-waveform': {name: '音频波形', description: '读取授权的音频，查看波形和样本频率。'},
  'file-converter': {name: '表格格式转换', description: '用文件句柄读取表格并导出 CSV。'}
}
const chapters = {name: '章节编辑器', description: '通过当前播放分 P 的章节接口预览、编辑和保存章节。'}
const json = value => JSON.stringify(value, null, 2) + '\n'

async function addPlugin(source, project, {version, metadata, changelog}) {
  const bundle = await buildProject(project, {version, write: false})
  const {id, format, version: releaseVersion, hostApiVersion, minAppVersion, platforms, permissions, dependencies, minWebView} = bundle.manifest
  const target = join(source, 'packages', id)
  await mkdir(target, {recursive: true})
  const file = join(target, 'plugin.json')
  const existing = await readFile(file, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error
    return {id, author: id.split('.')[0], category: 'tool', keywords: [], ...metadata, releases: []}
  })
  existing.releases.push({format, version: releaseVersion, hostApiVersion, minAppVersion, platforms, permissions, ...(dependencies && {dependencies}), ...(minWebView && {minWebView}), changelog: [changelog]})
  existing.releases.sort((left, right) => compareVersions(right.version, left.version))
  await writeFile(join(target, releaseVersion + '.bmplugin'), bundle.bytes, {flag: 'wx'})
  await writeFile(file, json(existing))
  return {id, version: releaseVersion, sha256: bundle.sha256}
}

export async function createLocalCatalog(directory, {sourcePath = join(repository, 'plugins'), desktopPath = join(repository, 'plugins/desktop'), toolkitPath = join(repository, 'packages/plugin-tools'), migrations = maturePlugins, platforms = ['macos', 'windows', 'linux']} = {}) {
  const output = directory ? resolve(directory) : await mkdtemp(join(tmpdir(), 'bilimusic-plugin-validation-'))
  if (directory) await mkdir(output, {mode: 0o700})
  const source = join(output, 'source')
  const privateKeyPath = join(output, 'signing.pem')
  const publicKeyPath = join(output, 'public.pem')
  const baseDirectory = join(output, 'revision-1')
  const candidateDirectory = join(output, 'revision-2')
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const expiresAt = Math.floor(Date.now() / 1000) + 86_400
  const chapterPath = join(output, 'chapter-editor')
  try {
    await mkdir(source)
    for (const name of ['registry.json', 'authors', 'packages', 'assets', 'organizations.json']) {
      await cp(join(sourcePath, name), join(source, name), {recursive: true}).catch(error => {
        if (!['assets', 'organizations.json'].includes(name) || error.code !== 'ENOENT') throw error
      })
    }
    await writeFile(privateKeyPath, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600, flag: 'wx'})
    await writeFile(publicKeyPath, publicKey.export({type: 'spki', format: 'pem'}), {flag: 'wx'})
    await writeFile(join(source, 'authors', 'test-author.json'), json({id: 'test-author', name: '本机验证作者', description: '使用公开 SDK 开发的本机验证插件。'}), {flag: 'wx'})
    await initializeProject(chapterPath, {id: 'test-author.chapters', platforms})
    const firstChapter = await addPlugin(source, chapterPath, {metadata: chapters, changelog: '公开模板的初始章节解析规则。'})
    const config = {source, privateKey: privateKeyPath, expiresAt, publishV3: true}
    await buildCatalog({...config, output: baseDirectory, revision: 1, firstRelease: true})

    const release = []
    for (const id of migrations) release.push(await addPlugin(source, join(desktopPath, id), {changelog: '使用支持全端的可执行插件包。'}))
    for (const [name, metadata] of Object.entries(examples)) {
      release.push(await addPlugin(source, join(toolkitPath, 'examples', name), {metadata, changelog: '使用公开 SDK 的独立插件示例。'}))
    }
    await cp(join(toolkitPath, 'examples/chapters-update/timeline.js'), join(chapterPath, 'code/timeline.js'))
    release.push(await addPlugin(source, chapterPath, {version: '1.0.1', metadata: chapters, changelog: '识别附带小数秒的章节时间。'}))
    await buildCatalog({...config, output: candidateDirectory, revision: 2, previous: baseDirectory})
    await verifyDistribution({directory: candidateDirectory, publicKey: publicKeyPath, verifyV3: true})
    return {directory: output, baseDirectory, candidateDirectory, publicKey: getPublicKeyBytes(publicKey).toString('base64'), publicKeyPath, firstChapter, release}
  } finally {
    await rm(privateKeyPath, {force: true})
  }
}

export async function serveLocalCatalog(registry, port = 0, initialRevision = 2) {
  if (![1, 2].includes(initialRevision)) throw new Error('Choose revision 1 or 2')
  let revision = initialRevision
  const server = createServer(async (request, response) => {
    const method = request.method
    const url = new URL(request.url, 'http://127.0.0.1')
    if (method === 'GET' || method === 'HEAD') {
      const prefix = '/plugin-registry/'
      const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : ''
      if (path && /^[A-Za-z0-9_./-]+$/.test(path) && path.split('/').every(part => part && !part.startsWith('.'))) {
        const directory = revision === 1 ? registry.baseDirectory : registry.candidateDirectory
        const data = await readFile(join(directory, path)).catch(() => undefined)
        if (data) {
          const mime = path.endsWith('.json') ? 'application/json' : 'application/octet-stream'
          response.writeHead(200, {'content-type': mime, 'content-length': data.length, 'cache-control': 'no-store'})
          response.end(method === 'HEAD' ? undefined : data)
          return
        }
      }
    }
    // This test switch selects the previously signed candidate. It never edits or signs a package.
    if (method === 'POST' && url.pathname === '/activate-candidate') {
      revision = 2
      response.writeHead(204).end()
      return
    }
    response.writeHead(404).end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const address = 'http://127.0.0.1:' + server.address().port
  const url = address + '/plugin-registry/'
  return {
    url,
    activateCandidate: address + '/activate-candidate',
    env: {
      BILIMUSIC_PLUGIN_PUBLIC_KEY: registry.publicKey,
      BILIMUSIC_PLUGIN_REGISTRY_URL: url,
      BILIMUSIC_PLUGIN_REGISTRY_MIRROR_URL: url,
      BILIMUSIC_PLUGIN_STATS_URL: url
    },
    close: () => new Promise(resolve => server.close(resolve))
  }
}

async function main() {
  const {values} = parseArgs({
    options: {
      output: {type: 'string'},
      serve: {type: 'boolean'},
      port: {type: 'string', default: '0'},
      revision: {type: 'string', default: '2'},
      desktop: {type: 'string'},
      'registry-source': {type: 'string'}
    }
  })
  const port = Number(values.port)
  const revision = Number(values.revision)
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || ![1, 2].includes(revision)) throw new Error('Invalid --port or --revision')
  const registry = await createLocalCatalog(values.output ?? process.env.BILIMUSIC_PLUGIN_LOCAL_DIRECTORY, {
    desktopPath: values.desktop,
    sourcePath: values['registry-source']
  })
  if (!values.serve) {
    console.log(json(registry))
    return
  }
  const server = await serveLocalCatalog(registry, port, revision)
  console.log(json({...registry, url: server.url, activateCandidate: server.activateCandidate, env: server.env}))
  process.on('SIGINT', () => {
    void server.close()
  })
  process.on('SIGTERM', () => {
    void server.close()
  })
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
