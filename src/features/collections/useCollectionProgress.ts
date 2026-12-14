import {useQuery} from '@tanstack/react-query'
import {useEffect, useRef} from 'react'
import {readCollectionProgress, type CollectionProgress} from '../../services/collections'
import {accountQueryKey} from '../../services/queryKeys'
import {isCurrentCollectionResume, type CollectionResumeRequest} from './creatorContinuation'
import {useCollectionProgressUpdates} from '../player/useCollectionProgressUpdates'

export function useCollectionProgress(reference: string, enabled = true) {
  const query = useQuery({
    queryKey: accountQueryKey('collection-progress', reference),
    queryFn: () => readCollectionProgress(reference),
    enabled,
    staleTime: 0
  })
  useCollectionProgressUpdates(reference, enabled, query.refetch)
  return query
}

const consumed = new WeakSet<CollectionResumeRequest>()
export function useCollectionResumeRequest(request: CollectionResumeRequest | undefined, ready: boolean, attempt: (checkpoint: CollectionProgress) => void | Promise<void>) {
  const run = useRef(attempt)
  run.current = attempt
  useEffect(() => {
    if (!request || !ready) return
    let active = true
    queueMicrotask(() => {
      if (!active || consumed.has(request) || !isCurrentCollectionResume(request)) return
      consumed.add(request)
      void run.current(request.checkpoint)
    })
    return () => {
      active = false
    }
  }, [request, ready])
}
