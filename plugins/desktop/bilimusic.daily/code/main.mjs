import {dailyDirectory} from './directory.mjs'
import {PluginError} from '@bilimusic/plugin-sdk'
import {coverThumbnailUrl, identity, mergeBindings, parseSongs, recommendationDay, recommendationDays} from './daily.mjs'

const VIEW = 'daily'
const MAX_BINDINGS = 500
const MAX_PLAYLIST_ENRICHMENTS = 199
const PAUSE = 300
const MATCH_RETRY = 60_000
const EVIDENCE_WAIT = 1_500
const HISTORY = 'daily-history-v1'
const PREFERENCE = 'source-selection-v1'

export function activate(sdk) {
  const connections = new Map()
  const windows = new Map()
  const refreshing = new Map()
  const verifiedDaily = new Set()
  const restoredEvidence = new Map()
  const evidenceRetryAt = new Map()
  let nextRefreshAt = 0
  let preferenceTime = 0

  const directory=dailyDirectory(sdk,{
    sources,load,
    release(key){windows.get(key)?.abort.abort();windows.delete(key)},
    connect:connectSource,
    manage:()=>sdk.views.open(VIEW)
  })
  sdk.commands.bind('open',directory.open)
  sdk.views.on('slotVisibilityChanged', ({value}) => {
    if (value.id !== VIEW || !value.visible) return
    const [, month, day] = recommendationDay().split('-')
    return sdk.views.publishSlot(VIEW, {title: '每日推荐', description: '网易云音乐', label: `${month}/${day}`, action: {command: 'open'}})
  })
  sdk.views.on('closed', ({value}) => {
    if (value.id === VIEW) {
      const current = windows.get(value.instance)
      if (current) {
        closeReplacement(current)
        current.abort.abort()
      }
      windows.delete(value.instance)
    }
  })

  async function sources() {
    const rows = await sdk.accounts.list('netease')
    const choices = []
    for (const connection of rows) {
      const {ref, label, state} = connection
      const stored = (await sdk.storage.get([PREFERENCE], opts(ref)))[0]?.value
      if (stored?.removed) continue
      let chosen = Number(stored?.selectedAt) || 0
      if (!stored) {
        const legacy = await sdk.accounts.request({route: 'netease.legacy-daily', connection: ref, query: {day: recommendationDay(), selectionOnly: true}}).catch(() => null)
        if (legacy?.data?.selected) chosen = 1
      }
      choices.push({ref, label: stored?.label || label, state, chosen, connection})
    }
    connections.clear()
    for (const item of choices) connections.set(item.ref, item.connection)
    const preferred = choices.reduce((best, item) => item.chosen > (best?.chosen ?? 0) ? item : best, undefined)
    preferenceTime = Math.max(preferenceTime, preferred?.chosen ?? 0)
    return choices.map(({ref, label, state}) => ({ref, label, state, ...(ref === preferred?.ref && {preferred: true})}))
  }

  async function select(connection) {
    if (!connections.has(connection)) throw new PluginError('stale_context', '账号连接已失效。')
    preferenceTime = Math.max(Date.now(), preferenceTime + 1)
    await changeSource(connection, {selectedAt: preferenceTime})
  }

  async function changeSource(connection, change, clear = false) {
    const partition = opts(connection)
    for (let attempt = 0; attempt < 2; attempt++) {
      const rows = await sdk.storage.get(clear ? [PREFERENCE, 'daily', 'manual-and-recent', HISTORY] : [PREFERENCE], partition)
      const old = rows.find(row => row.key === PREFERENCE)
      if (old?.value?.removed && change.removed !== false) throw new PluginError('stale_context', '推荐账号已移除，请重新登录。')
      const expected = Object.fromEntries(rows.map(row => [row.key, row.revision]))
      expected[PREFERENCE] = old?.revision ?? null
      if (clear) for (const key of ['daily', 'manual-and-recent', HISTORY]) expected[key] ??= null
      try {
        await sdk.storage.commit({...partition, expected, set: {[PREFERENCE]: {...old?.value, ...change}, ...(clear && {[HISTORY]: []})}, ...(clear && {delete: ['daily', 'manual-and-recent']})})
        return
      } catch (error) { if (error?.code !== 'conflict' || attempt === 1) throw error }
    }
  }

  async function manageSource(input) {
    const {connection, action} = input
    if (!connections.has(connection)) throw new PluginError('stale_context', '账号连接已失效。')
    if (action === 'rename') {
      const label = typeof input.label === 'string' ? input.label.trim() : ''
      if (label.length > 40 || [...label].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) throw new PluginError('invalid_argument', '名称最多 40 个字。')
      await changeSource(connection, {label})
    } else if (action === 'clear' || action === 'remove') {
      for (const [window, current] of windows) if (current.connection === connection) {
        closeReplacement(current)
        current.abort.abort()
        windows.delete(window)
      }
      await changeSource(connection, action === 'remove' ? {label: '', selectedAt: 0, removed: true} : {}, true)
    } else throw new PluginError('invalid_argument', '请选择推荐账号操作。')
    return sources()
  }

  function state(window) {
    if (!windows.has(window)) windows.set(window, {abort: new AbortController(), tracks: new Map(), attempted: new Set()})
    return windows.get(window)
  }

  function selected(window) {
    const current = state(window)
    if (!current.connection || !connections.has(current.connection)) throw new Error('先选择网易云账号')
    return current
  }

  function opts(connection) { return {partition: {connection}} }

  async function migrateSnapshots(connection, day, signal) {
    const partition = opts(connection)
    const rows = await sdk.storage.get(['daily', 'manual-and-recent', HISTORY], partition, {signal})
    const [existing, mapping, history] = ['daily', 'manual-and-recent', HISTORY].map(key => rows.find(row => row.key === key))
    if (history) return {existing, mapping, history}
    const binding = Object.assign(Object.create(null), mapping?.value)
    const snapshots = []
    for (const date of recommendationDays(day).reverse()) {
      const {data} = await sdk.accounts.request({route: 'netease.legacy-daily', connection, query: {day: date}}, {signal})
      signal.throwIfAborted()
      if (data?.day === date && Array.isArray(data.songs)) snapshots.push(data)
    }
    for (const snapshot of snapshots) for (const song of snapshot.songs) {
      if (!song.bvid || mapping?.value?.[song.id]) continue
      const mode = song.matchMode ?? 'automatic'
      if (mode !== 'manual' && binding[song.id]?.matchMode === 'manual') continue
      binding[song.id] = {bvid: song.bvid, cid: song.cid ?? null, matchMode: mode, at: snapshot.fetchedAt ?? Date.parse(snapshot.day)}
    }
    const last = existing?.value ?? snapshots.at(-1)
    await sdk.storage.commit({...partition, set: {
      [HISTORY]: snapshots.filter(item => item.day !== last?.day),
      ...(!existing && last && {daily: last}),
      ...(Object.keys(binding).length && {'manual-and-recent': boundedBindings(binding)})
    }, expected: {daily: existing?.revision ?? null, 'manual-and-recent': mapping?.revision ?? null, [HISTORY]: null}}, {signal})
    const migrated = await sdk.storage.get(['daily', 'manual-and-recent', HISTORY], partition, {signal})
    const [newDaily, newMapping, newHistory] = ['daily', 'manual-and-recent', HISTORY].map(key => migrated.find(row => row.key === key))
    return {existing: newDaily, mapping: newMapping, history: newHistory}
  }

  function boundedBindings(bindings) {
    const sorted = Object.entries(bindings).sort(([, a], [, b]) => Number(b.matchMode === 'manual') - Number(a.matchMode === 'manual') || b.at - a.at)
    return Object.fromEntries(sorted.slice(0, MAX_BINDINGS))
  }

  function applySnapshot(current, songs, binding, day, status) {
    current.songs = mergeBindings(songs, binding)
    current.snapshotDay = day
    return {items: current.songs, day, status}
  }

  function providerDaily(connection, day) {
    const key = connection + ':' + day
    if (!refreshing.has(key)) {
      const request = sdk.accounts.request({route: 'netease.daily-songs', connection}).then(result => {
        const songs = parseSongs(result.data)
        verifiedDaily.add(key)
        return songs
      }).finally(() => refreshing.delete(key))
      refreshing.set(key, request)
    }
    return refreshing.get(key)
  }

  async function load(window, connection, force = false, confirmEmpty = false) {
    if (!connections.has(connection)) throw new Error('账号连接已失效')
    const current = state(window)
    closeReplacement(current)
    if (current.connection !== connection) {
      current.abort.abort()
      current.abort = new AbortController()
      current.tracks.clear()
      current.attempted.clear()
      current.retryMatchAt = 0
    }
    current.connection = connection
    const signal = current.abort.signal
    const day = recommendationDay()
    const partition = opts(connection)
    const {existing, mapping} = await migrateSnapshots(connection, day, signal).catch(async () => {
      signal.throwIfAborted()
      const rows = await sdk.storage.get(['daily', 'manual-and-recent'], partition, {signal})
      return {existing: rows.find(row => row.key === 'daily'), mapping: rows.find(row => row.key === 'manual-and-recent')}
    })
    const snapshot = existing?.value
    const binding = mapping?.value ?? {}
    signal.throwIfAborted()
    if (!force && snapshot?.day === day) return applySnapshot(current, snapshot.songs, binding, day, 'ready')

    try {
      const key = connection + ':' + day
      if (Date.now() < nextRefreshAt && !confirmEmpty && !refreshing.has(key)) throw Object.assign(new Error('刷新受限'), {code: 'rate_limited'})
      const items = await providerDaily(connection, day)
      signal.throwIfAborted()
      if (!items.length && !confirmEmpty) {
        return {...applySnapshot(current, snapshot?.songs ?? [], binding, snapshot?.day ?? day, 'confirm_empty'), day}
      }
      const fresh = {day, fetchedAt: Date.now(), songs: items}
      const latest = await sdk.storage.get(['daily', HISTORY, 'manual-and-recent'], partition, {signal})
      const base = latest.find(row => row.key === 'daily')
      const history = latest.find(row => row.key === HISTORY)
      if ((base?.value?.fetchedAt ?? 0) > fresh.fetchedAt) throw Object.assign(new Error('旧刷新请求'), {code: 'conflict'})
      const preserveDays = new Set(recommendationDays(day).slice(1))
      const archive = new Map(history?.value.filter(item => preserveDays.has(item.day)).map(item => [item.day, item]) ?? [])
      if (base && preserveDays.has(base.value.day)) archive.set(base.value.day, base.value)
      await sdk.storage.commit({...partition, set: {daily: fresh, ...(history && {[HISTORY]: [...archive.values()]})}, expected: {daily: base?.revision ?? null, ...(history && {[HISTORY]: history.revision})}}, {signal})
      signal.throwIfAborted()
      current.attempted.clear()
      return applySnapshot(current, items, latest.find(row => row.key === 'manual-and-recent')?.value ?? binding, day, items.length ? 'ready' : 'empty')
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'rate_limited') nextRefreshAt = Date.now() + 60_000
      const songs = snapshot?.songs ?? []
      return applySnapshot(current, songs, binding, snapshot?.day ?? day, songs.length ? 'stale' : error?.code ?? 'error')
    }
  }

  async function persist(current, song, track, mode, signal = current.abort.signal) {
    const partition = opts(current.connection)
    for (let attempt = 0; attempt < 2; attempt++) {
      const base = (await sdk.storage.get(['manual-and-recent'], partition, {signal}))[0]
      const map = Object.assign(Object.create(null), base?.value)
      if (mode === 'automatic' && map[song.id]?.matchMode === 'manual') return false
      map[song.id] = {bvid: track.source.videoId, cid: Number(track.source.partId) || null, matchMode: mode, at: Date.now()}
      try {
        await sdk.storage.commit({...partition, set: {'manual-and-recent': boundedBindings(map)}, expected: {'manual-and-recent': base?.revision ?? null}}, {signal})
        signal.throwIfAborted()
        current.tracks.set(song.id, track)
        Object.assign(song, map[song.id])
        return true
      } catch (error) { if (error?.code !== 'conflict' || attempt === 1) throw error }
    }
  }

  function findSong(current, id) {
    const song = current.songs?.find(song => song.id === id)
    if (!song) throw new Error('歌曲已失效')
    return song
  }

  function closeReplacement(current) {
    current.replacement?.abort.abort()
    current.replacement = undefined
  }

  function activeReplacement(current, input) {
    const search = current.replacement
    if (!search || search.id !== input.id || search.operation !== input.operation) {
      throw new PluginError('stale_context', '搜索结果已失效，请重新搜索。')
    }
    return search
  }

  async function resolveBinding(current, song, options) {
    const existing = current.tracks.get(song.id)
    if (existing && existing.source.videoId === song.bvid && String(existing.source.partId) === String(song.cid || existing.source.partId)) return existing
    if (!song.bvid) return
    const result = await sdk.catalog.resolve({source: {provider: 'bilibili', videoId: song.bvid, ...(song.cid ? {partId: String(song.cid)} : {})}}, options)
    options.signal.throwIfAborted()
    const track = result.tracks[0]
    if (!track) return
    current.tracks.set(song.id, track)
    return track
  }

  async function trackFor(current, song) {
    const options = {signal: current.abort.signal}
    const bound = await resolveBinding(current, song, options)
    if (bound || song.matchMode === 'manual') return bound
    const match = await sdk.catalog.matchExternal(identity(song), {origin: {provider: 'netease', recordId: song.id, connection: current.connection}}, options)
    options.signal.throwIfAborted()
    if (match.decision !== 'matched' || !match.chosen) return null
    const track = match.candidates.find(item => item.track.ref === match.chosen)?.track
    return track && await persist(current, song, track, 'automatic') ? track : null
  }

  async function tracksFor(current, id) {
    if (id) {
      const song = findSong(current, id)
      const track = await trackFor(current, song)
      return track ? [{track, song}] : []
    }
    const options = {signal: current.abort.signal}
    const result = []
    const references = new Set()
    const sources = new Set()
    for (const song of current.songs ?? []) {
      if (!song.bvid && !current.tracks.has(song.id)) continue
      if (song.cid && sources.has(`${song.bvid}:${song.cid}`)) continue
      const track = await resolveBinding(current, song, options).catch(error => {
        if (error?.code === 'not_found') return undefined
        throw error
      })
      if (!track || references.has(track.ref) || sources.has(trackSource(track))) continue
      references.add(track.ref)
      sources.add(trackSource(track))
      result.push({track, song})
    }
    return result
  }

  function trackSource(track) {
    return `${track.source.videoId}:${track.source.partId ?? ''}`
  }

  async function playDaily(current, id) {
    const {signal} = current.abort
    const snapshot = current.songs
    const {protocols}=await sdk.host.getInfo({signal})
    signal.throwIfAborted()
    if(current.songs!==snapshot)throw new PluginError('stale_context','推荐列表已更新，请重新选择。')
    if(protocols?.['player.queue-entries']===1)return directory.play(snapshot,id,signal)
    const [selection] = id ? await tracksFor(current, id) : []
    if (id && !selection) return 0
    const entries = await tracksFor(current)
    const startAt = selection && entries.findIndex(({track}) =>
      track.ref === selection.track.ref || trackSource(track) === trackSource(selection.track)
    )
    if (startAt === -1 || !entries.length) return 0
    // Keep the clicked recommendation's evidence if multiple songs resolved to the same video part.
    if (selection) entries[startAt] = selection
    const enrich = await enrichment(current, entries, signal)
    signal.throwIfAborted()
    if (current.songs !== snapshot || entries.some(({song, track}) => current.tracks.get(song.id) !== track)) {
      throw new PluginError('stale_context', '推荐列表已更新，请重新选择。')
    }
    await sdk.player.run({kind: 'play', tracks: entries.map(({track}) => track.ref), ...(selection && {startAt}), enrich}, {signal})
    return entries.length
  }

  async function matchNext(current) {
    if (Date.now() < (current.retryMatchAt ?? 0)) return {more: true, retryAt: current.retryMatchAt}
    const song = current.songs?.find(song => !song.bvid && !current.attempted.has(song.id))
    if (!song) return {more: false}
    const signal = current.abort.signal
    current.attempted.add(song.id)
    try {
      const track = await trackFor(current, song)
      signal.throwIfAborted()
      return {more: true, id: song.id, title: track?.title ?? song.title, matched: Boolean(track)}
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'rate_limited') {
        current.attempted.delete(song.id)
        current.retryMatchAt = Math.max(Date.now() + MATCH_RETRY, Number(error.retryAtMs) || 0)
        return {more: true, retryAt: current.retryMatchAt}
      }
      return {more: true}
    }
  }

  function restoreEvidence(connection, day) {
    const key = connection + ':' + day
    let request = restoredEvidence.get(key)
    if (!request) {
      request = sdk.accounts.request({route: 'netease.legacy-daily', connection, query: {day}}).catch(() => null)
      restoredEvidence.set(key, request)
    }
    return request
  }

  async function waitForEvidence(request, signal) {
    signal.throwIfAborted()
    let timer
    let stop
    const limit = new Promise(resolve => {
      stop = () => resolve(null)
      signal.addEventListener('abort', stop, {once: true})
      timer = setTimeout(stop, EVIDENCE_WAIT)
    })
    try { await Promise.race([request, limit]) }
    finally {
      signal.removeEventListener('abort', stop)
      clearTimeout(timer)
    }
    signal.throwIfAborted()
  }

  async function enrichment(current, entries, signal) {
    const info = await sdk.host.getInfo()
    signal.throwIfAborted()
    const fields = ['metadata', 'lyrics'].filter(field => info.capabilities[field + '.write']?.granted)
    if (!fields.length) return []
    const snapshot = current.songs
    const songs = new Set(snapshot ?? [])
    const connection = current.connection
    const day = current.snapshotDay
    const actions = new Map()
    const pending = []
    const prove = async (track, song) => {
      signal.throwIfAborted()
      if (current.songs !== snapshot || !songs.has(song) || current.tracks.get(song.id) !== track) return false
      const proof = await sdk.catalog.matchExternal(identity(song), {origin: {provider: 'netease', recordId: song.id, connection}, candidate: track.ref}, {signal}).catch(() => null)
      signal.throwIfAborted()
      if (!proof?.enrichmentEvidence || !proof.revision || current.tracks.get(song.id) !== track) return false
      actions.set(track.ref, {track: track.ref, evidence: proof.enrichmentEvidence, revision: proof.revision, fields})
      return true
    }
    for (const {track, song} of entries) {
      if (!await prove(track, song)) pending.push({track, song})
    }
    if (day && pending.length) {
      await waitForEvidence(restoreEvidence(connection, day), signal)
      const unverified = []
      for (const {track, song} of pending) if (!await prove(track, song)) unverified.push({track, song})
      const key = connection + ':' + day
      const retryAt = Math.max(nextRefreshAt, evidenceRetryAt.get(key) ?? 0)
      if (unverified.length && day === recommendationDay() && !verifiedDaily.has(key) && Date.now() >= retryAt) {
        const refresh = providerDaily(connection, day).catch(error => {
          evidenceRetryAt.set(key, Math.max(Date.now() + MATCH_RETRY, Number(error?.retryAtMs) || 0))
        })
        await waitForEvidence(refresh, signal)
        if (verifiedDaily.has(key)) for (const {track, song} of unverified) await prove(track, song)
      }
    }
    if (current.songs !== snapshot) return []
    return entries.filter(({track, song}) => current.tracks.get(song.id) === track).map(({track}) => actions.get(track.ref)).filter(Boolean)
  }

  async function connectSource(){
    const connection = await sdk.accounts.connect('netease')
    preferenceTime = Math.max(Date.now(), preferenceTime + 1)
    await changeSource(connection.ref, {removed: false, selectedAt: preferenceTime})
    return sources()
  }
  sdk.views.handle(VIEW, {
    sources,
    select(input) { return select(input.connection) },
    manageSource,
    connect:connectSource,
    load(input, window) { return load(window, input.connection, input.force === true, input.confirmEmpty === true) },
    async cover(id, window) {
      const current = selected(window)
      const song = findSong(current, id)
      const {signal} = current.abort
      const fallback = current.tracks.get(id)?.artwork
      const references = []
      const url = coverThumbnailUrl(song.cover)
      if (url) {
        try { references.push(await sdk.views.referenceArtwork({url}, {signal})) }
        catch (error) { if (error?.code !== 'permission_denied') throw error }
      }
      if (signal.aborted) return []
      if (fallback) references.push(fallback)
      return references
    },
    async matchNext(_input, window) {
      const current = selected(window)
      if (current.matching || current.matchingAll) return {more: true}
      const running = matchNext(current)
      current.matching = running
      try { return await running }
      finally { if (current.matching === running) current.matching = undefined }
    },
    async match(input, window) {
      const current = selected(window)
      const song = findSong(current, input.id)
      const track = await trackFor(current, song)
      return track ? {title: track.title} : null
    },
    async matchAll(_input, window) {
      const current = selected(window)
      if (current.matchingAll) throw new PluginError('busy', '正在匹配推荐歌曲。')
      const signal = current.abort.signal
      current.matchingAll = signal
      try {
        await current.matching
        signal.throwIfAborted()
        const songs = current.songs ?? []
        let count = 0
        for (const song of songs) {
          signal.throwIfAborted()
          if (song.bvid) { count++; continue }
          const track = await trackFor(current, song).catch(error => {
            if (error?.code === 'rate_limited') throw error
            signal.throwIfAborted()
            return null
          })
          if (track) {
            count++
            await sdk.views.post(window, 'matched', {id: song.id, title: track.title, available: true})
          }
          await new Promise(resolve => setTimeout(resolve, PAUSE))
        }
        return count
      } finally { if (current.matchingAll === signal) current.matchingAll = undefined }
    },
    async search(input, window) {
      const current = selected(window)
      findSong(current, input.id)
      if (!input.cursor) {
        const query = typeof input.query === 'string' ? input.query.trim() : ''
        if (!query || query.length > 512 || !Number.isSafeInteger(input.operation)) throw new PluginError('invalid_argument', '请输入有效的搜索词。')
        closeReplacement(current)
        current.replacement = {id: input.id, operation: input.operation, query, abort: new AbortController(), candidates: new Set(), choices: new Map()}
      }
      const search = activeReplacement(current, input)
      if (input.cursor && input.cursor !== search.next) throw new PluginError('stale_context', '搜索结果已失效，请重新搜索。')
      const {signal} = search.abort
      const results = await sdk.catalog.search({kind: 'video', query: search.query, ...(input.cursor && {cursor: input.cursor})}, {signal})
      signal.throwIfAborted()
      search.next = results.next
      const items = []
      for (const {candidate, title, uploader, durationMs, playCount, artwork} of results.items) {
        if (search.candidates.has(candidate)) continue
        search.candidates.add(candidate)
        items.push({candidate, title, uploader, durationMs, playCount, artwork})
      }
      return {items, next: search.next}
    },
    async parts(input, window) {
      const current = selected(window)
      const search = activeReplacement(current, input)
      const song = findSong(current, input.id)
      if (!search.candidates.has(input.candidate)) throw new PluginError('stale_context', '候选视频已失效。')
      const {signal} = search.abort
      const result = await sdk.catalog.resolve({candidate: input.candidate}, {signal})
      signal.throwIfAborted()
      search.choices = new Map(result.tracks.map(track => [track.ref, track]))
      // Keep the playback call in the originating click, even if resolving the video is slow.
      if (input.preview && result.tracks.length === 1) await sdk.player.run({kind: 'play', tracks: [result.tracks[0].ref]}, {signal})
      return result.tracks.map(({ref, title, durationMs, source}) => ({ref, title, durationMs, selected: source.videoId === song.bvid && String(source.partId) === String(song.cid)}))
    },
    async bind(input, window) {
      const current = selected(window)
      const search = activeReplacement(current, input)
      const track = search.choices.get(input.ref)
      if (!track) throw new PluginError('stale_context', '候选视频已失效。')
      await persist(current, findSong(current, input.id), track, 'manual', search.abort.signal)
      return {title: track.title, bvid: track.source.videoId, cid: Number(track.source.partId) || null}
    },
    async preview(input, window) {
      const search = activeReplacement(selected(window), input)
      const track = search.choices.get(input.ref)
      if (!track) throw new PluginError('stale_context', '候选视频已失效。')
      await sdk.player.run({kind: 'play', tracks: [track.ref]}, {signal: search.abort.signal})
    },
    closeReplacement(input, window) {
      const current = windows.get(window)
      if (current?.replacement?.operation === input.operation) closeReplacement(current)
    },
    play(input, window) { return playDaily(selected(window), input?.id) },
    async queue(input, window) {
      const current = selected(window)
      const {signal} = current.abort
      const entries = await tracksFor(current, input?.id)
      signal.throwIfAborted()
      if (entries.length) {
        const enrich = await enrichment(current, entries, signal)
        const player = await sdk.player.getState()
        signal.throwIfAborted()
        await sdk.player.editQueue({revision: player.queueRevision, edit: {kind: 'add', tracks: entries.map(({track}) => track.ref), ...(enrich.length && {enrich})}}, {signal})
      }
      return entries.length
    },
    async playlist(input, window) {
      const current = selected(window)
      const {signal} = current.abort
      const entries = await tracksFor(current, input?.id)
      signal.throwIfAborted()
      if (!entries.length) return 0
      const playlist = await sdk.library.choosePlaylist({allowCreate: true}, {signal})
      if (!playlist) throw new PluginError('user_cancelled', '已取消选择歌单。')
      const enrich = await enrichment(current, entries, signal)
      const prepared = enrich.slice(0, MAX_PLAYLIST_ENRICHMENTS).map(action => ({kind: 'track.enrich', ...action, skipIfChanged: true}))
      const result = await sdk.library.commit({
        operationId: `daily-${Date.now()}-${window}`,
        actions: [...prepared, {kind: 'playlist.add', playlist: playlist.ref, revision: playlist.revision, tracks: entries.map(({track}) => track.ref)}]
      }, {signal})
      const addition = result.applied.find(item => item.index === prepared.length)
      if (!addition) {
        const error = result.rejected.find(item => item.code !== 'cancelled')
        throw new PluginError(error?.code ?? 'conflict', '歌单未更新，请重新选择后再试。')
      }
      if (addition.items) {
        const failed = addition.items.filter(item => item.code)
        if (failed.length) throw new PluginError(failed[0].code, `有 ${failed.length} 个视频未能加入 B 站收藏夹。`)
        return addition.items.length
      }
      return entries.length
    }
  })
}
