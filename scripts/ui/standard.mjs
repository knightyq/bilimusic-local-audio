import {join} from 'node:path'
import assert from 'node:assert/strict'
export async function standard(page, out, id) {
  const content = page.locator('[data-virtual-scroll]').first()
  const first = page.locator('article button[data-row-primary]').first()
  await first.waitFor()
  await page.waitForSelector('article img')
  const tabs = await page.locator('[role=group] button[aria-pressed]').evaluateAll(nodes => {
    function lineCount(node) {
      const range = document.createRange()
      range.selectNodeContents(node)
      return new Set(Array.from(range.getClientRects(), rect => Math.round(rect.top))).size
    }
    return nodes.map(node => [node.offsetTop, node.offsetWidth, node.offsetHeight, node.scrollWidth, lineCount(node)])
  })
  assert.equal(tabs.length, 6)
  assert.ok(
    tabs.every(([top, w, h, width, lines]) => top === tabs[0][0] && w >= 44 && h >= 44 && width <= w && lines === 1),
    JSON.stringify(tabs)
  )
  await page.getByRole('button', {name: '韩语'}).click()
  await page
    .locator('[aria-pressed=true]')
    .getByText('韩语')
    .or(page.locator('[aria-pressed=true]').filter({hasText: '韩语'}))
    .first()
    .waitFor()
  await page.waitForFunction(() => window.views.stats().calls === 2)
  const expand = name =>
    page
      .getByRole('button', {name: '展开 ' + name})
      .first()
      .click()
  await expand('天黑黑')
  const firstRow = page.locator('article').first()
  assert.equal(await firstRow.locator('th small').innerText(), '2026-12-11')
  assert.equal(await firstRow.locator('td').first().innerText(), '第 108 名')
  assert.equal(await firstRow.locator('h4 span').count(), 0)
  assert.equal(await firstRow.locator('th svg').count(), 2)
  assert.deepEqual(await firstRow.locator('dl dd').allTextContents(), ['第 1 名', '第 5 名', '第 3 名'])
  assert.ok(await firstRow.locator('table, dl').evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth)))
  await expand('稻香')
  assert.equal(await page.locator('article table, article dl').count(), 0)
  assert.ok((await page.locator('article').nth(1).innerText()).includes('普通文本 · 保留分隔符\n下一行'))
  await expand('日不落')
  const same = page.locator('article').nth(2)
  assert.equal(await same.locator('h4 span').innerText(), '2026-12-11')
  assert.equal(await same.locator('th small').count(), 0)
  assert.equal(await same.locator('[data-highlight]').innerText(), '第 1 名')
  await expand('日不落')
  const toggle = page.getByRole('button', {name: '展开 手牵手'}).first()
  await toggle.click()
  await page
    .getByText(/全部署名 · 终曲演唱者/)
    .first()
    .waitFor()
  await toggle.click()
  await content.evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(resolve))
    el.scrollTop = 48 * 64
  })
  await page.waitForFunction(() => Array.from(document.querySelectorAll('article span')).filter(el => el.textContent === '49').length === 3)
  const offset = await content.evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return el.scrollTop
  })
  assert.ok(Math.abs(offset - 48 * 64) <= 64, 'scroll jumped after collapsing credits: ' + offset)
  await content.evaluate(el => {
    el.scrollTop = 0
  })
  await page.getByText('1', {exact: true}).first().waitFor()
  await first.click()
  await page.waitForFunction(() => window.lastSong === 'track-0')
  await content.evaluate(el => {
    el.scrollTop = el.scrollHeight
  })
  const rank = page.getByText('150', {exact: true})
  await rank.waitFor()
  const metrics = await content.evaluate(el => ({overflow: el.scrollWidth - el.clientWidth, mounted: el.querySelectorAll('article').length, scroll: el.scrollTop}))
  assert.ok(metrics.overflow <= 1 && metrics.mounted <= 40 && metrics.scroll > 1000, JSON.stringify(metrics))
  const size = await rank.boundingBox()
  assert.ok(size?.height < 30)
  await page.screenshot({path: join(out, id + '-tail.png')})
  await page.evaluate(() => window.views.back())
  await page.waitForFunction(() => !document.querySelector('[data-virtual-scroll]')?.clientHeight)
  await page.evaluate(() => window.views.open('a'))
  await rank.waitFor()
  assert.equal(await page.evaluate(() => window.views.stats().calls), 2)
  await content.evaluate(el => {
    el.scrollTop = 0
  })
  await page.getByText('1', {exact: true}).first().waitFor()
  await page
    .getByRole('button', {name: /选择视频/})
    .first()
    .click()
  await page.locator('.import-match-result').first().waitFor()
  await page.locator('.import-match-result .import-match-use').first().click()
  await page.waitForSelector('.import-match-parts')
  if (page.viewportSize().width <= 600 || page.viewportSize().height < 440) {
    const invalid = await page.locator('.import-match-content button').evaluateAll(buttons => buttons.filter(button => button.offsetWidth < 44 || button.offsetHeight < 44).map(button => [button.className, button.offsetWidth, button.offsetHeight]))
    assert.deepEqual(invalid, [])
    const footer = await page.locator('.import-match-footer button').last().boundingBox()
    assert.ok(footer && footer.y + footer.height <= page.viewportSize().height, JSON.stringify(footer))
  }
  await page.screenshot({path: join(out, id + '-picker.png')})
  await page.locator('.import-match-part .import-match-use').last().click()
  await page.getByLabel('已选择视频').first().waitFor()
  for (const id of ['b', 'c', 'd']) {
    await page.evaluate(key => window.views.open(key), id)
    await page.waitForFunction(() => document.querySelectorAll('[data-virtual-scroll] article').length > 0)
  }
  await page.waitForFunction(() => window.views.stats().entries === 3 && window.views.stats().pages === 3)
  await page.evaluate(() => window.views.open('a'))
  await page.getByRole('button', {name: '韩语', pressed: true}).waitFor()
  await page.evaluate(() => window.views.stop())
  await page.waitForFunction(() => window.views.stats().pages === 0)
  await page.evaluate(() => window.views.direct())
  await first.waitFor()
  assert.equal(await page.evaluate(() => window.views.stats().pages), 0)
  assert.equal(await page.evaluate(() => window.views.stats().calls), 2)
  await page.evaluate(() => window.views.stop())
  await page.waitForFunction(() => window.views.stats().pages === 0)
  await page.evaluate(() => window.views.open('a'))
  await first.waitFor()
  await page.waitForSelector('article img')
  return {...metrics, tabs}
}
