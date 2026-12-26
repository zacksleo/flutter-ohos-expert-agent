#!/usr/bin/env node
/**
 * patch_l10n_synthetic.mjs — 阶段 4 修复算子：`flutter_gen` 合成包被移除后的 l10n 断链
 *
 * 存在的理由（l3_gallery 实测 2026-11-27，HarmonyOS PC / API 26 / Flutter 3.50）：
 *   上游把 `l10n.yaml` 的 `synthetic-package` 留给了 SDK 默认行为，代码里 import
 *   `package:flutter_gen/gen_l10n/gallery_localizations.dart`。Flutter 3.29 起不再生成
 *   合成包 `flutter_gen`，于是 `dart analyze lib` 从 0 error 涨到 393 条：
 *     88 条 `Target of URI doesn't exist: 'package:flutter_gen/gen_l10n/...'`
 *     300 条由此级联的 `Undefined class 'GalleryLocalizations'`
 *     3 条 `BottomAppBarTheme` → `BottomAppBarThemeData`（同一代 SDK 改名）
 *     1 条 const 列表连带
 *   这些与鸿蒙无关，但会把「迁移前可分析」这一条闸门卡死。
 *
 * 算子只做两件确定性的事（不做语义改造）：
 *   1. 把 `import/export 'package:flutter_gen/gen_l10n/<file>.dart'`
 *      改写为 `package:<pubspec.name>/l10n/<file>.dart`（默认输出目录 lib/l10n）；
 *   2. 校验目标目录里确实有生成文件（由 `flutter gen-l10n` 产出），缺就拒绝 apply。
 *
 * 不碰 `lib/` 之外的东西，也不改任何 widget/业务逻辑。
 *
 * 用法：
 *   node patch_l10n_synthetic.mjs --project <dir>              # 只出计划
 *   node patch_l10n_synthetic.mjs --project <dir> --apply      # 落盘
 *   node patch_l10n_synthetic.mjs --self-test
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  emit, isDir, isFile, main, parseArgs, readText, run, walk, writeJson, isCliEntry,
} from './shared/utils.mjs';
import { recordProvenance } from './patch_ohos.mjs';

export const SCHEMA = 'flutter-ohos-expert/l10n-synthetic-patch@1';

/**
 * 纯函数：逐行改 import/export 指令。
 *
 * 只认**指令行**（以 import/export 开头，允许前置空白），不做全文替换 ——
 * 注释或字符串里提到 flutter_gen 时不该被改（改了会在 diff 里制造噪声，
 * 也让"改了几处"这个数字不可复核）。
 */
export function rewriteFlutterGenImports(source, { packageName, outDir = 'l10n' }) {
  if (!packageName) throw new Error('packageName 必填');
  const lines = String(source).split('\n');
  let count = 0;
  const out = lines.map((line) => {
    const m = /^(\s*)(import|export)\s+'package:flutter_gen\/gen_l10n\/([A-Za-z0-9_.]+\.dart)'(.*)$/.exec(line);
    if (!m) return line;
    count += 1;
    return `${m[1]}${m[2]} 'package:${packageName}/${outDir}/${m[3]}'${m[4]}`;
  });
  return { text: out.join('\n'), changed: count > 0, count };
}

/** 从 pubspec.yaml 里取 name（只认顶层 `name:`，避免撞上依赖里的同名键）。 */
export function readPackageName(pubspecText) {
  const m = /^name:[ \t]*([A-Za-z0-9_]+)(?:[ \t]+#[^\n]*)?[ \t]*$/m.exec(String(pubspecText));
  return m ? m[1] : null;
}

export async function planPatch(projectDir, { packageName = null, outDir = 'l10n' } = {}) {
  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  if (!(await isFile(pubspecPath))) {
    return { ok: false, error: { code: 'NO_PUBSPEC', message: `${pubspecPath} 不存在` } };
  }
  const pkg = packageName ?? readPackageName(await readText(pubspecPath));
  if (!pkg) {
    return { ok: false, error: { code: 'NO_PACKAGE_NAME', message: 'pubspec.yaml 里找不到顶层 name' } };
  }
  const libDir = path.join(projectDir, 'lib');
  if (!(await isDir(libDir))) {
    return { ok: false, error: { code: 'NO_LIB', message: `${libDir} 不存在` } };
  }
  const files = [];
  for (const f of await walk(libDir)) {
    if (!f.endsWith('.dart')) continue;
    const abs = path.isAbsolute(f) ? f : path.join(libDir, f);
    const src = (await readText(abs)) ?? '';
    if (!src.includes('package:flutter_gen/')) continue;
    const r = rewriteFlutterGenImports(src, { packageName: pkg, outDir });
    if (!r.changed) continue;
    files.push({ file: path.relative(projectDir, abs), replacements: r.count, text: r.text, before: src });
  }
  const genDir = path.join(libDir, outDir);
  const generated = existsSync(genDir)
    ? (await import('node:fs/promises')).readdir(genDir).then((xs) => xs.filter((x) => x.endsWith('.dart')).sort())
    : Promise.resolve([]);
  const outFiles = await generated;
  return {
    ok: true,
    package: pkg,
    outDir,
    files,
    totalReplacements: files.reduce((n, f) => n + f.replacements, 0),
    generatedDir: path.relative(projectDir, genDir),
    generatedFiles: outFiles,
    gate: {
      open: files.length === 0 ? true : outFiles.length > 0,
      reason: files.length === 0
        ? '没有 package:flutter_gen/ 指令，无需修补'
        : (outFiles.length > 0
          ? `${files.length} 个文件共 ${files.reduce((n, f) => n + f.replacements, 0)} 处指令，目标目录已有 ${outFiles.length} 个生成文件`
          : `${genDir} 为空 —— 先跑 flutter gen-l10n，算子不猜目标文件`),
    },
  };
}

export async function runSelfTest() {
  const push = (id, name, pass, got) => results.push({ id, name, pass, got });
  const results = [];

  const src = [
    "import 'package:flutter_gen/gen_l10n/gallery_localizations.dart';",
    "export 'package:flutter_gen/gen_l10n/gallery_localizations_en.dart' show GalleryLocalizationsEn;",
    "// 注释里提到 package:flutter_gen/gen_l10n/x.dart 不该被改",
    "import 'dart:async';",
  ].join('\n');
  const r = rewriteFlutterGenImports(src, { packageName: 'gallery' });
  push('L1', 'import/export 双向改写，注释与普通 import 不动',
    r.count === 2
    && r.text.includes("import 'package:gallery/l10n/gallery_localizations.dart';")
    && r.text.includes("export 'package:gallery/l10n/gallery_localizations_en.dart' show GalleryLocalizationsEn;")
    && r.text.includes("// 注释里提到 package:flutter_gen/gen_l10n/x.dart 不该被改"),
    JSON.stringify({ count: r.count }));

  const again = rewriteFlutterGenImports(r.text, { packageName: 'gallery' });
  push('L2', '（负向/幂等）二次跑 count=0 且逐字节不变',
    again.count === 0 && again.changed === false && again.text === r.text,
    JSON.stringify({ count: again.count }));

  const other = rewriteFlutterGenImports("import 'package:flutter_gen/gen_l10n/app_localizations.dart';", { packageName: 'smooth_app', outDir: 'gen_l10n' });
  push('L3', '包名与输出目录参数生效（不写死 gallery/l10n）',
    other.text === "import 'package:smooth_app/gen_l10n/app_localizations.dart';",
    other.text);

  push('L4', '（负向）缺 packageName 必须抛错，不许静默产出坏 import',
    (() => { try { rewriteFlutterGenImports(src, {}); return false; } catch { return true; } })(),
    'throw');

  push('L5', '顶层 name 解析不吃掉依赖里的 name 键',
    readPackageName('name: gallery\n\ndependencies:\n  foo:\n    name: bar\n') === 'gallery',
    readPackageName('name: gallery\n\ndependencies:\n  foo:\n    name: bar\n'));

  const commentedName = readPackageName('name: gallery # app\n\ndependencies:\n  foo:\n    name: bar\n');
  push('L6', '顶层 name 行末注释不算值；无顶层 name 时依赖内 name 仍不冒充',
    commentedName === 'gallery'
    && readPackageName('dependencies:\n  foo:\n    name: bar\n') === null,
    JSON.stringify({ commentedName, nestedOnly: readPackageName('dependencies:\n  foo:\n    name: bar\n') }));

  const failed = results.filter((x) => !x.pass);
  await emit({
    schema: `${SCHEMA}-selftest@1`,
    ok: failed.length === 0,
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    results,
  }, { exitCode: failed.length === 0 ? 0 : 2 });
}

if (isCliEntry(import.meta.url)) {
  if (process.argv.includes('--self-test')) {
    await runSelfTest();
  } else {
    await main('patch-l10n-synthetic', async () => {
      const args = parseArgs();
      const projectDir = path.resolve(args.project ?? '.');
      const apply = args.apply === true;

      // ★ `--gen`：目标目录为空时先跑 `flutter gen-l10n`。
      //   上游只声明 `generate: true`，生成动作发生在 build 里；而本算子运行在 build 之前，
      //   不先生成就会因为"没有目标文件"拒绝 apply（l3_gallery 实测）。
      let gen = null;
      if (args.gen === true) {
        const probe = await planPatch(projectDir, {
          packageName: args.package ? String(args.package) : null,
          outDir: args['out-dir'] ? String(args['out-dir']) : 'l10n',
        });
        const needGen = probe.ok && probe.totalReplacements > 0 && probe.generatedFiles.length === 0;
        if (needGen) {
          const r = await run('flutter', ['gen-l10n'], { cwd: projectDir, timeoutMs: 180_000 });
          gen = { ran: true, ok: r.ok, exit: r.code ?? null, tail: String(r.stdout || r.stderr || '').trim().slice(-400) };
        } else {
          gen = { ran: false, ok: true, reason: probe.ok ? '已有生成文件或无需修补' : '计划不可用' };
        }
      }

      const plan = await planPatch(projectDir, {
        packageName: args.package ? String(args.package) : null,
        outDir: args['out-dir'] ? String(args['out-dir']) : 'l10n',
      });
      if (!plan.ok) {
        await emit({ schema: SCHEMA, ok: false, ...plan }, { exitCode: 2 });
        return 2;
      }
      const evidence = [];
      if (plan.gate.open && plan.totalReplacements > 0) {
        evidence.push(`package=${plan.package} outDir=${plan.outDir}`);
        for (const f of plan.files) evidence.push(`${f.file}: ${f.replacements} 处`);
        evidence.push(`生成目录 ${plan.generatedDir}: ${plan.generatedFiles.length} 个 dart 文件`);
      }
      if (apply && plan.gate.open) {
        const written = [];
        for (const f of plan.files) {
          await writeFile(path.join(projectDir, f.file), f.text, 'utf8');
          written.push({
            path: f.file.split(path.sep).join('/'),
            by: 'l10n-synthetic',
            sha256: createHash('sha256').update(f.text, 'utf8').digest('hex'),
          });
        }
        const outPath = path.join(projectDir, '.flutter-ohos', 'l10n-synthetic.json');
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeJson(outPath, {
          schema: SCHEMA,
          package: plan.package,
          outDir: plan.outDir,
          files: plan.files.map((f) => ({ file: f.file, replacements: f.replacements })),
          totalReplacements: plan.totalReplacements,
          patchedAt: new Date().toISOString(),
        });
        // ★ 不登记 provenance 会被 eval 记成人工修复（l3_gallery 实测）。
        if (written.length) {
          await recordProvenance(projectDir, '.flutter-ohos', [
            ...written,
            { path: '.flutter-ohos/l10n-synthetic.json', by: 'l10n-synthetic' },
          ]);
        }
        evidence.push(`已写 ${outPath}`);
      } else if (apply) {
        evidence.push('闸门关闭或无需修补，未写任何文件');
      }
      await emit({
        schema: SCHEMA,
        ok: plan.gate.open,
        dryRun: !apply,
        package: plan.package,
        outDir: plan.outDir,
        totalReplacements: plan.totalReplacements,
        files: plan.files.map((f) => ({ file: f.file, replacements: f.replacements })),
        generatedFiles: plan.generatedFiles,
        gen,
        gate: plan.gate,
        evidence,
        nextActions: plan.gate.open
          ? (apply ? ['flutter pub get 后重跑 dart analyze lib 复核 0 error'] : ['确认后加 --apply'])
          : ['先在工程里跑 flutter gen-l10n 产出目标目录'],
      }, { exitCode: plan.gate.open ? 0 : 1 });
      return plan.gate.open ? 0 : 1;
    });
  }
}
