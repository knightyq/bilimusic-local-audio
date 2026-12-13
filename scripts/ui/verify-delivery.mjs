import {createHash} from 'node:crypto'
import {readFileSync, realpathSync} from 'node:fs'
import {dirname, relative, resolve, isAbsolute} from 'node:path'
import {parseArgs, isDeepStrictEqual} from 'node:util'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {checkMetrics} from './delivery-metrics.mjs'
import {summarize} from './bench-stats.mjs'
import {PROTOCOL_VERSIONS} from '../../packages/plugin-sdk/contract.mjs'

const version = key => JSON.parse(readFileSync(new URL('../../packages/' + key + '/package.json', import.meta.url), 'utf8')).version
const hash = /^[0-9a-f]{64}$/
const platforms = ['macos', 'windows', 'linux', 'android', 'car', 'ios', 'harmony']
const packages = ['plugin-sdk', 'plugin-tools', 'plugin-ui']
export const required = [...platforms, ...packages, 'registry', 'website', 'bilimusic.daily', 'licpp.music-charts', 'toolchain', 'rollback', 'changes']
export const cases = Array.from({length: 17}, (_, i) => 'D' + String(i + 1).padStart(2, '0'))
const steps = Array.from({length: 18}, (_, i) => 'S' + String(i + 1).padStart(2, '0'))
const fields = (obj, names) => names.every(k => typeof obj?.[k] === 'string' && obj[k].trim())
function file(root, ref) {
  assert.ok(ref && hash.test(ref.sha256) && !isAbsolute(ref.path), 'File reference must include path and SHA-256')
  const source = realpathSync(resolve(root, ref.path))
  const path = relative(realpathSync(root), source)
  assert.ok(path && !isAbsolute(path) && !path.startsWith('..'), 'File outside delivery')
  const bytes = readFileSync(source)
  assert.ok(bytes.length > 0 && createHash('sha256').update(bytes).digest('hex') === ref.sha256, 'Missing or changed file ' + path)
  return bytes
}
function exact(items, names, key) {
  assert.ok(Array.isArray(items), 'Expected ' + key + ' list')
  const actual = items.map(i => i[key]).sort()
  assert.deepEqual(actual, [...names].sort(), 'Missing, unexpected or duplicate ' + key + ' in ' + actual.join(','))
}
function sources(doc, root) {
  for (const repo of ['H', 'M', 'T', 'R']) {
    const item = doc.repos[repo]
    assert.match(item.sha, /^[0-9a-f]{40}$/)
    file(root, item.lock)
  }
  assert.equal(doc.minimumHost, '0.6.0')
  assert.ok(isDeepStrictEqual(doc.protocols, PROTOCOL_VERSIONS), 'Protocol versions differ')
  assert.match(doc.version, /^\d+\.\d+\.\d+$/)
  assert.ok(doc.version.localeCompare(doc.minimumHost, 'en', {numeric: true}) >= 0, 'Application is older than required plugin API')
}
function evidence(item, root) {
  assert.equal(item.status, 'passed', item.caseId + ' did not pass')
  assert.ok(fields(item, ['reviewer', 'expected']) && (fields(item, ['actual']) || (item.actual && typeof item.actual === 'object' && Object.keys(item.actual).length)), 'Missing review for ' + item.caseId)
  assert.ok(item.evidence?.length, 'No evidence for ' + item.caseId)
  for (const ref of item.evidence) file(root, ref)
}
function suites(doc, root) {
  const results = JSON.parse(file(root, doc.results))
  exact(results.steps, steps, 'step')
  exact(results.cases, cases, 'caseId')
  exact(results.platforms, platforms, 'platform')
  const checks = [...results.steps, ...results.cases, ...results.platforms]
  assert.equal(new Set(checks.map(item => item.caseId)).size, checks.length, 'Repeated caseId')
  for (const item of checks) {
    assert.ok(fields(item, ['caseId', 'sourceSha']) && Object.values(doc.repos).some(repo => repo.sha === item.sourceSha), 'Unknown source for ' + item.caseId)
    evidence(item, root)
  }
  for (const item of results.cases) checkMetrics(item)
  for (const item of results.platforms) {
    assert.equal(item.sourceSha, doc.repos.H.sha)
    assert.equal(item.exitCode, 0)
    assert.equal(item.skippedRequired, 0)
    assert.equal(item.layout, true)
    if (['macos', 'windows', 'linux'].includes(item.platform)) assert.equal(item.window, true)
    else assert.equal(item.nativeTests, true)
  }
  assert.deepEqual(results.unresolved, [])
}
function artifact(row, doc, root) {
  file(root, row)
  const id = row.id
  const source = {toolchain: 'T', registry: 'R', 'licpp.music-charts': 'M'}[id] ?? 'H'
  assert.equal(row.sourceSha, doc.repos[source].sha, id + ' source mismatch')
  assert.ok(fields(row, ['version', 'restore', 'location']), id + ' missing recovery or location')
  if (packages.includes(id)) assert.equal(row.version, version(id))
  if (platforms.includes(id)) {
    assert.equal(row.version, doc.version)
    assert.ok(Number.isSafeInteger(row.build) && row.build > 0 && fields(row, ['appId']), 'Invalid application build ' + id)
  }
  if (platforms.includes(id) || ['registry', 'licpp.music-charts', 'bilimusic.daily'].includes(id)) {
    assert.ok(fields(row, ['signer']), 'Missing signer ' + id)
    const signature = JSON.parse(file(root, row.signature))
    assert.equal(signature.verified, true)
    assert.equal(signature.sha256, row.sha256)
    assert.equal(signature.signer, row.signer)
  }
  if (doc.published) {
    assert.equal(row.download.sha256, row.sha256)
    assert.notEqual(realpathSync(resolve(root, row.download.path)), realpathSync(resolve(root, row.path)))
    file(root, row.download)
  }
}
export function verify(doc, root) {
  const errors = []
  const check = (label, action) => {
    try {
      action()
    } catch (error) {
      errors.push(label + ' ' + error.message)
    }
  }
  check('Sources', () => sources(doc, root))
  check('Reports', () => suites(doc, root))
  check('Performance', () => {
    const raw = JSON.parse(file(root, doc.performance))
    assert.equal(raw.builds[1].lock, doc.repos.H.lock.sha256, 'Benchmark lock differs')
    const result = summarize(raw, doc.repos.H.sha)
    assert.ok(result.pass, 'P95 or RSS exceeded')
  })
  check('Artifacts', () => exact(doc.artifacts, required, 'id'))
  if (Array.isArray(doc.artifacts)) for (const row of doc.artifacts) check(row?.id ?? 'artifact', () => artifact(row, doc, root))
  check('Sign-off', () => {
    assert.ok(fields(doc, ['owner', 'reviewer']) && doc.owner.trim() !== doc.reviewer.trim(), 'Two reviewers required')
    assert.equal(doc.signedOff, true)
    assert.equal(typeof doc.published, 'boolean')
    if (doc.published) assert.equal(doc.authorized, true)
  })
  return errors
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {values} = parseArgs({options: {manifest: {type: 'string'}, help: {type: 'boolean'}}})
  if (values.help) console.log('npm run verify:ui-plugin -- --manifest delivery.json    Verify local files, release metadata, evidence, raw timing samples and two-person sign-off.')
  else {
    const path = resolve(values.manifest ?? 'delivery.json')
    const errors = verify(JSON.parse(readFileSync(path, 'utf8')), dirname(path))
    if (errors.length) {
      console.error(errors.join('\n'))
      process.exitCode = 1
    } else console.log('D01–D17 verified')
  }
}
