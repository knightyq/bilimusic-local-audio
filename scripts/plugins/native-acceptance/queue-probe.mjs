import {invoke} from '@tauri-apps/api/core'
import {useEmbeddedExtensionView, dismissEmbeddedView} from '/src/features/plugins/embeddedView'
import {EntryPlayer} from '/src/features/player/entryPlayer'
import fixture from '/tests/fixtures/native-occurrences.json'

const view = () => useEmbeddedExtensionView.getState().current
async function openFixture() {
  const pluginId = 'native-qa.page'
  const response = await fetch('/__qa/phase?kind=short', {method: 'POST'})
  if (!response.ok) throw Error('fixture unavailable')
  const {desktopCatalog} = await invoke('plugin_market_refresh')
  const release = desktopCatalog?.plugins.find(plugin => plugin.id === pluginId)?.releases[0]
  if (!release) throw Error('signed fixture unavailable')
  const grants = release.permissions.map(({name, scope}) => (scope ? {name, scope} : {name}))
  await invoke('plugin_executable_install', {id: pluginId, version: release.version, grants})
  const call = id => invoke('extension_dispatch', {pluginId, kind: 'command', payload: {id, args: {target: new URL('/__qa/forbidden', location.href).href}, context: {trigger: 'menu', userInitiated: true}}})
  const handle = await call('open')
  for (let i = 0; i < 150; i++) {
    const policy = view()?.view === handle && (await call('read'))
    if (policy) {
      if (!policy.bridgeIsolated || !policy.stayedOnPage || !['denied', 'unavailable'].includes(policy.capture)) throw Error('page isolation failed')
      return
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw Error('page never ready')
}
async function run() {
  const {order, media, queueId, revision} = fixture
  const state = {shuffled: false, repeatMode: 'off'}
  await new Promise(resolve => setTimeout(resolve, 1500))
  await openFixture()
  const saved = await invoke('playback_queue_read')
  const audio = new Audio()
  audio.muted = true
  const events = []
  const resolved = []
  let finish, fail
  const done = new Promise((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  const ended = {promise: done, resolve: finish, reject: fail}
  let stamp = saved.stamp
  const engine = new EntryPlayer({
    read: () => state,
    commit: q => {
      state.occurrences = q
    },
    offline: () => false,
    ahead: () => events.length > 0,
    async resolve(q, row, signal) {
      if (view() || signal.aborted) throw Error('unexpected page or cancellation')
      const i = order.indexOf(row.queueEntryId)
      if (i > events.length + 1) throw Error('outside prefetch window')
      const stored = await invoke('playback_queue_read')
      if (stored.document.queueId !== q.queueId || stored.document.entries[i].queueEntryId !== row.queueEntryId) throw Error('wrong persisted occurrence')
      resolved.push(row.queueEntryId)
      return {track: {id: media[i], title: row.queueEntryId, source: {provider: 'bilibili', bvid: 'BV1234567890', cid: Math.max(1, i), page: 1}, durationSeconds: 25}}
    },
    waiting() {},
    stopped(error) {
      if (error) ended.reject(error)
      else ended.resolve()
    },
    async play(track) {
      const q = engine.queue
      const change = {expected: stamp, document: q, checkpoint: {current: q.current, progressSeconds: 0}}
      stamp = await invoke('playback_queue_commit', {session: saved.session, change})
      const check = await invoke('playback_queue_read')
      if (check.checkpoint.current !== q.current || check.stamp !== stamp) throw Error('queue checkpoint mismatch')
      audio.src = '/__qa/sample.wav?row=' + q.current
      await audio.play()
      if (events.length === 0) dismissEmbeddedView(false, false)
      if (view()) throw Error('page remained open')
      events.push([q.current, track.id])
      audio.currentTime = audio.duration - 0.25
    }
  })
  audio.addEventListener('error', () => ended.reject(Error('sample ' + audio.error?.message)))
  audio.addEventListener('ended', () => {
    if (audio.ended) void engine.advance(1, true).catch(ended.reject)
  })
  state.occurrences = {
    queueId,
    revision,
    sources: {},
    managed: true,
    entries: order.map((key, i) => ({queueEntryId: key, sourceEntryId: key, ...(i ? {bindingVersion: 0, status: 'pending'} : {bindingVersion: 1, status: 'ready', track: {id: media[i], title: key, source: {provider: 'bilibili', bvid: 'BV1234567890', cid: 1, page: 1}, durationSeconds: 25}})}))
  }
  await engine.select(order[0])
  await ended.promise
  if (JSON.stringify(events) !== JSON.stringify(order.map((key, i) => [key, media[i]]))) throw Error('unexpected order ' + JSON.stringify(events))
  if (resolved.length !== order.length - 1 || new Set(resolved).size !== resolved.length) throw Error('missing or duplicate resolution')
  return {events, resolved, pageClosed: !view(), driver: 'HTMLAudioElement', queueId}
}

if (window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'main') {
  void run()
    .catch(error => ({error: String(error?.message ?? JSON.stringify(error))}))
    .then(result => fetch('/__qa/report', {method: 'POST', body: JSON.stringify(result)}))
}
