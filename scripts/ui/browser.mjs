import assert from 'node:assert/strict'
import {join, resolve, sep} from 'node:path'
import {writeFile} from 'node:fs/promises'
import {chromium} from 'playwright'

async function serve(page, dir) {
  const root = resolve(dir) + sep
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    const file = resolve(dir, '.' + decodeURIComponent(url.pathname))
    if (url.origin !== 'http://localhost' || !file.startsWith(root)) return route.abort()
    try {
      await route.fulfill({path: file})
    } catch {
      await route.abort()
    }
  })
}
function metrics() {
  const rect = el => {
    const {x, y, width, height} = el.getBoundingClientRect()
    return {x, y, width, height}
  }
  const root = document.documentElement
  return {
    width: innerWidth,
    height: innerHeight,
    scrollWidth: root.scrollWidth,
    theme: root.dataset.theme,
    focus: document.activeElement?.outerHTML.slice(0, 160),
    boxes: [...document.querySelectorAll('[role=dialog],[role=listbox],button,input,main,[role=searchbox],.preview')]
      .filter(el => el.getClientRects().length)
      .slice(0, 120)
      .map(el => [el.className, rect(el)])
  }
}
async function focused(locator) {
  await locator.page().waitForFunction(el => el === document.activeElement, await locator.elementHandle())
}
const button = (page, name) => page.getByRole('button', {name, exact: true})
async function controls(page) {
  const search = button(page, '搜索列表中的音乐')
  const select = page.getByRole('combobox', {name: '歌曲排序'})
  const state = await page.locator('.preview').getAttribute('data-state')
  if (['loading', 'disabled'].includes(state)) {
    if (state === 'loading') await page.getByRole('status', {name: '正在加载'}).waitFor()
    assert.ok((await select.isDisabled()) && (await search.isDisabled()))
    return
  }
  if (state === 'error') await button(page, '重试').click()
  if (state === 'selected') assert.match(await select.innerText(), /按歌名/)
  await select.click()
  await page.getByRole('option', {name: '按歌手'}).click()
  assert.match(await select.innerText(), /按歌手/)
  await search.click()
  const input = page.getByRole('searchbox')
  await focused(input)
  await input.fill('长文本・YOASOBI'.repeat(8))
  await button(page, '关闭列表搜索').click({trial: true})
  await input.press('Escape')
  await focused(search)
  if (state !== 'ready') return
  const tab = page.getByRole('tab', {name: '歌曲'})
  await tab.press('ArrowRight')
  await focused(page.getByRole('tab', {name: '歌单', selected: true}))
  await page.keyboard.press('Home')
  await focused(tab)
  const trigger = button(page, '列表操作')
  await trigger.press('Enter')
  const action = button(page, '按标题排列')
  await action.waitFor()
  await page.keyboard.press('Escape')
  await action.waitFor({state: 'detached'})
  await focused(trigger)
  await trigger.click()
  await action.click()
  assert.match(await select.innerText(), /按歌名/)
  const history = button(page, '查看最近搜索')
  await history.click()
  const dialog = page.getByRole('dialog', {name: '最近搜索'})
  await dialog.waitFor()
  await dialog.locator('.search-history-items button').last().click({trial: true})
  await page.evaluate(() => window.dispatchEvent(new Event('bilimusic-back', {cancelable: true})))
  await dialog.waitFor({state: 'detached'})
  await focused(history)
}
const windows = [
  ['floating-lyrics', 'lyrics', '.floating-lyrics-window', 800, 160],
  ['floating-unlock', 'lyrics-unlock', '.floating-unlock-window', 64, 48],
  ['tray', 'tray', '.tray-player', 360, 460]
]
function scenarios(cases) {
  const scenarios = []
  if (cases.has('controls')) {
    for (const name of ['ready', 'light', 'plugin', 'empty', 'disabled', 'loading', 'long', 'error-state', 'selected']) {
      const phone = ['ready', 'plugin', 'long', 'error-state'].includes(name)
      scenarios.push({name, dir: 'artifacts/ui-plugin/storybook', url: 'iframe.html?id=library-tools--' + name + '&viewMode=story', target: '.preview', width: phone ? 393 : 764, height: phone ? 852 : 640, action: controls})
    }
  }
  if (cases.has('application') || cases.has('window'))
    scenarios.push({
      name: 'desktop',
      dir: 'dist',
      target: '.app-shell',
      width: 900,
      height: 652,
      action: async page => {
        await button(page, '搜索').first().click()
        await page.getByLabel('搜索歌曲、歌手、BV 号或链接').first().click()
      }
    })
  if (cases.has('large'))
    scenarios.push({
      name: 'large',
      dir: 'dist-large-screen',
      target: '.large-shell',
      width: 1280,
      height: 720,
      action: async page => {
        await button(page, '搜索').first().click()
        await page.locator('[data-focus=search-input]').click()
      }
    })
  if (cases.has('window')) for (const [name, id, target, width, height] of windows) scenarios.push({name, dir: 'dist', url: 'index.html?window=' + id, target, width, height})
  return scenarios
}
async function run(browser, out, {dir, name, url = 'index.html', target, width, height, action}) {
  const page = await browser.newPage({viewport: {width, height}, reducedMotion: 'reduce', serviceWorkers: 'block'})
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const trace = page.context().tracing
  await trace.start({screenshots: true, snapshots: true})
  const path = join(out, name)
  try {
    await serve(page, dir)
    await page.goto('http://localhost/' + url)
    await page.locator(target).waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => true))
    await page.screenshot({path: path + '.png', animations: 'disabled'})
    const layout = await page.evaluate(metrics)
    assert.ok(layout.scrollWidth <= width + 1, name + ' exceeds viewport')
    await action?.(page)
    assert.deepEqual(errors, [])
    await trace.stop()
    return {name, layout}
  } catch (error) {
    console.error(name, error.message, errors)
    await page.screenshot({path: path + '-failed.png'})
    await writeFile(path + '-failed.json', JSON.stringify(await page.evaluate(metrics), null, 2))
    await trace.stop({path: path + '.zip'})
    throw error
  } finally {
    await page.close()
  }
}
export async function preview(cases, out) {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
  try {
    const reports = []
    for (const scenario of scenarios(cases)) reports.push(await run(browser, out, scenario))
    return {engine: browser.version(), reports}
  } finally {
    await browser.close()
  }
}
