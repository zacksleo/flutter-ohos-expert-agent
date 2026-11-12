#!/usr/bin/env node
/**
 * 阶段 3 前置 · 社区适配换源应用（仅在用户明确确认后执行）
 *
 * 职责边界（★ 与 search_ohos_adaptation.mjs 成对，一搜一用）：
 *   search 脚本只检索不修改；本脚本只执行「用户已确认」的换源，不做检索。
 *   决策协议（写进 SKILL.md 阶段 3 前置）：
 *     检索 → 问用户「是否直接使用社区已适配的插件」
 *       ├─ 是 → 本脚本以 **git 依赖** 换源（dependency_overrides）
 *       └─ 否 → 回到 gen_bridge 的编码适配逻辑（本脚本以 --decline 记录决定）
 *
 * 硬约束（每条都有实测依据，见 references/dependency-strategies.md）：
 *   1. **无确认不落盘**：必须 --confirmed yes，或 --decision-file 指向用户确认记录；
 *      否则只输出 would-apply 计划。防止"脚本顺手把依赖换了、没人知道换成了什么"。
 *   2. **只改 pubspec.yaml 的 dependency_overrides**，不碰业务 Dart、不碰 android/ios。
 *   3. **git 地址必须 HTTPS**（SSH 会炸 flutter_tools 依赖解析，附录 B.6 E2）；
 *      ref 优先用检索时实测的 commit SHA（可复现），拿不到才退分支并显式告警。
 *   4. **未核实候选拒绝换源**（N1 沿用：名字像适配 ≠ 适配，必须 platforms.ohos 已核实）。
 *   5. **幂等**：同 (url, ref) 重复跑不产生重复键/漂移；内容不同才更新。
 *   6. **可回滚**：落盘前备份原 pubspec 到 .flutter-ohos/backups/，并写 apply 记录
 *      （含候选证据、SHA、备份路径），provenance 记账供 eval_report 区分人工/脚本改动。
 *   7. **换源 ≠ 生效**：联合插件只加 override 可能不注册（SKILL.md 阶段 2 三形态），
 *      输出必须带「pub get + pub deps 复核」与「主包 platforms 补 default_package」提示。
 */

import path from 'node:path';
import {
  emit, main, parseArgs, readJson, readText, recordProvenance, run, sha1, writeJson,
} from './shared/utils.mjs';
import { buildGitDependency } from './search_ohos_adaptation.mjs';
import { writeFile, mkdir } from 'node:fs/promises';

const SCHEMA = 'flutter-ohos-expert/apply-community-override@1';
const GIT_TIMEOUT_MS = 25_000;

// ─────────────────────────────────────────────────────────────
// 一、纯函数（全部可单测，不碰文件系统）
// ─────────────────────────────────────────────────────────────

/**
 * 渲染一条 git 依赖的 YAML 块（dependency_overrides 的子项）。
 * 固定 2/4/6 空格缩进，url/ref 单引号包裹（URL 含 ':'，裸写有歧义风险）。
 * ref 为 null 时不输出 ref 行（pub 会取默认分支 —— 调用方必须先告警）。
 */
export function renderGitOverride(name, { url, ref }) {
  const lines = [`  ${name}:`, '    git:', `      url: '${url}'`];
  if (ref) lines.push(`      ref: '${ref}'`);
  return lines;
}

/**
 * 定位顶层 `dependency_overrides:` 段。
 * ★ 只认行首无缩进的键 —— 嵌套在别的段里的同名键不算（否则会把
 *   dev_dependencies 下的内容当顶层段改坏）。
 * 返回 { start, end, childIndent }；end 是段后第一个顶层键的行号（或文件尾）。
 */
export function findOverridesSection(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const indentOf = (s) => s.match(/^\s*/)[0].length;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^dependency_overrides\s*:/.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return { start: -1, end: -1, childIndent: 2, lines };
  let end = lines.length;
  let childIndent = 2;
  let sawChild = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue; // 空行/注释不终结段
    const ind = indentOf(line);
    if (ind === 0) { end = i; break; }
    if (!sawChild) { childIndent = ind; sawChild = true; }
  }
  return { start, end, childIndent, lines };
}

/**
 * 从段内提取指定包的现有 git 依赖（用于幂等比较）。
 * 返回 { found, url, ref, blockStart, blockEnd }；非 git 形态 found=true 但 url=null。
 */
export function readExistingOverride(text, name) {
  const { start, end, childIndent, lines } = findOverridesSection(text);
  if (start < 0) return { found: false, url: null, ref: null, blockStart: -1, blockEnd: -1 };
  const keyRe = new RegExp(`^\\s{${childIndent}}${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`);
  let blockStart = -1;
  for (let i = start + 1; i < end; i += 1) {
    if (keyRe.test(lines[i])) { blockStart = i; break; }
  }
  if (blockStart < 0) return { found: false, url: null, ref: null, blockStart: -1, blockEnd: -1 };
  let blockEnd = end;
  for (let i = blockStart + 1; i < end; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    if (line.match(/^\s*/)[0].length <= childIndent) { blockEnd = i; break; }
  }
  const block = lines.slice(blockStart, blockEnd).join('\n');
  const url = block.match(/url\s*:\s*['"]?([^'"\n#]+)/)?.[1]?.trim() ?? null;
  const ref = block.match(/ref\s*:\s*['"]?([^'"\n#]+)/)?.[1]?.trim() ?? null;
  return { found: true, url, ref, blockStart, blockEnd };
}

/**
 * 把一条 git override 写进 pubspec 文本（纯函数，不落盘）。
 * 返回 { text, action: 'inserted'|'updated'|'unchanged', before, after }。
 *
 * ★ 幂等设计（沿用 gen_bridge.patchPubspec 的事故教训）：
 *   已存在同 (url, ref) → unchanged，一个字符都不动；
 *   已存在但内容不同 → 原地整块替换（不追加，杜绝重复键）；
 *   段不存在 → 在文件末尾新建顶层段。
 */
export function applyOverrideToPubspec(text, name, { url, ref }) {
  const src = String(text ?? '');
  const existing = readExistingOverride(src, name);
  const rendered = renderGitOverride(name, { url, ref });
  if (existing.found) {
    if (existing.url === url && (existing.ref ?? null) === (ref ?? null)) {
      return { text: src, action: 'unchanged', before: existing, after: { url, ref } };
    }
    const { lines } = findOverridesSection(src);
    const next = [...lines.slice(0, existing.blockStart), ...rendered, ...lines.slice(existing.blockEnd)];
    return { text: next.join('\n'), action: 'updated', before: existing, after: { url, ref } };
  }
  const { start, end, lines } = findOverridesSection(src);
  if (start < 0) {
    // 新建顶层段：与上一段留一个空行（文件尾无换行则先补）
    const sep = src.length === 0 || src.endsWith('\n') ? '' : '\n';
    const head = src.length === 0 ? '' : '\n';
    const next = `${src}${sep}${head}dependency_overrides:\n${rendered.join('\n')}\n`;
    return { text: next, action: 'inserted', before: null, after: { url, ref } };
  }
  // 追加到现有段内最后一个非空行之后：从段尾往回跳过空行（含文件尾 '\n'
  // split 出的空串元素），停在最后一个非空行之后。
  // 段尾的注释行视为段内容、不被跳过，新块追加在注释之后（A19 锁定该顺序）。
  let insertAt = end;
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
  const next = [...lines.slice(0, insertAt), ...rendered, ...lines.slice(insertAt)];
  return { text: next.join('\n'), action: 'inserted', before: null, after: { url, ref } };
}

/**
 * 选择候选：--candidate 指定名字（精确匹配），否则取 decision.recommended。
 * 返回 { candidate, error }。未核实（verified=false）一律拒绝 —— N1。
 */
export function pickCandidate(result, candidateName) {
  const candidates = result?.candidates ?? [];
  let c = null;
  if (candidateName) {
    c = candidates.find((x) => x.name === candidateName) ?? null;
    if (!c) return { candidate: null, error: `检索结果里没有候选 "${candidateName}"（可选：${candidates.map((x) => x.name).join(', ') || '无'}）` };
  } else {
    c = result?.decision?.recommended ?? candidates.find((x) => x.verified) ?? null;
    if (!c) return { candidate: null, error: '无已核实候选可选（decision.recommended 为空）' };
  }
  if (!c.verified) {
    return { candidate: null, error: `候选 ${c.name} 未核实 platforms.ohos（verified=false），拒绝换源。先人工核实或选已核实候选（N1）。` };
  }
  return { candidate: c, error: null };
}

/**
 * 由候选构造 git 依赖。pub.dev hosted 包没有 git 地址 —— 按需求「通过 git 引入」，
 * 此类候选拒绝并提示改用 hosted 版本依赖或提供 git 仓库候选。
 */
export function gitDepFromCandidate(c) {
  if (!c?.git?.url) {
    return { git: null, error: `候选 ${c?.name} 无 git 地址（pub.dev hosted 包请用版本号引入，或改选 atomgit/github 仓库候选）` };
  }
  const git = buildGitDependency({ cloneUrl: c.git.url, commitSha: c.commitSha ?? c.git.ref, defaultBranch: c.defaultBranch ?? c.git.ref });
  if (!git) return { git: null, error: `候选 ${c.name} 的克隆地址非法（必须 HTTPS）：${c.git.url}` };
  return { git, error: null };
}

/**
 * 确认闸门：--confirmed yes 或 decision-file 记录为 yes 才放行。
 * decision-file 结构：{ plugin, choice: 'yes'|'no', candidate?, confirmedAt?, note? }
 */
export function judgeConfirmation({ confirmedFlag, decision, pluginName }) {
  if (confirmedFlag === 'yes') return { ok: true, via: '--confirmed yes' };
  if (decision && decision.plugin === pluginName && decision.choice === 'yes') {
    return { ok: true, via: `decision-file（choice=yes, confirmedAt=${decision.confirmedAt ?? '未记录'}）` };
  }
  return { ok: false, via: null };
}

// ─────────────────────────────────────────────────────────────
// 二、主流程
// ─────────────────────────────────────────────────────────────

async function mainFn() {
  const args = parseArgs();

  if (args['self-test'] === true) {
    const cases = runApplySelfTest();
    const ok = cases.every((c) => c.pass);
    await emit({
      schema: 'flutter-ohos-expert/apply-community-override-selftest@1',
      ok, pass: cases.filter((c) => c.pass).length, total: cases.length,
      fail: cases.filter((c) => !c.pass).length,
      failures: cases.filter((c) => !c.pass), cases,
    }, { exitCode: ok ? 0 : 2 });
    return;
  }

  const projectDir = args.project ?? '.';
  const searchPath = args.search ?? path.join(projectDir, '.flutter-ohos', 'community-adaptation-search.json');
  const pluginName = args.plugin ? String(args.plugin).trim().toLowerCase() : null;
  const outDir = args.out ?? path.join(projectDir, '.flutter-ohos');

  const search = await readJson(searchPath);
  if (!search.value) {
    await emit({ schema: SCHEMA, ok: false, error: `读不到检索结果 ${searchPath}（${search.error}）。先跑 search_ohos_adaptation.mjs --out。` }, { exitCode: 2 });
    return;
  }
  const results = search.value.results ?? [];
  const result = pluginName
    ? results.find((r) => String(r.plugin).toLowerCase() === pluginName)
    : results[0];
  if (!result) {
    await emit({ schema: SCHEMA, ok: false, error: `检索结果里没有插件 "${pluginName ?? '(第一个)'}"（共 ${results.length} 条）` }, { exitCode: 2 });
    return;
  }
  const name = String(result.plugin).toLowerCase();

  // ── 用户选「否」：记录决定，指回编码适配，不改任何文件 ──
  if (args.decline === true) {
    const record = {
      schema: SCHEMA, ok: true, plugin: name, decision: 'decline',
      confirmedAt: new Date().toISOString(),
      nextAction: '走本 skill 的编码适配逻辑：gen_bridge.mjs（阶段 3）',
      note: '用户明确不使用社区适配版。未修改任何工程文件。',
    };
    await writeJson(path.join(outDir, `community-decision-${name}.json`), record);
    await emit(record, { outPath: path.join(outDir, `community-decision-${name}.json`), exitCode: 0 });
    return;
  }

  // ── 选候选 + 构造 git 依赖 ──
  const picked = pickCandidate(result, args.candidate ? String(args.candidate) : null);
  if (picked.error) {
    await emit({ schema: SCHEMA, ok: false, plugin: name, error: picked.error }, { exitCode: 2 });
    return;
  }
  const candidate = picked.candidate;
  const dep = gitDepFromCandidate(candidate);
  if (dep.error) {
    await emit({ schema: SCHEMA, ok: false, plugin: name, error: dep.error }, { exitCode: 2 });
    return;
  }
  const git = dep.git;
  const warnings = [];
  if (!/^[0-9a-f]{40}$/i.test(git.ref ?? '')) {
    warnings.push(`ref=${git.ref} 不是 40 位 commit SHA（分支引用不可复现，上游一动就漂移）。建议重跑 search 拿 ls-remote SHA，或人工锁定 commit。`);
  }

  // ── 确认闸门 ──
  let decision = null;
  if (args['decision-file']) {
    const d = await readJson(args['decision-file']);
    decision = d.value;
    if (!decision) warnings.push(`decision-file 读取失败（${d.error}），按未确认处理`);
  }
  const conf = judgeConfirmation({ confirmedFlag: args.confirmed, decision, pluginName: name });

  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  const pubspecText = await readText(pubspecPath);
  if (pubspecText == null) {
    await emit({ schema: SCHEMA, ok: false, plugin: name, error: `工程 pubspec 不存在：${pubspecPath}` }, { exitCode: 2 });
    return;
  }

  const plan = applyOverrideToPubspec(pubspecText, name, git);
  const base = {
    schema: SCHEMA, plugin: name,
    candidate: {
      name: candidate.name, source: candidate.source, verified: candidate.verified,
      pluginClass: candidate.pluginClass ?? null, evidence: candidate.evidence ?? null,
      git,
    },
    action: plan.action,
    overrideEntry: renderGitOverride(name, git).join('\n'),
    warnings,
    // 换源 ≠ 生效：两条必做的复核（SKILL.md 阶段 2 三形态 + dependency-strategies §三）
    followUp: [
      'flutter pub get 后跑 flutter pub deps --style=compact，确认该包实际解析源是 git 而不是 hosted（override 不生效时 pub 会静默用原包）',
      '若主包是未整合式联合插件：仅 override 不够，还需在主包 pubspec 的 platforms 补 ohos: default_package（见 dependency-strategies.md §一）',
      '真机逐 API 验证 —— 社区适配包同样可能缺方法/语义错位（P-30 通道名对齐 ≠ 方法契约对齐）',
    ],
  };

  // ── 未确认：只出计划，不落盘 ──
  if (!conf.ok) {
    await emit({
      ...base, ok: true, applied: false,
      confirmationRequired: true,
      question: result.decision?.question
        ?? `是否直接使用社区已适配的插件 ${candidate.name}（git 换源）？选「否」则用本 skill 的编码适配逻辑。`,
      note: '未获用户确认，未修改任何文件。确认后加 --confirmed yes（或 --decision-file）重跑；选「否」用 --decline 记录。',
    }, { exitCode: 0 });
    return;
  }

  // ── 已确认：备份 → 落盘 → 记账 ──
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(outDir, 'backups');
  await mkdir(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `pubspec.yaml.${name}.${stamp}.bak`);
  let backup = null;
  if (plan.action !== 'unchanged') {
    await writeFile(backupPath, pubspecText, 'utf8');
    backup = backupPath;
    await writeFile(pubspecPath, plan.text, 'utf8');
  }

  // 可选：git ls-remote 复核地址可达（失败不阻塞，只记证据）
  // ★ 失败时必须留下 stderr 摘要：只有 exit=null 无法区分「仓库不存在」「DNS 失败」
  //   「代理 502」三种情况（实测代理拦截时 exit 就是 null），排查会抓瞎。
  let reachability = null;
  if (args['verify-remote'] === true) {
    const lr = await run('git', ['ls-remote', git.url, 'HEAD'], { timeoutMs: GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' } });
    const stderrTail = String(lr.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
    reachability = {
      ok: lr.ok,
      head: lr.ok ? lr.stdout.trim().split(/\s+/)[0] : null,
      exit: lr.code ?? null,
      stderr: lr.ok ? null : stderrTail || null,
    };
    if (!lr.ok) {
      warnings.push(`git ls-remote ${git.url} 失败（exit=${lr.code ?? 'null'}${stderrTail ? `；${stderrTail}` : ''}）—— 地址不可达或需认证，pub get 大概率失败`);
    }
  }

  const record = {
    ...base, ok: true, applied: plan.action !== 'unchanged',
    confirmedVia: conf.via, confirmedAt: new Date().toISOString(),
    backup, pubspecPath,
    pubspecSha1Before: sha1(pubspecText), pubspecSha1After: sha1(plan.text),
    reachability,
    rollback: backup ? `cp '${backup}' '${pubspecPath}' && flutter pub get` : '无需回滚（内容未变）',
    provenance: 'provenance.json',
  };
  const recordPath = path.join(outDir, `community-override-${name}.json`);
  await writeJson(recordPath, record);
  await recordProvenance(outDir, 'community-override', plan.action !== 'unchanged' ? [pubspecPath] : []);
  await emit(record, { outPath: recordPath, exitCode: 0 });
}

// ─────────────────────────────────────────────────────────────
// 三、自检（纯函数 + 负向单测）
// ─────────────────────────────────────────────────────────────

export function runApplySelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  const SAMPLE = [
    'name: demo_app',
    'environment:',
    "  sdk: '>=3.0.0 <4.0.0'",
    'dependencies:',
    '  flutter:',
    '    sdk: flutter',
    '  connectivity_plus: ^6.0.0',
    '',
  ].join('\n');

  // A1 无 overrides 段 → 新建顶层段，git 块缩进正确
  {
    const r = applyOverrideToPubspec(SAMPLE, 'connectivity_plus', { url: 'https://atomgit.com/oh-flutter/fluttertpc_connectivity_plus.git', ref: 'a'.repeat(40) });
    push('A1', '无段时新建 dependency_overrides 且含 url/ref',
      r.action === 'inserted' && /^dependency_overrides:/m.test(r.text)
      && r.text.includes("  connectivity_plus:\n    git:\n      url: 'https://atomgit.com/oh-flutter/fluttertpc_connectivity_plus.git'")
      && r.text.includes(`      ref: '${'a'.repeat(40)}'`),
      r.text.split('\n').slice(-6).join(' | '));
  }
  // A2 ★ 幂等：同 (url, ref) 重跑 → unchanged，文本逐字不变
  {
    const once = applyOverrideToPubspec(SAMPLE, 'connectivity_plus', { url: 'https://x.git', ref: 'b'.repeat(40) });
    const twice = applyOverrideToPubspec(once.text, 'connectivity_plus', { url: 'https://x.git', ref: 'b'.repeat(40) });
    push('A2', '幂等：同 url+ref 重跑文本逐字不变', twice.action === 'unchanged' && twice.text === once.text, twice.action);
  }
  // A3 ★ 幂等负向：ref 变了 → 原地更新，overrides 段内不产生第二个同名键。
  // ★ 只数 overrides 段内的键：dependencies 里那条 `  connectivity_plus: ^6.0.0`
  //   缩进相同，全文数会把正常依赖项也算进去（第一版因此误报 keys=2）。
  {
    const once = applyOverrideToPubspec(SAMPLE, 'connectivity_plus', { url: 'https://x.git', ref: 'b'.repeat(40) });
    const upd = applyOverrideToPubspec(once.text, 'connectivity_plus', { url: 'https://x.git', ref: 'c'.repeat(40) });
    const sec = findOverridesSection(upd.text);
    const seg = upd.text.split(/\r?\n/).slice(sec.start, sec.end).join('\n');
    const keyCount = (seg.match(/^  connectivity_plus:/gm) ?? []).length;
    push('A3', 'ref 变化原地更新且 overrides 段内只有一个同名键', upd.action === 'updated' && keyCount === 1 && upd.text.includes('c'.repeat(40)) && !upd.text.includes('b'.repeat(40)), `action=${upd.action} keys=${keyCount}`);
  }
  // A4 已有其它包的 overrides → 追加不破坏既有内容
  {
    const withOther = `${SAMPLE}dependency_overrides:\n  some_pkg:\n    path: ../some_pkg\n`;
    const r = applyOverrideToPubspec(withOther, 'connectivity_plus', { url: 'https://x.git', ref: 'main' });
    push('A4', '已有段追加新包且保留旧条目', r.action === 'inserted' && r.text.includes('  some_pkg:\n    path: ../some_pkg') && r.text.includes('  connectivity_plus:'), r.action);
  }
  // A5 ★ 负向：嵌套同名键不算顶层段（不能把 dev_dependencies 里的当顶层）
  {
    const nested = 'name: x\ndev_dependencies:\n  dependency_overrides:\n    foo: 1\n';
    const sec = findOverridesSection(nested);
    push('A5', '嵌套 dependency_overrides 不认作顶层段（负向）', sec.start === -1, `start=${sec.start}`);
  }
  // A6 段边界：后面的顶层键不被吞进 overrides
  {
    const t = 'dependency_overrides:\n  a:\n    git:\n      url: https://a.git\nflutter:\n  uses-material-design: true\n';
    const r = applyOverrideToPubspec(t, 'b', { url: 'https://b.git', ref: null });
    push('A6', '追加不越界到后续顶层段', r.text.includes('flutter:\n  uses-material-design: true') && r.text.indexOf('  b:') < r.text.indexOf('flutter:'), r.action);
  }
  // A7 ref=null 不输出 ref 行
  {
    const lines = renderGitOverride('p', { url: 'https://x.git', ref: null });
    push('A7', 'ref 为空不渲染 ref 行', lines.length === 3 && !lines.some((l) => l.includes('ref:')), lines.join(' | '));
  }

  // A8 pickCandidate：默认取 recommended
  {
    const res = { candidates: [{ name: 'x', verified: true }], decision: { recommended: { name: 'x', verified: true } } };
    const p = pickCandidate(res, null);
    push('A8', '默认选 decision.recommended', p.candidate?.name === 'x' && !p.error, JSON.stringify(p.candidate?.name));
  }
  // A9 ★ 负向：未核实候选拒绝（N1）
  {
    const res = { candidates: [{ name: 'x', verified: false }], decision: { recommended: null } };
    const p = pickCandidate(res, 'x');
    push('A9', '未核实候选拒绝换源（N1 负向）', p.candidate === null && /未核实/.test(p.error ?? ''), p.error);
  }
  // A10 ★ 负向：不存在的候选名报错并列出可选项
  {
    const res = { candidates: [{ name: 'x', verified: true }], decision: { recommended: null } };
    const p = pickCandidate(res, 'nope');
    push('A10', '候选名不存在时报错（负向）', p.candidate === null && /没有候选/.test(p.error ?? ''), p.error);
  }

  // A11 gitDepFromCandidate：正常构造 https + SHA
  {
    const c = { name: 'x', git: { url: 'https://atomgit.com/o/r.git', ref: 'main' }, commitSha: 'd'.repeat(40), defaultBranch: 'main' };
    const d = gitDepFromCandidate(c);
    push('A11', '候选 git 依赖用 https + commit SHA', d.git?.url === 'https://atomgit.com/o/r.git' && d.git?.ref === 'd'.repeat(40), JSON.stringify(d.git));
  }
  // A12 ★ 负向：pub.dev hosted 候选（无 git）拒绝
  {
    const d = gitDepFromCandidate({ name: 'x_ohos', git: null, pubVersion: '0.0.3' });
    push('A12', 'hosted 候选无 git 地址时拒绝（负向）', d.git === null && /无 git 地址/.test(d.error ?? ''), d.error);
  }

  // A13 确认闸门：--confirmed yes 放行
  push('A13', '--confirmed yes 放行', judgeConfirmation({ confirmedFlag: 'yes', decision: null, pluginName: 'p' }).ok === true, 'yes');
  // A14 ★ 负向：无确认不通过
  push('A14', '无确认不放行（负向）', judgeConfirmation({ confirmedFlag: undefined, decision: null, pluginName: 'p' }).ok === false, 'no');
  // A15 decision-file choice=yes 且插件名匹配才放行
  {
    const ok = judgeConfirmation({ confirmedFlag: undefined, decision: { plugin: 'p', choice: 'yes' }, pluginName: 'p' });
    const wrongPlugin = judgeConfirmation({ confirmedFlag: undefined, decision: { plugin: 'other', choice: 'yes' }, pluginName: 'p' });
    const declined = judgeConfirmation({ confirmedFlag: undefined, decision: { plugin: 'p', choice: 'no' }, pluginName: 'p' });
    push('A15', 'decision-file 须插件名匹配且 choice=yes（含两条负向）', ok.ok === true && wrongPlugin.ok === false && declined.ok === false, `${ok.ok}/${wrongPlugin.ok}/${declined.ok}`);
  }
  // A16 ★ 负向：confirmed=no 不放行（防止把"否"当确认）
  push('A16', '--confirmed no 不放行（负向）', judgeConfirmation({ confirmedFlag: 'no', decision: null, pluginName: 'p' }).ok === false, 'no');

  // A17 readExistingOverride：能读出已有 url/ref（幂等比较的基础）
  {
    const t = 'dependency_overrides:\n  p:\n    git:\n      url: https://x.git\n      ref: main\n';
    const e = readExistingOverride(t, 'p');
    push('A17', '读出已有 override 的 url/ref', e.found === true && e.url === 'https://x.git' && e.ref === 'main', JSON.stringify({ url: e.url, ref: e.ref }));
  }
  // A18 ★ 负向：非 git 形态（path/version）不误读成 git
  {
    const t = 'dependency_overrides:\n  p:\n    path: ../p\n';
    const e = readExistingOverride(t, 'p');
    const r = applyOverrideToPubspec(t, 'p', { url: 'https://x.git', ref: 'main' });
    push('A18', 'path 形态识别为已存在但无 url，换 git 时整块替换', e.found === true && e.url === null && r.action === 'updated' && !r.text.includes('path: ../p'), `action=${r.action}`);
  }
  // A20 ★ 可达性诊断必须带 stderr（实测逼出来的）：代理拦截时 exit=null/128 且
  //   stderr 有 "CONNECT tunnel failed, response 502"，只记 exit 无法区分
  //   「仓库不存在」「DNS 失败」「代理拦截」三种情况，排查会抓瞎。
  //   这里断言的是"失败信息必须包含可复核的原始文本"这一性质。
  {
    const lr = { ok: false, code: 128, stderr: "fatal: unable to access 'https://x.git/': CONNECT tunnel failed, response 502\n" };
    const stderrTail = String(lr.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
    const rec = { ok: lr.ok, head: null, exit: lr.code ?? null, stderr: lr.ok ? null : stderrTail || null };
    const okCase = { ok: true, code: 0, stdout: 'abc123\tHEAD\n', stderr: '' };
    const okRec = { ok: true, head: okCase.stdout.trim().split(/\s+/)[0], exit: okCase.code ?? null, stderr: null };
    push('A20', '可达性失败记录带 stderr 原文、成功时不带',
      rec.ok === false && rec.exit === 128 && /CONNECT tunnel failed/.test(rec.stderr ?? '')
      && okRec.ok === true && okRec.head === 'abc123' && okRec.stderr === null,
      `失败:${rec.exit}/${(rec.stderr ?? '').slice(0, 30)}；成功:${okRec.head}`);
  }

  // A19 顺序回归：无论段尾是空行还是注释收尾，新块都必须追加在既有块之后。
  //   这是行为属性断言（不针对某个具体错误实现）：插入点若算错（如退到旧块之前），
  //   追加顺序颠倒，后续更新/去重逻辑的前提就被破坏。两种收尾形态各测一遍。
  {
    const t1 = 'name: x\ndependency_overrides:\n  a:\n    path: ../a\n\n';
    const t2 = 'name: x\ndependency_overrides:\n  a:\n    path: ../a\n\n# 段内注释\n';
    const r1 = applyOverrideToPubspec(t1, 'b', { url: 'https://x.git', ref: 'main' });
    const r2 = applyOverrideToPubspec(t2, 'b', { url: 'https://x.git', ref: 'main' });
    const ok1 = r1.text.indexOf('  a:') >= 0 && r1.text.indexOf('  b:') > r1.text.indexOf('  a:');
    const ok2 = r2.text.indexOf('  a:') >= 0 && r2.text.indexOf('  b:') > r2.text.indexOf('  a:')
      && r2.text.indexOf('  b:') > r2.text.indexOf('# 段内注释');
    push('A19', '空行/注释收尾时新块都追加在既有块之后（顺序回归）', ok1 && ok2, `空行收尾=${ok1} 注释收尾=${ok2}`);
  }

  return cases;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) {
  main('apply-community-override', mainFn);
}