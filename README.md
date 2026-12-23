# 星愿 XingYuan for DeepSeek Harness

[![npm version](https://img.shields.io/npm/v/@starwish-ai/xingyuan-dsh)](https://www.npmjs.com/package/@starwish-ai/xingyuan-dsh)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![CI](https://github.com/starwish-ai/xingyuan-dsh/actions/workflows/ci.yml/badge.svg)](https://github.com/starwish-ai/xingyuan-dsh/actions/workflows/ci.yml)

简体中文 | [English](./README.en-US.md)

星愿是一个面向 DeepSeek Harness 的愿望与习惯养成插件（插件组合包 + Agent Preset），通过对话创建愿望、拆解任务、按机会日打卡，并在会话内提供视图页与设置页。

## 功能

- **对话驱动**：使用自然语言创建、查询、更新愿望与任务，自动检测相似项
- **机会日打卡**：支持打卡、补卡、取消与未来预勾，进度按当天实时重算
- **承诺口径进度**：仅已领取任务计入进度；所有承诺任务完成且无待领取任务时愿望达成
- **微行动**：将任务拆解为 3–7 个步骤并引导逐步完成或跳过
- **成长体系**：Lv.1–Lv.10 等级、连续打卡加成、统计卡与近 30 天柱状图
- **会话视图**：今日 / 愿望 / 任务 / 日历 / 成长 / 记忆 六个标签页，按钮直接调用动作接口；默认仅在星愿预设会话显示，可在设置中调整
- **记忆与图表**：记忆自动注入上下文（上限可配），支持增删改查；15 种统计图表渲染为卡片
- **页面与对话同权**：页面操作与对话工具共用同一业务层，结果一致
- **数据与备份**：设置页一键导出/导入完整备份；删除任务/愿望、删除或清空记忆前自动创建本地快照，可在设置页或删除后的「撤销」提示中恢复（快照写入失败会拒绝删除）
- **主题**：深浅色跟随应用

工具仅挂载在选择「星愿」预设的会话中，不影响其他会话。

## 安装

需要 DeepSeek Harness `0.1.7-rc.1`、`0.2.0-rc.1` 或 `0.3.0-rc.2`。

```sh
dsh plugin --profile web add @starwish-ai/xingyuan-dsh
```

启动 Web GUI 后，在 agent 选择器中选择「星愿」即可使用。升级 DSH 前请先阅读 [AGENTS.md](./AGENTS.md) 的兼容性说明。

## 数据与备份

- 业务数据：`~/.dsh/xingyuan/xingyuan.sqlite`
- 本地快照：`~/.dsh/xingyuan/snapshots/`（文件名即快照 ID）
- 设置偏好：`~/.dsh/profiles/<profile>/cordis.patch.yml` 中本插件的配置行

卸载或升级插件不会删除以上数据。日常备份可直接用 **设置 → 星愿 → 数据与备份**：

- **导出数据文件**：下载完整 JSON 备份，包含愿望、任务、打卡、微行动、记忆、画像与部分偏好；
- **导入备份文件 / 恢复快照**：先自动给当前数据拍一份「恢复前自动备份」，校验通过后全量替换，失败自动回滚；成功后页面重新加载；
- 删除任务/愿望、批量删除、删除或清空记忆、重开微行动（含用新计划覆盖已完成的拆解）前会自动创建本地快照，默认保留最近 20 份；快照写入失败会中止本次删除/覆盖，避免不可逆丢失；
- 写操作确认策略（`confirmWrites` / `confirmOps`）是本机安全策略，刻意不包含在备份与恢复中，只能由用户本人在设置页修改；
- 备份/恢复是用户专属的设置页能力，不暴露为模型工具。

## 设置（Web GUI → 设置 → 星愿）

| 配置项 | 说明 |
| --- | --- |
| 教练风格 | 温柔 / 幽默 / 严格 |
| 用户画像 | 昵称、职业、兴趣 |
| 写操作二次确认 | 总开关与六个类目（创建 / 打卡 / 取消打卡 / 领取 / 修改 / 保存记忆）；删除始终确认且不可关闭 |
| 记忆注入上限 | 每轮注入上下文的记忆条数 |
| 标签页显示 | 跟随会话 / 始终显示 / 始终隐藏，支持逐标签勾选；默认跟随会话 |
| 确认卡语言 | 中文 / English，默认中文 |
| 数据与备份 | 导出/导入备份、本地快照列表与一键恢复；恢复前自动备份当前数据 |

记忆注入上限、标签页显示与确认卡语言也可在对话中直接调整；写操作二次确认仅可在设置页修改。

## 开发

```sh
pnpm install
pnpm typecheck
pnpm build   # tsc + tsdown；集成测试依赖 lib/ 产物
pnpm test    # vitest
```

架构与开发规范见 [AGENTS.md](./AGENTS.md)，贡献流程见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

发布：推送 `v*` tag 会触发构建、测试并发布到 npm（预发布版本使用 `alpha` 标签）。

## License

[MIT](./LICENSE)
