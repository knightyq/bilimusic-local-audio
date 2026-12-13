import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const names = ['standard-preact', 'standard-js', 'standard-svelte', 'standard-vue']
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const run = (cwd, ...args) => execFileSync(process.execPath, args, {cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: {...process.env, NODE_PATH: ''}})
const cli = (root, relative) => join(root, 'node_modules', relative)
const install = (dir, offline) => run(dir, process.env.npm_execpath, 'install', '--ignore-scripts', '--no-fund', '--no-audit', offline ? '--offline' : '--prefer-offline')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function dependencies(work, toolchain, packs) {
  const deps = {}
  const records = []
  const available = await readdir(toolchain)
  for (const name of ['create-bmplugin', '@bilimusic/vite-bmplugin', '@bilimusic/plugin-testkit']) {
    const prefix = name.replace('@', '').replace('/', '-') + '-'
    const files = available.filter(file => file.startsWith(prefix) && file.endsWith('.tgz'))
    assert.equal(files.length, 1, 'Expected one ' + name + ' tarball')
    const path = join(toolchain, files[0])
    records.push({name, path, sha256: sha(await readFile(path))})
  }
  for (const {name, path} of [...records, ...packs]) {
    const local = join(work, basename(path))
    await copyFile(path, local)
    deps[name] = 'file:' + local
  }
  return {deps, records}
}

async function scaffold({work, deps, offline}, name) {
  const id = 'fixture.' + name.replaceAll('-', '')
  run(work, cli(work, 'create-bmplugin/dist/cli.js'), name, '--template', name, '--yes', '--no-install', '--no-git', '--id', id, '--package-manager', 'npm')
  const root = join(work, name)
  const file = join(root, 'package.json')
  const pkg = await json(file)
  for (const group of [pkg.dependencies, pkg.devDependencies]) {
    for (const key of Object.keys(group))
      if (deps[key]) {
        assert.equal(group[key], (await json(cli(work, key + '/package.json'))).version)
        group[key] = deps[key]
      }
  }
  pkg.repository = 'https://github.com/fixture/templates'
  pkg.bugs = {url: pkg.repository + '/issues'}
  await writeFile(file, JSON.stringify(pkg))
  install(root, offline)
  for (const script of ['typecheck', 'build']) run(root, process.env.npm_execpath, 'run', script)
  const dir = join(root, 'dist/plugin/production')
  const archives = (await readdir(dir)).filter(file => file.endsWith('.bmplugin'))
  assert.equal(archives.length, 1)
  const path = join(dir, archives[0])
  const production = await readFile(path)
  for (const absolute of [root, root.replaceAll('\\', '/')]) assert.ok(!production.includes(absolute), name + ' bundled a local source path')
  run(root, process.env.npm_execpath, 'run', 'test')
  assert.equal(sha(await readFile(path)), sha(production), name + ' tests replaced the production archive')
  return {root, id, path}
}

async function checkOne(options, name) {
  const {root, id, path} = await scaffold(options, name)
  const {market, out, work} = options
  const bytes = await readFile(path)
  const publisher = cli(root, '@bilimusic/vite-bmplugin/dist/cli.js')
  const submission = JSON.parse(run(root, publisher, 'publish', '--dry-run', '--registry-dir', market, '--release-repo', 'fixture/templates'))
  const plugin = submission.files['plugins/packages/' + id + '/plugin.json']
  const [release] = plugin.releases
  const {validatePluginEntry, verifyExecutableManifest} = await import(pathToFileURL(join(market, 'scripts/plugins/catalog.mjs')).href)
  validatePluginEntry(plugin, false, 'source')
  const archive = await verifyExecutableManifest(bytes, plugin, release)
  const {scanArchive} = await import(pathToFileURL(join(market, 'scripts/plugins/scan-submission.mjs')).href)
  assert.deepEqual(scanArchive(archive, {publicSource: true}).failures, [])
  assert.equal(release.sha256, sha(bytes))
  const result = JSON.parse(run(work, 'author-testkit.mjs', path))
  assert.equal(result.pluginId, id)
  await copyFile(path, join(out, basename(path)))
  await writeFile(join(out, id + '.json'), JSON.stringify(submission, null, 2) + '\n')
  return {result, sha256: release.sha256}
}

async function nativeReport(work, items, out) {
  const output = run(process.cwd(), 'scripts/plugins/native-acceptance/runner.mjs', '--templates', work)
  const dir = output.match(/Native acceptance evidence: (.+)/)?.[1]
  assert.ok(dir, 'Missing native report')
  const report = await json(join(dir, 'native-report.json'))
  assert.deepEqual(
    report.templates,
    items.map(item => item.result)
  )
  for (const item of items) assert.equal(report.packageSha256[item.result.pluginId], item.sha256)
  await copyFile(join(dir, 'native-report.json'), join(out, 'native-report.json'))
  return report.binarySha256
}

export async function verifyTemplates(values, packs, output) {
  if (!values.market || !values.toolchain) throw Error('Provide --market <registry checkout> and --toolchain <directory of packed author tools>')
  const out = join(output, 'templates')
  await mkdir(out, {recursive: true})
  const work = await mkdtemp(join(tmpdir(), 'bm-templates-'))
  try {
    const {deps, records} = await dependencies(work, resolve(values.toolchain), packs)
    await writeFile(join(work, 'package.json'), JSON.stringify({private: true, type: 'module', dependencies: {...deps, preact: (await json('packages/plugin-ui/package.json')).devDependencies.preact}}))
    install(work, values.offline)
    await copyFile(new URL('./author-testkit.mjs', import.meta.url), join(work, 'author-testkit.mjs'))
    const items = []
    for (const name of names) items.push(await checkOne({work, out, deps, offline: values.offline, market: resolve(values.market)}, name))
    const binarySha256 = values.native ? await nativeReport(work, items, out) : undefined
    return {records, items, binarySha256}
  } finally {
    await rm(work, {recursive: true, force: true})
  }
}
