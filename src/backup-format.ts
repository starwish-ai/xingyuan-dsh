/**
 * 星愿数据备份的共享格式（host 备份服务与 client 设置页共用；纯类型/常量，零 node 依赖）。
 *
 * 设计口径（MVP「数据可恢复」）：
 * - 备份是完整业务数据快照：四张表 + global 单例 + 可随备份恢复的部分偏好；
 * - 写操作确认策略（confirmWrites/confirmOps）属于本机安全策略，刻意不进备份、不随导入恢复；
 * - 快照为本地轮转文件，导入/恢复一律「全量替换」，恢复前先自动给当前数据拍一份快照；
 * - 版本以 formatVersion 单独演进，不与 DOMAIN_VERSION 混用。
 */
import type { CheckinRecord, MemoryRecord, TaskRecord, WishRecord, XingyuanGlobal } from './domain.js'
import type { ConfirmLang } from './pref-policy.js'
import type { TabId, TabVisibilityMode } from './tab-policy.js'

/** 备份文件格式标识。 */
export const BACKUP_FORMAT = 'xingyuan-backup'
/** 备份文件格式版本（破坏性变更才递增）。 */
export const BACKUP_FORMAT_VERSION = 1
/** 单个备份/导入请求体上限（字节）；同时作为导出文件大小上限，保证导出的文件可被导入。 */
export const BACKUP_MAX_BYTES = 64 * 1024 * 1024
/** 本地快照默认保留份数。 */
export const SNAPSHOT_KEEP_DEFAULT = 20
/** 本地快照保留份数上限（技术参数防误配）。 */
export const SNAPSHOT_KEEP_MAX = 200
/** 单表/总量记录上限：防止异常导入文件在逐条写入阶段长时间占用事件循环。 */
export const BACKUP_MAX_RECORDS_PER_TABLE = 100_000
export const BACKUP_MAX_RECORDS_TOTAL = 250_000

/**
 * 快照原因码（机器可读；client 按码本地化，detail 只承载用户数据/名称）。
 * 未知码在展示侧回落通用文案，保证旧快照/手改备份不会让页面崩。
 */
export const SNAPSHOT_REASON_CODES = [
  'manual',
  'pre-restore',
  'delete-task',
  'delete-wish',
  'batch-delete-tasks',
  'batch-delete-wishes',
  'delete-memory',
  'clear-memories',
  'restart-micro',
] as const
export type SnapshotReasonCode = (typeof SNAPSHOT_REASON_CODES)[number]

/** 触发一次破坏性操作前快照的原因。 */
export interface DestructiveReason {
  readonly code: SnapshotReasonCode
  readonly detail?: string
}

/** 快照/导出源的来源类型：手动快照、破坏性操作前自动快照、恢复前安全快照。 */
export type BackupSourceKind = 'manual' | 'auto' | 'pre-restore'

export interface BackupSource {
  readonly kind: BackupSourceKind
  readonly code: SnapshotReasonCode
  readonly detail?: string
}

/** 可随备份恢复的偏好子集：写操作确认策略（安全）刻意不在其中。 */
export interface BackupPrefs {
  readonly memoryInjectLimit: number
  readonly confirmLang: ConfirmLang
  readonly tabVisibilityMode: TabVisibilityMode
  readonly hiddenTabs: readonly TabId[]
}

export interface BackupTables {
  readonly wishes: readonly WishRecord[]
  readonly tasks: readonly TaskRecord[]
  readonly checkins: readonly CheckinRecord[]
  readonly memories: readonly MemoryRecord[]
}

export interface BackupData {
  readonly global: XingyuanGlobal
  readonly tables: BackupTables
}

/** 导出文件与快照文件的统一文档形状。 */
export interface BackupDocument {
  readonly format: typeof BACKUP_FORMAT
  readonly formatVersion: typeof BACKUP_FORMAT_VERSION
  readonly createdAt: string
  readonly source: BackupSource
  readonly data: BackupData
  readonly prefs: BackupPrefs
}

export interface BackupCounts {
  readonly wishes: number
  readonly tasks: number
  readonly checkins: number
  readonly memories: number
}

/** 设置页快照列表的元信息（不携带备份正文）。 */
export interface BackupSnapshotMeta {
  readonly id: string
  readonly createdAt: string
  readonly bytes: number
  readonly source: BackupSource
  readonly counts: BackupCounts
}

/** 恢复/导入成功回执。 */
export interface RestoreReceipt {
  readonly safetySnapshot: BackupSnapshotMeta
  readonly counts: BackupCounts
  readonly prefsRestored: boolean
  readonly sourceCreatedAt: string
}
