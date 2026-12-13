import {mockIPC} from '@tauri-apps/api/mocks'
import {defineView, element} from '@bilimusic/plugin-ui'
import {createContentRegistry} from '../../../src/features/plugins/contentProviders'
import {PluginSession} from '../../../src/features/plugins/context'
import {openStandard, useStandardPages, discardStandard} from '../../../src/features/plugins/standardPages'
import {StandardOutlet} from '../../../src/features/plugins/StandardView'
import {dismissEmbeddedView, useEmbeddedExtensionView} from '../../../src/features/plugins/embeddedView'

const names = ['歌手', '华语', '英语', '日语', '韩语', '其他']
const songs = ['天黑黑', '稻香', '日不落', '手牵手', '遇见', '晴天', '开始懂了', '一路向北']
const pages = new Map()
const provider = {id: 'browse', contract: 'bilimusic.content.browse', version: 1}
const manifest = {id: 'fixture.library', version: '1.0.0', hostApiVersion: 2, contributes: {providers: [provider], icons: [{id: 'field-6765-6e90', entry: 'icons/list.json', name: 'chart'}]}}
const grants = [{name: 'views.open', scope: {renderers: ['standard']}}, {name: 'extensions.provide', scope: {contracts: [provider.contract]}}, {name: 'catalog.search'}]
const owner = {manifest, grants, digest: 'fixture', iconDocuments: {'icons/list.json': {format: 'vector-v1', icons: {chart: ['M4 4H8V20H4Z']}}}}
const session = new PluginSession('user', manifest, grants)
const palette = ['#96674e', '#6b4541', '#455664', '#80717e', '#45645b', '#926449', '#394955', '#314455']
function art(i) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 100
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = palette[i]
  ctx.fillRect(0, 0, 100, 100)
  ctx.fillStyle = '#ffffff96'
  ctx.beginPath()
  ctx.arc(20 + i * 10, 40, 21, 0, 2 * Math.PI)
  ctx.fill()
  ctx.fillStyle = '#171928cb'
  ctx.beginPath()
  ctx.moveTo(0, 94)
  ctx.lineTo(24, 53 + i)
  ctx.lineTo(66, 78)
  ctx.lineTo(100, 47)
  ctx.lineTo(100, 100)
  ctx.lineTo(0, 100)
  ctx.fill()
  return canvas.toDataURL()
}
const covers = palette.map((_, i) => art(i))
const refs = covers.map(url => session.handle('artwork', url))
let calls = 0
const registry = createContentRegistry(
  async (_plugin, _kind, {method, input}) => {
    if (method !== 'browse') throw Error(method)
    calls++
    return {
      directory: input.directory,
      listRevision: 'v1',
      reread: false,
      total: 150,
      items: Array.from({length: 150}, (_, i) => ({
        sourceEntryId: 'track-' + i,
        ...(i === 0 && {subtitle: '# 来源\t名次\t榜期\n来源名称很长时也可以换行\t第 108 名\t2026-12-11\n来源 B\t第 2 名\t\n# 歌手热门歌曲\t名次\t\n平台甲\t第 1 名\t\n平台乙\t第 5 名\t\n平台丙\t第 3 名\t'}),
        ...(i === 2 && {subtitle: '# 来源\t名次\t榜期\n来源甲\t第 1 名\t2026-12-11\n来源乙\t第 20 名\t2026-12-11'}),
        ...(i === 1 && {subtitle: '普通文本 · 保留分隔符\n下一行'}),
        ...(i === 3 && {artistCredit: '全部署名 · 终曲演唱者'}),
        ...([48, 49, 50].includes(i) && {rank: 49}),
        title: songs[i % 8],
        artists: i % 8 === 3 ? Array.from({length: 48}, (_, j) => '歌手 ' + j) : ['孙燕姿', '周杰伦', '蔡依林', '孙燕姿', '孙燕姿', '周杰伦', '孙燕姿', '周杰伦'].slice(i % 8, (i % 8) + 1),
        artwork: refs[i % 8]
      }))
    }
  },
  () => 1
)
registry.reconcile([owner])
const openView = defineView((root, initial) => {
  const tabs = element('Tabs', {})
  const list = element('TrackList', {})
  const update = selected => {
    tabs.model = {items: names.map((label, i) => ({label, id: 'tab' + i})), selected, onChange: value => ({action: 'tab', payload: value})}
    list.model = {snapshot: selected, ranked: true, onPress: id => ({action: 'play', payload: id})}
  }
  update(initial ?? 'tab0')
  root.append(element('Stack', {}, tabs, list))
  return {update}
})
export function setup() {
  window.videoFixtures = covers.map((coverUrl, i) => ({title: songs[i] + ' · 现场版', bvid: 'BV123456789' + i, playCount: 137000, durationSeconds: 214, coverUrl, uploaderName: '现场音乐'}))
  mockIPC(async (cmd, args) => {
    if (cmd === 'extension_artwork') return (await fetch(args.input.source)).arrayBuffer()
    if (cmd !== 'extension_standard_view') throw Error(cmd)
    const {page, message} = args
    if (message.kind === 'dispatch') {
      if (message.action === 'tab') return message.payload
      window.lastSong = message.payload
      return null
    }
    if (message.kind === 'open') pages.set(page, await openView(page, message.value))
    const result = await pages.get(page)(message)
    if (message.kind === 'close') pages.delete(page)
    return result
  })
  const open = id => openStandard(session, {id, title: '音乐榜', renderer: 'standard', registration: id}, owner, registry)
  const direct = () => openStandard(session, {id: 'browse', title: '内容目录', directory: 'tab4', ranked: true}, owner, registry)
  window.views = {open, direct, back: () => dismissEmbeddedView(false), stop: () => discardStandard(session), stats: () => ({calls, pages: pages.size, entries: useStandardPages.getState().pages.length})}
  open('a')
}
export function Hosted() {
  const active = useEmbeddedExtensionView(store => store.current)
  return <StandardOutlet current={active?.view} />
}
