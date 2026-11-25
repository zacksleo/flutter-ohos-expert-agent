# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。

以 Agent Skills 开放标准交付，`clone` 即用。主交付在 `.agents/skills/flutter-ohos-expert/`，
自包含 `SKILL.md` + `scripts/` + `references/` + `assets/`，可装到 Codex / Claude Code / DevEco Code。

当前测试宿主：**HarmonyOS PC 真机**（直接跑 `flutter build hap`、签名、安装、冷启，不使用模拟器）。

当前验收基线：**HarmonyOS 7.0.0.115 (API 26) / ohos-arm64**，构建、签名、安装、冷启与应用内 E2E 已闭环。
**HarmonyOS 6.0 尚未验证**，待 API 26 结论冻结后再处理。

---

## 当前状态（全部可复算）

| 指标 | 当前值 | 复算入口 |
|---|---|---|
| 验收记分卡（工程准备度） | **69.2%（72/104）** | `acceptance_scorecard.mjs` |
| 编译成功（严格口径 / 基准集全量） | **1/10 = 10%** | 同上 |
| 构建覆盖（已跑 / 全量分母） | **3/10 = 30%**（成功 / 已跑 = 1/3） | 同上 |
| 功能完备度 | **100%（14/14，1 项 SKIP；已测 1 个项目）** | 同上 |
| 人工修复 | **0 处（当前窗口 1 个项目）；归档补读 1 处（历史基线）** | 同上 |
| 能力族 | **21 个**，6/6 canonical，19 high / 2 medium / 0 low | `capability_map_audit.mjs` |
| 能力映射 SDK 对照 | **33/33**（module / syscap / kit 全命中） | `capability_map_audit.mjs --api-index` |
| 基准集 | **10 个**（L1/L2/L3/L4 = 3/4/2/1），中位 31,858 行 | `benchmark_audit.mjs` |
| 缓存 / 快照 / 实测 loc | **9/10 · 7/10 · 9/10** | `acceptance_scorecard.mjs` |
| 已 triage / 有功能清单 / accept | **4/10 · 1/10 · 1/10** | 同上 |

> 记分卡测的是**工程准备度**，不是验收达成率。分母固定为基准集 10 个项目；
> 没跑、没冻结、没有产物一律计 0，不用"未涉及"豁免。
>
> `benchmarks/_cache/` 与 `benchmarks/snapshots/` 是按 40 位 SHA 本地生成的上游副本，**不入库**；
> 表中缓存/快照是本机当前值，复跑审计后可重建。triage / 构建 / 评测数字由 `benchmarks/results/` 下的运行产物复算。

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

## 已实测适配资产

`assets/adapters/` 收录 3 个在 API 26 真机跑通的插件实现，按「包名 + 版本」锁定并逐文件校验 sha256：

| 包 | 版本 | 作用 |
|---|---|---|
| `flutter_install_referrer` | 2.1.1 | 补齐 ohos/ 实现，保持原 MethodChannel 契约 |
| `speech_to_text` | 7.5.0 | 语音识别桥接；未迁移能力返回可诊断的 `UnimplementedError` |
| `permission_handler_ohos` | 0.0.8 | 补齐主包使用的 `flutter.baseflow.com/permissions/methods` 通道 |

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
| 能力族文件 | 21 | `*.yaml`（另有 `_index.md` / `_schema.md`） |
| canonical 覆盖 | 6/6 | storage / path / device / network / media / permission |
| 映射 Flutter 包 | 23 | 每个都写明 module / syscap / kit / evidence |
| 映射 syscap | 29 | 全部经真实 SDK 索引核对 |
| 高置信度 | 19（90%） | 有适配包源码行号，或"文档 + API 索引"两处独立证据 |
| 中置信度 | 2 | `text-to-speech` / `file-picker`：仅 SDK 索引，未做代码级核对 |
| 已知缺口 | 29 | 见各文件 `gaps`，每条写明下一步核实方式 |
| SDK 索引对照 | 33/33 | `--api-index` 逐条校验 module / syscap / kit |

**质量下限已写成断言**：`capability_map_audit.mjs` 的 CM1–CM14 锁结构（canonical、alias 去重、
evidence、syscap 非空、confidence 合法、索引与 schema 一致、high 不得只靠 api-index-only），
CM15–CM19 锁真实 SDK 对照与 high 置信度下限（≥8）。未提供 `--api-index` 时显式告警
"尚未与真实 SDK 对照"，不静默通过。

**继续提分的方案（按收益排序）**：

1. 把 2 个 medium 升 high：读 `flutter_tts_ohos`、`file_picker_ohos` 适配包源码，补类名/方法/行号级证据。
2. 扩能力族：优先补 `camera` / `geolocation` / `webview` / `in-app-purchase` / `audio-session`，
   每加一族都要求映射数 ≥1、syscap 经索引核对，不凑数（`image-picker` 已按 `image_picker_harmonyos 1.2.4` 源码补入）。
3. 消化 29 条 gaps：能写成真机探针的转成 `verify_device` 用例，不能验证的降级为明确"不支持"并给替代方案。
4. 把 `_index.md` 的指标改为脚本生成，杜绝手抄漂移。

---

## benchmark：10 个项目现在卡在哪

分母固定 10 个，任何一项未跑都计 0：

| 项目 | 层 | 首个阻塞 | 说明 |
|---|---|---|---|
| `l1_osc` | L1 | `prebuild-dart-sdk-null-safety-floor` | 工程 SDK 下界 <2.12，未启用空安全 —— 鸿蒙适配之前就不过（上游） |
| `l1_ebook` | L1 | `build-failed-upstream` | S4 指纹判上游源码在当前 Dart/Flutter 上不成立（上游） |
| `l1_ollama` | L1 | **accepted** | 构建、签名、安装、冷启全过；应用内 E2E 14 PASS / 0 FAIL / 1 SKIP；完备度 100%；人工 0 处 |
| `l2_folio` | L2 | `prebuild-dart-sdk-null-safety-floor` | `git://` 镜像已修，暴露真因：空安全下界（上游） |
| `l2_pikapika` | L2 | `build-failed-upstream` | 103 包 unresolved=0；S2b 判 pubspec SDK 上限 3.0（上游） |
| `l2_mhabit` | L2 | `prebuild-version-solving` | test/analyzer 约束互斥（上游） |
| `l2_gsy` | L2 | `triaged-not-built` | 227 包 unresolved=0，分型已过，可直接进 build |
| `l3_smoothapp` | L3 | `prebuild-adapter-version-conflict` | 5 包未判定；`file_picker_ohos 1.0.1`/`connectivity_plus_ohos 0.0.3` 落后主包两代 —— **适配侧**（P-199） |
| `l3_localsend` | L3 | `prebuild-version-solving` | `dart_mappable_builder 4.8.0` 要 analyzer <13（上游） |
| `l4_hybrid` | L4 | `not-built` | 自建 `.har` 样板未落地，loc 仍是 target |

**归因口径**：`l1_osc`、`l2_folio`、`l2_mhabit`、`l3_localsend` 是构建前上游不兼容；`l1_ebook`、`l2_pikapika` 是 S4 指纹判定的上游不兼容 —— 六者都不算鸿蒙适配失败；`l3_smoothapp` 是**适配侧**（注入的适配包落后于主包），必须计入适配问题，不得记成上游（P-200）。
`l1_ollama` 的外部 `uitest dumpLayout` 只见 `XComponent`、拿不到 Flutter 语义树，这不是能力缺失；
应用内 `e2e_probe`（integration_test 进程内）已补齐该盲区，产出 14 PASS / 0 FAIL / 1 SKIP 的真实测量。严格编译成功率仍按 10 个分母算 1/10，不因归因解释而上调。

**benchmark 审计的硬约束**：commit 必须 40 位 SHA；许可必须在白名单；配额固定 3/4/2/1；
`frozen: true` 时拒绝任何非 `measured` 的 loc；估算值不许冒充实测。

### 分数为什么是这个数（结论）

1. **编译成功率 1/10 不是适配能力的极限，是基准集的成员构成问题。** 10 个成员里有 6 个在**鸿蒙适配之前**就失败
   （空安全下界 2 + 版本求解 2 + 上游源码与 Dart 3.14 不兼容 2）。C6 要求 80%（8/10），
   而这类成员无论适配做多好都不会变成"编译成功"，所以**当前分母的天花板是 4/10 = 40%**。
   `denominatorViability` 会直接给出这个数并写明"分母不可达，必须先替换基准集成员"。
2. **构建覆盖率 3/10 同理。** C6b 要 8/10 实际跑到 build；`l4_hybrid` 未落地，另 5 个项目卡在依赖解析
   （按"没跑"计，不按"跑失败"计）。只有先让依赖解析过关，C6b 才可能动。
3. **因此本轮总分上限 = 104 − 16（C6/C6b）= 88/104 = 84.6%。** 要越过这条线，
   必须先做 Q3 决策（替换不可准入成员，或由验收方书面确认它们不进 80% 分母），这不是改代码能解决的。

### 提分路线（按"能不能改变结论"排序）

未过的检查点：`C4`（分母未冻结）、`C6`（编译成功率）、`C6b`（构建覆盖率）、`C7`（分型覆盖率）。

1. **Q3 决策 —— 分母准入（唯一能解锁 C6/C6b 的动作）**：6 个上游不可准入成员里，
   要么替换为能在当前 SDK 上 `pub get` + 构建 Android/iOS 的项目，要么由验收方确认
   "它们不进 80% 分母"。已跑出的归因证据可直接作为决策输入。
2. **`l4_hybrid` 落地**：loc 目前是 `target`，C4 的 `frozen` 校验会拒绝；不落地就永远冻结不了分母。
3. **C7 4/10 → 6/10**：`l2_gsy` 已 `unresolved=0`，只差跑 build；
   `l3_smoothapp` 按 P-199 的归因把主包固定到适配包同代版本（改 pubspec 要按"人工修复"记账，不能藏）。
4. **冻结分母（C4）**：1–3 完成后再置 `frozen: true`，先冻再跑会让比率失去意义。
5. **HarmonyOS 6.0 专项**：API 26 结论冻结后再做；6.0 不计入本轮结论。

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
<summary>728 条断言的分布</summary>

| 脚本 | 条数 | 覆盖重点 |
|---|---|---|
| `shared/utils` | 86 | 超时、指纹、SDK 探测、协议判定、FFI/Pigeon 生成 |
| `triage_plugins` | 83 | T0–T3 判定、`_ohos`/`_harmonyos` 候选、可达性、传递依赖 |
| `gen_bridge` | 102 | 锚表、绑定、通道提取、platform-exclusive 豁免、provenance |
| `patch_ohos` | 34 | 路径、版本、模块声明、bundleName |
| `parse_errors` | 14 | 错误指纹稳定性 |
| `verify_device` | 29 | 证书链、日志免疫、伪 UNSUPPORTED、V10 延迟判定 |
| `eval_report` | 26 | 评测报告口径 |
| `e2e_probe` | 12 | 应用内探针、[E2E] 协议、SKIP 口径、设备名回退 |
| `build_api_index` | 10 | SDK `.d.ts` 索引 |
| `scan_project` | 26 | 工程扫描、workspace 布局 |
| `audit_adapter_surface` | 89 | 接口面、通道差集、运行期安全 |
| `doctor` | 20 | 九类探针、HarmonyOS 主机判据 |
| `build` | 20 | 产物、签名、预检 |
| `audit_ohos_plugins` | 15 | Pigeon 通道差集 |
| `capability_map_audit` | 19 | 能力族结构、质量下限、真实 SDK 对照 |
| `benchmark_audit` | 50 | YAML 解析、SHA、许可、配额、loc 口径、上游 ohos 拒绝 |
| `acceptance_scorecard` | 23 | 验收口径、项目矩阵、构建覆盖、运行时一致性、基准集成员口径、分母可达性 |
| `search_ohos_adaptation` | 20 | 候选检索、名字匹配、排序 |
| `apply_community_override` | 20 | git 换源幂等、确认闸门 |
| `apply_adapter_asset` | 9 | 版本/哈希校验、幂等、不改 pub-cache |
| `run_pipeline` | 15 | 退出码双向、adapters/e2e 夹点、闸门账本、V10 降级条件、工具链版本账本 |
| `run_evals` | 6 | 未知 expect 键必须失败 |
| **合计** | **728** | 以 `node scripts/selftest_all.mjs` 实跑为唯一事实源 |

`selftest_all` 自身另有 8 条 SA 断言（编号连续性、来源标注、文档数字治理），不计入 728。

</details>

---

## 边界

本 Skill 只补 Flutter 鸿蒙这一段。写 ArkTS 页面、排查鸿蒙原生崩溃、设计稿转 ArkTS、
Flutter 的 Android/iOS 常规问题都不在这里，那些是官方内置 Skill 的职责。

## License

见 [LICENSE](LICENSE)。
