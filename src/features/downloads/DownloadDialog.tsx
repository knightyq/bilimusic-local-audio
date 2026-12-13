import {accountQueryKey} from '../../services/queryKeys'
import {useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {Download, LoaderCircle, Headphones, FileAudio} from '../../shared/icons'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {accountEpoch} from '../../services/accountScope'
import {getMediaOptions} from '../../services/mediaSources'
import {commandErrorMessage, getVideoParts} from '../../services/desktopApi'
import {startDownloadBatch, useDownloadBatch} from './downloadBatch'
import {useDownloadRequest} from './downloadRequest'
import {isAndroid, isOHOS} from '../../services/platform'
import {androidDownloadDestination, androidDownloadDestinationKey} from '../../services/androidDownloads'
import {AndroidDownloadDestinationField} from './AndroidDownloadDestination'
import {downloadOptionsStorageKey as storageKey, rememberedDownloadOptions as remembered, batchDownloadChoices as batchChoices} from './downloadOptions'
export function DownloadDialogHost() {
  const request = useDownloadRequest(state => state.request)
  return request ? <DownloadDialog key={`${accountEpoch()}:${request.tracks.map(t => t.id).join(',')}`} request={request} /> : null
}
function DownloadDialog({request}: {readonly request: NonNullable<ReturnType<typeof useDownloadRequest.getState>['request']>}) {
  const client = useQueryClient(),
    batchBusy = useDownloadBatch(state => state.busy)
  const [options, setOptions] = useState(remembered),
    [starting, setStarting] = useState(false),
    [error, setError] = useState('')
  const destination = useQuery({queryKey: androidDownloadDestinationKey, queryFn: () => androidDownloadDestination(), enabled: isAndroid, retry: false})
  const single = request.tracks.length === 1,
    track = request.tracks[0]
  const quality = useQuery({
    queryKey: accountQueryKey('download-options', track.id),
    queryFn: async () => {
      const cid = track.source.cid > 0 ? track.source.cid : (await getVideoParts(track.source.bvid)).parts[0]?.cid
      if (!cid) {
        throw new Error('暂无可下载的音频')
      }
      return getMediaOptions(track.source.bvid, cid)
    },
    enabled: single,
    retry: false,
    staleTime: 60000
  })
  const choices = single ? quality.data?.audio || [] : batchChoices
  const progressiveMp4 = quality.data?.progressiveMp4
  const missing = options.audioId !== 0 && !choices.some(choice => choice.id === options.audioId)
  const formatMissing = options.exportFormat === 'flac' && single && !!quality.data && !choices.some(choice => choice.id === 30251)
  const busy = starting
  const close = () => {
    if (!starting) useDownloadRequest.setState({request: null})
  }
  const submit = async () => {
    const scope = accountEpoch()
    setStarting(true)
    setError('')
    try {
      if (await startDownloadBatch(request.tracks, client, {...options, directory: request.directory, retryDirectories: request.retryDirectories, skipExisting: !request.retryDirectories && request.tracks.length > 1})) {
        if (scope !== accountEpoch()) return
        try {
          localStorage.setItem(storageKey, JSON.stringify(options))
        } catch {
          /* storage may be unavailable */
        }
        useDownloadRequest.setState({request: null})
      } else if (useDownloadBatch.getState().busy) setError('所选歌曲已在下载队列中')
    } catch (cause) {
      setError(commandErrorMessage(cause))
    } finally {
      setStarting(false)
    }
  }
  return (
    <CollectionDialog mobileSheet title="下载歌曲" className="download-quality-dialog" onClose={close} canClose={() => !starting}>
      <div className="download-selection-summary">
        <strong>{single ? track.title : `已选 ${request.tracks.length} 首歌曲`}</strong>
        <p>单独选择下载音质，记住你这次的选择。</p>
      </div>
      <div className="download-option-field">
        <span>
          <Headphones size={18} />
          下载音质
        </span>
        <div className="download-quality-options" role="radiogroup" aria-label="下载音质">
          {[{id: 0, label: progressiveMp4 ? '自动 · MP4 原始音轨' : '自动 · 最高 AAC 音质'}, ...choices].map(choice => (
            <label key={choice.id} data-selected={options.audioId === choice.id}>
              <input type="radio" name="download-audio-quality" value={choice.id} checked={options.audioId === choice.id} disabled={busy} onChange={() => setOptions(value => ({...value, audioId: choice.id, exportFormat: choice.id !== 30251 && value.exportFormat === 'flac' ? 'auto' : value.exportFormat}))} />
              <span>{choice.label}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="download-option-field">
        <span>
          <FileAudio size={18} />
          保存格式
        </span>
        <div className="download-format-options" role="radiogroup" aria-label="下载保存格式">
          {[
            {value: 'auto' as const, label: '智能格式', detail: progressiveMp4 ? 'MP4' : 'FLAC / M4A'},
            {value: 'flac' as const, label: 'FLAC 无损', detail: '需无损音源', disabled: (options.audioId !== 0 && options.audioId !== 30251) || (single && !!quality.data && !choices.some(choice => choice.id === 30251))},
            {value: 'original' as const, label: '原始封装', detail: '保持源格式'}
          ].map(item => (
            <button type="button" role="radio" key={item.value} aria-checked={options.exportFormat === item.value} disabled={busy || item.disabled} onClick={() => setOptions(value => ({...value, exportFormat: item.value, audioId: item.value === 'flac' ? 30251 : value.audioId}))}>
              <strong>{item.label}</strong>
              <small>{item.detail}</small>
            </button>
          ))}
        </div>
      </div>
      <p className="download-format-hint">{options.exportFormat === 'original' ? '按音源原本的封装保存。' : options.exportFormat === 'flac' ? '无损提取 FLAC 音轨，保留原始采样率和位深。' : progressiveMp4 ? '保存包含音轨和画面的原始 MP4。' : 'Hi-Res 保存为 .flac，AAC 保存为 .m4a，旧版 MP4 保留音画。'}</p>
      {isOHOS && <p className="download-format-hint">同时保存到文件管理 → 下载 → app.bilimusic.harmony</p>}
      {isAndroid && <AndroidDownloadDestinationField disabled={busy} />}
      {single && quality.isPending && (
        <p role="status" className="batch-message">
          <LoaderCircle size={15} className="spin" />
          正在读取本曲可用音质…
        </p>
      )}
      {single && quality.isError && (
        <button className="load-more" onClick={() => void quality.refetch()}>
          {commandErrorMessage(quality.error)} · 重试
        </button>
      )}
      {missing && !quality.isPending && <p className="inline-error">这首歌没有上次选择的音质，请重新选择。</p>}
      {formatMissing && <p className="inline-error">本曲没有无损音源，请选择智能格式或原始封装。</p>}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <footer>
        <button type="button" className="collection-flat-button" disabled={starting} onClick={close}>
          取消
        </button>
        <button type="button" className="collection-primary" disabled={busy || missing || formatMissing || (isAndroid && !destination.data?.available) || (single && (quality.isPending || quality.isError))} onClick={() => void submit()}>
          {starting ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />}
          {batchBusy ? '加入下载队列' : '开始下载'}
        </button>
      </footer>
    </CollectionDialog>
  )
}
