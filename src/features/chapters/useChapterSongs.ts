import {useQuery, useQueryClient} from '@tanstack/react-query'
import {useEffect} from 'react'
import {commands, type ChapterSong, type SongSnapshot} from '../../services/bindings.gen'
import {accountEpoch} from '../../services/accountScope'
import {accountKeyAt} from '../../services/queryKeys'
import {savedChaptersQuery, type SavedChapterSnapshot} from '../../services/playbackChapters'
import {usePlayerStore} from '../player/playerStore'
import {isTauri} from '@tauri-apps/api/core'

export function useChapterSongs(enabled: boolean) {
  const current = usePlayerStore(s => s.current)
  const bvid = current?.source.bvid ?? '',
    cid = current?.source.cid ?? 0
  const epoch = accountEpoch()
  const client = useQueryClient()
  const key = accountKeyAt(epoch, 'chapter-songs', bvid, cid)
  const query = useQuery({queryKey: key, queryFn: () => commands.getChapterSongs(bvid, cid), enabled: enabled && isTauri() && !!bvid && cid > 0, networkMode: 'always', retry: false, staleTime: 30000})
  useEffect(() => {
    if (!enabled) return
    const refresh = () => void client.invalidateQueries({queryKey: accountKeyAt(epoch, 'chapter-songs', bvid, cid)})
    window.addEventListener('bilimusic-library-synced', refresh)
    return () => window.removeEventListener('bilimusic-library-synced', refresh)
  }, [epoch, enabled, bvid, cid, client])
  async function save(base: SongSnapshot, songs: ChapterSong[], valid: () => boolean) {
    const directory = client.getQueryData<SavedChapterSnapshot>(accountKeyAt(epoch, savedChaptersQuery, bvid, cid))
    if (epoch !== accountEpoch() || !valid() || (directory && directory.revision !== base.chapterRevision)) throw new Error('播放或章节已变化，请重新打开编辑')
    const result = await commands.saveChapterSongs(bvid, cid, base.session, base.revision, base.chapterRevision, songs)
    if (epoch !== accountEpoch()) return
    client.setQueryData<SongSnapshot>(key, old => (old?.revision === base.revision ? result : old))
    void client.invalidateQueries({queryKey: key})
    window.dispatchEvent(new Event('bilimusic-data-changed'))
  }
  return {query, save}
}
