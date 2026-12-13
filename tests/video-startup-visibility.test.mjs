import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

test('video startup restarts after backgrounding at metadata and only reports a stall after five visible seconds', async t => {
  const dom = installDom()
  const {act, render, cleanup} = await import('@testing-library/react')
  try {
    t.mock.timers.enable({apis: ['setTimeout', 'setInterval']})
    Object.assign(window, {setTimeout, clearTimeout, setInterval, clearInterval})
    const media = window.HTMLMediaElement.prototype
    const play = t.mock.method(media, 'play', async () => {})
    t.mock.method(media, 'pause', () => {})
    t.mock.method(media, 'load', () => {})
    Object.defineProperty(media, 'readyState', {configurable: true, value: 1})
    const player = {status: 'playing', rate: 1}
    const {SyncedVideo} = await loadComponent('src/features/lyrics/SyncedVideo.tsx', {
      '../player/playerStore': {playbackClock: () => 0, usePlayerStore: {getState: () => player, subscribe: () => () => {}}},
      '../player/offlinePlayback': {isPlaybackOffline: () => false},
      '../player/PlaybackError': {PlaybackErrorText: () => null, CopyPlaybackDiagnostics: () => null},
      '../../services/platform': {isAndroid: false, isLargeScreen: false, needsDecodedFrameBeforeVideoSeek: false},
      '../../services/desktopApi': {},
      './VideoStartup': {VideoStartup: () => null}
    })
    const codes = []
    const diagnostic = {
      update() {},
      emit(_step, _outcome, detail) {
        if (detail?.code) codes.push(detail.code)
      }
    }
    const props = {src: 'https://example.invalid/video', active: true, track: {source: {bvid: 'BVtest', cid: 1}}, diagnostic}
    const view = render(createElement(SyncedVideo, props))
    const visible = value =>
      act(() => {
        Object.defineProperty(document, 'hidden', {configurable: true, value: !value})
        document.dispatchEvent(new Event('visibilitychange'))
      })
    const tick = ms => act(() => t.mock.timers.tick(ms))
    assert.equal(play.mock.callCount(), 1)
    tick(3000)
    visible(false)
    tick(6000)
    visible(true)
    assert.equal(play.mock.callCount(), 2)
    assert.deepEqual(codes, [])
    tick(3000)
    view.rerender(createElement(SyncedVideo, {...props, suspended: true}))
    tick(6000)
    assert.deepEqual(codes, [])
    view.rerender(createElement(SyncedVideo, props))
    assert.equal(play.mock.callCount(), 3)
    player.status = 'paused'
    tick(6000)
    assert.deepEqual(codes, [])
    player.status = 'playing'
    tick(250)
    assert.equal(play.mock.callCount(), 4)
    tick(4999)
    assert.deepEqual(codes, [])
    tick(1)
    assert.deepEqual(codes, ['video_stalled'])
    tick(6000)
    assert.deepEqual(codes, ['video_stalled'])
    assert.equal(play.mock.callCount(), 4)
  } finally {
    cleanup()
    removeDom(dom)
  }
})
