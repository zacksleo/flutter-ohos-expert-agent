#!/usr/bin/env node
/**
 * patch_material_api_rename.mjs — 阶段 4 修复算子：Material 主题类改名（SDK 漂移）
 *
 * 存在的理由（l3_gallery 实测 2026-11-27，Flutter 3.50）：
 *   Flutter 3.29 起 `BottomAppBarTheme` 更名为 `BottomAppBarThemeData`
 *   （构造调用不再接受旧类名，`ThemeData.bottomAppBarTheme` 的类型参数也换成了新类）。
 *   老工程在 3.50 上 analyze 出 3 条
 *   `The argument type 'BottomAppBarTheme' can't be assigned to the parameter type
 *    'BottomAppBarThemeData?'` + 1 条 const 列表连带错误。
 *   这属于 SDK 版本漂移，与鸿蒙无关；但会让 G6（迁移前可分析）卡死。
 *
 * 设计约束：
 *   · 规则表**只收已实测过的改名**，每条带 `since` 与判别依据；不做模糊替换。
 *   · 只替换构造调用（`ClassName(` / `const ClassName(`），不改类型注解里的旧名 ——
 *     旧名在新 SDK 里可能仍作为 typedef 存在，乱改注解会制造新的编译错误。
 *   · 幂等：已是新名的位置一个字节不改。
 *
 * 用法：
 *   node patch_material_api_rename.mjs --project <dir>
 *   node patch_material_api_rename.mjs --project <dir> --apply
 *   node patch_material_api_rename.mjs --self-test
 */

import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  emit, isDir, main, parseArgs, readText, walk, writeJson, isCliEntry,
} from './shared/utils.mjs';
import { recordProvenance } from './patch_ohos.mjs';
import { maskDart } from './patch_platform_gate.mjs';

export const SCHEMA = 'flutter-ohos-expert/material-api-rename@1';

/** 已实测的改名规则。新增必须带 since + evidence，否则不许并入。 */
export const RENAME_RULES = [
  {
    id: 'bottom-app-bar-theme-data',
    from: 'BottomAppBarTheme',
    to: 'BottomAppBarThemeData',
    since: '3.29',
    // 判别依据：3.50 上 analyze 报 argument_type_not_assignable，目标类型是 BottomAppBarThemeData?
    why: 'Flutter 3.29 起 BottomAppBarTheme 更名 BottomAppBarThemeData，ThemeData.bottomAppBarTheme 改收新类型',
  },
];

/**
 * 纯函数：只改构造调用。返回改动与逐行命中，便于复核。
 *
 * ★ 匹配跑在 maskDart 的掩码文本上（issue #8）：字符串字面量与行内尾注释里的
 *   旧类名不得被改写 —— 那是运行期文案/注释，不是构造调用。掩码保留长度与换行，
 *   命中位置可直接回填原文；计数也只按真实构造调用计，不再被文案虚高。
 */
export function applyRenames(source, rules = RENAME_RULES) {
  const text = String(source);
  const lines = text.split('\n');
  const maskedLines = maskDart(text).split('\n');
  const hits = [];
  const out = lines.map((line, idx) => {
    const masked = maskedLines[idx] ?? '';
    const edits = [];
    for (const r of rules) {
      const re = new RegExp(`(\\b(?:const\\s+)?)${r.from}\\(`, 'g');
      for (const m of masked.matchAll(re)) {
        const start = m.index + m[1].length;
        const end = start + r.from.length;
        // 防御：掩码只把非代码字符改成空格，代码位必须与原文字面一致才改
        if (line.slice(start, end) !== r.from) continue;
        edits.push({ start, end, rule: r.id, from: `${m[1]}${r.from}(`, to: `${m[1]}${r.to}(`, spliceTo: r.to });
      }
    }
    if (!edits.length) return line;
    // 从右往左替换，避免前序替换改变后序偏移
    edits.sort((a, b) => b.start - a.start);
    let next = line;
    for (const e of edits) {
      hits.push({ line: idx + 1, rule: e.rule, from: e.from, to: e.to });
      next = next.slice(0, e.start) + e.spliceTo + next.slice(e.end);
    }
    return next;
  });
  return { text: out.join('\n'), hits, count: hits.length };
}

export async function planPatch(projectDir) {
  const libDir = path.join(projectDir, 'lib');
  if (!(await isDir(libDir))) return { ok: false, error: { code: 'NO_LIB', message: `${libDir} 不存在` } };
  const files = [];
  for (const f of await walk(libDir)) {
    if (!f.endsWith('.dart')) continue;
    const abs = path.isAbsolute(f) ? f : path.join(libDir, f);
    const src = (await readText(abs)) ?? '';
    const r = applyRenames(src);
    if (r.count === 0) continue;
    files.push({ file: path.relative(projectDir, abs), count: r.count, hits: r.hits, text: r.text });
  }
  const total = files.reduce((n, f) => n + f.count, 0);
  return {
    ok: true,
    files,
    totalReplacements: total,
    gate: {
      open: true,
      reason: total === 0 ? '没有命中任何规则，无需修补' : `${files.length} 个文件共 ${total} 处构造调用`,
    },
  };
}

export async function runSelfTest() {
  const results = [];
  const push = (id, name, pass, got) => results.push({ id, name, pass, got });

  const src = [
    'ThemeData(',
    '  bottomAppBarTheme: BottomAppBarTheme(color: c),',
    '  other: const BottomAppBarTheme(color: c),',
    '  // BottomAppBarTheme(color: c) 注释不该改',
    '  keep:  BottomAppBarThemeData(color: c),',
    ')',
  ].join('\n');
  const r = applyRenames(src);
  push('M1', '构造调用（含 const）改写，注释与已是新名的位置不动',
    r.count === 2
    && r.text.includes('bottomAppBarTheme: BottomAppBarThemeData(color: c),')
    && r.text.includes('other: const BottomAppBarThemeData(color: c),')
    && r.text.includes('// BottomAppBarTheme(color: c) 注释不该改')
    && r.text.includes('keep:  BottomAppBarThemeData(color: c),'),
    JSON.stringify({ count: r.count }));

  const again = applyRenames(r.text);
  push('M2', '（负向/幂等）二次跑 count=0 且逐字节不变',
    again.count === 0 && again.text === r.text, JSON.stringify({ count: again.count }));

  const typed = applyRenames('final BottomAppBarTheme? t = null;');
  push('M3', '（负向）类型注解里的旧名不改 —— 只动构造调用',
    typed.count === 0 && typed.text === 'final BottomAppBarTheme? t = null;', typed.text);

  push('M4', '规则表每条都带 since 与 why（新增改名必须可追溯）',
    RENAME_RULES.every((x) => x.since && x.why && x.from && x.to), JSON.stringify(RENAME_RULES.map((x) => x.id)));

  // ★ issue #8：字符串字面量与行内尾注释不是构造调用，不得改写；计数不得虚高。
  const literalSrc = [
    "final tip = '请改用 BottomAppBarTheme(color: c) 配置底栏主题'; // 旧类名 BottomAppBarTheme(color: c)",
    'final w = BottomAppBarTheme(color: c);',
  ].join('\n');
  const rlit = applyRenames(literalSrc);
  push('M5', '字符串字面量与行内尾注释不得改写，totalReplacements 只计真实构造调用',
    rlit.count === 1
    && rlit.text.includes("final tip = '请改用 BottomAppBarTheme(color: c) 配置底栏主题'; // 旧类名 BottomAppBarTheme(color: c)")
    && rlit.text.includes('final w = BottomAppBarThemeData(color: c);'),
    JSON.stringify({ count: rlit.count, text: rlit.text }));

  const rawStr = applyRenames("const s = r'BottomAppBarTheme(';");
  push('M6', '（负向）raw 字符串里的构造样式不得改写', rawStr.count === 0 && rawStr.text === "const s = r'BottomAppBarTheme(';",
    JSON.stringify({ count: rawStr.count, text: rawStr.text }));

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
    await main('patch-material-api-rename', async () => {
      const args = parseArgs();
      const projectDir = path.resolve(args.project ?? '.');
      const apply = args.apply === true;
      const plan = await planPatch(projectDir);
      if (!plan.ok) {
        await emit({ schema: SCHEMA, ok: false, ...plan }, { exitCode: 2 });
        return 2;
      }
      if (apply && plan.totalReplacements > 0) {
        const written = [];
        for (const f of plan.files) {
          await writeFile(path.join(projectDir, f.file), f.text, 'utf8');
          written.push({
            path: f.file.split(path.sep).join('/'),
            by: 'material-api-rename',
            sha256: createHash('sha256').update(f.text, 'utf8').digest('hex'),
          });
        }
        const outPath = path.join(projectDir, '.flutter-ohos', 'material-api-rename.json');
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeJson(outPath, {
          schema: SCHEMA,
          files: plan.files.map((f) => ({ file: f.file, count: f.count, hits: f.hits })),
          totalReplacements: plan.totalReplacements,
          rules: RENAME_RULES.map((r) => ({ id: r.id, since: r.since })),
          patchedAt: new Date().toISOString(),
        });
        // ★ 不登记 provenance 会被 eval 记成人工修复（l3_gallery 实测）。
        if (written.length) {
          await recordProvenance(projectDir, '.flutter-ohos', [
            ...written,
            { path: '.flutter-ohos/material-api-rename.json', by: 'material-api-rename' },
          ]);
        }
      }
      await emit({
        schema: SCHEMA,
        ok: true,
        dryRun: !apply,
        totalReplacements: plan.totalReplacements,
        files: plan.files.map((f) => ({ file: f.file, count: f.count })),
        rules: RENAME_RULES.map((r) => ({ id: r.id, from: r.from, to: r.to, since: r.since })),
        gate: plan.gate,
        evidence: plan.totalReplacements
          ? plan.files.map((f) => `${f.file}: ${f.count} 处`).concat(apply ? ['已落盘'] : ['dry-run，未写入'])
          : ['无命中'],
      }, { exitCode: 0 });
      return 0;
    });
  }
}
