import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lookupFeedback} from '../feedback-tracking.mjs'
import {validateFeedback} from '../validation.mjs'
const input = {category: 'bug', platform: 'macOS', title: '视频无法加载', message: '点击视频之后始终显示正在加载。', contact: '', version: '0.1.4', consent: true, policyVersion: '2026-10-26'}

test('feedback status exposes the original description through a non-anonymous tracking key', async () => {
  const trackingKey = 'a'.repeat(43)
  const hash = createHash('sha256').update(trackingKey).digest('hex')
  const description = '点击后没有声音。\n\n重新进入仍能复现。'
  const pool = {
    async query(sql, [key]) {
      assert.ok(sql.includes('COALESCE(f.original_message,f.message) AS description'))
      assert.ok(sql.includes('WHERE f.tracking_key_hash=$1 AND f.anonymous=false'))
      return {rows: key === hash ? [{id: 'feedback-id', status: 'new', created_at: '2026-11-28', description, replies: [], follow_ups: [], resolutions: [], can_follow_up: true, contact: 'private', tracking_key_hash: hash}] : []}
    }
  }
  assert.deepEqual(await lookupFeedback(pool, {trackingKey}), {id: 'feedback-id', status: 'new', createdAt: '2026-11-28', description, canFollowUp: true, replies: []})
  await assert.rejects(lookupFeedback(pool, {trackingKey: 'b'.repeat(43)}), {status: 404})
  await assert.rejects(lookupFeedback(pool, {trackingKey, id: 'feedback-id'}), {status: 400})
})
test('legacy app feedback can omit the anonymous flag and contact details', () => {
  const result = validateFeedback(input, input.policyVersion)
  assert.equal(result.title, input.title)
  assert.equal(result.anonymous, undefined)
  assert.equal(result.trackingKeyHash, undefined)
  assert.equal(result.contact, '')
})
test('reject missing consent, stale policy, oversized input and an unknown category', () => {
  for (const patch of [{consent: false}, {policyVersion: 'old'}, {message: 'x'.repeat(5001)}, {category: 'unknown'}]) assert.throws(() => validateFeedback({...input, ...patch}, input.policyVersion))
})
test('rights feedback requires a reply channel', () => {
  assert.throws(() => validateFeedback({...input, category: 'copyright'}, input.policyVersion))
  assert.ok(validateFeedback({...input, category: 'copyright', contact: 'rights@example.com'}, input.policyVersion))
})

test('app feedback validates and separates reply email and other contact', () => {
  const email = ' Reply+Playback@example.com '
  const result = validateFeedback({...input, email, contact: ' QQ 1234 '}, input.policyVersion)
  assert.equal(result.email, email.trim())
  assert.equal(result.contact, 'QQ 1234')
  assert.equal(validateFeedback({...input, email: ' '}, input.policyVersion).email, undefined)
  for (const invalid of [null, 123, 'one@two', 'one@@example.com', 'one @example.com', '.one@example.com', 'o..ne@example.com', 'one.@example.com', 'one@example..com', 'one@-example.com', 'one@exämple.com', `${'a'.repeat(65)}@example.com`, `one@${'a'.repeat(64)}.com`]) {
    assert.throws(() => validateFeedback({...input, email: invalid}, input.policyVersion), {status: 400})
  }
})

test('plugin diagnostics expose only the host profiling fields', () => {
  const operation = '2a05822d-c10d-4fa0-82d8-aee47ecb8429'
  const event = {operation, area: 'plugin', step: 'plugin-deactivate', outcome: 'failed', pluginId: 'outside.chapter-editor', pluginVersion: '2.0.1', elapsedMs: 500, code: 'plugin_timeout'}
  const report = fields => ({schemaVersion: 1, operation, records: [{at: 1_795_000_000_000, build: '0.4.8.50', event: {...event, ...fields}}]})
  assert.deepEqual(validateFeedback({...input, diagnostic: report({})}, input.policyVersion).diagnostic, report({}))
  for (const fields of [{pluginId: 'outside/injected'}, {pluginVersion: '02.1.0'}, {area: 'playback'}, {step: 'start'}, {cookie: 'private'}, {bvid: 'BV1uU3v62ENe'}]) {
    assert.throws(() => validateFeedback({...input, diagnostic: report(fields)}, input.policyVersion), {status: 400})
  }
})

test('app rights feedback accepts either reply channel and leaves UID as an optional clue', () => {
  const rights = {...input, category: 'copyright', shareBilibiliUid: true, bilibiliUid: '123456'}
  assert.equal(validateFeedback({...rights, email: 'rights@example.com'}, input.policyVersion).email, 'rights@example.com')
  assert.equal(validateFeedback({...rights, contact: 'QQ 1234'}, input.policyVersion).contact, 'QQ 1234')
  assert.throws(() => validateFeedback(rights, input.policyVersion), {status: 400})
})

test('explicit app feedback distinguishes anonymous and tracked modes', () => {
  const optedUid = {shareBilibiliUid: true, bilibiliUid: '123456'}
  const trackingKeyHash = 'a'.repeat(64)
  const base = {...input}
  delete base.contact
  const anon = {...base, anonymous: true}
  const tracked = {...base, ...optedUid, anonymous: false, trackingKeyHash}
  assert.equal(validateFeedback(anon, input.policyVersion).contact, '')
  assert.equal(validateFeedback(tracked, input.policyVersion).trackingKeyHash, trackingKeyHash)
  for (const data of [
    {...anon, ...optedUid},
    {...anon, trackingKeyHash},
    {...anon, email: 'reply@example.com'},
    {...anon, contact: 'QQ 1234'},
    {...tracked, trackingKeyHash: 'A'.repeat(64)},
    {...tracked, anonymous: undefined},
    {...tracked, shareBilibiliUid: false},
    {...base, anonymous: 'false'}
  ]) {
    assert.throws(() => validateFeedback(data, input.policyVersion), {status: 400})
  }
  assert.equal(validateFeedback({...anon, category: 'copyright', email: 'reply@example.com'}, input.policyVersion).email, 'reply@example.com')
})

test('Android users can submit platform-specific feedback', () => {
  assert.equal(validateFeedback({...input, platform: 'Android'}, input.policyVersion).platform, 'Android')
})
test('HarmonyOS testers can submit platform-specific feedback', () => {
  assert.equal(validateFeedback({...input, platform: 'HarmonyOS'}, input.policyVersion).platform, 'HarmonyOS')
})

test('app feedback stores an exact UID only when the user opts in', () => {
  const bilibiliUid = '9007199254740993'
  assert.equal(validateFeedback({...input, platform: 'Linux'}, input.policyVersion).platform, 'Linux')
  assert.equal(validateFeedback({...input, shareBilibiliUid: true, bilibiliUid}, input.policyVersion).bilibiliUid, bilibiliUid)
  assert.equal(validateFeedback({...input, shareBilibiliUid: false}, input.policyVersion).bilibiliUid, undefined)
  for (const patch of [{bilibiliUid}, {shareBilibiliUid: false, bilibiliUid}, {shareBilibiliUid: true}, ...[123, '0123', '+123', '0', '9223372036854775808', '123 '].map(value => ({shareBilibiliUid: true, bilibiliUid: value})), {category: 'copyright', shareBilibiliUid: true, bilibiliUid}]) {
    assert.throws(() => validateFeedback({...input, ...patch}, input.policyVersion), {status: 400})
  }
})

test('app feedback accepts the current structured device environment only', () => {
  const environment = {
    system: 'Android 10',
    systemBuild: 'QP1A.190711.020',
    apiLevel: 29,
    deviceModel: 'Car Head Unit',
    architecture: 'aarch64',
    webview: 'Android WebView 66.0.3359.158',
    webviewPackage: 'com.google.android.webview',
    largeScreen: true
  }
  assert.deepEqual(validateFeedback({...input, environment}, input.policyVersion).environment, environment)
  for (const patch of [{cookie: 'private'}, {deviceModel: 'https://other.example'}, {system: ''}, {webview: null}, {apiLevel: 0}, {apiLevel: '29'}, {largeScreen: 'true'}]) {
    assert.throws(() => validateFeedback({...input, environment: {...environment, ...patch}}, input.policyVersion), {status: 400})
  }
  assert.throws(() => validateFeedback({...input, policyVersion: 'old'}, input.policyVersion), {
    status: 409,
    code: 'feedback_policy_changed'
  })
})

test('feedback email labels accept 63 characters and reject longer or ambiguous labels', () => {
  const accepted = `one@${'a'.repeat(63)}.com`
  assert.equal(validateFeedback({...input, email: accepted}, input.policyVersion).email, accepted)
  for (const email of [`one@${'a'.repeat(64)}.com`, `one@-${'a'.repeat(10)}.com`, `one@${'a'.repeat(10)}-.com`, `one@${'a'.repeat(100000)}.com`]) {
    assert.throws(() => validateFeedback({...input, email}, input.policyVersion), {status: 400})
  }
})

test('diagnostic field parsers reject ambiguous or oversized values', () => {
  const operation = '4a19e123-ae8c-417a-b49c-e91f550d6dc3'
  const base = {operation, area: 'playback', step: 'decode', outcome: 'failed'}
  const report = (build, fields, area = 'playback', step = 'decode') => ({schemaVersion: 1, operation, records: [{at: 1, build, event: {...base, area, step, ...fields}}]})
  const accepts = diagnostic => {
    try {
      validateFeedback({...input, diagnostic}, input.policyVersion)
      return true
    } catch {
      return false
    }
  }
  const exo = fields => accepts(report('0.5.4.1', {engine: 'android-exoplayer', ...fields}))
  assert.equal(exo({}), true)
  assert.equal(exo({code: 'android_exo:4005', initialCode: 'android_exo:2002'}), true)
  assert.equal(exo({engine: 'android-exoplayer-extra'}), false)
  for (const code of ['android_exo:0', 'android_exo:0123', 'android_exo:12345', 'android_exo:+123', 'android_exo:4005:extra', 'android_exo:4005\n']) {
    assert.equal(exo({code}), false, code)
    assert.equal(exo({initialCode: code}), false, code)
  }
  const codec = value => accepts(report('0.4.8.50', {codec: value}))
  const plugin = fields => accepts(report('0.4.8.50', fields, 'plugin', 'plugin-execute'))
  for (const value of ['mp4a', 'mp4a.40.2', 'fLaC', 'ac-3', 'av01.0.05M.08', 'vp09.']) assert.equal(codec(value), true, value)
  for (const value of ['MP4A', 'mp4a/40', `mp4a.${'a'.repeat(28)}`, 123, '']) assert.equal(codec(value), false, String(value))
  for (const value of ['a.b', 'outside.chapter-editor', `a.${'b'.repeat(48)}`]) assert.equal(plugin({pluginId: value, pluginVersion: '1.0.0'}), true, value)
  for (const value of ['outside/injected', '1a.b', 'a-.b', 'a.b.c', `a.${'b'.repeat(49)}`, `${'a'.repeat(100000)}.b`]) {
    assert.equal(plugin({pluginId: value, pluginVersion: '1.0.0'}), false, value)
  }
  for (const value of ['0.0.0', '2.0.1', '999999999.0.0']) assert.equal(plugin({pluginId: 'a.b', pluginVersion: value}), true, value)
  for (const value of ['02.1.0', '1.2.3.4.5', '1.2', '1000000000.0.0', `${'1'.repeat(100000)}.0.0`]) {
    assert.equal(plugin({pluginId: 'a.b', pluginVersion: value}), false, value)
  }
  for (const build of ['0.4.8.50', '1.2.3-abc.4', '1.2.3+foo.bar.4', '01.02.03-rc.04']) assert.equal(accepts(report(build, {})), true, build)
  for (const build of ['1.2.3', '1.2.3-abc', '1.2.3.4.5', '1.2.3-.4', `1.2.3-${'a'.repeat(100000)}.4`]) {
    assert.equal(accepts(report(build, {})), false, build)
  }
})

test('feedback diagnostic attachment accepts one trace and only shareable fields', () => {
  const operation = '4a19e123-ae8c-417a-b49c-e91f550d6dc3'
  const event = {operation, area: 'playback', step: 'decode', outcome: 'failed', source: 'cache', engine: 'android-media-player', code: 'android_media:100:1', bvid: 'BV1EAHyeKEkG', cid: 25704793303}
  const record = {at: 1795506514592, build: '0.4.3.1', event}
  const diagnostic = {schemaVersion: 1, operation, records: [record]}
  const result = validateFeedback({...input, anonymous: true, diagnostic}, input.policyVersion)
  assert.deepEqual(result.diagnostic, diagnostic)
  assert.equal(result.bilibiliUid, undefined)
  assert.equal(result.environment, undefined)

  for (const invalid of [
    null,
    {...diagnostic, schemaVersion: 2},
    {...diagnostic, records: []},
    {...diagnostic, records: Array(21).fill(record)},
    {...diagnostic, b站UID: '42'},
    {...diagnostic, records: [record, {...record, at: record.at + 1}]},
    ...[{operation: '2a05822d-c10d-4fa0-82d8-aee47ecb8429'}, {bvid: undefined}, {cid: Number.MAX_SAFE_INTEGER + 1}, {code: 'android_media:100:1\n'}, {code: 'http://cdn.example/video'}, {codec: '/example/audio'}, {cookie: 'private'}, {path: '/example/audio'}].map(fields => ({
      ...diagnostic,
      records: [{...record, event: {...event, ...fields}}]
    }))
  ]) {
    assert.throws(() => validateFeedback({...input, diagnostic: invalid}, input.policyVersion), {status: 400})
  }
})
