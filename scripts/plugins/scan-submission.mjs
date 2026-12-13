import {lstat, readFile, readdir, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual, parseArgs} from 'node:util'
import {parse as parseJavaScript} from 'acorn'
import {parse as parseHtml} from 'parse5'
import {EVENTS, METHODS} from '../../packages/plugin-sdk/contract.mjs'
import {downloadReleaseAsset} from '../../packages/plugin-tools/dist/release-asset.js'
import {readSourceAuthors, verifyExecutableManifest} from './catalog.mjs'
import {assetLimit, compareVersions, executablePackageLimit, getAssetPaths, packageLimit, validatePluginEntry, sourcePluginPublisher} from './schema.mjs'

const protectedFiles = ['organizations.json', 'registry.json']
const tauriGlobals = new Set(['__TAURI__', '__TAURI_INTERNALS__'])
const sdkPermissions = new Map(Object.entries(METHODS).map(([method, definition]) => [method, definition.permission]))
const token = /\b(?:gh[pousr]|npm|github_pat)_[a-z0-9_]{20,}\b/iu
const awsKey = /\bAKIA[A-Z0-9]{16}\b/iu
const beginToken = /\bbegin /giu
const wordCharacter = /\w/
const keyCharacter = /[A-Za-z0-9]/
// `\bBEGIN (?:[A-Z0-9]+ )*PRIVATE KEY\b` has nested quantifiers. Scan the
// space-separated words instead: every word before PRIVATE must be non-empty
// and followed by a single space, which is exactly what the repetition means.
// Skipping to the end of a failed run keeps the scan linear: a later BEGIN
// inside that run would have been reached by the same word walk.
function hasPrivateKeyMaterial(source) {
  beginToken.lastIndex = 0
  let match = beginToken.exec(source)
  while (match) {
    let cursor = match.index + match[0].length
    let found = false
    for (;;) {
      if (source.slice(cursor, cursor + 'private key'.length).toLowerCase() === 'private key' && !wordCharacter.test(source[cursor + 'private key'.length] ?? '')) {
        found = true
        break
      }
      const start = cursor
      while (keyCharacter.test(source[cursor] ?? '')) cursor++
      if (cursor === start || source[cursor] !== ' ') break
      cursor++
    }
    if (found) return true
    beginToken.lastIndex = Math.max(match.index + 1, cursor)
    match = beginToken.exec(source)
  }
  return false
}
const includesScope = (older, newer) => Array.isArray(newer) && newer.every(value => older.includes(value))
const coversPath = (older, newer) => (older.endsWith('/') ? newer.startsWith(older) : newer === older || newer.startsWith(older + '/'))

async function readBounded(path, max = packageLimit, optional = false) {
  const stat = await lstat(path).catch(error => {
    if (optional && error.code === 'ENOENT') return undefined
    throw error
  })
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > max) throw new Error('Expected a regular file within the size limit')
  return readFile(path)
}

async function loadRegistry(source) {
  const authors = new Map((await readSourceAuthors(source)).map(author => [author.id, author]))
  const directory = join(source, 'packages')
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid packages directory')
  const plugins = new Map()
  for (const name of (await readdir(directory)).sort()) {
    const folder = join(directory, name)
    if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid plugin folder')
    const plugin = JSON.parse(await readBounded(join(folder, 'plugin.json')))
    validatePluginEntry(plugin, false, 'source')
    if (plugin.id !== name) throw new Error('Invalid plugin identity')
    sourcePluginPublisher(plugin, authors)
    plugins.set(plugin.id, plugin)
  }
  return {authors, plugins}
}

function scopeCovers(previous = {}, next = {}) {
  return Object.entries(previous).every(([key, older]) => {
    const newer = next[key]
    if (key === 'allow') {
      return Array.isArray(newer) && newer.every(row => row.methods.every(method => older.some(old => row.origin === old.origin && coversPath(old.pathPrefix, row.pathPrefix) && old.methods.includes(method))))
    }
    if (Array.isArray(older)) return includesScope(older, newer)
    if (typeof older === 'number') return typeof newer === 'number' && newer <= older
    return isDeepStrictEqual(older, newer)
  })
}

const coversPlatforms = (before, after) => after.every(platform => before.includes(platform))

export function permissionDiff(before, after) {
  const asMap = release =>
    new Map(
      release?.permissions.map(entry => {
        const permission = typeof entry === 'string' ? {name: entry} : entry
        return [permission.name, {...permission, required: permission.required ?? true, platforms: permission.platforms ?? release.platforms}]
      })
    )
  const oldPermissions = asMap(before)
  const newPermissions = asMap(after)
  const rows = []
  for (const name of new Set([...oldPermissions.keys(), ...newPermissions.keys()])) {
    const old = oldPermissions.get(name)
    const next = newPermissions.get(name)
    if (isDeepStrictEqual(old, next)) continue
    const expanded = next && (!old || (!old.required && next.required) || !coversPlatforms(old.platforms, next.platforms) || !scopeCovers(old.scope, next.scope))
    rows.push({name, before: old, after: next, change: expanded ? 'expanded' : next ? 'changed / narrowed' : 'removed'})
  }
  if (!before || !after) return rows
  const oldPlatforms = [...before.platforms].sort()
  const newPlatforms = [...after.platforms].sort()
  if (!isDeepStrictEqual(oldPlatforms, newPlatforms)) {
    rows.push({name: 'Platforms', before: oldPlatforms, after: newPlatforms, change: coversPlatforms(oldPlatforms, newPlatforms) ? 'narrowed' : 'expanded'})
  }
  const required = release => new Map((release.dependencies ?? []).filter(dep => !dep.optional).map(dep => [dep.id, {...dep, platforms: dep.platforms ?? release.platforms}]))
  const oldDependencies = required(before)
  const newDependencies = required(after)
  for (const id of new Set([...oldDependencies.keys(), ...newDependencies.keys()])) {
    const old = oldDependencies.get(id)
    const next = newDependencies.get(id)
    if (isDeepStrictEqual(old, next)) continue
    const expanded = next && (!old || old.range !== next.range || !coversPlatforms(old.platforms, next.platforms))
    rows.push({name: `Dependency: ${id}`, before: old, after: next, change: expanded ? 'expanded' : next ? 'narrowed' : 'removed'})
  }
  return rows
}

function member(node) {
  if (node?.type !== 'MemberExpression') return undefined
  return node.computed ? node.property.value : node.property.name
}

function* walk(root, children) {
  const stack = [root]
  while (stack.length) {
    const node = stack.pop()
    yield node
    for (const child of children(node)) stack.push(child)
  }
}

function jsChildren(node) {
  return Object.values(node).flatMap(value => (Array.isArray(value) ? value.filter(entry => entry?.type) : value?.type ? [value] : []))
}

function scanJs(source, declared, add) {
  let tree
  try {
    tree = parseJavaScript(source, {ecmaVersion: 'latest', sourceType: 'module'})
  } catch {
    add('Invalid JavaScript')
    return
  }
  const sdkRoots = new Set(['sdk'])
  const namespaces = new Map()
  for (const node of walk(tree, jsChildren)) {
    const activation = node.type === 'FunctionDeclaration' && node.id?.name === 'activate' ? node : node.type === 'VariableDeclarator' && node.id.name === 'activate' ? node.init : undefined
    const argument = activation?.params?.[0]
    if (argument?.type === 'Identifier') sdkRoots.add(argument.name)
  }
  const bindings = [...walk(tree, jsChildren)].filter(node => node.type === 'VariableDeclarator')
  const bindNamespace = (pattern, name) => {
    if (pattern?.type === 'Identifier') namespaces.set(pattern.name, name)
  }
  for (let changed = true; changed;) {
    const before = sdkRoots.size + namespaces.size
    for (const {id, init} of bindings) {
      if (sdkRoots.has(init?.name)) {
        if (id.type === 'Identifier') sdkRoots.add(id.name)
        if (id.type === 'ObjectPattern') for (const part of id.properties) bindNamespace(part.value, part.key?.name)
      } else if (sdkRoots.has(init?.object?.name)) {
        bindNamespace(id, member(init))
      }
    }
    changed = before !== sdkRoots.size + namespaces.size
  }
  for (const node of walk(tree, jsChildren)) {
    if (tauriGlobals.has(node.name) || tauriGlobals.has(node.value)) add('Direct Tauri access')
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression') continue
    const {callee} = node
    const target = callee.type === 'SequenceExpression' ? callee.expressions.at(-1) : callee
    const called = target.name ?? member(target)
    if (called === 'eval' || called === 'Function') add('Dynamic JavaScript execution')
    const object = callee.object
    const namespace = sdkRoots.has(object?.object?.name) ? member(object) : namespaces.get(object?.name)
    const permission = sdkPermissions.get(`${namespace}.${called}`)
    if (permission && !declared.has(permission)) add(`SDK call requires ${permission}`)
    if (called === 'on' && sdkRoots.has(object?.name)) {
      const event = node.arguments[0]?.value
      const required = Object.hasOwn(EVENTS, event) && EVENTS[event]
      if (required && !declared.has(required)) add(`SDK event requires ${required}`)
    }
  }
}

function scanHtml(source, add) {
  for (const node of walk(parseHtml(source), node => [...(node.childNodes ?? []), ...(node.content ? [node.content] : [])])) {
    const attributes = node.attrs ?? []
    if (node.tagName === 'script' && (!attributes.some(attr => attr.name === 'src' && attr.value.trim()) || node.childNodes?.some(child => child.value?.trim()))) {
      add('Inline script')
    }
    if (attributes.some(attr => /^on[a-z]/iu.test(attr.name))) add('Inline event handler')
    if (attributes.some(attr => attr.name === 'srcdoc' || /^javascript:/iu.test([...attr.value].filter(character => character.codePointAt(0) > 32).join('')))) add('Inline executable URL or frame')
  }
}

export function isLevelZeroIconTheme({manifest, files}) {
  const declarations = manifest.contributes?.iconThemes
  if (manifest.entry !== null || manifest.permissions.length || manifest.dependencies?.length || Object.keys(manifest.contributes ?? {}).length !== 1 || !declarations?.length) return false
  const entries = new Set(declarations.map(theme => theme.entry))
  return [...files.keys()].every(path => path === 'manifest.json' || entries.has(path) || /^(?:themes|icons)\/(?:LICENSE|NOTICE)\.txt$/.test(path))
}

export function scanArchive({manifest, files}) {
  const failures = new Set()
  const warnings = []
  const declared = new Set(manifest.permissions.map(permission => permission.name))
  for (const [path, bytes] of files) {
    if (!/\.(?:[cm]?js|html?|css)$/iu.test(path)) continue
    let source
    try {
      source = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
    } catch {
      failures.add(`${path}: Invalid UTF-8`)
      continue
    }
    const add = message => failures.add(`${path}: ${message}`)
    if (token.test(source) || awsKey.test(source) || hasPrivateKeyMaterial(source)) add('Potential hardcoded credential')
    if (/\.(?:[cm]?js)$/iu.test(path)) {
      scanJs(source, declared, add)
      if ((source.match(/\\x[0-9a-f]{2}/giu)?.length ?? 0) >= 25 || /[^\n\r]{30000}/u.test(source)) warnings.push(`${path}: possible obfuscation or very long bundled lines. Compare with the source repository.`)
    } else if (/\.html?$/iu.test(path)) {
      scanHtml(source, add)
    } else if (/url\(\s*(?:['"]\s*|)javascript:/iu.test(source)) {
      add('Inline executable CSS URL')
    }
  }
  return {failures: [...failures], warnings}
}

const sameBytes = (one, two) => one?.equals(two ?? Buffer.alloc(0)) ?? !two
const resultFor = (classification, failures, warnings, checks) => ({classification, failures, warnings, checks})

async function checkAssets(source, plugin) {
  for (const path of getAssetPaths(plugin)) {
    for (const directory of ['assets', `assets/${plugin.id}`]) {
      if (!(await lstat(join(source, directory))).isDirectory()) throw new Error('Invalid registry asset directory')
    }
    const bytes = await readBounded(join(source, path), assetLimit)
    const valid = path.endsWith('.png') ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' : path.endsWith('.webp') ? bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' : bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    if (!valid) throw new Error('Invalid plugin registry image')
  }
}

export async function scanSubmission({baseline, source, allowOrganizationUpdates = false, fetchAsset}) {
  const failures = []
  const warnings = []
  const checks = []
  let classification = 'routine-update'
  try {
    for (const file of protectedFiles) {
      const [before, after] = await Promise.all([baseline, source].map(directory => readBounded(join(directory, file), packageLimit, true)))
      if (!sameBytes(before, after)) failures.push(`Protected file changed: ${file}`)
    }
    if (failures.length) return resultFor(classification, failures, warnings, checks)
    const [before, after] = await Promise.all([baseline, source].map(loadRegistry))
    for (const id of before.authors.keys()) if (!after.authors.has(id)) failures.push('An existing author cannot be removed')
    for (const id of before.plugins.keys()) if (!after.plugins.has(id)) failures.push('An existing plugin cannot be removed')
    let escalated = false
    let newPlugin = false
    let iconOnly = true
    let validatedIconReleases = 0
    for (const [id, author] of after.authors) {
      const previous = before.authors.get(id)
      if (isDeepStrictEqual(previous, author)) continue
      if ((author.organization || previous?.organization) && !allowOrganizationUpdates) failures.push(`${id}: reserved organization namespace`)
      if (previous) {
        escalated = true
        iconOnly = false
      } else newPlugin = true
      checks.push({id, ownership: {organization: author.organization, maintainers: author.maintainers}})
    }
    for (const [id, plugin] of after.plugins) {
      const previous = before.plugins.get(id)
      const author = after.authors.get(plugin.author)
      const oldAuthor = before.authors.get(previous?.author)
      await checkAssets(source, plugin)
      for (const old of previous?.releases ?? []) {
        if (old.releaseUrl) continue
        const executable = old.format === 'bmplugin/1'
        const file = join('packages', id, `${old.version}.${executable ? 'bmplugin' : 'json'}`)
        const [original, candidate] = await Promise.all([baseline, source].map(directory => readBounded(join(directory, file), executable ? executablePackageLimit : packageLimit)))
        if (!sameBytes(original, candidate)) failures.push(`${id}@${old.version}: historical package bytes changed`)
      }
      if (previous && isDeepStrictEqual(previous, plugin) && isDeepStrictEqual(oldAuthor, author)) continue
      if ((author.organization || oldAuthor?.organization) && !allowOrganizationUpdates) failures.push(`${id}: reserved organization namespace`)
      if (!previous || !oldAuthor) newPlugin = true
      if (previous && (previous.author !== plugin.author || previous.publisher !== plugin.publisher || !isDeepStrictEqual(previous.maintainers, plugin.maintainers))) escalated = true
      const releases = new Map(plugin.releases.map(release => [release.version, release]))
      const oldReleases = new Map(previous?.releases.map(release => [release.version, release]))
      for (const [version, old] of oldReleases) {
        if (!isDeepStrictEqual(old, releases.get(version))) failures.push(`${id}@${version}: historical release metadata changed or removed`)
      }
      const ownership = {organization: author.organization, maintainers: plugin.maintainers ?? author.maintainers, repository: plugin.repository, supportUrl: plugin.supportUrl}
      const added = plugin.releases.filter(release => !oldReleases.has(release.version))
      if (!added.length) {
        checks.push({id, ownership})
        iconOnly = false
      }
      for (const release of added) {
        const label = `${id}@${release.version}`
        const latest = previous?.releases[0]
        if (latest && compareVersions(release.version, latest.version) <= 0) failures.push(`${label}: new version must be newer than current release`)
        const rows = permissionDiff(latest, release)
        if (rows.some(row => row.change === 'expanded')) escalated = true
        checks.push({id: label, ownership, rows})
        if (!release.releaseUrl) {
          failures.push(`${label}: new releases require a hosted .bmplugin asset`)
          continue
        }
        try {
          const bytes = await downloadReleaseAsset(release, fetchAsset)
          const archive = await verifyExecutableManifest(bytes, plugin, release)
          if (plugin.category === 'theme' && isLevelZeroIconTheme(archive)) validatedIconReleases++
          else iconOnly = false
          const scan = scanArchive(archive)
          failures.push(...scan.failures.map(message => `${label}: ${message}`))
          warnings.push(...scan.warnings.map(message => `${label}: ${message}`))
        } catch (error) {
          // Package parsers can include snippets from untrusted input in their errors.
          const safe = /^(?:Release asset .+|Invalid Release asset URL|Too many Release asset redirects|Executable manifest differs from publication: .+)$/u
          failures.push(`${label}: ${safe.test(error.message) ? error.message : 'Invalid Release archive or manifest'}`)
        }
      }
    }
    classification = iconOnly && validatedIconReleases && !escalated && !failures.length && !warnings.length ? 'L0' : newPlugin ? 'new-plugin' : escalated ? 'permission-escalation' : 'routine-update'
  } catch (error) {
    failures.push(/^Invalid (?:organization author authorization|plugin publisher namespace|registry asset directory|plugin registry image|[^\n]+ fields)$/u.test(error.message) ? error.message : 'Invalid registry metadata, layout, or referenced files')
  }
  return resultFor(classification, failures, warnings, checks)
}

function escapeMarkdown(value) {
  return String(value)
    .replace(/[&<>`|@\\[\]*_]/gu, character => `&#${character.codePointAt(0)};`)
    .replace(/[\r\n]/gu, ' ')
}

export function submissionReport({classification, failures, warnings, checks}) {
  const lines = ['<!-- bilimusic-submission-scan -->', '## 插件投稿体检', '', `**分级** \`${classification}\` · ${failures.length ? '检查失败' : classification === 'L0' ? '通过自动技术审查' : classification === 'routine-update' ? '可快速审阅' : '需要维护者人工审阅'}`]
  for (const [heading, messages] of [
    ['阻断项', failures],
    ['人工复核提示', warnings]
  ]) {
    if (messages.length) lines.push('', `### ${heading}`, '', ...messages.map(message => `- ${escapeMarkdown(message)}`))
  }
  for (const {id, ownership, rows} of checks) {
    lines.push('', `### ${escapeMarkdown(id)}`, '', '归属信息')
    for (const [key, value] of Object.entries(ownership)) if (value) lines.push(`- ${key} · ${escapeMarkdown(typeof value === 'string' ? value : JSON.stringify(value))}`)
    if (!Object.values(ownership).some(Boolean)) lines.push('- 社区作者')
    if (rows?.length) {
      lines.push('', '| 权限或范围 | 原版本 | 投稿版本 | 变化 |', '| --- | --- | --- | --- |')
      for (const row of rows) lines.push(`| ${escapeMarkdown(row.name)} | ${escapeMarkdown(JSON.stringify(row.before) ?? '—')} | ${escapeMarkdown(JSON.stringify(row.after) ?? '—')} | ${row.change} |`)
    } else if (rows) lines.push('', '权限范围无变化。')
  }
  return lines.join('\n') + '\n'
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const {values} = parseArgs({
    options: {
      baseline: {type: 'string'},
      source: {type: 'string'},
      report: {type: 'string'},
      'allow-organization-updates': {type: 'boolean'}
    }
  })
  if (!values.baseline || !values.source) throw new Error('Supply --baseline and --source registry directories')
  const result = await scanSubmission({baseline: values.baseline, source: values.source, allowOrganizationUpdates: values['allow-organization-updates']})
  const report = submissionReport(result)
  if (values.report) await writeFile(values.report, report)
  else console.log(report)
  process.exitCode = result.failures.length ? 1 : 0
}
