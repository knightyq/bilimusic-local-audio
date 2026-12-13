import {useEffect, useState, type SyntheticEvent} from 'react'
import {useQueryClient} from '@tanstack/react-query'
import {accountEpoch} from '../../services/accountScope'
import {accountKeyAt} from '../../services/queryKeys'
import {Folder, FolderPlus, Palette, Plus} from '../../shared/icons'
import {changeCollection} from '../../services/collections'
import {commandErrorMessage} from '../../services/desktopApi'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {ActionMenu} from '../../shared/ActionMenu'
import type {MenuPosition} from '../../shared/useRowContextMenu'
import {CreatorFolderStyleEditor, creatorFolderStyleTitle} from './CreatorFolderStyleEditor'

export function FolderEditor({
  action,
  id = '',
  initial = '',
  onDone,
  controlledOpen,
  onClose,
  creator = false,
  iconOnly = false,
  plusIcon = false,
  disabled
}: {
  readonly disabled?: boolean
  readonly iconOnly?: boolean
  readonly plusIcon?: boolean
  readonly creator?: boolean
  readonly action: 'create' | 'rename' | 'delete'
  readonly id?: string
  readonly initial?: string
  readonly onDone: () => void
  readonly controlledOpen?: boolean
  readonly onClose?: () => void
}) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false),
    [name, setName] = useState(initial),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const visible = controlledOpen ?? open
  useEffect(() => {
    if (visible) {
      setName(initial)
      setError('')
    }
  }, [visible, initial])
  const close = () => {
    setOpen(false)
    onClose?.()
  }
  const kind = creator ? '关注文件夹' : '收藏夹'
  const title = action === 'create' ? `新建${kind}` : action === 'rename' ? `重命名${kind}` : `删除${kind}`
  const submit = async (event: SyntheticEvent) => {
    event.preventDefault()
    const epoch = accountEpoch()
    setBusy(true)
    try {
      await changeCollection(action === 'create' && creator ? 'createCreator' : action, id, name)
      if (epoch !== accountEpoch()) return
      // The folder form can open before the first list read completes. Invalidation
      // in onDone would otherwise reuse that prior snapshot and hide the new folder.
      if (action === 'create') {
        await client.cancelQueries({queryKey: accountKeyAt(epoch, 'collections'), exact: true})
        if (epoch !== accountEpoch()) return
      }
      close()
      onDone()
    } catch (e) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {controlledOpen === undefined && (
        <button
          type="button"
          className={iconOnly ? 'collection-icon library-create-action' : 'collection-flat-button'}
          title={title}
          aria-label={title}
          disabled={disabled}
          onClick={() => {
            setName(initial)
            setError('')
            setOpen(true)
          }}
        >
          {action === 'create' ? (
            iconOnly ? (
              plusIcon ? (
                <Plus size={16} />
              ) : (
                <FolderPlus size={18} />
              )
            ) : (
              <>
                <Plus size={16} />
                <span>{title}</span>
              </>
            )
          ) : action === 'rename' ? (
            '重命名'
          ) : (
            title
          )}
        </button>
      )}
      {visible && (
        <CollectionDialog className="folder-editor-dialog" title={title} canClose={() => !busy} onClose={close}>
          <form className="folder-editor-form" onSubmit={event => void submit(event)}>
            {action === 'delete' ? (
              <p>{creator ? '里面的 UP 主会移回未分组，不会取消关注。' : '里面的合集会移回默认收藏夹，不会取消收藏。'}</p>
            ) : (
              <label className="folder-name-field">
                <span>{kind}名称</span>
                {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the folder editor focuses its name field when it opens */}
                <input autoFocus data-dialog-autofocus aria-label={`${kind}名称`} value={name} maxLength={80} onChange={e => setName(e.target.value)} placeholder={`为${kind}起个名字`} />
              </label>
            )}
            {error && (
              <p role="alert" className="inline-error">
                {error}
              </p>
            )}
            <footer>
              <button type="button" className="collection-flat-button" disabled={busy} onClick={close}>
                取消
              </button>
              <button className="collection-primary" type="submit" disabled={busy || (action !== 'delete' && !name.trim())}>
                {busy ? '处理中…' : '确认'}
              </button>
            </footer>
          </form>
        </CollectionDialog>
      )}
    </>
  )
}

type FolderInfo = {id: string; name: string}

export function FolderMenu({folder, contextPosition, onOpen, onChanged, onRemoved, creator = false}: {readonly creator?: boolean; readonly folder: FolderInfo; readonly contextPosition?: MenuPosition; readonly onOpen?: () => void; readonly onChanged: () => void; readonly onRemoved: () => void}) {
  const [action, setAction] = useState<'rename' | 'delete' | 'icon'>()
  return (
    <>
      <ActionMenu sheet label={`${creator ? '关注文件夹' : '收藏夹'}操作：${folder.name}`} contextPosition={contextPosition}>
        {close => (
          <>
            {onOpen && (
              <button
                role="menuitem"
                onClick={() => {
                  close()
                  onOpen()
                }}
              >
                <Folder size={16} />
                打开文件夹
              </button>
            )}
            <button
              role="menuitem"
              onClick={() => {
                close()
                setAction('rename')
              }}
            >
              重命名
            </button>
            {creator && (
              <button
                role="menuitem"
                onClick={() => {
                  close()
                  setAction('icon')
                }}
              >
                <Palette size={16} />
                {creatorFolderStyleTitle}
              </button>
            )}
            <button
              role="menuitem"
              onClick={() => {
                close()
                setAction('delete')
              }}
            >
              删除文件夹
            </button>
          </>
        )}
      </ActionMenu>
      {action === 'icon' ? (
        <CollectionDialog title={creatorFolderStyleTitle} className="creator-folder-style-dialog" mobileSheet onClose={() => setAction(undefined)}>
          <CreatorFolderStyleEditor id={folder.id} name={folder.name} onClose={() => setAction(undefined)} />
        </CollectionDialog>
      ) : (
        action && (
          <FolderEditor
            creator={creator}
            action={action}
            id={folder.id}
            initial={folder.name}
            controlledOpen
            onClose={() => setAction(undefined)}
            onDone={() => {
              if (action === 'delete') {
                onRemoved()
              }
              onChanged()
            }}
          />
        )
      )}
    </>
  )
}
