# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。
以 Agent Skills 开放标准交付，`clone` 即用：主交付在 `.agents/skills/flutter-ohos-expert/`，
自包含 `SKILL.md` + `scripts/` + `references/` + `assets/`，可装到 Codex / Claude Code / DevEco Code。

---

## 当前基线

- 测试宿主：**HarmonyOS PC 真机**，直接 `flutter build hap`、签名、安装、冷启，不使用模拟器。
- 验收基线：**HarmonyOS 7.0.0.109（API 26）/ ohos-arm64**，Flutter `3.50.0+ohos-1.3.2` / Dart `3.14.0`。
- **HarmonyOS 6.0 尚未验证**：先冻结 API 26 结论，再做 6.0 专项。

---

## 当前状态（全部可复算）

| 指标 | 当前值 | 复算入口 |
|---|---|---|
| 验收记分卡（工程准备度） | **92.3%（96/104）** | `acceptance_scorecard.mjs` |
| 编译成功率（严格口径 / 全量分母） | **9/10（90%，已尝试 9；准入归一 9/9）** | 同上 |
| 功能完备度 | **7 项目 = 100%**（累计 47/47 项全部「可用或显式降级」） | `eval_report.mjs` |
| 人工修复（严格口径） | **0 处（8/10 项目已测）** | `acceptance_scorecard.mjs` |
| 已 accept 项目 | **7/10**（`l1_patterns`、`l1_sidekick`、`l1_xiaozhi`、`l2_deer`、`l2_v2ex`、`l2_wonderous`、`l3_proxypin`，完整 `pipeline.json`） | 同上 |
| 基准集 | **10 个**（L1/L2/L3/L4 = 3/4/2/1），9 个上游实测 loc 中位 **18,056** 行 | `benchmark_audit.mjs` |
| 测试友好度 | **9/9 上游成员 = strong**（≥9/11） | `benchmark_audit.mjs` |
| 能力族 | 22 个，6/6 canonical，20 high / 2 medium / 0 low | `capability_map_audit.mjs` |
| 能力映射 SDK 对照 | 36/36（module / syscap 全命中本地 `api-index`） | `capability_map_audit.mjs --api-index` |
| 全量自检 | **1014 条 / 30 脚本，0 失败** `selftest_all.mjs` |

> **记分卡测的是工程准备度，不是验收达成率。** 分母固定为基准集 10 个项目，没跑、没冻结、
> 没有产物一律计 0，不给「未涉及」豁免。
>
> **四条现状必须说清，不许混淆：**
> 1. 7 个 accept 全部来自**完整 `pipeline.json`**（`missingStages=[]`、`manualEdits=0`），
>    功能断言分别为 `l1_patterns` 8/8、`l1_sidekick` 9/9、`l1_xiaozhi` 5/5、`l2_deer` 6/6、
>    `l2_v2ex` 6/6、`l2_wonderous` 7/7、`l3_proxypin` 6/6，合计 47/47；证据在
>    `benchmarks/results/` 下各项目最新一轮目录（如 `bench-20261126-l3_proxypin-git-r4/`），
>    分段产物不算 accept。
> 2. 设备侧结论：构建期间 HarmonyOS PC 会自动锁屏，`run_pipeline` 在开跑前覆盖息屏时间，
>    锁屏时按回车并重读窗口表复核（`ZOrd` 回 `-1` 才算解锁），用于避免「启动即退出」的假失败。
> 3. 构建成功率已达 9/10（90%）：`l2_rain`、`l3_smoothapp` 均构建通过但功能受阻，按 build-only 计、
>    不入 accept——`l2_rain` 运行期报 `IsarError: Unsupported processor architecture "ohos_arm64"`；
>    `l3_smoothapp`（全阶段流水线 `bench-20261126-l3_smoothapp-full`）因 `rive_native` 无 OHOS 渲染上下文、
>    V6 命中 `MissingPluginException`，停在 splash。`l4_hybrid` 尚未构建。
> 4. 距 full accept 仍有两处硬阻塞：`allAchieved=false`——人工修复只在 8/10 个项目可算
>    （`l3_smoothapp` 是非 git 仓库、`l4_hybrid` 未跑，均不得按 0 计）；C4 未过——基准集 `frozen=false`。

---

## 验收三指标

| 指标 | 口径 | 当前 |
|---|---|---|
| **构建成功率** | `flutter build hap --release --no-tree-shake-icons` 退出码 0 且签名校验通过，分母 = 基准集 10 | **9/10（90%）** |
| **功能完备度** | （已确认可用 + 已显式降级）/ 功能清单总数，不允许「未知」残留 | **7 项目 = 100%（47/47）** |
| **人工修复数** | 全流程人工改动行数，目标 0 | **0 处（8/10 已测）** |

三条都要能被第三方按 `evidence` 逐项复算；未实测的项目按「未完成」计，不按 0 处、100% 或 null 以外的值计入。

---

## 基准集：优选的 10 个测试友好成员

选型不是凑数，是**先过七道闸，再按测试友好度排序**（`benchmarks/projects.yaml` + `benchmark_audit.mjs`）：

```
G1 运行时准入：env 在 API 26 已验证运行时有解
G2 真实解析  ：本机 flutter pub get 退出码 0
G3 干净上游  ：上游不含 ohos/（保证适配工作量可归因）
G4 许可      ：MIT / Apache-2.0 / BSD-3-Clause / BSD-2-Clause
G5 规模      ：lib codeLines 达标且口径可复算
G6 上游可分析：dart analyze lib 无 error（平台增量须逐条归因豁免）
G7 blocker 分散：同一上游 blocker 在分母里最多 1 个未修复成员
```

**测试友好度**（`testabilityOf()`）把「对测试有利」变成可复算分数——G1 准入 3 + G2 pubGet 3 + G6 analyze 2 +
插件区间 1 + 实测 loc 1 + blocker 有界 1，满分 11，`strong ≥ 9 / ok ≥ 6 / weak < 6`。未知一律不加分（没测 ≠ 有利）。

**建议验收顺序**由 `acceptanceOrder()` 算出（`stats.selection.order`）：**tier 升序 → 友好度降序 → 插件数升序 → loc 升序 → id**。
先跑小工程把判定链跑通，再压规模；未知或写错的 tier 一律排最后，不许插队。

| 顺序 | 项目 | 层 | lib codeLines | 直接插件 | 友好度 | 备注 |
|---|---|---|---|---|---|---|
| 1 | `l1_patterns` | L1 | 6,673 | 1 | **11 strong** | 已真机 E2E 8/8，最小闭环 |
| 2 | `l1_sidekick` | L1 | 10,641 | 11 | **11 strong** | 已真机 uitest 9/9（window_manager + flutter_acrylic） |
| 3 | `l1_xiaozhi` | L1 | 11,006 | 14 | **11 strong** | 轻量 + 插件面，已真机验收 5/5 |
| 4 | `l2_rain` | L2 | 18,056 | 15 | **11 strong** | 中等规模 |
| 5 | `l2_v2ex` | L2 | 19,398 | 15 | **11 strong** | 中等规模，已真机 uitest 6/6 |
| 6 | `l2_wonderous` | L2 | 23,407 | 5 | 10 strong | 插件面偏窄（5 < L2 区间 8），已真机 uitest 7/7 |
| 7 | `l2_deer` | L2 | 16,604 | 11 | 10 strong | 2 个 blocker，均登记修复算子 |
| 8 | `l3_proxypin` | L3 | 69,402 | 9 | **11 strong** | 大工程，已真机 6/6（30 插件、1 处平台增量豁免） |
| 9 | `l3_smoothapp` | L3 | 98,396 | 20 | **11 strong** | 能力面最广，生成代码已排除 |
| — | `l4_hybrid` | L4 | 8,000（target） | 0 | — | 自建 `.har` 样板，未落地，单列 |

- **9 个上游成员全部通过 G1–G7**，测试友好度全部 `strong`；两个 10/11 的短板分别写死在表里，不藏。
- **规模口径**：`lib/**/*.dart` 代码行，排除空行、注释、`*.g.dart`、`*.freezed.dart`、生成目录。
  9 个上游实测中位数 **18,056** 行（L4 的 target 不计入统计）。
- **替换 / 补足原则**：只在「实测过 G1–G7 且友好度不低于被换者」时替换成员；
  未完成完整闸门评审的候选（`benchmarks/_cache/` 里的备选）**不得未经实测直接进分母**。
  换人是为了让分母每一格都可到达，不是为了把失败藏起来。

---

## 四阶段流水线

```
① 环境就绪          ② 形态判定           ②′ 脚手架          ③ 桥接生成          ④ 验证收敛
doctor.mjs    →   scan + triage    →   patch_ohos    →   gen_bridge    →   build → fix → verify
   Gate 1            Gate 2              Gate 3            Gate 3             Gate 4
空工程能装能跑     零"未判定"          骨架全合法        每条映射带置信度    可复现 + 零人工修复
```

顺序不可颠倒，失败必须归因回所属阶段。环境没就绪就动手，后续失败会被算成「迁移能力」问题；
判定没做完就生成，会把纯 Dart 包当插件白改一遍。

核心判定是一条三级链：

```
判定 A 有没有原生实现？ ── 无 ──► T1 纯 Dart（仍须查 Platform.isXxx 裸分支）
        │有
        ▼
判定 B 生态已适配？ ── 有 ──► T0 换源（透明换源 / 换 import / 换 API 三档）
        │无
        ▼
判定 C 鸿蒙有对应能力？ ── 有 ──► T2 生成桥接
        │无
        ▼
   T3 显式降级
```

**判得准 T1，工作量砍一大半**：10K 行工程往往直接依赖十几个、传递依赖几十个包，大部分是纯 Dart。

---

## 已实测适配资产

`assets/adapters/` 收录 5 个在 API 26 真机跑通的插件实现，按「包名 + 版本」锁定并逐文件校验 sha256：

| 包 | 版本 | 作用 |
|---|---|---|
| `flutter_install_referrer` | 2.1.1 | 补齐 ohos/ 实现，保持原 MethodChannel 契约 |
| `speech_to_text` | 7.5.0 | 语音识别桥接；未迁移能力返回可诊断的 `UnimplementedError` |
| `permission_handler_ohos` | 0.0.8 | 补齐主包使用的 `flutter.baseflow.com/permissions/methods` 通道 |
| `window_manager` | 0.5.2 | 桌面窗口装饰 / 尺寸限制 / 背景色 / 最大化状态；Sidekick 首帧依赖 |
| `flutter_acrylic` | 1.1.4 | 窗口背景色与装饰可见性；模糊效果未验证，显式不伪装 |

```bash
node "$SKILL_DIR"/scripts/apply_adapter_asset.mjs --project . --write
```

- 只写工程依赖副本的 `ohos/` 与 pubspec，**不手工改 pub-cache**；每次写盘由 provenance 记录。
- 版本不符或任一文件 sha256 不符即拒绝应用，不做「尽力而为」。
- `run_pipeline` 的 `adapters` 阶段固定在 `patch` 之后、`build` 之前；漏跑会让产物缺少实现。
- T0 换源不走资产：例如 `image_picker` 只需在宿主 pubspec 追加 `image_picker_harmonyos: 1.2.4`，零代码生成。

---

## capability-map 当前质量

| 指标 | 当前值 | 说明 |
|---|---|---|
| 能力族文件 | 22 | `*.yaml`（另有 `_index.md` / `_schema.md`） |
| canonical 覆盖 | 6/6 | storage / path / device / network / media / permission |
| 映射 Flutter 包 | 25 | 每个都写明 module / syscap / kit / evidence |
| 映射 syscap | 31 | 全部经本地 `api-index` 核对 |
| 高置信度 | 20（90.9%） | 有适配包源码行号，或「文档 + API 索引」两处独立证据 |
| 中置信度 | 2 | `text-to-speech` / `file-picker`：仅 SDK 索引，未做代码级核对 |
| 已知缺口 | 34 | 见各文件 `gaps`，每条写明下一步核实方式 |
| SDK 索引对照 | 36/36 | `--api-index` 逐条校验 module / syscap |

**质量下限已写成断言**：`capability_map_audit.mjs` 的 CM1–CM14 锁结构（canonical、alias 去重、
evidence、syscap 非空、confidence 合法、索引与 schema 一致、high 不得只靠 api-index-only），
CM15–CM19 锁真实索引对照与 high 置信度下限（≥8）。未提供 `--api-index` 时显式告警
「尚未与 SDK 索引对照」，不静默通过。

**继续提分的方案（按收益排序）**：

1. 把 2 个 medium 升 high：读 `flutter_tts_ohos`、`file_picker_ohos` 适配包源码，补类名/方法/行号级证据。
2. 扩能力族：桌面窗口已补（`device.desktop-window`）；继续补 `camera` / `geolocation` / `webview` / `in-app-purchase` / `audio-session`，
   每加一族都要求映射数 ≥1、syscap 经索引核对，不凑数。
3. 消化 34 条 gaps：能写成真机探针的转成 `verify_device` 用例，不能验证的降级为明确「不支持」并给替代方案。

---

## 安装到任意智能体宿主

本仓库是 Skill 的开发源码，不是某个宿主的运行时目录。主交付
`.agents/skills/flutter-ohos-expert/` 自包含，装到哪个目录由使用者决定。

| 宿主 | 项目级 skills 目录 |
|---|---|
| Codex / 认 `.agents` 的智能体（推荐） | `<repo>/.agents/skills/` |
| Claude Code | `<repo>/.claude/skills/` |
| DevEco Code | `<repo>/.agents/skills/` 或 `<repo>/.deveco/skills/` |

把整个 `flutter-ohos-expert/` 复制或链接到目标目录即可。最小可带资产：
`SKILL.md` + `scripts/` + `references/` + `assets/`。`agents/` 与 `evals/` 是开发期资产，
但 `run_evals.mjs` 与 `acceptance_scorecard.mjs` 会读 `evals/evals.json`，只带最小资产时不要跑这两个。

命令里的 `$SKILL_DIR` 指 Skill 目录绝对路径（Skill 加载时当前目录通常是目标工程，不是 Skill 目录）。

**不会自动装环境**：Skill 不下载 Flutter-ohos SDK / HarmonyOS SDK，也不改 shell 配置。
`doctor.mjs` 只读体检，缺组件时给 `nextActions` 并关闭 Gate 1。唯一可自动补装的是 `devecocli`
（npm 全局包），且必须显式跑 `--fix`。

---

## 快速开始

```bash
# 阶段 0：基准集校验（先确认分母真实可复现）
node .agents/skills/flutter-ohos-expert/scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml

# 阶段 1：环境体检
node .agents/skills/flutter-ohos-expert/scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 阶段 2：工程扫描 + 依赖分型
node .agents/skills/flutter-ohos-expert/scripts/scan_project.mjs --project . --out .flutter-ohos/project-graph.json
node .agents/skills/flutter-ohos-expert/scripts/triage_plugins.mjs \
  --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json

# 全量流水线（一条命令跑完 doctor→…→eval）
node .agents/skills/flutter-ohos-expert/scripts/run_pipeline.mjs \
  --project . --manifest benchmarks/features/l1_patterns.json --results benchmarks/results/<run>
```

前置条件：Node ≥ 22、DevEco Studio（含 SDK）、ohos 版 Flutter SDK（`flutter --version` 含 `ohos` 标识）。

---

## 验证命令

```bash
cd .agents/skills/flutter-ohos-expert

# 全量自检（唯一事实源）
node scripts/selftest_all.mjs

# 能力族结构 + 质量下限
node scripts/capability_map_audit.mjs

# 能力映射对照本地 SDK 索引快照
node scripts/capability_map_audit.mjs --api-index references/capability-map/api-index

# 基准集清单 + 测试友好度排名
node scripts/benchmark_audit.mjs --yaml ../../../benchmarks/projects.yaml

# 验收记分卡
node scripts/acceptance_scorecard.mjs
```

---

## 交付标准

三个数字，可被第三方重跑复现：

| 指标 | 口径 |
|---|---|
| **构建成功率** | `flutter build hap --release --no-tree-shake-icons` 退出码 0 且签名校验通过 |
| **功能完备度** | 「已确认可用 + 已显式降级」/ 功能清单总数，不允许「未知」残留 |
| **人工修复数** | 全流程人工改动行数，目标 0 |

固定项目 commit、固定 SDK 版本、固定签名材料，一条命令重跑全部基准项目。

---

## 断言分布

<details>
<summary>1014 条断言的分布（30 个脚本，0 失败）</summary>

| 脚本 | 条数 |
|---|---|
| `triage_plugins` | 117 |
| `gen_bridge` | 108 |
| `audit_adapter_surface` | 89 |
| `shared/utils` | 86 |
| `benchmark_audit` | 68 |
| `patch_ohos` | 65 |
| `patch_enum_dep` | 48 |
| `build` | 38 |
| `verify_device` | 36 |
| `scan_project` | 31 |
| `patch_adapter_pin` | 28 |
| `eval_report` | 26 |
| `acceptance_scorecard` | 24 |
| `e2e_probe` | 24 |
| `apply_community_override` | 20 |
| `doctor` | 20 |
| `parse_errors` | 20 |
| `run_pipeline` | 20 |
| `search_ohos_adaptation` | 20 |
| `capability_map_audit` | 19 |
| `patch_arkts_api` | 17 |
| `audit_ohos_plugins` | 15 |
| `runtime_matrix` | 13 |
| `patch_platform_gate` | 11 |
| `patch_platform_os_alias` | 11 |
| `build_api_index` | 10 |
| `apply_adapter_asset` | 9 |
| `patch_desktop_window` | 9 |
| `patch_abi_mapping` | 6 |
| `run_evals` | 6 |
| **合计** | **1014** | 以 `selftest_all.mjs` 实跑为唯一事实源 |

</details>
