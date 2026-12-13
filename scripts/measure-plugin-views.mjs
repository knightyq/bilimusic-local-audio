// Run after npm run build. Use --record to capture the pre-fix baseline.
// Default mode fails on both safe-area and overlay-to-native handoff violations.
import assert from 'node:assert/strict'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {build} from 'esbuild'
import {chromium} from 'playwright'
import {verifyGeometry} from './ui/geometry.mjs'
import {scenarios} from '../tests/fixtures/ui-plugin/content.mjs'

const out = process.env.UI_RESULTS || 'artifacts/ui-plugin/views'
const {mobile} = scenarios
const styles = (await readFile('dist/index.html', 'utf8')).match(/<link rel="stylesheet"[^>]*href="(\/assets\/[^"]+\.css)"/g)
assert.ok(styles?.length, 'Build the application stylesheet first')
const bundled = await build({
  entryPoints: ['tests/fixtures/ui-plugin/views.jsx'],
  bundle: true,
  write: false,
  jsx: 'automatic',
  platform: 'browser',
  format: 'esm',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"'}
})
const body = `<!doctype html><html lang="zh-CN" data-layout="mobile" data-platform="ios" data-theme="dark" style="--native-safe-top:${mobile.top}px;--native-safe-bottom:${mobile.bottom}px"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>#root{display:flex;flex-direction:column}.embedded-extension-view{flex:1}</style>
</head><body><div id="root"></div></body></html>`
const css = [await readFile('dist/boot.css', 'utf8')]
for (const style of styles) {
  const path = style.split('href="')[1].split('"')[0]
  css.push(await readFile('dist' + path, 'utf8'))
}

function measureDialog(element) {
  const {top, bottom, height} = element.getBoundingClientRect()
  const rules = []
  function walk(list) {
    for (const rule of list) {
      if (rule.media && !matchMedia(rule.conditionText).matches) continue
      if (rule.cssRules) walk(rule.cssRules)
      if (rule.selectorText && rule.style.maxHeight && element.matches(rule.selectorText)) {
        rules.push({selector: rule.selectorText, maxHeight: rule.style.maxHeight})
      }
    }
  }
  for (const sheet of document.styleSheets) walk(sheet.cssRules)
  return {top, bottom, height, maxHeight: getComputedStyle(element).maxHeight, rules}
}

async function run(browser, trial) {
  const page = await browser.newPage({viewport: {width: mobile.width, height: mobile.height}, reducedMotion: 'reduce'})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(5000)
  await page.context().setOffline(true)
  await page.setContent(body)
  for (const content of css) await page.addStyleTag({content})
  await page.addScriptTag({content: bundled.outputFiles[0].text, type: 'module'})
  assert.deepEqual(errors, [])
  await page.waitForFunction(() => window.measurement?.events.some(e => e.type === 'shown'))
  const button = page.getByRole('button', {name: '查看最近搜索'})
  const dialog = page.getByRole('dialog', {name: '最近搜索'})
  await button.click()
  await dialog.waitFor()
  await page.waitForFunction(() => window.measurement.events.some(e => e.type === 'hide'))
  await page.waitForFunction(() => document.querySelector('.collection-dialog-layer')?.checkVisibility({opacityProperty: true, visibilityProperty: true}))
  await dialog.getByRole('button', {name: '搜索记录 1', exact: true}).click({trial: true})
  const geometry = await dialog.evaluate(measureDialog)
  if (!trial) await page.screenshot({path: join(out, 'recent-search.png')})
  // Isolate the cascade fault in this page only, then restore the actual rule.
  const control = await dialog.evaluate(element => {
    const rules = Array.from(document.styleSheets).flatMap(sheet => Array.from(sheet.cssRules))
    const override = rules.find(rule => rule.selectorText?.includes('.lyric-chooser') && rule.style.maxHeight === '100%' && element.matches(rule.selectorText))
    if (!override) return null
    const original = override.style.cssText
    override.style.removeProperty('max-height')
    const {top, height} = element.getBoundingClientRect()
    override.style.cssText = original
    return {top, height}
  })
  await page.evaluate(() => {
    window.measurement.mark('search-actionable')
    window.measurement.reset()
    window.measurement.back()
  })
  await dialog.waitFor({state: 'hidden'})
  await page.waitForFunction(() => window.measurement.events.some(e => e.type === 'restored'))
  const repeats = !trial && process.argv.includes('--stress') ? 49 : 0
  for (let i = 0; i < repeats; i++) {
    await button.click()
    await dialog.waitFor()
    await page.waitForFunction(n => window.measurement.events.filter(e => e.type === 'hide').length === n, i + 2)
    await page.evaluate(() => window.measurement.back())
    await page.waitForFunction(n => window.measurement.events.filter(e => e.type === 'restored').length === n, i + 2)
  }
  await button.click({trial: true})
  await page.evaluate(() => {
    window.measurement.mark('host-actionable')
    window.measurement.close()
  })
  await page.waitForFunction(() => window.measurement.events.some(e => e.type === 'extension_close_view'))
  await page.locator('.embedded-extension-view').waitFor({state: 'detached'})
  const trace = await page.evaluate(() => ({events: window.measurement.events, frames: window.measurement.frames}))
  await page.close()
  assert.deepEqual(errors, [])
  assert.ok(trace.frames.length > 0, 'No frame samples during restore')
  return {geometry, control, ...trace, uncovered: trace.frames.filter(frame => !frame.cover && !frame.visible).length}
}

async function testTimeout(browser, width, theme) {
  const page = await browser.newPage({viewport: {width, height: 640}})
  await page.context().setOffline(true)
  await page.setContent(body.replace('data-theme="dark"', 'data-theme="' + theme + '"').replace('data-layout="mobile"', width > 500 ? 'data-layout="desktop"' : 'data-layout="mobile"'))
  for (const content of css) await page.addStyleTag({content})
  await page.evaluate(() => {
    window.probe = window.slowPaint = true
  })
  await page.addScriptTag({content: bundled.outputFiles[0].text, type: 'module'})
  const toggle = page.getByRole('switch', {name: '插件页面加速'})
  await toggle.waitFor()
  await page.waitForSelector('[role=switch][aria-checked=true]')
  await toggle.press('Space')
  await page.waitForSelector('[role=switch][aria-checked=false]')
  await page.screenshot({path: join(out, 'skeleton-' + width + '.png')})
  const retry = page.getByRole('button', {name: '重试'})
  await retry.waitFor({timeout: 7500})
  assert.equal(await page.evaluate(() => window.measurement.events.filter(e => e.type === 'extension_close_view').length), 1)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  await page.screenshot({path: join(out, 'timeout-' + width + '.png')})
  await retry.click()
  await page.waitForFunction(() => window.measurement.events.some(e => e.type === 'shown'), null, {timeout: 3000})
  await page.close()
}

await mkdir(out, {recursive: true})
const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
try {
  if (!process.argv.includes('--record')) await verifyGeometry(browser, body, css, out)
  if (process.argv.includes('--stress')) await Promise.all([testTimeout(browser, 320, 'light'), testTimeout(browser, 560, 'dark')])
  const runs = []
  for (let i = 0; i < 3; i++) runs.push(await run(browser, i))
  const report = {engine: browser.version(), viewport: mobile, resumeDelayMs: scenarios.resumeDelayMs, runs}
  await writeFile(join(out, 'reproduction.json'), JSON.stringify(report, null, 2) + '\n')
  await writeFile(join(out, 'events.csv'), ['trial,event,atMs', ...runs.flatMap((r, i) => r.events.map(e => [i, e.type, e.at].join(',')))].join('\n') + '\n')
  for (const {geometry, control, events, uncovered} of runs) {
    console.log({top: geometry.top, height: geometry.height, control, uncovered})
    if (control) assert.ok(control.top >= mobile.top - 1 && control.height <= mobile.height * 0.72 + 1)
    assert.deepEqual(
      events.map(e => e.type),
      ['open', 'skeleton', 'attach', 'presenting', 'shown', 'click', 'hide', 'search-actionable', 'back', 'restoring', 'restored', ...Array.from({length: events.filter(e => e.type === 'restored').length - 1}, () => ['hide', 'restoring', 'restored']).flat(), 'host-actionable', 'extension_close_view', 'hide']
    )
    if (!process.argv.includes('--record')) {
      assert.ok(geometry.top >= mobile.top - 1 && geometry.height <= mobile.height * 0.72 + 1)
      assert.equal(uncovered, 0)
    }
  }
} finally {
  await browser.close()
}
