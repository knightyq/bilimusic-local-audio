import {createRoot} from 'react-dom/client'
import {PluginRuntimeSetting} from '../../../src/features/settings/PluginRuntimeSetting'
import {SearchHistoryStrip} from '../../../src/features/search/SearchHistoryStrip'
import {EmbeddedExtensionPage} from '../../../src/features/plugins/EmbeddedExtensionPage'
import {beginEmbeddedView, dismissEmbeddedView, markEmbeddedViewShown, useEmbeddedExtensionView} from '../../../src/features/plugins/embeddedView'
import {dispatchBack, installOverlayBack} from '../../../src/shared/overlayStack'
import scenarios from './scenarios.json'

const {mobile, resumeDelayMs} = scenarios
const view = {instance: 'fixture', view: 'one', title: '插件页面'}
const history = Array.from({length: mobile.history}, (_, i) => `搜索记录 ${i + 1}`)
const events = []
const frames = []
let visible = false
let generation = 0
let showing = false

function mark(type) {
  events.push({type, at: performance.now()})
}

// Only the native surface is simulated. React mounts the real portal, layout
// observer and store. Stale layout confirmations cannot reveal a newer view.
async function invoke(command, args) {
  if (command === 'extension_page_acceleration') return args?.enabled ?? true
  if (command !== 'extension_layout_view') {
    mark(command)
    return
  }
  const id = ++generation
  if (!args.layout.bounds) {
    visible = false
    mark('hide')
    return
  }
  if (visible || window.slowPaint) return
  const resume = events.some(event => event.type === 'shown')
  mark(resume ? 'restoring' : 'presenting')
  if (resume) await new Promise(resolve => setTimeout(resolve, resumeDelayMs))
  if (id !== generation) return
  visible = true
  markEmbeddedViewShown(view.view, args.layout.revision, view.instance)
  mark(resume ? 'restored' : 'shown')
}

function sample(at) {
  const element = document.querySelector('.embedded-extension-view')
  if (element && showing) {
    const cover = document.querySelector('[role="dialog"], .embedded-extension-skeleton')
    frames.push({at, visible, cover: Boolean(cover?.checkVisibility({opacityProperty: true, visibilityProperty: true}) && cover.getBoundingClientRect().height > 0)})
  }
  requestAnimationFrame(sample)
}

function Fixture() {
  const current = useEmbeddedExtensionView(state => state.current)
  return (
    <>
      {window.probe ? <section className="settings-organized"><div className="settings-group-body"><PluginRuntimeSetting setting="acceleration" /></div></section> : <SearchHistoryStrip history={history} onSearch={() => mark('search')} onClear={async () => mark('clear')} clearing={false} />}
      {current && <EmbeddedExtensionPage view={current} blocked={false} />}
    </>
  )
}

window.__TAURI_INTERNALS__ = {invoke}
document.addEventListener('click', () => mark('click'), {capture: true, once: true})
window.measurement = {
  events,
  frames,
  mark,
  close: () => dismissEmbeddedView(false),
  back: dispatchBack,
  reset() {
    mark('back')
    showing = true
    frames.length = 0
  }
}
installOverlayBack()
mark('open')
const attach = beginEmbeddedView(window.probe ? {...view, skeleton: 'grid', retry: async () => {
  window.slowPaint = false
  view.view = 'retry'
  beginEmbeddedView(view)(view)
}} : view)
createRoot(document.getElementById('root')).render(
  <ViewportProvider>
    <Fixture />
  </ViewportProvider>
)
function waitForSkeleton() {
  const skeleton = document.querySelector('.embedded-extension-skeleton')
  if (!skeleton?.checkVisibility({opacityProperty: true, visibilityProperty: true}) || !skeleton.getBoundingClientRect().height) {
    requestAnimationFrame(waitForSkeleton)
    return
  }
  mark('skeleton')
  requestAnimationFrame(() => {
    mark('attach')
    attach(view)
  })
}
requestAnimationFrame(waitForSkeleton)
requestAnimationFrame(sample)

import {ViewportProvider} from '../../../src/shared/ViewportProvider'
import '../../../src/shared/viewport.css'
