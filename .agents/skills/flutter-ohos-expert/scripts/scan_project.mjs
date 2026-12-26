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
 * ★ 布局自适应（P-65）：工程根不一定就是应用包。pub workspace（Dart 3.6+ 的
 *   monorepo）根 pubspec 只列 `workspace:` 成员，真应用在成员目录里。
 *   这里会先定位"真正的应用包目录"再扫 —— 否则根目录没有 lib/、没有 flutter 依赖，
 *   扫出来是 0 文件 0 依赖，而这份结果看起来像"工程是空的"（详见 locateAppDir）。
 *
 * 它是**只读**的。判定阶段一旦开始写文件，"判得对不对"就再也无法独立复核了。
 *
 * 用法：
 *   node scan_project.mjs [--project <dir>] [--out <path>] [--offline]
 */

import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import {
  ARTIFACTS, isDir, isFile, readText, readJson, walk, emit, parseArgs, main,
  run, probePlatform, resolveOhosPlatformDir,
  isCliEntry, parsePackageConfigMap,
} from './shared/utils.mjs';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseYamlScalar } from './shared/simple-yaml.mjs';
import { compareVersions, satisfies } from './shared/runtime-match.mjs';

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
    // ★ pub workspace（Dart 3.6+ 的 monorepo 共享解析）：
    //   根 pubspec 只有 `workspace: [成员...]`，**本身没有 lib/ 也没有 flutter 依赖**；
    //   成员 pubspec 写 `resolution: workspace`。把根当应用扫会得到 0 文件、0 依赖 ——
    //   而这个结果看起来像"工程是空的"，不像工具没看懂布局（P-65）。
    workspace: [],          // 根 pubspec 声明的成员相对路径
    resolution: null,       // 成员 pubspec 的 `resolution:` 取值
    error: null,
    // 解析告警（issue #13）：不能静默丢行 —— 依赖漏扫会把 T2 误判成 T1。
    warnings: [],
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
  /** 依赖区块里「依赖名」的相对缩进（首个一级子行决定，2/4 空格风格都支持，issue #13） */
  let depEntryIndent = null;
  /** 每个依赖区块实际读到的子行数（用于「有内容却一个依赖都没解析出来」告警） */
  const depLineCount = { dependencies: 0, dev_dependencies: 0, dependency_overrides: 0 };
  /** platforms 下当前平台名 */
  let currentPlatform = null;
  /** 缩进基准 */
  const indentOf = (s) => s.length - s.trimStart().length;
  /**
   * 去掉 YAML 行末注释。
   *
   * pubspec 里 `sdk: flutter # SDK dependency` 是合法写法，注释不是值的一部分。
   * 只把「引号外、且前面是空白（或行首）」的 `#` 当注释起点 —— `url: a#b`
   * 这类不带空白的 `#` 是值本身。引号内的 `#` 也保留。
   * （issue #6：旧实现把注释并进 sdk 名，`sdk: flutter # ...` 不再等于 `flutter`，
   * 应用成员被判成非应用，扫描器退回 workspace 根）
   */
  const stripInlineComment = (s) => {
    let quote = null;
    for (let k = 0; k < s.length; k += 1) {
      const ch = s[k];
      if (quote) {
        if (quote === '"' && ch === '\\') { k += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '#' && (k === 0 || /\s/.test(s[k - 1]))) return s.slice(0, k);
    }
    return s;
  };
  /** 标量取值：先剥行末注释，再去引号并 trim */
  const scalar = (s) => stripInlineComment(s).replace(/['"]/g, '').trim();

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = indentOf(raw);
    const line = raw.trim();

    // 顶层区块（缩进 0 且以 key: 结尾）
    if (indent === 0 && !(section === 'workspace' && /^-\s/.test(line))) {
      currentDep = null;
      currentPlatform = null;
      depEntryIndent = null;
      const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (m) {
        const [, key, rest] = m;
        section = ['dependencies', 'dev_dependencies', 'dependency_overrides', 'flutter', 'environment', 'workspace'].includes(key)
          ? key
          : null;
        if (key === 'workspace' && rest) {
          const items = parseYamlScalar(stripInlineComment(rest));
          if (Array.isArray(items)) result.workspace = items.filter((item) => typeof item === 'string');
        }
        if (key === 'name' && rest) result.name = scalar(rest);
        if (key === 'version' && rest) result.version = scalar(rest);
        // `resolution: workspace` 说明本包是某个 workspace 的成员
        if (key === 'resolution' && rest) result.resolution = scalar(rest);
        subSection = null;
        continue;
      }
    }

    // workspace 成员列表：`workspace:` 下一行起是 `  - app` 形态
    if (section === 'workspace') {
      const m = line.match(/^-\s*(.+)$/);
      if (m) result.workspace.push(scalar(m[1]));
      continue;
    }

    if (section === 'environment' && indent > 0) {
      const m = line.match(/^([\w]+):\s*(.*)$/);
      if (m) result.environment[m[1]] = scalar(m[2]);
      continue;
    }

    if (section === 'dependencies' || section === 'dev_dependencies' || section === 'dependency_overrides') {
      // ★ 依赖名缩进不能写死 2（issue #13）：合法 pubspec 也用 4 空格风格。
      //   以本区块**首个一级子行**的缩进为基准：等于它的才是依赖名，更深的是该依赖的详细配置。
      depLineCount[section] += 1;
      if (depEntryIndent == null) depEntryIndent = indent;
      if (indent === depEntryIndent) {
        const m = line.match(/^(['"]?)([A-Za-z_][\w-]*)\1:\s*(.*)$/);
        if (m) {
          currentDep = m[2];
          const val = scalar(m[3]);
          const flow = m[3].trimStart().startsWith('{') ? parseYamlScalar(stripInlineComment(m[3])) : null;
          const bucket = section === 'dev_dependencies' ? result.devDependencies
            : section === 'dependency_overrides' ? result.dependencyOverrides
              : result.dependencies;
          const dep = { spec: val || null, kind: val ? 'hosted' : 'block', lines: [i + 1] };
          if (flow && typeof flow === 'object') {
            dep.spec = flow.version == null ? null : String(flow.version);
            if (flow.git) Object.assign(dep, { kind: 'git', url: flow.git.url ?? flow.git, gitPath: flow.git.path });
            else if (flow.path) Object.assign(dep, { kind: 'path', path: String(flow.path) });
            else if (flow.sdk) Object.assign(dep, { kind: 'sdk', sdk: String(flow.sdk) });
          }
          bucket[currentDep] = dep;
        } else {
          result.warnings.push(`${section} 的缩进行无法归属为依赖名：${line}`);
        }
        continue;
      }
      if (indent < depEntryIndent) {
        // 比已确立的依赖名更浅 —— 缩进风格不一致（在 YAML 里本身就是非法结构），
        // 不能像旧实现那样静默丢弃。
        result.warnings.push(`${section} 缩进不一致，已跳过：${line}`);
        continue;
      }
      // 依赖的详细配置（缩进 > 依赖名），识别 path / git / sdk
      if (currentDep) {
        const bucket = section === 'dev_dependencies' ? result.devDependencies
          : section === 'dependency_overrides' ? result.dependencyOverrides
            : result.dependencies;
        const d = bucket[currentDep];
        if (!d) continue;
        if (/^path:\s*/.test(line)) {
          const value = scalar(line.replace(/^path:\s*/, ''));
          if (d.kind === 'git') d.gitPath = value;
          else { d.kind = 'path'; d.path = value; }
        } else if (/^git:\s*/.test(line)) {
          d.kind = 'git';
          const spec = parseYamlScalar(stripInlineComment(line.replace(/^git:\s*/, '')));
          if (spec && typeof spec === 'object') Object.assign(d, { url: spec.url, gitPath: spec.path });
          else if (spec) d.url = String(spec);
        }
        else if (/^url:\s*/.test(line) && d.kind === 'git') { d.url = scalar(line.replace(/^url:\s*/, '')); }
        else if (/^sdk:\s*/.test(line)) { d.kind = 'sdk'; d.sdk = scalar(line.replace(/^sdk:\s*/, '')); }
        else if (/^version:\s*/.test(line)) { d.spec = scalar(line.replace(/^version:\s*/, '')); }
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
        result.pluginImplements = scalar(line.match(/^implements:\s*(.+)$/)[1]);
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
        const rest = scalar(restRaw);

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

  // 有子行却一个依赖都没解析出来 → 必须告警，不能静默（issue #13 的根因就是静默）
  for (const [sec, bucket] of [
    ['dependencies', result.dependencies],
    ['dev_dependencies', result.devDependencies],
    ['dependency_overrides', result.dependencyOverrides],
  ]) {
    if (depLineCount[sec] > 0 && Object.keys(bucket).length === 0) {
      result.warnings.push(`${sec} 有 ${depLineCount[sec]} 行子内容，但没有任何依赖被解析出来`);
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
  // ★ switch 形态必须先匹配（P-152）：system_info2 4.2.0 的 7 个平台文件全是
  //   `switch (Platform.operatingSystem)` 且只列 android/linux/macos/windows，
  //   ohos 落 default → `UnsupportedError`。只记 "Platform.operatingSystem" 会把
  //   它当成"需确认语义"的软提示，看不出这是**整包不可用**。
  { re: /\bswitch\s*\(\s*Platform\.operatingSystem\s*\)/g, kind: 'switch (Platform.operatingSystem)' },
  { re: /\bPlatform\.operatingSystem\b/g, kind: 'Platform.operatingSystem' },
  { re: /\bdefaultTargetPlatform\s*==\s*TargetPlatform\./g, kind: 'defaultTargetPlatform ==' },
  { re: /\bTargetPlatform\.(android|iOS|macOS|windows|linux|fuchsia)\b/g, kind: 'TargetPlatform.xxx' },
  { re: /\bkIsWeb\b/g, kind: 'kIsWeb' },
];

/** 通道 / FFI 调用模式 */
const CHANNEL_PATTERNS = [
  // ★ `OptionalMethodChannel` 必须显式列出（P-67）：dynamic_color 1.8.1 用它。
  //
  //   ★ 只列 `OptionalMethodChannel` 一个 —— 这是查过 SDK 的事实，不是省略：
  //     `grep -n '^class Optional' flutter/lib/src/services/*.dart` 在
  //     oh-3.35.7-release（Flutter 3.35.8-ohos-1.0.4）里**只有**
  //     platform_channel.dart:628 的 `class OptionalMethodChannel extends MethodChannel`。
  //     没有 OptionalEventChannel、也没有 OptionalBasicMessageChannel。
  //     第一版曾按"同类还有"的推测写了 OptionalEventChannel，那是没量过的断言，已删。
  //     （真要有，本文件的 S18 会红；现在它是按实测清单守着的。）
  //
  //   ★ 加了分组之后，通道名从第 1 组变成第 2 组 —— `findMatches` 固定取 `m[1]`，
  //     不显式声明 group 就会把**类名**当成通道名。S18 就是为这条抓出来的。
  { re: /\b(?:MethodChannel|OptionalMethodChannel)\s*(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]/g, kind: 'MethodChannel', group: 1 },
  { re: /\bEventChannel\s*\(\s*['"]([^'"]+)['"]/g, kind: 'EventChannel', group: 1 },
  { re: /\bBasicMessageChannel\s*<[^>]*>\s*\(\s*['"]([^'"]+)['"]/g, kind: 'BasicMessageChannel', group: 1 },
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
  for (const [name, dir] of parsePackageConfigMap(cfgRaw, cfgDir)) {
    if (!out.has(name)) out.set(name, dir);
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

/**
 * 平台分支采集（P-152）。
 *
 * ★ 同一个 `Platform.operatingSystem` 有两种截然不同的语义：
 *   · `if (Platform.operatingSystem == 'linux')` —— 条件判断，ohos 走 else 不一定坏；
 *   · `switch (Platform.operatingSystem) { case 'linux': … default: throw }` ——
 *     ohos 落 default，**整包不可用**。
 * 两者必须分开记，不能合并成一条软提示。同一行命中 switch 时不再重复记普通命中。
 */
const PLATFORM_BRANCH_HARD_RISK = new Set([
  'Platform.isAndroid', 'Platform.isIOS', 'Platform.isMacOS', 'Platform.isWindows',
  'Platform.isLinux', 'Platform.isFuchsia', 'defaultTargetPlatform ==', 'TargetPlatform.xxx',
]);

/** 把注释替换成空格（保留换行与字符偏移）——注释掉的代码不得成为判据证据。 */
export function blankComments(text) {
  const out = text.split('');
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      out[i] = ' '; out[i + 1] = ' '; i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      if (i < n) { out[i] = ' '; out[i + 1] = ' '; i += 2; }
      continue;
    }
    if (c === "'" || c === '"') {
      const triple = text[i + 1] === c && text[i + 2] === c;
      const seq = triple ? c.repeat(3) : c;
      i += seq.length;
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text.startsWith(seq, i)) { i += seq.length; break; }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

function computeLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineOfOffset(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** 若 i 处是注释或字符串，返回跳过后下标；否则返回 null。 */
export function skipNonCode(code, i) {
  const ch = code[i];
  if (ch === '/' && code[i + 1] === '/') {
    const nl = code.indexOf('\n', i);
    return nl < 0 ? code.length : nl + 1;
  }
  if (ch === '/' && code[i + 1] === '*') {
    const end = code.indexOf('*/', i + 2);
    return end < 0 ? code.length : end + 2;
  }
  if (ch === "'" || ch === '"') {
    const triple = code[i + 1] === ch && code[i + 2] === ch;
    const seq = triple ? ch.repeat(3) : ch;
    let j = i + seq.length;
    while (j < code.length) {
      if (code[j] === '\\') { j += 2; continue; }
      if (code.startsWith(seq, j)) return j + seq.length;
      j += 1;
    }
    return code.length;
  }
  return null;
}

/**
 * 扫描 switch 块（从 { 开始），只在第一层判断覆盖情况：
 *   statement switch → `default:`
 *   expression switch → `_ =>`
 * 嵌套 switch 的 default 不得给外层豁免。
 * hasTargetPlatformCase：第一层出现 TargetPlatform 枚举 case（含 case X: 与 X => 两种）。
 */
export function analyzeSwitchBody(code, openIdx) {
  let endIdx = -1;
  const stack = [];
  let expressionStart = true;
  let hasDefault = false;
  let hasOhos = false;
  let hasOhosString = false;
  let hasTargetPlatformCase = false;
  for (let i = openIdx; i < code.length; i += 1) {
    const char = code[i];
    if (stack.length === 1) {
      const tail = code.slice(i);
      const statement = /^(?:case\s+|default\s*:)/.exec(tail);
      const startsStatement = statement && !/[\w$]/.test(code[i - 1] ?? '');
      const startsExpression = expressionStart && /[^\s]/.test(char)
        && !tail.startsWith('//') && !tail.startsWith('/*');
      if (startsStatement || startsExpression) {
        if (/^default\s*:/.test(tail) || /^(?:_|(?:var|final)\s+[\w$]+)\s*=>/.test(tail)) {
          hasDefault = true;
        }
        const pattern = tail.match(/^(?:case\s+)?((?:TargetPlatform\.\w+|['"][\w-]+['"])(?:\s*\|\|\s*(?:TargetPlatform\.\w+|['"][\w-]+['"]))*)\s*(?=:|=>|when\b)/)?.[1];
        if (pattern) {
          const guarded = /\bwhen\b/.test(tail.slice((statement?.[0].length ?? 0) + pattern.length).trimStart().split(/:|=>/, 1)[0]);
          if (/\bTargetPlatform\./.test(pattern)) hasTargetPlatformCase = true;
          if (!guarded && /\bTargetPlatform\.ohos\b/.test(pattern)) hasOhos = true;
          if (!guarded && /['"]ohos['"]/.test(pattern)) hasOhosString = true;
        }
        expressionStart = false;
      }
      if (char === ',') expressionStart = true;
    }
    const skipped = skipNonCode(code, i);
    if (skipped !== null) { i = skipped - 1; continue; }
    if ('({['.includes(char)) stack.push(char);
    else if (')}]'.includes(char)) {
      stack.pop();
      if (!stack.length) { endIdx = i; break; }
    }
  }
  return { hasDefault, hasOhos, hasOhosString, hasTargetPlatformCase, endIdx };
}

/**
 * 找出所有 switch 块，并标出 selector 与行号。
 * 不假设 selector 的写法：`defaultTargetPlatform`、`themeData.platform`、
 * `Theme.of(context).platform` 都可能是 TargetPlatform。判定靠块内 case 是否为 TargetPlatform 枚举。
 */
export function findSwitchBlocks(code) {
  const starts = computeLineStarts(code);
  const out = [];
  let i = 0;
  while (i < code.length) {
    const skipped = skipNonCode(code, i);
    if (skipped !== null) { i = skipped; continue; }
    if (code.startsWith('switch', i) && !/[\w$]/.test(code[i - 1] ?? '')) {
      let j = i + 'switch'.length;
      while (j < code.length && /\s/.test(code[j])) j += 1;
      if (code[j] !== '(') { i += 1; continue; }
      let parenDepth = 0;
      let close = -1;
      let k = j;
      while (k < code.length) {
        const sk = skipNonCode(code, k);
        if (sk !== null) { k = sk; continue; }
        if (code[k] === '(') parenDepth += 1;
        else if (code[k] === ')') {
          parenDepth -= 1;
          if (parenDepth === 0) { close = k; break; }
        }
        k += 1;
      }
      if (close < 0) break;
      let b = close + 1;
      while (b < code.length && /\s/.test(code[b])) b += 1;
      if (code[b] !== '{') { i = close + 1; continue; }
      const info = analyzeSwitchBody(code, b);
      if (info.endIdx < 0) { i = b + 1; continue; }
      out.push({
        selector: code.slice(j + 1, close).trim(),
        openIdx: b,
        startLine: lineOfOffset(starts, i),
        endLine: lineOfOffset(starts, info.endIdx),
        ...info,
      });
      // ★ 继续扫块内部（issue #14）：嵌套 switch 也是独立的穷尽性判定对象。
      //   旧实现跳到 info.endIdx + 1，内层块永远进不了穷尽性检查 ——
      //   外层 switch 存在时，内层缺 TargetPlatform.ohos 被静默漏报。
      //   hasDefault/hasOhos 由 analyzeSwitchBody 只按第一层统计，内层 default
      //   不会给外层豁免，因此继续扫描不会改变外层归属。
      i = b + 1;
      continue;
    }
    i += 1;
  }
  return out;
}

export function pushPlatformBranches({ text, relFile, inLocalDep, sink }) {
  const code = blankComments(text);
  const lines = text.split(/\r?\n/);
  const hits = [];
  for (const p of PLATFORM_BRANCH_PATTERNS) {
    hits.push(...findMatches(code, p.re, p.kind));
  }
  // 证据必须回填原始行（code 里注释已被空格替换）
  for (const h of hits) h.text = (lines[h.line - 1] ?? '').trim().slice(0, 200);

  const switchBlocks = findSwitchBlocks(code);
  const tpSwitchRanges = switchBlocks.filter((b) => b.hasTargetPlatformCase);
  const insideTpSwitch = (line) => tpSwitchRanges.some((r) => line >= r.startLine && line <= r.endLine);
  const switchLines = new Set(
    hits.filter((h) => h.kind === 'switch (Platform.operatingSystem)').map((h) => h.line),
  );
  // 同一行的 `defaultTargetPlatform == TargetPlatform.x` 已经单独记一条，不再重复记 TargetPlatform.xxx
  const cmpLines = new Set(
    hits.filter((h) => h.kind === 'defaultTargetPlatform ==').map((h) => h.line),
  );
  const seen = new Set();

  const emit = (kind, line, risk) => {
    const key = `${line}|${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    sink.push({
      kind,
      file: relFile,
      line,
      text: (lines[line - 1] ?? '').trim().slice(0, 200),
      inLocalDep,
      risk,
    });
  };

  for (const hit of hits) {
    if (hit.kind === 'Platform.operatingSystem' && switchLines.has(hit.line)) continue;
    // 枚举 switch 已单独判定；其内部的 case 标签不重复记「落到 else」
    if (hit.kind === 'TargetPlatform.xxx' && (insideTpSwitch(hit.line) || cmpLines.has(hit.line))) continue;
    // 同一行多次出现（如三元表达式里两次 Platform.operatingSystem）只记一条
    let risk;
    if (hit.kind === 'switch (Platform.operatingSystem)') {
      if (switchBlocks.some((b) => b.startLine === hit.line && b.hasOhosString)) continue;
      risk = 'ohos 不是 switch 的任何 case → 落 default（常见为抛 UnsupportedError，整包不可用）';
    } else if (hit.kind === 'Platform.operatingSystem') {
      risk = 'kIsWeb / Platform.operatingSystem 需确认 else 分支在 ohos 上的语义';
    } else if (PLATFORM_BRANCH_HARD_RISK.has(hit.kind)) {
      // 鸿蒙会落到 else —— 这是判据的核心结论，不是备注
      risk = 'ohos 不匹配任何分支 → 落到 else，编译通过但行为错误';
    } else {
      risk = 'kIsWeb / Platform.operatingSystem 需确认 else 分支在 ohos 上的语义';
    }
    emit(hit.kind, hit.line, risk);
  }

  // ★ P-196：TargetPlatform 枚举穷尽 switch 缺 ohos → 编译期硬失败。
  //   实测 material_ui 1.11.1 / cupertino_ui 1.1.7：168 处
  //   "not exhaustively matched ... doesn't match 'TargetPlatform.ohos'"。
  for (const b of tpSwitchRanges) {
    if (b.hasDefault || b.hasOhos) continue;
    emit('switch (TargetPlatform)', b.startLine,
      'TargetPlatform 是枚举：OHOS SDK 增加 TargetPlatform.ohos 后 switch 不再穷尽 → 编译失败'
      + '（必须补 case TargetPlatform.ohos 或 default/_ 分支）');
  }
}

/**
 * 跨行形态的通道声明。
 *
 * ★ 为什么必须有这个函数（P-67，被 `dynamic_color` 打出来）：
 *   Dart 代码格式化器会把长参数换行，于是极常见的写法是
 *
 *     static const channel = OptionalMethodChannel(
 *       'io.material.plugins/dynamic_color',
 *     );
 *
 *   `findMatches()` 是**逐行**跑的，构造调用与通道名不在同一行 → 一条都抓不到。
 *   实测 `dynamic_color` 1.7.0：行级正则命中 **[]**，而它有 1 个通道 / 2 个方法。
 *
 *   后果链比"少记一条日志"严重得多：
 *     扫描 0 通道 → protocol 判不出（`PROTOCOL.NONE`）→ triage 判 T3「空实现」
 *     → gen_bridge 走 T3 分支生成一个没有通道的壳 → Gate 3 的 C3/C5 因为
 *     "根本没有 MethodChannel" 而失败，而失败原因看起来像"模板写坏了"。
 *   真实缺口却在**阶段 2**：这是一个标准 MethodChannel 插件，本该判 T2。
 *
 *   做法：只对**跨行**的构造调用做一次文本级拼接匹配。限定两种形态
 *   （`Xxx( <字符串>...)`），并且不跨过 `;` —— 不至于把整文件当一整行乱匹配。
 */
const CHANNEL_MULTILINE_RE = /\b(MethodChannel|OptionalMethodChannel|EventChannel|BasicMessageChannel)\s*(?:<[^>]*>)?\s*\(\s*['"]([^'"\n]+)['"]/g;

export function findChannelsMultiline(text) {
  const out = [];
  // 把换行折叠成空格再匹配，但**保留行号**：用前缀长度反查
  const lines = text.split(/\r?\n/);
  const offsets = [];
  let acc = 0;
  for (const l of lines) { offsets.push(acc); acc += l.length + 1; }
  const flat = lines.join('\n').replace(/\n/g, ' ');
  CHANNEL_MULTILINE_RE.lastIndex = 0;
  let m;
  while ((m = CHANNEL_MULTILINE_RE.exec(flat)) !== null) {
    const pos = m.index;
    // 该位置属于第几行
    let lineNo = 1;
    for (let i = 0; i < offsets.length; i += 1) {
      if (offsets[i] <= pos) lineNo = i + 1; else break;
    }
    // 跨行才有意义 —— 同行的情况 findMatches 已经处理过，重复记录会重复计数
    const oneLine = lines[lineNo - 1] ?? '';
    const sameLineHit = new RegExp(`\\b${m[1]}\\s*(?:<[^>]*>)?\\s*\\(\\s*['"]`).test(oneLine);
    if (!sameLineHit) {
      out.push({
        kind: m[1], channel: m[2], line: lineNo,
        text: oneLine.trim().slice(0, 200),
        multiline: true,
      });
    }
    if (m.index === CHANNEL_MULTILINE_RE.lastIndex) CHANNEL_MULTILINE_RE.lastIndex += 1;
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
/**
 * 把"flutter pub deps 没产出 JSON"归类。纯函数，可被合成输入直接验证。
 *
 * ★ 两类上游失败在 stderr 里形状完全不同，但都表现为 exit=0 + stdout 空：
 *   · version solving failed（依赖约束冲突）
 *   · only supports null safety（SDK 下界 < 2.12）
 *   不分类就只能报"输出中找不到 JSON"，把上游问题伪装成工具问题。
 */
export function classifyPubDepsFailure({ code = null, stdout = '', stderr = '' } = {}) {
  const out = String(stdout ?? '');
  if (out.includes('{')) return null;              // 有 JSON 就不属于本函数的职责
  const err = String(stderr ?? '');
  if (/version solving failed/i.test(err)) {
    return {
      reason: 'pub-version-solving-failed',
      error: `flutter pub deps 未产出 JSON：依赖求解失败（version solving failed，exit=${code}）`,
      evidence: err.slice(-1500),
    };
  }
  if (/only supports null safety|must be 2\.12\.0/i.test(err)) {
    return {
      reason: 'pub-null-safety-floor',
      error: `flutter pub deps 未产出 JSON：工程 SDK 下界低于 2.12（exit=${code}）`,
      evidence: err.slice(-1500),
    };
  }
  // ★ 实测 l2_folio：pubspec 里 `git: {url: git://github.com/...}`，git:// 协议在受限网络
  //   直接超时，pub 打 `Git error. Command: git clone --mirror ...` + `exit code: 128`，
  //   退出码仍可能是 0。旧分类落到 no-json，把"网络拉不到 git 依赖"说成"工具没拿到 JSON"，
  //   让人去查 PUB_CACHE —— 而真正要做的是给 git 配镜像（insteadOf）或改用 https。
  if (/Git error|git clone|unable to connect to (?:github|gitlab)\.com|Could not resolve host/i.test(err)) {
    return {
      reason: 'pub-git-source-failed',
      error: `flutter pub deps 未产出 JSON：git 依赖拉取失败（exit=${code}）`,
      evidence: err.slice(-1500),
    };
  }
  return {
    reason: 'no-json',
    error: `flutter pub deps 退出码 ${code} 但输出中没有 JSON`,
    evidence: (err || out).slice(-1500),
  };
}

async function resolveDeps(projectDir, flutterPath) {
  const flutter = flutterPath ?? 'flutter';
  const r = await run(flutter, ['pub', 'deps', '--json'], {
    cwd: projectDir, timeoutMs: 180_000,
  });
  if (!r.ok) {
    // ★ 报错必须区分三种"失败"，它们的处置完全不同（P-65 的第二处）：
    //   ① spawnError（ENOENT 等）—— 命令**根本没跑起来**，flutter 不在 PATH 上。
    //      旧代码统一打印 `exit=${r.code}`，此时 code 是 null，于是报成
    //      `flutter pub deps 失败（exit=null）`。读者会去查工程和 pub，而真正该查的是
    //      "这台机器上 flutter 在哪"。这正是本项目反复出现的"结论形状对、事实错"。
    //   ② timedOut —— 跑起来了但超时，可能是网络/首次初始化，值得重试。
    //   ③ 真实退出码 —— 工程的依赖确实解不开（SDK 约束不满足 / git 依赖拉不到）。
    const how = r.spawnError
      ? `命令未能启动（${r.spawnError}）——『${flutter}』不可执行，请确认 flutter 路径或 --flutter-bin`
      : r.timedOut
        ? `超时（${Math.round(r.durationMs / 1000)}s）—— 可能是首次初始化或网络阻塞`
        : `失败（exit=${r.code}）`;
    return {
      ok: false,
      reason: r.spawnError ? 'spawn-error' : r.timedOut ? 'timeout' : 'exit-nonzero',
      error: `flutter pub deps ${how}`,
      evidence: (r.stderr || r.stdout).slice(0, 1200),
      executedCommand: `${flutter} pub deps --json`,
      executedIn: projectDir,
      packages: [],
    };
  }
  // stdout 里可能混有前置日志，取最后一个 JSON 对象
  const raw = r.stdout;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    // ★ 实测（l2_mhabit + /tmp/pubresolve_repro 两个独立工程）：依赖求解失败时
    //   `flutter pub deps --json` **exit=0**，stdout 为空，真正的结论只在 stderr
    //   的最后几行（"So, because … version solving failed."）。
    //   旧实现丢掉 stderr，只报"输出中找不到 JSON" —— 于是"上游依赖约束冲突"
    //   在账本里长得像"工具没拿到 JSON"，处置方向完全相反。
    const f = classifyPubDepsFailure({ code: r.code ?? null, stdout: raw, stderr: r.stderr });
    return {
      ok: false, ...f,
      executedCommand: `${flutter} pub deps --json`,
      executedIn: projectDir,
      exitCode: r.code ?? null,
      packages: [],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch (e) {
    return { ok: false, reason: 'bad-json', error: `JSON 解析失败：${e.message}`,
      evidence: (String(r.stderr ?? '') || raw).slice(-1200),
      executedCommand: `${flutter} pub deps --json`, executedIn: projectDir, packages: [] };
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
// 布局定位：工程根 ≠ 应用包（pub workspace）
// ─────────────────────────────────────────────────────────────

/**
 * 从扫描根定位**真正的应用包目录**。
 *
 * ★ 为什么必须有这一步（P-65，被 l3_localsend 打出来）：
 *   pub 从 Dart 3.6 起支持 workspace（monorepo 共享一份解析结果）。这类工程的根
 *   `pubspec.yaml` 长这样：
 *
 *     name: _localsend_workspace
 *     workspace:
 *       - app
 *       - packages/localsend_isolates
 *   成员包则写 `resolution: workspace`。根包**没有 lib/、没有 flutter 依赖**，
 *   它只是个 shell。把根当应用包扫，会得到：
 *     · lib/ 不存在 → dart_files=0 / dart_loc=0 / 零通道 / 零 Platform 分支
 *     · 在根跑 `flutter pub deps` → 依赖解析失败 → packages=0
 *   两份"0"合起来，graph 里 `packages: []`，`gatePreview.readyForTriage=false`。
 *   而 reason 写的是"依赖未解析"—— 读者会去查 pub 和网络，真相是**扫错了目录**。
 *   现成的应用源码就在 app/lib 下（实测 273 个 .dart），一个都没进图。
 *
 * 判据（不猜，逐条可复核）：
 *   · 根 pubspec 有 `workspace:` 且根自身**不是** Flutter 应用（无 flutter sdk 依赖、
 *     无 lib/）→ workspace 布局，成员里挑应用包
 *   · 成员里"有 lib/ 且依赖 flutter sdk"的视为候选；多个候选时取 .dart 文件最多者，
 *     并把歧义**显式记下来**（不许静默挑一个）
 *
 * 其余情况一律返回 projectDir 本身 —— 普通单包工程的行为一个字节都不变。
 *
 * @returns {Promise<{appDir:string, layout:string, workspace:string[], candidates:object[], ambiguous:boolean, reason:string}>}
 */
export async function locateAppDir(projectDir, rootPubspec, deps = {}) {
  const isDirFn = deps.isDir ?? isDir;
  const readTextFn = deps.readText ?? readText;
  const walkFn = deps.walk ?? walk;
  const parseFn = deps.parsePubspec ?? parsePubspec;

  const plain = (reason) => ({
    appDir: projectDir, layout: 'plain', workspace: [], candidates: [], ambiguous: false, reason,
  });

  const members = rootPubspec?.workspace ?? [];
  if (!members.length) return plain('根 pubspec 未声明 workspace');

  // 根自身能不能当应用包？能就不动它（workspace 根同时是应用是完全合法的写法）
  const rootHasLib = await isDirFn(path.join(projectDir, 'lib'));
  const rootHasFlutter = Object.values(rootPubspec.dependencies ?? {}).some((d) => d.sdk === 'flutter');
  if (rootHasLib && rootHasFlutter) return plain('workspace 根自身即应用包（有 lib/ 且依赖 flutter sdk）');

  const candidates = [];
  for (const rel of members) {
    const dir = path.resolve(projectDir, rel);
    if (!(await isDirFn(dir))) continue;
    const text = await readTextFn(path.join(dir, 'pubspec.yaml'));
    if (!text) continue;
    const p = parseFn(text);
    const hasLib = await isDirFn(path.join(dir, 'lib'));
    // 只认"有 lib 且依赖 flutter sdk"的成员 —— 纯 Dart 工具包不是应用包
    const isApp = hasLib && Object.values(p.dependencies ?? {}).some((d) => d.sdk === 'flutter');
    const dartCount = hasLib
      ? (await walkFn(path.join(dir, 'lib'), { maxDepth: 12, filter: (x) => x.endsWith('.dart') })).length
      : 0;
    candidates.push({ dir, rel, name: p.name, isApp, hasLib, dartFiles: dartCount, resolution: p.resolution });
  }

  const apps = candidates.filter((c) => c.isApp);
  if (!apps.length) {
    return {
      appDir: projectDir, layout: 'workspace', workspace: members, candidates,
      ambiguous: false,
      reason: `workspace 声明了 ${members.length} 个成员，但无一满足"有 lib/ 且依赖 flutter sdk"——退回根目录扫描，需人工确认`,
    };
  }
  // 多个候选：取 .dart 最多者，但把歧义标出来（静默挑选是最坏的处置）
  apps.sort((a, b) => b.dartFiles - a.dartFiles);
  const chosen = apps[0];
  return {
    appDir: chosen.dir,
    layout: 'workspace',
    workspace: members,
    candidates,
    ambiguous: apps.length > 1,
    reason: `workspace 布局：应用包 ${chosen.name} 位于 ${chosen.rel}/（${chosen.dartFiles} 个 .dart）`
      + (apps.length > 1 ? `；另有 ${apps.length - 1} 个候选：${apps.slice(1).map((a) => a.name).join(', ')}` : ''),
  };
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

    /** 合成工程 fixture 的临时根目录，断言跑完后统一清理。 */
    const tmpRoots = [];

    /** 把极简 pubspec 结构序列化成 YAML 文本（只覆盖解析器认得的字段）。 */
    const yamlOf = (spec) => {
      const lines = [`name: ${spec.name}`];
      if (spec.workspace) {
        lines.push('workspace:');
        for (const w of spec.workspace) lines.push(`  - ${w}`);
      }
      if (spec.dependencies) {
        lines.push('dependencies:');
        for (const [k, v] of Object.entries(spec.dependencies)) {
          if (v && typeof v === 'object' && v.sdk) { lines.push(`  ${k}:`); lines.push(`    sdk: ${v.sdk}`); }
          else lines.push(`  ${k}: ${v}`);
        }
      }
      return `${lines.join('\n')}\n`;
    };

    /**
     * 在临时目录里铺一个"工程"：
     *   · '' 表示工程根；其余 key 是相对路径
     *   · 声明了 dependencies 的目录会额外建 lib/（区分"应用包"与"纯清单包"的关键）
     * 落真实磁盘而不是注入假 fs —— locateAppDir 的判据里就有"lib/ 是否存在"，
     * 用假 fs 等于把被测条件自己写一遍，测不出任何东西。
     */
    const makeFixture = async (spec) => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'scan-ws-'));
      tmpRoots.push(root);
      for (const [rel, s] of Object.entries(spec)) {
        const dir = rel ? path.join(root, rel) : root;
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'pubspec.yaml'), yamlOf(s), 'utf8');
        if (s.dependencies) await mkdir(path.join(dir, 'lib'), { recursive: true });
      }
      return { root, text: (rel) => yamlOf(spec[rel]), deps: {} };
    };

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

    // ── S10–S14：pub workspace 布局（P-65）──
    // 一律用**合成 fixture**，不依赖本机磁盘上的真实工程 —— 否则换台机器就红，
    // 这种"只在我这能过"的断言比没有更糟。

    // S10 正向：workspace 根 + 应用成员 → 必须定位到成员目录
    {
      const fx = await makeFixture({
        '': { name: '_ws', workspace: ['app', 'packages/util'] },
        app: { name: 'real_app', dependencies: { flutter: { sdk: 'flutter' } } },
        'packages/util': { name: 'util', dependencies: {} },
      });
      const r = await locateAppDir(fx.root, parsePubspec(fx.text('')), fx.deps);
      push('S10', 'pub workspace：根无 lib 时定位到应用成员目录',
        r.layout === 'workspace' && r.appDir === path.join(fx.root, 'app') && r.ambiguous === false,
        JSON.stringify({ layout: r.layout, appDir: path.relative(fx.root, r.appDir), why: r.reason }));
    }

    // S11 负向 ★ 治 P-65 的关键一条：workspace 根**不得**被当成应用包。
    //   旧实现正是在根上找 lib/、在根上跑 pub deps，于是 0 文件 0 依赖。
    //   断言刻意同时检查"选中了成员"和"不是根"—— 只查前者的话，退回根也可能糊过去。
    {
      const fx = await makeFixture({
        '': { name: '_ws', workspace: ['app'] },
        app: { name: 'real_app', dependencies: { flutter: { sdk: 'flutter' } } },
      });
      const r = await locateAppDir(fx.root, parsePubspec(fx.text('')), fx.deps);
      push('S11', '反向：workspace 根不得被当作应用包（必须在成员里选）',
        r.appDir !== fx.root && r.appDir === path.join(fx.root, 'app'),
        `chosen=${path.relative(fx.root, r.appDir) || '(根)'}`);
    }

    // S12 负向：workspace 成员里没有应用包时，必须**如实说明**并退回根，
    //   不许静默挑一个纯 Dart 工具包当应用（那会把"没找到"包装成"判完了"）。
    {
      const fx = await makeFixture({
        '': { name: '_ws', workspace: ['packages/a', 'packages/b'] },
        'packages/a': { name: 'a', dependencies: {} },
        'packages/b': { name: 'b', dependencies: {} },
      });
      const r = await locateAppDir(fx.root, parsePubspec(fx.text('')), fx.deps);
      push('S12', '反向：成员均非 Flutter 应用时退回根并说明原因，不静默挑选',
        r.appDir === fx.root && /无一满足/.test(r.reason) && r.candidates.length === 2,
        JSON.stringify({ appDirIsRoot: r.appDir === fx.root, why: r.reason }));
    }

    // S13 普通单包工程：locateAppDir 必须**原样返回根目录**（对既有工程行为零变化）
    {
      const fx = await makeFixture({
        '': { name: 'plain_app', dependencies: { flutter: { sdk: 'flutter' } } },
      });
      const r = await locateAppDir(fx.root, parsePubspec(fx.text('')), fx.deps);
      push('S13', '普通单包工程：appDir 恒等于工程根，layout=plain',
        r.appDir === fx.root && r.layout === 'plain',
        JSON.stringify({ layout: r.layout, appDir: path.relative(fx.root, r.appDir) || '(根)' }));
    }

    // S14 ★ 报错不得把"命令没跑起来"写成 exit=null。
    //   P-65 的第二处：resolveDeps 旧实现无条件打印 `exit=${r.code}`，spawnError 时
    //   code 为 null，于是报成 `flutter pub deps 失败（exit=null）`，读者去查工程与网络，
    //   而真正该查的是"这台机器上 flutter 在哪"。断言喂一个必然 ENOENT 的命令，
    //   检查结构化字段 reason，而不是匹配人读文案。
    {
      const r = await resolveDeps(process.cwd(), 'flutter-definitely-not-installed-xyz');
      push('S14', 'flutter 不在 PATH 时必须报 spawn-error，不得报成 exit=null',
        r.ok === false && r.reason === 'spawn-error' && /未能启动/.test(r.error) && !/exit=null/.test(r.error),
        `reason=${r.reason} error=${r.error}`);
    }

    // S15 workspace 根 pubspec 的 workspace 成员列表必须被解析出来
    //   （解析不到 = 后面 locateAppDir 直接当普通工程处理，静默退回旧行为）
    {
      const p = parsePubspec([
        'name: _ws',
        'workspace:',
        '  - app',
        '  - packages/foo',
        'environment:',
        '  sdk: ^3.11.0',
      ].join('\n'));
      push('S15', 'pubspec 解析出 workspace 成员列表与 resolution 字段',
        p.workspace.length === 2 && p.workspace[0] === 'app'
        && p.workspace[1] === 'packages/foo' && p.environment.sdk === '^3.11.0',
        JSON.stringify({ workspace: p.workspace, sdk: p.environment.sdk }));
    }

    // ── S16–S18：跨行通道声明 + OptionalMethodChannel（P-67）──

    // S16 ★ 通道名写到下一行时也必须抓到。这是 dynamic_color 1.7.0 的真实形态：
    //   Dart 格式化器把长参数换行，行级正则命中 []。
    {
      const src = [
        'class P {',
        "  static const channel = OptionalMethodChannel(",
        "    'io.material.plugins/dynamic_color',",
        '  );',
        '}',
      ].join('\n');
      const r = findChannelsMultiline(src);
      push('S16', '通道名换行到下一行时仍要抓到（跨行构造调用）',
        r.length === 1 && r[0].channel === 'io.material.plugins/dynamic_color' && r[0].line === 2,
        JSON.stringify(r));
    }

    // S17 同行写法不得被跨行函数重复记录（否则通道数翻倍，下游按数配对全错）
    {
      const src = "final ch = MethodChannel('same/line');";
      const r = findChannelsMultiline(src);
      push('S17', '反向：同行的构造调用不得被跨行函数再记一次（防重复计数）',
        r.length === 0, JSON.stringify(r));
    }

    // S18 `OptionalMethodChannel` 是 Flutter SDK 的正式 API，漏了它等于把
    //   "可选的通道"当成"没有通道" → 判 T3 空实现 → 真机 MissingPluginException。
    //
    //   ★ 这条断言**曾经把臆断锁进代码**：第一版要求同时识别 `OptionalEventChannel`，
    //     而那个类在 SDK 里根本不存在。实测（oh-3.35.7-release，Flutter 3.35.8-ohos-1.0.4）：
    //       grep -n '^class Optional' flutter/lib/src/services/*.dart
    //       → platform_channel.dart:628 class OptionalMethodChannel extends MethodChannel
    //     只有这一条。
    //   为什么这是真问题而不只是笔误：断言要求一个不存在的类被识别，就等于
    //   要求正则写宽；而正则写宽后会凭空生出通道名 —— `OptionalEventChannel('x/y')`
    //   会被当成 EventChannel 进产物，生成一个 Dart 侧永远不会调用的野通道。
    //   "断言把错误的事实固化"比"没有断言"更坏：它会让后来者以为这是已验证的行为。
    {
      const src = [
        "final a = OptionalMethodChannel('opt/method');",
        "final c = EventChannel('plain/event');",
      ].join('\n');
      let hits = [];
      for (const p of CHANNEL_PATTERNS) hits.push(...findMatches(src, p.re, p.kind));
      const chans = hits.map((h) => h.channel).sort();
      push('S18', 'OptionalMethodChannel 必须被识别为通道（kind 归一化为 MethodChannel）',
        chans.includes('opt/method') && chans.includes('plain/event')
        && hits.filter((h) => h.channel === 'opt/method').every((h) => h.kind === 'MethodChannel'),
        JSON.stringify(hits.map((h) => `${h.kind}:${h.channel}`)));
    }

    // S19 ★ 负向：SDK 里不存在的 `OptionalEventChannel` 不得被凭空识别。
    //   这条与 S18 是一对：S18 保证"该认的认"，S19 保证"不该认的不认"。
    //   只留 S18 的话，把 CHAN_CLASS 写宽（加 OptionalEventChannel）仍然全绿 ——
    //   而写宽就会生野通道。判别口诀：凡是"补了一个类名"的修复，
    //   都要配一条"这个类名不存在时不许认"的反向断言。
    {
      const src = "final b = OptionalEventChannel('opt/event');";
      let hits = [];
      for (const p of CHANNEL_PATTERNS) hits.push(...findMatches(src, p.re, p.kind));
      push('S19', '反向：SDK 中不存在的 OptionalEventChannel 不得被识别（防正则写宽生野通道）',
        hits.length === 0, JSON.stringify(hits.map((h) => h.channel)));
    }

    // S20–S23 ★ P-152：`switch (Platform.operatingSystem)` 是**包级硬失败**，
    //   不能和普通条件判断合并成一条软提示。真机 system_info2 4.2.0 就死在这里。
    {
      const src = [
        "switch (Platform.operatingSystem) {",
        "  case 'linux': return 1;",
        "  default: notSupportedError();",
        "}",
      ].join('\n');
      const sink = [];
      pushPlatformBranches({ text: src, relFile: 'pkg/lib/src/platform/memory.dart', inLocalDep: true, sink });
      const kinds = sink.map((b) => b.kind);
      push('S20', 'switch(Platform.operatingSystem) 必须单独记为 switch 形态，且不得重复记普通命中',
        kinds.length === 1 && kinds[0] === 'switch (Platform.operatingSystem)',
        JSON.stringify(kinds));
      push('S21', 'switch 形态的 risk 必须写"落 default（整包不可用）"，不得写"落到 else"',
        /落 default/.test(sink[0]?.risk ?? '') && !/落到 else/.test(sink[0]?.risk ?? ''),
        sink[0]?.risk);
    }
    {
      const src = "if (Platform.operatingSystem == 'linux') { return 1; }";
      const sink = [];
      pushPlatformBranches({ text: src, relFile: 'pkg/lib/src/utils.dart', inLocalDep: true, sink });
      push('S22', '普通 Platform.operatingSystem 条件判断仍按软提示记（不是 switch）',
        sink.length === 1 && sink[0].kind === 'Platform.operatingSystem',
        JSON.stringify(sink.map((b) => b.kind)));
    }
    {
      // 负向：注释里的 switch 不算；同一行两次出现只记一条（三元表达式的真实形状）
      const src = [
        "// switch (Platform.operatingSystem) 是注释，不算风险",
        "final x = Platform.operatingSystem == 'ohos' ? 'linux' : Platform.operatingSystem;",
      ].join('\n');
      const sink = [];
      pushPlatformBranches({ text: src, relFile: 'pkg/lib/src/utils.dart', inLocalDep: true, sink });
      push('S23', '（负向）注释里的 switch 不算；同行重复 operatingSystem 只记一条',
        sink.length === 1 && sink[0].kind === 'Platform.operatingSystem' && sink[0].line === 2,
        JSON.stringify(sink.map((b) => `${b.line}:${b.kind}`)));
    }

    // S27–S31 ★ P-196：switch(defaultTargetPlatform) 是枚举穷尽匹配，
    //   缺 ohos case 时在 OHOS SDK 下**编译失败**（不是运行时落 else）。
    //   实测：material_ui 1.11.1 / cupertino_ui 1.1.7 共 168 处编译错误，
    //   原文 "not exhaustively matched ... doesn't match 'TargetPlatform.ohos'"。
    {
      const src = [
        'Widget f() {',
        '  switch (TargetPlatform) {',
        '    case TargetPlatform.android:',
        '      return a;',
        '    case TargetPlatform.iOS:',
        '      return b;',
        '  }',
        '}',
      ].join('\n');
      const sink = [];
      pushPlatformBranches({ text: src, relFile: 'pkg/lib/src/a.dart', inLocalDep: true, sink });
      push('S27', 'switch(defaultTargetPlatform) 无 default/ohos → 必须记为编译期硬失败，且不写成落到 else',
        sink.length === 1 && sink[0].kind === 'switch (TargetPlatform)'
        && /编译失败/.test(sink[0].risk) && !/落到 else/.test(sink[0].risk),
        JSON.stringify(sink.map((b) => b.kind)));
    }
    {
      const src = [
        'switch (TargetPlatform) {',
        '  case TargetPlatform.android:',
        '    return 1;',
        '  default:',
        '    return 0;',
        '}',
      ].join('\n');
      const sink = [];
      pushPlatformBranches({ text: src, relFile: 'pkg/lib/src/b.dart', inLocalDep: true, sink });
      push('S28', '（负向）有 default 的 switch(defaultTargetPlatform) 不误报，块内 case 也不单独记',
        sink.length === 0, JSON.stringify(sink.map((b) => b.kind)));
    }
    {
      const src = [
        'switch (TargetPlatform) {',
        '  case TargetPlatform.ohos:',
        '    return 2;',
        '  case TargetPlatform.android:',
        '    return 1;',
        '}',
      ].join('\n');
      const sink = [];
      pushPlatformBranches({ text: src, relFile: 'pkg/lib/src/c.dart', inLocalDep: true, sink });
      push('S29', '（负向）显式覆盖 TargetPlatform.ohos 的 switch 不误报',
        sink.length === 0, JSON.stringify(sink.map((b) => b.kind)));
    }
    {
      const uncovered = [
        'final x = switch (TargetPlatform) {',
        '  TargetPlatform.android => 1,',
        '  TargetPlatform.iOS => 2,',
        '};',
      ].join('\n');
      const covered = uncovered.replace('  TargetPlatform.iOS => 2,', '  TargetPlatform.iOS => 2,\n  _ => 0,');
      const sA = [];
      const sB = [];
      pushPlatformBranches({ text: uncovered, relFile: 'pkg/lib/src/d.dart', inLocalDep: true, sink: sA });
      pushPlatformBranches({ text: covered, relFile: 'pkg/lib/src/d.dart', inLocalDep: true, sink: sB });
      push('S30', 'switch 表达式形态：缺通配分支必须报，带 _ => 通配（负向）不误报',
        sA.length === 1 && sA[0].kind === 'switch (TargetPlatform)' && sB.length === 0,
        JSON.stringify([sA.map((b) => b.kind), sB.map((b) => b.kind)]));
    }
    {
      const src = [
        "/* switch (TargetPlatform) { case TargetPlatform.android: return 1; } */",
        'if (defaultTargetPlatform == TargetPlatform.android) { return 1; }',
        '// switch (TargetPlatform) { case TargetPlatform.android: return 1; }',
      ].join('\n');
      const sink = [];
      pushPlatformBranches({ text: src, relFile: 'pkg/lib/src/e.dart', inLocalDep: true, sink });
      push('S31', '（负向）注释里的 switch 不算；普通 if 比较仍记条件分支而不是枚举 switch',
        sink.length === 1 && sink[0].kind === 'defaultTargetPlatform ==',
        JSON.stringify(sink.map((b) => `${b.line}:${b.kind}`)));
    }

    // ── S38–S40：嵌套 switch 必须独立判穷尽性（issue #14）──
    {
      const arms = ['android', 'fuchsia', 'iOS', 'linux', 'macOS', 'windows']
        .map((name, i) => `        TargetPlatform.${name} => ${i},`);
      const innerMissing = ['      return switch (platform) {', ...arms, '      };'];
      const nestedMissing = [
        'int ui(bool compact, TargetPlatform platform) {',
        '  switch (compact) {',
        '    case true:',
        ...innerMissing,
        '    case false:',
        '      return 0;',
        '  }',
        '}',
      ];
      const sA = [];
      pushPlatformBranches({ text: nestedMissing.join('\n'), relFile: 'lib/ui.dart', inLocalDep: false, sink: sA });
      const compile = sA.filter((x) => x.kind === 'switch (TargetPlatform)');
      push('S38', '嵌套 switch 缺 ohos 分支仍必须报编译风险，且指向内层所在行',
        compile.length === 1 && compile[0].line === 4 && sA.length === 1,
        JSON.stringify(sA.map((x) => `${x.line}:${x.kind}`)));

      // 内层有通配 `_ =>`：内层不再缺分支（负向）
      const innerWildcard = ['      return switch (platform) {', ...arms, '        _ => 0,', '      };'];
      const nestedWildcard = [
        'int ui(bool compact, TargetPlatform platform) {',
        '  switch (compact) {',
        '    case true:',
        ...innerWildcard,
        '    case false:',
        '      return 0;',
        '  }',
        '}',
      ];
      const sB = [];
      pushPlatformBranches({ text: nestedWildcard.join('\n'), relFile: 'lib/ui.dart', inLocalDep: false, sink: sB });
      push('S39', '（负向）内层带 _ => 通配时不得报编译风险',
        sB.length === 0, JSON.stringify(sB.map((x) => `${x.line}:${x.kind}`)));

      // 外层有 default，不代表内层穷尽；内层仍须报，外层 default 也不得把内层记成软提示
      const outerDefault = [
        'int ui(bool compact, TargetPlatform platform) {',
        '  switch (compact) {',
        '    case true:',
        ...innerMissing,
        '    case false:',
        '      return 0;',
        '    default:',
        '      return 1;',
        '  }',
        '}',
      ];
      const sC = [];
      pushPlatformBranches({ text: outerDefault.join('\n'), relFile: 'lib/ui.dart', inLocalDep: false, sink: sC });
      const cCompile = sC.filter((x) => x.kind === 'switch (TargetPlatform)');
      push('S40', '外层 default 不得豁免内层：内层缺分支仍需报，且不降级成软提示',
        cCompile.length === 1 && cCompile[0].line === 4 && sC.length === 1,
        JSON.stringify(sC.map((x) => `${x.line}:${x.kind}`)));
    }

    {
      // ★ 实测两条：l2_mhabit（version solving）与 l1_osc（空安全下界）
      const solving = classifyPubDepsFailure({
        code: 0, stdout: '',
        stderr: 'So, because mhabit depends on both test ^1.21.4 and analyzer ^12.1.0, version solving failed.',
      });
      const nullSafe = classifyPubDepsFailure({
        code: 0, stdout: '',
        stderr: 'The lower bound of "sdk: \'>=2.0.0-dev.68.0 <3.0.0\'" must be 2.12.0 or higher to enable null safety.\nThe current Dart SDK (3.14.0) only supports null safety.',
      });
      push('S24', 'pub deps 空 stdout 的两类上游失败必须分开归类（负向：有 JSON 时返回 null）',
        solving?.reason === 'pub-version-solving-failed'
        && nullSafe?.reason === 'pub-null-safety-floor'
        && classifyPubDepsFailure({ stdout: '{"packages":[]}' }) === null,
        JSON.stringify([solving?.reason, nullSafe?.reason, classifyPubDepsFailure({ stdout: '{"packages":[]}' })]));
      push('S25', '归类必须保留 stderr 原文（否则无法复核是版本冲突还是空安全下界）',
        /version solving failed/.test(solving?.evidence ?? '') && /null safety/.test(nullSafe?.evidence ?? ''),
        'evidence kept');
      // ★ 实测 l2_folio：git:// 依赖拉不到时 pub 退出码 0、stderr 是 Git error。
      //   必须单独归类，否则会被说成"工具没拿到 JSON"，误导操作员去查 PUB_CACHE。
      const gitFail = classifyPubDepsFailure({
        code: 0, stdout: '',
        stderr: 'Resolving dependencies...\nGit error. Command: `git clone --mirror -- git://github.com/gskinnerTeam/auto_size_text.git /tmp/x`\n'
          + "stderr: fatal: unable to connect to github.com:\ngithub.com[0: 57.155.223.240]: errno=Operation timed out\n\nexit code: 128",
      });
      push('S26', 'git 依赖拉取失败必须单独归类（负向：普通 no-json 不被误判为 git 失败）',
        gitFail?.reason === 'pub-git-source-failed'
        && /Git error/.test(gitFail?.evidence ?? '')
        && classifyPubDepsFailure({ code: 0, stdout: '', stderr: 'some other output' })?.reason === 'no-json',
        JSON.stringify([gitFail?.reason, classifyPubDepsFailure({ code: 0, stdout: '', stderr: 'x' })?.reason]));
    }

    // ── S32–S33：pubspec 行末注释（issue #6）──
    // S32 ★ 合法行末注释不得改变取值：`sdk: flutter # ...` 仍是 flutter，
    //   带注释的 workspace 成员仍要被识别为应用包（旧实现退回根目录 → 漏扫整包）。
    {
      const root = await mkdtemp(path.join(os.tmpdir(), 'scan-comment-'));
      tmpRoots.push(root);
      await mkdir(path.join(root, 'app', 'lib'), { recursive: true });
      const rootYaml = 'name: ws\nworkspace:\n  - app\n';
      const memberYaml = [
        'name: demo_app # 应用名',
        'environment:',
        '  sdk: "^3.6.0" # Dart SDK',
        'dependencies:',
        '  flutter:',
        '    sdk: flutter # SDK dependency',
        '  http: ^1.2.0 # HTTP client',
        '',
      ].join('\n');
      await writeFile(path.join(root, 'pubspec.yaml'), rootYaml, 'utf8');
      await writeFile(path.join(root, 'app', 'pubspec.yaml'), memberYaml, 'utf8');
      await writeFile(path.join(root, 'app', 'lib', 'main.dart'), 'void main() {}\n', 'utf8');
      const p = parsePubspec(memberYaml);
      const r = await locateAppDir(root, parsePubspec(rootYaml));
      push('S32', '行末注释不得并入取值：sdk=flutter、依赖版本干净、带注释的成员仍是应用包',
        p.dependencies.flutter?.sdk === 'flutter'
        && p.dependencies.http?.spec === '^1.2.0'
        && p.environment.sdk === '^3.6.0'
        && p.name === 'demo_app'
        && path.relative(root, r.appDir) === 'app',
        JSON.stringify({
          sdk: p.dependencies.flutter?.sdk, http: p.dependencies.http?.spec,
          env: p.environment.sdk, name: p.name, chosen: path.relative(root, r.appDir) || '.',
        }));
    }

    // S33 负向：引号内的 `#` 与不带空白的 `#` 是值本身，不得当成注释截断。
    {
      const p = parsePubspec([
        "name: 'a # b'",
        'version: 1.0.0+build#5',
        'dependencies:',
        '  flutter:',
        '    sdk: flutter',
        '  odd:',
        '    git:',
        '      url: https://example.com/repo.git#frag',
        '',
      ].join('\n'));
      push('S33', '（负向）引号内与无空白的 # 不是注释，不得截断取值',
        p.name === 'a # b'
        && p.version === '1.0.0+build#5'
        && p.dependencies.odd?.url === 'https://example.com/repo.git#frag',
        JSON.stringify({ name: p.name, version: p.version, url: p.dependencies.odd?.url }));
    }

    // ── S36–S37：依赖区块缩进自适应（issue #13）──
    // S36 ★ 4 空格风格的合法 pubspec 必须与 2 空格同解：依赖全量解析、isFlutterApp=true。
    {
      const mk = (n) => [
        'name: app',
        'environment:',
        n === '2' ? '  sdk: ^3.6.0' : '    sdk: ^3.6.0',
        'dependencies:',
        n === '2' ? '  flutter:' : '    flutter:',
        n === '2' ? '    sdk: flutter' : '        sdk: flutter',
        n === '2' ? '  http: ^1.2.0' : '    http: ^1.2.0',
        'dev_dependencies:',
        n === '2' ? '  test: ^1.25.0' : '    test: ^1.25.0',
        '',
      ].join('\n');
      const two = parsePubspec(mk('2'));
      const four = parsePubspec(mk('4'));
      push('S36', '4 空格缩进的依赖区块与 2 空格同解（全部依赖 + isFlutterApp）',
        four.dependencies.flutter?.sdk === 'flutter'
        && four.dependencies.http?.spec === '^1.2.0'
        && four.devDependencies.test?.spec === '^1.25.0'
        && four.isFlutterApp === true
        && four.environment.sdk === '^3.6.0'
        && JSON.stringify(Object.keys(four.dependencies)) === JSON.stringify(Object.keys(two.dependencies))
        && (two.warnings ?? []).length === 0 && (four.warnings ?? []).length === 0,
        JSON.stringify({ four: four.dependencies, isFlutterApp: four.isFlutterApp, warnings: four.warnings }));
    }

    // S37 负向：缩进层级不一致时不得静默丢弃，必须留下告警。
    {
      const p = parsePubspec([
        'name: app',
        'dependencies:',
        '    flutter:',
        '        sdk: flutter',
        '  http: ^1.2.0',
        '',
      ].join('\n'));
      push('S37', '（负向）依赖缩进不一致必须告警，不得静默丢弃',
        (p.warnings ?? []).length > 0
        && p.warnings.some((w) => w.includes('缩进不一致'))
        && !('http' in p.dependencies)
        && p.dependencies.flutter?.sdk === 'flutter',
        JSON.stringify({ warnings: p.warnings, deps: Object.keys(p.dependencies) }));
    }

    // ── S34：dependency_overrides 的 path 依赖必须进入源码扫描（issue #11）──
    // vendor 化插件的标准形态：dependencies 写 hosted 约束，dependency_overrides 指向本地 path。
    // srcDir 能定位不代表 lib/ 被扫 —— 旧实现只展开 dependencies/devDependencies，
    // 通道/invoke 全量漏检，下游把 T2 误判成 T1。
    {
      const root = await mkdtemp(path.join(os.tmpdir(), 'scan-overrides-'));
      tmpRoots.push(root);
      const app = path.join(root, 'app');
      const plugin = path.join(root, 'plugins', 'torch_light');
      await mkdir(path.join(app, 'lib'), { recursive: true });
      await mkdir(path.join(plugin, 'lib'), { recursive: true });
      await writeFile(path.join(app, 'pubspec.yaml'), [
        'name: app_x',
        'environment:',
        '  sdk: ^3.6.0',
        'dependencies:',
        '  flutter:',
        '    sdk: flutter',
        '  torch_light: ^1.1.0',
        'dependency_overrides:',
        '  torch_light:',
        '    path: ../plugins/torch_light',
        '',
      ].join('\n'), 'utf8');
      await writeFile(path.join(app, 'lib', 'main.dart'), 'void main() {}\n', 'utf8');
      await writeFile(path.join(plugin, 'pubspec.yaml'), 'name: torch_light\ndependencies:\n  flutter:\n    sdk: flutter\n', 'utf8');
      await writeFile(path.join(plugin, 'lib', 'torch_light.dart'),
        "import 'package:flutter/services.dart';\nconst _ch = MethodChannel('torch/channel');\nFuture<void> turnOn() => _ch.invokeMethod('turnOn');\n", 'utf8');
      const outPath = path.join(root, 'graph.json');
      const { spawnSync } = await import('node:child_process');
      const r = spawnSync(process.execPath, [
        fileURLToPath(import.meta.url), '--project', app, '--offline', '--out', outPath,
      ], { encoding: 'utf8' });
      let g = null;
      try { g = JSON.parse(await readText(outPath)); } catch { /* 断言会红并带上 stderr */ }
      push('S34', 'dependency_overrides 的 path 依赖必须进入源码扫描（hosted+override 时通道/invoke 仍命中）',
        r.status === 0
        && (g?.channels ?? []).some((c) => c.channel === 'torch/channel')
        && (g?.invoke_sites ?? []).some((c) => c.method === 'turnOn'),
        JSON.stringify({ status: r.status, stderr: (r.stderr ?? '').slice(0, 160), channels: g?.channels ?? null }));
    }

    // ── S35：块注释里的历史用法不得成为通道/invoke/FFI 证据（issue #12）──
    {
      const root = await mkdtemp(path.join(os.tmpdir(), 'scan-blockcomment-'));
      tmpRoots.push(root);
      await mkdir(path.join(root, 'lib'), { recursive: true });
      await writeFile(path.join(root, 'pubspec.yaml'), 'name: app_c\ndependencies:\n  flutter:\n    sdk: flutter\n', 'utf8');
      await writeFile(path.join(root, 'lib', 'commented.dart'), [
        '/*',
        "final ch = MethodChannel('dead/legacy_channel');",
        "final resp = await ch.invokeMethod('oldMethod');",
        "final ffiLib = DynamicLibrary.open('libdead.so');",
        "final deadRoute = GoRoute(path: '/dead/route', builder: (c, s) => DeadPage());",
        "'/dead_named': (context) => DeadPage(),",
        '*/',
        'void legacy() {}',
        '',
      ].join('\n'), 'utf8');
      await writeFile(path.join(root, 'lib', 'live.dart'), [
        "import 'package:flutter/services.dart';",
        "const _ch = MethodChannel('live/channel');",
        "Future<void> ping() => _ch.invokeMethod('liveMethod');",
        "final liveRoute = GoRoute(path: '/live/route', builder: (c, s) => LivePage());",
        'final named = <String, WidgetBuilder>{',
        "  '/live_named': (context) => LivePage(),",
        '};',
        '',
      ].join('\n'), 'utf8');
      const outPath = path.join(root, 'graph.json');
      const { spawnSync } = await import('node:child_process');
      const r = spawnSync(process.execPath, [
        fileURLToPath(import.meta.url), '--project', root, '--offline', '--out', outPath,
      ], { encoding: 'utf8' });
      let g = null;
      try { g = JSON.parse(await readText(outPath)); } catch { /* 断言会红并带上 stderr */ }
      const channels = (g?.channels ?? []).map((c) => c.channel);
      const methods = (g?.invoke_sites ?? []).map((c) => c.method);
      const routePaths = (g?.routes ?? []).map((x) => x.path);
      push('S35', '块注释里的通道/invoke/FFI/路由不得计入（活代码仍必须命中）',
        r.status === 0
        && channels.length === 1 && channels[0] === 'live/channel'
        && !channels.includes('dead/legacy_channel')
        && methods.length === 1 && methods[0] === 'liveMethod' && !methods.includes('oldMethod')
        && (g?.ffi_sites ?? []).length === 0
        && routePaths.length === 2
        && routePaths.includes('/live/route') && routePaths.includes('/live_named')
        && !routePaths.includes('/dead/route') && !routePaths.includes('/dead_named'),
        JSON.stringify({ status: r.status, channels, methods, ffi: g?.ffi_sites ?? null, routes: routePaths }));
    }

    const failed = results.filter((r) => !r.pass);
    // fixture 目录属于临时产物，不允许留在磁盘上（否则每跑一次自检就漏一堆目录）
    await Promise.all(tmpRoots.map((d) => rm(d, { recursive: true, force: true })));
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

  // ── 布局定位：工程根不一定是应用包（pub workspace）──
  //
  // ★ 必须在**任何**源码/依赖扫描之前做（P-65）。下面每一处用 appDir 而不是 projectDir
  //   的地方，都是为了"扫到真正有源码的那个目录"。projectDir 仍作为工程根保留，
  //   用于 .flutter-ohos/ 产物、android/ohos 目录判定等工程级事实。
  const layout = await locateAppDir(projectDir, pubspec);
  const appDir = layout.appDir;
  const appPubspecText = appDir === projectDir ? pubspecText : await readText(path.join(appDir, 'pubspec.yaml'));
  const appPubspec = appDir === projectDir ? pubspec : parsePubspec(appPubspecText);
  // P-242：OHOS 平台目录按应用包判定（module → `.ohos`）；monorepo 根上的平台目录兜底。
  let platformDir = await resolveOhosPlatformDir(appDir);
  if (!platformDir.exists && appDir !== projectDir) {
    const rootPlatform = await resolveOhosPlatformDir(projectDir);
    if (rootPlatform.exists) platformDir = rootPlatform;
  }

  // ── Dart 源码扫描（应用自身 + path 依赖）──
  //
  // **为什么要扫 path 依赖**：本地插件（`custom_plugin: {path: ...}`）的通道声明
  // 写在**插件自己的 lib/ 下**，不在应用的 lib/ 里。只扫应用 lib 会得到"零通道"的
  // 假结论，进而把 T2 插件误判成 T1 纯 Dart——这是判型的第一类致命误判。
  const libDir = path.join(appDir, 'lib');
  const ownDartFiles = (await isDir(libDir))
    ? await walk(libDir, { maxDepth: 12, filter: (p) => p.endsWith('.dart') })
    : [];

  let dartLoc = 0;
  const platformBranches = [];
  const channelDeclarations = [];
  const invokeSites = [];
  const routes = [];
  const ffiSites = [];

  // ── 依赖解析（需要 flutter，失败则降级为 pubspec 声明） ──
  const doctorPath = path.join(projectDir, '.flutter-ohos', ARTIFACTS.doctor);
  const doctor = (await readJson(doctorPath)).value;
  const flutterPath = doctor?.resolved?.flutter ?? null;

  // ★ 在**应用包目录**跑 pub deps，不是在工程根（P-65）：
  //   workspace 根没有 flutter 依赖，在根跑必然 version solving failed；
  //   而它的失败信息（"SDK 约束不满足"）看起来像工程的错，其实是扫错了目录。
  const depResult = args.offline ? { ok: false, reason: 'offline', error: 'offline 模式跳过', packages: [] }
    : await resolveDeps(appDir, flutterPath);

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
    ...appPubspec.dependencies,
    ...appPubspec.devDependencies,
    ...(appPubspec.dependencyOverrides ?? {}),
  })) {
    if (d.kind === 'path' && d.path) {
      // 相对**应用包目录**解析
      localPathDeps.set(name, path.resolve(appDir, d.path));
    }
  }
  // pub cache 位置（用于看托管包是否有 android/ios 目录）
  const pubCacheHint = process.env.PUB_CACHE
    ?? path.join(os.homedir(), '.pub-cache');

  // ★ 间接 path 依赖（典型：联邦插件的 `xxx_ohos` 子包）不在**工程根** pubspec 里 ——
  //   它的 `path:` 写在主包自己的 pubspec 中，于是 localPathDeps 拿不到，
  //   srcDir 恒为 null，被标成"证据不完备 → T?"，Gate 2 卡死。
  //   而源码明明就在本地。pub 自己生成的 .dart_tool/package_config.json 记录了
  //   **全部**解析后包的真实位置（含间接 path 依赖），比按名字猜 pub cache 目录可靠。
  const packageConfigDirs = new Map();
  // ★ 位置不是固定的（P-65）：普通工程在 <工程>/.dart_tool/，但 **pub workspace 只把
  //   package_config.json 放在 workspace 根**，成员包目录下的 .dart_tool/ 可能是空壳
  //   （实测 l3_localsend：app/.dart_tool 存在但只有 dartpad/ 与 pub/，真正的
  //   package_config.json 在仓库根的 .dart_tool/）。只查 appDir 会在 workspace 工程上
  //   静默拿不到任何包目录 → 全量依赖退化成"证据不完备"，Gate 2 卡死。
  const cfgCandidates = [
    path.join(appDir, '.dart_tool', 'package_config.json'),
    path.join(projectDir, '.dart_tool', 'package_config.json'),
    path.join(path.dirname(appDir), '.dart_tool', 'package_config.json'),
  ];
  const cfgUsed = [];
  for (const cfgPath of [...new Set(cfgCandidates)]) {
    try {
      const cfgRaw = await readText(cfgPath);
      if (!cfgRaw) continue;
      parsePackageConfigDirs(cfgRaw, path.dirname(cfgPath), packageConfigDirs);
      cfgUsed.push(cfgPath);
    } catch { /* 没有就用下一个，不因此判定失败 */ }
  }

  const seen = new Set();
  const addPackage = async (p) => {
    if (!p.name || seen.has(p.name)) return;
    seen.add(p.name);
    const isDirect = Object.prototype.hasOwnProperty.call(appPubspec.dependencies, p.name)
      || Object.prototype.hasOwnProperty.call(appPubspec.devDependencies, p.name);
    const isOverride = Object.prototype.hasOwnProperty.call(appPubspec.dependencyOverrides ?? {}, p.name);

    // ── 源码目录定位 ──
    // 四种来源，按可靠性排序：path 依赖 → package_config → pub cache（用**实际解析版本**）→ 猜目录
    let srcDir = localPathDeps.get(p.name) ?? null;
    let srcDirSource = srcDir ? 'path-dependency' : null;

    if (!srcDir) {
      const cand = packageConfigDirs.get(p.name);
      if (cand && await isDir(cand)) { srcDir = cand; srcDirSource = 'package-config'; }
    }

    const constraint = p.version ?? 'any';
    let pkgPubspec = null;
    const usable = async (candidate) => {
      const spec = parsePubspec(await readText(path.join(candidate, 'pubspec.yaml')));
      if (spec.name !== p.name) return false;
      if (p.source === 'hosted' && satisfies(spec.version, constraint) !== true) return false;
      pkgPubspec = spec;
      return true;
    };
    if (srcDir && !(await usable(srcDir))) pkgPubspec = null;
    if (srcDir && !pkgPubspec) {
      srcDir = null;
      srcDirSource = null;
    }
    if (!srcDir && p.source === 'hosted') {
      for (const host of ['pub.dev', 'pub.flutter-io.cn', 'pub.dartlang.org']) {
        const hostDir = path.join(pubCacheHint, 'hosted', host);
        const prefix = `${p.name}-`;
        const entries = (await readdir(hostDir, { withFileTypes: true }).catch(() => []))
          .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
          .map((d) => d.name.slice(prefix.length))
          .filter((v) => satisfies(v, constraint) === true)
          .sort((a, b) => compareVersions(b, a));
        for (const version of entries) {
          const candidate = path.join(hostDir, prefix + version);
          if (!(await usable(candidate))) continue;
          srcDir = candidate;
          srcDirSource = `pub-cache:${host}`;
          break;
        }
        if (srcDir) break;
      }
    }

    const hasAndroid = srcDir ? await isDir(path.join(srcDir, 'android')) : false;
    const hasIos = srcDir ? await isDir(path.join(srcDir, 'ios')) : false;
    const hasOhos = srcDir ? await isDir(path.join(srcDir, 'ohos')) : false;

    // ── ★ 假 T1 防线 ──
    // 源码目录没找到 = **什么都不能断定**，不能等于"没有原生实现"。
    // 这是最危险的一类误判：判成 T1 就不做任何处理，但真机上会 MissingPluginException。
    const evidenceIncomplete = !pkgPubspec || !srcDir || !(await isDir(path.join(srcDir, 'lib')));

    packages.push({
      name: p.name,
      version: pkgPubspec?.version ?? p.version ?? null,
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
    for (const [name, declared] of Object.entries({ ...appPubspec.dependencies, ...appPubspec.devDependencies })) {
      if (name === 'flutter' || name === 'flutter_test') continue;
      const d = appPubspec.dependencyOverrides[name] ?? declared;
      await addPackage({ name, version: d.spec ?? null, source: d.kind });
    }
  }

  const sourceFiles = new Map(ownDartFiles.map((file) => [file, null]));
  for (const pkg of packages) {
    if (pkg.source === 'root' || pkg.source === 'sdk' || !pkg.srcDir) continue;
    const files = await walk(path.join(pkg.srcDir, 'lib'), { filter: (file) => file.endsWith('.dart') });
    if (!files.length) {
      pkg.evidenceIncomplete = true;
      pkg.evidenceNote ??= `${pkg.srcDir} 的 lib/ 未找到 Dart 源码`;
    }
    for (const file of files) if (!sourceFiles.has(file)) sourceFiles.set(file, pkg);
  }
  const dartFiles = [...sourceFiles].filter(([, owner]) => !owner || owner.source === 'path');
  const pureDartSites = new Map();
  for (const [f, owner] of sourceFiles) {
    const t = await readText(f);
    if (!t) continue;
    if (!owner || owner.source === 'path') dartLoc += t.split(/\r?\n/).length;
    const rel = path.relative(projectDir, f);
    // 标记来源：应用自身 / path 依赖
    const inLocalDep = owner != null;
    const packageName = owner?.name ?? null;

    if (!owner || owner.source === 'path' || !Object.values(owner.dirs).some(Boolean)) {
      const before = platformBranches.length;
      pushPlatformBranches({ text: t, relFile: rel, inLocalDep, sink: platformBranches });
      if (owner && owner.source !== 'path' && platformBranches.length > before) {
        pureDartSites.set(owner.name, (pureDartSites.get(owner.name) ?? 0) + platformBranches.length - before);
      }
    }
    // ★ 通道 / invoke / FFI 三条提取线只认活代码（issue #12）：块注释里的历史示例
    //   不得成为 graph 里的「事实」（下游会为野通道生成桥接、FFI 虚增误判协议、
    //   channel_count 污染判型）。blankComments 保留换行与偏移，行号不变；
    //   证据 text 回填原文（掩码后的注释位是空格）。
    const code = blankComments(t);
    const srcLines = t.split(/\r?\n/);
    const originalLine = (n) => (srcLines[n - 1] ?? '').trim().slice(0, 200);
    for (const p of CHANNEL_PATTERNS) {
      for (const hit of findMatches(code, p.re, p.kind)) {
        if (hit.kind === 'dart:ffi') {
          ffiSites.push({ file: rel, line: hit.line, text: originalLine(hit.line), inLocalDep, package: packageName });
        } else {
          channelDeclarations.push({
            kind: hit.kind, channel: hit.channel, file: rel, line: hit.line, inLocalDep, package: packageName,
          });
        }
      }
    }
    // 常量持通道名的写法（`MethodChannel(_channelName)`）—— 见 findChannelsViaConst 注释
    for (const ch of findChannelsViaConst(code)) {
      channelDeclarations.push({
        kind: ch.kind, channel: ch.channel, file: rel, line: ch.line, inLocalDep, package: packageName,
        resolvedFrom: ch.resolvedFrom,
      });
    }
    // 跨行的构造调用（通道名在下一行）—— 见 findChannelsMultiline 注释（P-67）
    for (const ch of findChannelsMultiline(code)) {
      // 去重：同一 (文件, 行, 通道名) 只记一条，防止与上面的行级匹配重复构造
      const dup = channelDeclarations.some((d) => d.file === rel && d.line === ch.line && d.channel === ch.channel);
      if (dup) continue;
      channelDeclarations.push({
        kind: ch.kind, channel: ch.channel, file: rel, line: ch.line, inLocalDep, package: packageName,
        multiline: true,
      });
    }
    for (const s of findInvokeSites(code)) {
      invokeSites.push({ file: rel, inLocalDep, package: packageName, ...s, text: originalLine(s.line) });
    }
    // 路由是第 5 条提取线（issue #12 复审）：块注释里的示例路由同样不得入图。
    for (const r of findRoutes(code)) {
      routes.push({ file: rel, inLocalDep, ...r });
    }
  }

  const pureDartBranchScan = [...pureDartSites].map(([pkg, sites]) => ({ package: pkg, sites }));

  // ── 阻塞项 ──
  const blockers = [];
  for (const p of packages) {
    if (!p.srcDir) continue;
    const b = await detectBlockers(p.srcDir);
    for (const x of b) blockers.push({ package: p.name, ...x });
  }
  // 工程自身的 android 配置也是信号（分别在应用包目录与工程根找）
  const appGradlePath = [path.join(appDir, 'android', 'app', 'build.gradle'), path.join(projectDir, 'android', 'app', 'build.gradle')];
  let appGradle = null;
  let appGradleRel = null;
  for (const g of appGradlePath) {
    appGradle = await readText(g);
    if (appGradle) { appGradleRel = path.relative(projectDir, g); break; }
  }
  if (appGradle && /abiFilters/i.test(appGradle)) {
    blockers.push({
      package: appPubspec.name ?? pubspec.name,
      kind: 'app-abiFilters',
      file: appGradleRel,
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
      // `dir` 保持工程根（下游所有产物路径、android/ohos 目录判定都以它为基准）
      dir: projectDir,
      // ★ 源码与依赖实际所在的目录。普通工程 = dir；pub workspace = 成员应用包目录。
      //   单列出来是为了让"图里的数字是从哪个目录量出来的"可复核 —— P-65 的教训正是
      //   数字对了但量错了地方，事后没人能看出问题。
      appDir,
      layout: layout.layout,
      name: appPubspec.name ?? pubspec.name,
      version: appPubspec.version ?? pubspec.version,
      environment: appPubspec.environment ?? pubspec.environment,
      // workspace 根的真实身份也是一种事实
      workspace: layout.workspace,
      workspaceReason: layout.reason,
      workspaceAmbiguous: layout.ambiguous,
      isPlugin: appPubspec.isPlugin,
      isFlutterApp: appPubspec.isFlutterApp,
      // issue #13：pubspec 解析告警要能下游可见，不许静默
      pubspecWarnings: appPubspec.warnings ?? [],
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
      // 机器可判的失败类别：pub-version-solving-failed / spawn-error / timeout / …
      reason: depResult.reason ?? null,
      error: depResult.error ?? null,
      evidence: depResult.evidence ?? null,
      exitCode: depResult.exitCode ?? null,
        // 证据要能回答"在哪、跑了什么" —— 否则 exit=null 这种报告无从复核
      executedCommand: depResult.executedCommand ?? null,
      executedIn: depResult.executedIn ?? appDir,
      packageConfigUsed: cfgUsed,
    },
    packages,
    platform_branches: platformBranches,
    channels: channelDeclarations,
    invoke_sites: invokeSites,
    routes,
    ffi_sites: ffiSites,
    dependency_overrides: appPubspec.dependencyOverrides,
    blockers,
    // 事实清单：这些是"已看清"的部分，判定在 triage 阶段做
    facts: {
      // android/ios 以应用包目录为准，工程根也算（有些 monorepo 把平台目录摊在根）
      has_android_dir: packages.some((p) => p.dirs.android)
        || await isDir(path.join(appDir, 'android')) || await isDir(path.join(projectDir, 'android')),
      has_ios_dir: packages.some((p) => p.dirs.ios)
        || await isDir(path.join(appDir, 'ios')) || await isDir(path.join(projectDir, 'ios')),
      // P-242：Flutter module 的 OHOS 平台目录是 `.ohos/`，不能只看 `ohos/`。
      // 用共享解析器统一口径，避免 scan / patch / build 各自判出不同的目录。
      has_ohos_dir: platformDir.exists || await isDir(path.join(appDir, 'ohos')) || await isDir(path.join(projectDir, 'ohos')),
      ohos_platform_dir: platformDir.rel,
      ohos_platform_kind: platformDir.kind,
      ohos_platform_exists: platformDir.exists,
      packages_with_native: packages.filter((p) => p.dirs.android || p.dirs.ios).length,
      packages_with_ohos: packages.filter((p) => p.dirs.ohos).length,
      platform_branch_count: platformBranches.length,
      // P-152：其中有多少来自"纯 Dart 候选包"的补充扫描（值 = 包数）
      pure_dart_branch_packages: pureDartBranchScan.length,
      channel_count: channelDeclarations.length,
      invoke_site_count: invokeSites.length,
    },
  };

  // Gate 2 前置：扫描必须真的看清了 —— 依赖解析失败要显式标出
  //
  // ★ 四个分支必须分开（P-65）：旧版只有"解析成功/失败"两支，于是
  //   「0 源码 + 0 包」这种**根本没扫到东西**的状态被报成"依赖未解析"，
  //   读者会去查 pub 和网络，而真相是目录定位错了（或 flutter 不在 PATH 上）。
  //   一支谎报方向，比不报更贵。
  {
    const noSource = dartFiles.length === 0;
    let reason;
    if (graph.depsResolved.ok && packages.length > 0) {
      reason = `依赖已解析（${packages.length} 个包），源码 ${dartFiles.length} 个 .dart / ${dartLoc} 行`
        + (appDir !== projectDir ? `，应用包目录=${path.relative(projectDir, appDir) || '.'}` : '');
    } else if (noSource && packages.length === 0) {
      reason = `**什么都没扫到**：${path.relative(projectDir, appDir) || '.'}/lib 下 0 个 .dart，`
        + `依赖 0 个包（${graph.depsResolved.error ?? '未知原因'}）。`
        + `这不是"工程是空的"，也不是"依赖解析失败"，而是**没定位到应用源码** —— `
        + `先确认布局（workspace 成员目录）与 flutter 可执行路径，不要据此判定工程性质`;
    } else if (!graph.depsResolved.ok) {
      reason = `依赖未解析（${graph.depsResolved.reason ?? 'unknown'}）：${graph.depsResolved.error}`
        + ` —— triage 将降级为仅按 pubspec 声明判定`;
    } else {
      reason = `依赖已解析但 0 个包，源码 ${dartFiles.length} 个 .dart —— 需人工确认工程形态`;
    }
    graph.gatePreview = {
      readyForTriage: graph.depsResolved.ok && packages.length > 0,
      // 机器可判的结论字段：断言直接读它，不解析 reason 文案
      emptyScan: noSource && packages.length === 0,
      reason,
    };
  }

  await emit(graph, { outPath, exitCode: 0 });
}

// 仅在作为入口脚本运行时执行；被 import 时（单测、triage 复用）不产生副作用。
// 判据：process.argv[1] 指向本文件。
const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('scan_project', mainFn);