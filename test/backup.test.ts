/**
 * 数据与备份 MVP 回归：导出 → 导入全等、删除前自动快照与恢复、
 * 快照失败拒绝破坏性操作、校验拒绝零写入、中途失败回滚、轮转与路径安全。
 */
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackupService, validateBackupDocument, BackupError, type BackupService } from '../src/backup.js'
import type { BackupDocument } from '../src/backup-format.js'
import { xingyuanDomainSpec, type XingyuanStore } from '../src/domain.js'
import {
  cancelCheckIn,
  clearMemories,
  createTask,
  createWish,
  deleteMemory,
  performCheckIn,
  claimTask,
  saveMemory,
  updateProfileGlobal,
} from '../src/store.js'
import { growthSummary } from '../src/growth.js'
import { completeMicroStep, startMicroAction } from '../src/micro.js'
import { addDays } from '../src/opportunity.js'
import { removeTaskCompletely, removeTasksCompletely, removeWishCompletely, removeWishesCompletely } from '../src/cascade.js'
import { postApi, type ApiDeps } from '../src/routes/api.js'
import type { RoutesConfig } from '../src/routes/config.js'
import { memoryStore } from './memory-store.js'

const TODAY = '2026-12-23'
const dirs: string[] = []

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'xy-backup-'))
  dirs.push(root)
  return root
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Harness {
  readonly store: XingyuanStore
  readonly service: BackupService
  readonly dir: string
}

async function harness(options: { keep?: number; maxBytes?: number } = {}): Promise<Harness> {
  const root = await tempRoot()
  const dir = join(root, 'snapshots')
  const store = memoryStore()
  let tick = Date.parse('2026-12-23T09:00:00.000Z')
  const service = createBackupService({
    store,
    dir,
    ...(options.keep !== undefined ? { keep: options.keep } : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    now: () => new Date(tick += 1000),
  })
  store.runDestructive = (reason, operation) => service.runDestructive(reason, operation)
  return { store, service, dir }
}

async function seed(store: XingyuanStore): Promise<{ wishId: string; taskId: string }> {
  const wish = await createWish(store, {
    title: '跑一场马拉松',
    categoryName: '健康',
    colorKey: 'blue',
    description: '循序渐进',
    estimatedCompletionDate: addDays(TODAY, 60),
  }, TODAY)
  const task = await createTask(store, {
    wishId: wish.wishId,
    name: '晨跑 5 公里',
    checkInCycle: 'daily',
    dueDate: addDays(TODAY, 2),
    hint: '慢慢跑',
  }, TODAY)
  await claimTask(store, task.taskId, TODAY)
  await performCheckIn(store, task.taskId, TODAY, TODAY)
  await startMicroAction(store, task.taskId, [
    { instruction: '换上跑鞋' },
    { instruction: '出门热身' },
    { instruction: '慢跑 5 公里', rationale: '先完成再完美' },
  ])
  await saveMemory(store, '爱好', '跑步、阅读', 'preference', 'high')
  await updateProfileGlobal(store, {
    coachStyle: 'strict',
    nickname: '小明',
    occupation: '工程师',
    interests: ['跑步', '阅读'],
  })
  await store.setPrefs({ memoryInjectLimit: 25, confirmLang: 'en', tabVisibilityMode: 'show', hiddenTabs: ['growth'] })
  return { wishId: wish.wishId, taskId: task.taskId }
}

/** 规范化状态（JSON 往返消掉 undefined 字段，按 id 排序；用于逐字段全等断言）。 */
function canonicalState(store: XingyuanStore): unknown {
  const table = (name: string): unknown[] => [...store.domain.table(name as 'wishes').entries()]
    .map(([key, value]) => ({ key, value }))
    .sort((a, b) => a.key.localeCompare(b.key))
  return JSON.parse(JSON.stringify({
    global: store.domain.global.get(),
    wishes: table('wishes'),
    tasks: table('tasks'),
    checkins: table('checkins'),
    memories: table('memories'),
    prefs: store.prefs(),
    uiPrefs: store.uiPrefs(),
  }))
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

describe('备份导出 / 导入闭环', () => {
  it('导出包含业务数据与可恢复偏好，不含写操作确认策略', async () => {
    const { store, service } = await harness()
    await seed(store)
    const doc = await service.exportDocument()
    expect(doc.format).toBe('xingyuan-backup')
    expect(doc.formatVersion).toBe(1)
    expect(doc.source).toMatchObject({ kind: 'manual', code: 'manual' })
    expect(doc.data.tables.wishes).toHaveLength(1)
    expect(doc.data.tables.tasks).toHaveLength(1)
    expect(doc.data.tables.checkins).toHaveLength(1)
    expect(doc.data.tables.memories).toHaveLength(1)
    expect(doc.data.global.coachStyle).toBe('strict')
    expect(Object.keys(doc.prefs).sort()).toEqual(['confirmLang', 'hiddenTabs', 'memoryInjectLimit', 'tabVisibilityMode'])
    expect(JSON.stringify(doc.prefs)).not.toContain('confirmWrites')
    expect(JSON.stringify(doc.prefs)).not.toContain('confirmOps')
  })

  it('导出 → 修改/删除 → 导入：五张表、global、偏好与成长统计逐字段恢复', async () => {
    const { store, service } = await harness()
    const { wishId } = await seed(store)
    const before = canonicalState(store)
    const growthBefore = growthSummary(store, TODAY)
    const doc = clone(await service.exportDocument())

    await removeWishCompletely(store, wishId)
    await clearMemories(store)
    await updateProfileGlobal(store, { coachStyle: 'gentle', nickname: '改名', occupation: '无' })
    await store.setPrefs({ memoryInjectLimit: 5, confirmLang: 'zh', tabVisibilityMode: 'hide', hiddenTabs: ['memory'] })
    // 确认删除与修改确实改变了状态（否则全等断言没有意义）
    expect(canonicalState(store)).not.toEqual(before)
    expect(growthSummary(store, TODAY).stats.totalCheckInDays).toBe(0)

    const receipt = await service.importDocument(doc)
    expect(receipt.prefsRestored).toBe(true)
    expect(receipt.counts).toEqual({ wishes: 1, tasks: 1, checkins: 1, memories: 1 })
    expect(receipt.sourceCreatedAt).toBe(doc.createdAt)
    expect(canonicalState(store)).toEqual(before)
    expect(growthSummary(store, TODAY)).toEqual(growthBefore)
    expect(store.prefs().memoryInjectLimit).toBe(25)
    expect(store.prefs().confirmLang).toBe('en')
    expect(store.uiPrefs()).toMatchObject({ tabVisibilityMode: 'show', hiddenTabs: ['growth'] })
  })

  it('经 HTTP 动作面可导出、导入并返回统一回执', async () => {
    const { store, service } = await harness()
    await seed(store)
    const config: RoutesConfig = { rangeDefaultDays: 7, rangeMaxDays: 31, memoryListLimit: 500 }
    const deps: ApiDeps = { store, config, backup: service }
    const exported = await postApi(deps, '/api/action/backup-export', {}) as { ok: boolean; backup: BackupDocument }
    expect(exported.ok).toBe(true)
    expect(exported.backup.format).toBe('xingyuan-backup')
    const before = canonicalState(store)
    await clearMemories(store)
    const imported = await postApi(deps, '/api/action/backup-import', { backup: exported.backup }) as { ok: boolean; prefsRestored: boolean }
    expect(imported.ok).toBe(true)
    expect(canonicalState(store)).toEqual(before)
  })

  it('导出体超过上限即拒绝（导得出的文件必须导得回）', async () => {
    const { store, service } = await harness({ maxBytes: 200 })
    await seed(store)
    await expect(service.exportDocument()).rejects.toMatchObject({ code: 'backup_too_large' })
    await expect(service.exportDocument()).rejects.toBeInstanceOf(BackupError)
  })
})

describe('破坏性操作前自动快照（fail-closed）', () => {
  it('删除任务前自动快照，恢复后任务/打卡/微行动/愿望进度/成长全部复原', async () => {
    const { store, service } = await harness()
    const { taskId } = await seed(store)
    const before = canonicalState(store)
    const growthBefore = growthSummary(store, TODAY)

    const removed = await removeTaskCompletely(store, taskId)
    expect(removed?.task.taskId).toBe(taskId)
    expect(removed?.snapshotId).toMatch(/^snap-/)
    // 删除确实让成长回退：这正是快照恢复要兜住的不可逆损失
    expect(growthSummary(store, TODAY).stats.totalCheckInDays).toBe(0)

    const list = await service.listSnapshots()
    const meta = list.snapshots.find((item) => item.id === removed?.snapshotId)
    expect(meta).toMatchObject({
      source: { kind: 'auto', code: 'delete-task', detail: '晨跑 5 公里' },
      counts: { wishes: 1, tasks: 1, checkins: 1, memories: 1 },
    })

    const receipt = await service.restoreSnapshot(removed!.snapshotId!)
    expect(receipt.safetySnapshot.source).toEqual({ kind: 'pre-restore', code: 'pre-restore' })
    expect(receipt.counts).toEqual({ wishes: 1, tasks: 1, checkins: 1, memories: 1 })
    expect(canonicalState(store)).toEqual(before)
    expect(growthSummary(store, TODAY)).toEqual(growthBefore)
  })

  it('删除愿望、删除记忆、清空记忆各自拍快照并可恢复', async () => {
    const { store, service } = await harness()
    const { wishId } = await seed(store)
    const before = canonicalState(store)

    const removedWish = await removeWishCompletely(store, wishId)
    expect(removedWish?.snapshotId).toBeDefined()
    expect(removedWish?.tasks).toHaveLength(1)
    await service.restoreSnapshot(removedWish!.snapshotId!)
    expect(canonicalState(store)).toEqual(before)

    const removedMemory = await deleteMemory(store, '爱好')
    expect(removedMemory.removed).toBe(true)
    expect(removedMemory.snapshotId).toBeDefined()
    expect([...store.domain.table('memories').keys()]).toEqual([])
    await service.restoreSnapshot(removedMemory.snapshotId!)
    expect(canonicalState(store)).toEqual(before)

    const cleared = await clearMemories(store)
    expect(cleared.count).toBe(1)
    expect(cleared.snapshotId).toBeDefined()
    await service.restoreSnapshot(cleared.snapshotId!)
    expect(canonicalState(store)).toEqual(before)
  })

  it('快照写入失败时拒绝删除，数据保持原样', async () => {
    const root = await tempRoot()
    const blocker = join(root, 'not-a-directory')
    await writeFile(blocker, 'occupied', 'utf8')
    const store = memoryStore()
    const { taskId } = await seed(store)
    const before = canonicalState(store)
    const service = createBackupService({ store, dir: blocker })
    store.runDestructive = (reason, operation) => service.runDestructive(reason, operation)

    await expect(removeTaskCompletely(store, taskId)).rejects.toMatchObject({ code: 'backup_failed' })
    expect(store.domain.table('tasks').get(taskId)?.name).toBe('晨跑 5 公里')
    expect(canonicalState(store)).toEqual(before)
  })

  it('批量删除任务/愿望整批只拍一份快照，恢复后全部复原', async () => {
    const { store, service } = await harness()
    const { wishId, taskId } = await seed(store)
    const extra = await createTask(store, { wishId, name: '第二项任务', checkInCycle: 'once' }, TODAY)
    const beforeTasks = canonicalState(store)

    const removedTasks = await removeTasksCompletely(store, [taskId, extra.taskId, 'ghost-task'])
    expect(removedTasks.removed.map((task) => task.taskId).sort()).toEqual([taskId, extra.taskId].sort())
    expect(removedTasks.failed).toEqual(['ghost-task'])
    expect(removedTasks.snapshotId).toBeDefined()
    let snapshots = (await service.listSnapshots()).snapshots
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({ id: removedTasks.snapshotId, source: { kind: 'auto', code: 'batch-delete-tasks' } })
    expect(store.domain.table('tasks').get(taskId)).toBeUndefined()
    expect(store.domain.table('tasks').get(extra.taskId)).toBeUndefined()
    await service.restoreSnapshot(removedTasks.snapshotId!)
    expect(canonicalState(store)).toEqual(beforeTasks)

    const beforeWishes = canonicalState(store)
    const removedWishes = await removeWishesCompletely(store, [wishId, 'ghost-wish'])
    expect(removedWishes.removedWishes.map((wish) => wish.wishId)).toEqual([wishId])
    expect(removedWishes.removedTasks).toHaveLength(2)
    expect(removedWishes.failed).toEqual(['ghost-wish'])
    expect(removedWishes.snapshotId).toBeDefined()
    snapshots = (await service.listSnapshots()).snapshots
    expect(snapshots.filter((item) => item.source.code === 'batch-delete-wishes')).toHaveLength(1)
    expect(snapshots.find((item) => item.id === removedWishes.snapshotId)?.source.code).toBe('batch-delete-wishes')
    await service.restoreSnapshot(removedWishes.snapshotId!)
    expect(canonicalState(store)).toEqual(beforeWishes)
  })

  it('快照写失败也拒绝批量删除、清空记忆与覆盖已完成微行动（fail-closed）', async () => {
    const root = await tempRoot()
    const blocker = join(root, 'not-a-directory')
    await writeFile(blocker, 'occupied', 'utf8')
    const store = memoryStore()
    const { wishId, taskId } = await seed(store)
    for (let step = 1; step <= 3; step++) await completeMicroStep(store, taskId, step, 'complete')
    const service = createBackupService({ store, dir: blocker })
    store.runDestructive = (reason, operation) => service.runDestructive(reason, operation)
    const before = canonicalState(store)

    await expect(removeTasksCompletely(store, [taskId])).rejects.toMatchObject({ code: 'backup_failed' })
    await expect(removeWishesCompletely(store, [wishId])).rejects.toMatchObject({ code: 'backup_failed' })
    await expect(deleteMemory(store, '爱好')).rejects.toMatchObject({ code: 'backup_failed' })
    await expect(clearMemories(store)).rejects.toMatchObject({ code: 'backup_failed' })
    await expect(startMicroAction(store, taskId, [
      { instruction: '新计划一' }, { instruction: '新计划二' }, { instruction: '新计划三' },
    ])).rejects.toMatchObject({ code: 'backup_failed' })
    expect(canonicalState(store)).toEqual(before)
  })

  it('已完成微行动被新计划覆盖前自动快照，首次开始不拍空快照', async () => {
    const { store, service } = await harness()
    const { taskId } = await seed(store)
    expect((await service.listSnapshots()).snapshots).toHaveLength(0)
    for (let step = 1; step <= 3; step++) await completeMicroStep(store, taskId, step, 'complete')
    const before = canonicalState(store)
    const restarted = await startMicroAction(store, taskId, [
      { instruction: '新的第一步' }, { instruction: '新的第二步' }, { instruction: '新的第三步' },
    ])
    expect(restarted.resumed).toBe(false)
    expect(restarted.state.steps[0]?.instruction).toBe('新的第一步')
    const snapshots = (await service.listSnapshots()).snapshots
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.source).toMatchObject({ kind: 'auto', code: 'restart-micro' })
    await service.restoreSnapshot(snapshots[0]!.id)
    expect(canonicalState(store)).toEqual(before)
  })

  it('导出与破坏性操作共用串行队列，不会读到执行到一半的数据', async () => {
    const { store, service } = await harness()
    const { taskId } = await seed(store)
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const destructive = service.runDestructive({ code: 'delete-memory', detail: '爱好' }, async () => {
      entered()
      await gate
      await store.domain.table('memories').delete('爱好')
      return 'deleted'
    })
    await started
    let exported = false
    const exporting = service.exportDocument().then((doc) => {
      exported = true
      return doc
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(exported).toBe(false)
    release()
    const [outcome, doc] = await Promise.all([destructive, exporting])
    expect(exported).toBe(true)
    expect(doc.data.tables.memories).toHaveLength(0)
    expect(doc.data.tables.tasks.some((task) => task.taskId === taskId)).toBe(true)
    await service.restoreSnapshot(outcome.snapshotId!)
    expect(store.domain.table('memories').get('爱好')?.value).toBe('跑步、阅读')
  })

  it('快照保留份数轮转：只留最新 N 份', async () => {
    const { store, service, dir } = await harness({ keep: 2 })
    await seed(store)
    const first = await service.createManualSnapshot()
    const second = await service.createManualSnapshot()
    const third = await service.createManualSnapshot()
    expect(new Set([first.id, second.id, third.id]).size).toBe(3)

    const list = await service.listSnapshots()
    expect(list.keep).toBe(2)
    expect(list.snapshots.map((item) => item.id)).toEqual([third.id, second.id])
    const files = (await readdir(dir)).filter((name) => name.endsWith('.json'))
    expect(files.sort()).toEqual([`${second.id}.json`, `${third.id}.json`].sort())
  })
})

describe('校验拒绝与失败回滚', () => {
  it('版本不符 / 缺字段 / 重复主键 / 孤儿引用 / 非法日期均拒绝，且不落任何写入', async () => {
    const { store, service } = await harness()
    const { taskId } = await seed(store)
    const valid = clone(await service.exportDocument())
    const before = canonicalState(store)
    const snapshotsBefore = (await service.listSnapshots()).snapshots.length

    const cases: Array<[string, (doc: Record<string, any>) => void]> = [
      ['版本不符', (doc) => { doc.formatVersion = 2 }],
      ['缺表', (doc) => { delete doc.data.tables.memories }],
      ['重复主键', (doc) => { doc.data.tables.wishes.push({ ...doc.data.tables.wishes[0] }) }],
      ['孤儿打卡', (doc) => {
        doc.data.tables.checkins.push({
          checkinId: 'ghost|2026-12-23', taskId: 'ghost', date: '2026-12-23', checkedAt: new Date().toISOString(),
        })
      }],
      ['孤儿任务', (doc) => { doc.data.tables.tasks[0].wishId = 'missing-wish' }],
      ['非法日期', (doc) => { doc.data.tables.tasks[0].dueDate = '2026-02-30' }],
      ['打卡键不一致', (doc) => { doc.data.tables.checkins[0].date = '2026-12-24' }],
      ['偏好越界', (doc) => { doc.prefs.memoryInjectLimit = 3 }],
      ['未知顶层字段', (doc) => { doc.unexpected = true }],
      ['愿望记录未知字段', (doc) => { doc.data.tables.wishes[0].unexpected = true }],
      ['任务记录未知字段', (doc) => { doc.data.tables.tasks[0].unexpected = true }],
      ['打卡记录未知字段', (doc) => { doc.data.tables.checkins[0].unexpected = true }],
      ['记忆记录未知字段', (doc) => { doc.data.tables.memories[0].unexpected = true }],
      ['global 未知字段', (doc) => { doc.data.global.unexpected = true }],
      ['画像未知字段', (doc) => { doc.data.global.profile.unexpected = true }],
      ['微行动未知字段', (doc) => {
        const key = Object.keys(doc.data.global.microActions)[0]!
        doc.data.global.microActions[key].unexpected = true
      }],
      ['微行动步骤未知字段', (doc) => {
        const key = Object.keys(doc.data.global.microActions)[0]!
        doc.data.global.microActions[key].steps[0].unexpected = true
      }],
      ['微行动引用孤儿任务', (doc) => {
        const key = Object.keys(doc.data.global.microActions)[0]!
        doc.data.global.microActions['ghost-task'] = { ...doc.data.global.microActions[key], taskId: 'ghost-task' }
      }],
      ['微行动键与 taskId 不一致', (doc) => {
        const key = Object.keys(doc.data.global.microActions)[0]!
        doc.data.global.microActions[key].taskId = 'another-task'
      }],
    ]

    for (const [label, mutate] of cases) {
      const doc = clone(valid) as Record<string, any>
      mutate(doc)
      await expect(service.importDocument(doc), label).rejects.toMatchObject({ code: 'invalid_backup' })
      expect(canonicalState(store), label).toEqual(before)
    }
    expect(store.domain.table('tasks').get(taskId)?.name).toBe('晨跑 5 公里')
    expect((await service.listSnapshots()).snapshots.length).toBe(snapshotsBefore)
  })

  it('路径穿越式快照 id 与不存在的快照均返回 backup_not_found', async () => {
    const { service } = await harness()
    await expect(service.restoreSnapshot('../evil')).rejects.toMatchObject({ code: 'backup_not_found' })
    await expect(service.restoreSnapshot('snap-20261223T090000000Z-deadbeef')).rejects.toMatchObject({ code: 'backup_not_found' })
  })

  it('恢复中途写失败：自动回滚到恢复前状态（含偏好）并抛 restore_failed', async () => {
    const { store, service } = await harness()
    await seed(store)
    const before = canonicalState(store)
    const doc = clone(await service.exportDocument())
    doc.data.tables.wishes[0]!.title = '导入后的新标题'
    const importable: BackupDocument = { ...doc, prefs: { ...doc.prefs, memoryInjectLimit: 30 } }

    const originalTable = store.domain.table.bind(store.domain)
    let armed = true
    ;(store.domain as unknown as { table: (name: string) => any }).table = (name: string): any => {
      if (name !== 'wishes') return originalTable(name as 'wishes')
      const table = originalTable('wishes') as any
      return {
        ...table,
        put: async (key: string, value: { title?: string }) => {
          if (armed && value.title === '导入后的新标题') {
            armed = false
            throw new Error('simulated disk full')
          }
          await table.put(key, value)
        },
      }
    }

    await expect(service.importDocument(importable)).rejects.toMatchObject({ code: 'restore_failed' })
    expect(armed).toBe(false)
    expect(canonicalState(store)).toEqual(before)
    expect(store.prefs().memoryInjectLimit).toBe(25)
    // 回滚后仍可正常继续导入（队列未被失败卡死）
    const retry = await service.importDocument(importable)
    expect(retry.counts.wishes).toBe(1)
    expect(store.domain.table('wishes').entries().next().value?.[1].title).toBe('导入后的新标题')
    expect(store.prefs().memoryInjectLimit).toBe(30)
  })

  it('取消打卡等非破坏性写不拍快照，删除不存在的记录不拍空快照', async () => {
    const { store, service } = await harness()
    const { taskId } = await seed(store)
    await cancelCheckIn(store, taskId, TODAY, TODAY)
    expect(await removeTaskCompletely(store, 'no-such-task')).toBeUndefined()
    expect((await service.listSnapshots()).snapshots).toHaveLength(0)
  })
})

describe('校验入口（纯函数）', () => {
  it('validateBackupDocument 接受合法导出、拒绝非对象', async () => {
    const { store, service } = await harness()
    await seed(store)
    const doc = await service.exportDocument()
    expect(validateBackupDocument(clone(doc)).formatVersion).toBe(1)
    expect(() => validateBackupDocument(null)).toThrowError(BackupError)
    expect(() => validateBackupDocument('text')).toThrowError(BackupError)
  })
})

describe('0.7.1 恢复安全回归：并发写、轮转保护与导入准入', () => {
  it('清空记忆与并发保存同一把写锁：快照后写入不会被本次清空误删或漏进快照', async () => {
    const { store, service } = await harness()
    await seed(store)
    // 调用顺序即线性化顺序：清空（含其快照）在前，随后保存的新记忆在清空完成后落库。
    const clearing = clearMemories(store)
    const adding = saveMemory(store, '清空后新增', '必须保留', 'event', 'high')
    const [cleared] = await Promise.all([clearing, adding])
    expect(cleared.count).toBe(1)
    expect(cleared.snapshotId).toBeTruthy()
    const current = await service.exportDocument()
    expect(current.data.tables.memories.map((m) => m.key)).toEqual(['清空后新增'])
    // 自动快照只含清空前的旧记忆，不含后来新增项；恢复它可以回到删除前，且不丢「恢复期间」的新增。
    const beforeClear = await service.restoreSnapshot(cleared.snapshotId!)
    expect(beforeClear.counts.memories).toBe(1)
    const restored = await service.exportDocument()
    expect(restored.data.tables.memories.map((m) => m.key)).toEqual(['爱好'])
  })

  it('恢复/导入持锁到回滚或全部替换完成：并发打卡不会插入中间状态或丢失', async () => {
    const { store, service } = await harness()
    const { taskId } = await seed(store)
    const snapshot = await service.exportDocument()
    // 恢复到同一份数据（pre-restore 安全快照 + 替换四表）与并发撤销打卡严格串行。
    const importing = service.importDocument(clone(snapshot))
    const cancelling = cancelCheckIn(store, taskId, TODAY, TODAY)
    await importing
    await cancelling
    // 若打卡写被恢复覆盖或中途插入，最终导出必与「恢复后撤销」的线性化结果不一致。
    const final = await service.exportDocument()
    expect(final.data.tables.checkins).toHaveLength(0)
    expect(final.data.tables.tasks.find((t) => t.taskId === taskId)?.status).toBe('in_progress')
  })

  it('删除排队期间发起的重开/新建微行动看到最新状态：已删任务不复活悬挂状态', async () => {
    const { store, service } = await harness()
    const { taskId } = await seed(store)
    await completeMicroStep(store, taskId, 1, 'complete')
    await completeMicroStep(store, taskId, 2, 'complete')
    await completeMicroStep(store, taskId, 3, 'complete')
    expect(store.domain.global.get().microActions?.[taskId]?.currentStepNumber).toBeNull()
    const removing = removeTaskCompletely(store, taskId)
    const starting = startMicroAction(store, taskId, [{ instruction: '一' }, { instruction: '二' }, { instruction: '三' }])
    await removing
    await expect(starting).rejects.toMatchObject({ code: 'not_found' })
    expect(store.domain.global.get().microActions?.[taskId]).toBeUndefined()
    expect((await service.listSnapshots()).snapshots).toHaveLength(1)
  })

  it('时钟回拨后轮转也不删除本次刚写的快照（keep=1）', async () => {
    const root = await tempRoot()
    const store = memoryStore()
    let clock = Date.parse('2026-12-24T10:00:00.000Z')
    const service = createBackupService({ store, dir: join(root, 'snapshots'), keep: 1, now: () => new Date(clock) })
    const first = await service.createManualSnapshot()
    clock -= 60 * 60 * 1000
    const second = await service.createManualSnapshot()
    expect(second.id < first.id).toBe(true)
    const listed = await service.listSnapshots()
    expect(listed.snapshots.map((meta) => meta.id)).toEqual([second.id])
  })

  it('导入拒绝超 10 年截止日与超长打卡跨度（防止恢复后物化爆炸）', async () => {
    const { store, service } = await harness()
    await seed(store)
    const base = await service.exportDocument()
    const before = canonicalState(store)

    const far = clone(base)
    far.data.tables.tasks[0]!.dueDate = '9999-12-31'
    await expect(service.importDocument(far)).rejects.toMatchObject({ code: 'invalid_backup' })

    const ancient = clone(base)
    ancient.data.tables.tasks[0]!.claimDate = '1900-01-01'
    await expect(service.importDocument(ancient)).rejects.toMatchObject({ code: 'invalid_backup' })

    expect(canonicalState(store)).toEqual(before)
  })

  it('导出前执行与导入相同的记录数准入：超限数据不产出看似可恢复的文件', async () => {
    const { store, service } = await harness()
    const memories = store.domain.table('memories')
    // 绕过 saveMemory 的业务入口直接堆满单表；导出必须按导入上限自检拒绝，而非写出导不回来的备份。
    for (let i = 0; i < 100_001; i++) {
      await memories.put(`m${i}`, { key: `m${i}`, value: 'v', category: 'other', importance: 'low', createdAt: i })
    }
    await expect(service.exportDocument()).rejects.toMatchObject({ code: 'invalid_backup' })
    await expect(service.createManualSnapshot()).rejects.toMatchObject({ code: 'invalid_backup' })
    expect((await service.listSnapshots()).snapshots).toHaveLength(0)
  })
})
