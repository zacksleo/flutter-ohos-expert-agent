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

/** 校验单条 case 的 expect。返回 {pass, reasons[]}。 */
export function verifyExpect(expect, out) {
  const reasons = [];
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

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) main('run_evals', mainFn);
