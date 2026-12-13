import {readFileSync} from 'node:fs'
import {mkdir, writeFile, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {buildProject} from '../../packages/plugin-tools/dist/project.mjs'
import {buildDesktopV4, createDesktopTrust} from '../plugins/catalog.mjs'
import {generateKeys} from '../plugins/native-acceptance/source.mjs'
import {entries, scenarios} from '../../tests/fixtures/ui-plugin/content.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const write = (file, obj) => writeFile(file, JSON.stringify(obj))
const cover = readFileSync(new URL('../../src-tauri/icons/32x32.png', import.meta.url))
const count = 3000
const data = entries(count).map(({sourceEntryId, title, artist}) => ({sourceEntryId, title, artists: [artist], playback: {kind: 'match', title, artists: [artist]}}))
const digest = hash(JSON.stringify(data.map(row => row.sourceEntryId)))
const web = `
import {view} from '@bilimusic/plugin-sdk/view'
async function start(){
 const {initialState}=await view.getContext()
 const rows=await view.request('rows',null)
 const main=document.querySelector('main')
 const image=await view.resolveArtwork(rows[0].artwork)
 for(const row of rows){
  const el=document.createElement('button')
  el.textContent=row.title+' · '+row.artists.join(' ')
  const img=document.createElement('img')
  img.width=img.height=32
  img.src=image
  el.prepend(img)
  el.addEventListener('click',()=>view.request('report',{key:row.sourceEntryId,nonce:initialState.nonce}))
  main.append(el)
 }
 await main.querySelector('img').decode()
 requestAnimationFrame(()=>requestAnimationFrame(()=>{
  const first=main.firstChild,box=first.getBoundingClientRect()
  if(document.elementFromPoint(box.x+6,box.y+6)?.closest('button')===first)first.click()
 }))
}
start()`
const common = `
const wait=()=>new Promise(done=>setTimeout(done,${scenarios.responseMs}))
const rows=${JSON.stringify(data)}
let ref
async function open(sdk,id,state) {
 if(!ref){
  ref=await sdk.views.createArtwork({bytes:new Uint8Array(${JSON.stringify([...cover])}),mime:'image/png'})
  for(const row of rows)row.artwork=ref
 }
 return sdk.views.open(id,state)
}
`
const legacy =
  common +
  `
export function activate(sdk){
 let last
 sdk.commands.bind('open',args=>{last=null;return open(sdk,'page',args)})
 sdk.commands.bind('read',()=>last)
 sdk.views.handle('page',{async rows(){await wait();return rows.slice(0,40)}, report(value){last=value;return true}})
}`
const library =
  common +
  `
const ids=rows.map(r=>r.sourceEntryId)
export function activate(sdk){
 sdk.commands.bind('direct',()=>open(sdk,'library',{directory:'fixture'}))
 sdk.commands.bind('standard',()=>open(sdk,'board'))
 sdk.views.handle('board',{})
 sdk.extensions.provide({id:'library',version:1,contract:'bilimusic.content.browse'},async ({input})=>{
  const start=input.orderOffset??0
  const base={directory:'fixture',listRevision:'fixture',reread:true,total:rows.length}
  if(input.entries)return {...base,items:input.entries.map(id=>rows[ids.indexOf(id)])}
  if(input.orderOffset===undefined)await wait()
  const pos=Number(input.cursor??0)
  const items=input.orderOffset!==undefined?[]:rows.slice(pos,pos+40)
  return {...base,items,...(!pos?{order:{offset:start,digest:'${digest}',ids:ids.slice(start,start+200)}}:{}),...(items.length&&pos+40<rows.length?{next:String(pos+40)}:{})}
 })
}`
async function pack(root, modern) {
  const name = modern ? 'library' : 'html'
  const project = join(root, name)
  const id = 'fixture.' + name
  const platforms = ['macos', 'linux', 'windows']
  const permissions = modern
    ? [
        {name: 'views.open', scope: {renderers: ['standard']}},
        {name: 'player.control', scope: {actions: ['play']}},
        {name: 'catalog.search', scope: {providers: ['bilibili'], kinds: ['video']}},
        {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}
      ]
    : [{name: 'views.open'}]
  const minWebView = modern ? undefined : Object.fromEntries(platforms.map(p => [p, '1']))
  const commands = (modern ? ['direct', 'standard'] : ['open', 'read']).map(id => ({id, title: id, placements: ['plugin.tools']}))
  const contributes = modern
    ? {commands, providers: [{id: 'library', contract: 'bilimusic.content.browse', version: 1, title: 'Library'}], views: [{id: 'board', title: 'Library', presentation: 'page', renderer: 'standard', registration: 'board', components: ['TrackList'], uiEntry: 'code/board.js'}]}
    : {commands, views: [{id: 'page', title: 'Library', entry: 'views/index.html', presentation: 'page'}]}
  const version = '1.0.0'
  const fields = {version, format: 'bmplugin/1', hostApiVersion: modern ? 2 : 1, platforms, minAppVersion: modern ? '0.6.0' : '0.4.8', minWebView, permissions}
  await mkdir(join(project, 'code'), {recursive: true})
  await write(join(project, 'manifest.json'), {id, ...fields, entry: 'code/main.js', contributes})
  await writeFile(join(project, 'code/main.mjs'), modern ? library : legacy)
  if (modern) await writeFile(join(project, 'code/board.mjs'), "import {defineView,element} from '@bilimusic/plugin-ui';export default defineView(root=>{root.append(element('TrackList',{snapshot:'fixture'}))})")
  else {
    await mkdir(join(project, 'views'))
    await writeFile(join(project, 'views/index.html'), '<!doctype html><html lang="zh"><meta charset="utf-8"><title>Library</title><main></main><script type="module" src="main.js"></script></html>')
    await writeFile(join(project, 'views/main.mjs'), web)
  }
  const {bytes} = await buildProject(project, {write: false})
  const dir = join(root, 'packages', id)
  await mkdir(dir, {recursive: true})
  await write(join(dir, 'plugin.json'), {id, author: 'fixture', name, description: '离线性能验收', category: 'tool', keywords: [], releases: [{...fields, changelog: ['本地数据']}]})
  await writeFile(join(dir, version + '.bmplugin'), bytes)
  return hash(bytes)
}
export async function registry(out) {
  const keydir = join(out, 'keys')
  await mkdir(keydir, {mode: 0o700})
  try {
    const keys = await generateKeys(keydir)
    const trust = join(out, 'trust.json')
    const now = Math.floor(Date.now() / 1000)
    await createDesktopTrust({output: trust, recoveryPrivateKey: keys.root.privatePath, publicKey: keys.old.publicPath, epoch: 1, notBefore: now - 60, expiresAt: now + 86400})
    const source = join(out, 'registry')
    await mkdir(join(source, 'authors'), {recursive: true})
    await write(join(source, 'registry.json'), {schemaVersion: 1, revoked: []})
    await write(join(source, 'authors/fixture.json'), {id: 'fixture', name: 'Bench', description: '离线验收'})
    const html = await pack(source, false)
    const library = await pack(source, true)
    await buildDesktopV4({source, output: join(out, 'catalog'), trust, recoveryPublicKey: keys.root.publicPath, privateKey: keys.old.privatePath, revision: 1, expiresAt: now + 72000, firstRelease: true})
    return {html, library, cover: hash(cover), publicKey: keys.root.raw, count, digest, responseMs: scenarios.responseMs}
  } finally {
    await rm(keydir, {recursive: true, force: true})
  }
}
