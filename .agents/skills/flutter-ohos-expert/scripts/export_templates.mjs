#!/usr/bin/env node
/**
 * 把内联模板导出为 assets/templates 静态基线。
 *
 * 硬约束（AGENTS.md ④）：
 *   · 运行时脚本仍直接使用 patch_ohos.mjs / gen_bridge.mjs 里的内联模板；
 *   · 本目录只用于对照、diff、补丁回归，任何运行时脚本都不得读取它。
 *
 * 用法：
 *   node scripts/export_templates.mjs --write   # 生成/更新基线
 *   node scripts/export_templates.mjs --check   # 与内联模板逐字节比对（默认）
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, emit, main, isCliEntry } from './shared/utils.mjs';
import { renderBuiltinTemplates } from './patch_ohos.mjs';
import {
  renderPlugin,
  renderIndexEts,
  renderOhPackage,
  renderHvigorfile,
  renderBuildProfile,
  renderModuleJson5,
} from './gen_bridge.mjs';

const SKILL = path.resolve(import.meta.dirname, '..');
const DEFAULT_OUT = path.join(SKILL, 'assets/templates');

const OHOS_APP_README = `# ohos-app 基线

本目录由 \`scripts/export_templates.mjs\` 从 \`scripts/patch_ohos.mjs\` 的内联 \`TEMPLATES\`
渲染生成，**禁止手改**；改了会在下次 \`--check\` 时报漂移。

| 目录 | compatibleSdkVersion | 验证状态 |
|---|---|---|
| \`api26/\` | \`26.0.0\` | 内联模板渲染基线；本轮 E2E 的实际构建走 \`flutter create\` 骨架，**未直接构建本基线** |
| \`api20/\` | \`6.0.0(20)\` | 同一模板渲染的基线，**未做构建验证** |

运行时生成 \`ohos/\` 仍使用 \`patch_ohos.mjs\` 的内联模板；本目录只做对照与补丁基线。

\`\`\`bash
node scripts/export_templates.mjs --write
node scripts/export_templates.mjs --check
\`\`\`
`;

const PLUGIN_BRIDGE_README = `# plugin-bridge 基线

本目录由 \`scripts/export_templates.mjs\` 调用 \`scripts/gen_bridge.mjs\` 的纯渲染函数生成，
fixture 固定为：

- 一条 MethodChannel：\`example/plugin\`；
- 一条 EventChannel：\`example/plugin/events\`；
- \`needsAbility: true\`（覆盖 \`AbilityAware\`）；
- 空映射（覆盖全 L3 时可诊断的 \`UnimplementedError\` 空实现）。

生成的类同时实现 \`FlutterPlugin\`、\`MethodCallHandler\`、\`AbilityAware\`、\`StreamHandler\`。
它是**契约基线**，不是可直接发布的插件；真实生成会按 native-surface 与 api-index 填充映射。

运行时生成仍由 \`gen_bridge.mjs\` 完成；本目录只做对照。
`;

const ABILITY_README = `# ability 基线

- \`EntryAbility.ets\`：来自 \`patch_ohos.mjs\` 的内联模板；与 E2E 项目中的 EntryAbility 同契约，
  但本文件本身**未单独构建验证**。
- \`MixedEntryAbility.md\`：混合开发入口的设计契约（\`FlutterManager\` + \`ExclusiveAppComponent\`），
  **未做构建验证**，只作接入说明，不要当可直接编译的模板。

运行时生成仍使用内联模板；本目录只做对照。
`;

const MIXED_ABILITY_DOC = `# MixedEntryAbility 接入契约（未构建验证）

> 本文件是设计契约说明，不是可编译模板。混合开发入口需要真实 Flutter module / har
> 与宿主 Ability 才能构建验证；在完成该验证前，不得把它标成「已通过」。

## 契约要点

1. 宿主 \`UIAbility\` 实现 \`ExclusiveAppComponent\`；
2. \`onCreate\` 中调用 \`FlutterManager.getInstance().pushUIAbility(this)\`；
3. 实现 \`detachFromFlutterEngine()\` 与 \`getAppComponent()\`；
4. 页面跳转使用 \`FlutterEntry\` + \`FlutterView\` + \`FlutterPage({ viewId })\` 三件套，
   \`viewId\` 由 \`FlutterManager\` 分配。

## 伪代码

\`\`\`ts
import { UIAbility } from '@kit.AbilityKit';
import { FlutterManager, ExclusiveAppComponent } from '@ohos/flutter_ohos';

export default class MixedEntryAbility extends UIAbility implements ExclusiveAppComponent {
  onCreate(want, launchParam): void {
    super.onCreate(want, launchParam);
    FlutterManager.getInstance().pushUIAbility(this);
  }

  detachFromFlutterEngine(): void {
    // 由 FlutterManager 在引擎销毁时调用；清理宿主侧持有的引用。
  }

  getAppComponent(): UIAbility {
    return this;
  }
}
\`\`\`

## 来源

\`docs/design-proposal.md\` §六 的 EntryAbility 契约与 L4 混合开发条目；
\`references/verification-protocol.md\` 的 \`FlutterEntry\`/\`FlutterView\`/\`FlutterPage\` 三件套判别。
`;

/** 固定 fixture：覆盖 MethodChannel + EventChannel + AbilityAware + 全 L3 空实现。 */
function pluginFixture() {
  return {
    pluginClass: 'ExamplePlugin',
    moduleName: 'example_plugin',
    packageName: 'example_plugin',
    needsAbility: true,
    channels: [
      { name: 'example/plugin', kind: 'MethodChannel', methods: ['getPlatformVersion'] },
      { name: 'example/plugin/events', kind: 'EventChannel' },
    ],
    mappings: [],
  };
}

/** 返回 { 相对路径: 内容 }，全部来自内联模板/纯渲染函数，逐字节确定。 */
export function buildTemplateFiles() {
  const files = new Map();

  const sets = [
    ['api26', '26.0.0'],
    ['api20', '6.0.0(20)'],
  ];
  for (const [dir, version] of sets) {
    for (const [rel, content] of Object.entries(renderBuiltinTemplates(version))) {
      files.set(`ohos-app/${dir}/${rel}`, content);
    }
  }
  files.set('ohos-app/README.md', OHOS_APP_README);

  const cfg = pluginFixture();
  files.set('plugin-bridge/src/main/ets/components/plugin/ExamplePlugin.ets', renderPlugin(cfg));
  files.set('plugin-bridge/index.ets', renderIndexEts(cfg.pluginClass));
  files.set('plugin-bridge/oh-package.json5', renderOhPackage(cfg.moduleName));
  files.set('plugin-bridge/hvigorfile.ts', renderHvigorfile());
  files.set('plugin-bridge/build-profile.json5', renderBuildProfile());
  files.set('plugin-bridge/src/main/module.json5', renderModuleJson5(cfg.moduleName));
  files.set('plugin-bridge/README.md', PLUGIN_BRIDGE_README);

  files.set('ability/EntryAbility.ets', renderBuiltinTemplates('26.0.0')['entry/src/main/ets/entryability/EntryAbility.ets']);
  files.set('ability/MixedEntryAbility.md', MIXED_ABILITY_DOC);
  files.set('ability/README.md', ABILITY_README);

  return files;
}

async function listFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await listFiles(p));
    else out.push(p);
  }
  return out;
}

async function checkTemplates(files, outDir) {
  const missing = [];
  const drifted = [];
  for (const [rel, expected] of files) {
    // 按字节比对，不按 utf8 字符串比对：TEMPLATES 里的 1×1 占位图标是 Buffer
    // （0x89 不是合法 UTF-8 起始字节），readFile(..., 'utf8') 会把非法字节换成
    // U+FFFD，导致 --write 刚写完的文件立刻被判 drifted —— 基线永远修不绿。
    let actual = null;
    try {
      actual = await readFile(path.join(outDir, rel));
    } catch {
      missing.push(rel);
      continue;
    }
    const expectedBuf = Buffer.isBuffer(expected) ? expected : Buffer.from(String(expected), 'utf8');
    if (!actual.equals(expectedBuf)) drifted.push(rel);
  }
  const expectedSet = new Set([...files.keys()]);
  const extra = (await listFiles(outDir))
    .map((p) => path.relative(outDir, p).split(path.sep).join('/'))
    .filter((rel) => !expectedSet.has(rel) && !rel.endsWith('.gitkeep'));
  return { missing, drifted, extra };
}

/** 运行时脚本不得读取 assets/templates（AGENTS.md ④）。本脚本自身除外。 */
async function scanRuntimeReads() {
  const roots = [
    path.join(SKILL, 'scripts'),
    path.join(SKILL, 'scripts', 'shared'),
  ];
  const hits = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.mjs')) continue;
      if (root === path.join(SKILL, 'scripts') && e.name === 'export_templates.mjs') continue;
      const full = path.join(root, e.name);
      const text = await readFile(full, 'utf8');
      if (text.includes('assets/templates')) hits.push(path.relative(SKILL, full).split(path.sep).join('/'));
    }
  }
  return hits;
}

async function writeTemplates(files, outDir) {
  for (const [rel, content] of files) {
    const p = path.join(outDir, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content, 'utf8');
  }
}

async function mainFn() {
  const args = parseArgs();
  const outDir = path.resolve(args.out ?? DEFAULT_OUT);
  const mode = args.write === true ? 'write' : 'check';
  const files = buildTemplateFiles();

  if (mode === 'write') await writeTemplates(files, outDir);

  const result = await checkTemplates(files, outDir);
  const runtimeReads = await scanRuntimeReads();
  const ok = result.missing.length === 0
    && result.drifted.length === 0
    && result.extra.length === 0
    && runtimeReads.length === 0;

  await emit({
    schema: 'flutter-ohos-expert/export-templates@1',
    ok,
    mode,
    outDir,
    total: files.size,
    missing: result.missing,
    drifted: result.drifted,
    extra: result.extra,
    runtimeReads,
    nextAction: ok
      ? '基线一致；运行时仍使用内联模板'
      : '先按提示修 missing/drifted/extra/runtimeReads；更新基线用 --write',
  }, { exitCode: ok ? 0 : 2 });
}

if (isCliEntry(import.meta.url)) await main('export-templates', mainFn);
