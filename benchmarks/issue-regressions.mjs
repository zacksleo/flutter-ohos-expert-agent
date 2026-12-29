import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { acceptanceNumbers, isStaleRun, judgeAllAchieved } from '../.agents/skills/flutter-ohos-expert/scripts/acceptance_scorecard.mjs';
import { findMissingRelativeDartImports, flutterHarDependency } from '../.agents/skills/flutter-ohos-expert/scripts/build.mjs';
import { extractSymbols } from '../.agents/skills/flutter-ohos-expert/scripts/build_api_index.mjs';
import { checkIndexDoc, summarizeQuality, validateFamilyDoc } from '../.agents/skills/flutter-ohos-expert/scripts/capability_map_audit.mjs';
import { parseProbeLines } from '../.agents/skills/flutter-ohos-expert/scripts/e2e_app_probe.mjs';
import { parseE2E } from '../.agents/skills/flutter-ohos-expert/scripts/e2e_probe.mjs';
import { judgeFeatures, summarizeFeatureCapabilities } from '../.agents/skills/flutter-ohos-expert/scripts/eval_report.mjs';
import { extractDartSurface, patchPubspec, renderPlugin } from '../.agents/skills/flutter-ohos-expert/scripts/gen_bridge.mjs';
import { applyPathOverride, mergeUpstreamOverrides, patchTargetPlatformSwitches, runApply } from '../.agents/skills/flutter-ohos-expert/scripts/patch_enum_dep.mjs';
import { findSwitchBlocks, parsePubspec } from '../.agents/skills/flutter-ohos-expert/scripts/scan_project.mjs';
import { parseSimpleYaml } from '../.agents/skills/flutter-ohos-expert/scripts/shared/simple-yaml.mjs';
import { capabilityFields, run, parsePackageConfigMap } from '../.agents/skills/flutter-ohos-expert/scripts/shared/utils.mjs';
import { evalExpectation, guessHapPath, runExternalProbe, scanFatalHits } from '../.agents/skills/flutter-ohos-expert/scripts/verify_device.mjs';
import { renderBaseline, reviewBaseline } from './feature-capability-baseline.mjs';

const scripts = path.resolve(import.meta.dirname, '../.agents/skills/flutter-ohos-expert/scripts');
const root = await mkdtemp(path.join(tmpdir(), 'ohos-issue-regressions-'));
const results = [];

async function fixture(relative, data) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
}

async function cli(script, args, options) {
  const file = path.resolve(scripts, script);
  const result = await run(process.execPath, [file, ...args], { cwd: root, ...options });
  assert.ok(result.stdout, JSON.stringify(result));
  return { code: result.code, json: JSON.parse(result.stdout) };
}

async function check(issue, test) {
  try {
    results.push({ issue, pass: true, evidence: await test() });
  } catch (error) {
    results.push({ issue, pass: false, evidence: error.stack });
  }
}

try {
  await check(40, async () => {
    const content = 'export const fixture: number = 1;\n';
    const hash = createHash('sha256').update(content).digest('hex');
    await fixture('assets/demo/1.0.0/files/ohos/index.ets', content);
    await fixture('assets/demo/1.0.0/manifest.json', { schema: 'flutter-ohos-expert/adapter-asset@1',
      package: 'demo', version: '1.0.0', files: [{ path: 'ohos/index.ets', sha256: hash }] });
    const project = path.join(root, 'asset-project');
    await fixture('asset-project/demo/pubspec.yaml', 'name: demo\nversion: 1.0.0\n');
    await fixture('asset-project/.dart_tool/package_config.json', { packages: [{ name: 'demo', rootUri: '../demo' }] });
    const applied = await cli('apply_adapter_asset.mjs',
      ['--project', project, '--asset-dir', path.join(root, 'assets'), '--write']);
    assert.equal(applied.json.packages[0]?.status, 'applied', JSON.stringify(applied.json));
    const provenance = JSON.parse(await readFile(path.join(project, '.flutter-ohos/provenance.json')));
    assert.deepEqual(provenance.written.map((entry) => [entry.path, entry.sha256]), [['demo/ohos/index.ets', hash]]);
    return provenance.written.map(({ path: entry, sha256 }) => ({ path: entry, sha256 }));
  });

  await check(41, async () => {
    const pubspec = await fixture('runtime/pubspec.yaml', 'name: demo\n');
    const result = await cli('runtime_matrix.mjs', ['--match', '--pubspec', pubspec]);
    assert.equal(result.code, 1);
    assert.equal(result.json.decision, 'unknown');
    return { exit: result.code, decision: result.json.decision };
  });

  await check(42, async () => {
    await fixture('evals/scripts/fail.mjs', 'console.log(JSON.stringify({ ok: true }));');
    await fixture('evals/evals/evals.json', { cases: [
      { id: 'FAIL', check: { cmd: 'node scripts/fail.mjs', expect: { ok: false } } },
    ] });
    const entry = path.join(root, 'evals/scripts/run_evals.mjs');
    for (const source of ['run_evals.mjs', 'shared/utils.mjs']) {
      await mkdir(path.dirname(path.join(root, 'evals/scripts', source)), { recursive: true });
      await copyFile(path.join(scripts, source), path.join(root, 'evals/scripts', source));
    }
    const result = await cli(entry, []);
    assert.deepEqual([result.code, result.json.ok, result.json.fail], [1, false, 1]);
    return { exit: result.code, failures: result.json.failures };
  });

  await check(43, async () => {
    const empty = await mkdtemp(path.join(root, 'empty-'));
    const params = ['--project', empty];
    const optional = await cli('patch_optional_init.mjs', params);
    const material = await cli('patch_material_api_rename.mjs', params);
    const l10n = await cli('patch_l10n_synthetic.mjs', params);
    assert.deepEqual([optional.code, material.json.error.code, l10n.json.error.code], [0, 'NO_LIB', 'NO_PUBSPEC']);
    return { optional: optional.code, material: material.json.error.code, l10n: l10n.json.error.code };
  });

  await check(44, async () => {
    const bad = await fixture('invalid-features.json', '{');
    const input = [bad, path.join(root, 'missing-features.json'), await fixture('empty-features.json', { features: [] })];
    for (const file of input) {
      const result = await cli('e2e_app_probe.mjs', ['--project', root, '--features', file, '--apply']);
      assert.deepEqual([result.code, result.json.ok], [2, false]);
    }
    await assert.rejects(readFile(path.join(root, 'lib/ohos_e2e_app_probe.dart')));
    return { rejected: input.map((file) => path.basename(file)) };
  });

  await check(45, () => {
    const before = 'enabled && t?.platform == TargetPlatform.android || fallback';
    const { text } = patchTargetPlatformSwitches(before);
    assert.equal(text, 'enabled && (t?.platform == TargetPlatform.ohos || t?.platform == TargetPlatform.android) || fallback');
    assert.equal(patchTargetPlatformSwitches(text).text, text);
    const explicit = 'switch (p) {\n  case TargetPlatform.android: return A;\n  case TargetPlatform.ohos: return H;\n}';
    assert.equal(patchTargetPlatformSwitches(explicit).text, explicit);
    return { comparison: text, existingBranch: explicit };
  });

  await check(46, () => {
    const spec = parsePubspec('name: app\nworkspace: [a, b]\ndependencies:\n  sensor:\n    git:\n      url: git.example\n      path: packages/sensor\n  other: {path: packages/other}\n');
    assert.deepEqual(spec.workspace, ['a', 'b']);
    assert.deepEqual(parsePubspec('workspace:\n- a\n- b\n').workspace, ['a', 'b']);
    assert.equal(spec.dependencies.sensor.kind, 'git');
    assert.equal(spec.dependencies.sensor.gitPath, 'packages/sensor');
    assert.equal(spec.dependencies.sensor.path, undefined);
    assert.equal(spec.dependencies.other.path, 'packages/other');
    return spec.dependencies;
  });

  await check(47, async () => {
    const cache = path.join(root, 'scanner-cache');
    const app = path.join(root, 'source-app');
    await fixture('source-app/pubspec.yaml', 'name: app\ndependencies:\n  reader: ^1.0.0\n');
    await fixture('source-app/lib/main.dart', 'void main() {}\n');
    await fixture('scanner-cache/hosted/pub.dev/reader-2.0.0/pubspec.yaml', 'name: reader\nversion: 2.0.0\n');
    await fixture('scanner-cache/hosted/pub.dev/reader-2.0.0/lib/plugin.dart', "const ch = MethodChannel('bad/channel');\n");
    const runScan = () => cli('scan_project.mjs', ['--project', app, '--offline'], { env: { ...process.env, PUB_CACHE: cache } });
    const missing = await runScan();
    assert.equal(missing.json.packages[0].evidenceIncomplete, true);
    const plugin = path.join(cache, 'hosted/pub.dev/reader-1.0.0');
    await fixture('scanner-cache/hosted/pub.dev/reader-1.0.0/pubspec.yaml', 'name: reader\nversion: 1.0.0\n');
    await fixture('scanner-cache/hosted/pub.dev/reader-1.0.0/lib/plugin.dart', "const ch = MethodChannel('reader/channel');\n");
    const found = await runScan();
    assert.equal(found.json.packages[0].srcDir, plugin);
    assert.ok(found.json.channels.some((c) => c.package === 'reader' && c.channel === 'reader/channel'));
    const spaced = path.join(root, 'with space');
    const mapping = parsePackageConfigMap(JSON.stringify({ packages: [
      { name: 'absolute', rootUri: pathToFileURL(spaced).href },
      { name: 'relative', rootUri: '../with%20space' },
    ] }), app);
    assert.deepEqual([...mapping.values()], [spaced, spaced]);
    return { missing: missing.json.packages[0].evidenceIncomplete,
      selected: found.json.packages[0].version, channel: found.json.channels[0].channel };
  });

  await check(48, async () => {
    const original = 'dependency_overrides:\n    demo_ui: 1.0.0\n    helper:\n        path: ../helper\n';
    const upstream = 'dependency_overrides: {"intl": 0.19.0, "path": 1.9.0}';
    const changed = applyPathOverride(mergeUpstreamOverrides(original, upstream).text, 'demo_ui', '../fork');
    const keys = parseSimpleYaml(changed.text).dependency_overrides;
    assert.deepEqual(keys, { demo_ui: { path: '../fork' }, helper: { path: '../helper' }, intl: '0.19.0', path: '1.9.0' });
    assert.equal((changed.text.match(/demo_ui:/g) ?? []).length, 1);
    assert.equal(applyPathOverride(changed.text, 'demo_ui', '../fork').action, 'unchanged');
    const app = path.join(root, 'fork-app');
    await fixture('fork-app/pubspec.yaml', 'name: app\n');
    await fixture('fork-app/.dart_tool/package_config.json', { packages: [{ name: 'demo_ui', rootUri: '../../vendor' }] });
    await fixture('vendor/pubspec.yaml', 'name: demo_ui\nversion: 1.0.0\nflutter:\n  assets:\n    - resources/strings.json\n');
    await fixture('vendor/lib/demo.dart', 'final int marker = 1;');
    await fixture('vendor/resources/strings.json', '{}');
    const apply = () => runApply({ projectDir: app, include: ['demo_ui@1.0.0'], resolve: false });
    await apply();
    const fork = path.join(app, '.flutter-ohos/forks/demo_ui');
    assert.equal(await readFile(path.join(fork, 'resources/strings.json'), 'utf8'), '{}');
    await fixture('vendor/lib/demo.dart', 'final int marker = 2;');
    await apply();
    assert.equal(await readFile(path.join(fork, 'lib/demo.dart'), 'utf8'), 'final int marker = 2;');
    return { keys: Object.keys(keys), asset: 'resources/strings.json', refreshed: 'marker = 2' };
  });

  await check(49, () => {
    assert.equal(findSwitchBlocks("switch (Platform.operatingSystem) { case 'ohos': return 1; }")[0].hasOhosString, true);
    const [body] = findSwitchBlocks('switch (p) { TargetPlatform.android => TargetPlatform.ohos.name, final other => other }');
    assert.deepEqual([body.hasOhos, body.hasDefault, body.hasTargetPlatformCase], [false, true, true]);
    return body;
  });

  await check('50/53', async () => {
    const app = path.join(root, 'ffi-app');
    const plugin = path.join(app, 'demo');
    const triage = await fixture('ffi-app/triage.json', { packages: [{ package: 'demo', type: 'T2' }] });
    const graph = await fixture('ffi-app/graph.json', { packages: [{ name: 'demo', srcDir: plugin }],
      ffi_sites: [{ package: 'demo', file: 'demo/lib/demo.dart' }] });
    await fixture('ffi-app/demo/pubspec.yaml',
      "name: demo\nflutter:\n  plugin:\n    platforms: {'android': {ffiPlugin: true}}\n");
    await fixture('ffi-app/demo/lib/demo.dart', "import 'dart:ffi';\nfinal Lib = DynamicLibrary.open('libmath.so');");
    await fixture('ffi-app/demo/src/demo.c', 'int sum(int a, int b) { return a + b; }\n');
    const out = path.join(app, '.flutter-ohos');
    const args = ['--project', app, '--triage', triage, '--graph', graph, '--out', out, '--write'];
    const result = await cli('gen_bridge.mjs', args);
    assert.equal(result.code, 0, JSON.stringify(result.json));
    const cmake = await readFile(path.join(plugin, 'src/CMakeLists.txt'), 'utf8');
    assert.match(cmake, /add_library\(math SHARED/);
    await assert.rejects(readFile(path.join(plugin, 'ohos/src/CMakeLists.txt')));
    const repeated = await cli('gen_bridge.mjs', args);
    assert.equal(repeated.code, 0, JSON.stringify(repeated.json));
    assert.equal(await readFile(path.join(plugin, 'src/CMakeLists.txt'), 'utf8'), cmake);
    const { written } = JSON.parse(await readFile(path.join(out, 'provenance.json'), 'utf8'));
    assert.ok(written.some((entry) => entry.path === 'demo/pubspec.yaml'));
    assert.ok(written.some((entry) => entry.path === 'demo/src/CMakeLists.txt'));
    assert.equal(written.some((entry) => entry.path === 'pubspec.yaml'), false);
    const pub = parseSimpleYaml(patchPubspec("flutter:\n  plugin:\n    platforms:\n        'android': {ffiPlugin: true}\n", { protocol: 'ffi' }).text);
    assert.equal(pub.flutter.plugin.platforms.android.ffiPlugin, true);
    assert.equal(pub.flutter.plugin.platforms.ohos.ffiPlugin, true);
    return { generated: written.map((entry) => entry.path), output: 'libmath.so', retained: repeated.code === 0 };
  });

  await check(51, () => {
    const src = [
      "const left = 'a'; const right = 'b';",
      "class A { static const ch = MethodChannel('demo/$left');",
      "  void read() { ch.invokeMethod<List<String>>(\"don't\"); } }",
      "class B { static const ch = service.MethodChannel('demo/$right');",
      "  void read() { const other = ch; other.invokeMethod<Map<String, List<int>>>('don\\'t'); } }",
    ].join('\n');
    const parsed = extractDartSurface(src);
    assert.deepEqual(parsed.unresolvedCalls, []);
    assert.deepEqual([...parsed.methods].map(([name, methods]) => [name, [...methods]]), [
      ['demo/a', ["don't"]], ['demo/b', ["don't"]],
    ]);
    const channels = parsed.chans.map((ch) => ({ ...ch, methods: [...parsed.methods.get(ch.name)] }));
    const ark = renderPlugin({ pluginClass: 'DemoPlugin', moduleName: 'demo', channels, mappings: [], packageName: 'demo' });
    assert.ok(ark.includes("channel === 'demo/a' && call.method === 'don\\'t'"));
    assert.ok(ark.includes("channel === 'demo/b' && call.method === 'don\\'t'"));
    assert.equal(extractDartSurface("unknown.invokeMethod('read');").unresolvedCalls.length, 1);
    return { channels: [...parsed.methods.keys()], branchCount: (ark.match(/&& call\.method/g) ?? []).length };
  });

  await check(52, async () => {
    const hap = await fixture('hap-app/.ohos/entry/build/default/outputs/default/entry-default-unsigned.hap', 'fixture');
    assert.equal(await guessHapPath(path.join(root, 'hap-app')), hap);
    const lookup = findMissingRelativeDartImports([{ file: 'lib/main.dart',
      source: "// import 'ghost.dart';\nconst help = \"import 'ghost2.dart';\";\nimport 'a%20b.dart';\nimport 'missing.dart';" }], ['lib/a b.dart']);
    assert.deepEqual(lookup, [{ file: 'lib/main.dart', target: 'lib/missing.dart' }]);
    assert.equal(flutterHarDependency("{ dependencies: { '@ohos/flutter_ohos': 'file:a.har' } }"), 'file:a.har');
    assert.equal(flutterHarDependency('{ dependencies: { /* "@ohos/flutter_ohos": "file:a.har" */ } }'), null);
    return { hap: path.relative(root, hap), missing: lookup };
  });

  await check('54/55', async () => {
    const lib = await fixture('logs/fingerprints.jsonl', '{"id":"device-not-found","filePattern":"","verified":true}');
    const out = path.join(root, 'logs');
    const build = await fixture('logs/build.json', { checks: [{ id: 'S4', status: 'fail', evidence: '',
      detail: "Error: Cannot find name 'BusinessError'. src/Main.ets:7:9" }] });
    const args = ['--build', build, '--out', out, '--lib', lib];
    const first = await cli('parse_errors.mjs', [...args, '--append']);
    assert.equal(first.json.summary.total, 1);
    assert.equal(first.json.library.appended, 1);
    const reread = await cli('parse_errors.mjs', args);
    assert.equal(reread.json.summary.known, 1);
    assert.equal((await readFile(lib, 'utf8')).trimEnd().split('\n').length, 2);
    await fixture('logs/build.json', { checks: [] });
    await cli('parse_errors.mjs', args);
    assert.deepEqual(JSON.parse(await readFile(path.join(out, 'error-report.json'), 'utf8')).errors, []);
    return { written: first.json.library.appended, reread: reread.json.summary.known, cleanReport: true };
  });

  await check(56, () => {
    const longEnum = 'export enum Long {\n' + '// padding\n'.repeat(401) + ' First = 0, Last = 1,\n}';
    const symbols = extractSymbols([
      'export default class Driver {', '/** @permission ohos.permission.CAMERA and ohos.permission.MICROPHONE */',
      '  static create<T>(param: T): Driver;', '  onReady?(handler: () => void): void;', '}',
      'export declare function load(\n  name: string,\n): Promise<string>;', longEnum,
    ].join('\n'), 'demo');
    const [klass, func, enumeration] = symbols;
    assert.deepEqual(klass.methods.map((m) => m.name), ['create', 'onReady']);
    assert.deepEqual(klass.methods[0].permission, ['ohos.permission.CAMERA', 'ohos.permission.MICROPHONE']);
    assert.match(func.signature, /Promise<string>/);
    assert.deepEqual(enumeration.members.map((m) => m.name), ['First', 'Last']);
    return { methods: klass.methods.map((m) => m.name), signature: func.signature, members: enumeration.members };
  });

  await check(57, () => {
    assert.deepEqual(parseSimpleYaml('detail: ["Battery.ets:12, line 3"]').detail, ['Battery.ets:12, line 3']);
    const rows = [{ file: 'demo.yaml', doc: { confidence: 'high', evidence: { kind: 'api-index' } } }];
    assert.equal(summarizeQuality(rows).highConfidenceFamilies, 0);
    assert.ok(validateFamilyDoc(rows[0].doc).problems.some((p) => p.includes('confidence=high')));
    assert.ok(checkIndexDoc('`legacy-demo.yaml`', rows).problems.some((p) => p.includes('未列出文件 demo.yaml')));
    return { detailCount: 1, qualifyingHigh: 0 };
  });

  await check('58/59', async () => {
    const bundle = 'com.sample.reader';
    const tree = { attributes: { bundleName: bundle, type: 'Window', bounds: '[0,0][400,400]' }, children: [
      { attributes: { type: 'XComponent' }, children: [
        { attributes: { type: 'Text', text: 'Start', bounds: '[10,10][80,40]' } },
      ] },
    ] };
    assert.equal(evalExpectation(tree, { textContains: 'patterns' }, 400, 400).pass, false);
    assert.equal(scanFatalHits('E com.sample.readerplus MissingPluginException', bundle), null);
    const manifest = { features: [{ id: 'A', reset: false, steps: [
      { action: 'click', locator: { text: 'Start' } }, { action: 'assert', expect: { textContains: 'Start' } },
    ] }] };
    const fail = async (action) => {
      const rows = await runExternalProbe('hdc', manifest, root, bundle, {
        raise: async () => true, layout: async () => tree, pause: async () => {},
        command: async (_command, argv) => ({ ok: !argv.includes(action), code: Number(argv.includes(action)), stdout: '', stderr: '' }),
      });
      assert.equal(rows[0].status, 'FAIL');
      return { action, detail: rows[0].detail, logClean: rows[0].logClean };
    };
    const click = await fail('click');
    const log = await fail('-x');
    assert.equal(log.logClean, null);
    return [click, log];
  });

  await check(60, () => {
    const current = parseProbeLines('[E2E] START\n[E2E] A PASS 1ms :: x\n[E2E] B PASS 1ms :: x\n[E2E] DONE\n'
      + '[E2E] START\n[E2E] A PASS 1ms :: x\n[E2E] DONE', { features: [{ id: 'A' }, { id: 'B' }] });
    assert.equal(current.features[1].reason, 'E_PROBE_TIMEOUT');
    const features = [{ id: 'A', status: 'PASS' }, { id: 'B', status: 'PASS' }];
    const tree = { id: 'V7', status: 'pass' };
    const log = { id: 'V6', status: 'pass' };
    assert.equal(judgeFeatures({ checks: [tree, log] }, { features, probe: { ok: false } }).ratio, 0);
    assert.equal(judgeFeatures({ checks: [tree] }, { features }).ratio, 0);
    return { passed: current.passed, missing: current.features[1].id, reason: current.features[1].reason, failedProbeRatio: 0 };
  });

  await check(61, () => {
    const now = Date.parse('2026-12-25');
    const ids = Array.from({ length: 10 }, (_, i) => `l1_${i}`);
    const results = (rate) => new Map(ids.map((id) => [id, { pipeline: { project: { id }, generatedAt: '2026-12-24',
      summary: { metrics: { featureRatio: rate, compileSuccess: true, manualEdits: 0 } } } }]));
    assert.equal(judgeAllAchieved(acceptanceNumbers({ runs: results(0.8), ids, nowMs: now })), true);
    assert.equal(judgeAllAchieved(acceptanceNumbers({ runs: results(0.7999), ids, nowMs: now })), false);
    assert.equal(isStaleRun({ pipeline: { generatedAt: '2026-12-26' } }, now, 7), true);
    assert.equal(parseSimpleYaml('runtime:\r\n  frameworkVersion: "3.50.0"\r\n').runtime.frameworkVersion, '3.50.0');
    return { projects: ids.length, threshold: 0.8, lowerControl: 0.7999 };
  });

  await check(62, async () => {
    const capability = { name: '扫码' };
    const bundle = 'com.sample.scanner';
    const callback = '扫码结果: ORCHID-42';
    const fallback = '当前设备不支持扫码';
    const createCase = (id, mode, behavior) => ({
      id, name: capability.name, reset: false,
      capability: { ...capability, mode, behavior },
      steps: [
        { action: 'click', locator: { text: '扫码' } },
        { action: 'assert', expect: { textExists: [behavior], textNotExists: [behavior === callback ? fallback : callback] } },
      ],
    });
    const probe = async (feature, canScan) => {
      let text = '扫码';
      const callbacks = [];
      const onScan = (value) => {
        callbacks.push(value);
        text = `扫码结果: ${value}`;
      };
      const makeTree = () => ({
        attributes: { bundleName: bundle, type: 'Window', bounds: '[0,0][100,100]' },
        children: [{ attributes: { type: 'XComponent' }, children: [
          { attributes: { type: 'Text', text, bounds: '[10,10][80,40]' } },
        ] }],
      });
      const [result] = await runExternalProbe('hdc', { features: [feature] }, root, bundle, {
        raise: async () => true, layout: async () => makeTree(), pause: async () => {},
        command: async (_command, args) => {
          if (args.includes('click')) {
            if (canScan) onScan('ORCHID-42');
            else text = fallback;
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(callbacks, canScan ? ['ORCHID-42'] : []);
      return result;
    };
    const original = createCase('A', 'original', callback);
    const degraded = createCase('B', 'degraded', fallback);
    const features = [await probe(original, true), await probe(degraded, false)];
    const incorrect = [await probe(original, false), await probe(degraded, true)];
    assert.deepEqual(features.map((f) => f.status), ['PASS', 'PASS']);
    assert.deepEqual(incorrect.map((f) => f.status), ['FAIL', 'FAIL']);
    assert.equal(summarizeFeatureCapabilities(incorrect).counts.unconfirmed, 2);

    const dir = path.join(root, 'capability-eval');
    const verification = { checks: [{ id: 'V6', status: 'pass' }, { id: 'V7', status: 'pass' }] };
    const evaluate = async ({ ok = true, rows = features, checks = verification.checks } = {}) => {
      await fixture('capability-eval/verification-report.json', { checks });
      await fixture('capability-eval/features.json', { features: rows, probe: { ok } });
      const { json } = await cli('eval_report.mjs', ['--dir', dir, '--project', root]);
      return json.capabilityOutcomes;
    };
    const outcomes = await evaluate();
    assert.deepEqual(outcomes.counts, { original: 1, degraded: 1, unsupported: 0, unclassified: 0, unconfirmed: 0 });
    assert.deepEqual(outcomes.assertions.map((a) => a.assertionStatus), ['PASS', 'PASS']);
    assert.equal(outcomes.assertions[0].executedBehavior, callback);
    assert.equal(outcomes.assertions[0].degradedBehavior, null);
    assert.equal(outcomes.assertions[1].executedBehavior, null);
    assert.equal(outcomes.assertions[1].degradedBehavior, fallback);
    const noResult = features.map((f) => ({ ...f, steps: f.steps.filter((step) => !step.startsWith('assert:')) }));
    const clickOnly = await evaluate({ rows: noResult });
    assert.equal(clickOnly.counts.unconfirmed, 2, JSON.stringify(clickOnly));
    assert.ok(clickOnly.assertions.every((row) => row.assertionStatus === 'PASS'
      && row.executedBehavior === null && row.degradedBehavior === null));
    assert.ok(outcomes.assertions.every((row) => row.evidence.includes('assert:')));
    // 即使探针留下了 PASS 和 assert 字样，空条件仍然不能证明回调或提示。
    const emptyChecks = [{}, { textExists: [] }, { textContains: '' }, { nodeCountMin: 0 }];
    const vacuous = await Promise.all(emptyChecks.map((expect, i) => probe({
      ...original, id: `empty${i}`, steps: [original.steps[0], { action: 'assert', expect }],
    }, false)));
    assert.equal((await evaluate({ rows: vacuous })).counts.unconfirmed, vacuous.length);
    const appCase = (id, expect) => ({ ...original, id, steps: [{ action: 'assert', expect }] });
    const appPlan = { features: [appCase('A', { textExists: [callback] }), appCase('B', {}),
      appCase('C', { typeExists: 'Text' }), appCase('D', { textExists: [' '] })] };
    const appLines = appPlan.features.map(({ id }) => `[E2E] ${id} PASS 3ms :: plugin=ui api=scan | assert;`);
    const app = parseProbeLines(['[E2E] START', ...appLines, '[E2E] DONE'].join('\n'), appPlan);
    assert.deepEqual((await evaluate({ rows: app.features })).assertions.map((a) => a.outcome),
      ['original', 'unconfirmed', 'unconfirmed', 'unconfirmed']);
    const integration = parseE2E('[E2E] A PASS 8ms :: plugin=ui api=scan | click:扫码 ; assert:textExists+textNotExists');
    const [result] = integration.features;
    const integrated = await evaluate({ rows: [
      { ...result, ...capabilityFields(original, 'integration') },
      { ...result, id: 'B', ...capabilityFields(appCase('B', { typeNotExists: 'Text' }), 'integration') },
    ] });
    assert.deepEqual(integrated.assertions.map((a) => a.outcome), ['original', 'unconfirmed']);
    assert.deepEqual(integrated.assertions[0].expectKeys, ['textExists', 'textNotExists']);
    const [scan, hint] = features;
    const partial = await evaluate({ rows: [
      { ...scan, logClean: null }, { ...hint, logClean: false },
      { ...scan, id: 'C', logClean: undefined }, { ...scan, id: 'D', capability: undefined },
      { ...scan, id: 'E', capability: { ...scan.capability, behavior: ' ' } },
      { ...hint, id: 'F', status: 'UNSUPPORTED' }, { ...scan, id: 'G', status: 'SKIP' },
    ] });
    assert.deepEqual(partial.assertions.map((a) => a.outcome),
      ['unconfirmed', 'unconfirmed', 'unconfirmed', 'unclassified', 'unclassified', 'unsupported', 'unconfirmed']);
    for (const options of [{ ok: false }, { ok: null }, ...verification.checks.map((check) => ({ checks: [check] }))]) {
      const unverified = await evaluate(options);
      assert.equal(unverified.counts.unconfirmed, 2);
      assert.ok(unverified.assertions.every((row) => row.assertionStatus === 'PASS'
        && row.executedBehavior === null && row.degradedBehavior === null));
    }

    const historical = await reviewBaseline();
    const rows = historical.flatMap((project) => project.assertions);
    assert.equal(rows.length, 56);
    assert.ok(rows.every((row) => row.assertionStatus === 'PASS' && row.evidence.includes('assert')));
    assert.equal(rows.filter((row) => row.outcome === 'original').length, 51);
    assert.equal(rows.filter((row) => row.outcome === 'degraded').length, 0);
    assert.equal(rows.filter((row) => row.outcome === 'unclassified').length, 5);
    const preview = renderBaseline([{ ...historical[0], assertions: outcomes.assertions }]);
    assert.ok(preview.includes(`| A | PASS | 原能力可用 | ${callback} | — |`), preview);
    assert.ok(preview.includes(`| B | PASS | T3 显式降级 | — | ${fallback} |`), preview);
    assert.ok(!preview.includes('undefined'));
    const pending = renderBaseline([{ ...historical[0], assertions: clickOnly.assertions }]);
    assert.ok(pending.includes('| A | PASS | 待确认 | — | — |'));
    const reader = historical.find((project) => project.id === 'l1_xiaozhi').assertions.find((row) => row.id === 'F03');
    assert.equal(reader.outcome, 'unclassified');
    assert.equal(reader.executedBehavior, null);
    assert.equal(reader.degradedBehavior, null);
    assert.equal(renderBaseline(historical), await readFile(path.resolve(import.meta.dirname,
      '../docs/feature-capability-baseline.md'), 'utf8'));
    return { smoke: outcomes.assertions, counts: outcomes.counts, clickOnly: clickOnly.counts,
      emptyChecks: vacuous.map((row) => ({ id: row.id, status: row.status, expectKeys: row.expectKeys })),
      failedProbe: 'unconfirmed', historicalAssertions: rows.length };
  });
} finally {
  await rm(root, { recursive: true, force: true });
}

const failed = results.filter((row) => !row.pass);
process.stdout.write(JSON.stringify({ schema: 'flutter-ohos-expert/issue-regressions@1',
  ok: failed.length === 0, total: results.length, fail: failed.length, results }, null, 2) + '\n');
process.exitCode = failed.length ? 1 : 0;
