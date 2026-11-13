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
import { access, readFile } from 'node:fs/promises';
import { isCliEntry } from './shared/utils.mjs';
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
  'search_ohos_adaptation.mjs',
  'apply_community_override.mjs',
  'run_pipeline.mjs',
  'run_evals.mjs',
];

/** 从一份自检 JSON 里归一化出 (ok, count, pass, fail)，兼容三种字段命名。 */
export function normalizeSelfTest(j) {
  const count = j.assertions ?? j.total ?? j.anchors ?? null;
  let fail = j.fail ?? j.failed ?? 0;
  const pass = j.pass ?? j.passed ?? (typeof count === 'number' ? count - fail : null);
  let ok = j.ok ?? (fail === 0);
  // ★ 反洗白：显式 ok=false 但 fail 字段缺失/为 0 时，不许当成全绿。
  //   实测事故：utils 自检输出缺 fail 字段，19 条里 1 条红（ok=false），
  //   这里默认 fail=0 → totalFail=0 → 汇总 exit=0，失败被静默吞掉。
  //   现在把这种不一致显式记为至少 1 条失败，宁可误报不可漏报。
  if (j.ok === false && fail === 0) {
    fail = Math.max(1, typeof count === 'number' && typeof pass === 'number' ? count - pass : 1);
    ok = false;
  }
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
      // stdout 必须透出：SA5 要检查子脚本真实输出的字段（如 fail），不能只看归一化结果
      resolve({ script, file, exitCode: code, ...n, schema: parsed.schema ?? null, stdout });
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

/** 读取踩坑目录，解析出条目编号与标题行（SA6/SA7 用）。 */
async function readCatalog() {
  const file = path.join(HERE, '..', 'references', 'pitfall-catalog.md');
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch { return { numbers: [], entries: [] }; }
  const entries = [];
  for (const m of text.matchAll(/^### (P-(\d+))[^\n]*$/gm)) {
    entries.push({ id: m[1], num: Number(m[2]), head: m[0] });
  }
  return { numbers: entries.map((e) => e.num), entries };
}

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
  // SA4 反证：ok=false 但缺 fail 字段时不得洗白（实测事故：utils 曾因此被汇总吞掉）
  {
    const noFailField = normalizeSelfTest({ ok: false, assertions: 19, pass: 18 });
    const noPassEither = normalizeSelfTest({ ok: false, total: 6 });
    cases.push({
      id: 'SA4',
      name: '反证：ok=false 且 fail 字段缺失时，按 count-pass 补记失败、不得洗白',
      pass: noFailField.ok === false && noFailField.fail === 1
        && noPassEither.ok === false && noPassEither.fail >= 1,
      got: `缺fail字段→fail=${noFailField.fail}；连pass也缺→fail=${noPassEither.fail}`,
    });
  }
  // SA5 ★ 变异测试逼出来的：SA4 用合成数据，抓不到"utils 真实输出缺 fail 字段"。
  //   把 utils 自检的 fail 字段删掉（历史缺陷），SA4 仍绿 —— 必须实跑 utils 自检、
  //   检查其真实输出带显式 fail 字段，缺陷才会红。
  {
    const r = await runOne('shared/utils.mjs');
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* 下方判失败 */ }
    const hasFail = parsed != null && typeof parsed.fail === 'number';
    cases.push({
      id: 'SA5',
      name: 'utils 自检真实输出必须带显式 fail 字段（防汇总洗白，实跑核验）',
      pass: r.ok && hasFail,
      got: `ok=${r.ok} fail字段=${parsed ? (typeof parsed.fail === 'number' ? parsed.fail : '(缺失)') : '(输出不可解析)'}`,
    });
  }
  // SA6 ★ 踩坑目录编号必须连续无洞（P-01…P-N 一条不落）：
  //   编号断裂意味着有人在中间插了新条目却没改后续编号，或删条目时留下了空洞 ——
  //   两种都会让"引用 P-xx"的文档静默指错条目。
  {
    const cat = await readCatalog();
    const nums = cat.numbers;
    const missing = nums.length
      ? Array.from({ length: Math.max(...nums) }, (_, i) => i + 1).filter((n) => !nums.includes(n))
      : [1];
    const dup = nums.filter((n, i) => nums.indexOf(n) !== i);
    cases.push({
      id: 'SA6',
      name: '踩坑目录编号必须连续无洞、无重复',
      pass: nums.length > 0 && missing.length === 0 && dup.length === 0,
      got: `共 ${nums.length} 条，最大 P-${Math.max(...nums, 0)}，缺=${missing.join(',') || '无'}，重复=${dup.join(',') || '无'}`,
    });
  }
  // SA7 ★ 准入规则里写了"条目必须标明来源"，但 P-01…P-58 一条都没标 —— 规则从来没被执行。
  //   不能事后凭记忆补标签（那是伪造证据），改为：从 P-59 起强制，历史欠账在文件里显式登记。
  //   这条断言存在的意义：让"规则的生效边界"本身可执行，而不是一句谁也不会复核的话。
  {
    const cat = await readCatalog();
    const ENFORCE_FROM = 59;
    const MARKS = ['【真机】', '【自检/审计】'];
    const bad = cat.entries
      .filter((e) => e.num >= ENFORCE_FROM)
      .filter((e) => !MARKS.some((m) => e.head.includes(m)));
    const legacy = cat.entries.filter((e) => e.num < ENFORCE_FROM);
    const legacyMarked = legacy.filter((e) => MARKS.some((m) => e.head.includes(m)));
    cases.push({
      id: 'SA7',
      name: `踩坑条目来源标记：P-${ENFORCE_FROM} 起必须标注，且只允许【真机】/【自检/审计】两种`,
      // 反向也守一条：历史条目若被"好心"随手补了标，说明有人在同一批上做伪证 → 判红。
      pass: bad.length === 0 && legacyMarked.length === 0,
      got: `P-${ENFORCE_FROM}+ 漏标 ${bad.length} 条${bad.length ? `（${bad.map((e) => e.id).join(',')}）` : ''}；`
        + `P-1…P-${ENFORCE_FROM - 1} 共 ${legacy.length} 条，其中被补标 ${legacyMarked.length} 条（应为 0，历史条目不补标）`,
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

if (isCliEntry(import.meta.url)) {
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
