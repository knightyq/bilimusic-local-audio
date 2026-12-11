import assert from 'node:assert/strict'
import {spawn, execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {createServer} from 'node:http'
import {mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join, relative} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {buildDesktopV4, createDesktopTrust} from '../catalog.mjs'
import {artworkResponses} from './artwork.mjs'
import {servePlayback} from './playback.mjs'
import {generateKeys, prepareRegistry, prepareSource, repository} from './source.mjs'

const serial = process.argv[2]
assert.match(serial ?? '', /^emulator-\d+$/, 'Pass an Android emulator serial number')
const edition = process.argv[3]
assert.ok(edition === undefined || edition === '--large-screen' || edition === '--tablet')
const replay = process.argv[4]
if (replay !== undefined) assert.match(replay, /^android-emulator-[a-zA-Z0-9]{6}$/, 'Pass a local fixture directory name')
const withoutPrivatePage = process.argv[5] === '--without-private-page'
const car = edition === '--large-screen'
const checkFilePicker = process.env.BILIMUSIC_QA_FILE_PICKER === '1'
const checkArtwork = process.env.BILIMUSIC_QA_ARTWORK === '1'
const checkPlayback = process.env.BILIMUSIC_QA_PLAYBACK === '1'
const checkFault = checkPlayback || process.env.BILIMUSIC_QA_FAULT === '1'
const checkBusiness = process.env.BILIMUSIC_QA_BUSINESS === '1'
const artwork = artworkResponses()
const sdk = process.env.ANDROID_HOME ?? join(homedir(), 'Library/Android/sdk')
const adb = (...args) => execFileSync(join(sdk, 'platform-tools/adb'), ['-s', serial, ...args], {timeout: 25000})
const property = key => adb('shell', 'getprop', key).toString().trim()
assert.equal(property('ro.kernel.qemu'), '1', 'The fixture can only install on an emulator')
assert.equal(property('ro.product.cpu.abi'), 'arm64-v8a')
assert.ok(Number(property('ro.build.version.sdk')) >= 26)
const base = join(repository, 'artifacts/plugin-framework-optimization/acceptance-fixes')
const nodeModules = process.env.BILIMUSIC_QA_NODE_MODULES ?? join(repository, 'node_modules')
const lock = JSON.parse(await readFile(join(repository, 'package-lock.json'), 'utf8'))
const cli = JSON.parse(await readFile(join(nodeModules, '@tauri-apps/cli/package.json'), 'utf8'))
assert.equal(cli.version, lock.packages['node_modules/@tauri-apps/cli'].version, 'Install the project locked Tauri CLI')
await mkdir(base, {recursive: true})
const run = await mkdtemp(join(base, 'android-emulator-'))
console.log('Android emulator evidence: ' + run)
const build = await prepareFixture(replay)
const {source, packageSha256, market, prefix, keys} = build
// The platform selector derives the Car platform from the edition's application ID.
const id = build.id
assert.ok(!adb('shell', 'pm', 'list', 'packages', id).toString().split(/\r?\n/).includes(`package:${id}`), 'Use a dedicated emulator without the fixture application')
let boundaryHits = 0
let rendererPid
let appPid
const fixtureFile = '/sdcard/Download/BiliMusic-QA.txt'
let publishReport
const report = new Promise(resolve => {
  publishReport = resolve
})
function pid(name) {
  try {
    return adb('shell', 'pidof', name).toString().trim()
  } catch {
    return undefined
  }
}
function tapNode(layout, attribute) {
  const node = layout.split('<node ').find(entry => entry.split('>', 1)[0].includes(attribute))
  const bounds = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
  if (!bounds) return false
  const [, left, top, right, bottom] = bounds.map(Number)
  adb('shell', 'input', 'tap', String(Math.round((left + right) / 2)), String(Math.round((top + bottom) / 2)))
  return true
}
const server = createServer(async (request, response) => {
  response.setHeader('access-control-allow-origin', '*')
  const pathname = new URL(request.url, 'http://localhost').pathname
  try {
    if (checkPlayback && pathname === '/__qa/audio.wav') return servePlayback(request, response)
    if ((checkArtwork || checkBusiness) && pathname.startsWith('/__qa/art/')) return artwork.serve(pathname, response)
    if (pathname === '/__qa/forbidden') {
      boundaryHits++
      return response.writeHead(204).end()
    }
    if (pathname === '/__qa/view-open' && request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      const {click} = JSON.parse(body)
      await delay(500)
      appPid = pid(id)
      rendererPid = pid(id + ':plugin_renderer')
      await writeFile(join(run, 'plugin-page.png'), adb('exec-out', 'screencap', '-p'))
      assert.ok(Number.isFinite(click.x) && Number.isFinite(click.y))
      adb('shell', 'input', 'tap', String(Math.round(click.x)), String(Math.round(click.y)))
      return response.writeHead(204).end()
    }
    if (checkFilePicker && pathname === '/__qa/file-select' && request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      const {click} = JSON.parse(body)
      assert.ok(Number.isFinite(click.x) && Number.isFinite(click.y))
      adb('shell', 'input', 'tap', String(Math.round(click.x)), String(Math.round(click.y)))
      for (let attempt = 0; attempt < 4; attempt++) {
        await delay(300)
        const layout = adb('exec-out', 'uiautomator', 'dump', '/dev/tty').toString()
        await writeFile(join(run, 'system-file-picker.xml'), layout)
        if (layout.includes('text="BiliMusic-QA.txt"')) {
          await writeFile(join(run, 'system-file-picker.png'), adb('exec-out', 'screencap', '-p'))
          assert.ok(tapNode(layout, 'text="BiliMusic-QA.txt"'))
          return response.writeHead(204).end()
        }
        if (tapNode(layout, 'text="Downloads"')) continue
        if (layout.includes('text="Recent"')) tapNode(layout, 'content-desc="Show roots"')
      }
      return response.writeHead(422).end('系统文件选择器未显示验收文件')
    }
    if (/^\/__qa\/screenshot\/(daily|feed|replacement|artwork)$/.test(pathname) && request.method === 'POST') {
      await writeFile(join(run, pathname.split('/').at(-1) + '-page.png'), adb('exec-out', 'screencap', '-p'))
      return response.writeHead(204).end()
    }
    if (pathname === '/__qa/report' && request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      response.writeHead(204).end()
      publishReport(JSON.parse(body))
      return
    }
    const path = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : ''
    if (!/^[\w./-]+$/.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) return response.writeHead(404).end()
    const bytes = await readFile(join(market, path))
    response.writeHead(200, {'content-type': 'application/octet-stream', 'cache-control': 'no-store'}).end(bytes)
  } catch (error) {
    response.writeHead(error.code === 'ENOENT' ? 404 : 500).end(pathname.startsWith('/__qa/') ? error.message : undefined)
  }
})
await new Promise((resolve, reject) => server.listen(build.port ?? 0, '127.0.0.1', resolve).once('error', reject))
const port = server.address().port
const origin = `http://127.0.0.1:${port}`
const env = {
  ...process.env,
  ANDROID_HOME: sdk,
  NDK_HOME: join(sdk, 'ndk/27.2.12479018'),
  CARGO_NET_OFFLINE: 'true',
  CARGO_INCREMENTAL: '0',
  CARGO_PROFILE_DEV_DEBUG: '0',
  CARGO_TARGET_DIR: process.env.BILIMUSIC_QA_ANDROID_TARGET ?? join(run, 'target'),
  TAURI_BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY: keys?.root.raw,
  TAURI_BILIMUSIC_PLUGIN_QA_ORIGIN: origin,
  TAURI_BILIMUSIC_PLUGIN_REGISTRY_URL: origin + prefix,
  TAURI_BILIMUSIC_PLUGIN_REGISTRY_MIRROR_URL: origin + prefix,
  VITE_BILIMUSIC_EXTERNAL_PLUGINS: '1',
  TAURI_ENV_PLATFORM: 'android',
  VITE_BILIMUSIC_PLUGIN_QA_REPORT: origin,
  VITE_BILIMUSIC_QA_PLAYBACK: checkPlayback ? '1' : '0',
  VITE_BILIMUSIC_QA_BUSINESS: checkBusiness ? '1' : '0',
  VITE_BILIMUSIC_PLUGIN_QA_LAYOUT: car ? 'car' : edition === '--tablet' ? 'tablet' : 'phone'
}
const runTool = (program, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(program, args, {env, cwd: source, stdio: 'inherit'})
    child.once('error', reject)
    child.once('exit', code => (code === 0 ? resolve() : reject(Error('Android tool exited with ' + code))))
  })
const runNode = (...args) => runTool(process.execPath, args)
const tauri = (...args) => runTool('npm', ['run', 'tauri', '--', 'android', ...args])
const deadline = new AbortController()
let reverse = false
let installed = false
let fixtureSeeded = false
try {
  const apk = build.apk ?? (await buildApk())
  adb('reverse', `tcp:${port}`, `tcp:${port}`)
  reverse = true
  adb('install', apk)
  installed = true
  if (checkFilePicker) {
    adb('shell', 'test', '!', '-e', fixtureFile)
    adb('shell', 'mkdir', '-p', '/sdcard/Download')
    adb('shell', 'printf ABCDE > ' + fixtureFile)
    fixtureSeeded = true
    adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file://' + fixtureFile)
  }
  adb('shell', 'am', 'start', '-n', `${id}/.MainActivity`)
  const result = await Promise.race([
    report,
    delay(checkArtwork ? 180000 : 90000, null, {signal: deadline.signal}).then(() => {
      throw Error('Android plugin run timed out')
    })
  ])
  const finalPid = pid(id)
  await writeFile(join(run, 'native-report.json'), JSON.stringify({...result, appPid, rendererPid, finalPid, boundaryHits, packageSha256, replay, artworkRequests: checkArtwork || checkBusiness ? artwork.report() : undefined}, null, 2))
  assert.equal(result.error, undefined, JSON.stringify(result))
  if (withoutPrivatePage) {
    assert.equal(result.acceptedRanking, true)
    assert.equal(result.rejectedDesktopOnly, true)
    assert.equal(result.rejectedRequiredPage, true)
    assert.equal(pid(id + ':plugin_renderer'), undefined)
  } else {
    assert.ok(appPid && rendererPid && rendererPid !== appPid, 'The plugin surface did not use a separate process')
    assert.equal(appPid, finalPid)
  }
  assert.equal(boundaryHits, 0)
  if (checkBusiness) assert.ok(result.business.daily && result.business.feed)
  if (checkArtwork) {
    assert.equal(result.artwork.cycles, 50)
    assert.ok(artwork.report().cancelled > 0, 'Artwork request was not cancelled')
  }
  console.log(withoutPrivatePage ? 'Signed Android ranking executed without a private WebView' : 'Signed Android plugin rendered in a separate process inside the main application')
} finally {
  deadline.abort()
  try {
    await writeFile(join(run, 'android-logcat.log'), adb('logcat', '-d', '-t', '1200'))
  } catch (error) {
    console.warn('Unable to save Android logcat:', error.message)
  }
  if (fixtureSeeded) adb('shell', 'rm', fixtureFile)
  if (installed) adb('uninstall', id)
  if (reverse) adb('reverse', '--remove', `tcp:${port}`)
  server.closeAllConnections()
  server.close()
}

async function buildApk() {
  const configPath = join(source, 'src-tauri/tauri.android.conf.json')
  const config = JSON.parse(await readFile(car ? join(source, 'src-tauri/tauri.large-screen.conf.json') : configPath, 'utf8'))
  await writeFile(configPath, JSON.stringify({...config, identifier: id, build: {...config.build, beforeBuildCommand: ''}}))
  await runNode(join(source, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'vite-native-probe.mts', ...(car ? ['--mode', 'large-screen'] : []))
  await runNode('scripts/tauri.mjs', 'icon', 'assets/android/icon.json', '--output', 'src-tauri/.android-icons')
  await tauri('init', '--ci', '--skip-targets-install')
  await runNode('scripts/android-prepare.mjs', ...(car ? ['--large-screen'] : []))
  await tauri('build', '--debug', '--ci', '--target', 'aarch64', '--apk', '--features', 'external-desktop-plugins')
  const apkRoot = join(source, 'src-tauri/gen/android/app/build/outputs/apk')
  const apks = (await readdir(apkRoot, {recursive: true})).filter(name => name.endsWith('.apk'))
  assert.equal(apks.length, 1)
  const apk = join(apkRoot, apks[0])
  await writeFile(join(run, 'build-receipt.json'), JSON.stringify({id, layout: edition, port, prefix, packageSha256, apk: relative(run, apk)}, null, 2))
  return apk
}

async function prepareFixture(replay) {
  if (replay) {
    const existing = join(base, replay)
    const receipt = JSON.parse(await readFile(join(existing, 'build-receipt.json'), 'utf8'))
    assert.equal(edition, receipt.layout)
    assert.match(receipt.id, car ? /^app\.bilimusic\.large$/ : /^app\.bilimusic\.extensionqa\.p[a-f0-9]{12}$/)
    assert.match(receipt.prefix, /^\/qa-[a-f0-9]{24}\/plugin-registry\/$/)
    assert.match(receipt.apk, /^source\/src-tauri\/gen\/android\/app\/build\/outputs\/apk\/[\w-]+\/debug\/[\w-]+\.apk$/)
    assert.ok(Number.isInteger(receipt.port) && receipt.port >= 1024 && receipt.port <= 65535)
    return {...receipt, apk: join(existing, receipt.apk), market: join(existing, 'market')}
  }
  const keyDirectory = join(run, 'keys')
  await mkdir(keyDirectory, {mode: 0o700})
  const [source, {registry, packageSha256}, keys] = await Promise.all([prepareSource(run, {mobile: true, probe: 'ios-probe.mjs', nodeModules, checkArtwork, checkBusiness}), prepareRegistry(run, {checkPlatforms: true, checkFilePicker, checkArtwork, checkFault, checkBusiness}), generateKeys(keyDirectory)])
  const market = join(run, 'market')
  const trust = join(run, 'trust.json')
  const now = Math.floor(Date.now() / 1000)
  await createDesktopTrust({
    output: trust,
    recoveryPrivateKey: keys.root.privatePath,
    publicKey: keys.old.publicPath,
    epoch: 1,
    notBefore: now - 15,
    expiresAt: now + 3600
  })
  await buildDesktopV4({source: registry, output: market, trust, recoveryPublicKey: keys.root.publicPath, privateKey: keys.old.privatePath, revision: 1, expiresAt: now + 3600, firstRelease: true})
  return {source, packageSha256, market, keys, prefix: '/qa-' + randomBytes(12).toString('hex') + '/plugin-registry/', id: car ? 'app.bilimusic.large' : 'app.bilimusic.extensionqa.p' + randomBytes(6).toString('hex')}
}
