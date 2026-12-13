import {templateRegistry, sampleRegistry} from './template-registry.mjs'
import {servePlayback} from './playback.mjs'
import assert from 'node:assert/strict'
import {execFile, spawn} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {createServer} from 'node:http'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {extname, isAbsolute, join, relative, resolve} from 'node:path'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {buildDesktopV4, createDesktopTrust} from '../catalog.mjs'
import {startDevelopment} from '../../../packages/plugin-tools/dist/dev.mjs'
import {generateKeys, id, prepareRegistry, prepareSource, releaseVersion, repository} from './source.mjs'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
const samples = process.argv.includes('--samples') ? process.argv[process.argv.indexOf('--samples') + 1] : undefined
if (process.argv.includes('--samples') && !samples) throw Error('Missing directory of sample .bmplugin files')
const templates = process.argv.includes('--templates') ? process.argv[process.argv.indexOf('--templates') + 1] : undefined
if (process.argv.includes('--templates') && !templates) throw Error('Missing external template directory')
const queueProbe = process.argv.includes('--queue')
const development = process.argv.includes('--development-settings')
const platform = {darwin: 'darwin', linux: 'linux', win32: 'windows'}[process.platform]
if (!platform) throw Error('Run on macOS, Linux, or Windows with the default desktop WebView')
const seconds = () => Math.floor(Date.now() / 1000)
const output = join(repository, 'artifacts/plugin-framework-optimization', development ? 'm4' : 'm3', 'native')
await mkdir(output, {recursive: true})
const run = await mkdtemp(join(output, platform + '-'))
console.log('Native acceptance evidence: ' + run)
const keyDirectory = join(run, 'keys')
await mkdir(keyDirectory, {mode: 0o700})
const keys = await generateKeys(keyDirectory)
const standardProbe = development ? 'settings-probe.mjs' : 'probe.mjs'
const desktopProbe = queueProbe ? 'queue-probe.mjs' : standardProbe
async function packages() {
  if (samples) return sampleRegistry(run, samples)
  if (templates) return templateRegistry(run, templates)
  return prepareRegistry(run)
}
const extended = Boolean(templates || samples)
const [source, {registry, packageSha256}] = await Promise.all([prepareSource(run, {probe: extended ? 'template-probe.mjs' : desktopProbe}), packages()])
let identifier = 'app.resonance.plugin-native-qa-' + randomBytes(8).toString('hex')
const target = resolve(repository, process.env.CARGO_TARGET_DIR || 'src-tauri/target')
const binary = join(target, 'debug', windows ? 'bilimusic-desktop.exe' : 'bilimusic-desktop')
const contentTypes = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml'}
let app, authorSession, deadline, shortCatalog, longCatalog, rotatedCatalog, nextTrust
let active = {}
let boundaryHits = 0
let resolveReport
const report = new Promise(resolve => {
  resolveReport = resolve
})

async function readWorkers() {
  if (windows) {
    const command = `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${app.pid}" | Where-Object { $_.CommandLine -like '*--bilimusic-plugin-worker*' } | ForEach-Object { $_.ProcessId }`
    const {stdout} = await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {timeout: 7000, windowsHide: true})
    return stdout.trim().split(/\s+/).filter(Boolean).map(Number)
  }
  const {stdout} = await exec('/bin/ps', ['-axo', 'pid=,ppid=,command='], {timeout: 3000})
  return stdout.split('\n').flatMap(line => {
    const [pid, parent] = line.trim().split(/\s+/, 2)
    return Number(parent) === app.pid && /\s--bilimusic-plugin-worker(?:\s|$)/.test(line) ? [Number(pid)] : []
  })
}

async function issueTrust(epoch) {
  const trust = join(run, `trust-${epoch}.json`)
  await createDesktopTrust({
    output: trust,
    recoveryPrivateKey: keys.root.privatePath,
    publicKey: (epoch === 1 ? keys.old : keys.new).publicPath,
    epoch,
    notBefore: seconds() - 15,
    expiresAt: seconds() + 3600
  })
  return trust
}

function catalog(epoch, revision, expiresAt, previous) {
  const output = join(run, `catalog-${epoch}-${revision}`)
  return buildDesktopV4({
    source: registry,
    output,
    trust: join(run, `trust-${epoch}.json`),
    recoveryPublicKey: keys.root.publicPath,
    privateKey: (epoch === 1 ? keys.old : keys.new).privatePath,
    revision,
    expiresAt,
    previous,
    firstRelease: !previous
  }).then(() => output)
}

const editProject = join(run, 'plugin')
const editManifest = join(editProject, 'manifest.json')
const editEntry = join(editProject, 'code/main.mjs')
const writeProbeCode = (number, migration = '') =>
  writeFile(
    editEntry,
    `
export function activate(sdk) {
  sdk.commands.bind('read', async () => ({build: ${number}, settings: (await sdk.settings.read()).values}))
  sdk.commands.bind('snapshot', () => sdk.settings.read())
  sdk.extensions.provide({id:'lyrics',contract:'catalog.lyrics-search',version:1}, ({method,input}) =>
    method === 'search' ? [{id:7,title:input.title,artist:input.artist,synced:'[00:01.00]独立歌词来源'}] : []
  )
}
${migration}
`
  )
let buildNumber = 0
async function setupDevelopment() {
  const manifest = JSON.parse(await readFile(editManifest, 'utf8'))
  manifest.hostApiVersion = 2
  delete manifest.minWebView
  manifest.permissions = [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
  manifest.contributes = {
    providers: [{id: 'lyrics', title: '独立歌词来源', contract: 'catalog.lyrics-search', version: 1}],
    commands: ['read', 'snapshot'].map(id => ({id, title: id})),
    configuration: {
      settingsVersion: 1,
      fields: [
        {key: 'enabled', label: '在探索页显示', scope: 'device', type: 'boolean', default: false},
        {key: 'size', label: '每页条数', scope: 'account', type: 'integer', min: 1, max: 60, default: 10},
        {key: 'title', label: '列表标题', scope: 'account', type: 'string', maxLength: 32, default: '我的榜单'},
        {key: 'layout', label: '排版方式', scope: 'device', type: 'enum', values: ['单栏', '双栏'], default: '单栏'}
      ]
    }
  }
  await writeFile(editManifest, JSON.stringify(manifest))
  await writeProbeCode(buildNumber)
  authorSession = await startDevelopment(editProject, {onUpdate: update => console.log('Author build:', update.version), onError: error => console.error(error.message)})
  identifier = 'app.resonance.plugin-dev-' + authorSession.env.BILIMUSIC_PLUGIN_DEV_SESSION
}

async function phase(name) {
  switch (name) {
    case 'save':
      await writeProbeCode(++buildNumber)
      return {buildNumber}
    case 'bad-migration':
    case 'successful-migration': {
      const manifest = JSON.parse(await readFile(editManifest, 'utf8'))
      const config = manifest.contributes.configuration
      config.settingsVersion = 2
      config.fields.find(field => field.key === 'size' || field.key === 'page_size').key = 'page_size'
      if (name === 'bad-migration') config.fields.push({key: 'accent', label: '强调色', scope: 'device', type: 'boolean', default: true})
      await writeFile(editManifest, JSON.stringify(manifest))
      const code = name === 'bad-migration' ? 'export function migrateSettings() { throw new Error("candidate rejected") }' : 'export function migrateSettings({values}) { const {size, ...retained} = values; return size === undefined ? retained : {...retained, page_size: size + 2} }'
      await writeProbeCode(++buildNumber, code)
      return {buildNumber}
    }
    case 'short': {
      const expiresAt = seconds() + (queueProbe || extended ? 180 : 16)
      deadline = expiresAt * 1000
      shortCatalog = await catalog(1, 1, expiresAt)
      active = {primary: shortCatalog, mirror: shortCatalog}
      return {expiresAt}
    }
    case 'suspend':
      active = {}
      assert.ok(deadline > Date.now(), 'the runtime expired before the suspension test')
      // Windows still crosses the cutoff offline. POSIX additionally suspends the native process.
      if (windows) return {suspendedAcrossExpiry: false}
      app.kill('SIGSTOP')
      try {
        await delay(Math.max(0, deadline - Date.now()) + 600)
      } finally {
        app.kill('SIGCONT')
      }
      return {suspendedAcrossExpiry: true}
    case 'long':
      longCatalog = await catalog(1, 2, seconds() + 300, shortCatalog)
      active = {primary: longCatalog, mirror: longCatalog}
      break
    case 'fence':
      active = {primary: longCatalog, mirror: 'fence'}
      break
    case 'rotated':
      rotatedCatalog = await catalog(2, 1, seconds() + 300, longCatalog)
      active = {primary: longCatalog, mirror: rotatedCatalog}
      break
    case 'crash': {
      const workers = await readWorkers()
      assert.equal(workers.length, 1)
      process.kill(workers[0], 'SIGKILL')
      break
    }
    case 'revoked':
      await writeFile(join(registry, 'registry.json'), JSON.stringify({schemaVersion: 1, revoked: [{id, version: releaseVersion}]}))
      active = {primary: await catalog(2, 2, seconds() + 300, rotatedCatalog), mirror: rotatedCatalog}
      break
    default:
      throw Error('Unknown fixture phase')
  }
  return {}
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, origin)
  const json = data => response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(data))
  try {
    if (queueProbe && url.pathname === '/__qa/sample.wav') return servePlayback(request, response)
    if (url.pathname === '/__qa/phase' && request.method === 'POST') return json(await phase(url.searchParams.get('kind')))
    if (url.pathname === '/__qa/workers') return json(await readWorkers())
    if (url.pathname === '/__qa/forbidden') {
      boundaryHits++
      return response.writeHead(200).end('Unexpected navigation')
    }
    if (url.pathname === '/__qa/report' && request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      const result = JSON.parse(body)
      response.writeHead(204).end()
      resolveReport(result)
      return
    }
    const published = /^\/(primary|mirror)\/plugin-registry\/(.*)$/.exec(url.pathname)
    const directory = published ? active[published[1]] : join(source, 'dist')
    if (!directory) return response.writeHead(503).end()
    const path = published ? published[2] : url.pathname.slice(1) || 'index.html'
    if (!/^[a-zA-Z0-9_./-]+$/.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) return response.writeHead(404).end()
    if (directory === 'fence' && path !== 'trust-desktop.json') return response.writeHead(404).end()
    const filename = directory === 'fence' ? nextTrust : resolve(directory, path)
    const subpath = relative(directory, filename)
    if (directory !== 'fence' && (!subpath || isAbsolute(subpath) || subpath.startsWith('..'))) return response.writeHead(404).end()
    const bytes = await readFile(filename)
    response.writeHead(200, {'content-type': contentTypes[extname(filename)] ?? 'application/octet-stream', 'cache-control': 'no-store'}).end(bytes)
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(error)
    response.writeHead(error.code === 'ENOENT' ? 404 : 500).end()
  }
})
await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
const origin = 'http://127.0.0.1:' + server.address().port

function spawnBuild(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {env, cwd: source, stdio: 'inherit', windowsHide: true})
    child.once('error', reject)
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(Error(`${command} exited with ${code ?? signal}`))))
  })
}

let timer
try {
  if (development) await setupDevelopment()
  await spawnBuild(process.execPath, [join(source, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'vite-native-probe.mts'], {
    ...process.env,
    TAURI_ENV_PLATFORM: platform,
    VITE_BILIMUSIC_EXTERNAL_PLUGINS: '1'
  })
  await spawnBuild('cargo', ['build', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--features', 'external-desktop-plugins', '--bin', 'bilimusic-desktop'], {
    ...process.env,
    CARGO_TARGET_DIR: target,
    CARGO_INCREMENTAL: '0',
    TAURI_CONFIG: JSON.stringify({identifier, ...(extended ? {version: '0.6.0'} : {}), build: {devUrl: origin}}),
    BILIMUSIC_PLUGIN_PUBLIC_KEY: '',
    BILIMUSIC_PLUGIN_RECOVERY_PUBLIC_KEY: '',
    BILIMUSIC_PLUGIN_DESKTOP_PUBLIC_KEY: '',
    BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY: keys.root.raw,
    BILIMUSIC_PLUGIN_REGISTRY_URL: origin + '/primary/plugin-registry/',
    BILIMUSIC_PLUGIN_REGISTRY_MIRROR_URL: origin + '/mirror/plugin-registry/',
    BILIMUSIC_PLUGIN_STATS_URL: origin + '/stats/',
    ...authorSession?.env
  })
  if (!development) {
    await issueTrust(1)
    nextTrust = await issueTrust(2)
  }
  const binarySha256 = createHash('sha256')
    .update(await readFile(binary))
    .digest('hex')
  app = spawn(binary, {cwd: source, stdio: 'inherit'})
  const result = await Promise.race([
    report,
    new Promise((_resolve, reject) => {
      app.once('error', reject)
      app.once('exit', (code, signal) => reject(Error(`Native application exited with ${code ?? signal}`)))
      timer = setTimeout(() => reject(Error('Native acceptance timed out')), 90000)
    })
  ])
  await writeFile(
    join(run, 'native-report.json'),
    JSON.stringify(
      {
        platform,
        identifier,
        binarySha256,
        packageSha256,
        boundaryHits,
        ...result
      },
      null,
      2
    ) + '\n'
  )
  assert.ok(!result.error, result.error)
  assert.equal(boundaryHits, 0)
  if (samples) {
    assert.equal(result.disposed, true)
    assert.ok(result.samples.some(row => row.tabSwitch))
    assert.equal(result.samples.length, Object.keys(packageSha256).length)
  } else if (templates) {
    assert.equal(result.templates.length, 4)
    assert.ok(result.templates.every(item => item.clicked && item.disposed))
  } else if (queueProbe) {
    assert.equal(result.events.length, 12)
    assert.equal(result.resolved.length, 11)
    assert.equal(result.pageClosed, true)
  } else if (development) {
    assert.equal(result.reloadMs.length, 20)
    assert.ok(result.p95Ms <= 3000, 'P95 exceeds 3000 ms')
    assert.equal(result.settingsRollback, true)
    assert.equal(result.lyricsProvider, true)
  } else {
    assert.equal(result.workerCount, 0)
    assert.equal(result.pageClosed, true)
    assert.equal(result.abnormalExitRecovered, true)
  }
  console.log(JSON.stringify(result))
} finally {
  clearTimeout(timer)
  if (app?.pid && app.exitCode === null && app.signalCode === null) {
    if (windows) {
      await exec('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], {timeout: 7000, windowsHide: true}).catch(() => app.kill())
    } else {
      for (const pid of await readWorkers().catch(() => [])) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch (error) {
          if (error.code !== 'ESRCH') console.error('Could not stop test worker:', error)
        }
      }
      app.kill()
    }
  }
  await authorSession?.stop()
  server.closeAllConnections()
  server.close()
  await rm(keyDirectory, {recursive: true, force: true})
}
