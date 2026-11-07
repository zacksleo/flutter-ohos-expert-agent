# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。

面向 DevEco Code，作为一个 project 级 Skill 交付：`clone` 下来即可用。

---

## 交付状态

| | |
|---|---|
| **交付时间** | **2026-12-23** |
| **当前进度（自行估算）** | **约 51%** |
| 封版口径 | 剩余 45 天（今日 2026-11-08），对应设计方案 §八 的 W1–W7 排期 |
| 估算口径 | 按**可被第三方重跑验证的端到端能力**加权，**不按文件数、不按代码行数** |
| 上次更新 | 2026-11-08 |

**为什么不填更高。** 断点已经从"跑不通"挪到了"只跑通过一个项目"。四阶段流水线能在一个真实工程上端到端走完并给出三个可复算的数字，且**验证深度已从"7 个冒烟用例"推进到"32 个 API 全覆盖"**：每个 API 都有 PASS / UNSUPPORTED / FAIL 的明确归属，无一遗漏，其中查出 **2 个真实缺陷**（都属上游插件实现问题，只测 7 项时完全不可见）。但**基准集仍是空的** —— 1 个 demo 工程跑通只证明"链路存在"，不证明"泛化得住"。10 个基准项目里 0 个落盘，`evals.json` 未建，`assets/templates` 三个目录仍为空，`capability-map` 的 6 个能力族 yaml 一份没有。这些才是剩下的 49%。

### 进度明细

| 模块 | 权重 | 完成度 | 折合 | 现状 |
|---|---|---|---|---|
| 阶段 1–4 脚本（确定性工具链） | 25 | 92% | 23.0 | 10 个 `.mjs` 全部可执行；**6 个脚本有自检共 113 条断言**；`doctor` / `scan` / `build` / `eval` 4 个编排型脚本尚无断言 |
| 真实项目压测与三个验收数字 | 20 | 40% | 8.0 | 1/10 个项目端到端跑通，且**API 级全覆盖 32/32**：27 通过 / 3 显式不支持 / 2 真实缺陷；三个数字可复算（编译 True / 可判定通过率 93.1% / 人工改造 0 处）；基准集本身仍空 |
| references 知识库 | 10 | 40% | 4.0 | 已落 4 份（env-matrix / arkts-bridge-contract / verification-protocol / capability-map）；缺 6 份 |
| 文档（SKILL / FILES / README / 验收清单） | 10 | 80% | 8.0 | 缺 `docs/delivery-checklist.md`（`AGENTS.md` 已引用）；`SKILL.md` 阶段 4 章节缺实际命令与判据 |
| benchmarks 基准集 | 10 | 5% | 0.5 | 仅空目录骨架，缺 `projects.yaml`（10 项目）、commit 快照、结果落盘 |
| capability-map 能力族映射 | 8 | 35% | 2.8 | API 索引已建（634 个顶层 API 模块 → 10447 个符号，4 文件 9 MB）；**6 个能力族 yaml、`_schema.md`、`_index.md` 全缺** |
| assets/templates | 7 | 0% | 0 | `ohos-app/` `plugin-bridge/` `ability/` 三个子目录**均为空** |
| evals 用例集 | 5 | 0% | 0 | `evals/evals.json` 未建（设计 10 条，含 1 条负向） |
| 子智能体定义 | 5 | 100% | 5.0 | 4 个（scaffold-engineer / bridge-generator / build-fixer / device-verifier），含硬护栏与 NEVER 断言 |
| **合计** | **100** | — | **≈51.3 → 51%** | |

> 权重按"缺了它验收就过不了"的程度分：基准集与压测合计 30%，是当前唯一能让数字从"无法计算"变成"可复现"的路径，所以权重给得最高。

### 维护约定

**本表随每次提交更新。** 规则：

1. 完成度只在**有可执行证据**时上调 —— 脚本通过自检、或真机实跑通过、或基准项目跑通。**写完文件不算完成。**
2. 新增模块时同步加行，不同步调总权重；`合计` 必须仍为 100%。
3. 下一次预计在基准集 `projects.yaml` 与 `evals.json` 落盘后（目标 60%），再下一次在 10 个基准项目跑满、三个数字可按项目复算后（目标 75%）。

### 本轮已闭环的证据链

一个 demo 工程（5 个真实 pub.dev 插件：`path_provider` / `connectivity_plus` / `flutter_secure_storage` / `permission_handler` / `torch_light`）在 API 26 模拟器上从零跑到冷启：

| 环节 | 结果 |
|---|---|
| 阶段 2 判型 | 69 条目，unresolved = 0（T0=4 / T1=47 / T2=1 / T3=2 / 平台实现包=12 / 不适用=3） |
| 阶段 2′ 脚手架 | `compatibleSdkVersion` 校准为 `26.0.0`；CAMERA + GET_NETWORK_INFO 权限写入并三语言 reason 齐备 |
| 阶段 3 桥接 | `TorchLightPlugin.ets` 三个方法语义正确、均带 try/catch、返回值类型与 Dart 契约一致 |
| 签名 | `devecocli auth login` → `signature generate`，profile 绑定 `com.example.demo_app` / type=debug |
| Gate4(build) | S1–S7 全过，产物 `entry-default-signed.hap` 22.5MB |
| Gate4(device) | 11 项检查：10 pass / 1 skip（V2 无 p12 口令，由 V2b 等价替代）；V9 逐 API 汇总 |
| **API 覆盖** | **32 个 API 全覆盖（100%），每个都有明确归属**：`PASS 27` / `UNSUPPORTED 3` / `FAIL 2` / `SKIP 0` |
| 评测 | 编译成功 True · 可判定通过率 **93.1%（27/29）** · 迁移产物人工改造 **0 处** · 结论 **reject** |

**32 个 API 的分布**（每个插件按其公开面全量测，不是抽样）：

| 插件 | API | PASS | UNSUPPORTED | FAIL |
|---|---|---|---|---|
| `path_provider` | 9 | 8 | 1（`getLibraryDirectory`，系统无 library 目录） | 0 |
| `connectivity_plus` | 2 | 1 | 0 | 1（`onConnectivityChanged`） |
| `flutter_secure_storage` | 6 | 5 | 0 | 1（`readAll`） |
| `permission_handler` | 12 | 12 | 0 | 0 |
| `torch_light` | 3 | 1 | 2（`enableTorch` / `disableTorch`，无闪光灯） | 0 |

两个 `FAIL` 是**上游插件自身的实现缺陷**，且都只在"测到该 API"时才现形：

- `onConnectivityChanged`：`onListen` 只注册变化回调，**不推当前状态快照** → 网络稳定时永久等不到首事件（`checkConnectivity` 一直是绿的）。
- `readAll`：用 `rawKey.split('_')[1]` 还原 key，而 `write` 存裸 key、前缀常量为空串 → key 全被截断塌缩（`write`/`read`/`delete` 都是对的）。

> 口径说明：`人工改造 0 处` 指 `ohos/` 下的桥接、权限、依赖声明全部由脚本生成；唯一的人工改动是测试执行体 `lib/main.dart`（32 项断言逻辑本身必须人写），已如实计入 `manualEdits=1`。
> 结论 `reject` 是因为那 2 个上游缺陷未修 —— **有缺陷就不给通过**，不用平均分掩盖。

---

## 为什么需要它

官方鸿蒙智能体（DevEco Code）主攻 ArkTS / ArkUI 原生开发，对 **Flutter 鸿蒙版这套独立工具链**覆盖为零。这不是推测——把官方内置的 7 个 Skill 全量普查一遍，`flutter` 关键词命中只有 2 处：一个文件图标名（`FolderFlutter`），一句设计规范（"若 SDK 需支持 Flutter/React Native 等跨平台环境，需设计桥接层架构"）。**零能力覆盖。**

而 Flutter 迁鸿蒙的真实痛点，官方能力一个也接不住：

| 痛点 | 现状 | 本项目的回答 |
|---|---|---|
| 海量插件直接 `MissingPluginException` | 运行时才炸，无归因 | T3 生成**可诊断空实现**（抛带能力名的 `UnimplementedError`），进缺口清单 |
| 编译通过、真机不可用 | 最难发现的一类 | 语义映射表 + `// TODO(bridge)` 代码内标记 + 真机逐条裁决 |
| 环境问题爆发点离根因太远 | 报错信息指错方向 | 9 类探针共 21 项检查 + 6 项 ★ 判据，每项带 `evidence` 原始证据 |
| 全靠人工查 API 文档 | 慢、不可复现、会滞后 | 本地 API 索引（634 个顶层 API 模块、10447 个符号的元数据全可机器提取） |
| "迁移完成"没有客观口径 | 只能靠自我声称 | 三个数字可被第三方重跑复现 |

---

## 四阶段流水线

```
① 环境就绪          ② 形态判定           ②′ 脚手架          ③ 桥接生成          ④ 验证收敛
doctor.mjs    →   scan + triage    →   patch_ohos    →   gen_bridge    →   build → fix → verify
   Gate 1            Gate 2              Gate 3            Gate 3             Gate 4
空工程能装能跑     零"未判定"          骨架全合法        每条映射带置信度    可复现 + 零人工修复
```

**顺序不可颠倒**，失败必须归因回它所属的阶段。环境没就绪就动手，后面所有失败都会被算到"迁移能力"上；判定没做完就生成，会把纯 Dart 包当插件白改一遍。

核心判定是一条**三级链**，不是四选一：

```
判定 A 有没有原生实现？ ── 无 ──► T1 纯 Dart（仍须查 Platform.isXxx 裸分支）
        │
       有
        ▼
判定 B 生态已适配？ ── 有 ──► T0 换源（分三档，见下）
        │
       无
        ▼
判定 C 鸿蒙有对应能力？ ── 有 ──► T2 生成桥接
        │
       无
        ▼
   T3 显式降级
```

**判得准 T1，工作量砍一大半**——10K 行的工程往往直接依赖十几个、传递依赖几十个包，其中大多数是纯 Dart，根本不用鸿蒙化。

#### T0 换源不是「加个依赖就行」——实测分三档

同名 `*_ohos` 包存在 ≠ 能替换主包。实测四个真实插件，落在三个不同档位，判错档位就是 `MissingPluginException` 或 `UnsupportedError('unsupported_platform')`：

| 档位 | 硬判据 | 实例 | 实际需要的改动 |
|---|---|---|---|
| **T0-a 透明换源** | `*_ohos` 依赖 `<主包>_platform_interface`，Dart 侧由主包经 `instance` 转发 | `path_provider_ohos`、`connectivity_plus_ohos` | 仅加依赖 |
| **T0-b 换 import** | 同为联邦实现，但**主包的平台分支没有 ohos 分支**，落到 `else` 抛异常 | `flutter_secure_storage_ohos`（主包 9.2.4 只认 web/linux/ios/android/windows/macos 六支，鸿蒙上必然走 `else`） | 加依赖 + **改 import 到 ohos 包**（它自带同名类，多一个 `Platform.operatingSystem == 'ohos'` 分支） |
| **T0-c 换 API** | `*_ohos` **不依赖**主包的 platform_interface，用自有通道与自有类型 | `permission_handler_ohos`（通道 `com.harmonycandies.permission_handler_ohos`，API 是 `checkPermissionStatus(String)` → `PermissionStatusOhos`） | 加依赖 + **整段重写调用点** |

**一条硬判据就能分出真假：看换源包的 `dependencies` 里有没有 `<主包>_platform_interface`。**
没有 → 一定不是联邦实现（`implements` 字段也不会有），把它当 `permission_handler` 用只会得到 `MissingPluginException`。
这与本项目已有的「假 T1 防线」（看不到源码 ≠ 没有原生实现）互为镜像：**看起来能替换 ≠ 真能替换**。

---

## 三个技术难点的解法

**① Android/iOS 原生 API → 鸿蒙 API 的语义映射**

不靠模型记忆，也不靠联网查文档，而是**把 SDK 本身变成可检索的知识库**：

| 事实 | 数据 |
|---|---|
| SDK 内 `.d.ts` 声明文件（全部） | 4174 个 |
| 其中 `build-tools/` 下的编译期内部类型 | 2421 个（非公开 API 面） |
| `ets/api` 顶层 API 模块 | 470 个（`@ohos.*.d.ts`） |
| `hms/ets/api` 顶层模块 | 164 个 |
| **实际索引进 `api-index` 的文件** | **634 个**（= 470 + 164） |
| 索引出的符号 | 10447 个（1476 枚举 / 2683 接口） |
| 覆盖 `@kit` / `@syscap` / `@permission` | 98 Kit / 337 能力域 / 193 权限 |
| 声明里带 `@since` / `@throws` / `@deprecated` | 10447 / 3009 / 1391 条 |

> **口径说明**：4174 的完整构成是 `build-tools` 2421 + `openharmony/ets/api` 677 + `openharmony/js/api` 685 + `openharmony/ets/component` 121 + `openharmony/ets/kits` 47 + `hms/ets/api` 164 + `hms/ets/kits` 56 + `hms/js/api` 3，**加总恰为 4174**，可由 `find $DEVECO_SDK_HOME -name '*.d.ts' | wc -l` 重跑核对。
>
> **`build-tools` 那 2421 个不是鸿蒙 API**（是 tsc 之类编译期内部声明），所以索引只扫顶层 `@ohos.*` / `@hms.*` 模块 —— `build_api_index.mjs` 用 `readdir` 不递归，正好命中 634 个（470 + 164）。符号数与注解条数全部来自 `api-index/_index-manifest.json`。
>
> **本表只写索引实际覆盖的 634 个文件的口径。** 全 SDK 的注解总条数（`@syscap` 约 3.1 万处、`@since` 约 3.2 万处）不是这里的分母，混进同一张表会让人误读成"索引里有 3 万条 syscap"。**规矩：每个数字都要能重跑出来，且必须标明分母。**

检索是三步收敛而非全库 grep：能力域定位 → 模块内查符号 → 签名核对。唯一无法自动化的是**中文语义桥**（用户说"闪光灯"，SDK 里叫 `FlashMode`）——这张表人工维护，初版 120–200 条，约 2 人日，这是如实说明的固定成本。

**② "编译通过、真机不可用"怎么拦**

三层拦截，缺一不可：

- **语义映射表**拦语义差异。标准样本：Android `TORCH_MODE_ON = 1` 是"手电筒常亮"，对应鸿蒙 **`CameraManager.setTorchMode(TorchMode.ON = 1)`**，**不是** `Flash.setFlashMode(FLASH_MODE_OPEN = 1)`——后者只在拍照瞬间闪一下。两边数值都是 `1`，名字也都像"打开"，语义却完全不同：按数值或按名字对齐，都会得到"编译通过、类型正确、运行不报错、行为错"。这类只有语义表能拦。
- **代码内 `// TODO(bridge)` 标记**拦遗忘。L2 近似映射必须在生成位置打标，报告没人读，代码才有人读。
- **真机探针**拦判断失误。`uitest dumpLayout` 能穿透 Flutter 自绘层拿语义控件树（实测取到 53 个节点，含 `XComponent`），配合 `hilog` 模式拦截，让"UI 看着正常但通道已炸"也能被判失败。

**③ 构建报错怎么收敛**

错误指纹化：`sha1(stage | error_code | normalized_message | file_pattern)`，归一化去掉绝对路径、行号、随机 hash、时间戳。命中指纹走声明式修复算子，只有语义问题才升级到模型。

两条必背的高频指纹：

- `Invalid SDK hash`（00308018）——**工具链缺陷，不是项目的错**。host `dart-sdk` 校验 `dart-sdk-ohos` 的产物，build ID 不可能一致。加 `--no-tree-shake-icons`，**默认就带**，别等失败再重试。
- `ohpm install failed`（00306053）——**多半是假性失败**。报错文案说"Verify the Internet connection"，实际网络和仓库都正常。先无条件重跑一次 ohpm。

---

## 验证协议：四态判定与 `not support` 契约

验证结果的**状态语义**比状态数量重要。只分"通过 / 失败"会把硬件差异判成缺陷；只分"通过 / 失败 / 跳过"则会把缺陷藏进"跳过"里 —— 两者都让指标失去意义。

所以设备侧验证用**四态**，每态对应一个可复算的判据：

| 状态 | 含义 | 判定依据 |
|---|---|---|
| `PASS` | 能力真实可用 | 调用成功且返回值满足契约 |
| `UNSUPPORTED` | 能力确实没有，**且被显式声明** | `UnsupportedError` / 约定错误码 / 类型化的 `*NotAvailableException` |
| `FAIL` | 本应可用却失败 | 挂起超时、`MissingPluginException`、返回值类型不符、静默假成功 |
| `SKIP` | 压根没查 | 前置依赖未就绪 |

**关键在 `UNSUPPORTED` 与 `FAIL` 的分界：必须"显式声明"才算不支持。** 静默挂起、静默返回成功一律判 `FAIL`。这条规矩让"没实现"和"实现错了"在指标上彻底分开 —— 前者是可接受降级，后者是要修的东西。

`not support` 的三种合法表达（实测样本）：

| 形态 | 实例 | 判定方式 |
|---|---|---|
| Dart 层直接抛 | `getLibraryPath()` → `throw UnsupportedError('... not supported on OHOS')` | catch `UnsupportedError` |
| 插件约定的错误码 | `enable_torch` → `result.error('enable_torch_not_available', …)` | 码表匹配 |
| 类型化异常 | Dart 侧 `switch(e.code)` 映射成 `EnableTorchNotAvailableException` | catch 具体异常类型（最可靠） |

> **硬约束：桥接侧不得为了"命名统一"改插件的错误码。**
> `torch_light.dart` 写死的是 `case 'enable_torch_not_available':`；若桥接返回 `ENABLE_TORCH_NOT_SUPPORTED`，Dart 会落到 `default` 分支，精确异常退化成通用异常 —— 编译通过、运行不报错、语义丢了。
> 因此码表的唯一可信来源是**插件自己的 Dart 源码字面量**，`gen_bridge` 从源码抽取并生成 `not-supported-codes.json`，同时断言"桥接用到的码必须在码表里"，编造码会让生成阶段直接失败。

一个反面样本说明为什么必须区分：设备无闪光灯时 `enableTorch()` **必须抛 `EnableTorchNotAvailableException`**。如果它静默返回成功就是**假成功** —— 调用方以为灯亮了，实际什么都没发生。验证代码因此把这个场景做成正面断言：静默成功判 `FAIL`。

---

## 仓库结构

`✓` = 已落盘，`○` = 计划中（进度见上方明细）。

```
.deveco/skills/flutter-ohos-expert/   ← 主交付（DevEco Code project 级 Skill）
├── SKILL.md                         ✓ 入口：四阶段流程、闸门判据、ArkTS 契约速查
├── FILES.md                         ✓ 文件清单（官方白名单机制）
├── references/                      领域知识，按需 Grep
│   ├── env-matrix.md                ✓ 环境支持矩阵
│   ├── arkts-bridge-contract.md     ✓ ArkTS 桥接真实契约（源码级）
│   ├── verification-protocol.md     ✓ 四类失败的观测与裁决
│   ├── capability-map/
│   │   └── api-index/               ✓ 634 个顶层 API 模块的索引（10447 符号，9 MB，4 文件）
│   ├── ohos-project-anatomy.md      ○ 鸿蒙工程解剖
│   ├── plugin-triage.md             ○ 四型判定可执行规则
│   ├── dependency-strategies.md     ○ 依赖处置策略
│   ├── pitfall-catalog.md           ○ 真机踩坑（只收实测过的）
│   └── criteria-sources.md          ○ 判据溯源
├── scripts/                         ✓ 确定性工具，10 个 .mjs + 共享库，零依赖（8621 行）
├── agents/                          ✓ 4 个子智能体定义
├── assets/templates/                ○ ohos 工程 / 桥接 / Ability 骨架
└── evals/evals.json                 ○ 事实标准用例集
benchmarks/                          ○ 10 项目评测基准集
docs/                                ✓ 设计方案、课题原文、社区核实台账
```

> 上表只列主干。`agents/` 实际位于 Skill 目录内（`agents/` 顶层目录为预留，当前为空），因为 DevEco Code 的子智能体须随 Skill 一起被发现。

---

## 快速开始

```bash
# 环境体检（阶段 1）
node .deveco/skills/flutter-ohos-expert/scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 工程扫描 + 依赖分型（阶段 2）
node .deveco/skills/flutter-ohos-expert/scripts/scan_project.mjs --project . --out .flutter-ohos/project-graph.json
node .deveco/skills/flutter-ohos-expert/scripts/triage_plugins.mjs --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json
```

前置条件：Node ≥ 22、DevEco Studio（含 SDK）、ohos 版 Flutter SDK（`flutter --version` 含 `ohos` 标识）。

---

## 交付标准

三个数字，可被第三方重跑复现：

| 指标 | 口径 |
|---|---|
| **构建成功率** | `flutter build hap --release --no-tree-shake-icons` 退出码 0 且产物签名校验通过 |
| **功能完备度** | 「已确认可用 + 已显式降级」/ 功能清单总数，**不允许"未知"残留** |
| **人工修复数** | 全流程人工改动行数，目标 **0** |

固定项目 commit、固定 SDK 版本、固定签名材料，一条命令重跑全部基准项目。**这比报告里写"我们做到了 90%"更有说服力。**

---

## 边界

本 Skill 只补 Flutter 鸿蒙这一段。写 ArkTS 页面、排查鸿蒙原生崩溃、设计稿转 ArkTS、Flutter 的 Android/iOS 常规问题——都不在这里，那些是官方内置 Skill 的职责。**越界会让用户拿到更差的答案。**

---

## License

Apache-2.0