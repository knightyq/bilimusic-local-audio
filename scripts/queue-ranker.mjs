// Built into the host. This bundle runs only trusted, synchronous scoring code.
import {chooseImportMatch, confirmedImportLeader, importShortlist, importKeyword} from '../src/services/playlistImportModel'
import {toTrack} from '../src/services/collectionTrack'
import {songTextIdentity} from '../src/domain/songIdentity'
import {validateProtocolPayload} from '../packages/plugin-sdk/contract.mjs'
import {IMPORT_DETAIL_INTERVAL, IMPORT_SEARCH_INTERVAL, validImportBvid} from '../src/services/playlistImportPolicy'

function parts(detail, hit) {
  const {bvid, title: videoTitle, uploaderName} = detail
  return detail.parts
    .filter(p => Number.isSafeInteger(p.cid) && p.cid > 0)
    .map(p => ({
      track: toTrack(detail, p),
      evidence: {
        bvid,
        cid: p.cid,
        title: detail.parts.length > 1 ? p.title : videoTitle,
        videoTitle,
        partTitle: p.title,
        uploaderName,
        uploaderId: detail.uploaderId || hit.uploaderId,
        durationSeconds: p.durationSeconds,
        partCount: detail.parts.length,
        detailsVerified: true,
        description: hit.description,
        playCount: detail.playCount ?? hit.playCount,
        commentCount: detail.commentCount ?? hit.commentCount
      }
    }))
}
function ranking({op, entry, result, input, items, details, source, affinities = []}) {
  if (op === 'policy') return [IMPORT_SEARCH_INTERVAL, IMPORT_DETAIL_INTERVAL]
  if (op === 'entry') return validateProtocolPayload('ContentEntry', entry)
  if (op === 'resolver') {
    const value = validateProtocolPayload('ResolveResult', result)
    if (value.kind === 'candidates') return value.items[0]
    return value.kind === 'unavailable' ? null : value
  }
  if (op === 'direct') {
    const detail = details[0]
    const part = detail.parts.find(p => (source.partId ? String(p.cid) === source.partId : !source.part || source.part === p.page))
    if (part && part.cid > 0 && detail.bvid === source.videoId) return toTrack(detail, part)
    return null
  }
  return score(op, input, items, details, affinities)
}
function score(op, input, items, details, affinities) {
  const song = {...input, durationSeconds: input.durationMs == null ? undefined : input.durationMs / 1000}
  if (op === 'keywords') return [...new Set([importKeyword(song), importKeyword(song, true)])].filter(Boolean)
  const uploaderAffinities = new Map()
  for (const {uploaderName, uploaderId, musicPlays} of affinities) {
    if (musicPlays <= 0) continue
    if (uploaderId > 0) uploaderAffinities.set('id:' + uploaderId, musicPlays)
    if (uploaderName) uploaderAffinities.set('name:' + songTextIdentity(uploaderName), musicPlays)
  }
  const options = {uploaderAffinities}
  if (op === 'shortlist')
    return importShortlist(
      song,
      items.filter(item => validImportBvid(item.bvid)),
      options
    )
  if (op === 'choose') {
    const choices = details.flatMap(({detail, hit}) => parts(detail, hit))
    const best = chooseImportMatch(song, choices, options)
    return best ? {track: best.track, decisive: details.length === 1 && details[0].hit.decisive === true && confirmedImportLeader(song, best, options), popular: best.evidence.playCount >= 10000} : null
  }
  throw Error('Unsupported queue operation')
}
globalThis.queueRank = message => JSON.stringify(ranking(JSON.parse(message)) ?? null)
