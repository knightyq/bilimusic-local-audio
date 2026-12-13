import '../shared/runtimeCompatibility'
import {retryOnceUnlessBiliPaused} from '../services/biliRequestStatus'
import 'core-js/es/array/flat'
import 'core-js/es/array/flat-map'
import 'core-js/es/global-this'
import 'core-js/es/object/from-entries'
import 'core-js/es/promise/all-settled'
import 'core-js/es/promise/finally'
import 'core-js/es/string/match-all'
import 'core-js/web/queue-microtask'
import '../styles/components/content-visibility.css'
import {installTextScale} from '../services/textScale'
import {installMainWindowRuntime} from '../app/mainWindowRuntime'
import {StrictMode, useEffect} from 'react'
import {installStartupDiagnostics} from '../services/diagnostics'
import {createRoot} from 'react-dom/client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {SubtitleController} from '../features/lyrics/useBiliSubtitles'
import {isAndroid} from '../services/platform'
import {installOverlayBack} from '../shared/overlayStack'
import {installMobileKeyboard} from '../shared/mobileKeyboard'
import {controlMobileAudio} from '../features/player/mobileAudio'
import {LargeScreenApp} from './LargeScreenApp'
import {dismissLargeKeyboard} from './keyboard'
import '../styles/global.css'
import '../styles/theme.css'
import '../styles/collections.css'
import '../styles/media-features.css'
import '../styles/playback-cache.css'
import '../styles/editor-polish.css'
import '../styles/playlist-import.css'
import '../styles/components/imports.css'
import '../styles/recommendations.css'
import '../shared/video-result.css'
import './large-screen.css'
import '../features/video/video-description.css'
import '../styles/extension-theme.css'
import './library-import.css'
import '../features/chapters/chapters.css'
import '../features/settings/diagnostics.css'

document.documentElement.dataset.layout = 'large'
document.documentElement.style.setProperty('--large-scale', String([0.9, 1, 1.15].includes(Number(localStorage.getItem('large-ui-size'))) ? Number(localStorage.getItem('large-ui-size')) : 1))
document.documentElement.style.setProperty('--large-lyric-scale', String([0.85, 1, 1.2].includes(Number(localStorage.getItem('large-lyrics-size'))) ? Number(localStorage.getItem('large-lyrics-size')) : 1))
document.documentElement.dataset.platform = isAndroid ? 'android' : 'desktop'
installMobileKeyboard({scrollContainers: '.dialog-scroll-body,.large-library-import-dialog .import-body,.large-dialog,.large-main', topInset: 58, onDismiss: dismissLargeKeyboard})
installOverlayBack()
if (isAndroid) void controlMobileAudio('largeScreen', 1).catch(() => undefined)
const client = new QueryClient({defaultOptions: {queries: {staleTime: 30_000, retry: retryOnceUnlessBiliPaused, refetchOnWindowFocus: false}}})
const diagnoseReady = installStartupDiagnostics()
function DiagnosticBoot() {
  useEffect(diagnoseReady, [])
  return null
}
const stopTextScale = installTextScale()
import.meta.hot?.dispose(stopTextScale)
const stopRuntime = installMainWindowRuntime(client)
import.meta.hot?.dispose(stopRuntime)
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ViewportProvider>
      <QueryClientProvider client={client}>
        <SubtitleController />
        <LargeScreenApp />
        <DiagnosticBoot />
      </QueryClientProvider>
    </ViewportProvider>
  </StrictMode>
)

import {ViewportProvider} from '../shared/ViewportProvider'
import '../shared/viewport.css'
