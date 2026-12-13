import {RangeControl} from '../../shared/RangeControl'
import {isMobile} from '../../services/platform'
import {DockMuteButton} from './DockMuteButton'
import {usePlayerStore} from './playerStore'
import {useVolumeWheel} from './useVolumeWheel'

export function DockVolume() {
  const volume = usePlayerStore(state => state.volume)
  const setVolume = usePlayerStore(state => state.setVolume)
  const volumeWheel = useVolumeWheel()
  const wheelRef = isMobile ? undefined : volumeWheel
  return (
    <>
      <DockMuteButton buttonRef={wheelRef} />
      <RangeControl ref={wheelRef} data-playback-space-range aria-label="音量" min="0" max="1" step="0.01" value={volume} onChange={event => setVolume(Number(event.target.value))} />
    </>
  )
}
