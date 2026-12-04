#!/usr/bin/env node
/**
 * patch_arkts_api.mjs — 阶段 4 修复算子：ArkTS 插件实现落后于 @ohos 接口声明
 *
 * 存在的理由（l1_xiaozhi 真编译实测 2026-11-26）：
 *   just_audio_harmonyos 0.0.1 的 `ohos/src/main/ets/MediaSource.ets` 声明
 *   `class MediaSource implements media.MediaSource`，但只实现了 API 23 之前的成员。
 *   API 26 的 @ohos.multimedia.media.d.ts 里 MediaSource 新增了
 *     enableOfflineCache(enable: boolean): void;   // @since 23
 *     getID(): string;                             // @since 26.0.0
 *   ArkTS 编译期报「缺少接口成员」，`flutter build hap` 在编译 ArkTS 阶段中断。
 *   补两个成员（空实现 / 直传 id）后 S1–S7 全过。
 *
 * 判据来源必须是 SDK 自己的声明，而不是这份登记表：
 *   本算子优先读 `<sdk>/default/openharmony/ets/api/@ohos.multimedia.media.d.ts`，
 *   用接口块里真实声明的成员集合与插件源码做差集；只有 SDK 不可用时才回退登记表
 *   的 expected（登记值本身也是从 API 26 d.ts 抄来的，见 references/criteria-sources.md）。
 *   SDK 声明了但登记表没有实现体的成员 → 只报告（unhandled），绝不猜着生成。
 *
 * 不变量：
 *   · 只写 `.flutter-ohos/forks/<pkg>/` 与 `pubspec_overrides.yaml`，不碰 pub cache；
 *   · 幂等：成员已存在则一个字节不改；
 *   · 版本闸门：只处理登记过的适配包版本（未登记就拒绝，不猜签名）。
 *
 * 用法：
 *   node patch_arkts_api.mjs --project /path/to/app                    # 只出计划
 *   node patch_arkts_api.mjs --project /path/to/app --apply            # 落盘 fork + overrides
 *   node patch_arkts_api.mjs --project /path/to/app --apply --sdk-home /path/to/sdk
 *   node patch_arkts_api.mjs --self-test
 */

import path from 'node:path';
import { existsSync, lstatSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  emit, main, parseArgs, readJson, readText, recordProvenance, writeJson, sha1, isCliEntry,
  parsePackageConfigMap, safeWriteFile,
} from './shared/utils.mjs';
import { applyPathOverride, mergeUpstreamOverrides, provenanceDir } from './patch_enum_dep.mjs';

const SCHEMA = 'flutter-ohos-expert/patch-arkts-api@1';
const STATE_DIR = '.flutter-ohos';
const FORK_DIR = path.posix.join(STATE_DIR, 'forks');
const OVERRIDES_FILE = 'pubspec_overrides.yaml';
const MARKER = '.arkts-api.json';
/** fork 只复制编译需要的条目；oh_modules/build 是插件自己的依赖与产物，复制会拖慢并带进陈旧 so。 */
const FORK_COPY = ['ohos', 'lib', 'pubspec.yaml', 'LICENSE', 'README.md', 'CHANGELOG.md', 'analysis_options.yaml'];
const FORK_SKIP = /(^|[\\/])(oh_modules|node_modules|build|\.hvigor|\.cxx)([\\/]|$)/;

/**
 * 登记表：只收**实测编译过**的适配包版本。
 *   expected 是 SDK 声明缺口的快照（SDK d.ts 可用时以 d.ts 为准，expected 只用来提供实现体）。
 */
export const ARKTS_API_IMPLS = [
  {
    package: 'just_audio_harmonyos',
    versions: ['0.0.1'],
    file: 'ohos/src/main/ets/MediaSource.ets',
    anchor: 'setUri',
    interfaceName: 'MediaSource',
    dts: 'ets/api/@ohos.multimedia.media.d.ts',
    expected: [
      {
        name: 'enableOfflineCache',
        signature: 'enableOfflineCache(enable: boolean): void',
        since: '23',
        body: ['// 不启用离线缓存'],
      },
      {
        name: 'getID',
        signature: 'getID(): string',
        since: '26.0.0',
        body: ['return this.id;'],
      },
    ],
    evidence: 'API 26 d.ts MediaSource 声明 enableOfflineCache(@since 23)/getID(@since 26.0.0)，'
      + '插件 0.0.1 未实现 → flutter build hap ArkTS 编译报缺成员；补齐后 S1–S7 全过（l1_xiaozhi 2026-11-26）',
  },
];

// ─────────────────────────────────────────────────────────────
// 一、纯函数
// ─────────────────────────────────────────────────────────────

/** 取 d.ts 里 `interface <name> { ... }` 的块（大括号配对，容忍嵌套）。 */
export function extractInterfaceBlock(dtsText, interfaceName) {
  const text = String(dtsText ?? '');
  const re = new RegExp(`interface\\s+${interfaceName}\\s*\\{`);
  const m = re.exec(text);
  if (!m) return null;
  let depth = 0;
  const start = m.index + m[0].length - 1;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return { text: text.slice(start + 1, i), start, end: i };
    }
  }
  return null;
}

/** 从接口块里抽成员签名 + 就近的 @since（纯函数）。 */
export function interfaceMembers(dtsText, interfaceName) {
  const block = extractInterfaceBlock(dtsText, interfaceName);
  if (!block) return [];
  const lines = block.text.split(/\r?\n/);
  const out = [];
  let since = null;
  for (const line of lines) {
    const s = /@since\s+([\d.]+)/.exec(line);
    if (s) { since = s[1]; continue; }
    const m = /^\s{2,}(\w+)\s*\(([^)]*)\)\s*:\s*([^;]+);/.exec(line);
    if (!m) continue;
    out.push({ name: m[1], signature: `${m[1]}(${m[2]}): ${m[3].trim()}`, since });
    since = null;
  }
  return out;
}

/** 源码里是否已实现该成员（同名方法，任意缩进）。 */
export function hasMember(implText, name) {
  return new RegExp(`^[ \\t]*${name}\\s*\\(`, 'm').test(String(implText ?? ''));
}

/**
 * 计算缺口（纯函数）。
 * declared: d.ts 成员或登记表 expected；implText: 插件源码；
 * bodies: Map<name, string[]> 实现体（只对登记过的成员提供）。
 * 返回 { missing: [{name,signature,since,body}], unhandled: [{name,signature,since}] }
 */
export function computeGaps(declared, implText, bodies) {
  const missing = [];
  const unhandled = [];
  for (const d of declared) {
    if (hasMember(implText, d.name)) continue;
    const body = bodies.get(d.name);
    if (!body) { unhandled.push(d); continue; }
    missing.push({ ...d, body });
  }
  return { missing, unhandled };
}

/** 渲染一个成员块（含一行来源注释）。 */
export function renderMember(member, indent = '  ') {
  const head = `${indent}// API ${member.since ?? '?'} 起 @ohos 接口新增成员，插件未实现；空实现/直传不影响既有功能。`;
  const body = member.body.map((l) => (l.trim() ? `${indent}  ${l}` : ''));
  return [
    head,
    `${indent}${member.signature.replace(/;\s*$/, '')} {`,
    ...body,
    `${indent}}`,
    '',
  ];
}

/**
 * 在 anchor 成员之前插入缺失成员（纯函数、幂等）。
 * 返回 { text, added, unhandled, error }；error 非空表示拒绝落盘（不改文本）。
 */
export function applyMemberAdditions(implText, { declared, bodies, anchor }) {
  const text = String(implText ?? '');
  if (!anchor || !new RegExp(`^([ \\t]*)${anchor}\\s*\\(`, 'm').test(text)) {
    return { text, added: [], unhandled: [], error: `找不到锚点成员 ${anchor}(` };
  }
  const { missing, unhandled } = computeGaps(declared, text, bodies);
  if (!missing.length) return { text, added: [], unhandled, error: null };
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex((l) => new RegExp(`^([ \\t]*)${anchor}\\s*\\(`).test(l));
  const indent = /^([ \t]*)/.exec(lines[idx])[1];
  const block = missing.flatMap((m) => renderMember(m, indent));
  const next = [...lines.slice(0, idx), ...block, ...lines.slice(idx)];
  return { text: next.join('\n'), added: missing.map((m) => m.name), unhandled, error: null };
}

/** 在 SDK 树里定位 d.ts（先 default，再任意 layer）。返回 { file, by }。 */
export async function locateDts(sdkHome, relDts) {
  if (!sdkHome) return { file: null, by: null };
  const direct = path.join(sdkHome, 'default', 'openharmony', relDts);
  if (existsSync(direct)) return { file: direct, by: 'sdk:default' };
  let layers = [];
  try {
    layers = (await readdir(sdkHome, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { return { file: null, by: null }; }
  for (const layer of layers.sort()) {
    const cand = path.join(sdkHome, layer, 'openharmony', relDts);
    if (existsSync(cand)) return { file: cand, by: `sdk:${layer}` };
  }
  return { file: null, by: null };
}

// ─────────────────────────────────────────────────────────────
// 二、落盘
// ─────────────────────────────────────────────────────────────

async function readPackages(projectDir) {
  const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
  const raw = await readText(cfgPath);
  if (!raw) throw new Error(`缺 ${cfgPath}：先跑 flutter pub get`);
  const map = parsePackageConfigMap(raw, path.dirname(cfgPath));
  const out = [];
  for (const [name, rootDir] of map) {
    let version = null;
    const meta = path.join(rootDir, 'pubspec.yaml');
    if (existsSync(meta)) version = (await readFile(meta, 'utf8')).match(/^version:[ \t]*['"]?([^'"\s]+)['"]?/m)?.[1] ?? null;
    out.push({ name, version, rootDir });
  }
  return out;
}

const isForkPath = (projectDir, dir) => dir.startsWith(path.join(projectDir, FORK_DIR) + path.sep);

async function copyFork(projectDir, pkg) {
  const forkDir = path.join(projectDir, FORK_DIR, pkg.name);
  await rm(forkDir, { recursive: true, force: true });
  await mkdir(forkDir, { recursive: true });
  for (const entry of FORK_COPY) {
    const from = path.join(pkg.rootDir, entry);
    if (!existsSync(from)) continue;
    // ★ 不把符号链接带进 fork：链接目标可能指向工程外，后续写入会顺着链接落地（CWE-59）。
    await cp(from, path.join(forkDir, entry), {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
      filter: (src) => {
        if (FORK_SKIP.test(src)) return false;
        try { return !lstatSync(src).isSymbolicLink(); } catch { return false; }
      },
    });
  }
  return forkDir;
}

export async function applyArktsApi({ projectDir, sdkHome, registry = ARKTS_API_IMPLS }) {
  const packages = await readPackages(projectDir);
  const byName = new Map(packages.map((p) => [p.name, p]));
  const results = [];
  const written = [];
  for (const rule of registry) {
    const pkg = byName.get(rule.package);
    if (!pkg) { results.push({ package: rule.package, action: 'absent' }); continue; }
    if (!rule.versions.includes(pkg.version)) {
      results.push({ package: rule.package, version: pkg.version, action: 'refused', reason: `未登记版本（登记：${rule.versions.join(', ')}）` });
      continue;
    }
    const { file: dtsFile, by: dtsBy } = await locateDts(sdkHome, rule.dts);
    let declared;
    let source;
    if (dtsFile) {
      const dtsText = await readFile(dtsFile, 'utf8');
      const fromDts = interfaceMembers(dtsText, rule.interfaceName);
      declared = fromDts.length ? fromDts : rule.expected;
      source = { kind: 'sdk-dts', file: dtsFile, by: dtsBy, members: fromDts.length };
    } else {
      declared = rule.expected;
      source = { kind: 'registry', file: null, by: null, members: rule.expected.length };
    }
    const bodies = new Map(rule.expected.map((e) => [e.name, e.body]));

    const forkDir = path.join(projectDir, FORK_DIR, pkg.name);
    const markerPath = path.join(forkDir, MARKER);
    const marker = existsSync(markerPath) ? (await readJson(markerPath)).value ?? null : null;
    const reuse = Boolean(marker && marker.upstreamVersion === pkg.version && existsSync(path.join(forkDir, rule.file)));
    if (!reuse) await copyFork(projectDir, pkg);
    const target = path.join(forkDir, rule.file);
    if (!existsSync(target)) {
      results.push({ package: rule.package, version: pkg.version, action: 'error', reason: `fork 内缺 ${rule.file}` });
      continue;
    }
    const implText = await readFile(target, 'utf8');
    const out = applyMemberAdditions(implText, { declared, bodies, anchor: rule.anchor });
    if (out.error) {
      results.push({ package: rule.package, version: pkg.version, action: 'error', reason: out.error });
      continue;
    }
    if (out.added.length) {
      await safeWriteFile(target, out.text, { root: forkDir });
      written.push(target);
    }
    if (!reuse || out.added.length) {
      await writeJson(markerPath, {
        schema: 'flutter-ohos-expert/arkts-api-fork@1',
        package: pkg.name,
        upstreamVersion: pkg.version,
        upstreamSource: pkg.rootDir,
        file: rule.file,
        interface: rule.interfaceName,
        added: [...new Set([...(marker?.added ?? []), ...out.added])],
        declarationSource: source,
        patchedAt: marker?.patchedAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }, { root: forkDir });
      written.push(markerPath);
    }

    const relPath = path.posix.join(FORK_DIR, pkg.name);
    const overridesPath = path.join(projectDir, OVERRIDES_FILE);
    let overridesAction = 'unchanged';
    if (!isForkPath(projectDir, pkg.rootDir)) {
      const yaml = existsSync(overridesPath) ? await readFile(overridesPath, 'utf8') : '';
      const merged = applyPathOverride(yaml, pkg.name, relPath);
      if (merged.action !== 'unchanged') {
        const pubspecText = (await readText(path.join(projectDir, 'pubspec.yaml'))) ?? '';
        await safeWriteFile(overridesPath, mergeUpstreamOverrides(merged.text, pubspecText).text, { root: projectDir });
        overridesAction = merged.action;
        written.push(overridesPath);
      }
    }
    results.push({
      package: pkg.name,
      version: pkg.version,
      action: out.added.length || overridesAction !== 'unchanged' || !reuse ? 'applied' : 'unchanged',
      added: out.added,
      unhandled: out.unhandled,
      declarationSource: source,
      forkReused: reuse,
      overridesAction,
      evidence: rule.evidence,
    });
  }
  if (written.length) await recordProvenance(provenanceDir(projectDir), 'patch-arkts-api', written);
  return { schema: SCHEMA, ok: results.every((r) => r.action !== 'error'), mode: 'apply', projectDir, results, written };
}

async function planOnly({ projectDir, sdkHome, registry = ARKTS_API_IMPLS }) {
  const packages = await readPackages(projectDir);
  const byName = new Map(packages.map((p) => [p.name, p]));
  const results = [];
  for (const rule of registry) {
    const pkg = byName.get(rule.package);
    if (!pkg) { results.push({ package: rule.package, action: 'absent' }); continue; }
    if (!rule.versions.includes(pkg.version)) {
      results.push({ package: rule.package, version: pkg.version, action: 'refused', reason: '未登记版本' });
      continue;
    }
    const { file: dtsFile, by: dtsBy } = await locateDts(sdkHome, rule.dts);
    const declared = dtsFile
      ? (interfaceMembers(await readFile(dtsFile, 'utf8'), rule.interfaceName).length
        ? interfaceMembers(await readFile(dtsFile, 'utf8'), rule.interfaceName) : rule.expected)
      : rule.expected;
    const implText = (await readText(path.join(pkg.rootDir, rule.file))) ?? '';
    const { missing, unhandled } = computeGaps(declared, implText, new Map(rule.expected.map((e) => [e.name, e.body])));
    results.push({
      package: pkg.name,
      version: pkg.version,
      source: dtsFile ? { kind: 'sdk-dts', file: dtsFile, by: dtsBy } : { kind: 'registry' },
      declared: declared.map((d) => `${d.name}(@since ${d.since ?? '?'})`),
      missing: missing.map((m) => m.name),
      unhandled: unhandled.map((m) => m.name),
      action: missing.length ? 'would-apply' : 'unchanged',
      evidence: rule.evidence,
    });
  }
  return { schema: SCHEMA, ok: true, mode: 'plan', projectDir, results };
}

// ─────────────────────────────────────────────────────────────
// 三、自检
// ─────────────────────────────────────────────────────────────

const FIXTURE_DTS = [
  'declare namespace media {',
  '  interface MediaSource {',
  '    /**',
  '     * @since 18',
  '     */',
  '    setMediaResourceLoaderDelegate(resourceLoader: MediaSourceLoader): void;',
  '    /**',
  '     * @since 23',
  '     */',
  '    enableOfflineCache(enable: boolean): void;',
  '    /**',
  '     * @since 26.0.0',
  '     */',
  '    getID(): string;',
  '  }',
  '}',
].join('\n');

const FIXTURE_ETS = [
  'export default class MediaSource implements media.MediaSource {',
  '  id: string = "";',
  '',
  '  setHeader(header: Record<string, string>) {',
  '    this.header = header',
  '  }',
  '',
  '  getId(): string {',
  '    return this.id;',
  '  }',
  '',
  '  setUri(uri: string): MediaSource {',
  '    this.uri = uri;',
  '    return this;',
  '  }',
  '}',
].join('\n');

async function runSelfTest() {
  const cases = [];
  const check = (name, ok, detail = '') => cases.push({ name, ok: Boolean(ok), detail });

  const members = interfaceMembers(FIXTURE_DTS, 'MediaSource');
  check('d.ts 解析：取出 3 个成员及各自 @since',
    members.length === 3 && members[0].name === 'setMediaResourceLoaderDelegate' && members[0].since === '18'
    && members[1].name === 'enableOfflineCache' && members[1].since === '23'
    && members[2].name === 'getID' && members[2].since === '26.0.0',
    JSON.stringify(members));
  check('d.ts 解析（负向）：接口不存在返回空集', interfaceMembers(FIXTURE_DTS, 'MediaPlayer').length === 0, 'MediaPlayer');
  check('d.ts 解析：嵌套大括号不会截断接口块',
    interfaceMembers('interface A {\n  f(x: { a: string }): void;\n  g(): void;\n}\ninterface B {\n  h(): void;\n}', 'A').length === 2,
    'nested-braces');

  check('成员检测：getId 与 getID 视为不同成员', hasMember(FIXTURE_ETS, 'getId') === true && hasMember(FIXTURE_ETS, 'getID') === false, 'getId vs getID');

  const bodies = new Map([['enableOfflineCache', ['// 不启用离线缓存']], ['getID', ['return this.id;']]]);
  const out = applyMemberAdditions(FIXTURE_ETS, { declared: members, bodies, anchor: 'setUri' });
  check('插入：只补缺失的两个成员，已有的 setMediaResourceLoaderDelegate 视为 unhandled 不猜',
    out.added.join(',') === 'enableOfflineCache,getID' && out.unhandled.length === 1, JSON.stringify(out.unhandled.map((u) => u.name)));
  check('插入：成员块落在锚点 setUri 之前，缩进 2 与类成员一致',
    out.text.indexOf('enableOfflineCache(') < out.text.indexOf('setUri(')
    && out.text.includes('\n  enableOfflineCache(enable: boolean): void {')
    && out.text.includes('\n  getID(): string {\n    return this.id;\n  }'),
    out.text.split('\n').slice(8, 22).join('\\n'));
  check('插入：注释带 @since（可追溯到 SDK 声明）',
    out.text.includes('API 26.0.0') && out.text.includes('API 23'), 'since-comments');

  const again = applyMemberAdditions(out.text, { declared: members, bodies, anchor: 'setUri' });
  check('幂等（负向）：第二次跑 0 插入、逐字节不变',
    again.added.length === 0 && again.text === out.text, JSON.stringify(again.added));

  const noAnchor = applyMemberAdditions(FIXTURE_ETS, { declared: members, bodies, anchor: 'nope' });
  check('负向：锚点缺失 → 拒绝落盘（error 非空、文本不变）',
    Boolean(noAnchor.error) && noAnchor.text === FIXTURE_ETS, String(noAnchor.error));

  const declaredExtra = [...members, { name: 'flushCache', signature: 'flushCache(): void', since: '26.0.0' }];
  const extra = applyMemberAdditions(FIXTURE_ETS, { declared: declaredExtra, bodies, anchor: 'setUri' });
  check('负向：SDK 新成员没有登记实现体 → 只报 unhandled，不生成空壳',
    extra.unhandled.map((u) => u.name).sort().join(',') === 'flushCache,setMediaResourceLoaderDelegate'
    && !extra.text.includes('flushCache'), JSON.stringify(extra.unhandled.map((u) => u.name)));

  // ── 落盘集成（临时工程 + 假 pub cache + 假 SDK）──
  const root = await mkdtemp(path.join(tmpdir(), 'arkts-api-'));
  const upstream = path.join(root, 'upstream', 'just_audio_harmonyos-0.0.1');
  await mkdir(path.join(upstream, 'ohos', 'src', 'main', 'ets'), { recursive: true });
  await mkdir(path.join(upstream, 'ohos', 'oh_modules', 'junk'), { recursive: true });
  await writeFile(path.join(upstream, 'ohos', 'src', 'main', 'ets', 'MediaSource.ets'), FIXTURE_ETS, 'utf8');
  await writeFile(path.join(upstream, 'ohos', 'oh_modules', 'junk', 'x.ts'), 'export {}', 'utf8');
  await writeFile(path.join(upstream, 'pubspec.yaml'), 'name: just_audio_harmonyos\nversion: 0.0.1\n', 'utf8');
  const sdk = path.join(root, 'sdk');
  await mkdir(path.join(sdk, 'default', 'openharmony', 'ets', 'api'), { recursive: true });
  await writeFile(path.join(sdk, 'default', 'openharmony', 'ets', 'api', '@ohos.multimedia.media.d.ts'), FIXTURE_DTS, 'utf8');
  const project = path.join(root, 'app');
  await mkdir(path.join(project, '.dart_tool'), { recursive: true });
  await writeFile(path.join(project, '.dart_tool', 'package_config.json'), JSON.stringify({
    configVersion: 2,
    packages: [{ name: 'just_audio_harmonyos', rootUri: `file://${upstream}`, version: '0.0.1' }],
  }), 'utf8');
  await writeFile(path.join(project, 'pubspec.yaml'), 'name: probe\ndependencies:\n  just_audio: ^0.10.6\n', 'utf8');
  await writeFile(path.join(project, 'pubspec_overrides.yaml'),
    'dependency_overrides:\n  record_platform_interface: 1.2.0\n', 'utf8');

  const applied = await applyArktsApi({ projectDir: project, sdkHome: sdk });
  const forkFile = path.join(project, FORK_DIR, 'just_audio_harmonyos', 'ohos', 'src', 'main', 'ets', 'MediaSource.ets');
  const forkText = await readFile(forkFile, 'utf8');
  const yaml = await readFile(path.join(project, 'pubspec_overrides.yaml'), 'utf8');
  check('集成：fork 生成且补进两个成员',
    applied.ok && applied.results[0].added.join(',') === 'enableOfflineCache,getID'
    && forkText.includes('enableOfflineCache(') && forkText.includes('getID(): string'),
    JSON.stringify(applied.results[0].added));
  check('集成：oh_modules 不被复制（fork 只留编译必需）',
    !existsSync(path.join(project, FORK_DIR, 'just_audio_harmonyos', 'ohos', 'oh_modules')),
    'oh_modules');
  check('集成：overrides 指向 fork 且保留其它键',
    yaml.includes('just_audio_harmonyos:\n    path: .flutter-ohos/forks/just_audio_harmonyos')
    && yaml.includes('  record_platform_interface: 1.2.0'),
    yaml.replace(/\n/g, '\\n'));
  const prov = JSON.parse(await readFile(path.join(project, STATE_DIR, 'provenance.json'), 'utf8'));
  check('集成：provenance 登记 fork 与 overrides',
    prov.written.some((w) => w.phase === 'patch-arkts-api' && w.path.endsWith('pubspec_overrides.yaml'))
    && prov.written.some((w) => w.path.endsWith('.ets')),
    JSON.stringify(prov.written.map((w) => w.path)).slice(0, 200));
  const second = await applyArktsApi({ projectDir: project, sdkHome: sdk });
  const forkText2 = await readFile(forkFile, 'utf8');
  check('集成幂等（负向）：第二次跑不再复制 fork、不改源码',
    second.results[0].action === 'unchanged' && forkText2 === forkText && second.written.length === 0,
    JSON.stringify({ action: second.results[0].action, written: second.written.length }));

  const noSdk = await planOnly({ projectDir: project, sdkHome: path.join(root, 'missing-sdk') });
  check('集成：SDK 缺失时回退登记表 expected，并在结果里标明来源',
    noSdk.results[0].source.kind === 'registry' && noSdk.results[0].missing.includes('getID'),
    JSON.stringify({ source: noSdk.results[0].source, missing: noSdk.results[0].missing }));

  const refused = await planOnly({
    projectDir: project,
    sdkHome: sdk,
    registry: [{ ...ARKTS_API_IMPLS[0], versions: ['0.0.2'] }],
  });
  check('负向：适配包版本未登记 → refused，不猜签名',
    refused.results[0].action === 'refused', JSON.stringify(refused.results[0]));

  // 同 patch_adapter_pin：临时工程必须清，否则每次 selftest 在 $HOME 留一个 arkts-api-*。
  try { await rm(root, { recursive: true, force: true }); } catch { /* 清理失败不影响判定 */ }

  return {
    schema: 'flutter-ohos-expert/patch-arkts-api-selftest@1',
    ok: cases.every((c) => c.ok),
    assertions: cases.length,
    pass: cases.filter((c) => c.ok).length,
    fail: cases.filter((c) => !c.ok).length,
    cases,
    hash: sha1(JSON.stringify(cases)),
  };
}

if (isCliEntry(import.meta.url)) {
  main('patch_arkts_api', async () => {
    const args = parseArgs();
    if (args['self-test']) { emit(await runSelfTest()); return; }
    const projectDir = path.resolve(args.project ?? '.');
    const sdkHome = args['sdk-home'] ?? process.env.DEVECO_SDK_HOME ?? null;
    const result = args.apply
      ? await applyArktsApi({ projectDir, sdkHome })
      : await planOnly({ projectDir, sdkHome });
    emit(result, { exitCode: result.ok ? 0 : 1 });
  });
}
