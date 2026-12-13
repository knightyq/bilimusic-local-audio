import type {ArtworkSource} from './artworkQueue'

export type Decoded = {url: string; cost: number; dispose: () => void}
export type ReleaseArtwork = (discard?: boolean) => void
type Entry = {
  key: string
  image: Decoded
  owner: string
  refs: number
  expires: number
  evict: () => void
}
const instanceLimit = 16 * 1024 * 1024
const hostLimit = 64 * 1024 * 1024

// A resource can be replaced under a stable handle. Its lifetime, as well as its
// version and instance, must match before reusing a decoded image or pending job.
const lifetimes = new WeakMap<AbortSignal, number>()
let sequence = 0
export function artworkKey(source: ArtworkSource) {
  if (!lifetimes.has(source.signal)) lifetimes.set(source.signal, ++sequence)
  return JSON.stringify([source.plugin, source.instance, lifetimes.get(source.signal), source.identity, source.revision, source.size])
}

export function createArtworkCache() {
  const images = new Map<string, Entry>()
  const idle = new Set<Entry>()
  const retained = new Map<string, number>()
  let bytes = 0

  function lookup(source: ArtworkSource) {
    const entry = images.get(artworkKey(source))
    return entry && !source.signal.aborted && (entry.refs || entry.expires > Date.now()) ? entry : undefined
  }

  function store(source: ArtworkSource, image: Decoded) {
    const key = artworkKey(source)
    const owner = source.instance
    const charge = () => (retained.get(owner) ?? 0) + image.cost
    // Active rows always take precedence. Never evict an unrelated instance
    // just to fit a plugin which already exhausted its individual allowance.
    if (image.cost > instanceLimit) throw new Error('artwork memory limit')
    for (const cached of idle) {
      if (charge() <= instanceLimit) break
      if (cached.owner === owner) cached.evict()
    }
    if (charge() > instanceLimit) throw new Error('artwork memory limit')
    for (const cached of idle) {
      if (bytes + image.cost <= hostLimit) break
      cached.evict()
    }
    if (bytes + image.cost > hostLimit) throw new Error('artwork memory limit')
    images.get(key)?.evict()
    const entry: Entry = {
      key,
      owner,
      image,
      refs: 0,
      expires: Date.now() + 600_000,
      evict() {
        if (images.get(key) !== entry) return
        images.delete(key)
        source.signal.removeEventListener('abort', entry.evict)
        idle.delete(entry)
        const balance = (retained.get(owner) ?? 0) - image.cost
        if (balance > 0) retained.set(owner, balance)
        else retained.delete(owner)
        bytes -= image.cost
        image.dispose()
      }
    }
    images.set(key, entry)
    source.signal.addEventListener('abort', entry.evict, {once: true})
    retained.set(owner, charge())
    bytes += image.cost
    return entry
  }

  function borrow(entry: Entry): ReleaseArtwork {
    idle.delete(entry)
    entry.refs++
    let released = false
    return discard => {
      if (released) return
      released = true
      if (--entry.refs || images.get(entry.key) !== entry) return
      if (discard || entry.expires <= Date.now()) entry.evict()
      else {
        idle.add(entry)
        if (idle.size > 128) idle.values().next().value?.evict()
      }
    }
  }
  return {lookup, store, borrow, stats: () => ({bytes, idle: idle.size})}
}
