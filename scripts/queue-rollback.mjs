// Emit a local-only recovery script for the main window of a rollback build.
import {build} from 'esbuild'
import {mkdir, writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
const flags = process.argv.slice(2)
if (flags.includes('--help')) {
  console.log('node scripts/queue-rollback.mjs [--original]    Generate artifacts/queue-rollback/restore.js for the main WebView')
  process.exit(0)
}
if (flags.some(flag => flag !== '--original')) throw new Error('Unknown option')
const source = `import {restoreLegacyPlayer} from './src/features/player/queueJournal'
globalThis.biliMusicQueueRecovery=restoreLegacyPlayer("resonance-player-v1",${flags.includes('--original')})`
const result = await build({stdin: {contents: source, resolveDir: process.cwd()}, bundle: true, write: false, platform: 'browser', format: 'iife', target: 'chrome66'})
const dir = resolve('artifacts/queue-rollback')
await mkdir(dir, {recursive: true})
await writeFile(resolve(dir, 'restore.js'), result.outputFiles[0].contents)
console.log(resolve(dir, 'restore.js'))
