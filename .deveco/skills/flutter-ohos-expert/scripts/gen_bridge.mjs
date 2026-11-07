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
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
  ARTIFACTS, main, emit, parseArgs, readText, readJson, writeJson,
  exists, isDir, isFile, walk, ensureDir, recordProvenance,
} from './shared/utils.mjs';

// ─────────────────────────────────────────────────────────────
// 一、ArkTS 契约常量（改这里必须同步改 references/arkts-bridge-contract.md）
// ─────────────────────────────────────────────────────────────

/** embedding har 的对外包名。❌ 不是 `@hw/flutter-bridge`，那个包不存在。 */
export const FLUTTER_OHOS_PKG = '@ohos/flutter_ohos';

/** L2 近似映射的强制标记。device-verifier 与 build-fixer 都靠这个字符串定位。 */
export const TODO_MARK = '// TODO(bridge)';

/** L3 无映射时抛的错类型，必须带能力名，否则真机上又是一条无信息的 MissingPluginException。 */
export const UNIMPLEMENTED_ERROR = 'UnimplementedError';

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
    requiresAbility: false,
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
 * 从 Dart 源码提取通道名与**方法清单**。
 *
 * 为什么方法清单必须来自 Dart 侧而不是 Android 侧：
 *   Dart 是**发起方**，`invokeMethod('xxx')` 的字符串就是契约本身。
 *   Android 侧的 when(call.method) 只是实现，可能漏分支。
 *   以 Dart 为准，能保证生成的方法集合**完整覆盖 Dart 的调用面**。
 */
export function extractDartSurface(text) {
  const chans = [];
  const methods = new Map(); // channelName -> Set(methodName)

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
  const resolveConst = (tok) => (tok ? strConsts.get(tok) ?? null : null);

  // 通道声明：`MethodChannel('name')` / `EventChannel('name')` / `BasicMessageChannel('name', ...)`
  const chRe = /\b(MethodChannel|EventChannel|BasicMessageChannel)\s*\(\s*['"]([^'"]+)['"]/g;
  while ((m = chRe.exec(text)) !== null) {
    chans.push({ kind: m[1], name: m[2], index: m.index });
  }

  // 变量名 → 通道名（`static const _ch = MethodChannel('a/b')`）
  const varToChan = new Map();
  const varRe = /(?:final|const|var|late\s+final)?\s*(?:static\s+)?(?:final\s+)?([A-Za-z_$][\w$]*)\s*=\s*(?:const\s+)?(MethodChannel|EventChannel|BasicMessageChannel)\s*\(\s*['"]([^'"]+)['"]/g;
  while ((m = varRe.exec(text)) !== null) {
    varToChan.set(m[1], { kind: m[2], name: m[3] });
  }

  // ── 标识符形态（通道名在常量里）──
  // (a) 变量 = 通道(标识符)：`static const MethodChannel _channel = MethodChannel(_channelName)`
  const varIdentRe = /([A-Za-z_$][\w$]*)\s*=\s*(?:const\s+)?(MethodChannel|EventChannel|BasicMessageChannel)\s*(?:<[^>]*>)?\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
  while ((m = varIdentRe.exec(text)) !== null) {
    const name = resolveConst(m[3]);
    if (!name) continue; // 解析不到常量就不猜，留给人工
    varToChan.set(m[1], { kind: m[2], name });
    chans.push({ kind: m[2], name, index: m.index, viaConst: m[3] });
  }

  // (b) 裸用法：`MethodChannel(_channelName)` 直接出现在表达式里
  const bareIdentRe = /(?<![A-Za-z0-9_$.])(MethodChannel|EventChannel|BasicMessageChannel)\s*(?:<[^>]*>)?\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
  while ((m = bareIdentRe.exec(text)) !== null) {
    const name = resolveConst(m[2]);
    if (!name) continue;
    chans.push({ kind: m[1], name, index: m.index, viaConst: m[2] });
  }

  // 去重：同一个通道可能被上面多条规则同时命中
  const seen = new Set();
  const dedupChans = [];
  for (const c of chans) {
    const k = `${c.kind}::${c.name}`;
    if (seen.has(k)) continue;
    seen.add(k);
    dedupChans.push(c);
  }
  chans.length = 0;
  chans.push(...dedupChans);

  // 方法调用：`_ch.invokeMethod<T>('name'` / `_ch.invokeMethod('name'`
  const callRe = /([A-Za-z_$][\w$]*)\s*\.\s*invokeMethod\s*(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]/g;
  while ((m = callRe.exec(text)) !== null) {
    const chan = varToChan.get(m[1]);
    if (!chan) continue;
    if (!methods.has(chan.name)) methods.set(chan.name, new Set());
    methods.get(chan.name).add(m[2]);
  }

  // 方法名在常量里：`_channel.invokeMethod(_nativeEventEnableTorch)`
  const callIdentRe = /([A-Za-z_$][\w$]*)\s*\.\s*invokeMethod\s*(?:<[^>]*>)?\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
  while ((m = callIdentRe.exec(text)) !== null) {
    const chan = varToChan.get(m[1]);
    const meth = resolveConst(m[2]);
    if (!chan || !meth) continue;
    if (!methods.has(chan.name)) methods.set(chan.name, new Set());
    methods.get(chan.name).add(meth);
  }

  // 链式一次性写法：`MethodChannel('x').invokeMethod('y')` —— 补充捕获
  const inlineRe = /(MethodChannel|EventChannel|BasicMessageChannel)\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*invokeMethod\s*(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]/g;
  while ((m = inlineRe.exec(text)) !== null) {
    if (!methods.has(m[2])) methods.set(m[2], new Set());
    methods.get(m[2]).add(m[3]);
  }

  return { chans, varToChan, methods };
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
  const isProductPath = (f) => !/[\\/](example|test|integration_test|build|node_modules)[\\/]/.test(f);
  const productFiles = files.filter(isProductPath);

  const dartFiles = productFiles.filter((f) => f.endsWith('.dart') && /[\\/]lib[\\/]/.test(f));
  const nativeFiles = productFiles.filter((f) => /[\\/]android[\\/]/.test(f));

  // ── Dart 侧：通道 + 方法 ──
  const channels = new Map(); // name -> {name, kind, file, line, methods:Set}
  for (const f of dartFiles) {
    const text = await readText(f);
    if (text == null) continue;
    const { chans, methods } = extractDartSurface(text);
    for (const c of chans) {
      if (!channels.has(c.name)) {
        const line = text.slice(0, c.index).split('\n').length;
        channels.set(c.name, {
          name: c.name,
          kind: c.kind,
          file: path.relative(relBase, f),
          line,
          methods: new Set(),
        });
      }
    }
    for (const [name, set] of methods) {
      if (!channels.has(name)) {
        channels.set(name, { name, kind: 'MethodChannel', file: path.relative(relBase, f), line: null, methods: new Set() });
      }
      for (const mm of set) channels.get(name).methods.add(mm);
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
    pluginClass, moduleName, channels, mappings, needsAbility, packageName,
  } = cfg;

  const methodChannels = channels.filter((c) => c.kind !== 'EventChannel');
  const eventChannels = channels.filter((c) => c.kind === 'EventChannel');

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
  const implsPlanned = ['FlutterPlugin', 'MethodCallHandler'];
  if (needsAbility) implsPlanned.push('AbilityAware');
  if (eventChannels.length) implsPlanned.push('StreamHandler');

  const core = new Set(['FlutterPlugin', 'FlutterPluginBinding', 'MethodCall', 'MethodResult', 'MethodChannel']);
  if (eventChannels.length) { core.add('EventChannel'); core.add('EventSink'); core.add('StreamHandler'); core.add('Any'); }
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
  L.push(`/** ${pluginClass} — 鸿蒙侧桥接实现 */`);
  L.push(`export default class ${pluginClass} implements ${impls.join(', ')} {`);

  // ── 字段 ──
  for (const c of methodChannels) L.push(`  private ${fieldOf(c.name)}: MethodChannel | null = null;`);
  for (const c of eventChannels) L.push(`  private ${fieldOf(c.name)}: EventChannel | null = null;`);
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
    L.push(`    this.${fieldOf(c.name)} = new MethodChannel(binding.getBinaryMessenger(), '${c.name}');`);
    // ★ 传 this，不传 this.bind 包装 —— 包装后 getUniqueClassName 在 handler 上失效
    L.push(`    this.${fieldOf(c.name)}.setMethodCallHandler(this);`);
  }
  for (const c of eventChannels) {
    L.push(`    this.${fieldOf(c.name)} = new EventChannel(binding.getBinaryMessenger(), '${c.name}');`);
    L.push(`    this.${fieldOf(c.name)}.setStreamHandler(this);`);
  }
  L.push(`  }`);
  L.push('');

  // ── onDetachedFromEngine ──
  L.push(`  onDetachedFromEngine(binding: FlutterPluginBinding): void {`);
  for (const c of methodChannels) {
    L.push(`    if (this.${fieldOf(c.name)} != null) {`);
    L.push(`      // ★ 必须解绑。不置 null 的话引擎重建后旧 handler 仍挂在 messenger 上，`);
    L.push(`      //   表现是"热重载后同一方法被处理两次"。`);
    L.push(`      this.${fieldOf(c.name)}.setMethodCallHandler(null);`);
    L.push(`      this.${fieldOf(c.name)} = null;`);
    L.push(`    }`);
  }
  for (const c of eventChannels) {
    L.push(`    if (this.${fieldOf(c.name)} != null) {`);
    L.push(`      this.${fieldOf(c.name)}.setStreamHandler(null);`);
    L.push(`      this.${fieldOf(c.name)} = null;`);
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

  // ── onMethodCall ──
  // 收集所有方法名（Dart 侧 invokeMethod 的字面量，权威）
  const allMethods = [];
  for (const c of methodChannels) {
    for (const meth of c.methods ?? []) allMethods.push({ channel: c.name, method: meth });
  }

  L.push(`  onMethodCall(call: MethodCall, result: MethodResult): void {`);
  L.push(`    // ★ 参数取值纪律：call.argument(key) 只接受 Map / 普通 Object。`);
  L.push(`    //   传其他类型会抛 ClassCastException（MethodCall.ets:56，未文档化）。`);
  if (!allMethods.length) {
    L.push(`    // Dart 侧未发现任何 invokeMethod 字面量：本通道可能只做事件推送。`);
    L.push(`    result.notImplemented();`);
  } else {
    let first = true;
    for (const { method } of allMethods) {
      const mp = mappings.find((x) => x.methodHint === method) ?? null;
      L.push(`    ${first ? 'if' : '} else if'} (call.method === '${method}') {`);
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
        L.push(`      result.error('${UNIMPLEMENTED_ERROR}', 'capability not migrated: ${cap}', { capability: '${cap}', method: '${method}' });`);
      }
    }
    L.push(`    } else {`);
    L.push(`      result.notImplemented();`);
    L.push(`    }`);
  }
  L.push(`  }`);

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

/** 通道名 → 合法 ArkTS 字段名（去斜杠点号，保证唯一）。 */
export function fieldOf(channelName) {
  const clean = String(channelName).replace(/[^A-Za-z0-9_$]/g, '_');
  return `ch_${clean}`.replace(/__+/g, '_');
}

/** Kit 名 → import 别名（Kit 导入形如 `import { camera } from '@kit.CameraKit'`）。 */
export function kitAlias(kit, module) {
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
export function checkGate3({ generated, pluginClass, mappings, surface }) {
  const failures = [];
  const checks = [];

  const ets = generated.pluginEts;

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
  const thisCall = /setMethodCallHandler\s*\(\s*this\s*\)/.test(ets);
  const okC3 = !bindCall && (thisCall || !/MethodChannel/.test(ets));
  checks.push({ id: 'C3', name: 'setMethodCallHandler(this) 传实例本身', pass: okC3,
    detail: bindCall ? '发现 .bind(...) 包装' : (thisCall ? '传 this' : '无 MethodChannel') });
  if (!okC3) failures.push('C3');

  // C4 onMethodCall 签名
  const okC4 = /onMethodCall\s*\(\s*call\s*:\s*MethodCall\s*,\s*result\s*:\s*MethodResult\s*\)\s*:\s*void/.test(ets);
  checks.push({ id: 'C4', name: 'onMethodCall(call: MethodCall, result: MethodResult): void', pass: okC4,
    detail: okC4 ? '签名正确' : '签名不符（禁止 Promise<any> 形态）' });
  if (!okC4) failures.push('C4');

  // C5 解绑
  const okC5 = /setMethodCallHandler\s*\(\s*null\s*\)/.test(ets);
  checks.push({ id: 'C5', name: 'onDetachedFromEngine 里 setMethodCallHandler(null)', pass: okC5,
    detail: okC5 ? '已解绑' : '缺少解绑，引擎重建后 handler 悬挂' });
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
  const syntax = checkArktsSyntax(ets);
  checks.push({ id: 'C9', name: 'ArkTS 语法可被解析（DevEco 内置 TS parser）', pass: syntax.ok,
    detail: syntax.ok ? `${syntax.statements} 个顶层语句，0 个语法错误` : `${syntax.count} 个语法错误：${syntax.errors.map((e) => `L${e.line} ${e.message}`).join(' | ')}` });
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
  const channelCount = (surface?.channels ?? []).length;
  const pigeonChannels = (surface?.channels ?? []).filter((c) => c.kind === 'BasicMessageChannel');
  const okC10 = channelCount === 0 || mappings.length > 0;
  checks.push({
    id: 'C10',
    name: '提取到通道时，方法级映射不得为空',
    pass: okC10,
    detail: okC10
      ? (channelCount === 0 ? '未提取到通道（T3 空实现路径）' : `${channelCount} 个通道 / ${mappings.length} 条映射`)
      : `提取到 ${channelCount} 个通道但 0 条方法映射`
        + (pigeonChannels.length ? `；其中 ${pigeonChannels.length} 个是 Pigeon(BasicMessageChannel)，需 StandardMessageCodec 的 ArkTS 实现，不能套 MethodChannel 模板` : ''),
  });
  if (!okC10) failures.push('C10');

  return { open: failures.length === 0, checks, failures };
}

/**
 * 用 DevEco Studio 内置的 TypeScript 编译器做 ArkTS 语法解析。
 *
 * 环境相关，所以做成"找不到就 skip 而不是 fail"：
 *   · 装了 DevEco 的机器 → 真校验
 *   · CI / 无 DevEco 的机器 → skip，并在 detail 里写明原因
 * 这不是放水：语法错误在阶段 4 的 hvigor 构建里必然暴露，
 * 这里只是把发现时机提前到生成后第 0 轮。
 */
export function checkArktsSyntax(code) {
  const candidates = [
    '/Applications/DevEco-Studio.app/Contents/tools/hvigor/hvigor/node_modules/',
    '/Applications/DevEco-Studio.app/Contents/tools/ohpm/node_modules/',
    '/Applications/DevEco-Studio.app/Contents/tools/hvigor/hvigor-ohos-plugin/node_modules/',
  ];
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
  if (!ts) {
    // 尝试普通 require（可能装了全局 typescript）
    try { ts = req('typescript'); usedPath = 'node_modules'; } catch { /* ignore */ }
  }
  if (!ts) {
    return { ok: true, skipped: true, statements: 0, reason: '未找到 typescript（未装 DevEco Studio）。语法校验跳过，由阶段 4 的 hvigor 构建兜底。' };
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
 * 在插件 pubspec.yaml 的 flutter.plugin.platforms 下追加 ohos 段。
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
 */
export function patchPubspec(text, { pluginClass, packageName }) {
  const lines = text.split(/\r?\n/);
  const indentOf = (s) => s.match(/^\s*/)[0].length;

  // ── 1) 定位 platforms 段 ──
  let platformsIndent = -1;
  let platformsStart = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*platforms\s*:/.test(lines[i])) {
      platformsIndent = indentOf(lines[i]);
      platformsStart = i;
      break;
    }
  }
  if (platformsStart < 0) {
    // 没有 platforms 段说明这压根不是插件包（或是模板还没长出来），不改。
    return { text, inserted: false, alreadyPresent: false, reason: '无 flutter.plugin.platforms 段' };
  }

  // ── 2) platforms 段边界 ──
  let platformsEnd = lines.length;
  for (let i = platformsStart + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    if (indentOf(lines[i]) <= platformsIndent) { platformsEnd = i; break; }
  }

  const childIndent = platformsIndent + 2;
  const fieldIndent = childIndent + 2;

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
      const key = line.trim().match(/^([A-Za-z0-9_-]+)\s*:/)?.[1] ?? null;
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
    if (src) {
      for (let i = src.start + 1; i < src.end; i += 1) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed === '') continue; // 段内空行不留，避免补齐字段落到空行之后
        const ind = indentOf(line);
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
        body.push(line); // 其余字段（dartPluginClass / ffiPlugin 等）原样保留
      }
    }
    // ★ 补齐顺序固定为 package 在前、pluginClass 在后，与 Dart 侧模板一致
    if (!wrotePackage) body.unshift(`${' '.repeat(fieldIndent)}package: ${packageName}`);
    if (!wroteClass) body.push(`${' '.repeat(fieldIndent)}pluginClass: ${pluginClass}`);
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
  }

  return cases;
}

async function mainFn() {
  const args = parseArgs();
  const triagePath = args.triage ?? args._[0];
  const graphPath = args.graph ?? null;
  const apiIndexDir = args['api-index'] ?? path.join(
    path.dirname(new URL(import.meta.url).pathname),
    '..', 'references', 'capability-map', 'api-index',
  );
  const outDir = args.out ?? '.flutter-ohos';
  const writeTo = args.write === true || args.write === 'true';
  const selfTest = args['self-test'] === true;

  // ── 自检模式：只验锚表，不碰项目 ──
  if (selfTest) {
    const index = createIndex(apiIndexDir);
    const results = [];
    const bindCases = runBindSelfTest();
    let bad = 0;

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

    await emit({
      schema: 'flutter-ohos-expert/gen-bridge-selftest@1',
      ok: bad === 0 && bindCases.every((c) => c.pass),
      anchors: ANCHORS.length,
      assertions: results.length,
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
      results,
    }, { exitCode: (bad === 0 && bindCases.every((c) => c.pass)) ? 0 : 2 });
    return;
  }

  if (!triagePath) {
    await emit({
      schema: 'flutter-ohos-expert/gen-bridge@1',
      ok: false,
      error: '缺少 --triage 参数。先跑 triage_plugins.mjs 产出 triage.json',
      usage: 'node scripts/gen_bridge.mjs --triage .flutter-ohos/triage.json [--graph .flutter-ohos/project-graph.json] [--api-index <dir>] [--out .flutter-ohos] [--write]',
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
  const pkgDirOf = (name) => {
    const p = (graph?.packages ?? []).find((x) => x.name === name);
    return p?.srcDir ?? null;
  };

  const index = createIndex(apiIndexDir);

  const t2 = (triage.packages ?? []).filter((p) => p.type === 'T2');
  const results = [];
  let surfaceBundle = { packages: [] };
  // 「能力缺失」错误码汇总。来源是插件的 Dart 源码（唯一可信来源），
  // 供设备验证阶段把 PlatformException 归类成 UNSUPPORTED 而不是 FAIL。
  const notSupportedAll = [];

  for (const pkg of t2) {
    const srcDir = pkgDirOf(pkg.package);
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
        const childDir = pkgDirOf(child);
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

    // ── 3c 生成 ──
    const pluginEts = renderPlugin({
      pluginClass,
      moduleName,
      channels: surface.channels,
      mappings: bound.map((b) => ({ ...b.mapping, methodHint: b.method, streamHint: b.isStream })),
      needsAbility,
      packageName: pkg.package,
    });

    const generated = {
      pluginEts,
      indexEts: renderIndexEts(pluginClass),
      ohPackage: renderOhPackage(moduleName),
      hvigorfile: renderHvigorfile(),
      buildProfile: renderBuildProfile(),
      moduleJson5: renderModuleJson5(moduleName),
    };

    const gate = checkGate3({
      generated,
      pluginClass,
      mappings: bound.map((b) => ({ ...b.mapping, method: b.method })),
      surface,
    });

    // ── 落盘（--write 才写）──
    const outFiles = [];
    if (writeTo) {
      const ohosDir = path.join(srcDir, 'ohos');
      const pluginDir = path.join(ohosDir, 'src/main/ets/components/plugin');
      await ensureDir(pluginDir);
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

      // pubspec 补丁
      // ★ 只在内容真的变了才写盘：写盘会改 mtime，进而触发不必要的 pub get。
      //   patchPubspec 现在是幂等的，重复跑得到同一份文本。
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

      // ★ 记录归属：eval_report 的「人工修复数」靠它区分 agent 写盘与人手改动。
      //   不记的话所有改动都会被算成人工修复（缺记录按保守侧判），指标直接失去意义。
      //   ★ 落点必须是**工程**的 .flutter-ohos（eval_report 从那里读），
      //     不是 srcDir —— srcDir 是插件源码目录（如 plugins/torch_light），
      //     写到那儿评测脚本永远看不见，等于没记。
      try {
        await recordProvenance(path.resolve(outDir), 'gen_bridge', outFiles);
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
      pluginClass,
      moduleName,
      needsAbility,
      surface: {
        channels: surface.channels.map((c) => ({ name: c.name, kind: c.kind, methods: c.methods })),
        nativeCalls: surface.nativeCalls.length,
        permissions: surface.permissions,
      },
      mappings: bound.map((b) => ({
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

  const allOpen = results.every((r) => r.ok);
  const gapCount = results.reduce((n, r) => n + (r.mappings ?? []).filter((x) => x.level === 'L3').length, 0);

  const payload = {
    schema: 'flutter-ohos-expert/gen-bridge@1',
    ok: true,
    generatedAt: new Date().toISOString(),
    apiIndexDir,
    t2Count: t2.length,
    generatedCount: results.filter((r) => r.ok).length,
    l3Gaps: gapCount,
    gate: {
      id: 'Gate3',
      name: '桥接生成',
      open: allOpen,
      reason: allOpen
        ? `骨架校验全通过；L3 缺口 ${gapCount} 条（缺口是结论，不是失败）`
        : `有 ${results.filter((r) => !r.ok).length} 个插件生成产物未通过骨架校验`,
      nextAction: allOpen
        ? '进入阶段 4：node scripts/build.mjs --project . --stage all'
        : '看 results[].gate.checks 里 failures 的编号，按 references/arkts-bridge-contract.md 修模板',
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

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) main('gen_bridge', mainFn);