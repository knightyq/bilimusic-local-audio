import {spawnSync} from 'node:child_process'
import {existsSync, readFileSync, readdirSync} from 'node:fs'
import {androidFixBuildNumber} from './mobile-version.mjs'
import {createRequire} from 'node:module'
import {join} from 'node:path'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const androidFix = args[0] === 'android' && JSON.parse(readFileSync(new URL('../src-tauri/tauri.android.conf.json', import.meta.url), 'utf8')).identifier === 'app.bilimusic.fix'
const build = process.env.BILIMUSIC_BUILD_NUMBER ?? process.env.TAURI_BILIMUSIC_BUILD_NUMBER ?? (androidFix ? String(androidFixBuildNumber()) : '1')
// Tauri forwards TAURI-prefixed variables to the Rust compiler launched by Xcode and Gradle.
const env = {...process.env, TAURI_BILIMUSIC_BUILD_NUMBER: build}

if (['android', 'ios'].includes(args[0]) && ['build', 'dev', 'android-studio-script', 'xcode-script'].includes(args[1])) {
  const bindgen = (target, clangTarget, sysroot) => {
    const key = `BINDGEN_EXTRA_CLANG_ARGS_${target}`
    const sysrootFlag = '--sysroot=' + sysroot
    const flags = env[key] ?? env[`TAURI_${key}`] ?? `--target=${clangTarget} ${JSON.stringify(sysrootFlag)}`
    env[key] = flags
    env[`TAURI_${key}`] = flags
  }
  const xcodeTool = arguments_ => spawnSync('xcrun', arguments_, {encoding: 'utf8', env}).stdout?.trim()
  const clang = process.platform === 'darwin' && xcodeTool(['--find', 'clang'])
  const library = clang && join(clang, '../../lib')
  const libclang = env.LIBCLANG_PATH ?? env.TAURI_LIBCLANG_PATH ?? (library && existsSync(join(library, 'libclang.dylib')) ? library : undefined)
  if (libclang) env.LIBCLANG_PATH = env.TAURI_LIBCLANG_PATH = libclang
  if (args[0] === 'ios') {
    const simulatorSdk = xcodeTool(['--sdk', 'iphonesimulator', '--show-sdk-path'])
    const deviceSdk = xcodeTool(['--sdk', 'iphoneos', '--show-sdk-path'])
    if (simulatorSdk) {
      bindgen('aarch64_apple_ios_sim', 'arm64-apple-ios15.0-simulator', simulatorSdk)
      bindgen('x86_64_apple_ios', 'x86_64-apple-ios15.0-simulator', simulatorSdk)
    }
    if (deviceSdk) bindgen('aarch64_apple_ios', 'arm64-apple-ios15.0', deviceSdk)
  } else {
    const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT
    const ndk = env.NDK_HOME ?? env.ANDROID_NDK_HOME ?? (sdk && join(sdk, 'ndk', '27.2.12479018'))
    const prebuilt = ndk && join(ndk, 'toolchains', 'llvm', 'prebuilt')
    const toolchain = prebuilt && existsSync(prebuilt) && readdirSync(prebuilt).find(name => name.startsWith(process.platform === 'darwin' ? 'darwin-' : process.platform === 'win32' ? 'windows-' : 'linux-'))
    if (toolchain) {
      const sysroot = join(prebuilt, toolchain, 'sysroot')
      bindgen('aarch64_linux_android', 'aarch64-linux-android26', sysroot)
      bindgen('armv7_linux_androideabi', 'armv7a-linux-androideabi26', sysroot)
      bindgen('i686_linux_android', 'i686-linux-android26', sysroot)
      bindgen('x86_64_linux_android', 'x86_64-linux-android26', sysroot)
    }
  }
}
for (const key of ['BILIMUSIC_PLUGIN_PUBLIC_KEY', 'BILIMUSIC_PLUGIN_RECOVERY_PUBLIC_KEY', 'BILIMUSIC_PLUGIN_DESKTOP_PUBLIC_KEY', 'BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY', 'BILIMUSIC_PLUGIN_REGISTRY_URL', 'BILIMUSIC_PLUGIN_REGISTRY_MIRROR_URL', 'BILIMUSIC_PLUGIN_STATS_URL']) {
  const forwarded = `TAURI_${key}`
  const value = env[key] ?? env[forwarded]
  if (value !== undefined) {
    env[forwarded] = value
    env[key] = value
  }
}
const buildCommand = ['android', 'ios'].includes(args[0]) ? args[1] : args[0]
if (env.BILIMUSIC_REQUIRE_PLUGIN_V4 === '1' && ['build', 'bundle'].includes(buildCommand)) {
  const root = env.BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY?.trim()
  const raw = Buffer.from(root ?? '', 'base64')
  const olderKeys = [env.BILIMUSIC_PLUGIN_PUBLIC_KEY, env.BILIMUSIC_PLUGIN_RECOVERY_PUBLIC_KEY, env.BILIMUSIC_PLUGIN_DESKTOP_PUBLIC_KEY]
  if (raw.length !== 32 || raw.toString('base64') !== root || olderKeys.some(key => key && raw.equals(Buffer.from(key.trim(), 'base64')))) {
    throw new Error('Official builds require a distinct, valid BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY')
  }
}
if (env.BILIMUSIC_PLUGIN_DEV_SESSION) {
  const session = env.BILIMUSIC_PLUGIN_DEV_SESSION
  if (args[0] !== 'dev' || !/^[a-f\d]{48}$/.test(session)) throw new Error('Plugin development sessions require the desktop dev command')
  env.VITE_BILIMUSIC_EXTERNAL_PLUGINS = '1'
  args.push('--features', 'external-desktop-plugins', '--config', JSON.stringify({identifier: `app.resonance.plugin-dev-${session}`}))
}
const result = spawnSync(process.execPath, [require.resolve('@tauri-apps/cli/tauri.js'), ...args], {env, stdio: 'inherit'})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
