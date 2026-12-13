import {entryPlayer} from '/src/features/player/playerStore'
import {useStandardPages} from '/src/features/plugins/standardPages'
import {contentProviders, useDesktopExtensions} from '/src/features/plugins/host'
import {chooseImportMatch} from '/src/services/playlistImportModel'
export function clear() {
  for (const page of useStandardPages.getState().pages) page.destroy()
  contentProviders.clear()
  contentProviders.reconcile(useDesktopExtensions.getState().extensions)
  entryPlayer.reset()
  if (useStandardPages.getState().pages.length) throw Error('Retained page')
}
export function attach() {
  const audio = new Audio()
  audio.muted = true
  const ports = entryPlayer.ports
  let action
  const confirm = contentProviders.actions.play
  contentProviders.actions.play = (session, snapshot, id, title) => {
    action.accepted = performance.now()
    return confirm(session, snapshot, id, title)
  }
  ports.ahead = () => false
  ports.resolve = async (q, row) => {
    if (q.entries.length !== 3000 || row.sourceEntryId !== 'item-1') throw Error('Queue position ' + row.sourceEntryId + ' of ' + q.entries.length)
    const song = row.content.playback
    action.resolve = performance.now()
    await new Promise(resolve => setTimeout(resolve, 50))
    const title = song.artists[0] + '《' + song.title + '》'
    const source = {bvid: 'BV0000000001', cid: 147149, page: 1}
    const choice = chooseImportMatch(song, [{track: {id: 'fixture', title, artist: song.artists[0], durationSeconds: 25, source}, evidence: {...source, title, detailsVerified: true, partCount: 1, durationSeconds: 25, playCount: 10000}}])
    if (!choice) throw Error('No local match')
    action.resolved = performance.now()
    return choice
  }
  ports.stopped = e => action?.reject(e ?? Error('stopped'))
  ports.play = async () => {
    audio.src = '/bench.wav?i=' + action.index
    await audio.play()
    if (audio.paused) throw Error('Player did not start')
    action.playing = performance.now()
    audio.pause()
    action.done()
  }
  return async (button, index, start) => {
    const completion = Promise.withResolvers()
    action = {index, done: completion.resolve, reject: completion.reject}
    const click = performance.now()
    button.click()
    const timer = setTimeout(() => action.reject(Error('Playback timeout')), 8000)
    try {
      await completion.promise
    } finally {
      clearTimeout(timer)
    }
    return {ready: action.accepted - start, click: click - start, resolve: action.resolve - click, resolved: action.resolved - click, play: action.playing - click}
  }
}
