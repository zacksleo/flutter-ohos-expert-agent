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
