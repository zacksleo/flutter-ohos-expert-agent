#!/usr/bin/env node
// 验收完成度记分卡。
//
// 为什么需要它：验收指标是"编译成功率 ≥80% / 功能完备度 ≥80% / 人工修复 0 / 已装机验证"，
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
import { parseSimpleYaml } from './shared/simple-yaml.mjs';
import { classifyAdmission } from './parse_errors.mjs';
import { auditCapabilityMap } from './capability_map_audit.mjs';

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

export function runGeneratedAt(r) {
  const t = Date.parse(r?.pipeline?.generatedAt ?? '');
  return Number.isFinite(t) ? t : null;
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
    if (!prev) { byId.set(id, e); continue; }
    // ★ 按 pipeline.generatedAt 取最新，不能按目录名字符串排序。
    //   实测反例：'l1_ollama-accept-20261110' > 'bench-20261125-l1_ollama'（'l' > 'b'），
    //   目录名排序会把 11-10 的旧 accept 顶掉当天的真实结果 —— 这正是"数字虚高"的来源。
    const t = runGeneratedAt(e);
    const tp = runGeneratedAt(prev);
    if (t != null && (tp == null || t > tp)) byId.set(id, e);
    else if (t == null && tp == null && String(e.dir) > String(prev.dir)) byId.set(id, e);
  }
  return byId;
}

/**
 * 编译成功率（分母=已跑）：只用于看"跑过的项目里错在哪"。
 *
 * ★ 这个数字**不能**当验收指标：1/1 通过会显示 100%，而验收要求是 10 个项目里 ≥8 个通过。
 *   验收口径见 compileRateOver()（分母固定为基准集规模）与 acceptanceNumbers()。
 */
export function compileRate(runs) {
  const ran = [...runs.values()].filter((r) => r.pipeline?.summary?.metrics?.compileSuccess != null);
  const ok = ran.filter((r) => r.pipeline.summary.metrics.compileSuccess === true).length;
  return { ran: ran.length, ok, rate: ran.length ? ok / ran.length : null };
}

/** 验收口径的编译成功率：分母 = 基准集项目数，不是"已跑"项目数。 */
export function compileRateOver(runs, denominator) {
  const ran = [...runs.values()].filter((r) => r.pipeline?.summary?.metrics?.compileSuccess != null);
  const ok = ran.filter((r) => r.pipeline.summary.metrics.compileSuccess === true).length;
  return { ran: ran.length, ok, denominator, rate: denominator > 0 ? ok / denominator : null };
}

/**
 * 声明运行时（projects.yaml）vs 实测运行时（accept 项目的 doctor.json）。
 *
 * 为什么需要：旧清单声明 frameworkVersion 3.47.9-ohos-1.0.0，本机实测
 * 3.50.0+ohos-1.3.2 —— 声明与实测矛盾，却没有任何检查点会红。
 * "可复现"的前提是账本里的版本号就是跑出结论的那个版本。
 *
 * 两种缺失都返回 consistent=null（不判 pass 也不判 fail），由调用方决定如何呈现：
 * 没记录 ≠ 一致。
 */
export function runtimeCheck({ declared, actual, declaredDart, actualDart } = {}) {
  const norm = (v) => {
    if (typeof v !== 'string') return null;
    const t = v.trim().replace(/^v/i, '');
    return t ? t : null;
  };
  const d = norm(declared);
  const a = norm(actual);
  const dd = norm(declaredDart);
  const ad = norm(actualDart);
  if (!d || !a) {
    return { consistent: null, declared: d, actual: a, declaredDart: dd, actualDart: ad,
      reason: `缺声明值或实测值（declared=${d ?? 'null'} actual=${a ?? 'null'}），无法证明一致` };
  }
  if (d !== a) {
    return { consistent: false, declared: d, actual: a, declaredDart: dd, actualDart: ad,
      reason: `声明 frameworkVersion ${d} ≠ 实测 ${a}` };
  }
  // Dart 版本只在两边都有值时才比对：缺一边不能推出"不一致"，但也绝不能当成一致。
  if (dd && ad && dd !== ad) {
    return { consistent: false, declared: d, actual: a, declaredDart: dd, actualDart: ad,
      reason: `frameworkVersion 一致但 Dart ${dd} ≠ 实测 ${ad}` };
  }
  return { consistent: true, declared: d, actual: a, declaredDart: dd, actualDart: ad,
    reason: dd && ad ? 'frameworkVersion 与 Dart 版本均与声明一致' : 'frameworkVersion 一致（Dart 版本缺一边，未比对）' };
}

/** 运行时效：超窗即历史归档，不得计入当前验收。 */
export function isStaleRun(r, nowMs, freshDays) {
  const t = runGeneratedAt(r);
  if (t == null) return true;           // 取不到时间就无法证明"当前"，按历史处理
  return t > nowMs || nowMs - t > freshDays * 86400000;
}

/** 项目准入结论：是否属于"上游源码自身在当前 Dart 上就跑不起来"。 */
export function admissionOf(r) {
  return r?.admission?.verdict ?? r?.pipeline?.summary?.metrics?.admission?.verdict ?? null;
}

/**
 * 从归档 eval-report.json 补读三个数字。
 *
 * 为什么需要：eval 以非零码退出（结论 reject）时它仍写完整报告，
 * 旧版 run_pipeline 只认 rc===0 才写 summary.metrics，于是"编译成功=true"
 * 被丢成 null，记分卡把已编译成功的项目算成未通过。
 *
 * 补读必须证明"这份报告属于这次运行"，否则上一轮遗留的报告会把旧结论抬上来：
 *   ① 该次 pipeline 里 eval 阶段确实跑过（status !== 'skipped'）；
 *   ② 报告的 generatedAt 不早于 pipeline.generatedAt 减 maxAgeMs；
 *   ③ 报告不晚于 pipeline.generatedAt（晚于说明时间线不自洽）。
 * 任一不满足就返回 ok:false，调用方保持 metrics = null（不猜）。
 */
export function evalMetricsOf(pipeline, report, maxAgeMs = 3 * 3600 * 1000) {
  const evalStage = pipeline?.stages?.find((st) => st.id === 'eval');
  if (!evalStage || evalStage.status === 'skipped') return { ok: false, reason: 'eval 阶段未执行' };
  const gen = Date.parse(report?.generatedAt ?? '');
  const runAt = Date.parse(pipeline?.generatedAt ?? '');
  if (!Number.isFinite(gen) || !Number.isFinite(runAt)) return { ok: false, reason: '缺时间戳，无法证明同源' };
  if (gen > runAt + 60_000) return { ok: false, reason: `报告晚于 pipeline（${report.generatedAt} > ${pipeline.generatedAt}）` };
  if (runAt - gen > maxAgeMs) {
    return { ok: false, reason: `报告早于本轮 ${Math.round((runAt - gen) / 60000)} 分钟，判为上一轮遗留` };
  }
  return {
    ok: true,
    metrics: {
      compileSuccess: report?.metrics?.compileSuccess?.value ?? null,
      featureCompleteness: report?.metrics?.featureCompleteness?.display ?? null,
      featureRatio: report?.metrics?.featureCompleteness?.value ?? null,
      manualEdits: report?.metrics?.manualEdits?.value ?? null,
      blockers: report?.blockers ?? [],
    },
  };
}

/**
 * 是否真的尝试过构建：以 build 阶段**实际执行**为准，不以 eval 是否产出 metrics 为准。
 *
 * ★ run_pipeline 会把未执行的阶段也写进 stages（status='skipped'）。
 *   旧实现只判断 `some(s => s.id === 'build')`，于是 triage 就失败、build 从未启动的
 *   项目（l2_mhabit）也被算成"已跑构建" —— attempted 虚高，适配归因口径被稀释。
 *   证据：bench-20261125-l2_mhabit/pipeline.json 的 build 阶段 status='skipped'。
 */
export function wasBuilt(r) {
  if (r?.pipeline?.stages?.some((s) => s.id === 'build' && s.status !== 'skipped')) return true;
  if (r?.pipeline?.summary?.metrics?.compileSuccess != null) return true;
  return Boolean(r?.admission);
}

/**
 * 验收三指标的唯一取数口。
 * 分母固定为基准集（ids.length），并把"历史归档 / 未跑 / 上游不兼容 / 适配失败"分开报。
 */
const meetsFeatureTarget = (ratio) => typeof ratio === 'number'
  && Number.isFinite(ratio) && ratio >= 0.8 - Number.EPSILON;

export function acceptanceNumbers({ runs, ids, nowMs = Date.now(), freshDays = 7 }) {
  // ★ 只有基准集成员才能进分子/分母。跑通一个非成员（如许可不允许入库的 GPL 项目）
  //   在旧实现里会把 attempted/compileOk/features 一起抬高 —— 数字洗绿。
  //   非成员结果保留在 ignoredNonMembers 里供定位，但不参与任何验收比值。
  const all = [...runs.values()];
  const inBenchmark = (r) => ids.includes(runId(r));
  const list = all.filter(inBenchmark);
  const ignoredNonMembers = all.filter((r) => !inBenchmark(r)).map(runId).filter(Boolean);
  const current = list.filter((r) => !isStaleRun(r, nowMs, freshDays));
  const stale = list.filter((r) => isStaleRun(r, nowMs, freshDays));
  const denominator = ids.length;
  const attempted = current.filter(wasBuilt);
  // 阶段 2（triage）就失败、build 从未启动的项目：单列"构建前受阻"，
  // 不计入 attempted（否则把"没跑"记成"跑失败"），但也绝不从严格分母里剔除。
  const preBuildBlockedRuns = current.filter((r) => !wasBuilt(r) && r.preBuildBlock);
  const ok = attempted.filter((r) => r.pipeline?.summary?.metrics?.compileSuccess === true);
  const accepted = current.filter((r) => r.pipeline?.summary?.accept === true);
  const verdicts = attempted.map(admissionOf);
  const features = current.map((r) => r.pipeline?.summary?.metrics?.featureRatio)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  // ★ 人工修复必须区分"测了 0 处"与"根本没测"：
  //   eval 被 skip 的项目 manualEdits 是 null，不能把它和 0 混在一个总和里，
  //   否则"全项目人工修复 1 处"会把 3 个未审计项目当成干净项目（P-181）。
  const manualPairs = current
    .map((r) => ({ id: runId(r), v: r.pipeline?.summary?.metrics?.manualEdits }))
    .filter((p) => typeof p.v === 'number' && Number.isFinite(p.v));
  const manual = manualPairs.map((p) => p.v);
  return {
    denominator,
    attempted: attempted.length,
    coverage: denominator ? attempted.length / denominator : null,
    compileOk: ok.length,
    compileRate: denominator ? ok.length / denominator : null,
    rateAmongAttempted: attempted.length ? ok.length / attempted.length : null,
    // 构建前受阻（如依赖求解失败）：已定位原因但没到 build，单列不混淆
    preBuildBlocked: preBuildBlockedRuns.length,
    preBuildBlockedUpstream: preBuildBlockedRuns.filter((r) => r.preBuildBlock?.upstream === true).length,
    preBuildBlockedDetail: preBuildBlockedRuns.map((r) => ({
      id: runId(r), kind: r.preBuildBlock?.kind ?? null, upstream: r.preBuildBlock?.upstream === true,
    })),
    // 适配归因口径：剔除"当前 Dart/Flutter 根本编不过的旧源码"之后的分母。
    // 这不是把失败洗绿 —— 严格口径（compileRate）照旧按基准集全量算，
    // 这里只回答第二个问题："排除上游不兼容后，鸿蒙适配本身掉链子了吗"。
    admittedDenominator: attempted.length - verdicts.filter((v) => v === 'rejected-upstream').length,
    rateAmongAdmitted: (attempted.length - verdicts.filter((v) => v === 'rejected-upstream').length) > 0
      ? ok.length / (attempted.length - verdicts.filter((v) => v === 'rejected-upstream').length)
      : null,
    upstreamRejected: verdicts.filter((v) => v === 'rejected-upstream').length,
    adaptationFailed: verdicts.filter((v) => v === 'adaptation-failure').length,
    admitted: verdicts.filter((v) => v === 'admitted').length,
    featureCompleteness: features.length ? features.reduce((a, b) => a + b, 0) / features.length : null,
    featureMeasured: features.length,
    manualEditsTotal: manual.length ? manual.reduce((a, b) => a + b, 0) : null,
    manualEditsMax: manual.length ? Math.max(...manual) : null,
    manualEditsMeasuredProjects: manualPairs.length,
    // 未测 = 基准集里没有数值的项目，包含"根本没跑过"的（没跑更不算 0 处）。
    manualEditsUnmeasured: ids.filter((id) => !manualPairs.some((p) => p.id === id)),
    acceptCount: accepted.length,
    accepted: accepted.map(runId),
    acceptedRuns: accepted,
    ignoredNonMembers,
    current: current.map(runId),
    stale: stale.map((r) => ({ id: runId(r), generatedAt: r.pipeline?.generatedAt ?? null, accept: r.pipeline?.summary?.accept ?? null })),
  };
}

/** 把 allAchieved=false 的原因逐条写出来（每条带实际值）。 */
export function describeAllAchieved(a) {
  const reasons = [];
  if (!a) return ['缺少 acceptance 结果'];
  if (!(typeof a.compileRate === 'number' && a.compileRate >= 0.8)) {
    reasons.push(`编译成功率 ${a.compileRate ?? 'null'} < 0.8（分母=${a.denominator ?? 'null'}）`);
  }
  if (!meetsFeatureTarget(a.featureCompleteness)) {
    reasons.push(`功能完备度 ${a.featureCompleteness ?? 'null'} < 0.8（已测 ${a.featureMeasured ?? 0}/${a.denominator ?? 'null'} 个项目）`);
  } else if (a.featureMeasured !== a.denominator) {
    reasons.push(`功能完备度只测了 ${a.featureMeasured ?? 0}/${a.denominator ?? 'null'} 个项目 —— 未测不得按满分计`);
  }
  if (a.manualEditsMax !== 0) reasons.push(`人工修复最大值 ${a.manualEditsMax ?? 'null'} ≠ 0`);
  else if (a.manualEditsMeasuredProjects !== a.denominator) {
    reasons.push(`人工修复只测了 ${a.manualEditsMeasuredProjects}/${a.denominator} 个项目 —— 未测不得按 0 计`);
  }
  return reasons;
}

/**
 * 三指标是否同时达成（纯函数）。
 *
 * ★ 为什么必须是"测满分母"而不是"已测的都为 0"（记分卡实测事故）：
 *   旧实现只看 manualEditsMax === 0。当 10 个项目只测了 8 个、这 8 个都是 0 时，
 *   manualEditsMax=0 → allAchieved=true，等于把 2 个未审计项目默认成"0 处修复"。
 *   这与 S15/S17 的严格口径自相矛盾（未测不得按 0 计），一个通过结论配一个
 *   没测满的分母，复核的人无法重算。
 */
export function judgeAllAchieved(a) {
  if (!a || typeof a !== 'object') return false;
  const compileOk = typeof a.compileRate === 'number' && a.compileRate >= 0.8;
  // 与人工修复同理：比例只能从已测项目计算。未测满分母时，1/10 个项目为 1.0
  // 不能代表整个基准集完备；必须同时要求 featureMeasured === denominator。
  const featureOk = meetsFeatureTarget(a.featureCompleteness)
    && a.featureMeasured === a.denominator;
  const manualOk = a.manualEditsMax === 0
    && a.denominator > 0
    && a.manualEditsMeasuredProjects === a.denominator;
  return Boolean(compileOk && featureOk && manualOk);
}

/**
 * 分母可达性（纯函数）。
 *
 * 为什么需要：C6 要求「编译成功率 ≥ 80%（分母 = 基准集全部项目）」。
 * 若基准集里有 N 个项目在**鸿蒙适配之前**就解析不了依赖（空安全下界、version solving），
 * 那它们永远不可能变成「编译成功」—— 此时上限 (分母-受阻)/分母 就是这道题的天花板。
 * 旧实现只报一个 fail，读者会以为是"适配还不够努力"，而真相是**分母凑不出 80%**。
 *
 * 只做算术，不放宽口径：pass 判定仍按严格 compileRate ≥ required。
 */
export function denominatorViability({ denominator, upstreamBlocked, required = 0.8 } = {}) {
  const d = Number(denominator);
  if (!Number.isFinite(d) || d <= 0) {
    return { denominator: 0, blocked: 0, attainable: 0, max: null, required, reachable: null };
  }
  const blocked = Math.max(0, Math.min(Number(upstreamBlocked) || 0, d));
  const attainable = d - blocked;
  const max = attainable / d;
  return { denominator: d, blocked, attainable, max, required, reachable: max >= required };
}

/**
 * 分型覆盖率分子（纯函数）。
 *
 * 两个条件同时满足才算"已判定"：① triage 阶段 pass；② 该项目 triage.json 的 unresolved=0。
 * 并且 ★ 只统计基准集成员：把一个非成员（例如许可不允许入库的仓库）分型跑通，
 * 不能把 5/10 写成 6/10 —— 分子分母必须是同一集合。
 */
export function triageTally({ runs, ids, triageById, nowMs = Date.now(), freshDays = 7 }) {
  const triaged = [];
  const blocked = [];
  for (const r of runs.values()) {
    const id = runId(r);
    if (!id || !ids.includes(id)) continue;
    if (isStaleRun(r, nowMs, freshDays)) continue;
    const passed = r.pipeline?.stages?.some((st) => st.id === 'triage' && st.status === 'pass');
    if (!passed) continue;
    const unresolved = triageById.get(id)?.unresolved ?? null;
    if (unresolved === 0) triaged.push(id);
    else blocked.push(`${id}(unresolved=${unresolved ?? '?'})`);
  }
  return { triaged: triaged.sort(), blocked };
}

/**
 * 构建覆盖口径（纯函数，便于负向锁定）。
 *
 * 分母必须严格按"已跑构建"与"基准集全量"分开：
 *   buildCoverage   = 编译成功 / 已跑构建（已尝试构建的项目里成功率）
 *   buildSuccess    = 编译成功 / 基准集全量（严格验收口径）
 * 零尝试时两者都是 null，不得出现 0/0=NaN 或把"没跑"记成成功。
 */
export function buildCoverageOf(acceptance, denominator) {
  const succeeded = acceptance.compileOk;
  const attempted = acceptance.attempted;
  return {
    buildAttempted: attempted,
    buildSucceeded: succeeded,
    buildCoverage: attempted ? succeeded / attempted : null,
    buildSuccess: denominator ? succeeded / denominator : null,
  };
}

/**
 * 单项目的"首个阻塞阶段"。
 *
 * 只回答一个问题：这个项目现在卡在哪，下一刀切哪里。
 * 顺序必须固定，否则同一份结果会给出不同归因：
 *   快照 → 依赖/分型 → 构建 → 功能 → 人工 → 真机 → accepted
 *
 * 纯函数，便于用负向用例锁住优先级（S18）。
 */
export function firstBlockerOf({ run, triage, cached, snapshot, nowMs, freshDays }) {
  if (!cached) return { stage: 'cache', code: 'not-cached' };
  if (!snapshot) return { stage: 'snapshot', code: 'not-snapshotted' };
  if (run && isStaleRun(run, nowMs, freshDays)) {
    return { stage: 'run', code: 'stale-run', detail: run.pipeline?.generatedAt ?? null };
  }
  if (run?.pipeline?.summary?.accept === true) return { stage: 'accepted', code: 'accepted' };
  // 依赖解析已在 build 之前被判定为上游不兼容时，它比"还有几个依赖没判定"更根本。
  if (run?.preBuildBlock) {
    return {
      stage: 'prebuild',
      code: `prebuild-${run.preBuildBlock.kind ?? 'blocked'}`,
      upstream: run.preBuildBlock.upstream === true,
      detail: run.preBuildBlock.reason ?? null,
    };
  }
  // triage 产物存在就先报分型结论：它比"有没有 run 目录"更能解释为什么没到 build。
  if (typeof triage?.unresolved === 'number' && triage.unresolved > 0) {
    return { stage: 'triage', code: 'triage-unresolved', unresolved: triage.unresolved, total: triage.total ?? null };
  }
  if (!run) return { stage: 'run', code: 'not-run' };

  if (!wasBuilt(run)) {
    const block = run.preBuildBlock;
    if (block) {
      return {
        stage: 'prebuild',
        code: `prebuild-${block.kind ?? 'blocked'}`,
        upstream: block.upstream === true,
        detail: block.reason ?? null,
      };
    }
    if (!triage) return { stage: 'triage', code: 'triage-missing' };
    return { stage: 'build', code: 'build-not-run' };
  }

  // ★ 构建阶段跑了、但准入判定是"上游不兼容"（如 build.mjs S2b 拦下的声明 SDK 上限过旧）：
  //   这不是鸿蒙适配失败。矩阵首个阻塞必须写成 prebuild-upstream-incompatible，否则
  //   同一份结果会出现"矩阵说 build-failed、验收汇总说 upstreamRejected"两种归因。
  if (run.admission?.verdict === 'rejected-upstream') {
    return {
      stage: 'prebuild',
      code: 'prebuild-upstream-incompatible',
      upstream: true,
      detail: run.admission.reason ?? null,
    };
  }

  const m = run.pipeline?.summary?.metrics ?? {};
  if (m.compileSuccess !== true) return { stage: 'build', code: 'build-failed', detail: m.blockers?.[0] ?? null };
  if (m.featureRatio == null) return { stage: 'eval', code: 'feature-unmeasured', detail: m.featureCompleteness ?? null };
  if (m.featureRatio < 0.8) return { stage: 'eval', code: 'feature-incomplete', value: m.featureRatio };
  if (typeof m.manualEdits !== 'number') return { stage: 'eval', code: 'manual-edits-unmeasured' };
  if (m.manualEdits > 0) return { stage: 'eval', code: 'manual-edits', value: m.manualEdits };
  if (run.pipeline?.summary?.gates?.deviceGate !== true) return { stage: 'verify', code: 'device-unverified' };
  return { stage: 'eval', code: 'not-accepted' };
}

/** 逐项目状态矩阵：每个数字都能落到具体项目和首个阻塞阶段。 */
export function buildProjectMatrix({ ids, tiers = {}, runs, triageById = new Map(), cachedIds = [], snapshotIds = [], featureManifests = [], nowMs, freshDays }) {
  const featureSet = new Set(featureManifests.map((f) => f.replace(/\.json$/, '')));
  return ids.map((id) => {
    const run = runs.get(id) ?? null;
    const triage = triageById.get(id) ?? null;
    const blocker = firstBlockerOf({
      run,
      triage,
      cached: cachedIds.includes(id),
      snapshot: snapshotIds.includes(id),
      nowMs,
      freshDays,
    });
    return {
      id,
      tier: tiers[id] ?? null,
      cached: cachedIds.includes(id),
      snapshot: snapshotIds.includes(id),
      featureManifest: featureSet.has(id),
      triaged: Boolean(triage && triage.unresolved === 0),
      unresolved: triage?.unresolved ?? null,
      run: run?.dir ?? null,
      buildAttempted: run ? wasBuilt(run) : false,
      compileSuccess: run?.pipeline?.summary?.metrics?.compileSuccess ?? null,
      featureRatio: run?.pipeline?.summary?.metrics?.featureRatio ?? null,
      manualEdits: run?.pipeline?.summary?.metrics?.manualEdits ?? null,
      accepted: run?.pipeline?.summary?.accept === true,
      firstBlocker: blocker,
    };
  });
}

/**
 * 人工修复的**归档补读**口径（与严格口径分栏，不合并）。
 *
 * 为什么需要：项目被重新判型后，eval 可能整体 skipped（例如 l1_osc 从"build 失败"
 * 改判为"构建前受阻"），严格口径就再也读不到上一轮审计到的 1 处人工修改。
 * 若只报"total=1"，就等于把"没测"当成"没改" —— 这是漏报，不是严谨。
 *
 * 规则：
 *   ① 每个项目取**最新**的一条审计（generatedAt 大的胜出）；
 *   ② 只接受数值型 value，null/缺失一律算未测，不得补 0；
 *   ③ 调用方负责时效过滤（超窗的归档不得当当前证据）。
 * 输出里 projects 保留 file / generatedAt / files，便于第三方逐条复核。
 */
export function manualEditsAudit(entries, ids) {
  const byId = new Map();
  for (const e of entries) {
    if (!e || !ids.includes(e.id)) continue;
    if (typeof e.value !== 'number' || !Number.isFinite(e.value)) continue;
    const prev = byId.get(e.id);
    if (!prev) { byId.set(e.id, e); continue; }
    const t = Date.parse(e.generatedAt ?? '');
    const tp = Date.parse(prev.generatedAt ?? '');
    if (Number.isFinite(t) && (!Number.isFinite(tp) || t > tp)) byId.set(e.id, e);
  }
  const projects = [...byId.values()]
    .map((e) => ({ id: e.id, value: e.value, files: e.files ?? [], generatedAt: e.generatedAt ?? null, file: e.file ?? null }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const vals = projects.map((p) => p.value);
  return {
    total: vals.length ? vals.reduce((a, b) => a + b, 0) : null,
    maxPerProject: vals.length ? Math.max(...vals) : null,
    measuredProjects: projects.length,
    unmeasured: ids.filter((id) => !byId.has(id)),
    projects,
  };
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
      const anyRoot = path.resolve('/tmp/any');
      const repoRoot = path.resolve('/tmp/repo');
      const cases = [
        [path.join(anyRoot, '.claude', 'skills', 'flutter-ohos-expert', 'scripts'), path.join(anyRoot, '.claude', 'skills', 'flutter-ohos-expert')],
        [path.join(anyRoot, '.agents', 'skills', 'flutter-ohos-expert', 'scripts'), path.join(anyRoot, '.agents', 'skills', 'flutter-ohos-expert')],
        [path.join(repoRoot, '.deveco', 'skills', 'flutter-ohos-expert', 'scripts'), path.join(repoRoot, '.deveco', 'skills', 'flutter-ohos-expert')],
      ];
      const got = cases.map(([inp, want]) => skillRootOf(inp) === want);
      // ★ every() 在空集合上恒真 —— 必须先硬条件保证集合非空（D13 的教训）
      push('S6', 'Skill 根只取 scripts/ 父目录：换任一宿主布局都成立',
        cases.length === 3 && got.length === 3 && got.every(Boolean), JSON.stringify(got));
    }

    // S7 历史归档不得计入当前验收（accept=true 也不行）
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const runs = new Map([['l1_ollama', {
        dir: 'l1_ollama-accept-20261110',
        pipeline: {
          generatedAt: '2026-11-10T00:00:00Z', project: { id: 'l1_ollama' },
          summary: { accept: true, metrics: { compileSuccess: true, featureRatio: 1, manualEdits: 0 } },
        },
      }]]);
      const a = acceptanceNumbers({ runs, ids: ['l1_ollama', 'l1_osc'], nowMs: now, freshDays: 7 });
      push('S7', '超窗的历史 accept 归档不算当前验收（stale 只做历史留档）',
        a.acceptCount === 0 && a.compileOk === 0 && a.stale.length === 1,
        JSON.stringify({ acceptCount: a.acceptCount, compileOk: a.compileOk, stale: a.stale.length }));
    }

    // S8 编译成功率分母 = 基准集规模，不是"已跑"
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const runs = new Map([['a', {
        dir: 'a',
        pipeline: { generatedAt: '2026-11-25T00:00:00Z', project: { id: 'a' }, summary: { accept: false, metrics: { compileSuccess: true } } },
      }]]);
      const a = acceptanceNumbers({ runs, ids: ['a', 'b', 'c', 'd', 'e'], nowMs: now, freshDays: 7 });
      push('S8', '编译成功率分母是基准集规模：1/5=20%，不得因只跑了 1 个而显示 100%',
        Math.abs(a.compileRate - 0.2) < 1e-9 && a.rateAmongAttempted === 1,
        `rate=${a.compileRate} amongAttempted=${a.rateAmongAttempted}`);
    }

    // S9 同一项目取 generatedAt 最新（目录名字典序会把旧 accept 顶上去）
    {
      const runs = collectRuns([
        { dir: 'l1_ollama-accept-20261110', pipeline: { schema: 'flutter-ohos-expert/pipeline@1', generatedAt: '2026-11-10T00:00:00Z', project: { id: 'l1_ollama' }, summary: { accept: true } } },
        { dir: 'bench-20261125-l1_ollama', pipeline: { schema: 'flutter-ohos-expert/pipeline@1', generatedAt: '2026-11-25T00:00:00Z', project: { id: 'l1_ollama' }, summary: { accept: false } } },
      ]);
      push('S9', "按 generatedAt 取最新：'l...' > 'b...' 不得让旧 accept 冒充当天结果",
        runs.get('l1_ollama').dir === 'bench-20261125-l1_ollama', runs.get('l1_ollama').dir);
    }

    // S10 上游 SDK 不兼容单列，但仍留在原始分母里（不偷偷变成 100%）
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const runs = new Map([['l1_osc', {
        dir: 'x',
        pipeline: { generatedAt: '2026-11-25T00:00:00Z', project: { id: 'l1_osc' },
          summary: { accept: false, metrics: { compileSuccess: false, admission: { verdict: 'rejected-upstream' } } } },
      }]]);
      const a = acceptanceNumbers({ runs, ids: ['l1_osc', 'l1_ebook'], nowMs: now, freshDays: 7 });
      push('S10', '上游不兼容单独计数，但原始编译成功率仍按基准集分母计算',
        a.upstreamRejected === 1 && a.compileRate === 0 && a.attempted === 1,
        JSON.stringify({ upstream: a.upstreamRejected, rate: a.compileRate, attempted: a.attempted }));
    }

    // S11 ★ 归档补读：同源报告接受，旧报告/未跑的 eval 一律拒绝（负向）
    {
      const pipeline = {
        generatedAt: '2026-11-25T01:40:00.000Z',
        stages: [{ id: 'eval', status: 'fail', rc: 1 }],
      };
      const fresh = {
        generatedAt: '2026-11-25T01:38:00.000Z',
        metrics: { compileSuccess: { value: true }, manualEdits: { value: 1 }, featureCompleteness: { value: null } },
      };
      const stale = { generatedAt: '2026-11-10T00:00:00.000Z', metrics: fresh.metrics };
      const skipped = { ...pipeline, stages: [{ id: 'eval', status: 'skipped' }] };
      const a = evalMetricsOf(pipeline, fresh);
      push('S11', '归档补读：同源报告取到 compileSuccess=true；旧报告/未跑的 eval 拒绝（负向）',
        a.ok === true && a.metrics.compileSuccess === true && a.metrics.manualEdits === 1
        && evalMetricsOf(pipeline, stale).ok === false
        && evalMetricsOf(pipeline, {}).ok === false
        && evalMetricsOf(skipped, fresh).ok === false,
        `fresh=${a.ok}/${a.metrics?.compileSuccess} stale=${evalMetricsOf(pipeline, stale).ok} empty=${evalMetricsOf(pipeline, {}).ok} skipped=${evalMetricsOf(skipped, fresh).ok}`);
    }

    // S12 ★ 两个口径必须同时存在：严格按全量分母；适配口径剔除上游不兼容，
    //      剔除后没有样本时必须是 null（不许 0/0 变成 100%）。
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const mk = (id, ok2, verdict) => [id, {
        dir: id,
        pipeline: { generatedAt: '2026-11-25T00:00:00Z', project: { id },
          summary: { accept: false, metrics: { compileSuccess: ok2, admission: { verdict } } } },
      }];
      const runs = new Map([mk('l1_ollama', true, 'admitted'), mk('l1_osc', false, 'rejected-upstream')]);
      const a = acceptanceNumbers({ runs, ids: ['l1_ollama', 'l1_osc', 'l1_ebook'], nowMs: now, freshDays: 7 });
      const b = acceptanceNumbers({ runs: new Map([mk('l1_osc', false, 'rejected-upstream')]), ids: ['l1_osc'], nowMs: now, freshDays: 7 });
      push('S12', '两个口径并存：严格 1/3；适配口径 1/1；全是上游不兼容时适配口径为 null（负向）',
        Math.abs(a.compileRate - 1 / 3) < 1e-9 && a.rateAmongAdmitted === 1 && a.upstreamRejected === 1
        && b.rateAmongAdmitted === null && b.compileRate === 0,
        `strict=${a.compileRate} admitted=${a.rateAmongAdmitted} allUpstream=${b.rateAmongAdmitted}`);
    }

    // S13 ★ 未执行的 build 阶段（status=skipped）不得算"已跑构建"
    {
      const mk = (status) => ({ pipeline: { stages: [{ id: 'build', status }], summary: { metrics: null } } });
      push('S13', 'build 阶段 status=skipped 不算已跑；pass 才算（负向）',
        wasBuilt(mk('skipped')) === false && wasBuilt(mk('pass')) === true,
        `skipped=${wasBuilt(mk('skipped'))} pass=${wasBuilt(mk('pass'))}`);
    }

    // S14 ★ 构建前受阻单列：attempted 不虚高，严格分母不变，四类之和守恒
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const mk = (id, stages, extra = {}) => [id, {
        dir: id,
        ...extra,
        pipeline: { generatedAt: '2026-11-25T00:00:00Z', project: { id }, stages, summary: { accept: false, metrics: null } },
      }];
      const runs = new Map([
        mk('l2_mhabit', [{ id: 'triage', status: 'fail' }, { id: 'build', status: 'skipped' }],
          { preBuildBlock: { kind: 'version-solving', upstream: true } }),
        mk('l1_osc', [{ id: 'build', status: 'fail' }]),
        mk('l1_ollama', [{ id: 'build', status: 'pass' }]),
      ]);
      runs.get('l1_osc').pipeline.summary.metrics = { compileSuccess: false, admission: { verdict: 'rejected-upstream' } };
      runs.get('l1_ollama').pipeline.summary.metrics = { compileSuccess: true, admission: { verdict: 'admitted' } };
      const a = acceptanceNumbers({ runs, ids: ['l2_mhabit', 'l1_osc', 'l1_ollama', 'never'], nowMs: now, freshDays: 7 });
      const parts = a.upstreamRejected + a.adaptationFailed + a.admitted + a.preBuildBlocked
        + (a.denominator - a.attempted - a.preBuildBlocked);
      push('S14', '构建前受阻单列：attempted=2、preBuildBlocked=1、notRun=1，四类之和=分母',
        a.attempted === 2 && a.preBuildBlocked === 1 && a.preBuildBlockedUpstream === 1
        && parts === a.denominator && a.rateAmongAdmitted === 1,
        JSON.stringify({ attempted: a.attempted, preBuild: a.preBuildBlocked, parts, denom: a.denominator, admittedRate: a.rateAmongAdmitted }));
    }

    // S15 ★ 人工修复必须区分"测了 0 处"与"没测"
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const mk = (id, manual) => [id, {
        dir: id,
        pipeline: { generatedAt: '2026-11-25T00:00:00Z', project: { id },
          stages: [{ id: 'build', status: 'pass' }],
          summary: { accept: false, metrics: { compileSuccess: false, manualEdits: manual } } },
      }];
      const a = acceptanceNumbers({
        runs: new Map([mk('a', 0), mk('b', null), mk('c', 1)]),
        ids: ['a', 'b', 'c', 'd'], nowMs: now, freshDays: 7,
      });
      push('S15', '人工修复：measuredProjects=2、unmeasured=[b,d]、total=1（null 不得按 0 计入，否向）',
        a.manualEditsMeasuredProjects === 2 && a.manualEditsTotal === 1
        && JSON.stringify(a.manualEditsUnmeasured) === JSON.stringify(['b', 'd']),
        JSON.stringify({ measured: a.manualEditsMeasuredProjects, total: a.manualEditsTotal, unmeasured: a.manualEditsUnmeasured }));
    }

    // S16 ★ 归档补读：同项目取最新一条；非数值/未入基准集一律拒绝（负向）
    {
      const audit = manualEditsAudit([
        { id: 'l1_osc', value: 1, generatedAt: '2026-11-25T01:29:00Z', file: 'old' },
        { id: 'l1_osc', value: 2, generatedAt: '2026-11-25T01:40:00Z', file: 'new' },
        { id: 'l1_osc', value: null, generatedAt: '2026-11-25T02:00:00Z' },
        { id: 'ghost', value: 9, generatedAt: '2026-11-25T02:00:00Z' },
      ], ['l1_osc', 'l1_ebook']);
      push('S16', '归档补读：同项目取最新数值（忽略更新的 null）、非基准集项目不计入（负向）',
        audit.total === 2 && audit.projects.length === 1 && audit.projects[0].file === 'new'
        && JSON.stringify(audit.unmeasured) === JSON.stringify(['l1_ebook']),
        JSON.stringify({ total: audit.total, projects: audit.projects, unmeasured: audit.unmeasured }));
    }

    // S17 ★ 归档补读不得污染严格口径：两条口径必须分开报
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const runs = new Map([['l1_osc', {
        dir: 'l1_osc',
        pipeline: { generatedAt: '2026-11-25T00:00:00Z', project: { id: 'l1_osc' },
          stages: [{ id: 'triage', status: 'fail' }, { id: 'eval', status: 'skipped' }],
          summary: { accept: false, metrics: null } },
        preBuildBlock: { kind: 'dart-sdk-null-safety-floor', upstream: true },
      }]]);
      const a = acceptanceNumbers({ runs, ids: ['l1_osc'], nowMs: now, freshDays: 7 });
      const audit = manualEditsAudit([{ id: 'l1_osc', value: 1, generatedAt: '2026-11-25T00:30:00Z' }], ['l1_osc']);
      push('S17', '严格口径保持 null（不拿归档抬数），归档口径单独得 1 —— 两条口径不得合并',
        a.manualEditsTotal === null && a.manualEditsMeasuredProjects === 0 && audit.total === 1,
        JSON.stringify({ strict: a.manualEditsTotal, audit: audit.total }));
    }

    // S18 逐项目矩阵：首个阻塞阶段必须有稳定优先级，不能同一份结果两种归因
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const run = {
        dir: 'r', preBuildBlock: null,
        pipeline: {
          generatedAt: '2026-11-25T00:00:00Z', project: { id: 'a' },
          stages: [{ id: 'build', status: 'fail' }],
          summary: { accept: false, metrics: { compileSuccess: true, featureRatio: null, manualEdits: 1 } },
        },
      };
      const matrix = buildProjectMatrix({
        ids: ['a', 'b', 'c'], tiers: { a: 'L1', b: 'L1', c: 'L1' },
        runs: new Map([['a', run]]),
        triageById: new Map([['a', { unresolved: 0 }], ['b', { unresolved: 42 }]]),
        cachedIds: ['a', 'b'], snapshotIds: ['a', 'b', 'c'], featureManifests: [], nowMs: now, freshDays: 7,
      });
      const byId = Object.fromEntries(matrix.map((r) => [r.id, r.firstBlocker.code]));
      push('S18', '逐项目矩阵：未缓存→未快照→分型未决→构建→功能，优先级固定',
        byId.a === 'feature-unmeasured' && byId.b === 'triage-unresolved' && byId.c === 'not-cached',
        JSON.stringify(byId));
    }

    // S20 ★ 上游不兼容的归因一致性：build 跑了但准入判 rejected-upstream 时，
    //       矩阵首个阻塞必须是 prebuild-upstream-incompatible，不能显示成 build-failed。
    //       实测事故：l2_pikapika 在 S2b 被拦，汇总算 upstreamRejected，矩阵却写 build-failed。
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const run = {
        dir: 'r2', preBuildBlock: null,
        admission: { verdict: 'rejected-upstream', reason: '上游 SDK 上限过旧' },
        pipeline: {
          generatedAt: '2026-11-25T00:00:00Z', project: { id: 'u' },
          stages: [{ id: 'build', status: 'fail' }],
          summary: { accept: false, metrics: { compileSuccess: false, featureRatio: null } },
        },
      };
      const matrix = buildProjectMatrix({
        ids: ['u'], runs: new Map([['u', run]]),
        triageById: new Map([['u', { unresolved: 0 }]]),
        cachedIds: ['u'], snapshotIds: ['u'], featureManifests: [], nowMs: now, freshDays: 7,
      });
      const b = matrix[0].firstBlocker;
      push('S20', '矩阵归因：准入 rejected-upstream → prebuild-upstream-incompatible（不是 build-failed）',
        b.stage === 'prebuild' && b.code === 'prebuild-upstream-incompatible' && b.upstream === true,
        JSON.stringify({ stage: b.stage, code: b.code, upstream: b.upstream }));
    }

    // S19 ★ 构建覆盖字段契约：acceptanceNumbers 返回 compileOk（不是 ok）；
    //       2 次尝试 0 成功必须是 0%，拼错字段会变 NaN，这里把它钉死。
    {
      const now = Date.parse("2026-11-25T00:00:00Z");
      const mk = (id, ok2) => [id, {
        dir: id,
        pipeline: { generatedAt: "2026-11-25T00:00:00Z", project: { id },
          stages: [{ id: "build", status: "pass" }],
          summary: { accept: false, metrics: { compileSuccess: ok2 } } },
      }];
      const a = acceptanceNumbers({
        runs: new Map([mk("a", false), mk("b", false)]),
        ids: ["a", "b", "c", "d", "e"], nowMs: now, freshDays: 7,
      });
      const cov = buildCoverageOf(a, 5);
      const zero = buildCoverageOf({ compileOk: 0, attempted: 0 }, 5);
      push("S19", "构建覆盖：2 次尝试 0 成功 → 0%（不是 null/NaN）；0 次尝试 → null；不得用不存在的 .ok 字段",
        cov.buildSucceeded === 0 && cov.buildCoverage === 0 && cov.buildSuccess === 0
        && zero.buildCoverage === null,
        JSON.stringify({ hasOkField: "ok" in a, cov, zero }));
    }

    // S21 ★ 运行时一致性：声明与实测矛盾必须红；缺值只能是 null（"无法证明"），
    //       绝不能因为"没记录"就判一致 —— 那会把版本漂移洗成通过。
    {
      const same = runtimeCheck({ declared: '3.50.0+ohos-1.3.2', actual: '3.50.0+ohos-1.3.2',
        declaredDart: '3.14.0', actualDart: '3.14.0' });
      const drift = runtimeCheck({ declared: '3.47.9-ohos-1.0.0', actual: '3.50.0+ohos-1.3.2' });
      const dartDrift = runtimeCheck({ declared: '3.50.0+ohos-1.3.2', actual: '3.50.0+ohos-1.3.2',
        declaredDart: '3.14.0', actualDart: '3.13.0' });
      const missing = runtimeCheck({ declared: '3.50.0+ohos-1.3.2', actual: null });
      const prefixed = runtimeCheck({ declared: 'v3.50.0+ohos-1.3.2', actual: '3.50.0+ohos-1.3.2' });
      push('S21', '运行时一致性：版本相同才 true；版本/Dart 漂移 false；缺实测值 null（不得当一致）',
        same.consistent === true && drift.consistent === false && dartDrift.consistent === false
        && missing.consistent === null && prefixed.consistent === true,
        JSON.stringify({ same: same.consistent, drift: drift.consistent, dart: dartDrift.consistent,
          missing: missing.consistent, prefixed: prefixed.consistent }));
    }

    // S22 ★ 成员集合一致性：非基准集项目即使 triage/build 全绿，也不许进任何分子。
    //       反例（真实发生）：FlClash 跑通 triage 后 C7 从 4/10 变成 5/10，分子被非成员污染。
    {
      const now = Date.parse('2026-11-25T00:00:00Z');
      const gen = '2026-11-25T00:00:00Z';
      const mk = (id, opt = {}) => [id, {
        dir: `bench-${id}`,
        pipeline: { schema: 'flutter-ohos-expert/pipeline@1', generatedAt: gen,
          project: { id },
          stages: [
            { id: 'triage', status: opt.triage === false ? 'fail' : 'pass' },
            { id: 'build', status: 'pass' },
          ],
          summary: { accept: opt.accept === true,
            metrics: { compileSuccess: opt.compile === true, featureRatio: opt.feature ?? null, manualEdits: null } } },
      }];
      const runs = new Map([
        mk('l1_member_fail', { compile: false }),
        mk('l3_gpl_outsider', { compile: true, accept: true, feature: 1 }),
      ]);
      const ids = ['l1_member_fail', 'l2_member_unrun'];
      const a = acceptanceNumbers({ runs, ids, nowMs: now, freshDays: 7 });
      const tt = triageTally({ runs, ids,
        triageById: new Map([['l1_member_fail', { unresolved: 0 }], ['l3_gpl_outsider', { unresolved: 0 }]]),
        nowMs: now, freshDays: 7 });
      const memberOnly = a.attempted === 1 && a.compileOk === 0 && a.accepted.length === 0
        && a.featureMeasured === 0 && a.ignoredNonMembers.length === 1;
      const triageMemberOnly = tt.triaged.length === 1 && tt.triaged[0] === 'l1_member_fail';
      push('S22', '非基准集项目跑通也不进分子：attempted/compileOk/features/accept/triage 只计成员',
        memberOnly && triageMemberOnly,
        JSON.stringify({ attempted: a.attempted, compileOk: a.compileOk, accepted: a.accepted,
          featureMeasured: a.featureMeasured, ignored: a.ignoredNonMembers, triaged: tt.triaged }));
    }

    // S23 ★ 分母可达性：上游不兼容占比过大时，C6 的失败不是"适配不够"，是"分母凑不出 80%"。
    {
      const blocked3 = denominatorViability({ denominator: 10, upstreamBlocked: 3, required: 0.8 });
      const blocked1 = denominatorViability({ denominator: 10, upstreamBlocked: 1, required: 0.8 });
      const zero = denominatorViability({ denominator: 0, upstreamBlocked: 0, required: 0.8 });
      const over = denominatorViability({ denominator: 5, upstreamBlocked: 9, required: 0.8 });
      push('S23', '分母可达性：7/10=70%<80% 判不可达；9/10 可达；分母 0 → null；阻塞数超分母按分母截断',
        blocked3.reachable === false && blocked3.attainable === 7
        && blocked1.reachable === true
        && zero.max === null && zero.reachable === null
        && over.attainable === 0 && over.max === 0,
        JSON.stringify({ blocked3, blocked1: blocked1.reachable, zero: zero.max, over: over.attainable }));
    }

    // S25 ★ 功能完备度也必须测满分母：10 个项目只测 1 个且比例 1.0，不得全达成。
    {
      const base = { denominator: 10, compileRate: 0.8, featureCompleteness: 1,
        manualEditsMax: 0, manualEditsMeasuredProjects: 10 };
      const oneMeasured = judgeAllAchieved({ ...base, featureMeasured: 1 });
      const full = judgeAllAchieved({ ...base, featureMeasured: 10 });
      const detail = describeAllAchieved({ ...base, featureMeasured: 1 });
      push('S25', 'allAchieved 要求功能完备度测满分母；1/10 即使比例 1.0 也必须 false 并点名未测（负向）',
        oneMeasured === false && full === true && detail.some((x) => x.includes('1/10')),
        JSON.stringify({ oneMeasured, full, detail }));
    }

    // S24 ★ 三指标全达成必须"测满分母"：部分项目未审计时不许 allAchieved=true（负向）
    {
      const base = { denominator: 4, compileRate: 0.8, featureCompleteness: 1, manualEditsMax: 0, featureMeasured: 4 };
      const full = judgeAllAchieved({ ...base, manualEditsMeasuredProjects: 4 });
      const partial = judgeAllAchieved({ ...base, manualEditsMeasuredProjects: 3 });
      const dirty = judgeAllAchieved({ ...base, manualEditsMeasuredProjects: 4, manualEditsMax: 1 });
      const noFeature = judgeAllAchieved({ ...base, featureCompleteness: null, manualEditsMeasuredProjects: 4 });
      const noDenom = judgeAllAchieved({ ...base, denominator: 0, manualEditsMeasuredProjects: 0 });
      const detail = describeAllAchieved({ ...base, manualEditsMeasuredProjects: 3 });
      push('S24', 'allAchieved 要求人工修复测满分母；3/4 未测 → false 且说明里点名 3/4（负向）',
        full === true && partial === false && dirty === false && noFeature === false && noDenom === false
        && detail.some((x) => x.includes('3/4')),
        JSON.stringify({ full, partial, dirty, noFeature, noDenom, detail }));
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
  const config = parseSimpleYaml(yamlText);
  const projects = (config.projects ?? []).filter((p) => typeof p?.id === 'string');
  const benchmarkIds = [...new Set(projects.map((p) => p.id))];
  const frozen = config.frozen === true;
  const yamlRuntime = {
    frameworkVersion: config.runtime?.frameworkVersion ?? null,
    dartVersion: config.runtime?.dartVersion ?? null,
    apiVersion: config.runtime?.apiVersion ?? null,
  };
  const locMeasured = projects.filter((p) => p.locSource === 'measured').length;
  const tiers = Object.fromEntries(projects.map((p) => [p.id, p.tier]));

  // ── 结果目录 ──
  const resDirs = (await readdir(path.join(BENCH, 'results'), { withFileTypes: true }))
    .filter((d) => d.isDirectory()).map((d) => d.name);
  const entries = [];
  // 人工修复归档候选：与 pipeline 同目录的 eval-report.json（含 eval 被 skip 的轮次）。
  const auditCandidates = [];
  for (const d of resDirs) {
    const pj = await readJson(path.join(BENCH, 'results', d, 'pipeline.json'));
    if (!pj.value) continue;
    const entry = { dir: d, pipeline: pj.value };
    // eval 失败时 pipeline.summary.metrics 为 null（正确：不拿"没算"当满分），
    // 但"这个项目到底跑没跑构建、失败在上游还是适配"必须仍可判定 —— 直接读 build.json。
    const pid = runId(entry);
    if (pid && pj.value.stages?.some((s) => s.id === 'build' && s.status !== 'skipped')) {
      const bj = await readJson(path.join(BENCH, 'results', d, pid, 'build.json'));
      if (bj.value) entry.admission = classifyAdmission(bj.value);
    }
    // 没到 build 的项目：如果 triage 已把"为什么没判完"定位成依赖解析问题，
    // 记进 preBuildBlock —— 报表要能区分"没跑"和"跑到一半被上游挡住"。
    if (pid && !pj.value.stages?.some((s) => s.id === 'build' && s.status !== 'skipped')) {
      const tj = await readJson(path.join(BENCH, 'results', d, pid, 'triage.json'));
      const block = tj.value?.gate?.dependencyResolution;
      if (block) entry.preBuildBlock = block;
    }
    // metrics 缺失（eval 非零退出时旧版 pipeline 不写）→ 从归档 eval-report 补读，
    // 并强制同源校验；补读来的数字同样标注来源，便于复核。
    if (pid && pj.value.summary?.metrics?.compileSuccess == null) {
      const er = await readJson(path.join(BENCH, 'results', d, pid, 'eval-report.json'));
      const h = evalMetricsOf(pj.value, er.value);
      if (h.ok) {
        entry.pipeline = {
          ...pj.value,
          summary: { ...pj.value.summary, metrics: { ...pj.value.summary?.metrics, ...h.metrics } },
        };
        entry.metricsSource = 'eval-report.json（归档补读，同源已校验）';
      } else {
        entry.metricsSource = `null（${h.reason}）`;
      }
    }
    if (pid) {
      const auditReport = await readJson(path.join(BENCH, 'results', d, pid, 'eval-report.json'));
      const me = auditReport.value?.metrics?.manualEdits;
      if (typeof me?.value === 'number' && Number.isFinite(me.value)) {
        auditCandidates.push({
          id: pid,
          generatedAt: auditReport.value.generatedAt ?? null,
          value: me.value,
          files: me.detail?.manualFiles ?? [],
          file: `benchmarks/results/${d}/${pid}/eval-report.json`,
        });
      }
    }
    entries.push(entry);
  }
  // 时效窗口：默认 7 天。历史归档可以留档，但不得计入"当前验收"。
  const freshDays = Number(args['fresh-days'] ?? 7);
  const requestedNow = Date.parse(args.now ?? '');
  const nowMs = Number.isFinite(requestedNow) ? requestedNow : Date.now();
  const runs = collectRuns(entries.filter((entry) => (runGeneratedAt(entry) ?? -Infinity) <= nowMs));
  const acceptance = acceptanceNumbers({ runs, ids: benchmarkIds, nowMs, freshDays });
  // ★ 三指标口径的唯一出口：测满分母才可能 allAchieved（见 judgeAllAchieved 注释）
  const allAchieved = judgeAllAchieved(acceptance);
  // 归档候选同样受时效约束：超窗的旧审计只能留档，不能当"当前人工修复"。
  const auditFresh = auditCandidates.filter((e) => {
    const t = Date.parse(e.generatedAt ?? '');
    return Number.isFinite(t) && t <= nowMs && nowMs - t <= freshDays * 86400000;
  });
  const manualAudit = manualEditsAudit(auditFresh, benchmarkIds);
  // ★ 复用 acceptanceNumbers 的成员过滤结果：非基准集项目的 accept 不能进任何检查点。
  const accepted = acceptance.acceptedRuns;
  const modes = compileRate(runs);

  const runtimeAudits = [];
  const archiveAudits = [];
  for (const a of accepted) {
    const id = runId(a);
    const stateDir = path.join(BENCH, 'results', a.dir, id);
    const [doctor, report] = await Promise.all([
      readJson(path.join(stateDir, 'doctor.json')),
      readJson(path.join(stateDir, 'eval-report.json')),
    ]);
    const actual = doctor.value?.resolved;
    runtimeAudits.push({
      id,
      frameworkVersion: actual?.frameworkVersion ?? null,
      dartSdkVersion: actual?.dartSdkVersion ?? null,
      source: actual ? `benchmarks/results/${a.dir}/${id}/doctor.json` : null,
      ...runtimeCheck({
        declared: yamlRuntime.frameworkVersion,
        actual: actual?.frameworkVersion,
        declaredDart: yamlRuntime.dartVersion,
        actualDart: actual?.dartSdkVersion,
      }),
    });
    const m = a.pipeline.summary?.metrics;
    const r = report.value?.metrics;
    const pass = r != null && m != null
      && r.featureCompleteness?.value != null && r.featureCompleteness.value === m.featureRatio
      && r.manualEdits?.value != null && r.manualEdits.value === m.manualEdits
      && typeof r.compileSuccess?.value === 'boolean' && r.compileSuccess.value === m.compileSuccess;
    archiveAudits.push({
      id, pass,
      evidence: `${id}: ${r
        ? `完备度=${r.featureCompleteness?.value}（pipeline=${m?.featureRatio}），人工=${r.manualEdits?.value}（pipeline=${m?.manualEdits}），编译=${r.compileSuccess?.value}（pipeline=${m?.compileSuccess}）`
        : '缺少 eval-report.json'}`,
    });
  }
  const actualRuntime = runtimeAudits.find((row) => row.consistent === false)
    ?? runtimeAudits.find((row) => row.source)
    ?? { frameworkVersion: null, dartSdkVersion: null, source: null };
  const rtCheck = {
    ...runtimeCheck({ declared: yamlRuntime.frameworkVersion }),
    ...actualRuntime,
  };
  const recomputeOk = archiveAudits.length > 0 && archiveAudits.every((row) => row.pass);
  const recomputeDetail = archiveAudits.map((row) => row.evidence).join('；') || '尚未验证';

  // ── 资产 ──
  const runnerOk = await exists(path.join(SKILL, 'scripts/run_pipeline.mjs'));
  const evalsJson = await readJson(path.join(SKILL, 'evals/evals.json'));
  const evalCases = (evalsJson.value?.cases ?? []).length;
  const evalsOk = Boolean(evalsJson.value) && evalCases >= 10;
  const capAudit = await auditCapabilityMap(path.join(SKILL, 'references/capability-map'));
  // 分型"已判定"必须 Gate 2 过：triage 阶段 pass **且** 该项目的 triage.json 里 unresolved=0。
  // 只算"跑过 triage"会把「有结论但留着未判定」也算进分子 —— 那正是 SKILL.md 说的"待定不是结论"。
  const triageById = new Map();
  // 读所有跑过的项目的 triage.json，而不仅是 stage=pass 的：
  // 失败项目也要在矩阵里显示 unresolved，否则"卡在分型"会被误读成"没跑"。
  for (const r of runs.values()) {
    const id = runId(r);
    if (!id) continue;
    const tj = await readJson(path.join(BENCH, 'results', r.dir, id, 'triage.json'));
    triageById.set(id, {
      unresolved: tj.value?.summary?.unresolved ?? tj.value?.unresolved?.length ?? null,
      total: tj.value?.summary?.total ?? null,
      gateReason: tj.value?.gate?.reason ?? null,
    });
  }
  const triage = triageTally({ runs, ids: benchmarkIds, triageById, nowMs, freshDays });
  const triagedIds = new Set(triage.triaged);
  const triageBlocked = triage.blocked;
  const cached = (await readdir(path.join(BENCH, '_cache'), { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory()).map((d) => d.name);
  const featureManifests = (await readdir(path.join(BENCH, 'features')).catch(() => []))
    .filter((f) => f.endsWith('.json')).sort();
  const snapshotIds = (await readdir(path.join(BENCH, 'snapshots')).catch(() => []))
    .filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
    .filter((id) => benchmarkIds.includes(id)).sort();
  const cachedIds = cached.filter((id) => benchmarkIds.includes(id)).sort();

  const projectMatrix = buildProjectMatrix({
    ids: benchmarkIds,
    tiers,
    runs,
    triageById,
    cachedIds,
    snapshotIds,
    featureManifests,
    nowMs,
    freshDays,
  });

  // ── 检查点 ──
  const cp = [];
  cp.push({
    id: 'C1', weight: 10, name: '一条命令可重跑',
    // ★ 显式矛盾（声明 3.47.9 / 实测 3.50.0）必须红：版本都对不上就谈不上可复现。
    //   两边缺值（consistent=null）不判红，但 evidence 必须写明"无法证明"。
    pass: runnerOk && accepted.length > 0 && rtCheck.consistent !== false,
    evidence: runnerOk
      ? `run_pipeline.mjs 存在，当前窗口内 accept ${accepted.length} 个（历史归档 ${acceptance.stale.length} 个不计入）`
        + `；工具链声明 ${yamlRuntime.frameworkVersion ?? '缺失'} / 实测 ${actualRuntime.frameworkVersion ?? '未记录'}`
        + `（${rtCheck.reason}）`
      : 'run_pipeline.mjs 缺失',
  });
  cp.push({
    id: 'C2', weight: 16, name: '至少一个项目在当前窗口 accept 且三指标达标',
    pass: accepted.length > 0,
    evidence: accepted.length
      ? accepted.map((a) => `${runId(a)}: 编译=${a.pipeline.summary.metrics.compileSuccess} 完备度=${a.pipeline.summary.metrics.featureRatio} 人工=${a.pipeline.summary.metrics.manualEdits}`).join('；')
      : `当前窗口（${freshDays} 天）内无 accept 项目；历史归档：${acceptance.stale.map((x) => `${x.id}@${x.generatedAt}`).join('、') || '无'}`,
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
  const viability = denominatorViability({
    denominator: acceptance.denominator,
    upstreamBlocked: acceptance.upstreamRejected + acceptance.preBuildBlockedUpstream,
    required: 0.8,
  });
  cp.push({
    id: 'C6', weight: 8, name: '编译成功率 ≥ 80%（分母=基准集全部项目）',
    pass: acceptance.compileRate != null && acceptance.compileRate >= 0.8,
    evidence: `通过 ${acceptance.compileOk}/${acceptance.denominator} = ${acceptance.compileRate == null ? 'null' : (acceptance.compileRate * 100).toFixed(1) + '%'}`
      + `；其中上游不兼容 ${acceptance.upstreamRejected + acceptance.preBuildBlockedUpstream}`
      + `（已跑 ${acceptance.upstreamRejected} + 构建前受阻 ${acceptance.preBuildBlockedUpstream}）`
      + `、适配失败 ${acceptance.adaptationFailed}、构建前受阻合计 ${acceptance.preBuildBlocked}`
      + `、未跑 ${acceptance.denominator - acceptance.attempted - acceptance.preBuildBlocked}`
      + `（另：已跑项目内成功率 ${modes.ok}/${modes.ran}，此数只供定位，不作验收）`
      + (viability.reachable === false
        ? `；★ 分母不可达：上游不兼容 ${viability.blocked}/${viability.denominator}，`
          + `即使其余全部成功也只有 ${viability.attainable}/${viability.denominator} = `
          + `${(viability.max * 100).toFixed(1)}% < ${(viability.required * 100).toFixed(0)}%，`
          + `必须先替换基准集成员，而不是继续修适配`
        : ''),
  });
  cp.push({
    id: 'C6b', weight: 8, name: '基准集构建覆盖率 ≥ 80%（已跑/应跑）',
    pass: acceptance.coverage != null && acceptance.coverage >= 0.8,
    evidence: `已跑 ${acceptance.attempted}/${acceptance.denominator} = ${acceptance.coverage == null ? 'null' : (acceptance.coverage * 100).toFixed(1) + '%'}`,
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
    evidence: accepted.length ? `当前 accept 项目人工修复数：${accepted.map((a) => `${runId(a)}=${a.pipeline.summary.metrics.manualEdits}`).join('、')}` : '当前窗口内无 accept 项目（历史归档不计入）',
  });
  cp.push({
    id: 'C9', weight: 10, name: '已装机验证（deviceGate 打开）',
    pass: accepted.some((a) => a.pipeline.summary.gates?.deviceGate === true),
    evidence: accepted.length ? `deviceGate：${accepted.map((a) => `${runId(a)}=${a.pipeline.summary.gates?.deviceGate}`).join('、')}` : '当前窗口内无 accept 项目（历史归档不计入）',
  });
  cp.push({
    id: 'C10', weight: 6, name: 'evals/evals.json 官方用例集存在',
    pass: evalsOk,
    evidence: evalsOk
      ? `evals/evals.json 存在，${evalCases} 条用例（可用 scripts/run_evals.mjs 执行）`
      : `缺失或用例不足（现有 ${evalCases} 条，要求 ≥10）—— 判据只有内建自检，没有对外可核对的用例集`,
  });
  cp.push({
    id: 'C11', weight: 4, name: 'capability-map 六族覆盖与证据齐备',
    pass: capAudit.ok && capAudit.stats.covered === capAudit.stats.canonicalFamilies,
    evidence: `六族覆盖 ${capAudit.stats.covered}/${capAudit.stats.canonicalFamilies}，能力族文件 ${capAudit.stats.files} 个，`
      + `缺族 [${capAudit.stats.missing.join(',') || '无'}]，结构问题 ${capAudit.problems.length} 条（capability_map_audit.mjs）`,
  });

  const s = score(cp);
  const coverage = buildCoverageOf(acceptance, benchmarkIds.length);

  await emit({
    schema: 'flutter-ohos-expert/scorecard@1',
    ok: true,
    benchmark: {
      ids: benchmarkIds,
      total: benchmarkIds.length,
      frozen,
      locMeasured,
      runtime: {
        declared: yamlRuntime,
        actual: actualRuntime,
        check: rtCheck,
      },
      cached: cachedIds,
      snapshots: snapshotIds,
      featureManifests,
      triaged: [...triagedIds],
      coverage: {
        denominator: benchmarkIds.length,
        frozen,
        locMeasured,
        snapshots: snapshotIds.length,
        cached: cachedIds.length,
        buildAttempted: coverage.buildAttempted,
        buildSucceeded: coverage.buildSucceeded,
        buildCoverage: coverage.buildCoverage,
        triageComplete: triagedIds.size,
        featureManifests: featureManifests.length,
        accepted: accepted.length,
        rates: {
          locMeasured: benchmarkIds.length ? locMeasured / benchmarkIds.length : null,
          snapshots: benchmarkIds.length ? snapshotIds.length / benchmarkIds.length : null,
          buildAttempted: benchmarkIds.length ? acceptance.attempted / benchmarkIds.length : null,
          buildSuccess: coverage.buildSuccess,
          triage: benchmarkIds.length ? triagedIds.size / benchmarkIds.length : null,
          featureManifests: benchmarkIds.length ? featureManifests.length / benchmarkIds.length : null,
          accepted: benchmarkIds.length ? accepted.length / benchmarkIds.length : null,
        },
      },
      projectMatrix,
    },
    runs: [...runs.values()].map((r) => ({
      id: runId(r),
      dir: r.dir,
      accept: r.pipeline.summary?.accept ?? null,
      metrics: r.pipeline.summary?.metrics ?? null,
    })),
    checkpoints: cp,
    // ★ 验收三指标单独成块：completion.percent 是"工程准备度"，不是验收达成率。
    //   两者混为一谈正是 2026-11-10 报告里 84.6% 被误读成"验收 84.6%"的原因。
    acceptance: {
      kind: '验收三指标（分母=基准集全部项目，历史归档不计入）',
      window: { freshDays, now: new Date(nowMs).toISOString(), current: acceptance.current, stale: acceptance.stale },
      compileSuccessRate: {
        value: acceptance.compileRate,
        ok: acceptance.compileOk,
        denominator: acceptance.denominator,
        attempted: acceptance.attempted,
        required: 0.8,
        pass: acceptance.compileRate != null && acceptance.compileRate >= 0.8,
        // 分母可达性：上游不兼容的成员再多也修不成"编译成功"，上限写清楚。
        viability,
        // 第二个数字：适配归因口径（严格口径见上面 value）
        admissionNormalized: {
          value: acceptance.rateAmongAdmitted,
          ok: acceptance.compileOk,
          denominator: acceptance.admittedDenominator,
          note: '分母=已跑构建-已跑内上游不兼容；构建前受阻的上游项目不计入该口径，严格口径见 value',
        },
        breakdown: {
          upstreamRejected: acceptance.upstreamRejected,
          adaptationFailed: acceptance.adaptationFailed,
          admitted: acceptance.admitted,
          // 构建前受阻（依赖求解等）单列：不是"适配失败"，也不是"没跑"
          preBuildBlocked: acceptance.preBuildBlocked,
          preBuildBlockedUpstream: acceptance.preBuildBlockedUpstream,
          // 上游不兼容总数 = 已跑构建内的 + build 之前就被依赖解析挡住的
          upstreamTotal: acceptance.upstreamRejected + acceptance.preBuildBlockedUpstream,
          notRun: acceptance.denominator - acceptance.attempted - acceptance.preBuildBlocked,
        },
      },
      featureCompleteness: {
        value: acceptance.featureCompleteness,
        measuredProjects: acceptance.featureMeasured,
        required: 0.8,
        pass: meetsFeatureTarget(acceptance.featureCompleteness),
        note: acceptance.featureMeasured === 0
          ? '没有任何项目产出可复算的功能完备度（探针全 SKIP 时必须是 null，不能记 0 或 100）'
          : null,
      },
      manualEdits: {
        total: acceptance.manualEditsTotal,
        maxPerProject: acceptance.manualEditsMax,
        measuredProjects: acceptance.manualEditsMeasuredProjects,
        unmeasured: acceptance.manualEditsUnmeasured,
        required: 0,
        pass: acceptance.manualEditsMax === 0 && acceptance.manualEditsMeasuredProjects === acceptance.denominator,
        note: acceptance.manualEditsMeasuredProjects === acceptance.denominator
          ? null
          : `严格口径只统计本轮 eval 产出：${acceptance.manualEditsMeasuredProjects}/${acceptance.denominator} 个项目有数值，`
            + `未测项目（${acceptance.manualEditsUnmeasured.join(', ') || '无'}）不得按 0 处计入；归档补读见 manualEditsAudit`,
      },
      // ★ 与严格口径分栏：不改写上面 total，只回答"把能读到的审计都算上，一共几处"。
      manualEditsAudit: {
        kind: '归档补读口径（同项目最新一次 eval-report.json，受时效窗口约束）',
        total: manualAudit.total,
        maxPerProject: manualAudit.maxPerProject,
        measuredProjects: manualAudit.measuredProjects,
        unmeasured: manualAudit.unmeasured,
        projects: manualAudit.projects,
      },
      acceptedProjects: acceptance.accepted,
      allAchieved,
      allAchievedDetail: describeAllAchieved(acceptance),
    },
    completion: {
      percent: s.percent,
      earned: s.earned,
      total: s.total,
      failed: s.failed,
      kind: '工程准备度（不是验收达成率；验收三指标见 acceptance 字段）',
      note: '权重写死在本脚本内；未完成检查点计 0 分，缺失产物不给"未涉及"豁免',
    },
  });
  return 0;
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('acceptance_scorecard', mainFn);
