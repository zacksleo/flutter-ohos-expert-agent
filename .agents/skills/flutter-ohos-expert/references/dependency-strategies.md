# 依赖接线策略

> 处理 T0 与第三方适配包时读。所有形态与陷阱均来自九轮对照工程的真实接线与真机实测
> （`fp_compare` … `fp_compare9`），不是从模板推演的。T0–T3 **判型**见 `plugin-triage.md`。

## 一、T0 三形态（`resolveUnionForm`）

判据**只看主包**，不看候选适配包：

| 形态 | 判定 | 处理动作 |
|---|---|---|
| `integrated-union` | 主包 `platforms` 已有 `ohos` | 加依赖即生效，零代码生成 |
| `unintegrated-union` | 主包是联邦主包但未声明 `ohos` | **必须改主包 pubspec** 补 `default_package: <ohos 实现包>`，只加依赖不生效 |
| `non-union` | 主包自带原生目录（非联合插件） | 需要 `dependency_overrides` 把平台实现指向 ohos 版 |

判错一档的后果都是"加了依赖但完全不生效"：`integrated-union` 判成未整合式会做多余改动，
反过来则会编译通过、运行时 `MissingPluginException`。

## 二、单包自带 `platforms.ohos` 的形态

九轮实测里另有三类不进联邦结构的包：`fl_channel`、`advertising_id_flutter`、
`saver_gallery` 是**单包自带** `platforms.ohos`（Dart 入口与 ArkTS 实现同包）；
`url_launcher_harmonyos` 用 `dartPluginClass: UrlLauncherOhos` 注册，
与 `url_launcher_ohos` 构成「同主包两套实现」的对照。
`dartPluginClass` 型要同时核对 Dart 注册与 ArkTS 注册两条链，只看一边会漏。

## 三、`dependency_overrides` 的正确用法与代价

该用：

- 把本地 vendor 的 `*_platform_interface` 锁到与主包匹配的版本，避免 Pigeon 生成代码与接口版本错位；
- 同名实现包（如 `screen_brightness_ohos` 无 `lib/` 且 `oh-package.json5` 依赖为空）必须 override 锁本地目录，否则会被解析成远端同名包。

代价与陷阱：

- override 会**掩盖版本契约错配**。锁完之后仍要做一次负向对照：用旧版方法名打通道，
  确认 ArkTS 侧 `case` 分支确实对得上。
- **通道名对齐 ≠ 方法契约对齐**（P-30）：`app_links 3.4.5` 与 `6.4.0` 通道名完全相同，
  但方法名分代。实测做法是静态比对主包 / PI / ArkTS 三处，按 README 与 ArkTS `case`
  锁定配套版本（`app_links 6.4.0` + PI `2.0.2`），再加一条旧方法名负向用例。

## 四、裁剪无关平台实现依赖的两条纪律

为让 ohos 目标不必编译全量 Dart 依赖，接线时要删主包 pubspec 里的
`_android / _ios / _web / _windows / _linux / _macos / _foundation` 以及
`flutter_plugin_android_lifecycle` 等实现包。两条必守：

1. **同步清 `default_package` 悬空引用**（P-26）：删了实现包却留着
   `flutter.plugin.platforms.<os>.default_package` 指向它，会刷出一批悬空警告。
2. **不许把 `platforms:` 清成空映射**（P-35）：`url_launcher 6.3.2` 这类主包自身没有
   `ohos:` 块，全删后 `flutter: plugin: platforms:` 变成 `{}`，直接
   `Invalid "platforms" specification` 导致 `pub get` 失败。清理后要检查是否还有至少一个
   平台声明，没有就整体回退 —— 宁留警告，不留空映射。

另有一条包根裁剪纪律（P-28）：`test/` / `example/` 只能在**包根**裁剪。
`flutter_secure_storage_ohos` 把被主入口 import 的 `TestFlutterSecureStoragePlatform`
放在 `lib/test/` 下，按目录名全局忽略 `test` 会删掉生产源码，S4 直接编译失败。
`build.mjs` S2b 的 `findMissingRelativeDartImports` 会在编译前把这类缺失扫出来。

## 五、老适配包的 `environment.sdk` 放宽

`device_info_plus_ohos 0.0.8` / `battery_plus_ohos 0.0.3` / `package_info_plus_ohos 0.0.7` /
`wakelock_plus_ohos 0.0.3` 等仍写 `sdk <3.0.0`，在 Dart 3.13.4 下必须放宽。
**只改 `environment:` 段里的 `sdk:`**：不要碰 `dev_dependencies` 里的 `sdk: flutter`，
也不要碰顶层 `flutter:` plugin 声明段。放宽只是让包能被解析，**不代表它在新 SDK 下行为正确**，
仍要真机逐 API 验。

### 5.1 适配包版本不兼容：fork 社区版本再升级

当社区 `*_ohos` 包的主版本明显落后（例如 `wakelock_plus 1.8.2` 对
`wakelock_plus_ohos 0.0.3`），不要直接换源，也不要放弃；按下面流程 fork：

1. 从 pub cache 复制适配包到本地 `forks/<adapter>/`；
2. 放宽 `environment.sdk` 到 `>=3.0.0 <4.0.0`，Flutter 下限提到当前工程要求；
3. **逐项对照主包 platform interface 的 Pigeon 协议**：
   - 自定义类型 ID 是否变化（实测 wakelock：旧 128/129 → 新 129/130）；
   - ArkTS 侧 `readValueOfType` 收到的是 **int8 有符号值**（0x80 = -128，0x82 = -126），
     不能只匹配 128/129；
   - 写回类型 ID 必须与新版 `messages.g.dart` 一致；
4. 用 path 依赖或 `pubspec_overrides.yaml` 把应用指向 fork；
5. 构建后必须真机/模拟器调用一次 API，不能只看编译通过。


> 未修前真机报的是 `FormatException: Message corrupted`（`message_codecs.dart` 的
> `StandardMessageCodec.readValueOfType`），**不是** `MissingPluginException`——
> 通道名已通、错在 codec 代差；完整判别与修法见 P-85。
**实测案例**：`wakelock_plus_ohos 0.0.3` fork 后修正 Pigeon 类型 ID（Toggle=129、
IsEnabled=130）和 int8 负值匹配，应用显示 `OK / enabled=true`，无
`MissingPluginException`。这说明“fork + 升级协议”是可行路径，而不是只能等上游。

**第二个案例**：`app_settings_ohos 1.0.4` 对主包 `app_settings 9.0.1`。
两者 MethodChannel 名一致（`com.spencerccf.app_settings/methods`），只需放宽
`environment.sdk` 到 `>=3.0.0 <4.0.0`；fork 后 path 依赖，真机日志
`APPSETTINGS_RESULT=OK`，无 `MissingPluginException`。
所以 fork 后先做**协议 diff**：通道名/Pigeon codec 没变时，通常只改 environment 即可；
变了才改 codec 类型 ID。

**第三个案例**：`connectivity_plus_ohos 0.0.3` 对主包 `connectivity_plus 7.3.2`。
fork 后需要三层修复：
1. `environment.sdk` → `>=3.0.0 <4.0.0`；
2. `connectivity_plus_platform_interface` 从 `^1.2.4` 升到 `^2.1.0`；
3. `check` 的返回值从单个 `String` 改为 `List<String>`（新版 `invokeListMethod<String>`），
   EventChannel 也发数组；
4. `onMethodCall` 必须 try/catch + `result.error`，否则底层抛错时 Dart Future 永远挂起；
5. 补 `ohos.permission.GET_NETWORK_INFO`。
实测经上述修改后 UI 显示 `OK / [ConnectivityResult.ethernet]`，无 `MissingPluginException`。

**第四个案例（fork 门槛最低的一种）**：`flutter_timezone_ohos 1.0.0` 对主包
`flutter_timezone 5.1.1`。两边方法名一样、载荷兼容（主包 `getLocalTimezone` 接受
`String`，`getAvailableTimezones` 接受 `List<String>`），差的只有通道名：
适配包注册 `flutter_timezone_ohos`，主包调 `flutter_timezone`。
改动只有三处 ——

1. 适配包 `pubspec.yaml` 的 `environment.sdk` 放宽到 `>=2.19.6 <4.0.0`；
2. ArkTS 侧 `new MethodChannel(binding.getBinaryMessenger(), "flutter_timezone")`；
3. **Dart 侧 `MethodChannel('flutter_timezone')` 一起改**（漏改这一步，适配包
   自己的 Dart API 会全部 `MissingPluginException`——lab12 真机实测 3/7）。

改完真机 7/7 全 OK（主包 3 条 + 适配包自有 4 条，`count=473` 时区）。
这条案例的判据是**"方法名 + 载荷形状是否兼容"**：兼容则改通道名就够
（与 P-112 里 Pigeon 协议不同的 permission_handler 正相反），不兼容才需要
改 codec / 改参数面。

**协议 diff 结论**：适配包是否只需改 environment，取决于主包是否改了
channel 协议；`app_settings` 没变，`wakelock` 改 Pigeon type id，
`connectivity_plus` 改返回类型与 platform_interface 版本，
`flutter_timezone` 只改通道名（两端都要改）。

### 5.2 主包约束过旧但 `_ohos` 自带 Dart API：直接依赖适配包

`brightness_volume 1.0.3` 的 `environment.sdk` 过旧，`pub get` 直接拒绝；
而 `brightness_volume_ohos 1.0.0` 本身就是完整的 Dart API 包（`lib/brightness_volume.dart`
导出 `BVUtils`，通道名 `brightness_volume`），不依赖主包。
这种情况**不需要 fork 主包**：在 `pubspec.yaml` 直接写
`brightness_volume_ohos: ^1.0.0`，业务代码
`import 'package:brightness_volume_ohos/brightness_volume.dart';` 即可。
真机已验证亮度/音量 getter、`setBrightness`、`setVolume` 与磁盘空间读取。

判据：适配包有 `lib/` 且导出与主包等价的公开 API，ArkTS 侧通道不依赖主包注入。
若适配包只有 ArkTS、没有 Dart 入口（例如 `screen_brightness_ohos`），则不能这样用，
仍要主包 + override / fork。

### 5.3 `dartPluginClass` 缺失不等于适配包不可用：看主包的接法

同一个「适配包只有 `pluginClass`」的形状，结果取决于主包怎么取平台实现：

| 主包接法 | 缺 `dartPluginClass` 的后果 | 实例 |
|---|---|---|
| 平台接口单例（`GeocodingPlatform.instance`） | Flutter 不实例化 Dart 实现，主包拿到默认实现，空指针 | `geocoding_ohos 1.0.0`（P-261） |
| 主包 Dart 自己 `MethodChannel('gal')` | 不需要 Dart 平台实现，通道直连原生 | `gal_ohos 1.0.0`（P-264） |
| 主包平台接口默认实现就是 `MethodChannel` | 默认实现可用，通道直连原生 | `upgrade_kit_ohos 1.0.1` |

所以审查顺序是：**先看主包 `Platform.instance` 的默认值和方法分发**，再看适配包
`flutter.plugin.platforms.ohos` 有没有 `dartPluginClass`；只凭字段缺失就判死会误伤
`gal` / `upgrade_kit`，只凭编译通过就判活会漏掉 `geocoding` 的运行时空指针。

## 六、`file:` har 声明与实际文件（P-15）

多个 pub.dev 包在 `oh-package.json5` 里声明 `file:./har/flutter.har` 或
`file:libs/flutter.har`，但**包里根本没带 har**。接线时按声明逐一放置工程级
`flutter.har`，并检查所有 `file:*flutter.har` 路径是否真实存在。
`build.mjs` S2b 已把这条做成构建前预检；漏放的表现是 hvigor 解析依赖失败而非 Dart 编译错。

## 七、隐式 `@ohos/flutter_ohos` 依赖（P-27）

ArkTS 源码里 `import '@ohos/flutter_ohos'`，但插件自己的 `oh-package.json5`
`dependencies` 为空 —— 靠工程级 `oh_modules` 透传能编译过，换个工程结构就断。
S2b 对这种情况给 `⚠` note 而不拉闸门（不是所有包都该自己声明），
但**迁移到新工程前必须补声明**。

## 八、社区适配换源（阶段 3 前置，git 依赖）

判定 B 的联网执行器是 `search_ohos_adaptation.mjs`（pub.dev / atomgit 优先组织 / github），
换源由 `apply_community_override.mjs` 执行。与 T0 手工换源共用本文件的形态纪律，另加四条：

1. **选择权在操作人员**：搜到已核实适配版必须先问，选「是」才 git 换源，选「否」走
   gen_bridge 编码适配（`--decline` 记录）。脚本无确认只出计划不落盘，这是硬闸门。
2. **git 依赖只写 HTTPS**，ref 优先 40 位 commit SHA（`git ls-remote` 实测）；
   只有分支引用时显式告警"不可复现"。SSH 形式炸 flutter_tools 依赖解析。
3. **写入位置是 `dependency_overrides`**，幂等（同 url+ref 逐字不变）、落盘前备份、
   provenance 记账。只改这一个段，不碰业务 Dart。
4. **换源后仍按 §一 判形态**：未整合式联合插件只加 override 不注册，还要在主包
   `platforms` 补 `ohos: default_package`；再按 §三 用 `pub deps` 复核实际解析源。
   社区包同样要真机逐 API 验（P-30 通道名对齐 ≠ 方法契约对齐）。

## 九、复核清单

```bash
# 1. 清理后 platforms 仍非空映射
python3 -c "import yaml;d=yaml.safe_load(open('pubspec.yaml'));print(bool(d['flutter']['plugin']['platforms']))"
# 2. lib 下相对 import 目标全部存在（build.mjs S2b 会自动做）
node scripts/build.mjs --project <工程> --only S2b
# 3. 真正注册进 ohos 的插件列表
python3 -c "import json;d=json.load(open('.flutter-plugins-dependencies'));print([p['name'] for p in d['plugins']['ohos']])"
```

三条对不上就先别打包。九轮实测里，绝大多数"编译通过但插件没生效"都落在这一节。
