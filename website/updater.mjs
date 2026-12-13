import {readFileSync} from 'node:fs'
import {HttpError} from './validation.mjs'

export function updaterManifest(file = process.env.UPDATER_MANIFEST_PATH || new URL('./updater.json', import.meta.url)) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value && Object.keys(value.platforms || {}).length ? value : null
  } catch {
    return null
  }
}
// Aggregate successful app downloads in the same counters as website downloads.
// No device identifier, account or browsing data is sent by the client.
export function validateUpdateDownload(body, releases) {
  const platform = releases.platforms.find(p => p.id === body?.platform && p.status === 'available')
  if (!platform || !['mac', 'mac-intel', 'windows', 'windows-arm64', 'android', 'android-large', 'android-large-armv7'].includes(platform.id) || body.version !== (platform.version || releases.version) || body.source !== 'ota') {
    throw new HttpError(400, '更新包信息不正确。')
  }
  return {version: body.version, platform: platform.id, source: 'ota'}
}

// The two v1 feeds remain unchanged for installed clients. An identified request exposes only
// same-origin routes. Never accept a redirect destination from the request.
const targets = new Map([
  ['mac', 'darwin-aarch64'],
  ['mac-intel', 'darwin-x86_64'],
  ['windows', 'windows-x86_64'],
  ['windows-arm64', 'windows-aarch64']
])
const site = 'https://bilimusic.cn'
const github = 'https://github.com/licpp/BiliMusic-Desktop/releases/download/'
const cnb = 'https://cnb.cool/bilimusic-desktop/releases/-/releases/download/'

function destinations(item, version, file, ota) {
  if (!/^BiliMusic_[\w.-]+$/.test(file) || !/^\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new HttpError(503, '更新包配置异常。')
  const suffix = 'v' + version + '/' + file
  // Historical desktop feeds name the old primary. GitHub contains the
  // identical signed archive and remains available for these builds.
  const primary = ota ? item.url : item.channels.find(c => c.id === 'github')?.url
  const urls = []
  if (item.cnbUrl === cnb + suffix) urls.push(item.cnbUrl)
  if (primary === github + suffix || (ota && primary === 'https://gitee.com/yoaker/BiliMusic-Desktop/releases/download/' + suffix)) urls.push(github + suffix)
  if (!urls.length) throw new HttpError(503, '更新源暂不可用。')
  return urls
}

function parseRoute(path) {
  const parts = path.split('/')
  const [, , , , platform, clientVersion, clientBuild, kind, digest, index, requestedFile] = parts
  if (!path.startsWith('/api/v1/updates/') || ![8, 11].includes(parts.length) || !/^[a-z0-9-]{1,40}$/.test(platform) || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(clientVersion) || !/^([1-9]|[1-4]\d|50)$/.test(clientBuild) || !['releases', 'updater'].includes(kind)) throw new HttpError(400, '更新请求无效。')
  if (parts.length === 11 && (!/^[a-f0-9]{64}$/.test(digest) || !/^\d$/.test(index) || !/^[\w.-]+$/.test(requestedFile))) throw new HttpError(400, '下载请求无效。')
  return {platform, clientVersion, clientBuild, kind, digest, index, requestedFile}
}
export function updateRoute(path, catalog, feed) {
  const {platform, clientVersion, clientBuild, kind, digest, index, requestedFile} = parseRoute(path)
  const row = catalog.platforms.find(p => p.id === platform && p.status === 'available')
  const ota = kind === 'updater'
  const target = targets.get(platform)
  const item = ota ? target && feed?.platforms?.[target] : row
  const version = row?.version || catalog.version
  if (!row || !item || (ota && (feed.version !== version || item.build !== row.build))) {
    if (digest) throw new HttpError(409, '更新已变化，请重新检查。')
    return ota ? null : {version, platforms: []}
  }
  const file = ota ? item.url.split('/').at(-1) : item.file
  const urls = destinations(item, version, file, ota)
  if (digest) {
    if (digest !== item.sha256 || requestedFile !== file || !urls[index]) throw new HttpError(409, '更新已变化，请重新检查。')
    return {location: urls[index]}
  }
  const root = site + '/api/v1/updates/' + platform + '/' + clientVersion + '/' + clientBuild + '/' + kind + '/' + item.sha256 + '/'
  const routes = urls.map((_, i) => root + i + '/' + file)
  const integrity = {size: item.size, sha256: item.sha256, build: item.build}
  if (ota) return {version, platforms: {[target]: {...integrity, signature: item.signature, url: routes[0], fallbacks: routes.slice(1)}}}
  return {version, updateNotes: catalog.updateNotes, platforms: [{...integrity, id: platform, status: row.status, file, channels: routes.map(url => ({url}))}]}
}

export function clientUpdatePath(request) {
  const {pathname, searchParams: params} = new URL(request, 'https://bilimusic.cn')
  if (!['/api/v1/releases', '/api/v1/updater'].includes(pathname)) return null
  const fields = ['platform', 'version', 'build']
  if (!fields.some(key => params.has(key))) return null
  const values = fields.map(key => params.get(key))
  if (fields.some(key => params.getAll(key).length !== 1) || values.some(value => !value || !/^[a-z0-9.-]+$/.test(value))) throw new HttpError(400, '更新请求无效。')
  return '/api/v1/updates/' + values.join('/') + '/' + pathname.split('/').at(-1)
}
