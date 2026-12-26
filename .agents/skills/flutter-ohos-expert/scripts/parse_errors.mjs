#!/usr/bin/env node
/**
 * 阶段 4b：错误解析与指纹化
 *
 * 核心命题（这是整个"越用越快"承诺的物理基础）：
 *   第 1 个项目踩到 20 个坑，人工解决；第 10 个项目应该只剩 3 个新坑。
 *   做不到的唯一原因是——**错误没被归一化**，同一个错在不同机器上长得不一样，
 *   于是"见过"这件事在系统里不存在。
 *
 * 所以本脚本唯一的职责是：把构建输出切成一条条错误，给每条算一个稳定指纹，
 * 然后**去指纹库里查**。查到 → 直接给已验证的修法；查不到 → 标成 new，等人解决，
 * 解决后写回库。库是资产，脚本是账本。
 *
 * 指纹算法（见 utils.fingerprint）：
 *   sha1(stage | error_code | normalized_message | file_pattern)
 * 归一化必须去掉：绝对路径、行号列号、随机 hash、时间戳、耗时。
 *   去掉行号是关键——同一个 null 检查错误在文件挪了 5 行之后仍然是同一个坑。
 *
 * ★ 一个必须说清的边界：
 *   本脚本**不修**任何东西。它产出的是"诊断 + 建议"。
 *   修法由 build-fixer 子智能体执行，且必须 `steps: 24` 硬护栏（见 agents/build-fixer.md）。
 *   让解析脚本自己改文件，会出现"改了但不知道改了什么"的黑箱，
 *   下一轮 Gate 4 的"人工修复数为 0"就无法自证。
 */

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARTIFACTS,
  emit,
  ensureDir,
  exists,
  fingerprint,
  isCliEntry,
  isFile,
  normalizeMessage,
  parseArgs,
  readJson,
  readText,
  sha1,
  writeJson,
} from './shared/utils.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 错误模式库 —— 按"最具体优先"排列。
 *
 * 为什么顺序重要：`Cannot find name 'X'` 会被 ArkTS 规则也匹配到，
 * 如果 ArkTS 规则排在前面，一条真正的 TS 类型错会被误分类成 ArkTS 语法错，
 * 给出的修法就完全跑偏。所以：越具体的模式越靠前。
 *
 * 每条 pattern 的字段：
 *   id         稳定标识，进指纹
 *   stage      dart | ohos | ohpm | hvigor | arkts | link | sign | runtime
 *   re         正则（对归一化后的消息匹配）
 *   code       错误码提取（可选，从原始文本抓，如 ArkTS 的 00303083）
 *   filePattern 从消息里推断的文件类型，进指纹（.ets / .dart / oh-package.json5 ...）
 *   cause      人话解释"为什么"
 *   fix        已验证的修法（可执行的具体动作，不是"检查一下"）
 */
const PATTERNS = [
  // ── 签名 / 设备（最具体，优先）──
  {
    id: 'sign-no-profile',
    stage: 'sign',
    re: /(?:signingConfigs?[^.]*?(?:is )?(?:empty|null|not (?:set|configured))|没有配置签名|The signingConfig is not configured)/i,
    filePattern: 'build-profile.json5',
    cause: 'build-profile.json5 缺 signingConfigs。鸿蒙装真机必须签名，debug 也要。',
    fix: '在 build-profile.json5 的 app.signingConfigs 里补 name/type/material；material 指向 ~/.ohos/config 下的 p7b/cer。DevEco 里 File > Project Structure > Signing Configs 勾 Automatically generate signature 会写进去。',
  },
  {
    id: 'sign-cert-expired',
    stage: 'sign',
    re: /(?:certificate|profile)[^.]*?(?:expired|has expired|not valid)/i,
    filePattern: 'build-profile.json5',
    cause: '调试证书/Profile 过期（默认 90 天）。',
    fix: '删掉 ~/.ohos/config 下对应的 p7b/cer 后重新自动签名；或用 DevEco 重新申请调试证书。',
  },
  {
    id: 'sign-agc-autosign-failed',
    stage: 'sign',
    re: /Auto-signing failed:\s*(?:FormatException|SocketException|HandshakeException|ClientException|HttpException)/i,
    cause: 'AGC 自动签名在 HTTP 响应解码/网络层失败：实测 provision/add 偶发返回非 UTF-8（或空）响应体，Flutter 侧直接 utf8 解码抛 FormatException，把一次可重试的 5xx 伪装成"签名配置错误"。',
    fix: '先用同一条 build 命令重跑一次（实测第二次即成功并产出 signed.hap）。仍失败再按提示用 DevEco 配置调试签名；不要把该失败当成需要加参数绕过的问题。',
  },
  {
    id: 'device-not-found',
    stage: 'runtime',
    re: /(?:no (?:device|target) (?:found|connected)|device[^.]*?not found|hdc[^.]*?(?:error|fail)[^.]*?device)/i,
    cause: 'hdc 看不到设备。',
    fix: 'hdc list targets 确认；真机需开发者模式 + USB 调试授权；模拟器需先启动。',
  },

  {
    id: 'hooks-lock-timeout-nonflock',
    stage: 'build',
    re: /Could not acquire the lock[^\n]*hooks_runner[^\n]*\.lock/i,
    cause: 'hooks_runner 用 flock 串行化 .dart_tool/hooks_runner/shared/<pkg>/；工程目录所在文件系统不支持 flock（实测 HarmonyOS PC 的 /tmp 是 hmfs，lock 直接 EACCES errno 13）时，会空转 5 分钟后抛 TimeoutException，被 hvigor 包成 00308018。与插件、签名、SDK 无关。',
    fix: '把工程移到支持 flock 的目录（实测 /storage/... 的 hmdfs 可用）再构建；不要重试同一命令、不要删 .lock、不要改 hvigor。最小验证：对目标目录跑一次 Dart File.lock(FileLock.exclusive)，能 acquired 才会构建成功。',
  },

  {
    id: 'arkts-media-source-interface-drift',
    stage: 'arkts',
    re: /incorrectly implements interface[\s\S]{0,200}?MediaSource|missing the following properties from type 'MediaSource'/i,
    filePattern: '.ets',
    cause: '适配包的 MediaSource 类按旧 SDK 实现 media.MediaSource；API 23 新增 enableOfflineCache(boolean)、API 26 新增 getID(): string，ArkTS implements 逐成员核对，少一个就编译失败。实测 just_audio_harmonyos 0.0.1 在 API 26 直接报错。',
    fix: 'fork 适配包补齐缺失成员（enableOfflineCache 空实现、getID 返回已有 id 字段），用 dependency_overrides 指向本地副本；补齐后构建与真机播放均通过（P-245）。',
  },

  {
    id: 'build-print-ohos-api26-cancel-removed',
    stage: 'arkts',
    re: /Property 'cancelPrintJob' does not exist on type 'typeof print'/i,
    filePattern: '.ets',
    cause: 'API 26 的 @ohos.print 删除了 cancelPrintJob；printing_ohos 1.0.1 的 PrintingJob.cancelJob() 仍调用 print.cancelPrintJob，ArkTS 逐成员核对直接编译失败。',
    fix: '用 assets/adapters/printing_ohos/1.0.1 锁定资产，或手工移除该调用并保留 printingJobId 清空与 onCompleted(false, message)；取消能力降级为本地回调，打印启动路径不变。见 P-265。',
  },
  // ── ArkTS 语法 / 类型（0030xxxx 系列）──
  {
    id: 'arkts-syntax',
    stage: 'arkts',
    re: /(?:ArkTS:ERROR|arkts[^.]*?error|is not assignable to type|Property '[^']+' does not exist on type|Object literal must correspond to some explicitly declared class or interface|Use explicit types instead of "any")/i,
    code: /(00\d{6})/,
    filePattern: '.ets',
    cause: 'ArkTS 比 TypeScript 严格得多：不许 any、不许对象字面量隐式转接口、不许结构化类型。照抄 TS 写法几乎必然报错。',
    fix: '按报错给的类/接口显式声明；对象字面量前加 `as SomeInterface` 不够（ArkTS 不认），要么改成 `new SomeClass()`，要么显式标注变量类型让编译器按接口检查。',
  },
  {
    id: 'arkts-restricted-import',
    stage: 'arkts',
    re: /(?:Cannot find module '@ohos\/|Cannot find name 'BusinessError'|Module '"@ohos\/[^"]+"' has no exported member)/i,
    filePattern: '.ets',
    cause: '导入的 @ohos.* 模块名或导出成员与当前 SDK 版本不符（模块在某个 API level 才出现，或成员名记错了）。',
    fix: '用 references/capability-map/api-index 查该符号实际挂在哪个模块/接口上、since 是多少。典型：checkAccessToken 挂在 AtManager 上，不是 abilityAccessCtrl 顶层。',
  },

  // ── har / ohpm 依赖 ──
  {
    id: 'har-missing',
    stage: 'ohpm',
    re: /(?:Cannot find module '@ohos\/flutter_ohos'|Failed to resolve[^.]*@ohos\/flutter_ohos|dependency[^.]*?flutter_ohos[^.]*?not found)/i,
    filePattern: 'oh-package.json5',
    cause: 'ohos/oh-package.json5 没声明 @ohos/flutter_ohos，或 har/ 里没有对应文件。',
    fix: '先 flutter pub get 让 har 归集到 ohos/har/；再在 oh-package.json5 的 dependencies 里加 "@ohos/flutter_ohos": "file:./har/flutter.har"。不要手写路径到全局 SDK。',
  },
  {
    id: 'ohpm-network',
    stage: 'ohpm',
    re: /(?:ohpm[^.]*?(?:network|ETIMEDOUT|ENOTFOUND|registry)|registry[^.]*?(?:unreachable|timeout))/i,
    cause: 'ohpm 拉不到远端包。',
    fix: '检查 ohpm config 的 registry；离线环境需要先在联网机器上 ohpm install 后把 oh_modules 复制过来。这是环境问题，不是项目问题——不要改项目文件。',
  },
  {
    id: 'har-corrupt',
    stage: 'ohos',
    re: /(?:Failed to (?:read|unzip|extract)[^.]*\.har|Invalid (?:archive|har)[^.]*\.har|archive[^.]*?is not a valid)/i,
    filePattern: '.har',
    cause: 'har 损坏或为空。★ 高发原因：把 har 当 zip 用 unzip 解过（它是 gzip tar），unzip 会静默产出空目录。',
    fix: '删除 ohos/har/ 后重新 flutter pub get 让它重新归集。校验用 tar -tzf，不要用 unzip。',
  },

  // ── Dart / Flutter ──
  {
    id: 'runtime-path-provider-missing-temporary-dir',
    stage: 'runtime',
    re: /MissingPluginException[^\n]*getTemporaryDirectory/i,
    cause: 'just_audio 等包播放本地 asset 时用 path_provider.getTemporaryDirectory() 落缓存，而 path_provider 的 OHOS 实现拆在 path_provider_ohos 里，未加入依赖时通道无人注册。实测表现是 setAsset 后停在 loading。',
    fix: 'flutter pub add path_provider path_provider_ohos（实测 2.2.1），重新 pub get / 构建 / 安装（P-246）。',
  },

  {
    id: 'runtime-avplayer-pause-in-prepared',
    stage: 'runtime',
    re: /SignError:\s*The current state is prepared\.\s*Pause operation only supports playing/i,
    filePattern: '.log',
    cause: 'video_player 2.14.1 在 initialized 事件里立即 _applyPlayPause()，此时 isPlaying=false 触发 pause()；适配包无条件 avPlayer.pause()，AVPlayer 在 prepared 态拒绝该操作且未 catch，Promise 拒绝漏到 napi。实测伴随 position 恒 0、seekTo 无效（video_player_ohos 1.0.0 + API 26）。',
    fix: 'fork 适配包：pause() 仅在 avPlayer.state === playing 时调用；getPosition 改用 TIME_UPDATE 回调缓存的时间。修复前进度条不要以 value.position 为准。见 P-254。',
  },
  {
    id: 'runtime-sensors-eventstream-permission-denied',
    stage: 'runtime',
    re: /(?:dev\.fluttercommunity\.plus\/sensors\/[a-z]+[^\n]*Failed to open event stream\s*Permission denied|Failed to open event stream\s*Permission denied[\s\S]{0,200}?sensors_plus_ohos)/i,
    filePattern: '.log',
    cause: 'sensors_plus_ohos 的 HAR 不声明传感器权限，宿主 entry/module.json5 也没写 ACCELEROMETER/GYROSCOPE/MAGNETIC_FIELD 时，sensor.on 直接 Permission denied；Dart 侧只看到空事件流，不抛异常（实测 events=0）。',
    fix: '在宿主 entry/src/main/module.json5 requestPermissions 补 ACCELEROMETER / GYROSCOPE / MAGNETIC_FIELD（system_grant，安装即授予），重装后验证 merge_profile/default/module.json 与 bm dump。见 P-253。',
  },
  {
    id: 'runtime-isolate-callback-tree-shaken',
    stage: 'runtime',
    re: /No top-level getter '[^']+' declared/i,
    filePattern: '.log',
    cause: 'AOT tree shaking 删掉了 flutterCompute / FlutterIsolate.spawn 的回调：App 用 PluginUtilities.getCallbackHandle 按名字反查，但回调没有 vm:entry-point 标记，子 isolate 报 No top-level getter。实测 flutter_isolate 2.1.0 + flutter_isolate_ohos 1.0.0。',
    fix: '给传给 flutterCompute / FlutterIsolate.spawn 的顶层或 static 回调加 @pragma("vm:entry-point")，再跑 release 探针验证。见 P-256。',
  },
  {
    id: 'runtime-share-plus-system-app-required',
    stage: 'runtime',
    re: /SHARE_FAILED:\s*202:\s*Called by non-system application/i,
    filePattern: '.log',
    cause: 'share_plus_ohos 1.0.0 调用 HMS systemShare.ShareController.show；HarmonyOS PC / API 26 上普通应用被系统以 202 Called by non-system application 拒绝。通道本身可用（收到 SHARE_FAILED 回包），不是 MissingPluginException。',
    fix: '先确认设备形态与系统版本；当前 PC/API 26 上不把系统分享面板算作可用能力，应用内提供复制/保存替代路径，并在 capability gaps 标注。见 P-258。',
  },
  {
    id: 'runtime-geocoding-ohos-missing-dart-plugin-class',
    stage: 'runtime',
    re: /(?:(?:geocoding|GeocodingPlatform)[\s\S]{0,200}?Null check operator used on a null value|Null check operator used on a null value[\s\S]{0,200}?(?:geocoding|GeocodingPlatform))/i,
    filePattern: '.log',
    cause: 'geocoding_ohos 1.0.0 的 pubspec 只声明原生 pluginClass、缺 dartPluginClass；作为联合插件时 Flutter 不实例化 Dart 侧 GeocodingOhos，GeocodingPlatform.instance 仍是缺省实现，setLocaleIdentifier/placemarkFromCoordinates 在 Dart 层对 null 解引用。',
    fix: '给 geocoding_ohos 的 pubspec.yaml 补 dartPluginClass: GeocodingOhos（与 pluginClass 并列），或用 assets/adapters/geocoding_ohos/1.0.0 锁定资产安装；通道 flutter.baseflow.com/geocoding 与原生类不变。见 P-261。',
  },
  {
    id: 'runtime-record-ohos-mic-permission-not-granted',
    stage: 'runtime',
    re: /RecorderWrapper record[\s\S]{0,120}?Cannot read property __proto__ of undefined/i,
    filePattern: '.log',
    cause: 'record_ohos 1.0.0 的 hasPermission 恒返回 true，不查询系统授权；未授权 ohos.permission.MICROPHONE 时 createAVRecorder 失败，被包装成 __proto__ 访问异常，Dart 侧看不出是权限问题。',
    fix: '不要相信 hasPermission；start 前用 abilityAccessCtrl.requestPermissionsFromUser 申请 ohos.permission.MICROPHONE 并检查 authResult===0；module.json5 的权限项要带 reason/usedScene。见 P-262。',
  },
  {
    id: 'runtime-flutter-downloader-show-notification-false',
    stage: 'runtime',
    re: /ohos does not support setting showNotification to false/i,
    filePattern: '.log',
    cause: 'flutter_downloader_ohos 1.12.0 在 enqueue 阶段显式拒绝 showNotification=false，直接 result.error(8,...)，任务不会创建；且每次 enqueue 都强制弹系统保存选择器。',
    fix: '鸿蒙端固定传 showNotification: true；需要静默下载到应用私有目录时改用 request.agent 自行实现，或 fork 适配包去掉 DocumentViewPicker。见 P-263。',
  },
  {
    id: 'runtime-print-ohos-permission-201',
    stage: 'runtime',
    re: /no permission to access print service[\s\S]{0,80}?ErrorCode:\[201\]/i,
    filePattern: '.log',
    cause: '宿主 entry/module.json5 未声明 ohos.permission.PRINT（system_grant，normal 级，支持 2in1）时，printkit 以 ErrorCode:[201] 拒绝；printing 的 Dart Future 不会立即失败，而是一直挂起直到调用方超时。',
    fix: '在宿主 module.json5 的 requestPermissions 补 {"name":"ohos.permission.PRINT"} 后重装；再用 Printing.layoutPdf 确认系统打印面板弹出。见 P-266。',
  },
  {
    id: 'runtime-audio-streamer-missing-mic-permission',
    stage: 'runtime',
    re: /SetAudioStreamInfo failed[\s\S]{0,300}?(?:errorCode:-62980116|capturer is nullptr)/i,
    filePattern: '.log',
    cause: 'audio_streamer_ohos 0.0.2 不申请 ohos.permission.MICROPHONE，直接把 Dart 传入的 sampleRate 交给 audio.createAudioCapturer；未授权时 44100/48000 Hz 都可能在 SetAudioStreamInfo 阶段返回 -62980116（capturer 为 nullptr），事件流 0 chunk，Dart 侧只看到空流。',
    fix: '宿主在 module.json5 声明 MICROPHONE（含 reason/usedScene），启动时 requestPermissionsFromUser 并检查 authResult===0 后再 start；不要用固定 48000 Hz 绕过权限问题。见 P-267。',
  },
  {
    id: 'runtime-gal-ohos-method-name-mismatch',
    stage: 'runtime',
    re: /No implementation found for method (?:hasPermission|requestPermission) on channel gal/i,
    filePattern: '.log',
    cause: 'gal 3.0.1 把 Dart 侧 hasAccess/requestAccess 改名为 hasPermission/requestPermission；gal_ohos 1.0.0 原生 onMethodCall 仍只处理 hasAccess/requestAccess，通道已通但方法名对不上，运行时 MissingPluginException。',
    fix: '锁 gal 2.3.3 + gal_ohos 1.0.0（方法名与通道契约一致）；不要只升主包到 3.x。见 P-264。',
  },
  {
    id: 'dart-missing-plugin',
    stage: 'runtime',
    re: /MissingPluginException/,
    filePattern: '.dart',
    cause: 'Dart 侧调了 MethodChannel，但鸿蒙侧没有注册对应的 Plugin。编译能过，运行时才炸。',
    fix: '三处缺一不可：① 插件 pubspec.yaml 的 flutter.plugin.platforms.ohos 段有 package+pluginClass；② ohos/index.ets 导出该 Plugin 类；③ 插件 ohos/ 被主工程 oh-package.json5 依赖。跑 gen_bridge.mjs 会自动做 ①②，③ 需确认。',
  },
  {
    id: 'dart-datetime-nonnull-drift',
    stage: 'dart',
    re: /The argument type 'DateTime\?' can't be assigned to the parameter type 'DateTime'/i,
    filePattern: '.dart',
    cause: '适配包按 platform_interface 4.1.x 写 DateTime? timestamp，主包 geolocator 14.x 要求平台接口 ^4.4.0，4.4.x 把 Position.timestamp 收紧成非空 DateTime，kernel 编译才炸（实测 geolocator_ohos 0.0.3）。',
    fix: '二选一：fork 适配包把 timestamp: timestamp 改成 timestamp: timestamp ?? DateTime.now()，用 dependency_overrides 指向本地副本；或整体回退 geolocator 12.0.0 + platform_interface 4.1.1。不要只钉 interface（14.x 要求 ^4.4.0 会冲突）。见 P-252。',
  },
  {
    id: 'adapter-interface-drift',
    stage: 'dart',
    re: /(?:The argument type '[^']+\?' can't be assigned to the parameter type '[^']+'|(?:Class|Type) '[^']+' has no (?:getter|setter|method|property) '[^']+')/i,
    filePattern: '.dart',
    cause: '适配包按旧版 platform_interface 写，主包新版把接口字段从可空改成非空（或改了属性/方法）；caret 约束（^4.1.0）允许解析到 4.4.x，pub get 能过，kernel 编译才炸。',
    fix: '把主包回退到与适配包同期版本，并用 dependency_overrides 钉住 platform_interface；例如 geolocator 14.1.2 → 12.0.0 + geolocator_platform_interface: 4.1.1。或 fork 适配包按新接口改。见 P-121。',
  },
  {
    id: 'target-platform-ohos-exhaustive-switch',
    stage: 'dart',
    re: /(?:not exhaustively matched[\s\S]{0,240}?TargetPlatform\.ohos|doesn't match 'TargetPlatform\.ohos'|(?:missing|no)[^\n]{0,40}(?:case|match)[^\n]{0,40}TargetPlatform\.ohos)/i,
    filePattern: '.dart',
    cause: 'OHOS 版 Flutter 给 TargetPlatform 枚举加了 ohos 值。三方包（实测 material_ui 1.11.1，37 个文件）里的穷尽 switch 没有 ohos 分支，于是同一个包在 Android/iOS 能编、在鸿蒙编不过。这是依赖未适配鸿蒙枚举扩展，不是业务代码写错。',
    fix: '三条路按代价排序：① 换用不再穷尽 switch 的依赖版本（先查 pub 是否已发新版）；② 用 dependency_overrides 指向修好 TargetPlatform.ohos 的 fork；③ 在阶段 4 用确定性补丁给依赖补 case。三种都要在 pubspec 里留 provenance，不许改完不记录。',
  },
  {
    id: 'aot-abi-missing-ohos',
    stage: 'dart',
    re: /AbiSpecificInteger\s+'([A-Za-z0-9_]+)'\s+is\s+missing\s+mapping\s+for\s+'ohos_([A-Za-z0-9_]+)'/,
    filePattern: '.dart',
    cause: 'OHOS 的 Flutter fork 给 dart:ffi 的 Abi 枚举多加了 Abi.ohosArm64，而三方 FFI 包用 @AbiSpecificIntegerMapping 给每个 Abi 值写死常量表（实测 jni 1.2.1 的 Int32）。缺一个键就是 AOT 编译期错误：flutter build hap 只留 "Dart snapshot generator failed with exit code 254"，hvigor 再包一层 00308018，真正的错在 flutter assemble 的 stdout 里。',
    fix: '用报错里的类名跑 `node scripts/patch_abi_mapping.mjs --project <工程> --class <类名> --apply --error "<原始报错>"`：它会反查声明包、fork 到 .flutter-ohos/forks/、按 64 位 ARM 锚点补 ohosArm64 映射并写 path 覆盖；随后 flutter pub get 再重跑构建。锚点缺失时算子会拒绝动手，不要手改成 macosArm64 的值（语义不同）。',
  },
  {
    id: 'aot-snapshot-exit-254',
    stage: 'dart',
    re: /Dart snapshot generator failed with exit code 254/,
    cause: 'AOT（flutter assemble）非零退出的兜底行。254 只是"编译器自己 abort"，原因写在 assemble 输出里（实测 l3_smoothapp 是 AbiSpecificInteger 缺 ohosArm64 映射），不是 hvigor 的错。',
    fix: '不要改 hvigor 配置，也不要重试同一命令：先在 build.json 的 S4 evidence 里找第一条 `Error:` 行。命中 aot-abi-missing-ohos 就走 patch_abi_mapping.mjs；都没有就说明需要把新的 AOT 错误补进 parse_errors.mjs 的 PATTERNS。',
  },
  {
    id: 'pub-lint-constraint-conflict',
    stage: 'dart',
    re: /(?:flutter_lints[\s\S]{0,240}?version solving failed|version solving failed[\s\S]{0,240}?flutter_lints)/i,
    filePattern: 'pubspec.yaml',
    cause: '鸿蒙适配包把 flutter_lints 写成了普通 dependencies（实测 device_info_plus_ohos 0.0.8 要求 ^2.0.0），与新建工程模板的 dev_dependencies flutter_lints ^6.0.0 直接互斥，pub get 阶段就解不出依赖，源码一行都还没编。',
    fix: '临时把宿主 flutter_lints 降到 ^2.0.0 让依赖解析通过；长期方案是给适配包提 issue，把 lint 工具挪到 dev_dependencies。不要用 dependency_overrides 强压 lint 版本。',
  },
  {
    id: 'dart-ohos-accessor-missing',
    stage: 'dart',
    re: /(?:getter 'ohosInfo' isn't defined|Undefined class 'OhosDeviceInfo'|The getter '(?:ohosInfo|harmonyOsInfo)' isn't defined)/i,
    filePattern: '.dart',
    cause: 'device_info_plus 主包没有 OHOS 分支，鸿蒙能力由适配包以独立类 DeviceInfoOhosPlugin 暴露，按 Android/iOS 写法 DeviceInfoPlugin().ohosInfo 一定编译不过。',
    fix: '改成 import package:device_info_plus_ohos/device_info_plus_ohos.dart 后用 DeviceInfoOhosPlugin().ohosDeviceInfo；字段是 productModel / sdkApiVersion / deviceType / abiList，没有 model / sdkApiLevel。见 P-250。',
  },
  {
    id: 'dart-connectivity-result-shape',
    stage: 'dart',
    re: /value of type 'ConnectivityResult' can't be assigned to a variable of type 'List<ConnectivityResult>'|List<ConnectivityResult>' isn't a subtype of 'ConnectivityResult'/i,
    filePattern: '.dart',
    cause: 'connectivity_plus_ohos 把主包钉在 5.0.2（平台接口 1.2.4），返回单值 ConnectivityResult；6.x 文档写的是 List<ConnectivityResult>，签名不兼容。',
    fix: '按单值写 ConnectivityResult r = await Connectivity().checkConnectivity()，或在适配包升级前隔离 OHOS 分支；不要强行升级 platform_interface。见 P-251。',
  },
  {
    id: 'dart-compile',
    stage: 'dart',
    re: /(?:Error: [^.]*?(?:isn't defined|not found|is not a subtype)|Compiler message:)/i,
    filePattern: '.dart',
    cause: 'Dart 编译错。若迁移前能编译，多半是改了 pubspec 的平台约束或依赖版本。',
    fix: '先 git diff pubspec.yaml 确认没动过版本；再 flutter pub get && flutter analyze 定位。',
  },
  {
    id: 'icon-treeshake',
    stage: 'dart',
    re: /(?:tree[- ]shake[- ]icons[^\n]{0,120}(?:not supported|unsupported|isn't supported|cannot)|(?:Error|not supported|cannot)[^\n]{0,80}tree[- ]shake[- ]icons)/i,
    cause: '鸿蒙 target 不支持字体 tree-shaking。',
    fix: 'flutter build hap 加 --no-tree-shake-icons。build.mjs 已默认带此参数。',
  },
  {
    id: 'dart-sdk-null-safety-floor',
    stage: 'dart',
    re: /(?:lower bound of ["']?sdk:[^\n]*must be 2\.12\.0|only supports null safety|requires null safety)/i,
    filePattern: 'pubspec.yaml',
    cause: '工程声明的是 Dart 2 时代 SDK 下界（<2.12），而当前 Dart 3 只支持 null safety。pub get 会在源码编译前就失败，属于源码级不兼容，不是鸿蒙适配层能绕过的。',
    fix: '先做 null-safety 源码迁移并把 environment.sdk 提升到 >=3.0.0；再重跑 pub get。不要用 dependency_overrides 或忽略 SDK 约束掩盖，Dart 3 已移除 unsound null safety 模式。',
  },
  {
    id: 'dart-sdk-upper-bound-outdated',
    stage: 'dart',
    re: /(?:声明\s*sdk\s*上限[^\n]{0,100}Dart\s*2\s*时代|declared SDK (?:upper bound|ceiling)[^\n]{0,100}(?:Dart\s*2|is below))/i,
    filePattern: 'pubspec.yaml',
    cause: '工程 pubspec 的 environment.sdk 上限停在 Dart 2 时代（如 <3.0.0），但当前工具链是 Dart 3.x。pub 会对 >=2.12 的包放行解析，构建预检（build.mjs S2b）会拦下：源码大概率用到 Dart 3 已移除的 API。属于源码级不兼容，与鸿蒙适配层无关。',
    fix: '先做 Dart 3 源码迁移（改 environment.sdk 为 >=3.0.0 <4.0.0，并修掉被移除的 API，如 ImageProvider.load 的 DecoderCallback 参数），再构建。不要靠调低 Flutter 版本来绕过。',
  },
  {
    id: 'dart-final-class-dep',
    stage: 'dart',
    re: /(?:can't be extended outside of its library|because it's a final class)/i,
    filePattern: '.dart',
    cause: "三方依赖旧版本用 extends 继承了 Flutter 已改为 final 的类（如 IconData），与当前 Flutter 源码不兼容——不是工程业务代码的错。",
    fix: '升级该依赖到不再 extends 的兼容版本（先核对工程实际用到的 API 在新版本仍存在，避免 breaking change），再 flutter pub get。实跑 simple_icons 14.6.1→16.23.0 即此类。',
  },

  {
    id: 'flutter-symbol-collision',
    stage: 'dart',
    re: /is imported from both 'package:flutter\/[^']*' and/i,
    filePattern: '.dart',
    cause: "工程/依赖里的类型名与当前 Flutter 框架新导出的符号重名（实测 l1_ebook：项目自带 iridium 自建 SelectionListener 撞上 Flutter 3.27+ 的 selectable_region.SelectionListener）。是 Flutter 版本漂移导致的源码级不兼容，不是鸿蒙适配层的问题。",
    fix: "在 import 处用 show/hide 消除歧义，或升级该子包到适配当前 Flutter 的版本；不要靠调低 Flutter 版本来绕过。",
  },

  // ── hvigor ──
  {
    id: 'hvigor-sdk-version',
    stage: 'hvigor',
    re: /(?:compatibleSdkVersion[^.]*?(?:cannot be lower|invalid|not supported)|version[^.]*?is not (?:supported|installed)|00303083)/i,
    filePattern: 'build-profile.json5',
    cause: 'compatibleSdkVersion 与本地 SDK 不匹配。★ 这个字段不可猜——它要的格式是 "26.0.0(26)" 这种带括号 API level 的，单纯写 "26.0.0" 或 "18" 都报错。',
    fix: `从 $SDK/default/sdk-pkg.json 的 platformVersion 字段取原文（patch_ohos.mjs 已自动做）。当前机器解析出：见 build.json 的 meta.sdk。`,
  },
  {
    id: 'hvigor-module-dup',
    stage: 'hvigor',
    re: /(?:[Mm]odule[^.]*?already exists|duplicate module|modules[^.]*?duplicated)/i,
    filePattern: 'build-profile.json5',
    cause: 'build-profile.json5 的 modules 数组里有重复条目（多次跑脚手架脚本的常见后果）。',
    fix: '按 name 去重，只留一份。patch_ohos.mjs 的 H3 检测会报这个。',
  },
  {
    id: 'hvigor-task-fail',
    stage: 'hvigor',
    re: /(?:hvigor[^.]*?(?:ERROR|FAILURE)[^.]*?task|BUILD FAILED)/i,
    cause: 'hvigor 任务失败。这条是兜底——真正的错在它上面几行。',
    fix: '往上看第一条 ERROR。本脚本按"最具体优先"匹配，如果落到这条说明前面的模式都没覆盖，需要把真实错误补进 PATTERNS。',
  },
];

/**
 * 从构建输出里切出错误块。
 *
 * 为什么不能按行匹配：
 *   ArkTS / hvigor 的错是**多行块**（错误行 + 代码片段 + 箭头 + 建议修法），
 *   只抓错误行会丢掉"建议的修法"，而那往往是最有价值的部分。
 *   Dart 的错则是单行 + 缩进的代码片段。
 *   所以按"错误起始行"切块，块边界是下一条错误起始行。
 */
/**
 * 去掉证据里的命令回显行（`$ <cmd>` / `exit=<n>`）。
 *
 * ★ 为什么必须去掉：build.json 的 evidence 会把"执行了什么命令"放在最前面。
 *   如果命令里带 `--no-tree-shake-icons` 这类参数，正则就会把**参数本身**
 *   当成错误证据（实测：S4 因 AGC 自动签名 FormatException 失败，却被
 *   误判为 icon-treeshake）。命令是输入，不是诊断材料。
 */
export function stripCommandEcho(text) {
  if (!text) return '';
  return String(text)
    .split(/\r?\n/)
    .filter((l) => !/^\s*\$\s/.test(l) && !/^\s*exit=\d+\s*$/.test(l))
    .join('\n')
    .trim();
}

export function splitErrorBlocks(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const starts = [];

  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (/\bwarning\s*:/i.test(l) && !/(?:ArkTS:ERROR|\berror:)/i.test(l)) continue;
    if (
      /ERROR:|error:|Error:/.test(l)
      || /ArkTS:ERROR/.test(l)
      || /^FAILURE:/.test(l)
      || /\.(?:ets|ts|dart|json5?):\d+:\d+/.test(l) // file:line:col 形式
    ) {
      starts.push(i);
    }
  }

  if (starts.length === 0) {
    // 没有任何可识别的错误行：把末尾 40 行当成一个匿名块，至少让人看到原文
    const tail = lines.slice(-40).join('\n').trim();
    return tail ? [{ text: tail, startLine: Math.max(0, lines.length - 40), anonymous: true }] : [];
  }

  const blocks = [];
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k];
    // 每个块统一限制 60 行。此前只有最后一块有上限，首个关键错误若带长堆栈，
    // 后续行会全部并进同一块并挤掉分类/指纹所需的首屏正文。
    const end = Math.min(
      k + 1 < starts.length ? starts[k + 1] : lines.length,
      start + 60,
    );
    const chunk = lines.slice(start, end).join('\n').trim();
    if (chunk) blocks.push({ text: chunk, startLine: start + 1, anonymous: false });
  }
  return blocks;
}

/** 提取 file:line:col，用于 filePattern 与定位。 */
function extractLocation(blockText) {
  const m = blockText.match(/((?:[A-Za-z]:[\\/]|\/)[^\r\n()]*?\.(?:ets|ts|dart|json5?|yaml|har)|[^\s()]+\.(?:ets|ts|dart|json5?|yaml|har)):(\d+):(\d+)/);
  if (m) return { file: m[1], line: Number(m[2]), col: Number(m[3]) };
  const m2 = blockText.match(/([^\s()]+\.(?:ets|ts|dart|json5?|yaml|har))/);
  return m2 ? { file: m2[1], line: null, col: null } : null;
}

/** 从错误块里摘出 ArkTS/hvigor 的 6 位错误码。 */
function extractCode(blockText) {
  const m = blockText.match(/\b(00\d{6})\b/) ?? blockText.match(/\[([A-Z_]{3,})\]/);
  return m ? m[1] : '';
}

/** 按 filePattern 归类文件类型，让指纹不因具体文件名而漂移。 */
function filePatternOf(file) {
  if (!file) return '';
  const m = file.match(/\.(ets|ts|dart|json5|json|yaml|har)$/);
  if (m) return `.${m[1]}`;
  return '';
}

/** 分类一条错误块。 */
function classify(blockText, loc) {
  const norm = normalizeMessage(blockText);
  for (const p of PATTERNS) {
    if (p.re.test(norm.replace(/\bArkTS:ERROR\b:?/gi, ''))
      || p.re.test(blockText.replace(/\bArkTS:ERROR\b:?/gi, ''))) {
      return {
        pattern: p,
        code: extractCode(blockText) || (p.code ? (blockText.match(p.code)?.[1] ?? '') : ''),
      };
    }
  }
  return { pattern: null, code: extractCode(blockText) };
}

/**
 * 指纹库两级索引。
 *
 * ★ 为什么需要两级：库里的种子条目由 PATTERNS 导出，只有 id/pattern 没有 fp
 *   （fp 由 stage|code|归一化消息|filePattern 计算，种子没有消息原文，算不出来）。
 *   只按 fp 建索引，已知模式的命中率恒为 0 —— 指针"越用越快"就永远不成立。
 *   所以 fp 精确命中优先，patternId|filePattern|code 兜底。
 */
export function indexFingerprintLib(entries = []) {
  const byFp = new Map();
  const byPattern = new Map();
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    if (e.fp) byFp.set(e.fp, e);
    const pid = e.patternId ?? e.id;
    if (pid) byPattern.set(`${pid}|${e.filePattern ?? ''}|${e.code ?? ''}`, e);
  }
  return { byFp, byPattern };
}

/** jsonl 文本 → 条目数组。坏行只丢那一行，不许整库失效。 */
export function parseFingerprintLibText(text = '') {
  const entries = [];
  const bad = [];
  const lines = String(text ?? '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#')) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object') entries.push(v);
      else bad.push({ line: i + 1, reason: '不是对象' });
    } catch (e) {
      bad.push({ line: i + 1, reason: e?.message ?? 'JSON 解析失败' });
    }
  }
  return { entries, bad };
}

/**
 * 载入指纹库（jsonl，一行一条）。
 *
 * ★ 为什么用 jsonl 而不是 json 数组：
 *   库会随项目数增长，json 数组每次都要整体读写，多人协作时冲突面是整文件；
 *   jsonl 一行一条，追加不冲突，还能直接 grep。缺行/坏行只丢那一行。
 */
async function loadFingerprintLib(libPath) {
  if (!(await isFile(libPath))) return { entries: [], path: libPath, loaded: false };
  const text = await readText(libPath);
  // 坏行跳过：库是长期资产，不能因为一行手抖就整个不可用（丢行数要报出来）
  const { entries, bad } = parseFingerprintLibText(text);
  return { entries, bad, path: libPath, loaded: true };
}

/**
 * 项目准入结论（纯函数，供 eval_report / scorecard 复用）。
 *
 * 为什么要单独区分：验收分母是"10 个真实项目"，但有些项目在当前 Dart/SDK 上
 * 连 `pub get` 都过不去（Dart 2 空安全下界），这不是鸿蒙适配失败。
 * 把两者混在一起，会让"编译成功率"这个数字既不可辩护、也无法指导修复。
 *
 *   admitted            构建没有失败检测项
 *   rejected-upstream   源码自身在当前工具链上不成立（如 dart-sdk-null-safety-floor）
 *   adaptation-failure  能进构建，失败在 ohos/arkts/hvigor/sign/dart 编译等环节
 *   unknown             没有 build.json，未验证
 *
 * ★ rejected-upstream 仍留在原始分母里（不偷偷变 100%），只是单列出来，
 *   并要求用备选池项目替换该基准位（见 projects.yaml openQuestions Q3）。
 */
// 判定门槛：失败发生在"当前 Dart/Flutter 根本编不过这堆源码"，与鸿蒙适配层无关。
// 每条都来自真实构建输出（l1_osc 的 Dart 2 下界、l1_ebook 的 IconData final 与符号冲突）。
const UPSTREAM_INCOMPAT_FP = new Set([
  'dart-sdk-null-safety-floor',
  'dart-sdk-upper-bound-outdated',
  'dart-final-class-dep',
  'flutter-symbol-collision',
]);

export function classifyAdmission(build) {
  if (!build) return { verdict: 'unknown', reason: '没有 build.json，准入未验证' };
  const failed = (build.checks ?? []).filter((c) => c.status === 'fail');
  if (!failed.length) return { verdict: 'admitted', reason: '构建无失败检测项' };

  const hits = [];
  const seen = new Set();
  for (const c of failed) {
    const text = c.evidence ?? c.detail ?? '';
    for (const b of splitErrorBlocks(text)) {
      const loc = extractLocation(b.text);
      const { pattern } = classify(b.text, loc);
      if (!pattern || seen.has(pattern.id)) continue;
      seen.add(pattern.id);
      hits.push({ id: pattern.id, stage: pattern.stage, step: c.id });
    }
  }
  const upstream = hits.filter((h) => UPSTREAM_INCOMPAT_FP.has(h.id));
  const ids = hits.map((h) => h.id);
  if (upstream.length) {
    return {
      verdict: 'rejected-upstream',
      fingerprints: ids,
      steps: [...new Set(upstream.map((h) => h.step))],
      reason: '工程源码在当前 Dart/SDK 上无法成立，失败发生在鸿蒙适配之前',
    };
  }
  return {
    verdict: 'adaptation-failure',
    fingerprints: ids,
    steps: [...new Set(failed.map((c) => c.id))],
    reason: hits.length ? '失败可归因到适配/构建环节' : '构建失败但没有命中指纹，需人工归类',
  };
}

async function mainFn() {
  const args = parseArgs();

  if (args['self-test'] === true) {
    const cases = runSelfTest();
    const failed = cases.filter((c) => !c.pass);
    await emit({
      schema: 'flutter-ohos-expert/parse-errors-selftest@1',
      ok: failed.length === 0,
      patterns: PATTERNS.length,
      assertions: cases.length,
      pass: cases.length - failed.length,
      failures: failed,
      results: cases,
    }, { exitCode: failed.length === 0 ? 0 : 2 });
    return;
  }

  const logPath = typeof args.log === 'string' ? args.log : null;
  const buildPath = args.build ?? args._[0];
  const outDir = path.resolve(args.out ?? '.flutter-ohos');
  const libPath = path.resolve(args.lib ?? path.join(HERE, '..', 'references', 'error-fingerprints.jsonl'));
  const append = args.append === true;
  const dryRun = args['dry-run'] === true;

  if (!buildPath && !logPath) {
    await emit({
      schema: 'flutter-ohos-expert/parse-errors@1',
      ok: false,
      error: '缺少 --build 参数（指向 build.json）',
      usage: 'node scripts/parse_errors.mjs --build .flutter-ohos/build.json [--lib references/error-fingerprints.jsonl] [--append]',
    }, { exitCode: 2 });
    return;
  }

  const log = logPath ? await readText(logPath) : null;
  const buildRes = logPath
    ? { value: log == null ? null : { checks: [{ id: 'log', status: 'fail', evidence: log }] }, error: logPath }
    : await readJson(buildPath);
  if (!buildRes.value) {
    await emit({ schema: 'flutter-ohos-expert/parse-errors@1', ok: false, error: `读不到 ${logPath ? '构建日志' : 'build.json'}：${buildRes.error}` }, { exitCode: 2 });
    return;
  }
  const build = buildRes.value;

  // 从 build.json 里收集所有失败步骤的输出
  const failedChecks = (build.checks ?? []).filter((c) => c.status === 'fail');
  const rawChunks = failedChecks.map((c) => ({
    stepId: c.id,
    title: c.title,
    text: [c.evidence, c.detail].find((value) => typeof value === 'string' && value.trim())
      ?? `步骤 ${c.id} 失败，构建报告未提供诊断文本`,
  }));

  const lib = await loadFingerprintLib(libPath);
  const { byFp: libIndex, byPattern: libPatternIndex } = indexFingerprintLib(lib.entries);

  const errors = [];
  const seen = new Set();

  for (const chunk of rawChunks) {
    const text = stripCommandEcho(chunk.text) || `步骤 ${chunk.stepId} 失败，构建报告未提供诊断文本`;
    const blocks = splitErrorBlocks(text);
    for (const b of blocks) {
      const loc = extractLocation(b.text);
      const { pattern, code } = classify(b.text, loc);
      const stage = pattern?.stage ?? guessStage(b.text, chunk.stepId);
      const fp = fingerprint({
        stage,
        code,
        message: b.text,
        filePattern: filePatternOf(loc?.file ?? ''),
      });

      // 同一份输出里同一个指纹只报一次：重复条目会让"错误数"这个数字失真
      if (seen.has(fp)) continue;
      seen.add(fp);

      const knownByFp = libIndex.get(fp) ?? null;
      const file = loc?.file?.split(/[\\/]/).at(-1) ?? '';
      const seed = pattern && [file, filePatternOf(file)]
        .map((key) => libPatternIndex.get(`${pattern.id}|${key}|${code}`)
          ?? libPatternIndex.get(`${pattern.id}|${key}|`)).find(Boolean);
      const known = knownByFp ?? seed;
      errors.push({
        fp,
        stage,
        code,
        patternId: pattern?.id ?? null,
        confidence: pattern ? 'high' : 'low',
        file: loc?.file ?? null,
        // ★ 行号只做展示，不进指纹 —— 文件挪 5 行不该变成"新坑"
        line: loc?.line ?? null,
        col: loc?.col ?? null,
        message: collapseWs(b.text).slice(0, 600),
        normalized: normalizeMessage(b.text).slice(0, 400),
        cause: pattern?.cause ?? null,
        fix: pattern?.fix ?? null,
        stepId: chunk.stepId,
        library: known
          ? {
            known: true,
            source: knownByFp ? 'fingerprint' : 'pattern-seed',
            resolvedAt: known.resolvedAt ?? null,
            verified: known.verified ?? false,
            fix: known.fix ?? null,
            hits: known.hits ?? 1,
          }
          : { known: false },
      });
    }
  }

  // 统计三个数字（Gate 4 要求可复现的那三个）
  const summary = {
    total: errors.length,
    matched: errors.filter((e) => e.patternId).length,
    unknown: errors.filter((e) => !e.patternId).length,
    known: errors.filter((e) => e.library.known).length,
    new: errors.filter((e) => !e.library.known).length,
    byStage: countBy(errors, (e) => e.stage),
    byPattern: countBy(errors.filter((e) => e.patternId), (e) => e.patternId),
  };

  // 写回库：只写"已验证过"的条目，未验证的不进库（否则库会被猜测污染）
  let appended = 0;
  if (append && !dryRun) {
    await ensureDir(path.dirname(libPath));
    const { appendFile } = await import('node:fs/promises');
    const lines = [];
    for (const e of errors) {
      if (e.library.known) continue;
      if (!e.patternId) continue; // 未归类的不能进库：没有可复用的修法
      lines.push(JSON.stringify({
        fp: e.fp,
        stage: e.stage,
        code: e.code,
        patternId: e.patternId,
        filePattern: filePatternOf(e.file ?? ''),
        message: e.normalized,
        cause: e.cause,
        fix: e.fix,
        verified: false,        // ★ 默认未验证，必须人工确认后才改 true
        hits: 1,
        firstSeen: new Date().toISOString(),
        resolvedAt: null,
      }));
      appended += 1;
    }
    if (lines.length) {
      const previous = await readText(libPath);
      const separator = previous && !previous.endsWith('\n') ? '\n' : '';
      await appendFile(libPath, `${separator}${lines.join('\n')}\n`, 'utf8');
    }
  }

  // 库命中统计：这是"越用越快"是否成立的唯一证据
  const libStats = {
    path: path.relative(process.cwd(), libPath),
    loaded: lib.loaded,
    entries: lib.entries.length,
    hitRate: summary.total ? Number((summary.known / summary.total).toFixed(3)) : null,
    appended: appended || 0,
    note: lib.loaded
      ? `库内 ${lib.entries.length} 条，本次命中 ${summary.known}/${summary.total}`
      : '指纹库不存在，本次全部按 new 处理（首次跑项目正常）',
  };

  const payload = {
    schema: 'flutter-ohos-expert/parse-errors@1',
    ok: true,
    generatedAt: new Date().toISOString(),
    project: build.project ?? null,
    buildPath: buildPath ?? null,
    logPath,
    mode: build.mode ?? null,
    errors,
    summary,
    library: libStats,
    nextAction: buildNextAction(errors, summary),
  };

  await ensureDir(outDir);
  await writeJson(path.join(outDir, ARTIFACTS.errorReport ?? 'error-report.json'), payload);
  await emit(payload, { exitCode: 0 });
}

function collapseWs(s) {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

function countBy(arr, fn) {
  const m = {};
  for (const x of arr) {
    const k = fn(x) ?? '(none)';
    m[k] = (m[k] ?? 0) + 1;
  }
  return m;
}

/** 模式库没覆盖时，按文本里出现的工具名猜阶段，让指纹至少分得开。 */
function guessStage(text, stepId) {
  if (/ArkTS|\.ets\b|arkts/i.test(text)) return 'arkts';
  if (/hvigor|BUILD FAILED/i.test(text)) return 'hvigor';
  if (/ohpm|oh_modules/i.test(text)) return 'ohpm';
  if (/\.dart\b|Dart/i.test(text)) return 'dart';
  if (/\.har\b/.test(text)) return 'ohos';
  return stepId ? `step:${stepId}` : 'unknown';
}

function buildNextAction(errors, summary) {
  if (errors.length === 0) return '无错误。进入设备验证：node scripts/verify_device.mjs';
  const newOnes = errors.filter((e) => !e.library.known && e.patternId);
  const unknown = errors.filter((e) => !e.patternId);
  const parts = [];
  if (newOnes.length) parts.push(`${newOnes.length} 条新模式（有建议修法），确认后可 --append 入库`);
  if (unknown.length) parts.push(`${unknown.length} 条未归类 —— 需要人工看原文，然后把模式补进 parse_errors.mjs 的 PATTERNS`);
  parts.push('修完重跑 node scripts/build.mjs，直到本脚本返回 0 条错误');
  return parts.join('；');
}

// ─────────────────────────────────────────────────────────────
// 自检
// ─────────────────────────────────────────────────────────────

/**
 * 自检的重点不是"正则能不能匹配"，而是**指纹稳不稳**。
 *
 * 指纹不稳的后果是隐蔽的：库看起来在长大，但永远不命中，
 * 于是"第 10 个项目提速"这个承诺静默失效，而没有任何报错提示。
 * 所以 P 系列用例专门测这件事：同一个错，换了路径/行号/耗时之后，指纹必须不变。
 */
export function runSelfTest() {
  const cases = [];
  const fpOf = (text, stage = 'arkts', code = '') => fingerprint({
    stage, code, message: text, filePattern: filePatternOf(extractLocation(text)?.file ?? ''),
  });

  // P1 ★ 核心：同一错误挪了行号、换了项目路径，指纹必须一致
  {
    const a = `ERROR: ArkTS:ERROR File: /Users/alice/proj/ohos/entry/src/main/ets/Foo.ets:12:5\nObject literal must correspond to some explicitly declared class or interface`;
    const b = `ERROR: ArkTS:ERROR File: /home/bob/other/ohos/entry/src/main/ets/Foo.ets:87:5\nObject literal must correspond to some explicitly declared class or interface`;
    cases.push({
      id: 'P1',
      name: '指纹稳定：换路径 + 换行号后同一错误指纹不变',
      pass: fpOf(a, 'arkts', '00303083') === fpOf(b, 'arkts', '00303083'),
      got: `${fpOf(a, 'arkts', '00303083').slice(0, 8)} vs ${fpOf(b, 'arkts', '00303083').slice(0, 8)}`,
    });
  }

  // P2 ★ 反向：不同错误必须指纹不同，否则库会把两个坑合成一个
  {
    const a = `ERROR: Cannot find module '@ohos/flutter_ohos'`;
    const b = `ERROR: MissingPluginException(No implementation found for method getPlatformVersion)`;
    cases.push({
      id: 'P2',
      name: '指纹区分：不同错误指纹必须不同',
      pass: fpOf(a, 'ohpm') !== fpOf(b, 'runtime'),
      got: 'distinct',
    });
  }

  // P3 归一化必须吃掉耗时与时间戳（否则每次构建都是"新错误"）
  {
    const a = 'BUILD FAILED in 12s at 2026-01-02T03:04:05.678Z';
    const b = 'BUILD FAILED in 240s at 2026-11-30T19:44:01.002Z';
    cases.push({
      id: 'P3',
      name: '归一化吃掉耗时/时间戳：指纹不随构建时长变化',
      pass: normalizeMessage(a) === normalizeMessage(b),
      got: normalizeMessage(a),
    });
  }

  // P4 每个模式都能匹配至少一条它自己的样例（防止改正则时改坏）
  {
    const samples = {
      'sign-no-profile': 'ERROR: The signingConfig is not configured',
      'arkts-syntax': 'ArkTS:ERROR Property \'foo\' does not exist on type \'Bar\'',
      'har-missing': "Cannot find module '@ohos/flutter_ohos'",
      'icon-treeshake': 'Error: tree-shake-icons is not supported for target ohos',
      'dart-final-class-dep': "Error: The class 'IconData' can't be extended outside of its library because it's a final class.",
      'dart-sdk-null-safety-floor': 'The lower bound of "sdk: \'>=2.0.0-dev.68.0 <3.0.0\'" must be 2.12.0 or higher to enable null safety. The current Dart SDK (3.14.0) only supports null safety.',
      'dart-sdk-upper-bound-outdated': '工程 pubspec 声明 sdk 上限 3.0（Dart 2 时代），但当前 SDK 是 Dart 3.14。Dart 3.0 移除了大量 API',
      'hvigor-sdk-version': 'ERROR: compatibleSdkVersion 18 cannot be lower than 24',
      'dart-missing-plugin': 'MissingPluginException(No implementation found for method getPlatformVersion)',
      'har-corrupt': 'Failed to read /tmp/x/flutter.har: archive is not a valid',
      'hvigor-module-dup': 'ERROR: module entry already exists',
      'adapter-interface-drift': "///position_ohos.dart:73:18: Error: The argument type 'DateTime?' can't be assigned to the parameter type 'DateTime'.",
    };
    let bad = [];
    for (const p of PATTERNS) {
      const s = samples[p.id];
      if (!s) continue; // 没给样例的模式不强制
      if (!(p.re.test(s) || p.re.test(normalizeMessage(s)))) bad.push(p.id);
    }
    cases.push({
      id: 'P4',
      name: '每个有样例的模式都能匹配到自己的样例',
      pass: bad.length === 0,
      got: bad.length ? `未匹配：${bad.join(', ')}` : `${Object.keys(samples).length} 个样例全中`,
    });
  }

  // P5 ★ 顺序正确性：ArkTS 的类型错不得被 hvigor 兜底模式抢走
  {
    const text = 'ArkTS:ERROR Property \'x\' does not exist on type \'Y\'';
    const { pattern } = classify(text, null);
    cases.push({
      id: 'P5',
      name: '分类优先级：具体模式优先于兜底模式',
      pass: pattern?.id === 'arkts-syntax',
      got: pattern?.id ?? '(未分类)',
    });
  }

  // P6 错误块切分能切开两条连续错误（否则两条会被算成一条，错误数失真）
  {
    const text = [
      'ERROR: ArkTS:ERROR File: /a/Foo.ets:10:3',
      'Object literal must correspond',
      'ERROR: Cannot find module \'@ohos/flutter_ohos\'',
    ].join('\n');
    const blocks = splitErrorBlocks(text);
    cases.push({
      id: 'P6',
      name: '错误块切分：连续两条错误必须切成两块',
      pass: blocks.length === 2,
      got: `${blocks.length} 块`,
    });
  }

  // P7 filePattern 归类：.ets/.dart 要能识别，未知文件不臆造
  {
    const ok = filePatternOf('a/Foo.ets') === '.ets'
      && filePatternOf('lib/main.dart') === '.dart'
      && filePatternOf('ohos/oh-package.json5') === '.json5'
      && filePatternOf('README') === '';
    cases.push({ id: 'P7', name: 'filePattern 归类正确且不臆造', pass: ok, got: 'checked 4' });
  }

  // P9 ★ 适配包/接口跨小版本漂移必须归到 adapter-interface-drift，而不是笼统 dart-compile（P-121）
  {
    const real = "Error: The argument type 'int?' can't be assigned to the parameter type 'int'.\n"
      + ' - \'int\' is from \'dart:core\'.\n     count: count,';
    const generic = "Error: Undefined name 'foo'";
    const { pattern } = classify(real, null);
    const { pattern: genericPattern } = classify(generic, null);
    cases.push({
      id: 'P9',
      name: 'platform_interface 跨小版本漂移归到 adapter-interface-drift（DateTime 已有专用指纹 P23），普通 Dart 错不被抢走',
      pass: pattern?.id === 'adapter-interface-drift' && genericPattern?.id !== 'adapter-interface-drift',
      got: pattern?.id + ' / ' + (genericPattern?.id ?? '(未分类)'),
    });
  }

  // P8 完全无法识别的输出不得静默返回空（否则"0 条错误"会是假通过）
  {
    const blocks = splitErrorBlocks('some totally unrelated noise\nline2\nline3');
    cases.push({
      id: 'P8',
      name: '不可识别输出也必须有匿名块（否则 0 错误是假通过）',
      pass: blocks.length === 1 && blocks[0].anonymous === true,
      got: `${blocks.length} 块，anonymous=${blocks[0]?.anonymous}`,
    });
  }


  // P10 ★ classifyAdmission 正向：无失败项 = admitted；有失败但无上游特征 = adaptation-failure
  {
    const admitted = classifyAdmission({ checks: [{ id: 'S1', status: 'pass' }] });
    const adapted = classifyAdmission({
      checks: [{ id: 'B3', status: 'fail',
        evidence: 'ERROR: ArkTS:ERROR File: ohos/entry/src/main/ets/Foo.ets:12:5\nObject literal must correspond to some explicitly declared class or interface' }],
    });
    cases.push({
      id: 'P10',
      name: 'classifyAdmission：全过判 admitted，ArkTS 错判 adaptation-failure',
      pass: admitted.verdict === 'admitted' && adapted.verdict === 'adaptation-failure',
      got: `${admitted.verdict} / ${adapted.verdict}`,
    });
  }

  // P11 ★ classifyAdmission 负向：上游 Dart 2 空安全下界（l1_osc 真实输出）必须
  //    判 rejected-upstream —— 这条失败发生在鸿蒙适配之前，不能算成适配能力不行。
  {
    const real = [
      'exit=1',
      'stdout: Resolving dependencies...',
      "stderr: The lower bound of \"sdk: '>=2.0.0-dev.68.0 <3.0.0'\" must be 2.12.0'",
      'or higher to enable null safety.',
      '',
      'The current Dart SDK (3.14.0) only supports null safe',
    ].join('\n');
    const r = classifyAdmission({ checks: [{ id: 'S1', status: 'fail', evidence: real }] });
    cases.push({
      id: 'P11',
      name: 'classifyAdmission（负向）：Dart 2 空安全下界判 rejected-upstream，不得算适配失败',
      pass: r.verdict === 'rejected-upstream',
      got: `${r.verdict} fps=${(r.fingerprints ?? []).join(',')}`,
    });
  }

  // P12 ★ classifyAdmission 负向：没有 build.json 必须 unknown，不得默认 admitted
  {
    const r = classifyAdmission(null);
    cases.push({
      id: 'P12',
      name: 'classifyAdmission（负向）：无 build.json 判 unknown，不得默认通过',
      pass: r.verdict === 'unknown',
      got: r.verdict,
    });
  }


  // P13 ★ classifyAdmission 负向：l1_ebook 的真实构建输出（IconData final + 符号冲突）
  //      必须判 rejected-upstream —— 两条都是 Flutter 版本漂移，不是鸿蒙适配失败。
  {
    const real = [
      "stdout: start hap build...",
      "stderr: ../../../../../../../.pub-cache/git/flutter-icons-08896106a8486e8e29ac0904dc47bf79e762fc5a/lib/src/flutter_icon_data.dart:4:31: Error: The class 'IconData' can't be extended outside of its library because it's a final class.",
      "class FlutterIconData extends IconData {",
      "packages/iridium/components/navigator/lib/src/epub/selection/annotation_popup.dart:2:1: Error: 'SelectionListener' is imported from both 'package:flutter/src/widgets/selectable_region.dart' and 'package:mno_navigator/src/epub/selection/selection_listener.dart'.",
    ].join('\n');
    const r = classifyAdmission({ checks: [{ id: 'S4', status: 'fail', evidence: real }] });
    const hitFinal = (r.fingerprints ?? []).includes('dart-final-class-dep');
    const hitCollision = (r.fingerprints ?? []).includes('flutter-symbol-collision');
    cases.push({
      id: 'P13',
      name: 'classifyAdmission（负向）：IconData final + 符号冲突判 rejected-upstream，两条指纹都要命中',
      pass: r.verdict === 'rejected-upstream' && hitFinal && hitCollision,
      got: `${r.verdict} fps=${(r.fingerprints ?? []).join(',')}`,
    });
  }

  // P14 ★ classifyAdmission：build.mjs S2b 的真实预检输出（声明 SDK 上限 3.0 / Dart 2 时代）
  //      必须判 rejected-upstream —— 这是源码级不兼容，不能算成鸿蒙适配失败。
  //      实测事故：l2_pikapika 在 S2b 被拦下，旧指纹库无对应模式 → 落到 adaptation-failure。
  {
    const real = '工程 pubspec 声明 sdk 上限 3.0（Dart 2 时代），但当前 SDK 是 Dart 3.14。Dart 3.0 移除了大量 API（如 ImageProvider.load 的 DecoderCallback 参数），源码会在 S4 报 "Type \'X\' not found"。';
    const r = classifyAdmission({ checks: [{ id: 'S2b', status: 'fail', evidence: real }] });
    cases.push({
      id: 'P14',
      name: 'classifyAdmission（负向）：声明 SDK 上限过旧（S2b）判 rejected-upstream，不得算适配失败',
      pass: r.verdict === 'rejected-upstream' && (r.fingerprints ?? []).includes('dart-sdk-upper-bound-outdated'),
      got: `${r.verdict} fps=${(r.fingerprints ?? []).join(',')}`,
    });
  }

  // P15 ★ 实测 l1_patterns：material_ui 1.11.1 的 TargetPlatform 穷尽 switch
  //      必须归到专用模式（此前 6 条真实 Dart 错误全落 unknown）；普通 Dart 错不得被抢走。
  {
    const real = "Error: The type 'TargetPlatform' is not exhaustively matched by the switch cases since it doesn't match 'TargetPlatform.ohos'.";
    const real2 = 'lib/app.dart:52:5: Error: The type \'TargetPlatform\' is not exhaustively matched by the switch cases\n  since it doesn\'t match \'TargetPlatform.ohos\'.';
    const { pattern } = classify(real, { file: 'lib/app.dart' });
    const { pattern: p2 } = classify(real2, { file: 'lib/app.dart' });
    const { pattern: generic } = classify("Error: Undefined name 'foo'", { file: 'lib/main.dart' });
    cases.push({
      id: 'P15',
      name: 'TargetPlatform.ohos 穷尽 switch 命中专用模式（单行 + 折行两种排版），普通 Dart 错不被抢',
      pass: pattern?.id === 'target-platform-ohos-exhaustive-switch'
        && p2?.id === 'target-platform-ohos-exhaustive-switch'
        && generic?.id !== 'target-platform-ohos-exhaustive-switch',
      got: `${pattern?.id ?? '(未分类)'} / ${p2?.id ?? '(未分类)'} / ${generic?.id ?? '(未分类)'}`,
    });
  }

  // P16 ★ 指纹库命中：没有 fp 的种子条目必须能按 patternId|filePattern|code 命中
  //      （负向）未知模式不得命中 —— 否则 known 恒为 0 或恒为全部，两个都是假数字。
  {
    const entries = [
      { id: 'target-platform-ohos-exhaustive-switch', filePattern: '.dart', fix: 'F' },
      { fp: 'deadbeef', stage: 'dart', code: '', patternId: 'dart-compile', filePattern: '.dart', fix: 'G' },
    ];
    const { byFp, byPattern } = indexFingerprintLib(entries);
    const seeded = byPattern.get('target-platform-ohos-exhaustive-switch|.dart|');
    const byFpHit = byFp.get('deadbeef');
    const unknown = byPattern.get('no-such-pattern|.dart|');
    cases.push({
      id: 'P16',
      name: '指纹库两级索引：无 fp 的种子条目可按 pattern 命中，未知模式不命中',
      pass: seeded?.fix === 'F' && byFpHit?.fix === 'G' && unknown == null,
      got: `seed=${seeded?.fix ?? 'miss'} fp=${byFpHit?.fix ?? 'miss'} unknown=${unknown == null ? 'miss(正确)' : 'hit(错误)'}`,
    });
  }

  // P17 ★ 负向：坏行只丢那一行，好行必须留下（库是长期资产，一行手抖不能整库失效）
  {
    const text = [
      '# comment',
      '{"id":"a","filePattern":".dart"}',
      '{"id":"b",,,}',
      '',
      '{"id":"c","filePattern":".ets"}',
    ].join('\n');
    const { entries, bad } = parseFingerprintLibText(text);
    cases.push({
      id: 'P17',
      name: '指纹库坏行容错：坏行计数并跳过，好行全部保留',
      pass: entries.length === 2 && bad.length === 1 && entries.map((e) => e.id).join(',') === 'a,c',
      got: `entries=${entries.map((e) => e.id).join(',')} bad=${bad.length}`,
    });
  }

  // P18 ★ 实测 l2_deer S4：证据里的命令回显带 --no-tree-shake-icons，
  //      真实失败是 AGC 自动签名 FormatException。命令参数不得被当成错误证据。
  {
    const evidence = [
      '$ /path/to/flutter build hap --release --no-tree-shake-icons',
      'exit=1',
      'stdout: start hap build...',
      'Auto-signing: requesting debug provisioning profile from AGC...',
      'stderr: Auto-signing failed: FormatException: Missing extension byte (at offset 4)',
      '请通过DevEco Studio打开ohos工程后配置调试签名',
    ].join('\n');
    const stripped = stripCommandEcho(evidence);
    const blocks = splitErrorBlocks(stripped);
    const ids = blocks.map((b) => classify(b.text, null).pattern?.id ?? '(未分类)');
    cases.push({
      id: 'P18',
      name: '命令回显不参与分类：带 --no-tree-shake-icons 的 AGC 签名失败不得判成 icon-treeshake',
      pass: !ids.includes('icon-treeshake') && ids.includes('sign-agc-autosign-failed'),
      got: ids.join(','),
    });
  }

  // P19 ★ 负向保护：真正的 tree-shake-icons 错误仍必须命中（收紧正则不能把真错丢掉）
  {
    const { pattern } = classify('Error: tree-shake-icons is not supported for target ohos', null);
    const { pattern: p2 } = classify('Error: Font subsetting failed: tree-shake-icons is not supported', null);
    cases.push({
      id: 'P19',
      name: 'icon-treeshake 收紧后仍命中真实错误（两种排版）',
      pass: pattern?.id === 'icon-treeshake' && p2?.id === 'icon-treeshake',
      got: `${pattern?.id ?? '(未分类)'} / ${p2?.id ?? '(未分类)'}`,
    });
  }

  // P20 ★ 实测 l3_smoothapp AOT：AbiSpecificInteger 缺 ohosArm64 映射必须命中专用模式；
  //      （负向）只有 254 / 别的架构缺映射 / 普通 AOT 失败都不得误判成它。
  {
    const real = "Error: error: AbiSpecificInteger 'Int32' is missing mapping for 'ohos_arm64'.\nDart snapshot generator failed with exit code 254";
    const only254 = 'Target ohos_aot_release_ohos-arm64 failed: Dart snapshot generator failed with exit code 254';
    const otherArch = "Error: error: AbiSpecificInteger 'Int32' is missing mapping for 'android_arm64'.";
    const otherAbort = 'Dart snapshot generator failed with exit code 255';
    const hit = classify(real, null).pattern?.id;
    const g254 = classify(only254, null).pattern?.id;
    const arch = classify(otherArch, null).pattern?.id;
    const abort = classify(otherAbort, null).pattern?.id;
    cases.push({
      id: 'P20',
      name: 'AbiSpecificInteger 缺 ohos_arm64 命中 aot-abi-missing-ohos；只有 254 / 别的架构 / 255 不误判',
      pass: hit === 'aot-abi-missing-ohos'
        && g254 === 'aot-snapshot-exit-254'
        && arch !== 'aot-abi-missing-ohos'
        && abort !== 'aot-abi-missing-ohos',
      got: `${hit ?? '(未分类)'} / ${g254 ?? '(未分类)'} / ${arch ?? '(未分类)'} / ${abort ?? '(未分类)'}`,
    });
  }

  // P21 ★ 实测 audio_probe（HarmonyOS 7 / API 26）三连：/tmp 无 flock 的 hooks 锁超时、
  //      MediaSource 接口漂移、path_provider 缺 OHOS 实现。各自必须命中专用指纹；
  //      （负向）只有 TimeoutException / 普通 ArkTS 错误 / 普通 MissingPluginException 不得被抢走。
  {
    const lockReal = [
      'Could not acquire the lock to /tmp/audio_probe/.dart_tool/hooks_runner/shared/objective_c/.lock.',
      'Target build_hooks failed: TimeoutException after 0:05:00.000000: Could not acquire the lock to .../objective_c/.lock.',
      'ERROR: Error Code: 00308018 Unknown Error',
    ].join('\n');
    const lockNoise = 'Target build_hooks failed: TimeoutException after 0:05:00.000000';
    const mediaReal = [
      'ERROR: 10505001 ArkTS Compiler Error',
      "Error Message: Class '.../MediaSource'.default' incorrectly implements interface '...media'.default.MediaSource'.",
      "Type 'MediaSource' is missing the following properties from type 'MediaSource': enableOfflineCache, getID",
    ].join('\n');
    const arktsPlain = "ArkTS:ERROR File: Foo.ets:1:1\nType 'string' is not assignable to type 'number'.";
    const ppReal = 'PROBE: error=MissingPluginException(No implementation found for method getTemporaryDirectory on channel plugins.flutter.io/path_provider)';
    const mpPlain = 'MissingPluginException(No implementation found for method getRenderContext on channel rive_native)';
    const ids = {
      lock: classify(lockReal, null).pattern?.id,
      lockNoise: classify(lockNoise, null).pattern?.id,
      media: classify(mediaReal, null).pattern?.id,
      arkts: classify(arktsPlain, null).pattern?.id,
      pp: classify(ppReal, null).pattern?.id,
      mp: classify(mpPlain, null).pattern?.id,
    };
    cases.push({
      id: 'P21',
      name: 'API 26 三连指纹：hooks 锁超时 / MediaSource 接口漂移 / path_provider 缺实现各自命中，普通错误不被抢走',
      pass: ids.lock === 'hooks-lock-timeout-nonflock'
        && ids.lockNoise !== 'hooks-lock-timeout-nonflock'
        && ids.media === 'arkts-media-source-interface-drift'
        && ids.arkts === 'arkts-syntax'
        && ids.pp === 'runtime-path-provider-missing-temporary-dir'
        && ids.mp === 'dart-missing-plugin',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P22 ★ 实测 bundle_probe_a(API 26) 三连：适配包 lint 依赖冲突、device_info 缺 ohosInfo 访问器、
  //      connectivity 返回值形状从 6.x 回退到 5.x。各自必须命中专用指纹；
  //      （负向）不涉及 flutter_lints 的普通 version solving failed、别的 undefined_getter、
  //      别的 List 赋值错误不得被抢走。
  {
    const lintReal = [
      'Because bundle_probe depends on device_info_plus_ohos any which depends on flutter_lints ^2.0.0,',
      'flutter_lints ^2.0.0 is required.',
      'So, because bundle_probe depends on flutter_lints ^6.0.0, version solving failed.',
    ].join('\n');
    const lintNoise = 'Because app depends on foo any which depends on bar ^1.0.0, bar ^1.0.0 is required. So, because app depends on bar ^2.0.0, version solving failed.';
    const accReal = "error - The getter 'ohosInfo' isn't defined for the type 'DeviceInfoPlugin'. (undefined_getter at lib/main.dart:47)";
    const accNoise = "error - The getter 'ohosDeviceInfo' isn't defined for the type 'DeviceInfoPlugin'. (undefined_getter at lib/main.dart:48)";
    const connReal = "error - A value of type 'ConnectivityResult' can't be assigned to a variable of type 'List<ConnectivityResult>'. (invalid_assignment at lib/main.dart:56)";
    const connNoise = "error - A value of type 'int' can't be assigned to a variable of type 'List<String>'. (invalid_assignment at lib/main.dart:57)";
    const ids = {
      lint: classify(lintReal, null).pattern?.id,
      lintNoise: classify(lintNoise, null).pattern?.id,
      acc: classify(accReal, null).pattern?.id,
      accNoise: classify(accNoise, null).pattern?.id,
      conn: classify(connReal, null).pattern?.id,
      connNoise: classify(connNoise, null).pattern?.id,
    };
    cases.push({
      id: 'P22',
      name: '适配包三连指纹：lint 依赖冲突 / 缺 ohosInfo 访问器 / ConnectivityResult 形状回退各自命中，近似错误不被抢走',
      pass: ids.lint === 'pub-lint-constraint-conflict'
        && ids.lintNoise !== 'pub-lint-constraint-conflict'
        && ids.acc === 'dart-ohos-accessor-missing'
        && ids.accNoise !== 'dart-ohos-accessor-missing'
        && ids.conn === 'dart-connectivity-result-shape'
        && ids.connNoise !== 'dart-connectivity-result-shape',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P23 ★ 实测 bundle_probe_b(API 26)：geolocator_ohos 0.0.3 的 DateTime? → DateTime
  //      必须命中专用指纹（修法不同于通用 adapter-interface-drift：14.x 要求 interface ^4.4.0，
  //      不能只钉 interface）；（负向）别的可空类型漂移仍归 adapter-interface-drift，
  //      DateTime? → String 不得被抢走。
  {
    const real = "lib/src/location/position_ohos.dart:73:18: Error: The argument type 'DateTime?' can't be assigned to the parameter type 'DateTime'.";
    const otherType = "error - The argument type 'int?' can't be assigned to the parameter type 'int'. (invalid_assignment at lib/main.dart:9)";
    const otherTarget = "error - The argument type 'DateTime?' can't be assigned to the parameter type 'String'. (invalid_assignment at lib/main.dart:10)";
    const ids = {
      real: classify(real, null).pattern?.id,
      otherType: classify(otherType, null).pattern?.id,
      otherTarget: classify(otherTarget, null).pattern?.id,
    };
    cases.push({
      id: 'P23',
      name: 'DateTime 非空化漂移命中专用指纹，其他可空类型仍归 adapter-interface-drift，改错目标类型不被抢走',
      pass: ids.real === 'dart-datetime-nonnull-drift'
        && ids.otherType === 'adapter-interface-drift'
        && ids.otherTarget !== 'dart-datetime-nonnull-drift',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P24 ★ 实测 bundle_probe_b(API 26) 两条运行时指纹：AVPlayer 在 prepared 态被 pause、
  //      sensors EventChannel 因缺权限打不开。（负向）别的状态名、别的插件通道
  //      Permission denied 不得被抢走。
  {
    const avReal = '11-27 00:29:31.869 2283 2283 E C02B2B/xample.bundle_probe_b/CommonNapi: #1275 SignError: The current state is prepared. Pause operation only supports playing.';
    const avNoise = '11-27 00:29:31.869 2283 2283 E C02B2B/xample.bundle_probe_b/CommonNapi: #1275 SignError: The current state is playing. Seek operation is not supported.';
    const senReal = [
      'E Flutter: EventChannel#dev.fluttercommunity.plus/sensors/accelerometer --> Failed to open event streamPermission denied.',
      '    at setupSensor (entry|sensors_plus_ohos|1.0.0|src/main/ets/components/plugin/StreamHandlerPlus.ts:30:16)',
    ].join('\n');
    const senNoise = 'E Flutter: EventChannel#dev.fluttercommunity.plus/connectivity/status --> Failed to open event streamPermission denied.';
    const ids = {
      av: classify(avReal, null).pattern?.id,
      avNoise: classify(avNoise, null).pattern?.id,
      sen: classify(senReal, null).pattern?.id,
      senNoise: classify(senNoise, null).pattern?.id,
    };
    cases.push({
      id: 'P24',
      name: '运行时双指纹：AVPlayer prepared 态 pause 拒绝 / sensors 事件流权限拒绝各自命中，近似日志不被抢走',
      pass: ids.av === 'runtime-avplayer-pause-in-prepared'
        && ids.avNoise !== 'runtime-avplayer-pause-in-prepared'
        && ids.sen === 'runtime-sensors-eventstream-permission-denied'
        && ids.senNoise !== 'runtime-sensors-eventstream-permission-denied',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P25 ★ 实测 bundle_probe_c(API 26)：flutterCompute 回调没标 vm:entry-point，
  //      AOT 报 No top-level getter；普通 NoSuchMethodError / MissingPluginException 不得被抢走。
  {
    const real = "Unhandled Exception: RemoteError: NoSuchMethodError: No top-level getter '_square' declared.";
    const noise = "Unhandled Exception: NoSuchMethodError: Class 'Foo' has no instance getter 'bar'.";
    const ids = {
      real: classify(real, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P25',
      name: 'AOT isolate 回调被裁剪命中专用指纹，普通 getter 错误不被抢走',
      pass: ids.real === 'runtime-isolate-callback-tree-shaken'
        && ids.noise !== 'runtime-isolate-callback-tree-shaken',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P26 ★ 实测 bundle_probe_d(API 26 PC)：share_plus_ohos 1.0.0 拉起 systemShare
  //      被系统以 202 拒绝；别的分享错误（无上下文 / 用户取消）不得被抢走。
  {
    const real = 'PROBE_D::share::status=dismissed raw=SHARE_FAILED: 202: Called by non-system application. ms=6';
    const noiseContext = 'PROBE_D::share::ERROR PlatformException(SHARE_FAILED, -1: no context, null, null)';
    const noiseCancel = 'PROBE_D::share::status=dismissed raw=share canceled by user';
    const ids = {
      real: classify(real, null).pattern?.id,
      noiseContext: classify(noiseContext, null).pattern?.id,
      noiseCancel: classify(noiseCancel, null).pattern?.id,
    };
    cases.push({
      id: 'P26',
      name: 'systemShare 非系统应用 202 命中专用指纹，其他分享失败不被抢走',
      pass: ids.real === 'runtime-share-plus-system-app-required'
        && ids.noiseContext !== 'runtime-share-plus-system-app-required'
        && ids.noiseCancel !== 'runtime-share-plus-system-app-required',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P27 ★ 实测 bundle_probe_e(API 26)：geocoding_ohos 缺 dartPluginClass 时
  //      Dart 层抛 Null check；普通空指针（无 geocoding 上下文）不得被抢走。
  {
    const real = 'PROBE_E::geocoding::ERR Null check operator used on a null value';
    const realAlt = 'Unhandled Exception: Null check operator used on a null value\n#0      GeocodingPlatform.setLocaleIdentifier (package:geocoding_platform_interface/...)';
    const noise = 'Unhandled Exception: Null check operator used on a null value\n#0      main.<anonymous closure> (package:foo/main.dart:9)';
    const ids = {
      real: classify(real, null).pattern?.id,
      realAlt: classify(realAlt, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P27',
      name: 'geocoding 缺 dartPluginClass 的空指针命中专用指纹，无 geocoding 上下文的空指针不被抢走',
      pass: ids.real === 'runtime-geocoding-ohos-missing-dart-plugin-class'
        && ids.realAlt === 'runtime-geocoding-ohos-missing-dart-plugin-class'
        && ids.noise !== 'runtime-geocoding-ohos-missing-dart-plugin-class',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P28 ★ 实测 bundle_probe_e(API 26)：record_ohos 未授权 MIC 时的 __proto__ 异常；
  //      普通 JS 层 __proto__ 错误不得被抢走。
  {
    const real = 'PROBE_E::record::ERR PlatformException(RecorderWrapper record, Cannot read property __proto__ of undefined, null, null)';
    const noise = "Unhandled Exception: TypeError: Cannot read property __proto__ of undefined at main.dart:9:3";
    const ids = {
      real: classify(real, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P28',
      name: 'record 未授权麦克风的 RecorderWrapper 异常命中专用指纹，普通 __proto__ 错误不被抢走',
      pass: ids.real === 'runtime-record-ohos-mic-permission-not-granted'
        && ids.noise !== 'runtime-record-ohos-mic-permission-not-granted',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P29 ★ 实测 bundle_probe_e(API 26)：flutter_downloader_ohos 拒绝 showNotification=false；
  //      只有 task=null 不足以判因，必须出现原生拒绝文本。
  {
    const real = 'ohos does not support setting showNotification to false.';
    const noise = 'PROBE_E::download::showNotification_false task=null';
    const ids = {
      real: classify(real, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P29',
      name: '下载器 showNotification=false 的原生拒绝命中专用指纹，只有 task=null 不被抢走',
      pass: ids.real === 'runtime-flutter-downloader-show-notification-false'
        && ids.noise !== 'runtime-flutter-downloader-show-notification-false',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P30 ★ 实测 bundle_probe_f(API 26)：printing_ohos 1.0.1 在 API 26 调用已删除的
  //      print.cancelPrintJob；普通 ArkTS 语法错误不得被抢走。
  {
    const real = "Property 'cancelPrintJob' does not exist on type 'typeof print'\nAt PrintingJob.ets:144";
    const noise = "Property 'foo' does not exist on type 'typeof bar'";
    const ids = {
      real: classify(real, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P30',
      name: 'printing_ohos API 26 的 cancelPrintJob 缺失命中专用指纹，普通 Property 错误不被抢走',
      pass: ids.real === 'build-print-ohos-api26-cancel-removed'
        && ids.noise !== 'build-print-ohos-api26-cancel-removed',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P31 ★ 实测 bundle_probe_f(API 26)：未声明 ohos.permission.PRINT 时 printkit 201；
  //      只有 ErrorCode:[201] 不足以判因，必须出现 print service 权限文本。
  {
    const real = 'printkit: CheckPermission ... Current tokenId permission is -1\nprintkit: no permission to access print service, ErrorCode:[201]';
    const noise = 'print service unavailable, ErrorCode:[201]';
    const ids = {
      real: classify(real, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P31',
      name: '打印服务 201 权限拒绝命中专用指纹，普通 201 不被抢走',
      pass: ids.real === 'runtime-print-ohos-permission-201'
        && ids.noise !== 'runtime-print-ohos-permission-201',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P32 ★ 实测 bundle_probe_f(API 26)：未授权 MICROPHONE 时 44100/48000 Hz
  //      都可能在 SetAudioStreamInfo 阶段失败；普通采集错误不得被抢走。
  {
    const real = 'AudioCapturer: [comm][InitAudioStream]SetAudioStreamInfo failed\nAudioCapturer: [CreateCapturer]capturer is nullptr\nAudioCapturer: [SendCapturerCreateError] ... errorCode:-62980116';
    const noise = 'AudioCapturer: createAudioCapturer failed errorCode:-1';
    const ids = {
      real: classify(real, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P32',
      name: '缺少麦克风权限导致 AudioCapturer 初始化失败命中专用指纹，普通采集错误不被抢走',
      pass: ids.real === 'runtime-audio-streamer-missing-mic-permission'
        && ids.noise !== 'runtime-audio-streamer-missing-mic-permission',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  // P34 ★ 全量块上限：首个与最后一个错误块都必须限制在 60 行内。
  //      旧实现只截最后一块，首个关键错误带长堆栈时会吞掉后续诊断正文。
  {
    const longBody = Array.from({ length: 80 }, (_, i) => `stack frame ${i + 1}`);
    const firstLong = ['ArkTS:ERROR File: demo.ets:12:3', ...longBody, 'ArkTS:ERROR File: demo.ets:99:1', 'second'].join('\n');
    const lastLong = ['ArkTS:ERROR File: first.ets:1:1', 'first', 'ArkTS:ERROR File: demo.ets:20:4', ...longBody].join('\n');
    const firstBlocks = splitErrorBlocks(firstLong);
    const lastBlocks = splitErrorBlocks(lastLong);
    const lineCount = (b) => b.text.split('\n').length;
    cases.push({
      id: 'P34',
      name: '首块与末块长错误都按 60 行封顶，关键分类正文不会无限膨胀',
      pass: firstBlocks.length === 2 && lineCount(firstBlocks[0]) <= 60
        && lastBlocks.length === 2 && lineCount(lastBlocks[1]) <= 60,
      got: `first=${firstBlocks.map(lineCount).join(',')} last=${lastBlocks.map(lineCount).join(',')}`,
    });
  }

  // P33 ★ 实测 bundle_probe_f(API 26)：gal 3.0.1 + gal_ohos 1.0.0 方法名错配；
  //      其他通道的 MissingPluginException 仍归通用指纹。
  {
    const real = 'PROBE_F::gal::ERR MissingPluginException(No implementation found for method hasPermission on channel gal)';
    const noise = 'MissingPluginException(No implementation found for method foo on channel bar)';
    const ids = {
      real: classify(real, null).pattern?.id,
      noise: classify(noise, null).pattern?.id,
    };
    cases.push({
      id: 'P33',
      name: 'gal 方法名错配命中专用指纹，其他 MissingPluginException 归通用指纹',
      pass: ids.real === 'runtime-gal-ohos-method-name-mismatch'
        && ids.noise !== 'runtime-gal-ohos-method-name-mismatch',
      got: Object.entries(ids).map(([k, v]) => `${k}=${v ?? '(未分类)'}`).join(' '),
    });
  }

  return cases;
}


if (isCliEntry(import.meta.url)) {
  mainFn().catch(async (e) => {
  await emit({
    schema: 'flutter-ohos-expert/parse-errors@1',
    ok: false,
    error: e?.message ?? String(e),
    stack: e?.stack ?? '',
    }, { exitCode: 2 });
  });
}
