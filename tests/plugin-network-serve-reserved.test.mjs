import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

const source = path => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const packageFile = path => readFileSync(new URL(`../packages/plugin-sdk/${path}`, import.meta.url), 'utf8')

const {
  outputFiles: [bundle]
} = await build({
  entryPoints: ['src/services/hostCapabilities.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external'
})
const module = {exports: {}}
new Function('module', 'require', bundle.text)(module, createRequire(import.meta.url))
const {networkServeCapability} = module.exports

test('network.serve reports a reserved loopback-only capability', () => {
  assert.deepEqual(networkServeCapability, {loopback: true, lan: false, public: false, reserved: ['lan']})
})

test('host.getInfo exposes the reserved marker and types it separately', () => {
  assert.match(source('features/plugins/host.ts'), /capabilities: \{\.\.\.Object\.fromEntries\(capabilities\), 'network\.serve': networkServeCapability\}/)
  const types = readFileSync(new URL('../packages/plugin-sdk/src/sdk.mts', import.meta.url), 'utf8')
  assert.match(types, /export type NetworkServeCapability = \{loopback: boolean; lan: boolean; public: boolean; reserved: readonly string\[\]\}/)
  assert.match(types, /export type HostCapabilities = Partial<Record<PermissionName, \{granted: boolean; available: boolean; reason\?: CapabilityReason\}>> & \{'network\.serve'\?: NetworkServeCapability\}/)
})

test('network.serve never enters the permission source or the method table', async () => {
  const permissions = JSON.parse(packageFile('permissions.json'))
  assert.equal(
    permissions.some(entry => entry.name === 'network.serve'),
    false
  )
  const {METHODS, PERMISSIONS} = await import('../packages/plugin-sdk/contract.mjs')
  assert.equal(PERMISSIONS.includes('network.serve'), false)
  assert.equal(
    Object.values(METHODS).some(method => method.permission === 'network.serve'),
    false
  )
})
