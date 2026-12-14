import {Play} from '../../shared/icons'
import {usePlayerStore} from '../player/playerStore'
import {playlistReference} from './playlistPlayback'

export function PlaylistPlaybackButton({playlistId, continuing, disabled, onPlay}: {readonly playlistId: string; readonly continuing: boolean; readonly disabled: boolean; readonly onPlay: () => void}) {
  const collectionRef = playlistReference(playlistId)
  const playlistStatus = (state: ReturnType<typeof usePlayerStore.getState>) => (state.current && state.queueSource?.collectionRef === collectionRef ? state.status : undefined)
  const status = usePlayerStore(playlistStatus)
  if (status === 'playing' || status === 'buffering' || status === 'resolving') return null

  const paused = status === 'paused'
  const label = paused || continuing ? '继续聆听' : '播放全部'
  const play = () => {
    const player = usePlayerStore.getState()
    if (playlistStatus(player) !== status) return
    if (paused) void player.toggle()
    else onPlay()
  }
  return (
    <button type="button" className="collection-primary playlist-playback-button primary-action" aria-label={label} title={label} disabled={!paused && disabled} onClick={play}>
      <Play size={16} fill="currentColor" />
      <span>{label}</span>
    </button>
  )
}
