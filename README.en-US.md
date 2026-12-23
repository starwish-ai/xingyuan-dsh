# XingYuan for DeepSeek Harness

[![npm version](https://img.shields.io/npm/v/@starwish-ai/xingyuan-dsh)](https://www.npmjs.com/package/@starwish-ai/xingyuan-dsh)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![CI](https://github.com/starwish-ai/xingyuan-dsh/actions/workflows/ci.yml/badge.svg)](https://github.com/starwish-ai/xingyuan-dsh/actions/workflows/ci.yml)

[简体中文](./README.md) | English

XingYuan is a wish and habit-building plugin for DeepSeek Harness, delivered as a plugin bundle and agent preset. It supports creating wishes, breaking down tasks, and checking in on opportunity days through conversation, with in-session view pages and a settings page.

## Features

- **Conversation-driven**: create, search, and update wishes and tasks in natural language with duplicate detection
- **Opportunity-day check-ins**: check in, make up, cancel, and pre-check future dates; progress is recomputed against today
- **Commitment-based progress**: only claimed tasks count; a wish is achieved when all committed tasks are done and none remain unclaimed
- **Micro-actions**: split a task into 3–7 steps and complete or skip them one by one
- **Growth**: Lv.1–Lv.10 levels, streak bonus, stats cards, and a 30-day bar chart
- **Session views**: Today / Wishes / Tasks / Calendar / Growth / Memory tabs; buttons call action endpoints directly. Shown only in XingYuan-preset sessions by default and configurable in Settings
- **Memory & charts**: memories injected into context (limit configurable) with CRUD; 15 chart types rendered as cards
- **UI/chat parity**: page actions and chat tools share the same business layer and produce consistent results
- **Data & backup**: export/import full backups from Settings; automatic local snapshots before deleting tasks/wishes or deleting/clearing memories, restorable from Settings or the post-delete Undo toast (a failed snapshot refuses the delete)
- **Theme**: follows the app's light/dark mode

Tools are mounted only in sessions using the XingYuan preset and do not affect other sessions.

## Install

Requires DeepSeek Harness `0.1.7-rc.1`, `0.2.0-rc.1`, or `0.3.0-rc.2`.

```sh
dsh plugin --profile web add @starwish-ai/xingyuan-dsh
```

After starting the Web GUI, select "星愿" (XingYuan) in the agent picker. Read the compatibility notes in [AGENTS.md](./AGENTS.md) before upgrading DSH.

## Data & Backup

- Business data: `~/.dsh/xingyuan/xingyuan.sqlite`
- Local snapshots: `~/.dsh/xingyuan/snapshots/` (the filename is the snapshot ID)
- Preferences: this plugin's row in `~/.dsh/profiles/<profile>/cordis.patch.yml`

Uninstalling or upgrading the plugin preserves both. For day-to-day backups use **Settings → XingYuan → Data & backup**:

- **Export data file**: downloads a complete JSON backup with wishes, tasks, check-ins, micro-steps, memories, profile and some preferences;
- **Import file / Restore snapshot**: automatically snapshots the current data first, validates, then replaces all data; failures roll back automatically; the page reloads on success;
- Deleting tasks/wishes, batch deletes, deleting or clearing memories, and restarting a micro-action (including replacing a completed plan with a new one) create a local snapshot first; the latest 20 are kept by default. If a snapshot cannot be written, the destructive operation is refused;
- Write-confirmation policy (`confirmWrites` / `confirmOps`) is local security policy and is deliberately excluded from backups and restores; only the user can change it in Settings;
- Backup/restore is a user-only Settings capability and is not exposed as a model tool.

## Settings (Web GUI → Settings → XingYuan)

| Option | Description |
| --- | --- |
| Coach style | Gentle / humorous / strict |
| User profile | Nickname, occupation, interests |
| Write confirmation | Master switch plus six categories (create / check-in / cancel check-in / claim / edit / save memory); deletion always confirms and cannot be disabled |
| Memory injection limit | Number of memories injected per turn |
| Tab visibility | Follow session / always show / always hide, with per-tab toggles; defaults to follow session |
| Confirm card language | Chinese / English, defaults to Chinese |
| Data & backup | Export/import backups, list local snapshots and restore; current data is backed up automatically before restoring |

Memory injection limit, tab visibility, and confirm card language can also be adjusted in chat; write confirmation can only be changed in Settings.

## Development

```sh
pnpm install
pnpm typecheck
pnpm build   # tsc + tsdown; integration tests depend on lib/
pnpm test    # vitest
```

See [AGENTS.md](./AGENTS.md) for architecture and development rules, and [CONTRIBUTING.md](./CONTRIBUTING.md) for the contribution guide.

Release: pushing a `v*` tag builds, tests, and publishes to npm (prereleases use the `alpha` dist-tag).

## License

[MIT](./LICENSE)
