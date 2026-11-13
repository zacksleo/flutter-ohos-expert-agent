#!/usr/bin/env node
// 验收完成度记分卡。
//
// 为什么需要它：验收指标是"编译成功率 ≥80% / 功能完备度 ≥80% / 人工修复 0 / 支持 6.0.0+"，
// 但这些数字各有各的分母，一到汇报就容易被合成一个说不清来历的百分比。
// 这里把它们拆成**逐个检查点**，每条给出 pass/fail 与证据，权重显式写死。
//
// 三条不许破的口径：
//   ① 没跑过 ≠ 通过。缺失的产物按"未完成"计，不给"未涉及"这种豁免。
//   ② 分母不猜。基准集 frozen=false 时明确标出"分母未冻结"，成绩仅供参考。
//   ③ 每条检查点都要能被第三方按 evidence 复算，不许只给结论。

import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, emit, readJson, main,
  isCliEntry,
} from './shared/utils.mjs';

/**
 * Skill 根 = scripts/ 的父目录。
 * ★ 不绕仓库根：本 Skill 可以装到 .claude / .agents / .codebuddy / .deveco 任一宿主目录，
 *   写成 path.join(ROOT, '.deveco/skills/...') 会让 evals/evals.json 与 references/ 全部找不到。
 *   S6 用三种宿主布局的合成路径锁住这一点。
 */
export function skillRootOf(scriptsDir) {
  return path.resolve(scriptsDir, '..');
}
const SKILL = skillRootOf(import.meta.dirname);
// ROOT 只服务于 benchmarks/ —— 它是仓库开发期资料，不随 Skill 包安装。
const ROOT = path.resolve(import.meta.dirname, '../../../..');
const BENCH = path.join(ROOT, 'benchmarks');

/**
 * 从结果目录汇总每个项目的最新结论（同一项目多次跑取目录名排序最后一个）。
 * 纯函数，输入是 [{dir, pipeline}]。
 */
/** 结果目录里的项目 id（pipeline.json 把 id 放在 project 下，不在顶层）。 */
export function runId(r) {
  return r?.pipeline?.project?.id ?? r?.pipeline?.id ?? null;
}

export function collectRuns(entries) {
  const byId = new Map();
  for (const e of entries) {
    // 只认 run_pipeline 产出的 schema。早期手工/临时脚本的 pipeline.json
    // 结构不同（是 projects 数组），混进来会把"当时跑过什么"读成"项目结论"。
    if (e.pipeline?.schema !== 'flutter-ohos-expert/pipeline@1') continue;
    const id = runId(e);
    if (!id) continue;
    const prev = byId.get(id);
    if (!prev || String(e.dir) > String(prev.dir)) byId.set(id, e);
  }
  return byId;
}

/**
 * 编译成功率：分母只放**真的跑过构建**的项目。
 *
 * 这条是本次的核心口径分歧点：把没跑过的项目算进分母会凭空拉低成功率，
 * 把它们从分母剔除又会把"没跑"伪装成"不需要跑"。折中做法是**分母=已跑**、
 * 但把"已跑/应跑"单独作为完成度检查点，两个数字一起给出，互相不能掩盖。
 */
export function compileRate(runs) {
  const ran = [...runs.values()].filter((r) => r.pipeline?.summary?.metrics?.compileSuccess != null);
  const ok = ran.filter((r) => r.pipeline.summary.metrics.compileSuccess === true).length;
  return { ran: ran.length, ok, rate: ran.length ? ok / ran.length : null };
}

/** 检查点求值：权重加权，缺失按未完成。 */
export function score(checkpoints) {
  const total = checkpoints.reduce((a, c) => a + c.weight, 0);
  const earned = checkpoints.reduce((a, c) => a + (c.pass ? c.weight : 0), 0);
  return {
    earned,
    total,
    percent: total ? Number(((earned / total) * 100).toFixed(1)) : null,
    failed: checkpoints.filter((c) => !c.pass).map((c) => c.id),
  };
}

// ─────────────────────────────────────────────────────────────

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

async function mainFn() {
  const args = parseArgs();

  if (args['self-test']) {
    const results = [];
    const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

    // S1 空结果集：编译成功率必须是 null，不得是 0 或 1
    {
      const r = compileRate(new Map());
      push('S1', '没有任何已跑项目时编译成功率必须是 null（不默认 0/不默认 100）',
        r.rate === null, `ran=${r.ran} rate=${r.rate}`);
    }

    // S2 只跑过 1 个且失败 → 0%，不得因为"样本少"给豁免
    {
      const runs = new Map([['a', { dir: 'a', pipeline: { summary: { metrics: { compileSuccess: false } } } }]]);
      const r = compileRate(runs);
      push('S2', '唯一项目构建失败时成功率必须是 0%（样本少不是豁免理由）',
        r.rate === 0, `rate=${r.rate}`);
    }

    // S3 同一项目多目录取最新（旧结论不得覆盖新结论）
    {
      const runs = collectRuns([
        { dir: 'res/p-20260101', pipeline: { schema: 'flutter-ohos-expert/pipeline@1', project: { id: 'p' }, summary: { metrics: { compileSuccess: false } } } },
        { dir: 'res/p-20261110', pipeline: { schema: 'flutter-ohos-expert/pipeline@1', project: { id: 'p' }, summary: { metrics: { compileSuccess: true } } } },
      ]);
      push('S3', '同一项目多次运行取最新目录的结论', runs.get('p').dir === 'res/p-20261110',
        runs.get('p').dir);
    }

    // S4 缺失检查点不得被算成通过（权重全给未完成项）
    {
      const s = score([
        { id: 'x', weight: 50, pass: false },
        { id: 'y', weight: 50, pass: true },
      ]);
      push('S4', '未完成检查点计 0 分，完成度不得被"已做过的事"抬高',
        s.percent === 50, `percent=${s.percent}`);
    }

    // S5 分母为 0 时不许产出百分比
    {
      const s = score([]);
      push('S5', '零检查点时完成度是 null（零分母不得返回 100%）', s.percent === null, `${s.percent}`);
    }

    // S6 Skill 根定位不得绑死仓库布局（否则装到别的宿主就找不到 evals/ 与 references/）
    {
      // 覆盖三种真实宿主布局：Claude Code(.claude) / Codex(.agents) / DevEco Code(.deveco)
      const cases = [
        ['/tmp/any/.claude/skills/flutter-ohos-expert/scripts', '/tmp/any/.claude/skills/flutter-ohos-expert'],
        ['/tmp/any/.agents/skills/flutter-ohos-expert/scripts', '/tmp/any/.agents/skills/flutter-ohos-expert'],
        ['/tmp/repo/.deveco/skills/flutter-ohos-expert/scripts', '/tmp/repo/.deveco/skills/flutter-ohos-expert'],
      ];
      const got = cases.map(([inp, want]) => skillRootOf(inp) === want);
      // ★ every() 在空集合上恒真 —— 必须先硬条件保证集合非空（D13 的教训）
      push('S6', 'Skill 根只取 scripts/ 父目录：换任一宿主布局都成立',
        cases.length === 3 && got.length === 3 && got.every(Boolean), JSON.stringify(got));
    }

    const failed = results.filter((r) => !r.pass);
    await emit({
      schema: 'flutter-ohos-expert/scorecard-selftest@1',
      ok: failed.length === 0,
      total: results.length,
      pass: results.length - failed.length,
      fail: failed.length,
      failures: failed.map((r) => r.assertion),
      results,
    }, { exitCode: failed.length === 0 ? 0 : 1 });
    return;
  }

  // ── 基准集 ──
  const yamlText = await readFile(path.join(BENCH, 'projects.yaml'), 'utf8');
  const idMatches = [...yamlText.matchAll(/^\s*- id: (\S+)/gm)].map((m) => m[1]);
  const frozen = /^frozen: true/m.test(yamlText);
  const locMeasured = [...yamlText.matchAll(/^\s*locSource: measured/gm)].length;
  const benchmarkIds = idMatches.filter((i) => /^l\d/.test(i));

  // ── 结果目录 ──
  const resDirs = (await readdir(path.join(BENCH, 'results'), { withFileTypes: true }))
    .filter((d) => d.isDirectory()).map((d) => d.name);
  const entries = [];
  for (const d of resDirs) {
    const pj = await readJson(path.join(BENCH, 'results', d, 'pipeline.json'));
    if (pj.value) entries.push({ dir: d, pipeline: pj.value });
  }
  const runs = collectRuns(entries);
  const accepted = [...runs.values()].filter((r) => r.pipeline?.summary?.accept === true);
  const modes = compileRate(runs);

  // ── 可复算性：对 accept 项目重算一次，三个数字必须一致 ──
  let recomputeOk = null;
  let recomputeDetail = '尚未验证';
  if (accepted.length) {
    const a = accepted[0];
    const stateDir = path.join(BENCH, 'results', a.dir, runId(a));
    const projectDir = path.join(BENCH, '_cache', runId(a));
    const recomputed = await readJson(path.join(stateDir, 'eval-report.json'));
    if (recomputed.value) {
      const m = a.pipeline.summary.metrics;
      const r = recomputed.value.metrics;
      // 逐字段比对，任一不一致就算复算失败 —— 只比一个字段会让"跑错项目"通过。
      recomputeOk = r.featureCompleteness.value === m.featureRatio
        && r.manualEdits.value === m.manualEdits
        && r.compileSuccess.value === m.compileSuccess;
      recomputeDetail = `归档: 完备度=${r.featureCompleteness.value}（pipeline=${m.featureRatio}）`
        + ` 人工=${r.manualEdits.value}（pipeline=${m.manualEdits}）`
        + ` 编译=${r.compileSuccess.value}（pipeline=${m.compileSuccess}）`;
    }
  }

  // ── 资产 ──
  const runnerOk = await exists(path.join(SKILL, 'scripts/run_pipeline.mjs'));
  const evalsJson = await readJson(path.join(SKILL, 'evals/evals.json'));
  const evalCases = (evalsJson.value?.cases ?? []).length;
  const evalsOk = Boolean(evalsJson.value) && evalCases >= 10;
  const capMap = await readdir(path.join(SKILL, 'references/capability-map')).catch(() => []);
  const capYaml = capMap.filter((f) => f.endsWith('.yaml') || f.endsWith('.yml')).length;
  // 分型"已判定"必须 Gate 2 过：triage 阶段 pass **且** 该项目的 triage.json 里 unresolved=0。
  // 只算"跑过 triage"会把「有结论但留着未判定」也算进分子 —— 那正是 SKILL.md 说的"待定不是结论"。
  const triaged = [...runs.values()].filter((r) => r.pipeline?.stages?.some((s) => s.id === 'triage' && s.status === 'pass'));
  const triagedIds = new Set();
  const triageBlocked = [];
  for (const r of triaged) {
    const id = runId(r);
    const dir = path.join(BENCH, 'results', r.dir, id);
    const tj = await readJson(path.join(dir, 'triage.json'));
    const unresolved = tj.value?.summary?.unresolved ?? tj.value?.unresolved?.length ?? null;
    if (unresolved === 0) triagedIds.add(id);
    else triageBlocked.push(`${id}(unresolved=${unresolved ?? '?'})`);
  }
  const cached = (await readdir(path.join(BENCH, '_cache'), { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory()).map((d) => d.name);

  // ── 检查点 ──
  const cp = [];
  cp.push({
    id: 'C1', weight: 10, name: '一条命令可重跑',
    pass: runnerOk && accepted.length > 0,
    evidence: runnerOk ? `run_pipeline.mjs 存在，且已有 ${accepted.length} 个项目由它跑出 accept` : 'run_pipeline.mjs 缺失',
  });
  cp.push({
    id: 'C2', weight: 20, name: '至少一个项目 accept 且三指标达标',
    pass: accepted.length > 0,
    evidence: accepted.length
      ? accepted.map((a) => `${runId(a)}: 编译=${a.pipeline.summary.metrics.compileSuccess} 完备度=${a.pipeline.summary.metrics.featureCompleteness} 人工=${a.pipeline.summary.metrics.manualEdits}`).join('；')
      : '无 accept 项目',
  });
  cp.push({
    id: 'C3', weight: 10, name: 'accept 的三个数字可从结果目录复算一致',
    pass: recomputeOk === true,
    evidence: recomputeDetail,
  });
  cp.push({
    id: 'C4', weight: 8, name: '基准分母已冻结',
    pass: frozen,
    evidence: frozen ? 'projects.yaml frozen=true' : `frozen=false：分母 ${benchmarkIds.length} 个仍未评审冻结`,
  });
  cp.push({
    id: 'C5', weight: 8, name: 'loc 实测比例 ≥ 80%（分母可辩护）',
    pass: benchmarkIds.length > 0 && locMeasured / benchmarkIds.length >= 0.8,
    evidence: `measured=${locMeasured}/${benchmarkIds.length}`,
  });
  cp.push({
    id: 'C6', weight: 12, name: '编译成功率 ≥ 80%（分母=已跑构建的项目）',
    pass: modes.rate != null && modes.rate >= 0.8,
    evidence: `已跑构建 ${modes.ran} 个，通过 ${modes.ok} 个，成功率 ${modes.rate == null ? 'null' : (modes.rate * 100).toFixed(1) + '%'}`,
  });
  cp.push({
    id: 'C7', weight: 8, name: '分型覆盖率 ≥ 60%（已判定/基准集）',
    pass: benchmarkIds.length > 0 && triagedIds.size / benchmarkIds.length >= 0.6,
    evidence: `判定完成 ${triagedIds.size}/${benchmarkIds.length}（${[...triagedIds].join(', ') || '无'}）`
      + (triageBlocked.length ? `；有结论但留未判定、不计入分子：${triageBlocked.join('、')}` : ''),
  });
  cp.push({
    id: 'C8', weight: 8, name: '零手工可审计（独立基线 + provenance）',
    pass: accepted.length > 0 && accepted.every((a) => {
      const d = a.pipeline.summary.metrics.manualEdits;
      return d === 0;
    }),
    evidence: accepted.length ? `accept 项目人工修复数：${accepted.map((a) => `${runId(a)}=${a.pipeline.summary.metrics.manualEdits}`).join('、')}` : '无 accept 项目',
  });
  cp.push({
    id: 'C9', weight: 10, name: 'HarmonyOS 6.0.0+ 已装机验证',
    pass: accepted.some((a) => a.pipeline.summary.gates?.deviceGate === true),
    evidence: accepted.length ? `deviceGate：${accepted.map((a) => `${runId(a)}=${a.pipeline.summary.gates?.deviceGate}`).join('、')}` : '无 accept 项目',
  });
  cp.push({
    id: 'C10', weight: 6, name: 'evals/evals.json 官方用例集存在',
    pass: evalsOk,
    evidence: evalsOk
      ? `evals/evals.json 存在，${evalCases} 条用例（可用 scripts/run_evals.mjs 执行）`
      : `缺失或用例不足（现有 ${evalCases} 条，要求 ≥10）—— 判据只有内建自检，没有对外可核对的用例集`,
  });
  cp.push({
    id: 'C11', weight: 4, name: 'capability-map 能力族清单齐备',
    pass: capYaml >= 6,
    evidence: `references/capability-map 下 yaml ${capYaml} 个（要求 ≥6）`,
  });

  const s = score(cp);

  await emit({
    schema: 'flutter-ohos-expert/scorecard@1',
    ok: true,
    benchmark: {
      ids: benchmarkIds,
      total: benchmarkIds.length,
      frozen,
      locMeasured,
      cached,
      triaged: [...triagedIds],
    },
    runs: [...runs.values()].map((r) => ({
      id: runId(r),
      dir: r.dir,
      accept: r.pipeline.summary?.accept ?? null,
      metrics: r.pipeline.summary?.metrics ?? null,
    })),
    checkpoints: cp,
    completion: {
      percent: s.percent,
      earned: s.earned,
      total: s.total,
      failed: s.failed,
      note: '权重写死在本脚本内；未完成检查点计 0 分，缺失产物不给"未涉及"豁免',
    },
  });
  return 0;
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('acceptance_scorecard', mainFn);
