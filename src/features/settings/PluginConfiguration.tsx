import {Select} from '../../shared/Select'
import {useEffect, useEffectEvent, useId, useState} from 'react'
import {invoke} from '@tauri-apps/api/core'
import type {SettingField, SettingsSnapshot, SettingValue} from '../../../packages/plugin-sdk/sdk.mjs'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage} from '../../services/userErrors'
import {notifyPluginSettingsChanged, useDesktopExtensions} from '../plugins/host'

export function PluginConfiguration({plugin, showHeading = true}: Readonly<{plugin: string; showHeading?: boolean}>) {
  const manifest = useDesktopExtensions(state => state.extensions.find(item => item.manifest.id === plugin)?.manifest)
  const [account, setAccount] = useState<number | null>(accountEpoch)
  useEffect(() => {
    const refresh = () => setAccount(accountEpoch())
    const clear = () => setAccount(null)
    window.addEventListener('bilimusic-account-changing', clear)
    window.addEventListener('bilimusic-account-changed', refresh)
    return () => {
      window.removeEventListener('bilimusic-account-changing', clear)
      window.removeEventListener('bilimusic-account-changed', refresh)
    }
  }, [])
  const fields = manifest?.contributes?.configuration?.fields
  return account !== null && manifest && fields?.length ? <ConfigurationEditor key={JSON.stringify([plugin, manifest.version, account])} plugin={plugin} fields={fields} showHeading={showHeading} /> : null
}

function ConfigurationEditor({plugin, fields, showHeading}: Readonly<{plugin: string; fields: SettingField[]; showHeading: boolean}>) {
  const id = useId()
  const [snapshot, setSnapshot] = useState<SettingsSnapshot>()
  const [draft, setDraft] = useState<Record<string, SettingValue>>({})
  const [revision, reload] = useState(0)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const dirty = Object.keys(draft).length > 0

  const refreshAfterUpdate = useEffectEvent((event: Event, read: () => void) => {
    if ((event as CustomEvent<string>).detail === plugin && !dirty && !saving) read()
  })

  useEffect(() => {
    let active = true
    const editAccount = accountEpoch()
    const read = () => {
      void invoke<SettingsSnapshot>('plugin_settings', {plugin}).then(
        value => {
          if (active && editAccount === accountEpoch()) setSnapshot(value)
        },
        cause => {
          if (active && editAccount === accountEpoch()) setError(commandErrorMessage(cause))
        }
      )
    }
    const onChange = (event: Event) => refreshAfterUpdate(event, read)
    read()
    window.addEventListener('bilimusic-plugin-settings-changed', onChange)
    return () => {
      active = false
      window.removeEventListener('bilimusic-plugin-settings-changed', onChange)
    }
  }, [plugin, revision]) // Refreshes from other writers only when this editor has no unsaved changes.

  async function save() {
    if (!snapshot || !dirty || saving || conflict) return
    const editAccount = accountEpoch()
    setSaving(true)
    setStatus('')
    setError('')
    try {
      const patch = Object.fromEntries(fields.filter(field => Object.hasOwn(draft, field.key)).map(field => [field.key, field.type === 'integer' ? Number(draft[field.key]) : draft[field.key]]))
      const saved = await invoke<SettingsSnapshot>('plugin_settings', {plugin, update: {expectedRevision: snapshot.revision, patch}})
      if (editAccount === accountEpoch()) {
        setSnapshot(saved)
        setDraft({})
        notifyPluginSettingsChanged(plugin, saved)
        setStatus('已保存')
      }
    } catch (cause) {
      if (editAccount !== accountEpoch()) return
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'conflict') {
        setConflict(true)
        setError('设置已在其他位置更新。请重新载入后再修改。')
      } else setError(commandErrorMessage(cause))
    } finally {
      if (editAccount === accountEpoch()) setSaving(false)
    }
  }

  return (
    <section className="plugin-section plugin-config">
      {showHeading && <h3 id={id}>插件设置</h3>}
      {snapshot && (
        <form
          aria-labelledby={showHeading ? id : undefined}
          aria-label={showHeading ? undefined : '插件设置'}
          onSubmit={event => {
            event.preventDefault()
            void save()
          }}
        >
          {fields.map(field => {
            const control = `${id}-${field.key}`
            const value = draft[field.key] ?? snapshot.values[field.key]
            const change = (value: SettingValue) => {
              setDraft(previous => {
                const next = {...previous}
                if (String(value) === String(snapshot.values[field.key])) delete next[field.key]
                else next[field.key] = value
                return next
              })
              setStatus('')
            }
            return (
              <div className="plugin-config-row" data-field={field.type} key={field.key}>
                <label htmlFor={control}>
                  {field.label}
                  <small>{field.scope === 'device' ? '此设备' : '当前账号'}</small>
                </label>
                {field.type === 'boolean' ? (
                  <button id={control} data-focus={`plugin-config:${plugin}:${field.key}`} className="auto-resume-switch" type="button" role="switch" aria-checked={value === true} disabled={saving || conflict} onClick={() => change(value !== true)}>
                    <span aria-hidden="true" />
                  </button>
                ) : field.type === 'enum' ? (
                  <Select id={control} label={field.label} value={String(value)} disabled={saving || conflict} onChange={change} options={field.values.map(value => ({value, label: value}))} />
                ) : (
                  <input
                    id={control}
                    type={field.type === 'integer' ? 'number' : 'text'}
                    value={String(value)}
                    min={field.type === 'integer' ? field.min : undefined}
                    max={field.type === 'integer' ? field.max : undefined}
                    step={field.type === 'integer' ? 1 : undefined}
                    required={field.type === 'integer'}
                    maxLength={field.type === 'string' ? field.maxLength : undefined}
                    disabled={saving || conflict}
                    onChange={event => change(event.currentTarget.value)}
                  />
                )}
              </div>
            )
          })}
          <div className="plugin-config-actions">
            <button className="ui-btn ui-btn-primary plugin-primary" type="submit" disabled={!dirty || saving || conflict}>
              {saving ? '保存中' : '保存设置'}
            </button>
            {status && <span role="status">{status}</span>}
          </div>
        </form>
      )}
      {error && (
        <p className="plugin-error" role="alert">
          {error}
        </p>
      )}
      {error && (conflict || !snapshot) && (
        <button
          type="button"
          className="ui-btn ui-btn-secondary plugin-secondary"
          onClick={() => {
            setDraft({})
            setSnapshot(undefined)
            setError('')
            setConflict(false)
            reload(value => value + 1)
          }}
        >
          重新载入
        </button>
      )}
    </section>
  )
}
