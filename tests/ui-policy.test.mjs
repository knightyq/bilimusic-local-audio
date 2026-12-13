import assert from 'node:assert/strict'
import test from 'node:test'
import {checkScript, checkStyles} from '../scripts/ui/inspect.mjs'
import {difference} from '../scripts/ui/policy.mjs'
import {controlErrors, inventoryErrors, selectSurfaces} from '../scripts/ui/inventory.mjs'
const lyrics = 'src/styles/components/lyrics.css'
test('lyrics cannot change a library dialog, including a second branch inside :is()', async () => {
  const rule = ':root[data-layout="mobile"] :is(.lyric-chooser,.collection-dialog){max-height:100%}'
  const findings = await checkStyles(lyrics, rule)
  assert.equal(findings[0][1], 'cross-surface')
  assert.deepEqual(await checkStyles(lyrics, '.lyrics-cover {max-height:100%}'), [])
  const allowed = [...findings[0], 'test exception']
  const edited = await checkStyles(lyrics, rule.replace('100%', '90%'))
  assert.deepEqual(difference(edited, [allowed]), {violations: edited, stale: findings})
  assert.deepEqual(difference([...findings, ...findings], [allowed]).violations, findings)
  assert.throws(() => difference([], [findings[0]]), /reason/)
})
test('inline position, unsafe layer and native select are caught', () => {
  const issues = checkScript('src/features/Unsafe.tsx', `const x=<select style={{position:'fixed',height:'100dvh',zIndex:999,paddingTop:'env(safe-area-inset-top)'}} />`)
  assert.deepEqual(issues.map(row => row[1]).sort(), ['layer', 'safe-area-owner', 'shared-control', 'viewport-position', 'viewport-size'])
  assert.equal(checkScript('src/demo.ts', "node.style.setProperty('position','fixed')")[0][1], 'viewport-position')
})
test('an icon needs a button name', () => {
  assert.equal(checkScript('src/icon.tsx', 'const x=<button><Heart /></button>')[0][1], 'button-name')
  assert.deepEqual(checkScript('src/icon.tsx', 'const x=<button aria-label="喜欢"><Heart /></button>'), [])
})
test('CSS modules retain local selectors but cannot inject globals or hard-coded colors', async () => {
  const issues = await checkStyles('src/features/example.module.css', ':global(button){padding:0}.art{color:#fff}')
  assert.deepEqual(
    issues.map(row => row[1]),
    ['global-selector', 'theme-color']
  )
})
test('entry inventory compares in both directions and traces consumers of a dependency', () => {
  const item = {entry: 'index.html', container: 'root', themes: ['light'], inputs: ['keyboard'], controls: ['Select'], cases: ['controls']}
  const a = {...item, id: 'a', files: {'src/a.tsx': 'component'}}
  const b = {...item, id: 'b', files: {'index.html': 'entry'}}
  const list = [a, b]
  assert.deepEqual(
    inventoryErrors(
      list,
      new Map([
        ['index.html', 'entry'],
        ['new.css', 'styles']
      ])
    ),
    ['missing file or changed role src/a.tsx', 'unregistered new.css']
  )
  const graph = new Map([
    ['src/a.tsx', ['src/b.ts']],
    ['src/b.ts', ['src/model.ts']]
  ])
  assert.deepEqual(selectSurfaces(list, ['src/model.ts'], graph), [a])
  assert.deepEqual(selectSurfaces(list, ['src/shared/Select.tsx'], graph), list)
})

test('surface controls and regression references must match source', () => {
  const path = 'src/shared/Select.tsx'
  const registry = {Popover: {source: 'src/shared/Frames.tsx', example: path}}
  const row = {id: 'select', files: {[path]: 'component'}, behavior: 'focus', regression: ['tests/select-menu.test.mjs'], controls: ['Popover']}
  assert.deepEqual(controlErrors([row], registry), [])
  assert.deepEqual(controlErrors([{...row, controls: ['local'], regression: ['missing.test.mjs']}], registry), ['Missing regression missing.test.mjs', 'select uses Popover'])
})
