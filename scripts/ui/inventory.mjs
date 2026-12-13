import {execFileSync} from 'node:child_process'
import {existsSync, readFileSync} from 'node:fs'
import {posix} from 'node:path'
import ts from 'typescript'

const sourceFile = /\.(?:tsx?|[cm]?jsx?|css|html)$/
const scriptStyle = /(?:\.style[.[]|\.cssText|\.insertRule\(|createElement\(['"]style['"]|\.setProperty\(['"]--|\.adoptedStyleSheets)/
const nativeSource = /^(?:platforms|native|src-tauri)\/.*\.(?:kt|rs|ets|swift|m|mm)$/
const nativeSurface = /\b(?:WebView|WKWebView|WindowInsets|UIWindow|WebviewWindowBuilder|WebviewBuilder|WindowManager|WindowInsetsCompat|safeAreaInsets|expandSafeArea|safeAreaPadding)\b/
const roots = /^(?:src|public|website\/public|packages\/plugin-tools\/(?:examples|templates)|scripts\/plugins\/preview|plugins\/desktop|src-tauri\/src\/plugin_runtime)\//
export const read = file => readFileSync(file, 'utf8')
export function paths() {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024})
    .split('\0')
    .filter(path => path && existsSync(path))
    .sort()
}
function isContainer(path) {
  return nativeSurface.test(read(path)) || /(?:floating_lyrics|FloatingLyrics|MainActivity|window_lifecycle|windows_taskbar|EntryAbility|plugin_runtime\/page\.rs)/.test(path)
}
function roleOf(path) {
  if (path.endsWith('.html')) return 'entry'
  if (path.endsWith('.css')) return 'styles'
  const code = read(path)
  if (/\.[jt]sx$/.test(path)) return /(?:createPortal\(|<\w*(?:Dialog|Sheet|Popover)\b|role=["'](?:dialog|alertdialog)["'])/.test(code) ? 'overlay' : 'component'
  if (scriptStyle.test(code)) return 'dynamic'
}
export function discover(files = paths()) {
  const sources = new Map()
  for (const path of files) {
    if (/(?:^|\/)(?:test|tests|testFixtures|node_modules|target|dist)\//.test(path)) continue
    if (nativeSource.test(path)) {
      if (isContainer(path)) sources.set(path, 'native')
      continue
    }
    if (!sourceFile.test(path) || (!roots.test(path) && path.includes('/'))) continue
    const role = roleOf(path)
    if (role) sources.set(path, role)
  }
  return sources
}
export function routes(file, code = read(file)) {
  let matches = []
  if (file === 'src/app/App.tsx') matches = [...code.matchAll(/activeNav\s*[!=]==\s*'([^']+)'/g)].map(match => match[1])
  if (file === 'src/large-screen/Library.tsx') {
    const definition = code.split('export type Route =')[1]?.split('export type Navigate')[0] ?? ''
    matches = [...definition.matchAll(/kind:\s*([^;}]+)/g)].flatMap(match => [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1]))
  }
  return [...new Set(matches)].sort()
}
export function inventoryErrors(surfaces, found) {
  const expected = new Map()
  const issues = []
  const ids = new Set()
  for (const entry of surfaces) {
    if (ids.has(entry.id)) issues.push('duplicate surface ' + entry.id)
    ids.add(entry.id)
    for (const key of ['entry', 'container', 'themes', 'inputs', 'controls', 'cases']) if (!entry[key]?.length) issues.push(entry.id + ' needs ' + key)
    if (!found.has(entry.entry)) issues.push('unknown entry ' + entry.entry)
    checkFiles(entry, expected, found, issues)
  }
  for (const file of found.keys()) if (!expected.has(file)) issues.push('unregistered ' + file)
  return issues
}
function checkFiles(entry, expected, found, issues) {
  for (const [path, role] of Object.entries(entry.files)) {
    if (expected.has(path)) issues.push('duplicate path ' + path)
    expected.set(path, role)
    if (found.get(path) !== role) issues.push('missing file or changed role ' + path)
    if (found.has(path) && JSON.stringify(routes(path)) !== JSON.stringify(entry.routes?.[path] ?? [])) issues.push('changed routes ' + path)
  }
}
const shared = [
  /^src\/(?:main\.tsx|app\/|shared\/|styles\/|features\/plugins\/|large-screen\/main\.tsx|services\/(?:theme|safeArea|extension|immersiveWindow))/,
  /^(?:scripts\/ui\/|tests\/ui\/|\.storybook\/|\.github\/workflows\/|public\/|src-tauri\/src\/plugin_runtime\/|(?:large-screen|index)\.html|(?:eslint|stylelint|vite)\.config\.|package(?:-lock)?\.json)/
]
export function dependencyGraph(files = paths()) {
  const pathsSet = new Set(files)
  const imports = new Map()
  for (const file of files) {
    if (!roots.test(file) || !sourceFile.test(file)) continue
    const text = read(file)
    const names = file.endsWith('.css') ? [...text.matchAll(/@import\s+["']([^"']+)/g)].map(match => match[1]) : ts.preProcessFile(text, true, true).importedFiles.map(item => item.fileName)
    const deps = names
      .filter(name => name.startsWith('.'))
      .map(name => {
        const base = posix.join(posix.dirname(file), name)
        return ['', '.ts', '.tsx', '.js', '.mjs', '.css', '/index.ts', '/index.tsx'].map(ext => base + ext).find(path => pathsSet.has(path))
      })
      .filter(Boolean)
    imports.set(file, deps)
  }
  return imports
}
export function selectSurfaces(all, changed, graph) {
  if (!changed.length || changed.some(path => shared.some(rule => rule.test(path)))) return all
  const affected = new Set(changed)
  const consumers = new Map()
  for (const [file, deps] of graph)
    for (const dep of deps) {
      if (!consumers.has(dep)) consumers.set(dep, [])
      consumers.get(dep).push(file)
    }
  for (const file of affected) for (const consumer of consumers.get(file) ?? []) affected.add(consumer)
  const selected = all.filter(surface => Object.keys(surface.files).some(path => affected.has(path)))
  return selected.length ? selected : all
}

function surfaceControls(entry, registry) {
  const used = new Set()
  for (const path of Object.keys(entry.files)) {
    if (!path.endsWith('.tsx') || !existsSync(path)) continue
    for (const [, id] of read(path).matchAll(/<([A-Z]\w*)\b/g)) if (Object.hasOwn(registry, id)) used.add(id)
  }
  return used.size ? [...used].sort() : ['local']
}
function surfaceErrors(entry, registry) {
  const issues = []
  if (!entry.behavior || !entry.regression?.length) issues.push('Missing regression for ' + entry.id)
  for (const path of entry.regression ?? []) if (!existsSync(path)) issues.push('Missing regression ' + path)
  const actual = surfaceControls(entry, registry)
  if (actual.join() !== [...entry.controls].sort().join()) issues.push(entry.id + ' uses ' + actual.join(', '))
  return issues
}
export function controlErrors(surfaces, registry) {
  const issues = []
  for (const [id, control] of Object.entries(registry)) {
    for (const path of [control.source, control.example]) if (!path || !existsSync(path)) issues.push('Missing ' + id + ' reference ' + path)
  }
  return issues.concat(surfaces.flatMap(entry => surfaceErrors(entry, registry)))
}
