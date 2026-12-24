/**
 * 进程内存储写锁（host-only）：保护「读-改-写」和跨表不变量不被异步交错。
 *
 * 背景：sqlite 后端每个键各自 await，普通写路径（createTask → tasks.put →
 * syncWishProgress → wishes.update）不是单个原子操作；全量恢复/导入、破坏性
 * 操作前的快照与随后的级联删除也由多个 await 组成。只锁备份队列或只锁 global
 * 挡不住「恢复替换表中途，另一个标签页打卡/新建」这类交错。
 *
 * 语义：同一个 store 同一时刻只有一个顶层任务持有锁；持锁任务内部再次调用
 * 加锁入口（syncTaskProgress、mutateGlobal、级联删除等）可重入，不会自锁。
 * 不得在持锁时向备份队列加入一个「内部还要取这把锁」的任务——因此破坏性入口
 * 一律先入备份队列，真正的加锁发生在队列任务内部（见 backup.ts）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { XingyuanStore } from './domain.js'

const heldStores = new AsyncLocalStorage<ReadonlySet<XingyuanStore>>()
const tails = new WeakMap<XingyuanStore, Promise<void>>()

/** 在 store 独占写锁内执行 task；同一异步调用链内可重入。 */
export function runStoreExclusive<T>(store: XingyuanStore, task: () => Promise<T> | T): Promise<T> {
  if (heldStores.getStore()?.has(store) === true) {
    return Promise.resolve().then(task)
  }
  const inherited = heldStores.getStore()
  const previous = tails.get(store) ?? Promise.resolve()
  const run = previous.then(async () => {
    const active = new Set(inherited)
    active.add(store)
    return heldStores.run(active, async () => task())
  })
  // 队列不断裂：失败结算后下一笔仍可执行；失败本身仍原样返回给本笔调用方。
  tails.set(store, run.then(() => undefined, () => undefined))
  return run
}
