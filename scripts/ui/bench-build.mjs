import {execFileSync} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {createServer} from 'node:http'
import {copyFile, utimes, mkdir, readFile, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {registry} from './bench-packages.mjs'
import assert from 'node:assert/strict'
import {baseline} from './bench-stats.mjs'
export const sha = async filename =>
  createHash('sha256')
    .update(await readFile(filename))
    .digest('hex')
const native = process.platform === 'win32' ? 'bilimusic-desktop.exe' : 'bilimusic-desktop'
const exec = (cwd, args, env = process.env) => execFileSync(args[0], args.slice(1), {cwd, env, stdio: 'inherit'})
const npm = (cwd, args, env) => exec(cwd, [process.execPath, process.env.npm_execpath, ...args], env)
async function unusedOrigin() {
  const server = createServer()
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const origin = 'http://127.0.0.1:' + server.address().port
  await new Promise(resolve => server.close(resolve))
  return origin
}
export async function frontend({dir, name}) {
  const cwd = join(dir, 'src')
  for (const file of ['bench-probe.mjs', 'bench-row.mjs']) await copyFile(new URL(file, import.meta.url), join(cwd, file))
  await copyFile(new URL(name === 'candidate' ? 'bench-player.mjs' : 'bench-empty.mjs', import.meta.url), join(cwd, 'bench-player.mjs'))
  exec(cwd, [process.execPath, join(cwd, 'node_modules/vite/bin/vite.js'), 'build'], {...process.env, TAURI_ENV_PLATFORM: process.platform === 'win32' ? 'windows' : process.platform, VITE_BILIMUSIC_EXTERNAL_PLUGINS: '1'})
}
async function build(root, name, revision, publicKey, target) {
  const dir = join(root, name)
  const cwd = join(dir, 'src')
  await mkdir(cwd, {recursive: true})
  const archive = join(dir, 'snapshot.tar')
  exec('.', ['git', 'archive', '--output=' + archive, revision])
  exec(cwd, ['tar', '-xf', archive])
  npm(cwd, ['ci', '--prefer-offline', '--no-audit', '--no-fund'])
  npm(cwd, ['run', 'build:plugin-sdk'])
  const origin = await unusedOrigin()
  const identifier = 'app.resonance.plugin-bench-' + randomBytes(10).toString('hex')
  const replace = async (path, pattern, into) => {
    const file = join(cwd, path)
    const previous = await readFile(file, 'utf8')
    const next = previous.replace(pattern, into)
    assert.notEqual(previous, next, path)
    await writeFile(file, next)
  }
  // Use the same release profile on both revisions. Only the throwaway QA
  // copies point at the signed local directory. Keep signature checks intact.
  await replace('src-tauri/src/infrastructure/plugins/mod.rs', /const PRIMARY: &str =[\s\S]*?const STATISTICS: &str =[\s\S]*?;/, 'const PRIMARY: &str = "' + origin + '/catalog/";\nconst MIRROR: &str = "' + origin + '/mirror/";\nconst STATISTICS: &str = "' + origin + '/stats/";')
  await replace('index.html', '</body>', '<script type="module" src="/bench-probe.mjs"></script></body>')
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: target,
    CARGO_INCREMENTAL: '0',
    TAURI_CONFIG: JSON.stringify({identifier, version: '0.6.0', build: {devUrl: origin}}),
    BILIMUSIC_PLUGIN_PUBLIC_KEY: '',
    BILIMUSIC_PLUGIN_DESKTOP_PUBLIC_KEY: '',
    BILIMUSIC_PLUGIN_RECOVERY_PUBLIC_KEY: '',
    BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY: publicKey
  }
  // git archive preserves old mtimes. Force Cargo to rebuild the host build
  // script when two revisions share the same dependency cache.
  const now = new Date()
  await utimes(join(cwd, 'src-tauri/build.rs'), now, now)
  exec(cwd, ['cargo', 'build', '--release', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--bin', 'bilimusic-desktop'], env)
  const file = join(dir, native)
  await copyFile(join(target, 'release', native), file)
  const result = {dir, name, revision, origin, identifier, file, sha256: await sha(file), lock: await sha(join(cwd, 'package-lock.json'))}
  await writeFile(join(dir, 'build.json'), JSON.stringify(result))
  return result
}
export async function prepare(root) {
  const pkg = await registry(root)
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim()
  const target = resolve(process.env.BILIMUSIC_BENCH_TARGET || join(root, 'target'))
  const builds = []
  for (const [name, ref] of [
    ['baseline', baseline],
    ['candidate', revision]
  ])
    builds.push(await build(root, name, ref, pkg.publicKey, target))
  assert.notEqual(builds[0].origin, builds[1].origin)
  await writeFile(join(root, 'prepared.json'), JSON.stringify({pkg, builds}, null, 2))
}
