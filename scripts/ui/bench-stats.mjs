import assert from 'node:assert/strict'
export const baseline = 'a1369100c53d8bc71c0c65639205d9bd07f29582'
export const themes = ['light', 'dark', 'plugin']
export function* schedule(quick) {
  for (const theme of quick ? ['dark'] : themes) {
    for (let round = quick ? 0 : -5; round < (quick ? 1 : 30); round++) {
      yield* trial(theme, round)
    }
  }
}
function* trial(theme, round) {
  for (const name of Math.abs(round % 2) ? ['candidate', 'baseline'] : ['baseline', 'candidate']) {
    for (const condition of ['cold', 'reopen']) yield {name, round, theme, condition, entry: 'html'}
  }
  for (const entry of ['direct', 'standard']) for (const condition of ['cold', 'hot']) yield {name: 'candidate', round, theme, entry, condition}
}
const hash = /^[a-f0-9]{64}$/
function environment(record, revision) {
  assert.ok(!record.quick && record.profile === 'release' && record.platform && record.hardware && record.mode)
  assert.equal(record.pkg.cover, '8b4db5e4598fc252bfa6847ce3abf05deb7a2e49554fa85ddbc8931b3825f8e3')
  assert.equal(record.pkg.count, 3000)
  assert.equal(record.pkg.responseMs, 50)
  assert.equal(record.pkg.digest, '3108f411eace3436b66b5baae461a0ae2a2b120ac8845df911114a75fca541c3')
  assert.ok(hash.test(record.pkg.html) && hash.test(record.pkg.library))
  assert.equal(record.builds.length, 2)
  for (const [i, name] of ['baseline', 'candidate'].entries()) {
    const build = record.builds[i]
    assert.equal(build.name, name)
    assert.equal(build.revision, i ? revision : baseline)
    assert.ok(hash.test(build.sha256) && hash.test(build.lock))
  }
  assert.notEqual(record.builds[0].sha256, record.builds[1].sha256)
}
function verifyRow(sample, expected) {
  for (const [key, value] of Object.entries(expected)) assert.equal(sample[key], value, 'Unexpected ' + key + ' ' + sample[key])
  const required = expected.entry === 'html' ? ['dispatched', 'ready'] : ['dispatched', 'ready', 'click', 'resolve', 'resolved', 'play']
  for (const key of required) assert.ok(Number.isFinite(sample[key]) && sample[key] >= 0, 'Invalid ' + key)
  assert.ok(sample.ready >= sample.dispatched)
  if (expected.entry !== 'html') assert.ok(sample.click <= sample.ready && sample.resolved - sample.resolve >= 48 && sample.resolved <= sample.play)
}
function memory(record, start) {
  assert.equal(record.samples.length, start + 55)
  assert.equal(record.memory.length, 55)
  for (const [i, item] of record.memory.entries()) {
    const round = i - 5
    verifyRow(record.samples[start + i], {name: 'candidate', round, theme: 'dark', entry: 'html', condition: 'reclaim', acceleration: round % 2 === 0})
    assert.ok(item.round === round && Number.isSafeInteger(item.rss) && item.rss > 0 && item.processes >= 1)
  }
  const before = record.memory[4].rss
  const after = record.memory.at(-1).rss
  const limit = before + Math.max(before * 0.1, 16 * 1024 * 1024)
  return {before, after, limit, pass: after <= limit}
}
export function summarize(record, revision) {
  environment(record, revision)
  const groups = new Map()
  let offset = 0
  for (const step of schedule(false)) {
    const sample = record.samples[offset++]
    verifyRow(sample, step)
    if (step.round < 0) continue
    for (const metric of sample.entry === 'html' ? ['ready'] : ['ready', 'play']) {
      const key = [step.theme, step.name, step.entry, step.condition, metric].join('/')
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(sample[metric])
    }
  }
  const p95 = key => {
    const list = groups.get(key)
    assert.equal(list.length, 30)
    return list.toSorted((a, b) => a - b)[28]
  }
  const results = []
  for (const key of groups.keys()) {
    const limit = budget(key, p95)
    // The native host closes the independent page on dismissal. Reopening it
    // does not claim the faster suspended-page budget.
    results.push({key, p95: p95(key), limit, pass: limit === null || p95(key) <= limit})
  }
  const rss = memory(record, offset)
  return {results, rss, pass: rss.pass && results.every(row => row.pass)}
}
export function csv(record) {
  const fields = ['name', 'theme', 'entry', 'condition', 'round', 'dispatched', 'click', 'ready', 'resolve', 'resolved', 'play', 'acceleration']
  return ['platform,' + fields.join(','), ...record.samples.map(sample => record.platform + ',' + fields.map(k => sample[k] ?? '').join(','))].join('\n') + '\n'
}

function budget(key, p95) {
  const [theme, name, entry, condition, metric] = key.split('/')
  if (entry === 'html') {
    if (name === 'candidate' && condition === 'cold') return p95(theme + '/baseline/html/cold/ready') * 1.1
    return null
  }
  if (metric === 'play') return 1500
  return condition === 'cold' ? 800 : 200
}
