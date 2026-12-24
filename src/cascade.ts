/**
 * 删除级联收口：任务/愿望的彻底删除——打卡记录与微行动状态一并清理。
 * 工具面与页面动作面的全部删除入口共用本模块，任何一条路径都不留孤儿数据
 * （微行动状态挂在 domain.global 槽，不随任务表删除自动消失）。
 * 层位：opportunity（纯函数）← store（领域操作）← cascade（组合删除）← tools/routes。
 *
 * 备份口径（0.7.0「数据可恢复」MVP）：公开删除入口统一经 store.runDestructive，
 * 生产接线在落库前拍完整自动快照并返回 snapshotId；批量删除整批只拍一份快照
 * （内部只调用不带快照的 core，禁止嵌套 runDestructive，否则备份队列死锁）。
 */
import type { TaskRecord, WishRecord, XingyuanStore } from './domain.js'
import type { DestructiveReason } from './backup-format.js'
import { restartMicroAction } from './micro.js'
import { syncWishProgress } from './store.js'
import { runStoreExclusive } from './write-lock.js'

/** 单任务删除回执：被删任务 + 自动快照 id（未接备份服务时无）。 */
export interface RemovedTaskResult {
  readonly task: TaskRecord
  readonly snapshotId?: string
}

/** 批量任务删除回执。 */
export interface RemovedTasksResult {
  readonly removed: TaskRecord[]
  readonly failed: string[]
  readonly snapshotId?: string
}

/** 单愿望删除回执：级联删掉的任务 + 自动快照 id。 */
export interface RemovedWishResult {
  readonly wish: WishRecord
  readonly tasks: TaskRecord[]
  readonly snapshotId?: string
}

/** 批量愿望删除回执。 */
export interface RemovedWishesResult {
  readonly removedWishes: WishRecord[]
  readonly removedTasks: TaskRecord[]
  readonly failed: string[]
  readonly snapshotId?: string
}

/** 删除任务的全部打卡记录。 */
export function removeAllCheckins(store: XingyuanStore, taskId: string): Promise<void> {
  return runStoreExclusive(store, async () => {
    const keys: string[] = []
    for (const [key, record] of store.domain.table('checkins').entries()) {
      if (record.taskId === taskId) keys.push(key)
    }
    for (const key of keys) await store.domain.table('checkins').delete(key)
  })
}

/** 销毁任务本体及其打卡/微行动痕迹（不联动愿望进度——由调用方按语义决定是否回写）。 */
async function destroyTask(store: XingyuanStore, taskId: string): Promise<TaskRecord | undefined> {
  const task = store.domain.table('tasks').get(taskId)
  if (task === undefined) return undefined
  await removeAllCheckins(store, taskId)
  // 微行动状态复用 restart 的清除语义（存在才清，幂等；无快照，快照已由外层拍好）
  await restartMicroAction(store, taskId)
  await store.domain.table('tasks').delete(taskId)
  return task
}

/** 彻底删除单个任务并回写所属愿望的库存进度（无快照；调用方负责 runDestructive 边界）。 */
async function removeTaskCore(store: XingyuanStore, taskId: string): Promise<TaskRecord | undefined> {
  const task = await destroyTask(store, taskId)
  // 愿望可能已被并发删除：仅在存续时回写进度（不吞存储层异常）
  if (task !== undefined && task.wishId !== undefined && store.domain.table('wishes').get(task.wishId) !== undefined) {
    await syncWishProgress(store, task.wishId)
  }
  return task
}

/**
 * 彻底删除单个任务（工具面/页面动作共用）：先自动快照，再级联清理并回写愿望进度。
 * 任务不存在返回 undefined（不拍无意义快照）。
 */
export async function removeTaskCompletely(store: XingyuanStore, taskId: string): Promise<RemovedTaskResult | undefined> {
  const existing = store.domain.table('tasks').get(taskId)
  if (existing === undefined) return undefined
  const reason: DestructiveReason = { code: 'delete-task', detail: existing.name }
  const { result, snapshotId } = await store.runDestructive(reason, () => removeTaskCore(store, taskId))
  if (result === undefined) return undefined
  return { task: result, ...(snapshotId !== undefined ? { snapshotId } : {}) }
}

/**
 * 批量删除任务（工具面 batch_delete_tasks 共用）：整批只拍一份快照；
 * 不存在的 id 逐条计入 failed（与旧逐条循环语义一致）。
 */
export async function removeTasksCompletely(store: XingyuanStore, taskIds: readonly string[]): Promise<RemovedTasksResult> {
  if (!taskIds.some((id) => store.domain.table('tasks').get(id) !== undefined)) {
    return { removed: [], failed: [...taskIds] }
  }
  const { result, snapshotId } = await store.runDestructive({ code: 'batch-delete-tasks' }, async () => {
    const removed: TaskRecord[] = []
    const failed: string[] = []
    for (const id of taskIds) {
      const task = await removeTaskCore(store, id)
      if (task === undefined) failed.push(id)
      else removed.push(task)
    }
    return { removed, failed }
  })
  return { ...result, ...(snapshotId !== undefined ? { snapshotId } : {}) }
}

/**
 * 一致性清扫专用：删除孤儿任务不拍快照（快照发生在启动清扫期间只会固化脏状态，
 * 且孤儿本就不可从工具/页面触达）。生产入口仍走 removeTaskCompletely。
 */
export function removeOrphanTask(store: XingyuanStore, taskId: string): Promise<TaskRecord | undefined> {
  return runStoreExclusive(store, () => removeTaskCore(store, taskId))
}

/**
 * 彻底删除单个愿望及其下属全部任务（含各自打卡与微行动状态）；先自动快照。
 * 愿望不存在返回 undefined；返回被级联的任务快照供调用方补发事件。
 */
export async function removeWishCompletely(store: XingyuanStore, wishId: string): Promise<RemovedWishResult | undefined> {
  if (store.domain.table('wishes').get(wishId) === undefined) return undefined
  const { result, snapshotId } = await store.runDestructive(
    { code: 'delete-wish', detail: store.domain.table('wishes').get(wishId)?.title },
    async () => {
      // 队列内重新读取：等待快照期间若已被并发删除，按「不存在」返回而不是回执过期的愿望
      const wish = store.domain.table('wishes').get(wishId)
      if (wish === undefined) return undefined
      return { wish, tasks: await destroyWishCore(store, wishId) }
    },
  )
  if (result === undefined) return undefined
  return { wish: result.wish, tasks: result.tasks, ...(snapshotId !== undefined ? { snapshotId } : {}) }
}

/** 删除愿望子树（无快照；调用方负责 runDestructive 边界）。 */
async function destroyWishCore(store: XingyuanStore, wishId: string): Promise<TaskRecord[]> {
  const removed: TaskRecord[] = []
  const childIds: string[] = []
  for (const [, task] of store.domain.table('tasks').entries()) {
    if (task.wishId === wishId) childIds.push(task.taskId)
  }
  for (const taskId of childIds) {
    const destroyed = await destroyTask(store, taskId)
    if (destroyed !== undefined) removed.push(destroyed)
  }
  await store.domain.table('wishes').delete(wishId)
  return removed
}

/**
 * 批量删除愿望（工具面 batch_delete_wishes 共用）：整批只拍一份快照；
 * 不存在的 id 计入 failed。
 */
export async function removeWishesCompletely(store: XingyuanStore, wishIds: readonly string[]): Promise<RemovedWishesResult> {
  if (!wishIds.some((id) => store.domain.table('wishes').get(id) !== undefined)) {
    return { removedWishes: [], removedTasks: [], failed: [...wishIds] }
  }
  const { result, snapshotId } = await store.runDestructive({ code: 'batch-delete-wishes' }, async () => {
    const removedWishes: WishRecord[] = []
    const removedTasks: TaskRecord[] = []
    const failed: string[] = []
    for (const id of wishIds) {
      const wish = store.domain.table('wishes').get(id)
      if (wish === undefined) {
        failed.push(id)
        continue
      }
      removedTasks.push(...await destroyWishCore(store, id))
      removedWishes.push(wish)
    }
    return { removedWishes, removedTasks, failed }
  })
  return { ...result, ...(snapshotId !== undefined ? { snapshotId } : {}) }
}
