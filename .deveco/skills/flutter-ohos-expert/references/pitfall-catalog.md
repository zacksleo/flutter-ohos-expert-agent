# 真机踩坑目录

**遇到怪现象时先 Grep 这里。** 按现象里的关键词搜（`MissingPluginException` / `Bad state` / `unsigned` / `hilog` / `冻结`），不要从头读。

## 准入规则

只收**在真机上亲自踩到并修好**的条目。报告里不许写「预计可行」「理论上支持」。

每条必须有六个字段：**现象 / 复现条件 / 根因 / 判别 / 修法 / 可自动化**。
`可自动化 = 是` 的，说明这条已经被某条脚本断言覆盖，末尾标注断言编号；`可自动化 = 否` 的，说明只能靠人判断，必须写清楚人该看什么。

判据的出处与核实方式不进本文件，走 `criteria-sources.md`；本文件只写结论。

---

## A · 依赖形态判定（阶段 2）

### P-01 加了依赖但运行时 `MissingPluginException`

- **现象**：`pubspec.yaml` 里加了适配包，`flutter pub get` 成功，编译通过，一调插件方法就抛
  `MissingPluginException(No implementation found for method xxx on channel ...)`。看起来像"桥接没写"。
- **复现条件**：联邦插件（federated plugin），主包 `platforms` 只声明了 `android` / `ios`，没有 `ohos`；
  适配者只往 `dependencies` 里加了 `<pkg>_ohos`，**没有改主包的 `platforms`**。
- **根因**：引擎注册子包靠的是**主包** `pubspec.yaml` 里
  `flutter.plugin.platforms.ohos.default_package` 这一行。只加依赖不声明 `default_package`，
  子包会被 pub 解析进来但**永远不会被注册**，Dart 侧调用自然找不到实现。
  这一项缺失**不影响编译**，所以纯静态检查发现不了。
- **判别**：打开**主包**的 `pubspec.yaml`，搜 `default_package`。
  没有 `ohos:` 就是本条。`flutter pub deps --style=compact` 能确认子包已被解析（容易误判成"依赖没生效"）。
- **修法**：在主包 `platforms` 下补两行，主包版本号不动：
  ```yaml
  flutter:
    plugin:
      platforms:
        ohos:
          default_package: <pkg>_ohos
  ```
  工程内用 `path:` 指向 fork 副本（pub cache 只读，无法原地改主包）。
- **可自动化**：**是** —— `triage_plugins` 断言 **N9**（禁止用候选适配包的 `platforms` 判主包形态）。

### P-02 完全可适配的插件被判成"鸿蒙没有这个能力"

- **现象**：阶段 2 输出 `T3 显式降级`，理由写"未提取到系统 API"。但插件功能很普通（选图、扫码、震动）。
- **复现条件**：联邦插件，主包目录下**没有** `android/` `ios/` 目录，原生代码全在
  `<pkg>_android` / `<pkg>_ios` 子包。surface 提取只扫了主包目录。
- **根因**：把"主包无原生目录"当成了"无原生实现"。联邦架构里主包就是个转发壳，
  原生代码本来就不在它下面。扫空目录 → 零符号 → 零 API → 误判无能力。
- **判别**：读主包 `platforms.<os>.default_package`，拿到子包名后看子包目录是否存在 `android/`。
  存在即说明原生能力在子包，不是 T3。
- **修法**：`resolveNativeDirs()` 对联邦主包返回 `[主包目录, ...子包目录]`，surface 提取按多目录扫描。
- **可自动化**：**是** —— `triage_plugins` 断言 **N10** + `detectFederated()`。

### P-03 编译通过、旧 API 全绿，只有新 API 在运行时炸

- **现象**：某个插件的一批方法全 PASS，另一批全 FAIL，报
  `StateError: Bad state: The XxxAsyncPlatform instance must be set.`
  差异只在"主包那次 minor 升级新增的方法"。同一份代码换一个适配包版本就全绿。
- **复现条件**：适配包 minor 号**落后**主包。主包升 minor 时新增了平台抽象类
  （实例挂在 `XxxPlatform.instance` 上），旧适配包没实现这个新抽象类，于是新 API 的
  静态字段没人赋值。
- **根因**：`platform_interface` 是独立包，主包升 minor 常常伴随抽象类**整体换代**。
  适配包只对旧一代抽象类做 `implements`，新一代的 `instance` 保持为 null。
  这类缺口**编译器完全看不见**：旧抽象类还兼容，新抽象类的引用在运行时才解引用。
- **判别**：比对主包与适配包的 **minor** 号。落后即高危，优先找同号版本，
  而不是无脑取"最新稳定版"（最新稳定版可能比主包还旧）。
- **修法**：换到与主包同 minor 的适配包版本；T0 阶段输出 `adapter-version-gap` 并给出 `nextStep`。
- **可自动化**：**是** —— `triage_plugins` 的 `checkAdapterVersionAlignment()`。

---

## B · 桥接与外设（阶段 3）

### P-04 `Gate3` 全绿，但生成的是空壳桥接

- **现象**：桥接生成器自检 `C1–C9` 全 PASS，gate open，产物里却**没有任何方法分支**。
  装上去每个方法都是 `notImplemented`。
- **复现条件**：插件用 **Pigeon** 生成代码，通道类型是 `BasicMessageChannel`
  （不是 `MethodChannel`），提取器只认 `MethodChannel` 的 `invokeMethod("xxx")` 字面量。
  结果：通道提取到 2 个，方法级映射 0 条。
- **根因**：通道数不为 0 让"提取成功"看起来成立，但通道**名**和方法**名**之间没有映射，
  生成器拿不到该生成什么分支，于是空转并"成功"退出。**这是假通过，不是失败。**
- **判别**：`通道数 > 0 && mappings.length == 0` → 必然是空壳。
  再看通道类型，`BasicMessageChannel` 说明是 Pigeon，属协议层移植而非能力映射。
- **修法**：断言 **C10** 直接拦死（`channelCount === 0 || mappings.length > 0`）。
  Pigeon 插件**不生成桥接**，显式报"需协议层手工移植"，不要假装生成成功。
- **可自动化**：**是** —— `gen_bridge` 断言 **C10**。

### P-05 插件注册了但拿不到 `AbilityContext`

- **现象**：方法能进 `onMethodCall`，但凡是需要上下文的能力（写缓存目录、拉起 picker）
  都失败或抛空引用。
- **复现条件**：ArkTS 侧只 `implements FlutterPlugin, MethodCallHandler`，没 `AbilityAware`。
- **根因**：`AbilityContext` 不由 `FlutterPlugin` 直接提供，要靠 `AbilityAware` 的
  `onAttachedToAbility` 回调注入；不实现就拿不到。
- **判别**：`getUniqueClassName()` 之外，检查 `implements` 列表里有没有 `AbilityAware`，
  以及 `ability` 字段是否在 `onAttachedToAbility` 里赋值。
- **修法**：`implements FlutterPlugin, MethodCallHandler, AbilityAware`，
  在 `onAttachedToAbility` 存 `ability.context`，`onDetachedFromAbility` 置空。
  拿不到上下文时必须返回显式错误码（如 `no_ability_context`），不能静默挂起。
- **可自动化**：部分 —— 可以静态断言 `implements` 含 `AbilityAware`，回调赋值需人工核。

### P-06 `camera.CameraPosition` 不在 `cameraPicker` 命名空间下

- **现象**：ArkTS 编译报
  `Property 'CameraPosition' does not exist on type 'typeof cameraPicker'`。
- **复现条件**：构造 `cameraPicker.PickerProfile` 时写
  `cameraPosition: cameraPicker.CameraPosition.CAMERA_POSITION_BACK`。
- **根因**：枚举属于 `camera` kit，`cameraPicker` 只消费它。
- **判别**：报错"某属性不存在于某命名空间"时，先怀疑是兄弟模块的符号，不是拼写错误。
- **修法**：`import { camera, cameraPicker } from '@kit.CameraKit';` 然后
  `camera.CameraPosition.CAMERA_POSITION_BACK`。
- **可自动化**：**是** —— 编译器本身就是断言。

### P-07 系统安全 picker 不申请任何权限，但结果必须拷进沙箱

- **现象**：照着 Android 的经验往 `module.json5` 里加媒体/相机权限，加完发现没用；
  或者从 picker 拿到的 uri 过一会儿就读不到了。
- **复现条件**：用 `cameraPicker`（拍照）/ `photoAccessHelper`（选图）这类系统安全组件。
- **根因**：这两个是**系统级安全 picker**，跑在独立进程里，用户选择行为本身就是授权，
  宿主侧不需要任何媒体或相机权限——这与 Android 的 `READ_MEDIA_IMAGES` + `CAMERA` 模型完全不同。
  但 picker 返回的 uri 是**临时授权**，宿主进程后续再读会失效。
- **判别**：`module.json5` 里若为此加了权限，属多余；若后续读 uri 失败，
  说明没把结果复制进宿主沙箱。
- **修法**：`module.json5` 不加权限；拿到 uri 后立刻 `fileIo.copyFile` 到
  `context.cacheDir`，把沙箱路径交给 Dart 侧。
- **可自动化**：部分 —— 可断言"用了 picker 就不要有媒体权限"，拷贝行为需人工核。

### P-08 `MediaOptions` 没有 `mediaType` 字段

- **现象**：编译报 `The getter 'mediaType' isn't defined for the type 'MediaOptions'`。
- **复现条件**：想按媒体类型分流，凭直觉写 `options.mediaType`。
- **根因**：`MediaOptions` 只有 `imageOptions` / `allowMultiple` / `limit`，
  媒体类型体现在 `imageOptions` 里。
- **判别**：报"getter 未定义"时去读抽象类定义，不要按 Android/iOS 侧的命名猜。
- **修法**：读 `options.imageOptions.*`。
- **可自动化**：**是** —— 编译器。

  也不抛异常。而模拟器 `getSupportedCameras()` 声明**有**摄像头。
- **复现条件**：鸿蒙模拟器，调用系统相机 picker。
- **根因**：模拟器的相机设备是声明出来的，实际拉不起预览。picker 进程起没起来、
  是用户取消还是设备不可用，三者从返回值上无法区分。
- **判别**：耗时 < 100ms 且返回 null → 高度可疑是设备侧不可用，不是用户操作。
  需要看 picker 进程是否被拉起。
- **修法**：调用前 `getSupportedCameras()` 判空，空则返回显式 `camera_not_available`；
  **此条必须真机复测**，模拟器上不能给出结论。
- **可自动化**：**否** —— 只能在真机上人工确认。

---

## C · 构建与签名（阶段 4a）

### P-09 `flutter build hap` 成功，但产物是 unsigned

- **现象**：构建日志全绿，输出 hap 路径，装机时提示签名不合法。
- **复现条件**：`ohos/build-profile.json5` 里 `signingConfigs: []` 为空。
- **根因**：CLI 构建不强制要求签名配置，缺了就产出 unsigned hap 并**照样报成功**。
- **判别**：看产物文件名是否含 `-signed`；或直接解包查签名块。
- **修法**：填 `signingConfigs`（`deveco-cli` 的自动签名能力可生成），
  并把 `AppScope/app.json5` 的 `bundleName` 改成与签名 profile 绑定的那个。
- **可自动化**：**是** —— `build` 脚本 `C3`（产物已签名）。

### P-10 `bundleName` 与签名 profile 不匹配导致签名失败

- **现象**：签名步骤报错，但证书、profile 文件路径都对。
- **复现条件**：工程沿用脚手架默认 `bundleName`，签名 profile 里绑定的是另一个。
- **根因**：profile 是**按 bundleName 签发**的，两者必须一致。
- **判别**：比对 `app.json5` 的 `bundleName` 与 profile 里的 `bundle-info.bundle-name`。
- **修法**：把 `bundleName` 改成 profile 绑定的值。
- **可自动化**：**是** —— 签名工具自身会报。

---

## D · 日志与验证（阶段 4b）

### P-11 `hilog -T Flutter` 抓不到任何 Dart `print`

- **现象**：真机上用例明明跑了，`hilog -T Flutter` 却一条 `[E2E]` 都没有。
  容易误判成"应用没启动"或"用例没执行"。
- **复现条件**：按引擎 tag 过滤日志。
- **根因**：hilog tag 是 `A0000X/<bundleName>/<component>` 三段式，Dart 侧 `print` 落在
  `A00000/<bundle>/XComFlutterOHOS_Native`，而引擎自身日志落在 `A000FF/<bundle>/Flutter`。
  `-T Flutter` 只匹配第二段，**只能抓到引擎日志，抓不到全部 Dart 输出**。
- **判别**：换 `hilog -x` 全量抓，grep bundleName，能看到就是在这一段。
- **修法**：全量抓取 + 按 `bundleName` 过滤（从 `AppScope/app.json5` 读；注意是 json5，
  用正则取值，不要 `JSON.parse`）。
- **可自动化**：**是** —— `verify_device` 检查 **V6**。

### P-12 `hilog -x` 单次抓取被环形缓冲区挤掉

- **现象**：跑完一批用例再抓日志，只剩最后几十行，前面的用例结果全丢。
- **复现条件**：用例多、日志量大、抓取时机晚。
- **根因**：hilog 是固定大小的环形缓冲区，写满即覆盖。
- **判别**：抓到的首行时间戳明显晚于应用启动时间。
- **修法**：分段累积抓取，或边跑边抓。
- **可自动化**：**是** —— `verify_device` 的分段累积逻辑。

### P-13 日志免疫正则过宽，导致"Gate 假失败"

- **现象**：设备检查里明明一切正常，Gate4 却关闭，报告说检测到崩溃/权限拒绝。
- **复现条件**：免疫正则写成 `freeze/i` 或裸 `201`。
- **根因**：`ArkUIInvisibleFreeze: 0` 是**正常状态行**（0 = 没冻结），`freeze/i` 命中它；
  裸 `201` 会命中进程号、uid 片段。都是把正常输出当异常。
- **判别**：看命中的原始行全文。免疫规则命中的应该是**事件名**和**完整措辞**，
  不是子串。若命中行的数值是 0 / false，几乎必然是规则写宽了。
- **修法**：收窄为 `AppFreeze|APP_FREEZE|APPDFREEZE|THREAD_BLOCK`；
  权限类改成完整措辞匹配，去掉裸数字码。
- **可自动化**：**是** —— `verify_device` 检查 **L5** / **L7**。

### P-14 相机类 API 在模拟器上"秒回 null"，无法区分取消与不可用

- **现象**：`pickImage(source: camera)` 68ms 就返回 `null`，既不像用户取消（太快），
---

## E · 第三方适配包与 SDK 兼容（消费侧审计）

以下四条全部来自第二轮对照测试（fp_compare2，2026-11-08）的实测：
第三方 Pigeon 适配包的缺陷不在编译期暴露，必须靠集合差集审计与负向用例。

### P-15 插件包声明的 har 依赖文件缺失，ohpm 静默回落 registry

- **现象**：本地适配包的 `ohos/oh-package.json5` 写着 `"@ohos/flutter_ohos": "file:./har/flutter.har"`，
  但 `har/` 目录是空的。构建不报"找不到依赖"，而是装上 registry 里的某个版本——
  构建成败取决于那个版本声明了什么 SDK。
- **复现条件**：复制/迁移适配包骨架时漏掉 har 目录（它是生成物，常被排除），随后跑 ohpm install 或 build。
  **fp_compare4 追加（2026-11-09）**：pub.dev 官方发布的 ohos 适配子包同样 3/3 缺失——
  shared_preferences_ohos 声明 `libs/flutter.har`、connectivity_plus_ohos / permission_handler_ohos
  声明 `har/flutter.har`，包内均无此文件。「补 har」是 ohos 接线的标准步骤，不是偶发修复。
- **根因**：ohpm 对解析不到的 file 依赖**不报错**，回落到同名包的远端解析。
  缺失与回落都被静默吞掉，问题被推迟到 hvigor 的 MergeProfile 才以毫不相关的错暴露。
- **判别**：对每个本地 `*_ohos` 包，把 oh-package 里 `file:` 引用解析成绝对路径查存在性。
  另一信号：`oh_modules/.ohpm/` 里出现 `@ohos+flutter_ohos@<hash>` 且版本号与本地 SDK 不符。
- **修法**：把本地 SDK 的 `flutter.har` 放进插件包 `ohos/har/`（gzip tar 格式即可，ohpm 能消费）；
  或改用显式版本号依赖。不要靠"再 build 一次"赌 ohpm 的行为。
- **可自动化**：**是** —— `build` 步骤 **S2b**（安装前检查存在性，缺失即 blocker）。

### P-16 Pigeon 方法在 ArkTS 侧有完整实现，运行时却报 channel-error

- **现象**：Dart 侧 `*.g.dart` 里有方法，ArkTS 侧方法体也写好了，编译通过；
  一调就 `channel-error: Unable to establish connection on channel`。
  其余同文件的方法（如 openFile/openFiles）全部正常——"看起来只差这一个方法"。
- **复现条件**：Pigeon 生成的 `setup()` 里逐通道手写注册，新增方法时实现了 handler
  却**漏了在 setup() 里 `new BasicMessageChannel(...)` 注册**（file_selector_ohos 实测样本：
  getDirectoryPath 在 :150 行有完整实现，setup() 只注册了 openFile/openFiles）。
- **根因**：Pigeon 通道的注册与实现是两段独立代码，注册缺失不影响编译；
  Dart 侧 `BasicMessageChannel.send()` 对无 handler 的通道返回 null，
  Pigeon 生成代码把 null 折算成 channel-error。**"方法实现了"是死代码。**
- **判别**：把 Dart 侧 `*.g.dart` 声明的 `dev.flutter.pigeon.<Class>.<method>` 通道集合，
  与 ArkTS 侧 `new BasicMessageChannel(...)` 构造调用实际注册的集合做差。
  差集非空即本条。注释/日志/普通字符串里提到通道名**不算注册**。
- **修法**：在 `setup()` 补注册，消息解包格式对照 g.dart 的参数顺序与 codec。
  修完用 `audit_ohos_plugins` 复查差集为空。
- **可自动化**：**是** —— `audit_ohos_plugins` 断言 **A1**（正例：差集命中）与
  **A4**（负例：非构造调用处提到通道名不得计为注册）。

### P-17 dispose 之后调用播放方法"成功"，原生资源其实早已释放

- **现象**：`dispose()` 正常完成，随后 `play()` 不抛错、正常返回——
  但原生侧播放器已 release、texture 已注销。调用方完全无法感知资源已释放。
- **复现条件**：ArkTS 侧方法对"从 map 里取不到 textureId"只打日志然后正常 return
  （video_player_ohos 的 `play()` 对 null 只 `Log.e`）。
- **根因**：错误被方法体吞掉，Pigeon reply 正常回成功。官方 Android 在同条件下
  抛 `IllegalStateException`（查不到 playerId 直接 throw），错误会传回 Dart；
  官方 Dart 层 `play()` 没有 disposed 保护，所以平台侧的错误回传是**唯一**防线。
- **判别**：用例模板——dispose 之后立刻调用 play/pause，抛错 = PASS，正常返回 = 假成功。
  静态侧看：方法体里 `videoPlayer == null` 分支是否 `throw` 而不是只 `Log`。
- **修法**：null 分支改抛 `FlutterError`（对齐官方语义），或至少返回约定错误码；
  禁止静默 return。
- **可自动化**：**是** —— 用例模板（见 `verification-protocol.md` 的「dispose 后调用」
  标准负向用例）；静态判别可并入 audit 脚本的后继版本。

### P-18 负向数据源（不存在的 asset/uri）初始化静默挂起，10s 无返回

- **现象**：给播放器/加载器一个不存在的资源，`initialize()` 既不成功也不报错，
  挂到用例超时。正向路径全绿，只有这个负向用例能暴露。
- **复现条件**：资源 fd/uri 在原生侧打开失败时，错误没有沿
  `wrapError` → `reply.reply` 路径回传，Dart 侧的 await 永远等不到结果。
- **根因**：错误处理分支只记日志不回传 reply，调用方 Future 永不完成。
  官方行为是抛 PlatformException。
- **判别**：负向用例挂起即本条（按四态铁律记 FAIL，不是 SKIP——静默挂起按 FAIL 计）。
- **修法**：失败路径必须 `reply.reply(wrapError(error))`，让 Dart 侧能收到 PlatformException。
- **可自动化**：**是** —— 用例模板（见 `verification-protocol.md` 的「负向数据源」
  标准负向用例）。

### P-19 system_grant 权限未写入 module.json5 时 checkAccessToken 返回 denied

- **现象**：插件调用 `checkAccessToken` 查询一个 system_grant 权限（如
  `ohos.permission.GET_BUNDLE_INFO`），尽管该权限无需用户授权，结果仍是 denied——
  因为宿主工程的 `module.json5` 没有把它写进 `requestPermissions`。
- **复现条件**：声明清单里只有 user_grant 权限，或漏写插件运行所需的 system_grant
  权限（GET_BUNDLE_INFO / GET_NETWORK_INFO / INTERNET 等）。
- **根因**：system_grant 的语义是「声明即授予」，声明是授予的**前置条件**，
  不是「不声明也默认有」。
- **判别**：`checkAccessToken` 返回 denied 且 module.json5 找不到该权限名 → 本条；
  声明后同一代码返回 granted → 确认。
- **修法**：把插件运行所需的全部权限（user_grant + system_grant）写入宿主
  `module.json5` 的 `requestPermissions`；user_grant 模拟器上再用 `atm perm -g` 预授权。
- **可自动化**：**是** —— 扫工程声明的权限清单 + 从插件 ArkTS 源提取
  `checkAccessToken`/`requestPermissionsFromUser`/受限 API 引用做差集（待实现判据）。

### P-20 插件 async onMethodCall 内抛错（如权限缺失 201）→ 静默挂起

- **现象**：MethodChannel 调用 10s 无返回（Dart Future 永不完成），hilog 无异常。
  fp_compare4 实测：connectivity 的 `checkConnectivity` 与事件流订阅同时静默——
  宿主未声明 `ohos.permission.GET_NETWORK_INFO` 时，`getNetCapabilitiesSync`
  抛 201，而 ArkTS 侧 `async onMethodCall` 内无 try/catch、rejection 无人处理；
  EventChannel 的 `register((err, data) => {})` 把同一错误吞进空回调。
- **复现条件**：手写 ArkTS 插件用 `async onMethodCall` + `await` 受限 API，
  且宿主缺对应权限声明（connection 系 API 需 GET_NETWORK_INFO，SDK `.d.ts`
  逐 API 标注 `@permission`）。
- **根因**：P-18 的变体形态。区别在于触发面更广：不是资源不存在，而是**任何**
  在 async 方法体内抛出的运行时错误（权限、参数、服务未就绪）都走同一条
  「rejection 无人处理 → 挂起」路径；事件通道侧则叠加「register 错误被空回调吞掉」。
- **判别**：挂起 + 该插件 `onMethodCall` 是 async 函数 + 方法体内有 await 受限 API
  → 先查宿主权限声明（P-19），声明补齐后仍挂起才是插件逻辑缺陷。
  两步判别避免把宿主配置错误误报成插件缺陷。
- **修法**：宿主侧补权限声明（根因消除）；插件侧防御性写法——`async onMethodCall`
  整体 try/catch 并 `result.error(...)`，EventChannel 的 register 回调不得为空体。
- **可自动化**：**是** —— 静态检测「async onMethodCall 无 try/catch」+
  「受限 API 清单 vs 宿主权限声明差集」（可并入 audit 脚本后继版本）。

### P-21 插件发现用命名后缀白名单 → 整包漏检

- **现象**：工程同时装了 `url_launcher_ohos`、`path_provider_harmonyos`、
  `shared_preferences_harmonyos` 三个 Pigeon 适配包，审计脚本与构建预检只报
  "检查了 1 个插件 har 依赖"；另两个包的通道差集、har 存在性判据全部被跳过。
- **复现条件**：适配包名不以 `_ohos` 结尾（pub.dev 上存在 `_harmonyos` 系列、
  独立包、以及完全不带后缀的实现），而工具用 `name.endsWith('_ohos')` 做发现。
- **根因**：把「命名约定」当成了「结构事实」。权威判据是 pubspec 的
  `flutter.plugin.platforms.ohos` 声明——与包名无关，且自动排除 platforms 里
  只有 android/ios 的联邦主包。
- **判别**：`resolveLocalOhosPackages` 输出数 vs `package_config` 里声明了
  `platforms.ohos` 的包数，不等即漏检；S2b 日志的"检查了 N 个插件 har 依赖"
  中 N 应与工程内 ohos 插件数一致。
- **修法**：按 pubspec 块解析（只在 plugin→platforms 块内认 `ohos:` 键），
  `_ohos|_harmonyos` 后缀仅作 pubspec 缺失时的兜底。
- **可自动化**：**已实现** —— `audit_ohos_plugins.mjs` A7/A8/A9（含主包、
  dependencies 同名键两处负向用例）；fp_compare5 实测 S2b 覆盖数 1 → 3。

### P-22 静态通道差集对插值 / 动态注册不适用（误报 dead-code）

- **现象**：`shared_preferences_harmonyos` 的 9 个正常注册先被判 orphan；
  补上插值解析后又变成 15 个 async 通道被判 dead-code；而 21 条运行时用例全绿。
- **复现条件**：Pigeon v24 生成代码把通道名写成
  `'dev.flutter.pigeon.Api.foo$pigeonVar_messageChannelSuffix'`；或 ArkTS 侧
  `new BasicMessageChannel(m, channelName, codec)` 用变量注册（该包 15 处）。
- **根因**：差集法的前提是「两侧通道名都是静态字面量」。插值后缀让 Dart 侧
  提取为 0，动态变量让 ArkTS 侧提取不到；此时 missing/orphan 只是提取失败，
  不是接线缺陷。
- **判别**：Dart 侧提取 0 条，或 ArkTS 侧存在非字面量注册 → 静态差集不可信，
  必须标 inconclusive 交人工，不得报 dead-code / orphan / clean。
- **修法**：Dart 字面量按 `$` 前的基础名归集；新增动态注册计数；
  `classifyAuditVerdict` 在 `dartCount=0` 或「有 missing 且 dynamicCount>0」时
  判 inconclusive。
- **可自动化**：**已实现** —— A10/A11/A12/A13（含"无动态注册仍判 dead-code"
  的回归负向用例）；fp_compare5 实测 3 包 → 2 clean + 1 inconclusive，零误报。

### P-23 日志免疫检查把负向用例的预期异常判成致命

- **现象**：13 条用例全 PASS、V9 解析 13/13，但 V6 报「1 条致命模式命中：
  MissingPluginException —— 即使 UI 正常也判失败」，Gate4 被误关。
- **复现条件**：E2E 用例故意调用不存在的通道方法，验证错误路径不挂起；
  用例把捕获到的异常名写进 `[E2E]` 行的 detail 供人复核，而 V6 全量扫 hilog
  时按 bundleName 过滤会把这行一起收进来。
- **根因**：V6 的职责是捕获**运行时未处理异常**；`[E2E]` 行是结构化用例结果，
  四态判定归 V9。两条通道对同一段文本重复判定，且 V6 没有上下文概念。
- **判别**：命中行的上下文里若含 `[E2E]` 且该 id 在 V9 里是 PASS，即为假阳性；
  若异常来自非 E2E 的引擎/Dart 日志行，则是真缺陷。
- **修法**：`filterImmuneLogLines` 在 bundleName 过滤后剔除所有 `[E2E]` 行；
  V6 只扫真实运行时日志。绝不靠放宽 L1 正则来"修"——那会漏掉真实未注册插件。
- **可自动化**：**已实现** —— `verify_device.mjs` 自检 S6（E2E 行必须剔除）、
  S7（负向：真实异常仍保留、其它应用仍排除）；fp_compare6 重跑 V6 pass。

### P-24 EventChannel 静默挂起被误标成 UNSUPPORTED

- **现象**：`sensors_plus_ohos` 三个流 listen 后 3s 内既无事件也无 error；初版用例
  抛一个 Dart 本地的 `UnsupportedError` 记成 `UNSUPPORTED`，会把缺陷藏进"设备不支持"。
  同一插件的 `magnetometerEventStream` 却实测拿到真实事件
  `MagnetometerEvent(0.0625, 0.0625, 0.0625)` —— 平台并非整体没有传感器能力。
- **复现条件**：`StreamHandler.onListen` 只做 `sensor.on(sensorId, callback, ...)`，
  既无 try/catch 也无 `events.error(...)`；平台缺失部分 sensorId 时该调用静默失败。
- **根因**：把「用例侧超时」当成了「平台侧显式声明」。`UNSUPPORTED` 要求能力缺失
  **且**由平台通过通道显式回传；Dart 侧自己抛的异常不构成平台证据。
- **判别**：先做交叉验证——同插件其它同族通道是否有数据；有数据即证明不是平台整体
  无能力。再看 listen 后有没有 error 回传：都没有就是静默挂起，按 `SILENT-HANG`/FAIL 记。
- **修法**：用例超时抛 `SilentHangError` 判 FAIL；V9 增加 `findAmbiguousUnsupported`
  校验 `UNSUPPORTED` 标签是否自带 `reason=` 约定码或 `PlatformException(<不支持码>)`。
- **可自动化**：**已实现** —— `verify_device.mjs` 自检 S8（超时型必须判疑似伪装）、
  S9（有 reason 码/平台错误码/显式声明不误报）；V9 把疑似项写进
  `features.json.ambiguousUnsupported` 并拉红。fp_compare7 三条如实记 FAIL。

### P-25 Pigeon 的 Dart 声明在平台接口包，实现包被判 not-pigeon（漏检）

- **现象**：`wakelock_plus_ohos` 的 `WakelockApi.ets` 是 Pigeon 生成物
  （`Generated class from Pigeon` + `wrapError` + 变量通道名注册），审计却判
  `not-pigeon`，`pigeonAudited=0`，整包逃过差集检查。
- **复现条件**：federated 插件把 `messages.g.dart` 放在 `*_platform_interface` 包，
  实现包 `lib/` 只有一个 0 字节入口；ArkTS 侧又用动态变量注册，静态通道名提取为 0。
- **根因**：`auditPluginDir` 只扫实现包 `lib/*.g.dart`；当 `dartCount=0`、
  `arktsCount=0` 时旧分类器直接判 `not-pigeon`，完全没看 ArkTS 侧的生成物特征。
- **判别**：ArkTS 侧出现 `Generated class from Pigeon` / `wrapError(` /
  `FlutterError` + `BasicMessageChannel`，或 `dynamicCount>0`，即应怀疑声明跨包。
- **修法**：新增 `isPigeonGeneratedArkts`；`classifyAuditVerdict` 增加第 5 参数，
  这类组合判 `inconclusive` 并在 `evidence.note` 指向跨包核对，
  绝不判 `not-pigeon` / `clean`（后者等于静默放过）。
- **可自动化**：**已实现** —— A14（跨包 + 动态注册 → inconclusive）、
  A15（负向：纯 MethodChannel/EventChannel 仍判 not-pigeon）；fp_compare7 实测
  4 包 → 3 not-pigeon + 1 inconclusive，零死代码/孤儿误报。

### P-26 裁剪平台实现依赖时未同步清理 `default_package` 悬空引用

- **现象**：`screen_brightness` 主包裁掉 android/ios/macos/windows 四个实现依赖后，
  `pub get` 与 `analyze` 各连发 4 条（共 8 条）
  "references screen_brightness_android:android as the default plugin,
  but the package does not exist" 警告。
- **复现条件**：app-facing 主包用
  `flutter.plugin.platforms.<p>.default_package: <impl_pkg>` 指向被裁剪的实现包。
- **根因**：只改了 `dependencies:` 段，没改 `flutter:` 的 plugin 段——
  两段是同一份联邦接线契约，改一半必然留下悬空引用。
- **判别**：`pub get` 输出里被删的每个包名各出现 2 条 default plugin 警告。
- **修法**：裁剪依赖时同步删除 `platforms` 下 `default_package` 指向已删包的整块，
  保留 `ohos`；再跑一次 `pub get` / `analyze` 确认警告归零。
- **可自动化**：**已在脚手架实现**（`strip_default_packages`，按已删包名反查块）；
  重建 fp_compare7 后 8 条警告归零、`analyze` 仍 `No issues found`。
  判据以此入库，工程侧归一化算子待并入 `patch_ohos`。

### P-27 `oh-package.json5` 未声明 har 依赖却 import `@ohos/flutter_ohos`（P-15 边界）

- **现象**：`screen_brightness_ohos` 的 `oh-package.json5` 是 `dependencies: {}`，
  但 ArkTS 明确 `import { ... } from "@ohos/flutter_ohos"`；S2b 只报
  "检查了 2 个插件 har 依赖"，第三个插件不在检查集内，构建却成功了。
- **复现条件**：实现包不自带 har，靠工程级 `oh_modules` 透传解析到引擎模块。
- **根因**：S2b 的判据是「声明了 `file:*.har` 就必须存在」；
  根本没声明的包既不会命中缺失检查，也不会进入候选集，形成盲区。
- **判别**：扫 ArkTS 的 `from '@ohos/flutter_ohos'` 与 `oh-package` 的依赖声明做差；
  有 import 无声明 = 隐式依赖，本次编译通过属于侥幸。
- **修法**：S2b 收集隐式依赖并给 `⚠` note（**不拉闸门**——它确实能编译，
  伪报阻断是另一类误报），把"侥幸"显式写进构建证据；换工程结构/独立发布时
  应补齐依赖声明。
- **可自动化**：**已实现** —— `build.mjs` 的 `findImplicitFlutterOhosDeps` + 自检 B12；
  fp_compare7 的 S2b 输出点名 `screen_brightness_ohos`。

### P-28 接线时按目录名裁 `test/`，误删 `lib/test/` 下的生产源码

- **现象**：fp_compare8 首次构建 S4 失败，报
  `Error when reading 'lib/test/test_flutter_secure_storage_platform.dart': No such file or directory`
  与 `Method not found: 'TestFlutterSecureStoragePlatform'`。
- **复现条件**：vendor 脚本用 `ignore_patterns('test')` 全局跳过所有同名目录；
  而该包把被 `lib` 主入口 import 的平台测试替身类放在 `lib/test/` 下——
  目录名像测试，实际是**编译期必需的生产源码**。
- **根因**：把「目录名」当成了「文件用途」。`test/` 在包根才是单元测试目录；
  `lib/test/` 属于 Dart 包公开源码树，删了必然破坏 `import` / `part` 图。
- **判别**：`dart analyze` 通过但 `flutter build` 的 S4 报找不到相对 import 目标；
  或直接扫 `lib/**/*.dart` 的相对 `import|export|part` 目标是否存在。
- **修法**：裁剪规则限定**包根层级**（自定义 ignore 函数只在 `src == 包根` 时生效），
  `lib/` 下任何目录原样保留；构建前预检再把相对引用目标核对一遍。
- **可自动化**：**已实现** —— `build.mjs` S2b 新增
  `findMissingRelativeDartImports`（扫本地 ohos 包 lib，缺失即拦在 S4 之前），
  自检 B13 用本例构造正向/负向；fp_compare8 修复后 S1–S7 全绿。

### P-29 `readAll` 用 `split('_')[1]` 反解带前缀键，业务 key 含分隔符时被截断

- **现象**：写入 `e2e_r8_k2` 后 `containsKey=true`、`read` 正常，但
  `readAll.keys=[e2e]` —— 键名被截断，用例 FS-02 判 FAIL。
- **复现条件**：插件给存储键加前缀
  （`ELEMENT_PREFERENCES_KEY_PREFIX + '_' + key`），
  `readAll` 却用 `rawKey.split('_')[1]` 还原；业务 key 里再含 `_` 就只取第一段。
- **根因**：前缀是**拼接**进去的，还原却用了**按分隔符切片取固定下标**；
  两者不是互逆运算。而 `read`/`containsKey`/`delete` 都用完整前缀键，
  所以只有 `readAll` 破坏键名契约——单测只覆盖单条读会完全漏掉。
- **判别**：写一条**含分隔符**的 key，断言 `readAll()` 返回的键集合
  与写入键**逐字相等**；不要只用 `all.isNotEmpty` 或 `all.length`。
- **修法**：还原用 `rawKey.substring(prefix.length + 1)`，或
  `rawKey.split('_').slice(1).join('_')`；绝不用固定下标。
- **可自动化**：**用例模板已内化**（fp_compare8 FS-02；见
  `verification-protocol.md` 第 11 节模板 C）。原生侧修法属工程侧 fork patch，
  按「只做技能侧」的既有边界不执行。

### P-30 联邦插件「通道名对齐」不等于「方法契约对齐」（配套版本错配）

- **现象**：`app_links_ohos 0.2.0` 的 README 声明配套 `app_links: ^6.4.0`，
  同包 example 却写 `3.4.5`。3.4.5 发 `getInitialAppLink` / `getLatestAppLink`，
  6.4.0 与 ArkTS 都发/认 `getInitialLink` / `getLatestLink`；
  两个版本的**通道名完全相同**（`com.llfbandit.app_links/messages`）。
- **复现条件**：主包大版本改了 method 名但没改 channel 名；
  适配包文档与 example 给出的配套版本不一致，接线者随手取了 example 的值。
- **根因**：把传输层地址（通道名）当成了接口契约（方法名）。
  按通道名做差集的审计（P-22 那条链）对这类错配**天然免疫**，看不出任何异常；
  只有运行时调用高层 API 才会整片 `MissingPluginException`。
- **判别**：接线前从 Dart 侧抽 `invokeMethod('<name>')` 字面量，
  与 ArkTS `onMethodCall` 的 `case '<name>'` 做差；不等即错配。
  README 与 example 版本不一致时，以 ArkTS 的 case 为准反查主包版本。
- **修法**：接线前锁定配套版本并记录版本来源；
  加一条「旧版方法名负向对照」用例（fp_compare8 AL-04），
  显式验证错误路径是 `notImplemented` 而不是静默接受。
- **可自动化**：**部分实现** —— AL-04 负向对照用例 + 判据入库；
  「Dart method 字面量 vs ArkTS case」静态差集工具待实现（列入待验证清单）。

### P-31 未知方法被塞进「业务失败返回值」，通道层看起来是成功 reply

- **现象**：fp_compare9 SG-04 直接对 `com.fluttercandies/saver_gallery` 调
  `e2eUnknownMethod`，既没有 `MissingPluginException` 也没有 `PlatformException`，
  而是收到 `{isSuccess: false, errorMessage: 'Method is false', ...}` ——
  MethodChannel 层面是**一次成功 reply**。同工程 `advertising_id_flutter` 的
  AI-05 调未知方法则得到 `notImplemented / MissingPluginException`。
- **复现条件**：`saver_gallery 5.1.0` 的 `SaverGalleryPlugin.ets` 的
  `onMethodCall` 用 `switch`，`default:` 分支写
  `return result.success(SaveResultModel.toHashMap(false, 'Method is false'));`。
- **根因**：把「协议层错误」降级成「业务层结果」。调用方无法区分
  「方法不存在」「方法执行了但业务失败」；联邦插件换版本时旧方法名会被静默吞掉
  （与 P-30 的错配叠加会让排查方向完全跑偏）。
- **判别**：负向用例直接 `invokeMethod('__e2e_unknown__')`，
  期望 `MissingPluginException` / `result.notImplemented()`；
  若返回了一个 Map/Map-like 的「失败对象」，即判契约伪装。
- **修法**：`default: return result.notImplemented();`；业务失败只在已知 case 内用
  结果对象表达，并保留显式错误码。
- **可自动化**：**已实现** —— `build.mjs` S2b 的
  `findUnsafeMethodChannelHandlers`（`unknown-method-masked`，自检 B14/B15），
  构建前给 `⚠` note；E2E 负向用例 SG-04 实测命中，AI-05 作为正面对照。

### P-32 `await` 交互式系统授权弹窗却无兜底：无人值守静默挂起 + 弹窗叠加

- **现象**：run1 的 SG-01/SG-02 各在 15s 超时判 `HANG`；
  `uitest dumpLayout` 看到前台**叠着两个**
  「允许『fp_compare』保存 1 张图片？／禁止／允许」系统弹窗。
  点击放行后 SG-01 立刻在 1171ms 返回 `isSuccess=true` 与真实 `savedUri`。
- **复现条件**：`save()` 里
  `await phAccessHelper.showAssetsCreationDialog(srcFileUris, configs)`，
  `onMethodCall` 是 `async` 且整条链路没有 `result.error` / 超时 / 取消 / 去重；
  连续两次 save 就叠出两个弹窗。SG-05 走 `saveFileToGallery` 的
  `fs.accessSync` 前置拒绝（不进弹窗）1ms 内显式返回，证明通道与回复链是好的。
- **根因**：把**需要用户交互**的系统 API 放在 MethodChannel 的 `await` 链里，
  由用户是否点击决定 Future 是否 settle。`try/catch` 不算兜底 ——
  等待用户交互本身不抛异常；`save()` 的 catch 只兜住了后续文件拷贝错误。
- **判别**：① 静态扫 `showAssetsCreationDialog` / `requestPermissionsFromUser`
  是否出现在 `onMethodCall` 链路且无回复兜底；② E2E 必须设超时；
  ③ 超时后用 `dumpLayout` 确认是不是弹窗等待，别急着判「通道静默死亡」；
  ④ 补自动化放行再复测（见 verification-protocol 第 12 节两步归因）。
- **修法**：授权前置到 Ability 生命周期、对并发请求去重、
  给 `Promise.race` 超时并在超时/取消时 `result.error('CANCELLED', ...)`；
  至少不能让两次调用叠两个弹窗。原生侧修法属工程侧 fork patch，
  按「只做技能侧」的既有边界不执行。
- **可自动化**：**已实现** —— `build.mjs` S2b
  （`interactive-await-no-fallback`，自检 B14/B15）；用例 SG-01/SG-05 对照 +
  自动放行点击器模板已入协议。

### P-33 E2E 用例把 `Future` 直接插进 detail：PASS 是假的

- **现象**：fp_compare9 run1 的 UL-04 打印
  `platformDefault=Instance of 'Future<bool>' ...` 并判 PASS ——
  `supportsMode()` / `supportsCloseForMode()` 返回 `Future<bool>`，用例没 `await`，
  三个 API 一次都没跑完，什么也没断言，覆盖矩阵却显示绿灯。
- **复现条件**：用例里 `final a = p.supportsMode(...)`（未 await）→
  `return '... $a ...'`；`flutter analyze` 不会报错，字符串插值任何对象都合法。
- **根因**：「用例执行没抛异常」被当成了「被测 API 行为正确」。
  这类假成功比插件缺陷更危险：**判据本身失效**，后续所有绿灯都不可信。
- **判别**：V9 扫 PASS 行 detail 里的 `Instance of '...'`、`Closure:`、
  `需人工确认`、`TODO` 等未求值/未断言信号；命中即拉红。
  用例侧一律 `await` 后装进 `dynamic` 再做运行期类型断言。
- **修法**：UL-04 改为 `final dynamic a = await ...; if (a is! bool) throw ...`，
  run2 得到 `platformDefault=true inAppWebView=true closeForInApp=true（均已 await）`。
- **可自动化**：**已实现** —— `verify_device.mjs` 的
  `findSuspectPassDetails` + V9 `suspectPass` 字段，自检 S10/S11；
  run2 `features.json` 的 `suspectPass=[]` 证明修正后无误报。

### P-34 原生只判 `bytes == null` 不判 `length == 0`：空字节被写进图库

- **现象**：run2（授权弹窗已自动放行）SG-02 用 `Uint8List(0)` 保存 PNG，
  返回 `isSuccess=true` —— 0 字节载荷被当作合法图片存进媒体库，判 FAIL。
- **复现条件**：`saveImageToGallery(bytes, ...)` 的守卫是
  `if (bytes == null || quality == null)`；`saveCacheDir` 在 `quality == 100`
  时直接 `fs.write(fd, bytes.buffer)` 后返回路径，跳过 `imageSource` 解码，
  于是空载荷一路走到 `showAssetsCreationDialog` → 拷贝 → 成功。
- **根因**：**输入校验与授权动作顺序反了**。授权弹窗是给合法载荷用的；
  插件先弹窗、后（其实根本没）校验载荷长度，导致非法输入也能消耗一次用户授权，
  还留下垃圾文件。run1 因为弹窗无人点击把这条缺陷**遮住**了 ——
  只有 P-32 的两步归因放行以后，它才暴露。
- **判别**：负向用例必须给 `Uint8List(0)` 且断言 `isSuccess == false`；
  同时安排一条「不进弹窗」的对照（SG-05）确认通道活着。
  只测「有效载荷能保存」会完全漏掉。
- **修法**：守卫补 `bytes.length === 0`，并把所有输入校验前移到
  任何交互式授权调用之前。原生侧修法属工程侧 fork patch，按边界不执行。
- **可自动化**：用例模板已内化（verification-protocol 第 12 节模板 E）；
  静态「校验在授权之前」判据待实现（列入待验证清单）。

### P-35 裁剪 `default_package` 把 `platforms:` 清成空映射，`pub get` 直接致命

- **现象**：fp_compare9 首次 init 后 `pub get` 报
  `Invalid plugin specification url_launcher. Invalid "platforms" specification.`
- **复现条件**：接线脚本先删掉主包 `url_launcher 6.3.2` 的
  `url_launcher_android/_ios/_linux/_macos/_web/_windows` 六个实现依赖，
  再同步清理 `flutter.plugin.platforms` 下指向它们的六个 `default_package` 块；
  而该主包**自身没有 `ohos:` 块**，清理后 `platforms:` 变成空映射。
- **根因**：悬空 `default_package` 只是 warning，空 `platforms:` 是 fatal。
  「清理干净」在这一步反而是致命操作 —— 工具把两个严重级别不同的问题
  当成同一类处理了。
- **判别**：清理后检查 `platforms:` 下是否**至少还剩一个平台声明**；
  没有就整体回退，宁留 warning 不留空映射。
- **修法**：`strip_default_packages()` 增加 `_platforms_has_entries()` 回退；
  本轮 init 输出 `stripped_default_packages: []`（回退生效），
  `pub get` / `analyze` / S1–S7 全绿，只保留 6 条悬空警告。
- **可自动化**：本机脚手架已实现（不入库）；判据入库，
  候选静态检查列入待验证清单。

### P-36 宿主没声明 `user_grant` 权限时，OAID 恒 null —— 绿灯但没测到能力

- **现象**：run1（宿主 `module.json5` 未声明
  `ohos.permission.APP_TRACKING_CONSENT`）AI-01/AI-02 都返回 `null`、
  `limitAdTrackingEnabled=true`、`authorizationStatus=denied`，全部 PASS 且零挂起；
  run2 补声明 + `atm perm -g` 预授权后，AI-01 拿到真实 OAID
  `1a3d8c1a-…`、状态变 `authorized`、限制变 `false`。
- **复现条件**：`FlutterAdvertisingIdPlugin.ets` 用
  `checkAccessToken` 判权限，未授权时 `requestPermissionsFromUser`
  不弹窗直接拒绝；Dart 文档明确「HarmonyOS 缺权限返回 null」。
- **根因**：这是 P-19 的延伸 —— 权限没声明时**契约内路径**工作得好好的，
  绿得毫无破绽，但「授权通过」分支一次都没跑到。
  把「返回 null 符合文档」当成「插件已验证」是覆盖度误判。
- **判别**：写一条**跨 API 一致性**用例（AI-06）：
  `id == null` 与 `authorized && limited == false` 不能同时成立；
  接线时先用 `bm dump -n` 取 tokenId 预授权，再跑能力测试；
  若结果恒为文档里的「权限缺失值」，必须回头补声明重跑。
- **修法**：测试工程的 `module.json5` 声明 `APP_TRACKING_CONSENT`
  并配 `reason` / `usedScene` 字符串资源；`atm perm -g -i <tokenId> -p ...`。
- **可自动化**：AI-06 一致性用例已内化；「权限声明前置检查」列入待验证清单。

### P-37 NEVER 护栏在运行期抛异常，把「拦住一个错误结论」变成「整轮判型 0 产出」

- **现象**：对 3 个真实基准项目跑 `triage_plugins.mjs`，全部 `rc=3`、
  `triage.json` 0 字节；错误信息是 `[N10] 禁止因联邦插件主包自身没有原生代码就判 T3`。
  `l2_pikapika` 有 25 个依赖、`l3_localsend` 有 66 个，结果一个都没留下。
- **复现条件**：工程里存在联邦主包（原生面在 `default_package` 子包），
  而 `resolveNativeDirs` / `extractSurface` 没定位到子包原生面；
  此时 `fed.isHub && surface.nativeCalls.length === 0` 命中 N10，
  `assertNever()` 直接抛异常，外层没有 per-package 兜底。
- **根因**：NEVER 断言的正确用途是「禁止某种推理」，不是「终止整个进程」。
  9 轮自造对照工程的插件都手工 vendor 过、原生面齐备，从没触发过；
  真实项目一上来就触发，等于把护栏变成了单点炸弹。
- **判别**：看 `runtimeErrors` / `degraded` 字段。单包不该影响其余包，
  `summary.total` 必须等于依赖数；`Gate2` 可以因未判定项关闭，但不能没有产物。
- **修法**：新增 `classifyNeverEvidence()`（运行期只**判定**是否违规，不抛），
  命中 N10 时返回 `hubSurfaceUnresolvedResult()`（`T2? / unresolved:true`）；
  `mainFn` 对每包加 try/catch，异常走 `degradePackageFailure()`。
  自检仍直接调 `assertNever` 验证「违反即抛」，护栏本身没被削弱。
  修复后三个项目分别产出 34 / 25 / 66 条判型，`runtimeErrors=0`。
- **可自动化**：已内化为 triage 的 `degraded` / `runtimeErrors` 输出与 4 条自检。

### P-38 文档写了命令，脚本根本没实现这个参数

- **现象**：`benchmarks/README.md` 写
  `benchmark_audit.mjs --yaml ... --snapshot` 可冻结快照，
  但脚本当时只有 `--yaml / --project / --remote / --self-test`，源码里连
  `snapshot` 关键字都没有；同一份 README 还写了
  `eval_report.mjs --results <目录>`，而该脚本只支持 `--dir / --project`。
- **根因**：与上一轮「`AGENTS.md` 引用不存在的 delivery-checklist.md」同类 ——
  清单/文档承诺了交付，实现没跟上。子智能体会照着文档去调，静默拿到
  「参数不存在」而不是「功能没做」。
- **判别**：交叉引用检查只查**文件路径**，查不到 CLI 参数。
  必须逐个核对文档里的 `--xxx` 与脚本 `parseArgs()` 分支。
- **修法**：补实 `--snapshot`（文件级 sha1 + 排序清单 sha256、commit 一致性校验、
  `coverage` 显式报 `frozen/candidates/complete`）；README 把 `--results` 改回
  逐目录 `--dir` 并注明「批量汇总由调用方做，脚本不假装有批处理模式」。
- **可自动化**：`benchmark_audit` 自检 F1–F13；`delivery-checklist` 的悬空路径检查
  仍只管文件，CLI 参数核对列入待验证清单。

### P-39 清单的 `loc` 是总行数，`locMethod` 却写的是代码行数 —— 唯一 measured 值无法复算

- **现象**：冻结 `l2_pikapika` 快照时按 `locMethod.definition`（排除空行与 `//` 注释）
  数出 28568 行，而清单标 `measured` 的值是 31635；实测 `totalLines=31858`，
  与 31635 只差 0.7%。
- **根因**：清单里的 loc 一直是 **totalLines** 口径，
  `estimatedBy` 的校准系数 29.56 字节/行也是用 31635 反推的；
  唯独 `definition` 文案写成了 codeLines。两个口径差约 10%，
  谁都没发现，因为此前 9/10 的 loc 是估算值、根本没被复算过。
- **判别**：snapshot 同时记 `totalLines` / `codeLines` / `loc`，
  并写明各自定义；`loc` 对齐清单口径，另一个数单独留证，不擅自改任何一个。
  本轮三个项目实测：`l1_ollama` 9966/7854（估算 13717，偏差 -27%）、
  `l2_pikapika` 31858/28568（估算 31635）、`l3_localsend` 见报告（估算 155163）。
- **修法**：`locMethod.definition` 改为总行数口径并加 `codeLinesNote`；
  估算系数重校准列入 `openQuestions Q4`，本轮不动其余 9 个 estimated 值，
  避免连锁改动把未实测的数字也「看起来变准了」。
- **可自动化**：`benchmark_audit` 自检 F13 锁死两个口径都能取到。

### P-40 pub workspace 工程：`subdir` 不只是路径前缀，还决定 `pub get` 在哪跑

- **现象**：`l3_localsend` 仓库根 `pubspec.yaml` 只有
  `name: _localsend_workspace` + `workspace: [app, packages/...]`，
  `app/pubspec.yaml` 里是 `resolution: workspace`。
  清单只标了 `subdir: app`，脚本此前完全没用这个字段。
- **根因**：把「代码在子目录」当成纯路径问题。实际上
  `flutter pub get` 要在 workspace 根解析，行数/依赖审计要落在 `app/`，
  指纹则要覆盖整个仓库 —— 三个作用域并不相同。
- **判别**：`createSnapshot` 的 `projectRoot` 记录相对工程根，
  `fingerprintRoot` 固定为仓库根；`measurement.auditedRoot` 写 `subdir`。
- **修法**：`resolveProjectRoot(root, subdir)` 定位审计根，
  拒绝 `..` 与绝对路径（清单是数据，不能越界读宿主机）；
  subdir 指向的目录不存在直接报错，不 silently 退化成 0 行。
- **可自动化**：自检 F11/F12；`--snapshot` 实跑 `projectRoot=app`、
  940 个文件指纹、`loc` 来自 `app/` 而非仓库根。

### P-41 precheck 必须区分「环境阻塞」与「能力不通过」

- **现象**：4 个候选跑 `flutter pub get`，3 个 `rc=69`：
  `l1_ollama` 与 `l3_localsend` 的 git 依赖克隆报
  `CONNECT tunnel failed, response 502`（`git ls-remote` 复测稳定 502），
  `l2_folio` 的 `git://github.com/...` 报连接超时；只有 `l2_pikapika` `rc=0`。
- **根因**：代理对 `github.com` 的 git 智能 HTTP 端点稳定封禁，
  但 `api.github.com` / `codeload.github.com` 可达。
  这是**环境**问题，不是项目与鸿蒙适配能力的问题；
  混在一起记成「precheck 失败」会把编译成功率无端拉低且无法归因。
- **判别**：`precheck.json` 里分 `status` 与 `blockerKind`
  （`environment-git-unreachable` / `sdk-incompatible` / `pass`），
  「构建 Android/iOS 基线」本机无工具链，显式 `not-run`，不拿 pub get 冒充。
- **修法**：本轮不绕过代理、不改上游 pubspec（那会产生「人工修复」并污染基线）。
  三个项目停留在判型阶段，如实记录；`l2_folio` 作为已下载备选。
- **可自动化**：判据入 verification-protocol 第 13 节；
  git 依赖可达性预检脚本待实现。

### P-42 `patch_ohos` Gate3 说「har 为空正常」，`build.mjs` S2 却把 har 当硬前置

- **现象**：真实项目 `l2_pikapika` 走 `flutter create . --platforms ohos` 后，
  `ohos/har/` 为空、`ohos/entry/oh-package.json5` 的 `dependencies` 也是 `{}`；
  Gate3 返回 `open=true` 且 note 写「har 是阶段 4 的产物，此时为空是正常的」，
  紧接着全链构建在 **S2** 失败：`既没有 ohos/har/*.har，也没有 ohpm 解析出的模块目录`。
- **根因**：9 轮自造对照工程都由外部脚手架预先把 `flutter.har` 放进
  `ohos/har/`，把工具链自身的缺口盖住了；接线脚本只**校验**不**归集**，
  两个脚本对「谁负责 har」各说各话。
- **判别**：`scaffold-report.json` 的 `harCollectionStep.action` 必须是
  `copied` / `already-present`；出现 `unresolved` 时 Gate3 必须关闭。
- **修法**：`patch_ohos.mjs --write` 从 SDK
  `bin/cache/artifacts/engine/ohos-arm64-release/flutter.har` 归集到
  `ohos/har/flutter.har`（release/debug/profile 目录随模式切换），
  Gate3 文案改为「S2 硬前置」，找不到 har 时加入 `hardFailures`。
  重跑后 `action=copied`、`harCheck.open=true`。
- **可自动化**：自检 P14–P16；`--write` 实跑已验证。

### P-43 只看 `environment.sdk` 文本判 precheck，会得出与实跑相反的结论

- **现象**：`l2_pikapika` 的 `environment.sdk` 是 `">=2.12.0 <3.0.0"`，
  本机 Dart 3.13.4 明显不在区间内，但 `flutter pub get` 实测 `rc=0`、
  输出 `Resolving dependencies... / Downloading packages...`。
- **根因**：pub 对根应用包的 SDK 上界处理与文本直觉不一致
  （本轮不猜测内部机制）；任何「按约束文本预判准入」的逻辑都会误杀。
- **判别**：precheck 只认 `flutter pub get` 的真实退出码与输出，
  约束文本仅作为归因参考字段记录，不参与放行判定。
- **修法**：`precheck.json` 同时记 `pubspec.sdk` 与 `pubGet.returncode`；
  两者矛盾时不改写任何一方，在报告里标注「需进一步归因」。

---

### P-44 遗留 `ohos/` 的 bundleName 只有 2 段，S4 才被 hvigor schema 拦下

- **现象**：真实基准项目 `l2_pikapika`（自带 `ohos/` 遗留配置）接线完成后，
  S4 `flutter build hap` 失败：hvigor `00303038 Configuration Error / Schema validate failed`，
  `instancePath: '/app/bundleName'`，pattern 要求至少 3 段反向域名
  （`^(?:[a-zA-Z](?:\w*[0-9a-zA-Z])?)(?:\.[0-9a-zA-Z](?:\w*[0-9a-zA-Z])?){2,}$`）；
  实际值 `opensource.pikapika` 仅 2 段。
- **根因**：`flutter create . --platforms ohos` 对**已存在**的 `AppScope/app.json5` 不覆盖，
  `patch_ohos` 的模板同样只在文件缺失时写入（`exists && !force → continue`），
  于是真实项目遗留的非法 bundleName 绕过 `toBundleName` 一路留到 S4 才炸。
- **判别**：`scaffold-report.json` 的 `steps[step=bundleName]`：
  `action=repaired`（原值非法、已修，附 before/after）/ `ok`（合法、原样尊重）。
- **修法**：接线阶段新增 `repairAppScopeBundleName`：尊重合法值，只对非法值归一为
  `com.example.<sanitized pubspec name>`，并在 warnings 里说明原值为什么不合法；
  `toBundleName` 对显式 override 非法值与 1~2 段名兜底为合法 3 段。
  实跑验证：`opensource.pikapika → com.example.pikapika`，Gate3 全开。
- **可自动化**：已自动化（自检 P17–P20 + `--write` 实跑验证）。

### P-45 pubspec 声明 SDK 上限远低于实际 Dart，pub get 不拦、S4 才报已移除 API

- **现象**：`l2_pikapika` 的 `environment.sdk: ">=2.12.0 <3.0.0"`，
  本机 SDK 为 Flutter 3.47.9-ohos / Dart 3.13.4。`flutter pub get` 实测 rc=0（见 P-43），
  S4 编译报 `lib/screens/components/Images.dart:27: Error: Type 'DecoderCallback' not found`
  （全工程 4 处：Images.dart 3 处 + PkzImages.dart 1 处）。
  控制台只有 log4js EPIPE 噪声，真实首错在 `ohos/.hvigor/outputs/build-logs/build.log`。
- **根因**：Dart 3.0 移除了 `DecoderCallback`（`ImageProvider.load` 旧签名参数）等 API；
  pub get 只校验**依赖**的约束、不校验根工程自身的 SDK 上界，
  「声明 Dart 2 时代的工程」能一路走到编译期才炸。
- **判别**：`build.mjs` S2b ④ 比对 `parseSdkUpperBound(pubspec)` 与
  `parseDartVersion(flutter --version)`，声明上限低于实际 Dart 时 S2b 判
  fail（critical），文案明确指向「源码级不兼容、需人工迁移」。
- **修法**：检测侧已自动化（自检 B16–B18，含 `^3.0.0` 兼容 3.x 不误报的负向用例）；
  源码侧（`ImageProvider.load` → 新签名迁移）属业务代码改造，按约定**不自动化**、
  不由工具链擅自改写，报告只给精确 file:line 与迁移方向。
- **可自动化**：检测自动化；修复保持人工（阶段 4 红线）。

### P-46 依赖旧版本 `extends` 已 final 的类，S4 报 final class 编译错

- **现象**：`l1_ollama` S4 编译报
  `simple_icons-14.6.1/lib/src/icon_data.dart:4:30: Error: The class 'IconData' can't be extended outside of its library because it's a final class.`
  （`class SimpleIconData extends IconData`），`kernel_snapshot_program failed`。
- **复现条件**：工程依赖 `simple_icons: ^14.6.1`，在 Flutter 3.47 / Dart 3.13 上构建；
  该版本 Flutter 已把 `IconData` 声明为 `final class`，外部库不再允许继承。
- **根因**：三方依赖旧版本与当前 Flutter 源码不兼容——**不是工程业务代码的错**，
  与 P-45（业务代码自身用了已移除 API）性质不同。
- **判别**：`parse_errors.mjs` 模式 `dart-final-class-dep` 匹配
  `can't be extended outside of its library / final class`，归到 dart 阶段并点明是依赖问题。
- **修法**：升级该依赖到不再 `extends` 的版本。实测 `simple_icons` 14.6.1→16.23.0：
  新版改为直接 `IconData(0x..., fontFamily, fontPackage)` 静态常量、无子类；
  升级前已核对工程唯一调用点 `SimpleIcons.github` 在新版仍存在（类名与字段保留），
  零业务代码改动，SDK 约束 `>=2.12.0 <4.0.0` 兼容 Dart 3。
- **可自动化**：检测自动化（parse_errors 自检 P4 样例覆盖）；版本升级本身需先核对
  API 兼容性，按"依赖升级 + 兼容性核对"处理，不盲目自动升大版本。

### P-47 联邦插件 `_ohos` 包内不带 har 被 S2b 误判为必炸

- **现象**：`l1_ollama` 注入 4 个 T0 联邦插件（`shared_preferences_ohos` / `url_launcher_ohos` /
  `file_selector_ohos` / `permission_handler_ohos`）后，`build.mjs` S2b 报 4 条
  “oh-package 声明 `file:./har/flutter.har` 但文件不存在”，闸门关闭，S4 之前被拦下。
- **真相**：这 4 个包（hosted，且被复制进 `ohos/entry/oh_modules/`）本身都不携带 har；
  `@ohos/flutter_ohos` 由工程根 `ohos/har/flutter.har`（7.4MB）提供。直接
  `flutter build hap --release --no-tree-shake-icons` 实测成功（28.5s / 29.7MB），
  `ohos/oh_modules/.ohpm/` 有 `@ohos+flutter_ohos@<hash>=`（带 hash 的键名只出现在本地
  `file:` 依赖上），`oh-package-lock.json5` 内无 registry 版本 `flutter_ohos` —— **未发生回落**。
- **根因**：旧判据只查“插件包目录内有没有 har”，把 **Flutter ohos 工具的常态布局**
  （根 har + hoist）当成了缺失；而它原本要防的是“全工程没有任何本地提供者”。
- **判别**：`judgePluginHarDeps(entries, { rootProvider })` —— 提供者需两项证据同时成立：
  ① `ohos/har/flutter.har` 存在；② ohpm 缓存有 `@ohos+flutter_ohos@<hash>=`
  （只有①不算，文件躺着没被装不能据此豁免）。有提供者→note，无提供者→fatal。
- **修法**：见上；断言 `build.mjs --self-test` B11 覆盖 4 种情形（含两类负向）。
- **可自动化**：已自动化（判据与断言同源）。

### P-48 完备度/人工修复数被“喂错输入”污染成假数

- **现象（两起，同一类错）**：
  ① 完备度报 `0.0%（0/15）`，看起来像迁移全失败；
  ② 人工修复报 `3 处`，明细却是 `build.mjs`、`run_pipeline.mjs`、`benchmarks/results/...`
     —— 全是本仓库自己的文件，与迁移工程无关。
- **真相**：① `--manifest` 被传成“期望清单（`feature-manifest@1`，只有 expect）”，
  `judgeFeatures` 找不到 `status` → PASS 计 0；② 工程目录被外层仓库 gitignore，
  `git -C <工程> status` **向上取到外层仓库**，返回外层仓库的改动
  （外层干净时则会给出 `0 处` —— 什么都没审计到却报零）。
- **根因**：两条判据都假定“输入形态正确”，却没有校验。参数事故因此冒充质量结论。
- **判别**：`manifestKind()` 三态（probe / expectation / none，只认“有 status”）；
  `isOwnRepo(toplevel, projectDir)` 要求 `rev-parse --show-toplevel` 等于工程目录。
  两者不满足都必须进 blocker，**不判通过、不判 0**。
- **修法**：拒绝折算法 + 审计对象校验；工程侧建独立基线仓库，写盘方自报
  `.flutter-ohos/provenance.json`（谁写的谁记，不让编排脚本事后自证）。
- **可自动化**：已自动化（`eval --self-test` E16/E17，`patch --self-test` P26 幂等）。

---

## 待验证清单

以下是**已被怀疑但没有实测到**的条目，**不进上面的正文**，等真机复现后再转正：

- 纯命令行环境缺 `~/.ohos/config` 时首次构建挂在签名（目前只做过源码侧核实，未复现）。
- `dependency_overrides` 在无版本冲突时不生效（设计期记录，本仓库尚未实际触发）。
