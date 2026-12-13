import assert from 'node:assert/strict'
import {readdir, readFile} from 'node:fs/promises'
import {join} from 'node:path'
import test from 'node:test'
import postcss from 'postcss'

async function sources(root, extensions) {
  const files = await readdir(root, {recursive: true})
  return Promise.all(files.filter(file => extensions.test(file)).map(async file => [join(root, file).replaceAll('\\', '/'), await readFile(join(root, file), 'utf8')]))
}

test('all application selects use the shared primitive', async () => {
  for (const [path, text] of await sources('src', /\.(?:[cm]?[jt]sx?|html)$/)) {
    assert.doesNotMatch(text, /<select(?=[\s/>])/, path)
  }
})

const whiteExceptions = new Map([
  ['src/styles/global.css', ['.qr-login>svg|qr quiet zone']],
  ['src/styles/controls.css', ['.qr-frame|qr quiet zone']],
  ['src/styles/recommendations.css', ['.recommendation-qr-frame|qr quiet zone']],
  ['src/styles/components/imports.css', ['.bili-copy-switch>span|switch thumb']],
  ['src/styles/media-features.css', ['.auto-resume-switch > span::after|switch thumb', '.playback-setting-switch i|switch thumb']],
  ['src/large-screen/large-screen.css', ['.large-qr>svg|qr quiet zone']]
])

test('backgrounds are theme tokens except explicitly marked QR quiet zones and switch thumbs', async () => {
  for (const [path, text] of await sources('src', /\.css$/)) {
    const tokens = text.split(/([{};])/)
    let selector = ''
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      const token = tokens[index].trim()
      if (tokens[index + 1] === '{') {
        selector = token.replace(/\/\*[\s\S]*?\*\//g, '').trim()
        continue
      }
      const colon = token.indexOf(':')
      if (colon < 0 || !['background', 'background-color', 'background-image'].includes(token.slice(0, colon).trim().toLowerCase())) continue
      const value = token.slice(colon + 1)
      const color = value.replace(/\/\*[\s\S]*?\*\//g, '')
      const whiteRgb = [...color.matchAll(/rgba?\(([^()]*)\)/gi)].some(([, channels]) => {
        const [r, g, b, alpha] = channels.trim().split(/[,/\s]+/)
        return r === '255' && g === '255' && b === '255' && [undefined, '1', '100%'].includes(alpha)
      })
      if (!whiteRgb && !/(?:#fff(?:fff)?(?:ff)?\b|\bwhite\b)/i.test(color)) continue
      const reason = value.match(/\/\* theme-white: (qr quiet zone|switch thumb) \*\//)?.[1]
      assert.ok(whiteExceptions.get(path)?.includes(`${selector}|${reason}`), `${path}: ${selector} uses a literal white background`)
    }
  }
})

test('the low-specificity global button reset keeps browser chrome off bare buttons', async () => {
  const text = await readFile('src/styles/global.css', 'utf8')
  const reset = text.match(/^:where\(button\)\s*\{([^}]+)\}/m)?.[1]
  assert.ok(reset)
  for (const declaration of ['-webkit-appearance: none', 'appearance: none', 'background: transparent', 'border: 0', 'font: inherit', 'color: inherit', 'cursor: pointer']) {
    assert.ok(
      reset.split(';').some(rule => rule.trim() === declaration),
      declaration
    )
  }
})

test('application glyphs import Lucide only through the shared icon layer', async () => {
  for (const [path, text] of await sources('src', /\.[cm]?[jt]sx?$/)) {
    if (path === 'src/shared/icons.tsx') continue
    assert.ok(!text.includes('lucide-react'), `${path} imports Lucide outside the shared icon layer`)
  }
})

test('hand-drawn SVGs are theme fallbacks, profile badges or the decorative audio spectrum', async () => {
  const fallbacks = new Map([
    ['src/features/collections/CreatorFolderArtwork.tsx', 'folderPatterns[index].slot'],
    ['src/shared/ThemeSystemIcon.tsx', '"theme-system"']
  ])
  for (const [path, text] of await sources('src', /\.tsx?$/)) {
    if (path === 'src/shared/icons.tsx' || path === 'src/features/account/ProfileBadges.tsx') continue
    if (path === 'src/features/lyrics/PlaybackCoverWave.tsx') {
      assert.match(text, /<svg className="playback-cover-wave"[^>]+aria-hidden="true"/)
      assert.match(text, /<path ref=\{path\} d=\{baseline\}/)
      assert.doesNotMatch(text, /\b(?:onClick|tabIndex|role)=/)
      continue
    }
    if (path === 'src/features/settings/PlaybackEffectSettings.tsx') {
      const previews = text.match(/<svg\b[^>]*>/g) || []
      assert.equal(previews.length, 1)
      assert.match(previews[0], /className="playback-effect-spectrum"[^>]+aria-hidden="true"/)
      assert.doesNotMatch(previews[0], /\b(?:onClick|tabIndex|role)=/)
      continue
    }
    const hasSvg = /<svg\b/i.test(text)
    if (fallbacks.has(path)) assert.ok(hasSvg && text.includes('<AppIcon name=') && text.includes(fallbacks.get(path)), path)
    else assert.ok(!hasSvg, path)
  }
})

test('queue, video parts and creator toolbar buttons share their action and glyph sizing', async () => {
  const components = [
    ['src/app/App.tsx', 'queue-header-actions'],
    ['src/features/library/VideoPartsList.tsx', 'video-parts-actions'],
    ['src/features/collections/CreatorVideoSort.tsx', 'creator-video-sort'],
    ['src/large-screen/Library.tsx', 'large-creator-list-actions'],
    ['src/shared/VisibilityControls.tsx', 'visibility-tools']
  ]
  await Promise.all(
    components.map(async ([path, group]) => {
      const source = await readFile(path, 'utf8')
      const start = source.indexOf(`className="${group}`)
      const groupStart = start < 0 ? source.indexOf(` ${group} inline-action-group"`) : start
      assert.ok(groupStart >= 0, path)
      const toolbar = source.slice(groupStart, source.indexOf('</div>', groupStart))
      if (group !== 'visibility-tools') assert.match(toolbar, /\binline-action-group\b/, path)
      const buttons = [...toolbar.matchAll(/<button\b[\s\S]*?<\/button>/g)]
      assert.ok(buttons.length > 0, path)
      for (const [button] of buttons) {
        assert.match(button, /className="(?:ui-btn ui-btn-ghost|collection-flat-button) inline-action"/, path)
        assert.doesNotMatch(button, /\b(?:size|style)=/, path)
      }
    })
  )

  const [queueList, locate, global, queue, creators] = await Promise.all(['src/features/player/QueueList.tsx', 'src/shared/LocateCurrentButton.tsx', 'src/styles/global.css', 'src/styles/queue.css', 'src/styles/components/creators.css'].map(path => readFile(path, 'utf8')))
  assert.match(queueList, /<LocateCurrentButton\s+className="inline-action"/)
  assert.match(locate, /'ui-btn ui-btn-ghost locate-current-button ' \+ className/)
  assert.match(locate, /<LocateFixed\s*\/>/)
  const actions = global.match(/\.inline-action-group button\.inline-action\s*\{([^}]+)\}/)?.[1]
  assert.match(global, /--text-toolbar-action:\s*var\(--text-13\)/)
  assert.match(actions, /font-size:\s*var\(--text-toolbar-action\)/)
  assert.match(actions, /min-height:\s*var\(--toolbar-action-height,/)
  assert.match(actions, /border:\s*0;\s*border-radius:/)
  const glyph = global.match(/\.inline-action-group button\.inline-action > svg\s*\{([^}]+)\}/)?.[1]
  for (const dimension of ['width', 'height']) assert.ok(glyph.includes(`${dimension}:var(--toolbar-icon-size, 16px)`))
  assert.match(queue, /\.queue-sheet \.queue-header-actions\s*\{\s*--toolbar-action-width:44px;\s*--toolbar-action-height:44px;/)
  assert.doesNotMatch(queue, /\.queue-header-actions[^{}]*\.locate-current-button/)
  assert.doesNotMatch(creators, /\.creator-video-sort\s*>\s*button/)
})

test('floating list actions own button typography and fit a responsive grid without horizontal scrolling', async () => {
  const contractPath = 'src/shared/floating-list-actions.css'
  const group = '.floating-list-actions > .floating-list-action-group'
  const styles = await sources('src', /\.css$/)
  const contract = styles.find(([path]) => path === contractPath)[1]
  assert.match(contract, /\.floating-list-action-group button\s*\{[^}]*font-size:\s*var\(--text-13\)/)
  assert.match(contract, /\.floating-list-action-group button\s*\{[^}]*font-size:\s*var\(--text-11\)/)
  assert.match(contract, /\.floating-list-action-group button > svg\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px/)
  assert.match(contract, /\.floating-list-action-group button > svg\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px/)
  const mobile = postcss.parse(contract).nodes.find(node => node.type === 'atrule' && node.name === 'media' && node.params === '(max-width:640px)')
  const mobileGroup = mobile.nodes.find(node => node.selector === group)
  const wrappedGroup = mobile.nodes.find(node => node.selector === `${group}[data-wrap]`)
  const declarations = rule => Object.fromEntries(rule.nodes.filter(node => node.type === 'decl').map(({prop, value}) => [prop, value]))
  const slots = declarations(mobileGroup)
  assert.equal(slots['--floating-action-column'], 'minmax(0,64px)')
  assert.equal(slots['grid-auto-columns'], 'var(--floating-action-column)')
  assert.equal(slots['grid-gap'], '4px')
  assert.ok(slots.width === undefined || slots.width === 'auto')
  assert.equal(declarations(wrappedGroup)['grid-template-columns'], `repeat(3,${slots['grid-auto-columns']})`)
  for (const [path, css] of styles) {
    postcss.parse(css).walkRules(rule => {
      if (!/\.(?:floating-list-actions|floating-list-action-group|download-selection-bar|linked-bulk-actions|track-bulk-actions)\b/.test(rule.selector)) return
      rule.walkDecls(({prop, value}) => {
        if (prop === 'overflow-x' || prop === 'overflow') assert.doesNotMatch(value, /\b(?:auto|scroll)\b/, path)
        if (path !== contractPath) assert.doesNotMatch(prop, /^font(?:-size)?$/, path)
      })
    })
  }
})
