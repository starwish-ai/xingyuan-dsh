/**
 * 设置页「数据与备份」卡（0.7.0「数据可恢复」MVP 的用户入口）：
 * - 导出完整 JSON 备份文件（下载）；
 * - 立即创建本地快照；
 * - 列出本地快照并支持一键恢复（恢复前服务端自动给当前数据拍快照）；
 * - 选择导出的 .json 文件导入覆盖（同样先自动备份当前数据）。
 *
 * 恢复/导入成功后整页 reload：所有标签页、画像与偏好都基于新数据重建，避免多处缓存各自刷新口径。
 * 所有面板内错误经 describeError 按服务端稳定 code 本地化；危险操作一律 softConfirmDanger。
 */
import { createElement, useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { describeError, postAction } from '../api.js'
import { BACKUP_MAX_BYTES, SNAPSHOT_KEEP_DEFAULT, type BackupSnapshotMeta, type SnapshotReasonCode } from '../../backup-format.js'
import { activeLocale, useXyT, type XyKey, type XyT } from '../i18n.js'
import { softConfirmDanger } from '../hooks.js'
import { BACKUP_REQUEST_TIMEOUT_MS, backupFileName, parseBackupFileText } from '../backup-io.js'

type BusyKind = 'export' | 'create' | 'import' | 'restore'
interface BusyState {
  readonly kind: BusyKind
  /** 仅 restore 使用：正在恢复的快照 id，只让目标行的按钮显示处理中。 */
  readonly snapshotId?: string
}

const REASON_KEYS: Record<SnapshotReasonCode, XyKey> = {
  manual: 'settings.backup.reason.manual',
  'pre-restore': 'settings.backup.reason.pre-restore',
  'delete-task': 'settings.backup.reason.delete-task',
  'delete-wish': 'settings.backup.reason.delete-wish',
  'batch-delete-tasks': 'settings.backup.reason.batch-delete-tasks',
  'batch-delete-wishes': 'settings.backup.reason.batch-delete-wishes',
  'delete-memory': 'settings.backup.reason.delete-memory',
  'clear-memories': 'settings.backup.reason.clear-memories',
  'restart-micro': 'settings.backup.reason.restart-micro',
}

/** 快照时间本地化短格式；非法时间原样回显（不崩）。 */
export function formatBackupTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(activeLocale() === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).format(date)
}

function reasonLabel(meta: BackupSnapshotMeta, t: XyT): string {
  const key = REASON_KEYS[meta.source.code as SnapshotReasonCode]
  const base = key !== undefined ? t(key) : t('settings.backup.reason.other')
  return meta.source.detail !== undefined && meta.source.detail !== '' ? `${base} · ${meta.source.detail}` : base
}

export function BackupCard(): ReactElement {
  const t = useXyT()
  const [snapshots, setSnapshots] = useState<BackupSnapshotMeta[]>([])
  const [keep, setKeep] = useState<number | undefined>(undefined)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState<BusyState | undefined>(undefined)
  const busyRef = useRef<BusyState | undefined>(undefined)
  const listSeqRef = useRef(0)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const downloadRef = useRef<HTMLAnchorElement | null>(null)

  const loadList = useCallback(async (showLoading = true): Promise<void> => {
    const seq = ++listSeqRef.current
    if (showLoading) setListLoading(true)
    setListError(undefined)
    try {
      // 列表会读取并校验每份快照，数据多时不可按普通动作的 15 秒等待上限处理。
      const payload = await postAction('backup-list', {}, BACKUP_REQUEST_TIMEOUT_MS)
      if (seq !== listSeqRef.current) return
      setSnapshots(Array.isArray(payload.snapshots) ? payload.snapshots as unknown as BackupSnapshotMeta[] : [])
      setKeep(typeof payload.keep === 'number' ? payload.keep : undefined)
    } catch (e: unknown) {
      if (seq === listSeqRef.current) setListError(describeError(e))
    } finally {
      if (seq === listSeqRef.current) setListLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadList()
    return () => { listSeqRef.current += 1 }
  }, [loadList])

  const begin = (kind: BusyKind, snapshotId?: string): boolean => {
    if (busyRef.current !== undefined) return false
    const next: BusyState = { kind, ...(snapshotId !== undefined ? { snapshotId } : {}) }
    busyRef.current = next
    setBusy(next)
    setActionError(undefined)
    setNotice(undefined)
    return true
  }

  const end = (): void => {
    busyRef.current = undefined
    setBusy(undefined)
  }

  const performRestore = async (action: string, body: Record<string, unknown>): Promise<void> => {
    try {
      await postAction(action, body, BACKUP_REQUEST_TIMEOUT_MS)
      setNotice(t('settings.backup.restored'))
      // 整页重载：其它标签页/画像/偏好全部基于恢复后的数据重新拉取，无陈旧缓存
      window.setTimeout(() => window.location.reload(), 700)
    } catch (e: unknown) {
      setActionError(describeError(e))
      end()
    }
  }

  const exportBackup = (): void => {
    if (!begin('export')) return
    void (async () => {
      try {
        const payload = await postAction('backup-export', {}, BACKUP_REQUEST_TIMEOUT_MS)
        // 与服务端自检同口径的紧凑 JSON：pretty-print 会放大体积，可能让 64MB 内导出的文件导不回来
        const text = JSON.stringify(payload.backup)
        const blob = new Blob([text], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        try {
          const anchor = downloadRef.current
          if (anchor === null) throw new Error('download anchor is not mounted')
          anchor.href = url
          anchor.download = backupFileName()
          anchor.click()
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        }
        setNotice(t('settings.backup.exported'))
      } catch (e: unknown) {
        setActionError(describeError(e))
      } finally {
        end()
      }
    })()
  }

  const createSnapshot = (): void => {
    if (!begin('create')) return
    void (async () => {
      try {
        // 与导出/恢复同量级的整库序列化与原子写入，沿用同一个长超时，避免服务端已成功而客户端先报超时。
        await postAction('backup-create', {}, BACKUP_REQUEST_TIMEOUT_MS)
        setNotice(t('settings.backup.created'))
        await loadList(false)
      } catch (e: unknown) {
        setActionError(describeError(e))
      } finally {
        end()
      }
    })()
  }

  const restoreSnapshot = (meta: BackupSnapshotMeta): void => {
    void softConfirmDanger(t('settings.backup.restoreConfirm', {
      time: formatBackupTime(meta.createdAt),
      reason: reasonLabel(meta, t),
    })).then((ok) => {
      if (!ok || !begin('restore', meta.id)) return
      void performRestore('backup-restore', { id: meta.id })
    })
  }

  const triggerImport = (): void => {
    if (busyRef.current !== undefined) return
    fileRef.current?.click()
  }

  const onFileChange = (e: { target: { files: FileList | null; value: string } }): void => {
    const input = e.target
    const file = input.files?.[0]
    input.value = ''
    if (file === undefined) return
    if (!begin('import')) return
    void (async () => {
      try {
        if (file.size > BACKUP_MAX_BYTES) {
          setActionError(t('err.backup_too_large'))
          end()
          return
        }
        let text: string
        try {
          text = await file.text()
        } catch {
          setActionError(t('err.invalid_backup'))
          end()
          return
        }
        const parsed = parseBackupFileText(text)
        if (!parsed.ok) {
          setActionError(t('err.invalid_backup'))
          end()
          return
        }
        const ok = await softConfirmDanger(t('settings.backup.importConfirm'))
        if (!ok) {
          end()
          return
        }
        await performRestore('backup-import', { backup: parsed.value })
      } catch (e: unknown) {
        setActionError(describeError(e))
        end()
      }
    })()
  }

  const anyBusy = busy !== undefined

  return createElement('section', { className: 'xy-panel', 'aria-labelledby': 'xy-backup-title' },
    createElement('h3', { className: 'xy-panel-head', id: 'xy-backup-title' }, t('settings.backup.title')),
    createElement('p', { className: 'xy-hint' }, t('settings.backup.desc')),
    createElement('div', { className: 'xy-save-row', style: { flexWrap: 'wrap' } },
      createElement('button', {
        type: 'button', className: 'xy-btn xy-btn-primary', disabled: anyBusy, onClick: exportBackup,
      }, busy?.kind === 'export' ? t('settings.backup.working') : t('settings.backup.export')),
      createElement('button', {
        type: 'button', className: 'xy-btn', disabled: anyBusy, onClick: createSnapshot,
      }, busy?.kind === 'create' ? t('settings.backup.working') : t('settings.backup.create')),
      createElement('button', {
        type: 'button', className: 'xy-btn', disabled: anyBusy, onClick: triggerImport, 'aria-label': t('settings.backup.importAria'),
      }, busy?.kind === 'import' ? t('settings.backup.working') : t('settings.backup.import')),
      createElement('input', {
        ref: fileRef,
        type: 'file',
        accept: '.json,application/json',
        style: { display: 'none' },
        tabIndex: -1,
          'aria-hidden': 'true',
          onChange: onFileChange,
        }),
        createElement('a', { ref: downloadRef, style: { display: 'none' }, 'aria-hidden': 'true', tabIndex: -1 })),
    notice !== undefined ? createElement('p', { className: 'xy-saved', role: 'status' }, notice) : null,
    actionError !== undefined ? createElement('p', { className: 'xy-field-err', role: 'alert' }, actionError) : null,
    createElement('p', { className: 'xy-hint' }, t('settings.backup.keepNote', { keep: keep ?? SNAPSHOT_KEEP_DEFAULT })),
    createElement('span', { className: 'xy-quick-label' }, t('settings.backup.snapshotsTitle')),
    listError !== undefined
      ? createElement('div', { className: 'xy-save-row' },
          createElement('span', { className: 'xy-field-err', role: 'alert' }, listError),
          createElement('button', { type: 'button', className: 'xy-btn', disabled: anyBusy, onClick: () => void loadList() }, t('common.retry')))
      : null,
    listLoading && snapshots.length === 0 && listError === undefined
      ? createElement('p', { className: 'xy-hint', role: 'status' }, t('settings.backup.loading'))
      : snapshots.length === 0
        ? (listError === undefined ? createElement('p', { className: 'xy-hint' }, t('settings.backup.empty')) : null)
        : createElement('div', { className: 'xy-setrows' },
            ...snapshots.map((meta) => {
              const reason = reasonLabel(meta, t)
              const time = formatBackupTime(meta.createdAt)
              return createElement('div', { key: meta.id, className: 'xy-setrow' },
                createElement('span', { className: 'xy-setrow-main' },
                  createElement('span', { className: 'xy-setrow-label' }, reason),
                  createElement('span', { className: 'xy-setrow-desc' }, t('settings.backup.meta', {
                    wishes: meta.counts.wishes,
                    tasks: meta.counts.tasks,
                    checkins: meta.counts.checkins,
                    memories: meta.counts.memories,
                  })),
                  createElement('span', { className: 'xy-setrow-desc' }, time)),
                createElement('button', {
                  type: 'button',
                  className: 'xy-btn',
                  disabled: anyBusy,
                  'aria-label': t('settings.backup.restoreAria', { time }),
                  onClick: () => restoreSnapshot(meta),
                }, busy?.kind === 'restore' && busy.snapshotId === meta.id ? t('settings.backup.working') : t('settings.backup.restore')))
            })),
    createElement('p', { className: 'xy-hint' }, t('settings.backup.fileHint')))
}
