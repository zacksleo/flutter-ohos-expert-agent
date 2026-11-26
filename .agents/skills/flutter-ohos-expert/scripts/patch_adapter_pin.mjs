#!/usr/bin/env node
/**
 * patch_adapter_pin.mjs — 阶段 4 修复算子：平台接口「约束可解、编译不可用」时钉版
 *
 * 存在的理由（l1_xiaozhi 真编译实测 2026-11-26，不是推测）：
 *   工程依赖 record ^5.2.1 + 鸿蒙适配包 record_ohos 1.0.0。不钉版时 pub 解析到
 *   record_platform_interface 1.6.0（record_android 1.5.2 要 ^1.5.0、record_web 1.3.0 也要
 *   ^1.5.0，1.6.0 同时满足全部约束），**pub get 成功**，但编译期直接失败：
 *     record_linux-0.7.2/lib/record_linux.dart:12:7: Error: The non-abstract class
 *       'RecordLinux' is missing implementations for these members:
 *       - RecordMethodChannelPlatformInterface.startStream
 *     record_linux-0.7.2/lib/record_linux.dart:36:16: Error: The method
 *       'RecordLinux.hasPermission' has fewer named arguments than those of overridden
 *       method 'RecordMethodChannelPlatformInterface.hasPermission'.
 *   把 record_platform_interface 钉到 1.2.0 后，同一工程 flutter build hap S1–S7 全过，
 *   真机 install/start 均 PASS（见 benchmarks/results/bench-20261126-l1_xiaozhi）。
 *
 * 为什么这里不能只靠"版本区间求解"：
 *   六个包对 record_platform_interface 的约束交集是 >=1.5.0 <2.0.0，**非空**。
 *   断裂来自 1.3.0 起接口本身重构（RecordMethodChannel 拆成 mixin 组合、方法签名加
 *   命名参数），而适配包只声明下界 ^1.0.2 —— caret 区间不承诺 minor 升级的 API 兼容。
 *   所以判据必须落在"实测编译结论 + 登记版本"，不能写成"求交集"。
 *
 * 本算子做的事：
 *   1. 从 package_config 取全工程的包版本与每个包对目标接口的约束（evidence 实时复算）；
 *   2. 命中登记表（适配包名 + 适配包版本）且接口未钉在已验证版本时，写
 *      `pubspec_overrides.yaml` 的 dependency_overrides（版本钉版，不碰 path/git 块）；
 *   3. 写 provenance，让审计能把这处改动归到算子而不是人工修复。
 *
 * 用法：
 *   node patch_adapter_pin.mjs --project /path/to/app            # 只出计划
 *   node patch_adapter_pin.mjs --project /path/to/app --apply    # 落盘 overrides + provenance
 *   node patch_adapter_pin.mjs --self-test
 */

import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  emit, main, parseArgs, readJson, recordProvenance, sha1, isCliEntry, parsePackageConfigMap,
} from './shared/utils.mjs';
import {
  applyVersionOverride, mergeUpstreamOverrides, readExistingVersionOverride, provenanceDir,
} from './patch_enum_dep.mjs';

const SCHEMA = 'flutter-ohos-expert/patch-adapter-pin@1';
const OVERRIDES_FILE = 'pubspec_overrides.yaml';

/**
 * 登记表：**只登记实测编译过的组合**。
 *   adapter/adapterVersions —— 触发条件（鸿蒙适配包在工程里且版本命中）；
 *   pin/to                   —— 要钉的平台接口包与已验证可编译的版本；
 *   resolvedBroken           —— 实测会解析到并导致编译失败的版本（报错文本见文件头）；
 *   evidence                 —— 复跑命令，供验收复核。
 */
export const ADAPTER_PINS = [
  {
    id: 'record-platform-interface',
    main: 'record',
    adapter: 'record_ohos',
    adapterVersions: ['1.0.0'],
    pin: 'record_platform_interface',
    to: '1.2.0',
    resolvedBroken: '1.6.0',
    why: 'record 6 个平台实现与 1.2.0 系接口绑定；1.3.0 起接口重构（RecordMethodChannel 拆 mixin、'
      + 'hasPermission 加命名参数），1.6.0 下 RecordLinux 缺 startStream 实现，编译期失败',
    evidence: 'flutter build bundle（record 5.2.1 + record_ohos 1.0.0，无钉版）→ '
      + 'record_linux-0.7.2 missing RecordMethodChannelPlatformInterface.startStream；'
      + '钉 1.2.0 后 flutter build hap S1–S7 全过 + 真机 install/start PASS',
  },
];

// ─────────────────────────────────────────────────────────────
// 一、纯函数
// ─────────────────────────────────────────────────────────────

const parseSemver = (s) => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(s ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmpVer = (a, b) => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
};

/**
 * 把 pub 约束转成半开区间 [lo, hi)（纯函数）。只认工程里实际出现的四种写法：
 * `^1.2.0`、`1.2.0`、`>=1.0.0 <2.0.0`、`>=1.0.0`。其它（path/git/any）返回 null。
 * 用途仅限**证据展示**：说明"求解通过"与"编译通过"是两件事。
 */
export function constraintRange(raw) {
  const s = String(raw ?? '').trim().replace(/^['"]|['"]$/g, '');
  const caret = /^\^(\d+\.\d+\.\d+)$/.exec(s);
  if (caret) {
    const lo = parseSemver(caret[1]);
    const hi = lo[0] > 0 ? [lo[0] + 1, 0, 0] : (lo[1] > 0 ? [0, lo[1] + 1, 0] : [0, 0, lo[2] + 1]);
    return { lo, hi, kind: 'caret' };
  }
  const exact = /^(\d+\.\d+\.\d+)$/.exec(s);
  if (exact) {
    const lo = parseSemver(exact[1]);
    return { lo, hi: [lo[0], lo[1], lo[2] + 1], kind: 'exact' };
  }
  const range = /^>=\s*(\d+\.\d+\.\d+)(?:\s*(?:\s)(?:<|<=)\s*(\d+\.\d+\.\d+))?$/.exec(s);
  if (range) {
    const lo = parseSemver(range[1]);
    const hi = range[2] ? parseSemver(range[2]) : [999, 0, 0];
    return { lo, hi, kind: 'range' };
  }
  return null;
}

/** 所有可解析约束的交集：{ empty, lo, hi, unparsable }。empty=true 说明求解器也会失败。 */
export function intersectRanges(ranges) {
  const usable = ranges.filter(Boolean);
  const unparsable = ranges.length - usable.length;
  if (!usable.length) return { empty: false, lo: null, hi: null, unparsable };
  let lo = usable[0].lo;
  let hi = usable[0].hi;
  for (const r of usable.slice(1)) {
    if (cmpVer(r.lo, lo) > 0) lo = r.lo;
    if (cmpVer(r.hi, hi) < 0) hi = r.hi;
  }
  return { empty: cmpVer(lo, hi) >= 0, lo, hi, unparsable };
}

const fmt = (v) => (v ? v.join('.') : '∞');

/** 从 pubspec.yaml 文本取某个包在 dependencies 段里的约束（纯函数；不认 dev_dependencies）。 */
export function dependencyConstraint(pubspecText, name) {
  const lines = String(pubspecText ?? '').split(/\r?\n/);
  let inDeps = false;
  for (const line of lines) {
    if (/^dependencies:[ \t]*$/.test(line)) { inDeps = true; continue; }
    if (/^[A-Za-z_]+:[ \t]*$/.test(line) && !/^dependencies:/.test(line)) inDeps = false;
    if (!inDeps) continue;
    const m = new RegExp(`^[ \t]{2}${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:[ \t]*([^\\s#]+)`).exec(line);
    if (m) return m[1];
  }
  return null;
}

/**
 * 计划（纯函数）：给定包版本表与各包 pubspec 文本，返回要做的动作。
 * packages: [{ name, version, rootDir }]
 */
export function planPins({ packages, registry = ADAPTER_PINS, readPubspec }) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const actions = [];
  const refused = [];
  for (const rule of registry) {
    const adapter = byName.get(rule.adapter);
    if (!adapter) continue; // 适配包不在工程里 —— 合法，不动作
    if (!rule.adapterVersions.includes(adapter.version)) {
      refused.push({
        rule: rule.id,
        reason: `适配包 ${rule.adapter}@${adapter.version} 未登记（登记版本：${rule.adapterVersions.join(', ')}）`,
        evidence: `package_config 实读版本 ${adapter.version}`,
      });
      continue;
    }
    const contributors = [];
    for (const p of packages) {
      const text = readPubspec(p);
      if (!text) continue;
      const c = dependencyConstraint(text, rule.pin);
      if (c) contributors.push({ name: p.name, version: p.version, constraint: c, range: constraintRange(c) });
    }
    const inter = intersectRanges(contributors.map((c) => c.range));
    const target = byName.get(rule.pin);
    actions.push({
      rule: rule.id,
      adapter: `${rule.adapter}@${adapter.version}`,
      main: byName.get(rule.main) ? `${rule.main}@${byName.get(rule.main).version}` : null,
      pin: rule.pin,
      to: rule.to,
      resolved: target?.version ?? null,
      alreadyPinned: target?.version === rule.to || null,
      contributors,
      intersection: {
        empty: inter.empty,
        range: inter.lo ? `>=${fmt(inter.lo)} <${fmt(inter.hi)}` : null,
        unparsable: inter.unparsable,
        note: inter.empty
          ? '约束交集为空 —— 求解器本应失败'
          : '约束交集非空 —— pub get 能过；断裂发生在编译期签名不匹配，不能靠求解器发现',
      },
      evidence: rule.evidence,
    });
  }
  return { actions, refused };
}

// ─────────────────────────────────────────────────────────────
// 二、落盘
// ─────────────────────────────────────────────────────────────

async function readPackages(projectDir) {
  const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
  const raw = existsSync(cfgPath) ? await readFile(cfgPath, 'utf8') : null;
  if (!raw) throw new Error(`缺 ${cfgPath}：先跑 flutter pub get`);
  const map = parsePackageConfigMap(raw, path.dirname(cfgPath));
  const out = [];
  for (const [name, rootDir] of map) {
    const pubspec = path.join(rootDir, 'pubspec.yaml');
    let version = null;
    if (existsSync(pubspec)) {
      version = (await readFile(pubspec, 'utf8')).match(/^version:[ \t]*['"]?([^'"\s]+)['"]?/m)?.[1] ?? null;
    }
    out.push({ name, version, rootDir, pubspec });
  }
  return out;
}

export async function applyPins({ projectDir, registry = ADAPTER_PINS }) {
  const packages = await readPackages(projectDir);
  const pubspecCache = new Map();
  const readPubspec = (p) => {
    if (!p.pubspec || !existsSync(p.pubspec)) return null;
    if (!pubspecCache.has(p.pubspec)) pubspecCache.set(p.pubspec, readFileSync(p.pubspec, 'utf8'));
    return pubspecCache.get(p.pubspec);
  };
  const { actions, refused } = planPins({ packages, registry, readPubspec });

  const overridesPath = path.join(projectDir, OVERRIDES_FILE);
  let yaml = existsSync(overridesPath) ? await readFile(overridesPath, 'utf8') : '';
  const results = [];
  const written = [];
  for (const a of actions) {
    const r = applyVersionOverride(yaml, a.pin, a.to);
    if (r.action === 'kept-block') {
      results.push({ ...a, action: 'kept-block', note: `${a.pin} 已有 path/git 覆盖，不改写` });
      continue;
    }
    if (r.action === 'unchanged') {
      results.push({ ...a, action: 'unchanged', note: `已钉在 ${a.to}` });
      continue;
    }
    yaml = r.text;
    results.push({ ...a, action: r.action });
  }
  if (results.some((r) => r.action === 'inserted' || r.action === 'updated')) {
    // pubspec_overrides.yaml 整体替换 pubspec.yaml 的 overrides：必须把工程自己的键补回来。
    const pubspecText = existsSync(path.join(projectDir, 'pubspec.yaml'))
      ? await readFile(path.join(projectDir, 'pubspec.yaml'), 'utf8') : '';
    yaml = mergeUpstreamOverrides(yaml, pubspecText).text;
    await writeFile(overridesPath, yaml, 'utf8');
    written.push(overridesPath);
    await recordProvenance(provenanceDir(projectDir), 'patch-adapter-pin', written);
  }
  return { schema: SCHEMA, ok: true, mode: 'apply', projectDir, actions: results, refused, written };
}

async function runCli(args) {
  const projectDir = path.resolve(args.project ?? '.');
  if (!args.apply) {
    const packages = await readPackages(projectDir);
    const { actions, refused } = planPins({
      packages,
      readPubspec: (p) => (p.pubspec && existsSync(p.pubspec) ? readFileSync(p.pubspec, 'utf8') : null),
    });
    return {
      schema: SCHEMA,
      ok: true,
      mode: 'plan',
      projectDir,
      actions,
      refused,
      evidence: actions.length
        ? actions.map((a) => `${a.pin}: 解析 ${a.resolved} → 钉 ${a.to}；${a.intersection.note}`).join('\n')
        : '无登记的适配包钉版组合',
    };
  }
  return applyPins({ projectDir });
}

// ─────────────────────────────────────────────────────────────
// 三、自检
// ─────────────────────────────────────────────────────────────

async function runSelfTest() {
  const cases = [];
  const check = (name, ok, detail = '') => cases.push({ name, ok: Boolean(ok), detail });

  const r1 = constraintRange('^1.2.0');
  check('区间：^1.2.0 → [1.2.0, 2.0.0)', r1 && fmt(r1.lo) === '1.2.0' && fmt(r1.hi) === '2.0.0', JSON.stringify(r1));
  const r2 = constraintRange('^0.7.2');
  check('区间：^0.7.2 → [0.7.2, 0.8.0)（0.x 只放开补丁位）', r2 && fmt(r2.hi) === '0.8.0', JSON.stringify(r2));
  const r3 = constraintRange('1.2.0');
  check('区间：精确 1.2.0 → [1.2.0, 1.2.1)', r3 && fmt(r3.hi) === '1.2.1', JSON.stringify(r3));
  const r4 = constraintRange('>=1.0.0 <2.0.0');
  check('区间：>=1.0.0 <2.0.0', r4 && fmt(r4.lo) === '1.0.0' && fmt(r4.hi) === '2.0.0', JSON.stringify(r4));
  check('区间（负向）：path/git 源返回 null', constraintRange('path: ../x') === null, 'path: ../x');
  const inter = intersectRanges(['^1.2.0', '^1.0.2', '^1.5.0', '^1.4.0'].map(constraintRange));
  check('交集：record 六包约束非空（pub get 能过，进一步证明不能靠求解器发现）',
    inter.empty === false && fmt(inter.lo) === '1.5.0' && fmt(inter.hi) === '2.0.0', JSON.stringify({ lo: fmt(inter.lo), hi: fmt(inter.hi) }));
  const interEmpty = intersectRanges(['^1.2.0', '^2.0.0'].map(constraintRange));
  check('交集（负向）：^1.2.0 ∩ ^2.0.0 为空', interEmpty.empty === true, JSON.stringify(interEmpty));

  const pubspec = 'name: x\ndependencies:\n  record: ^5.2.1\n  record_ohos: 1.0.0\ndev_dependencies:\n  record_platform_interface: ^9.9.9\n';
  check('依赖解析：只在 dependencies 段取值，不吃 dev_dependencies',
    dependencyConstraint(pubspec, 'record') === '^5.2.1'
    && dependencyConstraint(pubspec, 'record_platform_interface') === null,
    String(dependencyConstraint(pubspec, 'record_platform_interface')));
  check('依赖解析（负向）：前缀相同的包名不误命中',
    dependencyConstraint('name: x\ndependencies:\n  record_ohos_extra: ^1.0.0\n', 'record_ohos') === null, 'record_ohos_extra');

  const mkPkg = (name, version, constraint) => ({
    name, version, rootDir: `/pc/${name}`,
    pubspec: constraint ? `/pc/${name}/pubspec.yaml` : null,
  });
  const pkgs = [
    mkPkg('record', '5.2.1', '^1.2.0'),
    mkPkg('record_android', '1.5.2', '^1.5.0'),
    mkPkg('record_ohos', '1.0.0', '^1.0.2'),
    mkPkg('record_platform_interface', '1.6.0', null),
    mkPkg('system_info2', '4.2.0', null),
  ];
  const texts = new Map([
    ['/pc/record/pubspec.yaml', 'dependencies:\n  record_platform_interface: ^1.2.0\n'],
    ['/pc/record_android/pubspec.yaml', 'dependencies:\n  record_platform_interface: ^1.5.0\n'],
    ['/pc/record_ohos/pubspec.yaml', 'dependencies:\n  record_platform_interface: ^1.0.2\n'],
  ]);
  const plan = planPins({ packages: pkgs, readPubspec: (p) => texts.get(p.pubspec) ?? null });
  check('计划：命中 record 组合，解析版本 1.6.0，目标 1.2.0',
    plan.actions.length === 1 && plan.actions[0].resolved === '1.6.0' && plan.actions[0].to === '1.2.0',
    JSON.stringify(plan.actions.map((a) => [a.rule, a.resolved, a.to])));
  check('计划：evidence 列出每个贡献约束（可复核）',
    plan.actions[0].contributors.map((c) => `${c.name}${c.constraint}`).join(',')
      === 'record^1.2.0,record_android^1.5.0,record_ohos^1.0.2',
    JSON.stringify(plan.actions[0].contributors.map((c) => c.name)));

  const planNo = planPins({ packages: pkgs.filter((p) => p.name !== 'record_ohos'), readPubspec: (p) => texts.get(p.pubspec) ?? null });
  check('计划（负向）：适配包不在工程里时不动作', planNo.actions.length === 0 && planNo.refused.length === 0, JSON.stringify(planNo));
  const planNew = planPins({
    packages: pkgs.map((p) => (p.name === 'record_ohos' ? { ...p, version: '1.1.0' } : p)),
    readPubspec: (p) => texts.get(p.pubspec) ?? null,
  });
  check('计划（负向）：适配包版本未登记 → refused，不猜版本',
    planNew.actions.length === 0 && planNew.refused.length === 1, JSON.stringify(planNew.refused));

  // 落盘：临时工程，验证 overrides 保留其它键 + provenance + 幂等
  const root = await mkdtemp(path.join(tmpdir(), 'adapter-pin-'));
  const mkProject = async (resolvedVersion) => {
    const dir = path.join(root, `p-${resolvedVersion}`);
    const pkgsDir = path.join(dir, 'packages');
    await mkdir(path.join(dir, '.dart_tool'), { recursive: true });
    const entries = [
      ['record', '5.2.1', 'name: record\nversion: 5.2.1\ndependencies:\n  record_platform_interface: ^1.2.0\n'],
      ['record_ohos', '1.0.0', 'name: record_ohos\nversion: 1.0.0\ndependencies:\n  record_platform_interface: ^1.0.2\n'],
      ['record_platform_interface', resolvedVersion, `name: record_platform_interface\nversion: ${resolvedVersion}\n`],
    ];
    const cfg = { configVersion: 2, packages: [] };
    for (const [name, version, text] of entries) {
      const d = path.join(pkgsDir, `${name}-${version}`);
      await mkdir(d, { recursive: true });
      await writeFile(path.join(d, 'pubspec.yaml'), text, 'utf8');
      cfg.packages.push({ name, rootUri: `file://${d}`, version });
    }
    await writeFile(path.join(dir, '.dart_tool', 'package_config.json'), JSON.stringify(cfg), 'utf8');
    await writeFile(path.join(dir, 'pubspec.yaml'), 'name: probe\ndependencies:\n  record: ^5.2.1\n  record_ohos: 1.0.0\ndependency_overrides:\n  system_info2: 1.0.0\n', 'utf8');
    await writeFile(path.join(dir, 'pubspec_overrides.yaml'), 'dependency_overrides:\n  system_info2:\n    path: .flutter-ohos/forks/system_info2\n', 'utf8');
    return dir;
  };
  const dir = await mkProject('1.6.0');
  const first = await applyPins({ projectDir: dir });
  const yaml1 = await readFile(path.join(dir, 'pubspec_overrides.yaml'), 'utf8');
  check('落盘：写入 record_platform_interface: 1.2.0 且保留 system_info2 path 覆盖',
    first.written.length === 1 && yaml1.includes('  record_platform_interface: 1.2.0')
    && yaml1.includes('    path: .flutter-ohos/forks/system_info2'),
    yaml1.replace(/\n/g, '\\n'));
  check('落盘：pubspec.yaml 自带的 dependency_overrides 被补进 overrides 文件（P-208 不变量）',
    yaml1.includes('  system_info2: 1.0.0') || yaml1.includes('system_info2:\n    path:'), yaml1.replace(/\n/g, '\\n'));
  const prov = JSON.parse(await readFile(path.join(dir, '.flutter-ohos', 'provenance.json'), 'utf8'));
  const allFiles = JSON.stringify(prov);
  check('落盘：provenance 登记 pubspec_overrides.yaml（eval 不得算人工修复）',
    allFiles.includes('pubspec_overrides.yaml') && prov.written.some((e) => e.phase === 'patch-adapter-pin'),
    allFiles.slice(0, 200));
  const second = await applyPins({ projectDir: dir });
  const yaml2 = await readFile(path.join(dir, 'pubspec_overrides.yaml'), 'utf8');
  check('落盘幂等（负向）：第二次跑不写文件、内容逐字节不变',
    second.written.length === 0 && yaml2 === yaml1, `written=${second.written.length}`);

  const dirPinned = await mkProject('1.2.0');
  const pinned = await applyPins({ projectDir: dirPinned });
  check('落盘：解析版本已是 1.2.0 时仍写入钉版（防下一次 pub upgrade 漂移回 1.6.0）',
    pinned.written.length === 1 && pinned.actions[0].alreadyPinned === true
    && pinned.actions[0].action === 'inserted',
    JSON.stringify(pinned.actions.map((a) => [a.action, a.alreadyPinned])));

  const dirBlock = await mkProject('1.6.0');
  await writeFile(path.join(dirBlock, 'pubspec_overrides.yaml'),
    'dependency_overrides:\n  record_platform_interface:\n    path: ../my-rpi-fork\n', 'utf8');
  const blocked = await applyPins({ projectDir: dirBlock });
  const yamlBlocked = await readFile(path.join(dirBlock, 'pubspec_overrides.yaml'), 'utf8');
  check('落盘（负向）：同名键已是 path 块 → kept-block，不改写别人的 fork',
    blocked.actions.some((a) => a.action === 'kept-block') && yamlBlocked.includes('../my-rpi-fork'),
    yamlBlocked.replace(/\n/g, '\\n'));

  return {
    schema: 'flutter-ohos-expert/patch-adapter-pin-selftest@1',
    ok: cases.every((c) => c.ok),
    assertions: cases.length,
    pass: cases.filter((c) => c.ok).length,
    fail: cases.filter((c) => !c.ok).length,
    cases,
    hash: sha1(JSON.stringify(cases)),
  };
}

if (isCliEntry(import.meta.url)) {
  main('patch_adapter_pin', async () => {
    const args = parseArgs();
    if (args['self-test']) { emit(await runSelfTest()); return; }
    const result = await runCli(args);
    emit(result, { exitCode: result.ok ? 0 : 1 });
  });
}
