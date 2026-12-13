import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import * as core from './dist/index.js'
import {permissions} from './dist/sdk-source.js'

test('core forwards the generated SDK permission contract by reference', () => {
  assert.equal(core.PERMISSIONS, permissions.PERMISSIONS)
  assert.equal(core.INTRODUCED_IN, permissions.INTRODUCED_IN)
  assert.equal(core.platformRules, permissions.platformRules)
  assert.equal(core.NAME_MAX_BYTES, permissions.NAME_MAX_BYTES)
  assert.equal(core.SCOPE_MAX_BYTES, permissions.SCOPE_MAX_BYTES)
})

test('the permission types are part of the built declarations', async () => {
  const declaration = await readFile(new URL('./dist/permissions.d.ts', import.meta.url), 'utf8')
  assert.match(declaration, /PermissionName/)
  const index = await readFile(new URL('./dist/index.d.ts', import.meta.url), 'utf8')
  assert.match(index, /PERMISSIONS/)
})
