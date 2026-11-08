#!/usr/bin/env node
/**
 * scan_project.mjs — 阶段 2 · 形态判定（前半：先看清工程里有什么）
 *
 * 产出 `project-graph.json`，作为后续所有环节的**唯一事实源**。
 *
 * 与"扫单个库"的工具不同，这里做的是**应用工程视角**：
 *   · Dart 侧全部 capability 调用点（哪个文件哪一行用了什么 API）
 *   · 依赖树里的直接依赖与传递依赖（传递依赖里带原生实现的最坑）
 *   · Platform.isXxx 裸用法的**分布**（编译通过、行为错误的头号成因）
 *   · dependency_overrides 改写与平台条件依赖
 *   · 阻塞项：无 ohos 实现且无替代、依赖 Android 专属原生库、dart:ffi 加载 .so
 *
 * 它是**只读**的。判定阶段一旦开始写文件，"判得对不对"就再也无法独立复核了。
 *
 * 用法：
 *   node scan_project.mjs [--project <dir>] [--out <path>] [--offline]
 */

import path from 'node:path';
import {
  ARTIFACTS, isDir, isFile, readText, readJson, walk, emit, parseArgs, main,
  run, probePlatform,
} from './shared/utils.mjs';
import { readdir } from 'node:fs/promises';

// ─────────────────────────────────────────────────────────────
// pubspec 解析（极简 YAML 子集，不引第三方依赖）
// ─────────────────────────────────────────────────────────────

/**
 * 只解析我们真正需要的字段：name / version / environment / dependencies /
 * dev_dependencies / dependency_overrides / flutter.plugin.platforms。
 *
 * 刻意不写完整 YAML 解析器——pubspec 的其余部分（assets、fonts 等）
 * 与迁移判定无关，写了只是给未来埋 bug。
 */
export function parsePubspec(text) {
  const result = {
    name: null,
    version: null,
    environment: {},
    dependencies: {},       // name -> {spec, kind: 'hosted'|'path'|'git'|'sdk'}
    devDependencies: {},
    dependencyOverrides: {},
    pluginPlatforms: {},    // platform -> {package, pluginClass, ...}
    pluginPlatformsRaw: null,
    pluginImplements: null, // 联邦插件平台实现包：`plugin.implements: <父包名>`
    isPlugin: false,
    isFlutterApp: false,
    error: null,
  };
  if (!text) { result.error = 'empty'; return result; }

  const lines = text.split(/\r?\n/);
  /** 当前所在的顶层区块 */
  let section = null;          // dependencies / dev_dependencies / dependency_overrides / flutter / environment
  /** flutter.plugin 下的子区块 */
  let subSection = null;       // platforms
  /** flutter.plugin 的缩进基准（pubspec 作者可能用 2 或 4 空格） */
  let pluginBaseIndent = 0;
  /** platforms 的缩进基准 */
  let platformsBaseIndent = 0;
  /** 平台名所在的缩进层级（第一个平台名确定） */
  let platformIndent = null;
  /** 当前正在读的依赖名 */
  let currentDep = null;
  /** platforms 下当前平台名 */
  let currentPlatform = null;
  /** 缩进基准 */
  const indentOf = (s) => s.length - s.trimStart().length;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = indentOf(raw);
    const line = raw.trim();

    // 顶层区块（缩进 0 且以 key: 结尾）
    if (indent === 0) {
      currentDep = null;
      currentPlatform = null;
      const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (m) {
        const [, key, rest] = m;
        section = ['dependencies', 'dev_dependencies', 'dependency_overrides', 'flutter', 'environment'].includes(key)
          ? key
          : null;
        if (key === 'name' && rest) result.name = rest.replace(/['"]/g, '');
        if (key === 'version' && rest) result.version = rest.replace(/['"]/g, '');
        subSection = null;
        continue;
      }
    }

    if (section === 'environment' && indent > 0) {
      const m = line.match(/^([\w]+):\s*(.*)$/);
      if (m) result.environment[m[1]] = m[2].replace(/['"]/g, '');
      continue;
    }

    if (section === 'dependencies' || section === 'dev_dependencies' || section === 'dependency_overrides') {
      // 依赖名（缩进 2），形如 `  shared_preferences: ^2.2.0` 或 `  foo:`（有子块）
      if (indent <= 2) {
        const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
        if (m) {
          currentDep = m[1];
          const val = m[2].replace(/['"]/g, '').trim();
          const bucket = section === 'dev_dependencies' ? result.devDependencies
            : section === 'dependency_overrides' ? result.dependencyOverrides
              : result.dependencies;
          bucket[currentDep] = { spec: val || null, kind: val ? 'hosted' : 'block', lines: [i + 1] };
        }
        continue;
      }
      // 依赖的详细配置（缩进 > 2），识别 path / git / sdk
      if (currentDep) {
        const bucket = section === 'dev_dependencies' ? result.devDependencies
          : section === 'dependency_overrides' ? result.dependencyOverrides
            : result.dependencies;
        const d = bucket[currentDep];
        if (!d) continue;
        if (/^path:\s*/.test(line)) { d.kind = 'path'; d.path = line.replace(/^path:\s*/, '').replace(/['"]/g, ''); }
        else if (/^git:\s*$/.test(line)) { d.kind = 'git'; }
        else if (/^url:\s*/.test(line) && d.kind === 'git') { d.url = line.replace(/^url:\s*/, '').replace(/['"]/g, ''); }
        else if (/^sdk:\s*/.test(line)) { d.kind = 'sdk'; d.sdk = line.replace(/^sdk:\s*/, '').replace(/['"]/g, ''); }
        else if (/^version:\s*/.test(line)) { d.spec = line.replace(/^version:\s*/, '').replace(/['"]/g, ''); }
        continue;
      }
    }

    if (section === 'flutter') {
      // 结构（缩进逐级递增，作者可能用 2 或 4 空格）：
      //
      //   flutter:
      //     plugin:                 ← indent = pluginBaseIndent
      //       platforms:            ← indent = platformsBaseIndent
      //         android:            ← indent = platformIndent   （平台层，比 platforms 深）
      //           package: com.x    ← 平台层内的字段
      //           pluginClass: XPlugin
      //
      // 判定"是平台名还是字段名"的唯一依据：它的缩进是否等于第一个平台名的缩进。
      if (/^plugin:\s*$/.test(line) && indent >= 2 && !subSection) {
        subSection = 'plugin';
        pluginBaseIndent = indent;
        result.isPlugin = true;
        continue;
      }
      if (/^uses-material-design:/.test(line)) { result.isFlutterApp = true; continue; }
      // `implements:` —— 联邦插件的**平台实现包**标记，比包名后缀可靠得多。
      // 例：permission_handler_android 的 pubspec 有 `plugin.implements: permission_handler`。
      // 这类包只服务某一个平台，对它做"鸿蒙化"没有意义（见 triage 的 T-PLAT 判定）。
      if (subSection === 'plugin' && /^implements:\s*(.+)$/.test(line) && indent > pluginBaseIndent) {
        result.pluginImplements = line.match(/^implements:\s*(.+)$/)[1].replace(/['"]/g, '').trim();
        continue;
      }
      if (subSection === 'plugin' && /^platforms:\s*$/.test(line) && indent > pluginBaseIndent) {
        subSection = 'platforms';
        platformsBaseIndent = indent;
        continue;
      }
      if (subSection === 'platforms') {
        const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
        if (!m) continue;
        const [, key, restRaw] = m;
        const rest = restRaw.replace(/['"]/g, '').trim();

        // 第一个缩进深于 platforms 的行 → 它就是平台层的基准缩进
        if (platformIndent == null && indent > platformsBaseIndent) {
          platformIndent = indent;
        }
        // 缩进等于平台层基准 → 这是一个平台名（含 android / ios / ohos / windows ...）
        if (platformIndent != null && indent === platformIndent) {
          currentPlatform = key;
          result.pluginPlatforms[key] = {};
          result.pluginPlatformsRaw = 'present';
          // 内联写法 `android: { package: x, pluginClass: Y }`
          if (rest) {
            const pkg = rest.match(/package:\s*([^,}]+)/);
            const cls = rest.match(/pluginClass:\s*([^,}]+)/);
            if (pkg) result.pluginPlatforms[key].package = pkg[1].trim();
            if (cls) result.pluginPlatforms[key].pluginClass = cls[1].trim();
          }
          continue;
        }
        // 比平台层更深 → 该平台的字段
        if (platformIndent != null && indent > platformIndent && currentPlatform) {
          result.pluginPlatforms[currentPlatform][key] = rest;
          continue;
        }
      }
    }
  }

  // 判定是否 Flutter 工程：有 flutter: sdk 依赖即可
  const hasFlutterSdk = Object.values(result.dependencies).some((d) => d.sdk === 'flutter');
  result.isFlutterApp = hasFlutterSdk || result.isFlutterApp;
  return result;
}

// ─────────────────────────────────────────────────────────────
// Dart 侧扫描
// ─────────────────────────────────────────────────────────────

/** 平台分支嗅探的目标模式（鸿蒙上会静默落 else） */
const PLATFORM_BRANCH_PATTERNS = [
  { re: /\bPlatform\.isAndroid\b/g, kind: 'Platform.isAndroid' },
  { re: /\bPlatform\.isIOS\b/g, kind: 'Platform.isIOS' },
  { re: /\bPlatform\.isMacOS\b/g, kind: 'Platform.isMacOS' },
  { re: /\bPlatform\.isWindows\b/g, kind: 'Platform.isWindows' },
  { re: /\bPlatform\.isLinux\b/g, kind: 'Platform.isLinux' },
  { re: /\bPlatform\.isFuchsia\b/g, kind: 'Platform.isFuchsia' },
  { re: /\bPlatform\.operatingSystem\b/g, kind: 'Platform.operatingSystem' },
  { re: /\bdefaultTargetPlatform\s*==\s*TargetPlatform\./g, kind: 'defaultTargetPlatform ==' },
  { re: /\bTargetPlatform\.(android|iOS|macOS|windows|linux|fuchsia)\b/g, kind: 'TargetPlatform.xxx' },
  { re: /\bkIsWeb\b/g, kind: 'kIsWeb' },
];

/** 通道 / FFI 调用模式 */
const CHANNEL_PATTERNS = [
  { re: /MethodChannel\s*\(\s*['"]([^'"]+)['"]/g, kind: 'MethodChannel', group: 1 },
  { re: /EventChannel\s*\(\s*['"]([^'"]+)['"]/g, kind: 'EventChannel', group: 1 },
  { re: /BasicMessageChannel\s*<[^>]*>\s*\(\s*['"]([^'"]+)['"]/g, kind: 'BasicMessageChannel', group: 1 },
  { re: /Pigeon\b/g, kind: 'Pigeon', group: 0 },
  { re: /DynamicLibrary\.(open|process)\b/g, kind: 'dart:ffi', group: 0 },
];

/**
 * 通道名放在字符串常量里，再传给通道构造函数 —— 极其常见的写法，必须解析。
 *
 * ★ 这是被 torch_light 1.1.0 打出来的真实漏检：
 *     static const _channelName = 'com.svprdga.torchlight/main';
 *     static const MethodChannel _channel = MethodChannel(_channelName);
 *   上面 CHANNEL_PATTERNS 全部要求**字面量实参**，这里实参是标识符，
 *   于是一个有 1 个通道 / 3 个方法的插件被扫描成「0 通道」。
 *   后果不是少一条日志：阶段 3 会据此生成**空桥接**，
 *   Gate 3 因为"没有通道要校验"而轻松放行，最后在真机上
 *   MissingPluginException —— 正是本项目声称要消灭的那类失败。
 *
 * 做法：先收本文件里的字符串常量表，再解析「构造函数(标识符)」形态。
 * 只做单文件内的常量解析（跨文件解析收益远小于误判风险）。
 */
const STRING_CONST_RE = /(?:static\s+)?(?:const|final)\s+(?:String\s+)?([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]\s*;?/g;
const CHANNEL_WITH_IDENT_RE = /\b(MethodChannel|EventChannel|BasicMessageChannel)\s*(?:<[^>]*>)?\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;

function findChannelsViaConst(text) {
  const consts = new Map();
  let m;
  STRING_CONST_RE.lastIndex = 0;
  while ((m = STRING_CONST_RE.exec(text)) !== null) consts.set(m[1], m[2]);
  if (consts.size === 0) return [];

  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*\/\//.test(line)) continue;
    CHANNEL_WITH_IDENT_RE.lastIndex = 0;
    let hit;
    while ((hit = CHANNEL_WITH_IDENT_RE.exec(line)) !== null) {
      const resolved = consts.get(hit[2]);
      if (!resolved) continue; // 解析不到常量就留给人工，不猜
      out.push({
        kind: hit[1],
        channel: resolved,
        line: i + 1,
        text: line.trim().slice(0, 200),
        resolvedFrom: hit[2],
      });
      if (hit.index === CHANNEL_WITH_IDENT_RE.lastIndex) CHANNEL_WITH_IDENT_RE.lastIndex += 1;
    }
  }
  return out;
}

// ★ 把 .dart_tool/package_config.json 的 packages[].rootUri 解析成 包名 → 本地绝对目录。
//   间接 path 依赖（联邦插件的 xxx_ohos 子包）只出现在这里，不在工程根 pubspec ——
//   漏了它就会把本地已有源码的包误判成"证据不完备"，Gate 2 卡死。
//   rootUri 两种形态都要吃：file:/// 绝对 URI（pub 对 workspace 外包的写法）
//   与相对路径（pub 对同 workspace 内包的写法，相对 package_config.json 所在目录）。
function parsePackageConfigDirs(cfgRaw, cfgDir, out = new Map()) {
  const cfg = JSON.parse(cfgRaw);
  for (const pkg of cfg.packages ?? []) {
    if (!pkg?.name || !pkg?.rootUri) continue;
    const uri = String(pkg.rootUri);
    const abs = uri.startsWith('file://')
      ? decodeURIComponent(uri.slice('file://'.length))
      : path.resolve(cfgDir, uri);
    out.set(pkg.name, abs);
  }
  return out;
}

/** 从一行里数出所有匹配的行号 */
function findMatches(text, re, kindOf) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // 跳过注释行（粗略：以 // 开头）
    if (/^\s*\/\//.test(line)) continue;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      out.push({
        line: i + 1,
        kind: typeof kindOf === 'function' ? kindOf(m) : kindOf,
        match: m[0],
        channel: m[1] ?? null,
        text: line.trim().slice(0, 200),
      });
      if (m.index === re.lastIndex) re.lastIndex += 1; // 防零宽死循环
    }
  }
  return out;
}

/** 从 Dart 源码提取 invokeMethod 的调用点 */
function findInvokeSites(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  const re = /\.(invokeMethod|invokeListMethod|invokeMapMethod)\s*(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*\/\//.test(line)) continue;
    const m = line.match(re);
    if (m) {
      out.push({ line: i + 1, api: m[1], method: m[2], text: line.trim().slice(0, 200) });
    }
  }
  return out;
}

/** 路由提取（Navigator / go_router / 命名路由的粗粒度识别） */
function findRoutes(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let m = line.match(/^\s*['"]([\/][\w\/\-\:]*?)['"]\s*:\s*\(?\s*(?:context)?\s*\)?\s*=>\s*([\w<>]+)/);
    if (m) { out.push({ path: m[1], builder: m[2], line: i + 1 }); continue; }
    m = line.match(/initialRoute\s*:\s*['"]([^'"]+)['"]/);
    if (m) { out.push({ path: m[1], builder: 'initialRoute', line: i + 1 }); continue; }
    m = line.match(/GoRoute\s*\(\s*path\s*:\s*['"]([^'"]+)['"]/);
    if (m) { out.push({ path: m[1], builder: 'GoRoute', line: i + 1 }); }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 依赖树
// ─────────────────────────────────────────────────────────────

/**
 * 跑 `flutter pub deps --json` 拿真实解析结果。
 *
 * **为什么必须跑命令而不是读 pubspec**：pubspec 声明的是约束，
 * 实际解析到的版本可能被 `dependency_overrides` 改写，也可能是传递依赖里的
 * 完全不同的包。设计里反复强调"改了配置但行为完全没变"，判别就靠这个。
 *
 * ★ `--json` 与 `--style` **互斥**，不能一起传。
 *   第一版写成 `--style=compact --json`，dart pub 直接拒绝：
 *     "Cannot combine --json and --style."  exit=64
 *   后果是**每一个工程**都拿不到解析后的依赖，无条件降级为"只读 pubspec 声明"，
 *   而 gatePreview 给出的理由看起来像工程本身的问题（"依赖未解析"），
 *   不像工具 bug。这个降级是静默且普遍的：
 *     - 看不到传递依赖里的平台包（path_provider → path_provider_android/ohos）
 *     - 判型拿到的是**门面包**的约束版本，不是真实提供原生实现的包
 *     - T1 纯 Dart 判定失去依据（传递依赖根本没进列表）
 *   所以这里只用 `--json`；样式由 JSON 结构化输出本身保证。
 */
async function resolveDeps(projectDir, flutterPath) {
  const flutter = flutterPath ?? 'flutter';
  const r = await run(flutter, ['pub', 'deps', '--json'], {
    cwd: projectDir, timeoutMs: 180_000,
  });
  if (!r.ok) {
    return {
      ok: false,
      error: `flutter pub deps 失败（exit=${r.code}）`,
      evidence: (r.stderr || r.stdout).slice(0, 1200),
      packages: [],
    };
  }
  // stdout 里可能混有前置日志，取最后一个 JSON 对象
  const raw = r.stdout;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { ok: false, error: '输出中找不到 JSON', evidence: raw.slice(0, 800), packages: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch (e) {
    return { ok: false, error: `JSON 解析失败：${e.message}`, evidence: raw.slice(0, 800), packages: [] };
  }
  const packages = Array.isArray(parsed.packages) ? parsed.packages : [];
  return { ok: true, error: null, evidence: `解析到 ${packages.length} 个包`, packages, root: parsed.root ?? null };
}

// ─────────────────────────────────────────────────────────────
// 阻塞项识别
// ─────────────────────────────────────────────────────────────

const ANDROID_ONLY_MARKERS = [
  { re: /abiFilters/i, why: 'abiFilters 指定 Android ABI，鸿蒙无对应概念' },
  { re: /jniLibs/i, why: '依赖 jniLibs 预编译 .so' },
  { re: /implementation\s+['"]com\.android\./i, why: '依赖 Android framework 专属库' },
  { re: /google\(\)|mavenCentral\(\)/i, why: 'Android Gradle 仓库' },
];

/**
 * 对每个插件目录做静态阻塞项检查。
 * 只读文件，不执行任何构建。
 */
async function detectBlockers(pkgDir) {
  const blockers = [];
  const androidDir = path.join(pkgDir, 'android');
  if (!(await isDir(androidDir))) return blockers;

  const gradleFiles = (await walk(androidDir, { maxDepth: 6, filter: (p) => /build\.gradle(\.kts)?$/.test(p) }));
  for (const g of gradleFiles) {
    const t = await readText(g);
    if (!t) continue;
    for (const m of ANDROID_ONLY_MARKERS) {
      if (m.re.test(t)) {
        blockers.push({
          kind: 'android-only-native',
          file: path.relative(pkgDir, g),
          why: m.why,
          severity: 'high',
        });
      }
    }
  }

  // 预编译 .so
  const sos = await walk(androidDir, { maxDepth: 8, filter: (p) => p.endsWith('.so') });
  if (sos.length) {
    blockers.push({
      kind: 'prebuilt-so',
      file: sos.slice(0, 5).map((s) => path.relative(pkgDir, s)),
      count: sos.length,
      why: 'Android 预编译 .so，鸿蒙无法直接加载；需找 OHOS 侧等价实现',
      severity: 'high',
    });
  }

  // Dart 侧 ffi 加载 .so
  const libDir = path.join(pkgDir, 'lib');
  if (await isDir(libDir)) {
    const dartFiles = await walk(libDir, { maxDepth: 6, filter: (p) => p.endsWith('.dart') });
    for (const d of dartFiles) {
      const t = await readText(d);
      if (t && /DynamicLibrary\.(open|process)/.test(t)) {
        blockers.push({
          kind: 'ffi-dynamic-library',
          file: path.relative(pkgDir, d),
          why: 'dart:ffi 动态加载原生库，需 OHOS 交叉编译产物',
          severity: 'high',
        });
      }
    }
  }
  return blockers;
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

async function mainFn() {
  // ── 自检 ──
  // 这四个提取函数决定了「native-surface」里有没有东西，
  // 一旦误判，下游 gen_bridge 会把空壳当成果。所以每条都配一个"本不该命中"的负向输入。
  if (process.argv.includes('--self-test')) {
    const results = [];
    const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

    // S1 通道名写在常量里也要能解析出来
    {
      const src = `
const CH = 'package_demo/channel';
final ch = MethodChannel(CH);
`;
      const r = findChannelsViaConst(src);
      push('S1', '通道名用 const 常量声明时也要能解析', r.length === 1 && r[0].channel === 'package_demo/channel',
        JSON.stringify(r));
    }

    // S2 常量解析不到时不得瞎猜（宁可留给人工）
    {
      const src = `final ch = MethodChannel(someUnknownVariable);`;
      const r = findChannelsViaConst(src);
      push('S2', '常量解析不到时不得输出猜测的通道', r.length === 0, JSON.stringify(r));
    }

    // S3 注释掉的通道不算（否则会把废弃通道当活代码）
    {
      const src = `
const CH = 'dead/channel';
// final ch = MethodChannel(CH);
`;
      const r = findChannelsViaConst(src);
      push('S3', '注释行里的通道不得计入', r.length === 0, JSON.stringify(r));
    }

    // S4 invokeMethod 提取方法名，注释行要排除
    {
      const src = `
await ch.invokeMethod<String>('getPlatformVersion');
// await ch.invokeMethod('legacyMethod');
await ch.invokeMethod('doIt');
`;
      const r = findInvokeSites(src);
      const names = r.map((x) => x.method);
      push('S4', 'invokeMethod 提取方法名且跳过注释', names.length === 2 && names.includes('getPlatformVersion') && !names.includes('legacyMethod'),
        JSON.stringify(names));
    }

    // S5 三种路由形态都要认
    {
      const src = `
routes: {
  '/home': (context) => HomePage(),
},
initialRoute: '/splash',
GoRoute(path: '/detail', builder: (c, s) => DetailPage()),
`;
      const r = findRoutes(src);
      const paths = r.map((x) => x.path);
      push('S5', '命名路由 / initialRoute / GoRoute 三种形态都要识别',
        ['/home', '/splash', '/detail'].every((p) => paths.includes(p)), JSON.stringify(paths));
    }

    // S6 普通字符串映射不得误判成路由
    {
      const src = `const m = {'/a': 'b', '/c': 'd'};`;
      const r = findRoutes(src);
      push('S6', '普通字符串 Map 不得误判成路由', r.length === 0, JSON.stringify(r));
    }

    // S7 零宽正则是死循环风险点，必须能正常返回
    {
      const r = findMatches('aaa', /(?=a)/g, 'zero');
      push('S7', '零宽匹配不得死循环，且逐位推进', r.length === 3, `count=${r.length}`);
    }

    // S8 package_config：file:// URI 与相对路径两种 rootUri 都要解析
    {
      const cfgRaw = JSON.stringify({
        packages: [
          { name: 'file_selector', rootUri: 'file:///Users/me/.pub-cache/hosted/pub.dev/file_selector-1.0.0' },
          { name: 'local_auth_ohos', rootUri: '../../flutter-ohos-e2e/fp_compare2/third_party/local_auth_ohos' },
        ],
      });
      const out = parsePackageConfigDirs(cfgRaw, '/proj/.dart_tool');
      push('S8', 'file:// URI 与相对路径 rootUri 都要解析成绝对目录',
        out.get('file_selector') === '/Users/me/.pub-cache/hosted/pub.dev/file_selector-1.0.0'
        && out.get('local_auth_ohos') === path.resolve('/proj/.dart_tool', '../../flutter-ohos-e2e/fp_compare2/third_party/local_auth_ohos'),
        JSON.stringify([...out.entries()]));
    }

    // S9 负向：缺 name 或 rootUri 的条目必须跳过，不得产出 undefined 键
    {
      const cfgRaw = JSON.stringify({
        packages: [
          { rootUri: 'file:///x/no-name' },
          { name: 'no-uri' },
          { name: 'ok', rootUri: 'file:///x/ok' },
        ],
      });
      const out = parsePackageConfigDirs(cfgRaw, '/proj/.dart_tool');
      push('S9', '缺 name/rootUri 的条目跳过，只收健全条目',
        out.size === 1 && out.get('ok') === '/x/ok' && !out.has('undefined') && !out.has(''),
        JSON.stringify([...out.entries()]));
    }

    const failed = results.filter((r) => !r.pass);
    await emit({
      schema: 'flutter-ohos-expert/scan-selftest@1',
      ok: failed.length === 0,
      total: results.length,
      pass: results.length - failed.length,
      fail: failed.length,
      failures: failed.map((r) => r.assertion),
      results,
    }, { exitCode: failed.length === 0 ? 0 : 1 });
    return;
  }

  const args = parseArgs();
  const projectDir = path.resolve(args.project ?? process.cwd());
  const outPath = args.out ? path.resolve(args.out) : path.join(projectDir, '.flutter-ohos', ARTIFACTS.projectGraph);

  // ── 前置校验：必须是 Flutter 工程 ──
  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  const pubspecText = await readText(pubspecPath);
  if (!pubspecText) {
    await emit({
      schema: 'flutter-ohos-expert/project-graph@1',
      ok: false,
      error: { code: 'NOT_FLUTTER_PROJECT', message: `未找到 ${pubspecPath} —— 这不是 Flutter 工程` },
    }, { exitCode: 2, outPath });
    return;
  }

  const pubspec = parsePubspec(pubspecText);

  // ── Dart 源码扫描（应用自身 + path 依赖）──
  //
  // **为什么要扫 path 依赖**：本地插件（`custom_plugin: {path: ...}`）的通道声明
  // 写在**插件自己的 lib/ 下**，不在应用的 lib/ 里。只扫应用 lib 会得到"零通道"的
  // 假结论，进而把 T2 插件误判成 T1 纯 Dart——这是判型的第一类致命误判。
  const libDir = path.join(projectDir, 'lib');
  const ownDartFiles = (await isDir(libDir))
    ? await walk(libDir, { maxDepth: 12, filter: (p) => p.endsWith('.dart') })
    : [];

  // path 依赖的 lib 目录（先粗扫出来，稍后与 pubspec 的 path 依赖对上）
  const pathDepLibs = [];
  for (const [, d] of Object.entries({ ...pubspec.dependencies, ...pubspec.devDependencies })) {
    if (d.kind === 'path' && d.path) {
      const depLib = path.resolve(projectDir, d.path, 'lib');
      if (await isDir(depLib)) pathDepLibs.push(depLib);
    }
  }

  const dartFiles = [...ownDartFiles];
  for (const depLib of pathDepLibs) {
    const extra = await walk(depLib, { maxDepth: 12, filter: (p) => p.endsWith('.dart') });
    dartFiles.push(...extra);
  }

  let dartLoc = 0;
  const platformBranches = [];
  const channelDeclarations = [];
  const invokeSites = [];
  const routes = [];
  const ffiSites = [];

  for (const f of dartFiles) {
    const t = await readText(f);
    if (!t) continue;
    dartLoc += t.split(/\r?\n/).length;
    const rel = path.relative(projectDir, f);
    // 标记来源：应用自身 / path 依赖
    const inLocalDep = pathDepLibs.some((d) => f.startsWith(d));

    for (const p of PLATFORM_BRANCH_PATTERNS) {
      for (const hit of findMatches(t, p.re, p.kind)) {
        platformBranches.push({
          kind: hit.kind,
          file: rel,
          line: hit.line,
          text: hit.text,
          inLocalDep,
          // 鸿蒙会落到 else —— 这是判据的核心结论，不是备注
          risk: ['Platform.isAndroid', 'Platform.isIOS', 'Platform.isMacOS', 'Platform.isWindows', 'Platform.isLinux', 'Platform.isFuchsia', 'defaultTargetPlatform ==', 'TargetPlatform.xxx'].includes(hit.kind)
            ? 'ohos 不匹配任何分支 → 落到 else，编译通过但行为错误'
            : 'kIsWeb / Platform.operatingSystem 需确认 else 分支在 ohos 上的语义',
        });
      }
    }
    for (const p of CHANNEL_PATTERNS) {
      for (const hit of findMatches(t, p.re, p.kind)) {
        if (hit.kind === 'dart:ffi') {
          ffiSites.push({ file: rel, line: hit.line, text: hit.text, inLocalDep });
        } else {
          channelDeclarations.push({
            kind: hit.kind, channel: hit.channel, file: rel, line: hit.line, inLocalDep,
          });
        }
      }
    }
    // 常量持通道名的写法（`MethodChannel(_channelName)`）—— 见 findChannelsViaConst 注释
    for (const ch of findChannelsViaConst(t)) {
      channelDeclarations.push({
        kind: ch.kind, channel: ch.channel, file: rel, line: ch.line, inLocalDep,
        resolvedFrom: ch.resolvedFrom,
      });
    }
    for (const s of findInvokeSites(t)) {
      invokeSites.push({ file: rel, inLocalDep, ...s });
    }
    for (const r of findRoutes(t)) {
      routes.push({ file: rel, inLocalDep, ...r });
    }
  }

  // ── 依赖解析（需要 flutter，失败则降级为 pubspec 声明） ──
  const doctorPath = path.join(projectDir, '.flutter-ohos', ARTIFACTS.doctor);
  const doctor = (await readJson(doctorPath)).value;
  const flutterPath = doctor?.resolved?.flutter ?? null;

  const depResult = args.offline ? { ok: false, error: 'offline 模式跳过', packages: [] }
    : await resolveDeps(projectDir, flutterPath);

  // ── 逐包分型所需的事实收集（这里只收集事实，不做判定；判定在 triage） ──
  const packages = [];

  // 先在工程内定位 path 依赖的源码目录
  // ★ 必须包含 `dependencyOverrides`：把上游插件 vendor 到本工程再改造，是
  //   鸿蒙化的标准做法（`torch_light: 1.1.0` 仍在 dependencies，实际源码由
  //   dependencyOverrides 指到 plugins/torch_light）。只看 dependencies 会拿到
  //   `source: path` 却定位不到 srcDir，于是被判"证据不完备 → T?"，
  //   Gate 2 又被卡死 —— 而这是完全合法的工程形态。
  const localPathDeps = new Map();
  for (const [name, d] of Object.entries({
    ...pubspec.dependencies,
    ...pubspec.devDependencies,
    ...(pubspec.dependencyOverrides ?? {}),
  })) {
    if (d.kind === 'path' && d.path) {
      localPathDeps.set(name, path.resolve(projectDir, d.path));
    }
  }
  // pub cache 位置（用于看托管包是否有 android/ios 目录）
  const pubCacheHint = process.env.PUB_CACHE
    ?? path.join(process.env.HOME ?? '', '.pub-cache');

  // ★ 间接 path 依赖（典型：联邦插件的 `xxx_ohos` 子包）不在**工程根** pubspec 里 ——
  //   它的 `path:` 写在主包自己的 pubspec 中，于是 localPathDeps 拿不到，
  //   srcDir 恒为 null，被标成"证据不完备 → T?"，Gate 2 卡死。
  //   而源码明明就在本地。pub 自己生成的 .dart_tool/package_config.json 记录了
  //   **全部**解析后包的真实位置（含间接 path 依赖），比按名字猜 pub cache 目录可靠。
  const packageConfigDirs = new Map();
  try {
    const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
    const cfgRaw = await readText(cfgPath);
    if (cfgRaw) {
      parsePackageConfigDirs(cfgRaw, path.dirname(cfgPath), packageConfigDirs);
    }
  } catch { /* 没有 package_config 就退回原逻辑，不因此判定失败 */ }

  const seen = new Set();
  const addPackage = async (p) => {
    if (!p.name || seen.has(p.name)) return;
    seen.add(p.name);
    const isDirect = Object.prototype.hasOwnProperty.call(pubspec.dependencies, p.name)
      || Object.prototype.hasOwnProperty.call(pubspec.devDependencies, p.name);
    const isOverride = Object.prototype.hasOwnProperty.call(pubspec.dependencyOverrides, p.name);

    // ── 源码目录定位 ──
    // 四种来源，按可靠性排序：path 依赖 → package_config → pub cache（用**实际解析版本**）→ 猜目录
    let srcDir = localPathDeps.get(p.name) ?? null;
    let srcDirSource = srcDir ? 'path-dependency' : null;

    if (!srcDir) {
      const cand = packageConfigDirs.get(p.name);
      if (cand && await isDir(cand)) { srcDir = cand; srcDirSource = 'package-config'; }
    }

    if (!srcDir && p.source === 'hosted') {
      // 关键：用 pub deps 给出的**解析后版本**（p.version），不是 pubspec 里的约束（^2.2.0）
      // 用约束去拼目录名永远拼不出来，会静默退化成"无原生实现"→ 假 T1
      if (p.version && !/^[\^~<>=]/.test(String(p.version))) {
        for (const host of ['pub.dev', 'pub.flutter-io.cn', 'pub.dartlang.org']) {
          const cand = path.join(pubCacheHint, 'hosted', host, `${p.name}-${p.version}`);
          if (await isDir(cand)) { srcDir = cand; srcDirSource = `pub-cache:${host}`; break; }
        }
      }
      // 兜底：该 host 下按名字前缀找（版本可能取到相邻的兼容版）
      if (!srcDir) {
        for (const host of ['pub.dev', 'pub.flutter-io.cn']) {
          const hostDir = path.join(pubCacheHint, 'hosted', host);
          if (!(await isDir(hostDir))) continue;
          const hits = (await walk(hostDir, {
            maxDepth: 1,
            filter: (f) => false,
          })) ?? [];
          // 用 readdir 直接列（walk 只返回文件）
          let entries = [];
          try {
            entries = (await readdir(hostDir, { withFileTypes: true }))
              .filter((d) => d.isDirectory() && d.name.startsWith(`${p.name}-`))
              .map((d) => d.name);
          } catch { /* 无权限 */ }
          if (entries.length) {
            // 取版本号最高者
            entries.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
            srcDir = path.join(hostDir, entries[0]);
            srcDirSource = `pub-cache:${host}(by-name)`;
            break;
          }
        }
      }
    }

    // 读该包自己的 pubspec，拿到它的 plugin.platforms
    let pkgPubspec = null;
    if (srcDir) {
      const t = await readText(path.join(srcDir, 'pubspec.yaml'));
      if (t) pkgPubspec = parsePubspec(t);
    }

    const hasAndroid = srcDir ? await isDir(path.join(srcDir, 'android')) : false;
    const hasIos = srcDir ? await isDir(path.join(srcDir, 'ios')) : false;
    const hasOhos = srcDir ? await isDir(path.join(srcDir, 'ohos')) : false;

    // ── ★ 假 T1 防线 ──
    // 源码目录没找到 = **什么都不能断定**，不能等于"没有原生实现"。
    // 这是最危险的一类误判：判成 T1 就不做任何处理，但真机上会 MissingPluginException。
    const evidenceIncomplete = !srcDir;

    packages.push({
      name: p.name,
      version: p.version ?? null,
      source: p.source ?? null,
      isDirect,
      isOverride,
      srcDir,
      srcDirSource,
      // 三处并查的第 ① 处：pubspec 的 flutter.plugin.platforms
      pluginPlatforms: pkgPubspec?.pluginPlatforms ?? null,
      isPluginAnyPlatform: pkgPubspec?.isPlugin ?? null,
      // 联邦插件的平台实现包标记（结构化证据，优于包名后缀猜测）
      pluginImplements: pkgPubspec?.pluginImplements ?? null,
      // 第 ② 处：android/ ios/ ohos/ 目录
      dirs: { android: hasAndroid, ios: hasIos, ohos: hasOhos },
      // 判据完备性：false 表示"看不到源码"，不得据此判 T1
      evidenceIncomplete,
      evidenceNote: evidenceIncomplete
        ? `源码目录未定位（pubspec 约束=${p.version ?? '?'}）。按纪律，看不到源码不得判 T1——必须标记为待定`
        : null,
    });
  };

  for (const p of depResult.packages) await addPackage(p);
  // pub deps 失败时，至少把 pubspec 声明的依赖列出来（标注未解析）
  if (!depResult.ok) {
    for (const [name, d] of Object.entries({ ...pubspec.dependencies, ...pubspec.devDependencies })) {
      if (name === 'flutter' || name === 'flutter_test') continue;
      await addPackage({ name, version: d.spec ?? null, source: d.kind === 'path' ? 'path' : 'hosted' });
    }
  }

  // ── 阻塞项 ──
  const blockers = [];
  for (const p of packages) {
    if (!p.srcDir) continue;
    const b = await detectBlockers(p.srcDir);
    for (const x of b) blockers.push({ package: p.name, ...x });
  }
  // 工程自身的 android 配置也是信号
  const appGradle = await readText(path.join(projectDir, 'android', 'app', 'build.gradle'));
  if (appGradle && /abiFilters/i.test(appGradle)) {
    blockers.push({
      package: pubspec.name,
      kind: 'app-abiFilters',
      file: 'android/app/build.gradle',
      why: '工程 ABI 过滤配置，迁移时需确认 ohos 侧架构（arm64 / x64）',
      severity: 'medium',
    });
  }

  // ── 汇总 ──
  const graph = {
    schema: 'flutter-ohos-expert/project-graph@1',
    ok: true,
    generatedAt: new Date().toISOString(),
    project: {
      dir: projectDir,
      name: pubspec.name,
      version: pubspec.version,
      environment: pubspec.environment,
      isPlugin: pubspec.isPlugin,
      isFlutterApp: pubspec.isFlutterApp,
    },
    platform: probePlatform(),
    flutter: {
      path: flutterPath,
      frameworkVersion: doctor?.resolved?.frameworkVersion ?? null,
      dartSdkVersion: doctor?.resolved?.dartSdkVersion ?? null,
      doctorGateOpen: doctor?.gate?.open ?? null,
    },
    scale: {
      dart_loc: dartLoc,
      dart_files: dartFiles.length,
      packages: packages.length,
      direct: packages.filter((p) => p.isDirect).length,
      transitive: packages.filter((p) => !p.isDirect).length,
    },
    depsResolved: {
      ok: depResult.ok,
      error: depResult.error ?? null,
      evidence: depResult.evidence ?? null,
    },
    packages,
    platform_branches: platformBranches,
    channels: channelDeclarations,
    invoke_sites: invokeSites,
    routes,
    ffi_sites: ffiSites,
    dependency_overrides: pubspec.dependencyOverrides,
    blockers,
    // 事实清单：这些是"已看清"的部分，判定在 triage 阶段做
    facts: {
      has_android_dir: packages.some((p) => p.dirs.android) || await isDir(path.join(projectDir, 'android')),
      has_ios_dir: packages.some((p) => p.dirs.ios) || await isDir(path.join(projectDir, 'ios')),
      has_ohos_dir: await isDir(path.join(projectDir, 'ohos')),
      packages_with_native: packages.filter((p) => p.dirs.android || p.dirs.ios).length,
      packages_with_ohos: packages.filter((p) => p.dirs.ohos).length,
      platform_branch_count: platformBranches.length,
      channel_count: channelDeclarations.length,
      invoke_site_count: invokeSites.length,
    },
  };

  // Gate 2 前置：扫描必须真的看清了 —— 依赖解析失败要显式标出
  graph.gatePreview = {
    readyForTriage: graph.depsResolved.ok && packages.length > 0,
    reason: graph.depsResolved.ok
      ? `依赖已解析（${packages.length} 个包）`
      : `依赖未解析：${graph.depsResolved.error} —— triage 将降级为仅按 pubspec 声明判定`,
  };

  await emit(graph, { outPath, exitCode: 0 });
}

// 仅在作为入口脚本运行时执行；被 import 时（单测、triage 复用）不产生副作用。
// 判据：process.argv[1] 指向本文件。
const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) main('scan_project', mainFn);