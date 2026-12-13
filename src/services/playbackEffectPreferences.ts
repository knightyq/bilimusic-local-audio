import {useSyncExternalStore} from 'react'

export type CoverEffect = 'square' | 'record' | 'rhythm'
export type BackgroundEffect = 'default' | 'glow'

const coverKey = 'playback-cover-effect'
const backgroundKey = 'playback-background-effect'
const changeEvent = 'bilimusic-playback-effect'

// Keep the previous Android fix appearance until the listener picks a style.
export function readCoverEffect(): CoverEffect {
  const value = localStorage.getItem(coverKey)
  return value === 'square' || value === 'record' ? value : 'rhythm'
}

export function readBackgroundEffect(): BackgroundEffect {
  return localStorage.getItem(backgroundKey) === 'glow' ? 'glow' : 'default'
}

function storeEffect(key: string, value: string) {
  localStorage.setItem(key, value)
  window.dispatchEvent(new Event(changeEvent))
}

export function setCoverEffect(effect: CoverEffect) {
  storeEffect(coverKey, effect)
}

export function setBackgroundEffect(effect: BackgroundEffect) {
  storeEffect(backgroundKey, effect)
}

function subscribe(listener: () => void) {
  window.addEventListener(changeEvent, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(changeEvent, listener)
    window.removeEventListener('storage', listener)
  }
}

export function useCoverEffect() {
  return useSyncExternalStore<CoverEffect>(subscribe, readCoverEffect, () => 'rhythm')
}

export function useBackgroundEffect() {
  return useSyncExternalStore<BackgroundEffect>(subscribe, readBackgroundEffect, () => 'default')
}
