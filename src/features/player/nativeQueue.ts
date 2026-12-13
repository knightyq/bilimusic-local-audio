import {invoke} from '@tauri-apps/api/core'
import type {EntryQueue} from '../../domain/playbackQueue'
import {accountEpoch} from '../../services/accountScope'
import type {PlayNextEntry} from '../../domain/playNext'
import {withoutLocalThumbnail, type Track} from '../../domain/track'
import type {ResumeThreshold} from './resumePolicy'
import {sourceTrack} from '../../domain/importedPresentation'

function projectOccurrences(q: EntryQueue, origins: Record<string, string[]> = {}) {
  const rows = q.entries.filter(row => !row.hidden)
  const tracks = rows.map(row => {
    const track = row.track
      ? sourceTrack(row.track)
      : {
          id: row.queueEntryId,
          title: row.content?.title ?? '',
          durationSeconds: 0,
          source: {provider: 'queue', bvid: '', cid: 0, page: 0}
        }
    return {...track, queueId: q.queueId, queueRevision: q.revision, queueEntryId: row.queueEntryId, bindingVersion: row.bindingVersion, bindingStatus: row.status}
  })
  return {
    tracks,
    currentQueueEntryId: q.current,
    entryOrder: rows.map(row => row.queueEntryId),
    entryOrigins: Object.fromEntries(rows.map(row => [row.queueEntryId, row.track ? (origins[row.track.id] ?? ['']) : ['']])),
    playNextEntries: q.requested?.map(id => ({id, ticket: q.revision}))
  }
}

let version = 0
let notificationModeRevision = 0
export function acknowledgeNotificationMode(revision: number) {
  if (!Number.isSafeInteger(revision) || revision <= notificationModeRevision) return false
  notificationModeRevision = revision
  return true
}
const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`
export async function nativeQueueEnvelope(
  tracks: Track[],
  repeatMode: string,
  shuffled: boolean,
  threshold: ResumeThreshold,
  source?: {occurrences?: EntryQueue; offlineOnly?: boolean; collectionRef?: string; kind: string; entryOrigins?: Record<string, string[]>; entryOrder?: string[]; playNextEntries?: PlayNextEntry[]}
) {
  const epoch = accountEpoch(),
    currentVersion = ++version
  const accountSession = await invoke<string>('account_session')
  if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
  return {
    tracks: tracks.map(track => withoutLocalThumbnail(sourceTrack(track))),
    entryOrder: source?.entryOrder ?? tracks.map(t => t.id),
    entryOrigins: source?.entryOrigins ?? {},
    ...(source?.playNextEntries?.length ? {playNextEntries: source.playNextEntries} : {}),
    ...(source?.occurrences ? projectOccurrences(source.occurrences, source.entryOrigins) : {}),
    repeatMode,
    shuffled,
    autoResume: threshold !== null,
    resumeThresholdSeconds: threshold,
    collectionPlayback: Boolean(source?.collectionRef) || source?.kind === 'season',
    collectionRef: source?.collectionRef,
    ...(source?.offlineOnly ? {offlineOnly: true} : {}),
    accountSession,
    version: currentVersion,
    owner
  }
}

export async function writeNativeQueue(plugin: 'android-player' | 'ios-player' | 'ohos-player', ...args: Parameters<typeof nativeQueueEnvelope>) {
  const modeRevision = notificationModeRevision
  const envelope = await nativeQueueEnvelope(...args)
  await invoke(`plugin:${plugin}|queue`, plugin === 'android-player' ? {data: JSON.stringify({...envelope, notificationModeRevision: modeRevision})} : envelope)
  return envelope.accountSession
}
