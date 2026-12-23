/**
 * 数据与备份端到端集成测试（真实组合，不 mock 存储/HTTP）：
 * Cordis Loader 装载真实构建产物 ./lib/index.js + 真实 sqlite 后端 + storage-domain → 捕获真实路由 handler；
 * 经 HTTP 动作面创建愿望/任务、领取、打卡、保存记忆与画像 → 导出/删除/恢复/导入 → 重挂主行后再读，
 * 断言全链路数据一致且恢复已真实落库。前置：先 pnpm build（与现有 loader.test 同约定）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { todayIso } from '../src/opportunity.js'
import type { BackupDocument } from '../src/backup-format.js'

const pkgRoot = join(import.meta.dirname, '..')
type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void

interface CallResult {
  readonly status: number
  readonly payload: Record<string, unknown>
}

function mockReq(method: string, url: string, body: string | undefined, headers: Record<string, string>): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(body, 'utf8')]
  return {
    url, method, headers,
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve(chunks.length > 0 ? { value: chunks.shift()!, done: false } : { value: undefined, done: true }),
    }),
  } as unknown as IncomingMessage
}

function mockRes(): { res: ServerResponse; state: { status: number | undefined; body: string | undefined }; done: Promise<void> } {
  const state: { status: number | undefined; body: string | undefined } = { status: undefined, body: undefined }
  let settle: () => void = () => undefined
  const done = new Promise<void>((resolve) => { settle = resolve })
  const res = {
    writeHead: (status: number) => { state.status = status },
    end: (data?: Buffer | string) => {
      state.body = data === undefined ? '' : Buffer.isBuffer(data) ? data.toString('utf8') : data
      settle()
    },
  }
  return { res: res as unknown as ServerResponse, state, done }
}

async function untilDefined<T>(get: () => T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 600; i++) {
    const value = get()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${what}`)
}

describe('端到端：真实 sqlite + 真实路由 + 备份/删除/恢复/导入/重挂', () => {
  const home = mkdtempSync(join(tmpdir(), 'xy-backup-e2e-'))
  const sqliteFile = join(home, 'xingyuan.sqlite')
  const previousHome = process.env.DSH_HOME
  let ctx: Context
  let loader: Loader
  let handler: RouteHandler | undefined
  let store: { domain: { table: (name: 'wishes') => { get: (key: string) => { title?: string } | undefined } } } | undefined
  let sqliteMounted = false
  let domainMounted = false

  async function mount(entry: { id: string; name: string; config?: unknown }): Promise<void> {
    await loader.create(entry as Parameters<Loader['create']>[0])
  }

  async function call(method: string, path: string, body?: unknown, withWriteHeader = true): Promise<CallResult> {
    const route = handler
    if (route === undefined) throw new Error('路由 handler 未捕获')
    const { res, state, done } = mockRes()
    const raw = body === undefined ? undefined : JSON.stringify(body)
    route(mockReq(method, path, raw, {
      ...(raw !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(withWriteHeader ? { 'x-xingyuan-write': '1' } : {}),
    }), res)
    await Promise.race([done, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`响应超时：${method} ${path}`)), 5000))])
    return { status: state.status ?? 0, payload: state.body === undefined || state.body === '' ? {} : JSON.parse(state.body) as Record<string, unknown> }
  }

  async function post(path: string, body: unknown = {}): Promise<Record<string, unknown>> {
    const result = await call('POST', `/xingyuan/api/action/${path}`, body)
    expect(result.status, `${path} → ${JSON.stringify(result.payload)}`).toBe(200)
    return result.payload
  }

  async function get(path: string): Promise<unknown> {
    const result = await call('GET', `/xingyuan/${path}`, undefined, false)
    expect(result.status, `${path}`).toBe(200)
    return result.payload
  }

  /** 面向用户的全量可观察状态（HTTP 读面、按日期/ID 稳定排序）。 */
  async function observableState(): Promise<unknown> {
    const [overview, wishes, tasks, memories, profile, growth] = await Promise.all([
      get('api/overview'), get('api/wishes'), get('api/tasks'), get('api/memories?offset=0&limit=100'), get('api/profile'), get('api/growth'),
    ])
    return JSON.parse(JSON.stringify({ overview, wishes, tasks, memories, profile, growth }))
  }

  beforeAll(async () => {
    process.env.DSH_HOME = home
    ctx = new Context()
    ctx.baseUrl = `${pathToFileURL(pkgRoot).href}/`
    ctx.provide('webServer', {
      register: (route: { handler: RouteHandler }) => {
        handler = route.handler
        return () => { if (handler === route.handler) handler = undefined }
      },
    })
    ctx.provide('sessions', { list: () => [] })
    ctx.provide('settings', {
      configure: () => () => undefined,
      update: async () => undefined,
    })
    await ctx.plugin(Loader)
    loader = ctx.loader
    await mount({ id: 'storage', name: '@deepseek-ai/dsh-storage' })
    // 真实文件库（不是 :memory:）：重挂主行/重开领域后数据仍在，覆盖持久化闭环
    await mount({ id: 'xingyuan-sqlite', name: './lib/sqlite.js', config: { path: sqliteFile } })
    sqliteMounted = true
    await mount({ id: 'storage-domain', name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'sqlite', routes: { xingyuan: 'sqlite' } } })
    domainMounted = true
    await mount({ id: 'xingyuan', name: './lib/index.js' })
    store = await untilDefined(() => (ctx as unknown as { xingyuan?: typeof store }).xingyuan, 'xingyuan 服务')
    await untilDefined(() => handler, '路由 handler')
  }, 30_000)

  afterAll(async () => {
    for (const id of ['xingyuan', 'storage-domain', 'xingyuan-sqlite', 'storage']) {
      try { await loader.remove(id) } catch {}
    }
    sqliteMounted = false
    domainMounted = false
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    // Loader.remove() 触发的 effect 异步清理晚于返回值（宿主契约）：轮询等 SQLite 句柄释放后再清临时目录
    for (let i = 0; i < 100; i++) {
      try {
        rmSync(home, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
  })

  it('创建 → 打卡 → 导出 → 删除任务 → 撤销恢复 → 清空记忆 → 导入 → 重挂后仍一致', async () => {
    expect(sqliteMounted && domainMounted).toBe(true)
    const today = todayIso()
    const wishPayload = await post('create-wish', { title: '端到端愿望', categoryName: '学习', colorKey: 'blue' })
    const wish = wishPayload.wish as { wishId: string }
    const taskPayload = await post('create-task', { name: '端到端任务', cycle: 'once', dueDate: today, wishId: wish.wishId })
    const task = taskPayload.task as { taskId: string }
    await post('claim', { taskId: task.taskId })
    await post('checkin', { taskId: task.taskId })
    await post('memory-add', { key: '集成记忆', value: '端到端保留', category: 'other', importance: 'high' })
    expect((await call('POST', '/xingyuan/api/profile', { nickname: '集成测试', occupation: '工程师' })).status).toBe(200)

    const before = await observableState() as { growth: { totalCheckinDays: number }; wishes: { wishes: Array<{ archived: boolean }> } }
    expect(before.growth.totalCheckinDays).toBe(1)
    expect(before.wishes.wishes[0]?.archived).toBe(true)

    const exported = await post('backup-export')
    const backup = exported.backup as BackupDocument
    expect(backup.format).toBe('xingyuan-backup')
    expect(backup.data.tables.wishes).toHaveLength(1)
    expect(backup.data.tables.checkins).toHaveLength(1)

    const deletion = await post('delete-task', { taskId: task.taskId })
    expect(typeof deletion.snapshotId).toBe('string')
    const afterDelete = await observableState() as { growth: { totalCheckinDays: number }; tasks: { tasks: unknown[] } }
    expect(afterDelete.growth.totalCheckinDays).toBe(0)
    expect(afterDelete.tasks.tasks).toHaveLength(0)

    const listed = await post('backup-list')
    const snapshots = listed.snapshots as Array<{ id: string; source: { code: string }; counts: { tasks: number } }>
    expect(snapshots[0]).toMatchObject({ id: deletion.snapshotId, source: { code: 'delete-task' }, counts: { tasks: 1 } })

    // 删除后一键撤销（页面 toast「撤销」与设置页恢复走同一 backup-restore）
    const restored = await post('backup-restore', { id: deletion.snapshotId })
    expect(restored.ok).toBe(true)
    expect(await observableState()).toEqual(before)

    // 清空记忆后导入导出文件：全量恢复
    await post('memory-clear')
    expect(await observableState()).not.toEqual(before)
    const imported = await post('backup-import', { backup })
    expect(imported.ok).toBe(true)
    expect(await observableState()).toEqual(before)

    // 真实落盘验证：重挂主行（同一 sqlite 文件），不经内存缓存直接重新读库
    await loader.remove('xingyuan')
    await untilDefined(() => ((ctx as unknown as { xingyuan?: unknown }).xingyuan === undefined ? true : undefined), '主行卸载')
    await mount({ id: 'xingyuan', name: './lib/index.js' })
    store = await untilDefined(() => (ctx as unknown as { xingyuan?: typeof store }).xingyuan, '重挂后的 xingyuan 服务')
    await untilDefined(() => handler, '重挂后的路由 handler')
    expect(store?.domain.table('wishes').get(wish.wishId)?.title).toBe('端到端愿望')
    expect(await observableState()).toEqual(before)
  }, 30_000)

  it('跨站写闸门同样覆盖备份动作：缺写头导入/恢复被 403 拒绝且数据不变', async () => {
    const before = await observableState()
    expect((await call('POST', '/xingyuan/api/action/backup-export', {}, false)).status).toBe(403)
    expect((await call('POST', '/xingyuan/api/action/backup-restore', { id: 'snap-x' }, false)).status).toBe(403)
    expect(await observableState()).toEqual(before)
  })
})
