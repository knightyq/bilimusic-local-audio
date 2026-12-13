import {standard} from './standard.mjs'
import assert from 'node:assert/strict'
import {resolve, join} from 'node:path'
import {readFile, writeFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {chromium} from 'playwright'
async function source(large) {
  const dist = large ? 'dist-large-screen' : 'dist'
  const html = await readFile(dist + '/index.html', 'utf8')
  const css = await Promise.all([...html.matchAll(/<link rel="stylesheet"[^>]*href="(\/assets\/[^"]+\.css)"/g)].map(match => readFile(dist + match[1], 'utf8')))
  assert.ok(css.length)
  const bundle = await build({
    entryPoints: ['tests/fixtures/ui-plugin/library.jsx'],
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    write: false,
    outdir: 'out',
    loader: {'.css': 'empty', '.module.css': 'local-css'},
    define: {'import.meta.env': JSON.stringify({VITE_BILIMUSIC_EDITION: large ? 'large-screen' : 'standard'}), 'process.env.NODE_ENV': '"production"'},
    plugins: [
      {
        name: 'test-platform',
        setup(builder) {
          builder.onResolve({filter: /services\/playlistImport$/}, args => (args.importer.endsWith('/ReplacementDialog.tsx') ? {path: args.path, namespace: 'video'} : undefined))
          builder.onLoad({filter: /.*/, namespace: 'video'}, () => ({
            contents: "export const searchReplacementVideos=async()=>({page:1,pageSize:10,total:8,items:window.videoFixtures}),resolveReplacementVideo=async bvid=>[1,2].map(page=>({track:{id:'video'+page,title:'现场 '+page,durationSeconds:120,source:{bvid,cid:page,page}},evidence:{partTitle:'现场 '+page}}))"
          }))
          builder.onResolve({filter: /services\/desktopApi$/}, args => (args.importer.endsWith('/DownloadsView.tsx') ? {path: args.path, namespace: 'downloads'} : undefined))
          builder.onLoad({filter: /.*/, namespace: 'downloads'}, () => ({contents: "export * from './src/services/desktopApi';export const listDownloads=async()=>window.fixtureDownloads", resolveDir: process.cwd()}))
          if (!large) builder.onResolve({filter: /^\.\/uiAdapter$/}, () => ({path: resolve('src/shared/uiStandard.ts')}))
          builder.onResolve({filter: /services\/floatingLyrics$/}, args => (args.importer.endsWith('/FloatingLyricsSettings.tsx') ? {path: args.path, namespace: 'capability'} : undefined))
          builder.onLoad({filter: /.*/, namespace: 'capability'}, () => ({contents: 'export const floatingCapability=async()=>({supported:true,enabled:false}),useFloatingLyrics=()=>({busy:false,enabled:false}),setFloatingLyrics=async()=>{}'}))
        }
      }
    ]
  })
  return {css: [...css, ...bundle.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text)], script: bundle.outputFiles.find(file => file.path.endsWith('.js')).text}
}
const settled = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
async function scroll(toolbar) {
  return toolbar.evaluate(async el => {
    const root = document.querySelector('[data-scroll-root]')
    const start = root.getBoundingClientRect().top + parseFloat(getComputedStyle(el).top)
    const positions = []
    for (const ratio of [0.5, 1]) {
      for (let attempt = 0; attempt < 12; attempt++) {
        root.scrollTop = (root.scrollHeight - root.clientHeight) * ratio
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        if (Math.abs(root.scrollTop - (root.scrollHeight - root.clientHeight) * ratio) <= 1) break
      }
      if (Math.abs(root.scrollTop - (root.scrollHeight - root.clientHeight) * ratio) > 1) throw new Error('unstable scroll height')
      positions.push({scroll: root.scrollTop, delta: Math.abs(start - el.getBoundingClientRect().top)})
    }
    return positions
  })
}
async function menu(page, width, height, out) {
  const item = page.getByRole('button', {name: '关闭菜单'})
  await item.waitFor()
  await settled(page)
  const rect = await page.locator('.action-menu-panel').boundingBox()
  assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= height + 1, JSON.stringify(rect))
  await page.screenshot({path: join(out, 'context-menu.png')})
  await item.click()
  await item.waitFor({state: 'detached'})
  return rect
}
async function covers(page) {
  const image = page.locator('.artwork img')
  await image.waitFor()
  const first = await image.getAttribute('src')
  await page.evaluate(() => window.swap())
  await page.waitForFunction(() => !!window.finishSwap)
  assert.equal(await image.getAttribute('src'), first)
  await page.evaluate(() => window.finishSwap())
  await page.waitForFunction(old => {
    const img = document.querySelector('.artwork img')
    return img && img.src !== old && img.naturalWidth === 80
  }, first)
  const bytes = await page.evaluate(() => window.cost())
  assert.ok(bytes >= 80 * 80 * 4)
  await page.evaluate(() => window.revoke())
  await image.waitFor({state: 'detached'})
  assert.equal(await page.evaluate(() => window.cost()), 0)
  return {bytes}
}
async function icons(page, requests) {
  const icons = page.locator('svg[data-icon-slot="mark"]')
  await icons.nth(1).waitFor()
  const read = () => icons.evaluateAll(nodes => nodes.map(node => ({d: node.querySelector('path').getAttribute('d'), fill: getComputedStyle(node).fill})))
  const first = await read()
  assert.equal(first.length, 2)
  assert.notEqual(first[0].d, first[1].d)
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--cyan', '#f3ad85')
  })
  await settled(page)
  const second = await read()
  assert.deepEqual(
    first.map(x => x.d),
    second.map(x => x.d)
  )
  assert.notEqual(second[0].fill, first[0].fill)
  assert.deepEqual(requests, [])
  return second
}
async function lyrics(page) {
  await page.locator('summary').click()
  await page.getByLabel('悬浮歌词样式预览').waitFor()
  await settled(page)
  const positions = await page.locator('.floating-choice-options').evaluateAll(groups => groups.map(el => Array.from(el.querySelectorAll('button'), b => b.getBoundingClientRect().top)))
  assert.equal(positions.length, 2)
  for (const group of positions) assert.ok(group.length >= 2 && Math.max(...group) - Math.min(...group) <= 1, JSON.stringify(positions))
  return positions
}
async function library(page, name, out, id) {
  const bar = page.locator('.playlist-sticky-toolbar,.downloads-toolbar,.large-sticky-list-toolbar').first()
  await bar.waitFor()
  await settled(page)
  await page.waitForFunction(() => {
    const root = document.querySelector('[data-scroll-root]')
    root.scrollTop = root.scrollHeight
    return root.textContent.includes('· 80')
  })
  const positions = await scroll(bar)
  assert.ok(
    positions.every(pos => pos.scroll > 0 && pos.delta <= 1),
    JSON.stringify(positions)
  )
  await page.getByText(/· 80$/).first().waitFor({state: 'attached'})
  const select = bar.getByRole('button', {name: '多选', exact: true})
  assert.equal(await select.count(), 1)
  const search = bar.locator('.list-search button').first()
  if (await search.isVisible()) {
    await search.click()
    const field = bar.getByRole('searchbox')
    await field.fill('一路')
    await settled(page)
    const [icon, input, close] = await Promise.all(
      ['svg', 'input', 'button'].map(tag =>
        bar
          .locator('.list-search-field > ' + tag)
          .first()
          .boundingBox()
      )
    )
    assert.ok(input.width > 30 && icon.x + icon.width <= input.x + 1 && input.x + input.width <= close.x + 1, JSON.stringify({icon, input, close}))
    await page.screenshot({path: join(out, id + '-search.png')})
    assert.ok(await select.isVisible(), 'selection hidden by search')
    if (page.viewportSize().width <= 600) assert.ok(close.width >= 44 && close.height >= 44, JSON.stringify(close))
    await field.press('Escape')
  }
  if (page.viewportSize().width <= 600) {
    const box = await select.boundingBox()
    assert.ok(box && box.width >= 44 && box.height >= 44, JSON.stringify(box))
  }
  if (await select.isVisible()) {
    await select.click()
    await bar.getByRole('button', {name: '完成', exact: true}).click()
  }
  return positions
}
function layoutFor(name, width, height) {
  if (name === 'large') return 'large'
  return width <= 600 || (name === 'standard' && height < 440) ? 'mobile' : 'desktop'
}
async function run(browser, out, bundle, [name, width, height, theme, scale = 1]) {
  const id = [name, width, theme].join('-')
  const layout = layoutFor(name, width, height)
  const page = await browser.newPage({viewport: {width, height}, reducedMotion: 'reduce'})
  page.setDefaultTimeout(4000)
  const requests = []
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const trace = page.context().tracing
  await trace.start({screenshots: true, snapshots: true})
  try {
    const body = '<!doctype html><html data-platform="android" data-layout="' + layout + '" data-theme="' + (theme === 'light' ? 'light' : 'dark') + '" style="--text-scale:' + scale + '"><body><div id="root"></div></body></html>'
    await page.route('**/*', route => (route.request().url().startsWith('http://localhost/?') ? route.fulfill({contentType: 'text/html', body}) : route.abort()))
    await page.goto('http://localhost/?view=' + name)
    for (const content of bundle.css) await page.addStyleTag({content})
    await page.addStyleTag({content: '[data-scroll-root]{box-sizing:border-box;width:100%;height:100%;overflow:auto;padding:0 14px;}#root{height:100%}'})
    if (theme === 'plugin')
      await page.evaluate(() => {
        const root = document.documentElement
        root.dataset.extensionTheme = 'preview'
        root.style.setProperty('--cyan', '#f3ad85')
        root.style.setProperty('--base', '#201918')
      })
    if (name === 'icons') {
      await page.context().setOffline(true)
      page.on('request', request => requests.push(request.url()))
    }
    await page.addScriptTag({content: bundle.script, type: 'module'})
    let data
    if (name === 'standard') {
      await page.addStyleTag({content: '[data-scroll-root]{display:flex;flex-direction:column;padding:0}[data-virtual-scroll]{height:100%}'})
      data = await standard(page, out, id)
    } else if (name === 'covers') data = await covers(page)
    else if (name === 'icons') data = await icons(page, requests)
    else if (name === 'context') data = await menu(page, width, height, out)
    else if (name === 'lyrics') data = await lyrics(page)
    else data = await library(page, name, out, id)
    await settled(page)
    await page.screenshot({path: join(out, id + '.png')})
    const metrics = await page.evaluate(() => {
      const root = document.querySelector('[data-scroll-root]')
      return {overflow: root.scrollWidth - root.clientWidth, theme: window.appearance()}
    })
    assert.ok(metrics.overflow <= 1, JSON.stringify(metrics))
    assert.equal(metrics.theme['--radius-control'], '9px')
    assert.equal(metrics.theme['--motion-feedback'], '0ms')
    assert.equal(metrics.theme['--motion-panel'], '0ms')
    assert.equal(metrics.theme['--control-height'], layout === 'desktop' ? '36px' : '44px')
    if (theme === 'plugin') assert.equal(metrics.theme['--accent'], '#f3ad85')
    if (scale !== 1) assert.ok(metrics.theme['--font-control'].includes(String(scale)))
    assert.deepEqual(errors, [])
    await trace.stop()
    console.log(id, JSON.stringify(data))
    return {id, data, metrics}
  } catch (error) {
    console.error(id, error.message.slice(0, 230), errors.slice(0, 3))
    await page.screenshot({path: join(out, id + '-failed.png')})
    await trace.stop({path: join(out, id + '.zip')})
    throw error
  } finally {
    await page.close()
  }
}
const screens = [
  [320, 568],
  [393, 852],
  [852, 393],
  [768, 1024],
  [1024, 768],
  [800, 600],
  [1440, 900]
]
const matrix = [
  ...['light', 'dark', 'plugin'].flatMap(theme => [...screens.map(([w, h]) => ['standard', w, h, theme, w === 320 ? 1.3 : 1]), ['large', 1280, 720, theme], ['large', 1920, 1080, theme]]),
  ['covers', 393, 140, 'light'],
  ['icons', 393, 110, 'dark'],
  ['playlist', 393, 852, 'dark'],
  ['liked', 360, 760, 'light', 1.3],
  ['linked', 393, 852, 'plugin'],
  ['history', 784, 680, 'light'],
  ['parts', 393, 852, 'dark'],
  ['collection', 850, 600, 'dark'],
  ['downloads', 393, 852, 'dark'],
  ['lyrics', 393, 852, 'dark'],
  ['lyrics', 1040, 760, 'light'],
  ['context', 1040, 760, 'light']
]
export async function checkLists(out) {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
  try {
    const normal = await source(false),
      large = await source(true)
    const reports = []
    const errors = []
    for (const spec of matrix) {
      try {
        reports.push(await run(browser, out, spec[0] === 'large' ? large : normal, spec))
      } catch (error) {
        errors.push(error)
      }
    }
    await writeFile(join(out, 'library.json'), JSON.stringify(reports, null, 2) + '\n')
    if (errors.length) throw new Error(errors.length + ' failed surfaces')
  } finally {
    await browser.close()
  }
}
