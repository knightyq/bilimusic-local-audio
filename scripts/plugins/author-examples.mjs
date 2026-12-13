import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFile, writeFile} from 'node:fs/promises'
import {validateProtocolPayload, validateManifest} from '@bilimusic/plugin-sdk/contract'
import {readPluginArchive, buildPluginArchive} from '@bilimusic/plugin-tools/core'

export async function verifyExamples(cli, manifestCases, resources) {
  const page = await readFile('plugins.html', 'utf8')
  const guide = await readFile('DEVELOPER.md', 'utf8')
  const commands = page.match(/<code>(npm install [^<]+)<\/code>/)[1]
  assert.ok(guide.includes(commands))
  const [install, ...lines] = commands.split('\n')
  assert.equal(install, 'npm install @bilimusic/plugin-sdk @bilimusic/plugin-tools')
  assert.deepEqual(
    lines.map(line => line.split(' ')[2]),
    ['init', 'validate', 'build']
  )
  for (const line of lines) {
    const [runner, tool, ...args] = line.split(' ')
    assert.deepEqual([runner, tool, args[1]], ['npx', 'bilimusic-plugin', 'my-plugin'])
    const result = execFileSync(process.execPath, [cli, ...args], {encoding: 'utf8'})
    if (args[0] === 'build') assert.equal(readPluginArchive(await readFile(JSON.parse(result).path)).manifest.id, 'author.my-plugin')
  }
  const snippets = new Map([...page.matchAll(/<code data-example="([a-z]+)">([^<]*)<\/code>/g)].map(([, name, body]) => [name, body.replaceAll('&gt;', '>').replaceAll('&amp;', '&')]))
  assert.deepEqual([...snippets.keys()], ['content', 'standard', 'custom', 'icons', 'play', 'fallback'])
  async function load(name) {
    await writeFile(name + '-example.mjs', snippets.get(name))
    return import('./' + name + '-example.mjs')
  }
  const example = name => structuredClone(manifestCases.find(item => item.id === name).manifest)
  const sample = example('standard')
  const view = JSON.parse(guide.split('标准页清单片段')[1].split('```json')[1].split('```')[0])
  sample.contributes = {views: [view]}
  validateManifest(sample)
  const send = await (await load('standard')).default('home', {title: '刷新'})
  const {batch} = await send({kind: 'open'})
  validateProtocolPayload('StandardBatch', batch)
  const {action} = batch.changes.find(change => change.kind === 'listen')
  await send({kind: 'ack', sequence: batch.sequence, revision: batch.revision})
  assert.equal((await send({kind: 'event', action, revision: batch.revision})).result, 'refresh')
  await send({kind: 'close'})
  globalThis.__bilimusicPluginView = {
    request: method => {
      assert.equal(method, 'context')
      return {initialState: {title: 'Hello'}}
    },
    subscribe() {}
  }
  const heading = {}
  await (await load('custom')).mount(heading)
  assert.equal(heading.textContent, 'Hello')
  delete globalThis.__bilimusicPluginView
  const {icon, icons} = await load('icons')
  const vector = guide.match(/\x60(\{"format":"vector-v1".*?\})\x60/)[1]
  for (const id of ['fixture.one', 'fixture.two']) {
    const manifest = example('command-icon')
    manifest.id = id
    manifest.contributes.icons = icons
    manifest.contributes.commands[0].icon = icon
    const files = Object.entries({...resources, 'icons/list.json': vector, 'manifest.json': JSON.stringify(manifest)}).map(([name, src]) => [name, Buffer.from(src)])
    assert.equal(readPluginArchive(buildPluginArchive(files)).manifest.id, id)
  }
  let browse
  const {activate} = await load('content')
  activate({
    extensions: {
      provide(descriptor, handle) {
        assert.equal(descriptor.contract, 'bilimusic.content.browse')
        browse = handle
      }
    }
  })
  const list = validateProtocolPayload('BrowseResult', await browse({method: 'browse', input: {directory: 'songs', limit: 20}}))
  const {play} = await load('play')
  const request = await play({player: {playList: value => validateProtocolPayload('PlayListRequest', value)}})
  assert.deepEqual(request, {snapshot: list.directory, sourceEntryId: list.items[0].sourceEntryId})
  const {canPlayList} = await load('fallback')
  for (const [version, available, granted, expected] of [
    [1, true, true, true],
    [1, true, false, false],
    [1, false, true, false],
    [0, true, true, false]
  ]) {
    const info = {protocols: {'player.queue-entries': version}, capabilities: {'player.control': {granted, available}}}
    assert.equal(await canPlayList({host: {getInfo: () => info}}), expected)
  }
  return [...snippets.keys()]
}
