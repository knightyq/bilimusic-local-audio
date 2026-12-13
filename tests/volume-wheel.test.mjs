import assert from 'node:assert/strict'
import test, {after} from 'node:test'
import {createElement, StrictMode} from 'react'
import * as query from '@tanstack/react-query'
import {create} from 'zustand'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const {cleanup, fireEvent, render} = await import('@testing-library/react')
const usePlayerStore = create(set => ({volume: 0.5, muted: false, progressSeconds: 0, durationSeconds: 0, setVolume: volume => set({volume, muted: false}), toggleMute: () => set(state => ({muted: !state.muted}))}))
const mocks = {
  './playerStore': {usePlayerStore},
  '../../services/platform': {isMobile: false},
  '../../services/immersiveWindow': {setMiniPlayerPanel: async () => {}},
  '../lyrics/useBiliSubtitles': {useBiliSubtitles: () => ({active: false}), useStoredPlaybackLyrics: () => ({saved: {}, lyrics: []})},
  '../../shared/useMarquee': {useMarquee: () => false},
  '@tanstack/react-query': query
}
const {DockVolume} = await loadComponent('src/features/player/DockVolume.tsx', mocks)
const {MiniPlayer} = await loadComponent('src/features/player/MiniPlayer.tsx', mocks)
after(() => removeDom(dom))

function wheel(target, deltaY, {ctrlKey = false, prevented = true} = {}) {
  const event = new dom.window.WheelEvent('wheel', {bubbles: true, cancelable: true, deltaY, ctrlKey})
  assert.equal(fireEvent(target, event), !prevented)
  assert.equal(event.defaultPrevented, prevented)
}

test('wheel volume steps, rounds and clamps by direction', async () => {
  const {stepVolumeFromWheel} = await loadComponent('src/features/player/volumeWheel.ts')
  assert.equal(stepVolumeFromWheel(0.5, -120), 0.55)
  assert.equal(stepVolumeFromWheel(0.5, 1), 0.45)
  assert.equal(stepVolumeFromWheel(0.98, -1), 1)
  assert.equal(stepVolumeFromWheel(0.02, 1), 0)
  assert.equal(stepVolumeFromWheel(0.1, -1), 0.15)
  assert.equal(stepVolumeFromWheel(0.08, 1), 0.03)
  assert.equal(stepVolumeFromWheel(0.5, 0), null)
})

test('dock icon and slider adjust volume and cancel native wheel defaults', t => {
  t.after(cleanup)
  usePlayerStore.setState({volume: 0.5})
  const view = render(createElement(StrictMode, null, createElement('div', {className: 'dock-tools'}, createElement(DockVolume), createElement('button', null, 'Extension'))))
  const mute = view.getByRole('button', {name: '静音'})
  const slider = view.getByRole('slider', {name: '音量'})
  wheel(mute, -120)
  assert.equal(slider.value, '0.55')
  wheel(slider, 120)
  assert.equal(slider.value, '0.5')
  wheel(slider, 0, {prevented: false})
  wheel(slider, -120, {ctrlKey: true, prevented: false})
  wheel(view.getByRole('button', {name: 'Extension'}), -120, {prevented: false})
  assert.equal(slider.value, '0.5')
  view.unmount()
  wheel(slider, -120, {prevented: false})
})

test('mini volume button and expanded slider adjust volume and cancel native wheel defaults', t => {
  const client = new query.QueryClient()
  t.after(() => {
    cleanup()
    client.clear()
  })
  usePlayerStore.setState({volume: 0.95})
  const props = {busy: false, onRestore() {}, onFavorite() {}, favoritePending: false, onError: assert.fail}
  const view = render(createElement(query.QueryClientProvider, {client}, createElement(MiniPlayer, props)))
  const button = view.getByRole('button', {name: '音量'})
  wheel(button, -120)
  wheel(button, -120)
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  fireEvent.click(button)
  const slider = view.getByRole('slider', {name: '迷你播放器音量'})
  assert.equal(slider.value, '1')
  wheel(slider, 120)
  assert.equal(slider.value, '0.95')
  assert.ok(view.getByText('95%'))
  wheel(slider, -120, {ctrlKey: true, prevented: false})
  assert.equal(slider.value, '0.95')
})
