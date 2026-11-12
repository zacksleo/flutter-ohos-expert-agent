#!/usr/bin/env node
// 用例集执行器：把 evals/evals.json 变成可跑的断言，而不是一份"看起来很像测试"的文档。
//
// 设计口径：
//   ① 只跑 case.check.cmd，不关心它是自检还是实跑 —— 判据自己会输出 JSON。
//   ② expect 是白名单式的，字段不认识就判失败（宁可红，不要悄悄跳过）。
//   ③ 某条 cmd 输出不是 JSON 时判失败并给出尾部，不让"没输出"变成"通过"。

import path from 'node:path';
import { readJson, run, main, emit, parseArgs } from './shared/utils.mjs';

const HERE = path.resolve(import.meta.dirname, '.');
const SKILL = path.resolve(HERE, '..');
const EVALS = path.join(SKILL, 'evals/evals.json');

/** verifyExpect 认识的键。不在此列的键一律判失败（见 E1 负向）。 */
export const KNOWN_EXPECT_KEYS = ['ok', 'assertionsAtLeast', 'hasAssertion', 'fieldsExist', 'checkpointPass'];

/** 校验单条 case 的 expect。返回 {pass, reasons[]}。 */
export function verifyExpect(expect, out) {
  const reasons = [];
  // ★ 未知键必须判失败。文件头第 6 行写着"字段不认识就判失败（宁可红，不要悄悄跳过）"，
  //   但此前**根本没有实现**：`{okkk: true}` 会被静默判通过 —— 把 expect.ok 打错一个字，
  //   这条用例就永远绿。实测确认过（pass=true, reasons=[]），不是推测。
  //   用例集是"看起来很像测试的文档"与"真的在测"之间的唯一分界，这条必须堵死。
  for (const k of Object.keys(expect ?? {})) {
    if (!KNOWN_EXPECT_KEYS.includes(k)) reasons.push(`未知 expect 字段 ${k}（拼错或未支持，按失败处理）`);
  }
  if (expect.ok !== undefined && out?.ok !== expect.ok) {
    reasons.push(`ok=${out?.ok}，期望 ${expect.ok}`);
  }
  if (expect.assertionsAtLeast !== undefined) {
    const n = out?.total ?? out?.assertions ?? 0;
    if (!(n >= expect.assertionsAtLeast)) reasons.push(`断言数 ${n} < ${expect.assertionsAtLeast}`);
  }
  if (expect.hasAssertion) {
    const ids = (out?.results ?? out?.cases ?? []).map((r) => r.assertion ?? r.id);
    for (const want of expect.hasAssertion) {
      if (!ids.includes(want)) reasons.push(`缺少断言 ${want}`);
    }
  }
  if (expect.fieldsExist) {
    for (const f of expect.fieldsExist) {
      if (out?.[f] === undefined) reasons.push(`缺字段 ${f}`);
    }
  }
  if (expect.checkpointPass) {
    const cps = out?.checkpoints ?? [];
    for (const id of expect.checkpointPass) {
      const cp = cps.find((c) => c.id === id);
      if (!cp) reasons.push(`缺检查点 ${id}`);
      else if (!cp.pass) reasons.push(`检查点 ${id} 未通过`);
    }
  }
  return { pass: reasons.length === 0, reasons };
}

async function mainFn() {
  const args = parseArgs();

  if (args['self-test'] === true) {
    const cases = runEvalsSelfTest();
    const ok = cases.every((c) => c.pass);
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/run-evals-selftest@1',
      ok, pass: cases.filter((c) => c.pass).length, total: cases.length,
      fail: cases.filter((c) => !c.pass).length,
      failures: cases.filter((c) => !c.pass), cases,
    }, null, 2));
    return ok ? 0 : 2;
  }

  const manifest = (await readJson(EVALS)).value;
  if (!manifest) {
    await emit({ schema: 'flutter-ohos-expert/run-evals@1', ok: false, error: '读不到 evals/evals.json' }, { exitCode: 2 });
    return;
  }

  const only = args.only ? String(args.only).split(',').map((s) => s.trim()) : null;
  const results = [];

  for (const c of manifest.cases ?? []) {
    if (only && !only.includes(c.id)) continue;
    const cmd = String(c.check?.cmd ?? '');
    if (!cmd.startsWith('node ')) {
      results.push({ id: c.id, topic: c.topic, pass: false, reasons: [`不支持的 cmd：${cmd}`] });
      continue;
    }
    const argv = cmd.split(/\s+/).slice(1);
    const r = await run(process.execPath, argv, { cwd: SKILL, timeoutMs: 300_000 });
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* 非 JSON 由下面判失败 */ }
    if (!parsed) {
      results.push({
        id: c.id, topic: c.topic, pass: false,
        reasons: [`cmd 未输出合法 JSON（rc=${r.code}）`, (r.stdout || r.stderr || '').slice(-200)],
      });
      continue;
    }
    const v = verifyExpect(c.check?.expect ?? {}, parsed);
    results.push({ id: c.id, topic: c.topic, pass: v.pass, reasons: v.reasons, rc: r.code });
  }

  const failed = results.filter((r) => !r.pass);
  await emit({
    schema: 'flutter-ohos-expert/run-evals@1',
    ok: failed.length === 0,
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    failures: failed.map((r) => r.id),
    results,
  }, { exitCode: failed.length === 0 ? 0 : 1 });
  return 0;
}

/** 用例集执行器自检（纯函数，不跑子进程、不读 evals.json）。 */
export function runEvalsSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  // E1 ★ 负向回归：未知 expect 键必须判失败（曾静默通过，与文件头注释相反）
  {
    const r = verifyExpect({ okkk: true }, { ok: false });
    push('E1', '未知 expect 键判失败（拼错不许静默通过）', r.pass === false && r.reasons.some((x) => /未知 expect 字段/.test(x)), JSON.stringify(r));
  }
  // E2 正向：正确键 + 取值相符 → 通过
  {
    const r = verifyExpect({ ok: true, fieldsExist: ['total'] }, { ok: true, total: 3 });
    push('E2', '合法 expect 且取值相符 → 通过', r.pass === true, JSON.stringify(r));
  }
  // E3 负向：ok 不符 → 失败
  {
    const r = verifyExpect({ ok: true }, { ok: false });
    push('E3', 'ok 不符 → 失败（负向）', r.pass === false, JSON.stringify(r));
  }
  // E4 负向：断言数不足 → 失败
  {
    const r = verifyExpect({ assertionsAtLeast: 10 }, { total: 9 });
    push('E4', '断言数不足 → 失败（负向）', r.pass === false, JSON.stringify(r));
  }
  // E5 负向：缺指定断言 id / 缺字段 / 检查点未过 → 全都要失败
  {
    const a = verifyExpect({ hasAssertion: ['S9'] }, { results: [{ id: 'S1' }] });
    const b = verifyExpect({ fieldsExist: ['nope'] }, { ok: true });
    const c = verifyExpect({ checkpointPass: ['C1'] }, { checkpoints: [{ id: 'C1', pass: false }] });
    const d = verifyExpect({ checkpointPass: ['C9'] }, { checkpoints: [] });
    push('E5', '缺断言/缺字段/检查点未过/缺检查点 → 全部失败（负向）',
      [a, b, c, d].every((r) => r.pass === false), [a, b, c, d].map((r) => r.pass).join(','));
  }
  // E6 正向：checkpointPass 全过 + hasAssertion 命中 → 通过
  {
    const r = verifyExpect(
      { checkpointPass: ['C1'], hasAssertion: ['S1'] },
      { checkpoints: [{ id: 'C1', pass: true }], results: [{ assertion: 'S1' }] },
    );
    push('E6', '检查点与断言都对上 → 通过', r.pass === true, JSON.stringify(r));
  }

  return cases;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) main('run_evals', mainFn);
