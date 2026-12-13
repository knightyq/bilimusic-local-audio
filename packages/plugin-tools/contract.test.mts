import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import * as core from './dist/index.js'
import {contract} from './dist/sdk-source.js'

test('core forwards the SDK contract surface by reference', () => {
  assert.equal(core.HOST_CONTRACTS, contract.HOST_CONTRACTS)
  assert.equal(core.METHODS, contract.METHODS)
  assert.equal(core.PACKAGE_FORMAT, contract.PACKAGE_FORMAT)
  assert.equal(core.PLUGIN_PLATFORMS, contract.PLUGIN_PLATFORMS)
  assert.equal(core.PLUGIN_VIEW_TARGETS, contract.PLUGIN_VIEW_TARGETS)
})

test('HOST_CONTRACTS pins the standard provider contracts at version 1', () => {
  assert.deepEqual(
    {...core.HOST_CONTRACTS},
    {
      'catalog.video-search': 1,
      'catalog.recording-search': 1,
      'catalog.lyrics-search': 1,
      'bilimusic.content.browse': 1,
      'bilimusic.content.resolve': 1
    }
  )
  assert.ok(Object.isFrozen(core.HOST_CONTRACTS))
})

test('the contract types are part of the built declarations', async () => {
  const declaration = await readFile(new URL('./dist/contract.d.ts', import.meta.url), 'utf8')
  assert.match(declaration, /HOST_CONTRACTS/)
  const index = await readFile(new URL('./dist/index.d.ts', import.meta.url), 'utf8')
  assert.match(index, /ContractName/)
})
