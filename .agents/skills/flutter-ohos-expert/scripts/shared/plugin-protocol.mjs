/**
 * 插件桥接协议识别（纯函数，零依赖，不读网络）
 *
 * 为什么必须识别协议，而不是统统按 MethodChannel 处理：
 *   这三种协议在鸿蒙侧的实现形态**完全不同**，套错模板的后果是"编译通过、真机不可用"
 *   —— 正是本 Skill 声称要消灭的那类失败。
 *
 *   | 协议 | 鸿蒙侧载体 | pubspec 声明 | 产物 |
 *   |---|---|---|---|
 *   | MethodChannel / EventChannel | ArkTS 类（pluginClass） | `pluginClass` | har |
 *   | Pigeon（BasicMessageChannel） | ArkTS 类（pluginClass） | `pluginClass` | har |
 *   | FFI | C/C++ 原生库（CMake 编译） | **`ffiPlugin: true`** | .so |
 *
 *   FFI 尤其不能套 MethodChannel：它根本没有 `pluginClass`（两者在 pubspec 里互斥），
 *   鸿蒙侧是 `externalNativeOptions` 指向的 CMake 工程，编出 `lib<name>.so` 供
 *   `DynamicLibrary.open('lib<name>.so')` 加载。
 *
 * 一手依据（本机实测，见 references/criteria-sources.md）：
 *   · pubspec 契约：flutter_tools/templates/plugin_shared/pubspec.yaml.tmpl 第 63–66 行
 *     `ohos:\n  ffiPlugin: true`；同文件 102–105 行是 pluginClass 版本，二者分属
 *     `withFfiPluginHook` / `withPlatformChannelPluginHook` 两个互斥分支。
 *   · 类型校验：platform_plugins.dart:721–726 `OhosPlugin.validate()`
 *     => `pluginClass is String || dartPluginClass is String || ffiPlugin == true || defaultPackage is String`
 *     （注意是 `||`：ffiPlugin 单独成立即可，不要求 pluginClass）。
 *   · 目录契约：flutter_tools/templates/plugin_ffi/ohos.tmpl/ 六个文件，
 *     build-profile.json5 里 `buildOption.externalNativeOptions.path = "../src/CMakeLists.txt"`。
 *   · Dart 侧加载：plugin_ffi/lib/projectName.dart.tmpl 已有
 *     `if (Platform.isAndroid || Platform.isLinux || Platform.isOhos) return DynamicLibrary.open('lib$_libName.so');`
 *     —— 即 ohos 与 linux 共用 `lib<x>.so` 命名，**不需要**改 Dart 代码。
 *   · Pigeon 线格式：pub-cache 里 image_picker_android-0.8.13+25/lib/src/messages.g.dart
 *     通道名 `dev.flutter.pigeon.image_picker_android.ImagePickerApi.pickImages$suffix`
 *     （**每方法一个通道**），回包 `[value]` / `[code, message, details]`。
 *   · codec 类型集：flutter.har 内 StandardMessageCodec.ets 只有
 *     NULL/TRUE/FALSE/INT32/INT64/BIGINT/FLOAT64/STRING/UINT8_ARRAY/INT32_ARRAY/
 *     INT64_ARRAY/FLOAT64_ARRAY/LIST/MAP/FLOAT32_ARRAY —— 没有自定义类型，
 *     所以 Pigeon 的结构体在 ArkTS 侧只能表达为 **Map**。
 */

/** 协议常量。 */
export const PROTOCOL = {
  FFI: 'ffi',
  PIGEON: 'pigeon',
  METHOD_CHANNEL: 'method-channel',
  EVENT_CHANNEL: 'event-channel',
  DART_ONLY: 'dart-only',       // dartPluginClass / dart-only 实现，无原生代码
  NONE: 'none',                 // 判不出，需人工
};

/** pubspec 的 platforms.<plat> 里哪些键说明它是 FFI 插件。 */
export function isFfiPlatform(platformEntry) {
  if (!platformEntry || typeof platformEntry !== 'object') return false;
  // YAML 里 `ffiPlugin: true` 解析后是字符串 'true'（本仓库的轻量解析器统一按字符串出）。
  const v = platformEntry.ffiPlugin;
  return v === true || v === 'true' || v === 'True';
}

/**
 * 从包元数据判定协议。**只看结构化证据，不猜。**
 *
 * @param {object} pkg scan_project 产出的包记录
 *   { pluginPlatforms, dirs, ffiSites?, pigeonChannels?, channels? }
 * @param {object} opts
 *   pigeonChannels: 该包提取到的 BasicMessageChannel 通道（来自 native-surface）
 *   methodChannels: 该包提取到的 MethodChannel / EventChannel
 * @returns {{protocol:string, why:string, evidence:string[]}}
 */
export function detectProtocol(pkg, opts = {}) {
  const evidence = [];
  const platforms = pkg?.pluginPlatforms ?? {};
  const pigeonChannels = opts.pigeonChannels ?? [];
  const methodChannels = opts.methodChannels ?? [];

  // ── ① ffiPlugin 声明：最强证据，直接定案 ──
  // 任一声明了 ffiPlugin: true 的平台都说明这个包的实现方式是 FFI。
  // 不限于 ohos —— android 写 ffiPlugin 而 ohos 未声明的包，鸿蒙化时同样应该走 FFI。
  const ffiPlatforms = Object.keys(platforms).filter((k) => isFfiPlatform(platforms[k]));
  if (ffiPlatforms.length) {
    evidence.push(`pubspec 声明 ffiPlugin: true（平台 ${ffiPlatforms.join('/')}）`);
    return {
      protocol: PROTOCOL.FFI,
      why: 'pubspec 显式声明 ffiPlugin，鸿蒙侧必须编原生 .so，不能生成 ArkTS 桥接类',
      evidence,
    };
  }

  // ── ② Dart 侧 DynamicLibrary 加载：次强证据 ──
  // 有些 FFI 包（尤其手写的）不写 ffiPlugin，直接在 Dart 里 open 动态库。
  // 这类必须检出，否则会判成"无原生实现"→ T1 → 什么都不做 → 真机 UnsupportedError。
  if (Array.isArray(pkg?.ffiSites) && pkg.ffiSites.length) {
    evidence.push(`Dart 侧 ${pkg.ffiSites.length} 处 DynamicLibrary 调用（首处 ${pkg.ffiSites[0].file}:${pkg.ffiSites[0].line}）`);
    return {
      protocol: PROTOCOL.FFI,
      why: 'Dart 侧直接 DynamicLibrary.open/process，需 OHOS 交叉编译产物；未声明 ffiPlugin 也要按 FFI 处理',
      evidence,
    };
  }

  // ── ③ Pigeon：BasicMessageChannel 且通道名带 dev.flutter.pigeon 前缀 ──
  // 判据用**通道名前缀**而不是"有 BasicMessageChannel"：自研 codec 也会用 BasicMessageChannel，
  // 但它不一定遵循 Pigeon 的 [value]/[code,message,details] 线格式，不能套 Pigeon 模板。
  const isPigeon = (c) => /^dev\.flutter\.pigeon\./.test(String(c?.name ?? c?.channel ?? ''));
  const pigeonHits = (pigeonChannels.length ? pigeonChannels : (opts.allChannels ?? [])).filter(isPigeon);
  if (pigeonHits.length) {
    evidence.push(`${pigeonHits.length} 个 dev.flutter.pigeon.* 通道（首处 ${pigeonHits[0].name ?? pigeonHits[0].channel}）`);
    return {
      protocol: PROTOCOL.PIGEON,
      why: 'Pigeon 协议：每方法一个 BasicMessageChannel，回包 [value] 或 [code,message,details]；'
        + '鸿蒙侧要用 BasicMessageChannel + StandardMessageCodec，不能套 MethodChannel 的 onMethodCall 模板',
      evidence,
    };
  }

  // ── ④ 普通通道 ──
  const hasEvent = (opts.allChannels ?? methodChannels).some((c) => c?.kind === 'EventChannel');
  if (methodChannels.length || hasEvent) {
    evidence.push(`${methodChannels.length} 个 Method/BasicMessage 通道${hasEvent ? '（含 EventChannel）' : ''}`);
    return {
      protocol: hasEvent && !methodChannels.length ? PROTOCOL.EVENT_CHANNEL : PROTOCOL.METHOD_CHANNEL,
      why: '标准 MethodChannel / EventChannel 协议，套现有 ArkTS 桥接模板',
      evidence,
    };
  }

  // ── ⑤ dart-only（dartPluginClass）：无原生代码，不需要桥接 ──
  const dartOnly = Object.keys(platforms).some((k) => platforms[k]?.dartPluginClass);
  if (dartOnly) {
    evidence.push('pubspec 声明 dartPluginClass');
    return { protocol: PROTOCOL.DART_ONLY, why: 'dartPluginClass 实现，无原生代码，不需要生成桥接', evidence };
  }

  return {
    protocol: PROTOCOL.NONE,
    why: '既无 ffiPlugin 声明、无 DynamicLibrary 调用、也无可识别通道 —— 判不出协议，需人工确认',
    evidence,
  };
}

/**
 * 协议对应的鸿蒙侧产物形态。给下游（gen_bridge）决定走哪条生成分支。
 * 返回 null 表示"本 Skill 不生成"，调用方必须如实报告而不是给个空壳。
 */
export function bridgePlanFor(protocol) {
  switch (protocol) {
    case PROTOCOL.FFI:
      return {
        kind: 'native-cmake',
        generates: ['ohos/build-profile.json5', 'ohos/src/main/module.json5', 'ohos/src/CMakeLists.txt', 'ohos/oh-package.json5', 'ohos/hvigorfile.ts'],
        pubspecKey: 'ffiPlugin',
        artifact: 'lib<name>.so',
        note: '编原生库；pubspec 写 ffiPlugin: true（不写 pluginClass）',
      };
    case PROTOCOL.PIGEON:
      return {
        kind: 'arkts-basic-message-channel',
        generates: ['ohos/src/main/ets/plugin/<Class>.ets'],
        pubspecKey: 'pluginClass',
        artifact: '<name>.har',
        note: '每方法一个 BasicMessageChannel + StandardMessageCodec',
      };
    case PROTOCOL.METHOD_CHANNEL:
    case PROTOCOL.EVENT_CHANNEL:
      return {
        kind: 'arkts-method-channel',
        generates: ['ohos/src/main/ets/plugin/<Class>.ets'],
        pubspecKey: 'pluginClass',
        artifact: '<name>.har',
        note: 'onMethodCall / StreamHandler 模板',
      };
    case PROTOCOL.DART_ONLY:
      return {
        kind: 'none',
        generates: [],
        pubspecKey: 'dartPluginClass',
        artifact: null,
        note: 'dartPluginClass 无原生代码，不需要生成；只需确保 pubspec 的 ohos 段复用 dartPluginClass',
      };
    default:
      return null;
  }
}

/**
 * 校验 pubspec ohos 段写法与协议是否自洽。
 *
 * ★ 这条是硬约束：ffiPlugin 与 pluginClass **不能同时出现在同一个平台下**。
 *   官方模板把它们放在两个互斥的 handlebars 分支里（withFfiPluginHook /
 *   withPlatformChannelPluginHook），同时写会导致 flutter_tools 的
 *   OhosPlugin 同时 hasMethodChannel() 和 hasFfi() 都为 true，
 *   注册表与构建两条路径都走一遍 —— 行为未定义。
 */
export function validatePubspecPlatform(platformEntry, protocol) {
  const problems = [];
  if (!platformEntry) return { ok: false, problems: ['缺少 platforms.ohos 段'] };
  const ffi = isFfiPlatform(platformEntry);
  const hasPluginClass = typeof platformEntry.pluginClass === 'string' && platformEntry.pluginClass.length > 0;

  if (ffi && hasPluginClass) {
    problems.push('ffiPlugin 与 pluginClass 同时存在 —— 官方模板中二者是互斥分支，必须只留一个');
  }
  if (protocol === PROTOCOL.FFI && !ffi) {
    problems.push('协议判定为 FFI，但 ohos 段没有 ffiPlugin: true');
  }
  if ((protocol === PROTOCOL.PIGEON || protocol === PROTOCOL.METHOD_CHANNEL || protocol === PROTOCOL.EVENT_CHANNEL) && !hasPluginClass) {
    problems.push(`协议判定为 ${protocol}，但 ohos 段没有 pluginClass`);
  }
  if (protocol === PROTOCOL.FFI && hasPluginClass) {
    problems.push('协议判定为 FFI，却写了 pluginClass —— FFI 插件没有 ArkTS 桥接类');
  }
  return { ok: problems.length === 0, problems };
}

// ─────────────────────────────────────────────────────────────
// 自检
// ─────────────────────────────────────────────────────────────

export function runPluginProtocolSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  // PR1 ffiPlugin 声明 → FFI
  {
    const r = detectProtocol({ pluginPlatforms: { android: { ffiPlugin: 'true' } } });
    push('PR1', 'ffiPlugin: true 判 FFI', r.protocol === PROTOCOL.FFI, r.protocol);
  }
  // PR2 ★ 负向：只有 pluginClass 不许判 FFI
  {
    const r = detectProtocol({ pluginPlatforms: { ohos: { pluginClass: 'XPlugin' } } });
    push('PR2', '只有 pluginClass 不判 FFI（负向）', r.protocol !== PROTOCOL.FFI, r.protocol);
  }
  // PR3 Dart 侧 DynamicLibrary 但无 ffiPlugin 声明 → 仍判 FFI（防假 T1）
  {
    const r = detectProtocol({
      pluginPlatforms: {},
      ffiSites: [{ file: 'lib/x.dart', line: 12, text: "DynamicLibrary.open('libx.so')" }],
    });
    push('PR3', 'DynamicLibrary 调用但未声明 ffiPlugin → 仍判 FFI', r.protocol === PROTOCOL.FFI, r.protocol);
  }
  // PR4 Pigeon 通道名前缀 → PIGEON
  {
    const r = detectProtocol({ pluginPlatforms: { android: { pluginClass: 'P' } } }, {
      pigeonChannels: [{ name: 'dev.flutter.pigeon.image_picker_android.ImagePickerApi.pickImages' }],
    });
    push('PR4', 'dev.flutter.pigeon.* 通道判 PIGEON', r.protocol === PROTOCOL.PIGEON, r.protocol);
  }
  // PR5 ★ 负向：自研 BasicMessageChannel（无 pigeon 前缀）不许判 PIGEON
  {
    const r = detectProtocol({ pluginPlatforms: { android: { pluginClass: 'P' } } }, {
      allChannels: [{ name: 'my/own/channel', kind: 'BasicMessageChannel' }],
      pigeonChannels: [{ name: 'my/own/channel', kind: 'BasicMessageChannel' }],
    });
    push('PR5', '非 pigeon 前缀的 BasicMessageChannel 不判 PIGEON（负向）', r.protocol !== PROTOCOL.PIGEON, r.protocol);
  }
  // PR6 普通 MethodChannel
  {
    const r = detectProtocol({ pluginPlatforms: { android: { pluginClass: 'P' } } }, {
      methodChannels: [{ name: 'a/b', kind: 'MethodChannel' }],
    });
    push('PR6', '普通 MethodChannel 判 METHOD_CHANNEL', r.protocol === PROTOCOL.METHOD_CHANNEL, r.protocol);
  }
  // PR7 dart-only
  {
    const r = detectProtocol({ pluginPlatforms: { ohos: { dartPluginClass: 'XOhos' } } });
    push('PR7', 'dartPluginClass 判 DART_ONLY', r.protocol === PROTOCOL.DART_ONLY, r.protocol);
  }
  // PR8 ★ 负向：什么都没有 → NONE，不许猜成 MethodChannel
  {
    const r = detectProtocol({ pluginPlatforms: {} });
    push('PR8', '无任何证据判 NONE 不瞎猜（负向）', r.protocol === PROTOCOL.NONE, r.protocol);
  }
  // PR9 FFI 的 bridgePlan 必须是原生库，不是 ArkTS 类
  {
    const p = bridgePlanFor(PROTOCOL.FFI);
    const ok = p?.kind === 'native-cmake'
      && p.pubspecKey === 'ffiPlugin'
      && p.artifact === 'lib<name>.so'
      && p.generates.includes('ohos/src/CMakeLists.txt')
      && !p.generates.some((g) => g.includes('.ets'));
    push('PR9', 'FFI 计划必须是 CMake/.so，不许生成 .ets（负向）', Boolean(ok), JSON.stringify(p?.generates));
  }
  // PR10 Pigeon 的计划走 BasicMessageChannel 而非 onMethodCall
  {
    const p = bridgePlanFor(PROTOCOL.PIGEON);
    push('PR10', 'Pigeon 计划用 BasicMessageChannel', p?.kind === 'arkts-basic-message-channel', JSON.stringify(p?.kind));
  }
  // PR11 ★ 负向：ffiPlugin 与 pluginClass 同时存在必须被拒
  {
    const v = validatePubspecPlatform({ ffiPlugin: 'true', pluginClass: 'X' }, PROTOCOL.FFI);
    push('PR11', 'ffiPlugin + pluginClass 共存被拒（负向）', v.ok === false && v.problems.some((p) => /互斥/.test(p)), JSON.stringify(v.problems));
  }
  // PR12 ★ 负向：FFI 协议却没写 ffiPlugin → 拒
  {
    const v = validatePubspecPlatform({ pluginClass: 'X' }, PROTOCOL.FFI);
    push('PR12', 'FFI 协议缺少 ffiPlugin 被拒（负向）', v.ok === false && v.problems.some((p) => /没有 ffiPlugin/.test(p)), JSON.stringify(v.problems));
  }
  // PR13 ★ 负向：MethodChannel 协议却没写 pluginClass → 拒
  {
    const v = validatePubspecPlatform({ ffiPlugin: 'true' }, PROTOCOL.METHOD_CHANNEL);
    push('PR13', 'MethodChannel 协议缺少 pluginClass 被拒（负向）', v.ok === false, JSON.stringify(v.problems));
  }
  // PR14 正向：FFI 只写 ffiPlugin 且无 pluginClass → 通过
  {
    const v = validatePubspecPlatform({ ffiPlugin: 'true' }, PROTOCOL.FFI);
    push('PR14', 'FFI 只写 ffiPlugin 通过', v.ok === true, JSON.stringify(v.problems));
  }

  return cases;
}