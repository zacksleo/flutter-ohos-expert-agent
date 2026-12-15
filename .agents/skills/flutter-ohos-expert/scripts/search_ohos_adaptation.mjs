#!/usr/bin/env node
/**
 * 阶段 3 前置 · 社区适配检索（只读，不写任何工程文件）
 *
 * 职责边界（★ 从需求里划出来的）：
 *   插件适配时，**先搜社区有没有现成的鸿蒙适配版**，再决定要不要自己写桥接。
 *   本脚本只负责「搜 + 核实 + 给候选」，**不做决策、不改 pubspec**：
 *     · 搜到候选 → 输出结构化清单 + 一条必须问用户的问题；
 *     · 用户选「用社区版」→ 由 apply_community_override.mjs 以 git 依赖换源；
 *     · 用户选「不用」→ 回到本 skill 的 gen_bridge 编码适配。
 *   把「搜」和「改」分开，是为了让换源这一步永远有用户确认 + 可回滚证据，
 *   不会出现"脚本顺手把依赖换了、没人知道换成了什么"的黑箱。
 *
 * 三个搜索源（按需求指定的优先级）：
 *   ① pub.dev      —— 主包最新版是否已自带 platforms.ohos；以及 <name>_ohos 等社区实现包
 *   ② atomgit.com  —— **优先 cpf-flutter / oh-flutter 两个组织**，再全局
 *   ③ github.com   —— 兜底
 *
 * 一手依据（2026-11-11 实测，详见 references/criteria-sources.md）：
 *   · pub.dev /api/packages/<name> 免 token，返回 latest.pubspec.flutter.plugin.platforms；
 *     connectivity_plus 7.3.2 无 ohos，connectivity_plus_ohos 0.0.3 存在。
 *   · atomgit 搜索 API 需 private-token（不可用），但**组织仓库列表免 token**，
 *     自带 default_branch / html_url / description；contents API 加 ?ref=<分支> 可读 pubspec；
 *     git 协议可达（git ls-remote 拿到 HEAD SHA）。命名规律 fluttertpc_<插件名>。
 *   · github search + contents API 免 token；HarmonyCandies/connectivity_plus_ohos
 *     的 pubspec 确有 platforms.ohos.pluginClass。
 *
 * 判据纪律（AGENTS.md ②③）：
 *   · 每个候选必须带 evidence（实际请求的 URL + 读到的字段取值）；
 *   · 「名字像适配」不算适配 —— 必须落到 pubspec 的 platforms.ohos.pluginClass（沿用 N1）；
 *     读不到 pubspec 的候选标 unverified，**绝不冒充实测**；
 *   · 任一源网络失败 → 该源标 degraded + 原因，不伪造结果、不静默跳过。
 */

import path from 'node:path';
import {
  emit,
  evidenceFromRun,
  main,
  parseArgs,
  readText,
  run,
  writeJson,
  isCliEntry,
} from './shared/utils.mjs';

const SCHEMA = 'flutter-ohos-expert/search-ohos-adaptation@1';
const HTTP_TIMEOUT_MS = 20_000;
const GIT_TIMEOUT_MS = 25_000;
const UA = 'flutter-ohos-expert/1.0 (+https://atomgit.com/harmony-connect)';

/** 需求指定的两个优先组织（atomgit）。 */
export const PRIORITY_ORGS = ['cpf-flutter', 'oh-flutter'];

/**
 * triage 里需要社区检索的判定类型。
 *
 * 只收 T2（需生成桥接）/ T3（无映射）/ undecided（未判定）——
 * 这三种是"自己写不出或还没定性，值得先看社区有没有现成实现"。
 * ★ 明确排除：
 *   · T1  纯 Dart，无平台通道
 *   · T0  已命中社区换源（含其自带的 xxx_ohos 平台实现包）
 *   · T-PLAT 平台实现包，triage 自己就写着"不参与鸿蒙化"
 *   · T-NA 不适用（sky_engine / flutter_localizations 等 SDK 内建包）
 * 实测 l1_ollama：T1=83 T0=7 T-PLAT=34 T-NA=4 全是噪声，
 * 纳入会把检索量从 10 个真实目标放大到 44 个、白跑 34 次网络请求。
 */
export const NEEDS_ADAPTATION_TYPES = ['T2', 'T3', 'undecided', 'T-UNDECIDED'];

// ─────────────────────────────────────────────────────────────
// 一、纯函数（全部可单测，不碰网络）
// ─────────────────────────────────────────────────────────────

/**
 * 从 triage.json 解析出「需要社区适配检索」的包名清单。
 *
 * ★ 包名字段是 `package`，不是 `name`。真实 triage.json 的每项形如
 *   { package: 'volume_controller', version: '3.4.4', type: 'T2', ... }
 *   曾误写成 `p.name` → 在真实工程（l1_ollama：5 个 T2 + 5 个 T3）上恒得空数组，
 *   整条流水线的 community 阶段以 rc=2 假失败。合成单测造的是 {name:...} 形状，
 *   所以永远不会暴露 —— 与 scan_project 的死代码遍历同类：单测形状 ≠ 真实产物形状。
 *   `name` 仅作兜底（兼容旧 triage 与手写清单）。S18/S19 锁定该行为。
 */
export function pluginsFromTriage(d) {
  const list = d?.packages ?? d?.results ?? [];
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => NEEDS_ADAPTATION_TYPES.includes(p?.type ?? p?.classification))
    .map((p) => p?.package ?? p?.name)
    .filter((s) => typeof s === 'string' && s.trim() !== '');
}

/**
 * 由主包名生成社区适配包的候选名。
 * 实测命名规律：<name>_ohos（pub.dev 主流）、<name>_harmonyos、flutter_<name>_ohos。
 * 去重、保序；主包名本身不作为候选（它走"主包是否已整合"那条判定）。
 */
export function candidateNames(pluginName) {
  const n = String(pluginName ?? '').trim().toLowerCase();
  if (!n) return [];
  const suffixes = ['_ohos', '_harmonyos', '_harmony', '_oh'];
  const out = [];
  for (const s of suffixes) out.push(`${n}${s}`);
  out.push(`flutter_${n}_ohos`);
  return [...new Set(out)].filter((x) => x !== n);
}

/**
 * atomgit 组织仓库名 → 主包名 的归一化匹配。
 * 实测：组织仓库普遍叫 fluttertpc_<插件名>，也有直接 <插件名>_ohos 的。
 * 返回匹配强度：exact（去掉 fluttertpc_ 前缀后等于主包名）> suffix > contains > none。
 * ★ 只按名字给"候选线索"，不代表已适配 —— 适配与否必须再核 pubspec（N1）。
 */
export function matchRepoToPlugin(repoPath, pluginName) {
  const repo = String(repoPath ?? '').toLowerCase();
  const n = String(pluginName ?? '').trim().toLowerCase();
  if (!repo || !n) return { score: 'none', reason: 'empty' };
  const stripped = repo.replace(/^fluttertpc_/, '');
  if (stripped === n || repo === n) return { score: 'exact', reason: 'name-equals-plugin' };
  const cand = candidateNames(n);
  if (cand.includes(stripped) || cand.includes(repo)) {
    return { score: 'suffix', reason: 'matches-ohos-candidate-name' };
  }
  // 主包名作为完整词出现在仓库名里（避免 geolocator 误配 geolocator_platform_interface 之外的噪音）
  if (stripped.includes(n) || repo.includes(n)) {
    return { score: 'contains', reason: 'plugin-name-substring' };
  }
  return { score: 'none', reason: 'no-name-match' };
}

/**
 * 从 pubspec 文本判定是否声明了鸿蒙原生实现。
 * ★ 沿用 triage 的 N1：必须落到 platforms.ohos.pluginClass（或 dartPluginClass），
 *   不许凭包名/描述判"已适配"。返回 { declared, pluginClass, dartPluginClass, evidence }。
 */
export function detectOhosPlatform(pubspecText) {
  const t = String(pubspecText ?? '');
  const lines = t.split(/\r?\n/);
  const indentOf = (line) => (line.match(/^\s*/)?.[0].length ?? 0);
  const isContent = (line) => line.trim() !== '' && !line.trim().startsWith('#');

  // 收集某个 YAML 键之后、缩进更深的子块。不能用固定 {0,6} 前瞻：
  // 2 空格风格的合法 pubspec 中 pluginClass 往往在 ohos: 下 2 格（总共 8 格）。
  const childBlock = (parentIndex) => {
    const base = indentOf(lines[parentIndex]);
    const out = [];
    for (let i = parentIndex + 1; i < lines.length; i += 1) {
      if (isContent(lines[i]) && indentOf(lines[i]) <= base) break;
      out.push(lines[i]);
    }
    return out;
  };

  let pluginClass = null;
  let dartPluginClass = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*ohos\s*:\s*(?:#.*)?$/.test(lines[i])) continue;
    // ohos: 必须位于某个 platforms: 子树内，避免把依赖名或其他同名键误当平台段。
    const ohosIndent = indentOf(lines[i]);
    const underPlatforms = lines.slice(0, i).some((line, j) => {
      if (!/^\s*platforms\s*:\s*(?:#.*)?$/.test(line)) return false;
      const pIndent = indentOf(lines[j]);
      if (ohosIndent <= pIndent) return false;
      return !lines.slice(j + 1, i).some((mid) => isContent(mid) && indentOf(mid) <= pIndent);
    });
    if (!underPlatforms) continue;
    const seg = childBlock(i).join('\n');
    const pc = seg.match(/pluginClass\s*:\s*['"]?([A-Za-z0-9_]+)/)?.[1] ?? null;
    const dpc = seg.match(/dartPluginClass\s*:\s*['"]?([A-Za-z0-9_]+)/)?.[1] ?? null;
    if (pc || dpc) {
      pluginClass = pc;
      dartPluginClass = dpc;
      break;
    }
  }
  const declared = Boolean(pluginClass || dartPluginClass);
  return {
    declared,
    pluginClass,
    dartPluginClass,
    evidence: declared
      ? `pubspec platforms.ohos.pluginClass=${pluginClass ?? '-'} dartPluginClass=${dartPluginClass ?? '-'}`
      : 'pubspec 未声明 platforms.ohos.pluginClass/dartPluginClass',
  };
}

/**
 * 构造 git 依赖声明（pub.dev git 依赖语法）。
 * 返回 { url, ref }：ref 优先用实测 commit SHA（可复现），拿不到才退 default_branch。
 * ★ 绝不返回 SSH 形式（附录 B.6 E2：SSH 会炸 flutter_tools 依赖解析）。
 */
export function buildGitDependency({ cloneUrl, commitSha, defaultBranch }) {
  let url = String(cloneUrl ?? '').trim();
  if (!url) return null;
  if (url.startsWith('git@')) {
    // git@host:org/repo.git → https://host/org/repo.git
    url = url.replace(/^git@([^:]+):/, 'https://$1/');
  }
  if (!/^https:\/\//.test(url)) return null; // 非 https 一律拒绝，不猜
  const ref = commitSha || defaultBranch || null;
  return { url, ref };
}

/**
 * 给候选排序：来源优先级（atomgit 优先组织 > pub.dev > atomgit 其它 > github）
 * × 核实状态（verified > unverified）× **可 git 换源** × 名字匹配强度。
 * 返回排好序的数组（不改原数组）。
 *
 * ★ 「可 git 换源」这一档来自实测 UX 问题：recommended 若指向 pub.dev hosted 包
 *   （无 git 地址），apply_community_override 会拒绝，用户得手动改选 —— 推荐与
 *   需求「通过 git 引入」脱节。现在同源同核实状态下，带 git 地址的排前面，
 *   保证 recommended 默认可直接换源；hosted 包仍保留在清单里供人工选择。
 */
export function rankCandidates(candidates) {
  const sourceRank = { 'atomgit-priority': 0, 'pub.dev': 1, 'atomgit': 2, 'github': 3 };
  const matchRank = { exact: 0, suffix: 1, contains: 2, none: 3 };
  const hasGit = (c) => Boolean(c.git?.url);
  return [...(candidates ?? [])].sort((a, b) => {
    const s = (sourceRank[a.source] ?? 9) - (sourceRank[b.source] ?? 9);
    if (s !== 0) return s;
    const v = (a.verified === b.verified) ? 0 : (a.verified ? -1 : 1);
    if (v !== 0) return v;
    const g = (hasGit(a) === hasGit(b)) ? 0 : (hasGit(a) ? -1 : 1);
    if (g !== 0) return g;
    return (matchRank[a.matchScore] ?? 9) - (matchRank[b.matchScore] ?? 9);
  });
}

/**
 * 汇总决策问题。只要有一个 verified 候选就必须问用户；
 * 全是 unverified 时也要问（但提示"未核实，需先验证"）；一个都没有则不建议换源。
 */
export function summarizeDecision(ranked) {
  const verified = ranked.filter((c) => c.verified);
  const unverified = ranked.filter((c) => !c.verified);
  if (verified.length > 0) {
    // ★ 首选必须可 git 换源（需求是「通过 git 引入」）：rankCandidates 已把带 git
    //   地址的排在同源同核实状态的前面，这里再显式取第一个有 git 的，双保险。
    const rec = verified.find((c) => c.git?.url) ?? verified[0];
    const hostedNote = rec.git?.url ? '' : '（注意：首选为 pub.dev hosted 包，无 git 地址，换源需改选仓库候选或用版本号引入）';
    return {
      hasAdaptation: true,
      mustAskUser: true,
      recommended: rec,
      question: `找到 ${verified.length} 个已核实的鸿蒙适配版（首选 ${rec.name} @ ${rec.source}）${hostedNote}。`
        + '是否直接使用社区已适配的插件（以 git 依赖换源）？选「否」则用本 skill 的编码适配逻辑。',
    };
  }
  if (unverified.length > 0) {
    return {
      hasAdaptation: false,
      mustAskUser: true,
      recommended: null,
      question: `找到 ${unverified.length} 个疑似适配候选，但都未能核实 platforms.ohos（网络受限或无 pubspec）。`
        + '是否仍要尝试社区版（需先人工核实）？选「否」则用本 skill 的编码适配逻辑。',
    };
  }
  return {
    hasAdaptation: false,
    mustAskUser: false,
    recommended: null,
    question: '三个源均未找到鸿蒙适配版，建议直接用本 skill 的编码适配逻辑（gen_bridge）。',
  };
}

// ─────────────────────────────────────────────────────────────
// 二、网络层（每源独立降级，留证据）
// ─────────────────────────────────────────────────────────────

/** 带超时与 UA 的 HTTP GET，返回 { ok, status, text, error }。绝不抛。 */
async function httpGet(url, { timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    clearTimeout(timer);
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, error: null };
  } catch (e) {
    return { ok: false, status: 0, text: '', error: e.name === 'AbortError' ? 'timeout' : e.message };
  }
}

async function httpGetJson(url, opts) {
  const r = await httpGet(url, opts);
  if (!r.ok) return { ...r, json: null };
  try { return { ...r, json: JSON.parse(r.text) }; }
  catch { return { ...r, ok: false, json: null, error: 'invalid-json' }; }
}

/** base64 → utf8（pub.dev/github/atomgit contents 都用 base64）。 */
function decodeB64(s) {
  try { return Buffer.from(String(s ?? ''), 'base64').toString('utf8'); }
  catch { return ''; }
}

/**
 * 源① pub.dev：主包是否已整合 ohos + 候选实现包是否存在且声明 ohos。
 * 返回 { source, degraded, candidates[], evidence[] }。
 */
export async function searchPubDev(pluginName, { fetchImpl = httpGetJson } = {}) {
  const evidence = [];
  const candidates = [];
  let degraded = false;
  const n = String(pluginName).trim().toLowerCase();

  // 主包最新版
  const mainUrl = `https://pub.dev/api/packages/${n}`;
  const main = await fetchImpl(mainUrl);
  evidence.push(`GET ${mainUrl} → status=${main.status}${main.error ? ' error=' + main.error : ''}`);
  if (main.ok && main.json?.latest?.pubspec) {
    const ps = main.json.latest.pubspec;
    const platforms = ps?.flutter?.plugin?.platforms ?? {};
    const ohos = platforms.ohos ?? null;
    if (ohos && (ohos.pluginClass || ohos.dartPluginClass)) {
      candidates.push({
        name: n, source: 'pub.dev', kind: 'integrated-main',
        version: main.json.latest.version ?? null,
        verified: true, matchScore: 'exact',
        pluginClass: ohos.pluginClass ?? null, dartPluginClass: ohos.dartPluginClass ?? null,
        git: null,
        evidence: `pub.dev ${n}@${main.json.latest.version} platforms.ohos.pluginClass=${ohos.pluginClass ?? '-'}`,
      });
    }
  } else if (!main.ok) {
    degraded = true;
  }

  // 候选实现包
  for (const cand of candidateNames(n)) {
    const url = `https://pub.dev/api/packages/${cand}`;
    const r = await fetchImpl(url);
    if (r.status === 404) { evidence.push(`GET ${url} → 404（不存在）`); continue; }
    evidence.push(`GET ${url} → status=${r.status}${r.error ? ' error=' + r.error : ''}`);
    if (!r.ok) { degraded = true; continue; }
    const ps = r.json?.latest?.pubspec ?? {};
    const ohos = ps?.flutter?.plugin?.platforms?.ohos ?? null;
    const declared = Boolean(ohos && (ohos.pluginClass || ohos.dartPluginClass));
    candidates.push({
      name: cand, source: 'pub.dev', kind: 'community-impl',
      version: r.json?.latest?.version ?? null,
      verified: declared, matchScore: 'suffix',
      pluginClass: ohos?.pluginClass ?? null, dartPluginClass: ohos?.dartPluginClass ?? null,
      git: null, // pub.dev 包用版本号引入，不需要 git
      pubVersion: r.json?.latest?.version ?? null,
      evidence: declared
        ? `pub.dev ${cand}@${r.json?.latest?.version} platforms.ohos.pluginClass=${ohos.pluginClass}`
        : `pub.dev ${cand} 存在但未声明 platforms.ohos（未核实为适配）`,
    });
  }
  return { source: 'pub.dev', degraded, candidates, evidence };
}

/**
 * 源② atomgit：列优先组织仓库 → 名字匹配 → 读 pubspec 核实 → git ls-remote 拿 SHA。
 * 搜索 API 需 token，故用「组织仓库列表 + 本地匹配」替代（实测免 token 可用）。
 */
export async function searchAtomgit(pluginName, {
  fetchImpl = httpGetJson, runImpl = run, maxPages = 5, orgs = PRIORITY_ORGS,
} = {}) {
  const evidence = [];
  const candidates = [];
  let degraded = false;
  const n = String(pluginName).trim().toLowerCase();

  for (const org of orgs) {
    let repos = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const url = `https://atomgit.com/api/v5/orgs/${org}/repos?type=public&page=${page}&per_page=100`;
      const r = await fetchImpl(url);
      evidence.push(`GET ${url} → status=${r.status}${r.error ? ' error=' + r.error : ''}`);
      if (!r.ok || !Array.isArray(r.json)) { degraded = true; break; }
      repos.push(...r.json);
      if (r.json.length < 100) break; // 最后一页
    }
    for (const repo of repos) {
      const m = matchRepoToPlugin(repo.path, n);
      if (m.score === 'none') continue;
      const branch = repo.default_branch || 'master';
      const cloneUrl = `https://atomgit.com/${org}/${repo.path}.git`;
      // 核实 pubspec（contents API 加 ?ref）
      const psUrl = `https://atomgit.com/api/v5/repos/${org}/${repo.path}/contents/pubspec.yaml?ref=${branch}`;
      const ps = await fetchImpl(psUrl);
      let verified = false; let pluginClass = null; let dartPluginClass = null;
      let psEvidence = `GET ${psUrl} → status=${ps.status}`;
      if (ps.ok && ps.json?.content) {
        const text = decodeB64(ps.json.content);
        const d = detectOhosPlatform(text);
        verified = d.declared; pluginClass = d.pluginClass; dartPluginClass = d.dartPluginClass;
        psEvidence += ` ${d.evidence}`;
      } else {
        psEvidence += '（读不到 pubspec，标 unverified）';
      }
      evidence.push(psEvidence);
      // git ls-remote 拿可复现 SHA（失败不阻塞，退分支）
      let commitSha = null;
      const lr = await runImpl('git', ['ls-remote', cloneUrl, 'HEAD'], {
        timeoutMs: GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' },
      });
      if (lr.ok && lr.stdout) {
        commitSha = lr.stdout.trim().split(/\s+/)[0] || null;
        evidence.push(`git ls-remote ${cloneUrl} HEAD → ${commitSha ?? '(空)'}`);
      } else {
        evidence.push(`git ls-remote ${cloneUrl} 失败（exit=${lr.code}），ref 退 ${branch}`);
      }
      const git = buildGitDependency({ cloneUrl, commitSha, defaultBranch: branch });
      candidates.push({
        name: repo.path, source: org === PRIORITY_ORGS[0] || org === PRIORITY_ORGS[1] ? 'atomgit-priority' : 'atomgit',
        kind: 'community-repo', org, repoFullName: `${org}/${repo.path}`,
        description: repo.description ?? null, defaultBranch: branch,
        verified, matchScore: m.score, pluginClass, dartPluginClass,
        git, commitSha,
        evidence: `atomgit ${org}/${repo.path}（${m.reason}）；${psEvidence}`,
      });
    }
  }
  return { source: 'atomgit', degraded, candidates, evidence };
}

/**
 * 源③ github：search repositories → 名字匹配 → contents API 读 pubspec 核实。
 * 未认证搜索有速率限制（10 次/分），失败标 degraded。
 */
export async function searchGithub(pluginName, { fetchImpl = httpGetJson, perPage = 10 } = {}) {
  const evidence = [];
  const candidates = [];
  let degraded = false;
  const n = String(pluginName).trim().toLowerCase();
  const q = encodeURIComponent(`${n} ohos`);
  const url = `https://api.github.com/search/repositories?q=${q}&per_page=${perPage}`;
  const r = await fetchImpl(url);
  evidence.push(`GET ${url} → status=${r.status}${r.error ? ' error=' + r.error : ''}`);
  if (!r.ok || !Array.isArray(r.json?.items)) {
    return { source: 'github', degraded: true, candidates, evidence };
  }
  for (const repo of r.json.items) {
    const m = matchRepoToPlugin(repo.name, n);
    if (m.score === 'none') continue;
    const branch = repo.default_branch || 'main';
    const psUrl = `https://api.github.com/repos/${repo.full_name}/contents/pubspec.yaml?ref=${branch}`;
    const ps = await fetchImpl(psUrl);
    let verified = false; let pluginClass = null; let dartPluginClass = null;
    let psEvidence = `GET ${psUrl} → status=${ps.status}`;
    if (ps.ok && ps.json?.content) {
      const d = detectOhosPlatform(decodeB64(ps.json.content));
      verified = d.declared; pluginClass = d.pluginClass; dartPluginClass = d.dartPluginClass;
      psEvidence += ` ${d.evidence}`;
    } else { psEvidence += '（读不到 pubspec，标 unverified）'; }
    evidence.push(psEvidence);
    const git = buildGitDependency({ cloneUrl: repo.clone_url, commitSha: null, defaultBranch: branch });
    candidates.push({
      name: repo.name, source: 'github', kind: 'community-repo',
      repoFullName: repo.full_name, description: repo.description ?? null,
      defaultBranch: branch, verified, matchScore: m.score, pluginClass, dartPluginClass,
      git, commitSha: null,
      evidence: `github ${repo.full_name}（${m.reason}）；${psEvidence}`,
    });
  }
  return { source: 'github', degraded, candidates, evidence };
}

// ─────────────────────────────────────────────────────────────
// 三、主流程
// ─────────────────────────────────────────────────────────────

async function mainFn() {
  const args = parseArgs();

  if (args['self-test'] === true) {
    const cases = runSearchSelfTest();
    const ok = cases.every((c) => c.pass);
    await emit({
      schema: 'flutter-ohos-expert/search-ohos-adaptation-selftest@1',
      ok, pass: cases.filter((c) => c.pass).length, total: cases.length,
      failures: cases.filter((c) => !c.pass), cases,
    }, { exitCode: ok ? 0 : 2 });
    return;
  }

  // 输入：--plugin <name> 或 --plugins a,b,c 或 --from-triage <triage.json>
  let plugins = [];
  let triageLoaded = false;   // 区分"没给输入"与"给了 triage 但无需检索"
  if (args.plugin) plugins = [String(args.plugin)];
  else if (args.plugins) plugins = String(args.plugins).split(',').map((s) => s.trim()).filter(Boolean);
  else if (args['from-triage']) {
    const text = await readText(args['from-triage']);
    try {
      const d = JSON.parse(text);
      triageLoaded = true;
      // 取需要适配的包（T2/T3 与未判定），T0 已换源的不重复搜。
      // 包名解析与字段名纪律集中在 pluginsFromTriage()（S18/S19 锁定）。
      plugins = pluginsFromTriage(d);
    } catch { plugins = []; }
  }
  if (plugins.length === 0 && !triageLoaded) {
    await emit({ schema: SCHEMA, ok: false, error: '需要 --plugin <name> / --plugins a,b / --from-triage <triage.json>' }, { exitCode: 2 });
    return;
  }
  // triage 已读入但无需检索（例如全部 T1/T0）不是错误，是"无事可做"：
  // 出 ok=true 的空结果，让流水线继续，而不是把阶段判红。
  if (plugins.length === 0) {
    const outDir0 = args.out ?? null;
    const empty = {
      schema: SCHEMA, ok: true, generatedAt: new Date().toISOString(),
      offline: args.offline === true, source: { kind: 'triage', path: args['from-triage'] },
      plugins: [], results: [],
      summary: { searched: 0, verified: 0, withGit: 0, candidates: 0 },
      note: 'triage 中没有处于 T2/T3/undecided 的包，无需社区适配检索',
      confirmationRequired: false,
    };
    if (outDir0) await writeJson(path.join(outDir0, 'community-adaptation-search.json'), empty);
    await emit(empty);
    return;
  }

  const offline = args.offline === true;
  const outDir = args.out ?? null;
  const results = [];
  for (const name of plugins) {
    const sources = [];
    if (offline) {
      sources.push({ source: 'pub.dev', degraded: true, candidates: [], evidence: ['--offline：跳过网络'] });
      sources.push({ source: 'atomgit', degraded: true, candidates: [], evidence: ['--offline：跳过网络'] });
      sources.push({ source: 'github', degraded: true, candidates: [], evidence: ['--offline：跳过网络'] });
    } else {
      sources.push(await searchPubDev(name));
      sources.push(await searchAtomgit(name));
      sources.push(await searchGithub(name));
    }
    const all = sources.flatMap((s) => s.candidates);
    const ranked = rankCandidates(all);
    const decision = summarizeDecision(ranked);
    results.push({
      plugin: name,
      sources: sources.map((s) => ({ source: s.source, degraded: s.degraded, count: s.candidates.length, evidence: s.evidence })),
      candidates: ranked,
      decision,
    });
  }

  const payload = {
    schema: SCHEMA,
    ok: true,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    offline,
    note: '本脚本只检索不修改。换源需用户确认后由 apply_community_override.mjs 执行；选否则走 gen_bridge 编码适配。',
    priorityOrgs: PRIORITY_ORGS,
    results,
  };
  if (outDir) await writeJson(path.join(outDir, 'community-adaptation-search.json'), payload);
  await emit(payload, { outPath: outDir ? path.join(outDir, 'community-adaptation-search.json') : null, exitCode: 0 });
}

// ─────────────────────────────────────────────────────────────
// 四、自检（纯函数 + 负向单测）
// ─────────────────────────────────────────────────────────────

export function runSearchSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  // S1 候选名生成：含主流后缀、去重、不含主包名本身
  {
    const c = candidateNames('connectivity_plus');
    push('S1', '候选名含 _ohos/_harmonyos 且不含主包名',
      c.includes('connectivity_plus_ohos') && c.includes('connectivity_plus_harmonyos')
      && !c.includes('connectivity_plus') && new Set(c).size === c.length,
      JSON.stringify(c));
  }
  // S2 空名 → 空候选（负向）
  push('S2', '空插件名不产生候选', candidateNames('').length === 0 && candidateNames(null).length === 0, '[]');

  // S3 atomgit 名字匹配：fluttertpc_ 前缀剥离后 exact
  {
    const m = matchRepoToPlugin('fluttertpc_geolocator', 'geolocator');
    push('S3', 'fluttertpc_<name> 判 exact', m.score === 'exact', JSON.stringify(m));
  }
  // S4 _ohos 后缀判 suffix
  {
    const m = matchRepoToPlugin('connectivity_plus_ohos', 'connectivity_plus');
    push('S4', '<name>_ohos 判 suffix', m.score === 'suffix', JSON.stringify(m));
  }
  // S5 无关仓库不误配（负向）
  {
    const m = matchRepoToPlugin('fluttertpc_bottom_sheet', 'geolocator');
    push('S5', '无关仓库判 none（不误配）', m.score === 'none', JSON.stringify(m));
  }

  // S6 detectOhosPlatform：有 pluginClass → declared
  {
    const ps = 'flutter:\n  plugin:\n    platforms:\n      ohos:\n        pluginClass: ConnectivityPlusOhosPlugin\n      android:\n        package: x\n';
    const d = detectOhosPlatform(ps);
    push('S6', 'platforms.ohos.pluginClass 存在判 declared',
      d.declared === true && d.pluginClass === 'ConnectivityPlusOhosPlugin', JSON.stringify(d));
  }
  // S7 ★ 负向：只有 android/ios、无 ohos → 不判 declared（N1：名字像不算）
  {
    const ps = 'name: connectivity_plus\nflutter:\n  plugin:\n    platforms:\n      android:\n        package: x\n      ios:\n        pluginClass: Y\n';
    const d = detectOhosPlatform(ps);
    push('S7', '无 ohos 块不判 declared（N1 负向）', d.declared === false, JSON.stringify(d));
  }
  // S8 dartPluginClass 型也算 declared
  {
    const ps = 'flutter:\n  plugin:\n    platforms:\n      ohos:\n        dartPluginClass: UrlLauncherOhos\n';
    const d = detectOhosPlatform(ps);
    push('S8', 'dartPluginClass 型判 declared', d.declared === true && d.dartPluginClass === 'UrlLauncherOhos', JSON.stringify(d));
  }

  // S21 ★ 2 空格缩进风格：pluginClass 在 ohos: 下更深两层，不能因固定 6 格前瞻截断。
  {
    const ps = 'flutter:\n  plugin:\n    platforms:\n      ohos:\n        pluginClass: TwoSpacePlugin\n      android:\n        package: x\n';
    const d = detectOhosPlatform(ps);
    push('S21', '2 空格缩进 pubspec 的 ohos.pluginClass 必须解析成功',
      d.declared === true && d.pluginClass === 'TwoSpacePlugin', JSON.stringify(d));
  }

  // S22 ★ 同级下一个平台必须终止 ohos 段，不能把 android 的字段串进 ohos。
  {
    const ps = 'flutter:\n  plugin:\n    platforms:\n      ohos:\n        flutterPlugin: true\n      android:\n        pluginClass: WrongAndroidPlugin\n';
    const d = detectOhosPlatform(ps);
    push('S22', 'ohos 段在下一个同级平台处终止，不误取 android.pluginClass（负向）',
      d.declared === false && d.pluginClass === null, JSON.stringify(d));
  }

  // S9 git 依赖：https + commit SHA 优先
  {
    const g = buildGitDependency({ cloneUrl: 'https://atomgit.com/oh-flutter/x.git', commitSha: 'abc123', defaultBranch: 'master' });
    push('S9', 'git 依赖用 https + commit SHA', g.url === 'https://atomgit.com/oh-flutter/x.git' && g.ref === 'abc123', JSON.stringify(g));
  }
  // S10 ★ 负向：SSH 形式转 https（不许返回 SSH）
  {
    const g = buildGitDependency({ cloneUrl: 'git@atomgit.com:oh-flutter/x.git', commitSha: null, defaultBranch: 'main' });
    push('S10', 'SSH 克隆地址转 https、ref 退分支', g.url === 'https://atomgit.com/oh-flutter/x.git' && g.ref === 'main', JSON.stringify(g));
  }
  // S11 ★ 负向：非 https 非 ssh 一律拒绝
  push('S11', '空/非法克隆地址返回 null', buildGitDependency({ cloneUrl: '' }) === null && buildGitDependency({ cloneUrl: 'ftp://x/y' }) === null, 'null');

  // S12 排序：atomgit 优先组织 > pub.dev > github；verified 优先
  {
    const ranked = rankCandidates([
      { name: 'g', source: 'github', verified: true, matchScore: 'exact' },
      { name: 'p', source: 'pub.dev', verified: true, matchScore: 'suffix' },
      { name: 'a', source: 'atomgit-priority', verified: false, matchScore: 'exact' },
      { name: 'a2', source: 'atomgit-priority', verified: true, matchScore: 'exact' },
    ]);
    push('S12', '排序：优先组织 verified 居首', ranked[0].name === 'a2' && ranked[1].name === 'a', JSON.stringify(ranked.map((x) => x.name)));
  }

  // S13 决策：有 verified → mustAskUser + recommended
  {
    const d = summarizeDecision([{ name: 'x', source: 'pub.dev', verified: true }]);
    push('S13', '有核实候选必须问用户', d.mustAskUser === true && d.hasAdaptation === true && d.recommended.name === 'x', JSON.stringify(d));
  }
  // S14 ★ 负向：无候选 → 不建议换源、不问
  {
    const d = summarizeDecision([]);
    push('S14', '无候选不建议换源（负向）', d.mustAskUser === false && d.hasAdaptation === false, JSON.stringify(d));
  }
  // S15 全 unverified → 仍问但 hasAdaptation=false
  {
    const d = summarizeDecision([{ name: 'x', source: 'github', verified: false }]);
    push('S15', '全未核实仍问但不宣称已适配', d.mustAskUser === true && d.hasAdaptation === false, JSON.stringify(d));
  }
  // S16 ★ 同源同核实状态下，可 git 换源的候选优先（recommended 必须可直接换源）
  {
    const ranked = rankCandidates([
      { name: 'hosted', source: 'pub.dev', verified: true, matchScore: 'suffix', git: null },
      { name: 'repo', source: 'pub.dev', verified: true, matchScore: 'suffix', git: { url: 'https://x.git', ref: 'main' } },
    ]);
    const d = summarizeDecision(ranked);
    push('S16', '可 git 换源候选优先且 recommended 带 git 地址', ranked[0].name === 'repo' && d.recommended.name === 'repo' && Boolean(d.recommended.git?.url), JSON.stringify(ranked.map((x) => x.name)));
  }
  // S17 ★ 负向：全 hosted（无 git）时仍推荐但问题里显式提示无 git 地址
  {
    const d = summarizeDecision([{ name: 'hosted', source: 'pub.dev', verified: true, git: null }]);
    push('S17', '全 hosted 时推荐不假称可 git 换源（负向）', d.recommended.name === 'hosted' && /无 git 地址/.test(d.question), d.question.slice(0, 80));
  }

  // S18 ★ 回归：--from-triage 必须按真实 triage.json 的 `package` 字段取包名。
  //     造的是**真实产物形状**（有 package 无 name，含 T1/T0 干扰项），
  //     不是当年害死人的 {name:...} 合成形状。变异回 `p.name` 必红。
  {
    const realShape = {
      schema: 'flutter-ohos-expert/triage@1',
      packages: [
        { package: 'volume_controller', version: '3.4.4', type: 'T2' },
        { package: 'device_info_plus', version: '11.0.0', type: 'T2' },
        { package: 'flutter_tts', version: '4.0.2', type: 'T3' },
        { package: 'path_provider', version: '2.1.5', type: 'T1' },   // 纯 Dart，不该搜
        { package: 'shared_preferences', version: '2.3.0', type: 'T0' }, // 已换源，不该搜
      ],
    };
    const got = pluginsFromTriage(realShape);
    push('S18', '从真实 triage 形状（package 字段）取 T2/T3 包名',
      JSON.stringify(got) === JSON.stringify(['volume_controller', 'device_info_plus', 'flutter_tts']),
      JSON.stringify(got));
  }
  // S19 ★ 负向：全 T1/T0、空数组、空对象、null 都不得抛错且返回空
  {
    const cases = [
      { packages: [{ package: 'a', type: 'T1' }] },
      { packages: [] },
      {},
      null,
      { packages: 'not-an-array' },
    ];
    const bad = cases.filter((c) => {
      try { return pluginsFromTriage(c).length !== 0; } catch { return true; }
    });
    push('S19', '无待适配包时返回空且不抛错（负向）', bad.length === 0, `${bad.length} 例异常`);
  }
  // S20 ★ 负向：T-PLAT（平台实现包，triage 明写"不参与鸿蒙化"）不得纳入检索。
  //     实测 l1_ollama 有 34 个 T-PLAT，误收会让检索量从 10 放大到 44，
  //     白跑 34 次三源网络请求。变异成 `includes('T-PLAT')` 必红。
  {
    const got = pluginsFromTriage({
      packages: [
        { package: 'permission_handler_windows', type: 'T-PLAT' },
        { package: 'file_selector_macos', type: 'T-PLAT' },
        { package: 'volume_controller', type: 'T2' },
      ],
    });
    push('S20', 'T-PLAT 平台实现包不纳入检索（负向）',
      JSON.stringify(got) === JSON.stringify(['volume_controller']), JSON.stringify(got));
  }

  return cases;
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) {
  main('search-ohos-adaptation', mainFn);
}
