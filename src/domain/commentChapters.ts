import type {BiliComment} from './comments'

export type CommentChapter = {startMs: number; title: string}
export type CommentChapterCandidate = CommentChapter & {author?: string}
export const MAX_COMMENT_CHAPTERS = 200
export const MAX_COMMENT_CHAPTER_TITLE = 160

const listPrefix = /^(?:[•·*+▶▷◆]\s*|[-–—]\s+|\d{1,3}[.．、)]\s*|[（(]\d{1,3}[）)]\s*)/u
const spacedNumberPrefix = /^\d{1,3}\s+/u
const spacedNumberDash = /^[-–—]\s*/u
// `^\d{1,3}\s+(?:[-–—]\s*)?` without nesting the whitespace quantifiers.
function stripSpacedNumberPrefix(text: string) {
  const number = spacedNumberPrefix.exec(text)
  if (!number) return text
  const rest = text.slice(number[0].length)
  const dash = spacedNumberDash.exec(rest)
  return dash ? rest.slice(dash[0].length) : rest
}
const timelineHeading = /^[【[]?\s*(?:时间[轴线表]|播放列表|曲目|曲目表|曲目清单|歌单|目录|章节)\s*(?:[:：]|[】\]]\s*[:：]?)/u
const personalBookmark = /^(?:自留\s*(?:看到|听到|进度)?|[记留存]个进度|(?:看到|听到)(?:这里|这儿))$/u
const timeFields = '[0-9]{1,5}:[0-5][0-9](?::[0-5][0-9])?'
const exactTime = new RegExp(`^${timeFields}(?:\\.([0-9]{1,3}))?$`)
const timeToken = new RegExp(`${timeFields}(?:\\.[0-9]{1,3})?(?![0-9]|[.:][0-9:.])`, 'gu')
const timeBrackets: Readonly<Record<string, string>> = {'[': ']', '［': '］', '【': '】', '〖': '〗', '(': ')', '（': '）'}
type TimeMark = {start: number; end: number; startMs: number}

function normalizeTime(text: string) {
  return text.replace(/[０-９：．]/gu, char => char.normalize('NFKC'))
}

const replyPrefix = /^回复\s*/u
const replyMention = /^@[^\s:：]+\s*[:：]\s*/u
// `^(?:回复\s*)?@[^\s:：]+\s*[:：]\s*` without nesting the optional whitespace.
function stripReplyMention(message: string) {
  const reply = replyPrefix.exec(message)
  const start = reply ? reply[0].length : 0
  const mention = replyMention.exec(message.slice(start))
  return mention ? message.slice(start + mention[0].length) : message
}

export function parseChapterTime(value: string): number | undefined {
  const text = normalizeTime(value.trim())
  const match = exactTime.exec(text)
  if (!match) return undefined
  const parts = text.split('.')[0].split(':')
  if (parts.length === 3 && Number(parts[1]) >= 60) return undefined
  return parts.reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000 + Number((match[1] ?? '').padEnd(3, '0'))
}

// Video editors export HH:MM:SS;FF. Without a frame rate, keep second precision.
function timestampEnd(text: string, offset: number, token: string) {
  const end = offset + token.length
  if (!/^\d+:\d\d:\d\d$/u.test(token)) return end
  return /^[;；][0-5]\d(?:\t+\S|\s+\d{1,3}[.．、)])/u.test(text.slice(end)) ? end + 3 : end
}

function timestampStart(text: string, offset: number) {
  const before = text[offset - 1] ?? ''
  if (!/[0-9.:/]/u.test(before)) return offset
  if (before !== '.') return undefined
  const ordinal = /(?:^|\s)(\d{1,3}\.)$/u.exec(text.slice(0, offset))
  return ordinal ? offset - ordinal[1].length : undefined
}

function timeMarks(line: string): TimeMark[] {
  const text = normalizeTime(line)
  const marks: TimeMark[] = []
  for (const match of text.matchAll(timeToken)) {
    const offset = match.index
    let start = timestampStart(text, offset)
    if (start === undefined) continue
    const startMs = parseChapterTime(match[0])
    if (startMs === undefined) continue
    let end = timestampEnd(text, offset, match[0])
    const close = timeBrackets[line[start - 1]]
    if (close && line[end] === close) {
      start--
      end++
    }
    const previous = marks[marks.length - 1]
    if (previous && startMs > previous.startMs && /^\s*[-–—~～至到]\s*$/u.test(line.slice(previous.end, start))) {
      previous.end = end
    } else marks.push({start, end, startMs})
  }
  return marks
}

const leadingChapterEdge = /^[\s:：|｜,，、;；\-–—]+/u
const trailingChapterEdge = /[\s:：|｜,，、;；]/u
function trimChapterEdges(text: string) {
  let end = text.length
  while (end > 0 && trailingChapterEdge.test(text[end - 1])) end--
  return text.slice(0, end).replace(leadingChapterEdge, '')
}

function cleanChapterTitle(raw: string, timeAtEnd: boolean) {
  const trimmed = raw
    .trim()
    .replace(/&#(?:0*39|x0*27);|&apos;/giu, "'")
    .replace(/&quot;/gu, '"')
    .replace(/&amp;/gu, '&')
  const text = trimmed.replace(listPrefix, '')
  return trimChapterEdges(timeAtEnd && text === trimmed ? stripSpacedNumberPrefix(text) : text)
    .replace(/^《([^《》]+)》$/u, '$1')
    .trim()
}

function titlesBeforeNumberedTimes(line: string, marks: readonly TimeMark[]) {
  if (marks.length < 2) return undefined
  // Some pinned tracklists start immediately after an introduction and finish
  // with a remark. The successive numbers delimit titles in that format.
  const first = /(?:^|[\s:：)）\]】〗])(\d{1,3})[.．、)]\s*(\S.*)$/u.exec(line.slice(0, marks[0].start))
  if (!first) return undefined
  const startNumber = Number(first[1])
  const titles = [first[2]]
  for (let index = 1; index < marks.length; index++) {
    const between = line.slice(marks[index - 1].end, marks[index].start)
    const next = /^[\s,，、;；]*(\d+)[.．、)]\s*(\S.*)$/u.exec(between)
    if (!next || Number(next[1]) !== startNumber + index) return undefined
    titles.push(next[2])
  }
  return titles
}

// A numbered tracklist may omit only the first timestamp. Suggest 0:00 in
// the editable draft only when the following two entries confirm the pattern.
function openingTrack(lines: string[], rows: CommentChapter[]) {
  if (rows.length < 2 || rows[0].startMs <= 0 || rows[1].startMs <= rows[0].startMs) return
  const index = lines.findIndex(line => /^\s*0{0,2}1[.．、)]/u.test(line))
  if (index < 0 || index + 2 >= lines.length) return
  const first = lines[index].trim()
  if (/https?:\/\/|\d\s*[:：]\s*\d/iu.test(normalizeTime(first))) return
  for (const offset of [1, 2]) {
    const line = lines[index + offset].trim()
    const number = /^(\d{1,3})[.．、)]/u.exec(line)
    if (!number || Number(number[1]) !== offset + 1) return
    const marks = timeMarks(line)
    if (marks.length !== 1 || marks[0].startMs !== rows[offset - 1].startMs || marks[0].end !== line.length) return
  }
  return cleanChapterTitle(first, true)
}

export function parseCommentChapters(message: string, durationSeconds: number): CommentChapter[] {
  if (!(durationSeconds > 0 && Number.isFinite(durationSeconds))) return []
  const rows: CommentChapter[] = []
  const lines = stripReplyMention(message).split(/\r?\n/u)
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(timelineHeading, '').trimStart()
    if (/https?:\/\//iu.test(line)) continue
    const marks = timeMarks(line)
    if (!marks.length) continue
    const before = line.slice(0, marks[0].start)
    const tail = line.slice(marks[marks.length - 1].end)
    const numbered = titlesBeforeNumberedTimes(line, marks)
    const timeAtEnd = Boolean(numbered || (!cleanChapterTitle(tail, false) && cleanChapterTitle(before, true)))
    if (!timeAtEnd && cleanChapterTitle(before, false)) continue
    marks.forEach(({startMs, start, end}, index) => {
      if (startMs >= durationSeconds * 1000) return
      const raw = numbered?.[index] ?? (timeAtEnd ? line.slice(index ? marks[index - 1].end : 0, start) : line.slice(end, marks[index + 1]?.start))
      const title = cleanChapterTitle(raw, timeAtEnd && !numbered)
      if (title) rows.push({startMs, title: Array.from(title).slice(0, MAX_COMMENT_CHAPTER_TITLE).join('')})
    })
  }
  const opening = openingTrack(lines, rows)
  if (opening) rows.unshift({startMs: 0, title: Array.from(opening).slice(0, MAX_COMMENT_CHAPTER_TITLE).join('')})
  return rows.length === 1 && personalBookmark.test(rows[0].title) ? [] : rows
}

function orderedChapterStarts(rows: readonly CommentChapter[]) {
  const distinct = [...new Set(rows.map(row => row.startMs))]
  return distinct.every((time, index) => index === 0 || time > distinct[index - 1]) ? distinct : []
}

export function isCommentChapterList(message: string, durationSeconds: number) {
  return orderedChapterStarts(parseCommentChapters(message, durationSeconds)).length >= 3
}

export function isCommentThreadChapterList(root: BiliComment, replies: readonly BiliComment[], durationSeconds: number) {
  const timestamps = new Set<number>()
  for (const comment of flattenCommentThread(root, replies)) {
    for (const time of orderedChapterStarts(parseCommentChapters(comment.message, durationSeconds))) timestamps.add(time)
    if (timestamps.size >= 3) return true
  }
  return false
}

export const commentId = (comment: BiliComment) => comment.idText ?? String(comment.id)
export const commentRootId = (comment: BiliComment) => comment.rootIdText ?? String(comment.rootId)

export function flattenCommentThread(root: BiliComment, replies: readonly BiliComment[]): BiliComment[] {
  const rootId = commentRootId(root)
  const thread = new Map([[commentId(root), root]])
  const pending = [...root.replies, ...replies.filter(reply => commentRootId(reply) === rootId)]
  // Embedded replies already belong to their parent; fetched top-level replies must identify this floor.
  const expanded = new WeakSet<BiliComment>()
  for (let index = 0; index < pending.length; index++) {
    const reply = pending[index]
    if (expanded.has(reply)) continue
    expanded.add(reply)
    const id = commentId(reply)
    if (id !== commentId(root) && !thread.has(id)) thread.set(id, reply)
    pending.push(...reply.replies)
  }
  // Prefer a paged copy of a reply if both an embedded preview and the full reply exist.
  for (const reply of replies) {
    const id = commentId(reply)
    if (id !== commentId(root) && commentRootId(reply) === rootId) thread.set(id, reply)
  }
  return [...thread.values()]
}

type ComparableChapter = CommentChapterCandidate & {normalizedTitle: string}

function comparableChapter(row: CommentChapter, author: string): ComparableChapter {
  const title = row.title.normalize('NFKC').toLowerCase().replace(listPrefix, '')
  return {...row, author, normalizedTitle: stripSpacedNumberPrefix(title).replace(/[\p{P}\p{S}\s]/gu, '')}
}

function similarTitles(a: string, b: string) {
  if (a === b) return true
  // One changed, inserted or removed character is a strong match for titles
  // of at least six characters. Short titles need an exact normalized match.
  if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false
  if (a.length > b.length) [a, b] = [b, a]
  let index = 0
  while (index < a.length && a[index] === b[index]) index++
  return a.slice(index + Number(a.length === b.length)) === b.slice(index + 1)
}

function uniqueChapters(rows: ComparableChapter[]) {
  const unique: ComparableChapter[] = []
  rows.sort((a, b) => a.startMs - b.startMs)
  for (const row of rows) {
    let duplicate = false
    for (let index = unique.length - 1; index >= 0 && row.startMs - unique[index].startMs <= 3000; index--) {
      const candidate = unique[index]
      if (similarTitles(candidate.normalizedTitle || candidate.title, row.normalizedTitle || row.title)) {
        duplicate = true
        break
      }
    }
    if (!duplicate) unique.push(row)
  }
  return unique
}

export function commentChapterCandidates(root: BiliComment, replies: readonly BiliComment[], durationSeconds: number): CommentChapterCandidate[] {
  const singles: ComparableChapter[] = []
  let best: {rows: ComparableChapter[]; likes: number} | undefined
  for (const comment of flattenCommentThread(root, replies)) {
    const rows = uniqueChapters(parseCommentChapters(comment.message, durationSeconds).map(row => comparableChapter(row, comment.userName)))
    if (rows.length === 1) singles.push(rows[0])
    const likes = comment.likeCount ?? 0
    // Rank complete lists as units. This also chooses one representative of
    // overlapping lists without merging noisy variants from different authors.
    if (rows.length > 1 && (!best || rows.length > best.rows.length || (rows.length === best.rows.length && likes > best.likes))) {
      best = {rows, likes}
    }
  }
  // A timeline can also be assembled from standalone timestamps in a thread.
  return (best?.rows ?? uniqueChapters(singles)).map(({startMs, title, author}) => ({startMs, title, author}))
}

export type ChapterSource = {label: string; rows: readonly CommentChapterCandidate[]; saved?: boolean}

// Keep the selected list and any manual changes intact. Only add missing starts.
export function chapterAdditions(current: readonly CommentChapter[], incoming: readonly CommentChapterCandidate[]) {
  const known = current.map(row => comparableChapter(row, ''))
  const additions: CommentChapterCandidate[] = []
  let conflicts = 0
  for (const row of incoming) {
    const candidate = comparableChapter(row, '')
    const nearby = known.filter(item => Math.abs(item.startMs - row.startMs) <= 3000)
    if (nearby.some(item => similarTitles(item.normalizedTitle || item.title, candidate.normalizedTitle || row.title))) continue
    if (nearby.some(item => item.startMs === row.startMs)) {
      conflicts++
      continue
    }
    known.push(candidate)
    additions.push(row)
  }
  return {additions, conflicts}
}

export function chapterMergeSources(primary: readonly CommentChapter[], comments: readonly BiliComment[], duration: number, saved?: readonly CommentChapter[]): ChapterSource[] {
  const sources: ChapterSource[] = []
  if (saved?.length) sources.push({label: '已保存章节', rows: saved, saved: true})
  const seen = new Set([JSON.stringify(primary.map(({startMs, title}) => [startMs, title]))])
  for (const comment of comments) {
    const rows = parseCommentChapters(comment.message, duration)
    if (orderedChapterStarts(rows).length < 2) continue
    const key = JSON.stringify(rows.map(({startMs, title}) => [startMs, title]))
    if (seen.has(key)) continue
    seen.add(key)
    if (!chapterAdditions(primary, rows).additions.length) continue
    sources.push({label: comment.userName, rows: rows.map(row => ({...row, author: comment.userName}))})
  }
  return sources
}
