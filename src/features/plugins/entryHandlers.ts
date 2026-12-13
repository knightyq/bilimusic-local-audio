import {type PluginSession, type Call, requireAction, failure, integer, record, string, list} from './context'
import {prepareSource} from './sourceQueue'
import type {createContentRegistry} from './contentProviders'
import type {Snapshot} from './content'
import {usePlayerStore, entryPlayer, playbackIntent} from '../player/playerStore'
import {playbackIndex} from '../player/queueJournal'
import {rowLabel, visibleRows} from '../player/entryPlayer'
import {queueToken, type EntryQueue, type Occurrence} from '../../domain/playbackQueue'
import {musicHandlers, queueRevision, trackInfo, materialize, type Handler} from './music'

type Registry = ReturnType<typeof createContentRegistry>
function position(session: PluginSession, q: EntryQueue) {
  const token = queueToken(q)
  return {queueId: q.queueId, revision: session.handle('queueRevision', token, token), ...(q.current && {current: q.current})}
}
function model() {
  const state = usePlayerStore.getState()
  const q = playbackIndex.read(state)
  if (state.occurrences) return q
  return {...q, current: q.entries.find(r => r.track?.id === state.current?.id)?.queueEntryId}
}
function entry(session: PluginSession, row: Occurrence, i: number) {
  const t = row.track
  const item = row.content
  const artists = item?.artists ?? (t?.artist ? [t.artist] : undefined)
  const album = item?.album ?? t?.album
  const durationMs = item?.durationMs ?? (t ? Math.round(t.durationSeconds * 1000) : undefined)
  const display = {
    queueEntryId: row.queueEntryId,
    sourceEntryId: row.sourceEntryId,
    title: rowLabel(row, i),
    ...(artists && {artists}),
    ...(album && {album}),
    ...(durationMs !== undefined && {durationMs}),
    bindingVersion: row.bindingVersion,
    status: row.status
  }
  return t ? {...display, track: trackInfo(session, t).ref} : display
}
function read(session: PluginSession, call: Call) {
  session.grant('player.read')
  const q = model()
  const rows = visibleRows(q)
  const cursor = call.args[0] ? session.read<{revision: string; offset: number}>('entryCursor', call.args[0]) : undefined
  if (cursor && cursor.revision !== queueToken(q)) failure('conflict', '队列已更新')
  const start = cursor?.offset ?? 0
  const end = start + 50
  const next = end < rows.length ? session.handle('entryCursor', {revision: queueToken(q), offset: end}, queueToken(q) + '/' + end) : undefined
  const items = rows.slice(start, end).map((row, i) => entry(session, row, start + i))
  return {...position(session, q), items, ...(next && {next})}
}
async function prepare(registry: Registry, session: PluginSession, snapshot: string | Snapshot, key: string | undefined, signal: AbortSignal) {
  const owner = registry.forPlugin(session.manifest.id)
  const directory = typeof snapshot === 'string' ? owner.open({directory: snapshot}) : owner.directories.get(snapshot.query)
  if (!directory) failure('stale_context', '列表已更新')
  const shown = typeof snapshot === 'string' ? await directory.ensure() : snapshot
  session.check()
  const selected = key ?? shown.ids[0]
  if (!selected || (!shown.order && !shown.items.has(selected)) || shown !== directory.current) failure('stale_context', '列表已更新')
  const result = await prepareSource(owner, directory, shown, selected, signal, (input, cancel) => materialize(session, input, cancel))
  result.adapter.read = ref => session.read('track', ref)
  session.check()
  if (signal.aborted || owner.signal.aborted) failure('cancelled', '操作已取消')
  return result
}
function placement(raw: unknown) {
  return raw === 'next' || raw === 'last' ? raw : integer(raw)
}
function checkRevision(session: PluginSession, input: Record<string, unknown>) {
  if (session.read('queueRevision', input.revision) !== queueRevision()) failure('conflict', '队列已更新')
}

async function edit(registry: Registry, session: PluginSession, call: Call) {
  requireAction(call)
  const input = record(call.args[0])
  const change = record(input.edit)
  session.allow('player.queue.write', 'actions', change.kind)
  checkRevision(session, input)
  if (change.kind === 'addList') {
    const result = await prepare(registry, session, string(change.snapshot), undefined, call.signal)
    requireAction(call)
    checkRevision(session, input)
    checkContent(session, result.queue.entries)
    const q = model()
    entryPlayer.edit(q, queueToken(q), {kind: 'insert', rows: result.queue.entries, sources: result.queue.sources, where: placement(change.where)}, result)
  } else if (change.kind === 'moveEntry' || change.kind === 'removeEntries') {
    const q = model()
    const shown = new Set(visibleRows(q).map(row => row.queueEntryId))
    const ids = change.kind === 'moveEntry' ? [string(change.queueEntryId)] : list(change.entryIds, 2000).map(key => string(key))
    if (!ids.length || ids.some(id => !shown.has(id)) || new Set(ids).size !== ids.length) failure('invalid_argument', '队列项已失效')
    entryPlayer.edit(q, queueToken(q), change.kind === 'moveEntry' ? {kind: 'move', id: ids[0], where: placement(change.where)} : {kind: 'remove', ids})
  } else return musicHandlers['player.editQueue'](session, call)
  return position(session, model()).revision
}
function checkContent(session: PluginSession, entries: Occurrence[]) {
  if (entries.some(({content}) => content?.playback && content.playback.kind !== 'track')) {
    session.allow('catalog.search', 'providers', 'bilibili')
    session.allow('catalog.search', 'kinds', 'video')
  }
}
export function entryHandlers(registry: Registry): Record<string, Handler> {
  let operation = 0
  async function start(session: PluginSession, snapshot: string | Snapshot, id: string, title: string, signal: AbortSignal) {
    session.allow('player.control', 'actions', 'play')
    const action = ++operation
    const intent = playbackIntent()
    const result = await prepare(registry, session, snapshot, id, signal)
    if (intent !== playbackIntent() || operation !== action || signal.aborted) failure('cancelled', '队列已更新')
    const {queue, adapter} = result
    session.allow('player.control', 'actions', 'play')
    checkContent(session, queue.entries)
    entryPlayer.install(queue, title, result.id, adapter)
    void entryPlayer.select(queue.current!)
    return position(session, model())
  }
  registry.actions.play = async (session, snapshot, id, title) => {
    await start(session, snapshot, id, title, session.signal)
  }
  registry.actions.select = (session, snapshot, id, track) => {
    const q = entryPlayer.queue
    const owner = registry.forPlugin(session.manifest.id)
    const directory = owner.directories.get(snapshot.query)
    if (!q || !directory || snapshot !== directory.current) return
    const candidates = q.entries.filter(row => {
      const source = row.sourceId && q.sources[row.sourceId]
      return source && row.sourceEntryId === id && source.plugin === owner.plugin && source.digest === owner.digest && source.listRevision === snapshot.revision && source.query.directory === directory.query.directory
    })
    const row = candidates.find(r => r.queueEntryId === q.current) ?? candidates[0]
    if (row) entryPlayer.rebind(q.queueId, row.queueEntryId, track)
  }
  return {
    'player.playList': (session, call) => {
      requireAction(call)
      const input = record(call.args[0])
      return start(session, string(input.snapshot), string(input.sourceEntryId), session.manifest.contributes?.providers?.find(item => item.contract === 'bilimusic.content.browse')?.title ?? session.manifest.id, call.signal)
    },
    'player.getQueueEntries': read,
    'player.editQueue': (session, call) => edit(registry, session, call)
  }
}
