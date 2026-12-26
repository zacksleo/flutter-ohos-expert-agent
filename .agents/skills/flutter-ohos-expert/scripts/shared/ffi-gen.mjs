import path from 'node:path';
import { parseSimpleYaml } from './simple-yaml.mjs';
import os from 'node:os';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';

/**
 * FFI 插件的鸿蒙化生成（纯函数，零依赖，不读网络）
 *
 * ════════════════════════════════════════════════════════════
 * 为什么 FFI 不能套 MethodChannel 模板
 * ════════════════════════════════════════════════════════════
 * FFI 插件在鸿蒙侧**没有任何 ArkTS 桥接类**。它的产物是一个 C/C++ 原生库，
 * 由 hvigor 调 CMake 交叉编译成 `lib<name>.so`，Dart 侧 `DynamicLibrary.open('lib<name>.so')` 加载。
 * pubspec 里写 `ffiPlugin: true`，**不写** `pluginClass` —— 二者在官方模板中分属
 * `withFfiPluginHook` / `withPlatformChannelPluginHook` 两个互斥的 handlebars 分支。
 *
 * 若把它当 MethodChannel 处理，会得到：一份 `implements FlutterPlugin` 的 ArkTS 类
 * （编译通过）+ pubspec 里同时写 ffiPlugin 和 pluginClass（`OhosPlugin.hasMethodChannel()`
 * 与 `hasFfi()` 同时为 true，注册与构建两条路径都跑）+ 没有 CMake 工程（`lib<name>.so`
 * 永远不存在）→ 真机第一次 FFI 调用就 `Invalid argument(s): Failed to load dynamic library`。
 * 这正是本 Skill 声称要消灭的"编译通过、真机不可用"。
 *
 * ════════════════════════════════════════════════════════════
 * 一手依据（本机逐字核对，不是文档推测）
 * ════════════════════════════════════════════════════════════
 * ① 模板目录 `flutter_tools/templates/plugin_ffi/ohos.tmpl/`，六个文件：
 *      .gitignore / build-profile.json5.tmpl / hvigorfile.ts.tmpl /
 *      oh-package.json5.tmpl / src/main/module.json5.tmpl / src/main/cpp/index.d.ets
 * ② 实跑 `flutter create -t plugin_ffi --platforms ohos --project-name ffi_probe .`
 *    （oh-3.35.7-release，2026-11-11）得到 6 个 ohos 文件 + 包根 `src/{CMakeLists.txt,<n>.c,<n>.h}`，
 *    与模板逐字一致。关键三点：
 *      · `build-profile.json5` 的 `buildOption.externalNativeOptions.path = "../src/CMakeLists.txt"`
 *        （相对 **ohos/** 目录 → CMakeLists 在**包根 src/**，不在 ohos 下）
 *      · `src/main/cpp/index.d.ets` 是 **0 字节空文件**，但必须存在
 *      · `oh-package.json5` **没有** `"main": "index.ets"`（MethodChannel 版才有）
 * ③ pubspec 契约：`plugin_shared/pubspec.yaml.tmpl` 第 63–66 行 `ohos:\n  ffiPlugin: true`
 * ④ 类型校验：`platform_plugins.dart` `OhosPlugin.validate()` 用 `||`
 *    （pluginClass / dartPluginClass / ffiPlugin / defaultPackage 任一成立即可）
 * ⑤ Dart 侧无需改动：`plugin_ffi/lib/projectName.dart.tmpl` 已含
 *    `if (Platform.isAndroid || Platform.isLinux || Platform.isOhos) return DynamicLibrary.open('lib$_libName.so');`
 *    —— ohos 与 linux 共用 `lib<x>.so` 命名
 * ⑥ 注册表不参与：`flutter_plugins.dart` `_writeOhosPluginRegistrant` 只取
 *    `_filterMethodChannelPlugins` → `hasMethodChannel()`。FFI 插件不进 GeneratedPluginRegistrant。
 *    ⇒ 生成 ArkTS 类不仅无用，**根本不会被 new 出来**，是纯噪音。
 * ⑦ CMake 目标平台：DevEco 的 `ohos.toolchain.cmake` 设 `CMAKE_SYSTEM_NAME OHOS`、
 *    `OHOS_ARCH` 默认 arm64-v8a —— 与 ANDROID 互斥，所以官方模板里 `if (ANDROID)` 的
 *    16K page size 链接选项在鸿蒙上自动跳过，不需要改。
 */

/** 相对于 `ohos/` 的 CMakeLists 路径（官方逐字）。 */
export const FFI_CMAKE_PATH = '../src/CMakeLists.txt';

/** FFI 必须生成的文件清单（相对包根）。与 MethodChannel 的清单**没有交集**。 */
export const FFI_FILES = [
  'ohos/build-profile.json5',
  'ohos/oh-package.json5',
  'ohos/hvigorfile.ts',
  'ohos/src/main/module.json5',
  'ohos/src/main/cpp/index.d.ets',
  'ohos/.gitignore',
];

/** MethodChannel 版独有、FFI 版**必须没有**的文件。 */
export const CHANNEL_ONLY_FILES = [
  'ohos/index.ets',
];

/**
 * build-profile.json5 —— 与 MethodChannel 版的唯一实质差异就是 externalNativeOptions。
 *
 * ★ 末项保留尾随逗号：实测 `flutter create -t plugin_ffi --platforms ohos` 的真实产物
 *   `"cppFlags": "",` 后面**有逗号**。JSON5 允许尾随逗号，两种写法都能解析，
 *   但生成物与官方逐字一致才有意义 —— 否则每次 diff 都多一行噪音，
 *   而且"生成的和官方的不一样"会让排查者怀疑生成器有别的偏差。
 */
export function renderFfiBuildProfile({ cmakePath = FFI_CMAKE_PATH, arguments: cmakeArgs = '', cppFlags = '' } = {}) {
  return `{
  "apiType": "stageMode",
  "buildOption": {
    "externalNativeOptions": {
      "path": "${cmakePath}",
      "arguments": "${cmakeArgs}",
      "cppFlags": "${cppFlags}",
    }
  },
  "targets": [
    {
      "name": "default"
    }
  ]
}
`;
}

/**
 * oh-package.json5 —— 注意**没有** `main: index.ets`。
 * 官方 FFI 模板里没有这个字段；加上它会让 ohpm 尝试解析一个不存在的 ArkTS 入口。
 */
export function renderFfiOhPackage(moduleName) {
  return `{
  "name": "${moduleName}",
  "version": "1.0.0",
  "description": "Please describe the basic information.",
  "author": "",
  "license": "Apache-2.0",
  "dependencies": {}
}
`;
}

/** hvigorfile.ts —— 与 MethodChannel 版完全相同（都是 har 模块）。 */
export function renderFfiHvigorfile() {
  return `import { harTasks } from '@ohos/hvigor-ohos-plugin';

export default {
    system: harTasks,  /* Built-in plugin of Hvigor. It cannot be modified. */
    plugins:[]         /* Custom plugin to extend the functionality of Hvigor. */
}
`;
}

/**
 * module.json5 —— type 固定 har；deviceTypes 官方为 default + tablet。
 *
 * ★ 与 build-profile 同理保留尾随逗号：实测官方产物 `"tablet",` 后带逗号。
 *   JSON5 允许，但逐字一致才可 diff。
 */
export function renderFfiModuleJson5(moduleName) {
  return `{
  "module": {
    "name": "${moduleName}",
    "type": "har",
    "deviceTypes": [
      "default",
      "tablet",
    ]
  }
}
`;
}

/** src/main/cpp/index.d.ets —— 官方是 0 字节空文件，但必须存在，否则 DevEco 不识别 cpp 目录。 */
export function renderFfiIndexDEts() {
  return '';
}

/** .gitignore —— 官方逐字。缺了它会把 oh_modules / build / .cxx 提交进仓库。 */
export function renderFfiGitignore() {
  return `/node_modules
/oh_modules
/local.properties
/.preview
/.idea
/build
/.cxx
/.test
**/BuildProfile.ets
**/oh-package-lock.json5
`;
}

/**
 * 包根 src/CMakeLists.txt —— 官方模板逐字。
 *
 * ★ 只在**目标位置不存在**时才写。真实 FFI 包（如 jni）自带一份更复杂的 CMakeLists，
 *   覆盖它等于毁掉该插件的原生构建。生成器的职责是"补缺失的接线"，不是"重写原生工程"。
 *
 * ★ 必须保留 `cmake_minimum_required(VERSION 3.10)`：注释里写明了不能提高该版本，
 *   否则部分下游用户编不过 —— 这是官方给的兼容下限，不是随手写的数字。
 */
export function renderCmakeLists({ libName, sources, headerName = null }) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error(`renderCmakeLists: ${libName} 缺少真实原生源码（sources 不能为空）`);
  }
  const srcs = [...sources].map((s) => String(s ?? '').trim()).filter(Boolean).sort();
  if (srcs.length !== sources.length) {
    throw new Error(`renderCmakeLists: ${libName} 的 sources 含空路径`);
  }
  const extOf = (s) => {
    const m = /\.(c|cc|cpp|cxx)$/i.exec(s);
    return m ? `.${m[1].toLowerCase()}` : null;
  };
  const unsupported = srcs.filter((s) => extOf(s) === null);
  if (unsupported.length) {
    throw new Error(`renderCmakeLists: ${libName} 含不支持的源码扩展名：${unsupported.join(', ')}`);
  }
  const hasC = srcs.some((s) => extOf(s) === '.c');
  const hasCxx = srcs.some((s) => extOf(s) !== '.c');
  const languages = hasC && hasCxx ? 'C CXX' : (hasCxx ? 'CXX' : 'C');
  const quote = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const list = srcs.map((s) => `  "${quote(s)}"`).join('\n');
  const out = [
    '# The Flutter tooling requires that developers have CMake 3.10 or later',
    '# installed. You should not increase this version, as doing so will cause',
    '# the plugin to fail to compile for some customers of the plugin.',
    'cmake_minimum_required(VERSION 3.10)',
    '',
    `project(${libName}_library VERSION 0.0.1 LANGUAGES ${languages})`,
    '',
    `add_library(${libName} SHARED`,
    list,
    ')',
    '',
    `set_target_properties(${libName} PROPERTIES`,
  ];
  if (headerName) out.push(`  PUBLIC_HEADER ${headerName}`);
  out.push(`  OUTPUT_NAME "${libName}"`);
  out.push(')');
  out.push('');
  out.push(`target_compile_definitions(${libName} PUBLIC DART_SHARED_LIB)`);
  out.push('');
  out.push('if (ANDROID)');
  out.push('  # Support Android 15 16k page size');
  out.push(`  target_link_options(${libName} PRIVATE "-Wl,-z,max-page-size=16384")`);
  out.push('endif()');
  out.push('');
  return out.join('\n');
}

/**
 * 递归发现 FFI 包的真实原生源码，并只在本包确实提供 `<libName>.h` 时返回 header。
 *
 * ★ 不再按库名伪造 `<libName>.c`：插件可能只有 C++ 源码、源码在子目录，
 *   或根本没有源码（预编译 FFI core）。后一种必须明确失败，不能生成一份引用
 *   不存在文件的 CMakeLists，把错误推迟到 hvigor configure 阶段。
 * ★ 不跟随符号链接目录，避免递归进入包外路径；排序固定，产物逐字节确定。
 */
export async function discoverFfiNativeSources(srcDir, libName) {
  const nativeSrcDir = path.join(srcDir, 'src');
  const sources = [];

  const visit = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && /\.(?:c|cc|cpp|cxx)$/i.test(entry.name)) {
        sources.push(path.relative(nativeSrcDir, full).split(path.sep).join('/'));
      }
    }
  };

  await visit(nativeSrcDir);
  sources.sort();
  if (sources.length === 0) {
    throw new Error(
      `FFI 包 ${libName} 缺少 src/CMakeLists.txt，且 src/ 下没有 .c/.cc/.cpp/.cxx 源码；`
      + '拒绝生成引用不存在源文件的 CMakeLists。',
    );
  }

  let headerName = null;
  try {
    await access(path.join(nativeSrcDir, `${libName}.h`));
    headerName = `${libName}.h`;
  } catch {
    // header 是可选项，但绝不按库名假设它存在。
  }
  return { nativeSrcDir, sources, headerName };
}

/**
 * pubspec 的 ohos 段应该写什么。
 *
 * 返回的是**字段清单**，交给 patchPubspec 渲染，而不是直接拼文本 ——
 * 这样"FFI 不写 pluginClass"这条硬约束只有一个实现点，不会被两处代码各写一遍又各错一遍。
 */
export function ohosPlatformFieldsFor(protocol) {
  if (protocol === 'ffi') {
    return { ffiPlugin: 'true', pluginClass: null, package: null };
  }
  return { ffiPlugin: null, pluginClass: '<pluginClass>', package: '<package>' };
}

/**
 * FFI 布局的硬校验（Gate 3 的 FFI 分支）。
 *
 * 每一条都对应一个**编译通过、真机崩**的具体失败模式，不是形式主义。
 */
export function checkFfiLayout({ files = {}, pubspecText = '', cmakePath = FFI_CMAKE_PATH, expectedLibName = null } = {}) {
  const checks = [];
  const failures = [];
  const push = (id, name, pass, detail) => {
    checks.push({ id, name, pass: !!pass, detail });
    if (!pass) failures.push(id);
  };

  // F1 externalNativeOptions 存在且路径正确 —— 缺了它 hvigor 根本不编原生代码，
  //    表现为"构建成功但 lib<name>.so 不存在"，Dart 侧第一次调用就崩。
  const bp = files['ohos/build-profile.json5'] ?? '';
  const hasExt = /"externalNativeOptions"\s*:/.test(bp);
  const pathOk = bp.includes(`"path": "${cmakePath}"`);
  push('F1', 'build-profile.json5 含 externalNativeOptions 且 path 指向 CMakeLists', hasExt && pathOk,
    hasExt ? (pathOk ? `path=${cmakePath}` : `path 不是 ${cmakePath}`) : '没有 externalNativeOptions，hvigor 不会编原生库');

  // F2 apiType 必须是 stageMode
  const stage = /"apiType"\s*:\s*"stageMode"/.test(bp);
  push('F2', 'build-profile.json5 的 apiType 为 stageMode', stage,
    stage ? 'stageMode' : 'apiType 非 stageMode（FA 模型下 har 结构不同）');

  // F3 ★ 绝不能生成 ArkTS 插件类 —— FFI 插件不进注册表（hasMethodChannel() 为 false），
  //    生成的类永远不会被 new，是纯噪音，还会让人误以为"这就是桥接"。
  const etsPluginFiles = Object.keys(files).filter((f) => /ets\/components\/plugin\/.+\.ets$/.test(f));
  push('F3', '不生成 ArkTS 插件类（FFI 不进 GeneratedPluginRegistrant）', etsPluginFiles.length === 0,
    etsPluginFiles.length ? `多生成了 ${etsPluginFiles.join(', ')}` : '无 ArkTS 插件类');

  // F4 ★ 绝不能生成 index.ets —— 那是 MethodChannel 版的 har 入口
  const hasIndexEts = Object.prototype.hasOwnProperty.call(files, 'ohos/index.ets');
  push('F4', '不生成 ohos/index.ets（MethodChannel 版专属入口）', !hasIndexEts,
    hasIndexEts ? '生成了 index.ets，会让 ohpm 去解析不存在的 ArkTS 入口' : '未生成');

  // F5 index.d.ets 必须存在（官方 0 字节但必须存在）
  const hasIdxD = Object.prototype.hasOwnProperty.call(files, 'ohos/src/main/cpp/index.d.ets');
  push('F5', 'ohos/src/main/cpp/index.d.ets 存在（官方为 0 字节空文件）', hasIdxD,
    hasIdxD ? `长度 ${String(files['ohos/src/main/cpp/index.d.ets'] ?? '').length} 字节` : '缺失，DevEco 不识别 cpp 目录');

  // F6 oh-package.json5 不得含 "main": "index.ets"
  const op = files['ohos/oh-package.json5'] ?? '';
  const badMain = /"main"\s*:\s*"?index\.ets"?/.test(op);
  push('F6', 'oh-package.json5 不含 main: index.ets', !badMain,
    badMain ? '含 main: index.ets（FFI 版没有 ArkTS 入口）' : '未声明 main');

  // F7 module.json5 type 必须是 har
  const mj = files['ohos/src/main/module.json5'] ?? '';
  const isHar = /"type"\s*:\s*"har"/.test(mj);
  push('F7', 'module.json5 的 type 为 har', isHar, isHar ? 'har' : 'type 非 har');

  // F8 ★★ pubspec 硬约束：必须有 ffiPlugin，**必须没有** pluginClass。
  //    这是本次实现最重要的一条 —— 现有 patchPubspec 无条件补 pluginClass，
  //    对 FFI 包会直接产出官方模板中不存在的非法组合。
  const platform = parseSimpleYaml(pubspecText)?.flutter?.plugin?.platforms?.ohos;
  const hasFfi = platform?.ffiPlugin === true;
  const hasPluginClassInOhos = platform != null && Object.hasOwn(platform, 'pluginClass');
  push('F8', 'pubspec ohos 段含 ffiPlugin: true 且不含 pluginClass', hasFfi && !hasPluginClassInOhos,
    `ffiPlugin=${hasFfi} pluginClass=${hasPluginClassInOhos}`
    + (hasFfi && hasPluginClassInOhos ? ' ← 非法组合：官方模板中二者互斥' : ''));

  // F9 CMakeLists 版本下限
  const cm = files[path.posix.normalize(path.posix.join('ohos', cmakePath))] ?? '';
  const verOk = /cmake_minimum_required\s*\(\s*VERSION\s+3\.10\s*\)/.test(cm);
  push('F9', 'CMakeLists 的 cmake_minimum_required 为 3.10', verOk,
    verOk ? '3.10' : (cm ? '版本下限不对（官方注释明确不许提高）' : '未提供 CMakeLists'));

  // F10 输出名必须是 lib<name>.so 的 <name>
  const addLib = cm.match(/add_library\s*\(\s*([A-Za-z0-9_-]+)\s+SHARED/);
  const outName = cm.match(/OUTPUT_NAME\s+"?([A-Za-z0-9_-]+)"?/);
  const nameOk = !!addLib && !!outName && addLib[1] === outName[1]
    && (!expectedLibName || expectedLibName === outName[1]);
  push('F10', 'add_library 目标名与 OUTPUT_NAME 一致（产物 lib<name>.so 可被按名加载）', nameOk,
    addLib ? `add_library=${addLib[1]} OUTPUT_NAME=${outName?.[1] ?? '(缺)'}${expectedLibName ? ` Dart=${expectedLibName}` : ''}` : '没有 add_library(... SHARED ...)');

  // F11 DART_SHARED_LIB 宏 —— 缺了它导出的符号不会被 Dart 侧识别
  const dartLib = /target_compile_definitions\s*\(\s*\w+\s+PUBLIC\s+DART_SHARED_LIB\s*\)/.test(cm);
  push('F11', 'target_compile_definitions(... PUBLIC DART_SHARED_LIB) 存在', dartLib,
    dartLib ? '已声明' : '缺 DART_SHARED_LIB（符号导出不完整）');

  return { open: failures.length === 0, checks, failures };
}

// ─────────────────────────────────────────────────────────────
// 自检
// ─────────────────────────────────────────────────────────────

/** 组装一份"合法"的 FFI 产物，供正/负向用例复用。 */
function mkGoodFfi({ libName = 'demo', withPluginClass = false } = {}) {
  const files = {
    'ohos/build-profile.json5': renderFfiBuildProfile(),
    'ohos/oh-package.json5': renderFfiOhPackage(libName),
    'ohos/hvigorfile.ts': renderFfiHvigorfile(),
    'ohos/src/main/module.json5': renderFfiModuleJson5(libName),
    'ohos/src/main/cpp/index.d.ets': renderFfiIndexDEts(),
    'ohos/.gitignore': renderFfiGitignore(),
    'src/CMakeLists.txt': renderCmakeLists({ libName, sources: [`${libName}.c`], headerName: `${libName}.h` }),
  };
  const pubspec = [
    'name: demo',
    'flutter:',
    '  plugin:',
    '    platforms:',
    '      ohos:',
    '        ffiPlugin: true',
    ...(withPluginClass ? ['        pluginClass: DemoPlugin'] : []),
    '',
  ].join('\n');
  return { files, pubspecText: pubspec };
}

export async function runFfiGenSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass: !!pass, got: String(got) });

  // FF1 正例：合法布局必须放行
  {
    const g = mkGoodFfi();
    const r = checkFfiLayout(g);
    push('FF1', '合法 FFI 布局通过全部检查', r.open, `failures=${JSON.stringify(r.failures)}`);
  }
  // FF2 ★ 负向：缺 externalNativeOptions → 必须红（否则 lib.so 根本不会被编）
  {
    const g = mkGoodFfi();
    g.files['ohos/build-profile.json5'] = `{\n  "apiType": "stageMode",\n  "buildOption": {\n  },\n  "targets": [\n    {\n      "name": "default"\n    }\n  ]\n}\n`;
    const r = checkFfiLayout(g);
    push('FF2', '缺 externalNativeOptions 被判失败（负向）', r.failures.includes('F1'), JSON.stringify(r.failures));
  }
  // FF3 ★ 负向：生成 ArkTS 插件类 → 必须红
  {
    const g = mkGoodFfi();
    g.files['ohos/src/main/ets/components/plugin/DemoPlugin.ets'] = 'export default class DemoPlugin {}';
    const r = checkFfiLayout(g);
    push('FF3', '多生成 ArkTS 插件类被判失败（负向）', r.failures.includes('F3'), JSON.stringify(r.failures));
  }
  // FF4 ★★ 负向：ffiPlugin 与 pluginClass 共存 → 必须红（本次实现的核心约束）
  {
    const g = mkGoodFfi({ withPluginClass: true });
    const r = checkFfiLayout(g);
    push('FF4', 'ffiPlugin + pluginClass 共存被判失败（负向）', r.failures.includes('F8'), JSON.stringify(r.failures));
  }
  // FF5 ★ 负向：oh-package 里加了 main: index.ets → 必须红
  {
    const g = mkGoodFfi();
    g.files['ohos/oh-package.json5'] = renderFfiOhPackage('demo').replace('"dependencies": {}', '"main": "index.ets",\n  "dependencies": {}');
    const r = checkFfiLayout(g);
    push('FF5', 'oh-package 含 main: index.ets 被判失败（负向）', r.failures.includes('F6'), JSON.stringify(r.failures));
  }
  // FF6 ★ 负向：CMake 目标名与 OUTPUT_NAME 不一致 → 产物名对不上，Dart 按名加载失败
  {
    const g = mkGoodFfi();
    g.files['src/CMakeLists.txt'] = renderCmakeLists({ libName: 'demo', sources: ['demo.c'] }).replace('OUTPUT_NAME "demo"', 'OUTPUT_NAME "other"');
    const r = checkFfiLayout(g);
    push('FF6', 'add_library 与 OUTPUT_NAME 不一致被判失败（负向）', r.failures.includes('F10'), JSON.stringify(r.failures));
  }
  // FF7 ★ 负向：CMakeLists 没有 DART_SHARED_LIB → 必须红
  {
    const g = mkGoodFfi();
    g.files['src/CMakeLists.txt'] = renderCmakeLists({ libName: 'demo', sources: ['demo.c'] }).replace('target_compile_definitions(demo PUBLIC DART_SHARED_LIB)\n', '');
    const r = checkFfiLayout(g);
    push('FF7', '缺 DART_SHARED_LIB 被判失败（负向）', r.failures.includes('F11'), JSON.stringify(r.failures));
  }
  // FF8 ★ 负向：提高 cmake_minimum_required 版本 → 必须红（官方明确不许）
  {
    const g = mkGoodFfi();
    g.files['src/CMakeLists.txt'] = renderCmakeLists({ libName: 'demo', sources: ['demo.c'] }).replace('VERSION 3.10', 'VERSION 3.22');
    const r = checkFfiLayout(g);
    push('FF8', 'cmake_minimum_required 被提高被判失败（负向）', r.failures.includes('F9'), JSON.stringify(r.failures));
  }
  // FF9 ★ 负向：index.d.ets 缺失 → 必须红
  {
    const g = mkGoodFfi();
    delete g.files['ohos/src/main/cpp/index.d.ets'];
    const r = checkFfiLayout(g);
    push('FF9', '缺 index.d.ets 被判失败（负向）', r.failures.includes('F5'), JSON.stringify(r.failures));
  }
  // FF10 生成的 build-profile 路径必须与官方逐字一致
  {
    const bp = renderFfiBuildProfile();
    push('FF10', `build-profile 的 path 逐字等于 ${FFI_CMAKE_PATH}`, bp.includes(`"path": "${FFI_CMAKE_PATH}"`),
      bp.match(/"path":\s*"([^"]*)"/)?.[1] ?? '(无)');
  }
  // FF11 ohosPlatformFieldsFor(ffi) 不得带 pluginClass（单一实现点约束）
  {
    const f = ohosPlatformFieldsFor('ffi');
    push('FF11', 'ohosPlatformFieldsFor(ffi) 不含 pluginClass', f.pluginClass === null && f.ffiPlugin === 'true',
      JSON.stringify(f));
  }
  // FF12 非 FFI 协议仍要 pluginClass（防"为了 FFI 把所有协议都改坏"）
  {
    const f = ohosPlatformFieldsFor('method-channel');
    push('FF12', 'ohosPlatformFieldsFor(method-channel) 仍要求 pluginClass', f.pluginClass === '<pluginClass>' && f.ffiPlugin === null,
      JSON.stringify(f));
  }
  // FF13 FFI 文件清单与 MethodChannel 清单无交集（防止两套骨架被混着写）
  {
    const overlap = FFI_FILES.filter((f) => CHANNEL_ONLY_FILES.includes(f));
    push('FF13', 'FFI 文件清单与 MethodChannel 专属文件无交集', overlap.length === 0, JSON.stringify(overlap));
  }
  // FF14 index.d.ets 渲染为空字符串（官方 0 字节）但清单里必须有它
  {
    const empty = renderFfiIndexDEts() === '';
    push('FF14', 'index.d.ets 内容为空字符串（官方 0 字节）', empty, `长度=${renderFfiIndexDEts().length}`);
  }
  // FF15 .gitignore 必须含 .cxx 与 oh_modules（防把构建缓存提交）
  {
    const gi = renderFfiGitignore();
    push('FF15', '.gitignore 含 .cxx / oh_modules / build', ['.cxx', 'oh_modules', '/build'].every((k) => gi.includes(k)),
      gi.split('\n').filter(Boolean).join(' '));
  }

  // ── FF16–FF19：与官方实跑产物逐字一致（★ 口径是"逐字"，不是"差不多"）──
  //
  // 基线来源：2026-11-11 在本机实跑
  //   flutter create -t plugin_ffi --platforms ohos --project-name ffi_probe .
  // 得到的 ohos/ 六文件 + 包根 src/CMakeLists.txt。
  // 把它们的**关键字节**内联在这里作为断言基线 —— 不读外部文件，
  // 否则没跑过 create 的机器上这条断言会静默 skip，等于没有。
  const OFFICIAL = {
    buildProfile: `{
  "apiType": "stageMode",
  "buildOption": {
    "externalNativeOptions": {
      "path": "../src/CMakeLists.txt",
      "arguments": "",
      "cppFlags": "",
    }
  },
  "targets": [
    {
      "name": "default"
    }
  ]
}
`,
    moduleJson5: `{
  "module": {
    "name": "ffi_probe",
    "type": "har",
    "deviceTypes": [
      "default",
      "tablet",
    ]
  }
}
`,
    ohPackage: `{
  "name": "ffi_probe",
  "version": "1.0.0",
  "description": "Please describe the basic information.",
  "author": "",
  "license": "Apache-2.0",
  "dependencies": {}
}
`,
    hvigorfile: `import { harTasks } from '@ohos/hvigor-ohos-plugin';

export default {
    system: harTasks,  /* Built-in plugin of Hvigor. It cannot be modified. */
    plugins:[]         /* Custom plugin to extend the functionality of Hvigor. */
}
`,
  };
  {
    const same = renderFfiBuildProfile() === OFFICIAL.buildProfile;
    push('FF16', 'build-profile.json5 与官方产物逐字一致（含尾随逗号）', same,
      same ? '一致' : '有差异（尾随逗号/缩进/键顺序任一不同都会红）');
  }
  {
    const same = renderFfiModuleJson5('ffi_probe') === OFFICIAL.moduleJson5;
    push('FF17', 'module.json5 与官方产物逐字一致（含尾随逗号）', same, same ? '一致' : '有差异');
  }
  {
    const same = renderFfiOhPackage('ffi_probe') === OFFICIAL.ohPackage;
    push('FF18', 'oh-package.json5 与官方产物逐字一致（无 main 字段）', same, same ? '一致' : '有差异');
  }
  {
    const same = renderFfiHvigorfile() === OFFICIAL.hvigorfile;
    push('FF19', 'hvigorfile.ts 与官方产物逐字一致', same, same ? '一致' : '有差异');
  }

  // ── FF20–FF23：CMake 必须来自真实源码，不能按库名猜 ──
  {
    const cm = renderCmakeLists({ libName: 'demo', sources: ['native/demo.cpp'] });
    push('FF20', '.cpp 源码生成 CXX 工程并保留相对路径',
      /project\(demo_library VERSION 0\.0\.1 LANGUAGES CXX\)/.test(cm)
      && cm.includes('  "native/demo.cpp"'), cm);
  }
  {
    const cm = renderCmakeLists({ libName: 'demo', sources: ['b.cc', 'a.c'] });
    push('FF21', 'C/C++ 混合源码生成 LANGUAGES C CXX，且源码确定性排序',
      cm.includes('LANGUAGES C CXX')
      && cm.indexOf('  "a.c"') < cm.indexOf('  "b.cc"'), cm);
  }
  {
    let threw = false;
    let message = '';
    try { renderCmakeLists({ libName: 'demo', sources: [] }); } catch (e) { threw = true; message = e.message; }
    push('FF22', '没有真实源码时明确抛错，不再伪造 demo.c（负向）',
      threw && message.includes('sources 不能为空'), message || '未抛错');
  }
  {
    const cm = renderCmakeLists({ libName: 'jni', sources: ['jni/jni.cc'] });
    push('FF23', '嵌套源码 jni/jni.cc 原样进入 add_library',
      /add_library\(jni SHARED\n  "jni\/jni\.cc"\n\)/.test(cm), cm);
  }

  // ── FF24–FF25：主流程使用的真实源码发现器，而不只是 CMake 渲染器 ──
  {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ffi-gen-src-'));
    try {
      await mkdir(path.join(root, 'src', 'nested'), { recursive: true });
      await writeFile(path.join(root, 'src', 'z.c'), 'int z(void) { return 0; }\n');
      await writeFile(path.join(root, 'src', 'nested', 'a.cpp'), 'int a() { return 0; }\n');
      await writeFile(path.join(root, 'src', 'ignored.txt'), 'not source\n');
      const found = await discoverFfiNativeSources(root, 'demo');
      const cm = renderCmakeLists({ libName: 'demo', ...found });
      push('FF24', '递归发现真实 C/C++ 源码并排序；header 不存在时不得按库名伪造',
        found.sources.join(',') === 'nested/a.cpp,z.c'
        && found.headerName === null
        && cm.includes('LANGUAGES C CXX')
        && cm.includes('  "nested/a.cpp"')
        && !cm.includes('PUBLIC_HEADER'), `sources=${found.sources.join(',')} header=${found.headerName}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ffi-gen-empty-'));
    try {
      await mkdir(path.join(root, 'src'), { recursive: true });
      await writeFile(path.join(root, 'src', 'README.md'), '# prebuilt only\n');
      let message = '';
      try { await discoverFfiNativeSources(root, 'prebuilt_core'); } catch (e) { message = e.message; }
      push('FF25', '没有真实原生源码时必须明确失败，不得生成引用不存在文件的 CMakeLists（负向）',
        message.includes('没有 .c/.cc/.cpp/.cxx 源码') && message.includes('prebuilt_core'),
        message || '未抛错');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  return cases;
}
