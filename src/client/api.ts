/**
 * 同源 HTTP 访问层：GET 数据 / POST 动作（页面按钮 = 用户本人授权，不经模型不走 HITL）。
 * 服务端错误优先取 payload.code 走 i18n 文案（err.* 键），未知 code 回落服务端 message 原文；
 * 非 JSON 响应兜底本地化文案而非直出英文异常。
 */
import { t, type XyKey } from './i18n.js'

/** 服务端动作错误码（与 routes 层 ActionError.code 及 store.ToolError.code 对齐；客户端按此本地化）。 */
export type ActionErrorCode =
  | 'missing_field'
  | 'not_found'
  | 'already_checked'
  | 'not_opportunity_day'
  | 'already_claimed'
  | 'claim_expired'
  | 'task_closed'
  | 'due_past'
  | 'due_too_far'
  | 'bad_category_name'
  | 'bad_color_key'
  | 'bad_date'
  | 'overwrite_required'
  | 'not_claimed'
  | 'no_opportunity_left'
  | 'no_checkins'
  | 'title_too_long'
  | 'name_too_long'
  | 'once_today_only'
  | 'payload_too_large'
  | 'bad_json_body'
  | 'bad_coach_style'
  | 'bad_interests'
  // 数据与备份（服务端 BackupError / requireBackup；仅设置页用户操作触发）
  | 'invalid_backup'
  | 'backup_too_large'
  | 'backup_not_found'
  | 'backup_failed'
  | 'backup_unavailable'
  | 'restore_failed'
  | 'restore_rollback_failed'

/** 携带稳定 code 的业务错误：message 为中文兜底文案，code 供客户端本地化。 */
export class ActionError extends Error {
  readonly code: ActionErrorCode
  readonly params?: Record<string, unknown>

  constructor(code: ActionErrorCode, message: string, params?: Record<string, unknown>) {
    super(message)
    this.name = 'ActionError'
    this.code = code
    this.params = params
  }
}

/** 服务端 code → i18n 键（编译期校验每个码都有文案）。 */
const ERROR_KEY: Record<ActionErrorCode, XyKey> = {
  missing_field: 'err.missing_field',
  not_found: 'err.not_found',
  already_checked: 'err.already_checked',
  not_opportunity_day: 'err.not_opportunity_day',
  already_claimed: 'err.already_claimed',
  claim_expired: 'err.claim_expired',
  task_closed: 'err.task_closed',
  due_past: 'err.due_past',
  due_too_far: 'err.due_too_far',
  bad_category_name: 'err.bad_category_name',
  bad_color_key: 'err.bad_color_key',
  bad_date: 'err.bad_date',
  overwrite_required: 'err.overwrite_required',
  not_claimed: 'err.not_claimed',
  no_opportunity_left: 'err.no_opportunity_left',
  no_checkins: 'err.no_checkins',
  title_too_long: 'err.title_too_long',
  name_too_long: 'err.name_too_long',
  once_today_only: 'err.once_today_only',
  payload_too_large: 'err.payload_too_large',
  bad_json_body: 'err.bad_json_body',
  bad_coach_style: 'err.bad_coach_style',
  bad_interests: 'err.bad_interests',
  invalid_backup: 'err.invalid_backup',
  backup_too_large: 'err.backup_too_large',
  backup_not_found: 'err.backup_not_found',
  backup_failed: 'err.backup_failed',
  backup_unavailable: 'err.backup_unavailable',
  restore_failed: 'err.restore_failed',
  restore_rollback_failed: 'err.restore_rollback_failed',
}

/** 网络层失败的浏览器原文是英文技术串（Chrome "Failed to fetch"、Safari "Load failed"、
 * Firefox "NetworkError…"、undici "fetch failed"），直出会打破本地化承诺——识别后统一
 * 转本地化文案。仅匹配 TypeError（fetch 在请求发出前失败的规范类型）中的已知模式，
 * 其余 TypeError（代码缺陷）仍原样抛出便于排障。 */
const NETWORK_ERROR_PATTERN = /failed to fetch|load failed|networkerror|fetch failed/i

/** 把任意抛错转成用户可读文案：网络失败/ActionError 按键本地化；其余直出消息。 */
export function describeError(e: unknown): string {
  if (e instanceof TypeError && NETWORK_ERROR_PATTERN.test(e.message)) return t('common.networkError')
  if (!(e instanceof ActionError)) return e instanceof Error ? e.message : String(e)
  // 服务端新增未知 code 时回落原始消息，避免渲染 undefined 或插值崩溃
  const key = ERROR_KEY[e.code]
  return key !== undefined ? t(key, e.params) : e.message
}

export async function postAction(path: string, body: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
  return postJson(`/xingyuan/api/action/${path}`, body, timeoutMs)
}

/** 当日数据 URL：今日页/日历页多条取数路径共用同一构造（§5.10 URL 纪律——
 * 带 query 请求统一 URLSearchParams、同资源共用构造函数，防分隔符/编码口径漂移）。 */
export function dayUrl(date: string): string {
  return `/xingyuan/api/day?${new URLSearchParams({ date }).toString()}`
}

/** 月历数据 URL：日历页取数路径同规构造（月份参数由 URLSearchParams 编码）。 */
export function calendarUrl(month: string): string {
  return `/xingyuan/api/calendar?${new URLSearchParams({ month }).toString()}`
}

/** 请求超时：手动 AbortController——AbortSignal.timeout 为 Baseline 2024 "Newly available"，
 * 不满足 dsh 壳的保守浏览器矩阵（同 color-mix 禁令的判断口径），不用。 */
const REQUEST_TIMEOUT_MS = 15_000

async function fetchWithTimeout(path: string, init: RequestInit, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(path, { ...init, signal: controller.signal })
  } catch (e) {
    // 超时中止统一转本地化文案；真实网络错误原样抛出（保留连接拒绝等语义）
    if (e instanceof DOMException && e.name === 'AbortError') throw new Error(t('common.requestTimeout'))
    throw e
  } finally {
    window.clearTimeout(timer)
  }
}

export async function postJson<T = Record<string, unknown>>(path: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> {
  const response = await fetchWithTimeout(path, {
    method: 'POST',
    // x-xingyuan-write：服务端跨站写闸门的凭证头（见 src/routes/index.ts 的说明），改名须同步
    headers: { 'content-type': 'application/json', 'x-xingyuan-write': '1' },
    body: JSON.stringify(body),
  }, timeoutMs)
  return parsePayload<T>(response, () => t('common.actionFailed'))
}

export async function getJson<T>(path: string): Promise<T> {
  const response = await fetchWithTimeout(path, { headers: { accept: 'application/json' } })
  return parsePayload<T>(response, () => t('common.requestFailed'))
}

async function parsePayload<T>(response: Response, fallback: () => string): Promise<T> {
  // HTTP 层错误的状态码后缀走本地化键（zh 全角 / en 半角括号），不硬编码全角括号
  const withStatus = (message: string): string => `${message}${t('common.httpStatus', { status: response.status })}`
  let payload: T & { error?: string; code?: string; params?: Record<string, unknown> }
  try {
    payload = await response.json() as typeof payload
  } catch {
    throw new Error(withStatus(fallback()))
  }
  if (!response.ok) {
    if (typeof payload.code === 'string' && payload.code !== '') {
      throw new ActionError(payload.code as ActionErrorCode, payload.error ?? fallback(), payload.params)
    }
    throw new Error(payload.error !== undefined ? withStatus(payload.error) : withStatus(fallback()))
  }
  return payload
}
