import type {Ref} from 'react'
import {usePlayerStore} from './playerStore'
import {Volume2, VolumeX} from '../../shared/icons'

export function DockMuteButton({buttonRef}: Readonly<{buttonRef?: Ref<HTMLButtonElement>}>) {
  const muted = usePlayerStore(state => state.muted)
  const toggleMute = usePlayerStore(state => state.toggleMute)
  const label = muted ? '取消静音' : '静音'
  return (
    <button ref={buttonRef} type="button" className={`dock-mute-toggle${muted ? ' active' : ''}`} title={label} aria-label={label} aria-pressed={muted} onClick={() => toggleMute()}>
      {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
    </button>
  )
}
