import {useState} from 'react'
import {ChevronRight, Settings} from '../../shared/icons'
import {isPluginActive, usePluginStore} from '../../services/pluginRegistry'
import {hasExtensionHost, useDesktopExtensions} from '../plugins/host'
import {activeSafeAreaContribution} from '../plugins/safeAreaRuntime'
import {SafeAreaControls} from '../plugins/SafeAreaControls'
import {PluginConfiguration} from './PluginConfiguration'
import {PluginRuntimeSetting} from './PluginRuntimeSetting'
import './plugin-settings.css'

function useConfigurablePlugins() {
  const snapshot = usePluginStore(state => state.snapshot)
  const extensions = useDesktopExtensions(state => state.extensions)
  return (snapshot?.installed ?? []).filter(installed => {
    if (!isPluginActive(installed)) return false
    const {id, version} = installed.package
    const manifest = extensions.find(item => item.manifest.id === id && item.manifest.version === version)?.manifest
    return Boolean(manifest?.contributes?.configuration?.fields.length || activeSafeAreaContribution(id, extensions, snapshot))
  })
}

export function PluginSettingsEntry({onOpen}: Readonly<{onOpen: () => void}>) {
  const plugins = useConfigurablePlugins()
  if (!hasExtensionHost && !plugins.length) return null
  return (
    <button type="button" className="settings-card settings-navigation extension-settings-entry" data-focus="settings-plugin-configuration" onClick={onOpen}>
      <span className="settings-icon">
        <Settings aria-hidden="true" />
      </span>
      <span>
        <strong>插件设置</strong>
        <small>{hasExtensionHost ? '页面加速与安全模式' : '调整已启用插件的选项'}</small>
      </span>
      <ChevronRight size={18} aria-hidden="true" />
    </button>
  )
}

export function PluginSettings({compact = false}: Readonly<{compact?: boolean}>) {
  const plugins = useConfigurablePlugins()
  if (!hasExtensionHost && !plugins.length) return <p className="plugin-settings-empty">没有可配置的已启用插件。</p>
  return (
    <div className="settings-organized plugin-settings-page">
      {hasExtensionHost && (
        <section className="settings-group" aria-labelledby="plugin-settings-general">
          <h3 id="plugin-settings-general">通用</h3>
          <div className="settings-group-body">
            <PluginRuntimeSetting setting="acceleration" />
            <PluginRuntimeSetting setting="safe-mode" />
          </div>
        </section>
      )}
      {plugins.length > 0 && (
        <section className="settings-group" aria-labelledby="plugin-settings-enabled">
          <h3 id="plugin-settings-enabled">已启用的插件</h3>
          <PluginOptions plugins={plugins} compact={compact} />
        </section>
      )}
    </div>
  )
}

function PluginOptions({plugins, compact}: Readonly<{plugins: ReturnType<typeof useConfigurablePlugins>; compact: boolean}>) {
  const [selected, setSelected] = useState<string>()
  const current = plugins.find(item => item.package.id === selected) ?? (compact ? undefined : plugins[0])

  return (
    <section className={`plugin-settings${compact ? ' plugin-settings-compact' : ''}`} aria-label="已启用插件的设置">
      <div className="plugin-settings-list">
        {plugins.map(({entry, package: {id}}) => {
          const active = current?.package.id === id
          return (
            <div className="plugin-settings-item" key={id}>
              <button type="button" className="ui-btn ui-btn-ghost plugin-settings-choice" aria-expanded={compact ? active : undefined} aria-pressed={compact ? undefined : active} data-focus={`plugin-settings:${id}`} onClick={() => setSelected(compact && active ? undefined : id)}>
                {entry.name}
                <ChevronRight size={18} aria-hidden="true" />
              </button>
              {compact && active && <PluginSettingsForm id={id} />}
            </div>
          )
        })}
      </div>
      {!compact && current && (
        <div className="plugin-settings-panel">
          <h2>{current.entry.name}</h2>
          <PluginSettingsForm key={current.package.id} id={current.package.id} />
        </div>
      )}
    </section>
  )
}

function PluginSettingsForm({id}: Readonly<{id: string}>) {
  return (
    <>
      <PluginConfiguration plugin={id} showHeading={false} />
      <SafeAreaControls plugin={id} />
    </>
  )
}
