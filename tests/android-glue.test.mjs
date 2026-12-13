import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join, sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import {checkAndroidTemplate, jniKeepRules, patchEmptyCookies, patchRustWebViewFile, withCompressedNativeLibs, WRY_GLUE_CLASSES} from '../scripts/android-glue.mjs'
import {withPluginRenderer} from '../scripts/android-manifest.mjs'

// Shape of wry 0.55.1's RustWebView.kt getCookies; wry 0.57 returns "" instead.
const WRY_055 = `    fun getCookies(url: String): String {
        val cookieManager = CookieManager.getInstance()
        return cookieManager.getCookie(url)
    }
`

test('Android preparation rejects a stale template and accepts fresh Tauri 2.12 scaffolding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-android-template-'))
  const root = pathToFileURL(dir + sep)
  const wrapper = join(dir, 'gradle/wrapper/gradle-wrapper.properties')
  const activity = join(dir, 'app/src/main/java/app/bilimusic/mobile/generated/WryActivity.kt')
  const check = () => checkAndroidTemplate(root, 'app.bilimusic.mobile')
  try {
    await mkdir(dirname(wrapper), {recursive: true})
    await writeFile(wrapper, 'distributionUrl=https://services.gradle.org/distributions/gradle-8.14.3-bin.zip\n')
    await assert.rejects(check(), /改名备份/)
    await writeFile(wrapper, 'distributionUrl=https://services.gradle.org/distributions/gradle-9.6.1-bin.zip\n')
    await check()
    await mkdir(dirname(activity), {recursive: true})
    await writeFile(activity, 'Rust.wryCreate()')
    await assert.rejects(check(), /改名备份/)
    await writeFile(activity, 'Rust.onActivityCreate(this)')
    await check()
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})

test('the fix APK compresses native libraries without duplicating its Gradle setting', () => {
  const original = 'android.defaultConfig.versionName = "0.5.4.04"\n'
  const prepared = withCompressedNativeLibs(original)
  assert.ok(prepared.startsWith(original))
  assert.match(prepared, /^android\.packaging\.jniLibs\.useLegacyPackaging = true$/m)
  assert.equal(withCompressedNativeLibs(prepared), prepared)
})

test('every wry glue class is kept whole, not as an allowlist of methods', () => {
  const rules = jniKeepRules('app.bilimusic.mobile')
  for (const name of WRY_GLUE_CLASSES) {
    // eslint-disable-next-line security/detect-non-literal-regexp -- the JNI class name comes from the local WRY_GLUE_CLASSES list
    assert.match(rules, new RegExp(`^-keep class app\\.bilimusic\\.mobile\\.${name} \\{ \\*; \\}$`, 'm'))
  }
  // wry's own proguard file lists methods, so a wry upgrade that adds a JNI method
  // silently lost it again; the whole class must stay.
  assert.match(rules, /^-keep class app\.bilimusic\.mobile\.RustWebView \{ \*; \}$/m)
  assert.ok(!rules.includes('void getCookies'))
})

test('the keep file is generated for the packaged identifier', () => {
  const rules = jniKeepRules('com.example.app', ['RustWebView'])
  assert.match(rules, /^-keep class com\.example\.app\.RustWebView \{ \*; \}$/m)
  assert.match(rules, /^# THIS FILE IS AUTO-GENERATED\. DO NOT MODIFY!!$/m)
  assert.ok(!rules.includes('app.bilimusic.mobile'))
})

test('Android prepares a private renderer with a valid and idempotent process declaration', () => {
  const original = '<manifest><application><service android:name="PlaybackService" /></application></manifest>'
  const prepared = withPluginRenderer(original)
  assert.match(prepared, /android:name="app\.bilimusic\.plugins\.PluginSurfaceService"\s+android:process=":plugin_renderer" android:exported="false"/)
  assert.match(prepared, /android:name="PlaybackService"/)
  assert.equal(withPluginRenderer(prepared), prepared)
})

test('an empty cookie lookup falls back to an empty string', () => {
  const patched = patchEmptyCookies(WRY_055)
  assert.match(patched, /return cookieManager\.getCookie\(url\) \?: ""/)
  assert.equal(patchEmptyCookies(patched), patched)
})

test('a glue file that no longer matches is rejected instead of patched blindly', () => {
  assert.throws(() => patchEmptyCookies('fun getCookies(url: String) = ""'), /RustWebView\.getCookies/)
})

test('a missing glue file is left for the Gradle hook instead of failing the build', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-glue-'))
  const file = join(dir, 'RustWebView.kt')
  try {
    // `tauri android init` runs before wry writes the glue during the Rust build.
    assert.equal(await patchRustWebViewFile(file), false)
    await assert.rejects(patchRustWebViewFile(file, {required: true}), {code: 'ENOENT'})
    await writeFile(file, WRY_055)
    assert.equal(await patchRustWebViewFile(file), true)
    assert.match(await readFile(file, 'utf8'), /getCookie\(url\) \?: ""/)
    assert.equal(await patchRustWebViewFile(file), false)
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})
