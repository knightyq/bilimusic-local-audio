import {createPrivateKey, createPublicKey, createHash, generateKeyPairSync, sign, verify} from 'node:crypto'
import {chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {isDeepStrictEqual, parseArgs} from 'node:util'
import {assetLimit, catalogLimit, executablePackageLimit, getAssetPaths, getPackagePath, packageLimit, trustLimit, validateAuthor, validateCatalog, validateCatalogV2, validateCatalogV3, validatePackageForRelease, validatePluginEntry, validateServiceReferences, validateTrustMetadata} from './schema.mjs'
import {desktopSnapshotLifetime, resolveOrganization, sourcePluginPublisher, validateCatalogV4, validateDesktopTrust, validateIndexOrganization, validateOrganizations, validateOwnership} from './schema.mjs'
import {downloadReleaseAsset, validateReleaseUrl} from '../../packages/plugin-tools/dist/release-asset.js'

const registryRoot = fileURLToPath(new URL('../../plugins/', import.meta.url))
const maxPayload = Math.floor((catalogLimit * 3) / 4) - 128
const publicKeyPrefix = Buffer.from('302a300506032b6570032100', 'hex')
const secondsNow = () => Math.floor(Date.now() / 1000)
const day = 24 * 60 * 60

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function readFileBounded(path, maxBytes) {
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.size > maxBytes) throw new Error(`Invalid file or file size: ${path}`)
  const bytes = await readFile(path)
  if (bytes.length > maxBytes) throw new Error(`File exceeds size limit: ${path}`)
  return bytes
}

async function readJson(path, maxBytes) {
  try {
    return JSON.parse(await readFileBounded(path, maxBytes))
  } catch (error) {
    throw new Error(`Unable to read JSON: ${path}`, {cause: error})
  }
}

function getRegistryFolder(source, path) {
  return lstat(join(source, path)).then(file => {
    if (!file.isDirectory()) throw new Error(`Expected registry directory: ${path}`)
    return join(source, path)
  })
}

function validateImage(path, bytes) {
  const png = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
  const jpeg = bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
  const webp = bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  if (!((path.endsWith('.png') && png) || (/\.jpe?g$/u.test(path) && jpeg) || (path.endsWith('.webp') && webp))) {
    throw new Error(`Invalid image type: ${path}`)
  }
}

export {compareVersions, validateAuthor, validatePluginEntry} from './schema.mjs'

export async function readSourceAuthors(source) {
  const organizations = await readJson(join(source, 'organizations.json'), packageLimit).then(validateOrganizations, error => {
    if (error.cause?.code === 'ENOENT') return new Map()
    throw error
  })
  const authorsPath = await getRegistryFolder(source, 'authors')
  return Promise.all(
    (await readdir(authorsPath)).sort().map(async name => {
      const author = await readJson(join(authorsPath, name), packageLimit)
      validateAuthor(author, true)
      if (name !== `${author.id}.json`) throw new Error(`Author ID must match its filename: ${name}`)
      const {organization, ...metadata} = author
      const affiliation = resolveOrganization(author, organizations)
      return affiliation ? {...metadata, organization: affiliation} : metadata
    })
  )
}

function websiteIndex(catalog, authors, plugins, releaseUrls = new Map()) {
  const attribution = new Map(authors.map(author => [author.id, author]))
  return {
    ...catalog,
    authors: catalog.authors.map(author => {
      const {organization, maintainers} = attribution.get(author.id) ?? {}
      return {...author, ...(organization && {organization}), ...(maintainers && {maintainers})}
    }),
    plugins: catalog.plugins.map(plugin => {
      const {repository, supportUrl, maintainers = attribution.get(plugin.author)?.maintainers} = plugins.get(plugin.id) ?? {}
      const organization = attribution.get(plugin.author)?.organization
      const releases = plugin.releases.map(release => {
        const releaseUrl = releaseUrls.get(`${plugin.id}/${release.version}`)
        return releaseUrl ? {...release, releaseUrl} : release
      })
      return {...plugin, ...(organization && {organization}), ...(maintainers && {maintainers}), ...(repository && {repository}), ...(supportUrl && {supportUrl}), releases}
    })
  }
}

function indexProjection(index) {
  const organizations = new Map()
  const authors = index.authors.map(({organization, maintainers, ...author}) => {
    if (organization !== undefined) validateIndexOrganization(organization)
    validateOwnership({maintainers})
    organizations.set(author.id, organization)
    return author
  })
  const plugins = index.plugins.map(({organization, maintainers, repository, supportUrl, releases, ...plugin}) => {
    if (!isDeepStrictEqual(organization, organizations.get(plugin.author))) throw new Error('V4 website index differs from author organization')
    validateOwnership({maintainers, repository, supportUrl})
    return {
      ...plugin,
      releases: releases.map(({releaseUrl, ...release}) => {
        if (releaseUrl !== undefined) validateReleaseUrl(releaseUrl)
        return release
      })
    }
  })
  return {...index, authors, plugins}
}

async function readRegistry(source, revision, expiresAt, desktopOnly = false) {
  const registry = await readJson(join(source, 'registry.json'), packageLimit)
  if (registry?.schemaVersion !== 1 || Object.keys(registry).some(field => !['schemaVersion', 'revoked', 'serviceDescriptors'].includes(field))) {
    throw new Error('Invalid source registry')
  }
  const authors = await readSourceAuthors(source)
  const registeredAuthors = new Map(authors.map(author => [author.id, author]))
  const ownership = new Map()
  const releaseUrls = new Map()
  const content = new Map()
  const declarations = new Set()
  const pluginsPath = await getRegistryFolder(source, 'packages')
  const plugins = await Promise.all(
    (await readdir(pluginsPath)).sort().map(async name => {
      const pluginPath = await getRegistryFolder(pluginsPath, name)
      const metadata = await readJson(join(pluginPath, 'plugin.json'), packageLimit)
      validatePluginEntry(metadata, false, 'source')
      if (metadata.id !== name) throw new Error(`Plugin ID must match its directory: ${name}`)
      const included = metadata.releases.filter(release => {
        if (!desktopOnly || release.format === 'bmplugin/1') return true
        declarations.add(`${metadata.id}/${release.version}`)
        return false
      })
      if (!included.length) return undefined
      const releases = await Promise.all(
        included.map(async release => {
          if (release.format === 'bmplugin/1') {
            const {releaseUrl, ...wireRelease} = release
            const bytes = releaseUrl ? await downloadReleaseAsset(release) : await readFileBounded(join(pluginPath, `${release.version}.bmplugin`), executablePackageLimit)
            if (releaseUrl) releaseUrls.set(`${metadata.id}/${release.version}`, releaseUrl)
            await verifyExecutableManifest(bytes, metadata, release)
            const published = {...wireRelease, sha256: sha256(bytes), size: bytes.length}
            content.set(getPackagePath(metadata, published), bytes)
            return published
          }
          const manifest = await readJson(join(pluginPath, `${release.version}.json`), packageLimit)
          validatePackageForRelease(manifest, metadata, release)
          const bytes = jsonBytes(manifest)
          const published = {...release, sha256: sha256(bytes), size: bytes.length}
          content.set(getPackagePath(metadata, published), bytes)
          return published
        })
      )
      const assets = getAssetPaths(metadata)
      if (assets.size > 0) {
        const assetsPath = await getRegistryFolder(await getRegistryFolder(source, 'assets'), metadata.id)
        await Promise.all(
          [...assets].map(async path => {
            const bytes = await readFileBounded(join(assetsPath, path.split('/').at(-1)), assetLimit)
            validateImage(path, bytes)
            content.set(path, bytes)
          })
        )
      }
      const {repository, supportUrl, maintainers, publisher, ...entry} = metadata
      ownership.set(metadata.id, {repository, supportUrl, maintainers})
      entry.author = sourcePluginPublisher({...entry, publisher}, registeredAuthors)
      return {...entry, releases}
    })
  )

  const desktop = {
    schemaVersion: 3,
    signingEpoch: 0,
    revision,
    expiresAt,
    authors: authors.map(({organization, maintainers, ...author}) => author),
    plugins: plugins.filter(Boolean).map(plugin => ({...plugin, releases: plugin.releases.map(release => ({format: 'declaration/1', hostApiVersion: 1, ...release}))})),
    revoked: (registry.revoked ?? []).filter(entry => !declarations.has(`${entry?.id}/${entry?.version}`)),
    serviceDescriptors: registry.serviceDescriptors ?? []
  }
  validateCatalogV3(desktop)
  if (desktopOnly) return {desktop, content, authors, ownership, releaseUrls}
  const catalog = legacyProjection(desktop)
  validateCatalog(catalog)
  return {catalog, desktop, content}
}

function legacyProjection(desktop) {
  const {revision, expiresAt, authors, revoked} = desktop
  const plugins = desktop.plugins
    .map(plugin => ({
      ...plugin,
      releases: plugin.releases.filter(release => release.format === 'declaration/1').map(({format, hostApiVersion, ...release}) => release)
    }))
    .filter(plugin => plugin.releases.length > 0)
  const legacyVersions = new Set(plugins.flatMap(plugin => plugin.releases.map(release => `${plugin.id}/${release.version}`)))
  return {schemaVersion: 1, revision, expiresAt, authors, plugins, revoked: revoked.filter(entry => legacyVersions.has(`${entry.id}/${entry.version}`))}
}

function executableProjection(catalog) {
  const plugins = catalog.plugins
    .map(plugin => ({
      ...plugin,
      releases: plugin.releases.filter(release => release.format === 'bmplugin/1')
    }))
    .filter(plugin => plugin.releases.length)
  const versions = new Set(plugins.flatMap(plugin => plugin.releases.map(release => `${plugin.id}/${release.version}`)))
  return {...catalog, plugins, revoked: catalog.revoked.filter(entry => versions.has(`${entry.id}/${entry.version}`))}
}

export async function verifyExecutableManifest(bytes, plugin, release) {
  const {readPluginArchive} = await import('../../packages/plugin-tools/dist/archive.js')
  const archive = readPluginArchive(bytes)
  const {manifest} = archive
  if (
    manifest.id !== plugin.id ||
    ['format', 'hostApiVersion', 'version', 'minAppVersion', 'platforms', 'minWebView'].some(key => !isDeepStrictEqual(manifest[key], release[key])) ||
    !isDeepStrictEqual(manifest.permissions, release.permissions) ||
    !isDeepStrictEqual(manifest.dependencies ?? [], release.dependencies ?? [])
  ) {
    throw new Error(`Executable manifest differs from publication: ${plugin.id} ${release.version}`)
  }
  return archive
}

async function loadKey(path, kind) {
  const buffer = await readFile(path)
  const key = kind === 'private' ? createPrivateKey(buffer) : createPublicKey(buffer)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 key')
  return key
}

export function getPublicKeyBytes(key) {
  const der = key.export({format: 'der', type: 'spki'})
  if (der.length !== publicKeyPrefix.length + 32 || !der.subarray(0, publicKeyPrefix.length).equals(publicKeyPrefix)) {
    throw new Error('Expected an Ed25519 public key')
  }
  return der.subarray(publicKeyPrefix.length)
}

function decodeBase64(text, maxBytes) {
  if (typeof text !== 'string' || text.length > Math.ceil(maxBytes / 3) * 4) throw new Error('Invalid base64 field')
  const bytes = Buffer.from(text, 'base64')
  if (bytes.length === 0 || bytes.length > maxBytes || bytes.toString('base64') !== text) throw new Error('Invalid base64 field')
  return bytes
}

function signEnvelope(payload, signer, limit) {
  const envelope = jsonBytes({payload: payload.toString('base64'), signature: sign(null, payload, signer).toString('base64')})
  if (envelope.length > limit) throw new Error('The signed envelope exceeds its size limit')
  return envelope
}

function verifyEnvelope(bytes, key, limit, label) {
  const envelope = JSON.parse(bytes)
  if (!envelope || Object.keys(envelope).length !== 2) throw new Error(`Invalid signed ${label} envelope`)
  const payload = decodeBase64(envelope.payload, limit)
  const signature = decodeBase64(envelope.signature, 64)
  if (signature.length !== 64 || !verify(null, payload, key, signature)) throw new Error(`Invalid ${label} signature`)
  return payload
}

async function verifyLegacyCatalog(reader, key, now, allowExpired = false) {
  const signed = await reader('catalog.json', catalogLimit)
  const payload = verifyEnvelope(signed, key, maxPayload, 'catalog')
  const index = await reader('index.json', maxPayload)
  if (!index.equals(payload)) throw new Error('Website index differs from signed catalog')
  const catalog = JSON.parse(payload)
  validateCatalog(catalog)
  checkExpiry(catalog, now, allowExpired)
  return {catalog, signed, index}
}

function openTrustMetadata(bytes, recoveryPublicKey) {
  const trust = JSON.parse(verifyEnvelope(bytes, recoveryPublicKey, trustLimit, 'trust metadata'))
  validateTrustMetadata(trust)
  const raw = decodeBase64(trust.publicKey, 32)
  if (raw.length !== 32 || raw.equals(getPublicKeyBytes(recoveryPublicKey))) {
    throw new Error('Publishing and recovery keys must be distinct Ed25519 keys')
  }
  const publicKey = createPublicKey({key: Buffer.concat([publicKeyPrefix, raw]), format: 'der', type: 'spki'})
  return {epoch: trust.epoch, publicKey}
}

async function publicationKey(reader, legacyPublicKey, recoveryPublicKey) {
  // The root-signed trust object selects the key first. Epoch 0 uses the
  // original public key embedded in existing clients.
  const trust = await reader('trust.json', trustLimit).catch(error => {
    if (error.code === 'ENOENT' || error.status === 404) return undefined
    throw error
  })
  if (trust && !recoveryPublicKey) throw new Error('Trust metadata requires --recovery-public-key')
  return trust ? openTrustMetadata(trust, recoveryPublicKey) : {epoch: 0, publicKey: legacyPublicKey}
}

async function verifyCatalogV2(reader, legacyPublicKey, recoveryPublicKey, now, allowExpired = false) {
  const {epoch, publicKey} = await publicationKey(reader, legacyPublicKey, recoveryPublicKey)
  const signed = await reader('catalog-v2.json', catalogLimit)
  const payload = verifyEnvelope(signed, publicKey, maxPayload, 'v2 catalog')
  const wrapped = JSON.parse(payload)
  const catalog = validateCatalogV2(wrapped)
  if (wrapped.signingEpoch !== epoch) throw new Error('Catalog signing epoch does not match trust metadata')
  checkExpiry(catalog, now, allowExpired)
  const index = await reader('index-v2.json', maxPayload)
  if (!index.equals(payload)) throw new Error('V2 website index differs from signed catalog')
  return {catalog, epoch, publicKey}
}

async function verifyCatalogV3Distribution(reader, {epoch, publicKey}, now, allowExpired = false) {
  const signed = await reader('catalog-v3.json', catalogLimit)
  const payload = verifyEnvelope(signed, publicKey, maxPayload, 'v3 catalog')
  const catalog = validateCatalogV3(JSON.parse(payload))
  if (catalog.signingEpoch !== epoch) throw new Error('V3 signing epoch does not match trust metadata')
  checkExpiry(catalog, now, allowExpired)
  const index = await reader('index-v3.json', maxPayload)
  if (!index.equals(payload)) throw new Error('V3 website index differs from signed catalog')
  await verifyCatalogFiles(reader, catalog)
  return {catalog, epoch, publicKey}
}

function checkExpiry(catalog, now, allowExpired) {
  if (!allowExpired && catalog.expiresAt <= now) throw new Error('The plugin catalog has expired')
}

async function verifyCatalogFiles(reader, catalog, retained) {
  for (const plugin of catalog.plugins) {
    for (const release of plugin.releases) {
      const location = getPackagePath(plugin, release)
      const executable = release.format === 'bmplugin/1'
      const bytes = await reader(location, executable ? executablePackageLimit : packageLimit)
      if (bytes.length !== release.size || sha256(bytes) !== release.sha256) throw new Error(`Package integrity check failed: ${location}`)
      if (executable) await verifyExecutableManifest(bytes, plugin, release)
      else validatePackageForRelease(JSON.parse(bytes), plugin, release)
      retained?.set(location, bytes)
    }
    for (const path of getAssetPaths(plugin)) {
      const bytes = await reader(path, assetLimit)
      validateImage(path, bytes)
      retained?.set(path, bytes)
    }
  }
}

async function verifyCatalog(reader, legacyKey, now, {verifyV2 = false, verifyV3 = false, recoveryPublicKey, allowExpiredLegacy = false, desktopOnly = false} = {}) {
  if (desktopOnly) {
    // This channel has its own pinned key. Shared trust.json belongs to the legacy channel.
    const {catalog} = await verifyCatalogV3Distribution(reader, {epoch: 0, publicKey: legacyKey}, now)
    if (catalog.plugins.some(plugin => plugin.releases.some(release => release.format !== 'bmplugin/1'))) {
      throw new Error('Desktop-only publishing requires executable releases')
    }
    return catalog
  }
  const {catalog: legacy} = await verifyLegacyCatalog(reader, legacyKey, now, allowExpiredLegacy)
  await verifyCatalogFiles(reader, legacy)
  if (!verifyV2 && !verifyV3) return legacy
  const {catalog} = await verifyCatalogV2(reader, legacyKey, recoveryPublicKey, now)
  if (legacy.revision === catalog.revision) {
    if (!isDeepStrictEqual(legacy, catalog)) throw new Error('V2 catalog differs from the legacy catalog of the same revision')
  } else {
    checkPreviousCatalog(legacy, catalog)
    await verifyCatalogFiles(reader, catalog)
  }
  if (!verifyV3) return catalog
  const key = await publicationKey(reader, legacyKey, recoveryPublicKey)
  const {catalog: desktop} = await verifyCatalogV3Distribution(reader, key, now)
  if (!isDeepStrictEqual(legacyProjection(desktop), catalog)) throw new Error('V3 legacy projection differs from the V2 catalogue')
  return desktop
}

function checkPreviousCatalog(previous, catalog) {
  if (catalog.revision <= previous.revision) throw new Error('Catalog revision must increase')
  checkPreservedReleases(previous, catalog)
}

function checkPreservedReleases(previous, catalog) {
  const plugins = new Map(catalog.plugins.map(plugin => [plugin.id, plugin]))
  for (const plugin of previous.plugins) {
    const next = plugins.get(plugin.id)
    if (!next) throw new Error(`Published plugin cannot be removed: ${plugin.id}`)
    for (const release of plugin.releases) {
      const candidate = next.releases.find(item => item.version === release.version)
      if (!isDeepStrictEqual(candidate, release)) {
        throw new Error(`Published release cannot be replaced: ${plugin.id} ${release.version}`)
      }
    }
  }
  const revocations = new Set((catalog.revoked ?? []).map(item => `${item.id}/${item.version}`))
  for (const {id, version} of previous.revoked ?? []) {
    if (!revocations.has(`${id}/${version}`)) throw new Error(`Revocation cannot be removed: ${id} ${version}`)
  }
}

function directoryReader(directory) {
  return (path, limit) => readFileBounded(join(directory, path), limit)
}

function remoteReader(directory, allowLoopback = false) {
  const base = new URL(directory.endsWith('/') ? directory : `${directory}/`)
  const loopback = allowLoopback && base.protocol === 'http:' && base.hostname === '127.0.0.1'
  if ((!loopback && base.protocol !== 'https:') || base.username || base.password || base.search || base.hash) {
    throw new Error('Registry URL must be an HTTPS directory')
  }
  return async (path, limit) => {
    const url = new URL(path, base)
    const response = await fetch(url, {signal: AbortSignal.timeout(10000), redirect: 'error'})
    const size = response.headers.get('content-length')
    if (!response.ok || !response.body || (size && Number(size) > limit)) {
      const error = new Error(`Unable to read ${url}`)
      error.status = response.status
      throw error
    }
    const chunks = []
    let received = 0
    for await (const chunk of response.body) {
      received += chunk.length
      if (received > limit) throw new Error(`Response exceeds size limit: ${url}`)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, received)
  }
}

async function writeCatalog(target, content, key, verification) {
  await mkdir(dirname(target), {recursive: true})
  const temporary = await mkdtemp(join(dirname(target), '.plugin-registry-'))
  try {
    for (const [path, bytes] of content) {
      const destination = join(temporary, path)
      await mkdir(dirname(destination), {recursive: true})
      await writeFile(destination, bytes)
    }
    const reader = directoryReader(temporary)
    const verified = verification.desktopV4 ? (await verifyDesktopV4(reader, key, secondsNow())).catalog : await verifyCatalog(reader, key, secondsNow(), verification)
    await chmod(temporary, 0o755)
    await rename(temporary, target)
    return verified
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
}

async function checkPreviousPublication(reader, legacyPublicKey, recoveryPublicKey, catalog, epoch, publicKey, publishV2) {
  const now = secondsNow()
  const legacy = await verifyLegacyCatalog(reader, legacyPublicKey, now, true)
  await verifyCatalogFiles(reader, legacy.catalog)
  checkPreviousCatalog(legacy.catalog, catalog)
  const hasV2 = await reader('catalog-v2.json', catalogLimit).then(
    () => true,
    error => {
      if (error.code === 'ENOENT') return false
      throw error
    }
  )
  if (hasV2) {
    if (!publishV2) throw new Error('Continue an existing V2 publication with --publish-v2')
    const prior = await verifyCatalogV2(reader, legacyPublicKey, recoveryPublicKey, now, true)
    if (epoch < prior.epoch) throw new Error('Catalog signing epoch cannot decrease')
    if (epoch === prior.epoch && !sameKey(prior.publicKey, publicKey)) {
      throw new Error('Changing the publishing key requires a new signing epoch')
    }
    await verifyCatalogFiles(reader, prior.catalog)
    checkPreviousCatalog(prior.catalog, catalog)
  }
  return legacy
}

function sameKey(first, second) {
  return getPublicKeyBytes(first).equals(getPublicKeyBytes(second))
}

function validateNewServiceReferences(desktop, previous) {
  for (const entry of desktop.plugins) {
    const previousReleases = previous?.plugins.find(plugin => plugin.id === entry.id)?.releases ?? []
    for (const release of entry.releases) {
      if (!previousReleases.some(old => old.version === release.version)) validateServiceReferences(release, desktop.serviceDescriptors)
    }
  }
}

function addDesktopCatalog(content, desktop, signer) {
  const wrapped = jsonBytes(desktop)
  if (wrapped.length > maxPayload) throw new Error('The V3 plugin catalog exceeds its size limit')
  content.set('index-v3.json', wrapped)
  content.set('catalog-v3.json', signEnvelope(wrapped, signer, catalogLimit))
}

export async function buildCatalog({source = registryRoot, output, privateKey, revision, expiresAt, previous, firstRelease = false, publishV2 = false, publishV3 = false, trust, recoveryPublicKey, legacyPrivateKey, previousPublicKey, preserveLegacy = false, desktopOnly = false}) {
  publishV2 ||= publishV3
  if (!output || !privateKey || !Number.isSafeInteger(revision) || !Number.isSafeInteger(expiresAt) || expiresAt <= secondsNow()) {
    throw new Error('Build requires --output, --private-key, --revision and a future --expires timestamp')
  }
  if (firstRelease === Boolean(previous) || (firstRelease && revision !== 1)) {
    throw new Error('Use --first-release at revision 1, or provide --previous with the active registry')
  }
  if (desktopOnly && (publishV2 || trust || recoveryPublicKey || legacyPrivateKey || previousPublicKey || preserveLegacy)) {
    throw new Error('--desktop-only uses its own key and cannot publish legacy catalogs or trust metadata')
  }
  if (!publishV2 && (trust || recoveryPublicKey || legacyPrivateKey || previousPublicKey || preserveLegacy)) {
    throw new Error('Dual publication options require --publish-v2')
  }
  if (trust && !recoveryPublicKey) throw new Error('Trust metadata requires --recovery-public-key')
  if (preserveLegacy && (!previous || !previousPublicKey || !trust || legacyPrivateKey)) {
    throw new Error('Preserving the legacy catalog requires --previous, --previous-public-key and --trust without --legacy-private-key')
  }
  const target = resolve(output)
  try {
    await lstat(target)
    throw new Error(`Registry output already exists: ${target}`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const {catalog, desktop, content} = await readRegistry(source, revision, expiresAt, desktopOnly)
  if (!desktopOnly && !publishV3 && (desktop.serviceDescriptors.length || desktop.plugins.some(plugin => plugin.releases.some(release => release.format === 'bmplugin/1')))) {
    throw new Error('Executable packages and service descriptors require --publish-v3')
  }
  const signer = await loadKey(privateKey, 'private')
  const publicKey = createPublicKey(signer)
  const readPrevious = previous ? directoryReader(previous) : undefined
  if (desktopOnly) {
    const prior = readPrevious && (await verifyCatalogV3Distribution(readPrevious, {epoch: 0, publicKey}, secondsNow(), true)).catalog
    if (prior) checkPreviousCatalog(prior, desktop)
    validateNewServiceReferences(desktop, prior)
    addDesktopCatalog(content, desktop, signer)
    return writeCatalog(target, content, publicKey, {desktopOnly})
  }
  const payload = jsonBytes(catalog)
  if (payload.length > maxPayload) throw new Error('The plugin catalog exceeds its size limit')
  const legacySigner = preserveLegacy ? undefined : legacyPrivateKey ? await loadKey(legacyPrivateKey, 'private') : signer
  const legacyKey = previousPublicKey ? await loadKey(previousPublicKey, 'public') : createPublicKey(legacySigner)
  if (legacySigner && !sameKey(createPublicKey(legacySigner), legacyKey)) {
    throw new Error('Continuing legacy publication requires the original signing key or --preserve-legacy')
  }
  const root = recoveryPublicKey ? await loadKey(recoveryPublicKey, 'public') : undefined
  if (root && sameKey(root, legacyKey)) throw new Error('Legacy publishing and recovery keys must be distinct Ed25519 keys')
  const trustBytes = trust ? await readFileBounded(trust, trustLimit) : undefined
  const activation = trustBytes ? openTrustMetadata(trustBytes, root) : {epoch: 0, publicKey: legacyKey}
  if (!sameKey(activation.publicKey, publicKey)) {
    throw new Error('V2 signing key does not match the activated publishing key')
  }

  const legacy = readPrevious ? await checkPreviousPublication(readPrevious, legacyKey, root, catalog, activation.epoch, publicKey, publishV2) : undefined
  const priorDesktop =
    readPrevious &&
    (await readPrevious('catalog-v3.json', catalogLimit).then(
      async () => verifyCatalogV3Distribution(readPrevious, await publicationKey(readPrevious, legacyKey, root), secondsNow(), true),
      error => {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    ))
  if (priorDesktop) {
    if (!publishV3) throw new Error('Continue an existing V3 publication with --publish-v3')
    checkPreviousCatalog(priorDesktop.catalog, desktop)
  }
  validateNewServiceReferences(desktop, priorDesktop?.catalog)
  if (preserveLegacy) {
    content.set('index.json', legacy.index)
    content.set('catalog.json', legacy.signed)
    for (const plugin of legacy.catalog.plugins) {
      for (const path of getAssetPaths(plugin)) {
        if (!content.has(path)) content.set(path, await readPrevious(path, assetLimit))
      }
    }
  } else {
    content.set('index.json', payload)
    content.set('catalog.json', signEnvelope(payload, legacySigner, catalogLimit))
  }
  if (publishV2) {
    const wrapped = jsonBytes({
      schemaVersion: 2,
      signingEpoch: activation.epoch,
      revision,
      expiresAt,
      authors: catalog.authors,
      plugins: catalog.plugins.map(entry => ({hostApiVersion: 1, entry})),
      revoked: catalog.revoked
    })
    if (wrapped.length > maxPayload) throw new Error('The V2 plugin catalog exceeds its size limit')
    content.set('index-v2.json', wrapped)
    content.set('catalog-v2.json', signEnvelope(wrapped, signer, catalogLimit))
    if (trustBytes) content.set('trust.json', trustBytes)
  }
  if (publishV3) {
    addDesktopCatalog(content, {...desktop, signingEpoch: activation.epoch}, signer)
  }
  return writeCatalog(target, content, legacyKey, {verifyV2: publishV2, verifyV3: publishV3, recoveryPublicKey: root, allowExpiredLegacy: preserveLegacy})
}

export async function verifyDistribution({directory, url, publicKey, recoveryPublicKey, verifyV2 = false, verifyV3 = false, allowExpiredLegacy = false, desktopOnly = false, now = secondsNow()}) {
  if (Boolean(directory) === Boolean(url) || !publicKey) throw new Error('Verify requires --public-key and exactly one of --directory or --url')
  if (desktopOnly && (verifyV2 || verifyV3 || recoveryPublicKey || allowExpiredLegacy)) {
    throw new Error('--desktop-only verifies the independent V3 catalog with its pinned key')
  }
  if (!verifyV2 && !verifyV3 && (recoveryPublicKey || allowExpiredLegacy)) throw new Error('Recovery verification options require --verify-v2 or --verify-v3')
  const reader = directory ? directoryReader(directory) : remoteReader(url)
  const root = recoveryPublicKey ? await loadKey(recoveryPublicKey, 'public') : undefined
  const legacyKey = await loadKey(publicKey, 'public')
  if (root && sameKey(root, legacyKey)) throw new Error('Legacy publishing and recovery keys must be distinct Ed25519 keys')
  return verifyCatalog(reader, legacyKey, now, {verifyV2, verifyV3, recoveryPublicKey: root, allowExpiredLegacy, desktopOnly})
}

export async function createTrustMetadata({output, recoveryPrivateKey, publicKey, epoch}) {
  if (!output || !recoveryPrivateKey || !publicKey) throw new Error('Trust requires --output, --recovery-private-key, --public-key and --epoch')
  const [rootSigner, publishingKey] = await Promise.all([loadKey(recoveryPrivateKey, 'private'), loadKey(publicKey, 'public')])
  const rootKey = createPublicKey(rootSigner)
  if (sameKey(publishingKey, rootKey)) throw new Error('Publishing and recovery keys must be distinct Ed25519 keys')
  const trust = {schemaVersion: 1, epoch, publicKey: getPublicKeyBytes(publishingKey).toString('base64')}
  validateTrustMetadata(trust)
  const signed = signEnvelope(jsonBytes(trust), rootSigner, trustLimit)
  openTrustMetadata(signed, rootKey)
  await writeFile(output, signed, {flag: 'wx'})
  return trust
}

function openDesktopTrust(bytes, root) {
  const payload = verifyEnvelope(bytes, root, trustLimit, 'desktop trust')
  const trust = JSON.parse(payload)
  validateDesktopTrust(trust)
  const raw = decodeBase64(trust.publicKey, 32)
  if (raw.length !== 32 || raw.equals(getPublicKeyBytes(root)) || sha256(raw) !== trust.keyId) {
    throw new Error('Invalid desktop signing key')
  }
  const key = createPublicKey({key: Buffer.concat([publicKeyPrefix, raw]), format: 'der', type: 'spki'})
  return {trust, key, digest: sha256(payload)}
}

async function verifyDesktopV4(reader, root, now, allowExpired = false, retained) {
  const trust = await reader('trust-desktop.json', trustLimit)
  const mandate = openDesktopTrust(trust, root)
  const signed = await reader('catalog-v4.json', catalogLimit)
  const payload = verifyEnvelope(signed, mandate.key, maxPayload, 'v4 catalog')
  const catalog = checkDesktopCatalog(JSON.parse(payload), mandate.trust, now, allowExpired)
  const indexBytes = await reader('index-v4.json', maxPayload)
  const index = JSON.parse(indexBytes)
  if (!isDeepStrictEqual(indexProjection(index), catalog)) throw new Error('V4 website index differs from signed catalog')
  await verifyCatalogFiles(reader, catalog, retained)
  retained?.set('trust-desktop.json', trust)
  return {...mandate, catalog, index, catalogDigest: sha256(payload), indexDigest: sha256(indexBytes)}
}

function writeDesktopV4(target, content, catalog, signer, root, website = catalog) {
  const payload = jsonBytes(catalog)
  const index = jsonBytes(website)
  if (payload.length > maxPayload || index.length > maxPayload) throw new Error('The V4 plugin catalog or website index exceeds its size limit')
  content.set('catalog-v4.json', signEnvelope(payload, signer, catalogLimit))
  content.set('index-v4.json', index)
  return writeCatalog(target, content, root, {desktopV4: true})
}

function checkDesktopCatalog(value, mandate, now, allowExpired) {
  const catalog = validateCatalogV4(value)
  if (catalog.epoch !== mandate.epoch || catalog.keyId !== mandate.keyId || catalog.issuedAt < mandate.notBefore || catalog.expiresAt > mandate.expiresAt || catalog.issuedAt > now) throw new Error('V4 catalog is outside the signing mandate')
  if (catalog.plugins.some(plugin => plugin.releases.some(release => release.format !== 'bmplugin/1'))) {
    throw new Error('V4 only supports desktop executable releases')
  }
  checkExpiry(catalog, now, allowExpired)
  return catalog
}

export async function createDesktopTrust({output, recoveryPrivateKey, publicKey, epoch, notBefore, expiresAt = notBefore + 365 * day}) {
  if (!output || !recoveryPrivateKey || !publicKey) throw new Error('Desktop trust requires output and both signing keys')
  const [rootSigner, publishingKey] = await Promise.all([loadKey(recoveryPrivateKey, 'private'), loadKey(publicKey, 'public')])
  const raw = getPublicKeyBytes(publishingKey)
  const trust = {schemaVersion: 1, purpose: 'desktop-plugins', epoch, keyId: sha256(raw), publicKey: raw.toString('base64'), notBefore, expiresAt}
  validateDesktopTrust(trust)
  const signed = signEnvelope(jsonBytes(trust), rootSigner, trustLimit)
  openDesktopTrust(signed, createPublicKey(rootSigner))
  await writeFile(output, signed, {flag: 'wx'})
  return trust
}

export async function buildDesktopV4({source, output, privateKey, recoveryPublicKey, trust, revision, expiresAt, previous, firstRelease = false, predecessorV3, desktopPublicKey}) {
  if (!source || !output || !privateKey || !recoveryPublicKey || !trust || firstRelease === Boolean(previous) || (firstRelease && revision !== 1) || Boolean(predecessorV3) !== Boolean(desktopPublicKey))
    throw new Error('Build V4 requires source, output, signed trust, signing keys and a previous publication or explicit first release')
  const target = resolve(output)
  await lstat(target).then(
    () => {
      throw new Error(`Registry output already exists: ${target}`)
    },
    error => {
      if (error.code !== 'ENOENT') throw error
    }
  )
  const [signer, root, trustBytes, registry] = await Promise.all([loadKey(privateKey, 'private'), loadKey(recoveryPublicKey, 'public'), readFileBounded(trust, trustLimit), readRegistry(source, revision, expiresAt, true)])
  const current = openDesktopTrust(trustBytes, root)
  if (!sameKey(createPublicKey(signer), current.key)) throw new Error('V4 signer does not match desktop trust')
  const now = secondsNow()
  const {signingEpoch, ...desktop} = registry.desktop
  const {epoch, keyId} = current.trust
  const catalog = checkDesktopCatalog({...desktop, schemaVersion: 4, epoch, keyId, issuedAt: now}, current.trust, now, false)
  let floor
  if (previous) {
    const prior = await verifyDesktopV4(directoryReader(previous), root, now, true)
    if (epoch < prior.trust.epoch || (epoch === prior.trust.epoch && current.digest !== prior.digest)) {
      throw new Error('Desktop trust cannot go backward or change within an epoch')
    }
    if (epoch === prior.trust.epoch) checkPreviousCatalog(prior.catalog, catalog)
    else checkPreservedReleases(prior.catalog, catalog)
    floor = prior.catalog
  }
  if (predecessorV3) {
    const key = await loadKey(desktopPublicKey, 'public')
    const prior = await verifyCatalogV3Distribution(directoryReader(predecessorV3), {epoch: 0, publicKey: key}, now, true)
    const projection = executableProjection(prior.catalog)
    checkPreservedReleases(projection, catalog)
    floor ??= projection
  }
  validateNewServiceReferences(catalog, floor)
  registry.content.set('trust-desktop.json', trustBytes)
  return writeDesktopV4(target, registry.content, catalog, signer, root, websiteIndex(catalog, registry.authors, registry.ownership, registry.releaseUrls))
}

export async function renewDesktopV4({previous, output, privateKey, recoveryPublicKey, extendLifetime = false, revoke, metadataSource}) {
  if (!previous || !output || !privateKey || !recoveryPublicKey) {
    throw new Error('Renew V4 requires the active publication, a new output path and signing keys')
  }
  const [signer, root] = await Promise.all([loadKey(privateKey, 'private'), loadKey(recoveryPublicKey, 'public')])
  const content = new Map()
  const now = secondsNow()
  const authority = await verifyDesktopV4(directoryReader(previous), root, now, true, content)
  const active = authority.catalog
  if (!sameKey(createPublicKey(signer), authority.key)) throw new Error('V4 signer does not match desktop trust')
  const window = 30 * day
  const remaining = active.expiresAt - now
  // Permit a manual cutover from the transitional 14-day policy before the normal cadence.
  const previousLifetime = active.expiresAt - active.issuedAt
  const isCutover = extendLifetime && previousLifetime > 13 * day && previousLifetime <= 14 * day
  const revoked = [...active.revoked]
  if (revoke) {
    if (!active.plugins.some(plugin => plugin.id === revoke.id && plugin.releases.some(release => release.version === revoke.version))) throw new Error('Unknown release to revoke')
    if (revoked.some(item => isDeepStrictEqual(item, revoke))) return null
    revoked.push(revoke)
  }
  if (!revoke && !metadataSource && (remaining > window || (remaining > day && now - active.issuedAt < 7 * day && !isCutover))) return null
  const expiresAt = now + desktopSnapshotLifetime
  if (expiresAt > authority.trust.expiresAt) {
    throw new Error('Desktop signing mandate cannot authorize a full 90-day catalog. Renew the mandate or rotate the signing key.')
  }
  const target = resolve(output)
  await lstat(target).then(
    () => {
      throw new Error(`Registry output already exists: ${target}`)
    },
    error => {
      if (error.code !== 'ENOENT') throw error
    }
  )
  const renewed = checkDesktopCatalog(
    {
      ...active,
      revoked,
      revision: active.revision + 1,
      issuedAt: now,
      expiresAt
    },
    authority.trust,
    now,
    false
  )
  let index = {...authority.index, revoked, revision: renewed.revision, issuedAt: now, expiresAt}
  if (metadataSource) {
    const authors = await readSourceAuthors(metadataSource)
    const registeredAuthors = new Map(authors.map(author => [author.id, author]))
    const plugins = new Map()
    const releaseUrls = new Map(authority.index.plugins.flatMap(plugin => plugin.releases.filter(release => release.releaseUrl).map(release => [`${plugin.id}/${release.version}`, release.releaseUrl])))
    for (const {id, author} of active.plugins) {
      const metadata = await readJson(join(metadataSource, 'packages', id, 'plugin.json'), packageLimit)
      validatePluginEntry(metadata, false, 'source')
      if (metadata.id !== id || sourcePluginPublisher(metadata, registeredAuthors) !== author) throw new Error(`Metadata source differs from signed ownership: ${id}`)
      plugins.set(id, metadata)
    }
    index = websiteIndex(renewed, authors, plugins, releaseUrls)
  }
  return writeDesktopV4(target, content, renewed, signer, root, index)
}

export async function verifyDesktopV4Snapshot({directory, url, recoveryPublicKey, desktopPublicKey, now = secondsNow(), allowExpired = false, allowLoopback = false}) {
  if (Boolean(directory) === Boolean(url) || !recoveryPublicKey) {
    throw new Error('Verify V4 requires a desktop recovery public key and one directory or URL')
  }
  const reader = directory ? directoryReader(directory) : remoteReader(url, allowLoopback)
  const {catalog, digest, catalogDigest, indexDigest} = await verifyDesktopV4(reader, await loadKey(recoveryPublicKey, 'public'), now, allowExpired)
  if (desktopPublicKey) {
    const key = await loadKey(desktopPublicKey, 'public')
    const compatibility = await verifyCatalogV3Distribution(reader, {epoch: 0, publicKey: key}, now)
    const currentVersions = new Set(catalog.plugins.flatMap(plugin => plugin.releases.map(release => `${plugin.id}/${release.version}`)))
    const currentRevocations = new Set(catalog.revoked.map(release => `${release.id}/${release.version}`))
    const previousRevocations = new Set(compatibility.catalog.revoked.map(release => `${release.id}/${release.version}`))
    for (const plugin of compatibility.catalog.plugins) {
      for (const release of plugin.releases) {
        const version = `${plugin.id}/${release.version}`
        if (currentVersions.has(version) && previousRevocations.has(version) !== currentRevocations.has(version)) {
          throw new Error(`Revocation differs between V3 and V4: ${version}`)
        }
      }
    }
  }
  return {catalog, catalogDigest, indexDigest, trustDigest: digest}
}

export async function verifyDesktopV4Distribution(options) {
  return (await verifyDesktopV4Snapshot(options)).catalog
}

async function createKeyPair(directory) {
  if (!directory) throw new Error('Key generation requires --output for a new key directory')
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  await mkdir(directory, {mode: 0o700})
  const publicPath = join(directory, 'public.pem')
  await writeFile(join(directory, 'private.pem'), privateKey.export({format: 'pem', type: 'pkcs8'}), {flag: 'wx', mode: 0o600})
  await writeFile(publicPath, publicKey.export({format: 'pem', type: 'spki'}), {flag: 'wx'})
  return publicPath
}

async function main([command, ...args]) {
  const {values} = parseArgs({
    args,
    options: {
      source: {type: 'string'},
      output: {type: 'string'},
      directory: {type: 'string'},
      url: {type: 'string'},
      revision: {type: 'string'},
      expires: {type: 'string'},
      previous: {type: 'string'},
      'first-release': {type: 'boolean'},
      'private-key': {type: 'string'},
      'public-key': {type: 'string'},
      'publish-v2': {type: 'boolean'},
      'verify-v2': {type: 'boolean'},
      'publish-v3': {type: 'boolean'},
      'verify-v3': {type: 'boolean'},
      'desktop-only': {type: 'boolean'},
      'not-before': {type: 'string'},
      'predecessor-v3': {type: 'string'},
      'desktop-public-key': {type: 'string'},
      trust: {type: 'string'},
      epoch: {type: 'string'},
      'recovery-private-key': {type: 'string'},
      'recovery-public-key': {type: 'string'},
      'legacy-private-key': {type: 'string'},
      'previous-public-key': {type: 'string'},
      'preserve-legacy': {type: 'boolean'},
      'allow-expired-legacy': {type: 'boolean'}
    }
  })
  if (command === 'keygen') {
    const publicPath = await createKeyPair(values.output)
    console.log(`Public key: ${publicPath}`)
    return
  }
  if (command === 'public-key') {
    if (!values['public-key']) throw new Error('Public-key requires --public-key')
    console.log(getPublicKeyBytes(await loadKey(values['public-key'], 'public')).toString('base64'))
    return
  }
  if (command === 'trust') {
    const trust = await createTrustMetadata({
      output: values.output,
      recoveryPrivateKey: values['recovery-private-key'],
      publicKey: values['public-key'],
      epoch: Number(values.epoch)
    })
    console.log(`Trust metadata: epoch ${trust.epoch}`)
    return
  }
  const expiresAt = Math.floor(Date.parse(values.expires) / 1000)
  if (command === 'trust-desktop') {
    const trust = await createDesktopTrust({
      output: values.output,
      recoveryPrivateKey: values['recovery-private-key'],
      publicKey: values['public-key'],
      epoch: Number(values.epoch),
      notBefore: Math.floor(Date.parse(values['not-before']) / 1000),
      expiresAt: values.expires === undefined ? undefined : expiresAt
    })
    console.log(`Desktop trust metadata: epoch ${trust.epoch}`)
    return
  }

  let catalog
  switch (command) {
    case 'validate':
      ;({desktop: catalog} = await readRegistry(values.source ?? registryRoot, 1, secondsNow() + 1, values['desktop-only']))
      validateNewServiceReferences(catalog)
      break
    case 'build':
      catalog = await buildCatalog({
        source: values.source,
        output: values.output,
        privateKey: values['private-key'],
        revision: Number(values.revision),
        expiresAt: Math.floor(Date.parse(values.expires) / 1000),
        previous: values.previous,
        firstRelease: values['first-release'],
        publishV2: values['publish-v2'],
        publishV3: values['publish-v3'],
        desktopOnly: values['desktop-only'],
        trust: values.trust,
        recoveryPublicKey: values['recovery-public-key'],
        legacyPrivateKey: values['legacy-private-key'],
        previousPublicKey: values['previous-public-key'],
        preserveLegacy: values['preserve-legacy']
      })
      break
    case 'build-desktop-v4':
      catalog = await buildDesktopV4({
        source: values.source,
        output: values.output,
        privateKey: values['private-key'],
        recoveryPublicKey: values['recovery-public-key'],
        trust: values.trust,
        revision: Number(values.revision),
        expiresAt,
        previous: values.previous,
        firstRelease: values['first-release'],
        predecessorV3: values['predecessor-v3'],
        desktopPublicKey: values['desktop-public-key']
      })
      break
    case 'verify-desktop-v4':
      catalog = await verifyDesktopV4Distribution({
        directory: values.directory,
        url: values.url,
        recoveryPublicKey: values['recovery-public-key'],
        desktopPublicKey: values['desktop-public-key']
      })
      break
    case 'renew-desktop-v4':
      catalog = await renewDesktopV4({
        previous: values.previous,
        output: values.output,
        privateKey: values['private-key'],
        recoveryPublicKey: values['recovery-public-key']
      })
      if (!catalog) {
        console.log('Desktop catalog is current. No candidate was written.')
        return
      }
      break
    case 'verify':
      catalog = await verifyDistribution({
        directory: values.directory,
        url: values.url,
        publicKey: values['public-key'],
        recoveryPublicKey: values['recovery-public-key'],
        verifyV2: values['verify-v2'],
        verifyV3: values['verify-v3'],
        desktopOnly: values['desktop-only'],
        allowExpiredLegacy: values['allow-expired-legacy']
      })
      break
    default:
      throw new Error('Use validate, build, verify, keygen, public-key, trust, trust-desktop, build-desktop-v4, verify-desktop-v4, or renew-desktop-v4')
  }
  console.log(`${command}: ${catalog.plugins.length} plugins, revision ${catalog.revision}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    if (error.cause) console.error(error.cause.message)
    process.exitCode = 1
  })
}
