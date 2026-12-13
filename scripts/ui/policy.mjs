// Stable finding identity includes the actual declaration, not line numbers.
// Moving a declaration in its owner is harmless. Editing it requires review.
import selectorParser from 'postcss-selector-parser'
import {basename} from 'node:path'

const sensitive = /^(?:collection-dialog|dialog-backdrop|playlist-(?:import|create)-dialog|lyric-chooser|search-history-(?:dialog|strip)|select-menu|action-menu|embedded-extension-view|list-toolbar)(?:-|$)/
const scopes = {
  lyrics: /^(?:lyrics?-|word-lyric|karaoke-|romanization-)/,
  'search-history': /^search-history-/,
  'select-menu': /^select-/,
  'embedded-view': /^embedded-extension-/,
  'list-toolbar': /^(?:list-|track-selection-|library-toolbar)/
}
const absoluteSize = /(?:^|[^\d.])100(?:[lds]?vh|[lds]?vb)\b/i
const paint = /(?:^|[\s,(])(?:#[\da-f]{3,8}\b|(?:rgb|hsl)a?\(\s*\d|(?:white|black|red|blue)\b)/i
const safeArea = /(?:env\(\s*safe-area-inset-|var\(\s*--(?:native-safe|safe-area|keyboard-inset)-)/
const normalize = value => String(value).replace(/\s+/g, ' ').trim()

export function declaration(prop, value) {
  const key = prop.replace(/[A-Z]/g, match => '-' + match.toLowerCase())
  if (key === 'position' && value.replace(/!important$/, '').trim() === 'fixed') return 'viewport-position'
  if (/^(?:height|min-height|max-height|block-size|inset|top|bottom)$/.test(key) && absoluteSize.test(value)) return 'viewport-size'
  if (safeArea.test(value)) return 'safe-area-owner'
  if (key === 'z-index' && /^-?\d+$/.test(value) && Math.abs(Number(value)) > 1) return 'layer'
  if (/^(?:(?:background|border|outline)(?:-color)?|color|stroke|fill)$/.test(key) && paint.test(value)) return 'theme-color'
}

function ownerCheck(file, classes) {
  const owner = basename(file, '.css').replace(/\.module$/, '')
  const scope = scopes[owner]
  const feature = file.includes('/features/') || file.includes('/styles/components/')
  if (!scope && !feature) return false
  const target = classes.find(name => sensitive.test(name) && !(scope?.test(name) || name.startsWith(owner + '-')))
  if (!target) return false
  if (scope) return true
  return !classes.some(name => name.startsWith(owner + '-')) && !target.startsWith(owner + '-')
}
function unscoped(selector) {
  return selector.nodes.every(node => ['tag', 'universal', 'pseudo', 'combinator', 'attribute', 'comment'].includes(node.type))
}

export function selectorIssue(file, selector) {
  const module = file.endsWith('.module.css')
  const ast = selectorParser().astSync(selector)
  let issue
  for (const branch of ast.nodes) {
    const classes = []
    branch.walkClasses(node => {
      classes.push(node.value)
    })
    if (module && branch.toString().includes(':global')) issue = 'global-selector'
    if ((!module || issue) && ownerCheck(file, classes)) return 'cross-surface'
    if (!classes.length && unscoped(branch)) issue = 'global-selector'
  }
  return issue
}

export function inspectCSS(root, file, report) {
  root.walkRules(rule => {
    if (rule.parent?.type === 'atrule' && rule.parent.name.endsWith('keyframes')) return
    const parents = []
    for (let node = rule.parent; node && node.type !== 'root'; node = node.parent) parents.unshift(node.selector ?? '@' + node.name + ' ' + node.params)
    const selector = normalize([...parents, rule.selector].join(' > '))
    const issue = selectorIssue(file, rule.selector)
    for (const node of rule.nodes) {
      if (node.type !== 'decl') continue
      const value = normalize(node.value) + (node.important ? ' !important' : '')
      const kind = issue ?? declaration(node.prop, value)
      if (kind) report(node, [kind, selector, node.prop, value])
    }
  })
}

export function difference(current, baseline) {
  const counts = new Map()
  for (const [file, code, selector, property, value, purpose] of baseline) {
    if (!purpose?.trim()) throw new Error('Missing exception reason for ' + file)
    const key = JSON.stringify([file, code, selector, property, value])
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const violations = []
  for (const row of current) {
    const key = JSON.stringify(row)
    if (counts.get(key)) counts.set(key, counts.get(key) - 1)
    else violations.push(row)
  }
  return {violations, stale: [...counts].filter(([, count]) => count).map(([key]) => JSON.parse(key))}
}
