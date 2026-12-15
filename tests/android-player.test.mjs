import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build, transformSync} from 'esbuild'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'

test('the 5x1 widget registers a single row and uses the player progress and controls', () => {
  const android = new URL('../native/android-player/android/src/main/', import.meta.url)
  const read = file => readFileSync(new URL(file, android), 'utf8')
  const info = read('res/xml/widget_music_5x1_info.xml')
  const layout = read('res/layout/widget_music_5x1.xml')
  assert.match(info, /android:targetCellHeight="1"/)
  assert.match(info, /android:targetCellWidth="5"/)
  assert.match(info, /android:initialLayout="@layout\/widget_music_5x1"/)
  assert.match(read('AndroidManifest.xml'), /MusicWidgetStrip"[\s\S]*?android:resource="@xml\/widget_music_5x1_info"/)
  assert.deepEqual(
    [...layout.matchAll(/android:id="@\+id\/(widget_\w+)"/g)].map(match => match[1]),
    ['widget_root', 'widget_cover', 'widget_title', 'widget_progress', 'widget_heart', 'widget_previous', 'widget_toggle', 'widget_next', 'widget_mode']
  )
  const binding = read('java/PlaybackWidget.kt')
  assert.match(binding, /fun refreshProgress[\s\S]*?MusicWidgetStrip::class\.java[\s\S]*?R\.layout\.widget_music_5x1[\s\S]*?showTimes = false/)
  assert.match(binding, /manager\.partiallyUpdateAppWidget\(ids, views\)/)
})

const output = await build({
  entryPoints: ['src/features/player/playerStore.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  plugins: [
    {
      name: 'visibility-boundary',
      setup(b) {
        b.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'visibility-test'}))
        b.onLoad({filter: /.*/, namespace: 'visibility-test'}, () => ({contents: `import {create} from 'zustand'; export const useContentVisibility=create(()=>({session:'test-session',rules:[]})); export const ensureVisibility=async()=>{};`}))
      }
    },
    {
      name: 'android-boundary',
      setup(b) {
        b.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'api', namespace: 'mock'}))
        b.onResolve({filter: /services\/platform$/}, () => ({path: 'platform', namespace: 'mock'}))
        b.onResolve({filter: /\.\/androidAudio$/}, () => ({path: 'audio', namespace: 'mock'}))
        b.onResolve({filter: /^@tauri-apps\/api\/core$/}, args => (/(?:^|[\\/])playbackPosition\.ts$/.test(args.importer) ? {path: 'position-api', namespace: 'mock'} : undefined))
        b.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => ({
          contents:
            path === 'api'
              ? `
      export const inDesktopShell = true;
      export const recordPlayedTrack = async t => t;
      export const getVideoParts = async () => ({ parts: [] });
      export const getTrackPlaybackUrl = t => globalThis.nativeTest.resolve(t);
      export const configureLoudnessMode = async () => ({gainDb: 0});
      export const getTrackPlaybackPlan = async (t,r) => globalThis.nativeTest.plan ? globalThis.nativeTest.plan(t,r) : ({url:await getTrackPlaybackUrl(t,r)});
    `
              : path === 'platform'
                ? 'export const isOHOS = false; export const isAndroid = true; export const isMobile = true; export const isIOS = false'
                : path === 'position-api'
                  ? `export const isTauri = () => true;
      export const invoke = async (command,args) => command === 'listening_scope' ? 'account-A1' : command === 'playback_checkpoint' ? globalThis.nativeTest.readCheckpoint?.(args) ?? null : 0;`
                  : `
      export const syncAndroidQueue = async (...args) => { globalThis.nativeTest.queues.push(args); return 'account-A1' };
      export const setAndroidCollection = async () => {};
      export const observeAndroidAudio = cb => { globalThis.nativeTest.event = state => { globalThis.nativeTest.state = state; cb(state) }; return Promise.resolve() };
      export const snapshotAndroidAudio = async () => globalThis.nativeTest.snapshot ? globalThis.nativeTest.snapshot() : globalThis.nativeTest.state || ({});
      export const androidPlaybackClock = () => 0;
      export const controlAndroidAudio = async (...args) => {
        globalThis.nativeTest.controls.push(args);
        await globalThis.nativeTest.control?.(...args);
      };
      export const prepareAndroidAudio = async (t, position) => {
        globalThis.nativeTest.controls.push(['prepare', t.id]);
        globalThis.nativeTest.prepare?.(t, position);
      };
      export const playAndroidAudio = async (...args) => globalThis.nativeTest.plays.push(args);
    `
        }))
      }
    }
  ]
})
function setup(queueSnapshot) {
  const listeners = {}
  const events = []
  globalThis.window = {
    addEventListener(type, callback) {
      listeners[type] = callback
    },
    dispatchEvent(event) {
      events.push(event.type)
      if (event.type === 'bilimusic-favorite-toggle') nativeTest.widgetFavoriteId = event.detail
    },
    setInterval: () => 0,
    location: {search: ''},
    ...(queueSnapshot && {
      __TAURI_INTERNALS__: {
        async invoke(command, args) {
          if (command === 'playback_queue_read') return queueSnapshot
          if (command === 'playback_queue_commit') return 'restored-stamp'
          if (command === 'sync_current_track' && args.trackId === 'local:android:second') return {coverUrl: 'data:image/jpeg;base64,YQ=='}
        }
      }
    })
  }
  globalThis.document = {addEventListener() {}}
  globalThis.localStorage = {getItem: () => null, setItem() {}, removeItem() {}}
  globalThis.Audio = class {
    constructor() {
      throw new Error('Android must not create WebView audio')
    }
  }
  globalThis.nativeTest = {controls: [], plays: [], queues: [], listeners, events, state: queueSnapshot ? {stopped: true} : undefined, resolve: async t => `http://127.0.0.1:1234/token/${t.id}`}
  const m = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports)
  nativeTest.player = m.exports
  return m.exports.usePlayerStore
}
const track = {id: 'bilibili:BV123:1', title: '歌曲', artist: '歌手', durationSeconds: 120, source: {bvid: 'BV123', cid: 1, page: 1}}

test('Android restores the saved local track and ordered playlist after the service stops, without playing', async t => {
  const previousTauri = globalThis.isTauri
  globalThis.isTauri = true
  t.after(() => {
    if (previousTauri === undefined) delete globalThis.isTauri
    else globalThis.isTauri = previousTauri
  })
  const local = (id, title) => ({...track, id: 'local:android:' + id, title, source: {provider: 'local', bvid: id, cid: 0, page: 1}})
  const tracks = [local('first', '第一首'), local('second', '退出前听的歌'), {...track, source: {...track.source, provider: 'bilibili'}}]
  const queueSource = {kind: 'playlist', title: '通勤歌单', collectionRef: 'playlist:commute'}
  const snapshot = {
    session: 'account-A1',
    stamp: 'saved-stamp',
    document: {
      queueId: 'saved-queue',
      revision: 1,
      sources: {},
      queueSource,
      entries: tracks.map((item, index) => ({queueEntryId: 'entry-' + index, sourceEntryId: item.id, bindingVersion: 0, status: 'ready', track: item}))
    },
    checkpoint: {current: 'entry-1', progressSeconds: 39, durationSeconds: 120}
  }
  const store = setup(snapshot)
  await new Promise(setImmediate)
  const saved = store.getState()
  assert.equal(saved.current?.id, tracks[1].id)
  assert.equal(saved.current.title, tracks[1].title)
  assert.equal(saved.current.artist, tracks[1].artist)
  assert.equal(saved.current.coverUrl, 'data:image/jpeg;base64,YQ==')
  assert.equal(saved.status, 'paused')
  assert.equal(saved.progressSeconds, 39)
  assert.deepEqual(saved.queue.map(item => item.id), tracks.map(item => item.id))
  assert.deepEqual(saved.queueSource, queueSource)
  assert.deepEqual(nativeTest.plays, [])
  assert.deepEqual(nativeTest.controls.filter(([command]) => command !== 'loudness'), [])
  nativeTest.listeners.pagehide()
  await new Promise(setImmediate)
})

// Run the App handler against the same store and Android bridge as the playback tests.
const appSource = readFileSync(new URL('../src/app/App.tsx', import.meta.url), 'utf8')
const favoriteHandler = appSource.slice(appSource.indexOf('  const toggleCurrentFavorite ='), appSource.indexOf('  const favoriteToggle ='))
const createFavoriteHandler = new Function(
  'fixture',
  transformSync(
    `const {usePlayerStore, updatePlaybackFavorites, toggleStoredFavorite, accountEpoch, favoriteRequests, setActionError} = fixture
     const inDesktopShell = true, pageAccount = accountEpoch(), current = usePlayerStore.getState().current
     const queryClient = {invalidateQueries: async () => {}}, accountQueryKey = key => key
     const commandErrorMessage = String, setFavoritePending = () => {}
     ${favoriteHandler}
     return toggleCurrentFavorite`,
    {loader: 'ts'}
  ).code
)

for (const fails of [false, true]) {
  test(`Android favorite ${fails ? 'rollback' : 'confirmation'} for A preserves B after native auto-advance`, async () => {
    const store = setup()
    const a = {...track, liked: false}
    const b = {...a, id: 'b', liked: true}
    await store.getState().playFromList([a, b], a.id)
    const finish = new Map()
    const actionErrors = []
    const fixture = {
      ...nativeTest.player,
      favoriteRequests: {current: new Map()},
      accountEpoch: () => 1,
      setActionError: error => actionErrors.push(error),
      toggleStoredFavorite: id => new Promise((resolve, reject) => finish.set(id, {resolve, reject}))
    }
    const toggleFavorite = createFavoriteHandler(fixture)
    const pendingA = toggleFavorite()
    nativeTest.event({id: b.id, track: {...b, liked: false}, engineInstanceId: 'engine', sessionId: 'b', status: 'playing', position: 0})
    assert.equal(store.getState().current.liked, true)
    nativeTest.event({id: b.id, engineInstanceId: 'engine', sessionId: 'b', action: 'favorite'})
    assert.equal(nativeTest.widgetFavoriteId, b.id)
    const pendingB = toggleFavorite(nativeTest.widgetFavoriteId)
    assert.deepEqual([...finish.keys()], [a.id, b.id])
    if (fails) finish.get(a.id).reject(new Error('A failed'))
    else finish.get(a.id).resolve(true)
    await pendingA
    assert.equal(store.getState().current.id, b.id)
    assert.equal(store.getState().current.liked, false)
    finish.get(b.id).resolve(false)
    await pendingB
    await new Promise(setImmediate)
    assert.deepEqual(
      nativeTest.queues.at(-1)[0].map(item => [item.id, item.liked]),
      [
        [a.id, !fails],
        [b.id, false]
      ]
    )
    assert.equal(actionErrors.length, Number(fails))
    assert.ok(!nativeTest.controls.some(([action]) => action === 'liked'))
  })
}

test('Android favorite failures from the previous account leave a new session of the same track alone', async () => {
  const store = setup()
  const a = {...track, liked: false}
  await store.getState().playFromList([a], a.id)
  let epoch = 1
  let rejectOld
  const errors = []
  const pending = createFavoriteHandler({
    ...nativeTest.player,
    favoriteRequests: {current: new Map()},
    accountEpoch: () => epoch,
    setActionError: error => errors.push(error),
    toggleStoredFavorite: () => new Promise((_resolve, reject) => (rejectOld = reject))
  })()
  epoch++
  await nativeTest.player.resetPlayerForAccount()
  await store.getState().playFromList([{...a, liked: true}], a.id)
  rejectOld(new Error('old account'))
  await pending
  assert.equal(store.getState().current.liked, true)
  assert.deepEqual(errors, [])
})

test('Android favorites for a current track outside the queue carry the native playback session', async () => {
  const store = setup()
  const a = {...track, liked: false}
  await store.getState().playFromList([a], a.id)
  nativeTest.event({id: a.id, engineInstanceId: 'engine', sessionId: 'a', status: 'playing', position: 0})
  store.setState({queue: []})
  nativeTest.player.updatePlaybackFavorites(new Map([[a.id, true]]))
  assert.deepEqual(nativeTest.controls.at(-1), ['liked', 1, undefined, {id: a.id, session: 'engine:a'}])
})

test('Android mirrors a favorite edit from another entry point to current and upcoming queue entries', async () => {
  const store = setup()
  const a = {...track, liked: false}
  const b = {...a, id: 'b'}
  await store.getState().playFromList([a, b], a.id)
  store.getState().updateTrack({...a, liked: true})
  store.getState().updateTrack({...b, liked: true})
  await new Promise(setImmediate)
  assert.equal(store.getState().current.liked, true)
  assert.deepEqual(
    nativeTest.queues.at(-1)[0].map(item => [item.id, item.liked]),
    [
      [a.id, true],
      [b.id, true]
    ]
  )
  assert.ok(!nativeTest.controls.some(([action]) => action === 'liked'))
})

test('Android foreground playback passes the resolved audio source to native recovery', async () => {
  const store = setup()
  nativeTest.plan = async t => ({url: await nativeTest.resolve(t), source: 'local-download'})

  await store.getState().play(track)

  assert.equal(nativeTest.plays.length, 1)
  assert.equal(nativeTest.plays[0][13], 'local-download')
})

test('Android resumes the same queue entry from its paused position after the native service was destroyed', async () => {
  const store = setup()
  const second = {...track, id: 'bilibili:BV123:2', source: {...track.source, cid: 2, page: 2}}
  await store.getState().playFromList([track, second], track.id)
  nativeTest.event({id: track.id, status: 'playing', position: 34})
  nativeTest.event({id: track.id, status: 'paused', position: 35})
  nativeTest.control = async action => {
    if (action === 'resume-user') throw {code: 'native_not_ready'}
  }
  nativeTest.state = {stopped: true}
  nativeTest.prepare = (prepared, position) => nativeTest.event({id: prepared.id, status: 'buffering', stopped: true, position})
  const statuses = []
  const positions = []
  store.subscribe(state => {
    statuses.push(state.status)
    positions.push(state.progressSeconds)
  })

  await store.getState().toggle()

  assert.equal(nativeTest.plays.length, 2)
  assert.equal(nativeTest.plays[1][0].id, track.id)
  assert.equal(nativeTest.plays[1][2], 35)
  assert.deepEqual(
    store.getState().queue.map(item => item.id),
    [track.id, second.id]
  )
  assert.ok(!statuses.includes('playing'))
  assert.ok(positions.length > 0 && positions.every(position => position === 35))
  nativeTest.event({id: track.id, status: 'playing', position: 36})
  assert.equal(store.getState().status, 'playing')
  store.getState().seek(0)
  nativeTest.event({id: track.id, status: 'playing', position: 0})
  assert.equal(store.getState().progressSeconds, 0)
  nativeTest.event({id: track.id, status: 'paused', position: 14})
  await store.getState().play(second)
  assert.equal(store.getState().progressSeconds, 0)
})

test('Android waits for the native service to confirm resume without reloading an existing source', async () => {
  const store = setup()
  await store.getState().play(track)
  nativeTest.event({id: track.id, status: 'playing', position: 33})
  nativeTest.event({id: track.id, status: 'paused', position: 34})
  await store.getState().toggle()
  assert.equal(store.getState().status, 'buffering')
  nativeTest.event({id: track.id, status: 'playing', position: 35})
  assert.equal(store.getState().status, 'playing')
  assert.equal(nativeTest.plays.length, 1)
})

test('Android retains the paused position when returning to the app detects the stopped service', async () => {
  const store = setup()
  await store.getState().play(track)
  nativeTest.event({id: track.id, status: 'playing', position: 34})
  nativeTest.event({id: track.id, status: 'paused', position: 35})
  nativeTest.state = {stopped: true}
  nativeTest.listeners.focus()
  await new Promise(resolve => setImmediate(resolve))

  await store.getState().toggle()

  assert.equal(nativeTest.plays.length, 2)
  assert.equal(nativeTest.plays[1][2], 35)
  assert.ok(!nativeTest.controls.some(([action]) => action === 'resume-user'))
})

test('Android paused service fallback uses the latest checkpoint even after foreground detects its exit', async () => {
  const store = setup()
  await store.getState().play(track)
  nativeTest.event({id: track.id, status: 'playing', position: 34})
  nativeTest.event({id: track.id, status: 'paused', position: 35, positionObservedAt: 100})
  nativeTest.state = {stopped: true}
  nativeTest.listeners.focus()
  await new Promise(resolve => setImmediate(resolve))
  nativeTest.readCheckpoint = ({trackId, scope}) => {
    assert.deepEqual([trackId, scope], [track.id, 'account-A1'])
    return {seconds: 72, observedAt: 200}
  }

  await store.getState().toggle()

  assert.equal(nativeTest.plays.at(-1)[2], 72)
})

test('Android preserves a confirmed playback state when a pending foreground probe fails', async () => {
  const store = setup()
  await store.getState().play(track)
  nativeTest.event({id: track.id, status: 'playing', position: 6})
  let rejectProbe
  nativeTest.snapshot = () =>
    new Promise((_resolve, reject) => {
      rejectProbe = reject
    })
  nativeTest.listeners.focus()
  await new Promise(resolve => setImmediate(resolve))
  nativeTest.event({id: track.id, status: 'playing', position: 7})

  rejectProbe(new Error('bridge unavailable'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.getState().status, 'playing')
  assert.equal(store.getState().progressSeconds, 7)
  assert.equal(store.getState().error, null)
  assert.ok(!nativeTest.events.includes('bilimusic-playback-reconciled'))

  nativeTest.snapshot = async () => ({id: track.id, status: 'playing', position: 8})
  nativeTest.listeners.focus()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.getState().progressSeconds, 8)
  assert.equal(nativeTest.events.filter(event => event === 'bilimusic-playback-reconciled').length, 1)
  await store.getState().toggle()
  assert.equal(nativeTest.controls.at(-1)[0], 'pause')
  assert.equal(nativeTest.plays.length, 1)
})

test('Android can cancel a pending resume before a stale service error returns', async () => {
  const store = setup()
  await store.getState().play(track)
  nativeTest.event({id: track.id, status: 'playing', position: 33})
  nativeTest.event({id: track.id, status: 'paused', position: 34})
  let rejectResume
  nativeTest.control = action =>
    action === 'resume-user'
      ? new Promise((_resolve, reject) => {
          rejectResume = reject
        })
      : undefined
  const resuming = store.getState().toggle()
  await store.getState().toggle()
  rejectResume({code: 'native_not_ready'})
  await resuming
  assert.deepEqual(nativeTest.controls.slice(-2), [['resume-user'], ['pause']])
  assert.equal(store.getState().status, 'paused')
  assert.equal(store.getState().error, null)
  assert.equal(nativeTest.plays.length, 1)
})
test('Android routes playback, seek and volume to native service and accepts only current track state', async () => {
  const s = setup()
  await s.getState().play(track)
  assert.equal(nativeTest.plays.length, 1)
  assert.deepEqual(nativeTest.controls[0], ['prepare', track.id])
  nativeTest.event({id: track.id, status: 'playing', position: 12, duration: 120})
  assert.equal(s.getState().status, 'playing')
  nativeTest.event({id: 'old', status: 'error', error: 'stale'})
  assert.equal(s.getState().status, 'playing')
  nativeTest.state = {id: track.id, status: 'playing'}
  s.getState().seek(20)
  s.getState().setVolume(0.3)
  await s.getState().toggle()
  assert.deepEqual(nativeTest.controls.slice(-3), [['seek', 20], ['volume', 0.3], ['pause']])
})
test('Android mutes and restores native volume, and new playback starts silent while muted', async () => {
  const s = setup()
  await s.getState().play(track)
  s.getState().toggleMute()
  assert.equal(s.getState().muted, true)
  assert.deepEqual(nativeTest.controls.at(-1), ['volume', 0])

  s.getState().toggleMute()
  assert.equal(s.getState().muted, false)
  assert.deepEqual(nativeTest.controls.at(-1), ['volume', 1])

  s.getState().setVolume(0.3)
  assert.equal(s.getState().muted, false)
  s.getState().toggleMute()
  await s.getState().play({...track, id: 'bilibili:BV123:2', source: {...track.source, cid: 2}})
  assert.equal(nativeTest.plays.at(-1)[3], 0)
})

test('Android cancel during URL resolution prevents late native autoplay', async () => {
  const s = setup()
  let resolve
  nativeTest.resolve = () =>
    new Promise(_resolve => {
      resolve = _resolve
    })
  const playing = s.getState().play(track)
  while (!resolve) await Promise.resolve()
  nativeTest.event({id: track.id, status: 'buffering', stopped: true})
  assert.equal(s.getState().status, 'resolving')
  await s.getState().toggle()
  resolve('http://127.0.0.1:1234/token/late')
  await playing
  assert.equal(nativeTest.plays.length, 0)
  assert.equal(s.getState().status, 'paused')
})
test('Android URL failure stops the preparing foreground service', async () => {
  const s = setup()
  nativeTest.resolve = async () => {
    throw new Error('source unavailable')
  }
  await s.getState().play(track)
  assert.deepEqual(nativeTest.controls.at(-1), ['stop'])
  assert.equal(s.getState().status, 'error')
})
test('Android notification pause while resolving prevents deferred autoplay', async () => {
  const s = setup()
  let resolve
  nativeTest.resolve = () =>
    new Promise(_resolve => {
      resolve = _resolve
    })
  const playing = s.getState().play(track)
  while (!resolve) await Promise.resolve()
  nativeTest.event({id: track.id, status: 'paused', stopped: true})
  resolve('http://127.0.0.1:1234/token/late')
  await playing
  assert.equal(nativeTest.plays.length, 0)
  assert.equal(s.getState().status, 'paused')
})
test('Android source errors show a localized playback message', async () => {
  const s = setup()
  nativeTest.resolve = async () => {
    throw 'source service returned HTTP 403'
  }
  await s.getState().play(track)
  assert.equal(s.getState().error.message, '暂时无法播放这首歌，请重试')
})

test('Android previous after playback advances switches immediately with either queue owner', async () => {
  for (const autonomousQueue of [false, true]) {
    const store = setup()
    const second = {...track, id: 'bilibili:BV123:2', source: {...track.source, cid: 2, page: 2}}
    await store.getState().playFromList([track, second], second.id)
    nativeTest.event({id: second.id, position: 22, status: 'playing', capabilities: {autonomousQueue}})
    assert.equal(store.getState().progressSeconds, 22)
    await store.getState().previous()
    if (autonomousQueue) assert.deepEqual(nativeTest.controls.at(-1), ['previous'])
    else assert.equal(store.getState().current.id, track.id)
    assert.ok(!nativeTest.controls.some(([action]) => action === 'seek'))
  }
})

test('system navigation changes the Android queue and late commands for a previous track are ignored', async () => {
  const store = setup(),
    second = {...track, id: 'bilibili:BV123:2', title: '第二首', source: {...track.source, cid: 2, page: 2}}
  await store.getState().playFromList([track, second], track.id)
  nativeTest.event({id: track.id, status: 'playing', position: 1, revision: 50, sequence: 8})
  nativeTest.event({id: track.id, revision: 50, sequence: 9, action: 'next'})
  for (let i = 0; i < 15 && store.getState().current?.id !== second.id; i++) await Promise.resolve()
  assert.equal(store.getState().current.id, second.id)
  const plays = nativeTest.plays.length
  nativeTest.event({id: track.id, revision: 50, sequence: 10, action: 'previous'})
  await Promise.resolve()
  assert.equal(store.getState().current.id, second.id)
  assert.equal(nativeTest.plays.length, plays)
})

test('Android hands queue and resume policy to its service before playback', async () => {
  const s = setup(),
    second = {...track, id: 'bilibili:BV123:2', source: {...track.source, cid: 2, page: 2}}
  await s.getState().playFromList([track, second], track.id)
  assert.deepEqual(
    nativeTest.queues.at(-1)[0].map(t => t.id),
    [track.id, second.id]
  )
  assert.equal(nativeTest.plays.at(-1)[12], 'account-A1')
  s.getState().setResumeThreshold(600)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(nativeTest.queues.at(-1)[3], 600)
})
test('Android adopts native background transitions without resolving or playing twice', async () => {
  const s = setup(),
    second = {...track, id: 'bilibili:BV123:2', title: 'second', source: {...track.source, cid: 2, page: 2}}
  await s.getState().playFromList([track, second], track.id)
  nativeTest.event({id: track.id, status: 'playing', position: 100, stopped: false})
  nativeTest.event({id: second.id, track: second, status: 'buffering', stopped: true})
  assert.equal(s.getState().current.id, second.id)
  nativeTest.event({id: second.id, track: second, status: 'playing', position: 5, duration: 120, stopped: false})
  assert.equal(s.getState().progressSeconds, 5)
  assert.equal(s.getState().status, 'playing')
  assert.equal(nativeTest.plays.length, 1)
})
test('Android accepts expanded background collection parts and avoids a second recovery', async () => {
  const s = setup(),
    entry = {...track, id: 'entry', resolveParts: true},
    part = {...track, id: 'part2', source: {...track.source, cid: 2, page: 2}}
  s.setState({queue: [entry], current: entry, status: 'playing'})
  nativeTest.event({id: part.id, track: part, expandedEntries: {entry: [track, part]}, status: 'playing', position: 1, stopped: false})
  assert.deepEqual(
    s.getState().queue.map(t => t.id),
    [track.id, part.id]
  )
  nativeTest.event({id: part.id, track: part, status: 'error', error: '音频缓冲超时，请重试', stopped: true, recoveryAttempted: true})
  assert.equal(nativeTest.plays.length, 0)
  assert.equal(s.getState().status, 'error')
})

test('autonomous native playback advances repeated entries and ignores an old binding without replaying', async () => {
  const store = setup()
  await store.getState().play(track)
  const entries = ['one', 'two', 'three'].map(queueEntryId => ({sourceEntryId: queueEntryId, queueEntryId, status: 'ready', bindingVersion: 1, track}))
  const occurrences = {queueId: 'native', revision: 4, managed: true, entries, sources: {}, current: 'one'}
  store.setState({occurrences, queueId: 'native', queue: [track, track, track]})
  const frame = {engineInstanceId: 'service', sessionId: 'second', sequence: 1, sourceRevision: 1, autonomousQueue: true, id: track.id, status: 'playing', position: 8, track: {...track, queueId: 'native', queueEntryId: 'two', queueRevision: 4, bindingVersion: 1, bindingStatus: 'ready'}}
  nativeTest.event(frame)
  assert.equal(store.getState().occurrences.current, 'two')
  assert.equal(store.getState().progressSeconds, 8)
  nativeTest.event({...frame, position: 50, track: {...frame.track, queueEntryId: 'three', bindingVersion: 0}})
  assert.equal(store.getState().progressSeconds, 8)
  assert.equal(store.getState().occurrences.current, 'two')
  await store.getState().next()
  assert.equal(nativeTest.controls.at(-1)[0], 'next')
  assert.equal(nativeTest.plays.length, 1)
})
