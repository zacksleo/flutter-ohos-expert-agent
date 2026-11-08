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
