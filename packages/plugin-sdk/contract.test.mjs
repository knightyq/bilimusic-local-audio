import {deepEqual, doesNotThrow, ok, throws} from 'node:assert/strict'
import test from 'node:test'
import {EVENTS, HOST_CONTRACTS, validateArgs, validateManifest} from './contract.mjs'

const manifest = overrides => ({
  format: 'bmplugin/1', hostApiVersion: 1, id: 'author.tool', version: '1.0.0',
  minAppVersion: '1.0.0', entry: 'code/main.js', platforms: ['macos'], permissions: [],
  ...overrides
})
const withVersion = value => manifest({version: value})
const withOrigins = origins => manifest({permissions: [{name: 'workspace.external', scope: {origins}}]})
const extensionCall = provider => [{provider, contract: 'catalog.search', version: 1, method: 'search', input: null}]
const label = length => 'a' + 'b'.repeat(length - 1)

test('blob usage events stay behind the storage.blob permission', () => {
  deepEqual(EVENTS['storage.changed'], 'storage.blob')
})

test('host contracts pin the standard provider contracts at version 1', () => {
  deepEqual({...HOST_CONTRACTS}, {
    'catalog.video-search': 1,
    'catalog.recording-search': 1,
    'catalog.lyrics-search': 1,
    'bilimusic.content.browse': 1,
    'bilimusic.content.resolve': 1
  })
  ok(Object.isFrozen(HOST_CONTRACTS))
})

test('plugin ids accept the same two-label shapes as the previous anchored pattern', () => {
  for (const id of ['a.b', 'author.tool', 'a0.b9', 'a-b.c-1']) {
    doesNotThrow(() => validateArgs('extensions.call', extensionCall(id)))
  }
  for (const id of [`${label(48)}.${label(48)}`, 'a0-9.z9-0']) {
    doesNotThrow(() => validateArgs('extensions.call', extensionCall(id)))
  }
  for (const id of ['A.b', 'a.B', 'a', 'a.b.c', '.b', 'a.', '1a.b', 'a-.b', '-a.b', 'a..b', `${label(49)}.b`, `a.${label(49)}`]) {
    throws(() => validateArgs('extensions.call', extensionCall(id)), {code: 'invalid_argument'})
  }
  throws(() => validateArgs('extensions.call', extensionCall(7)), {code: 'invalid_argument'})
  throws(() => validateArgs('extensions.call', extensionCall(`${'a'.repeat(100_000)}.b`)), {code: 'invalid_argument'})
  throws(() => validateArgs('extensions.call', extensionCall(`a.${'b'.repeat(100_000)}`)), {code: 'invalid_argument'})
  throws(() => validateArgs('extensions.call', extensionCall(`a${'.a'.repeat(50_000)}`)), {code: 'invalid_argument'})
  doesNotThrow(() => validateArgs('extensions.call', extensionCall(`${label(48)}.${label(48)}`)))
})

test('versions stay strict three-component semver shapes', () => {
  for (const value of ['0.0.0', '1.2.3', '999999999.0.1', '1.2.999999999', '12.34.56']) {
    doesNotThrow(() => validateManifest(withVersion(value)))
  }
  for (const value of ['01.2.3', '1.02.3', '1.2.03', '1.2', '1.2.3.x', '', 'a.b.c', '1.2.-3', ' 1.2.3', '1.2.3 ', '1.2.3\n', '1234567890.0.0', '0.1234567890.0']) {
    throws(() => validateManifest(withVersion(value)), {code: 'invalid_argument'})
  }
  throws(() => validateManifest(withVersion(`${'1'.repeat(100_000)}.0.0`)), {code: 'invalid_argument'})
  throws(() => validateManifest(withVersion(`1.${'9'.repeat(100_000)}.0`)), {code: 'invalid_argument'})
  throws(() => validateManifest(withVersion(undefined)), {code: 'invalid_argument'})
})

test('origins accept the same host and port shapes as the previous anchored pattern', () => {
  const accepted = [
    'https://example.com', 'https://localhost', 'https://a-b.c.d', 'https://example.com:443',
    'https://example.com:99999', 'https://.:1', 'https://-:80', `https://${'a'.repeat(100_000)}`,
    `https://${'a'.repeat(100_000)}:1`
  ]
  doesNotThrow(() => validateManifest(withOrigins(accepted)))
  for (const value of ['http://example.com', 'HTTPS://example.com', 'ftp://example.com', 'https://', 'https://:80',
    'https://example.com:', 'https://example.com:0', 'https://example.com:0443', 'https://example.com:100000',
    'https://example.com:80:90', 'https://example.com/path', 'https://exa mple.com', 'https://example.com?x',
    'https://example.com\n', 42]) {
    throws(() => validateManifest(withOrigins([value])), {code: 'invalid_argument'})
  }
  throws(() => validateManifest(withOrigins([`https://${'a'.repeat(100_000)}\n`])), {code: 'invalid_argument'})
  throws(() => validateManifest(withOrigins([`https://a:${'9'.repeat(100_000)}`])), {code: 'invalid_argument'})
})

test('blob keys and prefixes are bounded in UTF-8 bytes, matching the host', () => {
  const put = key => () => validateArgs('blob.put', [{key, bytes: new Uint8Array()}])
  const list = prefix => () => validateArgs('blob.list', [{prefix}])
  doesNotThrow(put('a'.repeat(256)))
  throws(put('a'.repeat(257)), {code: 'invalid_argument'})
  throws(put('\u4e2d'.repeat(86)), {code: 'invalid_argument'})
  doesNotThrow(put('\u4e2d'.repeat(85)))
  for (const key of ['', '../escape', 'dir\\file', 'a:b', '/absolute', 'nul\u0000']) throws(put(key), {code: 'invalid_argument'})
  doesNotThrow(list(''))
  doesNotThrow(list('a'.repeat(256)))
  throws(list('\u4e2d'.repeat(86)), {code: 'invalid_argument'})
})

test('blob.list accepts an omitted filter and validates supplied filters', () => {
  doesNotThrow(() => validateArgs('blob.list', []))
  throws(() => validateArgs('blob.list', [{limit: 0}]), {code: 'invalid_argument'})
})
