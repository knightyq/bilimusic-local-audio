import {PluginError} from '@bilimusic/plugin-sdk'
import {coverThumbnailUrl} from './daily.mjs'

function row(song) {
  const artists = song.artists.slice(0, 48).map(name => name.slice(0, 200))
  const credit = song.artists.join(' / ')
  const cover = coverThumbnailUrl(song.cover)
  const info = {title: song.title, artists, ...(song.album && {album: song.album}), ...(song.durationMs && {durationMs: song.durationMs})}
  const bound = song.bvid && /^BV[a-zA-Z0-9]{10}$/.test(song.bvid)
  const playback = bound ? {kind: 'source', source: {provider: 'bilibili', videoId: song.bvid, ...(song.cid && {partId: String(song.cid)})}} : {kind: 'match', ...info}
  return {...info, sourceEntryId: song.id, ...(credit && credit.length <= 8192 && {artistCredit: credit}), ...(cover && {artworkUrls: [cover]}), playback}
}

export function dailyDirectory(sdk, {sources, load, release, connect, manage}) {
  const snapshots = new Map()
  let generation = 0
  let revision = 0
  function remember(songs) {
    const key = 'daily-' + ++revision
    snapshots.set(key, songs.map(row))
    while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value)
    return key
  }
  sdk.extensions.provide({id: 'songs', contract: 'bilimusic.content.browse', version: 1}, ({input}) => {
    const {directory, listRevision, cursor, limit = 200} = input
    const rows = snapshots.get(directory)
    if (!rows || (listRevision && listRevision !== directory)) throw new PluginError('stale_context', '推荐列表已更新')
    const start = Number(cursor ?? 0)
    const end = start + limit
    return {directory, listRevision: directory, reread: false, total: rows.length, items: rows.slice(start, end), ...(end < rows.length && {next: String(end)})}
  })
  async function model(force = false, confirm = false) {
    const token = ++generation
    const check = () => {
      if (token !== generation) throw new PluginError('stale_context', '推荐列表已更新')
    }
    const choices = await sources()
    check()
    const account = choices.find(item => item.preferred) ?? choices[0]
    if (!account || account.state !== 'connected') return {connect: true}
    const temporary = {}
    try {
      const snapshot = await load(temporary, account.ref, force, confirm)
      check()
      return {label: account.label || '网易云音乐', day: snapshot.day, status: snapshot.status, ...(snapshot.items.length && {directory: remember(snapshot.items)})}
    } finally {
      release(temporary)
    }
  }
  sdk.views.handle('recommendations', {
    async connect() {
      await connect()
      return model()
    },
    async refresh() {
      return model(true)
    },
    async confirm() {
      return model(true, true)
    },
    async manage() {
      await manage()
      return null
    }
  })
  return {
    async open() {
      const {protocols} = await sdk.host.getInfo()
      if (!protocols?.['standard-ui'] || !protocols['player.queue-entries']) return manage()
      return sdk.views.open('recommendations', await model())
    },
    async play(songs, id, signal) {
      if (!songs?.length) return 0
      const sourceEntryId = id ?? songs[0].id
      if (!songs.some(song => song.id === sourceEntryId)) return 0
      await sdk.player.playList({snapshot: remember(songs), sourceEntryId}, {signal})
      return songs.length
    }
  }
}
