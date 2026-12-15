import {version} from '../../package.json'

declare const __BILIMUSIC_BUILD_NUMBER__: number
declare const __BILIMUSIC_ANDROID_FIX__: boolean

export const isAndroidFix = typeof __BILIMUSIC_ANDROID_FIX__ === 'boolean' && __BILIMUSIC_ANDROID_FIX__

export function formatReleaseVersion(release: string, build?: number): string {
  return typeof build === 'number' && Number.isInteger(build) && build > 0 ? `${release}.${build}` : release
}

export function formatDisplayVersion(release: string, build?: number): string {
  if (isAndroidFix) {
    return build && build > 1 ? `${release}.${String(build - 1).padStart(2, '0')}` : release
  }
  return formatReleaseVersion(release, build)
}

const currentBuild = typeof __BILIMUSIC_BUILD_NUMBER__ === 'number' ? __BILIMUSIC_BUILD_NUMBER__ : undefined
export const currentDisplayVersion = formatDisplayVersion(version, currentBuild)

const versionPattern = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+)|)(?:\+([0-9A-Za-z.-]+)|)$/
const identifierPattern = /^[0-9A-Za-z-]+$/

function parseVersion(value: string) {
  const match = value.length <= 128 && versionPattern.exec(value)
  if (!match) throw new Error('版本信息格式异常，请稍后重试')
  const core = match.slice(1, 4)
  const pre = match[4]?.split('.') || []
  const build = match[5]?.split('.') || []
  const invalid = core.some(part => part.length > 1 && part.startsWith('0')) || pre.some(part => !identifierPattern.test(part) || (/^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) || build.some(part => !identifierPattern.test(part))
  if (invalid) throw new Error('版本信息格式异常，请稍后重试')
  return {core, pre}
}

// SemVer numeric identifiers are decimal strings without leading zeros.
function compareNumeric(left: string, right: string): -1 | 0 | 1 {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1
  return left === right ? 0 : left < right ? -1 : 1
}

/** SemVer ordering, including numeric preview numbers; build metadata is ignored. */
export function compareVersions(left: string, right: string): -1 | 0 | 1 {
  const a = parseVersion(left),
    b = parseVersion(right)
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return compareNumeric(a.core[i], b.core[i])
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (a.pre[i] === undefined) return -1
    if (b.pre[i] === undefined) return 1
    if (a.pre[i] === b.pre[i]) continue
    const an = /^\d+$/.test(a.pre[i]),
      bn = /^\d+$/.test(b.pre[i])
    if (an && bn) return compareNumeric(a.pre[i], b.pre[i])
    if (an !== bn) return an ? -1 : 1
    return a.pre[i] > b.pre[i] ? 1 : -1
  }
  return 0
}
