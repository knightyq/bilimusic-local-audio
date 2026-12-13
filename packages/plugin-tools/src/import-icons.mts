import {readFile, readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {getIconData, iconToSVG} from '@iconify/utils'
import {SaxesParser} from 'saxes'
import svgpath from 'svgpath'

interface RuntimeSvgPath {
  err?: string
  segments: [string, ...number[]][]
  transform(value: string): RuntimeSvgPath
  iterate(callback: (...args: unknown[]) => void): RuntimeSvgPath
  toString(): string
}

const runtimePath = (path: string): RuntimeSvgPath => svgpath(path) as unknown as RuntimeSvgPath
import type {IconSlot, IconThemeDocument} from '@bilimusic/plugin-sdk/theme'
import {theme} from '../dist/sdk-source.js'

type IconifySet = Parameters<typeof getIconData>[0]

const {ICON_SLOTS, validateIconThemeDocument} = theme
const coefficientPattern = /^[+-]?(?:\d+|\d+\.\d*|\.\d+)$/
const exponentPattern = /^[+-]?\d+$/
const number = (value: unknown): number => {
  const parts = String(value).split(/[eE]/)
  if (parts.length > 2 || !coefficientPattern.test(parts[0]) || (parts.length === 2 && !exponentPattern.test(parts[1])) || !Number.isFinite(Number(value))) {
    throw new Error('Invalid SVG number')
  }
  return Number(value)
}

function pointCoordinates(source: string): string[] {
  const starts = /[+\d.-]/g
  const coefficients = /[+-]?(?:\d+\.\d*|\.\d+|\d+)/y
  const exponents = /[eE][+-]?\d+/y
  const points: string[] = []
  for (let start = starts.exec(source); start; start = starts.exec(source)) {
    coefficients.lastIndex = start.index
    const coefficient = coefficients.exec(source)
    if (!coefficient) continue
    exponents.lastIndex = coefficients.lastIndex
    const exponent = exponents.exec(source)
    starts.lastIndex = exponent ? exponents.lastIndex : coefficients.lastIndex
    points.push(coefficient[0] + (exponent?.[0] ?? ''))
  }
  return points
}

const decimal = (value: unknown): string => {
  const [coefficient, exponent] = String(value).split('e')
  if (exponent === undefined) return coefficient
  const unsigned = coefficient.replace('-', '')
  const [whole, fraction = ''] = unsigned.split('.')
  const digits = whole + fraction
  const point = whole.length + Number(exponent)
  const sign = coefficient.startsWith('-') ? '-' : ''
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`
  if (point >= digits.length) return sign + digits.padEnd(point, '0')
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
}

function geometry(name: string, attrs: Record<string, string>): string | undefined {
  const read = (key: string, fallback: number | string = 0): number => number(attrs[key] ?? fallback)
  switch (name) {
    case 'path':
      return attrs.d
    case 'circle':
    case 'ellipse': {
      const cx = read('cx'),
        cy = read('cy')
      const rx = read(name === 'circle' ? 'r' : 'rx'),
        ry = name === 'circle' ? rx : read('ry')
      if (rx <= 0 || ry <= 0) return
      return `M${cx - rx} ${cy} A${rx} ${ry} 0 1 0 ${cx + rx} ${cy} A${rx} ${ry} 0 1 0 ${cx - rx} ${cy} Z`
    }
    case 'rect': {
      const x = read('x'),
        y = read('y'),
        width = read('width'),
        height = read('height')
      if (width <= 0 || height <= 0) return
      const right = x + width,
        bottom = y + height
      const rx = Math.min(read('rx', attrs.ry ?? 0), width / 2),
        ry = Math.min(read('ry', attrs.rx ?? 0), height / 2)
      if (!rx || !ry) return `M${x} ${y} H${right} V${bottom} H${x} Z`
      if (rx < 0 || ry < 0) throw new Error('Invalid rectangle radius')
      return `M${x + rx} ${y} H${right - rx} A${rx} ${ry} 0 0 1 ${right} ${y + ry} V${bottom - ry} A${rx} ${ry} 0 0 1 ${right - rx} ${bottom} H${x + rx} A${rx} ${ry} 0 0 1 ${x} ${bottom - ry} V${y + ry} A${rx} ${ry} 0 0 1 ${x + rx} ${y} Z`
    }
    case 'line':
      return `M${read('x1')} ${read('y1')} L${read('x2')} ${read('y2')}`
    case 'polygon':
    case 'polyline': {
      const points = pointCoordinates(attrs.points ?? '')
      if (!points.length) return
      if (points.length % 2) throw new Error('Unpaired SVG point coordinates')
      return `M${points.join(' ')}${name === 'polygon' ? ' Z' : ''}`
    }
    default:
      return undefined
  }
}

const presentation = ['fill', 'stroke', 'fill-rule', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-opacity', 'stroke-opacity', 'visibility']
const containers = new Set(['svg', 'g', 'a'])
const shapes = new Set(['path', 'circle', 'ellipse', 'rect', 'line', 'polygon', 'polyline'])
const alpha = (value: string | undefined): number => Math.min(1, Math.max(0, value?.endsWith('%') ? number(value.slice(0, -1)) / 100 : number(value ?? '1')))

function svgPaint(input: string): string {
  const value = input.trim().toLowerCase()
  if (value === 'none' || value === 'transparent') return 'none'
  if (value === 'currentcolor') return 'currentColor'
  if (value === 'black') return '#000'
  if (value === 'white') return '#fff'
  if (/^#[0-9a-f]{4}$/.test(value)) return '#' + Array.from(value.slice(1), digit => digit + digit).join('')
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(value)) return value
  throw new Error('Unsupported SVG paint. Use a solid hex color, none or currentColor')
}

function strokeScale(transform: string | undefined): number {
  if (!transform) return 1
  const [[, x, y], [, x1, y1], [, x2, y2]] = runtimePath('M0 0 L1 0 L0 1')
    .transform(transform)
    .iterate(() => {}).segments
  const u = [x1 - x, y1 - y],
    v = [x2 - x, y2 - y]
  const scale = Math.hypot(...u)
  if (!scale || Math.abs(scale - Math.hypot(...v)) > scale * 1e-9 || Math.abs(u[0] * v[0] + u[1] * v[1]) > scale ** 2 * 1e-9) {
    throw new Error('Non-uniform stroke transforms cannot be represented in vector-v1')
  }
  return scale
}

interface SvgPathShape {
  d: string
  fill?: string
  stroke?: string
  strokeWidth?: number
  fillRule?: 'evenodd'
  opacity?: number
}

interface StrokeStyle {
  strokeLinecap?: string
  strokeLinejoin?: string
}

export interface ParsedSvg {
  viewBox: string
  mode: 'fill' | 'stroke'
  strokeLinecap?: string
  strokeLinejoin?: string
  strokeWidth?: number
  paths: SvgPathShape[]
  filled?: SvgPathShape[]
}

interface Frame {
  skip: boolean
  style: Record<string, string>
  opacity?: number
  transform?: string
}

export function parseSvg(source: string): ParsedSvg {
  const parser = new SaxesParser({xmlns: true})
  const stack: Frame[] = []
  const paths: SvgPathShape[] = []
  let viewBox: string | undefined
  let strokeStyle: StrokeStyle | undefined
  parser.on('doctype', () => {
    throw new Error('SVG DOCTYPE is unsupported')
  })
  parser.on('opentag', ({local: name, uri, attributes}) => {
    const parent = stack.at(-1)
    const frame: Frame = {skip: true, style: {...parent?.style}}
    stack.push(frame)
    if (parent?.skip || (uri && uri !== 'http://www.w3.org/2000/svg') || (!containers.has(name) && !shapes.has(name))) return
    if (!parent && name !== 'svg') throw new Error('Expected an SVG root')
    if (parent && name === 'svg') throw new Error('Nested SVG viewports are unsupported')
    const attrs: Record<string, string> = Object.fromEntries(
      Object.values(attributes)
        .filter(attr => !attr.uri)
        .map(attr => [attr.local, attr.value])
    )
    for (const declaration of (attrs.style ?? '').split(';')) {
      const [property, value] = declaration.split(':').map(part => part.trim())
      if (value && [...presentation, 'opacity', 'display'].includes(property)) attrs[property] = value
    }
    if (attrs.display === 'none') return
    frame.skip = false
    for (const property of presentation) {
      if (attrs[property] !== undefined && attrs[property] !== 'inherit') frame.style[property] = attrs[property]
    }
    frame.opacity = (parent?.opacity ?? 1) * alpha(attrs.opacity)
    frame.transform = [parent?.transform, attrs.transform].filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ')
    if (!parent) {
      viewBox = attrs.viewBox ?? `0 0 ${(attrs.width ?? '24').replace(/px$/u, '')} ${(attrs.height ?? '24').replace(/px$/u, '')}`
    }
    if (!shapes.has(name) || ['hidden', 'collapse'].includes(frame.style.visibility) || frame.opacity === 0) return
    const {style, transform} = frame
    const d = geometry(name, attrs)
    if (!d) return
    const fill = name === 'line' || alpha(style['fill-opacity']) === 0 ? 'none' : svgPaint(style.fill ?? 'currentColor')
    const rawWidth = number(style['stroke-width'] ?? '1')
    const stroke = rawWidth <= 0 || alpha(style['stroke-opacity']) === 0 ? 'none' : svgPaint(style.stroke ?? 'none')
    if (fill === 'none' && stroke === 'none') return
    const strokeWidth = stroke === 'none' ? undefined : rawWidth * strokeScale(transform)
    if (strokeWidth !== undefined) {
      const options: StrokeStyle = {
        strokeLinecap: style['stroke-linecap'] ?? 'butt',
        strokeLinejoin: style['stroke-linejoin'] ?? 'miter'
      }
      if (strokeStyle && JSON.stringify(strokeStyle) !== JSON.stringify(options)) throw new Error('Mixed stroke caps or joins cannot be represented in vector-v1')
      strokeStyle = options
    }
    const path = runtimePath(d).transform(transform)
    if (path.err) throw new Error('Invalid SVG path geometry')
    path.iterate(() => {})
    const compact = path.toString()
    const normalized = compact.includes('e') ? path.segments.map(([command, ...values]) => command + values.map(decimal).join(' ')).join('') : compact
    const fillOpacity = frame.opacity * alpha(style['fill-opacity'])
    const strokeOpacity = frame.opacity * alpha(style['stroke-opacity'])
    const fillRule = fill !== 'none' && style['fill-rule'] === 'evenodd' ? 'evenodd' : undefined
    if (fill !== 'none' && stroke !== 'none' && fillOpacity !== strokeOpacity) {
      paths.push({d: normalized, fill, fillRule, opacity: fillOpacity})
      paths.push({d: normalized, fill: 'none', stroke, strokeWidth, opacity: strokeOpacity})
    } else {
      paths.push({d: normalized, fill, stroke, strokeWidth, fillRule, opacity: fill === 'none' ? strokeOpacity : fillOpacity})
    }
  })
  parser.on('closetag', () => stack.pop())
  parser.write(source).close()
  if (!viewBox || !paths.length) throw new Error('SVG has no supported visible geometry')
  const firstStroke = paths[0].strokeWidth
  const legacyStroke = paths.every(path => path.fill === 'none' && path.stroke === 'currentColor' && path.strokeWidth === firstStroke)
  return {
    viewBox: viewBox
      .trim()
      .split(/[\s,]+/u)
      .map(number)
      .map(decimal)
      .join(' '),
    mode: legacyStroke ? 'stroke' : 'fill',
    ...(strokeStyle ?? {}),
    ...(legacyStroke && {strokeWidth: firstStroke}),
    paths: paths.map(({d, fill, stroke, strokeWidth, fillRule, opacity}) => ({
      d,
      ...(!legacyStroke && fill !== 'currentColor' && {fill}),
      ...(!legacyStroke && stroke && stroke !== 'none' && {stroke, strokeWidth}),
      ...(fillRule && {fillRule}),
      ...(opacity !== 1 && {opacity})
    }))
  }
}

async function svgFiles(root: string): Promise<Map<string, string | null>> {
  const files = new Map<string, string | null>()
  const collect = async (directory: string, prefix = ''): Promise<void> => {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const relative = prefix + entry.name
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await collect(path, `${relative}/`)
      if (!entry.isFile() || !/\.svg$/iu.test(entry.name)) continue
      files.set(relative, path)
      const stem = entry.name.slice(0, -4)
      files.set(stem, files.has(stem) ? null : path)
    }
  }
  await collect(root)
  return files
}

export interface ImportIconsOptions {
  from: 'svg-dir' | 'iconify'
  input: string
  mapPath?: string
}

export async function importIcons({from, input, mapPath}: ImportIconsOptions): Promise<IconThemeDocument> {
  const mapping: unknown = mapPath ? JSON.parse(await readFile(mapPath, 'utf8')) : {}
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error('Expected a slot-to-icon mapping object')
  const entries = mapping as Record<string, unknown>
  for (const slot of Object.keys(entries)) {
    const value = entries[slot]
    if (!ICON_SLOTS.includes(slot as IconSlot) || !((typeof value === 'string' && value) || (Array.isArray(value) && value.length === 2 && value.every(name => typeof name === 'string' && name)))) throw new Error('Invalid icon mapping entry')
  }
  const files = from === 'svg-dir' ? await svgFiles(input) : undefined
  const set = from === 'iconify' ? (JSON.parse(await readFile(input, 'utf8')) as IconifySet) : undefined
  if (!files && !set) throw new Error('Choose svg-dir or iconify')
  const load = async (name: string): Promise<ParsedSvg | undefined> => {
    if (files) {
      const path = files.get(name) ?? files.get(`${name}.svg`)
      if (path) return parseSvg(await readFile(path, 'utf8'))
      return undefined
    }
    const icon = getIconData(set as IconifySet, name.startsWith(`${set?.prefix}:`) ? name.slice((set?.prefix.length ?? 0) + 1) : name)
    if (icon) {
      const {attributes, body} = iconToSVG(icon, {})
      return parseSvg(`<svg viewBox="${attributes.viewBox}">${body}</svg>`)
    }
    return undefined
  }
  const icons: Record<string, ParsedSvg> = {}
  for (const slot of ICON_SLOTS) {
    const configured = Object.hasOwn(entries, slot)
    const value = configured ? entries[slot] : slot
    const [outline, filled] = Array.isArray(value) ? [value[0] as string, value[1] as string] : [String(value), undefined]
    const shape = await load(outline)
    if (!shape && configured) throw new Error(`Missing or ambiguous source icon for slot ${slot}`)
    if (!shape) continue
    const active = await load(filled ?? `${outline.replace(/\.svg$/iu, '')}-filled`)
    if (filled && !active) throw new Error(`Missing filled source icon for slot ${slot}`)
    if (active) {
      if (active.mode !== 'fill' || active.viewBox !== shape.viewBox) throw new Error(`Filled state for ${slot} needs fill geometry and a matching viewBox`)
      for (const option of ['strokeLinecap', 'strokeLinejoin'] as const) {
        if (active[option] !== undefined && shape[option] !== undefined && active[option] !== shape[option]) {
          throw new Error(`Stroke styles for both states of ${slot} must match`)
        }
        if (active[option] !== undefined) shape[option] = active[option]
      }
      shape.filled = active.paths
    }
    icons[slot] = shape
  }
  if (!Object.keys(icons).length) throw new Error('No source icons match the BiliMusic slots')
  return validateIconThemeDocument({format: 'vector-v1', icons})
}
