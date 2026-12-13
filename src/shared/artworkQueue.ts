import {artworkKey, createArtworkCache, type Decoded, type ReleaseArtwork} from './artworkCache'
// Source handles are created by the host. No URL or credential is accepted
// from a component. A consumer can detach without cancelling other readers.
export type ArtworkSource = {
  plugin: string
  instance: string
  identity: string
  revision: string
  size: 'thumbnail' | 'preview'
  signal: AbortSignal
  check: () => void
  read: (signal: AbortSignal) => Promise<Blob>
}
type Subscriber = {visible: boolean; accept: (url: string, release: ReleaseArtwork) => void; failure: () => void}
type Job = {key: string; source: ArtworkSource; subscribers: Set<Subscriber>; controller: AbortController; running: boolean}
async function decode(blob: Blob, signal: AbortSignal): Promise<Decoded> {
  const url = URL.createObjectURL(blob)
  const image = new Image()
  const dispose = () => {
    image.removeAttribute('src')
    URL.revokeObjectURL(url)
  }
  let cancel: () => void
  const abort = () => {
    image.removeAttribute('src')
    cancel()
  }
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(new Error('artwork released'))
      if (signal.aborted) return cancel()
      signal.addEventListener('abort', abort, {once: true})
      if (image.decode) {
        image.src = url
        void image.decode().then(resolve).catch(reject)
      } else {
        image.onload = () => resolve()
        image.onerror = () => reject(new Error('image decode failed'))
        image.src = url
      }
    })
    return {url, cost: blob.size + image.naturalWidth * image.naturalHeight * 4, dispose}
  } catch (error) {
    dispose()
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function createArtworkQueue(decodeImage = decode) {
  const jobs = new Map<string, Job>()
  const counts = new Map<string, number>()
  const cache = createArtworkCache()
  let scheduled = false,
    active = 0,
    hits = 0,
    merged = 0,
    aborted = 0
  function schedule() {
    if (scheduled) return
    scheduled = true
    void Promise.resolve().then(pump)
  }
  function pump() {
    scheduled = false
    const candidates = [...jobs.values()].filter(job => !job.running).sort((a, b) => priority(b) - priority(a))
    for (const job of candidates) {
      if (active >= 8) break
      const id = job.source.plugin
      const count = counts.get(id) ?? 0
      if (count >= 4 || !job.subscribers.size) continue
      job.running = true
      active++
      counts.set(id, count + 1)
      void run(job)
    }
  }
  function priority(job: Job) {
    for (const item of job.subscribers) if (item.visible) return 1
    return 0
  }
  function check(job: Job) {
    if (job.controller.signal.aborted || job.source.signal.aborted) throw new Error('artwork released')
    job.source.check()
  }
  // Called from useLayoutEffect before the first paint, and again if a
  // subscriber becomes visible after another row has finished decoding.
  function reuse(source: ArtworkSource, item: Subscriber) {
    const entry = cache.lookup(source)
    if (!entry) return false
    try {
      source.check()
    } catch {
      entry.evict()
      return false
    }
    hits++
    item.accept(entry.image.url, cache.borrow(entry))
    return true
  }
  async function run(job: Job) {
    const {source, controller} = job
    let image: Decoded | undefined
    try {
      check(job)
      const blob = await source.read(controller.signal)
      check(job)
      image = await decodeImage(blob, controller.signal)
      check(job)
      const entry = cache.store(source, image)
      image = undefined
      for (const subscriber of job.subscribers) subscriber.accept(entry.image.url, cache.borrow(entry))
    } catch {
      image?.dispose()
      for (const subscriber of job.subscribers) subscriber.failure()
    } finally {
      finish(job)
    }
  }
  // A cancelled native read or image decoder may never settle. Return the
  // slot on detach and ignore late completions, including same-key retries.
  function finish(job: Job) {
    if (jobs.get(job.key) !== job) return
    jobs.delete(job.key)
    if (!job.running) return
    active--
    const plugin = job.source.plugin
    const left = (counts.get(plugin) ?? 1) - 1
    if (left) counts.set(plugin, left)
    else counts.delete(plugin)
    schedule()
  }
  function subscribe(source: ArtworkSource, item: Subscriber) {
    if (reuse(source, item)) return () => undefined
    const key = artworkKey(source)
    let job = jobs.get(key)
    if (!job) {
      job = {key, source, controller: new AbortController(), subscribers: new Set(), running: false}
      jobs.set(key, job)
    } else merged++
    job.subscribers.add(item)
    schedule()
    return () => {
      job.subscribers.delete(item)
      if (job.subscribers.size || jobs.get(key) !== job) return
      aborted++
      finish(job)
      job.controller.abort()
    }
  }
  return {subscribe, reuse, has: (source: ArtworkSource) => !!cache.lookup(source), stats: () => ({active, waiting: [...jobs.values()].filter(x => !x.running).length, ...cache.stats(), hits, merged, aborted})}
}
export const artworkQueue = createArtworkQueue()
