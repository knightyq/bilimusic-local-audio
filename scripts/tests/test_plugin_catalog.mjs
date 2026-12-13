import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {generateKeyPairSync, sign} from 'node:crypto'
import {chmod, cp, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {buildCatalog, buildDesktopV4, createDesktopTrust, createTrustMetadata, getPublicKeyBytes, renewDesktopV4, verifyDesktopV4Distribution, verifyDistribution} from '../plugins/catalog.mjs'
import {getPackagePath, validatePluginManifest} from '../plugins/schema.mjs'
import {buildPluginArchive} from '../../packages/plugin-tools/dist/archive.js'
import {renewMirrors, resolveWebsiteDeployment} from '../plugins/renew-mirrors.mjs'
import {createLocalCatalog} from '../plugins/local-catalog.mjs'
import {PLUGIN_PLATFORMS} from '../../packages/plugin-sdk/contract.mjs'

const fixtures = fileURLToPath(new URL('../../plugins/', import.meta.url))

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'bilimusic-plugin-test-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const {privatePath, publicPath} = await testKeys(root, 'legacy')
  // This fixture is the legacy registry before tests add their own executable releases.
  const source = join(root, 'source')
  await cp(fixtures, source, {recursive: true})
  for (const id of await readdir(join(source, 'packages'))) {
    const packageDir = join(source, 'packages', id)
    const file = join(packageDir, 'plugin.json')
    const entry = JSON.parse(await readFile(file, 'utf8'))
    const legacy = entry.releases.filter(release => release.format !== 'bmplugin/1')
    if (!legacy.length) await rm(packageDir, {recursive: true})
    else if (legacy.length !== entry.releases.length) await writeFile(file, JSON.stringify({...entry, releases: legacy}))
  }
  const output = join(root, 'primary', 'plugin-registry')
  const expiresAt = Math.floor(Date.now() / 1000) + 600
  const options = {source, output, privateKey: privatePath, revision: 1, expiresAt, firstRelease: true}
  return {root, source, options, output, publicPath}
}

async function testKeys(root, name) {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  assert.equal(getPublicKeyBytes(publicKey).length, 32)
  const privatePath = join(root, `${name}-private.pem`)
  const publicPath = join(root, `${name}-public.pem`)
  await Promise.all([writeFile(privatePath, privateKey.export({type: 'pkcs8', format: 'pem'})), writeFile(publicPath, publicKey.export({type: 'spki', format: 'pem'}))])
  return {privateKey, privatePath, publicPath}
}

async function writeSigned(path, payload, key) {
  const bytes = Buffer.from(JSON.stringify(payload))
  await writeFile(path, JSON.stringify({payload: bytes.toString('base64'), signature: sign(null, bytes, key).toString('base64')}))
}

test('website deployment settings prefer the environment and fall back to a private local file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-deploy-settings-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const configPath = join(directory, 'deploy.json')
  const local = {local: true, configPath}
  await assert.rejects(resolveWebsiteDeployment({...local, env: {}}), /PLUGIN_WEBSITE_ROOT.*PLUGIN_WEBSITE_SSH/)
  const config = {websiteSsh: 'deploy@example.com', websiteRoot: '/path/to/releases'}
  await writeFile(configPath, JSON.stringify(config), {mode: 0o600})
  assert.deepEqual(await resolveWebsiteDeployment({...local, env: {}}), config)
  assert.deepEqual(await resolveWebsiteDeployment({...local, env: {PLUGIN_WEBSITE_SSH: 'override@example.com'}}), {...config, websiteSsh: 'override@example.com'})
  assert.deepEqual(await resolveWebsiteDeployment({...local, env: {PLUGIN_WEBSITE_ROOT: '/override'}}), {...config, websiteRoot: '/override'})
  assert.deepEqual(await resolveWebsiteDeployment({configPath, env: {PLUGIN_WEBSITE_ROOT: '/runner'}}), {websiteRoot: '/runner', websiteSsh: undefined})
  if (process.platform !== 'win32') {
    await chmod(configPath, 0o644)
    await assert.rejects(resolveWebsiteDeployment({...local, env: {}}), /0600/)
  }
  await writeFile(configPath, '{invalid')
  const env = {PLUGIN_WEBSITE_ROOT: '/override', PLUGIN_WEBSITE_SSH: 'override@example.com'}
  assert.deepEqual(await resolveWebsiteDeployment({...local, env}), {websiteRoot: '/override', websiteSsh: 'override@example.com'})
})

test('scheduled v4 renewal verifies both live mirrors and resumes after an interrupted publish', async t => {
  const {root, options} = await workspace(t)
  const local = await createLocalCatalog(join(root, 'fixtures'), {platforms: PLUGIN_PLATFORMS})
  const source = join(local.directory, 'source')
  const recovery = await testKeys(root, 'root')
  const signer = await testKeys(root, 'online')
  const now = Math.floor(Date.now() / 1000)
  const trust = join(root, 'trust.json')
  await createDesktopTrust({output: trust, recoveryPrivateKey: recovery.privatePath, publicKey: signer.publicPath, epoch: 1, notBefore: now - 60, expiresAt: now + 365 * 86400})
  const websiteRoot = join(root, 'website')
  const first = join(websiteRoot, 'initial')
  const original = await buildDesktopV4({source, output: first, trust, privateKey: signer.privatePath, revision: 1, firstRelease: true, expiresAt: now + 14 * 86400 - 1, recoveryPublicKey: recovery.publicPath})
  const shortTrust = join(root, 'short-trust.json')
  await createDesktopTrust({output: shortTrust, recoveryPrivateKey: recovery.privatePath, publicKey: signer.publicPath, epoch: 1, notBefore: now - 60, expiresAt: now + 89 * 86400})
  const shortAuthorization = join(root, 'short-authorization')
  const signing = {privateKey: signer.privatePath, recoveryPublicKey: recovery.publicPath}
  await buildDesktopV4({...signing, source, output: shortAuthorization, trust: shortTrust, revision: 1, firstRelease: true, expiresAt: now + 3600})
  const rejectedOutput = join(root, 'short-renewal')
  await assert.rejects(renewDesktopV4({...signing, previous: shortAuthorization, output: rejectedOutput}), /cannot authorize a full 90-day catalog/)
  await assert.rejects(stat(rejectedOutput), {code: 'ENOENT'})
  assert.equal(original.plugins.length, 12)
  const glass = original.plugins.find(entry => entry.id === 'bilimusic-examples.cover-glass')
  assert.equal(glass.author, 'bilimusic-examples')
  assert.equal(glass.releases[0].minAppVersion, '0.6.0')
  const material = original.plugins.find(entry => entry.id === 'bilimusic-examples.material-icons')
  assert.equal(material.author, 'bilimusic-examples')
  assert.equal(Object.hasOwn(material, 'publisher'), false)
  for (const entry of original.plugins) {
    const declared = entry.id === 'bilimusic.safe-area' ? ['android', 'harmony'] : ['bilimusic-examples.file-converter', 'bilimusic-examples.audio-waveform'].includes(entry.id) ? ['macos'] : PLUGIN_PLATFORMS
    for (const release of entry.releases) {
      assert.equal(release.format, 'bmplugin/1')
      assert.deepEqual(release.platforms, declared)
    }
  }
  await buildCatalog({...options, output: join(root, 'legacy')})
  await cp(join(root, 'legacy'), first, {recursive: true})
  await symlink('initial', join(websiteRoot, 'current'))
  const gitRoot = join(root, 'gitee.git')
  const checkout = join(root, 'gitee')
  await mkdir(checkout)
  const git = (...args) => execFileSync('git', args, {cwd: checkout, stdio: ['ignore', 'pipe', 'pipe']})
  git('init', '--bare', '--initial-branch=main', gitRoot)
  git('init', '--initial-branch=main')
  await cp(first, join(checkout, 'plugin-registry'), {recursive: true})
  git('add', 'plugin-registry')
  git('-c', 'user.name=Local QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'Initial publication')
  git('push', gitRoot, 'main')
  let interruptRevisionTwo = true
  let interruptWebsite = true
  const server = createServer(async (request, response) => {
    const [, endpoint, file] = /^\/(website|gitee)\/([\w./-]+)$/.exec(request.url) ?? []
    try {
      const bytes = endpoint === 'website' ? await readFile(join(websiteRoot, 'current', file)) : git('--git-dir', gitRoot, 'show', `main:plugin-registry/${file}`)
      if (endpoint === 'gitee' && file === 'index-v4.json' && interruptRevisionTwo && JSON.parse(bytes).revision === 2) {
        return response.writeHead(503).end()
      }
      if (endpoint === 'website' && file === 'index-v4.json' && interruptWebsite && JSON.parse(bytes).revision === 2) {
        return response.writeHead(503).end()
      }
      response.end(bytes)
    } catch {
      response.writeHead(404).end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const config = {websiteRoot, websiteUrl: origin + '/website/', mirrorGit: gitRoot, mirrorUrl: origin + '/gitee/', privateKey: signer.privatePath, recoveryPublicKey: recovery.publicPath, allowLoopback: true, retries: 1}
  const verify = url => verifyDesktopV4Distribution({url, recoveryPublicKey: recovery.publicPath, allowLoopback: true})
  assert.deepEqual(await renewMirrors(config), {status: 'current', epoch: 1, revision: 1})
  await assert.rejects(renewMirrors({...config, extendLifetime: true}), /Mirror verification failed/)
  assert.equal(await readlink(join(websiteRoot, 'current')), 'initial')
  assert.deepEqual(await verify(config.websiteUrl), original)
  interruptRevisionTwo = false
  const bin = join(root, 'bin')
  await mkdir(bin)
  await writeFile(join(bin, 'ssh'), '#!/bin/sh\nwhile [ "$#" -gt 1 ]; do shift; done\nexec sh -c "$1"\n', {mode: 0o755})
  const previousPath = process.env.PATH
  t.after(() => {
    process.env.PATH = previousPath
  })
  process.env.PATH = bin + ':' + previousPath
  const remote = {...config, websiteSsh: 'loopback'}
  await assert.rejects(renewMirrors(remote), /Mirror verification failed/)
  assert.equal(await readlink(join(websiteRoot, 'current')), 'initial')
  assert.deepEqual(await verify(config.websiteUrl), original)
  interruptWebsite = false
  assert.deepEqual(await renewMirrors(remote), {status: 'resumed', epoch: 1, revision: 2})
  const renewed = await verify(config.websiteUrl)
  assert.deepEqual(renewed, await verify(config.mirrorUrl))
  assert.equal(renewed.expiresAt - renewed.issuedAt, 90 * 86400)
  assert.deepEqual(await readFile(join(websiteRoot, 'current', 'catalog.json')), await readFile(join(first, 'catalog.json')))
  assert.deepEqual(await renewMirrors({...config, extendLifetime: true}), {status: 'current', epoch: 1, revision: 2})

  let renewalTime = renewed.expiresAt - 30 * 86400 - 1
  t.mock.method(Date, 'now', () => renewalTime * 1000)
  assert.deepEqual(await renewMirrors(config), {status: 'current', epoch: 1, revision: 2})
  renewalTime++
  assert.deepEqual(await renewMirrors(config), {status: 'renewed', epoch: 1, revision: 3})
  assert.deepEqual(await verify(config.websiteUrl), await verify(config.mirrorUrl))
  const revoke = {id: 'bilimusic.daily', version: original.plugins.find(plugin => plugin.id === 'bilimusic.daily').releases[0].version}
  await assert.rejects(renewMirrors({...config, revoke: {...revoke, version: '9.9.9'}}), /Unknown release/)
  assert.deepEqual(await renewMirrors({...remote, revoke}), {status: 'renewed', epoch: 1, revision: 4})
  const revoked = await verify(config.websiteUrl)
  assert.deepEqual(revoked, await verify(config.mirrorUrl))
  assert.deepEqual(revoked.revoked, [revoke])
  assert.equal(revoked.expiresAt - revoked.issuedAt, 90 * 86400)
  const websiteIndex = JSON.parse(await readFile(join(websiteRoot, 'current', 'index-v4.json')))
  assert.equal(websiteIndex.plugins.find(plugin => plugin.id === revoke.id).organization.official, true)
  assert.deepEqual(await renewMirrors({...config, revoke}), {status: 'current', epoch: 1, revision: 4})
})

test('hosted release bytes are mirrored and source extensions stay outside the signed v4 payload', async t => {
  const {root, source} = await workspace(t)
  const recovery = await testKeys(root, 'hosted-root')
  const signer = await testKeys(root, 'hosted-online')
  const now = Math.floor(Date.now() / 1000)
  const trust = join(root, 'hosted-trust.json')
  await createDesktopTrust({output: trust, recoveryPrivateKey: recovery.privatePath, publicKey: signer.publicPath, epoch: 1, notBefore: now - 60})
  const id = 'bilimusic-examples.lantern'
  const pluginPath = join(source, 'packages', id, 'plugin.json')
  const metadata = JSON.parse(await readFile(pluginPath))
  const manifest = {id, version: '2.0.0', format: 'bmplugin/1', hostApiVersion: 2, minAppVersion: '0.5.0', platforms: ['macos'], entry: 'code/main.js', permissions: []}
  const archive = buildPluginArchive(
    new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['code/main.js', Buffer.from('export function activate() {}')]
    ])
  )
  const release = Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'id' && key !== 'entry'))
  const releaseUrl = 'https://github.com/example/lantern/releases/download/v2.0.0/lantern.bmplugin'
  const {createHash} = await import('node:crypto')
  const sha256 = createHash('sha256').update(archive).digest('hex')
  metadata.maintainers = [{name: 'Plugin maintainer', url: 'https://example.com/maintainer'}]
  metadata.releases.unshift({...release, releaseUrl, sha256, size: archive.length, changelog: ['Hosted release']})
  await writeFile(pluginPath, JSON.stringify(metadata))
  const fetchMock = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.href, releaseUrl)
    return new Response(archive)
  })
  const output = join(root, 'hosted')
  const options = {source, output, trust, privateKey: signer.privatePath, recoveryPublicKey: recovery.publicPath, revision: 1, firstRelease: true, expiresAt: now + 600}
  const catalog = await buildDesktopV4(options)
  assert.equal(fetchMock.mock.callCount(), 1)
  const index = JSON.parse(await readFile(join(output, 'index-v4.json')))
  const wire = JSON.parse(Buffer.from(JSON.parse(await readFile(join(output, 'catalog-v4.json'))).payload, 'base64'))
  assert.deepEqual(wire, catalog)
  for (const field of ['organization', 'maintainers', 'repository', 'supportUrl', 'releaseUrl']) {
    assert.equal(JSON.stringify(wire).includes(`"${field}"`), false)
    assert.equal(JSON.stringify(index).includes(`"${field}"`), true)
  }
  const website = index.plugins.find(plugin => plugin.id === id)
  assert.deepEqual(website.organization, {id: 'bilimusic', name: 'BiliMusic', official: true})
  assert.deepEqual(website.maintainers, metadata.maintainers)
  assert.deepEqual(await readFile(join(output, getPackagePath(website, website.releases[0]))), archive)
  const verify = () => verifyDesktopV4Distribution({directory: output, recoveryPublicKey: recovery.publicPath})
  assert.deepEqual(await verify(), catalog)
  website.releases[0].size++
  await writeFile(join(output, 'index-v4.json'), JSON.stringify(index))
  await assert.rejects(verify(), /V4 website index differs/)
})

test('official and example packages share a deterministic, verifiable catalog across mirrors', async t => {
  const {options, output, root, publicPath} = await workspace(t)
  const primary = await buildCatalog(options)
  const mirror = join(root, 'mirror', 'plugin-registry')
  await buildCatalog({...options, output: mirror})

  assert.deepEqual(await verifyDistribution({directory: output, publicKey: publicPath}), primary)
  if (process.platform !== 'win32') assert.equal((await stat(output)).mode & 0o777, 0o755)
  assert.deepEqual(await verifyDistribution({directory: mirror, publicKey: publicPath}), primary)
  for (const file of ['catalog.json', 'index.json']) {
    assert.deepEqual(await readFile(join(output, file)), await readFile(join(mirror, file)))
  }
  for (const id of ['bilimusic.bili', 'bilimusic.daily', 'bilimusic.feed', 'bilimusic.qq', 'bilimusic.netease', 'bilimusic-examples.lantern']) {
    assert.ok(
      primary.plugins.some(plugin => plugin.id === id),
      id
    )
  }
  assert.deepEqual(primary.plugins.find(plugin => plugin.id === 'bilimusic.daily').releases[0].permissions, ['recommendation-account'])
  assert.equal(primary.plugins.find(plugin => plugin.id === 'bilimusic-examples.lantern').category, 'theme')
  await assert.rejects(buildCatalog(options), /output already exists/)
})

test('an altered or expired catalog and an altered package fail verification', async t => {
  const {options, output, publicPath, root} = await workspace(t)
  const catalog = await buildCatalog(options)
  const verify = extra => verifyDistribution({directory: output, publicKey: publicPath, ...extra})
  await assert.rejects(verify({now: catalog.expiresAt}), /expired/)
  const wrongKey = generateKeyPairSync('ed25519').publicKey.export({type: 'spki', format: 'pem'})
  const wrongKeyPath = join(root, 'wrong.pem')
  await writeFile(wrongKeyPath, wrongKey)
  await assert.rejects(verify({publicKey: wrongKeyPath}), /Invalid catalog signature/)

  const indexPath = join(output, 'index.json')
  const originalIndex = await readFile(indexPath)
  await writeFile(indexPath, '{}')
  await assert.rejects(verify(), /index differs/)
  await writeFile(indexPath, originalIndex)

  const plugin = catalog.plugins[0]
  const packagePath = join(output, getPackagePath(plugin, plugin.releases[0]))
  const altered = await readFile(packagePath)
  altered[0] = 0
  await writeFile(packagePath, altered)
  await assert.rejects(verify(), /Package integrity check failed/)
})

test('opting into epoch-zero v2 leaves the legacy distribution bytes and catalog unchanged', async t => {
  const {root, options, output, publicPath} = await workspace(t)
  const legacy = await buildCatalog(options)
  const directory = join(root, 'dual')
  assert.deepEqual(await buildCatalog({...options, output: directory, publishV2: true}), legacy)
  for (const file of ['catalog.json', 'index.json']) {
    assert.deepEqual(await readFile(join(directory, file)), await readFile(join(output, file)))
  }
  const verify = extra => verifyDistribution({directory, publicKey: publicPath, ...extra})
  assert.deepEqual(await verify(), legacy)
  assert.deepEqual(await verify({verifyV2: true}), legacy)
  const envelope = JSON.parse(await readFile(join(directory, 'catalog-v2.json')))
  const payload = Buffer.from(envelope.payload, 'base64')
  assert.deepEqual(await readFile(join(directory, 'index-v2.json')), payload)
  const v2 = JSON.parse(payload)
  assert.equal(v2.schemaVersion, 2)
  assert.equal(v2.signingEpoch, 0)
  assert.deepEqual(
    v2.plugins,
    legacy.plugins.map(entry => ({hostApiVersion: 1, entry}))
  )
  await assert.rejects(verifyDistribution({directory: output, publicKey: publicPath, verifyV2: true}), /ENOENT/)
})

test('v3 publishes desktop archives while preserving the signed legacy projection', async t => {
  const {options, output, publicPath, root, source} = await workspace(t)
  const id = 'bilimusic.daily'
  const folder = join(source, 'packages', id)
  const metadataPath = join(folder, 'plugin.json')
  const metadata = JSON.parse(await readFile(metadataPath))
  const version = '2.0.0'
  const release = {format: 'bmplugin/1', version, hostApiVersion: 1, minAppVersion: '0.4.8', platforms: ['macos', 'windows'], permissions: [{name: 'clipboard.read', required: false, platforms: ['macos']}], changelog: ['独立实现。']}
  const {changelog, ...manifestRelease} = release
  const manifest = {id, entry: 'code/main.js', ...manifestRelease}
  const archivePath = join(folder, `${version}.bmplugin`)
  const buildArchive = script =>
    buildPluginArchive(
      new Map([
        ['manifest.json', Buffer.from(JSON.stringify(manifest))],
        ['code/main.js', Buffer.from(script)]
      ])
    )
  await writeFile(metadataPath, JSON.stringify({...metadata, releases: [release, ...metadata.releases]}))
  await writeFile(archivePath, buildArchive('export function activate() {}'))

  await assert.rejects(buildCatalog(options), /publish-v3/)
  const desktop = await buildCatalog({...options, publishV3: true})
  const next = desktop.plugins.find(entry => entry.id === id).releases[0]
  assert.equal(next.version, version)
  assert.deepEqual(next.permissions, release.permissions)
  const legacy = await verifyDistribution({directory: output, publicKey: publicPath, verifyV2: true})
  assert.deepEqual(
    legacy.plugins.find(entry => entry.id === id).releases.map(item => item.version),
    ['1.0.0']
  )
  assert.deepEqual(await verifyDistribution({directory: output, publicKey: publicPath, verifyV3: true}), desktop)

  await writeFile(archivePath, buildArchive('export function activate() { return 1 }'))
  await assert.rejects(buildCatalog({...options, output: join(root, 'v3-next'), previous: output, revision: 2, firstRelease: false, publishV3: true}), /Published release cannot be replaced/)

  const publishedArchivePath = join(output, getPackagePath({id}, next))
  const altered = await readFile(publishedArchivePath)
  altered[0] ^= 1
  await writeFile(publishedArchivePath, altered)
  await assert.rejects(verifyDistribution({directory: output, publicKey: publicPath, verifyV3: true}), /Package integrity check failed/)
})

test('desktop-only publication uses an independent key and keeps prior executable releases immutable', async t => {
  const {options, output, publicPath, root, source} = await workspace(t)
  const legacy = await buildCatalog(options)
  const desktopKey = await testKeys(root, 'desktop')
  const id = 'bilimusic.daily'
  const folder = join(source, 'packages', id)
  const metadataPath = join(folder, 'plugin.json')
  const metadata = JSON.parse(await readFile(metadataPath))
  const release = {format: 'bmplugin/1', version: '2.0.0', hostApiVersion: 1, minAppVersion: '0.4.8', platforms: ['macos'], permissions: []}
  const archive = body =>
    buildPluginArchive(
      new Map([
        ['manifest.json', Buffer.from(JSON.stringify({id, entry: 'code/main.js', ...release}))],
        ['code/main.js', Buffer.from(body)]
      ])
    )
  const archivePath = join(folder, `${release.version}.bmplugin`)
  await writeFile(metadataPath, JSON.stringify({...metadata, releases: [{...release, changelog: ['独立实现。']}, ...metadata.releases]}))
  await writeFile(archivePath, archive('export function activate() {}'))
  await rm(join(folder, '1.0.0.json'))

  const directory = join(root, 'desktop')
  const config = {...options, output: directory, privateKey: desktopKey.privatePath, desktopOnly: true}
  const desktop = await buildCatalog(config)
  const verify = (path, key) => verifyDistribution({directory: path, publicKey: key, desktopOnly: true})
  assert.deepEqual(
    desktop.plugins.map(plugin => [plugin.id, plugin.releases.map(item => item.version)]),
    [[id, [release.version]]]
  )
  await assert.rejects(stat(join(directory, 'catalog.json')), {code: 'ENOENT'})
  await assert.rejects(stat(join(directory, 'catalog-v2.json')), {code: 'ENOENT'})
  assert.deepEqual(await verify(directory, desktopKey.publicPath), desktop)
  await assert.rejects(verify(directory, publicPath), /Invalid v3 catalog signature/)

  await cp(directory, output, {recursive: true})
  await writeFile(join(output, 'trust.json'), '{}')
  assert.deepEqual(await verifyDistribution({directory: output, publicKey: publicPath}), legacy)
  assert.deepEqual(await verify(output, desktopKey.publicPath), desktop)

  const update = {...config, output: join(root, 'desktop-next'), previous: output, firstRelease: false}
  await assert.rejects(buildCatalog(update), /revision must increase/)
  await writeFile(archivePath, archive('export function activate() { return 1 }'))
  await assert.rejects(buildCatalog({...update, revision: 2}), /Published release cannot be replaced/)
  await writeFile(archivePath, archive('export function activate() {}'))
  const registryPath = join(source, 'registry.json')
  const registry = JSON.parse(await readFile(registryPath))
  const revoked = {id, version: release.version}
  await writeFile(registryPath, JSON.stringify({...registry, revoked: [...registry.revoked, revoked]}))
  const updated = await buildCatalog({...update, revision: 2})
  assert.deepEqual(updated.revoked, [revoked])
  await writeFile(registryPath, JSON.stringify(registry))
  await assert.rejects(buildCatalog({...update, previous: update.output, output: join(root, 'desktop-replaced'), revision: 3}), /Revocation cannot be removed/)
})

test('third-party services are signed in v3 and reject unapproved references and route destinations', async t => {
  const {options, source, output, publicPath} = await workspace(t)
  const id = 'bilimusic-examples.editor'
  const folder = join(source, 'packages', id)
  const sourceRegistry = join(source, 'registry.json')
  const {revoked} = JSON.parse(await readFile(sourceRegistry))
  const service = {
    id: 'bilimusic-examples.remote',
    label: '示例服务',
    auth: {kind: 'api-key', header: 'Authorization', promptLabel: '输入服务密钥'},
    routes: [{id: 'find', origin: 'https://api.example.com', pathTemplate: '/search/{collection}', method: 'GET', parameters: ['collection', 'keywords'], response: ['items.title']}]
  }
  const manifest = {
    id,
    format: 'bmplugin/1',
    version: '1.0.0',
    hostApiVersion: 1,
    minAppVersion: '0.4.8',
    platforms: ['macos'],
    entry: 'code/main.js',
    permissions: [
      {name: 'accounts.connect', scope: {providers: [service.id]}},
      {name: 'accounts.request', scope: {routes: [service.id + '.find']}}
    ]
  }
  const release = {...manifest}
  delete release.entry
  delete release.id
  await mkdir(folder)
  await writeFile(join(folder, 'plugin.json'), JSON.stringify({id, author: 'bilimusic-examples', name: '示例工具', description: '演示签名服务授权。', category: 'tool', keywords: [], releases: [{...release, changelog: ['初始版本。']}]}))
  await writeFile(
    join(folder, '1.0.0.bmplugin'),
    buildPluginArchive(
      new Map([
        ['manifest.json', Buffer.from(JSON.stringify(manifest))],
        ['code/main.js', Buffer.from('export function activate() {}')]
      ])
    )
  )

  const configuration = {...options, publishV3: true}
  await assert.rejects(buildCatalog(configuration), /service connection reference/)
  const setServices = serviceDescriptors => writeFile(sourceRegistry, JSON.stringify({schemaVersion: 1, revoked, serviceDescriptors}))
  await setServices([{...service, routes: [{...service.routes[0], origin: 'https://127.0.0.1'}]}])
  await assert.rejects(buildCatalog(configuration), /route origin/)
  await setServices([{...service, routes: [{...service.routes[0], pathTemplate: '/search/{unknown}'}]}])
  await assert.rejects(buildCatalog(configuration), /route path segments/)
  await setServices([service])
  const built = await buildCatalog(configuration)
  assert.deepEqual(built.serviceDescriptors, [service])
  assert.ok((await verifyDistribution({directory: output, publicKey: publicPath, verifyV2: true})).serviceDescriptors === undefined)
  const verified = await verifyDistribution({directory: output, publicKey: publicPath, verifyV3: true})
  assert.deepEqual(verified.serviceDescriptors, [service])
})

test('publication verifies WebView requirements against the executable package manifest', async t => {
  const {options, root, source} = await workspace(t)
  const id = 'bilimusic-examples.webview'
  const folder = join(source, 'packages', id)
  await mkdir(folder)
  const release = {
    format: 'bmplugin/1',
    hostApiVersion: 2,
    version: '1.0.0',
    minAppVersion: '0.4.8',
    platforms: ['car', 'android'],
    permissions: [{name: 'views.open'}],
    minWebView: {car: '74', android: '110'}
  }
  const manifest = {
    id,
    ...release,
    entry: 'code/main.js',
    contributes: {views: [{id: 'page', title: '测试', entry: 'views/page.html', presentation: 'page'}]}
  }
  await writeFile(
    join(folder, '1.0.0.bmplugin'),
    buildPluginArchive(
      new Map([
        ['manifest.json', Buffer.from(JSON.stringify(manifest))],
        ['code/main.js', Buffer.from('export function activate() {}')],
        ['views/page.html', Buffer.from('<!doctype html><title>Page</title>')]
      ])
    )
  )
  const metadata = requirement =>
    writeFile(
      join(folder, 'plugin.json'),
      JSON.stringify({
        id,
        author: 'bilimusic-examples',
        name: '页面兼容验收',
        description: '验证包和目录的引擎要求。',
        category: 'tool',
        keywords: [],
        releases: [{...release, minWebView: requirement, changelog: ['初始版本。']}]
      })
    )
  const config = {...options, output: join(root, 'desktop'), desktopOnly: true}
  await metadata({car: '66', android: '110'})
  await assert.rejects(buildCatalog(config), /Executable manifest differs from publication/)
  await metadata(release.minWebView)
  const catalog = await buildCatalog(config)
  assert.deepEqual(catalog.plugins.find(plugin => plugin.id === id).releases[0].minWebView, release.minWebView)
})

test('desktop v4 rotates independently across two mirrors and keeps unchanged v1, v2, and v3 projections', async t => {
  const {options, output, publicPath, root, source} = await workspace(t)
  const recovery = await testKeys(root, 'desktop-root')
  const previousOnline = await testKeys(root, 'desktop-online')
  const online = await testKeys(root, 'desktop-rotated')
  const id = 'bilimusic.daily'
  const folder = join(source, 'packages', id)
  const metadataPath = join(folder, 'plugin.json')
  const metadata = JSON.parse(await readFile(metadataPath))
  const release = {format: 'bmplugin/1', version: '2.0.0', hostApiVersion: 1, minAppVersion: '0.4.8', platforms: ['macos'], permissions: []}
  await writeFile(metadataPath, JSON.stringify({...metadata, releases: [{...release, changelog: ['桌面插件。']}, ...metadata.releases]}))
  await writeFile(
    join(folder, release.version + '.bmplugin'),
    buildPluginArchive(
      new Map([
        ['manifest.json', Buffer.from(JSON.stringify({id, entry: 'code/main.js', ...release}))],
        ['code/main.js', Buffer.from('export function activate() {}')]
      ])
    )
  )
  const legacy = await buildCatalog({...options, publishV3: true})
  const projections = ['catalog.json', 'index.json', 'catalog-v2.json', 'index-v2.json', 'catalog-v3.json', 'index-v3.json']
  const original = await Promise.all(projections.map(path => readFile(join(output, path))))
  const issueTrust = async (signer, epoch) => {
    const path = join(root, `desktop-trust-${epoch}.json`)
    const mandate = await createDesktopTrust({output: path, publicKey: signer.publicPath, epoch, recoveryPrivateKey: recovery.privatePath, notBefore: Math.floor(Date.now() / 1000) - 60})
    assert.equal(mandate.expiresAt - mandate.notBefore, 365 * 86400)
    return path
  }
  const config = {source, revision: 1, expiresAt: options.expiresAt, recoveryPublicKey: recovery.publicPath}
  const first = join(root, 'epoch1')
  const trust = await issueTrust(previousOnline, 1)
  await buildDesktopV4({...config, output: first, trust, privateKey: previousOnline.privatePath, firstRelease: true, predecessorV3: output, desktopPublicKey: publicPath})
  const registryPath = join(source, 'registry.json')
  const registry = JSON.parse(await readFile(registryPath))
  const revoked = [{id, version: release.version}]
  await writeFile(registryPath, JSON.stringify({...registry, revoked}))
  const second = join(root, 'epoch2')
  const nextTrust = await issueTrust(online, 2)
  const next = {...config, output: second, trust: nextTrust, privateKey: online.privatePath, previous: first}
  await assert.rejects(buildDesktopV4({...next, privateKey: previousOnline.privatePath}), /signer does not match/)
  const catalog = await buildDesktopV4(next)
  assert.equal(catalog.epoch, 2)
  assert.deepEqual(catalog.revoked, revoked)
  const mirror = join(root, 'second-mirror')
  await cp(output, mirror, {recursive: true})

  const stage = async path => cp(join(second, path), join(mirror, path), {recursive: true})
  const verify = (directory, options = {}) => verifyDesktopV4Distribution({directory, recoveryPublicKey: recovery.publicPath, ...options})
  await stage('packages')
  await stage('trust-desktop.json')
  await stage('catalog-v4.json')
  await assert.rejects(verify(mirror), {code: 'ENOENT'})
  assert.deepEqual(await verifyDistribution({directory: mirror, publicKey: publicPath, verifyV3: true}), legacy)
  await stage('index-v4.json')
  await cp(second, output, {recursive: true})
  for (const directory of [output, mirror]) {
    assert.deepEqual(await verify(directory), catalog)
    assert.deepEqual(await Promise.all(projections.map(path => readFile(join(directory, path)))), original)
    assert.deepEqual(await verifyDistribution({directory, publicKey: publicPath, verifyV3: true}), legacy)
    await assert.rejects(verify(directory, {now: catalog.expiresAt}), /expired/)
    await assert.rejects(verify(directory, {desktopPublicKey: publicPath}), /Revocation differs between V3 and V4/)
  }
  const aligned = join(root, 'compatible-projections')
  const revokedDeclaration = {id, version: metadata.releases[0].version}
  const combinedRevocations = [...revoked, revokedDeclaration]
  await writeFile(registryPath, JSON.stringify({...registry, revoked: combinedRevocations}))
  const updatedLegacy = await buildCatalog({...options, output: aligned, firstRelease: false, previous: output, revision: 2, publishV3: true})
  await cp(second, aligned, {recursive: true})
  assert.deepEqual(await verify(aligned, {desktopPublicKey: publicPath}), catalog)
  assert.deepEqual(updatedLegacy.revoked, combinedRevocations)
  for (const selection of [{}, {verifyV2: true}]) {
    const declarationCatalog = await verifyDistribution({directory: aligned, publicKey: publicPath, ...selection})
    assert.deepEqual(declarationCatalog.revoked, [revokedDeclaration])
  }
  const oldCatalog = await verifyDistribution({directory: aligned, publicKey: publicPath, verifyV3: true})
  assert.deepEqual(oldCatalog.revoked, combinedRevocations)

  const newDirectory = join(root, 'renewed')
  const renewal = {previous: second, output: newDirectory, recoveryPublicKey: recovery.publicPath, privateKey: online.privatePath}
  await assert.rejects(renewDesktopV4({...renewal, privateKey: previousOnline.privatePath}), /signer does not match/)
  const renewed = await renewDesktopV4(renewal)
  assert.deepEqual(renewed, {...catalog, revision: 2, issuedAt: renewed.issuedAt, expiresAt: renewed.issuedAt + 90 * 86400})
  assert.deepEqual(await verify(newDirectory), renewed)
  const archive = getPackagePath(catalog.plugins[0], catalog.plugins[0].releases[0])
  assert.deepEqual(await readFile(join(newDirectory, archive)), await readFile(join(second, archive)))
  assert.deepEqual(await readFile(join(newDirectory, 'trust-desktop.json')), await readFile(nextTrust))
  const nextOutput = join(root, 'too-soon')
  assert.equal(await renewDesktopV4({...renewal, previous: newDirectory, output: nextOutput}), null)
  await assert.rejects(stat(nextOutput), {code: 'ENOENT'})
  let clock = renewed.expiresAt - 30 * 86400 - 1
  t.mock.method(Date, 'now', () => clock * 1000)
  assert.equal(await renewDesktopV4({...renewal, previous: newDirectory, output: nextOutput}), null)
  clock++
  assert.equal((await renewDesktopV4({...renewal, previous: newDirectory, output: nextOutput})).revision, 3)
  t.mock.restoreAll()
  await writeFile(join(newDirectory, archive), 'not the published plugin')
  await assert.rejects(renewDesktopV4({...renewal, previous: newDirectory, output: nextOutput}), /integrity check failed/)
  await writeFile(registryPath, JSON.stringify(registry))
  await assert.rejects(buildDesktopV4({...next, revision: 2, previous: second, output: join(root, 'revocation-rollback')}), /Revocation cannot be removed/)
})

test('a root-authorized rotation keeps serving clients with the original v1 publishing key', async t => {
  const {root, options, output, publicPath} = await workspace(t)
  const recovery = await testKeys(root, 'recovery')
  const next = await testKeys(root, 'publish')
  const trust = join(root, 'trust.json')
  await createTrustMetadata({output: trust, recoveryPrivateKey: recovery.privatePath, publicKey: next.publicPath, epoch: 1})
  await buildCatalog({...options, publishV2: true})

  const directory = join(root, 'rotated')
  const rotation = {
    ...options,
    output: directory,
    firstRelease: false,
    previous: output,
    revision: 2,
    publishV2: true,
    privateKey: next.privatePath,
    legacyPrivateKey: options.privateKey,
    trust,
    recoveryPublicKey: recovery.publicPath
  }
  const catalog = await buildCatalog(rotation)
  const verify = extra => verifyDistribution({directory, publicKey: publicPath, ...extra})
  assert.deepEqual(await verify(), catalog)
  assert.deepEqual(await verify({verifyV2: true, recoveryPublicKey: recovery.publicPath}), catalog)
  await assert.rejects(verify({verifyV2: true}), /requires --recovery-public-key/)
  await assert.rejects(verify({verifyV2: true, recoveryPublicKey: next.publicPath}), /Invalid trust metadata signature/)
  await assert.rejects(verify({publicKey: next.publicPath}), /Invalid catalog signature/)
  await assert.rejects(buildCatalog({...rotation, output: join(root, 'decrease'), previous: directory, revision: 3, trust: undefined, privateKey: options.privateKey}), /signing epoch cannot decrease/)
  const sameEpoch = await testKeys(root, 'same-epoch')
  const sameEpochTrust = join(root, 'same-epoch-trust.json')
  await createTrustMetadata({output: sameEpochTrust, recoveryPrivateKey: recovery.privatePath, publicKey: sameEpoch.publicPath, epoch: 1})
  await assert.rejects(buildCatalog({...rotation, output: join(root, 'same-epoch-rotation'), previous: directory, revision: 3, trust: sameEpochTrust, privateKey: sameEpoch.privatePath}), /requires a new signing epoch/)
})

test('recovery without the old private key preserves exact legacy files until their original expiry', async t => {
  const {root, source, options, output, publicPath} = await workspace(t)
  const recovery = await testKeys(root, 'recovery')
  const replacement = await testKeys(root, 'replacement')
  const trust = join(root, 'trust.json')
  await createTrustMetadata({output: trust, recoveryPrivateKey: recovery.privatePath, publicKey: replacement.publicPath, epoch: 1})
  const legacy = await buildCatalog(options)
  // Only the legacy public key and its known-good publication are available.
  await rm(options.privateKey)
  const registryPath = join(source, 'registry.json')
  const registry = JSON.parse(await readFile(registryPath))
  const revocation = {id: 'bilimusic.bili', version: '1.0.0'}
  const revoked = [...(registry.revoked ?? []).filter(item => item.id !== revocation.id || item.version !== revocation.version), revocation]
  await writeFile(registryPath, JSON.stringify({...registry, revoked}))

  const directory = join(root, 'recovered')
  const recoveryBuild = {
    ...options,
    output: directory,
    privateKey: replacement.privatePath,
    previousPublicKey: publicPath,
    previous: output,
    firstRelease: false,
    revision: 2,
    expiresAt: legacy.expiresAt + 120,
    publishV2: true,
    preserveLegacy: true,
    trust,
    recoveryPublicKey: recovery.publicPath
  }
  const recovered = await buildCatalog(recoveryBuild)
  assert.ok(recovered.revoked.some(item => item.id === revocation.id && item.version === revocation.version))
  for (const name of ['catalog.json', 'index.json']) {
    assert.deepEqual(await readFile(join(directory, name)), await readFile(join(output, name)))
  }
  const indexPath = join(directory, 'index-v2.json')
  const index = await readFile(indexPath)
  const envelope = JSON.parse(await readFile(join(directory, 'catalog-v2.json')))
  assert.deepEqual(index, Buffer.from(envelope.payload, 'base64'))
  const {revision, signingEpoch, schemaVersion, revoked: newRevocations} = JSON.parse(index)
  assert.equal(revision, 2)
  assert.equal(signingEpoch, 1)
  assert.equal(schemaVersion, 2)
  assert.deepEqual(newRevocations, recovered.revoked)

  const verify = extra => verifyDistribution({directory, publicKey: publicPath, ...extra})
  assert.deepEqual(await verify(), legacy)
  await assert.rejects(verify({now: legacy.expiresAt}), /expired/)
  const v2 = {verifyV2: true, recoveryPublicKey: recovery.publicPath, now: legacy.expiresAt}
  await assert.rejects(verify(v2), /expired/)
  assert.deepEqual(await verify({...v2, allowExpiredLegacy: true}), recovered)

  await writeFile(indexPath, Buffer.concat([index, Buffer.from(' ')]))
  await assert.rejects(verify({...v2, allowExpiredLegacy: true}), /V2 website index differs/)
  assert.deepEqual(await verify(), legacy)
  await writeFile(indexPath, index)

  await writeFile(registryPath, JSON.stringify(registry))
  await assert.rejects(buildCatalog({...recoveryBuild, previous: directory, output: join(root, 'revocation-removed'), revision: 3}), /Revocation cannot be removed/)
})

test('a bad trust envelope, epoch or host API declaration cannot be published or verified', async t => {
  const {root, options, output, publicPath} = await workspace(t)
  const recovery = await testKeys(root, 'recovery')
  const publisher = await testKeys(root, 'publisher')
  const trust = join(root, 'trust.json')
  const create = extra => createTrustMetadata({output: trust, recoveryPrivateKey: recovery.privatePath, publicKey: publisher.publicPath, epoch: 1, ...extra})
  await assert.rejects(create({publicKey: recovery.publicPath}), /must be distinct/)
  await assert.rejects(create({epoch: -1}), /trust metadata epoch/)
  const activation = await create()

  const publish = {verifyV2: true, recoveryPublicKey: recovery.publicPath}
  const dual = {...options, privateKey: publisher.privatePath, legacyPrivateKey: options.privateKey, publishV2: true, trust, recoveryPublicKey: recovery.publicPath}
  await writeSigned(trust, {...activation, extra: 1}, recovery.privateKey)
  await assert.rejects(buildCatalog(dual), /Invalid trust metadata fields/)
  await writeSigned(trust, {...activation, epoch: 0}, recovery.privateKey)
  await assert.rejects(buildCatalog(dual), /Invalid trust metadata epoch/)
  await writeSigned(trust, activation, recovery.privateKey)
  await buildCatalog(dual)
  const verify = () => verifyDistribution({directory: output, publicKey: publicPath, ...publish})
  const file = join(output, 'catalog-v2.json')
  const catalog = JSON.parse(Buffer.from(JSON.parse(await readFile(file)).payload, 'base64'))
  await writeSigned(file, {...catalog, signingEpoch: 2}, publisher.privateKey)
  await assert.rejects(verify(), /does not match trust metadata/)
  await writeSigned(file, {...catalog, plugins: [{...catalog.plugins[0], hostApiVersion: 2}, ...catalog.plugins.slice(1)]}, publisher.privateKey)
  await assert.rejects(verify(), /Invalid plugin host API version/)
})

test('updates require increasing revisions, preserve published versions, and keep revocations', async t => {
  const {options, output, root, source} = await workspace(t)
  await buildCatalog(options)
  const nextOutput = join(root, 'candidate', 'plugin-registry')
  const next = {...options, firstRelease: false, previous: output, output: nextOutput}
  await assert.rejects(buildCatalog(next), /revision must increase/)

  const sampleTheme = join(source, 'packages', 'bilimusic-examples.lantern', '1.0.0.json')
  const originalManifest = await readFile(sampleTheme)
  const manifest = JSON.parse(originalManifest)
  manifest.contribution.tokens.accent = manifest.contribution.tokens.accent === '#001122' ? '#004455' : '#001122'
  await writeFile(sampleTheme, JSON.stringify(manifest))
  await assert.rejects(buildCatalog({...next, revision: 2}), /Published release cannot be replaced/)
  await writeFile(sampleTheme, originalManifest)

  const registryPath = join(source, 'registry.json')
  const originalRegistry = JSON.parse(await readFile(registryPath))
  const revocation = {id: 'bilimusic.bili', version: '1.0.0'}
  const revoked = [...(originalRegistry.revoked ?? []).filter(item => item.id !== revocation.id || item.version !== revocation.version), revocation]
  await writeFile(registryPath, JSON.stringify({...originalRegistry, revoked}))
  const biliFolder = join(source, 'packages', 'bilimusic.bili')
  const biliMetadata = JSON.parse(await readFile(join(biliFolder, 'plugin.json')))
  const biliManifest = JSON.parse(await readFile(join(biliFolder, '1.0.0.json')))
  const version = `${Math.max(...biliMetadata.releases.map(release => Number(release.version.split('.')[0]))) + 1}.0.0`
  biliMetadata.releases.unshift({...biliMetadata.releases[0], version, changelog: ['更新插件。']})
  await writeFile(join(biliFolder, 'plugin.json'), JSON.stringify(biliMetadata))
  await writeFile(join(biliFolder, `${version}.json`), JSON.stringify({...biliManifest, version}))
  const updated = await buildCatalog({...next, revision: 2})
  assert.ok(updated.revoked.some(item => item.id === revocation.id && item.version === revocation.version))
  const updatedVersions = updated.plugins.find(plugin => plugin.id === 'bilimusic.bili').releases.map(release => release.version)
  assert.ok(updatedVersions.includes('1.0.0'))
  assert.ok(updatedVersions.includes(version))
  await writeFile(registryPath, JSON.stringify({schemaVersion: 1, revoked: []}))
  await assert.rejects(buildCatalog({...next, previous: nextOutput, output: join(root, 'replaced'), revision: 3}), /Revocation cannot be removed/)
})

test('manifests are declarative and provider permissions are reserved for official plugins', () => {
  const manifest = {schemaVersion: 1, id: 'community.accent', version: '1.0.0', contribution: {kind: 'theme', tokens: {accent: '#ff8800'}}}
  assert.equal(validatePluginManifest(manifest), manifest)
  assert.throws(() => validatePluginManifest({...manifest, script: 'index.js'}), /manifest fields/)
  assert.throws(() => validatePluginManifest({...manifest, id: '../accent'}), /plugin id/)
  assert.throws(() => validatePluginManifest({...manifest, contribution: {kind: 'recommendation', provider: 'netease'}}), /reserved built-in provider/)
  assert.throws(() => validatePluginManifest({...manifest, id: 'bilimusic.bili'}), /reserved first-party contribution/)
  assert.throws(() => validatePluginManifest({...manifest, contribution: {kind: 'theme', tokens: {accent: 'url(https://example.com)'}}}), /theme accent/)
})

test('registry asset validation rejects symlinks, mislabeled files and foreign asset paths', async t => {
  const {options, source} = await workspace(t)
  const id = 'bilimusic-examples.lantern'
  const metadataPath = join(source, 'packages', id, 'plugin.json')
  const metadata = JSON.parse(await readFile(metadataPath))
  const assets = join(source, 'assets', id)
  const asset = join(assets, 'unsafe-fixture.png')
  await mkdir(assets, {recursive: true})

  metadata.icon = 'assets/another.publisher/preview.png'
  await writeFile(metadataPath, JSON.stringify(metadata))
  await assert.rejects(buildCatalog(options), /Invalid asset owner/)

  metadata.icon = `assets/${id}/unsafe-fixture.png`
  await writeFile(metadataPath, JSON.stringify(metadata))
  await symlink(metadataPath, asset)
  await assert.rejects(buildCatalog(options), /Invalid file or file size/)
  await rm(asset)
  await writeFile(asset, '<script></script>')
  await assert.rejects(buildCatalog(options), /Invalid image type/)
})
