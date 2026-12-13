// Validate the file list from `npm pack --dry-run --json` before publishing.
// Usage: node scripts/plugins/check-npm-pack.mjs <plugin-sdk|plugin-ui|plugin-tools> <pack.json>
//
// The whitelist deliberately allows the `.map` files that the TypeScript build
// emits under `dist/` (tools: `*.js.map` / `*.d.ts.map`, SDK: `*.d.mts.map`)
// while keeping tests, scripts and build sources out of the tarball.
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const sharedRoot = [/^(package\.json|LICENSE|README\.md)$/, /^[a-z0-9-]+\.mjs$/, /^[a-z0-9-]+\.d\.mts$/]
const sdkDist = [/^dist\/[a-z0-9-]+\.d\.mts$/, /^dist\/[a-z0-9-]+\.d\.mts\.map$/]
const packedSdk = [/^\.packed\/plugin-sdk\/(package\.json|LICENSE|README\.md)$/, /^\.packed\/plugin-sdk\/[a-z0-9-]+\.mjs$/, /^\.packed\/plugin-sdk\/[a-z0-9-]+\.d\.mts$/, /^\.packed\/plugin-sdk\/dist\/[a-z0-9-]+\.d\.mts$/, /^\.packed\/plugin-sdk\/dist\/[a-z0-9-]+\.d\.mts\.map$/]

export const PACKAGES = {
  'plugin-sdk': {
    name: '@bilimusic/plugin-sdk',
    required: ['package.json', 'LICENSE', 'README.md', 'sdk.mjs', 'sdk.d.mts', 'contract.mjs', 'contract.d.mts', 'permissions.mjs', 'permissions.d.mts', 'limits.mjs', 'limits.d.mts', 'dist/contract.d.mts', 'dist/contract.d.mts.map'],
    allowed: [...sharedRoot, ...sdkDist]
  },
  'plugin-ui': {
    name: '@bilimusic/plugin-ui',
    required: ['package.json', 'LICENSE', 'README.md', 'index.mjs', 'index.d.mts', 'preact.mjs', 'preact.d.mts', 'registry.mjs', 'registry.d.mts', 'transfer.mjs'],
    allowed: sharedRoot
  },
  'plugin-tools': {
    name: '@bilimusic/plugin-tools',
    required: ['package.json', 'LICENSE', 'README.md', 'dist/cli.mjs', 'dist/index.js', 'dist/index.js.map', 'dist/index.d.ts', 'dist/index.d.ts.map', '.packed/catalog.mjs', '.packed/plugin-sdk/package.json'],
    allowed: [/^(package\.json|LICENSE|README\.md)$/, /^dist\/[a-z0-9-]+\.(?:mjs|js|d\.mts|d\.ts)(?:\.map)?$/, /^templates\/.+/, /^\.packed\/catalog\.mjs$/, ...packedSdk]
  }
}

export function packIssues(packageKey, paths) {
  const spec = PACKAGES[packageKey]
  if (!spec) return [`unknown package: ${packageKey}`]
  const issues = []
  for (const required of spec.required) {
    if (!paths.includes(required)) issues.push(`${spec.name}: missing ${required}`)
  }
  for (const path of paths) {
    if (!spec.allowed.some(pattern => pattern.test(path))) issues.push(`${spec.name}: unexpected ${path}`)
  }
  return issues
}

export function parsePackOutput(text) {
  const parsed = JSON.parse(text)
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  if (!entry || !Array.isArray(entry.files)) throw new Error('npm pack JSON has no files array')
  return entry.files.map(file => file.path)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [packageKey, packFile] = process.argv.slice(2)
  if (!packageKey || !packFile) {
    console.error('usage: node scripts/plugins/check-npm-pack.mjs <plugin-sdk|plugin-ui|plugin-tools> <pack.json>')
    process.exit(2)
  }
  let issues
  try {
    issues = packIssues(packageKey, parsePackOutput(readFileSync(packFile, 'utf8')))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
  if (issues.length) {
    console.error(issues.join('\n'))
    process.exit(1)
  }
  console.log(`${PACKAGES[packageKey].name}: pack contents match the release whitelist`)
}
