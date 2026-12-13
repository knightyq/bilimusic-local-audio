import {Hosted, setup} from './standard-host.jsx'
import {ResourceIcon} from '../../../src/shared/icons'
import {useState} from 'react'
import {Artwork} from '../../../src/shared/Artwork'
import {artworkQueue} from '../../../src/shared/artworkQueue'
import {createRoot} from 'react-dom/client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {LibraryView} from '../../../src/features/library/LibraryView'
import {VideoPartsList} from '../../../src/features/library/VideoPartsList'
import {LinkedFolderView} from '../../../src/features/library/LinkedFolderView'
import {DownloadsView} from '../../../src/features/downloads/DownloadsView'
import {FloatingLyricsSettings} from '../../../src/features/settings/FloatingLyricsSettings'
import {LargePlaylist} from '../../../src/large-screen/Library'
import {linkedFolderKey} from '../../../src/services/linkedFolders'
import {accountQueryKey} from '../../../src/services/queryKeys'
import {installOverlayBack} from '../../../src/shared/overlayStack'
import {ViewportProvider} from '../../../src/shared/ViewportProvider'
import {ActionMenu} from '../../../src/shared/ActionMenu'
import {extensionAppearance} from '../../../src/features/plugins/theme'

const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false}}})
const records = Array.from({length: 80}, (_, i) => ({
  id: 'row-' + i,
  title: ['一路向北', '晴天', '夜曲', '稻香'][i % 4] + ' · ' + (i + 1),
  artist: '周杰伦',
  durationSeconds: 190,
  partCount: 1,
  source: {provider: 'bilibili', bvid: 'BV' + String(i).padStart(10, '0'), cid: i + 1, page: 1}
}))
const saved = {name: '通勤歌单', id: 'local', trackCount: records.length}
const favorite = {...saved, id: 'system:favorites', name: '我喜欢', isSystem: true}
const linked = {...saved, name: '关联收藏夹', id: 'linked:42', biliFolderId: 42}
const videos = records.map(({title, source}) => ({title, bvid: source.bvid, cover: '', duration: 190}))
for (const playlist of [saved, favorite]) {
  client.setQueryData(accountQueryKey('library', 'saved', playlist.id), records)
  client.setQueryData(accountQueryKey('library', playlist.id), records)
}
client.setQueryData(accountQueryKey('library', 'recent', undefined), records)
client.setQueryData(linkedFolderKey(42), {folderId: 42, name: linked.name, refreshedAt: Math.floor(Date.now() / 1000), videos})
client.setQueryData(
  accountQueryKey('downloads'),
  records.map(track => ({id: track.id, trackId: track.id, track, targetPath: '/Music/' + track.title + '.m4a', status: 'completed', receivedBytes: 1000}))
)
function Covers() {
  const [source, setSource] = useState(() => cover('first'))
  window.swap = () => setSource(cover('next'))
  window.revoke = () => source.owner.abort()
  window.cost = () => artworkQueue.stats().bytes
  return (
    <div className="extension-explore-card">
      <div className="explore-card-mark" style={{width: 80, height: 80}}>
        <Artwork resource={source} />
      </div>
    </div>
  )
}
function cover(revision) {
  const owner = new AbortController()
  return {
    plugin: 'fixture',
    instance: 'user1',
    identity: 'row',
    revision,
    owner,
    signal: owner.signal,
    size: 'thumbnail',
    check() {},
    read: async () => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 80
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = revision === 'first' ? '#17A2B8' : '#D66A35'
      ctx.fillRect(0, 0, 80, 80)
      if (revision === 'next')
        await new Promise(resolve => {
          window.finishSwap = resolve
        })
      return new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
    }
  }
}
function Marks() {
  const icon = {kind: 'plugin', id: 'mark'}
  return (
    <div className="library-list-toolbar">
      {['M4 20V11H7V20ZM10 20V4H13V20ZM16 20V8H19V20Z', 'M6 3L21 12L6 21Z'].map((path, i) => {
        const owner = {digest: 'v' + i, manifest: {id: 'fixture.' + i, contributes: {icons: [{id: 'mark', entry: 'icons/list.json', name: 'chart'}]}}, iconDocuments: {'icons/list.json': {format: 'vector-v1', icons: {chart: [path]}}}}
        return (
          <button key={path} className="ui-btn" style={{color: 'var(--cyan)'}}>
            <ResourceIcon owner={owner} icon={icon} size={26} />
            {i ? '播放' : '音乐榜'}
          </button>
        )
      })}
    </div>
  )
}
function Screen({name}) {
  switch (name) {
    case 'standard':
      return <Hosted />
    case 'covers':
      return <Covers />
    case 'icons':
      return <Marks />
    case 'playlist':
      return <LibraryView playlist={saved} />
    case 'liked':
      return <LibraryView playlist={favorite} />
    case 'history':
      return <LibraryView recent />
    case 'linked':
      return <LinkedFolderView playlist={linked} onUnlink={() => {}} />
    case 'downloads':
      return <DownloadsView />
    case 'large':
      return <LargePlaylist playlist={saved} onMore={() => {}} navigate={() => {}} />
    case 'lyrics':
      return (
        <div className="settings-page">
          <FloatingLyricsSettings />
        </div>
      )
    case 'context':
      return (
        <ActionMenu label="操作" contextPosition={{left: innerWidth - 3, top: innerHeight - 3}}>
          {close => <button onClick={close}>关闭菜单</button>}
        </ActionMenu>
      )
    default:
      return <VideoPartsList stickyToolbar videoCollection={name === 'collection'} tracks={records} />
  }
}
installOverlayBack()
const name = new URLSearchParams(location.search).get('view')
if (name === 'standard') setup()
const root = document.getElementById('root')
window.fixtureDownloads = client.getQueryData(accountQueryKey('downloads'))
window.appearance = () => extensionAppearance(document.documentElement)
createRoot(root).render(
  <QueryClientProvider client={client}>
    <ViewportProvider>
      <main className={name === 'large' ? 'large-main' : 'stage-scroll'} data-scroll-root>
        <Screen name={name} />
      </main>
    </ViewportProvider>
  </QueryClientProvider>
)
