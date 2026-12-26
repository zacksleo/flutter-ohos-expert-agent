#!/usr/bin/env node
/**
 * gen_bridge.mjs — 阶段 3：桥接生成（3a 提取 → 3b 映射 → 3c 生成）
 *
 * 三段职责严格分离，这是本脚本存在的全部理由：
 *
 *   3a 提取（纯静态，不猜）
 *      lib/**\/*.dart          → 通道名 + 方法清单        （权威，逐字保留）
 *      android/src/main/**     → 调了哪些系统 API         （决定要映射什么）
 *      AndroidManifest.xml     → 权限声明
 *      ⇒ native-surface.json
 *
 *   3b 映射（本地索引，不联网）
 *      Android API 名 → 能力域 → 模块 → 符号签名
 *      ⇒ 每条带 confidence: high | medium | none
 *
 *   3c 生成（模板化，确定性）
 *      ⇒ ohos/src/main/ets/components/plugin/<PluginClass>.ets
 *      ⇒ index.ets / oh-package.json5 / hvigorfile.ts / build-profile.json5 / module.json5
 *      ⇒ pubspec 补丁（flutter.plugin.platforms.ohos）
 *
 * ════════════════════════════════════════════════════════════
 * 为什么必须把 3a 与 3b 拆开（这是本脚本最核心的设计决定）
 * ════════════════════════════════════════════════════════════
 * 合并成一个"读代码然后写桥接"的步骤，模型会**一边读一边猜 API**，
 * 而猜错的地方**没有任何记录**——事后无法统计漏了多少、错了多少。
 *
 * 拆开之后：
 *   · 3a 的产物是一张**可数的清单**（几处调用、几个方法），漏一条能被数出来
 *   · 3b 的产物是**每条映射一行结论**，带 confidence，可被 Gate 3 逐行卡
 *   · 3c 只消费 3b 的结论，不回头读源码 —— 生成阶段无权力新增假设
 * 这是把开放式任务收敛成可计数任务的标准手法。
 *
 * ════════════════════════════════════════════════════════════
 * 三级降级（L1/L2/L3）
 * ════════════════════════════════════════════════════════════
 *   L1 精确（confidence=high）  ：索引命中且语义等价 → 直接生成可执行代码
 *   L2 近似（confidence=medium）：索引命中但语义有差异 → 生成 + **代码内 // TODO(bridge)**
 *   L3 无映射（confidence=none） ：索引未命中 → 生成可诊断空实现，进缺口清单，**不猜**
 *
 * ★ L2 的标记必须写进**代码本身**，不能只写进报告：
 *   真机验证看的是代码与行为，报告没人读。`// TODO(bridge)` 钉在生成位置，
 *   device-verifier 才能逐条验证，build-fixer 才能按标记回流。
 *
 * ════════════════════════════════════════════════════════════
 * ArkTS 契约（逐字取自 embedding har 源码，不是文档）
 * ════════════════════════════════════════════════════════════
 * 依据文件（已解包 flutter_embedding_debug.har 核对）：
 *   src/main/ets/embedding/engine/plugins/FlutterPlugin.ets   → FlutterPlugin.interface
 *   src/main/ets/plugin/common/MethodChannel.ets:95            → MethodCallHandler.onMethodCall
 *   src/main/ets/plugin/common/MethodChannel.ets:124           → MethodResult{success,error,notImplemented}
 *   src/main/ets/plugin/common/EventChannel.ets                → StreamHandler{onListen,onCancel} / EventSink
 *   src/main/ets/plugin/common/MethodCall.ets                  → argument(key) 只吃 Map|Object
 *   src/main/ets/embedding/engine/plugins/ability/AbilityAware.ets
 *   package/index.ets                                          → 导出的确切名字
 *   flutter_plugins.dart:645 _arktsPluginRegistryTemplate       → GeneratedPluginRegistrant 形态
 *   templates/plugin/ohos.tmpl/*                               → 官方骨架逐字
 *
 * 纪律：不引入任何第三方依赖，Node >= 22 直接跑。
 */

import path from 'node:path';
import { parseYamlScalar } from './shared/simple-yaml.mjs';
import { blankComments, skipNonCode } from './scan_project.mjs';
import { matchingDelimiter } from './build_api_index.mjs';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { loadAssetRegistry, findAssetFor, DEFAULT_ASSET_DIR } from './shared/adapter-assets.mjs';
import {
  ARTIFACTS, main, emit, parseArgs, readText, readJson, writeJson,
  resolvePackageSourceDir,
  exists, isDir, isFile, walk, ensureDir, recordProvenance,
  collectSdkAcrossRoots, isCliEntry,
} from './shared/utils.mjs';
import { detectProtocol, PROTOCOL } from './shared/plugin-protocol.mjs';
import {
  FFI_CMAKE_PATH, renderFfiBuildProfile, renderFfiOhPackage, renderFfiHvigorfile,
  renderFfiModuleJson5, renderFfiIndexDEts, renderFfiGitignore, renderCmakeLists,
  checkFfiLayout, discoverFfiNativeSources,
} from './shared/ffi-gen.mjs';
import {
  groupPigeonChannels, renderPigeonPlugin, checkPigeonGenerated, isPigeonChannel,
} from './shared/pigeon-gen.mjs';

// ─────────────────────────────────────────────────────────────
// 一、ArkTS 契约常量（改这里必须同步改 references/arkts-bridge-contract.md）
// ─────────────────────────────────────────────────────────────

/** embedding har 的对外包名。❌ 不是 `@hw/flutter-bridge`，那个包不存在。 */
export const FLUTTER_OHOS_PKG = '@ohos/flutter_ohos';

/** L2 近似映射的强制标记。device-verifier 与 build-fixer 都靠这个字符串定位。 */
export const TODO_MARK = '// TODO(bridge)';

/** L3 无映射时抛的错类型，必须带能力名，否则真机上又是一条无信息的 MissingPluginException。 */
export const UNIMPLEMENTED_ERROR = 'UnimplementedError';

/** T3 闸门：有 T3 包时，生成桩数量必须等于 T3 数量；否则 Gate 必须关闭（P-70）。 */
export function t3GateOpen(t3Count, t3Generated) {
  return t3Count === 0 || t3Generated === t3Count;
}

/**
 * OHOS 运行期无关判定（platform-exclusive）。
 *
 * flutter_plugin_android_lifecycle 这类包只声明 android 平台，且包内根本没有
 * `lib/` Dart 入口 —— 宿主 Dart 侧连 import 都做不到，自然不存在"调用了通道却
 * 无人接听 → MissingPluginException"的可能。它只是 Android 原生生命周期辅助，
 * OHOS 上没有任何运行期产物需要生成，强行为它造一个不可注册的桩反而是噪音。
 *
 * 豁免必须**同时**满足四条，缺一不可：
 *   1. 没有任何 ohos 平台声明；
 *   2. 平台键只含 android（其它平台意味着可能有共享 Dart 入口）；
 *   3. 包内无 lib/ 目录（无 Dart 入口，宿主不可引用）；
 *   4. 未提取到任何 MethodChannel/EventChannel（有通道就必须有桩，哪怕没有 lib/）。
 *
 * 第 4 条是负向保护：只声明 android 但有 Dart 通道的包绝不能被豁免 ——
 * 那种情况 Dart 侧调用会静默 pending 或抛 PlatformException。
 */
export function classifyRuntimeApplicability({ pluginPlatforms = {}, hasDartLib = false, channelCount = 0 } = {}) {
  const platformKeys = Object.keys(pluginPlatforms || {})
    .filter((k) => pluginPlatforms[k] != null)
    .sort();
  const hasOhosPlatform = platformKeys.includes('ohos');
  const androidOnly = platformKeys.length > 0 && platformKeys.every((k) => k === 'android');
  const exempt = androidOnly && !hasOhosPlatform && !hasDartLib && channelCount === 0;
  return {
    exempt,
    runtimeApplicability: exempt ? 'platform-exclusive' : 'applicable',
    evidence: { platformKeys, hasOhosPlatform, hasDartLib, channelCount, androidOnly },
    reason: exempt
      ? `仅声明 android 平台（${platformKeys.join(',')}），包内无 lib/ Dart 入口、无可提取 MethodChannel/EventChannel；`
        + '宿主 Dart 侧无法引用该插件，OHOS 运行期不存在需要注册的通道，故无需生成桩'
      : null,
  };
}

/** 联邦 hub 的 T2 动作：必须新建 <name>_ohos，不能在主包 generate-bridge。 */
export function needsOhosImplementationPackage(pkg) {
  return (pkg?.actions ?? []).some((a) => a.op === 'create-ohos-implementation-package');
}

/**
 * Pigeon 通道前缀。与 audit_ohos_plugins.mjs 的 PIGEON_PREFIX 同一个常量口径：
 * 通道名以它开头即视为 Pigeon 协议产物。
 */
export const PIGEON_CHANNEL_PREFIX = 'dev.flutter.pigeon.';

// ─────────────────────────────────────────────────────────────
// 二、映射锚表 —— ★ 唯一的人工知识，每一条都要能被索引验证
// ─────────────────────────────────────────────────────────────

/**
 * 锚表结构说明：
 *   android   : Android 侧的调用形态（正则，匹配 surface.nativeCalls[].api）
 *   targets   : 鸿蒙侧的候选，按优先级排列。first-match-wins。
 *   level     : 'L1' 语义等价 | 'L2' 语义有差异（必须写 TODO）| 'L3' 无对应
 *   note      : 差异点的**人话说明**，会被逐字写进代码注释与缺口清单
 *   verify    : 用于自检的断言 —— 锚表里每个 target 必须在 api-index 里真实存在。
 *               这是「判据要能被自己的实现推翻」的落地：锚表写错，自检立刻红。
 *
 * 加新锚的准入条件（写进 AGENTS.md）：
 *   ① 必须在真机上验证过；② target 必须能被 `--self-test` 在索引里查到；
 *   ③ 有语义差异的必须写 note，且 level=L2。
 */
/**
 * 手电筒三个意图变体的**统一方法体工厂**。
 *
 * 为什么抽成函数而不是写三段模板字符串：
 *   三段手工复制必然漂移 —— 实测第一版就是三个方法拿到同一段 code，
 *   后来按意图拆开又漏了 disable 分支的 setTorchMode。
 *   抽成工厂后，"公共骨架（取 ctx → try → 判支持 → 动作 → catch）" 只有一份，
 *   意图差异只剩一个枚举值，结构上就不可能再次漂移。
 *
 * ★ try/catch 不是可选项：
 *   hvigor 会对 getCameraManager / setTorchMode 报
 *   "Function may throw exceptions. Special handling is required."
 *   （实测 6 条 warn，全部来自本文件）。
 *   ArkTS 里 onMethodCall 抛出的异常**不会**转成 PlatformException，
 *   而是冒到 JS 引擎层：Dart 侧看到的是"调用无响应"或整页崩溃，
 *   排查时极易误判成"插件没注册/没接"。必须就地 catch 并 result.error。
 *
 * ★★ 探测意图**绝不能** result.error：
 *   这条是真机实测打出来的。原实现"不支持就 result.error('TORCH_UNSUPPORTED')"，
 *   而插件 Dart 侧写的是：
 *     Future<bool> isTorchAvailable() => _channel.invokeMethod(...) as bool;
 *   且它把 PlatformException 一律转成 EnableTorchException。
 *   于是模拟器（无闪光灯）上的结果是抛异常，不是返回 false。
 *   插件文档写的是 "Returns true if the device has a torch available, false otherwise"，
 *   对照 Android 实现也是 `result.success(hasSystemFeature(...))` —— **返回 false**。
 *   结论：探测分支必须 success(false)，只有"开关"分支才用 error。
 *
 * ★ 错误码必须用插件自己的码，不是我们自造的：
 *   Dart 侧 switch(e.code) 认的是 `enable_torch_not_available` /
 *   `disable_torch_not_available`。写 'TORCH_UNSUPPORTED' 会落到 default 分支，
 *   业务层收到的是泛化的 EnableTorchException 而不是语义精确的
 *   EnableTorchNotAvailableException —— 调用方没法区分"设备没有"和"被别的应用占用"。
 *
 * @param {{probe?: boolean, mode?: 'ON'|'OFF'}} opts
 */
/**
 * 从插件 Dart 源码抽取「能力缺失」类错误码。
 *
 * ★ 为什么必须从 Dart 源码扫，而不是手写一张码表：
 *   错误码是 Dart 侧 `switch (e.code)` 的**契约字面量**，不是桥接侧可自由命名的
 *   内部细节。实测 torch_light.dart 里写死的是
 *     case _errorEnableTorchNotAvailable:  // 'enable_torch_not_available'
 *   若桥接生成器为了"命名统一"改成 `ENABLE_TORCH_NOT_SUPPORTED`，
 *   Dart 侧会落到 default 分支，把精确的 EnableTorchNotAvailableException
 *   退化成通用的 EnableTorchException —— 语义精度丢失，而编译、运行都不报错。
 *
 *   所以码表的唯一可信来源是插件自己的 Dart 源码。手写码表等于允许编造。
 */
export function extractNotSupportedCodes(dartSource) {
  const codes = new Set();
  const re = /['"]([a-z0-9_]*(?:not_available|not_supported|unsupported)[a-z0-9_]*)['"]/gi;
  let m;
  while ((m = re.exec(dartSource)) !== null) {
    const code = m[1];
    // 排除把整句人话当码的情况（'getLibraryPath is not supported on OHOS' 里有空格，已被正则排除）
    if (/^[a-z0-9_]+$/i.test(code)) codes.add(code);
  }
  return [...codes].sort();
}

function torchBody({ probe = false, mode = null } = {}) {
  const op = probe ? 'probe' : (mode === 'ON' ? 'enable' : 'disable');
  const ctxMsg = probe
    ? '手电筒能力探测需要 UIAbility 上下文'
    : '手电筒需要 UIAbility 上下文，当前插件尚未 attach 到 Ability';
  // 不支持时的分支：探测返回 false，开关返回插件约定错误码
  const unsupported = probe
    ? `            // ★ 不支持 ≠ 失败。契约要求返回 boolean，返回 error 会让 Dart 侧抛异常。
            result.success(false);
            return;`
    : `            result.error('${op}_torch_not_available', '该设备不支持手电筒', null);
            return;`;
  const action = probe
    ? `          // ★ 探测方法必须返回 boolean：Dart 侧写的是 invokeMethod(...) as bool，
          //   返回 null 会在 Dart 侧抛 TypeError（不是 PlatformException，业务层 catch 不到）。
          result.success(mgr.isTorchSupported());
          return;`
    : `          // ★ ${mode === 'ON' ? '打开固定走 ON' : '关闭固定走 OFF'}。绝不要读 call.argument('on') ——
          //   原插件调用时没传任何参数，读出来恒为 null/false，开关会静默反向。
          mgr.setTorchMode(camera.TorchMode.${mode});
          result.success(null);`;
  return `        const ctx = this.getUiContext();
        if (ctx == null) {
          result.error('NO_ABILITY_CONTEXT', '${ctxMsg}', null);
          return;
        }
        try {
          const mgr = camera.getCameraManager(ctx);
          if (!mgr.isTorchSupported()) {
${unsupported}
          }
${action}
        } catch (e) {
          // CameraKit 的异常必须就地转换，否则会变成 JS 层崩溃而不是 PlatformException。
          result.error('${op}_torch_failed', 'CameraKit 调用失败：' + (e as Error).message, null);
        }`;
}

export const ANCHORS = [
  // ── 设备信息 ────────────────────────────────────────────────
  {
    id: 'A-OS-VERSION',
    android: /^Build\.VERSION\.RELEASE$/,
    androidMeaning: 'Android 系统版本号字符串，如 "13"',
    targets: [{ module: 'deviceInfo', symbol: 'osFullName', via: 'kit' }],
    level: 'L1',
    note: '鸿蒙 osFullName 形如 "OpenHarmony-5.0.0.31"，与 Android 的纯数字版本号不同。若 Dart 侧按数字解析（int.parse），返回前需改成数字或改为 sdkApiVersion。',
    permission: [],
    // 语义等价判定：两者都是"系统版本"，但格式不同 —— 这本身就是 L2
    semanticDiff: 'version-string-format',
    code: `        result.success(\`\${deviceInfo.osFullName} (API \${deviceInfo.sdkApiVersion})\`);`,
  },
  {
    id: 'A-DEVICE-MODEL',
    android: /^(Build\.MODEL|Build\.MANUFACTURER|Build\.BRAND)$/,
    androidMeaning: 'Android 机型 / 厂商 / 品牌',
    targets: [{ module: 'deviceInfo', symbol: 'productModel', via: 'kit' }],
    level: 'L1',
    note: 'productModel 对应 Build.MODEL；厂商用 deviceInfo.manufacture 对应 Build.MANUFACTURER；品牌用 deviceInfo.brand 对应 Build.BRAND。三者不可混用。',
    permission: [],
    code: `        result.success(deviceInfo.productModel);`,
  },
  {
    id: 'A-OAID',
    android: /^Settings\.Secure\.(getString|getInt|getLong|getFloat)$/,
    androidMeaning: 'Settings.Secure.ANDROID_ID 等设备标识（Android device identifier；device ID）',
    targets: [{ module: 'identifier.oaid', symbol: 'getOAID', via: 'function' }],
    level: 'L2',
    note: [
      'HarmonyOS 对应 OAID（开放匿名设备标识），不是 ANDROID_ID 的等价唯一标识。',
      '需 ohos.permission.APP_TRACKING_CONSENT；用户禁止跨应用关联时返回',
      '00000000-0000-0000-0000-000000000000，必须按“不可用”处理，不能当账号绑定 ID。',
      '文档依据：devecocli docs read @ohos.identifier.oaid；API 索引有 identifier.oaid.getOAID。',
    ].join('\n'),
    permission: ['ohos.permission.APP_TRACKING_CONSENT'],
    code: `        const oaid: string = await identifier.getOAID();
        result.success(oaid);`,
  },

  // ── 闪光灯 / 手电筒（★ 本项目最典型语义陷阱）─────────────────
  {
    id: 'A-TORCH-SET',
    android: /CAMERA_SERVICE|CameraManager|setTorchMode|FLASH_MODE/,
    androidMeaning: 'CameraManager.setTorchMode(boolean) —— 手电筒常亮开关',
    targets: [
      { module: 'multimedia.camera', symbol: 'getCameraManager', via: 'function' },
      { module: 'multimedia.camera', owner: 'CameraManager', symbol: 'setTorchMode', via: 'method' },
      { module: 'multimedia.camera', owner: 'CameraManager', symbol: 'isTorchSupported', via: 'method' },
    ],
    level: 'L2',
    note: [
      '★ 数值顺序碰巧一致，语义不对等：',
      'Android TORCH_MODE_OFF=0 / TORCH_MODE_ON=1',
      '鸿蒙  TorchMode.OFF=0 / ON=1 / AUTO=2 ；另有 FlashMode.ALWAYS_OPEN=3',
      '手电筒"常亮"必须走 CameraManager.setTorchMode(TorchMode.ON)，',
      '而不是 Flash.setFlashMode(FlashMode.OPEN=1)——后者只在拍照瞬间闪一下。',
      '编译通过、类型正确、运行不报错、行为错 —— 这类只有语义表能拦。',
    ].join('\n'),
    permission: ['ohos.permission.CAMERA'],
    requiresAbility: true,
    // ★ 必须逐个核对的枚举语义断言
    enumChecks: [
      { module: 'multimedia.camera', enum: 'TorchMode', member: 'ON', expectValue: 1 },
      { module: 'multimedia.camera', enum: 'TorchMode', member: 'OFF', expectValue: 0 },
      { module: 'multimedia.camera', enum: 'FlashMode', member: 'FLASH_MODE_ALWAYS_OPEN', expectValue: 3 },
    ],
    /**
     * ★ 一条锚点服务多个语义不同的方法时，必须按**方法意图**分变体。
     *
     * 这是被 torch_light 实测打出来的：
     *   Dart 侧有 torch_available / enable_torch / disable_torch 三个方法，
     *   Android 侧只有一处 setTorchMode，于是三个方法全部绑到同一条锚点，
     *   拿到**同一段** code —— 结果是：
     *     · torch_available 被实现成"开关手电筒"，且 success(null)，
     *       而 Dart 侧写的是 `as bool` → 运行时 null 转 bool 直接 TypeError
     *     · enable_torch / disable_torch 都读 `call.argument('on')`，
     *       而 Dart 侧调用时**没有传任何参数** → on 恒为 false
     *       → enable_torch 实际把灯**关掉**（语义完全反转）
     *   编译通过、类型正确、运行不报错、行为错 —— 正是本项目要消灭的那一类。
     *
     * ★ 顺序敏感，且**必须"动作变体在前、探测变体在后"**。
     *
     * 第一版把 probe 放在最前，正则写了 `/avail|...|is[A-Z]|.../i`，
     * 结果 `disable_torch` 被 probe 命中 —— 因为带 `i` 时 `[A-Z]` 等价于 `[A-Za-z]`，
     * 而 "d**isa**ble" 里正好有 `is` + 字母。
     * 编译通过、三方法仍有两处同码，回归自检也没拦住（断言只查了 enable/probe）。
     * 教训：**宽泛的探测词不能参与排序竞争**，只能做兜底。
     * 现在的顺序：disable → enable → probe（probe 只兜底不认识的方法名）。
     */
    variants: [
      { match: /disabl|turn_?off|switch_?off|_off$|^off$/i, code: torchBody({ mode: 'OFF' }) },
      { match: /enabl|turn_?on|switch_?on|_on$|^on$/i, code: torchBody({ mode: 'ON' }) },
      {
        // 兜底探测：只在前两条都不中时生效，所以可以写得宽。
        match: /avail|support|has[A-Z_]|exist|is[A-Z]|capab|check|query|status|state/i,
        code: torchBody({ probe: true }),
      },
    ],
    // 兜底 code：三条变体都不中时才会用到。**故意不猜语义**——
    // 猜错的代价（enable 把灯关掉）远高于 explicit 报错。
    code: `        // ★ 该方法名未能归入任何已知意图（probe / enable / disable）。
        //   宁可在运行时显式报错，也不要猜一个看起来能跑的默认实现。
        result.error('TORCH_INTENT_UNKNOWN', '无法判定 ' + call.method + ' 的开关意图，请在锚表 A-TORCH-SET.variants 补充', null);`,
  },

  // ── 相机（拍照 / 预览）──────────────────────────────────────
  {
    id: 'A-CAMERA',
    android: /createCaptureSession|createCameraInput|CameraDevice|CameraCharacteristics/,
    androidMeaning: 'Camera2 相机采集链路',
    targets: [{ module: 'multimedia.camera', symbol: 'getCameraManager', via: 'function' }],
    level: 'L2',
    note: '鸿蒙相机是 CameraManager → CameraInput → CaptureSession → Session.begin() 四步，且 XComponent surfaceId 必须由 UI 侧提供（Android 是 TextureView/SurfaceView）。纯 Dart 侧无法自建预览面，必须由宿主 ArkUI 提供 XComponent。',
    permission: ['ohos.permission.CAMERA'],
    requiresAbility: true,
    code: `        // 相机链路需要 ArkUI 侧 XComponent 提供 surfaceId，不能在此处直接完成。
        result.error('CAMERA_NEEDS_SURFACE', '相机预览需要宿主 ArkUI 提供 XComponent surfaceId', { capability: 'multimedia.camera' });`,
  },

  // ── 剪贴板 ──────────────────────────────────────────────────
  {
    id: 'A-CLIPBOARD',
    android: /ClipboardManager|setPrimaryClip|getPrimaryClip/,
    androidMeaning: 'ClipboardManager 读写系统剪贴板',
    targets: [
      { module: 'pasteboard', symbol: 'getSystemPasteboard', via: 'function' },
      { module: 'pasteboard', owner: 'SystemPasteboard', symbol: 'setData', via: 'method' },
    ],
    level: 'L1',
    note: '读取剪贴板在鸿蒙需用户可见（或申请 ohos.permission.READ_PASTEBOARD 系统权限，普通应用拿不到）。getData 可能拿到空 PasteData，需判空。',
    permission: [],
    code: `        const board = pasteboard.getSystemPasteboard();
        const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, call.argument('text') ?? '');
        await board.setData(data);
        result.success(null);`,
  },

  // ── 振动 ────────────────────────────────────────────────────
  {
    id: 'A-VIBRATOR',
    android: /Vibrator|vibrate\(/,
    androidMeaning: 'Vibrator.vibrate(毫秒)',
    targets: [{ module: 'vibrator', symbol: 'startVibration', via: 'function' }],
    level: 'L1',
    note: '鸿蒙 startVibration 必须带 VibrateAttribute（id + usage），且 usage 决定系统是否在静音/省电时拦截。只传毫秒数不行。',
    permission: ['ohos.permission.VIBRATE'],
    code: `        const ms = call.argument('duration') as number ?? 200;
        const attribute: vibrator.VibrateAttribute = { id: 0, usage: 'notification' };
        await vibrator.startVibration({ type: 'time', duration: ms }, attribute);
        result.success(null);`,
  },

  // ── 定位 ────────────────────────────────────────────────────
  {
    id: 'A-LOCATION',
    android: /LocationManager|getLastKnownLocation|requestLocationUpdates/,
    androidMeaning: 'LocationManager 单点 / 连续定位',
    targets: [
      { module: 'geoLocationManager', symbol: 'getCurrentLocation', via: 'function' },
      { module: 'geoLocationManager', symbol: 'on', via: 'function' },
    ],
    level: 'L2',
    note: '单点定位是 getCurrentLocation(Promise<Location>)；连续定位是 on(\'locationChange\', request, cb)，且**必须**在 onCancel 里 off 掉，否则 UIAbility 销毁后泄漏。坐标系为 WGS84，与 Android 的 GCJ02 在中国大陆有偏移。',
    permission: ['ohos.permission.APPROXIMATELY_LOCATION', 'ohos.permission.LOCATION'],
    code: `        const loc = await geoLocationManager.getCurrentLocation({ priority: geoLocationManager.LocationRequestPriority.FIRST_FIX, scenario: geoLocationManager.LocationRequestScenario.UNSET, timeoutMs: 5000 });
        result.success({ latitude: loc.latitude, longitude: loc.longitude, altitude: loc.altitude, accuracy: loc.accuracy });`,
  },

  // ── 传感器 ──────────────────────────────────────────────────
  {
    id: 'A-SENSOR',
    android: /SensorManager|getDefaultSensor|registerListener/,
    androidMeaning: 'SensorManager 传感器订阅',
    targets: [{ module: 'sensor', symbol: 'on', via: 'function' }],
    level: 'L2',
    note: '鸿蒙 sensor.on(SensorId.X, cb, options) 的 options 是采样间隔（纳秒），Android 是微秒级 SENSOR_DELAY_*；对应关系需实测标定。加速度单位同为 m/s²，但轴向定义需在真机上比对。',
    permission: [],
    code: `        sensor.on(sensor.SensorId.ACCELEROMETER, (data: sensor.AccelerometerResponse) => {
          events.success([data.x, data.y, data.z]);
        }, { interval: 200000000 });`,
  },

  // ── 存储（SharedPreferences / 文件）──────────────────────────
  {
    id: 'A-PREFERENCES',
    android: /SharedPreferences|getSharedPreferences/,
    androidMeaning: 'SharedPreferences 键值存储',
    targets: [{ module: 'data.preferences', symbol: 'getPreferences', via: 'function' }],
    level: 'L1',
    note: '鸿蒙 preferences 需要 Context；key 长度上限 1024 字节、value 上限 16MB，超限抛 15500000。',
    permission: [],
    requiresAbility: true,
    code: `        const ctx = this.getUiContext();
        if (ctx == null) {
          result.error('NO_ABILITY_CONTEXT', 'preferences 需要上下文', null);
          return;
        }
        const store = await preferences.getPreferences(ctx, 'flutter_prefs');
        await store.put(call.argument('key'), call.argument('value'));
        await store.flush();
        result.success(null);`,
  },

  // ── 网络状态 ────────────────────────────────────────────────
  {
    id: 'A-NETWORK',
    android: /ConnectivityManager|getActiveNetworkInfo|isConnected/,
    androidMeaning: 'ConnectivityManager 网络状态',
    targets: [{ module: 'net.connection', symbol: 'getDefaultNet', via: 'function' }],
    level: 'L2',
    note: '鸿蒙判断"有网"要三步：getDefaultNet() 拿到 netHandle → getNetCapabilities(handle) → 看 bearerTypes 非空。Android 一步 isConnected() 就能拿到布尔值，直接照搬会永远返回异常。',
    permission: ['ohos.permission.GET_NETWORK_INFO'],
    code: `        const handle = await connection.getDefaultNet();
        if (!handle || handle.netId === 0) { result.success(false); return; }
        const caps = await connection.getNetCapabilities(handle);
        result.success((caps.bearerTypes?.length ?? 0) > 0);`,
  },

  // ── 电池 ────────────────────────────────────────────────────
  {
    id: 'A-BATTERY',
    android: /BatteryManager|EXTRA_BATTERY|BATTERY_PROPERTY/,
    androidMeaning: 'BatteryManager 电量',
    targets: [{ module: 'batteryInfo', symbol: 'batterySOC', via: 'kit' }],
    level: 'L1',
    note: 'batterySOC 是百分比整数 0-100；Android 的 EXTRA_LEVEL 也是 0-100，可直接对应。充电状态用 batteryInfo.chargingStatus。',
    permission: [],
    code: `        result.success(batteryInfo.batterySOC);`,
  },

  // ── 通知 ────────────────────────────────────────────────────
  {
    id: 'A-NOTIFICATION',
    android: /NotificationManager|NotificationCompat|notify\(/,
    androidMeaning: 'NotificationManager 发本地通知',
    targets: [{ module: 'notificationManager', symbol: 'publish', via: 'function' }],
    level: 'L2',
    note: '鸿蒙 publish 前必须 requestEnableNotification 拿到用户授权，且 NotificationRequest 的 slotType 决定通道行为；Android 8+ 是 NotificationChannel。两者的"通知渠道"概念不能直接映射。',
    permission: [],
    code: `        const request: notificationManager.NotificationRequest = {
          id: 1,
          content: { notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
            normal: { title: String(call.argument('title') ?? ''), text: String(call.argument('body') ?? '') } },
        };
        await notificationManager.publish(request);
        result.success(null);`,
  },

  // ── 应用信息 ────────────────────────────────────────────────
  {
    id: 'A-APP-INFO',
    android: /getPackageInfo|PackageManager|versionName|versionCode/,
    androidMeaning: 'PackageManager 包信息',
    targets: [{ module: 'bundle.bundleManager', symbol: 'getBundleInfoForSelf', via: 'function' }],
    level: 'L1',
    note: 'versionName 对应 bundleInfo.versionName；versionCode 对应 bundleInfo.versionCode。bundleName 对应 packageName。',
    permission: [],
    code: `        const info = await bundleManager.getBundleInfoForSelf(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
        result.success({ versionName: info.versionName, versionCode: info.versionCode, packageName: info.name });`,
  },

  // ── 权限校验 ────────────────────────────────────────────────
  {
    id: 'A-PERMISSION-CHECK',
    android: /checkSelfPermission|ContextCompat\.checkSelfPermission/,
    androidMeaning: '运行时权限检查',
    targets: [{ module: 'abilityAccessCtrl', owner: 'AtManager', symbol: 'checkAccessTokenSync', via: 'method' }],
    level: 'L1',
    note: '鸿蒙用 abilityAccessCtrl.createAtManager().checkAccessTokenSync(tokenId, permission) 得到 GrantStatus；tokenId 来自 bundleManager.getBundleInfoForSelf 的 appInfo.accessTokenId。注意方法挂在 AtManager 上，不是模块顶层函数——写成 abilityAccessCtrl.checkAccessToken 会编译不过。',
    permission: [],
    code: `        const atManager = abilityAccessCtrl.createAtManager();
        const bundleInfo = await bundleManager.getBundleInfoForSelf(bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION);
        const status = atManager.checkAccessTokenSync(bundleInfo.appInfo.accessTokenId, String(call.argument('permission')));
        result.success(status === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED);`,
  },
];

// ─────────────────────────────────────────────────────────────
// 三、3a · 提取（纯静态，不猜）
// ─────────────────────────────────────────────────────────────

/**
 * 通道构造类名的**字面清单**（P-67）。
 *
 * `OptionalMethodChannel` 是 Flutter SDK 的正式 API，不是冷门写法：
 *   oh-3.35.7-release/packages/flutter/lib/src/services/platform_channel.dart:628
 *     `class OptionalMethodChannel extends MethodChannel`
 *   —— 它只是把 `_invokeMethod(missingOk: true)` 打开，
 *      语义上是「平台没注册就别炸，返回 null」，**协议与 MethodChannel 完全相同**。
 *   实测用户：dynamic_color 1.8.1（lib/src/dynamic_color_plugin.dart:9）。
 *
 * 这个清单是**量出来的**，不是推出来的：`grep -n '^class Optional' flutter/lib/src/services/*.dart`
 * 在上述 SDK 里只有这一条 —— 没有 OptionalEventChannel、没有 OptionalBasicMessageChannel。
 * 曾按"同类还有"的推测把 OptionalEventChannel 也写进正则，属于没测过的断言，已删。
 */
const CHAN_CLASS = '(?:OptionalMethodChannel|MethodChannel|EventChannel|BasicMessageChannel)';

/**
 * 把构造类名归一化回 `kind` 的封闭取值集 {MethodChannel, EventChannel, BasicMessageChannel}。
 *
 * ★ 为什么必须归一化，而不是直接 `kind = 'OptionalMethodChannel'`：
 *   下游按 `kind` 做**精确相等**判断，且这些判断分散在 5 处：
 *     gen_bridge.mjs:1112  `c.kind !== 'EventChannel'`            → 多一个值会落进"方法通道"（侥幸对）
 *     gen_bridge.mjs:1113  `c.kind === 'EventChannel'`            → 事件通道会漏
 *     gen_bridge.mjs:1593  `c.kind === 'BasicMessageChannel'`     → Pigeon 判定会漏
 *     gen_bridge.mjs:2671  `c.kind === 'MethodChannel'`           → ★ **通道被静默丢弃**
 *     plugin-protocol.mjs:114 `c.kind === 'EventChannel'`         → 协议判定会漏
 *   其中 :2671 最致命：`methodChannels` 直接变空数组 → detectProtocol 拿不到通道
 *   → 判回 `PROTOCOL.NONE` → 又走回"没有通道可绑"的老路，而这次**源码明明提到了**。
 *   这与「字段白名单是隐形杀手」同族：**新值没被枚举进去 = 事实在传递中丢失**。
 *
 * ★ 归一化不能顺手把"它原本是 Optional"这个事实也丢掉（同 dartInterpolatedSuffix 的教训：
 *   "切对名字"与"记住它带插值"是两件事）。原始类名单独留在 `chanClass` 字段上，
 *   供产物/审计说明"该通道对缺失平台是宽容的 —— 鸿蒙侧不注册也不会崩，
 *   但也就拿不到数据"，这是迁移决策要看的真实差异，不是装饰。
 */
export function normalizeChanKind(cls) {
  return String(cls).replace(/^Optional/, '');
}

/**
 * 收集类作用域内的字符串常量：`class ChannelName { static const String methodChannel = '…'; }`
 * → `ChannelName.methodChannel -> '…'`。
 *
 * ★ 为什么必须单独做：volume_controller 3.7.1 的真实写法是
 *   `const MethodChannel(ChannelName.methodChannel)` —— 常量名带类名限定。
 *   旧提取器只认裸标识符（`[A-Za-z_$][\w$]*`），于是这个有 2 条通道的插件
 *   被提取成 0 条，triage 判成 protocol=none，Gate3 却只报"无通道"而不生成桥接。
 *   真机上表现为 setVolume 调用永久 pending / 静默无效。
 *
 * 只做词法级的类体切分（大括号配平，跳过字符串与注释），不引 Dart 解析器；
 * 解析不到就返回空，绝不猜测。
 */
export function collectClassStringConsts(text) {
  const out = new Map();
  const src = String(text ?? '');
  const classRe = /\b(?:abstract\s+|sealed\s+|final\s+|base\s+|interface\s+)?class\s+([A-Za-z_$][\w$]*)[^{]*\{/g;
  let cm;
  while ((cm = classRe.exec(src)) !== null) {
    const start = cm.index + cm[0].length;
    let depth = 1;
    let i = start;
    let inStr = null;
    let inLine = false;
    let inBlock = false;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      const nxt = src[i + 1];
      if (inLine) { if (ch === '\n') inLine = false; i += 1; continue; }
      if (inBlock) { if (ch === '*' && nxt === '/') { inBlock = false; i += 2; continue; } i += 1; continue; }
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === inStr) inStr = null;
        i += 1;
        continue;
      }
      if (ch === '/' && nxt === '/') { inLine = true; i += 2; continue; }
      if (ch === '/' && nxt === '*') { inBlock = true; i += 2; continue; }
      if (ch === '"' || ch === "'") { inStr = ch; i += 1; continue; }
      if (ch === '{') { depth += 1; i += 1; continue; }
      if (ch === '}') { depth -= 1; i += 1; continue; }
      i += 1;
    }
    const body = src.slice(start, Math.max(start, i - 1));
    const memberRe = /(?:static\s+)?(?:const|final)\s+(?:String\s+)?([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]\s*;/g;
    let mm;
    while ((mm = memberRe.exec(body)) !== null) out.set(`${cm[1]}.${mm[1]}`, mm[2]);
  }
  return out;
}

/**
 * 跨文件常量表：把同一个包 lib/ 下所有 Dart 文件的字符串常量汇总。
 *
 * ★ volume_controller 3.7.1 的真实布局：
 *   lib/src/constants.dart        → class ChannelName { static const String methodChannel = '…'; }
 *   lib/src/volume_controller.dart → const MethodChannel(ChannelName.methodChannel)
 * 常量与构造调用**不在同一个文件**，任何单文件提取都只能得到 0 通道。
 *
 * 裸标识符只在"全包内唯一取值"时才收（同名不同值一律丢弃，不猜）；
 * 类限定名（Class.field）本身带命名空间，冲突时同样丢弃。
 */
export function collectGlobalConsts(texts) {
  const out = new Map();
  const bare = new Map(); // name -> Set(values)
  const conflicts = new Set();
  for (const text of texts ?? []) {
    const src = String(text ?? '');
    const local = new Map();
    const re = /(?:static\s+)?(?:const|final)\s+(?:String\s+)?([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]\s*;/g;
    let m;
    while ((m = re.exec(src)) !== null) local.set(m[1], m[2]);
    for (const [k, v] of local) {
      if (!bare.has(k)) bare.set(k, new Set());
      bare.get(k).add(v);
    }
    for (const [k, v] of collectClassStringConsts(src)) {
      if (!out.has(k)) out.set(k, v);
      else if (out.get(k) !== v) conflicts.add(k);
    }
  }
  for (const [k, set] of bare) if (set.size === 1) out.set(k, [...set][0]);
  for (const k of conflicts) out.delete(k);
  return out;
}

/**
 * 从 Dart 源码提取通道名与**方法清单**。
 *
 * 为什么方法清单必须来自 Dart 侧而不是 Android 侧：
 *   Dart 是**发起方**，`invokeMethod('xxx')` 的字符串就是契约本身。
 *   Android 侧的 when(call.method) 只是实现，可能漏分支。
 *   以 Dart 为准，能保证生成的方法集合**完整覆盖 Dart 的调用面**。
 */
const dartChannelKey = (kind, name) => `${kind}::${name}`;

const DART_LITERAL = String.raw`(?:'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*")`;
const DART_ID = String.raw`[A-Za-z_$][\w$]*`;
const arkString = (value) => "'" + String(value).replace(/\\/g, '\\\\')
  .replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n') + "'";

function dartLiteralText(literal) {
  return literal.slice(1, -1).replace(/\\(['"\\$])/g, '$1');
}

export function extractDartSurface(text, extraConsts = null) {
  text = blankComments(text);
  const unresolvedCalls = [];
  const classes = [];
  for (const match of text.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)[^;{}]*\{/g)) {
    const open = match.index + match[0].length - 1;
    const end = matchingDelimiter(text, open, '{', '}');
    if (end > open) classes.push({ name: match[1], open, end });
  }
  const scopeAt = (index) => classes.findLast((c) => c.open < index && index < c.end)?.name ?? '';

  const chans = [];
  // 兼容旧调用：裸通道名 -> 方法集。同名不同 kind 时这里只能是并集，
  // 下游 extractSurface 必须使用 methodsByChannel 才能保留 kind 身份。
  const methods = new Map();
  const methodsByChannel = new Map(); // kind::channelName -> Set(methodName)
  const addMethod = (chan, method) => {
    if (!chan || !method) return;
    if (!methods.has(chan.name)) methods.set(chan.name, new Set());
    methods.get(chan.name).add(method);
    const key = dartChannelKey(chan.kind, chan.name);
    if (!methodsByChannel.has(key)) methodsByChannel.set(key, new Set());
    methodsByChannel.get(key).add(method);
  };

  // ── 第 0 步：字符串常量表 ──
  // ★ 这一步是必需的，不是优化。被 torch_light 1.1.0 实测打脸：
  //     static const _channelName = 'com.svprdga.torchlight/main';
  //     static const MethodChannel _channel = MethodChannel(_channelName);
  //     await _channel.invokeMethod(_nativeEventEnableTorch);
  //   通道名和方法名**都在常量里**，实参全是标识符。
  //   只认字面量的实现会把一个有 1 通道 / 3 方法的插件提取成 0 通道，
  //   于是生成一份空桥接，Gate 3 因为"没东西可校验"而放行，
  //   最终在真机上 MissingPluginException —— 本项目存在的理由正是消灭这个。
  //   这类写法在真实插件里很普遍（常量集中声明通道名与方法名是常见风格）。
  const strConsts = new Map();
  const strRe = /(?:static\s+)?(?:const|final)\s+(?:String\s+)?([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]\s*;/g;
  let m;
  while ((m = strRe.exec(text)) !== null) strConsts.set(m[1], m[2]);
  // ★ 类限定常量（ChannelName.methodChannel）与裸常量同一张表；
  //   resolveConst 按完整 key 查，不做"只看最后一段"的猜测（可能撞名）。
  for (const [k, v] of collectClassStringConsts(text)) {
    if (!strConsts.has(k)) strConsts.set(k, v);
  }
  // ★ 跨文件常量（volume_controller：常量在 constants.dart，构造在另一个文件）。
  //   只补本地没解析到的 key；本地定义优先，避免被同包其它文件覆盖。
  if (extraConsts instanceof Map) {
    for (const [k, v] of extraConsts) {
      if (!strConsts.has(k)) strConsts.set(k, v);
    }
  }

  // ★ 变量别名表：`final a = b;` —— 真正持有字面量的是 b。
  //
  //   上面注释里第 ③ 条「变量名 → 变量名 的间接」**此前只写在注释里、代码没实现**。
  //   实测（本文件 D 组断言捕获）：
  //       final a = 'pkg/vv';
  //       final b = a;
  //       final ch = MethodChannel(b);   ← chans = []  // 一条都没提取到
  //   这与 P-52 同类：注释声称已处理，代码里根本没有这条路径，而 CI 全绿。
  //
  //   注意这里只收「右边是**裸标识符**」的赋值。`final ch = MethodChannel(x)`
  //   右边是构造调用，不属于别名，由下面的 varToChan 负责，不能混。
  const aliasMap = new Map();
  const channelAliases = new Map();
  const aliasRe = /(?:^|[;{}\n])\s*(?:static\s+)?(?:late\s+)?(?:final|const|var)\s+(?:String\s+)?([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*;/g;
  while ((m = aliasRe.exec(text)) !== null) {
    if (m[1] !== m[2]) {
      aliasMap.set(m[1], m[2]);
      channelAliases.set(`${scopeAt(m.index)}.${m[1]}`, m[2]);
    }
  }

  const resolveConst = (tok) => {
    if (!tok) return null;
    // 沿别名链走到头。深度上限只为防环（`final a=b; final b=a;`），
    // 正常用法 1–2 跳即到。
    let cur = tok;
    for (let depth = 0; depth < 8; depth += 1) {
      const direct = strConsts.get(cur);
      if (direct !== undefined) return direct;
      const next = aliasMap.get(cur);
      if (!next) return null;
      cur = next;
    }
    return null; // 成环
  };

  const resolveChannel = (value, index) => {
    if (isPigeonChannel(value)) return value;
    let unknown = false;
    const name = value.replace(/\$\{([A-Za-z_$][\w$.]*)\}|\$([A-Za-z_][\w]*)/g, (match, braced, bare) => {
      const id = braced ?? bare;
      const resolved = resolveConst(`${scopeAt(index)}.${id}`) ?? resolveConst(id);
      if (resolved !== null) return resolved;
      unknown = true;
      return match;
    });
    return unknown || name.includes('${') ? null : name;
  };

  // ★★ Pigeon 生成代码的真实形态（实跑 pub-cache/image_picker_android-0.8.13+25 逐字）：
  //
  //     final pigeonVar_channelName =
  //         'dev.flutter.pigeon.image_picker_android.ImagePickerApi.pickImages$pigeonVar_messageChannelSuffix';
  //     final pigeonVar_channel = BasicMessageChannel<Object?>(
  //       pigeonVar_channelName,          ← ★ 构造实参是**变量**，不是字面量
  //       pigeonChannelCodec,
  //       binaryMessenger: pigeonVar_binaryMessenger,
  //     );
  //
  //   这是 Pigeon 输出代码的**固定套路**：通道名先赋给局部变量，再传给构造器。
  //   任何"只认字面量实参"的提取都会得到 0 个通道 —— 本项目此前对 Pigeon 包
  //   生成 0 条方法映射、真机上"通道在、方法全 notImplemented"，根因就在这里。
  //   三步都要做：
  //     ① 字面量实参（手写插件风格）
  //     ② 变量名 → 字符串常量（上面 strConsts 已收，跨行赋值也能匹配）
  //     ③ 变量名 → 变量名 的间接（`final a = b;`，再 b 才是字面量）
  //
  //   同时必须容忍：泛型实参 `BasicMessageChannel<Object?>(...)` 与跨行 `(\n`。
  //
  //   ★ `OptionalMethodChannel` 由 `CHAN_CLASS` 统一进清单（P-67）。捕获组位置不变
  //     （仍是第 1 组 = 类名），所以下面所有 `m[N]` 的下标都**不需要重排** ——
  //     这正是把 Optional 放在备选**首位**、且不额外加捕获组的原因。
  const chRe = new RegExp(
    `\\b(${CHAN_CLASS})\\s*(?:<[^<>()]*>)?\\s*\\(\\s*(['"])([^'"]+)\\2`, 'g',
  );
  while ((m = chRe.exec(text)) !== null) {
    chans.push({ kind: normalizeChanKind(m[1]), chanClass: m[1], name: resolveChannel(m[3], m.index), index: m.index });
  }

  // ③ 构造实参是标识符：把标识符解析回字符串常量
  const chIdentRe = new RegExp(
    `\\b(${CHAN_CLASS})\\s*(?:<[^<>()]*>)?\\s*\\(\\s*([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)?)\\s*[,)]`, 'g',
  );
  while ((m = chIdentRe.exec(text)) !== null) {
    const resolved = resolveConst(m[2]);
    if (!resolved) continue; // 解析不到就不猜，留给人工
    chans.push({
      kind: normalizeChanKind(m[1]), chanClass: m[1], name: resolveChannel(resolved, m.index), index: m.index, viaIdent: m[2],
    });
  }

  // ★★★ ④ Pigeon 专用：直接从 `dev.flutter.pigeon.*` 字面量收通道名。
  //
  //   为什么不能靠上面的变量解析：Pigeon 生成的每个方法里都用**同一个局部变量名**
  //   `pigeonVar_channelName`：
  //       final pigeonVar_channelName = 'dev.flutter.pigeon....pickImages$pgnSuffix';
  //       ... 4 个方法各写一次 ...
  //   strConsts 是 Map<变量名, 字面量>，四次赋值互相覆盖，只剩最后一个。
  //   实测后果：4 个方法只提出 1 个通道（甚至错的那个），
  //   生成物少 3 条通道 → Dart 侧 send 出去无人接听 → Future 永远 pending，零报错。
  //
  //   Pigeon 的通道名**本身就是完整身份**（含 pkg/Class/method），
  //   根本不需要反解变量，直接收字面量最稳 —— 与 audit_ohos_plugins 的
  //   collectDartPigeonChannels 同一口径（那里的 A10 断言已锁定这条）。
  const pigeonLitRe = /['"](dev\.flutter\.pigeon\.[A-Za-z0-9_.$]+)['"]/g;
  while ((m = pigeonLitRe.exec(text)) !== null) {
    const rawLit = m[1];
    const base = rawLit.split('$')[0];
    const suffixExpr = rawLit.slice(base.length);
    if (base.length > PIGEON_CHANNEL_PREFIX.length) {
      chans.push({
        kind: 'BasicMessageChannel',
        name: base,
        index: m.index,
        viaPigeonLiteral: true,
        // ★★★ 必须在这里就把 suffix 记下来，不能只 split 掉。
        //   这条规则产出的对象**已经是裸名**，走到去重环节时
        //   `raw === base` → 去重那段的 `if (base !== raw)` 不成立 →
        //   永远不会设 dartInterpolatedSuffix。
        //   实测后果（真实包 file_selector_ios-0.5.3+7）：
        //   通道名确实被正确切成裸名，但"该名字含运行时插值"这个**事实**丢了，
        //   产物里因此没有 ⚠ 告警，宿主传非空 messageChannelSuffix 时会静默 pending。
        //   「切对了名字」和「记住了它带插值」是两件事，必须都做。
        dartInterpolatedSuffix: suffixExpr,
      });
    }
  }

  // ★★ Pigeon v24+ 的通道名带 Dart 字符串插值后缀：
  //     'dev.flutter.pigeon.Api.foo$pigeonVar_messageChannelSuffix'
  //   归一化（去掉 `$` 之后）统一在**去重环节**做，见下方 `dedupChans`。

  // 变量名 → 通道名（`static const _ch = MethodChannel('a/b')`）
  const varToChan = new Map();
  const setChannel = (key, channel, index) => {
    const scope = scopeAt(index);
    const name = resolveChannel(channel.name, index);
    if (name !== null) varToChan.set(scope ? `${scope}.${key}` : key, { ...channel, name });
  };
  const varRe = new RegExp(
    `(?:final|const|var|late\\s+final)?\\s*(?:static\\s+)?(?:final\\s+)?([A-Za-z_$][\\w$]*)\\s*=\\s*(?:const\\s+)?(?:${DART_ID}\\.)?(${CHAN_CLASS})\\s*\\(\\s*['"]([^'"]+)['"]`, 'g',
  );
  while ((m = varRe.exec(text)) !== null) {
    setChannel(m[1], { kind: normalizeChanKind(m[2]), chanClass: m[2], name: m[3] }, m.index);
  }

  // ── 标识符形态（通道名在常量里）──
  // (a) 变量 = 通道(标识符)：`static const MethodChannel _channel = MethodChannel(_channelName)`
  const varIdentRe = new RegExp(
    `([A-Za-z_$][\\w$]*)\\s*=\\s*(?:const\\s+)?(?:${DART_ID}\\.)?(${CHAN_CLASS})\\s*(?:<[^>]*>)?\\s*\\(\\s*([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)?)\\s*[,)]`, 'g',
  );
  while ((m = varIdentRe.exec(text)) !== null) {
    const name = resolveConst(m[3]);
    if (!name) continue; // 解析不到常量就不猜，留给人工
    setChannel(m[1], { kind: normalizeChanKind(m[2]), chanClass: m[2], name }, m.index);
    chans.push({
      kind: normalizeChanKind(m[2]), chanClass: m[2], name: resolveChannel(name, m.index), index: m.index, viaConst: m[3],
    });
  }

  // (b) 裸用法：`MethodChannel(_channelName)` 直接出现在表达式里
  const bareIdentRe = new RegExp(
    `(?<![A-Za-z0-9_$.])(${CHAN_CLASS})\\s*(?:<[^>]*>)?\\s*\\(\\s*([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)?)\\s*[,)]`, 'g',
  );
  while ((m = bareIdentRe.exec(text)) !== null) {
    const name = resolveConst(m[2]);
    if (!name) continue;
    chans.push({
      kind: normalizeChanKind(m[1]), chanClass: m[1], name: resolveChannel(name, m.index), index: m.index, viaConst: m[2],
    });
  }

  // 去重：同一个通道可能被上面多条规则同时命中。
  //
  // ★★ `$` 归一化必须**并入去重环节**，不能放在前面某一处。
  //   这里踩过一次：先在规则 ②③ 之后写了一遍归一化循环，
  //   而规则 (b) `bareIdentRe` 在它**之后**才跑 —— 于是那条规则产出的
  //   `...retrieveLostResults$pigeonVar_messageChannelSuffix` 没被归一化，
  //   最后去重时它的键与已归一化的 `...retrieveLostResults` 不同，
  //   两条都留下 → 生成物里多出一条永远收不到消息的野通道。
  //   所有通道名在这一个点收口，才不会有"漏了某条规则"这种破法。
  const seen = new Set();
  const dedupChans = [];
  for (const c of chans) {
    if (!c.name) { unresolvedCalls.push({ index: c.index, reason: '通道名称含未解析插值' }); continue; }
    const raw = String(c.name);
    let base = isPigeonChannel(raw) ? raw.split('$')[0] : raw;
    if (!base) base = raw;
    if (base !== raw) {
      c.dartInterpolatedSuffix = raw.slice(base.length);
      c.name = base;
    }
    const k = `${c.kind}::${c.name}`;
    if (seen.has(k)) {
      // ★★★ 去重时 index 该保留谁 —— 这里踩过一个很微妙的坑。
      //
      //   各规则产出的 index 语义不同：
      //     viaPigeonLiteral → 指向 `'dev.flutter.pigeon....<method>$suffix'` 字面量本身 ✅
      //     viaIdent         → 指向 `BasicMessageChannel(标识符)` 的构造点 ❌
      //
      //   而 Pigeon 产物里 4 个方法**复用同一个变量名** `pigeonVar_channelName`，
      //   于是 `strConsts` 只留最后一次赋值 —— `chIdentRe` 用这个名字解析，
      //   会在**每一个**构造点（15229/16188/17139/18034）都产出
      //   `retrieveLostResults` 这个名字。也就是说 viaIdent 在 Pigeon 场景下
      //   **产出的名字本身就是错的**，它的 index 更不可信。
      //
      //   第一版修法写了"保留最小 index"—— 实测反而更糟：最小值 15229 正好是
      //   那个错名字的位置，方法回溯时配到了 pickImages 那段，4 条通道配出 3 条
      //   且有一条**配错对象**（错配比少配更难发现）。
      //
      //   正确口径：**字面量命中优先**。它有精确的通道名 + 精确的位置，
      //   其余规则只是兜底，不该覆盖它。
      const prev = dedupChans.find((x) => `${x.kind}::${x.name}` === k);
      if (prev) {
        if (c.viaPigeonLiteral && !prev.viaPigeonLiteral) {
          prev.index = c.index;
          prev.viaPigeonLiteral = true;
          prev.dartInterpolatedSuffix = c.dartInterpolatedSuffix ?? prev.dartInterpolatedSuffix;
        } else if (!c.viaPigeonLiteral && !prev.viaPigeonLiteral
          && typeof c.index === 'number' && typeof prev.index === 'number'
          && c.index < prev.index) {
          // 两边都是兜底规则时，取更早的位置（保持"首次出现"语义）
          prev.index = c.index;
        }
      }
      continue;
    }
    seen.add(k);
    dedupChans.push(c);
  }
  chans.length = 0;
  chans.push(...dedupChans);

  // ★★ `varToChan` 也要归一化，否则与 `chans` 的裸名对不上。
  //
  //   这是"归一化只在某一个出口做"的第二次翻车（第一次见上面去重那段注释）。
  //   varToChan 是在去重**之前**建的，里面存的是原始名（带 `$pigeonVar_...`）；
  //   而去重把 `chans` 里的名字切成了裸名。于是：
  //       chans:      dev.flutter.pigeon....openFile
  //       varToChan:  dev.flutter.pigeon....openFile$pigeonVar_messageChannelSuffix
  //   `.send()` 规则拿 varToChan 的名字去 chans 里比对，永远不相等 → 方法提取恒为 0。
  //
  //   教训：**所有从源码抽出来的通道名，只能在同一个函数里做一次归一化**；
  //   凡是另有出口（varToChan / methods 的键 / varIdent 分支），都必须过同一把尺子。
  for (const [, v] of varToChan) {
    const raw = String(v.name);
    const base = isPigeonChannel(raw) ? raw.split('$')[0] || raw : raw;
    if (base !== raw) v.name = base;
  }

  const resolveReceiver = (receiver, index) => {
    const scope = scopeAt(index);
    let current = receiver.replace(/^this\s*\.\s*/, '');
    const visited = new Set();
    while (current && !visited.has(current)) {
      visited.add(current);
      const channel = varToChan.get(`${scope}.${current}`) ?? varToChan.get(current);
      if (channel) return channel;
      current = channelAliases.get(`${scope}.${current}`) ?? channelAliases.get(`.${current}`);
    }
    return null;
  };
  const whitespaceEnd = (index) => index + /^\s*/.exec(text.slice(index))[0].length;
  const literalArg = new RegExp(`^(${DART_LITERAL})|^(${DART_ID}(?:\\.${DART_ID})*)`);
  const inlineCtor = new RegExp(`(?:${DART_ID}\\.)?(${CHAN_CLASS})\\s*\\(\\s*(${DART_LITERAL})\\s*\\)\\s*$`);
  const codePositions = new Set();
  for (let i = 0; i < text.length; i += 1) {
    const skipped = skipNonCode(text, i);
    if (skipped !== null) { i = skipped - 1; continue; }
    if (text[i] === '.') codePositions.add(i);
  }
  for (const call of text.matchAll(/\.\s*invokeMethod\b/g)) {
    if (!codePositions.has(call.index)) continue;
    let open = whitespaceEnd(call.index + call[0].length);
    if (text[open] === '<') {
      const end = matchingDelimiter(text, open, '<', '>');
      if (end < 0) continue;
      open = whitespaceEnd(end + 1);
    }
    if (text[open] !== '(') continue;
    const arg = literalArg.exec(text.slice(whitespaceEnd(open + 1)));
    const method = arg?.[1] ? dartLiteralText(arg[1]) : resolveConst(arg?.[2]);
    const before = text.slice(Math.max(0, call.index - 400), call.index);
    const inline = inlineCtor.exec(before);
    const receiver = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)?)\s*$/.exec(before)?.[1];
    const channel = inline
      ? { kind: normalizeChanKind(inline[1]), name: resolveChannel(dartLiteralText(inline[2]), call.index) }
      : receiver ? resolveReceiver(receiver.replace(/\s+/g, ''), call.index) : null;
    if (channel?.name && method != null) addMethod(channel, method);
    else unresolvedCalls.push({ index: call.index, receiver: receiver ?? null, method, reason: '无法确定通道或方法' });
  }

  // ★★★ Pigeon 根本不调 invokeMethod —— 上面三条规则对 Pigeon 一条都命中不了。
  //
  //   真实产物（pub-cache/file_selector_ios-0.5.3+7/lib/src/messages.g.dart:188 逐字）：
  //       final pigeonVar_channelName =
  //           'dev.flutter.pigeon.file_selector_ios.FileSelectorApi.openFile$pigeonVar_messageChannelSuffix';
  //       final pigeonVar_channel = BasicMessageChannel<Object?>(
  //         pigeonVar_channelName, pigeonChannelCodec, binaryMessenger: ...);
  //       final Future<Object?> pigeonVar_sendFuture =
  //           pigeonVar_channel.send(<Object?>[config]);      ← ★ 是 .send()，不是 .invokeMethod()
  //
  //   实测后果：通道提得出来、**方法一条都提不出来**（methods Map = []）。
  //   这才是"有通道、无方法映射"的另一半根因 —— P-57（9 通道 0 映射）
  //   此前只归因到映射没接上，实际连"有哪些方法"都没解析。
  //
  //   为什么方法名不用从 `.send()` 的实参里取：Pigeon 一条通道只承载**一个**方法，
  //   方法名就是通道名末段（`...FileSelectorApi.openFile` → `openFile`）。
  //   这比从实参反推更稳 —— 实参是 `[config]` 这种参数列表，跟方法名无关。
  //   与 pigeon-gen 的 `parsePigeonChannel()` 同一口径（末段即方法名）。
  //
  // ★★★ 不能用「变量名 → 通道」的 Map 来配对！Pigeon 产物里**每个方法都复用同一个
  //   变量名** `pigeonVar_channel`（4 个方法 4 次 `final pigeonVar_channel =
  //   BasicMessageChannel(...)`），Map 后写覆盖前写，最后只剩 1 个 —— 4 个方法
  //   只认到 1 个。这与 P-54（通道名在变量里、4 个方法复用同名变量）是**同一个坑
  //   在方法层的复现**，只是上次踩在通道提取、这次踩在方法提取。
  //
  //   正确做法：**按出现位置顺序配对**。Pigeon 每个方法体内是固定三段式：
  //       ① final X_channelName = 'dev.flutter.pigeon....<method>$suffix';
  //       ② final X_channel = BasicMessageChannel(...);
  //       ③ X_channel.send(...)
  //   把「② 的位置」与「③ 的位置」按顺序拉链配对即可，不看变量名。
  const pigeonDefRe = /final\s+([A-Za-z_$][\w$]*)\s*=\s*BasicMessageChannel\s*(?:<[^>]*>)?\s*\(/g;
  const pigeonSendRe = /([A-Za-z_$][\w$]*)\s*\.\s*send\s*(?:<[^>]*>)?\s*\(/g;

  const defs = [];
  while ((m = pigeonDefRe.exec(text)) !== null) defs.push({ varName: m[1], index: m.index });
  const sends = [];
  while ((m = pigeonSendRe.exec(text)) !== null) sends.push({ varName: m[1], index: m.index });

  // 位置有序的通道声明（chans 的 index 是原始源码位置，去重后仍保留）
  const pigeonChans = chans
    .filter((c) => c.kind === 'BasicMessageChannel' && String(c.name).startsWith(PIGEON_CHANNEL_PREFIX))
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  for (const s of sends) {
    // 找**它自己**那次声明：同名的、位置在 send 之前且最近的那个 def
    const ownDef = defs
      .filter((d) => d.varName === s.varName && d.index < s.index)
      .sort((a, b) => b.index - a.index)[0];
    if (!ownDef) continue;

    // 再找该 def 之前最近的通道名声明（Pigeon 里 ② 紧跟 ①）
    const owner = chans
      .filter((c) => c.kind === 'BasicMessageChannel' && c.index < ownDef.index)
      .sort((a, b) => (b.index ?? 0) - (a.index ?? 0))[0];
    if (!owner) continue;
    if (!String(owner.name).startsWith(PIGEON_CHANNEL_PREFIX)) continue;

    const lastSeg = String(owner.name).split('.').pop();
    if (!lastSeg) continue;
    addMethod(owner, lastSeg);
  }
  // pigeonChans 参与排序只是为了确认顺序口径；它本身不写 pairs，
  // 真正的配对必须逐 send 回溯（上方）。留 void 防 unused 告警。
  void pigeonChans;

  return { chans, varToChan, methods, methodsByChannel, unresolvedCalls };
}

/** 从 AndroidManifest.xml 提取 uses-permission。 */
export function extractAndroidPermissions(xml) {
  const out = [];
  const re = /<uses-permission[^>]*android:name\s*=\s*"([^"]+)"/g;
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

/**
 * 3a 主流程：把一个包的所有源码聚合成 native-surface.json。
 * 只读文件、只做字符串匹配，不执行任何项目代码。
 *
 * `pkgDir` 可以是单目录，也可以是目录数组 —— 数组形态是给**联邦插件主包**用的：
 * 主包自己没有 android/ 目录，原生代码与真实通道都在 default_package 子包里。
 * 只扫主包会得到空 surface，生成一个没有任何 MethodChannel 的空壳插件
 * （Gate 3 会在 C3/C5 上判失败，但失败原因指向模板，而不是"扫错了目录"）。
 */
/**
 * 判断一个源码文件是否属于"产品源码"。
 * ★ 不能简单排除所有 /example/ 段：Android 包名常是 com.example.xxx，
 *   旧实现把 `android/src/main/kotlin/com/example/...` 也排除了，
 *   导致 device_identity_plus 的 Settings.Secure 调用完全没被扫到，误判 T3。
 *   只排除**包根下的** example/ 与任意层级 build/node_modules/test/integration_test。
 */
export function isProductSourcePath(relBase, f) {
  const rel = path.relative(relBase, f).split(path.sep).join('/');
  if (/^(example|test|integration_test|build|node_modules)\//.test(rel)) return false;
  if (/(^|\/)(build|node_modules|test|integration_test)\//.test(rel)) return false;
  return true;
}

export async function extractSurface(pkgDir) {
  const roots = Array.isArray(pkgDir) ? pkgDir : [pkgDir];
  const files = [];
  for (const root of roots) {
    files.push(...await walk(root, {
      filter: (f) => /\.(dart|kt|java|xml)$/.test(f),
      maxDepth: 12,
    }));
  }
  const relBase = roots[0];

  // ★ 必须排除 `example/`：插件的 example 工程是个完整 App，里面有它自己的
  //   AndroidManifest（常带 INTERNET）、自己的 Dart 入口与原生代码。
  //   实测证据：torch_light 本身不申请任何权限，但它的 example/android/.../AndroidManifest.xml
  //   声明了 INTERNET，于是被算进 native-surface，最终写进鸿蒙 module.json5 ——
  //   **多申请一个用不到的权限**。这类"看起来合理"的多余权限在审核时是真问题。
  //   同理排除 test / integration_test / build。
  const isProductPath = (f) => isProductSourcePath(relBase, f);
  const productFiles = files.filter(isProductPath);

  const dartFiles = productFiles.filter((f) => f.endsWith('.dart') && /[\\/]lib[\\/]/.test(f));
  const nativeFiles = productFiles.filter((f) => /[\\/]android[\\/]/.test(f));

  // ── Dart 侧：通道 + 方法 ──
  const dartTexts = [];
  for (const f of dartFiles) dartTexts.push({ f, text: await readText(f) });
  // ★ 先汇总全包的字符串常量，再逐文件提取：常量与构造可能分属两个文件
  //   （volume_controller 的 constants.dart / volume_controller.dart）。
  const globalConsts = collectGlobalConsts(dartTexts.map((d) => d.text ?? ''));
  const unresolvedCalls = [];
  const channels = new Map(); // kind::name -> {name, kind, file, line, methods:Set}
  for (const { f, text } of dartTexts) {
    if (text == null) continue;
    const parsed = extractDartSurface(text, globalConsts);
    const { chans, methodsByChannel } = parsed;
    unresolvedCalls.push(...parsed.unresolvedCalls.map((call) => ({
      ...call, file: path.relative(relBase, f), line: text.slice(0, call.index).split('\n').length,
    })));
    for (const c of chans) {
      const key = dartChannelKey(c.kind, c.name);
      if (!channels.has(key)) {
        const line = text.slice(0, c.index).split('\n').length;
        channels.set(key, {
          name: c.name,
          kind: c.kind,
          // ★ 原始构造类名也要带出去（P-67）：kind 已归一化成三值，
          //   `OptionalMethodChannel` 与 `MethodChannel` 在这里长得完全一样。
          //   但二者对**宿主没注册**这件事的行为**不同**（Optional 返回 null 不抛异常），
          //   鸿蒙侧不接这条通道时，前者是"拿到 null、安静降级"，后者是 MissingPluginException。
          //   这个差异是迁移决策要看的，丢在下游等于把两个不同的事实压成一个。
          //   与 dartInterpolatedSuffix 同一教训："归一化"和"记住原值"必须同时做。
          chanClass: c.chanClass ?? c.kind,
          file: path.relative(relBase, f),
          line,
          methods: new Set(),
          // ★ 必须带上：Pigeon v24+ 的通道名可能含 Dart 运行时插值后缀，
          //   这个字段是"该名字带插值"的唯一载体。
          //   在这里漏掉 = 后面 groupPigeonChannels 收到的通道永远是"不带插值"，
          //   产物也就永远不会输出 ⚠ 告警 —— 而名字本身看起来完全正常，
          //   属于"没有任何迹象可循"的静默降级。
          dartInterpolatedSuffix: c.dartInterpolatedSuffix ?? '',
        });
      }
    }
    // methodsByChannel 保留 kind；裸 methods 只作为旧接口/无 kind 信息的兜底。
    for (const [key, set] of methodsByChannel) {
      if (!channels.has(key)) {
        const sep = key.indexOf('::');
        const kind = key.slice(0, sep);
        const name = key.slice(sep + 2);
        channels.set(key, { name, kind, file: path.relative(relBase, f), line: null, methods: new Set() });
      }
      for (const mm of set) channels.get(key).methods.add(mm);
    }
  }

  // ── Android 侧：系统 API 调用 + 权限 ──
  const nativeCalls = [];
  const permissions = new Set();
  for (const f of nativeFiles) {
    const text = await readText(f);
    if (text == null) continue;
    if (f.endsWith('AndroidManifest.xml')) {
      for (const p of extractAndroidPermissions(text)) permissions.add(p);
      continue;
    }
    if (!/\.(kt|java)$/.test(f)) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const api = matchSystemApi(line);
      if (api) {
        nativeCalls.push({
          platform: 'android',
          line: i + 1,
          api,
          text: trimmed,
          file: path.relative(relBase, f),
        });
      }
    }
  }

  return {
    package: path.basename(roots[0]),
    roots,
    channels: [...channels.values()].map((c) => ({ ...c, methods: [...c.methods] })),
    nativeCalls,
    unresolvedCalls,
    permissions: [...permissions].sort(),
    filesScanned: { dart: dartFiles.length, native: nativeFiles.length },
  };
}

/**
 * 单行里是否出现了一个"系统 API 调用"。
 * 返回归一化后的 API 名（给锚表匹配用），不是原始整行。
 *
 * 只认带类名前缀的形态（`Build.` / `XxxManager` / `Context.`），
 * 避免把 `Log.d(...)` `System.out` 这类噪音也算成需要映射的调用。
 */
export function matchSystemApi(line) {
  const patterns = [
    /\bBuild\.(VERSION|MODEL|MANUFACTURER|BRAND)[.\w]*/,
    /\bgetSystemService\s*\(\s*Context\.([A-Z_]+)\s*\)/,
    /\b([A-Za-z]+Manager)\s*\.\s*(setTorchMode|vibrate|requestLocationUpdates|getLastKnownLocation|registerListener|setPrimaryClip|getPrimaryClip|notify|isConnected)\b/,
    /\b(ContextCompat|ActivityCompat)\s*\.\s*(checkSelfPermission|requestPermissions)/,
    /\b(ClipboardManager|NotificationManager|NotificationCompat|SensorManager|Vibrator|LocationManager|CameraManager|ConnectivityManager|BatteryManager|PackageManager)\b/,
    /\bcreateCaptureSession\b|\bCameraCharacteristics\b|\bcreateCameraInput\b/,
    /\bSettings\s*\.\s*Secure\s*\.\s*(getString|getInt|getLong|getFloat)\b/,
    /\bgetSharedPreferences\s*\(/,
    /\bgetPackageInfo\s*\(/,
    /\bcheckSelfPermission\s*\(/,
  ];
  for (const re of patterns) {
    const m = line.match(re);
    if (m) return (m[0] || m[1] || '').replace(/\s+/g, '');
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 四、3b · 映射（本地索引，三步收敛）
// ─────────────────────────────────────────────────────────────

/**
 * 默认 api-index 目录（随 Skill 包内置的那份）。
 *
 * ★ 必须经 fileURLToPath 解析自身 URL，不许直接取 `new URL(...).pathname`：
 *   pathname 是 percent-encoded 形态 —— Skill 装到含空格/中文的目录（如 `~/My Skills/`）
 *   时会得到 `My%20Skills`，readText 必失败（P-68）；Windows 盘符形态 `file:///C:/...`
 *   还会变成 `/C:/...`。`shared/utils.mjs` 的 isCliEntry 早已写明同款约束，
 *   这里曾经是全仓唯一漏网的"解析自身路径"分支。回归锁：PATH1/PATH2。
 */
export function defaultApiIndexDir(selfUrl) {
  return path.join(path.dirname(fileURLToPath(selfUrl)), '..', 'references', 'capability-map', 'api-index');
}

/**
 * 索引溯源（P-69）：3b 映射的 since/permission 判定全部以
 * 「索引是从哪个 SDK 生成的」为前提。manifest 缺失或没记版本时如实告警，
 * 不许静默用一份来历不可核的索引做映射。
 */
export function provenanceOf(manifestValue, localVersions = null) {
  let base;
  if (!manifestValue) {
    base = {
      sdk: null,
      generatedAt: null,
      warning: '读不到 _index-manifest.json。索引来历不可核：用 build_api_index.mjs 重建一份带版本溯源的索引，或 --api-index 显式指定',
    };
  } else {
    const sdk = manifestValue.sdk ?? null;
    if (!sdk || sdk.apiVersion == null) {
      base = {
        sdk: null,
        generatedAt: manifestValue.generatedAt ?? null,
        warning: '索引 manifest 没有记录 SDK 版本（P-69，旧版 build_api_index 生成）。since/权限判定的版本基准不可核，建议用新 build_api_index.mjs 重建',
      };
    } else {
      base = {
        sdk: {
          apiVersion: sdk.apiVersion,
          platformVersion: sdk.platformVersion ?? null,
          buildVersion: sdk.buildVersion ?? null,
          compatibleSdkVersion: sdk.compatibleSdkVersion ?? null,
          displayName: sdk.displayName ?? null,
          source: sdk.source ?? null,
        },
        generatedAt: manifestValue.generatedAt ?? null,
        warning: null,
      };
    }
  }

  // ── 与本机 SDK 比对（P-69 的第二半）──
  // 只记录版本、不阻断：索引可能来自另一台机器/另一套 SDK，生成阶段不该因此直接失败；
  // 但 since/权限判定整体偏移属于"编译能过、语义全错"，必须留下可机器读的告警字段。
  if (!base.sdk) return { ...base, localSdk: null, versionMatch: null };
  const locals = (localVersions ?? [])
    .filter((v) => v && v.apiVersion != null && v.compatibleSdkVersion);
  if (!locals.length) {
    return {
      ...base,
      localSdk: null,
      versionMatch: null,
      warning: base.warning ?? '本机未探测到可用 SDK 元数据，索引与当前 SDK 的版本一致性无法核对',
    };
  }
  const hit = locals.find((v) => String(v.apiVersion) === String(base.sdk.apiVersion));
  const localSdk = {
    apiVersion: hit?.apiVersion ?? locals.map((v) => v.apiVersion).join(','),
    compatibleSdkVersion: hit?.compatibleSdkVersion ?? locals.map((v) => v.compatibleSdkVersion).join(','),
    root: hit?.root ?? null,
  };
  if (hit) return { ...base, localSdk, versionMatch: true };
  return {
    ...base,
    localSdk,
    versionMatch: false,
    warning: `索引由 API ${base.sdk.apiVersion} 生成，但本机可用 SDK 为 API ${localSdk.apiVersion}`
      + `（${localSdk.compatibleSdkVersion}）—— since/权限判定的版本基准可能整体偏移，建议用本机 SDK 重建索引`,
  };
}

/** 懒加载 api-index，避免每次查询都重读 9MB jsonl。 */
export function createIndex(apiIndexDir) {
  let symbols = null;
  const load = async () => {
    if (symbols) return symbols;
    const text = await readText(path.join(apiIndexDir, 'symbols.jsonl'));
    if (text == null) throw new Error(`api-index 不存在：${apiIndexDir}/symbols.jsonl。先跑 build_api_index.mjs`);
    symbols = text.trim().split('\n').map((l) => JSON.parse(l));
    return symbols;
  };
  return {
    async all() { return load(); },
    async find(module, name) {
      const all = await load();
      return all.find((s) => s.module === module && s.name === name) ?? null;
    },
    async method(module, owner, name) {
      const all = await load();
      const owners = all.filter((s) => s.module === module && s.name === owner);
      for (const o of owners) {
        const mm = (o.methods ?? []).find((x) => x.name === name);
        if (mm) return { ...mm, owner };
      }
      return null;
    },
    async enumMember(module, enumName, member) {
      const e = await this.find(module, enumName);
      if (!e?.members) return null;
      return e.members.find((x) => x.name === member) ?? null;
    },
  };
}

/**
 * 语义差异检测 —— 决定 L1 还是 L2。
 *
 * ★ 这是本项目最容易被忽略、代价最高的一步。
 *   「数值对得上」不等于「语义对得上」：
 *     Android TorchMode.TORCH_MODE_ON = 1  → 手电筒常亮
 *     Android Camera.Parameters.FLASH_MODE_ON 也是 1，但那是「拍照时闪光」
 *     HarmonyOS FlashMode.FLASH_MODE_OPEN = 1 → 同样只是拍照瞬间闪一下
 *   两者数值同为 1、名字都像「开」，行为却不同 —— 按数值或按名字对齐都会错。
 *   手电筒常亮在鸿蒙必须走 CameraManager.setTorchMode(TorchMode.ON)。
 *
 * 所以 L1 的判定**不只看符号是否命中**，还要看锚表有没有声明 semanticDiff。
 */
export function gradeConfidence(anchor, resolved) {
  if (!resolved.ok) return { level: 'L3', confidence: 'none' };
  if (anchor.semanticDiff) return { level: 'L2', confidence: 'medium' };
  if (anchor.level === 'L2') return { level: 'L2', confidence: 'medium' };
  return { level: anchor.level ?? 'L1', confidence: 'high' };
}

/**
 * 按 Dart 方法名挑锚表里的代码变体。
 *
 * 一条锚点常常服务同一能力的多个方法（开 / 关 / 探测），它们的**代码不可能相同**。
 * 见 A-TORCH-SET.variants 的注释：不区分意图会把 `enable` 生成成关闭、
 * 把 `available` 生成成开关（且返回值类型都不对）。
 *
 * 没有 variants 的锚点保持原样，行为不变。
 */
export function resolveAnchorCode(mapping, methodName) {
  if (!mapping) return null;
  const anchor = ANCHORS.find((a) => a.id === mapping.anchorId);
  if (!anchor) return mapping.code ?? null;
  for (const v of anchor.variants ?? []) {
    if (v.match && v.match.test(String(methodName ?? ''))) return v.code;
  }
  return anchor.code ?? mapping.code ?? null;
}

/** 对一条 nativeCall 在索引里做三步收敛，产出映射结论。 */
export async function mapCall(api, index) {
  const anchor = ANCHORS.find((a) => a.android.test(api));
  if (!anchor) {
    return {
      api,
      anchorId: null,
      level: 'L3',
      confidence: 'none',
      targets: [],
      reason: '锚表未覆盖该 Android API。按纪律判 L3，不猜。',
      gap: { kind: 'no-anchor', capability: api },
    };
  }

  const resolved = [];
  const missing = [];
  for (const t of anchor.targets) {
    let sym = null;
    if (t.via === 'method') sym = await index.method(t.module, t.owner, t.symbol);
    else sym = await index.find(t.module, t.symbol);
    if (sym) resolved.push({ ...t, signature: sym.signature ?? `.${sym.name}(${sym.params}) -> ${sym.returns}`, since: sym.since ?? null, kit: sym.kit ?? t.kit ?? null, found: true });
    else { missing.push(`${t.module}.${t.owner ? `${t.owner}.` : ''}${t.symbol}`); }
  }

  // 枚举语义断言：锚表声明了数值就必须逐个核实，不符则降级
  const enumIssues = [];
  for (const chk of anchor.enumChecks ?? []) {
    const mem = await index.enumMember(chk.module, chk.enum, chk.member);
    if (!mem) enumIssues.push(`${chk.enum}.${chk.member} 不存在于索引`);
    else if (mem.value !== chk.expectValue) enumIssues.push(`${chk.enum}.${chk.member} 实际=${mem.value}，锚表声明=${chk.expectValue}（锚表已过期）`);
  }

  const ok = resolved.length > 0 && enumIssues.length === 0;
  const { level, confidence } = gradeConfidence(anchor, { ok });

  return {
    api,
    anchorId: anchor.id,
    androidMeaning: anchor.androidMeaning,
    level: ok ? level : 'L3',
    confidence: ok ? confidence : 'none',
    targets: ok ? resolved : [],
    missingTargets: missing,
    enumIssues,
    note: anchor.note,
    permission: anchor.permission ?? [],
    requiresAbility: anchor.requiresAbility === true,
    // L2 必须有可写进代码的标记来源；没有 note 的 L2 是非法状态
    todoReason: (ok && level === 'L2') ? (anchor.note || '语义差异未记录（锚表缺陷）') : null,
    code: ok ? anchor.code : null,
    gap: ok ? null : { kind: 'no-mapping', capability: anchor.id, missingTargets: missing, enumIssues },
  };
}

// ─────────────────────────────────────────────────────────────
// 五、3c · 生成（模板化，确定性）
// ─────────────────────────────────────────────────────────────

/** pubspec 的 pluginClass → 合法 ArkTS 类名（首字母大写，去非法字符）。 */
export function toPluginClass(name, fallback) {
  const base = name || fallback;
  const clean = String(base).replace(/[^A-Za-z0-9_$]/g, '_');
  const up = clean.charAt(0).toUpperCase() + clean.slice(1);
  return /^[A-Za-z_$]/.test(up) ? up : `P${up}`;
}

/** Dart 包名 → ArkTS 模块名（oh-package 里 import 的名字）。 */
export function toArktsModuleName(pkgName) {
  return String(pkgName).replace(/[^A-Za-z0-9_]/g, '_');
}

/**
 * 生成插件实现 .ets。
 *
 * 契约来源逐条对应（改这里必须回头核对源码）：
 *   · `implements FlutterPlugin, MethodCallHandler`            → FlutterPlugin.ets / MethodChannel.ets:95
 *   · `getUniqueClassName()` 返回值必须等于 pubspec pluginClass → 注册表按此名找类
 *   · `setMethodCallHandler(this)` 传实例本身，不传 bind 包装    → MethodChannel.ets setMethodCallHandler
 *   · `onMethodCall(call, result): void`                        → MethodChannel.ets:113
 *   · 解绑 `setMethodCallHandler(null)`                          → 否则引擎重建后句柄悬挂
 *   · EventChannel 用 StreamHandler{onListen,onCancel}          → EventChannel.ets
 *   · onAttachedToAbility / onDetachedFromAbility **两个都要**   → AbilityAware.ets
 */
export function renderPlugin(cfg) {
  const {
    pluginClass, moduleName, channels, mappings, needsAbility, packageName, degraded = false,
  } = cfg;

  const methodChannels = channels.filter((c) => c.kind === 'MethodChannel');
  const dispatchByChannel = !degraded && methodChannels.length > 1;
  const eventChannels = channels.filter((c) => c.kind === 'EventChannel');
  const basicChannels = channels.filter((c) => c.kind === 'BasicMessageChannel');
  const chField = (c) => fieldOf(c.name, c.kind);
  const methodOccurrences = new Map();
  for (const c of methodChannels) {
    for (const method of c.methods ?? []) methodOccurrences.set(method, (methodOccurrences.get(method) ?? 0) + 1);
  }
  const mappingFor = (channel, method) => mappings.find((mapping) => mapping.methodHint === method
    && (mapping.channel === channel || (!mapping.channel && methodOccurrences.get(method) === 1))) ?? null;

  // ── import 收集 ──
  // ★ 只导入真正用到的名字。ArkTS 对未使用的 import 会告警，而告警在 CI 里
  //   常被当错误处理；更重要的是，多余的 import 会掩盖"到底用了哪些能力"。
  //
  // ★★ 但"只导用到的"必须与下面 `impls` 严格对齐：`impls` 恒定包含
  //   MethodCallHandler（见下方类声明），而这里曾经没把它放进 core ——
  //   于是**每一个**生成文件都出现 `implements MethodCallHandler` 却没有 import。
  //   这是类型错误不是语法错误，Gate 3 的 C9（DevEco TS parser 语法校验）
  //   完全看不见它，只在 `hvigorw assembleHap` 时才炸。
  //   口径：凡是写进 impls 的名字，必须同时进 core。两者由同一处生成，别分开维护。
  const implsPlanned = ['FlutterPlugin'];
  if (methodChannels.length && !dispatchByChannel) implsPlanned.push('MethodCallHandler');
  if (needsAbility) implsPlanned.push('AbilityAware');
  if (eventChannels.length) implsPlanned.push('StreamHandler');

  const core = new Set(['FlutterPlugin', 'FlutterPluginBinding']);
  if (methodChannels.length) {
    core.add('MethodCallHandler'); core.add('MethodCall'); core.add('MethodResult'); core.add('MethodChannel');
  }
  if (eventChannels.length) {
    core.add('EventChannel'); core.add('EventSink'); core.add('StreamHandler'); core.add('Any');
  }
  if (basicChannels.length) {
    core.add('Any'); core.add('BasicMessageChannel'); core.add('MessageHandler');
    core.add('Reply'); core.add('StandardMessageCodec');
  }
  if (needsAbility) { core.add('AbilityAware'); core.add('AbilityPluginBinding'); }
  // 与 impls 对齐：实现了就必须导入
  for (const n of implsPlanned) core.add(n);

  const importLines = [];

  // ① 来自 embedding har 的核心契约
  importLines.push(`import {\n  ${[...core].sort().join(',\n  ')},\n} from '${FLUTTER_OHOS_PKG}';`);

  // ② 系统 Kit 导入：按映射里用到的 kit 收集。
  //    形态固定为 `import { <模块末段> } from '@kit.XxxKit'` —— 这是官方 Kit 的导出形态。
  const kitImports = new Map();
  for (const mp of mappings) {
    for (const t of mp.targets ?? []) {
      const kit = t.kit ?? null;
      if (!kit) continue;
      if (!kitImports.has(kit)) kitImports.set(kit, new Set());
      kitImports.get(kit).add(kitAlias(kit, t.module));
    }
  }
  for (const [kit, names] of [...kitImports].sort((a, b) => a[0].localeCompare(b[0]))) {
    const k = String(kit).replace(/^@kit\./, '');
    importLines.push(`import { ${[...names].sort().join(', ')} } from '@kit.${k}';`);
  }

  // ③ Ability 上下文（只有需要 UIAbility 的插件才要）
  if (needsAbility) {
    importLines.push(`import { common } from '@kit.AbilityKit';`);
  }
  // renderBody 的异步包装会逐字写出 BusinessError 类型；只有**真正渲染进产物**的
  // 分支含 await 才导入。此前按 `mappings.some(code含await)` 粗判：映射来自其它
  // 通道/未绑定方法时也会 import，ArkTS 把未使用 import 当告警，CI 往往当错误。
  const renderedCodeParts = [];
  for (const c of methodChannels) {
    for (const meth of c.methods ?? []) {
      const mp = mappingFor(c.name, meth);
      if (!mp || mp.level === 'L3') continue;
      const bodyCode = resolveAnchorCode(mp, meth);
      if (bodyCode) renderedCodeParts.push(bodyCode);
    }
  }
  if (eventChannels.length) {
    const evtMapForImport = mappings.find((x) => x.streamHint && x.level !== 'L3' && x.code);
    if (evtMapForImport) renderedCodeParts.push(evtMapForImport.code);
  }
  const hasAwaitBody = renderedCodeParts.some((code) => /\bawait\b/.test(String(code)));
  if (hasAwaitBody) {
    importLines.push(`import { BusinessError } from '@kit.BasicServicesKit';`);
  }

  // ── 类声明 ──
  // ★ 必须与上面的 implsPlanned 完全一致（含 import），改一处要改两处
  const impls = [...implsPlanned];

  const L = [];
  L.push(`/*`);
  L.push(` * 本文件由 flutter-ohos-expert/scripts/gen_bridge.mjs 生成。`);
  L.push(` * 源包：${packageName}`);
  L.push(` * 生成依据：native-surface.json（3a 提取）+ api-index（3b 映射）+ ArkTS 契约（源码级）`);
  L.push(` * 手改会在下次生成时被覆盖；确需手改，请改锚表后重跑，或把该文件移出生成范围。`);
  L.push(` */`);
  L.push('');
  L.push(importLines.join('\n'));
  L.push('');
  if (basicChannels.length) {
    L.push(`/** 非 Pigeon BasicMessageChannel 的可诊断 handler（没有方法名，不能套 onMethodCall）。 */`);
    L.push(`class BasicBridgeHandler implements MessageHandler<Any> {`);
    L.push(`  private readonly capability: string;`);
    L.push('');
    L.push(`  constructor(capability: string) {`);
    L.push(`    this.capability = capability;`);
    L.push(`  }`);
    L.push('');
    L.push(`  onMessage(message: Any, reply: Reply<Any>): void {`);
    L.push(`    // 自研 BasicMessageChannel 没有统一的方法语义；这里保证 reply 恰好一次，`);
    L.push(`    // 避免 Dart 侧 Future 永久 pending，同时把未迁移能力名带回业务层。`);
    L.push(`    const payload = new Map<string, Any>();`);
    L.push(`    payload.set('error', '${UNIMPLEMENTED_ERROR}');`);
    L.push(`    payload.set('capability', this.capability);`);
    L.push(`    payload.set('message', 'BasicMessageChannel capability not migrated: ' + this.capability);`);
    L.push(`    reply.reply(payload);`);
    L.push(`  }`);
    L.push(`}`);
  if (dispatchByChannel) {
    L.push('');
    L.push(`class ${pluginClass}ChannelHandler implements MethodCallHandler {`);
    L.push(`  private owner: ${pluginClass};`);
    L.push('  private channel: string;');
    L.push(`  constructor(owner: ${pluginClass}, channel: string) {`);
    L.push('    this.owner = owner;');
    L.push('    this.channel = channel;');
    L.push('  }');
    L.push('  getUniqueClassName(): string {');
    L.push('    return this.owner.getUniqueClassName();');
    L.push('  }');
    L.push('  onMethodCall(call: MethodCall, result: MethodResult): void {');
    L.push('    this.owner.dispatchMethod(this.channel, call, result);');
    L.push('  }');
    L.push('}');
  }
    L.push('');
  }
  L.push(`/** ${pluginClass} — 鸿蒙侧桥接实现 */`);
  L.push(`export default class ${pluginClass} implements ${impls.join(', ')} {`);

  // ── 字段 ──
  for (const c of methodChannels) L.push(`  private ${chField(c)}: MethodChannel | null = null;`);
  for (const c of basicChannels) L.push(`  private ${chField(c)}: BasicMessageChannel<Any> | null = null;`);
  for (const c of eventChannels) L.push(`  private ${chField(c)}: EventChannel | null = null;`);
  if (needsAbility) L.push(`  private abilityContext: common.UIAbilityContext | null = null;`);
  L.push('');

  // ── getUniqueClassName ──
  L.push(`  getUniqueClassName(): string {`);
  L.push(`    // ★ 必须与 pubspec.yaml 的 flutter.plugin.platforms.ohos.pluginClass 逐字一致，`);
  L.push(`    //   否则 GeneratedPluginRegistrant 里 new 出来的类与注册表登记的名字对不上。`);
  L.push(`    return '${pluginClass}';`);
  L.push(`  }`);
  L.push('');

  // ── Context 取用 ──
  // ★ 为什么不是直接 getContext(this)：
  //   getContext() 是 ArkUI 全局函数，在 .ets 组件里可用，但插件类不是组件，
  //   直接调用在严格模式下类型推断会失败，且它可能返回 ApplicationContext 而非
  //   UIAbilityContext（camera.getCameraManager 需要后者才能拿到窗口相关能力）。
  //   所以统一走一个带兜底的私有方法，把"优先 UIAbility、退化到 Application"写成代码。
  if (needsAbility) {
    L.push(`  /**`);
    L.push(`   * 取上下文。优先用 onAttachedToAbility 拿到的 UIAbilityContext；`);
    L.push(`   * 退化时才用 getContext(this) —— 部分 Kit（如 camera）只接受 UIAbilityContext。`);
    L.push(`   * Ability 未 attach 时返回 null，调用方必须判空，不要假设一定有值。`);
    L.push(`   */`);
    L.push(`  private getUiContext(): common.UIAbilityContext | null {`);
    L.push(`    if (this.abilityContext != null) {`);
    L.push(`      return this.abilityContext;`);
    L.push(`    }`);
    L.push(`    const ctx = getContext(this) as common.UIAbilityContext;`);
    L.push(`    return ctx ?? null;`);
    L.push(`  }`);
    L.push('');
  }

  // ── onAttachedToEngine ──
  L.push(`  onAttachedToEngine(binding: FlutterPluginBinding): void {`);
  for (const c of methodChannels) {
    L.push(`    this.${chField(c)} = new MethodChannel(binding.getBinaryMessenger(), ${arkString(c.name)});`);
    // ★ 传 this，不传 this.bind 包装 —— 包装后 getUniqueClassName 在 handler 上失效
    L.push(dispatchByChannel
      ? `    this.${chField(c)}.setMethodCallHandler(new ${pluginClass}ChannelHandler(this, ${arkString(c.name)}));`
      : `    this.${chField(c)}.setMethodCallHandler(this);`);
  }
  for (const c of basicChannels) {
    L.push(`    this.${chField(c)} = new BasicMessageChannel<Any>(`);
    L.push(`      binding.getBinaryMessenger(),`);
    L.push(`      '${c.name}',`);
    L.push(`      StandardMessageCodec.INSTANCE,`);
    L.push(`    );`);
    L.push(`    this.${chField(c)}.setMessageHandler(new BasicBridgeHandler('${c.name}'));`);
  }
  for (const c of eventChannels) {
    L.push(`    this.${chField(c)} = new EventChannel(binding.getBinaryMessenger(), '${c.name}');`);
    L.push(`    this.${chField(c)}.setStreamHandler(this);`);
  }
  L.push(`  }`);
  L.push('');

  // ── onDetachedFromEngine ──
  L.push(`  onDetachedFromEngine(binding: FlutterPluginBinding): void {`);
  for (const c of methodChannels) {
    L.push(`    if (this.${chField(c)} != null) {`);
    L.push(`      // ★ 必须解绑。不置 null 的话引擎重建后旧 handler 仍挂在 messenger 上，`);
    L.push(`      //   表现是"热重载后同一方法被处理两次"。`);
    L.push(`      this.${chField(c)}.setMethodCallHandler(null);`);
    L.push(`      this.${chField(c)} = null;`);
    L.push(`    }`);
  }
  for (const c of basicChannels) {
    L.push(`    if (this.${chField(c)} != null) {`);
    L.push(`      // BasicMessageChannel 使用 setMessageHandler，null 表示解绑。`);
    L.push(`      this.${chField(c)}.setMessageHandler(null);`);
    L.push(`      this.${chField(c)} = null;`);
    L.push(`    }`);
  }
  for (const c of eventChannels) {
    L.push(`    if (this.${chField(c)} != null) {`);
    L.push(`      this.${chField(c)}.setStreamHandler(null);`);
    L.push(`      this.${chField(c)} = null;`);
    L.push(`    }`);
  }
  L.push(`  }`);
  L.push('');

  // ── AbilityAware ──
  if (needsAbility) {
    L.push(`  onAttachedToAbility(binding: AbilityPluginBinding): void {`);
    L.push(`    this.abilityContext = binding.getAbility().context as common.UIAbilityContext;`);
    L.push(`  }`);
    L.push('');
    L.push(`  onDetachedFromAbility(): void {`);
    L.push(`    // ★ 两个方向都要写。只写 attach 不写 detach，会在 Ability 销毁后持有失效上下文，`);
    L.push(`    //   表现为切后台再回来首次调用必崩。`);
    L.push(`    this.abilityContext = null;`);
    L.push(`  }`);
    L.push('');
  }

  // ── onMethodCall（只有真的存在 MethodChannel 时才生成/导入）──
  // 收集所有方法名（Dart 侧 invokeMethod 的字面量，权威）
  const allMethods = [];
  for (const c of methodChannels) {
    for (const meth of c.methods ?? []) allMethods.push({ channel: c.name, method: meth });
  }

  if (methodChannels.length) {
  L.push(dispatchByChannel
    ? `  dispatchMethod(channel: string, call: MethodCall, result: MethodResult): void {`
    : `  onMethodCall(call: MethodCall, result: MethodResult): void {`);
  L.push(`    // ★ 参数取值纪律：call.argument(key) 只接受 Map / 普通 Object。`);
  L.push(`    //   传其他类型会抛 ClassCastException（MethodCall.ets:56，未文档化）。`);
  if (degraded) {
    // T3 降级桩：不按方法名分支，任何方法都返回可诊断的 UnimplementedError。
    // ★ 不能 return result.notImplemented()：Dart 侧会表现为 MissingPluginException，
    //   无法带能力名，也看不出是"未迁移"还是"插件没注册"。
    L.push(`    result.error('${UNIMPLEMENTED_ERROR}', \`capability not migrated: \${call.method}\`, { capability: call.method, method: call.method });`);
  } else if (!allMethods.length) {
    L.push(`    // Dart 侧未发现任何 invokeMethod 字面量：本通道可能只做事件推送。`);
    L.push(`    result.notImplemented();`);
  } else {
    let first = true;
    for (const { channel, method } of allMethods) {
      const mp = mappingFor(channel, method);
      const channelGuard = dispatchByChannel ? `channel === ${arkString(channel)} && ` : '';
      L.push(`    ${first ? 'if' : '} else if'} (${channelGuard}call.method === ${arkString(method)}) {`);
      first = false;
      // ★ 用按方法意图挑出来的代码，而不是映射里那一份通用 code
      const bodyCode = resolveAnchorCode(mp, method);
      if (mp && mp.level !== 'L3' && bodyCode) {
        if (mp.level === 'L2') {
          L.push(`      ${TODO_MARK}: ${firstLine(mp.todoReason)}`);
          for (const extra of restLines(mp.todoReason)) L.push(`      // ${extra}`);
        }
        L.push(renderBody(bodyCode, { baseIndent: 6 }));
      } else {
        // L3：可诊断空实现，带能力名，不要让它静默变成 MissingPluginException
        const cap = mp?.anchorId ?? method;
        L.push(`      // L3 无映射：鸿蒙侧未找到对应能力（capability=${cap}）。`);
        L.push(`      // 这里**故意**抛可诊断错误而不是 return notImplemented()：`);
        L.push(`      // notImplemented 在 Dart 侧表现为 MissingPluginException，无法带能力名；`);
        L.push(`      // 抛 UnimplementedError 能把"哪个能力没迁"直接带到业务层。`);
        L.push(`      result.error('${UNIMPLEMENTED_ERROR}', ${arkString('capability not migrated: ' + cap)}, { capability: ${arkString(cap)}, method: ${arkString(method)} });`);
      }
    }
    L.push(`    } else {`);
    L.push(`      result.notImplemented();`);
    L.push(`    }`);
  }
  L.push(`  }`);
  }

  // ── StreamHandler（EventChannel）──
  if (eventChannels.length) {
    L.push('');
    L.push(`  // ── EventChannel / StreamHandler ──────────────────────────`);
    L.push(`  // ★ 必须是 StreamHandler，不能拿 MethodChannel 顶：Dart 侧 receiveBroadcastStream()`);
    L.push(`  //   走的是 "listen"/"cancel" 方法名 + EventSink 回传，MethodChannel 收不到后续事件。`);
    L.push(`  onListen(args: Any, events: EventSink): void {`);
    L.push(`    // 事件源注册放这里（sensor.on / geoLocationManager.on / ...）`);
    // ★ 事件映射与"方法映射"是不同的东西：EventChannel 没有 invokeMethod 方法名，
    //   它的映射由 streamHint 标记（bindMethodsToMappings 里 isStream=true 的那条）。
    const evtMap = mappings.find((x) => x.streamHint && x.level !== 'L3' && x.code);
    if (evtMap) {
      if (evtMap.level === 'L2') {
        L.push(`    ${TODO_MARK}: ${firstLine(evtMap.todoReason)}`);
        for (const extra of restLines(evtMap.todoReason)) L.push(`    // ${extra}`);
      }
      L.push(renderBody(evtMap.code, { baseIndent: 4 }));
    } else {
      // 缺口必须留痕，且不能静默：Dart 侧已经 listen 了，鸿蒙侧不给任何事件 = 永远收不到。
      L.push(`    ${TODO_MARK}: 事件源尚未接线 —— Dart 侧已订阅 ${eventChannels[0].name}，鸿蒙侧未注册任何数据源。`);
      L.push(`    events.error('${UNIMPLEMENTED_ERROR}', 'event stream not wired: ${eventChannels[0].name}', { capability: '${eventChannels[0].name}' });`);
    }
    L.push(`  }`);
    L.push('');
    L.push(`  onCancel(args: Any): void {`);
    L.push(`    // ★ 必须 off 掉 onListen 里注册的所有监听，否则 Ability 销毁后回调仍触发 → 泄漏 + 崩溃。`);
    L.push(`    // TODO(bridge): 在此处调用与 onListen 配对的 off()/stop()。`);
    L.push(`  }`);
  }

  L.push(`}`);
  L.push('');
  return L.join('\n');
}

function firstLine(s) {
  return String(s ?? '').split('\n')[0];
}
function restLines(s) {
  return String(s ?? '').split('\n').slice(1);
}

/**
 * 把锚表里的 code 片段渲染成一份合法的 onMethodCall 分支体。
 *
 * 两件必须自动化的事（手工维护锚表时一定会写错）：
 *
 * ① 统一缩进：锚表用"块内缩进"书写，渲染时要对齐到方法的 6 空格。
 *    直接原样输出会得到 `        result` 与 `      // ...` 混排，
 *    虽然能编译，但生成物一眼就是机器拼的，后续手改极易出错。
 *
 * ② ★ `await` 必须被包起来。
 *    ArkTS 契约里 `onMethodCall(call, result): void` **不能是 async**
 *    （MethodChannel.ets:113 签名逐字如此）。锚表里写了 await 的片段若原样输出，
 *    编译期报 "await can only be used in async function" —— 而这个错指向生成文件，
 *    不指向锚表，回头找原因要花很久。
 *    统一包成 async IIFE，并把异常转成 result.error，保证 Dart 侧一定收到回复
 *    （否则该次调用永远挂着，表现为 Dart 侧 Future 永不 complete）。
 */
export function renderBody(code, { baseIndent = 6 } = {}) {
  const raw = String(code ?? '').replace(/\t/g, '  ');
  const lines = raw.split('\n');

  // ① 去公共缩进
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  const dedented = lines.map((l) => (l.trim() ? l.slice(min) : ''));

  const pad = ' '.repeat(baseIndent);
  const body = dedented.map((l) => (l ? pad + l : ''));

  // ② 含 await → 包 async IIFE
  if (/\bawait\b/.test(raw)) {
    return [
      `${pad}// 本分支含异步调用。ArkTS 的 onMethodCall 签名返回 void、不能 async`,
      `${pad}// （MethodChannel.ets:113），因此用 async IIFE 承载，异常统一回落 result.error。`,
      `${pad}void (async (): Promise<void> => {`,
      ...body.map((l) => (l ? `  ${l}` : l)),
      `${pad}})().catch((err: BusinessError) => {`,
      `${pad}  result.error('BRIDGE_ERROR', err?.message ?? String(err), { code: err?.code ?? -1 });`,
      `${pad}});`,
    ].join('\n');
  }

  return body.join('\n');
}

/** 通道名 + kind → 合法且确定性的 ArkTS 字段名（不同原名不共享字段）。 */
export function fieldOf(channelName, kind = '') {
  const clean = String(channelName).replace(/[^A-Za-z0-9_$]/g, '_').replace(/__+/g, '_');
  const digest = crypto
    .createHash('sha256')
    .update(`${String(kind)}\0${String(channelName)}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
  return `ch_${clean}_${digest}`;
}

/** Kit 名 → import 别名（Kit 导入形如 `import { camera } from '@kit.CameraKit'`）。 */
export function kitAlias(kit, module) {
  // OAID 模块 identifier.oaid 的 Kit 导出名是 identifier，不是 oaid。
  // 文档：import { identifier } from '@kit.AdsKit'。
  if (module === 'identifier.oaid') return 'identifier';
  // 官方 Kit 的导出名通常等于模块名的末段（camera / pasteboard / vibrator）
  const seg = String(module).split('.').pop();
  return seg;
}

/** index.ets —— 官方模板逐字（plugin/ohos.tmpl/index.ets.tmpl）。 */
export function renderIndexEts(pluginClass) {
  return `
import ${pluginClass} from './src/main/ets/components/plugin/${pluginClass}';
export default ${pluginClass};
`;
}

/** oh-package.json5 —— 官方模板逐字 + 依赖补空（har 依赖由 flutter tool 写入）。 */
export function renderOhPackage(moduleName) {
  return `{
  "name": "${moduleName}",
  "version": "1.0.0",
  "description": "Please describe the basic information.",
  "main": "index.ets",
  "author": "",
  "license": "Apache-2.0",
  "dependencies": {}
}
`;
}

/** hvigorfile.ts —— 官方模板逐字。har 模块，不是 hap。 */
export function renderHvigorfile() {
  return `// Script for compiling build behavior. It is built in the build plug-in and cannot be modified currently.
import { harTasks } from '@ohos/hvigor-ohos-plugin';

export default {
    system: harTasks,  /* Built-in plugin of Hvigor. It cannot be modified. */
    plugins:[]         /* Custom plugin to extend the functionality of Hvigor. */
}
`;
}

/** build-profile.json5 —— 官方模板逐字。 */
export function renderBuildProfile() {
  return `{
  "apiType": "stageMode",
  "buildOption": {
  },
  "targets": [
    {
      "name": "default"
    }
  ]
}
`;
}

/** module.json5 —— 官方模板逐字，type 固定 har。 */
export function renderModuleJson5(moduleName) {
  return `{
  "module": {
    "name": "${moduleName}",
    "type": "har",
    "deviceTypes": [
      "default",
      "tablet"
    ]
  }
}
`;
}

// ─────────────────────────────────────────────────────────────
// 六、Gate 3 自检
// ─────────────────────────────────────────────────────────────

/**
 * 生成后的硬校验。Gate 3 的判据：**骨架 100% 合法 + 每条映射带 confidence**。
 *
 * 这里只做**文本级**可判定项（真正的 ArkTS 编译在 ohpm install / hvigor 里）。
 * 每一查都对应一条真实的踩坑，不是形式主义：
 *   · 导入包名错 → 编译期就挂，但报错信息指向 SDK 而非包名，很难定位
 *   · getUniqueClassName 与 pluginClass 不一致 → 编译通过，运行时注册表找不到类
 *   · setMethodCallHandler 传 bind 包装 → 编译通过，运行期 handler 失效
 *   · L2 缺 TODO 标记 → 报告写了但代码没写，真机验证无从下手
 *   · 有映射没 confidence → 结论不可复核
 */
/**
 * 从生成物中抽出所有 `new XxxChannel(...)` 构造点。
 * kind 只认三种封闭取值，构造参数必须包含字面量通道名。
 */
export function generatedChannelConstructors(ets) {
  const out = [];
  const re = /\bnew\s+(MethodChannel|BasicMessageChannel|EventChannel)\s*(?:<[^>]*>)?\s*\(([\s\S]*?)\)\s*;/g;
  let m;
  while ((m = re.exec(ets)) !== null) {
    const [, ctor, args] = m;
    const nameMatch = args.match(/['"]([^'"]+)['"]/);
    if (!nameMatch) continue;
    out.push({ ctor, name: nameMatch[1], args: args.replace(/\s+/g, ' ').trim() });
  }
  return out;
}

export function checkGate3({ generated, pluginClass, mappings, surface, syntaxChecker = checkArktsSyntax }) {
  const failures = [];
  const checks = [];

  const ets = generated.pluginEts;

  // 通道身份以**扫描到的 kind + name** 为准。此前 C3/C4/C5/C10 默认一定存在
  // MethodChannel，Basic-only / Event-only 插件会被无端判红；#24 之后必须按 kind 分流。
  const surfaceChannels = surface?.channels ?? [];
  const methodChannelCount = surfaceChannels.filter((c) => c.kind === 'MethodChannel').length;
  const generatedCtors = generatedChannelConstructors(ets);
  const generatedKinds = new Set(generatedCtors.map((c) => c.ctor));
  const hasMethodChannel = methodChannelCount > 0 || generatedKinds.has('MethodChannel');

  // C1 导入包名
  const badPkg = /from\s+['"]@hw\/flutter-bridge['"]/.test(ets);
  checks.push({ id: 'C1', name: '导入包名必须是 @ohos/flutter_ohos', pass: !badPkg,
    detail: badPkg ? '发现 @hw/flutter-bridge（该包不存在）' : `使用 ${FLUTTER_OHOS_PKG}` });
  if (badPkg) failures.push('C1');

  // C2 getUniqueClassName == pluginClass
  const m = ets.match(/getUniqueClassName\(\)\s*:\s*string\s*\{\s*[\s\S]*?return\s+'([^']+)'/);
  const okC2 = m && m[1] === pluginClass;
  checks.push({ id: 'C2', name: 'getUniqueClassName() 等于 pubspec pluginClass', pass: !!okC2,
    detail: okC2 ? m[1] : `生成值=${m?.[1] ?? '(缺失)'}，期望=${pluginClass}` });
  if (!okC2) failures.push('C2');

  // C3 setMethodCallHandler 传 this，不传 .bind(...)
  const bindCall = /setMethodCallHandler\s*\(\s*this\s*\.\s*bind/.test(ets) || /setMethodCallHandler\s*\(\s*[^)]*\.bind\s*\(/.test(ets);
  const thisCall = /setMethodCallHandler\s*\(\s*this\s*\)/.test(ets)
    || /setMethodCallHandler\s*\(\s*new\s+\w+ChannelHandler\(this,/.test(ets);
  const okC3 = hasMethodChannel ? (!bindCall && thisCall) : !bindCall;
  checks.push({ id: 'C3', name: 'setMethodCallHandler 传处理器实例', pass: okC3,
    detail: !hasMethodChannel
      ? '无 MethodChannel（Basic/Event-only，不适用）'
      : (bindCall ? '发现 .bind(...) 包装' : (thisCall ? '传 this' : '缺 setMethodCallHandler(this)')) });
  if (!okC3) failures.push('C3');

  // C4 onMethodCall 签名
  const okC4 = !hasMethodChannel
    || /onMethodCall\s*\(\s*call\s*:\s*MethodCall\s*,\s*result\s*:\s*MethodResult\s*\)\s*:\s*void/.test(ets);
  checks.push({ id: 'C4', name: 'onMethodCall(call: MethodCall, result: MethodResult): void', pass: okC4,
    detail: !hasMethodChannel ? '无 MethodChannel（不适用）' : (okC4 ? '签名正确' : '签名不符（禁止 Promise<any> 形态）') });
  if (!okC4) failures.push('C4');

  // C5 解绑
  const okC5 = !hasMethodChannel || /setMethodCallHandler\s*\(\s*null\s*\)/.test(ets);
  checks.push({ id: 'C5', name: 'onDetachedFromEngine 里 setMethodCallHandler(null)', pass: okC5,
    detail: !hasMethodChannel ? '无 MethodChannel（不适用）' : (okC5 ? '已解绑' : '缺少解绑，引擎重建后 handler 悬挂') });
  if (!okC5) failures.push('C5');

  // C6 每条 L2 映射必须在代码里留下 TODO(bridge)
  //
  // ★ 只数"挂在分支体里、语义差异类"的标记。
  //   下面两类标记**不能**拿来充数，否则 C6 会假通过：
  //     · onCancel 里那条配对 off() 的提示（每个插件都有）
  //     · 带"未接线/未实现"字样的缺口标记（那是 L3 语义，不是 L2 的语义差异）
  //
  //   ★ 更严格的一条：C6 必须是**逐条对应**，不是"数量够就行"。
  //     数量比较会让"3 条 L2 只写了 1 条、另外 2 条靠别的注释凑数"通过校验。
  //     正确判据是：每条 L2 的语义差异文本，能在它自己的分支里找到。
  const l2 = mappings.filter((x) => x.level === 'L2');
  const allTodo = ets.match(/\/\/ TODO\(bridge\)/g) ?? [];
  const gapTodo = ets.match(/\/\/ TODO\(bridge\):[^\n]*(未接线|未实现|尚未)/g) ?? [];
  const semanticTodo = allTodo.length - gapTodo.length;

  const missingTodo = [];
  for (const mp of l2) {
    const probe = firstLine(mp.todoReason ?? '').trim().slice(0, 24);
    if (!probe || !ets.includes(probe)) missingTodo.push(mp.method ?? mp.api ?? '(unknown)');
  }
  const okC6 = l2.length === 0 || (missingTodo.length === 0 && semanticTodo >= l2.length);
  checks.push({ id: 'C6', name: '每条 L2 映射在自身分支内留下语义差异 TODO(bridge)', pass: okC6,
    detail: l2.length === 0
      ? '无 L2 映射'
      : (missingTodo.length
        ? `以下 L2 缺标记：${missingTodo.join(', ')}`
        : `${l2.length} 条 L2 均有标记（语义差异标记 ${semanticTodo}，缺口标记 ${gapTodo.length} 不计入）`) });
  if (!okC6) failures.push('C6');

  // C7 每条映射都带 confidence
  const noConf = mappings.filter((x) => !x.confidence);
  checks.push({ id: 'C7', name: '每条映射都带 confidence', pass: noConf.length === 0,
    detail: noConf.length ? `${noConf.length} 条缺 confidence：${noConf.map((x) => x.api).join(', ')}` : `${mappings.length}/${mappings.length} 带 confidence` });
  if (noConf.length) failures.push('C7');

  // C8 L3 缺口必须抛可诊断错误
  // ★ 判据是"缺口位置有没有带上能力名"，不是"文件里出现过 UnimplementedError 这个字符串"。
  //   前者能定位到具体缺口，后者只能证明模板没写错 —— 差别就是"可统计"与"可交差"。
  const l3 = mappings.filter((x) => x.level === 'L3');
  const unimplLines = ets.split('\n').filter((l) => l.includes(UNIMPLEMENTED_ERROR));
  // 每条 L3 的 result.error 都应该带 capability 字段
  const withCapability = unimplLines.filter((l) => /capability\s*:/.test(l)).length;
  const okC8 = l3.length === 0 || withCapability >= l3.length;
  checks.push({ id: 'C8', name: 'L3 缺口抛 UnimplementedError 且带 capability 名', pass: okC8,
    detail: l3.length === 0 ? '无 L3 缺口' : `${l3.length} 条缺口，带 capability 的抛错 ${withCapability} 处` });
  if (!okC8) failures.push('C8');

  // C9 ArkTS 语法校验
  //
  // ★ 为什么用 DevEco 自带的 TypeScript 而不是自己写正则检查：
  //   正则只能查"某个字符串在不在"，查不出"这段代码能不能被解析"。
  //   而生成器最容易出的错恰恰是括号不配平、分支体位置错、async 包装少一层 —— 
  //   这些都是**解析级**错误，只有真正的 parser 能抓到。
  //
  // 只做语法层（createSourceFile 的 parseDiagnostics），不做类型解析：
  // 类型解析需要完整的 oh_modules 与 Kit 声明，那一步交给 hvigor，不在这里重复。
  const syntax = syntaxChecker(ets);
  checks.push({ id: 'C9', name: 'ArkTS 语法可被解析（DevEco 内置 TS parser）', pass: syntax.ok,
    detail: syntax.ok
      ? `${syntax.statements} 个顶层语句，0 个语法错误`
      : `${syntax.count} 个语法错误：${syntax.errors.map((e) => `L${e.line} ${e.message}`).join(' | ')}` });
  if (!syntax.ok) failures.push('C9');

  // C10 提取到通道 ≠ 生成了能用的通道处理
  //
  // ★ 这条是实跑撞出来的假通过：image_picker 1.2.1（Pigeon 协议）提取到 2 个
  //   BasicMessageChannel、32 处原生调用，但方法级映射为 0 —— C1–C9 全绿、Gate3 打开，
  //   生成物里却没有任何一个方法分支。到真机上是"通道在、方法全走 notImplemented"。
  //
  //   判据：**提取到通道就必须有方法级映射**。0 映射只有一种合法解释 ——
  //   这个包的协议不是 MethodChannel 能表达的（Pigeon / FFI / 自研 codec），
  //   此时应该报告"需专门处理"，而不是给通过。
  //
  //   ★ #24 起 BasicMessageChannel / EventChannel 有各自的可诊断 handler：
  //     Basic 由 BasicBridgeHandler 恰好回一次错、Event 由 StreamHandler 回 error，
  //     不再依赖"方法级映射"兜底。因此 C10 只对**实际 MethodChannel** 要求映射非空。
  const channelCount = surfaceChannels.length;
  const basicChannels = surfaceChannels.filter((c) => c.kind === 'BasicMessageChannel');
  const okC10 = methodChannelCount === 0 || mappings.length > 0;
  checks.push({
    id: 'C10',
    name: '存在 MethodChannel 时，方法级映射不得为空',
    pass: okC10,
    detail: methodChannelCount === 0
      ? (channelCount === 0
        ? '未提取到通道（T3 空实现路径）'
        : `无 MethodChannel（${channelCount} 个通道为 Basic/Event，由各自 handler 兜底）`)
      : (okC10
        ? `${methodChannelCount} 个 MethodChannel / ${mappings.length} 条映射`
        : `提取到 ${methodChannelCount} 个 MethodChannel 但 0 条方法映射`
          + (basicChannels.length ? `；另有 ${basicChannels.length} 个 BasicMessageChannel` : '')),
  });
  if (!okC10) failures.push('C10');

  // C11 生成通道构造类型必须与 Dart 扫描 kind 一致
  //
  // ★ #24 的根因：BasicMessageChannel 被 `kind !== 'EventChannel'` 归入方法通道，
  //   生成 `new MethodChannel(...)` + `setMethodCallHandler`，Dart 侧 send 永久 pending。
  //   仅靠 renderPlugin 分流还不够 —— 模板/门禁必须直接核对产物里的构造类名，
  //   否则将来任何"顺手合并分支"都会重新引入同一错配而无人发现。
  const expectedKeys = surfaceChannels.map((c) => `${c.kind}::${c.name}`);
  const actualKeys = generatedCtors.map((c) => `${c.ctor}::${c.name}`);
  const expectedSet = new Set(expectedKeys);
  const actualSet = new Set(actualKeys);
  const missingCtors = [...expectedSet].filter((k) => !actualSet.has(k));
  const unexpectedCtors = [...actualSet].filter((k) => !expectedSet.has(k));
  const badBasicCodec = generatedCtors
    .filter((c) => c.ctor === 'BasicMessageChannel' && !/StandardMessageCodec\.INSTANCE/.test(c.args))
    .map((c) => c.name);
  const okC11 = missingCtors.length === 0 && unexpectedCtors.length === 0 && badBasicCodec.length === 0;
  checks.push({
    id: 'C11',
    name: '生成通道构造类型/Codec 与 Dart 扫描 kind 一致',
    pass: okC11,
    detail: okC11
      ? (channelCount === 0
        ? '无通道（不适用）'
        : `${channelCount} 个通道均按扫描 kind 生成（Method/Basic+StandardMessageCodec/Event）`)
      : [
        missingCtors.length ? `缺少或类型不匹配：${missingCtors.join(', ')}` : '',
        unexpectedCtors.length ? `产物多出未扫描通道：${unexpectedCtors.join(', ')}` : '',
        badBasicCodec.length ? `BasicMessageChannel 缺 StandardMessageCodec.INSTANCE：${badBasicCodec.join(', ')}` : '',
      ].filter(Boolean).join('；'),
  });
  if (!okC11) failures.push('C11');

  const unresolvedCalls = surface?.unresolvedCalls ?? [];
  const methodSurfaces = surfaceChannels.filter((c) => c.kind === 'MethodChannel');
  const unboundMethods = methodSurfaces.flatMap((channel) => (channel.methods ?? [])
    .filter((method) => !ets.includes(methodSurfaces.length > 1
      ? `channel === ${arkString(channel.name)} && call.method === ${arkString(method)}`
      : `call.method === ${arkString(method)}`))
    .map((method) => `${channel.name}/${method}`));
  const missingHandlers = methodSurfaces.length < 2 ? [] : methodSurfaces.filter((channel) =>
    !ets.includes(`setMethodCallHandler(new ${pluginClass}ChannelHandler(this, ${arkString(channel.name)}))`));
  const mappedAmbiguities = mappings.filter((mapping) => !mapping.channel
    && methodSurfaces.filter((channel) => channel.methods?.includes(mapping.method)).length > 1);
  const okSurface = !unresolvedCalls.length && !unboundMethods.length
    && !missingHandlers.length && !mappedAmbiguities.length;
  checks.push({
    id: 'C12', name: 'MethodChannel、方法和实际注册的处理器一致', pass: okSurface,
    detail: JSON.stringify({ unresolvedCalls, unboundMethods,
      missingHandlers: missingHandlers.map((c) => c.name),
      ambiguousMethods: mappedAmbiguities.map((m) => m.method) }),
  });
  if (!okSurface) failures.push('C12');

  return { open: failures.length === 0, checks, failures };
}

/**
 * 用 DevEco Studio 内置的 TypeScript 编译器做 ArkTS 语法解析。
 *
 * ★ 找不到 parser 必须判失败（skipped=true 但 ok=false），不能伪装成通过：
 *   C9 是生成阶段唯一能抓括号不配平/async 包装错位的门禁；在 Windows
 *   主战场静默 skip 等于把语法错误全部推迟到 hvigor。候选路径覆盖
 *   Windows/macOS/Linux + DEVECO(_STUDIO)_HOME 自定义安装目录。
 */
export function arktsTypescriptCandidates({ platform = process.platform, env = process.env } = {}) {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const roots = [];
  if (platform === 'darwin') roots.push('/Applications/DevEco-Studio.app/Contents');
  if (platform === 'win32') {
    roots.push(
      'C:\\Program Files\\Huawei\\DevEco Studio',
      'C:\\Program Files\\Huawei\\DevEco Studio 5.0',
      'C:\\Program Files\\Huawei\\DevEco Studio 6.0',
    );
    for (const key of ['DEVECO_HOME', 'DEVECO_STUDIO_HOME']) {
      if (env[key]) roots.push(env[key]);
    }
  }
  if (platform === 'linux') {
    roots.push('/opt/DevEco-Studio', '/opt/deveco-studio', '/usr/local/DevEco-Studio');
    for (const key of ['DEVECO_HOME', 'DEVECO_STUDIO_HOME']) {
      if (env[key]) roots.push(env[key]);
    }
  }
  const suffixes = [
    join('tools', 'hvigor', 'hvigor', 'node_modules'),
    join('tools', 'ohpm', 'node_modules'),
    join('tools', 'hvigor', 'hvigor-ohos-plugin', 'node_modules'),
    join('tools', 'node', 'node_modules'),
  ];
  return [...new Set(roots.flatMap((root) => suffixes.map((suffix) => join(root, suffix))))];
}

/** 语法校验器缺失时的统一失败结果：不能再伪装成 skipped+ok。 */
export function arktsSyntaxUnavailable(reason) {
  return {
    ok: false,
    skipped: true,
    statements: 0,
    count: 1,
    reason,
    errors: [{ line: 0, message: reason }],
  };
}

export function checkArktsSyntax(code, { candidates = arktsTypescriptCandidates(), allowBareRequire = true } = {}) {
  const req = createRequire(import.meta.url);
  let ts = null;
  let usedPath = null;
  for (const base of candidates) {
    try {
      const r = createRequire(path.join(base, 'noop.js'));
      ts = r('typescript');
      usedPath = base;
      break;
    } catch { /* 下一个 */ }
  }
  if (!ts && allowBareRequire) {
    // 尝试普通 require（可能装了全局 typescript）
    try { ts = req('typescript'); usedPath = 'node_modules'; } catch { /* ignore */ }
  }
  if (!ts) {
    return arktsSyntaxUnavailable('未找到 typescript（未装 DevEco Studio，且环境没有可用的 TypeScript parser）；C9 不能跳过。');
  }
  try {
    const sf = ts.createSourceFile('generated.ets', code, ts.ScriptTarget.ES2021, true, ts.ScriptKind.ETS ?? ts.ScriptKind.TS);
    const diags = sf.parseDiagnostics ?? [];
    return {
      ok: diags.length === 0,
      skipped: false,
      parser: usedPath,
      statements: sf.statements.length,
      count: diags.length,
      errors: diags.slice(0, 8).map((d) => ({
        line: sf.getLineAndCharacterOfPosition(d.start).line + 1,
        message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
      })),
    };
  } catch (e) {
    return { ok: false, skipped: false, count: 1, statements: 0, errors: [{ line: 0, message: `parser 异常：${e.message}` }] };
  }
}

// ─────────────────────────────────────────────────────────────
// 七、pubspec 补丁
// ─────────────────────────────────────────────────────────────

/**
 * 在插件 pubspec.yaml 的 flutter.plugin.platforms 下追加/更新 ohos 段。
 *
 * ★ 为什么必须改 pubspec 而不是只放代码：
 *   flutter 工具靠 `flutter.plugin.platforms.ohos` 判断该包是"鸿蒙插件"，
 *   进而把它写进 GeneratedPluginRegistrant.ets（flutter_plugins.dart:1054）。
 *   代码放了但 pubspec 没改 → 编译通过、注册表里没有它 → 运行必 MissingPluginException。
 *
 * ★ 必须是幂等的（这是被真实事故推翻的一版）：
 *   第一版每跑一次就追加一个 `ohos:` 块，连跑 5 次后 pubspec 里有 5 个重复键，
 *   `flutter pub get` 直接报 "Duplicate mapping key"。
 *   更糟的是这个错看起来像"用户手改坏了 pubspec"，不像生成器的 bug。
 *   现在：已存在 ohos 段则**原地更新字段**（包名/类名变了要能跟上），不追加。
 *
 * ★★ 协议感知（本参数是后加的，因为 F8 断言把旧实现判红了）：
 *   旧实现**无条件**补齐 `package` + `pluginClass`，对 FFI 插件会产出
 *   `ffiPlugin: true` 与 `pluginClass: X` 共存的非法组合 —— 官方 pubspec 模板里
 *   二者分属 withFfiPluginHook / withPlatformChannelPluginHook 两个互斥分支，
 *   写在一起会让 OhosPlugin.hasMethodChannel() 与 hasFfi() 同时为 true，
 *   注册表与原生构建两条路径都会跑（行为未定义）。
 *   实跑 `flutter create -t plugin_ffi --platforms ohos` 的产物只有
 *   `ohos:\n  ffiPlugin: true`，**没有** package、**没有** pluginClass。
 *   所以这里按 protocol 分流：FFI 只写 ffiPlugin 并**主动删除**残留的
 *   pluginClass / package；通道类协议才补 package + pluginClass。
 */
export function patchPubspec(text, { pluginClass, packageName, protocol = null } = {}) {
  const isFfi = protocol === 'ffi';
  const lines = text.split(/\r?\n/);
  const indentOf = (s) => s.match(/^\s*/)[0].length;

  // ── 1) 定位 flutter.plugin.platforms 段（必须逐层限定，不能只找 platforms:）──
  //
  // ★ P-211：只按 `^\s*platforms\s*:` 找第一个命中，会把 ohos 块写进 pub.dev
  //   的**顶层 platforms 元数据**（`platforms:\n  linux:\n  macos:`），而不是
  //   `flutter.plugin.platforms`。实测 window_manager 0.5.2 就有顶层 platforms，
  //   补丁后 pubspec 里多了一个顶层 `ohos:` —— 语法合法、flutter 工具完全不认，
  //   于是插件不入 GeneratedPluginRegistrant → 运行时仍 MissingPluginException。
  //   所以必须 flutter: → plugin: → platforms: 三层定位。
  const subtreeEndOf = (start) => {
    const base = indentOf(lines[start]);
    for (let i = start + 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '') continue;
      if (!lines[i].trimStart().startsWith('#') && indentOf(lines[i]) <= base) return i;
    }
    return lines.length;
  };
  const findChildKey = (parentIdx, key) => {
    if (parentIdx < 0) return -1;
    const parentIndent = indentOf(lines[parentIdx]);
    const end = subtreeEndOf(parentIdx);
    for (let i = parentIdx + 1; i < end; i += 1) {
      const line = lines[i];
      if (line.trim() === '') continue;
      if (indentOf(line) <= parentIndent) break;
      const m = line.trim().match(/^(['"]?)([A-Za-z0-9_.-]+)\1\s*:/);
      if (m && m[2] === key) return i;
    }
    return -1;
  };
  const flutterIdx = lines.findIndex((l) => /^(['"]?)flutter\1\s*:(?:\s*#.*)?$/.test(l));
  const pluginIdx = flutterIdx >= 0 ? findChildKey(flutterIdx, 'plugin') : -1;
  const platformsStart = pluginIdx >= 0 ? findChildKey(pluginIdx, 'platforms') : -1;
  if (platformsStart < 0) {
    // 没有 flutter.plugin.platforms 段说明这压根不是通道插件包（或是模板还没长出来），不改。
    // 顶层 platforms:（pub.dev 元数据）不算数 —— 写进去工具链不认（P-211）。
    return { text, inserted: false, alreadyPresent: false, reason: '无 flutter.plugin.platforms 段' };
  }
  const platformsIndent = indentOf(lines[platformsStart]);

  // ── 2) platforms 段边界 ──
  let platformsEnd = lines.length;
  for (let i = platformsStart + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    if (indentOf(lines[i]) <= platformsIndent) { platformsEnd = i; break; }
  }

  const platformRows = lines.slice(platformsStart + 1, platformsEnd)
    .filter((line) => line.trim() && !line.trimStart().startsWith('#'));
  const childIndent = platformRows.length ? Math.min(...platformRows.map(indentOf)) : platformsIndent + 2;
  const fieldIndent = childIndent + Math.max(2, childIndent - platformsIndent);
  const inlinePlatforms = lines[platformsStart].match(/:\s*(\{.*\})\s*(?:#.*)?$/)?.[1];
  if (inlinePlatforms) {
    const parsed = parseYamlScalar(inlinePlatforms);
    lines[platformsStart] = `${' '.repeat(platformsIndent)}platforms:`;
    const block = Object.entries(parsed).map(([key, value]) => `${' '.repeat(childIndent)}${key}: ${JSON.stringify(value)}`);
    lines.splice(platformsStart + 1, 0, ...block);
    platformsEnd += block.length;
  }

  // ── 3) 把 platforms 子键切块 ──
  // ★ 这是被 B9/B10 两条单测推翻后重写的版本。
  //   上一版是单遍状态机：先在 platforms 下"预插" ohos，再在遇到真实 `ohos:` 键时又进一次段，
  //   于是 android 在前、ohos 在后的 pubspec 会被写成两个 ohos 键；
  //   段内空行还会把补齐字段顶到空行之后。
  //   切成块再重建，这些情况一次消失。
  const blocks = [];
  for (let i = platformsStart + 1; i < platformsEnd; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      // 空行归属于当前块（尾部空行），没有当前块就丢弃
      if (blocks.length) blocks[blocks.length - 1].end = i + 1;
      continue;
    }
    if (indentOf(line) === childIndent) {
      const key = line.trim().match(/^(['"]?)([A-Za-z0-9_-]+)\1\s*:/)?.[2] ?? null;
      blocks.push({ key, start: i, end: i + 1, head: line });
      continue;
    }
    if (blocks.length) blocks[blocks.length - 1].end = i + 1;
  }

  const ohosBlocks = blocks.filter((b) => b.key === 'ohos');
  const renderOhosBlock = (src) => {
    const body = [];
    let wrotePackage = false;
    let wroteClass = false;
    let wroteFfi = false;
    if (src) {
      const inline = src.head.match(/:\s*(\{.*\})\s*(?:#.*)?$/)?.[1];
      const fields = inline
        ? Object.entries(parseYamlScalar(inline)).map(([key, value]) =>
          `${' '.repeat(fieldIndent)}${key}: ${JSON.stringify(value)}`)
        : lines.slice(src.start + 1, src.end);
      for (const line of fields) {
        const trimmed = line.trim().replace(/^(['"])([\w]+)\1(?=\s*:)/, '$2');
        if (trimmed === '') continue; // 段内空行不留，避免补齐字段落到空行之后
        const ind = indentOf(line);
        // ★ FFI 分支：主动**删除** package / pluginClass。
        //   这不是"少写"，而是"把历史上错写进去的清掉" —— 旧版生成器会给 FFI 包
        //   写过 pluginClass，升级后必须能自我纠正，否则用户手里的 pubspec 一直是非法形态。
        if (isFfi && (/^package\s*:/.test(trimmed) || /^pluginClass\s*:/.test(trimmed))) {
          continue;
        }
        if (/^package\s*:/.test(trimmed)) {
          body.push(`${' '.repeat(ind)}package: ${packageName}`);
          wrotePackage = true;
          continue;
        }
        if (/^pluginClass\s*:/.test(trimmed)) {
          body.push(`${' '.repeat(ind)}pluginClass: ${pluginClass}`);
          wroteClass = true;
          continue;
        }
        if (/^ffiPlugin\s*:/.test(trimmed)) {
          body.push(`${' '.repeat(ind)}ffiPlugin: true`);
          wroteFfi = true;
          continue;
        }
        body.push(line); // 其余字段（dartPluginClass 等）原样保留
      }
    }
    if (isFfi) {
      // FFI: 只要 ffiPlugin: true。package / pluginClass 一个都不补。
      if (!wroteFfi) body.unshift(`${' '.repeat(fieldIndent)}ffiPlugin: true`);
    } else {
      // ★ 补齐顺序固定为 package 在前、pluginClass 在后，与 Dart 侧模板一致
      if (!wrotePackage) body.unshift(`${' '.repeat(fieldIndent)}package: ${packageName}`);
      if (!wroteClass) body.push(`${' '.repeat(fieldIndent)}pluginClass: ${pluginClass}`);
    }
    return [`${' '.repeat(childIndent)}ohos:`, ...body];
  };

  // ── 4) 重建 platforms 子树 ──
  // ★ ohos 统一放到 platforms 子树的**首位**：位置固定，重复跑不会漂移；
  //   已存在时按原来的相对位置不动，避免无意义 diff。
  const rebuilt = [];
  const dropped = Math.max(0, ohosBlocks.length - 1);
  let ohosEmitted = false;
  if (ohosBlocks.length === 0) {
    rebuilt.push(...renderOhosBlock(null));
    ohosEmitted = true;
  }
  for (const b of blocks) {
    if (b.key === 'ohos') {
      if (ohosEmitted) continue; // 多余的重复键直接丢弃（重复键本身就让 pub get 失败）
      rebuilt.push(...renderOhosBlock(b));
      ohosEmitted = true;
      continue;
    }
    rebuilt.push(...lines.slice(b.start, b.end));
  }
  if (!ohosEmitted) {
    // 兜底：切块没覆盖到（理论上不该发生），也要保证有一条
    rebuilt.unshift(...renderOhosBlock(null));
  }

  const out = [
    ...lines.slice(0, platformsStart + 1),
    ...rebuilt,
    ...lines.slice(platformsEnd),
  ];
  const next = out.join('\n');
  return {
    text: next,
    inserted: true,
    alreadyPresent: next === text,
    replaced: ohosBlocks.length > 0,
    dropped,
  };
}

// ─────────────────────────────────────────────────────────────
// 八、主流程
// ─────────────────────────────────────────────────────────────

/**
 * 绑定层负向单测。
 *
 * 为什么绑定层必须有负向测试：
 *   绑定错**不会报错**。它会生成一段编译通过、类型正确、行为荒谬的代码，
 *   然后在真机上表现为"功能不对"，而这会被归因到"迁移能力不行"。
 *   所以每一条"不许绑"的情形都必须有可执行的断言，不能只写在注释里。
 *
 * 每条用例都是真实踩过的（v1 版本被 case-1 与 case-3 推翻）：
 */
export function runBindSelfTest() {
  const mk = (api, id, meaning) => ({
    api, anchorId: id, level: 'L2', confidence: 'medium', androidMeaning: meaning, targets: [], note: '',
  });
  const bind = (methods, maps) => bindMethodsToMappings(methods.map((x) => ({ channel: 'c', method: x })), maps);

  const cases = [];

  // 用例 1 ★ v1 缺陷复现：干扰方法排在前面，不许抢走真方法的锚
  {
    const r = bind(['doSomethingWeird', 'setTorch'], [mk('CameraManager', 'A-TORCH-SET', 'CameraManager.setTorchMode(boolean)')]);
    cases.push({
      id: 'B1',
      name: '干扰方法不得抢占映射，真方法必须绑上',
      pass: r.find((x) => x.method === 'doSomethingWeird').mapping.level === 'L3'
        && r.find((x) => x.method === 'setTorch').mapping.anchorId === 'A-TORCH-SET',
      got: r.map((x) => `${x.method}:${x.mapping.anchorId ?? 'L3'}`).join(' '),
    });
  }

  // 用例 2 两个方法两条映射，必须各归各位
  {
    const r = bind(['getPlatformVersion', 'setTorch'], [
      mk('Build.VERSION.RELEASE', 'A-OS-VERSION', 'Android 系统版本号'),
      mk('CameraManager', 'A-TORCH-SET', 'CameraManager.setTorchMode'),
    ]);
    cases.push({
      id: 'B2',
      name: '多方法多映射一一对应',
      pass: r.find((x) => x.method === 'getPlatformVersion').mapping.anchorId === 'A-OS-VERSION'
        && r.find((x) => x.method === 'setTorch').mapping.anchorId === 'A-TORCH-SET',
      got: r.map((x) => `${x.method}:${x.mapping.anchorId ?? 'L3'}`).join(' '),
    });
  }

  // 用例 3 ★ v1.1 缺陷复现：单方法单映射也必须过强信号检查
  {
    const r = bind(['foo'], [mk('CameraManager', 'A-TORCH-SET', 'CameraManager.setTorchMode')]);
    cases.push({
      id: 'B3',
      name: '单方法单映射但无词面交集 → 必须 L3（不得因"只有一个"就硬绑）',
      pass: r[0].mapping.level === 'L3',
      got: `${r[0].method}:${r[0].mapping.anchorId ?? 'L3'}`,
    });
  }

  // 用例 4 单方法单映射且真相关 → 绑上
  {
    const r = bind(['vibrate'], [mk('Vibrator.vibrate(', 'A-VIBRATOR', 'Vibrator.vibrate(毫秒)')]);
    cases.push({
      id: 'B4',
      name: '单方法单映射且词根命中 → 绑上',
      pass: r[0].mapping.anchorId === 'A-VIBRATOR',
      got: `${r[0].method}:${r[0].mapping.anchorId ?? 'L3'}`,
    });
  }

  // 用例 5 多于映射的方法数 → 多出来的必须 L3
  {
    const r = bind(['setTorch', 'extraThing'], [mk('CameraManager', 'A-TORCH-SET', 'CameraManager.setTorchMode')]);
    cases.push({
      id: 'B5',
      name: '方法数多于映射数时，多余方法必须 L3 而不是共用同一映射',
      pass: r.filter((x) => x.mapping.level === 'L3').length === 1,
      got: r.map((x) => `${x.method}:${x.mapping.anchorId ?? 'L3'}`).join(' '),
    });
  }

  // 用例 6 全 L3 时生成代码必须带 capability（缺口可统计）
  {
    const r = bind(['foo'], []);
    const ets = renderPlugin({
      pluginClass: 'P', moduleName: 'p', needsAbility: false, packageName: 'p',
      channels: [{ name: 'a/b', kind: 'MethodChannel', methods: ['foo'] }],
      mappings: r.map((b) => ({ ...b.mapping, methodHint: b.method })),
    });
    cases.push({
      id: 'B6',
      name: '无映射时生成可诊断错误且带 capability',
      pass: ets.includes("result.error('UnimplementedError'") && /capability:\s*'foo'/.test(ets),
      got: ets.split('\n').filter((l) => l.includes('UnimplementedError')).length + ' 处',
    });
  }

  // 用例 6b：T3 降级桩必须 catch-all 抛 UnimplementedError（不能 notImplemented）
  {
    const ets = renderPlugin({
      pluginClass: 'T3Plugin', moduleName: 't3', needsAbility: false, packageName: 't3',
      degraded: true,
      channels: [{ name: 't3/channel', kind: 'MethodChannel', methods: [] }],
      mappings: [],
    });
    cases.push({
      id: 'B7',
      name: 'T3 降级桩 catch-all 抛 UnimplementedError + capability，不得 notImplemented',
      pass: ets.includes("result.error('UnimplementedError'")
        && ets.includes('capability')
        && ets.includes('t3/channel')
        && !ets.includes('result.notImplemented()'),
      got: ets.split('\n').filter((l) => l.includes('UnimplementedError') || l.includes('notImplemented')).join(' | '),
    });
  }

  // 用例 6c：T3 闸门——有 T3 包时生成数必须等于 T3 数
  {
    cases.push({
      id: 'B8',
      name: 'T3 闸门：有 T3 但生成不足必须关闭；无 T3 时恒开',
      pass: t3GateOpen(2, 2) === true && t3GateOpen(2, 1) === false && t3GateOpen(0, 0) === true,
      got: `2/2=${t3GateOpen(2, 2)} 2/1=${t3GateOpen(2, 1)} 0/0=${t3GateOpen(0, 0)}`,
    });
  }

  // 用例 6d：联邦 hub 的 T2 动作必须识别为 create-ohos-implementation-package
  {
    cases.push({
      id: 'B9',
      name: '联邦 hub 必须新建 <name>_ohos，不得进入主包 generate-bridge',
      pass: needsOhosImplementationPackage({ actions: [{ op: 'create-ohos-implementation-package' }] }) === true
        && needsOhosImplementationPackage({ actions: [{ op: 'generate-bridge' }] }) === false
        && needsOhosImplementationPackage({}) === false,
      got: 'create-ohos-implementation-package recognized',
    });
  }

  // ── 用例 7–10：patchPubspec 幂等性（★ 真实事故回归）──
  // 事故现场：连跑 5 次后 pubspec 里有 5 个重复 `ohos:` 键，
  //   `flutter pub get` 报 "Duplicate mapping key"，`flutter create` 因此 exit 65。
  //   更糟的是这个错看起来像"用户手改坏了 pubspec"，不像生成器的 bug ——
  //   所以必须有一条断言把它钉死，而不能只在注释里写"现在是幂等的"。
  {
    const base = [
      'name: p',
      'flutter:',
      '  plugin:',
      '    platforms:',
      '      android:',
      '        package: com.example.p',
      '        pluginClass: P',
      '',
    ].join('\n');

    const once = patchPubspec(base, { pluginClass: 'P', packageName: 'com.example.p' });
    const twice = patchPubspec(once.text, { pluginClass: 'P', packageName: 'com.example.p' });
    const thrice = patchPubspec(twice.text, { pluginClass: 'P', packageName: 'com.example.p' });

    const countOhos = (t) => (t.match(/^\s*ohos\s*:/gm) ?? []).length;

    cases.push({
      id: 'B7',
      name: 'patchPubspec 幂等：连跑三次得到同一份文本，且只有一个 ohos 键',
      pass: countOhos(once.text) === 1 && twice.text === once.text && thrice.text === once.text,
      got: `ohos 键=${countOhos(once.text)} 二次一致=${twice.text === once.text} 三次一致=${thrice.text === once.text}`,
    });

    // 用例 8：已存在 ohos 段时，必须原地更新而不是追加（包名/类名变了要能跟上）
    {
      const changed = patchPubspec(once.text, { pluginClass: 'CustomPlugin', packageName: 'com.example.custom' });
      cases.push({
        id: 'B8',
        name: 'patchPubspec 原地更新：包名/类名变更后仍只有一个 ohos 键且字段已刷新',
        pass: countOhos(changed.text) === 1
          && changed.text.includes('package: com.example.custom')
          && changed.text.includes('pluginClass: CustomPlugin'),
        got: `ohos 键=${countOhos(changed.text)} 含新包名=${changed.text.includes('package: com.example.custom')}`,
      });
    }

    // 用例 9：破损输入（已经存在重复键）不得再叠加，至少要能被识别成"已有 ohos"
    {
      const broken = `${base}      ohos:\n        package: a\n        pluginClass: A\n      ohos:\n        package: b\n        pluginClass: B\n`;
      const fixed = patchPubspec(broken, { pluginClass: 'P', packageName: 'com.example.p' });
      cases.push({
        id: 'B9',
        name: 'patchPubspec 不放大破损输入：重复键数量不得增加',
        pass: countOhos(fixed.text) <= countOhos(broken),
        got: `处理前 ${countOhos(broken)} → 处理后 ${countOhos(fixed.text)}`,
      });
    }

    // 用例 10：字段缺失要补齐（原段只有 package 时，pluginClass 必须被补上）
    {
      const onlyPkg = `${base}      ohos:\n        package: com.example.p\n`;
      const filled = patchPubspec(onlyPkg, { pluginClass: 'P', packageName: 'com.example.p' });
      cases.push({
        id: 'B10',
        name: 'patchPubspec 补齐字段：原段缺 pluginClass 时必须补上',
        pass: countOhos(filled.text) === 1 && /pluginClass:\s*P/.test(filled.text),
        got: `ohos 键=${countOhos(filled.text)} 含 pluginClass=${/pluginClass:\s*P/.test(filled.text)}`,
      });
    }

    // ── 用例 11–13：协议感知（★ 本轮新发现的真缺陷）──
    //
    // 事故现场：旧实现**无条件**补 package + pluginClass。
    // 对 FFI 插件会产出 `ffiPlugin: true` 与 `pluginClass: X` 共存的组合，
    // 而官方 pubspec 模板里二者分属 withFfiPluginHook / withPlatformChannelPluginHook
    // 两个互斥的 handlebars 分支 —— 写在一起会让 OhosPlugin.hasMethodChannel()
    // 与 hasFfi() 同时为 true，注册表与原生构建两条路径都跑（行为未定义）。
    // 实跑 `flutter create -t plugin_ffi --platforms ohos` 的产物只有
    // `ohos:\n  ffiPlugin: true`，没有 package、没有 pluginClass。
    const ffiBase = [
      'name: p',
      'flutter:',
      '  plugin:',
      '    platforms:',
      '      android:',
      '        ffiPlugin: true',
      '',
    ].join('\n');

    // 用例 11 ★★ FFI 协议下不得写入 pluginClass
    {
      const r = patchPubspec(ffiBase, { protocol: 'ffi', pluginClass: null, packageName: null });
      const hasClass = /pluginClass\s*:/.test(r.text);
      const hasPkg = /^\s+package\s*:/m.test(r.text);
      const hasFfi = /ffiPlugin\s*:\s*true/.test(r.text);
      cases.push({
        id: 'B11',
        name: 'FFI 协议：pubspec 只写 ffiPlugin，不写 pluginClass/package（负向）',
        pass: hasFfi && !hasClass && !hasPkg,
        got: `ffiPlugin=${hasFfi} pluginClass=${hasClass} package=${hasPkg}`,
      });
    }

    // 用例 12 ★★ 升级自愈：历史上已被旧版写坏的 pubspec，重跑必须把 pluginClass 清掉
    {
      const broken = `${ffiBase}      ohos:\n        package: com.example.p\n        pluginClass: P\n        ffiPlugin: true\n`;
      const r = patchPubspec(broken, { protocol: 'ffi', pluginClass: null, packageName: null });
      cases.push({
        id: 'B12',
        name: 'FFI 协议：已有 pluginClass 残留必须被清除（升级自愈，负向）',
        pass: !/pluginClass\s*:/.test(r.text) && /ffiPlugin\s*:\s*true/.test(r.text),
        got: r.text.split('\n').filter((l) => /ohos|pluginClass|ffiPlugin|package/.test(l)).join(' | '),
      });
    }

    // 用例 13 ★ 反向保护：不能为了 FFI 把通道类协议改坏
    {
      const r = patchPubspec(ffiBase.replace('ffiPlugin: true', 'pluginClass: P'), {
        protocol: 'method-channel', pluginClass: 'P', packageName: 'com.example.p',
      });
      cases.push({
        id: 'B13',
        name: 'MethodChannel 协议仍必须补齐 package + pluginClass（反向保护）',
        pass: /pluginClass:\s*P/.test(r.text) && /package:\s*com\.example\.p/.test(r.text)
          && !/ffiPlugin/.test(r.text),
        got: r.text.split('\n').filter((l) => /ohos|pluginClass|ffiPlugin|package/.test(l)).join(' | '),
      });
    }
  }

  return cases;
}

async function mainFn() {
  const args = parseArgs();
  const triagePath = args.triage ?? args._[0];
  const graphPath = args.graph ?? null;
  // ★ 默认值必须经 defaultApiIndexDir（fileURLToPath）解析 —— 直接取
  //   `new URL(...).pathname` 在含空格/中文的安装路径下会得到 %20 形态（P-68）。
  const apiIndexDir = args['api-index'] ?? defaultApiIndexDir(import.meta.url);
  const outDir = args.out ?? '.flutter-ohos';
  const writeTo = args.write === true || args.write === 'true';
  const selfTest = args['self-test'] === true;

  // ── 自检模式：只验锚表，不碰项目 ──
  if (selfTest) {
    const index = createIndex(apiIndexDir);
    const results = [];
    const bindCases = runBindSelfTest();
    let bad = 0;
    // ★ bindCases 的失败此前**只影响 ok，不进 bad** —— 于是会出现
    //   `ok=false` 但 `failed=0` 的自相矛盾输出（失败被报成"零失败"）。
    //   退出码靠 `bad === 0 && bindCases.every(...)` 兜住了，但 failed 字段
    //   是给人看的，自相矛盾的数字比没有数字更坏。这里统一计入。
    bad += bindCases.filter((c) => !c.pass).length;

    // ── 锚表结构自检（不只查符号是否存在，还要查锚表本身格式是否合法）──
    // ★ 这一组检查来自一次真实踩坑：code 片段首行少写缩进，
    //   导致 renderBody 的"去公共缩进"基准算错，生成物整体错位。
    //   生成出来仍能编译，但一眼就是机器拼的，而且后续手改极易出错。
    for (const a of ANCHORS) {
      if (!a.code) continue;
      const lines = a.code.split('\n').filter((l) => l.trim());
      const indents = lines.map((l) => l.match(/^\s*/)[0].length);
      const min = Math.min(...indents);
      const max = Math.max(...indents);
      const ok = min >= 4;
      if (!ok) bad += 1;
      results.push({
        anchor: a.id,
        target: 'code-indent',
        ok,
        detail: `块内最小缩进=${min}（应 ≥4）。最小缩进是 renderBody 的去缩进基准，小于 4 说明首行漏了缩进`,
        minIndent: min,
        maxIndent: max,
      });
    }

    for (const a of ANCHORS) {
      for (const t of a.targets) {
        const hit = t.via === 'method'
          ? await index.method(t.module, t.owner, t.symbol)
          : await index.find(t.module, t.symbol);
        const ok = !!hit;
        if (!ok) bad += 1;
        results.push({
          anchor: a.id,
          target: `${t.module}${t.owner ? `.${t.owner}` : ''}.${t.symbol}`,
          ok,
          since: hit?.since ?? null,
        });
      }
      for (const chk of a.enumChecks ?? []) {
        const mem = await index.enumMember(chk.module, chk.enum, chk.member);
        const ok = !!mem && mem.value === chk.expectValue;
        if (!ok) bad += 1;
        results.push({
          anchor: a.id,
          target: `${chk.enum}.${chk.member}==${chk.expectValue}`,
          ok,
          actual: mem?.value ?? null,
        });
      }
    }
    // ── A-PREFERENCES：#22 的锚点声明必须与代码依赖一致 ──
    // 负向复现：同一份 A-PREFERENCES 映射若按 needsAbility=false 渲染，
    // 会得到 this.getUiContext() 调用但没有 private getUiContext() 定义。
    // 正向修复：mapCall 必须给出 requiresAbility=true，渲染时补齐定义与 AbilityAware。
    {
      const prefMapping = { ...(await mapCall('getSharedPreferences(', index)), methodHint: 'getValue' };
      const channels = [{ name: 'shared_preferences', kind: 'MethodChannel', methods: ['getValue'] }];
      const broken = renderPlugin({
        pluginClass: 'PreferencesPlugin', moduleName: 'shared_preferences',
        needsAbility: false, packageName: 'com.example.preferences', channels, mappings: [prefMapping],
      });
      const fixed = renderPlugin({
        pluginClass: 'PreferencesPlugin', moduleName: 'shared_preferences',
        needsAbility: prefMapping.requiresAbility === true, packageName: 'com.example.preferences', channels, mappings: [prefMapping],
      });
      const brokenCallWithoutDefinition = broken.includes('this.getUiContext()')
        && !broken.includes('private getUiContext()');
      const ok = prefMapping.requiresAbility === true
        && brokenCallWithoutDefinition
        && fixed.includes('AbilityAware')
        && fixed.includes('private getUiContext()');
      if (!ok) bad += 1;
      results.push({
        anchor: 'A-PREFERENCES',
        target: 'ability-context',
        ok,
        detail: `requiresAbility=${prefMapping.requiresAbility} brokenCallWithoutDefinition=${brokenCallWithoutDefinition}`
          + ` fixedHasDefinition=${fixed.includes('private getUiContext()')}`,
      });
    }
    // ── OAID 锚点（device_identity_plus 实测纠正）──
    {
      const oaid = ANCHORS.find((a) => a.id === 'A-OAID');
      const line = 'val androidId: String? = Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID)';
      const ok = !!oaid
        && oaid.android.test('Settings.Secure.getString')
        && matchSystemApi(line) === 'Settings.Secure.getString'
        && kitAlias('AdsKit', 'identifier.oaid') === 'identifier';
      if (!ok) bad += 1;
      results.push({
        anchor: 'A-OAID',
        target: 'device-identity',
        ok,
        detail: 'Settings.Secure → identifier.oaid.getOAID，Kit 导出名 identifier',
      });
    }

    // ── 产品源码路径过滤（device_identity_plus 实测）──
    {
      const base = '/cache/device_identity_plus-1.1.1';
      const prod = isProductSourcePath(base, base + '/android/src/main/kotlin/com/example/device_identity_plus/DeviceIdentityPlusPlugin.kt');
      const exampleApp = isProductSourcePath(base, base + '/example/android/app/src/main/kotlin/com/example/demo/MainActivity.kt');
      const testSrc = isProductSourcePath(base, base + '/android/src/test/kotlin/com/example/device_identity_plus/DeviceIdentityPlusPluginTest.kt');
      const buildOut = isProductSourcePath(base, base + '/build/tmp/Generated.kt');
      const ok = prod === true && exampleApp === false && testSrc === false && buildOut === false;
      if (!ok) bad += 1;
      results.push({
        anchor: 'SOURCE-PATH',
        target: 'product-source-filter',
        ok,
        detail: `prod=${prod} exampleApp=${exampleApp} test=${testSrc} build=${buildOut}`,
      });
    }

    // ── variants 自检（★ 这一组来自一次真实事故：三个方法拿到同一段代码）──
    // 事故回顾：probe 变体排在第一位，正则带 i 时 `is[A-Z]` 等价于 `is`+任意字母，
    //   "d-isa-ble" 被 probe 抢先命中 → disable_torch 被生成成"探测并返回 boolean"。
    //   编译通过、回归自检也全绿（当时只断言了 enable 与 probe）。
    // 所以这里必须同时断言：**每个意图命中正确变体**、**动作词优先于探测词**、
    //   **认不出的方法名必须显式报错而不是猜**、**变体代码块缩进合法**。
    const variantCases = [];
    {
      const torch = ANCHORS.find((a) => a.id === 'A-TORCH-SET');
      const pick = (m) => resolveAnchorCode({ anchorId: 'A-TORCH-SET' }, m) ?? '';
      const firstMatchIdx = (m) => torch.variants.findIndex((v) => v.match && v.match.test(m));
      // ★ 断言必须只看**可执行代码**：注释里会出现 "绝不要读 call.argument('on')"，
      //   直接测试全文会把提醒语当成违规证据，出现假阳性。
      const codeOnly = (s) => s.split('\n')
        .map((l) => l.replace(/\/\/.*$/, ''))
        .join('\n');
      const probe = pick('torch_available');
      const on = pick('enable_torch');
      const off = pick('disable_torch');

      variantCases.push({
        id: 'V1',
        name: 'torch_available 走探测变体：返回 isTorchSupported()，不碰 setTorchMode',
        pass: /result\.success\(mgr\.isTorchSupported\(\)\)/.test(codeOnly(probe))
          && !/setTorchMode/.test(codeOnly(probe)),
        got: (codeOnly(probe).split('\n').filter((l) => l.trim()).pop() ?? '').trim(),
      });
      variantCases.push({
        id: 'V2',
        name: 'enable_torch 固定 TorchMode.ON，不读 call.argument，且用插件自己的错误码',
        pass: /setTorchMode\(camera\.TorchMode\.ON\)/.test(codeOnly(on))
          && !/call\.argument/.test(codeOnly(on))
          && /enable_torch_not_available/.test(codeOnly(on)),
        got: `含ON=${/TorchMode\.ON/.test(codeOnly(on))} 含argument=${/call\.argument/.test(codeOnly(on))} 含约定码=${/enable_torch_not_available/.test(codeOnly(on))}`,
      });
      variantCases.push({
        id: 'V3',
        name: 'disable_torch 固定 TorchMode.OFF，不读 call.argument，且用插件自己的错误码',
        pass: /setTorchMode\(camera\.TorchMode\.OFF\)/.test(codeOnly(off))
          && !/call\.argument/.test(codeOnly(off))
          && /disable_torch_not_available/.test(codeOnly(off)),
        got: `含OFF=${/TorchMode\.OFF/.test(codeOnly(off))} 含argument=${/call\.argument/.test(codeOnly(off))} 含约定码=${/disable_torch_not_available/.test(codeOnly(off))}`,
      });
      variantCases.push({
        id: 'V4',
        name: '反证：disable_torch 的首个命中变体必须是 OFF 变体（探测词不得抢动作词）',
        pass: firstMatchIdx('disable_torch') >= 0
          && /TorchMode\.OFF/.test(torch.variants[firstMatchIdx('disable_torch')]?.code ?? ''),
        got: `首个命中变体序号=${firstMatchIdx('disable_torch')}（OFF 变体应为该序号）`,
      });
      variantCases.push({
        id: 'V5',
        name: '未知方法名不得猜语义：兜底 code 显式报错，且不含 call.argument',
        pass: /TORCH_INTENT_UNKNOWN/.test(torch.code) && !/call\.argument/.test(torch.code),
        got: (torch.code.split('\n').find((l) => l.includes('result.error')) ?? '').trim(),
      });
      const badIndent = torch.variants.filter((v) => {
        const ls = v.code.split('\n').filter((l) => l.trim());
        return Math.min(...ls.map((l) => l.match(/^\s*/)[0].length)) < 4;
      });
      variantCases.push({
        id: 'V6',
        name: '变体代码块首行缩进 ≥4（renderBody 去缩进基准正确）',
        pass: badIndent.length === 0,
        got: `违规变体数=${badIndent.length}/${torch.variants.length}`,
      });
      // ★ 回归守卫：hvigor 会为可能抛异常的 ArkTS 调用告警，
      //   而 onMethodCall 里未捕获的异常不会变成 PlatformException，只会变成 JS 崩溃。
      //   所以每个变体都必须自带宽 try/catch，且 catch 里必须 result.error。
      const noGuard = torch.variants.filter((v) => {
        const c = codeOnly(v.code);
        return !/try\s*\{/.test(c) || !/catch\s*\(/.test(c) || !/result\.error\(/.test(c);
      });
      variantCases.push({
        id: 'V7',
        name: '每个变体自带 try/catch 且 catch 内 result.error（防 JS 层崩溃而非 PlatformException）',
        pass: noGuard.length === 0,
        got: `缺 try/catch 的变体数=${noGuard.length}/${torch.variants.length}`,
      });
      // ★★ 真机实测出来的最隐蔽一条：
      //   探测分支原写 `result.error('TORCH_UNSUPPORTED', ...)`，
      //   而插件 Dart 侧把 PlatformException 一律转成异常、文档却承诺"返回 false"。
      //   结果：无闪光灯的模拟器上 isTorchAvailable() 抛异常而不是返回 false，
      //   调用方必须 try/catch 才能问"有没有闪光灯" —— 契约被破坏了。
      //   断言：探测变体必须出现 success(false)、且不能出现 *_not_available 错误码。
      variantCases.push({
        id: 'V8',
        name: '探测分支"不支持"必须 success(false)（不能 result.error —— 契约承诺返回 bool）',
        pass: /result\.success\(false\)/.test(codeOnly(probe))
          && !/not_available/.test(codeOnly(probe)),
        got: `含success(false)=${/result\.success\(false\)/.test(codeOnly(probe))} 含not_available=${/not_available/.test(codeOnly(probe))}`,
      });
    }
    bad += variantCases.filter((c) => !c.pass).length;

    // ── 码表抽取自检（★ 防止"桥接编造 Dart 认不出的错误码"）──
    // 背景：torch_light.dart 用 switch(e.code) 把 'enable_torch_not_available'
    //   映射成 EnableTorchNotAvailableException。桥接侧若为"命名统一"改成
    //   'ENABLE_TORCH_NOT_SUPPORTED'，Dart 落到 default，精确异常退化成通用异常，
    //   而编译、运行、甚至手测都不报错 —— 只有码表比对能拦住。
    const codeCases = [];
    {
      const sample = [
        "static const _errorEnableTorchNotAvailable = 'enable_torch_not_available';",
        "static const _errorDisableTorchNotAvailable = 'disable_torch_not_available';",
        "throw UnsupportedError('getLibraryPath is not supported on OHOS');",
        "result.error('NO_ABILITY_CONTEXT', 'x', null);",
        "result.error('ENABLE_TORCH_NOT_SUPPORTED', 'x', null);",
      ].join('\n');
      const got = extractNotSupportedCodes(sample);
      codeCases.push({
        id: 'C1',
        name: '能从 Dart 源码抓到 not_available 字面量',
        pass: got.includes('enable_torch_not_available') && got.includes('disable_torch_not_available'),
        got: got.join(','),
      });
      codeCases.push({
        id: 'C2',
        name: '不把整句人话当错误码（UnsupportedError 的描述文本含空格）',
        pass: !got.some((c) => /\s/.test(c)),
        got: got.join(','),
      });
      codeCases.push({
        id: 'C3',
        name: '非能力缺失类错误码（NO_ABILITY_CONTEXT）不入选',
        pass: !got.includes('NO_ABILITY_CONTEXT'),
        got: got.join(','),
      });
      codeCases.push({
        id: 'C4',
        name: '本身就是 NOT_SUPPORTED 命名的码也能被抓到（用于识别编造码）',
        pass: got.includes('ENABLE_TORCH_NOT_SUPPORTED'),
        got: got.join(','),
      });
    }
    bad += codeCases.filter((c) => !c.pass).length;

    // ── 通道提取自检（D 组）：extractDartSurface 的正面能力 ──
    //
    // ★ 为什么要单独成组：extractDartSurface 是整条链的**入口**，
    //   它少提一条通道的后果是"生成物少一条、Dart 侧 send 出去无人接听、
    //   Future 永远 pending、零报错"。而它此前**一条直接断言都没有** ——
    //   只有 PG23–PG27 在测 suffix 字段的透传，没测"到底提出了几条"。
    //   历史缺陷 P-54（4 方法只提 1 条）就是从这个缺口漏过去的。
    const surfaceCases = [];
    {
      // ① Pigeon 真实形态：4 个方法各写一次**同名**局部变量
      //   这是 P-54 的原始现场。旧实现用 Map<变量名,字面量>，4 次赋值
      //   互相覆盖只剩 1 条；只有"直接收 dev.flutter.pigeon 字面量"才对。
      const pigeonSrc = `
final pigeonVar_channelName =
    'dev.flutter.pigeon.image_picker_android.ImagePickerApi.pickImages$pigeonVar_messageChannelSuffix';
final pigeonVar_channel = BasicMessageChannel<Object?>(
  pigeonVar_channelName,
  pigeonChannelCodec,
  binaryMessenger: pigeonVar_binaryMessenger,
);
final pigeonVar_channelName =
    'dev.flutter.pigeon.image_picker_android.ImagePickerApi.pickVideos$pigeonVar_messageChannelSuffix';
final pigeonVar_channel = BasicMessageChannel<Object?>(
  pigeonVar_channelName,
  pigeonChannelCodec,
  binaryMessenger: pigeonVar_binaryMessenger,
);
final pigeonVar_channelName =
    'dev.flutter.pigeon.image_picker_android.ImagePickerApi.retrieveLostResults$pigeonVar_messageChannelSuffix';
final pigeonVar_channel = BasicMessageChannel<Object?>(
  pigeonVar_channelName,
  pigeonChannelCodec,
  binaryMessenger: pigeonVar_binaryMessenger,
);
final pigeonVar_channelName =
    'dev.flutter.pigeon.image_picker_android.ImagePickerApi.getImageFromSource$pigeonVar_messageChannelSuffix';
final pigeonVar_channel = BasicMessageChannel<Object?>(
  pigeonVar_channelName,
  pigeonChannelCodec,
  binaryMessenger: pigeonVar_binaryMessenger,
);
`;
      const pg = extractDartSurface(pigeonSrc);
      surfaceCases.push({
        id: 'D1',
        name: 'Pigeon 4 个方法各用同名局部变量 → 必须提出 4 条通道（P-54 回归锁）',
        pass: pg.chans.length === 4,
        got: `chans=${pg.chans.length}`,
      });
      const wantNames = ['pickImages', 'pickVideos', 'retrieveLostResults', 'getImageFromSource'];
      const gotNames = pg.chans.map((c) => String(c.name).split('.').pop()).sort();
      surfaceCases.push({
        id: 'D2',
        name: '4 条通道的方法名逐个正确（不是重复同一个）',
        pass: JSON.stringify(gotNames) === JSON.stringify([...wantNames].sort()),
        got: gotNames.join(','),
      });
      surfaceCases.push({
        id: 'D3',
        name: '4 条通道都记住了 suffix 事实（切名字 ≠ 记住它带插值）',
        pass: pg.chans.length > 0 && pg.chans.every((c) => c.dartInterpolatedSuffix === '$pigeonVar_messageChannelSuffix'),
        got: pg.chans.map((c) => c.dartInterpolatedSuffix ?? 'null').join('|'),
      });
      surfaceCases.push({
        id: 'D4',
        name: '通道名已切成裸名（不含 `$`，否则与宿主注册名对不上）',
        pass: pg.chans.every((c) => !String(c.name).includes('$')),
        got: pg.chans.map((c) => c.name).join(','),
      });

      // ② 常量间接（torch_light 1.1.0 真实形态）
      const constSrc = [
        "static const _channelName = 'com.svprdga.torchlight/main';",
        'static const MethodChannel _channel = MethodChannel(_channelName);',
        "static const _nativeEventEnableTorch = 'enableTorch';",
        '_channel.invokeMethod(_nativeEventEnableTorch);',
      ].join('\n');
      const cs = extractDartSurface(constSrc);
      surfaceCases.push({
        id: 'D5',
        name: '通道名与方法名都在常量里 → 通道 1 条、方法 enableTorch',
        pass: cs.chans.length === 1 && [...(cs.methods.get('com.svprdga.torchlight/main') ?? [])].join(',') === 'enableTorch',
        got: `chans=${cs.chans.length} methods=${[...cs.methods].map(([k, v]) => `${k}->${[...v]}`).join(';')}`,
      });

      // ③ 变量 → 变量 的间接（`final b = a;`，真值在 a）
      //   ★ 这条曾经**只写在注释里、代码没实现**（与 P-52 同类）：
      //     旧 resolveConst 只查 strConsts，别名链一步都走不了 → chans=[]。
      const aliasSrc = [
        "final a = 'pkg/vv';",
        'final b = a;',
        'final ch = MethodChannel(b);',
        "ch.invokeMethod('ping');",
      ].join('\n');
      const as = extractDartSurface(aliasSrc);
      surfaceCases.push({
        id: 'D6',
        name: '变量→变量间接也要解析到（注释声称的第三步，之前没实现）',
        pass: as.chans.length === 1 && as.chans[0].name === 'pkg/vv',
        got: `chans=${JSON.stringify(as.chans.map((c) => c.name))}`,
      });
      surfaceCases.push({
        id: 'D7',
        name: '别名链解析出通道后，方法名也要挂到该通道上',
        pass: [...(as.methods.get('pkg/vv') ?? [])].includes('ping'),
        got: `methods=${[...as.methods].map(([k, v]) => `${k}->${[...v]}`).join(';')}`,
      });

      // ④ 别名成环不许挂死（`final a=b; final b=a;`）
      const cycleSrc = [
        'final a = b;',
        'final b = a;',
        'final ch = MethodChannel(a);',
      ].join('\n');
      const cys = extractDartSurface(cycleSrc);
      surfaceCases.push({
        id: 'D8',
        name: '别名成环时返回空而不是死循环（有深度上限）',
        pass: cys.chans.length === 0,
        got: `chans=${cys.chans.length}`,
      });

      // ⑤ 去重：同一通道被多条规则命中只能留一条
      const dupSrc = [
        "final chName = 'dup/chan';",
        'final MethodChannel ch = MethodChannel(chName);',
        "ch.invokeMethod('x');",
        "MethodChannel('dup/chan').invokeMethod('y');",
      ].join('\n');
      const ds = extractDartSurface(dupSrc);
      surfaceCases.push({
        id: 'D9',
        name: '同一通道被字面量/标识符多条规则命中 → 去重后只 1 条',
        pass: ds.chans.length === 1,
        got: `chans=${ds.chans.length} ${JSON.stringify(ds.chans.map((c) => c.name))}`,
      });
      // ★ 去重后方法不能丢：两条规则各抓到一个方法，合并后应有两个
      surfaceCases.push({
        id: 'D10',
        name: '去重只合并通道，不吞方法（x 与 y 都要在）',
        pass: [...(ds.methods.get('dup/chan') ?? [])].sort().join(',') === 'x,y',
        got: `methods=${[...(ds.methods.get('dup/chan') ?? [])].sort().join(',')}`,
      });

      // ⑥ 负向：非通道构造不许被误抓（防"什么都当通道"）
      const negSrc = [
        "final s = String('not/a/channel');",
        "final x = SomeOther('also/not');",
      ].join('\n');
      const ns = extractDartSurface(negSrc);
      surfaceCases.push({
        id: 'D11',
        name: 'String()/任意构造不被误当通道（负向）',
        pass: ns.chans.length === 0,
        got: `chans=${ns.chans.length}`,
      });

      // ⑥b 类限定常量（volume_controller 3.7.1 真实形态）
      //   ★ 现场：class ChannelName { static const String methodChannel = '…'; }
      //         const MethodChannel(ChannelName.methodChannel)
      //   旧实现只认裸标识符 → 0 通道 → protocol=none → 不生成桥接。
      const qualifiedSrc = [
        'class ChannelName {',
        "  static const String methodChannel = 'com.kurenai7968.volume_controller.method';",
        "  static const String eventChannel = 'com.kurenai7968.volume_controller.volume_listener_event';",
        '}',
        'final MethodChannel _methodChannel = const MethodChannel(',
        '  ChannelName.methodChannel,',
        ');',
        'final EventChannel _eventChannel = const EventChannel(',
        '  ChannelName.eventChannel,',
        ');',
        "_methodChannel.invokeMethod('getVolume');",
      ].join('\n');
      const qs = extractDartSurface(qualifiedSrc);
      surfaceCases.push({
        id: 'D21',
        name: '类限定常量 ChannelName.methodChannel → 2 条通道都要提出（volume_controller 回归锁）',
        pass: qs.chans.length === 2
          && qs.chans.some((c) => c.name === 'com.kurenai7968.volume_controller.method')
          && qs.chans.some((c) => c.name === 'com.kurenai7968.volume_controller.volume_listener_event'),
        got: `chans=${qs.chans.length} ${JSON.stringify(qs.chans.map((c) => c.name))}`,
      });
      surfaceCases.push({
        id: 'D22',
        name: '类限定常量解析后方法名挂到正确通道',
        pass: [...(qs.methods.get('com.kurenai7968.volume_controller.method') ?? [])].includes('getVolume'),
        got: `methods=${[...qs.methods].map(([k, v]) => `${k}->${[...v]}`).join(';')}`,
      });
      {
        const unknownSrc = [
          'final MethodChannel c = const MethodChannel(Missing.name);',
        ].join('\n');
        const us = extractDartSurface(unknownSrc);
        surfaceCases.push({
          id: 'D23',
          name: '负向：无法解析的类限定标识符不得猜成通道',
          pass: us.chans.length === 0,
          got: `chans=${us.chans.length}`,
        });
      }

      // ⑥c 跨文件常量（volume_controller：constants.dart 声明 / volume_controller.dart 构造）
      {
        const defsSrc = [
          'class ChannelName {',
          "  static const String methodChannel = 'com.kurenai7968.volume_controller.method';",
          '}',
        ].join('\n');
        const useSrc = [
          'final MethodChannel _methodChannel = const MethodChannel(',
          '  ChannelName.methodChannel,',
          ');',
          "_methodChannel.invokeMethod('getVolume');",
        ].join('\n');
        const g = collectGlobalConsts([defsSrc, useSrc]);
        const cross = extractDartSurface(useSrc, g);
        surfaceCases.push({
          id: 'D24',
          name: '跨文件常量：constants.dart 定义 + 另一个文件构造 → 必须提出通道',
          pass: cross.chans.length === 1 && cross.chans[0].name === 'com.kurenai7968.volume_controller.method',
          got: `chans=${JSON.stringify(cross.chans.map((c) => c.name))}`,
        });
        const conflicting = collectGlobalConsts([
          "const String sameName = 'pkg/a';",
          "const String sameName = 'pkg/b';",
        ]);
        surfaceCases.push({
          id: 'D25',
          name: '负向：全包同名常量取值冲突时不得任选一个（必须解析失败）',
          pass: conflicting.has('sameName') === false,
          got: `hasSameName=${conflicting.has('sameName')}`,
        });
      }

      // ⑥d 方法名也是类限定常量（volume_controller: MethodName.getVolume）
      {
        const methodConstSrc = [
          'class MethodName {',
          "  static const String getVolume = 'getVolume';",
          '}',
          'class ChannelName {',
          "  static const String methodChannel = 'com.kurenai7968.volume_controller.method';",
          '}',
          'final MethodChannel _methodChannel = const MethodChannel(ChannelName.methodChannel);',
          'Future<double> getVolume() async {',
          '  return await _methodChannel',
          '      .invokeMethod<double>(MethodName.getVolume)',
          '      .then<double>((double? value) => value ?? 0);',
          '}',
        ].join('\n');
        const mc = extractDartSurface(methodConstSrc);
        surfaceCases.push({
          id: 'D26',
          name: '方法名用类限定常量 MethodName.getVolume → 必须挂到通道上（volume_controller 回归锁）',
          pass: [...(mc.methods.get('com.kurenai7968.volume_controller.method') ?? [])].includes('getVolume'),
          got: `methods=${[...mc.methods].map(([k, v]) => `${k}->${[...v]}`).join(';')}`,
        });
      }

      // ⑦ Pigeon 的**方法**提取：靠 `.send()`，不是 `.invokeMethod()`
      //
      //   ★★ 这组是 P-61 的回归锁。Pigeon 产物里根本没有 invokeMethod，
      //   所有方法提取规则对 Pigeon 恒为 0；而"通道提出来了、方法 0 条"
      //   正好会被 C10/P19 当成"没东西可校验"而放行。
      //   更阴的是：4 个方法复用同名变量 `pigeonVar_channel`，
      //   任何"变量名 → 通道"的 Map 配对都会退化成 1 条（P-54 在方法层重演）。
      const pigeonSendSrc = `
class FileSelectorApi {
  Future<List<String>> openFile(FileSelectorConfig config) async {
    final pigeonVar_channelName =
        'dev.flutter.pigeon.file_selector_ios.FileSelectorApi.openFile$pigeonVar_messageChannelSuffix';
    final pigeonVar_channel = BasicMessageChannel<Object?>(
      pigeonVar_channelName, pigeonChannelCodec, binaryMessenger: pigeonVar_binaryMessenger);
    final Future<Object?> pigeonVar_sendFuture = pigeonVar_channel.send(<Object?>[config]);
    return <String>[];
  }

  Future<void> pickImages() async {
    final pigeonVar_channelName =
        'dev.flutter.pigeon.file_selector_ios.FileSelectorApi.pickImages$pigeonVar_messageChannelSuffix';
    final pigeonVar_channel = BasicMessageChannel<Object?>(
      pigeonVar_channelName, pigeonChannelCodec, binaryMessenger: pigeonVar_binaryMessenger);
    final Future<Object?> pigeonVar_sendFuture = pigeonVar_channel.send(null);
  }

  Future<void> pickVideos() async {
    final pigeonVar_channelName =
        'dev.flutter.pigeon.file_selector_ios.FileSelectorApi.pickVideos$pigeonVar_messageChannelSuffix';
    final pigeonVar_channel = BasicMessageChannel<Object?>(
      pigeonVar_channelName, pigeonChannelCodec, binaryMessenger: pigeonVar_binaryMessenger);
    final Future<Object?> pigeonVar_sendFuture = pigeonVar_channel.send(null);
  }
}
`;
      const ps = extractDartSurface(pigeonSendSrc);
      const psMethods = [...ps.methods.values()].reduce((a, s) => a + s.size, 0);
      surfaceCases.push({
        id: 'D12',
        name: 'Pigeon 用 .send()（无 invokeMethod）也必须提出方法（P-61 回归锁）',
        pass: ps.chans.length === 3 && psMethods === 3,
        got: `chans=${ps.chans.length} methods=${psMethods}`,
      });
      surfaceCases.push({
        id: 'D13',
        name: '复用同名变量时，每个方法各归各的通道（不能全挤到一条）',
        // ★ 必须显式要求 size===3：`[...].every(...)` 在**空数组**上恒为真，
        //   变异测试时 D12 判红而 D13 照绿 —— 那就是一条恒真断言。
        //   凡是 `every()` 形式的断言，前面都要有一个"集合非空"的硬条件。
        pass: ps.chans.length === 3
          && ps.methods.size === 3
          && [...ps.methods].every(([k, v]) => [...v].length === 1 && k.split('.').pop() === [...v][0]),
        got: `methodsMap=${ps.methods.size} ` + [...ps.methods].map(([k, v]) => `${k.split('.').pop()}->${[...v]}`).join(' '),
      });
      // ⑧ 只有被 .send() 真正用到的通道才算有方法（声明了没用的不算）
      const unusedSrc = `
final pigeonVar_channelName = 'dev.flutter.pigeon.x.Api.neverSent$s';
final pigeonVar_channel = BasicMessageChannel<Object?>(pigeonVar_channelName, codec);
`;
      const us = extractDartSurface(unusedSrc);
      surfaceCases.push({
        id: 'D14',
        name: '声明了但从未 .send() 的 Pigeon 通道不产生方法（负向）',
        pass: us.chans.length === 1 && [...us.methods.values()].reduce((a, s) => a + s.size, 0) === 0,
        got: `chans=${us.chans.length} methods=${[...us.methods.values()].reduce((a, s) => a + s.size, 0)}`,
      });
      // ⑨ 非 Pigeon 的 BasicMessageChannel.send() 不该被当成 Pigeon 方法
      const plainSendSrc = `
final ch = BasicMessageChannel('my/plain/chan', codec);
ch.send(<Object?>[1]);
`;
      const pls = extractDartSurface(plainSendSrc);
      surfaceCases.push({
        id: 'D15',
        name: '非 pigeon 前缀通道的 .send() 不硬造方法（负向）',
        pass: [...pls.methods.values()].reduce((a, s) => a + s.size, 0) === 0,
        got: `methods=${[...pls.methods.values()].reduce((a, s) => a + s.size, 0)}`,
      });

      // ⑩ OptionalMethodChannel + 跨行构造（P-67，被 dynamic_color 1.8.1 打出来）
      //
      //   ★ 这段是**逐字**取自 pub-cache/dynamic_color-1.8.1/lib/src/dynamic_color_plugin.dart:8-9，
      //     不是编出来的"典型形态"。原来正则的类名清单是
      //     `(MethodChannel|EventChannel|BasicMessageChannel)`，而 `\b` 在
      //     `OptionalMethodChannel` 里**不成立**（`MethodChannel` 前面紧邻字母 `l`），
      //     于是 chans=[] → methods=[] → 通道 0 条、方法 0 条。
      //     真实后果链见 normalizeChanKind 的注释（protocol=NONE → T3 → Gate3 的 C3/C5 红）。
      //
      //   ★ 通道名与 `(` 之间隔着换行，这同时也在验证 `\(\s*` 里的 `\s` 真的吃换行 ——
      //     这条如果不成立，"跨行"这半个根因就没被覆盖。
      const optionalSrc = `
class DynamicColorPlugin {
  static const channel = OptionalMethodChannel(
    'io.material.plugins/dynamic_color',
  );
  static const methodName = 'getCorePalette';
  static Future<Object?> getCorePalette() async {
    return channel.invokeMethod(methodName);
  }
}
`;
      const ops = extractDartSurface(optionalSrc);
      surfaceCases.push({
        id: 'D16',
        name: 'OptionalMethodChannel（跨行构造）也要提取到通道（P-67 回归锁）',
        pass: ops.chans.length === 1 && ops.chans[0].name === 'io.material.plugins/dynamic_color',
        got: `chans=${JSON.stringify(ops.chans.map((c) => c.name))}`,
      });
      // ★ kind 必须是归一化后的三值之一，不能是 'OptionalMethodChannel'。
      //   这条单独一条，是因为它防的是**下游 5 处精确相等判断**里的静默丢弃
      //   （尤其 gen_bridge:2671 `kind === 'MethodChannel'` → methodChannels 变空
      //    → detectProtocol 判回 NONE）。D16 绿而这条红是完全可能的：
      //   名字提对了、kind 带着 Optional 前缀 → 通道在 chans 里，但进不了 methodChannels。
      surfaceCases.push({
        id: 'D17',
        name: 'Optional 通道的 kind 已归一化为 MethodChannel（否则下游 5 处会静默丢弃）',
        pass: ops.chans.length === 1 && ops.chans[0].kind === 'MethodChannel',
        got: `kind=${JSON.stringify(ops.chans.map((c) => c.kind))}`,
      });
      // ★ 归一化不许把"它原本是 Optional"这个事实一起丢掉。
      //   同 dartInterpolatedSuffix 的教训：切对名字 ≠ 记住它带插值。
      //   这里要求 chanClass 保留原类名，D17 绿而这条红 = 归一化把事实压平了。
      surfaceCases.push({
        id: 'D18',
        name: '归一化后仍保留原始类名 chanClass（Optional 的"缺失不炸"语义不能丢）',
        pass: ops.chans.length === 1 && ops.chans[0].chanClass === 'OptionalMethodChannel',
        got: `chanClass=${JSON.stringify(ops.chans.map((c) => c.chanClass ?? null))}`,
      });
      // ★ 方法名在常量里（`invokeMethod(methodName)`）—— Optional 形态常与常量同用。
      //   上面 D16 通道对了但方法可能是 0 条：通道与方法走的是**两条不同的规则**
      //   （通道靠 chRe，方法靠 varToChan + callIdentRe），必须分别锁。
      surfaceCases.push({
        id: 'D19',
        name: 'Optional 通道上的方法也要挂上（通道名/方法名都在常量里）',
        pass: [...(ops.methods.get('io.material.plugins/dynamic_color') ?? [])].includes('getCorePalette'),
        got: `methods=${[...(ops.methods.get('io.material.plugins/dynamic_color') ?? [])]}`,
      });
      // ★★ 负向：`OptionalEventChannel` **不是** Flutter SDK 里的类（本机 SDK 实测：
      //   `^class Optional` 只有 OptionalMethodChannel 一条）。既然不存在，
      //   就不该被特殊对待 —— 但也**不许**被误抓成 EventChannel 而静默进产物。
      //   这条锁的是"别为了将来可能存在的类把正则写宽"：
      //   真要有 OptionalEventChannel，先得有人把 SDK 里那一行贴进来再改。
      const negOptionalSrc = "final ch = OptionalEventChannel('x/y');";
      const nos = extractDartSurface(negOptionalSrc);
      surfaceCases.push({
        id: 'D20',
        name: 'SDK 里不存在的 OptionalEventChannel 不被臆造识别（负向，防正则写宽）',
        pass: nos.chans.length === 0,
        got: `chans=${JSON.stringify(nos.chans.map((c) => c.name))}`,
      });
    }
    bad += surfaceCases.filter((c) => !c.pass).length;

    // ── 运行期适用性判定（D27–D29）：platform-exclusive 豁免的正负向锁 ──
    //
    // ★ flutter_plugin_android_lifecycle 是真实触发：只声明 android、没有 lib/，
    //   旧逻辑把它当成"必须生成降级桩却提不到通道"而关闭 Gate。这里把豁免条件
    //   钉成可执行断言，防止日后为了"让 Gate 变绿"把豁免范围偷偷放大。
    const runtimeCases = [];
    {
      const androidOnly = { android: { package: 'io.flutter.plugins.x', pluginClass: 'XPlugin' } };
      const pos = classifyRuntimeApplicability({
        pluginPlatforms: androidOnly, hasDartLib: false, channelCount: 0,
      });
      runtimeCases.push({
        id: 'D27',
        name: '仅 android + 无 lib/ + 无通道 → 判为 platform-exclusive 豁免（lifecycle 回归锁）',
        pass: pos.exempt === true && pos.runtimeApplicability === 'platform-exclusive'
          && pos.evidence.androidOnly === true && pos.evidence.channelCount === 0,
        got: `exempt=${pos.exempt} app=${pos.runtimeApplicability}`,
      });
      const negChannel = classifyRuntimeApplicability({
        pluginPlatforms: androidOnly, hasDartLib: false, channelCount: 1,
      });
      runtimeCases.push({
        id: 'D28',
        name: '负向：仅 android 但有 Dart 通道 → 绝不豁免（调用会静默 pending）',
        pass: negChannel.exempt === false && negChannel.runtimeApplicability === 'applicable',
        got: `exempt=${negChannel.exempt}`,
      });
      const negLib = classifyRuntimeApplicability({
        pluginPlatforms: androidOnly, hasDartLib: true, channelCount: 0,
      });
      runtimeCases.push({
        id: 'D29',
        name: '负向：仅 android 但有 lib/ Dart 入口 → 不豁免（保守，可能有条件导入或动态通道）',
        pass: negLib.exempt === false,
        got: `exempt=${negLib.exempt}`,
      });
    }
    bad += runtimeCases.filter((c) => !c.pass).length;

    // ── GATE：Gate3 kind 分流 / 门禁注入 / C11 / #28 同名通道回归锁 ──
    //
    // ★ #24：BasicMessageChannel 曾被 `kind !== 'EventChannel'` 归入方法通道，
    //   产物是 MethodChannel + setMethodCallHandler，Dart send 永久 pending。
    // ★ #25：BusinessError 只 import 不落盘的映射 → 未使用 import。
    // ★ #26：C9 之前只在 macOS 找 parser，Windows 恒 skip。
    // ★ #28：Map 以通道名做键，同名 Method/Event 后者整条丢失。
    const gateCases = [];
    {
      const stubSyntax = () => ({ ok: true, skipped: false, statements: 1, count: 0, errors: [] });
      const failSyntax = () => ({ ok: false, skipped: false, statements: 0, count: 1, errors: [{ line: 3, message: 'stub parse error' }] });
      const mkL3 = (method) => ({ methodHint: method, method, level: 'L3', confidence: 'none', code: null, targets: [] });
      const mkGate = ({ channels, mappings = [], pluginEts = null, syntaxChecker = stubSyntax }) => {
        const ets = pluginEts ?? renderPlugin({
          pluginClass: 'GatePlugin', moduleName: 'gate', needsAbility: false,
          packageName: 'gate', channels, mappings,
        });
        const gate = checkGate3({
          generated: { pluginEts: ets }, pluginClass: 'GatePlugin', mappings,
          surface: { channels }, syntaxChecker,
        });
        return { ets, gate };
      };

      // G1 MethodChannel 正例：C3/C4/C5/C10/C11 必须全绿
      {
        const ch = { name: 'gate/method', kind: 'MethodChannel', methods: ['bar'] };
        const { ets, gate } = mkGate({ channels: [ch], mappings: [mkL3('bar')] });
        gateCases.push({
          id: 'G1',
          name: 'MethodChannel 正例：C3/C4/C5/C10/C11 全绿',
          pass: gate.open && ['C3', 'C4', 'C5', 'C10', 'C11'].every((id) => gate.checks.find((c) => c.id === id)?.pass),
          got: `open=${gate.open} failures=${gate.failures.join(',') || 'none'} etsMethod=${ets.includes('new MethodChannel(')}`,
        });
      }

      // G2 BasicMessageChannel-only：#24 核心正例
      {
        const ch = { name: 'gate/basic', kind: 'BasicMessageChannel', methods: [] };
        const { ets, gate } = mkGate({ channels: [ch] });
        gateCases.push({
          id: 'G2',
          name: 'BasicMessageChannel-only：生成 BasicMessageChannel + StandardMessageCodec + setMessageHandler，且 C3/C4/C5/C10/C11 不误红',
          pass: gate.open
            && /new BasicMessageChannel<Any>\(/.test(ets)
            && ets.includes("'gate/basic'")
            && ets.includes('StandardMessageCodec.INSTANCE')
            && ets.includes('.setMessageHandler(new BasicBridgeHandler(')
            && ets.includes('.setMessageHandler(null)')
            && !ets.includes('new MethodChannel(')
            && !ets.includes('setMethodCallHandler'),
          got: `open=${gate.open} failures=${gate.failures.join(',') || 'none'}`,
        });
      }

      // G3 EventChannel-only：C3/C4/C5/C10 不适用，C11 仍需 Event 构造
      {
        const ch = { name: 'gate/event', kind: 'EventChannel', methods: [] };
        const { ets, gate } = mkGate({ channels: [ch] });
        gateCases.push({
          id: 'G3',
          name: 'EventChannel-only：生成 EventChannel + StreamHandler，且 C3/C4/C5/C10 不误红',
          pass: gate.open
            && ets.includes('new EventChannel(')
            && ets.includes('.setStreamHandler(this)')
            && ets.includes('.setStreamHandler(null)')
            && ets.includes('implements FlutterPlugin, StreamHandler')
            && !ets.includes('new MethodChannel('),
          got: `open=${gate.open} failures=${gate.failures.join(',') || 'none'}`,
        });
      }

      // G4 负向：扫描为 Basic，产物却是 Method → C11 必须红
      {
        const ch = { name: 'gate/basic', kind: 'BasicMessageChannel', methods: [] };
        const good = renderPlugin({
          pluginClass: 'GatePlugin', moduleName: 'gate', needsAbility: false,
          packageName: 'gate', channels: [ch], mappings: [],
        });
        const wrong = good.replace(/new BasicMessageChannel<Any>\(/, 'new MethodChannel(');
        const { gate } = mkGate({ channels: [ch], pluginEts: wrong });
        gateCases.push({
          id: 'G4',
          name: '反证：BasicMessageChannel 被生成成 MethodChannel 时 C11 必须判红',
          pass: gate.open === false && gate.failures.includes('C11'),
          got: `open=${gate.open} failures=${gate.failures.join(',') || 'none'}`,
        });
      }

      // G5 负向：扫描到的通道没有出现在产物里 → C11 必须红
      {
        const ch = { name: 'gate/event', kind: 'EventChannel', methods: [] };
        const good = renderPlugin({
          pluginClass: 'GatePlugin', moduleName: 'gate', needsAbility: false,
          packageName: 'gate', channels: [ch], mappings: [],
        });
        const missing = good.replace(/new EventChannel\([\s\S]*?\);/, '');
        const { gate } = mkGate({ channels: [ch], pluginEts: missing });
        gateCases.push({
          id: 'G5',
          name: '反证：产物缺少扫描到的 EventChannel 构造时 C11 必须判红',
          pass: gate.open === false && gate.failures.includes('C11'),
          got: `open=${gate.open} failures=${gate.failures.join(',') || 'none'}`,
        });
      }

      // G6 C9 可注入：stub parser 判红即可让 C9 红，不依赖本机 TypeScript
      {
        const ch = { name: 'gate/method', kind: 'MethodChannel', methods: ['bar'] };
        const { gate } = mkGate({ channels: [ch], mappings: [mkL3('bar')], syntaxChecker: failSyntax });
        gateCases.push({
          id: 'G6',
          name: 'C9 使用注入的 syntaxChecker（stub 判红 → C9 红，不依赖本机 TS）',
          pass: gate.open === false && gate.failures.includes('C9')
            && gate.checks.find((c) => c.id === 'C9')?.detail.includes('stub parse error'),
          got: `open=${gate.open} failures=${gate.failures.join(',') || 'none'}`,
        });
      }

      // G7 #28 端到端：extractDartSurface → renderPlugin，同名 Method/Event 都保留
      {
        const dart = `
final methodCh = MethodChannel('gate/same');
final eventCh = EventChannel('gate/same');
Future<void> trigger() => methodCh.invokeMethod('bar');
`;
        const parsed = extractDartSurface(dart);
        const channels = parsed.chans.map((c) => ({
          name: c.name,
          kind: c.kind,
          methods: [...(parsed.methodsByChannel.get(dartChannelKey(c.kind, c.name)) ?? [])],
        }));
        const methodEntry = channels.find((c) => c.kind === 'MethodChannel');
        const eventEntry = channels.find((c) => c.kind === 'EventChannel');
        const { ets, gate } = mkGate({ channels, mappings: [mkL3('bar')] });
        gateCases.push({
          id: 'G7',
          name: '#23/#28 端到端：fieldOf 不因 / 与 . 归一化重名，同名 Method/Event 同时保留，bar 只挂 Method 分支',
          pass: parsed.chans.length === 2
            && methodEntry?.methods.join(',') === 'bar'
            && eventEntry?.methods.length === 0
            && ets.includes("new MethodChannel(binding.getBinaryMessenger(), 'gate/same')")
            && ets.includes("new EventChannel(binding.getBinaryMessenger(), 'gate/same')")
            && (ets.match(/call\.method === 'bar'/g) ?? []).length === 1
            && fieldOf('gate/same', 'MethodChannel') !== fieldOf('gate/same', 'EventChannel')
            && fieldOf('gate/a/b') !== fieldOf('gate/a.b')
            && gate.open,
          got: `chans=${parsed.chans.length} methodMethods=${methodEntry?.methods.join(',') ?? 'missing'} `
            + `eventMethods=${eventEntry?.methods.length ?? 'missing'} barBranches=${(ets.match(/call\.method === 'bar'/g) ?? []).length} open=${gate.open}`,
        });
      }

      // G8 #25 正例：实际渲染的分支含 await → 必须 import BusinessError
      {
        const ch = { name: 'gate/method', kind: 'MethodChannel', methods: ['bar'] };
        const mappings = [{
          methodHint: 'bar', method: 'bar', level: 'L1', confidence: 'high',
          code: 'await someAsync();\nresult.success(null);', targets: [],
        }];
        const { ets } = mkGate({ channels: [ch], mappings });
        gateCases.push({
          id: 'G8',
          name: '#25 实际渲染的 await 分支必须 import BusinessError（且 catch 使用该类型）',
          pass: ets.includes("import { BusinessError } from '@kit.BasicServicesKit';")
            && ets.includes('(err: BusinessError)'),
          got: `import=${ets.includes("import { BusinessError } from '@kit.BasicServicesKit';")} catch=${ets.includes('(err: BusinessError)')}`,
        });
      }

      // G9 #25 负向：await 只存在于未渲染映射中 → 不得 import 未使用的 BusinessError
      {
        const ch = { name: 'gate/method', kind: 'MethodChannel', methods: ['bar'] };
        const mappings = [{
          methodHint: 'not-bound-anywhere', method: 'not-bound-anywhere', level: 'L1', confidence: 'high',
          code: 'await someAsync();\nresult.success(null);', targets: [],
        }];
        const { ets, gate } = mkGate({ channels: [ch], mappings });
        gateCases.push({
          id: 'G9',
          name: '#25 反证：await 只出现在未渲染映射时不得 import BusinessError',
          pass: !ets.includes('BusinessError') && gate.open,
          got: `hasBusinessError=${ets.includes('BusinessError')} open=${gate.open}`,
        });
      }

      // G10 #26 Windows 固定安装路径
      {
        const cands = arktsTypescriptCandidates({ platform: 'win32', env: {} });
        const ok = cands.length > 0
          && cands.some((p) => /^C:\\Program Files\\Huawei\\DevEco Studio[^]*\\tools\\hvigor\\hvigor\\node_modules$/.test(p))
          && cands.some((p) => /\\tools\\ohpm\\node_modules$/.test(p))
          && cands.every((p) => p.startsWith('C:\\Program Files\\Huawei\\DevEco Studio'));
        gateCases.push({
          id: 'G10',
          name: '#26 Windows 候选路径覆盖 Program Files 下的 hvigor/ohpm node_modules',
          pass: ok,
          got: cands.slice(0, 3).join(' | '),
        });
      }

      // G11 #26 macOS 路径保持
      {
        const cands = arktsTypescriptCandidates({ platform: 'darwin', env: {} });
        gateCases.push({
          id: 'G11',
          name: '#26 macOS 候选路径保持 /Applications/DevEco-Studio.app/Contents/...',
          pass: cands.length > 0 && cands.every((p) => p.startsWith('/Applications/DevEco-Studio.app/Contents/tools/')),
          got: cands.slice(0, 3).join(' | '),
        });
      }

      // G12 #26 Linux + 自定义安装目录（DEVECO_HOME / DEVECO_STUDIO_HOME）
      {
        const def = arktsTypescriptCandidates({ platform: 'linux', env: {} });
        const custom = arktsTypescriptCandidates({ platform: 'linux', env: { DEVECO_STUDIO_HOME: '/custom/deveco' } });
        const winCustom = arktsTypescriptCandidates({ platform: 'win32', env: { DEVECO_HOME: 'D:\\DevEco' } });
        gateCases.push({
          id: 'G12',
          name: '#26 Linux 默认路径与 DEVECO(_STUDIO)_HOME 自定义路径均进入候选',
          pass: def.some((p) => p.startsWith('/opt/DevEco-Studio/tools/'))
            && custom.some((p) => p.startsWith('/custom/deveco/tools/'))
            && winCustom.some((p) => p.startsWith('D:\\DevEco\\tools\\')),
          got: `linux=${def.length} custom=${custom.filter((p) => p.startsWith('/custom/deveco/')).length} winCustom=${winCustom.filter((p) => p.startsWith('D:\\DevEco\\')).length}`,
        });
      }

      // G13 #26 负向：parser 缺失必须 ok=false（skipped 只能解释原因，不能算通过）
      {
        const missing = checkArktsSyntax('const x = 1;', { candidates: [], allowBareRequire: false });
        gateCases.push({
          id: 'G13',
          name: '#26 反证：parser 缺失时 C9 结果必须 ok=false（不许 skipped+ok）',
          pass: missing.ok === false && missing.skipped === true && missing.count === 1,
          got: `ok=${missing.ok} skipped=${missing.skipped} reason=${missing.reason ?? ''}`,
        });
      }

      // G14 #21/#27 生产链路回归：extractDartSurface → bindMethodsToMappings
      // → renderPigeonPlugin。普通 MethodChannel 映射即使被绑定到同名 Pigeon
      // 方法，也绝不能把 result.success(...) 粘进无参 Pigeon lambda；生成器必须
      // fail-closed 为 L3 可诊断错误，并让 P19 保持红色。
      {
        const dart = `
final pigeonVar_channelName = 'dev.flutter.pigeon.gate.GateApi.pickImages';
final pigeonVar_channel = BasicMessageChannel<Object?>(pigeonVar_channelName, codec);
pigeonVar_channel.send(<Object?>[1]);
`;
        const parsed = extractDartSurface(dart);
        const groups = groupPigeonChannels(parsed.chans).groups;
        const dartMethods = parsed.chans.flatMap((c) => [...(parsed.methodsByChannel.get(dartChannelKey(c.kind, c.name)) ?? [])]
          .map((method) => ({ channel: c.name, method })));
        const rawMappings = [{
          method: 'pickImages', anchorId: 'A-IMAGE-PICKER', api: 'pickImages',
          level: 'L1', confidence: 'high', code: 'result.success(true);', targets: [],
        }];
        const bound = bindMethodsToMappings(dartMethods, rawMappings);
        const mappings = bound.map((b) => ({ ...b.mapping, methodHint: b.method }));
        const ets = renderPigeonPlugin({
          pluginClass: 'GatePlugin', moduleName: 'gate', groups, mappings, packageName: 'gate',
        });
        const gate = checkPigeonGenerated({
          ets, pluginClass: 'GatePlugin', groups, mappings, pubspecText: '  pluginClass: GatePlugin\n',
        });
        gateCases.push({
          id: 'G14',
          name: '#21/#27 生产链路：绑定后的 MethodChannel 映射不得进入 Pigeon lambda，必须 fail-closed 且 P19 判红',
          pass: parsed.chans.length === 1
            && groups.length === 1
            && bound.length === 1
            && !ets.includes('result.success(true)')
            && !/(?:result|call)/.test(ets)
            && ets.includes('capability not migrated:')
            && gate.failures.includes('P19')
            && !gate.failures.includes('P20'),
          got: `chans=${parsed.chans.length} groups=${groups.length} bound=${bound.length} `
            + `leaked=${ets.includes('result.success(true)') || /\b(?:result|call)\b/.test(ets)} `
            + `failures=${gate.failures.join(',') || 'none'}`,
        });
      }
    }
    bad += gateCases.filter((c) => !c.pass).length;

    // ── PATH：默认 api-index 路径解析（P-68 回归锁）──
    // 旧实现 `path.dirname(new URL(import.meta.url).pathname)` 在含空格/中文的
    // 安装路径下会拿到 percent-encoded 形态。PATH1 直接构造这种 URL，
    // PATH2 用真实模块 URL 证明默认目录确实可解析；两条都必须能变红。
    const pathCases = [];
    {
      const fakeUrl = pathToFileURL(path.join(os.tmpdir(), 'My Skills', '鸿蒙', 'scripts', 'gen_bridge.mjs')).href;
      const legacy = path.dirname(new URL(fakeUrl).pathname);
      const fixed = defaultApiIndexDir(fakeUrl);
      pathCases.push({
        id: 'PATH1',
        name: 'SKILL_DIR 含空格/中文时默认索引路径必须解码（不许 %20 形态）',
        pass: legacy.includes('%20') && fixed.includes('My Skills')
          && fixed.includes('鸿蒙') && !fixed.includes('%E9') && !fixed.includes('%20'),
        got: `旧=${legacy} 新=${fixed}`,
      });
      const real = defaultApiIndexDir(import.meta.url);
      pathCases.push({
        id: 'PATH2',
        name: '真实模块 URL 解析出的默认 api-index 目录必须存在',
        pass: await isDir(real) && real.endsWith(path.join('references', 'capability-map', 'api-index')),
        got: real,
      });
    }
    bad += pathCases.filter((c) => !c.pass).length;

    // ── PROV：索引溯源与版本核对（P-69 回归锁）──
    const provCases = [];
    {
      const missing = provenanceOf(null);
      provCases.push({
        id: 'PROV1',
        name: '反证：manifest 缺失时不得静默，必须给出不可核告警',
        pass: missing.sdk === null && typeof missing.warning === 'string' && missing.warning.includes('不可核'),
        got: `sdk=${missing.sdk} warning=${missing.warning}`,
      });
      const legacy = provenanceOf({ generatedAt: 'x' });
      provCases.push({
        id: 'PROV2',
        name: '反证：旧 manifest 无 sdk 字段时必须告警（不许当成本机版本）',
        pass: legacy.sdk === null && typeof legacy.warning === 'string' && legacy.warning.includes('没有记录 SDK 版本'),
        got: `sdk=${legacy.sdk} warning=${legacy.warning}`,
      });
      const m = { sdk: { apiVersion: '26', compatibleSdkVersion: '26.0.0' }, generatedAt: 'x' };
      const same = provenanceOf(m, [{ apiVersion: '26', compatibleSdkVersion: '26.0.0' }]);
      const diff = provenanceOf(m, [{ apiVersion: '24', compatibleSdkVersion: '6.1.1(24)' }]);
      provCases.push({
        id: 'PROV3',
        name: '本机 SDK 与 manifest 同版本时 versionMatch=true 且无告警',
        pass: same.versionMatch === true && same.warning === null,
        got: `match=${same.versionMatch} warning=${same.warning}`,
      });
      provCases.push({
        id: 'PROV4',
        name: '反证：本机 SDK 与 manifest 版本不一致时必须 versionMatch=false 并点名两边版本',
        pass: diff.versionMatch === false && String(diff.warning).includes('API 26')
          && String(diff.warning).includes('API 24'),
        got: `match=${diff.versionMatch} warning=${diff.warning}`,
      });
    }
    bad += provCases.filter((c) => !c.pass).length;

    // ── PUB：pubspec 平台段定位（P-211 回归锁）──
    // 实测 window_manager 0.5.2：顶层 platforms:（pub.dev 元数据）先于
    // flutter.plugin.platforms 出现；旧实现只找第一个 platforms:，ohos 块被写进顶层，
    // flutter 工具不认 → 插件不入注册表 → 运行时 MissingPluginException。
    const pubCases = [];
    {
      const wm = 'name: wm\nversion: 1.0.0\nplatforms:\n  linux:\n  windows:\n\ntopics:\n  - x\n\nflutter:\n  plugin:\n    platforms:\n      linux:\n        pluginClass: W\n      windows:\n        pluginClass: W\n';
      const r = patchPubspec(wm, { pluginClass: 'WindowManagerPlugin', packageName: 'com.example.wm' });
      pubCases.push({
        id: 'PUB1',
        name: '正向：flutter.plugin.platforms 下生成 ohos 段（package+pluginClass）',
        pass: r.inserted
          && /flutter:\n  plugin:\n    platforms:\n      ohos:\n        package: com\.example\.wm\n        pluginClass: WindowManagerPlugin\n/.test(r.text)
          && (r.text.match(/^      ohos:/gm) ?? []).length === 1,
        got: r.text,
      });
      const head = r.text.slice(0, r.text.indexOf('\nflutter:\n'));
      pubCases.push({
        id: 'PUB2',
        name: '反证：顶层 platforms:（pub.dev 元数据）一个字节都不许改（P-211）',
        pass: head === wm.slice(0, wm.indexOf('\nflutter:\n')),
        got: head,
      });
      const r2 = patchPubspec(r.text, { pluginClass: 'WindowManagerPlugin', packageName: 'com.example.wm' });
      pubCases.push({
        id: 'PUB3',
        name: '幂等：再跑一次文本逐字节不变',
        pass: r2.text === r.text && r2.alreadyPresent,
        got: `equal=${r2.text === r.text} alreadyPresent=${r2.alreadyPresent}`,
      });
      const r3 = patchPubspec(r.text, { pluginClass: 'RenamedPlugin', packageName: 'com.example.wm' });
      pubCases.push({
        id: 'PUB4',
        name: '原地更新已有 ohos 段的 pluginClass（不追加第二个 ohos）',
        pass: r3.replaced && r3.dropped === 0
          && (r3.text.match(/^      ohos:/gm) ?? []).length === 1
          && r3.text.includes('pluginClass: RenamedPlugin'),
        got: `replaced=${r3.replaced} dropped=${r3.dropped}`,
      });
      const pure = 'name: pure\nversion: 1.0.0\n\nplatforms:\n  linux:\n  windows:\n';
      const rp = patchPubspec(pure, { pluginClass: 'X', packageName: 'y' });
      pubCases.push({
        id: 'PUB5',
        name: '反证：没有 flutter.plugin.platforms 的纯 Dart 包不得写入顶层 platforms',
        pass: !rp.inserted && rp.text === pure,
        got: `inserted=${rp.inserted}`,
      });
      const ffi = 'name: f\nflutter:\n  plugin:\n    platforms:\n      ohos:\n        pluginClass: Legacy\n      android:\n        ffiPlugin: true\n';
      const rf = patchPubspec(ffi, { pluginClass: 'Ignored', packageName: 'ignored', protocol: 'ffi' });
      pubCases.push({
        id: 'PUB6',
        name: '反证：FFI 只写 ffiPlugin，不写 package/pluginClass',
        pass: rf.text.includes('ffiPlugin: true') && !rf.text.includes('pluginClass:') && !rf.text.includes('package:'),
        got: rf.text,
      });
    }
    bad += pubCases.filter((c) => !c.pass).length;

    // ★★ assertions 必须统计**所有能让自检判红的检查**，不能只报锚表条数。
    //
    //   此前 `assertions: results.length` 只数锚表（35），而 bind/variant/code/surface
    //   四组共 36 条同样 `bad += !pass` → 同样能让 exit=2，却一条都没进总数。
    //   后果：selftest_all 用 `j.assertions ?? j.total ?? j.anchors` 取值，
    //   于是 gen_bridge 对外只报 35 条 —— 少报了一半，而且**少报的正是
    //   "变异测试/通道提取"这些最该被看见的部分**。数字偏小比数字漂移更危险：
    //   它让人以为覆盖面很小，而实际保护面被低估的部分恰好是最关键的。
    const allChecks = results.length
      + bindCases.length + variantCases.length + codeCases.length + surfaceCases.length
      + runtimeCases.length + gateCases.length
      + pathCases.length + provCases.length + pubCases.length;

    await emit({
      schema: 'flutter-ohos-expert/gen-bridge-selftest@1',
      ok: bad === 0 && bindCases.every((c) => c.pass),
      anchors: ANCHORS.length,
      assertions: allChecks,
      // 分项保留，便于定位"哪一组在红"
      breakdown: {
        anchors: results.length,
        bind: bindCases.length,
        variant: variantCases.length,
        code: codeCases.length,
        surface: surfaceCases.length,
        runtime: runtimeCases.length,
        gate: gateCases.length,
        path: pathCases.length,
        provenance: provCases.length,
        pubspec: pubCases.length,
      },
      failed: bad,
      // 失败的必须一眼看到 —— 锚表写错会让整个映射层变成噪音源
      failures: results.filter((r) => !r.ok),
      bindSelfTest: {
        pass: bindCases.filter((c) => c.pass).length,
        total: bindCases.length,
        failures: bindCases.filter((c) => !c.pass),
      },
      variantSelfTest: {
        pass: variantCases.filter((c) => c.pass).length,
        total: variantCases.length,
        failures: variantCases.filter((c) => !c.pass),
      },
      codeSelfTest: {
        pass: codeCases.filter((c) => c.pass).length,
        total: codeCases.length,
        failures: codeCases.filter((c) => !c.pass),
      },
      // ★ 通道提取自检（D1–D11）单列：它是整条链入口，
      //   少提一条通道 = 运行时静默 pending，必须有独立可见的失败面。
      surfaceSelfTest: {
        pass: surfaceCases.filter((c) => c.pass).length,
        total: surfaceCases.length,
        failures: surfaceCases.filter((c) => !c.pass),
      },
      runtimeSelfTest: {
        pass: runtimeCases.filter((c) => c.pass).length,
        total: runtimeCases.length,
        failures: runtimeCases.filter((c) => !c.pass),
      },
      gateSelfTest: {
        pass: gateCases.filter((c) => c.pass).length,
        total: gateCases.length,
        failures: gateCases.filter((c) => !c.pass),
      },
      pathSelfTest: {
        pass: pathCases.filter((c) => c.pass).length,
        total: pathCases.length,
        failures: pathCases.filter((c) => !c.pass),
      },
      provenanceSelfTest: {
        pass: provCases.filter((c) => c.pass).length,
        total: provCases.length,
        failures: provCases.filter((c) => !c.pass),
      },
      pubspecSelfTest: {
        pass: pubCases.filter((c) => c.pass).length,
        total: pubCases.length,
        failures: pubCases.filter((c) => !c.pass),
      },
      results,
    }, { exitCode: (bad === 0 && bindCases.every((c) => c.pass)) ? 0 : 2 });
    return;
  }

  if (!triagePath) {
    await emit({
      schema: 'flutter-ohos-expert/gen-bridge@1',
      ok: false,
      error: '缺少 --triage 参数。先跑 triage_plugins.mjs 产出 triage.json',
      usage: 'node scripts/gen_bridge.mjs --triage .flutter-ohos/triage.json [--project <工程目录>] [--graph <graph.json>] [--api-index <dir>] [--out .flutter-ohos] [--write]',
    }, { exitCode: 2 });
    return;
  }

  const triageRes = await readJson(triagePath);
  if (!triageRes.value) {
    await emit({ schema: 'flutter-ohos-expert/gen-bridge@1', ok: false, error: `读不到 triage：${triageRes.error}` }, { exitCode: 2 });
    return;
  }
  const triage = triageRes.value;

  // graph 用于拿 srcDir（triage 不带路径信息）
  let graph = null;
  if (graphPath) {
    const g = await readJson(graphPath);
    graph = g.value;
  } else {
    // 尝试 triage.json 同目录下的 project-graph.json
    const guess = path.join(path.dirname(triagePath), ARTIFACTS.projectGraph);
    if (await exists(guess)) graph = (await readJson(guess)).value;
  }
  // ★ graph 里的 srcDir 在归档结果中已被脱敏成 `<home>/...`/`<repo>/...`，不可再用。
  //   权威来源是工程自己的 .dart_tool/package_config.json（真实路径），其次 pub cache。
  //   实测：在归档 triage/graph 上直接跑 gen_bridge，7 个插件全部报
  //   "找不到源码目录（<home>/.pub-cache/hosted/pub.flutter-io.cn/...）"，
  //   而包其实装在 pub.dev 镜像下 —— 镜像差异 + 路径脱敏双重放大。
  const projectDir = args.project
    ? path.resolve(String(args.project))
    : (await isDir(path.join(process.cwd(), '.dart_tool')) ? process.cwd() : null);
  const pkgDirOf = async (name, version = null) => {
    const p = (graph?.packages ?? []).find((x) => x.name === name);
    if (p?.srcDir && !/[<>]/.test(p.srcDir) && await isDir(p.srcDir)) return p.srcDir;
    const r = await resolvePackageSourceDir(projectDir, name, version ?? p?.version ?? null);
    return r.dir ?? p?.srcDir ?? null;
  };

  // 已实测适配资产：按 包名@精确版本 命中时，**不生成**（生成产物只会覆盖掉真机验证过的实现）。
  // 覆盖顺序必须是「gen_bridge 生成 → 资产安装」，否则资产会被模板产物踩掉；
  // 这里再加一道保险：命中资产直接跳过生成，并在结果里写明资产清单。
  const assetReg = await loadAssetRegistry(args['asset-dir'] ? path.resolve(String(args['asset-dir'])) : DEFAULT_ASSET_DIR);

  const index = createIndex(apiIndexDir);

  // ── 索引溯源（P-69）：映射开工前先核 manifest，来历不明如实告警 ──
  // 只在本机真能探到 SDK 元数据时才做版本比对（纯文件系统探测，不 spawn flutter）。
  const manifestRes = await readJson(path.join(apiIndexDir, '_index-manifest.json'));
  const localSdkProbe = manifestRes.value?.sdk ? await collectSdkAcrossRoots(null) : null;
  const indexProvenance = {
    apiIndexDir,
    ...provenanceOf(manifestRes.value, localSdkProbe?.versions),
  };

  const t2All = (triage.packages ?? []).filter((p) => p.type === 'T2');
  const t2 = t2All.filter((p) => !needsOhosImplementationPackage(p));
  const federatedT2 = t2All.filter((p) => needsOhosImplementationPackage(p));
  const results = [];
  let surfaceBundle = { packages: [] };
  // 「能力缺失」错误码汇总。来源是插件的 Dart 源码（唯一可信来源），
  // 供设备验证阶段把 PlatformException 归类成 UNSUPPORTED 而不是 FAIL。
  const notSupportedAll = [];

  for (const pkg of t2) {
    const curated = findAssetFor(assetReg, pkg.package, pkg.version);
    if (curated) {
      results.push({
        package: pkg.package, type: 'T2', protocol: 'curated-adapter', ok: true,
        asset: {
          manifestPath: curated.manifestPath,
          files: curated.manifest.files.map((f) => f.path),
          verified: curated.manifest.verified ?? null,
          notes: curated.manifest.notes ?? null,
        },
        error: null,
      });
      surfaceBundle.packages.push({ package: pkg.package, curatedAdapter: true });
      continue;
    }
    const srcDir = await pkgDirOf(pkg.package, pkg.version);
    if (!srcDir || !(await isDir(srcDir))) {
      results.push({
        package: pkg.package,
        ok: false,
        error: `找不到源码目录（${srcDir ?? 'null'}）。先 flutter pub get，或确认 graph 里有 srcDir。`,
      });
      continue;
    }

    // ── 3a 提取 ──
    //
    // ★ 联邦插件主包（platforms 里 android/ios 都带 default_package，且主包目录下
    //   没有 android/）必须把子包目录一起扫：真实通道在 <name>_android/lib/src/messages.g.dart，
    //   真实原生调用在 <name>_android/android/src/main/**。只扫主包会得到空 surface，
    //   生成一个没有 MethodChannel 的空壳插件 —— 报错会指向"模板缺 C3/C5"，
    //   而真实原因是"扫错了目录"，排查方向会完全跑偏。
    const srcDirs = [srcDir];
    const selfNode = (graph?.packages ?? []).find((x) => x.name === pkg.package);
    const delegated = Object.values(selfNode?.pluginPlatforms ?? {})
      .map((v) => v?.default_package)
      .filter(Boolean);
    const isFederatedHub = delegated.length > 0 && !selfNode?.dirs?.android && !selfNode?.dirs?.ios;
    if (isFederatedHub) {
      for (const child of [...new Set(delegated)]) {
        const childDir = await pkgDirOf(child);
        if (childDir && await isDir(childDir)) srcDirs.push(childDir);
      }
    }
    const surface = await extractSurface(srcDirs);
    surface.scannedDirs = srcDirs;
    surface.federatedHub = isFederatedHub ? { package: pkg.package, childPackages: [...new Set(delegated)] } : null;

    // ── 3b 映射 ──
    // 方法名 → 哪条 nativeCall 对应，靠"同一条 android 调用服务哪个 Dart 方法"来定。
    // 无源码级调用图时，采用**保守串行绑定**：按 Dart 方法声明顺序与 nativeCall 顺序一一配对，
    // 配不上的方法一律按 L3 处理（宁可报缺口，也不瞎猜绑定关系）。
    const mappings = [];
    for (const call of surface.nativeCalls) {
      const mp = await mapCall(call.api, index);
      mappings.push({ ...mp, sourceFile: call.file, sourceLine: call.line, sourceText: call.text });
    }

    // 方法级绑定：能确定的给 code，不能确定的给 L3
    const dartMethods = surface.channels.flatMap((c) => (c.methods ?? []).map((mth) => ({ channel: c.name, method: mth })));
    const bound = bindMethodsToMappings(dartMethods, mappings);

    const pluginClass = toPluginClass(
      (graph?.packages ?? []).find((x) => x.name === pkg.package)?.pluginPlatforms?.android?.pluginClass
      ?? pkg.summary?.match(/pluginClass[:=]\s*(\w+)/)?.[1],
      camel(pkg.package),
    );
    const moduleName = toArktsModuleName(pkg.package);
    const androidPkg = (graph?.packages ?? []).find((x) => x.name === pkg.package)?.pluginPlatforms?.android?.package ?? `com.example.${moduleName}`;

    const needsAbility = mappings.some((x) => x.requiresAbility);

    // ── 3b′ 协议识别（决定 3c 走哪条生成分支）──
    //
    // ★ 这一步是后加的，因为此前的实现**默认所有 T2 都是 MethodChannel**。
    //   实跑撞到的代价：image_picker 1.2.1 是 Pigeon，提取到 2 个 BasicMessageChannel、
    //   32 处原生调用，但方法级映射为 0 —— C1–C9 全绿、Gate3 打开，
    //   生成物里没有一条方法分支，真机上"通道在、方法全 notImplemented"。
    //   C10 那条断言就是为它加的补丁；把协议识别做成显式一步，才算修根。
    const pigeonProbe = surface.channels.filter((c) => isPigeonChannel(c.name));
    const protocolInfo = detectProtocol(
      {
        pluginPlatforms: selfNode?.pluginPlatforms ?? {},
        ffiSites: (graph?.ffi_sites ?? []).filter((s) => s.package !== undefined
          ? s.package === pkg.package
          : s.inLocalDep && s.file.split(/[\\/]/).includes(path.basename(srcDir))),
      },
      {
        pigeonChannels: pigeonProbe,
        // detectProtocol 的 methodChannels 同时承载普通 MethodChannel 与自研 BasicMessageChannel；
        // 只有 EventChannel 不参与该判定。Pigeon 已在上一步由通道名前缀先行识别。
        methodChannels: surface.channels.filter((c) => c.kind !== 'EventChannel'),
        allChannels: surface.channels,
      },
    );
    const protocol = protocolInfo.protocol;

    // ── 3c 生成（按协议分流）──
    let generated;
    let gate;
    // FFI 分支的附加说明（libName / 是否自带 CMakeLists / 证据）。
    // 用 let + 显式赋值而不是 var：分支内 var 会提升到函数作用域，
    // 后续分支误用时不会报错，只会读到上一个包的值 —— 跨包的串味最难查。
    let ffiNote = null;

    if (protocol === PROTOCOL.FFI) {
      // ═══════════ FFI 分支：编原生 .so，不生成任何 ArkTS 类 ═══════════
      //
      // ★ 为什么 FFI 连"空 ArkTS 类"都不该生成：
      //   GeneratedPluginRegistrant 只收 hasMethodChannel() 为 true 的插件
      //   （flutter_plugins.dart:939 → _filterMethodChannelPlugins），
      //   FFI 插件 hasMethodChannel() === false → 生成的类永远不会被 new。
      //   留着它只会让人误以为"这就是桥接"，并在排查时把人引向错误方向。
      const libFiles = await walk(path.join(srcDir, 'lib'), { filter: (file) => file.endsWith('.dart') });
      const libNames = new Set();
      for (const file of libFiles) {
        const source = blankComments((await readText(file)) ?? '');
        for (const match of source.matchAll(/\bDynamicLibrary\.open\s*\(\s*['"]lib([\w-]+)\.so['"]/g)) {
          libNames.add(match[1]);
        }
      }
      const explicitLibName = libNames.size === 1 ? [...libNames][0] : null;
      const libName = explicitLibName ?? toArktsModuleName(pkg.package);
      const cmakeRelative = path.posix.normalize(path.posix.join('ohos', FFI_CMAKE_PATH));
      const existingCmake = await readText(path.join(srcDir, cmakeRelative));
      const hasCmake = existingCmake != null;
      generated = {
        ffi: true,
        'ohos/build-profile.json5': renderFfiBuildProfile(),
        'ohos/oh-package.json5': renderFfiOhPackage(libName),
        'ohos/hvigorfile.ts': renderFfiHvigorfile(),
        'ohos/src/main/module.json5': renderFfiModuleJson5(libName),
        'ohos/src/main/cpp/index.d.ets': renderFfiIndexDEts(),
        'ohos/.gitignore': renderFfiGitignore(),
      };
      // CMakeLists 只在**目标位置不存在**时补：真实 FFI 包（如 jni）自带一份更复杂的，
      // 覆盖它等于毁掉原生构建。生成器的职责是补缺失接线，不是重写原生工程。
      if (!hasCmake) {
        const { sources, headerName } = await discoverFfiNativeSources(srcDir, toArktsModuleName(pkg.package));
        generated[cmakeRelative] = renderCmakeLists({ libName, sources, headerName });
        ffiNote = { sources, headerName };
      }
      // FFI 的 pubspec 段：只有 ffiPlugin: true
      const ffiPubPreview = patchPubspec(
        (await readText(path.join(srcDir, 'pubspec.yaml'))) ?? '',
        { protocol: PROTOCOL.FFI, pluginClass: null, packageName: null },
      );
      gate = checkFfiLayout({
        files: hasCmake ? { ...generated, [cmakeRelative]: existingCmake } : generated,
        pubspecText: ffiPubPreview.text ?? '',
        expectedLibName: explicitLibName,
        cmakePath: FFI_CMAKE_PATH,
      });
      // FFI 的"映射"概念不同：没有方法级映射，只有 symbol 级的 FFI 调用点。
      // 这里如实记录数量，不伪造 mappings。
      ffiNote = {
        ...(ffiNote ?? {}),
        libName,
        cmakeProvidedByPackage: hasCmake,
        evidence: protocolInfo.evidence,
        artifact: `lib${libName}.so`,
      };
    } else if (protocol === PROTOCOL.PIGEON) {
      // ═══════════ Pigeon 分支：每方法一条 BasicMessageChannel ═══════════
      const pigeonGroups = groupPigeonChannels(surface.channels).groups;
      const pluginEts = renderPigeonPlugin({
        pluginClass,
        moduleName,
        groups: pigeonGroups,
        mappings: bound.map((b) => ({ ...b.mapping, methodHint: b.method })),
        needsAbility,
        packageName: pkg.package,
      });
      generated = {
        pluginEts,
        indexEts: renderIndexEts(pluginClass),
        ohPackage: renderOhPackage(moduleName),
        hvigorfile: renderHvigorfile(),
        buildProfile: renderBuildProfile(),
        moduleJson5: renderModuleJson5(moduleName),
      };
      const pubPreview = patchPubspec(
        (await readText(path.join(srcDir, 'pubspec.yaml'))) ?? '',
        { protocol: PROTOCOL.PIGEON, pluginClass, packageName: androidPkg },
      );
      gate = checkPigeonGenerated({
        ets: pluginEts,
        pluginClass,
        groups: pigeonGroups,
        pubspecText: pubPreview.text ?? '',
        // ★ 必须传：P19 要区分"有可用映射"和"全是 L3 空实现"。
        //   漏传会让 mappings 默认为 []，于是**每一个** Pigeon 包都被判 0 映射 ——
        //   那不是更严格，那是恒假断言（另一种形式的坏）。
        mappings: bound.map((b) => ({ ...b.mapping, methodHint: b.method })),
      });
    } else {
      // ═══════════ MethodChannel / EventChannel 分支（原路径）═══════════
      const pluginEts = renderPlugin({
        pluginClass,
        moduleName,
        channels: surface.channels,
        mappings: bound.map((b) => ({ ...b.mapping, methodHint: b.method, streamHint: b.isStream })),
        needsAbility,
        packageName: pkg.package,
      });

      generated = {
        pluginEts,
        indexEts: renderIndexEts(pluginClass),
        ohPackage: renderOhPackage(moduleName),
        hvigorfile: renderHvigorfile(),
        buildProfile: renderBuildProfile(),
        moduleJson5: renderModuleJson5(moduleName),
      };

      gate = checkGate3({
        generated,
        pluginClass,
        mappings: bound.map((b) => ({ ...b.mapping, method: b.method })),
        surface,
      });
    }

    // ── 落盘（--write 才写）──
    const outFiles = [];
    if (writeTo) {
      const ohosDir = path.join(srcDir, 'ohos');
      const put = async (rel, content) => {
        const full = protocol === PROTOCOL.FFI
          ? path.join(srcDir, rel)
          : path.join(ohosDir, rel);
        await ensureDir(path.dirname(full));
        await writeFile(full, content, 'utf8');
        outFiles.push(path.relative(srcDir, full));
      };

      if (protocol === PROTOCOL.FFI) {
        for (const [rel, content] of Object.entries(generated)) {
          if (rel === 'ffi') continue;
          await put(rel, content);
        }
      } else {
        const pluginDir = path.join(ohosDir, 'src/main/ets/components/plugin');
        await ensureDir(pluginDir);
        await put(`src/main/ets/components/plugin/${pluginClass}.ets`, generated.pluginEts);
        await put('index.ets', generated.indexEts);
        await put('oh-package.json5', generated.ohPackage);
        await put('hvigorfile.ts', generated.hvigorfile);
        await put('build-profile.json5', generated.buildProfile);
        await put('src/main/module.json5', generated.moduleJson5);
      }

      // pubspec 补丁
      // ★ 只在内容真的变了才写盘：写盘会改 mtime，进而触发不必要的 pub get。
      //   patchPubspec 现在是幂等的，且**协议感知**（FFI 不写 pluginClass）。
      const pubPath = path.join(srcDir, 'pubspec.yaml');
      const pub = await readText(pubPath);
      if (pub != null) {
        const patched = patchPubspec(pub, { pluginClass, packageName: androidPkg, protocol });
        if (patched.inserted && patched.text !== pub) {
          await writeFile(pubPath, patched.text, 'utf8');
          outFiles.push('pubspec.yaml');
        } else if (patched.inserted) {
          outFiles.push('pubspec.yaml(unchanged)');
        }
      }

      // ★ 记录归属：eval_report 的「人工修复数」靠它区分 agent 写盘与人手改动。
      //   不记的话所有改动都会被算成人工修复（缺记录按保守侧判），指标直接失去意义。
      //   ★ 落点必须是**工程**的 .flutter-ohos（eval_report 从那里读），
      //     不是 srcDir —— srcDir 是插件源码目录（如 plugins/torch_light），
      //     写到那儿评测脚本永远看不见，等于没记。
      try {
        const root = projectDir ?? process.cwd();
        const relativePlugin = path.relative(root, srcDir);
        if (!path.isAbsolute(relativePlugin) && relativePlugin.split(path.sep)[0] !== '..') {
          await recordProvenance(path.resolve(outDir), 'gen_bridge',
            outFiles.map((file) => path.join(relativePlugin, file)));
        }
      } catch { /* provenance 是旁证，写失败不该让生成失败 */ }
    }

    surfaceBundle.packages.push({ package: pkg.package, ...surface });

    // ── 抽取「能力缺失」错误码：只认插件 Dart 源码里真实存在的字面量 ──
    //   不手写码表，因为错误码是 Dart 侧 switch 的契约；编造新码只会落 default 分支。
    {
      const libDir = path.join(srcDir, 'lib');
      const codes = new Set();
      if (await isDir(libDir)) {
        const dartFiles = (await walk(libDir, { maxDepth: 4 })).filter((f) => f.endsWith('.dart'));
        for (const f of dartFiles) {
          const src = await readText(f);
          if (!src) continue;
          for (const code of extractNotSupportedCodes(src)) codes.add(code);
        }
      }
      for (const code of codes) {
        notSupportedAll.push({ package: pkg.package, code });
      }
      // 桥接侧实际用到的「不支持」码，若不在码表里说明生成了 Dart 认不出的码 —— 必须显式暴露
      const usedInBridge = extractNotSupportedCodes(generated.pluginEts ?? '');
      const unknown = usedInBridge.filter((c) => !codes.has(c));
      if (unknown.length) {
        results.push({
          package: pkg.package,
          ok: false,
          error: `桥接使用的错误码在插件 Dart 源码中不存在：${unknown.join(', ')}。`
            + 'Dart 侧 switch(e.code) 认不出这些码，会落到 default 分支丢失精确异常类型。',
        });
        continue;
      }
    }

    results.push({
      package: pkg.package,
      ok: gate.open,
      // ★ 协议必须逐包记录：同一个工程里 FFI / Pigeon / MethodChannel 三种包可以共存，
      //   只报一个全局协议会让"这个包到底走了哪条生成分支"无从复核。
      protocol,
      protocolWhy: protocolInfo.why,
      protocolEvidence: protocolInfo.evidence,
      ...(ffiNote ? { ffi: ffiNote } : {}),
      pluginClass: protocol === PROTOCOL.FFI ? null : pluginClass,
      moduleName,
      needsAbility,
      surface: {
        // ★ 用展开而不是字段白名单：白名单在本仓已经咬过人 ——
        //   加 dartInterpolatedSuffix 时忘了同步这里，于是"切对了名字但丢了字带插值的事实"，
        //   真实包跑了三轮才发现产物里没有 ⚠ 告警。
        //   凡是"提取阶段可能新增字段"的结构，输出时都该用 {...c}，让新字段自动流过。
        channels: surface.channels.map((c) => ({ ...c, methods: c.methods })),
        nativeCalls: surface.nativeCalls.length,
        permissions: surface.permissions,
      },
      // FFI 没有方法级映射概念，如实给空数组，不伪造
      mappings: protocol === PROTOCOL.FFI ? [] : bound.map((b) => ({
        api: b.mapping.api,
        method: b.method,
        anchorId: b.mapping.anchorId,
        level: b.mapping.level,
        confidence: b.mapping.confidence,
        targets: (b.mapping.targets ?? []).map((t) => `${t.module}.${t.owner ? `${t.owner}.` : ''}${t.symbol}`),
        note: b.mapping.note,
        gap: b.mapping.gap,
      })),
      gate,
      written: outFiles,
    });
  }

  // ── T3：降级桩（P-70）──
  // triage 规划了 generate-degraded-stub，但原实现只处理 T2，T3 被静默忽略：
  // generatedCount=0、l3Gaps=0、Gate 仍绿。这里为每个 T3 包生成一个 catch-all 桩；
  // 从插件 Dart 源码提取 MethodChannel/EventChannel，提取不到就判失败并关闭 Gate。
  const t3 = (triage.packages ?? []).filter((p) =>
    p.type === 'T3' && (p.actions ?? []).some((a) => a.op === 'generate-degraded-stub'));
  const t3Results = [];
  for (const pkg of t3) {
    const curated = findAssetFor(assetReg, pkg.package, pkg.version);
    if (curated) {
      t3Results.push({
        package: pkg.package, type: 'T3', protocol: 'curated-adapter', ok: true,
        asset: {
          manifestPath: curated.manifestPath,
          files: curated.manifest.files.map((f) => f.path),
          verified: curated.manifest.verified ?? null,
          notes: curated.manifest.notes ?? null,
        },
        error: null,
      });
      surfaceBundle.packages.push({ package: pkg.package, curatedAdapter: true });
      continue;
    }
    const srcDir = await pkgDirOf(pkg.package, pkg.version);
    if (!srcDir || !(await isDir(srcDir))) {
      t3Results.push({
        package: pkg.package, type: 'T3', protocol: 'degraded-stub', ok: false,
        error: `找不到源码目录（${srcDir ?? 'null'}）。先 flutter pub get，或确认 graph 里有 srcDir。`,
      });
      continue;
    }
    const surface = await extractSurface([srcDir]);
    surface.scannedDirs = [srcDir];
    const channels = surface.channels ?? [];

    // ★ 先判「是否与 OHOS 运行期无关」再判失败：flutter_plugin_android_lifecycle
    //   这类只声明 android、且根本没有 lib/ Dart 入口的原生辅助插件，宿主 Dart
    //   侧无法引用，OHOS 上不存在需注册的通道。强行造不可注册的桩只会关闭 Gate
    //   制造假失败。四条证据缺一不可，见 classifyRuntimeApplicability。
    if (!channels.length) {
      const selfNode = (graph?.packages ?? []).find((x) => x.name === pkg.package);
      const hasDartLib = await isDir(path.join(srcDir, 'lib'));
      const applicability = classifyRuntimeApplicability({
        pluginPlatforms: selfNode?.pluginPlatforms ?? {},
        hasDartLib,
        channelCount: channels.length,
      });
      if (applicability.exempt) {
        t3Results.push({
          package: pkg.package, type: 'T3', protocol: 'no-ohos-runtime', ok: true,
          exempted: true,
          runtimeApplicability: applicability.runtimeApplicability,
          evidence: applicability.evidence,
          why: applicability.reason,
          surface: { channels: [], nativeCalls: surface.nativeCalls.length },
        });
        surfaceBundle.packages.push({ package: pkg.package, noOhosRuntime: true });
        continue;
      }
      t3Results.push({
        package: pkg.package, type: 'T3', protocol: 'degraded-stub', ok: false,
        error: 'T3 但未从插件 Dart 源码提取到 MethodChannel/EventChannel，无法生成可注册的降级桩',
        surface: { channels: [], nativeCalls: surface.nativeCalls.length },
      });
      continue;
    }

    const pluginClass = toPluginClass(null, camel(pkg.package));
    const moduleName = toArktsModuleName(pkg.package);
    const androidPkg = (graph?.packages ?? []).find((x) => x.name === pkg.package)
      ?.pluginPlatforms?.android?.package ?? `com.example.${moduleName}`;
    const generated = {
      pluginEts: renderPlugin({
        pluginClass, moduleName, channels, mappings: [], needsAbility: false,
        packageName: androidPkg, degraded: true,
      }),
      indexEts: renderIndexEts(pluginClass),
      ohPackage: renderOhPackage(moduleName),
      hvigorfile: renderHvigorfile(),
      buildProfile: renderBuildProfile(),
      moduleJson5: renderModuleJson5(moduleName),
    };
    const stubOk = generated.pluginEts.includes("result.error('UnimplementedError'")
      && generated.pluginEts.includes('capability')
      && channels.every((c) => generated.pluginEts.includes(c.name));

    const outFiles = [];
    if (writeTo) {
      const ohosDir = path.join(srcDir, 'ohos');
      const put = async (rel, content) => {
        const full = path.join(ohosDir, rel);
        await ensureDir(path.dirname(full));
        await writeFile(full, content, 'utf8');
        outFiles.push(path.relative(srcDir, full));
      };
      await put(`src/main/ets/components/plugin/${pluginClass}.ets`, generated.pluginEts);
      await put('index.ets', generated.indexEts);
      await put('oh-package.json5', generated.ohPackage);
      await put('hvigorfile.ts', generated.hvigorfile);
      await put('build-profile.json5', generated.buildProfile);
      await put('src/main/module.json5', generated.moduleJson5);
      const pubPath = path.join(srcDir, 'pubspec.yaml');
      const pub = await readText(pubPath);
      if (pub != null) {
        const patched = patchPubspec(pub, { pluginClass, packageName: androidPkg });
        if (patched.inserted && patched.text !== pub) {
          await writeFile(pubPath, patched.text, 'utf8');
          outFiles.push('pubspec.yaml');
        } else if (patched.inserted) {
          outFiles.push('pubspec.yaml(unchanged)');
        }
      }
      try {
        const root = projectDir ?? process.cwd();
        const relativePlugin = path.relative(root, srcDir);
        if (!path.isAbsolute(relativePlugin) && relativePlugin.split(path.sep)[0] !== '..') {
          await recordProvenance(path.resolve(outDir), 'gen_bridge',
            outFiles.map((file) => path.join(relativePlugin, file)));
        }
      } catch { /* provenance 写失败不阻塞生成 */ }
    }

    surfaceBundle.packages.push({ package: pkg.package, ...surface, degradedStub: true });
    t3Results.push({
      package: pkg.package, type: 'T3', protocol: 'degraded-stub', ok: stubOk,
      degradedStub: true, pluginClass, moduleName,
      channels: channels.map((c) => ({ name: c.name, kind: c.kind, methods: c.methods })),
      surface: { channels: channels.map((c) => ({ ...c })), nativeCalls: surface.nativeCalls.length },
      written: outFiles,
      error: stubOk ? null : '降级桩未包含 UnimplementedError/capability 或通道名',
    });
  }
  results.push(...t3Results);

  // 联邦 hub 没有现成 ohos 实现：不能在主包生成桥接，必须新建 <name>_ohos。
  for (const pkg of federatedT2) {
    const act = (pkg.actions ?? []).find((a) => a.op === 'create-ohos-implementation-package');
    results.push({
      package: pkg.package,
      type: 'T2',
      protocol: 'needs-ohos-package',
      ok: false,
      action: act ?? null,
      error: `联邦 hub：需新建 ${act?.dependency ?? `${pkg.package}_ohos`} 实现包并 patch 主包 pubspec；不能在主包生成桥接`,
    });
  }

  const curatedCount = results.filter((r) => r.protocol === 'curated-adapter').length;
  // 豁免项（no-ohos-runtime）不产出桩，也不该计入"必须生成"的分母，
  // 否则 Gate 永远无法打开。可执行项 = 需要真生成桩或已由适配资产覆盖的 T3。
  const t3ExemptedCount = t3Results.filter((r) => r.exempted === true).length;
  const t3Actionable = t3Results.filter((r) => r.exempted !== true);
  const t3OkCount = t3Actionable.filter((r) => r.ok).length;
  const t3Ok = t3GateOpen(t3Actionable.length, t3OkCount);
  const allOpen = results.every((r) => r.ok) && t3Ok;
  const gapCount = results.reduce((n, r) => n + (r.mappings ?? []).filter((x) => x.level === 'L3').length, 0);
  // 按协议汇总：一个工程里三种协议可以共存，混在一起报"生成了 N 个"会掩盖分布
  const byProtocol = {};
  for (const r of results) {
    const k = r.protocol ?? 'unknown';
    byProtocol[k] = (byProtocol[k] ?? 0) + 1;
  }

  const payload = {
    schema: 'flutter-ohos-expert/gen-bridge@1',
    ok: true,
    generatedAt: new Date().toISOString(),
    apiIndexDir,
    indexProvenance,
    projectDir,
    t2Count: t2.length,
    federatedT2Count: federatedT2.length,
    t3Count: t3.length,
    t3Generated: t3OkCount,
    t3Exempted: t3ExemptedCount,
    generatedCount: results.filter((r) => r.ok).length,
    curatedAdapterCount: curatedCount,
    l3Gaps: gapCount + t3OkCount,
    byProtocol,
    gate: {
      id: 'Gate3',
      name: '桥接生成',
      open: allOpen,
      reason: allOpen
        ? `骨架校验全通过；L3 缺口 ${gapCount + t3OkCount} 条（含 T3 降级桩 ${t3OkCount} 个；缺口是结论，不是失败）`
          + (curatedCount ? `；已实测适配资产 ${curatedCount} 个（不重复生成）` : '')
          + (t3ExemptedCount ? `；${t3ExemptedCount} 个包判定与 OHOS 运行期无关（platform-exclusive）` : '')
        : `有 ${results.filter((r) => !r.ok).length} 个插件生成产物未通过骨架校验`
          + (federatedT2.length ? `；${federatedT2.length} 个联邦 hub 需新建 <name>_ohos 实现包` : '')
          + (t3Ok ? '' : `；T3 包 ${t3.length} 个${t3ExemptedCount ? `（${t3ExemptedCount} 个已豁免）` : ''}，可执行 ${t3Actionable.length} 个，只生成 ${t3OkCount} 个`),
      nextAction: allOpen
        ? '进入阶段 4：node scripts/build.mjs --project . --stage all'
        : 'T3 包必须生成降级桩：检查插件 Dart 源码里的 MethodChannel 是否可提取；其余失败看 results[].gate.checks 的 failures 编号',
    },
    results,
    // 3a 的完整产物随主输出一起落盘，便于逐条复核
    surface: surfaceBundle,
    // 「能力缺失」错误码清单：设备验证阶段据此把 PlatformException 归为 UNSUPPORTED
    notSupportedCodes: notSupportedAll,
  };

  // 单独落一份码表，给 verify_device 的 UNSUPPORTED 归类用
  try {
    await writeJson(path.join(outDir, 'not-supported-codes.json'), {
      schema: 'flutter-ohos-expert/not-supported-codes@1',
      generatedAt: new Date().toISOString(),
      source: '插件 Dart 源码 lib/**/*.dart 中的字面量（非手写，避免编造 Dart 认不出的码）',
      total: notSupportedAll.length,
      codes: notSupportedAll,
    });
  } catch { /* 码表是旁证，写失败不该让生成失败 */ }

  await emit(payload, { outPath: path.join(outDir, ARTIFACTS.nativeSurface), exitCode: 0 });
}

function camel(s) {
  return String(s).split(/[_\-\s]+/).filter(Boolean)
    .map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join('');
}

/**
 * 把标识符拆成语义词根，用于锚表匹配。
 *   getPlatformVersion → ['get','platform','version']
 *   set_flash_mode     → ['set','flash','mode']
 * 只保留长度 >= 4 的词根 —— get/set/on/off 这类过短词在锚表文本里遍地都是，
 * 参与匹配会让绑定退化成"随机命中"。
 */
export function splitWords(identifier) {
  const parts = String(identifier)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 4);
  return parts;
}

/**
 * 把 Dart 方法绑定到 nativeCall 映射结论。
 *
 * ★ 这条策略被负向测试推翻过一次，现在的形态是第二版：
 *
 *   v1（错的）：方法名任一词根出现在锚表文本里就算命中。
 *     结果 `doSomethingWeird` 因为 `something` 匹配失败而先被扫到别的锚，
 *     实测把 `setTorch` 挤成了 unbound —— **绑错比不绑贵得多**。
 *
 *   v2（现在）：**强信号优先，弱信号一律不绑**。
 *     · 方法名与"锚表 id / Android API 名 / 平台类名"有词面交集 → 强信号，绑
 *     · 仅与 note 文本有交集 → 弱信号，**不绑**（note 是给人读的说明，词面太泛）
 *     · 无任何交集 → L3 缺口，进缺口清单
 *   宁可留一条能数出来的缺口，也不生成一条"看起来对、跑了错"的代码。
 */
export function bindMethodsToMappings(dartMethods, mappings) {
  const used = new Set();
  const out = [];

  // ① 一对一：唯一方法 + 唯一映射。
  //    ★ 但不能无条件绑。反例（被负向测试抓到）：
  //      插件只有一个方法 `foo`，Android 侧只有一处 setTorchMode 调用，
  //      无条件绑定会把 `foo` 生成成"开关手电筒"—— 编译通过、行为荒谬。
  //      所以一对一也必须过强信号检查；过不了就是缺口。
  if (dartMethods.length === 1 && mappings.length === 1) {
    const roots0 = splitWords(dartMethods[0].method);
    const strong0 = new Set([
      ...splitWords(String(mappings[0].anchorId ?? '').replace(/^A-/, '').replace(/-/g, ' ')),
      ...splitWords(String(mappings[0].api ?? '')),
      ...(String(mappings[0].androidMeaning ?? '').match(/[A-Za-z][A-Za-z0-9_.]{3,}/g) ?? []).flatMap((x) => splitWords(x)),
    ]);
    if (roots0.some((r) => strong0.has(r))) {
      out.push({ method: dartMethods[0].method, mapping: mappings[0], isStream: false, bindSignal: '一对一且词根命中' });
      return out;
    }
    // 落到下面的通用流程，统一产出 L3 缺口
  }

  // ② 先按强信号给每个方法找候选，再统一贪心分配
  const strongOf = (mp) => {
    const parts = [];
    if (mp.anchorId) parts.push(...splitWords(mp.anchorId.replace(/^A-/, '').replace(/-/g, ' ')));
    if (mp.api) parts.push(...splitWords(mp.api));
    if (mp.androidMeaning) {
      // androidMeaning 里的英文标识符才是强信号；中文说明不算
      const idents = String(mp.androidMeaning).match(/[A-Za-z][A-Za-z0-9_.]{3,}/g) ?? [];
      for (const id of idents) parts.push(...splitWords(id));
    }
    return new Set(parts);
  };

  const strongSets = mappings.map(strongOf);

  for (const dm of dartMethods) {
    // ★ 必须先按 camelCase / snake_case 拆词，再比对。
    //   直接 toLowerCase() 会得到 "getplatformversion" 这一个长词，
    //   与锚表里的 platform / version 永远匹配不上。
    const roots = splitWords(dm.method);
    let best = -1;
    let bestScore = 0;

    for (let i = 0; i < mappings.length; i += 1) {
      if (used.has(i)) continue;
      const hits = roots.filter((r) => strongSets[i].has(r)).length;
      // 至少要有 1 个强信号词根命中；同分取先出现的（锚表顺序即优先级）
      if (hits > bestScore) { bestScore = hits; best = i; }
    }

    if (best >= 0 && bestScore > 0) {
      used.add(best);
      out.push({ method: dm.method, mapping: mappings[best], isStream: false, bindSignal: `词根命中 ${bestScore} 个` });
    } else {
      out.push({
        method: dm.method,
        mapping: {
          api: null,
          anchorId: null,
          level: 'L3',
          confidence: 'none',
          targets: [],
          note: `未能把方法 ${dm.method} 与任何 Android 系统调用建立绑定（无源码级调用图，且词面无强信号交集）。按纪律判 L3，不猜。`,
          gap: { kind: 'unbound-method', method: dm.method },
        },
        isStream: false,
        bindSignal: '无强信号',
      });
    }
  }
  return out;
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('gen_bridge', mainFn);
