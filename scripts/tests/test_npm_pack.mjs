import assert from 'node:assert/strict'
import {test} from 'node:test'
import {packIssues, parsePackOutput} from '../plugins/check-npm-pack.mjs'

const sdkPaths = [
  'LICENSE',
  'README.md',
  'contract.d.mts',
  'contract.mjs',
  'dist/contract.d.mts',
  'dist/contract.d.mts.map',
  'dist/sdk.d.mts',
  'dist/sdk.d.mts.map',
  'dist/theme.d.mts',
  'dist/theme.d.mts.map',
  'dist/view.d.mts',
  'dist/view.d.mts.map',
  'dist/webview.d.mts',
  'dist/webview.d.mts.map',
  'limits.d.mts',
  'limits.mjs',
  'package.json',
  'permissions.d.mts',
  'permissions.mjs',
  'sdk.d.mts',
  'sdk.mjs',
  'theme.d.mts',
  'theme.mjs',
  'view.d.mts',
  'view.mjs',
  'webview.d.mts',
  'webview.mjs'
]

const toolsPaths = [
  '.packed/catalog.mjs',
  '.packed/plugin-sdk/contract.d.mts',
  '.packed/plugin-sdk/contract.mjs',
  '.packed/plugin-sdk/dist/contract.d.mts',
  '.packed/plugin-sdk/dist/contract.d.mts.map',
  '.packed/plugin-sdk/LICENSE',
  '.packed/plugin-sdk/limits.d.mts',
  '.packed/plugin-sdk/limits.mjs',
  '.packed/plugin-sdk/package.json',
  '.packed/plugin-sdk/permissions.d.mts',
  '.packed/plugin-sdk/permissions.mjs',
  'LICENSE',
  'README.md',
  'dist/archive.d.ts',
  'dist/archive.d.ts.map',
  'dist/archive.js',
  'dist/archive.js.map',
  'dist/cli.d.mts',
  'dist/cli.d.mts.map',
  'dist/cli.mjs',
  'dist/cli.mjs.map',
  'dist/index.d.ts',
  'dist/index.d.ts.map',
  'dist/index.js',
  'dist/index.js.map',
  'dist/sdk-source.d.ts',
  'dist/sdk-source.js',
  'package.json',
  'templates/code/main.js',
  'templates/tests/timeline.test.mjs'
]

test('the SDK tarball matches the release whitelist', () => {
  assert.deepEqual(packIssues('plugin-sdk', sdkPaths), [])
})

test('the tools tarball matches the release whitelist', () => {
  assert.deepEqual(packIssues('plugin-tools', toolsPaths), [])
})

test('missing required files are reported', () => {
  const issues = packIssues(
    'plugin-sdk',
    sdkPaths.filter(path => path !== 'permissions.mjs')
  )
  assert.match(issues.join('\n'), /missing permissions\.mjs/)
})

test('tests and build sources are rejected while maps are allowed', () => {
  const issues = packIssues('plugin-sdk', [...sdkPaths, 'sdk.test.mjs', 'src/sdk.mts'])
  assert.match(issues.join('\n'), /unexpected sdk\.test\.mjs/)
  assert.match(issues.join('\n'), /unexpected src\/sdk\.mts/)
  assert.ok(!issues.some(issue => issue.includes('.map')), 'declaration maps must be allowed')
})

test('the pack parser reads the npm JSON file array', () => {
  const paths = parsePackOutput(JSON.stringify([{files: [{path: 'package.json'}, {path: 'dist/index.js.map'}]}]))
  assert.deepEqual(paths, ['package.json', 'dist/index.js.map'])
})
