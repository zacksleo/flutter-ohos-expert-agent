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

/** Dart 侧：Pigeon 生成的 g.dart 里声明的全部通道名。 */
export function collectDartPigeonChannels(src) {
  const out = new Set();
  const re = /['"]dev\.flutter\.pigeon\.[A-Za-z0-9_.]+['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    out.add(m[0].slice(1, -1));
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

/** 差集计算：返回按字典序排好的两个列表。 */
export function diffChannels(dartList, arktsList) {
  const dart = new Set(dartList);
  const arkts = new Set(arktsList);
  return {
    missingRegistration: [...dart].filter((c) => !arkts.has(c)).sort(),
    orphanRegistration: [...arkts].filter((c) => !dart.has(c)).sort(),
  };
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

  const diff = diffChannels(dartChannels, arktsChannels);
  const verdict =
    dartChannels.length === 0 && arktsChannels.length === 0
      ? 'not-pigeon'
      : diff.missingRegistration.length > 0
        ? 'dead-code'
        : diff.orphanRegistration.length > 0
          ? 'orphan'
          : 'clean';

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
    },
  };
}

/** 从 .dart_tool/package_config.json 解析本地 `*_ohos` 适配包目录。 */
export function resolveLocalOhosPackages(cfgRaw, cfgDir) {
  let cfg;
  try { cfg = JSON.parse(cfgRaw); } catch { return []; }
  const out = [];
  for (const pkg of cfg.packages ?? []) {
    if (!pkg?.name || !pkg?.rootUri) continue;
    if (!pkg.name.endsWith('_ohos')) continue;
    const uri = String(pkg.rootUri);
    const abs = uri.startsWith('file://')
      ? decodeURIComponent(uri.slice('file://'.length))
      : path.resolve(cfgDir, uri);
    out.push({ name: pkg.name, dir: abs });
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
      notPigeon: plugins.length - audited.length,
    },
    verdict: dead.length > 0 ? 'dead-code' : orphans.length > 0 ? 'orphan' : 'clean',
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
