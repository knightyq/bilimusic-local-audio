import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {validateManifest} from '../../packages/plugin-sdk/contract.mjs'
import {buildProject} from '../../packages/plugin-tools/dist/project.mjs'
import {validatePluginEntry, verifyExecutableManifest} from '../plugins/catalog.mjs'

test('the official safe-area package matches the v4 catalog record and builds reproducibly', async () => {
  const id = 'bilimusic.safe-area'
  const project = fileURLToPath(new URL(`../../plugins/desktop/${id}/`, import.meta.url))
  const directory = new URL(`../../plugins/packages/${id}/`, import.meta.url)
  const metadata = JSON.parse(await readFile(new URL('plugin.json', directory), 'utf8'))
  const organizations = JSON.parse(await readFile(new URL('../../plugins/organizations.json', import.meta.url), 'utf8'))
  validatePluginEntry(metadata, false, 'source')
  assert.equal(metadata.id, id)
  assert.equal(metadata.name, '异形屏适配')
  assert.equal(metadata.author, 'bilimusic')
  assert.equal(metadata.category, 'tool')
  assert.ok(organizations.organizations.some(organization => organization.official && organization.authors.includes(metadata.author)))

  const [release] = metadata.releases
  const archived = await readFile(new URL(`${release.version}.bmplugin`, directory))
  const {manifest, bytes} = await buildProject(project, {write: false})
  assert.deepEqual(bytes, archived)
  await verifyExecutableManifest(archived, metadata, release)
  assert.equal(manifest.entry, null)
  assert.deepEqual(manifest.permissions, [])
  assert.deepEqual(manifest.platforms, ['android', 'harmony'])
  assert.equal(manifest.minAppVersion, '0.5.2')
  assert.throws(() => validateManifest({...manifest, minAppVersion: '0.5.1'}))
  assert.throws(() => validateManifest({...manifest, platforms: ['ios']}))
  assert.throws(() => validateManifest({...manifest, contributes: {deviceLayout: {safeArea: {title: '　'}}}}))
})
