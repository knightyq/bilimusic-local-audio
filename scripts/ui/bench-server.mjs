import {schedule} from './bench-stats.mjs'
import {createServer} from 'node:http'
import {execFileSync, spawn} from 'node:child_process'
import {appendFile, readFile, writeFile} from 'node:fs/promises'
import {extname, join, resolve, sep} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {servePlayback} from '../plugins/native-acceptance/playback.mjs'
import {frontend, sha} from './bench-build.mjs'

const types = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2'}
async function serve(build, root, url, req, res) {
  if (url === '/bench.wav') return servePlayback(req, res)
  const catalog = /^\/(catalog|mirror)\//.test(url)
  const base = resolve(catalog ? join(root, 'catalog') : join(build.dir, 'src/dist'))
  const file = resolve(base, catalog ? url.slice(url.indexOf('/', 1) + 1) : url.slice(1) || 'index.html')
  if (!file.startsWith(base + sep) || url.includes('..')) throw Error('Invalid path')
  const bytes = await readFile(file)
  res
    .writeHead(200, {
      'content-type': types[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
      'content-security-policy': "connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost; media-src 'self' blob:; img-src 'self' blob: data: asset: http://asset.localhost https://asset.localhost"
    })
    .end(bytes)
}
function report(res, data) {
  res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(data))
}
function channel(build, root) {
  const modern = build.name === 'candidate'
  let signal = Promise.withResolvers(),
    waiting,
    failed
  const fail = e => {
    failed = e
    signal.resolve()
  }
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, build.origin).pathname
      if (req.method === 'GET' || req.method === 'HEAD') return await serve(build, root, path, req, res)
      if (req.headers.origin !== build.origin || req.method !== 'POST') return res.writeHead(403).end()
      if (path === '/bench/init') return report(res, {modern})
      let text = ''
      for await (const part of req) text += part
      const value = JSON.parse(text)
      if (path === '/bench/error') {
        fail(Error(build.name + ' ' + value.error))
        return report(res, {})
      }
      if (path !== '/bench/next' || waiting) return res.writeHead(400).end()
      waiting = res
      signal.resolve(value)
    } catch (e) {
      if (e.code !== 'ENOENT') fail(e)
      res.writeHead(404).end()
    }
  })
  const next = async () => {
    let timer
    try {
      timer = setTimeout(() => fail(Error('No response from ' + build.name)), 30000)
      const result = await signal.promise
      if (failed) throw failed
      return result
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    server,
    fail,
    next,
    send(data) {
      assert.ok(waiting)
      signal = Promise.withResolvers()
      const msg = waiting
      waiting = null
      report(msg, data)
    }
  }
}
function processMemory(pid) {
  const table = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,rss='], {encoding: 'utf8'})
    .trim()
    .split('\n')
    .map(line => line.trim().split(/\s+/).map(Number))
  const group = new Set([pid])
  for (;;) {
    const size = group.size
    for (const [child, parent] of table) if (group.has(parent)) group.add(child)
    if (size === group.size) break
  }
  const rss = table.filter(([id]) => group.has(id)).reduce((total, [, , kb]) => total + kb * 1024, 0)
  assert.ok(rss > 0)
  return {rss, processes: group.size}
}
async function launch(build, root) {
  assert.equal(await sha(build.file), build.sha256)
  const ch = channel(build, root)
  const port = Number(new URL(build.origin).port)
  await new Promise((resolve, reject) => ch.server.listen(port, '127.0.0.1', resolve).once('error', reject))
  const proxy = 'http://127.0.0.1:1'
  const env = {...process.env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1', https_proxy: proxy, http_proxy: proxy, all_proxy: proxy, no_proxy: 'localhost,127.0.0.1'}
  const app = spawn(build.file, [], {env, cwd: build.dir, stdio: 'inherit'})
  app.once('error', ch.fail)
  app.once('exit', code => ch.fail(Error(build.name + ' stopped ' + code)))
  const close = () => {
    if (app.exitCode === null) app.kill()
    ch.server.closeAllConnections()
    ch.server.close()
  }
  try {
    await ch.next()
    return {
      close,
      read: () => processMemory(app.pid),
      async run(step) {
        ch.send(step)
        return ch.next()
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
export async function measure(root, out, quick) {
  const {pkg, builds} = JSON.parse(await readFile(join(root, 'prepared.json')))
  for (const build of builds) await frontend(build)
  const power = () => execFileSync('pmset', ['-g', 'batt'], {encoding: 'utf8'}).split('\n')[0] + '\n' + execFileSync('pmset', ['-g', 'custom'], {encoding: 'utf8'})
  const fingerprint = () => execFileSync('sysctl', ['-n', 'hw.model', 'hw.memsize', 'machdep.cpu.brand_string'], {encoding: 'utf8'}).trim()
  const record = {platform: process.platform, hardware: fingerprint(), mode: power(), profile: 'release', pkg, builds, quick, samples: [], memory: []}
  const hosts = {}
  const send = async (name, step) => {
    const result = await hosts[name].run(step)
    const sample = {name, ...step, ...result}
    record.samples.push(sample)
    await appendFile(join(out, 'events.jsonl'), JSON.stringify(sample) + '\n')
  }
  try {
    for (const build of builds) hosts[build.name] = await launch(build, root)
    for (const {name, ...step} of schedule(quick)) {
      if (step.condition === 'cold' && step.entry === 'direct') console.log(step.theme, step.round)
      await send(name, step)
    }
    const app = hosts.candidate
    for (let i = -5; i < (quick ? 1 : 50); i++) {
      await send('candidate', {round: i, theme: 'dark', entry: 'html', condition: 'reclaim', acceleration: i % 2 === 0})
      await app.run({clear: true})
      await wait(150)
      record.memory.push({round: i, ...app.read()})
    }
    assert.equal(power(), record.mode)
    await writeFile(join(out, 'raw.json'), JSON.stringify(record, null, 2))
    return record
  } finally {
    for (const instance of Object.values(hosts)) instance.close()
  }
}
