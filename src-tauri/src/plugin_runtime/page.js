(() => {
  const token = __BILIMUSIC_PRIVATE_TOKEN__
  const embedded = __BILIMUSIC_EMBEDDED_VIEW__
  const motionDuration = __BILIMUSIC_VIEW_MOTION_MS__
  let currentAppearance = __BILIMUSIC_INITIAL_APPEARANCE__
  // This runs before plugin code. Keep it directly executable on the car WebView baseline.
  const browser = window
  const webkitHandlers = browser.webkit && browser.webkit.messageHandlers
  const channel = (browser.chrome && browser.chrome.webview) || (webkitHandlers && webkitHandlers.ipc) || browser.__BiliMusicNativeView
  const post = channel.postMessage.bind(channel)
  const payload = Object.create
  const pending = new Map()
  const listeners = new Set()
  const serialize = JSON.stringify
  const nextFrame = embedded && browser.requestAnimationFrame.bind(browser)
  const clock = Date.now
  let next = 0
  let trustedUntil = 0
  let firstReveal = embedded
  let viewAnimation
  let retiring = false
  let rootWasInert = false

  function setRetiring(value) {
    if (retiring === value) return
    retiring = value
    trustedUntil = 0
    if (value) {
      for (const entry of pending.values()) {
        entry.cleanup()
        entry.reject(fail('stale_context', '插件页面正在关闭'))
      }
      pending.clear()
    }
    const root = document.documentElement
    if (!root) return
    if (value) {
      rootWasInert = root.hasAttribute('inert')
      const active = document.activeElement
      if (active && active.blur) active.blur()
      root.setAttribute('inert', '')
    } else if (!rootWasInert) {
      root.removeAttribute('inert')
    }
  }

  function animateView(direction) {
    if (!embedded) return
    if (direction === 'exit' || direction === 'retire') setRetiring(true)
    if (direction === 'resume') setRetiring(false)
    if (direction === 'enter') firstReveal = false
    const root = document.documentElement
    if (direction === 'reset' || direction === 'resume' || direction === 'retire' || (currentAppearance && currentAppearance.reducedMotion) || !root || !root.animate) {
      if (viewAnimation) viewAnimation.cancel()
      viewAnimation = undefined
      return
    }
    if (direction === 'enter' && viewAnimation && viewAnimation.playState === 'paused') {
      viewAnimation.play()
      return
    }
    if (viewAnimation) viewAnimation.cancel()
    const start = {opacity: 0, transform: 'translateY(5px)'}
    const end = {opacity: 1, transform: 'translateY(0)'}
    const frames = direction === 'exit' ? [end, start] : [start, end]
    const animation = root.animate(frames, {duration: motionDuration, easing: 'ease-out', fill: 'both'})
    viewAnimation = animation
    if (direction === 'prepare') {
      animation.pause()
      animation.currentTime = 0
      // Script initialization can complete after a very early reveal signal.
      // Leave the page visible even if the native signal could not reach it.
      setTimeout(() => {
        if (firstReveal && viewAnimation === animation) animateView('reset')
      }, 1000)
    }
    if (direction !== 'exit') {
      const resetAfterMotion = () => {
        if (viewAnimation === animation) animateView('reset')
      }
      if (animation.finished) animation.finished.then(resetAfterMotion, () => {})
      else animation.onfinish = resetAfterMotion
    }
  }

  const colorVariables = [
    '--background', '--surface', '--surface-raised', '--text', '--muted', '--line',
    '--accent', '--accent-foreground', '--selection', '--focus', '--danger', '--warning', '--success'
  ]

  function applyAppearance(appearance) {
    const root = document.documentElement
    if (!root || !appearance) return
    if (appearance.mode === 'light' || appearance.mode === 'dark') {
      root.style.colorScheme = appearance.mode
      root.dataset.theme = appearance.mode
    }
    for (const key of colorVariables) {
      const value = appearance.variables && appearance.variables[key]
      if (value && CSS.supports('color', value)) root.style.setProperty(key, value)
      else root.style.removeProperty(key)
    }
  }

  function prepareView() {
    applyAppearance(currentAppearance)
    if (firstReveal) animateView('prepare')
  }
  if (document.documentElement) prepareView()
  else {
    // WKWebView's document-start script can run before the root exists.
    const rootObserver = new MutationObserver(() => {
      if (!document.documentElement) return
      rootObserver.disconnect()
      prepareView()
    })
    rootObserver.observe(document, { childList: true })
  }

  for (const type of ['pointerdown', 'keydown', 'click']) {
    window.addEventListener(type, event => {
      if (retiring) {
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (event.isTrusted) trustedUntil = clock() + 1500
    }, { capture: true })
  }

  function send(type, id, method, args) {
    const message = payload(null)
    message.type = type
    message.token = token
    message.id = id
    if (type === 'request') {
      message.method = method
      message.args = args
      message.userInitiated = clock() <= trustedUntil
    }
    post(serialize(message))
  }

  if (embedded) {
    const reportPainted = () => {
      try {
        post(serialize({type: 'painted', token}))
      } catch {}
    }
    // Two frames put the report after the first paint instead of before it.
    browser.requestAnimationFrame(() => browser.requestAnimationFrame(reportPainted))
    const afterKeydown = browser.setTimeout.bind(browser)
    window.addEventListener('keydown', event => {
      if (retiring || !event.isTrusted || event.repeat || event.isComposing ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          (event.key !== 'Escape' && event.key !== 'BrowserBack')) return
      const dialogOpen = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')]
        .some(dialog => dialog.getClientRects().length && !dialog.closest('[aria-hidden="true"], [hidden]'))
      if (dialogOpen) return
      afterKeydown(() => {
        if (!retiring && !event.defaultPrevented && document.hasFocus()) send('back', ++next)
      }, 0)
    }, {capture: true})
  }

  function fail(code, message) {
    return Object.assign(new Error(message), { code })
  }

  // Browser networking and device APIs stay outside the view bridge.
  for (const name of [
    'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
    'showOpenFilePicker', 'showDirectoryPicker', 'showSaveFilePicker', 'open'
  ]) {
    Object.defineProperty(browser, name, { value: undefined, configurable: false })
  }
  for (const name of ['clipboard', 'mediaDevices', 'geolocation', 'usb', 'serial', 'bluetooth', 'hid']) {
    Object.defineProperty(navigator, name, { value: undefined, configurable: false })
  }
  const inputType = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'type').get
  const isFileInput = element => {
    try { return inputType.call(element) === 'file' } catch { return false }
  }
  const composedPath = Event.prototype.composedPath
  const preventDefault = Event.prototype.preventDefault
  window.addEventListener('click', event => {
    if (composedPath.call(event).some(isFileInput)) preventDefault.call(event)
  }, true)
  const showPicker = HTMLInputElement.prototype.showPicker
  if (showPicker) Object.defineProperty(HTMLInputElement.prototype, 'showPicker', {
    configurable: false, writable: false,
    value: function (...args) {
      if (isFileInput(this)) throw new DOMException('Use the BiliMusic SDK to open files', 'NotAllowedError')
      return Reflect.apply(showPicker, this, args)
    }
  })
  // Open shadow trees let the document capture native input activation consistently.
  const attachShadow = Element.prototype.attachShadow
  if (attachShadow) Object.defineProperty(Element.prototype, 'attachShadow', {
    configurable: false, writable: false,
    value: function (options) {
      return Reflect.apply(attachShadow, this, [{ ...options, mode: 'open' }])
    }
  })

  function request(method, args, { signal } = {}) {
    if (retiring) return Promise.reject(fail('stale_context', '插件页面正在关闭'))
    if (signal && signal.aborted) return Promise.reject(fail('cancelled', '操作已取消'))
    if (pending.size >= 16) return Promise.reject(fail('busy', '插件页面请求过多'))
    const id = ++next
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (!pending.delete(id)) return
        send('cancel', id)
        reject(fail('cancelled', '操作已取消'))
      }
      if (signal) signal.addEventListener('abort', abort, { once: true })
      pending.set(id, { resolve, reject, cleanup: () => { if (signal) signal.removeEventListener('abort', abort) } })
      try {
        send('request', id, method, args)
      } catch (error) {
        const entry = pending.get(id)
        if (entry) entry.cleanup()
        pending.delete(id)
        reject(error)
      }
    })
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener')
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  Object.defineProperties(browser, {
    __bilimusicPluginView: { value: Object.freeze({ request, subscribe }) },
    __bilimusicPluginViewMotion: { value: (direction, received, revision) => {
      if (received !== token) return
      if (embedded && direction === 'present') {
        nextFrame(() => nextFrame(() => {
          if (retiring) return
          const message = payload(null)
          message.type = 'presented'
          message.token = token
          message.revision = revision
          post(serialize(message))
        }))
        return
      }
      animateView(direction)
    } },
    __bilimusicPluginViewReceive: {
      value: message => {
        if (message.type === 'event') {
          if (message.event === 'appearanceChanged') {
            currentAppearance = message.payload
            applyAppearance(currentAppearance)
            if (currentAppearance && currentAppearance.reducedMotion) animateView('reset')
          }
          for (const listener of listeners) listener({ event: message.event, payload: message.payload })
          return
        }
        const entry = pending.get(message.id)
        if (!entry) return
        pending.delete(message.id)
        entry.cleanup()
        if ('Ok' in message.outcome) entry.resolve(message.outcome.Ok)
        else entry.reject(Object.assign(fail(message.outcome.Err.code, message.outcome.Err.message), message.outcome.Err))
      }
    }
  })
})()
