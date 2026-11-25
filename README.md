# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。

以 Agent Skills 开放标准交付，`clone` 即用。主交付在 `.agents/skills/flutter-ohos-expert/`，
自包含 `SKILL.md` + `scripts/` + `references/` + `assets/`，可装到 Codex / Claude Code / DevEco Code。

当前测试宿主：**HarmonyOS PC 真机**（直接跑 `flutter build hap`、签名、安装、冷启，不使用模拟器）。

---

## 当前状态（全部可复算）

| 指标 | 当前值 | 复算入口 |
|---|---|---|
| 验收记分卡（工程准备度） | **17.3%（18/104）** | `acceptance_scorecard.mjs` |
| 编译成功（严格口径 / 基准集全量） | **1/10 = 10%** | 同上 |
| 构建覆盖（已跑 / 全量分母） | **1/3 = 33.3%** | 同上 |
| 功能完备度 | **null**（无可复算样本，不记 0 也不记 100） | 同上 |
| 人工修复 | **1 处 / 1 个可审计项目** | 同上 |
| 能力族 | **20 个**，6/6 canonical，18 high / 2 medium / 0 low | `capability_map_audit.mjs` |
| 能力映射 SDK 对照 | **29/29**（module / syscap / kit 全命中） | `capability_map_audit.mjs --api-index` |
| 基准集 | **10 个**（L1/L2/L3/L4 = 3/4/2/1），中位 31,858 行 | `benchmark_audit.mjs` |
| 缓存 / 快照 / 实测 loc | **5/10 · 5/10 · 8/10** | `acceptance_scorecard.mjs` |
| 已 triage / 有功能清单 / accept | **3/10 · 1/10 · 0/10** | 同上 |

> 记分卡测的是**工程准备度**，不是验收达成率。分母固定为基准集 10 个项目；
> 没跑、没冻结、没有产物一律计 0，不用"未涉及"豁免。
>
> `benchmarks/_cache/` 与 `benchmarks/snapshots/` 是按 40 位 SHA 本地生成的上游副本，**不入库**；
> 表中 5/10 是本机当前值，复跑审计后可重建。triage / 构建 / 评测数字由 `benchmarks/results/` 下的运行产物复算。

---

## 四阶段流水线

```
① 环境就绪          ② 形态判定           ②′ 脚手架          ③ 桥接生成          ④ 验证收敛
doctor.mjs    →   scan + triage    →   patch_ohos    →   gen_bridge    →   build → fix → verify
   Gate 1            Gate 2              Gate 3            Gate 3             Gate 4
空工程能装能跑     零"未判定"          骨架全合法        每条映射带置信度    可复现 + 零人工修复
```

顺序不可颠倒，失败必须归因回所属阶段。环境没就绪就动手，后续所有失败都会被算成"迁移能力"问题；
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

## capability-map 当前质量

| 指标 | 当前值 | 说明 |
|---|---|---|
| 能力族文件 | 20 | `*.yaml`（另有 `_index.md` / `_schema.md`） |
| canonical 覆盖 | 6/6 | storage / path / device / network / media / permission |
| 映射 Flutter 包 | 22 | 每个都写明 module / syscap / kit / evidence |
| 映射 syscap | 26 | 全部经真实 SDK 索引核对 |
| 高置信度 | 18（90%） | 有适配包源码行号，或"文档 + API 索引"两处独立证据 |
| 中置信度 | 2 | `text-to-speech` / `file-picker`：仅 SDK 索引，未做代码级核对 |
| 已知缺口 | 27 | 见各文件 `gaps`，每条写明下一步核实方式 |
| SDK 索引对照 | 29/29 | `--api-index` 逐条校验 module / syscap / kit |

**质量下限已写成断言**：`capability_map_audit.mjs` 的 CM1–CM14 锁结构（canonical、alias 去重、
evidence、syscap 非空、confidence 合法、索引与 schema 一致、high 不得只靠 api-index-only），
CM15–CM19 锁真实 SDK 对照与 high 置信度下限（≥8）。未提供 `--api-index` 时显式告警
"尚未与真实 SDK 对照"，不静默通过。

**继续提分的方案（按收益排序）**：

1. 把 2 个 medium 升 high：读 `flutter_tts_ohos`、`file_picker_ohos` 适配包源码，补类名/方法/行号级证据。
2. 扩能力族：优先补 `camera` / `geolocation` / `image-picker` / `webview` / `in-app-purchase`，
   每加一族都要求映射数 ≥1、syscap 经索引核对，不凑数。
3. 消化 27 条 gaps：能写成真机探针的转成 `verify_device` 用例，不能验证的降级为明确"不支持"并给替代方案。
4. 把 `_index.md` 的指标改为脚本生成，杜绝手抄漂移。

---

## benchmark：10 个项目现在卡在哪

分母固定 10 个，任何一项未跑都计 0：

| 项目 | 层 | 首个阻塞 | 说明 |
|---|---|---|---|
| `l1_osc` | L1 | `prebuild-dart-sdk-null-safety-floor` | 工程 SDK 下界 <2.12，未启用空安全；失败发生在鸿蒙适配之前 |
| `l1_ebook` | L1 | `prebuild-upstream-incompatible` | S4 失败指纹为上游源码在当前 Dart/Flutter 上不成立（`flutter_icons` 继承 `IconData`、`share_plus` 版本冲突、`iridium` 符号冲突），不算鸿蒙适配失败 |
| `l1_ollama` | L1 | `feature-unmeasured` | 构建、签名、安装、冷启全过；探针全 SKIP，功能完备度保持 null；人工改 1 处 |
| `l2_mhabit` | L2 | `prebuild-version-solving` | 依赖约束与当前 Flutter/Dart SDK 冲突；失败发生在鸿蒙适配之前 |
| `l2_folio` | L2 | `not-cached` | 尚未 clone / 分型 |
| `l2_pikapika` | L2 | `prebuild-upstream-incompatible` | 已冻结并完成 doctor/scan/triage（103 包，unresolved=0）；S2b 判出 pubspec SDK 上限 3.0，上游源码与 Dart 3.14 不兼容 |
| `l2_gsy` | L2 | `not-cached` | 尚未 clone / 分型 |
| `l3_anxreader` | L3 | `not-cached` | loc 仍为估算，未实测 |
| `l3_localsend` | L3 | `not-cached` | 尚未 clone / 分型 |
| `l4_hybrid` | L4 | `not-cached` | 混合栈样本，loc 仍为 target |

**归因口径**：`l1_osc`、`l2_mhabit` 是构建前上游不兼容；`l1_ebook`、`l2_pikapika` 是构建前/S4 指纹判定的上游不兼容——四者都不算鸿蒙适配失败；
`l1_ollama` 是功能探针不可读（HarmonyOS PC 上 `uitest dumpLayout` 只见 `XComponent`，Flutter 语义树拿不到），
不是能力缺失。严格编译成功率仍按 10 个分母算 1/10，不因归因解释而上调。

**benchmark 审计的硬约束**：commit 必须 40 位 SHA；许可必须在白名单；配额固定 3/4/2/1；
`frozen: true` 时拒绝任何非 `measured` 的 loc；估算值不许冒充实测。

### 提分方案（按真实阻塞顺序）

1. **把 `l1_ollama` 的功能完备度从 null 变成真实数字** → 应用内 `[E2E]` 探针 + hilog + `verify_device V9`，
   不依赖 HarmonyOS PC 上拿不到的 Flutter 语义树。这是验收三指标里唯一还没有分母的一项。
2. **补其余项目的 feature manifest** → 功能清单 3/10 起，功能完备度按可复算样本计分。
3. **扩 cache / snapshot**：5 个 `not-cached` 项目先按 40 位 SHA clone、写快照、跑 triage
   → cached 10/10、snapshots 10/10、triage 10/10。
4. **专项处理 `l2_mhabit` 版本求解冲突**：做测试夹具，不改上游源码；确认是上游约束问题就固定证据，
   归入"构建前受阻"而不是适配失败。
5. **清 benchmark 审计告警**：`l1_osc` loc 4289 < 5000 需换更大样本或调整配额；
   `l2_pikapika` 实测 7 个插件低于 L2 参考区间 8–16，需补样本或降层；
   `l3_anxreader` / `l4_hybrid` 的 loc 从估算转实测。
6. **冻结分母**：全部 loc 实测后置 `frozen: true`，再谈 accept 率。
7. **拿到第一个真实 accept**：当前 0/10，先把 `l1_ollama` 的功能探针与人工修复数闭环。
8. **`l1_ebook` 不做源码强改**：证据固定为上游不兼容；若要提高可编译样本，换一个能在当前 Flutter 编译的同类项目，重新冻结后再评。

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

# 能力映射对照真实 SDK 索引
node scripts/build_api_index.mjs --sdk "$DEVECO_SDK_HOME" --out /tmp/ohos-api-index
node scripts/capability_map_audit.mjs --api-index /tmp/ohos-api-index

# 基准集清单与逐项目矩阵
node scripts/benchmark_audit.mjs --yaml ../../../benchmarks/projects.yaml
node scripts/acceptance_scorecard.mjs
```

---

## 交付标准

三个数字，可被第三方重跑复现：

| 指标 | 口径 |
|---|---|
| **构建成功率** | `flutter build hap --release --no-tree-shake-icons` 退出码 0 且签名校验通过 |
| **功能完备度** | 「已确认可用 + 已显式降级」/ 功能清单总数，不允许"未知"残留 |
| **人工修复数** | 全流程人工改动行数，目标 0 |

固定项目 commit、固定 SDK 版本、固定签名材料，一条命令重跑全部基准项目。

---

## 断言分布

<details>
<summary>670 条断言的分布</summary>

| 脚本 | 条数 | 覆盖重点 |
|---|---|---|
| `shared/utils` | 84 | 超时、指纹、SDK 探测、协议判定、FFI/Pigeon 生成 |
| `triage_plugins` | 78 | T0–T3 判定、联邦插件、可达性、传递依赖 |
| `gen_bridge` | 93 | 锚表、绑定、通道提取、provenance |
| `patch_ohos` | 28 | 路径、版本、模块声明、bundleName |
| `parse_errors` | 14 | 错误指纹稳定性 |
| `verify_device` | 28 | 证书链、日志免疫、伪 UNSUPPORTED |
| `eval_report` | 23 | 评测报告口径 |
| `build_api_index` | 10 | SDK `.d.ts` 索引 |
| `scan_project` | 25 | 工程扫描、workspace 布局 |
| `audit_adapter_surface` | 89 | 接口面、通道差集、运行期安全 |
| `doctor` | 20 | 九类探针、HarmonyOS 主机判据 |
| `build` | 20 | 产物、签名、预检 |
| `audit_ohos_plugins` | 15 | Pigeon 通道差集 |
| `capability_map_audit` | 19 | 能力族结构、质量下限、真实 SDK 对照 |
| `benchmark_audit` | 49 | YAML 解析、SHA、许可、配额、loc 口径 |
| `acceptance_scorecard` | 20 | 验收口径、项目矩阵、构建覆盖 |
| `search_ohos_adaptation` | 20 | 候选检索、名字匹配、排序 |
| `apply_community_override` | 20 | git 换源幂等、确认闸门 |
| `run_pipeline` | 9 | 退出码双向 |
| `run_evals` | 6 | 未知 expect 键必须失败 |
| **合计** | **670** | 以 `node scripts/selftest_all.mjs` 实跑为唯一事实源 |

`selftest_all` 自身另有 8 条 SA 断言（编号连续性、来源标注、文档数字治理），不计入 670。

</details>

---

## 边界

本 Skill 只补 Flutter 鸿蒙这一段。写 ArkTS 页面、排查鸿蒙原生崩溃、设计稿转 ArkTS、
Flutter 的 Android/iOS 常规问题都不在这里，那些是官方内置 Skill 的职责。

## License

见 [LICENSE](LICENSE)。
