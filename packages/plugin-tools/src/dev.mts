import {generateKeyPairSync, randomBytes} from 'node:crypto'
import {existsSync, watch} from 'node:fs'
import type {FSWatcher} from 'node:fs'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import type {IncomingMessage, ServerResponse} from 'node:http'
import type {AddressInfo} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {buildProject} from './project.mjs'

interface CatalogModule {
  buildDesktopV4(options: Record<string, unknown>): Promise<string>
  createDesktopTrust(options: Record<string, unknown>): Promise<unknown>
}

interface DevelopmentRelease {
  version: string
  changelog: string[]
  [key: string]: unknown
}

export interface DevelopmentUpdate {
  id: string
  version: string
  revision: number
  sha256: string
}

export interface DevelopmentOptions {
  port?: number
  catalogPath?: string
  watchChanges?: boolean
  onUpdate?: (update: DevelopmentUpdate) => void
  onError?: (error: Error) => void
}

export interface DevelopmentSession {
  id: string | undefined
  url: string
  refresh: () => Promise<DevelopmentUpdate | undefined>
  stop: () => Promise<void>
  publicKey: string
  env: Record<string, string>
}

const packedCatalog = new URL('../.packed/catalog.mjs', import.meta.url)
const defaultCatalog = fileURLToPath(existsSync(packedCatalog) ? packedCatalog : new URL('../../../scripts/plugins/catalog.mjs', import.meta.url))
const contentTypes: Record<string, string> = {json: 'application/json', bmplugin: 'application/octet-stream'}
const defaultIgnore = /^(?:\.bilimusic|vendor|node_modules|\.git)(?:[/\\]|$)/
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

function changeVersion(version: string, revision: number): string {
  const [major, minor, patch] = version.split('.').map(Number)
  return `${major}.${minor}.${patch + revision - 1}`
}

async function initializeCatalogSource(source: string, author: string): Promise<void> {
  await mkdir(join(source, 'authors'), {recursive: true})
  await mkdir(join(source, 'packages'), {recursive: true})
  await writeFile(join(source, 'registry.json'), json({schemaVersion: 1, revoked: []}))
  await writeFile(join(source, 'authors', `${author}.json`), json({id: author, name: author, description: 'Local plugin development'}))
}

function requestPath(url: string | undefined, prefix: string): string | undefined {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return undefined
  const path = new URL(url, 'http://127.0.0.1').pathname
  if (!path.startsWith(prefix)) return undefined
  const relative = path.slice(prefix.length)
  if (!/^[A-Za-z0-9/_.-]+$/.test(relative)) return undefined
  return relative.split('/').every(part => part && !part.startsWith('.')) ? relative : undefined
}

export async function startDevelopment(directory: string, {port = 0, catalogPath = defaultCatalog, watchChanges = true, onUpdate = () => {}, onError = () => {}}: DevelopmentOptions = {}): Promise<DevelopmentSession> {
  const {buildDesktopV4, createDesktopTrust} = (await import(pathToFileURL(resolve(catalogPath)).href)) as unknown as CatalogModule
  const sandbox = await mkdtemp(join(tmpdir(), 'bilimusic-plugin-dev-'))
  const source = join(sandbox, 'source')
  const keyPath = join(sandbox, 'private.pem')
  const publicPath = join(sandbox, 'public.pem')
  const recoveryPrivatePath = join(sandbox, 'recovery-private.pem')
  const recoveryPublicPath = join(sandbox, 'recovery-public.pem')
  const trust = join(sandbox, 'trust-desktop.json')
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const recovery = generateKeyPairSync('ed25519')
  const now = Math.floor(Date.now() / 1000)
  const expiresAt = now + 86_400
  const session = randomBytes(24).toString('hex')
  const prefix = `/session-${session}/plugin-registry/`
  let committed: string | undefined
  let originalDigest: string | undefined
  let revision = 0
  let operation: Promise<unknown> = Promise.resolve()
  let timer: NodeJS.Timeout | undefined
  let watcher: FSWatcher | undefined
  let stopped = false
  let author: string | undefined
  let id: string | undefined
  const releases: DevelopmentRelease[] = []
  const rawKey = recovery.publicKey.export({type: 'spki', format: 'der'}).subarray(-32).toString('base64')

  async function publish(): Promise<DevelopmentUpdate | undefined> {
    if (stopped) return undefined
    const initial = await buildProject(directory, {write: false})
    if (initial.sha256 === originalDigest) return undefined
    if (!id) {
      id = initial.manifest.id
      author = id.split('.')[0]
      await initializeCatalogSource(source, author)
      await mkdir(join(source, 'packages', id), {recursive: true})
    }
    if (id !== initial.manifest.id) throw new Error('Restart the development session after changing the plugin ID')
    if (revision >= 99) throw new Error('Restart the development session to start a fresh catalogue history')
    const next = revision + 1
    const version = changeVersion(initial.manifest.version, next)
    const bundle = version === initial.manifest.version ? initial : await buildProject(directory, {write: false, version})
    if (releases.some(release => release.version === version)) throw new Error('Select a newer plugin version')
    const {format, hostApiVersion, minAppVersion, platforms, permissions, dependencies, minWebView} = bundle.manifest
    const release: DevelopmentRelease = {format, hostApiVersion, minAppVersion, platforms, permissions, ...(dependencies && {dependencies}), ...(minWebView && {minWebView}), version, changelog: ['Local development build']}
    const candidate = [release, ...releases].sort((left, right) => {
      const a = left.version.split('.').map(Number)
      const b = right.version.split('.').map(Number)
      return b[0] - a[0] || b[1] - a[1] || b[2] - a[2]
    })
    if (candidate[0] !== release) throw new Error('Do not lower the plugin version within a development session')
    const metadata = {id, author, name: id, description: 'Independent local development plugin', category: 'tool', keywords: ['local'], releases: candidate}
    const plugin = join(source, 'packages', id)
    await writeFile(join(plugin, `${version}.bmplugin`), Buffer.from(bundle.bytes))
    await writeFile(join(plugin, 'plugin.json'), json(metadata))
    const output = join(sandbox, `revision-${next}`)
    const previous = committed
    await buildDesktopV4({
      source,
      output,
      privateKey: keyPath,
      recoveryPublicKey: recoveryPublicPath,
      trust,
      revision: next,
      expiresAt,
      previous,
      firstRelease: !previous
    })
    releases.unshift(release)
    committed = output
    revision = next
    originalDigest = initial.sha256
    const result = {id, version, revision, sha256: bundle.sha256}
    onUpdate(result)
    if (previous) await rm(previous, {recursive: true})
    return result
  }

  function refresh(): Promise<DevelopmentUpdate | undefined> {
    const pending = operation.then(publish)
    operation = pending.catch(() => {})
    return pending
  }

  const server = createServer(async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    let contents: Buffer | undefined
    const relative = requestPath(incoming.url, prefix)
    const methodAllowed = incoming.method === 'GET' || incoming.method === 'HEAD'
    if (relative && methodAllowed && committed) {
      const wanted = relative
      const current = committed
      const readFrom = (base: string) => readFile(join(base, wanted)).catch(() => undefined)
      contents = await readFrom(current)
      if (!contents && current !== committed) contents = await readFrom(committed)
    }
    if (!contents) {
      outgoing.writeHead(404).end()
      return
    }
    const extension = relative?.split('.').at(-1) ?? ''
    outgoing.writeHead(200, {'content-type': contentTypes[extension] ?? 'application/octet-stream', 'content-length': contents.length, 'cache-control': 'no-store'})
    outgoing.end(incoming.method === 'HEAD' ? undefined : contents)
  })

  async function stop(): Promise<void> {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    watcher?.close()
    await operation
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(sandbox, {recursive: true, force: true})
  }

  try {
    await writeFile(keyPath, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
    await writeFile(publicPath, publicKey.export({type: 'spki', format: 'pem'}))
    await writeFile(recoveryPublicPath, recovery.publicKey.export({type: 'spki', format: 'pem'}))
    await writeFile(recoveryPrivatePath, recovery.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
    await createDesktopTrust({
      output: trust,
      recoveryPrivateKey: recoveryPrivatePath,
      publicKey: publicPath,
      epoch: 1,
      notBefore: now - 1,
      expiresAt
    })
    await rm(recoveryPrivatePath)
    await refresh()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolve)
    })
    if (watchChanges) {
      watcher = watch(resolve(directory), {recursive: true}, (_, filename) => {
        if (!filename || defaultIgnore.test(filename)) return
        clearTimeout(timer)
        timer = setTimeout(() => void refresh().catch(onError), 125)
      })
      watcher.on('error', onError)
    }
  } catch (error) {
    await stop()
    throw error
  }
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${prefix}`
  return {
    id,
    url,
    refresh,
    stop,
    publicKey: rawKey,
    env: {
      BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY: rawKey,
      BILIMUSIC_PLUGIN_DEV_SESSION: session,
      BILIMUSIC_PLUGIN_REGISTRY_URL: url,
      BILIMUSIC_PLUGIN_REGISTRY_MIRROR_URL: url
    }
  }
}
