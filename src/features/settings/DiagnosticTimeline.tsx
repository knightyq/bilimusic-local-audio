import type {ReactNode} from 'react'
import type {DiagnosticArea, DiagnosticRecord, DiagnosticStep} from '../../services/diagnostics'

const areas: Record<DiagnosticArea, string> = {playback: '播放', video: '视频', download: '下载', sync: '同步', startup: '启动', plugin: '插件'}

const steps: Record<DiagnosticStep, string> = {
  resolve: '解析曲目',
  source: '获取媒体源',
  'media-ready': '首批媒体数据可解码',
  start: '起播',
  buffer: '缓冲',
  decode: '解码',
  'quality-switch': '切换音质',
  control: '播放控制',
  recovery: '恢复播放',
  'track-record': '本地曲目记录',
  'audio-focus': '音频焦点',
  'media-key': '媒体控制',
  export: '保存到下载目录',
  transfer: '传输',
  convert: '转码',
  destination: '检查保存位置',
  exchange: '同步交换',
  backoff: '退避',
  database: '本地数据库',
  'media-proxy': '本地媒体代理',
  'native-ready': '原生服务',
  'webview-ready': '界面启动',
  'webview-process': 'WebView 进程',
  'process-exit': '应用进程退出',
  'previous-startup': '上次启动',
  'plugin-activate': '激活',
  'plugin-queue': '请求排队',
  'plugin-execute': '执行',
  'plugin-capability': '调用宿主接口',
  'plugin-render': '打开插件页面',
  'plugin-package-check': '校验插件包',
  'plugin-page-created': '创建页面视图',
  'plugin-page-loaded': '页面加载完成',
  'plugin-page-painted': '页面首帧',
  'plugin-page-visible': '页面可见',
  'plugin-page-presented': '页面首帧确认',
  'plugin-page-reopened': '页面销毁重建',
  'plugin-page-restored': '页面遮挡恢复',
  'plugin-deactivate': '停用及回收',
  'plugin-exit': '插件进程退出'
}

const outcomes = {started: '开始', succeeded: '完成', failed: '异常', cancelled: '取消', skipped: '跳过'}
const keyOf = (record: DiagnosticRecord, index: number) => `${record.event.operation}:${record.at}:${index}`

export const diagnosticHeading = ({event}: DiagnosticRecord) => `${areas[event.area]} · ${steps[event.step]}`

export function DiagnosticFilters({area, onSelect, children}: {readonly area?: DiagnosticArea | null; readonly onSelect: (area?: DiagnosticArea) => void; readonly children?: ReactNode}) {
  return (
    <div className="diagnostics-filters" aria-label="诊断类别">
      {([undefined, ...Object.keys(areas)] as (DiagnosticArea | undefined)[]).map(filter => (
        <button type="button" key={filter ?? 'all'} aria-pressed={filter === area} onClick={() => onSelect(filter)}>
          {filter ? areas[filter] : '全部'}
        </button>
      ))}
      {children}
    </div>
  )
}

export function DiagnosticTimeline({records, error, detailed, onOpen}: {readonly records?: DiagnosticRecord[]; readonly error?: string; readonly detailed?: boolean; readonly onOpen?: (operation: string) => void}) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users must be able to focus and scroll the diagnostics timeline.
    <div className="diagnostics-timeline" tabIndex={0} aria-label="诊断时间线">
      {error ? (
        <p role="alert">{error}</p>
      ) : !records ? (
        <p role="status">正在读取记录…</p>
      ) : !records.length ? (
        <p>暂无诊断记录</p>
      ) : (
        <ul>
          {records.map((record, index) => {
            const {at, event} = record
            const date = new Date(at)
            return (
              <li key={keyOf(record, index)} data-outcome={event.outcome}>
                <time dateTime={date.toISOString()}>{date.toLocaleTimeString('zh-CN', {hour12: false})}</time>
                <div>
                  <strong>{diagnosticHeading(record)}</strong>
                  <small>{[event.pluginId, event.pluginVersion, event.code, event.bvid, event.cid && `CID ${event.cid}`, event.elapsedMs === undefined ? '' : `${event.elapsedMs} ms`].filter(Boolean).join(' · ')}</small>
                  {detailed && (
                    <small>
                      {[
                        event.initialCode && event.initialCode !== event.code && `首次错误 ${event.initialCode}`,
                        record.build && `版本 ${record.build}`,
                        event.engine,
                        event.source,
                        event.origin,
                        event.codec,
                        event.http && `HTTP ${event.http}`,
                        event.requestedQuality && `请求音质 ${event.requestedQuality}`,
                        event.actualQuality && `实际音质 ${event.actualQuality}`,
                        event.bytes !== undefined && `${event.bytes} B`,
                        event.domain === 'library' ? '音乐资料' : event.domain === 'statistics' ? '听歌统计' : ''
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  )}
                </div>
                {onOpen ? (
                  <button type="button" onClick={() => onOpen(event.operation)} aria-label={`查看${areas[event.area]}诊断 ${event.operation.slice(0, 8)}`}>
                    {outcomes[event.outcome]}
                  </button>
                ) : (
                  <span>{outcomes[event.outcome]}</span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
