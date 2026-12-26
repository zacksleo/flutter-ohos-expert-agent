#!/usr/bin/env node
/**
 * apply_adapter_asset.mjs — 阶段 3 · 已实测插件适配资产安装
 *
 * 解决的问题（都不是猜测，全部有可复跑证据）：
 *   1. 某些插件没有可用的鸿蒙实现，但缺通道会让业务页面在构建期直接抛
 *      MissingPluginException，整个页面不可用（实测：flutter_install_referrer
 *      的 Pigeon 通道让"关于"页失败）。
 *   2. 某些 T2 插件的 MethodChannel 不在插件主包，而在
 *      `<name>_platform_interface` 子包里，静态提取只能得到 0 通道
 *      （实测：speech_to_text 的 plugin.csdcorp.com/speech_to_text
 *      在 speech_to_text_platform_interface 2.5.0）。
 *   3. 某些社区适配包只实现了自己的通道，没实现主包实际使用的通道
 *      （实测：permission_handler_ohos 0.0.8 缺
 *      flutter.baseflow.com/permissions/methods）。
 *
 * 这三类都不是"通用模板能推出来"的东西，必须把**已在真机验证过**的实现
 * 作为版本锁定的资产随 Skill 交付，并由脚本确定性地安装 —— 不允许依赖
 * 开发机 pub-cache 里的手工改动。
 *
 * 硬约束：
 *   · 资产按 包名@版本 锁定；版本不符**拒绝应用**（不做"差不多能用"）。
 *   · 每个资产文件带 sha256，安装前校验；不一致即拒绝（防资产被篡改/损坏）。
 *   · 幂等：内容相同不写盘、不改 mtime（避免触发无意义的 pub get / 重编译）。
 *   · 只写插件自己的 ohos/ 与 flutter.plugin.platforms.ohos；不碰业务 Dart。
 *   · 每条结论带 evidence；插件在工程内时写 provenance，在 pub-cache 时记 external 证据。
 */

import path from 'node:path';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import {
  emit, main, parseArgs, readText, readJson, writeJson,
  isDir, ensureDir, isCliEntry,
  parsePackageConfigMap, safeWriteFile, isPathInside,
} from './shared/utils.mjs';
import { patchPubspec } from './gen_bridge.mjs';
import { recordProvenance } from './patch_ohos.mjs';

import {
  SCHEMA, DEFAULT_ASSET_DIR, sha256Of, validateManifest,
  loadAssetRegistry, verifyAssetFiles,
} from './shared/adapter-assets.mjs';

export { SCHEMA, DEFAULT_ASSET_DIR, sha256Of, validateManifest, loadAssetRegistry, verifyAssetFiles };

// ─────────────────────────────────────────────────────────────
// 一、纯函数（可单测，不碰文件系统）
// ─────────────────────────────────────────────────────────────

/** 从 pubspec 文本读 version 字面量（插件包自己声明的版本）。 */
export function pluginVersionOfPubspec(text) {
  const m = String(text ?? '').match(/^version\s*:\s*([^\s#]+)/m);
  return m ? m[1].replace(/^['"]|['"]$/g, '') : null;
}

/** 从 Dart/ArkTS 源码文本提取 MethodChannel 通道名。
 *  ArkTS 常见写法 `new MethodChannel(binding.getBinaryMessenger(), "x")`，参数里带括号，
 *  不能用简单的 `[^)]*` 截断；这里按语句（到分号）取最后一个字符串字面量。
 *  通道名来自常量而非字面量时返回空集 —— 视为"无法静态判定"，不误报。 */
export function collectMethodChannels(text) {
  const src = String(text ?? '');
  const out = new Set();
  const re = /MethodChannel\b/g;
  let m;
  while ((m = re.exec(src))) {
    let end = src.indexOf(';', m.index);
    if (end < 0) end = Math.min(src.length, m.index + 300);
    const seg = src.slice(m.index, end);
    const strs = [...seg.matchAll(/["']([^"'\n]{1,200})["']/g)].map((x) => x[1]);
    if (strs.length) out.add(strs[strs.length - 1]);
  }
  return [...out];
}

/** 同一资产内 Dart 侧声明的 MethodChannel 必须能在 ArkTS 侧找到。
 *  实测 flutter_timezone_ohos 1.0.0 只把 ArkTS 改成 flutter_timezone、Dart 仍是
 *  flutter_timezone_ohos：安装后包自己的 API 全抛 MissingPluginException。
 *  只检查 Dart → ArkTS 方向；ArkTS 可能额外实现宿主通道，不能反向要求。 */
export function checkChannelConsistency(files) {
  const dart = new Set();
  const native = new Set();
  for (const f of files) {
    const chans = collectMethodChannels(f.text);
    if (String(f.path).endsWith('.dart')) for (const c of chans) dart.add(c);
    else if (String(f.path).endsWith('.ets')) for (const c of chans) native.add(c);
  }
  if (dart.size === 0 || native.size === 0) {
    return { ok: true, skipped: true, reason: '资产未同时提供 Dart 与 ArkTS 通道字面量', dart: [...dart], native: [...native], missing: [] };
  }
  const missing = [...dart].filter((c) => !native.has(c));
  return { ok: missing.length === 0, skipped: false, dart: [...dart], native: [...native], missing };
}

/**
 * 决策状态机（纯函数）：
 *   asset-corrupt   资产文件哈希不符 → 拒绝（供负向单测）
 *   version-mismatch 插件实际版本 ≠ 资产锁定版本 → 拒绝
 *   ready            可以安装
 */
export function decideApply({ manifest, installedVersion, fileChecks }) {
  if (fileChecks.some((f) => !f.ok)) {
    return { status: 'asset-corrupt', reason: `资产文件校验失败：${fileChecks.filter((f) => !f.ok).map((f) => f.path).join(', ')}` };
  }
  if (installedVersion !== manifest.version) {
    return { status: 'version-mismatch', reason: `插件实际版本 ${installedVersion ?? 'null'} ≠ 资产锁定版本 ${manifest.version}` };
  }
  return { status: 'ready', reason: null };
}

/** 安装一个资产到插件目录。返回写盘/未变清单。 */
export async function installAsset(asset, pluginDir) {
  const written = [];
  const unchanged = [];
  for (const f of asset.manifest.files) {
    const src = path.join(asset.dir, 'files', f.path);
    const dst = path.join(pluginDir, f.path);
    if (!isPathInside(asset.dir, src) || !isPathInside(pluginDir, dst)) {
      throw new Error(`资产路径越界：${f.path}`);
    }
    const buf = await readFile(src);
    const prev = await (async () => { try { return await readFile(dst); } catch { return null; } })();
    if (prev != null && sha256Of(prev) === f.sha256) { unchanged.push(f.path); continue; }
    await ensureDir(path.dirname(dst));
    await safeWriteFile(dst, buf, { root: pluginDir });
    written.push(f.path);
  }
  let pubspec = { changed: false, inserted: false, reason: null };
  const ohos = asset.manifest.pluginPlatforms?.ohos;
  if (ohos) {
    const pubPath = path.join(pluginDir, 'pubspec.yaml');
    const text = await readText(pubPath);
    if (text == null) {
      pubspec = { changed: false, inserted: false, reason: '插件目录没有 pubspec.yaml' };
    } else {
      const patched = patchPubspec(text, { pluginClass: ohos.pluginClass, packageName: ohos.package ?? '' });
      if (patched.inserted && patched.text !== text) {
        await safeWriteFile(pubPath, patched.text, { root: pluginDir });
        pubspec = { changed: true, inserted: true, reason: patched.replaced ? '更新已有 ohos 平台块' : '新增 ohos 平台块', path: 'pubspec.yaml' };
        written.push('pubspec.yaml');
      } else {
        pubspec = { changed: false, inserted: patched.inserted, reason: patched.alreadyPresent ? 'ohos 平台块已就位' : (patched.reason ?? '无需修改') };
      }
    }
  }
  return { written, unchanged, pubspec };
}

// ─────────────────────────────────────────────────────────────
// 二、主流程
// ─────────────────────────────────────────────────────────────

async function mainFn() {
  const args = parseArgs();
  const selfTest = args['self-test'] === true;
  const assetDir = path.resolve(String(args['asset-dir'] ?? DEFAULT_ASSET_DIR));
  const write = args.write === true || args.write === 'true';
  const outDir = args.out ? path.resolve(String(args.out)) : null;

  if (selfTest) return runSelfTest(assetDir);

  const registry = await loadAssetRegistry(assetDir);

  if (args.list === true) {
    await emit({
      schema: `${SCHEMA}-list@1`,
      ok: true,
      assetDir,
      total: registry.assets.length,
      assets: registry.assets.map((a) => ({
        package: a.manifest.package,
        version: a.manifest.version,
        capability: a.manifest.capability ?? null,
        files: a.manifest.files.length,
        verified: a.manifest.verified ?? null,
        manifestPath: path.relative(assetDir, a.manifestPath),
      })),
      skipped: registry.skipped,
    }, { exitCode: 0 });
    return;
  }

  const projectDir = path.resolve(String(args.project ?? args._[0] ?? '.'));
  const only = args.package
    ? String(args.package).split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
  const cfgRaw = await readText(cfgPath);
  const cfgMap = cfgRaw ? parsePackageConfigMap(cfgRaw, path.dirname(cfgPath)) : new Map();

  const packages = [];
  let failed = false;
  for (const asset of registry.assets) {
    const { package: name, version } = asset.manifest;
    if (only && !only.includes(name)) continue;
    if (!cfgRaw) {
      packages.push({ package: name, version, status: 'no-package-config', reason: `缺少 ${cfgPath}：先 flutter pub get` });
      continue;
    }
    const pluginDir = cfgMap.get(name) ?? null;
    if (!pluginDir || !(await isDir(pluginDir))) {
      packages.push({ package: name, version, status: 'not-installed', reason: '工程依赖里没有这个包（或 package_config 指向的目录不存在）' });
      continue;
    }
    const pubspecText = await readText(path.join(pluginDir, 'pubspec.yaml'));
    const installedVersion = pluginVersionOfPubspec(pubspecText);
    const fileChecks = await verifyAssetFiles(asset);
    const decision = decideApply({ manifest: asset.manifest, installedVersion, fileChecks });

    const entry = {
      package: name,
      version,
      installedVersion,
      status: decision.status,
      reason: decision.reason,
      pluginDir,
      resolvedBy: 'package-config',
      evidence: [
        `package_config: ${cfgPath} → ${name}=${pluginDir}`,
        `plugin pubspec version=${installedVersion ?? 'null'}`,
        `asset ${path.relative(assetDir, asset.manifestPath)} files=${asset.manifest.files.length} sha256 校验=${fileChecks.filter((f) => f.ok).length}/${fileChecks.length}`,
      ],
      fileChecks,
    };
    if (decision.status !== 'ready') {
      if (isPipelineBlocker(decision.status)) failed = true;
      packages.push(entry);
      continue;
    }
    if (!write) {
      entry.status = 'would-apply';
      packages.push(entry);
      continue;
    }
    const installed = await installAsset(asset, pluginDir);
    entry.written = installed.written;
    entry.unchanged = installed.unchanged;
    entry.pubspec = installed.pubspec;
    entry.status = installed.written.length ? 'applied' : 'unchanged';
    // 工程内插件：把写盘归属记进工程 provenance，eval 才不会把它误判成人工修复。
    try {
      if (path.resolve(pluginDir) === projectDir || isPathInside(projectDir, pluginDir)) {
        const records = await Promise.all(installed.written.map(async (file) => {
          const absolute = path.join(pluginDir, file);
          return {
            path: path.relative(projectDir, absolute).replace(/\\/g, '/'),
            by: `adapter-asset/${name}@${version}`,
            sha256: sha256Of(await readFile(absolute)),
          };
        }));
        if (records.length) await recordProvenance(projectDir, '.flutter-ohos', records);
      } else {
        entry.evidence.push(`external-patch: ${pluginDir}（工程外，不参与项目 git 归属统计）`);
      }
    } catch { /* provenance 是旁证，失败不阻塞安装 */ }
    packages.push(entry);
  }

  const touched = packages.filter((p) => p.status === 'applied' || p.status === 'would-apply' || p.status === 'unchanged');
  const payload = {
    schema: SCHEMA,
    ok: !failed,
    generatedAt: new Date().toISOString(),
    assetDir,
    projectDir,
    write,
    summary: {
      assets: registry.assets.length,
      matched: touched.length,
      applied: packages.filter((p) => p.status === 'applied').length,
      unchanged: packages.filter((p) => p.status === 'unchanged').length,
      wouldApply: packages.filter((p) => p.status === 'would-apply').length,
      skipped: packages.filter((p) => !['applied', 'unchanged', 'would-apply'].includes(p.status)).length,
    },
    packages,
    skippedManifests: registry.skipped,
  };
  if (outDir) await writeJson(path.join(outDir, 'adapter-assets.json'), payload);
  await emit(payload, { exitCode: failed ? 2 : 0 });
  return failed ? 2 : 0;
}

/**
 * 哪些"不应用"的状态应当关门（纯函数）。
 *
 * ★ version-mismatch 只是"这份资产不适用于该版本"，与 not-installed 同级：
 *   跳过并留证据，由 build/verify 判定该版本插件本身是否可用。
 *   把它当失败会让一个可选资产的版本漂移卡死整条流水线
 *   （l2_vernet 实测：flutter_timezone_ohos 1.0.0 vs 资产 1.0.1，App 本身运行正常）。
 *   asset-corrupt 才是真的问题：资产自身校验不过，必须停下来修资产。
 */
export function isPipelineBlocker(status) {
  return status === 'asset-corrupt';
}

// ─────────────────────────────────────────────────────────────
// 三、自检（每条判据配负向用例）
// ─────────────────────────────────────────────────────────────

export async function runSelfTest(assetDir = DEFAULT_ASSET_DIR) {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  const good = {
    schema: SCHEMA,
    package: 'demo_pkg',
    version: '1.2.3',
    files: [{ path: 'ohos/index.ets', sha256: 'a'.repeat(64) }],
  };
  push('A1', '正向：合法 manifest 通过校验', validateManifest(good).ok, JSON.stringify(validateManifest(good).errors));

  {
    const bad = { ...good, files: [{ path: '../escape.ets', sha256: 'a'.repeat(64) }] };
    const r = validateManifest(bad);
    push('A2', '负向：资产路径含 .. 必须拒绝（不得写出插件目录）', !r.ok && r.errors.some((e) => e.includes('..')), r.errors.join('; '));
  }
  {
    const bad = { ...good, files: [{ path: 'ohos/index.ets', sha256: 'xyz' }] };
    const r = validateManifest(bad);
    push('A3', '负向：sha256 格式非法必须拒绝', !r.ok, r.errors.join('; '));
  }

  push('A4', '版本解析：pubspec 的 version 字面量', pluginVersionOfPubspec('name: x\nversion: 7.5.0\n') === '7.5.0', pluginVersionOfPubspec('name: x\nversion: 7.5.0\n'));

  {
    const d = decideApply({ manifest: good, installedVersion: '1.2.2', fileChecks: [{ path: 'ohos/index.ets', ok: true }] });
    push('A5', '负向：插件版本不符必须拒绝（不做"差不多能用"）', d.status === 'version-mismatch', d.status);
  }
  {
    const d = decideApply({ manifest: good, installedVersion: '1.2.3', fileChecks: [{ path: 'ohos/index.ets', ok: false }] });
    push('A6', '负向：资产哈希不符必须拒绝（防资产损坏/被改）', d.status === 'asset-corrupt', d.status);
  }
  {
    const d = decideApply({ manifest: good, installedVersion: '1.2.3', fileChecks: [{ path: 'ohos/index.ets', ok: true }] });
    push('A7', '正向：版本与哈希都匹配才 ready', d.status === 'ready', d.status);
  }

  // A8 端到端：临时假插件目录安装 → 第二次幂等
  {
    const tmp = await mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'foa-asset-'));
    try {
      const pluginDir = path.join(tmp, 'plugin');
      await ensureDir(pluginDir);
      const content = '// asset file\n';
      const hash = sha256Of(Buffer.from(content));
      const asset = {
        manifest: { schema: SCHEMA, package: 'demo_pkg', version: '1.2.3', files: [{ path: 'ohos/index.ets', sha256: hash }] },
        dir: path.join(tmp, 'asset'),
      };
      await ensureDir(path.join(asset.dir, 'files', 'ohos'));
      await writeFile(path.join(asset.dir, 'files', 'ohos/index.ets'), content);
      const first = await installAsset(asset, pluginDir);
      const second = await installAsset(asset, pluginDir);
      const onDisk = await readFile(path.join(pluginDir, 'ohos/index.ets'), 'utf8');
      push('A8', '端到端：首次写入、二次幂等且内容一致', first.written.length === 1 && second.written.length === 0 && second.unchanged.length === 1 && onDisk === content, `first=${first.written.length} second=${second.written.length}`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // A9 资产库本身：已实测资产必须都在，且哈希自洽
  const reg = await loadAssetRegistry(assetDir);
  {
    const names = reg.assets.map((a) => `${a.manifest.package}@${a.manifest.version}`);
    const expected = ['flutter_install_referrer@2.1.1', 'speech_to_text@7.5.0', 'permission_handler_ohos@0.0.8', 'window_manager@0.5.2', 'flutter_acrylic@1.1.4', 'flutter_secure_storage_ohos@1.0.0',
      'open_filex@4.7.0', 'open_filex_ohos@4.7.0', 'geocoding_ohos@1.0.0', 'printing_ohos@1.0.1', 'flutter_timezone_ohos@1.0.1'];
    const missing = expected.filter((e) => !names.includes(e));
    let corrupt = [];
    for (const a of reg.assets) {
      const checks = await verifyAssetFiles(a);
      corrupt.push(...checks.filter((c) => !c.ok).map((c) => `${a.manifest.package}:${c.path}`));
    }
    push('A9', `资产库：${expected.length} 个已实测资产齐全且文件哈希自洽`, missing.length === 0 && corrupt.length === 0 && reg.skipped.length === 0, `missing=${missing.join(',')} corrupt=${corrupt.join(',')} skipped=${reg.skipped.length}`);
  }

  // A10 ★ 同一资产的 Dart/ArkTS 通道名必须一致（负向：只改一侧 → 必须判否）
  {
    const bad = [];
    const tested = [];
    for (const a of reg.assets) {
      const files = [];
      for (const f of a.manifest.files) {
        const buf = await readFile(path.join(a.dir, 'files', f.path)).catch(() => null);
        if (buf) files.push({ path: f.path, text: buf.toString('utf8') });
      }
      const r = checkChannelConsistency(files);
      if (r.skipped) continue;
      tested.push(`${a.manifest.package}@${a.manifest.version}`);
      if (!r.ok) bad.push(`${a.manifest.package}@${a.manifest.version}: ${r.missing.join(',')}`);
    }
    const tz = reg.assets.find((a) => a.manifest.package === 'flutter_timezone_ohos' && a.manifest.version === '1.0.1');
    let negativeCaught = false;
    if (tz) {
      const files = [];
      for (const f of tz.manifest.files) {
        const buf = await readFile(path.join(tz.dir, 'files', f.path));
        let text = buf.toString('utf8');
        if (f.path.endsWith('.dart')) text = text.replace("MethodChannel('flutter_timezone')", "MethodChannel('flutter_timezone_ohos')");
        files.push({ path: f.path, text });
      }
      const r = checkChannelConsistency(files);
      negativeCaught = !r.ok && r.missing.includes('flutter_timezone_ohos');
    }
    push('A10', '通道一致性：同一资产的 Dart 通道必须被 ArkTS 实现；负向只改一侧必须判否',
      bad.length === 0 && negativeCaught, `tested=${tested.join(',')} bad=${bad.join(',')} negativeCaught=${negativeCaught}`);
  }

  push('A8', '流水线闸门：version-mismatch 只跳过不关门；asset-corrupt 必须关门（负向）',
    isPipelineBlocker('version-mismatch') === false
    && isPipelineBlocker('asset-corrupt') === true
    && isPipelineBlocker('not-installed') === false,
    JSON.stringify({
      vm: isPipelineBlocker('version-mismatch'),
      corrupt: isPipelineBlocker('asset-corrupt'),
    }));

  const ok = cases.every((c) => c.pass);
  await emit({ schema: `${SCHEMA}-selftest@1`, ok, pass: cases.filter((c) => c.pass).length, total: cases.length, failures: cases.filter((c) => !c.pass), cases }, { exitCode: ok ? 0 : 2 });
  return ok ? 0 : 2;
}

if (isCliEntry(import.meta.url)) await main('apply-adapter-asset', mainFn);
