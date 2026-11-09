#!/usr/bin/env node
/**
 * 消费侧审计：Pigeon 通道注册完整性（阶段 3/4 之间，可独立运行）
 *
 * 命题（来自第二轮对照测试的实测缺陷，file_selector_ohos FS-05）：
 *   Pigeon 插件的死代码缺陷是"实现了但从未接线"——
 *   Dart 侧 *.g.dart 声明了 `dev.flutter.pigeon.<Class>.<method>` 通道，
 *   ArkTS 侧方法体也写了完整实现，但 `setup()` 里**没有 new BasicMessageChannel 注册**。
 *   结果：编译通过、所有正向用例可能全绿（只要不点到那个方法），
 *   运行时一调就是 `channel-error: Unable to establish connection on channel`。
 *   "存在 API 文件" ≠ "桥接完成"——判别手段是把两侧通道集合做差。
 *
 * 审计对象：工程内本地解析的 `*_ohos` 适配包（path / package_config 本地目录）。
 * 审计方法：
 *   Dart 侧通道  = lib 下的 *.g.dart 里所有 `dev.flutter.pigeon.` 字面量（Pigeon 生成的
 *                  BasicMessageChannel 名，出现在哪里都是声明）。
 *   ArkTS 已注册 = ohos/src/main/ets 下的 *.ets 里 `new BasicMessageChannel(...)` 构造调用
 *                  的第 2 个字符串参数。只认构造调用，不认普通字符串字面量——
 *                  方法体/注释里提到通道名不算注册。
 *   差集：
 *     missingRegistration = dart − arkts   → 死代码缺陷（阻断级）
 *     orphanRegistration  = arkts − dart   → 注册了没人调（告警级，通常是版本错位）
 *
 * 本脚本只读不写（不碰工程文件），输出结构化 JSON，每条判定带 evidence。
 */

import path from 'node:path';
import os from 'node:os';
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import {
  ARTIFACTS,
  emit,
  isDir,
  main,
  parseArgs,
  readText,
  walk,
} from './shared/utils.mjs';

// ─────────────────────────────────────────────────────────────
// 纯函数（可单测）
// ─────────────────────────────────────────────────────────────

const PIGEON_PREFIX = 'dev.flutter.pigeon.';

/**
 * Dart 侧：Pigeon 生成的 g.dart 里声明的全部通道名。
 * Pigeon v24 起支持 messageChannelSuffix，生成代码写成
 *   'dev.flutter.pigeon.Api.foo$pigeonVar_messageChannelSuffix'
 * —— 字面量带插值后缀（第五轮 shared_preferences_harmonyos 实测）。
 * suffix 为空时运行时通道名就是 `$` 之前的部分，与 ArkTS 注册名一致；
 * 因此按基础名归集，否则会整包误判成「ArkTS 注册全是 orphan」。
 */
export function collectDartPigeonChannels(src) {
  const out = new Set();
  const re = /['"](dev\.flutter\.pigeon\.[A-Za-z0-9_.$]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const base = m[1].split('$')[0];
    if (base.length > PIGEON_PREFIX.length) out.add(base);
    if (re.lastIndex === m.index) re.lastIndex += 1;
  }
  return [...out];
}

/**
 * ArkTS 侧：`new BasicMessageChannel<...>(messenger, "通道名", codec)` 构造调用里的通道名。
 * 只认构造调用的第 2 个参数位置，方法体里提到通道名的普通字符串不算注册。
 */
export function collectArktsRegisteredChannels(src) {
  const out = new Set();
  // 构造调用形态：new BasicMessageChannel<..>( <arg1>, "<name>" / '<name>' , ... )
  // arg1 不允许含逗号（binaryMessenger 通常是一个标识符/表达式）。
  const re = /new\s+BasicMessageChannel\s*<[^<>]*>\s*\(\s*[^,()]+,\s*(['"])([^'"]+)\1/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m[2].startsWith(PIGEON_PREFIX)) out.add(m[2]);
    if (re.lastIndex === m.index) re.lastIndex += 1;
  }
  return [...out];
}

/**
 * ArkTS 侧「通道名不是字面量」的动态注册计数。
 * 第五轮实测：MessagesAsync.ets 写成
 *   new BasicMessageChannel<Object>(binaryMessenger, channelName, codec)
 * 通道名由 setup 的 map 传入，静态差集提取不到 —— 此时报 dead-code 是误报。
 */
export function countDynamicArktsChannels(src) {
  const re = /new\s+BasicMessageChannel\s*<[^<>]*>\s*\(\s*[^,()]+,\s*([A-Za-z_$][A-Za-z0-9_.$]*)\s*,/g;
  let n = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    n += 1;
    if (re.lastIndex === m.index) re.lastIndex += 1;
  }
  return n;
}

/**
 * ArkTS 侧是否出现 Pigeon 生成物特征（纯函数）。
 * 第七轮实测：wakelock_plus_ohos 的 lib 只有一个空 dart 文件，Pigeon 的
 * Dart 声明实际在 wakelock_plus_platform_interface/messages.g.dart；
 * 实现包的 ohos/.../WakelockApi.ets 才是 Pigeon 生成的动态注册。
 * 只看「实现包 lib 下有无 .g.dart」会把这类插件整包判成 not-pigeon（漏检）。
 */
export function isPigeonGeneratedArkts(src) {
  const s = String(src ?? '');
  return /Generated (class|code) from Pigeon|wrapError\s*\(/.test(s)
    || (/\bFlutterError\b/.test(s) && /BasicMessageChannel/.test(s));
}

/** 差集计算：返回按字典序排好的两个列表。 */
export function diffChannels(dartList, arktsList) {
  const dart = new Set(dartList);
  const arkts = new Set(arktsList);
  return {
    missingRegistration: [...dart].filter((c) => !arkts.has(c)).sort(),
    orphanRegistration: [...arkts].filter((c) => !dart.has(c)).sort(),
  };
}

/**
 * 单包 verdict 归类（纯函数）。
 * Dart 侧一条都提取不到、ArkTS 侧却有注册时，不能判 orphan —— 差集此时证明不了
 * 「没人调」，只证明「Dart 侧通道名不是静态字面量」（拼接/反射/未知 Pigeon 版本）。
 * 这类情况标 inconclusive 交人工，不许伪装成缺陷，也不许伪装成 clean。
 */
export function classifyAuditVerdict(
  dartCount, arktsCount, diff, dynamicCount = 0, pigeonGenerated = false) {
  if (dartCount === 0 && arktsCount === 0) {
    // 第七轮实测：实现包没有 Dart 声明，但 ArkTS 侧是 Pigeon 生成物（含动态注册）。
    // 此时 Dart 声明很可能在 federated 的 *_platform_interface 包里，
    // 判 not-pigeon 等于整包漏检，必须标 inconclusive 交人工跨包核对。
    return (dynamicCount > 0 || pigeonGenerated) ? 'inconclusive' : 'not-pigeon';
  }
  if (dartCount === 0) return 'inconclusive';
  // 存在动态注册时，缺失的通道可能正由变量注册补上；静态差集证明不了死代码。
  if (diff.missingRegistration.length > 0 && dynamicCount > 0) return 'inconclusive';
  if (diff.missingRegistration.length > 0) return 'dead-code';
  if (diff.orphanRegistration.length > 0) return 'orphan';
  return 'clean';
}

/** 单包审计：输入包目录，返回该包的审计结果（纯聚合，不写文件）。 */
export async function auditPluginDir(pluginDir) {
  const dartFiles = (await walk(path.join(pluginDir, 'lib'), {
    filter: (p) => p.endsWith('.g.dart'),
  })).sort();
  const arktsFiles = (await walk(path.join(pluginDir, 'ohos', 'src', 'main', 'ets'), {
    filter: (p) => p.endsWith('.ets'),
  })).sort();

  const dartSrc = (await Promise.all(dartFiles.map((f) => readText(f)))).join('\n');
  const arktsSrc = (await Promise.all(arktsFiles.map((f) => readText(f)))).join('\n');

  const dartChannels = collectDartPigeonChannels(dartSrc);
  const arktsChannels = collectArktsRegisteredChannels(arktsSrc);

  const dynamicCount = countDynamicArktsChannels(arktsSrc);
  const pigeonGenerated = isPigeonGeneratedArkts(arktsSrc);
  const diff = diffChannels(dartChannels, arktsChannels);
  const verdict = classifyAuditVerdict(
    dartChannels.length, arktsChannels.length, diff, dynamicCount, pigeonGenerated);

  return {
    verdict,
    dartChannels,
    arktsChannels,
    ...diff,
    evidence: {
      dartFiles: dartFiles.map((p) => path.relative(pluginDir, p)),
      arktsFiles: arktsFiles.map((p) => path.relative(pluginDir, p)),
      dartChannelCount: dartChannels.length,
      arktsRegisteredCount: arktsChannels.length,
      dynamicArktsRegistrations: dynamicCount,
      pigeonGeneratedArkts: pigeonGenerated,
      // 只在本包 Dart 声明缺失时给出归因，避免每包都堆无用提示。
      note: dartChannels.length === 0 && (dynamicCount > 0 || pigeonGenerated)
        ? 'ArkTS 侧存在 Pigeon 生成物/动态注册，但本包 lib 下没有 .g.dart：'
          + 'Dart 声明可能在 *_platform_interface 包内，静态差集不适用（P-25）'
        : undefined,
    },
  };
}

/**
 * pubspec 是否声明了 ohos 平台插件。纯函数。
 * 权威判据是 `flutter.plugin.platforms` 下的 `ohos:` 键，不是包名——
 * 第五轮实测：pub.dev 上的 path_provider_harmonyos / shared_preferences_harmonyos
 * 用 `_harmonyos` 后缀，按 `_ohos` 白名单扫描会整包漏检，连带 S2b 的 har 检查一起漏。
 */
export function declaresOhosPlatform(pubspecText) {
  const lines = String(pubspecText ?? '').split(/\r?\n/);
  let inPlugin = false;
  let platformsIndent = -1;
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = (line.match(/^\s*/) ?? [''])[0].length;
    const key = line.trim().split(':')[0];
    if (!inPlugin) {
      if (key === 'plugin' && line.trim().endsWith(':')) inPlugin = true;
      continue;
    }
    if (platformsIndent < 0) {
      if (key === 'platforms' && line.trim().endsWith(':')) platformsIndent = indent;
      continue;
    }
    // 缩进回到 platforms 同级或更浅 → platforms 块结束
    if (indent <= platformsIndent) { platformsIndent = -1; continue; }
    if (key === 'ohos') return true;
  }
  return false;
}

/** 命名后缀兜底：覆盖 pubspec 缺失/非标准声明的适配包。纯函数。 */
export function isOhosPluginName(name) {
  return /_(ohos|harmonyos)$/i.test(String(name ?? ''));
}

/** 从 .dart_tool/package_config.json 解析本地 ohos 适配包目录。 */
export function resolveLocalOhosPackages(cfgRaw, cfgDir) {
  let cfg;
  try { cfg = JSON.parse(cfgRaw); } catch { return []; }
  const out = [];
  for (const pkg of cfg.packages ?? []) {
    if (!pkg?.name || !pkg?.rootUri) continue;
    const uri = String(pkg.rootUri);
    const abs = uri.startsWith('file://')
      ? decodeURIComponent(uri.slice('file://'.length))
      : path.resolve(cfgDir, uri);
    let bySpec = false;
    try {
      bySpec = declaresOhosPlatform(readFileSync(path.join(abs, 'pubspec.yaml'), 'utf8'));
    } catch { /* 没有 pubspec / 目录不在磁盘上，退回命名兜底 */ }
    if (!bySpec && !isOhosPluginName(pkg.name)) continue;
    out.push({ name: pkg.name, dir: abs, by: bySpec ? 'platforms.ohos' : 'name-suffix' });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 自检（断言 + 负向单测）
// ─────────────────────────────────────────────────────────────

async function selfTest() {
  const results = [];
  const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

  // A1 ★ 死代码复现（FS-05 实测样本的抽象）：Dart 声明 3、ArkTS 只注册 2
  {
    const dart = [
      "final BasicMessageChannel<Object?> c1 = BasicMessageChannel<Object?>('dev.flutter.pigeon.FileSelectorApi.openFile', codec);",
      "final BasicMessageChannel<Object?> c2 = BasicMessageChannel<Object?>('dev.flutter.pigeon.FileSelectorApi.openFiles', codec);",
      "final BasicMessageChannel<Object?> c3 = BasicMessageChannel<Object?>('dev.flutter.pigeon.FileSelectorApi.getDirectoryPath', codec);",
    ].join('\n');
    const arkts = [
      'new BasicMessageChannel<ESObject>(binaryMessenger, "dev.flutter.pigeon.FileSelectorApi.openFile", codec);',
      'new BasicMessageChannel<ESObject>(messenger, \'dev.flutter.pigeon.FileSelectorApi.openFiles\', codec);',
    ].join('\n');
    const diff = diffChannels(collectDartPigeonChannels(dart), collectArktsRegisteredChannels(arkts));
    push('A1', 'Dart 声明但 ArkTS 未注册 → dead-code（getDirectoryPath 差集必须命中）',
      diff.missingRegistration.length === 1
      && diff.missingRegistration[0] === 'dev.flutter.pigeon.FileSelectorApi.getDirectoryPath'
      && diff.orphanRegistration.length === 0,
      JSON.stringify(diff));
  }

  // A2 反向差集：ArkTS 注册了没人调的通道 → orphan
  {
    const dart = "BasicMessageChannel<Object?>('dev.flutter.pigeon.Api.a', codec);";
    const arkts = 'new BasicMessageChannel<ESObject>(m, "dev.flutter.pigeon.Api.a", codec);'
      + '\nnew BasicMessageChannel<ESObject>(m, "dev.flutter.pigeon.Api.ghost", codec);';
    const diff = diffChannels(collectDartPigeonChannels(dart), collectArktsRegisteredChannels(arkts));
    push('A2', 'ArkTS 注册了 Dart 没声明的通道 → orphan',
      diff.orphanRegistration.length === 1
      && diff.orphanRegistration[0] === 'dev.flutter.pigeon.Api.ghost'
      && diff.missingRegistration.length === 0,
      JSON.stringify(diff));
  }

  // A3 两侧完全匹配 → clean
  {
    const dart = "BasicMessageChannel<Object?>('dev.flutter.pigeon.Api.a', codec);";
    const arkts = 'new BasicMessageChannel<Object?>(m, "dev.flutter.pigeon.Api.a", codec);';
    const diff = diffChannels(collectDartPigeonChannels(dart), collectArktsRegisteredChannels(arkts));
    push('A3', '两侧匹配必须判 clean（不许为了出报告硬造差异）',
      diff.missingRegistration.length === 0 && diff.orphanRegistration.length === 0,
      JSON.stringify(diff));
  }

  // A4 负向：方法体/注释里提到通道名不算注册
  {
    const dart = "BasicMessageChannel<Object?>('dev.flutter.pigeon.Api.a', codec);";
    const arkts = [
      '// dev.flutter.pigeon.Api.a',
      'Log.d(TAG, "channel dev.flutter.pigeon.Api.a");',
      'const ch = "dev.flutter.pigeon.Api.a";',
    ].join('\n');
    const arktsChannels = collectArktsRegisteredChannels(arkts);
    const diff = diffChannels(collectDartPigeonChannels(dart), arktsChannels);
    push('A4', '非构造调用处的通道名不得计为注册（否则死代码永远漏报）',
      arktsChannels.length === 0 && diff.missingRegistration.length === 1,
      JSON.stringify({ arktsChannels, diff }));
  }

  // A5 非 Pigeon 通道（MethodChannel 风格）不进任何集合
  {
    const dart = "MethodChannel('com.example/native');";
    const arkts = 'new MethodChannel(m, "com.example/native");';
    const dartChannels = collectDartPigeonChannels(dart);
    const arktsChannels = collectArktsRegisteredChannels(arkts);
    push('A5', '非 dev.flutter.pigeon. 前缀的通道不参与审计',
      dartChannels.length === 0 && arktsChannels.length === 0,
      JSON.stringify({ dartChannels, arktsChannels }));
  }

  // A6 单引号 + 泛型跨行的构造调用也要能匹配
  {
    const arkts = [
      'const channel: BasicMessageChannel<ESObject> = new BasicMessageChannel<ESObject>(',
      '  binaryMessenger,',
      "  'dev.flutter.pigeon.Api.multi',",
      '  codec);',
    ].join('\n');
    const arktsChannels = collectArktsRegisteredChannels(arkts);
    push('A6', '跨行 + 单引号的构造调用也要能提取',
      arktsChannels.length === 1 && arktsChannels[0] === 'dev.flutter.pigeon.Api.multi',
      JSON.stringify(arktsChannels));
  }

  // A7 声明判据：命中 platforms.ohos；负向——只有 android/ios 的主包、
  //    以及 dependencies 里恰好叫 ohos 的包，都不得误收
  {
    const impl = [
      'name: demo_harmonyos', 'flutter:', '  plugin:', '    platforms:',
      '      ohos:', '        pluginClass: DemoPlugin',
    ].join('\n');
    const mainPkg = [
      'name: demo', 'flutter:', '  plugin:', '    platforms:',
      '      android:', '        package: com.example.demo',
      '      ios:', '        pluginClass: DemoPlugin',
    ].join('\n');
    const decoy = mainPkg + '\ndependencies:\n    ohos: ^1.0.0\n';
    push('A7', 'platforms.ohos 是权威判据；主包与 dependencies 同名键不得误收',
      declaresOhosPlatform(impl) && !declaresOhosPlatform(mainPkg)
      && !declaresOhosPlatform(decoy),
      JSON.stringify({ impl: declaresOhosPlatform(impl), main: declaresOhosPlatform(mainPkg), decoy: declaresOhosPlatform(decoy) }));
  }

  // A8 命名兜底：_harmonyos / _ohos 收，普通包名不收
  {
    push('A8', '_harmonyos 后缀必须识别，普通包名不得靠猜',
      isOhosPluginName('path_provider_harmonyos') && isOhosPluginName('url_launcher_ohos')
      && !isOhosPluginName('path_provider') && !isOhosPluginName('flutter_ohos_sdk'),
      JSON.stringify(['path_provider_harmonyos', 'url_launcher_ohos', 'path_provider', 'flutter_ohos_sdk'].map(isOhosPluginName)));
  }

  // A9 端到端：package_config 里声明型/后缀型都进，主包与普通包不进
  {
    // 用唯一目录避免并发污染
    const root = path.join(os.tmpdir(), `fo-audit-${process.pid}-${Date.now()}`);
    try {
      const put = (name, pub) => {
        const d = path.join(root, name);
        mkdirSync(d, { recursive: true });
        if (pub !== null) writeFileSync(path.join(d, 'pubspec.yaml'), pub);
      };
      put('by_spec', 'flutter:\n  plugin:\n    platforms:\n      ohos:\n        pluginClass: X\n');
      put('suffix_harmonyos', null);
      put('main_pkg', 'flutter:\n  plugin:\n    platforms:\n      android:\n        package: a.b\n');
      put('plain', null);
      const cfg = { packages: ['by_spec', 'suffix_harmonyos', 'main_pkg', 'plain']
        .map((n) => ({ name: n, rootUri: n })) };
      const got = resolveLocalOhosPackages(JSON.stringify(cfg), root).map((p) => p.name).sort();
      push('A9', '端到端：声明型 + _harmonyos 都收，主包/普通包不收（含负向）',
        JSON.stringify(got) === JSON.stringify(['by_spec', 'suffix_harmonyos']),
        JSON.stringify(got));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // A10 Pigeon v24 的 $messageChannelSuffix 插值必须归集为基础通道名（负向：不得误报 orphan）
  {
    const dart = [
      "'dev.flutter.pigeon.Api.setBool$pigeonVar_messageChannelSuffix'",
      "'dev.flutter.pigeon.Api.setString$pigeonVar_messageChannelSuffix'",
      "'dev.flutter.pigeon.Api.getString'",
    ].join('\n');
    const arkts = [
      'new BasicMessageChannel<ESObject>(m, "dev.flutter.pigeon.Api.setBool", codec);',
      'new BasicMessageChannel<ESObject>(m, "dev.flutter.pigeon.Api.setString", codec);',
      'new BasicMessageChannel<ESObject>(m, "dev.flutter.pigeon.Api.getString", codec);',
    ].join('\n');
    const got = collectDartPigeonChannels(dart);
    const diff = diffChannels(got, collectArktsRegisteredChannels(arkts));
    push('A10', '带 $messageChannelSuffix 插值的字面量按基础名归集，且两侧差集为空',
      got.length === 3 && got.includes('dev.flutter.pigeon.Api.setBool')
      && diff.missingRegistration.length === 0 && diff.orphanRegistration.length === 0,
      JSON.stringify({ got, diff }));
  }

  // A11 负向：Dart 提取不到任何通道时判 inconclusive，不许伪装成缺陷或 clean
  {
    const orphanDiff = { missingRegistration: [], orphanRegistration: ['dev.flutter.pigeon.Api.ghost'] };
    const zero = classifyAuditVerdict(0, 1, orphanDiff);
    const normal = classifyAuditVerdict(2, 1, orphanDiff);
    const none = classifyAuditVerdict(0, 0, { missingRegistration: [], orphanRegistration: [] });
    push('A11', 'Dart 0 声明判 inconclusive；正常 orphan / not-pigeon 判定不被破坏',
      zero === 'inconclusive' && normal === 'orphan' && none === 'not-pigeon',
      JSON.stringify({ zero, normal, none }));
  }

  // A12 动态注册识别：变量通道名算动态，字符串字面量不算
  {
    const dyn = 'const c = new BasicMessageChannel<Object>(binaryMessenger, channelName, codec);';
    const lit = 'const c = new BasicMessageChannel<Object>(binaryMessenger, "dev.flutter.pigeon.Api.a", codec);';
    push('A12', 'ArkTS 变量通道名必须计为动态注册，字面量注册不得误计',
      countDynamicArktsChannels(dyn) === 1 && countDynamicArktsChannels(lit) === 0,
      JSON.stringify({ dyn: countDynamicArktsChannels(dyn), lit: countDynamicArktsChannels(lit) }));
  }

  // A13 动态注册存在时不得把静态差集的缺失判成 dead-code（负向：无动态仍判死代码）
  {
    const diff = { missingRegistration: ['dev.flutter.pigeon.Api.asyncFoo'], orphanRegistration: [] };
    const withDyn = classifyAuditVerdict(3, 1, diff, 15);
    const noDyn = classifyAuditVerdict(3, 1, diff, 0);
    push('A13', '有动态注册 → inconclusive；无动态注册 → dead-code（原判据不回退）',
      withDyn === 'inconclusive' && noDyn === 'dead-code',
      JSON.stringify({ withDyn, noDyn }));
  }

  // A14 第七轮实测：Pigeon 的 Dart 声明在 *_platform_interface 包（实现包 lib 为空）
  //      → 实现包 ArkTS 仍是 Pigeon 生成物，必须判 inconclusive，不许漏检成 not-pigeon
  {
    const src = [
      '/* Generated class from Pigeon that represents data sent in messages. */',
      'const c = new BasicMessageChannel<Object>(binaryMessenger, channelName, codec);',
    ].join('\n');
    const dyn = countDynamicArktsChannels(src);
    const gen = isPigeonGeneratedArkts(src);
    const v = classifyAuditVerdict(0, 0,
      { missingRegistration: [], orphanRegistration: [] }, dyn, gen);
    push('A14', 'Dart 声明跨包 + ArkTS Pigeon 动态注册 → inconclusive（不得判 not-pigeon）',
      gen && dyn === 1 && v === 'inconclusive', JSON.stringify({ gen, dyn, v }));
  }

  // A15 负向：纯 MethodChannel/EventChannel 插件仍须判 not-pigeon，不许把噪声也拉成 inconclusive
  {
    const src = [
      'new MethodChannel(messenger, "dev.fluttercommunity.plus/sensors/method");',
      'new EventChannel(messenger, "dev.fluttercommunity.plus/sensors/accelerometer");',
    ].join('\n');
    const v = classifyAuditVerdict(0, 0,
      { missingRegistration: [], orphanRegistration: [] }, 0, isPigeonGeneratedArkts(src));
    push('A15', '纯 MethodChannel/EventChannel 插件仍判 not-pigeon（原判据不回退）',
      !isPigeonGeneratedArkts(src) && v === 'not-pigeon', JSON.stringify({ v }));
  }

  const failed = results.filter((r) => !r.pass);
  await emit({
    schema: 'flutter-ohos-expert/plugin-audit-selftest@1',
    ok: failed.length === 0,
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    failures: failed.map((r) => r.assertion),
    results,
  }, { exitCode: failed.length === 0 ? 0 : 1 });
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

async function mainFn() {
  if (process.argv.includes('--self-test')) return selfTest();

  const args = parseArgs();
  const projectDir = path.resolve(args.project ?? process.cwd());
  const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
  const cfgRaw = await readText(cfgPath);
  if (!cfgRaw) {
    await emit({
      schema: 'flutter-ohos-expert/plugin-audit@1',
      ok: false,
      error: {
        code: 'NO_PACKAGE_CONFIG',
        message: `未找到 ${cfgPath} —— 先跑 flutter pub get`,
      },
    }, { exitCode: 2 });
    return;
  }

  const pkgList = resolveLocalOhosPackages(cfgRaw, path.dirname(cfgPath));
  const plugins = [];
  for (const pkg of pkgList) {
    if (!(await isDir(pkg.dir))) {
      plugins.push({ name: pkg.name, dir: pkg.dir, verdict: 'dir-missing', evidence: { note: 'package_config 指向的目录不存在' } });
      continue;
    }
    const r = await auditPluginDir(pkg.dir);
    plugins.push({ name: pkg.name, dir: pkg.dir, ...r });
  }

  const audited = plugins.filter((p) => p.verdict !== 'not-pigeon' && p.verdict !== 'dir-missing');
  const dead = plugins.filter((p) => p.verdict === 'dead-code');
  const orphans = plugins.filter((p) => p.verdict === 'orphan');
  const inconclusive = plugins.filter((p) => p.verdict === 'inconclusive');

  await emit({
    schema: 'flutter-ohos-expert/plugin-audit@1',
    ok: dead.length === 0,
    generatedAt: new Date().toISOString(),
    project: projectDir,
    summary: {
      total: plugins.length,
      pigeonAudited: audited.length,
      deadCode: dead.length,
      orphan: orphans.length,
      inconclusive: inconclusive.length,
      notPigeon: plugins.length - audited.length,
    },
    verdict: dead.length > 0 ? 'dead-code'
      : orphans.length > 0 ? 'orphan'
        : inconclusive.length > 0 ? 'inconclusive' : 'clean',
    blockers: dead.map((p) => ({
      plugin: p.name,
      channels: p.missingRegistration,
      message: `${p.name} 有 ${p.missingRegistration.length} 个 Pigeon 通道在 Dart 侧声明、ArkTS 侧 setup() 未注册 —— 调用必得 channel-error（死代码）`,
    })),
    plugins,
    evidence: {
      packageConfig: cfgPath,
      method: 'dart lib/**/*.g.dart 声明集合 − ohos/src/main/ets/**/*.ets 构造注册集合',
    },
  }, {
    outPath: path.join(projectDir, '.flutter-ohos', ARTIFACTS.pluginAudit),
    exitCode: dead.length === 0 ? 0 : 1,
  });
}

// 仅在作为入口脚本运行时执行；被 import 时（S2b 预检复用 resolveLocalOhosPackages）不产生副作用。
// 判据：process.argv[1] 指向本文件。
const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) main('plugin-audit', mainFn);
