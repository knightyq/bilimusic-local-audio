export function firstPlayableRow(doc = document) {
  const el = doc.querySelector('article[data-index="0"] [data-row-primary][data-focus="content-item-1"]')
  if (!el || el.closest('article').querySelector('img')?.naturalWidth !== 32) return
  const {left, top, width, height} = el.getBoundingClientRect()
  if (width && height && el.contains(doc.elementFromPoint(left + width / 2, top + height / 2))) return el
}
