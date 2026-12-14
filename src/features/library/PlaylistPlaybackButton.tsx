import {Play} from '../../shared/icons'

export function PlaylistPlaybackButton({continuing, disabled, onPlay}: {readonly continuing: boolean; readonly disabled: boolean; readonly onPlay: () => void}) {
  const label = continuing ? '继续聆听' : '播放全部'
  return (
    <button type="button" className="collection-primary playlist-playback-button primary-action" aria-label={label} title={label} disabled={disabled} onClick={onPlay}>
      <Play size={16} fill="currentColor" />
      <span>{label}</span>
    </button>
  )
}
