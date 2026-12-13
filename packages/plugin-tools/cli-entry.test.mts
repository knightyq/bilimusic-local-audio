import {equal, match} from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp, rm, symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'

test('the CLI runs once through a directory alias and stays silent as an import', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-cli-'))
  t.after(() => rm(dir, {recursive: true, force: true}))
  const alias = join(dir, 'plugin tools')
  await symlink(fileURLToPath(new URL('.', import.meta.url)), alias, 'junction')
  const entry = join(alias, 'dist/cli.mjs')
  const run = (...args: string[]) => execFileSync(process.execPath, args, {encoding: 'utf8'})
  const help = run('--preserve-symlinks-main', entry, '--help')
  match(help, /^bilimusic-plugin <init\|/)
  equal(help, run(entry, '--help'))
  equal(run('--input-type=module', '--eval', "import {pathToFileURL} from 'node:url';await import(pathToFileURL(process.argv[2]))", join(dir, 'caller.mjs'), entry).trim(), '')
})
