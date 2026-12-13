#!/usr/bin/env node
import {cp, mkdir, readdir, realpath, writeFile} from 'node:fs/promises'
import {join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import type {Platform, PluginManifest} from '@bilimusic/plugin-sdk'
import {contract} from '../dist/sdk-source.js'
import {startDevelopment} from './dev.mjs'
import {buildProject, sdkRoot, testProject, validateProject} from './project.mjs'

const templates = fileURLToPath(new URL('../templates', import.meta.url))
const {HOST_API_VERSION, PLUGIN_PLATFORMS, validateManifest} = contract
const distribution = ['LICENSE', 'contract.mjs', 'contract.d.mts', 'dist', 'limits.mjs', 'limits.d.mts', 'package.json', 'permissions.mjs', 'permissions.d.mts', 'sdk.mjs', 'sdk.d.mts', 'view.mjs', 'view.d.mts', 'theme.mjs', 'theme.d.mts', 'webview.mjs', 'webview.d.mts']
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
const publishHelp = `publish [project] [--release-url https://…/plugin.bmplugin] [--repo owner/name]
  [--author-name name] [--repository https://…] [--support-url https://…]
  [--dry-run] [--registry-dir path/to/local/submission/repo]
`
const help = `bilimusic-plugin <init|validate|test|build|dev|publish|import-icons> [project]

init [project] --id author.name [--platforms ${PLUGIN_PLATFORMS.join(',')}] [--min-app-version 0.4.8]
validate [project]
test [project]
build [project] [--output filename.bmplugin]
dev [project] [--port 0] [--catalog path/to/scripts/plugins/catalog.mjs]
import-icons --from svg-dir|iconify <input> [--map mapping.json] --output theme.json
${publishHelp}`

export function desktopDevelopmentCommands(env: Record<string, string>): {identifier: string; sh: string; powershell: string} {
  const entries = Object.entries(env)
  const launch = 'npm run tauri -- dev'
  const sh = entries.map(([name, value]) => name + "='" + value.replaceAll("'", "'\\''") + "'")
  const powershell = entries.map(([name, value]) => '$env:' + name + " = '" + value.replaceAll("'", "''") + "'")
  return {
    identifier: `app.resonance.plugin-dev-${env.BILIMUSIC_PLUGIN_DEV_SESSION}`,
    sh: `env ${sh.join(' ')} ${launch}`,
    powershell: `${powershell.join('; ')}; ${launch}`
  }
}

export interface InitializeOptions {
  id: string
  platforms?: Platform[]
  minAppVersion?: string
}

export async function initializeProject(root: string, {id, platforms = [...PLUGIN_PLATFORMS], minAppVersion = '0.4.8'}: InitializeOptions): Promise<PluginManifest> {
  if (platforms.some(platform => !PLUGIN_PLATFORMS.includes(platform))) throw new Error(`Choose platforms from ${PLUGIN_PLATFORMS.join(', ')}`)
  const manifest = validateManifest({
    id,
    platforms,
    minAppVersion,
    format: 'bmplugin/1',
    hostApiVersion: HOST_API_VERSION,
    version: '1.0.0',
    entry: 'code/main.js',
    permissions: [{name: 'views.open'}, {name: 'chapters.read'}, {name: 'chapters.write'}],
    contributes: {
      commands: [{id: 'edit', title: '编辑当前章节', placements: ['plugin.tools', 'commandPalette']}],
      views: [{id: 'editor', title: '章节编辑器', entry: 'views/editor/index.html', presentation: 'page'}]
    }
  })
  const directory = resolve(root)
  await mkdir(directory, {recursive: true})
  if ((await readdir(directory)).length) throw new Error('Initialize in an empty project directory')
  for (const name of ['code', 'views', 'tests']) await cp(join(templates, name), join(directory, name), {recursive: true})
  await writeFile(join(directory, 'manifest.json'), json(manifest), {flag: 'wx'})
  await writeFile(
    join(directory, 'package.json'),
    json({
      name: id,
      version: manifest.version,
      type: 'module',
      private: true,
      dependencies: {'@bilimusic/plugin-sdk': 'file:vendor/plugin-sdk'}
    }),
    {flag: 'wx'}
  )
  await writeFile(join(directory, '.gitignore'), 'node_modules/\n.bilimusic/\n', {flag: 'wx'})
  await writeFile(join(directory, 'README.md'), '# 章节编辑器\n\n在本目录运行 `bilimusic-plugin test` 和 `bilimusic-plugin validate`。\n用 `bilimusic-plugin build` 生成签名目录可读取的包。\n开发调试用 `bilimusic-plugin dev` 生成回环测试目录。\n', {flag: 'wx'})
  const sdk = join(directory, 'vendor', 'plugin-sdk')
  await mkdir(sdk, {recursive: true})
  for (const name of distribution) await cp(join(sdkRoot, name), join(sdk, name), {recursive: true})
  return manifest
}

export async function runCli(args: string[], cwd = process.cwd()): Promise<void> {
  const {positionals, values} = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: {type: 'boolean', short: 'h'},
      id: {type: 'string'},
      platforms: {type: 'string'},
      'min-app-version': {type: 'string'},
      output: {type: 'string'},
      port: {type: 'string'},
      catalog: {type: 'string'},
      'release-url': {type: 'string'},
      repo: {type: 'string'},
      'author-name': {type: 'string'},
      repository: {type: 'string'},
      'support-url': {type: 'string'},
      'dry-run': {type: 'boolean'},
      'registry-dir': {type: 'string'},
      from: {type: 'string'},
      map: {type: 'string'}
    }
  })
  const [command, project = '.'] = positionals
  const directory = resolve(cwd, project)
  if (values.help || !command) {
    console.log(command === 'publish' ? publishHelp : help)
    return
  }
  if (positionals.length > 2) throw new Error('Use one project path')
  switch (command) {
    case 'import-icons': {
      const from = values.from
      if (positionals.length !== 2 || !values.output || (from !== 'svg-dir' && from !== 'iconify')) throw new Error(help)
      const {importIcons} = await import('./import-icons.mjs')
      const {theme} = await import('../dist/sdk-source.js')
      const document = await importIcons({from, input: directory, mapPath: values.map && resolve(cwd, values.map)})
      const output = JSON.stringify(document) + '\n'
      theme.validateIconThemeDocument(document, Buffer.byteLength(output))
      await writeFile(resolve(cwd, values.output), output)
      console.log(`已导入 ${Object.keys(document.icons).length} / ${theme.ICON_SLOTS.length} 个语义槽位`)
      break
    }
    case 'init': {
      if (!values.id) throw new Error('Supply an ID such as --id author.chapter-editor')
      const manifest = await initializeProject(directory, {
        id: values.id,
        platforms: values.platforms?.split(',') as Platform[] | undefined,
        minAppVersion: values['min-app-version']
      })
      console.log(`${manifest.id} ${directory}`)
      break
    }
    case 'validate': {
      const manifest = await validateProject(directory)
      console.log(`${manifest.id} ${manifest.version} valid`)
      break
    }
    case 'build': {
      const {path, sha256} = await buildProject(directory, {output: values.output})
      console.log(JSON.stringify({path, sha256}))
      break
    }
    case 'test':
      testProject(directory)
      break
    case 'publish': {
      const {publishProject} = await import('./publish.mjs')
      await publishProject(directory, {
        releaseUrl: values['release-url'],
        repo: values.repo,
        authorName: values['author-name'],
        repository: values.repository,
        supportUrl: values['support-url'],
        dryRun: values['dry-run'],
        registryDir: values['registry-dir'] && resolve(cwd, values['registry-dir'])
      })
      break
    }
    case 'dev': {
      const port = values.port === undefined ? 0 : Number(values.port)
      if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid port number')
      const local = await startDevelopment(directory, {
        port,
        catalogPath: values.catalog && resolve(cwd, values.catalog),
        onUpdate: entry => console.log(JSON.stringify({event: 'catalog-updated', ...entry})),
        onError: error => console.error(error.message)
      })
      console.log(JSON.stringify({event: 'ready', id: local.id, url: local.url, env: local.env}))
      const {identifier, sh, powershell} = desktopDevelopmentCommands(local.env)
      console.log(`在 BiliMusic 宿主仓库根目录的新终端运行。隔离应用标识 ${identifier}。`)
      console.log(`macOS / Linux\n${sh}\nWindows PowerShell\n${powershell}`)
      const stop = () => void local.stop().catch(error => console.error(error.message))
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      break
    }
    default:
      throw new Error(help)
  }
}

// Early Node 22 builds need a fallback. Windows may spell the same temp
// directory as a short path in one argument and a long path in the other.
async function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main
  if (!process.argv[1]) return false
  const canonical = (path: string) => realpath(path).catch(() => resolve(path))
  return relative(await canonical(process.argv[1]), await canonical(fileURLToPath(import.meta.url))) === ''
}

if (await isEntryPoint()) {
  await runCli(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
