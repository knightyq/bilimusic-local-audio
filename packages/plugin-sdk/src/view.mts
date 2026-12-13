import {PluginError} from './contract.mjs'
import {decodeSdkValue, encodeSdkValue, sdkError} from './sdk.mjs'
import type {Appearance, ArtworkRef, CallOptions, Cleanup, Json, SdkValue} from './sdk.mjs'

export type ViewPosition = {scrollTop?: number; index?: number; tab?: number}
export type ViewContext<T = Json> = {position?: ViewPosition; initialState: T; appearance: Appearance; presentation?: 'page' | 'panel' | 'dialog'}
export type ArtworkSize = 'thumbnail' | 'preview'
export interface ArtworkResolution {
  url: string
  width: number
  height: number
  cost?: number
}
export interface ViewClient {
  savePosition(position: ViewPosition, options?: CallOptions): Promise<void>
  getContext<T = Json>(options?: CallOptions): Promise<ViewContext<T>>
  request<T extends SdkValue = SdkValue>(action: string, payload?: SdkValue, options?: CallOptions): Promise<T>
  resolveArtwork(ref: ArtworkRef, options?: CallOptions): Promise<string | null>
  resolveArtwork(ref: ArtworkRef, options: CallOptions & {metadata: true; size?: ArtworkSize}): Promise<ArtworkResolution | null>
  releaseArtwork(url: string): Promise<void>
  on<T extends SdkValue = SdkValue>(event: string, handler: (payload: T) => void | Promise<void>): Cleanup
}
export interface ViewTransport {
  request(method: 'context' | 'request' | 'artwork' | 'artworkInfo' | 'artworkRelease' | 'savePosition', args: Json[], options?: CallOptions): Promise<Json> | Json
  subscribe(listener: (message: {event: string; payload: Json}) => void): Cleanup | void
}

const eventName = (name: unknown): boolean => typeof name === 'string' && /^[a-z][a-zA-Z0-9._-]{0,127}$/.test(name)

export function createViewClient(transport: ViewTransport): ViewClient {
  if (typeof transport?.request !== 'function' || typeof transport?.subscribe !== 'function') throw new TypeError('Invalid plugin view transport')
  const listeners = new Map<string, Set<(value: unknown) => unknown>>()
  let release: Cleanup | undefined

  async function request<T>(method: 'context' | 'request' | 'artwork' | 'artworkInfo' | 'artworkRelease' | 'savePosition', args: unknown[], options?: CallOptions): Promise<T> {
    if (options?.signal?.aborted) throw new PluginError('cancelled', 'Plugin view request was cancelled')
    try {
      return decodeSdkValue(await transport.request(method, encodeSdkValue(args) as Json[], options)) as T
    } catch (error) {
      throw sdkError(error)
    }
  }

  function on<T extends SdkValue = SdkValue>(event: string, handler: (payload: T) => void | Promise<void>): Cleanup {
    if (!eventName(event) || typeof handler !== 'function') throw new PluginError('invalid_argument', 'Invalid plugin view event')
    if (!release) {
      release =
        transport.subscribe(message => {
          const handlers = listeners.get(message?.event)
          if (!handlers?.size) return
          const payload = decodeSdkValue(message.payload)
          for (const listener of handlers)
            Promise.resolve()
              .then(() => listener(payload))
              .catch(() => {})
        }) ?? (() => {})
    }
    if (!listeners.has(event)) listeners.set(event, new Set())
    const listenersForEvent = listeners.get(event) as Set<(value: unknown) => unknown>
    const subscription = (value: unknown) => handler(value as T)
    listenersForEvent.add(subscription)
    return () => {
      listenersForEvent.delete(subscription)
      if (listenersForEvent.size === 0 && listeners.get(event) === listenersForEvent) listeners.delete(event)
      if (!listeners.size && release) {
        release()
        release = undefined
      }
    }
  }

  const client: ViewClient = {
    savePosition: async (position, options) => {
      if (!position || !Object.keys(position).length || !Object.entries(position).every(([key, n]) => ['scrollTop', 'index', 'tab'].includes(key) && Number.isInteger(n) && n >= 0 && n <= 100000000)) throw new PluginError('invalid_argument', 'Invalid page position')
      await request('savePosition', [position], options)
    },
    getContext: <T = Json,>(options?: CallOptions) => request<ViewContext<T>>('context', [], options),
    request: <T extends SdkValue = SdkValue>(action: string, payload: SdkValue = null, options?: CallOptions) => {
      if (!eventName(action)) return Promise.reject(new PluginError('invalid_argument', 'Invalid plugin view action'))
      return request<T>('request', [action, payload], options)
    },
    resolveArtwork: ((ref: ArtworkRef, options?: CallOptions & {metadata?: boolean; size?: ArtworkSize}) => {
      if (typeof ref !== 'string' || !ref || ref.length > 512) return Promise.reject(new PluginError('invalid_argument', 'Invalid plugin artwork reference'))
      if (options?.metadata === true) return request<ArtworkResolution>('artworkInfo', [ref, options.size ?? 'thumbnail'], options)
      return request<string | null>('artwork', [ref], options)
    }) as ViewClient['resolveArtwork'],
    releaseArtwork(url: string) {
      if (typeof url !== 'string' || !url.startsWith('/__bilimusic-artwork/')) return Promise.reject(new PluginError('invalid_argument', 'Invalid plugin artwork URL'))
      return request('artworkRelease', [url]).then(() => undefined)
    },
    on
  }
  return Object.freeze(client)
}

let client: ViewClient | undefined
function current(): ViewClient {
  if (!client) {
    const root = typeof globalThis === 'undefined' ? window : globalThis
    const bridge = (root as unknown as {__bilimusicPluginView?: ViewTransport}).__bilimusicPluginView
    if (!bridge) throw new PluginError('unsupported', 'Plugin views require a BiliMusic host')
    client = createViewClient(bridge)
  }
  return client
}

export const view: ViewClient = Object.freeze({
  savePosition: (position: ViewPosition, options?: CallOptions) => current().savePosition(position, options),
  getContext: <T = Json,>(options?: CallOptions) => current().getContext<T>(options),
  request: <T extends SdkValue = SdkValue>(action: string, payload?: SdkValue, options?: CallOptions) => current().request<T>(action, payload, options),
  resolveArtwork: ((ref: ArtworkRef, options?: CallOptions & {metadata?: boolean; size?: ArtworkSize}) => current().resolveArtwork(ref, options)) as ViewClient['resolveArtwork'],
  releaseArtwork: (url: string) => current().releaseArtwork(url),
  on: <T extends SdkValue = SdkValue>(event: string, handler: (payload: T) => void | Promise<void>) => current().on<T>(event, handler)
})

function loadArtworkImage(image: HTMLImageElement, url: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const finish = (ready: boolean): void => {
      signal.removeEventListener('abort', abort)
      image.onload = null
      image.onerror = null
      resolve(ready)
    }
    const abort = (): void => {
      finish(false)
      image.removeAttribute('src')
    }
    if (signal.aborted) {
      resolve(false)
      return
    }
    signal.addEventListener('abort', abort, {once: true})
    image.onerror = () => finish(false)
    if (typeof image.decode !== 'function') image.onload = () => finish(true)
    image.src = url
    // Some engines leave a pending decode promise after the image source is removed.
    if (typeof image.decode === 'function')
      void image
        .decode()
        .then(() => finish(true))
        .catch(() => finish(false))
  })
}

type ArtworkReferences = ArtworkRef | readonly ArtworkRef[] | null

interface ArtworkEntry {
  target: Element
  references: (signal: AbortSignal) => Promise<ArtworkReferences>
  size: ArtworkSize
  job?: AbortController
  image?: HTMLImageElement
  url?: string
  cost?: number
  visible?: boolean
  withinMargin?: boolean
  identity?: string
  replacing?: boolean
}

interface ArtworkPage {
  retained: Set<ArtworkEntry>
  bytes: number
  inFlight: number
  reserved: number
  waiting: Set<() => void>
}

const artworkPages = new WeakMap<ViewClient, ArtworkPage>()
const artworkPageBytes = 8 * 1024 * 1024
const retainedArtworkBytes = artworkPageBytes - 3.125 * 1024 * 1024

function artworkPage(client: ViewClient): ArtworkPage {
  if (!artworkPages.has(client)) {
    artworkPages.set(client, {retained: new Set(), bytes: 0, inFlight: 0, reserved: 0, waiting: new Set()})
  }
  return artworkPages.get(client) as ArtworkPage
}

export function createArtworkObserver({root = null, rootMargin = '80px', client = view}: {root?: Element | Document | null; rootMargin?: string; client?: ViewClient} = {}): {
  observe(target: Element, references: (signal: AbortSignal) => Promise<ArtworkRef | readonly ArtworkRef[] | null>, options?: {size?: ArtworkSize; identity?: string}): void
  unobserve(target: Element): void
  disconnect(): void
} {
  const page = artworkPage(client)
  const targets = new Map<Element, ArtworkEntry>()
  const queue = new Set<ArtworkEntry>()

  function cancel(entry: ArtworkEntry): void {
    queue.delete(entry)
    entry.job?.abort()
    entry.job = undefined
  }

  function evict(entry: ArtworkEntry): void {
    page.retained.delete(entry)
    page.bytes -= entry.cost ?? 0
    entry.image?.remove()
    entry.image = undefined
    if (entry.url) release(entry.url)
    entry.url = undefined
  }

  function clear(entry: ArtworkEntry): void {
    cancel(entry)
    if (entry.image) evict(entry)
  }

  function remember(entry: ArtworkEntry, cost: number): void {
    entry.cost = cost
    page.retained.add(entry)
    page.bytes += cost
    while (page.bytes > retainedArtworkBytes || page.retained.size > 96) {
      const oldest = ([...page.retained].find(item => !item.visible) ?? page.retained.values().next().value) as ArtworkEntry
      evict(oldest)
    }
  }

  function release(url: string): void {
    void client.releaseArtwork(url).catch(() => {})
  }

  function replaceImage(entry: ArtworkEntry, image: HTMLImageElement, result: ArtworkResolution): void {
    if (entry.image) evict(entry)
    entry.replacing = false
    entry.target.append(image)
    entry.image = image
    entry.url = result.url
    // Older hosts omit the native memory charge. Keep their decoded surfaces bounded too.
    const cost = result.cost ?? (result.width || 320) * (result.height || 320) * 4 + 64 * 1024
    remember(entry, cost)
  }

  async function render(entry: ArtworkEntry, controller: AbortController): Promise<void> {
    const {signal} = controller
    const active = () => !signal.aborted && entry.target.isConnected
    let heldUrl: string | undefined
    try {
      const refs = await entry.references(signal)
      for (const ref of Array.isArray(refs) ? refs : [refs]) {
        if (!ref || !active()) continue
        let result: ArtworkResolution | null | undefined
        try {
          result = await client.resolveArtwork(ref, {metadata: true, size: entry.size, signal})
        } catch {
          continue
        }
        if (!result) continue
        heldUrl = result.url
        if (!active()) return

        const image = entry.target.ownerDocument.createElement('img')
        image.alt = ''
        image.decoding = 'async'
        const ready = await loadArtworkImage(image, result.url, signal)
        if (ready && active()) {
          // Keep the previous decoded pixels until a replacement is ready.
          replaceImage(entry, image, result)
          heldUrl = undefined
          return
        }
        release(heldUrl)
        heldUrl = undefined
      }
    } catch {
      // Keep the original placeholder when there is no usable artwork.
    } finally {
      if (heldUrl) release(heldUrl)
    }
  }

  function visible(entry: ArtworkEntry): boolean {
    const view = entry.target.ownerDocument.defaultView
    if (!view) return true
    const bounds = root && 'getBoundingClientRect' in root ? root.getBoundingClientRect() : {top: 0, left: 0, right: view.innerWidth, bottom: view.innerHeight}
    const rect = entry.target.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.right > bounds.left && rect.top < bounds.bottom && rect.left < bounds.right
  }

  function drain(): void {
    // IntersectionObserver includes the prefetch margin. Recheck actual bounds
    // when a slot becomes available because the user may have scrolled meanwhile.
    if (!queue.size || page.inFlight >= 3) {
      if (queue.size) page.waiting.add(drain)
      else page.waiting.delete(drain)
      return
    }
    const pending = [...queue]
    for (const entry of pending) entry.visible = visible(entry)
    pending.sort((a, b) => Number(b.visible) - Number(a.visible))
    for (const entry of pending) {
      // Match the native worst-case reservation for a local image of this size.
      const side = entry.size === 'preview' ? 640 : 512
      const reserved = 2 * 768 * 1024 + side * side * 4
      if (page.inFlight >= 3 || page.bytes + page.reserved + reserved > artworkPageBytes) break
      queue.delete(entry)
      const controller = new AbortController()
      entry.job = controller
      page.inFlight++
      page.reserved += reserved
      void render(entry, controller).finally(() => {
        page.inFlight--
        page.reserved -= reserved
        if (entry.job === controller) entry.job = undefined
        for (const resume of [...page.waiting]) resume()
      })
    }
    if (queue.size) page.waiting.add(drain)
    else page.waiting.delete(drain)
  }

  const observer = new IntersectionObserver(
    entries => {
      for (const {target, isIntersecting} of entries) {
        const entry = targets.get(target)
        if (!entry) continue
        entry.withinMargin = isIntersecting
        entry.visible = isIntersecting && visible(entry)
        if (!isIntersecting) cancel(entry)
        else if (entry.image && !entry.replacing) {
          page.retained.delete(entry)
          page.retained.add(entry)
        } else if (!entry.job) queue.add(entry)
      }
      drain()
    },
    {root, rootMargin}
  )

  function unobserve(target: Element): void {
    const entry = targets.get(target)
    if (!entry) return
    observer.unobserve(target)
    targets.delete(target)
    clear(entry)
    drain()
  }

  return {
    observe(target: Element, references: (signal: AbortSignal) => Promise<ArtworkRef | readonly ArtworkRef[] | null>, {size = 'thumbnail', identity}: {size?: ArtworkSize; identity?: string} = {}) {
      const previous = targets.get(target)
      if (identity && previous?.identity === identity) {
        cancel(previous)
        previous.references = references
        previous.size = size
        previous.replacing = true
        if (previous.withinMargin) queue.add(previous)
        drain()
        return
      }
      unobserve(target)
      targets.set(target, {target, references, size, identity})
      observer.observe(target)
    },
    unobserve,
    disconnect() {
      observer.disconnect()
      for (const entry of targets.values()) clear(entry)
      targets.clear()
      page.waiting.delete(drain)
    }
  }
}
