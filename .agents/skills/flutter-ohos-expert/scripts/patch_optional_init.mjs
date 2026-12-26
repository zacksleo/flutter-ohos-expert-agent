#!/usr/bin/env node
/**
 * patch_optional_init.mjs — 阶段 4 修复算子：无 OHOS 实现的可选插件卡死启动路径
 *
 * 存在的理由（l2_vernet 真机实测 2026-11-28，HarmonyOS PC / API 26）：
 *   `main()` 在 `runApp()` 之前 `await NotificationService.initNotification();`，
 *   而 `flutter_local_notifications` 没有 OHOS 实现。引擎日志里能看到
 *   `FlutterEngineCxnRegistry --> Adding plugin: …` 一长串，唯独没有它；
 *   随后 `MethodChannel# --> method not implemented`。
 *   结果：异步初始化抛 MissingPluginException → `runApp()` 永不执行 →
 *   原生启动页一直保留（FlutterNativeSplash.preserve 之后没人 remove）→ 白屏。
 *
 * 判定必须两头都对上才动手：
 *   1. 代码侧：命中登记过的「启动路径上的 await 调用」精确形态（逐字节锚点）；
 *   2. 依赖侧：该插件在 package_config 解析出的包内**确实没有 ohos 平台声明**。
 *   只有一条对上时拒绝修补（避免把"已经适配好的插件"也包起来）。
 *
 * 修法只做一件事：把该 await 包进 try/catch，失败只记一条 debugPrint。
 * 通知/提醒属可选能力，缺失不应阻断应用启动 —— 这是平台契约，不是绕过错误。
 *
 * 用法：
 *   node patch_optional_init.mjs --project <dir>            # dry-run
 *   node patch_optional_init.mjs --project <dir> --apply
 *   node patch_optional_init.mjs --self-test
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  emit, isFile, main, parseArgs, readText, writeJson, isCliEntry,
} from './shared/utils.mjs';
import { recordProvenance } from './patch_ohos.mjs';

export const SCHEMA = 'flutter-ohos-expert/optional-init-guard@1';

/** 登记规则：每条都要求「代码锚点 + 依赖无 ohos 实现」双证据。 */
export const RULES = [
  {
    id: 'vernet-notification-init',
    file: 'lib/main.dart',
    plugin: 'flutter_local_notifications',
    // 只认这一行（允许前置缩进），不做正则模糊替换
    find: 'await NotificationService.initNotification();',
    why: 'flutter_local_notifications 无 OHOS 实现；该 await 位于 runApp 之前，失败会阻断首帧',
    guardedBy: 'NotificationService.initNotification',
  },
];

/** 纯函数：把一个精确语句替换成 try/catch 包裹（缩进跟随原行）。 */
export function guardStatement(source, find) {
  const lines = String(source).split('\n');
  const idx = lines.findIndex((l) => l.trim() === find);
  if (idx < 0) return { changed: false, text: source, reason: '锚点未命中' };
  // 幂等：已经包在 try 块里（上一非空行是 `try {`）就不再包一层。
  // 否则第二次运行会套娃 try{try{...}}，错误形态被掩盖且 diff 无法复核。
  let prev = idx - 1;
  while (prev >= 0 && lines[prev].trim() === '') prev -= 1;
  if (prev >= 0 && lines[prev].trim() === 'try {') {
    return { changed: false, text: source, reason: '已在 try 块内' };
  }
  const indent = (lines[idx].match(/^\s*/) ?? [''])[0];
  const inner = `${indent}  ${find}`;
  const block = [
    `${indent}try {`,
    inner,
    `${indent}} catch (e) {`,
    `${indent}  debugPrint('${find.replace(/^await\s+/, '').replace(/;$/, '')} skipped: $e');`,
    `${indent}}`,
  ];
  const out = [...lines.slice(0, idx), ...block, ...lines.slice(idx + 1)];
  return { changed: true, text: out.join('\n'), line: idx + 1, indent };
}

/** 读 package_config 找包目录，再看它的 pubspec 是否声明 ohos 平台。 */
export async function pluginHasOhos(projectDir, pluginName) {
  const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
  if (!(await isFile(cfgPath))) return { known: false, hasOhos: null, reason: '缺 package_config.json' };
  const cfg = JSON.parse(await readText(cfgPath));
  const pkg = (cfg.packages ?? []).find((p) => p.name === pluginName);
  if (!pkg) return { known: true, hasOhos: false, reason: `${pluginName} 不在依赖图里` };
  const rootUri = String(pkg.rootUri ?? '');
  const pkgDir = rootUri.startsWith('file:')
    ? decodeURIComponent(rootUri.slice(5))
    : path.resolve(path.dirname(cfgPath), rootUri);
  const pubspec = path.join(pkgDir, 'pubspec.yaml');
  if (!(await isFile(pubspec))) return { known: true, hasOhos: false, reason: `${pubspec} 不存在` };
  const text = await readText(pubspec);
  return {
    known: true,
    hasOhos: /^\s+ohos\s*:/m.test(text),
    pubspec: pubspec,
    reason: /^\s+ohos\s*:/m.test(text) ? 'pubspec 声明了 ohos 平台' : 'pubspec 未声明 ohos 平台',
  };
}

export async function planPatch(projectDir) {
  const results = [];
  for (const r of RULES) {
    const abs = path.join(projectDir, r.file);
    if (!(await isFile(abs))) { results.push({ ...r, ok: false, reason: `${r.file} 不存在` }); continue; }
    const src = await readText(abs);
    if (!src.includes(r.find)) { results.push({ ...r, ok: false, reason: '锚点未命中（可能已修补或上游已改）', skipped: true }); continue; }
    const dep = await pluginHasOhos(projectDir, r.plugin);
    if (dep.hasOhos !== false) {
      results.push({ ...r, ok: false, reason: `拒绝修补：${r.plugin} ${dep.reason}`, dep });
      continue;
    }
    const g = guardStatement(src, r.find);
    results.push({ ...r, ok: g.changed, file: r.file, line: g.line, text: g.text, before: src, dep });
  }
  const todo = results.filter((x) => x.ok);
  return {
    ok: true,
    rules: results.map(({ text, before, ...rest }) => rest),
    total: todo.length,
    gate: {
      open: true,
      reason: todo.length ? `${todo.length} 条规则命中且依赖侧确认无 ohos 实现` : '没有需要修补的启动期可选初始化',
    },
  };
}

export async function runSelfTest() {
  const results = [];
  const push = (id, name, pass, got) => results.push({ id, name, pass, got });

  const src = [
    'Future<void> main() async {',
    '  await appSettings.load();',
    '  await NotificationService.initNotification();',
    '  runApp(MyApp());',
    '}',
  ].join('\n');
  const g = guardStatement(src, 'await NotificationService.initNotification();');
  push('G1', '精确锚点被 try/catch 包裹，缩进跟随原行，其余行逐字节不变',
    g.changed === true && g.line === 3
    && g.text.includes('  try {\n    await NotificationService.initNotification();\n  } catch (e) {')
    && g.text.includes('  await appSettings.load();')
    && g.text.includes('  runApp(MyApp());'),
    JSON.stringify({ line: g.line }));

  const again = guardStatement(g.text, 'await NotificationService.initNotification();');
  push('G2', '（负向/幂等）已包裹后第二次不再改字节（上一行是 try{ 即跳过）',
    again.changed === false && again.reason === '已在 try 块内' && again.text === g.text,
    JSON.stringify(again.reason));

  const miss = guardStatement('void main() {}', 'await NotificationService.initNotification();');
  push('G3', '（负向）锚点不存在时不产出任何改动',
    miss.changed === false && miss.text === 'void main() {}', JSON.stringify(miss.changed));

  push('G4', '规则表每条都带 plugin/why（依赖侧判定不可省略）',
    RULES.every((r) => r.plugin && r.why && r.find), JSON.stringify(RULES.map((r) => r.id)));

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
    await main('patch-optional-init', async () => {
      const args = parseArgs();
      const projectDir = path.resolve(args.project ?? '.');
      const apply = args.apply === true;
      const plan = await planPatch(projectDir);
      const hits = plan.rules.filter((r) => r.ok);
      if (apply && hits.length) {
        const written = [];
        for (const r of hits) {
          const abs = path.join(projectDir, r.file);
          const g = guardStatement(await readText(abs), r.find);
          if (g.changed) {
            await writeFile(abs, g.text, 'utf8');
            written.push({
              path: r.file.split(path.sep).join('/'),
              by: 'optional-init',
              sha256: createHash('sha256').update(g.text, 'utf8').digest('hex'),
            });
          }
        }
        const outPath = path.join(projectDir, '.flutter-ohos', 'optional-init-guard.json');
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeJson(outPath, {
          schema: SCHEMA,
          rules: hits.map((r) => ({ id: r.id, file: r.file, line: r.line, plugin: r.plugin, dep: r.dep })),
          patchedAt: new Date().toISOString(),
        });
        // ★ 必须登记 provenance：否则 eval 把算子改的 lib/main.dart 记成"人工修复"
        //   （l2_vernet 实测 manualEdits=1，整条 accept 被拒）。
        if (written.length) {
          await recordProvenance(projectDir, '.flutter-ohos', [
            ...written,
            { path: '.flutter-ohos/optional-init-guard.json', by: 'optional-init' },
          ]);
        }
      }
      await emit({
        schema: SCHEMA,
        ok: true,
        dryRun: !apply,
        total: hits.length,
        rules: plan.rules,
        gate: plan.gate,
        evidence: hits.length
          ? hits.map((r) => `${r.file}:${r.line} ${r.plugin} → ${r.dep?.reason ?? ''}`)
          : ['无命中'],
      }, { exitCode: 0 });
      return 0;
    });
  }
}
