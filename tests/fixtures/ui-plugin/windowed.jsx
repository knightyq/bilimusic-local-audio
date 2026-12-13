import {useState} from 'react'
import {createRoot} from 'react-dom/client'
import {WindowedRows} from '../../../src/shared/WindowedRows'
const identity = item => item.id
const rows = Array.from({length: 3000}, (_, index) => ({id: 'row-' + index, title: '歌曲 ' + (index + 1), height: 64}))
const changes = []
function report(start, end) {
  changes.push([start, end])
}
function List() {
  const [items, setItems] = useState(rows)
  window.list = {changes, reverse: () => setItems(previous => previous.slice().reverse()), update: (id, changes) => setItems(all => all.map(row => (row.id === id ? {...row, ...changes} : row)))}
  return (
    <div data-virtual-scroll="" style={{overflow: 'auto', height: '100vh'}}>
      <WindowedRows rows={items} identity={identity} onRange={report}>
        {(row, index, measure) => (
          <article {...measure} data-id={row.id} style={{height: row.height}}>
            <button type="button">{row.title}</button>
          </article>
        )}
      </WindowedRows>
    </div>
  )
}
createRoot(document.querySelector('main')).render(<List />)
