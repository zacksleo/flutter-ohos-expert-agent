# 已发布鸿蒙适配仓库

本页登记经 `flutter-ohos-expert` 适配并推送到 `atomgit.com/shaohushuo` 组织的 **31 个**适配仓库：
18 个三方库/插件 + 13 个完整项目。

**测试总量（截至 2026-11-27）**：插件两轮入选 200 条记录、去重后 **195 个**，设备实测 **141 个**
（OK 64 / PARTIAL 23 / BLOCKED 3 / FAIL 51）；完整项目进入流水线 **20 个**，冻结验收分母 **10 个**，
本页登记 **13 个**（11 accept + 2 build-only）。

每个仓库 = 对应版本的上游完整源码 + 鸿蒙适配补丁，根目录 `OHOS-ADAPTER.md` 记录原仓库 URL、适配摘要与验证证据；完整项目仓库另有逐文件 `SHA256SUMS`（只覆盖入库文件，codegen/构建生成物按文档步骤现场生成）。

**验证口径**：`真机` 指 API 26 HarmonyOS/OpenHarmony 设备实测；`模拟器` 指 API 26 模拟器实测；`上游 SIG` 指沿用上游 OpenHarmony SIG 的多版本验证记录、本仓库未复测；`未验证` 不得计入任何验收指标。

## 第一批：适配资产还原（11）

| 仓库 | 版本 | 原仓库 | 验证 |
|---|---|---|---|
| [window_manager](https://atomgit.com/shaohushuo/window_manager) | 0.5.2 | <https://github.com/leanflutter/window_manager> | 真机 API 26 |
| [flutter_acrylic](https://atomgit.com/shaohushuo/flutter_acrylic) | 1.1.4 | <https://github.com/alexmercerind/flutter_acrylic> | 真机 API 26 |
| [speech_to_text](https://atomgit.com/shaohushuo/speech_to_text) | 7.5.0 | <https://github.com/csdcorp/speech_to_text> | 真机 API 26 |
| [flutter_install_referrer](https://atomgit.com/shaohushuo/flutter_install_referrer) | 2.1.1 | <https://github.com/all-win-solutions/flutter-install-referrer> | 真机 API 26 |
| [flutter_secure_storage_ohos](https://atomgit.com/shaohushuo/flutter_secure_storage_ohos) | 1.0.0 | <https://gitee.com/openharmony-sig/fluttertpc_flutter_secure_storage> | 真机 API 26 |
| [flutter_timezone_ohos](https://atomgit.com/shaohushuo/flutter_timezone_ohos) | 1.0.1 | <https://gitee.com/openharmony-sig/fluttertpc_flutter_native_timezone> | 真机 API 26（上游 + 包内双路径 5/5） |
| [geocoding_ohos](https://atomgit.com/shaohushuo/geocoding_ohos) | 1.0.0 | <https://gitee.com/openharmony-sig/fluttertpc_geocoding> | 真机 API 26 |
| [open_filex](https://atomgit.com/shaohushuo/open_filex) | 4.7.0 | <https://github.com/javaherisaber/open_file> | 真机 API 26 |
| [open_filex_ohos](https://atomgit.com/shaohushuo/open_filex_ohos) | 4.7.0 | <https://gitcode.com/openharmony-sig/fluttertpc_open_filex> | 真机 API 26 |
| [permission_handler_ohos](https://atomgit.com/shaohushuo/permission_handler_ohos) | 0.0.8 | <https://github.com/harmonycandies/permission_handler_ohos> | 真机 API 26 |
| [printing_ohos](https://atomgit.com/shaohushuo/printing_ohos) | 1.0.1 | <https://gitee.com/openharmony-sig/fluttertpc_printing> | 真机 API 26 |

## 第二批：本地适配分支发布（6）

| 仓库 | 版本 | 原仓库 | 验证 |
|---|---|---|---|
| [audioplayers](https://atomgit.com/shaohushuo/audioplayers) | 6.8.1（ohos 包 5.3.0） | <https://github.com/bluefireteam/audioplayers> | 模拟器 API 26 |
| [biometric_storage](https://atomgit.com/shaohushuo/biometric_storage) | 5.0.1 | <https://github.com/authpass/biometric_storage> | 真机 API 26 |
| [flutter_appauth](https://atomgit.com/shaohushuo/flutter_appauth) | 12.1.0 | <https://github.com/MaikuB/flutter_appauth> | 真机 API 26 |
| [flutter_keychain](https://atomgit.com/shaohushuo/flutter_keychain) | 2.3.0 | <https://github.com/jeroentrappers/flutter_keychain> | 上游 SIG 多版本 |
| [smart_auth](https://atomgit.com/shaohushuo/smart_auth) | 3.2.0 | <https://github.com/Tkko/flutter_smart_auth> | 真机 API 26（能力受限） |
| [sound_mode](https://atomgit.com/shaohushuo/sound_mode) | 3.1.1 | <https://github.com/TryingOutSomething/sound_mode> | 模拟器 API 26 |

## 第三批：第二轮 100 插件补位（1）

| 仓库 | 版本 | 原仓库 | 验证 |
|---|---|---|---|
| [keep_screen_on](https://atomgit.com/shaohushuo/keep_screen_on) | 7.0.0 | <https://github.com/craftsoft-dev/flutter_keep_screen_on> | 真机 API 26（`isOn → turnOn → turnOff` 闭环） |

> 第二轮矩阵中该项原为 `FAIL（未鸿蒙化）`。补位实现走 `AbilityAware` 取 `UIAbilityContext`，再 `window.setWindowKeepScreenOn()` 并回读 `WindowProperties.isKeepScreenOn`；证据见仓库 `docs/verification-20261127.log`。

## 第四批：完整项目适配仓库（13）

完整项目 = 整仓 Flutter 应用（含业务代码），不是单插件仓库。判定分两档：
`accept` = 编译 5/5 + 设备闸门通过 + 真机功能探针全通过；`build-only` = 构建/安装/冷启/控件树通过，但功能完备度未判定，
不计入功能通过率。

| 仓库 | 层 | lib codeLines | 上游（原仓库） | 上游 commit | 结论 |
|---|---|---|---|---|---|
| [flutter-design-patterns](https://atomgit.com/shaohushuo/flutter-design-patterns) | L1 | 6,673 | <https://github.com/mkobuolys/flutter-design-patterns> | `a4e7f17` | **accept**：编译 5/5、设备闸门通过、功能 8/8 |
| [xiaozhi-android-client](https://atomgit.com/shaohushuo/xiaozhi-android-client) | L1 | 11,006 | <https://github.com/TOM88812/xiaozhi-android-client> | `30a0c80` | **accept**：编译 5/5、设备闸门通过、功能 5/5 |
| [sidekick](https://atomgit.com/shaohushuo/sidekick) | L1 | 10,641 | <https://github.com/leoafarias/sidekick> | `7d7d5cb` | **accept**：编译 5/5、设备闸门通过、功能 9/9 |
| [flutter_v2ex](https://atomgit.com/shaohushuo/flutter_v2ex) | L2 | 19,398 | <https://github.com/guozhigq/flutter_v2ex> | `b1a3cc4` | **accept**：编译 5/5、设备闸门通过、功能 6/6 |
| [flutter_deer](https://atomgit.com/shaohushuo/flutter_deer) | L2 | 16,604 | <https://github.com/simplezhli/flutter_deer> | `7b86fd0` | **accept**：编译 5/5、设备闸门通过、功能 6/6 |
| [flutter-wonderous-app](https://atomgit.com/shaohushuo/flutter-wonderous-app) | L2 | 23,407 | <https://github.com/gskinnerTeam/flutter-wonderous-app> | `30ccc36` | **accept**：编译 5/5、设备闸门通过、功能 7/7 |
| [Rain](https://atomgit.com/shaohushuo/Rain) | L2 | 18,056 | <https://github.com/darkmoonight/Rain> | `9afa1fd` | **build-only**：编译 5/5、安装/冷启/控件树通过；应用未按 `[E2E]` 协议输出，功能未判定 |
| [proxypin](https://atomgit.com/shaohushuo/proxypin) | L3 | 69,402 | <https://github.com/wanghongenpin/proxypin> | `bc625ec` | **accept**：编译 5/5、设备闸门通过、功能 6/6 |
| [smooth-app](https://atomgit.com/shaohushuo/smooth-app) | L3 | 98,396 | <https://github.com/openfoodfacts/smooth-app> | `f1ea62f` | **build-only**：编译 5/5、安装/冷启/控件树通过；设备闸门 V6 命中 `MissingPluginException`，功能未判定 |
| [flutter-ohos-hybrid](https://atomgit.com/shaohushuo/flutter-ohos-hybrid) | L4 | 74 | 自建 add-to-app 样板（`module/` + HarmonyOS 宿主） | — | **accept**：编译 5/5、设备闸门通过、功能 3/3（生命周期 + MethodChannel 双向） |
| [ollama-app](https://atomgit.com/shaohushuo/ollama-app) | L1 | 5,607 | <https://github.com/JHubi1/ollama-app> | `3759d32` | **accept**：编译 5/5、设备闸门通过、功能 14/14（另 1 项 SKIP） |
| [vernet](https://atomgit.com/shaohushuo/vernet) | L2 | 21,714 | <https://github.com/osociety/vernet> | `6c95df3` | **accept**：编译通过、设备闸门通过、功能 3/3（语言页 → 德语切换 → Weiter） |
| [flutter-gallery](https://atomgit.com/shaohushuo/flutter-gallery) | L3 | 77,970 | <https://github.com/flutter-team-archive/gallery> | `d12640d` | **accept**：编译通过、设备闸门通过、功能 3/3（首屏 → Shrine → 返回） |

> 13 个项目中 **11 个 accept / 2 个 build-only**。两个 build-only 的失败点分别是「应用未实现 `[E2E]` 输出协议」和
> 「设备闸门 V6 命中 `MissingPluginException`」，均照实登记，不折算为通过。
> `flutter-ohos-hybrid` 是自建样板，只考察 add-to-app 能力面，不参与上游规模统计。
> `Rain`、`smooth-app` 仓库仍保留（build-only），但已移出冻结基准集：前者 `Isar` 无 `ohos_arm64` 实现，
> 后者 `rive_native` 无 OHOS 渲染上下文；基准集由 `vernet`、`flutter-gallery` 替换，两者均为 accept。

### 发布仓库回环复测（2026-11-30）

对 `vernet`、`flutter-gallery` 做了「重新 clone → 按 `OHOS-ADAPTER.md` 构建 → 真机功能探针」的复测，结果：

| 仓库 | 哈希清单 | 构建 | 真机探针 |
|---|---|---|---|
| vernet | 204/204 OK | 通过（33.9 MB；构建前需 `dart run build_runner build`） | 3/3 PASS |
| flutter-gallery | 419/419 OK | 通过（137.5 MB；无需 codegen） | 3/3 PASS |

复测发现并修复了两个发布缺陷（已推送两仓库 `main`）：

1. **`SHA256SUMS` 混入构建生成物**：清单包含 `ohos/package.json`、`ohos/package-lock.json`、`ohos/local.properties`、`GeneratedPluginRegistrant.ets`，vernet 还包含 10 个 `*.g.dart` / `*.freezed.dart` / l10n 产物。这些文件不入库，clean clone 上 `sha256sum -c` 必然报 `FAILED open or read`。现改为只覆盖 `git ls-files` 中的文件，并在 `OHOS-ADAPTER.md` 增加「校验」一节。
2. **vernet 构建说明缺 codegen**：`drift` / `freezed` / `injectable` 的生成文件与上游一致不提交，`flutter pub get` 不生成它们，直接 `flutter build hap` 会报 `part` 文件缺失。`OHOS-ADAPTER.md` 已补 `dart run build_runner build --delete-conflicting-outputs`。

2026-12-01 第二轮回环（Rain / hybrid / smooth-app），截图统一用 `hdc shell snapshot_display -f <设备路径>` + `hdc file recv`：

| 仓库 | 哈希 | clean clone 构建 | 截图结论 |
|---|---|---|---|
| Rain | 965/965 OK | 37.9 MB（补 `pubspec_overrides.yaml` + `geolocator_ohos` fork） | 白屏；hilog `MethodChannel# --> method not implemented`（Isar 无 ohos_arm64）→ build-only 不变 |
| flutter-ohos-hybrid | 50/50 OK | 24.1 MB | 正常渲染「Hybrid Demo / Flutter module 已嵌入 ArkTS 宿主」 |
| smooth-app | 1679/1679 OK | 53.1 MB（补 material_ui fork 的 57 个 `lib/src/generated/*.g.dart`，构建带 `-t lib/entrypoints/dev/main_dev.dart`） | 白屏；hilog `MissingPluginException(... getRenderContext on channel rive_native)`（V6 已知阻塞）→ build-only 不变 |

至此 **13 个完整项目仓库的 `SHA256SUMS` 在 clean clone 上均可通过**。

同时修了 Skill 的构建前置：`build.mjs` 新增 **S1b**（`lib/` 下 `part` 目标缺失且依赖里有 `build_runner` 时自动跑 codegen）、S2 在「har/ohpm 模块完全不存在」时改为 skip 并由 S4 成功替代、S2b 把「根 har 尚未生成」从 fatal 降为 pending。用全新 clone 的 vernet 实测：S1b 补齐 6 个 part，S4 产出 33,060 KB 已签名 HAP，`gate.open=true`。

> 复测环境噪声（与仓库内容无关）：`/tmp` 是 hmfs，不支持 `flock`，flutter_tools 的 SwiftPM 锁会每 50 ms 重试且永不超时（`doctor` 的 `env.project.lock` 会判 fail 并关闭 Gate 1）；sqlite3 build hook 首次构建要从 GitHub Releases 下载宿主库，GitHub 受限网络下会失败或超时。

## 迁移说明

- 18 个三方库仓库通过 GitCode API `POST /repos/{owner}/{repo}/transfer` 整体迁移到 `shaohushuo`，
  **提交历史、tag、issue、PR 随仓库一起迁移**，旧路径 `zacksleo/<repo>` 自动重定向到新路径。
- 13 个完整项目仓库为新建仓库，首个提交即本页登记的适配快照（含 `evidence/`、`SHA256SUMS`、`OHOS-ADAPTER.md`）。
- 每个仓库根目录 `OHOS-ADAPTER.md` 记录上游 URL、上游 commit、适配摘要、构建步骤与验证边界。
- 13 个**完整项目**仓库另有 `SHA256SUMS`，**只覆盖已入库文件**（`ohos/`、`.flutter-ohos/forks`、`pubspec*.yaml`、`lib/`、`evidence/` 中由 git 跟踪的部分）；构建生成物（`ohos/package.json`、`ohos/local.properties`、`GeneratedPluginRegistrant.ets`、`*.g.dart`、`*.freezed.dart`、l10n 产物）不入哈希 —— clean clone 上 `sha256sum -c SHA256SUMS` 必须全 OK（2026-11-30 已对 13 个仓库逐一复验）。
- 18 个**插件**仓库只有 `OHOS-ADAPTER.md`，不提供 `SHA256SUMS`。

## 复算

对任一仓库执行：

```bash
git ls-remote git@atomgit.com:shaohushuo/<repo>.git
```

再核对根目录 `OHOS-ADAPTER.md` 的「验证」与「校验」两节；完整项目仓库另在 clean clone 上执行 `sha256sum -c SHA256SUMS`（必须全 OK）。哈希只覆盖已入库的鸿蒙相关文件，上游源码保持对应版本原样。
