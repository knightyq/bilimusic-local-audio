import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {rustTestArgs, rustTestEnv} from './rust-test.mjs'
import {checkCoverage, exportedCommands, registeredCommands} from './command-coverage.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const files = ['bindings.gen.ts', 'recognition.gen.ts']
const baseline = join(root, 'scripts/command-bindings-baseline.json')
const mode = process.argv[2] ?? 'check'
if (!['update', 'check'].includes(mode)) throw new Error('Expected update or check')

function generate(directory) {
  const result = spawnSync('cargo', rustTestArgs(['bindings::tests::export_bindings', '--', '--ignored', '--exact']), {
    cwd: root,
    stdio: 'inherit',
    env: {...rustTestEnv(), BM_BINDINGS_DIR: directory}
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Rust command export failed')
  return files.map(name => readFileSync(join(directory, name)))
}

// Both modes validate the actual generated calls. Checking never overwrites
// local edits, and update waits for both exporters and the coverage check.
const dir = mkdtempSync(join(tmpdir(), 'bilimusic-bindings-'))
try {
  const output = generate(dir)
  const registered = registeredCommands(readFileSync(join(root, 'src-tauri/src/lib.rs'), 'utf8'))
  const exported = exportedCommands(output.map(bytes => bytes.toString('utf8')))
  const exceptions = JSON.parse(readFileSync(baseline, 'utf8')).uncovered
  const uncovered = checkCoverage(registered, exported, exceptions, mode)
  for (const [index, name] of files.entries()) {
    const path = join(root, 'src/services', name)
    if (mode === 'update') writeFileSync(path, output[index])
    else if (!readFileSync(path).equals(output[index])) throw new Error(name + ' is stale. Run npm run bindings:update.')
  }
  if (mode === 'update') writeFileSync(baseline, JSON.stringify({uncovered}, null, 2) + '\n')
  console.log('Command bindings: ' + exported.size + ' exported, ' + uncovered.length + ' legacy exceptions.')
} finally {
  rmSync(dir, {recursive: true, force: true})
}
