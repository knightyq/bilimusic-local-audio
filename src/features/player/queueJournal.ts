import type {Resolved} from './queueSchedule'
import type {Occurrence} from '../../domain/playbackQueue'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {StorageValue} from 'zustand/middleware'
import {invoke} from '@tauri-apps/api/core'
import {legacyQueue, readyTracks, type QueueDraft, type EntryQueue} from '../../domain/playbackQueue'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {packQueueBase} from '../../domain/contentVisibility'

type Draft = QueueDraft & {progressSeconds?: number; durationSeconds?: number; queueReversed?: boolean; queueSource?: unknown; queueOrigins?: unknown; shuffleState?: unknown; offlineQueue?: boolean}
type Stored = EntryQueue & Pick<Draft, 'queueReversed' | 'queueSource' | 'queueOrigins'>
type Checkpoint = Pick<Draft, 'progressSeconds' | 'durationSeconds' | 'shuffleState'> & {current?: string; detached?: Track}
type Result = {session: string; stamp?: string; document?: Stored; checkpoint?: Checkpoint; legacy?: StorageValue<Draft>}
type Transport = <T>(command: string, args?: Record<string, unknown>) => Promise<T>
type Loaded = {queue: Track[]; base?: Track[]; model: EntryQueue}

export class QueueIndex {
  private last?: Loaded
  read(state: Draft) {
    if (state.occurrences) return state.occurrences
    const last = this.last
    if (last && last.queue === state.queue && last.base === state.queueBase && last.model.entries.length === (state.queueBase ?? state.queue).length && (!state.queueId || last.model.queueId === state.queueId)) return last.model
    const model = legacyQueue(state, last?.model)
    this.remember(state, model)
    return model
  }
  remember(state: Draft, model: EntryQueue) {
    this.last = {queue: state.queue, base: state.queueBase, model}
  }
}
export const playbackIndex = new QueueIndex()

// Persist media identities only. A resolver can recreate transient URLs and
// page/session capabilities, which must never survive a process restart.
function durable(_key: string, value: unknown) {
  if (['password', 'cookie', 'token', 'authorization', 'accountSession', 'trackRef', 'viewHandle', 'playUrl', 'audioUrl', 'mediaUrl', 'artwork', 'artworkUrls'].includes(_key)) return undefined
  if (_key === 'coverUrl' && typeof value === 'string') return /^https?:\/\//.test(value) ? value.split(/[?#]/, 1)[0] : undefined
  if (_key === 'playback' && (value as {kind?: string} | undefined)?.kind === 'track') return undefined
  if (_key === 'status' && value === 'resolving') return 'pending'
  return value
}
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value, durable)) as T
function documentFor(state: Draft, model: EntryQueue): Stored {
  const {queueOrigins, queueReversed, queueSource} = state
  return clean({...model, queueOrigins, queueReversed, queueSource})
}
function tick(state: Draft, model: EntryQueue): Checkpoint {
  const {progressSeconds, durationSeconds, shuffleState} = state
  const current = model.managed ? model.current : model.entries.find(row => row.track?.id === state.current?.id)?.queueEntryId
  return clean({progressSeconds, durationSeconds, shuffleState, current, detached: (!current && state.current) || undefined})
}
function applyDocument(doc: Stored, checkpoint: Checkpoint): Draft {
  const {queueOrigins, queueReversed, queueSource, ...rest} = doc
  const {current, detached, ...progress} = checkpoint
  const queueBase = doc.entries.flatMap(r => (r.track ? [r.track] : []))
  const queue = readyTracks(doc)
  const active = doc.entries.find(row => row.queueEntryId === current)?.track ?? detached ?? null
  const occurrences = {...rest, current}
  return {...progress, current: active, queueId: doc.queueId, queueOrigins, queueReversed, queueSource, queue, queueBase, occurrences: doc.managed ? occurrences : undefined}
}
function preferenceState(state: Draft) {
  const {queueId, queue, current, queueOrder, hiddenQueueTracks, currentIndex, queueBase, occurrences, queueOrigins, queueSource, queueReversed, progressSeconds, durationSeconds, shuffleState, offlineQueue, ...prefs} = state
  return prefs
}
function safePreferences(key: string, state: Draft, version?: number) {
  if (Reflect.get(globalThis, 'biliMusicQueueRecoveryReady') === true) return
  const raw = JSON.stringify({state: preferenceState(state), version})
  if (localStorage.getItem(key) !== raw) localStorage.setItem(key, raw)
}

// Only the main window owns persistence. Writes are serialized within the
// session and compare the previous transaction stamp under the SQLite lock.
export class QueueJournal {
  private session?: string
  private stamp?: string
  private written?: EntryQueue
  private chain: Promise<void> = Promise.resolve()
  private generation = 0
  private ready = false
  private epoch = -1
  private edited?: StorageValue<Draft>
  constructor(
    private readonly transport: Transport = invoke,
    private readonly index = playbackIndex
  ) {}
  suspend() {
    this.generation++
    this.ready = false
    this.session = undefined
    this.stamp = undefined
    this.written = undefined
    this.edited = undefined
  }
  async read(key: string, legacy: StorageValue<Draft> | null) {
    this.suspend()
    const gen = this.generation
    this.epoch = accountEpoch()
    await this.chain
    const result = await this.transport<Result>('playback_queue_read')
    if (gen !== this.generation || this.epoch !== accountEpoch()) return null
    this.session = result.session
    this.stamp = result.stamp
    const old = legacy?.state
    let saved: StorageValue<Draft> | null = null
    if (result.document && result.checkpoint) {
      const state = {...(old && preferenceState(old)), ...applyDocument(result.document, result.checkpoint)}
      this.written = state.occurrences ?? {...result.document, current: result.checkpoint.current}
      this.index.remember(state, this.written)
      saved = {state, version: legacy?.version ?? 2}
    } else if (this.epoch === 0 && old && Array.isArray(old.queue)) {
      const model = legacyQueue(old)
      const document = documentFor(old, model)
      const checkpoint = tick(old, model)
      const stamp = await this.transport<string>('playback_queue_commit', {session: result.session, change: {expected: null, document, checkpoint, legacy: clean(legacy)}})
      if (gen !== this.generation || this.epoch !== accountEpoch()) return null
      this.stamp = stamp
      const state = {...preferenceState(old), ...applyDocument(document, checkpoint)}
      this.written = state.occurrences ?? model
      this.index.remember(state, model)
      saved = {state, version: legacy?.version}
    } else if (old) {
      saved = {state: {...preferenceState(old), current: null, queue: []}, version: legacy?.version}
    }
    this.ready = true
    if (old) safePreferences(key, old, legacy?.version)
    const pending = this.edited
    if (pending) {
      this.edited = undefined
      this.write(key, pending)
      return null
    }
    return saved
  }
  write(key: string, saved: StorageValue<Draft>) {
    if (this.epoch !== accountEpoch()) return
    if (!this.ready) {
      if (saved.state.queue.length || saved.state.current || saved.state.occurrences) this.edited = saved
      return
    }
    const {state, version} = saved
    const {session, generation} = this
    const model = this.index.read(state)
    const checkpoint = tick(state, model)
    this.chain = this.chain
      .then(async () => {
        if (generation !== this.generation || !session) return
        const change = {expected: this.stamp, checkpoint, document: this.written === model ? undefined : documentFor(state, model)}
        const stamp = await this.transport<string>('playback_queue_commit', {session, change})
        if (generation !== this.generation) return
        this.stamp = stamp
        this.written = model
        if (this.epoch === accountEpoch()) safePreferences(key, state, version)
        return undefined
      })
      .catch((error: unknown) => {
        console.warn('BiliMusic: 保存播放队列失败', error)
      })
  }
  async backgroundBindings(queueId: string) {
    const {generation, session} = this
    if (!session) return
    await this.settled()
    const result = await this.transport<Result>('playback_queue_read', {})
    if (generation !== this.generation || this.epoch !== accountEpoch() || result.session !== session || result.document?.queueId !== queueId) return
    return result.document
  }
  async resolve(queue: EntryQueue, row: Occurrence, signal: AbortSignal, prefetch: boolean) {
    const {generation, session} = this
    await this.settled()
    if (!session || generation !== this.generation || signal.aborted || this.epoch !== accountEpoch() || this.written?.queueId !== queue.queueId) return
    const ticket = requireRandomUuid()
    const target = {session, queueId: queue.queueId, entryId: row.queueEntryId, bindingVersion: row.bindingVersion, prefetch}
    const cancel = () => void this.transport('playback_queue_cancel', {ticket}).catch(() => undefined)
    signal.addEventListener('abort', cancel, {once: true})
    try {
      const result = await this.transport<Resolved>('playback_queue_resolve', {ticket, target})
      if (generation === this.generation && !signal.aborted && this.epoch === accountEpoch()) return result
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  async settled() {
    await this.chain
  }
}

export async function restoreLegacyPlayer(key: string, original = false, transport: Transport = invoke) {
  const {session, document, checkpoint, legacy} = await transport<Result>('playback_queue_read', {backup: original})
  let saved = legacy
  if (!original && document && checkpoint) {
    const {queueBase, occurrences, queueId, ...state} = applyDocument(document, checkpoint)
    state.currentIndex = document.entries.filter(row => row.track && !row.hidden).findIndex(row => row.queueEntryId === checkpoint.current)
    const prefs = JSON.parse(localStorage.getItem(key) ?? '{}') as {state?: Draft}
    saved = {version: 2, state: {...(prefs.state && preferenceState(prefs.state)), ...state, ...packQueueBase(state.queue, queueBase ?? state.queue)}}
  }
  if (!saved || session !== (await transport<string>('account_session'))) return false
  localStorage.setItem(key, JSON.stringify(saved))
  Reflect.set(globalThis, 'biliMusicQueueRecoveryReady', true)
  return true
}
