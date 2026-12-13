// Use the IPC names in the exported TypeScript, including plugin prefixes.
// The Rust collector can compile even if the wrong plugin name is supplied.
import ts from 'typescript'

function handlerScope(prefix) {
  const start = prefix.lastIndexOf('tauri::plugin::Builder')
  if (start < 0) return ''
  const builder = prefix.slice(start).replace(/::<[^>]+>/g, '')
  const plugin = /tauri::plugin::Builder::new\(\s*"([^"]+)"\s*\)\s*\.invoke_handler\(\s*$/.exec(builder)
  return plugin ? 'plugin:' + plugin[1] + '|' : ''
}

export function registeredCommands(source) {
  const names = new Set()
  const text = source.replace(/\/\/[^\n]*/g, '')
  const handlers = text.matchAll(/tauri::generate_handler!\s*\[([\s\S]*?)\]\s*\)/g)
  for (const match of handlers) {
    const scope = handlerScope(text.slice(0, match.index))
    for (const entry of match[1].replace(/#\[[^\]]*\]/g, '').split(',')) {
      const path = entry.trim()
      if (!path) continue
      const segments = path.split('::')
      if (segments.some(segment => !/^\w+$/.test(segment))) throw new Error('Unknown handler syntax: ' + path)
      const name = scope + segments.at(-1)
      if (names.has(name)) throw new Error('Duplicate handler: ' + name)
      names.add(name)
    }
  }
  if (!names.size) throw new Error('No Tauri commands found')
  return names
}

export function exportedCommands(files) {
  const names = new Set()
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === '__TAURI_INVOKE') {
      const [name] = node.arguments
      if (!name || !ts.isStringLiteral(name)) throw new Error('Expected a literal IPC name')
      if (names.has(name.text)) throw new Error('Duplicate binding: ' + name.text)
      names.add(name.text)
    }
    ts.forEachChild(node, visit)
  }
  for (const file of files) visit(ts.createSourceFile('bindings.ts', file, ts.ScriptTarget.Latest))
  if (!names.size) throw new Error('No command bindings found')
  return names
}

// Regeneration may retire an exception. Adding one requires deliberate review.
export function checkCoverage(registered, exported, exceptions, mode) {
  const stray = [...exported].filter(name => !registered.has(name))
  if (stray.length) throw new Error('Unregistered IPC commands: ' + stray.join(', '))
  const missing = [...registered].filter(name => !exported.has(name)).sort()
  const added = missing.filter(name => !exceptions.includes(name))
  if (added.length) throw new Error('Missing command bindings: ' + added.join(', '))
  if (mode === 'check' && exceptions.some(name => !missing.includes(name))) throw new Error('Remove obsolete exceptions with npm run bindings:update')
  return missing
}
