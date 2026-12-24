/**
 * 星愿数据备份/恢复服务（MVP「数据可恢复」的 host 核心）：
 * - 导出完整业务数据 + 可恢复偏好为版本化 JSON；
 * - 破坏性操作前（经 store.runDestructive）同步排队拍本地自动快照，写入失败则拒绝操作；
 * - 导入/恢复做全量 schema 与引用一致性校验，全量替换前先给当前数据拍 pre-restore 快照，
 *   中途失败自动回滚；恢复/导入与破坏性操作共用一条串行队列；
 * - 本地快照按保留份数轮转，文件名即 id，任何路径输入都经白名单正则拒绝穿越。
 *
 * 安全边界：备份仅由用户本人经设置页触发，不暴露为模型工具；写操作确认策略
 * （confirmWrites/confirmOps）属于本机安全策略，刻意不进备份、不随导入恢复。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  StrictCheckinSchema,
  StrictGlobalSchema,
  StrictMemorySchema,
  StrictTaskSchema,
  StrictWishSchema,
  type CheckinRecord,
  type MemoryRecord,
  type TaskRecord,
  type WishRecord,
  type XingyuanStore,
} from './domain.js'
import { isIsoDate, todayIso } from './opportunity.js'
import {
  CONFIRM_LANGS,
  MEMORY_LIMIT_MAX,
  MEMORY_LIMIT_MIN,
  type PrefPatch,
} from './pref-policy.js'
import { normalizeHiddenTabs, TAB_IDS, TAB_VISIBILITY_MODES, type TabId } from './tab-policy.js'
import { DUE_DATE_HORIZON_DAYS, mutateGlobal } from './store.js'
import { runStoreExclusive } from './write-lock.js'
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_MAX_BYTES,
  BACKUP_MAX_RECORDS_PER_TABLE,
  BACKUP_MAX_RECORDS_TOTAL,
  SNAPSHOT_REASON_CODES,
  SNAPSHOT_KEEP_DEFAULT,
  SNAPSHOT_KEEP_MAX,
  type BackupCounts,
  type BackupData,
  type BackupDocument,
  type BackupPrefs,
  type BackupSnapshotMeta,
  type BackupSource,
  type BackupSourceKind,
  type DestructiveReason,
  type RestoreReceipt,
  type SnapshotReasonCode,
} from './backup-format.js'

export type { BackupDocument, BackupSnapshotMeta, DestructiveReason, RestoreReceipt } from './backup-format.js'

export type BackupErrorCode =
  | 'invalid_backup'
  | 'backup_too_large'
  | 'backup_not_found'
  | 'backup_failed'
  | 'restore_failed'
  | 'restore_rollback_failed'

const BACKUP_ERROR_STATUS: Record<BackupErrorCode, number> = {
  invalid_backup: 400,
  backup_too_large: 413,
  backup_not_found: 404,
  backup_failed: 500,
  restore_failed: 500,
  restore_rollback_failed: 500,
}

/** 备份/恢复的稳定错误码（路由透传为 { error, code }；client 按 code 本地化）。 */
export class BackupError extends Error {
  readonly code: BackupErrorCode
  readonly status: number

  constructor(code: BackupErrorCode, message: string) {
    super(message)
    this.name = 'BackupError'
    this.code = code
    this.status = BACKUP_ERROR_STATUS[code]
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ===== 备份文档 schema（严格校验，先验后写） =====

const IsoTimestamp = z.string().refine(
  (value) => {
    const time = Date.parse(value)
    return Number.isFinite(time) && new Date(time).toISOString() === value
  },
  { message: '必须是 ISO 时间戳' },
)

const BackupSourceSchema = z.strictObject({
  kind: z.enum(['manual', 'auto', 'pre-restore']),
  code: z.enum(SNAPSHOT_REASON_CODES),
  detail: z.string().max(200).optional(),
})

const BackupPrefsSchema = z.strictObject({
  memoryInjectLimit: z.number().int().min(MEMORY_LIMIT_MIN).max(MEMORY_LIMIT_MAX),
  confirmLang: z.enum(CONFIRM_LANGS),
  tabVisibilityMode: z.enum(TAB_VISIBILITY_MODES),
  hiddenTabs: z.array(z.enum(TAB_IDS)).max(TAB_IDS.length),
})

const BackupDocumentSchema = z.strictObject({
  format: z.literal(BACKUP_FORMAT),
  formatVersion: z.literal(BACKUP_FORMAT_VERSION),
  createdAt: IsoTimestamp,
  source: BackupSourceSchema,
  data: z.strictObject({
    global: StrictGlobalSchema,
    tables: z.strictObject({
      wishes: z.array(StrictWishSchema),
      tasks: z.array(StrictTaskSchema),
      checkins: z.array(StrictCheckinSchema),
      memories: z.array(StrictMemorySchema),
    }),
  }),
  prefs: BackupPrefsSchema,
})

function invalidBackup(detail: string): never {
  throw new BackupError('invalid_backup', `备份数据无效：${detail}`)
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  if (issue === undefined) return '格式不符合声明'
  const path = issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)'
  return `${path} ${issue.message}`
}

function countsOf(tables: BackupData['tables']): BackupCounts {
  return {
    wishes: tables.wishes.length,
    tasks: tables.tasks.length,
    checkins: tables.checkins.length,
    memories: tables.memories.length,
  }
}

function short(value: string): string {
  return value.length > 40 ? `${value.slice(0, 40)}…` : value
}

/** 语义校验：记录数上限、主键唯一、日期格式、跨表引用一致（避免坏备份写进领域后才炸）。 */
function assertBackupSemantics(data: BackupData): void {
  const { wishes, tasks, checkins, memories } = data.tables
  const tables = [wishes, tasks, checkins, memories]
  for (const table of tables) {
    if (table.length > BACKUP_MAX_RECORDS_PER_TABLE) invalidBackup(`单表记录数超过上限 ${BACKUP_MAX_RECORDS_PER_TABLE}`)
  }
  if (tables.reduce((sum, table) => sum + table.length, 0) > BACKUP_MAX_RECORDS_TOTAL) {
    invalidBackup(`记录总数超过上限 ${BACKUP_MAX_RECORDS_TOTAL}`)
  }

  const wishIds = new Set<string>()
  for (const wish of wishes) {
    if (wishIds.has(wish.wishId)) invalidBackup(`愿望 ID 重复：${short(wish.wishId)}`)
    wishIds.add(wish.wishId)
    if (!isIsoDate(wish.createdAt.slice(0, 10))) invalidBackup(`愿望「${short(wish.title)}」创建日期非法`)
    if (wish.estimatedCompletionDate !== undefined && !isIsoDate(wish.estimatedCompletionDate)) {
      invalidBackup(`愿望「${short(wish.title)}」预计完成日期非法`)
    }
  }

  const taskIds = new Set<string>()
  const today = todayIso()
  const todayNum = Date.parse(`${today}T00:00:00Z`)
  for (const task of tasks) {
    if (taskIds.has(task.taskId)) invalidBackup(`任务 ID 重复：${short(task.taskId)}`)
    taskIds.add(task.taskId)
    if (task.wishId !== undefined && !wishIds.has(task.wishId)) {
      invalidBackup(`任务「${short(task.name)}」引用了不存在的愿望`)
    }
    if (task.claimDate !== undefined && !isIsoDate(task.claimDate)) invalidBackup(`任务「${short(task.name)}」领取日期非法`)
    if (!isIsoDate(task.createdAt.slice(0, 10))) invalidBackup(`任务「${short(task.name)}」创建日期非法`)
    if (task.dueDate !== undefined) {
      if (!isIsoDate(task.dueDate)) invalidBackup(`任务「${short(task.name)}」截止日期非法`)
      // 与 createTask/updateTask 同一条 10 年地平线：机会日按截止日逐期物化，
      // 手工构造的 9999 年截止日会让恢复后的每次读取都重建数百万日期格。
      const dueNum = Date.parse(`${task.dueDate}T00:00:00Z`)
      if ((dueNum - todayNum) / 86_400_000 > DUE_DATE_HORIZON_DAYS) {
        invalidBackup(`任务「${short(task.name)}」截止日期超过今天起 10 年上限`)
      }
      // 锚点到截止日的跨度同样封顶：正常写路径从今天起算，历史数据不可能天然超限；
      // 防止归档/篡改把 createdAt 写成远早于截止日的日期，物化同样数量的日期格。
      const anchor = task.claimDate ?? task.createdAt.slice(0, 10)
      if ((dueNum - Date.parse(`${anchor}T00:00:00Z`)) / 86_400_000 > DUE_DATE_HORIZON_DAYS) {
        invalidBackup(`任务「${short(task.name)}」打卡跨度超过 10 年上限`)
      }
    }
  }

  for (const [taskId, state] of Object.entries(data.global.microActions ?? {})) {
    if (state.taskId !== taskId) invalidBackup(`微行动状态键与任务 ID 不一致：${short(taskId)}`)
    if (!taskIds.has(taskId)) invalidBackup(`微行动状态引用了不存在的任务：${short(taskId)}`)
  }

  const checkinIds = new Set<string>()
  for (const checkin of checkins) {
    if (checkinIds.has(checkin.checkinId)) invalidBackup(`打卡记录 ID 重复：${short(checkin.checkinId)}`)
    checkinIds.add(checkin.checkinId)
    if (!taskIds.has(checkin.taskId)) invalidBackup(`打卡记录「${short(checkin.checkinId)}」引用了不存在的任务`)
    if (!isIsoDate(checkin.date)) invalidBackup(`打卡日期非法：${short(checkin.date)}`)
    if (checkin.checkinId !== `${checkin.taskId}|${checkin.date}`) invalidBackup('打卡记录键与任务/日期不一致')
    if (!Number.isFinite(Date.parse(checkin.checkedAt))) invalidBackup('打卡时间戳非法')
  }

  const memoryKeys = new Set<string>()
  for (const memory of memories) {
    if (memoryKeys.has(memory.key)) invalidBackup(`记忆键重复：${short(memory.key)}`)
    memoryKeys.add(memory.key)
    if (!Number.isFinite(memory.createdAt) || memory.createdAt < 0) invalidBackup(`记忆「${short(memory.key)}」时间戳非法`)
  }
}

/** 校验任意输入为可恢复的备份文档（完整 schema + 语义一致性）。 */
export function validateBackupDocument(raw: unknown, maxBytes = BACKUP_MAX_BYTES): BackupDocument {
  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    invalidBackup('无法序列化为 JSON')
  }
  if (serialized === undefined) invalidBackup('不是有效对象')
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new BackupError('backup_too_large', `备份文件过大（上限 ${Math.floor(maxBytes / (1024 * 1024))} MB）`)
  }
  const parsed = BackupDocumentSchema.safeParse(raw)
  if (!parsed.success) invalidBackup(firstIssue(parsed.error))
  const doc = parsed.data as unknown as BackupDocument
  assertBackupSemantics(doc.data)
  return doc
}

// ===== 文件名/路径安全 =====

const SNAPSHOT_ID_RE = /^snap-\d{8}T\d{9}Z-[a-z0-9]{8}$/
const SNAPSHOT_FILE_RE = /^(snap-\d{8}T\d{9}Z-[a-z0-9]{8})\.json$/

function isSnapshotId(id: string): boolean {
  return SNAPSHOT_ID_RE.test(id)
}

export interface BackupServiceOptions {
  readonly store: XingyuanStore
  /** 快照目录（通常是 ~/.dsh/xingyuan/snapshots）。 */
  readonly dir: string
  /** 保留快照份数；缺省 20，夹取到 [1, 200]。 */
  readonly keep?: number
  readonly maxBytes?: number
  /** 测试可注入时钟（确定性排序）。 */
  readonly now?: () => Date
}

export interface BackupListPayload {
  readonly snapshots: BackupSnapshotMeta[]
  readonly keep: number
}

export interface DestructiveOutcome<T> {
  readonly result: T
  readonly snapshotId?: string
}

export interface BackupService {
  readonly keep: number
  readonly dir: string
  /** 与恢复/破坏性操作共用串行队列：不会在别的恢复写到一半时导出撕裂数据。 */
  exportDocument(): Promise<BackupDocument>
  listSnapshots(): Promise<BackupListPayload>
  createManualSnapshot(): Promise<BackupSnapshotMeta>
  runDestructive<T>(reason: DestructiveReason, operation: () => Promise<T>): Promise<DestructiveOutcome<T>>
  restoreSnapshot(id: string): Promise<RestoreReceipt>
  importDocument(raw: unknown): Promise<RestoreReceipt>
}

function clampKeep(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return SNAPSHOT_KEEP_DEFAULT
  return Math.min(SNAPSHOT_KEEP_MAX, Math.max(1, Math.round(value)))
}

function compactTime(iso: string): string {
  return iso.replace(/[-:.]/g, '')
}

export function createBackupService(options: BackupServiceOptions): BackupService {
  const { store } = options
  const dir = options.dir
  const keep = clampKeep(options.keep)
  const maxBytes = options.maxBytes ?? BACKUP_MAX_BYTES
  const now = options.now ?? (() => new Date())

  function readPrefs(): BackupPrefs {
    const prefs = store.prefs()
    const ui = store.uiPrefs()
    return {
      memoryInjectLimit: prefs.memoryInjectLimit,
      confirmLang: prefs.confirmLang,
      tabVisibilityMode: ui.tabVisibilityMode,
      hiddenTabs: normalizeHiddenTabs(ui.hiddenTabs),
    }
  }

  function buildDocument(kind: BackupSourceKind, source: BackupSource): BackupDocument {
    const domain = store.domain
    const global = structuredClone(domain.global.get())
    const wishes: WishRecord[] = []
    for (const [, record] of domain.table('wishes').entries()) wishes.push(structuredClone(record))
    const tasks: TaskRecord[] = []
    for (const [, record] of domain.table('tasks').entries()) tasks.push(structuredClone(record))
    const checkins: CheckinRecord[] = []
    for (const [, record] of domain.table('checkins').entries()) checkins.push(structuredClone(record))
    const memories: MemoryRecord[] = []
    for (const [, record] of domain.table('memories').entries()) memories.push(structuredClone(record))
    wishes.sort((a, b) => a.wishId.localeCompare(b.wishId))
    tasks.sort((a, b) => a.taskId.localeCompare(b.taskId))
    checkins.sort((a, b) => a.checkinId.localeCompare(b.checkinId))
    memories.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key))
    return {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt: now().toISOString(),
      source,
      data: { global, tables: { wishes, tasks, checkins, memories } },
      prefs: readPrefs(),
    }
  }

  function serializeDocument(doc: BackupDocument): string {
    // 导出/拼接自动快照自身也必须满足导入的全部语义准入（记录数上限、引用、地平线等）：
    // 否则应用自己写出的备份可能导不回来，pre-restore 安全快照也会失去可恢复性。
    assertBackupSemantics(doc.data)
    const text = JSON.stringify(doc)
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new BackupError('backup_too_large', `备份数据过大（上限 ${Math.floor(maxBytes / (1024 * 1024))} MB），无法安全保存/恢复`)
    }
    return text
  }

  function metaOf(id: string, doc: BackupDocument, bytes: number): BackupSnapshotMeta {
    return { id, createdAt: doc.createdAt, bytes, source: doc.source, counts: countsOf(doc.data.tables) }
  }

  async function pruneSnapshots(protectedId: string): Promise<void> {
    let names: string[]
    try {
      names = (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter((name) => SNAPSHOT_FILE_RE.test(name))
        .sort()
    } catch {
      return
    }
    // 本次刚写入的快照永不参与淘汰：时钟回拨或同毫秒时，当前安全快照仍必须留在磁盘上，
    // 否则接口返回的 snapshotId 会指向已被轮转删除的文件。
    const protectedFile = `${protectedId}.json`
    const candidates = names.filter((name) => name !== protectedFile)
    const excess = names.length - keep
    for (let index = 0; index < excess; index++) {
      const victim = candidates[index]
      if (victim === undefined) break
      await unlink(join(dir, victim)).catch(() => undefined)
    }
  }

  async function writeDocument(doc: BackupDocument): Promise<BackupSnapshotMeta> {
    const text = serializeDocument(doc)
    const id = `snap-${compactTime(doc.createdAt)}-${randomUUID().slice(0, 8)}`
    const target = join(dir, `${id}.json`)
    const temp = join(dir, `.${id}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 })
      await rename(temp, target)
    } catch {
      await unlink(temp).catch(() => undefined)
      throw new BackupError('backup_failed', '创建备份失败，本次操作已中止（数据未改动）')
    }
    await pruneSnapshots(id)
    return metaOf(id, doc, Buffer.byteLength(text, 'utf8'))
  }

  async function writeSnapshot(source: BackupSource): Promise<BackupSnapshotMeta> {
    const doc = buildDocument(source.kind, source)
    return writeDocument(doc)
  }

  async function readSnapshotDocument(id: string): Promise<BackupDocument> {
    if (!isSnapshotId(id)) throw new BackupError('backup_not_found', '找不到该快照，可能已被清理')
    const file = join(dir, `${id}.json`)
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch {
      throw new BackupError('backup_not_found', '找不到该快照，可能已被清理')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new BackupError('invalid_backup', '快照文件已损坏，无法恢复')
    }
    return validateBackupDocument(parsed, maxBytes)
  }

  async function listSnapshots(): Promise<BackupListPayload> {
    let entries: Array<{ name: string; bytes: number }>
    try {
      entries = []
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const match = SNAPSHOT_FILE_RE.exec(entry.name)
        if (match === null) continue
        const info = await stat(join(dir, entry.name)).catch(() => undefined)
        if (info === undefined || info.size > maxBytes) continue
        entries.push({ name: `${match[1]!}.json`, bytes: info.size })
      }
    } catch {
      return { snapshots: [], keep }
    }
    const snapshots: BackupSnapshotMeta[] = []
    for (const entry of entries) {
      try {
        const text = await readFile(join(dir, entry.name), 'utf8')
        const parsed = JSON.parse(text) as unknown
        const doc = validateBackupDocument(parsed, maxBytes)
        snapshots.push(metaOf(entry.name.slice(0, -'.json'.length), doc, bufferBytes(text)))
      } catch {
        // 单份快照损坏/超限不拖垮列表：恢复入口也不可选中它（列表只展示可读快照）
      }
    }
    snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    return { snapshots, keep }
  }

  function bufferBytes(text: string): number {
    return Buffer.byteLength(text, 'utf8')
  }

  function prefsEqual(left: BackupPrefs, right: BackupPrefs): boolean {
    const leftTabs = [...normalizeHiddenTabs(left.hiddenTabs)].sort().join(',')
    const rightTabs = [...normalizeHiddenTabs(right.hiddenTabs)].sort().join(',')
    return left.memoryInjectLimit === right.memoryInjectLimit
      && left.confirmLang === right.confirmLang
      && left.tabVisibilityMode === right.tabVisibilityMode
      && leftTabs === rightTabs
  }

  async function applyPrefs(prefs: BackupPrefs): Promise<void> {
    const hiddenTabs = normalizeHiddenTabs(prefs.hiddenTabs)
    const patch: PrefPatch = {
      memoryInjectLimit: prefs.memoryInjectLimit,
      confirmLang: prefs.confirmLang,
      tabVisibilityMode: prefs.tabVisibilityMode,
      hiddenTabs,
    }
    await store.setPrefs(patch)
    const current = store.prefs()
    const ui = store.uiPrefs()
    const tabsEqual = [...normalizeHiddenTabs(ui.hiddenTabs)].sort().join(',') === [...hiddenTabs].sort().join(',')
    if (
      current.memoryInjectLimit !== prefs.memoryInjectLimit
      || current.confirmLang !== prefs.confirmLang
      || ui.tabVisibilityMode !== prefs.tabVisibilityMode
      || !tabsEqual
    ) {
      throw new BackupError('restore_failed', '偏好设置未被宿主接受，恢复已中止')
    }
  }

  async function replaceDomain(data: BackupData): Promise<void> {
    // global 的读-改-写统一走 mutateGlobal 队列（与画像/颜色/微行动写互斥）：
    // 恢复等待在途 global 写结算后再落定，后续写基于恢复后的 global，避免陈旧快照整包覆盖
    await mutateGlobal(store, async () => {
      await replaceTables(data)
      return data.global
    })
  }

  async function replaceTables(data: BackupData): Promise<void> {
    const domain = store.domain
    const memories = domain.table('memories')
    for (const key of [...memories.keys()]) await memories.delete(key)
    for (const memory of data.tables.memories) await memories.put(memory.key, memory)

    const checkins = domain.table('checkins')
    for (const key of [...checkins.keys()]) await checkins.delete(key)
    for (const checkin of data.tables.checkins) await checkins.put(checkin.checkinId, checkin)

    const tasks = domain.table('tasks')
    for (const key of [...tasks.keys()]) await tasks.delete(key)
    for (const task of data.tables.tasks) await tasks.put(task.taskId, task)

    const wishes = domain.table('wishes')
    for (const key of [...wishes.keys()]) await wishes.delete(key)
    for (const wish of data.tables.wishes) await wishes.put(wish.wishId, wish)

  }

  async function restoreLockedUnlocked(doc: BackupDocument): Promise<RestoreReceipt> {
    // 先给当前数据拍一份完整快照：既供失败回滚，也让用户可撤销「恢复错文件」
    const current = buildDocument('pre-restore', { kind: 'pre-restore', code: 'pre-restore' })
    const safetySnapshot = await writeDocument(current)
    try {
      await applyPrefs(doc.prefs)
      await replaceDomain(doc.data)
    } catch (error) {
      try {
        await replaceDomain(current.data)
        // 仅在确实偏离恢复前偏好时回写：setPrefs 在宿主不可用时可能直接 reject 且未改动任何偏好
        if (!prefsEqual(readPrefs(), current.prefs)) await applyPrefs(current.prefs)
      } catch (rollbackError) {
        throw new BackupError(
          'restore_rollback_failed',
          `恢复失败且自动回滚未完成，请用最近的快照手动恢复：${messageOf(error)} / 回滚：${messageOf(rollbackError)}`,
        )
      }
      throw new BackupError('restore_failed', `恢复失败，已回滚到恢复前状态：${messageOf(error)}`)
    }
    return {
      safetySnapshot,
      counts: countsOf(doc.data.tables),
      prefsRestored: true,
      sourceCreatedAt: doc.createdAt,
    }
  }

  return {
    keep,
    dir,
    exportDocument(): Promise<BackupDocument> {
      return runStoreExclusive(store, async () => {
        const doc = buildDocument('manual', { kind: 'manual', code: 'manual' })
        // 导出前按导入上限自检：导出的文件必须能原样导入回来（保证「导得出 = 导得回」）
        serializeDocument(doc)
        return doc
      })
    },
    listSnapshots,
    createManualSnapshot(): Promise<BackupSnapshotMeta> {
      return runStoreExclusive(store, () => writeSnapshot({ kind: 'manual', code: 'manual' }))
    },
    runDestructive<T>(reason: DestructiveReason, operation: () => Promise<T>): Promise<DestructiveOutcome<T>> {
      // 直接在 store 独占队列上取位置：快照构建、写入与随后的破坏性操作原子相对所有
      // 普通写（打卡/新建/保存等）。备份动作与普通写共用同一条 FIFO，不再有第二条队列
      // 造成「持有锁等另一队列」的死锁或后发写入插入快照与删除之间的窗口。
      return runStoreExclusive(store, async () => {
        const source: BackupSource = { kind: 'auto', code: reason.code, ...(reason.detail !== undefined && reason.detail !== '' ? { detail: reason.detail } : {}) }
        const meta = await writeSnapshot(source)
        const result = await operation()
        return { result, snapshotId: meta.id }
      })
    },
    restoreSnapshot(id: string): Promise<RestoreReceipt> {
      return runStoreExclusive(store, async () => {
        const doc = await readSnapshotDocument(id)
        return restoreLockedUnlocked(doc)
      })
    },
    importDocument(raw: unknown): Promise<RestoreReceipt> {
      let doc: BackupDocument
      try {
        doc = validateBackupDocument(raw, maxBytes)
      } catch (error) {
        return Promise.reject(error)
      }
      // 校验在锁外完成；取得锁后从安全快照开始独占整个替换/回滚过程。
      return runStoreExclusive(store, () => restoreLockedUnlocked(doc))
    },
  }
}
