import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {PERMISSIONS, STANDALONE_PERMISSIONS} from '../packages/plugin-sdk/permissions.mjs'
import {METHODS, PARAMETER_LEVEL_PERMISSIONS, permissionsForCall, validateArgs, PERMISSIONS as CONTRACT_PERMISSIONS} from '../packages/plugin-sdk/contract.mjs'
import {generate, loadSource, platformAvailable, validateEntries} from '../scripts/plugins/generate-permissions.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const entryMap = entries => new Map(entries.map(entry => [entry.name, entry]))
const clone = () => structuredClone(entries)
const entries = await loadSource(root)
const byName = entryMap(entries)

test('generated permission set matches the SDK contract', async () => {
  assert.equal(PERMISSIONS.length, 35)
  assert.deepEqual([...PERMISSIONS].sort(), [...CONTRACT_PERMISSIONS].sort())
  const generatedTypes = read('../packages/plugin-sdk/permissions.d.mts')
  const union = generatedTypes.slice(generatedTypes.indexOf('export type PermissionName ='), generatedTypes.indexOf('export type PermissionRisk ='))
  const declared = [...union.matchAll(/'([a-z.]+)'/g)].map(match => match[1])
  assert.deepEqual([...PERMISSIONS].sort(), declared.sort())
  assert.match(read('../packages/plugin-sdk/dist/sdk.d.mts'), /import type \{\s*PermissionName\s*\} from '\.\.\/permissions\.mjs'/)
})

test('generated platform matrix matches the Rust rules', async () => {
  const rustRules = {
    'clipboard.read': ['macos', 'windows', 'linux', 'ios'],
    'clipboard.write': ['macos', 'windows', 'linux', 'ios'],
    'files.write': ['macos', 'windows', 'linux'],
    'notifications.send': ['macos', 'windows', 'linux', 'ios', 'android', 'car']
  }
  const rustAllows = (name, platform) => PERMISSIONS.includes(name) && (rustRules[name] ? rustRules[name].includes(platform) : true)
  for (const name of PERMISSIONS) {
    for (const platform of ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']) {
      assert.equal(platformAvailable(byName.get(name), platform), rustAllows(name, platform), `${name} on ${platform}`)
    }
  }
})

test('generated labels keep the 35 permission strings plus the legacy entry', async () => {
  const registry = read('../src/services/pluginRegistry.ts')
  assert.match(registry, /import \{permissionLabels as generatedPermissionLabels\} from '\.\/permissionLabels\.generated'/)
  assert.match(registry, /'recommendation-account': '读取已登录账号的推荐数据'/)

  const generated = read('../src/services/permissionLabels.generated.ts')
  const generatedLabels = Object.fromEntries([...generated.matchAll(/^ {2}'([a-z.-]+)': '([^']+)',?$/gm)].map(match => [match[1], match[2]]))
  assert.equal(Object.keys(generatedLabels).length, 35)
  assert.equal(generatedLabels['recommendation-account'], undefined)
  assert.equal(PERMISSIONS.length, 35)
})

test('source validation rejects invalid fixtures', async () => {
  assert.deepEqual(validateEntries(entries, {targetVersion: '0.6.0'}), [])
  const invalid = (fixture, pattern, options = {}) => {
    const problems = validateEntries(fixture, {targetVersion: '0.6.0', ...options})
    assert.ok(
      problems.some(problem => pattern.test(problem)),
      `expected ${pattern} in:\n${problems.join('\n')}`
    )
  }

  invalid(entries, /newer than target version/, {targetVersion: '0.5.4'})
  const duplicate = clone()
  duplicate.push(structuredClone(duplicate[0]))
  invalid(duplicate, /duplicate name views\.open/)

  const uppercase = clone()
  uppercase[0].name = 'views.Open'
  invalid(uppercase, /lowercase letters and dots/)

  const long = clone()
  long[0].name = `audio.${'x'.repeat(60)}`
  invalid(long, /exceeds 64 bytes/)

  invalid(clone(), /ghost\.permission/, {methods: {...METHODS, 'ghost.call': {permission: 'ghost.permission'}}})

  const orphan = clone()
  entryMap(orphan).get('workspace.external').standalone = false
  invalid(orphan, /not referenced by METHODS/)

  const semver = clone()
  semver[0].introducedIn = '0.5'
  invalid(semver, /introducedIn must be semver/)

  const newer = clone()
  newer[0].introducedIn = '0.6.1'
  invalid(newer, /newer than target version/)

  const platform = clone()
  platform[0].platforms.include[0] = 'amiga'
  invalid(platform, /unknown platforms amiga/)

  const empty = clone()
  empty[0].platforms = {exclude: ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']}
  invalid(empty, /no platform can use views\.open/)

  const risk = clone()
  risk[0].risk = 'critical'
  invalid(risk, /risk must be one of/)
})

test('committed permission artifacts are up to date', async () => {
  const {entries: source, stale} = await generate({check: true, root})
  assert.equal(source.length, 35)
  assert.deepEqual(stale, [])
})

test('standalone and argument permissions cover the registered grants without changing method defaults', () => {
  assert.deepEqual(
    STANDALONE_PERMISSIONS,
    entries.filter(entry => entry.standalone).map(entry => entry.name)
  )
  const allRules = Object.values(PARAMETER_LEVEL_PERMISSIONS).flat()
  for (const name of STANDALONE_PERMISSIONS)
    assert.ok(
      allRules.some(rule => rule.permission === name),
      name
    )
  for (const [method, rules] of Object.entries(PARAMETER_LEVEL_PERMISSIONS)) {
    assert.ok(Object.hasOwn(METHODS, method))
    assert.ok(Object.isFrozen(rules))
    for (const rule of rules) assert.ok(PERMISSIONS.includes(rule.permission))
  }
  assert.equal(METHODS['views.referenceArtwork'].permission, 'http.request')
  assert.deepEqual(permissionsForCall('views.referenceArtwork', [{url: 'https://images.example.com/a'}]), ['http.request', 'views.open'])
  assert.deepEqual(permissionsForCall('workspace.open', [{kind: 'search'}]), [])
  assert.deepEqual(permissionsForCall('workspace.open', [{kind: 'external'}]), ['workspace.external'])
  assert.deepEqual(permissionsForCall('files.pick', [{mode: 'open'}]), ['files.read'])
  assert.deepEqual(permissionsForCall('files.pick', [{mode: 'save'}]), ['files.write'])
  for (const [source, grant] of Object.entries({microphone: 'audio.capture', current: 'audio.current', file: 'audio.decode'})) {
    assert.deepEqual(permissionsForCall('audio.sample', [{source}]), [grant])
  }
  const enrich = [{fields: ['lyrics']}, {fields: ['metadata', 'lyrics']}]
  assert.deepEqual(permissionsForCall('player.getQueue', []), ['player.read'])
  assert.deepEqual(permissionsForCall('player.run', [{kind: 'pause'}]), ['player.control'])
  assert.deepEqual(permissionsForCall('player.run', [{kind: 'play', enrich}]), ['player.control', 'metadata.write', 'lyrics.write'])
  assert.deepEqual(permissionsForCall('player.editQueue', [{edit: {kind: 'add', enrich: enrich.slice(0, 1)}}]), ['player.queue.write', 'lyrics.write'])
  assert.deepEqual(permissionsForCall('catalog.matchExternal', [{}]), ['catalog.search'])
  assert.deepEqual(permissionsForCall('library.commit', [{actions: [{kind: 'playlist.add'}, {kind: 'track.lyrics'}, {kind: 'track.enrich', fields: ['metadata']}]}]).sort(), ['library.write', 'lyrics.write', 'metadata.write'])
  assert.deepEqual(permissionsForCall('downloads.request', [{target: {tracks: ['t']}}]), ['downloads.request'])
  assert.deepEqual(permissionsForCall('downloads.request', [{target: {video: {}}}]), ['downloads.request', 'catalog.search'])
})

test('download windows use one limit for requests and management', () => {
  const tracks = Array.from({length: 200}, (_, i) => 'track-' + i)
  validateArgs('downloads.request', [{target: {tracks}}])
  validateArgs('downloads.manage', [{action: 'retry', items: tracks}])
  tracks.push('extra')
  assert.throws(() => validateArgs('downloads.request', [{target: {tracks}}]), {code: 'invalid_argument'})
  assert.throws(() => validateArgs('downloads.manage', [{action: 'remove', items: tracks}]), {code: 'invalid_argument'})
})
