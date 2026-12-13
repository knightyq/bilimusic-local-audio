// Keep in sync with src/domain/textScale.ts.
try {
  var storedTextScale = localStorage.getItem('bilimusic-text-scale')
  var textPercent = storedTextScale && storedTextScale.trim() ? Number(storedTextScale) : 100
  if (!isFinite(textPercent)) textPercent = 100
  textPercent = Math.min(1000, Math.max(50, Math.round(textPercent)))
  document.documentElement.style.setProperty('--text-scale', String(textPercent / 100))
} catch (_) {
  // The default CSS scale also works when storage is blocked.
}

// Paint the stored theme before the module loads. Keep this in sync with
// src/domain/theme.ts: anything that is not light/dark/system is dark, and a
// `system` preference resolves through the media query when the WebView has one.
try {
  var preference = localStorage.getItem('bilimusic-theme')
  var theme = preference === 'light' ? 'light' : 'dark'
  if (preference === 'system' && typeof window.matchMedia === 'function') {
    var scheme = window.matchMedia('(prefers-color-scheme: dark)')
    if (scheme.media !== 'not all') theme = scheme.matches ? 'dark' : 'light'
  }
  document.documentElement.dataset.theme = theme
  if (!restoreExtensionTheme(theme)) {
    var themeColor = document.querySelector('meta[name="theme-color"]')
    if (themeColor) themeColor.setAttribute('content', theme === 'light' ? '#f4f6fa' : '#071019')
  }
} catch (_) {
  // Stored theme lookup is best effort: blocked storage or matchMedia must not stop boot.
}

// Keep the palette and app shade in sync with src/features/plugins/theme.ts.
function restoreExtensionTheme(mode, expectedPlugin, expectedTheme) {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(forced-colors: active)').matches) return
  var preferred = (localStorage.getItem('bilimusic-extension-theme') || '').split(':')
  if (preferred[0] === 'default') return
  var raw = localStorage.getItem('bilimusic-extension-theme-boot')
  if (!raw || raw.length > 4096) return
  var snapshot
  try {
    snapshot = JSON.parse(raw)
  } catch (_) {
    return
  }
  var label = '[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?'
  var pluginId = new RegExp('^' + label + '[.]' + label + '$')
  if (!snapshot || snapshot.v !== 1 || typeof snapshot.plugin !== 'string' || !pluginId.test(snapshot.plugin)) return
  if (typeof snapshot.themeId !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(snapshot.themeId)) return
  if ((preferred[0] && preferred[0] !== snapshot.plugin) || (preferred[1] && preferred[1] !== snapshot.themeId)) return
  if (expectedPlugin && (snapshot.plugin !== expectedPlugin || snapshot.themeId !== expectedTheme)) return
  var tokens = [
    '--base',
    '--panel',
    '--panel-raised',
    '--line',
    '--ink',
    '--muted',
    '--cyan',
    '--extension-theme-accent-text',
    '--extension-theme-selection',
    '--extension-theme-focus',
    '--extension-theme-danger',
    '--extension-theme-warning',
    '--extension-theme-success',
    '--extension-theme-app-shade',
    '--extension-theme-player-shade',
    '--extension-theme-lyrics-shade'
  ]
  function validColor(value, key) {
    if (typeof value !== 'string') return false
    if (/^#[0-9a-f]{6}$/i.test(value)) return true
    if (key === '--base' || key === '--ink') return false
    var rgba = /^rgba\((\d{1,3}), (\d{1,3}), (\d{1,3}), (0\.\d{1,2})\)$/.exec(value)
    return rgba && Number(rgba[1]) <= 255 && Number(rgba[2]) <= 255 && Number(rgba[3]) <= 255
  }
  function validPalette(palette) {
    return (
      palette &&
      typeof palette === 'object' &&
      Object.keys(palette).length === tokens.length &&
      tokens.every(function (key) {
        return Object.prototype.hasOwnProperty.call(palette, key) && validColor(palette[key], key)
      })
    )
  }
  if (!validPalette(snapshot.light) || !validPalette(snapshot.dark)) return
  var palette = snapshot[mode]
  var root = document.documentElement
  tokens.forEach(function (key) {
    root.style.setProperty(key, palette[key])
  })
  root.dataset.extensionTheme = snapshot.plugin
  var meta = document.querySelector('meta[name="theme-color"]')
  var shade = /, (0\.\d{1,2})\)$/.exec(palette['--extension-theme-app-shade'])
  var color = applyBootBackdrop(root, palette['--base'], snapshot.appBackdrop, shade ? Number(shade[1]) : 1)
  if (meta) meta.setAttribute('content', color)
  return true
}

function applyBootBackdrop(root, base, backdrop, shade) {
  if (typeof backdrop !== 'string' || !/^#[0-9a-f]{6}$/i.test(backdrop)) {
    root.style.removeProperty('--extension-theme-app-backdrop')
    root.style.removeProperty('--extension-theme-app-color')
    return base
  }
  var composite = '#'
  for (var index = 1; index <= 5; index += 2) {
    var baseChannel = parseInt(base.slice(index, index + 2), 16)
    var background = parseInt(backdrop.slice(index, index + 2), 16)
    composite += ('0' + Math.round(baseChannel * shade + background * (1 - shade)).toString(16)).slice(-2)
  }
  root.style.setProperty('--extension-theme-app-backdrop', backdrop)
  root.style.setProperty('--extension-theme-app-color', composite)
  return composite
}

// The appearance host can repaint from the same snapshot while plugin metadata loads.
if (typeof window !== 'undefined') window.bilimusicRestoreExtensionTheme = restoreExtensionTheme

document.addEventListener('DOMContentLoaded', function () {
  var entry = document.querySelector('meta[name="bilimusic-android-entry"]')
  if (!entry) return
  var chromium = /(?:^|\s)Chrome\/(\d+)\./.exec(navigator.userAgent)
  if (chromium && Number(chromium[1]) >= 91) {
    var script = document.createElement('script')
    script.type = 'module'
    script.crossOrigin = 'anonymous'
    script.src = entry.content
    document.head.appendChild(script)
  } else {
    var splash = document.getElementById('app-bootstrap')
    splash.removeAttribute('aria-label')
    splash.setAttribute('data-webview-upgrade', '')
    document.getElementById('app-webview-upgrade').hidden = false
  }
})
