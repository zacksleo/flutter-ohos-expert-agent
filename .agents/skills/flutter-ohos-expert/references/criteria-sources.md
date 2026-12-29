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

## P-85 Pigeon codec 类型 id 漂移：通道同名也能 `Message corrupted`

- **一手依据**（代码级契约 + 运行时行为）：
  `wakelock_plus_platform_interface 1.7.0` 的 `lib/messages.g.dart` 里
  `ToggleMessage` 写 `buffer.putUint8(129)`、`IsEnabledMessage` 写 `buffer.putUint8(130)`；
  而 `wakelock_plus_ohos 0.0.3` 的 `ohos/.../WakelockApi.ets` 仍写 128/129。
  真机同时注册了两套通道名，调用 `WakelockPlus.enable()` 仍抛
  `FormatException: Message corrupted`（不是 `MissingPluginException`），
  说明通道已通、错在 codec 类型字节。
- **第二处证据**（运行时行为 + 语言契约）：
  ArkTS `stream.writeInt8(130)` 落成有符号 int8（0x82 → -126），
  适配包 `readValueOfType` 若只写 `switch (type) { case 128/129 }` 永远匹配不到 130。
  在 fork 中先 `type < 0 ? type + 256 : type` 归一化、并把写回 id 改成 129/130 后，
  同一条真机探针输出 `before=false afterEnable=true afterDisable=false`，无 FormatException。
- **判别用途**：`audit_adapter_surface.mjs` 对每个主包/适配包对提取
  Dart `buffer.putUint8(<id>)` 与 ArkTS `writeInt8(<id> | this.getByte(<id>))`，
  同名 Pigeon 类型 id 不一致 → `verdict=codec-type-mismatch`，项目级 `ok=false`。
  只有一侧出现的类型不算冲突（生成代码版本可能多/少类型）。
- **核实方式**：`node scripts/audit_adapter_surface.mjs --self-test` 的
  A14（负向：通道同名 + IsEnabled 130/128 → `codec-type-mismatch`）与
  A15（正例：ArkTS `-126` 归一化后为 130 → 无 mismatch）；
  真机复现命令见 `pitfall-catalog.md` P-85。

## P-86 Pigeon 通道名变量拼接：提取器只看实参字面量会漏掉主包侧通道

- **一手依据**（代码级契约）：
  `wakelock_plus_platform_interface 1.7.0/lib/messages.g.dart` 的通道名不是
  构造实参里的字面量，而是
  `'dev.flutter.pigeon....toggle$pigeonVar_messageChannelSuffix'` 先赋给
  `pigeonVar_channelName`，再传给 `BasicMessageChannel<Object?>(pigeonVar_channelName, ...)`。
  `extractBasicChannels` 取实参最后一个字符串字面量 → 拿到 `null`。
- **第二处证据**（工具链行为 + 运行时行为）：
  同一工程 `audit_adapter_surface --project plugin_lab2` 修复前
  `wakelock_plus` 判 `surface-gap`（`sharedChannels=[]`），但真机探针
  `before=false afterEnable=true afterDisable=false` 通过；新增
  `extractPigeonChannels` 后判 `channel-compatible`（`shared=2`），
  项目级 `ok` 由 false 变 true，与真机一致。
- **判别用途**：Pigeon 前缀字符串 `dev.flutter.pigeon.<...>` 是稳定的通道证据；
  `$suffix` 默认空串，正则截到 `$` 得到实际通道名。必须两侧都收，
  否则会重复出现"单边有通道"的假 `surface-gap`。
- **核实方式**：`node scripts/audit_adapter_surface.mjs --self-test` A16
  （变量拼接 + `$suffix` 截断 + 注释排除 + 去重）；真机证据见 P-85/P-86。

## P-87 MethodChannel 实现里的未捕获异常不会变成 Dart 错误

- **一手依据**（运行时行为）：`plugin_lab3` 探针 `network_info_plus.wifi`
  在缺权限时输出 `TIMEOUT after 12s`，hilog 无 `MissingPluginException`、
  无 `channel-error`；fork 的 `onMethodCall` 为 `async` 且无 `try/catch`。
  补 `try/catch` → `result.error(...)` 后同一探针立即返回真实数据。
- **第二处证据**（代码级契约）：引擎侧只有平台回 error envelope 才会在 Dart 侧
  抛 `PlatformException`；Dart Future 的完成依赖实现方回调 `result`，
  ArkTS 的 async 异常不会自动映射成 error envelope。
- **判别用途**：探针超时且无 channel-error 时，先查实现是否吞异常，再查权限。
- **核实方式**：真机日志与探针见 `pitfall-catalog.md` P-87。

## P-88 system_grant 权限按 HAP 声明生效

- **一手依据**（运行时行为）：宿主 `module.json5` 未声明
  `ohos.permission.GET_WIFI_INFO` 时 `network_info_plus` 全部超时；
  未声明 `ohos.permission.ACCELEROMETER` 时 sensors EventChannel 报
  `Permission denied.`。补进宿主清单并重装后两项均通过。
- **第二处证据**（运行时行为）：补权限后 sensors 探针由 `events=0` 变为
  `events=19 in 2500ms`，说明失败点是授权而不是传感器缺失。
- **判别用途**：编译通过 + 安装成功 + 调用 API 失败时，先核对宿主权限清单。
- **核实方式**：`pitfall-catalog.md` P-88 的修法命令与实测输出。

## P-89 EventChannel 激活期错误走 FlutterError.reportError

- **一手依据**（运行时行为）：探针只挂 `stream.onError` 时，日志已出现
  `PlatformException(error, Permission denied., null, null)`，探针仍输出
  `OK events=0`；接管 `FlutterError.onError` 后同一场景判失败。
- **第二处证据**（框架契约）：激活错误发生在 Dart 端 stream 建立之前，
  只能经全局错误处理器上报，`onError` 尚未挂上。
- **判别用途**：EventChannel 探针必须同时覆盖 `onError` 与 `FlutterError.onError`；
  计数为 0 但日志有该通道的 PlatformException 一律判失败。
- **核实方式**：`pitfall-catalog.md` P-89；探针模板在 `verify_device.mjs`。

## P-90 API 26 `@ohos.print` 无 cancelPrintJob

- **一手依据**（环境事实）：`@ohos.print.d.ts`（API 26）中不存在
  `cancelPrintJob`，`grep` 无命中；调用即编译报
  `Property 'cancelPrintJob' does not exist on type 'typeof print'`。
- **第二处证据**（工具链行为）：移除该调用后 `printing_ohos` 编译通过，
  `printing.info` 真机探针返回 `canPrint=true canRaster=true canShare=true`。
- **判别用途**：生成/修改 ArkTS 前先查目标 API 版本的 `.d.ts` 符号，
  不存在的能力改走"应用侧清理 + 提示用户操作系统面板"。
- **核实方式**：`pitfall-catalog.md` P-90。

## P-91 通道名常量：审计提取器必须回查字符串常量表

- **一手依据**（代码级契约）：`app_links_ohos` / `sensors_plus_ohos` 的
  ArkTS 用 `const X_CHANNEL = "..."` 定义通道名，构造调用只传标识符。
- **第二处证据**（工具链行为）：审计修复前 `pairs=4 gaps=2 ok=false`，
  修复后 `gaps=0 unknown=0 ok=true`，与真机 5/5 探针一致。
- **判别用途**：`sharedChannels=[]` 但真机同名字面量通道能通时，
  先查适配包是否用常量声明通道名。
- **核实方式**：`node scripts/audit_adapter_surface.mjs --self-test` A19/A20；
  真机侧见 `plugin_lab3` 日志。

## P-92 项目级 `ok` 必须把 `unknown` 计入失败

- **一手依据**（代码级契约）：`unknown` 的语义是"两侧都没有可判证据"，
  `surface-gap` 是"有证据证明缺"，二者都不算通过。
- **第二处证据**（工具链行为）：修复前汇总条件漏掉 `unknown`；
  修复后 A17 负向（unknown → `ok=false`）与 A18 正例（全绿仍 `ok=true`）同时通过，
  `plugin_lab2`/`plugin_lab3` 实跑未误伤（`unknown=0`）。
- **判别用途**：审计输出 `ok=true` 且 `unknown>0` 即为缺陷。
- **核实方式**：`node scripts/audit_adapter_surface.mjs --self-test` A17/A18。

## P-93 事件负载的数值类型：整数元素会让 Dart `cast<double>()` 抛错

- **一手依据**（语言/工具链事实 + 运行时行为）：
  `sensors_plus_platform_interface 2.0.2` 的 `method_channel_sensors.dart`
  对每个事件做 `event.cast<double>()`；StandardMessageCodec 按值是否为整数
  选择 int64/double。`dart` 实测 `1764000000000000.0 + 1e-11 == 1764000000000000.0`
  为 true（ULP=1），即旧的 `1e-11` epsilon 在时间戳量级上是空操作。
- **第二处证据**（运行时行为）：同一安装包冷启交替出现
  `OK events=19` 与 `FAIL _TypeError ... in type cast`；把时间戳 epsilon 改成
  `0.5` 后重装，3 轮采样 `events=46`、`ok=5 fail=0`。
- **判别用途**：ArkTS 侧向 EventChannel 发送数值列表前，逐元素确认"整数值会被
  编码成 int64"；Dart 侧若用 `cast<double>()`，整数元素即崩溃。
- **核实方式**：`pitfall-catalog.md` P-93；`/tmp/eps_proof.dart` 同款纯 Dart 断言。

## P-94 Dart 层平台白名单漏掉 ohos → 通道不可达

- **一手依据**（代码级契约）：`open_filex 4.7.0` 的 `open()` 在
  `!Platform.isIOS && !Platform.isAndroid` 分支内
  `throw UnsupportedError("Unsupported platform")`；MethodChannel `open_file`
  定义在 throw 之后，正常情况下永远走不到。`open_filex_ohos 4.7.0` 是
  标准联邦适配包（`implements: open_filex` + `pluginClass` + 同通道），
  README 要求主包保持 `4.7.0` —— 版本配对没问题，问题在主包 Dart 层。
- **第二处证据**（运行时行为）：`plugin_lab4` 冷启探针 FAIL 的栈落在
  `open_filex/src/platform/open_filex.dart` 平台分支；同批
  `connectivity_plus 5.0.2` 两探针全绿，排除设备因素。
- **修复依据**（环境事实）：oh-flutter 的 `sky_engine/lib/io/platform.dart`
  提供 `static final bool isOhos = (operatingSystem == "ohos")`，
  fork 主包时可以按 `Platform.isOhos` 分派。
- **判别用途**：审计输出 `dartPlatformGuards>0` → 主包 Dart 层先抛错，
  此时不要再去改适配包 ArkTS 通道。
- **核实方式**：`node scripts/audit_adapter_surface.mjs --self-test` A21–A27；
  工程级 `--project plugin_lab4` 报 open_filex 一条 guard、lab2/lab3 报 0 条。

## P-96 `implements:` 缺失 ≠ 必须换 import：由平台守卫 + 通道一致性决定

- **一手依据**（代码级契约）：`flutter_tts_ohos 4.2.5` 的 lib 为 0 字节，ArkTS 注册
  同名 `flutter_tts` 通道；`receive_sharing_intent_ohos 1.0.0` /
  `screen_capture_event_ohos 1.0.0` 同样无 `implements:`，通道名与主包逐字一致。
  `flutter_secure_storage_ohos 1.0.0` 则是含 `OhosOptions` 的完整副本。
- **第二处证据**（运行时行为）：lab5 三插件用主包 import 全部真机通过
  （`speak=1` / `initial=[]` / `isRecording=false`）；lab4 secure storage
  用主包 import 抛 `unsupported_platform`，换 import 后往返成功。
- **判别用途**：先看主包有无平台守卫（P-94）与通道是否一致，再决定 import；
  不能仅凭 `implements:` 缺失就要求业务改 import。
- **核实方式**：审计 `sharedChannels` + `pubspec.yaml` 的 `implements:` +
  `wc -c lib/*.dart`；真机日志见 lab4（01:04:44）与 lab5（01:10:03）。

## P-97 `fileIo` 只认裸路径：`file://` 前缀导致全部 `fileNotFound`

- **一手依据**（代码级契约）：`open_filex_ohos 4.7.0` 的 `processPath()`
  对绝对路径返回 `"file:/" + path`（单斜杠），对相对路径返回 `"file://" + path`，
  随后 `fileIo.openSync(this.filePath)`；`fileIo` 不解析这两种形态。
- **第二处证据**（运行时行为 + 环境事实）：探针同时输出
  `path=/data/storage/... exists=true`（Dart 侧文件确实存在），插件仍回
  `type=fileNotFound message=the file://data/... does not exists`。
  改成裸绝对路径后同一探针 `type=done`，hilog 出现
  `Received message from Dart over channel 'open_file'`。
- **判别用途**：`fileNotFound` 前先比对 Dart 侧 `exists`；两者矛盾即路径形态问题，
  不是权限、不是文件真不存在。
- **核实方式**：`pitfall-catalog.md` P-97；`plugin_lab4` 01:06:20 日志。

## P-98 `startAbility` 成功 ≠ 文件可读

- **一手依据**（运行时行为）：`plugin_lab4` 01:06:20 探针回 `type=done`，
  同一时刻 `MediaLibrary: CheckPermissionForOpenFile ... Permission Denied! err = -13`，
  阅读器 `com.huawei.hmos.hinotepad` 打不开该 `file://` URI。
- **第二处证据**（代码级契约）：插件 `startAbility()` 只在
  `context.startAbility(want)` 抛异常时改 `type`；Intent 被系统接受就报 `done`，
  不等待目标应用读取结果。
- **判别用途**：打开类探针必须"返回值 + 目标应用日志"双证据；
  只看 `type=done` 会把"目标应用读不到"记成通过。
- **核实方式**：`pitfall-catalog.md` P-98；hilog 同时含 `PROBE ... type=done`
  与 `Extension:{OpenFile...} permission deny: -13`。

## P-95 platform_interface 代差：装得上 ≠ 编得过

- **一手依据**（环境事实）：`connectivity_plus 7.3.2` 依赖
  `connectivity_plus_platform_interface ^2.1.0`，`connectivity_plus_ohos 0.0.3`
  声明 `^1.2.4`，约束无交集。
- **第二处证据**（工具链行为）：`connectivity_plus 6.0.0` 可解析但编译报
  `Stream<ConnectivityResult>` 不匹配 `Stream<List<ConnectivityResult>>`
  （旧接口单值返回）；降到 `5.0.2` 后 `flutter build hap` 通过，
  真机 `check=wifi`、`stream events=1`。
- **判别用途**：`install-blocked` 只挡"装不上"；装得上但返回类型漂移时，
  必须以编译错误为准，不能用 pub 求解成功替代。
- **核实方式**：`pitfall-catalog.md` P-95；`plugin_lab4` 三个版本的
  `flutter pub get` / `flutter build hap` 输出。

## P-99 `dart.library.io` 在鸿蒙为真：条件导入落到 Windows 实现

- **一手依据**（代码级契约）：`file_picker_ohos 1.0.1` 的
  `lib/src/file_picker.dart` 第 10 行为
  `if (dart.library.io) 'package:file_picker_ohos/src/windows/file_picker_windows.dart'`；
  `pubspec.yaml` 声明 `win32: ^4.1.3`、`image_picker: ^1.0.4`、`ffi: ^2.0.1`。
- **第二处证据**（工具链行为）：同一工程 `flutter build hap --debug` 报
  `win32-4.1.4/lib/src/guid.dart: Error: 'UnmodifiableUint8ListView' isn't a type`。
- **判别用途**：适配包声明 ohos 却把桌面 Dart 实现编进来，属于**编译期**必炸，
  与通道/权限无关；先修依赖再说其他。
- **核实方式**：`node scripts/audit_adapter_surface.mjs --project <工程>` 的
  `desktopLeaks`；自检 A40–A42。对 pub-cache 原版目录直接可复现
  `[conditional-import, dependency win32, dependency image_picker]`。

## P-100 联合插件方法名代差：通道同名 + `implements:` 仍会 `MissingPluginException`

- **一手依据**（代码级契约）：`gal 3.0.1` 的 `MethodChannelGal` 调
  `hasPermission` / `requestPermission`；`gal_ohos 1.0.0` 的 ArkTS 只 `case`
  `hasAccess` / `requestAccess`，`pubspec.yaml` 写 `implements: gal`。
- **第二处证据**（运行时行为）：真机
  `MissingPluginException(No implementation found for method hasPermission on channel gal)`；
  降级 `gal 2.3.3` 后 `hasAccess=true requestAccess=true saved=probe_lab6`。
- **判别用途**：`implements:` 保证"挂得上通道"，不保证"方法名一致"；
  版本对齐必须按方法面核，不按大版本号猜。
- **核实方式**：`audit_adapter_surface` 的 `channel-method-drift`（自检 A30/A31）；
  lab6 两轮真机日志。

## P-101 没有 `notImplemented()` 兜底 → Dart future 永久挂起

- **一手依据**（代码级契约）：`screen_capture_event_ohos 1.0.0` 的
  `onMethodCall` 只有 4 个 `case`，无 `default`，全文无 `notImplemented()`。
- **第二处证据**（运行时行为）：lab5 真机
  `[PROBE] FAIL screen_capture_event.storagePermission :: TIMEOUT after 20s`，
  同窗口无任何通道异常日志。
- **判别用途**：`TIMEOUT` 且方法名确实在 Dart `invokeMethod` 字面量里时，
  先查 ArkTS 的默认分支，别先查权限；`method-hang`(high) 与 `method-gap`(medium)
  的差别就在这个兜底上。
- **核实方式**：`hasNotImplementedFallback()` + 自检 A38（无兜底→hang）、
  A39（有兜底→gap）；lab5 工程级 `methodHangs: 1`。

## P-102 HAR 权限不合并进 HAP；`system_basic` 权限需签名 ACL

- **一手依据**（环境事实）：`screen_capture_event_ohos 1.0.0/ohos/src/main/module.json5`
  只有 `name/type/deviceTypes`，无 `requestPermissions`；lab5 entry 只声明了
  `ohos.permission.INTERNET`。
- **第二处证据**（运行时行为 + 工具链行为）：hilog
  `[IsPermissionRequestedInHap]Can not find permission: ohos.permission.READ_IMAGEVIDEO`；
  补声明后 `hdc install -r` 返回
  `code:9568289 error: install failed due to grant request permissions failed`。
- **判别用途**：`requestPermissionsFromUser` 无声无息不弹窗 = 权限没声明；
  声明后装不上 = 该权限需要 ACL。两种都是"没弹窗"，处置完全不同。
- **核实方式**：lab5 2026-11-25 01:21:20 日志 + 一次安装失败输出；
  `grep -n requestPermissions` 检查 HAR/HAP 两侧 module.json5。

## P-103 插件实例上的 `getContext(this)` → NAPI 断言、系统亮度恒 null

- **一手依据**（代码级契约）：`screen_brightness_ohos 2.1.4` 在
  `onAttachedToEngine` 里调 `settings.getValueSync(getContext(this), ...)`；
  同文件声明 `abilityPluginBinding` 但未实现 `AbilityAware`，不存在
  `onAttachedToAbility`。`getContext` 是 ArkTS 全局函数，参数必须是 UIAbility /
  AbilityContext 对象（SDK `@ohos.window.d.ts` / 引擎 `AbilityPluginBinding.getAbility(): UIAbility`）。
- **第二处证据**（运行时行为）：真机 hilog
  `ScreenBrightnessOhosPlugin --> Error: assertion (valueType == napi_object) failed: Wrong argument[0] type. Object expected.`
  + Dart `PlatformException(-9, value returns null)`；fork 用 `binding.getAbility().context`
  后 `system=0.4980392156862745`。
- **判别用途**：`plugin-context-misuse`（high）静态命中两类写法：
  `getContext(this)`、以及引用 `abilityPluginBinding` 却无 `onAttachedToAbility`。
- **核实方式**：`detectPluginContextMisuse()` + 自检 A43（命中）/ A44（页面不误伤）/
  A45（`ability.context` 正确写法不误伤）；lab7 2026-11-25 01:37–01:38 日志。

## P-104 多 EventChannel 的 `setStreamHandler` 挂错实例

- **一手依据**（代码级契约）：`screen_brightness_ohos 2.1.4` 第 96 行
  `systemScreenBrightnessChangedEventChannel.setStreamHandler(this.applicationScreenBrightnessChangedStreamHandler)`；
  第 99 行 application channel 又挂同一个 handler；`systemScreenBrightnessChangedStreamHandler`
  创建后无任何引用。
- **第二处证据**（静态可复跑）：`grep -nE "setStreamHandler|StreamHandler\\("` 输出三个
  handler 创建点 + 两个挂载点，system channel 的 handler 名与 channel 名语义不一致。
- **判别用途**：订阅式接口（亮度/传感器/电量变化流）收不到事件时，先核对
  channel 与 handler 的绑定关系，不要先怀疑系统不发事件。
- **核实方式**：lab7 fork 修正后编译运行；`grep` 命令可对任意适配包复跑。

## P-105 `resetApplicationScreenBrightness` 在 PC 上不回到系统亮度

- **一手依据**（代码级契约）：SDK `@ohos.window.d.ts` 明确
  `setWindowBrightness(-1)` = "reverts to the system brightness"；插件实现
  `this.mainWindow?.setWindowBrightness(-1)` 未 await，且 `application` getter 直接读
  `getWindowProperties().brightness`。
- **第二处证据**（运行时行为）：两轮真机往返
  set 0.5 → reset 0.498（127/255）、set 0.3 → reset 0.298（76/255），
  `hasApplicationScreenBrightnessChanged=true`；fork 维护 override 后
  `hasChangedAfterReset=false` 且 `application == system`。
- **判别用途**：凡是"set/reset 成对"的 API，探针必须断言 reset 后读回值等于初始系统值；
  只断言"reset 返回成功"会把 P-105 判成绿。
- **核实方式**：lab7 2026-11-25 01:34 / 01:37 两轮日志；SDK 文档原文；
  `grep setWindowBrightness`。

## P-106 无马达 PC 上 `hasVibrator()=true`，真实操作才暴露 14600101

- **一手依据**（代码级契约）：`vibration_ohos 0.0.3` 的 `hasVibrator()` 只判
  `device_info_plus_ohos.isPhysicalDevice`；`vibration 3.0.0` 的
  `hasAmplitudeControl()` / `hasCustomVibrationsSupport()` 直接返回 false，
  不委托平台实现。
- **第二处证据**（运行时行为）：lab7
  `hasVibrator=true` + `vibrate()` → `PlatformException(14600101, Device operation failed.)`，
  hilog `MiscdeviceService: No vibration found`；未声明 `ohos.permission.VIBRATE` 时
  同一调用报 `201 Permission denied`。
- **判别用途**：能力布尔值一律配真实操作探针；`201` 与 `14600101` 分别对应
  "权限没声明"与"设备没有振动器"，不能合成一个"不支持"。
- **核实方式**：lab7 两轮真机（有/无 VIBRATE 声明）；entry `module.json5` 对比。

## P-107 `Default*Platform` 兜底实现被当成待实现接口

- **一手依据**（代码级契约）：`local_auth_platform_interface 1.1.0`
  `lib/local_auth_platform_interface.dart:19` 定义
  `abstract class LocalAuthPlatform extends PlatformInterface`，
  并在同文件把 `static LocalAuthPlatform _instance = DefaultLocalAuthPlatform();` 作为默认值；
  `lib/default_method_channel_platform.dart:17` 是
  `class DefaultLocalAuthPlatform extends LocalAuthPlatform`。
  兜底实现 `extends` 接口本身，不是接口定义。
- **第二处证据**（静态可复跑）：lab8 `audit_adapter_surface.mjs` 修复前输出
  `ok=false gaps=1 missingInterfaces=["DefaultLocalAuthPlatform"]`，
  而 `adapterHandledMethods` 已覆盖 `LocalAuthPlatform` 的 5 个方法、`methodDrifts=0`。
  `grep -rn "class .*Platform extends .*Platform" <iface>/lib` 可直接复现两者共存。
- **判别用途**：适配包被判 `surface-gap` 且 `missingInterfaces` 全是 `Default*` 前缀时，
  先怀疑审计把兜底实现算成接口，而不是先去补一个实现类。
- **核实方式**：`extractPlatformInterfaceClasses()` 只剔除"extends 的基类已在候选集中"的类；
  自检 A50（真实形状）/ A51（审计链路落 `interface-complete`）/ A52（不误删）三向锁定；
  lab8 修复前后同一工程输出对比。
- **边界**：判据只用"继承关系"这一条结构证据，不用 `Default` 前缀命名 ——
  命名各包不一致，靠前缀会漏掉 `BiometricFallbackPlatform` 这类写法（A50 已覆盖）。

## P-108 探针按记忆里的最新 API 写，与锁定版本不符

- **一手依据**（代码级契约）：`local_auth 3.0.2` 公开面
  `lib/src/local_auth.dart` 只有 `canCheckBiometrics`（getter）、`getAvailableBiometrics()`、
  `isDeviceSupported()`、`stopAuthentication()`、
  `authenticate(localizedReason:, biometricOnly:, persistAcrossBackgrounding:)`；
  它依赖的 `local_auth_platform_interface 1.1.0` 已是新名
  （`deviceSupportsBiometrics` / `getEnrolledBiometrics` / `AuthenticationOptions`）。
- **第二处证据**（运行时行为）：lab8 `flutter run` 的 kernel 编译期报错
  `Couldn't find constructor 'AuthenticationOptions'`、
  `The method 'deviceSupportsBiometrics' isn't defined for the type 'LocalAuthentication'`、
  `No named parameter with the name 'options'`，`Target kernel_snapshot_program failed`。
- **判别用途**：`Couldn't find constructor` / `isn't defined for the type` 这类**编译期**
  Dart 类型错误一律先归因为探针与锁定版本错配（适配包还没运行），不要先怀疑插件。
- **核实方式**：`grep -n "Future<\| get " ~/.pub-cache/hosted/*/local_auth-3.0.2/lib/src/local_auth.dart`
  可复跑；lab8 改 API 后同一工程编译通过。

## P-109 签名 profile 的 bundleName 必须与 `app.json5` 一致

- **一手依据**（工具链行为）：lab8 复用 lab7 的 signingConfigs，`SignHap` 报
  `00303074 Configuration Error: The bundleName in app.json5/hvigorfile.ts does not match
  the bundleName in the generated SigningConfigs.`
  同一工程把 `AppScope/app.json5` 的 bundleName 改为 profile 绑定的值后构建通过。
- **第二处证据**（环境事实）：HAP 签名把 bundleName 纳入签名材料；profile 在生成时绑定
  bundleName，DevEco 生成 profile 的流程要求填入工程 bundleName。
- **判别用途**：`00303074` 一律先比对 `app.json5` 与签名 profile 的 bundleName；
  与证书/密码类错误（`003030xx` 其他尾号）区分开。
- **核实方式**：lab8 构建日志（改前失败 / 改后 `Built build/ohos/hap/entry-default-signed.hap`）；
  静态比对 `app.json5` 与 profile 解析结果，可脚本化（尚未实现）。

## P-110 `share_plus_ohos` 的 systemShare 面板对第三方应用返回 202

- **一手依据**（代码级契约）：`share_plus_ohos 1.0.0` 导入
  `@hms.collaboration.systemShare`，走系统分享面板；该 kit 属于系统应用能力。
- **第二处证据**（运行时行为）：lab8 真机返回
  `raw="SHARE_FAILED: 202: Called by non-system application."`，
  hilog `SystemShareNapi ... Is not system call`、`ShowCallback# failed, argv[0] - 6`。
  插件把失败映射成 `ShareResultStatus.dismissed`，只有 `raw` 保留错误码。
- **判别用途**：分享无 UI 且 `status=dismissed` 时先看 `raw`；含 `202` / `SHARE_FAILED`
  即系统拒绝，不要当用户取消。`dismissed` 单独不能作为通过证据。
- **核实方式**：lab8 `flutter run` 探针输出（`/tmp/plugin_lab8_run4.log`）；
  `audit_adapter_surface.mjs` 的 `SYSTEM_ONLY_APIS` 静态命中该导入，自检 A53/A54 锁定。

## P-111 `local_auth_ohos.isAvailable()` 用 catch 吞掉 UserIAM 错误码

- **一手依据**（代码级契约）：`local_auth_ohos 1.0.0` 的 `isAvailable()` 为
  `try { ... } catch { return false; }`，catch 中无日志、无错误码透出。
- **第二处证据**（运行时行为）：lab8 真机 PC 上
  `isDeviceSupported=false / canCheckBiometrics=false / biometrics=[]`，
  `authenticate` 抛 `LocalAuthException(code noCredentialsSet, ...)`；
  能力全 false 与"确实无生物识别"在返回值上不可区分。
- **判别用途**：能力查询全 false 时查 hilog 的 UserIAM 错误码
  （`12500005` / `12500006` / `12500010`）；源码 `catch { return false; }` 无日志即吞码形状。
- **核实方式**：lab8 探针 6 条（`ok=5 fail=1`）；
  `audit_adapter_surface.mjs detectCapabilityErrorSwallow()` 输出 `capabilityWarnings=1`，
  自检 A55（真实形状告警）/ A56（有日志不告警）锁定。

## P-112 `permission_handler_ohos 0.0.8` 是独立插件，不是 `permission_handler` 的联邦实现

- **一手依据**（代码级契约）：`permission_handler_ohos` 的 pubspec 无
  `flutter.plugin.implements: permission_handler`；ArkTS 通道为
  `com.harmonycandies.permission_handler_ohos`，与主包的
  `flutter.baseflow.com/permissions/methods` 不同；Dart 层不引用主包
  `PermissionHandlerPlatform`、也不 `setPermissionHandlerPlatform.instance`。
- **第二处证据**（运行时行为）：lab9 真机，主包
  `PermissionHandler().checkPermissionStatus(Permission.camera)` 抛
  `MissingPluginException(No implementation found for method checkPermissionStatus on channel flutter.baseflow.com/permissions/methods)`；
  同一次运行里 `PermissionHandlerOhos.checkPermissionStatus(...)` 正常返回
  `PermissionStatusOhos.denied(-1)`。
- **判别用途**：名带 `_ohos` 不等于联邦实现。三处并查（pubspec `implements` /
  platform interface 引用 / 通道名），都不成立即独立插件，必须改调用 API 或补桥接层。
- **核实方式**：`grep -n "implements\|plugin:" ~/.pub-cache/hosted/*/permission_handler_ohos-0.0.8/pubspec.yaml`；
  对照 `permission_handler_ohos` 的 `MethodChannel` 名；
  `audit_adapter_surface.mjs <工程> --json` 输出 `standalone-adapter` 告警。
  自检 A59（真实形状告警）/ A60（`implements: true` 或空方法集不告警）锁定。

## P-113 `permission_handler_ohos.checkPermissionStatus` 无法区分"未声明 / 非法权限名 / 已声明被拒"

- **一手依据**（代码级契约）：适配包把 ArkTS `checkAccessToken` 的 `int` 直接映射成枚举，
  该 API 只返回 `0`（granted）/ 负数（denied）；`PermissionStatusOhos.invalid(2)`
  只可能出现在 `requestPermissions` 的 `authResults` 回包里，查询路径没有来源。
- **第二处证据**（运行时行为）：lab9 真机三次查询返回同值 ——
  `ohos.permission.CAMERA → -1`、`ohos.permission.MICROPHONE → -1`、
  `not.a.permission → -1`，全部 `denied`。
- **判别用途**：`checkPermissionStatus` 返回 `denied` 时不能推断"用户拒绝"，
  更可能是 HAP 未声明或权限名拼错。要么对照 `module.json5`，要么走 `requestPermission`
  看是否返回 `invalid(2)`。
- **核实方式**：lab9 探针三条（见 `/tmp/plugin_lab9_run2.log`）；
  静态读适配包 `checkPermissionStatus` 实现确认只有 `0/-1` 两分支。
  可自动化程度：部分（映射可静态查，"是否声明"需读 HAP 清单，未脚本化）。

## P-114 `audit_adapter_surface` 把 `lib/src/legacy/` 的平台白名单当成主线守卫

- **一手依据**（代码级契约）：`webview_flutter 4.14.1` 的
  `lib/src/legacy/webview.dart` 含 `default: throw UnsupportedError(...)`，
  这是旧版 API 的平台分派；现代表面 `WebViewController` 不经过该文件。
- **第二处证据**（工具链行为）：修复前 lab9 审计
  `webview_flutter → dart-platform-guard`（证据 `line 157: throw UnsupportedError(`）；
  修复后同一工程 `→ interface-complete`，同工程真机 `title="probe_lab9"` 正常。
- **判别用途**：审计报 `dart-platform-guard` 但证据文件含 `/legacy/` 段时先跑现代 API 探针，
  真机能用即为审计假阳性。
- **核实方式**：`node scripts/audit_adapter_surface.mjs <工程> --json`
  修复前后对比；`--self-test` 的 A57（legacy 守卫不命中）/ A58（非 legacy 主线守卫仍命中且带来源文件）锁定。

## P-115 `webview_flutter_ohos.evaluateJavascript` 早于 controller attach → `channel-error`

- **一手依据**（代码级契约）：`WebViewHostApiImpl.evaluateJavascript` 未调用
  `waitControllerAttached()`（`clearCache` / `scrollTo` 有）；生成的 Pigeon handler
  无 try/catch，未 attach 时同步异常逃出 `onMessage`，原生不 `reply`。
- **第二处证据**（运行时行为）：lab9 首轮 `loadHtmlString` 未 await 立即求值，
  `PlatformException(channel-error, Unable to establish connection on channel.)`，
  栈顶 `WebViewHostApi.evaluateJavascript (.../ohos_webview.g.dart:762)`；
  第二轮 `await loadHtmlString` + 延迟 3s 后 `title="probe_lab9"` 成功。
- **判别用途**：WebView JS 求值报"通道连不上"先怀疑 attach 时序，不要先查插件注册；
  延迟重试成功即可确认。
- **核实方式**：两轮真机日志 `/tmp/plugin_lab9_run.log`（失败）与
  `/tmp/plugin_lab9_run2.log`（成功）对比；源码 `grep -n waitControllerAttached` 确认方法缺失。
  可自动化程度：部分（探针模板可固定"先 await load 再求值"，插件侧修复需改适配包）。

## P-116 ohos Flutter 3.50 的 `pub get` 不校验依赖包 SDK 上界

- **一手依据**（工具链行为）：`permission_handler_ohos 0.0.8` 的 `environment.sdk`
  为 `>=2.19.6 <3.0.0`，本机 Dart `3.14.0`，`flutter pub get` 仍成功
  （`+ permission_handler_ohos 0.0.8` / `Changed 10 dependencies!`）。
- **第二处证据**（工具链行为）：最小工程 `/tmp/sdkprobe2`（path 依赖）与
  `/tmp/sdkprobe3`（hosted 依赖）两次 `pub get` 均 `EXIT=0`，`pubspec.yaml` 的
  `environment.sdk: ^3.14.0`。
- **判别用途**：SDK 上界 `<3.0.0` 不是硬门槛；真正门槛是包内是否用了 Dart 3 已移除的 API
  与降级语言的编译结果，必须以 `flutter build hap` 为准。
- **核实方式**：`/tmp/sdkprobe2`、`/tmp/sdkprobe3` 的 `pub get` 输出；
  可脚本化（构造最小工程跑 `pub get`，断言退出码与 resolutions）。

## P-117 `record_ohos` 1.0.0 的 `hasPermission` / `isEncoderSupported` 硬编码 true

- **一手依据**（代码级契约）：适配包 `MethodCallHandlerImpl.ets`（`record_ohos 1.0.0`）中
  `case "hasPermission": result.success(true); break;`、
  `case "isEncoderSupported": result.success(true); break;`，
  两条分支都不调用 `abilityAccessCtrl` 的 `checkAccessToken`，也没有 `requestPermission` 入口。
- **第二处证据**（运行时行为）：lab10 真机
  `bm dump -n com.example.plugin_lab7` 显示 `reqPermissionStates = [0, -1]`（MICROPHONE 未授予），
  Dart 侧仍拿到 `hasPermission=true`、`start` 返回成功但文件 0 字节；
  外部 `atm perm -g -i <accessTokenId> -p ohos.permission.MICROPHONE` 后
  `reqPermissionStates` 变 `[0, 0]`，同一份代码 AAC 31593 字节 / WAV 16579 字节成功。
  未授权时 hilog 有 `SetAudioSource failed, error: 201` 与 `errCode: 5400102`。
- **核实方式**：静态读适配包 handler 源码；真机 `bm dump` 前后对比 + 两轮录音落盘字节数
  （`/tmp/hilog10_run4.txt` 授权前、`/tmp/hilog10_run5.txt` 授权后）。
  可自动化（静态）：`audit_adapter_surface` A61/A62 检测 `hardcoded-capability-true`。

## P-118 `result.error` 第二参/第三参塞裸对象 → Dart 侧 `__proto__` 解码错误

- **一手依据**（代码级契约）：`record_ohos 1.0.0` 的 `RecorderWrapper.ets` 中
  `result.error(this.TAG + " record", e.message, e.cause)` 等多处把 `e.message` / `e.cause`
  直接作为 `StandardMethodCodec` 的 message/details；`catch (e)` 的 `e.cause` 可能为 `undefined`。
- **第二处证据**（运行时行为）：lab10 真机 Dart 侧
  `PlatformException(RecorderWrapper record, Cannot read property __proto__ of undefined)`，
  真实错误码（201/5400102）完全丢失。
- **核实方式**：静态检索 `result.error(` 实参；真机日志中的 PlatformException message
  与适配包代码逐行对应。可自动化（静态）：A63/A64 输出 `unsafe-error-message` / `unsafe-error-detail`。

## P-119 `isRecording` / `isPaused` 对未创建的 recorder 直接非空断言

- **一手依据**（代码级契约）：`RecorderWrapper.ets` 中
  `isRecording(result) { result.success(this.recorder!.isRecording) }`，
  同方法无 null 守卫、无 try/catch；同文件 `getAmplitude` / `stop` 先判 null，是对照写法。
- **第二处证据**（运行时行为）：lab10 探针在 `AudioRecorder()` 后第一句就调 `isRecording()`，
  得到 `PlatformException(error, Cannot read property isRecording of null, null,
  at isRecording record_ohos (RecorderWrapper.ets:94:35))`。
- **核实方式**：静态读 wrapper 方法；真机异常栈精确到 `RecorderWrapper.ets:94:35`。
  可自动化（静态）：A65/A66 输出 `null-assert-deref`。

## P-120 审计假阳性：主包 `ios.*` 方法算缺口、孤立 `getContext(this)` 判死

- **一手依据**（工具链行为）：修复前 `audit_adapter_surface` 对 lab10 输出
  `record → channel-method-drift`（缺 `ios.manageAudioSession` 等方法）与
  `plugin-context-misuse`，`ok=false`；修复后同一工程 `ok=true`，`runtimeSafetyWarnings=11`。
- **第二处证据**（运行时行为）：同工程在 `atm` 授权后录音真实成功（31593 / 16579 字节），
  证明 verdict 的 `ok=false` 是假阳性；缺失方法名均带 `ios.` 前缀，只会在 iOS 执行。
- **核实方式**：`node scripts/audit_adapter_surface.mjs --project <lab10> --json` 修复前后对比；
  `--self-test` 的 A67（warning 不改 verdict）、A68（孤立 `getContext(this)` 降 advisory）、
  A69（平台前缀过滤）锁定行为。可自动化：是。

## P-121 主包新版 + 旧适配包：`pub get` 过、kernel 编译炸（platform_interface 跨 minor 破坏性改动）

- **一手依据**（工具链行为）：`/tmp/geo14a`（`geolocator: 14.1.2` + `geolocator_ohos: 0.0.3`，
  无 override）`flutter pub get` 退出 0，`flutter build hap --debug` 退出 1，输出
  `position_ohos.dart:73:18: Error: The argument type 'DateTime?' can't be assigned to
  the parameter type 'DateTime'.`（`/tmp/geo14_build.log`）。
- **第二处证据**（代码级契约）：pub cache 里 `geolocator_platform_interface-4.1.1` 与 `-4.4.1`
  的 `lib/src/models/position.dart` diff：`final DateTime? timestamp;` → `final DateTime timestamp;`；
  适配包 `pubspec.yaml` 声明 `geolocator_platform_interface: ^4.1.0`（caret 放行 4.4.x），
  而 `geolocator 14.1.2` 要求 `^4.4.0` —— 两边能同时解析，源码契约却不兼容。
- **判别用途**：`pub get` 成功不代表能编译；kernel 报可空→非空类型错且文件在 `*_ohos-*`
  里时，先比对两边对 interface 包的最低版本，再决定回退主包还是 fork 适配包。
- **核实方式**：`/tmp/geo14a` 复跑；`/tmp/geo14_build.json` 过 `parse_errors.mjs` 命中
  `adapter-interface-drift`（`matched=1, unknown=0`）。可自动化：是（P9 自检锁分类优先级）。

## P-122 `Geolocator.getCurrentPosition()` 与适配包 settings 子类断言冲突

- **一手依据**（运行时行为）：lab11 真机 `/tmp/plugin_lab11_run2.log`：
  `FAIL geolocator.getCurrentPosition.applevel :: _AssertionError:
  'package:geolocator_ohos/src/location/location.dart': Failed assertion: line 97 pos 7:
  'locationSettings == null || locationSettings is CurrentLocationSettingsOhos'`；
  同轮 `geolocator.getCurrentPosition.ohosSettings :: lat=31.24650087 lon=120.78749992
  acc=5000.0` 成功（`ALL DONE results=18 fails=1`，唯一 FAIL 即此条）。
- **第二处证据**（代码级契约）：`geolocator 12.0.0` 的 `lib/geolocator.dart:116` 在非
  Android 平台构造基类 `LocationSettings`；`geolocator_ohos 0.0.3` 的 `location.dart:97`
  与 `:162` 分别断言 `is CurrentLocationSettingsOhos` / `is LocationSettingsOhos`。
  两份源码的契约在"应用层默认入口"这一条上直接矛盾。
- **判别用途**：`_AssertionError` 指向适配包 `location.dart` 且消息是
  `should be CurrentLocationSettingsOhos` 时，与权限无关（权限用 `bm dump` 的
  `reqPermissionStates` 独立确认：大致位置 `[0,0,-1]`、精确位置 `[0,0,0]`）。
- **核实方式**：真机日志 + 两份 pub cache 源码逐行对照。可自动化：是（静态）：
  `audit_adapter_surface` A70/A71 的 `strict-settings-subtype-assert`；
  lab11 实测报 2 条（`location.dart:98`、`:162`），verdict 仍 `interface-complete`。

## P-112 变体 适配包 Dart/ArkTS 两侧通道名不一致（`adapter-channel-split`）

- **一手依据**（运行时行为）：lab12 真机三轮 —— `/tmp/plugin_lab12_run.log`
  原样依赖 `main.*` 三条 `MissingPluginException`、`ohos.*` 四条 OK（4/7）；
  `/tmp/plugin_lab12_run2.log` **只改 ArkTS 一侧**后翻转为 `main.*` 三条 OK、
  `ohos.*` 四条 `MissingPluginException`（3/7）；`/tmp/plugin_lab12_run3.log`
  两端都改成 `flutter_timezone` 后 7/7 全 OK。
- **第二处证据**（代码级契约）：适配包 `lib/flutter_timezone_ohos.dart` 的
  `MethodChannel('flutter_timezone_ohos')` 与
  `ohos/.../FlutterTimezoneOhosPlugin.ets` 的 `new MethodChannel(..., 'flutter_timezone_ohos')`
  是两处独立硬编码；主包 `flutter_timezone 5.1.1` 用 `flutter_timezone`，
  且该包 `pubspec.yaml` 的平台表里没有 `ohos`（无 platform interface，走不到联邦注册）。
- **判别用途**：合并后的适配包通道集合里两个名字都在，`shared` 判据会给出
  `channel-compatible`/`ok=true`；只有按来源（Dart 侧 / ArkTS 侧）拆开比对、
  发现**交集为空**时才能判"必有一侧不可用"。这也解释了为什么"半边修好"的
  工程能编译、能启动、看上去"通道通了"却有一半 API 全挂。
- **核实方式**：`audit_adapter_surface.mjs --project plugin_lab12` 在两端对齐时
  `ok=true, channelSplitWarnings=0`；把 Dart 侧改回 `_ohos` 后同命令
  `ok=false` 且命中 `adapter-channel-split`（两侧通道名都写进证据）。
  自检 A72/A73 锁正负例；可自动化：是（静态）。

## P-123 `startAbility()` 返回 Promise：同步 try/catch 与 `e.code =` 赋值（open_file_ohos 1.0.0）

- **一手依据**（运行时行为）：lab13 原样依赖 `/tmp/plugin_lab13_run.log` 7/7 全回
  `type=ResultType.done`，但同轮 `/tmp/hilog13_run1.txt` 里三次
  `AMS [implicit_start_processor.cpp935]get targetAppInfo failed`，且
  `uitest dumpLayout` 顶层 root 始终是自己的 bundle —— "成功"没有任何前台证据。
- **第二处证据**（代码级契约）：适配包 `OpenFileOhosPlugin.ets` 的 `startAbility()`：
  `try { this.ability?.context.startAbility(want); } catch (error) { ... if (e.code = CAN_NOT_MATCH_ANY_COMPONENT) ... }`
  后无条件 `this.onResult(ResultType.done, "done")`。`startAbility` 的 d.ts 声明返回
  `Promise<void>`，同步 catch 无法观察 reject；`=` 使分支恒真。
- **对照实验**：fork 改成 `.then(() => done).catch((e) => e.code === CAN_NOT_MATCH_ANY_COMPONENT ? noAppToOpen : error)`
  并显式处理 `ability == null` 后，`/tmp/plugin_lab13_run3.log` 中 TXT 用例真正拉起
  `com.huawei.hmos.hinotepad`（hilog `Request scene container session activation, name: EntryAbility/com.huawei.hmos.hinotepad`）。
- **判别用途**：插件回 `done` 但前台没有任何目标应用时，先看 hilog 的
  `implicit_start_processor`；再到适配包源码确认 Promise 是否被观察。
- **核实方式**：`audit_adapter_surface.mjs` 的 `detectRuntimeSafetyIssues` 对 pub cache 里
  原样 `open_file_ohos-1.0.0` 输出三条：`unobserved-start-ability`（line 145）、
  `assignment-in-condition`（`e.code = CAN_NOT_MATCH_ANY_COMPONENT`）、`wildcard-mime-want`
  （`"*/*"` line 95）；fork 版本输出空数组。自检 A74/A74b/A75；可自动化：是（静态）。

## P-124 Want `type` 传通配 MIME：BMS 拒绝匹配但 Promise 仍 resolve

- **一手依据**（运行时行为）：lab13 `/tmp/hilog13_run2.txt`：
  `default_app_mgr.cpp:IsSpecificMimeType:997 specific mimeType not allow contains *` +
  `implicit_start_processor.cpp935 get targetAppInfo failed`；
  `/tmp/lab13_after3.json` 读到系统面板文案 `选择打开方式` / `仅此一次` / `始终`，
  而 `main.open.png.explicitType`（`type: 'image/*'`）返回的却是 `done`。
- **第二处证据**（对照实验 + 代码级契约）：同一份 HAP、同一文件，只把 `type` 换成
  `image/png`，`/tmp/hilog13_run3.txt` 出现 `Request scene container session activation,
  name: MainAbility/com.huawei.hmos.hipreview`，`uitest dumpLayout` 顶层 root 变为
  `com.huawei.hmos.hipreview/MainAbility`。`default_app_mgr.cpp` 的
  `IsSpecificMimeType` 明确拒绝含 `*` 的 type —— 这是 BMS 的契约，不是偶发。
- **判别用途**：`done` + `specific mimeType not allow contains *` = 通配类型问题，
  与文件是否存在、权限都无关（缺失文件在更早的 `isFileAvailable` 就被拦成 `fileNotFound`）。
- **核实方式**：fork 的 `normalizeType()` 按扩展名把 `image/*` 收窄成 `image/png`、
  未知扩展名退回 `application/octet-stream`；`/tmp/plugin_lab13_run4.log` 9/9 PASS，
  `/tmp/hilog13_run4.txt` 两条关键日志计数均为 0，`/tmp/lab13_after4.json` 顶层 root =
  `com.huawei.hmos.hipreview/MainAbility`。自检 A76；可自动化：是（静态）。

## P-125 `catch (e)` 假设 BusinessError：OHOS `createPixelMap` 以裸字符串拒绝（flutter_image_compress_ohos 0.0.3+1）

- **一手依据**（运行时行为）：lab14 `/tmp/hilog14_run2.txt`：
  `JSAPP: compressWithFile failed, code is undefined, message is undefined`，
  同轮 `/tmp/plugin_lab14_run2.log` Dart 侧
  `CompressError(code=undefined, msg=CompressError(undefined): compressWithFile)`。
  加入诊断日志后 `/tmp/plugin_lab14_run3.log` / 对应 hilog 显示
  `raw=ctor=String keys=[0,1,2,...] json="Bad source. e.g.,..."` —— 拒绝值是**字符串**。
- **第二处证据**（代码级契约 + 设备日志）：适配包 `tryAgain` 的
  `catch (e) { ... result.error(`${e.code}`, call.method, `${e.message}`); }` 与
  `ImageSource: [ImageSource]get valid image status fail on create pixel map, ret:62980111.`
  同时出现：底层确实抛了带 `62980111` 的失败，但 ArkTS 收到的对象没有 `code`/`message`。
  另对不存在文件 `image.createImageSource(path)` 返回 `undefined`，解引用抛
  `TypeError: Cannot read property createPixelMap of undefined`（`/tmp/hilog14_run1.txt`）。
- **对照实验**：fork 中给 `createImageSource` 加 `== null` 守卫、把 `createPixelMap` /
  `packing` 分别包成 `decode_failed` / `encode_failed`、并用
  `e.message != null ? e.message : String(e)` 归一化后，
  `/tmp/plugin_lab14_run5.log` 8/8 PASS，`missing.file` 与 `corrupt.jpeg` 都回
  `code=decode_failed`，message 分别带 `createImageSource(...) returned null/undefined`
  和原始 `Bad source...`；`/tmp/hilog14_run5.txt` 的 `code is undefined` 计数为 0。
- **判别用途**：hilog 出现 `code is undefined` + `ctor=String` 时，问题在错误处理层
  （把非 BusinessError 当 BusinessError），不是图像内容或权限。
- **核实方式**：`detectBusinessErrorAssumption` 对 pub cache 原样
  `flutter_image_compress_ohos-0.0.3+1` 输出 `business-error-assumption`（`e`，accesses
  `code`/`message`，line 91），fork 版本输出空数组。自检 A77；可自动化：是（静态）。

## P-126 `result.error` 三个槽位错位：方法名占 message、真实错误塞 details（flutter_image_compress_ohos 0.0.3+1）

- **一手依据**（运行时行为）：lab14 `/tmp/plugin_lab14_run4.log` 里 Dart 侧
  `CompressError(decode_failed): compressWithFile`——错误码已经对了，但 message 只是
  通道方法名；同一时刻 hilog 里真实原因是 `Bad source...`，被塞进 details 后丢弃。
- **第二处证据**（代码级契约）：适配包 `result.error(code, call.method, message)`；
  Dart 适配层 `CompressError(e.message ?? e.code, code: e.code)` 只读
  `PlatformException.message`，从不读 `details`。两处一起决定"真实原因不可见"。
- **对照实验**：改成 `result.error(code, message, call.method)` 后
  `/tmp/plugin_lab14_run5.log` 变成
  `CompressError(decode_failed): Bad source. e.g.,...`，真实原因回到 Dart。
- **判别用途**：`CompressError.message` / `PlatformException.message` 恰好等于通道方法名
  且 details 非空，即为槽位错位；与错误码是否正确无关（P-125 修好后仍可能出现）。
- **核实方式**：`detectErrorSlotSwap` 对原样适配包输出 `error-slot-swap`
  （messageSlot `call.method`，detailSlot `` `${e.message}` ``，line 99），fork 版本输出
  空数组。自检 A78；可自动化：是（静态）。


## P-127 单维 `PixelMapParams` 被 OHOS `fetchFrameByTime` 整体忽略（video_thumbnail_ohos 1.0.0）

- **一手依据**（运行时行为）：lab15 原样适配包 `/tmp/plugin_lab15_run1.log`：
  `data.scale.maxw480` 与 `data.scale.maxh270` 都是 `1920x1080`（源分辨率），
  同一轮 `data.scale.maxw640h360` 是 `640x360`。三行同源素材、同一构建，排除素材与探针问题。
- **第二处证据**（代码级契约）：pub cache 的 `video_thumbnail_ohos-1.0.0`
  `VideoThumbnailOhosPlugin.ets` 第 81 行起
  `let param: media.PixelMapParams = { width: maxw, height: maxh }`，随后
  `fetchFrameByTime(timeMs * 1000, queryOption, param)`；传入的 `maxw`/`maxh` 直接来自
  `call.args.get(...)`，没有任何 0 值处理。两处共同指向"0 被原样下传"。
- **对照实验**：fork 中先 `{width:0,height:0}` 取原始帧 → `getImageInfo()` → 按宽高比补维
  → 二次取帧后，`/tmp/plugin_lab15_run7_final.log` 30/30，
  `data.scale.maxw480 480x270`、`data.scale.maxh270 480x270`、`butterfly.scale.maxw320 320x180`。
- **判别用途**：输出尺寸等于源分辨率且请求有一维为 0 → 参数被整体忽略，
  不要先去查缩放算法或宽高比公式。
- **核实方式**：`detectSingleAxisPixelMapOverride` 对原样包输出
  `single-axis-pixelmap-override`（`width=maxw, height=maxh, line 81`），fork 输出空数组。
  复跑：`node scripts/audit_adapter_surface.mjs --self-test`；自检 A79；可自动化：是（静态）。

## P-128 `AV_IMAGE_QUERY_*_SYNC` 在关键帧边界回退到相邻关键帧（video_thumbnail_ohos 1.0.0）

- **一手依据**（运行时行为）：lab15 `/tmp/plugin_lab15_run4.log`（`CLOSEST_SYNC`）里
  `butterfly.t3000` 与 t0 帧 `diff=0%`；`/tmp/plugin_lab15_run6_sync_control.log`
  （`*_SYNC` 对照）30 项里 26 过，`sample` 的 1s/5s 与 t0 字节完全相同。
- **第二处证据**（环境事实 + 素材结构）：`butterfly.mp4` 解析 `stss/stts` 得关键帧
  `[0.0, 3.003, 6.006]s`，`sample.mp4` 只有一个关键帧 `[0.0]`。SYNC 变体的语义是
  "对齐到关键帧"，与实测"边界处落到相邻关键帧"一致；单关键帧素材把现象掩盖了
  （所有时间点都返回同一帧）。
- **对照实验**：改用 `AV_IMAGE_QUERY_CLOSEST` 后 `/tmp/plugin_lab15_run5.log`、
  `/tmp/plugin_lab15_run7_final.log` 均 30/30；`butterfly` 0–7s 相邻帧 diff `6.3%–11.8%`，
  3000ms 连跑三次输出字节一致（可复现、非随机）。
- **判别用途**：连续时间扫描出现"整段字节相同 / 阶梯跳变"→ SYNC 对齐；
  **测试素材必须多关键帧 + 动态画面**，单关键帧视频无法证伪。
- **核实方式**：`detectSyncQueryOptionFragile` 对原样包输出
  `sync-query-option-fragile`（`AV_IMAGE_QUERY_NEXT_SYNC, line 89`），fork 输出空数组。
  自检 A80；可自动化：是（静态提示，不改 verdict）。

## P-129 `result.error("", ...)` 让错误码恒为空串（video_thumbnail_ohos 1.0.0）

- **一手依据**（运行时行为）：lab15 `/tmp/plugin_lab15_run1.log` / `run2.log`，
  缺失文件、损坏文件、非法输出目录三类失败全部是 `PlatformException(code=<empty>)`。
- **第二处证据**（代码级契约）：原样适配包 `onResult()` 内
  `if (exc != "") { result.error("", exc, ""); }`（第 64 行）—— 错误码槽位写死空串，
  而 message 槽位保留了 `e.message.toString()`，与"只有 message 不同"的观测吻合。
- **对照实验**：fork 按阶段分类后 `/tmp/plugin_lab15_run7_final.log` 得到
  `file_open_failed` / `decode_failed` / `file_write_failed` / `bad_args` 四个可编程码。
- **判别用途**：`PlatformException.code` 为空字符串且多类错误只差 message →
  先查 `result.error` 首参，不要怀疑 Dart 适配层的 code 映射。
- **核实方式**：`detectEmptyErrorCode` 对原样包输出 `empty-error-code`（line 64），
  fork 输出空数组。自检 A81；可自动化：是（静态）。

## P-130 video_player 平台实现 `create` 抛异常 → `dispose()` 永久挂起

- **一手依据**（运行时行为）：lab17 `/tmp/plugin_lab17_run2.log` 里 A10/A11 报
  `TIMEOUT(no completion in 25s)`；但隔离探针 `/tmp/plugin_lab17_diag.log` 在同一设备上
  对缺失 asset/缺失文件分别 5ms 内抛出 `PlatformException(Asset not found ...)` /
  `PlatformException(open_failed ...)`。两者唯一差异是探针 `finally` 里的
  `await c.dispose()` 是否带超时。
- **第二处证据**（代码级契约）：`video_player-2.14.1/lib/video_player.dart`
  614–616 行 `_playerId = await _videoPlayerPlatform.createWithOptions(...);
  _creatingCompleter!.complete(null);` —— create 抛异常时 completer 不完成；
  702–708 行 `dispose()` 首句 `await _creatingCompleter!.future;` 永久等待。
- **对照实验**：把 A10/A11 的 dispose 改成 `dispose().timeout(2s)` 后
  `/tmp/plugin_lab17_run4.log` 13/13 全绿，两个错误用例都在 ~5ms 内返回。
- **判别用途**：`initialize()` 抛错后 `dispose()` 不返回、堆栈停在
  `_creatingCompleter.future` → 先判"核心库 create-throw 契约违规"，不要回头查适配包
  的错误回传（错误其实已经正确送出）。
- **核实方式**：探针口径 —— 错误路径的 dispose 必须 `timeout` 守卫。适配包应按平台
  契约在 create 失败时返回 playerId 并经 event channel 发 error 事件。
  可自动化：部分（探针口径；静态审计可提示 create 内提前 throw，尚未落地断言）。

## P-131 `system_basic` 权限需要 ACL：声明则安装 9568289，不声明则恒 denied

- **一手依据**（工具链行为）：`hdc install -r build/ohos/hap/entry-default-signed.hap` →
  `code:9568289 error: install failed due to grant request permissions failed. PermissionName: ohos.permission.READ_IMAGEVIDEO`
  （宿主 `module.json5` 声明了 `READ_IMAGEVIDEO` + `WRITE_IMAGEVIDEO`）。
  去掉声明后安装成功，但 `/tmp/plugin_lab18_run1.log` 里
  `A1.permission FAIL state=PermissionState.denied`，`saveImage` 抛
  `PlatformException(code=no ohos.permission.WRITE_IMAGEVIDEO)`。
- **第二处证据**（环境事实 + 运行时行为）：
  - 设备侧 `hdc shell "atm dump -d -p ohos.permission.READ_IMAGEVIDEO"` →
    `grantMode=USER_GRANT`、`availableLevel=SYSTEM_BASIC`、`provisionEnable=true`；
  - 本地 profile（`~/.ohos/config/default_ohos_*.p7b`）解析出 `"permissions":{},"acls":{}`；
  - `atm perm -g -i 536996545 -p ohos.permission.READ_IMAGEVIDEO` →
    `Error: Permission 'ohos.permission.READ_IMAGEVIDEO' is not requested by the application.`，
    hilog `[IsPermissionRequestedInHap]Can not find permission: ohos.permission.READ_IMAGEVIDEO from request permission!`。
- **对照**：`CAMERA` / `MICROPHONE` / `LOCATION` / `READ_MEDIA` 在 SDK
  `PermissionDefinitions.json` 里都是 `availableLevel=normal`，同一份自动签名 profile
  可以正常声明 + `atm perm -g` 预授权（P-36 的既有做法对这些权限仍然有效）。
- **判别用途**：装不上时先分清是"签名/兼容性"还是"受限权限"；
  权限被拒时先分清是"没声明"还是"没 ACL"，不要回头改插件代码。
- **核实方式**：
  ```bash
  openssl asn1parse -inform DER -in ~/.ohos/config/<profile>.p7b | grep -o '"acls":{[^}]*}'
  grep -A8 '"name": "ohos.permission.READ_IMAGEVIDEO"' \
    <sdk>/toolchains/lib/PermissionDefinitions.json
  ```
  可自动化：是（阶段 2 只读判型：`requestPermissions` × 权限级别 × profile `acls`）。

## P-132 `photo_manager` OHOS 侧 `mimeType` 来自 `PhotoKeys.PHOTO_TYPE`

- **一手依据**（源码审计，可复跑）：
  `grep -n "mimeType" ~/.pub-cache/hosted/pub.flutter-io.cn/photo_manager-3.12.0/ohos/src/main/ets/components/plugin/handlers/PhotoAssetHandler.ets`
  → `467: ['mimeType', media_type?.toString()],`，其中
  `media_type = getAssetMember(..., PhotoKeys.PHOTO_TYPE)`（`PhotoType` 枚举 1/2）。
- **第二处证据**（跨语言契约）：同一包 `lib/src/utils/convert_utils.dart:133`
  `mimeType: data['mimeType'] as String?` —— 值以 `String` 形态透传到
  `AssetEntity.mimeType`，所以类型检查不会报错，只有语义错。
- **判别用途**：断言写 `startsWith('image/')` 而不是 `isNotNull`；`isNotNull` 抓不到。
- **核实方式**：上述两条 `grep`；真机权限打通后 `A10.mimeType` 的输出应能直接复现。
- **状态说明**：本条为 `【自检/审计】`，真机侧被 P-131 阻塞（见上）。

## P-133 探针假绿：权限拒绝被当成业务错误路径

- **一手依据**（运行时行为）：`/tmp/plugin_lab18_run1.log`
  `[PROBE] OK A15.error.missing :: fromId=null deleteBogus=PlatformException(code=no ohos.permission.WRITE_IMAGEVIDEO)`
  + `=== SUMMARY ok=1 fail=14 ===`：14 条真实失败之外，错误路径用例被权限错误"喂"成了 OK。
- **第二处证据**（对照实验）：同一份探针加前置门禁 + 权限错误排除后
  `/tmp/plugin_lab18_run2.log` → `SUMMARY ok=0 fail=1 blocked=14`，
  `A1` 之外全部 `BLOCK`，不再产生任何 OK。
- **判别用途**：看到"错误路径 OK、其它全 FAIL"时，先检查那条 OK 的
  `PlatformException.code` 是否属于前置条件类（`201`/`401`/`no ohos.permission.*`）。
- **核实方式**：`grep -E "A15|SUMMARY" /tmp/plugin_lab18_run1.log`。
  可自动化：是（汇总器反向扫描 PASS 行的错误码类别）。

## P-134 像素/尺寸断言的期望值必须按库语义与 dpr 标定

- **一手依据**（源码常量，可复跑）：
  - lottie `lib/src/parser/lottie_composition_parser.dart` 把 `endFrame` 设为 `op - 0.01`
    （末帧开区间），`duration` 仍按 `frameRate` 折算到 1000ms；
  - `screenshot-3.0.0/lib/screenshot.dart:76-79`：`pixelRatio == null` 时取
    `MediaQuery.of(context).devicePixelRatio`，因此 `capture()` 的输出尺寸随设备 dpr 变化。
- **第二处证据**（运行时行为）：
  `/tmp/plugin_lab19_run1.log` `L1 :: frames=0.0..29.99`、`P3 :: saved image=175x175`；
  同一份探针改为 `(100*dpr).round()` 与 `endFrame ±0.05` 容差后
  `/tmp/plugin_lab19_run3.log` `P3 :: ... 175x175 dpr=1.75`、`SUMMARY ok=12 fail=0`。
- **判别用途**：纯 Dart 图形/截图包出现"差 0.01 / 差 1.75 倍"的 FAIL 时，先判探针标定，
  再看包；避免把 29 个 T1 包中的渲染类误报成"鸿蒙不兼容"。
- **核实方式**：
  ```bash
  grep -n "endFrame" .pub-cache/hosted/pub.dev/lottie-3.8.2/lib/src/parser/lottie_composition_parser.dart
  grep -n "devicePixelRatio" .pub-cache/hosted/pub.dev/screenshot-3.0.0/lib/screenshot.dart
  grep -E "L1|P3|SUMMARY" /tmp/plugin_lab19_run1.log /tmp/plugin_lab19_run3.log
  ```
  可自动化：部分（断言写法可 lint，语义常量需人工核）。

## P-135 OHOS 剪贴板读取失败是静默 `null`

- **一手依据**（embedding 源码，可复跑）：
  `engine/src/flutter/shell/platform/ohos/flutter_embedding/flutter/src/main/ets/plugin/PlatformPlugin.ets#getClipboardData`
  —— `requestPermissionsFromUser(['ohos.permission.READ_PASTEBOARD'])` 后，
  `authResults[0]==2`（`INVALID_REQ`）分支执行 `result.success(null)`；
  `PlatformChannel.ets` 的 `case "Clipboard.getData"` 直接代理到该方法。
- **第二处证据**（权限元数据 + 安装行为）：
  `sdk/default/openharmony/toolchains/lib/PermissionDefinitions.json` 中
  `ohos.permission.READ_PASTEBOARD` 为 `grantMode=user_grant, availableLevel=system_basic`；
  在 `module.json5` 声明后 `/tmp/plugin_lab20_run2.log` 出现
  `code:9568289 ... PermissionName: ohos.permission.READ_PASTEBOARD`；
  `openssl cms -verify -noverify` 解出的自动签名 profile 为 `"permissions":{}, "acls":{}`。
- **第三处证据**（运行时）：`/tmp/plugin_lab20_run4.log`
  `B0 :: raw=null err=none`、`B1 :: write ok; read=null silently`、`SUMMARY ok=11 fail=0`。
- **判别用途**：`Clipboard.getData` 返回 `null` 且无异常时判"权限路径"，不判"空剪贴板/不支持"。
- **核实方式**：
  ```bash
  grep -n "INVALID_REQ" -A3 engine/src/flutter/shell/platform/ohos/flutter_embedding/flutter/src/main/ets/plugin/PlatformPlugin.ets
  python3 -c "import json;d=json.load(open('sdk/default/openharmony/toolchains/lib/PermissionDefinitions.json'));print([x for x in d['definePermissions'] if x['name']=='ohos.permission.READ_PASTEBOARD'])"
  grep -E "9568289|B0|B1|SUMMARY" /tmp/plugin_lab20_run2.log /tmp/plugin_lab20_run4.log
  ```
  可自动化：是（读回 null → 自动直打 engine 通道对照）。

## P-136 `pasteboard` 的 OHOS 三态取决于白名单位置

- **一手依据**（包源码，可复跑）：`pasteboard-0.6.2/lib/src/pasteboard_platform_io.dart`
  —— `image` getter 中 `_channel.invokeMethod('image')` 在
  `Platform.isMacOS|Linux|iOS|Android` 判断**之前**；`writeImage` 的白名单判断在**之前**；
  `text/writeText` 用 `Clipboard.*`，不走本包通道。
- **第二处证据**（运行时）：`/tmp/plugin_lab20_run4.log`
  `B4 :: Pasteboard.image -> MissingPluginException; direct -> MissingPluginException`、
  `B5 :: writeImage silent no-op; image -> MissingPluginException`、
  `B3 :: No implementation found for method files`。
- **判别用途**：`throw` 与 `silent no-op` 都可能只是"包没写 OHOS 白名单"，
  直连 `MethodChannel` 的报错才能证明请求真的发出去了。
- **核实方式**：`grep -n "invokeMethod\|Platform.is" .pub-cache/hosted/pub.dev/pasteboard-0.6.2/lib/src/pasteboard_platform_io.dart`。
  可自动化：是（每个 API 生成"包 API / 直连"两行）。

## P-137 断言消息里的 `!` 会先抛 `_TypeError`

- **一手依据**（语言语义 + 探针代码）：Dart 实参在调用前求值，
  `_expect(c, 'msg ${x!}')` 在 `c` 为真时也会先跑 `x!`。
- **第二处证据**（运行时，两次独立出现）：`/tmp/plugin_lab20_run3.log`
  `FAIL B1 :: _TypeError: Null check operator used on a null value` 与
  `FAIL B5 :: _TypeError ...`；同文件 `B0 raw=null` 已证明真实行为正常；
  改为 `x ?? 'none'` 后 `/tmp/plugin_lab20_run4.log` `SUMMARY ok=11 fail=0`。
- **判别用途**：FAIL detail 是 `_TypeError` 而非 `ASSERT-FAIL` → 探针 bug，不是被测包 bug。
- **核实方式**：`grep -nE '!}' lib/main.dart`；`grep -E "PROBE_BUG|_TypeError" /tmp/plugin_lab20_run3.log`。
  可自动化：是（`run()` 把非 `Fail` 异常记为 `PROBE_BUG`）。

## P-138 SIG monorepo 的 `sqflite` 依赖 `../sqflite_ohos` 相对路径

- **一手依据**（fork 源码）：`openharmony-sig/flutter_sqflite@br_v2.4.2_ohos` 的
  `sqflite/pubspec.yaml` 中 `sqflite_ohos: {path: ../sqflite_ohos}`，
  `sqflite_ohos/pubspec.yaml` 声明 `pluginClass: SqflitePlugin` / `dartPluginClass: SqfliteOhos`。
- **第二处证据**（可复跑失败）：`/tmp/sqflite_subdir_test/app`（只 sparse-checkout `sqflite/`）
  `flutter pub get` → `could not find package sqflite_ohos at "../third_party/sqflite/sqflite_ohos"`。
- **第三处证据**（真机全绿）：整仓克隆后 `/tmp/plugin_lab21_run1.log`
  `SUMMARY ok=19 fail=0`。
- **核实方式**：
  ```bash
  git -C third_party/sqflite ls-tree --name-only HEAD | grep sqflite_ohos
  grep -n -A2 "sqflite_ohos" third_party/sqflite/sqflite/pubspec.yaml
  ```
  可自动化：是（path 依赖的相对路径存在性检查）。

## P-139 裸标量参数 × `call.argument()` → `ClassCastException`

- **一手依据**（两端源码）：fork 的 `lib/src/ohos_flutter_local_notifications.dart`
  里 `cancel()` 为 `channel.invokeMethod('cancel', id)`（标量），
  而 `ohos/src/main/ets/components/plugin/FlutterLocalNotificationsPlugin.ets`
  `case 'cancel': notificationManager.cancel(Number(call.argument('id')))`（按 map 读）。
  同一份 Dart 里 `show()` 传的是 `{'id':…}`，所以只有 `cancel` 炸。
- **第二处证据**（同机 A/B）：`/tmp/lab22_hilog2.txt` `N5a FAIL ClassCastException`
  → 只把 Dart 改成 `{'id': id}` → `/tmp/lab22_hilog3.txt` `N5a OK cancel(2101) completed`
  → `/tmp/lab22_hilog5.txt` `SUMMARY ok=12 fail=0`。
- **第三处证据**（否证 ArkTS 兜底假设）：把 `.ets` 改成 `Number.parseInt(String(rawId),10)`
  但 Dart 仍传标量时，依旧 `ClassCastException`（`/tmp/lab22_hilog2.txt` 那次是改后构建）。
- **核实方式**：
  ```bash
  grep -n "invokeMethod('cancel'" lib/src/ohos_flutter_local_notifications.dart
  grep -n "call.argument('id')" ohos/src/main/ets/components/plugin/FlutterLocalNotificationsPlugin.ets
  ```
  可自动化：是（桥接扫描：标量实参 + 原生 `call.argument(` 组合报红）。

## P-140 `requestEnableNotification` 的三种时长与「拒绝粘滞」

- **一手依据**（插件源码）：`private requestPermissions(result)` → `isNotificationEnabled()`
  → 否 → `requestEnableNotification(context).then(() => isNotificationEnabled())`，
  `result.success` 只在用户作答后发生。
- **第二处证据**（真机三态）：`/tmp/plugin_lab22_run3.log`
  `N3 FAIL (40003ms) TIMEOUT`；同次点「不允许」后 `PlatformException(notification_operation_failed,
  Notification disabled)`；`/tmp/lab22_hilog1.txt` 之后每次 5–7ms 直接 reject；
  卸载重装后 `/tmp/lab22_hilog3.txt` `N3 OK (935ms) requestPermissions -> true`。
- **第三处证据**（弹框布局）：`/tmp/dlg_1.json` 中 `com.ohos.notificationdialog` 的
  `Text('允许“plugin_lab17”向你发送通知？')`、`Button('不允许')`、`Button('允许')`。
- **核实方式**：
  ```bash
  hdc shell uitest dumpLayout -p /data/local/tmp/l.json && hdc shell cat /data/local/tmp/l.json
  hdc shell hilog -x | grep "flutter settings log message"
  ```
  可自动化：是（精确匹配 `允许`，禁止子串匹配）。

## P-141 `image_picker_harmonyos` 的系统代选与 `mimeType=null`

- **一手依据**（包声明）：`image_picker_harmonyos@1.2.4`
  `flutter.plugin.platforms.ohos = {pluginClass: ImagePickerPlugin, dartPluginClass: ImagePickerOhos}`
  （pub.dev API）；`image_picker_platform_interface` 只依赖抽象层。
- **第二处证据**（真机布局）：`/tmp/p1.json` 前台 `com.huawei.hmos.photos`，
  文案「安全访问图库」「应用仅可访问您选定的图片和视频」；
  `/tmp/p4.json` 前台 `com.huawei.hmos.camera`，文案「安全访问相机」。
- **第三处证据**（真机返回）：`/tmp/lab23_hilog1.log`
  `P2 OK :: picked path=/data/storage/el2/base/haps/entry/cache/<uuid>/...png bytes=67 mime=null`；
  `P3 OK :: multi dismissed -> empty`；`P4 OK :: camera dismissed -> null`；`P5 OK :: lostData.isEmpty=true files=null`。
- **核实方式**：
  ```bash
  hdc shell uitest dumpLayout -p /data/local/tmp/x.json
  hdc shell hilog -x | grep PROBE
  ```
  可自动化：是（前台 bundle 名 + 「安全访问」文案 + 路径前缀断言）。

## P-142 `ArchiveFile` 的 size 必须等于真实字节数

- **一手依据**（库契约）：`ArchiveFile(name, size, content)` 的 size 用于解压期长度校验，
  与 `content.length` 不一致即抛 `ArchiveLimitException`。
- **第二处证据**（真机 A/B）：`/tmp/lab24_hilog1.log` `A1 FAIL :: ... larger than the 5 bytes allowed`；
  唯一改动是改用 `utf8.encode(...).length` 后 `/tmp/lab24_hilog2.log` `A1 OK`。
- **核实方式**：`grep -n "ArchiveFile(" lib/main.dart` 看第二个实参是否与 content 长度绑定。
  可自动化：是（探针 lint）。

## P-143 `implements media.MediaSource` 与 SDK 追加成员

- **一手依据**（SDK 元数据）：`$SDK/ets/api/@ohos.multimedia.media.d.ts`
  `interface MediaSource` 里 `enableOfflineCache(enable: boolean): void;`（`@since 23`）与
  `getID(): string;`（`@since 26.0.0`，`@stagemodelonly`），`grep -n "enableOfflineCache\|getID"` 可复现。
- **第二处证据**（编译输出）：`/tmp/lab25_build_fail_media_source.txt`
  `incorrectly implements interface '...media.MediaSource' ... missing ...: enableOfflineCache, getID`，`COMPILE RESULT:FAIL {ERROR:2}`。
- **第三处证据**（语义）：`just_audio_harmonyos-0.0.1/ohos/src/main/ets/MediaAvPlayer.ets:829`
  `media.createMediaSourceWithUrl(uri, headers)` → 真正的系统 MediaSource 是这里造的，自定义 class 只提供 `getUri()/getHeader()`。
- **核实方式**：删 `implements` 后重编通过；`/tmp/lab25_hilog3.log` `SUMMARY ok=9 fail=0`。

## P-144 federated 传递依赖必须显式加 `*_ohos`

- **一手依据**（代码级契约）：`just_audio-0.10.6/pubspec.yaml` 声明 `path_provider: ^2.0.0`；
  `ohos_plugins_manager` 只注册宿主 pubspec 直接声明的 `*_ohos` 插件（同仓 `references/` 内的插件注册规则）。
- **第二处证据**（真机异常）：`/tmp/lab25_hilog1.log`
  `FAIL MissingPluginException(No implementation found for method getTemporaryDirectory on channel plugins.flutter.io/path_provider)`，
  发生在 `setAsset` 内部拷贝 asset 阶段（`T1 PASS` 之后）。
- **第三处证据**（对照）：显式加 `path_provider: ^2.1.6` + `path_provider_ohos: 2.2.1` 后同一份 Dart 代码
  `/tmp/lab25_hilog3.log` `T2 PASS duration=2000ms`。
- **核实方式**：`flutter pub deps --style=compact | grep path_provider`（有 `path_provider` 无 `path_provider_ohos` 即复现）。

## P-145 FFI 插件的能力通道与 `.so` 打包

- **一手依据**（代码级契约）：`rive_common-0.4.15/lib/src/dynamic_library_helper.dart:48`
  `} else if (Platform.isOhos) { return DynamicLibrary.open('librive_text.so'); }`；
  `Platform.isOhos` 定义在 OH-flutter 的 Dart SDK：`bin/cache/dart-sdk/lib/io/platform.dart:179` `operatingSystem == "ohos"`。
- **第二处证据**（构建配置）：插件 `ohos/build-profile.json5` 的
  `buildOption.externalNativeOptions = {path: ./src/main/cpp/CMakeLists.txt, abiFilters: [arm64-v8a]}`。
- **第三处证据**（构建产物 + 真机）：`unzip -l build/ohos/hap/entry-default-signed.hap` 含
  `libs/arm64-v8a/librive_text.so` 3087184B；`/tmp/lab26_hilog1.log` `artboard=Truck` / `SUMMARY ok=3 fail=0`。

## P-146 monorepo 混源导致 `pub get` 失败

- **一手依据**（仓库 pubspec）：`oh-flutter/audioplayers` 中
  `packages/audioplayers_ohos/pubspec.yaml` 用 `git: {url, path: packages/audioplayers_platform_interface}`，
  而 `packages/audioplayers_windows/pubspec.yaml` 用 `audioplayers_platform_interface: ^7.2.0`；
  所有子包带 `resolution: workspace`。
- **第二处证据**（pub 输出）：`flutter pub get` 两次报
  `... depends on audioplayers_platform_interface from path` vs `from hosted` → `incompatible`。
- **第三处证据**（修后真机）：统一为 path 源后 `/tmp/lab27_hilog2.log` `SUMMARY ok=8 fail=0`。

## P-147 `TargetPlatform.ohos` 与穷尽 switch

- **一手依据**（fork 源码）：`oh-flutter/flutter_flutter/packages/flutter/lib/src/foundation/platform.dart`
  枚举包含 `ohos`（编译错误里给出的类型来源路径可复核）。
- **第二处证据**（chewie 源码）：`chewie-1.17.4/lib/src/helpers/adaptive_controls.dart:11` `switch (Theme.of(context).platform)` 无 default。
- **第三处证据**（material_ui 源码 + 编译输出）：`material_ui-1.11.1` 有 170 条同类错误、跨 37 个源文件，
  见 `/tmp/lab28_build_fail_material_ui.log`（例如 `about.dart:504`、`action_buttons.dart:95`、
  `adaptive_text_selection_toolbar.dart:208`），全部为无 default 的 `TargetPlatform` switch。
- **核实方式**：`flutter build hap --debug` 报 `doesn't match 'TargetPlatform.ohos'`；
  仅给 `forks/chewie` 补一个 case 后 `✓ Built`，`/tmp/lab28_hilog1.log` `SUMMARY ok=8 fail=0`。

## P-148 `flutter_downloader_ohos` 的 `savedDir` 语义

- **一手依据**（插件源码）：`flutter_downloader_ohos-1.12.0/ohos/src/main/ets/components/FlutterDownloaderPlugin.ets`
  `downloadFile()` 内 `documentViewPicker.save(...)` 后 `` const saveFileDir = `${downloadDir}/${savedDir}` ``，
  且 `enqueue()` 未读取 `save_in_public_storage`。
- **第二处证据**（Dart 契约）：`flutter_downloader-1.12.1/lib/src/downloader.dart:95`
  文档写明 “`savedDir` must be an absolute path”，enqueue 参数含 `saveInPublicStorage`。
- **第三处证据**（真机）：`/tmp/lab29_hilog1.log` ResultSet `savedDir=/storage/Users/currentUser/Download/com.example.plugin_lab7//data/...`，
  `T4 file exists=false`；fork 后 `/tmp/lab29_hilog5.log` `T3 ... file=4096`。

## P-149 cancel 状态被尾部 progress 覆盖

- **一手依据**（插件源码）：`cancelTask()` 在 `task.stop` 回调里 `updateTask(status=CANCELED, progress=-1)`；
  `callback()` 对 `RUNNING` 无条件 `updateTask(status=RUNNING)`，无 canceled 短路。
- **第二处证据**（真机时间序）：`/tmp/lab29_hilog3.log`
  `06:09:19.117 Succeeded in stopping` → `19.118 downloader running` → `19.119 Updated row count: 1`；
  DB 最终 `status=2, progress=31`。修后 `/tmp/lab29_hilog5.log` `T6 PASS cancel status=canceled progress=-1`。

## P-150 showNotification 与 headers

- **一手依据**（插件源码）：`enqueue()` 中
  `if (!showNotification) { result.error("8", "ohos does not support setting showNotification to false.", ...); return; }`；
  `downloadFile()` 的 `requestConfig` 没有 `headers` 字段，`headers` 形参未使用。
- **第二处证据**（真机双向）：`/tmp/lab29_hilog5.log` `T10 showNotification=false -> taskId=null`；
  fork 后带 `x-probe: yes` 的 `T3` 200/complete、不带的 `T4` 403/failed。

## P-151 应用进程访问 rport 回环

- **一手依据**（环境事实）：`hdc rport tcp:8899 tcp:8800` 后设备 `netstat` 显示
  `tcp 0 0 127.0.0.1:8899 LISTEN`；`hdc shell wget` 能触发主机服务端日志。
- **第二处证据**（真机）：`/tmp/lab29_hilog2.log` 应用内 `http://127.0.0.1:8899` 15ms 即 failed；
  改 `http://192.168.3.62:8800` 后 `/tmp/lab29_hilog5.log` 全绿。

## P-152 纯 Dart 包的 `switch (Platform.operatingSystem)` 缺 ohos case

- **一手依据**（包源码）：`system_info2-4.2.0/lib/src/platform/{cpu,kernel,memory,operating_system,storage,user,userspace}.dart`
  共 19 处 `switch (Platform.operatingSystem)`，case 仅 `android/linux/macos/windows`，
  `default:` 调 `utils.dart:134 notSupportedError()` → `throw UnsupportedError('Unsupported operating system.')`。
  复现命令：
  ```
  grep -rc "switch *( *Platform\.operatingSystem" ~/.pub-cache/hosted/pub.dev/system_info2-4.2.0/lib
  ```
  实际输出：`cpu 1 / kernel 4 / memory 6 / operating_system 2 / storage 2 / user 3 / userspace 1 = 19`。
- **第二处证据**（Dart 契约）：`Platform.operatingSystem` 在 OHOS fork 上返回 `'ohos'`
  （同一台机器上 `device_info_plus` 探针输出 `platform=ohos`），既不是 `linux` 也不在 switch 的 case 里。
- **第三处证据**（真机）：`/tmp/lab30_hilog1.log`
  `D6 system_info2 FAIL UnsupportedError: Unsupported operation: Unsupported operating system.`、
  `SUMMARY ok=5 fail=1`；fork 后 `/tmp/lab30_hilog2.log` 六项全过
  （`os=OpenHarmony`、`cores=20`、`totalPhys=25017860096`、`SUMMARY ok=6 fail=0`）。
- **Skill 判型回归**：`/tmp/lab30_hosted-graph.json` 检出 24 处分支（其中 19 处 switch），
  `/tmp/lab30_hosted-triage.json` 输出
  `typeLabel=纯 Dart · 需 fork（平台 switch 缺 ohos）`；
  修复前同一份输入判成「T1 纯 Dart，已检查平台分支（未发现裸分支）」。
- **已固化断言**：`triage_plugins.mjs --self-test` 的 **T1BR** 组（4 条，含 `kIsWeb` 负向）。

## P-153 桌面 FFI（sqflite_common_ffi / sqlite3）在 OHOS 加载 libsqlite3.so 失败

- **一手依据**（工具链/运行时行为）：`/tmp/lab31_hilog7.log`
  `E6 sqflite_common_ffi FAIL SqfliteFfiException: DatabaseException(ffi error: Invalid argument(s):
  Couldn't resolve native function 'sqlite3_initialize' ... Failed to load dynamic library 'libsqlite3.so':
  Failed to load dynamic library 'libsqlite3.so': Error loading shared library ld-linux-aarch64.so.1:…)`。
- **第二处证据**（同工程对照）：`sqflite_common_ffi` 失败的同时，`sqflite` 走 `sqflite_ohos`（MethodChannel）
  `D1 getDatabasesPath PASS`、`D2 openDatabase default sqflite PASS`（`rows=[{id:1,tag:鸿蒙}]`）——
  证明"OHOS 上能用 SQLite"成立，失败点是桌面 FFI 的动态库加载器，而不是数据库能力本身。
- **契约结论**：`sqflite_common_ffi` 走 `dart:ffi` 加载宿主机桌面 `libsqlite3.so`，其 ELF 解释器为
  `ld-linux-aarch64.so.1`，OHOS 无此解释器；这不是 ohos 实现缺失（无 MethodChannel），无法靠加插件补。
- **已固化断言**：`triage_plugins.mjs --self-test` 的 **T1TD** 组（`sqflite_common_ffi` 传递依赖 /
  自身即 `sqflite_common_ffi` → `desktopFfi`；T1 命中时 `typeLabel=纯 Dart · 桌面 FFI 不兼容`）。

## P-154 纯 Dart 聚合包的传递依赖缺 ohos 实现（path_provider → 30s 挂起）

- **一手依据**（包源码/依赖形态）：`flutter_cache_manager-3.5.0` 自身无 `android/ios/ohos` 目录、
  无 MethodChannel，但 `pubspec.yaml` 依赖 `path_provider`；`path_provider-2.1.6` 的
  `flutter.plugin.platforms` 只有 `android/ios/linux/macos/windows`，无 `ohos`。
  复现命令：
  ```
  grep -nA12 'flutter:' ~/.pub-cache/hosted/pub.dev/path_provider-2.1.6/pubspec.yaml
  ```
  实际输出 platforms 无 `ohos`（`main` 包在 OHOS 上需 endorsement，未声明即无实现）。
- **第二处证据**（运行时行为）：`/tmp/lab31_hilog6.log`（只加 sqflite fork）
  `D3 getTemporaryDirectory FAIL MissingPluginException ... path_provider`、
  `D4 getApplicationDocumentsDirectory FAIL MissingPluginException`、
  `E1 flutter_cache_manager FAIL TimeoutException after 0:00:30`；
  `/tmp/lab31_hilog7.log`（补 `path_provider_ohos 2.2.1`）`D3 temp=/data/storage/el2/base/cache`、
  `D4 docs=/data/storage/el2/base/files/flutter`、`E1 ... size=65536`、`SUMMARY ok=6 fail=4`。
- **关键增量证据**（构建/注册表）：补依赖后必须 `flutter pub get` 才会出现在
  `GeneratedPluginRegistrant.ets`。只 `flutter build hap` 时 registrant 仍只有 `SqflitePlugin`；
  `flutter pub get` 后多出 `import PathProviderPlugin from 'path_provider_ohos'` 与
  `new PathProviderPlugin()`。`.flutter-plugins-dependencies` 的 `ohos` 数组也从只有 `sqflite_ohos`
  变为含 `path_provider_ohos`。
- **已固化断言**：`triage_plugins.mjs --self-test` 的 **T1TD** 组 8 条（`path_provider` 无 ohos →
  `missingNative` / 补 `path_provider_ohos`（`pluginImplements` 带 ohos）→ 不报 / 平台实现包不当 hub /
  hub 自带 ohos 不报 / 纯 Dart 依赖全纯 Dart 负向）；T1 命中时
  `typeLabel=纯 Dart · 需补齐传递依赖（缺 ohos 实现）`。

## P-153 增补：系统自带 sqlite 也不可 dlopen（四个 soname 全失败）

- **一手依据**（真机 probe）：`/tmp/lab32_hilog2.log`
  `S2c libsqlite.z.so=FAIL(...Failed to load dynamic library 'libsqlite.z.so': Error loading shared) |
  libsqlite.so=FAIL | libsqlite3.so=FAIL | libsqlite.z.so.1=FAIL`
  —— 探针在 App 进程里对四个 soname 依次 `DynamicLibrary.open` + `lookupFunction('sqlite3_libversion')`，
  全部在 `open` 阶段失败。
- **第二处证据**（环境事实）：`hdc shell "ls /system/lib64/"` 返回 `Permission denied`，
  普通应用沙箱读不到系统库目录；`ls /usr/lib | grep -i sqlite` 无输出。
- **契约结论**：OHOS 上不存在"借系统 sqlite"的捷径。FFI 走 sqlite 必须自带 OHOS NDK 编译的
  `libsqlite3.so`；否则只能用 MethodChannel 的 `sqflite_ohos`。

## P-155 isar 预编译 core 无 ohos_arm64 变体

- **一手依据**（运行时行为）：`/tmp/lab32_hilog2.log`
  `S1 isar FAIL IsarError: IsarError: Unsupported processor architecture "ohos_arm64".
  Please open an issue on GitHub to request it.`（`+12ms`，`initializeIsarCore(download: true)` 内抛出）。
- **第二处证据**（代码级契约）：`isar-3.1.0+1/lib/src/native/isar_core.dart` 的
  `initializeIsarCore` 按 `Abi.current()`/`Platform.operatingSystem` 在预编译 core 列表里查表，
  列表只含 linux/macos/windows/android/ios；core 二进制由 `downloadIsarCore` 从 release 资产取，
  资产命名里没有 ohos。复现：
  ```
  grep -n "Unsupported processor architecture" -B10 ~/.pub-cache/hosted/pub.dev/isar-3.1.0+1/lib/src/native/isar_core.dart
  ```
- **结论**：属"预编译二进制缺架构"，不是平台分支问题；`download: true` 无法补救，
  修法只能是换存储或自编 core。
- **已固化断言**：`triage_plugins.mjs --self-test` 的 **T1FF** 组 4 条。

## P-156 FFI 型插件的失败形态：dlsym 符号缺失 / 架构不支持 / No platform selected

- **一手依据**（真机，同一批次对照）：`/tmp/lab32_hilog2.log`
  `S4 super_clipboard FAIL ArgumentError: ... Failed to lookup symbol
  'super_native_extensions_init_message_channel_context': do_dlsym failed: Symbol not found ... so=/system/bin/appspawn`；
  `S6 hotkey_manager FAIL _Exception: Exception: No platform selected`；
  `S1 isar FAIL IsarError: Unsupported processor architecture "ohos_arm64"`。
- **第二处证据**（对照/反例）：同日志 `S3 multicast_dns PASS started=true ptrHits=5`（纯 `dart:io`，
  不碰 FFI）、`S5 tray_manager FAIL MissingPluginException(...setTitle...)`（MethodChannel 型，
  错误形态完全不同）—— 证明"FFI 型失败"与"通道型失败"是两类可区分的现象。
- **契约结论**：`MissingPluginException` 只覆盖 MethodChannel 型未适配；
  FFI/native-assets 型在符号解析期失败，必须靠错误指纹分类（见 `error-fingerprints.jsonl`）。
- **已固化断言**：部分（指纹库 4 条；`triage` 的 T1FF / T1TD 覆盖其中的预编译 core 与桌面 FFI，
  "库内 `import 'dart:ffi'`"的静态扫描列为待验证项）。

## P-155 增补：objectbox 4.3.1 同类（平台预检先于 dlopen）

- **一手依据**（真机）：`/tmp/lab33_hilog1.log`
  `T1 objectbox Store FAIL UnsupportedError: Unsupported operation: Could not load ObjectBox dynamic database library. Platform: ohos`。
- **第二处证据**（代码级契约）：`objectbox-4.3.1/lib/src/native/bindings/bindings.dart`
  用 `DynamicLibrary.process()`（非 Windows）+ `DynamicLibrary.open('libobjectbox.so')` 兜底，
  且上层有平台白名单预检：
  ```
  grep -nE "DynamicLibrary.process|libobjectbox" ~/.pub-cache/hosted/pub.dev/objectbox-4.3.1/lib/src/native/bindings/bindings.dart
  ```
- **结论**：与 isar 同属"预编译 FFI core 无 ohos"，判型集合统一为 `{isar, objectbox}`；
  断言组 T1FF 扩到 6 条。

## P-157 联邦插件的 platform interface 单例为空

- **一手依据**（真机）：`/tmp/lab33_hilog1.log`
  `T2 flutter_blue_plus adapterState FAIL UnsupportedError: Unsupported operation: flutter_blue_plus is unsupported on this platform`。
- **第二处证据**（代码级契约）：`flutter_blue_plus_platform_interface-7.0.0/lib/flutter_blue_plus_platform_interface.dart:15-22`
  `static FlutterBluePlusPlatform get instance` 在 `_instance == null` 时 `throw UnsupportedError(...)`；
  全仓 grep 只此一处报该文案：
  ```
  grep -rln "is unsupported on this platform" ~/.pub-cache/hosted/pub.dev/ | head
  ```
- **第三处证据**（形态对照，同批真机）：`flutter_acrylic` / `uni_links` / `flutter_displaymode`
  均为 `MissingPluginException`（通道型），与 platform interface 型在错误文案与调用栈上完全不同。
- **结论**：把 `Unsupported operation: <pkg> is unsupported on this platform` 单列指纹；
  判别优先用 grep 定位 `*_platform_interface`，比读主包源码快。

## P-158 静默 noop：`configure()` 成功但功能未实现

- **一手依据**（代码级契约）：`audio_session-0.2.4/lib/src/core.dart:210-212`
  非 android/ios 平台直接 `// Unsupported platform - ignore.`，`_channel.invokeMethod('setConfiguration')`
  从不执行；`pubspec.yaml` 的 `flutter.plugin.platforms` 只有 android/ios/macos/web，无 ohos。
- **第二处证据**（运行时行为）：`/tmp/lab33_hilog1.log`
  `T3 instance type=AudioSession` → `T3 configure ok configured=true` → `T3 audio_session configure PASS`
  —— 探针全绿但没有进入任何原生调用，证明"返回成功"与"功能生效"在 noop 型插件上完全脱钩。
- **结论**：这类插件的结果必须记为「API 可调用但功能未实现（静默 noop）」，不写 PASS；
  验收流程新增"读源码平台分支"这一步（`verification-protocol.md` §32）。

## P-159 rive / rive_common：FFI 初始化 hang

- **一手依据**（真机）：`/tmp/lab34_hilog1.log:2376`
  `S1 rive decode+render FAIL TimeoutException: TimeoutException after 0:00:20.000000: Future not completed`；
  同批其他插件在 +20042ms 起连续返回，排除设备整体卡顿。
- **第二处证据**（代码级契约）：`rive_common-0.4.15/lib/src/dynamic_library_helper.dart:32-49`
  只对 Android/Windows 特判，其余 `return DynamicLibrary.process()`；
  `rive_common-0.4.15/pubspec.yaml` 的 `flutter.plugin.platforms` 无 ohos。
  复现命令：
  ```
  grep -n "platforms:" -A12 ~/.pub-cache/hosted/pub.dev/rive_common-0.4.15/pubspec.yaml
  grep -n "DynamicLibrary.process" ~/.pub-cache/hosted/pub.dev/rive_common-0.4.15/lib/src/dynamic_library_helper.dart
  ```
- **结论**：FFI 型失败除 `do_dlsym` / `Unsupported processor architecture` 外还有**第三形态：hang**；
  探针必须给每个插件独立超时，超时不得归因为"设备慢"。

## P-160 Pigeon BasicMessageChannel：`channel-error`

- **一手依据**（真机）：`/tmp/lab34_hilog1.log:2383`
  `S2 pdfx openDocument FAIL PlatformException: PlatformException(channel-error, Unable to establish connection on channel., null, null)`。
- **第二处证据**（代码级契约）：`pdfx-2.11.0/lib/src/renderer/interfaces/platform.dart:23`
  默认 `PdfxPlatformPigeon()`；`pdfx-2.11.0/lib/src/renderer/io/pigeon.dart:522` 起使用
  `BasicMessageChannel<Object?>`。复现命令：
  ```
  grep -rn "BasicMessageChannel" ~/.pub-cache/hosted/pub.dev/pdfx-2.11.0/lib | head
  ```
- **第三处证据**（形态对照，同批真机）：`volume_controller` / `flutter_contacts` / `speech_to_text` /
  `torch_light` / `flutter_app_badger` 均抛 `MissingPluginException`；pdfx 是唯一 `channel-error`。
- **结论**：`MissingPluginException` 与 `channel-error` 必须分别入指纹库；
  Pigeon 插件的"无实现"判定不能只搜前者。

## P-161 wifi_iot 吞异常返回 false

- **一手依据**（真机）：`/tmp/lab34_hilog1.log:2391`
  `MissingPluginException : MissingPluginException(No implementation found for method isWiFiAPEnabled on channel wifi_iot)`，
  紧接 `:2392` `S4 apEnabled=false`。
- **第二处证据**（代码级契约）：`wifi_iot-0.3.19+3/lib/wifi_iot.dart:31-42`
  `catch (MissingPluginException e) { print("MissingPluginException : ...") }` 后
  `return bResult != null && bResult;`。复现命令：
  ```
  grep -n "catch (MissingPluginException)" ~/.pub-cache/hosted/pub.dev/wifi_iot-0.3.19+3/lib/wifi_iot.dart
  ```
- **结论**：`false` / `null` / 空列表等默认值不能作为 PASS 证据；
  先查源码是否吞异常，再查 hilog 的 `print` 痕迹，最后才看返回值。

## P-159 增补：fluttertpc_rive_common 可修复 rive

- **一手依据**（真机修复前后对照）：`/tmp/lab34_hilog1.log:2376` 原版 20s 超时；
  `/tmp/lab34_hilog5.log` override 后 `S1 artpiece 600x600 opaquePixels=360000 nonUniformPixels=16599 PASS`。
- **第二处证据**（代码级契约）：`fluttertpc_rive_common@196636b/lib/src/dynamic_library_helper.dart`
  有 `else if (Platform.isOhos) return DynamicLibrary.open('librive_text.so')`；
  `pubspec.yaml` 声明 `ohos.pluginClass: RivePlugin`；HAP 内 `librive_text.so` 3087184B。
- **结论**：rive 归入"有 FFI fork，可 override 修复"；与 isar/objectbox 的"无可用 core"区分。

## P-162 image_gallery_saver：WRITE_IMAGEVIDEO 不可得

- **一手依据**（真机）：`/tmp/lab35_hilog2.log` T5
  `{filePath: null, isSuccess: false, errorMessage: WRITE_IMAGEVIDEO permission denied}`。
- **第二处证据**（系统行为）：`atm perm -g -i <token> -p ohos.permission.WRITE_IMAGEVIDEO`
  → `Error: Permission 'ohos.permission.WRITE_IMAGEVIDEO' is not requested by the application.`；
  该权限未在 module.json5 声明，且属 system_basic，三方 HAP 无法申请。
- **结论**：OHOS 三方保存媒体必须用 SecurityComponent/用户确认路径；不能照搬 Android 存储权限。

## P-163 mobile_scanner：controller 未 attach

- **一手依据**（真机）：`/tmp/lab35_hilog2.log` 首轮
  `MobileScannerException(controllerNotAttached, ...)`；改挂 widget 后同日志第二轮
  `T3 running=true cameras=1 size=Size(1097.1, 1097.1)`。
- **第二处证据**（代码级契约）：`fluttertpc_mobile_scanner/lib/src/mobile_scanner.dart:310-330`
  `initMobileScanner()` 里先 `controller.attach()`，再由 `controller.autoStart` 调 `start()`。
- **结论**：相机/扫码类探针必须挂真实 widget，headless start 是探针缺陷，不是插件缺陷。

## P-164 sound_mode：setter 回显目标值但回读不变

- **一手依据**（真机）：`/tmp/lab36_hilog1.log`
  `T2 before=RingerModeStatus.normal set=RingerModeStatus.silent after=RingerModeStatus.normal`。
- **第二处证据**（代码级契约）：`sound_mode@4e9386e/ohos/src/main/ets/components/plugin/SoundModePlugin.ets`
  的 `handleSetRingerMode` 在 `setRingerMode(mode).then(...)` 内
  `result.success(this.toModeString(mode))`，成功值来自入参而非回读。
- **结论**：设置类 API 必须 `set → get` 回读；2in1 上 ringer mode 变更不作支持承诺。

## P-165 biometric_storage：delete 后 read 违反 null 契约

- **一手依据**（真机）：`/tmp/lab36_hilog1.log`
  `T5 read=biometric-probe-36` 成功后，delete 后 read 抛
  `PlatformException(24000002, The asset is not found., null, null)`。
- **第二处证据**（代码级契约）：`biometric_storage@2d975ac/ohos/src/main/ets/components/plugin/BiometricStoragePlugin.ets`
  的 `read()` 直接 `await asset.query(...)`，未捕获 `NOT_FOUND`；
  Dart 侧 `lib/src/biometric_storage.dart` 注释写「Will return null if file does not exist」。
  同文件 `deleteAll()` 直接 `result.success(true)`，无真实删除。
- **结论**：核心写读可用，删除后读契约不成立；结果记 PARTIAL，不记 PASS。

## P-166 smart_auth：fork 存在但全部 Pigeon 回 UNSUPPORTED

- **一手依据**（真机）：`/tmp/lab36_hilog1.log`
  `T6 hasData=false error=... PlatformException(UNSUPPORTED, SMS Retriever is not available on OpenHarmony., null, null)`。
- **第二处证据**（代码级契约）：`smart_auth@26f274a/ohos/src/main/ets/components/plugin/SmartAuthPlugin.ets`
  的 `onAttachedToEngine` 为 `getAppSignature` / SMS Retriever / User Consent /
  phone-number hint 全部注册同一个 `unsupported` 回包；
  `getSmsCode` 也固定 `result.error("UNSUPPORTED", ...)`。
- **结论**：`search_ohos_adaptation` 的 `hasAdaptation` 只证明有适配仓库，
  不证明 API 有实现；必须真机调用并断言正向数据（P-166）。

---

## 2026-11-25 真实工程压测批次（P-167…P-180）

> 本批条目的"一手依据"均来自本机 HarmonyOS PC + 真机
> （HarmonyOS 7.0.0.109 / API 26 / arm64）的实际运行；"第二处证据"是
> 能独立复跑的脚本断言或另一份工程/日志。外部仓库 URL 一律不记录。

## P-167 Flutter 业务文本不进入 `uitest dumpLayout`

- **一手依据**（运行时行为）：l1_ollama 装机后 `uitest dumpLayout` 只输出
  XComponent 节点，15 项外部文本探针全部 `SKIP`；`features.json` 记录
  `reached=0 skipped=15`。
- **第二处证据**（可复跑）：同一工程 `verification-report.json` 的
  `checks[].status=skip` 与 probe 实现的 `reason` 字段一致；
  设备无 `flutter_driver` 端口可读语义树。
- **结论**：文本探针在鸿蒙 PC 上只能 SKIP，不得据此判 PASS/FAIL；
  完备度按"可测项目"计，无样本时 `null`。

## P-168 探到的 SDK 根必须传给 `resolveTool`

- **一手依据**（运行期行为）：doctor 通过 `sdkHitLayer` 反推 SDK 根；
  初版未把该根传给 `resolveTool`，导致 `hdc` 解析为 `null`（`env.hdc=null`），
  设备闸门无法执行。
- **第二处证据**（工具链行为）：`resolveTool('hdc', {sdkRoot})` 在
  `sdk/default/openharmony/toolchains/hdc` 命中；不传 sdkRoot 时返回 null。
- **结论**：SDK 根是探针结果，不是进程环境；必须显式向下传。

## P-169 桌面多窗口必须裁到被测应用窗口

- **一手依据**（运行时行为）：鸿蒙 PC 同时有 IDE/终端窗口，整屏截图会把
  其他窗口混进证据。
- **第二处证据**（工具链行为）：`uitest` 窗口列表给出应用窗口 bounds，
  按 bounds 裁剪后截图只含目标应用。
- **结论**：截图/控件树都必须按应用窗口 bounds 裁剪。

## P-170 `failed===0` ≠ 通过（全 SKIP 时完备度必须是 null）

- **一手依据**（自检）：l1_ollama `featureCompleteness.skipped=15`、
  `reached=0`；若按 `failed===0` 判 100%，会把"没测"写成"全过"。
- **第二处证据**（可复跑）：`eval_report.mjs --self-test` 的完备度断言
  （全 SKIP → `null`，0/0 不得为 100%）。
- **结论**：完备度只按可测样本计；无样本 → `null`。

## P-171 eval 非零退出时 metrics 被丢弃

- **一手依据**（运行时行为）：l1_ollama eval 退出码 1（结论 reject），
  但 `eval-report.json` 内 `compileSuccess=true`；
  旧 `run_pipeline` 只在 `rc===0` 时写 `summary.metrics` → 变成 `null`。
- **第二处证据**（可复跑）：`run_pipeline.mjs --self-test` 的
  "eval 非零退出仍读完整报告"用例；记分卡 `evalMetricsOf()` 同源补读。
- **结论**：退出码表达结论，不表达"报告是否可信"；报告只要写出就必须读。

## P-172 上一轮遗留报告被当成本轮产物

- **一手依据**（运行时行为）：结果目录复用，旧 `eval-report.json`
  时间戳早于本轮，仍被归档。
- **第二处证据**（可复跑）：`run_pipeline.mjs --self-test` P7
  `isArtifactFresh()`；早于阶段开始 1s 以上的产物拒绝复制。
- **结论**：归档必须校验产品时间与本轮阶段时间同源。

## P-173 并发写结果目录覆盖 `pipeline.json`

- **一手依据**（运行时行为）：两个 run_pipeline 同时写同一结果目录，
  后结束者用旧快照覆盖先结束者，出现"7 阶段全跑"与"build 即失败"并存的账本。
- **第二处证据**（可复跑）：`run_pipeline --self-test` P6 互斥锁用例
  （第二个进程返回 `ok=false`）。
- **结论**：结果目录必须有互斥锁 `.pipeline.lock`。

## P-174 目录名字典序让旧 accept 冒充最新结果

- **一手依据**（数据）：`'l1_ollama-accept-20261110' > 'bench-20261125-l1_ollama'`，
  按目录名排序会把 11-10 的 accept 当成当天结果。
- **第二处证据**（可复跑）：`acceptance_scorecard --self-test` S9
  （按 `generatedAt` 取最新）。
- **结论**：取最新只认 `pipeline.generatedAt`，并加时效窗口。

## P-175 `pub get` 自动追加的 analysis_options exclude 不算人工

- **一手依据**（运行时行为）：l1_ollama 人工修复 2 → 1，多出的一条是
  `analysis_options.yaml` 的 `build/**`、`android/**` exclude。
- **第二处证据**（可复跑）：`eval_report.mjs --self-test` E21/E22
  （逐 hunk 判定；混入 linter 规则仍判人工）。
- **结论**：`pubGetAnalysisExcludeAttributed=true` 时必须从人工修复里剔除。

## P-176 工程准备度不能当验收达成率

- **一手依据**（数据）：记分卡出现 84.6% 被误读成验收 84.6%，
  而三个指标是 1/10、null、2 处。
- **第二处证据**（可复跑）：`acceptance` 块与 `completion.percent` 分离；
  S1–S14 锁住分母口径。
- **结论**：准备度与验收三指标必须分块呈现。

## P-177 上游不兼容单列但不得移出严格分母

- **一手依据**（运行时行为）：l1_osc（Dart 2 空安全下界）、l1_ebook
  （`IconData` final + `SelectionListener` 重名）在当前 Flutter 上源码级编不过。
- **第二处证据**（可复跑）：`parse_errors.mjs --self-test` P10–P13；
  记分卡 S10/S12 严格口径与归因口径并存。
- **结论**：`rejected-upstream` 单列，但严格成功率分母仍是基准集全量。

## P-178 `pub deps --json` 依赖失败时 exit=0、stdout 空

- **一手依据**（运行时行为）：`l2_mhabit` 与 `/tmp/pubresolve_repro` 两个独立工程，
  `flutter pub deps --json` 均 `exit=0`、stdout 0 字节，stderr 末行
  `…version solving failed.`；`l1_osc` 同一形状，stderr 为
  `The current Dart SDK (3.14.0) only supports null safety.`
- **第二处证据**（可复跑）：`scan_project.mjs --self-test` S24/S25
  （两类失败分开归类并保留 stderr 原文；有 JSON 时返回 null）。
- **结论**：判定失败必须看 stderr，且要区分版本冲突 / 空安全下界。

## P-179 skipped 的 build 阶段不算"已跑构建"

- **一手依据**（数据）：`bench-20261125-l2_mhabit/pipeline.json` 的
  `build.status='skipped'`、`rc=null`，旧记分卡仍把该项目计入 `attempted`。
- **第二处证据**（可复跑）：`acceptance_scorecard --self-test` S13/S14；
  修复后 `attempted` 与 `preBuildBlocked` 分开，五类之和等于分母。
- **结论**：`wasBuilt()` 只认 `status !== 'skipped'`。

## P-180 Gate 2 必须把依赖失败原因写对，并强制关闸

- **一手依据**（运行时行为）：l2_mhabit 网络正常但 Gate2 让"恢复网络重跑"；
  l1_osc 被写成"工具没拿到 JSON"。
- **第二处证据**（可复跑）：`triage_plugins.mjs --self-test` GATE 四条
  （version-solving / 空安全 / 工具链 / deps-ok 负向）；
  依赖未解析时即使 `unresolved=0` 也 `open=false`。
- **结论**：Gate2 的 reason/nextAction 必须按失败类别分流，且保留 `evidenceLine`。

## P-181 人工修复必须分「测了 0 处」「没测」「归档审计」三种状态

- **一手依据**（运行时行为）：`bench-20261125-l1_osc/l1_osc/eval-report.json`
  记 `manualEdits.value=1`、`manualFiles:["analysis_options.yaml"]`，
  而 01:46 重跑后该项目的 eval 变为 `skipped`；`l1_ollama` 同期为 `pubspec.yaml` 1 处。
- **第二处证据**（可复跑）：`acceptance_scorecard.mjs --self-test` S15/S16/S17
  （null 不得按 0 计入；同项目取最新数值、非基准集项目拒绝；补读不得改写严格口径）；
  实跑 `acceptance_scorecard.mjs` 输出 `measuredProjects=1 / unmeasured=9` 与
  `manualEditsAudit.measuredProjects=2`。
- **结论**：严格口径只认本轮 eval，未测必须显式列出；补读口径单独成栏并保留证据路径。

## P-182 `--yaml` 不带值是布尔，不能直接交给 `path.resolve`

- **一手依据**（工具链行为）：`node scripts/benchmark_audit.mjs --yaml` 实测抛
  `ERR_INVALID_ARG_TYPE: The "paths[0]" argument must be of type string. Received type boolean`。
- **第二处证据**（可复跑）：`benchmark_audit.mjs --self-test` F14
  （`true` → 默认清单；`false/null` → `null`；字符串按路径解析）；
  修复后同一命令输出 `ok=true / stats.total=10 / frozen=false`。
- **结论**：命令行标志的"存在"与"取值"必须分开处理，布尔不得进入路径 API。

## P-183 MethodChannel case 漏回包 => Dart Future 永久 pending

- **一手依据**（运行时行为）：`plugin_lab43`（`com.example.plugin_lab7`）真机运行，
  `qr_code_scanner_ohos 1.0.0` 的 `pauseCamera`/`stopCamera`/`resumeCamera` 各 6 秒超时；
  `flutter_barcode_scanner_ohos 1.0.0` 的 `cancel()` 关闭弹窗后 Future 20 秒不返回。
  日志 `/tmp/plugin_lab43_run2.log`、UI 树 `/tmp/lab43_dialog_run2.json`。
- **第二处证据**（代码级契约）：`QrCodeViewManager.ets` 的 `resumeCamera` 只
  `EventHub.emitResum(context)`，`OhosQrCodeView.ets` 把 `result` 转给
  `CameraService.setTorchMode(false, result)`，后者收 `MethodResult` 却从不回包。
- **第二处独立证据**（可复跑）：`audit_adapter_surface.mjs --self-test` A83/A85/A87/A88
  （`case-no-reply`/`callback-no-reply`；helper(result) 与直接回包不误报；
  error 级阻塞 verdict、warning 不阻塞）。
- **结论**：入站 case 必须终止于 `result.*`；漏包一律判 `method-reply-gap`。

## P-184 `switch(call.method)` 缺 `break` 造成 fallthrough 二次回复

- **一手依据**（代码级契约 + 运行时）：`qr_code_scanner_ohos` 的 `getFlashInfo`
  缺 `break`，紧跟 `case "getCameraInfo"`，同一 `result` 被回复两次；
  真机日志出现对应双重响应迹象。
- **第二处证据**（可复跑）：`audit_adapter_surface.mjs --self-test` A84/A86
  （fallthrough 命中；空 case 共享标签、末尾 case 不误报）。
- **结论**：非空 case 缺 `break`/`return`/`throw` 且后继还有 case => `case-fallthrough`/error。

## P-185 平台视图 + 相机 active != 预览可用；纹理 buffer 错误必须判失败

- **一手依据**（真机日志）：`/tmp/lab43_camera_trace2.log` 中
  `Number of Active Cameras:[1]` 出现 10 次、系统 CAMERA 权限访问事件存在，
  同时 `OH_NativeImage_AcquireNativeWindowBuffer() failed ... ret = 40601000` 出现 11 次；
  UI 树 `/tmp/lab43_layout_run2.json` 只有 `XComponent`。
- **第二处证据**（运行时一致性）：相机设备被占用但无可用纹理帧，属于两条独立链路。
- **结论**：出现 `AcquireNativeWindowBuffer` 失败即判失败；相机类验收要求预览帧计数持续增长，
  不能只看控件树。

## P-186 系统已授权但适配层不回传 `onPermissionSet`

- **一手依据**（真机日志）：`plugin_lab43` 运行日志显示系统 CAMERA 权限访问事件已发生，
  但 Dart 侧 `hasPermissions=false`，`onPermissionSet` 回调从未到达（`DONE lab43 ok=4 partial=1 fail=4 skip=0`）。
- **第二处证据**（代码路径）：适配层授权回调只更新内部状态，未通过通道回传 Dart。
- **结论**：授权/拒绝两条路径都必须回传 `onPermissionSet(bool)`；验收探针等 Dart 状态翻转。

## P-187 native-assets 构建钩子无 ohos 平台定义 => build_hooks 失败

- **一手依据**（工具链行为）：lab47 接入 `opencv_dart 2.3.3` / `dartcv4 2.3.3`，
  `flutter build hap --debug` 输出 `Building native assets failed`、
  `platform defines: {windows,linux,macos,android,ios}`（无 ohos）、
  `OSLibraryNaming.executableFileName ... code_asset.dart:185`。
  日志 `/tmp/lab47_build_opencv.log`。
- **第二处证据**（可复跑）：同一 pubspec 移除 opencv_dart 后构建恢复成功。
- **结论**：含 `hook/build.dart` 且平台表无 ohos 的包，构建期即不可用。

## P-188 预编译 .so 依赖 glibc loader => OHOS 无法 dlopen

- **一手依据**（真机运行时）：lab47 真机 `sqlite3.openInMemory()` 抛
  `Couldn't resolve native function sqlite3_initialize ... Failed to load dynamic library libsqlite3.so:
  Error loading shared library ld-linux-aarch64.so.1 (needed by /data/storage/el1/bundle/libs/arm64/libsqlite3.so)`。
  日志 `/tmp/lab47_run1.log`。
- **第二处证据**（机制一致）：HAP 内 `libs/arm64/libsqlite3.so` 存在但仍加载失败，说明
  失败在 loader/ABI 依赖解析，不在"文件缺失"。
- **结论**：必须针对 OHOS 交叉编译；拷 Linux/Android `.so` 无效。

## P-189 media_kit 平台白名单无 ohos => 运行时显式抛错

- **一手依据**（真机运行时）：`MediaKit.ensureInitialized()` 抛
  `_Exception: Unsupported operating system: ohos`（日志 `/tmp/lab47_run1.log`）。
- **第二处证据**（生态事实）：pub 无 `media_kit_libs_ohos`，且 media_kit 源码按平台白名单初始化。
- **结论**：纯 Dart 包也可能硬编码平台白名单；须运行时验证，不能只看"无原生插件"。

## P-190 photo_manager ohos 原生在，但 READ_IMAGEVIDEO 需 ACL

- **一手依据**（真机运行时）：lab46 `PhotoManager.requestPermissionExtend()` 返回
  `PermissionState.denied`（非 MissingPluginException），`AssetPicker.pickAssets` 抛
  `Bad state: Permission state error with PermissionState.denied`。
  在 `module.json5` 声明 `ohos.permission.READ_IMAGEVIDEO`（带 reason/usedScene）后，
  安装失败 `grant request permissions failed. PermissionName: ohos.permission.READ_IMAGEVIDEO`。
  日志 `/tmp/lab46_run2.log`。
- **第二处证据**（工具链行为）：改回不声明该权限后可安装运行，说明失败点是权限 ACL 而非签名/HAP。
- **结论**：受限 user_grant 权限需在签名 profile 配 ACL；否则只能走系统 Picker 规避。

## P-191 flutter test 设备名与 hdc target 不是同一命名空间

- **一手依据**（真机运行时）：`run_pipeline --device 127.0.0.1:38381` 时 e2e 阶段 stdout
  为 `No supported devices found with name or id matching '127.0.0.1:38381'.`，
  并列出 `HarmonyOS (desktop) • ohos-local • ohos-arm64 • HarmonyOS 7.0.0.109 (API 26)`。
- **第二处证据**（工具链行为）：同一轮 build/verify（走 hdc install）全 PASS，
  仅 e2e（走 `flutter test -d`）失败 —— 说明 hdc 目标有效，错的是命名空间。
- **结论**：`--device` 必须传 `flutter devices` 的 name；e2e_probe 仅在唯一候选时确定性回退。

## P-192 声明运行时与实测运行时必须一致，且必须进账本

- **一手依据**（工具链行为）：本机 `<flutter>/bin/cache/flutter.version.json` 实测
  `frameworkVersion=3.50.0+ohos-1.3.2`、`dartSdkVersion=3.14.0`；而 `projects.yaml` 声明
  `frameworkVersion: 3.47.9-ohos-1.0.0` —— 两处独立取值不一致。
  复跑：`node scripts/run_pipeline.mjs --self-test`（P14/P15）与
  `node scripts/acceptance_scorecard.mjs`（`benchmark.runtime.check`）。
- **第二处证据**（运行时行为）：`benchmarks/results/bench-20261125-l1_ollama/l1_ollama/doctor.json`
  的 `resolved.frameworkVersion/dartSdkVersion` 与上述实测一致；旧 `pipeline.json` 的 `env`
  只有 `flutter` 路径、无版本，故「哪一版跑的」当时无法回答。
- **结论**：账本必须记 `env.toolchain`；记分卡比对声明与实测，显式矛盾判 C1 红，缺值只作 null。

## P-193 上游自带 ohos/ 的工程不能当「迁移前」基准

- **一手依据**（工具链行为）：`node scripts/benchmark_audit.mjs --snapshot --id l3_anxreader`
  返回 `status: error`，`reason` 命中
  「工程已含 ohos/ 目录且无本工具的 scaffold-report：属上游已适配工程，不能作为"迁移前"基准」。
- **第二处证据**（工程事实）：`_cache/l3_anxreader` 目录实测含 `ohos/AppScope/`、
  `ohos/entry/src/main/ets/entryability/EntryAbility.ets`、`ohos/hvigor/`、`ohos/hvigorconfig.ts`。
- **结论**：迁移前基准不得含上游自带 `ohos/`；本工具 scaffold 出的（带 `.flutter-ohos/scaffold-report.json`）放行。

## P-194 分子与分母必须是同一集合（基准集成员）

- **一手依据**（自检/审计）：修复前 `node scripts/acceptance_scorecard.mjs` 的 C7 evidence 为
  `判定完成 5/10（l1_ebook, l1_ollama, l2_gsy, l2_pikapika, l3_flclash）`，而
  `benchmarks/projects.yaml` 的成员列表里没有 `l3_flclash`；同一轮 `benchmark.ids` 只有 10 项。
  复跑：`node scripts/acceptance_scorecard.mjs --self-test`，S22 用例构造
  「成员失败 + 非成员全绿」，断言 `attempted=1 / compileOk=0 / accepted=[] / featureMeasured=0`。
- **第二处证据**（代码级契约）：修复前 `acceptanceNumbers()` 的 `current` 取自
  `[...runs.values()]`，`ids` 仅用于 `denominator`；`accepted` 与 `triaged` 也在主流程里
  从全量 runs 取。修后 `ignoredNonMembers` 显式列出被排除的 id。
- **结论**：分子必须与分母同源；非成员结果只能作能力证据，不得进入任何验收比值。

## P-195 git 协议依赖失败必须单独归类

- **一手依据**（工具链行为）：`benchmarks/_cache/l2_folio` 执行 `flutter pub get` 的真实输出为
  `Git error. Command: \`git clone --mirror -- git://github.com/gskinnerTeam/auto_size_text.git ...\`` +
  `fatal: unable to connect to github.com: errno=Operation timed out` + `exit code: 128`；
  同一目录下 `triage.json` 的 `dependencyResolution` 为 `kind: no-json`，
  `evidenceLine: "exit code: 128"` —— 归类与证据自相矛盾。
  复跑：`node scripts/scan_project.mjs --self-test`（S26）、`node scripts/triage_plugins.mjs --self-test`。
- **第二处证据**（代码级契约）：`classifyPubDepsFailure` 的分支只有 version-solving / null-safety-floor
  两条 stderr 规则，其余一律 `no-json`；`explainDependencyBlock` 的上游归类同样只覆盖这两类。
- **结论**：git 拉取失败是环境问题，必须与「上游源码不兼容」分开，nextAction 指向 git 镜像配置。

## P-196 switch(TargetPlatform) 必须判成编译期硬失败

- **一手依据**（运行时行为）：P-147 的【真机】记录 —— `material_ui-1.11.1` 在
  `flutter build hap --debug` 的 kernel 阶段报 170 条
  `The type 'TargetPlatform' is not exhaustively matched ... doesn't match 'TargetPlatform.ohos'`。
  复跑：同一工程不补 case 直接构建即复现（错误指纹 `doesn't match 'TargetPlatform.ohos'`）。
- **第二处证据**（自检/审计 + 工具输出）：修复前
  `benchmarks/results/bench-20261125-l3_smoothapp/l3_smoothapp/triage.json` 中
  `material_ui` 为 `typeLabel: 纯 Dart · 不需鸿蒙化`、`summary: ... 394 处裸分支需补 ohos 分支`，
  两条读数互相矛盾；`cupertino_ui` 同样形态（102 处）。修复后跑
  `node scripts/scan_project.mjs --self-test`（S27–S31）与
  `node scripts/triage_plugins.mjs --self-test`（P-196 三条）全绿。
- **结论**：`switch` 是否覆盖 `TargetPlatform.ohos` 必须做块级判定（第一层 default/_），
  命中即整包编译失败，不得降级成"运行时落 else"的软提示。

## P-197 首次构建的 har 时序：安装前只能判 pending

- **一手依据**（工具链行为）：`l3_smoothapp` 第一次构建的 S2b 失败原文
  （`flutter_image_compress_ohos` / `integration_test` 的 `file:./har/flutter.har` 不存在，
  "ohpm 会静默回落 registry"），而同一工程 `ohos/har/flutter.har` 存在且可解析、
  `ohpm install` 排在 S3 —— 判定发生在安装前，结论与事实不符。
- **第二处证据**（代码级契约）：`judgePluginHarDeps` 的 `rootProvider` 要求
  「根 har 文件存在 + `oh_modules/.ohpm` 里有 `@ohos+flutter_ohos@<hash>`」两项同时成立，
  首次构建时第二项必然缺失，故必然 fatal；修复后
  `node scripts/build.mjs --project benchmarks/_cache/l3_smoothapp/packages/smooth_app --only S2B`
  返回 `S2b: pass`，detail 含「各插件共享该 har」。
- **结论**：har 依赖存在性检查必须三态（note / pending / fatal），
  "未安装"是时序不是缺陷，只有根 har 也不存在才是 fatal。

## P-198 pub get 的成功判据是"依赖图刷新"，不是退出码

- **一手依据**（工具链行为）：`l3_smoothapp` 实跑 `flutter pub get` —— stdout 只有
  `Resolving dependencies...`，stderr 为
  `Because package_info_plus >=10.1.0 depends on win32 ^6.0.1 and every version of file_picker_ohos
  depends on win32 ^4.1.3, package_info_plus >=10.1.0 is incompatible with file_picker_ohos. /
  So, because smooth_app depends on both file_picker_ohos 1.0.1 and package_info_plus 10.2.2,
  version solving failed.`，而 **exit code = 0**；`pubspec.lock` / `.dart_tool/package_config.json`
  的 mtime 均未变化。复跑：`node scripts/build.mjs --project benchmarks/_cache/l3_smoothapp/packages/smooth_app --only S1`。
- **第二处证据**（自检/审计 + 对照实验）：同机健康工程 `l1_ollama` 的 pub get 输出含
  `Got dependencies!`；修复后 S1 的 B21–B25 用例覆盖"Got dependencies 通过 / 静默失败 /
  仅 mtime 前进仍通过 / 非零退出如实失败 / exit 0 + 求解失败原文必须失败"五种形态。
- **结论**：S1 必须用"输出含 Got dependencies 或 lock/package_config mtime 前进"判定成功；
  输出里出现 `version solving failed` 时即使退出码为 0 也必须 fail-fast，并保留 `Because …` 原文。

## P-199 求解冲突必须归因到阶段 2′ 注入的适配包

- **一手依据**（工具链行为）：`l3_smoothapp` 两次实跑求解，冲突双方都是注入包：
  ① `file_picker_ohos 1.0.1`(win32 ^4.1.3) ⇄ `package_info_plus 10.2.2`(win32 ^6.0.1)；
  ② 加 `dependency_overrides: win32: 4.1.3` 后变为
  `connectivity_plus_ohos 0.0.3`(connectivity_plus_platform_interface ^1.2.4) ⇄
  `connectivity_plus 7.3.2`(^2.1.0)。
- **第二处证据**（工程事实 + 自检）：`.flutter-ohos/scaffold-report.json` 的注入步骤原文为
  `注入 14 个：image_picker_harmonyos: 1.2.4（来自 image_picker）；… file_picker_ohos: 1.0.1（来自 file_picker）…`，
  注入清单可机器提取；build.mjs 的 B26/B27 断言"命中注入包要点名、未命中不得乱归因"。
- **结论**：版本求解失败时必须拿 solver 原文与注入清单求交集 —— 命中即在 detail 点名并给出
  修法方向，未命中才允许归为上游不兼容。归因不得改动任何版本，只输出证据与可选项。

## P-200 PC 解锁态仍列出 ZOrd=-1 的锁屏窗口

- **一手依据**（运行时行为）：HarmonyOS PC / API 26，2026-11-26 两次窗口 dump：
  解锁态 `SCBScreenLock13 … 1 0 -1 0` 与 `SCBScreenLockWifiPan … 1 0 -1 0`（`ZOrd=-1`，隐藏）；
  锁屏态 `SCBScreenLock13 … 1 0 2000 0`，而 `SCBWallpaper3` 为 `1999`，锁屏确实盖在壁纸上。
  复现：`hdc -t 127.0.0.1:38381 shell "hidumper -s WindowManagerService -a '-a'" | grep -i screenlock`。
- **第二处证据**（自检 + 对照实验）：e2e_probe T17 构造三组行（可见锁屏 / 解锁态双隐藏窗 / 无锁屏行），
  T17b 直接对 `detectScreenLockDump` 做正负例；解锁态实跑 l1_patterns E2E 8/8 通过（`/tmp/e2e9.json`），
  证明「隐藏窗放行」不是把锁屏也一并放过。
- **结论**：锁屏判定必须读 ZOrd 列（第 8 列）而不是看窗口名；`ZOrd >= 0` 才算可见锁屏。

## P-201 E2E 返回走根路由平台返回会把 Ability 送进后台

- **一手依据**（运行时行为）：l1_patterns E2E，2026-11-26。
  失败轮：`/tmp/e2e8.json` 中 F01–F05 PASS、F06 `Bad state: _E_FRAME_STALL`、
  F07/F08 `Guarded function conflict`；同刻 hilog：
  `03:44:00.857 app received flutter/platform 'SystemNavigator.pop'`、
  `03:44:00.871 FlutterAbility --> Ability onBackground`、`03:44:00.875 windowStage hidden`。
- **第二处证据**（自检 + 对照实验）：同一工程、同一设备，改成「首页 no-op + 优先点应用内返回 +
  `handlePopRoute().ignore()` + `_pumpSafe` 超时护栏」后 `/tmp/e2e9.json` 为 `ok=true, 8/8 PASS`；
  T18/T19/T20 分别锁定禁 await、返回优先级、pump 必经护栏。
- **结论**：根路由返回在 OHOS 上等价于退出应用（Ability 转后台→引擎不出帧）；
  E2E 必须点应用内控件，且任何 pump 都要有超时护栏，否则失败会表现成死锁而不是断言。

## P-202 patch_enum_dep provenance 落成嵌套目录

- **一手依据**（自检/审计）：l1_patterns 工程 `.flutter-ohos/` 下同时存在
  `provenance.json` 与 `provenance/provenance.json`；后者由 `recordProvenance` 二次补名产生。
- **第二处证据**（工程事实）：同工程 eval 报告 `manualEdits.manualFiles` 含 `pubspec_overrides.yaml`，
  而该文件确实由 `patch_enum_dep --apply` 写入（overrides 内容为 `path: .flutter-ohos/forks/...`）。
  复现：`node scripts/patch_enum_dep.mjs --project <p> --apply; ls <p>/.flutter-ohos/provenance*`。
- **结论**：写盘留痕只允许一个落点 `<project>/.flutter-ohos/provenance.json`；
  路径拼接由 `provenanceDir()` 统一，自检带「不得嵌套」负向断言。

## P-203 平台 ephemeral 目录必须按工具生成物排除

- **一手依据**（工具链行为）：l1_patterns 工程跑完 OHOS fork 的 flutter 命令后 `git status` 出现
  `M ios/Flutter/ephemeral/flutter_native_integration.env`；该文件每次启动被重写。
- **第二处证据**（自检）：eval_report E17 生成物清单加入 `ios/Flutter/ephemeral/*` 与
  `macos/Flutter/ephemeral/*`，同时把 `ios/Runner/Info.plist`、`ios/Runner/AppDelegate.swift`、
  `android/app/build.gradle` 放进 `kept` 负向集，防止规则放宽后把真实源码也放走。
- **结论**：只排除 `<android|ios|macos|linux|windows>/Flutter/ephemeral/` 这一层；
  重算 l1_patterns 得 `manualEdits=0 / accept`（/tmp/eval_l1p2.json）。

## P-204 构建期间自动锁屏会让 e2e 假失败（息屏覆盖必须早于 build）

- **一手依据**（真机）：2026-11-26 l1_patterns 第一次全量跑，`build`/`verify` 均 pass，
  `e2e` 报 `设备处于锁屏状态（窗口列表含 SCBScreenLock）`；
  `hdc shell "hidumper -s WindowManagerService -a '-a'" | grep SCBScreenLock` 显示
  `SCBScreenLock13 ... ZOrd=2000`（可见锁屏），而手工 `power-shell wakeup` + 回车
  `uitest uiInput keyEvent 2054` 后同一窗口变 `ZOrd=-1`。
- **第二处证据**（对照实验）：解锁并对设备执行 `power-shell timeout -o 3600000` 后，
  同一条 `run_pipeline` 命令 `e2e` 阶段 `rc=0, 113.9s`，
  `pipeline.json` 给出 `accept=true / missingStages=[] / featureCompleteness=100.0%（8/8）`
  （`benchmarks/results/bench-run-20261126-l1_patterns/`）。
- **结论**：构建本身 4–6 分钟，PC 默认息屏会在这段时间锁屏，而 e2e 的 preflight 在 build 之后——
  覆盖息屏时间必须提前到阶段循环之前，结束时 `power-shell timeout -r` 还原；
  run_pipeline P17 锁定「无 hdc 不碰设备 / 有设备 -t 定向 / 还原只 -r 不带 -o」。

## P-205 wakeup 不解锁：解锁必须「回车 + 复核窗口表」，按键 rc=0 不算证据

- **一手依据**（真机）：2026-11-26 第二轮全量跑，`env.deviceKeepAwake` 三条全 `ok:true`
  （`Override screen off time to 3600000` / `WakeupDevice is called` / `Restore screen off time`），
  `e2e` 仍 `rc=3、8.9s` 报 `设备处于锁屏状态`。手工 `power-shell wakeup` 后
  `SCBScreenLock13` 的 `ZOrd` 仍为 `2000`；再发 `uitest uiInput keyEvent 2054` 才变 `-1`。
- **第二处证据**（设备事实，同一命令两处读数）：
  `hidumper -s PowerManagerService -a '-a'` 在锁屏态与解锁态都只显示
  `ScreenOffTime: Timeout=60000ms  OverrideTimeout=3600000ms` —— 息屏覆盖与锁屏状态无关；
  且 `power-shell timeout -r` 在「没有待还原的覆盖」时打印 `Restore screen off time failed` 但 `rc=0`
  （幂等，不代表还原失败；同一句在真有覆盖时打印 `Restore screen off time` 并清掉 `OverrideTimeout`）。
- **第三处证据**（负向单测）：run_pipeline P19 / e2e_probe T21、T21b 用假 `run` 覆盖四条路径——
  锁屏→回车→复核变 `-1` 才算 `unlocked`；复核仍锁记 `still-locked` 且尝试满 `maxAttempts`；
  未锁屏时**一个按键都不发**；`judgePreflight` 的失败项必须叫 `screen-locked`（解锁分支依赖该 reason）。
- **结论**：锁屏是独立系统状态，`wakeup` 只点亮屏幕；判「已解锁」的唯一证据是
  `WindowManagerService` 窗口表里锁屏窗口 `ZOrd < 0`。`parseScreenLockDump` / `unlockDeviceIfLocked`
  收敛到 `shared/utils.mjs`，`run_pipeline` 与 `e2e_probe` 共用，避免两处判据漂移。

## P-206 `flutter create` 补的默认文件必须登记进 provenance

- **一手依据**（工具链行为）：干净快照无 `test/`，`flutter create . --platforms ohos` 后
  `git status --porcelain --untracked-files=all` 新增 `test/widget_test.dart`；
  该文件的 mtime 晚于 create 调用，属于工具产物而非人工编辑。
- **第二处证据**（实跑）：同一快照未登记时 eval `manualEdits=1 / accept=false`，
  登记后重跑 `manualEdits=0 / accept=true / missingStages=[]`
  （`benchmarks/results/bench-run-20261126-l1_patterns/pipeline.json`）。
- **第三处证据**（负向单测）：patch_ohos P35 用假 status 对比「调用前已存在」与「调用后新增」两类路径，
  断言只有新增路径被登记。
- **结论**：provenance 必须覆盖"工具补脚手架"这类写入，否则"人工修复数=0"这条验收指标
  对干净树不可复现。

## P-207 产物新鲜度基线是整轮起点，不是收集阶段起点

- **一手依据**（实跑）：干净树全量跑，`eval` 阶段 `startedAt=2026-11-26T01:51:06.512Z`，
  `provenance.json` mtime `2026-11-26T01:48:46.390Z`（scaffold 阶段写出）→
  被判 stale 且未复制进结果目录，`missingArtifacts` 留痕。
- **第二处证据**（代码级契约）：`isArtifactFresh` 只有两个入参（mtime、基线），
  基线由调用方决定；"上一轮遗留"的定义是早于整轮开始，而非早于某个收集阶段开始。
- **第三处证据**（负向单测）：run_pipeline P7 同时断言「早于整轮起点→stale」
  与「整轮内跨阶段 mtime→fresh」，两条方向相反的输入都必须成立。
- **结论**：跨阶段产物（scaffold 写、eval 收集）是本轮证据；基线错位会让 accept=true 的轮次
  仍留下"证据缺失"，使结果目录无法独立复核。

## P-208 integration_test 的 hap 与正式产物同路径

- **一手依据**（真机）：p6 按 e2e → verify 顺序跑，`verify_device` 的 V10 全 SKIP；
  窗口树只有 22 个节点、1 条文本（窗口标题），截图为标题栏 + 纯白内容。
  同一时刻 `build-artifacts.json` 记录 hap 31,803,523 字节，磁盘同名文件实为 170,978,799 字节，
  `GeneratedPluginRegistrant.ets` 含 `IntegrationTestPlugin`。
- **第二处证据**（对照实验）：重跑 `build.mjs` 后同一 `verify_device` 命令 9/9 PASS，
  窗口树回到 38–39 节点 / 5 条业务文本（`/tmp/p6-verify3.log`）。
- **第三处证据**（编排层负向单测）：清单声明 `probeBackend=uitest` 时 e2e 阶段停用，
  从流程上排除"测试产物回流到验收"；run_pipeline P13 断言 uitest 下 `shouldDeferFeatures` 恒 false。
- **结论**：`flutter test -d` 与 `flutter build hap` 共用 `build/ohos/hap/entry-default-signed.hap`，
  后跑的一方覆盖前者。e2e 之后必须重新构建；验收安装前应比对安装包大小与 `build-artifacts.json`。

## P-209 多窗口桌面下窗口原点非零

- **一手依据**（真机）：Sidekick 窗口 bounds `[740,523][2140,1398]`，Dashboard 导航
  `[740,679][853,756]`（中心 796,717）。旧实现把绝对 `x2/y2` 当宽高，中点算成 (1070,699)，
  判定为 bottomLeft，F01–F09 全部报"点击定位失败"（`/tmp/p6-verify2.log`）。
- **第二处证据**（对照实验）：`screenSizeOf` 返回 `{x1,y1,w,h}`、`regionOf`/`locateNode`
  按 `origin + size/2` 比较后，同一命令 9/9 PASS（`/tmp/p6-verify3.log`）。
- **第三处证据**（负向单测）：verify_device S15b 用带原点 bounds 断言 topLeft，
  忽略原点时必须判成 bottomLeft；`--self-test` 31/31 通过。
- **结论**：uitest 的 bounds 与点击坐标都是桌面全局坐标；象限判定必须先减窗口原点，
  只减宽高或只减原点都会把"窗口在右下、控件在窗口左上"判错。

## P-210 首启阻断页必须先解除

- **一手依据**（真机）：覆盖安装后首屏只有兼容性检查页与一个 `Ignore` 按钮，
  业务文本 0 条。清单声明 `dismissButtons=["Ignore"]` 后探针点击一次，
  `dismissTrail=["click(Ignore,1760,1301) rc=0"]` 写入 features.json 与 V10 evidence。
- **第二处证据**（同一命令前后读数）：点击前窗口内业务文本 0 条；点击后 5 条
  （`Sidekick`、`1.1.2`、`Dashboard`、`Projects`、`Explore`），随后 9/9 PASS。
- **第三处证据**（负向单测）：S29 断言 `blockerStillVisible` 只按 `dismissButtons` 判定——
  仍可见返回命中标签，消失或未声明返回 null；阻断页未解除时禁止进入功能点循环。
- **结论**：阻断页由应用自身渲染，属于 Flutter 语义树的一部分，"有文本"不能证明已进首页；
  用 Back 结束阻断页等于退出应用，只能按清单声明的按钮点击解除。

## P-211 FVM 缓存目录 group 缺读权限

- **一手依据**（真机）：应用内执行到 FVM 模块抛
  `PathAccessException: Directory listing failed, path = '<home>/fvm/versions/' (OS Error: Operation not permitted, errno = 1)`，
  栈顶 `_PollingDirectoryWatcher._poll`，调用方 `FvmCacheProvider`。
  `ls -ld` 显示该目录权限 2751：group 有执行位、无读位。
- **第二处证据**（环境事实）：`node -e "fs.readdirSync(<dir>)"` 与 Dart `Directory.list`
  同时报 errno=1，与 Flutter/插件适配无关；`chmod g+r` 后 `stat` 为 2755，
  同一 readdir 返回版本目录列表。
- **结论**：这是宿主环境权限，不是插件缺陷，但位于应用启动路径上，极易被误归因成白屏。
  验收机准备脚本应显式检查该目录可读；探针只报检测结果与 chmod 命令，不代改权限。
  本条为环境事实，不新增可执行判据，因此无负向单测。

## P-212 uitest 与 e2e 双探针互斥

- **一手依据**（真机）：p6 首轮清单声明 `probeBackend=uitest`，编排层仍因"有 --manifest"跑了 e2e；
  e2e 写出的 features.json 覆盖 verify 的 uitest 结果，而 verify 又因 `--defer-features`
  把 V10 降为非关键——V10 非关键 + e2e 未产出 = 功能完备度无人负责。
- **第二处证据**（负向单测）：`shouldDeferFeatures` 增加 `probeBackend` 条件后，
  P13 覆盖四条路径，其中 `uitest + e2eScheduled` 必须仍返回 false；`run_pipeline --self-test` 19/19 通过。
- **第三处证据**（实跑）：uitest 清单全量跑时 e2e 阶段 `skipped`，
  `features.json.source` 为外部探针，V10 保持 critical。
- **结论**：探针后端是清单属性，二者互斥；"有没有清单"不能决定 e2e 是否运行，
  `probeBackend` 才能决定，且 V10 的 critical 必须与后端选择同源。

## P-213 PC 语义树可见性按应用实测

- **一手依据**（真机）：同一台 HarmonyOS PC、同一 `uitest dumpLayout` 命令，
  Sidekick 读到 38 节点 / 5 条业务文本，`Dashboard`/`Projects`/`Explore` 均可按文本点击；
  早期 l1_patterns 在同一机器上业务文本 0 条。
- **第二处证据**（负向单测）：S26b 断言 `flutterContentTextCount` 只数 XComponent 内文本、
  窗口标题不算语义可用；S26 断言只有文本清单受语义树缺失影响，坐标清单不受。
- **结论**：语义树是否暴露取决于 Flutter 版本、应用无障碍语义与窗口状态，不是平台常量。
  V10 必须先测量再选后端：文本 >0 走外部探针，0 条才退回应用内 E2E，不得写死"PC 一律不可读"。

## P-214 `/tmp` 不支持 flock 导致 pub get 永久挂起

- **一手依据**（真机）：HarmonyOS PC 7.0.0.109 / API 26，工程在 `/tmp/cand/...`，
  `flutter pub get -v` 输出末尾
  `Waiting to be able to obtain lock of Swift Package Manager directory: .../ios/Flutter/ephemeral/.swift_pm.lock`
  + `Waiting for another flutter command to release the Swift Package Manager lock...`，
  进程 CPU 0%、无子进程、持续 13 分钟以上（`/tmp/deer-verbose.log`，timeout 100s 截断处即该行）。
- **第二处证据**（对照实验，同一命令）：Dart 探针在同一目录返回
  `LOCK_FAIL ... (OS Error: Permission denied, errno = 13)`；
  同一探针在 `/storage/Users/currentUser/.codex/` 返回 `LOCK_OK`；
  `mount` 显示 `/tmp` 为 hmfs（`acl,nosuid,nodev`）。工程复制到
  `/storage/Users/currentUser/.cache/foh-bench/l2_deer` 后 `flutter pub get` 正常结束。
- **第三处证据**（源码级契约）：`packages/flutter_tools/lib/src/base/file_system.dart` 的
  `runLocked()` 捕获 `FileSystemException` 后 `await Future.delayed(50ms)` 并 `continue`，
  无重试上限；`swift_package_manager.dart` 的
  `generatePluginsSwiftPackage()` 无条件对其调用。
- **负向单测**：build 自检 B30 —— `LOCK_OK`/`LOCK_UNSUPPORTED`/`LOCK_FAIL`/未知 四态必须可分，
  且 `UNSUPPORTED` 不得被判成故障（flutter 会跳过锁）。
- **结论**：`pub get` 的"无输出挂起"要先用锁探针排除卷不支持 flock，再怀疑网络与依赖求解。

## P-215 适配包同代优先：`_ohos` 差一代时换 `_harmonyos`，而不是降主包

- **一手依据**（真机，l2_deer / 2026-11-26）：工程依赖 `device_info_plus: 13.3.0` +
  `device_info_plus_ohos: 0.0.8`，`build.json` 的 S1 输出：
  ```
  Because device_info_plus 13.3.0 depends on device_info_plus_platform_interface ^8.1.0
  and every version of device_info_plus_ohos depends on device_info_plus_platform_interface ^7.0.0,
  device_info_plus 13.3.0 is incompatible with device_info_plus_ohos.
  So, because flutter_deer depends on both device_info_plus_ohos 0.0.8 and device_info_plus 13.3.0,
  version solving failed.
  ```
  同轮 `flutter pub get` 退出码 0，但 `pubspec.lock` / `.dart_tool/package_config.json` 未变动 ——
  安装期失败被退出码掩盖（S1 的 P-198 判据拦下）。
- **第二处证据**（包声明，`pub.dartlang.org/api/packages/<name>`）：
  `device_info_plus_ohos@0.0.8` → `environment.sdk = >=2.19.6 <3.0.0`，
  `dependencies = { device_info_plus_platform_interface: ^7.0.0, flutter_lints: ^2.0.0 }`；
  `device_info_plus_harmonyos@13.3.0` → `environment.sdk = >=3.10.0 <4.0.0`,
  `flutter >=3.38.1`, `dependencies = { device_info_plus: ^13.3.0, 接口包: ^8.1.0 }`,
  `platforms.ohos.pluginClass = DeviceInfoPlusPlugin`。
  主包各代接口要求：`11.5.0 / 12.4.0 → ^7.0.3`、`13.2.0 / 13.3.0 → ^8.1.0`
  （读 `~/.pub-cache/hosted/pub.dev/device_info_plus-<v>/pubspec.yaml`）。
- **第三处证据**（解析器实测，同一台机器同一 Flutter 3.50.0+ohos-1.3.2 / Dart 3.14.0）：
  ```
  # 方案 A：降主包（P-83 路线）
  flutter_lints ^6.0.0        → version solving failed（ohos 包把 lints ^2.0.0 放进运行依赖）
  flutter_lints ^2.0.3 + 主包 12.4.0 → Changed 21 dependencies!（宿主 dev 依赖被迫回退）
  # 方案 B：换同代适配包
  device_info_plus 13.3.0 + device_info_plus_harmonyos 13.3.0
  → Changed 20 dependencies!（接口包 8.1.0，主包版本未动）
  ```
- **负向单测**：triage HIT 组 4 条（同代优先 / 无同代候选回落首个 / 主包版本不可解析时不臆断 /
  选择证据含 rejected 理由）；`patch_ohos` P38–P41（正向换源、12.x 不换、缺主包不换、
  并存时删旧行且幂等）。
- **结论**：适配包与主包存在两套发版序列（`_ohos` 独立 0.0.x、`_harmonyos` 跟随主包 major）。
  检索时必须按 major 对齐优先，找不到同代才退到降主包；"版本号落后"本身不构成判死依据（P-84）。


## P-216 适配包整组同轨：vibration 无同代轨时降 legacy-0x

- **一手依据**（真机，l2_deer / 2026-11-26）：device_info 换同代轨后，S1 报
  ```
  Because vibration 3.2.1 depends on vibration_platform_interface ^0.1.1
  and vibration_ohos >=0.0.3 depends on vibration_platform_interface ^0.0.3,
  version solving failed.
  ```
- **第二处证据**（同一台机的三组 `flutter pub get` 对照）：
  ```
  # A 同代 device_info_harmonyos 13.3.0 + vibration_harmonyos 0.0.1
  Because vibration_harmonyos 0.0.1 depends on device_info_plus_harmonyos ^0.0.5
  and flutter_deer depends on device_info_plus_harmonyos 13.3.0, version solving failed.
  # B 混轨：device_info_plus 13.3.0 + device_info_plus_harmonyos 0.0.5
  #        + vibration 3.2.1 + vibration_harmonyos 0.0.1
  Because device_info_plus 13.3.0 depends on device_info_plus_platform_interface ^8.1.0
  and every version of device_info_plus_harmonyos 0.0.5 depends on ... <=8.0.0,
  version solving failed.
  # C 兼容轨整组：device_info_plus 13.0.0 + device_info_plus_harmonyos 0.0.5
  #        + vibration 3.2.1 + vibration_harmonyos 0.0.1
  Changed 23 dependencies!
  ```
- **第三处证据**（包声明，pub 元数据）：`vibration_harmonyos@0.0.1` 的 `dependencies` 为
  `{ device_info_plus_harmonyos: ^0.0.5, vibration_platform_interface: ^0.1.1 }`；
  `device_info_plus_harmonyos@0.0.5` 要求 `device_info_plus_platform_interface >=7.0.0 <=8.0.0`。
  主包 `vibration 3.2.1` 要求接口 `^0.1.1`。
- **负向单测**：`patch_ohos` P38–P45 —— 同代正向、12.x 降兼容轨、缺主包不换、并存清理幂等、
  整组兼容轨（主包钉 13.0.0 + 两个适配包同时就位）、无 device_info 主包时不得注入、
  主包 >=14 只告警不改写、约束解析器（caret/exact/区间/不满足）。
- **结论**：同一工程内所有鸿蒙适配包必须来自同一条发版序列；轨道由"是否有主包缺少同代适配包"
  决定，而不是逐包独立取最新。


## P-217 桌面窗口补丁的依赖存在性判定

- **一手依据**（真机，l2_deer / 2026-11-26）：工程只依赖 `window_manager`；旧算子按 pub-cache
  目录判定，给 `bitsdojo_window` 写了 fork override，随后 `flutter pub get` 因
  `win32` 版本冲突失败（工程钉 6.4.0，`bitsdojo_window_windows` 要求 `^5.1.1`）。
  修后 `.flutter-ohos/desktop-window.json` 为
  `status=not-present, by=package-config, note=pub-cache 里有同名包，但工程的 package-config 不含它`。
- **第二处证据**（代码级契约 + 自检）：`.dart_tool/package_config.json` 是 pub 解析后的依赖全集，
  含每个包的 `name`/`rootUri`；pub-cache 目录只说明"本机装过"，不说明当前工程依赖。
- **负向单测**：`patch_desktop_window` D8 四层证据正反例 + 无证据返回 `null`；
  D9 lock 不含 `bitsdojo_window`（本机 pub-cache 有）→ `not-present`，清理 stale override/fork
  且保留其它 override。
- **结论**：存在性只按 `package_config > lock > graph > pubspec` 判定；`not-present` 必须顺带
  清理上次误插的 override，否则"修错了"的痕迹会持续毒化 `pub get`。

## P-218 AGC 自动签名瞬态失败的重试边界

- **一手依据**（真机，l2_deer / 2026-11-26）：S4 失败
  `Auto-signing failed: FormatException: Missing extension byte (at offset 4)`；
  同命令重跑 162.6s 成功，产出 `entry-default-signed.hap` 32.2MB
  （`.flutter-ohos/build.json` S4 evidence，exit=0）。
- **第二处证据**（网络层探测 + 解析器实测）：对 AGC provision 端点直接请求返回
  `HTTP/1.1 502 the teamId invalid`、`Content-Length: 0`、`Server: elb`；
  同一次失败被 `parse_errors` 从证据里的 `--no-tree-shake-icons` 误判为 `icon-treeshake`
  （`/tmp/deer-parse.json`，`patternId=icon-treeshake`）。
- **第三处证据**（代码级契约）：自动签名对响应体做 UTF-8 解码；`Auto-signing failed` 文案
  不区分网络层与配置层。
- **负向单测**：`build` B31（FormatException 可重试、reason 带异常类型）/ B32
  （ArkTS 编译错误、`signingConfig` 缺失不重试）；`parse_errors` P18（命令回显不参与分类）/
  P19（真实 tree-shake 错误仍命中）。
- **结论**：只对签名网络层瞬态重试一次；编译/打包错误与签名配置缺失重跑无意义。
  分类前必须剥掉命令回显行。

## P-219 适配包传递依赖与宿主直接依赖的区间冲突

- **一手依据**（真机，l1_xiaozhi / 2026-11-26）：S1 求解失败
  `Because ai_assistant depends on uuid ^4.5.1, version solving failed.`；
  工程同时有 `record_ohos: 1.0.0`，其 pubspec 写 `uuid: ^3.0.7`。
  放宽成 `">=3.0.7 <5.0.0"` 后求解落到 uuid 3.0.7，S1–S7 全过。
- **第二处证据**（代码级契约 + 源码审计）：`record` 主包自身只要 `uuid >=3.0.7`（上界开放），
  收紧到 `^3.0.7` 的是 `record_ohos` 的 pubspec；宿主 4 个文件
  （`config_provider` / `conversation_provider` / `test_screen` / `device_util`）只用 `const Uuid().v4()`，
  该 API 在 3.0.7 与 4.x 都在。
- **负向单测**：`patch_ohos` P46（正向放宽 + 二次幂等 + 替换登记）、P47（适配包不在工程里不许动宿主）、
  P48（已兼容区间不改写、未登记适配包版本只告警）。
- **结论**：区间冲突优先"放宽宿主侧求交集"，不用 `dependency_overrides`（宿主原约束会与 override
  自相矛盾）；放宽后必须由编译阶段验证宿主真实调用面。

## P-220 YAML 指示符开头的版本约束必须加引号

- **一手依据**（真机）：写入 `  uuid: >=3.0.7 <5.0.0` 后 `flutter pub get` 抛
  `YAMLException: Error on line 52, column 9`（不是版本求解失败）。
- **第二处证据**（工具链行为 + 自检）：YAML 规范里 `>` 是折叠块标量指示符，`*` 是别名指示符；
  `quoteYamlConstraint()` 对 `>=3.0.7 <5.0.0` / `>1.0.0` / `*1.0.0` 加双引号，
  对 `^4.5.1` / `2.2.0` / `any` / 空串保持原样。
- **负向单测**：`patch_ohos` P49。
- **结论**：所有生成依赖约束的路径统一过 `quoteYamlConstraint()`，只在首字符是 YAML 指示符时加引号。

## P-221 legacy-sdk 适配包在 Dart 3 下不可解析

- **一手依据**（真机，l1_xiaozhi / 2026-11-26）：注入 `device_info_plus_ohos 0.0.8` 后
  `pub get` 首错 `requires SDK version >=2.19.6 <3.0.0`；工程 SDK 为 Dart 3.14.0。
- **第二处证据**（包元数据）：`device_info_plus_ohos 0.0.8` / `permission_handler_ohos 0.0.8` /
  `flutter_blue_plus_ohos 1.0.2` 的 `environment.sdk` 均为 `>=2.19.6 <3.0.0`；
  同代 `_harmonyos` 包（`permission_handler_harmonyos 13.0.2` 等）为 `^3.9.0`~`^3.11`，Dart 3.14 满足。
- **负向单测**：`patch_ohos` P44（主包 >=14 只告警，但 legacy 适配包必须删）、P50（同代换源 + 幂等）、
  P51（`permission_handler_ohos` → `permission_handler_harmonyos 13.0.2`）、P53（无主包不注入）。
- **结论**：`environment.sdk` 上界 `<3.0.0` 的适配包在 Dart 3 工程里是"必然解析失败"，
  删除而不是降级；有同代 `_harmonyos` 就换过去，没有就告警交 T2/T3。

## P-222 适配包要求主包整组前移

- **一手依据**（真机，l1_xiaozhi）：`just_audio_harmonyos 0.0.1` 要求 `audio_session ^0.2.2`，
  而宿主 `just_audio ^0.9.36` 硬依赖 `audio_session ^0.1.14`，两条线不相交，求解失败；
  改成 `audio_session ^0.2.4` + `just_audio ^0.10.6` 后求解通过并编译成功。
- **第二处证据**（包元数据）：`just_audio 0.10.x` 允许 `audio_session >=0.1.24 <0.3.0`，
  `^0.2.4` 落在该区间内；`audio_session_harmonyos 0.0.1` 的依赖下界 `^0.2.2` 亦然。
- **负向单测**：`patch_ohos` P52（整组前移 + 幂等 + `allowedReplacements` 登记）、
  P53（主包已在目标线时不再改写）。
- **结论**：适配包依赖下界高于宿主主包上界时前移主包（不是降适配包）；成对咬合的包必须成组前移，
  调用面由 `usage` 记录并在编译期验证。

## P-223 record 六包交集非空但编译期断裂：钉 `record_platform_interface 1.2.0`

- **一手依据**（真机编译输出，l1_xiaozhi / 2026-11-26）：
  ```
  /storage/Users/currentUser/.pub-cache/hosted/pub.dev/record_linux-0.7.2/lib/record_linux.dart:12:7: Error:
  The non-abstract class 'RecordLinux' is missing implementations for these members:
   - RecordMethodChannelPlatformInterface.startStream
  record_linux.dart:36:16: Error: The method 'RecordLinux.hasPermission' has fewer named arguments ...
  ```
  钉 `record_platform_interface: 1.2.0` 后 `flutter build hap` S1–S7 全过，
  真机 `install` + `aa start` PASS。
- **第二处证据**（可复跑断言）：`patch_adapter_pin` 从 `.dart_tool/package_config.json` + 各包 pubspec
  实时复算 record 六包约束交集，结果 `>=1.5.0 <2.0.0` **非空** —— 正好证明"pub get 能过、
  断裂在编译期"，而不是另一处求解冲突。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_adapter_pin.mjs --project ~/.cache/foh-bench/l1_xiaozhi`
  输出 `changed/plan` 中 `record_platform_interface resolved=1.2.0`；
  对已修复工程为 `alreadyPinned=true`。
- **负向单测**：`patch_enum_dep` P-223 六条（建段 / 幂等 / 换版本原地替换 / 与既有 path 覆盖共存 /
  同名 path 块 `kept-block` / 嵌套同名段不算顶层）；`patch_adapter_pin` 19 条。
- **结论**：版本区间非空 ≠ 能编译；平台实现包缺接口成员的错误要回到 interface 包版本上钉，
  且钉版只写 `pubspec_overrides.yaml`，保留 `pubspec.yaml` 自带 overrides。

## P-224 API 26 `MediaSource` 新增成员导致 ArkTS 编译中断

- **一手依据**（真机编译 + SDK 声明）：`flutter build hap` 在 ArkTS 阶段报 `just_audio_harmonyos 0.0.1`
  的 `MediaSource` 缺成员；SDK
  `/storage/Users/currentUser/command-line-tools/sdk/default/openharmony/ets/api/@ohos.multimedia.media.d.ts`
  中 `interface MediaSource` 声明 `enableOfflineCache(enable: boolean): void`（@since 23，4598 行）
  与 `getID(): string`（@since 26.0.0，4608 行）。
- **第二处证据**（实测 apply）：`/tmp/ark-real` 集成测试 dry-run 命中 2 个缺口，`--apply` 后
  生成 fork 并补成员、`pubspec_overrides.yaml` 指向 fork；对已补过的 `l1_xiaozhi`
  dry-run 输出 `missing=[]`（幂等，符合预期）。
- **负向单测**：`patch_arkts_api` 17 条（d.ts 接口块抽取、成员差集、登记表回退、未登记版本拒绝、
  幂等、fork 排除 `oh_modules`/`build`/`.hvigor`、marker/overrides/provenance 落点）。
- **结论**：ArkTS 接口缺口以 SDK d.ts 为准做差集；SDK 声明但登记表无实现体 → `unhandled` 只报告，
  绝不生成空壳。

## P-225 外部窗口抢焦点导致 dumpLayout 只返回条带

- **一手依据**（真机，HarmonyOS PC 7.0.0.109 / API 26）：运行期间 RustDesk / ToDesk / WorkBuddy
  弹窗抢焦点，`uitest dumpLayout` 的 `ContainerModal` 包围盒高度从 1286 降到 59，
  `locateNode` 全 miss；`aa start -a EntryAbility -b <bundle>` 置顶后同一清单复跑恢复 PASS。
- **第二处证据**（代码级契约 + 自检）：实测置顶不重置底部 tab 选中状态，因此可以每个 feature 前都执行；
  `raiseAbilityArgv()` 为纯函数，S30 断言 argv 顺序与空 bundle 返回 `null`。
- **第三处证据**（同一台机器实测窗口高度分布）：`dumpLayout` 里各窗口的最大可见高度为
  桌面根 1920 / WorkBuddy 1622 / 被测 Flutter 1286 / 另一应用 1286 —— 被测窗口正常态是参照窗口的
  0.79，被压成条带时是 59/1622 = 0.04。据此把"置顶是否生效"写成比例判据，
  参照系排除 `com.ohos.sceneboard` 与空 bundleName。
- **复跑命令**：
  `hdc -t 127.0.0.1:38381 shell aa start -a EntryAbility -b <bundle>` 后
  `hdc ... shell uitest dumpLayout -p /data/local/tmp/x.json`。
- **负向单测**：`verify_device` S30（argv 形态）、S32（条带判遮挡 / 正常放行 / 单窗口不误判 / 缺窗口判遮挡）、
  S33（V7 只在未命中/遮挡且未到第 3 轮时重抓，可见树与末轮不重试）。
- **结论**：`dumpLayout` 只反映可见窗口；高度骤降或坐标越界时先置顶再抓，别直接判功能失败。
  置顶后必须复测高度，`aa start` 返回 0 不等于窗口真的在最前。V7 白屏检查复用同一套
  置顶重抓（最多 3 轮），只重试量具状态，不拿遮挡当白屏结论。

## P-226 适配包主包为传递依赖时不得注入 legacy 适配包

- **一手依据**（真机，l2_wonderous / 2026-11-26）：首次流水线 S1 失败，
  `flutter pub get` 原文 `Because every version of connectivity_plus_ohos ... version solving failed`；
  `connectivity_plus_ohos 0.0.3` 的 `environment.sdk >=2.19.6 <3.0.0` 与 Dart 3.14 不可解，
  且接口 `^1.2.4` 与 `connectivity_plus 6.x/7.x` 的 `^2.x` 无交集。
- **第二处证据**（依赖图）：`connectivity_plus` 不在 `pubspec.yaml`，
  由 `internet_connection_checker 3.0.1` 的 `connectivity_plus ^6.1.1` 带入 —— 即"主包只是传递依赖"。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <工程> --plan .flutter-ohos/migration-plan.json`
  然后 `flutter pub get`；修复后注入清单里不再出现 `connectivity_plus_ohos`，
  并在 `versionWarnings` 里留下"legacy-sdk 未注入"的记录。
- **负向单测**：`patch_ohos --self-test` P54 / P55。
- **结论**：判"主包在不在工程里"要看已解析包集合，不能只 grep pubspec 行；
  legacy-sdk 适配包一律不注入，且跳过必须显式记账。

## P-227 `hdc install -r` 保留 data，首启类断言需要清单声明清理

- **一手依据**（真机，l2_wonderous / 2026-11-26）：完成 onboarding 后重新 `install -r` 启动，
  `dumpLayout` 直接落在首页（`打开主菜单` / `Wonder 8 之 1.`），
  引导页文本 `Wonderous` / `穿越过去之旅` / `页 3 之 1.` 一条不剩 —— 首启断言必红。
- **第二处证据**（工具链行为）：`hdc shell bm clean -h` 列出 `-d, --data  clean bundle data files by bundle name`；
  实际执行 `bm clean -n com.gskinner.flutter.wonders -d` 返回 `clean bundle data files successfully.`，
  随后 `aa start` 的 `dumpLayout`（窗口 586、32 节点）重新出现引导页四要素。
- **复跑命令**：
  `hdc shell bm clean -n <bundle> -d` → `hdc shell aa start -a EntryAbility -b <bundle>` →
  `hdc shell uitest dumpLayout -p /data/local/tmp/x.json`。
- **负向单测**：`verify_device --self-test` S31（仅严格 `true` + 有 bundle 才生成清理命令）。
- **结论**：首启态属于可变设备状态；清单必须能声明 `clearAppData: true`，
  清理动作作为 critical 前置（V3b）出现在报告里，失败即关门。
- **结论**：`dumpLayout` 只反映可见窗口；高度骤降或坐标越界时先置顶再抓，别直接判功能失败。

## P-228 固定 2 空格注入依赖破坏 4 空格缩进的 pubspec

- **一手依据**（真机，l2_v2ex / 2026-11-26）：patch 后 `flutter pub get` 报
  `Error on line 38, column 12: Mapping values are not allowed here`；
  `nl -ba pubspec.yaml` 显示注入的 `path_provider_ohos: 2.2.1` 为 2 空格，
  原 `flutter:` 为 4 空格 —— 后者被 YAML 当作前者的嵌套映射。
- **第二处证据**（代码级自检）：旧存在性正则 `^\s{2}<dep>` 无法匹配 4 空格子项，
  重跑会重复插入；改成 `^\s+<dep>` 后 P24b 的二次调用返回 `changed=false`。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <工程> --write` 后
  `flutter pub get`；再执行 `node "$SKILL_DIR"/scripts/patch_ohos.mjs --self-test`。
- **负向单测**：P24b（4 空格工程必须插入 4 空格、不得出现 2 空格注入行、二次调用幂等）、
  P24c（`dependency_overrides` 注入跟随缩进）。
- **结论**：依赖注入不能假定 2 空格；缩进必须从原文件读取，否则 patch 成功但 pub get 必败。

## P-229 `share_plus_ohos 1.0.0` 与 `share_plus <13` 代次不兼容

- **一手依据**（真机，l2_v2ex / 2026-11-26）：构建 S1 原文
  `Because share_plus >=11.1.0 <13.0.0 depends on share_plus_platform_interface ^6.1.0
  and every version of share_plus_ohos depends on share_plus_platform_interface ^7.0.0 ... version solving failed`。
- **第二处证据**（工具链行为）：把 `share_plus` 升到 13.3.1 后，求解链出现
  `device_info_plus`（`win32 <6`）与 `share_plus`（`win32 ^6`）冲突；
  `package_info_plus ^9` 亦要求 `win32 <6` —— 证明升主包要连带升一族 plus 插件。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <工程> --write` 后 `flutter pub get`；
  修复后 pubspec 中无 `share_plus_ohos`，且 `share_plus` 保持 `^12.0.1`。
- **负向单测**：`patch_ohos --self-test` P56。
- **结论**：适配包要求的接口代次超过宿主主包代次时，先算"升主包是否要连带升一族插件"；
  代价过大且宿主未直接使用该插件 → 移除适配包、保留主包原版本，并显式告警。

## P-230 OHOS 版 Flutter 3.50 移除 `ExtendSelectionByPageIntent`

- **一手依据**（真机，l2_v2ex / 2026-11-26）：S4 原文
  `extended_text_field-16.0.2/lib/src/official/widgets/editable_text.dart:4894:31: Error: Type 'ExtendSelectionByPageIntent' not found`。
- **第二处证据**（包 changelog + 复编译）：17.0.0 changelog 为 "Migrate to Flutter 3.44.0"；
  升到 17.0.0 后该错消失，转为 `text_field.dart:215/356`、`editable.dart:1789` 三处
  `TargetPlatform.ohos` 穷尽 switch（新版包改用新 API）。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <工程> --write`（触发 `TOOLCHAIN_DEP_BUMPS`）后
  `flutter build hap`；或 `node "$SKILL_DIR"/scripts/patch_ohos.mjs --self-test` 看 P57。
- **负向单测**：P57（`^16.x` 前移、`^15.x` 不动、已放行 17 不动）。
- **结论**：这类"工具链耦合"不作为适配问题上报；用"约束是否放行目标版本"做闸门前移，
  且只前移该包，不牵连整组依赖。

## P-231 骨架完整性必须复核：`ohos/` 存在 ≠ 骨架可构建

- **一手依据**（真机，l2_v2ex / 2026-11-26）：构建 S4 原文
  `> hvigor ERROR: 00304004 Not Found ... Hvigor config file <工程>/ohos/hvigor/hvigor-config.json5 does not exist`；
  同一时刻 `ohos/` 里 `build-profile.json5`、`hvigorfile.ts`、`AppScope/app.json5` 等 8 个基础文件都在，
  阶段 2′ 报告 `scaffold: skip`。
- **第二处证据**（代码级契约）：`flutter_tools/templates/app/ohos.tmpl` 里
  `hvigor/hvigor-config.json5.tmpl`、`hvigorconfig.ts.tmpl`、`entry/src/main/resources/base/element/{string,color}.json`、
  `base/media/icon.png` 都是模板固定产物；`entry/src/main/module.json5` 引用了
  `$string:module_desc`/`$media:icon`/`$color:start_window_background`。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <工程> --write` →
  检查 `ohos/hvigor/hvigor-config.json5`、`ohos/hvigorconfig.ts` 是否存在 →
  `flutter build hap`；`node "$SKILL_DIR"/scripts/patch_ohos.mjs --self-test` 看 P59/P60。
- **负向单测**：P59（删 hvigor 配置 / entry 资源必须判残缺）、P60（不引用资源时不得误判）。
- **结论**：骨架判定要查"缺了 hvigor 就起不来"的文件；`ohos/ 已存在` 必须先复核再决定是否跳过；
  降级模板必须是"能构建的最小集"，且写完回读复核。

## P-232 版本闸门要用解析后的版本，不能沿用旧快照

- **一手依据**（真机，l2_v2ex / 2026-11-26）：`patch_enum_dep --apply` 报告 0 个受害者（不 fork），
  随后构建 S4 报 `extended_text_field-17.0.0/.../text_field.dart:215` 的 `TargetPlatform.ohos` 穷尽 switch。
- **第二处证据**（代码级自检）：`.dart_tool/package_config.json` 在 patch 阶段后仍指向 16.0.2，
  直到构建 S1 的 `pub get` 才变成 17.0.0 —— 即"约束已前移、解析未跟上"。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_enum_dep.mjs --project <工程> --apply`（输出里应出现
  `依赖解析：flutter pub get ... → extended_text_field 16.0.2 → 17.0.0`），再 `flutter build hap`。
- **负向单测**：`patch_enum_dep --self-test` 三条（判落后 / 约束不放行不判 / 已新版不判）。
- **结论**：凡是按"解析后版本"做判定的算子，都要先确认解析快照与 pubspec 约束一致，
  否则修复算子在正确的时间给出错误的"无受害者"。

## P-233 provenance 行级白名单必须登记实际写入行（含缩进）

- **一手依据**（真机，l2_v2ex / 2026-11-26）：`eval-report.json` 报 `manualEdits=1`、`manualFiles=["pubspec.yaml"]`；
  `git diff --unified=0 -- pubspec.yaml` 的 5 条新增依赖与 1 条版本替换全部来自 `patch_ohos`，
  `provenance.json` 也记录了 `patch_ohos/t0-ohos-deps` 与 `patch_ohos/dependency-fixes` 两次写盘。
- **第二处证据**（代码级自检）：同一 diff 的新增行是 4 空格缩进（`    path_provider_harmonyos: 2.1.6`），
  而旧 `allowedAdds` 固定按 2 空格登记（`  path_provider_harmonyos: 2.1.6`）——内容相同、仅缩进不同。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <工程> --write --triage <工程>/.flutter-ohos/triage.json`，
  再 `node "$SKILL_DIR"/scripts/eval_report.mjs --dir <工程>/.flutter-ohos --project <工程>`，
  期望 `manualEdits.value === 0` 且 `manualFiles` 为空。
- **负向单测**：`patch_ohos --self-test` P24b（4 空格插入行）、P61（allowedAdds 等于最终文本实际行）、
  P62（`findDependencyDeclarationLine` 缺失依赖返回 null）、P63（重跑时适配包已就位仍登记实际行）。
- **结论**：provenance 的 `allowedAdds` 是"逐行核对 diff"的证据，必须与最终文件字节一致；
  登记值应由写盘函数返回或写完后回读，不能由另一处按固定风格重新拼接。

## P-234 注入适配包无可解版本时撤注入重解（而不是降级上游）

- **一手依据**（真机，l3_proxypin / 2026-11-26 / HarmonyOS 7 API 26 / flutter 3.50.0+ohos-1.3.2）：
  `benchmarks/results/bench-20261126-l3_proxypin-r2/pipeline.json` 的 `build` 阶段 `status=fail`、
  `gate.open=false`，`stdoutTail` 里 S1 的求解原文是
  `every version of flutter_js_ohos depends on http ^0.13.4` + `flutter_js 0.8.7 depends on http ^1.0.0`
  → `version solving failed`。
- **第二处证据**（工具链行为，本机 pub-cache）：`flutter_js` 只有一个满足 `^0.8.7` 的版本（`0.8.7`），
  而 pub 上 `flutter_js_ohos` 的每个版本都声明 `http: ^0.13.4` —— 两侧区间不相交，
  不存在"换个版本就对得上"的第三解，因此 P-199 的"由人选边"在这一点上没有可选项。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/run_pipeline.mjs --project <proxypin 缓存> --id l3_proxypin --results <目录>`，
  期望 S1 `detail` 含 `撤注入 2 处：flutter_js_ohos、file_picker_ohos`；`build.json` 的 `adapterDrops`
  依次为 `flutter_js_ohos`（第 1 轮，第 15 行）与 `file_picker_ohos`（第 2 轮，第 13 行），各带 `solverPair`
  求解原文 —— 撤一次会解除一层约束并暴露下一层，单轮只撤一个包仍会红（实测 r5，build-only）。
  最终验收见 `benchmarks/results/bench-20261126-l3_proxypin-git-r4/pipeline.json`：
  `stagesRun=15`、`failed=[]`、`buildGate=true`、`deviceGate=true`、功能 6/6、`manualEdits=0`、`accept=true`。
- **负向单测**：`build.mjs --self-test` B33（命中即撤且带 Because 原文）、B34（已撤过不再撤 /
  未点名注入包的冲突一律不撤）、B35（删除范围：dependencies 单行 + overrides 整块）、
  B36（`dev_dependencies` / `flutter` 段同名键不误删）。
- **结论**：撤掉**自己注入**的那一行不改变上游语义，属于"恢复上游原状"，与 P-199 禁止的
  "替人在两侧之间选版本"是两件事；判定依据必须是求解原文点名了注入清单里的包，不许按包名猜测。

## P-235 生态检索复用镜像源 + 有界并发（避免 triage 撞 240s 超时）

- **一手依据**（真机，l3_proxypin / 2026-11-26 / HarmonyOS 7 API 26 / flutter 3.50.0+ohos-1.3.2）：
  `benchmarks/results/bench-20261126-l3_proxypin-git-r3/pipeline.json` 的 `triage` 阶段
  `status=fail`、`rc=null`、`seconds=240`、`stdoutBytes=0`、`missingArtifacts=["triage.json（上一轮遗留，未复制）"]`；
  后续 build/verify/eval 全部 `skipped: 前序阶段 triage 失败`。
  工程 `.dart_tool/package_config.json` 实测 30 个声明 `android`/`ios` 的插件，
  每个插件 4 个候选名 → 120 次串行 `curl https://pub.dev/api/packages/<name>`。
- **第二处证据**（工具链行为，本机实测同一接口）：
  `curl -w '%{http_code}' https://pub.dev/api/packages/device_info_plus` **2.832s**；
  `PUB_HOSTED_URL=https://pub.flutter-io.cn` 同一路径 **0.162s**。
  即使用户已按镜像配置 `flutter pub get`，旧实现仍硬编码 pub.dev，120 次 ≈ 340s > 240s。
- **复跑命令**：
  `PUB_HOSTED_URL=https://pub.flutter-io.cn node "$SKILL_DIR"/scripts/run_pipeline.mjs --project <l3_proxypin> --id l3_proxypin --results <目录>`，
  期望 triage 在 420s 外层预算内产出 `triage.json`（162 个包、`unresolved=0`、Gate2 打开）；
  本机实测 14–16s 完成。用归档的 `bench-20261126-l3_proxypin-git-r4/l3_proxypin/project-graph.json`
  复跑，得到与归档 `triage.json` **完全相同**的 T 分布
  （`T0=9 T1=105 T2=4 T3=9 T-NA=4 T-PLAT=29 T-UNREACH=2`、`unresolved=0`、`coverage=1`），
  且在线检索过的包在 `chain[B].evidence` 里带上 `pubApiBase="https://pub.flutter-io.cn"` 与
  `probeConcurrency=8`；离线/短路判定不含该字段。
- **负向单测**：`triage_plugins.mjs --self-test` HIT 组 7 条 —— 默认源回落 `https://pub.dev`、
  `PUB_HOSTED_URL` 生效且去尾斜杠、`FOH_PUB_API_BASE` 优先、显式空串不得覆盖成空 base、
  并发度缺省 8 / `3`→3 / `99`→16 / `0`→8（非法值不得静默变串行）、
  B 步骤 evidence 在线带 `pubApiBase` 且离线不得伪造字段（负向）。
- **回归锁**：`run_pipeline.mjs --self-test` P16 —— triage 外层超时（420s）必须大于
  生态检索最坏耗时（候选数 × 并发上限 × 单请求上限），否则改并发/超时会把超时重新引回来。
- **结论**：检索源必须与 `pub get` 用同一镜像（半连通会让"包能装、分型超时"）；
  候选探测必须有界并发，且结果顺序按候选名而非完成顺序回填，否则 `triage.json` 不可复现。

## P-236 enum-dep 的「或模式」把枚举值当 bool（布尔比较必须整条前插）

- **一手依据**（真机，l3_smoothapp / 2026-11-26 / HarmonyOS 7 API 26 / flutter 3.50.0+ohos-1.3.2）：
  `bench-20261126-l3_smoothapp-build5` 的 build 在 kernel_snapshot 阶段红：
  `lib/helpers/camera_helper.dart:47:70: Error: A value of type 'TargetPlatform' can't be assigned to a variable of type 'bool'`
  —— 指向 `defaultTargetPlatform == TargetPlatform.ohos || TargetPlatform.android || ^`；
  该行是算子写入的（工程 `git diff` 可见），不是上游业务代码。
- **第二处证据**（代码级契约）：`case TargetPlatform.ohos || TargetPlatform.android:` 在 switch 模式语境合法，
  所以只用模式语境做样例时 19 条断言全绿也拦不住；布尔比较语境下 `||` 右侧必须是 `bool`。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_enum_dep.mjs --project <工程> --include-project --write`，
  再 `grep -n 'defaultTargetPlatform == TargetPlatform.ohos' lib/helpers/camera_helper.dart`
  期望输出形如 `X == TargetPlatform.ohos || X == TargetPlatform.android || X == TargetPlatform.iOS`。
- **负向单测**：`patch_enum_dep --self-test` 48/48 —— 含"整条比较式前插"、"比较语境下 `orInserted` 必须 0"、
  "历史坏形态自愈"、"`!=` 不动"、"`=>` 分支归 C 不被 D 误抓"、"工程 lib/ 纯修复必须落盘"。
- **结论**：规则 B（或模式）只能用于 switch 模式；遇到 `==` 邻接必须让给规则 D 走完整比较式，
  并把"修复计数"计入落盘判断（否则文件没变、build 照红）。

## P-237 OHOS 的 `Abi` 多出 `ohosArm64`：全量 `@AbiSpecificIntegerMapping` 在 AOT 阶段 exit 254

- **一手依据**（真机，l3_smoothapp / 2026-11-26）：
  `benchmarks/results/bench-20261126-l3_smoothapp-build5/l3_smoothapp/build.json` 的 S4 evidence 含
  `Error: error: AbiSpecificInteger 'Int32' is missing mapping for 'ohos_arm64'.` 与
  `Dart snapshot generator failed with exit code 254`；hvigor 外层只回 `00308018`。
- **第二处证据**（代码级契约，本机 pub-cache）：
  `jni 1.2.1` 的 `lib/_internal.dart` 用 `@AbiSpecificIntegerMapping` 写死 Abi→类型表，
  圆括号内**没有** `Abi.ohosArm64` 键（`grep -c ohosArm64` 为 0）；
  OHOS fork 的 `dart:ffi` 的 `Abi` 枚举比上游多 `ohosArm64`，常量表缺键即编译期错误。
  该包由 `sentry_flutter 10.4.0` 间接引入，OHOS 侧不使用 JNI 仍会被 AOT 编译。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/patch_abi_mapping.mjs --project <工程> --class Int32 --apply --error "<原始报错>"`，
  再 `flutter pub get`，然后单独跑
  `flutter --quiet assemble --no-version-check -dTargetPlatform=ohos -dBuildMode=release -dOhosArchs=ohos-arm64 ohos_aot_bundle_release_ohos-arm64`，
  期望 exit 0（实测本机 exit 0）。
- **负向单测**：`patch_abi_mapping --self-test` 6/6 —— 含"无 32 位 ARM 锚点必须拒绝、不得猜 macosArm64"、
  "已存在 ohosArm64 幂等不改字节"、"保留工程原有 overrides"；
  `parse_errors --self-test` P20 —— 只有 254 / 别的架构 / exit 255 不得命中 `aot-abi-missing-ohos`。
- **结论**：映射值必须与 64 位 ARM 锚点同值（`linuxArm64` 优先，其次 `androidArm64`）；
  `macosArm64` 在该包里被特意写成 `Int64()`，拿它补映射是改语义而不是补映射。

## P-238 `lib/main.dart` 只是入口选择器时，必须显式透传 `-t`

- **一手依据**（真机，l3_smoothapp / 首次装机）：hilog 原文
  `The app must not be started using the main.dart file`，`aa start` 后进程立即退出；
  工程 `lib/main.dart` 在非 Android 分支直接 `exit(2)`，真入口是
  `lib/entrypoints/dev/main_dev.dart`。
- **第二处证据**（运行时行为）：`bench-20261126-l3_smoothapp-build6` 在
  `--dart-entrypoint lib/entrypoints/dev/main_dev.dart` 下 build 8/8 通过，
  V4 冷启成功、V5 `pid` 存活、V7 控件树出现 Flutter `XComponent`。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/run_pipeline.mjs --project <smooth_app> --id l3_smoothapp --results <目录> --manifest <...> --dart-entrypoint lib/entrypoints/dev/main_dev.dart`，
  期望 `pipeline.json.env.dartEntrypoint` 记录绝对路径，`build.json` 的 `dartEntrypoint` 同值。
- **负向单测**：`build.mjs --self-test` B37（带入口必须出现 `-t <路径>`）、
  B38（不带入口不得凭空加 `-t`）；入口文件不存在时必须拒绝并列出候选入口。
- **结论**：入口参数属于"构建输入"，必须进 `build.json` 与 `pipeline.json` 的 env 记录；
  不要通过改 `lib/main.dart` 或加 `--dart-define` 绕过入口选择。

## P-239 `rive_native` 在 OHOS 无渲染上下文：构建通过、进程存活、窗口全白

- **一手依据**（真机，l3_smoothapp / rive 0.14.11 → rive_native 0.1.11 / 2026-11-26）：
  `benchmarks/results/bench-20261126-l3_smoothapp-build6/l3_smoothapp/verification-report.json`
  的 V6 evidence：
  `MethodChannel# --> method not implemented` 与
  `MissingPluginException(No implementation found for method getRenderContext on channel rive_native)`；
  同一次运行 V5 进程存活、V7 控件树只有 `XComponent`、V8 截图纯白。
- **第二处证据**（代码级契约，本机 pub-cache）：`rive_native 0.1.11` 的 `pubspec.yaml`
  `flutter.plugin.platforms` 只有 android/ios/macos/windows/linux（无 ohos）；
  `lib/src/rive_native_ffi.dart` 的 `initialize()` 用 `MethodChannel('rive_native')`
  调 `getRenderContext` 取平台侧 render context 指针。缺平台实现 + 缺 `librive.so` 的 OHOS 产物，
  两者都不是 Dart 层能补的。
- **复跑命令**：
  `hdc shell aa force-stop org.openfoodfacts.smooth_app && hdc shell aa start -b org.openfoodfacts.smooth_app -a EntryAbility`，
  再 `hdc shell hilog -x | grep rive_native`，期望复现上述方法未实现日志；
  `node "$SKILL_DIR"/scripts/verify_device.mjs --project <smooth_app> --out <目录>` 期望 V6 fail、gate 关闭。
- **负向单测**（回归锁）：`verify_device.mjs --self-test` S18 —— `scanFatalHits` 对
  `MissingPluginException` 必须返回致命命中清单、干净日志必须返回 null；V6 的判定是
  "命中即 critical fail"，V5/V7/V8 全过也不能翻案。
- **结论**：这类"FFI + 平台渲染后端"的包，构建成功不代表功能可用；
  没有合法的 Dart 层修法，只能标 build-only / functional-blocked，不许改业务代码绕开动画。

## P-240 工程在 monorepo 子包时 manualEdits 判 null：可审计项目被当成"非 git 仓库"

- **一手依据**（实测，l3_smoothapp / 2026-11-26）：
  `git -C benchmarks/_cache/l3_smoothapp/packages/smooth_app rev-parse --show-toplevel`
  输出 `benchmarks/_cache/l3_smoothapp`（仓库根），
  `git -C <工程> ls-files -- . | wc -l` 输出 `1937`。
  旧口径 `isOwnRepo(toplevel, projectDir)` 因此返回 false，`countManualEdits` 直接
  返回 `count=null / tracked=false`，报告结论出现
  「人工修复数无法计算（非 git 仓库）—— 不判通过」。
- **第二处证据**（git 行为实测，git 2.56.1）：porcelain 路径**始终相对仓库根**，
  与 cwd 无关 —— 在 `packages/smooth_app` 下执行
  `git status --porcelain --untracked-files=all -- .` 输出前缀是 `packages/smooth_app/`；
  因此子树审计必须显式剥掉 `scopePrefix`，否则路径既对不上 provenance，
  也会把兄弟子包的改动算进本工程。
- **复跑命令**：
  `node "$SKILL_DIR"/scripts/eval_report.mjs --dir <结果目录> --project <工程>`，
  期望 `metrics.manualEdits.scope = "scoped-repo"`、`scopePrefix = "packages/smooth_app"`、
  `outsideScopeIgnored = 0`；`l3_smoothapp` 实测 `count = 0 / totalChanged = 800 /`
  `ignoredGenerated = 762`。
- **负向单测**：`eval_report.mjs --self-test` E27（`auditScope` 三态 + 越出仓库 → none）、
  E28（父仓库内已跟踪子包：子包外 `sibling.txt` 改动不得计入，`count` 必须为 1）、
  E29（父仓库内未跟踪子目录 → 必须仍为 null）、E30（非仓库目录 → null，不得报 0）。
- **结论**："toplevel ≠ 工程目录"不等于"不可审计"：还要问子树有没有已跟踪文件。
  已跟踪 → scoped 审计（每条件命令带 `-- .`）；未跟踪 → 继续判 null。
  判 null 必须是保守侧，但不能把可测的项目长期挡在分母外。

## P-241 patch_platform_os_alias 幽灵叉包：未依赖的包被 pub-cache 按名命中

- **一手依据**（实测，L4 自建样板 / 2026-11-26）：跑完 OS 别名修复后工程根出现
  `pubspec_overrides.yaml` 与 `.flutter-ohos/forks/system_info2/`，而该工程
  `.dart_tool/package_config.json` 的 `packages[].name` 集合里没有 `system_info2`。
- **第二处证据**（代码级契约）：`shared/utils.mjs#resolveUpstreamPackageSourceDir`
  在 `package_config.json` 未命中时按名回退到 pub cache —— 说明"能按名找到源码"
  不等于"工程依赖它"，成员资格必须在叉包之前单独判定。
- **复跑命令**：`node "$SKILL_DIR"/scripts/patch_platform_os_alias.mjs --self-test`，
  期望 S12 通过：构造只含 `app` 包、pub cache 另放 `system_info2-4.0.0` 的工程，
  `plan.status = "not-present"` 且 `pubspec_overrides.yaml` / `.flutter-ohos/forks/system_info2` 均不生成。
- **结论**：叉包/写覆盖前先过 `isPackageInProject()`（先查 `package_config.json`，
  缺失才退 pubspec/lock 声明）；不在依赖闭包即 `not-present`，不写盘。

## P-242 Flutter module 平台目录是 `.ohos/` 而非 `ohos/`

- **一手依据**（真机，L4 / 2026-11-26）：module 工程跑 `verify_device`，V7 报
  「控件树里找不到被测应用（未知 bundleName）的窗口」——因为 bundleName 在
  `<proj>/.ohos/AppScope/app.json5`，旧逻辑只读 `<proj>/ohos/AppScope/app.json5`。
  修复后 `bench-20261126-l4_hybrid-run4` 的 V7/V8/V10 全 pass、`accept=true`。
- **第二处证据**（工具链实测）：`flutter create --template=module` 产物的平台目录是 `.ohos/`；
  对 module 误跑 `flutter create` 生成空 `ohos/` 后，`flutter build hap` 报
  `Cannot find module 'flutter-hvigor-plugin'` —— 证明 `.ohos/` 才是真实平台目录。
- **复跑命令**：`node "$SKILL_DIR"/scripts/shared/utils.mjs --self-test`（U23）、
  `node "$SKILL_DIR"/scripts/verify_device.mjs --self-test`（S34/S35）。
- **负向单测**：U23（module 优先 `.ohos`、普通工程优先 `ohos`、未生成 module 仍落 `.ohos`）；
  S35（module 工程即使残留 `ohos/` 也必须优先 `.ohos/`，去掉 module 声明后回落 `ohos/`）。
- **结论**：所有"平台目录在哪"的判断统一走 `resolveOhosPlatformDir()`，禁止各自拼 `ohos/`；
  module 的隐藏目录 `.ohos/` 优先级高于残留 `ohos/`。

## P-243 module 的 hvigor 产物在 `.ohos/entry/build/...`

- **一手依据**（真机，L4 / 2026-11-26）：`bench-20261126-l4_hybrid-run4` 的 S5 从
  `.ohos/entry/build/default/outputs/default/entry-default-signed.hap` 找到并安装签名 hap；
  V4/V5/V5b（安装、冷启、进程存活）全 pass。
- **第二处证据**（扫描范围实测）：仅扫 `<proj>/build` 与 `<proj>/ohos` 时 `findHapArtifacts`
  返回空，而 module 的真实产物就在 `.ohos/` 下 —— 说明扫描 roots 缺 `.ohos/` 会漏掉已签名 hap。
- **复跑命令**：`node "$SKILL_DIR"/scripts/build.mjs --self-test`；真机一轮
  `run_pipeline` 查看 S5 `hapArtifacts` 是否包含 `.ohos/entry/build/.../entry-default-signed.hap`。
- **结论**：S5 扫描 roots 与 `guessHap`/`guessHapPath` 候选都要覆盖 `.ohos/`；
  精确候选 `.ohos/entry/build/default/outputs/default/entry-default-signed.hap` 优先。

## 能力族 media.tts（flutter_tts）置信度 medium → high

- **一手依据**（代码级契约，`flutter_tts_ohos` 4.2.5 / 2026-11-26 本地解包核对）：
  `ohos/src/main/ets/components/plugin/FlutterTtsPlugin.ets:12` →
  `import { textToSpeech } from '@kit.CoreSpeechKit'`；`:21` engine 类型
  `textToSpeech.TextToSpeechEngine`；`:64` 建 `MethodChannel(..., "flutter_tts")`；
  `:92` `await textToSpeech.createEngine(createParams)`；`:170–229` `switch(call.method)`
  逐条覆盖 speak/stop/pause/setLanguage/setSpeechRate/setVolume/setPitch/getLanguages/
  getVoices/setVoice/clearVoice/isLanguageAvailable/synthesizeToFile。
- **第二处证据**（SDK 索引）：`api-index/by-module.json` 的 `ai.textToSpeech`
  为 kit=`CoreSpeechKit`、syscap=`SystemCapability.AI.TextToSpeech`、17 个符号，
  与适配包 import 的 kit 一致。
- **复跑命令**：`node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index`，
  期望 `ok=true`、`warns=[]`、`stats.byConfidence.high=21`、`quality.highConfidenceShare=0.955`。
- **结论**：有适配包源码行号 + SDK 索引两处独立证据，满足 `_schema.md` 的 high 口径；
  当时唯一 medium 变为 `storage-database`（sqflite，无 OHOS 侧适配包源码可核）；其后已由本文末
  「storage.database（sqflite）medium → high」条目补齐代码级与真机证据。

## 能力族 network.webview（webview_flutter）新增并以 high 入库

- **一手依据**（代码级契约，`webview_flutter_ohos` 3.15.0 本地 pub-cache 核对 / 2026-11-26）：
  `ohos/src/main/ets/io.flutter.plugins/webview_flutter/OhosWebView.ets:5` →
  `import web_webview from '@ohos.web.webview'`；`:20` `web_webview.WebviewController`；
  `:37` / `:113` `Web({ src, controller })`；`WebViewHostApiImpl.ets:834–836`
  `WebviewController.initializeWebEngine()`；`WebViewFlutterPlugin.ets:83` 注册
  `PlatformViewFactory("plugins.flutter.io/webview")`、`:98` `WebViewHostApi.setup(...)`。
- **第二处证据**（SDK 索引）：`api-index/by-module.json` 的 `web.webview`
  为 kit=`ArkWeb`、syscap=`SystemCapability.Web.Webview.Core`、86 个符号。
- **复跑命令**：`node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index`，
  期望 `ok=true`、`warns=[]`、`stats.files=23`、`byConfidence.high=22`、`apiIndex=37/37`。
- **结论**：ArkUI `Web` 组件 + `WebviewController` 与 Flutter 平台视图工厂一一对应，映射成立；
  平台视图合成/手势竞态与 JS 通道/Cookie 仍需真机回归，已记入该族 `gaps`，不因此抬高置信度。

## 能力族 media.audio-session（audio_session）新增并以 high 入库

- **一手依据**（代码级契约，`audio_session_harmonyos` 0.0.1 本地 pub-cache 核对 / 2026-11-26）：
  `ohos/src/main/ets/components/plugin/AudioSessionPlugin.ets:37-38` →
  `new MethodChannel(binding.getBinaryMessenger(), "com.ryanheise.audio_session")` + `setMethodCallHandler`；
  `:56` / `:63` 处理 `setConfiguration` / `getConfiguration`。
  `OhosAudioManager.ets:18` → `import audio from '@ohos.multimedia.audio'`；`:239`
  `audioSessionManager: audio.AudioSessionManager`；`:244` `audio.getAudioManager()`；
  `:250-257` `getRoutingManager().on("deviceChange", ...)` 转发 `onAudioDevicesAdded` / `onAudioDevicesRemoved`；
  `:333-347` `setInterruptionEventListener` 用 `on/off('audioSessionDeactivated')`；
  `:360-371` `setActive` 构造 `AudioSessionStrategy` 调 `activateAudioSession`。
- **第二处证据**（SDK 索引 + `.d.ts` 注释）：`api-index/by-module.json` 的 `multimedia.audio`
  为 kit=`AudioKit`、102 个符号，含 `AudioSessionManager` / `AudioSessionStrategy` /
  `AudioSessionDeactivatedReason`；`@ohos.multimedia.audio.d.ts:2444` `getSessionManager(): AudioSessionManager`
  标注 `@syscap SystemCapability.Multimedia.Audio.Core`，`:2429` `getRoutingManager()`
  标注 `@syscap SystemCapability.Multimedia.Audio.Device`。
- **复跑命令**：`node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index`，
  期望 `ok=true`、`warns=[]`、`stats.files=24`、`byConfidence.high=23`、`syscaps=34`、`apiIndex=39/39`。
- **结论**：Flutter 侧 `audio_session` 的 setActive / 中断监听 / 设备变化回调在 OHOS 插件里
  均有对应 API 调用，映射成立，按 high 入库；抢占时序与通话场景组合仍需真机验证，已记入 `gaps`。

## 能力族 device.geolocation（geolocator）新增并以 high 入库

- **一手依据**（代码级契约，`geolocator_ohos` 0.0.3 本地 pub-cache 核对 / 2026-11-26）：
  `ohos/src/main/ets/components/plugin/handlers/method_handler/PositionHandler.ets:1` →
  `import geoLocationManager from '@ohos.geoLocationManager'`；`:14` / `:16` `getCurrentLocation(request)`；
  `:24` `getLastLocation`。`PositionStreamHandler.ets:6` `LocationRequest`；`:10`
  `geoLocationManager.on('locationChange', ...)`；`ServiceStatusStreamHandler.ets:6-7`
  `isLocationEnabled()` / `on('locationEnabledChange')`。`GeocoderHandler.ets:6-16`
  `isGeocoderAvailable` / `getAddressesFromLocation` / `getAddressesFromLocationName`。
  `GeolocatorOhosPlugin.ets:68` `MethodChannel(..., "flutter.baseflow.com/geolocator_ohos")`；
  `PermissionHandler.ets:23-51` `requestPermissionsFromUser`（默认 `APPROXIMATELY_LOCATION`，
  后台定位追加 `KEEP_BACKGROUND_RUNNING`）。
- **第二处证据**（SDK 索引）：`api-index/by-module.json` 的 `geoLocationManager`
  为 kit=`LocationKit`、99 个符号，syscap 含 `SystemCapability.Location.Location.Core` /
  `SystemCapability.Location.Location.Geocoder`，与适配包调用的请求体、地址接口一致。
- **复跑命令**：`node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index`，
  期望 `ok=true`、`warns=[]`、`stats.files=25`、`byConfidence.high=24`、`syscaps=36`、`apiIndex=41/41`。
- **已知限制**：该适配包 `pubspec.yaml` 的 `environment.sdk` 为 `>=2.19.6 <3.0.0`，
  Dart 3.x 工程无法解析；映射结论仍成立，但安装路径需同代适配包或按本族 API 手写桥接，
  已写入该族 `gaps`，不把「包可安装」并入置信度口径。

## 能力族 media.audio-playback（just_audio）新增并以 high 入库

- **一手依据**（代码级契约，`just_audio_harmonyos` 0.0.1 本地 pub-cache 核对 / 2026-11-26）：
  `ohos/src/main/ets/MediaAvPlayer.ets:23` → `import { media } from '@kit.MediaKit'`；
  `:280` `media.createAVPlayer()`；`:414` `avPlayer.play()`；`:454-462`
  `on('seekDone'/'bufferingUpdate'/'stateChange'/'timeUpdate'/'error')`。
  `:26` `import { avSession } from '@kit.AVSessionKit'`；`:615` `createAVSession(context, 'SESSION_NAME', 'audio')`；
  `:616` `activate()`；`:523-531` `setAVMetadata`；`:999` `setAVPlaybackState`；`:441-444`
  `session.on('play'/'pause'/'playNext'/'playPrevious')`。`JustAudioOhosPlugin.ets:41`
  `MethodChannel(..., "com.ryanheise.just_audio.methods")`，pubspec 依赖 `audio_session_harmonyos ^0.0.1`。
- **第二处证据**（SDK 索引）：`api-index/by-module.json` 的 `multimedia.media`
  （MediaKit，119 符号，含 `AVPlayer`）与 `multimedia.avsession`
  （AVSessionKit，58 符号，含 `AVSession` / `AVMetadata` / `AVPlaybackState`）。
- **复跑命令**：`node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index`，
  期望 `ok=true`、`warns=[]`、`stats.files=26`、`byConfidence.high=25`、`syscaps=37`、`apiIndex=43/43`。
- **结论**：播放内核走 `AVPlayer`，系统媒体控制走 `AVSession`，与 just_audio 的播放/播放列表/媒体键面一一对应；
  gapless 与倍速组合、锁屏与耳机按键分发仍需真机回归，已记入 `gaps`。

## 能力族 media.camera（camerawesome）新增并以 high 入库

- **一手依据**（代码级契约，`camerawesome_ohos` 1.0.0 本地 pub-cache 核对 / 2026-11-26）：
  `ohos/src/main/ets/components/plugin/CameraAwesomeX.ets:44` → `import { camera } from '@kit.CameraKit'`；
  `:150` `camera.Photo` 回调；`:223` `camera.FocusMode.FOCUS_MODE_AUTO`。
  `cameraX/CameraState.ets:51` `session: camera.PhotoSession | camera.VideoSession`；
  `:180-188` `getSupportedSceneModes` / `getSupportedOutputCapability`；`:287` / `:289` `createSession`；
  `:305-362` `beginConfig` / `addInput` / `addOutput` / `commitConfig`；`:370` `start()`；
  `:208` / `:246` `createPreviewOutput` / `createPhotoOutput`；`:506` `createVideoOutput`；
  `:629` `camera.getCameraManager(context)`；`:493` `media.createAVRecorder`；`:549-550`
  `VideoOutput` 与 `AVRecorder` 同步 start。
- **第二处证据**（SDK 索引）：`api-index/by-module.json` 的 `multimedia.camera`
  为 kit=`CameraKit`、119 符号，含 `CameraManager` / `SceneMode` / `PhotoSession` /
  `VideoSession` / `PreviewOutput` / `PhotoOutput` / `VideoOutput`；`multimedia.media` 含 `AVRecorder`。
- **复跑命令**：`node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index`，
  期望 `ok=true`、`warns=[]`、`stats.files=27`、`byConfidence.high=26`、`syscaps=37`、`apiIndex=45/45`。
- **已知限制**：该包 `pubspec.yaml` 的 `ohos.pluginClass` 声明为 `CamerawesomePlugin`，但 ArkTS
  默认导出类是 `CameraAwesomeX`（`CameraAwesomeX.ets:50`），注册前必须对齐；且它是整包 fork、
  没有 `implements: camerawesome`，宿主应替换依赖而非追加适配包。两条均已写入 `gaps`。

## 能力族 media.barcode-scan（flutter_barcode_scanner）新增并以 high 入库

- **一手依据**（代码级契约，`flutter_barcode_scanner_ohos` 1.0.0 本地 pub-cache 核对 / 2026-11-26）：
  `ohos/src/main/ets/components/plugin/CameraService.ets:21` →
  `import { detectBarcode, scanBarcode, scanCore } from '@kit.ScanKit'`；`:203`
  `scanBarcode.ScanOptions`；`:208-211` `detectBarcode.decodeImage(...)` 取
  `scanResults[0].originalValue`；`:227-233` `scanCore.ScanType.ONE_D_CODE / TWO_D_CODE / FORMAT_UNKNOWN`
  码制映射；`ScannerView.ets:23`、`util.ets:17` 同样走 `@kit.ScanKit`。
  `MethodCallHandlerImpl.ets:34` `MethodChannel(..., 'flutter_barcode_scanner')`；`:35`
  `EventChannel(..., 'flutter_barcode_scanner_receiver')`；`:50` `case 'scanBarcode'`。
- **第二处证据**（SDK 索引）：`api-index/by-module.json` 的 `core.scan.scanBarcode`（10 符号）
  与 `core.scan.detectBarcode`（8 符号），kit=`ScanKit`，
  syscap=`SystemCapability.Multimedia.Scan.ScanBarcode`。
- **复跑命令**：`node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index`，
  该轮期望 `ok=true`、`stats.files=32`、`byConfidence.high=31`、`syscaps=40`、`apiIndex=55/55`；当前基线已扩充为 `files=40`、`high=39`、`syscaps=48`、`apiIndex=70/70`。
- **已知限制**：该适配包 `environment.sdk` 为 `>=2.19.6 <3.0.0`，Dart 3.x 无法解析；
  映射结论成立但安装需同代适配包或手写桥接，已写入 `gaps`。

## P-244 HarmonyOS PC 的 `/tmp`（hmfs）不支持 flock，`hooks_runner` 锁超时

- **一手依据**（真机，HarmonyOS 7.0.0.109 / API 26 / 2026-11-26）：
  `/tmp/audio_probe_20261126` 连续两次 `flutter build hap --release --no-tree-shake-icons`，
  均在 311s 左右失败，输出
  `Could not acquire the lock to <proj>/.dart_tool/hooks_runner/shared/objective_c/.lock.`
  与 `Target build_hooks failed: TimeoutException after 0:05:00`；期间无任何子编译进程，
  `.lock` 始终 0 字节。
- **第二处证据**（文件系统 / 工具链行为）：`awk '$2=="/tmp"' /proc/mounts` → `hmfs`；
  用 Dart SDK 直接复现 `File.lock(FileLock.exclusive)`：
  `/tmp/...` → `PathAccessException: lock failed ... errno = 13`；
  `/storage/Users/currentUser/...`（hmdfs）→ `acquired`。同工程迁到 `/storage/...` 后
  首次构建 62.8s 成功产出 `entry-default-signed.hap`。
- **复跑命令**：
  ```bash
  "$FLUTTER_ROOT/bin/cache/dart-sdk/bin/dart" run /tmp/locktest.dart   # errno 13
  # 将同一脚本的路径换成 /storage/... 再跑 → acquired
  ```
- **结论**：构建目录必须落在支持 flock 的文件系统；已加指纹
  `hooks-lock-timeout-nonflock`（`parse_errors --self-test` P21 正向 + 负向
  "只有 TimeoutException 不得命中"）。

## P-245 API 26 `media.MediaSource` 接口新增成员导致 `just_audio_harmonyos 0.0.1` 编译失败

- **一手依据**（真机编译，API 26 / 2026-11-26）：
  `just_audio_harmonyos-0.0.1/ohos/src/main/ets/MediaSource.ets:27`
  `implements media.MediaSource`，报
  `Type 'MediaSource' is missing the following properties from type 'MediaSource': enableOfflineCache, getID`
  （10505001 ArkTS Compiler Error）。
- **第二处证据**（SDK 元数据）：`@ohos.multimedia.media.d.ts` 的 `interface MediaSource`
  含 `enableOfflineCache(enable: boolean): void`（`@since 23`）与 `getID(): string`（`@since 26.0.0`）；
  插件这两个成员均不存在（同类只有 `getId()`，大小写不同，不能算实现接口）。
- **复跑命令**：
  ```bash
  grep -n "enableOfflineCache\|getID(" "$DEVECO_SDK_HOME/default/openharmony/ets/api/@ohos.multimedia.media.d.ts"
  grep -n "enableOfflineCache\|getID(" <pkg>/ohos/src/main/ets/MediaSource.ets
  ```
- **负向单测**：`parse_errors --self-test` P21 —— 普通 `ArkTS:ERROR ... is not assignable`
  必须仍归 `arkts-syntax`，不得被 `arkts-media-source-interface-drift` 抢走。
- **结论**：fork 适配包补 `enableOfflineCache` 空实现 + `getID()` 返回已有 id 字段；
  补齐后同一工程 API 26 构建通过，真机播放验证见下条。

## 能力族 media.audio-playback / media.audio-session 真机端到端验证通过（API 26）

- **一手依据**（真机，HarmonyOS 7.0.0.109 / API 26 / 2026-11-26）：
  探针工程 `/storage/Users/currentUser/probes/audio_probe_20261126`，依赖
  `just_audio 0.10.6` + `just_audio_harmonyos 0.0.1`（本地补丁版）+
  `audio_session 0.2.4` + `audio_session_harmonyos 0.0.1` +
  `path_provider 2.1.6` + `path_provider_ohos 2.2.1`，播放 `assets/probe.wav`（2s 440Hz PCM）。
  hilog（`XComFlutterOHOS_Native` 的 flutter settings log）按序输出：
  `PROBE: session-configured` → `state ... loading` → `buffering` → `ready` →
  `duration-ms=2000` → `state playing=true` → `play-called` → `position-ms=2000` →
  `ProcessingState.completed` → `paused` → `done`。
- **第二处证据**（运行时行为对照）：仅加音频适配包、不加 `path_provider_ohos` 时，
  同一探针在 0.1s 内抛
  `MissingPluginException(No implementation found for method getTemporaryDirectory on channel plugins.flutter.io/path_provider)`，
  状态停在 `loading`；补包后恢复 —— 说明音频会话与播放通道本身可用，
  失败点是本地 asset 的缓存目录依赖。
- **复跑命令**：
  ```bash
  cd /storage/Users/currentUser/probes/audio_probe_20261126
  flutter build hap --release --no-tree-shake-icons
  hdc install -r build/ohos/hap/entry-default-signed.hap
  hdc shell hilog -r; hdc shell aa start -a EntryAbility -b com.example.audio_probe
  hdc shell hilog -x | grep -F "PROBE:"
  ```
- **结论**：`media.audio-playback` 与 `media.audio-session` 从"源码映射 high"升级为
  "源码映射 + 真机通路验证"；seek/倍速/播放列表与锁屏媒体键仍是未验证项，保留在 `gaps`，
  不因一次播放成功抬高结论范围。

## 能力族 storage.preferences 真机端到端验证通过（API 26）

- **一手依据**（真机，HarmonyOS 7.0.0.109 / API 26 / 2026-11-26）：
  探针 `probes/prefs_probe_20261126`，`shared_preferences 2.5.6` +
  `shared_preferences_harmonyos 2.5.6`（主包与适配包 minor 对齐）。连续三次启动 hilog：
  `before=-1 → after=0`、`before=0 → after=1`、`before=1 → after=2`，
  证明跨进程持久化而非仅通道连通；同时 `stringList=b|a|中| len=4`、
  `double=1.0 isDouble=true`、`removedFlag=true flagAfter=null`。
- **第二处证据**（设备文件系统，独立于 App 自报）：沙箱内
  `/data/app/el2/100/base/com.example.prefs_probe/preferences/FlutterSharedPreferences`
  内容为 `<double key="flutter.probe_counter" value="1.000000"/>` +
  `<string key="flutter.probe_name">鸿蒙</string>`，与 Dart 侧读值一致；
  且 `.../database/` 不存在，说明该适配包走 `@ohos.data.preferences` 而非关系库。
- **第三处证据**（API 分层）：`SharedPreferencesAsync` 的 `asyncCounter` 跨重启 1→2，
  `SharedPreferencesWithCache` 的键集与 Async 一致（含 `cached_name`）；
  但旧 API `getKeys()` 看不到 Async 键 —— 两份文件互不互通（`P-247`），
  故结论限定在"各自后端内持久化成立"，不外推到"两套 API 数据互通"。
- **复跑命令**：
  ```bash
  cd /storage/Users/currentUser/probes/prefs_probe_20261126
  flutter build hap --release --no-tree-shake-icons
  hdc install -r build/ohos/hap/entry-default-signed.hap
  hdc shell hilog -r; hdc shell aa force-stop com.example.prefs_probe
  hdc shell aa start -a EntryAbility -b com.example.prefs_probe
  hdc shell hilog -x | grep -F "PROBE:"     # 重复本段三次，观察 before 递增
  hdc shell ls /data/app/el2/100/base/com.example.prefs_probe/preferences/
  ```
- **结论**：`storage.preferences` 维持 `high`，但证据从"纯源码映射"升级为
  "源码映射 + 三路真机/文件系统证据"；`gaps` 收敛为后端不互通、并发写入时序、
  clear 边界三项，未验证项不抬高结论。

## 能力族 device.package-info / device.identity / network.connectivity / device.battery / app.launch 真机批量验证（API 26）

- **一手依据**（真机，HarmonyOS 7.0.0.109 / API 26 / 2026-11-27）：
  单次构建的捆绑探针 `/storage/Users/currentUser/probes/bundle_probe_a_20261127`，
  依赖 `package_info_plus 9.0.1`+`package_info_plus_ohos 0.0.7`、
  `device_info_plus 12.4.0`+`device_info_plus_ohos 0.0.8`、
  `connectivity_plus 5.0.2`+`connectivity_plus_ohos 0.0.3`、
  `battery_plus 7.1.2`+`battery_plus_ohos 0.0.3`、
  `url_launcher 6.3.3`+`url_launcher_ohos 6.3.0`。hilog 按序输出：
  `packageInfo: ... version=1.0.0 build=1` →
  `deviceInfo.ohos: productModel=MNTXM-24B brand=HUAWEI sdkApi=26 os=OpenHarmony-7.0.0.109 type=2in1 abi=arm64-v8a` →
  `connectivity: raw=ConnectivityResult.wifi` →
  `battery.level: level=100` / `battery.state: state=full` / `battery.saveMode: saveMode=false` →
  `urlLauncher.canLaunch: canLaunchHttps=true` →
  `urlLauncher.canLaunchCustom: canLaunchBogus=false` →
  `urlLauncher.launch: launchUrlOk=true` → `done`。
- **第二处证据（跨插件独立）**：`url_launcher` 的 `launchUrlOk=true` 不只看返回值 ——
  hilog 在 1s 内出现 `com.huawei.hmos.browser` 的进程日志（`browser_service` / `HWBR-0-WebNodeController`），
  说明 `startAbility` 真的拉起了外部应用；`canLaunchBogus=false` 则证明它不是恒真。
- **第三处证据（失败态对照）**：同一探针在 `GET_NETWORK_INFO` 未落地时，
  `checkConnectivity()` 既不返回也不抛错，hilog 打 `NetMgrSubSystem: get default net failed 201`；
  权限落地后立即返回 `wifi`。这条负例同时说明"编译通过 ≠ 功能可用"，
  权限必须验到产物层（`merge_profile` + `bm dump`）。
- **复跑命令**：
  ```bash
  cd /storage/Users/currentUser/probes/bundle_probe_a_20261127
  flutter build hap --release --no-tree-shake-icons
  node -e "console.log(require('./ohos/entry/build/default/intermediates/merge_profile/default/module.json').module.requestPermissions)"
  hdc install -r build/ohos/hap/entry-default-signed.hap
  hdc shell hilog -r; hdc shell aa start -a EntryAbility -b com.example.bundle_probe_a_20261127
  hdc shell hilog -x | grep -F "PROBE:"
  ```
- **结论**：五个能力族从"源码映射 high"升级为"源码映射 + 真机通路验证"，
  其中 `network.connectivity` 的三处证据均为**失败态驱动**（P-248/P-249/P-251），
  比一次成功更能说明判据有效。未验证项（网络变化事件流、URL 非 http scheme、
  UDID 系统权限）留在各自 `gaps`，不因批量通过而抬高结论范围。

## 能力族 media.video-playback / device.sensors / device.geolocation / permission.acl 真机批量验证（API 26）

- **一手依据**（真机，HarmonyOS 7.0.0.109 / API 26 / 2026-11-27）：
  单次构建的捆绑探针 `/storage/Users/currentUser/probes/bundle_probe_b_20261127`，
  依赖 `video_player 2.14.1`+`video_player_ohos 1.0.0`、
  `sensors_plus 7.1.1`+`sensors_plus_ohos 0.1.2`、
  `geolocator 14.1.2`+`geolocator_ohos 0.0.3`、
  `permission_handler 13.0.2`+`permission_handler_ohos 0.0.8`。hilog 输出：
  `video.init: durMs=4036 size=1280.0x720.0 aspect=1.778 init=true | t1000ms pos=0 playing=true ... afterSeek2s pos=0` →
  `sensors.accelerometer: events=7 first=(0.01,0.01,9.81)` →
  `geolocator.service: serviceEnabled=true` →
  `geolocator.checkPermission: permission=denied` →
  `permissionHandler.status: camera=denied mic=denied loc=denied` → `done`。
- **第二处证据（失败态对照，传感器权限）**：同一探针首跑只声明 `INTERNET`，
  `events=0` 且 Dart 不抛异常；hilog 才有
  `EventChannel#dev.fluttercommunity.plus/sensors/accelerometer --> Failed to open event streamPermission denied`，
  栈指向 `StreamHandlerPlus.updateSensor:43` / `setupSensor:30`；
  `merge_profile/default/module.json` 与 `bm dump` 的 `reqPermissions` 均只有 `ohos.permission.INTERNET`。
  在宿主 `entry/src/main/module.json5` 补 `ACCELEROMETER/GYROSCOPE/MAGNETIC_FIELD` 后重装，
  同一份 Dart 代码 `events=7`（再跑 `events=9`），`first=(0.01,0.01,9.81)`。
  这条负例说明：**适配包 HAR 不声明权限时，宿主必须声明，否则是空流而不是异常**（P-253）。
- **第三处证据（视频位置回读，两次构建对照）**：先在不显示纹理的探针里得到 `pos=0`；
  再把 `VideoPlayer` 纹理组件挂到界面上重跑，`t1000/2000/3000ms` 与 `afterSeek2s` 仍全为 0。
  同期 hilog 每秒一条 `AVPlayerCallback: #2173 can not find metrics event callback!`，
  说明原生解码在跑；`prepared` 态出现
  `CommonNapi: SignError: The current state is prepared. Pause operation only supports playing` +
  `promise napi_reject_deferred`。对照 `video_player 2.14.1` 源码
  `video_player.dart:657 → _applyPlayPause()`、`:803 → pause()`，
  确认 `pause()` 是主包在 `initialized` 事件里自动发出的，不是业务代码（P-254）。
- **第四处证据（geolocator 编译失败到跑通）**：`geolocator_ohos 0.0.3` 的
  `environment.sdk: '>=2.19.6 <3.0.0'` 没有拦住 Dart 3.14 解析（Dart 3 放宽了 `<3.0.0` 上限），
  真正炸点是 kernel 编译：
  `position_ohos.dart:73:18: Error: The argument type 'DateTime?' can't be assigned to the parameter type 'DateTime'`。
  第二处独立证据：`geolocator 14.1.2` 要求 `geolocator_platform_interface ^4.4.0`，
  而 4.4.1 的 `Position.timestamp` 是 `final DateTime timestamp;`（非空）。
  fork 适配包改成 `timestamp ?? DateTime.now()` 后构建通过并真机跑通（P-252）。
- **跨插件一致性**：`geolocator.checkPermission()` 与
  `permission_handler` 的 `Permission.locationWhenInUse.status` 在同一台机上都是 `denied`，
  两个独立适配包互证，说明不是单个插件的误报。
- **复跑命令**：
  ```bash
  cd /storage/Users/currentUser/probes/bundle_probe_b_20261127
  flutter build hap --release --no-tree-shake-icons
  node -e "console.log(require('./ohos/entry/build/default/intermediates/merge_profile/default/module.json').module.requestPermissions)"
  hdc install -r build/ohos/hap/entry-default-signed.hap
  hdc shell hilog -r; hdc shell aa start -a EntryAbility -b com.example.bundle_probe_b_20261127
  sleep 28; hdc shell hilog -x | grep -F "PROBE:"
  hdc shell hilog -x | grep -E "Pause operation only supports playing|Failed to open event streamPermission denied"
  ```
- **结论**：`device.sensors`、`device.geolocation`、`permission.acl` 升级为
  "源码映射 + 真机通路验证"；`media.video-playback` 只算**部分通过**
  （初始化/元数据/播放状态可用，位置与 seek 回读不可用），
  gaps 保留并指向 P-254，不因 `isPlaying=true` 就判全通。

---

## Probe C：第二批插件真机验证（2026-11-27）

- **设备**：HarmonyOS 7.0.0.115(SP11C00E103R12P2)（API 26），HarmonyOS PC，ohos-arm64。
- **工具链**：Flutter 3.50.0+ohos-1.3.2 / Dart 3.14.0。
- **探针**：`/storage/Users/currentUser/probes/bundle_probe_c_20261127`。
- **构建**：`flutter build hap --release --no-tree-shake-icons`，签名 HAP 安装后冷启。
- **复跑命令**：
  ```bash
  cd /storage/Users/currentUser/probes/bundle_probe_c_20261127
  flutter build hap --release --no-tree-shake-icons
  HDC=/storage/Users/currentUser/command-line-tools/sdk/default/openharmony/toolchains/hdc
  $HDC install -r build/ohos/hap/entry-default-signed.hap
  $HDC shell hilog -r
  $HDC shell aa start -a EntryAbility -b com.example.bundle_probe_c_20261127
  sleep 20; $HDC shell hilog -x | grep -F "PROBE:"
  ```
- **release 原始输出**（`logs/hilog_release_annotated_20261127.txt`）：
  ```text
  PROBE: path.temporary: path=/data/storage/el2/base/cache exists=true (6ms)
  PROBE: path.support+documents: support=/data/storage/el2/base/files exists=true docs=/data/storage/el2/base/files/flutter exists=true writeRead=probe-c-file-ok len=15 deleted=true (8ms)
  PROBE: secureStorage.roundtrip: read=true keys=[probe_c_key] afterDelete=null atRest=notFound(scanned=197) (542ms)
  PROBE: imageCompress.pngToJpeg: png=10533B jpg=1171B out=64x64 magic=ffd8 (60ms)
  PROBE: vibration: hasVibrator=true vibrateThrew=PlatformException: PlatformException(14600101, Device operation failed.
  PROBE: isolate.channel: running=0 (0ms)
  PROBE: isolate.dartRun: dartIsolate=42 (0ms)
  PROBE: isolate.flutterCompute: square(12345)=152399025 (44ms)
  PROBE: tts.query: languages=2 first=zh_CN zhCN=true enUS=true (9ms)
  PROBE: webview.loadAndJs: title=ProbeC js="ProbeC|42" rawType=String (1003ms)
  ```

### P-255 `flutter_secure_storage_ohos readAll()` key 截断

- **一手依据**（运行时行为）：同上探针，写入 `probe_c_key` 后 `readAll()` 修复前返回
  `keys=[probe]`；修复后同一 harness 返回 `keys=[probe_c_key]`，`read=true`、`afterDelete=null`。
- **第二处证据**（代码级契约）：
  `third_party/flutter_secure_storage_ohos/ohos/src/main/ets/components/plugin/FlutterSecureStorage.ets:99`
  原实现固定 `rawKey.split('_')[1]`；改为 `startsWith(getKeyPrefix + '_') + substring` 后修复。
- **边界**：`atRest=notFound(scanned=197)` 只是应用私有目录 197 个文件的明文扫描，
  **不是密码学证明**，不能据此宣称“落盘绝无明文”。
- **结论**：`storage.secure` 升级为「源码映射 + 真机读写删验证」；
  fork 形态与 atRest 边界写入 gaps。

### P-256 `flutter_isolate` 回调未标 `vm:entry-point`

- **一手依据**（运行时行为）：同一探针，未加注解时 release/AOT 抛
  `RemoteError: NoSuchMethodError: No top-level getter '_square' declared.`；
  debug 首次运行 30s TIMEOUT。加 `@pragma('vm:entry-point')` 后 release 44ms、
  debug 389ms 均返回 `square(12345)=152399025`。
- **第二处证据**（代码级契约）：`flutter_isolate 2.1.0` 的
  `lib/src/compute.dart` 用 `PluginUtilities.getCallbackHandle(callback)` 转 handle，
  子 isolate 再 `PluginUtilities.getCallbackFromHandle` 反查；AOT 不保留未标 entry-point 的回调。
- **复现日志**：`logs/hilog_release_20261127.txt`（未加注解）、
  `logs/hilog_release_annotated_20261127.txt`（加注解）、
  `logs/hilog_debug_annotated_20261127.txt`（debug 加注解）。
- **结论**：新增 P-256 与运行时指纹 `runtime-isolate-callback-tree-shaken`；
  `flutter_isolate_ohos 1.0.0` 可用，但必须按 AOT 入口规则标注回调。

### 六个能力族的运行时证据

- `storage.paths`：temp/support/documents 三类目录 + 私有文件写入/读回/删除通过；
  support 与 documents 不是并列目录（documents = support/flutter）。
- `media.image-compress`：256x256 PNG → 64x64 JPEG，10533B → 1171B，magic=ffd8，
  输出可再解码。
- `device.vibration`：`hasVibrator=true` 但 `vibrate()` 抛 14600101；PC 无马达，
  能力判定不能只看 `hasVibrator`。
- `network.webview`：本地 HTML 渲染、title 读取、JS 执行与返回值反序列化通过；
  网络/Cookie/JS Channel/文件选择未验证。
- `media.tts`：`getLanguages` 返回 zh_CN，`isLanguageAvailable(zh-CN/en-US)=true`；
  `speak()` 与音频输出未验证。
- `storage.secure`：见 P-255；读写删通过，atRest 只做有限扫描。

- **跨插件一致性**：同一探针内 WebView 的 JS 返回值与 Dart 侧 `String` 类型一致；
  path_provider 的 support/documents 关系与源码 `PathUtils.getFilesDir/getDataDirectory` 的调用链一致。
- **未闭环**：Vibration 在 PC 上无法证明马达可用；TTS 未验证出声；WebView 未验证网络与
  JS Channel；这些留在 capability gaps，不写成“已支持”。

### P-257 `open_filex` 主包平台白名单 + 适配包 URI/路径混用

- **一手依据**（运行时行为）：`bundle_probe_d_20261127` release/AOT。修复前
  `UnsupportedError: Unsupported operation`；只修主包后
  `ResultType.fileNotFound` / `the file://data/... file does not exists`；
  两处都修后 `type=done`，系统文本编辑器实际打开文件（`logs/shot_05_viewer.jpeg`）。
- **第二处证据**（代码级契约）：主包 `lib/src/platform/open_filex.dart:17` 白名单缺 `isOhos`；
  适配包 `OpenFilePlugin.ets:113-127` 把 `processPath()` 的结果交给 `fileIo.openSync`。
- **复现命令**：`scripts/run_links.sh` 不覆盖 openFile，单独冷启动探针即可；
  日志 `logs/hilog_run3.txt`。
- **结论**：新增 P-257；拆成 `open_filex@4.7.0`（Dart 平台守卫）与
  `open_filex_ohos@4.7.0`（OHOS 桥接）两个版本锁定资产，A9 从 6 个资产扩到 8 个。

### P-258 `share_plus_ohos` 在 PC 上 systemShare 返回 202

- **一手依据**（运行时行为）：`SharePlus.share()` 6ms 返回
  `SHARE_FAILED: 202: Called by non-system application`；原生层
  `CheckAndParseShowParams# Is not system call` / `ShowCallback# failed`。
- **第二处证据**（代码级契约）：`SharePlusOhosPlugin.ets:180-198` 直接调用
  `systemShare.ShareController.show` 并透传 `err.code/err.message`；
  `@hms.collaboration.systemShare.d.ts` 无 `@systemapi` 标注，无法静态预判该限制。
- **复现日志**：`logs/hilog_run2.txt`、`logs/shot_01_share.jpeg`。
- **结论**：新增 P-258 与指纹 `runtime-share-plus-system-app-required`；
  `device.share` 的真机观察记录该失败并保留 gap，不把“通道能通”写成“能力可用”。

### P-259 深链探针假阴性

- **一手依据**（运行时行为）：同一条 `probed://demo/amp?a=1&b=2` 用双层引号重跑后
  `units=25` 完整到达；`%26` 编码 `units=27` 原样保留；
  清缓冲后无 `-A` 的暖启动同样收到事件（`logs/links_warm_noaction.txt`）。
- **第二处证据**（工具行为）：`hilog -x` 输出整个环形缓冲；未 `hilog -r` 时
  `/tmp/warm.txt` 混入 11-21 的 init 日志，直接导致“没有事件”的假结论。
- **复现命令**：`scripts/run_links.sh`（清缓冲 → 冷启动 → 按 bundle 过滤）。
- **结论**：新增 P-259；深链结论只接受清缓冲后的日志，且以 `units=` 长度交叉验证。

### P-260 `screen_brightness_ohos` 的 PC 能力边界

- **一手依据**（运行时行为）：`applicationBefore=0.0509…`、`system=PlatformException(-9, value returns null)`、
  `set0.6=ok after=0.6 reset=ok appAfterReset=0.6`，下一次进程启动仍为 0.6。
- **第二处证据**（代码级契约）：系统 getter 走 `settings.getValueSync(...SCREEN_BRIGHTNESS_STATUS)`
  （`ScreenBrightnessOhosPlugin.ets:112-119`）；系统 setter 固定返回 `-1`（`:125-127`）。
- **复现日志**：`logs/links_single.txt` / `logs/links_amp.txt` / `logs/links_enc.txt`。
- **结论**：新增 P-260；`device.screen-brightness` 只把“应用级设置”记为可用，
  system 读取、system 设置、reset 恢复三项写入 gaps。

### 第三批（Probe D）五个插件的能力族运行时证据

- `device.toast`：`fluttertoast 9.0.0 + fluttertoast_ohos 9.0.0`，
  `showToast returned=true ms=3`；未做视觉持久证据，gaps 保留“未证明可见”。
- `device.screen-brightness`：见 P-260；应用级可用，系统级不可用。
- `device.app-links`：冷启动 `initial` 与 `stream` 都收到同一 URI；暖启动带/不带
  `-A` 都能收到；query 完整（含 `&` 与 `%26`）。集成注意：两条路径同时使用时需去重。
- `device.open-with-system`：见 P-257；`ResultType.done` + 系统编辑器截图。
- `device.share`：见 P-258；PC/API 26 上不可用，保留失败证据。

### 第四批（Probe E）五个插件的能力族运行时证据

- `permission.biometric`：`local_auth 2.3.0 + local_auth_ohos 1.0.0`，
  `supported=false canCheck=false types=[]`。这是 PC/API 26 无已录入凭据的边界，
  不写成“插件不可用”；认证成功路径留在 gaps。
- `device.geocoding`：见 P-261；修复 pubspec 的 `dartPluginClass` 后
  `count=5 country=中国 admin=北京市`。正向地理编码与错误码未验证。
- `media.audio-recording`：见 P-262；未授权异常、授权后 31593 B 文件生成，
  但振幅 `max=-159.9999`，录音内容未验证。
- `network.background-download`：见 P-263；`showNotification=false` 被拒，
  `true` 时系统保存选择器后任务成功，落盘 16384 B 且 SHA-256 与源一致。
- `media.pdf-view`：`flutter_pdfview_ohos 1.0.0` 单独依赖即可，`onRender pages=1`，
  截图实际显示 `PROBE E PDF OK`；多页/缩放/密码 PDF 未验证。

- **一手依据**（运行时行为）：`bundle_probe_e_20261127` release/AOT 日志
  `logs/run1.txt`、`logs/run2_after_grant.txt`、`logs/run3_geocoding_fix.txt`、
  `logs/run4_download_true.txt`，以及 `logs/shot_pdf_ok.jpeg`。
- **第二处证据**（代码级契约）：`geocoding_ohos` 的 `Geocoding.ets:16/:61-77/:99-126/:142-145`；
  `record_ohos` 的 `MethodCallHandlerImpl.ets:83-84`、`MediaRecorder.ets:58/:87-88`；
  `flutter_downloader_ohos` 的 `FlutterDownloaderPlugin.ets:328-333/:497-521/:554-568`；
  `flutter_pdfview_ohos` 的 `PDFView.ets:25/:94-97`、`FlutterPDFView.ets:64/:68/:147`。
- **复现命令**：探针目录内 `flutter build hap --release` 后用 `hdc install` + `aa start`；
  `scripts/run.sh` 固定了清缓冲与按 bundle 过滤。下载用例需要先启动
  `127.0.0.1:8898` 静态 HTTP 服务并准备 `/tmp/probe_e_http/probe.bin`。
- **结论**：新增 P-261/P-262/P-263 与三条运行时指纹；
  新增 `device.geocoding`、`media.pdf-view`、`network.background-download` 三个能力族，
  并给 `media.audio-recording` / `permission.biometric` 补真机边界证据。

### 第五批（Probe F）五个插件的能力族运行时证据

- `media.gallery-save`：`gal 2.3.3 + gal_ohos 1.0.0`，`hasAccess=true`；
  `putImageBytes` 弹出系统保存对话框，点允许后返回 `OK`。未回相册查询新增资产。
- `media.print`：`printing 5.15.1 + printing_ohos 1.0.1`（API 26 补丁），
  `canPrint=true canListPrinters=false canShare=true`；`listPrinters` 未实现；
  未声明 `ohos.permission.PRINT` 时 `layoutPdf` 触发 `E_PRINT_NO_PERMISSION/201` 并 25 s 超时；
  补权限后 `layoutPdf(2179 B)` 拉起系统打印面板，未点开始打印。
- `media.audio-streaming`：`audio_streamer 5.0.0 + audio_streamer_ohos 0.0.2`；
  未授予 `MICROPHONE` 时 44100/48000 Hz 都报 `SetAudioStreamInfo/-62980116`；
  授权后同一入口 44100/48000 Hz 均成功；默认入口最终复跑 48000 Hz 6 s
  收 297 chunks / 285120 samples，`actualSampleRateAfterStart=48000`。
- `device.appgallery-update`：`upgrade_kit 1.0.1 + upgrade_kit_ohos 1.0.1`；
  `check=noUpdate`（39-55 ms）、`showOhosUpdateDialog=notShown`（62 ms），无可用更新。
- `device.volume-brightness`：`brightness_volume_ohos 1.0.0` 直接依赖；
  亮度/音量 getter 与两个 setter 生效，`resetCustomBrightness()` 后亮度仍读回 0.498，
  跨进程保持，写入 gaps。

- **一手依据**（运行时行为）：`bundle_probe_f_20261127` release/AOT 日志
  `logs/run1.txt`、`logs/run1b.txt`、`logs/run2.txt`、`logs/run3_audio48k.txt`、
  `logs/run4_no_print_permission.txt`、`logs/run5_print_permission.txt`、
  `logs/run6_gal3_mismatch.txt`、`logs/build_print_cancel_removed.txt`、
  `logs/run8_audio_no_mic.txt`、`logs/run9_audio_rates_mic.txt`、
  `logs/run10_gal233_final.txt`，截图 `logs/shot_gal_dialog.jpeg`、
  `logs/shot_print_dialog.jpeg`、`logs/shot_run10.jpeg`。
- **第二处证据**（代码级契约）：`gal_ohos` 的 `GalOhosPlugin.ets:31/:49-56/:57-61/:149/:154`；
  `gal 3.0.1` 的 `lib/src/gal.dart:83-84/:108-109`；
  `printing_ohos` 的 `PrintingPlugin.ets:43/:53-73/:91-97`、`PrintingJob.ets:142-149/:199-204/:228`；
  `audio_streamer_ohos` 的 `AudioStreamerPlugin.ets:34/:59-68/:76-101`；
  `upgrade_kit_ohos` 的 `UpgradeKitOhosPlugin.ets:27/:48-53/:71/:92`；
  `brightness_volume_ohos` 的 `BrightnessVolumePlugin.ets:24-36/:101-103/:155-173/:230-330`。
- **复现命令**：探针目录内 `flutter build hap --release -t lib/main.dart` 后
  `hdc install -r build/ohos/hap/entry-default-signed.hap`，清 hilog 后
  `hdc shell aa start -b com.example.bundle_probe_f_20261127 -a EntryAbility`；
  gal 3.0.1 负向对照只改 `pubspec.yaml` 与 `Gal.hasPermission()`，日志见
  `logs/run6_gal3_mismatch.txt`；打印权限对照用 `-t lib/run4.dart`，补权限前后分别见
  `logs/run4_no_print_permission.txt` 与 `logs/run5_print_permission.txt`；
  音频权限对照用 `-t lib/run_audio_rates.dart`，授权前后分别见
  `logs/run8_audio_no_mic.txt` 与 `logs/run9_audio_rates_mic.txt`。
- **结论**：新增 P-264/P-265/P-266/P-267 与四条运行时指纹；
  新增 `media.gallery-save`、`media.print`、`media.audio-streaming`、
  `device.appgallery-update`、`device.volume-brightness` 五个能力族；
  `printing_ohos 1.0.1` 的 API 26 补丁进入适配资产库（第 10 个资产）。

## P-268 flutter_timezone_ohos 两侧通道不一致 + Dart SDK 上界 <3.0.0

- **一手依据**（运行时行为 + 代码级契约）：1.0.0 的 ArkTS
  `FlutterTimezoneOhosPlugin.ets:41` 注册 `flutter_timezone`，
  而 `lib/flutter_timezone_ohos.dart:9` 仍向 `flutter_timezone_ohos` 发消息；
  `pubspec.yaml` 的 `environment.sdk` 上界为 `<3.0.0`。上游 1.0.3–5.1.1
  的共同通道是 `flutter_timezone`。修复后真机 F01–F05 全 PASS，
  证据 `benchmarks/results/bench-20261127-plugin_tz/plugin_flutter_timezone_ohos/features.json`。
- **第二处证据**（可执行断言）：`apply_adapter_asset.mjs` A10
  对 1.0.1 资产做正反两跑——真实资产 `missing=[]`，把 Dart 通道改回
  `flutter_timezone_ohos` 后 `missing=['flutter_timezone_ohos']`。
- **复现命令**：
  ```bash
  node .agents/skills/flutter-ohos-expert/scripts/apply_adapter_asset.mjs --self-test
  node .agents/skills/flutter-ohos-expert/scripts/e2e_probe.mjs \
    --project /tmp/foh-tz-harness \
    --features benchmarks/features/plugin_flutter_timezone_ohos.json \
    --device ohos-local --apply
  ```
- **结论**：新增 P-268 与 A10；1.0.0 资产已从资产库移除，避免继续安装已知半修复版本。

## P-269 isar_community 3.4.1 不支持 ohos_arm64

- **一手依据**（运行时行为）：`l2_rain` 真机 release 运行，界面停在
  `Test starting...`，8 条用例 `detail` 均为
  `IsarError: Unsupported processor architecture "ohos_arm64"`；
  证据 `benchmarks/results/bench-20261127-l2_rain/l2_rain/features.json`。
- **第二处证据**（代码级契约）：`isar_community-3.4.1/lib/src/native/isar_core.dart:218-236`
  的 `Abi.localName` 无 `ohosArm64` 分支；`isar_community_flutter_libs-3.4.1`
  目录中只有 android/ios/linux/macos/windows 的原生库，无 `ohos/`。
- **复现命令**：
  ```bash
  node .agents/skills/flutter-ohos-expert/scripts/e2e_probe.mjs \
    --project "$HOME/.cache/foh-bench/l2_rain" \
    --features benchmarks/features/l2_rain.json \
    --device ohos-local --apply
  ```
- **结论**：新增 P-269；`l2_rain` 保持 build-only，不以 UI 放宽掩盖原生库缺失。

## P-270 `flutter pub get --offline` 失败仍返回 0

- **一手依据**（工具链行为）：oh-flutter 3.50.0+ohos-1.3.2，缓存来自
  `pub.flutter-io.cn`、`PUB_HOSTED_URL` 未设置时，`pub get --offline`
  退出码 0 但 `.dart_tool/package_config.json` 无 `integration_test`，
  `flutter test` 报 `cannot run without a dependency on "package:integration_test"`。
- **第二处证据**（可执行断言）：`e2e_probe.mjs` T24 对
  `inferHostedUrl` / `packageConfigHasPkg` 的四种输入做正反断言；
  `runProbe` 在 `pub get` 后强制复核 `package_config.json`。
- **复现命令**：`node .agents/skills/flutter-ohos-expert/scripts/e2e_probe.mjs --self-test`
- **结论**：新增 P-270；依赖解析成功与否以 `package_config.json` 为准，不信任退出码。

## P-271 HarmonyOS 主机上 objective_c build hook 锁超时

- **一手依据**（工具链行为）：HarmonyOS PC（ohos-arm64）上 `path_provider 2.1.6`
  默认求解到 `path_provider_foundation 2.6.0`，`flutter build hap --release` 连续两次
  在 `hooks_runner/shared/objective_c/.lock` 上
  `TimeoutException after 0:05:00.000000` 失败；
  证据 `benchmarks/results/bench-20261127-plugin_audio/audio-probe/build-fail-objective_c.txt`。
- **第二处证据**（可执行对照）：把 `path_provider_foundation` 钉到 `2.4.0` 后
  `flutter pub get --offline` 从依赖树移除 `objective_c`，同一工程
  `flutter build hap --release` 62.9s 成功（`build-success.txt`）。
- **复现命令**：
  ```bash
  flutter pub get --offline        # 先清 .dart_tool/hooks_runner/shared/objective_c
  flutter build hap --release
  ```
- **结论**：新增 P-271；HarmonyOS 主机构建音频探针时必须把 `path_provider_foundation`
  钉到 `<2.6.0`，否则卡在 objective_c build hook 锁，表面像「构建太慢」实为死锁超时。

## P-272 `GET_WIFI_PEERS_MAC` 是 system_basic，普通签名安装被拒

- **一手依据**（运行时行为）：HarmonyOS PC 7.0.0.109 / API 26，
  `com.example.network_probe` 声明 `GET_WIFI_PEERS_MAC` 后安装失败：
  `code:9568289 error: install failed due to grant request permissions failed.
  PermissionName: ohos.permission.GET_WIFI_PEERS_MAC`。
- **第二处证据**（环境事实）：SDK
  `toolchains/lib/PermissionDefinitions.json` 中该权限
  `"availableLevel":"system_basic"`，而 `GET_WIFI_INFO` 为 `"normal"`；
  同一 HAP 移除 PEERS_MAC 后安装成功且 BSSID 可读。
- **复现命令**：
  ```bash
  hdc -t 127.0.0.1:38381 install -r build/ohos/hap/entry-default-signed.hap
  python3 -c "import json;d=json.load(open('$DEVECO_SDK_HOME/default/openharmony/toolchains/lib/PermissionDefinitions.json'));print([p for p in d['definePermissions'] if 'WIFI' in p['name']])"
  ```
- **结论**：新增 P-272；Wi-Fi 信息类插件默认只申请 `GET_WIFI_INFO`，
  不把 README 里的 PEERS_MAC 一起抄进普通应用。

## 能力族 storage.database（sqflite）置信度 medium → high

- **一手依据**（代码级契约，`flutter_sqflite` SIG 适配仓分支 `br_v2.4.2_ohos`
  commit `5ef0761` 本地核对 / 2026-11-27）：
  `sqflite_ohos/lib/sqflite_ohos.dart:10` → `class SqfliteOhos extends SqflitePlatform`；
  `:14-15` `registerWith()` → `SqflitePlatform.initWithDatabaseFactoryMethodChannel()`；
  `ohos/src/main/ets/io/flutter/plugins/sqflite/SqflitePlugin.ets:41` →
  `class SqflitePlugin implements FlutterPlugin`，`:69` 用 `worker.ThreadWorker('./SqfliteWorker.ets')`
  把 RDB 调用移出 UI 线程；`DatabaseHelper.ets:107` → `relationalStore.getRdbStore(context, config)`；
  `Database.ets:194` → `db.querySql("PRAGMA table_info(...)")`、`:242` → DDL 走 `db.executeSql(sql)`、
  `:519-521` → `db.querySql(sql, args)`、`:529` → querySql 缺表不抛异常需主动检测。
- **第二处证据**（运行时行为）：HarmonyOS PC 7.0.0.109 / API 26，
  `benchmarks/results/bench-20261125-plugin_database/sqflite-probe/run1.log`
  记录 `flutter run` 下 19 项探针全绿（`SUMMARY ok=19 fail=0`）：D0 `getDatabasesPath`
  返回 `/data/storage/el2/database/rdb`、D1 `openDatabase(version:1)` 建表并 `getVersion()=1`、
  D3 `orderBy: 'score DESC'` 得 `[beta, gamma, alpha]`、D4 `whereArgs` 注入串匹配 0 行、
  D5 事务抛错后 count 3→3、D7 坏 SQL 抛 `SqfliteDatabaseException`、
  D9 close 后重开持久化 count=102。
- **复跑命令**：
  ```bash
  node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index
  ```
  期望 `ok=true`、`problems=[]`、`stats.byConfidence={high:40,medium:0,low:0}`、
  `quality.runtimeVerifiedFamilies=37`、`quality.gapsTotal=113`。
- **结论**：适配包源码行号 + 真机 19 项探针两处独立证据，满足 high 口径；
  复杂 SQL 改写、破坏性迁移、加密/只读库与 `l2_mhabit` 依赖冲突仍留作 gaps。

## 能力族 file.picker（file_selector）补真机证据并定位两处适配缺陷

- **一手依据**（代码级契约，`file_selector_ohos` 0.5.0+2 本地 pub-cache 核对 / 2026-11-27）：
  `lib/src/file_selector_ohos.dart:24` `class FileSelectorOhos extends FileSelectorPlatform`；
  `ohos/src/main/ets/file_selector/FileSelectorApiImpl.ets:81-84` openFile 调
  `filePicker(initialDirectory, allowedTypes, 1)`、`:115-118` openFiles 调
  `filePicker(initialDirectory, allowedTypes)` 未传 maxSelectNumber；
  `FIleSelectorUtil.ets:297-301` 只有 `selectorNumber != undefined` 才写
  `DocumentSelectOptions.maxSelectNumber`；`FileSelectorApiImpl.ets:159-160`
  `getDirectoryPath` 实现体直接 `throw new Error('Method not implemented.')`，
  且 `:215/:237` setup() 只注册 openFile / openFiles 两个 Pigeon 通道。
- **第二处证据**（运行时行为）：HarmonyOS PC 7.0.0.109 / API 26，
  `benchmarks/results/bench-20261127-plugin_file_selector/file-selector-probe/`：
  openFile 双击 `pick_sample_a.txt` 后返回
  `/data/storage/el2/base/haps/entry/cache/file_selector-KAJomC/pick_sample_a.txt`，
  len=46、mime=text/plain、内容与写入一致；openFiles 的选择器 UI 计数为
  「已选 (0/1)」（picker-layout.json），实际返回 count=1；getDirectoryPath 返回
  `PlatformException(channel-error, Unable to establish connection on channel.)`；
  取消时 openFile→null、openFiles→[] 且不抛异常。
- **复跑命令**：
  ```bash
  hdc -t 127.0.0.1:38381 shell uitest dumpLayout -p /data/local/tmp/fs_shot.json
  hdc -t 127.0.0.1:38381 shell hilog -x | grep -a PROBE
  node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index
  ```
  期望 `ok=true`、`problems=[]`；`quality` 计数随能力族增删浮动，不写死，以 `ok/problems` 为准。
- **结论**：openFile 路径真机可用；openFiles 被降级为单选、getDirectoryPath 未接通道，
  两条作为 gap 保留（修复方向已写明：传 maxSelectNumber、用 `DocumentSelectMode.FOLDER` 并注册通道）。

## 能力族 file.picker（file_selector）补丁复测：多选与目录选择闭环

- **一手依据**（代码级契约，本地补丁副本核对 / 2026-11-27）：
  `assets/adapters/file_selector_ohos/0.5.0+2/files/ohos/src/main/ets/file_selector/FileSelectorApiImpl.ets:119`
  `openFilesWithExtensions` 改为 `filePicker(initialDirectory, allowedTypes, 100)`；
  `:159-171` `getDirectoryPath` 改为 `directoryPicker(initialDirectory)` 并
  `result.success(uris[0])`；`:266-285` `setup()` 注册
  `dev.flutter.pigeon.FileSelectorApi.getDirectoryPath`；
  `FIleSelectorUtil.ets:297-305` 新增 `directoryPicker`：
  `DocumentSelectOptions.selectMode = picker.DocumentSelectMode.FOLDER`。
- **第二处证据**（运行时行为）：HarmonyOS PC 7.0.0.109 / API 26，
  `benchmarks/results/bench-20261127-plugin_file_selector/file-selector-patched-probe/`：
  `hilog-run1-patched.txt` 记录 `P2 count=2 names=[pick_sample_b.txt, pick_sample_a.txt]`
  （15B/46B，内容逐字一致），`P3 dir=file://docs/storage/Users/currentUser/Desktop/%E6%96%B0%E5%BB%BA%E6%96%87%E4%BB%B6%E5%A4%B9`；
  `picker-multiselect-layout.json` 两个 GridItem `checked=true`、计数「已选 (2/100)」；
  `app-final.jpeg` 同屏可见三步输出与 `done`。
- **第三处证据**（资产安装链路，确定性）：临时工程 `flutter pub get` 后执行
  `node scripts/apply_adapter_asset.mjs --project <tmp> --package file_selector_ohos`，
  首次 `applied=1`，再跑一次 `unchanged=1`（幂等），安装后文件含
  `filePicker(initialDirectory, allowedTypes, 100)` 与 getDirectoryPath 通道注册；
  manifest sha256 校验 2/2。
- **复跑命令**：
  ```bash
  flutter pub get   # dependency_overrides 指向补丁副本
  flutter build hap --release
  hdc -t 127.0.0.1:38381 shell aa force-stop com.example.file_selector_probe
  hdc -t 127.0.0.1:38381 shell hilog -r
  hdc -t 127.0.0.1:38381 shell aa start -a EntryAbility -b com.example.file_selector_probe
  # 选择器交互：单选用单击+回车；多选长按→「多选」→勾选两项→回车；目录侧栏「桌面」→选文件夹→回车
  hdc -t 127.0.0.1:38381 shell hilog -x | grep -a PROBE
  node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index references/capability-map/api-index
  ```
  期望 `ok=true`、`problems=[]`；`quality` 计数随能力族增删浮动，不写死，以 `ok/problems` 为准。
- **结论**：maxSelectNumber 与 FOLDER 模式两条修复经真机闭环验证；剩余 gap 为
  `getDirectoryPath` 返回 document URI 而非 POSIX 路径、`getSaveLocation` 未实现、
  `initialDirectory/confirmButtonText` 与大文件时延未验证、`file_picker_ohos` 1.0.1 SDK 约束冲突。

## 能力族 media.camera（camerawesome_ohos）真机闭环：预览 / getSizes / 拍照

- **一手依据**（代码级契约，本地补丁副本核对 / 2026-11-27）：
  `assets/adapters/camerawesome_ohos/1.0.0/files/ohos/src/main/ets/components/cameraX/CameraState.ets:936-942`
  的 `getAllPriveiwSize()` 原实现 `psList.push(new PreviewSize(pf.size.width, pf.size.height))`
  把 ArkTS `number`（整数）直接塞进 Dart 侧 `PreviewSize(width: double, height: double)`，
  Pigeon BasicMessageChannel 按 double 解码即抛
  `type 'int' is not a subtype of type 'double' in type cast`；
  补丁改为 `+ 0.01` 保证走 double 分支。
- **第二处证据**（代码级契约）：同资产 `files/pubspec.yaml:13` 把 `carousel_slider` 从
  `^4.2.1` 升到 `^5.1.2`；`files/lib/src/widgets/filters/awesome_filter_selector.dart:28`
  的 `CarouselController` 与新版 Flutter 内置 `CarouselController` 重名，改为
  `CarouselSliderController`。两处均为编译期报错，不与运行期证据混算。
- **第三处证据**（运行时行为）：HarmonyOS PC 7.0.0.109 / API 26（MNTXM-24B），
  `benchmarks/results/bench-20261127-plugin_camerawesome/camera-probe/`：
  - `hilog-run1-before-fix.txt`：`P1 sizes FAIL type 'int' is not a subtype of type 'double' in type cast`（修复前）
  - `hilog-run3-final.txt` / `hilog-run4-asset-installed.txt`：
    `P1 preview=1600.01x1200.01 textureId=2`、
    `P1 sizes head=[480x480,640x360,...] total=27`、
    `P2 captureState=null → capturing → success`、
    `P2 takePhoto returned path=.../probe_photos/probe_*.jpg`、
    `P2 file exists=true len=532509 magic=ff d8 ff e0`、
    `P3 flash on ok` / `none ok`、`P4 setSensor(front) ok`、`done`
  - `app-final.jpeg` / `app-asset-installed.jpeg`：预览画面为实时桌面俯拍，非黑屏占位
  - `hilog-run3-final.txt` 同时记录 `Failed to createCameraInput errorCode = 7400101`
    （本机后摄不可用）与 `hasFlash success, hasFlash: false`
- **第四处证据**（资产安装链路，确定性）：`node scripts/apply_adapter_asset.mjs
  --project <lab49> --package camerawesome_ohos --write` 首跑 `applied=3`，再跑 `unchanged=3`
  （幂等）；随后 `flutter build hap --release`（93.7s）重装重跑得到 `hilog-run4-asset-installed.txt`，
  与 run3 逐项一致 —— 证明资产目录三文件即可复现，不依赖工作区手工改动。
- **补丁可应用性**：上游三文件均为 CRLF，补丁以 bytes replace 生成；
  `git apply --check` 通过，应用后 CRLF 计数保持 77/160/1010 不变（`source-snapshot.json` 记录）。
- **复跑命令**：
  ```bash
  cd plugin_lab49_camerawesome && flutter pub get && flutter build hap --release
  hdc -t 127.0.0.1:38381 install -r build/ohos/hap/entry-default-signed.hap
  hdc -t 127.0.0.1:38381 shell aa force-stop com.example.camera_probe
  hdc -t 127.0.0.1:38381 shell hilog -r
  hdc -t 127.0.0.1:38381 shell aa start -b com.example.camera_probe -a EntryAbility
  hdc -t 127.0.0.1:38381 shell hilog -x | grep -a "PROBE\|7400101"
  ```
- **结论**：前摄预览、getSizes、拍照三条经真机闭环；后摄在本机建流失败（7400101）、
  `hasFlash=false` 下补光未验证、录像与图像分析流未跑，均作为 gap 保留，不按「已支持」计。

## 能力族 media.barcode-scan（qr_code_scanner_ohos + flutter_barcode_scanner_ohos）真机闭环

- **一手依据**（代码级契约）：两包 ohos 适配实现直接落在 ScanKit 与 CameraKit 上。
  `flutter_barcode_scanner_ohos/ohos/src/main/ets/components/plugin/CameraService.ets:21`
  引入 `detectBarcode`，`ScannerView.ets` 的取消路径只调用 `release()`；
  `qr_code_scanner_ohos/libs/EventHub.ets` 的三个 `on*` 回调把 `(...args)` 整体透传，
  `QrCodeViewManager.ets` 的 `resumeCamera` 不传 `result`，
  `OhosQrCodeView.ets` 仅在鉴权被拒时 `invokeMethod(ON_PERMISSION_SET)`。
- **第二处独立证据**（工具链/运行时行为）：
  1. `GetSupportedModes args parse error` + `errorCode 7400101` 出现在默认按「后摄」查找
     但机型只有 `cameraPosition=2`（FRONT）单摄时，证明位置缺失后 `undefined` 被继续使用；
  2. `Decode image header failed`（把预览帧当 JPEG 走 `createImageSource`）与
     `decodeImage ok results=0`（同一字节按 NV21 交给 ScanKit）成对出现，
     证明 `ImageReceiver` 的 JPEG 分量是原始预览数据而非 JPEG；
  3. ScanKit 原生探针 `GENERATE_OK → DECODE_OK count=1`，证明 API 26 上解码链路本身可用，
     失败点不在 ScanKit。
- **核实方式**（真机，release HAP）：
  `benchmarks/results/bench-20261127-plugin_barcode_scan/barcode-probe/`
  - `observed.txt`：`T1a…T1i PASS`、`T1e hasFrontCamera=true hasBackCamera=false`、
    `T2 scanBarcode returned r="-1"`、`DONE lab43 ok=9 partial=0 fail=0 skip=0`
  - `screen-final-modal.jpeg`：扫描框叠加实时桌面画面（预览非黑屏）
  - `hilog-jpeg-header-fail.txt` / `hilog-nv21-decode-accepted.txt` / `hilog-frame-components.txt`
  - `source-snapshot.json`：pub.dev 归档 sha256 与补丁后文件 sha256
  - `flutter_barcode_scanner_ohos-1.0.0.patch`、`qr_code_scanner_ohos-1.0.0.patch`
- **复跑命令**：
  ```bash
  cd /storage/Users/currentUser/projects/plugin_lab43
  flutter build hap --release
  hdc -t 127.0.0.1:38381 install -r build/ohos/hap/entry-default-signed.hap
  hdc -t 127.0.0.1:38381 shell aa start -a EntryAbility -b com.example.plugin_lab7 -m entry
  # 等 T2 弹窗出现后，用 uitest dumpLayout 定位“取消”按钮并 uitest uiInput click
  hdc -t 127.0.0.1:38381 shell aa force-stop com.example.plugin_lab7   # 每轮结束立即执行
  ```
- **自动化**：`capability_map_audit.mjs` 校验本族 runtime 证据目录存在；
  补丁文件等价性由 `assets/adapters/<package>/1.0.0/files/` 的 sha256 固定。
- **结论**：QRView 平台视图与生命周期方法、单次扫码取消回传、预览画面三条经真机闭环；
  预览帧按 NV21 被 ScanKit 接受（`results=0`）。**实时对准扫码未闭环**——
  本机只有前摄且无第二块屏幕展示二维码，不得按「已支持」计。

## P-277 构建链前置：`$SHELL` 必须可执行（hvigor 派生 ohpm install）

- **一手依据**（工具链行为，真机构建）：2026-11-27，HarmonyOS PC（API 26）。
  `flutter build hap --release` 在 `assembleHap` 阶段报
  `00306053 Specification Limit Violation / ohpm install failed`，而手工执行
  `ohpm i --all --target_path <project>/ohos/.hvigor/dependencyMap` 返回 `install completed`。
- **第二处证据**（代码级契约）：`hvigor-ohos-plugin/src/utils/run-command-util.js` 的实现是
  `spawnSync(process.env.SHELL, ['-c', cmd], { cwd, env: process.env })`；
  `$SHELL` 不可执行 → `status=null` → 统一报 `ohpm install failed`，信息里不含 SHELL。
- **第三处证据**（变量对照）：同一台机器同一份源码，仅改 `SHELL=/bin/sh`：
  `l2_vernet` 392.7s 产出 `entry-default-signed.hap (33.9MB)`；
  `l3_gallery` 154.6s 产出 `entry-default-signed.hap (137.5MB)`。
- **复现**：
  ```bash
  export SHELL=/nonexistent/sandbox/bash
  node scripts/run_pipeline.mjs --project <dir> --id <id> --results <out> --only doctor,build
  # 期望：doctor 的 env.vars.shell=fail(critical)；pipeline.json.env.shell.changed=true,
  #       value=/bin/sh，buildGate=true
  ```
- **自动化**：`isUsableShell()` / `normalizeShellEnv()`（U24 正负向）、
  `doctor.mjs` 的 `env.vars.shell`、`run_pipeline` 启动期归一与 `env.shell` 留痕。

## P-278 ABI 映射 fork 必须带平台目录

- **一手依据**（工具链行为）：`flutter build hap` 报
  `The plugin 'jni' doesn't have a main class defined in
  <project>/.flutter-ohos/forks/jni/android/src/main/java/com/github/dart_lang/jni/JniPlugin.java`，
  而同一 pub cache 里的原包该文件存在（`find android -name JniPlugin.java` 命中）。
- **第二处证据**（代码级契约）：`jni-1.2.1/pubspec.yaml` 的
  `flutter.plugin.platforms.android.pluginClass=JniPlugin`；fork 目录 `ls` 无 `android/`。
- **复现**：对任意声明 Android 插件的包跑 `patch_abi_mapping.mjs --apply`，再 `flutter build hap`。
- **自动化**：`patch_abi_mapping.mjs` 自检 A7。

## P-279 `cnativeapi` 原生资产 hook 不支持 OHOS（按 Linux 跑 GTK pkg-config）

- **一手依据**（工具链行为）：`sentry_flutter 10.7.0` 的工程构建日志
  `pkg-config --cflags gtk+-3.0 x11 xi failed; install the GTK 3, X11 and Xi development packages.`
  → `Target build_hooks failed`。
- **第二处证据**（代码级契约）：`cnativeapi-0.6.2/hook/build.dart` 的 `OS.linux` 分支调用
  `_pkgConfig(['--cflags', ...])`，失败即 `throw StateError`；OHOS 目标命中该分支。
- **第三处证据**（变量对照）：关闭原生资产后错误变为
  `Package(s) cnativeapi objective_c sqlite3 require the dart assets feature to be enabled`；
  同机不含 `jni` 的 `l2_vernet`（含 sqlite3）构建成功 —— 说明不是 sqlite3 的问题，而是 `jni/cnativeapi` 链。
- **结论**：带 `jni`（`sentry_flutter` ≥10.7、`shared_preferences_android` 新版本）的工程
  在 API 26 上判 T3，选型阶段过滤。

## P-280 `flutter_gen` 合成包移除与 Material 主题改名（SDK 漂移，非平台增量）

- **一手依据**（工具链行为）：`l3_gallery` 在 Flutter 3.50 上 `dart analyze lib` 393 error，
  归类为 88（URI 不存在）+ 300（级联未定义）+ 3（`BottomAppBarTheme`→`BottomAppBarThemeData`）
  + 1（const 列表）+ 1（`GalleryLocalizationsEn`）。
- **第二处证据**（代码级契约）：`l10n.yaml` 无 `output-dir`，源码直接
  `import 'package:flutter_gen/gen_l10n/gallery_localizations.dart'`；`flutter gen-l10n`
  在 `lib/l10n` 产出 78 个 dart 文件（即合成包不再是唯一来源）。
- **复现**：
  ```bash
  flutter gen-l10n
  node scripts/patch_l10n_synthetic.mjs --project <dir> --apply
  node scripts/patch_material_api_rename.mjs --project <dir> --apply
  dart analyze lib   # 期望 0 error
  ```
- **实测数字**：l10n 88 文件 89 处；rename 2 文件 3 处；analyze 0 error（316 info/warning）。
- **自动化**：两个算子的 `--self-test`（L1–L6 / M1–M4），并入 `selftest_all`。

## P-281 沙箱 AF_UNIX 能力决定 hdc server 能否启动

- **一手依据**（运行时行为）：`hdc -m` 输出
  `bind uds addr fail! ret:-13` / `SetUdsListen failed`；同时 `hdc list targets` 为空。
- **第二处证据**（独立探针）：Node `net.createServer().listen(path)` 在
  `/tmp` 返回 `EACCES`、在 `$HOME/.cache` 返回 `EPERM`、在 `os.tmpdir()`
  （`/data/storage/el2/base/cache`）成功 —— 说明限制是沙箱按目录放行，而非 hdc 配置错误。
- **第三处证据**（工具链行为）：`DEVECO_CLI_DEBUG=1 devecocli device list` 显示它
  在 `param get persist.hdc.mode=tcp` / `persist.hdc.port=41973` 之后，
  仍调用同一个 `hdc list targets` / `hdc tconn` —— **devecocli 不绕过 hdc**。
- **修法**：沙箱外 `hdc start` 一次；或由宿主应用提供 device bridge。
- **自动化**：`doctor.mjs` 的 `env.sandbox.af_unix`（`probeUnixSocket()`）。

## P-288 `dart-sdk-url.ohos` 的 `%252B` 双重编码

- **一手依据**（工具链行为）：macOS 3.50.0+ohos-1.0.0 上 `flutter precache --ohos` 三档工件全部
  下载失败（`Failed to download ...` / 退出码 1）；把 `%252B` 改成 `%2B` 后同一 URL 可下载。
- **第二处证据**（代码级契约）：SDK 的 `bin/internal/dart-sdk-url.ohos` 中 tag 含 `+` 时写成
  `%252B`；`ohosArtifactStatus()` 在版本含 `+` 时对该写法报 `brokenUrls`。
- **复现**：
  ```bash
  node scripts/shared/utils.mjs --self-test        # U27: broken=1 noPlus=0
  node scripts/fix_flutter_sdk.mjs --self-test     # S2: fixed=2 noPlus=no-plus already=already-single-encoded
  ```
- **自动化**：U25–U29、S2、doctor `env.flutter.ohos_artifacts` + D21。

## P-289 `SemanticsRole.slider` 只能用 `_noCheckRequired`，不能用 `_unimplemented`

- **一手依据**（代码级契约）：`packages/flutter/lib/src/semantics/semantics.dart` 的
  `_checkSemanticsData` 在 assert 中 `throw` `_unimplemented` 返回的 FlutterError；
  `3.50.0+ohos-1.1.0…1.3.2` 的同一 switch 写的是 `SemanticsRole.slider => _noCheckRequired,`。
- **第二处证据**（上游代码）：`e71a5b5d8ba` 改为 `SemanticsRole.slider => _semanticsSlider,` ——
  两个后续实现都不是 `_unimplemented`，说明它只是占位而非正确修法。
- **第三处证据（版本边界）**：CPF `3.44.9+ohos-1.0.0` 的 `bin/cache/pkg/sky_engine/lib/ui/semantics.dart`
  中 `SemanticsRole` 枚举没有 `slider` 成员；此时向 framework switch 补 slider 分支，release 实测报
  `Member not found: 'slider'`。因此必须先读 engine 枚举，确认成员存在才补；无成员是 `not-required`。
- **复现**：
  ```bash
  node scripts/fix_flutter_sdk.mjs --self-test   # S1 含旧补丁自愈与"不得出现 _unimplemented"
  node scripts/doctor.mjs --self-test            # D22 三态断言
  ```
- **自动化**：S1、doctor `env.flutter.semantics_slider` + D22。

## P-290 工程内旧 `flutter.har` 与 SDK 版本不一致

- **一手依据**（工具链行为）：l1_ollama 在 3.50 SDK 下报
  `has no exported member 'MessageHandler'`；工程 `ohos/har/flutter.har` 来自 3.47 归集。
- **第二处证据**（代码级契约）：`build.mjs` 的 S2 只校验 `ohos/har/flutter.har` 存在，
  不校验内容；`patch_ohos` 的 `harReconcileAction()` 以 sha256 判断是否需要替换。
- **复现**：
  ```bash
  node scripts/patch_ohos.mjs --self-test   # P65 替换/幂等；P66 下限来源
  ```
- **自动化**：P65、P66。

## 判据：hdc target 与 flutter device id 是两套命名空间

- **一手依据**（运行时行为）：HarmonyOS PC 上 flutter device id 是 `ohos-local`，
  `hdc list targets` 是 `127.0.0.1:38381`；把 `--device ohos-local` 传给 `hdc -t` 时
  power-shell / unlock 静默失败 → 约 14s 后 THREAD_BLOCK_6S。
- **第二处证据**（工具链行为）：macOS 模拟器上两者恰好都是 `127.0.0.1:5555`，
  所以只在该平台手测无法暴露混用问题。
- **复现**：
  ```bash
  node scripts/run_pipeline.mjs --self-test   # P20 命名空间、P21 app-probe 空 device
  ```
- **自动化**：P20、P21；`envFacts.device.effectiveForHdc` / `.source` 留痕。

## 判据：引擎 har 按用途分级，且接受 x64 目录

- **一手依据**（代码级契约）：流水线只用 release（`build.mjs` 默认）与 debug
  （`flutter test -d`），profile 不产生；缺 profile har 不应阻塞 Gate 1。
- **第二处证据**（工具链行为）：HarmonyOS x64 PC 下载的是 `ohos-x64-*`；
  `patch_ohos.flutterHarCandidates()` 已同时列 arm64/x64，`ohosArtifactStatus()` 必须一致。
- **复现**：
  ```bash
  node scripts/shared/utils.mjs --self-test   # U29
  node scripts/doctor.mjs --self-test         # D21
  ```
- **自动化**：U29、D21、doctor `env.flutter.ohos_artifacts`。


## P-291 干净 clone 首次构建：codegen 与 har 归集时序

- **一手依据**（工具链行为）：对发布仓库 `vernet` 的 clean clone 直接执行
  `flutter build hap --release --no-tree-shake-icons`，stderr 明确报
  `lib/database/drift/drift_database.g.dart: No such file or directory` 与
  `Can't use '...' as a part, because it has no 'part of' declaration`；
  `flutter pub get` 退出码 0 但未生成这些文件。
- **第二处证据**（构建时序）：同一 clone 补齐 codegen 后，`build.mjs` 的 S2 在 S4 之前报
  `既没有 ohos/har/*.har，也没有 ohpm 解析出的 @ohos/flutter_ohos 模块目录`，
  而 S4 成功后的产物目录里存在 `ohos/har/flutter.har` —— 证明 har 是 S4 构建期归集，
  首建前不存在属正常时序。
- **复现命令**：
  ```bash
  git clone <发布仓库> <$HOME 下的目录>   # 不要放 /tmp：hmfs 不支持 flock
  flutter pub get
  flutter build hap --release --no-tree-shake-icons   # 期望：part 文件缺失
  dart run build_runner build --delete-conflicting-outputs
  node scripts/build.mjs --project <clone>           # 期望：S1b pass，S2 skip，S4 pass，gate 开
  ```
- **结论**：干净工程的 codegen 产物与 har 都必须在构建期补/生成；
  preflight 不得把“尚未生成”判成“生成失败”。


## P-292 macOS `signingConfigs` 为空时 AGC 登录交互挂起

- **一手依据**（运行时行为）：2026-11-30 macOS arm64 + 官方模拟器，
  `flutter build hap --release --no-tree-shake-icons` 输出
  `Auto-signing: AGC login required for HarmonyOS apps.` 后打开浏览器，进程 0% CPU、无子进程、
  15 分钟不退出；同一工程 `signingConfigs: []`。
- **第二处证据**（工具链行为）：`devecocli signature generate --type debug` 在本机返回
  `CLI online services are not available in your region (detected: US)`，无法用 CLI 补签名，
  证明这是环境/签名材料问题而非工程代码。
- **复现**：
  ```bash
  node scripts/build.mjs --project benchmarks/_cache/l1_ollama --only S4
  # 期望 ~3s 返回：S4 fail，detail 含 "已中止（命中 Auto-signing: AGC login required）"
  node scripts/run_pipeline.mjs --project benchmarks/_cache/l1_patterns --id l1_patterns \
    --results /tmp/e2e-ags --manifest benchmarks/features/l1_patterns.json --only e2e
  ```
- **自动化**：utils U35（abortOn 正负例）、build B41–B42/B45、e2e_app_probe E9。
- **补测（2026-11-30 下午）**：完成“允许 DevEco CLI 访问华为账号”后，auto-sign 写入
  `signingConfigs`，signed debug HAP 构建/安装/V2b/3-3 探针全部通过；未授权时仍快速中止。

## P-293 macOS arm64 release AOT 生成 x86-64 `libapp.so`

- **一手依据**（运行时行为）：2026-11-30 macOS arm64 + OHOS 模拟器，
  `flutter build hap --release --no-codesign` 成功，但 HAP 内
  `libs/arm64-v8a/libapp.so` 的 `file` 结果是 `ELF 64-bit LSB shared object, x86-64`；
  hilog 报 `CreateRootIsolate failed: Snapshot not compatible ... requires 'x64 macos' but VM has 'arm64 ohos'`。
- **第二处证据**（工具链行为）：`3.50.0+ohos-1.0.0 / 1.3.2 / 1.3.3` 的
  `bin/cache/artifacts/engine/ohos-arm64-release/darwin-x64/gen_snapshot` 都是 x86_64 Mach-O；
  `flutter build hap -v` 的 gen_snapshot 命令没有目标架构参数；
  直接给它 `--target_arch=arm64` 返回 `Unrecognized flags: target_arch`。
  通用 `engine/darwin-x64/gen_snapshot` 虽是 arm64，但产出的快照哈希与 OHOS `libflutter.so` 不匹配
  （`expected b75442… found 6b959e…`），不能作为修法。
- **复现**：
  ```bash
  cd benchmarks/_cache/l1_patterns
  flutter build hap --release --no-tree-shake-icons --no-codesign
  TMP=$(mktemp -d); unzip -q build/ohos/hap/entry-default-unsigned.hap -d "$TMP"
  file "$TMP/libs/arm64-v8a/libapp.so"   # 期望失败形态：x86-64
  node scripts/build.mjs --project . --no-codesign
  # 期望 S4 fail：AOT 架构不匹配：arm64-v8a/app.so=x86-64，期望 aarch64
  ```
- **自动化**：build B43（ELF 架构正负例）+ B44（陈旧 app.so 不得漏检）+ B46（nextAction 不指向 parse_errors）；
  debug 构建可继续做功能验证（本机 signed app-probe 3/3）。
- **补测**：2026-11-30 下午 AGC 授权后 signed release HAP 也能成功产出（33.9MB），
  但 `libapp.so` 仍是 x86-64；`build.mjs` 必须检查所有 `arm64-v8a/app.so`，
  不能按 mtime 过滤——增量构建会复用旧 app.so 并重新打包，曾导致一次 Gate 假绿。

## P-294 OHOS 模拟器接受 unsigned HAP，但签名自洽判据仍应失败

- **一手依据**（运行时行为）：2026-11-30 macOS 模拟器，
  `hdc install -r entry-default-unsigned.hap` 返回 `install bundle successfully`；
  `verify_device` V3–V8 通过，V2b 失败（`verify-app` 非零）、V2 skip。
- **第二处证据**（工具链行为）：`build.json.gate.signedArtifacts=0`，
  与 `signedOk=false` 一致；说明「能安装」不等于「已签名」。
- **复现**：
  ```bash
  node scripts/verify_device.mjs --project benchmarks/_cache/l1_patterns \
    --hap benchmarks/_cache/l1_patterns/build/ohos/hap/entry-default-unsigned.hap \
    --bundle com.mangirdaskazlauskas.flutter_design_patterns
  # 期望 V2b fail，Gate4(device) 关闭；不得因 V3 成功而放行
  ```
- **自动化**：verify_device 既有 V2b；app-probe 的 `--no-codesign` 仅用于开发期功能验证。

## P-295 基准清单与设备形态绑定

- **一手依据**（运行时行为）：2026-11-30 手机模拟器上 l1_patterns 原清单 2/8；
  F01 报缺 `Flutter Design Patterns`，但 `have:` 显示该串（实际是 `Flutter\nDesign Patterns`）；
  F04–F08 找不到 `Abstract Factory`/`Builder`（手机主菜单只有分类卡）。
- **第二处证据**（代码级契约）：`lib/modules/main_menu/widgets/main_menu_header.dart`
  的 `isDesktop ? 'Flutter Design Patterns' : 'Flutter\nDesign Patterns'`；
  主菜单在窄屏只渲染分类卡。
- **复现**：
  ```bash
  # 移动 smoke（3 条）应 3/3；桌面 8 条清单在手机屏上应 2/8，不得混报
  node scripts/e2e_app_probe.mjs --project benchmarks/_cache/l1_patterns \
    --features /tmp/l1_patterns-macos-smoke.json --apply --run --build --debug \
    --flutter "$HOME/fvm/versions/nutpi/3.50.0+ohos-1.3.2/bin/flutter" \
    --device 127.0.0.1:5555 --hdc /Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc \
    --no-codesign
  ```
- **自动化**：部分（清单暂无 formFactor 字段，靠描述与实测形态记录）。

## P-296 `hdc install` 失败仍返回 0，且 `bm dump` 会命中旧同名 bundle

- **一手依据**（运行时行为）：2026-11-30 模拟器磁盘不足时，`hdc install -r` 输出
  `msg:error: failed to install bundle. code:9568288 error: install failed due to insufficient disk memory.`，
  退出码 0；`bm dump -n <bundle>` 仍成功（旧版本还在），app-probe 继续 `aa start` 旧 App。
- **第二处证据**（工具链行为）：同一轮 app-probe evidence 同时出现
  `hdc install rc=0` 与 `install failed due to insufficient disk memory`，
  最终 features 结果 2/3，与本轮构建无关。
- **复现**：
  ```bash
  node scripts/e2e_app_probe.mjs --self-test   # E12：rc=0 + install failed => ok=false
  ```
- **自动化**：e2e_app_probe E12；安装前先 `bm uninstall` 旧同名 bundle 可避免磁盘叠加。

## P-297 Linux x64 交叉构建；WSL PATH 遮蔽导致 hvigor 00303312

- **一手依据**（工具链行为）：2026-12-04 WSL2 x64，最小工程
  `flutter create --platforms ohos` → `flutter build hap --debug --no-codesign`（9.9s）与
  `--release --no-tree-shake-icons --no-codesign`（21.4s）均 exit 0，产物
  `build/ohos/hap/entry-default-unsigned.hap`（24.5MB）；解包后
  `libs/arm64-v8a/libapp.so` 为 `ELF 64-bit LSB shared object, ARM aarch64`。
- **第二处证据**（工具链行为 + 环境事实）：
  ① `which hvigorw` = `/mnt/d/Program Files/Huawei/DevEco Studio/tools/hvigor/bin/hvigorw`（`--version` = 6.26.8）时，
  同一工程报 `hvigor 00303312`；`PATH="$HOME/command-line-tools/bin:$PATH"`（hvigorw 6.26.22）后通过。
  ② `flutter devices --machine` 在 Linux 上只有 linux desktop（`emulator:false`），`hdc list targets` = `[Empty]`。
- **复现**：
  ```bash
  TMP=$(mktemp -d) && cd "$TMP"
  flutter create --platforms ohos --project-name foh_linux_probe .
  which hvigorw                     # 期望：/mnt/... → 会失败；~/command-line-tools/bin/... → 成功
  flutter build hap --debug --no-codesign
  flutter build hap --release --no-tree-shake-icons --no-codesign
  unzip -q build/ohos/hap/entry-default-unsigned.hap -d out
  file out/libs/arm64-v8a/libapp.so # 期望：ARM aarch64
  node scripts/build.mjs --project "$TMP" --no-codesign
  ```
- **自动化**：`utils` U41–U49（U41 形态四分法、U47 `classifyPathShadow`、U48 `linuxCliPathEnv`）；
  `doctor` D18 / D23；`build` S4 AOT 架构检查。
- **边界**：Linux arm64 未验证，仍判 `unsupported`；本机无设备，只验证到构建，不是「全流程通过」。

## FILES.md 行内断言分解公式（SA9）

- **一手依据**（代码级契约 + 历史）：提交 `c66282d` 的 diff 显示，`shared/utils.mjs`
  表格列已经写成 `122`，同一行公式却仍是 `**121 = 57（U1–U57）+ 14 + 19 + 31**`；
  当时的 SA8 只核对表格列、合计和实跑总数，因此这类行内自相矛盾不会被发现。
- **第二处证据**（工具链行为）：`selftest_all.mjs --self-test` 的实际 SA9 用例解析
  当前 `**132 = 58（U1–U57 + U4b）+ 14 + 25 + 35**`，只累加括号外的
  `58 + 14 + 25 + 35 = 132`；同时构造 `**121 = 57 + 14 + 19 + 31**`
  与 `**122 = 57 + 14 + 19 + 31**` 两个历史负向输入，前者与同行表格列 122 不一致、
  后者顶层加数和为 121，均必须被拒绝。当前全量合计为 **1207**。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/selftest_all.mjs --self-test
  # 期望 assertions=9, fail=0；SA9 got 含 shared/utils 顶层加数=58+14+25+35
  ```
- **自动化**：SA9；负向用例已内联在断言中，若把公式改回 `121` 或把加数和改小，
  `selftest_all.mjs --self-test` 必须变红。

## YAML 列表项 `-` 后多空格的缩进基准（issue #17 / CM22）

- **一手依据**（代码级契约）：`shared/simple-yaml.mjs` 旧实现把内联 map 的
  `itemIndent` 写死为 `indent + 2`；`capability_map_audit.mjs` 的最小输入
  `capabilities:\n-   name: camera\n    since: 20` 实际解析为
  `{"capabilities":null}`，合法 YAML 的两个字段都丢失。
- **第二处证据**（工具链行为）：Node 实跑 `parseSimpleYaml` 后，修正版对同一输入
  返回 `{"capabilities":[{"name":"camera","since":20}]}`；同时以
  `  since: 20` 的错位输入做负向，确认字段不会被旧的 `indent + 2` 误归属。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/capability_map_audit.mjs --self-test
  # 期望 total=22, fail=0；CM22 的 got 同时显示 wide 与 misaligned
  ```
- **自动化**：CM22，正例锁多空格解析，负例锁错误缩进不误归属。

## 依赖约束解析支持 2/4 空格与完整区间（issue #18 / P-223）

- **一手依据**（代码级契约）：`patch_adapter_pin.mjs` 旧实现用 `^[ \t]{2}` 只认恰好
  2 空格缩进，并用 `([^\s#]+)` 截断约束；最小输入
  `dependencies:\n    http: >=1.0.0 <2.0.0 # pin` 返回 `null`，
  2 空格输入的同一约束只返回 `>=1.0.0`，`constraintRange` 因而把上界误报为 `999.0.0`。
- **第二处证据**（工具链行为）：修正后复用 `tokenizeYaml` 按 dependencies 的直接子项缩进解析，
  同一输入返回完整 `>=1.0.0 <2.0.0`，`constraintRange(...).hi` 为 `[2,0,0]`；
  嵌套配置中的同名键仍返回 `null`，证明不是放宽到任意缩进后误吞。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/patch_adapter_pin.mjs --self-test
  # 期望 assertions=31, fail=0
  ```
- **自动化**：新增 4 空格完整区间、2 空格带引号区间、嵌套同名键负向三条断言；
  原有 `dev_dependencies` 与前缀同名负向继续保留。

## 顶层包名允许行末注释（issue #19 / l10n 合成包修补）

- **一手依据**（代码级契约）：`patch_l10n_synthetic.mjs` 旧正则要求 `name:` 值后直接行尾；
  合法 pubspec `name: gallery # app` 返回 `null`，`planPatch` 随即报 `NO_PACKAGE_NAME` 并以 exit 2 拒绝。
- **第二处证据**（工具链行为）：修正后同一输入返回 `gallery`；无顶层 `name` 时，依赖块内的
  `name: bar` 仍返回 `null`，证明注释放行没有放宽成任意缩进匹配。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/patch_l10n_synthetic.mjs --self-test
  # 期望 total=6, fail=0
  ```
- **自动化**：新增 L6，同时锁住行末注释正例与“仅依赖内 name”负例；L5 继续覆盖顶层/嵌套并存。

## YAML 双引号内反斜杠转义（issue #20 / Y7）

- **一手依据**（代码级契约）：`shared/simple-yaml.mjs` 的 `tokenizeYaml` 旧状态机对引号
  无条件翻转；`desc: "a\"b" # note` 被解析成整行含 `# note`，
  与 `scan_project.mjs` 的 `stripInlineComment`（双引号内反斜杠跳过下一字符）分叉。
- **第二处证据**（工具链行为）：修正后 `tokenizeYaml` 对
  `desc: "a\"b" # note` + `key: "x # y" # tail` 输出两个 token，
  分别为 `desc: "a\"b"` 与 `key: "x # y"`；引号外注释消失、引号内 `#` 保留。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/benchmark_audit.mjs --self-test
  # 期望 total=70, fail=0；Y7 的 got 显示两个 token
  ```
- **自动化**：新增 Y7；Y5 继续作为“引号内 `#` 不是注释”的负向/回归断言。

## Pigeon 映射协议与错误回包（issue #21 / #27）

- **一手依据**（代码级契约）：Pigeon 生成的是 `BasicMessageChannel` handler，
  回调只有 `reply`，没有 MethodChannel 的 `result` / `call` / `events`；
  `PigeonReply.error` 的首参是回复对象，第二参是错误码，第三参是真实错误消息，
  第四参是 details。把能力名塞进第二参、把 `String(e)` 塞进 details 会破坏
  `PlatformException(code, message, details)` 语义。
- **第二处证据**（工具链行为）：`shared/utils.mjs --self-test` 的 PG32 让
  `protocol=pigeon` 映射进入 lambda 并通过 P19/P20；PG33 证明普通 MethodChannel
  映射会被拒绝且 P19 判红；PG34 人工注入 `result.success(true)` 后 P20 必红；
  PG35 逐字锁定 `PigeonReply.error(reply, 'PIGEON_ERROR', '' + e, null)`。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/shared/utils.mjs --self-test
  # 期望 ok=true, assertions=132；PG32–PG35 全绿
  ```
- **自动化**：PG32–PG35、P20/P21；正例、协议拒绝、变异回注和错误形状四类都有断言。

## A-PREFERENCES 的 Ability 上下文声明（issue #22）

- **一手依据**（代码级契约）：`A-PREFERENCES` 的 `mapCall` 会渲染
  `this.getUiContext()`。该方法不是 FlutterPlugin 基类自带的，只有
  `requiresAbility=true` 触发 `AbilityAware` 与私有方法模板时才会被定义；
  声明为 false 会生成“有调用、无定义”的 ArkTS。
- **第二处证据**（工具链行为）：`gen_bridge.mjs --self-test` 的锚表用同一份映射
  做正反两跑：`needsAbility=false` 时必须出现调用而不出现定义，
  `requiresAbility=true` 时必须生成 `AbilityAware` 和 `private getUiContext()`。
  这不是对真实设备能力的声明，只是生成器模板契约的可执行反证。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/gen_bridge.mjs --self-test
  # 期望 ok=true, assertions=123；锚表 40 条，A-PREFERENCES 的 ok=true
  ```
- **自动化**：`A-PREFERENCES / ability-context`，同时锁声明值、负向缺定义和正向补齐。

## 通道字段名碰撞（issue #23）

- **一手依据**（代码级契约）：ArkTS 同一类中不允许重复成员变量；
  旧 `fieldOf` 只把 `/`、`.` 等字符统一替换成 `_`，
  `a/b` 与 `a.b` 会生成同一个字段名，后续两个通道必有一个无法注册。
- **第二处证据**（工具链行为）：现实现把 `kind + NUL + 原始通道名` 的 SHA-256
  前 8 位附加到合法前缀后；G7 同时验证同一通道名在 Method/Event 两种 kind 下
  不同，以及 `gate/a/b` 与 `gate/a.b` 不再碰撞。把旧 `fieldOf` 变异回纯字符归一化，
  G7 必红。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/gen_bridge.mjs --self-test
  # 期望 G7 通过，且 fieldOf 结果确定性、含稳定短哈希
  ```
- **自动化**：G7（#23/#28 联合回归）；旧归一化实现无法通过该断言。

## BasicMessageChannel 与同名 Method/Event 分流（issue #24 / #28）

- **一手依据**（代码级契约）：`BasicMessageChannel` 没有 `setMethodCallHandler`，
  必须用 `StandardMessageCodec.INSTANCE` 和 `setMessageHandler`；
  `MethodChannel` 与 `EventChannel` 的注册/解绑 API 也不同。通道身份不能只用
  通道名做 Map key，否则同名 Method/Event 的后一个会覆盖前一个。
- **第二处证据**（工具链行为）：G1–G3 分别生成 Method-only、Basic-only、Event-only
  产物；G4/G5 把正确构造替换成错误协议或删掉构造，C11 必须判红；
  G7 让同名 Method/Event 走完 `extractDartSurface → renderPlugin`，要求两个构造
  同时存在、方法只挂 Method 分支，且 Gate3 仍开启。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/gen_bridge.mjs --self-test
  # 期望 G1–G7 全绿；Basic 产物含 StandardMessageCodec.INSTANCE 和 setMessageHandler
  ```
- **自动化**：G1–G7、C11；包含协议误生成与同名覆盖两类负向反证。

## BusinessError 导入按实际产物决定（issue #25）

- **一手依据**（代码级契约）：模板只有在实际渲染出
  `(err: BusinessError)` 的异步 catch 时才依赖
  `BusinessError`；如果仅扫描到未渲染映射中的 `await` 就无条件 import，
  会产生未使用导入，扫描遗漏则会产生 `Cannot find name 'BusinessError'`。
- **第二处证据**（工具链行为）：G8 用实际渲染的 `await` 断言 import 和 catch 类型
  同时存在；G9 让 `await` 只存在于未渲染映射，断言产物完全不出现
  `BusinessError` 且 Gate3 仍 open。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/gen_bridge.mjs --self-test
  # 期望 G8/G9 全绿
  ```
- **自动化**：G8（正例）、G9（未渲染不 import 的负向）。

## DevEco ArkTS parser 候选路径（issue #26）

- **一手依据**（代码级契约）：C9 需要调用 DevEco 自带的 TypeScript parser；
  该 parser 的安装落点随 Windows、macOS、Linux 和自定义 `DEVECO_HOME` /
  `DEVECO_STUDIO_HOME` 变化。找不到 parser 是“无法验证”，不能让
  `skipped=true` 同时携带 `ok=true` 洗白门禁。
- **第二处证据**（工具链行为）：G10 断言 Windows Program Files 候选、G11 断言
  macOS `/Applications/DevEco-Studio.app/...`、G12 断言 Linux 默认路径与两个
  自定义环境变量路径都进入候选；G13 构造 parser 缺失并要求 `ok=false`。
  本轮只验证候选生成和缺失判红，**没有声称在 Windows 实机运行过 parser**。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/gen_bridge.mjs --self-test
  # 期望 G10–G13 全绿
  ```
- **自动化**：G10–G13；负向用例禁止“skipped 即通过”。

## FFI CMake 必须来自真实源码（issue #29）

- **一手依据**（代码级契约）：CMake 的 `LANGUAGES` 必须覆盖实际源码扩展名，
  `.cpp/.cc/.cxx` 不能写死成 C；源码可以在 `src/` 子目录，header 也不保证
  与库名同名。没有原生源码的预编译 FFI core 不能伪造 `<libName>.c`。
- **第二处证据**（工具链行为）：FF20/FF21 验证 C++ 与 C/C++ 混合语言选择；
  FF22 空源码列表明确抛错；FF23 验证嵌套源码原样进入 `add_library`；
  FF24 在临时目录递归发现并排序真实 `.c/.cpp`、header 不存在时不生成
  `PUBLIC_HEADER`；FF25 在只有 README 的 `src/` 上明确失败。
  本轮是 CMake 文本/发现器 fixture，**没有声称执行过真实 C++ configure**。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/shared/utils.mjs --self-test
  # 期望 FF20–FF25 全绿，总 assertions=132
  ```
- **自动化**：FF20–FF25；无源码、错误语言和伪造 header 都有负向断言。

## 主包自声明 ohos 后的 T0 审计（issue #30）

- **一手依据**（代码级契约）：包内 `flutter.plugin.platforms.ohos` 只证明注册路径
  存在，不能证明 Dart 平台分支已覆盖 OHOS，也不能证明传递原生插件和桌面/预编译
  FFI core 可用；因此快捷出口仍必须执行分支/依赖/FFI 审计。
- **第二处证据**（工具链行为）：T0AUDIT 的 8 个 fixture 覆盖干净主包、
  `Platform.isXxx` 风险分支、缺 ohos 实现传递依赖、`sqflite_common_ffi` /
  `sqlite3` 桌面 FFI、`isar` / `objectbox` 预编译 core，以及“任一风险时
  动作列表不得出现 `none`”的负向。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/triage_plugins.mjs --self-test
  # 期望 ok=true, assertions=125；T0AUDIT 8/8
  ```
- **自动化**：T0AUDIT（8 条）；风险时必须为 T1/T2，不能退回 T0+none。

## Flutter 日志过滤与空控件树（issue #31 / #37）

- **一手依据**（代码级契约）：HarmonyOS hilog tag 可能是
  `FlutterJNI`、`FlutterEngine`、`FlutterActivity`，`Flutter` 后没有单词边界；
  过滤 `\/Flutter\b` 会把这些含崩溃证据的行整条丢掉。空白控件树也没有可观测节点，
  `textNotExists/typeNotExists` 的 `some(...)` 为空不能证明页面正常。
- **第二处证据**（工具链行为）：S37 用三条无包名的 Flutter 原生 tag 日志断言
  过滤后仍保留，并让 `MissingPluginException` 命中 L1；S38 用空树/仅根节点
  验证控件相关负向断言返回 `pass=false, blocked=true`，同时空 expect 不误伤。
  本轮是纯函数 fixture，**没有声称做过真机日志或设备控件树验证**。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/verify_device.mjs --self-test
  # 期望 ok=true, assertions=42；S37/S38 全绿
  ```
- **自动化**：S37、S38；日志漏滤和空树假 PASS 都是负向断言。

## 功能完备度必须测满分母（issue #32）

- **一手依据**（代码级契约）：`featureCompleteness` 只有在
  `featureMeasured === denominator` 时才能代表整个基准集的完备度；
  只测 1/10 个项目即使已测项目全为可用，也不能让 `allAchieved=true`。
- **第二处证据**（工具链行为）：S25 固定 `denominator=10`，令
  `featureMeasured=1`、`featureCompleteness=1.0`，要求 `judgeAllAchieved=false`
  且说明中包含 `1/10`；同一 fixture 把 `featureMeasured` 改为 10 后必须为 true。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/acceptance_scorecard.mjs --self-test
  # 期望 ok=true, assertions=25；S25 通过
  ```
- **自动化**：S25；同时锁 false/true 两侧和诊断文本。

## case 条件 return 与标签类型（issue #33 / #34）

- **一手依据**（代码级契约）：`if (...) { return; }` 只在条件成立时退出，
  不能把整个 case 视为无条件终止；`if (...) return;` 同样不能。case 标签还可能是
  单双引号字符串、十进制/十六进制数字、`Methods.RESUME` 枚举成员或 `default`。
- **第二处证据**（工具链行为）：A89 用条件块内 `return` 切断 case，要求仍报
  `conditional → next`，同时顶层 `return` 的 terminal case 不误报；
  A90 的 fixture 同时包含单双引号、`3`、`0x04`、两个枚举标签和 `default`，
  既要求全部被切出，也要求枚举 fallthrough 保留原始标签。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --self-test
  # 期望 ok=true, assertions=91；A89/A90 通过
  ```
- **自动化**：A89（条件退出负向）、A90（标签覆盖负向/正例）。

## API 签名括号配平与枚举表达式（issue #35 / #39）

- **一手依据**（代码级契约）：方法参数可含嵌套函数类型
  `(err: Error, data: string) => void`，不能用 `[^)]*` 截断；枚举成员除十进制外
  还可能是十六进制、位移、位运算、成员引用、未知调用表达式或字符串字面量。
- **第二处证据**（工具链行为）：A11 用嵌套 callback 参数和紧邻普通方法验证
  参数与返回类型不串位；A12 验证 `0x01`、`1 << 0`、位或、成员引用可求值，
  未知表达式保留成员和原文、字符串不被当成表达式；A13 验证枚举成员 JSDoc
  进入 `description`，普通行注释不冒充。未声称对真实 SDK 全量重跑。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/build_api_index.mjs --self-test
  # 期望 ok=true, assertions=13；A11–A13 通过
  ```
- **自动化**：A11–A13；嵌套括号、表达式边界和文档归属均有负向约束。

## 每个错误块统一行数上限（issue #36）

- **一手依据**（代码级契约）：错误块必须有稳定上限；只截最后一块时，首个关键错误
  带长堆栈会把后续诊断并入同一块，分类和指纹仍可能生成不了。
- **第二处证据**（工具链行为）：P34 分别构造“首块超长”和“末块超长”两份输入，
  要求都切出两个块，且首块/末块行数都不超过 60 行。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/parse_errors.mjs --self-test
  # 期望 ok=true, assertions=34；P34 通过
  ```
- **自动化**：P34；首块与末块两侧负向都覆盖。

## 2 空格缩进的 ohos 段（issue #38）

- **一手依据**（代码级契约）：pubspec 的 YAML 结构是相对缩进，不是固定 6 格；
  `ohos:` 的字段可因文件使用 2 空格或 4 空格而出现在不同绝对缩进，
  且遇到同级的 `android:` / `ios:` 必须结束 ohos 段，不能把相邻平台字段串过来。
- **第二处证据**（工具链行为）：S21 用 2 空格风格解析出
  `pluginClass: TwoSpacePlugin`；S22 让 ohos 块只有 `flutterPlugin`，
  紧随其后的 android 块含 `pluginClass: WrongAndroidPlugin`，要求
  `declared=false, pluginClass=null`。
- **复现**：
  ```bash
  node "$SKILL_DIR"/scripts/search_ohos_adaptation.mjs --self-test
  # 期望 ok=true, assertions=22；S21/S22 通过
  ```
- **自动化**：S21、S22；2 空格正例与同级平台越界负向。


## 功能断言与能力结果

功能清单可在每项填写 `capability`，包含 `name`（原能力名）、`mode`（`original` 或 `degraded`）和 `behavior`（断言验证的回调、功能行为或降级提示）。探针应验证其中描述的实际行为。用同一个能力各跑一条回调断言和一条不可用提示断言，分别检查 `eval-report.json` 的 `capabilityOutcomes.assertions`。两条断言都通过时，只有回调断言计入 `counts.original`。旧报告缺少路径证据的通过项计入 `unclassified`。

2026-12-30 核实。外部探针 `verify_device.mjs` 在 `steps` 记录 `assert:` 和逐项日志检查结果。应用内探针 `e2e_probe.mjs` 与 `e2e_app_probe.mjs` 在 `detail` 分别记录 `assert:条件名` 和 `assert;`。旧版 app 由整轮 V6 提供日志证据。探针失败、`probe.ok` 值无效、V6/V7 未通过、逐项日志失败或只有点击记录时，保留原始断言状态，能力结论为 `unconfirmed`。

三种探针按各自的条件处理代码生成 `expectKeys`，只记录条件名。清单中的空对象、空文本列表、空字符串、非正节点数或后端未实现的条件会得到空数组。此时即使带有 PASS 和断言轨迹，能力也待确认。旧归档缺少此字段，按当时的功能清单和探针实现单独复核。

仓库根运行 `node benchmarks/issue-regressions.mjs`，扫码正常时收到一次回调，模拟不支持时只见提示。交换两种预期均失败，去掉结果断言轨迹后两项均待确认。独立运行 `node benchmarks/feature-capability-baseline.mjs`，对照十轮归档的 `features.json`、功能清单、`pipeline.json` 和 `verification-report.json` 复核 56 项。

## Issue #40–#62 回归证据

从仓库根运行 `node benchmarks/issue-regressions.mjs`。夹具独立于历史交付归档，逐组输出 issue 编号和实际结果。

| issue | 源码契约与核实方式 |
|---|---|
| #40、#53 | 记录方和 `eval_report` 都以工程根解释项目内路径。用嵌套插件运行安装和生成入口，核对记录中的实际文件路径与资产内容哈希。|
| #41–#44、#60 | 入口退出码与 JSON 失败结论一致。临时清单、缺失路径及两轮日志对照覆盖未知判定、失败评测、重复结果和过期 PASS。|
| #45–#49 | 用独立目录和隔离缓存比较生成的 Dart、覆盖文件和图谱。用含空格的路径对照文件 URI 和相对 URI。|
| #50–#52 | 用生成的 build-profile 路径定位 CMake。实际用 API 26 SDK 的 CMake、Ninja 与 arm64-v8a 工具链生成 `libmath.so`，`llvm-nm -D` 输出 `T sum`。通道方法、HAP 发现与依赖引用用正反夹具对照。|
| #54–#55 | 用连续两次构建和无末尾换行的 JSONL 对照磁盘报告和指纹重命中。|
| #56–#57 | 用含静态、泛型、可选方法和 401 行以上枚举的声明对照抽取结果。API 26 的本地 SDK 索引与能力表对照得到 71 条 module 和 syscap 命中。|
| #58–#59 | 用同一非空控件树依次注入文本缺失、点击非零和 hilog 失败，核对每项失败证据。|
| #61–#62 | 用十份 4/5 的独立样本和 0.7999 对照验收阈值。用同一能力的回调与降级提示检查报告中的独立计数。|
