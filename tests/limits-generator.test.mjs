import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {PACKAGE_LIMITS, RUNTIME_LIMITS} from '../packages/plugin-sdk/limits.mjs'
import {LIMITS} from '../packages/plugin-tools/dist/index.js'
import {MODULE_OUTPUT, RUST_OUTPUT, TYPES_OUTPUT, generate, loadSource, renderModule, renderRust, renderTypes, validateLimits} from '../scripts/plugins/generate-limits.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = path => readFileSync(join(root, path), 'utf8')
const source = await loadSource(root)

// The proposal froze these values; a change needs an update to #123 and the
// document, not only to limits.json.
const FROZEN = {
  package: {archiveBytes: 16777216, expandedBytes: 67108864, fileCount: 2048, manifestBytes: 65536},
  runtime: {entrySourceBytes: 4194304}
}

test('limits.json keeps the frozen values', () => {
  assert.deepEqual(source, FROZEN)
})

test('generated artifacts come from limits.json', () => {
  assert.equal(read(MODULE_OUTPUT), renderModule(source))
  assert.equal(read(TYPES_OUTPUT), renderTypes())
  assert.equal(read(RUST_OUTPUT), renderRust(source))
  assert.deepEqual({...PACKAGE_LIMITS}, FROZEN.package)
  assert.deepEqual({...RUNTIME_LIMITS}, FROZEN.runtime)
})

test('build tools and the Rust host read the same numbers', () => {
  assert.deepEqual(
    {...LIMITS},
    {
      archive: FROZEN.package.archiveBytes,
      expanded: FROZEN.package.expandedBytes,
      files: FROZEN.package.fileCount,
      manifest: FROZEN.package.manifestBytes,
      entrySource: FROZEN.runtime.entrySourceBytes
    }
  )
  const rust = Object.fromEntries([...read(RUST_OUTPUT).matchAll(/pub\(crate\) const ([A-Z_]+): usize = (\d+);/g)].map(match => [match[1], Number(match[2])]))
  assert.deepEqual(rust, {
    ARCHIVE_BYTES: FROZEN.package.archiveBytes,
    EXPANDED_BYTES: FROZEN.package.expandedBytes,
    FILE_COUNT: FROZEN.package.fileCount,
    MANIFEST_BYTES: FROZEN.package.manifestBytes,
    ENTRY_SOURCE_BYTES: FROZEN.runtime.entrySourceBytes
  })
})

test('consumers no longer carry hand-written copies', () => {
  const consumers = {
    'packages/plugin-tools/core/archive.ts': [/16 \* 1024 \* 1024/, /64 \* 1024 \* 1024/, /files: 2048/, /manifest: 64 \* 1024/],
    'src-tauri/src/infrastructure/plugins/executable_package.rs': [/const ARCHIVE_LIMIT/, /const CONTENT_LIMIT/, /const FILE_LIMIT/],
    'src-tauri/src/plugin_runtime/protocol.rs': [/4 \* 1024 \* 1024/]
  }
  for (const [path, literals] of Object.entries(consumers)) {
    const text = read(path)
    for (const literal of literals) assert.doesNotMatch(text, literal, `${path} still contains ${literal}`)
  }
})

test('an invalid source is rejected with a specific problem', () => {
  const invalid = (mutate, pattern) => {
    const fixture = structuredClone(FROZEN)
    mutate(fixture)
    assert.ok(
      validateLimits(fixture).some(problem => pattern.test(problem)),
      `expected ${pattern}`
    )
  }
  invalid(value => delete value.package.fileCount, /package\.fileCount/)
  invalid(value => {
    value.package.archiveBytes = 0
  }, /positive safe integer/)
  invalid(value => {
    value.package.manifestBytes = 1.5
  }, /positive safe integer/)
  invalid(value => {
    value.package.archiveBytes = value.package.expandedBytes
  }, /smaller than package\.expandedBytes/)
  invalid(value => {
    value.package.extra = 1
  }, /unknown fields in package/)
  invalid(value => {
    value.network = {}
  }, /unknown sections/)
})

test('--check reports a stale artifact and generate repairs it', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'bilimusic-limits-'))
  t.after(() => rmSync(workspace, {recursive: true, force: true}))
  for (const path of [MODULE_OUTPUT, TYPES_OUTPUT, RUST_OUTPUT]) {
    mkdirSync(dirname(join(workspace, path)), {recursive: true})
  }
  writeFileSync(join(workspace, 'packages/plugin-sdk/limits.json'), `${JSON.stringify(FROZEN, null, 2)}\n`)
  await generate({root: workspace})
  assert.deepEqual((await generate({check: true, root: workspace})).stale, [])

  writeFileSync(join(workspace, MODULE_OUTPUT), '// stale\n')
  assert.deepEqual((await generate({check: true, root: workspace})).stale, [MODULE_OUTPUT])
  await generate({root: workspace})
  assert.equal(readFileSync(join(workspace, MODULE_OUTPUT), 'utf8'), renderModule(FROZEN))
})
