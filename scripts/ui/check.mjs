import {execFileSync} from 'node:child_process'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {controlErrors, discover, inventoryErrors, read, selectSurfaces, dependencyGraph} from './inventory.mjs'
import {difference} from './policy.mjs'
import {inspect} from './inspect.mjs'
import {checkVirtualRows} from './virtual.mjs'
import {checkLists} from './library.mjs'
import {preview} from './browser.mjs'

const {values} = parseArgs({options: {'static-only': {type: 'boolean'}, all: {type: 'boolean'}, surface: {type: 'string'}, base: {type: 'string'}, built: {type: 'boolean'}, help: {type: 'boolean', short: 'h'}}})
if (values.help) {
  console.log(
    'npm run check:ui -- [--all | --surface <id> | --base <sha>] [--built] [--static-only]\n--built reuses local builds. Set UI_RESULTS to change the report directory.\nSurfaces: ' +
      JSON.parse(read('tests/ui/surfaces.json'))
        .map(s => s.id)
        .join(', ')
  )
  process.exit(0)
}
if ([values.all, values.surface, values.base].filter(Boolean).length > 1) throw new Error('Choose --all, --surface <id> or --base <sha>')
const out = process.env.UI_RESULTS || 'artifacts/ui-plugin/check'
mkdirSync(out, {recursive: true})
const sources = discover()
const all = JSON.parse(read('tests/ui/surfaces.json'))
function select() {
  if (values.surface) return all.filter(s => s.id === values.surface)
  if (!values.base) return all
  if (!/^[a-f0-9]{40}$/.test(values.base)) throw new Error('Expected a full base SHA')
  if (/^0+$/.test(values.base)) return all
  const changed = execFileSync('git', ['diff', '--name-only', '-z', values.base, 'HEAD', '--'], {encoding: 'utf8'}).split('\0').filter(Boolean)
  return selectSurfaces(all, changed, dependencyGraph())
}
const chosen = select()
if (!chosen.length) throw new Error('Unknown surface ' + values.surface)
const cases = new Set(chosen.flatMap(entry => entry.cases))
const coverage = {files: sources.size, surfaces: chosen.map(s => s.id), cases: [...cases], errors: [...inventoryErrors(all, sources), ...controlErrors(all, JSON.parse(read('tests/ui/controls.json')))], passed: false}
function build(target) {
  if (!values.built) execFileSync('npm', ['run', target], {stdio: 'inherit', env: {...process.env, STORYBOOK_DISABLE_TELEMETRY: '1'}})
}
async function run() {
  for (const id of cases) if (!['application', 'large', 'window', 'history', 'controls', 'lists', 'inventory'].includes(id)) coverage.errors.push('Unknown case ' + id)
  if (coverage.errors.length) throw new Error(coverage.errors.join('\n'))
  const legacy = JSON.parse(read('tests/ui/legacy.json'))
  const result = difference(await inspect(sources), legacy)
  Object.assign(coverage, {exceptions: legacy.length, ...result})
  if (result.violations.length || result.stale.length) throw new Error('UI declaration changed. Review coverage.json.\n' + JSON.stringify(result.violations.slice(0, 5)) + '\n' + JSON.stringify(result.stale.slice(0, 5)))
  if (values['static-only']) {
    coverage.passed = true
    console.log('UI inventory and styles passed', coverage.files, 'files', coverage.surfaces.length, 'surfaces')
    return
  }
  if (['history', 'application', 'window', 'lists'].some(key => cases.has(key))) build('build')
  if (cases.has('large') || cases.has('lists')) build('build:large-screen')
  if (cases.has('controls')) build('build:storybook')
  if (cases.has('lists')) {
    await checkLists(out)
    await checkVirtualRows(out)
  }
  if (cases.has('history')) {
    // Capture the full cascade and delayed native handoff alongside the isolated story.
    execFileSync(process.execPath, ['scripts/measure-plugin-views.mjs', '--layout'], {stdio: 'inherit', env: {...process.env, UI_RESULTS: out}})
  }
  if ([...cases].some(id => id !== 'inventory')) coverage.browser = await preview(cases, out)
  coverage.passed = true
  console.log('UI checks passed', coverage.files, 'files', coverage.surfaces.length, 'surfaces', coverage.browser?.reports.length ?? 0, 'previews')
}
try {
  await run()
} catch (error) {
  coverage.failure = error.message
  throw error
} finally {
  writeFileSync(join(out, 'coverage.json'), JSON.stringify(coverage, null, 2) + '\n')
}
