import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {schedule, summarize, baseline} from '../scripts/ui/bench-stats.mjs'
import {thresholds} from '../scripts/ui/delivery-metrics.mjs'
import {verify, cases, required} from '../scripts/ui/verify-delivery.mjs'
import {PROTOCOL_VERSIONS} from '../packages/plugin-sdk/contract.mjs'
const revision = 'c'.repeat(40)
const digest = 'a'.repeat(64)
const requested = {dispatched: 10, ready: 100, click: 99, resolve: 110, resolved: 161, play: 250}
function recording() {
  const samples = [...schedule(false)].map(s => ({...s, ...requested}))
  const memory = []
  for (let round = -5; round < 50; round++) {
    samples.push({...requested, theme: 'dark', name: 'candidate', round, entry: 'html', condition: 'reclaim', acceleration: round % 2 === 0})
    memory.push({round, rss: 64 * 1024 * 1024, processes: 1})
  }
  return {
    builds: [
      {name: 'baseline', revision: baseline, sha256: digest, lock: digest},
      {name: 'candidate', revision, sha256: 'b'.repeat(64), lock: digest}
    ],
    samples,
    memory,
    pkg: {count: 3000, cover: '8b4db5e4598fc252bfa6847ce3abf05deb7a2e49554fa85ddbc8931b3825f8e3', html: digest, library: digest, responseMs: 50, digest: '3108f411eace3436b66b5baae461a0ae2a2b120ac8845df911114a75fca541c3'},
    platform: 'darwin',
    hardware: 'test machine',
    mode: 'fixed',
    profile: 'release'
  }
}
test('30 samples per group use sorted position 29 without warmups or theme pooling', () => {
  const raw = recording()
  const hot = raw.samples.filter(s => s.theme === 'light' && s.entry === 'direct' && s.condition === 'hot')
  assert.equal(hot.length, 35)
  hot[0].ready = 8000
  hot[5].ready = 8000
  const result = summarize(raw, revision)
  assert.equal(result.results.length, 36)
  assert.ok(result.pass)
  hot[6].ready = 201
  const failed = summarize(raw, revision).results.filter(row => !row.pass)
  assert.deepEqual(failed, [{key: 'light/candidate/direct/hot/ready', p95: 201, limit: 200, pass: false}])
})
test('sampling rejects skipped, reordered and debug records, RSS and playback outliers', () => {
  const raw = recording()
  for (const record of [
    {...raw, quick: true},
    {...raw, profile: 'debug'},
    {...raw, samples: raw.samples.slice(1)},
    {...raw, samples: [raw.samples[1], ...raw.samples.slice(1)]}
  ])
    assert.throws(() => summarize(record, revision))
  raw.memory.at(-1).rss += 17 * 1024 * 1024
  assert.equal(summarize(raw, revision).rss.pass, false)
  for (const row of raw.samples) if (row.entry === 'standard') row.play = 1501
  assert.equal(summarize(raw, revision).results.filter(row => !row.pass).length, 6)
})
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'delivery-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  function put(path, value) {
    const bytes = JSON.stringify(value)
    writeFileSync(join(root, path), bytes)
    return {path, sha256: createHash('sha256').update(bytes).digest('hex')}
  }
  const proof = put('proof', {test: true})
  const report = {sourceSha: revision, expected: 'ok', actual: 'ok', reviewer: 'test', status: 'passed', evidence: [proof]}
  const results = {
    steps: Array.from({length: 18}, (_, i) => ({...report, caseId: 'step' + i, step: 'S' + String(i + 1).padStart(2, '0')})),
    cases: cases.map(caseId => ({...report, caseId, metrics: Object.fromEntries(Object.entries(thresholds[caseId] ?? {}).map(([name, rule]) => [name, typeof rule === 'number' ? rule : (rule.min ?? 0)]))})),
    platforms: ['macos', 'windows', 'linux', 'android', 'car', 'ios', 'harmony'].map(platform => ({...report, platform, caseId: platform, exitCode: 0, skippedRequired: 0, layout: true, nativeTests: true, window: true})),
    unresolved: []
  }
  const repos = Object.fromEntries(['H', 'M', 'R', 'T'].map(name => [name, {sha: revision, lock: proof}]))
  const artifacts = required.map(id => {
    const ref = put(id, id)
    const signature = put(id + '.json', {sha256: ref.sha256, signer: 'test', verified: true})
    const version = ['plugin-sdk', 'plugin-tools', 'plugin-ui'].includes(id) ? JSON.parse(readFileSync(new URL('../packages/' + id + '/package.json', import.meta.url), 'utf8')).version : '0.6.0'
    return {...ref, id, sourceSha: revision, version, appId: 'test', build: 1, signer: 'test', signature, restore: 'old', location: 'local'}
  })
  const raw = recording()
  raw.builds[1].lock = proof.sha256
  const doc = {version: '0.6.0', minimumHost: '0.6.0', repos, protocols: PROTOCOL_VERSIONS, results: put('results', results), performance: put('raw', raw), artifacts, owner: 'maintainer', reviewer: 'reviewer', signedOff: true, published: false}
  return {doc, results, root, put}
}
test('evidence verifier requires all four repositories, every platform, bound signatures, evidence hashes and separate review', t => {
  const {doc, root, results, put} = fixture(t)
  assert.deepEqual(verify(doc, root), [])
  for (const patch of [{reviewer: doc.owner}, {published: true}, {repos: {}}, {protocols: {}}, {version: '0.5.4'}, {artifacts: doc.artifacts.slice(1)}]) assert.ok(verify({...doc, ...patch}, root).length)
  const altered = structuredClone(doc)
  altered.artifacts[0].signature = altered.artifacts[1].signature
  assert.ok(verify(altered, root).length)
  for (const change of [
    r => (r.cases[6].metrics.anchorErrorPx = 2.01),
    r => (r.cases[11].metrics.minRaceRuns = 99),
    r => delete r.cases[15].metrics,
    r => (r.cases[8].metrics.retainedPages = -1),
    r => r.cases.pop(),
    r => (r.cases[1] = r.cases[0]),
    r => (r.steps[0].status = 'skipped'),
    r => r.platforms[0].skippedRequired++,
    r => r.platforms[0].exitCode++,
    r => (r.cases[0].evidence = [])
  ]) {
    const next = structuredClone(results)
    change(next)
    assert.ok(verify({...doc, results: put('other', next)}, root).length)
  }
  put('proof', {modified: true})
  assert.ok(verify(doc, root).length)
})
