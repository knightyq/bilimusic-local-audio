import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {loadComponent} from './helpers/component-bundle.mjs'
import {checkCoverage, exportedCommands, registeredCommands} from '../scripts/command-coverage.mjs'

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8')

test('command coverage keeps plugin namespaces separate from app commands', () => {
  const source = ['tauri::plugin::Builder::<_, ()>::new("music").invoke_handler(tauri::generate_handler![a::search])', 'app.invoke_handler(tauri::generate_handler![#[cfg(any(test, desktop))] b::search, c::play,])'].join('\n')
  const registered = registeredCommands(source)
  assert.deepEqual([...registered], ['plugin:music|search', 'search', 'play'])
  const exported = exportedCommands(['__TAURI_INVOKE<Array<Result>>("search");', '__TAURI_INVOKE("plugin:music|search");'])
  assert.throws(() => checkCoverage(registered, exported, [], 'update'), /Missing command bindings: play/)
  assert.deepEqual(checkCoverage(registered, exported, ['play'], 'check'), ['play'])
  exported.add('play')
  assert.throws(() => checkCoverage(registered, exported, ['play'], 'check'), /obsolete/)
  assert.deepEqual(checkCoverage(registered, exported, ['play'], 'update'), [])
  exported.add('plugin:other|play')
  assert.throws(() => checkCoverage(registered, exported, [], 'update'), /Unregistered/)
})

test('checked-in IPC exports cover host and recognition registrations', () => {
  const registered = registeredCommands(read('src-tauri/src/lib.rs'))
  const app = read('src/services/bindings.gen.ts')
  const recognition = read('src/services/recognition.gen.ts')
  const exported = exportedCommands([app, recognition])
  const exceptions = JSON.parse(read('scripts/command-bindings-baseline.json')).uncovered
  assert.deepEqual(checkCoverage(registered, exported, exceptions, 'check'), exceptions)
  assert.ok(exported.has('plugin:song-recognition|recognition_cache_get'))
  assert.ok(exported.has('playback_queue_commit'))
  assert.ok(exported.has('plugin_blob'))
  assert.match(app, /mobileExportDownload: .*downloadIds: string\[\], expectedAccountSession: string/)
  assert.match(app, /extensionArtwork: .*ArrayBuffer \| number\[\]/)
})

test('scoped commands reject stale sessions before dispatch and after success or failure', async () => {
  let epoch = 0
  const {scopedCommand} = await loadComponent('src/services/desktopCommands.ts', {
    './accountScope': {accountEpoch: () => epoch},
    '@tauri-apps/api/core': {
      invoke: async name => {
        assert.equal(name, 'account_session')
        return 'session'
      }
    }
  })
  assert.equal(await scopedCommand(async session => session), 'session')
  await assert.rejects(
    scopedCommand(async () => {
      throw new Error('write failed')
    }),
    /write failed/
  )
  let writes = 0
  const pending = scopedCommand(async () => ++writes)
  epoch++
  await assert.rejects(pending, /ACCOUNT_SESSION_EXPIRED/)
  assert.equal(writes, 0)
  for (const fails of [false, true]) {
    await assert.rejects(
      scopedCommand(async () => {
        epoch++
        if (fails) throw new Error('old account error')
        return 'old account value'
      }),
      /ACCOUNT_SESSION_EXPIRED/
    )
  }
})
