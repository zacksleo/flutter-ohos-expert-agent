#!/usr/bin/env node
/**
 * patch_platform_os_alias.mjs — 阶段 4 修复算子：纯 Dart 包的 OS 别名补丁
 *
 * 存在的理由（真机实测，不是推测）：
 *   `system_info2 4.0.0` 的 `getRawKernelArchitecture()` 对
 *   `switch (Platform.operatingSystem)` 只认 android / linux / macos / windows，
 *   其他平台直接 `notSupportedError()`。OHOS 版 Dart 的
 *   `Platform.operatingSystem == 'ohos'`，于是：
 *
 *     Unsupported operation: Unsupported operating system.
 *     #0 notSupportedError (package:system_info2/src/utils.dart:124)
 *     #1 getRawKernelArchitecture (system_info2/src/platform/kernel.dart:149)
 *     #4 new AppReleasesState (sidekick/src/modules/releases/releases.provider.dart)
 *
 *   Sidekick 的 Explore（Releases）页在 `AppReleasesState` 构造时读
 *   `SysInfo.kernelArchitecture`，provider 直接进入 error 状态，整页空白。
 *   应用代码没有错，错在纯 Dart 包把"Linux 系"写成了白名单。
 *
 * 判据（为什么只改这么窄的一类）：
 *   · 只认**调用方点名**的函数：`--package` + `--function`；
 *     不扫全包、不猜语义。默认表里只有 system_info2 的 kernelArchitecture 链。
 *   · 只在该函数体内的 `switch (Platform.operatingSystem)` 里插入
 *     `case 'ohos':`，位置在第一个 `case 'android':` / `case 'linux':` 之前
 *     （Dart 空 case 贯穿，等价于把 ohos 并进 Linux 系分支）。
 *   · 字符串与注释先掩码再定位，插入按原文偏移量落回，逐字节可复核。
 *   · 幂等：已有 `case 'ohos':` 时 0 插入；二次运行文件逐字节不变。
 *   · 每次 --apply 都从 package_config 指向的源码重新 fork，
 *     结果只由"上游源码 + 本算子"决定，不叠加历史改动。
 *
 * 不变量：
 *   · 只写 `<project>/.flutter-ohos/forks/<pkg>/` 与 `pubspec_overrides.yaml`；
 *     不改 pub cache、不改工程 lib/、不改上游 pubspec.yaml。
 *   · `pubspec_overrides.yaml` 会先补 pubspec.yaml 的 dependency_overrides
 *     （pub 对该文件是整体替换，见 P-208），再写本包的 path 覆盖。
 *
 * 用法：
 *   node patch_platform_os_alias.mjs --project /path/to/app            # 只出计划
 *   node patch_platform_os_alias.mjs --project /path/to/app --apply    # 落盘
 *   node patch_platform_os_alias.mjs --self-test
 */

import path from 'node:path';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  emit, isCliEntry, main, parseArgs, readJson, readText, recordProvenance,
  resolvePackageSourceDir, resolveUpstreamPackageSourceDir, parsePackageConfigMap, writeJson, safeWriteFile,
} from './shared/utils.mjs';
import { maskDart } from './patch_platform_gate.mjs';
import { applyPathOverride, mergeUpstreamOverrides } from './patch_enum_dep.mjs';

const SCHEMA = 'flutter-ohos-expert/patch-platform-os-alias@1';
const STATE_DIR = '.flutter-ohos';
const FORKS_DIR = path.posix.join(STATE_DIR, 'forks');
const OVERRIDES_FILE = 'pubspec_overrides.yaml';
const REPORT_FILE = 'platform-os-alias.json';
const PROVENANCE_PHASE = 'patch_platform_os_alias';

/**
 * 默认已知受害者表。
 *
 * 每条都必须能回答三个问题：哪个包、哪个函数、为什么 ohos 应该并入 Linux 系。
 * 未登记的函数一律不碰 —— 同文件里的其它 switch 可能有不同的主机语义。
 */
export const KNOWN = {
  system_info2: {
    file: 'lib/src/platform/kernel.dart',
    functions: ['getRawKernelArchitecture'],
    why: 'OHOS 的 uname 与 /proc 属 Linux 系；kernelArchitecture 只调用 uname -m，'
      + '与 linux 分支同构。Sidekick 的 Explore 页在构造 AppReleasesState 时调用它。',
  },
};

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从 openBrace 起做括号配对（masked 已把字符串/注释抹成空格）。找不到返回 -1。 */
export function matchBrace(masked, openBrace) {
  let depth = 0;
  for (let i = openBrace; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 在 masked 里找字符串 case 标签，但标签值从原文读取。
 *
 * maskDart 会把字符串内容连同引号一起抹成空格，所以不能直接在 masked 上
 * 匹配带引号的 case 标签 —— 那样连合法代码也找不到。这里只在 masked 上定位
 * case 关键字（注释/字符串里的 case 已被抹掉），再回原文解析标签值。
 * 返回 case 关键字的原文偏移；找不到返回 -1。
 */
function findStringCaseOffset(masked, src, from, to, value) {
  const re = /\bcase\b/g;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(masked)) && m.index < to) {
    const rest = src.slice(m.index, Math.min(to, m.index + 200));
    const cm = /^case\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*:/.exec(rest);
    if (cm && (cm[1] ?? cm[2]) === value) return m.index;
  }
  return -1;
}

/**
 * 在指定函数体内的 `switch (Platform.operatingSystem)` 前插入 `case 'ohos':`。
 * 纯函数：返回 { ok, inserted, reason?, text, line?, indent?, before? }。
 */
export function addOhosCase(text, functionName) {
  const src = String(text ?? '');
  const masked = maskDart(src);
  const fnRe = new RegExp(`\\b${escapeRe(functionName)}\\s*\\(`);
  const fm = fnRe.exec(masked);
  if (!fm) return { ok: false, inserted: false, reason: 'function-not-found', text: src };

  const bodyOpen = masked.indexOf('{', fm.index);
  if (bodyOpen < 0) return { ok: false, inserted: false, reason: 'function-body-not-found', text: src };
  const bodyEnd = matchBrace(masked, bodyOpen);
  if (bodyEnd < 0) return { ok: false, inserted: false, reason: 'function-body-unbalanced', text: src };

  const swRe = /switch\s*\(\s*Platform\.operatingSystem\s*\)\s*\{/g;
  swRe.lastIndex = bodyOpen;
  const sm = swRe.exec(masked);
  if (!sm || sm.index > bodyEnd) {
    return { ok: false, inserted: false, reason: 'platform-switch-not-found', text: src };
  }
  const switchOpen = masked.indexOf('{', sm.index);
  const switchEnd = matchBrace(masked, switchOpen);
  if (switchEnd < 0) return { ok: false, inserted: false, reason: 'switch-unbalanced', text: src };

  if (findStringCaseOffset(masked, src, switchOpen, switchEnd, 'ohos') >= 0) {
    return { ok: true, inserted: false, reason: 'already-patched', text: src };
  }

  let target = -1;
  for (const c of ['android', 'linux']) {
    const i = findStringCaseOffset(masked, src, switchOpen, switchEnd, c);
    if (i > switchOpen && i < switchEnd) { target = i; break; }
  }
  if (target < 0) return { ok: false, inserted: false, reason: 'linux-case-not-found', text: src };

  const lineStart = src.lastIndexOf('\n', target) + 1;
  const indent = (src.slice(lineStart, target).match(/^[ \t]*/) ?? [''])[0];
  const line = indent + "case 'ohos':\n";
  const next = src.slice(0, lineStart) + line + src.slice(lineStart);
  const lineNo = src.slice(0, lineStart).split('\n').length;
  const before = src.slice(lineStart).split('\n')[0];
  return { ok: true, inserted: true, reason: 'inserted', text: next, line: lineNo, indent, before };
}

/** 读包版本（pubspec.yaml 的 version 字段）；读不到返回 null。 */
export function packageVersionOf(pubspecText) {
  const m = /^version\s*:\s*([^\s#]+)/m.exec(String(pubspecText ?? ''));
  return m ? m[1].replace(/['"]/g, '') : null;
}

/** 把一条 path 覆盖合入 overrides 文本（含 P-208 的 upstream 合并）。 */
export function mergeOverrideText(yamlText, pubspecText, name, relPath) {
  const merged = mergeUpstreamOverrides(yamlText, pubspecText);
  const applied = applyPathOverride(merged.text, name, relPath);
  return { text: applied.text, action: applied.action, upstreamAdded: merged.added };
}

/**
 * 包是否真的在工程依赖闭包里。
 *
 * ★ 为什么必须判：resolveUpstreamPackageSourceDir 在 package_config 未命中时会
 *   回退到 pub cache **按名**找包。若不过滤，任何工程（哪怕完全不依赖 system_info2）
 *   都会在 pub cache 里被找到、被 fork、被写进 pubspec_overrides.yaml ——
 *   实测 L4 样板被强行注入一个未使用的 system_info2 覆盖，污染了验收证据。
 *   「能按名找到源码」≠「工程用到它」。
 */
async function isPackageInProject(projectDir, pkg) {
  const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
  const cfgRaw = await readText(cfgPath);
  if (cfgRaw) {
    return parsePackageConfigMap(cfgRaw, path.dirname(cfgPath)).has(pkg);
  }
  // 还没有 package_config（未跑 pub get）：退一步看 pubspec / lock 是否声明。
  const pubspec = (await readText(path.join(projectDir, 'pubspec.yaml'))) ?? '';
  const lock = (await readText(path.join(projectDir, 'pubspec.lock'))) ?? '';
  const re = new RegExp(`(^|\\n)\\s*${pkg.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\s*:`, 'm');
  return re.test(pubspec) || re.test(lock);
}

const PACKAGE_RE = /^[a-z0-9_]+$/;

/**
 * --package 会拼进 `.flutter-ohos/forks/<pkg>`，并且在 --apply 时作为
 * rm(recursive) / cp(recursive) 的目标（CWE-22）。只认 pub 包名字符。
 */
export function assertPackageName(raw) {
  const text = String(raw ?? '');
  if (!PACKAGE_RE.test(text)) {
    throw new Error('--package 只允许 [a-z0-9_]+（pub 包名规则）：' + JSON.stringify(text));
  }
  return text;
}

/**
 * --file 是包内相对路径，会拼进 fork 目录与源包目录。拒绝绝对路径、盘符与 `..` 段。
 */
export function assertRelativeFile(raw) {
  const text = String(raw ?? '');
  if (!text || text.includes('\0') || path.isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text)) {
    throw new Error('--file 必须是包内相对路径：' + JSON.stringify(text));
  }
  const segs = text.split(/[\\/]+/);
  if (segs.includes('..')) throw new Error('--file 不允许 .. 段：' + JSON.stringify(text));
  return text;
}

/**
 * 目标路径必须落在 root 内：rm/cp 之前用它挡住 `../` 逃逸。
 */
export function assertInside(rootDir, target, label = 'path') {
  const root = path.resolve(String(rootDir));
  const abs = path.resolve(String(target));
  const rel = path.relative(root, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(label + ' 逃逸出允许的根目录：' + abs);
  }
  return abs;
}

async function planOne({ projectDir, pkg, version, file, functions }) {
  // 先判依赖成员资格，再做任何解析/叉包
  if (!(await isPackageInProject(projectDir, pkg))) {
    return {
      package: pkg, status: 'not-present', ok: true,
      reason: 'package-not-in-project',
      evidence: { by: 'package-config-membership' },
    };
  }
  // 排除工程自己的 fork：pub get 后 package_config 可能已指向 .flutter-ohos/forks。
  const found = await resolveUpstreamPackageSourceDir(projectDir, pkg, version ?? null);
  if (!found.dir) {
    return {
      package: pkg, status: 'not-present', ok: true,
      reason: 'package-not-in-project', evidence: { by: found.by, version: version ?? null },
    };
  }
  const pubspecPath = path.join(found.dir, 'pubspec.yaml');
  const pubspecText = (await readText(pubspecPath)) ?? '';
  const actual = packageVersionOf(pubspecText);
  if (version && actual && actual !== version) {
    return {
      package: pkg, status: 'version-mismatch', ok: false,
      reason: `登记版本 ${version}，工程实际 ${actual}`,
      evidence: { dir: found.dir, by: found.by, expected: version, actual },
    };
  }
  const rel = file ?? KNOWN[pkg]?.file;
  if (!rel) {
    return { package: pkg, status: 'no-file', ok: false, reason: '未指定 --file，且默认表没有该包', evidence: {} };
  }
  const abs = assertInside(found.dir, path.join(found.dir, rel), '--file');
  if (!existsSync(abs)) {
    return { package: pkg, status: 'file-missing', ok: false, reason: `${rel} 不存在`, evidence: { dir: found.dir } };
  }
  const text = await readFile(abs, 'utf8');
  const targets = (functions && functions.length ? functions : KNOWN[pkg]?.functions) ?? [];
  if (!targets.length) {
    return { package: pkg, status: 'no-function', ok: false, reason: '未指定 --function，且默认表没有该包', evidence: {} };
  }
  const insertions = [];
  let next = text;
  for (const fn of targets) {
    const r = addOhosCase(next, fn);
    if (!r.ok) {
      return {
        package: pkg, status: 'patch-failed', ok: false,
        reason: `${fn}: ${r.reason}`,
        evidence: { dir: found.dir, file: rel, function: fn },
      };
    }
    if (r.inserted) insertions.push({ function: fn, line: r.line, indent: r.indent, before: r.before });
    next = r.text;
  }
  return {
    package: pkg, status: insertions.length ? 'patchable' : 'already-patched', ok: true,
    version: actual ?? version ?? null,
    sourceDir: found.dir, by: found.by, file: rel, functions: targets, insertions,
    sha256Before: sha256(text), sha256After: sha256(next), text, patched: next,
  };
}

export async function runApply({ projectDir, include = null, versionOverride = null }) {
  const pkg = include?.name;
  if (!pkg) throw new Error('--apply 需要 --package <name>（或使用默认表）');
  assertPackageName(pkg);
  const plan = await planOne({
    projectDir, pkg,
    version: versionOverride ?? include.version ?? null,
    file: include.file ?? null,
    functions: include.functions ?? null,
  });
  if (!plan.ok || plan.status === 'not-present') {
    return { plan, written: [], overridesAction: 'none' };
  }

  const forkRel = path.posix.join(FORKS_DIR, pkg);
  // ★ rm -r 之前必须先证明目标在工程内：--package 已过白名单，这里再兜一层。
  const forkAbs = assertInside(projectDir, path.join(projectDir, forkRel), 'fork 目录');
  await rm(forkAbs, { recursive: true, force: true });
  await mkdir(path.dirname(forkAbs), { recursive: true });
  await cp(plan.sourceDir, forkAbs, { recursive: true, force: true });

  const forkFile = assertInside(projectDir, path.join(forkAbs, plan.file), 'fork 文件');
  if (plan.insertions.length) await safeWriteFile(forkFile, plan.patched, { root: projectDir });

  const overridesPath = path.join(projectDir, OVERRIDES_FILE);
  const yaml = existsSync(overridesPath) ? await readFile(overridesPath, 'utf8') : '';
  const pubspecText = (await readText(path.join(projectDir, 'pubspec.yaml'))) ?? '';
  const merged = mergeOverrideText(yaml, pubspecText, pkg, forkRel);
  if (merged.text !== yaml) await safeWriteFile(overridesPath, merged.text, { root: projectDir });

  const written = plan.insertions.length ? [forkFile, overridesPath] : [overridesPath];
  await recordProvenance(path.join(projectDir, STATE_DIR), PROVENANCE_PHASE, written.map((p) => path.relative(projectDir, p)));
  return {
    plan,
    forkDir: forkRel,
    forkFile: path.relative(projectDir, forkFile),
    written: written.map((p) => path.relative(projectDir, p)),
    overridesAction: merged.action,
    upstreamAdded: merged.upstreamAdded,
  };
}

function evidenceOf(r) {
  const p = r.plan;
  return {
    package: p.package,
    status: p.status,
    version: p.version ?? null,
    resolvedFrom: p.by ?? null,
    file: p.file ?? null,
    functions: p.functions ?? null,
    insertions: p.insertions ?? [],
    sha256: p.sha256After ? { before: p.sha256Before, after: p.sha256After } : null,
    fork: r.forkFile ?? null,
    overridesAction: r.overridesAction,
    upstreamOverridesAdded: r.upstreamAdded ?? [],
  };
}

async function runCli(args) {
  const projectDir = args.project ? path.resolve(args.project) : null;
  const off = String(args.offline ?? '') !== '';
  const include = args.package
    ? {
      name: assertPackageName(args.package),
      version: args.version ? String(args.version) : null,
      file: args.file ? assertRelativeFile(args.file) : null,
      functions: args.function ? [].concat(args.function).map(String) : null,
    }
    : null;

  if (!projectDir) {
    await emit({ schema: SCHEMA, ok: false, error: { message: '需要 --project <dir> [--package <name> --file <rel> --function <name>]' } }, { exitCode: 2 });
    return 2;
  }

  const results = [];
  const targets = include ? [include] : [{ name: 'system_info2', version: null, file: null, functions: null }];
  for (const t of targets) {
    if (args.apply) {
      const r = await runApply({ projectDir, include: t, versionOverride: t.version });
      results.push({ package: t.name, ok: r.plan.ok, evidence: evidenceOf(r), fork: r.forkDir ?? null });
    } else {
      const p = await planOne({
        projectDir, pkg: t.name, version: t.version ?? null,
        file: t.file ?? null, functions: t.functions ?? null,
      });
      results.push({
        package: t.name, ok: p.ok,
        evidence: {
          status: p.status, reason: p.reason ?? null, version: p.version ?? null,
          resolvedFrom: p.by ?? null, file: p.file ?? null, functions: p.functions ?? null,
          insertions: p.insertions ?? [], sha256: p.sha256After ? { before: p.sha256Before, after: p.sha256After } : null,
        },
      });
    }
  }

  const ok = results.every((r) => r.ok);
  const applied = results.filter((r) => r.evidence.status === 'patchable' || r.evidence.status === 'already-patched');
  const payload = {
    schema: SCHEMA,
    ok,
    dryRun: !args.apply,
    project: projectDir,
    packages: results,
    summary: {
      total: results.length,
      patchable: results.filter((r) => r.evidence.status === 'patchable').length,
      alreadyPatched: results.filter((r) => r.evidence.status === 'already-patched').length,
      notPresent: results.filter((r) => r.evidence.status === 'not-present').length,
      failed: results.filter((r) => !r.ok).length,
    },
    note: args.apply ? 'fork 已写入 .flutter-ohos/forks，pubspec_overrides.yaml 已登记 path 覆盖' : 'dry-run：未写任何文件',
  };
  if (args.apply) {
    await writeJson(path.join(projectDir, STATE_DIR, REPORT_FILE), payload);
  }
  await emit(payload, { exitCode: ok ? 0 : 1 });
  return ok ? 0 : 1;
}

async function runSelfTest() {
  const results = [];
  const push = (id, name, pass, got) => results.push({ id, name, pass, got });

  const fixture = `import 'dart:io';

String getRawKernelArchitecture() {
  switch (Platform.operatingSystem) {
    case 'android':
    case 'linux':
    case 'macos':
      return (fluent(exec('uname', ['-m']))..trim()).stringValue;
    case 'windows':
      return 'x64';
    default:
      notSupportedError();
  }
}

int getKernelBitness() {
  switch (Platform.operatingSystem) {
    case 'android':
    case 'linux':
      return 64;
    case 'windows':
      return 64;
    default:
      notSupportedError();
  }
}
`;

  // S1 正例：只改点名函数，case 'ohos' 落在 android 之前
  const a = addOhosCase(fixture, 'getRawKernelArchitecture');
  const firstSwitch = a.text.slice(0, a.text.indexOf('getKernelBitness'));
  push('S1', '函数作用域：只在该函数的 switch 插入 case \'ohos\'，落在 android 之前',
    a.ok && a.inserted && /case 'ohos':\n\s*case 'android':/.test(firstSwitch),
    JSON.stringify({ inserted: a.inserted, line: a.line, indent: a.indent }));

  // S2 负向：同文件另一个函数的 switch 一个字节不动
  const other = fixture.slice(fixture.indexOf('int getKernelBitness'));
  const otherAfter = a.text.slice(a.text.indexOf('int getKernelBitness'));
  push('S2', '局部性（负向）：未点名函数保持逐字节不变',
    otherAfter === other && (otherAfter.match(/case 'ohos'/g) ?? []).length === 0,
    'len=' + otherAfter.length);

  // S3 幂等（负向）：第二次 0 插入且文本逐字节相同
  const b = addOhosCase(a.text, 'getRawKernelArchitecture');
  push('S3', '幂等（负向）：已有 case \'ohos\' 时 unchanged 且逐字节不变',
    b.ok && b.inserted === false && b.text === a.text, b.reason);

  // S4 负向：函数不存在必须拒绝，不许"猜一个 switch 改掉"
  const miss = addOhosCase(fixture, 'noSuchFunction');
  push('S4', '函数不存在：拒绝且不改文本', miss.ok === false && miss.reason === 'function-not-found' && miss.text === fixture, miss.reason);

  // S5 负向：函数存在但没有 Platform.operatingSystem switch 必须拒绝
  const noSwitch = 'String f() {\n  return 1;\n}\n';
  const ns = addOhosCase(noSwitch, 'f');
  push('S5', '无平台 switch：拒绝且不改文本', ns.ok === false && ns.reason === 'platform-switch-not-found' && ns.text === noSwitch, ns.reason);

  // S6 version 解析
  push('S6', '版本解析：pubspec version 去引号', packageVersionOf("name: x\nversion: '4.0.0'\n") === '4.0.0', packageVersionOf('version: 4.0.0'));

  // S7 overrides：先补 upstream 再写 path（P-208）
  const yaml = mergeOverrideText('', 'name: app\ndependency_overrides:\n  intl: ^0.20.2\n', 'system_info2', '.flutter-ohos/forks/system_info2');
  push('S7', 'overrides：upstream 的 intl 与 path 覆盖同时存在，只出现一次 system_info2',
    yaml.text.includes('  intl: ^0.20.2') && yaml.text.includes('    path: .flutter-ohos/forks/system_info2')
    && (yaml.text.match(/^ {2}system_info2:$/gm) ?? []).length === 1,
    yaml.text.replace(/\n/g, '\\n'));

  // S9 负向：注释里的伪 case 不是分支，插入点必须落在真实 switch 内
  const decoy = [
    'String f() {',
    "  // case 'android':",
    '  switch (Platform.operatingSystem) {',
    "    case 'linux':",
    '      return 1;',
    '  }',
    '}',
    '',
  ].join('\n');
  const d = addOhosCase(decoy, 'f');
  push('S9', '遮挡（负向）：注释里的伪 case 不被采信，ohos 仍插在真实 switch 内',
    d.ok && d.inserted && d.text.indexOf("case 'ohos'") > d.text.indexOf('switch'),
    JSON.stringify({ inserted: d.inserted, reason: d.reason }));

  // S10 负向：真实 case 'ohos' 已存在时，即使字符串里有伪 ohos 也判定为已补
  const withOhos = [
    'String f() {',
    "  final s = \"case 'ohos':\";",
    '  switch (Platform.operatingSystem) {',
    "    case 'ohos':",
    "    case 'linux':",
    '      return 1;',
    '  }',
    '}',
    '',
  ].join('\n');
  const wo = addOhosCase(withOhos, 'f');
  push('S10', '幂等（负向）：真实 ohos 分支已存在时不再插入，伪字符串不干扰',
    wo.ok && wo.inserted === false && wo.reason === 'already-patched' && wo.text === withOhos,
    wo.reason);

  // S8 端到端（临时目录）：fork + 覆盖 + provenance 落点
  {
    const root = await mkdtemp(path.join(tmpdir(), 'os-alias-'));
    try {
      const pkgDir = path.join(root, 'cache', 'system_info2-4.0.0');
      await mkdir(path.join(pkgDir, 'lib', 'src', 'platform'), { recursive: true });
      await writeFile(path.join(pkgDir, 'pubspec.yaml'), 'name: system_info2\nversion: 4.0.0\n', 'utf8');
      await writeFile(path.join(pkgDir, 'lib', 'src', 'platform', 'kernel.dart'), fixture, 'utf8');
      await mkdir(path.join(root, '.dart_tool'), { recursive: true });
      await writeFile(path.join(root, '.dart_tool', 'package_config.json'), JSON.stringify({
        configVersion: 2,
        packages: [{ name: 'system_info2', rootUri: `file://${pkgDir}`, packageUri: 'lib/' }],
      }), 'utf8');
      await writeFile(path.join(root, 'pubspec.yaml'), 'name: app\ndependency_overrides:\n  intl: ^0.20.2\n', 'utf8');
      await writeFile(path.join(root, 'pubspec_overrides.yaml'), 'dependency_overrides:\n  intl: ^0.20.2\n', 'utf8');

      const r = await runApply({ projectDir: root, include: { name: 'system_info2', version: '4.0.0', file: null, functions: null } });
      const forked = await readFile(path.join(root, '.flutter-ohos', 'forks', 'system_info2', 'lib', 'src', 'platform', 'kernel.dart'), 'utf8');
      const ov = await readFile(path.join(root, 'pubspec_overrides.yaml'), 'utf8');
      const prov = JSON.parse(await readFile(path.join(root, '.flutter-ohos', 'provenance.json'), 'utf8'));
      push('S8', '端到端：fork 内容已补 ohos，overrides 含 path，provenance 落在 .flutter-ohos/provenance.json',
        r.plan.ok && /case 'ohos':\n\s*case 'android':/.test(forked)
        && ov.includes('path: .flutter-ohos/forks/system_info2')
        && prov.written.some((w) => w.path.includes('forks/system_info2')),
        JSON.stringify({ written: r.written, ov: r.overridesAction }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // S12 负向：工程根本没依赖 system_info2 → 不得叉包、不得写覆盖
  //     （防 resolveUpstreamPackageSourceDir 的 pub-cache 按名回退把无关包强行塞进工程）
  {
    const root = await mkdtemp(path.join(tmpdir(), 'os-alias-absent-'));
    try {
      const cacheDir = path.join(root, 'pub-cache', 'hosted', 'pub.dev', 'system_info2-4.0.0');
      await mkdir(path.join(cacheDir, 'lib', 'src', 'platform'), { recursive: true });
      await writeFile(path.join(cacheDir, 'pubspec.yaml'), 'name: system_info2\nversion: 4.0.0\n', 'utf8');
      await writeFile(path.join(cacheDir, 'lib', 'src', 'platform', 'kernel.dart'), fixture, 'utf8');
      await mkdir(path.join(root, '.dart_tool'), { recursive: true });
      await writeFile(path.join(root, '.dart_tool', 'package_config.json'), JSON.stringify({
        configVersion: 2,
        packages: [{ name: 'app', rootUri: '../', packageUri: 'lib/' }],
      }), 'utf8');
      await writeFile(path.join(root, 'pubspec.yaml'), 'name: app\n', 'utf8');

      const r = await runApply({ projectDir: root, include: { name: 'system_info2', version: '4.0.0', file: null, functions: null } });
      const ovExists = existsSync(path.join(root, 'pubspec_overrides.yaml'));
      const forkExists = existsSync(path.join(root, '.flutter-ohos', 'forks', 'system_info2'));
      push('S12', '负向：工程未依赖 system_info2 时不得叉包/写覆盖（防 pub-cache 按名误命中）',
        r.plan.ok && r.plan.status === 'not-present' && !ovExists && !forkExists,
        JSON.stringify({ status: r.plan.status, ovExists, forkExists, reason: r.plan.reason }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // S11 负向：package_config 已指向 fork 时，上游解析必须回退到 pub cache
  {
    const root = await mkdtemp(path.join(tmpdir(), 'os-alias-up-'));
    try {
      const forkDir = path.join(root, '.flutter-ohos', 'forks', 'system_info2');
      const cacheDir = path.join(root, 'pub-cache', 'hosted', 'pub.dev', 'system_info2-4.0.0');
      await mkdir(forkDir, { recursive: true });
      await mkdir(cacheDir, { recursive: true });
      await mkdir(path.join(root, '.dart_tool'), { recursive: true });
      await writeFile(path.join(root, '.dart_tool', 'package_config.json'), JSON.stringify({
        configVersion: 2,
        packages: [{ name: 'system_info2', rootUri: `file://${forkDir}`, packageUri: 'lib/' }],
      }), 'utf8');
      const up = await resolveUpstreamPackageSourceDir(root, 'system_info2', '4.0.0', {
        pubCache: path.join(root, 'pub-cache'),
      });
      push('S11', '上游解析（负向）：package_config 指向 forks 时回退 pub cache，不复制 fork 到自身',
        up.dir === cacheDir && String(up.by).startsWith('upstream:') && up.isFork === false,
        JSON.stringify({ dir: up.dir, by: up.by }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const failed = results.filter((r) => !r.pass);
  // S13 负向：--package / --file 路径穿越与绝对路径必须拒绝
  {
    const badPkgs = ['../../../../tmp/x', 'a/b', 'a\\b', '../x', 'A-Upper', ''];
    let pkgRejected = 0;
    for (const v of badPkgs) { try { assertPackageName(v); } catch { pkgRejected += 1; } }
    const badFiles = ['../../pubspec.yaml', '/etc/passwd', 'C:\\x\\y', 'a/../../b', ''];
    let fileRejected = 0;
    for (const v of badFiles) { try { assertRelativeFile(v); } catch { fileRejected += 1; } }
    push('S13', '--package/--file 路径穿越与绝对路径必须拒绝（负向）',
      pkgRejected === badPkgs.length && fileRejected === badFiles.length
      && assertPackageName('system_info2') === 'system_info2'
      && assertRelativeFile('lib/system_info.dart') === 'lib/system_info.dart',
      JSON.stringify({ pkgRejected, fileRejected }));
  }

  // S14 负向：rm/cp 目标必须在 projectDir 内
  {
    const root = path.resolve('/home/u/app');
    let esc = 0;
    for (const rel of ['../x', '..\\..\\x', '..\\..\\..\\..\\etc\\passwd']) {
      try { assertInside(root, path.join(root, rel), 'fork'); } catch { esc += 1; }
    }
    const insideOk = assertInside(root, path.join(root, '.flutter-ohos/forks/pkg'), 'fork');
    push('S14', 'runApply 的 fork 目录/文件必须落在 projectDir 内（负向：../ 与绝对路径必须拒绝）',
      esc === 3 && insideOk === path.resolve(root, '.flutter-ohos/forks/pkg'),
      JSON.stringify({ esc, insideOk }));
  }

  const out = { schema: 'flutter-ohos-expert/self-test@1', script: 'patch_platform_os_alias.mjs', ok: failed.length === 0, total: results.length, failed: failed.length, results };
  await emit(out, { exitCode: failed.length ? 1 : 0 });
  return failed.length ? 1 : 0;
}

async function cli() {
  const args = parseArgs();
  if (args['self-test']) return runSelfTest();
  return runCli(args);
}

if (isCliEntry(import.meta.url)) {
  await main('patch-platform-os-alias', cli);
}

export default {
  assertPackageName, assertRelativeFile, assertInside, addOhosCase, matchBrace, packageVersionOf, mergeOverrideText, KNOWN };
