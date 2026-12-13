import {invoke} from '@tauri-apps/api/core'
import {isAndroid} from './platform'

export type WidgetDensity = 'compact' | 'standard' | 'roomy'

/** Native encode of the three tiers, matching the android-player control action. */
const LEVELS: readonly WidgetDensity[] = ['compact', 'standard', 'roomy']

/**
 * The home-screen widget's density is a native choice: the Android plugin picks the layout at bind
 * time, so the value lives in its preferences rather than in the web store.
 */
export async function readWidgetDensity(): Promise<WidgetDensity> {
  if (!isAndroid) return 'compact'
  const result = await invoke<{density?: string} | null>('plugin:android-player|control', {action: 'widgetDensityQuery'})
  const value = result?.density
  return LEVELS.includes(value as WidgetDensity) ? (value as WidgetDensity) : 'compact'
}

export async function setWidgetDensity(density: WidgetDensity): Promise<void> {
  if (!isAndroid) return
  await invoke('plugin:android-player|control', {action: 'widgetDensity', value: LEVELS.indexOf(density)})
}
