export class HttpError extends Error {
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.code = code
  }
}
export const feedbackCategories = ['bug', 'suggestion', 'copyright', 'other']
export const feedbackPlatforms = ['macOS', 'Windows', 'Linux', 'Android', 'Android Large Screen', 'iOS', 'HarmonyOS', 'website', 'other']

export function isBilibiliUid(value) {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && (value.length < 19 || value <= '9223372036854775807')
}

function isHostnameLabel(label) {
  if (label.length < 1 || label.length > 63) return false
  if (!/[a-z0-9]/i.test(label[0]) || !/[a-z0-9]/i.test(label.at(-1))) return false
  return /^[a-z0-9-]+$/i.test(label)
}

export function isFeedbackEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return false
  const [mailbox, domain, extra] = value.split('@')
  if (!domain || extra !== undefined || mailbox.length > 64 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(mailbox) || mailbox.startsWith('.') || mailbox.endsWith('.') || mailbox.includes('..')) return false
  const labels = domain.split('.')
  return labels.length > 1 && labels.every(isHostnameLabel)
}

function feedbackEnvironment(input) {
  const error = new HttpError(400, '设备环境信息格式不正确，请重新选择后提交。')
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw error
  const fields = {system: 193, systemBuild: 96, deviceModel: 96, architecture: 96, webview: 96, webviewPackage: 96}
  const environment = {}
  for (const [field, value] of Object.entries(input)) {
    if (field === 'apiLevel') {
      if (!Number.isSafeInteger(value) || value < 1) throw error
      environment.apiLevel = value
    } else if (field === 'largeScreen') {
      if (typeof value !== 'boolean') throw error
      environment.largeScreen = value
    } else if (Object.hasOwn(fields, field)) {
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        value.trim().length > fields[field] ||
        // eslint-disable-next-line no-control-regex -- reject control characters in device environment fields
        /[:\\=\u0000-\u001f\u007f\u2028\u2029]/.test(value)
      )
        throw error
      environment[field] = value.trim()
    } else {
      throw error
    }
  }
  if (!environment.system || !environment.webview) throw error
  return environment
}

const diagnosticAreas = new Set(['playback', 'video', 'sync', 'download', 'startup', 'plugin'])
const diagnosticSteps = new Set([
  'resolve',
  'source',
  'media-ready',
  'start',
  'buffer',
  'decode',
  'quality-switch',
  'control',
  'recovery',
  'track-record',
  'audio-focus',
  'media-key',
  'export',
  'transfer',
  'convert',
  'destination',
  'exchange',
  'backoff',
  'database',
  'media-proxy',
  'native-ready',
  'webview-ready',
  'webview-process',
  'process-exit',
  'previous-startup',
  'plugin-activate',
  'plugin-queue',
  'plugin-execute',
  'plugin-capability',
  'plugin-render',
  'plugin-deactivate',
  'plugin-exit'
])
const diagnosticOutcomes = new Set(['started', 'succeeded', 'failed', 'skipped', 'cancelled'])
const diagnosticSources = new Set(['online', 'local-download', 'cache', 'linked-favorite', 'collection', 'playlist', 'imported', 'cloud', 'webdav'])
const diagnosticEngines = new Set(['web-audio', 'web-video', 'android-media-player', 'android-exoplayer', 'av-player', 'ohos-avplayer', 'webview2', 'wk-webview'])
const diagnosticDomains = new Set(['library', 'statistics'])
// Keep these shareable values aligned with infrastructure/diagnostics.rs.
const diagnosticCodes = new Set([
  'account_changed',
  'profile_unavailable',
  'native_not_ready',
  'native_request_failed',
  'native_observation_failed',
  'native_loudness_unavailable',
  'source_timeout',
  'source_unavailable',
  'source_expired',
  'invalid_source',
  'offline_unavailable',
  'audio_stalled',
  'video_stalled',
  'audio_focus_denied',
  'audio_prepare_failed',
  'audio_resume_failed',
  'duration_unavailable',
  'autoplay_blocked',
  'provider_error',
  'database_error',
  'invalid_input',
  'track_missing',
  'cid_mismatch',
  'proxy_unavailable',
  'compatible_audio',
  'progressive_audio',
  'partial',
  'conflict',
  'rate_limited',
  'connection',
  'account',
  'limit',
  'data',
  'retry',
  'permission_denied',
  'storage_full',
  'invalid_length',
  'write_failed',
  'convert_failed',
  'export_failed',
  'transfer_failed',
  'render_error',
  'script_error',
  'promise_rejection',
  'startup_incomplete',
  'exit_unknown',
  'panic',
  'metered',
  'resume',
  'pause',
  'resume_ui',
  'resume_delivered',
  'notification_resume',
  'notification_pause',
  'next',
  'previous',
  'duck',
  'gain',
  'loss',
  'transient_loss',
  'focus_delayed',
  'action_denied',
  'plugin_worker_exit',
  'plugin_timeout',
  'plugin_limit_exceeded',
  'plugin_busy',
  'plugin_failed'
])

function diagnosticCode(value) {
  if (typeof value !== 'string' || value.length > 64) return false
  if (diagnosticCodes.has(value)) return true
  const [kind, first, second, extra] = value.split(':')
  const number = part => matchesText(part, /^[+-]?\d+$/, 16)
  if (extra !== undefined) return false
  if (kind === 'android_media') return number(first) && number(second)
  if (kind === 'android_exo') return second === undefined && matchesText(first, /^[1-9]\d{3}$/, 4)
  if (kind === 'ios_media') {
    return ['NSURLErrorDomain', 'NSOSStatusErrorDomain', 'NSPOSIXErrorDomain', 'AVFoundationErrorDomain', 'CoreMediaErrorDomain', 'other'].includes(first) && number(second)
  }
  return second === undefined && number(first) && ['ohos_media', 'html_media', 'http', 'bili_api', 'android_exit', 'webview_process', 'ios_crash'].includes(kind)
}

const safeInteger = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max
const matchesText = (value, pattern, max) => typeof value === 'string' && value.length <= max && pattern.exec(value)?.[0] === value
const codecNames = new Set(['mp4a', 'flac', 'fLaC', 'opus', 'ac-3', 'ec-3', 'avc1', 'avc3', 'hev1', 'hvc1', 'av01', 'vp09'])

function isCodec(value) {
  if (typeof value !== 'string' || value.length > 32) return false
  const separator = value.indexOf('.')
  if (separator === -1) return codecNames.has(value)
  return codecNames.has(value.slice(0, separator)) && /^[a-zA-Z0-9.-]*$/.test(value.slice(separator + 1))
}

function isPluginLabel(label) {
  if (label.length < 1 || label.length > 48) return false
  if (!/^[a-z]$/.test(label[0]) || !/^[a-z0-9]$/.test(label.at(-1))) return false
  return /^[a-z0-9-]+$/.test(label)
}

function isPluginId(value) {
  if (typeof value !== 'string' || value.length > 97) return false
  const labels = value.split('.')
  return labels.length === 2 && isPluginLabel(labels[0]) && isPluginLabel(labels[1])
}

function isPluginVersion(value) {
  if (typeof value !== 'string' || value.length > 29) return false
  const parts = value.split('.')
  return parts.length === 3 && parts.every(part => /^(?:0|[1-9]\d{0,8})$/.test(part))
}

function isNumericSegment(value) {
  return /^\d+$/.test(value)
}

function isBuild(value) {
  if (typeof value !== 'string' || value.length > 64) return false
  const finalSeparator = value.lastIndexOf('.')
  if (finalSeparator <= 0) return false
  if (!isNumericSegment(value.slice(finalSeparator + 1))) return false
  const prefix = value.slice(0, finalSeparator)
  const first = prefix.indexOf('.')
  const second = prefix.indexOf('.', first + 1)
  if (first <= 0 || second <= first + 1) return false
  if (!isNumericSegment(prefix.slice(0, first)) || !isNumericSegment(prefix.slice(first + 1, second))) return false
  const third = prefix.slice(second + 1)
  const digits = /^\d+/.exec(third)
  if (!digits) return false
  const rest = third.slice(digits[0].length)
  if (rest === '') return true
  if (rest[0] !== '-' && rest[0] !== '+') return false
  const suffix = rest.slice(1)
  return suffix.length > 0 && /^[a-zA-Z0-9.-]+$/.test(suffix)
}

const optionalDiagnosticFields = {
  code: diagnosticCode,
  initialCode: diagnosticCode,
  source: value => diagnosticSources.has(value),
  origin: value => diagnosticSources.has(value),
  engine: value => diagnosticEngines.has(value),
  elapsedMs: value => safeInteger(value, 0, 48 * 60 * 60 * 1000),
  http: value => safeInteger(value, 100, 599),
  requestedQuality: value => safeInteger(value, 0, 40_000),
  actualQuality: value => safeInteger(value, 0, 40_000),
  codec: isCodec,
  bvid: value => matchesText(value, /^BV[a-zA-Z0-9]{10}$/, 12),
  cid: value => safeInteger(value, 1),
  bytes: value => safeInteger(value, 0),
  domain: value => diagnosticDomains.has(value),
  pluginId: isPluginId,
  pluginVersion: isPluginVersion
}

const pluginDiagnosticFields = new Set(['pluginId', 'pluginVersion', 'code', 'elapsedMs'])

export function feedbackDiagnostic(diagnostic) {
  const error = new HttpError(400, '诊断附件无效，请重新选择。')
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!isObject(diagnostic) || Object.keys(diagnostic).some(key => !['schemaVersion', 'operation', 'records'].includes(key))) throw error
  const {schemaVersion, operation, records} = diagnostic
  if (schemaVersion !== 1 || !matchesText(operation, /^[\da-f]{8}-(?:[\da-f]{4}-)4[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/i, 36) || !Array.isArray(records) || !records.length || records.length > 20) throw error
  let previous = Number.MAX_SAFE_INTEGER
  for (const record of records) {
    if (!isObject(record) || Object.keys(record).some(key => !['at', 'build', 'event'].includes(key))) throw error
    const {at, build, event} = record
    if (!safeInteger(at, 1, previous) || !isBuild(build) || !isObject(event)) throw error
    const {operation: eventOperation, area, step, outcome, ...details} = event
    if (
      eventOperation !== operation ||
      !diagnosticAreas.has(area) ||
      !diagnosticSteps.has(step) ||
      !diagnosticOutcomes.has(outcome) ||
      (area === 'plugin' ? !details.pluginId || !details.pluginVersion || !step.startsWith('plugin-') : details.pluginId !== undefined || details.pluginVersion !== undefined || step.startsWith('plugin-')) ||
      (area === 'plugin' && Object.keys(details).some(key => !pluginDiagnosticFields.has(key))) ||
      (details.cid !== undefined && details.bvid === undefined) ||
      Object.entries(details).some(([key, value]) => !Object.hasOwn(optionalDiagnosticFields, key) || !optionalDiagnosticFields[key](value))
    )
      throw error
    previous = at
  }
  if (Buffer.byteLength(JSON.stringify(diagnostic)) > 8192) throw new HttpError(413, '诊断附件过大，请重新选择。')
  return diagnostic
}

export function validateFeedback(input, policyVersion) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, '反馈格式不正确。')
  const text = (key, min, max) => {
    if (typeof input[key] !== 'string') throw new HttpError(400, '请填写完整的反馈信息。')
    const value = input[key].trim()
    // eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- reject NUL in submitted feedback text
    if (value.length < min || value.length > max || /\u0000/.test(value)) throw new HttpError(400, '请检查标题、描述和联系方式的长度。')
    return value
  }
  const policyMessage = '请阅读并同意最新的使用与隐私说明。'
  if (input.consent !== true) throw new HttpError(400, policyMessage)
  if (input.policyVersion !== policyVersion) {
    throw new HttpError(409, policyMessage, 'feedback_policy_changed')
  }
  if (!feedbackCategories.includes(input.category)) throw new HttpError(400, '请选择反馈类型。')
  if (!feedbackPlatforms.includes(input.platform)) throw new HttpError(400, '请选择平台。')
  const contact = typeof input.anonymous === 'boolean' && input.contact === undefined ? '' : text('contact', 0, 200)
  const result = {category: input.category, platform: input.platform, title: text('title', 3, 120), message: text('message', 10, 5000), contact, version: text('version', 0, 40)}
  const {shareBilibiliUid, bilibiliUid, environment, diagnostic, email, anonymous, trackingKeyHash} = input
  if (email !== undefined) {
    const address = typeof email === 'string' ? email.trim() : email
    if (address !== '' && !isFeedbackEmail(address)) throw new HttpError(400, '请填写有效的邮箱地址。')
    if (address) result.email = address
  }
  if (shareBilibiliUid === true) {
    if (!isBilibiliUid(bilibiliUid)) throw new HttpError(400, 'B 站 UID 格式不正确。')
    result.bilibiliUid = bilibiliUid
  } else if (bilibiliUid !== undefined || (shareBilibiliUid !== undefined && shareBilibiliUid !== false)) {
    throw new HttpError(400, '请先同意附带 B 站 UID。')
  }
  if (environment !== undefined) result.environment = feedbackEnvironment(environment)
  if (diagnostic !== undefined) result.diagnostic = feedbackDiagnostic(diagnostic)
  if (anonymous === true) {
    if (result.bilibiliUid || trackingKeyHash !== undefined || (result.category !== 'copyright' && (result.email || result.contact))) {
      throw new HttpError(400, '匿名反馈不能附带账号或联系方式。')
    }
    result.anonymous = true
  } else if (anonymous === false) {
    if (!result.bilibiliUid || typeof trackingKeyHash !== 'string' || !/^[0-9a-f]{64}$/.test(trackingKeyHash)) {
      throw new HttpError(400, '查看反馈进度需要提供 B 站 UID 和查询凭据。')
    }
    result.anonymous = false
    result.trackingKeyHash = trackingKeyHash
  } else if (anonymous !== undefined || trackingKeyHash !== undefined) {
    throw new HttpError(400, '反馈匿名选项格式不正确。')
  }
  if (result.category === 'copyright' && !result.contact && !result.email) {
    throw new HttpError(400, '版权与权利反馈请留下联系方式，以便核实和回复。')
  }
  return result
}
