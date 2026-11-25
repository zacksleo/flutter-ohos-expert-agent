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
export const TIER_PLUGIN_RANGE = { L1: [0, 8], L2: [8, 16], L3: [16, 999], L4: [0, 999] };

/** 单项目 Dart 行数下限。低于此值不足以证明"中等规模"。 */
export const MIN_DART_LOC = 5000;

/** 验收原文是 10K 行量级，低于此值只作提示。 */
export const TARGET_DART_LOC = 10_000;

// ─────────────────────────────────────────────────────────────
// 极简 YAML 子集解析（map / list / 标量 / 注释）
// ─────────────────────────────────────────────────────────────

/**
 * 把 YAML 剥成 `{indent, text, line}` 的行序列。
 * 只处理行内注释（` #` 且在引号外），不做多行字符串 / 锚点 / 流式 map。
 */
export function tokenizeYaml(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmedEnd = raw.replace(/\s+$/, '');
    if (!trimmedEnd.trim()) continue;
    if (trimmedEnd.trimStart().startsWith('#')) continue;

    let inSingle = false;
    let inDouble = false;
    let cut = trimmedEnd.length;
    for (let k = 0; k < trimmedEnd.length; k += 1) {
      const ch = trimmedEnd[k];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === '#' && !inSingle && !inDouble && (k === 0 || /\s/.test(trimmedEnd[k - 1]))) {
        cut = k;
        break;
      }
    }
    const body = trimmedEnd.slice(0, cut).replace(/\s+$/, '');
    if (!body.trim()) continue;
    const indent = body.length - body.trimStart().length;
    out.push({ indent, text: body.trim(), line: i + 1 });
  }
  return out;
}

/** 标量：引号 / bool / null / 数字 / 内联数组 / 裸字符串。 */
export function parseYamlScalar(raw) {
  const s = String(raw).trim();
  if (!s) return '';
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((x) => parseYamlScalar(x));
  }
  return s;
}

const KV_RE = /^([A-Za-z_][\w.-]*)\s*:(?:\s+(.*))?$/;

function parseYamlNode(tokens, state) {
  const t = tokens[state.i];
  if (!t) return null;
  if (t.text === '-' || t.text.startsWith('- ')) return parseYamlList(tokens, state, t.indent);
  return parseYamlMap(tokens, state, t.indent);
}

function parseYamlMap(tokens, state, indent) {
  const obj = {};
  while (state.i < tokens.length) {
    const t = tokens[state.i];
    if (t.indent !== indent) break;
    if (t.text === '-' || t.text.startsWith('- ')) break;
    const m = t.text.match(KV_RE);
    if (!m) break;
    state.i += 1;
    const key = m[1];
    const rest = (m[2] ?? '').trim();
    if (rest) obj[key] = parseYamlScalar(rest);
    else {
      const next = tokens[state.i];
      obj[key] = next && next.indent > indent ? parseYamlNode(tokens, state) : null;
    }
  }
  return obj;
}

function parseYamlList(tokens, state, indent) {
  const arr = [];
  while (state.i < tokens.length) {
    const t = tokens[state.i];
    if (t.indent !== indent) break;
    if (!(t.text === '-' || t.text.startsWith('- '))) break;
    const rest = t.text.slice(1).trim();
    state.i += 1;
    if (!rest) {
      arr.push(parseYamlNode(tokens, state));
      continue;
    }
    const inlineKv = rest.match(KV_RE);
    if (inlineKv) {
      // `- key: v` 之后，同层字段的缩进 = `- ` 之后内容的列位
      const itemIndent = indent + 2;
      const item = {};
      const key = inlineKv[1];
      const val = (inlineKv[2] ?? '').trim();
      if (val) item[key] = parseYamlScalar(val);
      else {
        const next = tokens[state.i];
        item[key] = next && next.indent > itemIndent ? parseYamlNode(tokens, state) : null;
      }
      while (state.i < tokens.length && tokens[state.i].indent === itemIndent) {
        const tk = tokens[state.i];
        const m = tk.text.match(KV_RE);
        if (!m) break;
        state.i += 1;
        const k2 = m[1];
        const v2 = (m[2] ?? '').trim();
        if (v2) item[k2] = parseYamlScalar(v2);
        else {
          const nx = tokens[state.i];
          item[k2] = nx && nx.indent > itemIndent ? parseYamlNode(tokens, state) : null;
        }
      }
      arr.push(item);
    } else {
      arr.push(parseYamlScalar(rest));
    }
  }
  return arr;
}

export function parseProjectsYaml(text) {
  const tokens = tokenizeYaml(text);
  if (!tokens.length) return {};
  return parseYamlNode(tokens, { i: 0 }) ?? {};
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

  // 判型预期与实测分离：`triageExpect` 是冻结时的预期，`triageActual` 只在跑完后才有。
  // 两者混在一个字段里，回看时就分不清"当初以为"和"实际是"。
  if (p.triageExpect && !['T0', 'T1', 'T2', 'T3', 'T-PLAT'].includes(p.triageExpect)) {
    problems.push(`${where} 的 triageExpect=${p.triageExpect} 不是合法判型`);
  }

  return { problems, warns };
}

/** 配额与分母口径的整体校验。 */
export function validateManifest(manifest) {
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
  if (projects.length > 0 && (estimated.length > 0 || planned.length > 0)) {
    const frozen = manifest.frozen === true;
    const names = [...estimated, ...planned].map((p) => p.id);
    if (frozen) {
      problems.push(
        `frozen=true 但 ${names.length} 个项目的 loc 不是实测值（${names.join(',')}）—— 冻结前必须 clone 实测`,
      );
    } else if (estimated.length + planned.length === projects.length) {
      warns.push('候选阶段：全部 loc 非实测。冻结（frozen=true）前必须逐个 clone 实测');
    } else {
      warns.push(`${names.length}/${projects.length} 个项目 loc 非实测：${names.join(',')}`);
    }
  }

  return {
    problems,
    warns,
    stats: {
      total,
      countedInDenominator: counted.length,
      byTier,
      medianLoc: median,
      measuredLoc: projects.filter((p) => p.locSource === 'measured').length,
      // 显式暴露"谁被排除出规模统计"。中位数本身抗单个异常值，
      // 光看 median 看不出 target 有没有被排除，所以把名单摆出来。
      excludedFromLocStats,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// 本地工程审计（离线、真实行数）
// ─────────────────────────────────────────────────────────────

/** 只取迁移判定关心的字段，不写完整 YAML 解析器。 */
export function parsePubspecDeps(text) {
  const out = { name: null, deps: [], isFlutter: false, has: {} };
  if (!text) return out;
  const lines = text.split(/\r?\n/);
  let section = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (m) {
        section = m[1] === 'dependencies' || m[1] === 'dev_dependencies' ? m[1] : null;
        if (m[1] === 'name') out.name = m[2].replace(/['"]/g, '');
        if (m[1] === 'flutter') out.isFlutter = true;
      }
      continue;
    }
    if (section === 'dependencies' && indent === 2) {
      const m = line.match(/^([A-Za-z_][\w-]*)\s*:/);
      if (m) {
        out.deps.push(m[1]);
        out.has[m[1]] = true;
      }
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

  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  if (await isFile(pubspecPath)) {
    const parsed = parsePubspecDeps(await readText(pubspecPath));
    result.name = parsed.name;
    result.isFlutterApp = parsed.isFlutter;
    result.deps = parsed.deps;
  } else {
    result.notes.push('无 pubspec.yaml —— 不是 Flutter 应用工程，或需要先 flutter pub get');
  }

  const dartFiles = await walk(projectDir, {
    maxDepth: 8,
    skip: new Set(['.git', 'build', '.dart_tool', 'oh_modules', 'ohos', 'node_modules', 'ios', 'android']),
    filter: (f) => f.endsWith('.dart'),
  });
  const loaded = [];
  for (const f of dartFiles) {
    // 只数工程自身的 lib/ 与 test/，第三方 vendored 代码不算规模
    const rel = path.relative(projectDir, f);
    if (!(rel.startsWith('lib/') || rel.startsWith('test/'))) continue;
    try {
      loaded.push({ path: rel, text: await readText(f) });
    } catch { /* 读不到就跳过，不让单个坏文件毁掉整轮审计 */ }
  }
  result.dart = countDartLines(loaded);

  result.hasAndroid = await isDir(path.join(projectDir, 'android'));
  result.hasIos = await isDir(path.join(projectDir, 'ios'));
  result.hasOhos = await isDir(path.join(projectDir, 'ohos'));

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
  '.git', '.dart_tool', 'build', 'ohos', 'oh_modules', 'node_modules',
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
      // projects.yaml 的 loc 是**总行数**口径（l2_pikapika 31635 ≈ 实测 totalLines 31858），
      // 而 locMethod 旧文案写的是"排除空行与注释"的 codeLines 口径 —— 两者差约 10%。
      // 此处两个都记，loc 对齐清单，codeLines 另行留证；不擅自改任何一个数。
      loc: audit.dart.totalLines,
      locDefinition: 'lib/**/*.dart 与 test/**/*.dart 的总行数（含空行与注释）',
      totalLines: audit.dart.totalLines,
      codeLines: audit.dart.codeLines,
      codeLinesDefinition: '同一文件集，排除空行与以 // 开头的整行注释；脚本当前未排除 *.g.dart / generated/ 生成代码',
      locSource: 'measured',
      auditedRoot: project.subdir ?? '.',
      dartFiles: audit.dart.files,
      depCount: audit.deps.length,
      deps: audit.deps,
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
    // 实测缺陷：`--yaml` 不带值时 parseArgs 给布尔 true，旧实现 path.resolve(true) 直接抛 TypeError。
    const scripts = '/repo/.agents/skills/flutter-ohos-expert/scripts';
    const def = resolveYamlPathArg(true, scripts);
    push('F14', '--yaml 不带值按仓库默认清单解析（不得把布尔 true 传给 path.resolve）；空值返回 null',
      typeof def === 'string' && def === path.resolve(scripts, '..', '..', '..', '..', 'benchmarks', 'projects.yaml')
      && resolveYamlPathArg(false, scripts) === null && resolveYamlPathArg(null, scripts) === null
      && resolveYamlPathArg('benchmarks/projects.yaml', scripts) === path.resolve('benchmarks/projects.yaml'),
      JSON.stringify({ def, falsy: resolveYamlPathArg(false, scripts) }));
  }

  const failed = results.filter((r) => !r.pass);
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
    const r = validateManifest(manifest);
    const ok = r.problems.length === 0;
    await emit({
      schema: 'flutter-ohos-expert/benchmark_audit@1',
      ok,
      yaml: file,
      frozen: manifest.frozen ?? null,
      stats: r.stats,
      problems: r.problems,
      warns: r.warns,
      nextAction: ok
        ? '结构合规。下一步：逐个 clone 并按 --project 审计，把 locSource 从 estimated 升为 measured'
        : '先修 problems，再谈跑分',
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
  parseProjectsYaml, validateManifest, validateProject, checkCommitRef, checkLicense,
  auditLocalProject, fetchRemoteMeta, runSelfTest,
  isSnapshotFile, computeSourceHash, checkSnapshotCommit, collectSourceFingerprint,
  createSnapshot, resolveProjectRoot, SNAPSHOT_EXCLUDE_DIRS,
};
