#!/usr/bin/env node
/**
 * patch_desktop_window.mjs — 阶段 4 修复算子：bitsdojo_window 的鸿蒙桌面窗口实现
 *
 * 存在的理由（HarmonyOS PC 真机实测）：
 *   bitsdojo_window 0.1.6 的 app_window.dart 只按 Platform.isWindows / isMacOS /
 *   isLinux 选择平台实现。OHOS 下落到默认的 MethodChannelBitsdojoWindow，而它
 *   只实现了 dragAppWindow，于是：
 *
 *     UnimplementedError: appWindow has not been implemented.
 *     #0 BitsdojoWindowPlatform.appWindow (bitsdojo_window_platform_interface.dart:47)
 *     #1 appWindow (bitsdojo_window/src/app_window.dart:42)
 *     #2 new MinimizeWindowButton.<anonymous closure> (window_button.dart:151)
 *
 *   Sidekick 的窗口按钮在 build 时直接读 appWindow，导致整棵标题栏重建失败。
 *
 * 修法边界：
 *   · 只 fork bitsdojo_window 本体，版本锁定 0.1.6；
 *   · app_window.dart 只在 initPlatformInstance 的 linux 分支后追加 ohos 分支；
 *   · 新增 lib/src/ohos_window.dart，复用已注册的 MethodChannel('window_manager')，
 *     **不注册第二个原生通道**；
 *   · 不碰工程 lib/、不改 pub cache、不改上游 pubspec.yaml；
 *   · 每次 --apply 都从上游源码重新 fork（package_config 指向 fork 时回退 pub cache），
 *     结果只由"上游源码 + 本算子"决定。
 *
 * 用法：
 *   node patch_desktop_window.mjs --project /path/to/app           # 只出计划
 *   node patch_desktop_window.mjs --project /path/to/app --apply   # 落盘
 *   node patch_desktop_window.mjs --self-test
 */

import path from 'node:path';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  emit, isCliEntry, main, parseArgs, readText, recordProvenance,
  resolveUpstreamPackageSourceDir, writeJson,
} from './shared/utils.mjs';
import { applyPathOverride, mergeUpstreamOverrides, removePathOverride } from './patch_enum_dep.mjs';

const SCHEMA = 'flutter-ohos-expert/patch-desktop-window@1';
const STATE_DIR = '.flutter-ohos';
const FORKS_DIR = path.posix.join(STATE_DIR, 'forks');
const OVERRIDES_FILE = 'pubspec_overrides.yaml';
const REPORT_FILE = 'desktop-window.json';
const PROVENANCE_PHASE = 'patch_desktop_window';

export const KNOWN = {
  bitsdojo_window: {
    version: '0.1.6',
    file: 'lib/src/app_window.dart',
    generated: 'lib/src/ohos_window.dart',
    why: 'OHOS 下 app_window.dart 不选平台实现，落到只实现 dragAppWindow 的默认通道类；'
      + 'Sidekick 标题栏在 build 时读 appWindow 即抛 UnimplementedError。',
  },
};

/** 生成的鸿蒙 DesktopWindow 实现；逐字节固定，不运行时读模板文件。 */
export const OHOS_WINDOW_DART = [
  '// 由 flutter-ohos-expert 生成，勿手改。',
  '// 复用 window_manager 插件已注册的 MethodChannel，不注册第二个原生通道。',
  "import 'dart:ui' show Offset, Rect, Size;",
  '',
  "import 'package:bitsdojo_window_platform_interface/bitsdojo_window_platform_interface.dart';",
  "import 'package:flutter/services.dart';",
  "import 'package:flutter/widgets.dart'",
  '    show Alignment, VoidCallback, WidgetsBinding, debugPrint;',
  '',
  'class BitsdojoWindowOhos extends BitsdojoWindowPlatform {',
  "  static const MethodChannel channel = MethodChannel('window_manager');",
  '  final OhosDesktopWindow _window = OhosDesktopWindow._();',
  '  static final List<VoidCallback> _pending = <VoidCallback>[];',
  '  static bool _ready = false;',
  '  static bool _flushScheduled = false;',
  '',
  '  @override',
  '  void doWhenWindowReady(VoidCallback callback) {',
  '    if (_ready) {',
  '      callback();',
  '      return;',
  '    }',
  '    _pending.add(callback);',
  '    _scheduleFlush();',
  '  }',
  '',
  '  void _scheduleFlush() {',
  '    if (_flushScheduled) return;',
  '    _flushScheduled = true;',
  '    WidgetsBinding.instance.addPostFrameCallback((_) async {',
  '      _flushScheduled = false;',
  '      await _window.refresh();',
  '      _ready = true;',
  '      final List<VoidCallback> callbacks = List<VoidCallback>.from(_pending);',
  '      _pending.clear();',
  '      for (final VoidCallback callback in callbacks) {',
  '        callback();',
  '      }',
  '    });',
  '  }',
  '',
  '  @override',
  '  DesktopWindow get appWindow => _window;',
  '}',
  '',
  'class OhosDesktopWindow extends DesktopWindow {',
  '  OhosDesktopWindow._();',
  '',
  '  Rect _rect = Rect.zero;',
  '  double _scaleFactor = 1.0;',
  '  Alignment? _alignment;',
  '  bool _maximized = false;',
  '  bool _visible = true;',
  '',
  '  static double get _dpr {',
  '    final views = WidgetsBinding.instance.platformDispatcher.views;',
  '    return views.isEmpty ? 1.0 : views.first.devicePixelRatio;',
  '  }',
  '',
  '  Future<void> _call(String method, [Map<String, Object?>? args]) async {',
  '    final Map<String, Object?> payload = <String, Object?>{',
  "      'devicePixelRatio': _dpr,",
  '      ...?args,',
  '    };',
  '    try {',
  '      await BitsdojoWindowOhos.channel.invokeMethod<void>(method, payload);',
  '    } on MissingPluginException catch (e) {',
  "      debugPrint('[bitsdojo_window/ohos] $method: $e');",
  '    } on PlatformException catch (e) {',
  "      debugPrint('[bitsdojo_window/ohos] $method failed: ${e.code} ${e.message}');",
  '    }',
  '  }',
  '',
  '  /// 首帧后同步一次真实窗口状态；失败只记录，不伪造成功。',
  '  Future<void> refresh() async {',
  '    try {',
  '      final Object? bounds = await BitsdojoWindowOhos.channel.invokeMethod<Object>(',
  "          'getBounds', <String, Object?>{'devicePixelRatio': _dpr});",
  '      if (bounds is Map) {',
  "        final double x = (bounds['x'] as num?)?.toDouble() ?? _rect.left;",
  "        final double y = (bounds['y'] as num?)?.toDouble() ?? _rect.top;",
  "        final double width = (bounds['width'] as num?)?.toDouble() ?? _rect.width;",
  "        final double height = (bounds['height'] as num?)?.toDouble() ?? _rect.height;",
  '        _rect = Rect.fromLTWH(x, y, width, height);',
  '      }',
  "      final Object? maximized = await BitsdojoWindowOhos.channel.invokeMethod<Object>('isMaximized');",
  '      if (maximized is bool) _maximized = maximized;',
  '      _scaleFactor = _dpr;',
  '    } on MissingPluginException catch (e) {',
  "      debugPrint('[bitsdojo_window/ohos] refresh: $e');",
  '    } on PlatformException catch (e) {',
  "      debugPrint('[bitsdojo_window/ohos] refresh failed: ${e.code} ${e.message}');",
  '    }',
  '  }',
  '',
  '  @override',
  '  int? get handle => null;',
  '',
  '  @override',
  '  double get scaleFactor => _scaleFactor;',
  '',
  '  @override',
  '  Rect get rect => _rect;',
  '',
  '  @override',
  '  set rect(Rect newRect) {',
  '    _rect = newRect;',
  '    _call(\'setBounds\', <String, Object?>{',
  "      'x': newRect.left,",
  "      'y': newRect.top,",
  "      'width': newRect.width,",
  "      'height': newRect.height,",
  '    });',
  '  }',
  '',
  '  @override',
  '  Offset get position => Offset(_rect.left, _rect.top);',
  '',
  '  @override',
  '  set position(Offset newPosition) {',
  '    _rect = Rect.fromLTWH(newPosition.dx, newPosition.dy, _rect.width, _rect.height);',
  "    _call('setBounds', <String, Object?>{'x': newPosition.dx, 'y': newPosition.dy});",
  '  }',
  '',
  '  @override',
  '  Size get size => Size(_rect.width, _rect.height);',
  '',
  '  @override',
  '  set size(Size newSize) {',
  '    _rect = Rect.fromLTWH(_rect.left, _rect.top, newSize.width, newSize.height);',
  "    _call('setBounds', <String, Object?>{'width': newSize.width, 'height': newSize.height});",
  '  }',
  '',
  '  @override',
  '  set minSize(Size? newSize) {',
  '    if (newSize == null) return;',
  "    _call('setMinimumSize', <String, Object?>{'width': newSize.width, 'height': newSize.height});",
  '  }',
  '',
  '  @override',
  '  set maxSize(Size? newSize) {',
  '    if (newSize == null) return;',
  "    _call('setMaximumSize', <String, Object?>{'width': newSize.width, 'height': newSize.height});",
  '  }',
  '',
  '  @override',
  '  Alignment? get alignment => _alignment;',
  '',
  '  @override',
  '  set alignment(Alignment? newAlignment) {',
  '    _alignment = newAlignment;',
  '    final Alignment value = newAlignment ?? Alignment.center;',
  "    _call('setAlignment', <String, Object?>{'alignmentX': value.x, 'alignmentY': value.y});",
  '  }',
  '',
  '  @override',
  '  set title(String newTitle) {',
  "    _call('setTitle', <String, Object?>{'title': newTitle});",
  '  }',
  '',
  '  @override',
  '  bool get visible => _visible;',
  '',
  '  @override',
  '  bool get isVisible => _visible;',
  '',
  '  @override',
  '  set visible(bool value) {',
  '    if (value) {',
  '      show();',
  '    } else {',
  '      hide();',
  '    }',
  '  }',
  '',
  '  @override',
  '  void show() {',
  '    _visible = true;',
  "    _call('show');",
  '  }',
  '',
  '  @override',
  '  void hide() {',
  '    _visible = false;',
  "    _call('hide');",
  '  }',
  '',
  '  @override',
  '  void close() {',
  '    SystemNavigator.pop();',
  '  }',
  '',
  '  @override',
  '  void minimize() {',
  "    _call('minimize');",
  '  }',
  '',
  '  @override',
  '  void maximize() {',
  '    _maximized = true;',
  "    _call('maximize');",
  '  }',
  '',
  '  @override',
  '  void maximizeOrRestore() {',
  '    if (_maximized) {',
  '      restore();',
  '    } else {',
  '      maximize();',
  '    }',
  '  }',
  '',
  '  @override',
  '  void restore() {',
  '    _maximized = false;',
  '    _visible = true;',
  "    _call('restore');",
  '  }',
  '',
  '  @override',
  '  void startDragging() {',
  "    _call('startDragging');",
  '  }',
  '',
  '  @override',
  '  Size get titleBarButtonSize => const Size(46, 30);',
  '',
  '  @override',
  '  double get titleBarHeight => 30.0;',
  '',
  '  @override',
  '  double get borderSize => 0.0;',
  '',
  '  @override',
  '  bool get isMaximized => _maximized;',
  '}',
  '',
].join('\n');

const IMPORT_ANCHOR = "import 'package:bitsdojo_window_linux/bitsdojo_window_linux.dart';\n";
const IMPORT_LINE = "import 'ohos_window.dart';\n";
const LINUX_BRANCH = [
  '      } else if (Platform.isLinux) {',
  '        BitsdojoWindowPlatform.instance = BitsdojoWindowLinux();',
  '      }',
].join('\n');

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 纯函数：只给 app_window.dart 增加 ohos 平台实现选择。
 * 返回 { ok, changed, reason?, text, evidence }。
 */
export function patchAppWindowText(text) {
  const src = String(text ?? '');
  if (src.includes(IMPORT_LINE.trim())) {
    return { ok: true, changed: false, reason: 'already-patched', text: src, evidence: { marker: 'ohos-import-present' } };
  }
  if (!src.includes(IMPORT_ANCHOR)) {
    return { ok: false, changed: false, reason: 'import-anchor-not-found', text: src, evidence: { anchor: IMPORT_ANCHOR.trim() } };
  }
  if (!src.includes(LINUX_BRANCH)) {
    return { ok: false, changed: false, reason: 'linux-branch-anchor-not-found', text: src, evidence: { anchor: LINUX_BRANCH.trim() } };
  }
  const linuxThenOhos = [
    '      } else if (Platform.isLinux) {',
    '        BitsdojoWindowPlatform.instance = BitsdojoWindowLinux();',
    '      } else if (Platform.isOhos) {',
    '        BitsdojoWindowPlatform.instance = BitsdojoWindowOhos();',
    '      }',
  ].join('\n');
  let next = src.replace(IMPORT_ANCHOR, IMPORT_ANCHOR + IMPORT_LINE);
  next = next.replace(LINUX_BRANCH, linuxThenOhos);
  return {
    ok: true,
    changed: true,
    reason: 'inserted',
    text: next,
    evidence: {
      import: IMPORT_LINE.trim(),
      branchAfter: 'Platform.isLinux',
      branch: "else if (Platform.isOhos) { BitsdojoWindowPlatform.instance = BitsdojoWindowOhos(); }",
    },
  };
}

function packageVersionOf(pubspecText) {
  const m = /^version\s*:\s*([^\s#]+)/m.exec(String(pubspecText ?? ''));
  return m ? m[1].replace(/['"]/g, '') : null;
}

function mergeOverrideText(yamlText, pubspecText, name, relPath) {
  const merged = mergeUpstreamOverrides(yamlText, pubspecText);
  const applied = applyPathOverride(merged.text, name, relPath);
  return { text: applied.text, action: applied.action, upstreamAdded: merged.added };
}

/**
 * 纯函数：判断工程是否**确实依赖**某个包。
 *
 * 为什么不能只查 pub-cache：`resolvePackageSourceDir` 在 package_config 未命中时
 * 会回退到 pub-cache —— 只要本机缓存过这个包，就会把"项目根本没依赖它"误判成
 * "可从 pub-cache 修补"。l2_deer 实测：项目只依赖 window_manager，本机缓存里有
 * bitsdojo_window，算子给它插了 fork override，引入 bitsdojo_window_windows
 * 的 win32 ^5.1.1，与工程自带的 win32 6.4.0 冲突，pub get 直接求解失败。
 *
 * 返回 { present: true|false|null, by }：null = 没有任何可用证据（调用方保留旧行为）。
 * 证据优先级：package_config（已解析依赖全集）> pubspec.lock > 工程图 > pubspec 直依赖。
 */
export function packagePresenceFromTexts(texts, name) {
  const { packageConfigText, lockText, graphText, pubspecText } = texts ?? {};
  if (packageConfigText) {
    try {
      const cfg = JSON.parse(packageConfigText);
      const names = new Set((cfg.packages ?? []).map((p) => p?.name));
      return { present: names.has(name), by: 'package-config' };
    } catch { /* 落到其它证据 */ }
  }
  if (lockText) {
    const re = new RegExp(`^\\s{2}${name}:\\s*$`, 'm');
    return { present: re.test(lockText), by: 'pubspec-lock' };
  }
  if (graphText) {
    try {
      const graph = JSON.parse(graphText);
      const names = new Set((graph.packages ?? []).map((p) => p?.name));
      return { present: names.has(name), by: 'project-graph' };
    } catch { /* 落到 pubspec */ }
  }
  if (pubspecText) {
    const re = new RegExp(`^\\s{2}${name}\\s*:`, 'm');
    return { present: re.test(pubspecText), by: 'pubspec' };
  }
  return { present: null, by: 'none' };
}

export async function planOne({ projectDir, version = KNOWN.bitsdojo_window.version } = {}) {
  const meta = KNOWN.bitsdojo_window;
  // ★ 先确认工程真的依赖它，再聊"能不能补"。
  const presence = packagePresenceFromTexts({
    packageConfigText: await readText(path.join(projectDir, '.dart_tool', 'package_config.json')),
    lockText: await readText(path.join(projectDir, 'pubspec.lock')),
    graphText: await readText(path.join(projectDir, STATE_DIR, 'project-graph.json')),
    pubspecText: await readText(path.join(projectDir, 'pubspec.yaml')),
  }, 'bitsdojo_window');
  if (presence.present === false) {
    return {
      package: 'bitsdojo_window',
      status: 'not-present',
      ok: true,
      reason: 'package-not-in-project',
      evidence: { by: presence.by, note: `pub-cache 里有同名包，但工程的 ${presence.by} 不含它` },
    };
  }
  const found = await resolveUpstreamPackageSourceDir(projectDir, 'bitsdojo_window', version);
  if (!found.dir) {
    return { package: 'bitsdojo_window', status: 'not-present', ok: true, reason: 'package-not-in-project', evidence: { by: found.by } };
  }
  const pubspecText = (await readText(path.join(found.dir, 'pubspec.yaml'))) ?? '';
  const actual = packageVersionOf(pubspecText);
  if (version && actual && actual !== version) {
    return {
      package: 'bitsdojo_window', status: 'version-mismatch', ok: false,
      reason: `登记版本 ${version}，工程实际 ${actual}`,
      evidence: { dir: found.dir, by: found.by, expected: version, actual },
    };
  }
  const abs = path.join(found.dir, meta.file);
  if (!existsSync(abs)) {
    return { package: 'bitsdojo_window', status: 'file-missing', ok: false, reason: `${meta.file} 不存在`, evidence: { dir: found.dir } };
  }
  const text = await readFile(abs, 'utf8');
  const patched = patchAppWindowText(text);
  if (!patched.ok) {
    return {
      package: 'bitsdojo_window', status: 'patch-failed', ok: false,
      reason: patched.reason, evidence: { dir: found.dir, file: meta.file, ...patched.evidence },
    };
  }
  return {
    package: 'bitsdojo_window',
    status: patched.changed ? 'patchable' : 'already-patched',
    ok: true,
    version: actual ?? version ?? null,
    sourceDir: found.dir,
    by: found.by,
    file: meta.file,
    generated: meta.generated,
    evidence: patched.evidence,
    sha256Before: sha256(text),
    sha256After: sha256(patched.text),
    text,
    patched: patched.text,
  };
}

export async function runApply({ projectDir, version = KNOWN.bitsdojo_window.version } = {}) {
  const plan = await planOne({ projectDir, version });
  const forkRel = path.posix.join(FORKS_DIR, 'bitsdojo_window');
  if (!plan.ok || plan.status === 'not-present') {
    // ★ not-present 也要清理上一次留下的 fork 与 override：否则"修错了"的痕迹会
    //   一直挂在工程里（l2_deer 实测：误插的 bitsdojo override 让 win32 6.4.0 与
    //   bitsdojo_window_windows 的 ^5.1.1 无交集，pub get 求解失败）。
    const overridesPath = path.join(projectDir, OVERRIDES_FILE);
    let overridesAction = 'none';
    const written = [];
    if (existsSync(overridesPath)) {
      const yaml = await readFile(overridesPath, 'utf8');
      const removed = removePathOverride(yaml, 'bitsdojo_window', forkRel);
      if (removed.action === 'removed') {
        await writeFile(overridesPath, removed.text, 'utf8');
        written.push(path.relative(projectDir, overridesPath));
        overridesAction = 'removed-stale';
      }
    }
    if (existsSync(path.join(projectDir, forkRel))) {
      await rm(path.join(projectDir, forkRel), { recursive: true, force: true });
    }
    if (written.length) {
      await recordProvenance(path.join(projectDir, STATE_DIR), PROVENANCE_PHASE, written);
    }
    return { plan, written, overridesAction };
  }
  const forkAbs = path.join(projectDir, forkRel);
  await rm(forkAbs, { recursive: true, force: true });
  await mkdir(path.dirname(forkAbs), { recursive: true });
  await cp(plan.sourceDir, forkAbs, { recursive: true, force: true });

  const forkAppWindow = path.join(forkAbs, plan.file);
  const forkOhosWindow = path.join(forkAbs, plan.generated);
  await writeFile(forkAppWindow, plan.patched, 'utf8');
  await writeFile(forkOhosWindow, OHOS_WINDOW_DART, 'utf8');

  const overridesPath = path.join(projectDir, OVERRIDES_FILE);
  const yaml = existsSync(overridesPath) ? await readFile(overridesPath, 'utf8') : '';
  const pubspecText = (await readText(path.join(projectDir, 'pubspec.yaml'))) ?? '';
  const merged = mergeOverrideText(yaml, pubspecText, 'bitsdojo_window', forkRel);
  if (merged.text !== yaml) await writeFile(overridesPath, merged.text, 'utf8');

  const written = [forkAppWindow, forkOhosWindow, overridesPath];
  await recordProvenance(path.join(projectDir, STATE_DIR), PROVENANCE_PHASE, written.map((p) => path.relative(projectDir, p)));
  return {
    plan,
    forkDir: forkRel,
    forkAppWindow: path.relative(projectDir, forkAppWindow),
    forkOhosWindow: path.relative(projectDir, forkOhosWindow),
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
    generated: p.generated ?? null,
    reason: p.reason ?? null,
    patch: p.evidence ?? null,
    sha256: p.sha256After ? { before: p.sha256Before, after: p.sha256After } : null,
    fork: r.forkDir ?? null,
    overridesAction: r.overridesAction,
    upstreamOverridesAdded: r.upstreamAdded ?? [],
  };
}

async function runCli(args) {
  const projectDir = args.project ? path.resolve(args.project) : null;
  if (!projectDir) {
    await emit({ schema: SCHEMA, ok: false, error: { message: '需要 --project <dir>' } }, { exitCode: 2 });
    return 2;
  }
  const version = args.version ? String(args.version) : KNOWN.bitsdojo_window.version;
  let result;
  if (args.apply) {
    const r = await runApply({ projectDir, version });
    result = { package: 'bitsdojo_window', ok: r.plan.ok, evidence: evidenceOf(r), fork: r.forkDir ?? null };
  } else {
    const p = await planOne({ projectDir, version });
    result = {
      package: 'bitsdojo_window', ok: p.ok,
      evidence: {
        status: p.status, version: p.version ?? null, resolvedFrom: p.by ?? null,
        reason: p.reason ?? null, patch: p.evidence ?? null,
        sha256: p.sha256After ? { before: p.sha256Before, after: p.sha256After } : null,
      },
    };
  }
  const payload = {
    schema: SCHEMA,
    ok: result.ok,
    dryRun: !args.apply,
    project: projectDir,
    packages: [result],
    summary: {
      total: 1,
      patchable: result.evidence.status === 'patchable' ? 1 : 0,
      alreadyPatched: result.evidence.status === 'already-patched' ? 1 : 0,
      notPresent: result.evidence.status === 'not-present' ? 1 : 0,
      failed: result.ok ? 0 : 1,
    },
    note: result.evidence.status === 'not-present'
      ? '工程未依赖 bitsdojo_window，未写入 fork（若存在上次的 fork/override 已清理）'
      : args.apply
        ? 'fork 已写入 .flutter-ohos/forks/bitsdojo_window，复用 window_manager 通道'
        : 'dry-run：未写任何文件',
  };
  if (args.apply) await writeJson(path.join(projectDir, STATE_DIR, REPORT_FILE), payload);
  await emit(payload, { exitCode: payload.ok ? 0 : 1 });
  return payload.ok ? 0 : 1;
}

async function runSelfTest() {
  const results = [];
  const push = (id, name, pass, got) => results.push({ id, name, pass, got });

  const fixture = [
    "import 'package:bitsdojo_window_platform_interface/bitsdojo_window_platform_interface.dart';",
    "import 'package:bitsdojo_window_windows/bitsdojo_window_windows.dart';",
    "import 'package:bitsdojo_window_linux/bitsdojo_window_linux.dart';",
    "import 'package:flutter/widgets.dart';",
    '',
    'BitsdojoWindowPlatform get _platform => BitsdojoWindowPlatform.instance;',
    '',
    'void initPlatformInstance() {',
    '  if (BitsdojoWindowPlatform.instance is MethodChannelBitsdojoWindow) {',
    '      if (Platform.isWindows) {',
    '        BitsdojoWindowPlatform.instance = BitsdojoWindowWindows();',
    '      } else if (Platform.isMacOS) {',
    '        BitsdojoWindowPlatform.instance = BitsdojoWindowMacOS();',
    '      } else if (Platform.isLinux) {',
    '        BitsdojoWindowPlatform.instance = BitsdojoWindowLinux();',
    '      }',
    '  }',
    '}',
    '',
  ].join('\n');

  // D1 正例：只追加 ohos 分支与 import，Linux 分支保留
  const d1 = patchAppWindowText(fixture);
  push('D1', '正向：linux 分支后追加 ohos 分支，原三分支逐字节保留',
    d1.ok && d1.changed && d1.text.includes(LINUX_BRANCH.trim())
    && d1.text.includes("import 'ohos_window.dart';")
    && d1.text.includes('BitsdojoWindowPlatform.instance = BitsdojoWindowOhos();'),
    JSON.stringify(d1.evidence));

  // D2 幂等（负向）
  const d2 = patchAppWindowText(d1.text);
  push('D2', '幂等（负向）：二次补丁 unchanged 且逐字节不变',
    d2.ok && d2.changed === false && d2.reason === 'already-patched' && d2.text === d1.text, d2.reason);

  // D3 负向：锚点缺失必须拒绝且不改文本
  const broken = fixture.replace("import 'package:bitsdojo_window_linux/bitsdojo_window_linux.dart';\n", '');
  const d3 = patchAppWindowText(broken);
  push('D3', '锚点缺失（负向）：拒绝且文本逐字节不变',
    d3.ok === false && d3.reason === 'import-anchor-not-found' && d3.text === broken, d3.reason);

  // D4 生成代码契约：只复用 window_manager 通道，且覆盖 DesktopWindow 关键方法
  const generated = OHOS_WINDOW_DART;
  const channels = generated.match(/MethodChannel\('([^']+)'\)/g) ?? [];
  push('D4', '生成代码：仅一个 MethodChannel(window_manager)，不注册第二个原生通道',
    channels.length === 1 && channels[0].includes('window_manager')
    && generated.includes('startDragging') && generated.includes('maximizeOrRestore')
    && generated.includes('Future<void> refresh()'),
    JSON.stringify(channels));

  // D5 生成代码：doWhenWindowReady 走首帧回调，不在初始化时同步假成功
  push('D5', '生成代码：doWhenWindowReady 使用 addPostFrameCallback，ready 前排队',
    generated.includes('addPostFrameCallback') && generated.includes('_pending.add(callback)')
    && generated.includes('_ready = true;'),
    'postFrame=' + generated.includes('addPostFrameCallback'));

  // D6 端到端（临时目录）：fork + 生成文件 + overrides + provenance，工程 lib 不动
  {
    const root = await mkdtemp(path.join(tmpdir(), 'desktop-window-'));
    try {
      const pkgDir = path.join(root, 'pub-cache', 'hosted', 'pub.dev', 'bitsdojo_window-0.1.6');
      await mkdir(path.join(pkgDir, 'lib', 'src'), { recursive: true });
      await writeFile(path.join(pkgDir, 'pubspec.yaml'), 'name: bitsdojo_window\nversion: 0.1.6\n', 'utf8');
      await writeFile(path.join(pkgDir, 'lib', 'src', 'app_window.dart'), fixture, 'utf8');
      await mkdir(path.join(root, '.dart_tool'), { recursive: true });
      await writeFile(path.join(root, '.dart_tool', 'package_config.json'), JSON.stringify({
        configVersion: 2,
        packages: [{ name: 'bitsdojo_window', rootUri: 'file://' + pkgDir, packageUri: 'lib/' }],
      }), 'utf8');
      await writeFile(path.join(root, 'pubspec.yaml'), 'name: app\ndependency_overrides:\n  intl: ^0.20.2\n', 'utf8');
      await writeFile(path.join(root, 'pubspec_overrides.yaml'), 'dependency_overrides:\n  intl: ^0.20.2\n', 'utf8');
      await mkdir(path.join(root, 'lib'), { recursive: true });
      await writeFile(path.join(root, 'lib', 'main.dart'), 'void main() {}\n', 'utf8');

      const r = await runApply({ projectDir: root });
      const forkApp = await readFile(path.join(root, r.forkAppWindow), 'utf8');
      const forkOhos = await readFile(path.join(root, r.forkOhosWindow), 'utf8');
      const ov = await readFile(path.join(root, 'pubspec_overrides.yaml'), 'utf8');
      const prov = JSON.parse(await readFile(path.join(root, '.flutter-ohos', 'provenance.json'), 'utf8'));
      const appMain = await readFile(path.join(root, 'lib', 'main.dart'), 'utf8');
      push('D6', '端到端：fork 内 app_window 已加 ohos 分支、生成 ohos_window、overrides 含 path、provenance 落点',
        forkApp.includes('BitsdojoWindowOhos') && forkOhos === OHOS_WINDOW_DART
        && ov.includes('path: .flutter-ohos/forks/bitsdojo_window')
        && prov.written.some((w) => w.path.includes('forks/bitsdojo_window'))
        && appMain === 'void main() {}\n',
        JSON.stringify({ written: r.written, ov: r.overridesAction }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // D7 负向：版本不匹配必须拒绝，不许把 0.1.7 当成 0.1.6 打补丁
  {
    const root = await mkdtemp(path.join(tmpdir(), 'desktop-window-ver-'));
    try {
      const pkgDir = path.join(root, 'cache', 'bitsdojo_window-0.1.7');
      await mkdir(path.join(pkgDir, 'lib', 'src'), { recursive: true });
      await writeFile(path.join(pkgDir, 'pubspec.yaml'), 'name: bitsdojo_window\nversion: 0.1.7\n', 'utf8');
      await writeFile(path.join(pkgDir, 'lib', 'src', 'app_window.dart'), fixture, 'utf8');
      await mkdir(path.join(root, '.dart_tool'), { recursive: true });
      await writeFile(path.join(root, '.dart_tool', 'package_config.json'), JSON.stringify({
        configVersion: 2,
        packages: [{ name: 'bitsdojo_window', rootUri: 'file://' + pkgDir, packageUri: 'lib/' }],
      }), 'utf8');
      const p = await planOne({ projectDir: root });
      push('D7', '版本不匹配（负向）：0.1.7 拒绝按 0.1.6 补丁',
        p.ok === false && p.status === 'version-mismatch', p.reason);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // D8 纯函数：依赖判定按 package_config > lock > graph > pubspec，任一证据说"没有"
  //    就不能让 pub-cache 的缓存副本把项目骗成"有这个依赖"。
  {
    const cfgNo = JSON.stringify({ packages: [{ name: 'window_manager' }] });
    const cfgYes = JSON.stringify({ packages: [{ name: 'window_manager' }, { name: 'bitsdojo_window' }] });
    const lockNo = 'packages:\n  window_manager:\n    version: "0.5.2"\n';
    const lockYes = 'packages:\n  bitsdojo_window:\n    version: "0.1.6"\n';
    const graphNo = JSON.stringify({ packages: [{ name: 'window_manager' }] });
    const pubspecNo = 'name: app\ndependencies:\n  window_manager: 0.5.2\n';
    const pubspecYes = 'name: app\ndependencies:\n  bitsdojo_window: 0.1.6\n';
    const checks = [
      ['pc-no', packagePresenceFromTexts({ packageConfigText: cfgNo }, 'bitsdojo_window'), false, 'package-config'],
      ['pc-yes', packagePresenceFromTexts({ packageConfigText: cfgYes }, 'bitsdojo_window'), true, 'package-config'],
      ['lock-no', packagePresenceFromTexts({ lockText: lockNo }, 'bitsdojo_window'), false, 'pubspec-lock'],
      ['lock-yes', packagePresenceFromTexts({ lockText: lockYes }, 'bitsdojo_window'), true, 'pubspec-lock'],
      ['graph-no', packagePresenceFromTexts({ graphText: graphNo }, 'bitsdojo_window'), false, 'project-graph'],
      ['pubspec-no', packagePresenceFromTexts({ pubspecText: pubspecNo }, 'bitsdojo_window'), false, 'pubspec'],
      ['pubspec-yes', packagePresenceFromTexts({ pubspecText: pubspecYes }, 'bitsdojo_window'), true, 'pubspec'],
    ];
    const ok = checks.every(([, got, want, by]) => got.present === want && got.by === by)
      && packagePresenceFromTexts({}, 'bitsdojo_window').present === null;
    push('D8', '依赖判定：四种证据都正确，无证据返回 null（不得默认 present）',
      ok, checks.map(([id, got]) => `${id}=${got.present}/${got.by}`).join(' '));
  }

  // D9 端到端负向：lock 里没有 bitsdojo_window（本机 pub-cache 有）→ 必须 not-present，
  //    不得插 fork override 去引入 bitsdojo_window_windows 的 win32 ^5.1.1。
  {
    const root = await mkdtemp(path.join(tmpdir(), 'desktop-window-absent-'));
    try {
      await writeFile(path.join(root, 'pubspec.yaml'), 'name: app\ndependencies:\n  window_manager: 0.5.2\n  win32: 6.4.0\n', 'utf8');
      await writeFile(path.join(root, 'pubspec.lock'), 'packages:\n  window_manager:\n    version: "0.5.2"\n  win32:\n    version: "6.4.0"\n', 'utf8');
      const stale = 'dependency_overrides:\n  bitsdojo_window:\n    path: .flutter-ohos/forks/bitsdojo_window\n  intl: ^0.20.2\n';
      await writeFile(path.join(root, 'pubspec_overrides.yaml'), stale, 'utf8');
      await mkdir(path.join(root, '.flutter-ohos', 'forks', 'bitsdojo_window'), { recursive: true });
      const r = await runApply({ projectDir: root });
      const ov = await readFile(path.join(root, 'pubspec_overrides.yaml'), 'utf8');
      const forkLeft = existsSync(path.join(root, '.flutter-ohos', 'forks', 'bitsdojo_window'));
      push('D9', '负向：lock 不含该包时 not-present，并清掉上次误插的 override/fork（保留其它 override）',
        r.plan.status === 'not-present' && r.overridesAction === 'removed-stale'
        && !ov.includes('bitsdojo_window') && ov.includes('intl: ^0.20.2') && !forkLeft,
        `status=${r.plan.status} action=${r.overridesAction} fork=${forkLeft}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const failed = results.filter((r) => !r.pass);
  const out = { schema: 'flutter-ohos-expert/self-test@1', script: 'patch_desktop_window.mjs', ok: failed.length === 0, total: results.length, failed: failed.length, results };
  await emit(out, { exitCode: failed.length ? 1 : 0 });
  return failed.length ? 1 : 0;
}

async function cli() {
  const args = parseArgs();
  if (args['self-test']) return runSelfTest();
  return runCli(args);
}

if (isCliEntry(import.meta.url)) {
  await main('patch-desktop-window', cli);
}

export default { patchAppWindowText, planOne, runApply, OHOS_WINDOW_DART, KNOWN, packagePresenceFromTexts };
