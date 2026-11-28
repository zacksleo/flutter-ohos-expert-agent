#!/usr/bin/env node
/**
 * macOS/全平台 Flutter OHOS SDK 自愈：
 *   1. `SemanticsRole.slider` 穷尽匹配（3.50.0+ohos-1.0.0 实测编译失败）
 *   2. `dart-sdk-url.ohos` 里 `%252B` 双重编码（AtomGit 路由要求 `%2B`）
 *   3. `flutter precache --ohos` 补齐三档 OHOS 引擎 har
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
 * 修法就是补一行 `_unimplemented`（与新版本上游一致），不动其它分支。
 *
 * @returns {{changed:boolean,text:string,status:string}}
 */
export function patchSemanticsRoleSlider(text) {
  const src = String(text ?? '');
  if (/SemanticsRole\.slider\s*=>/.test(src)) return { changed: false, text: src, status: 'already-patched' };
  const m = /^([ \t]*)SemanticsRole\.dragHandle => _unimplemented,[ \t]*$/m.exec(src);
  if (!m) return { changed: false, text: src, status: 'anchor-not-found' };
  const indent = m[1];
  return {
    changed: true,
    text: src.replace(m[0], `${indent}SemanticsRole.slider => _unimplemented,\n${m[0]}`),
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
      const fix = patchSemanticsRoleSlider(text);
      let backup = null;
      if (fix.changed && doApply) {
        backup = await backupFile(file, sdkRoot);
        await writeFile(file, fix.text, 'utf8');
        applied.push({ id: 'F1', action: 'patched', file, backup });
      }
      checks.push({
        id: 'F1',
        title: 'SemanticsRole.slider 穷尽匹配',
        status: fix.changed ? (doApply ? 'pass' : 'fail') : (fix.status === 'already-patched' ? 'pass' : 'skip'),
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

  // F3 三档 har（应用 F2 后再 precache）
  let artifacts = await ohosArtifactStatus(sdkRoot);
  if (doApply && (!artifacts.complete || applied.some((a) => a.id === 'F2'))) {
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
  checks.push({
    id: 'F3',
    title: 'OHOS 三档 har 完整',
    status: artifacts.complete ? 'pass' : 'fail',
    critical: !artifacts.complete,
    evidence: [
      `sdkRoot=${sdkRoot}`,
      `missing=${artifacts.missing.map((m) => m.path).join(' | ') || '(none)'}`,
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
    push('S1', 'SemanticsRole.slider：旧形状补一行；二次幂等；无锚点不臆造（负向）',
      once.changed && once.text.includes('SemanticsRole.slider => _unimplemented,')
      && !twice.changed && twice.status === 'already-patched'
      && !missing.changed && missing.status === 'anchor-not-found',
      `once=${once.status} twice=${twice.status} missing=${missing.status}`);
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
