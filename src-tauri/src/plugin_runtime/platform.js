(() => {
  // The logic realm has no browser globals. These primitives operate on local data only.
  class AbortSignal {
    #aborted = false
    #reason
    #listeners = new Map()

    get aborted() { return this.#aborted }
    get reason() { return this.#reason }

    addEventListener(type, listener, options) {
      if (type === 'abort' && typeof listener === 'function') this.#listeners.set(listener, options?.once === true)
    }

    removeEventListener(type, listener) {
      if (type === 'abort') this.#listeners.delete(listener)
    }

    throwIfAborted() {
      if (this.#aborted) throw this.#reason
    }

    static abort(signal, reason) {
      if (signal.#aborted) return
      signal.#aborted = true
      signal.#reason = reason ?? Object.assign(new Error('操作已取消'), { name: 'AbortError' })
      const event = { type: 'abort', target: signal }
      for (const [listener, once] of [...signal.#listeners]) {
        if (once) signal.#listeners.delete(listener)
        try { listener.call(signal, event) } catch { /* Remaining listeners still need cancellation. */ }
      }
    }
  }

  class AbortController {
    #signal = new AbortSignal()
    get signal() { return this.#signal }
    abort(reason) { AbortSignal.abort(this.#signal, reason) }
  }

  class TextEncoder {
    get encoding() { return 'utf-8' }

    encode(input = '') {
      const bytes = []
      for (const character of String(input)) {
        let value = character.codePointAt(0)
        if (value >= 0xd800 && value <= 0xdfff) value = 0xfffd
        if (value < 0x80) bytes.push(value)
        else if (value < 0x800) bytes.push(0xc0 | value >> 6, 0x80 | value & 0x3f)
        else if (value < 0x10000) bytes.push(0xe0 | value >> 12, 0x80 | value >> 6 & 0x3f, 0x80 | value & 0x3f)
        else bytes.push(0xf0 | value >> 18, 0x80 | value >> 12 & 0x3f, 0x80 | value >> 6 & 0x3f, 0x80 | value & 0x3f)
      }
      return Uint8Array.from(bytes)
    }
  }

  class TextDecoder {
    constructor(label = 'utf-8', { fatal = false, ignoreBOM = false } = {}) {
      if (!['utf-8', 'utf8', 'unicode-1-1-utf-8'].includes(String(label).trim().toLowerCase())) {
        throw new RangeError('Only UTF-8 is available')
      }
      Object.defineProperties(this, {
        encoding: { value: 'utf-8' }, fatal: { value: Boolean(fatal) }, ignoreBOM: { value: Boolean(ignoreBOM) },
      })
    }

    decode(input = new Uint8Array(), options) {
      if (options?.stream) throw new TypeError('Streaming text decoding is unavailable')
      const bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input)
      const text = []
      const replace = () => {
        if (this.fatal) throw new TypeError('Invalid UTF-8 input')
        text.push('\ufffd')
      }
      for (let index = 0; index < bytes.length;) {
        const first = bytes[index++]
        if (first < 0x80) {
          text.push(String.fromCharCode(first))
          continue
        }
        let count = 0
        if (first >= 0xc2 && first <= 0xdf) count = 1
        else if (first >= 0xe0 && first <= 0xef) count = 2
        else if (first >= 0xf0 && first <= 0xf4) count = 3
        if (!count) {
          replace()
          continue
        }
        let value = first & (0x7f >> (count + 1))
        let valid = true
        for (let offset = 0; offset < count; offset++) {
          const next = bytes[index]
          const minimum = offset === 0 && first === 0xe0 ? 0xa0 : offset === 0 && first === 0xf0 ? 0x90 : 0x80
          const maximum = offset === 0 && first === 0xed ? 0x9f : offset === 0 && first === 0xf4 ? 0x8f : 0xbf
          if (next === undefined || next < minimum || next > maximum) {
            valid = false
            break
          }
          index++
          value = (value << 6) | (next & 0x3f)
        }
        if (valid) text.push(String.fromCodePoint(value))
        else replace()
      }
      if (!this.ignoreBOM && text[0] === '\ufeff') text.shift()
      return text.join('')
    }
  }

  // Framework schedulers can yield within the current invocation, without a host timer.
  globalThis.queueMicrotask = callback => Promise.resolve().then(callback)
  Object.assign(globalThis, { AbortSignal, AbortController, TextEncoder, TextDecoder })
})()
