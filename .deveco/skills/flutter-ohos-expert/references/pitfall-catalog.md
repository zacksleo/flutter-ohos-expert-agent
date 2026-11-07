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

## 待验证清单

以下是**已被怀疑但没有实测到**的条目，**不进上面的正文**，等真机复现后再转正：

- 纯命令行环境缺 `~/.ohos/config` 时首次构建挂在签名（目前只做过源码侧核实，未复现）。
- `dependency_overrides` 在无版本冲突时不生效（设计期记录，本仓库尚未实际触发）。
