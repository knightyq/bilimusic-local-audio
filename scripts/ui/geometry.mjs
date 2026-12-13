import assert from 'node:assert/strict'
import {join} from 'node:path'
import {writeFile} from 'node:fs/promises'
import {build} from 'esbuild'

const back = page => page.evaluate(() => window.dispatchEvent(new Event('bilimusic-back', {cancelable: true})))
const button = (root, name) => root.getByRole('button', {name, exact: true})
async function focused(locator) {
  await locator.page().waitForFunction(el => el === document.activeElement, await locator.elementHandle())
}
async function keyboard(page, overlap, resize = false) {
  await page.evaluate(value => {
    const style = document.documentElement.style
    style.setProperty('--native-keyboard', value + 'px')
    style.setProperty('--native-layout-height', '852px')
    window.dispatchEvent(new Event('bilimusic-keyboard'))
  }, overlap)
  await page.setViewportSize({width: 393, height: resize ? 852 - overlap : 852})
  await page.waitForFunction(value => parseFloat(document.documentElement.style.getPropertyValue('--ui-overlay-height')) === value, 852 - 59 - Math.max(overlap, 34))
}
async function box(locator, top, bottom) {
  await locator.page().evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const bounds = await locator.boundingBox()
  assert.ok(bounds && bounds.y >= top - 1 && bounds.height > 0 && bounds.y + bounds.height <= bottom + 1, JSON.stringify({bounds, top, bottom}))
  return bounds
}
async function nested(page, dialog) {
  const trigger = button(dialog, '清空记录')
  await trigger.click()
  const confirmation = page.getByRole('dialog', {name: '清空搜索记录'})
  const cancel = button(confirmation, '取消')
  await focused(cancel)
  await page.keyboard.press('Tab')
  await focused(button(confirmation, '清空记录'))
  await page.keyboard.press('Tab')
  await focused(button(confirmation, '收起清空搜索记录'))
  await page.keyboard.press('Shift+Tab')
  await focused(button(confirmation, '清空记录'))
  assert.equal(await page.locator('.search-history-dialog').evaluate(el => !!el.closest('[inert]')), true)
  assert.equal(await back(page), false)
  await confirmation.waitFor({state: 'detached'})
  await focused(trigger)
  assert.equal(await back(page), false)
  await dialog.waitFor({state: 'detached'})
  await focused(button(page, '查看最近搜索'))
}
async function history(page, out) {
  const trigger = button(page, '查看最近搜索')
  await trigger.click()
  const dialog = page.getByRole('dialog', {name: '最近搜索'})
  await dialog.waitFor()
  const portrait = await box(dialog, 59, 852)
  assert.ok(portrait.height <= 614.44)
  assert.equal(await page.locator('#root').evaluate(el => el.inert), true)
  await keyboard(page, 340)
  const reduced = await box(dialog, 59, 512)
  const last = button(dialog, '搜索记录 30')
  await last.click({trial: true})
  const row = await box(last, 59, 512)
  const clear = await box(button(dialog, '清空记录'), 59, 512)
  const list = await box(dialog.locator('ul'), 59, 512)
  assert.ok(row.y >= list.y - 1 && row.y + row.height <= list.y + list.height + 1 && list.y + list.height <= clear.y + 1)
  await page.screenshot({path: join(out, 'history-keyboard.png')})
  await keyboard(page, 0)
  await nested(page, dialog)
  await trigger.click()
  await page.evaluate(() => {
    const style = document.documentElement.style
    style.setProperty('--safe-tweak-top', '9px')
    style.setProperty('--text-scale', '1.3')
    style.setProperty('--native-safe-left', '47px')
    style.removeProperty('--native-layout-height')
  })
  await page.setViewportSize({width: 852, height: 393})
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--ui-frame-y') === '68px' && document.documentElement.style.getPropertyValue('--ui-layout-width') === '852px')
  const landscape = await box(dialog, 68, 393)
  assert.ok(landscape.x >= 46 && landscape.x + landscape.width <= 853 && landscape.height <= 393 * 0.72 + 1)
  await last.click({trial: true})
  await box(button(dialog, '清空记录'), 68, 359)
  await page.screenshot({path: join(out, 'history-rotated.png')})
  await page.keyboard.press('Escape')
  await focused(trigger)
  return {portrait, reduced, list, row, clear, landscape}
}
async function playlist(page, out) {
  await page.evaluate(() => {
    for (const name of ['--safe-tweak-top', '--native-safe-left', '--text-scale']) document.documentElement.style.removeProperty(name)
  })
  await keyboard(page, 0)
  const trigger = button(page, '收藏')
  await trigger.click()
  const dialog = page.getByRole('dialog', {name: '收藏到歌单'})
  await dialog.getByRole('button', {name: /新建歌单/}).click()
  const field = dialog.getByLabel('歌单名称')
  await field.fill('一路向北')
  const result = []
  for (const resize of [false, true]) {
    await keyboard(page, 340, resize)
    await field.click({trial: true})
    const input = await box(field, 59, 512)
    const outer = await box(dialog, 59, 512)
    const heading = await box(dialog.locator('header'), 59, 512)
    assert.ok(heading.y >= outer.y - 1 && heading.y + heading.height < input.y)
    await button(dialog, '创建并收藏').click({trial: true})
    await page.screenshot({path: join(out, resize ? 'playlist-resized.png' : 'playlist-ime.png')})
    result.push({input, outer, heading})
  }
  assert.ok(Math.abs(result[0].outer.height - result[1].outer.height) <= 1)
  await page.keyboard.press('Escape')
  assert.ok(await dialog.isVisible(), 'First back closes only the keyboard')
  await keyboard(page, 0)
  await page.keyboard.press('Escape')
  await focused(trigger)
  return result
}
export async function verifyGeometry(browser, body, css, out) {
  const bundled = await build({entryPoints: ['tests/fixtures/ui-plugin/frames.jsx'], bundle: true, write: false, jsx: 'automatic', format: 'esm', loader: {'.css': 'empty'}, define: {'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"'}})
  const page = await browser.newPage({viewport: {width: 393, height: 852}, userAgent: 'Mozilla/5.0 (iPhone)', reducedMotion: 'reduce'})
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const trace = page.context().tracing
  await trace.start({screenshots: true, snapshots: true})
  try {
    await page.route('**/*', route => (route.request().url() === 'http://localhost/' ? route.fulfill({contentType: 'text/html', body}) : route.abort()))
    await page.goto('http://localhost/')
    await page.evaluate(() => {
      window.isTauri = true
    })
    for (const content of css) await page.addStyleTag({content})
    await page.addScriptTag({content: bundled.outputFiles[0].text, type: 'module'})
    const report = {history: await history(page, out), playlist: await playlist(page, out)}
    assert.deepEqual(errors, [])
    await writeFile(join(out, 'geometry.json'), JSON.stringify(report, null, 2) + '\n')
    await trace.stop()
  } catch (error) {
    console.error(errors)
    await page.screenshot({path: join(out, 'geometry-failed.png')})
    await trace.stop({path: join(out, 'geometry.zip')})
    throw error
  } finally {
    await page.close()
  }
}
