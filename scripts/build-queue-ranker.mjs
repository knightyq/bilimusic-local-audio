import {build} from 'esbuild'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const {metafile} = await build({absWorkingDir: root, entryPoints: ['scripts/queue-ranker.mjs'], outfile: process.argv[2], target: 'es2020', format: 'iife', bundle: true, platform: 'neutral', mainFields: ['module', 'main'], metafile: true, minify: true, charset: 'utf8'})
for (const path of Object.keys(metafile.inputs)) console.log('cargo:rerun-if-changed=' + resolve(root, path))
