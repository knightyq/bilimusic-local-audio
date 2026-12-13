import {readdir, readFile, mkdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readPluginArchive} from '@bilimusic/plugin-tools/core'

export async function templateRegistry(run, root) {
  const registry = join(run, 'registry-source')
  const packageSha256 = {}
  const json = (file, value) => writeFile(file, JSON.stringify(value))
  await mkdir(join(registry, 'authors'), {recursive: true})
  await json(join(registry, 'registry.json'), {schemaVersion: 1, revoked: []})
  await json(join(registry, 'authors/fixture.json'), {id: 'fixture', name: '测试作者', description: '本地模板验证'})
  for (const framework of ['preact', 'js', 'svelte', 'vue']) {
    const dir = join(root, 'standard-' + framework, 'dist/plugin/production')
    const archives = (await readdir(dir)).filter(file => file.endsWith('.bmplugin'))
    assert.equal(archives.length, 1)
    const bytes = await readFile(join(dir, archives[0]))
    const {manifest} = readPluginArchive(bytes)
    const {id, format, version, hostApiVersion, platforms, minAppVersion, permissions} = manifest
    assert.equal(id, 'fixture.standard' + framework)
    const dest = join(registry, 'packages', id)
    await mkdir(dest, {recursive: true})
    await json(join(dest, 'plugin.json'), {id, author: 'fixture', name: framework, description: '标准页模板测试', category: 'tool', keywords: [], releases: [{format, version, hostApiVersion, platforms, minAppVersion, permissions, changelog: ['本地验收。']}]})
    await writeFile(join(dest, version + '.bmplugin'), bytes)
    packageSha256[id] = createHash('sha256').update(bytes).digest('hex')
  }
  return {registry, packageSha256}
}

import {buildProject} from '../../../packages/plugin-tools/dist/project.mjs'

export async function sampleRegistry(run, root) {
  const registry = join(run, 'registry-source')
  const json = (name, value) => writeFile(join(registry, name), JSON.stringify(value))
  const packageSha256 = {}
  await mkdir(join(registry, 'authors'), {recursive: true})
  await json('registry.json', {schemaVersion: 1, revoked: []})
  const daily = await buildProject('plugins/desktop/bilimusic.daily', {write: false})
  const releases = new Map()
  for (const bytes of [daily.bytes, ...(await Promise.all((await readdir(root)).filter(name => name.endsWith('.bmplugin')).map(name => readFile(join(root, name)))))]) {
    const {manifest} = readPluginArchive(bytes)
    const {id, format, version, hostApiVersion, platforms, minAppVersion, permissions, minWebView} = manifest
    assert.ok(['bilimusic.daily', 'licpp.music-charts'].includes(id))
    const author = id.split('.')[0]
    await json('authors/' + author + '.json', {id: author, name: author, description: '本地签名验证'})
    const dest = join(registry, 'packages', id)
    await mkdir(dest, {recursive: true})
    const versions = releases.get(id) ?? []
    versions.push({format, version, hostApiVersion, platforms, minAppVersion, permissions, ...(minWebView && {minWebView}), changelog: ['本地验收。']})
    releases.set(id, versions)
    versions.sort((a, b) => b.version.localeCompare(a.version, 'en', {numeric: true}))
    await json('packages/' + id + '/plugin.json', {id, author, name: id, description: '独立的内容提供者', category: 'tool', keywords: [], releases: versions})
    await writeFile(join(dest, version + '.bmplugin'), bytes, {flag: 'wx'})
    packageSha256[id + '@' + version] = createHash('sha256').update(bytes).digest('hex')
  }
  assert.equal(releases.size, 2)
  return {registry, packageSha256}
}
