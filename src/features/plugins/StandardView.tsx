import {Activity, memo, useCallback, useSyncExternalStore, useRef, useLayoutEffect, type CSSProperties} from 'react'
import {ActionMenu} from '../../shared/ActionMenu'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {Artwork} from '../../shared/Artwork'
import {ResourceIcon} from '../../shared/icons'
import {isDetailHeader, useStandardPages, type StandardPage} from './standardPages'
import {ContentList} from './ContentList'
import css from './standard.module.css'

type Target = {page: StandardPage; id: number}
function Frame({page, id}: Readonly<Target>) {
  const tree = page.runtime.tree
  const row = useSyncExternalStore(
    useCallback(fn => tree.subscribe(id, fn), [tree, id]),
    () => tree.row(id)
  )
  const value = tree.model(id)
  if (!row || !value) return null
  const emit = (event: string, data?: unknown) => void page.event(id, event, data)
  const focus = 'standard-' + id
  switch (value.component) {
    case 'Stack':
      return (
        <div className={css.stack} data-direction={value.props.direction} data-gap={value.props.gap} data-padding={value.props.padding}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
      )
    case 'Grid': {
      const min = 'minColumnWidth' in value.props ? value.props.minColumnWidth : undefined
      const columns = 'columns' in value.props ? value.props.columns : undefined
      return (
        <div className={css.grid} data-gap={value.props.gap} data-min-column={min} style={(min ? {'--min-column': `${min}px`} : {'--columns': columns}) as unknown as CSSProperties}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
      )
    }
    case 'Text':
      return (
        <span className={css.text} data-tone={value.props.tone} style={{'--standard-lines': value.props.lines} as CSSProperties}>
          {value.props.value}
        </span>
      )
    case 'Button':
      return (
        <button type="button" className={value.props.tone === 'secondary' ? 'ui-btn ui-btn-ghost' : 'ui-btn'} data-focus={focus} data-tone={value.props.tone} disabled={value.props.disabled} onClick={() => emit('press')}>
          {value.props.icon && <ResourceIcon owner={page.owner} icon={value.props.icon} />}
          {value.props.label}
        </button>
      )
    case 'Input': {
      const key = page.inputKey(id, value.props.label)
      const above = value.props.labelPosition === 'above'
      const input = (
        <input
          className={css.input}
          aria-label={above ? undefined : value.props.label}
          data-focus={focus}
          disabled={value.props.disabled}
          placeholder={value.props.placeholder}
          defaultValue={page.memory.input.get(key) ?? value.props.value}
          onChange={event => {
            page.memory.input.set(key, event.target.value)
            emit('input', event.target.value)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) emit('submit', event.currentTarget.value)
          }}
        />
      )
      if (!above) return input
      return (
        <label className={css.field}>
          <span className={css.fieldLabel}>{value.props.label}</span>
          {input}
        </label>
      )
    }
    case 'Tabs':
      return (
        <div role="group" className={css.tabs} data-compact={value.props.items.every(item => Array.from(item.label).length <= 2) || undefined}>
          {value.props.items.map(item => (
            <button type="button" key={item.id} data-focus={focus + '-' + item.id} className="ui-btn ui-btn-ghost" aria-pressed={value.props.selected === item.id} onClick={() => emit('change', item.id)}>
              {item.label}
            </button>
          ))}
        </div>
      )
    case 'Artwork':
      return (
        <span className={css.media} data-shape={value.props.shape} role="img" aria-label={value.props.label}>
          <Artwork className={css.cover} resource={page.session.artworkRequest(value.props.artwork, {kind: 'page', id: page.id})} />
        </span>
      )
    case 'TrackList':
    case 'TrackRow':
    case 'VideoPicker':
      return <ContentList key={value.props.snapshot} page={page} id={id} model={value} />
    case 'Menu':
      return (
        <ActionMenu label={value.props.label} sheet>
          {close =>
            value.props.items.map(item => (
              <button
                type="button"
                key={item.id}
                className="ui-btn ui-btn-ghost"
                data-focus={focus + '-' + item.id}
                disabled={item.disabled}
                onClick={() => {
                  close()
                  emit('select', item.id)
                }}
              >
                {item.icon && <ResourceIcon owner={page.owner} icon={item.icon} />}
                {item.label}
              </button>
            ))
          }
        </ActionMenu>
      )
    case 'Skeleton':
      return <Skeleton variant={value.props.variant} rows={value.props.rows} />
    case 'Status':
      if (value.props.state === 'loading') return <Skeleton variant={page.declaration.skeleton} />
      return (
        <div role="status" className={css.status}>
          {value.props.message}
          {row.actions.retry && (
            <button type="button" data-focus={focus} className="ui-btn" onClick={() => emit('retry')}>
              重试
            </button>
          )}
          {row.actions.refresh && (
            <button type="button" data-focus={focus + '-refresh'} className="ui-btn" onClick={() => emit('refresh')}>
              刷新
            </button>
          )}
        </div>
      )
  }
}
const NodeView = memo(Frame)
function Skeleton({variant, rows}: Readonly<{variant?: string; rows?: number}>) {
  if (!rows && variant !== 'grid') return <ListSkeleton label="加载中" immediate wide={variant === 'detail'} />
  return (
    <div className={css.skeleton} data-variant={variant} role="status" aria-label="加载中">
      {Array.from({length: rows ?? 6}, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}

export function StandardView({page}: Readonly<{page: StandardPage}>) {
  const tree = page.runtime.tree
  const {loading, error, route} = page.status()
  const host = useRef<HTMLDivElement>(null)
  const roots = useSyncExternalStore(
    useCallback(fn => tree.subscribe(0, fn), [tree]),
    () => tree.roots
  )
  const nested = page.hasParent
  // The header can change via a descendant patch with an unchanged root list.
  const detail = useSyncExternalStore(
    useCallback(fn => (nested ? tree.subscribe('commit', fn) : () => {}), [tree, nested]),
    () => isDetailHeader(tree, nested)
  )
  useLayoutEffect(() => {
    const target = host.current
    if (!target) return
    const memory = page.memory
    const anchor = memory.anchor ?? 0
    // Virtual rows mount a short measuring window first. Its initial height
    // can clamp a deep anchor, and its first scroll event must not erase it.
    target.scrollTop = anchor
    const remember = () => {
      memory.anchor = target.scrollTop
    }
    const attach = () => {
      target.scrollTop = anchor
      target.addEventListener('scroll', remember, {passive: true})
    }
    let cancelled = false
    if (anchor) void Promise.resolve().then(() => !cancelled && attach())
    else attach()
    return () => {
      cancelled = true
      target.removeEventListener('scroll', remember)
    }
  }, [page, loading, route])
  return (
    <div className={'stage-scroll ' + css.page} ref={host} data-detail-header={detail || undefined} data-virtual-scroll="" aria-label={page.declaration.title} aria-busy={loading}>
      {loading && <Skeleton variant={page.declaration.skeleton} />}
      {error && (
        <div className={css.status} role="alert">
          页面更新失败
          <button type="button" className="ui-btn" data-focus="standard-retry" onClick={() => void page.retry()}>
            重试
          </button>
        </div>
      )}
      {'directory' in page.declaration && <ContentList page={page} id={0} model={{component: 'TrackList', props: {snapshot: page.declaration.directory, ranked: page.declaration.ranked}}} />}
      {roots.map(id => (
        <NodeView key={route + '-' + id} page={page} id={id} />
      ))}
    </div>
  )
}
export function StandardOutlet({current}: Readonly<{current?: string}>) {
  const pages = useStandardPages(state => state.pages)
  return pages.map(page => (
    <Activity key={page.id} mode={page.id === current ? 'visible' : 'hidden'}>
      <StandardView page={page} />
    </Activity>
  ))
}
