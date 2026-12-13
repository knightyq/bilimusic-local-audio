import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {MARKETPLACE_IMAGE_LIMIT, MARKETPLACE_SCREENSHOT_LIMIT, validateMarketplaceAssets} from './dist/index.js'
import {publishProject} from './dist/publish.mjs'

const id = 'community.marketplace-test'
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)])
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-marketplace-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  return directory
}

async function discover(t) {
  const directory = await project(t)
  const root = join(directory, 'marketplace')
  await mkdir(join(root, 'screenshots'), {recursive: true})
  await writeFile(join(root, 'screenshots', '.gitkeep'), '')
  await writeFile(join(root, 'icon.png'), png)
  await writeFile(join(root, 'screenshots', '02-lyrics.webp'), webp)
  await writeFile(join(root, 'screenshots', '01-home.jpg'), jpeg)
  return {directory, root}
}

function rejects(promise, pattern) {
  return assert.rejects(promise, pattern)
}

test('discovers the icon and sorted screenshots and maps them to registry paths', async t => {
  const {directory} = await discover(t)
  const assets = await validateMarketplaceAssets(directory, id)
  assert.deepEqual(
    assets.screenshots.map(asset => asset.name),
    ['01-home.jpg', '02-lyrics.webp']
  )
  assert.deepEqual(
    [assets.icon, ...assets.screenshots].map(asset => asset.url),
    [`assets/${id}/icon.png`, `assets/${id}/01-home.jpg`, `assets/${id}/02-lyrics.webp`]
  )
  assert.deepEqual(
    [assets.icon, ...assets.screenshots].map(asset => asset.path),
    [`plugins/assets/${id}/icon.png`, `plugins/assets/${id}/01-home.jpg`, `plugins/assets/${id}/02-lyrics.webp`]
  )
  assert.deepEqual(Buffer.from(assets.icon.contents), png)
})

test('accepts every documented image format and rejects incomplete marketplaces', async t => {
  for (const name of ['icon.jpg', 'icon.jpeg', 'icon.webp']) {
    const directory = await project(t)
    await mkdir(join(directory, 'marketplace'))
    await writeFile(join(directory, 'marketplace', name), name === 'icon.webp' ? webp : jpeg)
    const assets = await validateMarketplaceAssets(directory, id)
    assert.equal(assets.icon.url, `assets/${id}/${name}`)
    assert.deepEqual(assets.screenshots, [])
  }
  const {directory} = await discover(t)
  await writeFile(join(directory, 'marketplace', 'icon.webp'), webp)
  await rejects(validateMarketplaceAssets(directory, id), /exactly one icon/)
  await rm(join(directory, 'marketplace', 'icon.png'))
  await rm(join(directory, 'marketplace', 'icon.webp'))
  await rejects(validateMarketplaceAssets(directory, id), /exactly one icon/)
})

test('rejects unsafe names, unsupported formats, oversized images and too many screenshots', async t => {
  const cases: [string, Buffer, RegExp][] = [
    ['01_home.png', png, /Invalid screenshot file name/],
    ['Home.png', png, /Invalid screenshot file name/],
    ['01-home.gif', png, /Invalid screenshot file name/],
    ['01-home.png', jpeg, /format does not match/]
  ]
  for (const [name, contents, pattern] of cases) {
    const {directory, root} = await discover(t)
    await writeFile(join(root, 'screenshots', name), contents)
    await rejects(validateMarketplaceAssets(directory, id), pattern)
  }

  {
    const {directory, root} = await discover(t)
    await writeFile(join(root, 'icon.png'), Buffer.alloc(MARKETPLACE_IMAGE_LIMIT + 1, 1))
    await rejects(validateMarketplaceAssets(directory, id), /exceeds 3 MiB/)
  }

  {
    const {directory, root} = await discover(t)
    for (let index = 0; index <= MARKETPLACE_SCREENSHOT_LIMIT; index++) {
      await writeFile(join(root, 'screenshots', `${String(index).padStart(2, '0')}-shot.png`), png)
    }
    await rejects(validateMarketplaceAssets(directory, id), /at most 8 screenshots/)
  }
})

test('a dry-run publication adds the images to the registry entry without printing their bytes', async t => {
  const directory = await project(t)
  await mkdir(join(directory, 'code'))
  await writeFile(join(directory, 'code/main.js'), 'export function activate() {}\n')
  await writeFile(join(directory, 'self.test.mjs'), "import {test} from 'node:test'; test('author check', () => {})\n")
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({id, version: '1.0.0', format: 'bmplugin/1', hostApiVersion: 2, minAppVersion: '0.5.0', platforms: ['macos'], entry: 'code/main.js', permissions: []}))
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({name: 'Marketplace test', description: 'Images', category: 'tool', releases: [{version: '1.0.0', changelog: ['First']}]}))
  const root = join(directory, 'marketplace')
  await mkdir(join(root, 'screenshots'), {recursive: true})
  await writeFile(join(root, 'icon.png'), png)
  await writeFile(join(root, 'screenshots', '01-home.jpg'), jpeg)
  const marketplace = await validateMarketplaceAssets(directory, id)
  const messages: string[] = []
  const never = () => assert.fail('dry-run made a network call')
  const result = await publishProject(directory, {dryRun: true, marketplace}, {cli: never, fetchAsset: never, log: message => messages.push(message)})
  const entry = result.files[`plugins/packages/${id}/plugin.json`] as {icon: string; screenshots: string[]}
  assert.equal(entry.icon, `assets/${id}/icon.png`)
  assert.deepEqual(entry.screenshots, [`assets/${id}/01-home.jpg`])
  assert.deepEqual(Buffer.from(result.files[`plugins/assets/${id}/icon.png`] as Uint8Array), png)
  const logged = JSON.parse(messages[0])
  assert.deepEqual(logged.files[`plugins/assets/${id}/icon.png`], {bytes: png.length})
  assert.ok(!messages[0].includes(png.toString('base64').slice(0, 16)))
})
