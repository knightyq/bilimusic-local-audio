import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {updaterManifest, validateUpdateDownload} from '../updater.mjs'
const releases = {
  version: '0.3.5',
  platforms: [
    {id: 'android-large', status: 'available', version: '0.3.4'},
    {id: 'mac', status: 'available'},
    {id: 'ios', status: 'available'}
  ]
}
test('OTA counters validate edition and actual package version', () => {
  assert.deepEqual(validateUpdateDownload({version: '0.3.4', platform: 'android-large', source: 'ota'}, releases), {version: '0.3.4', platform: 'android-large', source: 'ota'})
  assert.equal(validateUpdateDownload({version: '0.3.5', platform: 'mac', source: 'ota'}, releases).platform, 'mac')
  for (const body of [null, {}, {version: '0.3.5', platform: 'android-large', source: 'ota'}, {version: '0.3.5', platform: 'ios', source: 'ota'}, {version: '0.3.5', platform: 'mac', source: 'untrusted'}]) assert.throws(() => validateUpdateDownload(body, releases))
})
test('desktop update feed is absent until a signed package has been published', () => {
  const folder = mkdtempSync(join(tmpdir(), 'updater-test-')),
    file = join(folder, 'updater.json')
  try {
    assert.equal(updaterManifest(file), null)
    writeFileSync(file, '{"version":"0.3.5","platforms":{}}')
    assert.equal(updaterManifest(file), null)
    writeFileSync(file, '{"version":"0.3.5","platforms":{"darwin-aarch64":{"url":"signed"}}}')
    assert.ok(updaterManifest(file))
    writeFileSync(file, '<html>blocked</html>')
    assert.equal(updaterManifest(file), null)
  } finally {
    rmSync(folder, {recursive: true})
  }
})

test('OTA counts for desktop architectures remain separate', () => {
  const releases = {version: '0.3.5', platforms: ['mac', 'mac-intel', 'windows', 'windows-arm64'].map(id => ({id, status: 'available'}))}
  for (const platform of ['mac', 'mac-intel', 'windows', 'windows-arm64']) assert.equal(validateUpdateDownload({version: '0.3.5', platform, source: 'ota'}, releases).platform, platform)
})

test('32-bit and 64-bit TV update downloads retain separate counters', () => {
  const releases = {version: '0.3.5', platforms: ['android-large', 'android-large-armv7'].map(id => ({id, status: 'available'}))}
  for (const platform of ['android-large', 'android-large-armv7']) assert.equal(validateUpdateDownload({version: '0.3.5', platform, source: 'ota'}, releases).platform, platform)
})

import {clientUpdatePath, updateRoute} from '../updater.mjs'
test('a single endpoint preserves legacy reads and routes identified clients to the same signed asset', () => {
  const endpoint = '/api/v1/updater'
  assert.equal(clientUpdatePath(endpoint), null)
  assert.equal(clientUpdatePath(endpoint + '?check=1'), null)
  assert.throws(() => clientUpdatePath(endpoint + '?version=0.6.1'), {status: 400})
  const route = clientUpdatePath(endpoint + '?platform=mac&version=0.6.1&build=1')
  const catalog = {version: '0.6.2', platforms: [{id: 'mac', status: 'available', build: 1}]}
  const item = {size: 123, build: 1, signature: 'signed', sha256: 'a'.repeat(64), url: 'https://github.com/licpp/BiliMusic-Desktop/releases/download/v0.6.2/BiliMusic_mac.tar.gz', cnbUrl: 'https://cnb.cool/bilimusic-desktop/releases/-/releases/download/v0.6.2/BiliMusic_mac.tar.gz'}
  const feed = {version: catalog.version, platforms: {'darwin-aarch64': item}}
  const pick = path => updateRoute(path, catalog, feed)
  const result = pick(route).platforms['darwin-aarch64']
  assert.equal(result.signature, item.signature)
  for (const [url, expected] of [
    [result.url, item.cnbUrl],
    [result.fallbacks[0], item.url]
  ]) {
    assert.equal(new URL(url).origin, 'https://bilimusic.cn')
    assert.equal(pick(new URL(url).pathname).location, expected)
  }
  item.build++
  assert.equal(pick(route), null)
  assert.throws(() => pick(new URL(result.url).pathname), {status: 409})
})
