import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {readPluginArchive} from './archive.js'
import type {MarketplaceAssets} from './marketplace.js'
import {validateAuthor, validatePluginEntry} from './catalog.js'
import {downloadReleaseAsset, validateReleaseUrl} from './release-asset.js'
import {defaultRegistryRepo, discoverAsset, gh, githubSlug, json, mergeRelease, openSubmission, prBody, readOptional, repoPattern, submissionBaseline} from './submission.js'
import type {CommandRunner, SubmissionBaseline} from './submission.js'
import type {PluginRelease, RegistryAuthor, RegistryPlugin} from './types.js'

export interface PublishOptions {
  /** Registry repository in `owner/name` form. */
  repo?: string
  dryRun?: boolean
  registryDir?: string
  releaseUrl?: string
  repository?: string
  supportUrl?: string
  authorName?: string
  /** Validated marketplace images to submit next to plugin.json. */
  marketplace?: MarketplaceAssets
}

export type AssetFetcher = (url: URL, init: {redirect: 'manual'; signal: AbortSignal}) => Promise<Response>

export interface PublishDependencies {
  cli?: CommandRunner
  fetchAsset?: AssetFetcher
  log?: (message: string) => void
}

export interface PublishResult {
  files: Record<string, unknown>
  title: string
  body: string
  url?: string
}

export interface PublishArtifactInput {
  directory: string
  manifest: PluginManifest
  bytes: Uint8Array
  sha256: string
  options?: PublishOptions
  dependencies?: PublishDependencies
}

interface ReleaseEntry extends PluginRelease {
  format: string
  hostApiVersion: number
  minAppVersion: string
  platforms: string[]
  permissions: unknown
  changelog: string[]
  sha256: string
  size: number
}

interface PluginDraft extends RegistryPlugin {
  releases?: PluginRelease[]
}

type ReadableBaseline = Pick<SubmissionBaseline, 'read'>

function previewFiles(files: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(files).map(([path, value]) => [path, value instanceof Uint8Array ? {bytes: value.length} : value]))
}

export async function publishArtifact(input: PublishArtifactInput): Promise<PublishResult> {
  const {directory, manifest, bytes, sha256, options = {}, dependencies = {}} = input
  const {repo = defaultRegistryRepo, dryRun = false} = options
  const {cli = gh, fetchAsset, log = console.log} = dependencies
  assertOptions(repo, options)
  // Validate the bytes that would be uploaded before any GitHub call, so a dry
  // run and a real submission reject the same package/entry-limit violations.
  readPluginArchive(bytes)

  const sourceRepo = await githubSlug(directory)
  const releaseUrl = await resolveReleaseUrl(options, dryRun, sourceRepo, manifest, cli)
  const draft = await readDraft(directory)
  const author = manifest.id.split('.')[0]
  const {history, metadata} = describeDraft(draft, manifest, author)
  const release = createRelease({manifest, bytes, sha256, releaseUrl, history})
  if (!dryRun) await verifyRelease(release, bytes, fetchAsset)

  const prepare = (baseline: ReadableBaseline) => prepareSubmission({baseline, manifest, author, metadata, history, release, options, sourceRepo})
  if (dryRun) {
    const prepared = await prepare(offlineBaseline(options.registryDir))
    const note = options.registryDir ? 'Merged with the local registry checkout.' : 'Offline preview of proposed files. Live publication merges with the current upstream history.'
    log(json({repo, note, files: previewFiles(prepared.files), pullRequest: {title: prepared.title, body: prepared.body}}))
    return prepared
  }
  const baseline = await submissionBaseline(cli, repo)
  const prepared = await prepare(baseline)
  const url = await openSubmission(cli, baseline, repo, prepared.files, prepared.title, prepared.body, manifest)
  log(url)
  return {...prepared, url}
}

function assertOptions(repo: string, options: PublishOptions): void {
  if (!repoPattern.test(repo)) throw new Error('Use --repo owner/name')
  if (options.registryDir && !options.dryRun) throw new Error('--registry-dir is only used for offline dry runs')
  if (options.releaseUrl) validateReleaseUrl(options.releaseUrl)
}

async function resolveReleaseUrl(options: PublishOptions, dryRun: boolean, sourceRepo: string | undefined, manifest: PluginManifest, cli: CommandRunner): Promise<string | undefined> {
  if (options.releaseUrl) return options.releaseUrl
  return dryRun ? undefined : discoverAsset(cli, sourceRepo, manifest)
}

async function readDraft(directory: string): Promise<PluginDraft> {
  return (await readOptional(async () => JSON.parse(await readFile(join(directory, 'plugin.json'), 'utf8')) as PluginDraft)) ?? {}
}

function describeDraft(draft: PluginDraft, manifest: PluginManifest, author: string): {history: PluginRelease[]; metadata: Record<string, unknown>} {
  if ((draft.id !== undefined && draft.id !== manifest.id) || (draft.author !== undefined && draft.author !== author)) {
    throw new Error('Plugin draft must match the manifest namespace')
  }
  const {releases = [], ...metadata} = draft
  if (!Array.isArray(releases)) throw new Error('Plugin draft releases must be an array')
  return {history: releases, metadata}
}

function createRelease({manifest, bytes, sha256, releaseUrl, history}: {manifest: PluginManifest; bytes: Uint8Array; sha256: string; releaseUrl: string | undefined; history: PluginRelease[]}): ReleaseEntry {
  const {version, format, hostApiVersion, minAppVersion, platforms, permissions, dependencies, minWebView} = manifest
  return {
    version,
    format,
    hostApiVersion,
    minAppVersion,
    platforms,
    permissions,
    ...(dependencies ? {dependencies} : {}),
    ...(minWebView ? {minWebView} : {}),
    changelog: history.find(item => item.version === version)?.changelog ?? [`Release ${version}.`],
    releaseUrl,
    sha256,
    size: bytes.length
  }
}

async function verifyRelease(release: ReleaseEntry, bytes: Uint8Array, fetchAsset: AssetFetcher | undefined): Promise<void> {
  const remote = await downloadReleaseAsset(release, fetchAsset)
  const local = readPluginArchive(bytes).files.get('manifest.json')
  const remoteManifest = readPluginArchive(remote).files.get('manifest.json')
  if (!local || !remoteManifest || !Buffer.from(remoteManifest).equals(Buffer.from(local))) throw new Error('Release manifest does not match the local build')
}

function offlineBaseline(registryDir: string | undefined): ReadableBaseline {
  return {
    read: <T>(path: string) => (registryDir ? readOptional(async () => JSON.parse(await readFile(join(registryDir, path), 'utf8')) as T) : Promise.resolve(undefined))
  }
}

async function prepareSubmission({
  baseline,
  manifest,
  author,
  metadata,
  history,
  release,
  options,
  sourceRepo
}: {
  baseline: ReadableBaseline
  manifest: PluginManifest
  author: string
  metadata: Record<string, unknown>
  history: PluginRelease[]
  release: ReleaseEntry
  options: PublishOptions
  sourceRepo: string | undefined
}): Promise<PublishResult> {
  const entry = await buildRegistryEntry({baseline, manifest, author, metadata, history, release, options, sourceRepo})
  const files: Record<string, unknown> = {[entry.pluginPath]: entry.plugin}
  if (!isDeepStrictEqual(entry.previousAuthor, entry.authorEntry)) files[entry.authorPath] = entry.authorEntry
  for (const asset of options.marketplace ? [options.marketplace.icon, ...options.marketplace.screenshots] : []) files[asset.path] = asset.contents
  return {files, title: `Publish ${manifest.id} ${manifest.version}`, body: prBody(manifest, release, !options.dryRun)}
}

async function buildRegistryEntry({
  baseline,
  manifest,
  author,
  metadata,
  history,
  release,
  options,
  sourceRepo
}: {
  baseline: ReadableBaseline
  manifest: PluginManifest
  author: string
  metadata: Record<string, unknown>
  history: PluginRelease[]
  release: ReleaseEntry
  options: PublishOptions
  sourceRepo: string | undefined
}): Promise<{plugin: RegistryPlugin; pluginPath: string; authorPath: string; previousAuthor: RegistryAuthor | undefined; authorEntry: RegistryAuthor}> {
  const pluginPath = `plugins/packages/${manifest.id}/plugin.json`
  const authorPath = `plugins/authors/${author}.json`
  const [existing, previousAuthor] = await Promise.all([baseline.read<RegistryPlugin>(pluginPath), baseline.read<RegistryAuthor>(authorPath)])
  if (existing) validatePluginEntry(existing, false, 'source')
  if (previousAuthor) validateAuthor(previousAuthor, true)
  const draftRepository = metadata.repository
  if (draftRepository !== undefined && draftRepository !== null && typeof draftRepository !== 'string') {
    throw new Error('Invalid source repository')
  }
  const repository = options.repository ?? draftRepository ?? existing?.repository ?? (sourceRepo ? `https://github.com/${sourceRepo}` : undefined)
  const plugin = mergeRelease(
    existing,
    {
      name: existing?.name ?? manifest.id,
      description: existing?.description ?? manifest.id,
      category: existing?.category ?? 'tool',
      keywords: existing?.keywords ?? [],
      ...metadata,
      ...(options.marketplace ? {icon: options.marketplace.icon.url, screenshots: options.marketplace.screenshots.map(asset => asset.url)} : {}),
      id: manifest.id,
      author,
      ...(repository ? {repository} : {}),
      ...(options.supportUrl ? {supportUrl: options.supportUrl} : {}),
      releases: history
    },
    release
  )
  const authorEntry = {...(previousAuthor ?? {id: author, name: author, description: `Maintainer of ${manifest.id}.`}), ...(options.authorName ? {name: options.authorName} : {})}
  validateAuthor(authorEntry, true)
  validateReleaseEntry(plugin, release)
  return {plugin, pluginPath, authorPath, previousAuthor, authorEntry}
}

function validateReleaseEntry(plugin: RegistryPlugin, release: ReleaseEntry): void {
  if (release.releaseUrl) return validatePluginEntry(plugin, false, 'source')
  const local: PluginRelease = {...release}
  delete local.releaseUrl
  delete local.size
  delete local.sha256
  return validatePluginEntry({...plugin, releases: [local, ...(plugin.releases ?? []).slice(1)]}, false, 'source')
}
