import {parseArgs} from 'node:util'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {summarize, csv} from './bench-stats.mjs'
const {values} = parseArgs({options: {out: {type: 'string'}, prepared: {type: 'string'}, quick: {type: 'boolean'}, input: {type: 'string'}, help: {type: 'boolean'}}})
if (values.help) {
  console.log(
    'npm run bench:plugin-ui -- [--out NEW_DIR] [--prepared BUILD_DIR | --input raw.json] [--quick]\nOn the macOS reference host, build two isolated release windows, then alternate 5 warm-ups and 30 samples per theme. --quick is for diagnosis only. --input rechecks a full capture without launching any windows.'
  )
  process.exit(0)
}
const out = resolve(values.out ?? 'artifacts/ui-plugin/bench-' + Date.now())
await mkdir(resolve(out, '..'), {recursive: true})
await mkdir(out)
async function collect() {
  if (values.input) return JSON.parse(await readFile(values.input, 'utf8'))
  if (process.platform !== 'darwin') throw Error('Collection uses macOS pmset and process RSS. Supply --input for offline analysis.')
  const {prepare} = await import('./bench-build.mjs')
  const {measure} = await import('./bench-server.mjs')
  const root = resolve(values.prepared ?? join(out, 'native'))
  if (!values.prepared) {
    await mkdir(root)
    await prepare(root)
  }
  return measure(root, out, !!values.quick)
}
const record = await collect()
await writeFile(join(out, 'perf.csv'), csv(record))
console.log(out)
if (values.quick) console.log('Diagnostic run only')
else {
  const summary = summarize(record, record.builds[1].revision)
  await writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  console.table(summary.results)
  console.log(summary.rss)
  if (!summary.pass) process.exitCode = 1
}
