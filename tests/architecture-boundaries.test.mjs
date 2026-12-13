import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readdir, readFile} from 'node:fs/promises'
import {dirname, join, relative, resolve} from 'node:path'
import ts from 'typescript'

async function filesUnder(directory, extension) {
  const entries = await readdir(directory, {withFileTypes: true})
  const files = await Promise.all(
    entries.map(entry => {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'target', 'dist', 'build', 'tests'].includes(entry.name)) {
        return filesUnder(path, extension)
      }
      return entry.isFile() && entry.name !== 'tests.rs' && extension.test(entry.name) ? [path] : []
    })
  )
  return files.flat()
}

const runtimeGraph = build({
  entryPoints: ['src/main.tsx', 'src/large-screen/main.tsx'],
  outdir: 'artifacts/architecture-checks',
  bundle: true,
  write: false,
  metafile: true,
  loader: {'.css': 'empty', '.png': 'dataurl'},
  logLevel: 'silent'
})

test('services never depend on features or app code at runtime', async () => {
  const {metafile} = await runtimeGraph
  for (const [file, input] of Object.entries(metafile.inputs)) {
    if (!file.startsWith('src/services/')) continue
    for (const dependency of input.imports) {
      if (dependency.external) continue
      assert.doesNotMatch(dependency.path, /^src\/(features|app)\//, `Move application logic out of services: ${file} -> ${dependency.path}`)
    }
  }
})

test('Rust repositories do not depend on the IPC interface', async () => {
  async function checkDirectory(directory) {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const file = join(directory, entry.name)
      if (entry.isDirectory()) {
        await checkDirectory(file)
      } else if (file.endsWith('.rs')) {
        const source = await readFile(file, 'utf8')
        assert.doesNotMatch(source, /\binterface\s*::/, `Map repository errors at the IPC boundary: ${file}`)
      }
    }
  }
  await checkDirectory('src-tauri/src/infrastructure/repositories')
})

test('application runtime imports contain no cycles between feature modules', async () => {
  const {metafile} = await runtimeGraph
  const graph = new Map(
    Object.entries(metafile.inputs)
      .filter(([k]) => k.startsWith('src/'))
      .map(([k, v]) => [k, v.imports.filter(i => !i.external && i.path.startsWith('src/')).map(i => i.path)])
  )
  const visiting = new Set(),
    done = new Set()
  function visit(v, path = []) {
    assert.ok(!visiting.has(v), `Runtime import cycle: ${[...path, v].join(' -> ')}`)
    if (done.has(v)) return
    visiting.add(v)
    for (const w of graph.get(v) || []) visit(w, [...path, v])
    visiting.delete(v)
    done.add(v)
  }
  for (const v of graph.keys()) visit(v)
})

test('executable plugins use the public SDK without importing application modules', async () => {
  const roots = ['plugins', 'packages/plugin-sdk', 'packages/plugin-tools']
  const sources = (await Promise.all(roots.map(root => filesUnder(root, /\.(?:[cm]?js|[cm]?ts|tsx)$/)))).flat()
  const hostPrivate = /^(?:src|src-tauri|native|platforms)\//
  for (const file of sources) {
    if (/\.test\.[a-z]+$/.test(file)) continue
    const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
    function check(specifier) {
      if (!specifier || !ts.isStringLiteralLike(specifier)) return
      const name = specifier.text.replaceAll('\\', '/')
      const target = name.startsWith('.') || name.startsWith('/') ? relative(process.cwd(), resolve(dirname(file), name)) : name
      assert.doesNotMatch(target.replaceAll('\\', '/').replace(/^@\//, 'src/'), hostPrivate, `Private host module: ${file} -> ${name}`)
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier)
      if (ts.isExternalModuleReference(node)) check(node.expression)
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal)
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) {
        check(node.arguments[0])
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  const entryPoints = sources.filter(file => file.startsWith('plugins/') || file.startsWith('packages/plugin-tools/examples/')).filter(file => /\.(?:[cm]?js|tsx?)$/.test(file) && !file.endsWith('.d.ts'))
  const {metafile} = await build({
    entryPoints,
    outdir: 'artifacts/architecture-checks/plugin-sources',
    bundle: true,
    write: false,
    metafile: true,
    platform: 'neutral',
    logLevel: 'silent',
    external: ['@bilimusic/plugin-sdk', '@bilimusic/plugin-sdk/view']
  })
  for (const file of Object.keys(metafile.inputs)) {
    assert.doesNotMatch(file.replaceAll('\\', '/'), hostPrivate, `Private host module: ${file}`)
  }
})

test('application hosts never special-case a published or example plugin ID', async () => {
  const manifests = (await Promise.all(['plugins', 'packages/plugin-tools/examples'].map(root => filesUnder(root, /^manifest\.json$/)))).flat()
  const ids = await Promise.all(manifests.map(async file => JSON.parse(await readFile(file, 'utf8')).id))
  const files = (await Promise.all(['src', 'src-tauri/src', 'native', 'platforms'].map(root => filesUnder(root, /\.(?:tsx?|[cm]?js|rs|swift|kt|ets)$/)))).flat()
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const id of ids) {
      assert.ok(!source.includes(id), `Plug-in ID hard-coded in ${file}: ${id}`)
    }
  }
})

test('private cache reads cannot introduce unscoped literal query keys', async () => {
  const {default: ts} = await import('typescript'),
    {readdir, readFile} = await import('node:fs/promises')
  // Recommendations, anonymous hot-search charts and device-scoped playback and
  // plugin storage are independent of the active Bilibili profile.
  const publicKeys = new Set(['video-detail', 'video-danmaku', 'creator-profile', 'creator-search', 'collection-parts', 'search-suggestions', 'playback-cache', 'plugin-blob-overview', 'plugin-blob-location', 'recommendations', 'music-hot-search'])
  async function walk(dir) {
    for (const e of await readdir(dir, {withFileTypes: true})) {
      const file = `${dir}/${e.name}`
      if (e.isDirectory()) {
        await walk(file)
        continue
      }
      if (!/\.tsx?$/.test(file)) {
        continue
      }
      const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
      function visit(n) {
        if (ts.isPropertyAssignment(n) && n.name.getText(source) === 'queryKey' && ts.isArrayLiteralExpression(n.initializer)) {
          const first = n.initializer.elements[0]
          if (first && ts.isStringLiteral(first)) assert.ok(publicKeys.has(first.text), `${file}: private key ${first.text} must use accountQueryKey`)
        }
        ts.forEachChild(n, visit)
      }
      visit(source)
    }
  }
  await walk('src')
})
