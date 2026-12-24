/**
 * 宿主版本闸门对拍门禁（dsh 0.1.7-rc.1 新增机制，本仓库的响亮拦截防线）。
 *
 * 背景：rc.1 起 dsh 在装配前按包声明的 peerDependencies 校验宿主版本——
 * `dsh-app-boot` 的 `evaluatePluginCompatibility` 对每个 `@deepseek-ai/dsh` /
 * `@deepseek-ai/dsh-*` peer 跑 `semver.satisfies(宿主版本, 范围, { includePrerelease: true })`，
 * 不符者**整包静默跳过**（真机已见第三方包因此消失），豁免走 profile 的
 * compatibility.json + `dsh plugin allow-version`。这推翻了此前「peer 不是闸门」的记录：
 * 现在 peer 范围是唯一能在装/启阶段拦下不兼容升级的机制——而它**只看声明出来的 peer**。
 *
 * 本文件锁四件事：
 * 1. 每个 dsh-* peer 的范围必须被 devDependencies 钉住的那一版满足（否则 typecheck
 *    校的不是用户跑的那版，且范围本身写错）；
 * 2. node_modules 里真实解析到的版本 == 钉住版本（防锁文件漂到别代）；
 * 3. peer 集合必须覆盖「补丁里点名的宿主包 + dsh.client.inject 点名的宿主包」——
 *    client 半侧正是 0.1.7-alpha.2→rc.1 唯一真变了代码的那一半，漏声明即闸门不覆盖它；
 * 4. **每一条声明支持的宿主版本线都必须被每个 peer 范围放行**，且范围不得放开到
 *    没核对过的代（0.6.5 那次实况：peer 写 `^0.1.7-rc.1` 而用户升到 0.2.0-rc.1，
 *    `dsh --dump-config` 直接报 `skipping profile bundle "@starwish-ai/xingyuan-dsh"`，
 *    星愿整体消失——「适配多版本」只有机械断言每条线才算承诺）。
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CORE_SCHEMA, Type, load } from 'js-yaml'
import semver from 'semver'

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const pkg = require('../package.json') as {
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
  engines?: { dsh?: string }
  dsh?: { client?: { inject?: string[] } }
}

/** 受闸门校验的 peer：宿主只查 @deepseek-ai/dsh 与 @deepseek-ai/dsh-* 两类键。 */
const gatedPeers = Object.entries(pkg.peerDependencies)
  .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))

/**
 * 本包声明适配的宿主版本线（逐条按字节核对过接缝的那一版）。
 * 新增一条支持线 = 先核对再往这里加一项，peer 范围与本列表由下面的断言强制同步。
 */
const SUPPORTED_DSH_VERSIONS = ['0.1.7-rc.1', '0.2.0-rc.1', '0.3.0-rc.2'] as const

/** 没核对过的下一代：peer 范围必须仍然拦住它（放开＝无声承诺）。 */
const UNTESTED_DSH_VERSION = '0.4.0-rc.1'

/**
 * 用宿主补丁的方言读 cordis.patch.yml（`!!js` 与本测试无关，读成不透明表达式节点即可，
 * 与 test/preset-declaration.test.ts 同一套加载器）。
 */
const jsExprType = new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (data: string) => ({ __jsExpr: data }),
})

/** cordis.patch.yml 里以 name: 点名的宿主包（组合层依赖，与代码 import 同等真实）。 */
function patchedHostPackages(): string[] {
  const text = readFileSync(join(pkgRoot, 'cordis.patch.yml'), 'utf8')
  const document = load(text, { schema: CORE_SCHEMA.extend([jsExprType]) }) as unknown
  const names: string[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk)
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>
      if (typeof record.name === 'string') names.push(record.name)
      Object.values(record).forEach(walk)
    }
  }
  walk(document)
  return names
}

/** cordis.patch.yml 里带 id 与 name 的宿主行（顶层补丁/insert 列表）。 */
function patchedHostRows(): Array<{ id: string; name: string }> {
  const text = readFileSync(join(pkgRoot, 'cordis.patch.yml'), 'utf8')
  const document = load(text, { schema: CORE_SCHEMA.extend([jsExprType]) }) as unknown
  const rows: Array<{ id: string; name: string }> = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk)
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>
      if (typeof record.id === 'string' && typeof record.name === 'string') {
        rows.push({ id: record.id, name: record.name })
      }
      Object.values(record).forEach(walk)
    }
  }
  walk(document)
  return rows
}

/** src/ 全量源码文本（host 与 client 两半侧的 import / declare module 都在里面）。 */
const allSource = readdirSync(join(pkgRoot, 'src'), { recursive: true })
  .filter((name): name is string => typeof name === 'string' && name.endsWith('.ts'))
  .map((name) => readFileSync(join(pkgRoot, 'src', name), 'utf8'))
  .join('\n')

function installedVersion(name: string): string {
  return require(`${name}/package.json`).version as string
}

describe('dsh 版本闸门对拍（peer 范围 ↔ 钉住版本 ↔ 实装版本）', () => {
  it('peer 列表非空且全部为受闸门校验的 dsh 包', () => {
    expect(gatedPeers.length).toBeGreaterThan(0)
  })

  it('每个 dsh-* peer 的范围被 devDependencies 钉住的那一版满足', () => {
    for (const [name, range] of gatedPeers) {
      const pinned = pkg.devDependencies[name]
      expect(pinned, `peer ${name} 缺 devDependencies 精确钉版`).toBeTruthy()
      expect(
        semver.satisfies(pinned!, range, { includePrerelease: true }),
        `peer ${name} 范围 ${range} 不被钉住版本 ${pinned} 满足`,
      ).toBe(true)
    }
  })

  it('每一条声明支持的宿主版本线都被全部 dsh-* peer 范围放行（闸门实测同判定）', () => {
    for (const [name, range] of gatedPeers) {
      for (const version of SUPPORTED_DSH_VERSIONS) {
        expect(
          semver.satisfies(version, range, { includePrerelease: true }),
          `用户跑 dsh ${version} 时整包会被跳过：peer ${name} 范围 ${range} 不满足`,
        ).toBe(true)
      }
      // 钉住的那一版必须也在支持列表里，否则「支持列表」与实装/校验面脱钩
      expect(
        SUPPORTED_DSH_VERSIONS.includes(pkg.devDependencies[name] as typeof SUPPORTED_DSH_VERSIONS[number]),
        `peer ${name} 钉住 ${pkg.devDependencies[name]}，不在已核对的支持版本线 ${SUPPORTED_DSH_VERSIONS.join(' / ')} 内`,
      ).toBe(true)
    }
  })

  it('范围不得放开到没核对过的宿主代（下一代必须显式加线）', () => {
    for (const [name, range] of gatedPeers) {
      expect(
        semver.satisfies(UNTESTED_DSH_VERSION, range, { includePrerelease: true }),
        `peer ${name} 范围 ${range} 把未核对的 ${UNTESTED_DSH_VERSION} 也放行了`,
      ).toBe(false)
    }
  })

  it('engines.dsh 按最新宿主规范声明，覆盖支持版本线并拦住未核对版本', () => {
    const range = pkg.engines?.dsh
    expect(typeof range === 'string' && range.trim() !== '', 'package.json 需声明 engines.dsh 版本范围').toBe(true)
    for (const version of SUPPORTED_DSH_VERSIONS) {
      expect(
        semver.satisfies(version, range!, { includePrerelease: true }),
        `engines.dsh ${range} 未放行已核对版本线 ${version}`,
      ).toBe(true)
    }
    expect(
      semver.satisfies(UNTESTED_DSH_VERSION, range!, { includePrerelease: true }),
      `engines.dsh ${range} 把未核对的 ${UNTESTED_DSH_VERSION} 也放行了`,
    ).toBe(false)
  })

  it('node_modules 实装版本与 devDependencies 钉版一致（typecheck 面 == 发布声明面）', () => {
    for (const [name, range] of gatedPeers) {
      const installed = installedVersion(name)
      expect(installed, `${name} 实装 ${installed} != 钉住 ${pkg.devDependencies[name]}`)
        .toBe(pkg.devDependencies[name])
      expect(range).toMatch(/^\^\d+\.\d+\.\d+/)
    }
  })

  it('补丁与 client inject 点名的宿主包全部进了 peer（闸门覆盖面 = 真实依赖面）', () => {
    const declared = new Set(Object.keys(pkg.peerDependencies))
    const injected = pkg.dsh?.client?.inject ?? []
    expect(injected.length, '缺少 dsh.client.inject 声明').toBeGreaterThan(0)
    for (const name of [...patchedHostPackages(), ...injected]) {
      if (!name.startsWith('@deepseek-ai/dsh-')) continue
      expect(declared.has(name), `${name} 被本包点名使用，却未声明为 peer（不受闸门保护）`).toBe(true)
    }
  })

  it('不得虚标：每个 dsh-* peer 都被源码 import、补丁/inject 点名，或对应 inject 的服务键', () => {
    const used = new Set<string>([...patchedHostPackages(), ...(pkg.dsh?.client?.inject ?? [])])
    // 服务接缝型依赖（如 dsh-system-prompt：只用 ctx.systemPrompt，无值导入）的合法证据
    // 是对应的服务键出现在某个 inject 清单里——dsh 的服务键即包名的驼峰形式。
    const serviceKeys = [...allSource.matchAll(/inject\s*=\s*\[([^\]]*)\]/g)]
      .flatMap((match) => [...(match[1] ?? '').matchAll(/'([^']+)'/g)].map((item) => item[1]))
    const camel = (name: string): string => name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
    for (const [name] of gatedPeers) {
      const shortName = name.replace('@deepseek-ai/dsh-', '')
      const referenced = allSource.includes(name) || used.has(name) || serviceKeys.includes(camel(shortName))
      expect(referenced, `peer ${name} 既无源码引用、也不被补丁/inject/服务键证实（虚标）`).toBe(true)
    }
  })

  it('不重复声明官方 dsh-web-app 已贡献的 schedule 行（否则插件更新/卸载报 bundle-in-use）', () => {
    // DSH 0.3.0-rc.5 的 @deepseek-ai/dsh-web-app/cordis.patch.yml 已插入 id: schedule。
    // 插件管理器把本包补丁里的每一行都当作本包贡献；同一行 id/name 若仍被官方宿主激活，
    // 卸载旧版时就会判定本包仍在使用、抛 bundle-in-use，导致更新整体失败。
    // 本包只消费宿主原生 schedule_* 工具，不拥有/补插这一行，也不声明已用不到的 peer。
    const rows = patchedHostRows()
    expect(
      rows.some((row) => row.id === 'schedule' || row.name === '@deepseek-ai/dsh-schedule'),
      'cordis.patch.yml 不得再补插 @deepseek-ai/dsh-schedule（DSH 0.3.0-rc.5+ 由 dsh-web-app 官方提供）',
    ).toBe(false)
    expect(pkg.peerDependencies['@deepseek-ai/dsh-schedule']).toBeUndefined()
    expect(pkg.devDependencies['@deepseek-ai/dsh-schedule']).toBeUndefined()
  })
})
