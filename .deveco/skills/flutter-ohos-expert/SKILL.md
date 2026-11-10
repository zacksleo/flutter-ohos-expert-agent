---
name: flutter-ohos-expert
description: Flutter 工程迁移到 HarmonyOS（鸿蒙）的专用专家。当用户要把 Flutter 应用跑在鸿蒙上、让 Flutter 插件适配鸿蒙、处理 flutter build hap 的构建或签名报错、判定某个三方库是否需要鸿蒙化、生成 ArkTS 桥接代码、或排查"编译通过但真机上功能不可用"的问题时使用。触发词 — Flutter 鸿蒙、flutter_ohos、ohos 平台、build hap、har 归集、ArkTS 桥接、MethodChannel 鸿蒙、插件鸿蒙化、MissingPluginException、compatibleSdkVersion、DEVECO_SDK_HOME。不适用 — 编写纯 ArkTS/ArkUI 页面、鸿蒙原生应用开发、Flutter 的 Android/iOS 常规问题、鸿蒙应用上架与分发。
license: Apache-2.0
---

# Flutter 鸿蒙迁移专家

**这个 Skill 只做一件事**：把「Flutter 工程迁到鸿蒙」这件开放式任务，收敛成一条有闸门、可归因、可复现的流水线。

它**不**教 ArkTS 语法，**不**做鸿蒙原生应用设计——那些是官方内置 Skill 的职责（`hmos-arkui-develop-skill`、`hmos-runtime-fix-skill`）。本 Skill 只补官方完全空白的那一段：**Flutter 这套独立工具链在鸿蒙上的落地**。

---

## 一、先看这条流水线（主干的唯一形态）

```
阶段 1 · 环境就绪        阶段 2 · 形态判定         阶段 2′ · 脚手架        阶段 3 · 桥接生成        阶段 4 · 验证收敛
doctor.mjs        →    scan_project.mjs      →   patch_ohos.mjs    →   gen_bridge.mjs     →   build → parse → fix
                       triage_plugins.mjs                                                  →   verify_device
     │                        │                        │                      │                      │
   Gate 1                   Gate 2                   Gate 3                 Gate 3                 Gate 4
空工程能装能跑          零"未判定"              骨架全合法             每条映射带             三个数字可复现
```

**顺序不可颠倒。** 每一段失败都必须归因回它所属的阶段，不许跨阶段"顺手试试"：

| 失败现象 | 真实归属阶段 | 常见误判 |
|---|---|---|
| `No Hmos SDK found` | 1 环境 | 以为是工程配置问题 |
| 「这个包到底要不要改」说不清 | 2 判定 | 直接动手改代码 |
| 通道名对不上、`pluginClass` 找不到类 | 3 生成 | 以为是构建环境问题 |
| 编译过、真机 `MissingPluginException` | 3 生成（语义/注册） | 以为是设备或权限问题 |

> **为什么死守顺序**：环境没就绪就动手，后面所有失败都会被算到"迁移能力不行"上；判定没做完就生成，会把纯 Dart 包当成插件白改一遍。这两类误工的成本远高于多跑一次探针。

---

## 二、四个阶段怎么跑

### 阶段 1 · 环境就绪 —— `scripts/doctor.mjs`

**直接跑，不派子智能体。** 这是一次性线性探测，派 subagent 的上下文重建开销比任务本身还大。

```bash
node scripts/doctor.mjs --project <工程目录> --out <工程目录>/.flutter-ohos/doctor.json
```

九类检测项（架构 / 磁盘 / JDK / Flutter / DevEco / 工具链 / 环境变量 / 镜像源 / 设备），每项都带 `evidence` 原始证据。**另有 5 项 ★ 判据是本 Skill 独有**，常规环境脚本普遍不查：

| ★ 判据 | 为什么必须查 |
|---|---|
| SDK 路径的**实际命中层级** | 环境变量设了但不生效，是本课题最典型的"看不出原因"故障。必须报告 `flutter config` / `OHOS_HOME` / `OHOS_SDK_HOME` / PATH / 平台默认候选位置 五级里**哪一级真正生效**、哪些被覆盖；默认候选逐个核实"存在且含可用分量"，只有 system-image/licenses 的空壳会跳过 |
| `DEVECO_SDK_HOME` **层级正确性** | 正确值是 `$TOOL_HOME/sdk`，**不是** `.../sdk/default`。填深一层就报 `No Hmos SDK found`，而错的是路径不是配置项名 |
| 读 SDK 元数据取 `compatibleSdkVersion` | **这个字段不可猜**。实测三种猜法三种报错（`18 cannot be lower than 24` / `00303083` / 通过），只能读。新结构读 `sdk-pkg.json`，旧版（API 20 实测）读 `ets/oh-uni-package.json`，跨全部候选根取**最低** API 作为最低支持版本 |
| `Invalid SDK hash` 预判 | host `dart-sdk`（624 MB，带 `version`+`revision`）与 `dart-sdk-ohos`（24 MB，只有 `dartaotruntime`，**无任何构建标识**）形态本身不可比。构建必须预置 `--no-tree-shake-icons` |
| flutter 版本选取的**理由** | fvm 下常有多个版本，`3.47.9-ohos-dev` 的字典序比 `3.47.9-ohos-1.0.0` 大，但 dev 的 `repositoryUrl` 是 SSH 形式会炸依赖解析。选取须按「正式版 > 预发布 / HTTPS > SSH / `.fvmrc` 指定 > 其他」打分，并把候选清单与选中理由全部写进 evidence |

**Gate 1 = 空工程也能 `flutter build hap` 并装机冷启。** 这道闸门不过，不要往下走。

> **`Invalid SDK hash` 不要等它失败再重试**：S4 阶段默认就带 `--no-tree-shake-icons`。等失败再重试，每个项目白烧 20 秒 AOT，10 个项目就 3 分钟以上，还会污染指纹命中统计。

---

### 阶段 2 · 形态判定 —— `scripts/scan_project.mjs` + `scripts/triage_plugins.mjs`

先看清工程里有什么（`project-graph.json`，全流程唯一事实源），再判每个依赖怎么办。

```bash
node scripts/scan_project.mjs --project <工程目录> --out <...>/project-graph.json
node scripts/triage_plugins.mjs --graph <...>/project-graph.json --out <...>/triage.json
```

**判型是一条三级链，不是四选一。顺序很重要**——先排除"不用改的"，再找"别人改过的"，最后才自己写：

```
判定 A：有没有原生实现？（三处并查：pubspec platforms / android|ios 目录 / Dart 侧 MethodChannel·Pigeon·ffi）
  ├─ 都没有 ──► T1 纯 Dart · 不改包本身
  │             ⚠️ 但必须再查一件事：有 Platform.isAndroid / isIOS 裸分支吗？
  │                有 ──► 鸿蒙掉进 else，编译通过、行为错误（最隐蔽的一类）
  └─ 命中 ────► 判定 B：生态有没有已适配的鸿蒙版？（CPF 命名是 fluttertpc_<库名>）
                 ├─ 有 ──► T0 换源 · 零代码生成
                 └─ 无 ──► 判定 C：原生能力在鸿蒙有没有对应？
                            ├─ 有 ──► T2 生成桥接
                            └─ 无 ──► T3 显式降级
```

**T1 判得准，工作量砍一半。** 10K 行的工程往往直接依赖十几个、传递依赖几十个包，其中大多数是纯 Dart——把纯 Dart 包当插件改，是纯浪费且可能改坏。

**T1 的例外必须查**：纯 Dart 包的结论要写成「纯 Dart，已检查平台分支」，不能只写「纯 Dart」。`Platform.isAndroid` 裸分支在鸿蒙上静默走 `else`，比编译错误隐蔽一个量级。

**T0 的三种形态判别错，会"加了依赖但完全不生效"**：

| 形态 | 判据 | 处理 |
|---|---|---|
| 整合式联合插件 | **主包** `pubspec.yaml` 的 `flutter.plugin.platforms` 已含 `ohos` | 直接用，零改动 |
| 未整合式联合插件 | 有独立 `xxx_ohos` 包，**主包** `platforms` 无 ohos | 追加依赖 + **在主包 `platforms` 补两行** `ohos: default_package: xxx_ohos`，主包版本不动 |
| 非联合插件 | 主包自带 `android/` `ios/` 目录，无平台抽象层 | `dependency_overrides` 替换 |

> ⚠️ **判形态只能读主包的 `platforms`，绝不能读候选适配包的。** 候选包按定义就声明了 `ohos`，拿它当依据会让"整合式零改动"恒成立。后果不是编译失败，而是**加了依赖、运行时 `MissingPluginException`**——因为主包的 `platforms` 里根本没有 `ohos` 这一项，引擎不会去注册它。判别：打开**主包** `pubspec.yaml` 搜 `default_package`。
>
> ⚠️ **联邦主包自身没有 `android/` `ios/` 目录，不代表它没有原生能力。** 原生代码在子包（`<pkg>_android` / `<pkg>_ios`）。扫描 surface 时若只扫主包目录，会得到"没提取到系统 API"进而误判 T3「鸿蒙无此能力」——把一个完全可适配的插件判成不支持。判别：读 `platforms.<os>.default_package`，把子包目录一并纳入扫描。
>
> ⚠️ **适配包版本必须与主包对齐（minor 号）。** 主包升 minor 时可能新增平台抽象类，而适配包停在旧版就**编译通过、旧 API 全绿、只有新 API 在运行时炸**（`Bad state: The XxxAsyncPlatform instance must be set.`）。这是最难靠编译发现的一类。判别：比对主包与适配包的 minor 号，落后即告警并优先找同号版本，而不是无脑取"最新稳定版"。

> ⚠️ **`dependency_overrides` 陷阱**：工程内**没有**版本冲突时它**不生效**，pub 会静默用原包。此时必须改用 `pubspec_overrides.yaml`。现象是"改了配置但行为完全没变"，极易误判为桥接写错。判别：`flutter pub deps --style=compact` 看实际解析源。

**Gate 2 = 依赖树 100% 有结论，零"未判定"。** 「待定」不是结论，是没做完。

---

### 阶段 2′ · 脚手架 —— `scripts/patch_ohos.mjs`

```bash
node scripts/patch_ohos.mjs --project <工程目录> --plan <...>/migration-plan.json
```

关键点，每条都有源码级依据：

- **`ohos/` 目录优先用 `flutter create . --platforms ohos` 生成**，再打补丁。不要自造骨架——会与 SDK 版本漂移。
- **`compatibleSdkVersion` 从 SDK 元数据读**（新结构 `sdk-pkg.json`、旧结构 `ets/oh-uni-package.json`），跨候选根取最低 API，不试错。
- **`.har` 归集不要自己写**：`ohos_plugins_manager.dart` 里的 `checkOhosPluginsDependencies` / `addPluginsModules` / `addFlutterModuleAndPluginsOverrides` 已自动处理。脚本只**校验**三件事：`har/` 产物齐全且 debug/release 引擎未混用、`oh-package.json5` 的 `overrides` 无残留绝对路径、`build-profile.json5` 的 `modules` 无重复。
- **权限 `reason` 必须是 `$string:xxx_reason` 资源引用**，不是内联中文。
- **签名不自研**：交给 SDK 内置的 `ensureOhosSignedInfo`。脚本只做前置检查——AGC 已实名、`hdc` 能列设备、`~/.ohos/config` 存在且权限 0700。

> **纯命令行首次构建卡签名的判别**：`~/.ohos/config` 不存在。DevEco Studio 保存签名配置时才会创建它，而 `hap-sign-tool` **不能创建缺失的父目录**。只跑过 Flutter 的机器没有这个目录。
>
> **签名一致性校验不能用 keytool 比指纹**：`.p12` 里是自签名证书，`.cer` 是 AGC CA 签发的，签发者不同，指纹**永远不可能相等**。要比对 **SPKI 公钥**——同一对密钥派生出的两张证书，公钥必须一致。

---

### 阶段 3 · 桥接生成 —— `scripts/build_api_index.mjs` + `scripts/gen_bridge.mjs`

T2 插件才走这里。**先提取再映射，两步绝不能合并**：

```
3a 提取（纯静态分析，不交给模型）
   lib/**/*.dart → 通道名 + 方法清单（权威，逐字保留）
   android/src/main/**/*.kt|java → 调了哪些系统 API、参数怎么解、错误码怎么回
   AndroidManifest.xml / Info.plist → 权限声明
   ⇒ native-surface.json

3b 映射（本地 API 索引 + 中文语义桥）
   Android API 名 → 能力域 → 模块 → 符号签名
   ⇒ 每条带 confidence

3c 生成（模板保证确定性）
   ⇒ 插件 ohos/ 实现 + pubspec 补丁 + GeneratedPluginRegistrant
```

> **为什么必须先提取**：把提取和映射混在一起，模型会一边读代码一边猜 API，**猜错的地方没有任何记录**。先固化成 `native-surface.json`，映射就变成"对着一张清单逐条查索引"——每条结论可复核，漏掉一条也能被数出来。这是把开放式任务收敛成可计数任务的标准手法。

**能力映射查的是本地索引，不是联网文档**：鸿蒙 SDK 自带 4174 个 `.d.ts`，带 `@syscap` 31070 处、`@permission` 2136 处、`@since` 31620 处、`@useinstead` 3712 处、`@throws` 23350 处，全部可机器提取。

```bash
node scripts/build_api_index.mjs --sdk <SDK根> --out references/capability-map/api-index/
```

检索是三步收敛，**不是一次全库 grep**：① 能力域定位（`Camera.Core` / `MultiMedia.Vibrator`）→ ② 模块内检索符号 → ③ 签名核对（参数/返回/抛错）。

**三级降级，不许猜**：

| level | 条件 | 处理 | confidence |
|---|---|---|---|
| L1 精确 | 索引命中 + 语义表确认 | 生成可执行桥接 | `high` |
| L2 近似 | 命中但语义有差异 | 生成 + **代码内 `// TODO(bridge):` 标注差异点** | `medium` |
| L3 无映射 | 未命中 | **判 T3，不猜**。可诊断空实现 + 进缺口清单 | `none` |

> **L2 的标记必须写进代码，不能只写进报告**：真机验证看的是代码与行为，报告没人读。`// TODO(bridge)` 钉在生成位置，`device-verifier` 才能逐条验证，`build-fixer` 才能按标记回流。

**闪光灯是这个坑的标准样本**（记住它，能省一次真机返工）：

```
HarmonyOS FlashMode          Android CameraManager
  FLASH_MODE_CLOSE      = 0    TORCH_MODE_OFF = 0
  FLASH_MODE_OPEN       = 1    TORCH_MODE_ON  = 1
  FLASH_MODE_AUTO       = 2
  FLASH_MODE_ALWAYS_OPEN= 3
```

数值顺序碰巧一致，**语义不对等**：Android 的 `TORCH_MODE_ON` 是"手电筒常亮"，对应鸿蒙的 `FLASH_MODE_ALWAYS_OPEN = 3`，**不是** `FLASH_MODE_OPEN = 1`。按数值对齐生成，真机表现是"拍照时闪一下"而不是"一直亮"。**编译通过、类型对、运行不报错、行为错**——这类只有语义映射表能拦。

**ArkTS 桥接的真实契约**（逐字取自 embedding har 源码，详见 `references/arkts-bridge-contract.md`）：

| 契约点 | 正确 | 常见错误（会导致编译失败或运行崩） |
|---|---|---|
| 导入包名 | `@ohos/flutter_ohos` | ❌ `@hw/flutter-bridge` 该包**不存在** |
| 注册处理函数 | `setMethodCallHandler(this)` 传实例本身 | ❌ 传 `.bind(this)` 包装后的函数 |
| 方法签名 | `onMethodCall(call: MethodCall, result: MethodResult): void` | ❌ `handleMethodCall(...): Promise<any>` |
| 解绑 | `setMethodCallHandler(null)` | ❌ 忘记置 null |
| `getUniqueClassName()` | **必须等于** pubspec 的 `pluginClass` | ❌ 两者不一致，注册表找不到类 |
| 参数取值 | `call.argument(key)` **只接受 Map / 普通 Object** | 其他类型抛 `ClassCastException`（未文档化的崩溃源） |
| Ability 绑定 | `onAttachedToAbility` + `onDetachedFromAbility` **两个都要** | ❌ 只写 attach 不写 detach |
| 流式接口 | `EventChannel` + `StreamHandler{onListen,onCancel}` + `EventSink` | ❌ 用 `MethodChannel` → 收不到后续事件 |
| 平台目录 | `ohos/` | ❌ `harmony/` 已过时 |

**Gate 3 = 骨架 100% 合法 + 每条映射带 `confidence`。** 生成后强制 `ohpm install` + ArkTS 语法检查，语法错误在第 0 轮就暴露。

---

### 阶段 4 · 验证收敛 —— `build.mjs` + `parse_errors.mjs` + `verify_device.mjs`

分阶段构建，每阶段独立归一化报错：

```
S1 pub get → S2 hvigor sync → S3 hvigor assemble → S4 build hap
→ S5 签名 → S6 hdc install → S7 冷启动 → S8 运行时探针
```

**指纹 = sha1(stage | error_code | normalized_message | file_pattern)**，归一化要去绝对路径、行号、随机 hash、时间戳。命中指纹优先走声明式修复算子，只有语义问题才升级到模型诊断。

**两条必背的高频指纹**：

| 现象 | 真相 | 做法 |
|---|---|---|
| `IconTreeShakerException: Invalid SDK hash`（00308018） | 工具链缺陷，**不是项目的错** | **加 `--no-tree-shake-icons`**，禁止改项目代码规避，禁止降级 debug |
| `ohpm install failed`（00306053） | hvigor 生命周期钩子上下文异常，网络与仓库**通常都正常** | **先无条件重跑一次 ohpm**，再谈诊断。报错文案的 "Verify the Internet connection" 会把人带偏很久 |

**真机验证的四个观测手段（均已实测可用）**：

```bash
hdc install <hap>                          # 安装
hdc shell aa start -b <bundle> -a EntryAbility   # 冷启动
uitest dumpLayout                          # ★ 能穿透 Flutter 自绘层拿到语义控件树
hilog -x -T Flutter                        # 过滤日志
snapshot_display -f /data/local/tmp/x.jpeg # 截图
```

> `uitest dumpLayout` 能穿透 Flutter 自绘层这一点很关键：实测在一个 Flutter 鸿蒙应用上取到 `XComponent → root → View×4 → Header("Flutter Demo Home Page") / Text / Text / Button` 共 51 个语义节点。这让「按控件树遍历 + 与功能清单对齐」的自动探针路线成立。

**日志免疫检查**：抓 `hilog`，模式拦截 `MissingPluginException` / `ChannelError` / ArkTS `TypeError`·`ReferenceError` / `jscrash` / `AppFreeze`。**命中即该功能点判失败**，即使 UI 看起来正常。

**Gate 4 = 三个数字可被第三方重跑复现 + 人工修复数为 0。** 具体是：构建成功率、功能完备度、指纹复用率。固定 commit、固定 SDK 版本、固定签名材料，一条命令重跑全部基准项目。

---

## 三、什么时候不要把活揽过来

这个 Skill 的边界很清楚，越界会让用户拿到更差的答案：

| 用户诉求 | 该去哪 |
|---|---|
| 写一个 ArkTS 页面 / 改 ArkUI 布局 | `hmos-arkui-develop-skill` |
| 鸿蒙应用闪退、要看 cppcrash | `hmos-runtime-fix-skill` / `hmos-dfx-analyzer` |
| 设计稿转 ArkTS | `hmos-design-to-arkts` |
| Flutter 在 Android/iOS 上的常规问题 | 与本 Skill 无关 |
| 鸿蒙应用上架、分发、AGC 配置 | 与本 Skill 无关（签名仅覆盖构建所需的最小前置检查） |

**一个负向判据**：如果工程里没有 Flutter（没有 `pubspec.yaml`），本 Skill 不该被加载。

---

## 四、怎么用这个 Skill 的资产

```
SKILL.md                       ← 你在这里（流程与判据）
FILES.md                       ← 文件清单，大工程按需取，不要整读
references/
  env-matrix.md                ← Flutter-ohos × DevEco × SDK × API 支持矩阵
  ohos-project-anatomy.md      ← ohos/ 工程逐文件职责 + 必改点
  plugin-triage.md             ← 四型判定的可执行规则 + 误判反例
  arkts-bridge-contract.md     ← ArkTS 桥接真实契约（源码级，模板的依据）
  dependency-strategies.md     ← 联合插件三形态 + overrides 陷阱
  capability-map/              ← 能力映射 YAML + api-index/ 本地 API 索引
  pitfall-catalog.md           ← 真机踩坑：现象 / 复现 / 根因 / 判别 / 修法
  error-fingerprints.jsonl     ← 指纹 → 声明式修复算子
  criteria-sources.md          ← 每条判据的出处与独立核实方式
  verification-protocol.md     ← 真机验证协议
scripts/                       ← 确定性工具，全部 .mjs，零依赖
assets/templates/              ← ohos 工程骨架 / 桥接骨架 / Ability 变体
evals/evals.json               ← 官方事实标准的用例集
```

**取用纪律**：

- `references/` **按需 Grep，不要整读**——这些文件加起来远超一次对话的预算。
- **能用脚本做的绝不交给模型**。凡是有确定答案的判断（文件在不在、字段值对不对、通道名一致不一致），一律走 `scripts/`。
- **模板必须内联存在**，不能运行时去读外部文件再让模型解释——那等于把确定性交还给模型，也把自己的成败绑在别人的文件上。

---

## 五、三条不能破的纪律

**① 每条判据都要能追到一手证据。**
判据只接受四类来源：代码级契约（embedding har 源码、`ohos_plugins_manager.dart`、官方 `plugin/ohos.tmpl`）、工具链行为（实测命令与输出）、环境事实（`sdk-pkg.json`、`flutter.version.json`、`.d.ts` 元数据）、运行时行为（真机日志与控件树）。**"文档这么写"不算依据**——已实测至少 3 处流传较广的写法会直接导致编译失败。出处记在 `criteria-sources.md`。

**② 没有实测过的东西不许进知识库。**
`pitfall-catalog.md` 只收"在真机上亲自踩到并修好"的条目。报告里不许写"预计可行"、"理论上支持"。

**③ 不许拿"编译通过"当"迁移完成"。**
课题痛点原文就是"海量插件直接 MissingPluginException"和"编译通过、真机不可用"。所以最低承诺不是"能编译"，而是**把不可用的能力变成可诊断、可降级、可统计的缺口**——T3 的空实现要抛带能力名的 `UnimplementedError`，不是让它在运行时静默炸成 `MissingPluginException`。

---

## 附：常用命令

```bash
# 阶段 0 · 基准集（只在做验收评测时用，普通迁移可跳过）
node scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml
node scripts/benchmark_audit.mjs --project <已clone工程> --id <条目id>

# 收尾 · 一条命令跑完七阶段并归档（验收要的是"第三方能重跑"，不是"我们跑过一次"）
node scripts/run_pipeline.mjs --project <工程目录> --id <条目id> \
  --results benchmarks/results/<run-id> --manifest benchmarks/features/<id>.json \
  --flutter-bin <flutter bin 目录> --sdk-home <$TOOL_HOME/sdk>

# 阶段 1
node scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 阶段 2
node scripts/scan_project.mjs --project . --out .flutter-ohos/project-graph.json
node scripts/triage_plugins.mjs --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json

# 阶段 2′
node scripts/patch_ohos.mjs --project . --plan .flutter-ohos/migration-plan.json

# 阶段 3
node scripts/build_api_index.mjs --sdk "$DEVECO_SDK_HOME" --out references/capability-map/api-index/
node scripts/gen_bridge.mjs --surface .flutter-ohos/native-surface.json --triage .flutter-ohos/triage.json

# 阶段 4
node scripts/build.mjs --project . --stage all
node scripts/parse_errors.mjs --log .flutter-ohos/build-log/S4.log
node scripts/verify_device.mjs --project . --manifest .flutter-ohos/features.json

# 汇总
node scripts/eval_report.mjs --results benchmarks/results/<run-id>/
```