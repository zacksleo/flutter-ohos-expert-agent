#!/usr/bin/env node
/**
 * patch_enum_dep.mjs — 阶段 4 修复算子：枚举扩展补丁（TargetPlatform.ohos）
 *
 * 存在的理由（真机/真编译实测，不是推测）：
 *   OHOS 版 Flutter 在 `TargetPlatform` 枚举里加了 `ohos`。任何对该枚举做**穷尽 switch**
 *   且不写 `default` 的纯 Dart 包，都会在编译期直接失败：
 *     `<pkg>/lib/src/xxx.dart:95: The type 'TargetPlatform' is not exhaustively matched
 *      by the switch cases since it doesn't match 'TargetPlatform.ohos'.`
 *   实测 `material_ui 1.11.1` + `cupertino_ui 1.1.7` 一个工程就有 66 处，`flutter build
 *   bundle` 直接中断；这不是应用代码的问题，改应用没有任何用。
 *
 * 为什么不用 `dependency_overrides: material_ui: 1.10.0` 降级：
 *   实测 1.10.0 的同一批 switch 同样没有 ohos 分支（66 处 → 34 处，仍然编不过）。
 *   版本降级不是解法，唯一的确定性解法是把 ohos 补进枚举分支。
 *
 * 本算子做的事（三步，全部逐字节确定）：
 *   1. 从 `.dart_tool/package_config.json` 找到登记过的包与其真实版本；
 *   2. 把 pub cache 里的源码复制到 `<project>/.flutter-ohos/forks/<pkg>/`（不改 pub cache，
 *      pub cache 是共享的，改它等于污染其它工程）；
 *   3. 在 fork 内做三类文本插入，再写 `pubspec_overrides.yaml` 的 path 覆盖。
 *
 * 三类插入（语义：ohos 与 android 同支，Android 系 Material/Cupertino 表现）：
 *   A `    case TargetPlatform.android:`            → 前置一行 `case TargetPlatform.ohos:`
 *     （Dart 的空 case 会贯穿，等价于把 ohos 并进 android 分支）
 *   B `TargetPlatform.android ||`（或模式）          → 前置 `TargetPlatform.ohos ||`
 *   C `TargetPlatform.android => expr,`（switch 表达式）→ 复制成 ohos/android 两行
 *
 * 不变量（自检锁定）：
 *   · 幂等：同一份源码跑两次，第二次 0 插入、文本逐字节不变；
 *   · 局部：不含 `TargetPlatform` 的文件一个字节都不动；
 *   · 只写 fork 与 pubspec_overrides.yaml，不碰 lib/、android/、ios/ 与上游 pubspec.yaml。
 *
 * 用法：
 *   node patch_enum_dep.mjs --project /path/to/app                  # 只出计划（默认）
 *   node patch_enum_dep.mjs --project /path/to/app --apply          # 落盘 fork + overrides
 *   node patch_enum_dep.mjs --project /path/to/app --apply --include material_ui@1.11.1
 *   node patch_enum_dep.mjs --self-test
 */

import path from 'node:path';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import {
  emit, main, parseArgs, readJson, readText, recordProvenance, writeJson, isFile, isCliEntry, sha1,
} from './shared/utils.mjs';

const SCHEMA = 'flutter-ohos-expert/patch-enum-dep@1';
const STATE_DIR = '.flutter-ohos';
const FORK_DIR = path.posix.join(STATE_DIR, 'forks');
const OVERRIDES_FILE = 'pubspec_overrides.yaml';
/**
 * provenance 的落点必须是 `.flutter-ohos/provenance.json`。
 *
 * 实测缺陷：本脚本曾把目录拼成 `<project>/.flutter-ohos/provenance`，
 * recordProvenance 再补一层 `provenance.json` → 落成
 * `<project>/.flutter-ohos/provenance/provenance.json`。eval_report 只读
 * 标准位置，于是它写的 `pubspec_overrides.yaml` 被算成 1 处人工修复。
 * 统一走这个函数，自检里用同一函数断言落点。
 */
export const provenanceDir = (projectDir) => path.join(projectDir, STATE_DIR);
/** fork 只复制这些顶层条目（其余是测试/示例，编译不需要）。 */
const FORK_COPY = ['lib', 'shaders', 'assets', 'fonts', 'pubspec.yaml', 'LICENSE', 'README.md', 'CHANGELOG.md'];

/**
 * 已实测的枚举扩展受害者登记表。
 * 只登记**自己跑过编译**的包：`brokenFrom` 是实测最早出错的版本，
 * `evidence` 是复现命令，供验收复核（不许写"理论上"）。
 */
export const ENUM_BLOCKERS = [
  {
    name: 'material_ui',
    // 从 1.0.0 起就没有 ohos 分支：1.5.0（sidekick 实测 6 处）与 1.10.0/1.11.1（66 处）都中招，
    // 说明这不是"某版本回归"，而是整条版本线都缺；brokenFrom 必须取首版，否则低版本会被漏放。
    brokenFrom: '1.0.0',
    evidence: 'flutter build hap → material_ui 1.5.0 报 6 处 TargetPlatform 穷尽 switch（sidekick 2026-11-26）；material_ui 1.10.0/1.11.1 报 66 处；降级不是解法',
  },
  {
    name: 'cupertino_ui',
    // 1.1.7 是 2026-11 的现网版本，全量都在枚举缺口里，没有可用的"修好"版；
    // 所以 brokenFrom 取 1.0.0（该包从首个版本起就没有 ohos 分支）。
    brokenFrom: '1.0.0',
    evidence: 'material_ui 的传递依赖；flutter build bundle → 19 处残留报错（cupertino_ui 1.1.7 实测）',
  },
];

// ─────────────────────────────────────────────────────────────
// 一、纯函数（可单测，不碰文件系统）
// ─────────────────────────────────────────────────────────────

/** 版本比较：只认 `x.y.z`，非数字段按字符串比。返回 -1/0/1。 */
export function compareVersions(a, b) {
  const pa = String(a ?? '').split('-')[0].split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s));
  const pb = String(b ?? '').split('-')[0].split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s));
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

/** 该包该版本是否在登记表里（含 brokenFrom 及以上）。 */
export function isEnumBlocked(name, version, registry = ENUM_BLOCKERS) {
  const entry = registry.find((e) => e.name === name);
  if (!entry || !version) return false;
  return compareVersions(version, entry.brokenFrom) >= 0;
}

/** 取 match 起始位置之前那一行的内容（match 恰在行首时取上一行，不是空串）。 */
function prevLineOf(text, offset) {
  const before = text.slice(0, offset);
  const lines = before.split('\n');
  return (before.endsWith('\n') ? lines[lines.length - 2] : lines[lines.length - 1] ?? '').trim();
}

const CASE_RE = /^([ \t]*)case TargetPlatform\.android:/gm;
const OR_RE = /TargetPlatform\.android([ \t]*\|\|)/g;
const EXPR_RE = /^([ \t]*)TargetPlatform\.android([ \t]*=>[ \t]*)(.+),(?=[ \t]*$)/gm;

/**
 * 对一份 Dart 源码做三类插入。纯函数、幂等。
 * 返回 { text, counts: { case, or, expr } }。
 */
export function patchTargetPlatformSwitches(text) {
  const src = String(text ?? '');
  const counts = { caseInserted: 0, orInserted: 0, exprDuplicated: 0 };

  // A：case 标签前置（幂等：上一行已经是 ohos 就跳过）
  let out = src.replace(CASE_RE, (m, indent, offset, whole) => {
    if (prevLineOf(whole, offset) === 'case TargetPlatform.ohos:') return m;
    counts.caseInserted += 1;
    return `${indent}case TargetPlatform.ohos:\n${indent}case TargetPlatform.android:`;
  });

  // C：switch 表达式单行分支复制（幂等：上一行已是同一 RHS 的 ohos 分支就跳过）
  out = out.replace(EXPR_RE, (m, indent, sep, rhs, offset, whole) => {
    if (prevLineOf(whole, offset) === `TargetPlatform.ohos${sep}${rhs},`) return m;
    counts.exprDuplicated += 1;
    return `${indent}TargetPlatform.ohos${sep}${rhs},\n${indent}TargetPlatform.android${sep}${rhs},`;
  });

  // B：或模式插入（幂等：紧邻前文已是 `TargetPlatform.ohos ||` 就跳过）
  const pieces = [];
  let pos = 0;
  for (const m of out.matchAll(OR_RE)) {
    const start = m.index;
    const lookback = out.slice(Math.max(0, start - 64), start);
    if (/TargetPlatform\.ohos[ \t]*\|\|[ \t]*$/.test(lookback)) continue;
    counts.orInserted += 1;
    pieces.push(out.slice(pos, start), `TargetPlatform.ohos || TargetPlatform.android${m[1]}`);
    pos = start + m[0].length;
  }
  pieces.push(out.slice(pos));
  return { text: pieces.join(''), counts };
}

/** 渲染一条 path 覆盖（两行，固定缩进；路径统一 posix 分隔符）。 */
export function renderPathOverride(name, relPath) {
  return [`  ${name}:`, `    path: ${relPath}`];
}

/** 找到顶层 dependency_overrides 段（只认行首无缩进的键）。 */
export function findOverridesSection(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const indentOf = (s) => s.match(/^\s*/)[0].length;
  let start = -1;
  let childIndent = 2;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^dependency_overrides:[ \t]*$/.test(lines[i])) {
      start = i;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === '' || lines[j].trim().startsWith('#')) continue;
        childIndent = indentOf(lines[j]);
        break;
      }
      break;
    }
  }
  if (start < 0) return { start: -1, end: -1, childIndent: 2, lines };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && indentOf(lines[i]) === 0 && !lines[i].trim().startsWith('#')) { end = i; break; }
  }
  return { start, end, childIndent, lines };
}

/** 读一条已存在的 path 覆盖：返回 { found, path, blockStart, blockEnd }。 */
export function readExistingPathOverride(text, name) {
  const { lines, start, end } = findOverridesSection(text);
  if (start < 0) return { found: false };
  const keyRe = new RegExp(`^\\s{1,4}${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:[ \\t]*$`);
  for (let i = start + 1; i < end; i += 1) {
    if (!keyRe.test(lines[i])) continue;
    let blockEnd = i + 1;
    while (blockEnd < end && (/^\s{4,}/.test(lines[blockEnd]) || lines[blockEnd].trim() === '')) blockEnd += 1;
    const block = lines.slice(i, blockEnd).join('\n');
    const p = block.match(/path\s*:\s*['"]?([^'"\n#]+)['"]?/)?.[1]?.trim() ?? null;
    return { found: true, path: p, blockStart: i, blockEnd };
  }
  return { found: false };
}

/**
 * 删除一条 path 覆盖（纯函数）。expectedPath 不为 null 时只删指向该路径的块，
 * 指向别处的同名覆盖原样保留 —— 别的算子/用户可能也在用它。
 * 若删除后 dependency_overrides 段已空，连同段头一起删掉，不留空壳。
 */
export function removePathOverride(text, name, expectedPath = null) {
  const src = String(text ?? '');
  const ex = readExistingPathOverride(src, name);
  if (!ex.found) return { text: src, action: 'absent' };
  if (expectedPath && ex.path !== expectedPath) return { text: src, action: 'kept-foreign' };
  const sec = findOverridesSection(src);
  let next = [...sec.lines.slice(0, ex.blockStart), ...sec.lines.slice(ex.blockEnd)];
  const after = next.join('\n');
  const sec2 = findOverridesSection(after);
  if (sec2.start >= 0) {
    let hasChild = false;
    for (let i = sec2.start + 1; i < sec2.end; i += 1) {
      const t = sec2.lines[i].trim();
      if (t && !t.startsWith('#')) { hasChild = true; break; }
    }
    if (!hasChild) next = [...sec2.lines.slice(0, sec2.start), ...sec2.lines.slice(sec2.end)];
  }
  return { text: next.join('\n'), action: 'removed' };
}

/**
 * 从 `pubspec.yaml` 文本里取出顶层 `dependency_overrides` 段，按包名切成文本块。
 *
 * ★ 为什么必须这么做（实测根因，不是推测）：
 *   pub 的 `pubspec_overrides.yaml` **整体替换**（不是合并）pubspec.yaml 的
 *   `dependency_overrides`。pub 自己的测试用例名字就叫
 *   "pubspec_overrides.yaml shadows overrides from pubspec.yaml"。
 *   于是本算子只写一条 `material_ui: path:` 时，工程里原有的
 *   `dependency_overrides: {intl: ^0.20.2}` 会一起失效 —— 实测 sidekick 项目：
 *   `fvm ^4.3.1 → dart_console ^1.2.0 → intl ^0.18.0` 与直接依赖 `intl ^0.20.3`
 *   立刻求解冲突，`flutter pub get` 失败，整个基准判 build 不通过。
 *   工程能解出来的前提恰恰是它自己的那条 intl override，被我们静默抹掉了。
 *
 * 返回 Map<包名, 原始行数组>（含该键上方的注释行），顺序与源文件一致。
 */
export function upstreamOverrideBlocks(pubspecText) {
  const lines = String(pubspecText ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^dependency_overrides:[ \t]*(#.*)?$/.test(l));
  if (start < 0) return new Map();
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t !== '' && !t.startsWith('#') && !/^[ \t]/.test(lines[i])) { end = i; break; }
  }
  const indentOf = (l) => l.match(/^[ \t]*/)[0].length;
  // 一级子键的缩进取段内首个非空非注释行的缩进（标准是 2，但别写死）
  let baseIndent = null;
  for (let i = start + 1; i < end; i += 1) {
    const t = lines[i].trim();
    if (t === '' || t.startsWith('#')) continue;
    baseIndent = indentOf(lines[i]);
    break;
  }
  const blocks = new Map();
  if (baseIndent == null) return blocks;
  let key = null;
  let pending = [];
  for (let i = start + 1; i < end; i += 1) {
    const line = lines[i];
    const t = line.trim();
    if (t === '') continue;
    // 注释行挂到**下一个**键上（它描述的是下面那条 override），不挂在已开头的块尾
    if (t.startsWith('#')) { pending.push(line); continue; }
    const indent = indentOf(line);
    const m = indent === baseIndent ? line.match(/^[ \t]*([A-Za-z0-9_]+):/) : null;
    if (m) {
      key = m[1];
      blocks.set(key, [...pending, line]);
      pending = [];
      continue;
    }
    if (key) blocks.get(key).push(line);
  }
  return blocks;
}

/**
 * 把 pubspec.yaml 的 `dependency_overrides` 补进 `pubspec_overrides.yaml`（纯函数）。
 *
 * 语义：overrides 文件里**已有的键不覆盖**（调用方/用户显式写入的优先），
 * 只补 pubspec.yaml 里有、overrides 文件里缺的键；同输入两次调用逐字节相同。
 * 返回 { text, added }，added 是补进去的包名列表（空数组 = 无需改动）。
 */
export function mergeUpstreamOverrides(yamlText, pubspecText) {
  const text = String(yamlText ?? '');
  const blocks = upstreamOverrideBlocks(pubspecText);
  if (!blocks.size) return { text, added: [] };
  const sec = findOverridesSection(text);
  const existing = new Set();
  if (sec.start >= 0) {
    for (let i = sec.start + 1; i < sec.end; i += 1) {
      const m = sec.lines[i].match(/^[ \t]+([A-Za-z0-9_]+):/);
      if (m) existing.add(m[1]);
    }
  }
  const added = [...blocks.keys()].filter((k) => !existing.has(k));
  if (!added.length) return { text, added: [] };
  const blockLines = added.flatMap((k) => blocks.get(k));
  if (sec.start < 0) {
    const head = text.length === 0 ? '' : (text.endsWith('\n') ? '\n' : '\n\n');
    return { text: `${text}${head}dependency_overrides:\n${blockLines.join('\n')}\n`, added };
  }
  let insertAt = sec.end;
  while (insertAt > sec.start + 1 && sec.lines[insertAt - 1].trim() === '') insertAt -= 1;
  const next = [...sec.lines.slice(0, insertAt), ...blockLines, ...sec.lines.slice(insertAt)];
  return { text: next.join('\n'), added };
}

/**
 * 把一条 path 覆盖写进 pubspec_overrides.yaml 文本（纯函数）。
 * 返回 { text, action: 'inserted'|'updated'|'unchanged' }。
 * 幂等：同路径 → unchanged，一个字符都不动；路径不同 → 原地整块替换。
 */
export function applyPathOverride(text, name, relPath) {
  const src = String(text ?? '');
  const rendered = renderPathOverride(name, relPath);
  const existing = readExistingPathOverride(src, name);
  if (existing.found) {
    if (existing.path === relPath) return { text: src, action: 'unchanged' };
    const { lines } = findOverridesSection(src);
    const next = [...lines.slice(0, existing.blockStart), ...rendered, ...lines.slice(existing.blockEnd)];
    return { text: next.join('\n'), action: 'updated' };
  }
  const { start, end, lines } = findOverridesSection(src);
  if (start < 0) {
    const sep = src.length === 0 || src.endsWith('\n') ? '' : '\n';
    const head = src.length === 0 ? '' : '\n';
    return { text: `${src}${sep}${head}dependency_overrides:\n${rendered.join('\n')}\n`, action: 'inserted' };
  }
  let insertAt = end;
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
  const next = [...lines.slice(0, insertAt), ...rendered, ...lines.slice(insertAt)];
  return { text: next.join('\n'), action: 'inserted' };
}

/** 渲染一条版本钉版覆盖（单行）。 */
export function renderVersionOverride(name, version) {
  return [`  ${name}: ${version}`];
}

/**
 * 读一条已存在的**标量**覆盖（版本钉版）。
 * 返回 { found, value, isBlock, blockStart, blockEnd }。
 * `isBlock` 表示同名键是 path/git 这类多行源覆盖 —— 调用方**不许**把它改成标量，
 * 那是另一个算子（或使用者）写的，覆盖掉等于毁掉别人的修复。
 */
export function readExistingVersionOverride(text, name) {
  const { lines, start, end } = findOverridesSection(text);
  if (start < 0) return { found: false };
  const keyRe = new RegExp(`^(\\s{1,8})${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:[ \\t]*(.*)$`);
  for (let i = start + 1; i < end; i += 1) {
    const m = keyRe.exec(lines[i]);
    if (!m) continue;
    const raw = m[2].trim();
    const value = raw.replace(/\s+#.*$/, '').trim();
    if (value === '') {
      let blockEnd = i + 1;
      while (blockEnd < end && (/^\s{4,}/.test(lines[blockEnd]) || lines[blockEnd].trim() === '')) blockEnd += 1;
      return { found: true, value: null, isBlock: true, blockStart: i, blockEnd };
    }
    return { found: true, value, isBlock: false, blockStart: i, blockEnd: i + 1 };
  }
  return { found: false };
}

/**
 * 把一条版本钉版写进 pubspec_overrides.yaml 文本（纯函数）。
 * 返回 { text, action: 'inserted'|'updated'|'unchanged'|'kept-block' }。
 *   · 同值 → unchanged（一个字节都不动）；
 *   · 同名键已是 path/git 块 → kept-block，**不改写**（负向语义，见 readExistingVersionOverride）；
 *   · 其余情况原地换值或插入到段尾，保留段内其它键与顺序。
 */
export function applyVersionOverride(text, name, version) {
  const src = String(text ?? '');
  const existing = readExistingVersionOverride(src, name);
  if (existing.found) {
    if (existing.isBlock) return { text: src, action: 'kept-block' };
    if (existing.value === version) return { text: src, action: 'unchanged' };
    const { lines } = findOverridesSection(src);
    const next = [...lines.slice(0, existing.blockStart), `  ${name}: ${version}`, ...lines.slice(existing.blockEnd)];
    return { text: next.join('\n'), action: 'updated' };
  }
  const rendered = renderVersionOverride(name, version);
  const { start, end, lines } = findOverridesSection(src);
  if (start < 0) {
    const sep = src.length === 0 || src.endsWith('\n') ? '' : '\n';
    const head = src.length === 0 ? '' : '\n';
    return { text: `${src}${sep}${head}dependency_overrides:\n${rendered.join('\n')}\n`, action: 'inserted' };
  }
  let insertAt = end;
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
  const next = [...lines.slice(0, insertAt), ...rendered, ...lines.slice(insertAt)];
  return { text: next.join('\n'), action: 'inserted' };
}

/** 逐文件统计将要插入的数量（dry-run 用，不落盘）。 */
export async function planPatch(forkLibDir) {
  const files = [];
  const counts = { caseInserted: 0, orInserted: 0, exprDuplicated: 0 };
  async function walkDir(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walkDir(p);
      else if (e.isFile() && e.name.endsWith('.dart')) {
        const text = await readFile(p, 'utf8');
        if (!text.includes('TargetPlatform')) continue;
        const { counts: c } = patchTargetPlatformSwitches(text);
        const n = c.caseInserted + c.orInserted + c.exprDuplicated;
        if (n > 0) { files.push({ file: path.relative(forkLibDir, p), insertions: n }); }
        counts.caseInserted += c.caseInserted;
        counts.orInserted += c.orInserted;
        counts.exprDuplicated += c.exprDuplicated;
      }
    }
  }
  await walkDir(forkLibDir);
  return { files, counts };
}

// ─────────────────────────────────────────────────────────────
// 二、落盘
// ─────────────────────────────────────────────────────────────

async function readPackageConfig(projectDir) {
  const p = path.join(projectDir, '.dart_tool', 'package_config.json');
  if (!existsSync(p)) throw new Error(`缺 ${p}：先跑 flutter pub get，否则不知道实际解析到哪个版本`);
  const { value: cfg, error: cfgErr } = await readJson(p);
  if (!cfg) throw new Error(`package_config.json 读不出：${cfgErr}`);
  const base = path.dirname(p);
  const out = [];
  for (const pkg of cfg.packages ?? []) {
    const raw = String(pkg.rootUri ?? '');
    const abs = raw.startsWith('file://') ? decodeURIComponent(raw.replace('file://', '')) : path.resolve(base, raw);
    // package_config.json 的 hosted 条目**不带 version**；真实版本只能回到包自己的
    // pubspec.yaml 里读。没有这一步，版本闸门永远拿到 null → 受害者全漏。
    let version = pkg.version ?? null;
    if (!version) {
      const meta = path.join(abs, 'pubspec.yaml');
      if (existsSync(meta)) {
        const text = await readText(meta);
        version = text.match(/^version:[ \t]*['"]?([^'"\s]+)['"]?/m)?.[1] ?? null;
      }
    }
    out.push({ name: pkg.name, version, rootDir: abs });
  }
  return out;
}

async function applyToPackage({ projectDir, pkg, includeList }) {
  const forkDir = path.join(projectDir, FORK_DIR, pkg.name);
  const libDir = path.join(forkDir, 'lib');
  const marker = path.join(forkDir, '.enum-patch.json');
  const relPath = path.posix.join(FORK_DIR, pkg.name);

  let markerData = null;
  if (existsSync(marker)) markerData = (await readJson(marker)).value ?? null;
  const sameSource = markerData && markerData.upstreamVersion === pkg.version;

  if (!sameSource) {
    // 只复制编译必需的部分：lib/ + 元数据。test/example/test_apps 会带来 30MB+ 的
    // 无关文件，且失败时日志里出现的都是噪音 —— fork 的目的是能编过，不是镜像上游。
    await mkdir(forkDir, { recursive: true });
    for (const entry of FORK_COPY) {
      const from = path.join(pkg.rootDir, entry);
      if (!existsSync(from)) continue;
      await cp(from, path.join(forkDir, entry), { recursive: true, force: true });
    }
  }

  let changed = [];
  let counts = { caseInserted: 0, orInserted: 0, exprDuplicated: 0 };
  const visit = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await visit(p);
      else if (e.isFile() && e.name.endsWith('.dart')) {
        const text = await readFile(p, 'utf8');
        if (!text.includes('TargetPlatform')) continue;
        const { text: next, counts: c } = patchTargetPlatformSwitches(text);
        const n = c.caseInserted + c.orInserted + c.exprDuplicated;
        if (n > 0) {
          await writeFile(p, next, 'utf8');
          changed.push(path.relative(forkDir, p));
        }
        counts = {
          caseInserted: counts.caseInserted + c.caseInserted,
          orInserted: counts.orInserted + c.orInserted,
          exprDuplicated: counts.exprDuplicated + c.exprDuplicated,
        };
      }
    }
  };
  if (!sameSource) await visit(libDir);

  const manifest = {
    schema: 'flutter-ohos-expert/enum-patch-fork@1',
    package: pkg.name,
    upstreamVersion: pkg.version,
    upstreamSource: pkg.rootDir,
    patchedAt: markerData?.patchedAt ?? new Date().toISOString(),
    insertions: sameSource ? (markerData?.insertions ?? counts) : counts,
    filesChanged: sameSource ? (markerData?.filesChanged ?? changed) : changed,
  };
  if (!sameSource) await writeJson(marker, manifest);
  return { relPath, manifest, reused: Boolean(sameSource) };
}

/**
 * 工程自身 lib/ 的同一类缺口。
 *
 * 为什么也要覆盖：`TargetPlatform` 是 Flutter 公共枚举，业务代码里对它做穷尽 switch
 * 极其常见（实测 flutter_deer 3 处、proxypin 1 处）。这些不是依赖缺陷，改依赖没有用，
 * 而它们会让 `dart analyze lib` 直接报 error、`flutter build hap` 编不过。
 *
 * 语义与依赖 fork 完全一致：`case TargetPlatform.ohos:` 前置到 android 分支，
 * 即 ohos 复用 Android 的 Material/Cupertino 表现。只插入、不删除、不改其它字节，
 * 幂等；调用方用 `--include-project` 显式开启，默认不碰业务代码。
 */
export async function planProjectLib(projectDir) {
  const libDir = path.join(projectDir, 'lib');
  if (!existsSync(libDir)) return { files: [], counts: { caseInserted: 0, orInserted: 0, exprDuplicated: 0 }, missingLib: true };
  return planPatch(libDir);
}

export async function applyProjectLib(projectDir) {
  const libDir = path.join(projectDir, 'lib');
  const filesChanged = [];
  let counts = { caseInserted: 0, orInserted: 0, exprDuplicated: 0 };
  const visit = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await visit(p);
      else if (e.isFile() && e.name.endsWith('.dart')) {
        const text = await readFile(p, 'utf8');
        if (!text.includes('TargetPlatform')) continue;
        const { text: next, counts: c } = patchTargetPlatformSwitches(text);
        const n = c.caseInserted + c.orInserted + c.exprDuplicated;
        if (n > 0) {
          await writeFile(p, next, 'utf8');
          filesChanged.push(path.relative(projectDir, p));
        }
        counts = {
          caseInserted: counts.caseInserted + c.caseInserted,
          orInserted: counts.orInserted + c.orInserted,
          exprDuplicated: counts.exprDuplicated + c.exprDuplicated,
        };
      }
    }
  };
  if (existsSync(libDir)) await visit(libDir);
  const markerPath = path.join(projectDir, STATE_DIR, 'enum-project-patch.json');
  if (filesChanged.length) {
    await mkdir(path.dirname(markerPath), { recursive: true });
    await writeJson(markerPath, {
      schema: 'flutter-ohos-expert/enum-patch-project@1',
      projectDir,
      patchedAt: new Date().toISOString(),
      counts,
      filesChanged,
    });
    await recordProvenance(provenanceDir(projectDir), 'patch-enum-dep-project', [
      markerPath,
      ...filesChanged.map((f) => path.join(projectDir, f)),
    ]);
  }
  return { counts, filesChanged, marker: filesChanged.length ? markerPath : null };
}

export async function runApply({ projectDir, include = [], projectLib = false }) {
  const packages = await readPackageConfig(projectDir);
  const registry = [...ENUM_BLOCKERS];
  for (const spec of include) {
    const [name, version] = String(spec).split('@');
    if (name && version) registry.push({ name, brokenFrom: version, evidence: '--include 显式登记（调用方负责给证据）' });
  }
  const targets = packages.filter((p) => isEnumBlocked(p.name, p.version, registry));

  const overridesPath = path.join(projectDir, OVERRIDES_FILE);
  let yaml = existsSync(overridesPath) ? await readText(overridesPath) : '';
  // ★ P-208：pubspec_overrides.yaml 整体替换 pubspec.yaml 的 dependency_overrides。
  //   不把工程原有的 override 抄过去，就等于静默删掉它们（实测 sidekick 的 intl
  //   override 一消失，fvm/intl 立刻求解冲突）。
  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  const merged = existsSync(pubspecPath)
    ? mergeUpstreamOverrides(yaml, await readText(pubspecPath))
    : { text: yaml, added: [] };
  yaml = merged.text;
  const applied = [];
  for (const pkg of targets) {
    const { relPath, manifest, reused } = await applyToPackage({ projectDir, pkg, includeList: include });
    const r = applyPathOverride(yaml, pkg.name, relPath);
    yaml = r.text;
    applied.push({ name: pkg.name, version: pkg.version, fork: relPath, overridesAction: r.action, reused, insertions: manifest.insertions, filesChanged: manifest.filesChanged.length });
  }
  if (applied.length) {
    if (!yaml.endsWith('\n')) yaml += '\n';
    await writeFile(overridesPath, yaml, 'utf8');
    await recordProvenance(provenanceDir(projectDir), 'patch-enum-dep', [
      path.join(projectDir, OVERRIDES_FILE),
      ...applied.map((a) => path.join(projectDir, a.fork, '.enum-patch.json')),
    ]);
  }
  const project = projectLib ? await applyProjectLib(projectDir) : null;
  return { applied, overridesPath, targets, project, overridesMerged: merged.added };
}

// ─────────────────────────────────────────────────────────────
// 三、自检
// ─────────────────────────────────────────────────────────────

export async function runSelfTest() {
  const acc = [];
  const check = (name, ok, got) => acc.push({ name, ok: Boolean(ok), got });

  const stmt = 'switch (theme.platform) {\n  case TargetPlatform.android:\n    return a();\n  case TargetPlatform.iOS:\n    return b();\n}\n';
  const r1 = patchTargetPlatformSwitches(stmt);
  check('case 分支：ohos 并进 android 分支（前置空 case 贯穿）', r1.counts.caseInserted === 1 && /case TargetPlatform\.ohos:\n\s+case TargetPlatform\.android:/.test(r1.text), JSON.stringify(r1.counts));
  const r1b = patchTargetPlatformSwitches(r1.text);
  check('幂等（负向）：同一源码第二次跑必须 0 插入且逐字节不变', r1b.counts.caseInserted === 0 && r1b.text === r1.text, JSON.stringify(r1b.counts));

  const orSrc = '  TargetPlatform.android ||\n  TargetPlatform.fuchsia => x,\n';
  const r2 = patchTargetPlatformSwitches(orSrc);
  check('或模式：android 前插入 ohos', r2.counts.orInserted === 1 && r2.text.includes('TargetPlatform.ohos || TargetPlatform.android ||'), r2.text.replace(/\n/g, '\\n'));
  const r2b = patchTargetPlatformSwitches(r2.text);
  check('幂等（负向）：或模式第二次跑不得再插一遍', r2b.counts.orInserted === 0 && r2b.text === r2.text, JSON.stringify(r2b.counts));

  const exprSrc = 'return switch (p) {\n  TargetPlatform.iOS => 1,\n  TargetPlatform.android => 0,\n};\n';
  const r3 = patchTargetPlatformSwitches(exprSrc);
  check('switch 表达式：复制 android 分支为 ohos+android 两行', r3.counts.exprDuplicated === 1
    && r3.text.includes('TargetPlatform.ohos => 0,\n  TargetPlatform.android => 0,'), r3.text.replace(/\n/g, '\\n'));
  const r3b = patchTargetPlatformSwitches(r3.text);
  check('幂等（负向）：switch 表达式第二次跑不得再复制', r3b.counts.exprDuplicated === 0 && r3b.text === r3.text, JSON.stringify(r3b.counts));

  const unrelated = 'switch (x) {\n  case Foo.a:\n    break;\n}\n';
  const r4 = patchTargetPlatformSwitches(unrelated);
  check('局部性（负向）：不含 TargetPlatform 的 switch 一个字节不动', r4.text === unrelated && r4.counts.caseInserted === 0, JSON.stringify(r4.counts));

  check('版本闸门：1.10.0 达 brokenFrom 判受害（降级不是解法）', isEnumBlocked('material_ui', '1.10.0') === true, 'material_ui@1.10.0');
  check('版本闸门：1.5.0 也判受害（真机实测 6 处，低版本不是安全区）', isEnumBlocked('material_ui', '1.5.0') === true, 'material_ui@1.5.0');
  check('版本闸门（负向）：未登记包任意版本都不判受害', isEnumBlocked('cupertino_ui_x', '1.0.0') === false, 'cupertino_ui_x@1.0.0');
  check('版本闸门：1.11.0/1.11.1 判受害', isEnumBlocked('material_ui', '1.11.0') && isEnumBlocked('material_ui', '1.11.1'), 'material_ui@1.11.1');
  check('版本闸门（负向）：未登记包不判受害', isEnumBlocked('flutter_riverpod', '3.5.0') === false, 'flutter_riverpod@3.5.0');
  check('版本比较：1.9.0 < 1.11.0（字符串比较会判反）', compareVersions('1.9.0', '1.11.0') === -1, '1.9.0 vs 1.11.0');

  const empty = applyPathOverride('', 'material_ui', '.flutter-ohos/forks/material_ui');
  check('overrides：空文件新建顶层段', empty.action === 'inserted' && /^dependency_overrides:\n {2}material_ui:\n {4}path: \.flutter-ohos\/forks\/material_ui\n$/.test(empty.text), empty.text.replace(/\n/g, '\\n'));
  const same = applyPathOverride(empty.text, 'material_ui', '.flutter-ohos/forks/material_ui');
  check('overrides 幂等（负向）：同路径必须 unchanged 且逐字节不变', same.action === 'unchanged' && same.text === empty.text, same.action);
  const moved = applyPathOverride(empty.text, 'material_ui', '.flutter-ohos/forks/material_ui2');
  check('overrides 迁移：路径变化原地替换，不追加重复键', moved.action === 'updated'
    && (moved.text.match(/^ {2}material_ui:/gm) ?? []).length === 1
    && moved.text.includes('material_ui2'), moved.text.replace(/\n/g, '\\n'));
  const appended = applyPathOverride(empty.text, 'cupertino_ui', '.flutter-ohos/forks/cupertino_ui');
  check('overrides 追加：第二个包进同一段', appended.action === 'inserted'
    && (appended.text.match(/^ {2}\w+:/gm) ?? []).length === 2, appended.text.replace(/\n/g, '\\n'));

  // ── P-208：pubspec_overrides.yaml 整体替换 pubspec.yaml 的 dependency_overrides ──
  {
    const pubspec = [
      'name: sidekick',
      'dependencies:',
      '  intl: ^0.20.3',
      'dependency_overrides:',
      '  cli_util: ^0.4.0',
      '  # fvm 的 dart_console 只要 intl ^0.18.0，但只用 DateFormat',
      '  intl: ^0.20.2',
      '',
      'sidekick:',
      '  banner: ""',
      '',
    ].join('\n');
    const blocks = upstreamOverrideBlocks(pubspec);
    check('P-208 正向：从 pubspec.yaml 取出一级键（含上方注释），不越过段落边界',
      blocks.size === 2 && blocks.has('cli_util') && blocks.has('intl')
      && blocks.get('intl').some((l) => l.includes('dart_console'))
      && !JSON.stringify([...blocks.values()]).includes('banner'),
      JSON.stringify([...blocks.keys()]));

    const first = mergeUpstreamOverrides('', pubspec);
    check('P-208 正向：空 overrides 文件补出 dependency_overrides 全段（顺序与源一致）',
      first.added.join(',') === 'cli_util,intl'
      && /^dependency_overrides:\n {2}cli_util: \^0\.4\.0\n/m.test(first.text)
      && first.text.includes('  intl: ^0.20.2'),
      first.added.join(','));

    const withFork = applyPathOverride(first.text, 'material_ui', '.flutter-ohos/forks/material_ui').text;
    const second = mergeUpstreamOverrides(withFork, pubspec);
    check('P-208 幂等（负向）：已有全部键时不再追加、逐字节不变',
      second.added.length === 0 && second.text === withFork, JSON.stringify(second.added));

    const forkFirst = applyPathOverride('', 'material_ui', '.flutter-ohos/forks/material_ui').text;
    const mergedIntoFork = mergeUpstreamOverrides(forkFirst, pubspec);
    check('P-208 回归（负向）：fork 覆盖不丢，缺失的 intl 被补进来',
      mergedIntoFork.added.join(',') === 'cli_util,intl'
      && mergedIntoFork.text.includes('.flutter-ohos/forks/material_ui')
      && (mergedIntoFork.text.match(/^ {2}material_ui:$/gm) ?? []).length === 1,
      mergedIntoFork.text.replace(/\n/g, '\\n'));

    const userOverride = 'dependency_overrides:\n  intl: 0.18.0\n';
    const keepUser = mergeUpstreamOverrides(userOverride, pubspec);
    check('P-208 显式优先（负向）：overrides 文件里已有的键不得被 pubspec.yaml 覆盖',
      keepUser.added.join(',') === 'cli_util' && keepUser.text.includes('  intl: 0.18.0')
      && keepUser.text.split('\n').filter((l) => /^ {2}intl:/.test(l)).length === 1,
      keepUser.text.replace(/\n/g, '\\n'));

    const noOverrides = 'name: plain\ndependencies:\n  intl: ^0.20.3\n';
    const untouched = mergeUpstreamOverrides('', noOverrides);
    check('P-208 无副作用（负向）：pubspec.yaml 没有 dependency_overrides 时一个字节不写',
      untouched.added.length === 0 && untouched.text === '', JSON.stringify(untouched.added));
  }

  // ── P-223：版本钉版覆盖（record_platform_interface 类）──
  {
    const ins = applyVersionOverride('', 'record_platform_interface', '1.2.0');
    check('P-223 正向：空文件建段并写入版本钉版',
      ins.action === 'inserted'
      && ins.text === 'dependency_overrides:\n  record_platform_interface: 1.2.0\n',
      ins.text.replace(/\n/g, '\\n'));

    const sameVer = applyVersionOverride(ins.text, 'record_platform_interface', '1.2.0');
    check('P-223 幂等（负向）：同版本第二次跑逐字节不变',
      sameVer.action === 'unchanged' && sameVer.text === ins.text, sameVer.action);

    const bumped = applyVersionOverride(ins.text, 'record_platform_interface', '1.3.0');
    check('P-223 更新：换版本原地替换，不产生第二个同名键',
      bumped.action === 'updated'
      && bumped.text.split('\n').filter((l) => /^ {2}record_platform_interface:/.test(l)).length === 1
      && bumped.text.includes('1.3.0') && !bumped.text.includes('1.2.0'),
      bumped.text.replace(/\n/g, '\\n'));

    const mixed = 'dependency_overrides:\n  system_info2:\n    path: .flutter-ohos/forks/system_info2\n';
    const appended = applyVersionOverride(mixed, 'record_platform_interface', '1.2.0');
    check('P-223 共存：段内已有 path 覆盖时追加标量，原有键与缩进不动',
      appended.action === 'inserted' && appended.text.startsWith(mixed.trimEnd())
      && appended.text.includes('    path: .flutter-ohos/forks/system_info2')
      && appended.text.includes('  record_platform_interface: 1.2.0'),
      appended.text.replace(/\n/g, '\\n'));

    const blockKept = applyVersionOverride(mixed.replace('system_info2', 'record_platform_interface'), 'record_platform_interface', '1.2.0');
    check('P-223 负向：同名键已是 path 块时拒绝改写（kept-block），不毁别人的覆盖',
      blockKept.action === 'kept-block'
      && blockKept.text.includes('    path: .flutter-ohos/forks/system_info2'),
      blockKept.action);

    const nested = 'name: x\ndev_dependencies:\n  dependency_overrides:\n    foo: 1\n';
    const nestedOut = applyVersionOverride(nested, 'record_platform_interface', '1.2.0');
    check('P-223 边界：嵌套 dependency_overrides 不算顶层段，另起顶层段',
      nestedOut.action === 'inserted'
      && /^dependency_overrides:\n {2}record_platform_interface: 1\.2\.0\n/m.test(nestedOut.text)
      && nestedOut.text.includes('    foo: 1'),
      nestedOut.text.replace(/\n/g, '\\n'));
  }

  // ── 工程 lib/ 作用域（真落盘，临时目录）──
  {
    const root = await mkdtemp(path.join(tmpdir(), 'enum-project-'));
    try {
      await mkdir(path.join(root, 'lib', 'ui'), { recursive: true });
      const target = path.join(root, 'lib', 'ui', 'ctx.dart');
      await writeFile(target, 'Widget f(TargetPlatform p) {\n  switch (p) {\n    case TargetPlatform.android:\n      return a;\n  }\n}\n', 'utf8');
      const alt = path.join(root, 'lib', 'alt.dart');
      await writeFile(alt, 'const x = 1; // 不含平台枚举\n', 'utf8');

      const plan = await planProjectLib(root);
      check('工程 lib/ 计划：只报含缺口的那一个文件', plan.files.length === 1 && plan.files[0].file.endsWith('ctx.dart'), JSON.stringify(plan.files));

      const first = await applyProjectLib(root);
      const patched = await readFile(target, 'utf8');
      const altAfter = await readFile(alt, 'utf8');
      check('工程 lib/ 落盘：ohos 并入 android 分支，且其它文件一字节不动',
        first.filesChanged.length === 1 && /case TargetPlatform\.ohos:\n\s+case TargetPlatform\.android:/.test(patched)
        && altAfter === 'const x = 1; // 不含平台枚举\n' && existsSync(path.join(root, STATE_DIR, 'enum-project-patch.json')),
        JSON.stringify(first.counts));

      const second = await applyProjectLib(root);
      const patchedAgain = await readFile(target, 'utf8');
      check('工程 lib/ 幂等（负向）：第二次 0 插入、逐字节不变',
        second.filesChanged.length === 0 && patchedAgain === patched, JSON.stringify(second.counts));
      // P27 落点：工程 lib/ 的 provenance 必须写在 `.flutter-ohos/provenance.json`。
      //   负向：不得出现嵌套的 `.flutter-ohos/provenance/provenance.json`（旧缺陷落点）。
      const provAt = path.join(root, STATE_DIR, 'provenance.json');
      const provNested = path.join(root, STATE_DIR, 'provenance', 'provenance.json');
      const provText = existsSync(provAt) ? await readFile(provAt, 'utf8') : '';
      check('provenance 落点：写 .flutter-ohos/provenance.json，且不得落嵌套目录（负向）',
        existsSync(provAt) && !existsSync(provNested) && provText.includes('enum-project-patch.json'),
        `at=${existsSync(provAt)} nested=${existsSync(provNested)}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // ── runApply 全链（临时目录）：fork + overrides + provenance 落点 ──
  {
    const root = await mkdtemp(path.join(tmpdir(), 'enum-apply-'));
    try {
      const pkgDir = path.join(root, 'hosted', 'material_ui-1.11.1');
      await mkdir(path.join(pkgDir, 'lib', 'src'), { recursive: true });
      await writeFile(path.join(pkgDir, 'pubspec.yaml'), 'name: material_ui\nversion: 1.11.1\n', 'utf8');
      await writeFile(path.join(pkgDir, 'lib', 'src', 'theme.dart'),
        'Widget f(TargetPlatform p) {\n  switch (p) {\n    case TargetPlatform.android:\n      return a;\n  }\n}\n', 'utf8');
      await mkdir(path.join(root, '.dart_tool'), { recursive: true });
      await writeFile(path.join(root, '.dart_tool', 'package_config.json'),
        JSON.stringify({ configVersion: 2, packages: [
          { name: 'material_ui', rootUri: `file://${pkgDir}`, packageUri: 'lib/' },
        ] }), 'utf8');

      const r = await runApply({ projectDir: root });
      const ov = await readFile(path.join(root, OVERRIDES_FILE), 'utf8');
      const provAt = path.join(root, STATE_DIR, 'provenance.json');
      const provNested = path.join(root, STATE_DIR, 'provenance', 'provenance.json');
      const provText = existsSync(provAt) ? await readFile(provAt, 'utf8') : '';
      const forkHit = await readFile(path.join(root, FORK_DIR, 'material_ui', 'lib', 'src', 'theme.dart'), 'utf8');
      check('runApply：fork 内容补齐 ohos 分支并写 path override',
        r.applied.length === 1 && ov.includes('material_ui:') && ov.includes('.flutter-ohos/forks/material_ui')
        && /case TargetPlatform\.ohos:\n\s+case TargetPlatform\.android:/.test(forkHit),
        JSON.stringify(r.applied.map((a) => [a.name, a.overridesAction, a.filesChanged])));
      check('runApply provenance 落点：.flutter-ohos/provenance.json，且记录 pubspec_overrides.yaml（负向：不得嵌套）',
        existsSync(provAt) && !existsSync(provNested) && provText.includes('pubspec_overrides.yaml'),
        `at=${existsSync(provAt)} nested=${existsSync(provNested)}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  return {
    schema: 'flutter-ohos-expert/patch-enum-dep-selftest@1',
    ok: acc.every((a) => a.ok),
    assertions: acc.length,
    pass: acc.filter((a) => a.ok).length,
    fail: acc.filter((a) => !a.ok).length,
    cases: acc,
  };
}

// ─────────────────────────────────────────────────────────────
// 四、CLI
// ─────────────────────────────────────────────────────────────

async function runCli(args) {
  const projectDir = path.resolve(args.project ?? '.');
  if (!existsSync(projectDir)) throw new Error(`--project 不存在：${projectDir}`);
  const include = args.include ? [].concat(args.include) : [];
  const projectLib = Boolean(args['include-project']);

  if (args.apply) {
    const { applied, overridesPath, project, overridesMerged } = await runApply({ projectDir, include, projectLib });
    const lines = applied.map((a) => `${a.name}@${a.version} → ${a.fork}（插入 ${a.insertions.caseInserted} case / ${a.insertions.orInserted} or / ${a.insertions.exprDuplicated} expr，改 ${a.filesChanged} 文件）`);
    if (overridesMerged.length) {
      lines.push(`overrides 合并：从 pubspec.yaml 抄入 ${overridesMerged.join(', ')}（pubspec_overrides.yaml 会整体替换 dependency_overrides，漏抄即丢约束）`);
    }
    if (project && project.filesChanged.length) lines.push(`工程 lib/：改 ${project.filesChanged.length} 文件，插入 ${project.counts.caseInserted} case / ${project.counts.orInserted} or / ${project.counts.exprDuplicated} expr`);
    return {
      schema: SCHEMA,
      ok: true,
      mode: 'apply',
      projectDir,
      overridesFile: overridesPath,
      applied,
      overridesMerged,
      projectLib: project,
      evidence: lines.length
        ? lines.join('\n')
        : '未发现登记表中的枚举受害者（material_ui/cupertino_ui 未解析或版本低于 brokenFrom），工程 lib/ 也没有 TargetPlatform 穷尽 switch',
    };
  }

  // dry-run：只算计划，不落盘
  const packages = await readPackageConfig(projectDir);
  const registry = [...ENUM_BLOCKERS];
  for (const spec of include) {
    const [name, version] = String(spec).split('@');
    if (name && version) registry.push({ name, brokenFrom: version, evidence: '--include' });
  }
  const plan = [];
  for (const pkg of packages.filter((p) => isEnumBlocked(p.name, p.version, registry))) {
    const libDir = path.join(pkg.rootDir, 'lib');
    const detail = existsSync(libDir) ? await planPatch(libDir) : { files: [], counts: { caseInserted: 0, orInserted: 0, exprDuplicated: 0 }, missingLib: true };
    plan.push({ name: pkg.name, version: pkg.version, source: pkg.rootDir, ...detail });
  }
  const projectPlan = projectLib ? await planProjectLib(projectDir) : null;
  const lines = plan.map((p) => `${p.name}@${p.version}: ${p.files.length} 文件待补`);
  if (projectPlan && projectPlan.files.length) lines.push(`工程 lib/：${projectPlan.files.length} 文件待补（${projectPlan.files.map((f) => f.file).join('、')}）`);
  return {
    schema: SCHEMA,
    ok: true,
    mode: 'plan',
    projectDir,
    packageCount: packages.length,
    watched: packages.filter((x) => ENUM_BLOCKERS.some((e) => e.name === x.name)).map((x) => `${x.name}@${x.version}`),
    plan,
    projectLib: projectPlan,
    evidence: lines.length ? lines.join('\n') : '无登记受害者',
  };
}

// ★ 只在作为 CLI 直接执行时跑 main：本模块的 applyPathOverride / mergeUpstreamOverrides
//   被其它算子 import 复用；无条件执行会解析对方的 --self-test 参数并打印本脚本结果。
if (isCliEntry(import.meta.url)) {
  main('patch_enum_dep', async () => {
    const args = parseArgs();
    if (args['self-test']) { emit(await runSelfTest()); return; }
    const result = await runCli(args);
    emit(result, { exitCode: result.ok ? 0 : 1 });
  });
}
