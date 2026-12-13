import routes from '../../services/applicationServiceRoutes.json'
import {failure} from './context'

export type MusicRecordFields = {
  lists: string[]
  id?: string[]
  title: string[]
  artists: string[]
  album: string[]
  cover: string[]
  durationMs: string[]
  historical?: boolean
}

type ParameterRule = {type: 'uint'; min: number; max: number} | {type: 'enum'; values: string[]} | {type: 'text'; max: number} | {type: 'neteaseSongIds'}

type RemoteRoute = {
  kind: 'public' | 'account'
  parameters?: Record<string, string>
  pageParameters?: string[]
  paramParameters?: Record<string, ParameterRule>
  pathParameters?: Record<string, ParameterRule>
}

type BuiltinRoute = {
  label: string
  provider: string
  musicRecords?: MusicRecordFields
} & (
  | RemoteRoute
  | {
      kind: 'local'
      command: string
      selectionKey: string
      identity: {credential: string; accountArg: string}
      request: string[]
      response: ReadProjection
    }
)

type ReadProjection = Record<string, [string, number?] | {rows: string; fields: ReadProjection}>

export const applicationRoutes = new Map<string, BuiltinRoute>(Object.entries(routes) as [string, BuiltinRoute][])

function isSongIdEntry(row: unknown) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 1) return false
  const id = dataAt(row, 'id')
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
}

function acceptsParameter(rule: ParameterRule, value: unknown): boolean {
  switch (rule.type) {
    case 'uint': {
      const number = typeof value === 'string' && /^\d{1,16}$/u.test(value) ? Number(value) : value
      return typeof number === 'number' && Number.isSafeInteger(number) && number >= rule.min && number <= rule.max
    }
    case 'enum':
      return (typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))) && rule.values.includes(String(value))
    case 'text':
      return typeof value === 'string' && !!value.trim() && Array.from(value).length <= rule.max && !/\p{Cc}/u.test(value)
    case 'neteaseSongIds':
      return Array.isArray(value) && value.length > 0 && value.length <= 200 && value.every(isSongIdEntry)
  }
}

// This mirrors the native route decoder. Only the native provider supplies account-bound values.
export function validateRemoteRead(route: RemoteRoute, params: Record<string, unknown>, query: Record<string, unknown>) {
  const form = route.paramParameters ?? {}
  const path = route.pathParameters ?? {}
  if (Object.keys(params).some(key => !Object.hasOwn(form, key) && !Object.hasOwn(path, key)) || Object.keys(query).some(key => key !== 'page' || !route.pageParameters?.length)) {
    failure('permission_denied', '此服务未授权该参数')
  }
  if (query.page !== undefined && (typeof query.page !== 'number' || !Number.isInteger(query.page) || query.page < 0 || query.page > 0xffffffff)) {
    failure('invalid_argument', '服务分页参数无效')
  }
  for (const [key, rule] of Object.entries(form)) {
    if (!Object.hasOwn(params, key) && Object.hasOwn(route.parameters ?? {}, key)) continue
    if (!acceptsParameter(rule, params[key])) failure('invalid_argument', '服务请求参数无效')
  }
  for (const [key, rule] of Object.entries(path)) {
    const value = params[key]
    if (!acceptsParameter(rule, value) || value === '.' || value === '..' || /[/\\%?#]/u.test(String(value))) {
      failure('invalid_argument', '服务路径参数无效')
    }
  }
}

export function dataAt(value: unknown, path: string): unknown {
  for (const segment of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, segment)) return undefined
    value = (value as Record<string, unknown>)[segment]
  }
  return value
}

export function projectReadOnlyData(raw: unknown, mapping: ReadProjection): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mapping).flatMap(([key, selector]) => {
      if (!Array.isArray(selector)) {
        const rows = dataAt(raw, selector.rows)
        return Array.isArray(rows) ? [[key, rows.slice(0, 500).map(row => projectReadOnlyData(row, selector.fields))]] : []
      }
      const [path, factor] = selector
      const value = dataAt(raw, path)
      if (factor !== undefined) return typeof value === 'number' && Number.isFinite(value) ? [[key, Math.round(value * factor)]] : []
      if (Array.isArray(value)) return [[key, value.filter(item => typeof item === 'string').slice(0, 24)]]
      return ['string', 'number', 'boolean'].includes(typeof value) ? [[key, value]] : []
    })
  )
}

export function localReadArguments(route: Extract<BuiltinRoute, {kind: 'local'}>, query: Record<string, unknown>, account: string) {
  if (Object.keys(query).some(key => !route.request.includes(key) && key !== 'selectionOnly')) failure('invalid_argument', '资料查询参数无效')
  const args: Record<string, string> = {[route.identity.accountArg]: account}
  for (const key of route.request) {
    const value = query[key]
    if (typeof value !== 'string' || value.length > 80) failure('invalid_argument', '资料查询参数无效')
    args[key] = value
  }
  return args
}
