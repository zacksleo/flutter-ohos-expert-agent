#!/usr/bin/env node
/**
 * benchmark_audit.mjs — 基准集冻结与审计（阶段 0 · 验收分母从 0 变 N）
 *
 * 存在的理由：`benchmarks/projects.yaml` 里的每一个字段都会进验收报告，
 * 而验收报告最容易被质疑的正是"这些数字哪来的"。所以清单不许手写，只许审计产出。
 *
 * 四种用法，职责不重叠：
 *   --yaml <path>      离线校验清单结构（配额 / SHA / 许可 / 分母口径）
 *   --snapshot         冻结源码指纹到 snapshots/<id>.json（需 --yaml，配 --cache / --id / --out）
 *   --project <dir>    审计一个**已 clone** 的工程（真实行数、真实依赖、真实 commit）
 *   --remote owner/repo 联网核验上游元数据（commit / license / pubspec），产出候选条目
 *
 * 刻意不做的事：
 *   · 不替人决定选哪个项目 —— 分层是否合理、规模是否够，是评审决策（D1）
 *   · 不把估算值写成实测值 —— `locSource` 必须标明 measured 还是 estimated
 *   · 不在没有实测时判 PASS —— 审计不到就报 `unknown`，不报 0
 *
 * 零依赖。联网只用 Node 内置 fetch，离线路径完全不触网。
 *
 * 用法：
 *   node benchmark_audit.mjs --yaml benchmarks/projects.yaml
 *   node benchmark_audit.mjs --yaml benchmarks/projects.yaml --snapshot --id l1_ebook
 *   node benchmark_audit.mjs --project /path/to/app --id l2_ebook
 *   node benchmark_audit.mjs --remote JideGuru/FlutterEbookApp
 *   node benchmark_audit.mjs --self-test
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import {
  isDir, isFile, readText, walk, emit, parseArgs, main, run, ensureDir,
} from './shared/utils.mjs';
import { parseSimpleYaml, tokenizeYaml } from './shared/simple-yaml.mjs';
import { assessRuntimeAdmission } from './shared/runtime-match.mjs';

// ─────────────────────────────────────────────────────────────
// 冻结口径（改这里等于改验收口径，必须同步改 README 与设计方案 §7.1）
// ─────────────────────────────────────────────────────────────

/** 四层配额。L4 只有 1 个：混合开发是能力面，不是数量面。 */
export const TIER_QUOTA = { L1: 3, L2: 4, L3: 2, L4: 1 };

/** 可进基准集的许可白名单。GPL/AGPL 一律不收 —— 分发与二次修改边界会牵扯验收方。 */
export const LICENSE_ALLOW = new Set(['MIT', 'Apache-2.0', 'BSD-3-Clause', 'BSD-2-Clause']);

/**
 * 各层插件数的**参考**区间，仅作提示、不作硬判。
 *
 * 区间来自本轮对 10 个高星真实应用的实测分布，**不是设计文档里的原假设**：
 * 原 §7.1 写 L1 是「≤3 个插件」，而实测最少的 flutter-osc 也有 4 个。
 * 真实 App 几乎必然同时用到存储 + 权限 + 文件，所以按 0~3 卡会让每一层都报警，
 * 报警一旦必然触发就等于没有报警 —— 那才是真正危险的状态。
 *
 * 真正的分层主维度是**代码行数**（见 projects.yaml 的 tieringNote），
 * 这里的区间只用来发现"明显跑偏"，例如把 20 个插件的项目塞进 L1。
 */
export const TIER_PLUGIN_RANGE = { L1: [0, 14], L2: [8, 18], L3: [2, 30], L4: [0, 999] };

/** 单项目 Dart 行数下限。低于此值不足以证明"中等规模"。 */
export const MIN_DART_LOC = 5000;

/** 验收原文是 10K 行量级，低于此值只作提示。 */
export const TARGET_DART_LOC = 10_000;

/**
 * 测试友好度（selection favorability）：把「选对测试有利的对象」从一句原则变成
 * 可复算的分数。
 *
 * 为什么需要它：G1–G7 各自是二值闸门，全过 =「能进分母」，但两个都过闸的成员
 * 未必一样「好测」——一个 5 插件、靠 waived analyze、blocker 要两个算子的成员，
 * 和一个干净单插件的成员，跑起来的失败密度完全不同。只报 problems=[] 看不出
 * 谁的测试成本更高，也就无法回答「要不要换人」。
 *
 * 三个硬口径（与 .mjs 其余部分一致）：
 *   ① 每个因子只吃清单里已有的实测字段，不猜；未知按不通过计（没测 ≠ 有利）。
 *   ② 不是拍脑袋权重：权重对应「这条不通时失败会不会被误记成适配能力」——
 *      准入/ pub get 不通（3）会让项目在适配前就死；analyze 不干净（2）让失败
 *      无法归因；其余是运行期成本提示（1）。
 *   ③ 分数只用于「选谁 / 换谁」，不得反推编译成功率或完备度。
 */
export const TESTABILITY_FACTORS = [
  { id: 'admitted', weight: 3, label: 'API 26 已验证运行时有解（G1）' },
  { id: 'pubGet', weight: 3, label: '本机 pub get 退出码 0（G2）' },
  { id: 'analyze', weight: 2, label: '上游 lib analyze 无 error 或平台增量全豁免（G6）' },
  { id: 'plugins', weight: 1, label: '直接插件数落在该层参考区间' },
  { id: 'measuredLoc', weight: 1, label: '规模为实测 loc（非估算 / 计划）' },
  { id: 'blockers', weight: 1, label: '公共 blocker ≤1 且登记了修复算子' },
];
export const TESTABILITY_MAX = TESTABILITY_FACTORS.reduce((n, f) => n + f.weight, 0);
/** strong ≥ 9/11、ok ≥ 6/11，其余 weak。阈值写死，改阈值必须同步改 F28/F29。 */
export const TESTABILITY_GRADE = { strong: 9, ok: 6 };

/**
 * analyzeWaiver 的合法性判定（唯一实现：审计与测试友好度共用，避免两处口径漂移）。
 *
 * 允许两种原因，且都必须可复核到「每一条 error」：
 *   platform-delta：全部 error 都是 TargetPlatform.ohos 缺口，数量必须等于 libErrors。
 *   toolchain-drift：上游 SDK 漂移（如 flutter_gen 合成包移除）导致的 error，
 *     必须逐条给出 pattern + count + why + rerun，且 Σcount === libErrors。
 *     只有一条"整体豁免"不算证据，一律拒绝。
 */
export function analyzeWaiverState(p = {}) {
  const libErrors = Number(p.upstreamAnalyze?.libErrors ?? NaN);
  const w = p.analyzeWaiver;
  if (w == null) return { ok: false, reason: '缺 analyzeWaiver' };
  if (typeof w !== 'object') return { ok: false, reason: 'analyzeWaiver 必须是对象，不允许一句话豁免' };
  if (typeof w.evidence !== 'string' || w.evidence.trim().length < 8) {
    return { ok: false, reason: 'analyzeWaiver 缺 evidence' };
  }
  if (w.cause === 'platform-delta') {
    if (Number(w.platformDeltaErrors) !== libErrors) {
      return { ok: false, reason: `platformDeltaErrors=${w.platformDeltaErrors ?? '(缺)'} 与实测 libErrors=${libErrors} 不等 —— 还有非平台原因的 error` };
    }
    return { ok: true, cause: 'platform-delta', total: libErrors };
  }
  if (w.cause === 'toolchain-drift') {
    const patterns = Array.isArray(w.patterns) ? w.patterns : [];
    if (!patterns.length) return { ok: false, reason: 'toolchain-drift 必须逐条列出 patterns（pattern/count/why/rerun）' };
    let sum = 0;
    for (let i = 0; i < patterns.length; i += 1) {
      const it = patterns[i] ?? {};
      if (typeof it.pattern !== 'string' || it.pattern.trim().length < 4) {
        return { ok: false, reason: `patterns[${i}].pattern 缺失（至少 4 字符）` };
      }
      const count = Number(it.count);
      if (!Number.isInteger(count) || count <= 0) {
        return { ok: false, reason: `patterns[${i}].count 必须是正整数` };
      }
      if (typeof it.why !== 'string' || it.why.trim().length < 8) {
        return { ok: false, reason: `patterns[${i}].why 缺失（说明与鸿蒙无关的原因）` };
      }
      if (typeof it.rerun !== 'string' || it.rerun.trim().length < 8) {
        return { ok: false, reason: `patterns[${i}].rerun 缺失（可复跑命令）` };
      }
      sum += count;
    }
    if (sum !== libErrors) {
      return { ok: false, reason: `patterns count 合计=${sum} 与实测 libErrors=${libErrors} 不等 —— 还有未归因的 error` };
    }
    return { ok: true, cause: 'toolchain-drift', total: sum, patterns: patterns.length };
  }
  return { ok: false, reason: `cause=${w.cause ?? '(缺)'} 不在允许值内（只允许 platform-delta / toolchain-drift）` };
}

/**
 * 计算单个成员的测试友好度。
 * @param p 清单里的项目对象
 * @param ctx.admitted 是否在 API 26 已验证运行时有解；可以是布尔或 null（未知）
 * @returns {{id,score,max,grade,factors:Array<{id,weight,pass,evidence}>}}
 */
export function testabilityOf(p = {}, ctx = {}) {
  const admitted = ctx.admitted === true;
  const pluginCount = Array.isArray(p.plugins) ? p.plugins.length : Number(p.pluginCount ?? 0);
  const range = TIER_PLUGIN_RANGE[p.tier];
  const inRange = Array.isArray(range) ? pluginCount >= range[0] && pluginCount <= range[1] : false;

  const a = p.upstreamAnalyze;
  const libErrors = Number(a?.libErrors ?? NaN);
  const cleanAnalyze = a?.status === 'clean' && libErrors === 0;
  const waivedAnalyze = a?.status === 'errors' && analyzeWaiverState(p).ok;
  const analyzeOk = cleanAnalyze || waivedAnalyze;

  const keys = Array.isArray(p.blockerKeys) ? p.blockerKeys : [];
  const fix = p.blockerFix && typeof p.blockerFix === 'object' ? p.blockerFix : {};
  const blockersOk = keys.length <= 1 && keys.every((k) => {
    const f = fix[k];
    return Boolean(f?.operator) && typeof f?.evidence === 'string' && f.evidence.trim().length >= 8;
  });

  const factors = [
    { id: 'admitted', weight: 3, pass: admitted,
      evidence: ctx.admitted == null ? 'admitted=null（未知，按不通过计）' : `admitted=${admitted}` },
    { id: 'pubGet', weight: 3, pass: p.pubGet === 'passed',
      evidence: `pubGet=${p.pubGet ?? '(缺)'}` },
    { id: 'analyze', weight: 2, pass: analyzeOk,
      evidence: cleanAnalyze ? 'clean/0 error' : waivedAnalyze ? 'errors 全为平台增量且已豁免' : `status=${a?.status ?? '(缺)'} libErrors=${a?.libErrors ?? '(缺)'}` },
    { id: 'plugins', weight: 1, pass: inRange,
      evidence: `plugins=${pluginCount} range=${Array.isArray(range) ? `[${range[0]},${range[1]}]` : '(无)'}` },
    { id: 'measuredLoc', weight: 1, pass: p.locSource === 'measured',
      evidence: `locSource=${p.locSource ?? '(缺)'}` },
    { id: 'blockers', weight: 1, pass: blockersOk,
      evidence: keys.length ? `blockerKeys=${keys.length} fix=${keys.filter((k) => fix[k]?.operator).length}` : 'blockerKeys=[]' },
  ];
  const score = factors.reduce((n, f) => n + (f.pass ? f.weight : 0), 0);
  const grade = score >= TESTABILITY_GRADE.strong ? 'strong' : score >= TESTABILITY_GRADE.ok ? 'ok' : 'weak';
  return { id: p.id ?? null, score, max: TESTABILITY_MAX, grade, factors };
}

/** 分层优先级：层越小，判定链越容易一次跑通，越该先跑。 */
export const TIER_RANK = { L1: 1, L2: 2, L3: 3 };
/** tier 缺失/写错时排最后——清单笔误不许把没验证过的成员顶到第一位。 */
export const UNKNOWN_TIER_RANK = 99;

/**
 * 建议验收顺序：先跑最便宜、最可能一次过的成员，让分母尽早出现真实分子。
 *
 * 排序键是全序且可复算（同输入必同输出）：
 *   tier 升序 → 友好度降序 → 直接插件数升序 → loc 升序 → id 字面序
 * 只排序不筛选：weak 成员照样列出（该被替换，而不是被藏起来）。
 */
export function acceptanceOrder(favorability = [], projectById = new Map()) {
  const meta = (id) => projectById.get(id) ?? {};
  const pluginsOf = (p) => (Array.isArray(p.plugins) ? p.plugins.length : Number(p.pluginCount ?? 999));
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  return [...favorability].sort((x, y) =>
    num(TIER_RANK[meta(x.id)?.tier], UNKNOWN_TIER_RANK) - num(TIER_RANK[meta(y.id)?.tier], UNKNOWN_TIER_RANK)
    || y.score - x.score
    || pluginsOf(meta(x.id)) - pluginsOf(meta(y.id))
    || num(meta(x.id)?.loc, Number.MAX_SAFE_INTEGER) - num(meta(y.id)?.loc, Number.MAX_SAFE_INTEGER)
    || String(x.id).localeCompare(String(y.id)));
}

// ─────────────────────────────────────────────────────────────
// 极简 YAML 子集解析（map / list / 标量 / 注释）
// ─────────────────────────────────────────────────────────────

/** 与 capability_map_audit 共用同一份 YAML 子集解析实现。 */
export const parseProjectsYaml = parseSimpleYaml;

/**
 * 运行时矩阵（references/runtimes.json）。
 * 准入判定必须和运行时探测共用同一张表，否则会出现"矩阵说有候选、triage 说没有"的分裂。
 */
export const RUNTIMES_PATH = path.resolve(import.meta.dirname, '..', 'references', 'runtimes.json');

export async function loadRuntimeMatrix(file = RUNTIMES_PATH) {
  try {
    const j = JSON.parse(await readFile(file, 'utf8'));
    return Array.isArray(j?.runtimes) ? j.runtimes : [];
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// 结构校验（纯函数，自检的主体）
// ─────────────────────────────────────────────────────────────

export function isSha40(s) {
  return typeof s === 'string' && /^[0-9a-f]{40}$/.test(s);
}

/** 冻结的 commit 不许是分支名或短 SHA —— 两者都会随上游移动或撞车。 */
export function checkCommitRef(value) {
  if (isSha40(value)) return { ok: true, kind: 'sha40' };
  if (typeof value !== 'string' || !value) return { ok: false, kind: 'missing', why: 'commit 缺失' };
  if (/^(master|main|HEAD|develop)$/.test(value)) {
    return { ok: false, kind: 'branch', why: `commit 写成了分支名 ${value}，随时会漂移` };
  }
  if (/^[0-9a-f]{7,12}$/.test(value)) {
    return { ok: false, kind: 'short', why: `commit 是短 SHA ${value}，无法唯一锁定` };
  }
  return { ok: false, kind: 'invalid', why: `commit 格式不合法：${value}` };
}

export function checkLicense(spdx) {
  if (!spdx) return { ok: false, why: 'license 缺失（无 LICENSE 文件或 GitHub 未识别）' };
  if (!LICENSE_ALLOW.has(spdx)) return { ok: false, why: `license ${spdx} 不在白名单 ${[...LICENSE_ALLOW].join('/')}` };
  return { ok: true };
}

/**
 * 单个项目的字段校验。
 * 关键点：`countedInDenominator=false` 的项目**仍然要过一遍结构校验**，
 * 只是不进分母 —— 否则"不计分母"会变成"可以随便填"。
 */
export function validateProject(p, index = 0) {
  const problems = [];
  const warns = [];
  const where = p?.id ? `projects[${p.id}]` : `projects[${index}]`;

  if (!p || typeof p !== 'object') return { problems: [`${where} 不是对象`], warns };

  if (!p.id) problems.push(`${where} 缺 id`);
  if (!p.tier) problems.push(`${where} 缺 tier`);
  else if (!TIER_QUOTA[p.tier]) problems.push(`${where} 的 tier=${p.tier} 不是 L1/L2/L3/L4`);

  const source = p.source ?? 'upstream';
  if (!['upstream', 'trimmed', 'custom'].includes(source)) {
    problems.push(`${where} 的 source=${source} 不是 upstream/trimmed/custom`);
  }

  if (source === 'custom') {
    // 自建样板没有上游仓库，commit 用 `self` 占位是合法的；
    // 但它必须说清"补的是哪个能力面"，否则就是个凑数的工程。
    if (!p.covers) problems.push(`${where} 是自建样板，必须写 covers（补的是哪个能力面）`);
    if (p.commit && p.commit !== 'self') warns.push(`${where} 是自建样板，commit 应为 self，实际 ${p.commit}`);
  } else {
    const c = checkCommitRef(p.commit);
    if (!c.ok) problems.push(`${where} ${c.why}`);
    if (!p.repo) problems.push(`${where} 缺 repo`);
    else if (!/^[\w.-]+\/[\w.-]+$/.test(p.repo)) problems.push(`${where} 的 repo=${p.repo} 不是 owner/name`);
  }

  const lic = checkLicense(p.license);
  if (!lic.ok && source !== 'custom') problems.push(`${where} ${lic.why}`);

  if (p.loc == null) problems.push(`${where} 缺 loc（Dart 行数）`);
  else if (typeof p.loc !== 'number' || p.loc <= 0) problems.push(`${where} 的 loc=${p.loc} 不是正数`);
  else if (p.loc < MIN_DART_LOC) warns.push(`${where} loc=${p.loc} 低于 ${MIN_DART_LOC}，规模不足`);

  if (!p.locSource) problems.push(`${where} 缺 locSource（measured / estimated / target）—— 估算与计划值不许冒充实测`);
  else if (!['measured', 'estimated', 'target'].includes(p.locSource)) {
    problems.push(`${where} 的 locSource=${p.locSource} 只能是 measured / estimated / target`);
  }
  // target = 尚未落地的样板，计划规模。它既不实测也不估算，所以不能进规模统计 ——
  // 否则"计划的 8000 行"会把中位数抬起来，看起来像真做过了。
  if (p.locSource === 'target' && !p.planned) {
    warns.push(`${where} locSource=target 却未标 planned=true`);
  }

  if (!Array.isArray(p.plugins)) problems.push(`${where} 的 plugins 必须是列表`);
  else {
    const range = TIER_PLUGIN_RANGE[p.tier];
    if (range && (p.plugins.length < range[0] || p.plugins.length > range[1])) {
      warns.push(`${where} ${p.tier} 预期 ${range[0]}~${range[1]} 个插件，实际 ${p.plugins.length} 个`);
    }
  }

  if (typeof p.countedInDenominator !== 'boolean') {
    problems.push(`${where} 缺 countedInDenominator（布尔）—— 分母口径不许隐含`);
  }

  // env 是运行时准入的唯一输入。没有它，「这个成员能不能在 API 26 上跑」就只能靠记忆。
  if (p.env != null) {
    if (typeof p.env !== 'object' || Array.isArray(p.env)) {
      problems.push(`${where} 的 env 必须是 {sdk, flutter}`);
    } else {
      for (const k of ['sdk', 'flutter']) {
        if (p.env[k] != null && typeof p.env[k] !== 'string') problems.push(`${where} 的 env.${k} 必须是字符串`);
      }
      if (!p.env.sdk && !p.env.flutter) problems.push(`${where} 的 env 为空 —— 要么不写，要么至少写 sdk`);
      if (!p.envEvidence) problems.push(`${where} 有 env 却缺 envEvidence（写清读的是哪份 pubspec、什么时间）`);
    }
  }

  // 上游自带 ohos/ 的工程是"已适配工程"，不是迁移前基准。快照阶段有 preMigrationProblem 拦，
  // 清单阶段也要拦 —— 否则一个已完成的工程进了分母，编译成功率就是白送的。
  if (source !== 'custom' && p.upstreamHasOhos === true) {
    problems.push(`${where} 上游已自带 ohos/，不能作为迁移前基准`);
  }

  // pub get 结果只有 passed/failed 两种。写 other 等于没写。
  if (p.pubGet != null && !['passed', 'failed'].includes(p.pubGet)) {
    problems.push(`${where} 的 pubGet=${p.pubGet} 只能是 passed / failed`);
  }

  // 判型预期与实测分离：`triageExpect` 是冻结时的预期，`triageActual` 只在跑完后才有。
  // 两者混在一个字段里，回看时就分不清"当初以为"和"实际是"。
  if (p.triageExpect && !['T0', 'T1', 'T2', 'T3', 'T-PLAT'].includes(p.triageExpect)) {
    problems.push(`${where} 的 triageExpect=${p.triageExpect} 不是合法判型`);
  }

  return { problems, warns };
}

/** 配额与分母口径的整体校验。 */
export function validateManifest(manifest, opts = {}) {
  const problems = [];
  const warns = [];
  const projects = Array.isArray(manifest.projects) ? manifest.projects : null;

  if (!projects) return { problems: ['projects 必须是列表'], warns, stats: null };
  if (!manifest.schema) problems.push('缺 schema 版本号');
  if (!manifest.runtime?.frameworkVersion) problems.push('缺 runtime.frameworkVersion（复现的权威依据）');
  else if (/\b(ohos|stable|beta|dev)\b(?!-)/.test(manifest.runtime.frameworkVersion) && !/\d+\.\d+\.\d+/.test(manifest.runtime.frameworkVersion)) {
    problems.push(`runtime.frameworkVersion=${manifest.runtime.frameworkVersion} 疑似 fvm 别名，必须是版本号`);
  }
  if (!manifest.runtime?.apiVersion) problems.push('缺 runtime.apiVersion');

  for (let i = 0; i < projects.length; i += 1) {
    const r = validateProject(projects[i], i);
    problems.push(...r.problems);
    warns.push(...r.warns);
  }

  // ── 运行时准入：把「选对测试有利的对象」变成可执行断言 ──
  // api-verified-only 的含义：每个上游成员必须在**目标 API 上装过机**的运行时上有解。
  // 只有未验证运行时有解的成员（Dart 2 工程 / 钉死旧 flutter 的工程）不是"难度大"，
  // 而是分母里放了一个无法到达的格子 —— 编译成功率会被它稀释，且归因不到适配能力。
  const policy = manifest.runtime?.admission?.policy ?? 'api-verified-only';
  const requiredApi = Number(opts.requiredApi ?? manifest.runtime?.admission?.requiredApi ?? 26);
  const runtimes = Array.isArray(opts.runtimes) ? opts.runtimes : null;
  const admission = {
    policy,
    requiredApi,
    matrixLoaded: Boolean(runtimes && runtimes.length),
    verified: [],
    unverified: [],
    inadmissible: [],
    noEnv: [],
  };
  if (runtimes && runtimes.length) {
    for (const p of projects) {
      if (!p?.id) continue;
      // 自建样板没有上游 pubspec，准入由它自己的脚手架报告负责，不在这里判。
      if ((p.source ?? 'upstream') === 'custom') continue;
      if (!p.env) { admission.noEnv.push(p.id); continue; }
      const v = assessRuntimeAdmission({ env: p.env, runtimes, requiredApi });
      if (v.status === 'admissible') admission.verified.push({ id: p.id, runtime: v.best.ohosTag, dart: v.best.dartVersion });
      else if (v.status === 'admissible-unverified') admission.unverified.push({ id: p.id, candidates: v.candidates.map((c) => c.ohosTag), why: v.why });
      else admission.inadmissible.push({ id: p.id, why: v.why });
    }
    for (const x of admission.inadmissible) {
      problems.push(`projects[${x.id}] 运行时准入不合格：${x.why}`);
    }
    for (const x of admission.unverified) {
      const msg = `projects[${x.id}] 只有未验证运行时上有候选（${x.candidates.join('、')}）—— 冻结前必须换成员或先 probe + 装机验证`;
      if (policy === 'api-verified-only' || manifest.frozen === true) problems.push(msg);
      else warns.push(msg);
    }
    for (const id of admission.noEnv) {
      const msg = `projects[${id}] 未记录 env（sdk/flutter）—— 运行时准入无法机器校验，冻结前必须补`;
      if (manifest.frozen === true) problems.push(msg);
      else warns.push(msg);
    }
  }

  // pub get 是"对测试有利"的第二道硬闸：解析失败的项目连适配都开始不了，
  // 它的失败会被算成鸿蒙适配失败，污染编译成功率与归因。
  for (const p of projects) {
    if (!p?.id) continue;
    if ((p.source ?? 'upstream') === 'custom') continue;
    if (p.pubGet === 'failed') {
      if (p.countedInDenominator === true) problems.push(`projects[${p.id}] pub get 实测失败却计入分母 —— 先换成员或修依赖`);
      else warns.push(`projects[${p.id}] pub get 实测失败（未计入分母）`);
    } else if (p.pubGet !== 'passed') {
      const msg = `projects[${p.id}] 未记录 pub get 实测结果（passed/failed）`;
      if (manifest.frozen === true) problems.push(msg);
      else warns.push(msg);
    }
  }

  // ── G6 上游可分析：lib/ 在当前运行时上必须 dart analyze 无 error ──
  // 为什么单独成闸：gallery 的 395 条 lib error 全部来自 Flutter 3.35 起移除的
  // 合成包 flutter_gen（package:flutter_gen/...），与鸿蒙适配无关。放进分母后，
  // 它的失败会被记成"工具没适配能力"，归因全错。G6 用一次只读 analyze 提前判死。
  const analyzeStats = { clean: [], errors: [], blocked: [], unmeasured: [], waived: [] };
  for (const p of projects) {
    if (!p?.id) continue;
    if ((p.source ?? 'upstream') === 'custom') continue;
    const a = p.upstreamAnalyze;
    const status = a?.status ?? 'unmeasured';
    if (status === 'clean' && Number(a?.libErrors ?? 0) === 0) analyzeStats.clean.push(p.id);
    else if (status === 'clean') {
      // status 与数字矛盾：不许用"我标了 clean"盖住实测 error 数
      problems.push(`projects[${p.id}] upstreamAnalyze.status=clean 但 libErrors=${a?.libErrors} —— 状态与实测数字矛盾`);
    } else if (status === 'errors') {
      analyzeStats.errors.push(p.id);
      const libErrors = Number(a?.libErrors);
      // 豁免只对「平台增量」开放：每一条 error 都必须是 TargetPlatform.ohos 缺口。
      // 数量对不上（platformDeltaErrors !== libErrors）就不是"全因平台"，不许豁免。
      const w = p.analyzeWaiver;
      let waiverProblem = null;
      if (w != null) {
        const st = analyzeWaiverState(p);
        if (!st.ok) waiverProblem = st.reason;
      }
      const msg = `projects[${p.id}] 上游 lib/ 在当前运行时 ${a?.libErrors ?? '?'} 个 analyze error（${a?.evidence ?? '无证据'}）—— 迁移前就编不过，失败无法归因到鸿蒙适配，先换成员`;
      if (p.countedInDenominator === true) {
        if (waiverProblem) {
          problems.push(msg);
          problems.push(`projects[${p.id}] analyzeWaiver 无效：${waiverProblem}`);
        } else if (w != null) analyzeStats.waived.push(p.id);
        else problems.push(msg);
      } else if (w != null && !waiverProblem) analyzeStats.waived.push(p.id);
      else warns.push(msg);
    } else if (status === 'blocked') {
      analyzeStats.blocked.push(p.id);
      const msg = `projects[${p.id}] 上游 analyze 未能完成（${a?.evidence ?? '无证据'}）—— 冻结前必须补齐或换成员`;
      if (manifest.frozen === true) problems.push(msg); else warns.push(msg);
    } else {
      analyzeStats.unmeasured.push(p.id);
      const msg = `projects[${p.id}] 未记录 upstreamAnalyze 实测——G6（上游可分析）未验证`;
      if (manifest.frozen === true) problems.push(msg); else warns.push(msg);
    }
  }

  // ── G7 公共 blocker 分散：同一上游 blocker 在分母里最多 1 个成员 ──
  // 实测事故：material_ui 1.11.1 同时命中 5 个成员，一个上游问题把编译成功率
  // 压到接近 0，且五个失败彼此不可区分。选型规则必须拦在清单里，而不是事后解释。
  const blockerPolicy = manifest.blockerPolicy ?? {};
  const maxPerKey = Number(blockerPolicy.maxMembersPerKey ?? 1);
  const maxFixedPerKey = Number(blockerPolicy.maxFixedMembersPerKey ?? 6);
  const extraKeys = Array.isArray(blockerPolicy.extraKeys) ? blockerPolicy.extraKeys : [];
  const blockerRegistry = new Map(KNOWN_DEP_BLOCKERS.map((b) => [b.key, b]));
  const knownKeys = new Set([...blockerRegistry.keys(), ...extraKeys]);
  // blockerIndex: key → [{ id, fixed }]；fixed 表示该成员声明了登记算子来修复这一 key。
  const blockerIndex = new Map();
  const blockerStats = { keys: {}, maxPerKey, maxFixedPerKey, violations: [] };
  for (const p of projects) {
    if (!p?.id) continue;
    if (p.blockerKeys == null) {
      if (p.countedInDenominator === true && (p.source ?? 'upstream') !== 'custom') {
        const msg = `projects[${p.id}] 缺 blockerKeys（没有就写 []）—— 公共 blocker 是否共线不许隐含`;
        if (manifest.frozen === true) problems.push(msg); else warns.push(msg);
      }
      continue;
    }
    if (!Array.isArray(p.blockerKeys)) { problems.push(`projects[${p.id}] blockerKeys 必须是列表`); continue; }
    for (const k of p.blockerKeys) {
      if (!knownKeys.has(k)) problems.push(`projects[${p.id}] blockerKeys 含未登记 key=${k}（登记在 KNOWN_DEP_BLOCKERS 或 blockerPolicy.extraKeys）`);
    }
    if (p.countedInDenominator !== true) continue;
    for (const k of p.blockerKeys) {
      // blockerFix 是"该 key 已被登记算子确定性修复"的声明；三重证据缺一不可。
      const fix = p.blockerFix && typeof p.blockerFix === 'object' ? p.blockerFix[k] : null;
      let fixed = false;
      if (fix) {
        const reg = blockerRegistry.get(k);
        if (!reg?.fix) {
          problems.push(`projects[${p.id}] blockerFix 声明了 ${k}，但该 key 没有登记修复算子 —— 未登记的"已修复"等于没有证据`);
        } else if (fix.operator !== reg.fix.operator) {
          problems.push(`projects[${p.id}] blockerFix.${k}.operator=${fix.operator ?? '(缺)'} 与登记算子 ${reg.fix.operator} 不一致`);
        } else if (typeof fix.evidence !== 'string' || fix.evidence.trim().length < 8) {
          problems.push(`projects[${p.id}] blockerFix.${k} 缺 evidence —— 修复必须留下可复核的产物路径或日志`);
        } else if (reg.pkg && (!p.resolved || p.resolved[reg.pkg] == null)) {
          problems.push(`projects[${p.id}] blockerFix.${k} 声称已修复，但 resolved 里读不到 ${reg.pkg} 版本 —— 修复对象不可复核`);
        } else {
          fixed = true;
        }
      }
      if (!blockerIndex.has(k)) blockerIndex.set(k, []);
      blockerIndex.get(k).push({ id: p.id, fixed });
    }
    // 实测 resolved 里能推出的 blocker 必须登记，不许漏报
    if (p.resolved && typeof p.resolved === 'object') {
      const measured = deriveBlockerKeys(p.resolved);
      const missing = measured.filter((k) => !p.blockerKeys.includes(k));
      if (missing.length) problems.push(`projects[${p.id}] resolved 实测命中 blocker=${missing.join('、')} 却未登记进 blockerKeys —— 漏报的共线成员会污染编译成功率`);
    }
  }
  for (const [k, members] of blockerIndex) {
    const unfixed = members.filter((m) => !m.fixed).map((m) => m.id);
    const fixed = members.filter((m) => m.fixed).map((m) => m.id);
    blockerStats.keys[k] = { unfixed, fixed };
    if (unfixed.length > maxPerKey) {
      blockerStats.violations.push({ key: k, mode: 'unfixed', members: unfixed });
      problems.push(`公共 blocker ${k} 在分母里命中 ${unfixed.length} 个未修复成员（${unfixed.join('、')}），上限 ${maxPerKey}：一个上游问题会同时压垮多个成员，编译成功率无法区分能力，须替换到只剩 ${maxPerKey} 个，或给成员写 blockerFix 声明已用登记算子修复`);
    }
    if (fixed.length > maxFixedPerKey) {
      blockerStats.violations.push({ key: k, mode: 'fixed', members: fixed });
      problems.push(`公共 blocker ${k} 声明已修复的成员有 ${fixed.length} 个（${fixed.join('、')}），上限 ${maxFixedPerKey}：同一个算子覆盖太多成员时，成功率测的是单个算子的覆盖面`);
    }
  }

  // id 唯一
  const ids = projects.map((p) => p?.id).filter(Boolean);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) problems.push(`id 重复：${[...new Set(dup)].join(',')}`);

  // 配额
  const byTier = {};
  for (const p of projects) {
    if (!p?.tier) continue;
    byTier[p.tier] = (byTier[p.tier] ?? 0) + 1;
  }
  for (const [tier, want] of Object.entries(TIER_QUOTA)) {
    const got = byTier[tier] ?? 0;
    if (got !== want) problems.push(`配额不符：${tier} 应为 ${want} 个，实际 ${got} 个`);
  }

  const counted = projects.filter((p) => p?.countedInDenominator === true);
  const total = projects.length;

  // 分母 = 0 时绝不报"通过"：这正是"看起来有清单、其实无法计算"的形态。
  if (counted.length === 0) problems.push('分母为 0：没有任何项目计入验收分母，编译成功率无法计算');
  if (counted.length !== total) {
    warns.push(`有 ${total - counted.length} 个项目不计入分母（自建样板），报告里必须单列`);
  }

  // 规模提示：分母内项目的行数中位数。排除 target（计划值），否则会虚高。
  const locEligible = counted.filter((p) => p.locSource !== 'target');
  const excludedFromLocStats = counted.filter((p) => p.locSource === 'target').map((p) => p.id);
  const locs = locEligible
    .map((p) => p.loc)
    .filter((n) => typeof n === 'number')
    .sort((a, b) => a - b);
  const median = locs.length ? locs[Math.floor(locs.length / 2)] : null;
  if (median != null && median < TARGET_DART_LOC) {
    warns.push(`计入分母的项目行数中位数 ${median}，低于 10K 量级；验收方可能质疑"中等规模"`);
  }

  // ★ 估算值 / 计划值能否放过，取决于清单处于哪个阶段。
  //   候选阶段（frozen=false）允许先用字节量折算，否则清单根本立不起来；
  //   冻结阶段（frozen=true）不允许 —— 估算误差 ±10%，一旦被抽查到，
  //   整份验收报告的可信度都会被连带质疑。
  const estimated = projects.filter((p) => p?.locSource === 'estimated');
  const planned = projects.filter((p) => p?.locSource === 'target');
  const frozenNow = manifest.frozen === true;
  // estimated（上游用字节量折算）与 target（自建样板的计划规模）是两件不同的事：
  // 前者是"还没 clone"，后者本来就没有上游可 clone。混在一条告警里会让真实风险被噪声稀释。
  if (estimated.length > 0 || (frozenNow && planned.length > 0)) {
    const names = [...estimated, ...(frozenNow ? planned : [])].map((p) => p.id);
    if (frozenNow) {
      problems.push(
        `frozen=true 但 ${names.length} 个项目的 loc 不是实测值（${names.join(',')}）—— 冻结前必须 clone 实测`,
      );
    } else if (estimated.length === projects.length) {
      warns.push('候选阶段：全部 loc 非实测。冻结（frozen=true）前必须逐个 clone 实测');
    } else {
      warns.push(`${estimated.length}/${projects.length} 个项目 loc 非实测（estimated）：${estimated.map((p) => p.id).join(',')}`);
    }
  }
  if (!frozenNow && planned.length > 0) {
    warns.push(`${planned.map((p) => p.id).join(',')} 的 loc 为计划规模（target），已排除出规模统计；冻结前须用实测值替换`);
  }

  // 口径漂移是可复算性的头号杀手：文档写 codeLines/lib，测量却给 totalLines/lib+test，
  // 差 10%~300%（gallery 的测试代码量是 lib 的 3 倍）—— 验收方无法复算，规模分层也失真。
  if (manifest.locMethod) {
    if (manifest.locMethod.metric && manifest.locMethod.metric !== LOC_BASIS.metric) {
      problems.push(`locMethod.metric=${manifest.locMethod.metric} 与验收口径 ${LOC_BASIS.metric} 不一致`);
    }
    if (manifest.locMethod.scope && manifest.locMethod.scope !== LOC_BASIS.scope) {
      problems.push(`locMethod.scope=${manifest.locMethod.scope} 与验收口径 ${LOC_BASIS.scope} 不一致`);
    }
  } else if (projects.some((p) => p?.locSource === 'measured')) {
    warns.push('清单有 measured loc 却未声明 locMethod（scope/metric）—— 口径无法机器复核');
  }

  // 逐层明细：只有总数看不出"哪一层没有实测 / 哪一层规模偏小"。
  // 这些是原始计数，不加权、不合成总分，避免又出现一个说不清来历的百分比。
  const byTierDetail = {};
  for (const tier of Object.keys(TIER_QUOTA)) {
    const group = projects.filter((p) => p?.tier === tier);
    const locsInTier = group
      .filter((p) => p?.locSource !== 'target' && typeof p?.loc === 'number')
      .map((p) => p.loc)
      .sort((a, b) => a - b);
    const pluginsInTier = group.reduce((n, p) => n + (Array.isArray(p?.plugins) ? p.plugins.length : 0), 0);
    byTierDetail[tier] = {
      quota: TIER_QUOTA[tier],
      count: group.length,
      denominator: group.filter((p) => p?.countedInDenominator === true).length,
      measured: group.filter((p) => p?.locSource === 'measured').length,
      estimated: group.filter((p) => p?.locSource === 'estimated').length,
      target: group.filter((p) => p?.locSource === 'target').length,
      locMedian: locsInTier.length ? locsInTier[Math.floor(locsInTier.length / 2)] : null,
      pluginTotal: pluginsInTier,
      ids: group.map((p) => p?.id).filter(Boolean),
    };
  }

  // ── 测试友好度排名：只给「已在分母里的上游成员」打分 ──
  //   自建样板没有上游 pubspec/analyze，硬套因子会把「不适用」算成「不利」，误导选型。
  //   分数不聚合进验收三指标，只回答两个问题：谁最稳、谁该被换。
  const admittedIds = new Set(admission.verified.map((x) => x.id));
  const favorability = counted
    .filter((p) => (p.source ?? 'upstream') !== 'custom')
    .map((p) => testabilityOf(p, { admitted: admittedIds.has(p.id) }))
    .sort((x, y) => y.score - x.score || String(x.id).localeCompare(String(y.id)));
  const weakMembers = favorability.filter((x) => x.grade === 'weak').map((x) => x.id);
  for (const id of weakMembers) {
    const msg = `projects[${id}] 测试友好度 weak（<${TESTABILITY_GRADE.ok}/${TESTABILITY_MAX}）—— 冻结前优先替换为 G1/G2/G6 全过且规模实测的成员`;
    if (manifest.frozen === true) problems.push(msg); else warns.push(msg);
  }
  const selection = {
    method: 'testabilityOf()：G1 准入 3 + G2 pubGet 3 + G6 analyze 2 + 插件区间 1 + 实测 loc 1 + blocker 有界 1；strong≥9 / ok≥6 / weak<6',
    max: TESTABILITY_MAX,
    ranked: favorability,
    weak: weakMembers,
    byGrade: {
      strong: favorability.filter((x) => x.grade === 'strong').map((x) => x.id),
      ok: favorability.filter((x) => x.grade === 'ok').map((x) => x.id),
      weak: weakMembers,
    },
  };

  // 建议验收顺序：写进账本，免得"先跑谁"每次靠人拍脑袋。
  const byIdForOrder = new Map(projects.map((p) => [p.id, p]));
  const order = acceptanceOrder(favorability, byIdForOrder).map((x, i) => {
    const p = byIdForOrder.get(x.id) ?? {};
    return {
      rank: i + 1,
      id: x.id,
      tier: p.tier ?? null,
      score: x.score,
      grade: x.grade,
      plugins: Array.isArray(p.plugins) ? p.plugins.length : Number(p.pluginCount ?? 0),
      loc: typeof p.loc === 'number' ? p.loc : null,
    };
  });
  selection.order = order;
  selection.first = order.length ? order[0].id : null;

  const measuredProjects = projects.filter((p) => p.locSource === 'measured');
  const pluginNames = projects.flatMap((p) => Array.isArray(p?.plugins) ? p.plugins : []);
  const locsAll = projects
    .filter((p) => p?.locSource !== 'target' && typeof p?.loc === 'number')
    .map((p) => p.loc)
    .sort((a, b) => a - b);

  return {
    analyzeStats,
    blockerStats,
    problems,
    warns,
    stats: {
      total,
      countedInDenominator: counted.length,
      byTier,
      byTierDetail,
      medianLoc: median,
      minLoc: locsAll.length ? locsAll[0] : null,
      maxLoc: locsAll.length ? locsAll[locsAll.length - 1] : null,
      measuredLoc: measuredProjects.length,
      measuredRate: projects.length ? Number((measuredProjects.length / projects.length).toFixed(3)) : null,
      pluginTotal: pluginNames.length,
      pluginUnique: new Set(pluginNames).size,
      runtimeAdmission: admission,
      selection,
      // 显式暴露"谁被排除出规模统计"。中位数本身抗单个异常值，
      // 光看 median 看不出 target 有没有被排除，所以把名单摆出来。
      excludedFromLocStats,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// G6/G7 账本（输出层）
// ─────────────────────────────────────────────────────────────

/**
 * 把 validateManifest 计算的 G6/G7 结果整理成可直接消费的账本。
 * 为什么单独成函数：判据通过时 `problems=[]` 与"这段检查根本没跑到"在输出上无法区分。
 * 账本必须同时给出命中名单和**尚未定论的个数**，否则冻结前没人知道还差什么。
 * 注意：waived 的成员来自 errors 但已逐条归因放行，不能再算"未定"。
 */
export function gateLedger(r) {
  const errors = r?.analyzeStats?.errors?.length ?? 0;
  const waived = r?.analyzeStats?.waived?.length ?? 0;
  const blocked = r?.analyzeStats?.blocked?.length ?? 0;
  const unmeasured = r?.analyzeStats?.unmeasured?.length ?? 0;
  return {
    gates: {
      G6: { name: '上游可分析', ...(r?.analyzeStats ?? {}) },
      G7: { name: '公共 blocker 分散', ...(r?.blockerStats ?? {}) },
    },
    pending: {
      loc: (r?.stats?.total ?? 0) - (r?.stats?.measuredLoc ?? 0),
      g6: Math.max(0, errors - waived) + blocked + unmeasured,
      g7: r?.blockerStats?.violations?.length ?? 0,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// 本地工程审计（离线、真实行数）
// ─────────────────────────────────────────────────────────────

/**
 * 只读 pubspec.yaml 的 environment 段，供 --project 输出与清单 env 字段对齐。
 * 行扫描而非完整 YAML：environment 只有两级、键名固定，扫描比引一个 YAML 依赖更稳。
 */
export function readPubspecEnvironment(text) {
  const out = { sdk: null, flutter: null };
  const lines = String(text ?? '').split(/\r?\n/);
  let inEnv = false;
  for (const line of lines) {
    if (/^environment:\s*(#.*)?$/.test(line)) { inEnv = true; continue; }
    if (inEnv && /^\S/.test(line)) break;
    if (!inEnv) continue;
    const m = line.match(/^\s+(sdk|flutter):\s*(.+?)\s*(?:#.*)?$/);
    if (m) {
      const v = m[2].replace(/^["']|["']$/g, '').trim();
      if (v) out[m[1]] = v;
    }
  }
  return out;
}

/** 只取迁移判定关心的字段，不写完整 YAML 解析器。 */
export function parsePubspecDeps(text) {
  const out = { name: null, deps: [], isFlutter: false, has: {} };
  if (!text) return out;
  const lines = text.split(/\r?\n/);
  let section = null;
  // 依赖名所在缩进按段内首个子键动态确定，不写死 2 空格：
  // 实测 guozhigq/flutter_v2ex 全文件用 4 空格缩进，写死 2 会得出 deps=0。
  let childIndent = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (m) {
        section = m[1] === 'dependencies' || m[1] === 'dev_dependencies' ? m[1] : null;
        childIndent = null;
        if (m[1] === 'name') out.name = m[2].replace(/['"]/g, '');
        if (m[1] === 'flutter') out.isFlutter = true;
      }
      continue;
    }
    if (!section) continue;
    // 段内第一行有效内容决定子键缩进；更深层的 map（如 flutter: {sdk: flutter}）不算依赖。
    if (childIndent === null) childIndent = indent;
    if (indent !== childIndent) continue;
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:/);
    if (m) {
      out.deps.push(m[1]);
      out.has[m[1]] = true;
    }
  }
  out.isFlutter = out.isFlutter || out.has.flutter === true;
  return out;
}

/** 逐行数，不算注释与空行 —— 注释多的工程不该因为注释多而"规模达标"。 */
export function countDartLines(files) {
  let total = 0;
  let code = 0;
  for (const f of files) {
    const lines = f.text.split(/\r?\n/);
    total += lines.length;
    for (const l of lines) {
      const t = l.trim();
      if (!t || t.startsWith('//')) continue;
      code += 1;
    }
  }
  return { files: files.length, totalLines: total, codeLines: code };
}

/**
 * 生成代码判定。loc 口径（locMethod）声明排除这些文件，实现必须一致 ——
 * gallery 的 test/ 与 smooth_app 的 l10n 生成物都能把代码行数放大数倍。
 */
export function isGeneratedDartPath(rel) {
  const r = String(rel ?? '').split(path.sep).join('/');
  if (/(^|\/)(generated|l10n)\//.test(r)) return true;
  return /\.(g|freezed|mocks)\.dart$/.test(r);
}

/** 清单 loc 的唯一口径。改这里等于改验收口径，必须同步 locMethod 与 README。 */
export const LOC_BASIS = { scope: 'lib', metric: 'codeLines' };

/**
 * 已知「依赖级」blocker 台账。
 *
 * ★ 为什么必须有这张表，而不是靠人看报错：
 *   同一个上游问题会同时压垮多个基准成员（实测 material_ui 1.11.1 的
 *   TargetPlatform 穷尽 switch 在 patterns/deer/wonderous/yubioath/fluent 五个
 *   成员里都会命中）。如果分母里放 5 个同因成员，编译成功率反映的是"某个
 *   上游包适配没适配"，而不是本工具的能力 —— 数字不可辩护，也无法指导修复。
 *
 *   所以这里登记"哪个包哪个版本会带来哪个 blocker"，选型时按 key 去重：
 *   - 未修复成员：每个 blocker key 在分母里最多出现 blockerPolicy.maxMembersPerKey 次（默认 1）；
 *   - 已修复成员：登记了 fix 算子的 key，成员可用 blockerFix.<key> 声明"该 key 已由算子修复"，
 *     这类成员单独计数，上限 blockerPolicy.maxFixedMembersPerKey（默认 6）。
 *   为什么放行已修复成员：material_ui 在 3.50 代被 lottie / cached_network_image /
 *   flutter_slidable 传递引入，实测扫过的主流应用几乎都中；一个确定性算子能统一修好后，
 *   它们失败与否反映的是算子能力，不是同一处上游缺陷的重复稀释。放行需要 triple 证据：
 *   blockerFix.operator 命中登记算子 + 写明 evidence + resolved 里能读到受害包版本。
 */
export const KNOWN_DEP_BLOCKERS = [
  {
    key: 'material-ui-target-platform-switch',
    pkg: 'material_ui',
    badVersions: ['1.11.1', '1.11.0', '1.10.0'],
    cause: 'pub 版 material_ui 的 TargetPlatform 穷尽 switch 没有 ohos 分支，OHOS 版 Flutter 加了 TargetPlatform.ohos 后编译期硬失败。1.10.0 与 1.11.x 同因，降级不是解法。',
    evidence: '2026-11-26 l1_patterns 真实 flutter build hap：parse_errors 命中 6 条 target-platform-ohos-exhaustive-switch（material_ui 1.11.1）；同一工程换 1.10.0 复现 66 处同类报错',
    remediation: '跑 scripts/patch_enum_dep.mjs 把 material_ui 复制到 .flutter-ohos/forks/ 并补 ohos 分支，再用 pubspec_overrides 指向该副本（确定性修复算子，幂等）；不要靠降级版本或不编译相关页面绕过。',
    fix: {
      operator: 'enum-dep',
      script: 'scripts/patch_enum_dep.mjs',
      scope: 'dependency-fork',
    },
  },
  {
    // 工程自己 lib/ 里的同类缺口：TargetPlatform 是公共枚举，业务代码对它做穷尽 switch
    // 极其常见。它不能从依赖版本推出（pkg=null），只能由 G6 的 analyze 结果登记。
    key: 'app-code-target-platform-switch',
    pkg: null,
    badVersions: [],
    cause: '工程 lib/ 对 TargetPlatform 做穷尽 switch 且没有 ohos 分支；OHOS 版 Flutter 加了 TargetPlatform.ohos 后，dart analyze 与 kernel_snapshot 都直接失败。',
    evidence: '2026-11-26 实测：simplezhli/flutter_deer lib 3 处、wanghongenpin/proxypin lib 1 处（non_exhaustive_switch_statement）',
    remediation: 'run_pipeline 的 enum-dep 阶段带 --include-project：只把 `case TargetPlatform.ohos:` 前置到 android 分支，等价于 ohos 复用 Android 表现，逐文件幂等；不许改业务逻辑绕过。',
    fix: {
      operator: 'enum-dep',
      script: 'scripts/patch_enum_dep.mjs',
      scope: 'project-lib',
    },
  },
];

/** 从 package_config.json 文本读出「包名 → 版本」。指纹不看绝对路径，只看版本。 */
export function readResolvedVersions(text) {
  const out = {};
  let j;
  try { j = JSON.parse(text ?? ''); } catch { return { ok: false, error: 'package_config.json 不是合法 JSON', versions: {} }; }
  for (const pkg of j.packages ?? []) {
    if (!pkg?.name) continue;
    let version = pkg.version ?? null;
    if (!version && typeof pkg.rootUri === 'string') {
      const base = pkg.rootUri.replace(/\/$/, '').split('/').pop() ?? '';
      const m = base.match(/^.+?-((?:\d+\.){2}\d+[^/]*)$/);
      if (m) version = m[1];
    }
    out[pkg.name] = version ?? 'unknown';
  }
  return { ok: true, versions: out, count: (j.packages ?? []).length };
}

/** 已解析的依赖 → 命中的已知 blocker key 列表（确定性，可测）。 */
export function deriveBlockerKeys(versions = {}, registry = KNOWN_DEP_BLOCKERS) {
  const keys = [];
  for (const b of registry) {
    const v = versions[b.pkg];
    if (v && (b.badVersions.includes(v) || b.badVersions.includes('*'))) keys.push(b.key);
  }
  return keys.sort();
}

export async function auditLocalProject(dir) {
  const projectDir = path.resolve(dir);
  if (!(await isDir(projectDir))) throw new Error(`工程目录不存在：${projectDir}`);

  const result = {
    dir: projectDir,
    name: null,
    commit: null,
    isFlutterApp: false,
    dart: { files: 0, totalLines: 0, codeLines: 0 },
    plugins: [],
    deps: [],
    hasAndroid: false,
    hasIos: false,
    hasOhos: false,
    notes: [],
  };

  // 解析后的真实版本（不是 pubspec 声明）—— 依赖级 blocker 只能这样判
  const pkgConfigPath = path.join(projectDir, '.dart_tool', 'package_config.json');
  if (await isFile(pkgConfigPath)) {
    const r = readResolvedVersions(await readText(pkgConfigPath));
    if (r.ok) {
      result.resolved = { source: '.dart_tool/package_config.json', count: r.count, versions: r.versions };
      result.blockerKeys = deriveBlockerKeys(r.versions);
    } else {
      result.notes.push(`package_config.json 解析失败：${r.error}`);
    }
  } else {
    result.resolved = null;
    result.notes.push('无 .dart_tool/package_config.json —— 依赖级 blocker 未实测（先 flutter pub get）');
  }

  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  if (await isFile(pubspecPath)) {
    const pubspecText = await readText(pubspecPath);
    const parsed = parsePubspecDeps(pubspecText);
    result.environment = readPubspecEnvironment(pubspecText);
    result.name = parsed.name;
    result.isFlutterApp = parsed.isFlutter;
    result.deps = parsed.deps;
  } else {
    result.notes.push('无 pubspec.yaml —— 不是 Flutter 应用工程，或需要先 flutter pub get');
  }

  const dartFiles = await walk(projectDir, {
    maxDepth: 8,
    skip: new Set(['.git', 'build', '.dart_tool', 'oh_modules', 'ohos', '.ohos', 'node_modules', 'ios', 'android']),
    filter: (f) => f.endsWith('.dart'),
  });
  const loaded = [];
  const generated = [];
  for (const f of dartFiles) {
    // 只数工程自身的 lib/ 与 test/，第三方 vendored 代码不算规模
    const rel = path.relative(projectDir, f).split(path.sep).join('/');
    if (!(rel.startsWith('lib/') || rel.startsWith('test/'))) continue;
    if (isGeneratedDartPath(rel)) {
      try { generated.push({ path: rel, text: await readText(f) }); } catch { /* 读不到就跳过 */ }
      continue;
    }
    try {
      loaded.push({ path: rel, text: await readText(f) });
    } catch { /* 读不到就跳过，不让单个坏文件毁掉整轮审计 */ }
  }
  // dart = 清单 loc 的口径（lib 的 codeLines）；测试与生成代码单列留证，不进规模分层。
  result.dart = countDartLines(loaded.filter((f) => f.path.startsWith('lib/')));
  result.dartTest = countDartLines(loaded.filter((f) => f.path.startsWith('test/')));
  result.dartAll = countDartLines(loaded);
  result.generated = countDartLines(generated);

  result.hasAndroid = await isDir(path.join(projectDir, 'android'));
  result.hasIos = await isDir(path.join(projectDir, 'ios'));
  // P-242：Flutter module 的平台目录是 `.ohos/`
  result.hasOhos = await isDir(path.join(projectDir, 'ohos')) || await isDir(path.join(projectDir, '.ohos'));

  if (await isDir(path.join(projectDir, '.git'))) {
    const rev = await run('git', ['rev-parse', 'HEAD'], { cwd: projectDir, timeoutMs: 15_000 });
    if (rev.code === 0) result.commit = rev.stdout.trim();

    // 工作区是否干净，决定这个 commit 能不能代表当前快照
    const st = await run('git', ['status', '--porcelain'], { cwd: projectDir, timeoutMs: 15_000 });
    if (st.code === 0 && st.stdout.trim()) {
      result.notes.push(`工作区有未提交改动（${st.stdout.trim().split(/\r?\n/).length} 个文件）—— 快照不可复现`);
    }
  } else {
    result.notes.push('不是 git 仓库，无法冻结 commit');
  }

  if (result.hasOhos) result.notes.push('已含 ohos/ 目录 —— 是已适配工程，不能作为"迁移前"基准');

  return result;
}

// ─────────────────────────────────────────────────────────────
// 远程核验（联网，GitHub API）
// ─────────────────────────────────────────────────────────────

const GH_HEADERS = {
  'User-Agent': 'flutter-ohos-expert-benchmark-audit',
  Accept: 'application/vnd.github+json',
};

async function ghJson(url) {
  const r = await fetch(url, { headers: GH_HEADERS });
  if (!r.ok) throw new Error(`GET ${url} → HTTP ${r.status}`);
  return r.json();
}

export async function fetchRemoteMeta(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`repo 应为 owner/name，实际 ${repo}`);
  const meta = await ghJson(`https://api.github.com/repos/${repo}`);
  const branch = meta.default_branch;
  const commit = await ghJson(`https://api.github.com/repos/${repo}/commits/${branch}?per_page=1`);
  return {
    repo,
    branch,
    commit: commit.sha,
    commitDate: commit.commit?.committer?.date ?? null,
    license: meta.license?.spdx_id ?? null,
    sizeKB: meta.size,
    stars: meta.stargazers_count,
    archived: meta.archived,
    pushedAt: meta.pushed_at,
    homepage: meta.homepage || null,
    description: meta.description,
  };
}

// ─────────────────────────────────────────────────────────────
// 自检
// ─────────────────────────────────────────────────────────────

const SAMPLE_MANIFEST = `schema: flutter-ohos-benchmarks@1
frozen: false
runtime:
  frameworkVersion: "3.47.9-ohos-1.0.0"
  apiVersion: "26.0.0"
projects:
  - id: smoke_l2
    tier: L2
    source: upstream
    repo: owner/app
    commit: 0123456789abcdef0123456789abcdef01234567
    license: Apache-2.0
    loc: 12000
    locSource: measured
    countedInDenominator: true
    plugins:
      - shared_preferences
      - url_launcher
`;

// ─────────────────────────────────────────────────────────────
// 源码快照冻结（--snapshot）
//
// benchmarks/README.md 承诺 snapshots/<id>.json 记「commit + 源码哈希 +
// 期望功能清单」，但很长一段时间脚本里根本没有 --snapshot 这个参数 ——
// 和「文档引用了不存在的文件」是同一类缺口。这里补实：
//   · 指纹 = 每个源文件 sha1 + 字节数，按路径排序后拼成清单，再取 sha256
//   · 路径进哈希：只改内容不改文件数、或只加空文件，都必须让指纹变化
//   · 适配产物（ohos/ .flutter-ohos/ 等）不进指纹，适配前后可重算复验
//   · commit 必须与 .fetch.json 一致，否则拒绝冻结（防下载错版本）
//   · 期望功能清单没采集到就写 not-collected，不编造
// ─────────────────────────────────────────────────────────────

/** 适配过程产生的目录不进「迁移前」指纹；重跑 --snapshot 应当幂等。 */
export const SNAPSHOT_EXCLUDE_DIRS = new Set([
  '.git', '.dart_tool', 'build', 'ohos', '.ohos', 'oh_modules', 'node_modules',
  '.hvigor', '.idea', '.vscode', '.flutter-ohos', '.workbuddy',
]);
// pubspec.lock / .flutter-plugins* 是 `flutter pub get` 的生成物，不是上游源码。
// 排除它们，适配前后重跑 --snapshot 才能幂等；否则「没改源码却指纹变了」会变成噪音。
const SNAPSHOT_EXCLUDE_FILES = new Set([
  '.fetch.json', '.DS_Store', 'pubspec.lock', '.packages',
  '.flutter-plugins', '.flutter-plugins-dependencies',
]);

/** 相对路径是否纳入指纹。抽成纯函数是为了能写负向单测。 */
export function isSnapshotFile(rel) {
  const parts = String(rel ?? '').split('/');
  if (parts.some((x) => SNAPSHOT_EXCLUDE_DIRS.has(x))) return false;
  return !SNAPSHOT_EXCLUDE_FILES.has(parts[parts.length - 1]);
}

/** 排序后拼清单再取 sha256；entry 顺序变化不影响结果，内容/路径变化一定影响。 */
export function computeSourceHash(entries) {
  const norm = (entries ?? [])
    .map((e) => ({
      path: String(e.path ?? '').replace(/\\/g, '/'),
      sha1: String(e.sha1 ?? ''),
      bytes: Number(e.bytes ?? 0),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = norm.map((e) => `${e.path}\t${e.sha1}\t${e.bytes}`).join('\n');
  return createHash('sha256').update(manifest, 'utf8').digest('hex');
}

/** 清单 commit 不合格、或与本地源码标记不一致时，拒绝冻结。 */
export function checkSnapshotCommit(yamlCommit, fetchedCommit) {
  const ref = checkCommitRef(yamlCommit);
  if (!ref.ok) return { ok: false, why: `projects.yaml 的 commit 不合格：${ref.why}` };
  if (fetchedCommit != null && String(fetchedCommit) !== String(yamlCommit)) {
    return { ok: false, why: `本地源码 commit ${fetchedCommit} 与清单 ${yamlCommit} 不一致` };
  }
  return { ok: true };
}

export async function collectSourceFingerprint(dir) {
  const root = path.resolve(dir);
  const all = await walk(root, { maxDepth: 16, skip: SNAPSHOT_EXCLUDE_DIRS });
  const files = [];
  let totalBytes = 0;
  for (const f of all) {
    const rel = path.relative(root, f).split(path.sep).join('/');
    if (!isSnapshotFile(rel)) continue;
    let buf;
    try { buf = await readFile(f); } catch { continue; }
    files.push({
      path: rel,
      sha1: createHash('sha1').update(buf).digest('hex'),
      bytes: buf.length,
    });
    totalBytes += buf.length;
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    fileCount: files.length,
    totalBytes,
    sourceHash: computeSourceHash(files),
    files,
  };
}

/**
 * "迁移前基准"不变式：工程里不能已经带着别人写好的 ohos/ 适配。
 *
 * 实测事故：l3_anxreader（Anxcye/anx-reader@0c7fc1a, 2026-10-17）上游自带完整
 * ohos/ 工程（AppScope / entry/src/main/ets/EntryAbility / hvigor），它已经是
 * 鸿蒙可用工程。把它当"待迁移的真实项目"，等于拿别人做好的答案考自己 ——
 * 无论我们跑出什么结论，都不能证明本工具的适配能力。
 *
 * 本工具自己 patch 出来的 ohos/ 会留下 .flutter-ohos/scaffold-report.json，
 * 有这份报告就不算上游自带（否则重跑 --snapshot 的幂等性会被破坏）。
 */
export function preMigrationProblem({ hasOhosDir, hasOwnScaffold } = {}) {
  if (!hasOhosDir) return null;
  if (hasOwnScaffold) return null;
  return '工程已含 ohos/ 目录且无本工具的 scaffold-report：属上游已适配工程，不能作为"迁移前"基准';
}

/**
 * 清单里的 `subdir`（如 localsend 的 `app`）指向真正的 Flutter 工程根。
 * 指纹仍覆盖整个仓库，但行数/依赖审计必须落在工程根上，否则会把
 * 「仓库根没有 pubspec.yaml」误记成「项目没有依赖、0 行代码」。
 * 拒绝绝对路径与 `..`：清单是数据，不能让它越界读宿主机目录。
 */
export function resolveProjectRoot(root, subdir) {
  const base = path.resolve(root);
  if (!subdir) return base;
  const s = String(subdir);
  if (path.isAbsolute(s) || s.split(/[\\/]/).includes('..')) return null;
  return path.resolve(base, s);
}

/** 生成一个可复核的快照对象。返回 { ok, value | error }，不直接写盘。 */
export async function createSnapshot(project, srcDir) {
  const root = path.resolve(srcDir);
  const stampPath = path.join(root, '.fetch.json');
  let fetchedCommit = null;
  let tarballSha256 = null;
  if (await isFile(stampPath)) {
    try {
      const stamp = JSON.parse(await readText(stampPath) ?? '{}');
      fetchedCommit = stamp.commit ?? null;
      tarballSha256 = stamp.tarballSha256 ?? null;
    } catch { /* stamp 坏了就当成没有，由下面按目录内容判 */ }
  }
  const commitCheck = checkSnapshotCommit(project.commit, fetchedCommit);
  if (!commitCheck.ok) return { ok: false, error: commitCheck.why };

  const fp = await collectSourceFingerprint(root);
  if (fp.fileCount === 0) return { ok: false, error: '源码目录里没有可纳入指纹的文件' };
  const projectRoot = resolveProjectRoot(root, project.subdir);
  if (!projectRoot) return { ok: false, error: `subdir 非法（越界）：${project.subdir}` };
  if (!(await isDir(projectRoot))) {
    return { ok: false, error: `subdir 指向的工程根不存在：${projectRoot}` };
  }
  // ★ 先判"能不能当迁移前基准"，再花时间做指纹与审计。
  const problem = preMigrationProblem({
    hasOhosDir: await isDir(path.join(projectRoot, 'ohos')) || await isDir(path.join(projectRoot, '.ohos')),
    hasOwnScaffold: await isFile(path.join(projectRoot, '.flutter-ohos', 'scaffold-report.json')),
  });
  if (problem) return { ok: false, error: problem };
  const audit = await auditLocalProject(projectRoot);

  const value = {
    schema: 'flutter-ohos-benchmarks/snapshot@1',
    id: project.id,
    tier: project.tier,
    repo: project.repo,
    branch: project.branch ?? null,
    commit: project.commit,
    license: project.license,
    generatedAt: new Date().toISOString(),
    source: {
      kind: 'upstream-tarball-at-commit',
      commitVerifiedBy: fetchedCommit ? '.fetch.json 与 projects.yaml 一致' : '仅 projects.yaml（无本地下载标记）',
      tarballSha256,
    },
    fingerprint: {
      algorithm: 'sha1/文件 + 按路径排序拼清单后 sha256',
      fileCount: fp.fileCount,
      totalBytes: fp.totalBytes,
      sourceHash: fp.sourceHash,
      excludedDirs: [...SNAPSHOT_EXCLUDE_DIRS],
      excludedFiles: [...SNAPSHOT_EXCLUDE_FILES],
      files: fp.files,
    },
    projectRoot: project.subdir ?? '.',
    fingerprintRoot: '.',
    measurement: {
      // 口径由 locMethod 声明并在自检 F20/F21 里锁死：lib 的 codeLines，排除测试与生成代码。
      // 测试量（gallery 的 test/ 有 30 万行）与生成物（smooth_app 的 l10n）都不是应用规模。
      loc: audit.dart.codeLines,
      locDefinition: 'lib/**/*.dart 的代码行：排除空行、// 注释、*.g.dart、*.freezed.dart、generated/、l10n/',
      totalLines: audit.dart.totalLines,
      codeLines: audit.dart.codeLines,
      testCodeLines: audit.dartTest.codeLines,
      generatedCodeLines: audit.generated.codeLines,
      generatedExcludedFiles: audit.generated.files,
      locSource: 'measured',
      auditedRoot: project.subdir ?? '.',
      dartFiles: audit.dart.files,
      depCount: audit.deps.length,
      deps: audit.deps,
      resolvedKnown: audit.resolved ? {
        source: audit.resolved.source,
        count: audit.resolved.count,
        material_ui: audit.resolved.versions.material_ui ?? null,
        cupertino_ui: audit.resolved.versions.cupertino_ui ?? null,
      } : null,
      blockerKeys: audit.blockerKeys ?? [],
      plugins: project.plugins ?? [],
      countedInDenominator: project.countedInDenominator === true,
    },
    // 功能清单必须来自真机遍历，没跑就写没跑 —— 不许用 pubspec 猜一份充数
    featureChecklist: {
      status: 'not-collected',
      items: [],
      note: '期望功能清单需逐个功能人工/真机确认后填入；此处不编造，也不从依赖名反推。',
    },
    reproduce: 'node scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml --snapshot --id <id> --cache benchmarks/_cache',
  };
  return { ok: true, value };
}

export function runSelfTest() {
  const results = [];
  const push = (assertion, desc, pass, got) => results.push({ assertion, desc, pass, got });

  // ── YAML 解析 ──
  const m = parseProjectsYaml(SAMPLE_MANIFEST);
  push('Y1', '嵌套 map 与列表都要解析出来', m.projects?.[0]?.id === 'smoke_l2' && m.runtime.apiVersion === '26.0.0',
    `id=${m.projects?.[0]?.id} api=${m.runtime?.apiVersion}`);
  push('Y2', '引号包裹的版本号不得被当成数字', m.runtime.frameworkVersion === '3.47.9-ohos-1.0.0',
    typeof m.runtime.frameworkVersion);
  push('Y3', '布尔字段解析成布尔', m.projects[0].countedInDenominator === true && m.frozen === false,
    `${typeof m.frozen}/${typeof m.projects[0].countedInDenominator}`);
  push('Y4', '列表项内的嵌套列表', Array.isArray(m.projects[0].plugins) && m.projects[0].plugins.length === 2,
    JSON.stringify(m.projects[0].plugins));

  {
    const t = parseProjectsYaml('a: 1 # 注释\nb: "带 # 的值"\nc:\n  - x\n');
    push('Y5', '行内注释要剥掉，但引号内的 # 要保留', t.a === 1 && t.b === '带 # 的值',
      `a=${JSON.stringify(t.a)} b=${JSON.stringify(t.b)}`);
  }
  {
    // 最容易写错的一处：`- key: v` 后续字段的缩进基准
    const t = parseProjectsYaml('projects:\n  - id: a\n    tier: L1\n    plugins:\n      - x\n  - id: b\n    tier: L2\n');
    push('Y6', '列表项后续字段缩进对齐正确，且第二项能正确开始',
      t.projects?.length === 2 && t.projects[0].tier === 'L1' && t.projects[0].plugins?.[0] === 'x' && t.projects[1].id === 'b',
      JSON.stringify(t.projects));
  }

  {
    // issue #20：转义引号不得提前关闭字符串；引号内 # 保留，引号外注释剥掉。
    const t = tokenizeYaml([
      'desc: "a\\"b" # note',
      'key: "x # y" # tail',
      '',
    ].join('\n'));
    push('Y7', '双引号内 \" 转义不翻转状态；引号外注释剥除、引号内 # 保留',
      t[0]?.text === 'desc: "a\\"b"' && t[1]?.text === 'key: "x # y"',
      JSON.stringify(t));
  }

  // ── commit 引用 ──
  push('C1', '40 位 SHA 通过', checkCommitRef('0123456789abcdef0123456789abcdef01234567').ok, '');
  push('C2', '分支名必须拒绝（会随上游漂移）', checkCommitRef('master').kind === 'branch', JSON.stringify(checkCommitRef('master')));
  push('C3', '短 SHA 必须拒绝（无法唯一锁定）', checkCommitRef('0123456').kind === 'short', JSON.stringify(checkCommitRef('0123456')));
  push('C4', '大写 SHA 必须拒绝（git 输出是小写）', !checkCommitRef('0123456789ABCDEF0123456789ABCDEF01234567').ok,
    JSON.stringify(checkCommitRef('0123456789ABCDEF0123456789ABCDEF01234567')));

  // ── 许可 ──
  push('L1', 'MIT / Apache-2.0 通过', checkLicense('MIT').ok && checkLicense('Apache-2.0').ok, '');
  push('L2', 'AGPL 必须拒绝', !checkLicense('AGPL-3.0').ok, checkLicense('AGPL-3.0').why ?? '');
  push('L3', '许可缺失必须拒绝（不是"默认安全"）', !checkLicense(null).ok, checkLicense(null).why ?? '');

  // ── 单项目校验 ──
  {
    const good = {
      id: 'x', tier: 'L2', source: 'upstream', repo: 'o/n',
      commit: '0123456789abcdef0123456789abcdef01234567', license: 'MIT',
      loc: 12000, locSource: 'measured', countedInDenominator: true, plugins: ['a', 'b', 'c', 'd'],
    };
    push('P1', '合法条目零问题', validateProject(good).problems.length === 0, JSON.stringify(validateProject(good).problems));
    push('P2', 'locSource 缺失必须报错（估算与计划值不许冒充实测）',
      validateProject({ ...good, locSource: undefined }).problems.some((x) => x.includes('locSource')), '');
    push('P2b', 'target（计划规模）是合法取值，但必须同时标 planned',
      validateProject({ ...good, locSource: 'target' }).warns.some((x) => x.includes('planned'))
      && validateProject({ ...good, locSource: 'target', planned: true }).problems.length === 0,
      JSON.stringify(validateProject({ ...good, locSource: 'target' }).warns));
    push('P2c', '非法 locSource 取值必须报错',
      validateProject({ ...good, locSource: 'guessed' }).problems.some((x) => x.includes('locSource=guessed')), '');
    push('P3', 'countedInDenominator 缺失必须报错（分母不许隐含）',
      validateProject({ ...good, countedInDenominator: undefined }).problems.some((x) => x.includes('countedInDenominator')), '');
    push('P4', '自建样板必须写 covers',
      validateProject({ ...good, source: 'custom', commit: 'self', repo: undefined, license: undefined }).problems.some((x) => x.includes('covers')), '');
    push('P5', '自建样板允许 commit=self',
      validateProject({ ...good, source: 'custom', commit: 'self', repo: undefined, license: undefined, covers: 'X' }).problems.length === 0,
      JSON.stringify(validateProject({ ...good, source: 'custom', commit: 'self', repo: undefined, license: undefined, covers: 'X' }).problems));
    push('P6', '规模不足只提示、不判错（提示与判错必须分开）',
      validateProject({ ...good, loc: 800 }).problems.length === 0 && validateProject({ ...good, loc: 800 }).warns.length > 0,
      JSON.stringify(validateProject({ ...good, loc: 800 }).warns));
  }

  // ── 清单整体 ──
  {
    const good = validateManifest(parseProjectsYaml(SAMPLE_MANIFEST));
    push('M1', '样例清单：配额不符必须报出（只有 1 个 L2）',
      good.problems.some((x) => x.includes('配额不符')), good.problems.join(' | ').slice(0, 120));
    push('M2', '样例清单：统计里能看出分母', good.stats?.countedInDenominator === 1, JSON.stringify(good.stats));
    push('M4', '逐层明细必须报出配额、实测数与插件数',
      good.stats?.byTierDetail?.L2?.count === 1
      && good.stats.byTierDetail.L2.measured === 1
      && good.stats.byTierDetail.L2.pluginTotal === 2,
      JSON.stringify(good.stats?.byTierDetail));
  }
  {
    // 全 custom + 不计分母 → 分母为 0，必须判错而不是"通过"
    const bad = {
      schema: 's@1', runtime: { frameworkVersion: '3.47.9-ohos-1.0.0', apiVersion: '26.0.0' },
      projects: [
        { id: 'a', tier: 'L1', source: 'custom', commit: 'self', covers: 'x', loc: 9000, locSource: 'measured', countedInDenominator: false, plugins: [] },
      ],
    };
    const r = validateManifest(bad);
    push('M3', '分母为 0 必须判错（"有清单"不等于"可计算"）',
      r.problems.some((x) => x.includes('分母为 0')), r.problems.join(' | ').slice(0, 140));
  }
  {
    const fvm = {
      schema: 's@1', runtime: { frameworkVersion: 'ohos', apiVersion: '26.0.0' }, projects: [],
    };
    const r = validateManifest(fvm);
    push('M4', 'frameworkVersion 写成 fvm 别名必须报错（别名在别人机器上不存在）',
      r.problems.some((x) => x.includes('fvm 别名')), r.problems.join(' | ').slice(0, 120));
  }
  {
    const dup = {
      schema: 's@1', runtime: { frameworkVersion: '3.47.9-ohos-1.0.0', apiVersion: '26.0.0' },
      projects: [
        { id: 'same', tier: 'L1', source: 'custom', commit: 'self', covers: 'x', loc: 9000, locSource: 'measured', countedInDenominator: true, plugins: [] },
        { id: 'same', tier: 'L1', source: 'custom', commit: 'self', covers: 'x', loc: 9000, locSource: 'measured', countedInDenominator: true, plugins: [] },
      ],
    };
    const r = validateManifest(dup);
    push('M5', 'id 重复必须报错', r.problems.some((x) => x.includes('id 重复')), '');
  }
  {
    // 夹具必须先把配额配平（3/4/2/1 = 10），否则"配额不符"会混进断言，
    // 让人分不清是哪条规则在报错。
    const mk = (id, tier, locSource) => ({
      id, tier, source: 'custom', commit: 'self', covers: 'x', loc: 9000, locSource,
      countedInDenominator: true, plugins: [],
    });
    const est = (frozen) => ({
      schema: 's@1', frozen,
      runtime: { frameworkVersion: '3.47.9-ohos-1.0.0', apiVersion: '26.0.0' },
      projects: [
        mk('a', 'L1', 'estimated'), mk('b', 'L1', 'measured'), mk('c', 'L1', 'measured'),
        mk('d', 'L2', 'measured'), mk('e', 'L2', 'measured'), mk('f', 'L2', 'measured'), mk('g', 'L2', 'measured'),
        mk('h', 'L3', 'measured'), mk('i', 'L3', 'measured'),
        mk('j', 'L4', 'measured'),
      ],
    });
    const rFrozen = validateManifest(est(true));
    push('M6', 'frozen=true 时仍有非实测 loc 必须判错（估算值不许进冻结清单）',
      rFrozen.problems.some((x) => x.includes('不是实测值')), rFrozen.problems.join(' | ').slice(0, 140));
    const rDraft = validateManifest(est(false));
    push('M7', 'frozen=false 时允许非实测，但要给出告警（候选阶段清单得先立起来）',
      !rDraft.problems.some((x) => x.includes('不是实测值')) && rDraft.warns.some((x) => x.includes('非实测')),
      `problems=${JSON.stringify(rDraft.problems)} warns=${JSON.stringify(rDraft.warns)}`.slice(0, 160));

    // target（计划规模）不许进规模统计 —— 中位数抗异常值，光看 median 看不出来，
    // 所以直接断言排除名单里有它。
    const withTarget = validateManifest({
      schema: 's@1', frozen: false,
      runtime: { frameworkVersion: '3.47.9-ohos-1.0.0', apiVersion: '26.0.0' },
      projects: [
        mk('a', 'L1', 'measured'), mk('b', 'L1', 'measured'), mk('c', 'L1', 'measured'),
        mk('d', 'L2', 'measured'), mk('e', 'L2', 'measured'), mk('f', 'L2', 'measured'), mk('g', 'L2', 'measured'),
        mk('h', 'L3', 'measured'), mk('i', 'L3', 'measured'),
        { ...mk('j', 'L4', 'target'), planned: true, loc: 1 },
      ],
    });
    push('M9', 'target（计划规模）必须被排除出规模统计',
      JSON.stringify(withTarget.stats?.excludedFromLocStats) === '["j"]'
      && withTarget.stats?.medianLoc === 9000,
      `excluded=${JSON.stringify(withTarget.stats?.excludedFromLocStats)} median=${withTarget.stats?.medianLoc}`);
  }
  {
    // 空清单是"还没开始"，不是"全部估算"—— 不能误报
    const empty = { schema: 's@1', runtime: { frameworkVersion: '3.47.9-ohos-1.0.0', apiVersion: '26.0.0' }, projects: [] };
    const r = validateManifest(empty);
    push('M8', '空清单不得误报"估算值"（0===0 陷阱）',
      !r.problems.some((x) => x.includes('估算值')), r.problems.join(' | ').slice(0, 140));
  }

  // ── 行数统计 ──
  {
    const stats = countDartLines([
      { path: 'a.dart', text: '// 注释\nvoid main() {\n\n  print(1);\n}\n' },
      { path: 'b.dart', text: '  // 缩进注释\nclass A {}\n' },
    ]);
    // a.dart 6 行（含末尾空行）→ 代码行 3；b.dart 3 行 → 代码行 1（缩进注释也算注释）
    push('D1', '注释与空行不计入代码行（缩进注释同样排除）', stats.codeLines === 4, JSON.stringify(stats));
    push('D2', '总行数仍如实统计（代码行少于总行）', stats.totalLines === 9 && stats.codeLines < stats.totalLines, JSON.stringify(stats));
  }

  // ── pubspec 依赖提取 ──
  {
    const p = parsePubspecDeps(`name: demo
environment:
  sdk: ">=3.0.0 <4.0.0"
dependencies:
  flutter:
    sdk: flutter
  shared_preferences: ^2.2.0
  url_launcher: ^6.2.0
flutter:
  uses-material-design: true
`);
    push('S1', '依赖名要提取，且不把 dev_dependencies 混进来',
      p.deps.includes('shared_preferences') && p.deps.includes('url_launcher') && p.deps.length === 3,
      JSON.stringify(p.deps));
    push('S2', '识别 Flutter 工程（有 flutter 依赖或 flutter 段）', p.isFlutter === true, String(p.isFlutter));

    const p4 = parsePubspecDeps(`name: demo
environment:
    sdk: ">=3.0.0 <4.0.0"
dependencies:
    flutter:
        sdk: flutter
    dio: ^5.9.0
    # 注释行
    flutter_html: ^3.0.0
`);
    push('S3', '4 空格缩进的 pubspec 也必须提取依赖（实测 flutter_v2ex）',
      p4.deps.length === 3 && p4.deps.includes('dio') && p4.deps.includes('flutter_html'),
      JSON.stringify(p4.deps));
    const pDeep = parsePubspecDeps(`name: demo
dependencies:
  flutter:
    sdk: flutter
  a:
    git:
      url: https://example.invalid/a.git
flutter:
  uses-material-design: true
`);
    push('S4', '依赖内部更深层的键不得被当成新依赖',
      pDeep.deps.length === 2 && !pDeep.deps.includes('url') && !pDeep.deps.includes('git'),
      JSON.stringify(pDeep.deps));
  }

  // ── 源码快照指纹（--snapshot）──
  {
    const base = [
      { path: 'lib/a.dart', sha1: 'a'.repeat(40), bytes: 10 },
      { path: 'lib/b.dart', sha1: 'b'.repeat(40), bytes: 20 },
    ];
    const h = computeSourceHash(base);
    push('F1', '同一组文件重复计算必须幂等', computeSourceHash(base) === h, h.slice(0, 12));
    push('F2', '打乱 entry 顺序不改变指纹（排序生效）',
      computeSourceHash([...base].reverse()) === h, '');
    push('F3', '改一个文件内容必须改变指纹',
      computeSourceHash([{ ...base[0], sha1: 'c'.repeat(40) }, base[1]]) !== h, '');
    push('F4', '新增一个空文件也必须改变指纹（路径与文件数进哈希）',
      computeSourceHash([...base, { path: 'lib/empty.dart', sha1: '0'.repeat(40), bytes: 0 }]) !== h, '');
    push('F5', '改文件名但内容不变也要改变指纹',
      computeSourceHash([{ ...base[0], path: 'lib/a2.dart' }, base[1]]) !== h, '');
  }
  {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const sha2 = 'fedcba9876543210fedcba9876543210fedcba98';
    push('F6', 'commit 一致才允许冻结', checkSnapshotCommit(sha, sha).ok, '');
    push('F7', '本地源码 commit 与清单不一致必须拒绝',
      !checkSnapshotCommit(sha, sha2).ok, JSON.stringify(checkSnapshotCommit(sha, sha2)));
    push('F8', '清单写成分支名必须拒绝冻结',
      !checkSnapshotCommit('master', null).ok, JSON.stringify(checkSnapshotCommit('master', null)));
  }
  {
    push('F9', 'ohos/ 与 .flutter-ohos/ 产物不进迁移前指纹',
      !isSnapshotFile('ohos/entry/src/main/module.json5')
      && !isSnapshotFile('.flutter-ohos/build.json'), '');
    push('F10', '下载标记与 pub get 生成物不进指纹，但上游 .metadata 要进',
      !isSnapshotFile('.fetch.json') && !isSnapshotFile('pubspec.lock')
      && !isSnapshotFile('.flutter-plugins-dependencies')
      && isSnapshotFile('.metadata') && isSnapshotFile('lib/main.dart'), '');
  }
  {
    push('F11', 'subdir 指向仓库内的工程根，无 subdir 时就是仓库根',
      resolveProjectRoot('/tmp/p', 'app') === path.resolve('/tmp/p/app')
      && resolveProjectRoot('/tmp/p', null) === path.resolve('/tmp/p'), '');
    push('F12', 'subdir 越界（.. 或绝对路径）必须拒绝',
      resolveProjectRoot('/tmp/p', '../etc') === null
      && resolveProjectRoot('/tmp/p', '/etc') === null, '');
  }
  {
    // 锁死两个行数口径：清单 loc=totalLines，代码行数单独记。
    // 曾有文档写"排除空行/注释"却填了总行数，差约 10%，验收时无法复算。
    const c = countDartLines([{ path: 'lib/a.dart', text: '\n// 注释\nvoid f() {}\n' }]);
    push('F13', 'totalLines 含空行与注释、codeLines 只数有效行，两者必须都能取到',
      c.totalLines === 4 && c.codeLines === 1, JSON.stringify(c));
  }
  {
    // gallery 的 test/ 有 30 万行；smooth_app 的 l10n 生成物也能把规模放大数倍。
    const cases = ['lib/a.g.dart', 'lib/a.freezed.dart', 'lib/generated/x.dart', 'lib/l10n/app_localizations.dart', 'lib/a.dart', 'lib/generated_helpers/x.dart'];
    const got = cases.map(isGeneratedDartPath);
    push('F20', '生成代码不得计入 loc 口径（*.g.dart / *.freezed.dart / generated/ / l10n/）',
      JSON.stringify(got) === JSON.stringify([true, true, true, true, false, false]), JSON.stringify(got));
  }
  {
    // 文档写 codeLines/lib、测量给 totalLines/lib+test —— 这种漂移必须报红，不能只写注释。
    const base = {
      schema: 's@1',
      frozen: false,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0' },
      projects: [{ id: 'm', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x' }],
    };
    const mismatch = validateManifest({ ...base, locMethod: { scope: 'lib+test', metric: 'totalLines' } });
    const aligned = validateManifest({ ...base, locMethod: { scope: 'lib', metric: 'codeLines' } });
    push('F21', 'locMethod 与验收口径不一致必须报 problem（scope=lib / metric=codeLines）',
      mismatch.problems.some((x) => x.includes('locMethod')) && !aligned.problems.some((x) => x.includes('locMethod')),
      JSON.stringify({ mismatch: mismatch.problems.filter((x) => x.includes('locMethod')), aligned: aligned.problems.filter((x) => x.includes('locMethod')) }));
  }
  {
    // 上游已自带 ohos/ 的工程进分母 = 把"已经做完的题"算成得分。
    const base = {
      schema: 's@1',
      frozen: false,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0' },
      projects: [{ id: 'done', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x', pubGet: 'passed', upstreamHasOhos: true }],
    };
    const bad = validateManifest(base);
    const ok = validateManifest({ ...base, projects: [{ ...base.projects[0], upstreamHasOhos: false }] });
    push('F23', '上游自带 ohos/ 的工程不得进入基准集（已适配 ≠ 迁移前）',
      bad.problems.some((x) => x.includes('ohos/')) && !ok.problems.some((x) => x.includes('ohos/')),
      JSON.stringify({ bad: bad.problems.filter((x) => x.includes('ohos/')), ok: ok.problems.filter((x) => x.includes('ohos/')) }));
  }
  {
    // "对测试有利"的可执行定义：解析都过不了的项目不许进分母。
    const base = {
      schema: 's@1',
      frozen: false,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0' },
      projects: [{ id: 'pg', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x', pubGet: 'failed' }],
    };
    const failed = validateManifest(base);
    const passed = validateManifest({ ...base, projects: [{ ...base.projects[0], pubGet: 'passed' }] });
    const missing = validateManifest({ ...base, projects: [{ ...base.projects[0], pubGet: undefined }] });
    push('F22', 'pub get 失败不得计入分母；未记录结果在候选阶段提示、冻结时必拦',
      failed.problems.some((x) => x.includes('pub get')) && !passed.problems.some((x) => x.includes('pub get')) && missing.warns.some((x) => x.includes('pub get')),
      JSON.stringify({ failed: failed.problems.filter((x) => x.includes('pub get')), passed: passed.problems.filter((x) => x.includes('pub get')), missingWarn: missing.warns.filter((x) => x.includes('pub get')) }));
  }
  {
    // 实测缺陷：`--yaml` 不带值时 parseArgs 给布尔 true，旧实现 path.resolve(true) 直接抛 TypeError。
    const scripts = '/repo/.agents/skills/flutter-ohos-expert/scripts';
    const def = resolveYamlPathArg(true, scripts);
    push('F14', '--yaml 不带值按仓库默认清单解析（不得把布尔 true 传给 path.resolve）；空值返回 null',
      typeof def === 'string' && def === path.resolve(scripts, '..', '..', '..', '..', 'benchmarks', 'projects.yaml')
      && resolveYamlPathArg(false, scripts) === null && resolveYamlPathArg(null, scripts) === null
      && resolveYamlPathArg('benchmarks/projects.yaml', scripts) === path.resolve('benchmarks/projects.yaml'),
      JSON.stringify({ def, falsy: resolveYamlPathArg(false, scripts) }));
  }

  {
    // 实测事故：l3_anxreader@0c7fc1a 上游自带完整 ohos/ 工程（EntryAbility + hvigor），
    // 却一直被当作"待迁移的真实项目"。不拦下它，分型/构建结论都不是本工具的能力证明。
    const upstream = preMigrationProblem({ hasOhosDir: true, hasOwnScaffold: false });
    const ours = preMigrationProblem({ hasOhosDir: true, hasOwnScaffold: true });
    const clean = preMigrationProblem({ hasOhosDir: false, hasOwnScaffold: false });
    push('F15', '上游自带 ohos/ 必须拒绝冻结为迁移前基准（负向）；本工具自己 scaffold 的放行',
      typeof upstream === 'string' && upstream.includes('已适配工程') === true
      && ours === null && clean === null,
      JSON.stringify({ upstream: Boolean(upstream), ours, clean }));
  }

  {
    // 运行时准入的三档必须互相排斥，且 Dart 2 工程只能落到"未验证"而不是"可验收"。
    // 这批断言的由来：l1_osc / l2_folio / l2_pikapika 三个成员在旧运行时上有候选，
    // 但那一行从没在 API 26 上装过机 —— 把它们当分母，等于给不可达的格子记分。
    const matrix = [
      { ohosTag: '3.50.0+ohos-1.3.2', frameworkVersion: '3.50.0', dartVersion: '3.14.0', dartMajor: 3, apiLevelsVerified: [26] },
      { ohosTag: '3.47.9-ohos-1.0.0', frameworkVersion: '3.47.9', dartVersion: '3.13.4', dartMajor: 3, apiLevelsVerified: [] },
      { ohosTag: '3.7.12-ohos-1.1.7', frameworkVersion: '3.7.12', dartVersion: null, dartMajor: 2, apiLevelsVerified: [] },
    ];
    const modern = assessRuntimeAdmission({ env: { sdk: '>=3.11.0 <4.0.0' }, runtimes: matrix });
    const dart2 = assessRuntimeAdmission({ env: { sdk: '>=2.12.0 <3.0.0' }, runtimes: matrix });
    const pinned = assessRuntimeAdmission({ env: { sdk: '>=3.3.4 <4.0.0', flutter: '3.29.0' }, runtimes: matrix });
    const none = assessRuntimeAdmission({ env: {}, runtimes: matrix });
    push('F16', '运行时准入三档：现代约束=admissible / Dart2 只有未验证候选 / 钉死旧 flutter=inadmissible / 无 env=no-env',
      modern.status === 'admissible' && modern.best?.ohosTag === '3.50.0+ohos-1.3.2'
      && dart2.status === 'admissible-unverified' && dart2.best?.ohosTag === '3.7.12-ohos-1.1.7'
      && pinned.status === 'inadmissible' && none.status === 'no-env',
      JSON.stringify({ modern: modern.status, dart2: dart2.status, dart2Best: dart2.best?.ohosTag, pinned: pinned.status, none: none.status }));
  }
  {
    // 清单级闸门：api-verified-only 下 Dart 2 成员必须拦下；换成 any-known-runtime 才降级为提示。
    // 没有这条，Q3 的「不通过的替换为备选池项目」就只是一句文档承诺。
    const base = (admissionPolicy, frozen = false) => ({
      schema: 'x',
      frozen,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0', admission: { policy: admissionPolicy, requiredApi: 26 } },
      projects: [{ id: 'ok', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x' }],
    });
    const strict = base('api-verified-only');
    strict.projects.push({ ...strict.projects[0], id: 'dart2', env: { sdk: '>=2.12.0 <3.0.0' } });
    const loose = base('any-known-runtime');
    loose.projects.push({ ...loose.projects[0], id: 'dart2', env: { sdk: '>=2.12.0 <3.0.0' } });
    const noEnv = base('api-verified-only', false);
    noEnv.projects.push({ ...noEnv.projects[0], id: 'noenv', env: undefined, envEvidence: undefined });
    const noEnvFrozen = base('api-verified-only', true);
    noEnvFrozen.projects.push({ ...noEnvFrozen.projects[0], id: 'noenv', env: undefined, envEvidence: undefined });
    const matrix = [
      { ohosTag: '3.50.0+ohos-1.3.2', frameworkVersion: '3.50.0', dartVersion: '3.14.0', dartMajor: 3, apiLevelsVerified: [26] },
      { ohosTag: '3.7.12-ohos-1.1.7', frameworkVersion: '3.7.12', dartVersion: null, dartMajor: 2, apiLevelsVerified: [] },
    ];
    const has = (r, id) => r.problems.some((x) => x.includes(`projects[${id}]`));
    const sRes = validateManifest(strict, { runtimes: matrix });
    const lRes = validateManifest(loose, { runtimes: matrix });
    const nRes = validateManifest(noEnv, { runtimes: matrix });
    const nfRes = validateManifest(noEnvFrozen, { runtimes: matrix });
    push('F17', '清单准入闸门：api-verified-only 拦 Dart2；any-known-runtime 放行；无 env 未冻结只提示、冻结必须拦',
      has(sRes, 'dart2') && !has(lRes, 'dart2') && has(nfRes, 'noenv') && !has(nRes, 'noenv')
      && nRes.warns.some((x) => x.includes('noenv')) && !has(sRes, 'ok'),
      JSON.stringify({ strict: has(sRes, 'dart2'), loose: has(lRes, 'dart2'), noEnvWarn: nRes.warns.some((x) => x.includes('noenv')), noEnvFrozen: has(nfRes, 'noenv'), okFlagged: has(sRes, 'ok') }));
  }
  {
    // env 是手抄进清单的，必须能从 pubspec 一键取到；带行尾注释、单双引号都要吃得下。
    const a = readPubspecEnvironment("name: x\nenvironment:\n  sdk: '>=3.0.0 <4.0.0'\n  flutter: \"3.29.0\" # pin\ndependencies:\n  sdk: bad\n");
    const b = readPubspecEnvironment('name: x\ndependencies:\n  flutter:\n    sdk: flutter\n');
    push('F18', 'readPubspecEnvironment 只读 environment 段：支持引号与行尾注释，不误取 dependencies 下的键',
      a.sdk === '>=3.0.0 <4.0.0' && a.flutter === '3.29.0' && b.sdk === null && b.flutter === null,
      JSON.stringify({ a, b }));
  }
  {
    // env 字段本身的负向：类型错、空对象、缺出处都必须拦。
    const bad = validateProject({ id: 'x', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: 3 } }, 0);
    const empty = validateProject({ id: 'x', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: {} }, 0);
    const noEv = validateProject({ id: 'x', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: '^3.0.0' } }, 0);
    push('F19', 'env 字段负向：sdk 非字符串 / 空 env / 有 env 无 envEvidence 都必须报 problem',
      bad.problems.some((x) => x.includes('env.sdk')) && empty.problems.some((x) => x.includes('env 为空')) && noEv.problems.some((x) => x.includes('envEvidence')),
      JSON.stringify({ bad: bad.problems.length, empty: empty.problems.length, noEv: noEv.problems.length }));
  }

  const failed = results.filter((r) => !r.pass);
  {
    // G6 上游可分析：lib/ 有 error 的成员计入分母必须被拦（实测 gallery 395 条
    // flutter_gen 报错）。豁免必须带 evidence，且状态与 libErrors 数字不许矛盾。
    const base = {
      schema: 's@1',
      frozen: false,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0' },
      projects: [{
        id: 'g', tier: 'L3', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT',
        loc: 60000, locSource: 'measured', plugins: [], countedInDenominator: true,
        env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x', pubGet: 'passed', upstreamHasOhos: false,
        blockerKeys: [], upstreamAnalyze: { status: 'clean', libErrors: 0, evidence: 'dart analyze lib/ error=0' },
      }],
    };
    const clean = validateManifest(base);
    const dirty = validateManifest({ ...base, projects: [{ ...base.projects[0], upstreamAnalyze: { status: 'errors', libErrors: 395, evidence: 'flutter_gen 395' } }] });
    const pd = (extra = {}) => ({ ...base.projects[0], upstreamAnalyze: { status: 'errors', libErrors: 3, evidence: 'dart analyze lib：3 条 non_exhaustive_switch_statement' }, analyzeWaiver: { cause: 'platform-delta', platformDeltaErrors: 3, evidence: '3 条全部是 TargetPlatform.ohos 缺口，enum-dep --include-project 修', ...extra } });
    const waived = validateManifest({ ...base, projects: [pd()] });
    const partial = validateManifest({ ...base, projects: [pd({ platformDeltaErrors: 1 })] });
    const setup = validateManifest({ ...base, projects: [pd({ cause: 'setup-step' })] });
    const strWaiver = validateManifest({ ...base, projects: [{ ...pd(), analyzeWaiver: '一句话豁免' }] });
    const lie = validateManifest({ ...base, projects: [{ ...base.projects[0], upstreamAnalyze: { status: 'clean', libErrors: 3, evidence: 'x' } }] });
    push('F24', 'G6：有 analyze error 不得进分母；仅 platform-delta 且数量对得上才豁免；非平台原因/一句话豁免/status 矛盾都拦',
      !clean.problems.some((x) => x.includes('analyze'))
      && dirty.problems.some((x) => x.includes('analyze error'))
      && !waived.problems.some((x) => x.includes('analyze'))
      && partial.problems.some((x) => x.includes('还有非平台原因的 error'))
      && setup.problems.some((x) => x.includes('不在允许值内'))
      && strWaiver.problems.some((x) => x.includes('不允许一句话豁免'))
      && lie.problems.some((x) => x.includes('矛盾')),
      JSON.stringify({ waived: waived.problems, partial: partial.problems.filter((x) => x.includes('平台')), setup: setup.problems.filter((x) => x.includes('允许值')), strWaiver: strWaiver.problems.filter((x) => x.includes('一句话')), lie: lie.problems.filter((x) => x.includes('矛盾')) }));
  }

  {
    // toolchain-drift 豁免：flutter_gen 这类上游 SDK 漂移必须逐条归因，
    // 每条带 pattern/count/why/rerun，且 Σcount === libErrors；少一条都算"还有未归因 error"。
    const base = {
      schema: 's@1',
      frozen: false,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0' },
      projects: [{
        id: 'g', tier: 'L3', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT',
        loc: 60000, locSource: 'measured', plugins: [], countedInDenominator: true,
        env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x', pubGet: 'passed', upstreamHasOhos: false,
        blockerKeys: [], upstreamAnalyze: { status: 'clean', libErrors: 0, evidence: 'dart analyze lib/ error=0' },
      }],
    };
    const td = (waiver, libErrors = 10) => validateManifest({
      ...base,
      projects: [{
        ...base.projects[0],
        upstreamAnalyze: { status: 'errors', libErrors, evidence: `dart analyze lib：${libErrors} 条` },
        analyzeWaiver: waiver,
      }],
    });
    const goodPatterns = [
      { pattern: 'uri_does_not_exist: package:flutter_gen', count: 7, why: 'Flutter 3.29+ 移除 flutter_gen 合成包，与鸿蒙无关', rerun: 'dart analyze lib 2>&1 | grep -c flutter_gen' },
      { pattern: 'undefined_identifier: AppLocalizations', count: 3, why: '合成包移除后的级联未定义', rerun: 'dart analyze lib 2>&1 | grep -c AppLocalizations' },
    ];
    const good = td({ cause: 'toolchain-drift', patterns: goodPatterns, evidence: '10 条全部来自 flutter_gen 移除，patch_l10n_synthetic 后 0 error' });
    const sumBad = td({ cause: 'toolchain-drift', patterns: [{ ...goodPatterns[0], count: 7 }, { ...goodPatterns[1], count: 2 }], evidence: 'x'.repeat(20) });
    const noRerun = td({ cause: 'toolchain-drift', patterns: [{ ...goodPatterns[0], rerun: '' }, goodPatterns[1]], evidence: 'x'.repeat(20) });
    const emptyPatterns = td({ cause: 'toolchain-drift', patterns: [], evidence: 'x'.repeat(20) });
    push('F24b', 'toolchain-drift 豁免：逐条 pattern/count/why/rerun 且 Σcount===libErrors；合计不符/缺复跑命令/空 patterns 都拦（负向）',
      !good.problems.some((x) => x.includes('analyze'))
      && sumBad.problems.some((x) => x.includes('未归因'))
      && noRerun.problems.some((x) => x.includes('rerun'))
      && emptyPatterns.problems.some((x) => x.includes('逐条列出 patterns')),
      JSON.stringify({
        good: good.problems.filter((x) => x.includes('analyze')),
        sumBad: sumBad.problems.filter((x) => x.includes('未归因')),
        noRerun: noRerun.problems.filter((x) => x.includes('rerun')),
        empty: emptyPatterns.problems.filter((x) => x.includes('patterns')),
      }));
  }

  {
    // G7 公共 blocker 分散：两个成员共享同一 blocker key 必须报错；
    // 未登记的 key、resolved 实测命中却漏报，都要拦（负向）。
    const mk = (extra) => ({
      schema: 's@1',
      frozen: false,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0' },
      projects: [
        { id: 'a', tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x', pubGet: 'passed', upstreamHasOhos: false, upstreamAnalyze: { status: 'clean', libErrors: 0, evidence: '0' }, blockerKeys: ['material-ui-target-platform-switch'] },
        { id: 'b', tier: 'L1', source: 'upstream', repo: 'a/c', commit: 'b'.repeat(40), license: 'MIT', loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true, env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x', pubGet: 'passed', upstreamHasOhos: false, upstreamAnalyze: { status: 'clean', libErrors: 0, evidence: '0' }, blockerKeys: ['material-ui-target-platform-switch'] },
      ],
      ...extra,
    });
    const dup = validateManifest(mk());
    const okOne = validateManifest({ ...mk(), projects: [mk().projects[0], { ...mk().projects[1], blockerKeys: [] }] });
    const typo = validateManifest({ ...mk(), projects: [{ ...mk().projects[0], blockerKeys: ['material-ui-typo'] }, { ...mk().projects[1], blockerKeys: [] }] });
    // 漏报：实测 resolved 命中 material_ui 1.11.1，但 blockerKeys 写成空
    const hidden = validateManifest({ ...mk(), projects: [{ ...mk().projects[0], blockerKeys: [], resolved: { material_ui: '1.11.1' } }, { ...mk().projects[1], blockerKeys: [] }] });
    push('F25', 'G7：同一 blocker 不得在分母里出现两次；未登记 key 与 resolved 漏报都要拦（负向）',
      dup.problems.some((x) => x.includes('公共 blocker'))
      && !okOne.problems.some((x) => x.includes('公共 blocker'))
      && typo.problems.some((x) => x.includes('未登记 key'))
      && hidden.problems.some((x) => x.includes('未登记进 blockerKeys')),
      JSON.stringify({ dup: dup.problems.map((x) => x.slice(0, 40)), okOne: okOne.problems, typo: typo.problems.map((x) => x.slice(0, 40)), hidden: hidden.problems.map((x) => x.slice(0, 40)) }));
  }

  {
    // G6/G7 账本：判据通过时 problems=[] 与"没跑到"不可区分，所以输出必须带账本。
    // waived 已经从 errors 里逐条归因放行 —— 若仍计入 pending，清单永远冻结不了（变异：直接取 errors.length 即红）。
    const base = { stats: { total: 10, measuredLoc: 9 } };
    const waived = gateLedger({
      ...base,
      analyzeStats: { clean: [], errors: ['x'], blocked: [], unmeasured: [], waived: ['x'] },
      blockerStats: { violations: [] },
    });
    const pending = gateLedger({
      ...base,
      analyzeStats: { clean: [], errors: [], blocked: ['y'], unmeasured: ['z'], waived: [] },
      blockerStats: { violations: [{ key: 'k' }] },
    });
    push('F26', 'G6/G7 账本：豁免不计入未定，阻塞/未测/违规计入 pending（负向）',
      waived.pending.g6 === 0
      && pending.pending.g6 === 2
      && pending.pending.g7 === 1
      && pending.pending.loc === 1
      && waived.gates.G6.name === '上游可分析'
      && waived.gates.G7.name === '公共 blocker 分散',
      JSON.stringify({ waived: waived.pending, pending: pending.pending }));
  }

  {
    // 依赖级 blocker 的实测口径：版本取自 package_config.json 的 rootUri（不含绝对路径），
    // 1.11.1 命中、1.11.2 不命中（bug 已修时的正向）、缺包不臆造。
    const cfg = JSON.stringify({ packages: [
      { name: 'material_ui', rootUri: 'file:///home/u/.pub-cache/hosted/pub.flutter-io.cn/material_ui-1.11.1' },
      { name: 'cupertino_ui', rootUri: 'file:///home/u/.pub-cache/hosted/pub.flutter-io.cn/cupertino_ui-1.1.7' },
    ] });
    const r = readResolvedVersions(cfg);
    const keys = deriveBlockerKeys(r.versions);
    const fixed = deriveBlockerKeys({ material_ui: '1.11.2' });
    const v1100 = deriveBlockerKeys({ material_ui: '1.10.0' });
    const none = deriveBlockerKeys({});
    const bad = readResolvedVersions('not json');
    push('F26', '依赖 blocker 只按解析后版本判：1.11.1/1.10.0 命中，1.11.2 不命中，缺包不臆造，坏 JSON 不炸',
      r.ok && r.versions.material_ui === '1.11.1' && keys.length === 1 && keys[0] === 'material-ui-target-platform-switch'
      && v1100.length === 1 && v1100[0] === 'material-ui-target-platform-switch'
      && fixed.length === 0 && none.length === 0 && bad.ok === false,
      JSON.stringify({ version: r.versions.material_ui, keys, v1100, fixed, none, badOk: bad.ok }));
  }

  {
    // 已修复豁免（F27）：material_ui 在 3.50 代被 lottie / cached_network_image / flutter_slidable
    // 传递引入，主流应用几乎都中；一个确定性算子统一修好后，允许同 key 多成员，但必须三重证据。
    const KEY = 'material-ui-target-platform-switch';
    const base = (id, extra = {}) => ({
      id, tier: 'L1', source: 'upstream', repo: 'a/b', commit: 'a'.repeat(40), license: 'MIT',
      loc: 6000, locSource: 'measured', plugins: [], countedInDenominator: true,
      env: { sdk: '>=3.11.0 <4.0.0' }, envEvidence: 'x', pubGet: 'passed', upstreamHasOhos: false,
      upstreamAnalyze: { status: 'clean', libErrors: 0, evidence: '0' },
      blockerKeys: [KEY], ...extra,
    });
    const fixed = (id, over = {}) => base(id, {
      resolved: { material_ui: '1.11.1' },
      blockerFix: { [KEY]: { operator: 'enum-dep', evidence: 'run_pipeline --self-test 阶段 enum-dep=ok', ...over } },
    });
    const manifestOf = (projects, policy = {}) => ({
      schema: 's@1', frozen: false, blockerPolicy: policy,
      runtime: { frameworkVersion: '3.50.0+ohos-1.3.2', apiVersion: '26.0.0' },
      projects,
    });
    const okFixed = validateManifest(manifestOf([base('plain'), fixed('fixed')]));
    const wrongOp = validateManifest(manifestOf([base('plain'), fixed('fixed', { operator: 'magic' })]));
    const noEv = validateManifest(manifestOf([base('plain'), fixed('fixed', { evidence: '' })]));
    const noResolved = validateManifest(manifestOf([base('plain'), base('fixed', { blockerFix: { [KEY]: { operator: 'enum-dep', evidence: 'run_pipeline 阶段 enum-dep=ok' } } })]));
    const cap = validateManifest(manifestOf([base('plain'), fixed('f1'), fixed('f2')], { maxFixedMembersPerKey: 1 }));
    const hasB = (r) => r.problems.some((x) => x.includes('公共 blocker'));
    push('F27', '已修复豁免：blockerFix 三重证据齐则同 key 多成员放行；算子不一致/缺 evidence/缺 resolved/超上限都拦',
      !hasB(okFixed) && hasB(cap)
      && wrongOp.problems.some((x) => x.includes('与登记算子 enum-dep 不一致'))
      && noEv.problems.some((x) => x.includes('缺 evidence'))
      && noResolved.problems.some((x) => x.includes('修复对象不可复核')),
      JSON.stringify({ okFixedBlocker: okFixed.problems.filter((x) => x.includes('公共 blocker')), cap: hasB(cap), wrongOp: wrongOp.problems.map((x) => x.slice(0, 40)).slice(0, 3), noEv: noEv.problems.filter((x) => x.includes('evidence')), noResolved: noResolved.problems.filter((x) => x.includes('修复对象')) }));
  }

    // ── 测试友好度：把「选对测试有利的对象」变成可复算分数 ──
    const tp = (over = {}) => ({
      id: 'p', tier: 'L1', tier2: null, source: 'upstream', plugins: ['a', 'b'],
      locSource: 'measured', loc: 8000,
      pubGet: 'passed', upstreamAnalyze: { status: 'clean', libErrors: 0 },
      blockerKeys: [], blockerFix: {}, ...over,
    });
    const strong = testabilityOf(tp(), { admitted: true });
    const weak = testabilityOf(tp({
      id: 'weak', tier: 'L2', plugins: ['a', 'b', 'c', 'd', 'e'], locSource: 'estimated',
      pubGet: 'failed', upstreamAnalyze: { status: 'errors', libErrors: 9 },
      blockerKeys: ['k1', 'k2'],
    }), { admitted: false });
    push('F28', '测试友好度：六因齐全=11 strong；pubGet 失败 / analyze 有错 / 插件越界 / loc 估算 / blocker 超界=0 weak',
      strong.score === 11 && strong.grade === 'strong' && strong.max === 11
      && weak.score === 0 && weak.grade === 'weak',
      JSON.stringify({ strong: { score: strong.score, grade: strong.grade }, weak: { score: weak.score, grade: weak.grade, factors: weak.factors.map((f) => f.id + ':' + f.pass) } }));

    // 负向：每一分都必须靠实测证据拿到，不能靠"字段存在"白拿
    const unknownAdmit = testabilityOf(tp(), { admitted: null });      // 未知准入不得得分
    const estLoc = testabilityOf(tp({ locSource: 'estimated' }), { admitted: true }); // 估算 loc 不得当实测
    const l2Boundary = testabilityOf(tp({ tier: 'L2', plugins: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] }), { admitted: true }); // 8 个=区间下限，得分
    const l2Out = testabilityOf(tp({ tier: 'L2', plugins: ['a', 'b', 'c', 'd', 'e'] }), { admitted: true }); // 5 个=越界，不得分
    const waivedOk = testabilityOf(tp({ upstreamAnalyze: { status: 'errors', libErrors: 1 }, analyzeWaiver: { cause: 'platform-delta', platformDeltaErrors: 1, evidence: 'enum-dep 修补后 0 error' } }), { admitted: true });
    const waivedBad = testabilityOf(tp({ upstreamAnalyze: { status: 'errors', libErrors: 3 }, analyzeWaiver: { cause: 'platform-delta', platformDeltaErrors: 1, evidence: 'enum-dep 修补后 0 error' } }), { admitted: true }); // 数量对不上=不得分
    const fpass = (r, id) => r.factors.find((f) => f.id === id).pass;
    push('F29', '测试友好度负向：未知准入 / 估算 loc / 插件越界 / 豁免数量对不上都不加分；8 插件与合法豁免加分',
      fpass(unknownAdmit, 'admitted') === false
      && fpass(estLoc, 'measuredLoc') === false
      && fpass(l2Out, 'plugins') === false && fpass(l2Boundary, 'plugins') === true
      && fpass(waivedOk, 'analyze') === true && fpass(waivedBad, 'analyze') === false,
      JSON.stringify({ unknownAdmit: fpass(unknownAdmit, 'admitted'), estLoc: fpass(estLoc, 'measuredLoc'), l2Out: fpass(l2Out, 'plugins'), l2Boundary: fpass(l2Boundary, 'plugins'), waivedOk: fpass(waivedOk, 'analyze'), waivedBad: fpass(waivedBad, 'analyze') }));


    // ── 建议验收顺序：tier 优先于分数，未知分层不得插队 ──
    const mk = (id, tier, score, plugins, loc) => ({ meta: { tier, plugins: Array.from({ length: plugins }, (_, i) => 'p' + i), loc }, fav: { id, score, grade: score >= 9 ? 'strong' : 'ok' } });
    const bag = [mk('l2_big', 'L2', 11, 8, 20000), mk('l1_many', 'L1', 9, 10, 9000), mk('l1_tight', 'L1', 11, 2, 9000), mk('x_unknown', 'L4', 11, 1, 100)];
    const orderMap = new Map(bag.map((b) => [b.fav.id, b.meta]));
    const ordered = acceptanceOrder(bag.map((b) => b.fav), orderMap).map((x) => x.id);
    push('F30', '建议验收顺序：tier 升序压过分数，未知分层排最后，同层按 分数↓ / 插件↑ / loc↑；空输入返回空',
      JSON.stringify(ordered) === JSON.stringify(['l1_tight', 'l1_many', 'l2_big', 'x_unknown'])
      && acceptanceOrder([], new Map()).length === 0,
      JSON.stringify({ ordered }));

  return { schema: 'flutter-ohos-expert/benchmark_audit@1/self-test', total: results.length, pass: results.length - failed.length, fail: failed.length, failures: failed.map((r) => `${r.assertion}:${r.desc}`), results };
}

// ─────────────────────────────────────────────────────────────
// 入口
// ─────────────────────────────────────────────────────────────

/**
 * `--yaml` 不带值时 parseArgs 给的是布尔 true。
 * 旧实现直接 path.resolve(true) → TypeError（实测：`node benchmark_audit.mjs --yaml`
 * 报 "The \"paths[0]\" argument must be of type string. Received type boolean"）。
 * 这里把 true 解释为仓库默认清单，其余原样按路径解析。
 */
export function resolveYamlPathArg(arg, scriptsDir) {
  if (typeof arg === 'string' && arg.length > 0) return path.resolve(arg);
  if (arg === true) return path.resolve(scriptsDir, '..', '..', '..', '..', 'benchmarks', 'projects.yaml');
  return null;
}

async function mainFn() {
  const args = parseArgs();

  if (args['self-test']) {
    const r = runSelfTest();
    await emit(r, { exitCode: r.fail === 0 ? 0 : 1 });
    return r.fail === 0 ? 0 : 1;
  }

  // `--snapshot` 必须放在 `--yaml` 之前：它需要读清单，但产出的是快照而不是结构校验。
  if (args.snapshot) {
    if (!args.yaml) {
      await emit({
        schema: 'flutter-ohos-expert/benchmark_audit@1/snapshot',
        ok: false,
        error: { message: '--snapshot 需要同时给 --yaml <path>（commit / 分层 / 许可都从清单取，不许手填）' },
      }, { exitCode: 2 });
      return 2;
    }
    const file = resolveYamlPathArg(args.yaml, import.meta.dirname);
    if (!file) throw new Error('--snapshot 需要 --yaml <path>');
    if (!(await isFile(file))) throw new Error(`清单不存在：${file}`);
    const manifest = parseProjectsYaml(await readText(file));
    const base = path.dirname(file);
    const cacheDir = path.resolve(args.cache ?? path.join(base, '_cache'));
    const outDir = path.resolve(args.out ?? path.join(base, 'snapshots'));
    const candidates = (manifest.projects ?? [])
      .filter((p) => p.source === 'upstream' && !p.planned && isSha40(p.commit));
    const targets = args.id
      ? candidates.filter((p) => p.id === args.id)
      : candidates;
    if (args.id && targets.length === 0) {
      await emit({
        schema: 'flutter-ohos-expert/benchmark_audit@1/snapshot',
        ok: false,
        error: { message: `清单里找不到可冻结的 id=${args.id}（或该条目 commit 不是 40 位 SHA）` },
      }, { exitCode: 2 });
      return 2;
    }
    const rows = [];
    for (const p of targets) {
      const srcDir = args.project ? path.resolve(args.project) : path.join(cacheDir, p.id);
      if (!(await isDir(srcDir))) {
        rows.push({ id: p.id, status: 'skipped', reason: `本地源码不存在：${srcDir}` });
        continue;
      }
      const snap = await createSnapshot(p, srcDir);
      if (!snap.ok) {
        rows.push({ id: p.id, status: 'error', reason: snap.error });
        continue;
      }
      const outPath = path.join(outDir, `${p.id}.json`);
      await ensureDir(path.dirname(outPath));
      await writeFile(outPath, `${JSON.stringify(snap.value, null, 2)}\n`, 'utf8');
      rows.push({
        id: p.id,
        status: 'frozen',
        out: outPath,
        sourceHash: snap.value.fingerprint.sourceHash,
        fileCount: snap.value.fingerprint.fileCount,
        loc: snap.value.measurement.loc,
        locSource: snap.value.measurement.locSource,
      });
    }
    const errors = rows.filter((r) => r.status === 'error');
    const missing = rows.filter((r) => r.status === 'skipped');
    const frozen = rows.filter((r) => r.status === 'frozen').length;
    // 指定 --id 时，缺源码就是失败（不是"没跑"）—— 否则单点冻结会静默什么都不做
    const ok = errors.length === 0 && !(args.id && missing.length > 0);
    await emit({
      schema: 'flutter-ohos-expert/benchmark_audit@1/snapshot',
      ok,
      yaml: file,
      cacheDir,
      outDir,
      coverage: {
        candidates: targets.length,
        frozen,
        skipped: missing.length,
        complete: frozen === targets.length && targets.length > 0,
      },
      frozen,
      skipped: missing,
      errors,
      rows,
      nextAction: ok
        ? (frozen === targets.length
          ? '指纹已冻结；适配后重跑同一命令，sourceHash 应保持不变（产物目录已排除）'
          : `只冻结了 ${frozen}/${targets.length}：其余条目本地源码未下载，分母仍不完整`)
        : '先修 errors / 补齐本地源码，再谈跑分',
    }, { exitCode: ok ? 0 : 1 });
    return ok ? 0 : 1;
  }

  if (args.yaml) {
    const file = resolveYamlPathArg(args.yaml, import.meta.dirname);
    if (!file) throw new Error('--yaml 需要路径');
    if (!(await isFile(file))) throw new Error(`清单不存在：${file}`);
    const manifest = parseProjectsYaml(await readText(file));
    const runtimes = await loadRuntimeMatrix();
    const r = validateManifest(manifest, { runtimes });
    const ok = r.problems.length === 0;
    // G6/G7 的账本必须出现在输出里：判据通过也要留下"谁 clean、谁豁免、哪个 key 命中几个"，
    // 否则下游只看到 problems=[]，无法区分"真过了"和"这段检查根本没跑到"。
    const ledger = gateLedger(r);
    const { gates, pending } = ledger;
    const nextAction = !ok
      ? '先修 problems，再谈跑分'
      : (pending.loc > 0 || pending.g6 > 0 || pending.g7 > 0)
        ? `结构合规但证据未齐：loc 未实测 ${pending.loc} 个、G6 未定 ${pending.g6} 个、G7 违规 ${pending.g7} 个。补齐后再冻结`
        : '七道闸全部可复算。下一步：--snapshot 冻结 9 个上游源码，再逐成员跑 run_pipeline';
    await emit({
      schema: 'flutter-ohos-expert/benchmark_audit@1',
      ok,
      yaml: file,
      frozen: manifest.frozen ?? null,
      stats: r.stats,
      gates,
      problems: r.problems,
      warns: r.warns,
      nextAction,
    }, { exitCode: ok ? 0 : 1 });
    return ok ? 0 : 1;
  }

  if (args.project) {
    const r = await auditLocalProject(args.project);
    if (args.id) r.id = args.id;
    await emit({
      schema: 'flutter-ohos-expert/benchmark_audit@1',
      ok: r.dart.codeLines > 0 || r.notes.length > 0,
      mode: 'local',
      audit: r,
    });
    return 0;
  }

  if (args.remote) {
    const r = await fetchRemoteMeta(args.remote);
    const summary = validateProject({
      id: args.remote.replace('/', '_'),
      tier: args.tier ?? 'L2',
      source: 'upstream',
      repo: r.repo,
      commit: r.commit,
      license: r.license,
      loc: 0, // 远程拿不到真实行数，故意占位让校验报出来
      locSource: 'estimated',
      countedInDenominator: true,
      plugins: [],
    });
    await emit({
      schema: 'flutter-ohos-expert/benchmark_audit@1',
      ok: true,
      mode: 'remote',
      meta: r,
      // 远程只能核验"存在性 + 许可 + commit"，行数与插件画像必须 clone 后实测
      limits: ['loc 需 clone 后实测', 'plugins 需读 pubspec 实测', 'M 与权限画像需读 manifest'],
      probe: summary.problems,
    });
    return 0;
  }

  await emit({
    schema: 'flutter-ohos-expert/benchmark_audit@1',
    ok: false,
    error: { message: '需要 --yaml <path> [+ --snapshot] / --project <dir> / --remote owner/repo / --self-test 之一' },
  }, { exitCode: 2 });
  return 2;
}

await main('benchmark_audit', mainFn);

export default {
  parseProjectsYaml, validateManifest, validateProject, checkCommitRef, checkLicense, gateLedger,
  auditLocalProject, fetchRemoteMeta, runSelfTest,
  isSnapshotFile, computeSourceHash, checkSnapshotCommit, collectSourceFingerprint,
  createSnapshot, resolveProjectRoot, SNAPSHOT_EXCLUDE_DIRS,
};
