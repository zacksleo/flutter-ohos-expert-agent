# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS（鸿蒙）」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。
以 Agent Skills 开放标准交付，`clone` 即用：主交付在 `.agents/skills/flutter-ohos-expert/`，
自包含 `SKILL.md` + `scripts/` + `references/` + `assets/`，可装到 Codex / Claude Code / DevEco Code。

---

## 仓库

- **原仓库**：<https://atomgit.com/zacksleo/flutter-ohos-expert-agent>（本 Skill 的唯一源码仓库）
- **发布包**：Releases 页的 `flutter-ohos-export-v<版本>.zip`，内容等于 `.agents/skills/flutter-ohos-expert/`，同页附 `.sha256`。
- **已发布适配仓库**：**31 个**（18 个三方库/插件 + 13 个完整项目），全部托管在 `shaohushuo` 组织，逐个登记原仓库 URL、上游 commit 与验证级别，见 [`docs/published-adapters.md`](docs/published-adapters.md)。

---

## 它怎么工作

系统分为五层，只有流水线层会修改工程，其余各层只负责调度或提供资料：

![图 1 系统架构](docs/images/fig1-architecture.png)

四阶段流水线，顺序不可颠倒，任何一步失败都能归因回所属阶段：

```
① 环境就绪          ② 形态判定           ②′ 脚手架          ③ 桥接生成          ④ 验证收敛
doctor.mjs    →   scan + triage    →   patch_ohos    →   gen_bridge    →   build → fix → verify
   Gate 1            Gate 2              Gate 3            Gate 3             Gate 4
空工程能装能跑     零"未判定"          骨架全合法        每条映射带置信度    可复现 + 零人工修复
```

以 `vernet`（2.17 万行代码、13 个直接插件）为例，19 个阶段一次跑完、全程约 299 秒，无需人工修改：

![图 2 端到端调用链路](docs/images/fig2-pipeline.png)

每个依赖先走一条三级判定链，再决定改不改、怎么改：

```
判定 A 有没有原生实现？ ── 无 ──► T1 纯 Dart（仍须查 Platform.isXxx 裸分支）
        │有
        ▼
判定 B 生态已适配？ ── 有 ──► T0 换源（透明换源 / 换 import / 换 API）
        │无
        ▼
判定 C 鸿蒙有对应能力？ ── 有 ──► T2 生成桥接
        │无
        ▼
   T3 显式降级
```

![图 3 三级判定链](docs/images/fig4-triage.png)

实际工程里大部分依赖是纯 Dart，判准 T1 就能省掉一大半工作量。

能力映射与生态数据均来自真实核对，每一个数字都有对应的复算命令：

![图 4 能力映射与生态融合](docs/images/fig3-capability.png)

---

## 安装到任意智能体宿主

本仓库是 Skill 的开发源码，不是某个宿主的运行时目录。把 `.agents/skills/flutter-ohos-expert/` 整个复制或链接到目标目录即可：

| 宿主 | 项目级 skills 目录 |
|---|---|
| Codex / 认 `.agents` 的智能体（推荐） | `<repo>/.agents/skills/` |
| Claude Code | `<repo>/.claude/skills/` |
| DevEco Code | `<repo>/.agents/skills/` 或 `<repo>/.deveco/skills/` |

最小可带资产：`SKILL.md` + `scripts/` + `references/` + `assets/`。`agents/` 与 `evals/` 是开发期资产；`run_evals.mjs` 与 `acceptance_scorecard.mjs` 会读 `evals/evals.json`，只带最小资产时不要跑这两个。

命令里的 `$SKILL_DIR` 指 Skill 目录的绝对路径（Skill 加载时当前目录通常是目标工程，不是 Skill 目录）。

**不会自动装环境**：Skill 不下载 Flutter-ohos SDK / HarmonyOS SDK，也不改 shell 配置。`doctor.mjs` 只读体检，缺组件时给 `nextActions` 并关闭 Gate 1。唯一可自动补装的是 `devecocli`（npm 全局包），且必须显式跑 `--fix`。

### AI 一键安装

在目标工程里对 AI（Codex / Claude Code / DevEco Code）说这一句：

> 请把 AtomGit 仓库 `zacksleo/flutter-ohos-expert-agent` clone 下来，把其中的 `flutter-ohos-expert` Skill 安装到当前项目：先读 `README.md` 和 `.agents/skills/flutter-ohos-expert/SKILL.md`，再把 `.agents/skills/flutter-ohos-expert/` 复制到当前项目的 `.agents/skills/`（Claude Code 用 `.claude/skills/`），最后运行 `node .agents/skills/flutter-ohos-expert/scripts/doctor.mjs --project .`，汇报 Gate 1 状态和缺失项的 `nextActions`，不要自动安装 SDK。

---

## 快速开始

```bash
export SKILL_DIR="$PWD/.agents/skills/flutter-ohos-expert"

# 1) 环境体检（Gate 1）
node "$SKILL_DIR"/scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 2) 一条命令跑完 扫描 → 分型 → 脚手架 → 桥接 → 构建 → 验证
node "$SKILL_DIR"/scripts/run_pipeline.mjs --project . --results .flutter-ohos/run
```

前置条件：Node ≥ 22、DevEco Studio（含 SDK）、ohos 版 Flutter SDK（`flutter --version` 含 `ohos` 标识）。

需要逐阶段控制时，按 `SKILL.md` 的「四个阶段怎么跑」执行；只想先看工程里有什么，可以先跑只读的 `scan_project.mjs` + `triage_plugins.mjs`。

### 实操演示

以下截图来自 DevEco Code 中完成一次真实插件适配的全过程：从工程创建与真机运行，到插件鸿蒙化适配，再到桥接生成与阶段调度。

![图 5 项目创建与真机运行](docs/images/deveco-cli-1.png)

![图 6 插件适配完成与真机播放验证](docs/images/deveco-cli-2.png)

![图 7 桥接生成与阶段调度过程](docs/images/deveco-cli-3.png)

---

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/acceptance-baseline.md`](docs/acceptance-baseline.md) | 当前基线、验收三指标、基准集、验证命令、交付标准、断言分布 |
| [`docs/adapters-and-capabilities.md`](docs/adapters-and-capabilities.md) | 已实测适配资产、capability-map 质量与后续计划 |
| [`docs/design-proposal.md`](docs/design-proposal.md) | 方案设计与决策记录 |
| [`docs/requirements-original.md`](docs/requirements-original.md) | 原始需求与验收对照 |
| [`docs/delivery-checklist.md`](docs/delivery-checklist.md) | 交付前自检清单 |
| [`docs/macos-test-report-20261130.md`](docs/macos-test-report-20261130.md) | macOS 兼容性实测 |
| [`docs/published-adapters.md`](docs/published-adapters.md) | 已发布适配仓库清单 |
