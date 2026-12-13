import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {runCli} from './dist/cli.mjs'
import {parseSvg} from './dist/import-icons.mjs'

test('converts seven SVG geometries and retains path paint metadata', () => {
  const shape = parseSvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0,0,24,24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
    <path d="M1e-7 0L2 2" opacity=".5"/>
    <circle cx="4" cy="4" r="2" />
    <ellipse cx="6" cy="6" rx="4" ry="2" />
    <rect x="1" y="1" width="10" height="8" rx="2" />
    <line x2="3" y2="4" />
    <polyline points="0,0 2,2 3,1" />
    <polygon points="0,0 2,2 3,1" />
  </svg>`)
  assert.equal(shape.mode, 'stroke')
  assert.equal(shape.strokeWidth, 2)
  assert.equal(shape.strokeLinecap, 'round')
  assert.equal(shape.paths.length, 7)
  assert.deepEqual(shape.paths[0], {d: 'M0.0000001 0L2 2', opacity: 0.5})
  assert.match(shape.paths[1].d, /A2 2/)
  assert.match(shape.paths[2].d, /A4 2/)
  assert.match(shape.paths[3].d, /A2 2/)
  assert.doesNotMatch(shape.paths[5].d, /Z/)
  assert.match(shape.paths[6].d, /Z/)
})

test('drops active SVG content and reads safe paint in nested groups', () => {
  const shape = parseSvg(`<svg viewBox="0 0 24 24" onload="run()">
    <script>run()</script><foreignObject><path d="M0 0L12 12"/></foreignObject>
    <use href="https://example.com/icon.svg#path"/>
    <g transform="translate(2 3)" fill-rule="evenodd">
      <path style="opacity: .4" onclick="run()" d="M1 1L2 1L2 2Z"/>
    </g>
  </svg>`)
  assert.deepEqual(shape.paths, [{d: 'M3 4L4 4 4 5Z', fillRule: 'evenodd', opacity: 0.4}])
  assert.throws(() => parseSvg('<!DOCTYPE svg SYSTEM "https://example.com/svg.dtd"><svg/>'), /DOCTYPE/)
  assert.throws(() => parseSvg('<svg><path d="M0 0 X1 1"/></svg>'), /Invalid SVG path/)
})

test('CLI imports SVG and Iconify aliases, including explicit and automatic filled states', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'icon-import-'))
  t.after(() => rm(dir, {recursive: true, force: true}))
  const svg = '<svg viewBox="0 0 24 24"><path d="M0 0L3 4L4 3Z"/></svg>'
  await mkdir(join(dir, 'svg'))
  for (const file of ['play', 'play-filled', 'star-outline', 'star-solid']) await writeFile(join(dir, 'svg', file + '.svg'), svg)
  await writeFile(join(dir, 'svg-map.json'), JSON.stringify({star: ['star-outline', 'star-solid']}))
  await runCli(['import-icons', '--from', 'svg-dir', 'svg', '--map', 'svg-map.json', '--output', 'svg-theme.json'], dir)
  const first = JSON.parse(await readFile(join(dir, 'svg-theme.json'), 'utf8'))
  assert.equal(first.format, 'vector-v1')
  assert.deepEqual(Object.keys(first.icons), ['play', 'star'])
  assert.ok(first.icons.play.filled)
  assert.ok(first.icons.star.filled)

  await writeFile(join(dir, 'icons.json'), JSON.stringify({prefix: 'test', width: 24, height: 24, icons: {original: {body: '<rect width="4" height="8"/>'}}, aliases: {flipped: {parent: 'original', hFlip: true}}}))
  await writeFile(join(dir, 'iconify-map.json'), JSON.stringify({play: 'test:flipped', 'locate-fixed': 'test:original'}))
  await runCli(['import-icons', '--from', 'iconify', 'icons.json', '--map', 'iconify-map.json', '--output', 'iconify-theme.json'], dir)
  const second = JSON.parse(await readFile(join(dir, 'iconify-theme.json'), 'utf8'))
  assert.equal(second.icons.play.viewBox, '0 0 24 24')
  assert.match(second.icons.play.paths[0].d, /^M24 0/)
  assert.ok(second.icons['locate-fixed'].paths.length)
  await writeFile(join(dir, 'iconify-map.json'), JSON.stringify({play: 'missing'}))
  await assert.rejects(runCli(['import-icons', '--from', 'iconify', 'icons.json', '--map', 'iconify-map.json', '--output', 'iconify-theme.json'], dir), /Missing or ambiguous/)
})

test('imports colored Iconify-style SVG paint, including mixed geometry and channel opacity', () => {
  const shape = parseSvg(`<svg viewBox="0 0 24 24" fill="#EC407A">
    <path d="M2 2H10V10Z" opacity=".8" stroke="#006699" stroke-width="2.25" stroke-opacity=".5" fill-rule="evenodd"/>
    <circle cx="14" cy="12" r="4" style="fill:#7cf8"/>
    <g fill="none" stroke="#00897B"><path d="M4 20h16" stroke-width="1.5"/></g>
  </svg>`)
  assert.deepEqual(shape.paths.slice(0, 2), [
    {d: 'M2 2H10V10Z', fill: '#ec407a', fillRule: 'evenodd', opacity: 0.8},
    {d: 'M2 2H10V10Z', fill: 'none', stroke: '#006699', strokeWidth: 2.25, opacity: 0.4}
  ])
  assert.equal(shape.paths[2].fill, '#77ccff88')
  assert.deepEqual(shape.paths[3], {d: 'M4 20h16', fill: 'none', stroke: '#00897b', strokeWidth: 1.5})
  for (const paint of ['url(#gradient)', 'var(--color)', 'rgb(1,2,3)']) {
    assert.throws(() => parseSvg(`<svg><path fill="${paint}" d="M0 0h1v1Z"/></svg>`), /Unsupported SVG paint/)
  }
})
