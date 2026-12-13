// Runs in a fresh process with only installed packages and the signed-candidate archive.
import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {readPluginArchive} from '@bilimusic/plugin-tools/core'
import {validateProtocolPayload} from '@bilimusic/plugin-sdk/contract'
import {createTestkit} from '@bilimusic/plugin-testkit'

const {manifest, files} = readPluginArchive(await readFile(process.argv[2]))
const kit = createTestkit({pluginId: manifest.id, permissions: manifest.permissions, contributes: manifest.contributes})
const view = manifest.contributes.views[0]
await writeFile('backend.mjs', files.get(manifest.entry))
await writeFile('ui.mjs', files.get(view.uiEntry))
const {activate} = await import('./backend.mjs')
const {default: factory} = await import('./ui.mjs')
await kit.activate(activate)
await kit.content.command('open')
const [[page, {value}]] = kit.content.pages
const send = await factory(page, value)
async function dispatch(input) {
  const {batch, result, last} = await send(input)
  if (!batch) {
    assert.equal(input.kind, 'event')
    return {result}
  }
  validateProtocolPayload('StandardBatch', batch)
  assert.equal(last, true)
  await send({kind: 'ack', sequence: batch.sequence, revision: batch.revision})
  return {batch, result}
}
const label = batch => batch.changes.find(change => change.value?.component === 'Button')?.value.props.label
const {batch} = await dispatch({kind: 'open'})
assert.equal(label(batch), 'Refresh')
const {action} = batch.changes.find(change => change.kind === 'listen' && change.event === 'press')
const {result} = await dispatch({kind: 'event', action, revision: batch.revision})
const updated = await kit.content.send(page, result)
const final = await dispatch({kind: 'state', value: updated})
assert.equal(label(final.batch), 'Refreshed')
await send({kind: 'close'})
await kit.sdk.views.close(page)
await kit.close()
assert.equal(kit.content.pages.size, 0)
await assert.rejects(kit.content.send(page, result), {code: 'stale_context'})
console.log(JSON.stringify({pluginId: manifest.id, version: manifest.version, clicked: true, disposed: true}))
