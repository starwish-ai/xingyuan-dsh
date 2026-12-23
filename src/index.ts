/**
 * 星愿 bundle 常驻入口：
 * 1) 打开 xingyuan 领域并发布同名服务；
 * 2) 注册 /xingyuan/* 数据 API 与页面路由；
 * 3) 激活期对会话日志做自愈（当前格式补 ignorable、旧格式去毒，见 session-log-repair.ts）。
 * （sqlite 后端在独立行 '@starwish-ai/xingyuan-dsh/sqlite'，Agent 预设「星愿」在
 *  preset-xingyuan 声明行，均见 cordis.patch.yml。）
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
// 纯类型导入：只取 dsh-settings 对 Context.settings 的声明合并，不留运行时 import
import type {} from '@deepseek-ai/dsh-settings'
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import { makeXingyuanStore, xingyuanDomainSpec } from './domain.js'
import { SETTINGS_ENTRY_ID, type PrefPatch, type UiSettings } from './pref-policy.js'
import { PrefSettingsFields, readPrefSettings } from './pref-settings.js'
import { normalizeHiddenTabs } from './tab-policy.js'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { registerXingyuanRoutes } from './routes/index.js'
import { repairSessionLogs, resolveDshHome } from './session-log-repair.js'
import { sweepOrphans } from './consistency-sweep.js'
import { UiSettingsFields } from './ui-settings.js'
import { BackupError, createBackupService, type BackupService } from './backup.js'
import { SNAPSHOT_KEEP_DEFAULT } from './backup-format.js'

export { xingyuanDomainSpec, DOMAIN_VERSION, COACH_STYLES } from './domain.js'
export type { CoachStyle, WishRecord, TaskRecord, CheckinRecord, MemoryRecord, XingyuanStore } from './domain.js'

/** Cordis 插件名。 */
export const name = 'xingyuan'

/**
 * 主行配置字段表 = 技术参数（非 volatile，改之重启本行）+ 两组成员偏好
 * （volatile，改之原地生效且被宿主投影成「设置 → 星愿」的可编辑表单）。
 * 偏好字段表在 pref-settings.ts / ui-settings.ts 各自持有，此处只做组装。
 */
const configFields = {
  /** 区间查询默认天数窗。 */
  rangeDefaultDays: z.number().default(7),
  /** 区间查询天数窗上限。 */
  rangeMaxDays: z.number().default(31),
  /** 记忆列表单页条数（分页端点缺省 limit）。 */
  memoryListLimit: z.number().default(500),
  /**
   * 激活期会话日志自愈（默认开）：迁移边接受 ignorable 的那一侧（v3 起，含当前代）
   * 补 `"ignorable": true` 标记，更旧代的星愿事件替换为官方惰性事件（详见
   * session-log-repair.ts 头注；v0→v1/v1→v2/v2→v3 三条边拒绝未知历史事件）。
   * 不含星愿事件的文件零写入。
   */
  repairSessionLogs: z.boolean().default(true),
  /** 本地快照目录；留空 = `$DSH_HOME/xingyuan/snapshots`（默认与业务库同目录树下）。 */
  backupDir: z.string().default(''),
  /** 本地自动/手动快照保留份数（轮转上限，夹取到 1–200）。 */
  backupKeep: z.number().default(SNAPSHOT_KEEP_DEFAULT),
  ...PrefSettingsFields,
  ...UiSettingsFields,
}

/** 配置 schema（默认值写进 schema；volatile 标记即「界面可改、改了不重启」）。 */
export const Config = z.object(configFields)

/**
 * 解析后的配置形状，直接从字段表推出——不另写一份 interface，
 * 免得 schema 与类型各自漂移。volatile 字段在此是 `Volatile<T>` 引用，
 * 读当前值须 `.get()`。
 */
export type Config = Schemastery.ObjectT<typeof configFields>

/** 依赖：storageDomain（领域设施）、webServer（页面路由）、sessions（活会话枚举）、
 *  sqlite 后端生命周期键（官方 storage 契约：数据形式提供方注入它，使激活不与
 *  后端注册发生竞态——不依赖 patch 的行顺序）。 */
export const inject = ['webServer', 'storageDomain', 'sessions', storageBackendServiceKey('sqlite')]

export async function apply(ctx: Context, config: Config): Promise<void> {
  let disposed = false
  let domain: Domain<typeof xingyuanDomainSpec> | undefined
  // 服务访问须在 apply 活跃期完成——异步间隙访问 ctx.* 会命中 inactive context
  const { webServer, storageDomain, sessions } = ctx
  ctx.effect(() => async () => {
    disposed = true
    if (domain) await domain.close()
  })
  // 偏好读取 thunk：每次调用现取 volatile 引用的当前值。它由领域服务持有，
  // preset 层经 ctx.xingyuan.prefs() / .uiPrefs() 读取。偏好挂在常驻主行上，故不存在
  // 「整页可见而数据缺席」的时序问题（来龙去脉见 src/pref-settings.ts 头注）。
  const readPrefs = () => readPrefSettings(config)
  const readUiPrefs = (): UiSettings => ({
    tabVisibilityMode: config.tabVisibilityMode.get(),
    hiddenTabs: normalizeHiddenTabs(config.hiddenTabs.get()),
  })
  // 本插件自带「设置 → 星愿」整页，关掉宿主对这一行的自动生成页；
  // 同一处捕获 settings 表单引用供对话侧写偏好使用（ctx.inject 的回调在后续微任务才跑，
  // 故只能在回调里取值、在调用时判空——异步间隙访问 ctx.* 会命中 inactive context）。
  let settingsForms: Context['settings'] | undefined
  ctx.inject(['settings'], (inv) => {
    settingsForms = inv.settings
    inv.effect(() => inv.settings.configure({ auto: false }, ctx.fiber))
  })
  // 偏好唯一写路径：宿主按行 id 把 volatile 字段落到 profile 补丁（与设置页 configForms
  // 同一个表单实例、同一份存储）。这里不做校验也不承诺成功——调用方须读回比对（§5.8）。
  const writePrefs = async (patch: PrefPatch): Promise<void> => {
    if (settingsForms === undefined) throw new Error('settings 表单未就绪，无法写入偏好')
    await settingsForms.update(SETTINGS_ENTRY_ID, patch)
  }
  // 领域打开后才 provide：注入方（preset 子树）由 cordis inject 语义等待本行
  // 激活完成，早于 provide 的读侧会拿到 undefined
  const opened = await storageDomain.open(xingyuanDomainSpec)
  if (disposed) {
    void opened.close()
    return
  }
  domain = opened
  // 备份服务在 store 之后构造（需要 store 读写数据）；store 的 runDestructive 先经闭包引用它，
  // 首次实际删除发生在激活完成之后，届时 backup 必已就绪。未就绪时 fail-closed 拒绝破坏性操作。
  let backup: BackupService | undefined
  const store = makeXingyuanStore(opened, readPrefs, readUiPrefs, writePrefs, async (reason, operation) => {
    if (backup === undefined) throw new BackupError('backup_failed', '备份服务未就绪，已拒绝破坏性操作')
    return backup.runDestructive(reason, operation)
  })
  const backupDir = config.backupDir.trim() === ''
    ? join(resolveDshHome(), 'xingyuan', 'snapshots')
    : config.backupDir
  backup = createBackupService({ store, dir: backupDir, keep: config.backupKeep })
  ctx.provide('xingyuan', store)
  // 路由注册经 ctx.effect 挂载：register 返回的 disposer 在卸载/HMR 时注销 /xingyuan
  // 前缀——否则重激活会因重复 (kind,path) 抛错，旧 handler 还会服务已关闭的领域
  ctx.effect(() => registerXingyuanRoutes(webServer, ctx.xingyuan, config, backup))
  // 启动一致性清扫（契约内无事务的级联删除补偿控制）：fire-and-forget 不阻塞激活，
  // 异常只告警——清扫是收敛性补救，失败留给下次启动重试
  void sweepOrphans(ctx.xingyuan)
    .then((report) => {
      if (report.orphanCheckins + report.orphanTasks + report.orphanMicroEntries > 0) {
        console.log(`[xingyuan] 一致性清扫：清除孤儿打卡 ${report.orphanCheckins} 条、孤儿任务 ${report.orphanTasks} 个、悬挂微行动 ${report.orphanMicroEntries} 项`)
      }
    })
    .catch((error) => {
      console.warn('[xingyuan] 一致性清扫异常（已忽略，下次启动重试）：', error)
    })
  if (config.repairSessionLogs) {
    try {
      const report = await repairSessionLogs({ listLiveSessionIds: () => liveSessionIds(sessions) })
      if (report.patched > 0) {
        const parts: string[] = []
        if (report.eventsMarked > 0) parts.push(`补标 ${report.eventsMarked} 条卡片事件`)
        if (report.neutralized > 0) parts.push(`旧格式会话迁移前替换 ${report.neutralized} 条卡片事件（历史卡片不再回放）`)
        console.log(`[xingyuan] 会话日志自愈：${parts.join('，')}（${report.patched} 个会话，扫描 ${report.scanned}）`)
      }
      for (const warning of report.warnings) console.warn(`[xingyuan] 会话日志自愈跳过：${warning}`)
    } catch (error) {
      // 自愈是尽力而为的补救，任何异常不得阻断插件激活
      console.warn('[xingyuan] 会话日志自愈异常（已忽略）：', error)
    }
  }
}

// ===== 会话日志自愈的宿主接线 =====

/** 宿主 sessions 服务的最小结构面（避免对内部类型定义的耦合）。 */
interface MinimalSessionsService {
  list?: () => readonly unknown[]
}

/** 结构化读取活会话 id；服务缺席或形状不符时返回空集（自愈退化为全量尝试）。 */
function liveSessionIds(service: unknown): ReadonlySet<string> {
  try {
    const list = (service as MinimalSessionsService | undefined)?.list?.() ?? []
    const ids = new Set<string>()
    for (const session of list) {
      const record = session as { header?: { id?: unknown }; id?: unknown } | null
      const id = record?.header?.id ?? record?.id
      if (typeof id === 'string' && id !== '') ids.add(id)
    }
    return ids
  } catch {
    return new Set<string>()
  }
}
