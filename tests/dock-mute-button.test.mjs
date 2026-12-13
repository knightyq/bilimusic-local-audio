import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {test} from 'node:test'
import {build} from 'esbuild'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'

const output = await build({
  stdin: {
    contents: "export {DockMuteButton} from './src/features/player/DockMuteButton'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  // The CJS bundle has no import.meta; platform.ts only needs the env absent.
  define: {'import.meta.env': '{}'},
  packages: 'external',
  plugins: [
    {
      name: 'dock-mute-store',
      setup(builder) {
        builder.onResolve({filter: /\/playerStore$/}, () => ({path: 'playerStore', namespace: 'fixture'}))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, () => ({contents: 'export const usePlayerStore = selector => selector(globalThis.dockMuteState)'}))
      }
    }
  ]
})

const module = {exports: {}}
new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
const {DockMuteButton} = module.exports

const render = muted => {
  globalThis.dockMuteState = {muted, toggleMute: () => undefined}
  return renderToStaticMarkup(createElement(DockMuteButton))
}

test('dock mute button exposes the audible state and switches to the muted icon', () => {
  const audible = render(false)
  assert.match(audible, /class="dock-mute-toggle"/)
  assert.match(audible, /aria-label="静音"/)
  assert.match(audible, /aria-pressed="false"/)
  assert.match(audible, /lucide-volume2/)

  const muted = render(true)
  assert.match(muted, /class="dock-mute-toggle active"/)
  assert.match(muted, /aria-label="取消静音"/)
  assert.match(muted, /aria-pressed="true"/)
  assert.match(muted, /lucide-volume-x/)
})
