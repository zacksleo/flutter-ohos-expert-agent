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
---

## 待验证清单

以下是**已被怀疑但没有实测到**的条目，**不进上面的正文**，等真机复现后再转正：

- `dependency_overrides` 在无版本冲突时不生效（设计期记录，本仓库尚未实际触发）。
