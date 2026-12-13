import {JSDOM} from 'jsdom'
import assert from 'node:assert/strict'
import test from 'node:test'
import {firstPlayableRow} from '../scripts/ui/bench-row.mjs'

test('sampling waits for item-1 even if another cover loads first', () => {
  const {window} = new JSDOM([1, 2].map(i => `<article data-index="${i - 1}"><button data-row-primary data-focus="content-item-${i}"><img></button></article>`).join(''))
  const {document} = window
  const [first, second] = document.querySelectorAll('button')
  const [cover, other] = document.images
  try {
    for (const el of [first, second]) el.getBoundingClientRect = () => ({left: 0, top: el === first ? 0 : 64, width: 300, height: 64})
    document.elementFromPoint = (_, y) => (y < 64 ? cover : other)
    Object.defineProperty(other, 'naturalWidth', {value: 32})
    assert.equal(firstPlayableRow(document), undefined)
    Object.defineProperty(cover, 'naturalWidth', {value: 32})
    assert.equal(firstPlayableRow(document), first)

    first.dataset.focus = 'content-item-99'
    assert.equal(firstPlayableRow(document), undefined)
    first.dataset.focus = 'content-item-1'
    first.closest('article').dataset.index = '3'
    assert.equal(firstPlayableRow(document), undefined)
    first.closest('article').dataset.index = '0'
    document.elementFromPoint = () => document.body
    assert.equal(firstPlayableRow(document), undefined)
  } finally {
    window.close()
  }
})
