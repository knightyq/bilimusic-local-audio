import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {runInNewContext} from 'node:vm'
import test from 'node:test'
import {transform} from 'esbuild'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {FILE_CHUNK_BYTES} from '../packages/plugin-sdk/contract.mjs'

async function load(name, loader = 'ts') {
  const source = await readFile(new URL(`../src/features/plugins/${name}.${loader}`, import.meta.url), 'utf8')
  const {code} = await transform(source, {loader, format: 'cjs', jsx: 'automatic'})
  return new Function('module', 'require', 'fetch', 'AudioContext', 'navigator', 'FileReader', 'AudioWorkletNode', code)
}

const [loadContext, loadIo, loadFileTypes] = await Promise.all([load('context'), load('io'), load('fileTypes')])
const fileTypes = {exports: {}}
loadFileTypes(fileTypes)

test('the audio worklet transfers a copy of the captured channel without routing input to the speakers', async () => {
  const program = await readFile(new URL('../public/worklets/plugin-audio-capture.js', import.meta.url), 'utf8')
  let Capture
  const messages = []
  class Processor {
    port = {postMessage: (samples, transfer) => messages.push({samples, transfer})}
  }
  runInNewContext(program, {
    AudioWorkletProcessor: Processor,
    Float32Array,
    registerProcessor(name, implementation) {
      assert.equal(name, 'bilimusic-plugin-audio-capture')
      Capture = implementation
    }
  })
  const input = new Float32Array([0.5, -0.25])
  const output = new Float32Array(input.length)
  const capture = new Capture()
  capture.process([])
  capture.process([[input]], [[output]])
  input.fill(0)
  assert.equal(messages.length, 1)
  assert.deepEqual(Array.from(messages[0].samples), [0.5, -0.25])
  assert.strictEqual(messages[0].transfer[0], messages[0].samples.buffer)
  assert.deepEqual(Array.from(output), [0, 0])
})

function fixture({mobile = false, files = [], readTypes, audioTypes = ['flac']} = {}) {
  const invocations = []
  const sample = {duration: 0.1, numberOfChannels: 1, sampleRate: 16000, getChannelData: () => new Float32Array(1600)}
  const state = {identity: 'session-a', decode: async () => sample, current: {id: 'a'}}
  const grants = []
  const handles = new Map()
  const native = {
    invoke: async (command, args) => {
      invocations.push({command, args})
      if (command === 'extension_read_file') return {$bytes: 'QQ=='}
    }
  }
  const mocks = {
    '@tauri-apps/api/core': native,
    '@tauri-apps/plugin-dialog': {
      ask: async message => {
        state.prompt = message
        return true
      }
    },
    '../../../packages/plugin-sdk/contract.mjs': {FILE_CHUNK_BYTES},
    '../../services/accountScope': {accountEpoch: () => 1},
    '../../services/desktopApi': {getTrackPlaybackPlan: async () => ({url: 'https://local-fixture.invalid/audio'})},
    '../../services/platform': {isMobile: mobile},
    '../player/playerStore': {logicalPlaybackIdentity: () => state.identity, usePlayerStore: {getState: () => state}},
    './fileTypes': fileTypes.exports,
    './workspace': {
      requestPluginFiles: async () => files,
      showAudioSampling: (plugin, detail, stop) => {
        assert.equal(state.sampling, undefined)
        state.sampling = {plugin, detail, stop}
        return () => {
          state.sampling = undefined
        }
      }
    }
  }
  const context = {exports: {}}
  loadContext(context, name => mocks[name] ?? {})
  const io = {exports: {}}
  loadIo(
    io,
    name => (name === './context' ? context.exports : (mocks[name] ?? {})),
    async () => new Response(new Uint8Array([65])),
    class {
      get audioWorklet() {
        return undefined
      }
      decodeAudioData() {
        return state.decode()
      }
      async close() {}
    },
    {mediaDevices: {getUserMedia: () => state.microphone()}},
    class {
      async readAsArrayBuffer(blob) {
        this.result = await blob.arrayBuffer()
        this.onloadend()
      }
      abort() {
        this.onloadend()
      }
    },
    class {}
  )
  const session = {
    check() {},
    onStop: () => () => {},
    grants,
    manifest: {id: 'test-author.audio'},
    read: (_kind, file) => handles.get(file) ?? {name: file, mode: 'read', read: (offset, length) => native.invoke('extension_read_file', {path: `/fixture/${file}`, offset, length})},
    viewHandle(_call, _kind, file) {
      const handle = 'input-' + handles.size
      handles.set(handle, file)
      return handle
    },
    grant: name => (name === 'audio.decode' ? {scope: {types: audioTypes}} : name === 'files.read' && readTypes ? {scope: {types: readTypes}} : {})
  }
  const audio = (method, input, signal = new AbortController().signal, options) =>
    io.exports.ioHandlers[method](session, {
      args: [input, options],
      request: 'test-request',
      context: {userInitiated: true},
      signal
    })
  return {audio, state, sample, invocations, grants}
}

test('audio probe and sampling enforce the decode scope before touching file bytes', async () => {
  const {audio, invocations} = fixture()
  await assert.rejects(audio('audio.probe', {file: 'foreign.m4a'}), {code: 'permission_denied'})
  await assert.rejects(audio('audio.sample', {source: 'file', file: 'foreign.m4a', durationMs: 80}), {code: 'permission_denied'})
  assert.deepEqual(invocations, [])
  const probe = await audio('audio.probe', {file: 'allowed.FLAC'})
  assert.deepEqual(probe, {durationMs: 100, channels: 1, sampleRate: 16000})
})

test('mobile file selection keeps a scoped handle and reads bounded bytes without a native path', async () => {
  const {audio, invocations} = fixture({mobile: true, files: [new File(['ABCDEF'], 'test.flac', {type: 'audio/flac'})]})
  await assert.rejects(audio('files.pick', {mode: 'open', types: ['wav']}), {code: 'permission_denied'})
  const [selection] = await audio('files.pick', {mode: 'open', types: ['flac']})
  assert.deepEqual(selection, {file: 'input-0', name: 'test.flac', size: 6, mime: 'audio/flac'})
  assert.deepEqual(await audio('files.read', selection.file, undefined, {offset: 2, length: 3}), {$bytes: 'Q0RF'})
  const abort = new AbortController()
  const pending = audio('files.read', selection.file, abort.signal)
  abort.abort()
  await assert.rejects(pending, {code: 'cancelled'})
  assert.deepEqual(invocations, [])
})

test('supported MIME declarations work without broadening file and audio grants', async () => {
  const {audio} = fixture({mobile: true, files: [new File(['ABCDEF'], 'test.FLAC')], readTypes: ['audio/flac'], audioTypes: ['audio/*']})
  await assert.rejects(audio('files.pick', {mode: 'open', types: ['audio/*']}), {code: 'permission_denied'})
  await assert.rejects(audio('files.pick', {mode: 'open', types: ['application/unknown']}), {code: 'invalid_argument'})
  const [file] = await audio('files.pick', {mode: 'open', types: ['.flac']})
  assert.equal((await audio('audio.probe', {file: file.file})).durationMs, 100)
})

test('sampling loses authority if playback changes or the request cancels during decoding', async () => {
  for (const cancellation of [false, true]) {
    const {audio, state, sample} = fixture()
    const controller = new AbortController()
    let beganDecode
    let finishDecode
    const started = new Promise(resolve => {
      beganDecode = resolve
    })
    state.decode = () =>
      new Promise(resolve => {
        finishDecode = resolve
        beganDecode()
      })
    const sampling = audio('audio.sample', {source: 'current', durationMs: 80}, controller.signal)
    await started
    if (cancellation) controller.abort()
    else state.identity = 'session-a-restarted'
    finishDecode(sample)
    await assert.rejects(sampling, {code: cancellation ? 'cancelled' : 'stale_context'})
  }
})

test('stopping during the system microphone prompt clears sampling and stops a later-granted stream', async () => {
  const {audio, state, grants} = fixture()
  grants.push({name: 'http.request', scope: {allow: [{origin: 'https://audio.example'}]}})
  let begin
  let grantMedia
  let stopped = 0
  const started = new Promise(resolve => {
    begin = resolve
  })
  state.microphone = () =>
    new Promise(resolve => {
      grantMedia = resolve
      begin()
    })
  const request = audio('audio.sample', {source: 'microphone', durationMs: 5000})
  await started
  assert.match(state.prompt, /test-author\.audio.*麦克风.*5 秒.*https:\/\/audio\.example/)
  assert.equal(state.sampling.detail, '麦克风 · 5 秒')
  state.sampling.stop()
  await assert.rejects(request, {code: 'cancelled'})
  assert.equal(state.sampling, undefined)
  grantMedia({
    getTracks: () => [
      {
        stop: () => {
          stopped += 1
        }
      }
    ]
  })
  await new Promise(setImmediate)
  assert.equal(stopped, 1)
})

test('the desktop host renders a labelled sampling status and Stop action', async () => {
  const loadContributions = await load('Contributions', 'tsx')
  const module = {exports: {}}
  const require = createRequire(import.meta.url)
  loadContributions(module, name => {
    if (name === './workspace')
      return {
        useExtensionTools: () => ({
          notices: [],
          progress: [],
          sampling: {plugin: 'test-author.audio', detail: '麦克风 · 5 秒', stop() {}}
        })
      }
    if (name === '../../shared/useModalFocus') return {useModalFocus() {}}
    if (name === '../../shared/useOverlayDismiss') return {useOverlayDismiss() {}}
    if (name.startsWith('.')) return {}
    return require(name)
  })
  const rendered = renderToStaticMarkup(createElement(module.exports.ExtensionTools))
  assert.match(rendered, /role="status"/)
  assert.match(rendered, /插件正在采样/)
  assert.match(rendered, /<button[^>]*title="Esc"[^>]*>停止<\/button>/)
  assert.match(rendered, /test-author\.audio · 麦克风 · 5 秒/)
})
