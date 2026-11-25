/**
 * shared/runtime-match.mjs — 运行时版本矩阵的匹配器（纯函数，无 IO 副作用）
 *
 * 解决的是这一句话：
 *   「工程声明的 sdk / flutter 约束，到底该换运行时，还是该换库？」
 *
 * 判定顺序（与依赖求解失败归因一一对应）：
 *   ① 当前运行时**满足**工程约束 → 冲突来自包与包之间 → 换库（换运行时没用）
 *   ② 当前运行时**不满足**、且矩阵里有 dartVersion 已核实的候选 → 换运行时（直接给 tag）
 *   ③ 当前运行时不满足、只有 major 级别的候选 → 换运行时（要求先 probe 拿准确 Dart 版本）
 *   ④ 矩阵里一个都不满足 → 运行时救不了，只能换库或改上游约束
 *
 * ★ 为什么要有 ③：runtimes.json 里只有实测/原文的 Dart 版本才填 dartVersion。
 *   没核实的行只留 major（例如 3.7.12 的 tools 约束上界 <3.0.0 证明它是 Dart 2），
 *   这样能给出"方向对、版本待核"的候选，而不会把"3.7.12 一定是 2.19.x"写成事实。
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

const CMP = { '>=': 1, '>': 2, '<=': 3, '<': 4, '=': 5 };

/** 解析 `1.2.3-dev.4+build` → 可比较的版本对象。build 元数据丢弃。 */
export function parseVersion(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().replace(/^v/, '');
  if (!s) return null;
  const noBuild = s.split('+')[0];
  const dash = noBuild.indexOf('-');
  const core = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
  const pre = dash >= 0 ? noBuild.slice(dash + 1) : '';
  const nums = core.split('.');
  if (!/^\d+$/.test(nums[0] ?? '')) return null;
  return {
    major: Number(nums[0] ?? 0),
    minor: Number(nums[1] ?? 0),
    patch: Number(nums[2] ?? 0),
    pre: pre ? pre.split('.') : [],
    raw: s,
  };
}

function cmpIdent(a, b) {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) return Number(a) - Number(b);
  if (an) return -1; // 数字标识符 < 字母标识符
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 把 `3.50.0+ohos-1.3.2` / `3.47.9-ohos-1.0.0` 归一成 `3.50.0` / `3.47.9`。
 * ★ 不归一化的后果（实测）：probe 输出的是带 ohos 后缀的完整串，矩阵里存的是 3.50.0，
 *   两者永远 compare 不上 → probe 报"矩阵中无此框架版本"，看起来像矩阵缺行。
 */
export function normalizeFrameworkVersion(raw) {
  if (raw == null) return null;
  const m = String(raw).trim().match(/^(\d+\.\d+\.\d+)/);
  return m ? m[1] : String(raw).trim();
}

/** 语义版本比较：a<b → 负数，a>b → 正数，相等 → 0。 */
export function compareVersions(a, b) {
  const va = typeof a === 'string' ? parseVersion(a) : a;
  const vb = typeof b === 'string' ? parseVersion(b) : b;
  if (!va || !vb) return NaN;
  for (const k of ['major', 'minor', 'patch']) {
    if (va[k] !== vb[k]) return va[k] - vb[k];
  }
  if (!va.pre.length && !vb.pre.length) return 0;
  if (!va.pre.length) return 1;   // 正式版 > 预发布
  if (!vb.pre.length) return -1;
  const n = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < n; i += 1) {
    if (va.pre[i] == null) return -1;
    if (vb.pre[i] == null) return 1;
    const c = cmpIdent(va.pre[i], vb.pre[i]);
    if (c !== 0) return c;
  }
  return 0;
}

/** `^1.2.3` → 上界。0.x 按 Dart 规则抬次版本。 */
function caretUpper(v) {
  const p = parseVersion(v);
  if (!p) return null;
  if (p.major > 0) return `${p.major + 1}.0.0`;
  if (p.minor > 0) return `0.${p.minor + 1}.0`;
  return `0.0.${p.patch + 1}`;
}

/**
 * 解析 pub 约束。支持：`^1.2.3`、`>=1 <2`、`>1 <=2`、`1.2.3`、`any`、`a - b`、`||`。
 * 返回 [{ lower: [{v, inclusive}], upper: [...], exact }] 的交集组（OR 关系在数组上）。
 */
export function parseConstraint(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || /^any$/i.test(s)) return [{ any: true }];
  return s.split('||').map((groupRaw) => {
    const group = groupRaw.trim();
    const out = { comparators: [], any: false };
    if (!group) return { any: true };
    // 连字符区间：`1.0.0 - 2.0.0`
    const hyphen = group.match(/^(\S+)\s+-\s+(\S+)$/);
    if (hyphen) {
      out.comparators.push({ op: '>=', version: hyphen[1] }, { op: '<=', version: hyphen[2] });
      return out;
    }
    const tokens = group.split(/\s+/).filter(Boolean);
    for (const t of tokens) {
      if (t === 'any' || t === '*') { out.any = true; continue; }
      const m = t.match(/^(>=|<=|>|<|=|\^)?(.+)$/);
      if (!m) return { invalid: true, raw: t };
      const op = m[1] ?? '';
      const version = m[2];
      if (!parseVersion(version)) return { invalid: true, raw: t };
      if (op === '^') {
        out.comparators.push({ op: '>=', version }, { op: '<', version: caretUpper(version) });
      } else if (op === '') {
        out.comparators.push({ op: '=', version });
      } else {
        out.comparators.push({ op, version });
      }
    }
    return out;
  });
}

function testComparator(v, c) {
  const d = compareVersions(v, c.version);
  if (Number.isNaN(d)) return false;
  switch (c.op) {
    case '>=': return d >= 0;
    case '>': return d > 0;
    case '<=': return d <= 0;
    case '<': return d < 0;
    case '=': return d === 0;
    default: return false;
  }
}

/**
 * 判断 version 是否满足 constraint。
 * 无法判定（版本缺失 / 约束非法）返回 null —— 绝不把"判不了"当成 false。
 */
export function satisfies(version, constraint) {
  if (version == null || constraint == null) return null;
  const groups = parseConstraint(constraint);
  if (!groups) return null;
  const v = parseVersion(version);
  if (!v) return null;
  let sawInvalid = false;
  for (const g of groups) {
    if (g.invalid) { sawInvalid = true; continue; }
    if (g.any) return true;
    if (g.comparators.every((c) => testComparator(v, c))) return true;
  }
  return sawInvalid ? null : false;
}

/** 约束可能覆盖的主版本号集合（只用于 unverified 行的粗筛）。 */
export function allowedMajors(constraint) {
  if (constraint == null) return [];
  const probes = [1, 2, 3, 4, 5];
  const minors = [0, 1, 3, 6, 9, 12, 13, 14, 20, 99];
  const out = [];
  for (const m of probes) {
    for (const mi of minors) {
      if (satisfies(`${m}.${mi}.0`, constraint) === true) { out.push(m); break; }
    }
  }
  return out;
}

/**
 * 评估一个工程的 environment 约束。
 *
 * @param {object} p
 * @param {{sdk?:string, flutter?:string}} p.env      工程 pubspec 的 environment
 * @param {{frameworkVersion?:string, dartVersion?:string, ohosTag?:string}} p.current 当前运行时
 * @param {object[]} p.runtimes                        references/runtimes.json 的 runtimes
 */
export function assessPubEnv({ env = {}, current = {}, runtimes = [] } = {}) {
  const sdk = typeof env?.sdk === 'string' && env.sdk.trim() ? env.sdk.trim() : null;
  const flutter = typeof env?.flutter === 'string' && env.flutter.trim() ? env.flutter.trim() : null;
  const curFw = normalizeFrameworkVersion(current?.frameworkVersion);
  const base = {
    constraint: { sdk, flutter },
    current: {
      ohosTag: current?.ohosTag ?? null,
      frameworkVersion: curFw,
      dartVersion: current?.dartVersion ?? null,
    },
  };
  if (!sdk && !flutter) {
    return { ...base, decision: 'unknown', sdkSatisfied: null, flutterSatisfied: null, candidates: [], reason: '工程没有声明 environment.sdk / environment.flutter，无法判断该换运行时还是换库' };
  }
  const sdkOk = sdk ? satisfies(current?.dartVersion, sdk) : null;
  const fwOk = flutter ? satisfies(curFw, flutter) : null;
  const currentOk = sdkOk === false || fwOk === false
    ? false
    : (sdkOk === null && sdk) || (fwOk === null && flutter) ? null : true;

  // 当前运行时可能只有版本号没有 tag（存档 graph 里常见），按归一后的 frameworkVersion 认同一行，
  // 否则"当前运行时"会被当成候选自己列出来，pin 证据就会指错行。
  const sameAsCurrent = (r) => (current?.ohosTag && r.ohosTag === current.ohosTag)
    || (curFw && normalizeFrameworkVersion(r.frameworkVersion) === curFw);
  const matchesEnv = (r) => {
    if (sdk && satisfies(r.dartVersion, sdk) !== true) return false;
    if (flutter && satisfies(r.frameworkVersion, flutter) !== true) return false;
    return true;
  };
  const verifiedCandidates = runtimes
    .filter((r) => r.dartVersion && !sameAsCurrent(r) && matchesEnv(r))
    .sort((a, b) => compareVersions(b.dartVersion, a.dartVersion));
  const majors = sdk ? allowedMajors(sdk) : [];
  // 没有核实 Dart 版本的行不能过 satisfies（null ≠ true），改用 major 粗筛；
  // framework 约束仍然逐字比 —— 它是确定值，不需要猜。
  const unverifiedCandidates = runtimes
    .filter((r) => !r.dartVersion && !sameAsCurrent(r)
      && (!sdk || majors.includes(r.dartMajor))
      && (!flutter || satisfies(r.frameworkVersion, flutter) === true));

  let decision;
  let reason;
  if (currentOk === true) {
    decision = 'library-swap-required';
    reason = `当前运行时（Dart ${current?.dartVersion ?? '?'} / Flutter ${current?.frameworkVersion ?? '?'}）`
      + `已满足工程约束 sdk=${sdk ?? '未声明'} flutter=${flutter ?? '未声明'} —— 冲突不是版本带错，换运行时不会改变 SDK 侧的钉死版本，应改库版本`;
  } else if (currentOk === false && verifiedCandidates.length) {
    decision = 'runtime-switch-possible';
    reason = `当前运行时（Dart ${current?.dartVersion ?? '?'}）不满足工程约束 sdk=${sdk ?? '未声明'}`
      + `${flutter ? ` / flutter=${flutter}` : ''}；矩阵中有 ${verifiedCandidates.length} 个 Dart 版本已核实的候选`;
  } else if (currentOk === false && unverifiedCandidates.length) {
    decision = 'runtime-switch-needs-probe';
    reason = `当前运行时不满足工程约束，矩阵中只有主版本可确认的候选（${unverifiedCandidates.map((r) => r.ohosTag).join('、')}）——先 probe 拿到准确 Dart 版本再切`;
  } else if (currentOk === false) {
    decision = 'runtime-unavailable';
    reason = `当前运行时不满足工程约束 sdk=${sdk ?? '未声明'}${flutter ? ` / flutter=${flutter}` : ''}，且矩阵中没有任何运行时能同时满足 —— 换运行时救不了`;
  } else {
    decision = 'current-runtime-unknown';
    reason = '当前运行时的 Dart / Flutter 版本未记录，无法判断约束是否满足';
  }

  const shape = (r) => ({
    ohosTag: r.ohosTag,
    frameworkVersion: r.frameworkVersion,
    dartVersion: r.dartVersion,
    confidence: r.dartVersion ? 'verified' : 'major-only',
    pins: r.flutterTestPins ?? null,
    apiLevelsVerified: r.apiLevelsVerified ?? [],
    probeCommand: r.dartVersion ? null : (r.probeCommand ?? null),
  });

  return {
    ...base,
    decision,
    reason,
    sdkSatisfied: sdkOk,
    flutterSatisfied: fwOk,
    candidates: [...verifiedCandidates.map(shape), ...unverifiedCandidates.map(shape)],
  };
}

/**
 * 读一个 Flutter 安装目录里**已经落盘**的版本信息（只读，不跑 flutter）。
 *
 * ★ 为什么不用 `flutter --version`：阶段 2 必须只读且要快。`bin/cache/flutter.version.json`
 *   是 flutter 自己在 bootstrap 时写下的，frameworkVersion + dartSdkVersion 都在里面；
 *   实测本机 3.50.0+ohos-1.3.2 → 3.14.0 与 `flutter --version` 输出逐字一致。
 *   `dart-sdk/version` 是退路（只有 Dart 版本，没有框架版本）。
 */
export async function readFlutterCacheVersion(flutterBinPath) {
  if (!flutterBinPath) return null;
  const root = path.resolve(path.dirname(String(flutterBinPath)), '..');
  try {
    const raw = await readFile(path.join(root, 'bin', 'cache', 'flutter.version.json'), 'utf8');
    const j = JSON.parse(raw);
    return {
      frameworkVersion: normalizeFrameworkVersion(j.frameworkVersion),
      frameworkVersionRaw: j.frameworkVersion ?? null,
      dartVersion: j.dartSdkVersion ?? null,
      source: 'bin/cache/flutter.version.json',
    };
  } catch {
    try {
      const v = (await readFile(path.join(root, 'bin', 'cache', 'dart-sdk', 'version'), 'utf8')).trim();
      return { frameworkVersion: null, frameworkVersionRaw: null, dartVersion: v || null, source: 'bin/cache/dart-sdk/version' };
    } catch {
      return null;
    }
  }
}

/**
 * 基准成员的**运行时准入**：这个工程能不能在某个「API 已验证」的鸿蒙运行时上跑起来。
 *
 * 与 assessPubEnv 的分工：
 *   · assessPubEnv    回答「当前这台机器该换运行时还是换库」（机器视角）
 *   · assessRuntimeAdmission 回答「这个成员配不配进验收分母」（基准集视角）
 *
 * 准入只有三档，且必须区分"有候选但没在目标 API 上验过"：
 *   admissible          有 API 已验证的运行时能满足 sdk+flutter 约束 → 可进分母
 *   admissible-unverified  只有未在目标 API 验过的运行时（含 Dart 2 行）→ 候选阶段可列，冻结前必须换掉或补验
 *   inadmissible        矩阵里没有任何运行时可满足 → 永远不能做验收对象（改环境/换成员）
 *   no-env              工程没记录 env → 无法机器校验
 *
 * ★ 为什么要卡 "api 已验证"：l1_osc / l2_folio 这类 Dart 2 工程在 3.7.12 行上有候选，
 *   但那行没在 API 26 上跑过。把"理论上有候选"当成"可验收"，分母就会被不可达的成员稀释。
 *
 * @param {{env?:{sdk?:string,flutter?:string}, runtimes?:object[], requiredApi?:number}} p
 */
export function assessRuntimeAdmission({ env = {}, runtimes = [], requiredApi = 26 } = {}) {
  const sdk = typeof env?.sdk === 'string' && env.sdk.trim() ? env.sdk.trim() : null;
  const flutter = typeof env?.flutter === 'string' && env.flutter.trim() ? env.flutter.trim() : null;
  const base = { requiredApi, constraint: { sdk, flutter } };
  if (!sdk && !flutter) {
    return { ...base, status: 'no-env', best: null, candidates: [], why: '工程没有记录 environment.sdk / environment.flutter' };
  }
  const majors = sdk ? allowedMajors(sdk) : null;
  const candidates = [];
  for (const r of runtimes ?? []) {
    // framework 是确定值，逐字比；sdk 对未核实行只能按主版本粗筛。
    if (flutter && satisfies(r.frameworkVersion, flutter) !== true) continue;
    const sdkOk = sdk ? satisfies(r.dartVersion, sdk) : true;
    if (sdkOk === false) continue;
    const apiVerified = Array.isArray(r.apiLevelsVerified) && r.apiLevelsVerified.includes(requiredApi);
    const confidence = sdkOk === true ? 'verified' : (sdkOk === null && majors && majors.includes(r.dartMajor) ? 'major-only' : null);
    if (!confidence) continue;
    candidates.push({
      ohosTag: r.ohosTag ?? null,
      frameworkVersion: r.frameworkVersion ?? null,
      dartVersion: r.dartVersion ?? null,
      confidence,
      apiVerified,
    });
  }
  // API 已验证的排前面；同档按 Dart 版本降序（越新越容易吃现代依赖）。
  candidates.sort((a, b) => (Number(b.apiVerified) - Number(a.apiVerified))
    || compareVersions(String(b.dartVersion ?? '0'), String(a.dartVersion ?? '0')));
  const best = candidates[0] ?? null;
  if (!best) {
    return {
      ...base,
      status: 'inadmissible',
      best: null,
      candidates,
      why: `没有任何运行时同时满足 sdk=${sdk ?? '未声明'}${flutter ? ` / flutter=${flutter}` : ''} —— 换运行时救不了，只能换成员或改上游约束`,
    };
  }
  if (!best.apiVerified) {
    return {
      ...base,
      status: 'admissible-unverified',
      best,
      candidates,
      why: `只有未在 API ${requiredApi} 上验过的候选（${candidates.map((c) => `${c.ohosTag}${c.confidence === 'major-only' ? '(major-only)' : ''}`).join('、')}）—— 冻结前必须换成员或先 probe + 装机验证`,
    };
  }
  return {
    ...base,
    status: 'admissible',
    best,
    candidates,
    why: `命中 API ${requiredApi} 已验证运行时 ${best.ohosTag}（Flutter ${best.frameworkVersion} / Dart ${best.dartVersion}）`,
  };
}
