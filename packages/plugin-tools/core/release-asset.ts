import {createHash} from 'node:crypto'

const limit = 16 * 1024 * 1024
const assetHosts = new Set(['objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com'])
const githubAsset = /^\/[\w.-]+\/[\w.-]+\/releases\/download\/[^/]+\/[\w.-]+\.bmplugin$/u

export interface ReleaseAsset {
  releaseUrl?: string
  size?: number
  sha256?: string
}

export type AssetFetcher = (url: URL, init: {redirect: 'manual'; signal: AbortSignal}) => Promise<Response>

export function validateReleaseUrl(value: unknown, redirect = false): URL {
  if (typeof value !== 'string' || value.length > (redirect ? 4096 : 800) || !value.startsWith('https://') || /[\s\\]/u.test(value)) throw new Error('Invalid Release asset URL')
  const url = new URL(value)
  const github = url.hostname === 'github.com' && !url.search && githubAsset.test(url.pathname)
  const direct = assetHosts.has(url.hostname) && (redirect || (!url.search && url.pathname.endsWith('.bmplugin')))
  if (url.username || url.password || url.port || url.hash || !(github || direct)) throw new Error('Invalid Release asset URL')
  return url
}

export async function downloadReleaseAsset({releaseUrl, size, sha256}: ReleaseAsset, fetchAsset: AssetFetcher = fetch): Promise<Buffer> {
  if (size === undefined || !Number.isSafeInteger(size) || size < 1 || size > limit || !/^[0-9a-f]{64}$/u.test(sha256 ?? '')) throw new Error('Invalid Release asset digest or size')
  let url = validateReleaseUrl(releaseUrl)
  const signal = AbortSignal.timeout(30_000)
  for (let hops = 0; hops < 5; hops++) {
    const response = await fetchAsset(url, {redirect: 'manual', signal})
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!location) throw new Error('Missing Release redirect location')
      url = validateReleaseUrl(new URL(location, url).href, true)
      continue
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > size) {
      await response.body?.cancel()
      throw new Error(`Release asset download failed (HTTP ${response.status} or invalid size)`)
    }
    const chunks: Uint8Array[] = []
    let received = 0
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.length
      if (received > size) throw new Error('Release asset exceeds its declared size')
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks, received)
    if (received !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('Release asset size or SHA-256 mismatch')
    return bytes
  }
  throw new Error('Too many Release asset redirects')
}
