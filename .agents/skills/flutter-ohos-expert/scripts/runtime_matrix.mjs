#!/usr/bin/env node
/**
 * runtime_matrix.mjs — 运行时版本矩阵：校验 / 实测 / 匹配
 *
 * 两个问题分开回答，不混在一起：
 *   1. 这台机器上这个 Flutter 到底是哪个 Dart？        → `--probe`   （跑 flutter --version，读真实输出）
 *   2. 这个工程的 sdk/flutter 约束该换运行时还是换库？ → `--match`   （读 pubspec，对矩阵求交集）
 *
 * 用法：
 *   node runtime_matrix.mjs --validate
 *   node runtime_matrix.mjs --probe --flutter /path/to/flutter
 *   node runtime_matrix.mjs --match --pubspec ./pubspec.yaml [--flutter /path/to/flutter]
 *   node runtime_matrix.mjs --self-test
 *
 * 约束：纯 Node、不 spawn shell、结构化 JSON、每条判定带 evidence。
 */

import path from 'node:path';
import { readText, parseArgs, emit, run, isCliEntry, main } from './shared/utils.mjs';
import { parseSimpleYaml } from './shared/simple-yaml.mjs';
import {
  parseVersion, compareVersions, satisfies, allowedMajors, assessPubEnv, normalizeFrameworkVersion,
} from './shared/runtime-match.mjs';

const HERE = import.meta.dirname;
export const RUNTIMES_PATH = path.join(HERE, '..', 'references', 'runtimes.json');

/** 从 `flutter --version` 的原始输出里取版本号（不猜，找不到就 null）。 */
export function parseFlutterVersionOutput(stdout) {
  const text = String(stdout ?? '');
  const fw = text.match(/^Flutter\s+([0-9][^\s•]*)/m);
  const dart = text.match(/Dart\s+([0-9]+\.[0-9]+\.[0-9]+[^\s•]*)/);
  const rev = text.match(/Framework\s+•\s+revision\s+([0-9a-f]{6,})/);
  return {
    frameworkVersion: fw ? normalizeFrameworkVersion(fw[1]) : null,
    dartVersion: dart ? dart[1] : null,
    frameworkRevision: rev ? rev[1] : null,
  };
}

/** 只读 pubspec 的 environment 段。 */
export function readEnvFromPubspec(text) {
  let doc;
  try {
    doc = parseSimpleYaml(text);
  } catch {
    doc = null;
  }
  const env = doc?.environment;
  if (env && typeof env === 'object') {
    return { sdk: env.sdk ?? null, flutter: env.flutter ?? null };
  }
  // 退化路径：解析器没吃下这份 pubspec 时，逐行取 environment 块
  const out = { sdk: null, flutter: null };
  const lines = String(text ?? '').split(/\r?\n/);
  let inEnv = false;
  for (const line of lines) {
    if (/^environment:\s*$/.test(line)) { inEnv = true; continue; }
    if (inEnv && /^\S/.test(line)) break;
    if (!inEnv) continue;
    const m = line.match(/^\s+(sdk|flutter):\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

/** 结构校验：每条都要能指出出处，否则矩阵就是一张手抄表。 */
export function validateMatrix(doc) {
  const problems = [];
  const runtimes = Array.isArray(doc?.runtimes) ? doc.runtimes : [];
  if (doc?.schema !== 'flutter-ohos-expert/runtimes@1') problems.push({ code: 'BAD_SCHEMA', detail: String(doc?.schema) });
  if (!runtimes.length) problems.push({ code: 'EMPTY', detail: 'runtimes 为空' });
  const tags = new Set();
  for (const r of runtimes) {
    const tag = r.ohosTag ?? '(no tag)';
    if (!r.ohosTag) problems.push({ code: 'MISSING_TAG', detail: '存在没有 ohosTag 的行' });
    if (tags.has(tag)) problems.push({ code: 'DUP_TAG', detail: tag });
    tags.add(tag);
    if (!r.frameworkVersion || !parseVersion(r.frameworkVersion)) problems.push({ code: 'BAD_FRAMEWORK', detail: tag });
    if (r.dartVersion != null && !parseVersion(r.dartVersion)) problems.push({ code: 'BAD_DART', detail: `${tag}: ${r.dartVersion}` });
    if (r.dartVersion != null && !r.dartVersionEvidence) problems.push({ code: 'DART_UNSOURCED', detail: `${tag}: 有 dartVersion 却没有 dartVersionEvidence` });
    if (r.dartVersion == null && !r.toolsSdkConstraint) problems.push({ code: 'NO_FLOOR', detail: `${tag}: 既没 dartVersion 也没 toolsSdkConstraint` });
    if (r.dartVersion != null && r.toolsSdkConstraint && satisfies(r.dartVersion, r.toolsSdkConstraint) !== true) {
      problems.push({
        code: 'DART_BREAKS_TOOLS_CONSTRAINT',
        detail: `${tag}: Dart ${r.dartVersion} 不满足该 tag 的 tools 约束 ${r.toolsSdkConstraint}`,
      });
    }
    if (!r.flutterTestPins?.matcher || !r.flutterTestPins?.testApi) problems.push({ code: 'NO_PINS', detail: `${tag}: 缺 flutter_test 的 test_api/matcher 钉死值` });
    if (!r.pinsEvidence) problems.push({ code: 'PINS_UNSOURCED', detail: `${tag}: 缺 pinsEvidence` });
    if (!Array.isArray(r.apiLevelsVerified)) problems.push({ code: 'NO_API_FIELD', detail: `${tag}: apiLevelsVerified 缺失` });
    if (r.dartMajor != null && r.dartVersion != null && Number(String(r.dartVersion).split('.')[0]) !== r.dartMajor) {
      problems.push({ code: 'MAJOR_MISMATCH', detail: `${tag}: dartMajor=${r.dartMajor} 与 dartVersion=${r.dartVersion} 不一致` });
    }
  }
  // 按框架版本升序时，已核实的 Dart 版本不得倒退
  const sorted = [...runtimes].filter((r) => r.dartVersion).sort((a, b) => compareVersions(a.frameworkVersion, b.frameworkVersion));
  for (let i = 1; i < sorted.length; i += 1) {
    if (compareVersions(sorted[i].dartVersion, sorted[i - 1].dartVersion) < 0) {
      problems.push({ code: 'DART_NOT_MONOTONIC', detail: `${sorted[i - 1].ohosTag}(${sorted[i - 1].dartVersion}) > ${sorted[i].ohosTag}(${sorted[i].dartVersion})` });
    }
  }
  return { problems, count: runtimes.length };
}

export function runSelfTest() {
  const cases = [
    { name: '^3.11.0 接受 3.14.0 / 拒绝 3.10.0', got: [satisfies('3.14.0', '^3.11.0'), satisfies('3.10.0', '^3.11.0')], want: [true, false] },
    { name: 'Dart 2 约束拒绝 3.14.0、接受 2.19.6', got: [satisfies('3.14.0', '>=2.0.0-dev.68.0 <3.0.0'), satisfies('2.19.6', '>=2.0.0-dev.68.0 <3.0.0')], want: [false, true] },
    { name: '预发布 < 正式版（2.0.0-dev.68 < 2.0.0）', got: compareVersions('2.0.0-dev.68.0', '2.0.0') < 0, want: true },
    { name: 'build 元数据被忽略（0.12.16+1 == 0.12.16）', got: compareVersions('0.12.16+1', '0.12.16'), want: 0 },
    { name: '版本缺失返回 null，不得当 false', got: satisfies(null, '^3.0.0'), want: null },
    { name: 'allowedMajors 能从 Dart2 约束里认出主版本 2', got: allowedMajors('>=2.0.0-dev.68.0 <3.0.0'), want: [2] },
    {
      name: '当前运行时已满足约束 → library-swap-required（不许建议换运行时）',
      got: (() => {
        const a = assessPubEnv({
          env: { sdk: '^3.11.0', flutter: '^3.47.0' },
          current: { frameworkVersion: '3.50.0', dartVersion: '3.14.0', ohosTag: '3.50.0+ohos-1.3.2' },
          runtimes: [{ ohosTag: '3.47.9-ohos-1.0.0', frameworkVersion: '3.47.9', dartVersion: '3.13.4' }],
        });
        return [a.decision, a.candidates.length];
      })(),
      want: ['library-swap-required', 1],
    },
    {
      name: '当前不满足且矩阵有已核实候选 → runtime-switch-possible，候选按 Dart 降序',
      got: (() => {
        const a = assessPubEnv({
          env: { sdk: '>=3.12.0 <3.13.0' },
          current: { frameworkVersion: '3.50.0', dartVersion: '3.14.0', ohosTag: '3.50.0+ohos-1.3.2' },
          runtimes: [
            { ohosTag: 'A', frameworkVersion: '3.44.9', dartVersion: '3.12.2' },
            { ohosTag: 'B', frameworkVersion: '3.47.9', dartVersion: '3.13.4' },
          ],
        });
        return [a.decision, a.candidates.map((c) => c.ohosTag)];
      })(),
      want: ['runtime-switch-possible', ['A']],
    },
    {
      name: '只有 major 级候选 → needs-probe，并带上 probe 命令',
      got: (() => {
        const a = assessPubEnv({
          env: { sdk: '>=2.12.0 <3.0.0' },
          current: { frameworkVersion: '3.50.0', dartVersion: '3.14.0' },
          runtimes: [{ ohosTag: '3.7.12-ohos-1.1.7', frameworkVersion: '3.7.12', dartVersion: null, dartMajor: 2, probeCommand: 'bin/flutter --version' }],
        });
        return [a.decision, a.candidates[0]?.confidence, /flutter --version/.test(a.candidates[0]?.probeCommand ?? '')];
      })(),
      want: ['runtime-switch-needs-probe', 'major-only', true],
    },
    {
      name: '（负向）矩阵里一个都不满足 → runtime-unavailable，不许编造候选',
      got: (() => {
        const a = assessPubEnv({
          env: { sdk: '>=4.0.0 <5.0.0' },
          current: { frameworkVersion: '3.50.0', dartVersion: '3.14.0' },
          runtimes: [{ ohosTag: 'X', frameworkVersion: '3.50.0', dartVersion: '3.14.0' }],
        });
        return [a.decision, a.candidates.length];
      })(),
      want: ['runtime-unavailable', 0],
    },
    {
      name: '（负向）没声明 environment → unknown，不得猜',
      got: (() => {
        const a = assessPubEnv({ env: {}, current: { dartVersion: '3.14.0' }, runtimes: [] });
        return [a.decision, a.candidates.length];
      })(),
      want: ['unknown', 0],
    },
    {
      name: 'flutter 约束不满足也能触发切换（framework 3.29 < 3.44）',
      got: (() => {
        const a = assessPubEnv({
          env: { sdk: '^3.11.0', flutter: '>=3.44.0' },
          current: { frameworkVersion: '3.29.0', dartVersion: '3.14.0' },
          runtimes: [{ ohosTag: '3.47.9-ohos-1.0.0', frameworkVersion: '3.47.9', dartVersion: '3.13.4' }],
        });
        return [a.decision, a.flutterSatisfied];
      })(),
      want: ['runtime-switch-possible', false],
    },
    {
      name: '鉴权/解析失败：坏约束返回 null 而不是 true',
      got: satisfies('3.14.0', '>=not-a-version'),
      want: null,
    },
  ];
  const results = cases.map((c) => ({
    assertion: 'RM',
    name: c.name,
    pass: JSON.stringify(c.got) === JSON.stringify(c.want),
    got: c.got,
    want: c.want,
  }));
  return { total: results.length, pass: results.filter((r) => r.pass).length, fail: results.filter((r) => !r.pass).length, results };
}

async function mainFn() {
  const args = parseArgs();
  if (args['self-test']) {
    const r = runSelfTest();
    await emit({ schema: 'flutter-ohos-expert/runtime-matrix-selftest@1', ok: r.fail === 0, ...r }, { exitCode: r.fail === 0 ? 0 : 1 });
    return;
  }

  const dataRaw = await readText(RUNTIMES_PATH);
  let doc = null;
  try { doc = JSON.parse(dataRaw); } catch { doc = null; }
  if (!doc) {
    await emit({ schema: 'flutter-ohos-expert/runtime-matrix@1', ok: false, error: { code: 'BAD_MATRIX', message: `${RUNTIMES_PATH} 不可读或非法 JSON` } }, { exitCode: 2 });
    return;
  }

  if (args.validate) {
    const v = validateMatrix(doc);
    await emit({
      schema: 'flutter-ohos-expert/runtime-matrix-validate@1',
      ok: v.problems.length === 0,
      source: RUNTIMES_PATH,
      count: v.count,
      verified: doc.runtimes.filter((r) => r.dartVersion).length,
      problems: v.problems,
      evidence: `读 ${RUNTIMES_PATH}：${v.count} 行，其中 ${doc.runtimes.filter((r) => r.dartVersion).length} 行 Dart 版本有实测/原文出处`,
    }, { exitCode: v.problems.length === 0 ? 0 : 1 });
    return;
  }

  const flutterPath = args.flutter ? path.resolve(String(args.flutter)) : null;
  let probe = null;
  if (args.probe || args.match) {
    if (flutterPath) {
      const res = await run(flutterPath, ['--version'], { timeoutMs: 180_000 });
      const parsed = parseFlutterVersionOutput(`${res.stdout ?? ''}\n${res.stderr ?? ''}`);
      probe = {
        flutter: flutterPath,
        exitCode: res.code ?? res.exitCode ?? null,
        ...parsed,
        executedCommand: `${flutterPath} --version`,
        outputHead: String(res.stdout ?? '').split(/\r?\n/).slice(0, 3).join(' | '),
      };
    }
  }

  if (args.probe) {
    const row = probe?.frameworkVersion
      ? doc.runtimes.find((r) => String(r.frameworkVersion) === String(probe.frameworkVersion))
      : null;
    const mismatch = row?.dartVersion && probe?.dartVersion && row.dartVersion !== probe.dartVersion
      ? { code: 'DECLARED_VS_MEASURED', declared: row.dartVersion, measured: probe.dartVersion }
      : null;
    await emit({
      schema: 'flutter-ohos-expert/runtime-probe@1',
      ok: Boolean(probe?.dartVersion) && !mismatch,
      probe,
      matrixRow: row ? { ohosTag: row.ohosTag, dartVersion: row.dartVersion, status: row.status } : null,
      mismatch,
      evidence: probe?.dartVersion
        ? `执行 ${probe.executedCommand} → Flutter ${probe.frameworkVersion ?? '?'} / Dart ${probe.dartVersion}`
          + (row ? `；矩阵该行声明 Dart ${row.dartVersion}（${mismatch ? '不一致' : '一致'}）` : '；矩阵中无此框架版本')
        : '未从 flutter --version 输出中解析到 Dart 版本',
    }, { exitCode: Boolean(probe?.dartVersion) && !mismatch ? 0 : 1 });
    return;
  }

  if (args.match) {
    const pubspecPath = args.pubspec ? path.resolve(String(args.pubspec)) : null;
    if (!pubspecPath) {
      await emit({ schema: 'flutter-ohos-expert/runtime-match@1', ok: false, error: { code: 'MISSING_PUBSPEC', message: '--match 需要 --pubspec <pubspec.yaml>' } }, { exitCode: 2 });
      return;
    }
    const text = await readText(pubspecPath);
    if (text == null) {
      await emit({ schema: 'flutter-ohos-expert/runtime-match@1', ok: false, error: { code: 'UNREADABLE', message: pubspecPath } }, { exitCode: 2 });
      return;
    }
    const env = readEnvFromPubspec(text);
    const current = {
      frameworkVersion: probe?.frameworkVersion ?? (args['current-flutter'] ? String(args['current-flutter']) : null),
      dartVersion: probe?.dartVersion ?? (args['current-dart'] ? String(args['current-dart']) : null),
      ohosTag: probe?.frameworkVersion
        ? (doc.runtimes.find((r) => r.frameworkVersion === probe.frameworkVersion)?.ohosTag ?? null)
        : null,
    };
    const a = assessPubEnv({ env, current, runtimes: doc.runtimes });
    await emit({
      schema: 'flutter-ohos-expert/runtime-match@1',
      ok: a.decision !== 'unknown',
      pubspec: pubspecPath,
      ...a,
      evidence: `读 ${pubspecPath} 的 environment（sdk=${env.sdk ?? '未声明'} flutter=${env.flutter ?? '未声明'}）`
        + `；当前 Dart ${current.dartVersion ?? '?'} / Flutter ${current.frameworkVersion ?? '?'}`
        + `；对 ${doc.runtimes.length} 行矩阵求解 → ${a.decision}`,
    }, { exitCode: a.decision === 'unknown' ? 1 : 0 });
    return;
  }

  await emit({
    schema: 'flutter-ohos-expert/runtime-matrix@1',
    ok: true,
    usage: '--validate | --probe --flutter <path> | --match --pubspec <path> [--flutter <path>] | --self-test',
  });
}

if (isCliEntry(import.meta.url)) await main('runtime_matrix.mjs', mainFn);
