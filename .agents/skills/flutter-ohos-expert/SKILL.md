---
name: flutter-ohos-expert
description: "Flutter HarmonyOS（鸿蒙）应用与插件的开发和迁移专家。适用于从零创建鸿蒙 Flutter 项目、开发 Flutter 页面与业务功能、迭代已有鸿蒙 Flutter 应用、开发或适配插件、接入 ArkTS 平台通道，以及 HAP 构建、签名排错和真机验证。触发词包括 Flutter 鸿蒙开发、新建鸿蒙 Flutter 应用、flutter_ohos、build hap、ArkTS 桥接、MethodChannel 鸿蒙、MissingPluginException、compatibleSdkVersion 和 DEVECO_SDK_HOME。纯 ArkTS/ArkUI 应用以及 Flutter 的 Android/iOS 常规问题使用对应的工作流。签名和上架分发由 devecocli 执行。"
license: MIT
---

# 鸿蒙Flutter开发专家 SKILL

使用 Flutter 在 HarmonyOS 上开发应用和插件，并构建、调试与验证设备上的功能。先根据任务确定工程起点。

- **新建应用** · 检查环境后，用选定的鸿蒙版 Flutter 执行 `flutter create --platforms ohos my_app`。进入生成的工程，按需求实现 Flutter 页面、业务逻辑和测试，再构建 HAP 并在目标设备上验证。
- **迭代已有工程** · 阅读现有结构，按需求开发功能，使用只读扫描确认新增依赖的鸿蒙兼容性。已经存在的 `ohos/` 工程按需调整。
- **开发插件或迁移项目** · 先梳理现有能力和依赖，再按需接入 ArkTS 平台通道或补齐鸿蒙工程，逐项验证设备上的实际行为。

应用的 Dart 页面与业务代码按用户需求开发。下文的只读判定用于分析工程，脚手架与桥接脚本遵守各自的修改范围。

---

## 一、先看这条流水线（主干的唯一形态）

```
阶段 1 · 环境就绪        阶段 2 · 形态判定         阶段 2′ · 脚手架        阶段 3 · 桥接生成        阶段 4 · 验证收敛
doctor.mjs        →    scan_project.mjs      →   patch_ohos.mjs    →   gen_bridge.mjs     →   build → parse → fix
                       triage_plugins.mjs         apply_adapter_asset   （已实测资产优先）     →   verify_device
                                                  patch_enum_dep（枚举扩展补丁）             →   e2e_probe → eval
                                                  patch_arkts_api（ArkTS 接口缺口）
                                                  patch_adapter_pin（平台接口钉版）
                                                  platform-gate / platform-os-alias
                                                  desktop-window（确定性修复算子）
     │                        │                        │                      │                →   e2e_probe → eval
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

> **`$SKILL_DIR` 是什么**：本 Skill 可以装到任意智能体宿主的 skill 目录，运行时的当前目录通常是**目标工程**，不是 Skill 目录。下文所有脚本命令统一用 `$SKILL_DIR` 指代「本 `SKILL.md` 所在目录的绝对路径」：
>
> ```bash
> export SKILL_DIR="$(cd /path/to/flutter-ohos-expert && pwd)"
> node "$SKILL_DIR"/scripts/doctor.mjs --project .
> ```
>
> 宿主若提供 Skill 根目录变量，直接赋给 `SKILL_DIR` 即可。**不要**把 `scripts/` 当成相对目标工程的目录，也不要靠 `cd` 猜位置。
>
> 另：`run_pipeline.mjs` / `benchmark_audit.mjs` / `acceptance_scorecard.mjs` / `selftest_all.mjs` 是**仓库开发期**工具，依赖 `benchmarks/` 与 git 仓库根；只安装 Skill 包时不需要带它们。

> ⚠️ **宿主的每条命令可能是新 shell**：DevEco Code 等宿主的工具调用不保证保留上一条命令的 `export`。
> 只在第一条命令里 export，后续 `patch_ohos` 会重新选到另一套 Flutter SDK
> （实测：选中 fvm 3.50，但该 SDK 没有 `flutter.har`，`compatibleSdkVersion` 被降到 API 20）。
> 每条命令都要在**同一行内联**所需环境：
>
> ```bash
> PATH="$FLUTTER/bin:$PATH" OHOS_SDK_HOME="$TOOL_HOME/sdk" node "$SKILL_DIR"/scripts/patch_ohos.mjs --project .
> ```
>
> 或先写一个 `env.sh`，每条命令前 `source ./env.sh && node ...`。

### 阶段 1 · 环境就绪 —— `scripts/doctor.mjs`

**直接跑，不派子智能体。** 这是一次性线性探测，派 subagent 的上下文重建开销比任务本身还大。

```bash
node "$SKILL_DIR"/scripts/doctor.mjs --project <工程目录> --out <工程目录>/.flutter-ohos/doctor.json
```

九类检测项（架构 / 磁盘 / JDK / Flutter / DevEco / 工具链 / 环境变量 / 镜像源 / 设备），每项都带 `evidence` 原始证据。**另有 5 项 ★ 判据是本 Skill 独有**，常规环境脚本普遍不查：

| ★ 判据 | 为什么必须查 |
|---|---|
| SDK 路径的**实际命中层级** | 环境变量设了但不生效，是本课题最典型的"看不出原因"故障。必须报告 `flutter config` / `OHOS_HOME` / `OHOS_SDK_HOME` / PATH / 平台默认候选位置 五级里**哪一级真正生效**、哪些被覆盖；默认候选逐个核实"存在且含可用分量"，只有 system-image/licenses 的空壳会跳过 |
| `DEVECO_SDK_HOME` **层级正确性** | 正确值是 `$TOOL_HOME/sdk`，**不是** `.../sdk/default`。填深一层就报 `No Hmos SDK found`，而错的是路径不是配置项名 |
| 读 SDK 元数据取 `compatibleSdkVersion` | **这个字段不可猜**。实测三种猜法三种报错（`18 cannot be lower than 24` / `00303083` / 通过），只能读。新结构读 `sdk-pkg.json`，旧版（API 20 实测）读 `ets/oh-uni-package.json`，跨全部候选根取**最低** API 作为最低支持版本 |
| `Invalid SDK hash` 预判 | host `dart-sdk`（624 MB，带 `version`+`revision`）与 `dart-sdk-ohos`（24 MB，只有 `dartaotruntime`，**无任何构建标识**）形态本身不可比。构建必须预置 `--no-tree-shake-icons` |
| flutter 版本选取的**理由** | **优先使用 CPF-Flutter 来源**；fvm 下常有多个版本，`3.47.9-ohos-dev` 的字典序比 `3.47.9-ohos-1.0.0` 大，但 dev 的 `repositoryUrl` 是 SSH 形式会炸依赖解析。选取按「`.fvmrc` 显式 pin > CPF-Flutter 稳定版 > CPF-Flutter 预发布 > 其它 fork 稳定版 > 其它预发布 / HTTPS > SSH」打分，并把每个候选的 `sourcePriority`、`priorityReason` 与选中理由全部写进 evidence |

> **CPF-Flutter 当前 Windows 验证基线为 `3.44.9+ohos-1.0.0`（Dart 3.12.2）。** 解析器优先最高 CPF 稳定版；当前机器实际选中该版本。它已在 Windows 上通过
> `flutter create --platforms ohos`（含 `pub get`）、`analyze`、`test`、debug/release `build hap --no-codesign`；
> 构建使用本机 API 26 SDK；已在 HUAWEI Mate 60 Pro（HarmonyOS 7 / API 26）完成签名安装、force-stop 后冷启动，以及按钮计数 0→9 的交互验证。
>
> `3.50.0+ohos-0.0.1-pre` 只作为可探测候选，不是默认版本：Windows 最小工程构建会因
> CPF `flutter_packages` git checkout 的长路径问题失败。解析器按「CPF 稳定版 > CPF pre」
> 排序；工程 `.fvmrc` 的显式 pin 仍最高。若本机没有 CPF 版本，可降级到旧 fork，但 evidence
> 必须记录 `preferredRepository=null` 与降级理由。

**Gate 1 = 空工程也能 `flutter build hap` 并装机冷启。** 这道闸门不过，不要往下走。

> **`Invalid SDK hash` 不要等它失败再重试**：S4 阶段默认就带 `--no-tree-shake-icons`。等失败再重试，每个项目白烧 20 秒 AOT，10 个项目就 3 分钟以上，还会污染指纹命中统计。

> **Windows / macOS 上先跑一次 SDK 自愈（幂等）**：`doctor` 的 `env.flutter.ohos_artifacts` / `env.flutter.semantics_slider` 报红时，
> 执行 `node "$SKILL_DIR"/scripts/fix_flutter_sdk.mjs --project . --apply`。它只做三件事：补
> 按 engine 的 `dart:ui` 枚举决定是否补 `SemanticsRole.slider => _noCheckRequired`（3.44.9 无该成员时不得补；绝不能用 `_unimplemented`，debug 下会抛）、把 `3.50.0+ohos-*` 的
> `%252B` 改成 `%2B`、`flutter precache --ohos` 补齐缺失的 debug/release har（profile 可选，缺失只告警）；
> 改文件前备份到 `<sdk>/.flutter-ohos-backups/`。不加 `--apply` 只读检查，退出码 1 表示有红项。

---

### 阶段 2 · 形态判定 —— `scripts/scan_project.mjs` + `scripts/triage_plugins.mjs`

先看清工程里有什么（`project-graph.json`，全流程唯一事实源），再判每个依赖怎么办。

```bash
node "$SKILL_DIR"/scripts/scan_project.mjs --project <工程目录> --out <...>/project-graph.json
node "$SKILL_DIR"/scripts/triage_plugins.mjs --graph <...>/project-graph.json --out <...>/triage.json
node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程目录> --out <...>/adapter-audit.json
```

`audit_adapter_surface.mjs` 只读，回答一个 triage 回答不了的问题：**这个 `xxx_ohos` 到底覆盖了主包当前版本暴露的多少接口面？**
它按 platform_interface 的抽象类（含 `abstract base class XxxPlatform`）与 MethodChannel/BasicMessageChannel 名做证据比对，
输出 `interface-complete / channel-compatible / surface-gap / install-blocked / codec-type-mismatch /
dart-platform-guard / channel-method-drift / method-gap / method-hang / desktop-dependency-leak / plugin-context-misuse / system-api-required / unknown`。
`unknown` 不是通过；`method-hang`、`desktop-dependency-leak`、`plugin-context-misuse`、`system-api-required` 是**必然失败**
（分别表现为运行时永久挂起、编译期报错、NAPI 断言后空操作、第三方签名应用被系统拒绝）。
能力查询方法里 `catch { return false; }` 这类吞错码形状另出 `capability-swallow` **告警**（不改 verdict，但必须在报告里点名）。

**判型是一条三级链，不是四选一。顺序很重要**——先排除"不用改的"，再找"别人改过的"，最后才自己写：

```
判定 A：有没有原生实现？（三处并查：pubspec platforms / android|ios 目录 / Dart 侧 MethodChannel·Pigeon·ffi）
  ├─ 都没有 ──► T1 纯 Dart · 不改包本身
  │             ⚠️ 但必须再查一件事：有 Platform.isAndroid / isIOS 裸分支吗？
  │                有 ──► 鸿蒙掉进 else，编译通过、行为错误（最隐蔽的一类）
  └─ 命中 ────► 判定 B：生态有没有已适配的鸿蒙版？（CPF 命名是 fluttertpc_<库名>；
                 │        离线知识库之外，用阶段 3 前置的 search_ohos_adaptation.mjs
                 │        联网搜 pub.dev / atomgit / github，搜到必须问用户）
                 ├─ 有 ──► T0 换源 · 零代码生成
                 └─ 无 ──► 判定 C：原生能力在鸿蒙有没有对应？
                            ├─ 有 ──► T2 生成桥接
                            └─ 无 ──► T3 显式降级
```

**T1 判得准，工作量砍一半。** 10K 行的工程往往直接依赖十几个、传递依赖几十个包，其中大多数是纯 Dart——把纯 Dart 包当插件改，是纯浪费且可能改坏。

**T1 的例外必须查**：纯 Dart 包的结论要写成「纯 Dart，已检查平台分支」，不能只写「纯 Dart」。`Platform.isAndroid` 裸分支在鸿蒙上静默走 `else`，比编译错误隐蔽一个量级。

**纯 Dart ≠ 免适配**：`switch (Platform.operatingSystem)` 缺 `'ohos'` case 时，`default:` 常常直接 `throw UnsupportedError` —— 整包首帧就崩，而且没有任何插件/通道痕迹（`system_info2 4.2.0` 的 19 处 switch 全中，P-152）。判型要扫 hosted 包源码，不是只看 `pubspec.yaml` 有没有 `platforms`。

**纯 Dart 聚合包还要看传递依赖**：`flutter_cache_manager 3.5.0` 自身无原生目录、无通道，却依赖 `path_provider`（OHOS 无实现）—— `getSingleFile` 会**静默挂 30s 超时**而不是抛 `MissingPluginException`，补 `path_provider_ohos 2.2.1` 后立即成功（P-154）。判型必须沿依赖边 BFS 看传递依赖里有没有缺 ohos 的原生插件，不能只按包自身 `platforms` 判「免适配」。另一类是 `sqflite_common_ffi` 这种桌面 FFI 包：OHOS 加载 `libsqlite3.so` 必因 `ld-linux-aarch64.so.1` 失败，应改用原生 `sqflite_ohos`（P-153）。

**FFI / 预编译 core 型包另算一类**：`isar`、`super_clipboard`、`sqlite3`/`drift NativeDatabase` 不抛 `MissingPluginException`，而是 `Unsupported processor architecture "ohos_arm64"`（isar 的 core 只有 linux/macos/windows/android/ios 预编译变体，`download:true` 也救不了，P-155）、`do_dlsym failed: Symbol not found`（P-156）、`Failed to load dynamic library 'libsqlite3.so'`。**别指望系统自带 sqlite**：App 进程里 `libsqlite.z.so`/`libsqlite.so`/`libsqlite3.so`/`libsqlite.z.so.1` 四个 soname 全部 dlopen 失败（P-153 增补）。真机验收只 `catch (MissingPluginException)` 会把这四类当成通过——错误指纹表见 `references/verification-protocol.md` §31。
还有三种更隐蔽的形态：**hang 型**（`rive`/`rive_common` 在 OHOS 落到 `DynamicLibrary.process()`，`Font.initialize()` 的 Completer 永不完成，表现为 20s `Future not completed`，P-159）、**Pigeon 型**（`BasicMessageChannel` 缺 handler 抛 `PlatformException(channel-error, Unable to establish connection on channel.)`，不是 `MissingPluginException`，P-160）、**吞异常型**（插件 `catch (MissingPluginException)` 后 `print` 并返回 `false/null`，返回值看起来合法，P-161）。`false`/`null`/空列表永远不能单独作为 PASS 证据。lab36 再补三态：原生 `setXxx` 回显入参但回读不变（`sound_mode` 2in1，P-164）、delete 后 read 抛 `asset is not found` 违反 `null` 契约（`biometric_storage`，P-165）、适配 fork 存在但核心 Pigeon 全回 `UNSUPPORTED`（`smart_auth`，P-166）——**有 fork 不等于能力可用**，必须回读或拿到正向数据。

**还有两种「看起来通过」的假象**（lab33 实测）：① 联邦型抛 `Unsupported operation: <pkg> is unsupported on this platform`（platform interface 单例为空，缺 `_ohos` endorsement，P-157）；② noop 型 `configure()`/`setXxx()` 正常返回但源码里 `// Unsupported platform - ignore.`（`audio_session` 音频焦点静默失效，P-158）。**PASS 只给"副作用被观测到"**，没抛异常最多算「部分（API 可调用，功能未验证）」——对 `Future<void>` 型设置 API 必须先 grep 平台分支再下结论（§32）。补依赖后必须 **`flutter pub get` 再 build**，否则 `GeneratedPluginRegistrant.ets` 不会更新（实测直接 build registrant 里没有新插件）。

**T0 的三种形态判别错，会"加了依赖但完全不生效"**：

| 形态 | 判据 | 处理 |
|---|---|---|
| 整合式联合插件 | **主包** `pubspec.yaml` 的 `flutter.plugin.platforms` 已含 `ohos` | 直接用，零改动 |
| 未整合式联合插件 | 有独立 `xxx_ohos` 包，**主包** `platforms` 无 ohos | **宿主 pubspec 追加 `xxx_ohos` 依赖**，不改 pub-cache 里的主包 |
| 非联合插件 | 主包自带 `android/` `ios/` 目录，无平台抽象层 | 同样**追加适配包依赖**；主包 Dart 继续走默认 MethodChannel/平台接口 |

> ⚠️ **不要改 pub-cache 里的主包，也不要无脑 `dependency_overrides`。** HarmonyOS PC 实测
> （shared_preferences / battery_plus / device_info_plus / url_launcher / path_provider）：
> 宿主 `dependencies:` 直接加对应 `_ohos` 包后，生成的 `GeneratedPluginRegistrant.ets`
> 会按**适配包自己**的 `platforms.ohos` 逐条 import 并注册；主包 pubspec 不用动。
> 判别：`grep <adapter> ohos/entry/src/main/ets/plugins/GeneratedPluginRegistrant.ets`。
> 只有确认注册项没生成时，才去查适配包是否缺 `pluginClass`/`dartPluginClass`。

> ⚠️ **判形态只能读主包的 `platforms`，绝不能读候选适配包的。** 候选包按定义就声明了 `ohos`，拿它当依据会让"整合式零改动"恒成立。后果不是编译失败，而是**加了依赖、运行时 `MissingPluginException`**——因为主包的 `platforms` 里根本没有 `ohos` 这一项，引擎不会去注册它。判别：打开**主包** `pubspec.yaml` 搜 `default_package`。
>
> ⚠️ **联邦主包自身没有 `android/` `ios/` 目录，不代表它没有原生能力。** 原生代码在子包（`<pkg>_android` / `<pkg>_ios`）。扫描 surface 时若只扫主包目录，会得到"没提取到系统 API"进而误判 T3「鸿蒙无此能力」——把一个完全可适配的插件判成不支持。判别：读 `platforms.<os>.default_package`，把子包目录一并纳入扫描。
>
> ⚠️ **版本号不能证明接口覆盖，必须跑 `audit_adapter_surface.mjs`。** 真机对照：
> `shared_preferences 2.5.6 + shared_preferences_ohos 2.2.0` 旧 API 全绿、`SharedPreferencesAsync` 抛
> `Bad state: The SharedPreferencesAsyncPlatform instance must be set.`（适配包没有 Async 实现）；
> 而 `battery_plus 7.1.2 + battery_plus_ohos 0.0.3` 版本号差一个大版本、适配包 Dart 文件 0 字节，
> 却因注册同名 MethodChannel 而 `level=100 state=full` 全绿。**落后 → 审计，不是直接判死。**
>
> ⚠️ **安装期冲突要单独查，且先找同代适配包、再考虑降主包。** `device_info_plus_ohos 0.0.8`
> 把 `flutter_lints` 写进运行依赖，且接口包停在 `^7.0.0`；主包 `>=13.1.0` 要 `^8.1.0`。
> 表现是 `pub get` 直接 version solving failed，不是运行期缺面。`audit_adapter_surface.mjs`
> 会输出 `install-blocked` 和两侧约束原文。**优先换源**：同代的
> `device_info_plus_harmonyos 13.3.0` 声明 `device_info_plus ^13.3.0` + 接口包 `^8.1.0`，
> 宿主只改一行依赖，主包版本 / 业务代码 / dev 依赖全不动（`patch_ohos` 的
> `ADAPTER_TRACKS['same-generation']` 自动做这件事）。
>
> ⚠️ **一个工程里所有适配包必须同轨。** `vibration` 只有独立发版的 `vibration_harmonyos 0.0.x`，
> 而它硬依赖 `device_info_plus_harmonyos ^0.0.5` —— 只要工程里有 vibration，
> device_info 也必须降到兼容轨（主包钉 `13.0.0` + 适配包 `0.0.5`）；混用同代 13.3.0 会因
> 接口包 `8.1.0` 与 `<=8.0.0` 无交集再次求解失败。`resolveAdapterTrack()` 按 pubspec 里
> 实际出现的依赖决定整组轨道，并在 `warnings` 里说明降轨理由。

> ⚠️ **SIG 的 monorepo 不能只取主包目录。** `openharmony-sig/flutter_sqflite` 里
> `sqflite/pubspec.yaml` 用 `sqflite_ohos: {path: ../sqflite_ohos}` 指向同级的原生实现包，
> 只 sparse-checkout `sqflite/` 会 pub 解析失败（`could not find package sqflite_ohos`）。
> 正确写法：整仓克隆 + `dependency_overrides.sqflite: path: <repo>/sqflite`
> （`flutter_video_player` 等 SIG 仓库同构，P-138）。实测全绿：sqflite 9/9（事务回滚/批量/参数绑定/重开持久化）。

> ⚠️ **适配包声明 ohos ≠ Dart 入口走鸿蒙。** `file_picker_ohos 1.0.1` 的
> `if (dart.library.io) '.../windows/file_picker_windows.dart'` 在鸿蒙上为真（鸿蒙有 `dart:io`），
> 于是编进 Windows 实现并拉入 `win32 4.1.4`，Dart 3.14 下直接报
> `'UnmodifiableUint8ListView' isn't a type`。审计 `desktop-dependency-leak` 就是查这个；
> 修法是 fork 后 `_setPlatform()` 直接返回 IO 实现并删桌面依赖（P-99）。
>
> ⚠️ **通道同名、`implements:` 齐备，方法名仍可能换代。** `gal 3.0.1 + gal_ohos 1.0.0` 真机
> `MissingPluginException(No implementation found for method hasPermission on channel gal)`；
> 主包降到 `2.3.3`（`hasAccess/requestAccess`）即全绿。`channel-method-drift` 是 high 级失败（P-100）。
>
> ⚠️ **ArkTS `onMethodCall` 没有 `default: result.notImplemented()` 时，未接的方法不是报错而是挂死。**
> Dart `invokeMethod` future 永久 pending，探针只能等到自己的超时
> （`TIMEOUT after 20s`），极易误判成“权限弹窗没点”。审计把这种情形升为 `method-hang`（P-101）。
>
> ⚠️ **`getContext(this)` 不是“拿到应用 Context”。** ArkTS 插件类里 `this` 是 FlutterPlugin 实例，
> 交给 NAPI 会直接断言 `valueType == napi_object ... Wrong argument[0] type. Object expected`，
> Dart 侧表现为 `PlatformException(-9, value returns null)` 或方法永久挂起。正确写法：
> `implements AbilityAware` + `onAttachedToAbility()` 保存 binding，再用
> `binding.getAbility().context`；**`getContext(ability)` 同样会断言**。审计 verdict `plugin-context-misuse`（P-103）。
>
> ⚠️ **声明了 `abilityPluginBinding` 却没有 `onAttachedToAbility()`，binding 恒为 null。**
> 编译、注册都正常，运行期依赖它的调用全是空操作。`screen_brightness_ohos 2.1.4` 即此形状（P-103）。
>
> ⚠️ **两个 EventChannel 不能共用同一个 stream handler**：system 流会永远 0 事件且不报错（P-104）。
> **亮度/音量类 set→reset 必须断言读回值**：只等 Future 完成会把“没回系统值”判成绿（P-105）。
> **能力布尔值必须配一次真实操作**：无马达 PC 上 `hasVibrator()=true`，`vibrate()` 才报 `201` / `14600101`（P-106）。
>
> ⚠️ **HAR 的 `requestPermissions` 不会合并进 HAP。** 插件自己调
> `requestPermissionsFromUser(['ohos.permission.READ_IMAGEVIDEO'])`、HAP 没声明时，系统**不弹窗**，
> hilog 只有 `[IsPermissionRequestedInHap]Can not find permission`；补声明后
> `hdc install` 又报 `9568289 ... grant request permissions failed`（该权限要签名 ACL）。
> 优先改用免权限的 `PhotoViewPicker` / 安全控件（P-102）。
>
> ⚠️ **`dependency_overrides` 陷阱**：工程内**没有**版本冲突时它**不生效**，pub 会静默用原包。此时必须改用 `pubspec_overrides.yaml`。现象是"改了配置但行为完全没变"，极易误判为桥接写错。判别：`flutter pub deps --style=compact` 看实际解析源。

**Gate 2 = 依赖树 100% 有结论，零"未判定"。** 「待定」不是结论，是没做完。

---

### 阶段 2′ · 脚手架 —— `scripts/patch_ohos.mjs`

```bash
node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <工程目录> --plan <...>/migration-plan.json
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

### 阶段 3 前置 · 社区适配优先 —— `scripts/search_ohos_adaptation.mjs` + `scripts/apply_community_override.mjs`

**插件适配时，先搜社区有没有现成的鸿蒙适配版，再决定要不要自己写桥接。** 这是判定 B「生态有没有已适配的鸿蒙版」的联网执行器：triage 的离线知识库只认识已入库的 CPF 包，新插件/未入库的适配版靠这一步发现。

> ★ **「优先」= 先搜、先推荐，不是强制。选择权始终在操作人员手里。**
> 搜到适配版**必须先询问操作人员**「是否直接使用社区已适配的插件」，拿到明确答复后才能动：
> - 选「是」→ git 换源（`--confirmed yes` 或 decision-file 记录 `choice=yes`）；
> - 选「否」→ **完全合法的路径**：走本 skill 的 gen_bridge 编码适配，`--decline` 记录决定。
>   不许把「否」当成失败或反复劝说——操作人员可能就是要自己控制实现。
> - **没问、或没拿到答复 → 一律不许换源**。脚本层面无确认只出计划（`confirmationRequired=true`），
>   这是硬闸门，不是提示。
>
> **给执行智能体的禁令**：❌ 不许替操作人员回答这个问题；❌ 不许把脚本的 `recommended`
> 当成已确认；❌ 不许跳过询问直接 `--confirmed yes`。询问要把候选清单（名称/来源/核实证据）
> 原样给操作人员看，让他在知情的前提下选。

```
检索（只读，不改任何文件）
  ① pub.dev      主包最新版是否已自带 platforms.ohos + <name>_ohos 等社区实现包
  ② atomgit.com  优先 cpf-flutter / oh-flutter 两个组织（组织仓库列表免 token），再其它
  ③ github.com   兜底（未认证搜索限速 10 次/分，失败标 degraded 不伪造）
        │
        ▼
  每个候选必须核实 pubspec 的 platforms.ohos.pluginClass（N1：名字像 ≠ 适配）
        │
        ├─ 有已核实候选 ──► **必须问用户**：「是否直接使用社区已适配的插件（git 换源）？」
        │                     ├─ 是 ──► apply_community_override.mjs 以 git 依赖换源
        │                     └─ 否 ──► 走下面的 gen_bridge 编码适配（--decline 记录决定）
        └─ 无候选 ─────────► 直接走 gen_bridge 编码适配
```

```bash
# 检索（--from-triage 自动取 T2/T3/未判定包；--offline 跳过网络）
node "$SKILL_DIR"/scripts/search_ohos_adaptation.mjs --from-triage .flutter-ohos/triage.json --out .flutter-ohos/

# 用户确认后换源（无 --confirmed yes / --decision-file 时只出计划不落盘）
node "$SKILL_DIR"/scripts/apply_community_override.mjs --project . --confirmed yes --verify-remote

# 用户选「否」：记录决定，指回编码适配
node "$SKILL_DIR"/scripts/apply_community_override.mjs --project . --decline
```

**换源脚本的硬约束**（每条都有实测依据）：

- **无确认不落盘**：必须 `--confirmed yes` 或 decision-file 记录 `choice=yes`，否则只输出 would-apply 计划。换源永远有用户确认 + 可回滚证据，不出现"脚本顺手换了依赖、没人知道换成什么"。
- **只改 `pubspec.yaml` 的 `dependency_overrides`**，不碰业务 Dart；落盘前备份原 pubspec 到 `.flutter-ohos/backups/`，输出含回滚命令与 provenance 记账。
- **git 地址必须 HTTPS**（SSH 炸 flutter_tools 依赖解析）；**ref 优先 40 位 commit SHA**（检索时 `git ls-remote` 实测），只有分支引用时显式告警"不可复现"。
- **未核实候选拒绝换源**（verified=false 一律挡下）；pub.dev hosted 包无 git 地址，排序时同核实状态下**可 git 换源的候选优先**，保证推荐默认可直接换源。
- **幂等**：同 (url, ref) 重跑逐字不变；内容不同才原地整块更新，不产生重复键。

> ⚠️ **换源 ≠ 生效**：联合插件只加 override 可能不注册（见阶段 2 三形态）。脚本输出的 `followUp` 三条必须执行：`flutter pub deps --style=compact` 确认实际解析源是 git；未整合式联合插件还要在主包 `platforms` 补 `ohos: default_package`；真机逐 API 验证（社区包同样可能缺方法，P-30）。

---

### 阶段 3 · 已实测适配资产 —— `scripts/apply_adapter_asset.mjs`

T0 如果已经有**跑通过的真机实现**，不要重新生成桥接，直接装资产：

```bash
node "$SKILL_DIR"/scripts/apply_adapter_asset.mjs --project <工程目录> --write
```

- 资产在 `assets/adapters/<包>/<版本>/`，manifest 锁定每个文件的 sha256 与验证设备；版本或哈希不符直接拒绝。
- 只写工程依赖副本的插件 `ohos/` 与 pubspec，**不写 pub-cache**；写盘路径进 provenance，供 `manualEdits` 归因。
- `run_pipeline` 的顺序是 `patch → adapters → enum-dep → arkts-api → adapter-pin → platform-gate → platform-os-alias → desktop-window → sdk-drift-l10n → sdk-drift-material → build`。顺序颠倒时各阶段仍返回 0，但产物里没有资产实现——所以用 P10 结构断言拦住。每个修复算子都是**确定性改写、有负向单测**，只在命中既定形态时落盘：
  - `patch_enum_dep.mjs`：`material_ui`/`cupertino_ui` 这类 `TargetPlatform` 穷尽 switch fork 出 ohos 分支，否则 build 的 kernel_snapshot 必报 `not exhaustively matched 'TargetPlatform.ohos'`；只写 `.flutter-ohos/forks` 与 `pubspec_overrides.yaml`。
  - `patch_platform_gate.mjs`：`!(Platform.isWindows || ...) { exit(...) }` 整机门禁补 `|| Platform.isOhos`，否则 OHOS 上 `runApp` 永不执行而进程仍存活。
  - `patch_platform_os_alias.mjs`：`Platform.operatingSystem` 白名单补 `ohos`，否则 `Unsupported operating system` 让页面 provider 进 error。
  - `patch_arkts_api.mjs`：插件 ArkTS 实现落后于 `@ohos` 接口声明时补齐缺失成员（以 SDK `d.ts` 声明为准做差集，只在有登记实现体时补；实测 `just_audio_harmonyos 0.0.1` 缺 API 26 `MediaSource.getID`）。
  - `patch_adapter_pin.mjs`：适配包的 caret 下界不承诺 minor 兼容时钉住平台接口版本（实测 `record_platform_interface` 1.6.0 下 `RecordLinux` 缺 `startStream`，钉 1.2.0 后编过）；只写 `pubspec_overrides.yaml`，不覆盖他人 path/git 块。
  - `patch_l10n_synthetic.mjs`：Flutter 3.29+ 不再生成合成包 `flutter_gen`，把
    `import/export 'package:flutter_gen/gen_l10n/X.dart'` 改到 `package:<pubspec.name>/l10n/X.dart`；
    目标目录没有生成文件时**拒绝 apply**（先跑 `flutter gen-l10n`）。
  - `patch_material_api_rename.mjs`：Material 改名（`BottomAppBarTheme` → `BottomAppBarThemeData`）
    只改构造调用、不动类型注解；规则表每条带 `since`。实测 `l3_gallery`：88 文件 89 处 + 2 文件 3 处，
    `dart analyze lib` 由 393 error 归零。
  - `patch_abi_mapping.mjs`：`AbiSpecificInteger` 缺 `ohos_arm64` 映射时补一行（fork 必须带平台目录，
    否则 Android 插件类校验失败）。
  无受害者时各算子都 ok=true，不改任何字节。

---

### 阶段 3 · 桥接生成 —— `scripts/build_api_index.mjs` + `scripts/gen_bridge.mjs`

T2 插件才走这里（且社区适配检索无候选、或用户明确选「不用社区版」）。**先提取再映射，两步绝不能合并**：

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
node "$SKILL_DIR"/scripts/build_api_index.mjs --sdk <SDK根> --out references/capability-map/api-index/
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

**三条协议的鸿蒙载体完全不同，套错模板 = 编译通过、真机不可用**。这是本 Skill 最容易出错的一处，必须按 Dart 侧实际用的协议分流：

| 协议 | Dart 侧特征 | 鸿蒙载体 | pubspec 关键字段 | 产物 |
|---|---|---|---|---|
| MethodChannel / EventChannel | `MethodChannel('x')` / `EventChannel('x')` | ArkTS 类（`pluginClass`） | `pluginClass` | `.har` |
| Pigeon | 通道名 `dev.flutter.pigeon.<pkg>.<Cls>.<method>` | ArkTS 类 + **每方法一条 `BasicMessageChannel`** | `pluginClass` | `.har` |
| **FFI** | `DynamicLibrary.open('libx.so')` + `ffi.Pointer` | **C/C++ 原生库（CMake）**，无 ArkTS | **`ffiPlugin: true`** | **`.so`** |

四条硬约束，每条都对应一类真实失败：

- **`ffiPlugin` 与 `pluginClass` 互斥。** 官方模板把它们放在两个不同的 handlebars 分支里。同时写 → `hasMethodChannel()` 与 `hasFfi()` 都为真 → 未定义行为。FFI 包的 pubspec 里**不能有** `pluginClass` / `package`。
- **FFI 不进 `GeneratedPluginRegistrant`。** 注册表只收 `hasMethodChannel()` 为真的插件。给 FFI 包生成 ArkTS 类 = 生成一段永远不会被实例化的死代码，还会让人误以为桥接已经做好了。
- **`externalNativeOptions.path` 相对于 `ohos/`。** 所以 `CMakeLists.txt` 在**包根 `src/`**，不是 `ohos/src/`。写错位置报"找不到 CMakeLists"。
- **FFI 的 `ohos/oh-package.json5` 没有 `main` 字段**，但 `ohos/src/main/cpp/index.d.ets` **必须存在（0 字节也要有）**。少这个空文件，hvigor 直接报错。

**Pigeon 的线格式不能凭直觉写**（Dart 侧 `_extractReplyValueOrThrow` 的逐字行为）：

```
replyList == null        → PlatformException(code: "channel-error")   错误信息全丢
replyList.length > 1     → PlatformException(replyList[0], [1], [2]) 按三元素解
否则                     → 取 replyList[0] 作为返回值
```

所以**成功必须回单元素数组 `[value]`，失败必须回三元素 `[code, message, details]`**，回裸值在 Dart 侧是解包失败。且 `onMessage` 里未捕获的异常**不会**自动变成 `PlatformException`——引擎只会 `Log.e` 后回空 reply，最终表现为 `channel-error`。必须自己 try/catch 转成三元素数组，并保证 `reply` **恰好被调用一次**（漏调 = Future 永远 pending，不是抛异常而是卡死）。

> ⚠️ **Pigeon v24+ 的通道名可能带运行时插值后缀** `'...$pigeonVar_messageChannelSuffix'`。这个值由宿主 `new Api(messageChannelSuffix: x)` **运行时**决定，静态不可知。生成器按默认空后缀注册，并在产物里留下 ⚠ 告警——若宿主传了非空 suffix，鸿蒙侧必须同步改名，否则 Dart 侧 Future 永远 pending 且零报错。

**Gate 3 = 骨架 100% 合法 + 每条映射带 `confidence`。** 生成后强制 `ohpm install` + ArkTS 语法检查，语法错误在第 0 轮就暴露。

> ⚠️ **语法检查查不出"漏 import"**。DevEco 内置 TS parser 的 `parseDiagnostics` 只做语法层：
> `implements FlutterPlugin, AbilityAware` 里用到 `AbilityPluginBinding` 却没 import，语法完全合法，
> 要到 `hvigorw assembleHap` 做类型解析才报 TS2304。所以生成器另有一组**导入双向一致性**断言：
> ① 正文用到的 har 类型必须都 import 了；② import 的名字必须在正文真的用到（多余 → unused 告警，CI 常当错误）。

---

### 阶段 4 · 验证收敛 —— `build.mjs` + `parse_errors.mjs` + `verify_device.mjs`

分阶段构建，每阶段独立归一化报错：

```
S1 pub get → S2 hvigor sync → S3 hvigor assemble → S4 build hap
→ S5 签名 → S6 hdc install → S7 冷启动 → S8 运行时探针
```

**指纹 = sha1(stage | error_code | normalized_message | file_pattern)**，归一化要去绝对路径、行号、随机 hash、时间戳。命中指纹优先走声明式修复算子，只有语义问题才升级到模型诊断。

> **macOS 两个硬边界（2026-11-30 实测）**：
> ① `signingConfigs` 为空时 S4 会打开浏览器等 AGC 登录，进程不退出。`build.mjs` / `e2e_probe`
> 命中 `Auto-signing: AGC login required` 后在 3–6 秒内中止；只验证编译用
> `--no-codesign`（unsigned HAP 在模拟器可安装，但 `verify_device` V2b 会如实失败）。
> ② `3.50.0+ohos-1.0.0 / 1.3.2 / 1.3.3` 的 arm64 宿主 `gen_snapshot` 实际是 x86_64，
> release 会产出 x86-64 `libapp.so`，arm64 设备启动即崩。S4 后置检查 `arm64-v8a/app.so`
> 必须是 aarch64（B43/B46）；要跑功能断言改用 **debug**（JIT 不受此影响）。

#### UI 可观测性：先判断“看哪棵树”（P-283 实测）

Flutter 在鸿蒙上有三棵树，可见条件完全不同，选错后端会得到“0 字节/无设备”这类误导性结论：

| 树 | 看到的前提 | 取法 |
|---|---|---|
| Widget/Element | 进程内随时可读 | 应用内探针遍历 `WidgetsBinding.instance.rootElement` |
| Render | 进程内可读；可视化需 VM Service | `debugDumpRenderTree()` / `flutter run` |
| Semantics（无障碍） | **必须有人请求语义**：系统无障碍服务，或代码 `SemanticsBinding.instance.ensureSemantics()` | `pipelineOwner.semanticsOwner.rootSemanticsNode` / `debugDumpSemanticsTree()` |

因此：`uitest dumpLayout` 对 Flutter 窗口返回 0 字节时，先确认语义是否被启用——日志里
`ohos_semantics_bridge FillNodes` 后跟 `FindAccessibilityNodeInfosByIdFromProvider failed: -10002`
就是“桥在、语义树是空的”。这也是 `flutter test -d` 在本机拿不到 VM Service 之外的另一条硬限制。

后端选择顺序：`probeBackend: uitest`（语义可用时最省事）→ 应用内探针（Element 树，release 可跑）→
截图基线（只验证“非白屏 + 页面切换”，不验证文字）。切后端必须换功能清单的断言语义，不能混用。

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

**每轮测试结束立刻关应用（硬性）**：

```bash
hdc -t <target> shell aa force-stop <bundle>     # 每轮深链/探针跑完即执行
kill <自己启动的 hilog 采集进程 pid>              # 只回收自己拉起的采集进程，别 pkill 系统 hilog
hdc -t <target> shell "pidof <bundle>"           # 收尾核对：无输出才算关干净
```

理由不是洁癖：留在前台的应用会继续占用相机/麦克风、盖住下一次测试要点的目标窗口、把上一轮的
`PROBE` 日志混进下一轮 hilog（表现为「这一轮怎么又失败了」）。探针脚本要把 `force-stop` 写成
`finally`，失败路径也必须执行；日志采集进程同样在退出时回收。验证方式是收尾跑一次
`hdc shell "pidof <bundle>"`，必须为空。

**日志免疫检查**：抓 `hilog`，模式拦截 `MissingPluginException` / `ChannelError` / ArkTS `TypeError`·`ReferenceError` / `jscrash` / `AppFreeze`。**命中即该功能点判失败**，即使 UI 看起来正常。

**T1 纯 Dart 图形/截图类包**：无通道、无 hilog 报错也不等于"能用"——至少要有一帧真实光栅化并读回像素（`Picture.toImage` + `rawRgba`）。尺寸断言按 `devicePixelRatio` 与库语义换算（如 lottie `endFrame = op - 0.01`、`capture()` 默认 dpr），否则会把正确实现判成失败（P-134；模板见 `references/verification-protocol.md` §24）。

**T1 剪贴板类包**：`Clipboard.getData` 在 OHOS 上未授权时返回 `null` 而**不抛异常**（engine `PlatformPlugin.getClipboardData` 走 `INVALID_REQ → success(null)`），因此"读回 null"必须先直打 `SystemChannels.platform` 对照归因，不能记成"剪贴板为空/不支持"；读权限 `READ_PASTEBOARD` 属 system_basic+user_grant，声明即安装 9568289（P-135）。同一包里 `files/image` 会显式抛 `MissingPluginException`，`writeImage` 却是静默 no-op——每个 API 单独记三态（P-136）。模板见 `references/verification-protocol.md` §25。

**T1 下载类包（flutter_downloader）**：`savedDir` 契约是「绝对路径」，但 `flutter_downloader_ohos 1.12.0` 会无条件弹系统保存选择器再把绝对 `savedDir` 当相对目录拼进去，产物落到 `<Downloads>/<bundle>//data/storage/...` —— 回调 `COMPLETE` 但 Dart 侧文件不存在（P-148）；`cancel()` 的 CANCELED 会被尾部 `progress` 覆盖回 RUNNING（P-149）；`showNotification:false` 直接报错误码 8、`headers` 原版丢弃（P-150）。真机探针要打主机本地服务时**别用 `127.0.0.1` + `hdc rport`**（应用侧连不上），用主机 LAN IP（P-151）。模板见 `references/verification-protocol.md` §28。
 
**T1 纯 Dart 批量探针（六个包一趟构建）**：`import` 成功不算通过 —— 每个包都要真算一遍并断言值（`crypto` 比对 `sha256('abc')` 标准值、`excel` 存回来读、`encrypt` 加解密往返），静态字段通过不等于动态 API 可用（`system_info2` 的 `getTotalPhysicalMemory/getTotalStorage` 要逐个 probe）。平台映射后的数值要标可信度：OHOS 沙箱里 `stat -f` 的 `freeStorage == totalStorage`，只能断言「能读出来」。模板见 `references/verification-protocol.md` §29。

**T1 通知类包**：`requestPermissions()` 是「拉系统框并等用户点」，没人点就 40s 不返回、点了拒绝还会**粘滞**此后 5–7ms 直接 reject（卸载重装才重新弹）；自动化点按钮必须精确匹配 `允许`（`不允许` 含子串，会点成拒绝）。`show()` 返回成功不等于通知真的出现——要 `uitest` 拉下通知中心 dumpLayout 读到 title 才算数。`cancel(id)` 抛 `ClassCastException` 多半是 Dart 侧传了裸标量而原生 `call.argument('id')` 按 map 读（P-139/P-140，模板见 `references/verification-protocol.md` §26–§27）。

**Gate 4 = 三个数字可被第三方重跑复现 + 人工修复数为 0。** 具体是：构建成功率、功能完备度、指纹复用率。固定 commit、固定 SDK 版本、固定签名材料，一条命令重跑全部基准项目。

报告功能断言时，按 `eval-report.json` 的 `capabilityOutcomes.assertions` 逐项列出断言结果、实际执行的功能和 T3 降级表现。功能清单用 `capability.name` 标记原能力，`mode` 取 `original` 或 `degraded`，`behavior` 写明要校验的回调值、界面行为或降级提示。只有 `counts.original` 计入原能力可用。缺少声明或执行证据时保留未确认状态，禁止用 PASS 总数代替原能力可用数。

报"人工修复"时必须分开三种状态：**测了 0 处**（`manualEdits=0`）、**没测**（`null`，不得按 0 计入）、**归档补读**（项目改判后本轮 eval 被 skip，同项目最新一次 `eval-report.json` 仍有数值）。`acceptance_scorecard.mjs` 用 `manualEdits.measuredProjects/unmeasured` 与 `manualEditsAudit` 两栏承载，报数时不许把它们合成一个总和。

---

## 三、什么时候不要把活揽过来

这个 Skill 的边界很清楚，越界会让用户拿到更差的答案：

| 用户诉求 | 该去哪 |
|---|---|
| 写一个 ArkTS 页面 / 改 ArkUI 布局 | `hmos-arkui-develop-skill` |
| 鸿蒙应用闪退、要看 cppcrash | `hmos-runtime-fix-skill` / `hmos-dfx-analyzer` |
| 设计稿转 ArkTS | `hmos-design-to-arkts` |
| Flutter 在 Android/iOS 上的常规问题 | 与本 Skill 无关 |
| 鸿蒙应用上架、分发、AGC 配置 | **委托 `devecocli`**，本 Skill 不做也不重实现；它没装则 Skill 自动补装（见第三节末） |

在已有工程中，以 `pubspec.yaml` 的 Flutter 声明确认工程类型。用户明确要求新建鸿蒙 Flutter 工程时，可在空工作目录先检查环境并创建项目，再对生成的工程执行扫描、构建与验证。

### 上架分发的口径：委托 `devecocli`，不自己实现

签名与分发**是 `devecocli` 已有的能力**，本 Skill 只负责把工程交到它手上，不自研签名链路、不重写打包规则、不复制 AGC 逻辑。重复实现等于把"官方工具链随版本演进"这件本来免费的事变成自己的维护负担，而且必然漂移。

```bash
# ① 生成签名材料并写入工程配置（AGC 已实名 + 已登录的前提下）
devecocli auth status                      # 确认已登录、团队正确
devecocli signature generate --team-id <team-id>   # 材料写入 build-profile.json5
devecocli signature generate --force               # 覆盖已有本地材料

# ② 出包（release 走 buildModeSet，具体值读 build-profile.json5）
devecocli build --product default --build-mode release

# ③ 装机 / 跑起来 / 看日志（真机验证用）
devecocli run
devecocli device list
devecocli log
```

本 Skill 在这一段**只做三件事**，都不替代 `devecocli`：

1. **前置检查**：AGC 已实名、`devecocli auth status` 已登录、`hdc` 能列设备、`~/.ohos/config` 存在且权限 0700。缺哪项就如实报哪项，不去"绕过"。
2. **失败归因**：`signature generate` 失败时区分是「未登录 / 团队不对 / 实名未过 / 工程 build-profile 结构不合法」，把结论交回对应阶段，而不是让操作人员对着 hvigor 日志猜。
3. **`devecocli` 本身的可用性**：它没装就自动补上（下一节）。

#### `devecocli` 缺失时自动安装

**`devecocli` 不是 DevEco Studio 的附带物。** 它是独立 npm 包 `@deveco/deveco-cli`，只装过 IDE 的机器上没有它。所以"装了这个 Skill 却卡在签名"是很自然的事——现在由 Skill 自己兜住，开发者不需要先读文档再装工具。

```bash
node "$SKILL_DIR"/scripts/doctor.mjs --project .              # 体检：会报 devecocli 在不在、好不好意思自动装
node "$SKILL_DIR"/scripts/doctor.mjs --project . --fix        # 缺了就装，装完复验
```

**三条硬规则，写进代码也写进断言（D7–D11）：**

| 规则 | 为什么 |
|---|---|
| **探测只读** | `detect()` 不装、不改、不写任何东西。你可能只是在体检别人的机器，顺手给人装个全局包是越界。 |
| **安装显式** | 只有 `--fix` 或用户明确要求才执行 `install()`。报出一个 `warn` 和替人做决定是两件事。 |
| **绝不 sudo** | 全局目录不可写就**放弃安装并说明原因**，不升级权限。root 所有的全局包会让之后普通用户的 `devecocli update` 失败——"装好了但更新不了"比没装更难排查。此时给出的是 `npm config set prefix` 改到用户可写位置的路径。 |

两个容易踩的实现细节，也都有断言锁着：

- **版本读 `package.json`，不跑 `--version`。** 实测 `devecocli --version` 固定耗时 **4.8s**（CPU 仅 12%——启动就在等网络），而读文件是 **14ms**。体检路径上每次都付这 4.8s，还会多一个"离线时超时被误判成没装"的失败模式。
- **缺了 `devecocli` 不阻塞 Gate 1。** 该项 `critical: false`：`build hap` 靠 `hvigorw` 就够，签名/装机/分发才需要 devecocli。设成阻塞项会拦住只想把构建跑通的人。
- **装完必须复验。** `npm i -g` 退出码 0 不等于 `devecocli` 可用（可能装到了不在 PATH 的前缀）。`fixSummary` 区分 `applied`（命令成功）与 `verified`（复验通过），**只有 verified 才算修好**。

> ⚠️ **签名一致性校验不能用 keytool 比指纹**：`.p12` 里是自签名证书，`.cer` 是 AGC CA 签发的，签发者不同，指纹**永远不可能相等**。要比对 **SPKI 公钥**——同一对密钥派生出的两张证书，公钥必须一致。
>
> ⚠️ **纯命令行首次构建卡签名的判别**：`~/.ohos/config` 不存在。DevEco Studio 保存签名配置时才会创建它，而 `hap-sign-tool` **不能创建缺失的父目录**。只跑过 Flutter 的机器没有这个目录。这类情况交由 `devecocli signature generate` 处理，不要自己拼 `hap-sign-tool` 参数。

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
assets/templates/              ✓ 35 个静态基线（api26/api20/plugin-bridge/ability）；运行时模板内联在 scripts/，本目录不参与生成
assets/adapters/               ✓ 已实测插件实现（包名/版本/sha256 锁定，apply_adapter_asset 安装）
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
node "$SKILL_DIR"/scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml
node "$SKILL_DIR"/scripts/benchmark_audit.mjs --project <已clone工程> --id <条目id>

# 收尾 · 一条命令跑完全部阶段并归档（验收要的是"第三方能重跑"，不是"我们跑过一次"）
node "$SKILL_DIR"/scripts/run_pipeline.mjs --project <工程目录> --id <条目id> \
  --results benchmarks/results/<run-id> --manifest benchmarks/features/<id>.json \
  --flutter-bin <flutter bin 目录> --sdk-home <$TOOL_HOME/sdk> --device ohos-local

# ★ --device 必须传 `flutter devices` 的名字（如 ohos-local），不是 hdc 的 `ip:port`。
#   hdc target 与 Flutter 设备发现是两套命名空间；传错时 build/verify 仍全绿，
#   但 e2e 会秒失败 "No supported devices found"（P-191）。

# ★ 工程目录不要放 /tmp。HarmonyOS PC 的 /tmp（hmfs）不支持 flock，
#   flutter_tools 的 SwiftPM 锁会每 50ms 重试且**永不超时** → pub get / build hap 无输出挂起。
#   结果目录放 /tmp 没问题（只写文件不加锁）。doctor 的 env.project.lock 与 build 的 S0
#   会在 1 秒内拦下并提示换卷，不必等到超时（P-214）。

# 分段集成测试（先便宜后贵；--offline 让社区检索不联网）
node "$SKILL_DIR"/scripts/run_pipeline.mjs --project <工程> --id <id> --results /tmp/itest \
  --only doctor,scan --keep-going
node "$SKILL_DIR"/scripts/run_pipeline.mjs ... --only doctor,scan,triage,community --offline --keep-going

# 阶段 1
node "$SKILL_DIR"/scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 阶段 2
node "$SKILL_DIR"/scripts/scan_project.mjs --project . --out .flutter-ohos/project-graph.json
node "$SKILL_DIR"/scripts/triage_plugins.mjs --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json

# 阶段 2′
node "$SKILL_DIR"/scripts/patch_ohos.mjs --project . --plan .flutter-ohos/migration-plan.json

# 阶段 3 前置 · 社区适配优先（检索 → 问用户 → 是则 git 换源 / 否则编码适配）
node "$SKILL_DIR"/scripts/search_ohos_adaptation.mjs --from-triage .flutter-ohos/triage.json --out .flutter-ohos/
node "$SKILL_DIR"/scripts/apply_community_override.mjs --project . --confirmed yes --verify-remote   # 用户确认后
node "$SKILL_DIR"/scripts/apply_community_override.mjs --project . --decline                          # 用户选否

# 阶段 3
node "$SKILL_DIR"/scripts/build_api_index.mjs --sdk "$DEVECO_SDK_HOME" --out references/capability-map/api-index/
node "$SKILL_DIR"/scripts/gen_bridge.mjs --surface .flutter-ohos/native-surface.json --triage .flutter-ohos/triage.json

# 阶段 4
node "$SKILL_DIR"/scripts/build.mjs --project . --stage all
node "$SKILL_DIR"/scripts/parse_errors.mjs --log .flutter-ohos/build-log/S4.log
node "$SKILL_DIR"/scripts/verify_device.mjs --project . --manifest .flutter-ohos/features.json

# 汇总
node "$SKILL_DIR"/scripts/eval_report.mjs --results benchmarks/results/<run-id>/

# 自检（断言总数以 selftest_all 实跑为唯一事实源，不手抄）
node "$SKILL_DIR"/scripts/selftest_all.mjs           # 全部 19 个脚本
node "$SKILL_DIR"/scripts/run_evals.mjs              # 用例集 14 条
```

> 提交前的最低门槛是 `selftest_all.mjs` 的 `ok=true, totalFail=0`。
> 断言有效性靠**变异测试**：把历史缺陷改回代码，对应断言必须变红。
> **断言总数不写进文档**——写死的数字必然漂移，以脚本实跑输出为准。
> 真实工程的端到端验证（L5）见 `references/verification-protocol.md` §13（单测照不出规模问题）。
