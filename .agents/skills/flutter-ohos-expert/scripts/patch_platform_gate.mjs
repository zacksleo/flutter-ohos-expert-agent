#!/usr/bin/env node
/**
 * patch_platform_gate.mjs — 阶段 4 修复算子：桌面平台门禁补 ohos
 *
 * 存在的理由（真机实测，不是推测）：
 *   `leoafarias/sidekick` 的 `lib/main.dart` 在启动末尾写：
 *
 *     if (!(Platform.isWindows || Platform.isLinux || Platform.isMacOS)) {
 *       exit(0);
 *     }
 *     runApp(...)
 *
 *   OHOS 版 Dart SDK 的 `Platform` 已提供 `isOhos`（`operatingSystem == "ohos"`），
 *   但这个门禁仍把鸿蒙判成"不支持"，于是插件初始化完就 `exit(0)`，`runApp` 永远
 *   不执行。真机表现：进程被 Ability 托管存活，V5 进程存活通过，截图也可能有窗口，
 *   但控件树只有测试起始页 —— 纯看进程/截图会把"根本没进业务 UI"判成通过。
 *   诊断探针原始输出：`have:Test starting...`。
 *
 * 判据（为什么只改这么窄的一类）：
 *   · 只认 **否定式平台白名单 + 立即 exit**：
 *       A `if (!(Platform.isA || Platform.isB ...)) { exit(...) }`
 *       B `if (!Platform.isA && !Platform.isB ...) { exit(...) }`
 *     白名单至少两个平台。单平台判断（`if (!Platform.isWindows)`）可能是
 *     "Windows 专有功能"而不是整机门禁，不能一概把 ohos 塞进去。
 *   · 只改 **条件表达式**：A 在右括号前插 ` || Platform.isOhos`，
 *     B 在末尾追加 ` && !Platform.isOhos`。函数体、import、其它逻辑一个字节不动。
 *   · 字符串与注释先被掩码再匹配：注释里写 `Platform.isWindows` 不误伤；
 *     插回原文时按偏移量定位，逐字节可复核。
 *   · 只在工程 `lib/` 内扫描：不碰 pub cache、不碰插件、不碰测试目录。
 *   · 幂等：条件里已有 `Platform.isOhos` 时不再插入。
 *
 * 为什么不是"改业务判断"：`Platform.isOhos` 是 OHOS Flutter 的 SDK 事实，
 * 门禁的语义是"这个桌面应用允许在哪些平台启动"。把 ohos 加进白名单是补全事实，
 * 不是伪造功能；应用在 ohos 上能否真正工作，仍由 build / verify / e2e 三段判定。
 *
 * 用法：
 *   node patch_platform_gate.mjs --project /path/to/app          # 只出计划（默认）
 *   node patch_platform_gate.mjs --project /path/to/app --apply  # 落盘
 *   node patch_platform_gate.mjs --self-test
 */

import path from 'node:path';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import crypto from 'node:crypto';
import { emit, isCliEntry, main, parseArgs, sha1 } from './shared/utils.mjs';
// 富 provenance（sha256 级）由 patch_ohos 提供：它会把相对路径解析到工程根。
import { recordProvenance } from './patch_ohos.mjs';

const SCHEMA = 'flutter-ohos-expert/patch-platform-gate@1';
const STATE_DIR = '.flutter-ohos';
const REPORT_FILE = 'platform-gate-patch.json';
const PROVENANCE_PHASE = 'patch_platform_gate';

/** 参与白名单判定的平台常量（只接受 dart:io Platform 的布尔属性）。 */
const IS = 'Platform\\.is(?:Windows|Linux|MacOS|Android|IOS|Fuchsia|Ohos|BSD)';

/**
 * 把注释与字符串内容替换成空格（保留换行与总长度）。
 *
 * 为什么需要：纯文本正则会把注释里的示例、字符串里的文案当成代码。
 * 掩码后偏移量与原文一一对应，插入点可以直接落回原文。
 * 支持 `//`、`/* *\/`、`'...'`、`"..."`、三引号与 raw 前缀。
 */
export function maskDart(text) {
  const out = text.split('');
  const n = text.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k += 1) {
      if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
    }
  };
  let i = 0;
  while (i < n) {
    // 行注释
    if (text[i] === '/' && text[i + 1] === '/') {
      let j = text.indexOf('\n', i);
      if (j < 0) j = n;
      blank(i, j);
      i = j;
      continue;
    }
    // 块注释
    if (text[i] === '/' && text[i + 1] === '*') {
      let j = text.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      blank(i, j);
      i = j;
      continue;
    }
    // 字符串：允许 r / R 前缀
    const rawPrefix = (text[i] === 'r' || text[i] === 'R')
      && (text[i + 1] === "'" || text[i + 1] === '"')
      && !/[\w$]/.test(text[i - 1] ?? '');
    const s = rawPrefix ? i + 1 : i;
    const q = text[s];
    if (q === "'" || q === '"') {
      const triple = text.startsWith(q.repeat(3), s);
      const delim = triple ? q.repeat(3) : q;
      let j = s + delim.length;
      while (j < n) {
        if (!rawPrefix && text[j] === '\\') { j += 2; continue; }
        if (text.startsWith(delim, j)) { j += delim.length; break; }
        if (!triple && (text[j] === '\n' || text[j] === '\r')) break;
        j += 1;
      }
      blank(i, j);
      i = j;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/** 从条件结束位置找到 if 的语句体（花括号配对；无花括号取到分号）。 */
function ifBodyAt(masked, condEnd) {
  let i = condEnd;
  while (i < masked.length && /\s/.test(masked[i])) i += 1;
  if (masked[i] === ')') i += 1;
  while (i < masked.length && /\s/.test(masked[i])) i += 1;
  if (masked[i] === '{') {
    const start = i;
    let depth = 0;
    for (; i < masked.length; i += 1) {
      if (masked[i] === '{') depth += 1;
      else if (masked[i] === '}') {
        depth -= 1;
        if (depth === 0) return masked.slice(start, i + 1);
      }
    }
    return masked.slice(start);
  }
  const semi = masked.indexOf(';', i);
  return masked.slice(i, semi < 0 ? masked.length : semi + 1);
}

const lineOf = (text, offset) => text.slice(0, offset).split('\n').length;

/**
 * 纯函数：给一段 Dart 源码出补丁计划。
 *
 * @returns {{patches:Array<{line:number,form:string,before:string,after:string,insertAt:number,insertText:string}>,
 *            skipped:Array<{line:number,form:string,reason:string,condition:string}>}}
 */
export function planSourcePatches(text) {
  const masked = maskDart(text);
  const patches = [];
  const skipped = [];
  const seenAt = new Set();

  const consider = (m, form) => {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const condition = m[0];
    // 必须是 `if (` 的完整条件：前面只允许空白
    const before = masked.slice(Math.max(0, start - 64), start);
    if (!/\bif\s*\(\s*$/.test(before)) return;
    const body = ifBodyAt(masked, end);
    const line = lineOf(text, start);
    if (condition.includes('Platform.isOhos')) {
      skipped.push({ line, form, reason: 'already-ohos', condition });
      return;
    }
    if (!/\b(?:exit|Process\.exit)\s*\(/.test(body)) {
      skipped.push({ line, form, reason: 'no-exit-body', condition });
      return;
    }
    if (form === 'negated-disjunction') {
      const closeAt = end - 1; // m 以 `)` 结尾
      patches.push({
        line,
        form,
        condition,
        insertAt: closeAt,
        insertText: ' || Platform.isOhos',
        before: condition,
        after: `${condition.slice(0, -1)} || Platform.isOhos)`,
      });
    } else {
      patches.push({
        line,
        form,
        condition,
        insertAt: end,
        insertText: ' && !Platform.isOhos',
        before: condition,
        after: `${condition} && !Platform.isOhos`,
      });
    }
    seenAt.add(start);
  };

  // A：!(A || B ...)，白名单至少两个平台
  const disjunction = new RegExp(`!\\(\\s*${IS}(?:\\s*\\|\\|\\s*${IS})+\\s*\\)`, 'g');
  for (const m of masked.matchAll(disjunction)) consider(m, 'negated-disjunction');
  // B：!A && !B ...，白名单至少两个平台
  const conjunction = new RegExp(`!${IS}(?:\\s*&&\\s*!${IS})+`, 'g');
  for (const m of masked.matchAll(conjunction)) {
    const start = m.index ?? 0;
    if (seenAt.has(start)) continue;
    consider(m, 'negated-conjunction');
  }

  patches.sort((a, b) => b.insertAt - a.insertAt);
  return { patches, skipped };
}

/** 把补丁按偏移从后往前插入，返回新文本（偏移不受前面插入影响）。 */
export function applySourcePatches(text, patches) {
  let out = text;
  for (const p of [...patches].sort((a, b) => b.insertAt - a.insertAt)) {
    out = out.slice(0, p.insertAt) + p.insertText + out.slice(p.insertAt);
  }
  return out;
}

/** 递归列出工程 lib/ 下的 .dart 文件（跳过生成目录与隐藏目录）。 */
async function listProjectDartFiles(projectDir) {
  const root = path.join(projectDir, 'lib');
  const out = [];
  const walk = async (dir) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === '.dart_tool' || e.name === 'build' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name.endsWith('.dart')) out.push(p);
    }
  };
  await walk(root);
  out.sort();
  return out;
}

/** 计划：只读，不落盘。 */
export async function planProject(projectDir) {
  const files = await listProjectDartFiles(projectDir);
  const hits = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const { patches, skipped } = planSourcePatches(text);
    if (patches.length || skipped.length) {
      hits.push({
        file: path.relative(projectDir, file).split(path.sep).join('/'),
        patches: patches.map(({ insertAt, insertText, ...rest }) => rest),
        skipped,
      });
    }
  }
  return { scannedFiles: files.length, files: hits };
}

/** 落盘：改工程 lib/ 源码，写报告与 provenance。 */
export async function applyProject(projectDir) {
  const files = await listProjectDartFiles(projectDir);
  const changed = [];
  const skippedAll = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const { patches, skipped } = planSourcePatches(text);
    const rel = path.relative(projectDir, file).split(path.sep).join('/');
    for (const sk of skipped) skippedAll.push({ file: rel, ...sk });
    if (!patches.length) continue;
    const next = applySourcePatches(text, patches);
    if (next === text) continue;
    await writeFile(file, next, 'utf8');
    changed.push({
      file: rel,
      sha1Before: sha1(text),
      sha1After: sha1(next),
      sha256After: crypto.createHash('sha256').update(next, 'utf8').digest('hex'),
      patches: patches.map(({ insertAt, insertText, ...rest }) => rest),
      skipped,
    });
  }

  // 幂等重跑时 patches 为空，但 skipped 里会有 already-ohos —— 这是"门禁早已补过"的
  // 唯一证据。把 skipped 汇总进报告，第二轮报告才不是空的、也才能证明"确实重扫过"。
  const alreadyApplied = skippedAll.some((sk) => sk.reason === 'already-ohos');
  const reportAt = path.join(projectDir, STATE_DIR, REPORT_FILE);
  const report = {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    scannedFiles: files.length,
    changedFiles: changed.length,
    insertions: changed.reduce((n, f) => n + f.patches.length, 0),
    alreadyApplied,
    ...(skippedAll.length ? { skipped: skippedAll } : {}),
    files: changed,
  };
  // ★ 无论本轮是否改动都重写报告：幂等重跑（changedFiles=0）若不留新报告，流水线的
  //   "产物新鲜度"校验会把它判成"上一轮遗留、未复制"，于是阶段 pass 却没有归档证据。
  //   always-write 让每轮都产出可复核的本轮报告，alreadyApplied 记录"门禁早已补过"。
  await mkdir(path.join(projectDir, STATE_DIR), { recursive: true });
  await writeFile(reportAt, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  if (changed.length) {
    await recordProvenance(projectDir, STATE_DIR, [
      ...changed.map((f) => ({ path: f.file, by: PROVENANCE_PHASE, sha256: f.sha256After })),
      { path: path.join(STATE_DIR, REPORT_FILE).split(path.sep).join('/'), by: PROVENANCE_PHASE },
    ]);
  }
  return { report, reportAt };
}

async function runCli(args) {
  const projectDir = path.resolve(args.project ?? '.');
  if (!existsSync(projectDir)) throw new Error(`--project 不存在：${projectDir}`);
  if (args.apply) {
    const { report, reportAt } = await applyProject(projectDir);
    const lines = report.files.map((f) => `${f.file}: 第 ${f.patches.map((p) => p.line).join('、')} 行补 Platform.isOhos（${f.patches.map((p) => p.form).join('+')}）`);
    return {
      schema: SCHEMA,
      ok: true,
      mode: 'apply',
      projectDir,
      scannedFiles: report.scannedFiles,
      changedFiles: report.changedFiles,
      insertions: report.insertions,
      alreadyApplied: report.alreadyApplied,
      files: report.files,
      reportAt,
      evidence: lines.length
        ? `${lines.join('\n')}；共扫描 ${report.scannedFiles} 个 lib/*.dart`
        : report.alreadyApplied
          ? `门禁已含 Platform.isOhos（already-ohos），本轮零改动，已重写本轮报告；共扫描 ${report.scannedFiles} 个 lib/*.dart`
          : `未发现"否定式桌面平台白名单 + exit"门禁；共扫描 ${report.scannedFiles} 个 lib/*.dart，未改任何文件`,
    };
  }
  const plan = await planProject(projectDir);
  const actionable = plan.files.filter((f) => f.patches.length);
  const lines = actionable.map((f) => `${f.file}: 第 ${f.patches.map((p) => p.line).join('、')} 行待补`);
  return {
    schema: SCHEMA,
    ok: true,
    mode: 'plan',
    projectDir,
    scannedFiles: plan.scannedFiles,
    files: plan.files,
    evidence: lines.length
      ? `${lines.join('\n')}；共扫描 ${plan.scannedFiles} 个 lib/*.dart（dry-run，未落盘）`
      : `未发现待补门禁；共扫描 ${plan.scannedFiles} 个 lib/*.dart（dry-run，未落盘）`,
  };
}

async function runSelfTest() {
  const cases = [];
  const check = (id, name, pass, got) => cases.push({ id, name, pass, got });

  const sidekick = [
    'Future<void> main() async {',
    '  await init();',
    '  if (!(Platform.isWindows || Platform.isLinux || Platform.isMacOS)) {',
    "    //print('Sidekick is not supported on your platform');",
    '    exit(0);',
    '  }',
    '  runApp(const ProviderScope(child: FvmApp()));',
    '}',
    '',
  ].join('\n');

  // T1 正向：Sidekick 原样门禁被补上 ohos，且只改条件
  {
    const { patches } = planSourcePatches(sidekick);
    const after = applySourcePatches(sidekick, patches);
    check('T1', '正向：!(Windows||Linux||MacOS)+exit 门禁补 Platform.isOhos，runApp 与 body 不动',
      patches.length === 1
      && after.includes('if (!(Platform.isWindows || Platform.isLinux || Platform.isMacOS || Platform.isOhos)) {')
      && after.includes('    exit(0);')
      && after.includes('runApp(const ProviderScope(child: FvmApp()));')
      && after.split('\n').length === sidekick.split('\n').length,
      `patches=${patches.length} line=${patches[0]?.line}`);
  }

  // T2 幂等（负向）：已补过再跑 0 插入、逐字节不变
  {
    const once = applySourcePatches(sidekick, planSourcePatches(sidekick).patches);
    const second = planSourcePatches(once);
    check('T2', '幂等（负向）：第二次 0 插入，文本逐字节不变',
      second.patches.length === 0 && applySourcePatches(once, second.patches) === once,
      `second=${second.patches.length} skipped=${second.skipped.map((s) => s.reason).join(',')}`);
  }

  // T3 注释/字符串不误伤（负向）
  {
    const text = [
      '// if (!(Platform.isWindows || Platform.isLinux || Platform.isMacOS)) exit(1);',
      "const doc = 'if (!(Platform.isWindows || Platform.isLinux || Platform.isMacOS)) exit(1);';",
      'final x = Platform.isWindows ? 1 : 2;',
      'if (Platform.isAndroid) { openSettings(); }',
      '',
    ].join('\n');
    const r = planSourcePatches(text);
    check('T3', '负向：注释/字符串/普通三元/单平台条件都不改',
      r.patches.length === 0 && applySourcePatches(text, r.patches) === text,
      `patches=${r.patches.length} skipped=${r.skipped.length}`);
  }

  // T4 非门禁（没有 exit）不误伤（负向）
  {
    const text = 'if (!(Platform.isWindows || Platform.isLinux)) {\n  print("desktop only banner");\n}\n';
    const r = planSourcePatches(text);
    check('T4', '负向：同为平台白名单但 body 不是 exit 时只报告、不落盘',
      r.patches.length === 0 && r.skipped.length === 1 && r.skipped[0].reason === 'no-exit-body'
      && applySourcePatches(text, r.patches) === text,
      `skipped=${JSON.stringify(r.skipped[0]?.reason)}`);
  }

  // T5 合取形式正向
  {
    const text = 'if (!Platform.isWindows && !Platform.isLinux) {\n  exit(0);\n}\n';
    const r = planSourcePatches(text);
    const after = applySourcePatches(text, r.patches);
    check('T5', '正向：!A && !B 形式追加 && !Platform.isOhos',
      r.patches.length === 1 && after.includes('!Platform.isLinux && !Platform.isOhos')
      && after.includes('  exit(0);'),
      after.replace(/\n/g, '\\n'));
  }

  // T6 单平台白名单不动（负向）：可能是"Windows 专有功能"而不是整机门禁
  {
    const text = 'if (!(Platform.isWindows)) {\n  exit(0);\n}\n';
    const r = planSourcePatches(text);
    check('T6', '负向：单平台白名单不补（避免把 Windows 专有逻辑判成整机门禁）',
      r.patches.length === 0 && applySourcePatches(text, r.patches) === text,
      `patches=${r.patches.length}`);
  }

  // T7 掩码：偏移量与原文一致（长度不变、换行保留）
  {
    const masked = maskDart(sidekick);
    check('T7', '掩码：长度不变、换行数不变、代码段仍可见',
      masked.length === sidekick.length
      && masked.split('\n').length === sidekick.split('\n').length
      && masked.includes('if (!(Platform.isWindows'),
      `len=${masked.length}/${sidekick.length}`);
  }

  // ── 真落盘（临时目录）：只改 lib/、幂等、报告与 provenance 落点 ──
  {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-gate-'));
    try {
      await (await import('node:fs/promises')).mkdir(path.join(root, 'lib', 'src'), { recursive: true });
      await writeFile(path.join(root, 'lib', 'main.dart'), sidekick, 'utf8');
      await writeFile(path.join(root, 'lib', 'src', 'theme.dart'), 'final flag = Platform.isWindows;\n', 'utf8');
      await writeFile(path.join(root, 'other.dart'), sidekick, 'utf8'); // lib/ 之外不得扫到

      const plan = await planProject(root);
      check('T8', '工程计划：只报 lib/main.dart 一处，lib 外文件不扫',
        plan.scannedFiles === 2 && plan.files.filter((f) => f.patches.length).length === 1
        && plan.files.find((f) => f.patches.length).file === 'lib/main.dart',
        `scanned=${plan.scannedFiles} hit=${plan.files.filter((f) => f.patches.length).map((f) => f.file).join(',')}`);

      const first = await applyProject(root);
      const mainAfter = await readFile(path.join(root, 'lib', 'main.dart'), 'utf8');
      const themeAfter = await readFile(path.join(root, 'lib', 'src', 'theme.dart'), 'utf8');
      const outsideAfter = await readFile(path.join(root, 'other.dart'), 'utf8');
      const provText = existsSync(path.join(root, STATE_DIR, 'provenance.json'))
        ? await readFile(path.join(root, STATE_DIR, 'provenance.json'), 'utf8') : '';
      check('T9', '工程落盘：只改 lib/main.dart，其它文件一字节不动，写报告与 provenance',
        first.report.changedFiles === 1
        && mainAfter.includes('|| Platform.isOhos')
        && themeAfter === 'final flag = Platform.isWindows;\n'
        && outsideAfter === sidekick
        && existsSync(path.join(root, STATE_DIR, REPORT_FILE))
        && provText.includes('lib/main.dart') && provText.includes(REPORT_FILE)
        && !provText.includes('other.dart'),
        `changed=${first.report.changedFiles} prov=${provText.includes('lib/main.dart')}`);

      const reportPath = path.join(root, STATE_DIR, REPORT_FILE);
      const gen1 = JSON.parse(await readFile(reportPath, 'utf8')).generatedAt;
      await new Promise((r) => setTimeout(r, 8));
      const second = await applyProject(root);
      const mainAgain = await readFile(path.join(root, 'lib', 'main.dart'), 'utf8');
      check('T10', '工程幂等（负向）：第二次 0 文件改动、逐字节不变',
        second.report.changedFiles === 0 && mainAgain === mainAfter,
        `second=${second.report.changedFiles}`);

      // T11：幂等重跑必须"重写本轮报告"——否则流水线按 mtime 判新鲜度会把报告当上一轮
      //   遗留、不归档，阶段 pass 却没有证据。负向输入=已补过门禁的工程（patches 为空）。
      const report2 = JSON.parse(await readFile(reportPath, 'utf8'));
      check('T11', '幂等重跑（负向）：alreadyApplied=true、报告重写（generatedAt 前进）、skipped 含 already-ohos',
        second.report.alreadyApplied === true
        && report2.alreadyApplied === true
        && report2.changedFiles === 0
        && report2.generatedAt !== gen1 && report2.generatedAt > gen1
        && Array.isArray(report2.skipped)
        && report2.skipped.some((sk) => sk.reason === 'already-ohos'),
        `alreadyApplied=${report2.alreadyApplied} gen=${gen1}->${report2.generatedAt} skipped=${JSON.stringify((report2.skipped || []).map((sk) => sk.reason))}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  return {
    schema: 'flutter-ohos-expert/patch-platform-gate-selftest@1',
    ok: cases.every((c) => c.pass),
    assertions: cases.length,
    pass: cases.filter((c) => c.pass).length,
    fail: cases.filter((c) => !c.pass).length,
    cases,
  };
}

// ★ 只在直接执行时跑 main：maskDart 被 patch_platform_os_alias 复用，
//   无条件 main 会把调用方的 --self-test 参数当自己的。
if (isCliEntry(import.meta.url)) {
  main('patch_platform_gate', async () => {
    const args = parseArgs();
    if (args['self-test']) { emit(await runSelfTest()); return; }
    const result = await runCli(args);
    emit(result, { exitCode: result.ok ? 0 : 1 });
  });
}
