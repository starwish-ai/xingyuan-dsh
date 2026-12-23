/**
 * 客户端备份文件纯工具（可单测，不依赖 React/DOM）：
 * - 导出文件名只用安全字符（Windows 不允许冒号）；
 * - 导入前只做信封预检，完整 schema/语义校验以服务端为准（先验后写，客户端不重复实现业务规则）。
 */
import { BACKUP_FORMAT, BACKUP_FORMAT_VERSION } from '../backup-format.js'

export type BackupFileParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: 'invalid_backup' }

/** 整库导出/恢复/导入的客户端等待上限：数据可达 64MB/25 万条记录，远超普通动作的 15 秒。 */
export const BACKUP_REQUEST_TIMEOUT_MS = 5 * 60 * 1000

/** 导出文件名：xingyuan-backup-YYYYMMDDTHHmmssZ.json（UTC、无冒号，跨平台合法）。 */
export function backupFileName(date: Date = new Date()): string {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  return `xingyuan-backup-${stamp}.json`
}

/** 解析并预检备份文件文本：JSON 可解析 + 格式标识/版本匹配。 */
export function parseBackupFileText(text: string): BackupFileParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, code: 'invalid_backup' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, code: 'invalid_backup' }
  }
  const envelope = parsed as { format?: unknown; formatVersion?: unknown }
  if (envelope.format !== BACKUP_FORMAT || envelope.formatVersion !== BACKUP_FORMAT_VERSION) {
    return { ok: false, code: 'invalid_backup' }
  }
  return { ok: true, value: parsed }
}
