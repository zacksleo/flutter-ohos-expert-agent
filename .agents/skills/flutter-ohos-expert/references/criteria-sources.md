# 判据出处与核实方式

正文（pitfall-catalog / 各脚本断言）只写结论；本文件记录每条判据的**一手依据、
第二处独立证据、核实方式与复现命令**。任何文档里不出现外部仓库 URL。

编号与 pitfall-catalog 对齐：P-xx 是踩坑编号；断言编号见各脚本的 `--self-test` 输出。

---

## P-15 插件 har 依赖缺失静默回落 registry

- **一手依据**（运行时行为）：fp_compare2 构建，2026-11-08。
  三包 `ohos/oh-package.json5` 声明 `file:./har/flutter.har` 而文件缺失时，
  `ohos/oh_modules/.ohpm/` 出现 `@ohos+flutter_ohos@tg5enwgn…`（版本 1.0.0-e034e7a293，
  `compatibleSdkVersion:24`），hvigor 报 00306004。放入本地 SDK har 后同一构建通过。
- **第二处证据**（工具链行为）：ohpm install 日志对缺失 file 依赖零告警
  （只输出 "remove useless folder succeed" 与 "install completed"）；
  构建成功后 modules.abc 含插件符号，证明 registry 版本被实际编入。
- **复现**：删掉任一 `*_ohos/ohos/har/flutter.har` → `ohpm install` → `flutter build hap`。
- **自动化**：`build.mjs` S2b（B11 断言 + 临时工程实弹验证：17 工程 + 24 har 提前拦下）。

## P-16 Pigeon 通道注册缺失（死代码）

- **一手依据**（运行时行为）：fp_compare2 模拟器实测，FS-05：
  `getDirectoryPath` 调用 0ms 返回 `channel-error: Unable to establish connection on channel`。
- **第二处证据**（代码级契约）：`FileSelectorApiImpl.ets` :150 行有完整实现；
  `setup()`（:202-248）只注册 openFile/openFiles 两个通道；
  Dart 侧 `file_selector_api.g.dart` :178-187 声明同名通道。
- **复现**：`node scripts/audit_ohos_plugins.mjs --project ~/flutter-ohos-e2e/fp_compare2`
  → file_selector_ohos 判 dead-code，差集精确命中 getDirectoryPath。
- **自动化**：`audit_ohos_plugins.mjs` A1（正例）+ A4（负例：非构造调用处不算注册）。

## P-17 dispose 后调用假成功

- **一手依据**（运行时行为）：fp_compare2 模拟器实测，VP-09（判据修正后）：
  dispose 后 `play()` 正常返回，无任何错误。
- **第二处证据**（代码级契约）：`VideoPlayerApiImpl.ets` :194-203 对 null 只 `Log.e` 后 return；
  官方 Android 实现在同条件下抛 IllegalStateException
  （video_player_android 2.9.5 `VideoPlayerPlugin.getPlayer()`，:161-174 行，
  pub-cache 本地源码可核）。
- **复现**：`main.dart` VP-09 用例（dispose → play，正常返回即 FAIL）。
- **自动化**：标准负向用例模板（见 verification-protocol.md「dispose 后调用」）。

## P-18 负向数据源静默挂起

- **一手依据**（运行时行为）：fp_compare2 模拟器实测，VP-10：
  不存在 asset 的 `initialize()` 10001ms 无返回（超时判 FAIL）。
- **第二处证据**（代码级契约）：`Messages.ets` 提供 `wrapError` 错误回传机制，
  但 create 失败路径未走 `reply.reply(wrapError(...))`；
  官方行为为抛 PlatformException（video_player_platform_interface 契约）。
- **复现**：`main.dart` VP-10 用例（坏 asset 初始化，挂起即 FAIL）。
- **自动化**：标准负向用例模板（见 verification-protocol.md「负向数据源」）。

## compatibleSdkVersion 折算与冲突判定（S2b）

- **一手依据**（环境事实）：nutpi 3.47.9 嵌入层 har 的 oh-package 声明
  `"compatibleSdkVersion":24`；oh-3.35.7 同字段为 12。
  工程格式两种实测值："5.0.5(17)" 与 "26.0.0"。
- **第二处证据**（工具链行为）：hvigor 00306004 全文——"The project's
  compatibleSdkVersion: 17 cannot be lower than the minimum compatible version 24
  required by the dependencies: @ohos/flutter_ohos"。
- **复现**：`node scripts/build.mjs --project <工程> --only S2b`；
  负向工程（compatibleSdkVersion 17 + 24 har）实测被 S2b 提前拦下（2026-11-08）。
- **自动化**：`build.mjs` B7（括号折算）/ B8（无括号折算）/ B9（冲突判定与修法指向）/
  B10（tar 明文抠值）。

## P-19 system_grant 权限未声明即 denied

- **一手依据**（运行时行为）：fp_compare4 对照实验，2026-11-09。
  run1（GET_BUNDLE_INFO 未声明）：check 返回 denied；run2（仅新增声明，其余不变）：
  同一调用返回 granted。时间戳证据见 `.flutter-ohos/runs/` 两个日志。
- **第二处证据**（运行时行为，独立数据点）：同轮 PH-05——READ_CALENDAR（user_grant）
  未声明时 checkAccessToken 返回 denied 不抛错；而 INTERNET / GET_NETWORK_INFO
  （已声明的 system_grant）功能即通。三个权限 × 两种声明状态的行为完全随声明清单变化。
- **复现**：宿主 module.json5 去掉任一 system_grant 权限 → 重装 → check 该权限。
- **自动化**：待实现（权限清单差集判据，见 P-19 条目）。

## P-20 async onMethodCall rejection 静默挂起（权限缺失形态）

- **一手依据**（运行时行为）：fp_compare4 run1，CP-01/CP-05 HANG 10s + CP-02/CP-04
  事件流 6s 无事件；run2 补 `ohos.permission.GET_NETWORK_INFO` 声明后同机同码 21/21 全绿
  （check = ethernet，首事件即时到达）。受控变量只有权限声明。
- **第二处证据**（环境事实，SDK `.d.ts` 元数据）：`@ohos.net.connection.d.ts` 对
  `getDefaultNetSync` / `getNetCapabilitiesSync` 等逐 API 标注
  `@permission ohos.permission.GET_NETWORK_INFO`——受限 API 清单可静态枚举。
  叠加代码级契约：`ConnectivityPlusOhosPlugin.ets` 的 `async onMethodCall` 无
  try/catch，`register((err, data) => {})` 为空回调。
- **复现**：module.json5 去掉 GET_NETWORK_INFO → build → `Connectivity().checkConnectivity()`
  10s 超时。
- **自动化**：待实现（「async onMethodCall 无 try/catch」静态判据 + 权限差集，见 P-20 条目）。

## 空 Dart 入口 + 默认接口实例 + 同名通道是合法适配形态（判别知识）

- **一手依据**（代码级契约）：connectivity_plus_ohos 0.0.3 的
  `lib/connectivity_plus_ohos.dart` 为空文件（1 行），但
  `connectivity_plus_platform_interface 1.2.4` 默认实例即 `MethodChannelConnectivity`，
  且 ArkTS 侧注册同名通道 `dev.fluttercommunity.plus/connectivity(+_status)`。
- **第二处证据**（运行时行为）：fp_compare4 模拟器实测 CP-01～CP-05 全部工作正常
  （21/21），证明空 Dart 入口不构成缺陷。
- **判别用途**：audit 工具与人工 review 不应把「Dart 入口为空」报成缺陷；
  形态检查应改验「platform_interface 默认实例 + ArkTS 通道名匹配」。


## P-21 插件发现必须以 pubspec 的 platforms.ohos 为准

- **一手依据**（代码级契约）：fp_compare5 三个包的 pubspec —— `url_launcher_ohos`
  与另两个 `_harmonyos` 包都声明了 `flutter.plugin.platforms.ohos`，但只有前者
  名字以 `_ohos` 结尾；三个联邦主包的 platforms 段只有 android/ios/linux/... 无 ohos。
- **第二处证据**（工具链行为）：同一工程跑修复前后的 `audit_ohos_plugins.mjs`
  与 `build.mjs S2b` —— 输出 `total` 1 → 3、har 检查 1 → 3，受控变量只有发现函数。
- **复现**：`node audit_ohos_plugins.mjs --project <fp_compare5>`，对照
  `package_config.json` 里声明了 platforms.ohos 的包数。
- **自动化**：已实现（A7/A8/A9，含负向）。

## P-22 插值通道名与动态注册是差集法的适用边界

- **一手依据**（代码级契约）：`shared_preferences_harmonyos` 的
  `lib/src/messages_async.g.dart` 通道字面量带 `$pigeonVar_messageChannelSuffix`；
  `ohos/.../MessagesAsync.ets` 有 15 处
  `new BasicMessageChannel<Object>(binaryMessenger, channelName, codec)`。
- **第二处证据**（运行时行为）：fp_compare5 模拟器 21 条用例 PASS 20 /
  UNSUPPORTED 1 / FAIL 0，legacy 与 async 两套实例均注册成功——不存在死代码。
- **复现**：对修复前的审计脚本跑该包，观察 orphan → dead-code 两次误报。
- **自动化**：已实现（A10/A11/A12/A13，含回归负向）；判定结果改报 inconclusive。

## V7 控件树校验的前置条件与覆盖安装的权限冲突（环境判据）

- **一手依据**（运行时行为）：fp_compare5 用例末条 `launchUrl(https)` 真跳浏览器
  后，`verify_device.mjs` V7 报"107 个节点但不含 XComponent"；把该用例换成
  不会切前台的负向 launch 后，同机同码 V7 pass。受控变量只有前台归属。
- **第二处证据**（工具链行为）：同一工程 `hdc install -r` 第二次返回
  `9568289 grant request permissions failed`，改为 `uninstall` + `install` 即
  `install bundle successfully`；首次全新安装亦成功。
- **复现**：真跳用例后跑 V7；或对已装且声明 user_grant 权限的包执行 `-r` 覆盖安装。
- **自动化**：判据已写入 `verification-protocol.md` 归因表与环境硬约束表。


## P-23 V6 免疫检查须排除结构化 [E2E] 用例行

- **一手依据**（工具链行为）：fp_compare6 的 PK-04 故意触发未知 method，
  返回 `MissingPluginException（未挂起）` 并计入 PASS；同一次运行的 V6 却因
  hilog 里出现该字符串判 fatal。V9 报告 `PASS 13 / FAIL 0`。
- **第二处证据**（运行时行为 + 回归）：修 `filterImmuneLogLines` 后同机同码重跑，
  V6 pass 且 V1–V9 无 fail；自检 S7 构造「非 E2E 的真实异常行」仍能被保留，
  证明不是把 fatal 模式整体关掉，只是划清了职责边界。
- **复现**：任一 `[E2E]` 用例的 detail 里写入 `MissingPluginException` 或
  `PlatformException`，跑 `verify_device.mjs`。
- **自动化**：已实现（S6/S7，含负向）。

## 空 Dart 入口形态扩样（判别知识转正）

- **一手依据**（代码级契约）：battery_plus_ohos 0.0.3 的
  `lib/battery_plus_ohos.dart` 为 0 字节、package_info_plus_ohos 0.0.7 为 1 字节；
  两者 ArkTS 侧分别注册 `dev.fluttercommunity.plus/battery(+/charging)` 与
  `.../package_info`，与各自 platform_interface 默认 MethodChannel 实现同名。
- **第二处证据**（运行时行为）：fp_compare6 的 BA-01～BA-04、PK-01～PK-04 共 8 条
  高层 API 调用全部 PASS；连同第四轮 connectivity_plus_ohos，累计 3 个包复现。
  同轮 device_info_plus_ohos 给出「同通道形态但 Dart 侧有实质封装」的对照。
- **判别用途**：形态检查不得把空 Dart 入口报成缺陷；`audit_ohos_plugins` 对这 3 包
  正确判 `notPigeon` 而非 `dir-missing`/`dead-code`。

## 老适配包 environment 放宽的边界

- **一手依据**（工具链行为）：三个 ohos 包发布时均为 `sdk >=2.19.6 <3.0.0`，
  在 Dart 3.13.4 下 `pub get` 拒绝；仅放宽 environment 段内 sdk 行后
  fp_compare6 的 S1 一次通过、S4 编译成功。
- **第二处证据**（代码级契约）：这些 pubspec 同时含顶层 `flutter:` plugin 声明段
  和 `dev_dependencies` 里的 `sdk: flutter`；全局字符串替换任一者都会破坏文件结构。
- **复现**：对 `sdk <3.0.0` 的适配包直接 `flutter pub get`；再对比
  「只改 environment.sdk」与「全局替换 sdk:」两种改法的解析结果。
- **自动化**：待实现（可并入脚手架生成的 environment 归一化算子）。

## EventChannel listen 不补发当前值（battery_plus 语义锚点）

- **一手依据**（运行时行为）：fp_compare6 BA-05 监听
  `Battery().onBatteryStateChanged` 4s 无首事件，而同轮 BA-02 的
  `batteryState` 立即返回有效枚举——不是挂起，是官方语义。
- **第二处证据**（代码级契约）：`BatteryPlusOhosPlugin.ets` 的 EventChannel
  只在 `batteryInfo` 状态变化回调里 `eventSink.success`，`onListen` 不推初值。
- **判别用途**：事件流用例不得把「无首事件」判 FAIL；应先查该插件是否
  承诺补发初值（官方 android/ios 均不补发）。

## P-24 EventChannel 静默挂起 ≠ UNSUPPORTED（四态铁律补强）

- **一手依据**（运行时行为）：fp_compare7 的 SE-01/02/03 在模拟器上 listen 后
  3s 内无事件、无 error；同轮 SE-04 `magnetometerEventStream` 63ms 拿到
  `MagnetometerEvent(0.0625, 0.0625, 0.0625)`。同一插件、同一套 ArkTS
  `SensorStreamHandlerImpl`，只是 sensorId 不同 —— 平台并非整体不具备传感器能力。
- **第二处证据**（代码级契约）：`StreamHandlerPlus.ets` 的 `onListen` 只调
  `setupSensor → sensor.on(sensorId, callback, { interval })`，无 try/catch、
  无任何 `events.error(...)`；`SensorsPlusOhosPlugin.ets` 的 `onMethodCall`
  反而有 `result.notImplemented()`，说明作者知道错误路径要显式回传，只是事件流漏了。
- **反证口径**：与上面「battery_plus 不补发初值」不冲突——后者是**状态变化流**且有
  `batteryState` 同步 getter 可替代；传感器是**连续采样流**，没有同步替代 API，
  调用方拿不到任何能力声明。判别看三点：有无同步替代 API、平台是否显式 error、
  同族通道是否出数据。
- **复现**：把 SE-01 的超时分支改回抛 `UnsupportedError`，V9 原本会把 3 条
  `UNSUPPORTED` 当环境限制放行；收紧后 `findAmbiguousUnsupported` 命中并拉红。
- **自动化**：已实现（S8/S9 + V9 `ambiguousUnsupported` 字段与 status 判定）。

## P-25 Pigeon 声明跨包时的审计归类

- **一手依据**（代码级契约）：`wakelock_plus_ohos/lib/wakelock_plus_ohos.dart`
  为 0 字节，Pigeon 生成的 Dart 侧在
  `wakelock_plus_platform_interface/lib/messages.g.dart`；实现包
  `WakelockApi.ets` 含 `Generated class from Pigeon` 与 `wrapError`，
  注册写成 `new BasicMessageChannel<Object>(binaryMessenger, channelName, codec)`。
- **第二处证据**（工具行为）：修复前 `audit_ohos_plugins.mjs` 对 fp_compare7
  报 `pigeonAudited: 0, notPigeon: 4`；修复后
  `pigeonAudited: 1, inconclusive: 1, notPigeon: 3`，且 `evidence.note`
  指向跨包核对，其余 3 个纯 MethodChannel/EventChannel 包判定不变。
- **复现**：对任一 federated Pigeon 插件单独跑 `--project`，看实现包 verdict。
- **自动化**：已实现（A14 正向 / A15 负向回归）。

## P-26 联邦主包 `default_package` 悬空引用

- **一手依据**（工具链行为）：`screen_brightness 2.1.4` 主包 pubspec 的
  `flutter.plugin.platforms` 里 android/ios/macos/windows 四块各指向对应实现包；
  裁掉这 4 个 `dependencies` 后，`flutter pub get` 与 `dart analyze` 各输出 4 条
  "does not exist, or is not a plugin package" 警告。
- **第二处证据**（对照实验）：同步删除这 4 块 `default_package`（保留
  `ohos: default_package: screen_brightness_ohos`）后重建工程，
  `pub get` 与 `analyze` 警告归零，且 `No issues found`、S4 编译仍通过。
- **复现**：只裁 `dependencies` 不裁 `flutter.plugin.platforms` 即复现。
- **自动化**：脚手架 `strip_default_packages` 已实现；skill 侧先以判据入库。

## P-27 隐式 flutter_ohos 依赖（P-15 的边界）

- **一手依据**（代码级契约）：`screen_brightness_ohos/ohos/oh-package.json5`
  为 `"dependencies": {}`，而其 `ScreenBrightnessOhosPlugin.ets` 首行
  `import { FlutterPlugin, ... } from "@ohos/flutter_ohos"`。
- **第二处证据**（构建行为）：fp_compare7 的 S2b 修复前只报
  "检查了 2 个插件 har 依赖"（sensors_plus_ohos / wakelock_plus_ohos），
  S4 却编译成功；修复后 S2b 追加 note 点名 `screen_brightness_ohos` 依赖工程级
  `oh_modules` 透传。同轮另两个包各自声明 `file:./har/flutter.har`，形成对照。
- **判别用途**：这是 P-15「声明了 file: har 必须存在」的补集；只报 note 不拉闸门。
- **自动化**：已实现（`findImplicitFlutterOhosDeps` + 自检 B12）。

## P-28 `lib/test/` 是生产源码，不能按目录名裁剪

- **一手依据**（构建行为）：fp_compare8 首次 `build.mjs` 的 S4 `exit=1`，
  同一条错误重复 4 次：
  `Error when reading 'third_party/flutter_secure_storage_ohos/lib/test/test_flutter_secure_storage_platform.dart': No such file or directory`
  及 `flutter_secure_storage_ohos.dart:293:9: Error: Method not found: 'TestFlutterSecureStoragePlatform'`。
  而 `flutter analyze lib/main.dart` 当时仍报 `No issues found` —— 分析器只看主工程入口，
  不展开被裁掉的传递源文件，所以静态分析**不能**替代编译期预检。
- **第二处证据**（对照实验）：把 vendor 的 ignore 规则从「全局按名字忽略」改成
  「只在包根忽略」后，`init` 目标里 `lib/test/` 文件存在（1143 字节），
  重新 `pub get` + `analyze` 通过，`build.mjs` S1–S7 全绿（S4 94.6s）。
- **复现**：对 `flutter_secure_storage_ohos 1.0.0` 按目录名删掉 `lib/test/` 再编译。
- **自动化**：已实现（`findMissingRelativeDartImports` + 自检 B13；S2b 在 S4 前拦截）。

## P-29 `readAll` 键名必须与写入键逐字相等

- **一手依据**（运行时行为）：fp_compare8 FS-02 写入 `e2e_r8_k2` 后
  `containsKey=true`，`readAll.keys=[e2e]`；同轮 FS-01/03/04 的单键
  `read` 全部拿到正确值，FS-05 `deleteAll` 后 `readAll` 为空 ——
  说明存储与加解密链路正常，只有键名还原出错。
- **第二处证据**（代码级契约）：`FlutterSecureStorage.ets:99`
  `const key = rawKey.split('_')[1];`，而 `FlutterSecureStorageOhosPlugin.ets`
  的 `getKeyFromCall` 用 `PREFIX + '_' + map.get("key")` 拼键；
  `read`/`containsKey`/`delete` 都传完整前缀键，唯独 `readAll` 反解。
- **复现**：写入任何含 `_` 的业务 key 再调 `readAll()`；用不含 `_` 的 key 不会暴露。
- **自动化**：用例模板已内化（见 verification-protocol 第 11 节模板 C）；
  fp_compare8 FS-02 实测 FAIL。

## P-30 配套版本锁定：通道名一致也可能方法名全错

- **一手依据**（代码级契约，四版本静态比对）：
  `app_links 3.4.5` 的 `app_links_method_channel.dart` 用
  `getInitialAppLink` / `getLatestAppLink`；
  `app_links 6.4.0` / `7.2.2` 与 `app_links_platform_interface 2.0.2 / 2.0.4`
  改用 `getInitialLink` / `getLatestLink`；
  `app_links_ohos 0.2.0` 的 ArkTS `onMethodCall` 只认后一组。
  四者的通道名都含 `com.llfbandit.app_links/messages` 与 `/events`。
- **第二处证据**（文档冲突 + 运行时）：同一适配包 README 写
  `app_links: ^6.4.0`，`example/pubspec.yaml` 写 `app_links: 3.4.5`。
  按 6.4.0 接线后 AL-01/02/03 全 PASS；AL-04 故意调用旧方法名
  `getInitialAppLink` 得到 `notImplemented`，证明契约确实分代且错误路径正确。
- **判别用途**：接线版本必须来自 ArkTS `case` 反查，不能取 example 旧值或
  无脑取 latest；通道名对齐不能作为「已接线」的证据。
- **自动化**：AL-04 负向对照用例已覆盖；静态方法名差集工具待实现。

## P-31 未知方法伪装成业务返回值（通道层假成功）

- **一手依据**（代码级契约）：fp_compare9 `SaverGalleryPlugin.ets:64-66`
  `default: return result.success(SaveResultModel.toHashMap(false, 'Method is false'));`；
  对照同工程 `FlutterAdvertisingIdPlugin.ets:63-67`
  `if (call.method !== ...) { result.notImplemented(); return; }`。
- **第二处证据**（运行时）：SG-04 对 `com.fluttercandies/saver_gallery` 调
  `e2eUnknownMethod` 收到 `{isSuccess: false, errorMessage: Method is false}`（PASS 但判为契约伪装）；
  AI-05 对 `dev.openflutter/flutter_advertising_id` 调同名方法收到
  `MissingPluginException`；hilog 同刻有
  `E .../Flutter: ImageGallerySaverPlugin --> Method is false`。
- **复现**：对任一声明了 `default:` 的通道直接 `invokeMethod('__e2e_unknown__')`。
- **自动化**：`build.mjs` S2b `findUnsafeMethodChannelHandlers` 的
  `unknown-method-masked`（自检 B14 正向命中、B15 反向不误报）；
  `node build.mjs --only S2b` 在 fp_compare9 实跑给 `⚠ saver_gallery ... unknown-method-masked`。

## P-32 交互式授权 await 无兜底

- **一手依据**（设备证据）：run1 `e2e-final.log` 的
  `SG-01 FAIL 15002ms`、`SG-02 FAIL 15005ms`；
  `/tmp/r9_layout.json` 的 `uitest dumpLayout` 显示两个 `Dialog`，
  均含 `Text '允许"fp_compare"保存 1 张图片？'` 与 `Button '允许' [668,1843][1168,1983]`。
  手动点一次后 `/tmp/r9_layout2.json` 只剩一个 Dialog —— 弹窗可叠加、可放行。
- **第二处证据**（对照实验）：run2 用自动点击器放行恰好 2 次
  （`clicks: 2`，坐标 918/1913，间隔 1.6s），SG-01 在 1171ms 返回
  `SaveResult(isSuccess=true, ..., savedUri=file://media/Photo/3/IMG_.../e2e_r9.png)`；
  SG-05 不进弹窗的前置拒绝 0ms 返回 `/data/local/tmp/... does not exist`。
  三者合起来把挂起锁定在「交互式授权」这一条路径上，而不是通道死亡。
- **复现**：`saver_gallery 5.1.0` 的 `save()` 中
  `await photoAccessHelper.showAssetsCreationDialog(...)`，无人点击即挂起。
- **自动化**：`build.mjs` S2b `interactive-await-no-fallback`
  （自检 B14/B15；`--only S2b` 实跑命中 saver_gallery、不误报同工程的
  advertising_id_flutter —— 后者 catch 里有 `result.error`，构成天然对照组）。

## P-33 PASS 行未求值（用例自身假成功）

- **一手依据**（日志）：run1 UL-04
  `platformDefault=Instance of 'Future<bool>' inAppWebView=Instance of 'Future<bool>' ...`，
  状态 PASS、0ms；`url_launcher_platform_interface` 里这三个方法签名返回 `Future<bool>`。
- **第二处证据**（修正对照）：run2 同 id 改为 `await` + `dynamic` 类型断言后输出
  `platformDefault=true inAppWebView=true closeForInApp=true（均已 await）`，仍 0ms；
  `features.json` 的 `suspectPass=[]`、`ambiguousUnsupported=[]`，
  V9 仅因 SG-02 真实 FAIL 拉红 —— 判据不误报已修正的用例。
- **自动化**：`verify_device.mjs` `findSuspectPassDetails` + V9 `suspectPass`
  字段（自检 S10 造 `Instance of 'Future<bool>'`/「需人工确认」必须命中；
  S11 造已求值 PASS、负向用例预期异常文本、非 PASS 状态必须不误报）。

## P-34 空字节假成功

- **一手依据**（运行时）：run2 SG-02
  `StateError: 空字节竟然保存成功（假成功）... 授权放行后把 0 字节文件写进了图库`。
- **第二处证据**（代码级契约）：`SaverGalleryPlugin.ets:98`
  `if (bytes == null || quality == null)` 只判 null；
  `:213-216` `if (extension == 'gif' || quality == 100)` 直接
  `await fs.write(outputFile.fd, bytes.buffer); return filePath;`，
  跳过 `image.createImageSource` 解码，空载荷不触发任何校验。
  而 SG-01（1×1 PNG，同一路径）`isSuccess=true`，证明成功链路本身有效。
- **判别用途**：run1 的 15s HANG 把这条缺陷遮住了 —— 若把超时直接判 SKIP
  或只补一次放行而不做负向用例，会漏掉只在放行后才暴露的假成功。
- **自动化**：用例模板 E（verification-protocol 第 12 节）；
  静态「输入校验必须在交互式授权之前」判据待实现。

## P-35 `platforms:` 空映射是 fatal，悬空引用只是 warning

- **一手依据**（构建行为）：fp_compare9 首次 init 后 `pub get` 报
  `Invalid plugin specification url_launcher. Invalid "platforms" specification.`；
  `url_launcher 6.3.2` 的 pubspec 只声明六个非 ohos 平台块，
  接线脚本删掉六个 `default_package` 后映射为空。
- **第二处证据**（修复对照）：`strip_default_packages()` 增加
  `_platforms_has_entries()` 回退后，init 输出
  `stripped_default_packages: []`（整体回退、保留悬空引用），
  `pub get` exit=0（仅 6 条 warning）、`analyze` 4 条 lint 提示、S1–S7 全绿。
- **自动化**：本机脚手架实现（不入库），判据入库；
  静态「platforms 非空映射」检查列入待验证清单。

## P-36 权限声明决定能不能测到能力分支

- **一手依据**（设备证据，两轮对照）：run1 宿主无
  `APP_TRACKING_CONSENT` 声明 → AI-01/02 `advertisingId = null`、
  `limitAdTrackingEnabled = true`、`authorizationStatus = denied`；
  run2 补 `module.json5` 声明 + `reason` 资源 + `atm perm -g -i <tokenId> -p ...`
  → OAID `1a3d8c1a-e34d-4e27-9075-6db96c0488d6`、`authorized`、`false`。
- **第二处证据**（代码级契约）：`FlutterAdvertisingIdPlugin.ets:91-98`
  `checkAccessToken(..., 'ohos.permission.APP_TRACKING_CONSENT')`，
  未授权时 `:81` `result.success(granted ? await this.getOAID() : null)`；
  Dart 文档明确「HarmonyOS 缺权限或 ID 不可用返回 null」。
- **判别用途**：这是 P-19 在「契约内返回值」场景的延伸 ——
  绿灯不等于覆盖。AI-06 用三个 API 交叉断言
  （`id == null` 与 `authorized && limited == false` 不得同时成立）。
- **自动化**：AI-06 用例已内化；接线前的权限声明核对待实现。

## P-44 bundleName 至少 3 段反向域名（hvigor schema）

- **一手依据**（工具链行为）：`l2_pikapika` S4 实跑
  `flutter build hap --release --no-tree-shake-icons` 失败，
  hvigor `00303038 Configuration Error / Schema validate failed`，
  `instancePath: '/app/bundleName'`，pattern
  `^(?:[a-zA-Z](?:\w*[0-9a-zA-Z])?)(?:\.[0-9a-zA-Z](?:\w*[0-9a-zA-Z])?){2,}$`。
  工程原值 `opensource.pikapika`（2 段）。
- **第二处证据**（环境事实）：AppScope/app.json5 由真实开源项目自带，
  `flutter create . --platforms ohos` 对已存在文件不覆盖；
  patch_ohos 旧逻辑 `exists && !force → continue` 同样跳过。
  修复后 `com.example.pikapika`（3 段）通过同一 schema。
- **核实方式**：`node scripts/patch_ohos.mjs --self-test`（P17–P20）；
  `--write` 实跑后查 `scaffold-report.json` 的 `steps[step=bundleName]`。

## P-45 根工程 SDK 上界不被 pub get 校验（Dart 3.0 移除 API 的前兆）

- **一手依据**（工具链行为，两条独立证据）：
  ① `l2_pikapika`（`environment.sdk: ">=2.12.0 <3.0.0"`，Dart 3.13.4）
  `flutter pub get` / `dart pub get` 实测 rc=0、正常解析下载；
  ② 同一工程 S4 编译报
  `lib/screens/components/Images.dart:27: Error: Type 'DecoderCallback' not found`（4 处），
  `DecoderCallback` 为 `ImageProvider.load` 旧签名参数、Dart 3.0 起移除。
- **第二处证据**（运行时日志位置）：S4 控制台仅 log4js EPIPE 噪声，
  真实首错在 `ohos/.hvigor/outputs/build-logs/build.log`（FlutterTask 段）。
- **判别用途**：声明上限 < 实际 Dart 时 S2b 预检判 fail，
  在 S4 之前给出「需人工迁移源码」的精确指向；
  `^3.0.0`（兼容整个 3.x）不得误报（负向用例 B16/B18）。
- **核实方式**：`node scripts/build.mjs --self-test`（B16–B18）；
  实跑 `node scripts/build.mjs --project ... --out ...` 看 S2b 拦截文案。

## P-47 插件包内无 har ≠ 必炸：判据要看“全工程有无本地提供者”

- **一手依据**（工具链行为，两条独立证据）：
  ① `l1_ollama` 的 4 个 T0 联邦插件包内均无 `har/flutter.har`，而
  `flutter build hap --release --no-tree-shake-icons` 实测成功（28.5s、29.7MB 已签 hap）；
  ② `ohos/oh_modules/.ohpm/` 存在 `@ohos+flutter_ohos@<hash>=`，且
  `oh-package-lock.json5` 中没有任何 registry 版本的 `flutter_ohos` —— 说明 ohpm 是从
  工程根 `ohos/har/flutter.har` 的本地 `file:` 依赖装入并 hoist，未回落 registry。
- **第二处证据**（环境事实）：`ohos/har/flutter.har` 为 7761244 字节的 gzip tar；
  4 个插件的 `oh-package.json5` 各自声明 `file:./har/flutter.har` 或 `file:libs/flutter.har`，
  而 pub-cache 与 `entry/oh_modules/<pkg>/` 下均无该文件。
- **判别用途**：`judgePluginHarDeps` 的致命条件从“插件包内缺失”改为“全工程无本地提供者”；
  提供者判定需 ① 根 har 存在 **且** ② ohpm 缓存有 `@ohos+flutter_ohos@<hash>=`。
- **核实方式**：`node scripts/build.mjs --self-test`（B11 覆盖 fatal/note/存在/非 har 四态）；
  实跑 `flutter build hap` 与 `ls ohos/oh_modules/.ohpm/`。

## P-48 评测输入形态与审计对象必须校验，否则假数冒充结论

- **一手依据**（工具链行为，两条独立证据）：
  ① 把期望清单（`feature-manifest@1`）当 `--manifest` 传给 `eval_report.mjs`，
  完备度输出 `0.0%（0/15）`；换成探针结果 `features.json` 后同一命令输出 `100.0%（15/15）`；
  ② 工程目录被外层仓库 gitignore 时，`git -C <工程> status` 返回外层仓库改动，
  人工修复数报 `3 处`（`build.mjs`、`run_pipeline.mjs`、`results/` 目录）。
- **第二处证据**（实现事实）：`judgeFeatures` 以 `features[].status` 计数，
  期望清单无该字段；`countManualEdits` 直接调用 `git -C projectDir status`，
  git 会向上查找仓库，导致审计对象错位。
- **判别用途**：`manifestKind()` 三态判别（probe/expectation/none）；
  `isOwnRepo(toplevel, projectDir)` 要求 toplevel 等于工程目录。
  两者不满足均进 blocker —— 完备度“算不出来”与人工修复“审计不到”都不许放行。
- **核实方式**：`node scripts/eval_report.mjs --self-test`（E16/E17）；
  实跑“对结果目录复算”`eval_report.mjs --dir results/<run>/<id> --project <工程>`
  必须与 accept 时三个数字一致（前提：`provenance.json` 一并归档）。

## P-46 依赖 extends 已 final 的类（依赖源码不兼容，非业务代码错）

- **一手依据**（工具链行为，两条独立证据）：
  ① `l1_ollama` S4 实跑报
  `simple_icons-14.6.1/lib/src/icon_data.dart:4:30: Error: The class 'IconData' can't be extended outside of its library because it's a final class.`；
  ② 该包源码 `class SimpleIconData extends IconData`，而当前 Flutter 3.47 的
  `IconData` 为 `final class`（外部库不可继承）。
- **第二处证据**（环境事实）：升级目标 `simple_icons` 16.23.0 源码已移除子类，
  改为 `IconData(0x..., fontFamily:'SimpleIcons', fontPackage:'simple_icons')`
  静态常量；其 `environment.sdk: ">=2.12.0 <4.0.0"` 兼容 Dart 3.13，
  且工程调用点 `SimpleIcons.github` 在新版仍存在。
- **判别用途**：`parse_errors.mjs` 模式 `dart-final-class-dep` 识别该错误，
  与 P-45 业务代码自身不兼容区分开——这条靠升级依赖解决、零业务改动。
- **核实方式**：`node scripts/parse_errors.mjs --self-test`（P4 样例覆盖）；
  实跑升级后 `node scripts/build.mjs` 看 S4 通过、产出已签 hap。

## 社区适配检索三源 API 可用性（search_ohos_adaptation.mjs 的判据基础）

- **一手依据**（工具链行为，2026-11-11 实测，三源各自独立证据）：
  ① pub.dev：`GET https://pub.dev/api/packages/<name>` 免 token，返回
  `latest.pubspec.flutter.plugin.platforms`。实测 connectivity_plus 7.3.2 无 ohos 段；
  connectivity_plus_ohos 0.0.3 存在且 `platforms.ohos.pluginClass=ConnectivityPlusOhosPlugin`；
  不存在的包名返回 404。
  ② atomgit：搜索 API 与仓库详情 API 均要求 private-token（实测 401/403），
  但**组织仓库列表免 token**：`GET https://atomgit.com/api/v5/orgs/<org>/repos?type=public&page=N&per_page=100`
  返回数组自带 `path / default_branch / html_url / description`；
  `GET https://atomgit.com/api/v5/repos/<org>/<repo>/contents/pubspec.yaml?ref=<分支>`
  返回 base64 内容（★ ref 必须用仓库真实 default_branch，实测某仓库默认 main，
  用 master 取 404）；`git ls-remote <https clone url> HEAD` 免认证可达，拿 40 位 SHA。
  组织仓库命名规律 `fluttertpc_<插件名>`（cpf-flutter 实测）。
  ③ github：`GET https://api.github.com/search/repositories?q=<name>+ohos` 免 token，
  但未认证限速 10 次/分，超限返回 403（实测触发）；contents API 同样 base64。
  HarmonyCandies/connectivity_plus_ohos 的 pubspec 确有 platforms.ohos.pluginClass。
- **第二处证据**（实现事实）：两优先组织仓库全量翻页核实——cpf-flutter 与 oh-flutter
  均无 connectivity_plus 同名仓库（只有 connection_network_type 等近似名），
  故"atomgit 0 候选"是真实结果而非检索失败；github 403 时脚本标 degraded=true，
  不伪造候选（evidence 留原始 status）。
- **判别用途**：`detectOhosPlatform` 沿用 N1——必须落到 platforms.ohos.pluginClass
  或 dartPluginClass，名字像适配不算；`rankCandidates` 来源优先级
  atomgit-priority > pub.dev > atomgit > github，同核实状态下可 git 换源者优先
  （recommended 必须可直接换源，实测 hosted 包无 git 地址会被 apply 拒绝）；
  `summarizeDecision` 有已核实候选必须 mustAskUser=true。
- **核实方式**：`node scripts/search_ohos_adaptation.mjs --self-test`（S1–S17，
  含 N1 负向 S7、SSH 拒绝 S10/S11、git 优先 S16/S17）；
  实跑 `node scripts/search_ohos_adaptation.mjs --plugin connectivity_plus --out <dir>`
  逐源核对 evidence 里的 URL 与 status。

## 社区换源确认闸门与 git 依赖纪律（apply_community_override.mjs）

- **一手依据**（工具链行为 + 需求约定，两条独立证据）：
  ① 需求原文：搜到适配版**先询问操作人员**，选「是」才通过 git 引入，选「否」
  走本 skill 编码适配——选择权在操作人员，"优先"只是先搜先推荐，不是强制。
  ② 实测 E2E（临时工程 + connectivity_plus）：无 `--confirmed yes` / decision-file
  时输出 `confirmationRequired=true` 且 pubspec 逐字未动；确认后写入
  `dependency_overrides: connectivity_plus: git: {url, ref}`，备份落
  `.flutter-ohos/backups/`，provenance.json 记账；同 (url,ref) 重跑 action=unchanged；
  `--decline` 只写决定记录、指回 gen_bridge，不改 pubspec。
  decision-file `choice=no` 与插件名不匹配均拒绝（A15/A16 负向断言）。
- **第二处证据**（既有实测纪律）：git 依赖必须 HTTPS——SSH 形式炸 flutter_tools
  依赖解析（flutter 版本选取判据同源，见 doctor 的 repositoryUrl 打分）；
  `dependency_overrides` 无版本冲突时可能不生效（SKILL.md 阶段 2 陷阱），
  故输出强制带 followUp：`flutter pub deps --style=compact` 复核实际解析源。
- **判别用途**：`judgeConfirmation` 只认 `--confirmed yes` 或 decision-file
  （plugin 名匹配 + choice=yes）；`pickCandidate` 拒绝 verified=false（N1）；
  `gitDepFromCandidate` 拒绝无 git 地址的 hosted 候选；ref 非 40 位 SHA 显式告警。
- **核实方式**：`node scripts/apply_community_override.mjs --self-test`（A1–A19，
  含幂等 A2、重复键 A3、无确认 A14/A16、未核实 A9、hosted A12、顺序回归 A19）；
  A19 经变异测试验证（插入点改段首 → 红）；SA5 经变异测试验证
  （utils 自检删 fail 字段 → 红）。

## P-68 安装路径解析必须走 `fileURLToPath`，不能取 `URL.pathname`

- **一手依据**（工具链行为）：`new URL('file:///tmp/My%20Skills/%E9%B8%BF%E8%92%99/x.mjs').pathname`
  返回 `/tmp/My%20Skills/%E9%B8%BF%E8%92%99/x.mjs`；`fileURLToPath` 返回
  `/tmp/My Skills/鸿蒙/x.mjs`。前者做 `path.dirname` 后仍是 `%20` 形态，`readText` 必 ENOENT。
- **第二处证据**（代码级契约）：`shared/utils.mjs` 的 `isCliEntry` 已用 `fileURLToPath`
  并在★注释里明确禁止 `pathname`；`run_evals.mjs` 等入口用 `import.meta.dirname`。
  `gen_bridge.mjs` 是唯一漏网处。
- **核实方式**：`node scripts/gen_bridge.mjs --self-test` 的 PATH1/PATH2；变异验证——
  把 `defaultApiIndexDir` 改回 `pathname` → PATH1 红（实测 got 里同时出现
  `旧=/tmp/My%20Skills/...` 与 `新=/tmp/My%20Skills/...`）。
- **复现**：`node -e "console.log(require('node:url').fileURLToPath('file:///tmp/My%20Skills/x'))"`。

## P-69 索引 manifest 必须记录 SDK 版本，消费端必须与本机 SDK 比对

- **一手依据**（环境事实）：`<sdk>/default/sdk-pkg.json` 的 `data` 层给出
  `apiVersion/platformVersion/version/displayName`；旧结构只有
  `ets/oh-uni-package.json`。修复前仓库内 manifest 的键集合里没有 `sdk`。
- **第二处证据**（工具链行为）：`build_api_index.mjs --only camera` 修复后产出
  `sdk:{apiVersion:'26',platformVersion:'26.0.0',buildVersion:'26.0.0.105',
  compatibleSdkVersion:'26.0.0',displayName:'HarmonyOS 26.0.0',source:'default/sdk-pkg.json'}`；
  `gen_bridge` 对本机 SDK 比对后输出 `versionMatch:true, warning:null`。
- **核实方式**：`build_api_index --self-test` A9/A10（sdk-pkg 优先 / 旧结构回退），
  `gen_bridge --self-test` PROV1–PROV4（缺失 / 无 sdk / 同版本 / 异版本）。
- **复现**：`node scripts/build_api_index.mjs --sdk "$OHOS_SDK_HOME" --out /tmp/idx --only camera`
  后读 `/tmp/idx/_index-manifest.json` 的 `sdk` 字段。
