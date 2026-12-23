/**
 * /xingyuan/* 前缀路由注册（薄分发层）：路由注册表一处可见全部端点。
 *
 * - GET 页面：today、calendar、growth（自包含 HTML，无 GUI 场景 URL 直开）
 * - GET 数据：overview、day、range、calendar、growth、wishes、tasks、profile、
 *   memories、task-detail、categories
 * - POST 动作与写面：checkin、cancel-checkin、claim、profile、memory-add、
 *   memory-delete、memory-clear、create-wish、create-task、update-task、delete-task、
 *   delete-wish、category-rename、category-color
 *
 * 错误语义：HttpError 按状态码；ActionError 返回 400 携带 error/code/params
 * （code 供客户端本地化）；其余 Error 按 400 直出领域校验消息。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// 类型副作用：加载 webServer 服务的 Context 声明合并
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { XingyuanStore } from '../domain.js'
import { getApi, postApi, type ApiDeps, type JsonBody } from './api.js'
import { pageCalendar, pageGrowth, pageToday } from './pages-html.js'
import { ActionError, HttpError } from './errors.js'
import type { RoutesConfig } from './config.js'
import { BackupError } from '../backup.js'
import { BACKUP_MAX_BYTES } from '../backup-format.js'

export type { RoutesConfig } from './config.js'

/** 动作请求体上限（防误用；正常动作体 <1KB）。 */
const BODY_MAX_BYTES = 64 * 1024
/** 备份导入专属上限：完整备份本体上限 + 外层 `{ backup }` JSON 包装余量。 */
const BACKUP_IMPORT_BODY_MAX_BYTES = BACKUP_MAX_BYTES + 1024 * 1024
/** 写请求闸门头名：三处字面量由 test/write-gate.test.ts 对拍，改名必同步。 */
export const WRITE_GATE_HEADER = 'x-xingyuan-write'

const GET_PAGES = new Set(['/', '/today', '/calendar', '/growth'])

/**
 * 注册 /xingyuan/* 前缀路由：JSON 数据/动作 API + today/calendar/growth 页面。
 * 返回值 = webServer.register 的路由 disposer（宿主契约：重复 (kind,path) 注册会抛错，
 * 故调用方必须经 ctx.effect 挂载，HMR/卸载时注销旧路由再重挂，否则重激活即抛重复路径）。
 * @param webServer - 宿主 web 服务（bundle 入口注入）
 * @param store - 星愿领域服务（bundle 入口打开领域后传入）
 * @param config - 天数窗等可调参数（默认值见 bundle 行 Config）
 */
export function registerXingyuanRoutes(
  webServer: Context['webServer'],
  store: XingyuanStore,
  config: RoutesConfig,
  backup?: ApiDeps['backup'],
): () => void {
  const deps: ApiDeps = { store, config, ...(backup !== undefined ? { backup } : {}) }
  return webServer.register({
    kind: 'prefix',
    path: '/xingyuan',
    handler: (req, res) => void route(deps, req, res),
  })
}

async function route(deps: ApiDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/^\/xingyuan/, '') || '/'
    try {
      if (req.method === 'GET') {
        if (GET_PAGES.has(path)) {
          // Accept-Encoding 透传给页面响应做内容协商（RFC 9110 §12.5.3）
          const acceptEncoding = req.headers['accept-encoding']
          const ae = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding
          if (path === '/calendar') return pageCalendar(res, ae)
          if (path === '/growth') return pageGrowth(res, ae)
          return pageToday(res, ae)
        }
        return json(res, 200, getApi(deps, path, url))
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      // 跨站写拦截：本 API 只服务星愿自己的界面（GUI 与直开备用页，均同源并显式带头）。
      // 浏览器发跨源「简单请求」（form / text-plain）不会触发预检即可打到本机端口，
      // 宿主不给这类响应发 CORS 头——攻击者读不到回包，但副作用已经发生
      // （/api/action/memory-clear 是零必填字段的破坏性动作）。自定义头强制预检，
      // 宿主不放行即挡在门外；不校验 Referer（可伪造，且代理/隐私模式会失真）。
      if (req.headers[WRITE_GATE_HEADER] !== '1') {
        throw new HttpError(403, '缺少写操作请求头，已拒绝跨站写入', 'write_gate_required')
      }
      const body = await readJsonBody(req, path === '/api/action/backup-import' ? BACKUP_IMPORT_BODY_MAX_BYTES : BODY_MAX_BYTES)
      return json(res, 200, await postApi(deps, path, body))
    } catch (error) {
      if (error instanceof HttpError) {
        return json(res, error.status, { error: error.message, ...(error.code !== undefined ? { code: error.code } : {}) })
      }
      if (error instanceof BackupError) {
        return json(res, error.status, { error: error.message, code: error.code })
      }
      if (error instanceof ActionError) {
        return json(res, 400, { error: error.message, code: error.code, ...(error.params !== undefined ? { params: error.params } : {}) })
      }
      // 领域校验类失败（如「已打卡」「不是打卡日」）按 400 语义返回；
      // 领域错误若携带稳定 code/params（store.ToolError），原样透传供客户端本地化
      const message = error instanceof Error ? error.message : String(error)
      const maybe = error as { code?: unknown; params?: unknown }
      if (typeof maybe.code === 'string' && maybe.code !== '') {
        return json(res, 400, {
          error: message,
          code: maybe.code,
          ...(maybe.params !== undefined && typeof maybe.params === 'object' ? { params: maybe.params } : {}),
        })
      }
      json(res, 400, { error: message })
    }
}

/** JSON 响应。 */
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 读取并解析 JSON 请求体（超限拒绝；错误携带稳定 code 供客户端本地化）。 */
async function readJsonBody(req: IncomingMessage, maxBytes = BODY_MAX_BYTES): Promise<JsonBody> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) throw new HttpError(413, '请求体过大', 'payload_too_large')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, '请求体必须是合法 JSON', 'bad_json_body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, '请求体必须是 JSON 对象', 'bad_json_body')
  return parsed as JsonBody
}
