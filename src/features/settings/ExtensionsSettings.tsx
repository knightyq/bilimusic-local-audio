import {Select} from '../../shared/Select'
import {DialogScrollRegion} from '../../shared/DialogScrollRegion'
import {useEffect, useRef, useState, type ReactNode} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {ask} from '@tauri-apps/plugin-dialog'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage} from '../../services/userErrors'
import {ChevronRight, Puzzle, RefreshCw, Search, X} from '../../shared/icons'
import {diagnosticsRecent, type DiagnosticRecord} from '../../services/diagnostics'
import {
  applicablePluginPermissions,
  markPluginUpdatesSeen,
  unreadPluginUpdates,
  isPluginActive,
  marketPlugins,
  pluginMarketCategories,
  pluginMarketCategory,
  pluginPermissionLabel,
  pluginPlatformLabels,
  pluginReleases,
  pluginSortLabels,
  supportsPluginPermission,
  usePluginStore,
  type InstalledPlugin,
  type PluginCategory,
  type PluginEntry,
  type PluginPlatformFilter,
  type PluginSnapshot,
  type PluginSort,
  type PluginStats
} from '../../services/pluginRegistry'
import {ExtensionCommands} from '../plugins/Contributions'
import {hasExtensionHost, useDesktopExtensions} from '../plugins/host'
import {DiagnosticTimeline} from './DiagnosticTimeline'
import {PluginInstallPlan} from './PluginInstallPlan'
import {pluginDisplayFor, type PluginDisplay} from '../../services/pluginMarketDisplay'
import {PluginCommunityLine, PluginDetails, PluginIcon, PluginOwnershipBadge, PluginRatingSelector} from './PluginDetails'
import './extensions-settings.css'

const marketMessages = {
  online: '',
  cached: '正在显示上次加载的目录',
  expired: '插件目录已过期，请刷新后再安装或更新',
  unavailable: '暂时无法连接插件市场',
  unconfigured: '此版本尚未连接插件市场'
}

export function ExtensionSettingsEntry({onOpen}: {readonly onOpen: () => void}) {
  const unread = usePluginStore(unreadPluginUpdates)
  return (
    <button type="button" className="settings-card settings-navigation extension-settings-entry" data-focus="settings-extensions" onClick={onOpen}>
      <span className="settings-icon">
        <Puzzle aria-hidden="true" />
      </span>
      <span>
        <strong>插件</strong>
        <small>{unread ? `${unread} 个插件可更新` : '发现与管理插件'}</small>
      </span>
      <ChevronRight size={18} aria-hidden="true" />
    </button>
  )
}

export function ExtensionsSettings({pluginId, onOpenPlugin, visible = true}: Readonly<{visible?: boolean; pluginId?: string; onOpenPlugin: (id: string, origin: HTMLButtonElement) => void}>) {
  const snapshot = usePluginStore(state => state.snapshot)
  const stats = usePluginStore(state => state.stats)
  const displayIndex = usePluginStore(state => state.display)
  const busy = usePluginStore(state => state.busy)
  const error = usePluginStore(state => state.error)
  const updates = usePluginStore(state => state.updates)
  const unread = usePluginStore(unreadPluginUpdates)
  const [tab, setTab] = useState<'market' | 'installed'>(() => (unread ? 'installed' : 'market'))
  useEffect(() => {
    if (!visible || !unread || (!pluginId && tab !== 'installed')) return
    const acknowledge = () => {
      if (document.visibilityState === 'visible') markPluginUpdatesSeen(updates, pluginId)
    }
    acknowledge()
    document.addEventListener('visibilitychange', acknowledge)
    return () => document.removeEventListener('visibilitychange', acknowledge)
  }, [visible, updates, tab, pluginId, unread])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<PluginCategory | 'all'>('all')
  const [sort, setSort] = useState<PluginSort>('recommended')
  const [platform, setPlatform] = useState<PluginPlatformFilter>('current')
  const categories = Object.entries(pluginMarketCategories).filter(([id]) => snapshot?.catalog?.plugins.some(entry => pluginMarketCategory(entry.category) === id))
  const visibleCategory = categories.some(([id]) => id === category) ? category : 'all'
  const entries = marketPlugins(snapshot, query, visibleCategory, platform, sort, stats)
  const hasInstalled = Boolean(snapshot?.installed.length)
  const marketStatus = snapshot?.status
  const {refresh} = usePluginStore.getState()
  const selectTab = (next: typeof tab) => {
    setTab(next)
    usePluginStore.setState({error: undefined})
  }
  const openPlugin = (id: string, origin: HTMLButtonElement) => {
    if (!busy) usePluginStore.setState({error: undefined})
    onOpenPlugin(id, origin)
  }

  useEffect(() => {
    void refresh()
  }, [refresh])

  const row = (entry: PluginEntry, installed?: InstalledPlugin) => (
    <li className="plugin-entry" key={entry.id}>
      <button type="button" className="plugin-entry-main" id={pluginRowId(entry.id)} data-focus={pluginRowId(entry.id)} aria-label={`${entry.name}，插件详情${updates.has(entry.id) ? '，可更新' : ''}`} onClick={event => openPlugin(entry.id, event.currentTarget)}>
        <PluginIcon entry={entry} />
        <span className="plugin-card-copy">
          <strong>{entry.name}</strong>
          <span className="plugin-credit">
            <span className="plugin-author">{pluginAuthor(entry, snapshot)}</span>
            <PluginOwnershipBadge display={pluginDisplayFor(displayIndex, entry)} />
          </span>
          <span className="plugin-description">{entry.description}</span>
          {stats?.available && <PluginCommunityLine id={entry.id} stats={stats} />}
        </span>
        {installed && (
          <span className="plugin-status" data-active={isPluginActive(installed)}>
            {updates.has(entry.id) ? '更新至 ' + updates.get(entry.id) : installedStatus(installed)}
          </span>
        )}
        <ChevronRight aria-hidden="true" className="plugin-entry-chevron" size={18} />
      </button>
    </li>
  )

  if (pluginId) {
    const installed = snapshot?.installed.find(item => item.package.id === pluginId)
    const published = snapshot?.catalog?.plugins.find(entry => entry.id === pluginId)
    const entry = published ?? installed?.entry
    return (
      <section className="extension-settings extension-settings-detail" aria-label="插件详情">
        {entry ? <PluginDetailPage key={pluginId} entry={entry} installed={installed} snapshot={snapshot} display={pluginDisplayFor(displayIndex, entry)} stats={stats} busy={busy} error={error} /> : <PluginEmpty>此插件已不在当前目录</PluginEmpty>}
      </section>
    )
  }

  return (
    <section className="extension-settings" aria-label="插件">
      <div className="plugin-toolbar">
        <div className="plugin-tabs" role="group" aria-label="插件页面">
          <button type="button" data-focus="plugin-tab-market" aria-pressed={tab === 'market'} onClick={() => selectTab('market')}>
            插件市场
          </button>
          <button type="button" id="plugin-tab-installed" data-focus="plugin-tab-installed" aria-pressed={tab === 'installed'} onClick={() => selectTab('installed')}>
            已安装{unread ? ` (${unread})` : ''}
          </button>
        </div>
        <button type="button" className="plugin-refresh" data-focus="plugin-refresh" aria-label="刷新插件目录" title="刷新插件目录" disabled={Boolean(busy)} onClick={() => void refresh()}>
          <RefreshCw size={17} className={busy === 'initial' || busy === 'refresh' ? 'spin' : undefined} aria-hidden="true" />
        </button>
      </div>
      {tab === 'market' && (
        <div className="plugin-market-tools">
          <div className="plugin-search">
            <Search size={18} aria-hidden="true" />
            <input type="search" data-focus="plugin-search" aria-label="搜索插件" placeholder="搜索插件名称、作者或关键词" value={query} onChange={event => setQuery(event.currentTarget.value)} />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={event => {
                  event.currentTarget.parentElement?.querySelector('input')?.focus()
                  setQuery('')
                }}
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>
          {Boolean(snapshot?.catalog?.plugins.length) && (
            <div className="plugin-market-filters" role="group" aria-label="插件市场筛选">
              <div>
                <span>排序</span>
                <Select label="排序" data-focus="plugin-sort" value={sort} onChange={value => setSort(value as PluginSort)} options={Object.entries(pluginSortLabels).map(([value, label]) => ({value, label}))} />
              </div>
              <div>
                <span>分类</span>
                <Select label="分类" data-focus="plugin-category" value={visibleCategory} onChange={value => setCategory(value as typeof category)} options={[{value: 'all', label: '全部'}, ...categories.map(([value, label]) => ({value, label}))]} />
              </div>
              <div>
                <span>平台</span>
                <Select label="平台" data-focus="plugin-platform" value={platform} onChange={value => setPlatform(value as PluginPlatformFilter)} options={[{value: 'current', label: '当前设备'}, {value: 'all', label: '全部平台'}, ...Object.entries(pluginPlatformLabels).map(([value, label]) => ({value, label}))]} />
              </div>
            </div>
          )}
        </div>
      )}
      {error && (
        <p className="plugin-message plugin-error" role="alert">
          {error}
        </p>
      )}
      {tab === 'market' ? (
        <>
          {busy === 'initial' || busy === 'refresh' ? (
            <p className="plugin-message" role="status">
              正在读取插件目录…
            </p>
          ) : (
            marketStatus &&
            marketMessages[marketStatus] && (
              <p className="plugin-message" role="status">
                {marketMessages[marketStatus]}
              </p>
            )
          )}
          {entries.length ? (
            <ul className="plugin-list">
              {entries.map(entry =>
                row(
                  entry,
                  snapshot?.installed.find(plugin => plugin.package.id === entry.id)
                )
              )}
            </ul>
          ) : !busy && snapshot?.catalog ? (
            <PluginEmpty>没有找到符合条件的插件</PluginEmpty>
          ) : null}
        </>
      ) : hasInstalled ? (
        <ul className="plugin-list">
          {snapshot?.installed
            .slice()
            .sort((a, b) => Number(updates.has(b.package.id)) - Number(updates.has(a.package.id)))
            .map(plugin => row(plugin.entry, plugin))}
        </ul>
      ) : !busy ? (
        <PluginEmpty
          action={
            <button type="button" className="plugin-primary" onClick={() => selectTab('market')}>
              前往插件市场
            </button>
          }
        >
          还没有安装插件
        </PluginEmpty>
      ) : null}
    </section>
  )
}

const pluginRowId = (id: string) => `plugin-row-${id}`

function pluginAuthor(entry: PluginEntry, snapshot?: PluginSnapshot) {
  return snapshot?.catalog?.authors.find(author => author.id === entry.author)?.name ?? (entry.author === 'bilimusic' ? 'BiliMusic' : entry.author)
}

function installedStatus(installed?: InstalledPlugin) {
  if (!installed) return ''
  if (installed.revoked) return '已撤回'
  if (installed.authorityIssue === 'dependencyMissing') return '需要的插件依赖暂不可用'
  if (installed.authorityIssue === 'expired') return '目录已过期，请联网刷新'
  if (installed.authorityIssue === 'clockMismatch') return '系统时间有偏差，请校准后刷新'
  if (installed.authorityIssue === 'trustChanged') return '等待新版签名目录'
  if (installed.authorityIssue === 'invalid') return '目录校验失败'
  if (installed.authorityIssue === 'unavailable') return '插件目录暂不可用'
  if (!installed.trusted) return '待验证'
  if (!installed.compatible) return '当前设备不兼容'
  return installed.enabled ? '已启用' : '已停用'
}

const compatibilityMessages = {
  platform: '作者未将此插件开放给当前平台',
  appVersion: '请更新应用后再安装此插件',
  runtime: '当前客户端暂不支持运行此插件',
  hostApi: '当前应用的插件 API 版本不符合要求',
  capability: '当前设备缺少此插件所需的能力',
  webView: '当前 WebView 版本不满足插件要求',
  format: '此安装包的插件格式不受客户端支持'
} satisfies Record<NonNullable<ReturnType<typeof pluginReleases>['incompatible']>, string>

function PluginDetailPage({entry, installed, snapshot, display, stats, busy, error}: Readonly<{entry: PluginEntry; installed?: InstalledPlugin; snapshot?: PluginSnapshot; display?: PluginDisplay; stats?: PluginStats; busy?: string; error?: string}>) {
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [clearPrivate, setClearPrivate] = useState(false)
  const actions = useRef<HTMLDivElement>(null)
  const published = snapshot?.catalog?.plugins.find(plugin => plugin.id === entry.id)
  const releases = snapshot && published && pluginReleases(snapshot, published, installed)
  const target = releases?.installable
  const ready = snapshot?.status === 'online' || snapshot?.status === 'cached'
  const installedRelease = installed?.entry.releases.find(item => item.version === installed.package.version)
  const release = target ?? installedRelease ?? releases?.latest
  const repair = installed && !installed.trusted && target?.version === installed.package.version
  const needsConsent = target && snapshot ? applicablePluginPermissions(target, snapshot.platform).filter(permission => supportsPluginPermission(snapshot, permission.name, target)) : []
  const reviewPermissions = needsConsent.length > 0 && !installed
  const active = isPluginActive(installed)
  const minimum = snapshot && release?.minWebView?.[snapshot.platform]
  const webViewVersion = snapshot?.webViewVersion ? '为 ' + snapshot.webViewVersion : '版本无法识别'
  const webViewDetail = minimum && `需要 WebView ${minimum} 或更高版本，当前${webViewVersion}`
  const unavailable = releases?.incompatible === 'webView' && webViewDetail ? webViewDetail : releases?.incompatible ? compatibilityMessages[releases.incompatible] : ''
  const status = installedStatus(installed) || unavailable || (!releases?.latest ? '暂无可用版本' : '')
  const {install, setEnabled, uninstall, rate, grantPermission, revokePermission, rollback} = usePluginStore.getState()
  const permissions = snapshot ? applicablePluginPermissions(installedRelease, snapshot.platform) : []
  const developmentError = usePluginStore(state => state.developmentErrors?.[entry.id])
  const [plannedVersion, setPlannedVersion] = useState<string>()
  const [checkingRollback, setCheckingRollback] = useState(false)

  async function confirmRollback() {
    if (checkingRollback || busy) return
    const account = accountEpoch()
    setCheckingRollback(true)
    try {
      const preview = await invoke<{revision: string; version: string; settingsKeys: string[]; otherAccounts: number}>('plugin_executable_rollback_preview', {id: entry.id})
      if (account !== accountEpoch()) return
      const settings = preview.settingsKeys.length ? `恢复后会变更这些设置：${preview.settingsKeys.join('、')}。` : ''
      const others = preview.otherAccounts ? `另外 ${preview.otherAccounts} 个本机账号的设置也会恢复。` : ''
      const detail = [settings, others].filter(Boolean).join('\n')
      if (
        (await ask(detail ? `${detail}\n当前版本和设置会保留，以便恢复。` : '当前版本会保留，以便恢复。', {
          title: `恢复到 ${preview.version}`,
          okLabel: '恢复版本',
          cancelLabel: '取消'
        })) &&
        account === accountEpoch()
      ) {
        await rollback(entry.id, preview.revision)
      }
    } catch (cause) {
      if (account === accountEpoch()) usePluginStore.setState({error: commandErrorMessage(cause)})
    } finally {
      setCheckingRollback(false)
    }
  }

  const focusAfterAction = (previous: HTMLElement) => {
    requestAnimationFrame(() => {
      if (document.activeElement !== previous && document.activeElement !== document.body) return
      const next = actions.current?.querySelector<HTMLElement>('button:not([disabled])')
      next?.focus({preventScroll: true})
    })
  }

  return (
    <article className="plugin-detail">
      <header className="plugin-detail-intro">
        <PluginIcon entry={entry} />
        <div className="plugin-detail-identity">
          <h2 id="plugin-detail-title" tabIndex={-1}>
            {entry.name}
          </h2>
          <div className="plugin-credit">
            <span className="plugin-author">{pluginAuthor(entry, snapshot)}</span>
            <PluginOwnershipBadge display={display} />
          </div>
          {stats?.available && <PluginCommunityLine id={entry.id} stats={stats} />}
        </div>
      </header>
      <DialogScrollRegion label="插件介绍">
        <p className="plugin-detail-description">{entry.description}</p>
        {reviewPermissions && (ready || busy === entry.id) && <p className="plugin-permission-note">{needsConsent.map(pluginPermissionLabel).join('、')}</p>}
        {installed?.executable && <ExtensionCommands plugin={entry.id} placement="plugin.tools" />}
        {installed?.executable && permissions.length > 0 && (
          <section className="plugin-section">
            <h3>管理权限</h3>
            <ul className="plugin-permission-list">
              {permissions.map(permission => {
                const granted = installed.grants?.some(item => item.name === permission.name) ?? false
                const supported = supportsPluginPermission(snapshot, permission.name, installedRelease)
                return (
                  <li key={permission.name}>
                    <label>
                      <input
                        type="checkbox"
                        checked={granted}
                        disabled={Boolean(busy) || (!granted && !supported)}
                        onChange={() => {
                          if (granted) void revokePermission(entry.id, permission.name)
                          else void grantPermission(entry.id, permission)
                        }}
                      />
                      {pluginPermissionLabel(permission)}
                    </label>
                    {!supported ? <small>{(permission.name === 'views.open' && webViewDetail) || '当前设备暂不支持'}</small> : permission.required !== false && <small>运行所需</small>}
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        {installed?.previousVersion && (
          <button type="button" className="plugin-secondary" disabled={Boolean(busy) || checkingRollback} onClick={() => void confirmRollback()}>
            恢复到 {installed.previousVersion}
          </button>
        )}
        {installed?.executable && hasExtensionHost && <PluginRuntimeDetails plugin={entry.id} version={installed.package.version} />}
        {!plannedVersion && (developmentError || error) && (
          <p className="plugin-message plugin-error" role="alert">
            {developmentError || error}
          </p>
        )}
        {!ready && snapshot && marketMessages[snapshot.status] && (
          <p className="plugin-message" role="status">
            {marketMessages[snapshot.status]}
          </p>
        )}
        {installed?.trusted && installed.compatible && !installed.revoked && <PluginRatingSelector name={entry.name} score={stats?.myRatings[entry.id] ?? 0} disabled={Boolean(busy)} pending={busy === `rate:${entry.id}`} onRate={score => void rate(entry.id, score)} />}
        <PluginDetails entry={entry} release={release} platform={snapshot?.platform} display={display} />
      </DialogScrollRegion>
      {plannedVersion && <PluginInstallPlan target={entry.id} version={plannedVersion} onClose={() => setPlannedVersion(undefined)} />}
      <footer className="plugin-detail-actions" ref={actions}>
        {target && ready && (
          <button
            className="plugin-primary"
            type="button"
            data-focus={`plugin-install-${entry.id}`}
            disabled={Boolean(busy)}
            onClick={event => {
              const previous = event.currentTarget
              if (target.dependencies?.some(edge => !edge.platforms || (snapshot && edge.platforms.includes(snapshot.platform)))) {
                usePluginStore.setState({error: undefined})
                setPlannedVersion(target.version)
                return
              }
              void install(entry.id, target.version).then(installed => {
                if (!installed) return
                focusAfterAction(previous)
              })
            }}
          >
            {busy === entry.id ? (repair ? '重新安装中…' : installed ? '更新中…' : '安装中…') : installed?.revoked ? '恢复可用版本' : repair ? '重新安装' : installed ? '更新' : reviewPermissions ? '确认安装' : '安装'}
          </button>
        )}
        {installed && (
          <>
            <button type="button" className="plugin-secondary" data-focus={`plugin-enable-${entry.id}`} disabled={Boolean(busy) || (!installed.enabled && (installed.revoked || !installed.compatible || !installed.trusted))} onClick={() => void setEnabled(entry.id, !installed.enabled)}>
              {installed.enabled ? '停用' : '启用'}
            </button>
            <button
              type="button"
              className="plugin-secondary plugin-danger"
              data-focus={`plugin-remove-${entry.id}`}
              disabled={Boolean(busy)}
              onClick={event => {
                if (!confirmRemove) {
                  setClearPrivate(false)
                  setConfirmRemove(true)
                  return
                }
                const previous = event.currentTarget
                void uninstall(entry.id, !clearPrivate).then(removed => {
                  if (!removed) return
                  setConfirmRemove(false)
                  focusAfterAction(previous)
                })
              }}
            >
              {confirmRemove ? '确认卸载' : '卸载'}
            </button>
            {confirmRemove && installed.executable && (
              <label className="plugin-remove-data">
                <input type="checkbox" disabled={Boolean(busy)} checked={clearPrivate} onChange={event => setClearPrivate(event.target.checked)} />
                同时清除插件数据
              </label>
            )}
            {confirmRemove && (
              <button type="button" className="plugin-secondary" disabled={Boolean(busy)} onClick={() => setConfirmRemove(false)}>
                取消
              </button>
            )}
          </>
        )}
        {status && (
          <span className="plugin-status" data-active={active}>
            {status}
          </span>
        )}
      </footer>
    </article>
  )
}

type PluginRuntimeStatus = {running: boolean; coolingDown: boolean; safeMode: boolean}

function PluginRuntimeDetails({plugin, version}: Readonly<{plugin: string; version: string}>) {
  const activationError = useDesktopExtensions(state => state.errors[plugin])
  const [details, setDetails] = useState(false)
  const [status, setStatus] = useState<PluginRuntimeStatus>()
  const [records, setRecords] = useState<DiagnosticRecord[]>()
  const [error, setError] = useState<string>()
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    if (!details) return
    let current = true
    setRefreshing(true)
    const update = async () => {
      try {
        const [runtime, timeline] = await Promise.all([invoke<PluginRuntimeStatus>('extension_runtime_status', {pluginId: plugin}), diagnosticsRecent(undefined, 'plugin')])
        if (!current) return
        setStatus(runtime)
        setRecords(timeline.filter(record => record.event.pluginId === plugin).slice(0, 20))
        setError(undefined)
      } catch {
        if (current) setError('暂时无法读取插件诊断。')
      } finally {
        if (current) setRefreshing(false)
      }
    }
    void update()
    return () => {
      current = false
    }
  }, [details, plugin, version, revision, activationError])

  const retry = async () => {
    setSaving(true)
    try {
      await invoke('extension_retry_runtime', {pluginId: plugin})
      setRevision(value => value + 1)
    } catch {
      setError('暂时无法重试。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="plugin-runtime">
      {details && (
        <button type="button" className="plugin-refresh" aria-label="刷新诊断" title="刷新诊断" disabled={refreshing || saving} onClick={() => setRevision(value => value + 1)}>
          <RefreshCw className={refreshing ? 'spin' : undefined} aria-hidden="true" />
        </button>
      )}
      <details className="plugin-section" onToggle={event => setDetails(event.currentTarget.open)}>
        <summary>运行诊断</summary>
        {details && (
          <>
            {status && (
              <p className="plugin-message" role="status">
                {status.safeMode ? '安全模式' : status.coolingDown ? '多次异常退出，已暂停自动启动' : status.running ? '正在运行' : '等待使用时启动'}
              </p>
            )}
            {status?.coolingDown && !status.safeMode && (
              <button type="button" className="plugin-secondary" disabled={saving} onClick={() => void retry()}>
                允许下次启动
              </button>
            )}
            <DiagnosticTimeline records={records} error={error} detailed />
          </>
        )}
      </details>
    </div>
  )
}

function PluginEmpty({children, action}: Readonly<{children: ReactNode; action?: ReactNode}>) {
  return (
    <div className="plugin-empty">
      <Puzzle size={24} aria-hidden="true" />
      <p>{children}</p>
      {action}
    </div>
  )
}
