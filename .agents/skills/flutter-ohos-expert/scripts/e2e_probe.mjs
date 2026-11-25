#!/usr/bin/env node
/**
 * 应用内 [E2E] 探针：把 benchmark 的功能清单编译成 integration_test，
 * 在真机上跑一遍并把结果写成 features.json。
 *
 * 为什么需要它：
 *   HarmonyOS PC 上 `uitest dumpLayout` 只看到 XComponent，Flutter 语义树进不了
 *   外部控件树，于是外部探针全 SKIP、功能完备度永远是 null。应用内探针在 App
 *   自己的进程里用 WidgetTester 找控件、点按钮、读输入框，不依赖系统无障碍树。
 *
 * 三条硬约束：
 *   ① 只写测试脚手架：integration_test/ 下的生成文件 + dev_dependencies 两行，
 *      都由 provenance 登记；绝不改业务 Dart 代码。
 *   ② 结果只经 [E2E] 协议回传；FAIL 必须带 reason，SKIP 必须说明为什么没测。
 *   ③ 全 SKIP 时 ratio 必须是 null —— 没测不等于 100%，也不等于 0%。
 *
 * 用法：
 *   node scripts/e2e_probe.mjs --project <dir> --features <manifest.json> \
 *     --out <results>/<id> --device ohos-local --apply [--flutter <path>]
 *   node scripts/e2e_probe.mjs --self-test
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import {
  emit, isCliEntry, main, parseArgs, readJson, run,
} from './shared/utils.mjs';
import { recordProvenance } from './patch_ohos.mjs';

const PROBE_REL = 'integration_test/flutter_ohos_e2e_test.dart';

/**
 * 从 `flutter devices` 输出解析设备 id（兼容人类可读与 --machine 两种形态）。
 * ★ 实测坑（HarmonyOS PC）：hdc list targets 给的是 `127.0.0.1:38381`，
 *   但 `flutter test -d` 只认 `flutter devices` 的名字（如 `ohos-local`）。
 *   两个命名空间不等价；把 hdc id 直接传给 flutter test 会立即报
 *   "No supported devices found"，整轮 E2E 白跑。
 */
export function flutterDeviceIds(text) {
  const ids = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        const j = JSON.parse(t);
        if (j?.id) ids.push(String(j.id));
        continue;
      } catch { /* 不是 JSON 行，按人类可读格式继续 */ }
    }
    // HarmonyOS (desktop) • ohos-local • ohos-arm64 • HarmonyOS 7.0.0.109 (API 26) ohos-arm64
    const m = /•\s*([^\s•]+)\s*•/.exec(line);
    if (m) ids.push(m[1]);
  }
  return [...new Set(ids)];
}

/** `flutter test` 报找不到设备时，返回可复用的命名空间提示；没有该报错返回 null。 */
export function deviceResolutionHint(text) {
  const s = String(text ?? '');
  if (!/No supported devices found/i.test(s)) return null;
  const candidates = flutterDeviceIds(s);
  return {
    reason: 'flutter-device-id-mismatch',
    candidates,
    hint: candidates.length
      ? `flutter test -d 只认 flutter devices 的名字；当前可选：${candidates.join(', ')}`
      : 'flutter test 没有可用设备；先确认 hdc 已连接且 flutter doctor 能列出设备',
  };
}

/** 解析 hilog/测试 stdout 里的 [E2E] 行。未知状态不静默丢弃，单独计数。 */
export function parseE2E(text) {
  const re = /\[E2E\]\s+(\S+)\s+([A-Z_]+)\s+(\d+)ms\s*::\s*(.*)/g;
  const known = new Set(['PASS', 'FAIL', 'UNSUPPORTED', 'SKIP']);
  const seen = new Map();
  const unknownStatus = [];
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null) {
    const id = m[1].trim();
    if (id === 'summary' || id === 'coverage.not_supported_codes') continue;
    const status = m[2];
    if (!known.has(status)) { unknownStatus.push(id + ':' + status); continue; }
    if (seen.has(id)) continue;
    const rest = (m[4] ?? '').trim();
    const meta = /plugin=(\S+)\s+api=(\S+)(?:\s+reason=(\S+))?\s*\|\s*(.*)/.exec(rest);
    seen.set(id, {
      id,
      name: id,
      status,
      ms: Number(m[3]),
      plugin: meta ? meta[1] : 'ui',
      api: meta ? meta[2] : '-',
      reason: meta && meta[3] ? meta[3] : '',
      detail: meta ? meta[4].trim() : rest,
      logClean: true,
    });
  }
  return { features: [...seen.values()], unknownStatus };
}

/**
 * 汇总口径必须与 eval_report.judgeFeatures 一致：
 * total = PASS + FAIL + UNSUPPORTED（SKIP 不进分母），ratio 在 total=0 时为 null。
 */
export function summarize(features) {
  const list = Array.isArray(features) ? features : [];
  const cnt = (s) => list.filter((f) => f.status === s).length;
  const passed = cnt('PASS'); const failed = cnt('FAIL');
  const unsupported = cnt('UNSUPPORTED'); const skipped = cnt('SKIP');
  const total = passed + failed + unsupported;
  return {
    total, passed, failed, unsupported, skipped,
    ratio: total ? Number((passed / total).toFixed(4)) : null,
    note: total
      ? '分母=' + total + '（SKIP ' + skipped + ' 项未计入）'
      : '全部 SKIP 或没有探针结果：功能完备度不可计算（不是 0%，也不是 100%）',
  };
}

/** 在 pubspec 的 dev_dependencies 段插入 integration_test（幂等）。 */
export function ensureIntegrationTestDep(pubspecText) {
  const text = String(pubspecText ?? '');
  if (/^\s*integration_test\s*:/m.test(text)) return { text, changed: false };
  const anchor = /^dev_dependencies:\s*$/m;
  if (!anchor.test(text)) {
    return { text: text + (text.endsWith('\n') ? '' : '\n') + '\ndev_dependencies:\n  integration_test:\n    sdk: flutter\n', changed: true };
  }
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /^dev_dependencies:\s*$/.test(l));
  lines.splice(i + 1, 0, '  integration_test:', '    sdk: flutter');
  return { text: lines.join('\n'), changed: true };
}

/** 工程入口：package:<name>/main.dart（main.dart 不存在则报错，不猜）。 */
export function entrypointOf(pubspecText, target = 'lib/main.dart') {
  const m = /^name\s*:\s*([A-Za-z0-9_]+)/m.exec(String(pubspecText ?? ''));
  if (!m) throw new Error('pubspec.yaml 缺 name，无法定位应用入口');
  return 'package:' + m[1] + '/' + target.replace(/^lib\//, '');
}

function s(v) { return v == null ? '' : String(v); }

/** 由功能清单渲染 integration_test 源码。逐字节确定，不读外部模板。 */
export function renderProbe(manifest, importUri) {
  const json = JSON.stringify(manifest);
  if (json.includes("'''")) throw new Error("功能清单含 '''，无法安全内联为 Dart raw string");
  return `// GENERATED by flutter-ohos-expert/scripts/e2e_probe.mjs — do not edit by hand.
// 应用内 [E2E] 探针：在 App 进程里跑功能清单，经 [E2E] 协议回传结果。
//
// 三条来自真机实测的硬约束（改了会静默丢结果）：
//   ① 所有 feature 放进**单个** testWidgets：每个 testWidgets 各调一次 app.main()
//      会让 LiveTestWidgetsFlutterBinding 停在 inTest，第 2 个起框架层断言
//      '!inTest': is not true，测试体根本不执行。
//   ② App 只挂载一次：该 App 的 initState 调用 SharedPreferences.setPrefix，
//      二次 runApp 抛 "setPrefix cannot be called after getInstance"。
//   ③ feature 之间用 _reset 回首页（关抽屉 + popUntil 根路由），而不是重启 App。
//   ④ App 在 initState 里发起的插件调用可能异步抛 PlatformException。必须在
//      每次 pump 后 takeException() 排空，否则整个 testWidgets 结束时才抛，
//      一条结果都回传不了；排空后按 feature 归因为 E_ASYNC_PLATFORM。
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import '${importUri}' as app;

const String _manifest = r'''${json}''';

String _s(Object? v) => v == null ? '' : v.toString();

String _clip(String v, int n) {
  final one = v.replaceAll(RegExp(r'\\s+'), ' ').trim();
  return one.length <= n ? one : one.substring(0, n);
}

String _san(String v) => v.replaceAll(RegExp(r'[^A-Za-z0-9_.:-]+'), '_');

String _dumpTexts(WidgetTester t) {
  final out = <String>[];
  for (final e in find.byType(Text).evaluate()) {
    final w = e.widget as Text;
    final s = (w.data ?? w.textSpan?.toPlainText() ?? '').trim();
    if (s.isNotEmpty && !out.contains(s)) out.add(s);
    if (out.length >= 16) break;
  }
  return out.join('/');
}

/// 当前 feature 执行期间被测试 binding 捕获的异步异常。
/// 插件通道错误（如 OHOS 未实现的 Pigeon channel）发生在 App 的 initState
/// 异步回调里，不在 _step 的 try 范围内；不主动 drain 会在整个 testWidgets
/// 结束时抛出，后续 feature 一条都跑不到。
final List<String> _asyncErrors = <String>[];

void _drainAsync(WidgetTester t) {
  Object? e;
  while ((e = t.takeException()) != null) {
    final one = e.runtimeType.toString() + ':' + _clip(e.toString(), 200);
    if (!_asyncErrors.contains(one)) _asyncErrors.add(one);
  }
}

/// 在子 Zone 里跑整段探针：App 自己 initState 里发起的异步插件调用抛错时，
/// 错误先到这里，而不是穿透到 testWidgets 的默认错误处理器把整条用例判失败。
/// 子 Zone 继承全部 zoneValues，TestAsyncUtils 的异步保护不受影响。
Future<void> _guarded(Future<void> Function() body) {
  final done = Completer<void>();
  runZonedGuarded(() async {
    try {
      await body();
      done.complete();
    } catch (e, st) {
      done.completeError(e, st);
    }
  }, (e, st) {
    final one = e.runtimeType.toString() + ':' + _clip(e.toString(), 200);
    if (!_asyncErrors.contains(one)) _asyncErrors.add(one);
  });
  return done.future;
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  final m = jsonDecode(_manifest) as Map<String, dynamic>;
  final feats = (m['features'] as List).cast<Map<String, dynamic>>();
  testWidgets('flutter_ohos_e2e_features', (WidgetTester tester) async {
    await _guarded(() async {
    // 只挂载一次（见文件头 ②）。之后每个 feature 前用 _reset 回到首页。
    app.main();
    await _settle(tester);
    await _ensureHome(tester);
    for (final f in feats) {
      final id = _s(f['id']);
      final name = _s(f['name']);
      final cat = _s(f['category']);
      final sw = Stopwatch()..start();
      var status = 'PASS';
      var reason = '';
      var detail = '';
      final notes = <String>[];
      _asyncErrors.clear();
      try {
        final steps = ((f['steps'] as List?) ?? const []).cast<Map<String, dynamic>>();
        for (final st in steps) {
          final r = await _step(tester, st);
          if (r.startsWith('SKIP:')) {
            status = 'SKIP';
            reason = _san(_clip(r.substring(5), 60));
            detail = r.substring(5);
            break;
          }
          notes.add(r);
        }
      } catch (e) {
        status = 'FAIL';
        reason = _san(_clip(e.toString(), 80));
        detail = e.toString();
      }
      // 异步插件错误单独归因：步骤本身可能都过了，但 App 因平台通道缺失
      // 抛出的异常同样是该功能不可用的证据，不能静默吞掉。
      if (status != 'FAIL' && _asyncErrors.isNotEmpty) {
        status = 'FAIL';
        reason = 'E_ASYNC_PLATFORM';
        detail = '异步平台异常: ' + _asyncErrors.join(' | ');
      }
      sw.stop();
      final body = status == 'PASS' ? notes.join(' ; ') : detail;
      final meta = reason.isEmpty
          ? 'plugin=ui api=' + cat
          : 'plugin=ui api=' + cat + ' reason=' + reason;
      debugPrint('[E2E] ' + id + ' ' + status + ' ' + sw.elapsedMilliseconds.toString()
          + 'ms :: ' + meta + ' | ' + _clip(body, 400));
      await _reset(tester);
    }
    });
  });
}

Future<void> _ensureHome(WidgetTester t) async {
  // 欢迎引导页（ScreenWelcome）只有图片 + 右下角 FAB，没有 Text。
  // 新装/清数据后 welcomeFinished=false 会先落在这里，主界面功能全部找不到控件。
  // 按 App 自己的流程点 FAB 前进 3 页 -> 置 welcomeFinished -> 进 MainApp（不直接改业务）。
  for (var i = 0; i < 5; i += 1) {
    if (find.byType(AppBar).evaluate().isNotEmpty) return;
    final fab = find.byType(FloatingActionButton);
    if (fab.evaluate().isEmpty) break;
    await t.tap(fab.first);
    await t.pump(const Duration(milliseconds: 350));
    await t.pump(const Duration(milliseconds: 350));
  }
  await _settle(t);
}

Future<void> _reset(WidgetTester t) async {
  // 关抽屉：Drawer 不是 Navigator 路由，popUntil 管不到。
  try {
    final scaf = find.byType(Scaffold);
    if (scaf.evaluate().isNotEmpty) {
      t.state<ScaffoldState>(scaf.first).closeDrawer();
    }
  } catch (_) {}
  // 退回根路由（首页）：把设置页之类被 push 的页面弹掉。
  try {
    final nav = find.byType(Navigator);
    if (nav.evaluate().isNotEmpty) {
      t.state<NavigatorState>(nav.first).popUntil((r) => r.isFirst);
    }
  } catch (_) {}
  try {
    await t.pump(const Duration(milliseconds: 100));
    await _settle(t);
  } catch (_) {}
}

Future<void> _settle(WidgetTester t) async {
  // 固定步进：该 App 主界面有 indeterminate LinearProgressIndicator，pumpAndSettle 永远等不到静止。
  await t.pump();
  _drainAsync(t);
  for (var i = 0; i < 10; i += 1) {
    await t.pump(const Duration(milliseconds: 150));
    _drainAsync(t);
  }
  if (t.allWidgets.length <= 3) throw StateError('控件树为空：应用没有渲染');
}

Finder _findText(String s) {
  final exact = find.text(s);
  if (exact.evaluate().isNotEmpty) return exact;
  return find.textContaining(s);
}

Finder _findType(String name) {
  if (name == 'TextInput') return find.byType(EditableText);
  if (name == 'XComponent') {
    return find.byWidgetPredicate((w) {
      final r = w.runtimeType.toString();
      return r.contains('XComponent') || r.contains('OhosView') || r.contains('PlatformView') || r.contains('Texture');
    });
  }
  if (name == 'Button') {
    final icon = find.byType(IconButton);
    if (icon.evaluate().isNotEmpty) return icon;
    return find.byWidgetPredicate((w) => w is ButtonStyleButton || w.runtimeType.toString().contains('Button'));
  }
  if (name == 'Header') return find.byType(AppBar);
  return find.byWidgetPredicate((w) => w.runtimeType.toString() == name);
}

Future<void> _assert(WidgetTester t, Map<String, dynamic> ex) async {
  final te = ex['textExists'];
  if (te is List) {
    for (final s0 in te) {
      final s1 = _s(s0);
      if (_findText(s1).evaluate().isEmpty) {
        throw StateError('缺少文本:' + s1 + ' | have:' + _dumpTexts(t));
      }
    }
  }
  final tn = ex['textNotExists'];
  if (tn is List) {
    for (final s0 in tn) {
      final s1 = _s(s0);
      if (_findText(s1).evaluate().isNotEmpty) {
        throw StateError('不应出现文本:' + s1 + ' | have:' + _dumpTexts(t));
      }
    }
  }
  final tc = ex['textContains'];
  if (tc != null) {
    final s1 = _s(tc);
    if (find.textContaining(s1).evaluate().isEmpty) {
      throw StateError('缺少含文本:' + s1 + ' | have:' + _dumpTexts(t));
    }
  }
  final ty = ex['typeExists'];
  if (ty != null) {
    final s1 = _s(ty);
    if (_findType(s1).evaluate().isEmpty) {
      throw StateError('缺少控件类型:' + s1 + ' | have:' + _dumpTexts(t));
    }
  }
  final n = ex['nodeCountMin'];
  if (n is num) {
    if (t.allWidgets.length < n.toInt()) {
      throw StateError('控件树规模不足:' + t.allWidgets.length.toString() + '<' + n.toString() + ' | have:' + _dumpTexts(t));
    }
  }
  final iv = ex['inputValueContains'];
  if (iv != null) {
    final w = t.widget<EditableText>(find.byType(EditableText).first);
    if (!w.controller.text.contains(_s(iv))) {
      throw StateError('输入框内容不符:' + w.controller.text);
    }
  }
}

Future<void> _click(WidgetTester t, Map<String, dynamic> loc) async {
  Finder f;
  if (loc['text'] != null) f = _findText(_s(loc['text']));
  else if (loc['textContains'] != null) f = find.textContaining(_s(loc['textContains']));
  else if (loc['type'] != null) f = _findType(_s(loc['type']));
  else throw StateError('locator 缺 selector');
  final els = f.evaluate().toList();
  if (els.isEmpty) throw StateError('点击目标不存在:' + jsonEncode(loc) + ' | have:' + _dumpTexts(t));
  final pos = _s(loc['position']);
  if (pos == 'topLeft') {
    final size = t.view.physicalSize / t.view.devicePixelRatio;
    Element? pick;
    var best = double.infinity;
    for (final e in els) {
      final r = e.renderObject;
      if (r is! RenderBox || !r.hasSize) continue;
      final c = r.localToGlobal(r.size.center(Offset.zero));
      if (c.dx <= size.width * 0.35 && c.dy <= size.height * 0.25 && c.dx + c.dy < best) {
        best = c.dx + c.dy;
        pick = e;
      }
    }
    if (pick != null) {
      final r = pick.renderObject as RenderBox;
      await t.tapAt(r.localToGlobal(r.size.center(Offset.zero)));
      return;
    }
  }
  await t.tap(f.first);
}

Future<String> _step(WidgetTester t, Map<String, dynamic> st) async {
  final a = _s(st['action']);
  if (a == 'assert') {
    final ex = ((st['expect'] as Map?) ?? const {}).cast<String, dynamic>();
    await _assert(t, ex);
    await _settle(t);
    return 'assert:' + ex.keys.join('+');
  }
  if (a == 'click') {
    final loc = ((st['locator'] as Map?) ?? const {}).cast<String, dynamic>();
    await _click(t, loc);
    await _settle(t);
    return 'click:' + (loc['text'] ?? loc['textContains'] ?? loc['type'] ?? '?').toString();
  }
  if (a == 'back') {
    await t.binding.handlePopRoute();
    await _settle(t);
    return 'back';
  }
  if (a == 'inputText') {
    await t.enterText(find.byType(EditableText).first, _s(st['text']));
    await _settle(t);
    return 'input:' + _s(st['text']);
  }
  if (a == 'restart') {
    return 'SKIP:integration_test 同进程无法真正重启应用，重启持久化需独立两轮';
  }
  throw StateError('未知 action:' + a);
}
`;
}
function sha256(text) { return createHash('sha256').update(text, 'utf8').digest('hex'); }

async function runSelfTest() {
  const results = [];
  const push = (id, name, pass, got) => results.push({ id, name, pass, got });
  const man = { schema: 'flutter-ohos-expert/feature-manifest@1', features: [
    { id: 'F01', name: '启动', category: 'launch', steps: [{ action: 'assert', expect: { textExists: ['模型选择'] } }] },
    { id: 'F02', name: '重启', category: 'storage', steps: [{ action: 'restart' }] },
  ] };

  // T1 渲染：入口 import 与清单内联，且不破坏 Dart raw string
  {
    const src = renderProbe(man, 'package:demo/main.dart');
    push('T1', '渲染：入口 import、清单 JSON 内联、无 \'\'\' 冲突',
      src.includes("import 'package:demo/main.dart' as app;") && src.includes('r\'\'\'') && src.includes('"F01"'),
      'len=' + src.length);
  }
  // T2 解析：四态、去重、未知状态单列
  {
    const text = [
      '[E2E] F01 PASS 12ms :: plugin=ui api=launch | ok',
      '[E2E] F01 FAIL 9ms :: plugin=ui api=launch | dup',
      '[E2E] F02 SKIP 0ms :: plugin=ui api=storage reason=no-restart | x',
      '[E2E] F03 UNSUPPORTED 3ms :: plugin=x api=y reason=E_NO_SUPPORT | z',
      '[E2E] F04 BOGUS 1ms :: plugin=x api=y | z',
    ].join('\n');
    const r = parseE2E(text);
    push('T2', '解析：首个同 id 生效、未知状态不静默丢弃',
      r.features.length === 3 && r.features[0].status === 'PASS'
      && r.features.find((f) => f.id === 'F03').reason === 'E_NO_SUPPORT'
      && r.unknownStatus.length === 1,
      JSON.stringify({ n: r.features.length, unknown: r.unknownStatus }));
  }
  // T3 汇总：全 SKIP → ratio null（负向：不得算 100 或 0）
  {
    const allSkip = summarize([{ status: 'SKIP' }, { status: 'SKIP' }]);
    const mixed = summarize([{ status: 'PASS' }, { status: 'FAIL' }, { status: 'SKIP' }]);
    push('T3', '汇总：全 SKIP→null；PASS 1 / 分母 2 = 0.5（SKIP 不进分母）',
      allSkip.ratio === null && mixed.total === 2 && mixed.ratio === 0.5,
      JSON.stringify({ allSkip: allSkip.ratio, mixed: mixed.ratio }));
  }
  // T4 dev_dependencies 幂等（负向：不得重复插入）
  {
    const a = ensureIntegrationTestDep('name: demo\n\ndev_dependencies:\n  flutter_test:\n    sdk: flutter\n');
    const b = ensureIntegrationTestDep(a.text);
    push('T4', '注入 integration_test：一次插入、二次零改动',
      a.changed && b.changed === false && (a.text.match(/integration_test:/g) || []).length === 1,
      'changed=' + a.changed + '/' + b.changed);
  }
  // T5 入口解析
  {
    const uri = entrypointOf('name: ollama_app\n');
    let threw = false;
    try { entrypointOf('description: x\n'); } catch (_) { threw = true; }
    push('T5', '入口解析：package:<name>/main.dart；缺 name 必须报错（不猜）',
      uri === 'package:ollama_app/main.dart' && threw, uri);
  }
  // T6 负向：没有 [E2E] 行时 features 为空，汇总 ratio 必须 null
  {
    const r = parseE2E('random log without protocol');
    const s = summarize(r.features);
    push('T6', '无 [E2E] 行：features 为空且 ratio=null（不判 0 也不判 100）',
      r.features.length === 0 && s.ratio === null, JSON.stringify(s));
  }
  // T7 负向：期望清单（只有 expect 没有 steps 校验标记）不得当结果
  {
    const src = renderProbe({ features: [{ id: 'X', steps: [] }] }, 'package:d/main.dart');
    push('T7', '生成源码必须把每个 feature 的 steps 逐条执行（不得只统计数量）',
      src.includes("for (final st in steps)") && src.includes('await _step(tester, st)'),
      'ok');
  }
  // T8 负向：App 异步抛出的平台异常必须被 takeException 排空并按 feature 归因；
  //    否则首个异步插件错误会让整个 testWidgets 结束，后续 feature 一条都跑不到。
  {
    const src = renderProbe({ features: [{ id: 'X', steps: [] }] }, 'package:d/main.dart');
    push('T8', '生成源码：异步插件异常由子 Zone 接管 + takeException 兜底，且不使用 pumpAndSettle',
      src.includes('runZonedGuarded') && src.includes('_drainAsync(t)')
      && src.includes('takeException()') && !/pumpAndSettle\s*\(/.test(src),
      'zone=' + src.includes('runZonedGuarded') + ' drain=' + src.includes('_drainAsync(t)')
      + ' settleCall=' + /pumpAndSettle\s*\(/.test(src));
  }

  // T9 中止原因提取：Flutter 会把通道名折到下一行，压平后必须带出完整通道名。
  {
    const text = 'build ok\nPlatformException(channel-error, Unable to establish connection on channel:\n'
      + '"dev.flutter.pigeon.foo.BarAPI.call"., null, null)\nSome tests failed.';
    push('T9', '中止原因提取：跨行错误压平后保留完整通道名',
      abortHint(text).includes('PlatformException') && abortHint(text).includes('dev.flutter.pigeon.foo'),
      abortHint(text));
  }

  // T10 通道解析：pigeon 通道与普通 MethodChannel 都要归因到具体插件。
  {
    const a = channelOf('Unable to establish connection on channel: "dev.flutter.pigeon.flutter_install_referrer.InstallReferrerInternalAPI.detectReferrer"., null');
    const b = channelOf('MissingPluginException(No implementation found for method locales on channel speech_to_text)');
    push('T10', '通道解析：pigeon 取第 4 段为插件、普通通道取通道名，method 单独保留',
      a?.plugin === 'flutter_install_referrer' && a?.api === 'InstallReferrerInternalAPI.detectReferrer'
      && b?.plugin === 'speech_to_text' && b?.api === 'locales',
      JSON.stringify({ a, b }));
  }

  // T11 负向：超长通道名超出 abortHint 窗口时，channelOf 必须仍能解析出完整插件名；
  //    普通通道（反向域名/路径）取最后一段作为插件名。
  {
    const longCh = 'dev.flutter.pigeon.flutter_install_referrer.InstallReferrerInternalAPI.detectReferrer';
    const padded = 'x'.repeat(300) + ' PlatformException(channel-error, Unable to establish connection on channel: "'
      + longCh + '"., null, null)';
    const a = channelOf(padded);
    const b = channelOf('MissingPluginException(No implementation found for method locales on channel plugin.csdcorp.com/speech_to_text)');
    push('T11', '长通道名/斜杠通道：插件归因不因截断或路径前缀而错',
      a?.plugin === 'flutter_install_referrer' && a?.channel === longCh
      && b?.plugin === 'speech_to_text' && b?.channel === 'plugin.csdcorp.com/speech_to_text',
      JSON.stringify({ a, b }));
  }

  // T12 ★ 设备命名空间：hdc 的 ip:port 不是 flutter 的设备名（P-191）
  //   负向：没有 "No supported devices found" 时不得触发回退提示。
  {
    const sample = 'No supported devices found with name or id matching \'127.0.0.1:38381\'.\n\n'
      + 'The following devices were found:\n'
      + 'HarmonyOS (desktop) • ohos-local • ohos-arm64 • HarmonyOS 7.0.0.109 (API 26) ohos-arm64\n';
    const h = deviceResolutionHint(sample);
    const machine = flutterDeviceIds('{"id":"ohos-local","name":"HarmonyOS"}\n');
    push('T12', '设备命名空间：hdc ip:port 不匹配时给出 flutter 设备名候选（负向：无该报错不触发）',
      h?.reason === 'flutter-device-id-mismatch' && h.candidates.includes('ohos-local')
      && machine.includes('ohos-local') && deviceResolutionHint('all good') === null,
      JSON.stringify({ candidates: h?.candidates, machine }));
  }

  const failed = results.filter((r) => !r.pass);
  await emit({
    schema: 'flutter-ohos-expert/e2e-probe-selftest@1',
    ok: failed.length === 0,
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    failures: failed.map((r) => ({ id: r.id, name: r.name, got: r.got })),
    results,
  });
  return failed.length === 0 ? 0 : 1;
}

/** 从测试进程输出里摘一条最可能的崩溃原因，用于给被中止的 feature 留证据。 */
/** 从通道错误里解析出插件名与 API，归因到具体插件而不是笼统的 ui.settings。 */
export function channelOf(hint) {
  const text = String(hint ?? '');
  let m = /Unable to establish connection on channel:\s*"?([^"\s]+)"?/.exec(text);
  if (m) {
    const ch = m[1].replace(/[.,;:)]+$/, '');
    const parts = ch.split('.');
    if (parts[0] === 'dev' && parts[1] === 'flutter' && parts[2] === 'pigeon' && parts.length >= 5) {
      return { channel: ch, plugin: parts[3], api: parts.slice(4).join('.') };
    }
    // 普通通道名常是反向域名 + 路径（plugin.csdcorp.com/speech_to_text），
    // 插件名取最后一段才可读；整条通道名仍保留在 channel 字段供复核。
    return { channel: ch, plugin: ch.split('/').pop() || ch, api: ch };
  }
  m = /No implementation found for method (\S+) on channel (\S+)/.exec(text);
  if (m) {
    const ch = m[2].replace(/[.,;:)]+$/, '');
    return { channel: ch, plugin: ch.split('/').pop() || ch, api: m[1] };
  }
  return null;
}

export function abortHint(text) {
  // Flutter 的错误信息会把通道名折到下一行，逐行取会把最关键的 channel 截掉。
  // 先把整段压成一行，再围绕关键字取窗口。
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const re = /PlatformException|MissingPluginException|Unable to establish connection|EXCEPTION CAUGHT|Unable to start the app|VM Service/i;
  const m = re.exec(flat);
  const pick = m ? flat.slice(m.index, m.index + 260) : flat.slice(-260);
  return pick || '无输出';
}

async function runProbe(args) {
  const projectDir = path.resolve(s(args.project));
  const featPath = path.resolve(s(args.features));
  const outDir = path.resolve(s(args.out));
  let device = s(args.device) || 'ohos-local';
  const requestedDevice = device;
  const manifest = (await readJson(featPath)).value;
  if (!manifest || !Array.isArray(manifest.features) || !manifest.features.length) {
    throw new Error('功能清单无效或为空: ' + featPath);
  }
  if (manifest.features.some((f) => !Array.isArray(f.steps))) {
    throw new Error('功能清单里有 feature 缺 steps —— 这是期望清单，不能直接执行');
  }
  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  const pubspec = await readFile(pubspecPath, 'utf8');
  const importUri = entrypointOf(pubspec, s(args.target) || 'lib/main.dart');
  const probePath = path.join(projectDir, PROBE_REL);
  const fullSource = renderProbe(manifest, importUri);

  const applied = [];
  if (args.apply) {
    await mkdir(path.dirname(probePath), { recursive: true });
    await writeFile(probePath, fullSource, 'utf8');
    applied.push(PROBE_REL);

    const dep = ensureIntegrationTestDep(pubspec);
    if (dep.changed) {
      await writeFile(pubspecPath, dep.text, 'utf8');
      applied.push('pubspec.yaml');
    }
    // 归因：生成文件用 sha256，pubspec 用逐行白名单 —— 两条都能被 eval_report 复核。
    await recordProvenance(projectDir, '.flutter-ohos', [
      { path: PROBE_REL, by: 'e2e_probe', reason: '生成应用内 [E2E] 探针', sha256: sha256(fullSource) },
      { path: 'pubspec.yaml', by: 'e2e_probe', reason: '注入 integration_test dev 依赖',
        allowedAdds: ['  integration_test:', '    sdk: flutter'] },
    ]);
  }

  // 依赖解析必须离线优先：本机缓存已具备时，联网解析会卡到超时（实测 >10min）。
  const pub = await run(s(args.flutter) || 'flutter', ['pub', 'get', '--offline'], { cwd: projectDir, timeoutMs: 300_000 });
  if (!pub.ok) throw new Error('flutter pub get --offline 失败: ' + (pub.stderr || pub.stdout || '').slice(0, 400));

  // ── 分段续跑 ────────────────────────────────────────────────────────────
  // App 可能在某个 feature 里被它自己的插件异步错误打死（实测 l1_ollama 的
  // 关于页触发 flutter_install_referrer channel-error），整个 testWidgets 结束，
  // 后面的 feature 一条都跑不到。这里把已测得的结果留下，从第一个缺失的
  // feature 重新起一轮；崩掉的那条记为 FAIL/E_TEST_ABORT，不冒充 PASS。
  const maxAttempts = Math.max(1, Number(args['max-attempts'] ?? 4));
  const resultsById = new Map();
  const attempts = [];
  let pending = manifest.features.slice();
  let unknownStatus = [];
  let last = null;
  let lastSrc = '';
  for (let n = 0; n < maxAttempts && pending.length; n += 1) {
    const subset = { ...manifest, features: pending };
    lastSrc = renderProbe(subset, importUri);
    if (args.apply) await writeFile(probePath, lastSrc, 'utf8');
    const t0 = Date.now();
    const r = await run(s(args.flutter) || 'flutter', ['test', PROBE_REL, '-d', device], {
      cwd: projectDir, timeoutMs: Number(args['timeout-ms'] ?? 1_500_000), env: process.env,
    });
    const ms = Date.now() - t0;
    last = r;
    const fullText = (r.stdout || '') + '\n' + (r.stderr || '');
    const parsed = parseE2E(fullText);
    const devHint = deviceResolutionHint(fullText);
    unknownStatus = unknownStatus.concat(parsed.unknownStatus);
    for (const f of parsed.features) resultsById.set(f.id, f);
    const done = new Set(parsed.features.map((f) => f.id));
    const missing = pending.filter((f) => !done.has(f.id));
    attempts.push({
      attempt: n + 1,
      exitCode: r.code ?? null,
      durationMs: ms,
      requested: pending.map((f) => f.id),
      measured: [...done],
      abortedAt: missing.length && parsed.features.length ? missing[0].id : null,
      stdoutTail: (r.stdout || '').split('\n').slice(-30),
      stderrTail: (r.stderr || '').split('\n').slice(-15),
      ...(devHint ? { deviceHint: devHint } : {}),
    });
    if (!missing.length) { pending = []; break; }
    if (!parsed.features.length) {
      // 设备名不匹配且恰好只有一个候选：换名重试同一批 feature（不消耗 pending）。
      // 只做唯一候选的确定性回退，多个设备时宁可报错也不猜。
      const only = devHint?.candidates?.length === 1 ? devHint.candidates[0] : null;
      if (only && only !== device && n + 1 < maxAttempts) {
        attempts[attempts.length - 1].deviceFallback = { from: device, to: only, reason: devHint.reason };
        device = only;
        continue;
      }
      // 一条结果都没有 = 应用没起来或启动即崩，继续重试只会复读同一错误。
      // 不把第一条 feature 伪造成 FAIL，保留为未测。
      pending = missing;
      break;
    }
    const crash = missing[0];
    // ★ 通道名要用**未截断**的全文解析：abortHint 只取 260 字窗口，
    //   长通道名（如 dev.flutter.pigeon.flutter_install_referrer....）会被切一半，
    //   实测解析出 plugin=dev、api=dev.flutter.pigeon.flutter_。detail 仍用窗口。
    const hint = abortHint(fullText);
    const channelMissing = /channel-error|MissingPluginException|No implementation found/i.test(hint);
    const ch = channelMissing ? channelOf(fullText) : null;
    resultsById.set(crash.id, {
      id: crash.id,
      name: crash.name,
      status: 'FAIL',
      ms: 0,
      plugin: ch?.plugin ?? 'ui',
      api: ch?.api ?? (crash.category || 'ui'),
      channel: ch?.channel ?? null,
      reason: channelMissing ? 'E_PLUGIN_CHANNEL_MISSING' : 'E_TEST_ABORT',
      detail: (channelMissing ? '平台通道缺失导致测试进程中止: ' : '测试进程在该功能执行中中止: ') + hint,
      logClean: false,
    });
    pending = missing.slice(1);
  }
  // 恢复完整清单源码，保证磁盘上的探针与 provenance 登记的 sha256 一致。
  if (args.apply) await writeFile(probePath, fullSource, 'utf8');

  const byId = new Map(manifest.features.map((f) => [f.id, f]));
  const features = manifest.features
    .map((f) => {
      const got = resultsById.get(f.id);
      if (!got) return null;
      return { ...got, name: f.name ?? got.name, category: f.category ?? 'ui' };
    })
    .filter(Boolean);
  const unmeasured = manifest.features.filter((f) => !resultsById.has(f.id)).map((f) => f.id);
  const sum = summarize(features);
  const ok = unmeasured.length === 0 && unknownStatus.length === 0;
  const generatedAt = new Date().toISOString();

  const payload = {
    schema: 'flutter-ohos-expert/features@2',
    generatedAt,
    source: '应用内 integration_test 探针（WidgetTester；非系统无障碍树）',
    total: sum.total,
    passed: sum.passed,
    failed: sum.failed,
    unsupported: sum.unsupported,
    skipped: sum.skipped,
    ratio: sum.ratio,
    probe: {
      device,
      ...(device !== requestedDevice ? { requestedDevice } : {}),
      ok,
      attempts: attempts.length,
      unmeasured,
      manifest: featPath,
      generatedSourceSha256: sha256(fullSource),
      applied,
    },
    features,
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'features.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  await writeFile(path.join(outDir, 'e2e-probe.json'), JSON.stringify({
    schema: 'flutter-ohos-expert/e2e-probe@1',
    generatedAt,
    ok,
    command: ['flutter', 'test', PROBE_REL, '-d', device],
    attempts,
    unmeasured,
    unknownStatus,
    summarize: sum,
    stdoutTail: (last?.stdout || '').split('\n').slice(-80),
    stderrTail: (last?.stderr || '').split('\n').slice(-40),
  }, null, 2) + '\n', 'utf8');

  await emit({
    schema: 'flutter-ohos-expert/e2e-probe@1',
    ok,
    applied,
    featuresFile: path.join(outDir, 'features.json'),
    summarize: sum,
    unmeasured,
    features: features.map((f) => ({ id: f.id, status: f.status, reason: f.reason, detail: f.detail.slice(0, 160) })),
    evidence: {
      command: 'flutter test ' + PROBE_REL + ' -d ' + device,
      attempts,
      unknownStatus,
    },
  }, { outPath: null, exitCode: ok ? 0 : 1 });
}

async function cli() {
  const args = parseArgs();
  if (args['self-test']) return runSelfTest();
  if (!args.project || !args.features || !args.out) {
    await emit({
      schema: 'flutter-ohos-expert/e2e-probe@1',
      ok: false,
      error: { message: '需要 --project <dir> --features <manifest.json> --out <results>/<id> [--device ohos-local] [--apply] [--flutter <path>]' },
    }, { exitCode: 2 });
    return 2;
  }
  return runProbe(args);
}

if (isCliEntry(import.meta.url)) {
  await main('e2e-probe', cli);
}

export default { parseE2E, summarize, renderProbe, ensureIntegrationTestDep, entrypointOf };
