import {build} from 'esbuild'
const stubs = {
  '@tauri-apps/api/core': 'export const invoke = async (...args) => globalThis.extensionPlayerFixture.invoke(...args)',
  '@tauri-apps/plugin-dialog': 'export const ask = () => false',
  '../../services/accountScope': 'export const accountEpoch = () => 0',
  '../../services/desktopApi': `
    export const toTrackInput = track => track
    export const fromStoredTrack = track => track
    export const lyricMatchVersion = async () => 'first'
    export const getVideoParts = () => Promise.resolve(globalThis.extensionPlayerFixture.detail ?? null)
    export const loadRecognitionUploaderAffinities = async () => globalThis.extensionPlayerFixture.uploaderAffinities
    export const searchLyrics = () => null
    export const searchMetadataCatalog = () => null
  `,
  '../player/playerStore': `
    export const usePlayerStore = {getState: () => globalThis.extensionPlayerFixture.player}
    export const entryPlayer=new Proxy({},{get:(_,key)=>{const engine=globalThis.extensionPlayerFixture.engine; const v=engine[key];return typeof v==='function'?v.bind(engine):v}}); export const playbackRates = []
    export const adoptSeasonQueue = () => null
    export const logicalPlaybackIdentity = () => null
    export const playbackIntent = () => null
    export const seasonPlaybackQueue = () => null
    export const updatePlaybackQueue = (previous, tracks) => {
      globalThis.extensionPlayerFixture.player.queue = tracks
      return true
    }
  `,
  '../../services/playlistImport': `
    export const findImportCandidates = (...args) => globalThis.extensionPlayerFixture.findImportCandidates(...args)
    export const searchReplacementVideos = () => []
  `,
  '../../services/mediaSources': 'export const getSeason = () => null; export const seasonTracks = () => []',
  '../../services/playbackChapters': 'export const listOfficialChapters = () => []; export const readSavedChapters = () => null; export const writeSavedChapters = () => null'
}

export async function buildPlayerFixture() {
  const {outputFiles} = await build({
    stdin: {
      contents:
        "export * from './src/features/plugins/entryHandlers'; export * from './src/features/player/entryPlayer'; export * from './src/features/plugins/content'; export * from './src/features/plugins/contentProviders'; export {musicHandlers, playerSnapshot} from './src/features/plugins/music'; export {PluginSession} from './src/features/plugins/context'; export {rememberExternalSongs, issueEnrichment} from './src/features/plugins/externalEvidence'; export {applicationRoutes} from './src/features/plugins/serviceRoutes'; export {chooseImportMatch} from './src/services/playlistImportModel'",
      resolveDir: process.cwd()
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    plugins: [
      {
        name: 'extension-player-test',
        setup(plugin) {
          plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
          plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
        }
      }
    ]
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}
