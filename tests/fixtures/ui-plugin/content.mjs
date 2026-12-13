import scenarios from './scenarios.json' with {type: 'json'}

export {scenarios}

// Stable source positions survive a new ordering. Two positions can resolve to
// the same track, and two parts of one video must remain independently playable.
export function entries(count) {
  const [first, duplicate] = scenarios.duplicatePositions
  return Array.from({length: count}, (_, index) => {
    const position = index + 1
    const song = position === duplicate ? first : position
    const video = song === scenarios.partPosition ? first : song
    const bvid = 'BV' + String(video).padStart(10, '0')
    const cid = scenarios.seed + song
    return {
      sourceEntryId: `item-${position}`,
      title: song === 2 ? '长标题'.repeat(40) : `歌曲 ${song}`,
      artist: `歌手 ${song % 7}`,
      artwork: song % 5 ? `cover-${song}` : undefined,
      trackId: `bilibili:${bvid}:${cid}`,
      source: {provider: 'bilibili', bvid, cid, page: song === video ? 1 : 2},
      manual: position === scenarios.manualPosition
    }
  })
}

// Invoke through a request boundary so the clock, reply order and cancellation
// can be controlled without connecting to an actual music provider.
export function contentFixture(count) {
  let rows = entries(count)
  let revision = scenarios.revision
  let generation = 0
  const calls = []
  function handle({kind, cursor, limit, id}) {
    if (kind === 'browse') {
      if (cursor && cursor.revision !== revision) return {error: 'stale_context'}
      const index = cursor?.offset ?? 0
      const end = index + limit
      const items = rows.slice(index, end).map(({sourceEntryId, title, artist, artwork}) => ({sourceEntryId, title, artist, artwork}))
      return {revision, total: rows.length, items, next: end < rows.length ? {revision, offset: end} : undefined}
    }
    if (kind !== 'resolve') throw new Error('unknown fixture operation')
    if (id === `item-${scenarios.rateLimitedPosition}`) return {error: 'rate_limited'}
    const row = rows.find(item => item.sourceEntryId === id)
    return row ? {trackId: row.trackId, source: row.source} : {error: 'not_found'}
  }

  return {
    calls,
    reverse() {
      rows = rows.toReversed()
      revision = `${scenarios.revision}-${++generation}`
    },
    request(input, {signal, delay = scenarios.responseMs} = {}) {
      signal?.throwIfAborted()
      calls.push({at: Date.now(), ...input})
      const snapshot = handle(input)
      return new Promise((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer)
          reject(signal.reason)
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', abort)
          resolve(structuredClone(snapshot))
        }, delay)
        signal?.addEventListener('abort', abort, {once: true})
      })
    }
  }
}
