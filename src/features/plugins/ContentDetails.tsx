import {ResourceIcon, type IconOwner} from '../../shared/icons'
import css from './standard.module.css'

type Group = {header?: string[]; rows: string[][]}

// Accept only complete tabular blocks. Ordinary multiline subtitles stay text.
function fields(text: string) {
  const groups: Group[] = []
  let current: Group = {rows: []}
  for (const line of text.split(/\r\n?|\n/u)) {
    const cells = line.split('\t')
    if (cells.length !== 3 || !cells[0].trim() || !cells[1].trim()) return
    if (cells[0].startsWith('# ')) {
      if (!cells[0].slice(2).trim() || (current.header && !current.rows.length)) return
      if (current.rows.length) groups.push(current)
      current = {header: [cells[0].slice(2), cells[1], cells[2]], rows: []}
    } else current.rows.push(cells)
  }
  if (!current.rows.length) return
  return [...groups, current]
}

// Icon IDs are ASCII-only. Match the longest declared Unicode prefix and
// pass only a verified local resource to the existing vector renderer.
function FieldIcon({owner, label}: Readonly<{owner: IconOwner; label: string}>) {
  const icons = owner.manifest.contributes?.icons
  if (!icons?.length) return null
  let key = 'field'
  let match
  for (const char of label) {
    key += '-' + char.codePointAt(0)!.toString(16)
    if (key.length > 64) break
    if (icons.some(icon => icon.id === key)) match = key
  }
  return match ? <ResourceIcon owner={owner} icon={{kind: 'plugin', id: match}} size={18} /> : null
}

const highlighted = (value: string) => /^(?:第\s*1\s*名|#1|1st)$/iu.test(value.trim()) || undefined

export function ContentDetails({text, owner}: Readonly<{text: string; owner: IconOwner}>) {
  const groups = fields(text)
  if (!groups) return <div className={css.subtitle}>{text}</div>
  return (
    <div className={groups.some(group => group.header) ? css.fieldPanel : undefined}>
      {groups.map(({header, rows}, index) => {
        const compact = header && !header[2] && rows.length <= 3 && rows.every(([label, value, note]) => !note && label.length <= 16 && value.length <= 12)
        const shared = header && rows.every(row => row[2] === rows[0][2]) && rows[0][2]
        const heading = header && (
          <h4>
            {header[0]}
            {shared && <span title={header[2]}>{shared}</span>}
          </h4>
        )
        return (
          <section key={index} className={css.fieldGroup}>
            {heading}
            {compact ? (
              <dl aria-label={header[1]} className={css.fieldValues}>
                {rows.map(([label, value], i) => (
                  <div key={i} data-highlight={highlighted(value)}>
                    <dt>
                      <FieldIcon owner={owner} label={label} />
                      {label}
                    </dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <table className={css.fields} aria-label={header?.[0]}>
                <tbody>
                  {rows.map(([label, value, note], i) => (
                    <tr key={i}>
                      <th scope="row">
                        <div className={css.fieldName}>
                          <FieldIcon owner={owner} label={label} />
                          <span>
                            {label}
                            {header && !shared && note && <small title={header[2]}>{note}</small>}
                          </span>
                        </div>
                      </th>
                      <td aria-label={header && header[1] + ' ' + value}>
                        <span data-highlight={highlighted(value)}>{value}</span>
                      </td>
                      {!header && <td>{note}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )
      })}
    </div>
  )
}
