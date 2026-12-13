import {validateReleaseUrl} from '../../packages/plugin-tools/dist/release-asset.js'
import applicationRoutes from '../../src/services/applicationServiceRoutes.json' with {type: 'json'}
import {PLUGIN_PLATFORMS} from '../../packages/plugin-sdk/contract.mjs'
import {INTRODUCED_IN, NAME_MAX_BYTES, SCOPE_MAX_BYTES} from '../../packages/plugin-sdk/permissions.mjs'
import {validMinimumWebView} from '../../packages/plugin-sdk/webview.mjs'

export const platforms = PLUGIN_PLATFORMS
export const packageLimit = 64 * 1024
export const catalogLimit = 2 * 1024 * 1024
export const assetLimit = 3 * 1024 * 1024
export const trustLimit = 4096
export const executablePackageLimit = 16 * 1024 * 1024

const idSegment = '[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?'
const publisherPattern = new RegExp(`^${idSegment}$`)
const pluginPattern = new RegExp(`^${idSegment}\\.${idSegment}$`)
const versionPattern = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/
const providers = {
  'bilimusic.bili': ['rankedList', 'bilibili'],
  'bilimusic.qq': ['rankedList', 'qq'],
  'bilimusic.netease': ['rankedList', 'netease'],
  'bilimusic.daily': ['recommendation', 'netease'],
  'bilimusic.feed': ['recommendation', 'bilibili']
}
const builtinConnections = new Set(['bilibili', 'netease'])
const builtinRoutes = Object.keys(applicationRoutes)

function requireValue(valid, field) {
  if (!valid) throw new Error(`Invalid ${field}`)
}

function validateFields(value, field, required, optional = []) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), field)
  requireValue(
    required.every(key => Object.hasOwn(value, key)),
    `${field} fields`
  )
  requireValue(
    Object.keys(value).every(key => required.includes(key) || optional.includes(key)),
    `${field} fields`
  )
}

function validateText(value, field, limit) {
  requireValue(typeof value === 'string' && value === value.trim() && value.length > 0 && [...value].length <= limit, field)
  requireValue(!/\p{Cc}/u.test(value), field)
}

function validatePattern(value, pattern, field) {
  requireValue(typeof value === 'string' && value === value.trim() && pattern.test(value), field)
}

// Equivalent to `^[a-z]+(?:\.[a-z]+)+$`: lowercase segments joined by single
// dots with at least two segments. Checked without a nested quantifier.
function validatePermissionName(value) {
  requireValue(typeof value === 'string' && value === value.trim() && /^[a-z.]+$/u.test(value) && value.includes('.') && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..'), 'release permission name')
}

function validateList(value, field, limit, validateItem, min = 0) {
  requireValue(Array.isArray(value) && value.length >= min && value.length <= limit, field)
  requireValue(new Set(value).size === value.length, `duplicate ${field}`)
  value.forEach(validateItem)
}

function validateVersion(value, field = 'version') {
  validatePattern(value, versionPattern, field)
}

export function compareVersions(left, right) {
  const leftParts = left.split('.').map(Number)
  const rightParts = right.split('.').map(Number)
  return leftParts[0] - rightParts[0] || leftParts[1] - rightParts[1] || leftParts[2] - rightParts[2]
}

export function validatePluginManifest(value) {
  validateFields(value, 'plugin manifest', ['schemaVersion', 'id', 'version', 'contribution'])
  requireValue(value.schemaVersion === 1, 'plugin manifest schemaVersion')
  validatePattern(value.id, pluginPattern, 'plugin id')
  validateVersion(value.version)

  const declared = value.contribution
  if (declared?.kind === 'theme') {
    validateFields(declared, 'theme contribution', ['kind', 'tokens'])
    validateFields(declared.tokens, 'theme tokens', ['accent'])
    validatePattern(declared.tokens.accent, /^#[0-9a-fA-F]{6}$/, 'theme accent')
    requireValue(!Object.hasOwn(providers, value.id), 'reserved first-party contribution')
  } else {
    validateFields(declared, 'provider contribution', ['kind', 'provider'])
    const expected = providers[value.id]
    requireValue(expected && declared.kind === expected[0] && declared.provider === expected[1], 'reserved built-in provider')
  }
  return value
}

export function contributionCategory(contribution) {
  return contribution.kind === 'rankedList' ? 'hot-search' : contribution.kind
}

export function contributionPermissions(contribution) {
  return contribution.kind === 'recommendation' ? ['recommendation-account'] : []
}

function validateHttps(value, field) {
  validateText(value, field, 400)
  requireValue(httpsLocation(value) && !new URL(value).port, field)
}

function validateMaintainers(value) {
  validateList(
    value,
    'maintainers',
    20,
    person => {
      validateFields(person, 'maintainer', ['name'], ['github', 'url'])
      validateText(person.name, 'maintainer name', 120)
      requireValue(!/@|(?:^|\D)\d{5,}(?:\D|$)|\bQQ\b/iu.test(person.name), 'maintainer contact')
      if (person.github !== undefined) validatePattern(person.github, /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9]|)$/iu, 'maintainer GitHub account')
      if (person.url !== undefined) validateHttps(person.url, 'maintainer URL')
    },
    1
  )
}

export function validateOrganizations(value) {
  validateFields(value, 'organizations', ['schemaVersion', 'organizations'])
  requireValue(value.schemaVersion === 1, 'organizations schemaVersion')
  const authors = new Set()
  validateList(value.organizations, 'organizations', 100, organization => {
    validateFields(organization, 'organization', ['id', 'name', 'official', 'authors'])
    validatePattern(organization.id, publisherPattern, 'organization ID')
    validateText(organization.name, 'organization name', 120)
    requireValue(typeof organization.official === 'boolean', 'official organization flag')
    validateList(
      organization.authors,
      'organization authors',
      2000,
      author => {
        validatePattern(author, publisherPattern, 'organization author ID')
        requireValue(!authors.has(author), 'duplicate organization author')
        authors.add(author)
      },
      1
    )
  })
  requireValue(new Set(value.organizations.map(org => org.id)).size === value.organizations.length, 'duplicate organization ID')
  return new Map(value.organizations.map(org => [org.id, org]))
}

export function resolveOrganization(author, organizations) {
  if (author.organization === undefined) return undefined
  const organization = organizations.get(author.organization)
  requireValue(organization?.authors.includes(author.id), 'organization author authorization')
  const {id, name, official} = organization
  return {id, name, official}
}

export function validateAuthor(value, source = false) {
  // Array iteration in the wire validators must always use the strict form.
  validateFields(value, 'author', ['id', 'name', 'description'], source === true ? ['homepage', 'organization', 'maintainers'] : ['homepage'])
  validatePattern(value.id, publisherPattern, 'author id')
  validateText(value.name, 'author name', 120)
  validateText(value.description, 'author description', 600)
  if (value.homepage !== undefined) {
    validateText(value.homepage, 'author homepage', 400)
    requireValue(Buffer.byteLength(value.homepage) <= 400, 'author homepage length')
    const homepage = new URL(value.homepage)
    requireValue(homepage.protocol === 'https:' && !homepage.username && !homepage.password, 'author homepage')
  }
  if (value.organization !== undefined) validatePattern(value.organization, publisherPattern, 'organization ID')
  if (value.maintainers !== undefined) validateMaintainers(value.maintainers)
}

export function validateOwnership(value) {
  validateFields(value, 'plugin ownership', [], ['repository', 'supportUrl', 'maintainers'])
  if (value.repository !== undefined) validateHttps(value.repository, 'source repository')
  if (value.supportUrl !== undefined) validateHttps(value.supportUrl, 'support URL')
  if (value.maintainers !== undefined) validateMaintainers(value.maintainers)
}

export function validateIndexOrganization(value) {
  const {id, name, official} = value ?? {}
  validateFields(value, 'index organization', ['id', 'name', 'official'])
  validatePattern(id, publisherPattern, 'organization ID')
  validateText(name, 'organization name', 120)
  requireValue(typeof official === 'boolean', 'official organization flag')
}
function validateAssetPath(value, pluginId) {
  validateText(value, 'asset path', 240)
  const prefix = `assets/${pluginId}/`
  requireValue(value.startsWith(prefix), 'asset owner')
  validatePattern(value.slice(prefix.length), /^[a-z0-9][a-z0-9-]{0,63}\.(?:png|jpe?g|webp)$/, 'asset file name')
}

function validateRelease(value, published, executable = false, source = false) {
  const fields = ['version', 'minAppVersion', 'platforms', 'permissions', 'changelog']
  if (executable) fields.push('format', 'hostApiVersion')
  const hosted = source && executable && Object.hasOwn(value, 'releaseUrl')
  if (published || hosted) fields.push('sha256', 'size')
  if (hosted) fields.push('releaseUrl')
  validateFields(value, 'release', fields, executable ? ['dependencies', 'minWebView'] : [])
  if (hosted) validateReleaseUrl(value.releaseUrl)
  validateVersion(value.version)
  validateVersion(value.minAppVersion, 'minAppVersion')
  validateList(
    value.platforms,
    'release platforms',
    platforms.length,
    entry => {
      requireValue(platforms.includes(entry), 'release platform')
    },
    1
  )
  if (executable) {
    requireValue(value.format === 'bmplugin/1' && [1, 2].includes(value.hostApiVersion), 'executable package format and SDK version')
    if (value.dependencies !== undefined) {
      requireValue(value.hostApiVersion === 2, 'SDK version for dependencies')
      validateList(value.dependencies, 'release dependencies', 24, entry => {
        validateFields(entry, 'dependency', ['id', 'range'], ['optional', 'platforms'])
        validatePattern(entry.id, pluginPattern, 'dependency id')
        validateText(entry.range, 'dependency version range', 160)
        requireValue(entry.optional === undefined || typeof entry.optional === 'boolean', 'optional dependency')
        if (entry.platforms !== undefined) validateList(entry.platforms, 'dependency platforms', platforms.length, platform => requireValue(value.platforms.includes(platform), 'dependency platform'), 1)
      })
      requireValue(new Set(value.dependencies.map(entry => entry.id)).size === value.dependencies.length, 'duplicate dependency')
    }
    validateList(value.permissions, 'release permissions', 64, entry => {
      validateFields(entry, 'release permission', ['name'], ['required', 'platforms', 'scope'])
      validatePermissionName(entry.name)
      requireValue(Buffer.byteLength(entry.name, 'utf8') <= NAME_MAX_BYTES, 'release permission name length')
      requireValue(Object.hasOwn(INTRODUCED_IN, entry.name), 'registered release permission')
      requireValue(entry.required === undefined || typeof entry.required === 'boolean', 'required permission')
      if (entry.required !== false) requireValue(compareVersions(value.minAppVersion, INTRODUCED_IN[entry.name]) >= 0, 'release permission introduced version')
      if (entry.platforms !== undefined) validateList(entry.platforms, 'permission platforms', platforms.length, platform => requireValue(value.platforms.includes(platform), 'permission platform'), 1)
      if (entry.scope !== undefined) {
        requireValue(entry.scope !== null && typeof entry.scope === 'object' && !Array.isArray(entry.scope), 'release permission scope')
        requireValue(Buffer.byteLength(JSON.stringify(entry.scope), 'utf8') <= SCOPE_MAX_BYTES, 'release permission scope size')
      }
    })
    requireValue(new Set(value.permissions.map(permission => permission.name)).size === value.permissions.length, 'duplicate permission names')
    if (value.minWebView !== undefined) requireValue(validMinimumWebView(value.minWebView, value.platforms, value.permissions), 'release WebView requirements')
  } else {
    validateList(value.permissions, 'release permissions', 1, entry => {
      requireValue(entry === 'recommendation-account', 'release permission')
    })
  }
  validateList(value.changelog, 'release changelog', 20, entry => validateText(entry, 'changelog entry', 300), 1)
  if (published || hosted) {
    validatePattern(value.sha256, /^[0-9a-f]{64}$/, 'release sha256')
    requireValue(Number.isSafeInteger(value.size) && value.size > 0 && value.size <= (executable ? executablePackageLimit : packageLimit), 'release size')
  }
}

export function validatePluginEntry(value, published = false, format = 'legacy') {
  const source = format === 'source'
  const {repository, supportUrl, maintainers, publisher, ...wire} = value ?? {}
  if (source) validateOwnership({repository, supportUrl, maintainers})
  validateFields(source ? wire : value, 'plugin entry', ['id', 'name', 'description', 'author', 'category', 'keywords', 'releases'], ['icon', 'screenshots'])
  validatePattern(value.id, pluginPattern, 'plugin id')
  validatePattern(value.author, publisherPattern, 'author id')
  if (source && publisher !== undefined) validatePattern(publisher, publisherPattern, 'publisher id')
  requireValue(value.id.split('.')[0] === (source ? (publisher ?? value.author) : value.author), 'plugin publisher namespace')
  validateText(value.name, 'plugin name', 120)
  validateText(value.description, 'plugin description', 1000)
  requireValue((format === 'legacy' ? ['recommendation', 'hot-search', 'theme'] : ['recommendation', 'hot-search', 'theme', 'tool', 'provider']).includes(value.category), 'plugin category')
  validateList(value.keywords, 'plugin keywords', 20, entry => validateText(entry, 'keyword', 80))
  if (value.icon !== undefined) validateAssetPath(value.icon, value.id)
  if (value.screenshots !== undefined) validateList(value.screenshots, 'screenshots', 8, entry => validateAssetPath(entry, value.id))
  validateList(
    value.releases,
    'plugin releases',
    100,
    entry => {
      if (format !== 'legacy' && entry.format === 'bmplugin/1') {
        validateRelease(entry, published, true, source)
      } else if (format === 'v3') {
        const {format, hostApiVersion, ...legacy} = entry
        requireValue(format === 'declaration/1' && hostApiVersion === 1, 'legacy format in v3 catalogue')
        validateRelease(legacy, published)
      } else {
        validateRelease(entry, published)
      }
    },
    1
  )
  const versions = value.releases.map(release => release.version)
  requireValue(
    versions.every((version, index) => index === 0 || compareVersions(versions[index - 1], version) > 0),
    'release version order'
  )
}

// Delegation is source-only. The signed author field remains the owning namespace.
export function sourcePluginPublisher(plugin, authors) {
  const author = authors.get(plugin.author)
  const publisher = authors.get(plugin.publisher ?? plugin.author)
  requireValue(author && publisher && (author === publisher || (author.organization && author.organization.id === publisher.organization?.id)), 'plugin publisher namespace')
  return publisher.id
}

export function validateRevocations(value, plugins) {
  const seen = new Set()
  validateList(value, 'revocations', 2000, entry => {
    validateFields(entry, 'revocation', ['id', 'version'])
    validatePattern(entry.id, pluginPattern, 'revoked plugin id')
    validateVersion(entry.version)
    requireValue(
      plugins.some(plugin => plugin.id === entry.id && plugin.releases.some(release => release.version === entry.version)),
      'revoked plugin release'
    )
    const key = `${entry.id}/${entry.version}`
    requireValue(!seen.has(key), 'duplicate revocation')
    seen.add(key)
  })
}

export function validateCatalog(value) {
  validateFields(value, 'catalog', ['schemaVersion', 'revision', 'expiresAt', 'authors', 'plugins'], ['revoked'])
  requireValue(value.schemaVersion === 1, 'catalog schemaVersion')
  requireValue(Number.isSafeInteger(value.revision) && value.revision > 0, 'catalog revision')
  requireValue(Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0, 'catalog expiresAt')
  validateList(value.authors, 'catalog authors', 2000, validateAuthor, 1)
  validateList(value.plugins, 'catalog plugins', 2000, entry => validatePluginEntry(entry, true), 1)

  const authors = new Set(value.authors.map(author => author.id))
  const plugins = new Set(value.plugins.map(plugin => plugin.id))
  requireValue(authors.size === value.authors.length, 'duplicate authors')
  requireValue(plugins.size === value.plugins.length, 'duplicate plugins')
  requireValue(
    value.plugins.every(plugin => authors.has(plugin.author)),
    'plugin author reference'
  )
  return validateRevocations(value.revoked ?? [], value.plugins)
}

export function validateCatalogV2(value) {
  validateFields(value, 'v2 catalog', ['schemaVersion', 'signingEpoch', 'revision', 'expiresAt', 'authors', 'plugins', 'revoked'])
  requireValue(value.schemaVersion === 2, 'v2 catalog schemaVersion')
  requireValue(Number.isSafeInteger(value.signingEpoch) && value.signingEpoch >= 0, 'catalog signing epoch')
  validateList(
    value.plugins,
    'v2 catalog plugins',
    2000,
    item => {
      validateFields(item, 'v2 plugin', ['hostApiVersion', 'entry'])
      requireValue(item.hostApiVersion === 1, 'plugin host API version')
    },
    1
  )
  const catalog = {
    schemaVersion: 1,
    revision: value.revision,
    expiresAt: value.expiresAt,
    authors: value.authors,
    plugins: value.plugins.map(item => item.entry),
    revoked: value.revoked
  }
  validateCatalog(catalog)
  return catalog
}

export const desktopSnapshotLifetime = 90 * 24 * 60 * 60

export function validateDesktopTrust(value) {
  validateFields(value, 'desktop trust', ['schemaVersion', 'purpose', 'epoch', 'keyId', 'publicKey', 'notBefore', 'expiresAt'])
  requireValue(value.schemaVersion === 1 && value.purpose === 'desktop-plugins', 'desktop trust purpose')
  requireValue(Number.isSafeInteger(value.epoch) && value.epoch > 0, 'desktop trust epoch')
  requireValue(typeof value.keyId === 'string' && /^[a-f0-9]{64}$/u.test(value.keyId), 'desktop trust key identifier')
  requireValue(typeof value.publicKey === 'string', 'desktop trust public key')
  requireValue(Number.isSafeInteger(value.notBefore) && value.notBefore > 0 && Number.isSafeInteger(value.expiresAt) && value.expiresAt > value.notBefore, 'desktop trust validity')
}

export function validateCatalogV4(value) {
  const {schemaVersion, epoch, keyId, issuedAt, ...payload} = value
  requireValue(schemaVersion === 4, 'v4 catalog schemaVersion')
  requireValue(Number.isSafeInteger(epoch) && epoch > 0, 'v4 catalog epoch')
  requireValue(typeof keyId === 'string' && /^[a-f0-9]{64}$/u.test(keyId), 'v4 catalog key identifier')
  requireValue(Number.isSafeInteger(issuedAt) && issuedAt > 0 && payload.expiresAt > issuedAt && payload.expiresAt - issuedAt <= desktopSnapshotLifetime, 'v4 catalog validity')
  requireValue(!Object.hasOwn(payload, 'signingEpoch'), 'v4 catalog fields')
  validateCatalogV3({...payload, schemaVersion: 3, signingEpoch: epoch})
  return value
}

export function validateCatalogV3(value) {
  validateFields(value, 'v3 catalog', ['schemaVersion', 'signingEpoch', 'revision', 'expiresAt', 'authors', 'plugins', 'revoked'], ['serviceDescriptors'])
  requireValue(value.schemaVersion === 3, 'v3 catalog schemaVersion')
  requireValue(Number.isSafeInteger(value.signingEpoch) && value.signingEpoch >= 0, 'catalog signing epoch')
  requireValue(Number.isSafeInteger(value.revision) && value.revision > 0, 'catalog revision')
  requireValue(Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0, 'catalog expiry')
  validateList(value.authors, 'catalog authors', 2000, validateAuthor, 1)
  validateList(value.plugins, 'catalog plugins', 2000, plugin => validatePluginEntry(plugin, true, 'v3'), 1)
  const authors = new Set(value.authors.map(author => author.id))
  requireValue(authors.size === value.authors.length, 'duplicate authors')
  requireValue(new Set(value.plugins.map(plugin => plugin.id)).size === value.plugins.length, 'duplicate plugins')
  requireValue(
    value.plugins.every(plugin => authors.has(plugin.author)),
    'plugin author reference'
  )
  validateRevocations(value.revoked, value.plugins)
  validateList(value.serviceDescriptors ?? [], 'catalog service descriptors', 100, descriptor => {
    validateFields(descriptor, 'service descriptor', ['id', 'label', 'auth', 'routes'])
    validatePattern(descriptor.id, pluginPattern, 'service descriptor ID')
    requireValue(descriptor.id.length <= 80, 'service descriptor ID length')
    requireValue(authors.has(descriptor.id.split('.')[0]), 'service descriptor author')
    validateText(descriptor.label, 'service label', 120)
    validateServiceAuth(descriptor.auth)
    validateList(descriptor.routes, 'service routes', 40, validateServiceRoute, 1)
    requireValue(new Set(descriptor.routes.map(route => route.id)).size === descriptor.routes.length, 'duplicate route ID')
    requireValue(
      descriptor.routes.every(route => descriptor.id.length + 1 + route.id.length <= 96),
      'qualified service route length'
    )
  })
  requireValue(new Set((value.serviceDescriptors ?? []).map(service => service.id)).size === (value.serviceDescriptors ?? []).length, 'duplicate service ID')
  return value
}

function httpsLocation(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 400 || !value.startsWith('https://') || value.includes('\\')) return false
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.hash && url.hostname.includes('.') && !url.hostname.endsWith('.') && !/^\d+\.\d+\.\d+\.\d+$/u.test(url.hostname) && !/\.(?:localhost|local|internal)$/u.test(url.hostname)
  } catch {
    return false
  }
}

function validateServiceAuth(value) {
  if (value?.kind === 'oauth2-pkce') {
    validateFields(value, 'oauth2 descriptor', ['kind', 'authorizeUrl', 'tokenUrl', 'clientId', 'scopes'])
    requireValue(httpsLocation(value.authorizeUrl) && httpsLocation(value.tokenUrl), 'OAuth location')
    const reserved = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method']
    requireValue(
      reserved.every(name => !new URL(value.authorizeUrl).searchParams.has(name)),
      'host-owned OAuth query arguments'
    )
    validateText(value.clientId, 'OAuth client ID', 250)
    validateList(value.scopes, 'OAuth scopes', 32, scope => {
      validateText(scope, 'scope', 120)
      requireValue(!/\s/u.test(scope), 'individual OAuth scope')
    })
    requireValue(new Set(value.scopes).size === value.scopes.length, 'duplicate OAuth scopes')
  } else {
    validateFields(value, 'API key descriptor', ['kind', 'promptLabel', 'header'])
    requireValue(value.kind === 'api-key', 'service authorization')
    validateText(value.promptLabel, 'API key prompt', 120)
    validatePattern(value.header, /^[a-zA-Z][a-zA-Z0-9-]{0,60}$/u, 'credential header')
    requireValue(!/^(?:cookie|set-cookie|host|location|proxy-authorization|connection|content-length|transfer-encoding|expect)$/iu.test(value.header), 'restricted credential header')
  }
}

function validateServiceRoute(value) {
  validateFields(value, 'service route', ['id', 'origin', 'pathTemplate', 'method', 'parameters', 'response'], ['guest'])
  validatePattern(value.id, /^[a-z][a-z0-9-]{0,63}$/u, 'route ID')
  requireValue(httpsLocation(value.origin) && new URL(value.origin).origin === value.origin, 'route origin')
  validatePattern(value.pathTemplate, /^\/(?!\/)[a-zA-Z0-9_/{}.-]{0,200}$/u, 'route path')
  requireValue(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(value.method), 'route method')
  requireValue(value.guest === undefined || typeof value.guest === 'boolean', 'guest flag')
  validateList(value.parameters, 'route parameters', 32, name => {
    validatePattern(name, /^[a-z]\w{0,63}$/u, 'route parameter')
    requireValue(!['constructor', 'prototype'].includes(name), 'reserved route parameter')
  })
  const names = new Set(value.parameters)
  requireValue(names.size === value.parameters.length, 'duplicate route parameters')
  const placeholders = new Set()
  requireValue(
    value.pathTemplate === '/' ||
      value.pathTemplate
        .slice(1)
        .split('/')
        .every(segment => {
          if (segment.startsWith('{') && segment.endsWith('}')) {
            const parameter = segment.slice(1, -1)
            if (!names.has(parameter) || placeholders.has(parameter)) return false
            placeholders.add(parameter)
            return true
          }
          return segment !== '.' && segment !== '..' && /^[A-Za-z0-9_.-]+$/u.test(segment)
        }),
    'route path segments'
  )
  validateList(
    value.response,
    'route response fields',
    128,
    name => {
      validatePattern(name, /^[a-zA-Z][a-zA-Z0-9_.]{0,127}$/u, 'route response field')
      requireValue(
        name.split('.').every(part => /^[A-Za-z]\w*$/u.test(part) && !['constructor', 'prototype'].includes(part)),
        'route response path'
      )
    },
    1
  )
  requireValue(new Set(value.response).size === value.response.length, 'duplicate route response fields')
}

export function validateServiceReferences(release, descriptors) {
  if (release.format !== 'bmplugin/1') return
  const connections = new Set([...builtinConnections, ...descriptors.map(descriptor => descriptor.id)])
  const routes = new Set([...builtinRoutes, ...descriptors.flatMap(descriptor => descriptor.routes.map(route => descriptor.id + '.' + route.id))])
  for (const permission of release.permissions) {
    if (permission.name === 'accounts.connect')
      requireValue(
        permission.scope?.providers.every(name => connections.has(name)),
        'service connection reference'
      )
    if (permission.name === 'accounts.request')
      requireValue(
        permission.scope?.routes.every(name => routes.has(name)),
        'service route reference'
      )
  }
}

export function validateTrustMetadata(value) {
  validateFields(value, 'trust metadata', ['schemaVersion', 'epoch', 'publicKey'])
  requireValue(value.schemaVersion === 1, 'trust metadata schemaVersion')
  requireValue(Number.isSafeInteger(value.epoch) && value.epoch > 0, 'trust metadata epoch')
}

export function validatePackageForRelease(manifest, plugin, release) {
  validatePluginManifest(manifest)
  requireValue(manifest.id === plugin.id && manifest.version === release.version, `manifest identity for ${plugin.id} ${release.version}`)
  requireValue(contributionCategory(manifest.contribution) === plugin.category, `category for ${plugin.id} ${release.version}`)
  requireValue(JSON.stringify(contributionPermissions(manifest.contribution)) === JSON.stringify(release.permissions), `permissions for ${plugin.id} ${release.version}`)
}

export function getPackagePath(plugin, release) {
  const extension = release.format === 'bmplugin/1' ? 'bmplugin' : 'json'
  return `packages/${plugin.id}/${release.version}/${release.sha256}.${extension}`
}

export function getAssetPaths(plugin) {
  return new Set([plugin.icon, ...(plugin.screenshots ?? [])].filter(Boolean))
}
