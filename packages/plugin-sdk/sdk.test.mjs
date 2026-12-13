import {deepStrictEqual, doesNotThrow, equal, rejects, throws} from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {FILE_CHUNK_BYTES, METHODS, PERMISSIONS, validateArgs, validateManifest} from './contract.mjs'
import {createSdk, decodeSdkValue, encodeSdkValue, PluginError} from './sdk.mjs'
import {createArtworkObserver, createViewClient} from './view.mjs'

const source = {provider: 'bilibili', videoId: 'BV1'}
const song = {title: 'Title', artists: ['Artist']}
const binary = Uint8Array.of(1, 17, 255, 64)
const requests = {
  'host.getInfo': [],
  'host.requestPermission': ['chapters.read'],
  'commands.bind': ['edit', () => null],
  'commands.execute': ['edit'],
  'views.open': ['editor'],
  'views.close': ['page'],
  'views.handle': ['editor', {load: () => null}],
  'views.post': ['page', 'changed', null],
  'views.createArtwork': [{bytes: binary, mime: 'image/png'}],
  'views.referenceArtwork': [{url: 'https://example.org/cover.jpg'}],
  'views.publishSlot': ['ranking', {status: 'ready', rows: [{id: 'song', title: 'Title'}], layout: {span: 'full', maxColumns: 1}}],
  'workspace.open': [{kind: 'video', source}],
  'workspace.showActions': [{target: {kind: 'video', source}, actions: ['download']}],
  'workspace.notify': [{severity: 'success', message: 'Saved'}],
  'notifications.send': [{title: 'BiliMusic', body: 'Saved'}],
  'workspace.prompt': [{kind: 'progress', title: 'Request', detail: ''}],
  'workspace.updateProgress': ['task', {completed: 1}],
  'workspace.getAppearance': [],
  'settings.get': [],
  'settings.read': [],
  'settings.update': [{enabled: true}],
  'diagnostics.log': ['info', 'ready', {count: 1}],
  'diagnostics.readOwn': [],
  'player.playList': [{snapshot: 'list', sourceEntryId: 'entry'}],
  'player.getQueueEntries': [],
  'player.getState': [],
  'player.getQueue': [],
  'player.run': [{kind: 'seek', positionMs: 400}],
  'player.editQueue': [{revision: 'rev', edit: {kind: 'add', tracks: ['track'], where: 'last', enrich: [{track: 'track', revision: 'r', evidence: 'e', fields: ['lyrics']}]}}],
  'catalog.search': [{kind: 'lyrics', query: song}],
  'catalog.resolve': [{source}],
  'catalog.readCollection': ['collection'],
  'catalog.matchExternal': [song, {candidate: 'track'}],
  'library.listPlaylists': [],
  'library.listTracks': [{kind: 'recent'}],
  'library.resolveSelection': ['selected'],
  'library.choosePlaylist': [],
  'library.commit': [{operationId: 'save', actions: [{kind: 'playlist.add', playlist: 'list', revision: 'r', tracks: ['track']}]}],
  'metadata.read': ['track'],
  'lyrics.read': ['track'],
  'chapters.readCurrent': [],
  'chapters.commit': [{editToken: 'edit-token', entries: [{startMs: 0, title: 'Title'}]}],
  'statistics.query': [{startMs: 0, endMs: 1000, dimension: 'artist'}],
  'downloads.list': [],
  'downloads.request': [{target: {video: source}}],
  'downloads.manage': [{action: 'remove', items: ['download']}],
  'files.pick': [{mode: 'save'}],
  'files.read': ['file', {length: 4}],
  'files.write': ['file', binary, {commit: true}],
  'files.release': ['file'],
  'clipboard.read': [{type: 'text'}],
  'clipboard.write': [{type: 'image', value: binary}],
  'audio.probe': [{file: 'file'}],
  'audio.sample': [{source: 'file', file: 'file', durationMs: 1000}],
  'http.request': [{url: 'https://example.org/', method: 'POST', responseType: 'json', body: {test: true}}],
  'accounts.list': ['netease'],
  'accounts.connect': ['netease'],
  'accounts.disconnect': ['account'],
  'accounts.request': [{route: 'netease.daily-songs', connection: 'account'}],
  'storage.get': [['name']],
  'storage.scan': [{prefix: 'group'}],
  'storage.commit': [{set: {name: 'value'}, expected: {name: null}}],
  'blob.put': [{key: 'body', bytes: new Uint8Array([1, 2, 3])}],
  'blob.get': [{key: 'body'}],
  'blob.openRead': [{key: 'body'}],
  'blob.read': [{readId: 'lease', offset: 0, length: 64}],
  'blob.closeRead': [{readId: 'lease'}],
  'blob.stat': [{key: 'body'}],
  'blob.list': [{}],
  'blob.delete': [{key: 'body'}],
  'blob.usage': [],
  'blob.createUpload': [{key: 'body'}],
  'blob.write': [{uploadId: 'upload', offset: 0, bytes: new Uint8Array([1])}],
  'blob.finish': [{uploadId: 'upload'}],
  'tasks.schedule': [{id: 'scheduled', command: 'edit', atMs: 1000}],
  'tasks.list': [],
  'tasks.cancel': ['task'],
  'extensions.provide': [{contract: 'catalog.lyrics-search', version: 1}, () => ({items: []})],
  'extensions.list': ['catalog.lyrics-search'],
  'extensions.call': [{provider: 'author.lyrics', contract: 'catalog.lyrics-search', version: 1, method: 'search', input: null}]
}

test('documents and exposes every public method exactly once', async () => {
  const md = await readFile(new URL('../../docs/plugin-platform/SDK.md', import.meta.url), 'utf8')
  const expected = new Set()
  for (const row of md.split('\n').filter(line => line.startsWith('| `'))) {
    const [signatures] = row.slice(2).split(' | ')
    for (const match of signatures.matchAll(/`([a-z]+\.[A-Za-z]+)\(/g)) expected.add(match[1])
  }
  deepStrictEqual(new Set(Object.keys(METHODS)), expected)
  deepStrictEqual(new Set(Object.keys(requests)), expected)
  const calls = []
  const {sdk, dispose} = createSdk({
    request: (method, args) => {
      calls.push({method, args})
      return true
    }
  })
  for (const [method, args] of Object.entries(requests)) {
    validateArgs(method, args)
    const [namespace, action] = method.split('.')
    if (method === 'commands.execute') {
      equal(await sdk[namespace][action](...args), null)
    } else if (METHODS[method].local) {
      equal(typeof sdk[namespace][action](...args), 'function')
    } else {
      equal(await sdk[namespace][action](...args), true)
      deepStrictEqual(calls.at(-1), {method, args: encodeSdkValue(args)})
    }
  }
  dispose()
  equal(calls.length, expected.size - 4)
  equal(new Set(PERMISSIONS).size, PERMISSIONS.length)
})

test('rejects structurally invalid calls and transports cancellation and safe errors', async () => {
  throws(() => validateArgs('player.run', [{kind: 'seek', positionMs: -5}]), {code: 'invalid_argument', field: '0'})
  throws(() => validateArgs('library.commit', [{operationId: 'id', actions: [{kind: 'playlist.delete', playlist: 'id'}]}]), {code: 'invalid_argument'})
  throws(() => validateArgs('files.write', ['file', {$bytes: 'not-base64'}]), {code: 'invalid_argument'})
  validateArgs('files.read', ['file', {length: FILE_CHUNK_BYTES}])
  throws(() => validateArgs('files.read', ['file', {length: FILE_CHUNK_BYTES + 1}]), {code: 'invalid_argument'})
  throws(() => validateArgs('workspace.open', [{kind: 'search', query: 'music', token: 'extra'}]), {code: 'invalid_argument'})
  throws(() => validateArgs('tauri.invoke', []), {code: 'unsupported'})
  let count = 0
  const controller = new AbortController()
  const {sdk} = createSdk({
    request: (method, args, options) => {
      count++
      equal(method, 'player.getState')
      deepStrictEqual(args, [])
      equal(options.signal, controller.signal)
      throw {code: 'rate_limited', retryAtMs: 50, message: 'Try later', internalSecret: 'hidden'}
    }
  })
  await rejects(sdk.player.getState({signal: controller.signal}), error => {
    equal(error instanceof PluginError, true)
    deepStrictEqual(error.toJSON(), {code: 'rate_limited', message: 'Try later', retryAtMs: 50, field: undefined})
    return true
  })
  controller.abort()
  await rejects(sdk.player.getState({signal: controller.signal}), {code: 'cancelled'})
  equal(count, 1)
})

test('dispatches commands, views, subscriptions and extension providers per instance', async () => {
  const released = []
  const binding = {
    request: () => null,
    subscribe: name => () => released.push(name),
    register: (kind, id) => () => released.push(`${kind}/${id}`)
  }
  const {sdk, dispatch, dispose} = createSdk(binding)
  const other = createSdk(binding)
  sdk.commands.bind('edit', (data, context) => [data, context.trigger])
  sdk.views.handle('view', {load: () => binary})
  const unprovide = sdk.extensions.provide({contract: 'author.service', version: 1}, ({method}) => method)
  const seen = []
  const off = sdk.player.on('trackChanged', event => seen.push(event))
  await dispatch('event', {event: 'player.trackChanged', payload: {sequence: 1, atMs: 100, value: null}})
  deepStrictEqual(seen, [{sequence: 1, atMs: 100, value: null}])
  off()
  deepStrictEqual(await dispatch('command', {id: 'edit', args: 'input', context: {trigger: 'menu'}}), ['input', 'menu'])
  await rejects(other.dispatch('command', {id: 'edit', args: null, context: {trigger: 'menu'}}), {code: 'not_found'})
  deepStrictEqual(await dispatch('view', {id: 'view', action: 'load', payload: null, window: 'page'}), {$bytes: 'ARH/QA=='})
  await rejects(dispatch('view', {id: 'view', action: 'toString'}), {code: 'not_found'})
  equal(await dispatch('extension', {contract: 'author.service', version: 1, method: 'probe'}), 'probe')
  unprovide()
  dispose()
  await rejects(dispatch('command', {id: 'edit'}), {code: 'not_found'})
  deepStrictEqual(released, ['player.trackChanged', 'extension/author.service@1'])
})

test('subscribes blob usage changes through storage.changed', async () => {
  const released = []
  const {sdk, dispatch, dispose} = createSdk({request: () => null, subscribe: name => () => released.push(name)})
  const seen = []
  const usage = {kind: 'write', limitBytes: 20, usedBytes: 3, objectCount: 1, physicalBytes: 3}
  const off = sdk.blob.onChanged(event => seen.push(event))
  await dispatch('event', {event: 'storage.changed', payload: {sequence: 1, atMs: 100, value: usage}})
  deepStrictEqual(seen, [usage])
  off()
  deepStrictEqual(released, ['storage.changed'])
  dispose()
})

test('nested local commands do not round-trip or inherit a user gesture', async () => {
  const attempts = []
  const {sdk, dispatch} = createSdk({
    request(method, _, options) {
      attempts.push({method, options})
      return true
    }
  })
  sdk.commands.bind('inner', async (payload, context) => {
    deepStrictEqual(context, {trigger: 'programmatic'})
    return [payload, await sdk.host.getInfo()]
  })
  sdk.commands.bind('outer', () => sdk.commands.execute('inner', 'nested'))
  deepStrictEqual(await dispatch('command', {id: 'outer', args: null, context: {trigger: 'menu', selection: 'protected'}}), ['nested', true])
  deepStrictEqual(attempts, [{method: 'host.getInfo', options: {programmatic: true}}])
})

test('supports binary payloads and a narrow page-only bridge', async () => {
  const image = {values: [null, binary], unused: undefined}
  const wire = encodeSdkValue(image)
  deepStrictEqual(wire, {values: [null, {$bytes: 'ARH/QA=='}]})
  deepStrictEqual(decodeSdkValue(wire), {values: [null, binary]})
  throws(() => encodeSdkValue({$bytes: 'fake'}), {code: 'invalid_argument'})
  const calls = []
  let receive
  const view = createViewClient({
    request: (method, args) => {
      calls.push([method, args])
      return wire
    },
    subscribe: handler => {
      receive = handler
      return () => {
        receive = null
      }
    }
  })
  let delivered
  const off = view.on('stateChanged', value => {
    delivered = value
  })
  receive({event: 'stateChanged', payload: wire})
  await Promise.resolve()
  deepStrictEqual(delivered, {values: [null, binary]})
  off()
  equal(receive, null)
  await view.getContext()
  await view.resolveArtwork('ref')
  await view.resolveArtwork('ref', {metadata: true, size: 'preview'})
  await view.releaseArtwork('/__bilimusic-artwork/token.png')
  await view.request('load', [binary])
  deepStrictEqual(calls, [
    ['context', []],
    ['artwork', ['ref']],
    ['artworkInfo', ['ref', 'preview']],
    ['artworkRelease', ['/__bilimusic-artwork/token.png']],
    ['request', ['load', [{$bytes: 'ARH/QA=='}]]]
  ])
})

test('rejects unsupported SDK payload shapes at the documented limits', () => {
  throws(() => encodeSdkValue({constructor: 1}), {code: 'invalid_argument'})
  throws(() => encodeSdkValue(JSON.parse('{"__proto__": 1}')), {code: 'invalid_argument'})
  throws(() => encodeSdkValue({prototype: 1}), {code: 'invalid_argument'})
  throws(() => encodeSdkValue(new Date()), {code: 'invalid_argument'})
  throws(() => encodeSdkValue({method() {}}), {code: 'invalid_argument'})
  throws(() => encodeSdkValue(new Array(10_001).fill(0)), {code: 'limit_exceeded'})
  deepStrictEqual(encodeSdkValue({keep: 1, drop: undefined}), {keep: 1})
  const bare = Object.create(null)
  bare.value = 1
  deepStrictEqual(encodeSdkValue(bare), {value: 1})
  let nested = null
  for (let i = 0; i < 32; i++) nested = [nested]
  doesNotThrow(() => encodeSdkValue(nested))
  throws(() => encodeSdkValue([nested]), {code: 'invalid_argument'})
})

test('scrolling cancels in-flight artwork but reuses the decoded image when a row returns', async () => {
  const next = () => new Promise(resolve => setImmediate(resolve))
  const original = globalThis.IntersectionObserver
  let intersect
  globalThis.IntersectionObserver = class {
    constructor(fn) {
      intersect = fn
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const loading = new Map()
  let fastRequests = 0
  const released = []
  const row = () => ({
    isConnected: true,
    ownerDocument: {
      createElement() {
        return {
          decode: async () => {},
          remove() {
            this.removed = true
          }
        }
      }
    },
    append(image) {
      this.image = image
    }
  })
  const first = row()
  const second = row()
  const covers = createArtworkObserver({
    client: {
      resolveArtwork(ref, {signal}) {
        loading.set(ref, signal)
        if (ref === 'missing') return Promise.resolve(null)
        if (ref === 'fast') {
          fastRequests++
          return Promise.resolve({url: '/__bilimusic-artwork/fast.png'})
        }
        return new Promise((_resolve, reject) => signal.addEventListener('abort', reject, {once: true}))
      },
      async releaseArtwork(url) {
        released.push(url)
      }
    }
  })
  try {
    covers.observe(first, async () => 'slow')
    covers.observe(second, async () => ['missing', 'fast'])
    intersect([first, second].map(target => ({target, isIntersecting: true})))
    await next()
    equal(first.image, undefined)
    equal(second.image.src, '/__bilimusic-artwork/fast.png')
    intersect([first, second].map(target => ({target, isIntersecting: false})))
    await next()
    equal(loading.get('slow').aborted, true)
    const decoded = second.image
    equal(decoded.removed, undefined)
    deepStrictEqual(released, [])
    intersect([{target: second, isIntersecting: true}])
    await next()
    equal(second.image, decoded)
    equal(fastRequests, 1)
    covers.unobserve(second)
    deepStrictEqual(released, ['/__bilimusic-artwork/fast.png'])
  } finally {
    covers.disconnect()
    globalThis.IntersectionObserver = original
  }
})

test('artwork observers share the page budget and evict the least recently seen offscreen image', async () => {
  const original = globalThis.IntersectionObserver
  const observers = []
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      observers.push(callback)
    }
    observe() {}
    disconnect() {}
  }
  const requests = []
  const released = []
  const client = {
    async resolveArtwork(ref) {
      requests.push(ref)
      return {url: ref, cost: 2 * 1024 * 1024}
    },
    async releaseArtwork(url) {
      released.push(url)
    }
  }
  const row = () => ({
    isConnected: true,
    ownerDocument: {
      createElement: () => ({
        decode: async () => {},
        remove() {
          this.removed = true
        }
      })
    },
    append(image) {
      this.image = image
    }
  })
  const main = createArtworkObserver({client})
  const dialog = createArtworkObserver({client})
  const [first, second, third] = [row(), row(), row()]
  async function visibility(observer, target, isIntersecting) {
    observers[observer]([{target, isIntersecting}])
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    main.observe(first, () => 'first')
    main.observe(second, () => 'second')
    dialog.observe(third, () => 'third', {size: 'preview'})
    for (const entry of [first, second, first]) {
      await visibility(0, entry, true)
      await visibility(0, entry, false)
    }
    await visibility(1, third, true)
    deepStrictEqual(requests, ['first', 'second', 'third'])
    deepStrictEqual(released, ['second'])
    equal(second.image.removed, true)
    equal(first.image.removed, undefined)
    main.disconnect()
    dialog.disconnect()
    deepStrictEqual(released, ['second', 'first', 'third'])
  } finally {
    main.disconnect()
    dialog.disconnect()
    globalThis.IntersectionObserver = original
  }
})

test('artwork in the new viewport loads when old image decodes never settle', async () => {
  const original = globalThis.IntersectionObserver
  let intersect
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      intersect = callback
    }
    observe() {}
    disconnect() {}
  }
  const ready = []
  const released = []
  const row = (ref, stalled) => ({
    isConnected: true,
    ownerDocument: {
      createElement: () => ({
        decode: () => (stalled ? new Promise(() => {}) : Promise.resolve()),
        removeAttribute() {},
        remove() {}
      })
    },
    append() {
      ready.push(ref)
    }
  })
  const old = ['a', 'b', 'c'].map(ref => row(ref, true))
  const next = row('new', false)
  const covers = createArtworkObserver({
    client: {
      async resolveArtwork(ref) {
        return {url: '/__bilimusic-artwork/' + ref + '.png'}
      },
      async releaseArtwork(url) {
        released.push(url)
      }
    }
  })
  try {
    old.forEach((entry, index) => covers.observe(entry, () => String(index)))
    covers.observe(next, () => 'new')
    intersect(old.map(target => ({target, isIntersecting: true})))
    await new Promise(resolve => setImmediate(resolve))
    intersect([...old.map(target => ({target, isIntersecting: false})), {target: next, isIntersecting: true}])
    await new Promise(resolve => setImmediate(resolve))
    deepStrictEqual(ready, ['new'])
    equal(released.length, 3)
  } finally {
    covers.disconnect()
    globalThis.IntersectionObserver = original
  }
})

test('validates manifest variants, names, safe paths and platform scopes', () => {
  const manifest = {format: 'bmplugin/1', hostApiVersion: 1, id: 'author.tool', version: '1.0.0', minAppVersion: '0.4.8', entry: 'code/main.js', platforms: ['macos', 'windows'], permissions: [{name: 'audio.capture', platforms: ['macos'], required: false}]}
  equal(validateManifest(manifest), manifest)
  const crossPlatform = {...manifest, platforms: ['macos', 'android', 'ios', 'car', 'harmony']}
  equal(validateManifest(crossPlatform), crossPlatform)
  throws(() => validateManifest({...manifest, platforms: ['macos', 'unknown']}), {code: 'invalid_argument'})
  throws(() => validateManifest({...manifest, entry: 'code/../main.js'}), {code: 'invalid_argument'})
  throws(() => validateManifest({...manifest, permissions: [{name: 'audio.capture', platforms: ['linux']}]}), {field: 'permissions.platforms'})
  throws(() => validateManifest({...manifest, permissions: [{name: 'http.request'}]}), {code: 'invalid_argument'})
  throws(() => validateManifest({...manifest, contributes: {slots: [{id: 'actions', title: 'Actions', placement: 'explore.cards', template: 'rankedList'}]}}), {field: 'contributes.slots'})
})

test('validates independent ranking layout hints and optional ranked-list tab labels', () => {
  const manifest = {format: 'bmplugin/1', hostApiVersion: 1, id: 'author.tool', version: '1.0.0', minAppVersion: '0.4.8', entry: 'code/main.js', platforms: ['macos'], permissions: []}
  const ranked = {id: 'chart', title: 'Music Reviews', placement: 'explore.rankings', template: 'rankedList'}
  const card = {id: 'card', title: 'Music Reviews', placement: 'explore.cards', template: 'card'}
  const withSlot = slot => ({...manifest, contributes: {slots: [slot]}})
  for (const slot of [ranked, {...ranked, tabLabel: '乐评'}]) {
    const current = withSlot(slot)
    equal(validateManifest(current), current)
  }
  throws(() => validateManifest(withSlot({...card, tabLabel: '乐评'})), {field: 'contributes.slots'})
  for (const tabLabel of [null, '', '　', '🎵'.repeat(41)]) {
    throws(() => validateManifest(withSlot({...ranked, tabLabel})), {code: 'invalid_argument'})
  }
  const model = {status: 'loading', rows: []}
  validateArgs('views.publishSlot', ['chart', model])
  validateArgs('views.publishSlot', ['chart', {...model, layout: {maxColumns: 2, span: 'auto'}}])
  throws(() => validateArgs('views.publishSlot', ['chart', {...model, layout: {span: 'stretch'}}]), {code: 'invalid_argument'})
  throws(() => validateArgs('views.publishSlot', ['card', {title: 'Music Reviews', layout: {span: 'full'}}]), {code: 'invalid_argument'})
})

test('artwork prefers visible rows and replaces the same identity only when decoded', async () => {
  const original = globalThis.IntersectionObserver
  let intersect
  globalThis.IntersectionObserver = class {
    constructor(fn) {
      intersect = fn
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const loaded = [],
    released = []
  const row = top => ({
    isConnected: true,
    getBoundingClientRect: () => ({top, bottom: top + 20, left: 0, right: 20}),
    ownerDocument: {
      defaultView: {innerHeight: 100, innerWidth: 100},
      createElement() {
        return {
          decode: async () => {},
          remove() {
            this.removed = true
          }
        }
      }
    },
    append(image) {
      this.image = image
    }
  })
  const covers = createArtworkObserver({
    client: {
      async resolveArtwork(ref) {
        loaded.push(ref)
        return ref === 'failed' ? null : {url: ref, width: 20, height: 20}
      },
      async releaseArtwork(url) {
        released.push(url)
      }
    }
  })
  const near = row(110),
    visible = row(10)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  try {
    covers.observe(near, async () => 'near')
    covers.observe(visible, async () => 'first', {identity: 'song'})
    intersect([near, visible].map(target => ({target, isIntersecting: true})))
    await tick()
    deepStrictEqual(loaded, ['first', 'near'])
    const originalImage = visible.image
    covers.observe(visible, async () => 'failed', {identity: 'song'})
    await tick()
    equal(originalImage.removed, undefined)
    covers.observe(visible, async () => 'replacement', {identity: 'song'})
    equal(originalImage.removed, undefined)
    await tick()
    equal(visible.image.src, 'replacement')
    deepStrictEqual(released, ['first'])
    covers.observe(visible, async () => 'unrelated', {identity: 'other-song'})
    equal(visible.image.removed, true)
  } finally {
    covers.disconnect()
    globalThis.IntersectionObserver = original
  }
})

test('only numeric view positions cross the checkpoint bridge', async () => {
  const calls = []
  const view = createViewClient({request: (method, args) => {
    calls.push([method, args])
    return null
  }, subscribe: () => {}})
  for (const state of [{}, {title:'private'}, {tab:-1}, {index:0.5}, {scrollTop:100000001}]) await rejects(view.savePosition(state), {code:'invalid_argument'})
  await view.savePosition({tab:0, index:36, scrollTop:510})
  deepStrictEqual(calls, [['savePosition',[{tab:0,index:36,scrollTop:510}]]])
})
