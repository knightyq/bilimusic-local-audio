import {useId} from 'react'
import {Activity, Check} from '../../shared/icons'
import {setBackgroundEffect, setCoverEffect, useBackgroundEffect, useCoverEffect, type BackgroundEffect, type CoverEffect} from '../../services/playbackEffectPreferences'
import {SettingsDisclosure} from './SettingsDisclosure'
import './playback-effect-settings.css'

type Preview = CoverEffect | 'default' | 'glow'
type Option<T extends Preview> = {value: T; label: string; description: string}

const coverOptions: readonly Option<CoverEffect>[] = [
  {value: 'square', label: '默认', description: '默认：方形封面'},
  {value: 'record', label: '唱片', description: '唱片：圆形旋转封面'},
  {value: 'rhythm', label: '动感', description: '动感：旋转封面、波形、射线和白点'}
]
const backgroundOptions: readonly Option<BackgroundEffect>[] = [
  {value: 'default', label: '默认', description: '默认：原播放页背景'},
  {value: 'glow', label: '流光', description: '流光：缓慢移动的封面色彩'}
]

function polar(angle: number, radius: number) {
  return `${(50 + Math.cos(angle) * radius).toFixed(2)},${(50 + Math.sin(angle) * radius).toFixed(2)}`
}

const sampleRays = Array.from({length: 96}, (_, i) => {
  const angle = i * Math.PI / 48
  const radius = 32 + (i % 17 === 0 ? 11 : i % 4 === 0 ? 7 : 2 + i % 3)
  return `M${polar(angle, 28)}L${polar(angle, radius)}`
}).join('')
const sampleRing = `M${Array.from({length: 96}, (_, i) => {
  const angle = i * Math.PI / 48
  return polar(angle, 29.5 + Math.sin(angle * 8) + Math.sin(angle * 12) * .6)
}).join('L')}Z`

function EffectThumbnail({effect}: {effect: Preview}) {
  return (
    <span className="playback-effect-thumbnail" data-effect={effect} aria-hidden="true">
      <span className="playback-effect-colors" />
      <span className="playback-effect-art" />
      {effect === 'rhythm' && (
        <svg className="playback-effect-spectrum" viewBox="0 0 100 100" aria-hidden="true">
          <path d={sampleRays} opacity=".45" />
          <path d={sampleRing} />
          <g fill="currentColor" stroke="none">
            <circle cx="20" cy="30" r=".55" /><circle cx="85" cy="38" r=".6" /><circle cx="48" cy="90" r=".5" />
          </g>
        </svg>
      )}
      <span className="playback-effect-mark"><Check size={13} /></span>
    </span>
  )
}

function EffectChoices<T extends Preview>({title, options, value, onChange}: {
  title: string; options: readonly Option<T>[]; value: T; onChange: (effect: T) => void
}) {
  const name = useId()
  return (
    <fieldset className="playback-effect-group">
      <legend>{title}</legend>
      <div className="playback-effect-options">
        {options.map(option => (
          <label key={option.value} className="playback-effect-option">
            <input type="radio" name={name} aria-label={option.description} checked={value === option.value} onChange={() => onChange(option.value)} />
            <EffectThumbnail effect={option.value} />
            <span className="playback-effect-label">{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

export function PlaybackEffectSettings() {
  const cover = useCoverEffect()
  const background = useBackgroundEffect()
  return (
    <SettingsDisclosure icon={<Activity />} title="播放效果" description="设置播放页的动效和背景" className="playback-effect-settings">
      <EffectChoices title="动效" options={coverOptions} value={cover} onChange={setCoverEffect} />
      <EffectChoices title="背景" options={backgroundOptions} value={background} onChange={setBackgroundEffect} />
    </SettingsDisclosure>
  )
}
