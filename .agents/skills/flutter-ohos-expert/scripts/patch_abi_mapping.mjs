#!/usr/bin/env node
/**
 * 阶段 4 修复算子：`AbiSpecificInteger` 缺 `ohos_arm64` 映射。
 *
 * 现象（l3_smoothapp 实测，HarmonyOS 7 / API 26 / Dart 3.14）：
 *   `flutter build hap --release` 的 AOT 阶段只留一行
 *   `Dart snapshot generator failed with exit code 254`，
 *   hvigor 再包一层 `Error Code: 00308018`；**真正的错**在 `flutter assemble`
 *   的 stdout 里：
 *   `Error: error: AbiSpecificInteger 'Int32' is missing mapping for 'ohos_arm64'.`
 *
 * 根因：OHOS 的 Flutter fork 给 `dart:ffi` 的 `Abi` 枚举多加了 `Abi.ohosArm64`，
 *   而 pub 上的 FFI 包用 `@AbiSpecificIntegerMapping({...})` 给**每一个** Abi 值
 *   写死映射（jni 1.2.1 的 `Int32` 就是这种）。映射表是常量表，缺一个键就是
 *   编译期错误 —— 但错误信息只给类名，不给包名，也不给文件。
 *
 * 为什么不能只靠"换个库"：jni 是 sentry_flutter 10.4 的**直接依赖**，
 *   在 OHOS 上根本用不到 JNI，却会因为常量表被编译进 AOT 而卡死整个 release 构建。
 *   换掉 sentry 是语义改造（丢崩溃上报），不在本算子范围内。
 *
 * 修法：只补一行映射，不改任何 API。
 *   1. 用错误里的**类名**反查声明该类的包（package_config.json 里逐个 lib/ 搜）；
 *   2. 把该包复制到 `<project>/.flutter-ohos/forks/<pkg>/`（不污染 pub cache）；
 *   3. 在 `@AbiSpecificIntegerMapping({...})` 里插入
 *      `Abi.ohosArm64: <与 64 位 ARM 相同的值>,`；
 *   4. 写 `pubspec_overrides.yaml` 的 path 覆盖（并保留工程原有 overrides）。
 *
 * 为什么值取 `linuxArm64` 而不是 `macosArm64`：前者是 32 位 `Int32`，
 *   后者在本包里被特意改成 `Int64()`（注释写着 "Only this is different"）。
 *   取 macos 会把 JNI 的 jint 语义改错 —— 这是"补映射"与"改语义"的分界线。
 *   两个锚点都没有时算子**拒绝动手**（不猜），把判断交回人。
 *
 * 用法：
 *   node scripts/patch_abi_mapping.mjs --project <dir> --class Int32            # dry-run
 *   node scripts/patch_abi_mapping.mjs --project <dir> --class Int32 --apply
 *   node scripts/patch_abi_mapping.mjs --project <dir> --class Int32 --apply --error "<原始报错>"
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import {
  emit,
  isFile,
  parseArgs,
  readJson,
  readText,
  writeJson,
} from './shared/utils.mjs';
import { applyPathOverride, mergeUpstreamOverrides } from './patch_enum_dep.mjs';

const STATE_DIR = '.flutter-ohos';
const FORK_DIR = path.posix.join(STATE_DIR, 'forks');
/** fork 只带编译必需的东西：lib/ + 元数据。test/example/src 是干扰项。 */
// ★ 必须连平台目录一起复制（2026-11-27 真机构建实测）：
//   只复制 lib/pubspec/LICENSE 时，声明了 Android 插件的包（如 jni 1.2.1）在 fork 里
//   找不到 `android/src/main/java/.../JniPlugin.java`，Flutter 直接拒绝构建：
//   "The plugin `jni` doesn't have a main class defined in
//    <project>/.flutter-ohos/forks/jni/android/src/main/java/... — fix the androidPackage
//    entry or move the main class"。补上平台目录后同一工程继续走到 AOT。
//   hook/ 故意不复制：算子只补 ABI 映射，不让 fork 额外触发原生资产构建。
const FORK_COPY = [
  'lib', 'pubspec.yaml', 'LICENSE',
  'android', 'ios', 'macos', 'windows', 'linux', 'web', 'ohos',
];
const SCHEMA = 'flutter-ohos-expert/abi-mapping-patch@1';

/**
 * 在一段源码里给目标类的 `@AbiSpecificIntegerMapping` 补 `ohosArm64`（纯函数）。
 *
 * 返回 { text, inserted, skipped, className, value, anchor, reason }。
 *   · inserted=1 表示这次真的加了一行；
 *   · skipped='already-mapped' 表示已有 ohosArm64（幂等，一个字节都不动）；
 *   · ok=false 的两种情形：目标类不存在 / 找不到可复制的 64 位 ARM 锚点。
 */
export function patchAbiMapping(text, { className } = {}) {
  const src = String(text ?? '');
  const out = { text: src, inserted: 0, skipped: null, className: className ?? null, value: null, anchor: null, ok: false, reason: null };
  if (!className) { out.reason = '缺少类名'; return out; }
  const classRe = new RegExp(`(?:final\\s+)?class\\s+${className}\\s+extends\\s+AbiSpecificInteger\\b`);
  const classHit = classRe.exec(src);
  if (!classHit) { out.reason = `源码里没有 \`class ${className} extends AbiSpecificInteger\``; return out; }
  const mapStart = src.lastIndexOf('@AbiSpecificIntegerMapping', classHit.index);
  if (mapStart < 0) { out.reason = `${className} 的声明前没有 @AbiSpecificIntegerMapping`; return out; }
  const open = src.indexOf('({', mapStart);
  const close = open >= 0 ? src.indexOf('})', open) : -1;
  if (open < 0 || close < 0 || close > classHit.index) {
    out.reason = '@AbiSpecificIntegerMapping 括号不完整（不猜，交回人）';
    return out;
  }
  const block = src.slice(open, close);
  if (/Abi\.ohosArm64\s*:/.test(block)) { out.skipped = 'already-mapped'; out.ok = true; return out; }
  // 只从 64 位 ARM 的既有条目复制值：linuxArm64 优先，其次 androidArm64。
  const pick = (name) => {
    const m = new RegExp(`Abi\\.${name}\\s*:\\s*([^,\\n]+?)\\s*(?:,|$)`).exec(block);
    return m ? { name, value: m[1].trim() } : null;
  };
  const anchor = pick('linuxArm64') ?? pick('androidArm64');
  if (!anchor) {
    out.reason = '映射里既没有 Abi.linuxArm64 也没有 Abi.androidArm64 —— 复制哪个值属于语义决定，算子不猜';
    return out;
  }
  const line = `  Abi.ohosArm64: ${anchor.value},`;
  // 插在 windows* 之前（字母序），没有就插在 macosX64 之后，再没有就插在块尾。
  const lines = block.split('\n');
  const idxOf = (re) => lines.findIndex((l) => re.test(l));
  let at = idxOf(/^\s*Abi\.windows/);
  if (at < 0) {
    const mac = idxOf(/^\s*Abi\.macosX64/);
    at = mac >= 0 ? mac + 1 : lines.length;
  }
  lines.splice(at, 0, line);
  const nextBlock = lines.join('\n');
  out.text = src.slice(0, open) + nextBlock + src.slice(close);
  out.inserted = 1;
  out.value = anchor.value;
  out.anchor = `Abi.${anchor.name}`;
  out.ok = true;
  return out;
}

/** 读 package_config.json → [{name,version,rootDir}]（不 spawn shell）。 */
export async function readPackages(projectDir) {
  const p = path.join(projectDir, '.dart_tool', 'package_config.json');
  if (!existsSync(p)) throw new Error(`缺 ${p}：先跑 flutter pub get`);
  const { value: cfg, error } = await readJson(p);
  if (!cfg) throw new Error(`package_config.json 解析失败：${error}`);
  const base = path.dirname(p);
  const out = [];
  for (const pkg of cfg.packages ?? []) {
    const raw = String(pkg.rootUri ?? '');
    const rootDir = raw.startsWith('file://')
      ? decodeURIComponent(raw.replace('file://', ''))
      : path.resolve(base, raw);
    let version = pkg.version ?? null;
    if (!version) {
      const meta = path.join(rootDir, 'pubspec.yaml');
      if (existsSync(meta)) {
        version = (await readText(meta))?.match(/^version:[ \t]*['"]?([^'"\s]+)['"]?/m)?.[1] ?? null;
      }
    }
    out.push({ name: pkg.name, version, rootDir });
  }
  return out;
}

/** 在包 lib/ 下找声明目标类的文件（只看真实存在的 dart 文件）。 */
export async function findClassDeclarations({ packages, className }) {
  const hits = [];
  const scanned = [];
  for (const pkg of packages) {
    const libDir = path.join(pkg.rootDir, 'lib');
    if (!existsSync(libDir)) continue;
    scanned.push(pkg.name);
    const stack = [libDir];
    while (stack.length) {
      const dir = stack.pop();
      let entries = [];
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { stack.push(p); continue; }
        if (!e.isFile() || !e.name.endsWith('.dart')) continue;
        const text = await readFile(p, 'utf8');
        if (!text.includes('AbiSpecificInteger')) continue;
        if (!new RegExp(`class\\s+${className}\\s+extends\\s+AbiSpecificInteger\\b`).test(text)) continue;
        hits.push({ package: pkg.name, version: pkg.version, rootDir: pkg.rootDir, file: p, relFile: path.relative(pkg.rootDir, p) });
      }
    }
  }
  return { hits, scanned };
}

async function applyToPackage({ projectDir, hit, className, apply }) {
  const forkDir = path.join(projectDir, FORK_DIR, hit.package);
  const relPath = path.posix.join(FORK_DIR, hit.package);
  const marker = path.join(forkDir, '.abi-mapping-patch.json');
  const evidence = [];
  const srcFile = hit.file;
  const original = await readFile(srcFile, 'utf8');
  const plan = patchAbiMapping(original, { className });

  if (!plan.ok) return { ...hit, ok: false, reason: plan.reason, fork: relPath, written: [] };
  if (plan.skipped === 'already-mapped') {
    evidence.push(`${srcFile}: 已有 Abi.ohosArm64 映射，无需改动（幂等）`);
    return { ...hit, ok: true, inserted: 0, skipped: plan.skipped, fork: relPath, written: [] };
  }
  if (!apply) {
    evidence.push(`dry-run：将在 ${hit.relFile} 插入 \`Abi.ohosArm64: ${plan.value},\`（锚点 ${plan.anchor}）`);
    return { ...hit, ok: true, inserted: 1, dryRun: true, fork: relPath, written: [] };
  }

  // 建 fork（只复制编译必需项），在原文件相对路径处落补丁。
  const markerData = existsSync(marker) ? (await readJson(marker)).value ?? null : null;
  const sameSource = markerData && markerData.upstreamVersion === hit.version;
  if (!sameSource) {
    await mkdir(forkDir, { recursive: true });
    for (const entry of FORK_COPY) {
      const from = path.join(hit.rootDir, entry);
      if (!existsSync(from)) continue;
      await cp(from, path.join(forkDir, entry), { recursive: true, force: true });
    }
  }
  const dst = path.join(forkDir, hit.relFile);
  const dstText = (await readText(dst)) ?? null;
  const dstPlan = dstText != null ? patchAbiMapping(dstText, { className }) : null;
  if (dstPlan?.skipped === 'already-mapped') {
    evidence.push(`${path.relative(projectDir, dst)}: fork 里已有 ohosArm64（复用上次补丁）`);
    return { ...hit, ok: true, inserted: 0, skipped: 'already-mapped', fork: relPath, written: [] };
  }
  if (!dstText || !dstPlan?.ok) {
    return { ...hit, ok: false, reason: `fork 内文件不可补：${dstPlan?.reason ?? '文件不存在'}`, fork: relPath, written: [] };
  }
  await writeFile(dst, dstPlan.text, 'utf8');
  evidence.push(`${path.relative(projectDir, dst)}: 插入 \`Abi.ohosArm64: ${dstPlan.value},\`（锚点 ${dstPlan.anchor}）`);
  await writeJson(marker, {
    schema: SCHEMA,
    package: hit.package,
    upstreamVersion: hit.version,
    upstreamSource: hit.rootDir,
    className,
    insertedValue: dstPlan.value,
    anchor: dstPlan.anchor,
    patchedAt: new Date().toISOString(),
    filesChanged: [hit.relFile],
  });
  return { ...hit, ok: true, inserted: 1, value: dstPlan.value, anchor: dstPlan.anchor, fork: relPath, written: [hit.relFile, '.abi-mapping-patch.json'] };
}

async function mainFn() {
  const args = parseArgs();
  if (args['self-test'] === true) return runSelfTest();

  const projectDir = path.resolve(String(args.project ?? args._[0] ?? '.'));
  const className = args.class ? String(args.class) : null;
  const apply = args.apply === true;
  const originalError = args.error ? String(args.error) : null;
  if (!className) {
    await emit({ schema: SCHEMA, ok: false, error: '需要 --class <类名>（从 AOT 报错里抄，如 Int32）' }, { exitCode: 2 });
    return;
  }
  if (!(await isFile(path.join(projectDir, 'pubspec.yaml')))) {
    await emit({ schema: SCHEMA, ok: false, error: `${projectDir} 下没有 pubspec.yaml` }, { exitCode: 2 });
    return;
  }

  const packages = await readPackages(projectDir);
  const { hits, scanned } = await findClassDeclarations({ packages, className });
  const base = {
    schema: SCHEMA,
    projectDir,
    className,
    apply,
    originalError,
    packagesScanned: scanned.length,
  };
  if (hits.length === 0) {
    await emit({
      ...base,
      ok: false,
      error: `在 ${scanned.length} 个包（package_config 里）没找到 class ${className} extends AbiSpecificInteger`,
      nextActions: ['确认类名抄对（AOT 报错只给类名，大小写敏感）', '若是工程自身 lib/ 声明，这类补丁不适用：交回人判断'],
    }, { exitCode: 1 });
    return;
  }
  if (hits.length > 1) {
    await emit({
      ...base,
      ok: false,
      error: `有 ${hits.length} 个包都声明了 ${className}，无法确定改哪个（不猜）`,
      hits: hits.map((h) => ({ package: h.package, version: h.version, file: path.relative(projectDir, h.file) })),
    }, { exitCode: 1 });
    return;
  }

  const hit = hits[0];
  const result = await applyToPackage({ projectDir, hit, className, apply });
  const evidence = [
    `package_config.json → ${hit.package}@${hit.version} = ${hit.rootDir}`,
    `声明文件：${path.relative(projectDir, hit.file)}`,
    originalError ? `AOT 原始报错：${originalError}` : null,
  ].filter(Boolean);

  let overrides = null;
  if (apply && result.ok && result.inserted === 1) {
    const overridesPath = path.join(projectDir, 'pubspec_overrides.yaml');
    let yaml = existsSync(overridesPath) ? await readText(overridesPath) : '';
    const pubspec = await readText(path.join(projectDir, 'pubspec.yaml'));
    const merged = mergeUpstreamOverrides(yaml, pubspec ?? '');
    yaml = merged.text;
    const r = applyPathOverride(yaml, hit.package, result.fork);
    yaml = r.text.endsWith('\n') ? r.text : `${r.text}\n`;
    await writeFile(overridesPath, yaml, 'utf8');
    overrides = { path: 'pubspec_overrides.yaml', action: r.action, mergedUpstream: merged.added };
    evidence.push(`pubspec_overrides.yaml: ${hit.package} → ${result.fork}（${r.action}）`);
  }

  await emit({
    ...base,
    ok: result.ok,
    result: {
      package: hit.package,
      version: hit.version,
      file: path.relative(projectDir, hit.file),
      fork: result.fork,
      inserted: result.inserted ?? 0,
      skipped: result.skipped ?? null,
      value: result.value ?? null,
      anchor: result.anchor ?? null,
      dryRun: result.dryRun === true,
      written: result.written ?? [],
      reason: result.reason ?? null,
    },
    overrides,
    evidence,
    nextActions: result.ok
      ? (apply
        ? ['重跑 flutter pub get 让 path 覆盖生效', '重跑构建；AOT 若报另一个类名，按同样方式再补']
        : ['确认无误后加 --apply 落盘'])
      : ['按 reason 交回人判断：算子只补映射，不替人决定 32/64 位语义'],
  }, { exitCode: result.ok ? 0 : 1 });
  return;
}

export async function runSelfTest() {
  const results = [];
  const push = (id, name, pass, got) => results.push({ id, name, pass: Boolean(pass), got });

  const jniLike = [
    '@AbiSpecificIntegerMapping({',
    '  Abi.androidArm: ffi.Int32(),',
    '  Abi.androidArm64: ffi.Int32(),',
    '  Abi.linuxArm64: ffi.Int32(),',
    '  Abi.macosArm64: Int64(), // <-- Only this is different.',
    '  Abi.macosX64: ffi.Int32(),',
    '  Abi.windowsArm64: ffi.Int32(),',
    '})',
    'final class Int32 extends AbiSpecificInteger {',
    '  const Int32();',
    '}',
    '',
  ].join('\n');

  const a = patchAbiMapping(jniLike, { className: 'Int32' });
  push('A1', '插入 ohosArm64：值取 linuxArm64（ffi.Int32()），位置在 windows 之前',
    a.ok && a.inserted === 1 && a.value === 'ffi.Int32()' && a.anchor === 'Abi.linuxArm64'
    && /Abi\.macosX64: ffi\.Int32\(\),\n  Abi\.ohosArm64: ffi\.Int32\(\),\n  Abi\.windowsArm64/.test(a.text),
    JSON.stringify({ ok: a.ok, value: a.value, anchor: a.anchor }));

  const b = patchAbiMapping(a.text, { className: 'Int32' });
  push('A2', '（负向/幂等）二次跑 skipped=already-mapped 且逐字节不变',
    b.ok && b.inserted === 0 && b.skipped === 'already-mapped' && b.text === a.text,
    JSON.stringify({ inserted: b.inserted, skipped: b.skipped, same: b.text === a.text }));

  const macOnly = jniLike.replace('  Abi.linuxArm64: ffi.Int32(),\n', '');
  const c = patchAbiMapping(macOnly, { className: 'Int32' });
  push('A3', '（负向）缺 linuxArm64 时回落到 androidArm64；只有 macosArm64 时拒绝取值（Int64≠Int32）',
    c.ok && c.anchor === 'Abi.androidArm64'
    && (() => {
      const noArm = patchAbiMapping(
        jniLike.replace('  Abi.linuxArm64: ffi.Int32(),\n', '').replace('  Abi.androidArm64: ffi.Int32(),\n', ''),
        { className: 'Int32' },
      );
      return noArm.ok === false && /不猜/.test(noArm.reason);
    })(),
    JSON.stringify({ anchor: c.anchor, reasonWhenMissing: patchAbiMapping(jniLike.replace(/ {2}Abi\.(linux|android)Arm64: ffi\.Int32\(\),\n/g, ''), { className: 'Int32' }).reason }));

  const other = patchAbiMapping(jniLike, { className: 'Int64' });
  push('A4', '（负向）类名不匹配时必须原样返回且不动字节',
    other.ok === false && other.text === jniLike, JSON.stringify({ ok: other.ok, reason: other.reason }));

  const twoBlocks = `${jniLike}\n@AbiSpecificIntegerMapping({\n  Abi.linuxArm64: ffi.Int64(),\n})\nfinal class Int64 extends AbiSpecificInteger {\n  const Int64();\n}\n`;
  const d = patchAbiMapping(twoBlocks, { className: 'Int64' });
  push('A5', '同名文件里多个映射块：只改目标类，另一个块保持原样',
    d.ok && d.inserted === 1 && d.value === 'ffi.Int64()'
    // 目标块补了 Int64，Int32 块一个字节都没动
    && d.text.includes('  Abi.ohosArm64: ffi.Int64(),')
    && !d.text.includes('Abi.ohosArm64: ffi.Int32()')
    && d.text.includes('  Abi.linuxArm64: ffi.Int32(),')
    && d.text.split('Abi.ohosArm64').length === 2,
    JSON.stringify({ inserted: d.inserted, value: d.value, occurrences: d.text.split('Abi.ohosArm64').length - 1 }));

  const already = jniLike.replace('  Abi.windowsArm64', '  Abi.ohosArm64: ffi.Int32(),\n  Abi.windowsArm64');
  const e = patchAbiMapping(already, { className: 'Int32' });
  push('A6', '（负向）已含 ohosArm64 的映射表必须跳过，不重复插',
    e.ok && e.skipped === 'already-mapped' && e.text === already, JSON.stringify(e.skipped));

  push('A7', 'fork 必须带上包内平台目录（只复制 lib 会让 Android 插件类校验失败）',
    ['lib', 'pubspec.yaml', 'LICENSE', 'android', 'ios', 'macos', 'windows', 'linux', 'web', 'ohos']
      .every((k) => FORK_COPY.includes(k))
    && !FORK_COPY.includes('hook'),
    JSON.stringify(FORK_COPY));

  const failed = results.filter((r) => !r.pass);
  await emit({
    schema: `${SCHEMA}-selftest@1`,
    ok: failed.length === 0,
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    failures: failed.map((r) => r.name),
    results,
  }, { exitCode: failed.length === 0 ? 0 : 1 });
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isCli) mainFn().catch((err) => {
  console.error(JSON.stringify({ schema: SCHEMA, ok: false, error: String(err?.message ?? err) }, null, 2));
  process.exitCode = 2;
});
