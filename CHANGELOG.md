# Changelog

All notable changes to `agy-hud` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [v0.4.0] - 2026-12-30

### Highlights

- Coding agents dispatched from the current conversation (for example Codex or Claude runs) now appear live below the status line: agent, task, elapsed time, current action and last activity or outcome, for any tool that writes [Agent Progress v1](https://github.com/ifelseboyxx/agy-hud/blob/main/docs/host-contracts.md) files.

### Added

- **hud**: show live progress of the coding agents this conversation dispatched under every preset, read from Agent Progress v1 files (`$AGENT_PROGRESS_DIR` or `${XDG_STATE_HOME:-~/.local/state}/agent-progress/`) with up to three job rows and an overflow row. Runs started by another client or another conversation stay hidden, and runs that do not name one are shown. ([e560625](https://github.com/ifelseboyxx/agy-hud/commit/e560625b0a50ca840b0c6de50857644e9ad97533))

### Fixed

- **scripts**: retry transient lock errors when refreshing retired chunk mtime ([d5b0888](https://github.com/ifelseboyxx/agy-hud/commit/d5b088856c80397a6391dd565785d933e82dbaff))

## [v0.3.0] - 2026-12-15

### Highlights

- Align live HUD, OSC 8 Markdown, and `agy-hud snapshot` Context Budget reconciliation with Antigravity CLI `v1.5.30+` effective auto-compaction ceilings, including exact `BigInt` floor validation for `AGY_CLI_AUTO_COMPACT_OVERRIDE`, corroborated `/resume` override adoption and unset degradation, `/model` switch fail-closed fallback, and verified `Override <label>` provenance in Markdown and CLI snapshots.
- Display completed session compaction counts (`cmp:N`) inline on the live HUD `Context` bar and `zen` tail, degrading cleanly on narrow panes while staying aligned with `Compacted ×N` in Markdown and CLI snapshots.
- Upgrade the telemetry cache schema to `v5` (retaining `v3`/`v4` as fallback-only) to re-decode unresolved `MODEL_PLACEHOLDER_*` rows, isolate Orchestrator per-role `ctxMax` by model enum, unify bounded model-name sanitization across all three surfaces, and enforce safe-integer and filename-bound envelope `convId` checks.

### Added

- **hud**: align context budget with host ceiling and show compaction count ([d2926d6](https://github.com/ifelseboyxx/agy-hud/commit/d2926d624faef376a7e69c5f337ff9364fed2257))

## [v0.2.2] - 2026-12-10

### Highlights

- Honor host global/system gitconfig and XDG ignore files during Git status collection while neutralizing configured `filter.*`/`diff.*` command drivers (including `required=true`) under a 256-override `GIT_CONFIG_COUNT` fail-closed cap.
- Isolate live Git unit/integration tests from host `HOME`/`XDG_CONFIG_HOME` configs and verify symmetric 256-override pass and 257-override fail-closed boundary behavior.

### Changed

- **git**: honor host global/system gitconfig and XDG ignore files by default during Git status collection while neutralizing configured `filter.*`/`diff.*` command drivers (including `required=true`) under a 256-override `GIT_CONFIG_COUNT` fail-closed cap.

### Fixed

- **collectors**: honor host gitconfig with bounded driver neutralization and isolate git tests ([2a75a10](https://github.com/ifelseboyxx/agy-hud/commit/2a75a107d151d48b66e461a39124db86a6762368))

## [v0.2.1] - 2026-12-09

### Highlights

- Propagate a shared per-frame `deadlineMs` render budget (`400 ms` default on POSIX, `1000 ms` on Windows) across Git status collection, process ancestor detection, session telemetry reads, snapshot envelope lock waits, and orphan cleanup so expired frames degrade cleanly using warm caches without spawning extra subprocesses or poisoning degraded caches.
- Harden read-only SQLite WAL snapshots to open isolated temp copies strictly with `{ readOnly: true }`, abort `256 KiB` copy loops immediately on deadline expiry without retrying, and reclaim orphaned `os.tmpdir()/agy-hud-rodb-*` directories via a throttled, bounded sweep (`agy_hud_rodb_sweep.json`, 5 min interval, 10 min grace, `lstat` directory + POSIX uid verified).
- Refresh project logo assets (`assets/logo.png` and `assets/logo.svg`) and document the `agy-switch` companion tool in `README.md` / `README.zh-CN.md`.

### Fixed

- **hud**: enforce shared render deadline and harden readonly SQLite snapshots ([41459c5](https://github.com/ifelseboyxx/agy-hud/commit/41459c53e69426a08609c31dc88900c905785ff7))

## [v0.2.0] - 2026-12-07

### Highlights

- Upgrade the HUD Git status segment to a unified two-domain display (`git:(branch =N ↑A↓B) Nf +X -Y`, degrading to `git:(branch =N) Nf` below 100 columns), reporting deduplicated changed file counts (`GitStatusInfo.changedFiles`) and adding bounded untracked text file line counts (`200` entries / `50` files / `256 KiB` per file / `2 MiB` total / wall-clock deadline, skipping symlinks and NUL-byte binaries) alongside unborn-HEAD empty-tree diffs.
- Harden cached Git subprocess collection with `GIT_NO_LAZY_FETCH`, `GIT_ALLOW_PROTOCOL`, `GIT_ATTR_NOSYSTEM`, neutralized repo-local `filter.*`/`diff.*` command configs, a `4 MiB` stdout buffer with `ENOBUFS` fallback to `--untracked-files=normal`, short-TTL degraded negative caching, and refreshed `assets/preview.png` and tracked `dist/` bundles.

### Added

- **hud**: render two-domain git status with changed file count and untracked lines ([efdb49f](https://github.com/ifelseboyxx/agy-hud/commit/efdb49f687a15dcf7cadbb44cf665fca4bfe5d8d))

## [v0.1.5] - 2026-12-03

### Highlights

- Remove the 24-bit TrueColor background fill, per-character multi-color gradient, and dynamic active-turn shimmer from peak thinking effort tiers, rendering each tier (`low`, `medium`, `high`, model-ceiling `high`, and `xhigh`/`max`) as a clean static solid foreground color across single-model and `Orchestrator` displays.
- Clean up now-unused ANSI helpers (`BG_DEFAULT`, `bgRgbEscape`, `lerpRgb`), align `isActiveTurnPhase` naming with Turn Phase terminology, and refresh `assets/preview.png` and tracked `dist/` bundles.

### Fixed

- **hud**: simplify peak effort to static solid tier colors ([1383df1](https://github.com/ifelseboyxx/agy-hud/commit/1383df11981a334593ad4b577dbe59f779226ec4))

## [v0.1.4] - 2026-12-03

### Highlights

- Remove effort-ignition switch transitions and their per-frame file lock / disk state writes, cutting in-process HUD render overhead while keeping model-ceiling amber (`high`) and violet (`xhigh`/`max`) badges, independent Orchestrator role styling, and zero-I/O active-turn shimmer.
- Keep legacy `v0.1.3` `agy_hud_ignition_*` cache, `.tmp`, and `.lock` patterns in the cache registry so existing files from upgraded installs are automatically reclaimed; remove the `v0.1.3` `PeakIgnitionTier`, `HudIgnitionFrame`, and `RenderHudOptions.ignition` TypeScript API exports.

### Performance

- **hud**: remove effort-ignition transitions and per-frame state lock ([2b932e2](https://github.com/ifelseboyxx/agy-hud/commit/2b932e2e0c9cb3d04fc1542d35c26c852ee4c990))

## [v0.1.3] - 2026-12-03

### Highlights

- Add amber badges for model-ceiling `high` and violet badges for `xhigh` and `max`. TrueColor pulses follow active-turn switches, with steady badges at the idle prompt and independent Orchestrator role styling.
- Track the latest effort observation per session so delayed frames cannot replay a pulse. Resume a steady badge when the model segment or TrueColor becomes available again.

### Fixed

- **hud**: refine effort badges and stabilize ignition transitions ([efeba09](https://github.com/ifelseboyxx/agy-hud/commit/efeba09229837385d0b92ba8a401cc3e5265b96e))

## [v0.1.2] - 2026-12-02

### Highlights

- Align context budget pressure reporting across the HUD status line, OSC 8 Markdown snapshot, CLI inspector (`agy-hud` / `-p`), compaction summaries, and subagent rollups when server-reported `providerInputTokens` exceeds local estimates.
- Expand Context Breakdown from 6 to 10 host-aligned categories (`Subagents`, `Workflows`, `Plugins`, `Flows`), calibrate post-compaction estimates to the host `(bytes + 2) / 3` counter, and bump telemetry cache to `v4` while keeping `v3` strictly as an offline fallback.
- Harden read-only SQLite access with bounded `os.tmpdir()` snapshots (closing the symlink TOCTOU window on non-WAL databases), version-tagged summary-DB child-link caching, and cold-read degradation guards that suppress `/1M` fallback flicker.

### Fixed

- **hud**: Align context pressure display (`max(ctxUsed, providerInputTokens)`), 10-category context breakdown, host compaction estimation, `v4` telemetry cache upgrade with `v3` fallback-only guard, stacked context bar allocation/color distinctness, wrapped `metaNotes`, and bounded read-only SQLite temp snapshots across all three surfaces ([076f191](https://github.com/ifelseboyxx/agy-hud/commit/076f1914ec6e742cab661180c23710411b2b09a4)).

## [v0.1.1] - 2026-11-28

### Highlights

- Symmetric fallback feedback when `agy plugin disable agy-hud` fails during `install.mjs off`, paired with aligned CLI help strings and isolated installer unit tests.
- Clearer host contract and user documentation covering Antigravity plugin `[disabled]` vs `settings.json` `statusLine` boundaries, `install.mjs off` / `on` ownership and rewiring behavior, and `statusLine` stdin `cost` visibility.

### Changed

- **docs**: Clarify Antigravity plugin `[disabled]` vs `statusLine` boundaries, `install.mjs off` / `on` ownership and rewiring semantics, and the `statusLine` stdin `cost` contract across `README.md`, `README.zh-CN.md`, `docs/host-contracts.md`, and `skills/hud/SKILL.md` ([53ee56f](https://github.com/ifelseboyxx/agy-hud/commit/53ee56f221c61bbd677d4faeefd952e319d33694)).
- **ci**: Focus `pnpm verify` test failure logs, upgrade GitHub Actions to Node 24 runtimes, and harden cross-platform CI guardrails ([7fcabd8](https://github.com/ifelseboyxx/agy-hud/commit/7fcabd896d3e3a102ff31116ca41f0159a53d32a)).

### Fixed

- **cli**: Emit a symmetric fallback `Note:` when `agy plugin disable agy-hud` fails during `install.mjs off` (without blocking exit code `0`), align `on` / `off` CLI help strings, and add isolated unit tests ([5301e7a](https://github.com/ifelseboyxx/agy-hud/commit/5301e7af227510328a6e2cc7e2940f6c819303a5)).

## [v0.1.0] - 2026-11-28

### Highlights

- First official public release of `agy-hud`: a zero-build, zero-runtime-dependency ANSI terminal HUD status line, clickable OSC 8 snapshot viewer, interactive popup inspector, and profile portability toolkit for Antigravity CLI.
- Runs strictly locally with zero network calls and strictly read-only access to Antigravity CLI SQLite/WAL databases.

### Added

- **Live Terminal HUD (`dist/hud.mjs`)**: 5 presets (`full`, `compact`, `swarm`, `minimal`, `zen`), declarative Line Modules and Inline Segments, narrow-pane (`< 100` cols) overrides, 5-tier thinking effort styling (`◔ low` through `✦ max`) with active-turn shimmer and `Orchestrator (Planner/Executor)` parsing, cached non-locking enhanced Git diff stats, offline USD/CNY session cost, clear runtime badges (`@agent`, `Battle`, `Bg Tasks`, `! Approval`, `! Auth`, `Review`, `Retry`, `! Error`, `Queued`), and width-adaptive Perf Capsule (`token/s`, `TTFT`, `Cache%`).
- **Context Budget, Quota Pace & Telemetry Diagnostics**: Effective Context Budget tracking with CJK-aware post-compaction estimates, `Gemini` and `Claude/GPT` quota bars with conditional Quota Pace depletion forecasts, burst/retry-quarantined throughput (`avg` / sustained `peak`), thinking vs reply token breakdown, 180-second per-model `Cache Anomaly` detection, and incremental `Model Time` / `Tool Time` accounting.
- **3-Surface Activity Snapshot (`agy-hud`, `-p`, OSC 8)**: Shared incremental transcript scanner and activity aggregator across the HUD, lazily materialized `0o600` OSC 8 Markdown snapshots (with hardened `file:///` workspace links), `agy-hud` CLI inspector (`--sessions`, `--json`, `--keybindings`), and single-key interactive popup (`1-5/c/a`) with Context Breakdown, Turn Phase, Diagnostics, and bounded subagent telemetry rollups.
- **Configuration, Profiles & Safe Installer (`dist/cli.mjs`, `scripts/install.mjs`)**: Interactive two-tier `configure -i` TUI, deterministic offline `preview`, sanitized `export-profile` / `import-profile`, unified `/hud` skill, read-only `doctor` CLI storage health diagnostics, ownership-gated `wire` / `unwire` / `--purge`, and atomic rollback on failure.
- **Zero-Build Distribution & Release Pipeline**: Standalone 5-file `dist/` build with `100755` executable modes, `pnpm dist:check`, `pnpm validate:plugin`, and zero-dependency `pnpm release` workflow (`prepare` / `tag` / `notes`).

[Unreleased]: https://github.com/ifelseboyxx/agy-hud/compare/v0.4.0...HEAD
[v0.4.0]: https://github.com/ifelseboyxx/agy-hud/compare/v0.3.0...v0.4.0
[v0.3.0]: https://github.com/ifelseboyxx/agy-hud/compare/v0.2.2...v0.3.0
[v0.2.2]: https://github.com/ifelseboyxx/agy-hud/compare/v0.2.1...v0.2.2
[v0.2.1]: https://github.com/ifelseboyxx/agy-hud/compare/v0.2.0...v0.2.1
[v0.2.0]: https://github.com/ifelseboyxx/agy-hud/compare/v0.1.5...v0.2.0
[v0.1.5]: https://github.com/ifelseboyxx/agy-hud/compare/v0.1.4...v0.1.5
[v0.1.4]: https://github.com/ifelseboyxx/agy-hud/compare/v0.1.3...v0.1.4
[v0.1.3]: https://github.com/ifelseboyxx/agy-hud/compare/v0.1.2...v0.1.3
[v0.1.2]: https://github.com/ifelseboyxx/agy-hud/compare/v0.1.1...v0.1.2
[v0.1.1]: https://github.com/ifelseboyxx/agy-hud/compare/v0.1.0...v0.1.1
[v0.1.0]: https://github.com/ifelseboyxx/agy-hud/releases/tag/v0.1.0
