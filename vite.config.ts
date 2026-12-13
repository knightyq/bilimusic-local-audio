import {defineConfig, type Plugin} from 'vite'
import react from '@vitejs/plugin-react'
import {createHash} from 'node:crypto'
import {readdir, readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {androidFixBuildNumber} from './scripts/mobile-version.mjs'

function frontendProvenance(edition: string, platform: string, externalPlugins: boolean): Plugin {
  let target: string | string[] | false
  let publicDir = ''
  async function publicFiles(directory: string, prefix = ''): Promise<string[]> {
    const entries = await readdir(directory, {withFileTypes: true})
    const files = await Promise.all(
      entries.map(entry => {
        const name = prefix + entry.name
        return entry.isDirectory() ? publicFiles(join(directory, entry.name), name + '/') : [name]
      })
    )
    return files.flat()
  }
  return {
    name: 'bilimusic-frontend-provenance',
    apply: 'build',
    configResolved(config) {
      target = config.build.target
      publicDir = config.build.copyPublicDir ? config.publicDir : ''
    },
    async writeBundle(options, bundle) {
      if (!options.dir) throw new Error('Missing frontend output directory')
      if (externalPlugins) {
        const embedded = Object.values(bundle)
          .flatMap(item => (item.type === 'chunk' ? Object.keys(item.modules) : []))
          .map(path => path.replaceAll('\\', '/'))
          .filter(path => /\/(plugins\/desktop\/|src\/features\/recommendations\/|src\/services\/(biliFeed|hotSearch|recommendationMatching)\.ts|src\/features\/search\/ExploreCards\.tsx|src\/features\/settings\/ExtensionDailyPreview\.tsx)/.test(path))
        if (embedded.length) throw new Error(`Frontend build contains embedded plugin implementations: ${embedded.join(', ')}`)
      }
      const modules = Object.values(bundle)
        .flatMap(item => (item.type === 'chunk' ? Object.keys(item.modules) : []))
        .map(id => id.replaceAll('\\', '/'))
      const aria = modules.some(id => id.includes('/@react-aria/') || id.includes('/react-aria/'))
      const floating = modules.some(id => id.includes('/@floating-ui/'))
      const standard = edition === 'standard'
      const adapter = standard ? 'uiStandard.ts' : 'uiAdapter.ts'
      if (!modules.some(id => id.endsWith('/src/shared/' + adapter)) || aria !== standard || floating !== standard) throw new Error('Wrong control dependencies for ' + edition)
      const folder = options.dir
      const copiedFiles = publicDir ? await publicFiles(publicDir) : []
      const filenames = [...new Set([...Object.keys(bundle), ...copiedFiles])].sort()
      const files = Object.fromEntries(
        await Promise.all(
          filenames.map(async name => [
            name,
            createHash('sha256')
              .update(await readFile(join(folder, name)))
              .digest('hex')
          ])
        )
      )
      await writeFile(
        join(folder, 'frontend-build.json'),
        JSON.stringify(
          {
            edition,
            controls: {adapter, aria, floating},
            platform,
            target,
            ...(externalPlugins ? {pluginBusiness: 'external'} : {}),
            files
          },
          null,
          2
        )
      )
    }
  }
}

const androidWebViewPreflight: Plugin = {
  name: 'bilimusic-android-webview-preflight',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler(html) {
      const entry = /<script type="module" crossorigin src="([^"]+)"><\/script>/
      if (!entry.test(html)) throw new Error('Missing module entry for Android WebView preflight')
      return html.replace(entry, '<meta name="bilimusic-android-entry" content="$1">').replace(/<link rel="modulepreload"[^>]*>/g, '')
    }
  }
}

function controlEntry(mode: string) {
  return fileURLToPath(new URL(mode === 'large-screen' ? './src/shared/uiAdapter.ts' : './src/shared/uiStandard.ts', import.meta.url))
}

export default defineConfig(({mode}) => {
  // Tauri reports the Rust target's androideabi suffix for ARMv7.
  const tauriPlatform = process.env.TAURI_ENV_PLATFORM === 'androideabi' ? 'android' : process.env.TAURI_ENV_PLATFORM
  const platform = tauriPlatform || process.env.VITE_BILIMUSIC_PLATFORM || 'shared'
  const androidFix = platform === 'android' && mode !== 'large-screen'
  const externalPlugins = tauriPlatform === 'darwin' || process.env.VITE_BILIMUSIC_EXTERNAL_PLUGINS !== '0'
  return {
    resolve: {alias: [{find: /^\.\/uiAdapter$/, replacement: controlEntry(mode)}]},
    plugins: [
      react(),
      frontendProvenance(mode === 'large-screen' ? 'large-screen' : 'standard', platform, externalPlugins),
      ...(mode === 'large-screen'
        ? [
            {
              name: 'bilimusic-large-screen-entry',
              transformIndexHtml: {order: 'pre' as const, handler: (html: string) => html.replace('/src/main.tsx', '/src/large-screen/main.tsx')}
            }
          ]
        : tauriPlatform === 'android'
          ? [androidWebViewPreflight]
          : [])
    ],
    define: {
      'import.meta.env.VITE_BILIMUSIC_EDITION': JSON.stringify(mode === 'large-screen' ? 'large-screen' : 'standard'),
      'import.meta.env.VITE_BILIMUSIC_EXTERNAL_PLUGINS': JSON.stringify(externalPlugins ? '1' : '0'),
      __BILIMUSIC_BUILD_NUMBER__: androidFix ? androidFixBuildNumber() : Number(process.env.BILIMUSIC_BUILD_NUMBER ?? '1'),
      __BILIMUSIC_ANDROID_FIX__: androidFix
    },
    clearScreen: false,
    optimizeDeps: {entries: ['index.html']},
    server: {
      host: process.env.TAURI_DEV_HOST || '127.0.0.1',
      port: 1420,
      strictPort: true,
      // The Tauri build owns src-tauri. Watching target/ crashes Vite on Windows
      // when Cargo replaces a locked .exe (EBUSY) and is wasted work everywhere else.
      watch: {ignored: ['**/artifacts/**', '**/dist-large-screen/**', '**/src-tauri/**']}
    },
    envPrefix: ['VITE_', 'TAURI_'],
    build: {
      outDir: mode === 'large-screen' ? 'dist-large-screen' : 'dist',
      // Many car head units have a vendor-pinned Android WebView.
      target: mode === 'large-screen' ? 'chrome66' : tauriPlatform === 'android' ? 'chrome91' : tauriPlatform === 'windows' ? 'chrome105' : 'safari13',
      minify: process.env.TAURI_ENV_DEBUG ? false : 'esbuild',
      sourcemap: Boolean(process.env.TAURI_ENV_DEBUG)
    }
  }
})
