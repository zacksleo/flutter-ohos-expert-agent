#!/usr/bin/env node
/**
 * macOS/全平台 Flutter OHOS SDK 自愈：
 *   1. `SemanticsRole.slider` 穷尽匹配（3.50.0+ohos-1.0.0 实测编译失败）
 *   2. `dart-sdk-url.ohos` 里 `%252B` 双重编码（AtomGit 路由要求 `%2B`）
 *   3. `flutter precache --ohos` 补齐缺失的 debug/release OHOS 引擎 har（profile 可选）
 *
 * 这个脚本只改 **Flutter SDK**，不改目标工程。默认 `--check` 只读；
 * 只有显式 `--apply` 才写文件/下载工件，并先把被改文件备份到
 * `<sdk>/.flutter-ohos-backups/`。
 *
 * 用法：
 *   node scripts/fix_flutter_sdk.mjs [--project <dir>] [--flutter <bin>] [--check|--apply]
 *   node scripts/fix_flutter_sdk.mjs --self-test
 */

import path from 'node:path';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import {
  emit, isCliEntry, main, parseArgs, readJson, readText, resolveFlutter, run, ohosArtifactStatus,
} from './shared/utils.mjs';

const SEMANTICS_REL = 'packages/flutter/lib/src/semantics/semantics.dart';
const URL_CONFIG_REL = 'bin/internal/dart-sdk-url.ohos';

/**
 * 给 `switch (node.role)` 补 `SemanticsRole.slider`。
 *
 * 3.50.0+ohos-1.0.0 的 framework 里留了 `TODO(ohos): [SemanticsRole.slider]`，
 * 但新 engine 的 `dart:ui` 已包含 slider，Dart 3.14 的穷尽 switch 直接报
 * `The type 'SemanticsRole' is not exhaustively matched ... 'SemanticsRole.slider'`。
 * 修法是补一行 `_noCheckRequired`（与 3.50.0+ohos-1.1.0…1.3.2 一致），不动其它分支。
 *
 * ★ 不能用 `_unimplemented`：它返回 FlutterError，而 `_checkSemanticsData` 在
 *   assert 里直接 `throw error` —— debug / `flutter test -d` 下任何 slider 语义
 *   节点都会抛异常（release 不触发）。旧版本脚本曾补 `_unimplemented`，这里一并
 *   改回 `_noCheckRequired`，避免已修过的机器继续带着这个雷。
 *
 * `hasSliderMember` 必须来自 SDK 的 `dart:ui` engine 源码：3.44.9 等旧版本
 * 根本没有 `SemanticsRole.slider`，此时补分支会得到 `Member not found: 'slider'`。
 * 只有确认 engine 枚举含 slider、framework 的穷尽 switch 漏了它时才补。
 *
 * @returns {{changed:boolean,text:string,status:string}}
 */
export function patchSemanticsRoleSlider(text, { hasSliderMember = true } = {}) {
  const src = String(text ?? '');
  // 旧版脚本留下的 `_unimplemented` 必须重写成 `_noCheckRequired`（即使 slider 行已存在）。
  // ★ 不能要求整行精确匹配：行尾带注释（`// old patch`）时旧正则匹配不到，
  //   会掉进下面的 already-patched 分支 → doctor 误判 pass（评审 P3）。
  //   只替换 `SemanticsRole.slider => _unimplemented` 这一小段，保留缩进与尾注释。
  const legacy = /SemanticsRole\.slider\s*=>\s*_unimplemented\b/;
  if (legacy.test(src)) {
    return {
      changed: true,
      text: src.replace(/SemanticsRole\.slider\s*=>\s*_unimplemented\b/g, 'SemanticsRole.slider => _noCheckRequired'),
      status: 'replaced-unimplemented',
    };
  }
  if (/SemanticsRole\.slider\s*=>/.test(src)) return { changed: false, text: src, status: 'already-patched' };
  if (hasSliderMember === false) return { changed: false, text: src, status: 'not-required' };
  const m = /^([ \t]*)SemanticsRole\.dragHandle => _unimplemented,[ \t]*$/m.exec(src);
  if (!m) return { changed: false, text: src, status: 'anchor-not-found' };
  const indent = m[1];
  return {
    changed: true,
    text: src.replace(m[0], `${indent}SemanticsRole.slider => _noCheckRequired,\n${m[0]}`),
    status: 'patched',
  };
}

/**
 * 把 tag 含 `+` 时的 `%252B` 改成 `%2B`。
 * 负向：版本不含 `+` 或文本已用 `%2B` 时不得改（避免误伤旧 tag）。
 *
 * @returns {{changed:boolean,text:string,status:string,count:number}}
 */
export function patchDartSdkUrlEncoding(text, version) {
  const src = String(text ?? '');
  if (!String(version ?? '').includes('+')) return { changed: false, text: src, status: 'no-plus', count: 0 };
  const count = (src.match(/%252B/g) || []).length;
  if (!count) return { changed: false, text: src, status: 'already-single-encoded', count: 0 };
  return { changed: true, text: src.replace(/%252B/g, '%2B'), status: 'patched', count };
}

async function backupFile(file, sdkRoot) {
  const dir = path.join(sdkRoot, '.flutter-ohos-backups');
  await mkdir(dir, { recursive: true });
  const dest = path.join(dir, `${path.basename(file)}.${Date.now()}.bak`);
  await copyFile(file, dest);
  return dest;
}

async function inspect({ flutterPath, sdkRoot, doApply }) {
  const versionJson = await readJson(path.join(sdkRoot, 'bin', 'cache', 'flutter.version.json'));
  const version = versionJson.value?.frameworkVersion ?? null;
  const checks = [];
  const applied = [];

  // F1 SemanticsRole.slider
  {
    const file = path.join(sdkRoot, SEMANTICS_REL);
    const text = await readText(file);
    if (text == null) {
      checks.push({ id: 'F1', title: 'SemanticsRole.slider 穷尽匹配', status: 'skip', file, evidence: '文件不存在（非 Flutter framework 布局？）' });
    } else {
      // 版本分流：旧 SDK 的 dart:ui 可能没有 slider 枚举成员；无成员时不需要补分支。
      const engineSemantics = await readText(path.join(sdkRoot, 'bin/cache/pkg/sky_engine/lib/ui/semantics.dart'));
      const enumBody = engineSemantics == null
        ? null
        : /enum\s+SemanticsRole\s*\{([\s\S]*?)\n\}/.exec(engineSemantics)?.[1] ?? null;
      const hasSliderMember = enumBody == null ? true : /\bslider\b/.test(enumBody);
      const fix = patchSemanticsRoleSlider(text, { hasSliderMember });
      let backup = null;
      if (fix.changed && doApply) {
        backup = await backupFile(file, sdkRoot);
        await writeFile(file, fix.text, 'utf8');
        applied.push({ id: 'F1', action: 'patched', file, backup });
      }
      checks.push({
        id: 'F1',
        title: 'SemanticsRole.slider 穷尽匹配',
        status: fix.changed ? (doApply ? 'pass' : 'fail') : (fix.status === 'already-patched' || fix.status === 'not-required' ? 'pass' : 'skip'),
        critical: fix.changed && !doApply,
        file,
        backup,
        evidence: fix.status === 'anchor-not-found'
          ? '未找到 `SemanticsRole.dragHandle => _unimplemented,` 锚点；可能已是新版本，手动确认'
          : `status=${fix.status}${backup ? ` backup=${backup}` : ''}`,
      });
    }
  }

  // F2 URL 双重编码
  {
    const file = path.join(sdkRoot, URL_CONFIG_REL);
    const text = await readText(file);
    if (text == null) {
      checks.push({ id: 'F2', title: 'OHOS 工件 URL 编码', status: 'skip', file, evidence: 'dart-sdk-url.ohos 不存在' });
    } else {
      const fix = patchDartSdkUrlEncoding(text, version);
      let backup = null;
      if (fix.changed && doApply) {
        backup = await backupFile(file, sdkRoot);
        await writeFile(file, fix.text, 'utf8');
        applied.push({ id: 'F2', action: 'patched', file, backup, replacements: fix.count });
      }
      checks.push({
        id: 'F2',
        title: 'OHOS 工件 URL 编码',
        status: fix.changed ? (doApply ? 'pass' : 'fail') : 'pass',
        critical: fix.changed && !doApply,
        file,
        backup,
        evidence: `version=${version ?? '(unknown)'} status=${fix.status} replacements=${fix.count}`,
      });
    }
  }

  // F3 引擎 har（应用 F2 后再 precache）
  // ★ 只在 debug/release 缺失时 precache；profile 可选，缺它不触发一次全量下载。
  let artifacts = await ohosArtifactStatus(sdkRoot);
  if (doApply && (!artifacts.criticalComplete || applied.some((a) => a.id === 'F2'))) {
    const pre = await run(flutterPath, ['precache', '--ohos'], { timeoutMs: 600_000 });
    applied.push({
      id: 'F3',
      action: 'precache',
      command: [flutterPath, 'precache', '--ohos'],
      exitCode: pre.code,
      stdout: String(pre.stdout ?? '').slice(-1500),
      stderr: String(pre.stderr ?? '').slice(-1500),
    });
    artifacts = await ohosArtifactStatus(sdkRoot);
  }
  // ★ 按用途分级：debug（flutter test）与 release（build hap）缺了才 critical；
  //   profile 流水线从不使用，缺了只 warn，不把能 build+test 的 SDK 判成不可用。
  //   ARM64 / x64 任一族齐全即算该档存在（HarmonyOS x64 PC 下载的是 ohos-x64-*）。
  const criticalMissing = artifacts.missingCritical ?? [];
  const optionalMissing = artifacts.missingOptional ?? [];
  checks.push({
    id: 'F3',
    title: 'OHOS 引擎 har 完整（debug/release 必需，profile 可选）',
    status: criticalMissing.length ? 'fail' : (optionalMissing.length ? 'warn' : 'pass'),
    critical: criticalMissing.length > 0,
    evidence: [
      `sdkRoot=${sdkRoot}`,
      `missingCritical=${criticalMissing.map((m) => m.mode).join(' | ') || '(none)'}`,
      `missingOptional=${optionalMissing.map((m) => m.mode).join(' | ') || '(none)'}`,
      `brokenUrls=${artifacts.brokenUrls.length}`,
    ].join('\n'),
  });

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, version, checks, applied };
}

export async function runFixSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  {
    const src = [
      '      SemanticsRole.progressBar => _semanticsProgressBar,',
      '      // TODO(ohos): [SemanticsRole.slider] is not yet present',
      '      SemanticsRole.dragHandle => _unimplemented,',
    ].join('\n');
    const once = patchSemanticsRoleSlider(src);
    const twice = patchSemanticsRoleSlider(once.text);
    const missing = patchSemanticsRoleSlider('const x = 1;\n');
    const notRequired = patchSemanticsRoleSlider(src, { hasSliderMember: false });
    // 旧版脚本补过 `_unimplemented` 的机器必须能自愈；这条是负向回归锁。
    const legacySrc = '      SemanticsRole.slider => _unimplemented,\n';
    const legacy = patchSemanticsRoleSlider(legacySrc);
    // 行尾带注释也必须识别（上一版整行正则的漏网形态）。
    const legacyCommentSrc = '      SemanticsRole.slider => _unimplemented, // old patch\n';
    const legacyComment = patchSemanticsRoleSlider(legacyCommentSrc);
    push('S1', 'SemanticsRole.slider：补 `_noCheckRequired`（不得是 `_unimplemented`）；旧补丁可自愈；二次幂等；无锚点不臆造（负向）',
      once.changed && once.text.includes('SemanticsRole.slider => _noCheckRequired,')
      && !once.text.includes('SemanticsRole.slider => _unimplemented')
      && legacy.changed && legacy.status === 'replaced-unimplemented'
      && legacy.text.includes('SemanticsRole.slider => _noCheckRequired,')
      && legacyComment.changed && legacyComment.status === 'replaced-unimplemented'
      && legacyComment.text.includes('SemanticsRole.slider => _noCheckRequired, // old patch')
      && !twice.changed && twice.status === 'already-patched'
      && !missing.changed && missing.status === 'anchor-not-found'
      && !notRequired.changed && notRequired.status === 'not-required',
      `once=${once.status} legacy=${legacy.status} twice=${twice.status} missing=${missing.status} noEngineSlider=${notRequired.status}`);
  }

  {
    const broken = 'url:https://x/3.50.0%252Bohos-1.0.0/a.zip\nurl2:https://x/3.50.0%252Bohos-1.0.0/b.zip\n';
    const fixed = patchDartSdkUrlEncoding(broken, '3.50.0+ohos-1.0.0');
    const noPlus = patchDartSdkUrlEncoding(broken, '3.47.9-ohos-1.0.0');
    const already = patchDartSdkUrlEncoding('url:https://x/3.50.0%2Bohos-1.0.0/a.zip\n', '3.50.0+ohos-1.0.0');
    push('S2', 'URL 编码：版本含 + 时 %252B→%2B；不含 + 或已单层编码不得改（负向）',
      fixed.changed && fixed.count === 2 && !fixed.text.includes('%252B')
      && !noPlus.changed && !already.changed && already.status === 'already-single-encoded',
      `fixed=${fixed.count} noPlus=${noPlus.status} already=${already.status}`);
  }

  return cases;
}

async function cli() {
  const args = parseArgs();
  if (args['self-test']) {
    const cases = await runFixSelfTest();
    const failed = cases.filter((c) => !c.pass);
    await emit({
      schema: 'flutter-ohos-expert/fix-flutter-sdk-selftest@1',
      ok: failed.length === 0,
      assertions: cases.length,
      pass: cases.length - failed.length,
      fail: failed.length,
      failures: failed,
      results: cases,
    }, { exitCode: failed.length === 0 ? 0 : 1 });
    return failed.length === 0 ? 0 : 1;
  }

  const doApply = args.apply === true || args.apply === 'true';
  const projectDir = path.resolve(args.project ?? '.');
  let f;
  if (args.flutter) {
    const raw = path.resolve(String(args.flutter));
    // 允许传 PATH 里的 symlink（macOS Homebrew/flutter 常见）；按真实文件反推 SDK 根。
    const real = await realpath(raw).catch(() => raw);
    f = { path: real, sdkRoot: path.dirname(path.dirname(real)), source: 'cli' };
  } else {
    f = await resolveFlutter({ cwd: projectDir });
  }
  if (!f.path || !f.sdkRoot) {
    await emit({
      schema: 'flutter-ohos-expert/fix-flutter-sdk@1',
      ok: false,
      error: { message: '找不到 Flutter SDK；传 --flutter <bin/flutter> 或先修 env.flutter.bin' },
    }, { exitCode: 2 });
    return 2;
  }

  const result = await inspect({ flutterPath: f.path, sdkRoot: f.sdkRoot, doApply });
  await emit({
    schema: 'flutter-ohos-expert/fix-flutter-sdk@1',
    ok: result.ok,
    mode: doApply ? 'apply' : 'check',
    flutter: { path: f.path, sdkRoot: f.sdkRoot, source: f.source, version: result.version },
    checks: result.checks,
    applied: result.applied,
    nextAction: result.ok
      ? 'SDK 自检通过；可重跑 build.mjs / e2e_probe.mjs'
      : `确认后执行：node ${import.meta.filename} --project ${projectDir} --apply`,
  }, { exitCode: result.ok ? 0 : 1 });
  return result.ok ? 0 : 1;
}

if (isCliEntry(import.meta.url)) {
  await main('fix-flutter-sdk', cli);
}

export default { patchSemanticsRoleSlider, patchDartSdkUrlEncoding, runFixSelfTest };
