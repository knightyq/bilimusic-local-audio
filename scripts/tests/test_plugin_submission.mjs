import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {cp, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {buildPluginArchive} from '../../packages/plugin-tools/dist/archive.js'
import {permissionDiff, scanArchive, scanSubmission, submissionReport} from '../plugins/scan-submission.mjs'

const json = value => JSON.stringify(value, null, 2)
const organization = {schemaVersion: 1, organizations: [{id: 'bilimusic', name: 'BiliMusic', official: true, authors: ['bilimusic']}]}
const author = {id: 'community', name: 'Community maintainer', description: 'Community plugins'}
const entry = {id: 'community.demo', name: 'Demo', description: 'Community demo', author: author.id, category: 'tool', keywords: [], repository: 'https://github.com/example/demo'}
const version = '1.0.0'
const url = version => `https://github.com/example/demo/releases/download/v${version}/demo.bmplugin`
const request = (pathPrefix = '/v1', methods = ['GET'], origin = 'https://example.com') => ({name: 'http.request', scope: {allow: [{origin, pathPrefix, methods}]}})
const fileWrite = (...types) => ({name: 'files.write', scope: {types}})
const fileName = join('packages', entry.id, 'plugin.json')

function release(version, permissions = [], options = {}) {
  const manifest = {id: entry.id, version, hostApiVersion: 2, format: 'bmplugin/1', minAppVersion: '0.5.0', platforms: ['macos'], entry: 'code/main.js', permissions, ...options.manifest}
  const built = buildPluginArchive(
    new Map([
      ['manifest.json', Buffer.from(json(manifest))],
      ['code/main.js', Buffer.from(options.code ?? 'export function activate(sdk) {}')]
    ])
  )
  const fields = Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'id' && key !== 'entry'))
  const bytes = options.invalid ? Buffer.from('not a zip') : built
  return {bytes, metadata: {...fields, releaseUrl: url(version), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, changelog: ['Updates'], ...options.metadata}}
}

async function fixture(t, starting) {
  const root = await mkdtemp(join(tmpdir(), 'plugin-scan-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const baseline = join(root, 'base')
  const source = join(root, 'head')
  await mkdir(join(baseline, 'authors'), {recursive: true})
  await mkdir(join(baseline, 'packages', entry.id), {recursive: true})
  await writeFile(join(baseline, 'organizations.json'), json(organization))
  await writeFile(join(baseline, 'authors', 'community.json'), json(author))
  if (starting) await writeFile(join(baseline, fileName), json({...entry, releases: [starting.metadata]}))
  await cp(baseline, source, {recursive: true})
  if (!starting) await rm(join(baseline, 'packages', entry.id), {recursive: true})
  return {
    baseline,
    source,
    setPlugin: (releases, extra = {}) => writeFile(join(source, fileName), json({...entry, ...extra, releases})),
    scan: (next, options = {}) =>
      scanSubmission({
        baseline,
        source,
        fetchAsset: async asset => (asset.href === next?.metadata.releaseUrl ? new Response(next.bytes) : new Response(null, {status: 404})),
        ...options
      })
  }
}

test('new, routine and elevated submissions report scope and ownership', async t => {
  const first = release(version, [request()])
  const newPlugin = await fixture(t)
  await newPlugin.setPlugin([first.metadata])
  assert.equal((await newPlugin.scan(first)).classification, 'new-plugin')
  const existing = await fixture(t, first)
  const narrowed = release('1.1.0', [request('/v1/music')])
  await existing.setPlugin([narrowed.metadata, first.metadata])
  const routine = await existing.scan(narrowed)
  assert.deepEqual(routine.failures, [])
  assert.equal(routine.classification, 'routine-update')
  const expanded = release('1.2.0', [request('/v1', ['GET', 'POST'])])
  await existing.setPlugin([expanded.metadata, first.metadata], {maintainers: [{name: 'Maintainer', github: 'contributor'}]})
  const escalated = await existing.scan(expanded)
  assert.deepEqual(escalated.failures, [])
  assert.equal(escalated.classification, 'permission-escalation')
  const report = submissionReport(escalated)
  for (const expected of ['POST', '权限或范围', 'contributor', 'repository']) assert.ok(report.includes(expected))
  await existing.setPlugin([first.metadata], {maintainers: [{name: 'Maintainer'}]})
  assert.equal((await existing.scan()).classification, 'permission-escalation')
})

test('zero-permission icon packs receive L0 automatic technical review', async t => {
  const candidate = await fixture(t)
  const manifest = {
    id: entry.id,
    format: 'bmplugin/1',
    hostApiVersion: 1,
    version,
    minAppVersion: '0.5.1',
    platforms: ['macos'],
    permissions: [],
    entry: null,
    contributes: {iconThemes: [{id: 'rounded', title: 'Rounded', entry: 'icons/rounded.json'}]}
  }
  const fields = {format: manifest.format, hostApiVersion: manifest.hostApiVersion, version, minAppVersion: manifest.minAppVersion, platforms: manifest.platforms, permissions: []}
  const files = [
    ['manifest.json', Buffer.from(json(manifest))],
    ['icons/rounded.json', Buffer.from(json({format: 'vector-v1', icons: {play: ['M0 0L10 5L0 10Z']}}))]
  ]
  async function inspect(bytes) {
    const metadata = {...fields, releaseUrl: url(version), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, changelog: ['Icons']}
    await candidate.setPlugin([metadata], {category: 'theme'})
    return candidate.scan({metadata, bytes})
  }
  const approved = await inspect(buildPluginArchive(files))
  assert.deepEqual(approved.failures, [])
  assert.equal(approved.classification, 'L0')
  assert.match(submissionReport(approved), /通过自动技术审查/)
  const extra = await inspect(buildPluginArchive([...files, ['views/index.html', Buffer.from('<p>Extra view</p>')]]))
  assert.equal(extra.classification, 'new-plugin')
})

test('expansion includes separate domain, path, method, account, file, platform and dependency scopes', () => {
  const baseline = release(version, [request(), {name: 'accounts.request', scope: {routes: ['music.list']}}, fileWrite('text/plain')]).metadata
  const variants = [request('/v1', ['GET'], 'https://elsewhere.example'), request('/'), request('/v11'), request('/v1', ['GET', 'POST']), {name: 'accounts.request', scope: {routes: ['music.list', 'music.write']}}, fileWrite('text/plain', 'text/csv'), {name: 'clipboard.write'}]
  for (const permission of variants) {
    const permissions = [...baseline.permissions.filter(item => item.name !== permission.name), permission]
    assert.ok(
      permissionDiff(baseline, {...baseline, permissions}).some(row => row.change === 'expanded'),
      JSON.stringify(permission)
    )
  }
  assert.ok(permissionDiff(baseline, {...baseline, platforms: ['macos', 'windows']}).some(row => row.change === 'expanded'))
  assert.ok(permissionDiff(baseline, {...baseline, dependencies: [{id: 'example.library', range: '^1.0.0'}]}).some(row => row.change === 'expanded'))
  assert.ok(permissionDiff(baseline, {...baseline, dependencies: [{id: 'example.library', range: '^1.0.0', optional: true}]}).every(row => row.change !== 'expanded'))
  assert.ok(permissionDiff({...baseline, permissions: [{...fileWrite('text/plain'), required: false}]}, {...baseline, permissions: [fileWrite('text/plain')]}).some(row => row.change === 'expanded'))
})

test('ordinary submissions cannot edit whitelist, join it, or create a plugin under an existing official namespace', async t => {
  const first = release(version)
  const fixtures = await fixture(t, first)
  const source = fixtures.source
  await writeFile(join(source, 'organizations.json'), json({...organization, organizations: []}))
  assert.match((await fixtures.scan()).failures.join(), /Protected file changed: organizations/)
  await writeFile(join(source, 'organizations.json'), json(organization))
  await writeFile(join(source, 'authors', 'community.json'), json({...author, organization: 'bilimusic'}))
  assert.match((await fixtures.scan()).failures.join(), /organization author authorization/)
  await writeFile(join(source, 'authors', 'community.json'), json(author))
  await writeFile(join(fixtures.baseline, 'authors', 'bilimusic.json'), json({...author, id: 'bilimusic', organization: 'bilimusic'}))
  await cp(join(fixtures.baseline, 'authors', 'bilimusic.json'), join(source, 'authors', 'bilimusic.json'))
  await mkdir(join(source, 'packages', 'bilimusic.spoof'))
  await writeFile(join(source, 'packages', 'bilimusic.spoof', 'plugin.json'), json({...entry, id: 'bilimusic.spoof', author: 'bilimusic', releases: [first.metadata]}))
  assert.match((await fixtures.scan(first)).failures.join(), /reserved organization namespace/)
})

test('registry rejects changed history, mismatched bytes, malformed archives, and differing manifests', async t => {
  const first = release(version)
  const fixtures = await fixture(t, first)
  const changed = {...first.metadata, changelog: ['Overwritten history']}
  await fixtures.setPlugin([changed])
  assert.match((await fixtures.scan()).failures.join(), /historical release metadata changed/)
  const candidate = release('1.1.0')
  await fixtures.setPlugin([{...candidate.metadata, sha256: 'a'.repeat(64)}, first.metadata])
  assert.match((await fixtures.scan(candidate)).failures.join(), /SHA-256 mismatch/)
  await fixtures.setPlugin([candidate.metadata, first.metadata])
  assert.match((await fixtures.scan()).failures.join(), /HTTP 404/)
  const bad = release('1.1.0', [], {invalid: true})
  await fixtures.setPlugin([bad.metadata, first.metadata])
  assert.match((await fixtures.scan(bad)).failures.join(), /Invalid Release archive/)
  const wrong = release('1.1.0', [], {metadata: {minAppVersion: '0.5.1'}})
  await fixtures.setPlugin([wrong.metadata, first.metadata])
  assert.match((await fixtures.scan(wrong)).failures.join(), /manifest differs/)
  const {releaseUrl, sha256, size, ...local} = candidate.metadata
  await fixtures.setPlugin([local, first.metadata])
  assert.match((await fixtures.scan()).failures.join(), /require a hosted/)
  await fixtures.setPlugin([{...candidate.metadata, releaseUrl: 'https://example.invalid/file.bmplugin'}, first.metadata])
  assert.ok((await fixtures.scan()).failures.length)
})

test('archive checks block direct host access, dynamic code, CSP bypass, credentials, and missing SDK permissions', () => {
  const inspect = (path, text, permissions = []) => scanArchive({manifest: {permissions}, files: new Map([[path, Buffer.from(text)]])})
  for (const [path, code, expected] of [
    ['code/main.js', 'window.__TAURI__', /Direct Tauri/],
    ['assets/helper.js', 'globalThis["__TAURI_INTERNALS__"]', /Direct Tauri/],
    ['code/main.js', '(0, eval)("1")', /Dynamic/],
    ['code/main.js', 'new Function("return 1")', /Dynamic/],
    ['views/x.html', '<script>window.x=1</script>', /Inline script/],
    ['views/x.html', '<button ONCLICK = "run()">', /Inline event/],
    ['views/x.html', '<script src="view.js">run()</script>', /Inline script/],
    ['views/x.html', '<iframe srcdoc="text">', /Inline executable/],
    ['views/x.css', 'a{background:url(javascript:run())}', /Inline executable/],
    ['views/x.css', `/* ${['ghp', 'a'.repeat(30)].join('_')} */`, /credential/],
    ['views/x.html', `<!-- ${['npm', 'b'.repeat(30)].join('_')} -->`, /credential/],
    ['code/main.js', `const s = "${['BEGIN', 'PRIVATE', 'KEY'].join(' ')}";`, /credential/],
    ['code/main.js', 'export function activate(context) { context.player.getState() }', /player.read/],
    ['code/main.js', 'export function activate(sdk) { const {accounts: a} = sdk; a.request({}) }', /accounts.request/]
  ])
    assert.match(inspect(path, code).failures.join(), expected)
  assert.deepEqual(inspect('code/main.js', 'sdk.player.getState()', [{name: 'player.read'}]).failures, [])
  assert.deepEqual(inspect('views/x.html', '<script type="module" src="view.js"></script>').failures, [])
  const obscured = inspect('views/view.js', `const text = "${'\\x61'.repeat(26)}"`)
  assert.deepEqual(obscured.failures, [])
  assert.match(obscured.warnings.join(), /obfuscation/)
  assert.match(inspect('views/view.js', '/*' + 'a'.repeat(30000) + '*/').warnings.join(), /long bundled lines/)
})
