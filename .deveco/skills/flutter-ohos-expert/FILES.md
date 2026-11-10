# 文件清单

@note 本文件由 Skill 加载器解析（`FILES.md` 是官方白名单机制，`skill.ts:10`）。按需读取，**不要整读 references/**。

## 入口

- `SKILL.md` — 四阶段流程、闸门判据、ArkTS 契约速查。**先读这个。**
- `FILES.md` — 本文件。

## scripts/ — 确定性工具（全部 .mjs，零外部依赖，Node ≥ 22）

@note 能用脚本做的绝不交给模型。凡有确定答案的判断（文件在不在、字段对不对、通道名一致不一致），一律走这里。

@note **改了脚本先跑自检**（全部零依赖、离线、秒级；`--self-test` 不带其他参数即可）：

| 命令 | 条数 | 覆盖重点 |
|---|---:|---|
| `node scripts/shared/utils.mjs --self-test` | 19 | `run()` 超时必须返回、指纹稳定性、`formatSdkVersion`、critical skip 等价替代、多安装位置/旧结构 SDK 探测、跨根聚合 |
| `node scripts/triage_plugins.mjs --self-test` | 29 | N1–N10 负向断言（含联邦插件形态与适配包版本对齐） |
| `node scripts/gen_bridge.mjs --self-test` | 35 | 锚表 + 绑定/幂等 + C10（有通道就必须有方法映射） |
| `node scripts/patch_ohos.mjs --self-test` | 20 | 纯函数（路径/版本/模块声明） |
| `node scripts/parse_errors.mjs --self-test` | 8 | 指纹稳定性为主 |
| `node scripts/verify_device.mjs --self-test` | 11 | 证书链 SPKI（含一条反证）、V6 免疫日志剔除 E2E 行、V6 真实异常仍保留、V9 伪 UNSUPPORTED 识别与合法 UNSUPPORTED 不误报、V9 PASS 行未求值对象（用例假成功）识别 |
| `node scripts/eval_report.mjs --self-test` | 15 | 闸门必须进 blocker、单项 FAIL 不得被平均分掩盖、缺证据不得算通过、产物清单证据回退（E13/E14/E15，含负向单测） |
| `node scripts/build_api_index.mjs --self-test` | 8 | `.d.ts` 抽取：形态/enum 数值/jsdoc 标签/constructor 排除/注释负向 |
| `node scripts/scan_project.mjs --self-test` | 9 | 通道常量解析、注释排除、路由三形态、零宽死循环、package_config 解析间接 path 依赖（正负例） |
| `node scripts/doctor.mjs --self-test` | 6 | 九类全覆盖、★ 恰好 6 项、evidence 齐全、id 唯一、gate 与 critical 一致 |
| `node scripts/build.mjs --self-test` | 18 | 产物判定、签名状态、`nextAction` 必须与证据一致、S2b 预检（SDK 版本折算/冲突/har 存在性/隐式 flutter_ohos 依赖/lib 相对 import 目标存在性/未知方法伪装/交互式授权无兜底） |
| `node scripts/audit_ohos_plugins.mjs --self-test` | 15 | Pigeon 通道差集审计：死代码命中、反向差集、clean、非构造调用不算注册、非 Pigeon 排除、跨行匹配、platforms.ohos 声明解析、插值后缀、动态注册、跨包 Pigeon 声明归类 |
| `node scripts/benchmark_audit.mjs --self-test` | 47 | YAML 子集解析、commit 必须是 40 位 SHA、许可白名单、配额 3/4/2/1、分母不许为 0、估算值不许冒充实测 |
| `node scripts/selftest_all.mjs --self-test` | 3 | 清单文件存在性、三字段归一化、失败不洗白 |

**合计 240 条断言，全绿才算可提交。** 也可直接跑 `node scripts/selftest_all.mjs` 一次汇总全部 13 个脚本，断言总数以该输出为唯一事实源。

> 条数以 `--self-test` 的实跑输出为准，不手抄。此前这份清单和 README 分别写"83 条"和"113 条"，两个数字互相矛盾且都不可复现 —— 现在两处都取实跑值，并由 `selftest_all.mjs` 统一汇总，杜绝手抄漂移。
> 断言有效性靠**变异测试**验证：把历史缺陷改回代码，对应断言必须变红；不会变红的断言等于没有。

### shared/

- `scripts/shared/utils.mjs` — 公共底座：不用 shell 的 `run()`、带 evidence 的 `ProbeReport`、SDK 路径分级解析 `resolveSdkRoot()`（含平台默认候选位置）、`sdk-pkg.json` 与旧版 `oh-uni-package.json` 双结构读取、跨根聚合 `collectSdkAcrossRoots()`、报错归一化与指纹。
- `scripts/selftest_all.mjs` — 全脚本自检的统一汇总入口：spawn 每个脚本的 `--self-test`、归一化字段后输出合计，是断言总数的唯一事实源，根治手抄数字漂移。

### 阶段 0 · 基准集冻结（验收分母从 0 变 N）

- `scripts/benchmark_audit.mjs` — 基准集审计。三种模式：`--yaml` 离线校验清单结构（配额 / SHA / 许可 / 分母口径 / 非实测 loc）、`--project` 审计已 clone 工程（真实行数 / 真实依赖 / 真实 commit）、`--remote` 联网核验上游元数据。**存在的理由是「清单里的数字哪来的」这个问题必须有可执行答案** —— 所以 `projects.yaml` 不许手写，只许审计产出。含 47 条断言，其中 M6/M7 是状态机反证（`frozen=false` 允许估算、`frozen=true` 必须实测）。

### 阶段 1 · 环境就绪

- `scripts/doctor.mjs` — 九类检测 + 6 项 ★ 判据（九类内嵌 3 + 独立 3），输出 `doctor.json`。Gate 1 的执行者。

### 阶段 2 · 形态判定

- `scripts/scan_project.mjs` — 扫工程 → `project-graph.json`（唯一事实源）。
- `scripts/triage_plugins.mjs` — 三级判定链 → `triage.json`。内含 8 条 `NEVER` 断言与负向单测。

### 阶段 2′ · 脚手架

- `scripts/patch_ohos.mjs` — `ohos/` 生成与补丁：build-profile / module.json5 / har 归集校验 / 签名前置。优先 `flutter create . --platforms ohos`（版本自洽），失败且骨架不完整才降级内置模板并**显式标注代价**。含 `--self-test`（20 条纯函数单测）与 H1–H3 / S1–S3 检查。

### 阶段 3 · 桥接生成

- `scripts/build_api_index.mjs` — 扫 SDK `.d.ts` → `api-index/`（by-capability / by-module / symbols.jsonl）。离线、秒级、可复现。
- `scripts/gen_bridge.mjs` — 3a 提取 `native-surface.json` → 3b 映射（带 `confidence`）→ 3c 生成 ArkTS 桥接 + pubspec 补丁。内含 `ANCHORS` 锚表（14 条人工知识）、`--self-test`（35 条锚断言，另含绑定/幂等负向子断言）、Gate 3 的 C1–C9 检查。**pubspec 补丁是幂等的**（连跑多次只留一个 `ohos:` 键）。

### 阶段 4 · 验证收敛

- `scripts/build.mjs` — S1–S7 分步构建（含 S2b 预检：嵌入层/插件 har 的 `compatibleSdkVersion` 与工程折算 API 比对、插件 `file:` har 依赖存在性——两项都在 S4 之前拦下实测踩过的必炸问题），S4 默认带 `--no-tree-shake-icons`。**只跑命令不猜怎么修**；关键步骤失败即停（从属错误会掩盖首错）。留 `flutter --version` 全文与 SDK 命中层级，供 Gate 4 复现。
- `scripts/parse_errors.mjs` — 报错归一化 → 指纹 → 查指纹库。14 条错误模式（最具体优先）。`--self-test` 含 8 条断言，其中 P1/P2/P3 专测**指纹稳定性**（换路径、换行号、换构建时长后指纹必须不变）。注意 `normalizeMessage` 里时间戳必须先于行号规则处理。
- `scripts/verify_device.mjs` — V1 设备连接 / V2 **SPKI 公钥比对**（不是证书指纹，且**必须拆链逐张比** —— AGC 的 `.cer` 是 3 张的链，只读第一张会拿到根 CA 导致误报）/ V3 安装 / V4-V5 冷启+进程存活 / V6 **日志免疫（命中即失败，即使 UI 正常）** / V7 控件树含 XComponent（白屏判定）/ V8 截图留证。`--self-test` 含 11 条断言，其中 S4 是**反证**（构造"CA 密钥 ≠ 叶子密钥"的链，证明只读第一张必然不匹配）。
- `scripts/eval_report.mjs` — 三个验收数字聚合，每个数字都带 `source: {file, field}` 可追溯；算不出的写"无法计算"，不写满分。附 `reproduce` 复现指令链。

### 消费侧审计（第三方适配包）

- `scripts/audit_ohos_plugins.mjs` — **Pigeon 通道注册完整性审计**。把 Dart 侧 `*.g.dart` 声明的 `dev.flutter.pigeon.*` 通道集合与 ArkTS 侧 `new BasicMessageChannel(...)` 实际注册的集合做差：差集非空 = 死代码（实现了但从未接线，运行时必报 channel-error）。产出 `plugin-audit.json`，MethodChannel 包自动跳过不误报。实测样本：file_selector_ohos 的 getDirectoryPath（P-16）。

## references/ — 领域知识（按需 Grep）

@note 加起来远超一次对话预算。先看下面的"什么时候读哪个"，再定向 Grep。

- `references/env-matrix.md` — **动手前读**。Flutter-ohos × DevEco × SDK × API 支持矩阵；本机已验证组合；ohos-3.22+ 必须 ARM 模拟器。
- `references/ohos-project-anatomy.md` — **改 `ohos/` 前读**。逐文件职责 + 必改点清单。
- `references/plugin-triage.md` — **判型有疑问时读**。四型可执行规则 + 误判反例。
- `references/arkts-bridge-contract.md` — **写 ArkTS 桥接前必读**。逐字取自 embedding har 源码与官方模板的接口契约。含"怎么自己复核"命令、9 条易错契约点、以及§10 已知未覆盖清单。
- `references/dependency-strategies.md` — **处理 T0 时读**。联合插件三形态 + `dependency_overrides` 陷阱。
- `references/pitfall-catalog.md` — **遇到怪现象时先 Grep 这里**。只收真机实测过的条目，现 **36 条**，按「依赖形态 / 桥接外设 / 构建签名 / 日志验证 / 第三方适配包与 SDK 兼容 / 对照测试实测」分组编号（P-01…P-36）。每条六字段：现象 / 复现条件 / 根因 / 判别 / 修法 / 可自动化；`可自动化=是` 的标注了对应断言编号。文末"待验证清单"收已被怀疑但未实测的条目，**不许写进正文**。
- `references/error-fingerprints.jsonl` — 构建报错时查指纹 → 修复算子。
- `references/criteria-sources.md` — **被质疑判据时读**。每条判据的出处、核实方式、复现命令。
- `references/verification-protocol.md` — 真机验证协议与留证格式。

### references/capability-map/

@note 当前**只有 api-index 数据落盘**（5 个文件，9 MB）。映射表本身尚未落盘：
_schema.md、_index.md 与 storage / path / device / network / media / permission 六个能力族 yaml
均在 README 进度明细里记为未完成（8% 权重 / 35%），运行时不要尝试读取它们。
这 8 份不写进本文件的路径清单，避免白名单指向不存在的文件。

- `references/capability-map/api-index/by-capability.json` — syscap → 模块列表（约 300 个能力域）。
- `references/capability-map/api-index/by-module.json` — 模块 → kit / syscap / permission / since / 导出符号。
- `references/capability-map/api-index/symbols.jsonl` — 每个导出符号一行，含签名、since、permission、throws。
- `references/capability-map/api-index/names.zh.json` — ★ 中文语义桥（人工维护，唯一非自动项）。查"闪光灯"这类业务词先查这里。
- `references/capability-map/api-index/_index-manifest.json` — 索引清单与统计。

## benchmarks/ — 验收基准集（10 个项目 = 验收分母）

@note 这个目录的数字会直接进验收报告，规则比别处严：**清单不许手写，源码不入库，只留指纹。**

- `benchmarks/projects.yaml` — 10 个项目清单（3/4/2/1 四层配额）。每项含 repo / 40 位 commit / 许可 / loc + `locSource` / 插件画像 / `countedInDenominator` / 风险清单。当前 `frozen: false`（候选态），待评审冻结（决策点 D1）。
- `benchmarks/README.md` — 冻结规则与复现步骤。**改配额等于改验收口径**，必须同步改设计方案 §7.1。
- `benchmarks/snapshots/<id>.json` — 冻结指纹（commit + 源码 sha1 清单 + 期望功能清单）。
- `benchmarks/results/<run-id>/` — 每轮评测产物。

@note `locSource` 三态不可混用：`measured` = clone 后逐行数；`estimated` = 字节量折算（±30%）；`target` = 计划规模、尚未落地。**`frozen: true` 时脚本拒绝任何非 measured 的值**，因为估算一旦被抽查到，整份报告的可信度都会被连带质疑。

## assets/templates/

@note 三个目录已建但内容为空（README 进度明细记 0%）。它们是**对照与补丁基线**，
不参与运行时代码生成 —— 生成模板按 `AGENTS.md` ④ 内联在 `gen_bridge.mjs` / `patch_ohos.mjs`
里，因此与「模板内联」的硬约定并不冲突，无需把这份权重挪走。

- `assets/templates/ohos-app/` — `ohos/` 工程骨架（API20 / API26 两套）。优先用 `flutter create . --platforms ohos` 生成，此处供对照与补丁基线。
- `assets/templates/plugin-bridge/` — 插件桥接骨架（ArkTS 三接口，已与 embedding har 源码互证）。
- `assets/templates/ability/` — EntryAbility 变体（单 Ability / 混合开发）。

## evals/

目录已建，用例集尚未落盘。设计为 10 条（含 1 条负向，验证不越界抢官方 Skill 的活），
状态见 README 进度明细（5% 权重 / 0%）。运行时不要尝试读取 evals.json。