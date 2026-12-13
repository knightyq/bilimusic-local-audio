import {execFile} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {isDeepStrictEqual, promisify} from 'node:util'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {compareVersions} from './catalog.js'
import type {PluginRelease, RegistryPlugin} from './types.js'

const execute = promisify(execFile)
export const defaultRegistryRepo = 'licpp/BiliMusic-Plugins'
export const repoPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/iu
export const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n'

export interface CommandOptions {
  stdin?: string
}

export type CommandRunner = (args: string[], options?: CommandOptions) => Promise<string>

interface CliFailure extends Error {
  missing?: boolean
  status?: number
}

interface Fork {
  full_name: string
  parent?: {id: number}
  source?: {id: number}
}

interface RegistryFile {
  encoding?: string
  type?: string
  size?: number
  content?: string
}

interface RegistryUpstream {
  default_branch: string
  full_name: string
  name: string
  id: number
  owner: {login: string}
}

export interface SubmissionBaseline {
  upstream: RegistryUpstream
  sha: string
  read<T>(file: string): Promise<T | undefined>
}

export async function gh(args: string[], {stdin}: CommandOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- Use the author's configured GitHub CLI.
    const child = execFile('gh', args, {maxBuffer: 4 * 1024 * 1024}, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error(`GitHub CLI failed: ${stderr.trim() || error.code}`) as CliFailure
        failure.missing = /HTTP 404\b/u.test(stderr)
        const status = /HTTP (\d{3})\b/u.exec(stderr)?.[1]
        if (status) failure.status = Number(status)
        reject(failure)
      } else resolve(stdout.trim())
    })
    if (!child.stdin) {
      reject(new Error('GitHub CLI stdin is unavailable'))
      return
    }
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin.end(stdin)
  })
}

export const githubSlug = async (directory: string): Promise<string | undefined> => {
  const {stdout} = await execute('git', ['remote', 'get-url', 'origin'], {cwd: directory}).catch(() => ({stdout: ''}))
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^\s]+?)(?:\.git)?$/u.exec(stdout.trim())
  return match && repoPattern.test(match[1]) ? match[1] : undefined
}

export async function discoverAsset(cli: CommandRunner, sourceRepo: string | undefined, manifest: PluginManifest): Promise<string> {
  if (!sourceRepo) throw new Error('Supply --release-url or configure a GitHub origin')
  for (const tag of [`v${manifest.version}`, manifest.version]) {
    const output = await cli(['release', 'view', tag, '--repo', sourceRepo, '--json', 'assets']).catch((error: CliFailure) => {
      if (error.missing || /release not found/iu.test(error.message)) return undefined
      throw error
    })
    if (!output) continue
    const assets = (JSON.parse(output) as {assets: {name: string; url: string}[]}).assets.filter(asset => asset.name.endsWith('.bmplugin'))
    const named = assets.find(asset => asset.name === `${manifest.id}-${manifest.version}.bmplugin`)
    if (named || assets.length === 1) return (named ?? assets[0]).url
    if (assets.length > 1) throw new Error('Release has multiple .bmplugin assets. Supply --release-url.')
  }
  throw new Error('No matching .bmplugin Release asset. Supply --release-url.')
}

export async function readOptional<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read()
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & {missing?: boolean}
    if (failure.code === 'ENOENT' || failure.missing) return undefined
    throw error
  }
}

export function mergeRelease(existing: RegistryPlugin | undefined, draft: RegistryPlugin, release: PluginRelease): RegistryPlugin {
  for (const proposed of draft.releases ?? []) {
    if (proposed.version === release.version) continue
    const previous = existing?.releases?.find(item => item.version === proposed.version)
    if (!isDeepStrictEqual(previous, proposed)) throw new Error(`Historical release metadata cannot be changed: ${proposed.version}`)
  }
  if (existing?.releases?.some(item => item.version === release.version)) throw new Error(`Published release already exists: ${release.version}`)
  const current = existing?.releases?.[0]
  if (current && compareVersions(current.version, release.version) >= 0) throw new Error('Release version must be newer than the current version')
  return {...(existing ?? {}), ...draft, releases: [release, ...(existing?.releases ?? [])]}
}

export async function submissionBaseline(cli: CommandRunner, repo: string): Promise<SubmissionBaseline> {
  const api = async <T>(path: string, params: string[] = []): Promise<T> => JSON.parse(await cli(['api', path, ...params])) as T
  const upstream = await api<RegistryUpstream>(`repos/${repo}`)
  const head = await api<{object: {sha: string}}>(`repos/${repo}/git/ref/heads/${encodeURIComponent(upstream.default_branch)}`)
  return {
    upstream,
    sha: head.object.sha,
    read: <T>(file: string) =>
      readOptional(async () => {
        const data = await api<RegistryFile>(`repos/${repo}/contents/${file}?ref=${head.object.sha}`)
        if (data.encoding !== 'base64' || data.type !== 'file' || typeof data.content !== 'string' || (data.size ?? 0) > 64 * 1024) {
          throw new Error(`Unexpected registry file: ${file}`)
        }
        return JSON.parse(Buffer.from(data.content, 'base64').toString()) as T
      })
  }
}

export function prBody(manifest: PluginManifest, release: PluginRelease, verified: boolean): string {
  const safe = (value: unknown): string => JSON.stringify(value, null, 2).replaceAll('`', '\\u0060').replaceAll('<', '\\u003c')
  return [
    `- Plugin: \`${manifest.id}@${manifest.version}\``,
    `- Package: ${release.size} bytes, SHA-256 \`${release.sha256}\``,
    `- Release: ${release.releaseUrl || '(supply --release-url or resolve from GitHub in live mode)'}`,
    '',
    '### Declared permissions',
    '',
    '```json',
    safe(manifest.permissions),
    '```',
    '',
    '### Author checks',
    '',
    '- [x] Local validation and tests',
    '- [x] Two builds with identical SHA-256',
    `- [${verified ? 'x' : ' '}] Release bytes and manifest match the local build`,
    '- [ ] Maintainer review, if flagged by the submission scan'
  ].join('\n')
}

export async function openSubmission(cli: CommandRunner, baseline: SubmissionBaseline, repo: string, files: Record<string, unknown>, title: string, body: string, manifest: PluginManifest): Promise<string> {
  const api = async <T>(path: string, params: string[] = [], input?: unknown): Promise<T> => JSON.parse(await cli(['api', path, ...params], {stdin: input === undefined ? undefined : JSON.stringify(input)})) as T
  const user = await api<{login: string}>('user')
  let target = baseline.upstream.full_name
  let forkCreated = false
  if (user.login.toLowerCase() !== baseline.upstream.owner.login.toLowerCase()) {
    let fork = await readOptional(() => api<Fork>(`repos/${user.login}/${baseline.upstream.name}`))
    if (!fork) {
      fork = await api<Fork>(`repos/${repo}/forks`, ['--method', 'POST'])
      forkCreated = true
    } else if (fork.parent?.id !== baseline.upstream.id && fork.source?.id !== baseline.upstream.id) {
      throw new Error(`Existing repository ${fork.full_name} is unrelated to ${repo}`)
    }
    target = fork.full_name
  }

  const branch = `plugins/${manifest.id}/${manifest.version}-${randomBytes(4).toString('hex')}`
  const ref = `refs/heads/${branch}`
  for (let attempt = 0; ; attempt++) {
    try {
      await api(`repos/${target}/git/refs`, ['--method', 'POST', '-f', `ref=${ref}`, '-f', `sha=${baseline.sha}`])
      break
    } catch (error) {
      if (!forkCreated || attempt >= 7 || !/HTTP (?:404|409|422)\b/u.test((error as Error).message)) throw error
      await new Promise(resolve => setTimeout(resolve, 1500))
    }
  }
  const input = {
    branch: {repositoryNameWithOwner: target, branchName: branch},
    message: {headline: title},
    expectedHeadOid: baseline.sha,
    fileChanges: {additions: Object.entries(files).map(([path, value]) => ({path, contents: submissionContents(value)}))}
  }
  const mutation = await api<{data?: {createCommitOnBranch?: {commit?: {oid?: string}}}}>('graphql', ['--input', '-'], {
    query: 'mutation ($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
    variables: {input}
  })
  const sameRepository = target === baseline.upstream.full_name
  return createPullRequest(cli, {
    repo,
    target,
    branch,
    head: `${sameRepository ? baseline.upstream.owner.login : user.login}:${branch}`,
    headArg: sameRepository ? branch : `${user.login}:${branch}`,
    base: baseline.upstream.default_branch,
    title,
    body,
    commit: mutation.data?.createCommitOnBranch?.commit?.oid
  })
}

interface PullRequestSubmission {
  repo: string
  target: string
  branch: string
  head: string
  headArg: string
  base: string
  title: string
  body: string
  commit?: string
}

interface SubmissionReconciliation {
  existing?: string
  cleanupError?: string
  deleted?: boolean
  checked: boolean
}

const isTransientSubmissionFailure = (error: CliFailure): boolean => (error.status ?? 0) >= 500 || /HTTP 5\d\d\b/u.test(error.message) || /GraphQL: Something went wrong/iu.test(error.message)

async function findPullRequest(cli: CommandRunner, repo: string, head: string): Promise<string | undefined> {
  const output = await cli(['api', `repos/${repo}/pulls?head=${encodeURIComponent(head)}&state=all`, '--jq', '.[0].html_url // empty'])
  return output.trim() || undefined
}

async function createPullRequestWithRest(cli: CommandRunner, submission: PullRequestSubmission): Promise<string> {
  const payload = {title: submission.title, body: submission.body, head: submission.head, base: submission.base}
  try {
    // The versioned API header returned HTTP 500 during the 2026-12-11 incident while the v3
    // accept header returned 201. Revisit this after the GitHub API incident is long past.
    const output = await cli(['api', `repos/${submission.repo}/pulls`, '--method', 'POST', '--input', '-', '-H', 'Accept: application/vnd.github.v3+json'], {stdin: JSON.stringify(payload)})
    const result = JSON.parse(output) as {html_url?: unknown}
    if (typeof result.html_url !== 'string') throw new Error('Pull request response did not include html_url')
    return result.html_url
  } catch (error) {
    if (/already exists/iu.test((error as Error).message)) {
      const existing = await findPullRequest(cli, submission.repo, submission.head).catch(() => undefined)
      if (existing) return existing
    }
    throw error
  }
}

async function deleteSubmissionBranch(cli: CommandRunner, submission: PullRequestSubmission): Promise<string | undefined> {
  const ref = submission.branch.split('/').map(encodeURIComponent).join('/')
  try {
    await cli(['api', `repos/${submission.target}/git/refs/heads/${ref}`, '--method', 'DELETE'])
    return undefined
  } catch (error) {
    return (error as Error).message
  }
}

async function reconcileSubmission(cli: CommandRunner, submission: PullRequestSubmission, allowCleanup = true): Promise<SubmissionReconciliation> {
  let existing: string | undefined
  try {
    existing = await findPullRequest(cli, submission.repo, submission.head)
  } catch {
    return {checked: false}
  }
  if (existing) return {existing, checked: true}
  if (!allowCleanup) return {checked: true}
  const cleanupError = await deleteSubmissionBranch(cli, submission)
  return {checked: true, cleanupError, deleted: cleanupError === undefined}
}

function reconcileDetail(reconciled: SubmissionReconciliation): string | undefined {
  if (!reconciled.checked) return 'Pull request lookup failed; branch left in place for manual recovery.'
  if (reconciled.deleted) return 'Branch was removed; rerun the publish command.'
  return (reconciled.cleanupError && `Branch cleanup failed: ${reconciled.cleanupError}`) || undefined
}

function submissionFailure(error: Error, submission: PullRequestSubmission, detail?: string, retryable = true): Error {
  const lines = [error.message]
  if (detail) lines.push(detail)
  if (retryable) {
    lines.push(`Branch: ${submission.target} ${submission.branch}`)
    if (submission.commit) lines.push(`Commit: ${submission.commit}`)
    lines.push(`Retry: gh api repos/${submission.repo}/pulls -f head=${submission.head} -f base=${submission.base} -f title=${JSON.stringify(submission.title)}`)
  }
  return new Error(lines.join('\n'))
}

async function createPullRequest(cli: CommandRunner, submission: PullRequestSubmission): Promise<string> {
  try {
    return await cli(['pr', 'create', '--repo', submission.repo, '--head', submission.headArg, '--base', submission.base, '--title', submission.title, '--body-file', '-'], {stdin: submission.body})
  } catch (error) {
    return recoverSubmission(cli, submission, error as CliFailure)
  }
}

async function recoverSubmission(cli: CommandRunner, submission: PullRequestSubmission, failure: CliFailure): Promise<string> {
  if (/already exists/iu.test(failure.message)) return recoverDuplicate(cli, submission, failure)
  if (!isTransientSubmissionFailure(failure)) return reconcileOrFail(cli, submission, failure)
  return retryWithRest(cli, submission, failure)
}

async function recoverDuplicate(cli: CommandRunner, submission: PullRequestSubmission, failure: CliFailure): Promise<string> {
  let existing: string | undefined
  try {
    existing = await findPullRequest(cli, submission.repo, submission.head)
  } catch {
    throw submissionFailure(failure, submission, reconcileDetail({checked: false}))
  }
  if (!existing) throw submissionFailure(failure, submission)
  return existing
}

async function reconcileOrFail(cli: CommandRunner, submission: PullRequestSubmission, failure: CliFailure): Promise<string> {
  const reconciled = await reconcileSubmission(cli, submission)
  if (reconciled.existing) return reconciled.existing
  throw submissionFailure(failure, submission, reconcileDetail(reconciled), !reconciled.deleted)
}

async function retryWithRest(cli: CommandRunner, submission: PullRequestSubmission, failure: CliFailure): Promise<string> {
  let existing: string | undefined
  try {
    existing = await findPullRequest(cli, submission.repo, submission.head)
  } catch {
    throw submissionFailure(failure, submission, reconcileDetail({checked: false}))
  }
  if (existing) return existing
  try {
    return await createPullRequestWithRest(cli, submission)
  } catch (restError) {
    const message = (restError as Error).message
    if (/already exists/iu.test(message)) throw submissionFailure(failure, submission, `A pull request for this branch already exists but could not be located; branch left in place.\n${message}`)
    return failAfterRest(cli, submission, failure, restError as CliFailure)
  }
}

async function failAfterRest(cli: CommandRunner, submission: PullRequestSubmission, failure: CliFailure, restError: CliFailure): Promise<string> {
  const allowCleanup = !isTransientSubmissionFailure(restError)
  const reconciled = await reconcileSubmission(cli, submission, allowCleanup)
  if (reconciled.existing) return reconciled.existing
  throw submissionFailure(failure, submission, [`REST fallback failed: ${restError.message}`, reconcileDetail(reconciled)].filter(Boolean).join('\n'), !reconciled.deleted)
}

// JSON files are pretty-printed; binary values (marketplace images) are sent as-is.
function submissionContents(value: unknown): string {
  return Buffer.from(value instanceof Uint8Array ? value : json(value)).toString('base64')
}
