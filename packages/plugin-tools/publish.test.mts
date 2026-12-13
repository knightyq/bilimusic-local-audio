import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {buildProject} from './dist/project.mjs'
import {mergeRelease, publishArtifact, publishProject} from './dist/publish.mjs'
import {downloadReleaseAsset} from './dist/release-asset.js'

const id = 'community.release-test'
const version = '1.1.0'
const url = 'https://github.com/example/source/releases/download/v1.1.0/test.bmplugin'
const pluginPath = `plugins/packages/${id}/plugin.json`
const authorPath = 'plugins/authors/community.json'
const stringify = value => JSON.stringify(value, null, 2)
const missing = () => Object.assign(new Error('mock HTTP 404'), {missing: true})

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-publish-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const manifest: PluginManifest = {id, version, format: 'bmplugin/1', hostApiVersion: 2, minAppVersion: '0.5.0', platforms: ['macos'], entry: 'code/main.js', permissions: []}
  await mkdir(join(directory, 'code'))
  await writeFile(join(directory, 'code/main.js'), 'export function activate() {}\n')
  await writeFile(join(directory, 'self.test.mjs'), "import {test} from 'node:test'; test('author check', () => {})\n")
  await writeFile(join(directory, 'manifest.json'), stringify(manifest))
  await writeFile(join(directory, 'plugin.json'), stringify({name: 'Release test', description: 'Release assets from GitHub', category: 'tool', releases: [{version, changelog: ['Change note']}]}))
  const built = await buildProject(directory, {write: false})
  const fields = Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'id' && key !== 'entry'))
  const oldRelease = {...fields, version: '1.0.0', changelog: ['Initial'], releaseUrl: url.replaceAll('1.1.0', '1.0.0'), sha256: 'f'.repeat(64), size: 42}
  const older = {id, name: 'Old name', description: 'Prior metadata', author: 'community', category: 'tool', keywords: [], releases: [oldRelease]}
  const author = {id: 'community', name: 'Existing maintainer', description: 'Owns this namespace', maintainers: [{name: 'Maintainer', github: 'maintainer'}]}
  return {directory, older, author, built, oldRelease}
}

test('validates the local archive before any GitHub lookup, dry run or not', async t => {
  const {directory} = await fixture(t)
  const manifest: PluginManifest = {id, version, format: 'bmplugin/1', hostApiVersion: 2, minAppVersion: '0.5.0', platforms: ['macos'], entry: 'code/main.js', permissions: []}
  const never = () => assert.fail('an invalid archive reached the GitHub CLI')
  for (const dryRun of [true, false]) {
    await assert.rejects(publishArtifact({directory, manifest, bytes: Buffer.alloc(64), sha256: '0'.repeat(64), options: {dryRun, releaseUrl: url, repository: 'https://github.com/example/source'}, dependencies: {cli: never, fetchAsset: never, log: () => {}}}), /Unsupported ZIP end metadata/)
  }
})

test('offline dry run merges local baseline and prints proposed files without GitHub or downloads', async t => {
  const {directory, older, author, built, oldRelease} = await fixture(t)
  const registryDir = join(directory, 'registry')
  await mkdir(join(registryDir, 'plugins', 'packages', id), {recursive: true})
  await mkdir(join(registryDir, 'plugins', 'authors'), {recursive: true})
  await writeFile(join(registryDir, pluginPath), stringify(older))
  await writeFile(join(registryDir, authorPath), stringify(author))
  const never = () => assert.fail('dry-run made a network call') as never
  const messages: string[] = []
  const result = await publishProject(directory, {dryRun: true, registryDir, releaseUrl: url, repository: 'https://github.com/example/source'}, {cli: never, fetchAsset: never, log: message => messages.push(message)})
  assert.deepEqual(Object.keys(result.files), [pluginPath])
  assert.deepEqual((result.files[pluginPath] as {releases: unknown[]}).releases[1], oldRelease)
  assert.equal((result.files[pluginPath] as {releases: {sha256: string}[]}).releases[0].sha256, built.sha256)
  assert.match(result.body, /\[ \] Release bytes/)
  assert.deepEqual(JSON.parse(messages[0]).files, result.files)
})

test('malformed draft repository metadata is rejected instead of being dropped', async t => {
  const {directory} = await fixture(t)
  const draft = JSON.parse(await readFile(join(directory, 'plugin.json'), 'utf8'))
  await writeFile(join(directory, 'plugin.json'), stringify({...draft, repository: 42}))
  const never = () => assert.fail('invalid draft reached GitHub') as never
  await assert.rejects(publishProject(directory, {dryRun: true, repository: 'https://github.com/example/source'}, {cli: never, fetchAsset: never}), /Invalid source repository/)
})

test('release download follows an allowlisted redirect, then the CLI branches, commits only JSON, and files a PR against the baseline', async t => {
  const {directory, older, author, built} = await fixture(t)
  const output: {args: string[]; input: {stdin?: string}}[] = []
  const sha = 'b'.repeat(40)
  const contents = value => JSON.stringify({encoding: 'base64', type: 'file', size: 128, content: Buffer.from(stringify(value)).toString('base64')})
  const cli = async (args, input = {}) => {
    output.push({args, input})
    if (args[0] === 'pr') return 'https://github.com/host/registry/pull/12'
    if (args[1] === 'repos/host/registry') return JSON.stringify({id: 1, full_name: 'host/registry', name: 'registry', owner: {login: 'host'}, default_branch: 'main'})
    if (args[1].endsWith('/git/ref/heads/main')) return JSON.stringify({object: {sha}})
    if (args[1].endsWith(`${pluginPath}?ref=${sha}`)) return contents(older)
    if (args[1].endsWith(`${authorPath}?ref=${sha}`)) return contents(author)
    if (args[1] === 'user') return JSON.stringify({login: 'submitter'})
    if (args[1] === 'repos/submitter/registry') throw missing()
    if (args[1] === 'repos/host/registry/forks') return JSON.stringify({full_name: 'submitter/registry'})
    if (args[1] === 'repos/submitter/registry/git/refs' || args[1] === 'graphql') return '{}'
    throw new Error(`Unexpected mock command ${args.join(' ')}`)
  }
  const fetchAsset = async (asset, options) => {
    assert.equal(options.redirect, 'manual')
    if (asset.hostname === 'github.com') return new Response(null, {status: 302, headers: {location: 'https://release-assets.githubusercontent.com/example/blob?signature=short'}})
    assert.equal(asset.hostname, 'release-assets.githubusercontent.com')
    return new Response(built.bytes as unknown as BodyInit)
  }
  const result = await publishProject(directory, {repo: 'host/registry', releaseUrl: url, authorName: 'Updated author', supportUrl: 'https://github.com/example/source/issues'}, {cli, fetchAsset, log() {}})
  assert.equal(result.url, 'https://github.com/host/registry/pull/12')
  const commit = JSON.parse(output.find(command => command.args[1] === 'graphql')!.input.stdin!).variables.input as {expectedHeadOid: string; branch: {repositoryNameWithOwner: string}; fileChanges: {additions: {path: string; contents: string}[]}}
  assert.equal(commit.expectedHeadOid, sha)
  assert.equal(commit.branch.repositoryNameWithOwner, 'submitter/registry')
  assert.equal(commit.fileChanges.additions.length, 2)
  assert.deepEqual(Object.fromEntries(commit.fileChanges.additions.map(({path, contents}) => [path, JSON.parse(Buffer.from(contents, 'base64').toString())])), result.files)
  assert.ok(output.at(-1)!.args.some(arg => arg.startsWith('submitter:plugins/')))
  assert.match(output.at(-1)!.input.stdin!, /\[x\] Release bytes and manifest/)
})

test('history is append-only and malformed remote packages fail before any GitHub mutations', async t => {
  const {directory, older, oldRelease, built} = await fixture(t)
  const next = {...oldRelease, version}
  assert.throws(() => mergeRelease(older, {}, oldRelease), /already exists/)
  assert.throws(() => mergeRelease(older, {releases: [{...oldRelease, size: 41}]}, next), /Historical release metadata/)
  assert.throws(() => mergeRelease(older, {releases: [{...oldRelease, version: '0.9.0'}]}, next), /Historical release metadata/)
  assert.deepEqual(mergeRelease(older, {releases: [oldRelease]}, next).releases, [next, oldRelease])
  const never = () => assert.fail('unverified asset triggered GitHub') as never
  const bad = Buffer.from(built.bytes).fill(1, 0, 1)
  await assert.rejects(publishProject(directory, {releaseUrl: url}, {cli: never, fetchAsset: async () => new Response(bad as unknown as BodyInit)}), /SHA-256 mismatch/)
  await assert.rejects(
    downloadReleaseAsset({releaseUrl: url, sha256: built.sha256, size: built.bytes.length}, async () => new Response(null, {status: 302, headers: {location: 'https://github.com.example.invalid/fake.bmplugin'}})),
    /Invalid Release asset URL/
  )
})

test('GitHub Release discovery chooses the versioned asset and checks bytes before reading submission metadata', async t => {
  const {directory, built} = await fixture(t)
  const {execFileSync} = await import('node:child_process')
  const git = (...args) => execFileSync('git', args, {cwd: directory})
  git('init', '--quiet')
  git('remote', 'add', 'origin', 'git@github.com:example/source.git')
  const cli = async args => {
    if (args[0] === 'release') {
      assert.deepEqual(args, ['release', 'view', 'v1.1.0', '--repo', 'example/source', '--json', 'assets'])
      return JSON.stringify({
        assets: [
          {name: `${id}-${version}.bmplugin`, url},
          {name: 'example.bmplugin', url: 'unused'}
        ]
      })
    }
    throw new Error('baseline reached')
  }
  await assert.rejects(
    publishProject(
      directory,
      {},
      {
        cli,
        fetchAsset: async asset => {
          assert.equal(asset.href, url)
          return new Response(built.bytes as unknown as BodyInit)
        }
      }
    ),
    /baseline reached/
  )
})
