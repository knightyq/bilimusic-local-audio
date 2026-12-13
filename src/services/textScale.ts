import {create} from 'zustand'
import {parseTextScale, TEXT_SCALE_DEFAULT, TEXT_SCALE_KEY} from '../domain/textScale'

export const useTextScaleStore = create<{percent: number}>(() => ({percent: TEXT_SCALE_DEFAULT}))

function applyTextScale(percent: number) {
  document.documentElement.style.setProperty('--text-scale', String(percent / 100))
  if (useTextScaleStore.getState().percent !== percent) {
    useTextScaleStore.setState({percent})
    window.dispatchEvent(new Event('bilimusic-text-scale'))
  }
}

function readTextScale() {
  try {
    return parseTextScale(localStorage.getItem(TEXT_SCALE_KEY))
  } catch {
    return TEXT_SCALE_DEFAULT
  }
}

export function setTextScale(percent: number) {
  applyTextScale(percent)
  try {
    localStorage.setItem(TEXT_SCALE_KEY, String(percent))
  } catch {
    // The live setting still works when storage is blocked.
  }
}

export function installTextScale() {
  applyTextScale(readTextScale())
  function onStorage(event: StorageEvent) {
    if (event.storageArea !== localStorage) return
    if (event.key === TEXT_SCALE_KEY || event.key === null) applyTextScale(readTextScale())
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
