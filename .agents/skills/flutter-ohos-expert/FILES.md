# 文件清单

@note 本文件是 Skill 包的**文件索引**，供按需取用，**不要整读 references/**。
它不是任何宿主加载器的私有机制 —— 换到别的智能体宿主，这份清单照常可读。
命令里的 `$SKILL_DIR` 见 `SKILL.md` 第二节开头。

## 入口

- `SKILL.md` — 四阶段流程、闸门判据、ArkTS 契约速查。**先读这个。**
- `FILES.md` — 本文件。

## scripts/ — 确定性工具（全部 .mjs，零外部依赖，Node ≥ 22）

@note 能用脚本做的绝不交给模型。凡有确定答案的判断（文件在不在、字段对不对、通道名一致不一致），一律走这里。

@note **改了脚本先跑自检**（全部零依赖、离线、秒级；`--self-test` 不带其他参数即可）：

| 命令 | 条数 | 覆盖重点 |
|---|---:|---|
| `node "$SKILL_DIR"/scripts/shared/utils.mjs --self-test` | 121 | U1–U57：`run()` 超时、指纹、SDK 探测、har 分级、toolchains 枚举等；**U30–U34（P-291）** 干净 clone 的 codegen 判据：`part` 指令提取、缺失 part 扫描（含 `../` 与 `package:` 自引用）、`decideCodegen` 三态、无 `lib/` 负向；**U35** `abortOn` 命中输出即杀进程组（负向：未命中不影响正常退出）；**U36/U37** Windows `.cmd` 包装器与二进制 stdout（openssl DER 不损坏）；**U38–U40** Flutter 来源优先级（CPF stable > CPF pre > 旧 fork stable、非 CPF 不误加分、`.fvmrc` 显式 pin 仍最高）；**U41–U46（P-297）** Linux 支持：`classifyHost` 四分法（Linux x64=cross-build 放行，Linux arm64 / macOS x86 / Windows arm64 仍 unsupported 负例）、Linux Flutter/SDK 常见落点与按平台分流、WSL `/mnt/<drive>` 路径降权 + Windows PATHEXT 优先、`<TOOL_HOME>/bin` 同级 CLI 命中、`DEVECO_SDK_HOME` 反推 toolchains；**U47–U49（P-297）** WSL PATH 遮蔽：`classifyPathShadow` 判 `/mnt` 首位、`linuxCliPathEnv` 只前置真实含 `hvigorw` 的目录、`linuxCliBinCandidates` 由 sdkRoot 同级反推 `bin`（均含负向，且按 POSIX 语义计算，Windows 宿主同样可断言）；**U50/U51（CWE-78）** cmd 参数白名单：`"` `&` `|` `^` `%` 与换行一律拒绝，`run()` 遇不安全参数返回 `spawnError=unsafe-arg` 的结构化失败；**U52/U53（CWE-78/CWE-22）** bundleName 与 faultlog 文件名白名单（命令替换、分隔符、`..` 一律拒绝）；**U54/U55（CWE-59）** `safeWriteFile` 逐级 `lstat` 拒符号链接 + realpath 包含性复核，`../` 逃逸与根自身拒绝；**U56/U57（CWE-200）** `redactEnv` 默认剥离 PASSWORD/TOKEN/SECRET/_KEY，`run()` 子进程读不到 `OHOS_P12_PASSWORD`（`allowEnvKeys` 才放行）；**另聚合 PR1–PR14 / FF1–FF19 / PG1–PG31**；**121 = 57（U1–U57）+ 14 + 19 + 31**，由 `selftest_all.mjs` 实跑得出 |
| `node "$SKILL_DIR"/scripts/triage_plugins.mjs --self-test` | 117 | 三站判定 + T0 形态 + **HIT 组：适配包候选必须"存在且声明 ohos"、同代（major 对齐）优先、无同代候选回落检索顺序（battery_plus 0.0.3 实例）、主包版本不可解析时不做代际推断、选择证据含每个被排除候选的理由（P-215）；检索源复用 `PUB_HOSTED_URL`、末尾斜杠归一、显式覆盖优先、空值回落，候选探测并发缺省 8 / 上限 16 / 非法值回落（P-235）** |
| `node "$SKILL_DIR"/scripts/gen_bridge.mjs --self-test` | 108 | **锚表 35 + bind 13 + variant 8 + code 4 + surface 20 + path 2 + provenance 4**（`breakdown` 字段分项自证）。**PATH1/PATH2** 锁默认 api-index 路径解析（含空格/中文的 URL 必须解码）；**PROV1–PROV4** 锁索引溯源（manifest 缺失/无 SDK 版本/版本一致/版本不一致四种形态）。锚表结构与 API 索引命中、绑定/幂等/C10（有通道就必须有方法映射）、B11–B13 协议感知 pubspec 补丁、**D1–D20 通道与方法提取**（Pigeon 4 方法同名变量必须提 4 条 / 常量间接 / 变量→变量别名链 / 别名成环不死循环 / 去重合并但吞不掉方法 / **`.send()` 方法提取** / 声明未用不算方法 / 非通道构造不误抓）；**D16–D20 是 P-67 的回归锁**：`OptionalMethodChannel` + 跨行构造必须提取 / `kind` 必须归一化为 `MethodChannel`（否则下游 5 处按 `kind` 精确相等判断会静默丢弃）/ 归一化后仍须保留原始类名 `chanClass`（Optional 对"未注册"返回 null 不抛，语义与 MethodChannel 不同）/ 通道名与方法名都在常量里时方法也要挂上 / **不存在的 `OptionalEventChannel` 不得臆造**（负向） |
| `node "$SKILL_DIR"/scripts/patch_ohos.mjs --self-test` | 68 | 纯函数（路径/版本/模块声明/bundleName 至少 3 段）；**P38–P45 适配包轨道**（同代换源、12.x 降 legacy-0x、缺主包不换、并存清理幂等、vibration 整组降轨、>=14 只告警、版本约束解析）；**P46–P48（P-219）** 适配包传递依赖与宿主区间冲突 → 放宽宿主求交集、适配包缺席不动宿主、已兼容区间不改写；**P49（P-220）** YAML 指示符开头的约束必须加引号；**P50–P53（P-221/P-222）** legacy-sdk 适配包删除、同代换源、主包整组前移、无主包不注入；**P54–P55（P-223）** T0 适配包不注入、孤儿 legacy 保留告警；**P56–P58（P-229/P-230）** share_plus_ohos 版本闸门、extended_text_field 前移、4 空格缩进回归；**P61–P63（P-233）** 4 空格工程 allowedAdds 按真实行登记、缩进回读、preferred 已就位仍登记；**P64–P65** har 下限来源与工程内旧 har 按内容替换（负向）；**P66** SDK har 可读时下限只按 SDK 取、不被工程旧 har 抬高，SDK 读不到才兜底（负向） |
| `node "$SKILL_DIR"/scripts/fix_flutter_sdk.mjs --self-test` | 2 | Flutter SDK 自愈：`SemanticsRole.slider` 补齐、`%252B`→`%2B`、`flutter precache --ohos`（幂等 + 负向） |
| `node "$SKILL_DIR"/scripts/parse_errors.mjs --self-test` | 33 | 指纹稳定性；**P18/P19（P-218）** 命令回显不参与分类、`icon-treeshake` 收紧后仍命中真实错误、AGC 自动签名失败独立归类；**P20（P-237）** `AbiSpecificInteger ... missing mapping for 'ohos_arm64'` 命中 `aot-abi-missing-ohos`，只有 254 / 别的架构 / exit 255 不得误判；**P21（P-244/245/246）** hooks 锁超时（hmfs 无 flock）/ API 26 `MediaSource` 接口漂移 / `path_provider` 缺 `getTemporaryDirectory` 三个指纹各自命中，普通 ArkTS 错与普通 `MissingPluginException` 不得被抢走；**P22（P-248~251）** 适配包 `flutter_lints` 依赖冲突 / 缺 `ohosInfo` 访问器 / `ConnectivityResult` 形状回退三个指纹各自命中，近似错误不得被抢走；**P23（P-252）** `DateTime?` → `DateTime` 命中专用指纹，别的可空类型仍归 `adapter-interface-drift`；**P24（P-253/254）** AVPlayer `prepared` 态 pause 拒绝 / sensors 事件流权限拒绝各自命中，近似日志不被抢走；**P25（P-256）** AOT isolate 回调被裁剪（`No top-level getter`）命中专用指纹，普通 getter 错误不被抢走；**P26（P-258）** systemShare 202 非系统应用命中专用指纹；**P27–P29（P-261~P-263）** geocoding 缺 dartPluginClass / record 未授权麦克风 / 下载器拒绝 `showNotification=false`；**P30–P31（P-265/P-266）** API 26 删除 `print.cancelPrintJob` / 打印服务缺 `PRINT` 权限的 201；**P32（P-267）** 音频采集缺 `MICROPHONE` 权限；**P33（P-264）** gal 方法名错配——均要求近似错误不被抢走 |
| `node "$SKILL_DIR"/scripts/patch_enum_dep.mjs --self-test` | 48 | enum/or 分支补 OHOS、fork 落盘与 `pubspec_overrides.yaml` 幂等；**P-208** 从 `pubspec.yaml` 继承一级 override 键；**P-223** 版本钉版 helper（建段 / 幂等 / 换版本原地替换 / 与既有 path 覆盖共存 / 同名 path 块 `kept-block` / 嵌套同名段不算顶层）；**P-232** 约束已放行 17.x 但解析停在 16.x 判解析落后（需 pub get）；**P-236** 布尔比较 `x == TargetPlatform.android ||` 必须在**整条比较式**前插 ohos 比较（旧或在枚举锚点前插会写出「枚举当 bool」），含历史坏形态自愈 / `!=` 不动 / `=>` 分支不误抓 / 调用链左操作数 |
| `node "$SKILL_DIR"/scripts/patch_abi_mapping.mjs --self-test` | 7 | `AbiSpecificInteger` 缺 `Abi.ohosArm64` 映射的 AOT 修复算子：类名反查声明包、fork 到 `.flutter-ohos/forks/`、按 64 位 ARM 锚点（`linuxArm64`→`androidArm64`）补映射、写 path 覆盖并保留已有 overrides；**无 32 位 ARM 锚点必须拒绝（不得猜 `macosArm64`）**、已存在 `ohosArm64` 幂等不改字节（P-237） |
| `node "$SKILL_DIR"/scripts/patch_l10n_synthetic.mjs --self-test` | 5 | l10n 合成包移除后的断链修复：`flutter_gen` import 重写 + 生成文件归集（负向：无命中不动） |
| `node "$SKILL_DIR"/scripts/patch_material_api_rename.mjs --self-test` | 4 | Flutter 3.29+ Material 主题类改名：`BottomAppBarTheme`→`BottomAppBarThemeData`，幂等、只改可解析形状 |
| `node "$SKILL_DIR"/scripts/patch_optional_init.mjs --self-test` | 4 | 无 OHOS 实现的可选插件在 `runApp()` 前 await 导致白屏：改为可降级初始化 + 证据登记（负向：有实现不误改） |
| `node "$SKILL_DIR"/scripts/e2e_app_probe.mjs --self-test` | 19 | 应用内自检入口（release/debug 可跑）：把清单编译成 App 入口，进程内遍历 Element 树断言并通过 `[E2E]` 回传；**E9–E12** `--no-codesign` / debug 模式 / 12s 文本等待 / `hdc install` 输出解析（负向：rc=0 但 `install failed` 必须红） |
| `node "$SKILL_DIR"/scripts/patch_adapter_pin.mjs --self-test` | 28 | 适配包传递依赖钉版：从 `package_config` + 各包 pubspec 实时复算交集作为证据、只写 `pubspec_overrides.yaml`、保留上游 overrides、未登记版本 `refused`、同名 `path` 块 `kept-block`、dry-run 不落盘、幂等（P-223）；**一条规则多枚钉版**（geolocator：主包 11.1.0 + interface 4.1.1 同时钉，只钉 interface 会被 geolocator_web 4.x 的 `^4.2.2` 顶回去） |
| `node "$SKILL_DIR"/scripts/patch_arkts_api.mjs --self-test` | 17 | ArkTS 插件实现落后于 SDK 接口声明：d.ts `interface` 块抽取（含嵌套大括号）、成员差集、SDK 缺失回退登记表、未登记版本拒绝、fork 排除 `oh_modules`/`build`/`.hvigor`、marker + overrides + provenance 落点、幂等（P-224） |
| `node "$SKILL_DIR"/scripts/patch_platform_gate.mjs --self-test` | 11 | 平台门：`Platform.isOhos` / `defaultTargetPlatform` 裸分支补 OHOS，注释与字符串不算命中 |
| `node "$SKILL_DIR"/scripts/patch_platform_os_alias.mjs --self-test` | 14 | `Platform.operatingSystem` 别名：`ohos` 字符串映射、幂等、已有分支不重复插入；**S12（P-241）** 未依赖的包（pub-cache 按名命中）不得叉包/写覆盖（负向）；**S13/S14（CWE-22）** `--package`/`--file` 白名单与 fork 目标包含性（`../`、绝对路径必须拒绝） |
| `node "$SKILL_DIR"/scripts/patch_desktop_window.mjs --self-test` | 9 | 桌面窗口依赖补 OHOS 平台声明；只改 pubspec，不碰业务代码；**D8/D9（P-217）** 四层证据判定依赖存在性、无证据不默认 present、`not-present` 清理 stale override/fork |
| `node "$SKILL_DIR"/scripts/verify_device.mjs --self-test` | 40 | 证书链 SPKI（含一条反证）、V6 免疫日志剔除 E2E 行、V6 真实异常仍保留、V9 伪 UNSUPPORTED 识别与合法 UNSUPPORTED 不误报、V9 PASS 行未求值对象（用例假成功）识别；**S16b** `locateNode` 按 `nth` 选中同类控件（登录页两个 TextInput），越界返回 `null`；**S30（P-225）** 探针前置顶命令按 bundle 生成、支持自定义 ability、空 bundle 返回 `null`；**S31（P-226）** `clearAppData` 仅严格 `true` 且有 bundle 才清理；**S32–S33（P-227/P-228）** 窗口遮挡条带判定、V7 置顶重抓轮次上限；**S34/S35（P-242）** `guessBundleName` 认 `.ohos`（module）、module 优先 `.ohos` 且普通工程优先 `ohos`（负向） |
| `node "$SKILL_DIR"/scripts/eval_report.mjs --self-test` | 30 | 闸门必须进 blocker、单项 FAIL 不得被平均分掩盖、缺证据不得算通过、产物清单证据回退、评测输入形态与审计对象校验（E16/E17）；**E27–E30（P-240）** 审计作用域三态（独立仓库/已跟踪子树/未跟踪子树/越出仓库）、父仓库内已跟踪子包按子树计数且兄弟改动不计入、未跟踪子目录仍判 null、非仓库不报 0（负向） |
| `node "$SKILL_DIR"/scripts/e2e_probe.mjs --self-test` | 29 | 应用内探针：[E2E] 协议解析、PASS/FAIL/SKIP 口径、未知状态不判 PASS、features.json 与 e2e-probe.json 双产物一致性；**T25–T26** 设备自动选择（macOS 127.0.0.1 / HarmonyOS PC ohos-local）与三平台 hdc 候选（负向） |
| `node "$SKILL_DIR"/scripts/build_api_index.mjs --self-test` | 10 | `.d.ts` 抽取：形态/enum 数值/jsdoc 标签/constructor 排除/注释负向；**A9/A10** 锁 SDK 版本溯源（sdk-pkg.json 优先、无它时退回 oh-uni-package.json，API 20 走括号形态） |
| `node "$SKILL_DIR"/scripts/scan_project.mjs --self-test` | 33 | 通道常量解析、注释排除、路由三形态、零宽死循环、package_config 解析间接 path 依赖（正负例）；**S10–S15 pub workspace 布局**：workspace 根无 lib 时定位到应用成员目录 / 根不得被当应用包 / 成员全非应用时如实退回并说明 / 单包工程 appDir 恒等于根 / flutter 不在 PATH 必须报 `spawn-error` 而非 `exit=null` / workspace 成员列表与 resolution 可解析；**S16–S19（P-67）**：跨行构造调用（通道名换到下一行）必须抓到 / 反向：同行写法不得被跨行函数重复计数 / `OptionalMethodChannel` 必须识别且 `kind` 归一化 / **反向：SDK 中不存在的 `OptionalEventChannel` 不得凭空识别**（防正则写宽生野通道）。全部用临时目录合成 fixture，不依赖本机真实工程 |；**S20–S23（P-152）**：`switch (Platform.operatingSystem)` 单独记形态且不与普通命中重复 / risk 必须写「落 default 整包不可用」不得写「落到 else」 / 普通 `operatingSystem` 条件判断仍记软提示 / 负向：注释里的 switch 不算 + 同行重复只记一条；**S24–S25（P-178）**：pub deps 空 stdout 必须区分 version-solving / 空安全下界并保留 stderr 原文；有 JSON 时分类器返回 null（负向）；**S32–S33（issue #6）**：pubspec 行末注释不得并入取值（`sdk: flutter # ...` 仍为 flutter、带注释的成员仍是应用包）/ 负向：引号内与无空白的 `#` 是值本身不得截断 |
| `node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --self-test` | 89 | 主包与 `xxx_ohos` 适配包的接口面覆盖：`PlatformInterface` 子类 / `abstract base class` / MethodChannel / BasicMessageChannel / EventChannel / Pigeon 通道名（含 `$suffix` 变量拼接）提取；Pigeon 类型 id 双侧比对（A14 130/128 负向 / A15 int8 `-126` 归一化 / A16 变量拼接去重）；**Dart 层平台白名单（A21–A27：`else`/`default:` + `throw UnsupportedError` 命中、补 `isOhos` 放行、三种误报形状不命中、注释不算适配）**；platform_interface 版本约束求交（A11 无交集 / A12 有交集 / A13 不可解析→null）；verdict `interface-complete` / `channel-compatible` / `surface-gap` / `install-blocked` / `codec-type-mismatch` / `dart-platform-guard` / `channel-method-drift` / `method-gap` / `method-hang` / `desktop-dependency-leak` / `plugin-context-misuse` / `unknown`（unknown 不算通过）；**A28–A33 通道方法面 diff**（P-100：`implements:` 联合插件缺方法即 `channel-method-drift`，整包移植只记 `method-gap`；`switch(call.method)` 的入站名不计；方法名只在 map key 里不误报）；**A34/A35 `Platform.operatingSystem == "ohos"` 也算守卫**；**A38/A39 `notImplemented()` 兜底**（P-101：无兜底 → `method-hang`/high，有兜底 → 只算 gap）；**A40–A42 桌面实现泄漏**（P-99：条件导入指向 windows/linux/macos 或 pubspec 依赖 win32/image_picker → `desktop-dependency-leak`，正常 io/web 条件导入不误报）；**A43–A45 插件上下文误用**（P-103：`getContext(this)` → `getContext-self`、`abilityPluginBinding` 无 `onAttachedToAbility` → `ability-binding-unattached`，verdict `plugin-context-misuse`/high；A45 负向：`ability.context` 正确写法不误伤）；**A50–A52 接口面误判**（P-107：`Default*Platform` 兜底实现不计入待实现接口 —— A50 真实形状只留 `LocalAuthPlatform`、A51 走完整审计链路落 `interface-complete` 不再误判 `surface-gap`、A52 反向锁"extends 非候选基类不得误删"）；**A53–A56**（P-110/P-111）：system-only kit 导入 → `system-api-required`、公共 kit 不误伤、能力查询吞码 → `capability-swallow` 告警、有日志不告警；**A57–A60**（P-114/P-112）：`lib/src/legacy/` 的平台守卫不计入主线（真实 `webview_flutter` 落 `interface-complete`）、非 legacy 主线守卫仍命中且返回来源文件、`standalone-adapter` 真实形状告警、`implements: true` 或空方法集不误伤；**A61–A69 运行期安全面（P-117~P-120）**：能力 handler 里 `result.success(true)` 且无查询 → `hardcoded-capability-true`、`result.error` 第二/三参传裸 catch 变量 → `unsafe-error-message`/`unsafe-error-detail`、`result.success(this.x!.y)` 无 null 守卫 → `null-assert-deref`（都不改 verdict，A67 锁定）、`getContext(this)` 单独出现降为 advisory（A68，record_ohos 实测可用）、主包 `ios.`/`android.` 前缀方法不计入 ohos 缺口（A69，record 6.2.1 真实形状）；**A70/A71 设置参数收窄**（P-122：`assert(locationSettings is <私有子类>)` 且基类在 platform interface → `strict-settings-subtype-assert`，公开基类断言不误报）；**A72/A73 适配包自持通道半改**（`detectAdapterChannelSplit`：Dart 侧与 ArkTS 侧通道集合完全不相交 → `adapter-channel-split`，令 `ok=false`；单侧为空只说明没扫到，不告警）；**A74–A76 startAbility Promise 面**（P-123/P-124：`context.startAbility(want)` 未 `await`/未接 `then`/未用回调重载却随后回写结果 → `unobserved-start-ability`，A74b 锁 `await`/`.then().catch()`/回调三种正确写法不误报；`if (e.code = CODE)` → `assignment-in-condition`，赋值+比较和字符串里的等号不误报；`type:`/`typeString =`/`return` 位置的通配 MIME → `wildcard-mime-want`，具体类型不误报）；**A77/A78 错误透传面**（P-125/P-126：`catch (e)` 未归一化裸 string 拒绝 → `business-error-assumption`，`typeof === "string"`/`instanceof`/`String(e)` 不误报且纯日志不报；`result.error(code, call.method, 真实message)` 槽位错位 → `error-slot-swap`，正确顺序与空 details 不误报）；**A79–A81 取帧与错误码形状**（P-127/P-128/P-129：`PixelMapParams` 两个槽位都是裸标识符、同文件无 `getImageInfo`/比例计算 → `single-axis-pixelmap-override`（先探测尺寸补维不误报、显式常量不误报）；`AV_IMAGE_QUERY_(NEXT|PREVIOUS|CLOSEST)_SYNC` → `sync-query-option-fragile`（`AV_IMAGE_QUERY_CLOSEST` 与注释不误报，仅提示）；；**A83–A88 回包卫生（P-183/P-184）**：MethodChannel case 收下 result 却从不回包 → `case-no-reply`/error、case 缺 `break` 掉入下一 case → `case-fallthrough`/error（空 case 共享标签、末尾 case 不误报）；result 转发给 helper 能追踪回包不误报、事件回调链路无回包 → `callback-no-reply`/warning（不阻塞）；verdict `method-reply-gap`，error 级阻塞 `ok`、warning 不阻塞） |
| `node "$SKILL_DIR"/scripts/doctor.mjs --self-test` | 23 | 九类全覆盖、★ 恰好 6 项、evidence 齐全、id 唯一、gate 与 critical 一致；**D7–D13**：`devecocli` 必须是独立检查项、缺了不得阻塞 Gate 1（build hap 不依赖它）、`inferChannel` 分 stable/latest/prerelease/unknown、**全局目录不可写时拒绝自动安装且绝不 sudo 提权**（`_forceUnwritable` 注入）、已安装时版本走 `package.json` 而非 `--version`（后者固定 4.8s，启动即联网）、**自动安装默认超时 ≥240s**（实测冷装 138s / 252 个包，180s 会撞线）、**任何检查项不得以"抛出异常"收场**（`isCrashedCheck` 正负例 + 合成崩溃项；实测抓出 `walk` 未导入导致 ★ 判据恒失败）；**D14–D17 缺环境指引**：引用的文档与 §9 章节必须真实存在 / nextActions 穿过 `ProbeReport.guarded` 与 `add` 两层白名单 / 明确本 Skill 不自动装 SDK / `--fix` 可安装白名单只含 devecocli；**D18–D20 主机判据**：主机形态四分法（native-ohos/emulator/cross-build/unsupported，Linux x64 交叉构建放行，Linux arm64 / macOS-x86 / Windows-arm64 负例）/ df 只有表头时必须回退 `statfsSync` / E2 只认 `flutter_tools/pubspec.yaml` 里的 SSH 依赖，SSH remote + 干净 pubspec 不得阻塞 Gate 1；**D21–D23 Gate 1 与 PATH 遮蔽**：OHOS 引擎工件缺失必须 fail+critical / `SemanticsRole.slider` 缺分支与旧版补错均 fail / Linux 上 `env.tool.path_shadow` 必须真实执行、evidence 含 `which hvigorw` 原始输出（非 Linux skip） |
| `node "$SKILL_DIR"/scripts/build.mjs --self-test` | 47 | 产物判定、签名状态、`nextAction` 必须与证据一致、S2b 预检（SDK 版本折算/冲突/har 存在性/隐式 flutter_ohos 依赖/lib 相对 import 目标存在性/未知方法伪装/交互式授权无兜底/根工程 SDK 上界）；**B28–B30（P-214）** pub get 超时/网络失败回退 `--offline` 的准入（求解冲突/冷缓存不得回退）、锁探测四态（`LOCK_UNSUPPORTED` 不算故障）；**B31–B32（P-218）** AGC 自动签名网络层瞬态可重试一次、编译错误/签名缺配置不重试；**P-234** 冲突点名注入包时撤注入重解、撤过不撤/未点名不撤、`removeDependency` 只动 dependencies 与 overrides；**B37–B38（P-238）** 显式 Dart 入口必须透传 `-t`、未给入口不得凭空加 `-t`；**B39–B40（P-291）** S1b codegen 顺序、首建 har 三态；**B41–B46（P-292…P-296）** `--no-codesign`、AGC 登录快速中止、AOT 产物架构（arm64-v8a 必须是 aarch64，x86-64 快照必须红）、陈旧 x86-64 app.so 不得被 mtime 过滤漏检、失败时 nextAction 不得指向 parse_errors |
| `node "$SKILL_DIR"/scripts/audit_ohos_plugins.mjs --self-test` | 15 | Pigeon 通道差集审计：死代码命中、反向差集、clean、非构造调用不算注册、非 Pigeon 排除、跨行匹配、platforms.ohos 声明解析、插值后缀、动态注册、跨包 Pigeon 声明归类 |
| `node "$SKILL_DIR"/scripts/capability_map_audit.mjs --self-test` | 21 | 结构 + 质量下限：40 个能力族可解析、6/6 canonical 覆盖、每条映射必须有 module/syscap/kit/evidence、high 置信度不得低于 8；**CM15–CM18**：`--api-index` 对照真实 SDK 的负向用例（module/syscap/kit 拼错必须点名）；**CM19**：high 置信度下限断言；**CM20/CM21**：`evidence.runtime` 必须同时有 device/probe/observed，缺 observed 即红，并统计真机验证覆盖率。未提供 `--api-index` 时显式告警「尚未与真实 SDK 对照」，不静默通过 |
| `node "$SKILL_DIR"/scripts/benchmark_audit.mjs --self-test` | 69 | (覆盖重点见脚本 `--self-test` 输出) |
| `node "$SKILL_DIR"/scripts/runtime_matrix.mjs --self-test` | 13 | 运行时矩阵：flutter --version 输出解析（版本/rev 缺失即 null）、pubspec SDK 约束对矩阵求交集、换运行时 vs 换库判定、版本比较与范围匹配正负例 |
| `node "$SKILL_DIR"/scripts/acceptance_scorecard.mjs --self-test` | 24 | 零分母返回 null、未完成检查点计 0、同项目取最新；**S6：Skill 根只取 scripts/ 父目录**（换任一宿主布局都成立，不许硬编码 `.deveco/skills`）；**S13–S14（P-179）**：skipped 的 build 阶段不算已跑；构建前受阻单列且五类之和等于分母；**S15–S17（P-181）**：人工修复区分「测了 0 处」与「没测」、归档补读取同项目最新数值、补读不得污染严格口径；**S18–S19（P-181/P-185）**：逐项目矩阵首个阻塞阶段优先级固定；构建覆盖 2 尝试 0 成功必须是 0%（字段拼错不得变 NaN）；**S20–S22**：准入结论进矩阵归因、运行时声明/实测漂移必红、**非基准集项目跑通不得进任何分子**（含 triage 计数）；**S23**：上游不兼容占比过高时分母不可达必须点名（上限算术）；**S24**：`allAchieved` 严格口径 —— 人工修复必须测满分母才算 0，不能因"已测项目都是 0"判全达成 |
| `node "$SKILL_DIR"/scripts/search_ohos_adaptation.mjs --self-test` | 20 | 候选名生成、atomgit 名字匹配（fluttertpc_ 前缀）、N1 核实负向、git 依赖 HTTPS/SHA、排序（优先组织+可 git 换源优先）、决策必须问用户、★ triage 包名字段回归（`package` 非 `name`）、T-PLAT 平台实现包不纳入检索 |
| `node "$SKILL_DIR"/scripts/apply_community_override.mjs --self-test` | 20 | git override 幂等/原地更新/段边界、未核实候选拒绝、无确认不放行（含 decision-file 负向）、hosted 无 git 拒绝、插入顺序回归 |
| `node "$SKILL_DIR"/scripts/apply_adapter_asset.mjs --self-test` | 11 | 适配资产：版本 + sha256 校验、幂等写入、只改工程不写 pub-cache、哈希不符必须拒绝；A9 锁 10 个已实测资产（含 open_filex 主包 + `_ohos` 双资产、geocoding_ohos 注册修复、printing_ohos API 26 打印补丁） |
| `node "$SKILL_DIR"/scripts/run_pipeline.mjs --self-test` | 23 | ★ 退出码双向：eval 未跑时全过必须 0（分段集成测试不假红）、有失败必须 1、failed 非数组按失败处理；**P20–P22** hdc 目标位不得混用 flutter device id、app-probe 空 device 不得拼出 `"null"`、e2e 阶段透传 `--hdc-target`（负向）；**P14–P15（P-192）**：工具链版本必须进账本，`bin/cache/flutter.version.json` 解析缺失/空白一律 null，无真 flutter 时用 fixture 覆盖同一路径（不许因本机没装 flutter 判红） |
| `node "$SKILL_DIR"/scripts/run_evals.mjs --self-test` | 6 | ★ 未知 expect 键必须判失败（曾静默通过）、ok/断言数/断言 id/字段/检查点各自的正负例 |

**合计 1138 条断言，全绿才算可提交。**

> 另有 `scripts/export_templates.mjs`：无 `--self-test`，只做 `assets/templates` 的 `--write` / `--check`；
> 不进入 `SCRIPT_LIST`，也不计入 1138 条断言。

@note **上表逐行相加正好 1138，与 runner 的 `scripts=35 / totalAssertions=1138` 一致。** `selftest_all.mjs` 自身的 8 条自检不在表内，也不计入 1138。正文一律引用 **1138**。

> 条数以 `--self-test` 的实跑输出为准，不手抄。此前这份清单和 README 分别写"83 条"和"113 条"，两个数字互相矛盾且都不可复现 —— 现在两处都取实跑值，并由 `selftest_all.mjs` 统一汇总，杜绝手抄漂移。
> 上表数字也会漂移（本轮就因新增协议断言从 320 涨到 380）。**以 `selftest_all.mjs` 输出为唯一准绳**，本表仅作参考分布。
> 断言有效性靠**变异测试**验证：把历史缺陷改回代码，对应断言必须变红；不会变红的断言等于没有。

### shared/

- `scripts/shared/utils.mjs` — 公共底座：默认不经 shell、仅在 Windows `.cmd/.bat` 上使用受控 ComSpec 的 `run()`、带 evidence 的 `ProbeReport`、SDK 路径分级解析 `resolveSdkRoot()`（含平台默认候选位置）、`sdk-pkg.json` 与旧版 `oh-uni-package.json` 双结构读取、跨根聚合 `collectSdkAcrossRoots()`、报错归一化与指纹。它的 `--self-test` 同时聚合下列三套协议断言。
- `scripts/shared/plugin-protocol.mjs` — **协议判定**。`PROTOCOL` 常量、`detectProtocol()`（5 步优先级：显式 `ffiPlugin` > Pigeon 通道前缀 > MethodChannel 通道 > `dartPluginClass` > 兜底）、`bridgePlanFor()`、`validatePubspecPlatform()`。含 PR1–PR14。判错的后果是"用 Pigeon 模板生成 FFI 包"——编译可能过、真机必废。
- `scripts/shared/ffi-gen.mjs` — **FFI 生成**。渲染 6 个必需文件 + `CMakeLists.txt`（**逐字节对齐** `flutter create -t plugin_ffi --platforms ohos` 的真实产物，已 `diff` 验证 7/7 完全一致）。`checkFfiLayout` F1–F11 锁定硬约束：`externalNativeOptions.path = ../src/CMakeLists.txt`（相对 `ohos/`）、`apiType: stageMode`、**不生成 ArkTS 类**、**无 `ohos/index.ets`**、`index.d.ets` 必须存在（0 字节也要有）、`oh-package.json5` **无 `main` 字段**、`module.json5` type=har、pubspec 有 `ffiPlugin: true` 且**无 `pluginClass`**。含 FF1–FF19。
- `scripts/shared/pigeon-gen.mjs` — **Pigeon 生成**。`parsePigeonChannel()` / `groupPigeonChannels()` / `renderPigeonPlugin()` / `checkPigeonGenerated()`。核心是把回包线格式**只实现一次**（`PigeonReply.ok/error`）并保证 `reply` 恰好调用一次（`PigeonHandler` 全 try/catch）。校验 P1–P19 含★ 导入双向一致性（用到的 har 类型必须 import；import 的必须用到）。含 PG1–PG31，其中 PG21/PG22/PG26 是**指向断言本身的变异测试**。
- `scripts/shared/deveco-cli.mjs` — **`devecocli` 的探测与安装**（`@deveco/deveco-cli` 是独立 npm 包，不是 DevEco Studio 的附带物，只装 IDE 的机器没有它）。导出四个能力：
  - `detect()` —— **只读**，三层惰性查找（PATH → `~/.workbuddy/binaries/node/versions/*/bin/` → `npm prefix -g` + `lib/node_modules/`），命中即返回。**版本读 `package.json`、不执行 `--version`**：后者实测固定 4.8s（CPU 仅 12%，启动就在联网），改读文件后 4900ms → 14ms。读到的 `package.json` 必须校验 `name === '@deveco/deveco-cli'`，否则会把同一棵 `node_modules` 里别的包当成它 —— 那是"看起来成功"的错。
  - `install({channel='stable'})` —— 唯一会改动机器状态的入口，只由 `doctor --fix` 或用户明确要求触发。默认 `@stable` 而非 `latest`（`latest` 是 1.3.12，`stable` 是厂商给的 1.3.0-stable，自动安装不该把人推到未经背书的版本）。
  - `probeGlobalWritable()` —— 全局前缀可写 + 剩余空间 ≥0.5GB 才算可写。
  - `inferChannel(version)` —— stable / latest / prerelease / unknown。
  三条硬规则写进代码也写进断言：**探测只读**、**安装显式**、**绝不 sudo**（root 所有的全局包会让之后普通用户的 `devecocli update` 失败，"装好了但更新不了"比没装更难排查）。对应断言见 `doctor` 的 D7–D11。
- `scripts/selftest_all.mjs` — 全脚本自检的统一汇总入口：spawn 每个脚本的 `--self-test`、归一化字段后输出合计，是断言总数的唯一事实源，根治手抄数字漂移。

### 阶段 0 · 基准集冻结（验收分母从 0 变 N）

- `scripts/benchmark_audit.mjs` — 基准集审计。三种模式：`--yaml` 离线校验清单结构（配额 / SHA / 许可 / 分母口径 / 非实测 loc）、`--project` 审计已 clone 工程（真实行数 / 真实依赖 / 真实 commit）、`--remote` 联网核验上游元数据。**存在的理由是「清单里的数字哪来的」这个问题必须有可执行答案** —— 所以 `projects.yaml` 不许手写，只许审计产出。含 68 条断言，其中 M6/M7 是状态机反证（`frozen=false` 允许估算、`frozen=true` 必须实测）。

### 阶段 1 · 环境就绪

- `scripts/doctor.mjs` — 九类检测 + 6 项 ★ 判据（九类内嵌 3 + 独立 3），输出 `doctor.json`。Gate 1 的执行者。其中 `env.tool.devecocli` 一项**故意 `critical: false`**：`build hap` 靠 hvigorw 就够，签名/装机/分发才需要 devecocli，把它设成阻塞项会拦住只想跑通构建的人。缺了就报 `warn` 并声明 `autofix.available`（全局目录可写时才为 true），`--fix` 时才真的去装，装完**重新探测复验**——`npm i -g` 成功不等于 `devecocli` 可用。
- `scripts/runtime_matrix.mjs` — **运行时版本矩阵**：`references/runtimes.json` 登记各 Flutter fork（vanilla / oh-flutter / cpf-flutter）↔ Dart 版本 ↔ 可用 `sdk`/`flutter` 约束。`--probe` 读真实 `flutter --version`（版本/rev 缺失即判 null，不猜）；`--match` 读工程 pubspec 的 SDK 约束对矩阵求交集，明确回答「换运行时还是换库」，不靠试错。纯 Node、只读、结构化 JSON。

### 阶段 2 · 形态判定

- `scripts/scan_project.mjs` — 扫工程 → `project-graph.json`（唯一事实源）。**自带布局定位**：`locateAppDir()` 识别 pub workspace，把扫描锚点从「工程根」纠正到「真正的应用包目录」；输出 `project.appDir` / `layout` / `workspaceReason`，让每个数字是从哪个目录量出来的都可复核。
- `scripts/triage_plugins.mjs` — 三级判定链 → `triage.json`。内含 8 条 `NEVER` 断言与负向单测。**Gate 2 结论由纯函数 `computeGate2()` 产出**：空 `packages` 是「没判到」而非「全判完」，`coverage` 此时为 `null`。

### 阶段 2′ · 脚手架

- `scripts/patch_ohos.mjs` — `ohos/` 生成与补丁：build-profile / module.json5 / har 归集校验 / 签名前置。优先 `flutter create . --platforms ohos`（版本自洽），失败且骨架不完整才降级内置模板并**显式标注代价**。含 `--self-test`（68 条纯函数单测）与 H1–H3 / S1–S3 检查。

### 阶段 3 前置 · 社区适配优先（检索 → 询问操作人员 → 换源/编码适配）

- `scripts/fix_flutter_sdk.mjs` — **Flutter SDK 自愈（只改 SDK，不改工程）**：`--check` 只读，`--apply` 才写。三件事：按 engine 的 `dart:ui` 枚举决定是否补 `SemanticsRole.slider`（3.50 需要；3.44.9 无该成员时不得补）、把 tag 含 `+` 时的 `%252B` 改成 `%2B`、`flutter precache --ohos` 补齐缺失的 debug/release har（profile 可选，缺失只告警）。改文件前备份到 `<sdk>/.flutter-ohos-backups/`；含 2 条自检（幂等 + 负向）。
- `scripts/search_ohos_adaptation.mjs` — **只读检索** pub.dev / atomgit（优先 cpf-flutter、oh-flutter 组织）/ github 的鸿蒙适配版。每个候选必须核实 `platforms.ohos.pluginClass`（N1），未核实标 unverified 不冒充；任一源失败标 degraded 不伪造。输出候选清单 + **必须问操作人员的问题**。含 20 条自检断言（S18 锁定 triage 包名字段是 `package` 不是 `name`；S20 锁定 T-PLAT 平台实现包——triage 自称"不参与鸿蒙化"——不得纳入检索）。
- `scripts/apply_community_override.mjs` — **仅在操作人员明确确认后**以 git 依赖换源（`dependency_overrides`）。无确认只出计划不落盘；选「否」用 `--decline` 记录并指回 gen_bridge 编码适配。HTTPS-only、ref 优先 commit SHA、幂等、备份可回滚、provenance 记账。含 20 条自检断言（多条负向：无确认/未核实/hosted 无 git 一律拒绝）。

### 阶段 3 · 桥接生成

- `scripts/build_api_index.mjs` — 扫 SDK `.d.ts` → `api-index/`（by-capability / by-module / symbols.jsonl）。离线、秒级、可复现。
- `scripts/gen_bridge.mjs` — 3a 提取 `native-surface.json` → 3b 映射（带 `confidence`）→ 3c **按协议三分支生成**（MethodChannel / Pigeon / FFI）+ pubspec 补丁。内含 `ANCHORS` 锚表（14 条人工知识）、`--self-test`（**75 条**：锚表 35 + bind 13 + variant 8 + code 4 + surface 15，`breakdown` 字段分项自证）、Gate 3 的 C1–C10 检查。**`extractDartSurface()` 是整条链的入口**，它少提一条通道的后果是"Dart 侧 send 出去无人接听、Future 永远 pending、零报错"，因此单独用 D1–D15 锁定：Pigeon 4 方法各写同名局部变量必须提出 4 条（P-54 回归锁）、常量间接、变量→变量别名链（含成环不死循环）、多条规则命中后去重但不吞方法、**Pigeon 用 `.send()` 而非 `.invokeMethod()` 也必须提出方法**（P-61 回归锁）、声明未用的通道不算方法、非通道构造不误抓。**pubspec 补丁是幂等的**（连跑多次只留一个 `ohos:` 键）**且协议感知**：FFI 包只写 `ffiPlugin: true` 并主动清除残留的 `package`/`pluginClass`（升级自愈）。

### 阶段 4 · 验证收敛

- `scripts/build.mjs` — S1–S7 分步构建（含 S2b 预检：嵌入层/插件 har 的 `compatibleSdkVersion` 与工程折算 API 比对、插件 `file:` har 依赖存在性——两项都在 S4 之前拦下实测踩过的必炸问题），S4 默认带 `--no-tree-shake-icons`。**只跑命令不猜怎么修**；关键步骤失败即停（从属错误会掩盖首错）。留 `flutter --version` 全文与 SDK 命中层级，供 Gate 4 复现。
- `scripts/parse_errors.mjs` — 报错归一化 → 指纹 → 查指纹库。75 条错误模式（最具体优先）。`--self-test` 含 33 条断言：P1/P2/P3 专测**指纹稳定性**（换路径、换行号、换构建时长后指纹必须不变），**P9** 锁「适配包与 platform_interface 跨小版本漂移」必须归到 `adapter-interface-drift` 而不是笼统的 `dart-compile`。注意 `normalizeMessage` 里时间戳必须先于行号规则处理。**P-237** 起新增 AOT 指纹：`AbiSpecificInteger ... missing mapping for 'ohos_arm64'` 归到 `aot-abi-missing-ohos`，并把裸 `Dart snapshot generator failed with exit code 254` 单列为 `aot-snapshot-exit-254`（只作兜底指引，不与前者混判）。
- `scripts/patch_enum_dep.mjs` — **阶段 4 修复算子：枚举扩展补丁**。OHOS Flutter 在 `TargetPlatform` 增加 `ohos` 后，做穷尽 `switch` 的纯 Dart 包（material_ui / cupertino_ui）编译直接失败，改业务代码无用、降级也不是解法。算子从 `package_config.json` 定位实际包→复制到 `.flutter-ohos/forks/<pkg>/`（不污染 pub cache）→三类确定性文本插入（case 前置 / 或模式 / switch 表达式复制）→写 `pubspec_overrides.yaml` path 覆盖。默认 dry-run，`--apply` 才落盘，幂等。
- `scripts/patch_abi_mapping.mjs` — **阶段 4 修复算子：`Abi.ohosArm64` 映射补齐**。三方 FFI 包用 `@AbiSpecificIntegerMapping` 写死 Abi→整数类型常量表，OHOS fork 多一个 `Abi.ohosArm64` 键，缺键即 AOT `exit 254`（实测 `jni 1.2.1` 的 `Int32`，由 `sentry_flutter` 间接引入）。算子按报错类名反查声明包→fork→按 64 位 ARM 锚点补一行→写 path 覆盖；`linuxArm64`/`androidArm64` 都没有时**拒绝动手**（不拿 `macosArm64` 的 `Int64()` 改语义）。默认 dry-run，`--apply` 才落盘，幂等。
- `scripts/verify_device.mjs` — V1 设备连接 / V2 **SPKI 公钥比对**（不是证书指纹，且**必须拆链逐张比** —— AGC 的 `.cer` 是 3 张的链，只读第一张会拿到根 CA 导致误报）/ V3 安装 / V4-V5 冷启+进程存活 / V6 **日志免疫（命中即失败，即使 UI 正常）** / V7 控件树含 XComponent（白屏判定）/ V8 截图留证。`--self-test` 含 32 条断言，其中 S4 是**反证**（构造"CA 密钥 ≠ 叶子密钥"的链，证明只读第一张必然不匹配）。
- `scripts/eval_report.mjs` — 三个验收数字聚合，每个数字都带 `source: {file, field}` 可追溯；算不出的写"无法计算"，不写满分。附 `reproduce` 复现指令链。

### 消费侧审计（第三方适配包）

- `scripts/audit_ohos_plugins.mjs` — **Pigeon 通道注册完整性审计**。把 Dart 侧 `*.g.dart` 声明的 `dev.flutter.pigeon.*` 通道集合与 ArkTS 侧 `new BasicMessageChannel(...)` 实际注册的集合做差：差集非空 = 死代码（实现了但从未接线，运行时必报 channel-error）。产出 `plugin-audit.json`，MethodChannel 包自动跳过不误报。实测样本：file_selector_ohos 的 getDirectoryPath（P-16）。

## references/ — 领域知识（按需 Grep）

@note 加起来远超一次对话预算。先看下面的"什么时候读哪个"，再定向 Grep。

- `references/env-matrix.md` — **动手前读**。Flutter-ohos × DevEco × SDK × API 支持矩阵；本机已验证组合；ohos-3.22+ 必须 ARM 模拟器。
- `references/ohos-project-anatomy.md` — **改 `ohos/` 前读**。逐文件职责 + 必改点清单。
- `references/plugin-triage.md` — **判型有疑问时读**。四型可执行规则 + 误判反例。
- `references/arkts-bridge-contract.md` — **写 ArkTS 桥接前必读**。逐字取自 embedding har 源码与官方模板的接口契约。含"怎么自己复核"命令、9 条易错契约点、以及§10 已知未覆盖清单。
- `references/dependency-strategies.md` — **处理 T0 时读**。联合插件三形态 + `dependency_overrides` 陷阱。
- `references/pitfall-catalog.md` — **遇到怪现象时先 Grep 这里**。只收复现过并修好的条目，现 **297 条**（P-01…P-297，编号连续无断号），按「依赖形态 / 桥接外设 / 构建签名 / 日志验证 / 第三方适配包与 SDK 兼容 / 对照测试实测 / 多协议生成」分组编号。每条标注来源：`【真机】`（设备上实跑到的，带 hilog/栈）或 `【自检/审计】`（脚本自检、变异测试或源码审计抓出的，带可复跑命令与实际输出）—— 后者不降级，P-52/P-56/P-59 都是这条路径抓到的且已固化成会红的断言。每条六字段：现象 / 复现条件 / 根因 / 判别 / 修法 / 可自动化；`可自动化=是` 的标注了对应断言编号。文末"待验证清单"收已被怀疑但未实测的条目，**不许写进正文**。
- `references/error-fingerprints.jsonl` — 构建报错时查指纹 → 修复算子。
- `references/criteria-sources.md` — **被质疑判据时读**。每条判据的出处、核实方式、复现命令。
- `references/verification-protocol.md` — 真机验证协议与留证格式。

### references/capability-map/

@note **当前 40 个能力族 + `_index.md` + `_schema.md` 已落盘，6/6 canonical family 全覆盖。**
40 high / 0 medium / 0 low，映射 43 个 Flutter 包、48 个 syscap、117 条已知缺口；70/70 条映射已与本机
真实 SDK 索引对照（module / syscap / kit 全命中）。改完 yaml 必跑 `capability_map_audit.mjs`，
结构或质量下限掉线会直接判红。

- `_schema.md` — 能力族字段契约；`_index.md` — 按 canonical 族的索引与当前指标。
- storage：`storage-preferences` / `storage-secure` / `storage-database` / `file-picker`
- path：`file-paths`
- device：`device-identity` / `app-launch` / `device-app-links` / `device-open-with-system` / `device-toast` / `device-screen-brightness` / `device-battery` / `device-sensors` / `device-vibration` / `device-package-info` / `device-share` / `desktop-window` / `device-geolocation` / `device-geocoding` / `device-appgallery-update` / `device-volume-brightness`
- network：`network-connectivity` / `network-wifi-info` / `network-webview` / `network-background-download`
- media：`text-to-speech` / `media-video-playback` / `media-audio-recording` / `media-audio-session` / `media-audio-playback` / `media-camera` / `media-barcode-scan` / `media-image-compress` / `media-image-picker` / `media-pdf-view` / `media-gallery-save` / `media-print` / `media-audio-streaming`
- permission：`permission-acl` / `permission-biometric`
- `references/capability-map/api-index/by-capability.json` — syscap → 模块列表（约 300 个能力域）。
- `references/capability-map/api-index/by-module.json` — 模块 → kit / syscap / permission / since / 导出符号。
- `references/capability-map/api-index/symbols.jsonl` — 每个导出符号一行，含签名、since、permission、throws。
- `references/capability-map/api-index/names.zh.json` — ★ 中文语义桥（人工维护，唯一非自动项）。查"闪光灯"这类业务词先查这里。
- `references/capability-map/api-index/_index-manifest.json` — 索引清单与统计。

## benchmarks/ — 验收基准集（10 个项目 = 验收分母）

@note 这个目录的数字会直接进验收报告，规则比别处严：**清单不许手写，源码不入库，只留指纹。**

- `benchmarks/projects.yaml` — 10 个项目清单（3/4/2/1 四层配额）。每项含 repo / 40 位 commit / 许可 / loc + `locSource` / 插件画像 / `countedInDenominator` / 风险清单。当前 `frozen: false`（候选态），待评审冻结（决策点 D1）。
- `benchmarks/README.md` — 冻结规则与复现步骤。**改配额等于改验收口径**，必须同步改设计方案 §7.1。
- `benchmarks/snapshots/<id>.json` — 冻结指纹（commit + 源码 sha1 清单 + 期望功能清单）。
- `benchmarks/results/<run-id>/` — 每轮评测产物。

@note `locSource` 三态不可混用：`measured` = clone 后逐行数；`estimated` = 字节量折算（±30%）；`target` = 计划规模、尚未落地。**`frozen: true` 时脚本拒绝任何非 measured 的值**，因为估算一旦被抽查到，整份报告的可信度都会被连带质疑。

## assets/templates/

@note 本目录是**静态基线**：由 `scripts/export_templates.mjs` 从 `patch_ohos.mjs` /
`gen_bridge.mjs` 的内联模板渲染生成，运行时**不读取**（AGENTS.md ④）。
`--check` 已纳入 `docs/delivery-checklist.md`，漂移即失败。

- `ohos-app/api26/` — 13 个文件，`compatibleSdkVersion=26.0.0`；由内联模板渲染，**本轮 E2E 未直接构建本基线**（E2E 走 `flutter create` 骨架）。
- `ohos-app/api20/` — 13 个文件，`6.0.0(20)`；同一模板渲染的基线，**未构建验证**。
- `plugin-bridge/` — 6 个文件 + README；固定 fixture（MethodChannel + EventChannel +
  AbilityAware），生成的类实现 `FlutterPlugin` / `MethodCallHandler` / `AbilityAware` / `StreamHandler`，
  全 L3 空实现带 `UnimplementedError` 与 capability 名。
- `ability/EntryAbility.ets` — 已验证的单 Ability 入口（来自内联模板）。
- `ability/MixedEntryAbility.md` — 混合开发契约说明，**未构建验证**，不是可编译模板。
- 生成/校验：`node scripts/export_templates.mjs --write|--check`（默认 `--check`）。

## evals/

- `evals/evals.json` — 事实标准用例集，现 **14 条**（EV-01…EV-14）。每条 = 一个已知判据/坑 + 一条可执行核验 + 一手证据出处。用 `node "$SKILL_DIR"/scripts/run_evals.mjs`（可 `--only EV-13,EV-14`）逐条跑，核验失败即判据失效。EV-13/EV-14 覆盖「社区适配优先且必须询问操作人员」与「检索 N1 核实 + 三源降级不伪造」。
