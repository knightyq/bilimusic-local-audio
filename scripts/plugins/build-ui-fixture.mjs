import {build} from 'esbuild'
const {outputFiles} = await build({entryPoints: ['tests/fixtures/ui-plugin/standard.mjs'], bundle: true, external: ['preact'], format: 'esm', write: false})
process.stdout.write(outputFiles[0].contents)
