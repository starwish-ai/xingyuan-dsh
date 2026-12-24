/**
 * 星愿业务操作：工具面与 /xingyuan/* 路由共用的领域逻辑。
 * 口径唯一来源：机会日/达标/复活判定全部走 opportunity.ts。
 */
import type { CheckinRecord, MemoryRecord, TaskRecord, WishRecord, XingyuanGlobal, XingyuanStore } from './domain.js'
import { COACH_STYLES } from './domain.js'
import { runStoreExclusive } from './write-lock.js'
import { CATEGORY_COLOR_KEYS } from './category-color.js'
import {
  addDays,
  calculateOpportunityDates,
  calculateRequiredDays,
  findFirstUncheckedOpportunityDate,
  isIsoDate,
  isTaskDone,
  shouldRestartFromExpired,
  todayIso,
} from './opportunity.js'
export type Wish = WishRecord
export type Task = TaskRecord

/** 周期中文标签（工具回包/卡片/上下文共用）。 */
export const CYCLE_LABELS: Record<Task['checkInCycle'], string> = {
  once: '仅一次',
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
}

/** 周期英文标签（确认卡 en 文案专用——确认卡是插件原生文案面，不依赖模型转述）。 */
export const CYCLE_LABELS_EN: Record<Task['checkInCycle'], string> = {
  once: 'once',
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
}

export interface DayPlan {
  readonly date: string
  readonly items: readonly DayItem[]
}

export interface DayItem {
  readonly task: Task
  readonly wish?: Wish
  readonly checked: boolean
  readonly canCheckIn: boolean
  readonly canCancel: boolean
}

/** 任务勾选集合：O(1) 判存在。 */
export function checkedDatesOf(store: XingyuanStore, taskId: string): Set<string> {
  const dates = new Set<string>()
  for (const [, record] of store.domain.table('checkins').entries()) {
    if (record.taskId === taskId) dates.add(record.date)
  }
  return dates
}

/** 锚点日：领取日，无领取日为创建日。 */
export function anchorOf(task: Task): string {
  return task.claimDate ?? task.createdAt.slice(0, 10)
}

/**
 * 承诺口径判定：任务是否已领取。未领取（pending）任务处于「候选池」而非行动承诺，
 * 不进入今日待打卡/今日完成率/日历完成判定的统计，也不进愿望进度分母、不拖累完成率，
 * 但会拦住愿望达成（见 wishProgressFromAgg；2026-08/09 口径，见 AGENTS.md §10 决策 11）。
 */
export function isClaimed(task: Task): boolean {
  return task.status !== 'pending'
}

/** 打卡计数索引：读侧新鲜化（计划/图表）共用，一次全表扫描得全部任务计数。 */
export function checkinCountIndex(store: XingyuanStore): Map<string, number> {
  const index = new Map<string, number>()
  for (const [, record] of store.domain.table('checkins').entries()) {
    index.set(record.taskId, (index.get(record.taskId) ?? 0) + 1)
  }
  return index
}

/**
 * 域表 update 的存在性闸门（写路径共用）。
 *
 * 宿主 dsh-storage-domain 的 `update` 在缺键时**先抛 `DomainError('missing-key')`、
 * 根本不调用回调**（domain.d.ts 的 @throws 契约 + 实现首行），所以回调里判
 * `current === undefined` 在真实宿主上永不可达。不接这一层，「记录已被并发删除」
 * 「id 是模型编的」这类路径就会以无 code 的英文异常抛给模型与页面——工具回包与
 * HTTP 错误码全丢（本仓库口径是「稳定 code 供客户端本地化」，见 §5.9）。
 *
 * 用 thunk 包一层而不是改 update 的签名：保留原调用的上下文类型推导，
 * 回调里的字面量联合（status/closedReason 等）不会在泛型边界上被拓宽。
 */
async function mapMissingKey<T>(run: () => Promise<T>, notFound: () => ToolError): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if ((error as { code?: unknown }).code === 'missing-key') throw notFound()
    throw error
  }
}

/** 同上，但缺键视为「该记录已不在」而静默跳过——派生量同步（愿望进度联动）用。 */
async function ignoreMissingKey(run: () => Promise<unknown>): Promise<void> {
  try {
    await run()
  } catch (error) {
    if ((error as { code?: unknown }).code === 'missing-key') return
    throw error
  }
}

/** 重算并写回任务状态/进度（打卡、取消打卡、更新、领取后调用）。 */
async function syncTaskProgressUnlocked(store: XingyuanStore, taskId: string, today = todayIso()): Promise<Task> {
  return mapMissingKey(
    () => store.domain.table('tasks').update(taskId, (task) => syncTaskValue(store, task, today)),
    () => new ToolError(`任务不存在或已被删除：${taskId}`, 'not_found', { taskId }),
  )
}

/** 纯函数版状态推进（供 update 内使用）；counts 为可选的预聚合打卡计数。 */
function syncTaskValue(store: XingyuanStore, task: Task, today: string, counts?: Map<string, number>): Task {
  const completed = counts !== undefined ? counts.get(task.taskId) ?? 0 : countCheckins(store, task.taskId)
  const next: Task = { ...task, completedDays: completed }
  if (isTaskDone(next.requiredDays, completed)) {
    return { ...next, status: 'closed', closedReason: 'achieved' }
  }
  if (next.status === 'in_progress' && next.dueDate && next.dueDate < today) {
    return { ...next, status: 'closed', closedReason: 'expired' }
  }
  if (
    next.status === 'closed'
    && next.closedReason === 'achieved'
    && !isTaskDone(next.requiredDays, completed)
  ) {
    // 取消打卡导致不再达标（仅达成关闭可被取消打卡拉回进行中；过期关闭须延长截止日复活）
    return { ...next, status: 'in_progress', closedReason: undefined }
  }
  return next
}

function countCheckins(store: XingyuanStore, taskId: string): number {
  let n = 0
  for (const [, record] of store.domain.table('checkins').entries()) {
    if (record.taskId === taskId) n++
  }
  return n
}

// ===== 愿望（创建/更新唯一写路径；工具面与路由面共用）=====

/** 分类名约束（2-6 字符）；工具面确认前预检与落库校验同源，避免「确认后才失败」。 */
export function validateCategoryName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length < 2 || trimmed.length > 6) {
    throw new ToolError(`分类名需 2-6 个字符：「${name}」`, 'bad_category_name', { name })
  }
  return trimmed
}

/** 颜色键白名单校验；空串/空白视为未提供。 */
export function validateColorKey(colorKey: string | undefined | null): string | undefined {
  const key = colorKey?.trim() || undefined
  if (key === undefined) return undefined
  if (!(CATEGORY_COLOR_KEYS as readonly string[]).includes(key)) {
    throw new ToolError(`未知颜色键：${key}`, 'bad_color_key', { colorKey: key })
  }
  return key
}

/** 预计完成日期校验（对齐 Web WishForm 口径：yyyy-MM-dd 且不得早于今天）。 */
export function validateEstimatedDate(value: string | undefined, today: string): void {
  const v = value?.trim() || undefined
  if (v === undefined) return
  if (!isIsoDate(v)) throw new ToolError(`预计完成日期格式错误或不是真实日期，请使用 yyyy-MM-dd：${value}`, 'bad_date', { date: value })
  if (v < today) throw new ToolError('预计完成日期不能早于今天', 'due_past')
}

/** 可选文本字段归一：「」/纯空白 = 清除意图 → undefined；其余原样返回。 */
function cleanOptionalText(value: string | undefined | null): string | undefined {
  return value !== undefined && value !== null && value.trim() !== '' ? value : undefined
}

/** 愿望记录工厂（创建与更新共用；校验同源）。 */
/**
 * 愿望标题校验（写路径唯一口径）：去空白后非空、不超 50 字。
 * 工具面在弹确认卡**之前**调用它，避免用户白确认一次才发现字段不合法。
 */
export function validateWishTitle(raw: string): string {
  const title = raw.trim()
  if (title === '') throw new ToolError('标题不能为空', 'missing_field', { field: 'title' })
  if (title.length > 50) throw new ToolError('标题不能超过 50 字符（当前 ' + String(title.length) + ' 字）', 'title_too_long', { length: title.length })
  return title
}

/** 任务名校验（写路径唯一口径）：去空白后非空、不超 100 字（与 domain 的 max(100) 同界）。 */
export function validateTaskName(raw: string): string {
  const name = raw.trim()
  if (name === '') throw new ToolError('任务名称不能为空', 'missing_field', { field: 'name' })
  if (name.length > 100) throw new ToolError('任务名不能超过 100 字符（当前 ' + String(name.length) + ' 字）', 'name_too_long', { length: name.length })
  return name
}

function buildWishValue(
  store: XingyuanStore,
  base: Pick<WishRecord, 'wishId' | 'progress' | 'totalRequiredDays' | 'totalCompletedDays' | 'archived' | 'createdAt'>,
  input: {
    title: string
    categoryName: string
    colorKey?: string
    description?: string
    estimatedCompletionDate?: string
  },
  today: string,
): WishRecord {
  const title = validateWishTitle(input.title)
  const categoryName = validateCategoryName(input.categoryName)
  const colorKey = validateColorKey(input.colorKey)
  const description = cleanOptionalText(input.description)
  const estimatedCompletionDate = cleanOptionalText(input.estimatedCompletionDate)
  if (estimatedCompletionDate !== undefined) validateEstimatedDate(estimatedCompletionDate, today)
  return {
    ...base,
    title,
    categoryName,
    ...(colorKey !== undefined ? { colorKey } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(estimatedCompletionDate !== undefined ? { estimatedCompletionDate } : {}),
  }
}

/**
 * 创建愿望（唯一写路径）：字段校验同源（格式/非过去、分类名长度、颜色键白名单），
 * 进度基线为零。工具面与路由面共用。
 */
async function createWishUnlocked(
  store: XingyuanStore,
  input: Pick<WishRecord, 'title' | 'categoryName'> & Partial<Pick<WishRecord, 'colorKey' | 'description' | 'estimatedCompletionDate'>>,
  today = todayIso(),
): Promise<WishRecord> {
  const wish = buildWishValue(store, {
    wishId: store.newId(),
    progress: 0,
    totalRequiredDays: 0,
    totalCompletedDays: 0,
    archived: false,
    createdAt: `${today}T00:00:00`,
  }, input, today)
  await store.domain.table('wishes').put(wish.wishId, wish)
  return wish
}

/**
 * 更新愿望（唯一写路径）：部分更新 + 可清空。
 * - undefined = 未提及，保留原值（部分更新原则）；
 * - 空串/纯空白 = 清除该可选字段（与分类颜色覆盖「空串=清除」同一约定）；
 * - title / categoryName 为必持字段，清空即报错。
 */
async function updateWishUnlocked(
  store: XingyuanStore,
  wishId: string,
  patch: Partial<Pick<WishRecord, 'title' | 'description' | 'categoryName' | 'colorKey' | 'estimatedCompletionDate'>>,
  today = todayIso(),
): Promise<WishRecord> {
  return mapMissingKey(() => store.domain.table('wishes').update(wishId, (existing) => {
    // 剥离三个可清空键，避免旧值经 base 展开混回清除后的记录
    const { colorKey: _oldColor, description: _oldDesc, estimatedCompletionDate: _oldEta, ...base } = existing
    const patchTitle = patch.title !== undefined ? patch.title : existing.title
    const categoryName = patch.categoryName !== undefined ? validateCategoryName(patch.categoryName) : existing.categoryName
    const colorKey = patch.colorKey !== undefined ? validateColorKey(patch.colorKey) : existing.colorKey
    const description = patch.description !== undefined ? cleanOptionalText(patch.description) : existing.description
    let estimatedCompletionDate = existing.estimatedCompletionDate
    if (patch.estimatedCompletionDate !== undefined) {
      estimatedCompletionDate = cleanOptionalText(patch.estimatedCompletionDate)
      if (estimatedCompletionDate !== undefined) validateEstimatedDate(estimatedCompletionDate, today)
    }
    return buildWishValue(store, base, {
      title: patchTitle,
      categoryName,
      colorKey,
      description,
      estimatedCompletionDate,
    }, today)
  }), () => new ToolError(`愿望不存在：${wishId}`, 'not_found', { wishId }))
}

/** 愿望进度聚合槽：required/completed 只累计已领取任务；pendingCount 候选数；claimedCount 已领取数。 */
interface WishProgressAgg {
  required: number
  completed: number
  pendingCount: number
  claimedCount: number
}

function emptyWishProgressAgg(): WishProgressAgg {
  return { required: 0, completed: 0, pendingCount: 0, claimedCount: 0 }
}

/**
 * 承诺口径分区折叠（isClaimed 单一谓词的唯一折叠处，§10 决策 11）：
 * 写路径 syncWishProgress、读侧 freshWishes 分桶与 claimedDaysSum 共用，禁各处再写分区判断。
 */
function foldTaskIntoAgg(agg: WishProgressAgg, task: Task): void {
  if (isClaimed(task)) {
    agg.required += task.requiredDays
    agg.completed += task.completedDays
    agg.claimedCount += 1
  } else {
    agg.pendingCount += 1
  }
}

/** 承诺口径分区聚合（单槽求和版）。 */
function aggregateWishProgress(tasks: Iterable<Task>): WishProgressAgg {
  const agg = emptyWishProgressAgg()
  for (const task of tasks) foldTaskIntoAgg(agg, task)
  return agg
}

/**
 * 愿望进度与达成判定（唯一公式，写路径 syncWishProgress 与读侧 freshWishes 共用）：
 * - 进度 = 已领取任务应打天数完成率，floor 而非 round——round 曾使 249/250 显示 100% 并提前归档；
 * - 未领取候选不进比率（承诺口径，§5.2 规则 7）：领取前不拖累进度，删除候选也不抬高进度；
 * - 达成 = 进度 100% 且无未处理候选：满进度而有候选时愿望停在「待结算」（settled），
 *   收尾（领取继续或删除收尾）是用户的决定，不得由系统代结；
 * - 计划中（planning）= 无任何已领取任务：三态展示位与闸门同公式产出，消费侧不重建。
 */
function wishProgressFromAgg(agg: WishProgressAgg): { progress: number; archived: boolean; settled: boolean; planning: boolean } {
  const progress = agg.required > 0 ? Math.min(100, Math.floor((agg.completed / agg.required) * 100)) : 0
  const archived = progress >= 100 && agg.pendingCount === 0
  return { progress, archived, settled: progress >= 100 && agg.pendingCount > 0, planning: agg.claimedCount === 0 }
}

/** 已领取任务的应打/已打天数汇总（承诺口径求和，taskCompletionRate 图与进度公式同族）。 */
export function claimedDaysSum(tasks: Iterable<Task>): { required: number; completed: number } {
  const { required, completed } = aggregateWishProgress(tasks)
  return { required, completed }
}

/** 愿望进度重算（承诺口径）：分母只计已领取任务的应打/已打汇总，progress = 完成率百分比。 */
async function syncWishProgressUnlocked(store: XingyuanStore, wishId: string): Promise<void> {
  const wishTasks: Task[] = []
  for (const [, task] of store.domain.table('tasks').entries()) {
    if (task.wishId === wishId) wishTasks.push(task)
  }
  const agg = aggregateWishProgress(wishTasks)
  const { progress, archived } = wishProgressFromAgg(agg)
  // 派生量同步：愿望已被并发删除时静默跳过（业务事实已在别处落库，不该反过来让
  // 打卡/领取动作失败——那会让「打卡已持久化却回包报错」的窗口扩大）
  await ignoreMissingKey(() => store.domain.table('wishes').update(wishId, (wish) => ({
    ...wish,
    totalRequiredDays: agg.required,
    totalCompletedDays: agg.completed,
    progress,
    archived,
  })))
}

/**
 * 只读新鲜化：按今日重算任务状态（不落库——落库仍只发生在写路径）。
 * 跨日陈旧（截止关闭等）由读侧消除，模型与页面看到的状态恒为最新。
 * counts 传预聚合计数（checkinCountIndex）可避免批量读时逐任务全表扫描。
 */
export function freshTask(store: XingyuanStore, task: Task, today = todayIso(), counts?: Map<string, number>): Task {
  return syncTaskValue(store, task, today, counts)
}

/**
 * 新鲜化愿望视图：库存记录 + 派生的承诺口径展示字段。
 * pendingCount/settled/planning 与 progress/archived 同源（aggregateWishProgress +
 * wishProgressFromAgg 唯一公式族），展示面（API/事件/工具回包）直接消费，
 * 禁止各自用 `progress>=100 && 有候选` 或任务状态谓词重建闸门与三态。
 */
export type WishProgressView = Wish & {
  readonly pendingCount: number
  readonly settled: boolean
  /** 无任何已领取任务（计划中三态位，与页面/工具同一判定源） */
  readonly planning: boolean
}

/**
 * 单遍任务索引的批量新鲜化（O(W+T)）：freshWish 逐个调用是 O(W×T) 嵌套全表扫描，
 * 愿望列表/图表/成长汇总等批量读场景一律走本函数。公式与 syncWishProgress 共用
 * wishProgressFromAgg（承诺口径 + 达成/待结算/计划中谓词单一实现，消费侧不重复判定）。
 */
export function freshWishes(store: XingyuanStore, wishes?: Wish[]): WishProgressView[] {
  const source = wishes ?? [...store.domain.table('wishes').entries()].map(([, wish]) => wish)
  const agg = new Map<string, WishProgressAgg>()
  for (const [, task] of store.domain.table('tasks').entries()) {
    if (task.wishId === undefined) continue
    const entry = agg.get(task.wishId) ?? emptyWishProgressAgg()
    foldTaskIntoAgg(entry, task)
    agg.set(task.wishId, entry)
  }
  return source.map((wish) => {
    const entry = agg.get(wish.wishId) ?? emptyWishProgressAgg()
    const { progress, archived, settled, planning } = wishProgressFromAgg(entry)
    return { ...wish, totalRequiredDays: entry.required, totalCompletedDays: entry.completed, progress, archived, pendingCount: entry.pendingCount, settled, planning }
  })
}

/** 愿望进度快照（只读新鲜计算，不落库）：已领取任务应打/已打汇总 → 完成率（floor 口径）+ 候选/待结算派生位。 */
export function freshWish(store: XingyuanStore, wish: Wish): WishProgressView {
  return freshWishes(store, [wish])[0]!
}

/**
 * 愿望新鲜视图 + 按愿望分桶的新鲜任务（打卡计数经 checkinCountIndex 预聚合）。
 * 愿望详情类场景单一收口：一次调用同得派生位与任务清单，禁消费侧各扫各的。
 * 任务表扫两遍（分桶一遍、freshWishes 折叠一遍）：折叠走 freshWishes 唯一公式路线，
 * 不为省一遍扫描复制聚合逻辑；两遍折叠结果恒等（fold 只读 requiredDays/completedDays/
 * isClaimed 三字段，写路径 syncTaskProgress 已使其与 fresh 态一致）。
 */
export function freshWishesWithTasks(store: XingyuanStore, wishes?: Wish[], today = todayIso()): {
  wishes: WishProgressView[]
  tasksByWish: Map<string, Task[]>
} {
  const counts = checkinCountIndex(store)
  const source = wishes ?? [...store.domain.table('wishes').entries()].map(([, wish]) => wish)
  const ids = new Set(source.map((wish) => wish.wishId))
  const tasksByWish = new Map<string, Task[]>()
  for (const [, task] of store.domain.table('tasks').entries()) {
    if (task.wishId === undefined || !ids.has(task.wishId)) continue
    const bucket = tasksByWish.get(task.wishId) ?? []
    bucket.push(syncTaskValue(store, task, today, counts))
    tasksByWish.set(task.wishId, bucket)
  }
  return { wishes: freshWishes(store, source), tasksByWish }
}

/**
 * 执行一次打卡。返回实际勾选的机会日。
 * - 不传日期：自动勾选今天（含）起最早未勾选机会日；
 *   once 无截止日 → 勾今天（打卡当天即打卡日）。
 * - 指定日期：必须可勾（once 无截止日限今天；其余限机会日内），过去日期即补卡。
 * - 未来日期由调用方先经 HITL 确认（提前打卡 = 承诺当天完成）。
 *
 * 原子性前提（改动前必读）：防同日重复打卡依赖「校验段（checkedDatesOf →
 * checked.has → validateTargetDate）到 checkins.put 之间零 await」——storage-domain
 * 写链在单进程内天然串行化并发 put，双开页签的第二个请求必然看到第一个的写入。
 * 若未来在校验与 put 之间插入任何 await（遥测/审计/事件前置），该竞态即复活
 * （already_checked 语义失效），必须先补互斥再插入。
 */
async function performCheckInUnlocked(
  store: XingyuanStore,
  taskId: string,
  date: string | undefined,
  today = todayIso(),
): Promise<{ date: string; task: Task }> {
  const tasks = store.domain.table('tasks')
  const raw = tasks.get(taskId)
  if (!raw) throw new ToolError(`任务不存在：${taskId}`, 'not_found', { taskId })
  // 写前新鲜化（与页面同一 syncTaskValue 实现）：跨日过期关闭是状态契约，
  // 不得以库内陈旧 status 绕过——补卡须先延长截止日复活（shouldRestartFromExpired）
  const task = syncTaskValue(store, raw, today)
  if (task.status === 'pending') throw new ToolError('任务尚未领取，请先领取任务', 'not_claimed')
  if (task.status === 'closed' && task.closedReason === 'expired') {
    throw new ToolError('任务已过期完结：如需补卡，请先延长截止日使任务重新开始', 'task_closed')
  }
  if (task.status === 'closed') throw new ToolError('任务已达标完结，无需再打卡', 'task_closed')

  const checked = checkedDatesOf(store, taskId)
  const target = date ?? findFirstUncheckedOpportunityDate(anchorOf(task), task.dueDate, task.checkInCycle, checked, today)
  if (!target) throw new ToolError('没有可勾选的打卡日：应打卡的日期已全部完成或截止', 'no_opportunity_left')
  if (checked.has(target)) throw new ToolError(`${target} 已打卡`, 'already_checked', { date: target })
  validateTargetDate(task, target, today)

  const record: CheckinRecord = {
    checkinId: store.checkinKey(taskId, target),
    taskId,
    date: target,
    checkedAt: new Date().toISOString(),
  }
  await store.domain.table('checkins').put(record.checkinId, record)
  const updated = await syncTaskProgress(store, taskId, today)
  if (updated.wishId) await syncWishProgress(store, updated.wishId)
  return { date: target, task: updated }
}

function validateTargetDate(task: Task, target: string, today: string): void {
  // 语义校验与其他写路径同口径：无截止日非一次任务允许任意**真实**日期补记，
  // 但 2026-02-30 这类不存在的日历日期会落进 checkins 表并污染连续性重放
  if (!isIsoDate(target)) throw new ToolError(`日期格式错误或不是真实日期：${target}`, 'bad_date', { date: target })
  if (!task.dueDate && task.checkInCycle === 'once') {
    // once 无截止日：点击打卡即完成，打卡日=操作当天
    if (target !== today) throw new ToolError(`该任务为仅一次任务且未设截止日，只能打卡今天（${today}）`, 'once_today_only', { today })
    return
  }
  if (!task.dueDate) {
    // 无截止日非一次任务无机会日约束：允许任意日期补记（与「无机会日约束」口径一致）
    return
  }
  const opportunities = calculateOpportunityDates(anchorOf(task), task.dueDate, task.checkInCycle)
  if (!opportunities.includes(target)) {
    throw new ToolError(`${target} 不是该任务的打卡日，只能勾选应打卡日期内的日期`, 'not_opportunity_day', { date: target })
  }
}

/** 取消打卡：指定日期撤销；不传日期取消最近一次。 */
async function cancelCheckInUnlocked(
  store: XingyuanStore,
  taskId: string,
  date: string | undefined,
  today = todayIso(),
): Promise<{ date: string; task: Task }> {
  const checkins = store.domain.table('checkins')
  let target = date
  if (!target) {
    let latest: CheckinRecord | undefined
    for (const [, record] of checkins.entries()) {
      if (record.taskId !== taskId) continue
      if (!latest || record.date > latest.date) latest = record
    }
    if (!latest) throw new ToolError('该任务暂无打卡记录', 'no_checkins', { taskId })
    target = latest.date
  }
  const removed = await checkins.delete(store.checkinKey(taskId, target))
  if (!removed) throw new ToolError(`${target} 没有打卡记录`, 'not_found', { date: target })
  const updated = await syncTaskProgress(store, taskId, today)
  if (updated.wishId) await syncWishProgress(store, updated.wishId)
  return { date: target, task: updated }
}

/** 创建任务（requiredDays 由计算器唯一口径得出）。 */
async function createTaskUnlocked(
  store: XingyuanStore,
  input: Pick<Task, 'name' | 'checkInCycle'> & Partial<Pick<Task, 'wishId' | 'hint' | 'dueDate' | 'source' | 'status'>>,
  today = todayIso(),
): Promise<Task> {
  const dueDate = normalizeDue(input.dueDate)
  const name = validateTaskName(input.name)
  if (input.dueDate && input.dueDate < today) throw new ToolError('截止日期不能早于今天', 'due_past')
  if (dueDate !== undefined) assertDueWithinHorizon(dueDate, today)
  if (input.wishId !== undefined && store.domain.table('wishes').get(input.wishId) === undefined) {
    throw new ToolError(`愿望不存在：${input.wishId}`, 'not_found', { wishId: input.wishId })
  }
  const requiredDays = calculateRequiredDays(today, dueDate, input.checkInCycle)
  const task: Task = {
    taskId: store.newId(),
    wishId: input.wishId,
    name,
    hint: input.hint,
    dueDate,
    checkInCycle: input.checkInCycle,
    source: input.source ?? 'ai',
    status: input.status ?? 'pending',
    claimDate: input.status === 'in_progress' ? today : undefined,
    requiredDays,
    completedDays: 0,
    createdAt: `${today}T00:00:00`,
  }
  await store.domain.table('tasks').put(task.taskId, task)
  // 建任务即回写愿望进度（收口在此，调用方无需各自补一步）
  if (task.wishId !== undefined) await syncWishProgress(store, task.wishId)
  return task
}

function normalizeDue(due: string | undefined): string | undefined {
  if (!due) return undefined
  // 语义校验与机会日计算器同一口径（isIsoDate）：2026-02-30 这类不存在的日历日期
  // 在此拒绝——仅查格式会放行，随后序列为空、任务静默变成「无机会日约束」
  if (!isIsoDate(due)) throw new ToolError(`日期格式错误或不是真实日期，请使用 yyyy-MM-dd：${due}`, 'bad_date', { date: due })
  return due
}

/**
 * 截止日地平线（天）：机会日序列按截止日逐期展开（§5.2 口径），远期截止会让
 * 序列物化爆炸——daily + 9999 年 ≈ 290 万格字符串，随今日页/日历/图表每次读
 * 全量重建。10 年地平线足够任何真实习惯，超出直接拒绝（stable code due_too_far）。
 */
export const DUE_DATE_HORIZON_DAYS = 3650

/** 截止日地平线校验（createTask/updateTask 唯一写路径共用）。 */
function assertDueWithinHorizon(dueDate: string, today: string): void {
  const diff = Math.floor((Date.parse(`${dueDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
  if (diff > DUE_DATE_HORIZON_DAYS) {
    throw new ToolError(`截止日期不能超过今天起 10 年：${dueDate}`, 'due_too_far', { date: dueDate })
  }
}

/**
 * 领取任务：pending → in_progress，锚点日=领取日。
 * 应打天数随锚点重算（与机会日序列同一口径）——否则「创建次日领取」后
 * 全部真实机会日勾完也永远达不到 requiredDays，任务无法达标完结。
 * 与 performCheckIn/cancelCheckIn 同为自足式写操作：内部完成进度联动。
 */
async function claimTaskUnlocked(store: XingyuanStore, taskId: string, today = todayIso()): Promise<Task> {
  await mapMissingKey(() => store.domain.table('tasks').update(taskId, (task) => {
    if (task.status !== 'pending') throw new ToolError('只有待领取状态的任务可以领取', 'already_claimed')
    // 截止日已过的待领取任务拒绝领取：锚点=领取日（晚于截止日）时序列为空，
    // 领取即当场过期关闭——与其领成一个「已过期」任务再回复虚假的「进行中」，
    // 不如就地拒绝并指向复活路径（先延长截止日再领取，与工具描述/页面提示同口径）
    if (task.dueDate !== undefined && task.dueDate < today) {
      throw new ToolError(
        `任务「${task.name}」截止日（${task.dueDate}）已过，无法领取——请先延长截止日使任务重新开始`,
        'claim_expired',
        { date: task.dueDate },
      )
    }
    return {
      ...task,
      status: 'in_progress',
      claimDate: today,
      requiredDays: calculateRequiredDays(today, task.dueDate, task.checkInCycle),
    }
  }), () => new ToolError(`任务不存在：${taskId}`, 'not_found', { taskId }))
  // 新鲜化收口（completedDays 复核 + 愿望进度联动）；过期关闭已由上方 claim_expired
  // 前置拒绝，syncTaskValue 的过期分支在此不会触发
  const synced = await syncTaskProgress(store, taskId, today)
  if (synced.wishId !== undefined) await syncWishProgress(store, synced.wishId)
  return synced
}

/**
 * 更新任务（部分更新 + 可清空）：'' （或纯空白）= 清除该字段——
 * hint/dueDate 可清；清除截止日使任务回到「无机会日约束」口径并按锚点重算应打天数。
 * 延长已过期任务的截止日触发重新开始。进度与愿望库存联动在此收口。
 */
async function updateTaskUnlocked(
  store: XingyuanStore,
  taskId: string,
  patch: Partial<Pick<Task, 'name' | 'hint' | 'dueDate' | 'checkInCycle'>>,
  today = todayIso(),
): Promise<Task> {
  const dueClear = patch.dueDate !== undefined && String(patch.dueDate).trim() === ''
  let dueDate: string | undefined
  if (dueClear) {
    dueDate = undefined
  } else if (patch.dueDate !== undefined) {
    dueDate = normalizeDue(patch.dueDate)
    if (dueDate !== undefined && dueDate < today) throw new ToolError('截止日期不能早于今天', 'due_past')
    if (dueDate !== undefined) assertDueWithinHorizon(dueDate, today)
  }
  await mapMissingKey(() => store.domain.table('tasks').update(taskId, (task) => {
    // ''=清除时须真实缺键；undefined=未提及保留原值
    const nextHint = patch.hint !== undefined ? patch.hint.trim() === '' ? undefined : patch.hint : task.hint
    const nextDue = patch.dueDate !== undefined ? dueDate : task.dueDate
    // 先剥离两个可清空键，避免旧值经展开混回「已清除」的合并结果
    const { hint: _oldHint, dueDate: _oldDue, ...rest } = task
    const mergedBase: Task = {
      ...rest,
      name: patch.name !== undefined ? validateTaskName(patch.name) : task.name,
      ...(nextHint !== undefined ? { hint: nextHint } : {}),
      ...(nextDue !== undefined ? { dueDate: nextDue } : {}),
      checkInCycle: patch.checkInCycle ?? task.checkInCycle,
    }
    if (patch.dueDate !== undefined || patch.checkInCycle !== undefined) {
      mergedBase.requiredDays = calculateRequiredDays(anchorOf(mergedBase), mergedBase.dueDate, mergedBase.checkInCycle)
      if (shouldRestartFromExpired(task.status, task.dueDate, today, task.requiredDays, task.completedDays)) {
        return { ...mergedBase, status: 'in_progress', closedReason: undefined }
      }
    }
    return mergedBase
  }), () => new ToolError(`任务不存在：${taskId}`, 'not_found', { taskId }))
  await syncTaskProgress(store, taskId, today)
  const synced = store.domain.table('tasks').get(taskId)!
  if (synced.wishId !== undefined) await syncWishProgress(store, synced.wishId)
  return synced
}

/** 未来 N 天逐日安排（today 页/未来预览共用）。 */
export function planForRange(store: XingyuanStore, start: string, end: string): DayPlan[] {
  // 单遍预聚合：任务新鲜化/机会日集合/打卡计数只算一次——
  // 此前经 planForDay 逐日重扫全表，O(天数×(任务×机会日+打卡表)) 热路径
  const plans: DayPlan[] = []
  const prepared = prepareDayTasks(store)
  for (let d = start; d <= end; d = addDays(d, 1)) plans.push(planFromPrepared(store, d, prepared))
  return plans
}

interface PreparedTask {
  readonly task: Task
  readonly wish?: Wish
  readonly opportunities: ReadonlySet<string>
  /** 仅一次且无截止日的任务：没有机会日序列（随时可做），只在今天有日程面。 */
  readonly resident: boolean
}

/** 任务批量预聚合（新鲜化 + 机会日集合 + 常驻判定），供单日/区间两条读路径共用。 */
function prepareDayTasks(store: XingyuanStore, today = todayIso()): PreparedTask[] {
  const counts = checkinCountIndex(store)
  const wishes = store.domain.table('wishes')
  const prepared: PreparedTask[] = []
  for (const [, raw] of store.domain.table('tasks').entries()) {
    const task = syncTaskValue(store, raw, today, counts)
    const resident = task.checkInCycle === 'once' && task.dueDate === undefined
      && (task.status === 'pending'
        || task.status === 'in_progress'
        || (task.status === 'closed' && task.closedReason === 'achieved'))
    prepared.push({
      task,
      wish: task.wishId !== undefined ? wishes.get(task.wishId) : undefined,
      opportunities: new Set(calculateOpportunityDates(anchorOf(task), task.dueDate, task.checkInCycle)),
      resident,
    })
  }
  return prepared
}

function planFromPrepared(store: XingyuanStore, date: string, prepared: readonly PreparedTask[], today = todayIso()): DayPlan {
  const items: DayItem[] = []
  for (const { task, wish, opportunities, resident } of prepared) {
    const checked = store.domain.table('checkins').get(store.checkinKey(task.taskId, date)) !== undefined
    // 达标关闭的任务不再出现在日程面；唯一例外保留撤销/回看入口：
    // 当天有打卡记录的——最后一个机会日打卡即达标关闭，行若凭空消失，
    // 用户会看到「打完卡今日计数反而变少」；完成区保留撤销入口，取消该打卡
    // 本就会经新鲜化自动复活任务，语义自洽。
    // once 无截止日任务无此例外：打卡当天以 checked 行留在完成区可撤销，
    // 次日起（closed+achieved 且未勾当天）一律退出日程面——否则会以「待打卡」
    // 僵尸行混入今日承诺尺度：禁用按钮、占进度分母、永久挡住「今天全部完成」
    // （撤销入口仍在任务详情页与打卡当天日历面板，不依赖今日页常驻）。
    if (task.status === 'closed' && task.closedReason === 'achieved' && !checked) continue
    // 落位判定：有机会日序列按序列；常驻任务只在今天出现（它的打卡语义只有今天合法）
    if (!opportunities.has(date) && !(resident && date === today)) continue
    items.push({
      task,
      wish,
      checked,
      canCheckIn: !checked && task.status === 'in_progress',
      canCancel: checked,
    })
  }
  items.sort((a, b) => a.task.name.localeCompare(b.task.name))
  return { date, items }
}

/**
 * 单日安排：机会日落位 + 打卡状态。
 * 任务先经只读新鲜化（跨日过期关闭在读侧消除），按钮态与写路径校验同口径：
 * 仅进行中任务可勾——待领取须先领取；已完结（含过期关闭）不可勾，取消打卡不受限。
 */
export function planForDay(store: XingyuanStore, date: string): DayPlan {
  return planFromPrepared(store, date, prepareDayTasks(store))
}

/**
 * 分类改名（工具面与页面动作唯一写路径）：批量迁移同名愿望，
 * global 颜色覆盖键同步迁移——旧键不再可达，不迁即孤儿。
 * 返回改名后的愿望记录（供事件补发）；覆盖迁移与愿望是否存在解耦
 * （分类管理面板允许存在零愿望的纯覆盖分类）。
 */
async function renameCategoryUnlocked(store: XingyuanStore, oldName: string, newName: string): Promise<Wish[]> {
  // 新名必须先过分类名口径：本用例逐条 put，漏校验会让写路径闸门在循环中途
  // 抛 invalid_record——前 N 个愿望已改名、其余未改、颜色覆盖键迁移根本不执行，
  // 留下一个无回滚的半改状态（工具面另有一处同源预检，见 tools.ts 的确认前校验）。
  validateCategoryName(newName)
  const renamed: Wish[] = []
  for (const [key, wish] of store.domain.table('wishes').entries()) {
    if (wish.categoryName !== oldName) continue
    const next = { ...wish, categoryName: newName }
    await store.domain.table('wishes').put(key, next)
    renamed.push(next)
  }
  // 覆盖键迁移经串行队列：与页面颜色覆盖/画像写并发互不覆盖
  await mutateGlobal(store, (global) => {
    const overrides = { ...(global.categoryColors ?? {}) }
    if (overrides[oldName] === undefined) return global
    overrides[newName] = overrides[oldName]!
    delete overrides[oldName]
    return { ...global, categoryColors: overrides }
  })
  return renamed
}

/**
 * 分类是否存在：同名愿望 ∪ 颜色覆盖键。改名与配色两条路径共用这一口径——
 * 「零愿望但设过色」的纯覆盖分类在页面分类面板里是合法对象，工具面不得当它不存在。
 */
export function categoryExists(store: XingyuanStore, name: string): boolean {
  for (const [, wish] of store.domain.table('wishes').entries()) {
    if (wish.categoryName === name) return true
  }
  return store.domain.global.get().categoryColors?.[name] !== undefined
}

/**
 * 设置或清除分类颜色覆盖（页面 `category-color` 动作与 `set_wish_category_color`
 * 工具的唯一写路径）。`colorKey` 为 null 或空白 = 清除覆盖，恢复跟随愿望显式色/哈希兜底。
 * 分类名与色键都在此处过一遍口径：页面历史上靠 clamp 兜着，空串会写出一个键为 ''
 * 的幽灵覆盖，从此在分类面板里阴魂不散。读-改-写整体进串行队列，并发改不同分类互不覆盖。
 *
 * @returns 生效的色键（null = 已清除），供调用方如实回显。
 */
export async function setCategoryColor(store: XingyuanStore, name: string, colorKey: string | null): Promise<string | null> {
  const category = validateCategoryName(name)
  const trimmed = colorKey?.trim() ?? ''
  const color = trimmed === '' ? null : validateColorKey(trimmed)!
  await mutateGlobal(store, (global) => {
    const overrides = { ...(global.categoryColors ?? {}) }
    if (color === null) delete overrides[category]
    else overrides[category] = color
    return { ...global, categoryColors: Object.keys(overrides).length > 0 ? overrides : undefined }
  })
  return color
}
export function allMemories(store: XingyuanStore): MemoryRecord[] {
  const list: MemoryRecord[] = []
  for (const [, memory] of store.domain.table('memories').entries()) list.push(memory)
  return list.sort((a, b) => b.createdAt - a.createdAt)
}

/** 记忆存取。 */
async function saveMemoryUnlocked(store: XingyuanStore, key: string, value: string, category: MemoryRecord['category'], importance: MemoryRecord['importance']): Promise<void> {
  await store.domain.table('memories').put(key, { key, value, category, importance, createdAt: Date.now() })
}

/** 单条记忆删除回执：是否删除 + 删除前自动快照 id（未接备份服务时无）。 */
export interface DeleteMemoryResult {
  readonly removed: boolean
  readonly snapshotId?: string
}

/** 清空全部记忆回执。 */
export interface ClearMemoriesResult {
  readonly count: number
  readonly snapshotId?: string
}

/**
 * 删除单条记忆（工具面与路由面唯一写路径；未来若加派生事实只需改此处）。
 * 删除前经 runDestructive 自动快照；记忆不存在时直接返回，不拍空快照。
 */
export async function deleteMemory(store: XingyuanStore, key: string): Promise<DeleteMemoryResult> {
  if (store.domain.table('memories').get(key) === undefined) return { removed: false }
  const { result, snapshotId } = await store.runDestructive(
    { code: 'delete-memory', detail: key },
    () => store.domain.table('memories').delete(key),
  )
  return { removed: result, ...(snapshotId !== undefined ? { snapshotId } : {}) }
}

/**
 * 清空全部记忆（同上收口）。整次清空只拍一份快照；空库返回 0 且不拍快照。
 */
export async function clearMemories(store: XingyuanStore): Promise<ClearMemoriesResult> {
  if ([...store.domain.table('memories').entries()].length === 0) return { count: 0 }
  const { result, snapshotId } = await store.runDestructive(
    { code: 'clear-memories' },
    async () => {
      let removed = 0
      // 队列内取当前全部键：等待快照期间新增的记忆同样属于「清空全部」
      const keys = [...store.domain.table('memories').entries()].map(([key]) => key)
      for (const key of keys) {
        if (await store.domain.table('memories').delete(key)) removed += 1
      }
      return removed
    },
  )
  return { count: result, ...(snapshotId !== undefined ? { snapshotId } : {}) }
}

export function searchMemories(store: XingyuanStore, keyword: string): MemoryRecord[] {
  const needle = keyword.toLowerCase()
  const hits: MemoryRecord[] = []
  for (const [, memory] of store.domain.table('memories').entries()) {
    if (memory.key.toLowerCase().includes(needle) || memory.value.toLowerCase().includes(needle)) hits.push(memory)
  }
  return hits.sort((a, b) => b.createdAt - a.createdAt)
}
/**
 * 工具层领域错误 → 模型可见失败文案（isError 结果）。
 * 可选携带稳定 code/params：路由层原样透传进 400 响应体，客户端按 code 本地化，
 * 不再依赖中文消息子串匹配（卡片状态恢复等场景）；message 保持不变——模型侧口径不动。
 */
export class ToolError extends Error {
  readonly code?: string
  readonly params?: Record<string, unknown>

  constructor(message: string, code?: string, params?: Record<string, unknown>) {
    super(message)
    this.name = 'ToolError'
    if (code !== undefined) this.code = code
    if (params !== undefined) this.params = params
  }
}

/** 日历/区间读取允许的自然年份窗口（越界即整月逐日物化会拖死进程，见 monthRange 注）。 */
export const CALENDAR_YEAR_MIN = 1901
export const CALENDAR_YEAR_MAX = 9999

/** 自然月天数（含闰年 2 月）。不用 Date 计算：Date.UTC 会把 0–99 年映射成 1900–1999。 */
function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

/**
 * 自然月首尾（日历月视图用；无参取今天所在月）。
 *
 * 年月必须自带闸门：月视图按 [start,end] 逐日物化机会日，`month=0001-06` 这类极端年份
 * 会展开成数十万格并把进程挂死（读侧没有 rangeMaxDays 钳制）；月份 00/13 则会让
 * 首尾倒挂。二者都在此响亮拒绝，工具面与路由面共用这一份判定。
 */
export function monthRange(month: string | undefined, today: string): [string, string] {
  const base = month ?? `${today.slice(0, 7)}`
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(base)) {
    throw new ToolError(`月份格式错误，请使用 yyyy-MM：${base}`, 'bad_date', { month: base })
  }
  const y = Number(base.slice(0, 4))
  const m = Number(base.slice(5, 7))
  if (y < CALENDAR_YEAR_MIN || y > CALENDAR_YEAR_MAX) {
    throw new ToolError(`月份年份超出可查询范围（${CALENDAR_YEAR_MIN}–${CALENDAR_YEAR_MAX}）：${base}`, 'bad_date', { month: base })
  }
  return [`${base}-01`, `${base}-${String(daysInMonth(y, m)).padStart(2, '0')}`]
}

// ===== global 槽串行写（lost-update 防护）=====

const globalWriteQueues = new WeakMap<XingyuanStore, Promise<unknown>>()

/**
 * global 读-改-写串行化收口。Node 事件循环在 await 间隙让出线程，裸的
 * get→计算→set 三段式在并发写（双开页签 / 并发工具调用）下，后写者会基于
 * 旧快照整包覆盖，静默吞掉先写者的更新（lost update）。本函数把同一 store 的
 * global 变更排成 promise 链：mutator 在链上独占执行，其读到的快照恒为
 * 上一笔已结算的结果。注意：mutator 内不得再调用本函数（会排队死锁），
 * 也不得把 mutator 里的 await 间隙当并发边界——链保证的只是互斥顺序。
 * mutator 返回原快照引用 = 无变更，跳过落库（幂等调用零写入）。
 */
async function mutateGlobalUnlocked(store: XingyuanStore, mutator: (global: XingyuanGlobal) => XingyuanGlobal | Promise<XingyuanGlobal>): Promise<void> {
  const tail = globalWriteQueues.get(store) ?? Promise.resolve()
  const run = tail.then(async () => {
    const current = store.domain.global.get()
    const next = await mutator(current)
    if (next !== current) await store.domain.global.set(next)
  })
  // 链不断裂：失败被吞进本笔的 rejected 分支，后续 mutator 仍基于最新已结算状态执行
  globalWriteQueues.set(store, run.catch(() => {}))
  return run
}

// ===== 用户画像（工具面与路由面共用的唯一写路径）=====

/** 画像字段上限（与 Web WishForm/ProfileForm 同源；路由与工具两面共用，防无界注入上下文）。 */
export const PROFILE_LIMITS = { nickname: 50, occupation: 100, interestItem: 50, interestCount: 20 } as const

/**
 * 更新用户画像：merge 语义（undefined = 未提及保留）+ 夹取清理（空串/纯空白 = 清除）。
 * 教练风格校验同源；兴趣接受数组或逗号/顿号分隔字符串（路由表单便捷通道）。
 * 写入经 mutateGlobal 串行队列，工具面与页面动作并发互不覆盖。
 */
export async function updateProfileGlobal(
  store: XingyuanStore,
  patch: {
    coachStyle?: string
    nickname?: string | null
    occupation?: string | null
    interests?: string[] | string | null
  },
): Promise<void> {
  await mutateGlobal(store, (current) => {
    const next = { ...current, profile: { ...current.profile } }
    if (patch.coachStyle !== undefined) {
      const style = patch.coachStyle
      if (!(COACH_STYLES as readonly string[]).includes(style)) {
        throw new ToolError('教练风格必须是 gentle（温柔型）/ strict（严格型）/ humorous（幽默型）', 'bad_coach_style', { style })
      }
      next.coachStyle = style as (typeof COACH_STYLES)[number]
    }
    if (patch.nickname !== undefined) {
      const nickname = patch.nickname?.trim().slice(0, PROFILE_LIMITS.nickname) ?? ''
      if (nickname === '') delete next.profile.nickname
      else next.profile.nickname = nickname
    }
    if (patch.occupation !== undefined) {
      const occupation = patch.occupation?.trim().slice(0, PROFILE_LIMITS.occupation) ?? ''
      if (occupation === '') delete next.profile.occupation
      else next.profile.occupation = occupation
    }
    if (patch.interests !== undefined) {
      const raw = Array.isArray(patch.interests)
        ? patch.interests
        : typeof patch.interests === 'string' ? patch.interests.split(/[,，、\s]+/) : null
      if (raw === null) throw new ToolError('兴趣格式错误：应为字符串数组或逗号分隔字符串', 'bad_interests')
      const cleaned: string[] = []
      for (const item of raw) {
        const v = (item ?? '').toString().trim().slice(0, PROFILE_LIMITS.interestItem)
        if (v !== '') cleaned.push(v)
        if (cleaned.length >= PROFILE_LIMITS.interestCount) break
      }
      if (cleaned.length === 0) delete next.profile.interests
      else next.profile.interests = cleaned
    }
    return next
  })
}

// ===== 存储写锁入口（导出名即所有业务调用方使用的唯一写路径） =====
// 每个顶层写操作在同一个 per-store 独占锁内完成全部读改写；内部互调经
// AsyncLocalStorage 重入。破坏性入口不在此层加锁：它们先入备份队列，
// 由 BackupService 在队列任务内部连同快照一起持锁（避免与恢复队列死锁）。

export function syncTaskProgress(store: XingyuanStore, taskId: string, today = todayIso()): Promise<Task> {
  return runStoreExclusive(store, () => syncTaskProgressUnlocked(store, taskId, today))
}

export function createWish(
  store: XingyuanStore,
  input: Pick<WishRecord, 'title' | 'categoryName'> & Partial<Pick<WishRecord, 'colorKey' | 'description' | 'estimatedCompletionDate'>>,
  today = todayIso(),
): Promise<WishRecord> {
  return runStoreExclusive(store, () => createWishUnlocked(store, input, today))
}

export function updateWish(
  store: XingyuanStore,
  wishId: string,
  patch: Partial<Pick<WishRecord, 'title' | 'description' | 'categoryName' | 'colorKey' | 'estimatedCompletionDate'>>,
  today = todayIso(),
): Promise<WishRecord> {
  return runStoreExclusive(store, () => updateWishUnlocked(store, wishId, patch, today))
}

export function syncWishProgress(store: XingyuanStore, wishId: string): Promise<void> {
  return runStoreExclusive(store, () => syncWishProgressUnlocked(store, wishId))
}

export function performCheckIn(
  store: XingyuanStore,
  taskId: string,
  date: string | undefined,
  today = todayIso(),
): Promise<{ date: string; task: Task }> {
  return runStoreExclusive(store, () => performCheckInUnlocked(store, taskId, date, today))
}

export function cancelCheckIn(
  store: XingyuanStore,
  taskId: string,
  date: string | undefined,
  today = todayIso(),
): Promise<{ date: string; task: Task }> {
  return runStoreExclusive(store, () => cancelCheckInUnlocked(store, taskId, date, today))
}

export function createTask(
  store: XingyuanStore,
  input: Pick<Task, 'name' | 'checkInCycle'> & Partial<Pick<Task, 'wishId' | 'hint' | 'dueDate' | 'source' | 'status'>>,
  today = todayIso(),
): Promise<Task> {
  return runStoreExclusive(store, () => createTaskUnlocked(store, input, today))
}

export function claimTask(store: XingyuanStore, taskId: string, today = todayIso()): Promise<Task> {
  return runStoreExclusive(store, () => claimTaskUnlocked(store, taskId, today))
}

export function updateTask(
  store: XingyuanStore,
  taskId: string,
  patch: Partial<Pick<Task, 'name' | 'hint' | 'dueDate' | 'checkInCycle'>>,
  today = todayIso(),
): Promise<Task> {
  return runStoreExclusive(store, () => updateTaskUnlocked(store, taskId, patch, today))
}

export function renameCategory(store: XingyuanStore, oldName: string, newName: string): Promise<Wish[]> {
  return runStoreExclusive(store, () => renameCategoryUnlocked(store, oldName, newName))
}

export function saveMemory(
  store: XingyuanStore,
  key: string,
  value: string,
  category: MemoryRecord['category'],
  importance: MemoryRecord['importance'],
): Promise<void> {
  return runStoreExclusive(store, () => saveMemoryUnlocked(store, key, value, category, importance))
}

export function mutateGlobal(
  store: XingyuanStore,
  mutator: (global: XingyuanGlobal) => XingyuanGlobal | Promise<XingyuanGlobal>,
): Promise<void> {
  return runStoreExclusive(store, () => mutateGlobalUnlocked(store, mutator))
}
