// Executed from a clean directory containing only published package boundaries.
import {verifyExamples} from './author-examples.mjs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {PACKAGE_LIMITS} from '@bilimusic/plugin-sdk/limits'
import {STANDALONE_PERMISSIONS} from '@bilimusic/plugin-sdk/permissions'
import {validateManifest, PARAMETER_LEVEL_PERMISSIONS} from '@bilimusic/plugin-sdk/contract'
import {buildPluginArchive, readPluginArchive, validateManifestObject, STANDALONE_PERMISSIONS as embeddedStandalone, PARAMETER_LEVEL_PERMISSIONS as embeddedRules} from '@bilimusic/plugin-tools/core'
const {manifestCases, resources} = JSON.parse(await readFile('protocols.json', 'utf8'))
assert.ok(PACKAGE_LIMITS.archiveBytes > 0 && STANDALONE_PERMISSIONS && PARAMETER_LEVEL_PERMISSIONS)
assert.deepEqual(embeddedStandalone, STANDALONE_PERMISSIONS)
assert.deepEqual(embeddedRules, PARAMETER_LEVEL_PERMISSIONS)
const ui = await readFile('node_modules/@bilimusic/plugin-ui/README.md', 'utf8')
const examples = Object.fromEntries([...ui.matchAll(/```(tsx|js)\n([\s\S]*?)```/g)].map(match => [match[1], match[2]]))
const cli = join(process.cwd(), 'node_modules/@bilimusic/plugin-tools/dist/cli.mjs')
const website = await verifyExamples(cli, manifestCases, resources)
const tested = []
for (const {id, manifest, error} of manifestCases) {
  for (const check of [validateManifest, validateManifestObject]) {
    if (error === 'invalid_argument') assert.throws(() => check(manifest), {code: 'invalid_argument'}, id)
    else check(manifest)
  }
  const input = Object.entries({'manifest.json': JSON.stringify(manifest), ...resources}).map(([name, code]) => [name, Buffer.from(code)])
  if (error) {
    assert.throws(() => buildPluginArchive(input), error === 'invalid_argument' ? {code: 'invalid_argument'} : /Missing plugin package resource|Unknown vector icon/)
    continue
  }
  assert.deepEqual(readPluginArchive(buildPluginArchive(input)).manifest, manifest)
  const cwd = join(process.cwd(), id)
  const save = async (name, data) => {
    const path = join(cwd, name)
    await mkdir(join(path, '..'), {recursive: true})
    await writeFile(path, data)
  }
  await save('manifest.json', JSON.stringify(manifest))
  if (manifest.entry) await save(manifest.entry, resources[manifest.entry])
  for (const item of manifest.contributes?.icons ?? []) await save(item.entry, resources[item.entry])
  for (const view of manifest.contributes?.views ?? []) {
    if (view.renderer === 'standard') {
      const ext = id === 'standard' ? 'tsx' : 'js'
      await save(view.uiEntry.replace(/\.js$/, '.' + ext), examples[ext])
    } else await save(view.entry, resources[view.entry])
  }
  const command = name => execFileSync(process.execPath, [cli, name], {cwd, encoding: 'utf8'})
  command('validate')
  const build = JSON.parse(command('build'))
  const {files} = readPluginArchive(await readFile(build.path))
  if (id === 'standard' || id === 'mixed') {
    const path = join(cwd, 'ui.mjs')
    await writeFile(path, files.get('code/ui.js'))
    const {default: factory} = await import(pathToFileURL(path).href)
    const send = await factory('home', {title: 'Play'})
    const {batch} = await send({kind: 'open'})
    const {action} = batch.changes.find(change => change.kind === 'listen')
    await send({kind: 'ack', sequence: batch.sequence, revision: batch.revision})
    const result = await send({kind: 'event', action, revision: batch.revision})
    assert.equal(result.result, 'refresh')
    assert.equal(await send({kind: 'close'}), null)
  }
  tested.push(id)
}
console.log(JSON.stringify({manifestCases: manifestCases.length, tested, website}))
