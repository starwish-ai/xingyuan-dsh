/**
 * 删除后的「撤销」轻提示：用删除前自动快照一键整库恢复，成功后重载页面。
 * 恢复接口走设置页同一 backup-restore 动作与串行队列；同一时刻只允许一次撤销。
 */
import { postAction } from './api.js'
import { BACKUP_REQUEST_TIMEOUT_MS } from './backup-io.js'
import { t } from './i18n.js'
import { toast, toastError } from './ui.js'

let undoing = false

/** 从动作回包取自动快照 id（缺失/非字符串/空串视为未接备份服务）。 */
export function snapshotIdOf(payload: Record<string, unknown>): string | undefined {
  return typeof payload.snapshotId === 'string' && payload.snapshotId !== '' ? payload.snapshotId : undefined
}

/** 恢复指定快照（删除前自动快照）并重载页面；失败仅提示错误，用户可从设置页快照列表重试。 */
export function undoDeletion(snapshotId: string): void {
  if (undoing) return
  undoing = true
  void postAction('backup-restore', { id: snapshotId }, BACKUP_REQUEST_TIMEOUT_MS).then(() => {
    toast(t('settings.backup.restored'), 'ok')
    window.setTimeout(() => window.location.reload(), 700)
  }).catch((error: unknown) => {
    undoing = false
    toastError(error)
  })
}

/** 展示成功提示；带 snapshotId 时追加「撤销」按钮（整库回滚到删除前，随后页面重载）。 */
export function showDeletionToast(message: string, snapshotId?: string): void {
  if (snapshotId === undefined) {
    toast(message, 'ok')
    return
  }
  toast(message, 'ok', { label: t('toast.undo'), onClick: () => undoDeletion(snapshotId) })
}
