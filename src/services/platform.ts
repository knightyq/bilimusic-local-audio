import {isTauri} from '@tauri-apps/api/core'

declare const __BILIMUSIC_ANDROID_FIX__: boolean
// Layout edition is independent from the native audio platform.
export const isLargeScreen = import.meta.env?.VITE_BILIMUSIC_EDITION === 'large-screen'
export const externalDesktopPlugins = import.meta.env?.VITE_BILIMUSIC_EXTERNAL_PLUGINS === '1'
// OHOS ArkWeb may advertise an Android UA. The dedicated build sets this marker
// before bundling the same frontend used by the other four platforms.
export const isOHOS = isTauri() && import.meta.env?.VITE_BILIMUSIC_PLATFORM === 'ohos'
export const isAndroid = isTauri() && !isOHOS && /Android/i.test(navigator.userAgent)
export const hasPlaybackEffects = isAndroid && !isLargeScreen && typeof __BILIMUSIC_ANDROID_FIX__ === 'boolean' && __BILIMUSIC_ANDROID_FIX__
const androidChromium = isAndroid && /\bChrome\/(\d+)/.exec(navigator.userAgent)
// The old car WebView can stall when video is seeked at HAVE_METADATA.
export const needsDecodedFrameBeforeVideoSeek = isLargeScreen && !!androidChromium && Number(androidChromium[1]) < 75
// iPadOS may use a desktop Safari user agent.
export const isIOS = isTauri() && !isOHOS && (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1))
export const isMobile = isAndroid || isIOS || isOHOS
export const supportsSafeAreaTweak = isAndroid || isOHOS
