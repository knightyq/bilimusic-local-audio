import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {invoke} from '@tauri-apps/api/core'
import {type ReactNode, useState} from 'react'
import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {Copy, FolderInput, FolderOpen, HardDrive, LoaderCircle, Trash2} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {copyText} from '../../shared/copyText'
import type {BlobDiagnostics_Serialize as BlobDiagnostics, BlobLocation_Serialize as BlobLocation, BlobMigrationReport, BlobMigrationTarget, BlobOverview as PluginBlobUsage, BlobSettingsOverview, BlobUsage} from '../../services/bindings.gen'
import {commandErrorMessage, inDesktopShell} from '../../services/desktopApi'
import {notifyPluginBlobChanged} from '../plugins/host'
import {usePluginStore} from '../../services/pluginRegistry'
import {SettingsDisclosure} from './SettingsDisclosure'
import './plugin-blob-settings.css'

const MIB = 1024 * 1024
const tiers = [50 * MIB, 100 * MIB, 200 * MIB, 512 * MIB]

function size(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(bytes % MIB ? 1 : 0)} MB`
  return `${Math.ceil(Math.max(0, bytes) / 1024)} KB`
}

// A grant can only come from this entry today, but keep the stored value
// selectable in case a future host or build wrote another byte count.
function tierOptions(limitBytes: number) {
  const options = tiers.map(bytes => ({value: String(bytes), label: size(bytes)}))
  return tiers.includes(limitBytes) ? options : [{value: String(limitBytes), label: `${size(limitBytes)}（当前）`}, ...options]
}

function storageDescription(rows: PluginBlobUsage[], place?: BlobLocation) {
  if (rows.length) {
    const total = rows.reduce((sum, row) => sum + row.usedBytes, 0)
    return `${rows.length} 个插件 · 已用 ${size(total)}`
  }
  // A moved store can need recovery even after its last object was removed.
  if (!place?.supported) return null
  if (!place.available && place.root !== place.defaultRoot) return '存储位置不可用'
  return place.previousRoot ? '可清理旧位置的副本' : null
}

export function PluginBlobSettings() {
  const client = useQueryClient()
  const snapshot = usePluginStore(state => state.snapshot)
  const [selected, setSelected] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [target, setTarget] = useState<BlobMigrationTarget | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [message, setMessage] = useState('')
  const overview = useQuery({
    queryKey: ['plugin-blob-overview'],
    queryFn: () => invoke<BlobSettingsOverview>('plugin_blob_overview'),
    enabled: inDesktopShell,
    networkMode: 'always',
    refetchInterval: 15000,
    staleTime: 0
  })
  const grant = useMutation({
    networkMode: 'always',
    mutationFn: (input: {id: string; limitBytes: number}) => invoke<BlobUsage>('plugin_blob_grant', input),
    onSuccess: (_, input) => {
      void notifyPluginBlobChanged(input.id, 'quota')
      return client.invalidateQueries({queryKey: ['plugin-blob-overview']})
    }
  })
  const location = useQuery({
    queryKey: ['plugin-blob-location'],
    queryFn: () => invoke<BlobLocation>('plugin_blob_location'),
    enabled: inDesktopShell,
    networkMode: 'always',
    refetchInterval: 15000,
    staleTime: 0
  })
  const pick = useMutation({
    networkMode: 'always',
    mutationFn: () => invoke<BlobMigrationTarget | null>('plugin_blob_pick_target'),
    onSuccess: value => {
      setMessage('')
      if (value) setTarget(value)
    }
  })
  const migrate = useMutation({
    networkMode: 'always',
    mutationFn: (token: string) => invoke<BlobMigrationReport>('plugin_blob_migrate', {token}),
    onError: () => setTarget(null),
    onSuccess: report => {
      setTarget(null)
      setMessage(`已迁移到 ${report.root}。旧位置的数据仍保留，确认不再需要后可在此删除。`)
      return client.invalidateQueries({queryKey: ['plugin-blob-location']}).then(() => client.invalidateQueries({queryKey: ['plugin-blob-overview']}))
    }
  })
  const removePrevious = useMutation({
    networkMode: 'always',
    mutationFn: () => invoke<BlobLocation>('plugin_blob_delete_previous_root'),
    onSuccess: value => {
      client.setQueryData(['plugin-blob-location'], value)
      setMessage('已删除旧存储位置的数据。')
    }
  })
  const resetLocation = useMutation({
    networkMode: 'always',
    mutationFn: () => invoke<BlobLocation>('plugin_blob_reset_root'),
    onSuccess: value => {
      client.setQueryData(['plugin-blob-location'], value)
      setMessage('已恢复到默认存储位置。')
      return client.invalidateQueries({queryKey: ['plugin-blob-overview']})
    }
  })
  const exportDiagnostics = useMutation({
    networkMode: 'always',
    onMutate: () => setMessage(''),
    mutationFn: () => invoke<BlobDiagnostics>('plugin_blob_diagnostics'),
    onSuccess: async report => {
      try {
        await copyText(JSON.stringify(report, null, 2))
        setMessage('诊断信息已复制。')
      } catch {
        setMessage('复制失败，请重试。')
      }
    }
  })
  const clear = useMutation({
    networkMode: 'always',
    mutationFn: (id: string) => invoke<BlobUsage>('plugin_blob_clear', {id}),
    onSuccess: (_, id) => {
      void notifyPluginBlobChanged(id, 'cleanup')
      return client.invalidateQueries({queryKey: ['plugin-blob-overview']})
    }
  })
  const rows = overview.data?.rows
  const place = location.data
  const moving = pick.isPending || migrate.isPending || removePrevious.isPending || resetLocation.isPending
  if (!rows) return null
  const description = storageDescription(rows, place)
  if (!description && !overview.data?.hasDiagnostics) return null
  const name = (id: string) => snapshot?.installed.find(item => item.package.id === id)?.entry.name ?? id
  // A cleared plugin leaves the overview; show the placeholder again instead
  // of keeping a selection that no longer has a row.
  const current = rows.find(row => row.pluginId === selected)
  const busy = grant.isPending || clear.isPending || moving || exportDiagnostics.isPending
  const error = overview.error || grant.error || clear.error || location.error || pick.error || migrate.error || removePrevious.error || resetLocation.error || exportDiagnostics.error
  let locationControl: ReactNode = null
  if (place?.supported && !place.available) {
    locationControl = (
      <>
        <p className="inline-error" role="alert">
          当前存储位置不可用。请重新连接原磁盘，或尝试恢复默认位置。
        </p>
        <button type="button" className="ui-btn" disabled={busy} onClick={() => setConfirmReset(true)}>
          {resetLocation.isPending ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <FolderOpen size={16} aria-hidden="true" />}
          恢复默认位置
        </button>
      </>
    )
  } else if (place?.supported) {
    locationControl = (
      <div className="plugin-blob-location-actions">
        {rows.length > 0 && (
          <button type="button" className="ui-btn" disabled={busy} onClick={() => pick.mutate()}>
            {pick.isPending ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <FolderInput size={16} aria-hidden="true" />}
            迁移到其他磁盘…
          </button>
        )}
        {place.previousRoot && (
          <button type="button" className="ui-btn ui-btn-danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
            <Trash2 size={16} aria-hidden="true" />
            删除旧位置数据
          </button>
        )}
      </div>
    )
  } else if (place) {
    locationControl = <small>当前平台不支持更改插件存储位置。</small>
  }
  return (
    <>
      <SettingsDisclosure icon={<HardDrive />} summaryFocus="plugin-blob-storage" title="插件存储" description={description ?? '查看存储诊断'}>
        {rows.length > 0 && (
          <>
            <ul className="plugin-blob-rows">
              {rows.map(row => (
                <li key={row.pluginId}>
                  <div className="plugin-blob-copy">
                    <strong>{name(row.pluginId)}</strong>
                    <small>
                      {row.objectCount} 个对象 · {size(row.usedBytes)} / {size(row.limitBytes)}
                    </small>
                    <progress aria-label={`${name(row.pluginId)} 插件存储使用量`} max={Math.max(1, row.limitBytes)} value={Math.min(row.usedBytes, row.limitBytes)} />
                  </div>
                  <Select
                    data-focus={`plugin-blob-grant-${row.pluginId}`}
                    label={`${name(row.pluginId)} 的存储额度`}
                    value={String(row.limitBytes)}
                    options={tierOptions(row.limitBytes)}
                    disabled={busy}
                    onChange={value => {
                      setMessage('')
                      grant.mutate({id: row.pluginId, limitBytes: Number(value)})
                    }}
                  />
                </li>
              ))}
            </ul>
            <div className="plugin-blob-clear">
              <Select
                data-focus="plugin-blob-select"
                label="选择要清理的插件"
                placeholder="选择插件"
                value={current ? selected : ''}
                options={rows.map(row => ({value: row.pluginId, label: `${name(row.pluginId)} · ${size(row.usedBytes)}`}))}
                disabled={busy}
                onChange={value => {
                  setMessage('')
                  setSelected(value)
                }}
              />
              <button type="button" data-focus="plugin-blob-clear" className="ui-btn ui-btn-danger" disabled={!current || busy} onClick={() => setConfirm(true)}>
                {clear.isPending ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <Trash2 size={16} aria-hidden="true" />}
                清理插件数据
              </button>
            </div>
          </>
        )}
        {place && description && (
          <div className="plugin-blob-location">
            <div className="plugin-blob-location-head">
              <FolderOpen size={16} aria-hidden="true" />
              <div className="plugin-blob-copy">
                <strong>存储位置</strong>
                <small className="plugin-blob-path">{place.root}</small>
              </div>
            </div>
            {locationControl}
            {place.previousRoot && place.available && <small className="plugin-blob-path">旧位置：{place.previousRoot}</small>}
          </div>
        )}
        <div className="plugin-blob-diagnostics">
          <small>包含插件 ID、用量、存储位置状态和近期管理记录，不含文件内容或路径。</small>
          <button type="button" data-focus="plugin-blob-diagnostics" className="ui-btn" disabled={busy} onClick={() => exportDiagnostics.mutate()}>
            {exportDiagnostics.isPending ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
            复制诊断信息
          </button>
        </div>
        {message && (
          <p className="plugin-blob-message" role="status">
            {message}
          </p>
        )}
        {error && (
          <p className="inline-error" role="alert">
            {commandErrorMessage(error)}
          </p>
        )}
      </SettingsDisclosure>
      {target && (
        <ConfirmRemovalDialog
          title="迁移插件存储位置"
          confirmLabel="迁移并切换"
          onClose={() => setTarget(null)}
          onConfirm={async () => {
            await migrate.mutateAsync(target.token)
          }}
        >
          <>
            将把插件的全部数据块从「{place?.root}」复制到「{target.path}」，复制 {size(target.copyBytes)}，目标磁盘需要至少 {size(target.requiredBytes)} 可用空间（当前 {size(target.availableBytes)}）。
            <br />
            复制期间插件读写会暂时失败并提示正在迁移；复制完成并逐个校验后才切换位置。旧位置的数据会保留，确认新位置正常后可再删除。请保持目标磁盘连接并确保空间充足。
          </>
        </ConfirmRemovalDialog>
      )}
      {confirmDelete && place?.previousRoot && (
        <ConfirmRemovalDialog
          title="删除旧位置数据"
          confirmLabel="删除旧数据"
          onClose={() => setConfirmDelete(false)}
          onConfirm={async () => {
            await removePrevious.mutateAsync()
          }}
        >
          <>将删除旧位置「{place.previousRoot}」中的插件数据副本。当前使用的数据不受影响，但删除后无法从旧位置恢复。此操作不可撤销。</>
        </ConfirmRemovalDialog>
      )}
      {confirmReset && (
        <ConfirmRemovalDialog
          title="恢复默认存储位置"
          confirmLabel="恢复默认"
          onClose={() => setConfirmReset(false)}
          onConfirm={async () => {
            await resetLocation.mutateAsync()
          }}
        >
          <>将检查默认位置（{place?.defaultRoot}）的副本，全部数据校验通过后才切换。副本不完整时会保留原设置。</>
        </ConfirmRemovalDialog>
      )}
      {confirm && current && (
        <ConfirmRemovalDialog
          title="清理插件数据"
          confirmLabel="清理数据"
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            await clear.mutateAsync(current.pluginId)
            setMessage(`已清理「${name(current.pluginId)}」的插件数据。`)
            setSelected('')
          }}
        >
          <>
            将删除「{name(current.pluginId)}」保存的全部插件数据（{size(current.usedBytes)}，{current.objectCount} 个对象），包括缓存对象、未完成的上传和等待回收的数据块。
            <br />
            清理后该插件需要重新生成这些数据，正在进行的读取会中断；已授予的存储额度（{size(current.limitBytes)}）会保留。此操作不可撤销。
          </>
        </ConfirmRemovalDialog>
      )}
    </>
  )
}
