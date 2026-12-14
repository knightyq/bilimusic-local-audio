import {listen} from '@tauri-apps/api/event'
import {useEffect} from 'react'

export function useCollectionProgressUpdates(reference: string, enabled: boolean, refetch: () => unknown) {
  useEffect(() => {
    if (!enabled) return
    const seasonPrefix = reference.startsWith('up:') ? `season:${reference.slice(3)}:` : undefined
    const subscription = listen<string>('collection-progress-changed', ({payload}) => {
      if (payload === reference || (seasonPrefix && payload.startsWith(seasonPrefix))) void refetch()
    }).catch(() => undefined)
    return () => {
      void subscription.then(stop => stop?.())
    }
  }, [enabled, reference, refetch])
}
