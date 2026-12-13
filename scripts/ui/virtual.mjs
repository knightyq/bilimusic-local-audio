import assert from 'node:assert/strict'
import {join} from 'node:path'
import {writeFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {chromium} from 'playwright'
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
async function sample(page, top) {
  if (top !== undefined)
    await page.evaluate(value => {
      document.querySelector('[data-virtual-scroll]').scrollTop = value
    }, top)
  await settle(page)
  return page.evaluate(() => {
    const root = document.querySelector('[data-virtual-scroll]')
    const rows = Array.from(root.querySelectorAll('article'))
    const first = rows.find(row => row.getBoundingClientRect().bottom > 0)
    const visible = rows.filter(row => row.getBoundingClientRect().bottom > 0 && row.getBoundingClientRect().top < innerHeight)
    const end = visible.at(-1)?.getBoundingClientRect().bottom
    return {count: rows.length, top: root.scrollTop, height: root.scrollHeight, id: first?.dataset.id, y: first?.getBoundingClientRect().top, end, focus: document.activeElement.closest('article')?.dataset.id}
  })
}
export async function checkVirtualRows(out) {
  const bundle = await build({entryPoints: ['tests/fixtures/ui-plugin/windowed.jsx'], bundle: true, jsx: 'automatic', write: false, define: {'process.env.NODE_ENV': '"production"'}})
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
  try {
    const page = await browser.newPage({viewport: {width: 393, height: 768}})
    page.on('pageerror', error => console.error(error.message))
    await page.setContent('<style>body{margin:0}button{height:100%}</style><main></main>')
    await page.evaluate(() => {
      window.framesLog = []
      function record(time) {
        const root = document.querySelector('[data-virtual-scroll]')
        if (root) {
          const rows = Array.from(root.querySelectorAll('article'))
          window.framesLog.push({time, top: root.scrollTop, range: window.list.changes.at(-1), ids: rows.map(row => row.dataset.id)})
        }
        window.recordFrame = requestAnimationFrame(record)
      }
      record(0)
    })
    await page.addScriptTag({content: bundle.outputFiles[0].text})
    await page.waitForSelector('article')
    const top = await sample(page, 0)
    // The reduced-motion reset still assigns a tiny transition duration.
    // Sample every frame, including the frame of the spacer update. Waiting
    // for a settled layout would miss a clamped scroll to the last row.
    const jumps = await page.evaluate(async () => {
      const root = document.querySelector('[data-virtual-scroll]')
      const style = document.createElement('style')
      style.textContent = '* { transition-duration: .01ms !important }'
      document.head.append(style)
      const heights = []
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
      try {
        await frame()
        for (const pos of [48 * 64, 0, 192000, 0]) {
          root.scrollTop = pos
          for (let i = 0; i < 3; i++) {
            await frame()
            heights.push(root.scrollHeight)
          }
        }
        return heights
      } finally {
        style.remove()
      }
    })
    assert.ok(
      jumps.every(height => height === top.height),
      'Transient list heights ' + jumps.join(',')
    )
    const middle = await sample(page, 1500 * 64)
    console.log({top, middle})
    assert.equal(top.count, 20)
    assert.equal(middle.count, 28)
    assert.equal(middle.id, 'row-1500')
    await page.evaluate(async () => {
      const root = document.querySelector('[data-virtual-scroll]')
      for (let i = 0; i < 60; i++) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        root.scrollTop += 96
      }
    })
    const stopped = await sample(page)
    assert.equal(stopped.id, 'row-1590')
    assert.ok(stopped.end >= 768)
    const samples = []
    for (const pos of [0, 1800, 84000, 189000, 190000, 191000, 192000, 25600, 25664, 25728, 25792, 25856, 25920, 25984, 26048, 26112, 26176, 26240]) {
      const current = await sample(page, pos)
      samples.push(current)
      assert.ok(current.y <= 0 && current.end >= 768, JSON.stringify(current))
      assert.equal(current.id, 'row-' + Math.floor(current.top / 64))
    }
    // The data update commits before the browser dispatches the pending scroll.
    // A stable row must not restore the position from the preceding frame.
    await sample(page, 0)
    await page.locator('[data-id="row-3"] button').focus()
    await page.evaluate(() => {
      window.list.update('row-3', {title: '刷新署名'})
      document.querySelector('[data-virtual-scroll]').scrollTop = 48 * 64
    })
    const refreshed = await sample(page)
    assert.equal(refreshed.top, 48 * 64)
    assert.equal(refreshed.id, 'row-48')
    assert.equal(refreshed.focus, 'row-3')
    await page.evaluate(() => document.activeElement.blur())
    const before = await sample(page, 1500 * 64 + 13)
    await page.evaluate(() => window.list.update('row-27', {title: '已更新'}))
    await settle(page)
    await page.evaluate(() => window.list.reverse())
    const after = await sample(page)
    console.log({before, after})
    assert.equal(after.id, before.id)
    assert.ok(Math.abs(after.y - before.y) <= 2)
    await page.evaluate(() => window.list.update('row-1502', {height: 117}))
    await settle(page)
    const resized = await sample(page)
    console.log({resized})
    assert.equal(resized.id, before.id)
    assert.ok(Math.abs(resized.y - before.y) <= 2)
    await sample(page, 2972 * 64)
    assert.equal(await page.locator('[data-id="row-27"]').textContent(), '已更新')
    await page.locator('[data-id="row-27"] button').focus()
    await page.keyboard.press('Home')
    await page.waitForFunction(() => document.activeElement.closest('article')?.dataset.id === 'row-2999', undefined, {timeout: 2500})
    await page.keyboard.press('End')
    await page.waitForFunction(() => document.activeElement.closest('article')?.dataset.id === 'row-0', undefined, {timeout: 2500})
    const {ranges, frames} = await page.evaluate(() => {
      cancelAnimationFrame(window.recordFrame)
      return {ranges: window.list.changes, frames: window.framesLog}
    })
    assert.ok(frames.length >= 60)
    assert.ok(frames.every(({ids}) => ids.length <= 30 && new Set(ids).size === ids.length))
    assert.ok(ranges.length && ranges.every(([start, end]) => end > start && end - start <= 29))
    console.log({ranges: ranges.length})
    await writeFile(join(out, 'virtual.json'), JSON.stringify({top, middle, jumps, refreshed, before, after, resized, ranges, samples, stopped, frames}, null, 2))
  } finally {
    await browser.close()
  }
}
