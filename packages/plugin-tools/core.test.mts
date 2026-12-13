import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {test} from 'node:test'
import {validateManifestObject} from './dist/index.js'

const manifest = {
  id: 'test-author.demo',
  format: 'bmplugin/1',
  hostApiVersion: 2,
  version: '1.0.0',
  minAppVersion: '0.4.8',
  platforms: ['macos'],
  entry: null,
  permissions: []
}

test('validateManifestObject returns the normalized manifest', () => {
  assert.equal(validateManifestObject(structuredClone(manifest)).id, 'test-author.demo')
  assert.throws(() => validateManifestObject({...manifest, platforms: ['unknown']}), /Invalid plugin manifest/)
})

test('importing the shared core does not load esbuild', () => {
  const entry = new URL('./dist/index.js', import.meta.url).href
  const script = `
    import {registerHooks} from 'node:module'
    let loaded = false
    registerHooks({resolve(specifier, context, next) {
      if (specifier === 'esbuild') loaded = true
      return next(specifier, context)
    }})
    await import(${JSON.stringify(entry)})
    process.stdout.write(String(loaded))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8'})
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'false')
})

test('openSubmission sends binary marketplace images unchanged and JSON as pretty text', async () => {
  const {openSubmission} = await import('./dist/submission.js')
  const calls: {args: string[]; stdin?: string}[] = []
  const cli = async (args: string[], {stdin}: {stdin?: string} = {}) => {
    calls.push({args, stdin})
    if (args[1] === 'user') return JSON.stringify({login: 'host'})
    if (args[1] === 'graphql' || args[1].endsWith('/git/refs')) return '{}'
    if (args[0] === 'pr') return 'https://github.com/host/registry/pull/1'
    throw new Error(`Unexpected ${args.join(' ')}`)
  }
  const baseline = {upstream: {full_name: 'host/registry', id: 1, name: 'registry', owner: {login: 'host'}, default_branch: 'main'}, sha: 'a'.repeat(40), read: async <T,>(_file: string): Promise<T | undefined> => undefined}
  const icon = Buffer.from([0, 1, 2, 255])
  const shot = new Uint8Array([9, 8])
  await openSubmission(cli, baseline, 'host/registry', {'plugins/packages/a.b/plugin.json': {id: 'a.b'}, 'plugins/assets/a.b/icon.png': icon, 'plugins/assets/a.b/shot.png': shot}, 'Publish a.b', 'body', {id: 'a.b', version: '1.0.0'} as unknown as import('@bilimusic/plugin-sdk').PluginManifest)
  const input = JSON.parse(calls.find(call => call.args[1] === 'graphql')!.stdin!).variables.input
  const additions = Object.fromEntries(input.fileChanges.additions.map(({path, contents}) => [path, Buffer.from(contents, 'base64')]))
  assert.deepEqual(additions['plugins/assets/a.b/icon.png'], icon)
  assert.deepEqual(additions['plugins/assets/a.b/shot.png'], Buffer.from(shot))
  assert.deepEqual(JSON.parse(additions['plugins/packages/a.b/plugin.json']), {id: 'a.b'})
  assert.match(additions['plugins/packages/a.b/plugin.json'].toString(), /\n {2}"id"/)
})

test('the core subpath exports built JavaScript with declarations', async () => {
  const {readFile, stat} = await import('node:fs/promises')
  const root = new URL('./', import.meta.url)
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  assert.deepEqual(pkg.exports['./core'], {types: './dist/index.d.ts', default: './dist/index.js'})
  assert.ok((await stat(new URL('dist/index.js', root))).isFile())
  const declaration = await readFile(new URL('dist/index.d.ts', root), 'utf8')
  assert.match(declaration, /buildPluginArchive/)
  assert.match(declaration, /publishArtifact/)
})

type CliCall = {args: string[]; stdin?: string}
type Responder = (args: string[], stdin?: string) => string

const graphqlReply = '{"data":{"createCommitOnBranch":{"commit":{"oid":"c0ffee"}}}}'
const pullUrl = 'https://github.com/host/registry/pull/7'

function submissionBaseline(fullName = 'host/registry') {
  const [owner, name] = fullName.split('/')
  return {
    upstream: {full_name: fullName, id: 1, name, owner: {login: owner}, default_branch: 'main'},
    sha: 'a'.repeat(40),
    read: async <T,>(_file: string): Promise<T | undefined> => undefined
  }
}

async function runSubmission(respond: Responder, {upstream = 'host/registry', repo = 'host/registry'}: {upstream?: string; repo?: string} = {}) {
  const {openSubmission} = await import('./dist/submission.js')
  const calls: CliCall[] = []
  const cli = async (args: string[], {stdin}: {stdin?: string} = {}) => {
    calls.push({args, stdin})
    return respond(args, stdin)
  }
  const body = '## submission body'
  const publish = () => openSubmission(cli, submissionBaseline(upstream), repo, {'plugins/packages/a.b/plugin.json': {id: 'a.b'}}, 'Publish a.b', body, {id: 'a.b', version: '1.0.0'} as unknown as import('@bilimusic/plugin-sdk').PluginManifest)
  return {body, calls, publish}
}

function branchOf(calls: CliCall[]): string {
  const graphql = calls.find(call => call.args[1] === 'graphql')
  assert.ok(graphql && graphql.stdin)
  return JSON.parse(graphql.stdin).variables.input.branch.branchName as string
}

function baseResponder(overrides: Responder): Responder {
  return (args, stdin) => {
    if (args[1] === 'user') return JSON.stringify({login: 'host'})
    if (args[1] === 'graphql') return graphqlReply
    if (args[1].endsWith('/git/refs')) return '{}'
    return overrides(args, stdin)
  }
}

for (const failure of ['GitHub CLI failed: HTTP 500: Internal Server Error (https://api.github.com/graphql)', 'GitHub CLI failed: GraphQL: Something went wrong (createCommitOnBranch)']) {
  test(`openSubmission retries once through REST after a transient failure: ${failure}`, async () => {
    const {calls, publish} = await runSubmission(
      baseResponder((args, stdin) => {
        if (args[0] === 'pr') throw new Error(failure)
        if (args[1].startsWith('repos/host/registry/pulls?head=')) return ''
        if (args[1] === 'repos/host/registry/pulls' && args.includes('POST')) {
          assert.ok(stdin)
          assert.deepEqual(JSON.parse(stdin), {title: 'Publish a.b', body: '## submission body', head: `host:${branchOf(calls)}`, base: 'main'})
          return JSON.stringify({html_url: pullUrl})
        }
        throw new Error(`Unexpected ${args.join(' ')}`)
      })
    )
    assert.equal(await publish(), pullUrl)
    const rest = calls.find(call => call.args[1] === 'repos/host/registry/pulls')
    assert.ok(rest)
    assert.ok(rest.args.includes('Accept: application/vnd.github.v3+json'))
    assert.ok(!rest.args.includes('X-GitHub-Api-Version: 2022-11-28'))
    assert.ok(!calls.some(call => call.args.includes('DELETE')))
  })
}

test('openSubmission returns the existing pull request instead of duplicating it', async () => {
  let lookups = 0
  const {calls, publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: a pull request for branch "plugins/a.b/1.0.0-abcd1234" into branch "main" already exists')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) {
        lookups++
        return pullUrl
      }
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  assert.equal(await publish(), pullUrl)
  assert.equal(lookups, 1)
  assert.ok(!calls.some(call => call.args[1] === 'repos/host/registry/pulls'))
  assert.ok(!calls.some(call => call.args.includes('DELETE')))
})

test('openSubmission treats a REST 422 already-exists response as success', async () => {
  let lookups = 0
  const {publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: HTTP 500: Internal Server Error')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) {
        lookups++
        return lookups === 1 ? '' : pullUrl
      }
      if (args[1] === 'repos/host/registry/pulls') throw new Error('GitHub CLI failed: HTTP 422: Validation Failed (https://api.github.com/repos/host/registry/pulls) A pull request already exists for host:plugins/a.b/1.0.0-abcd1234.')
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  assert.equal(await publish(), pullUrl)
  assert.equal(lookups, 2)
})

test('openSubmission keeps the branch when GitHub reports an existing pull request it cannot find', async () => {
  let lookups = 0
  const {calls, publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: HTTP 500: Internal Server Error')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) {
        lookups++
        return ''
      }
      if (args[1] === 'repos/host/registry/pulls') throw new Error('GitHub CLI failed: HTTP 422: Validation Failed (https://api.github.com/repos/host/registry/pulls) A pull request already exists for host:plugins/a.b/1.0.0-abcd1234.')
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  await assert.rejects(publish, (error: Error) => {
    assert.match(error.message, /already exists but could not be located; branch left in place\./u)
    assert.match(error.message, /HTTP 422/u)
    return true
  })
  assert.equal(lookups, 2)
  assert.ok(!calls.some(call => call.args.includes('DELETE')))
})

test('openSubmission removes the unused branch after a non-transient failure', async () => {
  const {calls, publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: HTTP 422: Validation Failed (https://api.github.com/repos/host/registry/pulls)')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) return ''
      if (args[1].startsWith('repos/host/registry/git/refs/heads/') && args.includes('DELETE')) return ''
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  await assert.rejects(publish, (error: Error) => {
    assert.match(error.message, /HTTP 422/)
    assert.match(error.message, /Branch was removed; rerun the publish command\./u)
    assert.doesNotMatch(error.message, /Retry:/u)
    assert.doesNotMatch(error.message, /Branch: /u)
    return true
  })
  assert.ok(!calls.some(call => call.args[1] === 'repos/host/registry/pulls'))
  const deletions = calls.filter(call => call.args.includes('DELETE'))
  assert.equal(deletions.length, 1)
  assert.equal(deletions[0].args[1], `repos/host/registry/git/refs/heads/${branchOf(calls).split('/').map(encodeURIComponent).join('/')}`)
})

test('openSubmission keeps the branch when the duplicate lookup fails', async () => {
  const {calls, publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: HTTP 502: Bad Gateway')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) throw new Error('GitHub CLI failed: HTTP 502: Bad Gateway')
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  await assert.rejects(publish, (error: Error) => {
    assert.match(error.message, /Pull request lookup failed; branch left in place for manual recovery\./u)
    assert.match(error.message, /Branch: host\/registry plugins\/a\.b\//u)
    assert.match(error.message, /Retry: gh api repos\/host\/registry\/pulls -f head=host:plugins\/a\.b\//u)
    return true
  })
  assert.ok(!calls.some(call => call.args.includes('DELETE')))
  assert.ok(!calls.some(call => call.args[1] === 'repos/host/registry/pulls'))
})

test('openSubmission keeps the branch when the duplicate lookup throws', async () => {
  const {calls, publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: a pull request for branch "plugins/a.b/1.0.0-abcd1234" into branch "main" already exists')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) throw new Error('GitHub CLI failed: HTTP 502: Bad Gateway')
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  await assert.rejects(publish, (error: Error) => {
    assert.match(error.message, /already exists/u)
    assert.match(error.message, /Pull request lookup failed; branch left in place for manual recovery\./u)
    assert.match(error.message, /Retry: gh api repos\/host\/registry\/pulls -f head=host:plugins\/a\.b\//u)
    return true
  })
  assert.ok(!calls.some(call => call.args.includes('DELETE')))
})

test('openSubmission reports a failed cleanup without hiding the submit failure', async () => {
  const {publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: HTTP 500: Internal Server Error')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) return ''
      if (args[1] === 'repos/host/registry/pulls') throw new Error('GitHub CLI failed: HTTP 422: Validation Failed')
      if (args[1].startsWith('repos/host/registry/git/refs/heads/')) throw new Error('GitHub CLI failed: HTTP 403: Resource not accessible')
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  await assert.rejects(publish, (error: Error) => {
    assert.match(error.message, /HTTP 500: Internal Server Error/u)
    assert.match(error.message, /REST fallback failed: GitHub CLI failed: HTTP 422/u)
    assert.match(error.message, /Branch cleanup failed: GitHub CLI failed: HTTP 403/u)
    assert.match(error.message, /Retry: gh api repos\/host\/registry\/pulls -f head=/u)
    return true
  })
})

test('openSubmission keeps the branch when both attempts fail transiently', async () => {
  const {calls, publish} = await runSubmission(
    baseResponder(args => {
      if (args[0] === 'pr') throw new Error('GitHub CLI failed: HTTP 500: Internal Server Error')
      if (args[1].startsWith('repos/host/registry/pulls?head=')) return ''
      if (args[1] === 'repos/host/registry/pulls') throw new Error('GitHub CLI failed: HTTP 502: Bad Gateway')
      throw new Error(`Unexpected ${args.join(' ')}`)
    })
  )
  await assert.rejects(publish, (error: Error) => {
    assert.match(error.message, /REST fallback failed: GitHub CLI failed: HTTP 502/u)
    assert.match(error.message, /Branch: host\/registry plugins\/a\.b\//u)
    assert.match(error.message, /Commit: c0ffee/u)
    assert.match(error.message, /Retry: gh api repos\/host\/registry\/pulls/u)
    return true
  })
  assert.equal(calls.filter(call => call.args[1].startsWith('repos/host/registry/pulls?head=')).length, 2)
  assert.ok(!calls.some(call => call.args.includes('DELETE')))
})

test('openSubmission prefixes the head branch with the fork owner', async () => {
  const {body, calls, publish} = await runSubmission(
    args => {
      if (args[1] === 'user') return JSON.stringify({login: 'host'})
      if (args[1] === 'repos/host/registry') return JSON.stringify({full_name: 'host/registry', parent: {id: 1}})
      if (args[1].endsWith('/git/refs')) return '{}'
      if (args[1] === 'graphql') return graphqlReply
      if (args[0] === 'pr') return pullUrl
      throw new Error(`Unexpected ${args.join(' ')}`)
    },
    {upstream: 'licpp/registry', repo: 'licpp/registry'}
  )
  assert.equal(await publish(), pullUrl)
  const pr = calls.find(call => call.args[0] === 'pr')
  assert.ok(pr)
  assert.equal(pr.args[pr.args.indexOf('--head') + 1], `host:${branchOf(calls)}`)
  assert.equal(pr.stdin, body)
})
