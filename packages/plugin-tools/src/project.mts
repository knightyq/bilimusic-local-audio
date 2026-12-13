import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstat, mkdir, readFile, readdir, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {build, type Plugin} from 'esbuild'
import {buildPluginArchive, LIMITS, readPluginArchive} from '../dist/archive.js'
import {contract, sdkRoot} from '../dist/sdk-source.js'

export {sdkRoot}
const {PLUGIN_VIEW_TARGETS, isPackagePath, validateManifest} = contract
const entryExtensions = ['.ts', '.tsx', '.jsx', '.js', '.mjs']
const packageDirectories = ['code', 'views', 'assets', 'themes', 'icons']
const outputName = (name: string): string => name.replace(/\.(?:ts|tsx|jsx|mjs)$/, '.js')
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

async function fileMetadata(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function projectFiles(directory: string): Promise<string[]> {
  const files: string[] = []
  async function walk(folder: string): Promise<void> {
    const metadata = await fileMetadata(join(directory, folder))
    if (!metadata) return
    if (!metadata.isDirectory()) throw new Error(`Expected a plugin project directory: ${folder}`)
    for (const name of (await readdir(join(directory, folder))).sort()) {
      const relative = `${folder}/${name}`
      if (!isPackagePath(relative)) throw new Error(`Invalid source path: ${relative}`)
      const entry = await lstat(join(directory, relative))
      if (entry.isDirectory()) await walk(relative)
      else if (entry.isFile() && entry.size <= LIMITS.expanded) files.push(relative)
      else throw new Error(`Unsupported plugin project file: ${relative}`)
      if (files.length > LIMITS.files - 1) throw new Error('Plugin project contains too many files')
    }
  }
  for (const folder of packageDirectories) await walk(folder)
  return files
}

const isolateView: Plugin = {
  name: 'bilimusic-standard-boundary',
  setup(api) {
    // Only the exact core module is supplied by the standard UI runtime.
    api.onResolve({filter: /^preact$/}, ({path}) => ({path, external: true}))
    api.onResolve({filter: /^(?:node:|@bilimusic\/plugin-sdk(?:\/|$))/}, ({path}) => ({errors: [{text: 'Standard UI cannot import ' + path + '; send an action to the logic entry'}]}))
  }
}

async function bundle(directory: string, relative: string, kind: 'logic' | 'standard' | 'webview', viewTargets: readonly string[]): Promise<Buffer> {
  const logic = kind === 'logic'
  const standard = kind === 'standard'
  const isolated = standard ? [isolateView] : []
  const {outputFiles = [], metafile} = await build({
    metafile: standard,
    ...(standard ? {jsx: 'automatic', jsxImportSource: 'preact', conditions: ['browser', 'import'], define: {'process.env.NODE_ENV': '"production"'}} : {}),
    absWorkingDir: directory,
    entryPoints: [relative],
    outdir: 'dist',
    bundle: true,
    format: 'esm',
    platform: kind === 'webview' ? 'browser' : 'neutral',
    target: kind === 'webview' ? [...viewTargets] : 'es2022',
    // esbuild's development comments contain paths relative to the author
    // checkout. Strip those paths so the signed bytes are location independent.
    minifyWhitespace: true,
    write: false,
    logLevel: 'silent',
    external: logic ? ['@bilimusic/plugin-sdk'] : [],
    plugins:
      kind !== 'webview'
        ? isolated
        : [
            {
              name: 'bilimusic-public-sdk',
              setup(api) {
                api.onResolve({filter: /^@bilimusic\/plugin-sdk(?:\/view)?$/}, ({path}) => ({path: join(sdkRoot, path.endsWith('/view') ? 'view.mjs' : 'sdk.mjs')}))
              }
            }
          ]
  })
  const code = outputFiles.filter(file => file.path.endsWith('.js'))
  if (code.length !== 1 || outputFiles.length !== 1) {
    throw new Error(`Build ${relative} as one JS module; use dedicated package resources for styles and images`)
  }
  if (standard && !Object.values(metafile?.outputs ?? {}).some(o => o.exports.includes('default'))) throw new Error('Standard UI must export a default view: ' + relative)
  return Buffer.from(code[0].contents)
}

export async function readProjectManifest(directory: string): Promise<PluginManifest> {
  const path = join(directory, 'manifest.json')
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.size <= 0 || metadata.size > LIMITS.manifest) throw new Error('Invalid plugin project manifest file')
  return validateManifest(JSON.parse(await readFile(path, 'utf8')))
}

export interface BuildOptions {
  version?: string
  write?: boolean
  output?: string
}

export interface ProjectBuild {
  manifest: PluginManifest
  bytes: Uint8Array
  sha256: string
  path: string
}

export async function buildProject(root: string, {version, write = true, output}: BuildOptions = {}): Promise<ProjectBuild> {
  const directory = resolve(root)
  const manifest = {...(await readProjectManifest(directory))}
  if (version !== undefined) manifest.version = version
  validateManifest(manifest)
  const sourceFiles = await projectFiles(directory)
  const viewTargets = [...new Set(manifest.platforms.map(platform => PLUGIN_VIEW_TARGETS[platform]))].sort()
  const entries = new Map<string, Uint8Array>([['manifest.json', Buffer.from(json(manifest))]])
  function add(name: string, content: Uint8Array): void {
    if (entries.has(name)) throw new Error(`Multiple project sources produce ${name}`)
    entries.set(name, content)
  }

  const jsFile = (name: string): boolean => entryExtensions.some(ext => name.endsWith(ext))
  async function compile(entry: string, kind: 'logic' | 'standard') {
    const candidates = sourceFiles.filter(name => jsFile(name) && outputName(name) === entry)
    if (candidates.length !== 1) throw new Error('Provide exactly one source file for ' + entry)
    add(entry, await bundle(directory, candidates[0], kind, viewTargets))
  }
  if (manifest.entry) await compile(manifest.entry, 'logic')
  for (const view of manifest.contributes?.views ?? []) {
    if ('uiEntry' in view && !entries.has(view.uiEntry)) await compile(view.uiEntry, 'standard')
  }
  for (const name of sourceFiles) {
    if (name.startsWith('code/')) continue
    if (name.startsWith('views/') && jsFile(name)) add(outputName(name), await bundle(directory, name, 'webview', viewTargets))
    else add(name, await readFile(join(directory, name)))
  }

  const bytes = buildPluginArchive(entries)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const path = resolve(directory, output ?? join('.bilimusic', 'build', `${manifest.id}-${manifest.version}.bmplugin`))
  if (write) {
    await mkdir(dirname(path), {recursive: true})
    await writeFile(path, bytes)
  }
  return {manifest, bytes, sha256, path}
}

export async function validateProject(root: string): Promise<PluginManifest> {
  const {bytes} = await buildProject(root, {write: false})
  return readPluginArchive(bytes).manifest
}

export function testProject(directory: string): void {
  const env = {...process.env}
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--test'], {cwd: directory, env, stdio: 'inherit'})
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Author project tests failed')
}
