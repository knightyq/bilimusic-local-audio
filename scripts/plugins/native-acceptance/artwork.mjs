import {readFile, writeFile, mkdir, copyFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildProject} from '../../../packages/plugin-tools/dist/project.mjs'
import {PLUGIN_PLATFORMS} from '../../../packages/plugin-sdk/contract.mjs'

export const artworkId = 'native-qa.artwork'

export async function addArtworkFixture(registry, project) {
  const {format, minAppVersion, version} = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'))
  const platforms = PLUGIN_PLATFORMS
  const permissions = [{name: 'views.open'}, {name: 'http.request', scope: {allow: [{origin: 'https://i0.hdslb.com', pathPrefix: '/bfs/native-qa/', methods: ['GET']}]}}]
  const manifest = {
    format,
    version,
    minAppVersion,
    platforms,
    permissions,
    hostApiVersion: 1,
    id: artworkId,
    entry: 'code/main.js',
    contributes: {
      commands: ['open', 'read'].map(id => ({id, title: id, placements: ['plugin.tools']})),
      views: [{id: 'artwork', title: '封面回归', entry: 'views/index.html', presentation: 'page'}]
    }
  }
  const destination = join(registry, 'packages', artworkId)
  await mkdir(destination, {recursive: true})
  await writeFile(join(project, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(project, 'code/main.mjs'),
    `
export function activate(sdk) {
  let report
  sdk.commands.bind('open', input => { report = null; return sdk.views.open('artwork', input) })
  sdk.commands.bind('read', () => report)
  sdk.views.handle('artwork', {
    image(name) {
      return sdk.views.referenceArtwork({url: 'https://i0.hdslb.com/bfs/' + (name === 'denied' ? 'foreign' : 'native-qa') + '/' + name + '.jpg'})
    },
    ping() { return true },
    report(data) { report = data; return true }
  })
}`
  )
  await writeFile(
    join(project, 'views/index.html'),
    `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>封面回归</title>
<link rel="stylesheet" href="style.css">
<header><button id="ping">测试交互</button><output id="status"></output></header><main></main><script type="module" src="main.js"></script></html>`
  )
  await writeFile(
    join(project, 'views/style.css'),
    `
body { background: var(--background); color: var(--text); font: 15px system-ui; margin: 0 }
header { position: sticky; top: 0; padding: 18px; background: var(--surface); z-index: 1 }
section { display: flex; align-items: center; height: 88px; border-bottom: 1px solid var(--line); padding: 0 28px }
.cover { display: block; width: 70px; height: 55px; background: var(--line); margin-right: 16px; overflow: hidden }
img { width: 100%; height: 100%; object-fit: cover }
`
  )
  await copyFile(fileURLToPath(new URL('./artwork-page.mjs', import.meta.url)), join(project, 'views/main.mjs'))
  const {bytes} = await buildProject(project, {write: false})
  await writeFile(join(destination, version + '.bmplugin'), bytes)
  await writeFile(
    join(destination, 'plugin.json'),
    JSON.stringify({
      id: artworkId,
      author: 'native-qa',
      name: '封面回归',
      description: '验证长列表的加载、释放与隔离',
      category: 'tool',
      keywords: [],
      releases: [{format, version, minAppVersion, platforms, permissions, hostApiVersion: 1, changelog: ['本机验收。']}]
    })
  )
}

export async function addArtworkTransport(source) {
  const native = join(source, 'src-tauri/src/interface')
  const files = {
    artwork: join(native, 'plugin_artwork.rs'),
    pages: join(native, 'plugin_pages.rs'),
    io: join(native, 'plugin_io.rs'),
    lib: join(source, 'src-tauri/src/lib.rs')
  }
  await Promise.all([
    modify(
      files.artwork,
      input =>
        input +
        `
impl ArtworkBroker {
    pub(super) fn fixture_usage(&self) -> (usize, usize, usize) {
        let usage = self.usage.lock().unwrap();
        (usage.total, usage.by_view.len(), 8 - self.fetching.available_permits())
    }
}
`
    ),
    modify(
      files.pages,
      input =>
        input +
        `
#[tauri::command]
pub fn fixture_artwork_state(host: State<'_, PluginHost>) -> (usize, usize, usize, usize) {
    let (bytes, views, fetching) = host.pages.artwork.fixture_usage();
    (bytes, views, fetching, host.pages.scopes.lock().unwrap().len())
}
`
    ),
    modify(files.lib, input => input.replace('            interface::plugin_pages::extension_open_view,', '            interface::plugin_pages::extension_open_view,\n            interface::plugin_pages::fixture_artwork_state,')),
    modify(files.io, input => {
      const start = input.indexOf('pub(super) async fn fetch_artwork(')
      const position = input.indexOf('    let client = protected_client(&url).await.ok()?;', start)
      if (start < 0 || position < 0) throw Error('Native artwork fetch moved')
      return (
        input.slice(0, position) +
        `
    // Local QA transport, used only in the copied test application after URL policy validation.
    let fixture_prefix = match url.host_str() {
        Some("i0.hdslb.com") => Some("/bfs/native-qa/"),
        Some("p1.music.126.net") => Some("/native-qa/"),
        _ => None,
    };
    if let Some(image) = fixture_prefix.and_then(|prefix| url.path().strip_prefix(prefix)) {
        let image = image.split('@').next()?;
        let local = format!("{}/__qa/art/{}", option_env!("TAURI_BILIMUSIC_PLUGIN_QA_ORIGIN")?, image);
        let mut response = Client::new().get(local).send().await.ok()?;
        if !response.status().is_success() { return None; }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > ARTWORK_BODY_LIMIT { return None; }
            bytes.extend_from_slice(&chunk);
        }
        return Some(bytes);
    }
` +
        input.slice(position)
      )
    })
  ])
}

async function modify(path, change) {
  await writeFile(path, change(await readFile(path, 'utf8')))
}

export function artworkResponses() {
  let slowStarted = 0
  let fastStarted = 0
  let cancelled = 0
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nO3NMQ0AAAgDsCnBNRdmUcFB0qR/U9OnIhAIBAKBQCAQCL4EC4qtOEzjFFUfAAAAAElFTkSuQmCC', 'base64')
  return {
    report: () => ({slowStarted, fastStarted, cancelled}),
    serve(path, response) {
      const deliver = () => response.writeHead(200, {'content-type': 'image/png', 'content-length': png.length}).end(png)
      if (path === '/__qa/art/fast.jpg') {
        fastStarted++
        return deliver()
      }
      if (!/^\/__qa\/art\/slow-[a-z\d-]+\.jpg$/.test(path)) return response.writeHead(404).end()
      slowStarted++
      const delay = setTimeout(deliver, 1600)
      response.on('close', () => {
        clearTimeout(delay)
        if (!response.writableEnded) cancelled++
      })
    }
  }
}
