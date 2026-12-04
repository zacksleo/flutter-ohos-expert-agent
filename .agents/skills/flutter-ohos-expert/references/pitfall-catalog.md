# 真机踩坑目录

**遇到怪现象时先 Grep 这里。** 按现象里的关键词搜（`MissingPluginException` / `Bad state` / `unsigned` / `hilog` / `冻结`），不要从头读。

## 准入规则

只收**亲自复现过并修好**的条目。报告里不许写「预计可行」「理论上支持」。

「复现过」有两种合法来源，**条目里必须标明是哪一种**，两者的可信度不同：

| 来源标记 | 含义 | 证据要求 |
|---|---|---|
| `【真机】` | 在设备/模拟器上实际跑到该现象 | 贴异常栈或 hilog 片段 |
| `【自检/审计】` | 由脚本自检、变异测试或源码审计抓出，有确定性证据 | 贴**可复跑的命令 + 实际输出** |

`【自检/审计】` 不等于降级：P-52（注释声称的校验没实现）、P-56（断言扫了注释）、
P-59（注释写了三步只实现两步）都是这条路径抓到的，且**都能变成一条会红的断言** ——
比"真机上偶发一次"更硬。但**不许**把"读代码时觉得可疑"写成条目，
必须给出能跑出反例的命令。

> ⚠️ **历史欠账（显式登记，不假装已还）**：P-01…P-58 共 **58 条**写在上面这条规则之前，
> 当时没有来源标记要求，因此它们的条目里**没有标记**。我不会事后凭记忆给它们补标签 ——
> 那是伪造证据。规则从 **P-59 起生效**，由 `selftest_all.mjs` 的 SA7 断言守着：
> 编号 > 58 的条目必须带标记且标记只能是上面两种之一，漏标即红。
> 这 58 条要保持"未标注"状态，除非后来有人真的回到现场补上可复跑证据。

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

### P-49 单测造的形状 ≠ 真实产物的形状（读错字段名 → 恒空数组）

- **现象**：`community` 阶段在真实工程 `l1_ollama` 上 `rc=2`、0.1 秒即失败，
  报"需要 --plugin / --plugins / --from-triage"；可同一条命令在合成单测里 17 条断言全绿。
- **真相**：`search_ohos_adaptation.mjs` 用 `p.name` 取包名，但 `triage.json` 的
  包名字段是 **`package`**（真实项形如 `{package:'volume_controller', version:'3.4.4', type:'T2'}`）。
  `.map(p => p.name)` 恒得 `undefined` → 过滤后空数组 → 误判成"用户没给输入"。
  真实工程有 5 个 T2 + 5 个 T3 共 10 个该搜的包，一个都没搜。
- **根因**：单测造的是 `{name:...}`，而产物是 `{package:...}`。
  **单测验证的是脚本对自己假设的忠实度，不是对真实产物的忠实度** —— 这是本轮
  同类缺陷的第二例（另一例见 P-50）。人造 fixture 的字段名靠人抄，抄错就一起错。
- **判别**：拿真实 `triage.json` 的**原始条目**做 fixture（把一条真实记录整段贴进
  断言里），而不是照着记忆手写 `{name:...}`。断言写成"从真实 triage 形状取到
  `['volume_controller','device_info_plus','flutter_tts']`"这种可比对的定值。
- **修法**：抽出纯函数 `pluginsFromTriage(d)`，`package ?? name` 兜底；
  S18 锁定正例（真实形状）、S19 锁定负例（全 T1/T0 / 空 / null / 非数组不抛错）。
  **变异回 `p.name` 实测 S18 变红**（19→18 pass），确认断言有效。
- **顺带修掉一个同源问题**：原实现把"triage 里无需检索的包"当成参数错误 `rc=2`。
  真实场景里一个工程可能全是 T1（纯 Dart），此时"无事可做"不是失败。
  现改为出 `ok=true` 的空结果 + `note` 说明，让流水线继续。
- **可自动化**：已自动化（S18/S19）。

### P-50 只跑合成目录的测试，永远照不出"真实工程规模"导致的卡死

- **现象**：`scan_project.mjs` 在真实工程（263MB / 140 个依赖）上**静默卡死，
  60 秒以上零输出**，被 `run_pipeline` 判超时；换成合成小目录瞬间通过，
  9 条自检断言全绿。
- **真相**：`scan_project.mjs` 里有一行纯死代码：
  `await walk(hostDir, {maxDepth:1, filter:()=>false})`。
  `walk` 只返回**文件**，`filter` 恒 false 于是结果必为空数组且随后被丢弃，
  紧接着又用 `readdir` 重新列了一遍。代价是**每个依赖包都对 pub-cache 的
  hosted 目录做一次完整遍历**（本机实测 538 + 473 个包目录）。
  依赖越多越慢，与工程自身大小无关 —— 所以小工程永远测不出来。
- **根因**：只有"真实依赖图"能触发这个复杂度。合成 fixture 里 `hostDir` 要么不存在
  要么只有两三个目录，遍历成本被掩盖成零。
- **判别**：**看阶段耗时而不只看 pass/fail**。scan 应在秒级；到分钟级就先怀疑
  对 pub-cache 的重复遍历。跑集成测试时把每阶段 `seconds` 打出来，别只看 `failed: []`。
- **修法**：删掉死代码。实测 **180s 超时 → 2.2s**。
- **可自动化**：部分。断言无法覆盖"真实规模"，只能靠 L5 集成测试的阶段耗时基线兜住
  （见 `references/verification-protocol.md` §13）。

### P-51 退出码把"部分跑通"判成失败（假红比漏报更误导人）

- **现象**：`run_pipeline.mjs --only doctor,scan,triage,community` 四个阶段
  全部 `pass`、`failed: []`，进程却 `exit=1`。CI/集成脚本据此判定整轮失败。
- **真相**：退出码写的是 `return payload.summary.accept ? 0 : 1`，而
  `accept = Boolean(evalJson?.ok) && failed.length === 0` ——
  **只在 eval 阶段真跑过时才可能为 true**。分段跑（`--only`）时 eval 根本不在
  阶段列表里，`accept` 恒 false，于是"一切正常"被编码成"失败"。
- **根因**：把"交付验收结论"（accept，需要全阶段 + eval）误用成"进程是否出错"。
  两者语义不同：前者回答"能不能交付"，后者回答"这次运行有没有异常"。
- **判别**：`--only` 分段跑时同时看 `failed` 和 `accept`，若 `failed:[]` 而
  `accept:false`，先确认 eval 是否在阶段列表里 —— 不在就不是失败。
- **修法**：抽纯函数 `decideExitCode({evalRan, accept, failed})`：
  跑了 eval → 用 accept 定生死；没跑 eval → 只看 `failed` 是否为空。
  **不放宽标准**：全量跑时 eval 必在其中，仍走 accept 分支；分段跑仍要求
  `failed` 为空，任一阶段失败照样非 0。
- **验证**：P1–P5 双向锁定。变异回 `return accept ? 0 : 1` 实测 P3 变红。
  另做了真实反向验证：故意传 `/nonexistent/flutter/bin` 跑 doctor，
  `exit=1`、`failed:['doctor']` —— 修复没有把失败也吞成 0。
- **可自动化**：已自动化（`run_pipeline --self-test` P1–P5）。

### P-52 注释声称的校验根本没实现（打错一个键名，用例永远绿）

- **现象（清点"还有哪个脚本没自检"时顺手发现的）**：`run_evals.mjs` 文件头第 6 行写着
  「② expect 是白名单式的，**字段不认识就判失败**（宁可红，不要悄悄跳过）」。
  实际代码里**根本没有这段检查** —— `verifyExpect` 只对自己认识的五个键做判断，
  其余一律忽略。实测：`verifyExpect({okkk:true}, {ok:false})` 返回 `pass=true, reasons=[]`。
- **后果**：把 `expect.ok` 打成 `expect.okkk`，这条用例就**永远通过**，且没有任何提示。
  这比断言写错更危险 —— 断言写错至少会红，键名写错会让你以为它在测。
  用例集正是"看起来很像测试的文档"和"真的在测"之间的唯一分界，这条必须堵死。
- **根因**：注释是**设计意图**，代码是**实际行为**，两者之间没有任何机制强制一致。
  写注释时想的是"我要这样判"，写代码时漏了一个 for 循环，测试没覆盖这一条 ——
  三者叠加，缺陷就长期潜伏。**注释里的每个"必须"都应当对应一条断言**，
  否则它只是良好祝愿。
- **判别**：读代码里每个 `/** ... */` 或行首 `//` 中出现的"必须/一律/不得"，
  逐条问"哪一行代码实现它，哪条断言锁定它"。找不到断言的就是可疑点。
- **修法**：补 `KNOWN_EXPECT_KEYS` 白名单 + 未知键直接进 `reasons`；
  E1 锁定负向（未知键 → `pass=false` 且理由含"未知 expect 字段"）。
  **变异掉白名单循环实测 E1 变红**（6→5 pass）。
- **可自动化**：已自动化（`run_evals --self-test` E1–E6）。

### P-53 给 FFI 包补 `pluginClass`：语法全对，运行时未定义行为

- **现象（做 FFI 分支时被一条新加的断言挡下）**：`patchPubspec` 原本**无条件**往
  `flutter.plugin.platforms.ohos` 里补 `pluginClass`。对 MethodChannel 包这是对的，
  对 FFI 包就是错的 —— 生成出来的 pubspec 同时有 `ffiPlugin: true` 和 `pluginClass: XxxPlugin`。
- **后果**：`OhosPlugin.validate()` 用的是 `||`
  （`pluginClass is String || dartPluginClass is String || ffiPlugin == true || ...`），
  两个字段并存时 `hasMethodChannel()` 与 `hasFfi()` **同时为真**。
  官方模板把它们放在两个互斥的 handlebars 分支
  （`withFfiPluginHook` / `withPlatformChannelPluginHook`），**官方自己也不认为这两种能共存**。
  后果不是编译失败，是"注册表把这个插件当 methodChannel 插件、引擎又把它当 ffi 插件"，
  行为取决于遍历顺序 —— 典型未定义。
- **根因**：把"补全 pubspec"当成与协议无关的通用动作。实际上 `pluginClass` 是
  **methodChannel 协议的字段**，不是"ohos 平台的字段"。协议没判清就补字段，
  等于给 A 协议写 B 协议的键。
- **判别**：读插件 pubspec 的 `flutter.plugin.platforms.ohos`，若 `ffiPlugin: true` 与
  `pluginClass` **同时存在**即命中。反向也查：FFI 包的 `ohos/` 下**不该有** `index.ets`，
  也不该进 `GeneratedPluginRegistrant`。
- **修法**：`patchPubspec` 改为协议感知：FFI 分支**主动删除**残留的 `package` / `pluginClass`
  （升级自愈，老工程重跑会被修正），只写 `ffiPlugin: true`。
  B11（负向：不许出现 pluginClass）、B12（自愈：残留必须被清除）、B13（反向保护：
  MethodChannel 分支仍必须补 `package` + `pluginClass`）三条锁定。
  **变异回无条件注入实测 B11/B12/B13 变红（13/13 → 10/13）**。
- **可自动化**：已自动化（`gen_bridge --self-test` B11–B13、`ffi-gen` F8）。

### P-54 Pigeon 的通道名在变量里，且 4 个方法复用同一个变量名

- **现象（Pigeon 分支第一次端到端）**：`image_picker_android-0.8.13+25` 有 4 个方法，
  只提取到 **1 个**通道，而且还不一定是对的。生成物少 3 条通道。
- **后果**：少掉的通道在 Dart 侧 `send` 出去**无人接听** → Future 永远 pending，
  **零报错、零日志**。这是本项目最想消灭的那类故障：编译通过、跑起来也不崩，就是不动。
- **根因**（两层，第二层才是真因）：
  1. Pigeon 生成的代码**不写字面量**，写的是
     `final pigeonVar_channelName = 'dev.flutter.pigeon...pickImages$suffix';`
     然后用 `BasicMessageChannel<Object?>(pigeonVar_channelName, ...)` —— 构造函数收到的是**变量**。
     第一版正则只匹配字面量实参，对变量形态命中 0 次。
  2. 补了"标识符实参 → 常量表"的规则后仍只有 1 条：常量表是 `Map<变量名, 字面量>`，
     而 4 个方法**复用了同一个变量名** `pigeonVar_channelName`，四次赋值互相覆盖，
     只剩最后一次。
- **判别**：Pigeon 包提取到的通道数 < `grep -c "dev.flutter.pigeon." lib/**/messages.g.dart`
  的去重数，即命中。也可以直接查 `surface.channels.length` 与方法数是否一致。
- **修法**：加一条 **Pigeon 专用**规则，直接从 `'dev.flutter.pigeon.*'` 字面量收通道名。
  这么做安全的前提是：**Pigeon 的通道名本身就是完整身份**（含 pkg/Class/method），
  不需要反解变量，所以绕过变量解析不损失任何信息。
  （与 `audit_ohos_plugins` 的 `collectDartPigeonChannels` 同一口径，A10 已锁定。）
- **可自动化**：已自动化（`gen_bridge --self-test` 中 Pigeon 通道数 = 方法数）。

### P-55 通道名里的 `$插值` 后缀：切对了名字，丢掉了"它带插值"这个事实

- **现象（用真实包 `file_selector_ios-0.5.3+7` 端到端时发现）**：Dart 侧通道名是
  `'dev.flutter.pigeon....openFile$pigeonVar_messageChannelSuffix'`。
  生成器把它切成裸名注册——名字**看起来完全正常**，产物里却没有任何提示。
- **后果**：这个后缀的值是
  `messageChannelSuffix.isNotEmpty ? '.$messageChannelSuffix' : ''`，
  由宿主 `new FileSelectorApi(messageChannelSuffix: 'x')` 在**运行时**决定。
  宿主用默认构造时裸名正确；**一旦显式传了非空 suffix，两侧名字就对不上**，
  Dart 侧 Future 永远 pending，没有任何报错。
- **根因**：把"归一化"理解成"把名字洗干净"。但这里被切掉的东西不是一个脏字符，
  是**一条信息**：这个通道的身份在运行时可能变长。切掉名字是对的（鸿蒙侧只能注册一个确定的名字），
  连"它带插值"一起丢掉就错了。
- **另一个更隐蔽的根因（同一个缺陷的两处白名单）**：`dartInterpolatedSuffix` 其实在
  `extractDartSurface` 里已经被记下了，但
  ① `extractSurface` 构造 channels Map 时只抄 `name/kind/file/line/methods`；
  ② 输出 `native-surface.json` 时又是一次字段白名单。
  两处都把新字段吃掉，**且两处都不报错**。结果是"链路断了但看起来处处正常"。
- **判别**：`grep "\\$pigeonVar_" lib/**/messages.g.dart` 有命中，而生成物里
  没有 ⚠ 告警 → 命中。或直接查 `native-surface.json` 的 channels 有没有 `dartInterpolatedSuffix` 字段。
- **修法**：不试图拼出完整名字（**拼不出来，静态不可知**），而是把"不可知"变成"已告知"：
  生成物里写一段 ⚠ 告警，点名具体方法，说明宿主传非空 suffix 时必须同步改名。
  同时把两处字段白名单改成 `{...c}` 展开，让提取阶段新增的字段自动流过。
  P18（有插值必须有告警）+ PG23–PG27（含"无插值不许有告警"防噪音、以及端到端透传）锁定。
  **变异删掉告警块实测 P18 变红**。
- **可自动化**：已自动化（`pigeon-gen --self-test` PG23–PG27、`checkPigeonGenerated` P18）。

### P-56 「不许出现 X」的断言扫了注释 → 假阳性；而按行删 import 又造出恒真断言

- **现象（两条断言，两个方向都错）**：
  - **假阳性**：早期断言直接对生成物全文测 `!/MethodChannel/`。但生成物的**注释**里
    本来就会写"Pigeon 走的是 methodChannel 注册路径"、"不能套 MethodChannel 模板" ——
    这些**提醒人的话**被当成了违规证据。
  - **恒真**：修完假阳性后，为查"import 了但没用到"，用
    `/^\s*import\b/` **按行**过滤正文。多行 import 形如
    `import {\n  EventSink,\n  FlutterPlugin,\n} from '...';`，
    按行删只能删掉首行 `import {`，中间的名字行全留在"正文"里 ——
    于是任何名字都"在正文出现过"，该断言**恒真**。
- **后果**：假阳性会诱使人去删掉那些**很有价值的说明性注释**（越修越差）；
  恒真断言比没有断言更危险，因为它提供绿色的假安全感，而 CI 从此再也照不出这个方向的问题。
- **根因**：把"文本匹配"当成"语义判断"，且省略了最后一步 ——
  **新写的断言必须做变异验证**（造一个必然违规的输入，看它是否真的变红）。
  这两条断言都不是通过"想"发现的，是变异测试当场照出来的。
- **判别**：对每条负向断言，造一个**只改这一处**的变异体；若断言不变红，就是恒真或假阳性。
- **修法**：① 所有负向判据先 `codeOnly()` 剥掉 `/* */` 与 `//` 再匹配；
  ② "正文"必须按**语句**删（`/^[ \t]*import\b[^;]*;/gm`），不能按行；
  ③ 匹配前把字符串字面量抹空（注释里的 `'MethodChannel'`、错误信息里的 `'PigeonError'`
  都不算真引用）。
  变异用例 PG7（扫注释假阳性）、PG22（多余 import 必须红）永久锁定这两个方向。
- **可自动化**：已自动化（`pigeon-gen --self-test` PG7、PG22）。

### P-57 「提取到通道」就宣布骨架通过，实际交付 9 个占位空实现

- **现象（真实工程 ollama_app 回归时发现）**：`image_picker 1.2.2`（联邦主包）
  提取到 9 个 Pigeon 通道、9 个方法，但**一条映射都没接上**（`mappings=[]`）。
  生成物里 9 个方法全是 `throw new Error('capability not migrated: ...')`。
  而**单项 Gate 是这个包绿的**（`gate.open=true`），对外宣称"骨架校验全通过"。
- **后果**：交付物是 9 个占位空实现，到真机上每个方法都抛错。
  这正是本项目要消灭的"编译通过、真机不可用"最纯粹的一例 —— 而且它带着一个绿的闸门。
- **根因**：P13 的判据写成了 `gapLines.length > 0 || methodCount === 0`，
  意思是"**必须有缺口行**"。于是缺口越多越绿、全 L1 反而红。
  真实工程里 9 个 L3 缺口让 P13 判绿，顺带**遮掩了"0 条可用映射"这个真问题**。
  更根本的原因是**把两件事混进了一条断言**：
  「缺口是否可诊断」（有缺口时每行带能力名）与「缺口是否可接受」（0 映射 = 失败）。
- **判别**：看 `results[].gate.open` 与 `results[].mappings` 是否矛盾 ——
  `gate.open=true` 但 `mappings` 为空 / 全是 L3，即命中。
  MethodChannel 分支有 C10 挡这个，Pigeon 分支当时没有。
- **修法**：① P13 改为只查"凡出现的缺口行都带能力名"（`gapsAllNamed`），
  有没有缺口交给 P19；② 新增 **P19「提取到通道时方法级映射不得为空」**，
  与 C10 同口径。PG28（正例）/PG29（负例：0 可用映射必须红）/PG30（边界：无方法不误报）
  /PG31（锁定 P13 语义，防再次写反）四条锁定。
  **变异回写反的 P13 实测 PG14/PG31 变红**。
- **可自动化**：已自动化（`pigeon-gen --self-test` PG28–PG31、`checkPigeonGenerated` P19）。

### P-58 新加的负向断言先把"老的正例"打红了 —— 那次是正例本来就不合格

- **现象（补 P19 之后立刻发生）**：PG14 自称"完整正确的 Pigeon 生成物通过全部校验"，
  但它的 `mappings` 传的是**空数组**。P19 一上线，PG14 立刻变红。
- **第一反应是"断言太严"，实际是正例在说谎**：一个 `mappings=[]` 的产物
  根本不可能"完整正确"——它一个方法都没实现。旧断言之所以绿，
  只是因为当时没有一条断言关心"有没有映射"。
- **教训**：**正例必须自身合规**。测试里的"正例"常常是随手写的骨架，
  随着断言变严，它会先被照出来。此时要先判断"是断言过严"还是"正例本来就不合格"，
  **不要条件反射地放宽断言** —— 放宽的那一下，正好把新防线拆掉。
  这次的处理是给 PG14 补上真实映射（`level:'L1'` + `code`），而不是给 P19 开口子。
- **判别**：新断言上线后有旧用例变红 → 逐个问"这个用例的输入是否真的满足新标准"。
  若输入本身不达标，修输入；只有输入确实达标而断言仍红，才是断言过严。
- **可自动化**：已自动化（PG14 补映射后与 P19 共存；PG28 是这条教训的正向固化）。

---

### P-59 【自检/审计】"注释里写着做了第三步，代码里只有两步" —— 又一次注释声称、实现缺席

- **现象（补 D 组通道提取断言时打出来）**：`extractDartSurface()` 的注释明确列了三步：
  ```
  ① 字面量实参（手写插件风格）
  ② 变量名 → 字符串常量（strConsts 已收）
  ③ 变量名 → 变量名 的间接（`final a = b;`，再 b 才是字面量）
  ```
  但 `resolveConst` 的实现只有 `strConsts.get(tok) ?? null` —— **第 ③ 步根本没写**。
  实测：
  ```dart
  final a = 'pkg/vv';
  final b = a;
  final ch = MethodChannel(b);   // → chans = []  一条都提不到
  ```
- **为什么一直没被发现**：这个函数此前**一条直接断言都没有**。PG23–PG27 测的是
  suffix 字段透传，测的是"切名字时有没有记住它带插值"，不是"到底提出了几条通道"。
  而它上游的 `pigeonLitRe` 规则恰好能兜住 Pigeon 包，所以真实工程跑起来是好的 ——
  **真实工程走的是另一条分支，掩盖了这条分支从来没工作过**。
- **与 P-52 同类但更隐蔽**：P-52 是"注释声称实现了校验、函数体里没有"；
  这次是"同一段注释里的三步，实现了两步"。三步写在同一处注释里，
  读代码的人容易把整块当成"已实现"而只核对最后一行。
- **代价**：只影响手写风格里"把字面量多转一层变量"的插件。这类写法少见但合法，
  命中后结果是**静默的**（少一条通道 → Dart 侧 pending，无异常）。
- **修法**：加 `aliasMap`（只收右边是**裸标识符**的赋值，`MethodChannel(x)` 属构造不算），
  `resolveConst` 沿链跳转、深度上限 8 防环。
- **判别**：读注释时**逐条对着代码数**，不要整体扫一眼。注释里的编号列表（①②③）
  是天然的核对清单，一条一条指过去。
- **可自动化**：D6（别名链必须解析到）、D7（方法名也要挂上）、D8（成环不死循环）。
  变异验证：把 `resolveConst` 改回单查 `strConsts` → D6/D7 立刻红且 `got=chans=[]`。

### P-60 【自检/审计】断言总数少报了一半 —— 只数了锚表，没数"能判红的那四组"

- **现象**：`gen_bridge --self-test` 输出 `assertions: 35`，但实际可失败的检查是 **71 条**。
  `assertions: results.length` 只统计锚表，而 bind/variant/code/surface 四组共 36 条
  同样 `bad += !pass`、同样能让 `exit=2`，却一条都没进总数。
- **为什么危险**：`selftest_all.mjs` 取值顺序是 `j.assertions ?? j.total ?? j.anchors`，
  所以它对外就报 35。**少报的恰好是"变异测试 / 通道提取"这些最该被看见的部分** ——
  README 里 gen_bridge 那条长期写 35，读者会以为这个脚本只验锚表。
  数字偏小比数字漂移更坏：漂移会被发现，偏小会被当成事实接受。
- **还有一处自相矛盾**：`bindCases` 的失败只进 `ok`、不进 `bad`，于是可能出现
  `ok=false` 但 `failed=0` —— 退出码靠 `ok` 条件兜住了，但给人看的 `failed` 在说谎。
- **修法**：`assertions = results.length + bind + variant + code + surface`，
  并输出 `breakdown` 分项；`bindCases` 的失败计入 `bad`。
- **判别**：凡是"能改变退出码"的检查，都必须计进断言总数。找一个 `bad +=` 就去对一次。
- **可自动化**：`breakdown` 五项相加必须等于 `assertions`；`failed===0` 必须与 `ok===true` 同真同假。

### P-61 【自检/审计】Pigeon 压根不调 `invokeMethod` —— 方法提取恒为 0，却一路绿灯

- **现象**：`file_selector_ios-0.5.3+7` 通道提得出来，但 `methods` 是空 Map。
  生成物里方法数 = 0，而 Gate 3 因为"没有方法可校验"而放行。
- **根因**：三条方法提取规则全都是 `\.invokeMethod\s*\(`。Pigeon 生成代码用的是
  `channel.send(<Object?>[args])`，**一次 `invokeMethod` 都没有**。
  ```dart
  // messages.g.dart:188 逐字
  final pigeonVar_channelName =
      'dev.flutter.pigeon.file_selector_ios.FileSelectorApi.openFile$pigeonVar_messageChannelSuffix';
  final pigeonVar_channel = BasicMessageChannel<Object?>(
    pigeonVar_channelName, pigeonChannelCodec, binaryMessenger: pigeonVar_binaryMessenger);
  final Future<Object?> pigeonVar_sendFuture = pigeonVar_channel.send(<Object?>[config]);
  ```
  所以凡 Pigeon 包，方法数恒为 0。这条与 P-54（通道 4 只提 1）合起来，
  才是"有通道、无方法映射"的**完整**根因；P-57 当时只归因到"映射没接上"。
- **连续三个坑，一个套一个**（都在这条链上，顺序踩出来的）：
  1. 加 `.send()` 规则后仍是 0 —— 因为 `varToChan` 是在去重**之前**建的，
     里面存的是原始名（带 `$suffix`），而去重把 `chans` 切成了裸名，两者对不上。
     **所有通道名出口必须过同一把尺子。**
  2. 修好后再测 `image_picker_android`：4 通道只提取 1 个方法。
     因为 4 个方法**复用同一个变量名** `pigeonVar_channel`，Map 后写覆盖前写。
     **这是 P-54 在方法层的原样重演** —— 同一个坑换个楼层再踩一次。
     改成「按源码位置回溯：每个 `.send()` 找它之前最近的同名 def，再找该 def 之前
     最近的通道名字面量」，不看变量名。
  3. 修好位置回溯后仍错 1 条（`retrieveLostResults` 配到 `pickImages`）。
     因为去重时保留了**最小 index**，而 `viaIdent` 规则会因同名变量覆盖产出
     **错误的名字**且位置更靠前 —— 最小值恰好是错的那个。
     改为**字面量命中优先**：它有精确名字 + 精确位置，兜底规则不许覆盖。
- **判别**：
  - 方法提取恒为 0 时，先确认**目标代码用什么发消息**（`invokeMethod` / `send` / `sendRequest`），
    不要假设一种 API 走遍天下。
  - 出现"多条同结构声明复用同一个变量名"时，**任何 Map 形态的配对都会退化成 1 条**。
    这类场景只能用位置/顺序配对。
  - 断言里 `every()` 在空集合上恒真 —— 变异测试时上游红了它照绿。
    **`every()` 前面必须有"集合非空"的硬条件。**
- **修法**：`pigeonDefRe` + `pigeonSendRe` 按位置回溯配对；`varToChan` 的名字同步归一化；
  去重时字面量命中优先。
- **可自动化**：D12（3 通道 3 方法）、D13（复用同名变量仍各归各的 + `methods.size===3` 硬条件）、
  D14（声明未 `.send()` 不算方法）、D15（非 pigeon 前缀的 `.send()` 不硬造方法）。
  变异验证：移除 `.send()` 配对 → D12 + D13 双红，`got` 显示 `chans=3 methods=0`。
- **真实收益**：ollama 工程重跑，方法数 **0 → 5**（`flutter_displaymode` 1 + `image_picker_android` 4）。

### P-62 【自检/审计】`--fix` 只写在文件头的注释里，代码里从来没有这个分支

- **现象**：`doctor.mjs` 头注释从建立那天起就写着「`--fix` 可自动修复可修项」。
  实际执行 `doctor --fix` —— 参数被解析了，然后没有任何消费者，输出里连 `fixes` 字段都不存在。
  用户看到的是"跑完了、没报错、也没变化"，最容易得出的结论是"这项检查没问题"，
  而不是"修复功能压根没实现"。
- **为什么危险**：这是 **P-59 的同族**（注释声称做了、代码只做到一半）。
  共同点是**文档比代码走得快**，而不一致的证据只能靠"去读调用点"或"变异测试"拿到。
  更坏的是它的失败形态是**静默成功**：不报错、不报缺、退出码 0。
- **可复跑证据**：
  ```
  $ node scripts/doctor.mjs --project . --fix | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log("fixes" in j, "fixSummary" in j)})'
  true true          # 现在（已实现）
  # 变异：把 `if (args.fix === true) {...}` 整块删掉后再跑 → false false
  ```
  变异后输出**不再包含 `fixes`**，说明该字段完全由 `--fix` 分支产生，没有第二处代码顺手填它。
- **修法**：真正实现 `--fix`，并且放在 `probeEnv()` **之后** —— 探测阶段必须保持只读，
  否则"体检"和"改机器"就混在一次执行里了。
- **第二个坑（实现时踩到）**：`--fix` 在无事可修时产出 `{attempted:0, applied:0, fixes:[]}`，
  看起来像失败。补一个 `verdict` 字段明说"没有需要修复的项（未做任何改动）"。
  **空结果必须自带解释**，否则读者只能猜它是"没事"还是"没跑"。
- **判别**：凡是文档里写了的开关，去代码里搜它的**消费点**（不是定义点）。
  只有 `args.xxx = ...` 而没有 `if (args.xxx)` 的，就是这条。

### P-63 【自检/审计】`devecocli --version` 固定耗时 4.8 秒 —— 因为它启动就联网

- **现象**：给体检加一项"`devecocli` 在不在"时，`detect()` 第一版跑了 **5767ms**。
  以为是自己写得低效（那时确实是"先收集全部候选再校验"），改成惰性查找降到 4984ms —— 几乎没动。
  直接计时才看清：
  ```
  $ time devecocli --version        # 4.8s，CPU 占用仅 12%
  $ time devecocli --help           # 也是 4.8s
  $ time node -e "1"                # 0.026s
  ```
  CPU 只占 12% 说明它在**等网络**，不是算得慢。`--help` 同样慢证实了这是**进程启动阶段**的行为，
  与具体子命令无关。
- **为什么必须修**：体检是流水线第一道闸门，每个工程都要跑。
  4.8s 换来一个版本号，还额外引入一个失败模式 —— 断网时超时，会被误判成"没安装"，
  于是自动安装逻辑会去装一个**已经装好的**工具。
- **修法**：**读 `<prefix>/lib/node_modules/@deveco/deveco-cli/package.json`**，
  不执行 CLI。npm 全局布局是稳定的（`<prefix>/bin/<name>` → `../lib/node_modules/<pkg>/dist/cli.js`），
  顺着 `realpath` 往上找 ≤6 层即可。**4900ms → 14ms（≈350×）**，且完全离线。
  只有非标准布局（读不到 package.json）才兜底执行一次命令。
- **读 `package.json` 时必须校验包名**：
  ```js
  if (j?.name === '@deveco/deveco-cli' && typeof j.version === 'string') return j.version;
  ```
  同一棵 `node_modules` 里有很多 `package.json`，不校验就会把**相邻包**的版本当成它的版本。
  这是"看起来成功"的错 —— 报告里有个漂亮的版本号，但那是别人的。
- **配套的三条硬规则**（都落成断言 D7–D12，不只是写在注释里）：
  1. **探测只读**：`detect()` 不装不改不写。你可能只是在体检别人的机器。
  2. **安装显式**：只有 `--fix` 或用户明确要求才走 `install()`。报 `warn` 和替人做决定是两件事。
  3. **绝不 `sudo`**：全局目录不可写就**放弃安装并说明原因**。root 所有的全局包会让之后
     普通用户的 `devecocli update` 失败 —— "装好了但更新不了"比没装更难排查。
     给的是 `npm config set prefix` 改到用户可写位置的路径。
- **还有一个"成功"陷阱**：`npm i -g` 退出码 0 **不等于** `devecocli` 可用
  （可能装到了不在 PATH 的前缀）。所以 `--fix` 装完必须**重新 `detect()` 复验**，
  并把 `applied`（命令成功）与 `verified`（复验通过）分成两个字段。
  **只有 verified 才算修好。**
- **模块归属**：`env.tool.devecocli` 故意 `critical: false`。`build hap` 靠 `hvigorw` 就够，
  签名/装机/分发才需要它；设成阻塞项会拦住只想把构建跑通的人。
- **可自动化**：D10（`_forceUnwritable` 注入 → 必须 `ok=false` 且 evidence 含"放弃自动安装"）、
  D11（已安装且是 npm 标准布局时，必须 `versionSource==='package.json'` 且 `executedCli===false`）、
  D12（自动安装默认超时 ≥240s）。
  D11 是这条坑的**防复发断言**：一旦有人改回执行 `--version`，`executedCli` 会变 true 而判红。
  变异验证已做：把 `readPkgVersion` 短路成 `null` → D11 红且 `got` 显示
  `versionSource=cli-exec executedCli=true`。**注意 D11 的第一版是 `viaPkg || viaExec`，
  那等于给这个改动开绿灯** —— 放过它本该防住的改动，等于没写。
- **安装路径怎么在"已经装好"的机器上验证**（否则永远只测到手边的分支）：
  把 `npm_config_prefix` 指到一个空的临时前缀，`PATH` 只放 `node`/`npm`/`npx`，
  此时 `detect()` 返回 `not-found`、`probeGlobalWritable()` 返回可写 —— 这就是新用户第一次进来的真实状态。
  实测（2026-11-12）：
  ```
  found=false source=not-found
  install ok=true  ms=137838  added 252 packages
  re-detect → found=true source=npm-global version=1.3.0-stable
  ```
  三点值得记：
  1. **`install()` 装到临时前缀就等于真的装好了**，不必动系统全局 —— 所以这条分支是可验证的，
     不要因为"怕弄脏机器"就把它留成未覆盖。
  2. **252 个依赖包、138 秒**：把自动安装当成"顺手做的小事"会低估它。
  3. **装完必须重新 `detect()`**，因为装到的前缀可能不在 `PATH` 里 ——
     本例靠第 3 层（`npm prefix -g`）兜住的，不是第 1 层。只信 `npm` 的退出码会漏掉这种情况。
- **同一个"没量过就写"的毛病又犯了一次**：`install()` 的超时原本默认 **180s**，
  注释写的是「npm 冷装含下载，**实测远小于此**」。现在真量了：**138s**。
  138 对 180 已经贴脸 —— 网络稍慢就撞超时，而超时的表现是"安装失败"，
  会被误读成"这个包装不上 / 不存在"。改成 **300s**，并把实测数字写进注释。
  这是 P-59 / P-62 的**第三次同族复发**：注释里的事实陈述必须来自测量，不能来自印象。
  断言 D12 守这条：`install` 的默认超时必须 ≥ 240s，改小即红。
  变异验证：把 `INSTALL_DEFAULT_TIMEOUT_MS` 改回 `180_000` → D12 红，`got` 显示 `默认=180000ms，下限=240000ms`。

### P-64 【自检/审计】★ 判据调了个没导入的函数，`guarded` 把 ReferenceError 兜成了一条"结论"

- **现象**：在 `l1_ollama` 上跑体检，`star.invalid_sdk_hash` 输出
  `status=fail`、`detail=检测过程抛出异常：walk is not defined`。
  **它看起来像一个检测结论，实际上代码根本没跑到结论。**
- **根因**：该判据调 `walk()` 兜底搜索 `dart-sdk-ohos`，但 `doctor.mjs` 的 import 列表里没有 `walk`。
  平时不会暴露 —— 本机 `dart-sdk-ohos` 在标准候选路径（`bin/cache/dart-sdk-ohos`）就能命中，
  那段兜底代码**永远不执行**。只有换到 `dart-sdk-ohos` 不在标准位置的环境才会炸。
- **为什么这是最坏的一类缺陷**：
  1. **报告的语义被反转**。agent 读到 `fail` 会当成"检测出问题"，
     而真相是"检测没做成"。两者该走的下一步完全不同。
  2. **`guarded()` 帮了倒忙**。它把异常兜成 `fail` 是为了"不让整轮崩"，
     却顺手把"未执行"伪装成了"有结论"。**容错不能改变语义。**
  3. **D1–D6 全绿也抓不到**。它们只检查"检查项注册没有、id 唯一没有、evidence 有没有" ——
     全是**结构**断言。判据内部炸掉，结构上一应俱全。
- **可复跑证据**（用三个候选全 miss 的 SDK 根）：
  ```
  $ ls -d ~/fvm/versions/ohos/oh-3.35.7-release/bin/cache/dart-sdk-ohos
  MISS  # 三个候选全部 miss → walk 兜底分支必然执行
  ```
  修复前调 `walk` 得 `TypeError: walkFn is not a function`；修复后返回 `{foundOhos: null}`，正常降级。
- **修法**：import 补 `walk`；同时**新增 D13 断言**兜住这一类：
  任何检查项的 `detail`/`evidence` 出现 `抛出异常` / `is not defined` / `ReferenceError` /
  `TypeError` / `is not a function`，即判红 —— **"没跑成"和"跑了发现问题"必须分开**。
- **D13 自己差点变成恒真断言**：第一版只扫真实 `checks`，而本机标准路径永远能命中、
  永远不产生崩溃项，所以"删掉 walk 的 import"这个变异**照样全绿**。变异测试当场揭穿了它。
  修法是把判定抽成纯函数 `isCrashedCheck()`，并喂一个**合成崩溃项**
  （`ReferenceError: walk is not defined`）证明它真的会红。
  这与 D13（旧编号）那次"`every()` 在空集合上恒真"是同一类错误：**断言要能证明自己会红**。
- **判别**：看到任何检查项以"抛出异常"收场，不要把它当检测结果读；
  先确认那个函数在不在、import 全不全。凡是 `try/catch` 兜底的地方，都要问一句
  "兜住之后写进去的是什么语义"。
- **可自动化**：D13（`isCrashedCheck` 正负例 + 合成崩溃项 + 真实 26 项全部正常执行）。
  变异验证：把 `CRASH` 正则改成永不匹配 → D13 红，`合成崩溃项可被识别=false`。

---

### P-65 【自检/审计】pub workspace 工程被扫成"空工程"——目录找错了，报的却是"依赖没解析"

- **现象**：`l3_localsend`（LocalSend，公开 monorepo）跑 `scan_project.mjs`，输出：
  ```
  project: { name: "_localsend_workspace", isFlutterApp: false }
  scale:   { dart_loc: 0, dart_files: 0, packages: 0 }
  depsResolved: { ok: false, error: "flutter pub deps 失败（exit=null）" }
  packages: [], channels: [], invoke_sites: [], platform_branches: []
  ```
  **一个 273 个 `.dart`、14 万行的工程，被扫成了 0。**
- **根因有两层，必须分开算账**：
  1. **目录定位错**。这是 pub workspace（Dart 3.6+ 的 monorepo 共享解析）。根 `pubspec.yaml` 只有
     `workspace: [app, packages/...]`，自己**没有 `lib/`、没有 flutter 依赖**；真应用在 `app/`。
     扫描器把根当应用包：在根找 `lib/` → 没有 → 0 文件；在根跑 `flutter pub deps` → 根没有
     flutter 依赖 → version solving failed → 0 包。
  2. **失败被翻译错了**。`resolveDeps` 无条件打印 `exit=${r.code}`，而这里是 `spawn ENOENT`
     （`flutter` 不在 PATH 上），`code` 是 `null` —— 于是报成
     **`flutter pub deps 失败（exit=null）`**。这行字把人指向"工程/网络有问题"，
     而真正该查的是"这台机器上 flutter 在哪"。
- **为什么难发现**：两个错误**互相掩盖**。目录错导致依赖解析失败，依赖失败又"解释"了
  为什么包是 0 —— 每一步都有看似合理的解释，合起来就是"这个工程暂时跑不了"。
  下游 `triage` 也很配合：`results=[]` 时它输出
  `gate.open=false` 但 `reason="全部 0 个条目均有明确结论（T0=0 T1=0 …）"`、`coverage=1` ——
  **同一份 payload 里三处结论互相矛盾，其中两处在为"这工程没问题"背书**。
- **可复跑证据**：
  ```
  # 扫前（旧实现）
  $ node scripts/scan_project.mjs --project benchmarks/_cache/l3_localsend
  scale: {"dart_loc":0,"dart_files":0,"packages":0}      depsResolved.error: "flutter pub deps 失败（exit=null）"

  # 扫后（定位到 app/ 之后）
  $ node scripts/scan_project.mjs --project benchmarks/_cache/l3_localsend
  project.layout: "workspace"     project.appDir: ".../l3_localsend/app"
  scale: {"dart_loc":144218,"dart_files":342,"packages":66}
  channels: 5   invoke_sites: 31   platform_branches: 174
  ```
  `triage` 随之从 0 条变成真判 66 条：
  `T0=12 T1=38 T2=5 T3=6 T-PLAT=2 unresolved=3 coverage=0.955`，
  gate 关闭的理由也变成了有意义的 `3 个依赖未判定：image_picker, in_app_purchase, share_handler`。
- **修法**（三处，缺一不可）：
  1. `locateAppDir()`：解析根 pubspec 的 `workspace:`，按"有 `lib/` 且依赖 flutter sdk"
     在成员里挑应用包；多个候选取 `.dart` 最多者**并显式记录歧义**；一个都不符合则
     如实说明并退回根（不许静默挑一个纯 Dart 工具包）。普通单包工程 `appDir === projectDir`，
     行为零变化。输出 `project.appDir / layout / workspaceReason`，让每个数字的来源可复核。
  2. `resolveDeps()` 区分 `spawnError` / `timedOut` / 真实退出码三种失败，并带上
     `executedCommand` 与 `executedIn` —— 看到 `exit=null` 这种报告时本来就无从复核。
  3. `computeGate2()` 抽成纯函数：空 `packages` → `emptyScan=true`、`coverage=null`（**不是 1**）、
     `reason` 说明"没有任何条目可判"。
- **`package_config.json` 的位置不是固定的**：workspace 工程只把它放在**仓库根**
  `.dart_tool/`，成员目录下的 `.dart_tool/` 可能是空壳（实测 `app/.dart_tool/` 只有
  `dartpad/` 与 `pub/`）。只查 `appDir` 会在 workspace 工程上静默拿不到任何包目录。
- **断言**：`S10–S15`（合成 fixture，不依赖本机真实工程：换台机器也得绿/红）+ `GATE×4`。
  变异验证：让 `locateAppDir` 恒返根 → S10/S11/S12 红；把错误信息改回 `exit=${r.code}` → S14 红；
  空集 `coverage` 改回 1 → GATE 红。全部 `cp` 备份后还原、`diff -q` 逐字节确认。
- **判别**：凡是扫描结果出现"0 文件 / 0 包"，先问**量的是哪个目录**，别急着解释成"工程有问题"。
  同理，凡是 `reason` 里的数字与 `open/coverage` 给人的印象打架，那就是空集合恒等式在作祟
  （`every()` 在 `[]` 上为真、`unresolved=0` 因此"零未判定"、除以自身得 1）——
  **"什么都没做"会通过所有"做完了"的判据**，除非你专门为它写一条。

---

### P-66 【自检/审计】空集合恒等式让"一条都没判"通过了"全部判完"的判据

- **现象**：`triage_plugins.mjs` 在 `graph.packages` 为空时输出
  ```json
  "summary": { "total": 0, "unresolved": 0, "coverage": 1 },
  "gate":    { "open": false, "reason": "全部 0 个条目均有明确结论（T0=0 T1=0 T2=0 T3=0…）" }
  ```
  `open: false` 在说"闸门关着"，`reason` 在说"全部都有明确结论"，`coverage: 1` 在说"满分"。
- **根因**：这段逻辑内联在 `mainFn` 里，四条分支里没有一条专门处理"输入是空的"：
  `unresolved.length === 0` 对空集恒真 → 走进"全部有结论"分支；`coverage` 的三元表达式
  写法 `results.length ? … : 1` 在空集时取 1。**两个恒真式叠在一起，让"没跑"和"全对"同形。**
- **为什么这是本项目的高发形态**：已登记的同类还有
  「`every()` 在空集合上恒真」（D13 上一版）、「断言漏掉的改动刚好是它该防的那个」（D11 上一版）。
  共同点是：**判据对"空输入"没有立场，于是空输入自动获得最有利的结论。**
- **修法**：抽成纯函数 `computeGate2({results, byType, unresolved})`，`emptyScan` 显式为一等公民：
  `coverage` 空集返回 `null`（`null` = 没量到，`1` = 满分，两者绝不能同形），
  `reason` 换成为"没有任何条目可判，上游没扫到东西"的话，`nextAction` 指回阶段 2。
- **断言**：`GATE×4`。★ 关键的一条是**只喂空集合**：
  `[open, emptyScan, coverage] === [false, true, null]`，以及
  `reason` 必须含「没有任何条目可判」且**不得**含「均有明确结论」——
  正向和反向各查一遍，否则改个措辞就能糊过去。
- **变异验证**：把空集 `coverage` 改回 `1` → GATE 红；把 `open` 改回不看 `emptyScan` → GATE 红。
- **判别**：见到 `total: 0` 与 `coverage: 1` 同时出现，一律先怀疑空集合恒等式。
  写聚合判据时，**空输入必须单独写一条分支**，不能靠通用表达式"自然覆盖"。

---

### P-67 【自检/审计】`OptionalMethodChannel` 与跨行构造调用都提不出来 —— 一个标准 MethodChannel 插件被判成「没有通道」

- **现象**：`l3_localsend` 阶段 3 首次跑到真实 T2 输入时，`gen_bridge` 对 `dynamic_color` 输出
  ```json
  "protocol": "none",
  "protocolWhy": "既无 ffiPlugin 声明、无 DynamicLibrary 调用、也无可识别通道 —— 判不出协议，需人工确认",
  "surface": { "channels": [], "nativeCalls": 1, "permissions": [] },
  "gate": { "open": false, "failures": ["C3","C5"],
            "checks": [{"id":"C3","pass":false,"detail":"无 MethodChannel"},
                       {"id":"C5","pass":false,"detail":"缺少解绑，引擎重建后 handler 悬挂"}] }
  ```
  `C3` 说「无 MethodChannel」、`C5` 说「缺少解绑」—— 读起来像**模板写坏了**，
  于是一路去查 `renderPlugin` 的 ArkTS 输出。查不到，因为模板根本没错。
- **复现条件**：插件 Dart 侧用 `OptionalMethodChannel` 构造通道，且通道名被格式化器换到下一行。
  `dynamic_color` 1.8.1 的真实源码（`lib/src/dynamic_color_plugin.dart:8-9`，逐字）：
  ```dart
  static const channel = OptionalMethodChannel(
    'io.material.plugins/dynamic_color',
  );
  ```
- **根因（两处独立缺陷，缺一不可）**：
  1. **类名清单漏了 `OptionalMethodChannel`**。`gen_bridge.mjs` 与 `scan_project.mjs` 的正则都是
     `\b(MethodChannel|EventChannel|BasicMessageChannel)` —— 前面那个 `\b` 在
     `OptionalMethodChannel` 里**不成立**（`MethodChannel` 紧邻字母 `l`），一个字符都匹配不上。
     `OptionalMethodChannel` 不是冷门写法，它是 SDK 的正式 API
     （`platform_channel.dart:628 class OptionalMethodChannel extends MethodChannel`），
     语义只是 `_invokeMethod(missingOk: true)`，**协议与 MethodChannel 完全相同**。
  2. **`scan_project` 的通道提取是逐行跑的**，构造调用与通道名不在同一行 → 一条都抓不到。
     `gen_bridge` 那边用的是 `\(\s*`，`\s` 本身吃换行，所以**它没有跨行问题**；
     两个模块的根因不同，不能套同一个修法。这一点当时差点误判成"两边都要加跨行"。
- **实测证据**（可复跑）：
  ```bash
  # 修前
  node -e 'import("./.agents/skills/flutter-ohos-expert/scripts/gen_bridge.mjs").then(async m=>{
    const t=await (await import("node:fs/promises")).readFile(process.argv[1],"utf8");
    console.log(JSON.stringify(m.extractDartSurface(t).chans));})' \
    ~/.pub-cache/hosted/pub.dev/dynamic_color-1.8.1/lib/src/dynamic_color_plugin.dart
  # → chans: []        ← 0 条通道、0 个方法（真实是 1 通道 / 2 方法）
  # 修后
  # → [{"kind":"MethodChannel","chanClass":"OptionalMethodChannel",
  #     "name":"io.material.plugins/dynamic_color","index":335}]
  #   methods: [["io.material.plugins/dynamic_color",["getCorePalette","getAccentColor"]]]
  ```
  失败不是"少一条日志"，而是**整条判定链错位**：
  0 通道 → `detectProtocol` 无证据 → `PROTOCOL.NONE` → triage 判 T3「空实现」
  → `gen_bridge` 走 T3 分支生成**没有通道的壳** → Gate3 的 C3/C5 因为"根本没有 MethodChannel"而红，
  而失败原因被归到**阶段 3 的模板**上。真实缺口在阶段 2 的提取。
- **修法（三件事，缺一不可）**：
  1. `gen_bridge.mjs` 提出**字面清单**常量
     `CHAN_CLASS = '(?:OptionalMethodChannel|MethodChannel|EventChannel|BasicMessageChannel)'`，
     五处正则（`chRe`/`chIdentRe`/`varRe`/`varIdentRe`/`bareIdentRe`/`inlineRe`）全部改用它。
     `Optional` 放在备选**首位**且不加捕获组 —— 这样 `m[1]` 仍是类名、`m[3]` 仍是通道名，
     **所有下标都不用重排**，改动面被压到最小。
  2. **`kind` 必须归一化**回三值集（`normalizeChanKind()` 去掉 `Optional` 前缀）。
     这一步不是洁癖：下游有 5 处按 `kind` **精确相等**判断，
     其中 `gen_bridge.mjs:2671` 的 `c.kind === 'MethodChannel'` 一旦拿不到，
     `methodChannels` 直接变空数组 → `detectProtocol` 又判回 `NONE` →
     **源码明明提到了通道，却又回到"没有通道可绑"**。与「字段白名单是隐形杀手」同族。
  3. **原始类名单独留 `chanClass` 字段**。归一化不许把"它原本是 Optional"这个事实一起丢掉：
     Optional 对"宿主没注册"是**返回 null 安静降级**，MethodChannel 是抛 `MissingPluginException`。
     鸿蒙侧不接这条通道时两者行为不同，这是迁移决策要看的真实差异。
     同 `dartInterpolatedSuffix` 的教训：「归一化」与「记住原值」必须同时做。
- **断言**：`gen_bridge D16–D20`（5 条）+ `scan_project S18/S19/S16/S17`。
  四条各自独立，**变异测试逐条点名**（每次 `cp` 备份 → 注入 → 跑 → `cp` 还原 → `diff -q` 逐字节确认）：

  | 变异 | 预期红 | 实测 |
  |---|---|---|
  | `CHAN_CLASS` 去掉 `OptionalMethodChannel` | D16–D19 | ✅ D16,D17,D18,D19 红（D20 仍绿，它管反向） |
  | `normalizeChanKind` 改成恒等函数 | 只 D17 | ✅ 只 D17 红 |
  | `chans.push` 去掉 `chanClass` | 只 D18 | ✅ 只 D18 红 |
  | 把不存在的 `OptionalEventChannel` 写进 `CHAN_CLASS` | D20 | ✅ D20 红 |
  | `scan_project` 的 EventChannel 正则写宽 | S19 | ✅ 只 S19 红 |

  精确点名很关键：变异 2 如果连带 D16/D18/D19 一起红，说明那三条在**借力**，不是独立断言。
- **★ 本条最有价值的副产品 —— 断言可以把错误事实固化**：
  `scan_project` 的 S18 第一版要求「`OptionalMethodChannel` / `OptionalEventChannel` **都**要识别」。
  而 `OptionalEventChannel` **在 SDK 里不存在**：
  ```bash
  grep -n '^class Optional' ~/fvm/versions/ohos/oh-3.35.7-release/packages/flutter/lib/src/services/*.dart
  # → platform_channel.dart:628:class OptionalMethodChannel extends MethodChannel
  ```
  只有这一条。我当初是按"既然有 Optional 版 MethodChannel，大概也有 Optional 版 EventChannel"
  的**推测**写的注释和断言，没量过就写进了代码 —— 正是 P-59/P-62/P-63 同族
  「注释里的事实陈述必须来自测量」的第四次复发。
  后果比没有断言更坏：它要求正则写宽，而写宽会**凭空生出通道**
  （`OptionalEventChannel('x/y')` 被当成 EventChannel 进产物 → 生成一个 Dart 侧永不调用的野通道）；
  后来者看到断言是绿的，会以为"这个行为已验证"。
  已改为 S18 只管该认的、**S19 反向管"这个类名不存在时不许认"**。
  判别口诀：**凡是"补了一个类名"的修复，都要配一条"该名字不存在时不许认"的反向断言。**
- **可自动化**：是。`gen_bridge D16–D20` / `scan_project S16–S19`。
- **回归确认（已复核）**：修复后对 `dynamic_color` 1.8.1 直接跑 `extractSurface` + `detectProtocol`，
  判定链从 `protocol=none` + 空 surface 变为：
  ```json
  "surface": { "channels": [{ "name": "io.material.plugins/dynamic_color",
                              "kind": "MethodChannel",
                              "chanClass": "OptionalMethodChannel",
                              "file": "lib/src/dynamic_color_plugin.dart", "line": 9,
                              "methods": ["getCorePalette","getAccentColor"] }],
               "nativeCalls": 1, "permissions": [] },
  "protocol": "method-channel",
  "why": "标准 MethodChannel / EventChannel 协议，套现有 ArkTS 桥接模板",
  "bridgePlan": { "kind": "arkts-method-channel", "pubspecKey": "pluginClass" }
  ```
  **这条复核不需要 `flutter pub deps` 成功**：协议判定只吃 `extractSurface` 的输出
  （`gen_bridge.mjs:2804` 的 `detectProtocol(...)` 三个实参全部来自 `surface`，
  不读 `depsResolved`）。所以 l3 上 `pub deps` 因 git 依赖超时的阻塞（P-65）
  **不妨碍**验证这一处修复 —— 这一点当时想岔了，白白等了一轮 3 分钟的超时重扫。
- **仍未复核**：l3 整条流水线重跑后 Gate3 的 C3/C5 是否转绿。
  这必须等 `flutter pub deps` 能跑通（三个 git 依赖可达）才能拿到完整 graph，
  在此之前**不许对外声称"l3 阶段 3 已打通"**。单包复现成立 ≠ 端到端成立。

---

### P-68 【自检/审计】`new URL(import.meta.url).pathname` 在含空格/中文/Windows 路径下解析出 percent-encoded 路径

- **现象**：Skill 包装在 `~/My Skills/`、`~/技能/` 这类路径下时，阶段 3 的默认 `api-index`
  目录变成 `.../My%20Skills/.../api-index`，`readText` 直接 ENOENT；Windows 上
  `file:///C:/...` 还会变成 `/C:/...`。同一份代码在纯 ASCII 路径的 CI 机器上永远是绿的。
- **复现条件**：默认 `--api-index`（不显式传参），且 Skill 安装路径含空格/中文/盘符。
- **实测证据（可复跑）**：
  ```bash
  node -e "console.log('pathname      :', new URL('file:///tmp/My%20Skills/%E9%B8%BF%E8%92%99/x.mjs').pathname)"
  # → /tmp/My%20Skills/%E9%B8%BF%E8%92%99/x.mjs
  node -e "console.log('fileURLToPath:', require('node:url').fileURLToPath('file:///tmp/My%20Skills/%E9%B8%BF%E8%92%99/x.mjs'))"
  # → /tmp/My Skills/鸿蒙/x.mjs
  node -e "console.log('old dirname   :', require('node:path').dirname(new URL('file:///tmp/My%20Skills/x.mjs').pathname))"
  # → /tmp/My%20Skills          ← 目录名带 %20，必然打不开
  ```
- **根因**：`URL.pathname` 是 URL 编码形态，不是文件系统路径。`shared/utils.mjs` 的
  `isCliEntry` 早已用 `fileURLToPath` 并写了★注释禁止这种写法，但 `gen_bridge.mjs`
  的默认索引解析是**全仓唯一漏网的一处**，且没有任何断言覆盖"安装路径含空格"。
- **修法**：抽 `defaultApiIndexDir(selfUrl)`，内部 `path.dirname(fileURLToPath(selfUrl))`。
  `PATH1` 用含 `%20`/中文的合成 URL 同时检查旧写法确实带 `%20`、新写法必须解码；
  `PATH2` 用真实 `import.meta.url` 证明默认目录存在。变异验证：把实现改回 `pathname` → PATH1 红。
- **判别**：报错路径里出现 `%20`、`%E9` 或 `/C:/`，先查是不是 `URL.pathname` 直取。
- **可自动化**：是。`gen_bridge PATH1/PATH2`。

---

### P-69 【自检/审计】索引 manifest 不记 SDK 版本，"索引与 SDK 错配"无法被机器发现

- **现象**：`api-index/_index-manifest.json` 只有 `generatedAt`、`sdkRoot`、`stats`、`outputs`，
  没有 `apiVersion` / `platformVersion` / `compatibleSdkVersion`。用 API 24 的 SDK 建索引、
  却在 API 26 的工程里做 3b 映射时，`since` / `permission` 判定的基准整体偏移，
  而所有闸门仍然全绿 —— 编译能过，语义全错。
- **复现条件**：换一台机器或换一个 SDK 版本重建索引；消费端不核对 manifest 版本。
- **实测证据（可复跑）**：
  ```bash
  # 旧 manifest（修复前）
  node -e "const m=require('./references/capability-map/api-index/_index-manifest.json'); console.log(Object.keys(m))"
  # → [ 'schema','generatedAt','sdkRoot','apiDirs', ... ]   ← 没有 sdk
  # 新 build_api_index 产物
  node scripts/build_api_index.mjs --sdk "$OHOS_SDK_HOME" --out /tmp/idx --only camera
  node -e "console.log(require('/tmp/idx/_index-manifest.json').sdk)"
  # → { apiVersion:'26', platformVersion:'26.0.0', buildVersion:'26.0.0.105',
  #     compatibleSdkVersion:'26.0.0', displayName:'HarmonyOS 26.0.0',
  #     source:'default/sdk-pkg.json' }
  ```
- **根因**：manifest 被当成"产物清单"，没被当成"索引的版本依据"；消费端
  `gen_bridge.createIndex()` 也不读 manifest。生产端与消费端**都没有版本这一维**。
- **修法**：`build_api_index.mjs` 新增 `parseSdkIdentity()`，按 `sdk-pkg.json` 的 `data` 层优先、
  `oh-uni-package.json` 回退，写入 `sdk` 对象（只写相对 `source`，不写机器绝对路径）；
  `gen_bridge.mjs` 新增 `provenanceOf(manifest, localVersions)`，与本机 SDK 元数据比对，
  不一致时 `versionMatch:false` + 点名两边 API 版本。只告警不阻断（索引可能来自另一台机器）。
- **断言**：`build_api_index A9/A10`（sdk-pkg 优先 / 旧结构 API 20 括号形态）、
  `gen_bridge PROV1–PROV4`（manifest 缺失 / 无 sdk 字段 / 同版本 / 版本不一致）。
- **判别**：manifest 里没有 `sdk.apiVersion`，或它与本机 `sdk-pkg.json` 的 `apiVersion` 不同，
  就**不许**把这次映射的 `since` 判定当成可复核结论。
- **可自动化**：是。`build_api_index A9/A10` / `gen_bridge PROV1–PROV4`。

---

### P-70 【自检/审计】T3 的 `generate-degraded-stub` 动作只写在 triage 里，没有任何脚本实现它（已修复）

- **现象**：一个含 2 个 T3 包（`jni` / `jni_flutter`）的真实工程跑完阶段 3，
  `gen_bridge` 返回 `ok=true`、`generatedCount=0`、`byProtocol={}`、`surface.packages=[]`，
  而 `gate.open=true`（reason 为「骨架校验全通过；L3 缺口 0 条」）。
  磁盘上 `ohos/` 下**没有任何 `jni` 相关文件**。
- **复现命令**：
  ```bash
  # triage 明确规划了这个动作
  node -e "const t=require('$R/triage.json');
    console.log(t.packages.filter(p=>p.type==='T3').map(p=>p.actions.map(a=>a.op)))"
  # → [ [ 'generate-degraded-stub' ], [ 'generate-degraded-stub' ] ]

  # gen_bridge 只认 T2，T3/T0 一个分支都没有
  grep -nE "'T3'|'T0'" gen_bridge.mjs      # → 无命中
  grep -n 'p.type === ' gen_bridge.mjs     # → 只有 p.type === 'T2'
  ```
- **根因**：`gen_bridge.mjs:2896` 只筛 `type === 'T2'`；`T0` 由 `patch_ohos.mjs` 的
  `t0-ohos-deps` 步骤承接（有实现），**唯独 `T3` 的 action 无人消费**。
  `gapCount` 由 `results[].mappings[].level==='L3'` 求和，而 T3 包根本没进 `results`，
  于是缺口恒为 0 —— **空集合让 Gate 变绿**，与 P-57 同族。
- **为什么这是硬缺陷**：`SKILL.md:442` 明确承诺「T3 的空实现要抛带能力名的 `UnimplementedError`，
  不是让它在运行时静默炸成 `MissingPluginException`」。这是本课题**最低承诺**，
  现在等于没兑现：T3 包被静默忽略，真机上仍是 `MissingPluginException`。
- **修法**：`gen_bridge` 增加 T3 分支，按 action 的 `requirement` 生成可诊断桩
  （抛 `UnimplementedError('<能力名>')`），并让 `l3Gaps` 把 T3 包计入缺口数；
  Gate 在「有 T3 包但生成 0 个桩」时必须关闭。
- **可自动化**：是。需补断言：**T3 包存在时必须至少有对应数量的降级桩，否则 Gate 关闭**。

- **修复（2026-11-22，实测）**：`gen_bridge` 增加 T3 分支：
  从插件 Dart 源码 `extractSurface([srcDir])` 提取 MethodChannel/EventChannel，
  用 `renderPlugin({ degraded: true })` 生成 catch-all 桩，任何方法都返回
  `UnimplementedError` + capability 名；提取不到通道则记失败并关闭 Gate。
  回归断言 B7（桩必须 catch-all 抛 UnimplementedError，不得 notImplemented）与
  B8（有 T3 包时生成数必须等于 T3 数）。
  实测 `device_identity_plus`：`t3Count=1, t3Generated=1, generatedCount=1`，
  模拟器 UI 显示 `PlatformException(UnimplementedError, capability not migrated: getDeviceId, ...)`，
  不再出现 `MissingPluginException`。

---

### P-71 【自检/审计】ohpm 建符号链接前不建父目录，报 `00625004 SymLink Dir Failed` / EIO

- **现象**：`flutter build hap` 在 S3 卡死，报
  `Error: 00625004 SymLink Dir Failed` +
  `00613005 ... symlink, code: EIO, details: No such file or directory (os error 2)`。
  目标目录（`oh_modules/.ohpm/@ohos+hypium@1.0.6/oh_modules/@ohos/hypium`）**实际存在且内容齐全**。
- **复现条件**：`ohos/oh_modules/@ohos/` 这个父目录不存在时必现。
  ohpm 直接 `link(目标, oh_modules/@ohos/hypium)`，而它不会先 `mkdir -p oh_modules/@ohos`。
- **修法（手工解药，验证过）**：
  ```bash
  cd <project>/ohos
  mkdir -p oh_modules/@ohos
  ohpm install          # 若仍报错，还要 mkdir -p oh_modules/.ohpm/oh_modules/@ohos
  # → install completed in 0s 295ms
  ```
- **判别**：报 `SymLink Dir Failed` 且 `EIO/ENOENT` 时，**先去 `ls -ld` 报错路径的父目录**，
  不要怀疑 SDK 或工程配置。手工 `ln -s` 到同一目标能成功，就证明不是权限、不是路径特殊字符。
- **可自动化**：是。`build.mjs` 的 S3 前置可加一条「确保 `oh_modules/@ohos` 与
  `.ohpm/oh_modules/@ohos` 存在」，或 parse_errors 把该错误码归到「补父目录后重试」算子。

---

### P-72 【自检/审计】上游 `*_ohos` 适配包的 `oh-package.json5` 声明 `file:libs/flutter.har` 但包内不带该文件

- **现象**：T0 换源到 `path_provider_ohos@2.2.1` / `shared_preferences_ohos@2.2.0` 后，
  S2b 拦下：「`oh-package` 声明 `file:libs/flutter.har` 但文件不存在 —— ohpm 会静默回落 registry
  拉一个未知版本，构建结果取决于那个版本声明了什么」。
- **复现命令**：
  ```bash
  cat ~/.pub-cache/hosted/pub.dev/path_provider_ohos-2.2.1/ohos/oh-package.json5
  # → "dependencies": { "@ohos/flutter_ohos": "file:libs/flutter.har" }
  ls ~/.pub-cache/hosted/pub.dev/path_provider_ohos-2.2.1/ohos/libs/   # → 不存在
  ```
- **根因**：适配包把 har 当"本地依赖"声明，但 pub 包不收二进制，发布时没带 `libs/flutter.har`。
  这是**上游包缺陷**，不是本 Skill 的；S2b 拦得对。
- **修法**：从 SDK 引擎目录复制一份进去（本机实测可用）：
  ```bash
  cp $FLUTTER/bin/cache/artifacts/engine/ohos-arm64-release/flutter.har \
     <pkg>/ohos/libs/flutter.har
  ```
- **判别**：同一包在 `pub-cache` 下**可能有两份**（`pub.dev` 与镜像 `pub.flutter-io.cn`），
  补 har 必须补**实际被解析的那一份**；补错副本时 S2b 会继续报同一句话，容易误判成"修法无效"。
- **可自动化**：部分。S2b 已能检出并给出修法；自动复制需谨慎（会改 pub-cache，属于跨边界写）。

### P-73 【自检/审计】新装 Flutter SDK 不自带 `flutter.har`，Gate3 曾把"从零安装"锁死

- **现象**：新装 oh-flutter SDK（`bin/cache/artifacts/engine` 下只有宿主产物）+ `flutter create --platforms ohos` 出来的新工程，
  跑 `patch_ohos.mjs` 得到 `har.action="unresolved"`、`gate.open=false`，
  reason 为「SDK 下未找到 flutter.har：build.mjs S2 必然拦截」，而 nextAction 却在讲签名——
  从零用户会去修一个并不存在的问题。
- **复现命令**：
  ```bash
  # 刚装好的 SDK：har 数量为 0（har 不是 git 仓库的一部分）
  find <flutter>/bin/cache/artifacts/engine -name flutter.har | wc -l   # → 0

  # 新工程直接跑 patch：旧实现的 Gate3 会关
  node "$SKILL_DIR"/scripts/patch_ohos.mjs --project <fresh_app> --out /tmp/p
  # → gate.open=false, reason="SDK 下未找到 flutter.har…"
  ```
- **根因**：`flutter.har` 由 `flutter precache --ohos` 或首次 `flutter build hap` 下载，
  不在 SDK 仓库里；而流水线顺序是 patch → build，用 har 当 Gate3 硬前置就形成环：
  patch 等 har → har 等 build → build 排在 patch 之后。源码里那条注释也写明"卡在这里会让流程死锁"。
- **修法**：先跑 `flutter precache --ohos`（实测 **8s 补齐 6 个变体**：arm64/x64 × debug/profile/release）；
  patch 已把 har 降级为 warning，Gate3 不再因它关闭，并在 nextAction 里直接给出 precache 命令。
- **判别**：`harCollectionStep.action === 'unresolved'` 且 Gate3 的硬失败**仅此一项** → 就是这个坑；
  若同时有签名/版本失败，仍应按那些错误处理。
- **可自动化**：是。P27（har 缺失不得单独关闸）与 P28（签名失败仍须关闸）为负向/正向成对断言。

### P-74 【自检/审计】`~/.ohos/config` 存在但缺 `material/` 子目录时 SignHap 报 00308018 ENOENT

- **现象**：`flutter build hap` 已产出 107MB 的 unsigned hap，随后在 `:entry:default@SignHap` 失败：
  ```
  Error Code: 00308018 Unknown Error
  ENOENT: no such file or directory, stat '<HOME>/.ohos/config/material'
  ```
- **复现条件**：把已有签名材料只复制 `*.p12` / `*.p7b` / `*.cer` 到新 HOME 的 `.ohos/config`，
  没有复制同级的 `material/` 目录。实测 `material/` 只有 20KB，很容易在"只拷证书"时漏掉。
- **根因**：DevEco 的签名材料不只有三件套；`material/` 是签名工具使用的材料索引，
  SignHap 会直接 `stat` 这个路径，父目录不存在就 ENOENT，错误码却显示为未知错误 00308018。
- **修法**：复制**整个** `~/.ohos/config/`（含 `material/`），或让 DevEco Studio 保存一次 Signing Configs 由它生成。
- **判别**：00308018 + ENOENT 指向 `config/material` → 缺目录，不是证书过期、密码错误或 profile 与 bundleName 不匹配。
- **可自动化**：部分。`doctor` 的 `env.signing.materials` 目前只看目录是否存在，可补一条"material 子目录"检查。

### P-75 【自检/审计】DevEco Code 每次工具调用是新 shell，`export` 不跨命令保留 → patch 选到没有 har 的 Flutter SDK

- **现象**：在 DevEco Code 里让 agent 跑四阶段。第一条命令 export 了
  `PATH=<目标 Flutter>/bin:$PATH`，doctor 正确；后续 triage/patch 只 export 了
  `SKILL_DIR` 与工程根。patch 的 `resolveFlutter()` 在 PATH 里找不到 flutter，
  回落到 `~/fvm/versions/nutpi/3.50.0+ohos-1.0.0`（版本最高），而该 SDK 没有
  `flutter.har` → `harRequiredApi=null` → `compatibleSdkVersion` 按候选最低 API 选成
  `6.0.0(20)`。
- **复现命令**：
  ```bash
  cd <project>
  # A. 不内联 PATH（模拟"上一条 export 丢失"）
  node "$SKILL_DIR"/scripts/patch_ohos.mjs --project . --triage .flutter-ohos/triage.json --out /tmp/a
  # → sdk.compatibleSdkVersion="6.0.0(20)", sdk.harRequiredApi=null
  # → warnings: 当前 Flutter（fvm:nutpi/3.50.0+ohos-1.0.0…）下读不到 flutter.har…

  # B. 每条命令内联 PATH
  PATH=<目标 Flutter>/bin:$PATH OHOS_SDK_HOME=/Applications/DevEco-Studio.app/Contents/sdk     node "$SKILL_DIR"/scripts/patch_ohos.mjs --project . --triage .flutter-ohos/triage.json --out /tmp/b
  # → sdk.compatibleSdkVersion="6.1.1(24)", sdk.harRequiredApi=24，warnings=[]
  ```
- **根因**：DevEco Code 的 shell 工具每次调用是独立进程，不保证继承上一条命令的 `export`；
  而 Skill 文档默认"在一个 shell 里 export 一次"。fvm 里版本号最高的 SDK 未必有 ohos
  engine 产物，于是"选最新"反而选到不可用的那一套。
- **修法**：每条命令都在**同一行内联** `PATH` / `OHOS_SDK_HOME` / `PUB_CACHE`，
  或写 `env.sh` 并在每条命令前 `source`。patch 已新增 warning：读不到 har 时明确打印
  当前 Flutter 的 source/path 与降级后的 API，避免静默选错。
- **判别**：patch 的 warnings 出现「当前 Flutter（…）下读不到 flutter.har：compatibleSdkVersion
  只能按候选最低 API 选择（本次 6.0.0(20)）」——不是 SDK 装错了，是这条命令的 PATH 不对。
- **可自动化**：部分。warning 已固化；`resolveFlutter()` 仍按版本/HTTPS/setup 打分，
  未把"该 SDK 是否有 har"纳入评分，这是下一步可改进项。

### P-76 【自检/审计】联邦 hub 被判 T2 `generate-bridge`，桥接生成到主包不会注册

- **现象**：`image_picker 1.2.4` 是联邦 hub，主包 `platforms` 只有
  android/ios/linux/macos/web/windows 的 `default_package`，没有 ohos，主包自身也没有
  android/ios/ohos 目录；triage 却判 `T2, action=generate-bridge`。
  `gen_bridge` 会把 ArkTS 桥接写进 `image_picker` 主包，而主包没有 `platforms.ohos`，
  生成物不会被引擎注册，真机仍是 `MissingPluginException`。
- **复现命令**：
  ```bash
  flutter create --platforms ohos ip_app && cd ip_app
  flutter pub add image_picker
  node "$SKILL_DIR"/scripts/scan_project.mjs --project .
  node "$SKILL_DIR"/scripts/triage_plugins.mjs --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json
  # 旧结果：image_picker T2, action=generate-bridge
  ```
- **根因**：联邦 hub 没有 ohos 实现时，旧逻辑继续走 T2 分支；
  `image_picker_ohos` 在 pub.dev 不存在（404），没有候选可走 T0 unintegrated-union，
  于是被当成普通原生插件，错误地要求在主包生成桥接。
- **修法**：
  1. triage 增加 `federatedHubAction()`：hub 无 ohos 且无候选 → T2 +
     `create-ohos-implementation-package`（依赖 `<name>_ohos`），禁止 `generate-bridge`；
  2. 主包已声明 `platforms.ohos` → PRE0.6 直接判 T0 integrated-union；
  3. gen_bridge 跳过 hub，Gate 关闭并输出"需新建 `<name>_ohos` 实现包"；
  4. 测试：triage 39 条、gen_bridge 89 条，覆盖 hub 无 ohos / 主包已声明 ohos 两向。
- **判别**：triage 的 `decidedBy=federated-hub-without-ohos` + action
  `create-ohos-implementation-package` 是正确结论；若仍出现 `generate-bridge`，就是这个坑。
- **可自动化**：是。联邦 hub 测试与 `needsOhosImplementationPackage()` 断言已固化。

### P-77 【自检/审计】设备标识插件被误判 T3：com/example 源码被过滤 + OAID 能力未入库

- **现象**：`device_identity_plus 1.1.1` triage=T3（no-capability），
  `surface.nativeCalls=[]`；但 Android 源码里明确有
  `Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID)`。
  HarmonyOS 实际有 OAID（`@ohos.identifier.oaid`），不是无对应能力。
- **复现命令**：
  ```bash
  devecocli docs search OAID
  devecocli docs read '.../js-apis-oaid'
  # → import { identifier } from '@kit.AdsKit'; identifier.getOAID(): Promise<string>
  # → permission: ohos.permission.APP_TRACKING_CONSENT
  ```
- **根因 1（源码被漏扫）**：`extractSurface()` 的 `isProductPath`
  用 `/[\\/](example|test|...)[\\/]/` 排除路径，把
  `android/src/main/kotlin/com/example/...` 也排除了 —— `com.example` 是正常包名，
  不是插件的 `example/` 工程。于是 Kotlin 文件根本没进 `matchSystemApi`。
- **根因 2（能力未入库）**：triage 的 `SYSTEM_API_PATTERNS` 没有 `Settings.Secure`，
  gen_bridge 也没有 OAID 锚点；API 索引里其实已有 `identifier.oaid.getOAID`。
- **修法**：
  1. 路径过滤改为**相对包根**判定：只排除根下的 `example/` 与任意层级的
     `build/node_modules/test/integration_test`，不排除 `com/example/...`；
  2. triage/gen_bridge 增加 `Settings.Secure` 识别；
  3. 新增 OAID 锚点 `A-OAID` → `identifier.oaid.getOAID`，
     `kitAlias('AdsKit','identifier.oaid')='identifier'`；
  4. 新增 `references/capability-map/device-identity.yaml`。
- **实测**：triage 变 T2（nativeCalls=1）；gen_bridge 映射 L2/A-OAID；
  模拟器 UI 显示 `OK\n00000000-0000-0000-0000-000000000000`（未授权时 OAID 为全 0），
  不再出现 `MissingPluginException`。
- **判别**：设备标识类插件判 T3 前，必须先 `devecocli docs search OAID`；
  Android `ANDROID_ID` / iOS IDFV 的鸿蒙对应是 OAID，不是"无能力"。
- **可自动化**：是。路径过滤、Settings.Secure、A-OAID 均有自检断言。

### P-78 【真机】社区 `_ohos` 适配包按旧 Pigeon 类型 ID 编码，升级主包后 `FormatException: Message corrupted`

- **现象**：`wakelock_plus 1.8.2` + `wakelock_plus_ohos 0.0.3`（放宽 SDK 后）编译通过，
  运行时 `WakelockPlus.enable()` 抛 `FormatException: Message corrupted`，
  无 `MissingPluginException`，日志也不指向 Pigeon。
- **复现条件**：适配包按旧版 Pigeon 生成，主包 platform interface 升级到 Pigeon 28。
  旧适配包写 IsEnabledMessage=128、ToggleMessage=129；新主包为 129/130。
  ArkTS 侧 `readValueOfType(type)` 收到的是 int8：0x80=-128、0x81=-127、0x82=-126。
- **修法**：
  1. fork 适配包，放宽 `environment.sdk`；
  2. 对照主包 `messages.g.dart` 的 `_PigeonCodec`：
     - ToggleMessage 129（int8 -127）
     - IsEnabledMessage 130（int8 -126）
  3. `readValueOfType` 同时匹配正数与负数；
  4. `writeValue` 写回新类型 ID；
  5. path 依赖指向 fork，构建后真机调用 API。
- **实测**：修正后 UI 显示 `OK / enabled=true`，无 `FormatException`、无 `MissingPluginException`。
- **判别**：编译过、通道名对、但运行时 `Message corrupted` → 先比对 Pigeon 类型 ID，
  不要怀疑通道注册或权限。
- **可自动化**：部分。类型 ID 需对照主包生成的 codec；fork 后必须真机验证。
### P-79 【自检/审计】Gate 1 用代理指标代替能力判据，在 HarmonyOS PC 上误杀可用环境

- **现象**：HarmonyOS PC（API 26 / 2in1）上 `flutter build hap` 与 `ohos-local` 装机冷启都成功，
  但 `doctor.mjs` 的 `summary.gateOpen=false`，`criticalFailed=["env.arch","env.flutter.source"]`：
  - `env.arch`：`openharmony/arm64 不支持官方模拟器`；
  - `env.flutter.source`：`repositoryUrl 是 SSH 形式，会让 flutter_tools 依赖解析失败`。
- **复现条件**：宿主 `process.platform === "openharmony"`，且 SDK 仓库 remote 为 SSH 形式
  （本次实测 remote 形如 `git@<host>:oh-flutter/flutter_flutter.git`）。
- **根因（同一类错误的两处实例）**：判据测的是**代理指标**，不是**真实能力**。
  1. `env.arch` 把「官方模拟器是否受支持」当成「能否运行 hap」。HarmonyOS PC 的宿主**本身就是目标设备**，
     `flutter devices` 直接报 `ohos-local`，模拟器支持与否与它无关。
  2. `env.flutter.source` 把 `flutter.version.json` 的 `repositoryUrl` 当成 pub 依赖解析的输入。
     实测该 SDK 的 `packages/flutter_tools/pubspec.yaml` **不含任何** SSH 依赖，
     `flutter pub get` / `flutter build hap` 全部成功 —— E2 的真正根因是 pubspec 里的 git URL，
     不是 remote 的显示形式。
- **判别**：
  ```bash
  node "$SKILL_DIR"/scripts/doctor.mjs --project <dir> --json-only   # 看 criticalFailed
  flutter devices                                                    # 有 ohos-local 即宿主可承载
  grep -n "git@\|ssh://" <flutter-sdk>/packages/flutter_tools/pubspec.yaml   # E2 只看这里
  ```
  本次实测：`flutter devices` → `ohos-local • ohos-arm64 • HarmonyOS 7.0.0.109 (API 26)`；
  `grep` 退出码 0 但无输出（pubspec 干净）；`flutter build hap --debug` 成功。
- **修法**：
  1. 主机形态改为三分法 `native-ohos / emulator / unsupported`，HarmonyOS 本机直接通过；
  2. `env.flutter.source` 拆分两件事：pubspec 内有 SSH git 依赖 → `fail`（critical）；
     remote 是 SSH 但 pubspec 干净 → `warn`（非阻塞，仅提示换机需凭据）；
  3. 磁盘检测补 `fs.statfsSync` 兜底：HarmonyOS toybox 的 `df -k` 只输出表头，
     旧实现因此 `skip`，而 statfs 实测读到 275.9 GB。
- **实测**：修后 `gateOpen=true`，`criticalFailed=[]`；
  `doctor.mjs --self-test` 由 17 条增至 20 条（D18 主机三分法 7 例、D19 df 表头负例 + statfs 正例、
  D20 SSH remote 干净 pubspec 与脏 pubspec 正负例），全绿。
- **可自动化**：是（D18 / D19 / D20）。

### P-80 【自检/审计】自检断言硬编码开发机路径，换到 HarmonyOS PC 后 3 条假红

- **现象**：在 HarmonyOS PC（API 26 / 2in1）上 `node scripts/shared/utils.mjs --self-test`
  报 `ok=false / 84 条中 3 条失败`：
  `U15 api20=undefined`、`U17 26=undefined 24=undefined`、`U18 apis=26 lowest=26`。
  同一份代码在 `git HEAD`（未改动）上复跑结果完全相同 —— **不是改动引入的回归**。
- **复现条件**：非开发机（无 `/Applications/Deveco-Studio.app/Contents/sdk`、
  无 `~/Library/OpenHarmony/Sdk`、无 `~/.ark-cli/runtime/sdk`）。
- **根因**：U15/U17/U18 直接读开发机的三处固定路径，断言实际上在测
  「测试机恰好装了哪几套 SDK」，而不是「给定布局 → 解析结果」。
  这与 U14 自己声明的「环境无关版」原则自相矛盾：一套自检若换机即红，
  团队会训练自己忽略红色，等于把断言废掉。
- **判别**：
  ```bash
  node "$SKILL_DIR"/scripts/shared/utils.mjs --self-test   # 换机后 U15/U17/U18 是否全红
  git stash && node "$SKILL_DIR"/scripts/shared/utils.mjs --self-test   # 与改动前一致 = 环境问题
  ```
- **修法**：用 `mkdtemp` 合成三套布局（旧结构 `20/ets/oh-uni-package.json`、
  新结构 `24|26/sdk-pkg.json` + `openharmony/`、空壳 `28/`），
  U15/U17/U18 全部改读合成夹具；U16 的空目录反证也改用临时空目录。
  断言条数不变（仍 84），但任何机器结果一致。
- **实测**：修后 `utils.mjs --self-test` → `ok=true / 84 条 / fail=0`；
  `selftest_all.mjs` → `totalAssertions=481, totalFail=0`（当轮实测值；后续新增断言后总数已增长）。
- **可自动化**：是（U15–U18 自身）。

### P-81 【自检/审计】判型把整张依赖图当鸿蒙可达图，Gate 2 被一个只跑 Android 的包卡死

- **现象**：在插件实验工程（`path_provider` + `shared_preferences` + `url_launcher` +
  `battery_plus` + `device_info_plus` + `intl`，前三个另加 `_ohos` 适配包）上跑阶段 2，
  `gate.reason` 是 `1 个依赖未判定：jni_flutter` —— 而 `jni_flutter` 唯一的引入方是
  `path_provider_android`（判型本身已正确判成 `T-PLAT 不参与鸿蒙化`）。
  同一次运行里在线检索把 `jni_flutter` 判成 `T3 鸿蒙无此能力·显式降级`，
  于是阶段 3 会拿到一个"要降级"的包，而它在鸿蒙上根本不会被注册。
- **复现条件**：任何联邦插件工程 —— 主包 + 非 ohos 平台实现包 +
  该实现包独有（其它平台都不要）的子依赖。`path_provider_android → jni_flutter / jni`
  是最小复现。
- **根因**：判型对 `project-graph.json` 里的每个包都要求给结论，但"要不要鸿蒙化"
  这个问题只对**鸿蒙构建图里存在的包**成立。鸿蒙构建只注册 `platforms` 含 `ohos`
  的插件实现，`*_android` 的实现包连同它独占的子依赖根本不在构建图里。
  于是同一个包既要"不参与鸿蒙化"（因为它是 Android 实现），又因为"搜不到鸿蒙版"
  被挂成待定或 T3 —— 两条判据各说各话。
- **判别**：
  ```bash
  node "$SKILL_DIR"/scripts/triage_plugins.mjs --graph <dir>/.flutter-ohos/project-graph.json --offline
  # 关注 gate.reason 里的包名，用 pubspec 的 dependencies 反查引入方：
  node -e 'const g=require("<dir>/.flutter-ohos/project-graph.json");console.log(g.packages.filter(p=>p.pluginImplements).map(p=>p.name+" implements "+p.pluginImplements).join("\n"))'
  ```
  被挡住的包若只出现在"`pluginImplements` 且 platforms 不含 ohos"的实现包的依赖里，
  它就是鸿蒙不可达，不该拦 Gate 2。
- **修法**：
  1. 新增 `computeOhosReachable`：从应用直接依赖出发 BFS，遍历**跳过** T-PLAT 且
     platforms 不含 `ohos` 的平台实现包，并把被挡住的引用链记进 `blockedPaths`
     （如 `path_provider → path_provider_android → jni_flutter`）；
  2. 新增 `reclassifyUnreachable`：不可达的 `T0 / T2 / T2? / T3` 改判 `T-UNREACH`，
     原判定连同 `gap`/`blockers` 存进 `superseded`，引用链存进 `blockedPath`；
     `T1`（结论与动作都是 no-op）与 `T-PLAT` / `T-NA` 只补 `ohosReachable` 标记，不改类型；
  3. 边不全（任一包 `pubspec.yaml` 读不到）时**不推断**：缺一条边就可能把整棵子树
     误判成不触达，而 `T-UNREACH` 是结论，判错比"待定"更危险。
- **实测**（插件实验工程，83 个依赖条目）：
  - 离线：`jni`、`jni_flutter` → `T-UNREACH`，Gate 仍因 5 个真正未检索到的依赖关闭
    （没有借新规则把闸门放水）；
  - 在线：`T3=2` 归零、`T-UNREACH=2`、`T0=5`，`gate.open=true`；
  - `triage_plugins.mjs --self-test` 由 40 条增至 49 条（UNREACH 组：改判正例、
    引用链证据、T3 改判、直接依赖仍拦闸门、无 `isDirect` 不推断、T-PLAT 带 ohos 仍可达、
    T-PLAT 类型不被改、边不全不推断、pubspec 边解析），全绿。
- **可自动化**：是（UNREACH 组 9 条 + `selftest_all.mjs` 计数守卫）。

### P-82 【真机】`shared_preferences_ohos` 只实现 legacy 面，`SharedPreferencesAsync` 运行期抛 instance 未设置

- **现象**：同一台 HarmonyOS PC、同一次 `flutter run` 中，
  `SharedPreferences`（legacy）读写全绿，但 `SharedPreferencesAsync()` 构造即抛：
  ```
  flutter: [PROBE] FAIL shared_preferences.async :: StateError: Bad state: The SharedPreferencesAsyncPlatform instance must be set.
    #0      new SharedPreferencesAsync (package:shared_preferences/src/shared_preferences_async.dart:24:7)
  flutter: [PROBE] SUMMARY ok=7 fail=1 total=8
  ```
- **复现条件**：`shared_preferences: 2.5.6` + `shared_preferences_ohos: 2.2.0`，调用任意
  `SharedPreferencesAsync` 方法（构造时就失败，尚未走到通道）。
- **根因**：主包 2.5.x 的 platform_interface 有两个入口：
  `SharedPreferencesStorePlatform`（legacy）与 `SharedPreferencesAsyncPlatform`（新 Async API）。
  适配包 2.2.0 的 Dart 实现只 `extends SharedPreferencesStorePlatform`，
  整包没有任何 Async 实现：
  ```bash
  grep -rn "Async" ~/.pub-cache/hosted/pub.flutter-io.cn/shared_preferences_ohos-2.2.0/lib
  # 退出码 1，零命中
  ```
  因此注册器只设置了 legacy 实例；`SharedPreferencesAsyncPlatform.instance` 保持 `null`。
- **判别**：
  ```bash
  node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程根> --out /tmp/adapter.json
  # shared_preferences → verdict=surface-gap, missingInterfaces=["SharedPreferencesAsyncPlatform"]
  ```
  只看版本号或“legacy 用例全绿”都会漏掉这一面 —— 旧 API 通过不证明新 API 存在。
- **修法**：
  1. 短期：工程只用 `SharedPreferences` legacy API，并在迁移报告中显式标注 Async 不支持；
  2. 需要 Async：在适配包里补 `SharedPreferencesAsyncPlatform` 实现并设置 `instance`，
     或换一个已覆盖该接口的适配源；
  3. 阶段 2 必须先跑 `audit_adapter_surface.mjs`，`surface-gap` 不得当作 T0 完成。
- **实测**：修前 8 项探针 `ok=5 fail=3` → 补上 battery/device_info 适配后 `ok=7 fail=1`，
  唯一失败稳定复现为上述 Async 异常；legacy 读写连续多轮均 `match=true`。
  2026-11-25 解锁屏幕后重跑 `/tmp/plugin_lab_run6.log`，仍为 `ok=7 fail=1`，失败项与栈完全一致
  （说明不是锁屏/偶发，而是适配包的稳定缺口）。
- **可自动化**：是（`audit_adapter_surface.mjs` A5/A6 + 工程级 `surface-gap`）。

### P-83 【真机】`device_info_plus_ohos 0.0.8` 的 pubspec 打包缺陷：lints 进了运行依赖、接口包差一代

- **现象**：把 `device_info_plus: ^13.3.0` 与 `device_info_plus_ohos: 0.0.8` 放一起，
  `flutter pub get` 连续被两道约束挡住：
  ```
  Because di_conflict depends on device_info_plus_ohos 0.0.8 which depends on flutter_lints ^2.0.0,
  flutter_lints ^2.0.0 is required.
  So, because di_conflict depends on flutter_lints ^6.0.0, version solving failed.
  ```
  把宿主 lints 降到 `^2.0.3` 后，第二道才露出来：
  ```
  Because every version of device_info_plus_ohos depends on device_info_plus_platform_interface ^7.0.0
  and device_info_plus >=13.1.0 depends on device_info_plus_platform_interface ^8.1.0,
  device_info_plus_ohos is incompatible with device_info_plus >=13.1.0.
  ```
- **复现条件**：主包 `>=13.1.0` + 适配包 `0.0.8`；宿主用较新的 `flutter_lints`。
  适配包 pubspec 的 `dependencies:` 段同时写着
  `device_info_plus_platform_interface: ^7.0.0` 和 `flutter_lints: ^2.0.0`
  （后者本应是 `dev_dependencies`）。
- **根因**：适配包把 lint 工具当运行期依赖发布，且接口包约束停留在 7.x；
  主包 13.1.0 起已要求 8.1.0。两个约束都没有交集，属于**安装期**失败，不是运行期缺面。
- **判别**：
  ```bash
  sed -n '/^dependencies:/,/^dev_dependencies:/p' \
    ~/.pub-cache/hosted/pub.flutter-io.cn/device_info_plus_ohos-0.0.8/pubspec.yaml
  # 同时看到 flutter_lints 与 device_info_plus_platform_interface
  ```
  `audit_adapter_surface.mjs` 对这对包输出 `verdict=install-blocked`，
  `dependency.compatible=false` 并带两侧约束原文。
- **修法**（实测可用，无需改适配包源码）：
  1. 主包降到 `device_info_plus: ^12.4.0`（其接口包要求与 7.x 有交集）；
  2. 宿主 `pubspec_overrides.yaml` 写 `flutter_lints: ^6.0.0`，抵消适配包误放的运行期 lints；
  3. 重新 `flutter pub get`，再跑真机探针。
  > ★ 2026-11-26 补充：这条路要降主包 + 降宿主 dev 依赖，代价较大。若主包是 13.x，
  > **优先换同代适配包** `device_info_plus_harmonyos 13.3.0`（只改一行依赖，主包不动），
  > 见 P-215。只有找不到同代适配包时才用上面这条降级路线。
- **实测**：修后 `device_info_plus.platform=ohos`，`keys=[manufacture,softwareModel,featureVersion,productSeries,brand,seniorVersion]`；
  8 项探针由 `ok=6 fail=2` 变为 `ok=7 fail=1`（剩余失败是 P-82）。
- **可自动化**：是（`audit_adapter_surface.mjs` A11–A13 的约束交集断言 + `install-blocked`）。

### P-84 【真机】`battery_plus_ohos 0.0.3` 版本号大幅落后、Dart 文件 0 字节，却靠同名通道正常工作

- **现象**：`battery_plus 7.1.2` + `battery_plus_ohos 0.0.3`，适配包不是联合插件、
  `lib/battery_plus_ohos.dart` 为 0 字节、pubspec 的 `sdk` 上界还是 `<3.0.0`，
  但真机探针连续两轮全绿：
  ```
  flutter: [PROBE] OK   battery_plus :: level=100 state=full
  ```
- **复现条件**：宿主直接依赖两个包（不 override 主包、不改主包 pubspec），
  跑 `Battery().batteryLevel` / `batteryState`。
- **根因**：主包的 `BatteryPlatform` 默认实例 `MethodChannelBattery` 使用
  `dev.fluttercommunity.plus/battery`；适配包的 ArkTS 插件注册了**同名 MethodChannel**
  并实现 `getBatteryLevel` / `getBatteryState`。Dart 侧不需要继承接口，通道对上就能工作。
  版本号 7.x 与 0.x 属于两套独立发版序列，不能直接比较。
- **判别**：
  ```bash
  wc -c ~/.pub-cache/hosted/pub.flutter-io.cn/battery_plus_ohos-0.0.3/lib/battery_plus_ohos.dart
  # 0
  node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程根>
  # battery_plus → verdict=channel-compatible,
  # sharedChannels=["dev.fluttercommunity.plus/battery"]
  ```
  若只按“适配包版本落后 → 不可采用”拦截，会把一个真机可用的适配判死。
- **修法**：宿主 pubspec 直接追加 `battery_plus_ohos` 依赖；
  不改主包、不用 `dependency_overrides`。阶段 2 用通道审计确认同名后再放行。
- **实测**：lab 中 `battery_plus_ohos: ^0.0.3` 直接加入 dependencies 后，
  `level=100 state=full`；未对 `battery_plus` 做任何 override。
- **可自动化**：是（`audit_adapter_surface.mjs` A7 + triage 的
  `ohos-adapter-package` / `patch-main-pubspec` 动作）。

### P-85 【真机】`wakelock_plus_ohos 0.0.3` 通道名对得上、Pigeon 类型 id 却差一代：报 `Message corrupted`

- **现象**：`wakelock_plus 1.8.2` + `wakelock_plus_ohos 0.0.3`，通道注册成功、没有
  `MissingPluginException`，第一次读状态就抛：
  ```
  flutter: [PROBE] FAIL wakelock_plus.cycle :: FormatException: FormatException: Message corrupted
    #0      StandardMessageCodec.readValueOfType (package:flutter/src/services/message_codecs.dart:536:9)
  ```
  同一 hvigor 日志里能看到两套通道都注册上了（适配包同时声明了旧名与新名）：
  ```
  Setting handler for channel 'dev.flutter.pigeon.WakelockPlusApi.isEnabled'
  Setting handler for channel 'dev.flutter.pigeon.wakelock_plus_platform_interface.WakelockPlusApi.isEnabled'
  ```
- **复现条件**：`await WakelockPlus.enabled;`（任一 API 只要回包带 `IsEnabledMessage` 就炸）。
- **根因**：适配包用的是旧版 Pigeon 生成代码（`IsEnabledMessage=128`、`ToggleMessage=129`），
  `wakelock_plus_platform_interface 1.7.0` 已改成 `ToggleMessage=129`、`IsEnabledMessage=130`。
  请求方向 129 恰好同为 Toggle 所以能进业务方法；回包写 128，Dart 的 `StandardMessageCodec`
  不认识 128 这个类型 → `Message corrupted`。另外 ArkTS 侧 `readValueOfType` 拿到的是
  **int8 有符号值**（0x82 = -126），只 `case 128/129` 永远匹配不到 130。
- **判别**（不改代码先判）：
  ```bash
  grep -n "writeUint8(1[23][0-9])" ~/.pub-cache/hosted/pub.flutter-io.cn/wakelock_plus_platform_interface-*/lib/messages.g.dart
  # 129 → ToggleMessage, 130 → IsEnabledMessage
  grep -n "writeInt8\|case this.getByte" <适配包>/ohos/src/main/ets/components/plugin/WakelockApi.ets
  # 适配包仍写 128/129 → 协议代差
  ```
  报错是 `FormatException: Message corrupted` 而不是 `MissingPluginException`/`channel-error`，
  说明通道已通、错在 **codec**，此时不要再查注册。
- **修法**（fork 适配包，不动主包）：
  1. `environment.sdk` 改 `>=3.0.0 <4.0.0`（原 `>=2.19.6 <3.0.0`）；
  2. `writeValue` 的 id 改 `ToggleMessage=129`、`IsEnabledMessage=130`；
  3. `readValueOfType` 先归一化：`type < 0 ? type + 256 : type`，再 `switch` 129/130；
  4. `pubspec.yaml` 用 path 依赖指向 fork。
- **实测**：fork 后同一条探针
  `before=false afterEnable=true afterDisable=false`，日志无 FormatException。
  改前改后都跑了完整 `flutter run`（非热重载——ArkTS 改动必须重装）。
- **可自动化**：是（静态部分）。`audit_adapter_surface.mjs` 会同时提取
  主包 `messages.g.dart` 的 `buffer.putUint8(<id>)` 与适配包 `writeInt8(...)`
  类型 id，同名类型 id 不一致直接判 `codec-type-mismatch` 并让项目级 `ok=false`
  （自检 A14 负向：130/128 必须红；A15 正例：ArkTS `-126` 归一化后等于 130 不误报）。
  归一只解决"读得到"，不解决"代差"——id 对不上仍要按上面修 fork。


### P-86 【自检/审计】Pigeon 通道名经变量拼接，适配面审计漏抓后把正常适配误判 `surface-gap`

- **现象**：`plugin_lab2` 真机探针 `wakelock_plus.cycle` 已通过
  （`before=false afterEnable=true afterDisable=false`），但
  `audit_adapter_surface.mjs` 仍报 `wakelock_plus` 为 `surface-gap`
  （`sharedChannels=[]`、`missingInterfaces=['WakelockPlusPlatformInterface']`），
  `ok=false`。
- **复现条件**：Pigeon 生成的 `messages.g.dart` 把通道名存进变量再传给
  `BasicMessageChannel`：
  ```dart
  final pigeonVar_channelName =
      'dev.flutter.pigeon.<pkg>.<Api>.<method>$pigeonVar_messageChannelSuffix';
  final pigeonVar_channel = BasicMessageChannel<Object?>(
    pigeonVar_channelName, pigeonChannelCodec, ...
  );
  ```
  `extractBasicChannels` 只取构造实参里的字符串字面量，实参是标识符 → 返回空。
  主包侧又只有 `wakelock_plus_macos` 这类非 OHOS 通道，导致 `shared=[]`。
- **根因**：通道名提取只认"构造调用里的字面量"，没覆盖 Pigeon 的
  `变量 + $suffix` 形态。适配包的 ArkTS 侧写的是字面量，所以只有主包侧漏，
  形成"单边有、双边对不上"的假缺口。
- **判别**：
  ```bash
  node scripts/audit_adapter_surface.mjs --project <工程> --out /tmp/a.json
  # sharedChannels=[] 且 pigeonTypes 两侧都有 → 先查主包 messages.g.dart 的通道写法
  grep -n "pigeonVar_channelName" ~/.pub-cache/hosted/pub.flutter-io.cn/<pkg>_platform_interface-*/lib/messages.g.dart
  ```
- **修法**：新增 `extractPigeonChannels`，直接抓 `dev.flutter.pigeon.` 前缀的
  字符串字面量（`$suffix` 默认展开为空，截到 `$` 即实际通道名），并把它并入
  主包 / 适配包两侧的通道集合。
- **实测**：修复前 `surface-gap / shared=0`；修复后
  `channel-compatible / shared=2`（toggle + isEnabled），项目级 `ok=true`，
  与真机探针结果一致。自检 A16 锁定变量拼接、`$suffix` 截断与注释排除。
- **可自动化**：是。`node scripts/audit_adapter_surface.mjs --self-test` A16。

---

### P-87 【真机】ArkTS `async onMethodCall` 内抛错没转 `result.error`，Dart Future 悬挂到超时

- **现象**：`plugin_lab3` 探针输出
  `[PROBE] FAIL network_info_plus.wifi :: TIMEOUT after 12s`。
  既不是 `MissingPluginException`，也不是 `PlatformException`，hilog 里也没有
  `channel-error`。
- **复现条件**：宿主 `module.json5` 未声明 `ohos.permission.GET_WIFI_INFO`；
  `network_info_plus_ohos` 的 `onMethodCall` 是 `async`，内部
  `wifiManager.getIpInfo()` 抛 `BusinessError`（201 permission denied），
  实现没有 `try/catch`，异常被 async 函数吞掉，`result` 永远不回调。
- **根因**：MethodChannel 的契约是"每个分支必须恰好回调一次 result"。
  未捕获异常不会变成平台错误回包，Dart 侧只看到一个永不完成的 Future，
  表现就是"通道已通但超时"——最容易和"桥接没注册"混淆。
- **判别**：
  1. 超时且日志无 `MissingPluginException`/`channel-error` → 通道注册没问题；
  2. 对照实现文件看 `onMethodCall` 是否 `async` 且无 `try/catch`；
  3. 同一时刻 hilog 里通常能找到原始 `BusinessError`（如 201）。
- **修法**（fork 适配包，不动主包）：
  ```ts
  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    try { /* 原逻辑 */ } catch (err) {
      result.error('NETWORK_INFO_ERROR', (err as BusinessError).message,
                   (err as BusinessError).code);
    }
  }
  ```
  修后同一条探针输出 `ip=192.168.3.62 name=37-1001 bssid=f2:06:06:55:dd:4a`，
  无超时。
- **可自动化**：部分。运行时判据（超时 + 无 channel-error + 有平台异常日志）
  可写进探针；"async onMethodCall 缺 try/catch"可做静态提示，但存在合法委托分支，
  暂不升为硬判据。

### P-88 【真机】插件所需 system_grant 权限必须在宿主 `module.json5` 声明：编译通过、运行期 201

- **现象**：`network_info_plus` 所有方法超时；`sensors_plus` 的 EventChannel
  报 `PlatformException(error, Permission denied., null, null)`。
  两次都是 `flutter build hap` 成功、安装成功、启动成功，只在调用插件 API 时失败。
- **复现条件**：`plugin_lab3` 的 `ohos/entry/src/main/module.json5` 只带模板默认权限
  （`ohos.permission.INTERNET`），没有
  `ohos.permission.GET_WIFI_INFO` / `ohos.permission.ACCELEROMETER`；
  两个适配包的 HAR `module.json5` 也没有声明这两个权限。
- **根因**：OpenHarmony 的权限按应用（HAP）维度授权，宿主清单没声明的
  system_grant 权限，插件代码调用对应系统 API 时直接 201 拒绝。
  ArkTS 编译期不校验权限，所以"编译过"完全不代表"能调用"。
- **判别**：hilog 出现 `Permission denied` 或错误码 201；或探针超时后按 P-87 查到
  原始 `BusinessError.code=201`。`hdc shell atm dump -t permission` 可核对
  应用已获权限清单。
- **修法**：在宿主 `ohos/entry/src/main/module.json5` 的 `requestPermissions` 里补：
  ```json5
  { "name": "ohos.permission.GET_WIFI_INFO" },
  { "name": "ohos.permission.ACCELEROMETER" }
  ```
  两者都是 system_grant，不需要运行时弹窗。**配置变更必须重新 build + install**，
  热重载不会生效。修后 sensors 探针从 `events=0` 变为 `events=19 in 2500ms`。
- **可自动化**：部分。可静态列出插件源码引用到的系统 API 所需权限并与宿主清单比对，
  目前由 `references/capability-map/permission-acl.yaml` 提供人工核对表。

### P-89 【真机】EventChannel 激活失败走 `FlutterError.reportError`，不进 `stream.onError`：探针误报 `OK events=0`

- **现象**：日志里明明有
  `dev.fluttercommunity.plus/sensors/accelerometer: PlatformException(error, Permission denied., null, null)`，
  探针却输出 `[PROBE] OK sensors_plus.listen :: events=0 in 2500ms`，
  把"权限被拒"记成了"本机没传感器"。
- **复现条件**：探针只挂 `stream.listen(onData, onError: ...)`；
  EventChannel 在**激活阶段**（`listen` 触发 `listen` 方法调用时）就失败。
- **根因**：激活期的错误由平台侧回 error envelope，引擎在建立 Dart 端 stream 之前
  就把它交给 `FlutterError.reportError`；此时 `onError` 还没接上，
  所以永远收不到。`onError` 只覆盖"流已建立后的错误"。
- **判别**：事件计数为 0 且日志里同一通道名伴随 `PlatformException`/`FlutterError`
  → 判失败，不许写 OK。
- **修法**：探针在监听期间临时接管 `FlutterError.onError`，记录期间出现的异常并在
  结束后恢复原值；捕获到与该通道相关的异常即判失败。修后同一个探针
  （补权限后）输出 `events=19 in 2500ms`。
- **可自动化**：是（探针模板）。EventChannel 类探针必须同时覆盖
  `onError` 与 `FlutterError.onError` 两条错误通路。

### P-90 【真机】API 26 的 `@ohos.print` 没有 `cancelPrintJob`，适配包直接编译失败

- **现象**：`printing_ohos` 编译 ArkTS 报
  `Property 'cancelPrintJob' does not exist on type 'typeof print'`。
- **复现条件**：`ohos/.../PrintingJob.ets` 的 `cancelJob` 调用
  `print.cancelPrintJob(...)`；宿主 `compatibleSdkVersion` 为 API 26。
- **根因**：API 26 的 `@ohos.print.d.ts` 只暴露 `print(files, context)` 等能力，
  没有取消打印任务的接口——取消属于系统打印面板的用户操作，应用侧无权取消。
- **判别**：`grep -n "cancelPrintJob" $DEVECO_SDK_HOME/default/openharmony/ets/api/@ohos.print.d.ts`
  无命中即确认。
- **修法**（fork）：`cancelJob` 不再调用系统 API，只清理本地 job 状态并完成回调；
  在插件文档注明"已提交的系统打印任务需用户在打印面板取消"。
  修后 `printing.info` 探针通过
  （`canPrint=true canRaster=true canListPrinters=false canShare=true`）。
- **可自动化**：是（静态）。调用任何 `@ohos.*` 符号前应先查
  `capability-map/api-index` 与目标 API 版本的 `.d.ts`，符号不存在应在生成阶段就报错。

### P-91 【自检/审计】适配包把通道名定义在常量里，审计只认实参字面量 → 误判 `surface-gap`

- **现象**：`plugin_lab3` 真机 5 项探针全过，但 `audit_adapter_surface.mjs`
  把 `sensors_plus`、`app_links` 判成 `surface-gap`（`sharedChannels=[]`），
  项目级 `ok=false`。
- **复现条件**：适配包 ArkTS 写成
  ```ts
  const MESSAGES_CHANNEL = "com.llfbandit.app_links/messages";
  this.methodChannel = new MethodChannel(messenger, MESSAGES_CHANNEL);
  ```
  通道名不在构造实参里出现，`lastQuotedString(args)` 返回 `null`。
- **根因**：`extractChannelCalls` 只取调用实参里的字符串字面量，
  没有解析常量声明；同时适配侧通道集合没有包含 `EventChannel`。
- **判别**：审计 `sharedChannels=[]` 但真机同通道探针能通，且适配包源码存在
  `const XXX_CHANNEL = "..."` → 是提取缺口，不是适配缺口。
- **修法**：新增 `collectStringConstants`（`const/final/let/var`、`static readonly`、
  Dart `static const String`）与 `lastIdentifier` 回查；`extractEventChannels`
  也并入主包/适配包两侧通道集合。
- **实测**：修复前 `pairs=4 gaps=2 ok=false`；修复后
  `pairs=4 gaps=0 unknown=0 ok=true`，四对全部 `channel-compatible`，
  与真机 5/5 探针一致。自检 A19（常量解析）与 A20（负向：常量值非字面量不得编造）。
- **可自动化**：是。`node scripts/audit_adapter_surface.mjs --self-test` A19/A20。

### P-92 【自检/审计】项目级 `ok` 没把 `unknown` 算进去：没证据的一对也能变绿

- **现象**：`audit_adapter_surface.mjs` 的 `ok` 只看 `gaps` / `installBlocked` /
  `codecMismatch`。一对两侧都没扫到通道、也没有抽象类的 `unknown`，
  会让整个工程显示 `ok=true`。
- **复现条件**：主包是纯 Dart 依赖或源码扫描不到任何通道
  （`srcDir` 为空、或有 channel 但两侧都没提取到）→ `verdict=unknown`。
- **根因**：`unknown` 的定义就是"没有可判证据"，但汇总处只把"有证据的坏结果"
  当失败，等于把"没证据"默认成"没问题"——与 P-59 起确立的
  "无证据 ≠ 通过"直接冲突。
- **判别**：审计输出里同时出现 `ok=true` 与 `unknown>0` 即命中。
- **修法**：抽出 `summarizeAudits`，`ok` 增加 `unknown.length === 0` 条件；
  自检 A17 负向（一对 `unknown` → `ok=false`）、A18 正例（全绿仍 `ok=true`）。
- **实测**：`--self-test` 20 条全绿；`plugin_lab2` / `plugin_lab3` 重跑
  `unknown=0`、`ok=true`，未误伤正常工程。
- **可自动化**：是（自检 A17/A18）。

### P-93 【真机】sensors 事件里的整数时间戳被编码成 int64，Dart `cast<double>()` 抛 `_TypeError`

- **现象**：同一安装包、同一段代码，冷启有时
  `[PROBE] OK sensors_plus.listen :: events=19`，有时
  `[PROBE] FAIL sensors_plus.listen :: _TypeError: type 'int' is not a subtype of type 'double' in type cast`。
  失败是概率事件，不是稳定必现。
- **复现条件**：`sensors_plus_ohos` 的 ArkTS 用
  `Number.isInteger(v) ? v + 1e-11 : v` 把整数推成 double，其中 `v` 是
  `timestampMicroAtBoot + response.timestamp / 1000`（量级约 1.76e15）。
  该量级 double 的 ULP 是 1，`1.76e15 + 1e-11 == 1.76e15`，
  于是值仍是整数；StandardMessageCodec 按"值为整数"写 int64；
  Dart 侧 `sensors_plus_platform_interface` 一律 `event.cast<double>()` → 抛错。
  传感器读数在 1e0 量级，1e-11 足够，所以只有时间戳这一个元素会命中。
- **根因**：epsilon 必须与数值量级相称。固定 `1e-11` 对 ~1e15 的值是空操作。
- **判别**：
  ```bash
  # 纯 Dart 即可复现浮点事实，不需要设备
  dart -e 'final t=1764000000000000.0; print(t+1e-11==t);'   # true
  ```
  设备侧：冷启日志出现 `_TypeError ... in type cast`，栈指向
  `sensors_plus_platform_interface` 的 `event.cast<double>()`。
- **修法**（fork 适配包）：
  ```ts
  function forceDouble(value: number, epsilon: number): number {
    return Number.isInteger(value) ? value + epsilon : value;
  }
  // 传感器值：1e-11（不改变语义）
  // 时间戳：+0.5 —— 在 1e15 量级可表示，Dart 侧 .toInt() 截断后与原始微秒一致
  forceDouble(timestampSince1970Micro, 0.5)
  ```
  探针同时改为**多轮采样**（3 轮 × 2s）：单轮 2.5s 抽不到整数微秒是常态，
  靠一次跑绿会漏检。
- **实测**：变异回 `1e-11` 重装 → `FAIL ... _TypeError`（00:52:32）；
  改回 `0.5` 重装冷启 → `events=46 in 6s over 3 rounds`、
  `SUMMARY ok=5 fail=0`（00:53:31，hilog 直采）。
- **可自动化**：部分。类型错误只能在运行期观测；探针多轮采样把概率问题变成
  大概率命中，另可用纯 Dart 断言锁住"1e-11 在 1e15 量级是空操作"这一事实。

### P-94 【真机】主包 Dart 层平台白名单先抛 `UnsupportedError`，适配包通道永远不可达

- **现象**：`open_filex 4.7.0` + `open_filex_ohos 4.7.0`（适配包 README 明确写的
  唯一配对）能 `pub get`、`build hap` 通过，ArkTS 也注册了 `open_file` 通道，
  真机调用却直接抛 `UnsupportedError: Unsupported operation: Unsupported platform`，
  栈落在主包 `open_filex/lib/src/platform/open_filex.dart` 的平台分支，一次没进通道。
- **复现条件**：主包 `open()` 先做
  `if (!Platform.isIOS && !Platform.isAndroid) { ... else { throw UnsupportedError } }`，
  整包没有 `Platform.isOhos`。同批 `connectivity_plus 5.0.2` 探针全绿
  （`check=wifi`、`stream events=1`），排除设备/工程因素。
- **根因**：适配包只补了原生侧通道，主包的**运行时平台白名单**仍是编译期常量集合。
  通道同名只是"可能接得上"，Dart 层的 `else` 分支才是硬门槛。
  注意这**不是**版本配对问题：4.7.0 与 4.7.0 官方推荐组合同样命中。
- **判别**：
  ```bash
  node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程>
  # dartPlatformGuards>0 且对应 verdict=dart-platform-guard 即命中
  ```
  审计只认"`else`/`} else {`/`default:` 紧邻 `throw UnsupportedError(` +
  前 30 行内有 `Platform.isXxx`/`defaultTargetPlatform`/`TargetPlatform.xxx`"，
  孤立 `UnsupportedError`（参数校验）不误报；整包含 `isOhos` 即不报（修复后形状）。
- **修法**：fork 主包，在主包分派链加
  `if (!Platform.isIOS && !Platform.isAndroid && !Platform.isOhos)`，
  让 ohos 落进同名 MethodChannel 分支（oh-flutter 的 `dart:io` 已提供
  `Platform.isOhos`，`sky_engine/lib/io/platform.dart` 内
  `operatingSystem == "ohos"`）。
- **实测**：`plugin_lab4` 修复前
  `[PROBE] FAIL open_filex.open :: UnsupportedError ...`；
  只改 Dart 分支后通道立刻打通（后续原生侧还有 P-97 的路径 bug，另修）。
  审计对 lab4 报 `dartPlatformGuards=1`（open_filex）/ lab2、lab3 报 0，未误伤。
- **可自动化**：是（自检 A21–A27：两个真实形状命中、补 isOhos 后放行、
  三种误报形状不命中、注释里的 isOhos 不算适配）。

### P-96 【真机】`_ohos` 包没有 `implements:` 不等于必须换 import：先比对通道与平台守卫

- **现象（反例）**：`flutter_secure_storage_ohos 1.0.0` 是 `library flutter_secure_storage;`
  的完整副本（自带 `OhosOptions`），应用仍 import 主包时真机抛
  `UnsupportedError: unsupported_platform`；换成
  `import package:flutter_secure_storage_ohos/...` 后同一探针全绿。
- **现象（正例，必须先排除）**：同一轮 lab5 里
  `flutter_tts_ohos 4.2.5`（lib 为 0 字节、只注册同名 `flutter_tts` 通道）、
  `receive_sharing_intent_ohos 1.0.0`、`screen_capture_event_ohos 1.0.0`
  三个包**同样没有 `implements:`**（后两者甚至也有同名 Dart 库），
  但**用主包 import 全部真机通过**：
  `awaitSpeak=1 languages=2 zhAvailable=true speak=1`、
  `initial=[] streamEvents=0`、`isRecording=false screenshots=0`。
- **根因**：`implements:` 只决定 Flutter 是否把原生实现自动挂到主包通道上；
  真正决定 import 要不要换的是两件事：
  ① 主包 Dart 层有没有把 ohos 挡在白名单外（P-94）；
  ② 适配包的通道名/方法名与主包是否逐字一致。
  只有"主包挡 + 替换包自带 ohos 分支"时才必须换 import。
- **判别**（按顺序，任一不满足才考虑换 import）：
  ```bash
  grep -E "implements:" <pub-cache>/<pkg>_ohos/pubspec.yaml     # 有 → 联邦包，import 不变
  wc -c <pub-cache>/<pkg>_ohos/lib/<pkg>_ohos.dart             # 0 字节 → 纯原生移植，import 不变
  node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程>  # dart-platform-guard>0 → 叠加 P-94
  ```
  通道/方法名用审计的 `sharedChannels` 与 ArkTS `case '<method>'` 交叉核对。
- **修法**：只有主包被平台守卫挡住、且替换包已实现 ohos 分支时，才删主包依赖并改
  import；否则保持主包 import，改原生侧即可（P-97/P-98 这类全在适配包内部）。
- **实测**：`plugin_lab4` secure storage FAIL→OK（换 import）；`plugin_lab5`
  三插件全部保持主包 import → OK。两组日志都在 2026-11-25 冷启采到。
- **可自动化**：部分（`implements:`、lib 字节数、通道比对可静态；import 选型需结合 P-94 结论）。

### P-97 【真机】`open_filex_ohos` 给路径强加 `file://` 前缀：`fileIo` 不认 URI，所有文件都判 `fileNotFound`

- **现象**：P-94 修好 Dart 分支后，同一探针返回
  `type=fileNotFound message=the file://data/storage/.../probe.txt file does not exists`；
  而 Dart 侧同一路径 `File.exists()==true`、内容刚写入成功。
- **复现条件**：`open_filex_ohos 4.7.0` 的 `processPath()`：绝对路径 → `"file:/" + path`
  （单斜杠）；不以 `/` 开头 → `"file://" + path`；然后把结果交给
  `fileIo.openSync()`。`fileIo` 只认裸路径或 `file:///` 三斜杠 URI，
  `file:/data/...`、`file://data/...` 一律打不开。
- **根因**：把 Want 需要的 URI 形态和文件系统 API 需要的路径形态混成同一个字符串。
- **判别**：探针同时输出 `path=` 与 `exists=`；Dart 侧存在而插件回 `fileNotFound`，
  且 message 里的路径带 `file:/` / `file://` 前缀，即命中。
- **修法**（fork 适配包）：`processPath()` 剥掉 `file://` / `file:/` 并规范成以 `/`
  开头的裸路径供 `fileIo` 校验；另加 `toUri()` 只在构造 `Want.uri` 时补
  `file://`（绝对路径即 `file:///data/...`）。`photo://` 等媒体库 URI 原样透传。
- **实测**：fork 后重装，同一探针
  `path=/data/storage/el2/base/haps/entry/cache/probe_open_fileXXXX/probe.txt exists=true type=done message=done`，
  hilog 可见 `DartMessenger --> Received message from Dart over channel 'open_file'`。
- **可自动化**：部分（路径前缀规则可静态断言；`fileIo` 行为需真机）。

### P-98 【真机】`open_filex` 的 `type=done` 只代表 `startAbility` 成功，不代表文件被读到

- **现象**：P-97 修复后探针回 `type=done`，但同一时刻 hilog 出现
  `MediaLibrary: CheckPermissionForOpenFile ... Permission Denied! err = -13`
  （阅读器 `com.huawei.hmos.hinotepad` 打开 `file://` URI 时无读权限）。
- **复现条件**：`startAbility` 的 Want 用 `file://` URI 而未授予
  `FLAG_AUTH_READ_URI_PERMISSION` 生效，接收方读文件被媒体库拒绝。
- **根因**：`startAbility()` 只表示系统接受了 Intent；目标应用能否读文件是另一回事，
  插件把两者都报成 `done`。
- **判别**：探针拿到 `type=done` 后必须再看 hilog 有无目标应用的
  `Permission Denied` / `OpenFile fail`；有则记"打开失败"。
- **修法**：业务侧改用 `@ohos.file.picker` / 分享 URI 授权，或让目标应用从
  应用沙箱可读目录取文件；仅靠 `file://` 沙箱路径跨应用打开不可靠。
- **实测**：`plugin_lab4` 01:06:20 探针 done 与 MediaLibrary `-13` 同批出现。
- **可自动化**：部分（hilog 断言可自动化，需在探针窗口内抓目标应用日志）。

### P-95 【自检/审计】适配包的 `platform_interface` 版本决定主包 API 形态：pub 解得开 ≠ 编得过

- **现象**：`connectivity_plus 7.3.2` 与 `connectivity_plus_ohos 0.0.3` 不可解析
  （主包要 `platform_interface ^2.1.0`，适配包声明 `^1.2.4`）；
  `6.0.0` 能解析，但编译报
  `A value of type 'Stream<ConnectivityResult>' can't be returned from a function
  with return type 'Stream<List<ConnectivityResult>>'` —— 旧版 platform_interface
  的 `onConnectivityChanged` 还是单值返回。
- **复现条件**：主包大版本升级后 `checkConnectivity` 返回值与事件流形态同时变化
  （`ConnectivityResult` → `List<ConnectivityResult>`），适配包仍指向旧接口包。
- **根因**：版本约束求交只回答"能不能装"。接口包的**API 形态**（返回类型、方法名）
  是另一维，装上了也可能对不上主包调用点。
- **判别**：`flutter pub get` 成功不算通过；必须 `flutter build hap` 编译，
  且编译错误落在"返回类型/方法不存在"上时，降级主包版本再试。
- **修法**：`connectivity_plus` 降到 `5.0.2`（与 `connectivity_plus_ohos 0.0.3`
  同一代接口），真机探针 `check=wifi`、`stream events=1` 通过。
  选定版本以"能编译 + 真机调用返回预期类型"为准，不以 pub 求解成功为准。
- **实测**：7.3.2 解析失败 → 6.0.0 编译失败 → 5.0.2 构建成功且真机两条探针全绿。
- **可自动化**：部分。约束求交由 `audit_adapter_surface` 的 `install-blocked` 覆盖；
  返回类型漂移只能由编译期暴露，真机探针锁定最终结果。

### P-99 【自检/审计】`_ohos` 包声明 ohos，Dart 入口却靠 `dart.library.io` 选中 Windows 实现，把 `win32 4.1.4` 编进来直接编译失败

- **现象**：`file_picker_ohos 1.0.1` 在 `flutter build hap --debug` 阶段报
  `win32-4.1.4/lib/src/guid.dart: Error: 'UnmodifiableUint8ListView' isn't a type`
  / `Method not found: 'UnmodifiableUint8ListView'`，编译根本走不到鸿蒙代码。
- **复现条件**：适配包 `lib/src/file_picker.dart` 第 10 行是
  `if (dart.library.io) 'package:file_picker_ohos/src/windows/file_picker_windows.dart'`。
  鸿蒙上 `dart.library.io` 为**真**，因此选中的是 Windows 实现而不是 ohos 实现；
  该实现 import `win32`，而适配包 `pubspec.yaml` 声明 `win32: ^4.1.3`，
  pub 解到的 `4.1.4` 仍引用 Dart 3.4 已删除的 `UnmodifiableUint8ListView`。
- **根因**：把"有 dart:io"当成"是桌面"。旧 Flutter 生态里这个条件导入是
  iOS/Android/Windows 共用 IO 实现的老写法，鸿蒙 fork 时没改分派逻辑。
- **判别**（一条命令即可）：
  ```bash
  node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程>     | grep -o '"desktop-dependency-leak"'
  ```
  审计 `detectDesktopImplementationLeak()` 只看两处：条件导入目标路径是否指向
  `windows/win32/linux/macos/darwin`，pubspec 是否直接依赖 `win32` / `image_picker`。
  正常的 `io/web` 条件导入不报（自检 A41）。
- **修法**（fork 适配包）：删掉 windows/linux/macos 三套 Dart 实现与
  `win32`/`ffi`/`image_picker` 依赖，`FilePicker._setPlatform()` 直接
  `return FilePickerIO();`，SDK 上界 `<3.0.0` 放宽到 `<4.0.0`。
- **实测**：原版编译失败；fork 后 `pickFiles` 真机返回
  `name=HiSpark城市行2026.docx size=18762`、`name=key.pem size=292 onDisk=292`，
  文件确实复制进 `.../haps/entry/cache/file_picker/`。
  静态审计对原版 pub-cache 目录直接跑出
  `[conditional-import windows, dependency win32, dependency image_picker]`。
- **可自动化**：是（`desktop-dependency-leak` verdict + A40–A42）。

### P-100 【真机】联合插件 `implements:` 的版本代差：`gal 3.x` 与 `gal_ohos 1.0.0` 方法名不同，通道同名也抛 `MissingPluginException`

- **现象**：`gal 3.0.1 + gal_ohos 1.0.0` 探针
  `[PROBE] FAIL gal.permission(3.x-api-on-2.x-native) ::
  MissingPluginException(No implementation found for method hasPermission on channel gal)`；
  把主包降到 `2.3.3` 后同一探针
  `[PROBE] OK gal.permission+save(2.x-matching) :: hasAccess=true requestAccess=true saved=probe_lab6`。
- **复现条件**：主包大版本重命名了通道方法（`hasAccess/requestAccess` →
  `hasPermission/requestPermission`），适配包仍实现旧方法名；`implements: gal`
  让 Flutter 把原生实现正确挂上通道，所以**通道是通的**，只有方法名对不上。
- **根因**：`pub get` 只校验版本约束与 Dart API 形态，不校验 MethodChannel 的
  方法名字符串；这类代差只能静态 diff 通道方法面或真机调用才暴露。
- **判别**：`audit_adapter_surface` 的 `channel-method-drift`（high）。
  它要求主包与适配包至少共享一个通道，并且 ArkTS 至少命中 1 个 Dart 方法
  （证明看的是同一协议族），才把其余"主包调用过、ArkTS 从未出现"的方法列为缺失。
  主包 `switch (call.method)` 的入站回调名会被排除，避免把 `speak.onPause` 当缺失。
- **修法**：两侧锁同一代版本（`gal 2.3.3 + gal_ohos 1.0.0`），或在适配包 ArkTS
  里同时实现新旧方法名做兼容层。**不要**只改 pubspec 上界。
- **实测**：lab6 两轮真机日志（先 3.0.1 失败、后 2.3.3 通过），
  静态审计对 3.0.1 形状提前判 `channel-method-drift ['hasPermission','requestPermission']`
  （自检 A30），对 2.3.3 判 `interface-complete`（A31）。
- **可自动化**：是（通道方法面 diff；仍需真机确认业务语义）。

### P-101 【真机】ArkTS `onMethodCall` 没有 `default: result.notImplemented()`：Dart `invokeMethod` 永久挂起，连 `MissingPluginException` 都不抛

- **现象**：`screen_capture_event_ohos 1.0.0` 的 `storagePermission()`（主包发
  `request_permission`）在真机上等到探针自己的 20s 超时：
  `[PROBE] FAIL screen_capture_event.storagePermission :: TIMEOUT after 20s`，
  hilog 里没有任何异常，也没有通道错误。
- **复现条件**：ArkTS 侧 `onMethodCall` 的 `switch` 只有 `prevent_screenshot`/
  `isRecording`/`watch`/`dispose` 四个 case，**没有 default**，全文也没有
  `notImplemented()`。未命中的 method 永远不调用 `result` 的任何一个回调。
- **根因**：MethodChannel 的应答责任在原生侧。不回调 `result` 时 Dart 端 future
  就是 pending —— 既不是 `MissingPluginException`（那需要 `notImplemented()`），
  也不是业务异常。表现为"卡住"，最容易误判成"权限弹窗没点"。
- **判别**：
  - 静态：`audit_adapter_surface` 在"缺方法"之上再算一层
    `hasNotImplementedFallback(ets)`；没有兜底时 verdict 从 `method-gap`（medium）
    升级为 `method-hang`（high），项目级 `ok=false`。lab5 实测输出
    `methodHangs: 1 / screen_capture_event method-hang ['request_permission']`。
  - 真机：探针 `TIMEOUT` + 该 method 确在 `invokeMethod` 字面量里 + ArkTS 无
    `notImplemented` 三件事同时成立即命中；不要先去查权限。
- **修法**：适配包 `onMethodCall` 必须补
  `default: result.notImplemented(); break;`；确实要实现的方法按主包语义补齐。
  （只补 default 会把挂起变成可捕获异常，业务侧仍会失败，但至少能定位。）
- **实测**：lab5 2026-11-25 01:21:41 日志 + 插件源码无 default；同一份代码静态审计
  在跑真机前就判 `method-hang`（自检 A38/A39 为一对正负例）。
- **可自动化**：是。

### P-102 【真机】HAR 的 `requestPermissions` 不会合并进 HAP：未声明时 `requestPermissionsFromUser` 无弹窗静默失败；`system_basic` 级权限写进 `module.json5` 直接装不上

- **现象（第一段）**：`screen_capture_event_ohos` 的 `watch()` 调
  `atManager.requestPermissionsFromUser(ctx, ['ohos.permission.READ_IMAGEVIDEO'])`，
  hilog 立刻出现
  `C05A01/accesstoken_service/ATM: [IsPermissionRequestedInHap]Can not find permission: ohos.permission.READ_IMAGEVIDEO from request permission!`
  和插件自己的 `Please apply for the ohos.permission.READ_IMAGEVIDEO permission`。
  **没有系统弹窗**，`authResults[0] !== 0`，`photoRegisterChange()` 从未执行。
- **现象（第二段）**：把 `ohos.permission.READ_IMAGEVIDEO` 补进 entry 的
  `module.json5` 后 `hdc install -r` 直接失败：
  `code:9568289 error: install failed due to grant request permissions failed.
  PermissionName: ohos.permission.READ_IMAGEVIDEO`。
- **复现条件**：插件 HAR 的 `ohos/src/main/module.json5` 只有
  `{"module":{"name":...,"type":"har","deviceTypes":[...]}}`，没有 `requestPermissions`；
  HAP 的 `module.json5` 只声明了 `ohos.permission.INTERNET`。而
  `READ_IMAGEVIDEO` 是 `system_basic` 级用户授权权限，需要在**签名 profile（p7b 的
  acls 字段）**里授权，单写 `module.json5` 不够。
- **根因**：两条独立规则叠加：① HAR 的 `requestPermissions` 不随依赖合并进 HAP，
  必须在 entry 侧声明；② `system_basic` 权限超出 `normal` 应用的 ACL 上限，
  调试签名 profile 不带 acl 就装不上。两者都只在真机暴露。
- **判别**：
  - 只看 `requestPermissionsFromUser` 的 `.then` 分支会把"没有权限"和"用户拒绝"
    混为一谈；正确做法是比对 hilog 的 `IsPermissionRequestedInHap`（未声明）
    vs 系统弹窗后 `authResults` 非 0（用户拒绝）。
  - 安装期 `9568289 ... grant request permissions failed` 等价于"这条权限要 ACL"。
- **修法**：能绕开权限就绕开 —— 相册读写改用 `photoAccessHelper.PhotoViewPicker`
  或安全控件（`SaveButton`/`PickerButton`），不申请 `READ_IMAGEVIDEO`；
  必须申请时，entry `module.json5` 声明 + 签名 profile `acls` 同时给到，
  再到系统设置页核对。
- **实测**：lab5 2026-11-25 01:21:20 的 ATM 日志、以及随后一次
  `hdc install` 的 `9568289`；把声明回滚后重装成功。
- **可自动化**：部分（安装期 `9568289` 与 `IsPermissionRequestedInHap` 可做指纹；
  插件调用哪些权限需静态扫 ArkTS 的 `requestPermissionsFromUser` 实参）。

### P-103 【真机】`screen_brightness_ohos 2.1.4` 在插件实例上 `getContext(this)`：NAPI 断言、`system` 恒抛 `-9 value returns null`

- **现象**：`ScreenBrightness.instance.system` 抛
  `PlatformException(-9, value returns null, null, null)`；hilog 同时有
  `ScreenBrightnessOhosPlugin --> Error: assertion (valueType == napi_object) failed: Wrong argument[0] type. Object expected.`
- **复现条件**：插件 `onAttachedToEngine()` 里
  `settings.getValueSync(getContext(this), settings.display.SCREEN_BRIGHTNESS_STATUS, '100')`，
  `this` 是 `FlutterPlugin` 实例，不是 `Context`/`UIAbility`。异常被
  `catch (e) { Log.e(TAG, e) }` 吞掉，`systemScreenBrightness` 保持 `undefined`，
  `getSystemScreenBrightness` 分支 `result.success(undefined)` → Dart 端判 null 报 -9。
  同一插件声明了 `private abilityPluginBinding`，却**从未实现 `AbilityAware`**，
  `onAttachedToAbility()` 不存在，`getWindow()` 里的 `this.abilityPluginBinding?.getAbility()`
  永远为 null（本机 `getWindow()` 仍能拿到窗口纯属引擎侧兜底，不能当契约）。
- **根因**：ArkTS 全局 `getContext()` 只接受 UIAbility/AbilityContext 这类对象；
  `getContext` 本身也已废弃。插件类没有实现 `AbilityAware` 就拿不到真正的 Ability。
- **判别**（静态，无需真机）：
  ```bash
  grep -n "getContext(this)" <适配包>/ohos/src/main/ets/**/*.ets
  node -e "import('<SKILL_DIR>/scripts/audit_adapter_surface.mjs').then(m=>console.log(m.detectPluginContextMisuse(require('fs').readFileSync('<插件.ets>','utf8'))))"
  ```
  输出 `[{kind:'getContext-self'},{kind:'ability-binding-unattached'}]` 即命中；
  `audit_adapter_surface` 对应 verdict `plugin-context-misuse`（high，自检 A43–A45）。
- **修法**（fork 适配包）：`implements AbilityAware`，在 `onAttachedToAbility(binding)`
  里保存 binding 并重算系统亮度；读取 settings 时用
  `binding.getAbility().context`（不要 `getContext(ability)`，本机实测仍触发同一 NAPI 断言）。
- **实测**：原版 `system` -9 + hilog NAPI 断言；fork 后
  `[PROBE] OK screen_brightness.system :: system=0.4980392156862745`，NAPI 断言消失。
- **可自动化**：是（`plugin-context-misuse` verdict + A43–A45）。

### P-104 【自检/审计】`screen_brightness_ohos` 两个 EventChannel 挂错 handler：`systemBrightnessChanged` 永远没有监听者

- **现象**：订阅系统亮度变化流没有任何事件，且不会报错。
- **复现条件**（源码 94–101 行）：
  ```ets
  this.systemScreenBrightnessChangedStreamHandler = new ScreenBrightnessChangedStreamHandler(null);
  this.applicationScreenBrightnessChangedStreamHandler = new ScreenBrightnessChangedStreamHandler(null);
  this.systemScreenBrightnessChangedEventChannel.setStreamHandler(this.applicationScreenBrightnessChangedStreamHandler); // ← 挂错
  this.applicationScreenBrightnessChangedEventChannel.setStreamHandler(this.applicationScreenBrightnessChangedStreamHandler);
  ```
  `systemScreenBrightnessChangedStreamHandler` 创建后从未被任何 channel 使用；
  挂到 system channel 的是 application handler，而且赋值时它还是 `null`。
  这是复制粘贴后忘改变量名的典型形状。
- **根因**：EventChannel 的 handler 是按实例绑定的；`setStreamHandler(null)`
  等于"这个流没有生产者"，listen 端只会静默等待。
- **判别**（一条命令看全部挂载点，逐行核对 channel 名与 handler 名）：
  ```bash
  grep -nE "setStreamHandler|StreamHandler\(" <适配包>/ohos/src/main/ets/**/*.ets
  ```
  正确写法里每个 `*EventChannel.setStreamHandler(this.*StreamHandler)` 的
  前后缀应当语义一致；出现 `system...EventChannel` 配 `application...StreamHandler` 即命中。
- **修法**：system channel 挂 `this.systemScreenBrightnessChangedStreamHandler`。
- **实测**：fork 修正后编译运行无异常；该缺陷不影响方法通道，只有订阅流的用户会永远收不到事件。
- **可自动化**：部分（跨文件、依赖命名习惯，暂只做文档断言；`grep` 可复跑）。

### P-105 【真机】`screen_brightness_ohos` 的 `resetApplicationScreenBrightness()` 在 PC 上不回到系统亮度：`application` 仍返回上一次 set 的值

- **现象**：`setApplicationScreenBrightness(0.5)` → `application=0.50196`；调用 reset 并等 500ms →
  `application=0.49804`（127/255）、`hasApplicationScreenBrightnessChanged=true`。
  另一轮 0.3 → reset 得到 0.298（76/255），不是调用前的系统值。
- **复现条件**：插件 `handleResetApplicationScreenBrightnessMethodCall` 里
  `this.mainWindow?.setWindowBrightness(-1)` **没有 await**（Promise 被丢弃），
  紧接着把内部状态置 -1 并 `result.success(null)`。Dart 的 `application` getter 读的是
  `mainWindow.getWindowProperties().brightness`；在 HarmonyOS PC 上该属性在 `-1` 之后
  仍保留最后一次设置值，不会变成 -1 或系统亮度。
- **根因**：SDK 契约（`@ohos.window.d.ts`）说 `-1` 表示"跟随系统亮度"，但
  "跟随"不等于"属性值回写"；插件把属性值当作应用亮度直接回给 Dart，且 reset 的
  Promise 没有等待，状态机与真实窗口状态脱节。
- **判别**：
  ```bash
  grep -n "setWindowBrightness\|getWindowProperties().brightness" <适配包>.ets
  ```
  既有 `setWindowBrightness(-1)` 又直接读 `getWindowProperties().brightness` 作为
  `application` 返回值，就命中。真机上表现为 reset 前后 `application` 相差 < 0.01。
- **修法**（fork 适配包）：自己维护 `applicationBrightnessOverride`：
  set 时 await 并记录；reset 时 await `-1`、清空 override、重新读系统亮度；
  `application` 优先返回 override，否则返回系统亮度。不要用窗口属性当唯一事实源。
- **实测**：两轮真机（0.3/0.5）均复现；fork 后
  `[PROBE] OK screen_brightness.set+reset :: ... hasChangedAfterReset=false`，
  `application` 与 `system` 同值。
- **可自动化**：部分（reset 往返需真机；"未 await + 直接读属性"可静态告警）。

### P-106 【真机】`vibration_ohos 0.0.3` 在无马达的 HarmonyOS PC 上 `hasVibrator()=true`；`vibrate()` 才抛 `14600101`

- **现象**：`Vibration.hasVibrator()` 返回 `true`；随后
  `Vibration.vibrate(duration: 300)` 抛
  `PlatformException(14600101, Device operation failed.)`；hilog：
  `MiscdeviceService: in StartVibrateThreadControl No vibration found` /
  `VibratorNapiUtils: in GetPropertyInt32 Can not find deviceId property`。
- **复现条件**：`vibration_ohos` 的 `hasVibrator()` / `hasAmplitudeControl()` 只读
  `device_info_plus_ohos.ohosDeviceInfo.isPhysicalDevice`，PC 是物理设备但不是"有马达的设备"，
  于是能力布尔值为 true。`vibration 3.0.0` 又把 `hasAmplitudeControl()` /
  `hasCustomVibrationsSupport()` 写死为 false，适配包的同名 override 是死代码。
  另：entry `module.json5` 不声明 `ohos.permission.VIBRATE` 时，
  `vibrate()` 先报 `201 Permission denied`；该权限是 system_grant 普通权限，
  声明即授予，无弹窗、无需 ACL。
- **根因**：把"设备形态"当成"外设能力"。振动器是否存在只能问振动服务
  （`vibrator.getVibratorInfoSync()` 等），`isPhysicalDevice` 回答不了。
- **判别**：能力探针必须配一条**真实操作**探针：
  `hasVibrator=true` 只算声明，`vibrate()` 的成功/错误码才算证据。
  `201` = 权限没声明；`14600101 Device operation failed` = 设备确实没有可用的振动器。
- **修法**：适配包 `hasVibrator()` 改查振动器能力并 catch，业务侧对
  `14600101` / `201` 都要有降级路径；entry 声明 `ohos.permission.VIBRATE`。
- **实测**：无权限轮 `201`；声明后同一探针 `14600101`；两轮 `hasVibrator=true` 均复现。
- **可自动化**：部分（`module.json5` 缺 VIBRATE 可静态查；能力布尔值必须真机对照操作结果）。

### P-107 【自检/审计】`*_platform_interface` 里的 `Default*Platform` 兜底实现被当成"必须实现的接口" → 正确适配包被判 `surface-gap`

- **现象**：lab8 的 `local_auth 3.0.2 + local_auth_ohos 1.0.0`，
  `audit_adapter_surface.mjs` 报 `surface-gap/high`，
  `missingInterfaces=["DefaultLocalAuthPlatform"]`；但适配包实现了 `LocalAuthPlatform` 的
  全部 5 个方法（`authenticate` / `deviceSupportsBiometrics` / `getEnrolledBiometrics` /
  `isDeviceSupported` / `stopAuthentication`），方法面审计也显示 0 drift。
- **复现条件**：`local_auth_platform_interface 1.1.0` 同时有
  `lib/local_auth_platform_interface.dart:19 abstract class LocalAuthPlatform extends PlatformInterface`
  与 `lib/default_method_channel_platform.dart:17 class DefaultLocalAuthPlatform extends LocalAuthPlatform`。
  扫描器第二条正则 `\bclass\s+(\w*Platform)\b` 会把两者都收进接口候选集。
- **根因**：`Default*Platform` 是 platform_interface 包自带的**默认 MethodChannel 兜底实现**
  （`static LocalAuthPlatform _instance = DefaultLocalAuthPlatform();` 的初值），
  它 `extends` 接口本身。把它算作"待实现接口"等于要求适配包再去实现一个实现类，
  任何正确的适配包都必然被判缺面。
- **判别**：
  ```bash
  grep -rn "class .*Platform extends .*Platform" <iface_pkg>/lib
  ```
  命中「子类 extends 的基类也是一个 `*Platform` 候选」→ 该子类是兜底实现，要从接口面剔除。
- **修法**：`extractPlatformInterfaceClasses()` 增加一步：只剔除"extends 的基类本身已在候选集中"
  的类。**不按 `Default` 前缀命名判定** —— 不同包命名不一致（`BiometricFallbackPlatform` 之类）。
- **实测**：修复前 `ok=false pairs=2 gaps=1 missingInterfaces=["DefaultLocalAuthPlatform"]`；
  修复后 `ok=true`，`local_auth -> interface-complete/high`、`share_plus -> interface-complete/high`。
  A50（真实形状剔除兜底）/ A51（走完整审计链路不再落 surface-gap）/
  A52（extends 非候选基类时不得误删）三向断言锁定。
- **可自动化**：是（A50–A52）。

### P-108 【真机】探针按"记忆里的最新版 API"写，与锁定的旧大版本不符 → `flutter run` 在 kernel 编译期就失败

- **现象**：lab8 探针写 `auth.deviceSupportsBiometrics()`、`auth.getEnrolledBiometrics()`、
  `authenticate(options: AuthenticationOptions(...))`，`flutter run` 报：
  ```
  Error: Couldn't find constructor 'AuthenticationOptions'.
  Error: The method 'deviceSupportsBiometrics' isn't defined for the type 'LocalAuthentication'.
  Error: The method 'getEnrolledBiometrics' isn't defined for the type 'LocalAuthentication'.
  Error: No named parameter with the name 'options'.
  Target kernel_snapshot_program failed: Exception
  ```
- **复现条件**：`local_auth 3.0.2` 的公开面是**旧名**：
  `canCheckBiometrics`（getter）、`getAvailableBiometrics()`、`isDeviceSupported()`、
  `stopAuthentication()`、`authenticate(localizedReason:, biometricOnly:, persistAcrossBackgrounding:)`。
  而它依赖的 `local_auth_platform_interface 1.1.0` 已是**新名**
  （`deviceSupportsBiometrics` / `getEnrolledBiometrics` / `AuthenticationOptions`）。
  两个包内部对齐，对外 API 不同名。
- **根因**：探针的 API 面来自记忆或上游最新文档，而不是**解析后**的源码。
  主包小版本被 pin 住时，"最新文档"与"实际编译进去的 API"可以差一个大版本。
- **判别**：写探针前先读锁定版本的公开面：
  ```bash
  grep -n "Future<\|  [A-Za-z<>?]* get " \
    ~/.pub-cache/hosted/pub.flutter-io.cn/local_auth-3.0.2/lib/src/local_auth.dart
  ```
  报 `Couldn't find constructor` / `isn't defined for the type` 时，
  先怀疑探针版本错配，再怀疑插件 —— 这两类错误都是编译期 Dart 类型错误，
  适配包连运行的机会都还没有。
- **修法**：探针只用锁定版本源码里存在的方法名；把 `pubspec.lock` 的版本一并记进探针注释，
  便于下一轮复核。lab8 改完后同一工程编译通过、进入安装阶段。
- **实测**：改 API 前 kernel 编译失败（上述 4 条错误）；改后编译通过。
- **可自动化**：部分（可对探针做"调用的方法名 ∉ 主包公开面"静态比对；尚未脚本化）。

### P-109 【真机】复用别的工程的签名 profile：`00303074` bundleName 与 `app.json5` 不一致

- **现象**：lab8 直接套用 lab7 的 signingConfigs 后构建，`SignHap` 失败：
  ```
  00303074 Configuration Error
  The bundleName in app.json5/hvigorfile.ts does not match the bundleName
  in the generated SigningConfigs.
  ```
- **复现条件**：签名 profile（`.p7b` / `SigningConfigs`）在生成时绑定了 `bundleName`；
  新工程沿用旧 profile，但 `AppScope/app.json5` 里是新的 `bundleName`（lab8 原为
  `com.example.plugin_lab8`，profile 绑定 `com.example.plugin_lab7`）。
  编译期不报，只有 `SignHap` 阶段才失败。
- **根因**：HAP 签名把 bundleName 纳入签名材料；profile 与工程不一致时签名工具拒绝出包。
  这不是证书过期，也不是密码错误。
- **判别**：`00303074` 直接看 `AppScope/app.json5` 的 `bundleName` 与签名 profile 的
  bundleName 是否一致；`hilog` 与 Dart 层都不会出现这条错误。
- **修法**：统一 bundleName —— 要么新工程沿用 profile 的 bundleName（lab8 实测做法），
  要么在工程 `ohos/` 下运行 `devecocli signature generate --force` 重新生成绑定当前
  `AppScope/app.json5` bundleName 的 profile（可自动识别已连接设备 UDID 并写入
  `build-profile.json5`）。
  **不要把复用旧 profile 当推荐做法**，只把"必须一致"当判据。
- **实测**：lab8 改 `app.json5` 为 `com.example.plugin_lab7` 后 `SignHap` 通过，
  产出 `entry-default-signed.hap` 并安装成功。第七批 `network_info_plus` 探针改名为
  `com.example.network_probe` 后，`devecocli signature generate --force` 6s 完成、
  自动识别 1 台设备，随后 `flutter build hap --release` 与安装均成功。
- **可自动化**：是（静态比对 `app.json5` 的 bundleName 与签名 profile 解析出的 bundleName；
  未脚本化，先记为可静态判定）。

### P-110 【真机】`share_plus_ohos 1.0.0` 走 `@hms.collaboration.systemShare` 面板：第三方签名应用被 `202` 拒绝，且异常被吞成 `dismissed`

- **现象**：`SharePlus.instance.share(ShareParams(text: ...))` 返回
  `ShareResult(status: ShareResultStatus.dismissed)`，看起来像用户取消，**没有任何系统面板出现**。
  探针打印 `raw` 才看到真实原因：
  ```
  status=ShareResultStatus.dismissed
  raw="SHARE_FAILED: 202: Called by non-system application."
  ```
  hilog：
  ```
  E C04611/com.example.plugin_lab7/SystemShareNapi:
  [NapiShareControllerV2.cpp] CheckAndParseShowParams# Is not system call
  ShowCallback# failed, argv[0] - 6, argv[1] - 6
  ```
- **复现条件**：`share_plus_ohos` 用 HarmonyOS 的 systemShare 系统分享面板，
  该 kit 只对系统应用开放；普通第三方签名的 HAP 调用被系统侧拒绝（`202`）。
  编译、安装、MethodChannel 全部正常，**只有真正拉起分享时才失败**。
- **根因**：插件把原生侧的失败回调统一映射成 `ShareResultStatus.dismissed`，
  丢掉了错误码；只看 `status` 会把"系统拒绝"误判成"用户取消"。
- **判别**：分享类插件必须同时打印/断言 `raw`（或原生错误码）；
  `status=dismissed` 且 `raw` 含 `SHARE_FAILED`/`202` 时是系统拒绝，不是取消。
  hilog 关键字 `Is not system call` 是同一结论的第二处证据。
- **修法**：业务侧不能依赖该面板做分享；需要自建分享 UI（拉起目标应用 / 复制到剪贴板），
  或换用不依赖系统分享面板的适配实现。适配包至少应把原生错误码透出为 `PlatformException`。
- **实测**：lab8 真机（`share_plus 13.3.1 + share_plus_ohos 1.0.0`）复现上述 `raw` 与 hilog；
  审计脚本 `audit_adapter_surface.mjs` 对 `@hms.collaboration.systemShare` 的导入判
  `system-api-required/high`（A53/A54 锁定）。
- **可自动化**：是（静态：system-only kit 导入 → 审计告警；运行时：`raw` 前缀断言可进探针）。

### P-111 【真机】`local_auth_ohos 1.0.0` 的 `isAvailable()` 吞掉 UserIAM 错误码：能力全 false，无法区分"不支持 / 未录入 / 信任等级不够"

- **现象**：HarmonyOS PC 上能力查询全 false：
  ```
  isDeviceSupported=false  canCheckBiometrics=false  biometrics=[]
  stopAuthentication=false
  ```
  `authenticate()` 抛：
  ```
  LocalAuthException(code noCredentialsSet, No enrolled credential is available on this device, null)
  ```
- **复现条件**：`local_auth_ohos` 的 `isAvailable()` 形状为
  ```ts
  try { ... } catch { return false; }
  ```
  把 `12500005` / `12500006` / `12500010`（UserIAM 的"无凭据 / 类型不支持 / 信任等级不支持"）
  一并折成 `false`。PC 无生物识别硬件时，所有查询走 catch 分支。
- **根因**：能力查询把"调用失败"与"能力不存在"合并成同一个布尔值，错误码在 catch 里丢失；
  上层拿不到可判别的原因。
- **判别**：能力布尔值全 false 时，查 hilog 是否有 UserIAM 错误码；
  适配包源码里出现 `catch { return false; }`（无 `Log`/`console.error`）即高概率吞码。
  审计脚本 `detectCapabilityErrorSwallow()` 对此形状给 `capability-swallow` 告警（A55/A56）。
- **修法**：`catch` 分支至少记录错误码并透出；能力查询返回三态（支持 / 不支持 / 未知），
  或另设方法返回原因。业务侧对 `noCredentialsSet` 要有"引导录入"分支，不能只当"设备不支持"。
- **实测**：lab8 真机 6 条探针 `ok=5 fail=1`；唯一失败是 `authenticate` 的 `noCredentialsSet`；
  审计输出 `capabilityWarnings=1`（`isAvailable / capability-swallow`）。
- **可自动化**：是（静态：boolean 返回方法 catch 无日志 → 告警；运行时：错误码透出可断言）。

### P-112 【真机】`permission_handler_ohos 0.0.8` 是独立插件，不是 `permission_handler` 的联邦实现 → 主包 API 仍 `MissingPluginException`

- **现象**：同时依赖 `permission_handler 13.0.2` 与 `permission_handler_ohos 0.0.8` 后，
  主包 API：
  ```
  [PROBE] FAIL permission_handler.main.cameraStatus ::
  MissingPluginException(No implementation found for method checkPermissionStatus
  on channel flutter.baseflow.com/permissions/methods)
  ```
  适配包自己的 API 正常：
  ```
  [PROBE] OK permission_handler_ohos.cameraStatus :: status=PermissionStatusOhos.denied value=-1
  ```
- **复现条件**：`permission_handler_ohos` 的 pubspec **没有**
  `flutter.plugin.implements: permission_handler`，通道是 `com.harmonycandies.permission_handler_ohos`，
  Dart 层也从不 `setPermissionHandlerPlatform.instance`。它只是"名字像适配包"的独立插件。
- **根因**：联邦插件的 `*_ohos` 必须声明 `implements: <主包>`（share_plus_ohos /
  local_auth_ohos / webview_flutter_ohos 都写了），否则主包仍用自带默认 MethodChannel。
- **判别**：三方并查 —— ① pubspec 有无 `implements:`；② 适配包 Dart 是否引用主包
  platform interface；③ 通道名是否与主包共享。三者都不成立就是独立插件。
  `audit_adapter_surface.mjs` 对此形状给 `surface-gap` + `standalone-adapter` 告警。
- **修法**：业务直接调用 `PermissionHandlerOhos.checkPermissionStatus(...)` 等自有 API；
  或写一层 `PermissionHandlerPlatform` 桥接并 set instance。改通道名无效。
- **实测**：lab9 真机 6 条探针 `ok=5 fail=1`，唯一失败就是主包这条；
  同一工程适配包自有 API 三条全 OK。
- **可自动化**：是（A59/A60 锁定 `standalone-adapter` 告警；A60 反向锁
  `implements: true` 与空方法集不误伤）。

#### P-112 同族变体：通道名带 `_ohos` 后缀的 fork 型适配包（lab12，`flutter_timezone`）

- **形状**：`flutter_timezone_ohos 1.0.0` 是老插件 `flutter_native_timezone` 的移植，
  Dart 与 ArkTS 两头都硬编码 `flutter_timezone_ohos`；主包 `flutter_timezone 5.1.1`
  用的是 `flutter_timezone`，且**没有 platform interface 包**（不走联邦注册）。
- **真机现象**：
  - 主包 API 三条全 `MissingPluginException`：
    ```
    [PROBE] FAIL main.getLocalTimezone :: MissingPluginException(No implementation found
      for method getLocalTimezone on channel flutter_timezone)
    ```
  - 适配包自有 API 四条全 OK：
    ```
    [PROBE] OK ohos.getLocalTimezone :: identifier=Asia/Shanghai
    [PROBE] OK ohos.getAvailableTimezones :: count=473 isList=true first5=Africa/Abidjan,...
    ```
    `i18n.TimeZone.getAvailableIDs()` 装进 `@kit.ArkTS` 的 `List<String>` 再由
    `result.success(List)` 返回，StandardMessageCodec 侧正常落地成 Dart `List`
    （473 条、`is List == true`）——**`List` 不是数组的担心在这里不成立**。
- **判别**：与 P-112 同一判据（无 `implements:` + 主包接口未被引用 + 通道不共享）。
  差异是这里主包**根本没有** platform interface，所以工程级审计给的是
  `surface-gap` 而不是 `standalone-adapter` 告警——这不是漏报，两种情况
  `ok` 都是 `false`。
- **修法与边界**：方法名（`getLocalTimezone` / `getAvailableTimezones`）与返回结构
  本就兼容（主包接受 `String`、也接受 `List<String>`），所以**改通道名就够**：
  ArkTS 的 `new MethodChannel(...)` 与 Dart 的 `MethodChannel(...)` 两端都改成
  `flutter_timezone` 后真机 7/7 全 OK。注意 P-112 那句"改通道名无效"限于
  **wire protocol 不同**的场合（permission_handler 是 Pigeon codec）；
  判断依据是"方法名 + 载荷形状是否兼容"，不是包名像不像。
- **半改会翻车（实测）**：只改 ArkTS 一侧、忘改 Dart 一侧时，主包 API 通了、
  适配包自有 API 全 `MissingPluginException`，真机 `ok=3/7`。
  这类两截不一致在合并后的通道集合里看不出来（两名字都在），
  `detectAdapterChannelSplit()` 按来源拆开比对，命中 `adapter-channel-split` 并令
  `ok=false`（A72 正例 / A73 负向）。
- **实测**：lab12 真机三轮——原样 4/7、半改 3/7、两端对齐 7/7；
  日志 `/tmp/plugin_lab12_run.log`、`/tmp/plugin_lab12_run2.log`、`/tmp/plugin_lab12_run3.log`。
- **可自动化**：部分（通道漂移与半改可静态判；"改完是否真的通"仍需真机探针）。

### P-113 【真机】`permission_handler_ohos.checkPermissionStatus` 无法区分"未声明/非法权限名"与"已声明被拒"：一律 `denied(-1)`

- **现象**：三个查询都返回同一状态：
  ```
  ohos.permission.CAMERA      → denied value=-1
  ohos.permission.MICROPHONE  → denied value=-1
  not.a.permission            → denied value=-1
  ```
  而 `PermissionStatusOhos` 的 `invalid(2)` 永远不会出现。
- **复现条件**：entry `module.json5` 未声明 CAMERA/MICROPHONE；`checkAccessToken`
  只返回 `0`（granted）或 `-1`（denied），非法权限名也不抛错。`invalid(2)`
  只可能来自 `requestPermissions` 的 `authResults`。
- **根因**：HarmonyOS 的 `checkAccessToken` 是"授权状态查询"，不是"清单声明查询"；
  适配包把 `int` 直接映射成枚举，`2` 这个语义在查询路径上没有来源。
- **判别**：同一权限名用 `requestPermission()`（会返回 2）或对照 `module.json5` 才能区分
  "没声明"与"用户拒绝"。只看 `checkPermissionStatus` 会把配置错误当权限被拒。
- **修法**：业务把 `denied(-1)` 当"未知/拒绝"两义处理：先查清单是否声明，再走请求流程；
  适配包可增加 `isPermissionDeclared()`（读 bundleManager）或至少文档说明。
- **实测**：lab9 真机上述三条查询；`not.a.permission` 与真实权限返回相同值。
- **可自动化**：部分（枚举映射可静态查；"是否声明"需读 HAP 清单，未脚本化）。

### P-114 【自检/审计】`audit_adapter_surface` 把 `lib/src/legacy/` 的平台白名单当成主线守卫 → `webview_flutter` 被误判 `dart-platform-guard`

- **现象**：lab9 审计 `webview_flutter 4.14.1 + webview_flutter_ohos 3.15.0` 输出
  `verdict=dart-platform-guard`，证据是 `line 157: throw UnsupportedError(`；
  但同一工程真机 `WebViewController` 正常加载并取到 `title="probe_lab9"`。
- **复现条件**：`webview_flutter` 的 `lib/src/legacy/webview.dart` 里有
  `default:` → `throw UnsupportedError`，那是**旧版 API** 的平台分派；
  现代入口 `WebViewController` 不经过它。审计把所有 `lib/**/*.dart` 拼成一份文本检测，
  legacy 文件里的守卫因此污染了整包判定。
- **根因**：平台白名单检测缺少"入口可达性"维度，用目录名 `legacy` 是最小可行的结构信号。
- **判别**：审计报 `dart-platform-guard` 但守卫文件路径含 `/legacy/` 时，
  先跑现代 API 探针；真机能用就说明是审计假阳性，不是适配包缺 ohos 分支。
- **修法**：`detectDartPlatformGuardInFiles()` 跳过路径段 `legacy`；返回项带来源 `file`，
  报告里能看到守卫到底来自哪个文件。非 legacy 主线守卫照常命中。
- **实测**：修复前 lab9 `dart-platform-guard`；修复后同一工程
  `webview_flutter → interface-complete`；A57（legacy 不命中）/A58（主线仍命中）锁定。
- **可自动化**：是（A57/A58）。

### P-115 【真机】`webview_flutter_ohos` 的 `evaluateJavascript` 早于 controller attach 调用 → `channel-error: Unable to establish connection on channel`

- **现象**：`loadHtmlString` 未 `await`、紧接着 `runJavaScriptReturningResult`：
  ```
  PlatformException(channel-error, Unable to establish connection on channel., null, null)
  #0 WebViewHostApi.evaluateJavascript (package:webview_flutter_ohos/src/ohos_webview.g.dart:762)
  ```
  改成 `await loadHtmlString(...)` + 等 3 秒后再取，同一工程：
  ```
  [PROBE] OK webview_flutter.htmlTitle :: title="probe_lab9" currentUrl=data:text/html;...
  ```
- **复现条件**：`WebViewHostApiImpl.evaluateJavascript` **没有**像 `clearCache` / `scrollTo`
  那样先 `waitControllerAttached()`；生成的 Pigeon handler 也没有 try/catch 包住
  `api.evaluateJavascript(...)`。controller 未 attach 时同步异常逃出 `onMessage`，
  原生侧不 `reply`，Dart 的 `BasicMessageChannel.send` 得到 `null`，于是报"通道连不上"。
- **根因**：错误信息指向"通道没建立"，真实原因是"平台视图还没 attach"。
  这一条会把人误导向检查插件注册，浪费大量时间。
- **判别**：`channel-error` + `Unable to establish connection` 出现在
  WebView 的 JS 求值上时，先延迟/重试；若重试成功就是 attach 时序，不是注册问题。
  `canGoBack` 在同样时机能返回，是因为它走的是同步 controller 方法。
- **修法**：探针先 `await loadHtmlString` 并等待首帧/短暂延迟再求值；
  插件侧应在 `evaluateJavascript` 里 `waitControllerAttached()`，并给 Pigeon handler
  加 try/catch → `result.error`，把"未 attach"如实报出来。
- **实测**：lab9 两轮真机（失败→成功）日志见 `/tmp/plugin_lab9_run.log`
  与 `/tmp/plugin_lab9_run2.log`。
- **可自动化**：部分（"先 await load 再求值"可写成探针模板；插件侧修复需改适配包）。

### P-116 【自检/审计】ohos Flutter 3.50 的 `pub get` 不校验依赖包的 SDK 上界：`<3.0.0` 的适配包在 Dart 3.14 下照常解析

- **现象**：`permission_handler_ohos 0.0.8` 的 `environment.sdk` 是
  `>=2.19.6 <3.0.0`，本机 Dart 是 `3.14.0`，但 `flutter pub get` 成功：
  ```
  + permission_handler_ohos 0.0.8 from path pkg
  Changed 10 dependencies!
  ```
  直接 `dart pub get` 同样 `EXIT=0`。
- **复现条件**：新建空工程，只依赖 `permission_handler_ohos: 0.0.8`（hosted）或
  path 指向同版本，`pubspec.yaml` 的 `environment.sdk: ^3.14.0`。
  hosted 与 path 两种形态都能解析。
- **根因**：ohos Flutter 分支的 pub 对依赖包 `environment.sdk` 上界未做强制校验
  （或至少本版本如此）。**不要**据此认为"上界写了就一定能用/不能用"。
- **判别**：适配包 Dart 2 时代的上界不是硬门槛，真正的门槛是它有没有用到
  Dart 3 已移除的 API、以及语言版本降级后的编译结果；必须以 `flutter build hap` 为准。
- **修法**：先原样 `pub get` + 编译；失败再 fork 放宽上界。lab9 为排除干扰把本地
  fork 的约束改成 `<4.0.0`，但 hosted 原样包也能解析 —— 说明约束不是本轮阻塞点。
- **实测**：`/tmp/sdkprobe2`（path）与 `/tmp/sdkprobe3`（hosted）两次 `pub get` 均成功。
- **可自动化**：是（可脚本化：构造最小工程跑 `pub get`，断言退出码与解析结果）。

### P-117 【真机】`record_ohos` 1.0.0 把 `hasPermission`/`isEncoderSupported` 写死 true：权限没给也"成功"开始录音，落盘 0 字节

- **现象**：`record.start` 立即返回成功，`record.stop` 返回路径但 `bytes=0`；
  hilog 里能看见真实失败：
  ```
  RecorderServiceProxy: #408 SetAudioSource failed, error: 201
  AVRecorderNapi: #252 failed to SetAudioSource, param audioSourceType, errCode = 331350054
  AVRecorderNapi: #272 errCode: 5400102,
    errMsg: The operate SetAudioSource failed due to not permit in current state.
  CommonNapi: #1275 SignError: The operate SetAudioSource failed due to not permit in current state.
  ```
- **复现条件**：`record 6.2.1 + record_ohos 1.0.0`，HarmonyOS PC 真机；
  `module.json5` 声明了 `ohos.permission.MICROPHONE`，但安装后**没有**被授予。
- **根因**：适配包 `MethodCallHandlerImpl` 里
  `case "hasPermission": result.success(true)`、`case "isEncoderSupported": result.success(true)`
  是硬编码，从不查 `abilityAccessCtrl`，也从不触发权限申请；
  `RecorderWrapper.start` 又在 `prepare` 回调之前就 `result.success(null)`，
  异步的 `prepare` 失败只写 `console.error`，Dart 侧完全看不到。
- **判别**：`bm dump -n <bundle>` 的 `reqPermissionStates` 为 `[0, -1]` 即 MICROPHONE 未授予
  （`0` = 已授予，`-1` = 未授予）。外部执行
  `atm perm -g -i <accessTokenId> -p ohos.permission.MICROPHONE` 后同一份代码
  `reqPermissionStates` 变 `[0, 0]`，AAC 录出 31593 字节、WAV 录出 16579 字节 —— 证明不是"PC 不支持录音"。
- **修法**：适配包的 `hasPermission` 必须真实查询 `checkAccessToken`（或提供 `requestPermission`）；
  `start` 要等 `prepare`/start 回调成功再 `result.success`，失败走 `result.error` 或 EventChannel。
  业务侧在调用前用真实权限 API，别信插件的布尔值。
- **可自动化**：是（静态）：`audit_adapter_surface` 的 A61/A62 检测
  能力 handler 硬编码 `result.success(true)`，报 `hardcoded-capability-true` warning。

### P-118 【真机】`result.error(code, e.message, e.cause)` 的 detail 不是标量 → Dart 只看到 `Cannot read property __proto__ of undefined`

- **现象**：`record.start.retry` 等调用失败时，Dart 收到
  `PlatformException(RecorderWrapper record, Cannot read property __proto__ of undefined)`，
  真实错误码（5400102 / 201）全部丢失，只剩一句 JS 内部错误。
- **复现条件**：`record_ohos 1.0.0` 的 `RecorderWrapper.ets`：
  `result.error(this.TAG + " record", e.message, e.cause)`、
  `result.error("record", e.message, e.cause)`、`result.error(this.TAG+" record", e, "")`。
- **根因**：ArkTS 的 `catch (e)` 在运行时可能是字符串；`e.cause` 为 `undefined`。
  Flutter 的 `StandardMethodCodec` 要求 error 的 details 是标准 codec 可编码值，
  NAPI 包装 `undefined` 时抛出的正是 `Cannot read property __proto__ of undefined`。
- **判别**：PlatformException 的 message 里出现 `__proto__` / `Cannot read property ... of undefined`
  且 code 是插件自造的字符串（如 `RecorderWrapper record`）时，先看适配包 `result.error` 实参。
- **修法**：detail 一律 `""`/`null`/字符串字面量/`String(e)`。
- **可自动化**：是（静态）：A63/A64 检测 `result.error` 第二参为裸 `e|err|error`、
  第三参为裸成员/对象，输出 `unsafe-error-message` / `unsafe-error-detail` warning。

### P-119 【真机】`record_ohos` 的 `isRecording`/`isPaused` 对 null recorder 直接非空断言

- **现象**：未 `start` 时调用 `isRecording()`：
  `PlatformException(error, Cannot read property isRecording of null, null, at isRecording record_ohos (RecorderWrapper.ets:94:35))`。
- **复现条件**：`record_ohos 1.0.0`，`AudioRecorder()` 后直接 `isRecording()`（探针第一条就是它）。
- **根因**：`isRecording(result) { result.success(this.recorder!.isRecording) }`
  没有 null 守卫；同文件 `getAmplitude`/`stop` 先判 null，是正确对照写法。
  由于没有 try，异常直接逃出 `onMethodCall`，codec 只能包成 `error`。
- **判别**：`Cannot read property <prop> of null` + 栈顶在适配包某行 `result.success(this.x!.y)`。
- **修法**：返回 `false` 或 `result.success(null)`；或改成 `this.recorder?.isRecording ?? false`。
- **可自动化**：是（静态）：A65/A66 检测 `result.success(this.<field>!.…)` 且同方法无 null 守卫，
  输出 `null-assert-deref` warning；flutter_sound_ohos 那种先判 null 的写法不误伤。

### P-120 【自检/审计】审计对 `record_ohos` 的两处假阳性：主包 `ios.*` 方法算缺口、孤立 `getContext(this)` 判死

- **现象**：修复前 `audit_adapter_surface` 对 lab10 给出
  `record → channel-method-drift`（缺 `ios.manageAudioSession` 等三条）与
  `plugin-context-misuse`，`ok=false`；而同一工程真机录音**可用**（授权后 31593 字节）。
- **复现条件**：`record 6.2.1 + record_ohos 1.0.0`；
  `node scripts/audit_adapter_surface.mjs --project <lab10>`。
- **根因**：① `record` 主包 Dart 里有 `ios.manageAudioSession` 这类带平台命名空间的调用，
  只会在 iOS 执行，不是 ohos 的方法缺口；② `RecordOhosPlugin.requestNecessaryPermissions`
  里有 `getContext(this)`，但它在一条实际走不到的分支里（`hasPermission` 被写死 true），
  录音主流程不依赖它。原先这两条都以 high confidence 直接判死。
- **判别**：审计报 `channel-method-drift` 时先看缺失方法名是否带
  `ios.|android.|macos.|windows.|linux.|web.` 前缀；报 `plugin-context-misuse` 时区分
  `ability-binding-unattached`（仍判死）与孤立的 `getContext-self`（提示）。
- **修法**：`isForeignPlatformMethod()` 过滤平台命名空间方法；`getContext-self` 标
  `severity: advisory` 并入 `runtimeSafetyWarnings`。修复后同一工程
  `ok=true`，`runtimeSafetyWarnings=11`（P-117~P-119 的三类问题仍在）。
- **可自动化**：是：A61–A69（含 A67 锁 verdict 不变、A68 锁 advisory、A69 锁前缀过滤）。


### P-123 【真机】`open_file_ohos 1.0.0` 用同步 try/catch 包 `startAbility`：Promise 永不 reject，隐式匹配失败也回 `done`

- **现象**：`OpenFile.open()` 对**不存在任何匹配应用**的隐式 Want 仍回
  `ResultType.done`，用户侧什么也没打开（或弹一个"选择打开方式"对话框）：
  ```
  [PROBE] main.open.png.explicitType :: type=ResultType.done message=done
  ```
  同一时刻 hilog：
  ```
  AMS [implicit_start_processor.cpp935]get targetAppInfo failed
  BMS default_app_mgr.cpp:IsSpecificMimeType:997 specific mimeType not allow contains *
  ```
- **复现条件**：`open_file 4.0.0 + open_file_ohos 1.0.0`，HarmonyOS PC 真机；
  传入 `data/storage/.../x.png` + 显式 `type: 'image/*'`（wildcard 见 P-124）。
- **根因**：`OpenFileOhosPlugin.startAbility()` 里
  ```ts
  try { this.ability?.context.startAbility(want); }
  catch (error) { let e = error as BusinessError; if (e.code = CAN_NOT_MATCH_ANY_COMPONENT) { ... } }
  this.onResult(ResultType.done, "done");
  ```
  ① `startAbility()` 返回 `Promise`，同步 `try/catch` 永远抓不到 reject；
  ② `e.code = CODE` 是赋值不是比较（恒真），即使进了 catch 分支也判错；
  ③ `this.ability?.` 为 null 时整句变成 no-op，仍然回 `done`。
- **判别**：插件回了 `done`，但 `uitest dumpLayout` 的顶层 root 不是任何文件类应用
  （仍是自己的 bundle 或 `com.ohos.sceneboard` 的"选择打开方式"），同时 hilog 有
  `implicit_start_processor.cpp935 get targetAppInfo failed`。
- **修法**：改成 `startAbility(want).then(...).catch(...)`，并把 `=` 改 `===`；
  `ability == null` 显式回 `error`。**注意这只能拿到"派发"结果**：隐式匹配是 AMS
  异步判定的，Promise 仍可能先 resolve（P-124 的 wildcard 就是这种），所以还要收窄 type。
- **实测**：原样 `/tmp/plugin_lab13_run.log`（7/7 全 `done`，其中 2 条是假成功）、
  `/tmp/hilog13_run2.txt`；fork（then/catch + `===` + null 守卫）后
  `/tmp/plugin_lab13_run3.log`，TXT 真正拉起 `com.huawei.hmos.hinotepad`。
- **可自动化**：是（静态）：A74/A74b 输出 `unobserved-start-ability`（`await` / `.then` /
  回调重载都不误报），A75 输出 `assignment-in-condition`。

### P-124 【真机】Want 的 `type` 传通配 MIME（`image/` + 星号）：BMS 明确拒绝，`startAbility` 仍 resolve

- **现象**：`OpenFile.open(png, type: 'image/*')` 回 `done`；hilog：
  ```
  E C01120/foundation/BMS: default_app_mgr.cpp:IsSpecificMimeType:997 specific mimeType not allow contains *
  E C01336/foundation/AMS: [implicit_start_processor.cpp935]get targetAppInfo failed
  ```
  屏幕上是系统"选择打开方式"面板（`uitest dumpLayout` 能读到 `选择打开方式` /
  `仅此一次` / `始终`），目标应用并未启动。
- **复现条件**：同上；对照物：把 `type` 改成 `image/png`（或 `.txt` 走推断的
  `text/plain`），同一份 HAP 立刻正常拉起 `com.huawei.hmos.hipreview` / `hinotepad`。
- **根因**：HarmonyOS 的隐式匹配（`default_app_mgr`）不接受 `*` 通配 MIME。
  但 `startAbility()` 的 Promise 在**请求派发**阶段就 resolve，匹配失败发生在
  AMS 内部随后阶段，因此插件拿不到错误码。
- **判别**：hilog 出现 `specific mimeType not allow contains *`；或
  `main.open.png` 回 `done` 而前台没有任何图片应用。对照实验：同文件换成
  `image/png` 后前台变成 `com.huawei.hmos.hipreview/MainAbility`。
- **修法**：不要透传调用方的通配类型。按扩展名收窄：
  ```ts
  private normalizeType(type: string, path: string): string {
    if (!type.includes('*')) return type
    const ext = path.substring(path.lastIndexOf('.') + 1).toLowerCase();
    const concrete = AllType.get(ext);
    return concrete != null && !concrete.includes('*') ? concrete : 'application/octet-stream'
  }
  ```
- **实测**：fork 加入 `normalizeType` 后 `/tmp/plugin_lab13_run4.log` 9/9 全 PASS；
  `grep -c "specific mimeType not allow contains" /tmp/hilog13_run4.txt` = 0，
  `grep -c "implicit_start_processor.cpp935" /tmp/hilog13_run4.txt` = 0，
  `/tmp/lab13_after4.json` 顶层 root = `com.huawei.hmos.hipreview/MainAbility`。
- **可自动化**：是（静态）：A76 检测 `type:` / `typeString =` / `return` 位置的通配 MIME
  字面量，输出 `wildcard-mime-want`。

### P-125 【真机】`catch (e)` 假设抛出的是 BusinessError：OHOS `createPixelMap` 以裸字符串拒绝，`e.code`/`e.message` 全是 undefined

- **现象**：`FlutterImageCompress.compressWithFile()` 传入不存在的文件或损坏的 JPEG，
  Dart 侧抛：
  ```
  CompressError(code=undefined, msg=CompressError(undefined): compressWithFile)
  ```
  同一时刻 hilog：
  ```
  JSAPP: compressWithFile failed, code is undefined, message is undefined
  JSAPP: ... raw=ctor=String keys=[0,1,2,...] json="Bad source. e.g.,1.Image has invalid width or height..."
  ImageSource: [ImageSource]get valid image status fail on create pixel map, ret:62980111.
  ```
- **复现条件**：`flutter_image_compress 2.5.1 + flutter_image_compress_ohos 0.0.3+1`，
  HarmonyOS PC 真机；`compressWithFile` 传 (a) 不存在的路径、(b) 非 JPEG 内容
  （写入 `"this is not a jpeg at all"`）。两条都稳定复现。
- **根因**：
  ① 对**不存在**的文件，`image.createImageSource(path)` 返回 `undefined`，随后
  `imageSource.createPixelMap(...)` 解引用抛 `TypeError: Cannot read property
  createPixelMap of undefined`；
  ② 对**损坏**的 JPEG，`createImageSource` 返回对象，但 `createPixelMap` 的 Promise
  **以裸字符串拒绝**（诊断日志 `ctor=String`，值就是 `Bad source...` 那句），
  根本不是 `BusinessError`；
  ③ 插件 `tryAgain` 的 `catch (e)` 直接读 `e.code`/`e.message`，两者都是 `undefined`，
  原始错误码 `62980111` 与真实原因全丢。
- **判别**：hilog 出现 `compressWithFile failed, code is undefined`，且诊断日志里
  `ctor=String`（说明拒绝值是字符串而非 BusinessError）。此时不要怀疑图像文件格式，
  是错误处理层把信息丢了。
- **修法**：① 对 `createImageSource` 的返回值做 `== null` 守卫，显式抛
  `decode_failed`；② 把 `createPixelMap` / `packing` 分别包进 try/catch，归类为
  `decode_failed` / `encode_failed`；③ 用 `errMessage(e)` 归一化：
  ```ts
  const msg = (e != null && (e as ESObject).message != null)
    ? `${(e as ESObject).message}` : `${e}`;
  ```
  这样裸字符串也能拿到原文。fork 后 `missing.file` / `corrupt.jpeg` 都回
  `code=decode_failed`，message 分别是 `createImageSource(...) returned null/undefined`
  和原始 `Bad source...`。
- **实测**：修复前 `/tmp/plugin_lab14_run2.log`（`code=undefined`）、
  `/tmp/hilog14_run2.txt`；只加诊断 `/tmp/plugin_lab14_run3.log`（`raw=ctor=String`）；
  fork 后 `/tmp/plugin_lab14_run4.log` / `/tmp/plugin_lab14_run5.log` 全 8/8 PASS；
  `/tmp/hilog14_run5.txt` 里 `grep -c "code is undefined"` = 0。
- **可自动化**：是（静态）：A77 输出 `business-error-assumption`（`typeof e === 'string'`
  / `e instanceof Error` / `String(e)` / `e?.` 归一化不误报；纯日志不报）。

### P-126 【真机】`result.error(code, call.method, <真实 message>)` 参数错位：Dart 只读 message 槽，用户永远只看到方法名

- **现象**：即使拿到错误，Dart 侧 `CompressError.message` 也只是
  `"compressWithFile"`，真实原因 `"Bad source..."` 被塞进 `details` 后丢弃：
  ```
  CompressError(decode_failed): compressWithFile     # 修复前
  CompressError(decode_failed): Bad source. e.g.,...  # 修正槽位后
  ```
- **复现条件**：同 P-125；插件 `tryAgain` 里
  `result.error(`${e.code}`, call.method, `${e.message}`)`。
- **根因**：MethodChannel 的 `result.error(code, message, details)` 三个槽位的语义是
  「错误码 / 人读信息 / 附加数据」。插件把 `call.method` 放进 message 槽、真实错误放进
  details 槽；而 Dart 适配层
  `CompressError(e.message ?? e.code, code: e.code)` 只读 `PlatformException.message`，
  完全忽略 details。于是用户永远只看到方法名。
- **判别**：`CompressError.message` 恰好等于通道方法名（如 `compressWithFile`），
  而 hilog 里同一时刻 `message is Bad source...` —— 说明真实信息在 details 槽被丢弃。
- **修法**：交换槽位为 `result.error(code, message, call.method)`，让真实原因落在
  Dart 读取的 message 槽，方法名降级到 details。
- **实测**：`/tmp/plugin_lab14_run4.log`（message=`compressWithFile`）→
  `/tmp/plugin_lab14_run5.log`（message=`Bad source...`）。
- **可自动化**：是（静态）：A78 输出 `error-slot-swap`（message 槽恰为 `call.method`
  且 details 非空才报；正确顺序与空 details 不误报）。


### P-127 【真机】`PixelMapParams` 只给一维尺寸：OHOS `fetchFrameByTime` 把两个维度**一起**忽略，返回原分辨率

- **现象**：`video_thumbnail 0.5.6 + video_thumbnail_ohos 1.0.0` 原样适配包，
  `videoThumbnail(video: sample.mp4, maxWidth: 480, maxHeight: 0)` 产出
  `1920x1080`（源视频分辨率），`maxWidth: 0, maxHeight: 270` 同样 `1920x1080`；
  只有两维都给（`640x360`）才真的缩放。
- **复现条件**：HarmonyOS PC 真机，`sample.mp4`（1920x1080）。三个用例：
  `(480, 0)` / `(0, 270)` / `(640, 360)`；前两个稳定复现"整维被忽略"。
- **根因**：适配包直接
  ```ts
  let param: media.PixelMapParams = { width: maxw, height: maxh }
  await generator.fetchFrameByTime(timeMs * 1000, queryOption, param)
  ```
  传 `0` 给 `AVImageGenerator` 时，OHOS 不把 `0` 当成"该维保持原样"，而是
  **两个维度都不做缩放**，返回原始帧。
- **判别**：输出尺寸恰好等于源分辨率，且请求里有一维为 0；同一份素材两维都给时缩放正常
  → 不是宽高比算错，是参数被整体忽略。
- **修法**：单维时先取原始帧拿尺寸，再按宽高比补另一维二次取帧：
  ```ts
  const probeParam: media.PixelMapParams = { width: 0, height: 0 };
  const origin = await generator.fetchFrameByTime(timeUs, AV_IMAGE_QUERY_CLOSEST, probeParam);
  const info = await origin.getImageInfo();
  origin.release();
  if (width == 0) width = Math.max(1, Math.round(height * info.size.width / info.size.height));
  else height = Math.max(1, Math.round(width * info.size.height / info.size.width));
  ```
- **实测**：原样 `/tmp/plugin_lab15_run1.log` 14/21（两个单维用例 FAIL）；
  fork `/tmp/plugin_lab15_run7_final.log` 30/30，`data.scale.maxw480 480x270`、
  `data.scale.maxh270 480x270`、`butterfly.scale.maxw320 320x180`。
- **可自动化**：是（静态）：A79 输出 `single-axis-pixelmap-override`
  （两维槽位都是裸标识符且无尺寸探测才报；`getImageInfo` 补维、显式常量不误报）。

### P-128 【真机】`AV_IMAGE_QUERY_*_SYNC` 取帧在关键帧边界回退：6.0s 请求拿到 3.0s 帧

- **现象**：`butterfly.mp4`（关键帧 `[0, 3.003, 6.006]s`）请求 `6000ms`，
  `NEXT_SYNC` 返回 `3.003s` 那一帧；换 `CLOSEST_SYNC` 后请求 `3000ms` 又返回 `0s` 帧。
  缩略图时间轴整体错位，但「没报错、有图」。
- **复现条件**：同 P-127 工程。素材必须**多个关键帧 + 画面在动**；
  `sample.mp4` 只有单个关键帧 `[0.0s]`，所有时间点都返回同一帧，会把问题掩盖成"时间点正常"。
- **根因**：`NEXT_SYNC` / `PREVIOUS_SYNC` / `CLOSEST_SYNC` 都是「对齐到关键帧」语义，
  在关键帧边界附近会落到相邻关键帧；`timeMs` 只被当成"找哪个关键帧"的提示，
  不是"取这一时刻的画面"。
- **判别**：做连续时间扫描（0/1/2/3…7s），相邻输出**字节完全相同或呈阶梯跳变**
  → 是 SYNC 对齐；`AV_IMAGE_QUERY_CLOSEST` 下相邻帧应有稳定差异。
  单关键帧素材不能用于这条判定。
- **修法**：缩略图/timeMs 语义用 `media.AVImageQueryOptions.AV_IMAGE_QUERY_CLOSEST`，
  请求时刻与实际取帧时刻才对得上。只解码关键帧的播放器场景可继续用 SYNC。
- **实测**：`/tmp/plugin_lab15_run4.log`（CLOSEST_SYNC）26/27；
  `/tmp/plugin_lab15_run6_sync_control.log` 26/30，`sample` 的 1s/5s 与 t0 字节完全相同、
  `butterfly` 3s `diff=0%`；fork `/tmp/plugin_lab15_run5.log` / `run7_final.log` 30/30，
  `butterfly` 相邻帧 diff `6.3%–11.8%`，3000ms 连跑三次输出字节完全一致。
- **可自动化**：是（静态提示）：A80 输出 `sync-query-option-fragile`
  （`*_SYNC` 命中、`AV_IMAGE_QUERY_CLOSEST` 与注释不命中；只提示不改 verdict）。

### P-129 【真机】`result.error("", exc, "")`：错误码恒为空串，所有失败类型在 Dart 侧不可区分

- **现象**：缺失文件 / 损坏视频 / 非法输出目录 / 空路径，Dart 侧全是
  `PlatformException(code=<empty>, message=...)`，只有 message 不同；
  业务无法按错误类型重试或提示。
- **复现条件**：`video_thumbnail_ohos 1.0.0` 原样，`onResult()` 里
  `if (exc != "") { result.error("", exc, ""); }`。
- **根因**：错误码槽位传空串。MethodChannel 会照原样透传，Dart 拿到的
  `PlatformException.code` 就是 `""`，不是 `null`，也不是插件名 —— 表面"有 code"实则无信息。
- **判别**：`PlatformException.code` 为空字符串，且多类错误只差 message；
  hilog 里也看不到任何错误码字面量。
- **修法**：按失败阶段给稳定码，message 保留原始原因：
  ```ts
  result.error("file_open_failed" /* bad_args|decode_failed|encode_failed|file_write_failed */, message, null);
  ```
- **实测**：原样 `/tmp/plugin_lab15_run1.log` / `run2.log` 全部 `code=<empty>`；
  fork `/tmp/plugin_lab15_run7_final.log` 得到
  `error.missing.file file_open_failed`、`error.corrupt.file decode_failed`、
  `error.bad.path.dir file_write_failed`、`edge.empty.video bad_args`。
- **可自动化**：是（静态）：A81 输出 `empty-error-code`
  （首参恰为空串才报；具名码与变量码不误报）。

### P-143 【真机】ArkTS 里对系统 interface `implements media.MediaSource` 是伪依赖：SDK 加一个成员就编译失败

- **现象**：`just_audio_harmonyos 0.0.1` 在 API 26 SDK 上编译直接红：
  `Class '.../MediaSource.ets'.default' incorrectly implements interface '...@ohos.multimedia.media.MediaSource'.
   Type 'MediaSource' is missing the following properties from type 'MediaSource': enableOfflineCache, getID`，
  `COMPILE RESULT:FAIL {ERROR:2}`。同一份代码在 API 12 时代的 SDK 上是能编过的。
- **复现条件**：`MediaSource.ets` 里 `export default class MediaSource implements media.MediaSource`，
  而它其实只是**数据容器**（uri/header/mimeType）；真正传给 AVPlayer 的对象是
  `MediaAvPlayer.ets` 里 `media.createMediaSourceWithUrl(uri, headers)` 现造的。
- **根因**：`@ohos.multimedia.media.MediaSource` 是**会随 SDK 追加成员**的 interface
  （API 23 加 `enableOfflineCache(boolean)`、API 26.0.0 加 `getID(): string`）。
  `implements` 是「结构全等」约定，SDK 升一级就可能让老实现不满足；而这里的 class
  从来没被当成真 MediaSource 用过，这层 `implements` 纯属自找的强约束。
- **判别**：报错文案固定为 `incorrectly implements interface '...@ohos.multimedia.media.MediaSource'`
  + `Type 'X' is missing the following properties from type 'X': <成员名>`；
  在 `.d.ts` 里 `grep -n "enableOfflineCache\|getID" $SDK/ets/api/@ohos.multimedia.media.d.ts`
  能看到这些成员的 `@since` 版本，和你的 `compileSdkVersion` 对比即可确认是「SDK 变胖了」。
- **修法**：把 `implements media.MediaSource` 删掉（保留字段与 `media.AVMimeTypes` 引用即可），
  或者补齐新成员（`enableOfflineCache(_:boolean){}` / `getID(){return this.id}`）。
  **首选删 implements**：它本来就不是系统对象，别把系统 interface 当「鸭子类型标签」用。
- **实测**：`/tmp/lab25_build_fail_media_source.txt`（未改，编译红，ERROR:2）；
  删 `implements` 后同机同 SDK `flutter build hap --debug` 通过；`/tmp/lab25_hilog3.log` `SUMMARY ok=9 fail=0`。
- **可自动化**：是 —— 扫描插件 `ohos/**/*.ets` 中 `implements <系统 kit 的 interface>`
  且该 class 无对应下游 `setMediaSource/系统 API 入参` 用法即报黄。

### P-144 【真机】只是「间接依赖」`path_provider` 也要显式加 `path_provider_ohos`，否则 `setAsset` 抛 `MissingPluginException`

- **现象**：`just_audio` 的 `setAsset('assets/x.wav')` 立刻抛
  `MissingPluginException(No implementation found for method getTemporaryDirectory on channel plugins.flutter.io/path_provider)`，
  但 `AudioPlayer()` 构造、`setUrl` 全正常 —— 看起来像「just_audio 没适配」。
- **复现条件**：app 只写 `just_audio` + `just_audio_harmonyos`，
  **没有**显式声明 `path_provider` / `path_provider_ohos`。`just_audio` 的 pubspec 里
  `path_provider: ^2.0.0` 是被它自己拉进来的传递依赖。
- **根因**：federated 插件的「平台实现」只有在**宿主 pubspec 直接声明**对应 `*_ohos` 包时才会
  被 ohos 插件管理器注册；传递依赖里的 `path_provider` 走的是无实现的默认包，
  通道调用当然 `MissingPluginException`。`setAsset` 内部要把 asset 拷到临时目录 → 必用 path_provider。
- **判别**：异常里的 channel 名不是插件自己（`plugins.flutter.io/path_provider`）就一定先查传递依赖；
  `flutter pub deps --style=compact | grep path_provider` 看到 `path_provider` 但**没有** `path_provider_ohos`
  即命中。同批次 `path_provider` 单测是 OK 的（说明包本身没问题，是没被拉进来）。
- **修法**：宿主 pubspec 加 `path_provider: ^2.1.6` + `path_provider_ohos: 2.2.1`（显式两条）。
- **实测**：`/tmp/lab25_hilog1.log`（未加，`T1 PASS` 后立刻 `FAIL MissingPluginException ... getTemporaryDirectory`）；
  加两行后 `/tmp/lab25_hilog3.log` `T2 PASS duration=2000ms` … `SUMMARY ok=9 fail=0`。
- **可自动化**：是 —— 静态检查：宿主 pubspec 直接依赖的 federated 插件，其 `dependencies`
  里出现的 `*_plus`/`path_provider`/`audio_session` 等 federated 包，若存在同名 `*_ohos` 包而未声明即报红。

### P-145 【真机】不要用「ArkTS 侧是不是空壳」判适配：`rive_common` 的 OHOS 插件只有 `getPlatformVersion`，能力全走 FFI `librive_text.so`

- **现象**：`fluttertpc_rive_common`（OHOS 适配版）的 `ohos/src/main/ets/rive/RivePlugin.ets` 只实现
  `getPlatformVersion`，其余 `result.notImplemented()`；单看 ArkTS 会判「这是占位、没适配」。
  但真机上 Rive 动画**完整可用**：`RiveFile.import(vehicles.riv)` 解出 `artboard=Truck`、
  `animations=[idle,curves,bounce,bumpy]`、`stateMachine=bumpy`，`RiveAnimation.onInit` 正常回调且渲染不崩。
- **复现条件**：`rive: 0.13.20` + `dependency_overrides: rive_common → git fluttertpc_rive_common`。
- **根因**：rive 的 Dart 侧走 **FFI**，不靠 MethodChannel 传能力。`lib/src/dynamic_library_helper.dart`
  里 `Platform.isOhos → DynamicLibrary.open('librive_text.so')`（`Platform.isOhos` 来自 OHOS Flutter fork
  的 `dart:io`：`bin/cache/dart-sdk/lib/io/platform.dart:179 → operatingSystem == "ohos"`）；
  真正的 native 库由插件 `ohos/build-profile.json5` 的 `externalNativeOptions`（CMake，`abiFilters: arm64-v8a`）
  在 `flutter build hap` 时编译进 hap。
- **判别**：`unzip -l build/ohos/hap/entry-default-signed.hap | grep '\.so'` —— 能看到
  `libs/arm64-v8a/librive_text.so`（本机 3,087,184B）就说明 native 真打进去了；
  反之只有 ArkTS 没有 `.so`，才是真缺实现。首次构建耗时会从 ~35s 涨到 ~2min（在编 C++），这是正常信号。
- **修法**：判「是否适配」要看**能力通道形态**（MethodChannel / FFI / dartPluginClass）而不是只看 ArkTS 行数；
  FFI 类插件重点验 `.so` 是否进 hap，并给首次构建留出 2 倍以上时间预算。
- **实测**：`/tmp/lab26_hilog1.log` `T1 PASS RiveFile.initialize()（librive_text.so 已加载）` /
  `T2 PASS ... artboard=Truck` / `T3 RiveAnimation.onInit artboard=Truck` / `SUMMARY ok=3 fail=0`；
  hap 内 `libs/arm64-v8a/librive_text.so 3087184` 与 `libaaudio.so`。
- **可自动化**：是 —— 插件 pubspec 声明 `ffiPlugin` 或无 ArkTS 实现但有 `externalNativeOptions` 时，
  校验构建产物含预期 `.so`，否则给出「缺 native 库」结论而不是「未适配」。

### P-146 【真机】monorepo 适配仓库子包混用「git 子路径 / hosted 版本号」两种源 → `pub get` 版本求解失败

- **现象**：`audioplayers`（oh-flutter fork 6.8.1）直接以 git/path 引入必然失败：
  `Because every version of audioplayers from path depends on audioplayers_platform_interface from path
   and every version of audioplayers_windows from path depends on audioplayers_platform_interface from hosted,
   audioplayers from path is incompatible with audioplayers_windows from path.`
  —— 报的是「同一个包来自两个源」，不是版本号冲突。
- **复现条件**：仓库是 melos workspace（`packages/audioplayers`、`packages/audioplayers_ohos`、
  `packages/audioplayers_platform_interface` …），其中 `audioplayers_ohos` / `audioplayers` 用
  `git: {path: packages/...}` 指同仓库，而 `audioplayers_android/windows/web/linux/darwin` 用
  `audioplayers_platform_interface: ^7.2.0`（hosted）。另外全部子包带 `resolution: workspace`。
- **根因**：pub **不允许同一个包同时来自 git/path 与 hosted**（源码标识冲突）；melos 本地开发靠
  workspace 统一，一旦离开 workspace 单独消费，混源立刻暴露。`resolution: workspace` 还要求调用者本身在 workspace 内。
- **判别**：错误关键词是 `from path` vs `from hosted` / `from git`（而非版本区间）。
  `grep -rn "audioplayers_platform_interface" packages/*/pubspec.yaml` 就能看到两种源并存。
- **修法**（本机实测全绿）：把仓库 clone 到 `vendor/`，逐个 pubspec ① 删 `resolution: workspace`；
  ② 所有同仓库子包改相对 `path:`；③ 把 `audioplayers_platform_interface: ^7.2.0` 一律改成
  `path: ../audioplayers_platform_interface`；④ 宿主的 `path_provider` git 依赖改回
  `path_provider: ^2.1.6` + 宿主显式加 `path_provider_ohos`（见 P-144）。
- **实测**：未统一前 `flutter pub get` 两次失败（git 源一次、path 源一次，其余一致）；
  统一后 `/tmp/lab27_hilog2.log` `SUMMARY ok=8 fail=0`（含 resume 702ms / seek 1200ms / onPlayerComplete / 远端 mp3 3239ms）。
- **可自动化**：是 —— 消费 monorepo 前扫描其各子包 pubspec，`platform_interface` 类包出现 ≥2 种源即提示「需先统一源」。

### P-147 【真机】`TargetPlatform` 在 OHOS fork 多了 `.ohos`：任何**穷尽 switch** 的三方包编译期直接红（chewie / material_ui）

- **现象**：`flutter build hap --debug` 在 kernel_snapshot 阶段失败：
  `Error: The type 'TargetPlatform' is not exhaustively matched by the switch cases since it doesn't match 'TargetPlatform.ohos'.`
  两类独立命中：① `chewie-1.17.4/lib/src/helpers/adaptive_controls.dart:11`
  `switch (Theme.of(context).platform)`；② `material_ui-1.11.1` 里 **170 条**
  `not exhaustively matched` 编译错误、横跨 **37 个源文件**（`about.dart`、`app_bar.dart`、
  `theme_data.dart`、`typography.dart`、`scaffold.dart`、`tooltip.dart` …）。
  报错栈里 `- 'TargetPlatform' is from 'package:flutter/src/foundation/platform.dart' (oh-flutter fork)`。
- **复现条件**：任何 `switch (TargetPlatform)` 且**没有 default** 的 Dart 代码，用 `-dTargetPlatform=ohos` 编译。
  chewie 1.18.0 起改成依赖 `material_ui ^1.11.1`（Flutter 3.47 起 material 拆包），
  于是连「只是升级一个小版本」都会突然整包编不过；1.17.4 则是 chewie 自己那处 switch。
- **根因**：OHOS fork 在 `TargetPlatform` 枚举里加了 `ohos` 值，而 Dart 的穷尽 switch 检查以枚举全集为准；
  上游包按官方全集写 `case`，到 fork 上就「少一个分支」。这与 `default` 缺失耦合——加 `default` 的包不受影响。
- **判别**：错误固定 `not exhaustively matched ... doesn't match 'TargetPlatform.ohos'`，
  且只在 `-dTargetPlatform=ohos` 下出现（`flutter build apk`/`analyze` 可能不报）。
  用 `grep -rn "switch (.*platform" ~/.pub-cache/hosted/pub.dev/<pkg>-<ver>/lib` 定位。
- **修法**：给该 switch 补 `case TargetPlatform.ohos:`（按 Material 处理即可，与 android 同组），或加 `default:`。
  实践上把包 vendor 到 `forks/<pkg>` 打一行补丁最稳；**不要**为了绕这个去改 `ohos/` 或关掉检查。
  该动作已固化成确定性算子 `scripts/patch_enum_dep.mjs`（从 `package_config.json` 定位实际包→复制到 `.flutter-ohos/forks/<pkg>/`→三类插入→写 `pubspec_overrides.yaml`，幂等、只写 fork）。**降级不是解法**：实测 `material_ui 1.10.0` 同样 66 处报错（1.11.1 也是），只有补 ohos 分支才编得过；1.9.x 之前未复现，故 `brokenFrom` 记 1.10.0。
- **实测**：`chewie 1.17.4` 未改 → `BUILD FAILED`（`../../.pub-cache/.../adaptive_controls.dart:11:31`，同一行报两次）；
  换 `chewie ^1.18.1`（拉进 `material_ui 1.11.1`）→ `/tmp/lab28_build_fail_material_ui.log`
  170 条 `Error:`、（`build_exit=1`）；
  同一份工程仅给 `forks/chewie` 加 `case TargetPlatform.ohos:` → `✓ Built ...hap`，
  `/tmp/lab28_hilog1.log` `SUMMARY ok=8 fail=0`（init 7540ms 1280x720 / play 1075ms / pause 不动 / seek 2000ms / 坏 asset 抛可捕获 PlatformException）。
- **可自动化**：是 —— 编译失败指纹收录 `doesn't match 'TargetPlatform.ohos'`，
  并给出「在 `<file>:<line>` 的 switch 补 case/默认分支」的定位。

## 待验证清单

以下是**已被怀疑但没有实测到**的条目，**不进上面的正文**，等真机复现后再转正：

- `dependency_overrides` 在无版本冲突时不生效（设计期记录，本仓库尚未实际触发）。

### P-121 【自检/审计】主包最新版 + 旧 `*_ohos` 适配包：`pub get` 能过、kernel 编译才炸（platform_interface 小版本内破坏性改动）

- **现象**：`geolocator: 14.1.2 + geolocator_ohos: 0.0.3`，`flutter pub get` 成功
  （`Changed 19 dependencies!`），`flutter build hap --debug` 在 kernel 阶段失败：
  ```
  .../geolocator_ohos-0.0.3/lib/src/location/position_ohos.dart:73:18:
  Error: The argument type 'DateTime?' can't be assigned to the parameter type 'DateTime'.
  - 'DateTime' is from 'dart:core'.
        timestamp: timestamp,
                   ^
  Target kernel_snapshot_program failed: Exception
  ```
- **复现条件**：空工程 `dependencies: geolocator: 14.1.2 / geolocator_ohos: 0.0.3`，
  不加 `dependency_overrides`；`lib/main.dart` 只 import `geolocator` 并调
  `Geolocator.getCurrentPosition()`（探针本身不引用 `geolocator_ohos` 的类）。
  `flutter pub get` 退出 0，`flutter build hap --debug` 退出 1。
- **根因**：`geolocator 14.1.2` 要 `geolocator_platform_interface ^4.4.0`，适配包声明
  `^4.1.0`；caret 只锁 major，`^4.1.0` 允许 4.4.x，于是两者能同时解析 —— 但 4.1.1 → 4.4.1
  把 `Position.timestamp` 从 `DateTime?` 改成 `DateTime`（`lib/src/models/position.dart`
  逐行 diff 可见），适配包 `timestamp: timestamp` 传的仍是可空值，编译才报。
- **判别**：`pub get` 成功但 kernel 报 `The argument type 'X?' can't be assigned to the
  parameter type 'X'` / `has no getter 'y'`，且报错文件在 `*_ohos-*` 里 → 先查两边对
  `platform_interface` 的**最低版本**是否跨 minor，而不是去改业务代码。
- **修法**：主包回退到与适配包同期版本，并显式钉住接口包：
  ```yaml
  dependencies:
    geolocator: 12.0.0
    geolocator_ohos: 0.0.3
  dependency_overrides:
    geolocator_platform_interface: 4.1.1
  ```
  回退后同一份探针 18 项里 17 项通过（唯一失败见 P-122）。或 fork 适配包按 4.4.x 改。
- **实测**：`/tmp/geo14a`（14.1.2）`flutter build hap --debug` 日志
  `/tmp/geo14_build.log`；`/tmp/geo14_build.json` 经 `parse_errors.mjs` 归到
  `adapter-interface-drift`（`summary.matched=1 / unknown=0`）。
- **可自动化**：是（工具链 + 归因）：`parse_errors.mjs` 的 `adapter-interface-drift`
  模式（自检 P9 锁优先级），`error-fingerprints.jsonl` 同名条目给修法。

### P-122 【真机】`Geolocator.getCurrentPosition()` 应用层入口必然失败：适配包把公开 `LocationSettings` 收窄成私有子类

- **现象**：授权后调用应用层默认 API
  `Geolocator.getCurrentPosition(desiredAccuracy: LocationAccuracy.best, timeLimit: 15s)`：
  ```
  _AssertionError: 'package:geolocator_ohos/src/location/location.dart':
  Failed assertion: line 97 pos 7:
  'locationSettings == null || locationSettings is CurrentLocationSettingsOhos'
  ```
  同一轮里直接用 `CurrentLocationSettingsOhos` 调平台层 API 成功：
  `lat=31.24650087 lon=120.78749992 acc=5000.0`。
- **复现条件**：`geolocator 12.0.0 + geolocator_ohos 0.0.3 + platform_interface 4.1.1`，
  HarmonyOS PC 真机；先给"大致位置"授权（`requestPermission` → `whileInUse(2)`），
  再调应用层 `Geolocator.getCurrentPosition()`。
- **根因**：主包 `lib/geolocator.dart:116` 在非 Android 平台构造基类
  `LocationSettings(accuracy:, timeLimit:)`，而适配包 `getCurrentPosition`
  （`location.dart:97`）与 `getPositionStream`（`location.dart:162`）都断言参数必须是
  适配包私有子类。**默认入口与适配包的类型契约互相矛盾**，跟权限、精度都无关。
- **判别**：`_AssertionError` 指向 `location.dart:97/162` 且消息含
  `should be CurrentLocationSettingsOhos` / `a LocationSettingsOhos`；此时不要再去查权限。
  授权状态用 `bm dump -n <bundle>` 的 `reqPermissionStates` 独立确认
  （大致位置 `[0, 0, -1]`、精确位置 `[0, 0, 0]`）。
- **修法**：短期绕开应用层，直接调平台实现并传适配包 settings：
  ```dart
  GeolocatorPlatform.instance.getCurrentPosition(
    locationSettings: const CurrentLocationSettingsOhos(priority: ..., scenario: ...),
  );
  ```
  长期修适配包：assert 放宽到基类 `LocationSettings`（缺失字段给默认值），
  否则所有使用 `Geolocator.*` 默认入口的业务都要改代码。
- **实测**：`/tmp/plugin_lab11_run2.log`（同轮 `ALL DONE results=18 fails=1`，唯一 FAIL
  就是 `geolocator.getCurrentPosition.applevel`）；`/tmp/hilog11_run2_pid.txt`；
  `bm dump` 前后 `/tmp/bm_lab11_after_approx.txt`、`/tmp/bm_lab11_after_precise.txt`。
- **可自动化**：是（静态）：`audit_adapter_surface` 的 A70/A71
  输出 `strict-settings-subtype-assert`（不改 verdict）。

### P-130 【真机】`video_player` 平台实现 `create` 抛异常 → `controller.dispose()` 永久挂起

- **现象**：缺失 asset / 缺失文件时 `initialize()` 明明几毫秒就抛出
  `PlatformException`，但只要探针在 `finally` 里 `await c.dispose()`（不带超时），
  整条用例就在 25s 外层超时里报 `TIMEOUT`，看起来像"错误路径挂起"。隔离跑单条用例
  时同一条错误却瞬间返回 —— 差异只在清理是否对 `dispose()` 加了超时。
- **复现条件**：`video_player 2.14.1 + video_player_ohos 1.0.0`（本地 fork，
  HarmonyOS PC / API 26）。
  `VideoPlayerController.asset('assets/does_not_exist.mp4').initialize()` 抛错后
  调 `dispose()`；缺失文件走 `getFileFdByPath` 的 `open_failed` 同理。
- **根因**（核心库代码级契约）：`video_player-2.14.1/lib/video_player.dart`
  `initialize()` 第 614–616 行
  `_playerId = await _videoPlayerPlatform.createWithOptions(...); _creatingCompleter!.complete(null);`
  —— `createWithOptions` 抛异常时第二行不执行，`_creatingCompleter` 永不完成；
  `dispose()` 第 707–708 行 `await _creatingCompleter!.future;` 于是永久等待。
  平台的真实契约是：`create` **不抛异常**，返回一个 playerId，再经 event channel 发
  `error` 事件，由 `errorListener` 走 `initializingCompleter.completeError`。
- **判别**：`initialize()` 抛错后 `dispose()` 不返回；`dispose` 的 Future 卡在
  `_creatingCompleter.future`。若把错误路径的 dispose 换成
  `dispose().timeout(2s)` 后用例立刻变绿，就是本坑，不是适配包没回错误。
- **修法**：
  1. 探针/业务侧：错误路径上的 `dispose()` 一律加超时守卫
     （`try { await c.dispose().timeout(...); } catch (_) {}`）。
  2. 适配包侧：`create` 失败不要 throw，而是分配 textureId、注册 event channel 后
     推送 error 事件，符合官方平台契约。
- **实测**：`/tmp/plugin_lab17_run2.log`（A10/A11 报 `TIMEOUT`，但
  `/tmp/plugin_lab17_diag.log` 里同一错误 5ms 内返回）；dispose 加 2s 守卫后
  `/tmp/plugin_lab17_run4.log` 13/13 全绿（缺失 asset →
  `PlatformException(Asset not found ...)`，缺失文件 → `PlatformException(open_failed ...)`）。
- **可自动化**：部分（探针口径）：错误路径用例的 dispose 必须带超时，否则会把
  核心库挂起误判成适配包挂起；静态审计可提示 `create(...)` 内、分配 textureId 之前
  抛出的 `throw`（本仓尚未落地该断言，先记为运行期口径）。

### P-131 【真机】`system_basic` + `user_grant` 权限（`READ_IMAGEVIDEO`/`WRITE_IMAGEVIDEO`）：声明就装不上（9568289），不声明则恒 denied

- **现象**：`photo_manager 3.12.0`（主包已自带 ohos 实现）在宿主 `module.json5`
  声明 `ohos.permission.READ_IMAGEVIDEO` / `WRITE_IMAGEVIDEO` 后，
  `hdc install` 直接失败：
  `code:9568289 error: install failed due to grant request permissions failed. PermissionName: ohos.permission.READ_IMAGEVIDEO`。
  把这两条声明删掉能装上，但 `requestPermissionExtend()` 12ms 就回
  `PermissionState.denied`，`saveImage` 报 `PlatformException(code=no ohos.permission.WRITE_IMAGEVIDEO)`。
- **复现条件**：HarmonyOS PC / API 26，`devecocli` 自动签名的 debug profile
  （`~/.ohos/config/default_ohos_*.p7b`）。权限侧：`availableLevel=SYSTEM_BASIC`、
  `grantMode=USER_GRANT`、`provisionEnable=true`。
- **根因**（两处独立证据）：
  1. 设备侧权限定义 `atm dump -d -p ohos.permission.READ_IMAGEVIDEO` →
     `"availableLevel": "SYSTEM_BASIC"`、`"provisionEnable": true`。
     `system_basic` 只能在 provisioning profile 的 `acls.allowed-acls` 里授权。
  2. 本地 profile 解析出来
     `"permissions":{},"acls":{}`（命令见下）。安装器遇到"requestPermissions 里有
     system_basic、profile 里没有对应 ACL"即整包拒绝 —— 注意失败点是**安装**，
     不是运行时授权。
  3. 反向也堵死：不声明权限时 `atm perm -g -i <tokenId> -p ohos.permission.READ_IMAGEVIDEO`
     回 `Error: Permission 'ohos.permission.READ_IMAGEVIDEO' is not requested by the application.`，
     hilog `[IsPermissionRequestedInHap]Can not find permission: ohos.permission.READ_IMAGEVIDEO from request permission!`。
     即"先装后补授权"这条路也走不通。
- **判别**：
  ```bash
  # a）权限级别（设备侧，最权威）
  hdc shell "atm dump -d -p ohos.permission.READ_IMAGEVIDEO"   # availableLevel=SYSTEM_BASIC
  # b）签名 profile 里有没有 ACL（本地）
  openssl asn1parse -inform DER -in ~/.ohos/config/default_ohos_*.p7b \
    | grep -o '"acls":{[^}]*}'                                # 实测 "acls":{}
  # c）安装是否被"授予请求权限"卡住（而不是签名/兼容性）
  hdc install -r build/ohos/hap/entry-default-signed.hap      # code:9568289
  ```
  三条里只要有 a）+b）成立，就不是插件 bug，不要再改 Dart/ArkTS 代码试。
- **修法**：
  1. **正路**：拿到带 ACL 的 profile —— 在 AGC 为应用申请该受限权限，
     或 `devecocli auth login` 后重跑 `devecocli signature generate --force`
     （自动签名会连同 `requestPermissions` 一起申请 ACL），再 `hdc install`。
  2. **绕开权限的合规替代**：改用系统 Picker（`PhotoViewPicker` /
     `photoAccessHelper.PhotoSelectOptions`）选图，这条路径不需要该权限；
     需要全库枚举/后台读取时才必须申请 ACL。
  3. **探针侧**：权限前置失败时，后续用例一律记 `BLOCK`，不许让下游用例自己
     跑出 `FAIL`/`OK`（见 P-133 的假绿）。
- **实测**：`/tmp/plugin_lab18_run1.log`（无权限版：`A1.permission FAIL`、
  `A15 ... OK :: PlatformException(code=no ohos.permission.WRITE_IMAGEVIDEO)` ——
  权限错误被当成业务错误路径"通过"）、`/tmp/plugin_lab18_run2.log`
  （加权限门禁后 `SUMMARY ok=0 fail=1 blocked=14`）；安装失败输出见本节"现象"；
  profile `"acls":{}` 由上面的 `openssl asn1parse | grep` 实测得到。
- **可自动化**：是（阶段 2 只读判型）：解析宿主 `module.json5` 的 `requestPermissions`
  + SDK `PermissionDefinitions.json`，凡 `availableLevel=system_basic` 且
  `grantMode=user_grant` 的权限，直接在计划里写"需要 ACL，本地 debug 签名不可用"；
  再解析 profile 的 `acls` 为空则判前置不满足。

- **复现（跨工程）**：从 lab18 复制出 lab19 时，`module.json5` 里的两条媒体权限
  被一起带过去，`flutter run` 首次安装即 `code:9568289`（同样 `PermissionName:
  ohos.permission.READ_IMAGEVIDEO`），删掉声明后立即恢复正常安装 —— 说明这份特权权限
  声明会随工程模板/拷贝扩散，遇到"新工程还没写代码就装不上"先查残留的 `requestPermissions`。

### P-132 【自检/审计】`photo_manager` OHOS 侧 `mimeType` 填的是数字 `photoType`（`"1"`/`"2"`），不是 MIME

- **现象**：`AssetEntity.mimeType` 在鸿蒙上拿到 `"1"`（图片）/`"2"`（视频），
  `startsWith('image/')` 一律为假；Android/iOS 上同一字段是 `image/png`。
- **复现条件**：`photo_manager 3.12.0` 的 `ohos/src/main/ets/components/plugin/handlers/PhotoAssetHandler.ets`。
- **根因**（代码级契约）：`photoAssetToMap()` 第 467 行把
  `PhotoKeys.PHOTO_TYPE`（`PhotoType` 枚举：1=IMAGE、2=VIDEO）当成 MIME 写进 map：
  `['mimeType', media_type?.toString()]`；Dart 侧
  `lib/src/utils/convert_utils.dart:133` 原样 `mimeType: data['mimeType'] as String?`，
  于是 `"1"` 一路传到业务层，类型是 `String` 所以 `as String?` 不报错，只在语义上错。
- **判别**：
  ```bash
  grep -n "mimeType" \
    ~/.pub-cache/hosted/pub.flutter-io.cn/photo_manager-3.12.0/ohos/src/main/ets/components/plugin/handlers/PhotoAssetHandler.ets
  # 467:        ['mimeType', media_type?.toString()],
  grep -n "mimeType: data\['mimeType'\]" \
    ~/.pub-cache/hosted/pub.flutter-io.cn/photo_manager-3.12.0/lib/src/utils/convert_utils.dart
  # 133:      mimeType: data['mimeType'] as String?,
  ```
  单测口径：`expect(entity.mimeType, startsWith('image/'))`，不要只 `isNotNull`。
- **修法**：OHOS 侧按扩展名/`PhotoKeys.MIME_TYPE` 计算真实 MIME（或实现
  `getMimeTypeAsync` 的 OHOS 分支）；Dart 侧不要用 `isNotNull` 断言该字段。
- **实测**：本次受 P-131 阻塞未能在真机上跑出该字段（权限未通），故按
  `【自检/审计】` 记账；上面的 `grep` 命令可直接复跑。权限打通后应把
  `A10.mimeType` 的失败输出补进本条的"实测"。
- **可自动化**：是：把"OHOS 侧 `mimeType` 必须来自 MIME 字段/扩展名，且能过
  `^[a-z]+/[a-z0-9.+-]+$`"写成断言。

### P-133 【自检/审计】探针把"权限拒绝"当成业务错误路径通过：假绿（`A15 OK :: PlatformException(code=no ohos.permission...)`）

- **现象**：权限被拒时，错误路径用例（"删除一个不存在的 id 必须抛
  `PlatformException`"）照样 `OK`，汇总出现 `ok=1 fail=14`，
  看起来"至少错误路径是对的"，实际那条用例只证明了"没有写权限"。
- **复现条件**：`photo_manager 3.12.0` + 未声明/未授予 `WRITE_IMAGEVIDEO` 的宿主；
  探针里 A1 失败后仍继续跑 A2–A15。
- **根因**：探针只断言"抛了 `PlatformException` 且 code 非空"，
  没有排除 `401`/`201`/`*permission*` 这类**前置条件型**错误码；
  同时缺少"前置失败 ⇒ 后续用例 BLOCK"的门禁，于是前置失败被下游用例
  用另一种失败形式"消费"掉。
- **判别**：看失败用例的 `PlatformException.code` 是不是
  `no ohos.permission.*` / `201` / `401`；把这类错误算作业务结论即为假绿。
- **修法**：探针加两件东西：
  1. 前置门禁：`A1.permission` 用 `needsAuth:false` 跑，失败则其余用例直接
     `BLOCK`（不计 ok、不计 fail），汇总里单列 `blocked=N`；
  2. 错误路径用例显式排除权限错误：
     ```dart
     _expect(!_looksPermissionDenied(e),
         'error is a permission denial, not a missing-asset path: code=${e.code}');
     ```
- **实测**：`/tmp/plugin_lab18_run1.log`
  `A15.error.missing :: fromId=null deleteBogus=PlatformException(code=no ohos.permission.WRITE_IMAGEVIDEO)` + `SUMMARY ok=1 fail=14`；
  改后 `/tmp/plugin_lab18_run2.log` `SUMMARY ok=0 fail=1 blocked=14`。
- **可自动化**：是：汇总器对 `PASS/OK` 行做"错误码是否属前置类"的反向扫描，
  命中即拉红（与 V9 的 `suspectPass` 同类）。

### P-134 【真机】像素/尺寸断言照"直觉值"写死 → 假红（lottie `endFrame=29.99`、screenshot `175x175`）

- **现象**：lab19 首轮 12 条里 3 条 `FAIL`，但三个包实际功能都正常：
  `L1.composition.parse :: frames=0.0..29.99`、`P3.captureAndSave :: saved image=175x175`、
  `S3.widget.render :: No Overlay widget found`。
- **复现条件**：纯 Dart 图形/截图类包 + 手写期望值：断言 `endFrame == 30`、
  `100x100`，以及把根 `State.context`（位于 `MaterialApp` 之上）当渲染挂载点。
- **根因**：三条期望值都不是库语义：
  - lottie 解析把 `endFrame` 置为 `op - 0.01`（末帧开区间），`duration` 仍到 1000ms；
  - `ScreenshotController.capture()` 未传 `pixelRatio` 时取
    `MediaQuery.devicePixelRatio`（本机 1.75 → 175x175）；
  - 根 `State.context` 在 `MaterialApp` 之上，没有 `Overlay`，要用
    `navigatorKey.currentState!.overlay!` 作为插入点。
- **判别**：`FAIL` 的实测值与期望呈"固定小量/固定倍数"偏差（29.99、1.75×），
  且同批其余用例全绿 → 先怀疑断言标定，不要动包。
- **修法**：期望值只从三处来 —— 库源码常量/文档、一次日志实测、设备 `dpr`。
  尺寸断言写 `(100 * dpr).round()`；动画帧断言写成"±0.05 容差 + duration 区间"；
  挂载点用 `navigatorKey.currentState!.overlay!`。
- **实测**：`/tmp/plugin_lab19_run1.log`（S3/L1/P3 `FAIL`）→ 标定后
  `/tmp/plugin_lab19_run3.log` `SUMMARY ok=12 fail=0`，其中 `P3` 行自带 `dpr=1.75`，
  可直接复算 175 这个数字。
- **可自动化**：部分 —— 可 lint "尺寸断言必须引用 dpr / 帧断言必须带容差"，
  库语义常量仍需人工核；这与 P-133 的假绿互为镜像（一个把错误算成通过，一个把正确算成失败）。

### P-135 【真机】OHOS 上 `Clipboard.getData` 失败即**静默 `null`**：`Pasteboard.text` 读回 `null` ≠ 剪贴板为空

- **现象**：`pasteboard 0.6.2` 在 OHOS 真机上 `writeText` 成功、`clipboard watcher` 也能收到
  `update` 事件，但 `Pasteboard.text` 恒为 `null` 且**不抛任何异常**（`B0.engine.clipboardGetData.raw :: raw=null err=none`）。
- **复现条件**：宿主 `module.json5` 未声明 `ohos.permission.READ_PASTEBOARD`
  （多数模板只有 `INTERNET`），Dart 侧走 `Clipboard.getData(Clipboard.kTextPlain)`。
- **根因**（源码级，`PlatformPlugin.ets#getClipboardData`）：
  1. 先 `requestPermissionsFromUser(['ohos.permission.READ_PASTEBOARD'])`；
  2. 权限未在 `module.json5` 声明 → `authResults[0] == 2`（`INVALID_REQ`）→
     **`result.success(null)`**（只打一行 `Log.i`），而不是 `result.error`；
  3. Dart 侧 `Clipboard.getData` 拿到 `null` → `Pasteboard.text == null`。
  该权限 `availableLevel=system_basic`、`grantMode=user_grant`，属受限权限（P-131 同族）：
  声明后 `hdc install` 直接 `code:9568289 / PermissionName: ohos.permission.READ_PASTEBOARD`，
  本机自动签名 profile 解析 `"acls": {}` 无法授权。
- **判别**：三步对照，缺一不可 ——
  ```dart
  // ① 绕开包直打 engine 通道，确认是 engine 层还是包层
  await SystemChannels.platform.invokeMethod('Clipboard.getData', 'text/plain'); // 期望非 null
  // ② 写后读回
  Clipboard.setData(const ClipboardData(text: 'x'));
  final d = await Clipboard.getData(Clipboard.kTextPlain); // null = 权限路径
  // ③ 声明权限后重装，看是不是 9568289
  ```
  `null` 且 `err=none` → 判"权限静默拒绝"，**不许**记成"剪贴板为空 / 平台不支持读"。
- **修法**：宿主若要读剪贴板，必须走 ACL 授权通道（与 P-131 同一套）；
  探针侧把 `text == null` 断言成**明确的 silent-null 结果**并在 detail 里写归因
  （`read=null silently (READ_PASTEBOARD not grantable: ACL empty, install 9568289)`），
  而不是让它以 `FAIL read="null"` 的形式出现——后者会被误读成插件 bug。
- **实测**：`/tmp/plugin_lab20_run2.log`（声明权限后 `code:9568289`）、
  `/tmp/plugin_lab20_run4.log`（`B0 raw=null err=none`、`B1 OK :: write ok; read=null silently`、
  `SUMMARY ok=11 fail=0`）。
- **可自动化**：是 —— 探针模板内置"读回 null 时直打 engine 通道"的对照分支，
  对比后自动归因为 `SILENT_NULL(permission)`。

### P-136 【真机】`pasteboard` 在 OHOS 上**读抛异常、写静默无操作**：白名单在通道调用之后

- **现象**：同一个包同一平台，四个 API 三种行为：
  `files()` → `MissingPluginException`；`image` → `MissingPluginException`；
  `writeImage(png)` → 静默完成、不抛（随后 `image` 仍抛）；`writeText` → 成功。
- **复现条件**：`pasteboard 0.6.2`（`pasteboard_platform_io.dart`）+ 无 OHOS 实现的宿主。
- **根因**：Dart 侧平台白名单位置不一致 ——
  - `image` getter **先** `_channel.invokeMethod('image')`，**再**按
    `Platform.isMacOS|Linux|iOS|Android` 决定是否返回数据 → OHOS 上先炸在通道缺失；
  - `writeImage` **先**过白名单（不含 OHOS）→ 直接 no-op，请求从未发出；
  - `text/writeText` 根本不走 `pasteboard` 通道（走 engine `SystemChannels.platform`，见 P-135）。
  即"能力有无"与"是否报错"取决于白名单写在通道调用前还是后，不能靠"没抛异常 = 支持"。
- **判别**：对"未支持平台"逐个 API 记录 `throw / silent-noop / ok` 三态，
  并用直连 `MethodChannel('pasteboard').invokeMethod(...)` 做对照：
  直连抛 `MissingPluginException` 才证明"包没写白名单"，不是"鸿蒙实现有 bug"。
- **修法**：探针按 API 分别断言三态，别用一个"unsupported ⇒ null"的假设套全部；
  对 `writeImage` 这类静默 no-op 必须补一条"读回不可用"的断言，否则会得到假绿。
- **实测**：`/tmp/plugin_lab20_run4.log`
  `B4 :: Pasteboard.image -> MissingPluginException(...); direct -> MissingPluginException(...)`、
  `B5 :: writeImage(png=222B) silent no-op; image -> MissingPluginException(...)`。
- **可自动化**：是 —— 探针模板对每个 API 生成"包 API / 直连通道"两行结果，
  静默 no-op 计入 `UNSUPPORTED_SILENT` 而非 `OK`。

### P-137 【自检/审计】断言消息里的 `x!` 是 eager 求值 → `_TypeError` 顶掉断言，真实结论被埋

- **现象**：`B1` 明明拿到了预期结果（`raw=null`、写成功），却报
  `FAIL B1 :: _TypeError: Null check operator used on a null value`；
  `B5` 同型。修掉 `!` 后同一份探针 `ok=11 fail=0`。
- **复现条件**：把判空断言写成
  `_expect(err == null, 'threw: ${_err(err!)}')` —— Dart 在**调用前**就求值实参，
  `err!` 先抛，`_expect` 从未执行，`ASSERT-FAIL` 的原始信息永远看不到。
- **根因**：`run()` 只捕获到 `_TypeError`，于是"断言失败"被伪装成"探针代码崩溃"，
  与 P-133（假绿）互为镜像：一个把真实失败藏起来，一个把真实结论藏起来。
- **判别**：FAIL 的 detail 是 `_TypeError` / `Null check operator` / `LateInitializationError`
  而不是 `ASSERT-FAIL` → 一定是探针自身的空安全写法问题，不是被测包的问题。
- **修法**：断言消息里禁止裸 `!`，用 `x ?? 'none'` 或先落局部变量；
  并在 `run()` 里把非 `Fail` 异常标成 `PROBE_BUG`（与业务 FAIL 分开计数）。
- **实测**：`/tmp/plugin_lab20_run3.log`（`FAIL B1/B5 :: _TypeError ...`，
  但同文件 `B0 raw=null` 已证明真实行为）→ `/tmp/plugin_lab20_run4.log`
  `SUMMARY ok=11 fail=0`。
- **可自动化**：是 —— 对探针源码做 `grep -n '!}' lib/*.dart` 式扫描，
  或断言 detail 中 `_TypeError` 出现即判 `PROBE_BUG` 并单独汇总。

### P-138 【真机】`openharmony-sig/flutter_sqflite` 是 monorepo：只取 `sqflite/` 子目录 → `sqflite_ohos` 找不到

- **现象**：`flutter pub get` 直接失败：
  `Because every version of sqflite from path depends on sqflite_ohos from path which doesn't exist
  (could not find package sqflite_ohos at "../third_party/sqflite/sqflite_ohos"), sqflite from path is forbidden.`
- **复现条件**：用了 `git clone --filter=blob:none --sparse` 只 checkout `sqflite/`，
  或把 repo URL 的 `path:` 指到子目录而本地只有该子目录。
- **根因**：fork 的 `sqflite/pubspec.yaml` 写的是**相对路径依赖**
  `sqflite_ohos: {path: ../sqflite_ohos}`；原生实现（`SqflitePlugin.ets`、`SqlHandler.ets`、
  `BatchOperation.ets`、`SqfliteWorker.ets`）整个在**同级** `sqflite_ohos/` 包里，
  `sqflite` 只保留 Dart 门面 + `ohos.default_package: sqflite_ohos` 的声明。
- **判别**：`ls third_party/sqflite` 只有 `sqflite/` 没有 `sqflite_ohos/`；
  `grep -n "path: ../sqflite_ohos" third_party/sqflite/sqflite/pubspec.yaml` 能对上。
- **修法**：整仓克隆（或 `git` 依赖 `path: sqflite` 指向仓库内的 `sqflite` 子目录），
  再 `dependency_overrides.sqflite: path: third_party/sqflite/sqflite`。
  不要为了省体积只 sparse-checkout 这一个包。
- **实测**：`/tmp/sqflite_subdir_test/app` 复现上述 pub 报错；
  整仓克隆后 `/tmp/plugin_lab21_run1.log` `SUMMARY ok=19 fail=0`（sqflite 9/9、
  hive_ce 5/5、sembast 4/4）。
- **可自动化**：是 —— 依赖体检脚本对每个 path 依赖读 pubspec，检查其中所有
  `path:` 相对依赖是否真实存在（同类问题适用于所有 SIG monorepo：
  `flutter_sqflite` / `flutter_video_player` 等都把实现拆成 `*_ohos` 同级包）。

### P-139 【真机】MethodChannel 传「裸标量」而原生侧 `call.argument('id')` → `ClassCastException`

- **现象**：`cancel(2101)` 必抛
  `PlatformException(code=notification_operation_failed, message=ClassCastException)`，
  同一插件的 `cancelAll()`（不带参数）却正常返回。
- **复现条件**：Dart 侧 `channel.invokeMethod('cancel', id)` —— **第二个位置参数是 int 本身**；
  原生侧按「参数是 Map」来读：`call.argument('id')`。`MethodCall.argument(key)` 的实现是
  `(arguments as Map<...>)[key]`，`int` 不是 `Map` → cast 失败。
- **根因**：两端对 `arguments` 形状的约定不一致。传标量时原生只能读 `call.args`
  （`call.argument` 只适用于 map 形状）；而 `show()` 那条路传的是 `{'id':…,'title':…}`，
  所以同一个包里一条好一条坏 —— 这类「同包半通」最容易被误判成「实现没有」。
- **判别**：`grep -n "invokeMethod('cancel'" lib/**/*.dart` 看第二个实参是不是 map；
  再看 `.ets` 里是 `call.argument('id')` 还是 `call.args`。两者一标量一 map 即命中。
- **修法**：Dart 侧统一传 map：`channel.invokeMethod('cancel', <String,Object?>{'id': id})`
  （与同包 `show()` 保持一致）。原生侧若要兼容两种形状，用 `call.args` 判类型，
  不要对 `call.argument()` 传非 map 参数。
- **实测**：`/tmp/lab22_hilog2.txt`（未修）`N5a.cancel.id FAIL :: ClassCastException`；
  `/tmp/lab22_hilog3.txt`（只改这一行传参形状）`N5a.cancel.id OK :: cancel(2101) completed`，
  同机同包同权限状态；`/tmp/lab22_hilog5.txt` `SUMMARY ok=12 fail=0`。
  中间态（把 ArkTS 改成 `Number(...)` 兜底但 Dart 仍传标量）依旧 `ClassCastException`
  —— 证明病根在 Dart 侧参数形状，不在 `Number()`。
- **可自动化**：是 —— 桥接代码扫描：`invokeMethod('x', <非 map 字面量>)` 且 `.ets` 同方法用
  `call.argument(` 即报红。

### P-140 【真机】`notificationManager.requestEnableNotification`：弹框期间 promise 不返回，拒绝后不再弹框

- **现象**：`requestPermissions()`（内部 `notificationManager.requestEnableNotification(context)`）
  在系统框「允许“<app>”向你发送通知？」没人点的时候 **40s 不返回**（探针超时）；
  点了「允许」→ 935ms 后 `true`；点了「不允许」→ ~2.2s 后 reject
  （`notification_operation_failed / Notification disabled`）。
- **复现条件**：未授权的新装应用（权限状态按包名记，卸载重装才回到「首次询问」）。
- **根因**：该 API 语义就是「拉起系统授权框并等用户选择」，不是同步查询；原生实现里
  `.then((...) => isNotificationEnabled())` 只在用户作答后才执行。
  **拒绝是粘滞的**：之后再调不再弹框，5–7ms 直接 reject（同一 uid 的拒绝被系统记住）。
- **判别**：日志里 `N3.requestPermissions` 时长三态：`~5–7ms + Notification disabled` = 已被拒绝；
  `~900ms + true` = 用户点了允许；`40s TIMEOUT` = 框在那儿没人点。
  同一时刻 `uitest dumpLayout` 里能读到 `com.ohos.notificationdialog` 的
  `Text('允许“x”向你发送通知？')`，说明「超时」不是原生挂死而是等人。
- **修法**：自动化用例必须配「点允许」的动作（见 `references/verification-protocol.md` §26），
  且**匹配按钮文本要精确**：`不允许` 含子串 `允许`，用 `'允许' in text` 会点成拒绝；
  必须 `text.strip() in ('允许','Allow')`。被误点拒绝后，`hdc uninstall` + 重装才能重新弹框。
- **实测**：`/tmp/dlg_1.json`（弹框布局，含 42 个节点）；
  `/tmp/plugin_lab22_run3.log`（点「不允许」→ `Notification disabled`）；
  `/tmp/lab22_hilog1.txt`（之后每次 5ms 直接 reject）；
  卸载重装 + 精确点「允许」→ `/tmp/lab22_hilog3.txt` `N3 OK :: requestPermissions -> true`。
- **可自动化**：是（`uitest dumpLayout` 按包名筛 `com.ohos.notificationdialog`，
  按钮文本精确等于 `允许` 再点）。

### P-141 【真机】`image_picker_harmonyos` 走系统「安全访问」组件：不声明相机/图库权限也能用，但 `mimeType` 是 null

- **现象**：`pickImage(source: gallery)` 会拉起 `com.huawei.hmos.photos` 的
  「安全访问图库」（文案：应用仅可访问您选定的图片和视频），选中后返回
  `path=/data/storage/el2/base/haps/entry/cache/<uuid>/xxx.png`、`length()=67`，
  但 `XFile.mimeType == null`；`pickImage(source: camera)` 拉起的是
  `com.huawei.hmos.camera` 的「安全访问相机」，同样不需要宿主声明 `CAMERA`。
- **复现条件**：只写 `image_picker` + `image_picker_harmonyos` 到 dependencies，
  宿主 `module.json5` 不声明任何相机/图库权限。
- **根因**：OHOS 把「选一张图/拍一张照」做成**系统代选**（picker 以独立 UID 运行，
  只把选中的那一个文件拷进调用方沙箱 cache），调用方既不拿媒体权限也不接触图库索引；
  代价是这类通道回传的元数据是「最小集」，`mimeType` 没有回填。
- **判别**：`uitest dumpLayout` 里前台是 `com.huawei.hmos.photos` / `com.huawei.hmos.camera`
  且文案含「安全访问」；返回路径在 `.../haps/entry/cache/<uuid>/` 下。
  `mimeType` 为 null 时用扩展名或读魔数判断类型，别把 null 当「不支持」。
- **修法**：宿主要「免权限选图/拍照」时优先用这个包（别去申请 `READ_IMAGEVIDEO`，见 P-131）；
  需要 mime 的业务代码自己按扩展名/文件头推断；`retrieveLostData()` 在 OHOS 上是空实现
  （`isEmpty=true, files=null`），被系统回收后的恢复逻辑不要依赖它。
- **实测**：`/tmp/lab23_hilog1.log` P1–P5 全绿：单图真选得 67B 文件、多选关闭得空 list、
  相机关闭得 null、lostData 为空；`/tmp/p1.json`、`/tmp/p4.json` 是两处系统组件的前台布局。
- **可自动化**：是（布局树断言前台 bundle + 「安全访问」文案；返回值断言 path 前缀）。

### P-142 【自检/审计】构造 `archive` 载荷时 `ArchiveFile(size)` 与真实字节数不一致 → 解码期 `ArchiveLimitException`

- **现象**：`ZipDecoder().decodeBytes(...)` 抛
  `ArchiveLimitException: FormatException: The decoded data is larger than the 5 bytes allowed`，
  看起来像 archive 库在 OHOS 上有问题。
- **复现条件**：`ArchiveFile('hello.txt', 5, utf8.encode('hi-世界'))` —— 声明 size=5，
  实际 UTF-8 是 9 字节（中文 3 字节/字）。
- **根因**：`ArchiveFile(name, size, content)` 的 size 是**解压上限**，解码时按它截断校验；
  写错就是探针的数据构造错误，与平台无关（Dart VM 上同样会炸）。
- **判别**：异常信息里出现具体字节数上限（`larger than the N bytes allowed`）且 N 等于你自己传的字面量
  → 先查构造参数，别怀疑库。
- **修法**：`final b = utf8.encode(s); ArchiveFile('x', b.length, b)`；
  所有"预期字节数"都由真实数据算出，不写魔数。
- **实测**：`/tmp/lab24_hilog1.log` `A1 FAIL :: ArchiveLimitException ... 5 bytes allowed`
  → 改成 `helloBytes.length` 后 `/tmp/lab24_hilog2.log` `A1 OK :: zip=17835B files=2 bigRoundtrip=1048576 hello=hi-世界`。
- **可自动化**：是（探针 lint：`ArchiveFile\([^,]+,\s*\d+,` 报红）。

### P-148 【真机】`flutter_downloader_ohos` 无视 `saveInPublicStorage`：把绝对 `savedDir` 当相对目录拼到系统下载目录后 → Dart 侧永远找不到产物

- **现象**：`FlutterDownloader.enqueue(savedDir: /data/storage/el2/base/files/flutter, fileName: dummy.pdf)`
  返回 taskId、回调也收到 `status=3(COMPLETE) progress=100`，但
  `File('$savedDir/dummy.pdf').existsSync()` 为 **false**（size=-1）。
- **复现条件**：`flutter_downloader 1.12.1` + `flutter_downloader_ohos 1.12.0`，
  `saveInPublicStorage: false`（默认值）。
- **根因**：插件 `downloadFile()` 无条件调 `picker.DocumentViewPicker.save({pickerMode: DOWNLOAD})`，
  拿到 `<Downloads>/<bundle>` 后又写 `` `${downloadDir}/${savedDir}` ``；
  Dart 传的是**绝对路径**，拼接结果变成
  `/storage/Users/currentUser/Download/com.example.plugin_lab7//data/storage/el2/base/files/flutter`，
  且 `saveInPublicStorage` 参数在 ArkTS 侧根本没读。
- **判别**：`loadTasks()` 返回的 `savedDir` 出现 `<Downloads>/<bundle>//data/storage/...`
  这种「系统目录 + 双斜杠 + 另一条绝对路径」；产物在系统下载目录深处而不是 `savedDir`。
- **修法**：ArkTS 读 `call.argument('save_in_public_storage')`；false 时 `saveFileDir = savedDir` 直接写；
  true 时才走选择器，并 `startsWith('/') ? substring(1)` 后再拼。fork 见
  `plugin_lab29/forks/flutter_downloader_ohos`（另加跨文件系统 copy+unlink 兜底）。
- **实测**：原版 `/tmp/lab29_hilog1.log` ResultSet `savedDir=/storage/Users/currentUser/Download/com.example.plugin_lab7//data/...`、
  `T4 file exists=false`；修后 `/tmp/lab29_hilog5.log` `T3 savedDir=/data/storage/el2/base/files/flutter file=4096`。
- **可自动化**：是（真机断言 `loadTasks().savedDir == 传入 savedDir` 且文件字节数相等）。

### P-149 【真机】`request.agent.stop()` 成功后仍补发一次 `progress`，把刚写的 `CANCELED` 覆盖回 `RUNNING`

- **现象**：`FlutterDownloader.cancel(taskId)` 后轮询 30s，任务状态始终 `running`、progress 继续 +3；
  hilog 里 `Succeeded in stopping a download task` 明明已经打印。
- **复现条件**：下载进行中（>0 进度）调 `cancel`；OHOS `request.agent` 的 stop 回调返回后，
  `progress` 监听器还会再触发一次。
- **根因**：插件 `cancelTask()` 在 stop 回调里把 DB 写成 `CANCELED/-1`，紧接着
  `downloadTask.on('progress')` → `callback()` 又写 `RUNNING/N` 覆盖；`callback()` 没有任何
  「已取消任务」的短路。
- **判别**：hilog 时间序 `Succeeded in stopping` → 下一毫秒 `downloader running` → `TaskDao Updated row count: 1`；
  DB 状态在 CANCELED 与 RUNNING 之间抖动后停在 RUNNING。
- **修法**：维护 `canceledTasks: Set<string>`，`cancelTask` 先 add；`callback()` 对
  `RUNNING && canceledTasks.has(taskId)` 直接 return；`completed` 事件同样忽略；
  `remove` 事件里再 delete。
- **实测**：未修 `/tmp/lab29_hilog3.log` 06:09:19.117 canceled → 19.118 running progress=31，
  `T6 等待 canceled 超时，当前 running`；修后 `/tmp/lab29_hilog5.log` `T6 PASS cancel status=canceled progress=-1`。
- **可自动化**：是（真机断言 cancel 后 3s 内状态恒为 canceled，且不再出现 progress 增长）。

### P-150 【真机】`showNotification: false` 在 OHOS 被硬拒绝（错误码 `8`），且 `headers` 参数原版直接丢弃

- **现象**：`enqueue(showNotification: false)` 返回 `null`（Dart 侧拿到 PlatformException 后吞掉），
  任务压根没建；带 `Authorization`/自定义 header 的请求到服务端是 401/403，日志显示服务端没收到 header。
- **复现条件**：`flutter_downloader_ohos 1.12.0` 原版 `enqueue()` / `downloadFile()`。
- **根因**：① `enqueue()` 里写死
  `result.error("8", "ohos does not support setting showNotification to false.")`；
  ② `request.agent.Config` 构造时只填 `action/url/saveas/metered/overwrite/gauge`，
  `headers` 形参从未使用。
- **判别**：`enqueue` 返回 null 且 hilog 有 `ohos does not support setting showNotification to false`；
  需要鉴权的接口一律 401/403，但同 URL 在 curl 带 header 是 200。
- **修法**：`showNotification` 必须传 true（系统下载通知关不掉，属平台限制，业务侧接受即可）；
  header 需在 fork 里 `JSON.parse(headers)` 后写入 `requestConfig.headers`。
- **实测**：`/tmp/lab29_hilog5.log` `T10 showNotification=false -> taskId=null`；
  fork 后 `T3 PASS 带 header 下载完成` + `T4 PASS 无 header -> failed（服务端 403）` 双向证明 header 生效。
- **可自动化**：是（T10 负向断言 + 带/不带 header 的服务端双向校验）。

### P-151 【真机】探针里的本地 HTTP 服务：应用访问 `127.0.0.1:<hdc rport 端口>` 直接 failed，必须用主机 LAN IP

- **现象**：`hdc rport tcp:8899 tcp:8800` 在设备 `netstat` 能看到 `127.0.0.1:8899 LISTEN`，
  shell 里 `wget` 也能打到主机服务；但 Flutter 应用内 `enqueue('http://127.0.0.1:8899/auth.bin')`
  15ms 内就 `downloader failed`。
- **复现条件**：HarmonyOS PC（hdc 走 `127.0.0.1:38381`）、Python 测试服务在主机、
  用 `hdc rport` 暴露到设备回环给**应用进程**访问。
- **根因**：应用沙箱的网络栈与 shell 不共享同一个回环可达性（rport 的监听在 shell 侧可见，
  应用侧连接被拒）；不是插件问题。
- **判别**：同一 URL 在 `hdc shell wget` 有响应（服务端日志能看到请求），应用内 15ms 即 failed；
  换成 `http://<主机LAN IP>:<port>` 立刻成功。
- **修法**：真机探针要打主机服务时绑 `0.0.0.0` 并用主机 LAN IP（如 `192.168.3.62:8800`），
  不要依赖 `127.0.0.1` + `hdc rport`。
- **实测**：`/tmp/lab29_hilog2.log` T3 等待 complete 超时、当前 failed（127.0.0.1）；
  `/tmp/lab29_hilog5.log` 改 LAN IP 后 `T1…T10 SUMMARY ok=11 fail=0`。
- **可自动化**：是（探针前置自检：先 enqueue 一个 1KB 探针 URL，failed 即提示换 LAN IP）。

### P-152 【真机】纯 Dart 包也会整包不可用：`switch (Platform.operatingSystem)` 缺 `ohos` case → `default` 抛 `UnsupportedError`

- **现象**：`system_info2 4.2.0` 在鸿蒙上首帧就抛
  `UnsupportedError: Unsupported operation: Unsupported operating system.`；
  包内无 `android/ios` 目录、无 MethodChannel、`pubspec.yaml` 也没有 `flutter.plugin.platforms`，
  按「纯 Dart → 不需鸿蒙化」判型会被直接放过。
- **复现条件**：任何在 `Platform.operatingSystem` 上做
  `switch` 且 case 只列 `android/linux/macos/windows`、`default:` 抛异常的纯 Dart 包。
  鸿蒙上 Dart 的 `Platform.operatingSystem` 返回 `'ohos'`。
- **根因**：不是通道问题，是**包内的平台分支**。`system_info2 4.2.0` 有
  19 处 `switch (Platform.operatingSystem)`（分布在 `cpu/kernel/memory/operating_system/storage/user/userspace`
  7 个文件），全部落 `default:` → `notSupportedError()` → `throw UnsupportedError(...)`。
- **判别**：`grep -rn "switch *( *Platform\.operatingSystem" <包>/lib` 有命中，且 case 里没有 `'ohos'`；
  运行时异常栈不含任何插件/通道调用，只有纯 Dart 栈。
  **不能只看 `pubspec.yaml` 没有原生插件就判「免适配」**。
- **修法**：fork 包本身，加一层映射后让所有分支走 Linux 语义：
  ```dart
  String get osName =>
      Platform.operatingSystem == 'ohos' ? 'linux' : Platform.operatingSystem;
  ```
  再把 7 个平台文件里的 `switch (Platform.operatingSystem)` 全部换成 `switch (osName)`；
  依赖系统命令/wiki 取值的字段还要补空值兜底（`system_info2` 的 `lsb_release` 在鸿蒙上无输出 →
  名称回落 `OpenHarmony`、版本回落 `Platform.operatingSystemVersion`）。
- **实测**：原版 `/tmp/lab30_hilog1.log` `D6 system_info2 FAIL UnsupportedError: ...`、
  `SUMMARY ok=5 fail=1`；fork 后 `/tmp/lab30_hilog2.log`
  `D6 os=OpenHarmony HarmonyOS HongMeng Kernel ... cores=20`、
  `totalPhys=25017860096`、`totalStorage=12458598400`、`SUMMARY ok=6 fail=0`。
  ⚠️ 同一份日志里 `freeStorage == totalStorage`（12458598400）——`stat -f` 在 OHOS 沙箱挂载点上
  不可信，**存储容量只能当"能读出来"，不能当精确值断言**。
- **Skill 自身也被这条打中**：判型脚本 T1 必查项的正则只有
  `Platform.is|TargetPlatform.|defaultTargetPlatform`，漏了 `operatingSystem`，
  且只扫应用 `lib/` 与 path 依赖，hosted 包一行没看 —— 对 `system_info2` 输出的是
  「T1 纯 Dart，已检查平台分支（未发现裸分支）」。已修为：`scan_project.mjs` 增加
  `switch (Platform.operatingSystem)` 专类 + 纯 Dart 候选包补充扫描；
  `triage_plugins.mjs` 的 T1 必查项纳入 `operatingSystem`，switch 形态标为包级硬失败
  （`typeLabel = 纯 Dart · 需 fork（平台 switch 缺 ohos）`）。
- **可自动化**：是（`triage_plugins.mjs --self-test` 断言组 **T1BR** 4 条：
  switch 命中 / 普通 `operatingSystem` 命中 / switch 判硬失败 / `kIsWeb` 负向不误报；
  端到端 `/tmp/lab30_hosted-triage.json` 对 hosted `system_info2-4.2.0` 输出
  `19 处 switch(Platform.operatingSystem) 缺 ohos case，需 fork`）。

### P-153 【真机】`sqflite_common_ffi` 桌面 FFI 在 OHOS 加载 `libsqlite3.so` 必失败（依赖 glibc 加载器）

- **现象**：`sqflite_common_ffi 2.4.7` 在鸿蒙上 `databaseFactoryFfi.openDatabase(inMemoryDatabasePath)`
  直接抛 `SqfliteFfiException ... Couldn't resolve native function 'sqlite3_initialize'`，
  底层是 `Failed to load dynamic library 'libsqlite3.so': Error loading shared library
  ld-linux-aarch64.so.1`。
- **复现条件**：任何走桌面 FFI 的 sqlite 用法（`sqflite_common_ffi`、`sqlite3` 包直接建库）。
  鸿蒙的 `libsqlite3.so` 不是 glibc 桌面版，二进制里写死了 `ld-linux-aarch64.so.1` 解释器。
- **根因**：`sqflite_common_ffi` 是**桌面专用**实现，靠 `dart:ffi` 加载宿主机 `/usr/lib` 的
  桌面 `libsqlite3.so`；OHOS 上这个库的 ELF 解释器不存在，动态链接器直接拒绝加载。
  它不是 MethodChannel 插件，所以既不会 `MissingPluginException`，也没有 ohos 实现可换。
- **判别**：依赖图里有 `sqflite_common_ffi` 或其传递依赖 `sqlite3`；运行时异常含
  `Failed to load dynamic library 'libsqlite3.so'` 与 `ld-linux-aarch64.so.1`。
  **注意"系统自带 sqlite"这条路走不通**（lab32 实测）：App 进程里
  `DynamicLibrary.open` 依次试 `libsqlite.z.so` / `libsqlite.so` / `libsqlite3.so` / `libsqlite.z.so.1`
  **四个 soname 全部失败**（`Error loading shared library`），`/system/lib64` 对普通应用不可读。
  想用 FFI 走 sqlite 只能**自带** OHOS NDK 交叉编译的 `libsqlite3.so`（musl，不带 glibc 解释器）。
  **正确解法不是去修 FFI 加载路径，而是换成原生 `sqflite_ohos`（走 MethodChannel）**。
- **修法**：把 `sqflite_common_ffi` 从依赖里去掉，改用 `sqflite` + `openharmony-sig` 的
  `sqflite_ohos` 原生实现（同一工程里 `sqflite` 走 fork 后 `openDatabase` 往返已 PASS）。
  数据库 API 基本同名，主要改 `databaseFactoryFfi` → `databaseFactory`。
- **实测**：`/tmp/lab32_hilog2.log` `S2b drift NativeDatabase.memory FAIL ... sqlite3_initialize`、
  `S2c libsqlite.z.so=FAIL | libsqlite.so=FAIL | libsqlite3.so=FAIL | libsqlite.z.so.1=FAIL`
  （系统库四个 soname 全部不可 dlopen）；
  `/tmp/lab31_hilog7.log` `E6 sqflite_common_ffi FAIL SqfliteFfiException ... ld-linux-aarch64.so.1`；
  同日志 `D1 getDatabasesPath PASS`、`D2 openDatabase default sqflite PASS`（走 `sqflite_ohos`）。
- **可自动化**：是（`triage_plugins.mjs --self-test` 断言组 **T1TD** 中的两条：
  `sqflite_common_ffi` 传递依赖归入 `desktopFfi` / 被审计包自身即 `sqflite_common_ffi` 也归入；
  T1 分支命中 `desktopFfi` 时 `typeLabel=纯 Dart · 桌面 FFI 不兼容（需换 sqflite_ohos）`）。

### P-154 【真机】纯 Dart 聚合包不是"免适配"：传递依赖 `path_provider` 缺 ohos 实现会让下载流静默挂 30s

- **现象**：`flutter_cache_manager 3.5.0` 自身无 `android/ios/ohos` 目录、无 MethodChannel，
  按"纯 Dart → 不需鸿蒙化"判型会被放过；真机上 `getSingleFile(url)` **卡满 30s 超时**
  （`TimeoutException: Future not completed`），不是抛 `MissingPluginException`。
- **复现条件**：纯 Dart 聚合包（`flutter_cache_manager`、`cached_network_image` 一类）传递依赖
  里含**没有 ohos 实现的原生插件**（这里是 `path_provider`）。
- **根因**：聚合包自己没有原生目录，但它拉的 `path_provider` 在 OHOS 上没有注册实现，
  `getTemporaryDirectory()` 拿不到目录；下载流内部等待一个永远不完成的 Future，
  表现为超时而不是异常 —— 所以只看"有没有抛 MissingPluginException"会漏判。
  仅加 `sqflite` ohos fork（元数据 DB 层）时 E1 仍 30s 超时；**补 `path_provider_ohos 2.2.1`
  后 `getSingleFile` 立即成功**（size=65536、`getFileFromCache=FileSource.Cache`）。
- **判别**：`triage` 把包判成 T1「不需鸿蒙化」时，**还要沿依赖边 BFS 看传递依赖里有没有
  原生插件缺 ohos 实现**；只按包自身 `pubspec` 的 `platforms` 判免适配是错的。
  典型缺实现：`path_provider`（需 `path_provider_ohos`）、`sqflite`（需 `sqflite_ohos`）。
- **修法**：把缺失的联邦实现包显式加进依赖（如 `path_provider_ohos: 2.2.1`），
  `flutter pub get` 后确认 `GeneratedPluginRegistrant.ets` 里出现对应 Plugin。
  注意 `flutter build` 不会自动重新解析新加的依赖 —— 必须显式 `flutter pub get`
  再 build，否则 registrant 里仍没有该插件（本机实测踩过：直接 build 没注册，pub get 后才有）。
- **实测**：`/tmp/lab31_hilog6.log`（只加 sqflite fork）`D3/D4 path_provider FAIL MissingPluginException`、
  `E1 flutter_cache_manager FAIL TimeoutException after 30s`；
  `/tmp/lab31_hilog7.log`（补 path_provider_ohos）`D3 temp=.../base/cache`、`D4 docs=.../base/files/flutter`、
  `E1 ... size=65536`、`SUMMARY ok=6 fail=4`。
- **可自动化**：是（`triage_plugins.mjs --self-test` 断言组 **T1TD** 8 条：
  传递依赖 `path_provider` 无 ohos → 标记 / 补 `path_provider_ohos`（`pluginImplements` 带 ohos）→ 不报 /
  平台实现包不当 hub 误报 / hub 自带 ohos 不报 / 纯 Dart 依赖全纯 Dart 负向不误报；
  T1 命中 `missingNative` 时 `typeLabel=纯 Dart · 需补齐传递依赖（缺 ohos 实现）`）。

### P-155 【真机】`isar` 自带预编译 FFI core，OHOS 上第一句就抛 `Unsupported processor architecture "ohos_arm64"`

- **现象**：`isar 3.1.0+1` 在鸿蒙上 `Isar.initializeIsarCore(download: true)` 直接抛
  `IsarError: IsarError: Unsupported processor architecture "ohos_arm64". Please open an issue on GitHub to request it.`
  一行业务代码都还没跑。`isar` 的 `pubspec` 没有 `platforms`、没有 `android/ios/ohos` 目录、
  没有 MethodChannel —— 按三处并查会被判成"纯 Dart，不需鸿蒙化"。
- **复现条件**：任何依赖 isar 3.x 的工程（`Isar.open` 之前必须 `initializeIsarCore`）；
  `download: true` 也无效，因为下载列表里根本没有 ohos 变体。
- **根因**：isar 的存储引擎是 Rust 编译的 **预编译 .so**（`libisar.so`），随包分发
  linux / macos / windows / android / ios 五个变体，core 选择靠
  `Platform.operatingSystem` + `Abi.current()` 的硬编码查表；`ohos_arm64` 不在表里，
  于是抛 `IsarError` 而不是尝试 dlopen。**没有源码构建路径**，所以这不是"补个分支"能修的。
- **判别**：错误串含 `Unsupported processor architecture`；包内可见
  `initializeIsarCore` / `libisar` 字样。注意它**不是** `MissingPluginException`，
  也不出现在 `GeneratedPluginRegistrant.ets`（registrant 为空是正常现象）。
- **修法**：换存储方案（`sqflite_ohos`、`hive`、`drift + sqflite_ohos` 后端），
  或用 OHOS NDK 自行交叉编译 isar core 并改 core 查找表（成本高，无官方支持）。
  **不要**在调用侧 try/catch 兜底后继续用 isar —— core 不加载则所有 API 全不可用。
- **实测**：`/tmp/lab32_hilog2.log` `S1 isar FAIL IsarError: ... Unsupported processor architecture "ohos_arm64"`
  （12ms 即失败，未产生任何文件）。
- **同类增量**：`objectbox 4.3.1` 也是预编译 FFI core（`/tmp/lab33_hilog1.log`
  `T1 objectbox Store FAIL Unsupported operation: Could not load ObjectBox dynamic database library. Platform: ohos`），
  只是它的失败点更早——包内**先做平台预检**再 dlopen，所以错误文案是 `Could not load ... Platform: ohos`
  而不是架构名。两者判型同一类：`PREBUILT_FFI_CORE_PACKAGES = {isar, objectbox}`。
- **可自动化**：是（`triage_plugins.mjs --self-test` 断言组 **T1FF** 4 条：
  isar 自身命中 / 聚合包传递依赖 isar 命中 / 普通纯 Dart 包不误报 /
  存在 `isar_ohos`（`pluginImplements=isar` 且带 ohos）时不再报；
  T1 命中时 `typeLabel=纯 Dart · 自带预编译 core 无 ohos_arm64（需自编或换库）`）。

### P-156 【真机】FFI / native-assets 型插件在 OHOS 的失败形态不是 `MissingPluginException`：dlsym 符号缺失、架构不支持、`No platform selected`

- **现象**：三个不同插件在同一台机器上的失败信息互不相同，且**没有一个是 `MissingPluginException`**：
  - `super_clipboard 0.9.1`：`SystemClipboard.instance` **非 null**（Dart 侧构造成功），
    首次使用时抛 `Failed to lookup symbol 'super_native_extensions_init_message_channel_context':
    do_dlsym failed: Symbol not found: ... so=/system/bin/appspawn`。
  - `isar 3.1.0+1`：`Unsupported processor architecture "ohos_arm64"`（见 P-155）。
  - `hotkey_manager 0.2.3`：`Exception: No platform selected`（包内对未知平台直接断言）。
  - 对照：`sqlite3` / `sqflite_common_ffi` 是 `Failed to load dynamic library 'libsqlite3.so'`（见 P-153）。
- **复现条件**：插件把原生实现编译成**静态链接进宿主**或**随包分发的 .so**，
  Dart 侧通过 `dart:ffi`（`DynamicLibrary.process()` / `DynamicLibrary.open()`）或
  native-assets 查符号，而不是 MethodChannel。OHOS 构建不产出对应符号 / 不产出对应架构的库。
- **根因**：MethodChannel 插件的"未适配"表现为 Registrar 里没有注册 → `MissingPluginException`；
  FFI 插件的"未适配"发生在**符号解析期**，错误来自动态链接器（`do_dlsym failed`）或包内平台断言。
  两者的错误类、错误文案、出现时机（进程启动 vs 首次调用）都不同。
- **判别**：验收脚本只 `catch (MissingPluginException)` 会把这三类当成"通过"或"超时"。
  必须按错误指纹分类：`do_dlsym failed` / `Symbol not found` → FFI 符号缺失；
  `Failed to load dynamic library` + `ld-linux-*.so` → 桌面库（P-153）；
  `Unsupported processor architecture` → 预编译 core（P-155）；
  `No platform selected` / `Unsupported operation` → 包内平台断言（P-059 一族）。
- **修法**：结论一律是"需自建 OHOS 原生实现（CMake/OHOS NDK 编 .so 并注册符号）或换等价库"，
  不能靠 Dart 侧兜底。探针里对每个插件同时捕获 `MissingPluginException` 与上述错误指纹，
  并把原始异常串打进 hilog（本次就是靠 `_err()` 打印 `e.runtimeType` 才区分开）。
- **实测**：`/tmp/lab32_hilog2.log` `S4 super_clipboard FAIL ... do_dlsym failed: Symbol not found`、
  `S6 hotkey_manager FAIL _Exception: Exception: No platform selected`、
  `S1 isar FAIL IsarError: Unsupported processor architecture "ohos_arm64"`；
  同日志 `S3 multicast_dns PASS`（纯 Dart 用 `dart:io` 组播，不碰 FFI）作为对照。
- **可自动化**：部分（`references/error-fingerprints.jsonl` 已收 4 条指纹；
  `triage` 能识别预编译 core（T1FF）与桌面 FFI（T1TD），但"库内 import dart:ffi"的
  静态扫描尚未做，需在真机阶段靠指纹库兜住）。

### P-157 【真机】联邦插件的 `UnsupportedError: <pkg> is unsupported on this platform` —— 缺 `_ohos` endorsement，不是缺通道

- **现象**：`flutter_blue_plus 1.36.8` 第一个 API 调用就抛
  `UnsupportedError: Unsupported operation: flutter_blue_plus is unsupported on this platform`，
  日志里**没有** `MissingPluginException`，也没有通道名。
- **复现条件**：联邦插件（主包只做 API 门面，实现在 `<pkg>_android` / `<pkg>_ios` 等子包）。
  OHOS 构建时没有任何子包注册 `pluginClass`，于是
  `flutter_blue_plus_platform_interface 7.0.0` 的 `FlutterBluePlusPlatform.instance` 单例保持 `null`，
  getter 里的 `throw UnsupportedError(...)` 直接命中。
- **根因**：联邦插件的"未适配"发生在**平台接口单例**上，而不是 MethodChannel 上；
  错误来自 platform interface 包的默认 getter（`lib/flutter_blue_plus_platform_interface.dart:15-22`），
  所以既没有 registrar 痕迹，也不会有通道名。
- **判别**：错误串形如 `Unsupported operation: <包名> is unsupported on this platform`。
  用 `grep -rn "is unsupported on this platform" ~/.pub-cache/hosted/pub.dev/` 能直接定位到
  对应 `*_platform_interface` 包 —— 这是比翻代码更快的判别方式。
- **修法**：找 `<pkg>_ohos` endorsement（OpenHarmony SIG / fluttertpc），并在 `pubspec.yaml` 里
  显式加依赖；若不存在，则属"需自建整套联邦子包"（工作量 = 全平台 API 面的 ArkTS 实现），
  通常应换库。`triage` 的 `missingNative` 审计（P-154）已经能标出这类"hub 无 ohos 实现"，
  但**错误形态**要按本条记，避免按 `MissingPluginException` 去搜日志搜不到。
- **实测**：`/tmp/lab33_hilog1.log` `T2 flutter_blue_plus adapterState FAIL UnsupportedError: ... is unsupported on this platform`；
  同批 `T4 flutter_acrylic` / `T5 uni_links` / `T6 flutter_displaymode` 都是
  `MissingPluginException`（通道型），作为**形态对照**。
- **可自动化**：部分（错误指纹已入 `error-fingerprints.jsonl`；
  `auditPureDartTransitiveDeps` 的 `missingNative` 覆盖"hub 缺 ohos"，但"运行时是 platform interface 单例"这一层需靠指纹识别）。

### P-158 【真机】静默 noop 的插件：`configure()` 正常返回 ≠ 生效（audio_session 假 PASS）

- **现象**：`audio_session 0.2.4` 在鸿蒙上 `AudioSession.instance` 正常、`configure(music())`
  无异常返回、`isConfigured=true` —— 探针会判 PASS。实际上音频焦点/中断处理**完全不生效**：
  源码在非 android/ios/macos/web 平台直接跳过原生调用。
- **复现条件**：插件的 Dart 侧对"未识别平台"采用 **ignore/noop** 策略（不是 throw），
  且 API 返回 `Future<void>` / 无返回值 —— 没有任何可观测信号。
  同类：`launch_at_startup`（`Unsupported operation: isEnabled` 属 throw 型）、
  部分"设置类"方法（`setXxx`）。
- **根因**：`audio_session-0.2.4/lib/src/core.dart:210-212`：
  ```dart
  if (Platform.isAndroid || Platform.isIOS) {
    await _channel.invokeMethod('setConfiguration', [configuration.toJson()]);
  }
  // Unsupported platform - ignore.
  ```
  平台判断把 ohos 排除在外，`_channel` 从未被调用 —— 没有 registrar 缺失、没有异常，
  只有"什么也没发生"。
- **判别**：**没有异常不等于通过**。验收这类插件必须三步：
  1. 读包源码确认目标平台分支是否覆盖 ohos（`grep -nE "Platform\.is|kIsWeb" <pkg>/lib/src/*.dart`）；
  2. 检查 `pubspec.yaml` 的 `flutter.plugin.platforms` 是否声明 ohos；
  3. 断言**副作用**而不是返回值（音频焦点要在真机上验证"播放被来电打断"这类可观测行为，
     或者直接判定"无 OHOS 实现 → 不可用"）。
- **修法**：结论写「API 可调用但功能未实现（静默 noop）」，不要写 PASS；
  需要功能时 fork 包补 ohos 分支 + ArkTS 侧音频焦点实现。
- **实测**：`/tmp/lab33_hilog1.log` `T3 configure ok configured=true` 之后
  `T3 audio_session configure PASS`；对照源码 `core.dart:210-212` 确认通道从未调用。
- **可自动化**：否（需要"副作用是否真的发生"的语义判断；本轮改为在协议里强制"读源码平台分支"这一步，
  见 `references/verification-protocol.md` §32）。

### P-159 【真机】FFI 初始化永不完成：`RiveFile.asset()` 20s 超时且无任何报错（rive / rive_common）

- **现象**：`rive 0.13.20` 首次调用 `RiveFile.asset('assets/rocket.riv')` 20s 后抛
  `TimeoutException: Future not completed`；hilog 没有 Rive 相关异常、没有 `MissingPluginException`、
  也没有 `do_dlsym failed`，看起来像"资源加载慢"而非插件不兼容。
- **复现条件**：`rive` 依赖 `rive_common 0.4.15`（FFI 文本引擎）。`rive_common` 的
  `flutter.plugin.platforms` 只有 android/ios/macos/windows/linux/web；
  `lib/src/dynamic_library_helper.dart:32-49` 只对 Android/Windows 特判，其余一律
  `return DynamicLibrary.process()`。OHOS 走最后一支后，`Font.initialize()` 的
  `Completer<FontInitStatus>` 永远等不到 `initFont()` 完成，`_initTextAndImport` 卡死。
- **根因**：不是纹理解码慢，而是 **FFI 文本引擎初始化 Future 永不 resolve**；
  `RiveFile.asset` 在 import 前强制 `await initialize()`（`rive_file.dart:406-421`），
  所以连不走文本的 .riv 也一并卡住。
- **判别**：插件依赖 `rive_common` 且首个 API 挂起 ≥10s、无异常；直接查
  `grep -n "platforms:" -A12 ~/.pub-cache/hosted/pub.dev/rive_common-*/pubspec.yaml`
  没有 ohos 即可定案。与 P-156 的 dlsym 报错、P-155 的 arch 报错是三种不同形态：
  **hang 型**最容易被探针误当成超时环境问题。
- **修法**：整包判不可用；要保留 Rive 必须用 OHOS NDK 自编 `librive_text.so` 并给
  `rive_common` 加 ohos 分支（工作量≈维护一个平台 fork）。动画需求可换纯 Dart 方案
  （如 `lottie`，需另行真机验证）。
- **实测**：`/tmp/lab34_hilog1.log:2376`
  `[PROBE +20016ms] S1 rive decode+render FAIL TimeoutException: TimeoutException after 0:00:20.000000: Future not completed`；
  同批纯 Dart 通道插件均在同一毫秒级返回，排除设备整体卡顿。
- **可自动化**：部分（`triage` 已能识别依赖 `rive_common`；"运行时会 hang"需靠探针超时 + 源码平台分支联合判定）。

### P-160 【真机】Pigeon / BasicMessageChannel 型插件缺实现报 `channel-error`，不是 `MissingPluginException`

- **现象**：`pdfx 2.11.0` 调 `PdfDocument.openFile()` 抛
  `PlatformException(channel-error, Unable to establish connection on channel., null, null)`。
- **复现条件**：插件用 Pigeon 生成的 `BasicMessageChannel`（pdfx 2.11 默认 `PdfxPlatformPigeon`）。
  OHOS 侧没有注册对应 channel 时，`BasicMessageChannel.send` 拿到 `null`，
  Pigeon 生成代码统一转成 `PlatformException('channel-error', 'Unable to establish connection on channel.')`。
- **根因**：`MissingPluginException` 只由 `MethodChannel.invokeMethod` 在无 handler 时抛出；
  `BasicMessageChannel` 没有 handler 时回 `null`，由 Pigeon 外壳重新包装。两类通道的"无实现"信号不同。
- **判别**：日志同时出现 `channel-error` 与 `Unable to establish connection on channel`；
  若只 grep `MissingPluginException` 会漏判。确认包内是否有 `BasicMessageChannel`：
  `grep -rn "BasicMessageChannel" ~/.pub-cache/hosted/pub.dev/pdfx-*/lib | head`。
- **修法**：结论按"无 OHOS 实现"处理；fork 时要用同一 Pigeon 协议在 ArkTS 侧注册
  BasicMessageChannel（handler 回包需带 success/error envelope），不要只补一个 MethodChannel 同名通道。
- **实测**：`/tmp/lab34_hilog1.log:2383` 上述 `channel-error`；
  同批 `volume_controller` 等方法通道插件报 `MissingPluginException` 作为形态对照。
- **可自动化**：是（已入 `error-fingerprints.jsonl`：`pigeon-channel-error`）。

### P-161 【真机】插件自己吞掉 `MissingPluginException` 并返回默认值 —— 最隐蔽的假 PASS（wifi_iot）

- **现象**：`wifi_iot 0.3.19+3` 的 `WiFiForIoTPlugin.isWiFiAPEnabled()` 返回 `false`，
  Dart 侧无任何异常，探针按"拿到 bool"会记 PASS。hilog 里却有一行
  `MissingPluginException : MissingPluginException(No implementation found for method isWiFiAPEnabled on channel wifi_iot)`。
- **复现条件**：插件对查询类 API 写了 `try { ... } on MissingPluginException catch (e) { print(...) }`，
  然后 `return bResult != null && bResult;`（wifi_iot 源码 `lib/wifi_iot.dart` 每个 getter 都是此模式）。
- **根因**：库作者把"平台不支持"降级成 `false/null`，异常只打到 stdout；
  调用方看到的是一个语法合法、语义无意义的默认值。
- **判别**：**bool 查询返回 false 不能单独作为 PASS 证据**。必须：
  1. `grep -n "catch (MissingPluginException)" <pkg>/lib/*.dart`，命中即高度可疑；
  2. hilog 搜 `MissingPluginException :`（注意 `print` 前缀是 `" : "`，不是异常栈）；
  3. 有正向副作用（真实开启/读取到非默认值）才可 PASS，否则记 FAIL「异常被吞，返回假 false」。
- **修法**：不需要 fork 才能判定；如果要功能，必须补 OHOS 原生实现并让异常向上抛，
  同时把"吞异常返回默认值"当作库缺陷记录。
- **实测**：`/tmp/lab34_hilog1.log:2391-2392`：先有吞掉的 `MissingPluginException`，
  紧接着 `[PROBE +20044ms] S4 apEnabled=false`；对照其余 6 个插件均直接抛 `MissingPluginException`。
- **可自动化**：部分（可静态扫描 `catch (MissingPluginException)` + `return false/null` 模式；
  最终仍需 hilog 交叉验证）。

#### P-159 增补【真机】：rive 不是"整包不可用" —— override `fluttertpc_rive_common` 即可恢复

- **适配包**：`cpf-flutter/fluttertpc_rive_common`，`pubspec` 已声明 `ohos.pluginClass=RivePlugin`，
  `lib/src/dynamic_library_helper.dart` 增加 `else if (Platform.isOhos) return DynamicLibrary.open('librive_text.so')`，
  `ohos/src/main/cpp/CMakeLists.txt` 负责编译该 so。
- **接入方式**（主包 `rive` 不变）：
  ```yaml
  dependency_overrides:
    rive_common:
      git:
        url: https://atomgit.com/cpf-flutter/fluttertpc_rive_common.git
        ref: <commit>
  ```
- **实测**：lab34 同一份 `rocket.riv`：
  原版 20s `Future not completed` → override 后 `RiveFile.asset` 156ms 完成、
  画板 600x600、`opaquePixels=360000`、`nonUniformPixels=16599`（证明不是纯色背景），
  HAP 内 `libs/arm64-v8a/librive_text.so = 3087184B`（`/tmp/lab34_hilog5.log`，`S1 rive decode+render PASS`）。
  lab26 另用 `vehicles.riv` 验证 `RiveAnimation` 状态机挂载 1200ms 未崩溃（`/tmp/lab26_hilog1.log`）。
- **结论**：判型时 rive 应归入"**有社区 FFI fork，需 override**"，不要与 isar/objectbox 的
  "无任何可用 core"混为一类。triage 里看到 `rive_common` 依赖时，先查同组织 `fluttertpc_rive_common`。

### P-162 【真机】image_gallery_saver 走 `WRITE_IMAGEVIDEO`：三方应用拿不到该权限，必须换保存控件

- **现象**：`image_gallery_saver 2.0.3`（OHOS fork）`saveImage()` 返回
  `{filePath: null, isSuccess: false, errorMessage: WRITE_IMAGEVIDEO permission denied}`；
  不抛异常，只在 Map 里给失败原因。
- **复现条件**：插件用 `photoAccessHelper` + `ohos.permission.WRITE_IMAGEVIDEO` 直接写相册。
  该权限是 `system_basic`，普通三方 HAP 即使声明也无法在运行时获得；
  `atm perm -g` 直接回 `Permission 'ohos.permission.WRITE_IMAGEVIDEO' is not requested by the application`。
- **根因**：把 Android 的 `WRITE_EXTERNAL_STORAGE` 思路平移到 OHOS；
  OHOS 三方应用保存媒体应走 **SecurityComponent（SaveButton）** 或
  `photoAccessHelper` 的 `SaveButton`/用户确认 UI，而不是申请系统级写权限。
- **判别**：返回 Map/字符串里出现 `WRITE_IMAGEVIDEO permission denied`；
  同时 `bm dump -n <bundle>` 的 `reqPermissionStates` 里没有该权限，或 atm 报 not requested。
- **修法**：宿主侧改用 SaveButton 包裹触发 `photoAccessHelper.showAssetsCreationDialog`；
  或 fork 插件，把 `saveImage` 改为"返回字节 + 由宿主 UI 保存"。
- **实测**：`/tmp/lab35_hilog2.log` T5 返回上述 Map；同批 `flutter_inappwebview` / `flutter_udid` /
  `mobile_scanner` 均 PASS，排除设备/签名问题。
- **可自动化**：部分（可静态扫描 `WRITE_IMAGEVIDEO` + 返回值断言）。

### P-163 【真机】相机类插件的探针不能 headless `start()`：先 attach widget，再断言 running

- **现象**：`mobile_scanner 7.1.4` 在 `runApp(SizedBox.shrink())` 的探针里调
  `MobileScannerController().start()`，立刻抛
  `MobileScannerException(controllerNotAttached, ... Call start() after the MobileScanner widget is built.)`；
  会被误记为"插件不支持 OHOS"。
- **复现条件**：所有把 `Texture`/`PlatformView` 绑定到 widget 生命周期的相机/扫码插件，
  在 widget `initMobileScanner()` 里才执行 `controller.attach()`；纯 headless 调用没有 attach。
- **根因**：controller 与预览 widget 是成对契约；`start()` 需要已注册的 textureId。
  不是平台通道缺失（通道缺失会报 `MissingPluginException`）。
- **判别**：错误文案含 `controllerNotAttached` / `has not been attached`；
  与 `MissingPluginException`、`is unsupported on this platform` 明确区分。
- **修法**：探针 `runApp` 必须挂真实 `MobileScanner(controller: c)`（可放在 `Scaffold.body`），
  再轮询 `c.value.isRunning`；宿主声明 `ohos.permission.CAMERA` 并授权。
- **实测**：同一 APK 改挂 widget 后 527ms `running=true`、`availableCameras=1`、
  `size=1097.1x1097.1`（`/tmp/lab35_hilog2.log` T3 PASS）。
- **可自动化**：是（探针模板固定为"widget attach + 轮询状态"）。

### P-164 【真机】原生 `setXxx` Promise resolve ≠ 状态已变：`sound_mode` 回显目标值（2in1 假成功）

- **现象**：OHOS PC 上 `before=normal`，`setSoundMode(silent)` 返回 `silent`，紧接着
  `ringerModeStatus` 仍为 `normal`。只看 setter 返回值会判 PASS，实际铃声模式未改变。
- **复现条件**：`sound_mode 3.1.1` OHOS fork，按 `get → setSilent → get` 顺序调用；
  2in1/PC 设备没有手机铃声模式语义。
- **根因**：`SoundModePlugin.ets` 的 `handleSetRingerMode` 在
  `audioManager.setRingerMode(mode).then(...)` 里执行 `result.success(this.toModeString(mode))`
  —— Promise resolve 就回显**入参对应的枚举**，没有回读系统状态。PC 上该 API 可 resolve
  但不改变 ringer mode；且 `ACCESS_NOTIFICATION_POLICY` 对普通三方应用不可得。
- **判别**：设置类 API 的返回值等于入参**不构成证据**，必须 `set → get` 回读；
  回读不变即 FAIL「setter 回显目标值但状态未变」。与 P-158 的 Dart 侧 noop 区分：
  这条确实调用了原生 API，只是原生行为在 2in1 上不生效。
- **修法**：2in1 上把改铃声模式标为不支持，只保留 `getRingerMode` 读取；
  若 fork 声称支持，应在原生 set 成功后回读并只在状态一致时返回成功。
- **实测**：`/tmp/lab36_hilog1.log`
  `T2 before=RingerModeStatus.normal set=RingerModeStatus.silent after=RingerModeStatus.normal`，
  随后断言失败 `写入 silent 后回读为 RingerModeStatus.normal`。
- **可自动化**：是（探针固定做 set→get 回读断言）。

### P-165 【真机】删除后 `read` 抛 `asset is not found`，违反 Dart 侧 `null` 契约（biometric_storage）

- **现象**：`biometric_storage 5.0.1` OHOS fork 写入/读回均成功（`biometric-probe-36`），
  `delete()` 正常返回；随后 `read()` 不返回 `null`，而是抛
  `PlatformException(24000002, The asset is not found., null, null)`。
- **复现条件**：`getStorage(..., authenticationRequired: false)` → `write('x')` →
  `read() == 'x'` → `delete()` → `read()`。OHOS PC / API 26。
- **根因**：`BiometricStoragePlugin.ets` 的 `read()` 直接 `await asset.query(...)`；
  无记录时 Asset Store 抛 `NOT_FOUND`（24000002），插件未捕获并映射为 `null`。
  Dart 侧契约明确写「read returns null if file does not exist」。
  同一实现的 `deleteAll()` 还是 `result.success(true)` 的空操作（源码审计）。
- **判别**：删除后再次 read，期望 `null`；出现 `24000002 / asset is not found`
  即记「核心读写可用，但删除后读契约不成立」，不要因为 write/read 成功就整体 PASS。
- **修法**：原生 `read()` 捕获 `asset.ErrorCode.NOT_FOUND` 并 `result.success(null)`；
  `deleteAll()` 要么按别名枚举真实删除，要么返回 `UNSUPPORTED`，不能假成功。
- **实测**：`/tmp/lab36_hilog1.log`
  `T5 read=biometric-probe-36` → `T5 biometric_storage roundtrip FAIL PlatformException(24000002, The asset is not found., null, null)`。
- **可自动化**：是（write/read/delete/read 四步回归探针）。

### P-166 【真机】有 OHOS fork ≠ 能力可用：`smart_auth` 全量 Pigeon 返回 `UNSUPPORTED`

- **现象**：`smart_auth 3.2.0` OHOS fork 的 pubspec 声明 `ohos.pluginClass: SmartAuthPlugin`，
  `search_ohos_adaptation` 也会判 `hasAdaptation=true`；但真机
  `getAppSignature()` 返回 `hasData=false`，错误为
  `PlatformException(UNSUPPORTED, SMS Retriever is not available on OpenHarmony.)`。
- **复现条件**：smart_auth OHOS fork → `SmartAuth.instance.getAppSignature()`；
  该插件所有 Pigeon 方法都走同一 stub。
- **根因**：`SmartAuthPlugin.ets` 注册了全部 Pigeon 通道，但
  `registerPigeon(..., unsupported)` 固定回
  `['UNSUPPORTED', 'SMS Retriever is not available on OpenHarmony.', null]`；
  `getSmsCode` 也直接 `result.error("UNSUPPORTED", ...)`。这是**占位实现**，不是能力实现。
- **判别**：适配包存在、通道已注册、没有 `MissingPluginException`，仍可能全 API 返回
  `UNSUPPORTED`。`SmartAuthResult.hasData=false` 即 FAIL；不要被 `hasAdaptation=true` 误导。
- **修法**：把 SMS Retriever/User Consent 标为 OHOS 不可用，改用验证码输入/服务端校验；
  fork 若声明支持，必须实现对应系统能力，或不要在所有方法上回显“已注册但不可用”。
- **实测**：`/tmp/lab36_hilog1.log`
  `T6 hasData=false error=Failed to get app signature with error: PlatformException(UNSUPPORTED, SMS Retriever is not available on OpenHarmony., null, null) data=null`。
- **可自动化**：是（扫描 ArkTS 中 Pigeon stub 的 `UNSUPPORTED` + 探针断言 `hasData`）。

### P-167 【真机】鸿蒙 PC 上 Flutter 业务文本不进 `uitest dumpLayout`：文本类外部探针只能 SKIP

- **现象**：同一台 HarmonyOS PC 上跑 l1_ollama，窗口树 31 个节点里只有
  `XComponent`（Flutter 视图）与窗口标题；`模型选择`/`设置`/`主机地址`
  这些**屏幕上看得到的文本一个都读不到**。对着文本清单跑外部探针，F01 之后全链 SKIP，
  功能完备度只能是 `null`。历史环境里出现过的 `15/15=100%` 来自另一套语义树可见的环境，
  在鸿蒙 PC 上不可复现 —— 不能沿用。
- **复现条件**：`uitest dumpLayout` 抓 Flutter 应用的窗口子树；
  `flutterContentTextCount(tree) === 0`。
- **根因**：Flutter 把整棵 Widget 树画进 `XComponent` 的 surface，
  ArkUI 侧只有这一个宿主节点；业务文本不在 ArkUI 语义树里，
  与截图能看到文字无关。
- **判别**：`countNodes(scopeTreeToBundle(...)) > 0` 但
  `flutterContentTextCount(...) === 0` 即判"语义树不可读"，
  文本类断言必须记 SKIP（不是 FAIL，也不是 PASS）。
- **修法**：改用应用自报的 `[E2E]` hilog 协议，或 VM Service / 应用内探针入口；
  不要在鸿蒙 PC 上用文本选择器硬判。
- **实测**：l1_ollama 在 127.0.0.1:38381 的 `verification-report.json`：
  V7 `被测窗口 31 个节点，含 XComponent`、V10 `15 项全 SKIP`、
  featureCompleteness `value=null`。
- **可自动化**：是（`verify_device.mjs` S26b/S26 断言"窗口标题不算语义可用"；
  S26 区分文本清单与坐标清单）。

### P-168 【自检/审计】探到的 SDK 根必须传给 `resolveTool`，否则 hdc 在 PATH 里也报找不到

- **现象**：doctor 的 `env.vars.path_tools` 把"没配 PATH"判 critical，
  但机器上 hdc 就在 `$DEVECO_SDK_HOME/default/openharmony/toolchains`。
  与迁移能力无关的红灯，会挡住整条流水线。
- **根因**：解析工具时用了 `process.env.PATH` 单一来源，
  没有把已探到的 SDK 根拼进候选目录。
- **判别**：`doctor.json` 的 `env.vars.path_tools` 报缺 hdc，
  而 `ls $DEVECO_SDK_HOME/default/openharmony/toolchains/hdc` 存在。
- **修法**：先 `resolveSdkRoot()`，再把 `<sdk>/default/{openharmony,hms}/toolchains`
  传给 `resolveTool()`。
- **实测**：`node scripts/doctor.mjs --project benchmarks/_cache/l1_ollama` 修复前后
  `path_tools` 由 fail 转 pass。
- **可自动化**：是（doctor 自检覆盖 SDK 根派生）。

### P-169 【自检/审计】桌面多窗口时 `dumpLayout` 抓到的是整块桌面，必须裁到被测应用窗口

- **现象**：鸿蒙 PC 上 `dumpLayout` 返回的根节点下挂着
  `com.huawei.hmos.settings`、`com.demo.app` 等多个窗口；
  直接按文本找节点会命中**别的应用**里的同名文案（如"设置"），
  断言看似通过。

- **复现条件**：桌面上同时开着系统设置与被测应用，`dumpLayout` 一次抓全屏。
- **根因**：`dumpLayout` 是"整屏"语义，不是"被测应用"语义；
  根节点的 `bundleName` 为空，只有子窗口才带 `bundleName`/`hostWindowId`。
- **判别**：`windowInventory()` 里出现两个以上 `hostWindowId`；按文本命中的节点
  `hostWindowId` 与被测应用不一致。
- **修法**：先 `scopeTreeToBundle(tree, bundleName)` 收敛到被测窗口；
  匹配不到时返回 `matched=false` 且 `tree=null`，**不许回退整棵树**。
- **实测**：l1_ollama 首轮把系统设置的"设置"当成应用内节点；
  收敛后 V7 只统计被测窗口的 31 个节点。
- **可自动化**：是（`verify_device.mjs` S24/S25）。

### P-170 【自检/审计】`failed === 0` 不等于通过：全部 SKIP 时没有任何功能点被执行过

- **现象**：功能清单 15 项全 SKIP，`failed` 计数为 0，
  早期实现据此给设备闸门"通过"，并把完备度算成 100%。
- **根因**：`failed` 只统计 FAIL，"没执行"既不进 failed 也不进 passed，
  于是 0 失败被当成全过。
- **判别**：`checks` 里 `pass=0 && skip>0`；完备度 `total===0`。
- **修法**：完备度分母为 0 时必须 `null`；闸门要求"至少一个功能点被执行"，
  SKIP 不得当作通过。
- **实测**：l1_ollama `features.json`：15 项 SKIP、`featureCompleteness.value=null`。
- **可自动化**：是（`eval_report.mjs` E6/E7；`verify_device.mjs` V10 分支）。

### P-171 【自检/审计】eval 非零退出时 `pipeline.summary.metrics` 被丢成 null，编译成功被漏算

- **现象**：l1_ollama 八阶段里 build/verify 全 pass、`eval-report.json` 里
  `compileSuccess.value=true`，但 `pipeline.json` 的 `summary.metrics=null`；
  记分卡只能看到"没跑"，编译成功率算不出来。
- **根因**：eval 以非零码退出（结论 reject）是**正常**的，
  但编排只认 `rc===0` 才读报告，把已经算好的三个数字一起丢了。
- **判别**：`pipeline.stages[eval].rc !== 0` 且
  `results/<run>/<id>/eval-report.json` 存在且 `generatedAt` 晚于该阶段开始。
- **修法**：报告是本轮产出就取数（`isFreshProof`），
  `accept` 仍由 `failed.length===0` 把关；归档侧用
  `evalMetricsOf()` 补读并校验同源。
- **实测**：修复后 `acceptance_scorecard` 对 l1_ollama 计入 `compileSuccess=true`；
  修复前 `compileOk=0`。
- **可自动化**：是（`run_pipeline.mjs` P7/P8；`acceptance_scorecard.mjs` S11）。

### P-172 【自检/审计】上一轮遗留的同名报告被当本轮产物

- **现象**：同一结果目录重跑，verify 阶段提前失败，
  目录里仍留着上一轮的 `verification-report.json`，
  复制进结果目录后看起来"验证跑过了"。
- **复现条件**：`--results` 复用旧目录，且本轮某阶段失败未产出新报告。
- **根因**：产物收集只看"文件存在"，不看"是不是这一轮写的"。
- **判别**：产物 `mtime` 早于该阶段开始时间。
- **修法**：只复制 `mtime + 1s >= 阶段开始` 的产物；其余记入
  `staleArtifacts` 并同时计入 `missingArtifacts`（不静默）。
- **实测**：l1_ollama 旧 `verification-report.json`（09:26）与新 build（09:31）同时存在，
  收集中被识别为遗留。
- **可自动化**：是（`run_pipeline.mjs` P7 `isArtifactFresh`）。

### P-173 【自检/审计】两个 `run_pipeline` 写同一结果目录：后结束者覆盖 `pipeline.json`

- **现象**：磁盘上产物显示 7 个阶段都跑过，`pipeline.json` 却只记录 build 失败；
  自相矛盾的账本，验收时无法复核"到底跑到哪一步"。
- **复现条件**：同一 `--results` 并发起两个进程（或前一个被 kill 后立刻重跑）。
- **根因**：结果目录没有互斥；两个进程各自在内存里攒`stages`，
  最后 `writeJson` 覆盖，谁最后结束谁的说法算数。
- **修法**：`O_EXCL` 建 `.pipeline.lock`，记录 pid/startedAt；
  持锁进程存活且未超 6 小时则拒绝启动；退出自动删锁。
- **实测**：`node scripts/run_pipeline.mjs --self-test` P6：
  第二个并发进程返回 `ok=false`。
- **可自动化**：是（P6）。

### P-174 【自检/审计】结果目录按目录名排序取最新 → 11-10 的旧 accept 覆盖当天的真实结果

- **现象**：`'l1_ollama-accept-20261110' > 'bench-20261125-l1_ollama'`
  （`'l' > 'b'`），旧 accept 被当成"最新结论"，
  当天真实结果（accept=false）被顶掉，数字虚高。
- **复现条件**：结果目录名同时含字母前缀与日期，且新旧目录混在同一层。
- **根因**：用目录名字符串排序代替时间字段排序。
- **修法**：按 `pipeline.generatedAt` 取最新；并加 7 天时效窗口，
  超窗只作历史归档，不计入当前验收。
- **实测**：修复后 `l1_ollama` 取 `bench-20261125-l1_ollama`；
  `l2_gsy`（2026-11-10）归入 stale。
- **可自动化**：是（`acceptance_scorecard.mjs` S9/S10）。

### P-175 【自检/审计】`flutter pub get` 自动追加的 analysis_options exclude 不得算人工修复

- **现象**：人工修复数从 1 变 2，多出来的一条是
  `analysis_options.yaml` 里 `build/**`、`android/**` 等 exclude ——
  那是 `pub get` 自己写的，不是人改的。
- **复现条件**：工程自带 `analysis_options.yaml`，跑过 `flutter pub get`。
- **根因**：归因只按"文件被改"计，没区分"工具写入"与"人写入"。
- **判别**：diff 的每个 hunk 都只增删 exclude 条目、无 linter 规则变更 →
  判工具改动；混入任一 linter 规则 → 仍判人工。
- **修法**：`isPubGetExcludeOnlyDiff()` 逐 hunk 判定；
  `eval-report.manualEdits.detail.pubGetAnalysisExcludeAttributed=true` 留痕。
- **实测**：l1_ollama 人工修复 2 → 1（只剩 `pubspec.yaml` 的依赖调整）。
- **可自动化**：是（`eval_report.mjs` E21/E22）。

### P-176 【自检/审计】把"工程准备度"当成"验收达成率"汇报

- **现象**：记分卡出现 84.6% 这种数字，被读成"验收完成 84.6%"，
  而三个验收指标其实分别是 1/10、null、2 处。
- **根因**：加权检查点把"文档齐不齐、脚本在不在"与"真机编译/功能"混在一个百分比里，
  分母是检查点权重而非基准集项目数。
- **修法**：`completion.percent` 显式标注为**工程准备度**；
  另开 `acceptance` 块，三个指标各自写分母（编译成功率分母=10、功能完备度分母=可测项目数、
  人工修复取每项目最大值）；历史归档单列。
- **实测**：当前输出 `completion=17.3%`、`compileSuccessRate=1/10`、
  `featureCompleteness=null`、`manualEdits.maxPerProject=1`。
- **可自动化**：是（记分卡 C6/C6b 与 `acceptance` 块；S1–S12）。

### P-177 【自检/审计】上游不兼容必须与适配失败分开算，但不得从分母里消失

- **现象**：l1_osc（Dart 2 空安全下界）与 l1_ebook（`IconData` 已 final、
  `SelectionListener` 符号冲突）在当前 Flutter 上**源码级**编不过，
  与鸿蒙适配无关，却和适配失败混在一个"构建失败"里。
- **复现条件**：2021–2024 年的工程直接跑 `flutter build hap`。
- **根因**：没有"准入"这一层，失败归因缺一个维度。
- **判别**：命中 `dart-sdk-null-safety-floor` / `dart-final-class-dep` /
  `flutter-symbol-collision` 三条指纹之一 → `rejected-upstream`。
- **修法**：记分卡同时给两个数字 —— 严格口径（分母=基准集全部项目，
  上游不兼容照样计入）与适配归因口径（分母=已跑-上游不兼容）；
  后者没有样本时必须 `null`，不许 0/0 变 100%。
- **实测**：l2_ebook `classifyAdmission` → `rejected-upstream`，
  指纹 `dart-final-class-dep,flutter-symbol-collision`；
  当前两口径 1/10 与 1/1。
- **可自动化**：是（`parse_errors.mjs` P10–P13；`acceptance_scorecard.mjs` S12）。

### P-178 【自检/审计】`flutter pub deps --json` 依赖失败时 exit=0、stdout 空，结论只在 stderr

- **现象**：`flutter pub deps --json` 在依赖求解失败时返回码 **0**、stdout **0 字节**，
  真正的错误只在 stderr 最后几行；旧版 `scan_project` 只读 stdout → 报
  "输出中找不到 JSON" 且 `evidence` 为空。上游依赖冲突被记成"工具没拿到 JSON"。
- **复现条件**：工程依赖在当前 Flutter/Dart 上无法求解。本机两个独立例子：
  - `l2_mhabit`：`test ^1.21.4` + `analyzer ^12.1.0` 与 Flutter 3.50 的
    `flutter_test` 冲突 → `So, because mhabit depends on both test ^1.21.4 and
    analyzer ^12.1.0, version solving failed.`
  - `l1_osc`：`sdk: ">=2.0.0-dev.68.0 <3.0.0"` →
    `The current Dart SDK (3.14.0) only supports null safety.`
  - 最小复现 `/tmp/pubresolve_repro` 与 `l2_mhabit` 输出同一句结论。
- **根因**：失败判定只看 stdout 能否解析出 JSON，丢弃 stderr；且没有区分
  "版本求解冲突"与"空安全下界"这两类上游失败。
- **修法**：`classifyPubDepsFailure()` 按 stderr 归类
  （`pub-version-solving-failed` / `pub-null-safety-floor` / `no-json`），
  保留 stderr 尾部原文作为 `evidence`，并写入 `executedCommand/executedIn/exitCode`。
- **实测**：`flutter pub deps --json; echo $?` → `0`，`wc -c` stdout → `0`；
  修复后 `project-graph.json.depsResolved.evidence` 含完整 `version solving failed` 句。
- **可自动化**：是（`scan_project.mjs` S24/S25；`triage_plugins.mjs` DEP 用例）。

### P-179 【自检/审计】`status=skipped` 的 build 阶段被算成"已跑构建"

- **现象**：`l2_mhabit` 在 triage 就失败、build 从未启动，但记分卡 `attempted=4`，
  适配归因口径从 `1/1` 被稀释成 `1/2`；`notRun` 也少算一个。
- **复现条件**：`run_pipeline` 把未执行阶段也写进 `stages`（`status:"skipped"`，
  `rc:null`），记分卡只判断 `some(s => s.id === 'build')`。
- **根因**：把"存在阶段条目"当成"阶段执行过"，没有区分 `skipped`。
- **修法**：`wasBuilt()` 只认 `status !== 'skipped'`；新增 `preBuildBlocked`
  单列（带 `upstream` 标记），`breakdown` 增加 `upstreamTotal`，
  并保证 `上游 + 适配失败 + 已准入 + 构建前受阻 + 未跑 = 分母`。
- **实测**：修复后 `attempted 4→2`（osc 也改在 triage 拦住后）、
  `preBuildBlocked=2（均为上游）`、`notRun=6`、`1+0+1+2+6=10`；
  严格口径仍是 `1/10`。
- **可自动化**：是（`acceptance_scorecard.mjs` S13/S14）。

### P-180 【自检/审计】Gate 2 把"依赖求解冲突"写成"恢复网络重跑"

- **现象**：`l2_mhabit` 网络正常，失败是 `analyzer` 版本冲突，但 Gate2 的
  `nextAction` 写"恢复网络重跑"；`l1_osc` 则被写成"工具没拿到 JSON"。
  两种上游问题都被指向错误处置方向。
- **复现条件**：`graph.depsResolved.ok=false`，triage 只能按 pubspec 约束判型。
- **根因**：`computeGate2()` 不知道依赖解析状态，`reason/nextAction` 只有
  "有未判定项"一个模板；且依赖未解析时仍可能因 `unresolved=0` 开闸。
- **修法**：`explainDependencyBlock()` + `applyDependencyGate()`：
  依赖未解析时**强制关闸**（即使 unresolved=0），原因与下一步按
  `version-solving / null-safety-floor / toolchain / timeout` 分流，
  并把 `dependencyResolution{kind,upstream,evidenceLine}` 写进 gate。
- **实测**：`l2_mhabit` gate.reason 以"依赖求解失败（version solving failed）"开头，
  `evidenceLine` 保留 `…version solving failed.`；`l1_osc` 归类为
  `dart-sdk-null-safety-floor`。
- **可自动化**：是（`triage_plugins.mjs` GATE：version-solving / 空安全 /
  toolchain / deps-ok 负向共 4 条）。

### P-181 【自检/审计】未审计项目的人工修复被当成 0 处，且改判后上一轮审计被丢弃

- **现象**：记分卡严格口径报 `人工修复 total=1`。真实情况是：
  `l1_ollama` 1 处（`pubspec.yaml`）、`l1_osc` 1 处（`analysis_options.yaml`），
  另外 8 个基准项目根本没跑到可审计阶段。旧实现把 `manualEdits=null` 直接过滤掉，
  于是"1 处"看起来像"10 个项目一共只改了 1 处"。
- **复现条件**：eval 阶段 `status='skipped'`（triage 失败或改判为构建前受阻），
  `pipeline.summary.metrics` 为 `null`；或项目在更早一轮里 build 跑过、
  留下 `eval-report.json`（`manualEdits.value=1`），本轮却被 skip。
  实测：`bench-20261125-l1_osc/l1_osc/eval-report.json` 记
  `manualFiles:["analysis_options.yaml"]`，当前 pipeline 的 eval 已 skipped。
- **根因**：① 把 `null`（没测）与 `0`（测了、没改）混在同一个求和里；
  ② 只读"本轮"这一条路径，改判后上一轮的真实审计被时间线覆盖。
- **修法**：`acceptanceNumbers()` 增 `manualEditsMeasuredProjects` /
  `manualEditsUnmeasured`，`pass` 要求**每个基准项目都有数值且最大值为 0**；
  另设 `manualEditsAudit`（`manualEditsAudit()`）：同项目取最新一条
  `eval-report.json`，受 7 天时效约束，保留 `file/generatedAt/files` 供复核，
  且**不改写严格口径**。
- **实测**：修复后严格口径 `1/10 个项目有数值`、`unmeasured=9`；
  补读口径 `2/2 个项目各 1 处`（l1_ollama / l1_osc）。
- **可自动化**：是（`acceptance_scorecard.mjs` S15/S16/S17）。

### P-182 【自检/审计】`benchmark_audit --yaml` 不带值时把布尔 `true` 传给 `path.resolve`

- **现象**：`node scripts/benchmark_audit.mjs --yaml` 直接抛
  `TypeError [ERR_INVALID_ARG_TYPE]: The "paths[0]" argument must be of type string. Received type boolean`。
  文档里写着"`--yaml` 校验清单结构"，照抄命令却跑不起来。
- **复现条件**：`parseArgs` 对不带值的 `--yaml` 返回布尔 `true`，脚本直接 `path.resolve(args.yaml)`。
  实测：本机 Flutter 鸿蒙主机上执行该命令即报上述栈（`benchmark_audit.mjs:1081`）。
- **根因**：把"标志是否存在"与"标志的路径值"混为一谈，没有对布尔值做归一化。
- **修法**：新增 `resolveYamlPathArg()`：`true` → 仓库默认 `benchmarks/projects.yaml`；
  字符串 → `path.resolve`；`false/null` → `null`。`--yaml` 与 `--snapshot` 两条路径都走它。
- **实测**：修复后 `node scripts/benchmark_audit.mjs --yaml` 输出
  `ok=true, stats.total=10, frozen=false, problems=[]`。
- **可自动化**：是（`benchmark_audit.mjs` F14，含 `false/null` 负向）。

### P-183 【真机】MethodChannel case 收下 `result` 却从不回包，Dart Future 永久 pending

- **现象**：`qr_code_scanner_ohos` 在鸿蒙 PC 真机上平台视图创建成功、相机也打开过，
  但 Dart 侧调用 `pauseCamera` / `stopCamera` / `resumeCamera` 全部 6 秒超时；
  `flutter_barcode_scanner_ohos` 的 `cancel()` 关闭了原生弹窗，扫码 Future 20 秒不返回。
- **复现条件**：ArkTS 的 `switch (call.method)` 分支签名接收 `result: MethodResult`，
  但方法体只做副作用、从未调用 `result.success(...)` / `result.error(...)`。
  实测：`QrCodeViewManager.ets` 的 `resumeCamera` 只 `EventHub.emitResum(context)`；
  `CameraService.setTorchMode(false, result)` 收下 `MethodResult` 却从不回包。
- **根因**：MethodChannel 的回复责任在平台侧；Dart 端 `invokeMethod` 的 Future 由
  `result` 回调 resolve，平台侧漏包 => Future 永不完成，表现为"调用成功但一直转圈/超时"。
- **判别**：Dart 有 `invokeMethod('x')`，ArkTS 侧对应 case 存在、收到的 `result` 在函数体内
  没有被 `success/error/notImplemented` 或转发给会回包的 helper。仅 `EventHub.emit` 不算回包。
- **修法**：每个入站 case 必须终止于一次 `result.*`；纯事件类方法回 `result.success(null)`。
  审计脚本 `audit_adapter_surface.mjs` 新增 `case-no-reply` / `callback-no-reply` 检测，
  verdict `method-reply-gap`，error 级阻塞 `ok`。
- **可自动化**：是（`audit_adapter_surface.mjs` A83/A85/A87/A88）。

### P-184 【真机】`switch(call.method)` 的 case 缺 `break`，掉入下一分支造成二次回复

- **现象**：`qr_code_scanner_ohos` 的 `getFlashInfo` 处理完没有 `break`，
  直接 fallthrough 到 `getCameraInfo`，同一个 `result` 被回复两次；
  MethodChannel 第二次回包被框架丢弃或抛 `Reply already submitted`。
- **复现条件**：ArkTS `switch` 中某 case 末尾既无 `break`/`return`，下一行又是另一个 `case`。
  实测：`getFlashInfo` 缺 `break`，紧接 `case "getCameraInfo"`。
- **根因**：JS/TS `switch` 默认贯穿；把"处理完即结束"当成理所应当，漏写终止语句。
- **判别**：case 体非空、末尾无 `break`/`return`/`throw`，且后面紧跟另一个 case。
  空 case（共享标签）与最后一个 case 不算。
- **修法**：每个 case 以 `break`/`return` 收尾；审计脚本 `detectCaseFallthrough()` 报
  `case-fallthrough`/error。
- **可自动化**：是（`audit_adapter_surface.mjs` A84/A86）。

### P-185 【真机】平台视图创建、相机 active 不等于预览可用，纹理 buffer 错误必须判失败

- **现象**：`qr_code_scanner_ohos` UI 树能看到 `XComponent`，hilog 连续 10 次
  `Number of Active Cameras:[1]`，系统 CAMERA 权限访问事件也在；看似"能跑"，
  但同时出现 11 次 `OH_NativeImage_AcquireNativeWindowBuffer() failed ... ret = 40601000`，
  实际预览纹理拿不到帧。
- **复现条件**：只以"平台视图节点存在 / 相机已打开 / 权限已申请"作为通过依据。
  实测日志：`/tmp/lab43_camera_trace2.log` 中 `Active Cameras:[1]` ×10、
  `ret = 40601000` ×11。
- **根因**：相机设备打开与 Surface/纹理生产是两条链路；`OH_NativeImage` 取 buffer 失败
  意味着预览链路断了，设备 active 只能证明"相机被占用"，不能证明"画面可用"。
- **判别**：出现 `AcquireNativeWindowBuffer() failed` / 非零 `ret` 即判失败；
  正向必须证明纹理有帧（帧计数增长、像素可读），不能只看控件树有 `XComponent`。
- **修法**：相机类插件的验收探针要求"预览帧计数 > 0 且持续增长"，
  并把 `AcquireNativeWindowBuffer` 错误计数纳入失败判据。
- **可自动化**：部分（日志计数可脚本化；帧可读性需设备探针）。

### P-186 【真机】系统权限已授予，但适配层不回传 `onPermissionSet`，Dart 永远认为无权限

- **现象**：`qr_code_scanner_ohos` 系统 CAMERA 权限已授予（系统侧有权限访问事件），
  Dart 侧 `hasPermissions` 仍为 `false`，`onPermissionSet` 回调从未到达。
- **复现条件**：权限申请走系统弹窗成功，但适配层在授权回调里只更新内部状态、
  没有通过 EventChannel/MethodChannel 把 `onPermissionSet(true)` 发给 Dart。
  实测：`lab43` 运行日志中权限事件存在、`hasPermissions=false`、`onPermissionSet` 缺失。
- **根因**：权限是异步、跨进程的结果；适配层把"我申请了"当成"Dart 知道了"，
  漏掉结果回传，Dart 状态机永远停在未授权分支。
- **判别**：系统侧有授权成功记录，Dart 侧权限状态未翻转且无对应回调 => 判定适配层漏回传。
- **修法**：授权/拒绝两条路径都要回传 `onPermissionSet(bool)`；验收探针必须等
  Dart 侧状态翻转，不能只看系统权限弹窗。
- **可自动化**：部分（Dart 侧状态 + 日志可脚本化）。

### P-187 【真机】原生资产构建钩子（dartcv4）没有 ohos 平台定义，`flutter build hap` 直接失败

- **现象**：接入 `opencv_dart 2.3.3`（依赖 `dartcv4`）后，`flutter build hap --debug`
  在 `Target build_hooks failed: Error: Building native assets failed` 处失败，
  栈顶是 `OSLibraryNaming.executableFileName (code_assets/src/code_assets/code_asset.dart:185)`。
- **复现条件**：包使用 Dart native-assets `hook/build.dart`，且 `platform defines`
  只列 `windows/linux/macos/android/ios`，没有 `ohos`。实测 lab47 构建日志即上述内容。
- **根因**：native-assets 在构建期就要为目标 OS 选编译器/产物命名；`ohos` 未登记时
  `OSLibraryNaming` 无法给出可执行文件/库名，构建在**编译 Dart 之前**就失败。
- **判别**：`flutter build hap` 报 `build_hooks`/`Building native assets failed`，
  并在日志里看到 `platform defines` 缺少 `ohos`。
- **修法**：这类包不能靠改 sdk 上界解决；要么上游补 ohos 工具链定义，要么改用带 ohos
  预编译产物的等价库。判定为"构建期不可用"。
- **可自动化**：是（扫描依赖是否含 `hook/build.dart` 且平台表无 ohos）。

### P-188 【真机】预编译 `.so` 依赖 glibc 动态装载器，OHOS 上 `ld-linux-aarch64.so.1` 不存在

- **现象**：`sqlite3_flutter_libs 0.6.0+eol` 能打包进 HAP，但运行时
  `sqlite3.openInMemory()` 抛
  `Failed to load dynamic library 'libsqlite3.so': Error loading shared library ld-linux-aarch64.so.1`
  （needed by `/data/storage/el1/bundle/libs/arm64/libsqlite3.so`）。
- **复现条件**：第三方提供的是 Linux/Android 预编译 `lib*.so`，按 Linux ELF 解释器
  （`ld-linux-*.so*`）链接；OHOS 使用自己的 musl/loader，没有该解释器。
- **根因**：`.so` 存在 ≠ 可加载；动态装载器 ABI 不同，`dlopen` 在解析依赖时即失败。
  "库文件在 bundle 里"不是适配成功的证据。
- **判别**：日志出现 `Error loading shared library ld-linux-aarch64.so.1` 或
  `Failed to load dynamic library`；必须判失败。
- **修法**：需要针对 OHOS 重新交叉编译/提供 OHOS 版 `.so`；单纯拷 `.so` 无效。
- **可自动化**：是（运行时异常指纹 `ld-linux-` / `Failed to load dynamic library`）。

### P-189 【真机】库内平台白名单不含 ohos，运行时显式抛 `Unsupported operating system: ohos`

- **现象**：`media_kit 1.2.6` 调用 `MediaKit.ensureInitialized()` 抛
  `_Exception: Unsupported operating system: ohos`，且不存在 `media_kit_libs_ohos`。
- **复现条件**：库在初始化时用 `Platform.operatingSystem` 做 switch/白名单，
  ohos 落进 `default` 分支直接抛错。
- **根因**：纯 Dart 包也可能在代码里硬编码支持平台列表；"pure dart" 不等于"能在 ohos 跑"。
- **判别**：运行时 `Unsupported operating system: ohos`；或源码里平台白名单无 ohos。
- **修法**：上游放行 ohos 或提供 libs 适配；宿主侧不可绕过（不要去改业务分支掩盖）。
- **可自动化**：是（源码扫描平台白名单 + 运行时异常指纹）。

### P-190 【真机】photo_manager 的 ohos 通道可用，但 `READ_IMAGEVIDEO` 需 ACL，未授权时 picker 直接报错

- **现象**：`wechat_assets_picker 10.1.3` 依赖 `photo_manager 3.12.0`（原生声明含 ohos）。
  真机上 `PhotoManager.requestPermissionExtend()` 正常返回 `PermissionState.denied`
  （**不是** MissingPluginException，证明 ohos 实现已注册）；但 `AssetPicker.pickAssets`
  抛 `Bad state: Permission state error with PermissionState.denied`。
  若在 `module.json5` 声明 `ohos.permission.READ_IMAGEVIDEO`，安装直接失败：
  `grant request permissions failed. PermissionName: ohos.permission.READ_IMAGEVIDEO`。
- **复现条件**：调试签名（无 ACL）的普通应用请求 `READ_IMAGEVIDEO`/`WRITE_IMAGEVIDEO`
  这类受限 user_grant 权限。
- **根因**：该权限属于受限权限，需要在签名 profile 里配置 ACL；仅有 reason/usedScene 不够。
- **判别**：通道有回包（说明适配层在）但状态 denied；声明权限后安装失败 => ACL 缺失。
- **修法**：宿主签名 profile 增加对应 ACL，或改用系统选择器（Picker）避开受限权限；
  验收必须把"Dart 侧权限状态翻转"作为前提，不能只看弹窗。
- **可自动化**：部分（安装失败原因 + Dart 权限状态可脚本化）。

### P-191 【真机】`flutter test -d` 不认 hdc 的 `ip:port`，传错直接 "No supported devices found"

- **现象**：HarmonyOS PC 上 `hdc list targets` → `127.0.0.1:38381`，把它传给
  `run_pipeline --device` 后，doctor/scan/triage/patch/build/verify 全部 PASS
  （`hdc install` 都能装），但紧随其后的 e2e 阶段 4.3 秒即失败：
  `No supported devices found with name or id matching '127.0.0.1:38381'.`
  同时打印 `HarmonyOS (desktop) • ohos-local • ohos-arm64 • HarmonyOS 7.0.0.109 (API 26)`。
- **复现条件**：`--device` 取 hdc target id（形如 `host:port`）而非 `flutter devices` 的 name。
- **根因**：hdc 的 target 与 Flutter 的设备发现是两套命名空间；`flutter test -d` 只匹配后者。
- **判别**：build/verify 全绿而 e2e 秒失败，且输出里同时出现 "No supported devices found"
  与 `• ohos-local •`。
- **修法**：`--device` 传 `flutter devices` 的名字（本机为 `ohos-local`）；或让 `e2e_probe`
  在唯一候选时按输出里的设备名自动回退，并把 `deviceFallback` 写进 attempts 证据。
- **可自动化**：是（T12 断言 + 唯一候选回退，多个设备时不猜）。

### P-192 【自检/审计】清单声明的运行时与实测运行时漂移，账本却只记 flutter 路径

- **现象**：`benchmarks/projects.yaml` 的 `runtime.frameworkVersion` 写 `3.47.9-ohos-1.0.0`，
  而本机 `doctor.json` 的 `resolved.frameworkVersion` 实测为 `3.50.0+ohos-1.3.2`（Dart `3.14.0`）。
  `pipeline.json` 的 `env` 过去只记 `flutter` 可执行文件路径，查不到版本号 —— 于是
  「用哪一版 fork 跑出的 accept」无法回答，声明与实测矛盾也没有任何断言会红。
- **复现条件**：清单声明值沿用了目录里最后一版 fork 的版本号，实际换用另一版 fork / SDK 跑 accept。
- **根因**：账本只记可执行路径不记版本；记分卡没有「声明 vs 实测」的比对。
- **判别**：`node scripts/acceptance_scorecard.mjs` 的 `benchmark.runtime.check.consistent === false`
  并给出 `<声明> ≠ <实测>`；或 `pipeline.json` 缺 `env.toolchain`。
- **修法**：`run_pipeline` 读 `<flutter>/bin/cache/flutter.version.json` 写入 `env.toolchain`
  （`classifyToolchain` 式纯函数，缺失/空白一律 null，不猜）；`acceptance_scorecard` 的
  `runtimeCheck` 比对声明与实测，**显式矛盾把 C1 判红**，缺一边只能是 `null`（「无法证明」），
  绝不当一致。清单声明值同步改成实测值。
- **可自动化**：是（run_pipeline 的 P14/P15、acceptance_scorecard 的 S21）。

### P-193 【自检/审计】上游自带 ohos/ 的工程被当成「迁移前」基准

- **现象**：`l3_anxreader`（`Anxcye/anx-reader@0c7fc1a`，2026-10-17，MIT）上游仓库已自带
  完整 `ohos/` 工程（`AppScope/`、`entry/src/main/ets/entryability/EntryAbility.ets`、`hvigor/`、
  `hvigorconfig.ts`）。它本身已是鸿蒙可用工程，却被列为「待迁移」的真实项目 ——
  等于拿别人做好的答案考自己，跑出任何结论都不能证明本工具的适配能力。
- **复现条件**：选取的上游仓库在待测 commit 上已经包含 `ohos/` 适配目录。
- **根因**：`benchmark_audit` 的快照/行数审计只看 `pubspec.yaml` 与平台目录，不看「是否已带 ohos/」。
- **判别**：`node scripts/benchmark_audit.mjs --snapshot --id <id>` 返回
  `status: error`，`reason: 工程已含 ohos/ 目录且无本工具的 scaffold-report：属上游已适配工程，不能作为"迁移前"基准`。
- **修法**：`preMigrationProblem({hasOhosDir, hasOwnScaffold})` 不变式 —— 有 `ohos/` 且没有本工具
  的 `.flutter-ohos/scaffold-report.json` 就拒绝冻结为迁移前基准；本工具自己 patch 出的 `ohos/`
  （带 scaffold-report）放行，以保持 `--snapshot` 幂等。命中后应替换该基准成员，不得为凑分子把它算回来。
- **可自动化**：是（benchmark_audit 的 F15）。

### P-194 【自检/审计】非基准集项目跑通后污染分子，验收比值虚高

- **现象**：`l3_flclash`（GPL-3.0，按许可白名单不得进基准集）在本地跑通 triage
  （195/195，unresolved=0）后，记分卡 C7 的证据从 `判定完成 4/10` 变成
  `判定完成 5/10（l1_ebook, l1_ollama, l2_gsy, l2_pikapika, l3_flclash）` ——
  分子里出现了一个不在 `projects.yaml` 里的项目。同一处 `acceptanceNumbers` 的
  attempted / compileOk / featureRatio / manualEdits 与 `accepted` 也都从全量 runs 聚合，
  任何非成员只要跑通，就会同时抬高 C6、C6b、C8 的分子。
- **复现条件**：`benchmarks/results/` 下存在一个 id 不在 `projects.yaml` 的结果目录，
  且其 triage 或 build 阶段为 pass。
- **根因**：`ids`（基准集）只被用来做分母，分子侧的 `[...runs.values()]` 没有按成员过滤；
  分母与分子不是同一个集合。
- **判别**：记分卡输出 `benchmark.triaged` 或 `coverage.triage` 的分子里出现非成员 id；
  或 `coverage.rates.triage > benchmark.triaged.length / total`。
- **修法**：`acceptanceNumbers` 入口先按 `ids` 过滤，并把被排除的 id 单列
  `ignoredNonMembers`（可见但不计分）；`triageTally` 纯函数只统计成员、双条件
  （stage pass 且 unresolved=0）；主流程 `accepted` 复用过滤后的 `acceptedRuns`；
  S22 负向锁定「非成员全绿也进不了任何分子」。
- **可自动化**：是（acceptance_scorecard 的 S22）。

### P-195 【自检/审计】git:// 依赖拉取失败被报成「pub deps 没产出 JSON」

- **现象**：`l2_folio` 的 `pubspec.yaml` 有一个 `git:` 依赖指向 `git://github.com/gskinnerTeam/auto_size_text.git`。
  受限网络下 pub 打印 `Git error. Command: git clone --mirror -- git://github.com/...`，
  `stderr: fatal: unable to connect to github.com ... errno=Operation timed out`，随后 `exit code: 128`，
  而 `flutter pub deps` 退出码仍为 0。triage 的 `dependencyResolution` 因此落成
  `kind: no-json`、`reason: 依赖树未解析（flutter pub deps 退出码 0 但输出中没有 JSON）`，
  26 个依赖全部 `T?`，闸门给出的 nextAction 是"确认网络 / PUB_CACHE" —— 与真实原因（git 协议不可达）错位。
- **复现条件**：工程依赖里有 `git://`（或直连 GitHub 被墙的 `https://`）git 依赖，且本机未配 git 镜像。
- **根因**：`classifyPubDepsFailure` 只识别 `version solving failed` 与空安全下界两类 stderr，
  git 拉取失败落到兜底 `no-json`，把环境问题写成工具问题。
- **判别**：`triage.json` 的 `dependencyResolution.kind === 'no-json'` 且
  `evidenceLine` 里出现 `Git error` / `git clone` / `unable to connect to github.com`。
- **修法**：`classifyPubDepsFailure` 新增 `pub-git-source-failed` 分支（stderr 命中 Git error / git clone /
  unable to connect / Could not resolve host）；triage 的 `explainDependencyBlock` 把它归为
  `kind: git-source`、`upstream: false`（环境归因，不是上游源码不兼容），nextAction 指向
  `url.<镜像>.insteadOf` 覆盖 `git://github.com` 与 `https://github.com`。
  负向：普通空输出仍必须是 `no-json`，不许被误判成 git 失败。
- **可自动化**：是（scan_project 的 S26、triage_plugins 的 GATE/git-source 用例）。

### P-196 【自检/审计】`switch (TargetPlatform)` 穷尽匹配漏判：结论写成「不需鸿蒙化」，真机却是编译失败

- **现象**：`l3_smoothapp` 的 `triage.json` 把 `material_ui` 判成
  `typeLabel: 纯 Dart · 不需鸿蒙化`，而同一条 `summary` 写着
  `已检查平台分支（394 处裸分支需补 ohos 分支）` —— 类型与摘要自相矛盾，且方向是错的：
  P-147 的【真机】证据显示 `material_ui-1.11.1` 在 OHOS fork 上是 **170 条编译错误**
  （`not exhaustively matched ... doesn't match 'TargetPlatform.ohos'`），
  不是"编译通过、运行时落 else"。按旧判定，开发者会先跳过它，直到 `kernel_snapshot` 才炸。
- **复现条件**：依赖包里有 `switch (defaultTargetPlatform)` / `switch (Theme.of(context).platform)`
  且无 `default:`（或 switch 表达式无 `_ =>`）。`chewie 1.17.4`、`material_ui 1.11.x`、
  `cupertino_ui 1.1.x` 都是现成样本。
- **根因**：三处叠加 —— ① `scan_project` 的平台分支只按行匹配
  `Platform.is / TargetPlatform. / switch (Platform.operatingSystem)`，`switch` 的判定依赖
  selector 恰好写成 `Platform.operatingSystem`；② `TargetPlatform.xxx` 的普通比较与枚举 switch
  被归成同一种"软提示"；③ `triage` 的 `PACKAGE_BREAKING_BRANCH_KINDS` 只登记了
  `switch (Platform.operatingSystem)`，于是 `breaking` 为空、`typeLabel` 落到
  「不需鸿蒙化」，`risky` 非空也不改变结论。
- **判别**：`triage.json` 里出现 `typeLabel` 含「不需鸿蒙化」而 `summary` 含「处裸分支」，
  或 `grep -rn "switch (" <pkg>/lib` 后块内出现 `TargetPlatform.` 且首层无 `default:` / `_ =>`。
- **修法**：`scan_project` 增加词法级 switch 块分析 —— `blankComments` 抹掉注释与字符串内容、
  `findSwitchBlocks` 定位块、`analyzeSwitchBody` 只认**第一层**的 `default:` / `_ =>` 与
  `case TargetPlatform.ohos`（嵌套 switch 的 default 不得给外层豁免），命中输出
  `kind: 'switch (TargetPlatform)'`；`triage` 把该 kind 并入 `PACKAGE_BREAKING_BRANCH_KINDS`，
  并把「有 risky 无 breaking」的 `typeLabel` 改成「需补 ohos 分支（编译通过但行为可能错误）」。
- **可自动化**：是（scan_project 的 S27–S31、triage_plugins 的三条 P-196 自检）。

### P-197 【自检/审计】首次构建前 ohpm 缓存为空 → S2b 把「插件 har 暂缺」误判为必炸并拦下整条构建

- **现象**：`l3_smoothapp` 第一次 `build.json` 的 S2b 失败，detail 为
  `flutter_image_compress_ohos 的 oh-package 声明 file:./har/flutter.har 但文件不存在 —— ohpm 会静默回落 registry 拉一个未知版本`
  （`integration_test` 同样一条）。同一工程 `ohos/har/flutter.har` **已就位**（8.6 MB，可解析），
  只是 `ohpm install` 要等 S3 才跑。S2b 在安装之前判"文件不存在"，等于把时序问题
  写成了工程缺陷，构建在第一轮就停住。
- **复现条件**：工程含本地 `*_ohos` 插件（其 `oh-package.json5` 写 `file:./har/flutter.har`），
  根 `ohos/har/flutter.har` 已放入，但 `ohos/oh_modules/.ohpm/` 尚无 `@ohos+flutter_ohos@<hash>`（首次构建）。
- **根因**：`judgePluginHarDeps` 只有两态 —— `rootProvider`（要求根 har 存在**且** ohpm 已本地装入）
  为真才降级为 note，否则一律 `fatal`。首次构建必然满足不了"已装入"，于是必然 fatal。
- **判别**：S2b fail 的 detail 含「但文件不存在 —— ohpm 会静默回落 registry」，
  同时 `ohos/har/flutter.har` 存在、`oh_modules/.ohpm` 下无 `@ohos+flutter_ohos@`。
- **修法**：三态判定 —— `rootProvider` → note；`rootHarPresent`（仅文件在、未装入）→ `pending`
  （明确写「S3 ohpm install 会装入并 hoist，S2b 发生在安装前，交由 S3/S4 证实」）；
  两者皆无 → fatal（此时才真是 ohpm 回落 registry）。`pending` 只进 notes，不进 problems。
- **实测**：`node scripts/build.mjs --project benchmarks/_cache/l3_smoothapp/packages/smooth_app --only S2B`
  修复后 S2b `pass`，detail 为「各插件共享该 har，不需要各自再带一份」+「检查了 2 个插件 har 依赖」。
- **可自动化**：是（build.mjs 的 B11 三态断言）。

### P-198 【自检/审计】`flutter pub get` 返回 exit 0 但依赖图根本没刷新 → S4 拿旧依赖图编译，报出与真因无关的编译错误

- **现象**：`l3_smoothapp` 的 `build.json` 里 S1 判 `pass`，detail 写 `exit=0，耗时 15.7s`；
  但同一段 evidence 里 stdout 只有一行 `Resolving dependencies...`，stderr 却是完整的
  `Because package_info_plus >=10.1.0 depends on win32 ^6.0.1 and every version of file_picker_ohos
  depends on win32 ^4.1.3 … version solving failed.`。紧接的 S4 报
  `material_ui-1.11.1` 806 行 `doesn't match 'TargetPlatform.ohos'` —— 与求解失败毫无关系。
- **复现条件**：工程 pubspec 同时声明 `file_picker_ohos 1.0.1` 与 `package_info_plus 10.2.2`；
  执行 `flutter pub get; echo $?` → 打印求解失败、退出码 **0**；`pubspec.lock` 与
  `.dart_tool/package_config.json` 的 mtime 均未变化（`package_config.json` 里没有 `file_picker_ohos`）。
- **根因**：OHOS fork 的 flutter tool 对 pub 求解失败只打印错误、仍返回 0；S1 的通过条件写成了
  "exit 0"，于是静默失败被当成成功，后续所有阶段都基于上一次的旧依赖图。
- **判别**：`flutter pub get` 输出不含 `Got dependencies`，且 `pubspec.lock` / `package_config.json`
  的 mtime 未前进，或输出里出现 `version solving failed` / `Because … incompatible with …`。
  健康对照（同机）：`l1_ollama` 的 pub get 会打印 `Got dependencies!`。
- **修法**：`judgePubGetOutcome()` 四判据 —— `ok`（退出码）、`got`（Got dependencies）、
  `lockBumped/cfgBumped`（mtime 前进）、`explicitFailure`（输出里的求解失败标记）。
  显式失败优先于 `fresh`；S1 失败即 fail-fast，把 pub get 输出里的 `Because …` 原文写进 detail/evidence，
  只有"完全静默"（无任何失败文本）才回查 `flutter pub deps --json`。
- **实测**：`node scripts/build.mjs --project benchmarks/_cache/l3_smoothapp/packages/smooth_app --only S1`
  修复后返回 `S1: fail`，detail 含 `flutter pub get 返回 exit 0，但输出里有依赖求解失败（P-198）`
  与 `真实原因（pub get 输出）：Because package_info_plus >=10.1.0 depends on win32 ^6.0.1 …`。
- **可自动化**：是（build.mjs 的 B21–B25 断言，含 exit 0 + 求解失败原文的正向用例）。

### P-199 【自检/审计】阶段 2′ 注入的 `*_ohos` 适配包比主包落后一代 → 求解冲突必须归因到注入，不能算"上游不兼容"

- **现象**：`l3_smoothapp` 的求解失败链完全由**注入的适配包**引起，但旧版 triage 把它归成
  "上游依赖不可解 / version-solving"，让开发者以为要换基准项目；实际主包本身在同版本组合下是可解的。
- **复现条件**：`file_picker_ohos 1.0.1`（`win32 ^4.1.3`）与 `package_info_plus 10.2.2`（`win32 ^6.0.1`）共存；
  按提示加 `dependency_overrides: win32: 4.1.3` 后，冲突变成
  `connectivity_plus_ohos 0.0.3`（`connectivity_plus_platform_interface ^1.2.4`）与
  `connectivity_plus 7.3.2`（`^2.1.0`）—— 两次都是"适配包 ⇄ 主包"，不是主包之间的冲突。
- **根因**：`patch_ohos` 的规则表只判"该依赖有没有 `*_ohos` 适配包"，不判"适配包与当前主包的
  传递依赖区间是否相交"；社区适配包的发布节奏滞后于主包大版本。
- **判别**：求解失败原文里出现 `.flutter-ohos/scaffold-report.json` 注入清单中的包名
  （`grep -o '[a-z0-9_]*_ohos'` 命中 solver 文本即成立）。
- **修法**：`attributeSolverConflict({ solverText, injected })` —— 从 scaffold 报告取出注入包名，
  命中即在 detail 里**点名**，并给出三条出路：① 把主包固定到与适配包同代的版本；② 换用与当前
  主包兼容的适配包版本；③ 冲突若是平台无关的传递依赖（如 `win32`），可 `dependency_overrides`
  固定一侧，但须确认该实现不会被编进 ohos 目标。判定只做归因，不替人改版本。
- **实测**：同一 `--only S1` 运行，detail 追加
  `求解冲突命中阶段 2′ 注入的适配包（file_picker_ohos）—— 适配包与主包/传递依赖版本区间不相交。`
  evidence 增加 `--- 注入清单命中 ---\nfile_picker_ohos\nBecause … version solving failed.`
- **可自动化**：是（B26 正向命中 + B27 负向：冲突文本没提到注入包时必须 `attributed=false`、detail 为空）。

### P-200 【真机】HarmonyOS PC 解锁态也会列出锁屏窗口，ZOrd=-1 是预分配隐藏窗

- **现象**：解锁、正常桌面状态下执行 `hdc shell "hidumper -s WindowManagerService -a '-a'"`，
  输出里仍有 `SCBScreenLock13` / `SCBScreenLockWifiPan` 两行，旧判据「出现 SCBScreenLock 即锁屏」
  把设备一律判成锁屏，E2E 前置直接退回 `partial`，正常机器被挡在门外。
- **复现条件**：HarmonyOS PC / API 26，同一台机器两种状态各 dump 一次：
  解锁态两行都是 `ZOrd=-1`；锁屏态 `SCBScreenLock13` 变成 `ZOrd=2000`（盖在 `SCBWallpaper3:1999` 之上）。
- **根因**：这两行是窗口管理器预分配的隐藏窗口，解锁时留在窗口栈里但 `ZOrd=-1` 不参与合成；
  只有真正可见的锁屏窗口才拿到非负 ZOrd。
- **判别**：按表头列序取第 8 列 ZOrd，只有 `ZOrd >= 0` 的 `*ScreenLock*` 行才算锁屏。
  实测样例：`SCBScreenLock13 0 4490 18 2110 1 0 -1 0`（放行）/
  `SCBScreenLock13 0 4490 18 2110 1 0 2000 0`（判锁屏）。
- **修法**：`detectScreenLockDump()` 只按可见性判定，返回 `{locked, found, visible, hidden}`，
  `found>0 && !locked` 正是「预分配窗口存在但屏幕没锁」这一态，仍要放行而不是当异常。
- **实测**：2026-11-26 `node scripts/e2e_probe.mjs --self-test` T17/T17b 通过；
  同一台 PC 解锁态跑完 l1_patterns E2E 8/8（`/tmp/e2e9.json`），锁屏态 dump 正确判 locked。
- **可自动化**：是（T17 三组构造行：可见锁屏 / 解锁 PC 双隐藏窗 / 完全无锁屏行；T17b 纯函数正负例）。

### P-201 【真机】E2E 返回不能直接走根路由平台返回：Ability 收到后台后裸 pump 永久挂起

- **现象**：l1_patterns E2E 前 5 条 PASS，第 6 条起 `FAIL Bad state: _E_FRAME_STALL`，
  第 7/8 条 `Guarded function conflict`；整轮不再出帧。
- **复现条件**：在**根路由**调用返回（`await t.binding.handlePopRoute()` 或点系统返回），
  hilog 依次出现
  `app received flutter/platform 'SystemNavigator.pop'` →
  `FlutterAbility --> Ability onBackground` → `windowStage hidden`（03:44:00.857–.875）。
  之后任何 `await tester.pump()` 都在等一帧永远不来的画面。
- **根因**：根路由的 pop 会被平台解释为「退出应用」，Ability 转后台；后台引擎不产帧，
  `pump()` 挂死。而 `await handlePopRoute()` 本身要等退场动画，退场动画又要 pump —— 自锁。
- **判别**：hilog 里 `SystemNavigator.pop` 与 `Ability onBackground` 相邻出现即成立；
  测试侧表现为 `_E_FRAME_STALL` 后接 `Guarded function conflict`。
- **修法**：三条一起做 —— ① 已在首页时返回为 no-op；② 优先点应用内返回控件（找 `BackButton`/
  `tooltip=Back` 一类 affordance）；③ 只有找不到应用内控件时才 `handlePopRoute().ignore()`，
  **禁止 await**；所有 pump 走 `_pumpSafe()`（8 秒超时护栏），超时给出可读的失败原因而不是死锁。
- **实测**：修正 `benchmarks/features/l1_patterns.json`（F06/F08 先进详情页再返回）并改探针后，
  `/tmp/e2e9.json` 为 `ok=true, 8/8 PASS`；失败对照保留在 `/tmp/e2e8.json`（F06 FAIL + F07/F08 conflict）。
- **可自动化**：是（T18 禁 await handlePopRoute；T19 返回优先级与根页 no-op；T20 所有 pump 必经 `_pumpSafe`）。

### P-202 【自检/审计】patch_enum_dep 的 provenance 落成嵌套目录，导致它写的 overrides 被算人工修复

- **现象**：l1_patterns 全链跑完后 `manualEdits=3`，其中 `pubspec_overrides.yaml` 明明是
  `patch_enum_dep --apply` 写的，却没有归因。
- **复现条件**：`patch_enum_dep --apply` 后检查 `.flutter-ohos/`：
  存在 `provenance/provenance.json`（嵌套），而 eval_report 只读 `.flutter-ohos/provenance.json`。
- **根因**：调用方把目录拼成 `<project>/.flutter-ohos/provenance`，`recordProvenance` 内部再补
  `provenance.json` → 路径多一层。patch_ohos / e2e_probe 用的是 `<project>/.flutter-ohos`，两者不一致。
- **判别**：`test -f <project>/.flutter-ohos/provenance/provenance.json` 命中即成立；
  同一工程 `provenance.json` 的 `written[]` 里找不到 `pubspec_overrides.yaml`。
- **修法**：统一导出 `provenanceDir(projectDir) = <project>/.flutter-ohos`，两处写盘都走它；
  自检直接断言落点文件存在、嵌套路径不存在。
- **实测**：修复后对 l1_patterns 重跑 `patch_enum_dep --apply`，`provenance.json` 记录
  `pubspec_overrides.yaml` 与两个 fork 的 `.enum-patch.json`；重算 eval 得
  `manualEdits=0 / ok=true`（/tmp/eval_l1p2.json）。
- **可自动化**：是（patch_enum_dep 自检两条：runApply 落点 + 工程 lib/ 落点，均带「不得嵌套」负向断言）。

### P-203 【自检/审计】`<platform>/Flutter/ephemeral/` 是 flutter 工具物，不是人工修改

- **现象**：`manualEdits` 里出现 `ios/Flutter/ephemeral/flutter_native_integration.env`，
  该文件没人手写，是 flutter 工具每次启动重写的。
- **复现条件**：OHOS fork 的 flutter 在含 ios/ 目录的工程上跑任意命令后，
  `git status` 出现上述文件改动；l1_patterns 因此 `manualEdits=3`。
- **根因**：`isGeneratedArtifact()` 的窄规则只覆盖 `.metadata`/锁文件/`generated_plugin_registrant`，
  没有覆盖各平台 `Flutter/ephemeral/` 这一层工具目录。
- **判别**：路径匹配 `(android|ios|macos|linux|windows)/Flutter/ephemeral/`；
  对照：`ios/Runner/Info.plist`、`ios/Runner/AppDelegate.swift`、`android/app/build.gradle` 必须**不**被排除。
- **修法**：加入一条平台限定的窄正则；不按 `ephemeral` 关键字全局匹配，也不碰 Runner 下的真实源码。
- **实测**：修复后 l1_patterns 重算 eval：`ignoredGenerated=607`、`manualEdits=0`、
  `conclusion=accept`（/tmp/eval_l1p2.json）。
- **可自动化**：是（eval_report E17 生成物清单加入两条 ephemeral 路径，`kept` 加入三条平台真实文件负向）。

### P-204 【真机】构建期间自动锁屏：e2e 报「应用已启动但立即退出」的假失败

- **现象**：`run_pipeline` 全量跑 l1_patterns，build/verify 全 pass，e2e 直接失败并提示
  `设备处于锁屏状态（窗口列表含 SCBScreenLock）`；手工 `power-shell wakeup` 后立刻重跑仍是同一个错。
- **复现条件**：HarmonyOS PC（API 26）在解锁态启动全量流水线，构建 4–6 分钟期间不动设备，
  系统按默认息屏时间自动锁屏；e2e 的 preflight 在 build 之后才覆盖息屏时间，为时已晚。
- **判别**：`hdc shell "hidumper -s WindowManagerService -a '-a'" | grep SCBScreenLock`，
  `ZOrd >= 0` 才是可见锁屏（PC 解锁态仍会有 `ZOrd=-1` 的锁屏窗口，见 P-200）。
  对照：解锁 + 覆盖息屏时间后，同一条命令 `e2e rc=0、113.9s、8/8`。
- **修法**：`run_pipeline` 在阶段循环之前执行 `power-shell timeout -o 3600000` + `power-shell wakeup`，
  跑完 `power-shell timeout -r` 还原；无密码锁屏用 `uitest uiInput keyEvent 2054`（回车）解锁。
- **实测**：`benchmarks/results/bench-run-20261126-l1_patterns/pipeline.json` →
  `accept=true`、`missingStages=[]`、`metrics.featureCompleteness=100.0%（8/8）`。
- **可自动化**：是（run_pipeline P17：无 hdc 不碰设备、有设备必须 `-t` 定向、还原只 `-r` 不带 `-o`）。

### P-205 【真机】`power-shell wakeup` 只点亮锁屏不解锁：必须先回车再复核窗口表

- **现象**：`run_pipeline` 已按 P-204 在 build 前执行了 `timeout -o 3600000` + `wakeup`（三步全 `ok:true`），
  e2e 仍报 `设备处于锁屏状态（窗口列表含 SCBScreenLock）`，`rc=3`、8.9s。
- **复现条件**：设备在前一轮跑完/静置后已处于锁屏态再启动全量流水线。
  `power-shell wakeup` 只把屏幕点亮到**锁屏界面**，`SCBScreenLock13` 的 ZOrd 保持 >= 0；
  息屏超时覆盖只保证「不熄屏」，不会替人解锁。
- **判别**（三行，缺一不可）：
  1. `hidumper -s PowerManagerService -a '-a'` 同时出现 `Timeout=60000ms` 与 `OverrideTimeout=3600000ms`
     → 覆盖已生效（`power-shell timeout -o` 不覆盖 `Timeout`，另记 `OverrideTimeout`）；
  2. `hidumper -s WindowManagerService -a '-a' | grep SCBScreenLock13` → `ZOrd >= 0` 才是真锁屏；
  3. 解锁后再 dump 同一行，`ZOrd` 回到 `-1` 才算解锁成功——按键输出 `No Error` 不算证据。
- **根因**：把「wakeup + 不熄屏」当成「解锁」。锁屏是独立的系统状态，和解锁没有耦合：
  息屏超时只控制熄屏，解锁要过 keyguard。
- **修法**：`shared/utils.mjs` 提供 `parseScreenLockDump` / `unlockDeviceIfLocked`
  （锁屏才发 `uitest uiInput keyEvent 2054`，发完**再读一次窗口表**复核，仍锁则判 `still-locked`）；
  `run_pipeline` 起跑前与 `e2e_probe` preflight 都走同一实现，未锁屏时一个按键都不发。
- **实测**：解锁后全量 `run_pipeline` 通过；设备保持在解锁态（`ZOrd=-1`）跑完整轮，
  `OverrideTimeout=3600000ms` 期间 100s 无熄屏（见 pipeline.json `env.deviceKeepAwake`）。
- **可自动化**：是（run_pipeline P19 / e2e_probe T21、T21b：锁屏→回车→复核；复核仍锁→still-locked；
  未锁屏不得发按键）。

### P-206 【自检/审计】`flutter create` 补的默认文件被记成人工修改，干净树验收假失败

- **现象**：从干净上游快照（无 `test/` 目录）跑全量流水线，`compileSuccess=true`、
  `featureCompleteness=100.0%（8/8）`，但 `manualEdits=1`、`accept=false`、`missingStages=["eval"]`；
  `eval-report.json → manualEdits.manualFiles = ["test/widget_test.dart"]`。
- **复现条件**：快照里没有 `test/`，`patch_ohos` 执行 `flutter create . --platforms ohos` 时
  Flutter 工具链自动补 `test/widget_test.dart`（部分工程还会补 `web/`）；
  eval_report 只认 provenance 登记过的改动，未登记即计入人工修改。
- **判别**：`git status --porcelain --untracked-files=all` 在 `flutter create` 前后各取一次，
  差集恰为 `flutter create` 新补的未跟踪文件；同一份差集必须出现在 eval 的 manualFiles 里。
- **根因**：provenance 只记录「我方改了什么」，没有记录「工具在补脚手架时新增了什么」，
  于是工具产物被当成人工编辑，污染"人工修复数=0"这条验收指标。
- **修法**：`patch_ohos` 在 `flutter create` 前后各取一次 `git status`，
  用纯函数 `newUntrackedPaths(before, after)` 只把**调用后新增**的未跟踪路径登记进 provenance
  （`by: 'patch_ohos/flutter-create'` + `sha256`）；调用前已存在的未跟踪文件不得归因。
- **实测**：`FLUTTER_CREATE 补默认文件登记：test/widget_test.dart`，provenance 含该条 sha256；
  干净树全量重跑 `manualEdits=0`、`accept=true`、`missingStages=[]`
  （`benchmarks/results/bench-run-20261126-l1_patterns/pipeline.json`）。
- **可自动化**：是（patch_ohos P35 负向：调用前已存在的未跟踪文件不得被登记为工具产物）。

### P-207 【自检/审计】跨阶段产物按「本阶段开始」判旧：`provenance.json` 被误杀，结果目录缺证据

- **现象**：干净树全量跑 `summary.accept=true`，但 `eval` 阶段
  `missingArtifacts=["provenance.json（上一轮遗留，未复制）"]`、
  `staleArtifacts=["provenance.json（mtime 2026-11-26T01:48:46.390Z 早于本轮开始 2026-11-26T01:51:06.512Z）"]`；
  结果目录里没有 `provenance.json`。
- **复现条件**：`provenance.json` 由 scaffold 阶段（01:47:36 起）写出，eval 阶段把它列为本阶段产物；
  产物新鲜度基线取的是「本阶段开始」时间。
- **判别**：产物 mtime **早于收集阶段 startedAt** 但**晚于整轮第一个阶段 startedAt**
  → 是本轮前序阶段的跨阶段产物，不是上一轮遗留；只有早于整轮起点的才是遗留。
- **根因**：把"防上一轮残留"实现成"防本阶段之前的任何文件"，把同一轮前序阶段的合法产物一并拒掉。
  accept 结论没受影响，但证据链断了——结果目录无法独立复核 manualEdits=0 是怎么算出来的。
- **修法**：阶段循环前记 `roundStartedAt`，`isArtifactFresh` 的基线改为整轮起点；
  语义从「不早于本阶段开始」改为「不早于整轮开始」，跨阶段产物正常复制。
- **实测**：修复后同一命令重跑，`provenance.json` 被复制进结果目录，`staleArtifacts` 不再出现。
- **可自动化**：是（run_pipeline P7：早于整轮起点→stale；整轮内跨阶段 mtime→fresh；NaN→stale）。

### P-208 【真机】integration_test 的 hap 覆盖正式产物，后续冷启只剩标题栏白屏

- **现象**：e2e 探针跑完后直接执行 `verify_device`，V3 报「已安装 entry-default-signed.hap」、V7 报「22 个节点，含 XComponent」，
  但 V10 全 SKIP（XComponent 内非空文本 0 条），设备截图为只有标题栏 `sidekick` 的纯白窗口。
- **复现条件**：先跑 `e2e_probe --apply`（内部 `flutter test -d ohos-local`），它把 integration_test 入口
  构建成 hap 写到 `build/ohos/hap/entry-default-signed.hap`；紧接着不重新构建就跑 `verify_device`。
- **判别**（两条独立读数）：
  1. `build-artifacts.json` 声明 31,803,523 字节，磁盘上同名 hap 实为 170,978,799 字节；
  2. `GeneratedPluginRegistrant.ets` 含 `IntegrationTestPlugin`，且窗口树只有 22 节点 / 1 条文本（窗口标题）。
  正常 release 产物重装后同一页面为 38 节点 / 5 条文本。
- **根因**：`flutter test -d` 与 `flutter build hap` 共用同一产物路径，但入口是测试 harness；
  测试在 FVM 权限异常处中止后不会回落到正式 UI，窗口停在空帧。产物路径相同掩盖了"装错了包"。
- **修法**：e2e 之后必须重新 `build.mjs` 再验证；更彻底的是清单声明 `probeBackend=uitest` 时 e2e 不跑（P-212），
  从流程上消灭"测试产物回流到验收"的路径。
- **实测**：重跑 `build.mjs`（hap 回到 31,058KB）后同一 `verify_device` 命令 9/9 PASS（`/tmp/p6-verify3.log`）。
- **可自动化**：部分是（已由 `probeBackend=uitest` 在流程上排除 e2e 产物回流；V3 的「bytes 与 `build-artifacts.json` 比对」尚未实现）。

### P-209 【真机】多窗口桌面下窗口原点非零：拿绝对 x2/y2 当宽高，所有 topLeft 定位必失败

- **现象**：Sidekick 语义树已可读（38 节点 / 5 文本），但 F01–F09 全部 `点击定位失败：{"textContains":"Dashboard","position":"topLeft"}`；
  控件确实在，文本也匹配，只有象限判定不成立。
- **复现条件**：窗口 bounds `[740,523][2140,1398]`，导航 Dashboard `[740,679][853,756]`（中心 796,717）。
  旧实现把 `screenSizeOf` 写成 `{w: x2, h: y2}`，于是中点变成 (1070,699)：
  796 < 1070 判左、717 > 699 判 **bottom**Left，与 topLeft 不符。
- **判别**：`regionOf(bounds, x2, y2)` 与 `regionOf(bounds, x2-x1, y2-y1, x1, y1)` 结果不同即成立；
  用改后的相对坐标（中点为 740+700, 523+437.5）判 topLeft。
- **根因**：uitest 的 bounds 与点击坐标都是**桌面全局坐标**，窗口可以不在原点。
  只减宽高、不减原点（或反过来）都会把"窗口在右下、控件在窗口左上"判错。
- **修法**：`screenSizeOf` 返回 `{x1,y1,w,h}`；`regionOf`/`locateNode` 增加原点参数，比较 `origin + size/2`。
- **实测**：修正后同一命令 F01–F09 全 PASS（`/tmp/p6-verify3.log`；修正前 `/tmp/p6-verify2.log` 全 FAIL）。
- **可自动化**：是（verify_device S15b：带原点判 topLeft，不传原点必须判成 bottomLeft —— 负向锁死）。

### P-210 【真机】首启阻断页（Ignore）必须先解除再断言，文本非空不等于进了首页

- **现象**：全新安装（数据目录 12:58 重建）后首屏是兼容性检查页，只有一个 `Ignore` 按钮；
  直接按文本断言会拿这一页的文案当功能结论，按 Back 则会把 Ability 收到后台。
- **复现条件**：`bm install` 覆盖安装会清空 `/data/app/el2/100/base/<bundle>`（实测目录 mtime 与安装时刻一致），
  下一次冷启必然回到阻断页；点击 `Ignore`（中心 1760,1301）后才是 Dashboard。
- **判别**：收敛后的被测窗口里仍能按 `dismissButtons` 文本命中节点 → 阻断页未解除；
  点掉后同一断言返回 null。之后的窗口树从 0 条业务文本变成 5 条（Sidekick/1.1.2/三个导航项）。
- **根因**：阻断页由应用自身渲染，也是 Flutter 语义树的一部分，"有文本"无法区分首页与阻断页；
  用 Back 结束阻断页等于退出应用（Ability onBackground），后续所有功能点都会以 goHome 失败收场。
- **修法**：清单声明 `dismissButtons`；探针在文本可用性判定前最多 6 轮点击并重 dump，
  仍可见则整轮 SKIP 且在 detail 里写「阻断页未解除」；处置轨迹 `dismissTrail` 写进 features.json 与 V10 evidence。
- **实测**：2026-11-26 覆盖安装后 `dismissTrail=["click(Ignore,1760,1301) rc=0"]`，随后 9/9 PASS。
- **可自动化**：是（verify_device S29 正负例；阻断页未解除时禁止进入功能点循环）。

### P-211 【真机】FVM 缓存目录 group 缺读权限：Sidekick 的 watcher 抛 PathAccessException

- **现象**：e2e 探针在应用内执行到 FVM 模块时抛
  `PathAccessException: Directory listing failed, path = '/storage/Users/currentUser/fvm/versions/' (OS Error: Operation not permitted, errno = 1)`，
  栈顶为 `_PollingDirectoryWatcher._poll`（package:watcher），调用方 `FvmCacheProvider`。
- **复现条件**：HarmonyOS PC 上 `/storage/Users/currentUser/fvm/versions` 权限为 `drwxrws--x`（2751）：
  group 有执行位却没有读位；当前用户靠 group 成员身份访问目录，`readdir` 被内核拒绝。
- **判别**：`ls -ld` 第四位（group）无 `r` 且 `id` 显示当前用户不在 owner 组即成立；
  `node -e "fs.readdirSync(...)"` 与 Dart 的 `Directory.list` 同时报 errno=1（与插件无关）。
- **根因**：这是宿主环境权限，不是 Flutter/插件适配缺陷；但它在应用启动路径上，表现成"应用崩溃/白屏"，
  极易被误归因成插件未实现。
- **修法**：`chmod g+r /storage/Users/currentUser/fvm/versions`；迁移/验收机器准备脚本应显式检查该目录可读。
- **实测**：修复后同一 FVM 扫描不再抛异常（`stat` 为 2755，readdir 返回版本目录列表）。
- **可自动化**：否（权限归环境所有；探针只能检测并给出 chmod 命令，不能替用户改权限）。

### P-212 【自检/审计】uitest 与 e2e 双探针同时启用：features.json 互相覆盖，V10 降级成"两人都不测"

- **现象**：清单声明 `probeBackend=uitest` 后，pipeline 仍按「有 --manifest 就跑 e2e」执行，
  e2e 写出的 features.json 覆盖了 verify 的 uitest 结果；而 verify 又因 `--defer-features` 把 V10 降为非关键。
  一旦 e2e 跳过（例如 uitest 模式），V10 非关键 + e2e 未跑 = 功能完备度无人负责。
- **复现条件**：`run_pipeline --manifest <uitest 清单>`；检查 `summary.gates.deviceGate` 与 `e2eGate`，
  以及 `features.json.source` 是否与清单声明的后端一致。
- **判别**：V10 的 critical 与 e2e 是否启用必须由同一个 `probeBackend` 决定：
  uitest → e2e disabled 且 V10 critical；e2e → V10 才可降级。
- **根因**：后端选择是清单的属性，编排层此前只判断"有没有清单"，把两个互斥探针当成可叠加。
- **修法**：`shouldDeferFeatures` 增加 `probeBackend` 条件；`STAGES.e2e.enabled` 排除 uitest；
  P13 负向断言「uitest + e2eScheduled 仍不得降级」。
- **实测**：`run_pipeline --self-test` 19/19 通过；uitest 清单全量跑时 e2e 阶段 `skipped`，
  `features.json.source` 为「外部探针」。
- **可自动化**：是（P13 四条正负例）。

### P-213 【真机】"HarmonyOS PC 读不到 Flutter 语义树"不是全局事实：必须按应用实测

- **现象**：早期 l1_patterns 在 PC 上 dumpLayout 只看到 XComponent（业务文本 0 条），据此写成"PC 语义树不可见"；
  但同一台机器上的 Sidekick 读到了 38 节点 / 5 条业务文本，三个导航项都能按文本点击。
- **复现条件**：同一命令 `uitest dumpLayout`，分别对两个应用执行；Sidekick 窗口内
  `Sidekick`、`1.1.2`、`Dashboard\nTab 1 of 3`、`Projects`、`Explore` 全部可读。
- **判别**：`flutterContentTextCount(scopeTree)` 按**被测应用**计数；
  0 条才退回应用内 E2E，>0 条直接走外部探针。不得在流程里写死"PC 一律不可读"。
- **根因**：语义树是否暴露取决于 Flutter 版本、应用是否启用无障碍语义与窗口状态，不是平台常量；
  把一次观测提升成全局判据，会让本可外部测量的应用被无谓降级。
- **修法**：V10 先测量再选后端；只有该应用文本为 0 时才 skip 并说明改用 E2E。
- **实测**：Sidekick 走 uitest 9/9 PASS；l1_patterns 仍按文本为 0 走应用内 E2E。
- **可自动化**：是（S26/S26b 已锁 `flutterContentTextCount` 只数 XComponent 内文本）。

### P-214 【真机】工程放在 `/tmp`：`flutter pub get` 永久挂在 SwiftPM 文件锁重试

- **现象**：`flutter pub get` 不报错也不结束，CPU 0%，`pubspec.lock` 已经在第一次解析时被写过，
  之后十几分钟没有任何输出。`flutter pub get -v` 的末尾停在
  `Waiting to be able to obtain lock of Swift Package Manager directory: <工程>/ios/Flutter/ephemeral/.swift_pm.lock`
  与 `Waiting for another flutter command to release the Swift Package Manager lock...`，
  看起来像"另一个 flutter 进程没退出"或"网络太慢"。
- **复现条件**：HarmonyOS PC（5.x / 7.0.0.109，API 26），工程位于 `/tmp/...`
  （`/tmp` 是 hmfs 挂载：`rw,nosuid,nodev,noatime,hmmac=inherit_parent,user_xattr,acl`）。
  与工程内容无关，空工程同样复现；同一工程搬到 `~/...` 后立即恢复正常。
- **根因**：该卷上 `RandomAccessFile.lockSync()` 返回
  `FileSystemException: lock failed ... (OS Error: Permission denied, errno = 13)`；
  而 flutter_tools 的 `runLocked()`（`swift_package_manager.dart` 的 `_fileSystem.runLocked`）
  只对 `UnimplementedError` / `UnsupportedError` 放行，对 `FileSystemException`
  **每 50ms 重试一次且没有超时**，于是永久挂起。`generatePluginsSwiftPackage` 在
  `pub get` 的插件注册阶段无条件执行，与非 Apple 平台无关。
- **判别**：Dart 一行探针即可区分"卷不支持锁"与"锁被占用"——
  在目标目录 `openSync(FileMode.write)` + `lockSync()`：`LOCK_OK` = 可用；
  `LOCK_UNSUPPORTED` = 平台不支持（flutter 会跳过，不算故障）；`LOCK_FAIL errno=13` = 本坑。
  同时 `ps` 里只有一个 flutter 进程、CPU 0%，可排除"真的有别的命令持锁"。
  `mount | grep ' /tmp '` 显示 hmfs。
- **修法**：工程放到支持文件锁的卷（用户主目录下，如 `~/projects/<工程>`），
  不要用 `/tmp` 做工程工作区；结果目录、临时 JSON 仍可放 `/tmp`（那里只写文件、不加锁）。
  在脚本里前置探测：doctor 的 `env.project.lock`（Gate 1）与 build 的 `S0`
  会在 1 秒内失败并给出换卷提示，不再等 4–15 分钟超时。
- **可自动化**：是 —— `probeFileLock` / `judgeLockProbeOutput`（build 自检 B30），
  doctor `env.project.lock`、build `S0` 两条闸门。

### P-215 【真机】`<pkg>_ohos` 与主包差一代时，先找同代 `<pkg>_harmonyos`，不要先降主包

- **现象**：`flutter_deer` 同时依赖 `device_info_plus: 13.3.0` 与
  `device_info_plus_ohos: 0.0.8`，`flutter pub get` 输出：
  ```
  Because device_info_plus 13.3.0 depends on device_info_plus_platform_interface ^8.1.0
  and every version of device_info_plus_ohos depends on device_info_plus_platform_interface ^7.0.0,
  device_info_plus 13.3.0 is incompatible with device_info_plus_ohos.
  ```
  exit code 0，但 `.dart_tool/package_config.json` 未更新 —— 若只看退出码，会把
  "依赖图没变" 带进 S4 编译，真正的版本求解冲突会被伪装成编译错误（P-198 同理）。
- **复现条件**：主包 `>=13.1.0` + `device_info_plus_ohos 0.0.8`。适配包两条硬约束都在
  `dependencies:` 段：`device_info_plus_platform_interface: ^7.0.0` 和
  `flutter_lints: ^2.0.0`（后者本应是 dev_dependencies）。
- **第二处证据**（同一台机器、同一次会话，两条 `flutter pub get`）：
  ```bash
  # 降主包那条路：先被错误 lints 拦住，降到 ^2.0.3 后才解析通过（但宿主 dev 依赖被迫回退）
  device_info_plus: 12.4.0 + device_info_plus_ohos: 0.0.8 + flutter_lints: ^2.0.3
  → Changed 21 dependencies!   (win32 5.15.0 / win32_registry 2.1.0)
  # 换源那条路：主包不动，只换适配包
  device_info_plus: 13.3.0 + device_info_plus_harmonyos: 13.3.0
  → Changed 20 dependencies!   (device_info_plus_platform_interface 8.1.0)
  ```
  `device_info_plus_harmonyos@13.3.0` 的 pubspec：`environment.sdk >=3.10.0 <4.0.0`、
  `flutter >=3.38.1`、`dependencies: device_info_plus ^13.3.0 + 接口包 ^8.1.0`，
  `platforms.ohos.pluginClass=DeviceInfoPlusPlugin`。
- **根因**：适配包按主包版本序列发版（`_harmonyos` 系列与主包同 major），接口代际天然一致；
  `_ohos` 系列独立发版（0.0.x），接口包停在上一个 major。二者不是"新旧版本"，是**两套发版序列**。
- **判别**：候选检索时不要只看检索顺序；比 major：
  `pickEcosystemHit(candidates, mainVersion)` → 同 major 的候选优先，
  triage 输出 `B→PICK` 步骤记录 picked/rejected 及理由。
  找不到同代候选时保持原顺序（`battery_plus 7.1.2 + battery_plus_ohos 0.0.3` 真机全绿，
  这种独立发版序列不得被"没有同代"判死）。
- **修法**：`patch_ohos.mjs` 的 `ADAPTER_TRACKS['same-generation']` 把
  `device_info_plus_ohos: 0.0.8` 换成 `device_info_plus_harmonyos: 13.3.0`：
  只改一行依赖，主包版本、业务代码、宿主 dev 依赖全部不动；两个适配包并存时删掉旧行
  （避免注册两套实现）。找不到同代适配包时走 P-216 的整组降轨，不再单独降主包。
- **可自动化**：是 —— triage 自检 HIT 组（同代优先 / 无同代回落 / 版本不可解析不臆断 /
  选择证据），`patch_ohos` 自检 P38–P41（正向换源 / 12.x 降兼容轨 / 缺主包负向 / 重复行幂等）。

### P-216 【真机】同一工程内适配包必须同轨：`vibration` 没有同代轨时整组降 legacy-0x

- **现象**：device_info 换到同代轨后，下一处首错变成
  ```
  Because vibration 3.2.1 depends on vibration_platform_interface ^0.1.1
  and vibration_ohos >=0.0.3 depends on vibration_platform_interface ^0.0.3,
  version solving failed.
  ```
  把 `vibration_ohos 0.0.3` 换成 `vibration_harmonyos 0.0.1` 后仍失败：
  ```
  Because vibration_harmonyos 0.0.1 depends on device_info_plus_harmonyos ^0.0.5
  and flutter_deer depends on device_info_plus_harmonyos 13.3.0, version solving failed.
  ```
- **复现条件**：工程同时依赖 `device_info_plus >=13.3` 与 `vibration 3.x`。前者只有
  同代轨（13.3.0）与兼容轨（0.0.5）可选；`vibration_harmonyos` 只有 0.0.x，且它把
  `device_info_plus_harmonyos` 钉在 `^0.0.5` —— 轨道选择会从 vibration 传递到 device_info。
- **三组实测**（同一台机、同一 Flutter 3.50.0+ohos-1.3.2 / Dart 3.14.0）：
  ```
  # A 同代 device_info + vibration_harmonyos → 失败（vibration_harmonyos 硬依赖 device_info 适配包 ^0.0.5）
  device_info_plus_harmonyos: 13.3.0 + vibration_harmonyos: 0.0.1
  # B 混轨 → 失败（接口包 8.1.0 与兼容轨 <=8.0.0 无交集）
  device_info_plus: 13.3.0 + device_info_plus_harmonyos: 0.0.5
  + vibration: 3.2.1 + vibration_harmonyos: 0.0.1
  # C 兼容轨整组 → 通过
  device_info_plus: 13.0.0 + device_info_plus_harmonyos: 0.0.5
  + vibration: 3.2.1 + vibration_harmonyos: 0.0.1
  → Changed 23 dependencies!
  ```
- **根因**：pub 只做版本求解，不会替工程切换"发版序列"。`device_info_plus >=13.3` 的
  接口包是 `^8.1.0`，兼容轨适配包的上限是 `<=8.0.0`；`vibration_harmonyos` 依赖的
  `device_info_plus_harmonyos ^0.0.5` 又锁死了兼容轨。三者不能各选各的。
- **判别**：工程里只要有一个主包**没有同代轨适配包**（当前是 vibration），整组就降到
  legacy-0x；降轨时若 device_info 主包可能解到 `>=13.3`，必须钉到 `13.0.0`。
  主包 `>=14` 时两条轨都无解 —— 只告警不改写，交 T2。
- **修法**：`ADAPTER_TRACKS` 表 + `resolveAdapterTrack()`（返回 `{id, reason, warnings}`）
  统一决定整组版本；`patch_ohos` 删除 `device_info_plus_ohos` / `vibration_ohos` 旧行、
  校正已在的适配包版本、二次执行幂等；所有改动写入 provenance 的
  `allowedAdds` / `allowedReplacements`，不被算成人工修复。
- **可自动化**：是 —— `patch_ohos` 自检 P38–P45（同代正向 / 12.x 降轨 / 缺主包负向 /
  并存清理幂等 / 整组兼容轨 / 无 device_info 负向 / >=14 只告警 / 约束解析器四类）。

### P-217 【真机】pub-cache 里有包 ≠ 工程依赖它：桌面窗口补丁必须按 `package_config` 判存在性

- **现象**：`l2_deer` 只依赖 `window_manager`，桌面窗口算子却给 `bitsdojo_window` 写了
  fork override；下一次 `flutter pub get` 版本求解失败 —— 工程钉 `win32 6.4.0`，
  而 fork 引入的 `bitsdojo_window_windows` 要求 `win32 ^5.1.1`，两者无交集。
  修后同一工程的 `.flutter-ohos/desktop-window.json` 输出：
  ```json
  {"package":"bitsdojo_window","status":"not-present","patch":{
    "by":"package-config","note":"pub-cache 里有同名包，但工程的 package-config 不含它"}}
  ```
- **复现条件**：本机 pub-cache 装过 `bitsdojo_window`（任何别的工程拉的），当前工程并不依赖它，
  且算子旧版本按"包源目录存在"就补 fork override。
- **根因**：`resolveUpstreamPackageSourceDir()` 只能证明"本机有这个包"，不能证明"当前工程依赖它"；
  把 pub-cache 命中当成工程依赖，会凭空引入 `bitsdojo_window_windows` 的传递约束。
- **判别**：按证据优先级判定存在性：`.dart_tool/package_config.json`（解析后依赖全集）>
  `pubspec.lock` > `.flutter-ohos/project-graph.json` > `pubspec.yaml`；四层都读不到时返回
  `present=null`，**不默认 present**。输出 `by` 字段写明命中哪一层。
- **修法**：`packagePresenceFromTexts()` 统一判定；`present=false` 时返回 `not-present` 且 `ok=true`，
  并**清理上次残留的 fork override**（只删 `bitsdojo_window` 那一条，保留其它 override），
  重复执行幂等。
- **可自动化**：是 —— `patch_desktop_window` D8（四层证据正反例 + 无证据返回 null）、
  D9（lock 不含该包 → `not-present`，清掉过期 override/fork 且保留 `intl` override）。

### P-218 【真机】AGC 自动签名 `FormatException` 是网络层瞬态：同命令重跑一次即成功，编译错误不许重跑

- **现象**：S4 构建停在 `Auto-signing: requesting debug provisioning profile from AGC...`：
  ```
  stderr: ... Auto-signing failed: FormatException: Missing extension byte (at offset 4)
  请通过DevEco Studio打开ohos工程后配置调试签名
  ```
  不改任何文件、同一条命令重跑，162.6s 后成功产出
  `build/ohos/hap/entry-default-signed.hap`（32.2MB，exit=0）。
- **复现条件**：HarmonyOS PC 7.0.0.109 / API 26，AGC 自动签名链路偶发异常响应。
  对 provision 端点直接探测（同一次会话 07:00:58Z）返回：
  ```
  HTTP/1.1 502 the teamId invalid
  Content-Length: 0
  Server: elb
  ```
  是网关层 502/空体，不是证书或 team 配置错误 —— 同账号紧接着重跑即成功。
- **根因**：自动签名把 AGC 响应体直接按 UTF-8 解码，网关 502 的截断/空体触发 `FormatException`；
  错误文案却引导"去 DevEco 配签名"，把可重试的瞬态失败伪装成配置问题。
  同时 `parse_errors` 把证据里的命令回显（`... --no-tree-shake-icons`）当成错误文本，
  把这次签名失败误判成 `icon-treeshake`。
- **判别**：只有命中 `Auto-signing failed: (FormatException|SocketException|HandshakeException|ClientException|HttpException)`，
  且**没有** `ArkTS:ERROR` / `BUILD FAILED` / `Cannot find module '@ohos/` 时才可重跑；
  `signingConfig is not configured` 属配置缺失，重跑无意义。分类前先剥掉 `$ <cmd>` / `exit=<n>` 回显行。
- **修法**：`build.mjs` 的 `decideHapSigningRetry()` 只对上述网络层瞬态允许**一次**重试；
  `parse_errors.mjs` 新增 `sign-agc-autosign-failed` 模式与 `stripCommandEcho()`，
  并把 `icon-treeshake` 正则收紧到"真实错误句式"，避免参数名被当证据。
- **可自动化**：是 —— `build` B31/B32（瞬态可重试、编译错误/签名缺配置不重试），
  `parse_errors` P18（命令回显带 `--no-tree-shake-icons` 的签名失败不得判成 icon-treeshake）、
  P19（收紧后真实 tree-shake 错误仍命中）。

### P-219 【真机】适配包的传递依赖与宿主直接依赖区间不相交 → 放宽宿主区间求交集，不许用 override 硬撑

- **现象**：`l1_xiaozhi` 在 S1 求解阶段就停住，首错是
  `Because ai_assistant depends on uuid ^4.5.1, version solving failed.`
  工程里还有 `record_ohos: 1.0.0`；把 `uuid` 放到 `dependency_overrides` 也不对 ——
  宿主的 `^4.5.1` 仍然写着，语义上自相矛盾。
- **复现条件**：宿主直接依赖 `uuid: ^4.5.1`，同时依赖 `record_ohos 1.0.0`；
  `record_ohos` 的 pubspec 写 `uuid: ^3.0.7`（主包 `record` 自己只要 `uuid >=3.0.7`，上界开放）。
  两条约束无交集，`pub get` 直接失败，连编译都到不了。
- **根因**：适配包按自己的测试环境把传递依赖钉在旧小代（3.x），宿主跟着新线（4.x）。
  求解器不区分"这条约束来自适配包还是上游"，所以首错看上去像"宿主依赖有问题"。
- **判别**：求解失败点名**同一个包**的两条约束时，逐个翻工程里 `*_ohos` / `*_harmonyos`
  的 pubspec，看是不是适配包收紧的；再算两条区间**交集**——非空才动手，空则交 T2。
  本例交集 `>=3.0.7 <4.0.0 ∩ ^4.5.1` 为空，但放宽宿主侧到 `>=3.0.7 <5.0.0` 后求解器落到
  3.0.7，且宿主真实调用面只有 `const Uuid().v4()`（3.x/4.x 都有）。
- **修法**：`ADAPTER_TRANSITIVE_CONFLICTS` 表 + `applyAdapterTransitiveConflictFixes()`：
  命中后把宿主约束改成带引号的 `">=3.0.7 <5.0.0"`（下界取适配包下界、上界取宿主原 major+1），
  并把 `hostUsage`（实际用到哪些 API）与本次替换写进 `allowedReplacements` 供验收复核。
  编译阶段是兜底：宿主真用了 4.x 独有 API 就会编译失败，此时回滚该主包、交 T2，不许靠 override 撑。
- **可自动化**：是 —— `patch_ohos` P46（正向放宽 + 二次幂等 + 替换登记）、P47（适配包不在工程里时
  一个字节不动）、P48（已兼容区间不改写、未登记适配包版本只告警）。

### P-220 【自检/审计】YAML 里 `>=` 开头的版本约束不加引号，`flutter pub get` 直接 YAMLException

- **现象**：把宿主 `uuid` 放宽成 `  uuid: >=3.0.7 <5.0.0` 后，`flutter pub get` 不是版本求解失败，
  而是 `YAMLException`：`Error on line 52, column 9` —— 报错点还停在 pubspec 里，
  看上去跟"版本不兼容"毫无关系。
- **复现条件**：任何写入 pubspec 的约束以 `>`（或 `*`、`&`、`!`、`%`、`@`、反引号）开头且不加引号。
  YAML 把这些字符当块标量/别名/标签指示符。
- **根因**：算子生成的是 Dart 约束语法，不是 YAML 标量；两者对首字符的规则不重合。
  手写 `^1.2.3`、`2.2.0` 都没事，只有放宽成区间时才踩到，所以这条只在"自动改约束"的路径上出现。
- **判别**：写入值首字符落在 YAML 指示符集合内 → 必须整体加双引号；`^`、精确版本、`any` 保持原样
  （加了引号虽然也能解析，但会让 pubspec 与社区写法不一致，且 `any` 加引号后语义仍是 `any`，
  没必要制造 diff 噪音）。
- **修法**：`quoteYamlConstraint()` 统一处理；所有生成约束的路径（传递依赖放宽、钉版）都过它。
- **可自动化**：是 —— `patch_ohos` P49（`>=` / `>` / `*` 加引号，`^` / 精确版本 / `any` / 空串不加）。

### P-221 【真机】legacy-sdk 的 `_ohos` 适配包 `environment.sdk <3.0.0`：Dart 3 工程里必然解析失败

- **现象**：注入 `device_info_plus_ohos 0.0.8` / `permission_handler_ohos 0.0.8` /
  `flutter_blue_plus_ohos 1.0.2` 后，`pub get` 首错变成
  `requires SDK version >=2.19.6 <3.0.0` —— 工程本身没问题，是适配包把 Dart 语言版本锁死了。
- **复现条件**：Dart 3.x（本轮 3.14.0）工程 + 任何 2022 年前后发布的 `_ohos@0.0.x` 适配包。
- **根因**：这批包在 Dart 2 时代发布，`environment.sdk` 上界写死 `<3.0.0`。
  它跟"能力面缺失"是两件事：不是接口对不上，是包管理器在解析阶段就排除。
- **判别**：读适配包 pubspec 的 `environment.sdk`，上界 `<3.0.0` 且主包确实在工程里 → 这一行必须删；
  主包不在工程里时只告警不动（孤儿适配包不替使用者做决定）。
- **修法**：`ADAPTER_SELECTION.legacySdk` 表；删行同时找同代 `_harmonyos` 顶上
  （`permission_handler` → `permission_handler_harmonyos 13.0.2`），找不到就告警说明
  "OHOS 上该主包无实现，需同代适配包或 T2/T3 降级"。删除行进 `allowedReplacements`，不算人工修改。
- **可自动化**：是 —— `patch_ohos` P44（主包 >=14 只告警但 legacy 适配包必须删）、
  P50（同代换源 + 幂等）、P51（permission_handler 换 `_harmonyos`）、P53（无主包不注入）。

### P-222 【真机】适配包要求主包前移时，主包必须整组前移（audio_session 0.1→0.2.4、just_audio 0.9→0.10.6）

- **现象**：`just_audio_harmonyos 0.0.1` + 宿主 `just_audio: ^0.9.36` / `audio_session: ^0.1.18`
  求解失败：适配包要 `audio_session ^0.2.2`，而 `just_audio 0.9.36` 硬依赖 `audio_session ^0.1.14`，
  两条线不相交。只升 `audio_session` 会被旧 `just_audio` 拽回去，只升 `just_audio` 又不够。
- **复现条件**：宿主停在适配包发布前的旧主包线，且适配包把主包依赖钉在更新一条线上。
  本例两个主包互相咬（`just_audio` ↔ `audio_session`），必须成组处理。
- **根因**：适配包按"适配时主包是什么版本"实现，pubspec 里写的依赖下界高于宿主当前主包允许的上界。
  单独降适配包不可行（没有更早的版本发过），单独改 `audio_session` 也不可行（旧 `just_audio` 不认）。
- **判别**：适配包 pubspec 的依赖下界 > 宿主主包约束允许的上界 → 前移主包，而不是降适配包；
  前移目标取该线上最新的兼容版本（`audio_session ^0.2.4` 落在 `>=0.1.24 <0.3.0` 区间内，
  `^0.10.6` 允许 `audio_session >=0.1.24 <0.3.0`）。
- **修法**：`ADAPTER_SELECTION.mainUpgrades` 表 → `audio_session ^0.2.4`、`just_audio ^0.10.6`，
  同时记录 `usage`（`AudioSession.instance / configure(...)`、`ja.AudioPlayer` 类型声明），
  升级后由编译期验证调用面没有破坏；替换写进 `allowedReplacements`，幂等。
- **可自动化**：是 —— `patch_ohos` P52（整组前移 + 幂等 + 替换登记）、P53（已在目标线不再改写）。

### P-223 【真机】record 六包版本区间交集非空但 1.6.0 编译失败：断裂在编译期，只能钉 `record_platform_interface 1.2.0`

- **现象**：`record 1.6.0` 在 `pub get` 阶段一切正常（六包约束交集 `>=1.5.0 <2.0.0` 非空），
  到 `flutter build hap` 的 Dart 编译阶段才炸，且炸在**非鸿蒙**的平台实现上：
  ```
  /storage/Users/currentUser/.pub-cache/hosted/pub.dev/record_linux-0.7.2/lib/record_linux.dart:12:7: Error:
  The non-abstract class 'RecordLinux' is missing implementations for these members:
   - RecordMethodChannelPlatformInterface.startStream
  record_linux.dart:36:16: Error: The method 'RecordLinux.hasPermission' has fewer named arguments than
  those of overridden method 'RecordMethodChannelPlatformInterface.hasPermission'.
  ```
- **复现条件**：`record 1.6.0` + `record_ohos 1.0.0`（`l1_xiaozhi`，HarmonyOS PC 7.0.0.109 / API 26）。
  `record_platform_interface` 1.6.0 改了接口，而 `record_linux 0.7.2` 等实现包没跟上；
  pub 只按版本区间求解，不检查"某个平台的实现类是否实现了全部接口成员"。
- **根因**：接口包与实现包的发版节奏不同步。区间非空 ⇒ 能解析；能解析 ≠ 能编译。
  把这类失败当成"鸿蒙适配问题"会一路修错方向（实际最先报错的是 `record_linux`）。
- **判别**：编译错误句式是 `missing implementations for these members` /
  `has fewer named arguments than those of overridden method`，且报错文件在 `<pkg>_linux` /
  `<pkg>_windows` 这类平台实现包里 → 回到 `package_config` 看 `record_platform_interface` 实际解析到
  哪个版本，把它钉回与主包同代的那条线。
- **修法**：新增 `patch_adapter_pin.mjs`（登记表只收实测过的适配包版本）：
  ① 从 `package_config` + 各包 pubspec **实时复算交集**，把"交集非空"作为证据写进输出
  （record 六包交集 `>=1.5.0 <2.0.0` 非空，正好证明"pub get 能过、断裂在编译期"）；
  ② 只写 `pubspec_overrides.yaml` 的标量钉版，`pubspec.yaml` 自带的 overrides 用
  `mergeUpstreamOverrides` 保留；③ 写 provenance；④ 未登记的适配包版本 → `refused`，
  同名键已是 `path`/`git` 块 → `kept-block`（不毁别人的覆盖）。
  钉到 `record_platform_interface: 1.2.0` 后 S1–S7 全过、真机 install/start PASS。
- **可自动化**：是 —— `patch_enum_dep` P-223 六条（建段 / 幂等 / 换版本原地替换 / 与既有 path 覆盖共存 /
  `kept-block` / 嵌套同名段不算顶层），`patch_adapter_pin` 19 条（交集复算、dry-run、apply、幂等、
  上游 overrides 保留、未登记拒绝、`kept-block`）。

### P-224 【真机】API 26 给 `MediaSource` 加了成员，`just_audio_harmonyos 0.0.1` 没实现 → ArkTS 编译中断

- **现象**：`flutter build hap` 在 ArkTS 编译阶段报 `MediaSource` 缺少接口成员
  （`enableOfflineCache` / `getID`），插件源码里
  `class MediaSource implements media.MediaSource` 只实现了 API 23 之前的成员。
- **复现条件**：HarmonyOS 7.0.0.109 / API 26 SDK + `just_audio_harmonyos 0.0.1`
  （`l1_xiaozhi`，2026-11-26）。
- **根因**：`@ohos.*.d.ts` 的 `interface` 随 API 版本追加成员（`enableOfflineCache` @since 23、
  `getID` @since 26.0.0），而已经发布的适配包是冻结产物，不可能自动跟上；
  ArkTS 的 `implements` 在**编译期**就检查成员齐全，所以是编译失败而不是运行时异常。
- **判别**：以 SDK 自己的声明为准做差集 —— 读
  `<sdk>/default/openharmony/ets/api/@ohos.multimedia.media.d.ts` 里 `interface MediaSource { ... }`
  （`enableOfflineCache` 在 4598 行、`getID` 在 4608 行），与插件源码已有成员比对；
  SDK 声明了缺口但登记表没有对应实现体时只报 `unhandled`，**绝不生成空壳实现**。
- **修法**：新增 `patch_arkts_api.mjs`：fork 到 `.flutter-ohos/forks/<pkg>`（复制时排除
  `oh_modules` / `node_modules` / `build` / `.hvigor` / `.cxx`），按 `anchor`（`setUri`）插入成员，
  写 `.arkts-api.json` marker + `pubspec_overrides.yaml` + provenance，幂等；
  只处理登记过的适配包版本（未登记 → 拒绝，不猜签名）。补齐后 S1–S7 全过。
- **可自动化**：是 —— `patch_arkts_api` 17 条（d.ts 接口块抽取含嵌套大括号、成员差集、
  登记表回退、未登记版本拒绝、幂等、fork 排除大目录、overrides 与 provenance 落点、dry-run 不落盘）。

### P-225 【真机】桌面弹出别的程序抢焦点：`dumpLayout` 只返回被遮挡的条带，功能点集体伪失败

- **现象**：同一份 features 清单，上一轮全 PASS；换一次运行 `uitest dumpLayout` 抓到的
  `ContainerModal` 高度从 1286 变成 **59**，`locateNode` 全部 miss，
  断言"找不到文本"，看上去像迁移把界面改坏了。
- **复现条件**：HarmonyOS PC 7.0.0.109，运行期间桌面弹出 RustDesk 密码框 / ToDesk / WorkBuddy
  等窗口并抢走焦点；被测 Flutter 窗口仍在运行、状态未变。
- **根因**：`uitest dumpLayout` 只吐**当前可见**的窗口树。被测窗口被压在下面时，
  读到的只是露出的一条边；`click` 的坐标也会落到别家窗口上。
  这是量具问题，不是被测应用的功能缺陷 —— 但表现为功能点失败，极易被误判。
- **判别**：dumpLayout 根节点包围盒高度骤降（1286 → 59）、或坐标落在屏幕可见区域外 →
  先置顶再抓，不要直接判 FAIL；同一个 feature 连续 miss 且上一次运行是 PASS 时优先怀疑焦点。
- **修法**：`verify_device` 新增 `raiseAbilityArgv()` / `raiseApp()`：
  每个 feature 的 `goHome` 之前、以及 `runExternalProbe` 入口，先发
  `aa start -a EntryAbility -b <bundle>` 再 `sleep 1200ms`。
  实测置顶不会重置底部 tab 选择状态，所以可以每个 feature 都做一次。
  **置顶必须验证真的生效**：`aa start` 返回 0 只说明命令被接受，桌面若同时有窗口动画
  或被系统弹窗压住，窗口仍在条带状态。`raiseApp()` 置顶后重新 `dumpLayout`，
  用 `occlusionVerdict()` 比较"被测窗口高度 / 其他应用窗口最大高度"，低于 0.5 就再发一次，
  最多 3 次。参照系只取**非桌面应用窗口**（排除 `com.ohos.sceneboard` 与空 bundleName），
  否则桌面根节点 1920px 会把正常窗口 1286px 判成遮挡。
  V7 白屏检查同样先抓树；**没命中被测窗口或被判遮挡就 `aa start` 后重抓，最多 3 轮**，
  只对"量具没在最前面"重试，XComponent 缺失仍按白屏判红。三次置顶后仍被压住
  （典型是系统模态框）只能人工最小化遮挡窗口后复跑，报告里会保留每轮高度判定。
- **可自动化**：是 —— `verify_device` S30（按 bundle 生成置顶 argv、支持自定义 ability、
  空 bundle 返回 `null` 不发命令）、S32（条带 59/1622 判遮挡、正常 1286/1622 放行、
  只有自己一个窗口时不误判、窗口不在树里判遮挡）、S33（V7 只在未命中/遮挡且未到
  第 3 轮时重抓；可见树与末轮不重试，防止白等与无限重抓）。

### P-226 【真机】适配包的主包只是**传递依赖**：只按 pubspec 行判"主包在不在"，会把 legacy 适配包当孤儿注入 → 求解失败

- **现象**：`l2_wonderous` 首次流水线在 S1（`flutter pub get`）失败，
  `version solving failed` 的原文只点名 `connectivity_plus_ohos 0.0.3`：
  它要求 `environment.sdk >=2.19.6 <3.0.0`（Dart 3.14 直接拒绝），
  接口又是 `connectivity_plus_platform_interface ^1.2.4`，与主包 6.x/7.x 的 `^2.x` 不相交。
- **复现条件**：工程 `pubspec.yaml` 里**没有** `connectivity_plus` 行，但
  `internet_connection_checker 3.0.1` 以 `connectivity_plus ^6.1.1` 把它带进解析图；
  triage 把 `connectivity_plus` 判成 T0 并给出 `patch-main-pubspec: connectivity_plus_ohos 0.0.3`。
- **根因**：`applyAdapterSelection()` 的 `hasMain()` 只用正则查 pubspec 文本行。
  主包是传递依赖时这里判"主包不在工程里"，于是走"孤儿适配包保留"分支（P-199 / P40 的既有约束），
  适配包被留下/注入，把首错伪装成"上游不可解"。
- **判别**：`flutter pub get` 失败文本里出现 `*_ohos` 适配包名，而 `pubspec.yaml` 里没有对应主包行；
  `triages.json` 中该主包 `type=T0` 且 `actions[].dependency` 是 `*_ohos`。
- **修法**：适配规则加 `mainMayBeTransitive: true`，`hasMain()` 同时查
  **已解析包集合**（`triage.packages[].package`）；`collectT0PubspecDeps()` 直接跳过
  legacy-sdk 适配包（不注入再删），跳过动作写进 `versionWarnings`
  （静默跳过与"忘了注入"下游无法区分）。
- **实测**：修复后同一命令 `--only patch,adapters,enum-dep,arkts-api,adapter-pin,platform-gate,platform-os-alias,desktop-window,build`
  退出码 0，build 8/8 pass、`gateOpen=true`、`signedArtifacts=1`，注入清单里不再有 `connectivity_plus_ohos`。
- **可自动化**：是 —— `patch_ohos --self-test` P54（不注入 + 已存在的行在主包为传递依赖时删除）、
  P55（负向：拿不到已解析包集合时仍按孤儿保留并告警，不许被顺带删）。

### P-227 【真机】`hdc install -r` 保留应用 data：首启 onboarding 断言第二次跑必红

- **现象**：`l2_wonderous` 的 F01/F02 断言"冷启动进入 onboarding 第 1 页 / 点 3 次 Next 进首页"。
  首次运行 PASS；重装（`hdc install -r`）后再跑，`穿越过去之旅` / `页 3 之 1.` 一条都读不到，
  F01/F02 直接 FAIL —— 但应用功能没坏，只是 onboarding 已完成并落盘。
- **复现条件**：同一台设备、同一份 HAP，先完整走一遍 onboarding，再执行
  `hdc install -r entry-default-signed.hap` 后启动。
- **根因**：`install -r` 是覆盖安装，只替换程序文件，不删 `/data/app/el2/.../base/<bundle>`；
  首启态（引导页、未登录）属于**可变的设备状态**，而验收包把它当成了固定前置。
  功能清单若不能声明"从干净状态开始"，同一份清单两次运行结论不同，就不叫可复现。
- **判别**：清单含首启类断言，且首跑 PASS / 重跑 FAIL，两次 `dumpLayout` 的页面文本不同；
  `bm dump -n <bundle>` 能读到该 bundle 的 data 目录已存在。
- **修法**：`feature-manifest@1` 增加顶层 `clearAppData: true`；
  `verify_device.mjs` 在冷启动前 `aa force-stop` + `bm clean -n <bundle> -d`，
  结果记 **V3b**（critical：声明了但清理失败 → 后面的首启结论不可信，必须红）。
  只认严格布尔 `true`：写成 `"yes"` / `1` 说明作者以为清了实际没清，必须不生效。
- **实测**：`hdc shell bm clean -n com.gskinner.flutter.wonders -d` →
  `clean bundle data files successfully.`；随后 `aa start` 的 `dumpLayout` 回到
  `Wonderous` / `穿越过去之旅` / `页 3 之 1.` / `Next`（窗口 586，32 节点）。
- **可自动化**：是 —— `verify_device --self-test` S31（严格 true + 有 bundle 才生成
  `['shell','bm','clean','-n',<bundle>,'-d']`；未声明 / 字符串 / 数字 / 空 bundle 全部 false）。

### P-228 【真机】pubspec 用 4 空格缩进时，固定 2 空格注入依赖会制造 YAML 映射错误

- **现象**：`l2_v2ex` 完成 patch 后，`flutter pub get` 立即失败，`flutter --version` 也抛
  `Error on line 38, column 12: Mapping values are not allowed here`，指向 `flutter:` 一行；
  构建 S1 直接红，后续所有阶段都被跳过。
- **复现条件**：工程 `pubspec.yaml` 的 `dependencies:` 子项用 **4 空格**缩进
  （`dependencies:\n    flutter:`），且 triage 产出需要注入 T0 ohos 依赖（l2_v2ex 有 6 个）。
- **根因**：`ensurePubspecDependency()` 固定按 2 空格插入新行，而原有子项是 4 空格。
  YAML 把 4 空格的 `flutter:` 解析成上一条 `path_provider_ohos: 2.2.1` 标量的嵌套映射，
  于是报 "Mapping values are not allowed here"。同一函数的存在性正则写成 `^\s{2}<name>`，
  **也只能匹配恰好 2 空格**，4 空格工程重跑时会重复插入同名依赖。
- **判别**：`nl -ba pubspec.yaml` 看到注入行是 2 空格、原依赖是 4 空格；
  `flutter pub get` 报错行号正好是注入块之后的第一个原有子项。
- **修法**：`patch_ohos.mjs` 新增 `detectBlockChildIndent()`：取段内第一个非空非注释子项的缩进，
  `dependencies` 与 `dependency_overrides` 都按该缩进插入；存在性检查改 `^\s+<name>\s*:`。
  不修改原文件其余行，保持用户风格。
- **实测**：还原 `l2_v2ex` 的 pubspec 后重跑 patch，新依赖以 4 空格插入；
  `flutter pub get` 通过，S1 不再失败。
- **可自动化**：是 —— `patch_ohos --self-test` P24b（4 空格工程注入沿用 4 空格且二次调用幂等）、
  P24c（`dependency_overrides` 同样跟随缩进，负向断言不得写 2 空格）。

### P-229 【真机】`share_plus_ohos 1.0.0` 与 `share_plus <13` 代次不兼容：升主包代价大于收益，移除适配包

- **现象**：`l2_v2ex` 注入 T0 适配包后，构建 S1（`flutter pub get`）直接失败，
  原文 `Because share_plus >=11.1.0 <13.0.0 depends on share_plus_platform_interface ^6.1.0
  and every version of share_plus_ohos depends on share_plus_platform_interface ^7.0.0 ... version solving failed`。
- **复现条件**：工程 `share_plus: ^12.0.1`，triage 判定 `share_plus` 需注入 `share_plus_ohos: 1.0.0`。
- **根因**：适配包 1.0.0 依赖 `share_plus_platform_interface ^7.0.0`，该接口代次只有
  `share_plus >=13` 才使用；而 `share_plus 13` 强依赖 `win32 ^6`，会连锁逼升
  `device_info_plus`（<11 要 `win32 <6`）、`package_info_plus`（<10 要 `win32 <6`）等整族 plus 插件。
  这不是"升一个包"，是"升一族插件"，代价远超收益。
- **判别**：`pub get` 报 `share_plus_platform_interface ^6.1.0` 与 `^7.0.0` 无交集；
  `share_plus_ohos` 的 pubspec 里 `share_plus_platform_interface: ^7.0.0`。
- **修法**：`patch_ohos.mjs` 新增 `ADAPTER_SELECTION.incompatibleGeneration`：
  主包约束**不放行** `compatibleMainFrom` 时移除适配包并告警（保留主包原版本），
  放行则保留适配包。移除前必须确认宿主 Dart 没有直接调用该插件
  （`l2_v2ex` 用 `grep -rnE` 核实无 `share_plus` 调用），否则应改走人工决策。
- **实测**：移除 `share_plus_ohos`、保留 `share_plus ^12.0.1` 后 `pub get` 通过；
  构建推进到 Dart kernel 编译（后续首错是另一个包，与本条无关）。
- **可自动化**：是 —— `patch_ohos --self-test` P56（主包 ^12 移除、^13 保留、4 空格缩进可读）。

### P-230 【真机】OHOS 版 Flutter 3.50 移除了 `ExtendSelectionByPageIntent`，`extended_text_field 16.x` 必须前移

- **现象**：S4 报
  `extended_text_field-16.0.2/lib/src/official/widgets/editable_text.dart:4894:31: Error: Type 'ExtendSelectionByPageIntent' not found`，
  应用代码一行未改。
- **复现条件**：工程依赖 `extended_text_field: ^16.0.2`，用 OHOS 分叉 Flutter 3.50.0+ohos-1.3.2 / Dart 3.14.0 构建。
- **根因**：16.x 把官方 `editable_text.dart` vendor 进包内，引用了 Flutter 3.44 已移除的
  `ExtendSelectionByPageIntent`；17.0.0 的 changelog 正是 "Migrate to Flutter 3.44.0"，改用新 API 且不改对外接口。
  这是**工具链耦合**，与鸿蒙适配无关，但 OHOS 分叉的 Flutter 版本会把它变成编译错误。
- **判别**：报错指向 pub-cache 里的 `extended_text_field-<ver>/lib/src/official/...`；
  包的 changelog 有 "Flutter 3.44" 迁移记录。
- **修法**：`patch_ohos.mjs` 新增 `TOOLCHAIN_DEP_BUMPS` 注册表，用"约束是否放行 17.0.0"做闸门：
  `^16.x` → 改 `^17.0.0`；已放行 17 不动；`^15.x` 不动（老工具链不该被牵连）。
  前移后该包会命中 `TargetPlatform.ohos` 穷尽 switch，由 `patch_enum_dep` fork 承接（P-232）。
- **实测**：升 17.0.0 后 `ExtendSelectionByPageIntent` 报错消失，转为 3 处
  `TargetPlatform` 穷尽 switch（`text_field.dart:215/356`、`editable.dart:1789`）。
- **可自动化**：是 —— `patch_ohos --self-test` P57（^16→^17、^15 不动、已 17 不动）。

### P-231 【真机】`ohos/` 存在 ≠ 骨架完整：残缺骨架被 skip 到阶段 4 才炸 `00304004`

- **现象**：`l2_v2ex` 阶段 2′ 报告 `scaffold: skip（ohos/ 已存在）`、`ok: true`；
  阶段 4 构建 S4 报
  `hvigor ERROR: 00304004 Not Found ... Hvigor config file <工程>/ohos/hvigor/hvigor-config.json5 does not exist`。
- **复现条件**：工程 `ohos/` 由早期降级模板（内置最小集）生成，缺
  `hvigor/hvigor-config.json5`、`hvigorconfig.ts`、`entry/src/main/resources/base/element/string.json`、
  `color.json`、`media/icon.png`；之后重跑流水线。
- **根因**：两层叠加：① `hasOhosSkeleton()` 的必需清单只有 8 个基础文件，漏了 hvigor 自己的配置；
  ② 主流程 `if (ohosExists && !force) → skip`，从不复核完整性，残缺目录永远修不好。
  另外降级模板本身就不是"能构建的最小集"，还注释成"图标缺失只是告警"——实测是编译期错误。
- **判别**：`ls ohos/hvigor` 为空；`module.json5` 引用了 `$string:`/`$media:`/`$color:` 但对应资源文件不存在；
  构建首错是 hvigor 资源/配置类的 `00304004`，而不是 Dart 编译错。
- **修法**：
  1. `inspectOhosSkeleton()` 返回 `{ ok, missing }`，必需清单补 `hvigorconfig.ts`、
     `hvigor/hvigor-config.json5`，资源类文件按 `module.json5`/`AppScope/app.json5` 的**实际引用**条件化要求
     （不引用就不要求，避免误判用户自定义布局）；
  2. `ohos/ 已存在` 改为"先复核再决定"：残缺则 `action: repair` 并走 `flutter create` 补齐；
     `flutter create` 退出码 0 也要复核骨架，未补齐则降级模板兜底；
  3. 降级模板补齐 hvigor 配置、entry 资源与占位图标（1×1 PNG，确定性字节），写完**回读复核**并如实报告。
- **实测**：修复后在干净树上重跑，`ohos/hvigor/hvigor-config.json5` 与 `hvigorconfig.ts` 由 `flutter create` 生成，
  构建不再报 `00304004`。
- **可自动化**：是 —— `patch_ohos --self-test` P59（内置模板落盘后复核通过；删 hvigor 配置 / entry 资源必须判残缺）、
  P60（负向：`module.json5` 不引用资源时不得误判残缺）。

### P-232 【真机】版本闸门读的是上一次 `pub get` 的快照：约束前移后 fork 被跳过

- **现象**：`patch_enum_dep --apply` 报告"未发现登记表中的枚举受害者"，于是不 fork；
  但构建 S4 报 `extended_text_field-17.0.0/lib/src/extended/widgets/text_field.dart:215` 等 3 处
  `TargetPlatform.ohos` 穷尽 switch。
- **复现条件**：同一轮流水线里，`patch_ohos` 刚把 `extended_text_field` 从 `^16.0.2` 前移到 `^17.0.0`，
  紧接着跑 `patch_enum_dep`（此时 `.dart_tool/package_config.json` 仍指向 16.0.2）。
- **根因**：`patch_enum_dep` 用 `package_config.json` 的**已解析版本**判 `version >= brokenFrom`；
  16.0.2 < 17.0.0 → 判"不是受害者"。真实解析要到构建 S1 的 `pub get` 才更新，晚于本算子。
- **判别**：pubspec 约束已放行 brokenFrom（如 `^17.0.0`），但 `package_config.json` 里仍是旧版本；
  `patch_enum_dep` 报告 0 个受害者，同时构建报目标版本目录下的 `TargetPlatform` 错误。
- **修法**：新增纯函数 `findStaleWatched()`（约束放行 brokenFrom 而解析落后 → 判"解析落后"）与
  `resolveStaleOnce()`：`--apply` 时先补一次 `flutter pub get` 再判受害者，plan 模式只报告不落盘；
  顺带让"全新工程没有 `package_config.json`"也能自愈（先解析再判）。
- **实测**：修复后 `--apply` 输出 `依赖解析：flutter pub get ... → extended_text_field 16.0.2 → 17.0.0`，
  并对 17.0.0 fork 出 9 个文件、补 43 处 `case TargetPlatform.ohos:`（另有 1 处 `||` 条件）后构建越过该错。
- **可自动化**：是 —— `patch_enum_dep --self-test` 三条（约束 ^17 + 解析 16.0.2 判落后；`^16.0.2` 不判；已 17.0.0 不判）。

### P-233 【真机】provenance 的 `allowedAdds` 按固定 2 空格登记：4 空格工程把自己的写入判成人工修复

- **现象**：`l2_v2ex` 全量流水线只有 `eval` 失败，`manualEdits=1`，唯一 `manualFiles` 是 `pubspec.yaml`；
  但该文件的 diff 全部由 `patch_ohos` 写入（5 条 T0 依赖 + `extended_text_field ^16.0.2→^17.0.0`），
  `.flutter-ohos/provenance.json` 也有 `patch_ohos/t0-ohos-deps` 与 `patch_ohos/dependency-fixes` 两条记录。
- **复现条件**：工程 pubspec 使用 4 空格缩进（`dependencies:\n    flutter:`），`patch_ohos` 注入/确认依赖后，
  用 `eval_report` 按 `allowedAdds` 逐行核对 diff。
- **根因**：登记端按固定 2 空格拼 `  pkg: version`，写盘端 `ensurePubspecDependency` 已改为跟随原文件缩进
  （4 空格）。回读时新增行是 `    pkg: version`、白名单是 `  pkg: version`，只有缩进不同却对不上，
  于是工具自己的写入被判成未归因 → 人工修复 +1。
- **判别**：`git diff --unified=0 -- pubspec.yaml` 的新增行与 `provenance.allowedAdds` 逐行比较，
  内容相同、仅前导空格不同；`manualFiles` 只有 pubspec.yaml，且每行都能在 provenance 的 `by/reason` 找到对应动作。
- **修法**：
  1. `ensurePubspecDependency` / `ensureDependencyOverride` 返回实际写入行 `line`（含原文件缩进），
     `ensureAdapter`、preferred 同代换源、win32 override 一律登记 `r.line`；
  2. 重跑时适配包已就位也要登记**实际声明行**（不能只在"本次插入"时登记）；
  3. T0 归因在写盘完成后用 `findDependencyDeclarationLine()` 回读最终文本，按真实行登记；
     被 dependency-fixes 后续移除的依赖不进入白名单，其删除由 `allowedReplacements` 覆盖。
- **实测**：修后重跑 `patch_ohos --write` + `eval_report`，`manualEdits` 从 1 降为 0
  （`totalChanged=108 / attributedToAgent=108 / manualFiles=[]`）。
- **可自动化**：是 —— `patch_ohos --self-test` P24b（4 空格插入行）、P61（allowedAdds 等于实际行）、
  P62（回读缺失依赖返回 null）、P63（重跑时已就位仍登记实际行）。

### P-234 【真机】求解冲突点名自己注入的 `*_ohos` 包：撤注入重解，不要降级上游也不要直接判红

- **现象**：`l3_proxypin` 全量流水线在 S1（`flutter pub get`）失败，`Gate4(build)` 关闭，13 个阶段里
  只有 `build` 红。`build.json` 的 S1 detail 已经把原文贴出来：
  `Because no versions of flutter_js match >0.8.7 <0.9.0 and flutter_js 0.8.7 depends on http ^1.0.0,
  flutter_js ^0.8.7 requires http ^1.0.0. And because every version of flutter_js_ohos depends on http ^0.13.4,
  flutter_js ^0.8.7 is incompatible with flutter_js_ohos. So, because proxypin depends on both
  flutter_js_ohos 0.6.8 and flutter_js ^0.8.7, version solving failed.`
- **复现条件**：上游主包（`flutter_js ^0.8.7`）要求 `http ^1.0.0`，而 pub 上**每个** `flutter_js_ohos`
  都要求 `http ^0.13.4`；阶段 2′ 按 T0/T1 规则把 `flutter_js_ohos` 注入 `dependencies` 后，
  `flutter pub get` 的求解区间不相交。注意这类冲突**不是**"适配包落后一两个大版本"那种可以用
  `dependency_overrides` 折中的情况 —— 传导依赖的约束是硬区间，没有第三个版本可选。
- **根因**：P-199 把"注入包引起的求解冲突"处理成**只归因、不动作**，理由是"选哪一侧由人决定"。
  但这条理由只覆盖"主包 vs 适配包之间挑一个版本"，没有覆盖"适配包里根本没有可解版本"。
  后者若不撤注入，只剩两条错路：① 降级上游主包（违反基准集 G2/「不许为评测改上游依赖」）；
  ② 让 S1 永远红，把"依赖区间不相交"记成"工具编译不了这个工程"。
- **判别**：`attributeSolverConflict()` 命中（求解原文点名 `injected` 清单里的包）
  **且**该包在 pub 上的所有版本与主包约束都不相交 —— 实测形态是 pub 输出里出现
  `every version of <pkg> depends on <dep> ^x` 与主包 `depends on <dep> ^y` 并列。
- **修法**：在 S1 失败路径上**循环**跑 `planAdapterDrop()`：命中注入包且本轮没撤过 → 用
  `removeDependency()` 把该包从 `dependencies` / `dependency_overrides` 删掉（只删我们自己写的那几行，
  上游 pubspec 一个字节不动），重新 `pub get`；最多撤 3 次。撤掉的记录（包名、轮次、pub 原文、
  pubspec 行号）写进 `build.json` 的 `adapterDrops`，`gate.reason` 同步点明
  "这些插件在 ohos 上按无实现降级，构建可过但对应能力不成立"。
  撤注入**不是**"替人改版本"：工程回到上游原状，G3（上游不含 ohos/）依然成立。
- **实测（中间证据，build-only）**（`benchmarks/results/bench-20261126-l3_proxypin-r5/l3_proxypin/build.json`）：
  `l3_proxypin` 第 1 轮撤掉 `flutter_js_ohos`（pubspec.yaml 第 15 行）后**暴露第二个同类冲突** ——
  `file_picker_ohos 1.0.1` 与 `device_info_plus ^13.3.0`（要求 `win32 ^6.0.1`）区间不相交；第 2 轮撤掉
  `file_picker_ohos`（第 13 行）后 S1 `exit=0`（6.1s），S1–S7 全绿、产物签名 1 个。
- **实测（最终验收）**（`benchmarks/results/bench-20261126-l3_proxypin-git-r4/`）：同一条撤注入逻辑在
  Git 依赖工程上复现 2 轮后，`stagesRun=15`、`failed=[]`、`missingStages=[]`、`buildGate=true`、
  `deviceGate=true`、`featureCompleteness=100%（6/6）`、`manualEdits=0`、`accept=true`，
  单测 V10 `PASS 6 / FAIL 0`；`build.gate.reason` 明确记录这两个包按无实现降级。
  这正是"上限 3 轮"的由来：一次撤注入会解除一层约束、暴露出下一层，单轮只撤一个包而不做循环就仍会红。
  `build.mjs --self-test` B33–B36 覆盖"命中即撤 / 已撤不重撤 / 未点名不撤 / 只删两段不误删邻居"。
- **可自动化**：是 —— `planAdapterDrop()` + `removeDependency()` 两个纯函数，
  `build.mjs --self-test` B33（命中）、B34（两条负向）、B35（删除范围）、B36（不动 dev_dependencies/flutter 段）。

### P-235 【真机】阶段 2 生态检索串行打 pub.dev：120 次探测撞 240s 超时，改用镜像源 + 有界并发

- **现象**：`l3_proxypin` 全量流水线 `bench-20261126-l3_proxypin-git-r3` 在 `triage` 阶段失败：
  `status=fail`、`rc=null`、`seconds=240`、`stdoutBytes=0`，`missingArtifacts=[triage.json]`。
  13 个阶段里 `triage` 之后全部 `skipped: 前序阶段 triage 失败`，账本退化成"没跑到分型"，
  看日志看不到任何判定结论 —— 归因方向会被误引到"插件判型代码坏了"。
- **复现条件**：工程有 30 个声明 `android`/`ios` 的插件（`l3_proxypin` 实测 30 个），
  `triage_plugins.mjs` 对每个插件顺序探测 4 个候选名（`fluttertpc_*` / `*_ohos` / `*_ohos_plugin` / `*_harmonyos`），
  共 120 次 `curl https://pub.dev/api/packages/<name>`。本机实测 pub.dev 单次 **2.832s**，
  120 次 ≈ 340s > `run_pipeline` 给 triage 的 240s。
- **根因**：候选探测是**串行 for 循环**，且检索源硬编码 `https://pub.dev` ——
  用户即使已经设了 `PUB_HOSTED_URL` 镜像（pub get 走镜像），生态检索仍然走直连，
  形成"包装得上、分型却超时"的半连通状态。4 个候选名之间没有依赖，串行本身就是浪费。
- **判别**：`pipeline.json` 里 triage 阶段 `seconds` 顶到 `timeoutMs` 且 `stdoutBytes=0`；
  单独跑 `triage_plugins.mjs --graph ...` 能观察到大量 `curl ... /api/packages/` 进程逐个出现。
- **修法**：① `resolvePubApiBase()` 复用 `PUB_HOSTED_URL`（`FOH_PUB_API_BASE` 可显式覆盖，
  末尾斜杠归一，空值回落 `https://pub.dev`）；② `mapLimit()` 对 4 个候选名做有界并发
  （缺省 8，`FOH_PUB_PROBE_CONCURRENCY` 可调，上限 16），结果按输入顺序回填保证 `triage.json` 可复现；
  ③ 检索源与并发度写进每条 `ecosystem.pubApiBase` / `probeConcurrency`，验收可复核。
- **实测**（2026-11-26 / HarmonyOS 7 API 26 / 同一 `/api/packages/device_info_plus`）：
  pub.dev **2.832s** vs `pub.flutter-io.cn` **0.162s**（约 17 倍）；
  修复后单包 `detectEcosystem('file_picker')` 端到端 **494ms**（含 200 后取 pubspec 详情）；
  `bench-20261126-l3_proxypin-git-r3` 之后同一工程重跑 `triage` 正常产出 `triage.json`
  （162 个包，`unresolved=0`，Gate2 打开）。
- **可自动化**：是 —— `triage_plugins.mjs --self-test` 新增 HIT 组 5 条：默认源回落、
  `PUB_HOSTED_URL` 生效且去尾斜杠、显式覆盖优先、显式空串不得覆盖成空 base（负向）、
  并发度缺省 8 / 合法值生效 / 99 截断为 16 / `0` 回落 8（负向：不得变串行）。

### P-236 【真机】`enum-dep` 的「或模式」把枚举当 bool：`x == TargetPlatform.android ||` 被写成 `x == TargetPlatform.ohos || TargetPlatform.android`

- **现象**：`l3_smoothapp` 全量流水线 `enum-dep` 报 `ok=true`（插入 1 处），`build` 却在 kernel_snapshot 阶段红：
  `lib/helpers/camera_helper.dart:47:70: Error: A value of type 'TargetPlatform' can't be assigned to a variable of type 'bool'. - ... defaultTargetPlatform == TargetPlatform.ohos || TargetPlatform.android || ^`
  报错像"上游代码写错"，实际是**工具改错的**：`git diff` 显示那一行是算子写的。
- **复现条件**：工程 lib/ 或 fork 里存在布尔比较式 `x == TargetPlatform.android ||`（后接另一条 `==` 比较，
  如 `defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.iOS`），
  且用 `--include-project`（或 fork 命中）让「或模式」规则跑起来。
- **根因**：或模式（B）的锚点只有 `TargetPlatform.android ||` 这一段，看不到左侧被比较的表达式，
  于是机械地前置 `TargetPlatform.ohos ||`，产出 `x == TargetPlatform.ohos || TargetPlatform.android`——
  `||` 右边是一个**枚举值**而不是 `bool`。同一段文本在 switch case 的模式语境里是合法的
  （`case TargetPlatform.ohos || TargetPlatform.android || TargetPlatform.fuchsia:`），
  自检当时只用模式语境做样例，所以 19 条断言全绿也没拦住。
- **判别**：`grep -nE '==[ \t]*TargetPlatform\.ohos[ \t]*\|\|[ \t]*TargetPlatform\.android' <lib>` 有命中，
  且 `parse_errors` 报 `A value of type 'TargetPlatform' can't be assigned to a variable of type 'bool'`。
- **修法**：新增规则 D 处理布尔比较，把**整条比较式**前插：
  `x == TargetPlatform.ohos || x == TargetPlatform.android ||`；
  规则 B 收紧为"紧邻前文是 `==` / `!=` 一律让给 D"。`!=` 直接跳过——`x != TargetPlatform.android`
  对 ohos 本来成立，不需要改。同时 D 带**历史坏形态自愈**：命中 `x == TargetPlatform.ohos || TargetPlatform.android`
  就补成两条完整比较，已存在的坏工程重跑即修好。
- **判据修正（同一轮）**：落盘判断原来只累加 `case+or+expr` 三个计数器，而"纯修复"只体现在
  `comparisonRepaired` 上，于是修好的算子在坏文件上跑出 `filesChanged=[]`——文件没变、build 照红。
  现统一走 `totalOf()`（含 `comparisonInserted` / `comparisonRepaired`），跳过计数不计入。
- **实测**：`patch_enum_dep --self-test` 48/48；`l3_smoothapp` 的 `lib/helpers/camera_helper.dart`
  由坏形态自愈为 `defaultTargetPlatform == TargetPlatform.ohos || defaultTargetPlatform == TargetPlatform.android`，
  随后 S4 kernel_snapshot 通过（同一工程同一运行时）。
- **可自动化**：是 —— 自检锁 6 条：整条比较式前插、比较语境下 `orInserted` 必须 0、
  二次跑逐字节不变、历史坏形态自愈、`!=` 不动、`=>` 分支归 C 不被 D 误抓、调用链左操作数
  （`MediaQuery.of(c).platform`）+ `totalOf` 把修复计入写盘、工程 lib/ 纯修复必须落盘。

### P-237 【真机】OHOS 的 `Abi` 多出 `ohosArm64`：写死 `@AbiSpecificIntegerMapping` 的 FFI 包在 AOT 阶段 exit 254

- **现象**（`l3_smoothapp`，HarmonyOS 7 / API 26 / Dart 3.14，`bench-20261126-l3_smoothapp-build5`）：
  `flutter build hap --release` 在 AOT 阶段失败，hvigor 只回显
  `Error Code: 00308018`，紧跟一行 `Dart snapshot generator failed with exit code 254`。
  按这两行排查 hvigor / 签名 / SDK 版本全是死路 —— 它们都是包装层。
- **复现条件**：依赖树里有任意包对 `dart:ffi` 的 `AbiSpecificInteger` 写了**全量**映射表
  （`@AbiSpecificIntegerMapping({Abi.androidArm: ..., Abi.iosArm64: ..., Abi.linuxArm64: ...})`）。
  本轮实测 `jni 1.2.1` 的 `lib/_internal.dart` 就是这种写法；它由 `sentry_flutter 10.4.0`
  间接引入，OHOS 上根本不用 JNI，但常量表照样进 AOT。
- **根因**：OHOS 的 Flutter fork 给 `dart:ffi` 的 `Abi` 枚举加了 `Abi.ohosArm64`。
  `@AbiSpecificIntegerMapping` 是**编译期常量表**，缺一个枚举键就是编译错误；
  真正的错误行只在 `flutter assemble` 的 stdout 里：
  `Error: error: AbiSpecificInteger 'Int32' is missing mapping for 'ohos_arm64'.`
- **判别**：`grep -n "missing mapping for 'ohos_" .flutter-ohos/build.json` 有命中即此坑；
  只看到 254/00308018 而没有该行时，不要猜，先在 S4 evidence 里找第一条 `Error:`。
- **修法**：`node scripts/patch_abi_mapping.mjs --project <工程> --class <类名> --apply --error "<原始报错>"`。
  算子按类名反查声明包 → fork 到 `.flutter-ohos/forks/<pkg>/` → 在映射表里补
  `Abi.ohosArm64: <与 64 位 ARM 锚点相同的值>` → 写 path 覆盖（保留已有 overrides）。
  值必须取 `linuxArm64`（32 位 `Int32`）或 `androidArm64`，**不许**取 `macosArm64`
  （该包把它特意写成 `Int64()`，改的是语义不是补映射）；两个锚点都没有时算子拒绝动手。
- **实测**：`l3_smoothapp` 补 `jni` 的 `Int32` 后 `flutter pub get` 通过，单独跑
  `flutter assemble ... ohos_aot_bundle_release_ohos-arm64` **exit 0**；随后
  `bench-20261126-l3_smoothapp-build6` 的 build 阶段 8/8 全过、产出 signed hap。
- **可自动化**：是 —— `patch_abi_mapping.mjs --self-test` 6/6（含"无 32 位 ARM 锚点必须拒绝"的负向）；
  `parse_errors.mjs` 新增 `aot-abi-missing-ohos` 与 `aot-snapshot-exit-254` 两条指纹，
  P20 断言"只有 254 / 别的架构 / exit 255 不得误判"。

### P-238 【真机】`lib/main.dart` 只是入口选择器：不传 `-t` 装上就秒退

- **现象**（`l3_smoothapp` 首次装机）：hap 构建成功、安装成功，`aa start` 后进程瞬间退出，
  hilog 只有一行 `The app must not be started using the main.dart file`。
- **复现条件**：工程的 `lib/main.dart` 不是真入口，而是按平台分流的壳，例如
  `if (Platform.isAndroid) { SystemNavigator.pop(); } else { exit(2); }`。
  `smooth_app` 的真入口是 `lib/entrypoints/dev/main_dev.dart`（dev 入口用官方 MockedScanner）。
- **根因**：`flutter build hap` 默认 `-t lib/main.dart`；`build.mjs` 早期没有透传入口参数，
  于是"编译通过"和"应用能跑"之间断了 —— 构建产物本身是对的，只是压根没进业务代码。
- **判别**：hilog 有上述原文；或 `hdc shell bm dump -n <bundle>` 正常、`pidof` 为空。
- **修法**：`run_pipeline.mjs --dart-entrypoint lib/entrypoints/dev/main_dev.dart`，
  透传给 `build.mjs` 的 `-t`；相对路径按工程根解析（与 flutter 语义一致），
  入口文件不存在时输出候选入口而不是静默回落 main.dart。`pipeline.json.env.dartEntrypoint`
  记录实际值，验收可复核。
- **实测**：`bench-20261126-l3_smoothapp-build5` 的 `build.json` 记录
  `dartEntrypoint=.../lib/entrypoints/dev/main_dev.dart`；build6 冷启后进程存活（V5 pass），
  控件树出现 Flutter `XComponent`（V7 pass）。
- **可自动化**：是 —— `build.mjs --self-test` B37/B38 锁"带入口必须出现 `-t <路径>`"与
  "不带入口不得凭空加 `-t`"，`hapBuildArgs()` 为纯函数。

### P-239 【真机】`rive_native` 在 OHOS 没有渲染上下文：构建通过、进程存活、窗口全白

- **现象**（`l3_smoothapp` / `rive 0.14.11` → `rive_native 0.1.11`）：
  build 8/8 全过、安装成功、进程存活，但窗口内容是纯白（未移除的原生 splash）；
  hilog 依次出现 `MethodChannel# --> method not implemented` 与
  `Error: MissingPluginException(No implementation found for method getRenderContext on channel rive_native)`，
  之后 Dart 侧再无任何日志。
- **复现条件**：依赖链里有 `rive >= 0.14`（走 `rive_native`），且首屏会构建 Rive 控件。
  `rive_native` 的 `initialize()` 通过 `MethodChannel('rive_native')` 取平台侧创建的
  render context 指针；没有 OHOS 实现时抛异常，`flutter_native_splash` 的 `remove()`
  永远走不到，于是停在白屏。
- **根因**：`rive_native` 是"FFI + 平台插件"双层结构：Dart 侧算渲染，**平台侧必须给出
  一个 bind 到当前 GPU/纹理注册器的 render context**，并且要带 `librive.so` 的 OHOS 产物。
  包内只提供 android/ios/macos/windows/linux 的平台实现与预编译库，OHOS 两者都没有。
- **判别**：V6 命中 `MissingPluginException ... getRenderContext ... rive_native`；
  同时 V5 进程存活、V7 控件树只有 `XComponent`、V8 截图全白 —— 三者同时成立就是本坑，
  不是"Flutter 没挂载"也不是"签名问题"。
- **修法**：没有"改一行 Dart"的合法修法（改业务代码绕开 Rive 属于语义绕过，不做）。
  要么给 `rive_native` 做 OHOS 渲染后端（native 库 + 纹理注册器 + ArkTS 侧方法通道），
  要么把工程标为 **build-only / functional-blocked**，不判 accept。本轮结论：`l3_smoothapp`
  构建可交付、功能未通过，不进已验收列表。
- **实测**：`bench-20261126-l3_smoothapp-build6` 的 `verification-report.json`：
  V1/V3/V4/V5/V5b/V7/V8 pass，V6 fail（命中 rive_native），gate 关闭、`accept=false`。
- **可自动化**：部分 —— V6 的致命模式已能自动拦住；"哪些包需要平台渲染后端"还没有
  前置判据，本轮不写死名单，避免把未实测的猜测塞进 triage。

### P-240 【自检/审计】工程在 monorepo 子包里时 `manualEdits` 永远算不出来：可审计的项目被当成"非 git 仓库"

- **现象**：`l3_smoothapp` 全阶段跑完后 `eval-report.json` 的
  `metrics.manualEdits = {count: null, tracked: false}`，报告结论带
  「人工修复数无法计算（非 git 仓库）—— 不判通过」。但工程目录
  `benchmarks/_cache/l3_smoothapp/packages/smooth_app` 明明在一个正常的 git 仓库里，
  该子树有 1937 个已跟踪文件；数字缺失导致该项目的 manualEdits 无法进基准分子的分母。
- **复现条件**：工程目录是上游 monorepo 的一个子包（仓库根在上一级），
  `git -C <工程> rev-parse --show-toplevel` 返回的是**仓库根**而不是工程目录。
- **根因**：判定只写了「toplevel 必须等于工程目录」（`isOwnRepo`），把"子包"和
  "被外层 gitignore 的目录"混成同一种情况一律判 null。前者完全可审计，
  只是必须把每条 git 命令限定在子树内（`-- .`）并把 porcelain 的
  **仓库根相对路径**剥回工程相对路径。误判方向是保守的（判 null 不判 0），
  但代价是"能测的项目永远缺数字"，验收分母补不满。
- **判别**：`git -C <工程> rev-parse --show-toplevel` 与工程目录不同，
  但 `git -C <工程> ls-files -- . | wc -l` > 0。两者同时成立就是本坑；
  若 ls-files 为 0，那才是真正的"外层仓库不可审计"，必须继续判 null。
- **修法**：新增纯函数 `auditScope({toplevel, projectDir, trackedInSubtree})` 三态判定
  （`own-repo` / `scoped-repo` / `none`）；scoped 模式下 `status` 带 `-- .`、
  路径按 `scopePrefix` 剥离、剥不掉的计入 `outsideScopeIgnored` 而不是混进人工修复数；
  报告里回写 `scope` / `scopePrefix` / `outsideScopeIgnored` 供复核。
- **实测**：`l3_smoothapp/packages/smooth_app` 由 `count=null` 变为 `count=0`，
  `scope=scoped-repo`、`scopePrefix=packages/smooth_app`、`totalChanged=800`、
  `ignoredGenerated=762`、`outsideScopeIgnored=0`；blob「人工修复数无法计算」消失。
- **可自动化**：是 —— `eval_report.mjs --self-test` 的
  E27（三态纯函数 + 越出仓库负向）、E28（父仓库内已跟踪子包：子包外兄弟改动不得计入）、
  E29（父仓库内未跟踪子目录仍判 null）、E30（非仓库目录不得报 0）。

### P-241 【自检/审计】`patch_platform_os_alias` 幽灵叉包：工程根本没依赖的包被 pub-cache 按名命中，强行 fork 并写进 `pubspec_overrides.yaml`

- **现象**：跑完 L4 自建样板后，工程根多出 `pubspec_overrides.yaml` 与
  `.flutter-ohos/forks/system_info2/`，但该工程 `pubspec.yaml` 与 `.dart_tool/package_config.json`
  里根本没有 `system_info2`。验收时 `git status` 不干净、provenance 归因把无关写盘算进人工修复候选。
- **复现条件**：对任意工程跑 OS 别名修复（`patch_platform_os_alias --include system_info2`），
  该包在 pub cache（`PUB_CACHE`）里存在但不在工程依赖闭包里。
- **根因**：`resolveUpstreamPackageSourceDir` 在 `package_config.json` 未命中时会**回退到 pub cache 按名查找**，
  于是「能按名找到源码」被当成「工程用到它」。叉包与 `pubspec_overrides.yaml` 写入在任何成员资格判定之前发生。
- **判别**：`package_config.json` 的 `packages[].name` 集合（无该文件时退查 `pubspec.yaml` / `pubspec.lock`）
  不含目标包名 → 就是本坑；含才继续解析源码目录。
- **修法**：`planOne` 入口先调 `isPackageInProject(projectDir, pkg)`；不在依赖闭包直接返回
  `{status:'not-present', reason:'package-not-in-project'}`，不 fork、不写覆盖。判定优先看
  `package_config.json`（pub get 后最权威），缺失时才退到 pubspec/lock 的声明。
- **实测**：`patch_platform_os_alias.mjs --self-test` 的 S12 负向 —— 构造一个只有 `app` 包、
  pub cache 里另放 `system_info2-4.0.0` 的工程，断言 `plan.status=not-present` 且
  `pubspec_overrides.yaml` / `.flutter-ohos/forks/system_info2` 均不生成。
- **可自动化**：是 —— S12 已锁死"未依赖即不叉包"；真机 L4 复跑后工程树 `git status` 为空、无 `system_info2` 残留。

### P-242 【真机】Flutter module 平台目录是 `.ohos/` 但全链路硬编码 `ohos/`：从脚手架误生成空壳到真机 V7 找不到 bundleName

- **现象**：对 `flutter create --template=module` 产物跑流水线，`patch_ohos` 判「没有 ohos 骨架」→
  再 `flutter create` 生成一个空的 `ohos/`；后续 `flutter build hap` 指向这个空壳，报
  `Cannot find module 'flutter-hvigor-plugin'`。即便构建勉强过，真机 `verify_device` 的 V7 报
  「控件树里找不到被测应用（未知 bundleName）的窗口」，所有功能判定落空。
- **复现条件**：工程 `pubspec.yaml` 的 `flutter:` 区块下有顶层 `module:` 键（Flutter module 形态），
  其 OHOS 平台目录固定是 `.ohos/`，而流水线多处按普通 app 的 `ohos/` 去找 `build-profile.json5`、
  `AppScope/app.json5`、`entry/build/.../entry-default-signed.hap`。
- **根因**：`ohos/` 是普通 Flutter 工程的平台目录，`flutter module` 用隐藏目录 `.ohos/`。
  所有「平台目录在哪」的判断各自硬编码 `path.join(projectDir,'ohos')`，没有单一事实源；
  module 工程一旦残留历史误生成的 `ohos/`，还会被错误的优先级选中。
- **判别**：`pubspec.yaml` 的 `flutter:` 区块出现顶层 `module:` 键 → module，平台目录取 `.ohos/`（**即使 `ohos/` 残留也不采用**）；
  否则普通工程优先 `ohos/`，仅有 `.ohos/` 时回落到 `.ohos/`。
- **修法**：`shared/utils.mjs` 新增 `detectFlutterModule()` + `resolveOhosPlatformDir()`（返回 `{dir,rel,kind,isModule,exists}`，
  只认 `flutter:` 区块下的顶层 `module:`）；`patch_ohos` / `build` / `scan_project` / `run_pipeline` /
  `verify_device` / `benchmark_audit` 全部改为走这个共享解析器，不再各自拼 `ohos/`。
- **实测**：`utils --self-test` U23（module 优先 `.ohos`、普通工程优先 `ohos`、未生成的 module 仍落 `.ohos`）；
  `verify_device --self-test` S34（认 `.ohos` 的 bundleName、`ohos/` 优先、缺文件 null）、
  S35（module 工程 `.ohos` 优先于残留 `ohos/`，负向：旧实现会读到误生成空壳）；
  真机 L4 复跑 `bench-20261126-l4_hybrid-run4` V7/V8/V10 全 pass、`accept=true`。
- **可自动化**：是 —— 沙箱构造 module/普通/残留三种工程形态逐条否定，真机一轮 accept 作最终核验。

### P-243 【真机】Flutter module 的 hvigor 产物在 `.ohos/entry/build/...`，只扫根 `build/` 与 `ohos/` 会漏掉已签名的 hap

- **现象**：module 工程 `flutter build hap` 实际产出了 `entry-default-signed.hap`，但流水线 S5（收集 hap 产物）
  与 `verify_device.guessHapPath` 都返回空，报告里「未找到 hap」→ 设备安装/校验被跳过，误判为构建失败。
- **复现条件**：模块工程构建完成后，签名 hap 落在 `<proj>/.ohos/entry/build/default/outputs/default/entry-default-signed.hap`，
  而扫描 roots 只有 `<proj>/build` 与 `<proj>/ohos`。
- **根因**：hvigor 把产物写在工程实际使用的平台目录下，即 module 的 `.ohos/`；
  扫描 roots 没有 `.ohos/`，也缺 `.ohos/entry/build/default/outputs/default/` 这条精确候选。
- **判别**：`resolveOhosPlatformDir().rel === '.ohos'` 且 `findHapArtifacts` / `guessHapPath` 的 roots 未覆盖 `.ohos/`。
- **修法**：`build.mjs` S5 的扫描 roots 增加 `ohos/` 与 `.ohos/`；`run_pipeline.guessHap` 候选增加
  `.ohos/entry/build/default/outputs/default/entry-default-signed.hap`；`verify_device.guessHapPath` roots 增加 `.ohos`。
- **实测**：真机 L4 `bench-20261126-l4_hybrid-run4` 的 pipeline S5 找到并安装 `.ohos/entry/build/.../entry-default-signed.hap`，
  V4/V5/V5b（安装、冷启、进程存活）全 pass。
- **可自动化**：部分 —— 精确候选路径可直接测；完整产物位置依赖真实 hvigor 输出，由真机一轮 accept 兜底。

### P-244 【真机】工程放在 `/tmp`（hmfs）时 `build_hooks` 空转 5 分钟后报无法获取 `hooks_runner` 锁

- **现象**：`flutter build hap --release` 连续两次都在约 5 分钟后失败：
  ```
  Could not acquire the lock to <proj>/.dart_tool/hooks_runner/shared/objective_c/.lock.
  Target build_hooks failed: TimeoutException after 0:05:00.000000: Could not acquire the lock to .../objective_c/.lock.
  ```
  期间 `ps -ef` 看不到任何子编译进程，`.lock` 始终 0 字节。同一工程整体搬到
  `/storage/Users/currentUser/...` 后，同一条命令直接越过 hooks 进入 ArkTS 编译。
- **复现条件**：工程目录位于 HarmonyOS PC 的 `/tmp`（该挂载点是 `hmfs`）。
  依赖闭包里出现带 `hook/build.dart` 的包（实测 `objective_c 9.6.4`，由 just_audio 链路带入）即触发。
- **根因**：`hooks_runner` 用 `RandomAccessFile.lock(FileLock.exclusive)`（底层 flock）
  串行化 `hooks_runner/shared/<pkg>/`。hmfs 上 flock 直接返回 `EACCES`（errno 13），
  重试循环永远拿不到锁，5 分钟超时后抛 `TimeoutException`，被 hvigor 再包成 00308018。
  与插件、签名、SDK 都无关。
- **判别**：最小复现（Dart 3 自带 SDK 即可）：
  ```bash
  cat > /tmp/locktest.dart <<'DART'
  import 'dart:io';
  Future<void> main() async {
    final raf = await File('/tmp/x.lock').open(mode: FileMode.write);
    try { await raf.lock(FileLock.exclusive); print('acquired'); }
    catch (e) { print('lock-failed: $e'); }
    await raf.close();
  }
  DART
  "$FLUTTER_ROOT/bin/cache/dart-sdk/bin/dart" run /tmp/locktest.dart
  # /tmp → PathAccessException ... errno = 13；/storage/... → acquired
  ```
  另可 `awk '$2=="/tmp"' /proc/mounts` 看到 `hmfs`。
- **修法**：把工程放到 `/storage/...`（hmdfs）或任一支持 flock 的目录再构建；
  不要重复重试、不要改 hvigor 配置、不要删 `.lock`（删了下次还会生成并再次失败）。
  构建脚本选临时目录时也不要默认 `/tmp`。
- **实测**：`/tmp/audio_probe_20261126` 两次 311s 失败（hilog 无任何应用日志）；
  迁移到 `/storage/Users/currentUser/probes/audio_probe_20261126` 后首次构建 62.8s 成功产出
  `entry-default-signed.hap`（25.9MB）。
- **可自动化**：部分 —— 已加错误指纹 `hooks-lock-timeout-nonflock`，构建输出命中即直接给出
  "换目录/查文件系统"的处置；"目标目录是否支持 flock"仍靠上面的最小探测脚本确认。

### P-245 【真机】API 26 给 `media.MediaSource` 加了 `enableOfflineCache` / `getID`，`just_audio_harmonyos 0.0.1` 编译失败

- **现象**：`flutter build hap --release` 在 ArkTS 阶段失败：
  ```
  ERROR: 10505001 ArkTS Compiler Error
  Class '.../just_audio_harmonyos-0.0.1/ohos/src/main/ets/MediaSource".default' incorrectly implements
  interface '...@ohos.multimedia.media".default.MediaSource'.
  Type 'MediaSource' is missing the following properties from type 'MediaSource': enableOfflineCache, getID
  ```
- **复现条件**：API 26 SDK + `just_audio_harmonyos 0.0.1`（`export default class MediaSource implements media.MediaSource`）。
- **根因**：SDK 的 `@ohos.multimedia.media.d.ts` 在 `interface MediaSource` 上新增了
  `enableOfflineCache(enable: boolean): void`（since 23）与 `getID(): string`（since 26）。
  插件按旧接口实现，ArkTS 的 `implements` 会逐成员核对，少一个就编译失败。
- **判别**：
  ```bash
  grep -n "enableOfflineCache\|getID(" \
    "$DEVECO_SDK_HOME/default/openharmony/ets/api/@ohos.multimedia.media.d.ts"
  grep -n "implements media.MediaSource" <pkg>/ohos/src/main/ets/MediaSource.ets
  ```
  两条同时成立、且报错点名这两个成员 → 就是本坑，不是语法错误。
- **修法**：fork 适配包补两个成员后 `dependency_overrides` 指向本地副本：
  ```ts
  enableOfflineCache(enable: boolean): void { /* 不需要离线缓存，空实现 */ }
  getID(): string { return this.id; }
  ```
  补齐后同一工程（API 26）构建通过，并在真机上跑通 2s 本地音频的
  `duration-ms=2000 → playing → position-ms=2000 → completed`。
- **实测**：`/storage/Users/currentUser/probes/audio_probe_20261126`，
  未补丁时 66s 编译失败；补丁后 `flutter build hap --release` 62.8s 成功，安装启动后
  hilog 的 `PROBE:` 行完整走完播放生命周期。
- **可自动化**：部分 —— 已加错误指纹 `arkts-media-source-interface-drift`（含负向：
  普通 `ArkTS:ERROR` 不得命中）；补成员仍属确定性代码改动，尚未做成自动算子。

### P-246 【真机】`just_audio` 本地 asset 播放缺 `path_provider_ohos`：`getTemporaryDirectory` 抛 `MissingPluginException`

- **现象**：接入 `just_audio` + `just_audio_harmonyos` 后构建安装都正常，一进
  `setAsset()` 就停在 `ProcessingState.loading`，hilog 输出：
  ```
  PROBE: error=MissingPluginException(No implementation found for method getTemporaryDirectory
  on channel plugins.flutter.io/path_provider)
  ```
- **复现条件**：只显式依赖 `just_audio` / `just_audio_harmonyos`（+ audio_session 系），
  依赖里没有 `path_provider_ohos`，且播放的是本地 asset。
- **根因**：`just_audio` 加载本地 asset 时先把资源写入临时目录（`path_provider.getTemporaryDirectory()`），
  这是主包 Dart 代码的行为，与 OHOS 适配层无关；`path_provider` 的 OHOS 实现拆在
  `path_provider_ohos` 里，不随主包或音频适配包自动带入，于是通道无人注册。
- **判别**：hilog 里同时出现 `MissingPluginException` 与通道名
  `plugins.flutter.io/path_provider` / 方法 `getTemporaryDirectory`；
  若换成网络 URL 播放不再触发（只影响本地 asset 路径）。
- **修法**：`flutter pub add path_provider path_provider_ohos`（实测 `path_provider_ohos 2.2.1`），
  重新 `flutter pub get` → 构建 → 安装。补上后同一探针输出
  `duration-ms=2000`、`state playing=true`、`position-ms=2000`、`ProcessingState.completed`。
- **实测**：同一探针工程，缺 `path_provider_ohos` 时在 0.1s 内抛上述异常；
  补上后 `flutter build hap --release` 75.5s 成功，真机 hilog 走完播放全生命周期。
- **可自动化**：是 —— 已加错误指纹 `runtime-path-provider-missing-temporary-dir`，
  且负向断言要求普通 `MissingPluginException` 仍归 `dart-missing-plugin`，不得被泛化。

### P-247 【真机】`shared_preferences` 旧 API 与 `SharedPreferencesAsync` 落在两个独立存储文件，`DataStore` 后端不是关系库

- **现象**：同一进程里用旧 `SharedPreferences` 写入 `probe_counter`/`probe_name`，
  再用 `SharedPreferencesAsync()` 写入 `async_name`，两边互不可见：
  旧 API `getKeys()` 只有 `probe_counter,probe_flag,probe_name`；
  `prefs.getString('async_name')` 返回 `null`，而 `async.getKeys()` 返回 `[async_counter, async_name]`。
- **复现条件**：`shared_preferences 2.5.6` + `shared_preferences_harmonyos 2.5.6`，
  同一 `Ability` 内先走旧 API 再走 Async API（或反之）；不显式传
  `SharedPreferencesAsyncOhosOptions`。
- **根因**：适配包 ArkTS 侧 `resolveStorageNameForBackend()` 按 `options.useDataStore`
  选文件名 —— `useDataStore=true` 时用常量
  `DATA_STORE_BACKEND_NAME = "FlutterSharedPreferencesDataStore"`，否则用
  `FlutterSharedPreferences`；两者都是 `@ohos.data.preferences` 的**文件**，
  并非 `@ohos.data.relationalStore`。Dart 侧 Async 默认
  `SharedPreferencesOhosBackendLibrary.DataStore`，旧 API 走 `FlutterSharedPreferences`，
  于是同包两份数据。
- **判别**：设备沙箱里同时存在
  `/data/app/el2/100/base/<bundle>/preferences/FlutterSharedPreferences` 与
  `.../FlutterSharedPreferencesDataStore`（各自带 `.lock`），且**没有** `database/` 目录：
  ```bash
  hdc shell ls /data/app/el2/100/base/<bundle>/preferences/
  hdc shell ls /data/app/el2/100/base/<bundle>/database/   # No such file or directory
  ```
- **修法**：迁移到 Async/WithCache 时做一次性数据搬迁（读旧 API → 写 Async → 校验 → 删旧键），
  不要假设 `clear()`/`getKeys()` 跨后端生效；跨平台代码不要直接 new
  `SharedPreferencesAsyncOhosOptions()`（OHOS 专有类型，Android/iOS 编译不过），
  需要指定后端时用 `SharedPreferencesOptions` 的子类做条件分支。
- **实测**：`/storage/Users/currentUser/probes/prefs_probe_20261126`，HarmonyOS 7.0.0.109 / API 26；
  旧 API 重启后计数 `before=-1 → after=0 → before=0 → after=1 → before=1 → after=2`（跨进程持久化成立），
  Async 计数 `asyncCounter=1 → 2`；`SharedPreferencesWithCache` 的 keys 与 Async 同集合，
  第三次启动可见 `cached_name`，三处证据一致。
- **可自动化**：部分 —— 属于结构性判定，可做静态检查：工程里同时出现
  `SharedPreferences.getInstance()` 与 `SharedPreferencesAsync()` 时告警"数据不互通，需迁移"。

### P-248 【真机】`module.json5` 重复 `requestPermissions` 键：新权限被 hvigor 静默丢弃

- **现象**：往 `ohos/entry/src/main/module.json5` 追加
  ```json5
  "requestPermissions": [
    { "name": "ohos.permission.GET_NETWORK_INFO" },
    { "name": "ohos.permission.INTERNET" }
  ],
  ```
  构建通过、无告警，但安装后 `bm dump` 里只剩 `ohos.permission.INTERNET`，
  新权限完全不存在。
- **复现条件**：用 `flutter create --platforms ohos` 生成工程后**追加**一个
  `requestPermissions` 字段 —— 而 Flutter 模板在 `module` 对象末尾**已经**有一个
  `"requestPermissions": [ {"name": "ohos.permission.INTERNET"} ]`。同一对象出现两个同名键，
  JSON5 允许解析，hvigor 取其一（实测取先出现的那份），后写的整块被丢弃。
- **根因**：`module.json5` 是 JSON5，重复键不报错；hvigor 的 profile 合并只保留一个。
  开发者在文件头部看不到模板自带的权限块（它在 `abilities` 之后），
  于是很容易再写一份。
- **判别**：不要看源码，看**产物**：
  ```bash
  # 源码里只有一处
  grep -c requestPermissions ohos/entry/src/main/module.json5
  # 合并后的 profile 必须包含你新加的权限
  node -e "console.log(require('./ohos/entry/build/default/intermediates/merge_profile/default/module.json').module.requestPermissions)"
  ```
  `grep -c` 返回 2 或产物里缺条目，即为本条命中。
- **修法**：把新权限**并入模板已有的数组**（不要新增第二个 `requestPermissions` 字段），
  或先删掉模板自带的那份再统一维护一份。改完按上面的 `merge_profile` 校验，
  再 `bm dump -n <bundle>` 看 `reqPermissionDetails` 落地。
- **实测**：`/storage/Users/currentUser/probes/bundle_probe_a_20261127`，
  重复键版本 `merged: [{"name":"ohos.permission.INTERNET"}]`（GET_NETWORK_INFO、VIBRATE 都不见了）；
  合并进原数组后 `merged` 三条齐全，`connectivity_plus` 立刻从挂死变为返回 `ConnectivityResult.wifi`。
- **可自动化**：是 —— 可做静态断言：`module.json5` 里 `requestPermissions` 出现次数 > 1 即报错。

### P-249 【真机】`connectivity_plus_ohos` 缺 `GET_NETWORK_INFO`：`checkConnectivity()` 永不返回，界面像卡死

- **现象**：`await Connectivity().checkConnectivity()` 之后**没有任何输出**，既不返回也不抛异常；
  UI 停在原地，Dart 侧看不到任何错误。同一探针里前后两个插件（package_info / device_info）都已正常返回。
- **复现条件**：`connectivity_plus_ohos 0.0.3`，工程未声明（或按 P-248 丢失了）
  `ohos.permission.GET_NETWORK_INFO`。
- **根因**：原生侧 `connection.getDefaultNetSync()` 因权限被拒返回错误 201，
  插件 ArkTS 层没有把该错误 `reject` 回 Dart，Promise 悬空 → Dart 侧 Future 永不完成。
- **判别**：hilog 里紧跟调用点出现
  ```
  E C015B0/<bundle>/NetMgrSubSystem: get default net failed 201
  E C015B0/<bundle>/NetMgrSubSystem: executor is fail, errorcode= 201
  ```
  而 Dart 侧既无 `done` 也无 `error`。出现 201 + Future 不返回即可定位为权限缺失。
- **修法**：按 P-248 的正确姿势确认
  `ohos.permission.GET_NETWORK_INFO` 真的合并进产物（`merge_profile` + `bm dump` 双验），
  再给 `checkConnectivity()` 套 `.timeout()` 兜底，避免权限问题演变成无提示挂起。
- **实测**：同一探针，权限未生效时 12s 内只打出前两个插件的结果；
  权限落地后立即输出 `connectivity: raw=ConnectivityResult.wifi`。
- **可自动化**：部分 —— 可做静态检查：工程使用 `connectivity_plus_ohos` 但
  `module.json5` 缺 `GET_NETWORK_INFO` 时告警；运行时挂死无法自动断言，只能靠超时兜底。

### P-250 【真机】`device_info_plus_ohos 0.0.8` 两个坑：没有 `ohosInfo` 访问器 + 把 `flutter_lints` 当运行时依赖

- **现象一（编译期）**：按 Android/iOS 习惯写 `DeviceInfoPlugin().ohosInfo`，`flutter analyze` 报
  ```
  error • The getter 'ohosInfo' isn't defined for the type 'DeviceInfoPlugin'
  error • Undefined class 'OhosDeviceInfo'
  ```
  主包 `device_info_plus 12.4.0` 里根本不存在 OHOS 分支。
- **现象二（依赖解析期）**：直接 `flutter pub add device_info_plus_ohos` 时报
  ```
  Because bundle_probe depends on device_info_plus_ohos any which depends on flutter_lints ^2.0.0,
  flutter_lints ^2.0.0 is required.
  So, because bundle_probe depends on flutter_lints ^6.0.0, version solving failed.
  ```
- **根因**：适配包没有把 OHOS 能力接进 `DeviceInfoPlugin`，而是导出独立类
  `DeviceInfoOhosPlugin`（`ohosDeviceInfo` / `ohosAccessUDIDInfo`）；
  同时 `pubspec.yaml` 把 `flutter_lints` 写成了普通依赖（而非 dev_dependency），
  版本上界 ^2 与新建工程的 `flutter_lints ^6` 直接互斥。
- **判别**：`grep -n "flutter_lints" $PUB_CACHE/hosted/*/device_info_plus_ohos-0.0.8/pubspec.yaml`
  看它落在 `dependencies:` 还是 `dev_dependencies:`；
  代码侧 `grep -rn "class DeviceInfoOhosPlugin" <pkg>/lib`。
- **修法**：用独立入口取设备信息 ——
  ```dart
  import 'package:device_info_plus_ohos/device_info_plus_ohos.dart';
  final OhosDeviceInfo d = await DeviceInfoOhosPlugin().ohosDeviceInfo;
  ```
  字段名也与 Android/iOS 不同：`productModel` / `sdkApiVersion` / `deviceType` / `abiList`，
  没有 `model` / `sdkApiLevel`。依赖冲突则临时把宿主 `flutter_lints` 降到 `^2.0.0`，
  或长期方案是给适配包提 issue 把它挪到 dev_dependencies。
- **实测**：同一探针，`productModel=MNTXM-24B brand=HUAWEI sdkApi=26
  os=OpenHarmony-7.0.0.109 type=2in1 abi=arm64-v8a`。
- **可自动化**：是 —— `ohosInfo` / `OhosDeviceInfo` 的 `undefined_getter` 可做错误指纹；
  `flutter_lints` 约束冲突可用 pub 解析失败的错误文本做指纹。

### P-251 【真机】`connectivity_plus_ohos 0.0.3` 把主包钉回 5.0.2：6.x 的 `List<ConnectivityResult>` 签名不可用

- **现象**：按 `connectivity_plus` 6.x 文档写
  `final List<ConnectivityResult> r = await Connectivity().checkConnectivity();`
  编译报
  ```
  error • A value of type 'ConnectivityResult' can't be assigned to a variable of type 'List<ConnectivityResult>'
  ```
- **复现条件**：`flutter pub add connectivity_plus connectivity_plus_ohos`。
- **根因**：`connectivity_plus_ohos 0.0.3` 依赖 `connectivity_plus_platform_interface 1.2.4`，
  把主包上限压在 `connectivity_plus 5.0.2`（单值返回）；
  主包 6.x 的多网络返回值需要平台接口 2.x，当前无 OHOS 实现。
- **判别**：`grep -A2 "connectivity_plus_platform_interface" pubspec.lock`，
  版本停在 `1.2.4`；或直接看 `pubspec.lock` 里 `connectivity_plus` 是否为 `5.0.2`。
- **修法**：跨平台代码按**单值**写（`ConnectivityResult r = ...`），
  或在适配包升级前隔离 OHOS 分支；不要为对齐 6.x 强行升级平台接口。
- **实测**：探针解析到 `connectivity_plus 5.0.2 + connectivity_plus_ohos 0.0.3`，
  改回单值签名后编译通过，运行时返回 `ConnectivityResult.wifi`。
- **可自动化**：是 —— `invalid_assignment` / `List<ConnectivityResult>` 的错误文本可做指纹，
  并提示"适配包把主包钉在 5.x"。

### P-252 【真机】`geolocator_ohos 0.0.3` 按旧接口传 `DateTime?`，`geolocator 14.x` 拉到平台接口 4.4.x 后编译失败

- **现象**：`flutter build hap --release` 在 kernel 编译阶段失败（hvigor 再包成 `00308018`）：
  ```
  ../../.pub-cache/hosted/pub.flutter-io.cn/geolocator_ohos-0.0.3/lib/src/location/position_ohos.dart:73:18:
  Error: The argument type 'DateTime?' can't be assigned to the parameter type 'DateTime'.
  ERROR: Error Code: 00308018 Unknown Error
  ```
- **复现条件**：`geolocator 14.1.2` + `geolocator_ohos 0.0.3`（Dart 3.x 工程）。
  适配包的 `environment.sdk: '>=2.19.6 <3.0.0'` 不会拦住解析（Dart 3 对该上限做了放宽），
  `pub get` 与 `flutter analyze` 都可能通过，炸点在 kernel 编译。
- **根因**：适配包只约束 `geolocator_platform_interface: ^4.1.0`，实际解析到 4.4.1；
  4.4.x 把 `Position.timestamp` 从 `DateTime?` 收紧为 `final DateTime timestamp;`，
  适配包仍把可空的 `DateTime? timestamp` 直接传给构造函数。
- **判别**：
  ```bash
  grep -n "timestamp" "$(ls -d ~/.pub-cache/hosted/*/geolocator_platform_interface-4.4.1)/lib/src/models/position.dart" | head -3
  # → final DateTime timestamp;
  grep -n "geolocator_platform_interface" ~/.pub-cache/hosted/*/geolocator-14.1.2/pubspec.yaml
  # → ^4.4.0（所以不能只把 interface 钉回 4.1.1）
  ```
  报错点名 `DateTime?` → `DateTime` 且文件在 `geolocator_ohos` 内 → 本坑。
- **修法**（二选一，均需实测）：
  1. **fork 适配包**（本轮采用）：`timestamp: timestamp` → `timestamp: timestamp ?? DateTime.now()`，
     `dependency_overrides: geolocator_ohos: {path: third_party/geolocator_ohos}`；
  2. **整体回退到同期版本**：`geolocator 12.0.0` + `geolocator_platform_interface 4.1.1`
     （`geolocator 14.x` 要求 `^4.4.0`，单钉 interface 会版本冲突）。
- **实测**：fork 后 `flutter build hap --release` 成功；同一份探针真机输出
  `serviceEnabled=true`、`permission=denied`（与 `permission_handler` 的 `locationWhenInUse=denied` 一致）。
- **可自动化**：是 —— `The argument type 'DateTime?' can't be assigned to the parameter type 'DateTime'`
  可做专用指纹，比通用 `adapter-interface-drift` 给出更准确的修法（interface 4.4.0 下限决定不能只钉 interface）。

### P-253 【真机】`sensors_plus_ohos 0.1.2` 不声明传感器权限：事件流静默为空

- **现象**：`accelerometerEventStream()` 订阅 2 秒，`events=0`，Dart 侧不抛异常；
  hilog 才有真话：
  ```
  E Flutter: MethodChannel# --> Failed to handle method callPermission denied.
      at updateSensor (entry|sensors_plus_ohos|1.0.0|src/main/ets/components/plugin/StreamHandlerPlus.ts:43:16)
      at didUpdateSamplingPeriod (StreamHandlerPlus.ts:65:14)
      at onMethodCall (SensorsPlusOhosPlugin.ts:56:1)
  E Flutter: EventChannel#dev.fluttercommunity.plus/sensors/accelerometer --> Failed to open event streamPermission denied.
  E SensorAgentProxy: in DeactivateSensor, Subscribe sensorId first
  ```
- **复现条件**：宿主 `entry/src/main/module.json5` 的 `requestPermissions` 只有 `INTERNET`；
  探针依赖 `sensors_plus 7.1.1 + sensors_plus_ohos 0.1.2`。
- **根因**：`sensor.on(sensorId, ...)` 需要 `ohos.permission.ACCELEROMETER` /
  `GYROSCOPE` / `MAGNETIC_FIELD`（system_grant，安装即授予，无弹窗），
  而适配包 HAR 的 `module.json5` 不含 `requestPermissions`，宿主也没声明 → 直接 `Permission denied`。
  另外 `samplingPeriod` setter 先触发 `updateSensor()`（先 `sensor.off`），
  未订阅时 `off` 也会报 `Subscribe sensorId first`，属同一调用链的次生噪声。
- **判别**：
  ```bash
  grep -o "ohos.permission.[A-Z_]*" ohos/entry/build/default/intermediates/merge_profile/default/module.json | sort -u
  # 只有 INTERNET → 本坑
  hdc shell hilog -x | grep -F "Failed to open event streamPermission denied"
  ```
- **修法**：在**宿主** `entry/src/main/module.json5` 补声明（HAR 里加不会自动并进来）：
  ```json5
  "requestPermissions": [
    { "name": "ohos.permission.INTERNET" },
    { "name": "ohos.permission.ACCELEROMETER" },
    { "name": "ohos.permission.GYROSCOPE" },
    { "name": "ohos.permission.MAGNETIC_FIELD" }
  ]
  ```
- **实测**：同一份 Dart 代码、仅补权限后重装：`events=7`（首跑）/`events=9`（第二跑），
  `first=(0.01,0.01,9.81)` —— z 轴接近重力加速度，数据真实。
- **可自动化**：是 —— `Failed to open event streamPermission denied` + sensors 通道名可做指纹；
  `merge_profile/default/module.json` 缺传感器权限可做静态断言。

### P-254 【真机】`video_player_ohos 1.0.0`：`position` 恒 0、`seekTo` 无效；`pause()` 在 prepared 态被拒

- **现象**：网络视频 `initialize()` 成功（`durMs=4036 size=1280x720 aspect=1.778 init=true`），
  `play()` 后 `isPlaying=true`、`errorDescription=none`，但
  ```
  t1000ms pos=0 | t2000ms pos=0 | t3000ms pos=0 | afterSeek2s pos=0
  ```
  已把 `VideoPlayer` 纹理组件挂到界面上（排除“没有 Surface 所以不播”）；原生侧反而在动：
  ```
  W AVPlayerCallback: #2173 can not find metrics event callback!     ← 每秒一条
  E CommonNapi: #1275 SignError: The current state is prepared. Pause operation only supports playing.
  E CommonNapi: #1335 promise napi_reject_deferred
  ```
- **复现条件**：`video_player 2.14.1 + video_player_ohos 1.0.0`，API 26，播放网络 mp4。
- **根因（两处，均已定位到代码）**：
  1. `video_player 2.14.1` 在收到 `initialized` 事件后立即调用 `_applyPlayPause()`
     （`video_player.dart:657`）；此时 `isPlaying=false`，于是 `pause()`（:803）。
     适配包 `VideoPlayer.pause()` 无条件 `avPlayer.pause()`，而 AVPlayer 在 `prepared` 态拒绝该操作，
     适配包又没有 `await/catch`，Promise 拒绝直接漏到 napi。
  2. `VideoPlayer.getPosition()` 直接读 `avPlayer.currentTime`；本机 API 26 上该属性在
     `playing` 态仍返回 0，`seekTo()` 也未反映到回读值 —— 进度条与 seek 不可用。
- **判别**：
  ```bash
  hdc shell hilog -x | grep -E "Pause operation only supports playing|can not find metrics event callback"
  ```
  有前者 → 适配包 pause 未做状态保护；后者每秒一条 → 原生确实在播，不是"没播起来"。
- **修法**：fork 适配包：`pause()` 仅在 `avPlayer.state === 'playing'` 时调用（或 `await play().catch()`）；
  `getPosition()` 改为用 `TIME_UPDATE` 回调缓存的时间戳，`seekTo()` 完成后再刷新缓存。
  进度条类 UI 在修复前不要以 `value.position` 为准。
- **实测**：两次构建（无纹理 / 有纹理）position 均为 0，`seekTo(2000ms)` 后仍为 0；
  原生 metrics 回调持续每秒触发，说明解码在跑、坏的只是位置回读。
- **可自动化**：是 —— `Pause operation only supports playing` 可做运行时指纹；
  `position` 恒 0 需探针断言（播放 1s 后 `pos>0`）才能自动判红。

### P-255 【真机】`flutter_secure_storage_ohos 1.0.0` 的 `readAll()` 用 `split('_')[1]` 截 key：含下划线 key 被截断

- **现象**：`write(key: 'probe_c_key')` 后 `read(key: 'probe_c_key')` 正常，但 `readAll()` 返回
  `keys=[probe]` —— 下划线后的 `c_key` 整段丢失；拿 `readAll()` 的 key 再读会得到 null。
- **复现条件**：`flutter_secure_storage_ohos 1.0.0`（完整库 fork，非联邦子包），
  HarmonyOS 7.0.0.115 / API 26，写入任意含 `_` 的 key 后调用 `readAll()`。
- **根因**：`ohos/src/main/ets/components/plugin/FlutterSecureStorage.ets:99` 对已存 key
  固定取 `rawKey.split('_')[1]`，把下划线当成了「前缀分隔符」；实际前缀是
  `getKeyPrefix + '_'`，key 本身可以包含下划线。
- **判别**：
  ```bash
  grep -n "split('_')\[1\]" third_party/flutter_secure_storage_ohos/ohos/src/main/ets/components/plugin/FlutterSecureStorage.ets
  ```
  真机探针：`write('probe_c_key') → readAll()`，keys 只剩第一段即为本坑。
- **修法**：按实际前缀剥离，不要按分隔符猜：
  ```ts
  const rawPrefix: string = this.getKeyPrefix + '_';
  const key: string = rawKey.startsWith(rawPrefix)
    ? rawKey.substring(rawPrefix.length)
    : rawKey.split('_')[1];
  ```
- **实测**：修复前 `keys=[probe]`；修复后同一份 harness
  `read=true keys=[probe_c_key] afterDelete=null`，release/AOT 540ms。
- **可自动化**：否 —— 需要真机或单测写入含下划线 key 后读回；当前没有脚本断言覆盖。

### P-256 【真机】`flutter_isolate` 的 `flutterCompute` 回调没标 `@pragma('vm:entry-point')`：release 找不到顶层 getter，debug 也可能超时

- **现象**：`flutterCompute<int, int>(_square, 12345)` 在 debug 下 30s 无返回（TIMEOUT）；
  同一份代码 release/AOT 直接抛
  `RemoteError: NoSuchMethodError: No top-level getter '_square' declared.`。
- **复现条件**：`flutter_isolate 2.1.0 + flutter_isolate_ohos 1.0.0`，
  HarmonyOS 7.0.0.115 / API 26；回调是普通顶层函数且没有 `@pragma('vm:entry-point')`。
- **根因**：`flutterCompute` 用 `PluginUtilities.getCallbackHandle(callback)` 把回调转成 handle，
  子 isolate 再按 handle 反查；AOT tree shaking 不知道这个反射入口，删掉了 `_square`，
  子 isolate 只能报「没有顶层 getter」。
- **判别**：
  ```bash
  hdc shell hilog -x | grep -F "No top-level getter"
  grep -n -B3 "flutterCompute" lib/main.dart   # 回调声明上方是否有 vm:entry-point
  ```
- **修法**：给传给 `flutterCompute` / `FlutterIsolate.spawn` 的顶层或 static 回调加注解：
  ```dart
  @pragma('vm:entry-point')
  int _square(int n) => n * n;
  ```
- **实测**：加注解后同一 harness 两种模式都通过：
  release `square(12345)=152399025 (44ms)`，debug `square(12345)=152399025 (389ms)`。
  对照：未加注解时 release 报 `NoSuchMethodError`，debug 30s TIMEOUT。
- **可自动化**：否 —— 静态扫描只能提示"回调缺注解"，最终仍需 release 构建后跑一次 isolate 探针。

### P-257 【真机】`open_filex 4.7.0` 双重阻断：主包不放行 `Platform.isOhos`，适配包又把 file URI 当本地路径做存在性检查

- **现象**：`OpenFilex.open('/data/storage/el2/base/cache/probe_d_doc.txt')` 先抛
  `UnsupportedError: Unsupported operation`；只修主包后变成
  `ResultType.fileNotFound`，消息 `the file://data/storage/el2/base/cache/probe_d_doc.txt file does not exists`
  —— 文件明明存在（`File.exists()=true`、27 字节）。
- **复现条件**：`open_filex 4.7.0 + open_filex_ohos 4.7.0`，OpenHarmony 7.0.0.109 / API 26 /
  ohos-arm64（PC），release/AOT。
- **根因**：
  1. 主包 `lib/src/platform/open_filex.dart:17` 的平台白名单只有 iOS/Android，
     鸿蒙落进 desktop 分支，非 macOS/Windows/Linux 直接 `throw UnsupportedError`。
  2. 适配包 `OpenFilePlugin.ets:113-127` 先 `processPath()` 把本地路径转成 `file:` URI，
     再拿这个 URI 去 `fileIo.openSync()` 做存在性检查，绝对路径必然 `fileNotFound`。
- **判别**：
  ```bash
  grep -n "isIOS.*isAndroid" lib/src/platform/open_filex.dart        # 没有 isOhos 即中招
  grep -n "processPath\|openSync" ohos/src/main/ets/com/crazecoder/openfile/OpenFilePlugin.ets
  hdc shell hilog -x | grep -F "file does not exists"
  ```
- **修法**（两个包都要改，缺一不可）：
  ```dart
  if (!Platform.isIOS && !Platform.isAndroid && !Platform.isOhos) { ... }
  ```
  ```ts
  const localPath = this.toLocalPath(path);   // 原始本地路径做存在性检查
  this.filePath = this.processPath(localPath); // URI 只进 Want
  file = fileIo.openSync(localPath, fileIo.OpenMode.READ_ONLY);
  return fileUri.getUriFromPath(path);         // 标准 file URI
  ```
  另把 `if (e.code = ...)` 改为 `===`，并给 `startAbility().catch()` 补日志。
- **实测**：修复后 `openFile::type=ResultType.done message=done ms=5`，系统文本编辑器
  实际打开 `probe_d_doc.txt`（截图 `logs/shot_05_viewer.jpeg`），日志 `logs/hilog_run3.txt`。
  资产：`assets/adapters/open_filex/4.7.0` + `assets/adapters/open_filex_ohos/4.7.0`。
- **可自动化**：部分 —— `audit_adapter_surface` 的 A21–A27 已能静态检出 Dart 平台白名单缺 `isOhos`；
  “URI 被当作本地路径”尚无静态规则，暂由真机探针的 `exists=true → type=done` 断言覆盖。

### P-258 【真机】`share_plus_ohos 1.0.0` 在 HarmonyOS PC / API 26 拉起系统分享面板被拒：`SHARE_FAILED: 202: Called by non-system application`

- **现象**：`SharePlus.instance.share(ShareParams(text: ...))` 立即返回
  `status=dismissed raw=SHARE_FAILED: 202: Called by non-system application.`（6ms），
  原生层同时出现 `CheckAndParseShowParams# Is not system call`、`ShowCallback# failed`。
- **复现条件**：`share_plus 13.3.1 + share_plus_ohos 1.0.0`，OpenHarmony 7.0.0.109 / API 26 / PC，
  release/AOT；纯文本分享。
- **根因**：插件调用 HMS `systemShare.ShareController.show()`
  （`SharePlusOhosPlugin.ets:180-198`），PC/API 26 的系统服务对普通应用返回 202。
  插件只是透传 `err.code/err.message`，通道本身是通的（不是 `MissingPluginException`）。
  SDK 的 `@hms.collaboration.systemShare.d.ts` 没有 `@systemapi` 标注，所以这个限制
  **只能靠运行时判定**，不能从类型声明预判。
- **判别**：
  ```bash
  hdc shell hilog -x | grep -E "SHARE_FAILED: 202|Called by non-system application"
  ```
- **修法**：应用内提供降级路径（复制到剪贴板、保存文件、自建分享面板），
  不要把 `dismissed` 当成“用户取消”；换成手机形态设备需重新验证后再宣称可用。
- **实测**：`logs/hilog_run2.txt`、`logs/shot_01_share.jpeg`；`capability-map/device-share.yaml`
  的 runtime 记录该失败并写入 gaps，不计为“已支持”。
- **可自动化**：是 —— 指纹 `runtime-share-plus-system-app-required`（parse_errors 自检 P26）。

### P-259 【真机】深链探针的三类假阴性：`&` 被外层 shell 截断、`hilog -x` 混入旧日志、误以为 `-A action` 必需

- **现象**：
  1. 传 `probed://demo/hello?a=1&b=2`，Dart 只收到 `?a=1`，看起来像插件丢 query；
  2. 暖启动一度“收不到事件”，并据此得出“必须带 `-A ohos.want.action.viewData`”的结论；
  3. 事后在 `/tmp/warm.txt` 里发现 11-21 的 init 日志，证明当时根本没清缓冲。
- **复现条件**：`hdc shell aa start -U '...' ...` 从 bash 经 `hdc shell` 二次转义；
  以及未执行 `hdc shell hilog -r` 就读 `hilog -x`。
- **根因**：`&` 在第一次 shell 展开时被当成后台命令分隔符；`hilog -x` dump 的是整个环形缓冲，
  不清空就会把几天前的日志一起读出来，`grep` 不到新行时会误判为“没有事件”。
  action 并非必需：清缓冲后 `aa start -U 'probed://demo/warm3?x=10'`（无 `-A`）
  同样收到 `stream=probed://demo/warm3?x=10`。
- **判别**：同一条 URI 用双层引号重跑，并比对 `units=` 长度（`a=1&b=2` 应为 25，
  `%26` 编码为 27）；每次采集前确认 `hilog -r` 执行成功。
- **修法**：
  ```bash
  hdc shell hilog -r
  hdc shell "aa start -U 'probed://demo/amp?a=1&b=2' -A ohos.want.action.viewData \
    -b com.example.bundle_probe_d_20261127 -a EntryAbility"
  ```
  探针脚本 `scripts/run_links.sh` 固化了“清缓冲 → 冷启动 → 抓 bundle 行”的顺序。
- **实测**：`logs/links_amp.txt`（`?a=1&b=2` 完整，units=25）、
  `logs/links_enc.txt`（`%26` 原样保留，units=27）、`logs/links_warm.txt`、
  `logs/links_warm_noaction.txt`（无 action 也收到）。
- **可自动化**：是 —— 探针脚本已固化清缓冲与长度断言；不要在未清缓冲的日志上做结论。

### P-260 【真机】`screen_brightness_ohos 2.1.4` 在 PC 上：应用级亮度可设，系统亮度读取抛 `-9`，`reset` 返回 ok 但亮度不恢复

- **现象**（同一份 release/AOT 探针）：
  ```text
  applicationBefore=0.050980392156862744
  system=ERR(PlatformException(-9, value returns null, null, null))
  set0.6=ok  after=0.6000000238418579
  reset=ok  appAfterReset=0.6
  下一次进程启动 applicationBefore=0.6
  ```
- **复现条件**：`screen_brightness 2.1.12 + screen_brightness_ohos 2.1.4`，
  OpenHarmony 7.0.0.109 / API 26 / PC。
- **根因**：
  1. 系统亮度 getter 走 `settings.getValueSync(..., settings.display.SCREEN_BRIGHTNESS_STATUS)`
     （`ScreenBrightnessOhosPlugin.ets:112-119`），PC 上该键返回 null，最终冒泡成 `-9`；
  2. 系统亮度 setter 在适配包里是显式不支持（`:125-127` 固定 `result.error("-1", ...)`）；
  3. `resetApplicationScreenBrightness()` 返回 ok，但 PC 上读回仍是 0.6，且跨进程保留 ——
     不能假设 reset 恢复了初始值。
- **判别**：探针同时打印 `applicationBefore / after / appAfterReset` 三个值；
  只比较 after 会把“reset 无效”漏掉。
- **修法**：应用只使用 application 级亮度；进入页面前保存原值，退出时用
  `setApplicationScreenBrightness(原值)` 显式恢复并读回校验；不要依赖 system getter/setter。
- **实测**：`logs/links_single.txt`、`logs/links_amp.txt`、`logs/links_enc.txt`
  均复现同一组数值；`capability-map/device-screen-brightness.yaml` 把 system 亮度写入 gaps。
- **可自动化**：是 —— 探针断言 `abs(appAfterReset - applicationBefore) < 0.02`，否则判 reset 未生效。

### P-261 【真机】`geocoding_ohos 1.0.0` 只声明 `pluginClass`，联合插件不实例化 Dart 平台实现：`Null check operator used on a null value`

- **现象**：`geocoding 4.0.0 + geocoding_ohos 1.0.0` 编译安装都成功，一调
  `setLocaleIdentifier` / `placemarkFromCoordinates` 就抛
  `Null check operator used on a null value`，且发生在 Dart 层，没有任何 MethodChannel 日志。
- **复现条件**：release/AOT 探针 `bundle_probe_e_20261127`，`pubspec.yaml` 里
  `geocoding_ohos` 直接用 pub.dev 原包（未打补丁）。
- **根因**：联合插件要求适配包在 `flutter.plugin.platforms.ohos` 同时声明
  `pluginClass`（原生）与 `dartPluginClass`（Dart 平台实现）。pub.dev 的 1.0.0 只写了
  `pluginClass: GeocodingPlugin`，Flutter 不会把 `GeocodingPlatform.instance` 替换成
  `GeocodingOhos`，主包读到默认实现中的 null 后解引用。
- **判别**：异常文本必须与 geocoding 上下文（`GeocodingPlatform` / geocoding 调用栈 /
  `geocoding_ohos`）同时出现才归此坑；单独一个 `Null check operator used on a null value`
  可能是任何 Dart 空值错误，不得套用本修法。
- **修法**：给 `geocoding_ohos` 的 `pubspec.yaml` 补
  `dartPluginClass: GeocodingOhos`（与 `pluginClass` 并列），用
  `assets/adapters/geocoding_ohos/1.0.0` 锁定资产安装；通道名
  `flutter.baseflow.com/geocoding` 与原生类不变。
- **实测**：修复前 `logs/run1.txt` 两行 Null check；修复后 `logs/run3_geocoding_fix.txt`
  `count=5 country=中国 admin=北京市`，第一条 name 为北京市东城区台基厂头条与台基厂大街交叉口东180米。
- **可自动化**：是 —— 新增指纹 `runtime-geocoding-ohos-missing-dart-plugin-class`，
  并用负向测试保证普通空指针不被抢走（parse_errors self-test P27）。

### P-262 【真机】`record_ohos 1.0.0` 的 `hasPermission` 恒返回 true：未授权时 start 抛 `Cannot read property __proto__ of undefined`

- **现象**：首次安装后 `record.hasPermission()` 打印 `true`，紧接着 `start()` 抛
  `PlatformException(RecorderWrapper record, Cannot read property __proto__ of undefined, null, null)`。
  在系统麦克风弹窗点“允许”后不重装、只重启进程，同一段代码就能生成
  `/data/storage/el2/base/cache/probe_e_record.m4a`（31593 B）。
- **复现条件**：`record 6.1.2 + record_ohos 1.0.0`，宿主已声明
  `ohos.permission.MICROPHONE`（含 reason / usedScene），但尚未动态授权；重装会重置授权。
- **根因**：`record_ohos` 的 `MethodCallHandlerImpl.ets:83-84` 对 `hasPermission` 直接
  `result.success(true)`，从不查系统授权；原生创建 AVRecorder 时才因无权限失败，
  错误被包装成 `__proto__` 访问异常，Dart 侧看不出是权限问题。
- **判别**：日志里 `permission=true` 与 `RecorderWrapper record ... __proto__` 相邻出现，
  且系统授权后同一构建可录音，即可判定为权限状态误报，而不是录音编码失败。
- **修法**：不要相信插件的 `hasPermission`。在调用 `start()` 前用
  `abilityAccessCtrl.createAtManager().requestPermissionsFromUser(context, ['ohos.permission.MICROPHONE'])`
  自行申请并检查 `authResults[0].authResult === 0`；`module.json5` 的 requestPermissions
  必须带 `reason` 与 `usedScene`，否则 HAP 构建失败。
- **实测**：`logs/run1.txt`（未授权异常）、`logs/run2_after_grant.txt`（授权后
  `exists=true bytes=31593 current=0.0002 max=-159.9999`）；重装后 `logs/run3`/`run4` 异常复现。
- **可自动化**：是 —— 新增指纹 `runtime-record-ohos-mic-permission-not-granted`；
  探针把 `permission=true` 与 `__proto__` 异常作为组合断言（parse_errors self-test P28）。

### P-263 【真机】`flutter_downloader_ohos 1.12.0` 不支持 `showNotification=false`，且每次下载强制弹系统保存选择器

- **现象**：`enqueue(showNotification: false)` 立即返回 `task=null`；hilog 有
  `ohos does not support setting showNotification to false.`。改成 `true` 后，
  系统保存选择器弹出，选目录后任务成功（`task=324626407`）。
- **复现条件**：`flutter_downloader 1.12.1 + flutter_downloader_ohos 1.12.0`，
  release/AOT，本机 HTTP 源 `127.0.0.1:8898/probe.bin`。
- **根因**：`FlutterDownloaderPlugin.ets:328-333` 对 `!showNotification` 直接
  `result.error("8", ...)`；`:497-502` 每次 `enqueue` 都 `new picker.DocumentViewPicker(...).save(...)`
  取用户目录，不接受调用方给的 `saved_dir` 直接落盘；完成后 `:554-568` 先下到 tempDir
  再 `moveFileSync` 到用户目录。
- **判别**：看到 `task=null` 且原生日志含
  `ohos does not support setting showNotification to false` 即命中；不要误判为网络失败或
  权限问题（网络失败会在 `start` 回调里报错，不会在 enqueue 就返回 null）。
- **修法**：鸿蒙端固定传 `showNotification: true`；需要“静默下载到应用私有目录”时，
  不要用该插件的 `saved_dir` 语义，改用 `request.agent` 自行实现或 fork 适配包去掉选择器。
- **实测**：`logs/run4_download_true.txt`；落盘文件 16384 B，SHA-256
  `6a325823f6abf013f6f1f49176244e0c769e4787f4a8a486e5bbadc5304ddf50` 与 HTTP 源一致。
- **可自动化**：是 —— 新增指纹 `runtime-flutter-downloader-show-notification-false`
  （parse_errors self-test P29）。

### P-264 【真机】`gal 3.0.1 + gal_ohos 1.0.0` 方法名错配：`hasPermission` 无人接听，`hasAccess` 才有实现

- **现象**：`gal 3.0.1` 一调 `Gal.hasPermission()` 就抛
  `MissingPluginException(No implementation found for method hasPermission on channel gal)`，
  耗时 0 ms，后续 `putImageBytes` 根本没执行；同一探针把主包降回 `gal 2.3.3`（`Gal.hasAccess()`）后保存成功。
- **复现条件**：`bundle_probe_f_20261127`，`pubspec.yaml` 写 `gal: 3.0.1` + `gal_ohos: ^1.0.0`，
  release/AOT，HarmonyOS 7.0.0.115 / API 26（gal 3.0.1 负向）；
  gal 2.3.3 的成功证据在 OpenHarmony 7.0.0.109 / API 26。探针 `lib/main.dart` 的 `probeGal()` 先调权限再调保存。
- **根因**：`gal 3.0.1` 的 `lib/src/gal.dart:83-84` 走 `hasPermission`、
  `:108-109` 走 `requestPermission`；`gal_ohos 1.0.0` 的 `GalOhosPlugin.ets:49-56`
  只 `case 'hasAccess'/'requestAccess'`，其余 `result.notImplemented()`。
  通道名两边都是 `gal`，所以不是通道没注册，而是**方法名分代**。
- **判别**：异常文本必须同时出现 `method hasPermission`（或 `requestPermission`）与 `channel gal`；
  其他通道的 `MissingPluginException` 归 `dart-missing-plugin`，不得套用本条。
- **修法**：锁 `gal 2.3.3 + gal_ohos 1.0.0`（`hasAccess/requestAccess` 与原生 case 一致）；
  或 fork `gal_ohos` 增加 `hasPermission/requestPermission` 两个 case。不要只升主包到 3.x。
- **实测**：`logs/run6_gal3_mismatch.txt`（HarmonyOS 7.0.0.115，3.0.1 报 `hasPermission` 缺失）；
  `logs/run2.txt`（OpenHarmony 7.0.0.109，2.3.3 `hasAccess=true`，系统保存框点允许后 `putImageBytes::OK`）。
- **可自动化**：是 —— 指纹 `runtime-gal-ohos-method-name-mismatch`（parse_errors 自检 P33）。

### P-265 【真机】`printing_ohos 1.0.1` 在 API 26 调用已删除的 `print.cancelPrintJob`，HAP 构建失败

- **现象**：`flutter build hap --release` 在 ArkTS 编译阶段失败：
  ```text
  Property 'cancelPrintJob' does not exist on type 'typeof print'
  At PrintingJob.ets:144
  ```
  与 Dart 代码、签名、依赖解析无关，删掉该调用后同一工程 52 s 构建通过。
- **复现条件**：`printing 5.15.1 + printing_ohos 1.0.1`，API 26 SDK（`compatibleSdkVersion: 26.0.0`），
  release/AOT；`PrintingJob.cancelJob()` 里调用 `print.cancelPrintJob(this.printingJobId)`。
- **根因**：API 26 的 `@ohos.print.d.ts` 已移除 `cancelPrintJob`；适配包按旧 SDK 写的取消路径没有版本分支。
- **判别**：报错类型必须是 `typeof print` 且方法名为 `cancelPrintJob`；普通的
  `Property 'xxx' does not exist` 归 `arkts-syntax`，不得套用本条。
- **修法**：用 `assets/adapters/printing_ohos/1.0.1` 锁定资产，或手工移除该调用并保留
  `printingJobId = null` 与 `onCompleted(this, false, message)`。**取消能力降级为本地回调**，
  不会真正撤销系统打印任务；打印启动与 `onJobStateChanged` 路径不变。
- **实测**：未打补丁时 `flutter build hap --release` exit 1，日志
  `logs/build_print_cancel_removed.txt` 第 1220 行报同一句 `typeof print` / `:144:13`；
  恢复补丁后同一工程 exit 0，并拉起系统打印面板（`logs/run5_print_permission.txt`、
  `logs/shot_print_dialog.jpeg`）。
- **可自动化**：是 —— 指纹 `build-print-ohos-api26-cancel-removed`（parse_errors 自检 P30）。

### P-266 【真机】`printing` 未声明 `ohos.permission.PRINT`：printkit 返回 201，Dart Future 挂起而不是报错

- **现象**：`Printing.layoutPdf()` 25 s 后 `TimeoutException`，Dart 侧没有任何异常；
  hilog 同时出现：
  ```text
  printkit: CheckPermission ... Current tokenId permission is -1
  printkit: no permission to access print service, ErrorCode:[201]
  ```
- **复现条件**：`printing 5.15.1 + printing_ohos 1.0.1`，release/AOT；宿主
  `entry/src/main/module.json5` 未声明 `ohos.permission.PRINT`。
- **根因**：`PRINT` 是 `system_grant`（normal 级，支持 2in1），安装即授予，但**必须写进宿主
  module.json5**；launch 打印服务的 token 没有该权限时 printkit 直接拒绝，适配包没有把失败
  转成 `result.error`，Dart Future 永远 pending。
- **判别**：日志必须出现 `no permission to access print service` 与 `ErrorCode:[201]` 的组合；
  若报 `MissingPluginException` 说明是通道没注册，不是权限问题。
- **修法**：在宿主 `module.json5` 的 `requestPermissions` 补
  `{"name": "ohos.permission.PRINT"}`，重新构建安装；随后 `layoutPdf` 能拉起系统打印面板。
- **实测**：未声明权限时 `-t lib/run4.dart` 运行，`logs/run4_no_print_permission.txt`
  第 4565-4572 行出现 `Current tokenId permission is -1`、`no permission to access print service,
  ErrorCode:[201]`、`E_PRINT_NO_PERMISSION`，Dart 在 25 s 后 `TimeoutException`；
  补权限后 `logs/run5_print_permission.txt` 拉起面板，截图 `logs/shot_print_dialog.jpeg`
  （`PROBE F PRINT OK` + `Print to PDF`）。
- **可自动化**：是 —— 指纹 `runtime-print-ohos-permission-201`（parse_errors 自检 P31）。

### P-267 【真机】`audio_streamer_ohos 0.0.2` 不申请麦克风权限：未授权时 AudioCapturer 初始化失败，不是采样率问题

- **现象**：未授予 `ohos.permission.MICROPHONE` 时，48000 Hz 也一样失败：
  ```text
  AudioCapturer: [comm][InitAudioStream]SetAudioStreamInfo failed
  AudioCapturer: [CreateCapturer]capturer is nullptr
  AudioCapturer: [SendCapturerCreateError] ... errorCode:-62980116
  ```
  Dart 侧只看到空的 `audioStream`，`actualSampleRate` 4 s `TimeoutException`，没有权限类异常。
- **对照**：同一入口用 `atm perm -g -i <tokenId> -p ohos.permission.MICROPHONE` 授权后，
  48000 Hz 收到 296 chunks / 284160 samples，44100 Hz 收到 297 chunks / 261954 samples，
  两条都 `error=none`。所以 **-62980116 是权限缺失，不是 44100 不被支持**。
- **复现条件**：`audio_streamer 5.0.0 + audio_streamer_ohos 0.0.2`，release/AOT，
  HarmonyOS 7.0.0.115 / API 26 / PC；宿主未声明或未动态授予 `MICROPHONE`。
- **根因**：`AudioStreamerPlugin.ets:59-68` 只校验 sampleRate 范围就调用
  `audio.createAudioCapturer`（`:76-98`），没有任何 `requestPermissionsFromUser`；
  无权限时音频服务在 `SetAudioStreamInfo` 阶段返回通用码 -62980116，
  插件也没有把创建失败转成 EventChannel error。
- **判别**：同一次会话里 44100 与 48000 都报 `SetAudioStreamInfo failed` + `-62980116`，
  授权后同一入口两个采样率都成功 → 权限问题。只有单一采样率失败且换码，
  才按采样率/格式兼容问题另立条目。
- **修法**：宿主 `module.json5` 声明 `ohos.permission.MICROPHONE`（含 `reason` / `usedScene`），
  Ability 启动时 `requestPermissionsFromUser` 并检查 `authResult === 0` 后再 start；
  不要用「固定 48000」绕权限问题。
- **实测**：`logs/run8_audio_no_mic.txt`（未授权，48000 失败、chunks=0）；
  `logs/run9_audio_rates_mic.txt`（授权后 48000/44100 均成功）；早前
  `logs/run3_audio48k.txt` 的 48000 成功可作复跑对照。
- **可自动化**：是 —— 指纹 `runtime-audio-streamer-missing-mic-permission`（parse_errors 自检 P32）。

### P-268 【真机】【自检/审计】`flutter_timezone_ohos 1.0.0` 两侧通道名不一致，且 Dart SDK 上界 `<3.0.0`：修好原生侧反而让包内 API 全部 `MissingPluginException`

- **现象**：1.0.0 的 ArkTS 已注册 `flutter_timezone`，包内 `FlutterNativeTimezone`
  却仍向 `flutter_timezone_ohos` 发消息。用它自己的示例页取时区会抛
  `MissingPluginException(No implementation found for method getLocalTimezone on channel flutter_timezone_ohos)`；
  同时 `pubspec.yaml` 写 `sdk: '>=2.19.6 <3.0.0'`，Dart 3 工程在 `pub get` 阶段直接拒绝解析。
- **复现条件**：`flutter_timezone_ohos 1.0.0`（路径依赖或 pub 依赖均可），Dart 3.x；
  ArkTS 通道为 `flutter_timezone`，Dart 通道为 `flutter_timezone_ohos`。
- **根因**：上游 `flutter_timezone 1.0.3–5.1.1` 全部使用 `MethodChannel('flutter_timezone')`，
  1.0.0 只改了原生侧，包内 Dart API 没跟着改，形成「原生实现存在但包自己调不到」的半修复；
  SDK 上界又停留在 Dart 2，两个缺陷叠加后无论走上游 API 还是包内 API 都不可用。
- **判别**：异常里的通道名必须是 `flutter_timezone_ohos`，且同一工程上游
  `FlutterTimezone.getLocalTimezone()` 与包内 `FlutterNativeTimezone.getLocalTimezone()`
  至少一条失败；若两条都报 `flutter_timezone`，说明是插件未注册，不是本条。
- **修法**：用 `assets/adapters/flutter_timezone_ohos/1.0.1`，或手工把 Dart 通道改成
  `flutter_timezone` 并把 `sdk` 上界放宽到 `<4.0.0`；方法名与返回值契约不变。
- **实测**：修复后 HarmonyOS 7.0.0.109 / API 26 / PC 真机 F01–F05 全 PASS：
  上游与包内两条路径都得到 `Asia/...`，`getAvailableTimezones()` 返回非空，`status=ok`；
  证据 `benchmarks/results/bench-20261127-plugin_tz/plugin_flutter_timezone_ohos/features.json`。
  负向断言由 `apply_adapter_asset.mjs` A10 覆盖：只改 Dart 一侧时 `missing` 必须命中。
- **可自动化**：是 —— A10 `通道一致性`（同一资产 Dart 通道必须被 ArkTS 实现）。

### P-269 【真机】`isar_community 3.4.1` 不支持 `ohos_arm64`：`l2_rain` 在 `runApp()` 之前中断，8 条 UI 用例全灭

- **现象**：HAP 构建、安装、冷启都成功，但界面一直停在 `Test starting...`；
  8 条功能用例全部 FAIL，异常统一为：
  ```text
  IsarError: Unsupported processor architecture "ohos_arm64".
  Please open an issue on GitHub to request it.
  ```
- **复现条件**：`l2_rain`（Isar 持久化）在 HarmonyOS 7 / API 26 / PC 真机 release 构建；
  `isar_community 3.4.1 + isar_community_flutter_libs 3.4.1`，`main()` 中 `Isar.open()` 早于 `runApp()`。
- **根因**：`isar_community-3.4.1/lib/src/native/isar_core.dart:218-236` 的 `Abi.localName`
  只枚举 android/macos/linux/windows，`Abi.ohosArm64` 落到 `default` 抛错；
  `isar_community_flutter_libs-3.4.1` 也没有 `ohos/` 目录或 `libisar.so` 的 arm64 变体。
  这不是 UI 选择器或网络问题，而是原生库在该 ABI 上根本不存在。
- **判别**：日志必须出现 `Unsupported processor architecture "ohos_arm64"`；
  若只是 `MissingPluginException` 或数据库文件权限错误，不得套用本条。
- **修法**：换用支持 OHOS 的存储实现（如关系型/键值库的鸿蒙适配包），
  或为 `isar_community` 自建 `ohos_arm64` 的 `libisar.so` + `Abi.ohosArm64` 分支；
  **不能**靠改 UI 用例或放宽断言让它「通过」。
- **实测**：`benchmarks/results/bench-20261127-l2_rain/l2_rain/features.json`
  记录 `total=8 passed=0 failed=8`，每条 `detail` 都带同一句 IsarError；
  HAP 构建成功，证明阻塞点在运行时初始化而非编译。
- **可自动化**：部分 —— 可静态扫描依赖树中的 `isar_community` 并直接判 BLOCKED；
  原生实现缺失本身无法由适配脚本自动生成。

### P-270 【自检/审计】oh-flutter 的 `flutter pub get --offline` 版本求解失败仍返回 0：只看退出码会把「依赖没解析」误报成「探针不可用」

- **现象**：`flutter pub get --offline` 退出码 0，终端只有一行「因为依赖约束无法解析」的提示；
  随后 `flutter test integration_test/...` 报
  `cannot run without a dependency on "package:integration_test"`，
  看起来像探针脚本坏了，实际是依赖从未写进 `package_config.json`。
- **复现条件**：oh-flutter 3.50.0+ohos-1.3.2；本机 pub 缓存来自镜像
  `pub.flutter-io.cn`，但 `PUB_HOSTED_URL` 未设置，`--offline` 在 `pub.dev` 命名空间下求解失败。
- **根因**：该工具链版本在离线求解失败时错误地以 0 退出；`e2e_probe` 旧实现只检查
  `pub.ok`，没有复核 `package_config.json` 是否真的包含 `integration_test`。
- **判别**：`pub get` 退出码为 0 但 `.dart_tool/package_config.json` 缺
  `integration_test`，且测试阶段报 `cannot run without a dependency on`；
  若 `package_config.json` 存在该包而测试仍报错，属于别的问题。
- **修法**：`e2e_probe` 先从既有 `package_config.json` 的 `rootUri`
  推断镜像并仅在 `PUB_HOSTED_URL` 未设置时回填，再以 `package_config.json`
  是否含 `integration_test` 作为唯一成功判据（见 `inferHostedUrl` / `packageConfigHasPkg`）。
- **实测**：`node scripts/e2e_probe.mjs --self-test` 的 T24 覆盖四种输入
  （镜像可推断、无镜像、坏 JSON、缺包），全部按预期判否；加入判据后
  `plugin_flutter_timezone_ohos` 5/5 探针正常跑完。
- **可自动化**：是 —— T24（`package_config` 真判据 + 镜像推断负向）。

### P-271 【自检/审计】HarmonyOS 主机上 `path_provider_foundation 2.6.0` 带入 `objective_c` build hook，`flutter build hap` 卡 5 分钟锁超时

- **现象**：`flutter build hap --release` 连续两次在约 5 分钟后失败：
  ```
  Could not acquire the lock to <proj>/.dart_tool/hooks_runner/shared/objective_c/.lock.
  Target build_hooks failed: TimeoutException after 0:05:00.000000
  ```
  与音频插件本身无关，进程根本没有进入 ArkTS 编译阶段。
- **复现条件**：HarmonyOS PC 主机（ohos-arm64）；`path_provider 2.1.6` 默认求解到
  `path_provider_foundation 2.6.0`，后者新增 `objective_c` 依赖，其 native build hook
  在本机需要 objective-c 工具链，转而在 `.dart_tool/hooks_runner/shared/objective_c/.lock` 上互锁超时。
- **根因**：`path_provider_foundation 2.6.0` 引入 `objective_c` 的 build hook（`code_assets`/`hooks`），
  该 hook 在 HarmonyOS（非 Apple）主机上无法完成，且锁文件不会被释放，导致每次构建干等 5 分钟。
  锁目录残留会让后续构建继续命中同一把锁。
- **判别**：构建日志出现 `hooks_runner/shared/objective_c/.lock` +
  `TimeoutException after 0:05:00`；`flutter pub deps` 能看到 `objective_c`；
  删掉该锁目录后重建仍复现（说明是每次新起 hook 再互锁，不是脏文件）。
- **修法**：把 `path_provider_foundation` 钉到不依赖 `objective_c` 的 `2.4.0`，并显式标注 overrides；
  pin 之前先清 `.dart_tool/hooks_runner/shared/objective_c` 残留锁：
  ```yaml
  dependency_overrides:
    path_provider: 2.1.6
    path_provider_foundation: 2.4.0
  ```
  ```python
  import shutil; shutil.rmtree('.dart_tool/hooks_runner/shared/objective_c', ignore_errors=True)
  ```
  然后 `flutter pub get --offline`（此时 `objective_c`、`code_assets`、`hooks` 等被移除），构建恢复正常。
- **实测**：`flutter pub get --offline` 后依赖树剔除 `objective_c 9.6.4`；
  `flutter build hap --release` 由「5 分钟锁超时失败」变为 62.9s 成功出 24.0MB 签名 HAP；
  安装启动后音频探针 `PROBE:` 序列完整（见
  `benchmarks/results/bench-20261127-plugin_audio/audio-probe/` 的
  `build-fail-objective_c.txt` 与 `build-success.txt`）。
- **可自动化**：部分 —— 可由构建日志指纹命中 `objective_c .lock` + `TimeoutException after 0:05:00`
  给出「钉 path_provider_foundation <2.6.0」的修复建议；具体版本选择仍由人确认。

### P-272 【真机】`ohos.permission.GET_WIFI_PEERS_MAC` 是 system_basic：普通签名 HAP 安装被 `9568289` 拒绝，读取当前 Wi-Fi 只需要 `GET_WIFI_INFO`

- **现象**：`network_info_plus_ohos` 的 README 建议在 `module.json5` 同时声明
  `INTERNET` 与 `GET_WIFI_PEERS_MAC`；照做后 `hdc install` 失败：
  ```
  code:9568289 error: install failed due to grant request permissions failed.
  PermissionName: ohos.permission.GET_WIFI_PEERS_MAC
  ```
  HAP 构建和签名都成功，失败只发生在安装阶段的权限授予。
- **复现条件**：HarmonyOS PC 7.0.0.109 / API 26，`devecocli signature generate` 生成的
  普通 debug profile（`"acls":{}`）；`requestPermissions` 含
  `ohos.permission.GET_WIFI_PEERS_MAC`。
- **根因**：该权限在 `PermissionDefinitions.json` 中是
  `"availableLevel":"system_basic"`，普通签名 profile 没有对应 ACL，系统拒绝授予；
  而读取当前连接 SSID/BSSID/IPv4 使用的是 `GET_WIFI_INFO`（`availableLevel":"normal"`），
  不需要 PEERS_MAC。
- **判别**：安装日志出现 `9568289 ... grant request permissions failed` 并点名权限；
  对照 SDK `toolchains/lib/PermissionDefinitions.json` 的 `availableLevel`，
  为 `system_basic`/`system_core` 的就是签名侧无 ACL，不是权限拼写错误。
- **修法**：从 `requestPermissions` 移除 `GET_WIFI_PEERS_MAC`，只保留
  `ohos.permission.INTERNET` + `ohos.permission.GET_WIFI_INFO`；需要扫描周边 AP 的
  系统应用才申请 PEERS_MAC。改完重新 `flutter build hap` 再安装。
- **实测**：移除后同一 HAP `install bundle successfully`；探针 7 个方法全部返回，
  BSSID 仍可读出 `f2:06:06:55:dd:4a`（见
  `benchmarks/results/bench-20261127-plugin_wifi/network-info-probe/`）。
- **可自动化**：是 —— 可静态比对 `requestPermissions` 与 `PermissionDefinitions.json`，
  对 `availableLevel != normal` 且签名 profile 无 ACL 的项在构建前告警。

### P-273 【真机】`flutter_barcode_scanner_ohos 1.0.0` 取消扫描不回传结果：Dart `scanBarcode()` 永远挂起

- **现象**：调 `FlutterBarcodeScanner.scanBarcode(...)` 弹出原生扫描框，点「取消」后界面关闭，
  但 Dart 侧 Future 既不完成也不抛错；探针 20s 超时，日志只有
  `[PROBE +26356ms] T2 ... 结果回传 FAIL`。
- **复现条件**：HarmonyOS PC 7.0.0.109 / API 26；`flutter_barcode_scanner_ohos 1.0.0` 原包；
  `ScannerView.cancel()` 只做 `release()`，只有识别命中时才 `result.success(...)`。
- **根因**：`cancel()` 没有回传 `MethodResult`，而 Dart 侧等待的是同一个 result；
  Android 实现取消时返回 `-1`，鸿蒙实现漏了这一步。
- **判别**：原生弹窗已关闭、无 `MissingPluginException`、Dart Future 仍 pending；
  `hilog` 里无对应 `result.success` 调用记录。与「插件未注册」的区别是弹窗能正常起来。
- **修法**：新增 `finish(value)` 单次回传保护，`cancel()` 里 `finish('-1')`；命中路径也走 `finish()`
  避免取消定时器二次回传。实测改后 8.9s 返回 `r="-1"`。
- **实测**：`benchmarks/results/bench-20261127-plugin_barcode_scan/barcode-probe/`，
  `observed.txt` 尾部 `T2 flutter_barcode_scanner_ohos 取消回传 PASS value=r=-1`，
  `DONE lab43 ok=9 partial=0 fail=0 skip=0`。
- **可自动化**：是 —— 探针断言「取消后 N 秒内 Future 必须完成且值为 -1」，超时即红。

### P-274 【真机】`qr_code_scanner_ohos 1.0.0` 的 EventHub 把参数数组整体传给回调：`resumeCamera` 挂起、`hasPermissions` 恒为 false

- **现象**：三个方法通道表现异常但互不相干：`controller.resumeCamera()` 不返回；
  `controller.hasPermissions` 永远 `false`（系统权限其实已授予）；
  `pauseCamera()` 无回传。
- **复现条件**：HarmonyOS PC 7.0.0.109 / API 26；`qr_code_scanner_ohos 1.0.0` 原包；
  挂载 `QRView` 后依次调 `getCameraInfo/pauseCamera/stopCamera/resumeCamera`。
- **根因**：三处叠加。①`EventHub.onPauseCamera/onChangeScanArea/onInvertScan` 用
  `(...args: Any)` 接事件再把整个数组传给 `callBack`，而回调声明的是单参数；
  ②`QrCodeViewManager` 的 `resumeCamera` 没把 `MethodResult` 交给 `emitResum`，
  原生侧拿不到回传对象；③`OhosQrCodeView` 只在授权被拒时 `invokeMethod(ON_PERMISSION_SET)`，
  已授权路径与 `onStartScan` 都不补发，Dart 侧 `hasPermissions` 没有更新来源。
- **判别**：`resumeCamera` 超时但相机预览正常；`hilog` 无异常栈；
  Dart 侧 `hasPermissions=false` 与系统「已授权」矛盾。三者同时出现即为本条，
  不是权限没给。
- **修法**：回调改单参数；`emitResum(context, result)` 透传；`pauseCamera` 两条分支都
  `result.success(null)`；新增 `notifyPermissionState()` 在已授权、刚授权、`onStartScan`
  三处调用。实测 T1a–T1i 全 PASS。
- **实测**：同上 `benchmarks/results/bench-20261127-plugin_barcode_scan/barcode-probe/`，
  `observed.txt` 中 `T1c hasPermissions=true`、`T1f pauseCamera PASS`、`T1h resumeCamera PASS`。
- **可自动化**：是 —— 探针断言「QRView 创建后 10s 内 resumeCamera 必须返回且 hasPermissions=true」。

### P-275 【真机】HarmonyOS PC 单摄机型没有 1920x1080 预览档位、也没有后摄：扫码插件直接抛错或 `7400101 args parse error`

- **现象**：`flutter_barcode_scanner_ohos` / `qr_code_scanner_ohos` 在 PC 上打开扫描界面黑屏或初始化失败；
  `hilog` 出现 `GetSupportedModes args parse error`、`errorCode 7400101`，
  或 `createPreviewOutput` 抛错导致整段初始化中断。
- **复现条件**：MNTXM-24B（只有 1 枚相机，`cameraPosition=2` 即 FRONT，无闪光灯），
  两个插件原包都用 `find(1920x1080)` 取预览档位、都默认按「后摄」查找设备。
- **根因**：机型没有 1920x1080 档位时 `find` 返回 `undefined` 仍被传入
  `createPreviewOutput`；默认找后摄得到 `undefined` 后再调
  `getSupportedSceneModes(undefined)` 触发参数解析失败。
- **判别**：`hilog` 里先有 `camera[0] position=2` / `cameras count=1`，随后
  `7400101`；不是权限问题（权限已授予，预览 XComponent 已创建）。
- **修法**：预览档位缺失时回退「宽高比最接近 16:9」的档位；请求位置不存在时回退 `cameras[0]`；
  档位仍为空则提前 `return`，不把 `undefined` 传下去。
- **实测**：回退后预览出画面（`screen-final-modal.jpeg` 为实时桌面画面），
  帧按 NV21 交给 ScanKit 不再报解码错误；见 `hilog-nv21-decode-accepted.txt`。
- **可自动化**：是 —— 静态断言「传给 createPreviewOutput 的 profile 必须判空」，
  运行期断言「initCamera 返回后必须 commit 成功」。

### P-276 【自检/审计】`qr_code_scanner_ohos` 的 `hasBackCamera` 恒等于 `hasFrontCamera`

- **现象**：单前摄 PC 上 `getSystemFeatures()` 返回 `hasFrontCamera=true hasBackCamera=true`，
  与实际只有一枚前摄不符。
- **复现条件**：`OhosQrCodeView` 中 `const hasBackCamera = this.cameraService?.hasCamera();`；
  `CameraService.hasCamera(type: string = 'front')` 的默认值是 `front`。
- **根因**：默认参数是 `front`，所以「查后摄」实际查的是前摄，两个布尔值永远相同。
- **判别**：对比 `camerasDevices` 长度与 `getSystemFeatures` 输出；单位置设备上两个标志同为 true 即命中。
- **修法**：显式 `hasCamera('back')`。改后同一设备返回
  `hasFrontCamera=true hasBackCamera=false`。
- **实测**：`observed.txt` 中 `T1e getSystemFeatures hasFlash=false hasFrontCamera=true hasBackCamera=false`。
- **可自动化**：是 —— 断言「单摄设备的 hasFrontCamera 与 hasBackCamera 不得同时为 true」。

### P-277 【真机】HarmonyOS PC 上 `$SHELL` 指向 App 沙箱内 bash：hvigor 派生 `ohpm install` 失败，所有 `flutter build hap` 停在 `00306053`

- **现象**：`flutter build hap --release` 在 `assembleHap` 阶段立刻失败，hvigor 只打印
  `ERROR: 00306053 Specification Limit Violation / Error Message: ohpm install failed.`
  并建议「检查网络、仓库地址、包名版本」。同一目录手工执行
  `ohpm i --all --target_path <project>/ohos/.hvigor/dependencyMap` 却 `install completed`。
- **复现条件**：`SHELL` 被设为沙箱内绝对路径（实测
  `/data/storage/el1/bundle/libs/arm64/bash/bin/bash`），该路径对普通进程不可执行。
- **根因**：hvigor 的 `run-command-util.js` 用
  `spawnSync(process.env.SHELL, ['-c', cmd], { env: process.env })` 执行 `ohpm install`。
  `$SHELL` 不可执行时 `spawnSync` 返回 `status=null`，hvigor 把它统一报成
  `ohpm install failed` —— 错误信息里没有任何 SHELL 线索。
- **判别**：`test -x "$SHELL"` 为假；或 `"$SHELL" -c 'echo ok'` 返回 126。
  再用同一 `ohpm ... --target_path` 命令在工程 `ohos/` 下手工执行，成功即命中本条目。
- **修法**：构建前把 `SHELL` 归一为 `/bin/sh`。`run_pipeline.mjs` 现在启动时调用
  `normalizeShellEnv()` 并在 `pipeline.json.env.shell` 留下
  `{value, changed, previous, reason}`；`doctor.mjs` 的 `env.vars.shell` 会在
  `$SHELL` 不可执行时判 critical fail。
- **实测**：同一台机器同一份代码，`SHELL=/bin/sh` 后：
  `l2_vernet` 392.7s 出 `entry-default-signed.hap (33.9MB)`；
  `l3_gallery` 154.6s 出 `entry-default-signed.hap (137.5MB)`。
  反向验证：把 `SHELL` 设成 `/nonexistent/sandbox/bash` 跑流水线，
  `env.shell={changed:true, previous:/nonexistent/sandbox/bash, value:/bin/sh}` 且 `buildGate=true`。
- **可自动化**：是 —— `isUsableShell()` + `env.vars.shell` 断言 + U24 负向单测。

### P-278 【真机】`patch_abi_mapping` 的 fork 只复制 `lib/pubspec/LICENSE`：Android 插件类校验失败，构建停在 “doesn't have a main class”

- **现象**：对 `jni 1.2.1` 打 `ohosArm64` ABI 映射后重跑 `flutter build hap`，构建立刻失败：
  `The plugin 'jni' doesn't have a main class defined in
  <project>/.flutter-ohos/forks/jni/android/src/main/java/com/github/dart_lang/jni/JniPlugin.java
  or .../JniPlugin.kt. This is likely due to an incorrect androidPackage ...`
- **复现条件**：`jni` 的 `pubspec.yaml` 声明了 `flutter.plugin.platforms.android.pluginClass=JniPlugin`，
  而 fork 目录里没有 `android/`。
- **根因**：算子为了"只复制编译必需项"用了 `FORK_COPY=['lib','pubspec.yaml','LICENSE']`；
  Flutter 在解析插件时按**声明**校验 Android 主类文件是否存在，缺目录即硬失败。
- **判别**：`ls <project>/.flutter-ohos/forks/<pkg>` 里没有 `android/`，而该包 pubspec 声明了 android 插件。
- **修法**：`FORK_COPY` 补上 `android/ios/macos/windows/linux/web/ohos` 平台目录
  （`hook/` 仍不复制：算子只补 ABI 映射，不让 fork 额外触发原生资产构建）。
- **实测**：补目录后同一工程不再报主类错误，继续走到 AOT 阶段。
  自检 A7 断言 `FORK_COPY` 含全部平台目录且不含 `hook`。
- **可自动化**：是 —— A7。

### P-279 【真机】`cnativeapi 0.6.2` 的 build hook 在 OHOS 上按 Linux 目标跑 `pkg-config gtk+-3.0`：`sentry_flutter 10.7` 系工程直接构建失败

- **现象**：`flutter build hap --release` 在 native assets 阶段失败：
  `Building assets for package:cnativeapi failed.`
  `Bad state: pkg-config --cflags gtk+-3.0 x11 xi failed; install the GTK 3, X11 and Xi development packages.`
  → `Target build_hooks failed` → `Failed to compile application for the Ohos.`
- **复现条件**：依赖树里出现 `jni`（`sentry_flutter 10.7.x` 或 `shared_preferences_android`
  会带入）→ `jni` 依赖 `nativeapi` → `cnativeapi`，其后者的 `hook/build.dart`
  对 `OS.linux` 分支无条件执行 GTK/X11 的 `pkg-config`，OHOS 目标被当成 Linux。
- **判别**：`flutter pub deps --style=compact | grep -E 'jni|cnativeapi'`；
  构建日志出现上面两行；把 `flutter config --no-enable-native-assets` 后错误变成
  `Package(s) cnativeapi objective_c sqlite3 require the dart assets feature to be enabled`
  （即关掉原生资产也走不通）。
- **修法（当前结论）**：本机无 GTK3 开发包，且关掉原生资产会让 `sqlite3` 无法编译 ——
  **这类工程在 API 26 上判 T3，进 reserve 而非分母**；选型阶段先按 `jni` 过滤，
  避免把"上游原生资产 hook 不支持 OHOS"记成适配能力不足。
- **实测**：`l2_adguard`（`sentry_flutter 10.7.0`）卡在此处；
  同机 `l2_vernet`（drift/sqlite3，无 jni）与 `l3_gallery`（无原生资产依赖）均能出 HAP。
- **可自动化**：部分 —— `triage` 可对 `jni`/`cnativeapi` 打 `native-hook-unsupported` 标记。

### P-280 【真机】Flutter 3.29+ 移除 `flutter_gen` 合成包：老工程 analyze 从 0 涨到 393 error，构建前就被 G6 拦下

- **现象**：`l3_gallery`（BSD-3，7.8 万行，env `flutter ^3.13.0`）在本机 3.50 上
  `dart analyze lib` 报 **393 error**：88 条
  `Target of URI doesn't exist: 'package:flutter_gen/gen_l10n/...'`、
  300 条级联的 `Undefined class 'GalleryLocalizations'`、3 条
  `BottomAppBarTheme` 不能赋给 `BottomAppBarThemeData?`、1 条 const 列表连带。
- **复现条件**：工程的 `l10n.yaml` 依赖 SDK 合成包（没有把生成物落到 `lib/`），
  代码里 `import 'package:flutter_gen/gen_l10n/xxx.dart'`；本机 Flutter 3.50。
- **根因**：3.29 起不再生成合成包 `flutter_gen`；同时 3.29 把
  `BottomAppBarTheme` 更名 `BottomAppBarThemeData`。两者都是 SDK 版本漂移，与鸿蒙无关。
- **判别**：error 文件名/URI 全部指向 `package:flutter_gen/`，或错误信息里出现
  `BottomAppBarThemeData`；`flutter gen-l10n` 能在 `lib/l10n` 产出文件即命中。
- **修法**（两个确定性算子，不改业务逻辑）：
  1. `patch_l10n_synthetic.mjs`：把 `import/export 'package:flutter_gen/gen_l10n/X.dart'`
     改为 `package:<pubspec.name>/l10n/X.dart`，且要求目标目录已有生成文件才 apply；
  2. `patch_material_api_rename.mjs`：规则表驱动，只改构造调用（含 `const`），不动类型注解。
- **实测**：pristine 副本执行 `flutter gen-l10n` → 两个算子 `--apply`
  （l10n：88 文件 89 处；rename：2 文件 3 处）→ `dart analyze lib` **0 error**（316 条 info/warning）。
  同源工程打补丁后 `flutter build hap --release` 154.6s 产出 137.5MB signed HAP。
- **可自动化**：是 —— 自检 L1–L5、M1–M4 覆盖正负向与幂等。

### P-281 【真机】沙箱内 AF_UNIX bind 被拒：hdc server 起不来，所有"连设备"步骤报「无设备」

- **现象**：`hdc list targets` 恒为空；`devecocli device list` 报 `No active devices`；
  `hdc -m` 日志停在
  `SetUdsListen:279 bind uds addr fail! ret:-13` → `Initial:386 SetUdsListen failed`。
  外层看起来像"无线调试没开"，实际是**进程没权限建 Unix socket**。
- **复现条件**：Codex 一类沙箱会按目录放行 AF_UNIX。实测同一进程：
  `/tmp` → `EACCES(13)`；`$HOME` 与 `$HOME/.cache` → `EPERM(1)`；
  应用 cache 目录（`os.tmpdir()`）→ 可建。
  hdc 的 server socket 固定在 `/tmp` 一类系统路径，因此在沙箱内**永远起不来**。
- **判别**：`probeUnixSocket('/tmp')` 返回 `ok:false code:EACCES`；
  而 `node -e "net.createServer().listen(os.tmpdir()+'/x.sock')"` 成功。
- **修法**：hdc server 必须在**沙箱外**（同一账号的普通终端）启动一次：
  `hdc start`（或任意一次 `devecocli device list` 也会拉起它）；
  之后沙箱内客户端会走 TCP 回连，`hdc list targets` 恢复。
  设备侧参数可直接读 `param get persist.hdc.port`（实测 `tcp` 模式、端口 41973）。
- **实测**：`doctor` 新增 `env.sandbox.af_unix`：`/tmp ok=false code=EACCES`，
  `${os.tmpdir()} ok=true`；据此把"无设备"与"无线调试未开"区分开。
- **可自动化**：是 —— `probeUnixSocket()` + `env.sandbox.af_unix` 检查项。

### P-282 【真机】无 OHOS 实现的可选插件在 `runApp()` 前被 await：应用白屏（窗口在、首帧永不出现）

- **现象**：`l2_vernet` 装机启动后进程存活（`pidof` 有值）、窗口也创建了，但整窗纯白、一直不出首帧。
- **复现条件**：`main()` 里 `await NotificationService.initNotification();` 位于 `runApp()` 之前，
  而 `flutter_local_notifications` 没有 OHOS 实现。
- **根因**：插件调用抛 `MissingPluginException`（引擎日志里插件注册列表有 8 个插件、唯独没有它，
  随后出现 `MethodChannel# --> method not implemented`），异步 `main` 中断 →
  `runApp()` 未执行 → `FlutterNativeSplash.preserve()` 之后没人 `remove()` → 原生启动页白屏。
- **判别**：`hdc shell hilog -x | grep "Adding plugin"` 对比插件清单缺项；
  再用 `patch_optional_init.mjs` 的计划输出确认该包 pubspec 无 `ohos:` 平台声明。
- **修法**：把该 `await` 包进 `try/catch`，失败只 `debugPrint`（通知属可选能力，不应阻断启动）。
  算子要求「代码锚点 + 依赖无 ohos 实现」双证据同时成立才动手，且幂等（已包裹则跳过）。
- **实测**：修补后重装启动，首屏正常渲染（语言选择页）；`uitest dumpLayout` 对 Flutter 窗口
  仍返回 0 字节（语义树未暴露），改用 `snapshot_display` 截图核对。
- **可自动化**：是 —— `patch_optional_init.mjs` 自检 G1–G4。

### P-283 【真机】`uitest dumpLayout` 看不到 Flutter 语义树、`flutter test` 又连不上 VM Service：改用「编译成 App 入口的应用内自检」

- **现象**：① `uitest dumpLayout -p x.json` 恒产出 0 字节（`-i/-m/-b` 都试过），
  日志是 `ohos_semantics_bridge FillNodes` 报错；② `flutter test -d ohos-local` 报
  `no VM Service URI within 10 minutes, but the app process is still running`。
- **复现条件**：HarmonyOS PC + Flutter XComponent 窗口；hdc 只能经请求/响应式代理转发
  （沙箱内无法自建 UDS，`/data/hdc` 不可见）。
- **根因**：Flutter 的语义树不进系统控件树（外部探针看不到）；
  而 `flutter test` 需要 flutter_tools 与 App 的 Dart VM 建立调试连接（fport + 解析 Observatory URI），
  代理是短连接，长连接读不到 URI。
- **修法**：`e2e_app_probe.mjs` 把功能清单编译成 **App 入口**（`lib/e2e_main.dart`），
  在应用进程内遍历自己的 Element 树做断言、用 PointerEvent 做点击，
  结果 `print('[E2E] …')` 到 hilog，外部 `hdc shell hilog -x -e E2E` 设备侧过滤取回
  （`hdc shell` 不执行管道，见 P-284）。
  release 可用、不依赖 VM Service、不改业务代码。
- **实测**：`l2_vernet` 3/3 PASS（语言页 → 选 Deutsch 即时切德语 → Weiter 离开该页）。
  断言必须带重试（首屏渐进渲染）；`_pump` 不能裸 `await endOfFrame`（页面静止时无新帧会挂死）。
- **可自动化**：是 —— `e2e_app_probe.mjs` 自检 E1–E4。


### P-284 【真机】`hdc shell` 不执行管道/重定向：`hilog -x | grep` 恒为空

- **现象**：探针 8 秒内已打印 `[E2E]`，外部轮询 210 秒却一条没读到，三条功能全被判
  `E_PROBE_TIMEOUT`；`hilog -x` 整包回传每次 1.2~1.3MB，经 hdc 代理又慢又可能被截断。
- **复现条件**：`hdc shell "hilog -x | grep -a 'E2E'"` 返回空；同一时刻
  `hdc shell hilog -x` 的输出里能 grep 到 3 行。`hilog -x | head` 同样为空。
- **根因**：`hdc shell` 直接 exec 命令，不经过 sh；管道/重定向参数被当成目标命令的参数。
- **修法**：用 hilog 自带的设备侧过滤 `hilog -x -e E2E`，只回传命中行；轮询间隔 2s。
- **实测**：l3_gallery 改用 `-e` 后单次回传从 1.3MB 降到 2KB，F01–F03 全部取回并通过。
- **可自动化**：是 —— `e2e_app_probe.mjs` 的 `pollProbeLog` 固定使用 `-e E2E`。

### P-285 【真机】合成 PointerDown/Up 点桌面 InkWell 会死锁主 isolate：改用 SemanticsAction.tap

- **现象**：F02 点卡片后 90s 无任何输出，进程存活但 `top` 显示 0% CPU、状态 S；
  同一坐标用系统 `uinput -T -c` 真点可正常进入 Shrine 登录页。
- **复现条件**：在 App 进程内直接调用 `GestureBinding.instance.handlePointerEvent` 注入
  down→up；touch 与 mouse 两种 `PointerDeviceKind` 都能复现。目标是无障碍节点存在 tap 动作的 `InkWell`。
- **根因**：桌面窗口下合成指针事件会卡住引擎/平台的同步路径；App 本身的导航与渲染正常，
  属于探针注入方式不可用，不是被测应用的缺陷。
- **修法**：先 `SemanticsBinding.instance.ensureSemantics()`，遍历语义树找 label 命中且带
  `SemanticsAction.tap` 的节点，`performAction(id, SemanticsAction.tap)`；找不到节点才回退指针。
- **实测**：gallery「Shrine」卡片语义点击 → SHRINE 页 839ms PASS，返回首页 638ms PASS。
- **可自动化**：是 —— 自检 E11 断言生成代码包含语义点击且保留指针回退。

### P-286 【自检/审计】探针 catch 内 `substring(0,120)` 对短消息抛 RangeError，整个探针静默中止

- **现象**：某条断言失败后没有 FAIL 行，只剩心跳；hilog 出现
  `[E2E] FATAL RangeError (end): Invalid value: Not in inclusive range 0..20: 120`。
- **根因**：`reason = e.toString().substring(0, 120)` 在错误信息短于 120 字符时抛 RangeError，
  异常发生在 catch 内且未被捕获，`main` 直接结束（心跳 Timer 仍存活，造成"没死"的假象）。
- **修法**：先判 `reason.length > 120` 再截断；`main` 外层加 FATAL 兜底并落日志。
- **实测**：修复后 F02 正常输出 `FAIL` 行；gallery 随后 3/3 PASS。
- **可自动化**：是 —— 自检 E13/E14 断言 FATAL 兜底与长度保护存在。

### P-287 【真机】路由 push 后旧页面仍在 Element 树里：不能用 textNotExists 断言「离开首页」

- **现象**：F02 点 Shrine 后 `textExists: SHRINE` 已满足，但 `textNotExists: 图库`
  重试 6 秒仍命中，F02 被判 FAIL（实际导航成功）。
- **根因**：Navigator push 后保留上一路由的 Element（offstage），探针遍历的是整棵 Element 树，
  不是可见区域；全树文本断言会把「仍在树上」误判成「仍在屏幕上」。
- **修法**：路由类断言只断言新页面特征（标题/控件数）；需要可见性时用语义树可见节点或命中测试，
  不要用全树 `textNotExists`。
- **实测**：去掉该断言后 gallery F02 839ms PASS、F03 638ms PASS。
- **可自动化**：部分 —— 清单约定 + 探针提供 `textExists`；`textNotExists` 仅在页面内状态切换时使用。

### P-288 【自检/审计】`dart-sdk-url.ohos` 把 tag 的 `+` 写成 `%252B`：AtomGit 三档 har 全部 404

- **现象**：macOS 上 `3.50.0+ohos-1.0.0` 跑 `flutter precache --ohos` 时三档引擎工件都下载失败，
  Flutter 只回 `Failed to download ...` 或退出码 1，`flutter test` 第一步就断，看起来像工程问题。
- **复现条件**：SDK 的 `bin/internal/dart-sdk-url.ohos` 里出现 `3.50.0%252Bohos-1.0.0`；
  `ohosArtifactStatus()` 在版本含 `+` 时会报 `brokenUrls=1`。
- **根因**：AtomGit 的 releases/download 路由对路径里的 `+` 解码两层：URL 里写 `%252B` 会被再解成
  `%2B` 当普通字符，最终 404；当前可用写法是单层 `%2B`。
- **判别**：`grep %252B bin/internal/dart-sdk-url.ohos` 有命中；把 `%252B` 改成 `%2B` 后
  同一个 URL 能 200。
- **修法**：`node "$SKILL_DIR"/scripts/fix_flutter_sdk.mjs --apply`（改前备份到 `.flutter-ohos-backups/`，
  随后自动 `flutter precache --ohos`）；或手工替换后重跑 precache。
- **实测**：自检命令 `node scripts/shared/utils.mjs --self-test` → U27 `broken=1 noPlus=0`；
  `node scripts/fix_flutter_sdk.mjs --self-test` → S2 `fixed=2 noPlus=no-plus already=already-single-encoded`。
- **可自动化**：是 —— U25–U29（状态检测）+ S2（改写幂等与负向）+ doctor D21（缺 har → critical）。

### P-289 【自检/审计】补 `SemanticsRole.slider => _unimplemented` 编译能过，debug 下语义节点直接抛错

- **现象**：给 3.50.0+ohos-1.0.0 的穷尽 switch 补 `_unimplemented` 后 `flutter build hap --release` 正常，
  但 `flutter test -d` / debug 包只要出现 `SemanticsRole.slider` 节点就抛
  `FlutterError('Missing checks for role …')`。
- **复现条件**：framework 的 `switch (node.role)` 缺 slider 分支（Dart 3.14 报非穷尽编译失败）；
  用 `_unimplemented` 补齐后，debug 下触发 `_checkSemanticsData` 的 assert。
- **根因**：`_unimplemented` 返回 FlutterError，`_checkSemanticsData` 在 assert 中直接 `throw error`；
  release 不跑 assert，所以问题被藏到 debug/test。
- **判别**：搜 `SemanticsRole.slider => _unimplemented`；正确写法是 `_noCheckRequired`
  （3.50.0+ohos-1.1.0…1.3.2 同款；上游后续改为 `_semanticsSlider`）。
- **修法**：`fix_flutter_sdk.mjs --apply` 先读 engine 的 `SemanticsRole` 枚举；有 `slider` 才把旧
  `_unimplemented` 重写成 `_noCheckRequired`，无该成员时判 `not-required`，不得臆造分支。
- **实测**：Windows CPF `3.44.9+ohos-1.0.0` 若误补分支，`build hap --release` 报
  `Member not found: 'slider'`；修正为版本分流后 debug/release 均通过。
  `node scripts/fix_flutter_sdk.mjs --self-test` → S1 同时覆盖无成员负例；
  `node scripts/doctor.mjs --self-test` → D22 区分缺分支/旧补丁/已修/本版本无需四态。
- **可自动化**：是 —— S1 + doctor D22（旧补丁必须 fail+critical，`_noCheckRequired` 或
  engine 无 slider 枚举才 pass）。

### P-290 【真机】工程内 3.47 遗留的 `flutter.har` 被 3.50 插件使用：`has no exported member 'MessageHandler'`

- **现象**：l1_ollama 在 3.50 SDK 下 `flutter build hap` 失败，ArkTS 编译报
  `has no exported member 'MessageHandler'`；同一工程在 3.47 下曾构建成功。
- **复现条件**：`ohos/har/flutter.har` 是上一版 SDK 归集的；SDK 升级到 3.50 后没有重新归集。
- **根因**：embedding har 与 engine 必须同版本；旧 har 导出的 ArkTS 类型与新插件不匹配，
  但 build.mjs 只检查文件存在（S2 硬前置），不检查内容。
- **判别**：对比工程 har 与当前 SDK `bin/cache/artifacts/engine/ohos-*-release/flutter.har` 的 sha256；
  不一致即本条。同时读 har 的 required API 判断 `compatibleSdkVersion` 下限。
- **修法**：`patch_ohos.mjs --write` 在归集阶段用 SDK har 替换工程旧 har，旧文件备份到
  `.flutter-ohos/backups/`；下限只按 SDK har 计算（旧 har 随后会被替换，不参与）。
- **实测**：`node scripts/patch_ohos.mjs --self-test` → P65 断言内容不同才替换；
  P66 断言 SDK har 可读时下限不被工程旧 har 抬高（`sdkWins=20 fallback=24 noSdk=24`）。
- **可自动化**：是 —— P65（替换/幂等负向）+ P66（下限来源负向）。


### P-291 【自检/审计】干净 clone 首次构建被三道 preflight 误杀：codegen 产物缺失 + har「尚未生成」被判失败

- **现象**：把发布仓库重新 clone 后直接构建 `vernet`：
  ① `flutter build hap` 报 `Error when reading 'lib/database/drift/drift_database.g.dart': No such file`
  与 5 条 `*.freezed.dart` 同类错误；② 补跑 codegen 后走 `build.mjs`，S2 报
  `既没有 ohos/har/*.har，也没有 ohpm 解析出的 @ohos/flutter_ohos 模块目录`；
  ③ S2b 再把 10 个插件 har 依赖列为 fatal，流水线在 S4 之前就关闭。
- **复现条件**：只 clone 已发布仓库（codegen 产物按上游 `.gitignore` 不入库），
  `flutter pub get` 后直接构建；或对任何“从未构建过”的工程跑 `build.mjs`。
- **根因**：三道检查都隐含「工程至少构建过一次」的假设：
  1. 没有 codegen 步骤 —— `flutter pub get` 不会生成 `part` 文件；
  2. S2 要求 `ohos/har` 或 ohpm 模块已存在 —— 它们由 **S4 的 `flutter build hap`** 在构建期归集；
  3. S2b 把「根 har 不存在」判 fatal —— 首次构建前它必然不存在，旧结论把正常时序当成缺陷。
- **判别**：`lib/` 下存在 `part 'x';` 且 `x` 不存在（`findMissingGeneratedParts` 非空）；
  S2 evidence 显示 har 目录**完全不存在**（而不是存在但不可解析）；S2b 的 fatal 列表全部是
  `file:./har/flutter.har` 且工程从未构建。
- **修法**：
  1. 新增 S1b：缺 `part` 文件且依赖里有 `build_runner` 时，先跑
     `dart run build_runner build --delete-conflicting-outputs`；无缺失则 pass（幂等），
     缺文件且无 `build_runner` 则 critical fail 并给修法；
  2. S2：har/模块都不存在 → skip（首建），由 S4 成功替代（`substitutes: ['S2']`）；
     har 存在但不可解析仍然 fail；
  3. S2b：根 har 缺失由 fatal 降为 pending，是否真装得上交给 S3/S4 的退出码证实。
- **实测**：全新 clone `vernet` 跑 `build.mjs`：S1b `codegen 完成：补齐 6 个 part 文件`，
  S2 `skip`（替代关系 `S2←S4`），S4 95.5s 通过，产出 33,060 KB 已签名 HAP，`gate.open=true`。
- **可自动化**：是 —— `utils --self-test` U30–U34（part 扫描、三态判定、无 lib/ 负向、package: 自引用）、
  `build --self-test` B39（S1b 顺序）、B40（首建 har 三态）。


### P-292 【真机】macOS 上 `signingConfigs: []` 时 `flutter build hap` 打开浏览器等 AGC 登录，进程无限挂起

- **现象**：macOS arm64 模拟器上执行 `flutter build hap --release --no-tree-shake-icons`，
  hvigor 已跑完，随后输出 `Auto-signing: AGC login required for HarmonyOS apps.` 和
  `Opening browser for AGC login ...`，进程 0% CPU、无子进程、不再退出；`build.mjs` 只能等满
  15 分钟构建预算才报一个假「超时」。`e2e_probe` 的 `flutter test` 同样会挂 25 分钟。
- **复现条件**：工程 `ohos/build-profile.json5` 的 `signingConfigs` 为空（新脚手架/换机器常见），
  macOS 上又没有保存过完整签名口令；`devecocli signature generate --type debug` 在本机返回
  `CLI online services are not available in your region (detected: US)`，无法补签名。
- **根因**：flutter_tools 的 auto-sign 分支把「需要 AGC 登录」实现成打开浏览器并等待回跳，
  既没有 stdin 提示也没有超时；在非交互式 spawn 里就是永久挂起。
- **判别**：输出出现 `Auto-signing: AGC login required` 或 `Opening browser for AGC login`；
  `ps` 显示 `flutter_tools.snapshot build hap` 存活但 CPU≈0、无 hvigor/dart 子进程。
- **修法**：`run(..., { abortOn })` 命中提示即杀整个进程组；`build.mjs` 的 S4 与 `e2e_probe` 的
  `flutter test` 都接入。只验证编译时显式加 `--no-codesign`；正式包仍需 DevEco Studio 保存
  signingConfigs 或完成 AGC 登录。Gate 的 nextAction 必须指向签名配置/`--no-codesign`，不能指向
  `parse_errors`（这不是编译错误）。
- **实测**：`build.mjs --project benchmarks/_cache/l1_ollama --only S4` 从「挂 15 分钟」变为
  **3.1s 返回**，detail 为 `已中止（命中 Auto-signing: AGC login required）`；
  `run_pipeline --only e2e` 在 **5.5s** 返回同类错误。
- **可自动化**：是 —— `utils` U35（abortOn 正负例）、`build` B41–B42/B45、`e2e_app_probe` E9。
- **补测（2026-11-30 下午）**：浏览器完成“允许 DevEco CLI 访问华为账号”后，auto-sign
  成功写入 `signingConfigs`，signed debug HAP 构建、安装、V2b 与 3/3 探针均通过；
  未授权时仍应快速中止，不能等满超时。

### P-293 【真机】macOS arm64 的 OHOS `gen_snapshot` 是 x86_64：release HAP 的 `libapp.so` 为 x86-64，arm64 模拟器启动即崩

- **现象**：`flutter build hap --release --no-codesign` 成功出包（33.7MB），`hdc install` 成功，
  `aa start` 成功，但 hilog 报
  `CreateRootIsolate failed: Snapshot not compatible ... requires 'x64 macos' but VM has 'arm64 ohos'`。
  解包 HAP 后 `libs/arm64-v8a/libflutter.so` 是 AArch64，而 `libs/arm64-v8a/libapp.so` 是 **x86-64**。
- **复现条件**：macOS 15.4.1 / arm64；`3.50.0+ohos-1.0.0`、`1.3.2`、`1.3.3` 均复现。
  `bin/cache/artifacts/engine/ohos-arm64-release/darwin-x64/gen_snapshot` 是 x86_64 Mach-O，
  且 `--target_arch=arm64` 返回 `Unrecognized flags: target_arch`。
- **根因**：OHOS 引擎工件只提供了 x86_64 宿主的 ARM 目标 `gen_snapshot`，但该二进制实际默认目标
  也是 x86-64，Flutter 的 `OhosAot` 调用又没传目标架构；结果生成 x86-64 ELF。
  用通用 `engine/darwin-x64/gen_snapshot`（本机实际是 arm64）可生成 AArch64 ELF，
  但其 snapshot 版本哈希与 OHOS `libflutter.so` 不一致（`expected b754… found 6b95…`），
  所以「换一个 gen_snapshot」不是合法修法，必须由引擎工件提供同 revision 的 arm64 宿主工具。
- **判别**：`file libs/arm64-v8a/libapp.so`；`flutter build hap -v` 里 `gen_snapshot` 命令没有
  目标架构参数；hilog 出现 `Wrong full snapshot version` 或 `Snapshot not compatible`。
- **修法**：release 验收改在 arm64 OHOS 主机或使用已修复的 arm64 引擎工件；macOS 上要跑功能断言
  可用 **debug/JIT**（`flutter build hap --debug --no-codesign`，本机实测可正常启动）。
  `build.mjs` 新增 S4 后置 AOT 架构检查：`arm64-v8a/app.so` 必须是 `e_machine=0xB7`，
  x86-64 直接判 S4 失败，避免把「能装但必崩」的包交给设备验证。
  **检查必须覆盖所有 `arm64-v8a/app.so`，不能按 mtime 过滤**：增量构建会复用上一轮
  x86-64 app.so 并重新打进 HAP，本轮实测曾因此漏检一次（Gate 误判 green）。
- **实测**：l1_patterns release HAP `libapp.so` = x86-64；debug HAP 启动无 snapshot 错误；
  `build.mjs` 对 x64 产物返回
  `AOT 架构不匹配：arm64-v8a/app.so=x86-64，期望 aarch64`，Gate4(build) 关闭。
- **可自动化**：是 —— `build` B43（ELF 架构正负例）+ B44（陈旧 app.so 不得漏检）+ B46（nextAction 不得指向 parse_errors）。

### P-294 【真机】OHOS 模拟器接受 unsigned HAP，但 `verify_device` 的 V2b 仍会失败

- **现象**：`--no-codesign` 产物用 `hdc install -r` 能安装、冷启、出控件树；但 `verify_device`
  的 V2b（`verify-app` + profile bundleName）失败，V2（SPKI）skip，Gate4(device) 关闭。
- **复现条件**：macOS + OHOS 模拟器；`flutter build hap --no-codesign`；工程没有 signingConfigs。
- **根因**：模拟器放宽了安装签名校验；V2b 校验的是「签名产物自洽」，unsigned 必然不满足。
  这是两条不同判据，不能因为能装就当成已签名。
- **判别**：V3–V8 全 pass、V2b fail、`build.json.gate.signedArtifacts=0`。
- **修法**：unsigned 仅用于 macOS 开发期功能验证（app-probe/debug）；验收报告必须保持
  `signedOk=false`、不得宣称 Gate4 打开。正式验收仍需签名。
- **实测**：l1_patterns unsigned：V1/V3/V4/V5/V5b/V6/V7/V8 pass，V2 skip，V2b fail（8 pass / 1 fail / 2 skip）；
  同一 HAP 上 app-probe 移动端 smoke 3/3。
- **可自动化**：部分 —— `verify_device` 已按 V2b 如实判红，无需额外断言。

### P-295 【真机】基准清单是形态相关的：桌面 8/8 的 l1_patterns 在手机模拟器上只有 2/8

- **现象**：同一份 `benchmarks/features/l1_patterns.json` 在手机模拟器上 F01 报
  `缺少文本:Flutter Design Patterns`，但 `have:` 里明明列着该字符串；F04–F08 报
  `点击目标不存在:Abstract Factory / Builder`。
- **复现条件**：macOS OHOS 手机模拟器（窄屏）；对比 HarmonyOS PC（桌面宽屏）。
- **根因**：① 移动布局标题是 `'Flutter\nDesign Patterns'`（换行），桌面才是单行；
  探针日志把 `\n` 替换成空格，看起来像「有却没有」。② 桌面主菜单是三列分类卡片 + 模式入口，
  手机主菜单只有 Creational/Structural/Behavioral 三张分类卡，模式名要进二级页才出现。
- **判别**：看 `lib/modules/main_menu/widgets/main_menu_header.dart` 的 `isDesktop` 分支；
  或对比 `[E2E] DIAG first20=` 与清单期望文本。
- **修法**：按形态准备清单；移动端 smoke 用 `textContains: "Design Patterns"` + 分类卡断言，
  不把桌面 8/8 直接套到手机。换形态重跑时必须在报告里写明形态。
- **实测**：桌面清单 2/8；移动 smoke（3 条）在 macOS 模拟器上 **3/3 PASS**（debug）。
- **可自动化**：部分 —— 清单格式暂无 `formFactor` 字段；靠清单描述与实测形态记录。

### P-296 【真机】`hdc install` 磁盘不足仍返回 0，`bm dump` 又命中旧同名 bundle：探针跑旧 App 产出假结果

- **现象**：`hdc install -r` 输出
  `msg:error: failed to install bundle. code:9568288 error: install failed due to insufficient disk memory.`，
  但退出码是 0；`bm dump -n <bundle>` 仍能找到上一版应用，app-probe 于是继续 `aa start`，
  用旧探针跑出 2/3，看起来像功能回归。
- **复现条件**：模拟器剩余空间不足（本机 5.7G 卷、剩 749MB，debug HAP 143MB）；对同名 bundle
  执行 `hdc install -r`。
- **根因**：hdc 把设备侧安装失败当普通输出、退出码仍为 0；`bm dump` 只能证明「有这个 bundle」，
  不能证明「装的是本轮 HAP」。
- **判别**：安装输出含 `error: install failed` / `failed to install bundle`；同时 `bm dump` 成功。
- **修法**：`judgeHdcInstall()` 必须同时要求「rc=0 + 输出含 install successfully + 无显式 error」；
  失败时绝不因 `bm dump` 命中而放行，转分片传输；分片仍失败则整体失败。安装前先
  `bm uninstall` 旧同名 bundle，避免 `install -r` 额外占空间。
- **实测**：修复前同一轮 app-probe 输出 `hdc install rc=0` 但 evidence 里带 `install failed`，
  仍继续启动旧 App；修复后 E12 负向用例锁定该形态。
- **可自动化**：是 —— `e2e_app_probe` E12（rc=0 + install failed 必须判 false）。

### P-297 【自检/审计】Linux x64 被误判 unsupported；WSL PATH 上的 Windows hvigorw 让 `flutter build hap` 报 00303312

- **现象**：WSL2 Ubuntu x64 上两件事同时存在：
  ① `flutter create --platforms ohos` 与 debug/release `flutter build hap --no-codesign` 都能成功出包，
  但 doctor 的 `env.arch` 判 `unsupported`、Gate 1 关闭；
  ② 从默认 shell 直接跑 `flutter build hap` 报
  `hvigor ERROR: 00303312 Configuration Error … Cannot find the corresponding SDK version
  under the specified SDK path. SDK path: /home/<user>/command-line-tools/sdk`，
  而 doctor 的 ohpm / hvigorw / hdc 三项全 pass。
- **复现条件**：WSL2 x64；Flutter `3.50.0+ohos-1.4.1`；SDK `~/command-line-tools/sdk`（26.0.1 / API 26）；
  `which hvigorw` 首个命中 `/mnt/d/.../DevEco Studio/tools/hvigor/bin/hvigorw`（6.26.8）。
- **根因**：① 旧 `classifyHost` 把「没有官方模拟器」当成「不能构建」，把 Linux 一律判死；
  ② `flutter_tools/lib/src/ohos/hvigor.dart` 在工程内没有 `ohos/hvigorw` 时按 PATH 直接 spawn `hvigorw`，
  WSL PATH 先命中 Windows DevEco 的 6.26.8，它对 command-line-tools 的 26.0.1 SDK 报 00303312；
  doctor 走 `resolveTool`（会把 `/mnt` 路径延后）查的是原生 6.26.22，于是体检全绿、构建失败。
- **判别**：`which hvigorw` 是否为 `/mnt/<drive>/...`；`hvigorw --version` 是 6.26.8 还是 6.26.22；
  构建日志含 `00303312`；`flutter devices --machine` 在 Linux 上只有 linux desktop（`emulator:false`），
  `hdc list targets` 为 `[Empty]`。
- **修法**：`classifyHost` 增加 `linux/x64 → cross-build`（Linux arm64 未验证，继续 `unsupported`）；
  工具候选让原生 CLI（`<TOOL_HOME>/bin`）优先于 `/mnt` 路径；`build.mjs` / `e2e_app_probe.mjs`
  为 flutter 子进程前置原生 CLI 的 PATH；doctor 新增 `env.tool.path_shadow`
  （原生可用时 warn 并给出 `export PATH=...`，连原生 CLI 都没有时 fail+critical）。
- **实测**（2026-12-04，WSL2 x64）：同一工程同一命令，PATH 首位为 Windows hvigorw 时
  `BUILD FAILED in 47s`（00303312）；`PATH="$HOME/command-line-tools/bin:$PATH"` 后 debug 9.9s、
  release 21.4s 均成功（release HAP 24.5MB，`libs/arm64-v8a/libapp.so` = ELF aarch64）；
  `build.mjs --no-codesign` 全流程 9/9 pass，S4 evidence 为 `arm64-v8a/app.so=aarch64（匹配）`。
  `flutter devices --machine` 只报 linux desktop、`hdc list targets` = `[Empty]` —— 无设备，真机运行未验证。
- **可自动化**：是 —— `utils` U41–U49（U47 `classifyPathShadow`）、`doctor` D18（四分法）/ D23（PATH 遮蔽证据）、
  `build` S4（AOT 架构检查）。
