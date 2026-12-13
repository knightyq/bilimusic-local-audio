import {useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ChevronRight, EyeOff, FolderOpen, Image as ImageIcon} from '../../shared/icons'
import {MobilePage} from '../../shared/MobilePage'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, getLocalAudioSettings, listLocalAudio, setLocalAudioExclusion, type LocalAudioEntry} from '../../services/desktopApi'
import {accountQueryKey, localAudioDirectoryKey} from '../../services/queryKeys'
import {matchLocalCovers, stopLocalCoverMatching, useLocalCoverMatching} from '../library/localCoverMatching'

export function LocalAudioSettings({onDirectoryChanged, onReturnToLocalRoot}: {
  readonly onDirectoryChanged: () => void
  readonly onReturnToLocalRoot: () => void
}) {
  const client = useQueryClient()
  const settings = useQuery({
    queryKey: accountQueryKey('local-audio-directory', 'settings'),
    queryFn: getLocalAudioSettings,
    networkMode: 'always',
    retry: false
  })
  const coverMatching = useLocalCoverMatching()
  const [excludedOpen, setExcludedOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const directory = settings.data?.directory
  const excluded = settings.data?.excluded ?? []
  const message = error || (settings.error ? commandErrorMessage(settings.error, '无法读取本地音乐设置') : '')

  async function chooseDirectory() {
    const epoch = accountEpoch()
    setBusy(true)
    setError('')
    try {
      const chosen = await listLocalAudio(undefined, true)
      if (chosen.cancelled || epoch !== accountEpoch()) return
      const queryKey = accountQueryKey('local-audio-directory')
      await client.cancelQueries({queryKey})
      if (epoch !== accountEpoch()) return
      client.setQueryData(localAudioDirectoryKey(), chosen)
      onDirectoryChanged()
      await client.invalidateQueries({queryKey, refetchType: 'none'})
      await settings.refetch()
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause, '无法选择音乐文件夹'))
    } finally {
      setBusy(false)
    }
  }

  async function restoreFolder(entry: LocalAudioEntry) {
    const epoch = accountEpoch()
    setBusy(true)
    setError('')
    try {
      await setLocalAudioExclusion(entry.uri, false)
      if (epoch === accountEpoch()) await client.invalidateQueries({queryKey: accountQueryKey('local-audio-directory')})
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause, '无法恢复显示文件夹'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="settings-card">
        <span className="settings-icon"><FolderOpen size={20} /></span>
        <div>
          <strong>本地音乐目录</strong>
          <small>{directory?.name || (settings.isPending ? '正在读取…' : '尚未选择目录')}</small>
        </div>
        <button type="button" className="ui-btn ui-btn-secondary" disabled={busy || coverMatching.busy} onClick={() => void chooseDirectory()}>
          {directory ? '更换目录' : '选择目录'}
        </button>
      </div>
      <button type="button" className="settings-card settings-navigation" disabled={busy} onClick={() => {
        setError('')
        setExcludedOpen(true)
      }}>
        <span className="settings-icon"><EyeOff size={20} /></span>
        <strong>已排除文件夹</strong>
        <ChevronRight size={18} />
      </button>
      <div className="settings-card local-audio-cover-settings">
        <span className="settings-icon"><ImageIcon size={20} /></span>
        <div>
          <strong>为本地音乐补充封面</strong>
          <small>只匹配没有封面的歌曲。匹配会联网查询歌名、歌手和专辑，不上传音频。</small>
        </div>
        {coverMatching.scope === 'settings' && coverMatching.busy ? (
          <button type="button" className="ui-btn ui-btn-secondary" onClick={stopLocalCoverMatching} disabled={coverMatching.stopping}>停止</button>
        ) : (
          <button type="button" className="ui-btn ui-btn-secondary" onClick={() => void matchLocalCovers(client)} disabled={!directory || busy || coverMatching.busy}>开始补图</button>
        )}
      </div>
      {coverMatching.scope === 'settings' && coverMatching.message && <p className={coverMatching.failed ? 'settings-error' : 'local-audio-cover-matching'} role={coverMatching.failed ? 'alert' : 'status'}>{coverMatching.message}</p>}
      {!excludedOpen && message && <p className="settings-error" role="alert">{message}</p>}
      {excludedOpen && (
        <MobilePage title="已排除文件夹" onBack={() => {
          setExcludedOpen(false)
          onReturnToLocalRoot()
        }}>
          {message && <p className="inline-error" role="alert">{message}</p>}
          {settings.isPending && <p role="status">正在读取文件夹…</p>}
          {settings.isSuccess && !excluded.length && <p className="local-audio-empty">没有排除的文件夹</p>}
          {excluded.map(entry => (
            <div key={entry.uri} className="settings-card">
              <span className="settings-icon"><FolderOpen size={20} /></span>
              <strong>{entry.name}</strong>
              <button type="button" className="ui-btn ui-btn-secondary" disabled={busy} aria-label={'恢复显示 ' + entry.name} onClick={() => void restoreFolder(entry)}>
                恢复显示
              </button>
            </div>
          ))}
        </MobilePage>
      )}
    </>
  )
}
