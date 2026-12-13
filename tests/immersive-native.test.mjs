import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

// These platforms cannot be compiled on a Windows checkout. The contract is
// kept by the native sources themselves so a renamed action or a dropped
// restore path fails here before it reaches a device build.
const plugin = await readFile('native/ios-player/ios/Sources/PlayerPlugin.swift', 'utf8')
const swift = await readFile('native/ios-player/ios/Sources/PlayerWindow.swift', 'utf8')
const harmony = await readFile('native/ohos-player/ohos/PlayerPlugin.ets', 'utf8')
const android = await readFile('native/android-player/android/src/main/java/PlayerPlugin.kt', 'utf8')

test('the shared frontend and every mobile engine expose the same immersive action', () => {
  assert.match(swift, /case "immersive":\s*setImmersive\(args\.value == 1, keepSystemInsets: args\.keepSystemInsets == true\)/)
  assert.match(harmony, /args\.action === 'immersive'/)
  assert.match(android, /args\.action == "immersive"/)
  assert.match(android, /keepSystemInsets/)
})

test('iOS restores the status bar and home indicator it captured for immersion', () => {
  assert.match(swift, /private func setImmersive\(_ enabled: Bool, keepSystemInsets: Bool\)/)
  assert.match(swift, /chromeBase = \(controller\.prefersStatusBarHidden, controller\.prefersHomeIndicatorAutoHidden\)/)
  assert.match(swift, /setPrefersStatusBarHidden:/)
  assert.match(swift, /setPrefersHomeIndicatorAutoHidden:/)
  assert.match(swift, /setNeedsStatusBarAppearanceUpdate\(\)/)
  assert.match(swift, /setNeedsUpdateOfHomeIndicatorAutoHidden\(\)/)
  // Video fullscreen shares the same flags: both overrides compose from one
  // capture, and fullscreen restores through the same helper.
  assert.match(swift, /let overridden = fullscreenState != nil \|\| immersive/)
  assert.match(swift, /let hidden = fullscreenState != nil \|\| \(immersive && !immersiveKeepsStatusBar\)/)
  assert.match(swift, /if !overridden\s*\{\s*chromeBase = nil\s*\}/)
  assert.match(swift, /if !enabled\s*\{\s*fullscreenState = nil\s*\}\s*applySystemBars\(controller\)/)
})

test('iOS window commands and keyboard events follow the attached WebView', () => {
  assert.match(plugin, /playerWindow = PlayerWindow\(webview: webview\)/)
  assert.match(plugin, /guard playerWindow\?\.handle\(args\) == true/)
  assert.match(swift, /private weak var webview: WKWebView\?/)
  assert.match(swift, /deinit\s*\{[\s\S]*?removeObserver\(token\)/)
  assert.match(swift, /keyboardWillChangeFrameNotification, UIResponder.keyboardDidChangeFrameNotification/)
  assert.match(swift, /frame\.maxY >= view\.bounds\.maxY - 1/)
  assert.match(swift, /'--native-keyboard'/)
  assert.match(swift, /'--native-layout-height'/)
  assert.match(swift, /'bilimusic-keyboard'/)
  assert.match(swift, /'memorypressure'/)
})
