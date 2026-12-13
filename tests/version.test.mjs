import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {mobileVersion} from '../scripts/mobile-version.mjs'
const result = await build({entryPoints: ['src/shared/version.ts'], bundle: true, write: false, format: 'esm'})
const {compareVersions, formatReleaseVersion} = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
test('release labels include each platform build and keep legacy versions readable', () => {
  assert.equal(formatReleaseVersion('0.4.0', 1), '0.4.0.1')
  assert.equal(formatReleaseVersion('0.4.0', 12), '0.4.0.12')
  assert.equal(formatReleaseVersion('0.3.7'), '0.3.7')
  assert.equal(formatReleaseVersion('0.3.7', 0), '0.3.7')
})
test('updates compare preview numbers numerically and do not suggest downgrades', () => {
  for (const [a, b] of [
    ['0.1.6-preview.10', '0.1.6-preview.9'],
    ['0.1.6', '0.1.6-preview.10'],
    ['0.1.7-preview.1', '0.1.6'],
    ['1.0.0-beta', '1.0.0-2'],
    ['0.4.99999999999999999999', '0.4.99999999999999999998'],
    ['0.4.2-preview.100000000000000000000', '0.4.2-preview.99999999999999999999']
  ]) {
    assert.equal(compareVersions(a, b), 1)
    assert.equal(compareVersions(b, a), -1)
  }
  assert.equal(compareVersions('v0.1.6-preview.8+build.20', '0.1.6-preview.8'), 0)
})
test('invalid server versions fail instead of reporting that the app is current', () => {
  for (const invalid of ['latest', '0.1', '01.2.3', '0.1.6-preview.01', '<html>503</html>', '0.1.6-']) assert.throws(() => compareVersions(invalid, '0.1.6'))
})
test('the displayed release identifier belongs to the native bundle version', async () => {
  const {readFile} = await import('node:fs/promises')
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const native = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'))
  assert.equal(native.version, pkg.version)
  assert.equal(compareVersions(pkg.version, native.version), 0)
  assert.equal(mobileVersion(pkg.version).version, pkg.version)
})
test('Android upgrade code matches the release version', async () => {
  const {readFile} = await import('node:fs/promises')
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const android = JSON.parse(await readFile('src-tauri/tauri.android.conf.json', 'utf8'))
  const first = mobileVersion(pkg.version, 1)
  const number = android.bundle.android.versionCode - first.androidVersionCode + 1
  assert.equal(android.bundle.android.versionCode, mobileVersion(pkg.version, number).androidVersionCode)
  const ios = JSON.parse(await readFile('src-tauri/tauri.ios.conf.json', 'utf8'))
  assert.equal(ios.bundle.iOS.bundleVersion, mobileVersion(pkg.version, 1).iosBundleVersion)
})

test('preview and build metadata are parsed without nested optional groups', () => {
  assert.equal(compareVersions('1.2.3-alpha.1+build.9', '1.2.3-alpha.1'), 0)
  assert.equal(compareVersions('1.2.3+build.9', '1.2.3+build.10'), 0)
  for (const value of ['1.2.3-', '1.2.3+', '1.2.3-alpha..1', '1.2.3-01']) assert.throws(() => compareVersions(value, '1.2.3'), /版本信息格式异常/, value)
  assert.throws(() => compareVersions('1.2.3-' + 'a'.repeat(100000), '1.2.3'), /版本信息格式异常/)
})

test('Android fix displays the installed build and available updates with the same two-digit suffix', async () => {
  const {readFile} = await import('node:fs/promises')
  const bundled = await build({
    entryPoints: ['src/shared/version.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    define: {__BILIMUSIC_ANDROID_FIX__: 'true', __BILIMUSIC_BUILD_NUMBER__: '2'}
  })
  const {currentDisplayVersion, formatDisplayVersion} = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)
  const {version} = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(currentDisplayVersion, `${version}.01`)
  assert.equal(formatDisplayVersion(version, 3), `${version}.02`)
  assert.equal(formatDisplayVersion('0.6.2', 1), '0.6.2')
})
