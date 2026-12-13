import {useState} from 'react'
import {createRoot} from 'react-dom/client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {installWindowShortcuts} from '../../../src/app/windowShortcuts'
import {installMobileKeyboard} from '../../../src/shared/mobileKeyboard'
import {installOverlayBack} from '../../../src/shared/overlayStack'
import {ViewportProvider} from '../../../src/shared/ViewportProvider'
import {accountQueryKey} from '../../../src/services/queryKeys'
import {PlaylistPicker} from '../../../src/features/library/PlaylistPicker'
import {SearchHistoryStrip} from '../../../src/features/search/SearchHistoryStrip'

const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity}}})
const history = Array.from({length: 30}, (_, i) => '搜索记录 ' + (i + 1))
const selection = {items: [{kind: 'track', track: {id: 'a', title: '遇见', source: {provider: 'bilibili'}, partCount: 1}}]}
client.setQueryData(
  accountQueryKey('playlists'),
  history.map((_, i) => ({id: String(i), name: '歌单 ' + (i + 1), trackCount: i}))
)
function Preview() {
  const [open, setOpen] = useState(false)
  return (
    <QueryClientProvider client={client}>
      <ViewportProvider>
        <SearchHistoryStrip history={history} onSearch={() => {}} onClear={async () => {}} clearing={false} />
        <button className="ui-btn" onClick={() => setOpen(true)}>
          收藏
        </button>
        {open && <PlaylistPicker selection={selection} onClose={() => setOpen(false)} />}
      </ViewportProvider>
    </QueryClientProvider>
  )
}
installMobileKeyboard()
installOverlayBack()
installWindowShortcuts()
createRoot(document.getElementById('root')).render(<Preview />)
