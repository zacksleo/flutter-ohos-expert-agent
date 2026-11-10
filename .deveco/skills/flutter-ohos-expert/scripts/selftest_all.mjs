#!/usr/bin/env node
/**
 * selftest_all.mjs — 全脚本自检的唯一汇总入口（断言数字的单一事实源）。
 *
 * 为什么需要它：
 *   各脚本的自检输出字段名不统一（assertions / total / anchors），靠人工逐个跑、
 *   手抄合计数，历史上多次漂移（README 写 206、报告写 163、实跑又是另一组）。
 *   本脚本统一 spawn 每个脚本的 `--self-test`，归一化字段后汇总，
 *   任何文档里的断言总数都应引用本脚本的实跑输出，而不是手抄。
 *
 * 约束（与 AGENTS.md 一致）：纯 Node、不引第三方依赖、输出结构化 JSON、带 evidence。
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { access } from 'node:fs/promises';
import { constants as FS } from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 参与汇总的脚本（相对本目录），顺序即展示顺序。 */
export const SCRIPT_LIST = [
  'shared/utils.mjs',
  'triage_plugins.mjs',
  'gen_bridge.mjs',
  'patch_ohos.mjs',
  'parse_errors.mjs',
  'verify_device.mjs',
  'eval_report.mjs',
  'build_api_index.mjs',
  'scan_project.mjs',
  'doctor.mjs',
  'build.mjs',
  'audit_ohos_plugins.mjs',
  'benchmark_audit.mjs',
  'acceptance_scorecard.mjs',
];

/** 从一份自检 JSON 里归一化出 (ok, count, pass, fail)，兼容三种字段命名。 */
export function normalizeSelfTest(j) {
  const count = j.assertions ?? j.total ?? j.anchors ?? null;
  const fail = j.fail ?? j.failed ?? 0;
  const pass = j.pass ?? j.passed ?? (typeof count === 'number' ? count - fail : null);
  const ok = j.ok ?? (fail === 0);
  return { ok: Boolean(ok), count, pass, fail };
}

function runOne(script) {
  return new Promise((resolve) => {
    const file = path.join(HERE, script);
    const child = spawn(process.execPath, [file, '--self-test'], { shell: false });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ script, file, ok: false, spawnError: 'self-test 超时（120s）', stdout, stderr, count: 0, pass: 0, fail: 1 });
    }, 120_000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ script, file, ok: false, spawnError: e.message, stdout, stderr, count: 0, pass: 0, fail: 1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch { /* 输出非 JSON，按失败处理 */ }
      if (!parsed) {
        resolve({
          script, file, ok: false, exitCode: code,
          spawnError: `自检输出无法解析为 JSON（exit=${code}）`,
          stdout: stdout.slice(0, 500), stderr: stderr.slice(0, 500),
          count: 0, pass: 0, fail: 1,
        });
        return;
      }
      const n = normalizeSelfTest(parsed);
      resolve({ script, file, exitCode: code, ...n, schema: parsed.schema ?? null });
    });
  });
}

export async function runAll() {
  const results = [];
  for (const s of SCRIPT_LIST) results.push(await runOne(s));
  const totalAssertions = results.reduce((sum, r) => sum + (r.count ?? 0), 0);
  const totalFail = results.reduce((sum, r) => sum + (r.fail ?? 0), 0);
  const failedScripts = results.filter((r) => !r.ok).map((r) => r.script);
  return {
    schema: 'flutter-ohos-expert/selftest-all@1',
    ok: totalFail === 0 && failedScripts.length === 0,
    scripts: results.length,
    totalAssertions,
    totalFail,
    failedScripts,
    results,
    evidence: results.map((r) =>
      `${r.ok ? '✓' : '✗'} ${r.script} 断言=${r.count} pass=${r.pass} fail=${r.fail}${r.spawnError ? ` err=${r.spawnError}` : ''}`).join('\n'),
  };
}

// ─────────────────────────────────────────────────────────────
// 自检：清单里每个文件都必须真实存在；归一化逻辑对三种字段名成立
// ─────────────────────────────────────────────────────────────
async function selfTest() {
  const cases = [];
  // SA1 清单非空且全部文件存在（负向：清单写错/文件被删会立刻红）
  {
    const existence = await Promise.all(SCRIPT_LIST.map(async (s) => {
      try { await access(path.join(HERE, s), FS.F_OK); return true; } catch { return false; }
    }));
    cases.push({
      id: 'SA1',
      name: 'SCRIPT_LIST 非空且每个脚本文件真实存在',
      pass: SCRIPT_LIST.length > 0 && existence.every(Boolean),
      got: `共 ${SCRIPT_LIST.length} 个，缺失=${SCRIPT_LIST.filter((_, i) => !existence[i]).join(',') || '无'}`,
    });
  }
  // SA2 归一化兼容三种字段命名（含 gen_bridge 的 anchors 形态）
  {
    const a = normalizeSelfTest({ ok: true, anchors: 35 });
    const b = normalizeSelfTest({ assertions: 10, fail: 2 });
    const c = normalizeSelfTest({ total: 6, pass: 6 });
    cases.push({
      id: 'SA2',
      name: 'normalizeSelfTest 兼容 anchors/assertions/total 三种字段',
      pass: a.count === 35 && b.count === 10 && b.pass === 8 && c.count === 6 && c.pass === 6,
      got: `anchors→${a.count} assertions→${b.count}/${b.pass} total→${c.count}`,
    });
  }
  // SA3 反证：失败输出必须如实透出，不许被归一化成 ok
  {
    const bad = normalizeSelfTest({ ok: false, total: 6, fail: 1 });
    cases.push({
      id: 'SA3',
      name: '反证：fail>0 时 ok 不得被洗白',
      pass: bad.ok === false && bad.fail === 1,
      got: `ok=${bad.ok} fail=${bad.fail}`,
    });
  }
  const failed = cases.filter((c) => !c.pass);
  return {
    schema: 'flutter-ohos-expert/selftest-all-selftest@1',
    ok: failed.length === 0,
    assertions: cases.length,
    pass: cases.length - failed.length,
    fail: failed.length,
    failures: failed,
    results: cases,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--self-test')) {
    const out = await selfTest();
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    process.exit(out.ok ? 0 : 2);
  } else {
    const out = await runAll();
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    process.exit(out.ok ? 0 : 2);
  }
}
