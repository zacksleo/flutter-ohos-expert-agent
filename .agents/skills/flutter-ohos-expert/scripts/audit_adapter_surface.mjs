#!/usr/bin/env node
/**
 * audit_adapter_surface.mjs — T0 适配包的「覆盖度」审计（阶段 2 · 只读）
 *
 * 为什么需要它（真机实测 P-82/P-83/P-84）：
 *   判型把 `xxx_ohos` 的存在当作 T0 的全部依据，但"有 ohos 实现"不等于
 *   "实现了主包当前版本暴露的每一个 API 面"。实测两反一正：
 *     · shared_preferences 2.5.6 + shared_preferences_ohos 2.2.0
 *       → legacy API 全绿，`SharedPreferencesAsync` 运行期抛
 *         `Bad state: The SharedPreferencesAsyncPlatform instance must be set.`
 *         （适配包整包没有 Async 字样，只实现了 legacy store）
 *     · device_info_plus 13.3.0 + device_info_plus_ohos 0.0.8
 *       → 依赖 platform_interface ^7.0.0，主包要 ^8.1.0，装都装不上
 *     · battery_plus 7.1.2 + battery_plus_ohos 0.0.3
 *       → 不是联合插件、lib/ 是空文件、sdk 上界 <3.0.0，但用同名 MethodChannel
 *         接了进去，真机 getBatteryLevel 返回 100 —— 版本号落后 ≠ 不可用
 *
 * 所以判据要落到**可执行的两类证据**：
 *   ① 平台接口覆盖：主包依赖的 `<name>_platform_interface` 里每个
 *      `extends PlatformInterface` 的类，适配包是否真的引用（注释不算）；
 *   ② 通道兼容：主包 Dart 里的 MethodChannel 名，是否出现在适配包的
 *      Dart / ArkTS 实现里。
 * 两者都拿不到时才允许说 `unknown` —— 绝不允许"没证据"冒充"已覆盖"。
 *
 * 用法：
 *   node audit_adapter_surface.mjs --project <dir> [--out <path>]
 *   node audit_adapter_surface.mjs --self-test
 */

import path from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import {
  readText, readJson, walk, isCliEntry, main as runMain,
} from './shared/utils.mjs';

const SCHEMA = 'flutter-ohos-expert/adapter-surface@1';

// ─────────────────────────────────────────────────────────────
// 提取（纯函数，便于负向单测）
// ─────────────────────────────────────────────────────────────

/** 去掉 // 行注释与 /* *\/ 块注释，避免"注释里写了类名"被当成已实现。 */
export function stripComments(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 从 `callee(` 之后扫描到配对的 `)`，跳过字符串字面量。 */
function callArgsAt(src, openParenIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openParenIndex; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(openParenIndex + 1, i);
    }
  }
  return null;
}

/** 取调用实参里最后一个字符串字面量：MethodChannel 的 name 在 Dart/ArkTS 都是最后那个字符串。 */
function lastQuotedString(args) {
  let last = null;
  for (const m of String(args ?? '').matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)) {
    last = m[1] ?? m[2];
  }
  return last;
}

/**
 * 通道名常量的字面量表：`const X = "..."` / `static readonly X: string = '...'`
 * / Dart 的 `static const String X = '...'`。
 *
 * 为什么需要：真实适配包（sensors_plus_ohos、app_links_ohos）把通道名定义成
 * 顶层常量，构造调用里只传标识符。只认实参字面量会把"通道对得上"误判成
 * surface-gap（P-91）。
 */
function collectStringConstants(src) {
  const map = new Map();
  const patterns = [
    /\b(?:const|final|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*(?:string|String)\s*)?=\s*(['"])([^'"\n]+)\2/g,
    /\b(?:static\s+)?readonly\s+([A-Za-z_$][\w$]*)\s*(?::\s*(?:string|String)\s*)?=\s*(['"])([^'"\n]+)\2/g,
    /\b(?:static\s+)?const\s+(?:String|string)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\n]+)\2/g,
  ];
  for (const re of patterns) {
    for (const m of src.matchAll(re)) map.set(m[1], m[3]);
  }
  return map;
}

/** 实参里的最后一个标识符，用来查常量表。 */
function lastIdentifier(args) {
  const ids = String(args ?? '').match(/[A-Za-z_$][\w$]*/g);
  return ids && ids.length > 0 ? ids[ids.length - 1] : null;
}

/** 在源码里找出所有 `callee(...)` 调用，返回每个调用的 `name`（字面量或已解析的常量）。 */
function extractChannelCalls(text, calleePattern) {
  const src = stripComments(text);
  const constants = collectStringConstants(src);
  const out = new Set();
  const re = new RegExp(calleePattern, 'g');
  for (const m of src.matchAll(re)) {
    const open = m.index + m[0].lastIndexOf('(');
    const args = callArgsAt(src, open);
    let name = lastQuotedString(args);
    if (!name) {
      const id = lastIdentifier(args);
      if (id && constants.has(id)) name = constants.get(id);
    }
    if (name) out.add(name);
  }
  return [...out];
}

/** Dart 侧 channel 名：MethodChannel('x') / MethodChannel(m, 'x') / MethodChannel(m, "x") */
export function extractDartChannels(text) {
  return extractChannelCalls(text, '\\bMethodChannel\\s*\\(');
}

/** ArkTS 侧 channel 名：new MethodChannel(binding.getBinaryMessenger(), "x") */
export function extractEtsChannels(text) {
  return extractChannelCalls(text, '\\bnew\\s+MethodChannel\\s*\\(');
}

/**
 * platform_interface 暴露的抽象面。两种写法都算：
 *   · `class Foo extends PlatformInterface`（传统 token 方案）
 *   · `abstract base class SharedPreferencesAsyncPlatform`（新版 Async 接口，不带 token）
 * 后者用 `Platform` 结尾收敛，避免把 types.dart 里的数据类当接口。
 */
export function extractPlatformInterfaceClasses(text) {
  const src = stripComments(text);
  const out = new Set();
  for (const m of src.matchAll(/class\s+([A-Za-z_$][\w$]*)\s+extends\s+PlatformInterface\b/g)) {
    out.add(m[1]);
  }
  for (const m of src.matchAll(/\bclass\s+([A-Za-z_$][\w$]*Platform)\b/g)) {
    out.add(m[1]);
  }
  // 剔除"默认回退实现"：platform_interface 包里的 `class DefaultXxxPlatform extends XxxPlatform`
  // 继承的是接口本身，它是包自带的兜底实现，不是需要适配包去实现的接口。
  // 判据：XxxPlatform 本身已在候选集里 —— 只承认"继承了另一个候选接口"这一条结构证据，
  // 不靠 Default 前缀命名（不同包命名不一致）。
  // 实测误报：local_auth_platform_interface 1.1.0 的 DefaultLocalAuthPlatform
  // 让 local_auth_ohos 1.0.0（已实现 LocalAuthPlatform 全部方法）被判 surface-gap（P-107）。
  const fallbackImpls = new Set();
  for (const m of src.matchAll(/\bclass\s+([A-Za-z_$][\w$]*Platform)\s+extends\s+([A-Za-z_$][\w$]*Platform)\b/g)) {
    if (out.has(m[2]) && m[1] !== m[2]) fallbackImpls.add(m[1]);
  }
  for (const c of fallbackImpls) out.delete(c);
  return [...out];
}

/**
 * 主包 Dart 层的平台白名单：`else` / `default:` 分支末端
 * `throw UnsupportedError(...)`，且整包没有 `Platform.isOhos` 分支。
 *
 * 为什么单独判：open_filex、flutter_secure_storage 这类包会先按平台分派，
 * 走到 else 就抛 UnsupportedError —— 此时适配包 ArkTS 注册得再完整，
 * 调用也到不了 channel。通道同名只是"可能接得上"，Dart 层白名单才是硬门槛（P-94）。
 *
 * 只认"分支入口 + 抛错"的组合：孤立的一句 `throw UnsupportedError(...)`
 * 是合法的参数校验，不算平台白名单。分支入口必须是紧邻的 `else` / `} else {` /
 * `default:`（中间只允许空行）；平台引用（`Platform.isXxx` /
 * `defaultTargetPlatform` / `TargetPlatform.xxx`）允许在其前 30 行内出现。
 */
/**
 * 主包 Dart 里带平台命名空间的方法（record 6.2.1 的 ios.setAudioSessionCategory 等）
 * 只会在对应平台被调用，ohos 适配包不该实现它们。
 * 不排除就会被 diffMethodSurface 当成 channel-method-drift —— 真机实测 record
 * 的录音功能完全可用，说明这是纯误报（P-117）。
 */
const FOREIGN_PLATFORM_METHOD = /^(?:ios|android|macos|windows|linux|web|tvos)\./;

export function isForeignPlatformMethod(name) {
  return FOREIGN_PLATFORM_METHOD.test(String(name ?? ''));
}

export function detectDartPlatformGuard(dartText) {
  const src = stripComments(dartText);
  if (typeof src !== 'string' || src.trim() === '') return [];
  // 有 ohos 分支就不算白名单缺失（修复后的形状，正例见 A23）。
  // 除了 Platform.isOhos，file_picker_ohos 这类整包移植用的是
  // `Platform.operatingSystem == "ohos"`（A34），两者都算显式分支。
  if (/\bisOhos\b/.test(src)) return [];
  if (/operatingSystem\s*==\s*(['"])ohos\1/.test(src)) return [];
  const lines = src.split('\n');
  const platformRef = /\bPlatform\.is[A-Z][A-Za-z]*|\bdefaultTargetPlatform\b|\bTargetPlatform\.[a-zA-Z]+/;
  const branchEntry = /^(?:\}\s*)?else\s*\{?$|^default\s*:/;
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/UnsupportedError\s*\(/.test(lines[i])) continue;
    let prev = '';
    for (let k = i - 1; k >= 0 && i - k <= 3; k -= 1) {
      const line = lines[k].trim();
      if (line === '') continue;
      prev = line;
      break;
    }
    if (!branchEntry.test(prev)) continue;
    const window = lines.slice(Math.max(0, i - 30), i).join('\n');
    if (platformRef.test(window)) hits.push({ line: i + 1, text: lines[i].trim() });
  }
  return hits;
}

/** BasicMessageChannel / EventChannel 也算通道面（Pigeon 生成代码大量使用前者）。 */
export function extractBasicChannels(text) {
  return extractChannelCalls(text, '\\bBasicMessageChannel\\s*(?:<[^>]*>)?\\s*\\(');
}

export function extractEventChannels(text) {
  return extractChannelCalls(text, '\\bEventChannel\\s*\\(');
}

/**
 * Pigeon 生成的 BasicMessageChannel 名常经变量拼接：
 *   final pigeonVar_channelName =
 *       'dev.flutter.pigeon.pkg.Api.method$pigeonVar_messageChannelSuffix';
 * 实参里没有字符串字面量，extractBasicChannels 会漏掉。直接抓 pigeon 前缀，
 * `$suffix` 默认展开为空串，截到 `$` 即为实际通道名。
 */
export function extractPigeonChannels(text) {
  const src = stripComments(text);
  const out = new Set();
  for (const m of src.matchAll(/['"](dev\.flutter\.pigeon\.[A-Za-z0-9_.]+)/g)) out.add(m[1]);
  return [...out];
}

/**
 * Dart 侧实际调用的方法名：`invokeMethod('x')` / `_invokeMethod<void>('x')`
 * / `invokeListMethod<T>('x')`。
 *
 * 为什么需要：联合插件（gal）的主包与适配包通道名可以完全一致，
 * 但方法名会随主包大版本改名 —— gal 3.x 用 hasPermission/requestPermission，
 * gal_ohos 1.0.0 原生只认 hasAccess/requestAccess，真机直接
 * `MissingPluginException(No implementation found for method hasPermission on channel gal)`（P-100）。
 *
 * 实参不是字符串字面量（`_invokeMethod(method, args)`）时不产出 —— 动态分派
 * 无法静态判定，宁可 unknown 也不许编造。
 */
export function extractDartInvokedMethods(text) {
  const src = stripComments(text);
  const out = new Set();
  const re = /\b_?(?:invokeMethod|invokeListMethod|invokeMapMethod)\s*(?:<[^<>()]*>)?\s*\(\s*(['"])([^'"\n]+)\1/g;
  for (const m of src.matchAll(re)) out.add(m[2]);
  return [...out];
}

/**
 * Dart 侧 `case 'x':` 标签。主包里以 case 出现的方法名是**入站**回调
 * （`switch (call.method)`），不是发给原生的请求，判 drift 时必须排除。
 * 例：flutter_tts 的 speak.onPause/onContinue/onProgress 只在
 * `platformCallHandler` 里被 switch，Web 实现还会伪造同名入站消息（A36）。
 */
/**
 * 适配包 Dart 层**自己实现**（不转发到 MethodChannel）的方法名。
 *
 * vibration_ohos 0.0.3 的形状：`hasAmplitudeControl()` / `hasCustomVibrationsSupport()`
 * 在 Dart 里直接 return true，根本不发通道消息；但 platform_interface 的默认
 * MethodChannel 实现里有这两个名字，按字面量 diff 会把它们误报成 ArkTS 漏接。
 * 只有方法体里没有 `invokeMethod('<同名>')` 时才算"本地实现"。
 */
export function extractDartLocalOverrides(text) {
  const src = stripComments(text);
  const names = new Set();
  const re = /@override\s+[^{;]*?\b([a-zA-Z_$][\w$]*)\s*\([^)]*\)\s*(?:async\s*)?\{/g;
  for (const m of src.matchAll(re)) {
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let i = start;
    for (; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const body = src.slice(start, i + 1);
    const forwards = new RegExp(`invokeMethod\\s*(?:<[^<>()]*>)?\\s*\\(\\s*(['"])${m[1]}\\1`).test(body);
    if (!forwards) names.add(m[1]);
  }
  return [...names];
}

export function extractDartCaseLabels(text) {
  const src = stripComments(text);
  const out = new Set();
  for (const m of src.matchAll(/\bcase\s+(['"])([^'"\n]+)\1\s*:/g)) out.add(m[2]);
  return out;
}

/** ArkTS 侧显式方法标签：`case 'x':` 与 `call.method === 'x'` / `method == "x"`。 */
export function extractEtsHandledMethods(text) {
  const src = stripComments(text);
  const out = new Set();
  for (const m of src.matchAll(/\bcase\s+(['"])([^'"\n]+)\1\s*:/g)) out.add(m[2]);
  for (const m of src.matchAll(/\b(?:call\.)?method\s*===?\s*(['"])([^'"\n]+)\1/g)) out.add(m[2]);
  return [...out];
}

/**
 * ArkTS 全文的字符串字面量集合。方法名可能不走 switch，而是放在 map 的 key 里，
 * 或写成 `if (method === 'x')`；用"整个实现里是否出现过这个字面量"做保守判定，
 * 只有完全没出现过才报 drift —— 宁可漏报，不许把正常插件判死。
 */
export function collectEtsStringLiterals(text) {
  const src = stripComments(text);
  const out = new Set();
  for (const m of src.matchAll(/(['"])([^'"\n]+)\1/g)) out.add(m[2]);
  return out;
}

/**
 * 主包调用、但适配包 ArkTS 实现里从未出现的方法名。
 *
 * 前置条件（缺一不可，否则返回空数组 = 无法判定）：
 *   · 两侧至少有一个同名通道（sharedChannels > 0）；
 *   · Dart 侧至少抓到 1 个方法字面量；
 *   · ArkTS 实现非空，且至少能对上 1 个 Dart 方法（证明看的是同一个协议族）。
 */
/**
 * ArkTS 侧有没有"未实现方法"的兜底：`result.notImplemented()`。
 *
 * 没有兜底时，主包发来一个没处理的 method 拿不到任何回包：Dart 的
 * `invokeMethod` future 永久 pending —— 既不抛 MissingPluginException 也不返回，
 * 只能等业务自己的超时（P-101：screen_capture_event_ohos 的 request_permission，
 * 真机表现为 20s TIMEOUT）。有兜底才会退化成可捕获的 MissingPluginException。
 */
export function hasNotImplementedFallback(text) {
  return /\bnotImplemented\s*\(/.test(stripComments(text));
}

/**
 * 适配包的 Dart 入口是否仍在**无条件**引入桌面实现（P-99）。
 *
 * 反例（file_picker_ohos 1.0.1）：
 *   `import 'package:.../windows/file_picker_windows.dart'
 *      if (dart.library.io) '...';`
 * 鸿蒙上 `dart:library.io` 为真，于是选中 Windows 实现，顺带拉进 `win32 4.1.4`，
 * 在 Dart 3.14 下编译报 `'UnmodifiableUint8ListView' isn't a type`。
 * 只看"有没有 dart.library.io 条件导入"会误伤正常的 IO 实现，所以这里
 * 只在目标路径指向 windows/linux/macos，或 pubspec 直接依赖 win32/image_picker 时报警。
 */
/**
 * 把 `switch (call.method) { ... }` 按顶层 case/default 切成若干片段。
 *
 * 只认 switch 头部含 `method` 的语句（`switch (call.method)` / `switch (method)`），
 * 避免把业务里 `switch (scanMode)` 之类的枚举分支算进来。
 * 内层 switch / 嵌套块不参与切分：用括号深度守住顶层。
 */
/** 解码 case 字符串标签；失败时返回去引号的原文，保证缺陷至少可定位。 */
function decodeCaseLabel(literal) {
  const src = String(literal ?? '');
  if (src.length < 2) return src;
  try {
    if (src[0] === '"') return JSON.parse(src);
  } catch { /* 非法 JSON 转义退回手工解码 */ }
  let out = '';
  for (let i = 1; i < src.length - 1; i += 1) {
    if (src[i] !== '\\') { out += src[i]; continue; }
    const next = src[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else out += next;
  }
  return out;
}

/**
 * 读取 switch 顶层的一个 case/default 标签。
 * 支持单双引号字符串、十进制/十六进制数字、标识符与 `Methods.RESUME` 这类枚举成员。
 * 返回的 label 保留原始表达式文本，name 是供缺陷描述使用的可读值。
 */
function readSwitchCaseLabel(body, at) {
  const rest = body.slice(at);
  const dm = /^default\s*:/.exec(rest);
  if (dm) return { name: 'default', label: 'default', len: dm[0].length };
  const cm = /^case\b/.exec(rest);
  if (!cm) return null;
  let i = cm[0].length;
  while (i < rest.length && /\s/.test(rest[i])) i += 1;
  const exprStart = i;
  let quote = null;
  for (; i < rest.length; i += 1) {
    const ch = rest[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ':') break;
    if (ch === '\n') return null;
  }
  if (i >= rest.length || rest[i] !== ':') return null;
  const label = rest.slice(exprStart, i).trim();
  if (!label) return null;
  const isString = /^(?:\'(?:\\.|[^'\\\n])*\'|"(?:\\.|[^"\\\n])*")$/.test(label);
  const isNumber = /^-?(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[bB][01](?:_?[01])*|0[oO][0-7](?:_?[0-7])*|\d[\d_]*(?:\.\d[\d_]*)?)$/.test(label);
  const isIdentifier = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/.test(label);
  if (!isString && !isNumber && !isIdentifier) return null;
  return {
    name: isString ? decodeCaseLabel(label) : label.replace(/\s+/g, ''),
    label,
    len: i + 1,
  };
}

/** 如果整个 case body 被一对花括号包住，剥掉该包装块。 */
function stripOuterCaseBlock(body) {
  let text = String(body ?? '').trim();
  while (text.startsWith('{')) {
    const inner = sliceBalancedBody(text, 1);
    if (inner === null) break;
    const closeAt = 1 + inner.length;
    if (text.slice(closeAt + 1).trim() !== '') break;
    text = inner.trim();
  }
  return text;
}

/**
 * case 顶层是否以 break/return/throw 结束。
 * `if (x) { return; }` 的 return 位于嵌套块内，不算执行路径终止；
 * `if (x) return;` 这种无花括号条件语句也不算。
 */
function hasUnconditionalCaseExit(body) {
  const text = stripOuterCaseBlock(body);
  if (!text) return false;
  let round = 0;
  let square = 0;
  let curly = 0;
  let quote = null;
  let segmentStart = 0;
  const segments = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') { round += 1; continue; }
    if (ch === ')') { round -= 1; continue; }
    if (ch === '[') { square += 1; continue; }
    if (ch === ']') { square -= 1; continue; }
    if (ch === '{') { curly += 1; continue; }
    if (ch === '}') {
      curly -= 1;
      if (curly === 0 && round === 0 && square === 0) {
        const before = text.slice(segmentStart, i + 1).trimStart();
        if (/^(?:if|for|while|switch|try|catch|finally|else)\b/.test(before)) segmentStart = i + 1;
      }
      continue;
    }
    if (ch === ';' && round === 0 && square === 0 && curly === 0) {
      segments.push(text.slice(segmentStart, i + 1).trim());
      segmentStart = i + 1;
    }
  }
  const tail = text.slice(segmentStart).trim();
  if (tail) segments.push(tail);
  const last = [...segments].reverse().find(Boolean);
  return Boolean(last && /^(?:break|return|throw)\b/.test(last));
}

export function splitMethodSwitchCases(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /\bswitch\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    let i = m.index + m[0].length;
    const headerStart = i;
    let depth = 1;
    for (; i < src.length && depth > 0; i += 1) {
      if (src[i] === '(') depth += 1;
      else if (src[i] === ')') depth -= 1;
    }
    const header = src.slice(headerStart, i - 1);
    if (!/\bmethod\b/.test(header)) continue;
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (src[i] !== '{') continue;
    // i 指向 switch 的 { 本身；sliceBalancedBody 约定入参是 { 之后的位置。
    const body = sliceBalancedBody(src, i + 1);
    if (!body) continue;
    const labels = [];
    let d = 0;
    let q = null;
    for (let k = 0; k < body.length; k += 1) {
      const c = body[k];
      if (q) {
        if (c === '\\') k += 1;
        else if (c === q) q = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { q = c; continue; }
      if (c === '{' || c === '(' || c === '[') { d += 1; continue; }
      if (c === '}' || c === ')' || c === ']') { d -= 1; continue; }
      if (d !== 0) continue;
      const cm = readSwitchCaseLabel(body, k);
      if (cm) labels.push({ name: cm.name, label: cm.label, at: k, len: cm.len });
    }
    for (let j = 0; j < labels.length; j += 1) {
      const start = labels[j].at + labels[j].len;
      const end = j + 1 < labels.length ? labels[j + 1].at : body.length;
      out.push({ name: labels[j].name, label: labels[j].label, body: body.slice(start, end) });
    }
  }
  return out;
}

/**
 * 方法通道 case 里"一次回包都没有"的分支（P-183）。
 *
 * 反例（qr_code_scanner_ohos 1.0.0 · QrCodeViewManager）：
 *   case "resumeCamera":
 *     EventHub.emitResum(context);   // 只转发、不带 result
 *     break;
 * Dart 端 `await controller.resumeCamera()` 永远不返回：既没有
 * MissingPluginException，也没有回包，只能靠业务自己超时。
 *
 * 只看 **Dart 侧真的会 await 的** 方法（awaitedMethods），避免把
 * `dispose` 这类 fire-and-forget 分支误判成挂死。
 */
export function detectNoReplyCases(text, awaitedMethods = []) {
  const waited = new Set(awaitedMethods);
  const out = [];
  for (const c of splitMethodSwitchCases(text)) {
    if (c.name === 'default') continue;
    if (waited.size > 0 && !waited.has(c.name)) continue;
    const body = c.body.trim();
    // 空 case 是与下一个 case 共享方法体（合法写法），不在此列。
    if (!body || /^break\s*;?$/.test(body)) continue;
    if (/result\s*\.\s*(?:success|error|notImplemented)\s*\(/.test(body)) continue;
    // 转发给 helper 且把 result 传下去：下游是否回包不在本函数判定范围。
    if (/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\([^;]*\bresult\b/s.test(body)) continue;
    out.push({ method: c.name, body: body.slice(0, 120) });
  }
  return out;
}

/**
 * 方法通道 case 之间缺 break/return 的 fallthrough（P-184）。
 *
 * 反例（qr_code_scanner_ohos 1.0.0 · QrCodeViewManager）：
 *   case "getFlashInfo":
 *     EventHub.emitGetFlashInfo(context, result);   // 已经回包 true/false
 *   case "getCameraInfo":                            // 掉进来：二次 reply 一个 int
 *     result.success(cameraIndex);
 *
 * 空 case（共享标签）不算；最后一个 case 不需要 break。
 */
export function detectCaseFallthrough(text) {
  const cases = splitMethodSwitchCases(text);
  const out = [];
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    const body = c.body.trim();
    if (!body) continue;
    if (i + 1 >= cases.length) continue;
    if (!hasUnconditionalCaseExit(body)) {
      out.push({
        from: c.name,
        to: cases[i + 1].name,
        fromLabel: c.label,
        toLabel: cases[i + 1].label,
      });
    }
  }
  return out;
}

/**
 * 参数列表的右括号位置（跳过字符串与嵌套括号）。
 */
function parenCloseIndex(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function enclosingCallName(src, openIndex) {
  let depth = 0;
  for (let i = openIndex - 1; i >= 0; i -= 1) {
    const ch = src[i];
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      if (depth === 0) {
        let j = i - 1;
        while (j >= 0 && /\s/.test(src[j])) j -= 1;
        const end = j + 1;
        while (j >= 0 && /[A-Za-z0-9_$]/.test(src[j])) j -= 1;
        const name = src.slice(j + 1, end);
        return name || null;
      }
      depth -= 1;
    }
  }
  return null;
}

/** `(...) =>` 前面的直接名字；`async (...)` 时再往前取一层调用名。 */
function replyScopeNameBefore(src, openIndex) {
  let j = openIndex - 1;
  while (j >= 0 && /\s/.test(src[j])) j -= 1;
  let end = j + 1;
  while (j >= 0 && /[A-Za-z0-9_$]/.test(src[j])) j -= 1;
  let name = src.slice(j + 1, end);
  if (name === 'async') {
    while (j >= 0 && /\s/.test(src[j])) j -= 1;
    end = j + 1;
    while (j >= 0 && /[A-Za-z0-9_$]/.test(src[j])) j -= 1;
    name = src.slice(j + 1, end);
  }
  if (name === 'async' || !name || name === 'function') {
    return enclosingCallName(src, openIndex) ?? 'anonymous';
  }
  return name;
}

/**
 * 所有「拿得到 MethodResult」的函数/回调作用域。
 *
 * 为什么需要作用域而不是只看 case：`pauseCamera` 的 case 把 result 交给
 * EventHub，EventHub 再交给监听回调，真正的丢回包发生在监听回调里。
 * 只盯 switch 会把这类链路漏成 unknown。
 */
export function extractReplyScopes(text = '') {
  const src = stripComments(String(text));
  const scopes = [];
  const seen = new Set();
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '(') continue;
    const args = callArgsAt(src, i);
    if (args == null || !/\bresult\s*:\s*MethodResult\b/.test(args)) continue;
    const close = parenCloseIndex(src, i);
    if (close < 0) continue;
    let j = close + 1;
    while (j < src.length && /\s/.test(src[j])) j += 1;
    let arrow = false;
    if (src.startsWith('=>', j)) {
      arrow = true;
      j += 2;
      while (j < src.length && /\s/.test(src[j])) j += 1;
    } else if (src[j] === ':') {
      // 返回类型标注：跳到方法体的 `{`，遇到 `;` 说明不是声明。
      j += 1;
      let depth = 0;
      while (j < src.length) {
        const ch = src[j];
        if (ch === '{' && depth === 0) break;
        if (ch === '(' || ch === '<') depth += 1;
        else if (ch === ')' || ch === '>') depth -= 1;
        else if (ch === ';' && depth === 0) break;
        j += 1;
      }
      while (j < src.length && /\s/.test(src[j])) j += 1;
    }
    let body = null;
    if (src[j] === '{') {
      body = sliceBalancedBody(src, j + 1);
    } else if (arrow) {
      const end = src.indexOf(';', j);
      body = src.slice(j, end < 0 ? Math.min(src.length, j + 200) : end);
    }
    if (body == null) continue;
    const name = replyScopeNameBefore(src, i);
    const key = `${name}:${i}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const params = splitTopLevelArgs(args).filter((p) => p.trim() !== '');
    scopes.push({
      name,
      kind: arrow ? 'callback' : 'method',
      argCount: params.length,
      body,
      line: src.slice(0, i).split('\n').length,
    });
  }
  return scopes;
}

/** 方法体里所有把 `result` 作为实参继续传下去的调用。 */
export function extractResultForwardCalls(body = '') {
  const out = [];
  const re = /\b([A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*)*)\s*\(/g;
  for (const m of String(body).matchAll(re)) {
    const open = m.index + m[0].lastIndexOf('(');
    const args = callArgsAt(body, open);
    if (args == null) continue;
    const topLevelArgs = splitTopLevelArgs(args).filter((p) => p.trim() !== '');
    const forwardsResult = topLevelArgs.some((part) => {
      // `then(() => { ... result ... })` 是回调体里的使用，不是把 result 传给 then。
      if (/=>|\bfunction\b/.test(part)) return false;
      return /\bresult\b/.test(part);
    });
    if (!forwardsResult) continue;
    if (/^result(?:\.|$)/.test(m[1])) continue;
    const pathName = m[1].replace(/\s+/g, '');
    const name = pathName.split(/[.?]/).filter(Boolean).pop();
    out.push({ path: pathName, name, argCount: topLevelArgs.length });
  }
  return out;
}

const DIRECT_REPLY_RE = /\bresult\s*\??\.\s*(?:success|error|notImplemented)\s*\(/;
const DEFERRED_RESULT_RE = /\bthis\.[A-Za-z_$][\w$]*\s*=\s*result\b|\b[A-Za-z_$][\w$]*\s*\.\s*(?:push|add)\s*\(\s*result\s*\)/;

/**
 * 对一组作用域做回包可达性分析：yes / no / deferred(unknown)。
 *
 * - 直接 `result.success|error|notImplemented` → yes
 * - 把 result 存进字段/队列 → deferred（可能异步回包，不判死）
 * - 转发给可解析的 helper → 递归；任一 helper yes 即 yes
 * - 有无法解析的 helper → deferred（不能证明丢包）
 * - 其余 → no（确定一条路径上没有任何回包）
 */
export function buildReplyFacts(scopes = []) {
  const byName = new Map();
  for (const s of scopes) {
    if (!byName.has(s.name)) byName.set(s.name, []);
    byName.get(s.name).push(s);
  }
  const memo = new Map();
  const visiting = new Set();

  const resolve = (scope) => {
    if (!scope) return 'no';
    if (memo.has(scope)) return memo.get(scope);
    if (visiting.has(scope)) return 'deferred';
    visiting.add(scope);
    let status = 'no';
    if (DIRECT_REPLY_RE.test(scope.body)) status = 'yes';
    else if (DEFERRED_RESULT_RE.test(scope.body)) status = 'deferred';
    else {
      const forwards = extractResultForwardCalls(scope.body);
      if (forwards.length === 0) status = 'no';
      else {
        let yes = false;
        let unknown = false;
        for (const call of forwards) {
          const all = byName.get(call.name) ?? [];
          const exact = all.filter((s) => s.argCount === call.argCount);
          const candidates = exact.length > 0 ? exact : all;
          if (candidates.length === 0) { unknown = true; continue; }
          const statuses = candidates.map((s) => resolve(s));
          if (statuses.includes('yes')) yes = true;
          else if (statuses.includes('deferred')) unknown = true;
        }
        status = yes ? 'yes' : (unknown ? 'deferred' : 'no');
      }
    }
    visiting.delete(scope);
    memo.set(scope, status);
    return status;
  };

  for (const s of scopes) resolve(s);
  return { byName, resolve };
}

/**
 * 显式接收 `result: MethodResult` 的箭头回调里，一条路径都没有回包（P-183）。
 *
 * 真实形状：qr_code_scanner_ohos 1.0.0 的 `EventHub.onPauseCamera` 监听回调
 * 只调用 `stopCamera().then(() => setTorchMode(false, result))`，而
 * `CameraService.setTorchMode(isOpen, result)` 声明了 result 却从不
 * `success/error` —— Dart 的 `await pauseCamera()` 永久 pending。
 *
 * 只输出 callback（不输出普通方法）：普通方法可能由调用方代回包，
 * 单独看会误报；回调是注册给事件总线的终点，不回包就是调用方等不到。
 */
export function detectNoReplyCallbacks(text = '') {
  const scopes = extractReplyScopes(text);
  const facts = buildReplyFacts(scopes);
  const out = [];
  for (const s of scopes) {
    if (s.kind !== 'callback') continue;
    if (facts.resolve(s) === 'no') {
      out.push({ callback: s.name, line: s.line, body: s.body.trim().slice(0, 120) });
    }
  }
  return out;
}

export function detectReplyHygiene(text = '', { awaitedMethods = [] } = {}) {
  const noReplyCases = detectNoReplyCases(text, awaitedMethods);
  const fallthroughCases = detectCaseFallthrough(text);
  const noReplyCallbacks = detectNoReplyCallbacks(text);
  return {
    noReplyCases,
    fallthroughCases,
    noReplyCallbacks,
    issues: [
      ...noReplyCases.map((i) => ({ kind: 'case-no-reply', severity: 'error', ...i })),
      ...fallthroughCases.map((i) => ({ kind: 'case-fallthrough', severity: 'error', ...i })),
      ...noReplyCallbacks.map((i) => ({ kind: 'callback-no-reply', severity: 'warning', ...i })),
    ],
  };
}


export function detectDesktopImplementationLeak({ adapterDartText = '', adapterPubspecText = '' } = {}) {
  const leaks = [];
  const src = stripComments(String(adapterDartText));
  const re = /(?:if\s*\(\s*dart\.library\.(?:io|ffi)\s*\)\s*(['"])([^'"\n]+)\1)|(?:import\s+(['"])([^'"\n]+)\3\s+if\s*\(\s*dart\.library\.(?:io|ffi)\s*\)\s*(['"])([^'"\n]+)\5)/g;
  for (const m of src.matchAll(re)) {
    const target = m[2] || m[6] || '';
    if (/(?:^|[/_.-])(?:windows|win32|linux|macos|darwin)(?:[/_.-]|$)/i.test(target)) {
      leaks.push({ kind: 'conditional-import', target });
    }
  }
  const pub = String(adapterPubspecText);
  for (const dep of ['win32', 'image_picker']) {
    if (new RegExp('\\n\\s{0,6}' + dep + '\\s*:\\s*\\S').test(pub)) {
      leaks.push({ kind: 'dependency', dep });
    }
  }
  return leaks;
}

/**
 * 插件 ArkTS 侧的 Context 误用（P-103：screen_brightness_ohos 2.1.4 真机形状）。
 *
 * 两类只有真机才炸、但静态可判的写法：
 *   ① `getContext(this)` —— `this` 是 FlutterPlugin 实例，不是 Context/UIAbility。
 *      鸿蒙 NAPI 会抛 `assertion (valueType == napi_object) failed`，随后插件把
 *      undefined 回给 Dart，表现为 `PlatformException(-9, value returns null)`。
 *   ② 引用了 `abilityPluginBinding` 却从未实现 `onAttachedToAbility()` ——
 *      binding 永远为 null，所有依赖它的 window/context 调用都是空操作。
 *
 * 只在"确实是插件实现"的文件集里报（有 MethodChannel/EventChannel 注册），
 * 避免误伤 ArkUI 页面里合法的 `getContext(this)`。
 */
export function detectPluginContextMisuse(etsText = '') {
  const src = stripComments(String(etsText));
  const issues = [];
  if (src.trim() === '') return issues;
  const isPlugin = /\b(?:Method|Event)Channel\s*\(/.test(src);
  if (!isPlugin) return issues;
  if (/\bgetContext\s*\(\s*this\s*\)/.test(src)) {
    issues.push({
      kind: 'getContext-self',
      // record_ohos 1.0.0 实测：插件内有 getContext(this)，录音功能照常可用，
      // 该调用还落在一条实际走不到的权限分支里（hasPermission 被硬编码成 true）。
      // 所以单独出现时只作提示；只有 binding 从未挂上（或与它同时出现）才判死（P-103/P-117）。
      severity: 'advisory',
      detail: 'getContext(this) 的 this 是插件实例而非 Context；改用 AbilityPluginBinding.getAbility().context',
    });
  }
  if (/\babilityPluginBinding\b/.test(src) && !/\bonAttachedToAbility\s*\(/.test(src)) {
    issues.push({
      kind: 'ability-binding-unattached',
      detail: '声明了 abilityPluginBinding 但未实现 onAttachedToAbility，binding 恒为 null',
    });
  }
  return issues;
}

export function diffMethodSurface(
  dartMethods = [], etsText = '', dartMethodsSeen = new Set(), sharedChannels = [],
  incomingHandled = new Set(),
) {
  if (!sharedChannels || sharedChannels.length === 0) return [];
  if (!dartMethods || dartMethods.length === 0) return [];
  if (!etsText || String(etsText).trim() === '') return [];
  const seen = dartMethodsSeen instanceof Set ? dartMethodsSeen : new Set(dartMethodsSeen);
  const incoming = incomingHandled instanceof Set ? incomingHandled : new Set(incomingHandled);
  const outgoing = dartMethods.filter((m) => !incoming.has(m));
  const hit = outgoing.filter((m) => seen.has(m));
  if (hit.length === 0) return [];
  return outgoing.filter((m) => !seen.has(m));
}

/**
 * Pigeon 自定义类型 id。通道名对得上不代表能通信：适配包可能还停在上一代
 * 生成代码上（wakelock_plus_ohos 0.0.3 就是 128/129，而 platform interface
 * 1.7.0 已是 129/130，真机直接 `FormatException: Message corrupted`）。
 *
 *   Dart ： `if (value is ToggleMessage) { buffer.putUint8(129); }`
 *   ArkTS： `if (value instanceof ToggleMessage) { stream.writeInt8(129); }`
 *
 * ArkTS 的 writeInt8 会落成有符号值（130 → -126），这里归一化回 uint8 再比。
 */
export function extractDartPigeonTypes(text) {
  const src = stripComments(text);
  const out = {};
  for (const m of src.matchAll(/\bvalue\s+is\s+([A-Za-z_$][\w$]*)\s*\)\s*\{\s*buffer\.putUint8\(\s*(\d+)\s*\)/g)) {
    out[m[1]] = Number(m[2]);
  }
  return out;
}

export function extractEtsPigeonTypes(text) {
  const src = stripComments(text);
  const out = {};
  // 三种写法都要认：writeInt8(128) / writeInt8(-126) / writeInt8(this.getByte(128))
  for (const m of src.matchAll(/\bvalue\s+instanceof\s+([A-Za-z_$][\w$]*)\s*\)\s*\{\s*stream\.writeInt8\(\s*(?:this\.getByte\(\s*)?(-?\d+)/g)) {
    const raw = Number(m[2]);
    out[m[1]] = raw < 0 ? raw + 256 : raw;
  }
  return out;
}

/** 同名类型在两侧 id 不同 → 返回差异清单；只有一侧有该类型不算冲突。 */
export function diffPigeonTypes(dartTypes = {}, adapterTypes = {}) {
  const mismatches = [];
  for (const [type, dartId] of Object.entries(dartTypes)) {
    const adapterId = adapterTypes[type];
    if (adapterId !== undefined && adapterId !== dartId) {
      mismatches.push({ type, dart: dartId, adapter: adapterId });
    }
  }
  return mismatches;
}

// ── 版本约束：主包与适配包必须能同时解析同一个 platform_interface ──

function parseVersion(text) {
  const m = String(text).trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * 把 Dart 约束收敛成单个区间。支持 `any`、`^x.y.z`、`>=x <y`、`>=x`、`<y`。
 * 解析不了返回 null —— 未知绝不冒充兼容。
 */
export function parseConstraint(text) {
  const src = String(text ?? '').trim().replace(/^['"]|['"]$/g, '').split(/\s+/).filter(Boolean);
  if (src.length === 0 || src[0] === 'any' || src[0] === '*') return { lo: null, hi: null };
  if (src.length === 1 && src[0].startsWith('^')) {
    const v = parseVersion(src[0].slice(1));
    if (!v) return null;
    let hi;
    if (v[0] > 0) hi = [v[0] + 1, 0, 0];
    else if (v[1] > 0) hi = [0, v[1] + 1, 0];
    else hi = [0, 0, v[2] + 1];
    return { lo: v, loInclusive: true, hi, hiInclusive: false };
  }
  let lo = null; let loInclusive = true; let hi = null; let hiInclusive = true;
  for (const token of src) {
    const m = token.match(/^(>=|<=|>|<|=)?(.+)$/);
    if (!m) return null;
    const v = parseVersion(m[2]);
    if (!v) return null;
    const op = m[1] || '=';
    if (op === '>=') { lo = v; loInclusive = true; }
    else if (op === '>') { lo = v; loInclusive = false; }
    else if (op === '<=') { hi = v; hiInclusive = true; }
    else if (op === '<') { hi = v; hiInclusive = false; }
    else if (op === '=') { lo = v; loInclusive = true; hi = v; hiInclusive = true; }
    else return null;
  }
  return { lo, loInclusive, hi, hiInclusive };
}

/** 两个约束是否有交集；未知返回 null。 */
export function constraintsIntersect(a, b) {
  const x = parseConstraint(a);
  const y = parseConstraint(b);
  if (!x || !y) return null;
  let lo = x.lo; let loInclusive = x.loInclusive;
  let hi = x.hi; let hiInclusive = x.hiInclusive;
  if (y.lo && (!lo || cmpVersion(y.lo, lo) > 0)) { lo = y.lo; loInclusive = y.loInclusive; }
  else if (y.lo && lo && cmpVersion(y.lo, lo) === 0) loInclusive = loInclusive && y.loInclusive;
  if (y.hi && (!hi || cmpVersion(y.hi, hi) < 0)) { hi = y.hi; hiInclusive = y.hiInclusive; }
  else if (y.hi && hi && cmpVersion(y.hi, hi) === 0) hiInclusive = hiInclusive && y.hiInclusive;
  if (!lo || !hi) return true;
  const c = cmpVersion(lo, hi);
  if (c < 0) return true;
  if (c > 0) return false;
  return loInclusive && hiInclusive;
}

/** 从 pubspec.yaml 的 dependencies 段取某个包的约束字符串。 */
export function dependencyConstraint(pubspecText, packageName) {
  if (typeof pubspecText !== 'string') return null;
  const lines = pubspecText.split(/\r?\n/);
  let inDeps = false;
  for (const line of lines) {
    if (/^dependencies:\s*$/.test(line)) { inDeps = true; continue; }
    if (/^\S/.test(line)) { inDeps = false; continue; }
    if (!inDeps) continue;
    const m = line.match(new RegExp(`^\\s{2}${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(.+)$`));
    if (m) return m[1].replace(/\s+#.*$/, '').trim();
  }
  return null;
}

/**
 * 只有系统应用能调用的 API：第三方应用能编译、能装配、能调用，
 * 运行期被系统服务直接拒绝。
 *
 * 实测（lab8，2026-11-25）：`share_plus_ohos 1.0.0` 用
 * `@hms.collaboration.systemShare` 开分享面板，第三方签名的应用拿到
 * Dart 侧 `SHARE_FAILED: 202: Called by non-system application`，
 * 同一次调用的 hilog：
 * ```
 * E C04611/com.example.plugin_lab7/SystemShareNapi:
 *   [NapiShareControllerV2.cpp] CheckAndParseShowParams# Is not system call
 * ```
 * 这类问题编译期零信号，只能靠"适配包导入了哪个 kit"预判。
 *
 * 只收已实测的条目（AGENTS.md ⑤：没实测过的判断不许进代码）：
 * 新增条目必须附一条真机日志，否则宁可让设备探针去发现。
 */
export const SYSTEM_ONLY_APIS = [
  { module: '@hms.collaboration.systemShare', kind: 'system-share-panel', capability: 'SystemCapability.Collaboration.SystemShare' },
];

export function detectSystemOnlyApiUsage(text) {
  const src = stripComments(String(text ?? ''));
  const issues = [];
  for (const api of SYSTEM_ONLY_APIS) {
    const idxSingle = src.indexOf(`from '${api.module}'`);
    const idxDouble = src.indexOf(`from "${api.module}"`);
    const idx = idxSingle >= 0 ? idxSingle : idxDouble;
    if (idx < 0) continue;
    issues.push({
      kind: api.kind,
      module: api.module,
      capability: api.capability,
      line: src.slice(0, idx).split('\n').length,
    });
  }
  return issues;
}

/** 从 `{` 之后开始，返回配对的 `}` 之前的方法体文本。 */
export function sliceBalancedBody(src, start) {
  let depth = 1;
  for (let i = start; i < src.length; i += 1) {
    const c = src[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i);
    }
  }
  return null;
}

/**
 * 能力查询把异常吞成布尔值：`catch { return false; }` 既不记录错误码，
 * 也不区分"设备不支持 / 权限被拒 / 未录入凭据"。
 *
 * 实测样本：
 *   · `local_auth_ohos 1.0.0` 的 `isAvailable()`：`getAvailableStatus` 抛错就 return false，
 *     PC 上 `isDeviceSupported=false` / `canCheckBiometrics=false` / `biometrics=[]` 同时出现，
 *     但无法判断是 12500005（类型不支持）、12500006（信任等级不支持）还是 12500010（未录入）。
 *   · `vibration_ohos 0.0.3` 用 `isPhysicalDevice` 冒充"有马达"（P-106）——同一类错误的另一种形状。
 *
 * 只做**提示**（warning），不改 verdict：吞异常本身不必然错，
 * 但"能力布尔值为 false"不能当"设备不支持"的证据。
 */
export function detectCapabilityErrorSwallow(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*:\s*boolean\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const body = sliceBalancedBody(src, m.index + m[0].length);
    if (!body) continue;
    const cm = body.match(/catch\s*(?:\([^)]*\))?\s*\{([^}]*)\}/s);
    if (!cm) continue;
    const catchBody = cm[1].trim();
    const rl = catchBody.match(/^return\s+(true|false)\s*;?$/);
    if (!rl) continue;
    if (/\b(Log|console|hilog|Logger)\s*\./.test(catchBody)) continue;
    out.push({ kind: 'capability-swallow', method: m[1], returns: rl[1] === 'true' });
  }
  return out;
}


/** 按顶层逗号切分实参列表（跳过字符串与嵌套括号）。 */
export function splitTopLevelArgs(args) {
  const src = String(args ?? '');
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += src[i + 1] ?? ''; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur);
  return out;
}

/** 能力类 handler 名：与"查询"有关，返回值却是常量时必须解释来源。 */
const CAPABILITY_HANDLER_RE = /(permission|support|avail|grant|enabl|record(ing)?$|active)/i;

/**
 * 能力查询硬编码成 true（record_ohos 1.0.0 的真实形状，P-117）。
 *
 * 实测（HarmonyOS PC）：
 *   · `case "hasPermission": result.success(true); break;`
 *   · `case "isEncoderSupported": result.success(true); break;`
 *   而 `bm dump -n <bundle>` 的 `reqPermissionStates` 为 `[0, -1]`（MICROPHONE 未授予），
 *   此时 `record.start` 仍然"成功"返回，真实错误只出现在 hilog：
 *   `RecorderServiceProxy: #408 SetAudioSource failed, error: 201`
 *   `AVRecorderNapi: #272 errCode: 5400102`，落盘文件 0 字节。
 *   外部 `atm perm -g -i <tokenId> -p ohos.permission.MICROPHONE` 之后同一份代码
 *   录出 31593 字节 —— 证明失败原因就是权限，而不是"PC 不支持录音"。
 *
 * 只做 warning：有些实现确实以"宿主已保证权限"为前提（self-managed），
 * 但这类适配包必须让 Dart 侧能区分"没问过"和"已授予"。
 */
export function detectHardcodedCapabilityReply(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /case\s+(['"])([A-Za-z0-9_]+)\1\s*:\s*\{?/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const handler = m[2];
    if (!CAPABILITY_HANDLER_RE.test(handler)) continue;
    let body = src.slice(m.index + m[0].length, m.index + m[0].length + 600);
    const brk = body.indexOf('break');
    if (brk >= 0) body = body.slice(0, brk);
    if (!/result\s*\.\s*success\s*\(\s*true\s*\)/.test(body)) continue;
    if (/(checkAccessToken|hasPermission|isSupported|canIUse|getAvailableStatus|queryPermission|requestPermissionsFromUser)/.test(body)) continue;
    out.push({
      kind: 'hardcoded-capability-true',
      handler,
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * `result.error(code, message, detail)` 的 detail 必须是可序列化标量：
 * 传裸 `Error` / `e.cause`（undefined）会被 Flutter 的 StandardMethodCodec
 * 解成 `Cannot read property __proto__ of undefined`，真实错误码丢失（P-118）。
 *
 * 实测：record_ohos 1.0.0 `RecorderWrapper.startRecording` 的
 * `result.error(this.TAG + " record", e.message, e.cause)`，Dart 侧看到的是
 * `PlatformException(RecorderWrapper record, Cannot read property __proto__ of undefined)`。
 */
export function detectUnsafeErrorDetail(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /result\s*\.\s*error\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    const args = callArgsAt(src, open);
    if (args == null) continue;
    const parts = splitTopLevelArgs(args);
    if (parts.length < 3) continue;
    const message = parts[1].trim();
    // 2nd 参是 method codec 的 message，必须是 String；把 catch 变量本身传进去
    // （record_ohos 的 `result.error(this.TAG + " record", e, "")`）同样解不出来。
    if (/^(?:e|err|error|ex|exception)$/i.test(message)) {
      out.push({
        kind: 'unsafe-error-message',
        message: message.slice(0, 60),
        line: src.slice(0, m.index).split('\n').length,
      });
    }
    const detail = parts[2].trim();
    if (detail === '' || /^(null|undefined|''|""|``)$/.test(detail)) continue;
    if (/^(['"`]).*\1$/s.test(detail)) continue;
    if (/^[A-Za-z_$][\w$]*\s*\.\s*toString\s*\(\s*\)$/.test(detail)) continue;
    if (/^String\s*\(/.test(detail)) continue;
    out.push({
      kind: 'unsafe-error-detail',
      detail: detail.slice(0, 60),
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * 可空字段上的非空断言直接喂给 `result.success(...)`（P-119）。
 *
 * 实测：record_ohos 1.0.0 未 start 时 `isRecording()` 走
 * `result.success(this.recorder!.isRecording)`，方法体里没有 try、也没有 null 守卫，
 * ArkTS 抛出的 `Cannot read property isRecording of null` 被 codec 包成
 * `PlatformException(error, ...)`，Dart 侧拿不到可读状态。
 *
 * 只收 `result.success(this.<field>!.…)` 这一个形状：包在 try 里的解引用
 * 至少有 result.error 兜底（虽然 detail 可能是错的，由 P-118 管），
 * 而 flutter_sound_ohos 1.0.0 那种"先判 null 再解引用"的写法是正确对照，必须不告警。
 */
export function detectNullAssertDeref(text) {
  const src = stripComments(String(text ?? ''));
  const fields = new Set();
  for (const m of src.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*[^;=()]*\|\s*(?:null|undefined)\s*=\s*(?:null|undefined)/g)) {
    fields.add(m[1]);
  }
  if (fields.size === 0) return [];
  const out = [];
  const re = /result\s*\.\s*success\s*\(\s*this\.([A-Za-z_$][\w$]*)!\s*\./g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const field = m[1];
    if (!fields.has(field)) continue;
    // 回看同一方法附近是否有 null 守卫；守卫形式覆盖 `=== null` / `!= null` / `if (!this.x)`。
    const before = src.slice(Math.max(0, m.index - 500), m.index);
    const guardRe = new RegExp(
      `this\\.${field}\\s*(?:===|==|!==|!=)\\s*(?:null|undefined)`
      + `|(?:null|undefined)\\s*(?:===|==|!==|!=)\\s*this\\.${field}`
      + `|if\\s*\\(\\s*!?\\s*this\\.${field}\\s*\\)`,
    );
    if (guardRe.test(before)) continue;
    out.push({
      kind: 'null-assert-deref',
      field,
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * 适配包的 Dart 层把公开 Settings 参数收窄成自己的私有子类（P-122）。
 *
 * 实测：geolocator_ohos 0.0.3 `getCurrentPosition` 里
 * `assert(locationSettings == null || locationSettings is CurrentLocationSettingsOhos)`，
 * 而主包 geolocator 12.0.0 的 `Geolocator.getCurrentPosition()` 在非 Android 平台
 * 构造的是基类 `LocationSettings`（lib/geolocator.dart:116），于是应用层默认 API
 * 必然在这条 assert 上抛 `_AssertionError`（真机日志见 P-122）。
 *
 * 判据形状（两条同时成立才报，避免误伤无关断言）：
 *   ① 适配包自己声明了 `class X extends <Base>`；
 *   ② assert 里出现 `<参数> is X`，且 <Base> 是 platform interface 里的公开类。
 *
 * 只做 warning：直接调 `GeolocatorPlatform.instance.getCurrentPosition(
 * locationSettings: CurrentLocationSettingsOhos(...))` 确实能用，
 * 坏的是"主包默认入口不可用"这层兼容性，不是功能全废。
 */
export function detectStrictSettingsSubtypeAssert(adapterDart = '', ifaceDart = '') {
  const src = stripComments(String(adapterDart ?? ''));
  const out = [];
  if (src.trim() === '') return out;
  const ownClasses = new Map();
  for (const m of src.matchAll(/class\s+([A-Za-z_$][\w$]*)\s+extends\s+([A-Za-z_$][\w$]*)/g)) {
    ownClasses.set(m[1], m[2]);
  }
  if (ownClasses.size === 0) return out;
  const ifaceSrc = stripComments(String(ifaceDart ?? ''));
  for (const m of src.matchAll(/assert\s*\(/g)) {
    const args = callArgsAt(src, m.index + m[0].length - 1);
    if (args == null) continue;
    const hit = /\b([A-Za-z_$][\w$]*)\s+is\s+([A-Za-z_$][\w$]*)/.exec(args);
    if (!hit) continue;
    const settings = hit[2];
    const base = ownClasses.get(settings);
    if (!base) continue;
    // 基类必须真的是 platform interface 的公开类型；否则这条 assert 与"应用层入口"无关。
    if (ifaceSrc && !new RegExp('\\bclass\\s+' + base + '\\b').test(ifaceSrc)) continue;
    out.push({
      kind: 'strict-settings-subtype-assert',
      settings,
      base,
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * `startAbility()` 返回 Promise：同步 try/catch 抓不到隐式 Want 匹配失败（P-123）。
 *
 * 实测：open_file_ohos 1.0.0
 *   try { this.ability?.context.startAbility(want); }
 *   catch (e) { ... }
 *   this.onResult(ResultType.done, "done");
 * 真机上 `image/*` 的隐式 Want 在 AMS 里匹配失败
 * （`implicit_start_processor.cpp935 get targetAppInfo failed`），插件照样回 done。
 * 改为 `.then()/.catch()` 后错误码才回到 Dart —— 但匹配失败是 AMS 异步判定的，
 * 所以仍要配合 P-124 的 wildcard 检查。
 *
 * 只报"返回 Promise 却当同步调用"这一个形状：
 *   - `await x.startAbility(...)` 已观察结果
 *   - `startAbility(want, callback)` 回调重载已观察结果
 *   - `x.startAbility(want).then(...)|.catch(...)` 已观察结果
 */
export function detectUnobservedStartAbilityPromise(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  // 只认 Context / Ability / abilityManager 上的系统 API：插件内部同名私有方法
  // （open_file_ohos 自己的 `this.startAbility()`）不是 Promise，不能报。
  const re = /\b([A-Za-z_$][\w$]*)\s*\??\.\s*startAbility\s*\(/g;
  const contextLike = /^(?:context|ability|abilityContext|uiAbilityContext|ctx|uiContext|serviceExtensionContext|abilityManager)$/i;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (!contextLike.test(m[1])) continue;
    const open = m.index + m[0].length - 1;
    const args = callArgsAt(src, open);
    if (args == null) continue;
    if (splitTopLevelArgs(args).length > 1) continue;
    const before = src.slice(Math.max(0, m.index - 200), m.index);
    if (/\bawait\s+[^;{}]*$/.test(before)) continue;
    const after = src.slice(open + args.length + 2, open + args.length + 40);
    if (/^\s*\.\s*(?:then|catch|finally)\b/.test(after)) continue;
    const tail = src.slice(m.index, m.index + 600);
    out.push({
      kind: 'unobserved-start-ability',
      reportsResultSoon: /(?:result\s*\.\s*success|onResult\s*\(|result\s*\.\s*error)/.test(tail),
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * `if (e.code = CAN_NOT_MATCH_ANY_COMPONENT)`：赋值当比较（P-123 同一个适配包）。
 *
 * 赋值表达式恒为真，分支永远走"noAppToOpen"；ArkTS 不报错，编译期零信号。
 * 只报裸赋值条件：`if ((x = f()) != null)` 这种"赋值 + 比较"是有意写法，跳过；
 * `if (s === "a=b")` 这种字符串里的等号也跳过。
 */
export function detectAssignmentInCondition(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /\b(?:if|while)\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    const cond = callArgsAt(src, open);
    if (cond == null) continue;
    const bare = cond.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
    if (/(?:===|!==|==|!=|<=|>=)/.test(bare)) continue;
    if (!/(?:^|[^=!<>+\-*/%&|^])=(?!=|>)/.test(bare)) continue;
    out.push({
      kind: 'assignment-in-condition',
      condition: cond.trim().slice(0, 80),
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * Want 的 `type` 传通配 MIME（`image/` + 星号、`星号/星号`）：BMS 隐式匹配直接拒绝（P-124）。
 *
 * 实测：`default_app_mgr.cpp:IsSpecificMimeType:997 specific mimeType not allow contains *`，
 * 随后 `implicit_start_processor.cpp935 get targetAppInfo failed`；startAbility 的 Promise
 * 仍 resolve，插件回 done，用户只看到"选择打开方式"对话框。
 *
 * 只认出现在 `type:` / `typeString =` 之后，或作为返回值（getFileType 的兜底）
 * 的通配 MIME 字面量，避免把普通文本里的 `a/*b` 当证据。
 */
export function detectWildcardMimeWant(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  for (const m of src.matchAll(/(['"`])((?:[A-Za-z0-9.+-]+\/\*)|(?:\*\/\*))\1/g)) {
    const before = src.slice(Math.max(0, m.index - 60), m.index);
    if (!/(?:\btype\s*[:=]|\breturn\s*$|\bt?[Tt]ypeString\s*=)/.test(before)) continue;
    out.push({
      kind: 'wildcard-mime-want',
      value: m[2],
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * `catch (e)` 把抛出的值当成 BusinessError 直接用 `e.code` / `e.message`（P-125）。
 *
 * 实测：flutter_image_compress_ohos 0.0.3+1 的 `tryAgain`，`createPixelMap` 对损坏图像
 * **以裸字符串拒绝**（`ctor=String`），不是 BusinessError：
 *   ```
 *   catch (e) { ... result.error(`${e.code}`, call.method, `${e.message}`); }
 *   ```
 * 于是 `e.code`/`e.message` 都是 undefined，Dart 侧拿到
 * `CompressError(code="undefined")`，原始 `62980111 / Bad source...` 全丢。
 * 加了 `typeof e === 'string' ? e : e.message` 归一化 + 按阶段归类后，
 * 同一份 HAP 的错误码变成 `decode_failed` 且保留原文。
 *
 * 只报"catch 变量属性直接喂进 result.error，且没有 string/instanceof 归一化"：
 *   - `typeof e === 'string'`、`e instanceof Error`、`String(e)`、`e?.message`
 *     任一出现都视为已处理，不报；
 *   - 仅日志里读 `e.message`（不涉及 result.error）不报。
 */
export function detectBusinessErrorAssumption(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /catch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    const body = sliceBalancedBody(src, m.index + m[0].length);
    if (!body) continue;
    if (!/result\s*\.\s*error\s*\(/.test(body)) continue;
    const accesses = [];
    const propRe = new RegExp('(?<![.\\w$])' + name + '\\s*\\.\\s*(code|message|name)\\b', 'g');
    let pm;
    while ((pm = propRe.exec(body)) !== null) accesses.push(pm[1]);
    if (accesses.length === 0) continue;
    const normalized = new RegExp(
      "typeof\\s+" + name + "\\s*===?\\s*['\"]string['\"]"
      + '|' + name + '\\s+instanceof\\s+Error'
      + '|String\\s*\\(\\s*' + name + '\\s*\\)'
      + '|' + name + '\\s*\\?\\s*\\.',
    ).test(body);
    if (normalized) continue;
    out.push({
      kind: 'business-error-assumption',
      variable: name,
      accesses: Array.from(new Set(accesses)),
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * `result.error(code, call.method, <真实 message>)`：把方法名塞进 message 槽，
 * 真实错误塞进 details 槽（P-126）。
 *
 * Dart 侧 `CompressError(e.message ?? e.code, code: e.code)` 只读 `PlatformException.message`
 * （即 MethodChannel 的 message 槽），完全忽略 details。于是用户永远只看到
 * `compressWithFile`，看不到 `Bad source...`。改成
 * `result.error(code, message, call.method)` 后 Dart 才拿到真实原因。
 *
 * 只报 message 槽恰好是方法名（`call.method` / `methodCall.method` / 裸 `method`），
 * 且 details 槽非空——这正是"参数错位"的独有形状。
 */
export function detectErrorSlotSwap(text) {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /result\s*\.\s*error\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    const args = callArgsAt(src, open);
    if (args == null) continue;
    const parts = splitTopLevelArgs(args);
    if (parts.length < 3) continue;
    const messageSlot = parts[1].trim();
    const detailSlot = parts[2].trim();
    if (!/^(?:[A-Za-z_$][\w$]*\.)?method$/.test(messageSlot) && !/\.method$/.test(messageSlot)) continue;
    if (detailSlot === '' || /^(null|undefined|''|""|``)$/.test(detailSlot)) continue;
    out.push({
      kind: 'error-slot-swap',
      messageSlot: messageSlot.slice(0, 60),
      detailSlot: detailSlot.slice(0, 60),
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * 单维 `PixelMapParams` 直传取帧：`{ width: maxw, height: maxh }` 里一维为 0 时，
 * OHOS `fetchFrameByTime` 把**两个维度一起忽略**，返回原始分辨率（P-127）。
 *
 * 实测：video_thumbnail_ohos 1.0.0 原样，`maxw=480,maxh=0` 与 `maxw=0,maxh=270`
 * 都产出 1920x1080，只有两维都 > 0（640x360）才生效。修法是先取一帧读
 * `getImageInfo()`，按宽高比补出另一维再取第二次。
 *
 * 只认「对象字面量两个槽位都是裸标识符」且同文件**没有**尺寸探测/比例计算痕迹
 * （`getImageInfo(`、`Math.round|max|min|ceil|floor(`）的形状；显式常量不报。
 * 已知误报面：标识符在别处已被 clamp 成非零 —— 所以只当 warning，不改 verdict。
 */
export function detectSingleAxisPixelMapOverride(text) {
  const src = stripComments(String(text ?? ''));
  if (/getImageInfo\s*\(/.test(src)) return [];
  if (/Math\s*\.\s*(?:round|max|min|ceil|floor)\s*\(/.test(src)) return [];
  const out = [];
  const re = /(?:media\s*\.\s*)?PixelMapParams\s*=\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const body = m[1];
    const w = body.match(/\bwidth\s*:\s*([A-Za-z_$][\w$]*)\s*(?:,|\})/);
    const h = body.match(/\bheight\s*:\s*([A-Za-z_$][\w$]*)\s*(?:,|\}|$)/);
    if (!w || !h) continue;
    const tail = src.slice(m.index, m.index + 500);
    if (!/fetchFrameByTime\s*\(/.test(tail)) continue;
    out.push({
      kind: 'single-axis-pixelmap-override',
      width: w[1],
      height: h[1],
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * `AV_IMAGE_QUERY_*_SYNC` 取帧在关键帧边界回退（P-128）。
 *
 * 实测：video_thumbnail_ohos，butterfly.mp4 关键帧 [0, 3.003, 6.006]s。
 * `NEXT_SYNC` 请求 6000ms 返回 3.003s 帧；`CLOSEST_SYNC` 请求 3000ms 返回 0s 帧。
 * 缩略图这类"用户点哪一帧就要哪一帧"的场景应改用 `AV_IMAGE_QUERY_CLOSEST`。
 *
 * 只提示，不改 verdict：直播流/只解码关键帧的场景用 SYNC 是合理取舍。
 */
export function detectSyncQueryOptionFragile(text = '') {
  const src = stripComments(String(text ?? ''));
  const out = [];
  for (const m of src.matchAll(/AV_IMAGE_QUERY_((?:NEXT|PREVIOUS|CLOSEST)_SYNC)\b/g)) {
    out.push({
      kind: 'sync-query-option-fragile',
      option: `AV_IMAGE_QUERY_${m[1]}`,
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * `result.error("", <message>, ...)`：错误码传空串（P-129）。
 *
 * 实测：video_thumbnail_ohos 1.0.0 原样 `result.error("", exc, "")`，Dart 侧
 * `PlatformException(code="", message="...")` —— 缺失文件 / 损坏文件 / 非法输出目录
 * 全都只差在 message，业务无法按 code 分支；改成
 * `result.error("file_open_failed", message, null)` 后一次就能区分。
 */
export function detectEmptyErrorCode(text = '') {
  const src = stripComments(String(text ?? ''));
  const out = [];
  const re = /result\s*\.\s*error\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    const args = callArgsAt(src, open);
    if (args == null) continue;
    const parts = splitTopLevelArgs(args);
    if (!parts.length) continue;
    if (!/^(?:''|""|``)$/.test(parts[0].trim())) continue;
    out.push({
      kind: 'empty-error-code',
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * 启动失败走 `startPlayerCompleted(false)` / `startRecorderCompleted(false)` 回调（P-131）。
 *
 * 实测：flutter_sound_ohos 1.0.0 播放损坏 WAV 时，AVPlayer 状态机先失败，
 * 适配包回调 `startPlayerCompleted(false, 0)`；Dart 侧 `_startPlayerCompleter`
 * 立刻 `completeError('startPlayer() failed')`（裸 String），随后方法结果的
 * `result.error(ERR_UNKNOWN, ...)` 再也送不到调用方。业务拿不到 code，也无法分支。
 * 修法：后端 await 真正 playing/error，失败由方法结果 `result.error(code, message, detail)`
 * 携带原始原因；预启动失败不要再走无 code 的完成回调。
 *
 * 只提示，不改 verdict：回调里能否补 code 取决于主包 platform interface。
 */
export function detectStartFailureCallbackChannel(text = '') {
  const src = stripComments(String(text ?? ''));
  const out = [];
  for (const m of src.matchAll(/\b(startPlayerCompleted|startRecorderCompleted)\s*\(\s*false\b/g)) {
    out.push({
      kind: 'start-failure-callback-channel',
      method: m[1],
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/**
 * 运行期安全提示合集：都不改 verdict —— 它们描述"能跑通但会骗人"的适配包。
 * 编译期和接口面都看不出这类问题，只有真机 + 原始日志能发现（P-117~P-119、P-123/P-124）。
 */
export function detectRuntimeSafetyIssues(etsText = '') {
  return [
    ...detectHardcodedCapabilityReply(etsText),
    ...detectUnsafeErrorDetail(etsText),
    ...detectNullAssertDeref(etsText),
    ...detectUnobservedStartAbilityPromise(etsText),
    ...detectAssignmentInCondition(etsText),
    ...detectWildcardMimeWant(etsText),
    ...detectBusinessErrorAssumption(etsText),
    ...detectErrorSlotSwap(etsText),
    ...detectSingleAxisPixelMapOverride(etsText),
    ...detectSyncQueryOptionFragile(etsText),
    ...detectEmptyErrorCode(etsText),
    ...detectStartFailureCallbackChannel(etsText),
  ];
}

/**
 * "长得像适配包、实际是独立插件"：permission_handler_ohos 0.0.8 的真实形状（P-112）。
 *
 * 三个结构信号同时成立才提示：
 *   1. 主包的 platform interface 类没被适配包 Dart 代码引用（missingInterfaces 非空）
 *   2. 适配包 pubspec 没有 `flutter.plugin.implements: <主包>`
 *   3. 适配包自己实现了一组方法（methods 非空）
 *
 * 这时主包仍走自己的 MethodChannel → 真机 MissingPluginException；
 * 业务必须改用适配包自己的 Dart API，或补 setXxxPlatform.instance 的桥接层。
 * 只作 warning：老版本联邦插件可能不写 implements，靠 dartPluginClass 注册。
 */
export function detectStandaloneAdapterShape({
  missingInterfaces = [], adapterImplements = false, adapterHandledMethods = [],
} = {}) {
  if (!missingInterfaces.length || adapterImplements || !adapterHandledMethods.length) return [];
  return [{
    kind: 'standalone-adapter',
    missingInterfaces: [...missingInterfaces],
    methods: [...adapterHandledMethods],
  }];
}

/**
 * 适配包 Dart 侧与 ArkTS 侧的 MethodChannel 集合完全不相交。
 *
 * flutter_timezone_ohos 1.0.0 的真实翻车：只把 ArkTS 的 `new MethodChannel(...)`
 * 改成主包通道、忘了改 Dart 侧的 `MethodChannel('...')`，结果主包 API 通了、
 * 适配包自己的 Dart API 全 MissingPluginException（lab12 真机 3/7）。
 * 这类"半改"在合并后的 adapterChannels 里看不出来（两边名字都在集合里），
 * 只有按来源拆开比对才露馅。
 *
 * 单侧为空时沉默：那是没扫到，不是对不上。
 */
export function detectAdapterChannelSplit({ dartChannels = [], etsChannels = [] } = {}) {
  if (!dartChannels.length || !etsChannels.length) return [];
  if (dartChannels.some((c) => etsChannels.includes(c))) return [];
  return [{
    kind: 'adapter-channel-split',
    dartChannels: [...dartChannels],
    etsChannels: [...etsChannels],
  }];
}

/**
 * 对一对（主包 / 适配包）给结论。
 *
 * verdict：
 *   interface-complete  所有平台抽象类都被适配包引用（最强证据）
 *   channel-compatible  没有平台抽象类，但 channel 名对得上（battery_plus 那条路）
 *   method-hang         缺方法且 ArkTS 无 notImplemented() 兜底：Dart future 永久挂起（P-101）
 *   surface-gap         有抽象类没被引用 / channel 一个都对不上但主包确有 channel
 *   dart-platform-guard 主包 Dart 层平台白名单没有 ohos 分支，通道永远不可达（P-94）
 *   desktop-dependency-leak 适配包 Dart 入口无条件下沉到桌面实现，带进 win32（P-99）
 *   plugin-context-misuse 插件把 this 当 Context / abilityPluginBinding 从未挂上（P-103）
 *   system-api-required  适配包导入只有系统应用能调的 kit（systemShare），第三方应用运行期被 202 拒绝（P-110）
 *   method-reply-gap     MethodChannel case 收下 result 却不回包，或 fallthrough 造成二次回复（P-183/P-184）
 *   unknown             两边都没有可判证据 —— 不许当成通过
 */
export function auditAdapterSurface({
  mainChannels = [], adapterChannels = [], ifaceClasses = [], adapterSource = '',
  pigeonMismatches = [], dartPlatformGuards = [], methodDrift = [],
  adapterImplements = false, missingMethodHangs = false, desktopLeaks = [],
  contextIssues = [], systemApiIssues = [], capabilityWarnings = [],
  adapterHandledMethods = [], runtimeSafetyWarnings = [], channelSplitWarnings = [],
  replyHygiene = null,
} = {}) {
  const src = stripComments(adapterSource);
  const referenced = (cls) => new RegExp(`\\b${cls}\\b`).test(src);
  const missing = ifaceClasses.filter((c) => !referenced(c));
  const shared = mainChannels.filter((c) => adapterChannels.includes(c));
  const standaloneAdvisories = detectStandaloneAdapterShape({
    missingInterfaces: missing, adapterImplements, adapterHandledMethods,
  });
  const replyIssues = Array.isArray(replyHygiene?.issues) ? replyHygiene.issues : [];
  const blockingReplyIssues = replyIssues.filter((i) => i.severity === 'error');
  const replyWarnings = replyIssues.filter((i) => i.severity !== 'error');

  const blockingContextIssues = contextIssues.filter((i) => i.severity !== 'advisory');
  let verdict = 'unknown';
  let confidence = 'none';
  if (desktopLeaks.length > 0) {
    // 适配包声明的是 ohos，Dart 入口却把桌面实现编进来：编译期就会炸（P-99）。
    verdict = 'desktop-dependency-leak'; confidence = 'high';
  } else if (blockingContextIssues.length > 0) {
    // 插件拿插件实例当 Context / binding 从未挂上：对应方法必然抛错或空操作（P-103）。
    verdict = 'plugin-context-misuse'; confidence = 'high';
  } else if (systemApiIssues.length > 0) {
    // 适配包用了只有系统应用能调的 kit：第三方签名下运行期被拒（202），编译期零信号（P-110）。
    verdict = 'system-api-required'; confidence = 'high';
  } else if (blockingReplyIssues.length > 0) {
    // 有通道、有实现，但某条 case 永不回包或掉进下一个 case：Dart Future 挂死/二次回复。
    verdict = 'method-reply-gap'; confidence = 'high';
  } else if (pigeonMismatches.length > 0) {
    // 通道名可以完全一致、codec 却换代：这种只有真机才会炸（P-85）。
    verdict = 'codec-type-mismatch'; confidence = 'high';
  } else if (dartPlatformGuards.length > 0) {
    // 主包 Dart 层按平台白名单分派，没有 ohos 分支：通道通了也会先抛 UnsupportedError（P-94）。
    verdict = 'dart-platform-guard'; confidence = 'high';
  } else if (methodDrift.length > 0 && adapterImplements) {
    // 联合插件（implements: 主包）必须跟住主包 Dart API：方法名换代就是
    // MissingPluginException（gal 3.x ↔ gal_ohos 1.0.0，P-100）。
    verdict = 'channel-method-drift'; confidence = 'high';
  } else if (methodDrift.length > 0 && missingMethodHangs) {
    // 缺方法 + ArkTS 没有 notImplemented() 兜底：不是"缺个功能"，是必然挂死
    // （P-101，screen_capture_event_ohos 的 request_permission）。
    verdict = 'method-hang'; confidence = 'high';
  } else if (methodDrift.length > 0) {
    // 非联合的整包移植自带 Dart API，少一个方法只是覆盖缺口
    // （screen_capture_event 的 request_permission 是 Android 专用 API）；
    // 是否致命由设备探针决定，这里给中等置信度的 warning，不直接判死。
    verdict = 'method-gap'; confidence = 'medium';
  } else if (ifaceClasses.length > 0 && missing.length === 0) {
    verdict = 'interface-complete'; confidence = 'high';
  } else if (shared.length > 0) {
    // battery_plus_ohos 的真实形状：Dart 侧不继承接口，但 ArkTS 注册了平台接口
    // 默认 MethodChannel 用的同一个 channel。通道对得上就是可工作的次强证据。
    verdict = 'channel-compatible'; confidence = 'medium';
  } else if (ifaceClasses.length > 0) {
    verdict = 'surface-gap'; confidence = 'high';
  } else if (mainChannels.length > 0) {
    // 主包确实有 channel，但适配包一个都没对上：这比 unknown 更糟，要报矛盾。
    verdict = 'surface-gap'; confidence = 'medium';
  }

  return {
    verdict,
    confidence,
    mainChannels,
    adapterChannels,
    sharedChannels: shared,
    interfaceClasses: ifaceClasses,
    missingInterfaces: missing,
    pigeonMismatches,
    missingMethods: methodDrift,
    contextIssues,
    systemApiIssues,
    capabilityWarnings,
    standaloneAdvisories,
    channelSplitWarnings,
    replyHygiene: replyHygiene ?? undefined,
    replyHygieneIssues: replyIssues.length,
    blockingReplyIssues: blockingReplyIssues.length,
    replyWarnings: replyWarnings.length,
    runtimeSafetyWarnings: [
      ...runtimeSafetyWarnings,
      ...contextIssues.filter((i) => i.severity === 'advisory'),
    ],
  };
}

// ─────────────────────────────────────────────────────────────
// 工程级：读 project-graph.json，逐个 T0 主包审适配包
// ─────────────────────────────────────────────────────────────

async function collectDartFiles(dir) {
  const files = await walk(dir, { filter: (f) => f.endsWith('.dart') });
  const parts = [];
  for (const f of files) parts.push({ path: f, text: await readText(f) ?? '' });
  return parts;
}

async function collectDartText(dir) {
  return (await collectDartFiles(dir)).map((f) => f.text).join('\n');
}

/**
 * legacy 目录是历史 API 的兜底实现，主包现代入口不一定经过它。
 * webview_flutter 4.14.1 的 `lib/src/legacy/webview.dart` 里有
 * `default:` → `throw UnsupportedError`，但现代 WebViewController 在 ohos 上真机可用。
 * 把它算成主线守卫会让正确适配包永远判 dart-platform-guard（P-114）。
 */
export function isLegacyDartPath(filePath) {
  return String(filePath).split(/[\\/]+/).includes('legacy');
}

/** 只在非 legacy 文件上找平台白名单；返回项带来源文件，便于复核。 */
export function detectDartPlatformGuardInFiles(files = []) {
  const hits = [];
  for (const f of files) {
    if (isLegacyDartPath(f.path)) continue;
    for (const h of detectDartPlatformGuard(f.text)) hits.push({ ...h, file: f.path });
  }
  return hits;
}

async function collectEtsText(dir) {
  const files = await walk(dir, { filter: (f) => f.endsWith('.ets') || f.endsWith('.ts') });
  const parts = [];
  for (const f of files) parts.push(await readText(f) ?? '');
  return parts.join('\n');
}

/**
 * 从 graph 里找出所有"主包 + 它的 ohos 适配包"配对。
 *
 * 适配包识别两条（任一）：
 *   · 包名 = `<主包>_ohos`
 *   · `pluginImplements === 主包名` 且 platforms 含 ohos
 * 主包必须自己**不含** ohos（含了就是整合式，不需要适配包）。
 */
export function pairMainWithAdapters(packages = []) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const ohosEntry = (p) => (p?.pluginPlatforms
    ? p.pluginPlatforms.ohos
    : undefined);
  // 联合插件（screen_brightness 2.1.11）也会在 pubspec 里写 `ohos: default_package`,
  // 这不是"主包含 ohos 实现"，而是"委托给 <name>_ohos"。只有真的带
  // pluginClass/package 的 ohos entry 才是整合式（自带 ArkTS，无适配包）。
  const isDelegating = (p) => {
    const e = ohosEntry(p);
    return Boolean(e && e.default_package && !e.pluginClass && !e.package);
  };
  const hasOhos = (p) => Boolean(ohosEntry(p));
  const integrated = (p) => hasOhos(p) && !isDelegating(p);
  const pairs = [];
  for (const main of packages) {
    if (!main?.name || integrated(main)) continue;
    const delegated = ohosEntry(main)?.default_package;
    const adapters = packages.filter((p) => p.name !== main.name
      && hasOhos(p)
      && (p.name === `${main.name}_ohos` || p.name === delegated || p.pluginImplements === main.name));
    for (const adapter of adapters) pairs.push({ main, adapter });
  }
  return pairs;
}

/** 主包的平台接口包名：<name>_platform_interface（battery_plus → battery_plus_platform_interface）。 */
export function interfacePackageName(mainName) {
  return `${mainName}_platform_interface`;
}

export async function auditProject({ projectDir, readTextFn = readText } = {}) {
  const graphPath = path.join(projectDir, '.flutter-ohos', 'project-graph.json');
  const read = await readJson(graphPath);
  const graph = read.value;
  if (!graph || !Array.isArray(graph.packages)) {
    return {
      ok: false,
      error: `读不到可解析的 project-graph.json: ${graphPath}`,
      evidence: { path: graphPath, readError: read.error },
    };
  }
  const byName = new Map(graph.packages.map((p) => [p.name, p]));
  const pairs = pairMainWithAdapters(graph.packages);
  const audits = [];

  for (const { main, adapter } of pairs) {
    const mainDartFiles = main.srcDir ? await collectDartFiles(path.join(main.srcDir, 'lib')) : [];
    const mainDart = mainDartFiles.map((f) => f.text).join('\n');
    const adapterDart = adapter.srcDir ? await collectDartText(path.join(adapter.srcDir, 'lib')) : '';
    const adapterEts = adapter.srcDir ? await collectEtsText(path.join(adapter.srcDir, 'ohos')) : '';

    const ifacePkg = byName.get(interfacePackageName(main.name));
    let ifaceClasses = [];
    let ifaceDart = '';
    let ifaceDartFiles = [];
    if (ifacePkg?.srcDir) {
      ifaceDartFiles = await collectDartFiles(path.join(ifacePkg.srcDir, 'lib'));
      ifaceDart = ifaceDartFiles.map((f) => f.text).join('\n');
      ifaceClasses = extractPlatformInterfaceClasses(ifaceDart);
    }

    // 默认 MethodChannel 往往住在 platform_interface 包里（battery_plus 就是），
    // 只看主包 lib 会漏掉唯一的通道证据。
    const mainChannels = [...new Set([
      ...extractDartChannels(mainDart),
      ...extractDartChannels(ifaceDart),
      ...extractBasicChannels(mainDart),
      ...extractBasicChannels(ifaceDart),
      ...extractPigeonChannels(mainDart),
      ...extractPigeonChannels(ifaceDart),
      ...extractEventChannels(mainDart),
      ...extractEventChannels(ifaceDart),
    ])];
    const adapterDartChannels = [...new Set([
      ...extractDartChannels(adapterDart),
      ...extractBasicChannels(adapterDart),
      ...extractPigeonChannels(adapterDart),
      ...extractEventChannels(adapterDart),
    ])];
    const adapterEtsChannels = [...new Set([
      ...extractEtsChannels(adapterEts),
      ...extractBasicChannels(adapterEts),
      ...extractPigeonChannels(adapterEts),
      ...extractEventChannels(adapterEts),
    ])];
    const adapterChannels = [...new Set([...adapterDartChannels, ...adapterEtsChannels])];
    const channelSplitWarnings = detectAdapterChannelSplit({
      dartChannels: adapterDartChannels, etsChannels: adapterEtsChannels,
    });

    const dartPigeonTypes = {
      ...extractDartPigeonTypes(mainDart),
      ...extractDartPigeonTypes(ifaceDart),
    };
    const etsPigeonTypes = extractEtsPigeonTypes(adapterEts);
    const pigeonMismatches = diffPigeonTypes(dartPigeonTypes, etsPigeonTypes);

    // Dart 层平台白名单：即使通道同名，主包在调用 channel 前就可能抛 UnsupportedError。
    const dartPlatformGuards = [
      ...detectDartPlatformGuardInFiles(mainDartFiles),
      ...detectDartPlatformGuardInFiles(ifaceDartFiles),
    ];

    // 方法名漂移：通道同名但主包大版本改了方法名（P-100）。
    const dartMethodCalls = [...new Set([
      ...extractDartInvokedMethods(mainDart),
      ...extractDartInvokedMethods(ifaceDart),
    ])].filter((m) => !isForeignPlatformMethod(m));
    const sharedChannels = mainChannels.filter((c) => adapterChannels.includes(c));
    const adapterEtsLiterals = collectEtsStringLiterals(adapterEts);
    const dartIncomingHandled = new Set([
      ...extractDartCaseLabels(mainDart),
      ...extractDartCaseLabels(ifaceDart),
    ]);
    const adapterLocalOverrides = new Set(extractDartLocalOverrides(adapterDart));
    const methodDrift = diffMethodSurface(
      dartMethodCalls.filter((m) => !adapterLocalOverrides.has(m)),
      adapterEts, adapterEtsLiterals, sharedChannels, dartIncomingHandled,
    );

    // ArkTS 完全没写 notImplemented() 兜底时，任何漏接的方法都会让 Dart 侧挂死，
    // 而不是抛 MissingPluginException —— 这比"覆盖缺口"严重一档（P-101）。
    const adapterPubspecText = adapter.srcDir
      ? (await readText(path.join(adapter.srcDir, 'pubspec.yaml'))) ?? ''
      : '';
    const desktopLeaks = detectDesktopImplementationLeak({
      adapterDartText: adapterDart, adapterPubspecText,
    });
    const contextIssues = detectPluginContextMisuse(adapterEts);
    const systemApiIssues = detectSystemOnlyApiUsage(adapterEts);
    const capabilityWarnings = detectCapabilityErrorSwallow(adapterEts);
    // 回包卫生：case 永不 reply / fallthrough 二次 reply / 回调链路丢 result（P-183/P-184）。
    const replyHygiene = detectReplyHygiene(adapterEts, { awaitedMethods: dartMethodCalls });
    // Dart 侧兼容性：适配包把公开 Settings 参数收窄成私有子类时，
    // 主包的默认入口（构造基类 Settings）会在 assert 上直接炸 —— 编译期无信号（P-122）。
    const runtimeSafetyWarnings = [
      ...detectRuntimeSafetyIssues(adapterEts),
      ...detectStrictSettingsSubtypeAssert(adapterDart, ifaceDart),
    ];
    const notImplementedFallback = hasNotImplementedFallback(adapterEts);
    const missingMethodHangs = methodDrift.length > 0
      && String(adapterEts).trim() !== ''
      && !notImplementedFallback;
    const adapterHandledMethods = extractEtsHandledMethods(adapterEts);

    const surface = auditAdapterSurface({
      mainChannels,
      adapterChannels,
      ifaceClasses,
      adapterSource: `${adapterDart}\n${adapterEts}`,
      pigeonMismatches,
      dartPlatformGuards,
      methodDrift,
      adapterImplements: Boolean(adapter.pluginImplements),
      missingMethodHangs,
      desktopLeaks,
      contextIssues,
      systemApiIssues,
      capabilityWarnings,
      adapterHandledMethods,
      runtimeSafetyWarnings,
      channelSplitWarnings,
      replyHygiene,
    });

    // 安装期冲突比运行期缺面更早发生：主包与适配包对同一个 interface 包的
    // 约束没有交集时，`pub get` 直接失败，重试多少次都没用。
    let dependency = null;
    if (ifacePkg) {
      const mainPubspec = main.srcDir ? await readText(path.join(main.srcDir, 'pubspec.yaml')) : null;
      const adapterPubspec = adapterPubspecText || null;
      const mainConstraint = dependencyConstraint(mainPubspec, ifacePkg.name);
      const adapterConstraint = dependencyConstraint(adapterPubspec, ifacePkg.name);
      if (mainConstraint || adapterConstraint) {
        const compatible = mainConstraint && adapterConstraint
          ? constraintsIntersect(mainConstraint, adapterConstraint)
          : null;
        dependency = { package: ifacePkg.name, mainConstraint, adapterConstraint, compatible };
      }
    }
    const installBlocked = dependency?.compatible === false;
    const verdict = installBlocked
      ? { ...surface, verdict: 'install-blocked', confidence: 'high' }
      : surface;

    audits.push({
      main: { package: main.name, version: main.version ?? null },
      adapter: { package: adapter.name, version: adapter.version ?? null },
      interfacePackage: ifacePkg ? { package: ifacePkg.name, discovered: ifaceClasses.length > 0 } : null,
      dependency,
      ...verdict,
      dartPlatformGuards: dartPlatformGuards.length ? dartPlatformGuards : undefined,
      missingMethods: methodDrift.length ? methodDrift : undefined,
      desktopLeaks: desktopLeaks.length ? desktopLeaks : undefined,
      contextIssues: contextIssues.length ? contextIssues : undefined,
      systemApiIssues: systemApiIssues.length ? systemApiIssues : undefined,
      capabilityWarnings: capabilityWarnings.length ? capabilityWarnings : undefined,
      replyHygiene: replyHygiene.issues.length ? replyHygiene : undefined,
      runtimeSafetyWarnings: runtimeSafetyWarnings.length ? runtimeSafetyWarnings : undefined,
      dartMethodCalls: dartMethodCalls.length ? dartMethodCalls : undefined,
      adapterLocalOverrides: adapterLocalOverrides.size ? [...adapterLocalOverrides] : undefined,
      adapterHandledMethods,
      pigeonTypes: Object.keys(dartPigeonTypes).length || Object.keys(etsPigeonTypes).length
        ? { main: dartPigeonTypes, adapter: etsPigeonTypes } : null,
      evidence: {
        mainDartScanned: Boolean(main.srcDir),
        adapterDartScanned: Boolean(adapter.srcDir),
        adapterOhosScanned: Boolean(adapter.srcDir),
        interfaceScanned: Boolean(ifacePkg?.srcDir),
      },
    });
  }

  return { ...summarizeAudits(audits), audits };
}

/**
 * 项目级汇总：任何一对没拿到可判证据（unknown）都不算通过。
 *
 * 为什么 unknown 必须让 ok=false：历史上 `ok` 只看 gaps/installBlocked，
 * 一对 `unknown`（两侧都没扫到 channel、也没有抽象类）会让整项显示绿色，
 * 而真机那头可能根本没桥接。无证据 ≠ 通过，这里按"未验证即失败"处理。
 */
export function summarizeAudits(audits = []) {
  const gaps = audits.filter((a) => a.verdict === 'surface-gap');
  const unknown = audits.filter((a) => a.verdict === 'unknown');
  const installBlocked = audits.filter((a) => a.verdict === 'install-blocked');
  const codecMismatch = audits.filter((a) => a.verdict === 'codec-type-mismatch');
  const dartGuard = audits.filter((a) => a.verdict === 'dart-platform-guard');
  const methodDrift = audits.filter((a) => a.verdict === 'channel-method-drift');
  const methodGap = audits.filter((a) => a.verdict === 'method-gap');
  const methodHang = audits.filter((a) => a.verdict === 'method-hang');
  const desktopLeak = audits.filter((a) => a.verdict === 'desktop-dependency-leak');
  const contextMisuse = audits.filter((a) => a.verdict === 'plugin-context-misuse');
  const systemApi = audits.filter((a) => a.verdict === 'system-api-required');
  const replyGap = audits.filter((a) => a.verdict === 'method-reply-gap');
  const capabilityWarnings = audits.reduce((sum, a) => sum + (a.capabilityWarnings?.length ?? 0), 0);
  const standaloneAdvisories = audits.reduce((sum, a) => sum + (a.standaloneAdvisories?.length ?? 0), 0);
  const runtimeSafetyWarnings = audits.reduce((sum, a) => sum + (a.runtimeSafetyWarnings?.length ?? 0), 0);
  const channelSplitWarnings = audits.reduce((sum, a) => sum + (a.channelSplitWarnings?.length ?? 0), 0);
  const replyHygieneIssues = audits.reduce((sum, a) => sum + (a.replyHygiene?.issues?.length ?? 0), 0);
  const blockingReplyIssues = audits.reduce(
    (sum, a) => sum + (a.replyHygiene?.issues ?? []).filter((i) => i.severity === 'error').length, 0,
  );
  const replyWarnings = replyHygieneIssues - blockingReplyIssues;
  return {
    ok: audits.length > 0
      && gaps.length === 0
      && unknown.length === 0
      && installBlocked.length === 0
      && codecMismatch.length === 0
      && dartGuard.length === 0
      && methodDrift.length === 0
      && methodHang.length === 0
      && desktopLeak.length === 0
      && contextMisuse.length === 0
      && systemApi.length === 0
      && replyGap.length === 0
      && blockingReplyIssues === 0
      && channelSplitWarnings === 0,
    codecMismatches: codecMismatch.length,
    pairs: audits.length,
    gaps: gaps.length,
    unknown: unknown.length,
    installBlocked: installBlocked.length,
    dartPlatformGuards: dartGuard.length,
    methodDrifts: methodDrift.length,
    methodGaps: methodGap.length,
    methodHangs: methodHang.length,
    desktopLeaks: desktopLeak.length,
    contextMisuse: contextMisuse.length,
    systemApiRequired: systemApi.length,
    methodReplyGaps: replyGap.length,
    capabilityWarnings,
    standaloneAdvisories,
    runtimeSafetyWarnings,
    channelSplitWarnings,
    replyHygieneIssues,
    blockingReplyIssues,
    replyWarnings,
  };
}

// ─────────────────────────────────────────────────────────────
// 自检（含负向）
// ─────────────────────────────────────────────────────────────

export function selfTestCases() {
  const cases = [];
  const push = (id, name, got, want) => {
    const pass = JSON.stringify(got) === JSON.stringify(want);
    cases.push({ id, name, pass, got, want });
  };

  // A1 正例：两种 Dart 写法都要抓得到
  push('A1', 'Dart channel 提取兼顾单参/双参、单双引号',
    extractDartChannels(`
      final a = MethodChannel('dev.fluttercommunity.plus/battery');
      final b = MethodChannel(messenger, "dev.flutter.pigeon.PathProviderApi.getTemporaryPath");
      // final c = MethodChannel('commented/out');
    `),
    ['dev.fluttercommunity.plus/battery', 'dev.flutter.pigeon.PathProviderApi.getTemporaryPath']);

  // A2 正例：ArkTS 侧写法
  push('A2', 'ArkTS channel 提取支持 new MethodChannel(messenger, "x")',
    extractEtsChannels(`
      this.channel = new MethodChannel(binding.getBinaryMessenger(), "dev.fluttercommunity.plus/battery");
    `),
    ['dev.fluttercommunity.plus/battery']);

  // A3 正例：只认 extends PlatformInterface 的类
  push('A3', '平台抽象类只取 extends PlatformInterface 的',
    extractPlatformInterfaceClasses(`
      abstract class SharedPreferencesStorePlatform extends PlatformInterface {}
      abstract class SharedPreferencesAsyncPlatform extends PlatformInterface {}
      class Helper {}
    `),
    ['SharedPreferencesStorePlatform', 'SharedPreferencesAsyncPlatform']);

  // A4 正例：interface 全覆盖
  {
    const r = auditAdapterSurface({
      mainChannels: ['x/y'],
      adapterChannels: [],
      ifaceClasses: ['FooPlatform'],
      adapterSource: 'class FooOhos extends FooPlatform {}',
    });
    push('A4', '适配包引用全部抽象类 → interface-complete', [r.verdict, r.missingInterfaces], ['interface-complete', []]);
  }

  // A5 ★ 负向：漏实现 Async 面（真机 P-82 的形状）
  {
    const r = auditAdapterSurface({
      mainChannels: [],
      adapterChannels: [],
      ifaceClasses: ['SharedPreferencesStorePlatform', 'SharedPreferencesAsyncPlatform'],
      adapterSource: 'class SharedPreferencesOhos extends SharedPreferencesStorePlatform {}',
    });
    push('A5', '缺一个抽象类 → surface-gap 且点名缺的是谁',
      [r.verdict, r.missingInterfaces], ['surface-gap', ['SharedPreferencesAsyncPlatform']]);
  }

  // A6 ★ 负向：只在注释里出现不算实现
  {
    const r = auditAdapterSurface({
      mainChannels: [], adapterChannels: [],
      ifaceClasses: ['SharedPreferencesAsyncPlatform'],
      adapterSource: '// TODO: implement SharedPreferencesAsyncPlatform\nclass X {}',
    });
    push('A6', '类名只出现在注释里 → 仍判 surface-gap（负向）', r.verdict, 'surface-gap');
  }

  // A7 正例：channel 兼容（battery_plus_ohos 的真实形状）
  {
    const r = auditAdapterSurface({
      mainChannels: ['dev.fluttercommunity.plus/battery'],
      adapterChannels: ['dev.fluttercommunity.plus/battery'],
      ifaceClasses: [],
      adapterSource: '',
    });
    push('A7', '无抽象类但 channel 同名 → channel-compatible', [r.verdict, r.sharedChannels],
      ['channel-compatible', ['dev.fluttercommunity.plus/battery']]);
  }

  // A8 ★ 负向：主包有 channel、适配包一个都对不上 → 不许 unknown/通过
  {
    const r = auditAdapterSurface({
      mainChannels: ['dev.fluttercommunity.plus/device_info'],
      adapterChannels: ['something/else'],
      ifaceClasses: [], adapterSource: '',
    });
    push('A8', 'channel 对不上 → surface-gap（不是 unknown）', r.verdict, 'surface-gap');
  }

  // A9 ★ 负向：两边都没证据 → unknown，且 confidence=none
  {
    const r = auditAdapterSurface({ mainChannels: [], adapterChannels: [], ifaceClasses: [] });
    push('A9', '无任何证据 → unknown/confidence=none（负向：不得冒充通过）',
      [r.verdict, r.confidence], ['unknown', 'none']);
  }

  // A10 配对规则：主包自带 ohos 不再找适配包；`_ohos` 与 implements 两种识别都要生效
  {
    const pkgs = [
      { name: 'integrated', pluginPlatforms: { ohos: {} } },
      { name: 'integrated_ohos', pluginPlatforms: { ohos: {} } },
      { name: 'battery_plus', pluginPlatforms: { android: {} } },
      { name: 'battery_plus_ohos', pluginPlatforms: { ohos: {} } },
      { name: 'foo', pluginPlatforms: { android: {} } },
      { name: 'foo_impl', pluginPlatforms: { ohos: {} }, pluginImplements: 'foo' },
    ];
    const pairs = pairMainWithAdapters(pkgs).map((p) => `${p.main.name}<-${p.adapter.name}`);
    push('A10', '配对：整合式主包不配、_ohos 与 pluginImplements 两条路都认',
      pairs, ['battery_plus<-battery_plus_ohos', 'foo<-foo_impl']);
  }

  // A11 ★ 负向：device_info_plus 13.3.0 的真实形状 —— ^8.1.0 vs ^7.0.0 无交集
  push('A11', '接口包约束无交集 → constraintsIntersect=false（install-blocked 判据）',
    constraintsIntersect('^8.1.0', '^7.0.0'), false);

  // A12 正例：12.4.0 降级后 ^7.0.3 与 ^7.0.0 有交集
  push('A12', '接口包约束有交集 → constraintsIntersect=true',
    constraintsIntersect('^7.0.3', '^7.0.0'), true);

  // A13 ★ 负向：解析不了就返回 null，不许当兼容
  push('A13', '无法解析的约束 → null（负向：未知不得冒充兼容）',
    constraintsIntersect('git:whatever', '^7.0.0'), null);

  // A14 ★ 负向：通道名一致但 Pigeon 类型 id 差一代（P-85 的真机形状）
  {
    const dart = extractDartPigeonTypes(`
      if (value is ToggleMessage) {
        buffer.putUint8(129);
        writeValue(buffer, value.encode());
      } else if (value is IsEnabledMessage) {
        buffer.putUint8(130);
        writeValue(buffer, value.encode());
      }
    `);
    const ets = extractEtsPigeonTypes(`
      if (value instanceof IsEnabledMessage) {
        stream.writeInt8(this.getByte(128));
      } else if (value instanceof ToggleMessage) {
        stream.writeInt8(this.getByte(129));
      }
    `);
    const r = auditAdapterSurface({
      mainChannels: ['dev.flutter.pigeon.X.isEnabled'],
      adapterChannels: ['dev.flutter.pigeon.X.isEnabled'],
      ifaceClasses: [],
      adapterSource: '',
      pigeonMismatches: diffPigeonTypes(dart, ets),
    });
    push('A14', '通道同名但类型 id 漂移 → codec-type-mismatch（覆盖 channel-compatible）',
      [r.verdict, r.pigeonMismatches],
      ['codec-type-mismatch', [{ type: 'IsEnabledMessage', dart: 130, adapter: 128 }]]);
  }

  // A15 正例：int8 负值归一化后一致 → 不误报
  {
    const dart = extractDartPigeonTypes(`
      if (value is ToggleMessage) { buffer.putUint8(129); }
      if (value is IsEnabledMessage) { buffer.putUint8(130); }
    `);
    const ets = extractEtsPigeonTypes(`
      if (value instanceof ToggleMessage) { stream.writeInt8(129); }
      if (value instanceof IsEnabledMessage) { stream.writeInt8(-126); }
    `);
    push('A15', 'ArkTS int8 负值归一化（-126→130）后一致 → 无 mismatch',
      diffPigeonTypes(dart, ets), []);
  }

  // A16 正例：Pigeon 通道名经变量拼接时也要抓到（$suffix 截断为空串）
  push('A16', 'Pigeon 通道名用变量拼接时抓出基础名，并去重',
    extractPigeonChannels(`
      final a =
          'dev.flutter.pigeon.wakelock_plus_platform_interface.WakelockPlusApi.toggle$pigeonVar_messageChannelSuffix';
      final b =
          'dev.flutter.pigeon.wakelock_plus_platform_interface.WakelockPlusApi.isEnabled$pigeonVar_messageChannelSuffix';
      // 'dev.flutter.pigeon.commented.Out.shouldNotCount'
      final c = 'dev.flutter.pigeon.wakelock_plus_platform_interface.WakelockPlusApi.toggle';
    `),
    [
      'dev.flutter.pigeon.wakelock_plus_platform_interface.WakelockPlusApi.toggle',
      'dev.flutter.pigeon.wakelock_plus_platform_interface.WakelockPlusApi.isEnabled',
    ]);

  // A17 ★ 负向：一对 unknown 不得让项目级 ok 变绿（无证据 ≠ 通过）
  {
    const all = summarizeAudits([
      { verdict: 'channel-compatible' },
      { verdict: 'unknown' },
    ]);
    push('A17', '任一 unknown → 项目级 ok=false（负向：无证据不得冒充通过）',
      [all.ok, all.unknown, all.pairs], [false, 1, 2]);
  }

  // A18 正例：全绿的一组仍要 ok=true（防止 A17 把正常情况一起判死）
  {
    const all = summarizeAudits([
      { verdict: 'channel-compatible' },
      { verdict: 'interface-complete' },
    ]);
    push('A18', '无 gap/unknown/blocked/mismatch → ok=true',
      [all.ok, all.unknown], [true, 0]);
  }

  // A19 正例：通道名放在常量里（sensors_plus_ohos / app_links_ohos 的真实形状）
  push('A19', 'ArkTS 通道名走顶层常量 → 仍能解析出真实通道名',
    extractEtsChannels(`
      const MESSAGES_CHANNEL = "com.llfbandit.app_links/messages";
      const EVENTS_CHANNEL = "com.llfbandit.app_links/events";
      this.methodChannel = new MethodChannel(messenger, MESSAGES_CHANNEL);
      this.eventChannel = new EventChannel(messenger, EVENTS_CHANNEL);
    `),
    ['com.llfbandit.app_links/messages']);

  // A20 ★ 负向：常量名指向非字面量（函数调用/拼接）时不许编造通道名
  push('A20', '常量值不是字面量 → 不产出通道名（负向：不得编造）',
    extractEtsChannels(`
      const CHANNEL = someFactory();
      this.ch = new MethodChannel(messenger, CHANNEL);
    `),
    []);

  // A21 ★ 负向：open_filex 5.0.0 的真实形状（P-94）
  {
    const guard = detectDartPlatformGuard(`
      static Future<OpenResult> open(String filePath) async {
        if (!Platform.isIOS && !Platform.isAndroid) {
          int result = -1;
          if (Platform.isMacOS) {
            final process = await Process.start('open', [filePath]);
            result = await process.exitCode;
          } else if (Platform.isWindows) {
            final process = await Process.start('cmd', ['/c', 'start', '', filePath]);
            result = await process.exitCode;
          } else {
            throw UnsupportedError("Unsupported platform");
          }
        }
        final result = await _channel.invokeMethod('open_file', map);
      }
    `);
    const r = auditAdapterSurface({
      mainChannels: ['open_file'],
      adapterChannels: ['open_file'],
      ifaceClasses: [],
      adapterSource: '',
      dartPlatformGuards: guard,
    });
    push('A21', 'else 分支抛 UnsupportedError 且无 isOhos → dart-platform-guard（覆盖 channel-compatible）',
      [guard.length, r.verdict], [1, 'dart-platform-guard']);
  }

  // A22 ★ 负向：flutter_secure_storage 9.2.4 _selectOptions 的真实形状
  push('A22', '六平台 if/else-if 链末端 throw UnsupportedError → 命中',
    detectDartPlatformGuard(`
      Map<String, String> _selectOptions(...) {
        if (kIsWeb) {
          return webOptions?.params ?? this.webOptions.params;
        } else if (Platform.isLinux) {
          return lOptions?.params ?? this.lOptions.params;
        } else if (Platform.isIOS) {
          return iOptions?.params ?? this.iOptions.params;
        } else if (Platform.isAndroid) {
          return aOptions?.params ?? this.aOptions.params;
        } else if (Platform.isWindows) {
          return wOptions?.params ?? this.wOptions.params;
        } else if (Platform.isMacOS) {
          return mOptions?.params ?? this.mOptions.params;
        } else {
          throw UnsupportedError(UNSUPPORTED_PLATFORM);
        }
      }
    `).map((h) => h.text),
    ['throw UnsupportedError(UNSUPPORTED_PLATFORM);']);

  // A23 正例：补上 Platform.isOhos 分支后不得再报（修复后的形状）
  push('A23', '加 Platform.isOhos 分支 → 不再命中（防修复后误报）',
    detectDartPlatformGuard(`
      } else if (Platform.isOhos) {
        return oOptions?.params ?? this.oOptions.params;
      } else {
        throw UnsupportedError(UNSUPPORTED_PLATFORM);
      }
    `), []);

  // A24 ★ 负向：孤立 UnsupportedError 是参数校验，不是平台白名单
  push('A24', '无平台判断的 UnsupportedError → 不命中（防误报）',
    detectDartPlatformGuard(`
      void validate(String? name) {
        if (name == null) {
          throw UnsupportedError('name required');
        }
      }
    `), []);

  // A25 ★ 负向：else 分支抛错但前面没有平台判断 → 不命中
  push('A25', 'else 分支抛 UnsupportedError 但无平台判断 → 不命中',
    detectDartPlatformGuard(`
      void f(bool flag) {
        if (flag) {
          done();
        } else {
          throw UnsupportedError('unsupported mode');
        }
      }
    `), []);

  // A26 正例：switch(defaultTargetPlatform) 的 default 分支
  push('A26', 'switch(defaultTargetPlatform) 的 default: throw UnsupportedError → 命中',
    detectDartPlatformGuard(`
      switch (defaultTargetPlatform) {
        case TargetPlatform.android:
          return android();
        case TargetPlatform.iOS:
          return ios();
        default:
          throw UnsupportedError('unsupported platform');
      }
    `).map((h) => h.text),
    ["throw UnsupportedError('unsupported platform');"]);

  // A27 ★ 负向：注释里的 isOhos 不算已适配（stripComments 必须先于白名单判断）
  push('A27', 'isOhos 只出现在注释里 → 仍命中（负向：注释不算适配）',
    detectDartPlatformGuard(`
      // TODO: if (Platform.isOhos) return oOptions;
      Map<String, String> _select() {
        if (Platform.isAndroid) {
          return a;
        } else {
          throw UnsupportedError(UNSUPPORTED_PLATFORM);
        }
      }
    `).length, 1);

  // A28 正例：Dart 方法名提取（含 _invokeMethod<T> / invokeListMethod / 注释）
  push('A28', 'Dart 方法名提取兼顾 _invokeMethod<T>、invokeListMethod，忽略动态实参与注释',
    extractDartInvokedMethods(`
      await _channel.invokeMethod<void>('openSettings', {'type': 'settings'});
      await _invokeMethod<void>('putImage', {'path': p});
      final langs = await _methodChannel.invokeListMethod<String>('getLanguages');
      await _invokeMethod(method, args);
      // await _channel.invokeMethod('commentedOut', {});
    `),
    ['openSettings', 'putImage', 'getLanguages']);

  // A29 正例：ArkTS 方法标签提取（case / call.method === / method ==）
  push('A29', 'ArkTS 方法标签提取覆盖 switch case 与 call.method 比较',
    extractEtsHandledMethods(`
      switch (call.method) {
        case 'hasAccess':
        case "requestAccess":
          result.success(true); return;
      }
      if (call.method === 'open') { this.open(result); }
      if (method == "close") { this.close(result); }
      // case 'commentedOut':
    `),
    ['hasAccess', 'requestAccess', 'open', 'close']);

  // A30 ★ 负向：gal 3.0.1 + gal_ohos 1.0.0 的真机形状（P-100）
  {
    const dart = extractDartInvokedMethods(`
      class MethodChannelGal extends GalPlatform {
        final _methodChannel = const MethodChannel('gal');
        Future<T?> _invokeMethod<T>(String method, Map<String, Object?> args) async {
          return await _methodChannel.invokeMethod<T>(method, args);
        }
        Future<void> putImage(String path, {String? album}) async {
          await _invokeMethod<void>('putImage', {'path': path, 'album': album});
        }
        Future<bool> hasPermission({bool toAlbum = false}) async {
          return await _invokeMethod<bool>('hasPermission', {'toAlbum': toAlbum}) ?? false;
        }
        Future<bool> requestPermission({bool toAlbum = false}) async {
          return await _invokeMethod<bool>('requestPermission', {'toAlbum': toAlbum}) ?? false;
        }
      }
    `);
    const ets = `
      onMethodCall(call: MethodCall, result: MethodResult): void {
        switch (call.method) {
          case 'hasAccess':
          case 'requestAccess':
            result.success(true); return;
          case 'putImage':
            this.save(call, result); return;
          default:
            result.notImplemented();
        }
      }
    `;
    const drift = diffMethodSurface(dart, ets, collectEtsStringLiterals(ets), ['gal']);
    const r = auditAdapterSurface({
      mainChannels: ['gal'], adapterChannels: ['gal'],
      ifaceClasses: ['GalPlatform'],
      adapterSource: 'class MethodChannelGal extends GalPlatform {}',
      methodDrift: drift, adapterImplements: true,
    });
    push('A30', '通道同名、接口已实现但方法名换代 → channel-method-drift（覆盖 interface-complete）',
      [drift, r.verdict], [['hasPermission', 'requestPermission'], 'channel-method-drift']);
  }

  // A31 正例：gal 2.3.3 与原生同代方法名（hasAccess/requestAccess）→ 不报 drift
  {
    const dart = extractDartInvokedMethods(`
      await _invokeMethod<void>('putImage', {'path': p});
      await _invokeMethod<bool>('hasAccess', {'toAlbum': false});
      await _invokeMethod<bool>('requestAccess', {'toAlbum': false});
    `);
    const ets = "switch (call.method) { case 'hasAccess': case 'requestAccess': case 'putImage': return; }";
    const drift = diffMethodSurface(dart, ets, collectEtsStringLiterals(ets), ['gal']);
    const r = auditAdapterSurface({
      mainChannels: ['gal'], adapterChannels: ['gal'], ifaceClasses: ['GalPlatform'],
      adapterSource: 'class MethodChannelGal extends GalPlatform {}', methodDrift: drift,
    });
    push('A31', '同代方法名 → missingMethods=[] 且仍判 interface-complete',
      [drift, r.verdict], [[], 'interface-complete']);
  }

  // A32 ★ 负向：实参是变量（动态分派）时无法判定，不许编造 drift
  {
    const dart = extractDartInvokedMethods(`
      Future<T?> _invokeMethod<T>(String method, Map<String, dynamic> args) {
        return _channel.invokeMethod<T>(method, args);
      }
    `);
    push('A32', '动态方法名 → 提取为空且 drift=[]（负向：未知不得冒充缺失）',
      [dart, diffMethodSurface(dart, "case 'x': return;", new Set(['x']), ['c'])], [[], []]);
  }

  // A33 ★ 负向：方法名放在 map key 里（无 case 标签）不应误报
  {
    const dart = extractDartInvokedMethods(`
      await _invokeMethod<int>('check', {});
      await _invokeMethod<String>('getWifiIP', {});
    `);
    const ets = "const handlers: Record<string, Function> = { 'check': this.check, 'getWifiIP': this.getWifiIP };";
    push('A33', '方法名只在 map key 中出现 → 不误报 drift',
      diffMethodSurface(dart, ets, collectEtsStringLiterals(ets), ['net/connectivity']), []);
  }

  // A34 正例：file_picker_ohos 的 Platform.operatingSystem == "ohos" 写法也算 ohos 分支
  push('A34', 'operatingSystem == "ohos" 显式分支 → 不算平台白名单缺失',
    detectDartPlatformGuard(`
      factory FilePicker._setPlatform() {
        if (Platform.isAndroid || Platform.operatingSystem == "ohos") {
          return FilePickerIO();
        } else if (Platform.isWindows) {
          return filePickerWithFFI();
        } else {
          throw UnsupportedError('unsupported platform');
        }
      }
    `), []);

  // A35 ★ 负向：注释里的 operatingSystem == "ohos" 不算分支
  push('A35', 'operatingSystem == "ohos" 只在注释里 → 仍命中（负向：注释不算适配）',
    detectDartPlatformGuard(`
      // if (Platform.operatingSystem == "ohos") return ohosImpl();
      Widget build() {
        if (Platform.isAndroid) {
          return android();
        } else {
          throw UnsupportedError('unsupported platform');
        }
      }
    `).length, 1);

  // A36 ★ 负向：整包移植（无 implements）缺 Android 专用方法 → method-gap，不直接判死
  {
    const dart = extractDartInvokedMethods(`
      Future<void> storagePermission() => _channel.invokeMethod("request_permission");
      Future<void> watch() => _channel.invokeMethod("watch");
      Future<bool> isRecording() => _channel.invokeMethod("isRecording");
    `);
    const ets = "switch (call.method) { case 'watch': case 'isRecording': return; }";
    const drift = diffMethodSurface(dart, ets, collectEtsStringLiterals(ets), ['screencapture_method']);
    const r = auditAdapterSurface({
      mainChannels: ['screencapture_method'], adapterChannels: ['screencapture_method'],
      ifaceClasses: [], adapterSource: '', methodDrift: drift, adapterImplements: false,
    });
    push('A36', '非联合移植缺一个方法 → method-gap/medium（不覆盖 interface 判定，也不判死）',
      [drift, r.verdict, r.confidence], [['request_permission'], 'method-gap', 'medium']);
  }

  // A37 正例：主包 switch(call.method) 的入站回调名不算 drift（flutter_tts 真实形状）
  {
    const main = `
      _channel.setMethodCallHandler(platformCallHandler);
      Future<dynamic> platformCallHandler(MethodCall call) async {
        switch (call.method) {
          case "speak.onStart":
            startHandler!();
            break;
          case "speak.onPause":
            pauseHandler!();
            break;
        }
      }
      Future<dynamic> speak(String text) => _channel.invokeMethod('speak', text);
    `;
    const dart = extractDartInvokedMethods(main);
    const incoming = extractDartCaseLabels(main);
    const ets = "switch (call.method) { case 'speak': return; }";
    push('A37', 'switch(call.method) 的入站名（speak.onPause）不计入 drift',
      [dart, [...incoming], diffMethodSurface(dart, ets, collectEtsStringLiterals(ets), ['flutter_tts'], incoming)],
      [['speak'], ['speak.onStart', 'speak.onPause'], []]);
  }

  // A38 ★ 负向：缺方法 + ArkTS 没有 notImplemented() 兜底 → method-hang/high（P-101）
  {
    const dart = extractDartInvokedMethods(`
      Future<void> storagePermission() => _channel.invokeMethod("request_permission");
      Future<void> watch() => _channel.invokeMethod("watch");
      Future<bool> isRecording() => _channel.invokeMethod("isRecording");
    `);
    // 实测形状：screen_capture_event_ohos 1.0.0 的 onMethodCall 只有 case，
    // 没有 default，也没有任何 result.notImplemented()。
    const ets = `
      onMethodCall(call: MethodCall, result: MethodResult): void {
        switch (call.method) {
          case "watch": this.requestPermission(); break;
          case "isRecording": result.success(false); break;
        }
      }
    `;
    const drift = diffMethodSurface(dart, ets, collectEtsStringLiterals(ets), ['screencapture_method']);
    const hangs = drift.length > 0 && String(ets).trim() !== '' && !hasNotImplementedFallback(ets);
    const r = auditAdapterSurface({
      mainChannels: ['screencapture_method'], adapterChannels: ['screencapture_method'],
      ifaceClasses: [], adapterSource: ets, methodDrift: drift, missingMethodHangs: hangs,
    });
    push('A38', '缺方法且无 notImplemented 兜底 → method-hang/high（覆盖 method-gap）',
      [drift, r.verdict, r.confidence], [['request_permission'], 'method-hang', 'high']);
  }

  // A39 正例：同一缺口，但 ArkTS 有 default notImplemented() → 只算 method-gap
  {
    const dart = extractDartInvokedMethods(`
      Future<void> storagePermission() => _channel.invokeMethod("request_permission");
      Future<void> watch() => _channel.invokeMethod("watch");
    `);
    const ets = `
      onMethodCall(call: MethodCall, result: MethodResult): void {
        switch (call.method) {
          case "watch": this.requestPermission(); break;
          default: result.notImplemented();
        }
      }
    `;
    const drift = diffMethodSurface(dart, ets, collectEtsStringLiterals(ets), ['screencapture_method']);
    const hangs = drift.length > 0 && String(ets).trim() !== '' && !hasNotImplementedFallback(ets);
    const r = auditAdapterSurface({
      mainChannels: ['screencapture_method'], adapterChannels: ['screencapture_method'],
      ifaceClasses: [], adapterSource: ets, methodDrift: drift, missingMethodHangs: hangs,
    });
    push('A39', '有 notImplemented 兜底则只判 method-gap/medium（负向：不一律升 hang）',
      [hangs, r.verdict], [false, 'method-gap']);
  }

  // A40 ★ 负向：file_picker_ohos 1.0.1 的真实形状 → desktop-dependency-leak/high（P-99）
  {
    const dart = `
      import 'dart:io' show Platform;
      import 'package:file_picker_ohos/src/windows/file_picker_windows.dart'
          if (dart.library.io) 'package:file_picker_ohos/src/windows/file_picker_windows.dart';
      class FilePicker { factory FilePicker._setPlatform() => FilePickerIO(); }
    `;
    const pub = 'dependencies:\n  flutter:\n    sdk: flutter\n  win32: ^4.1.3\n  image_picker: ^1.0.4\n';
    const leaks = detectDesktopImplementationLeak({ adapterDartText: dart, adapterPubspecText: pub });
    const r = auditAdapterSurface({
      mainChannels: ['miguelruivo.flutter.plugins.filepicker'], adapterChannels: ['miguelruivo.flutter.plugins.filepicker'],
      adapterSource: dart, desktopLeaks: leaks,
    });
    push('A40', 'dart.library.io 指向 windows 实现 + win32 依赖 → desktop-dependency-leak',
      [leaks.map((l) => l.kind), r.verdict, r.confidence],
      [['conditional-import', 'dependency', 'dependency'], 'desktop-dependency-leak', 'high']);
  }

  // A41 正例：正常的 io/web 条件导入不应误报
  push('A41', '正常 io/web 条件导入 + 无桌面依赖 → 0 leak（负向：不误伤）',
    detectDesktopImplementationLeak({
      adapterDartText: "import 'src/file_picker_io.dart' if (dart.library.io) 'src/file_picker_io.dart' if (dart.library.js_interop) 'src/file_picker_web.dart';",
      adapterPubspecText: 'dependencies:\n  path: ^1.8.2\n',
    }), []);

  // A42 正例：只有 windows 依赖、没有条件导入也要报
  push('A42', 'pubspec 依赖 win32 无目标路径 → 仍报 dependency',
    detectDesktopImplementationLeak({ adapterDartText: 'class X {}', adapterPubspecText: 'dependencies:\n  win32: ^5.0.0\n' }),
    [{ kind: 'dependency', dep: 'win32' }]);

  // A43 ★ 负向：screen_brightness_ohos 2.1.4 的真实形状 → plugin-context-misuse/high（P-103）
  {
    const ets = `
      export default class ScreenBrightnessOhosPlugin implements FlutterPlugin, MethodCallHandler {
        private channel?: MethodChannel;
        private abilityPluginBinding: AbilityPluginBinding | null = null;
        onAttachedToEngine(binding: FlutterPluginBinding): void {
          this.channel = new MethodChannel(binding.getBinaryMessenger(), "github.com/aaassseee/screen_brightness");
        }
        private getSystemScreenBrightness(): number {
          let value = settings.getValueSync(getContext(this), settings.display.SCREEN_BRIGHTNESS_STATUS, '100');
          return parseFloat(value) / 255;
        }
      }
    `;
    const issues = detectPluginContextMisuse(ets);
    const r = auditAdapterSurface({
      mainChannels: ['github.com/aaassseee/screen_brightness'],
      adapterChannels: ['github.com/aaassseee/screen_brightness'],
      adapterSource: ets, contextIssues: issues,
    });
    push('A43', 'getContext(this) + 未挂 abilityPluginBinding → plugin-context-misuse',
      [issues.map((i) => i.kind), r.verdict, r.confidence],
      [['getContext-self', 'ability-binding-unattached'], 'plugin-context-misuse', 'high']);
  }

  // A44 正例：ArkUI 页面里的 getContext(this) 不是插件，不误报
  push('A44', '无 MethodChannel/EventChannel 的页面 → 0 context issue（负向：不误伤）',
    detectPluginContextMisuse(`
      @Entry @Component struct Index {
        aboutToAppear() { const ctx = getContext(this); }
      }
    `), []);

  // A45 ★ 负向：同样的 getContext 但用 ability.context 且实现了 onAttachedToAbility → 不报
  push('A45', 'ability.context + onAttachedToAbility → 0 context issue（负向：不误伤正确写法）',
    detectPluginContextMisuse(`
      class P implements FlutterPlugin, MethodCallHandler, AbilityAware {
        private channel?: MethodChannel;
        private abilityPluginBinding: AbilityPluginBinding | null = null;
        onAttachedToAbility(binding: AbilityPluginBinding): void { this.abilityPluginBinding = binding; }
        onAttachedToEngine(binding: FlutterPluginBinding): void {
          this.channel = new MethodChannel(binding.getBinaryMessenger(), "x");
        }
        private read(): number {
          let v = settings.getValueSync(this.abilityPluginBinding!.getAbility().context, "k", "100");
          return parseFloat(v);
        }
      }
    `), []);

  // A46 正例：Dart 自己 return 的 override 不算通道缺口（vibration_ohos 真实形状）
  {
    const adapterDart = `
      class VibrationOhos extends VibrationPlatform {
        @override
        Future<bool> hasAmplitudeControl() async { return true; }
        @override
        Future<bool> hasCustomVibrationsSupport() async { return true; }
        @override
        Future<void> vibrate({int duration = 500}) => _channel.invokeMethod("vibrate");
      }
    `;
    const local = extractDartLocalOverrides(adapterDart);
    push('A46', 'Dart 本地 override 从通道 diff 中排除（返回 true 不发通道）',
      local.sort(), ['hasAmplitudeControl', 'hasCustomVibrationsSupport']);
  }

  // A47 ★ 负向：override 里仍然 invokeMethod(同名) 时不得排除
  {
    const local = extractDartLocalOverrides(`
      class X extends Y {
        @override
        Future<bool> hasAmplitudeControl() async {
          return await _channel.invokeMethod("hasAmplitudeControl") ?? false;
        }
      }
    `);
    push('A47', 'override 仍转发到通道 → 不排除（负向：不放过真实缺口）', local, []);
  }

  // A48 ★ 负向：联合插件的 ohos 只有 default_package → 必须继续配对（screen_brightness 形状）
  {
    const pairs = pairMainWithAdapters([
      { name: 'screen_brightness', pluginPlatforms: { ohos: { default_package: 'screen_brightness_ohos' } } },
      { name: 'screen_brightness_ohos', pluginPlatforms: { ohos: { package: 'com.x', pluginClass: 'P' } } },
    ]);
    push('A48', 'default_package 委托 → 仍配出主包+适配包',
      pairs.map((p) => `${p.main.name}->${p.adapter.name}`), ['screen_brightness->screen_brightness_ohos']);
  }

  // A49 正例：主包自己带 pluginClass 的整合式实现，不配适配包（负向：不误配）
  {
    const pairs = pairMainWithAdapters([
      { name: 'integrated', pluginPlatforms: { ohos: { package: 'com.x', pluginClass: 'P' } } },
      { name: 'integrated_ohos', pluginPlatforms: { ohos: { package: 'com.y', pluginClass: 'Q' } } },
    ]);
    push('A49', '主包自带 ohos pluginClass → 不配适配包', pairs.length, 0);
  }

  // A50 ★ 负向：local_auth_platform_interface 1.1.0 的真实形状（P-107）
  // DefaultLocalAuthPlatform 是包自带兜底实现，不是适配包要实现的接口。
  push('A50', 'Default*Platform 兜底实现不计入接口面（local_auth 真实形状）',
    extractPlatformInterfaceClasses(`
      abstract class LocalAuthPlatform extends PlatformInterface {
        static final Object _token = Object();
        LocalAuthPlatform() : super(token: _token);
      }
      class DefaultLocalAuthPlatform extends LocalAuthPlatform {
        @override
        Future<bool> isDeviceSupported() async => false;
      }
      class BiometricFallbackPlatform extends LocalAuthPlatform {}
    `),
    ['LocalAuthPlatform']);

  // A51 ★ 负向：同一份接口面走完审计链路，不得再落 surface-gap
  {
    const ifaceClasses = extractPlatformInterfaceClasses(`
      abstract class LocalAuthPlatform extends PlatformInterface {}
      class DefaultLocalAuthPlatform extends LocalAuthPlatform {}
    `);
    const r = auditAdapterSurface({
      mainChannels: ['plugins.flutter.io/local_auth'],
      adapterChannels: ['org.tsinbeilabs.local_auth_ohos/auth'],
      ifaceClasses,
      adapterSource: 'export default class LocalAuthOhos implements LocalAuthPlatform, FlutterPlugin { }',
    });
    push('A51', 'local_auth_ohos 1.0.0 → interface-complete（负向：不再误判 surface-gap）',
      [r.interfaceClasses, r.missingInterfaces, r.verdict],
      [['LocalAuthPlatform'], [], 'interface-complete']);
  }

  // A52 ★ 负向（反向误伤）：基类不在候选集里时不得跟着删，接口必须保留
  push('A52', 'extends 非候选基类的 *Platform 仍保留（负向：不误删接口）',
    extractPlatformInterfaceClasses(`
      abstract class PaymentPlatform extends TokenBase {}
      class FakeImpl extends PaymentPlatform {}
      class PaymentSuccess {}
    `),
    ['PaymentPlatform']);

  // A53 ★ 负向：share_plus_ohos 1.0.0 的真实形状（P-110）
  // 导入 @hms.collaboration.systemShare 的适配包，第三方签名下运行期被 202 拒绝。
  {
    const ets = `
      import systemShare from '@hms.collaboration.systemShare';
      export default class SharePlusOhosPlugin implements FlutterPlugin, MethodCallHandler {
        private channel?: MethodChannel;
        onAttachedToEngine(binding: FlutterPluginBinding): void {
          this.channel = new MethodChannel(binding.getBinaryMessenger(), "org.tsinbeilabs.share_plus_ohos/share");
        }
        private show(records: systemShare.SharedRecord[], result: MethodResult): void {
          const controller = new systemShare.ShareController(new systemShare.SharedData(records[0]));
          controller.show(ctx, { selectionMode: systemShare.SelectionMode.SINGLE });
        }
      }
    `;
    const issues = detectSystemOnlyApiUsage(ets);
    const r = auditAdapterSurface({
      mainChannels: ['org.tsinbeilabs.share_plus_ohos/share'],
      adapterChannels: ['org.tsinbeilabs.share_plus_ohos/share'],
      adapterSource: ets, systemApiIssues: issues,
    });
    push('A53', 'import @hms.collaboration.systemShare → system-api-required/high',
      [issues.map((i) => i.kind), r.verdict, r.confidence],
      [['system-share-panel'], 'system-api-required', 'high']);
  }

  // A54 正例：公共 kit / startAbility 的路子不误伤
  {
    const ets = `
      import common from '@ohos.app.ability.common';
      import { fileUri } from '@kit.CoreFileKit';
      export default class P implements FlutterPlugin {
        share(): void {
          const ctx = this.binding?.getAbility().context as common.UIAbilityContext;
          ctx.startAbility({ action: 'ohos.want.action.sendData', uri: 'file://x' });
        }
      }
    `;
    const issues = detectSystemOnlyApiUsage(ets);
    const r = auditAdapterSurface({
      mainChannels: ['x'], adapterChannels: ['x'],
      ifaceClasses: ['FooPlatform'], adapterSource: 'class A implements FooPlatform {}',
      systemApiIssues: issues,
    });
    push('A54', '公共 kit + startAbility → 0 systemApi 且不改变 verdict（负向：不误伤）',
      [issues, r.verdict], [[], 'interface-complete']);
  }

  // A55 ★ 负向：local_auth_ohos 1.0.0 的 isAvailable() 真实形状
  push('A55', '能力查询 catch { return false } → capability-swallow 告警',
    detectCapabilityErrorSwallow(`
      private isAvailable(type: number): boolean {
        try {
          userAuth.getAvailableStatus(type, 3);
          return true;
        } catch (e) {
          return false;
        }
      }
    `),
    [{ kind: 'capability-swallow', method: 'isAvailable', returns: false }]);

  // A56 正例：catch 里记录错误码的写法不告警（负向：不误伤有日志的兜底）
  push('A56', 'catch 里 Log.e 记录错误码 → 0 告警；非 boolean 方法不扫',
    detectCapabilityErrorSwallow(`
      private isAvailable(type: number): boolean {
        try { userAuth.getAvailableStatus(type, 3); return true; }
        catch (e) { Log.e('T', ${'`'}getAvailableStatus ${'$'}{JSON.stringify(e)}${'`'}); return false; }
      }
      private read(): string {
        try { return readSync(); } catch (e) { return ''; }
      }
    `), []);

  // A57 ★ 负向：webview_flutter 4.14.1 的真实形状（P-114）
  // legacy 目录里的平台白名单不影响现代 API；真机 WebViewController 可用。
  push('A57', 'legacy 目录的 UnsupportedError 不计入主线守卫（webview_flutter 真实形状）',
    detectDartPlatformGuardInFiles([
      {
        path: '/pkg/lib/src/legacy/webview.dart',
        text: `
          WebViewPlatform createPlatform() {
            if (defaultTargetPlatform == TargetPlatform.android) return a();
            else { throw UnsupportedError('unsupported'); }
          }`,
      },
      { path: '/pkg/lib/src/webview_flutter.dart', text: 'class WebViewController {}' },
    ]), []);

  // A58 正例：非 legacy 主线的白名单仍然必须命中（不能把整类守卫关掉）
  {
    const hits = detectDartPlatformGuardInFiles([{
      path: '/pkg/lib/src/open_filex.dart',
      text: `
        Future<void> open() {
          if (Platform.isAndroid) {
            return a();
          } else {
            throw UnsupportedError('unsupported platform');
          }
        }`,
    }]);
    push('A58', '非 legacy 主线的白名单仍命中且带来源文件（负向：不放过真守卫）',
      [hits.length, hits[0]?.file], [1, '/pkg/lib/src/open_filex.dart']);
  }

  // A59 ★ 负向：permission_handler_ohos 0.0.8 的真实形状（P-112/P-113）
  {
    const r = auditAdapterSurface({
      mainChannels: ['flutter.baseflow.com/permissions/methods'],
      adapterChannels: ['com.harmonycandies.permission_handler_ohos'],
      ifaceClasses: ['PermissionHandlerPlatform'],
      adapterSource: 'class PermissionHandlerOhos { checkPermissionStatus() {} }',
      adapterImplements: false,
      adapterHandledMethods: ['checkPermissionStatus', 'openAppSettings', 'requestPermissions'],
    });
    push('A59', '名字像适配包但无 implements、接口未引用 → standalone-adapter 告警',
      [r.verdict, r.standaloneAdvisories.map((a) => a.kind)],
      ['surface-gap', ['standalone-adapter']]);
  }

  // A60 正例/负向：声明 implements 或没有自己的方法集时不告警（防误伤联邦插件）
  push('A60', '有 implements 或方法集为空 → 不告警（负向：不误伤联邦适配包）',
    [
      detectStandaloneAdapterShape({
        missingInterfaces: ['XPlatform'], adapterImplements: true,
        adapterHandledMethods: ['m'],
      }),
      detectStandaloneAdapterShape({
        missingInterfaces: ['XPlatform'], adapterImplements: false,
        adapterHandledMethods: [],
      }),
    ], [[], []]);

  // A61 ★ 负向：record_ohos 1.0.0 的真实形状（P-117）
  //   case "hasPermission" / case "isEncoderSupported" 直接 result.success(true)
  push('A61', '能力 handler 里 result.success(true) 且无查询调用 → hardcoded-capability-true',
    detectHardcodedCapabilityReply([
      'switch (call.method) {',
      '  case "hasPermission":',
      '    result.success(true);',
      '    break;',
      '  case "isEncoderSupported":',
      '    result.success(true);',
      '    break;',
      '  case "start":',
      '    result.success(true);',
      '    break;',
      '}',
    ].join('\n')).map((i) => [i.kind, i.handler]),
    [['hardcoded-capability-true', 'hasPermission'], ['hardcoded-capability-true', 'isEncoderSupported']]);

  // A62 正例：真的去查权限/能力时不告警（负向：不误伤正经实现）
  push('A62', '能力 handler 里调用 checkAccessToken → 0 告警；非能力 handler 只看方法名',
    [
      detectHardcodedCapabilityReply([
        'switch (call.method) {',
        '  case "hasPermission":',
        '    result.success(this.atManager.checkAccessToken(tokenId, PERM) === 0);',
        '    break;',
        '  case "isEncoderSupported":',
        '    result.success(this.sortEncoders().includes(call.argument("encoder")));',
        '    break;',
        '}',
      ].join('\n')),
      detectHardcodedCapabilityReply('switch (m) {\n  case "init":\n    result.success(true);\n    break;\n}'),
    ], [[], []]);

  // A63 ★ 负向：result.error 第三参传裸异常对象/成员（P-118）
  push('A63', 'result.error(code, msg, e.cause) / result.error(code, e, "") → unsafe-error-detail',
    detectUnsafeErrorDetail([
      'try { this.start() } catch (e) {',
      '  result.error(this.TAG + " record", e.message, e.cause);',
      '}',
      'try { x() } catch (err) {',
      '  result.error(this.TAG + " record", err, "");',
      '}',
    ].join('\n')).map((i) => [i.kind, i.detail ?? i.message]),
    [['unsafe-error-detail', 'e.cause'], ['unsafe-error-message', 'err']]);

  // A64 正例：detail 是标量或已字符串化时不告警（负向：不误伤正确写法）
  push('A64', 'third arg 为 ""/null/String(e)/字面量 → 0 告警',
    [
      detectUnsafeErrorDetail('try { x() } catch (e) { result.error("code", e.message, ""); }'),
      detectUnsafeErrorDetail('try { x() } catch (e) { result.error("code", e.message, null); }'),
      detectUnsafeErrorDetail('try { x() } catch (e) { result.error("code", e.message, String(e)); }'),
      detectUnsafeErrorDetail('try { x() } catch (e) { result.error("code", e.message, "retry"); }'),
    ], [[], [], [], []]);

  // A65 ★ 负向：record_ohos 的 isRecording/isPaused 形状（P-119）
  push('A65', 'result.success(this.recorder!.x) 且同方法无 null 守卫 → null-assert-deref',
    detectNullAssertDeref([
      'class W {',
      '  private recorder: IRecorder | null = null;',
      '  isRecording(result: MethodResult) {',
      '    result.success(this.recorder!.isRecording)',
      '  }',
      '  getAmplitude(result: MethodResult) {',
      '    if (this.recorder != null) {',
      '      result.success(this.recorder!.getAmplitude());',
      '    }',
      '  }',
      '}',
    ].join('\n')).map((i) => [i.kind, i.field]),
    [['null-assert-deref', 'recorder']]);

  // A66 正例：flutter_sound_ohos 1.0.0 先判 null 再解引用（负向：不误伤）
  push('A66', '先判 === null/undefined 再 this.player!.x → 0 告警（flutter_sound_ohos 真实形状）',
    detectNullAssertDeref([
      'class P {',
      '  private player: FlutterPlayer | null = null;',
      '  feed(call: MethodCall, result: MethodResult): void {',
      '    if (this.player === null || this.player === undefined) {',
      '      result.error("E", "E", "Player is null");',
      '      return;',
      '    }',
      '    result.success(this.player!.feedInt16(arr));',
      '  }',
      '}',
    ].join('\n')), []);

  // A67 ★ 负向：同一份 record_ohos 形状走完审计链路，verdict 不因 warning 变红
  {
    const recordEts = [
      'class RecorderWrapper {',
      '  private recorder: IRecorder | null = null;',
      '  handle(call: MethodCall, result: MethodResult) {',
      '    switch (call.method) {',
      '      case "hasPermission":',
      '        result.success(true);',
      '        break;',
      '      case "isRecording":',
      '        result.success(this.recorder!.isRecording)',
      '        break;',
      '    }',
      '  }',
      '  start(result: MethodResult) {',
      '    try { this.recorder!.start() } catch (e) {',
      '      result.error("record", e.message, e.cause);',
      '    }',
      '  }',
      '}',
    ].join('\n');
    const r = auditAdapterSurface({
      mainChannels: ['com.llfbandit.record/messages'],
      adapterChannels: ['com.llfbandit.record/messages'],
      ifaceClasses: ['RecordPlatform'],
      adapterSource: 'RecordPlatformImpl implements RecordPlatform {}',
      adapterImplements: true,
      runtimeSafetyWarnings: detectRuntimeSafetyIssues(recordEts),
    });
    push('A67', 'runtimeSafetyWarnings 只做提示，verdict 仍 interface-complete',
      [r.verdict, [...new Set(r.runtimeSafetyWarnings.map((i) => i.kind))].sort()],
      ['interface-complete', ['business-error-assumption', 'hardcoded-capability-true', 'null-assert-deref', 'unsafe-error-detail']]);
  }

  // A68 ★ 负向：record_ohos 1.0.0 只有 getContext(this)、没有 binding 声明（P-117）
  {
    const ets = [
      'export default class RecordOhosPlugin implements FlutterPlugin, MethodCallHandler {',
      '  private channel?: MethodChannel;',
      '  onAttachedToEngine(b) { this.channel = new MethodChannel(b.getBinaryMessenger(), "com.llfbandit.record/messages"); }',
      '  requestNecessaryPermissions(permissions: Array<Permissions>): void {',
      '    let context = getContext(this);',
      '    abilityAccessCtrl.createAtManager().requestPermissionsFromUser(context, permissions);',
      '  }',
      '}',
    ].join('\n');
    const issues = detectPluginContextMisuse(ets);
    const r = auditAdapterSurface({
      mainChannels: ['com.llfbandit.record/messages'],
      adapterChannels: ['com.llfbandit.record/messages'],
      ifaceClasses: ['RecordPlatform'],
      adapterSource: 'RecordPlatformImpl implements RecordPlatform {}',
      adapterImplements: true,
      contextIssues: issues,
    });
    push('A68', '只有 getContext(this) → 降为 advisory，verdict 仍 interface-complete',
      [r.verdict, r.runtimeSafetyWarnings.map((i) => i.kind)],
      ['interface-complete', ['getContext-self']]);
  }

  // A69 正例：主包的平台命名空间方法不算 ohos 的方法缺口（record 6.2.1 真实形状）
  push('A69', 'ios./android./windows. 前缀排除；普通方法名不受影响（负向：不放过真 drift）',
    [
      isForeignPlatformMethod('ios.manageAudioSession'),
      isForeignPlatformMethod('android.foo'),
      isForeignPlatformMethod('windows.bar'),
      isForeignPlatformMethod('start'),
      isForeignPlatformMethod('iosManageAudioSession'),
    ],
    [true, true, true, false, false]);

  // A70 ★ 负向：geolocator_ohos 0.0.3 把 LocationSettings 收窄成私有子类（P-122）
  {
    const adapterDart = [
      'class CurrentLocationSettingsOhos extends LocationSettings {',
      '  const CurrentLocationSettingsOhos({this.priority});',
      '  final int? priority;',
      '}',
      '@override',
      'Future<Position> getCurrentPosition({LocationSettings? locationSettings, String? requestId}) async {',
      '  assert(',
      '    locationSettings == null ||',
      '        locationSettings is CurrentLocationSettingsOhos,',
      "    'locationSettings should be CurrentLocationSettingsOhos',",
      '  );',
      '}',
    ].join('\n');
    const ifaceDart = 'abstract class LocationSettings {\n  const LocationSettings();\n}\n';
    push('A70', '适配包 assert(locationSettings is <私有子类>) 且基类在 platform interface → strict-settings-subtype-assert',
      detectStrictSettingsSubtypeAssert(adapterDart, ifaceDart).map((i) => [i.kind, i.settings, i.base]),
      [['strict-settings-subtype-assert', 'CurrentLocationSettingsOhos', 'LocationSettings']]);
  }

  // A71 正例：断言的是公开基类 / 基类不在 platform interface 里时都不告警（负向：不误伤）
  push('A71', 'base 类型断言或无关基类 → 0 告警',
    [
      detectStrictSettingsSubtypeAssert(
        [
          'class MySettings extends LocationSettings {}',
          'void f(LocationSettings s) { assert(s is LocationSettings); }',
        ].join('\n'),
        'abstract class LocationSettings {\n  const LocationSettings();\n}\n',
      ),
      detectStrictSettingsSubtypeAssert(
        [
          'class MySettings extends Widget {}',
          'void f(Object s) { assert(s is MySettings); }',
        ].join('\n'),
        'abstract class LocationSettings {\n  const LocationSettings();\n}\n',
      ),
    ], [[], []]);

  // A72 ★ 正例：flutter_timezone_ohos 半改通道真机复现 —— Dart 侧仍是 _ohos，ArkTS 侧改成主包名
  {
    const dart = "static const MethodChannel _channel = MethodChannel('flutter_timezone_ohos');";
    const ets = 'this.channel = new MethodChannel(binding.getBinaryMessenger(), "flutter_timezone");';
    const r = detectAdapterChannelSplit({
      dartChannels: extractDartChannels(dart),
      etsChannels: extractEtsChannels(ets),
    });
    push('A72', 'Dart 侧与 ArkTS 侧通道完全不相交 → adapter-channel-split 并列出两侧名字',
      r.map((i) => [i.kind, i.dartChannels, i.etsChannels]),
      [['adapter-channel-split', ['flutter_timezone_ohos'], ['flutter_timezone']]]);
  }

  // A74 ★ 正例：open_file_ohos 1.0.0 把 Promise 当同步调用；负向：await / .then / 回调重载都不报
  {
    const stock = [
      'private startAbility() {',
      '  const want: Want = this.getWantInfo(this.filePath);',
      '  try {',
      '    this.ability?.context.startAbility(want);',
      '  } catch (error) {',
      '    let e = error as BusinessError;',
      '    if (e.code = CAN_NOT_MATCH_ANY_COMPONENT) {',
      '      this.onResult(ResultType.noAppToOpen, "No APP found");',
      '      return;',
      '    }',
      '  }',
      '  this.onResult(ResultType.done, "done");',
      '}',
      'private startAbility2() { this.startAbility(); }',
    ].join('\n');
    push('A74', 'context.startAbility(want) 未 await/未接 then 却随后回写结果 → unobserved-start-ability'
      + '（私有方法 this.startAbility() 不算）',
      detectUnobservedStartAbilityPromise(stock).map((i) => [i.kind, i.reportsResultSoon]),
      [['unobserved-start-ability', true]]);

    push('A74b', 'await / .then.catch / 回调重载 → 0 告警（负向：不误伤已观察结果的写法）',
      [
        detectUnobservedStartAbilityPromise(
          'async f() { await this.ability.context.startAbility(want); result.success(1); }'),
        detectUnobservedStartAbilityPromise(
          'f() { this.ability.context.startAbility(want).then(() => result.success(1)).catch((e) => result.error("x", "", "")); }'),
        detectUnobservedStartAbilityPromise(
          'f() { this.ability.context.startAbility(want, (err, data) => result.success(1)); }'),
      ], [[], [], []]);
  }

  // A75 ★ 正例：`if (e.code = CODE)` 赋值当比较；负向：=== / 赋值+比较 / 字符串里的等号都不报
  push('A75', '裸赋值条件 → assignment-in-condition（负向：比较式与赋值+比较不误伤）',
    [
      detectAssignmentInCondition('if (e.code = CAN_NOT_MATCH_ANY_COMPONENT) { f(); }')
        .map((i) => [i.kind, i.condition]),
      detectAssignmentInCondition('if (e.code === CAN_NOT_MATCH_ANY_COMPONENT) { f(); }'),
      detectAssignmentInCondition('if ((x = next()) != null) { f(); }'),
      detectAssignmentInCondition('if (s === "a=b") { f(); }'),
    ],
    [[['assignment-in-condition', 'e.code = CAN_NOT_MATCH_ANY_COMPONENT']], [], [], []]);

  // A76 ★ 正例：Want type 传通配 MIME；负向：具体 MIME 与注释里的通配都不报
  push('A76', 'type: 通配 MIME → wildcard-mime-want（负向：具体类型不误伤）',
    [
      detectWildcardMimeWant('let want: Want = { action: A, uri: p, type: "image/*" };')
        .map((i) => [i.kind, i.value]),
      detectWildcardMimeWant('private getFileType(p: string): string { return "*/*"; }')
        .map((i) => [i.kind, i.value]),
      detectWildcardMimeWant('let want: Want = { action: A, uri: p, type: "image/png" };'),
      detectWildcardMimeWant('// type: "image/*" 会被 BMS 拒绝\nlet x = 1;'),
    ],
    [[['wildcard-mime-want', 'image/*']], [['wildcard-mime-want', '*/*']], [], []]);

  // A77 ★ 正例：flutter_image_compress_ohos 把裸 string 拒绝当 BusinessError；负向：归一化/纯日志不报
  {
    const stockCatch = [
      'catch (e) {',
      '  if (this.showLog) { console.error(`${call.method} failed, code is ${e.code}, message is ${e.message}`); }',
      '  result.error(`${e.code}`, call.method, `${e.message}`);',
      '}',
    ].join('\n');
    const normalizedCatch = [
      'catch (e) {',
      '  const code = typeof e === "string" ? "unknown" : `${e.code}`;',
      '  const message = typeof e === "string" ? e : `${e.message}`;',
      '  result.error(code, message, call.method);',
      '}',
    ].join('\n');
    push('A77', 'catch(e) 直接用 e.code/e.message 回 result.error → business-error-assumption'
      + '（负向：string/instanceof 归一化、纯日志都不误伤）',
      [
        detectBusinessErrorAssumption(stockCatch).map((i) => [i.kind, i.variable, i.accesses]),
        detectBusinessErrorAssumption(normalizedCatch),
        detectBusinessErrorAssumption('catch (e) { console.error(e.message); }'),
      ],
      [[['business-error-assumption', 'e', ['code', 'message']]], [], []]);
  }

  // A78 ★ 正例：result.error(code, call.method, 真实message)；负向：正确顺序/空 details 不报
  push('A78', 'result.error 把方法名放 message 槽、真实错误放 details → error-slot-swap'
    + '（负向：正确顺序与空 details 不误伤）',
    [
      detectErrorSlotSwap('result.error(`${e.code}`, call.method, `${e.message}`);')
        .map((i) => [i.kind, i.messageSlot]),
      detectErrorSlotSwap('result.error(code, message, call.method);'),
      detectErrorSlotSwap('result.error("x", call.method, "");'),
    ],
    [[['error-slot-swap', 'call.method']], [], []]);

  // A79 ★ 正例：video_thumbnail_ohos 单维 maxw/maxh 直传 PixelMapParams；负向：探测过尺寸/常量不报
  {
    const stock = [
      'async function createVideoThumbnail(video: string, maxh: number, maxw: number, timeMs: number) {',
      '  let param: media.PixelMapParams = {',
      '    width: maxw,',
      '    height: maxh',
      '  }',
      '  const queryOption = media.AVImageQueryOptions.AV_IMAGE_QUERY_CLOSEST;',
      '  const pixel_map = await avImageGenerator.fetchFrameByTime(timeMs * 1000, queryOption, param);',
      '  return pixel_map;',
      '}',
    ].join('\n');
    const fixed = [
      'const probeParam: media.PixelMapParams = { width: 0, height: 0 };',
      'const origin = await generator.fetchFrameByTime(timeUs, opt, probeParam);',
      'const info = await origin.getImageInfo();',
      'width = Math.max(1, Math.round(height * info.size.width / info.size.height));',
      'const param: media.PixelMapParams = { width: width, height: height };',
      'const pixelMap = await generator.fetchFrameByTime(timeUs, opt, param);',
    ].join('\n');
    push('A79', 'PixelMapParams 两维直传取帧且无尺寸探测 → single-axis-pixelmap-override'
      + '（负向：getImageInfo 补维、显式常量不误伤）',
      [
        detectSingleAxisPixelMapOverride(stock).map((i) => [i.kind, i.width, i.height]),
        detectSingleAxisPixelMapOverride(fixed),
        detectSingleAxisPixelMapOverride(
          'const p: media.PixelMapParams = { width: 480, height: 270 };\nawait g.fetchFrameByTime(0, o, p);'),
      ],
      [[['single-axis-pixelmap-override', 'maxw', 'maxh']], [], []]);
  }

  // A80 ★ 正例：SYNC 取帧选项；负向：非 SYNC 的 CLOSEST 与注释都不报
  push('A80', 'AV_IMAGE_QUERY_*_SYNC → sync-query-option-fragile（负向：CLOSEST 与注释不误伤）',
    [
      detectSyncQueryOptionFragile('let q = media.AVImageQueryOptions.AV_IMAGE_QUERY_NEXT_SYNC;')
        .map((i) => [i.kind, i.option]),
      detectSyncQueryOptionFragile('let q = media.AVImageQueryOptions.AV_IMAGE_QUERY_CLOSEST_SYNC;')
        .map((i) => [i.kind, i.option]),
      detectSyncQueryOptionFragile('let q = media.AVImageQueryOptions.AV_IMAGE_QUERY_CLOSEST;'),
      detectSyncQueryOptionFragile('// AV_IMAGE_QUERY_NEXT_SYNC 会回退到上一关键帧\nlet q = 1;'),
    ],
    [
      [['sync-query-option-fragile', 'AV_IMAGE_QUERY_NEXT_SYNC']],
      [['sync-query-option-fragile', 'AV_IMAGE_QUERY_CLOSEST_SYNC']],
      [],
      [],
    ]);

  // A81 ★ 正例：result.error("", ...) 空错误码；负向：具名码与变量码不报
  push('A81', 'result.error 首参为空串 → empty-error-code（负向：具名码/变量码不误伤）',
    [
      detectEmptyErrorCode('result.error("", exc, "");').map((i) => [i.kind]),
      detectEmptyErrorCode("result.error('', exc, '');").map((i) => [i.kind]),
      detectEmptyErrorCode('result.error("file_open_failed", message, null);'),
      detectEmptyErrorCode('result.error(code, message, null);'),
    ],
    [[['empty-error-code']], [['empty-error-code']], [], []]);

  // A82 ★ 正例：预启动失败走无 code 回调；负向：成功回调与注释不误伤
  push('A82', 'startPlayerCompleted(false)/startRecorderCompleted(false) → start-failure-callback-channel',
    [
      detectStartFailureCallbackChannel('this.callback?.startPlayerCompleted(false, 0);').map((i) => [i.kind, i.method]),
      detectStartFailureCallbackChannel('cb.startRecorderCompleted(false);').map((i) => [i.kind, i.method]),
      detectStartFailureCallbackChannel('this.callback?.startPlayerCompleted(true, duration);'),
      detectStartFailureCallbackChannel('// startPlayerCompleted(false, 0);'),
    ],
    [[['start-failure-callback-channel', 'startPlayerCompleted']],
     [['start-failure-callback-channel', 'startRecorderCompleted']],
     [], []]);

  // A73 负向：两侧有交集，或任一侧没扫到 → 不告警
  push('A73', '两侧共享通道 / 单侧为空 → 0 告警（负向：不误伤正常适配包与提取失败）',
    [
      detectAdapterChannelSplit({
        dartChannels: ['x/methods', 'x/events'], etsChannels: ['x/methods'],
      }),
      detectAdapterChannelSplit({ dartChannels: ['x/methods'], etsChannels: [] }),
      detectAdapterChannelSplit({ dartChannels: [], etsChannels: ['x/methods'] }),
    ], [[], [], []]);

  // A83 ★ 负向：MethodChannel case 只转发、不把 result 传下去 → case-no-reply（P-183）
  push('A83', 'resumeCamera 只 emit、不带 result → case-no-reply',
    detectNoReplyCases([
      'onMethodCall(call: MethodCall, result: MethodResult): void {',
      '  switch (call.method) {',
      '    case "resumeCamera":',
      '      EventHub.emitResum(context);',
      '      break;',
      '    default:',
      '      result.notImplemented();',
      '  }',
      '}',
    ].join('\n'), ['resumeCamera']).map((i) => i.method),
    ['resumeCamera']);

  // A84 正例：直接回包或把 result 交给 helper，都不算"无回包"（负向：不误伤）
  push('A84', 'result.success / helper(result) → 0 个 case-no-reply',
    detectNoReplyCases([
      'onMethodCall(call: MethodCall, result: MethodResult): void {',
      '  switch (call.method) {',
      '    case "getCameraInfo":',
      '      result.success(0);',
      '      break;',
      '    case "pauseCamera":',
      '      this.cameraService?.pause(result);',
      '      break;',
      '  }',
      '}',
    ].join('\n'), ['getCameraInfo', 'pauseCamera']),
    []);

  // A85 ★ 负向：getFlashInfo 缺 break 掉进 getCameraInfo；空标签与末尾 case 不误报（P-184）
  push('A85', 'case 缺 break → fallthrough；共享空 case / 末尾 case 不误报',
    detectCaseFallthrough([
      'onMethodCall(call: MethodCall, result: MethodResult): void {',
      '  switch (call.method) {',
      '    case "getFlashInfo":',
      '      EventHub.emitGetFlashInfo(context, result);',
      '    case "getCameraInfo":',
      '      result.success(0);',
      '      break;',
      '    case "empty":',
      '    case "shared":',
      '      result.success(true);',
      '      break;',
      '    case "last":',
      '      result.success(true);',
      '  }',
      '}',
    ].join('\n')),
    [{
      from: 'getFlashInfo', to: 'getCameraInfo',
      fromLabel: '"getFlashInfo"', toLabel: '"getCameraInfo"',
    }]);

  // A89 ★★ 负向：条件块里的 return 不能让 case 视为终止；顶层 return 仍应放行
  {
    const got = detectCaseFallthrough([
      'switch (call.method) {',
      '  case "conditional":',
      '    if (cap) { return; }',
      '  case "next":',
      '    result.success(true);',
      '    break;',
      '  case "terminal":',
      '    result.success(false);',
      '    return;',
      '  case "last":',
      '    result.success(true);',
      '}',
    ].join('\n')).map((i) => [i.from, i.to]);
    push('A89', '条件分支 return 仍判 fallthrough；case 顶层 return 不误报',
      got, [['conditional', 'next']]);
  }

  // A90 ★★ 正例：数字/十六进制/枚举成员 case 全部进入审计，并保留原始标签
  {
    const source = [
      'switch (call.method) {',
      "  case 'single':",
      '    result.success(1);',
      '    break;',
      '  case "double":',
      '    result.success(2);',
      '    break;',
      '  case 3:',
      '    result.success(3);',
      '    break;',
      '  case 0x04:',
      '    result.success(4);',
      '    break;',
      '  case Methods.RESUME:',
      '    result.success(5);',
      '  case Methods.PAUSE:',
      '    result.success(6);',
      '    break;',
      '  default:',
      '    result.notImplemented();',
      '}',
    ].join('\n');
    const labels = splitMethodSwitchCases(source).map((c) => c.label);
    const fall = detectCaseFallthrough(source);
    push('A90', '字符串/数字/十六进制/枚举 case 均被解析，枚举 fallthrough 保留原始标签',
      [labels, fall.map((i) => [i.fromLabel, i.toLabel])],
      [["'single'", '"double"', '3', '0x04', 'Methods.RESUME', 'Methods.PAUSE', 'default'],
       [['Methods.RESUME', 'Methods.PAUSE']]]);
  }

  // A86 ★ 负向：回调直接回包不报；回调转给永不回包的 helper 才报（P-183）
  {
    const text = [
      'export default class CameraHolder {',
      '  register(context: Context): void {',
      '    EventHub.onGetFlashInfo(context, (result: MethodResult) => {',
      '      result.success(true);',
      '    });',
      '    EventHub.onPauseCamera(context, async (result: MethodResult) => {',
      '      this.cameraService?.stopCamera().then(() => {',
      '        this.cameraService?.setTorchMode(false, result);',
      '      });',
      '    });',
      '  }',
      '  setTorchMode(isOpen: boolean, result: MethodResult): boolean {',
      '    const supported = this.isTorchSupported();',
      '    return supported;',
      '  }',
      '}',
    ].join('\n');
    push('A86', '回调 result.success 不报；回调转给无回包 helper → callback-no-reply',
      detectNoReplyCallbacks(text).map((i) => i.callback),
      ['onPauseCamera']);
  }

  // A87 ★ 负向：error 级回包问题必须把项目 verdict 与汇总一起判红
  {
    const hygiene = detectReplyHygiene([
      'onMethodCall(call: MethodCall, result: MethodResult): void {',
      '  switch (call.method) {',
      '    case "resumeCamera":',
      '      EventHub.emitResum(context);',
      '      break;',
      '  }',
      '}',
    ].join('\n'), { awaitedMethods: ['resumeCamera'] });
    const r = auditAdapterSurface({
      mainChannels: ['x/qrview'], adapterChannels: ['x/qrview'], replyHygiene: hygiene,
    });
    const all = summarizeAudits([r]);
    push('A87', 'case-no-reply → method-reply-gap，项目级 ok=false',
      [r.verdict, r.blockingReplyIssues, all.ok, all.methodReplyGaps, all.blockingReplyIssues],
      ['method-reply-gap', 1, false, 1, 1]);
  }

  // A88 正例：只有回调级 warning 时不阻塞（负向：不能把所有异步链路当死）
  {
    const r = auditAdapterSurface({
      mainChannels: ['x/qrview'], adapterChannels: ['x/qrview'],
      replyHygiene: { issues: [{ kind: 'callback-no-reply', severity: 'warning', callback: 'onPauseCamera' }] },
    });
    const all = summarizeAudits([r]);
    push('A88', 'callback-no-reply 仅 warning → channel-compatible 且 ok=true',
      [r.verdict, r.blockingReplyIssues, r.replyWarnings, all.ok, all.replyWarnings],
      ['channel-compatible', 0, 1, true, 1]);
  }

  return cases;
}

function selfTest() {
  const cases = selfTestCases();
  const pass = cases.filter((c) => c.pass).length;
  return {
    schema: `${SCHEMA}#selftest`,
    ok: pass === cases.length,
    assertions: cases.length,
    pass,
    fail: cases.length - pass,
    cases,
  };
}

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

export function parseArgs(argv = []) {
  const out = { project: null, out: null, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--self-test') out.selfTest = true;
    else if (a === '--project') out.project = argv[++i];
    else if (a === '--out') out.out = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    const r = selfTest();
    console.log(JSON.stringify(r, null, 2));
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  if (!args.project) {
    console.error('用法: node audit_adapter_surface.mjs --project <dir> [--out <path>] | --self-test');
    process.exitCode = 2;
    return;
  }
  const result = await auditProject({ projectDir: args.project });
  const payload = { schema: SCHEMA, generatedAt: new Date().toISOString(), projectDir: args.project, ...result };
  const text = JSON.stringify(payload, null, 2);
  if (args.out) await writeFile(args.out, `${text}\n`, 'utf8');
  console.log(text);
  process.exitCode = result.ok ? 0 : 1;
}

if (isCliEntry(import.meta.url)) {
  await main();
}
