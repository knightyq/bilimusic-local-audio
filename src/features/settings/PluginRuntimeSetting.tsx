import {useEffect, useState} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {ShieldCheck, Zap} from '../../shared/icons'

const settings = {
  acceleration: {
    title: '插件页面加速',
    icon: Zap,
    description: () => '暂存页面资源和浏览位置，再次打开更快。关闭时清除这些缓存。',
    read: () => invoke<boolean>('extension_page_acceleration'),
    save: (enabled: boolean) => invoke<boolean>('extension_page_acceleration', {enabled})
  },
  'safe-mode': {
    title: '插件安全模式',
    icon: ShieldCheck,
    description: (enabled?: boolean) => (enabled ? '插件已暂停运行。关闭后，之前启用的插件会恢复运行。' : '遇到卡顿或闪退时，可暂停运行插件。关闭后恢复原状态。'),
    read: () => invoke<boolean>('extension_safe_mode'),
    save: async (enabled: boolean) => {
      await invoke('extension_set_safe_mode', {enabled})
      window.dispatchEvent(new Event('bilimusic-plugin-safe-mode-changed'))
      return enabled
    }
  }
}

export function PluginRuntimeSetting({setting}: Readonly<{setting: keyof typeof settings}>) {
  const {title, icon: Icon, description, read, save} = settings[setting]
  const id = 'plugin-' + setting
  const [enabled, setEnabled] = useState<boolean>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    void read().then(
      value => active && setEnabled(value),
      () => active && setFailed(true)
    )
    return () => {
      active = false
    }
  }, [read, attempt])

  const toggle = async () => {
    if (busy || enabled === undefined) return
    setBusy(true)
    setFailed(false)
    try {
      setEnabled(await save(!enabled))
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="settings-card plugin-runtime-setting">
      <div className="settings-icon">
        <Icon aria-hidden="true" />
      </div>
      <strong id={id}>{title}</strong>
      <small id={id + '-hint'} aria-live="polite">
        {description(enabled)}
      </small>
      {failed && enabled === undefined ? (
        <button
          type="button"
          className="ui-btn ui-btn-ghost"
          data-focus={id}
          aria-label={'重新读取' + title}
          onClick={() => {
            setFailed(false)
            retry(value => value + 1)
          }}
        >
          重试
        </button>
      ) : (
        <button
          className="auto-resume-switch"
          data-focus={id}
          type="button"
          role="switch"
          aria-labelledby={id}
          aria-describedby={id + '-hint'}
          aria-checked={enabled ?? false}
          aria-busy={busy || enabled === undefined}
          aria-disabled={busy || enabled === undefined}
          disabled={enabled === undefined}
          onClick={() => void toggle()}
        >
          <span aria-hidden="true" />
        </button>
      )}
      {failed && <small role="alert">{enabled === undefined ? '暂时无法读取' + title : '未能更改' + title + '，请重试'}</small>}
    </section>
  )
}
