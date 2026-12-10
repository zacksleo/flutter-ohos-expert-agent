#!/usr/bin/env node
/**
 * patch_ohos.mjs — 阶段 2′：脚手架生成与补丁
 *
 * 职责边界（写死，不许扩）：
 *   · 生成 / 修复 <项目>/ohos/ 工程骨架
 *   · 从 sdk-pkg.json 取 compatibleSdkVersion 写进 build-profile.json5
 *   · 校验 har 归集三件事（不自己实现归集）
 *   · 权限声明补进 module.json5，reason 用 $string: 资源引用
 *   · 签名前置检查（不自研签名，只查前置条件）
 *
 * ════════════════════════════════════════════════════════════
 * 为什么 ohos/ 优先用 `flutter create . --platforms ohos` 生成
 * ════════════════════════════════════════════════════════════
 * 自造骨架一定会与 SDK 版本漂移：模板里的 `modelVersion`、`compatibleSdkVersion`、
 *  `runtimeOS`、`hvigor-config.json5` 的版本号，随 DevEco 版本变。
 * 抄一份写死在脚本里，半年后全错，而错的表现是"hvigor 启动失败"，
 * 指向的根本不是版本号。
 *
 * 所以本脚本的策略是：
 *   ① 有 flutter 工具 → 调 `flutter create . --platforms ohos`（版本自洽）
 *   ② 没有 / 失败 → 用内置模板生成，并在输出里**明确标注这是降级路径**
 *   ③ 无论哪条路径，之后都打同样的补丁（幂等）
 *
 * ════════════════════════════════════════════════════════════
 * 三件"看起来该自己做、其实不该"的事
 * ════════════════════════════════════════════════════════════
 *  1. har 归集 —— 由 ohos_plugins_manager.dart 自动完成
 *     （checkOhosPluginsDependencies / addPluginsModules / addFlutterModuleAndPluginsOverrides）
 *     本脚本只**校验**结果，不重写逻辑。自己写一份必然与 flutter 工具行为不一致。
 *  2. 签名 —— 交给 SDK 内置的 ensureOhosSignedInfo
 *     本脚本只做前置检查：hdc 在不在、~/.ohos/config 在不在、AGC 是否已实名。
 *  3. dependency_overrides —— 那是阶段 2 T0 的事，不是脚手架的事
 *     在这里顺手改会让"换了源但没生效"与"脚手架没生成对"两类问题混在一起。
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { writeFile, readdir, copyFile, readFile, rm, mkdtemp } from 'node:fs/promises';
import {
  ARTIFACTS, main, emit, parseArgs, readText, readJson, writeJson,
  exists, isDir, isFile, ensureDir, run, evidenceFromRun,
  resolveSdkRoot, readSdkPkgVersions, collectSdkAcrossRoots,
  resolveFlutter, resolveTool, resolveOhosPlatformDir,
  isCliEntry,
} from './shared/utils.mjs';

// ─────────────────────────────────────────────────────────────
// 一、内置骨架模板（降级路径用；逐字取自 flutter_tools/templates/app/ohos.tmpl）
// ─────────────────────────────────────────────────────────────

/**
 * 注意：这里的模板是"**能构建的最小集**"，不是官方模板的等价物。
 *
 * 早期版本漏掉了 hvigor/hvigor-config.json5、hvigorconfig.ts 与 entry 资源，
 * 还注释成"图标缺失只是告警" —— 实测（l2_v2ex）说明这是错的：
 *   · 缺 hvigor-config.json5 → hvigor 直接 00304004 Not Found，构建起不来；
 *   · 缺 $string/$color/$media 对应资源 → 编译期报资源不存在。
 * 因此最小集必须包含这些文件，图标用确定性 1×1 PNG 占位（见 BUILTIN_ICON_PNG）。
 * 仍**不含** ohosTest 测试工程与多语言资源；输出里要显式说明这一点。
 */
/**
 * 内置骨架用的占位图标：1×1 RGBA 透明 PNG（70 字节，固定字节序列）。
 *
 * 为什么必须内联而不是跳过图标：
 *   `entry/src/main/module.json5` 里 `icon` / `startWindowIcon` 指向 `$media:icon`，
 *   `AppScope/app.json5` 指向 `$media:app_icon`。资源缺失会让 hvigor 在编译期直接失败，
 *   不是"告警走默认图标"（早期注释那样写是错的，l2_v2ex 实测就倒在骨架不全上）。
 *   这里用确定性字节序列，保证降级路径也能构建、且产物可复算。
 */
const BUILTIN_ICON_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGBgAAAABQABeqhXUAAAAABJRU5ErkJggg==',
  'base64',
);

const TEMPLATES = {
  'AppScope/app.json5': (v) => `{
  "app": {
    "bundleName": "${v.bundleName}",
    "vendor": "example",
    "versionCode": 1000000,
    "versionName": "1.0.0",
    "icon": "$media:app_icon",
    "label": "$string:app_name"
  }
}
`,

  'AppScope/resources/base/element/string.json': () => `{
  "string": [
    { "name": "app_name", "value": "flutter_app" }
  ]
}
`,

  'AppScope/resources/base/media/app_icon.png': () => BUILTIN_ICON_PNG,

  // ★ 以下三条曾整体缺失（l2_v2ex 实测）：缺 hvigor-config.json5 时 hvigor 直接
  //   00304004 Not Found；缺 entry 资源时 module.json5 的 $string/$color/$media 引用
  //   在编译期报资源不存在。降级路径必须至少等于"能构建的最小集"。
  'hvigor/hvigor-config.json5': () => `{
  "modelVersion": "5.1.0",
  "dependencies": {
  }
}
`,

  'hvigorconfig.ts': () => `import path from 'path'
import { injectNativeModules } from 'flutter-hvigor-plugin';

injectNativeModules(__dirname, path.dirname(__dirname))
`,

  // 逐字取自 flutter_tools/templates/app/ohos.tmpl（唯一变量是 EntryAbility_label 的项目名）
  'entry/src/main/resources/base/element/string.json': (v) => `{
  "string": [
    { "name": "module_desc", "value": "module description" },
    { "name": "EntryAbility_desc", "value": "description" },
    { "name": "EntryAbility_label", "value": "${v.projectName ?? 'flutter_app'}" }
  ]
}
`,

  'entry/src/main/resources/base/element/color.json': () => `{
  "color": [
    { "name": "start_window_background", "value": "#FFFFFF" }
  ]
}
`,

  'entry/src/main/resources/base/media/icon.png': () => BUILTIN_ICON_PNG,

  'entry/src/main/resources/base/profile/buildinfo.json5': () => `{
  "string": [
    {
      "name": "enable_impeller",
      "value": "true"
    }
  ]
}
`,

  'build-profile.json5': (v) => `{
  "app": {
    "signingConfigs": [],
    "products": [
      {
        "name": "default",
        "signingConfig": "default",
        "compatibleSdkVersion": "${v.compatibleSdkVersion}",
        "targetSdkVersion": "${v.compatibleSdkVersion}",
        "runtimeOS": "HarmonyOS"
      }
    ],
    "buildModeSet": [
      { "name": "debug" },
      { "name": "profile" },
      { "name": "release" }
    ]
  },
  "modules": [
    {
      "name": "entry",
      "srcPath": "./entry",
      "targets": [
        { "name": "default", "applyToProducts": ["default"] }
      ]
    }
  ]
}
`,

  'oh-package.json5': () => `{
  "modelVersion": "5.1.0",
  "name": "flutter_app",
  "version": "1.0.0",
  "description": "Please describe the basic information.",
  "main": "",
  "author": "",
  "license": "",
  "dependencies": {},
  "devDependencies": {
    "@ohos/hypium": "1.0.6"
  }
}
`,

  'hvigorfile.ts': () => `// Script for compiling build behavior. It is built in the build plug-in and cannot be modified currently.
export { appTasks } from '@ohos/hvigor-ohos-plugin';
`,

  'entry/build-profile.json5': () => `{
  "apiType": "stageMode",
  "buildOption": {},
  "buildOptionSet": [
    {
      "name": "release",
      "arkOptions": {
        "obfuscation": {
          "ruleOptions": {
            "enable": false,
            "files": ["./obfuscation-rules.txt"]
          }
        }
      }
    }
  ],
  "targets": [
    { "name": "default" }
  ]
}
`,

  'entry/oh-package.json5': () => `{
  "name": "entry",
  "version": "1.0.0",
  "description": "Please describe the basic information.",
  "main": "",
  "author": "",
  "license": "",
  "dependencies": {}
}
`,

  'entry/hvigorfile.ts': () => `// Script for compiling build behavior. It is built in the build plug-in and cannot be modified currently.
export { hapTasks } from '@ohos/hvigor-ohos-plugin';
`,

  'entry/src/main/module.json5': (v) => `{
  "module": {
    "name": "entry",
    "type": "entry",
    "description": "$string:module_desc",
    "mainElement": "EntryAbility",
    "deviceTypes": [
      "phone",
      "tablet"
    ],
    "deliveryWithInstall": true,
    "installationFree": false,
    "pages": "$profile:main_pages",
    "abilities": [
      {
        "name": "EntryAbility",
        "srcEntry": "./ets/entryability/EntryAbility.ets",
        "description": "$string:EntryAbility_desc",
        "icon": "$media:icon",
        "label": "$string:EntryAbility_label",
        "startWindowIcon": "$media:icon",
        "startWindowBackground": "$color:start_window_background",
        "exported": true,
        "skills": [
          {
            "entities": ["entity.system.home"],
            "actions": ["action.system.home"]
          }
        ]
      }
    ],
    "requestPermissions": [
      { "name": "ohos.permission.INTERNET" }
    ]
  }
}
`,

  'entry/src/main/ets/entryability/EntryAbility.ets': () => `import { FlutterAbility, FlutterEngine } from '@ohos/flutter_ohos';
import { GeneratedPluginRegistrant } from '../plugins/GeneratedPluginRegistrant';

export default class EntryAbility extends FlutterAbility {
  configureFlutterEngine(flutterEngine: FlutterEngine) {
    super.configureFlutterEngine(flutterEngine)
    GeneratedPluginRegistrant.registerWith(flutterEngine)
  }
}
`,

  'entry/src/main/resources/base/profile/main_pages.json': () => `{
  "src": [
    "pages/Index"
  ]
}
`,

  'entry/src/main/ets/pages/Index.ets': () => `import { FlutterPage } from '@ohos/flutter_ohos';

@Entry
@Component
struct Index {
  @State viewId: string = "flutter_page";

  build() {
    Column() {
      FlutterPage({ viewId: this.viewId })
    }
    .width('100%')
    .height('100%')
  }
}
`,
};

/**
 * 把内置模板按指定 compatibleSdkVersion 渲染成 { 相对路径: 内容 }。
 * 仅用于静态基线导出（scripts/export_templates.mjs），
 * 运行时仍直接使用上面的 TEMPLATES，不读外部文件（AGENTS.md ④）。
 */
export function renderBuiltinTemplates(
  compatibleSdkVersion = '26.0.0',
  bundleName = 'com.example.flutter_ohos_app',
) {
  const vars = { compatibleSdkVersion, bundleName };
  const out = {};
  for (const [rel, render] of Object.entries(TEMPLATES)) out[rel] = render(vars);
  return out;
}

// ─────────────────────────────────────────────────────────────
// 二、工具函数
// ─────────────────────────────────────────────────────────────

/** 读项目 pubspec 的 name，用作 bundleName 与模块名的兜底。 */
export function readProjectName(pubspecText) {
  const m = pubspecText?.match(/^name\s*:\s*([A-Za-z0-9_]+)/m);
  return m ? m[1] : 'flutter_app';
}

/**
 * 解析 `--out`：绝对路径原样；相对路径优先按"已存在的目录"判定。
 *
 * 实测事故（2026-11-25，l1_ollama API 26 压测）：在仓库根执行
 * `--project benchmarks/_cache/l1_ollama --out benchmarks/results/<run>/<id>`，
 * 旧实现无条件相对**工程根**解析，结果把结果目录写成了
 * `benchmarks/_cache/l1_ollama/benchmarks/results/...`（工程内嵌套），
 * 归档 provenance 落错位置，eval 仍报 manualEdits=1。
 *
 * 规则（确定性、可复核）：
 *   ① 绝对路径 → 原样；
 *   ② 相对路径：工程根下父目录已存在 → 工程根解析（保持历史/默认 .flutter-ohos 语义）；
 *   ③ 否则当前工作目录下父目录已存在 → 按 shell 约定解析到 cwd；
 *   ④ 都不存在 → 工程根解析（创建新目录时保持默认语义）。
 * `existsFn` 可注入，便于负向单测。
 */
export function resolveOutDir(projectDir, outArg, { cwd = process.cwd(), existsFn = null } = {}) {
  const existsDir = existsFn ?? ((p) => {
    try { return existsSync(p); } catch { return false; }
  });
  const raw = outArg === undefined || outArg === null || outArg === '' ? '.flutter-ohos' : String(outArg);
  if (path.isAbsolute(raw)) return raw;
  const fromProject = path.join(projectDir, raw);
  if (existsDir(path.dirname(fromProject))) return fromProject;
  const fromCwd = path.resolve(cwd, raw);
  if (existsDir(path.dirname(fromCwd))) return fromCwd;
  return fromProject;
}

/**
 * 把"本脚本写过哪些文件"追加进 `.flutter-ohos/provenance.json`。
 *
 * 为什么必须由写盘方自己记：eval_report 判定"人工修复数"的方式是
 * `git status` 里没有被 provenance 记录的改动一律算人工。让编排脚本事后补记，
 * 等于事后自证清白 —— 谁写的谁记，才是可审计的。
 *
 * 幂等：同一 (path, by) 不重复追加；文件不存在则新建。
 * outDir 支持绝对路径或相对工程根的路径（与 args.out 的两种写法对齐）。
 */
export async function recordProvenance(projectDir, outDir, entries) {
  const dir = resolveOutDir(projectDir, outDir);
  const provPath = path.join(dir, 'provenance.json');
  const prev = (await readJson(provPath)).value ?? { schema: 'flutter-ohos-expert/provenance@1', written: [] };
  const written = Array.isArray(prev.written) ? prev.written : [];
  const seen = new Set(written.map((w) => `${w.path}#${w.by}`));
  const added = [];
  const now = new Date().toISOString();
  let changed = false;
  for (const e of entries ?? []) {
    const key = `${e.path}#${e.by}`;
    if (seen.has(key)) {
      // 已登记过：保留唯一一条，但 allowedAdds/sha256 会随每轮内容变化，必须合并。
      const hit = written.find((w) => `${w.path}#${w.by}` === key);
      if (hit) {
        hit.lastSeenAt = now;
        if (Array.isArray(e.allowedAdds)) {
          const merged = [...new Set([...(hit.allowedAdds ?? []), ...e.allowedAdds])];
          if (merged.length !== (hit.allowedAdds ?? []).length) changed = true;
          hit.allowedAdds = merged;
        }
        if (Array.isArray(e.allowedReplacements)) {
          const keyOf = (r) => `${r?.from ?? ''}→${r?.to ?? ''}`;
          const present = new Set((hit.allowedReplacements ?? []).map(keyOf));
          const merged = [...(hit.allowedReplacements ?? [])];
          for (const r of e.allowedReplacements) {
            if (!present.has(keyOf(r))) { present.add(keyOf(r)); merged.push(r); }
          }
          if (merged.length !== (hit.allowedReplacements ?? []).length) changed = true;
          hit.allowedReplacements = merged;
        }
        if (typeof e.sha256 === 'string' && e.sha256 && hit.sha256 !== e.sha256) {
          hit.sha256 = e.sha256;
          changed = true;
        }
      }
      continue;
    }
    seen.add(key);
    written.push({ ...e, at: now });
    added.push(e.path);
    changed = true;
  }
  if (changed) {
    await ensureDir(dir);
    await writeJson(provPath, { ...prev, schema: 'flutter-ohos-expert/provenance@1', written });
  }
  return { added, total: written.length };
}

/**
 * 取某个顶层段（dependencies / dependency_overrides）子项的实际缩进。
 *
 * ★ 真机动机（l2_v2ex，2026-11-26）：该工程 pubspec 用 4 空格缩进
 *   （`dependencies:\n    flutter:`）。旧实现固定按 2 空格插入，结果是
 *   `path_provider_ohos: 2.2.1` 后面紧跟 4 空格缩进的 `flutter:` —— YAML 把后者
 *   当成前者的嵌套映射，`flutter pub get` 直接报
 *   `Mapping values are not allowed here`，S1 失败。缩进必须跟原文件一致，
 *   不能假定 Google 风格。
 */
function detectBlockChildIndent(lines, headIdx, end) {
  for (let i = headIdx + 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = line.match(/^(\s+)\S/);
    if (m) return m[1];
    break;
  }
  return '  ';
}

/**
 * 在 pubspec.yaml 的顶层 dependencies 段幂等追加一个依赖（纯函数，零依赖）。
 * 已存在同名依赖时原样返回（changed=false），保证重复执行不产生重复行。
 * 返回 { text, changed, reason }。
 *
 * 为什么只追加 dependencies 就够：未整合式联邦插件的 ohos 实现包自带
 * `plugin.implements: 主包` 与 `platforms.ohos`，Flutter 工具在 pub get 后
 * 通过联邦关系自动发现并经 har 归集注册，无需改 pub-cache 里主包的 platforms。
 */
export function ensurePubspecDependency(pubspecText, depName, version) {
  const text = String(pubspecText ?? '');
  const safeName = String(depName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lines = text.split('\n');
  const headIdx = lines.findIndex((l) => /^dependencies:\s*(#.*)?$/.test(l));
  if (headIdx === -1) {
    // 没有 dependencies 段：在文件开头新建
    return { text: `dependencies:\n  ${depName}: ${version}\n${text}`, changed: true, reason: '新建 dependencies 段', line: `  ${depName}: ${version}` };
  }
  // 段尾 = 下一个顶格非注释行
  let end = lines.length;
  for (let i = headIdx + 1; i < lines.length; i += 1) {
    if (/^[^\s#]/.test(lines[i])) { end = i; break; }
  }
  const depLineRe = new RegExp(`^\\s+${safeName}\\s*:`);
  for (let i = headIdx + 1; i < end; i += 1) {
    if (depLineRe.test(lines[i])) {
      return { text, changed: false, reason: `依赖 ${depName} 已存在，跳过` };
    }
  }
  const indent = detectBlockChildIndent(lines, headIdx, end);
  const entry = `${indent}${depName}: ${version}`;
  lines.splice(headIdx + 1, 0, entry);
  return { text: lines.join('\n'), changed: true, reason: `在 dependencies 段追加 ${depName}: ${version}`, line: entry };
}

/**
 * 取某个依赖声明在 pubspec 里的**实际整行**（含原始缩进）。
 *
 * 为什么需要：provenance 的 allowedAdds 要与 `git diff` 逐行核对。工程可能用
 * 2 空格也可能用 4 空格缩进（l2_v2ex 是 4 空格），写盘时跟随原文件缩进；
 * 若登记时按固定 2 空格拼字符串，回读就对不上，工具自己的写入被判人工修复。
 * 因此归因前先回读最终文本，登记真实行。
 */
export function findDependencyDeclarationLine(pubspecText, depName) {
  const safeName = String(depName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s+${safeName}\\s*:[^\\n]*$`, 'm');
  const m = re.exec(String(pubspecText ?? ''));
  return m ? m[0].replace(/\s+$/, '') : null;
}

/**
 * 幂等写入 dependency_overrides 中的一条依赖（纯函数，零依赖）。
 * 没有该段时新建；已有该段时插到段首，保留其它 override。
 * 缩进同样跟随原文件（l2_v2ex 的 4 空格风格），否则会制造同样的 YAML 映射错误。
 */
export function ensureDependencyOverride(pubspecText, depName, version) {
  const text = String(pubspecText ?? '');
  const safeName = String(depName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lines = text.split('\n');
  const headIdx = lines.findIndex((l) => /^dependency_overrides\s*:\s*(#.*)?$/.test(l));
  if (headIdx === -1) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', 'dependency_overrides:', `  ${depName}: ${version}`, '');
    return { text: lines.join('\n'), changed: true, reason: '新建 dependency_overrides 段', line: `  ${depName}: ${version}` };
  }
  let end = lines.length;
  for (let i = headIdx + 1; i < lines.length; i += 1) {
    if (/^[^\s#]/.test(lines[i])) { end = i; break; }
  }
  const childRe = new RegExp(`^\\s+${safeName}\\s*:`);
  for (let i = headIdx + 1; i < end; i += 1) {
    if (childRe.test(lines[i])) {
      return { text, changed: false, reason: `dependency_overrides.${depName} 已存在，跳过` };
    }
  }
  const indent = detectBlockChildIndent(lines, headIdx, end);
  const entry = `${indent}${depName}: ${version}`;
  lines.splice(headIdx + 1, 0, entry);
  return { text: lines.join('\n'), changed: true, reason: `在 dependency_overrides 段追加 ${depName}: ${version}`, line: entry };
}

/**
 * 适配包「轨道」表（P-215 / P-216）。
 *
 * 背景：同一个主包在 pub 上常有两套鸿蒙实现，且**互不兼容**：
 *   · 同代轨（same-generation）：适配包版本号跟随主包 major（`device_info_plus_harmonyos 13.3.0`
 *     要求主包 ^13.3.0、接口包 ^8.1.0）；
 *   · 兼容轨（legacy-0x）：适配包独立 0.0.x 发版，放宽主包区间但把接口包钉在 <=8.0.0
 *     （`device_info_plus_harmonyos 0.0.5` 允许主包 >=11 <14、接口包 >=7.0.0 <=8.0.0）。
 *
 * 一个工程的**所有适配包必须来自同一条轨**：pub 只做版本求解，不会替你切换轨道。
 * 实测（Dart 3.14 / Flutter 3.50.0+ohos）：
 *   · 同代轨 device_info_plus_harmonyos 13.3.0 + vibration_harmonyos 0.0.1 → 失败
 *     （`vibration_harmonyos` 硬依赖 `device_info_plus_harmonyos ^0.0.5`）；
 *   · 同代轨 + 兼容轨混用（13.3.0 + 0.0.5）→ 失败（接口包 8.1.0 vs <=8.0.0 无交集）；
 *   · 兼容轨整组（device_info_plus 13.0.0 + device_info_plus_harmonyos 0.0.5
 *     + vibration 3.2.1 + vibration_harmonyos 0.0.1）→ 解析通过。
 *
 * 选择规则（确定性，不猜）：
 *   1) 工程里有 vibration 主包（没有同代轨适配包）→ 整组降到 legacy-0x；
 *   2) device_info_plus 的版本约束**不允许** 13.3.0（如 12.x）→ 也用 legacy-0x，
 *      否则同代适配包会反过来要求 ^13.3.0，制造新的不相交约束；
 *   3) 其余情况留在同代轨（改动最小，主包版本不动）。
 * 任何一步读不出确定结论时都返回 warnings 交给人/T2 判定，绝不静默猜。
 */
export const ADAPTER_TRACKS = {
  'same-generation': {
    device_info_plus: { adapter: 'device_info_plus_harmonyos', version: '13.3.0', mainPin: null },
    vibration: null,
  },
  'legacy-0x': {
    device_info_plus: { adapter: 'device_info_plus_harmonyos', version: '0.0.5', mainPin: '13.0.0' },
    vibration: { adapter: 'vibration_harmonyos', version: '0.0.1', mainPin: null },
  },
};

/** 取 "13.3.0" → [13,3,0]；解析不出来返回 null。 */
export function parseVersionTriple(v) {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmpTriple(a, b) {
  for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] - b[i]; }
  return 0;
}

/** 去掉 YAML 标量外层引号（issue #9）：`"^13.0.0"` 与 `^13.0.0` 语义完全一致。 */
export function stripYamlQuotes(s) {
  const t = String(s ?? '').trim();
  const m = /^(["'])([\s\S]*)\1$/.exec(t);
  return m ? m[2].trim() : t;
}

/**
 * 判断 pubspec 版本约束是否**允许**某个具体版本。
 * 只支持出现过的写法：精确 `1.2.3`、caret `^1.2.3`、`>=1.2.3 <2.0.0`、`any`。
 * 解析不了的写法（git/path、复合表达式）返回 null —— 调用方必须按"不知道"处理。
 */
export function constraintAdmits(constraint, target) {
  const c = stripYamlQuotes(constraint);
  const t = parseVersionTriple(target);
  if (!t) return null;
  if (c === 'any') return true;
  let m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(c);
  if (m) {
    const lo = [Number(m[1]), Number(m[2]), Number(m[3])];
    const hi = lo[0] > 0 ? [lo[0] + 1, 0, 0]
      : lo[1] > 0 ? [0, lo[1] + 1, 0] : [0, 0, lo[2] + 1];
    return cmpTriple(t, lo) >= 0 && cmpTriple(t, hi) < 0;
  }
  m = /^(\d+)\.(\d+)\.(\d+)$/.exec(c);
  if (m) return cmpTriple(t, [Number(m[1]), Number(m[2]), Number(m[3])]) === 0;
  m = /^>=\s*(\d+)\.(\d+)\.(\d+)\s+<\s*(\d+)\.(\d+)\.(\d+)$/.exec(c);
  if (m) {
    const lo = [Number(m[1]), Number(m[2]), Number(m[3])];
    const hi = [Number(m[4]), Number(m[5]), Number(m[6])];
    return cmpTriple(t, lo) >= 0 && cmpTriple(t, hi) < 0;
  }
  return null;
}

/** 取版本约束的下界（exact / caret / >= 均可）；解析不了返回 null。 */
export function constraintLowerBound(constraint) {
  const c = stripYamlQuotes(constraint);
  if (c === 'any') return [0, 0, 0];
  const m = /^(?:\^|>=)?\s*(\d+)\.(\d+)\.(\d+)/.exec(c);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 取 `  pkg: <约束>` 的约束原文；不存在返回 null，非版本源（path/git/sdk）返回 {source:true}。 */
export function readDependencyConstraint(pubspecText, name) {
  // ★ 引号是合法 YAML 写法，且引号内可以带空格（`">=3.0.0 <4.0.0"`）——
  //   旧正则 `[^\s#]+` 会把带引号的约束截成半截（issue #9）。先整体取引号串，再剥引号。
  const re = new RegExp(`^\\s+${name}\\s*:\\s*("[^"]*"|'[^']*'|[^\\s#]+)`, 'm');
  const m = re.exec(pubspecText);
  if (!m) return null;
  const v = stripYamlQuotes(m[1]);
  if (/^(path|git|sdk)$/i.test(v) || v.startsWith('$')) return { source: true, raw: v };
  return { source: false, raw: v };
}

/**
 * 选轨道。只按 pubspec 里**实际出现的依赖与版本约束**判断，不按"包名像什么"判断。
 * 返回 { id, reason, warnings }，让上层能把"为什么降轨"写进证据。
 */
export function resolveAdapterTrack(pubspecText) {
  const hasDep = (n) => new RegExp(`^\\s+${n}\\s*:`, 'm').test(pubspecText);
  const warnings = [];

  const vib = readDependencyConstraint(pubspecText, 'vibration');
  const hasVibAdapter = hasDep('vibration_ohos') || hasDep('vibration_harmonyos');
  if (vib && hasVibAdapter) {
    return {
      id: 'legacy-0x',
      reason: '工程含 vibration 主包，而 vibration 没有同代轨适配包（只有独立发版的 0.0.x），整组必须走 legacy-0x',
      warnings,
    };
  }

  const di = readDependencyConstraint(pubspecText, 'device_info_plus');
  if (di && !di.source) {
    const ok = constraintAdmits(di.raw, '13.3.0');
    if (ok === null) {
      warnings.push(`device_info_plus 的约束 "${di.raw}" 无法静态判定是否允许 13.3.0，按 legacy-0x 处理`);
      return { id: 'legacy-0x', reason: 'device_info_plus 约束无法解析，保守降轨', warnings };
    }
    if (!ok) {
      return {
        id: 'legacy-0x',
        reason: `device_info_plus 约束 "${di.raw}" 不允许 13.3.0，同代适配包会要求 ^13.3.0，必须降 legacy-0x`,
        warnings,
      };
    }
  } else if (di && di.source) {
    warnings.push('device_info_plus 使用 path/git/sdk 源，跳过版本对齐（由人工/T2 判定）');
  }

  return { id: 'same-generation', reason: '没有触发降轨的主包，留在同代轨', warnings };
}

/**
 * 已实测的 pubspec 依赖兼容修正。只处理有双证据的确定性规则，不做"猜版本"。
 *
 * 规则 1（Dart 3.14 / P-46）：
 *   simple_icons 14.x 的 SimpleIconData extends IconData，而 IconData 已是 final class。
 *   16.23.0 改为构造 IconData，实测可编译。
 * 规则 2（OHOS 依赖求解）：
 *   file_picker_ohos 1.0.1 声明 win32 ^4.1.3，bitsdojo_window 0.1.6 要求 ^5.1.1，
 *   两者无交集导致 pub get 失败；win32 仅桌面实现使用，OHOS 上 override 到 5.15.0 实测可构建。
 */
export function applyKnownPubspecFixes(pubspecText, { resolvedPackages = null } = {}) {
  const before = String(pubspecText ?? '');
  let text = before;
  const applied = [];
  const matched = [];
  const allowedAdds = [];
  const allowedReplacements = [];
  const warnings = [];

  if (/^\s{2}simple_icons:\s*\^14\.6\.1\s*$/m.test(text)) {
    text = text.replace(/^(\s{2}simple_icons:\s*)\^14\.6\.1\s*$/m, '$1^16.23.0');
    applied.push('simple_icons: ^14.6.1 → ^16.23.0');
    matched.push('simple_icons-final-class');
  }
  if (/^\s{2}simple_icons:\s*\^16\.23\.0\s*$/m.test(text)) {
    if (!matched.includes('simple_icons-final-class')) matched.push('simple_icons-final-class');
    allowedReplacements.push({
      from: '  simple_icons: ^14.6.1',
      to: '  simple_icons: ^16.23.0',
    });
  }

  // 规则 3（P-215 / P-216）：适配包同轨换源 + 弃用包清理。
  // 理由与实测证据见 ADAPTER_TRACKS 注释。要点：
  //   · 工程里只要出现 vibration（没有同代轨适配包），整组降到 legacy-0x；
  //   · 同一工程内**不允许两套适配包并存**（device_info_plus_ohos / vibration_ohos 与
  //     *_harmonyos 同时注册会重复实现插件并引入互斥的 interface 约束）；
  //   · 逐行处理保留缩进，二次执行不再改动（幂等）。
  const trackSel = resolveAdapterTrack(text);
  const trackId = trackSel.id;
  const track = ADAPTER_TRACKS[trackId];
  warnings.push(...trackSel.warnings);
  const depPresent = (n) => new RegExp(`^\\s+${n}\\s*:`, 'm').test(text);

  /** 删除某依赖的所有声明行（dependencies / dependency_overrides 都可能出现）。 */
  const dropDepLines = (name, why) => {
    const re = new RegExp(`^\\s*${name}\\s*:`);
    const lines = text.split('\n');
    const removed = [];
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (re.test(lines[i])) {
        removed.unshift(lines[i]);
        lines.splice(i, 1);
      }
    }
    if (!removed.length) return;
    text = lines.join('\n');
    applied.push(`${name} 已弃用（${why}），删除 ${removed.length} 处声明`);
    if (!matched.includes('adapter-deprecated-drop')) matched.push('adapter-deprecated-drop');
    for (const line of removed) allowedReplacements.push({ from: line, to: '' });
  };

  /** 把 `  pkg: <版本约束>` 的版本换成 version；path/git/sdk 源不动。 */
  const pinDepVersion = (name, version) => {
    const re = new RegExp(`^(\\s+${name}\\s*:\\s*)([^\\s#]+)(.*)$`);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const m = re.exec(lines[i]);
      if (!m) continue;
      const cur = m[2];
      if (!/^\^?[\d]/.test(cur) && !/^>=/.test(cur)) return false;
      if (cur === version) return true;
      const from = lines[i];
      lines[i] = `${m[1]}${version}${m[3]}`;
      text = lines.join('\n');
      applied.push(`${name}: ${cur} → ${version}（${trackId} 轨道要求主包 <=13.0.x）`);
      allowedReplacements.push({ from, to: lines[i] });
      return true;
    }
    return false;
  };

  /** 幂等写入/校正一条适配包依赖。已存在则只改版本，绝不产生重复行。 */
  const ensureAdapter = (name, version) => {
    const re = new RegExp(`^(\\s+${name}\\s*:\\s*)([^\\s#]+)(.*)$`, 'm');
    const m = re.exec(text);
    if (m) {
      if (m[2] === version) {
        // 已是目标版本（重跑/预置）：也登记实际声明行，保证缩进与最终文件一致。
        allowedAdds.push(m[0].replace(/\s+$/, ''));
        return;
      }
      const from = m[0];
      text = text.replace(re, (_all, head, _cur, tail) => `${head}${version}${tail}`);
      applied.push(`${name}: ${m[2]} → ${version}（${trackId} 轨道）`);
      allowedReplacements.push({ from, to: `${m[1]}${version}${m[3]}` });
      return;
    }
    const r = ensurePubspecDependency(text, name, version);
    text = r.text;
    if (r.changed) {
      applied.push(`${name}: ${version}（${trackId} 轨道注入）`);
      // ★ 必须记录**实际写入行**（含原文件缩进），否则 4 空格工程回读时
      //   allowedAdds 对不上 diff，工具自己的写入被 eval 判成人工修复。
      allowedAdds.push(r.line ?? `  ${name}: ${version}`);
    }
  };

  // 先判定哪些主包真的能对齐（含 >=14 / <11 / path 源等跳过条件），再动文件。
  const plans = [];
  for (const [mainPkg, spec] of Object.entries(track)) {
    if (!spec || !depPresent(mainPkg)) continue;
    matched.push(`adapter-track:${trackId}:${mainPkg}`);
    const cur = readDependencyConstraint(text, mainPkg);
    if (cur && cur.source) {
      warnings.push(`${mainPkg} 使用 ${cur.raw} 源，跳过版本对齐与适配包注入（由人工/T2 判定）`);
      continue;
    }
    const lb = cur && !cur.source ? constraintLowerBound(cur.raw) : null;
    // 兼容轨的版本窗口（>=11 <14）只约束 device_info_plus；vibration 主包是 3.x，
    // 不能拿同一个窗口去卡它。
    if (mainPkg === 'device_info_plus' && lb && lb[0] >= 14) {
      warnings.push(`${mainPkg} 主版本 >=14（${cur.raw}），没有已验证的适配包轨道，跳过`);
      continue;
    }
    if (mainPkg === 'device_info_plus' && lb && lb[0] < 11) {
      warnings.push(`${mainPkg} 主版本 <11（${cur.raw}），低于兼容轨下限，跳过`);
      continue;
    }
    plans.push({ mainPkg, spec, cur });
  }

  // 弃用包只对**已纳入计划**的主包清理：孤儿适配包、以及因版本越界而整体跳过的主包
  // 都不替使用者做决定（否则会删掉唯一可用线索却给不出替代）。
  if (plans.some((p) => p.mainPkg === 'device_info_plus')) {
    dropDepLines('device_info_plus_ohos', '统一改用 device_info_plus_harmonyos');
  }
  if (plans.some((p) => p.mainPkg === 'vibration')) {
    dropDepLines('vibration_ohos', 'vibration 改由 vibration_harmonyos 承接');
  }

  for (const { mainPkg, spec, cur } of plans) {
    // mainPin 只在求解器可能选到 >13.0 的版本时才需要（13.3 起接口包升到 8.1，
    // 与兼容轨的 <=8.0 无交集）。12.x 本身就能被 0.0.5 接受，不需要动主包。
    if (spec.mainPin && cur && !cur.source && constraintAdmits(cur.raw, '13.3.0') === true) {
      pinDepVersion(mainPkg, spec.mainPin);
    }
    ensureAdapter(spec.adapter, spec.version);
  }

  const hasFilePickerOhos = /^\s{2}file_picker_ohos\s*:/m.test(text);
  const hasBitsdojoWindow = /^\s{2}bitsdojo_window\s*:/m.test(text);
  if (hasFilePickerOhos && hasBitsdojoWindow) {
    const r = ensureDependencyOverride(text, 'win32', '^5.15.0');
    text = r.text;
    if (r.changed) applied.push('dependency_overrides.win32: ^5.15.0');
    matched.push('win32-file-picker-bitsdojo-conflict');
    if (r.reason === '新建 dependency_overrides 段') allowedAdds.push('', 'dependency_overrides:');
    allowedAdds.push(r.line ?? '  win32: ^5.15.0');
  }

  // 规则 3.5（P-221 / P-222）：适配包选择 —— 删 legacy-sdk、同代换源、主包前移。
  const sel = applyAdapterSelection(text, { resolvedPackages });
  text = sel.text;
  applied.push(...sel.applied);
  matched.push(...sel.matched);
  allowedAdds.push(...sel.allowedAdds);
  allowedReplacements.push(...sel.allowedReplacements);
  warnings.push(...sel.warnings);

  // 规则 4（P-219）：适配包的传递依赖与宿主直接依赖区间不相交 —— 放宽宿主侧区间到交集。
  // 必须在轨道逻辑之后执行：适配包行可能正是本次 ensureAdapter 刚写进去的。
  const transit = applyAdapterTransitiveConflictFixes(text);
  text = transit.text;
  applied.push(...transit.applied);
  matched.push(...transit.matched);
  allowedReplacements.push(...transit.allowedReplacements);
  warnings.push(...transit.warnings);

  return {
    text,
    changed: text !== before,
    applied,
    matched,
    allowedAdds: [...new Set(allowedAdds)],
    allowedReplacements,
    warnings,
  };
}

/**
 * 适配包**传递依赖**与宿主直接依赖的区间冲突表（P-219）。
 *
 * 与 ADAPTER_TRACKS 的区别：轨道表解决"两个适配包之间"的约束，这张表解决
 * "适配包把某个包钉死，而宿主自己也直接依赖它、版本区间不相交"。
 *
 * 实测（l1_xiaozhi，HarmonyOS PC 7.0.0.109 / API 26）：
 *   ai_assistant 声明 `uuid: ^4.5.1`；record 5.2.1 自身只要 `uuid >=3.0.7`（开放上界）；
 *   record_ohos 1.0.0 的 pubspec 却是 `uuid: ^3.0.7` → `flutter pub get` 输出
 *   `Because ai_assistant depends on uuid ^4.5.1, version solving failed.`
 *
 * 为什么"放宽宿主区间"而不是 `dependency_overrides` 或降适配包：
 *   · pub 上没有第二个 record_ohos 版本（只发过 1.0.0），降适配包无解；
 *   · override 会无视所有约束强制选版本，宿主的 ^4.5.1 仍然写着、语义上自相矛盾；
 *   · 放宽宿主区间（下界取适配包下界、上界取宿主原 major +1）是**求交集**：
 *     求解器自然落到 3.0.7，且"宿主兼容 3.x"这件事被显式写进 pubspec。
 *   前提是宿主代码真的只用两代都有的 API —— 由 hostUsage 记录，编译阶段兜底验证；
 *   编译失败就回滚并把该主包降级到 T2/人工，不许靠 override 硬撑。
 */
export const ADAPTER_TRANSITIVE_CONFLICTS = [
  {
    adapter: 'record_ohos',
    adapterVersion: '1.0.0',
    pkg: 'uuid',
    requiredBy: '^3.0.7',
    widenTo: '>=3.0.7 <5.0.0',
    hostUsage: 'const Uuid().v4()',
    evidence: 'record_ohos 1.0.0 pubspec: uuid ^3.0.7；uuid 3.0.7 源码有 const Uuid({this.options}) 与 String v4({Map<String,dynamic>? options})，'
      + '宿主 l1_xiaozhi 的 4 个文件（config_provider/conversation_provider/test_screen/device_util）只用 const Uuid().v4()',
  },
];

/**
 * 适配包选择规则表（P-221 / P-222）。
 *
 * 三类事实，全部来自 pub.dev API 的实际 pubspec（2026-11-26 实测），不是"看着像"：
 *
 * ① legacySdk：`<_pkg>_ohos@0.0.x` 这批历史适配包的 `environment.sdk` 上限是 `<3.0.0`。
 *    Dart 3 工程连 pub get 都过不去（不是能力面问题，是 SDK 约束直接排除）。实测样本：
 *      device_info_plus_ohos 0.0.8   → sdk >=2.19.6 <3.0.0
 *      permission_handler_ohos 0.0.8 → sdk >=2.19.6 <3.0.0
 *      flutter_blue_plus_ohos 1.0.2  → sdk >=2.19.6 <3.0.0
 *    这类包一股脑注入，下一处首错必然是 "requires SDK version >=2.19.6 <3.0.0"。
 *
 * ② preferred：同一个主包有 `_harmonyos` 同代实现时优先用它（P-215 的推广）：
 *      shared_preferences 2.5.6  → shared_preferences_harmonyos 2.5.6（接口 ^2.4.0）
 *      path_provider 2.1.6       → path_provider_harmonyos 2.1.6（接口 ^2.1.0）
 *      permission_handler 11.4.0 → permission_handler_harmonyos 13.0.2（接口 ^4.4.0 ∩ ^4.3.0）
 *    三者都声明 platforms.ohos.pluginClass，sdk 约束 ^3.9~^3.11（Dart 3.14 满足）。
 *
 * ③ mainUpgrades：适配包把主包钉在更新的一条线上，宿主却停在旧线 —— 主包必须整组前移：
 *      audio_session_harmonyos 0.0.1 → audio_session ^0.2.2
 *      just_audio_harmonyos 0.0.1    → just_audio_platform_interface ^4.6.0 + audio_session_harmonyos
 *    而 just_audio 0.9.36 硬依赖 audio_session ^0.1.14，两条线不相交 —— 所以 0.9.36 必须升到
 *    >=0.10.0（该线允许 audio_session >=0.1.24 <0.3.0）。l1_xiaozhi 的调用面只有
 *    `ja.AudioPlayer` 类型声明与 `AudioSession.instance/configure`，升级后编译期即可验证。
 */
export const ADAPTER_SELECTION = {
  legacySdk: [
    { adapter: 'device_info_plus_ohos', version: '0.0.8', sdk: '>=2.19.6 <3.0.0', main: 'device_info_plus' },
    { adapter: 'permission_handler_ohos', version: '0.0.8', sdk: '>=2.19.6 <3.0.0', main: 'permission_handler' },
    { adapter: 'flutter_blue_plus_ohos', version: '1.0.2', sdk: '>=2.19.6 <3.0.0', main: 'flutter_blue_plus' },
    // ★ P-223（l2_wonderous 实测）：connectivity_plus 在本工程只是**传递依赖**
    //   （internet_connection_checker 3.0.1 → connectivity_plus ^6.1.1），
    //   主包行不在 pubspec 里，所以只看 pubspec 会把它当"孤儿适配包"保留下来 ——
    //   结果 `flutter pub get` 输出 version solving failed：适配包 sdk 上限 <3.0.0，
    //   且接口 ^1.2.4 与 connectivity_plus 6.x 的 ^2.x 无交集。
    { adapter: 'connectivity_plus_ohos', version: '0.0.3', sdk: '>=2.19.6 <3.0.0', main: 'connectivity_plus',
      mainMayBeTransitive: true,
      why: 'sdk 上限 <3.0.0（Dart 3 直接拒绝）+ 接口 ^1.2.4 与 connectivity_plus 6.x/7.x 的 ^2.x 无交集' },
  ],
  preferred: [
    {
      adapter: 'shared_preferences_harmonyos', version: '2.5.6', main: 'shared_preferences',
      mainAdmits: '2.5.6', drop: ['shared_preferences_ohos'],
      why: '同代（2.5.6 对 2.5.6，接口 ^2.4.0）；_ohos 2.2.0 的接口停在 ^2.3.0',
    },
    {
      adapter: 'path_provider_harmonyos', version: '2.1.6', main: 'path_provider',
      mainAdmits: '2.1.6', drop: ['path_provider_ohos'],
      why: '同代轨道；主包 ^2.1.5 允许 2.1.6，接口 ^2.1.0 与主包一致',
    },
    {
      adapter: 'permission_handler_harmonyos', version: '13.0.2', main: 'permission_handler',
      mainAdmits: '11.4.0', drop: ['permission_handler_ohos'],
      why: 'sdk ^3.9.0 可在 Dart 3 解析；接口 ^4.4.0 落在主包 11.4.0 的 ^4.3.0 内',
    },
  ],
  // ④ incompatibleGeneration：适配包要求的接口代次只有主包的新大版本才提供，而升主包会
  //    连锁逼升一整族平台插件 —— 代价大于收益。此时在宿主主包不够新时**移除适配包**，
  //    让主包按原版本构建（OHOS 上无实现，降级为 T2/T3），而不是硬升主包。
  incompatibleGeneration: [
    {
      adapter: 'share_plus_ohos', version: '1.0.0', main: 'share_plus',
      compatibleMainFrom: '13.0.0',
      why: 'share_plus_ohos 1.0.0 依赖 share_plus_platform_interface ^7.0.0，只有 share_plus >=13 用该接口代次；'
        + 'share_plus 13 又强依赖 win32 ^6，会连锁逼升 device_info_plus(<11 要 win32<6)/package_info_plus(<10 要 win32<6) 等整族 plus 插件，'
        + '代价远超收益。宿主 Dart 未调用 share_plus 时移除适配包不影响功能，主包保留原版本可正常编译。',
      evidence: 'l2_v2ex 实测：flutter pub get → "Because share_plus >=11.1.0 <13.0.0 depends on share_plus_platform_interface ^6.1.0 '
        + 'and every version of share_plus_ohos depends on share_plus_platform_interface ^7.0.0 ... version solving failed"；'
        + '升 share_plus 13.3.1 后连锁触发 device_info_plus(win32<6) 冲突；移除 share_plus_ohos、保留 share_plus ^12.0.1 后 pub get + build 通过',
    },
  ],
  mainUpgrades: [
    {
      adapter: 'audio_session_harmonyos', adapterVersion: '0.0.1', main: 'audio_session',
      requires: '^0.2.2', setTo: '^0.2.4', usage: 'AudioSession.instance / configure(AudioSessionConfiguration)',
    },
    {
      adapter: 'just_audio_harmonyos', adapterVersion: '0.0.1', main: 'just_audio',
      requires: '^0.10.0', setTo: '^0.10.6', usage: 'ja.AudioPlayer 类型声明（未实例化）',
    },
  ],
};

/**
 * 工具链耦合的依赖前移表（与鸿蒙适配无关，但 OHOS 版 Flutter 的版本会把它变成编译错误）。
 *
 * 实测（l2_v2ex，Flutter 3.50.0+ohos-1.3.2 / Dart 3.14.0）：
 *   extended_text_field 16.0.2 vendored 了官方 editable_text.dart，引用
 *   `ExtendSelectionByPageIntent` —— 该类型在 Flutter 3.44 已被移除，S4 直接报
 *   `Type 'ExtendSelectionByPageIntent' not found`。17.0.0 的 changelog 正是
 *   "Migrate to Flutter 3.44.0"，改用新 API，且不改对外接口。
 *
 * 闸门用"约束是否放行 17.0.0"实现，不依赖读取 flutter 版本：
 *   · ^16.x：放行 16 不放行 17 → 升到 ^17.0.0；
 *   · 已放行 17 → 不动；· ^15.x 或更老（放行 16 也为假）→ 不动（老工具链）。
 */
export const TOOLCHAIN_DEP_BUMPS = [
  {
    pkg: 'extended_text_field',
    fromAdmits: '16.0.2',
    toForbids: '17.0.0',
    setTo: '^17.0.0',
    why: '16.x vendored 的 editable_text 引用 Flutter 3.44 已移除的 ExtendSelectionByPageIntent；17.0.0 迁移到 3.44 API',
    evidence: 'flutter build hap → extended_text_field-16.0.2/lib/src/official/widgets/editable_text.dart:4894:31 '
      + "Type 'ExtendSelectionByPageIntent' not found；升 17.0.0 后该错消失、转为 TargetPlatform.ohos 穷尽 switch（由 patch_enum_dep fork 修）",
  },
];

/** 把 `  pkg: <约束>` 整行换成新约束，返回改动与被替换的原文。 */
function setDependencyConstraint(text, pkg, value) {
  const re = new RegExp(`^(\\s+${pkg}\\s*:\\s*)([^\\s#]+)(.*)$`, 'm');
  const m = re.exec(text);
  if (!m) return { text, changed: false, from: null, to: null };
  const to = `${m[1]}${value}${m[3]}`;
  return { text: text.replace(re, () => to), changed: m[0] !== to, from: m[0], to };
}

/**
 * 应用 ADAPTER_SELECTION（纯函数、幂等）。三件事按固定顺序：
 *   1) 删除 Dart 3 下完全不可解析的 legacy-sdk 适配包；
 *   2) 有同代 `_harmonyos` 就换过去，并删掉并存/被替代的 `_ohos` 行；
 *   3) 适配包要求主包前移时，把主包约束改到适配包所在的那条线。
 * 每一步都只在"主包确实在工程里"时动手；主包缺失时只告警（孤儿适配包不替使用者做决定）。
 */
export function applyAdapterSelection(pubspecText, { resolvedPackages = null } = {}) {
  const before = String(pubspecText ?? '');
  let text = before;
  const applied = [];
  const matched = [];
  const allowedAdds = [];
  const allowedReplacements = [];
  const warnings = [];
  // ★ P-223：主包可能只是传递依赖（不在 pubspec 里），此时"工程里有没有这个主包"
  //   必须按**已解析的包集合**判，而不是按 pubspec 行。只看 pubspec 会把
  //   connectivity_plus_ohos 0.0.3 这类不可用适配包当成孤儿保留，pub get 必失败。
  const hasMain = (name, rule = null) =>
    new RegExp(`^\\s+${name}\\s*:`, 'm').test(text)
    || Boolean(rule?.mainMayBeTransitive && resolvedPackages?.has?.(name));

  // 0) 工具链耦合依赖前移（与适配包无关，但 OHOS 版 Flutter 会把它变成编译错误）。
  for (const rule of TOOLCHAIN_DEP_BUMPS) {
    const cur = readDependencyConstraint(text, rule.pkg);
    if (!cur || cur.source) continue;
    if (constraintAdmits(cur.raw, rule.toForbids) === true) {
      matched.push(`toolchain-bump-ok:${rule.pkg}`);
      continue; // 已放行新版本，保持原样
    }
    if (constraintAdmits(cur.raw, rule.fromAdmits) !== true) continue; // 老工具链，不动
    const r = setDependencyConstraint(text, rule.pkg, rule.setTo);
    if (!r.changed) continue;
    text = r.text;
    applied.push(`${rule.pkg}: ${cur.raw} → ${rule.setTo}（${rule.why}）`);
    matched.push(`toolchain-bump:${rule.pkg}`);
    allowedReplacements.push({ from: r.from, to: r.to });
  }

  // 1) legacy-sdk 适配包：Dart 3 下 pub 直接拒绝，留着只会把首错伪装成别的形态。
  for (const rule of ADAPTER_SELECTION.legacySdk) {
    const re = new RegExp(`^\\s*${rule.adapter}\\s*:\\s*${rule.version.replace(/\\./g, '\\.')}\\s*$`, 'm');
    if (!re.test(text)) continue;
    if (!hasMain(rule.main, rule)) {
      // 孤儿 legacy 适配包：主包不在工程里，不替使用者删（P40 的既有约束）。
      warnings.push(`${rule.adapter} ${rule.version} 是 legacy-sdk 适配包，但工程未声明 ${rule.main}：保留原样交由人工判断`);
      continue;
    }
    const lines = text.split('\n');
    const removed = [];
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (re.test(lines[i])) { removed.unshift(lines[i]); lines.splice(i, 1); }
    }
    text = lines.join('\n');
    applied.push(`${rule.adapter}: ${rule.version} 已移除（environment.sdk ${rule.sdk} 不含 Dart 3）`);
    matched.push(`adapter-legacy-sdk:${rule.adapter}`);
    for (const line of removed) allowedReplacements.push({ from: line, to: '' });
    warnings.push(`${rule.main} 失去适配包 ${rule.adapter} ${rule.version}（sdk 上限 <3.0.0，Dart 3 无法解析）：`
      + `OHOS 上该主包无实现，需同代适配包或 T2/T3 降级`
      + (rule.why ? `；判定依据：${rule.why}` : ''));
  }

  // 1b) 不兼容代次：适配包要的接口只有主包新大版本才提供，且升主包会连锁逼升整族插件 → 移除适配包。
  for (const rule of ADAPTER_SELECTION.incompatibleGeneration) {
    const re = new RegExp(`^\\s*${rule.adapter}\\s*:\\s*${rule.version.replace(/\./g, '\\.')}\\s*$`, 'm');
    if (!re.test(text)) continue;
    const cur = readDependencyConstraint(text, rule.main);
    const admitsNew = cur && !cur.source ? constraintAdmits(cur.raw, rule.compatibleMainFrom) : null;
    if (admitsNew === true) {
      matched.push(`adapter-generation-ok:${rule.adapter}`);
      continue; // 主包已够新，适配包可用
    }
    const lines = text.split('\n');
    const removed = [];
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (re.test(lines[i])) { removed.unshift(lines[i]); lines.splice(i, 1); }
    }
    text = lines.join('\n');
    applied.push(`${rule.adapter}: ${rule.version} 已移除（宿主 ${rule.main} 为 ${cur ? cur.raw : '未声明'}，`
      + `不足 ${rule.compatibleMainFrom}，升主包会连锁逼升整族平台插件）`);
    matched.push(`adapter-incompatible-generation:${rule.adapter}`);
    for (const line of removed) allowedReplacements.push({ from: line, to: '' });
    warnings.push(`${rule.main} 失去适配包 ${rule.adapter} ${rule.version}（需 ${rule.main} >=${rule.compatibleMainFrom} 才提供其接口）：`
      + `OHOS 上该主包无实现，降级为 T2/T3` + (rule.why ? `；判定依据：${rule.why}` : ''));
  }

  // 2) 同代 `_harmonyos` 优先
  for (const rule of ADAPTER_SELECTION.preferred) {
    if (!hasMain(rule.main)) continue;
    const cur = readDependencyConstraint(text, rule.main);
    const admits = cur && !cur.source ? constraintAdmits(cur.raw, rule.mainAdmits) : null;
    if (admits !== true) {
      if (cur) {
        warnings.push(`${rule.main} 当前 "${cur.raw}" 不包含 ${rule.mainAdmits}，`
          + `无法换到 ${rule.adapter} ${rule.version}（${rule.why}）：保持原样`);
      }
      continue;
    }
    for (const dropName of rule.drop) {
      const re = new RegExp(`^\\s*${dropName}\\s*:.*$\n?`, 'gm');
      const hits = text.match(re) ?? [];
      if (hits.length) {
        text = text.replace(re, '');
        applied.push(`${dropName} 已移除（改由 ${rule.adapter} 承接）`);
        for (const line of hits) allowedReplacements.push({ from: line.replace(/\n$/, ''), to: '' });
      }
    }
    const have = new RegExp(`^\\s+${rule.adapter}\\s*:\\s*([^\\s#]+)`, 'm').exec(text);
    if (have) {
      if (have[1] === rule.version) {
        // 重跑/预置场景：适配包已就位，不改文件，但仍要登记实际行供归因核对。
        allowedAdds.push(have[0].replace(/\s+$/, ''));
        matched.push(`adapter-preferred:${rule.main}`);
        continue;
      }
      const r = setDependencyConstraint(text, rule.adapter, rule.version);
      text = r.text;
      if (r.changed) {
        applied.push(`${rule.adapter}: ${have[1]} → ${rule.version}`);
        allowedReplacements.push({ from: r.from, to: r.to });
      }
    } else {
      const r = ensurePubspecDependency(text, rule.adapter, rule.version);
      text = r.text;
      if (r.changed) {
        applied.push(`${rule.adapter}: ${rule.version}（同代换源，${rule.why}）`);
        allowedAdds.push(r.line ?? `  ${rule.adapter}: ${rule.version}`);
      }
    }
    matched.push(`adapter-preferred:${rule.main}`);
  }

  // 3) 适配包要求主包前移
  for (const rule of ADAPTER_SELECTION.mainUpgrades) {
    const adapterRe = new RegExp(`^\\s+${rule.adapter}\\s*:\\s*([^\\s#]+)`, 'm');
    const am = adapterRe.exec(text);
    if (!am) continue;
    if (am[1] !== rule.adapterVersion) {
      warnings.push(`${rule.adapter} 版本 ${am[1]} 未验证（表内 ${rule.adapterVersion}），不调整 ${rule.main}`);
      continue;
    }
    if (!hasMain(rule.main)) {
      warnings.push(`${rule.adapter} 要求主包 ${rule.main} ${rule.requires}，但工程未直接声明它：交 T2`);
      continue;
    }
    const cur = readDependencyConstraint(text, rule.main);
    if (!cur || cur.source) {
      warnings.push(`宿主 ${rule.main} 使用非版本源，无法对齐到 ${rule.requires}`);
      continue;
    }
    const lb = constraintLowerBound(rule.requires);
    const admits = lb ? constraintAdmits(cur.raw, `${lb[0]}.${lb[1]}.${lb[2]}`) : null;
    if (admits === null) {
      warnings.push(`宿主 ${rule.main} 约束 "${cur.raw}" 无法解析，跳过前移`);
      continue;
    }
    if (admits === true) {
      matched.push(`adapter-main-upgrade:${rule.main}`);
      continue;
    }
    const r = setDependencyConstraint(text, rule.main, rule.setTo);
    if (!r.changed) { matched.push(`adapter-main-upgrade:${rule.main}`); continue; }
    text = r.text;
    applied.push(`${rule.main}: ${cur.raw} → ${rule.setTo}（${rule.adapter} ${rule.adapterVersion} 要求 ${rule.requires}；调用面 ${rule.usage}）`);
    matched.push(`adapter-main-upgrade:${rule.main}`);
    allowedReplacements.push({ from: r.from, to: r.to });
  }

  return { text, changed: text !== before, applied, matched, allowedAdds, allowedReplacements, warnings };
}

/**
 * pubspec 里的版本约束如果以 `>` / `<` / `=` / `!` / `&` / `*` / `%` / `@` / `` ` ``
 * / `|` / `[` / `{` / `#` 开头，**必须加引号** —— 否则 YAML 会把它当成块标量/锚点/流式集合，
 * `flutter pub get` 直接抛 YAMLException（真机实测：`uuid: >=3.0.7 <5.0.0` →
 * `Error on line 52, column 9 ... Expected a value`）。
 * 只在这种"首字符是 YAML 指示符"的情况下加双引号，其余保持原样（最小改动）。
 */
export function quoteYamlConstraint(constraint) {
  const c = String(constraint ?? '');
  if (!c) return c;
  if (/^[>|!&*%@`{[#-]/.test(c)) return `"${c}"`;
  return c;
}

/**
 * 应用 ADAPTER_TRANSITIVE_CONFLICTS。纯函数、幂等：
 *   · 适配包不在工程里 → 不动宿主任何依赖（负向）；
 *   · 适配包版本与表里记录的不一致 → 只告警（表里的 requiredBy 是那个版本的证据）；
 *   · 宿主没直接声明该包 / 声明为 path|git|sdk → 只告警，交 T2；
 *   · 宿主约束已允许适配包下界 → 命中但不改；
 *   · 宿主约束解析不出来 → 只告警，绝不猜。
 */
export function applyAdapterTransitiveConflictFixes(pubspecText) {
  const before = String(pubspecText ?? '');
  let text = before;
  const applied = [];
  const matched = [];
  const allowedReplacements = [];
  const warnings = [];

  for (const rule of ADAPTER_TRANSITIVE_CONFLICTS) {
    const adapterRe = new RegExp(`^\\s+${rule.adapter}\\s*:\\s*([^\\s#]+)`, 'm');
    const am = adapterRe.exec(text);
    if (!am) continue; // 负向：工程没有这个适配包
    if (am[1] !== rule.adapterVersion) {
      warnings.push(`${rule.adapter} 版本 ${am[1]} 不在已验证列表（表内为 ${rule.adapterVersion}），`
        + `不套用 ${rule.pkg} 区间放宽`);
      continue;
    }
    const host = readDependencyConstraint(text, rule.pkg);
    if (!host) {
      warnings.push(`${rule.adapter} ${rule.adapterVersion} 要求 ${rule.pkg} ${rule.requiredBy}，`
        + `但宿主未直接声明 ${rule.pkg}：不改写，交 T2 判定`);
      continue;
    }
    if (host.source) {
      warnings.push(`宿主 ${rule.pkg} 使用 ${host.raw} 源，无法与 ${rule.adapter} 的 ${rule.requiredBy} 求交集：交 T2`);
      continue;
    }

    const lineRe = new RegExp(`^(\\s+${rule.pkg}\\s*:\\s*)([^\\s#]+)(.*)$`, 'm');
    const lineMatch = lineRe.exec(text);
    if (!lineMatch) {
      warnings.push(`找不到宿主 ${rule.pkg} 依赖行，跳过放宽`);
      continue;
    }
    const from = lineMatch[0];
    // 整段值（去掉行尾注释）—— 只比较第一个 token 会把 `>=3.0.7 <5.0.0` 误判成 `>=3.0.7`，
    // 下一轮再改写就会拼出 `">=3.0.7 <5.0.0" <5.0.0`（实测踩到过）。
    const tailComment = /^(.*?)(\s+#.*)?$/.exec(lineMatch[2] + lineMatch[3]);
    const valueText = (tailComment?.[1] ?? '').trim();
    const unquoted = valueText.replace(/^["']|["']$/g, '');
    const quoted = quoteYamlConstraint(rule.widenTo);

    if (unquoted === rule.widenTo) {
      // 值已经放宽到位（可能是上一轮写的、也可能本来就是）。若还没加引号，只补引号：
      // P-220 —— `>=` 开头的约束不加引号，flutter pub get 直接 YAMLException。
      if (valueText === quoted) {
        matched.push(`adapter-transitive:${rule.adapter}:${rule.pkg}`);
        continue;
      }
      const to = `${lineMatch[1]}${quoted}${/\s+#/.test(lineMatch[3]) ? lineMatch[3] : ''}`;
      text = text.replace(lineRe, () => to);
      applied.push(`${rule.pkg}: 补引号 → ${quoted}（YAML 指示符开头必须加引号，P-220）`);
      matched.push(`adapter-transitive:${rule.adapter}:${rule.pkg}`);
      allowedReplacements.push({ from, to });
      continue;
    }

    const lb = parseVersionTriple(String(rule.requiredBy).replace(/^\^/, ''));
    const admits = lb ? constraintAdmits(host.raw, `${lb[0]}.${lb[1]}.${lb[2]}`) : null;
    if (admits === null) {
      warnings.push(`宿主 ${rule.pkg} 约束 "${host.raw}" 无法解析为版本区间：不改写`);
      continue;
    }
    if (admits === true) {
      matched.push(`adapter-transitive:${rule.adapter}:${rule.pkg}`);
      continue;
    }
    const to = `${lineMatch[1]}${quoted}${lineMatch[3]}`;
    text = text.replace(lineRe, () => to);
    applied.push(`${rule.pkg}: ${host.raw} → ${quoted}（${rule.adapter} ${rule.adapterVersion} 要求 ${rule.requiredBy}）`);
    matched.push(`adapter-transitive:${rule.adapter}:${rule.pkg}`);
    allowedReplacements.push({ from, to });
  }

  return { text, changed: text !== before, applied, matched, allowedReplacements, warnings };
}

/**
 * 是否是 ADAPTER_SELECTION.legacySdk 里的适配包（P-221 / P-223）。
 * version 传空时只按名字判。
 */
export function isLegacySdkAdapter(name, version) {
  const v = String(version ?? '').trim().replace(/^[\^~]/, '');
  return ADAPTER_SELECTION.legacySdk.some((r) => r.adapter === name && (!v || v === r.version));
}

/**
 * triage 里被判 T0、但适配包是 legacy-sdk 因而**没有注入**的条目（用于报告）。
 */
export function legacySkipsFromTriage(triage) {
  const out = [];
  for (const pkg of triage?.packages ?? []) {
    if (pkg.type !== 'T0') continue;
    for (const act of pkg.actions ?? []) {
      if (act?.op !== 'patch-main-pubspec' || !act.dependency || !act.version) continue;
      if (!isLegacySdkAdapter(act.dependency, act.version)) continue;
      const rule = ADAPTER_SELECTION.legacySdk.find((r) => r.adapter === act.dependency);
      out.push({
        dependency: act.dependency, version: act.version, main: rule?.main ?? pkg.package,
        sdk: rule?.sdk ?? null, why: rule?.why ?? null, source: pkg.package,
      });
    }
  }
  return out;
}

/**
 * 从 triage 的 T0 包中提取需要注入工程 pubspec 的依赖（纯函数）。
 * 只收 op=patch-main-pubspec 且带 dependency/version 的动作。
 */
export function collectT0PubspecDeps(triage) {
  const out = [];
  for (const pkg of triage?.packages ?? []) {
    if (pkg.type !== 'T0') continue;
    for (const act of pkg.actions ?? []) {
      if (act?.op !== 'patch-main-pubspec' || !act.dependency || !act.version) continue;
      // ★ P-223：legacy-sdk 适配包一律不注入（Dart 3 下 pub 直接拒绝解析）。
      //   注入后再删属于"先制造首错再修"，会让 evidence 里多一条与能力无关的失败。
      if (isLegacySdkAdapter(act.dependency, act.version)) continue;
      out.push({ dependency: act.dependency, version: act.version, source: pkg.package });
    }
  }
  // 同依赖去重（保留首个）
  const seen = new Set();
  return out.filter((d) => (seen.has(d.dependency) ? false : seen.add(d.dependency)));
}

/**
 * 鸿蒙 bundleName 的 schema 正则（来自 hvigor 实测报错 00303038 Schema validate failed）。
 * 要求反向域名：首段字母开头，后接 **≥2 个**点分段（即至少 3 段），
 * 每段以字母或数字开头、仅含字母数字与下划线。
 * 仅 1~2 段（如 `opensource.pikapika`）仍不合法 —— 这是真实项目踩到的坑。
 */
export const OHOS_BUNDLE_NAME_RE =
  /^(?:[a-zA-Z](?:\w*[0-9a-zA-Z])?)(?:\.[0-9a-zA-Z](?:\w*[0-9a-zA-Z])?){2,}$/;

export function isValidBundleName(name) {
  return OHOS_BUNDLE_NAME_RE.test(String(name ?? ''));
}

/**
 * bundleName 生成规则。
 * 鸿蒙要求反向域名且**至少 3 段**（schema：首段字母开头，后接 ≥2 个点分段）。
 * 直接把 pubspec name（可能是 `sample_app`）当 bundleName 不行，必须加点补足 3 段。
 * 显式 override 也要兜底：若它本身就是非法值（如只有 2 段），归一成有效值，
 * 否则会带着合法外衣把错误留到 S4 的 schema 校验才炸（实测事故）。
 */
export function toBundleName(projectName, override) {
  if (override) {
    if (isValidBundleName(override)) return override;
    const base = String(projectName).toLowerCase().replace(/[^a-z0-9_]/g, '_');
    return `com.example.${base}`;
  }
  const clean = String(projectName).toLowerCase().replace(/[^a-z0-9_.]/g, '_');
  if (isValidBundleName(clean)) return clean;
  // clean 含点但不足 3 段（如 opensource.pikapika）→ 强制补足到 3 段
  return `com.example.${clean.replace(/\./g, '_')}`;
}

/**
 * 校准 AppScope/app.json5 里的 bundleName。
 *
 * ★ 为什么需要（实测事故，pikapika 基准项目）：
 *   `flutter create . --platforms ohos` 对**已存在**的 ohos/ 不覆盖 AppScope/app.json5，
 *   而真实开源项目自带的遗留配置里 bundleName 是 `opensource.pikapika`（仅 2 段）。
 *   这个值绕过了 toBundleName、一路留到 S4 才被 hvigor schema 校验拦下，
 *   错误信息还混着 "Try the following: check the following fields" 这种指向模糊的提示。
 *   所以接线阶段必须**主动复核并修复**已有的 bundleName，不能假设脚手架一定产出合法值。
 *
 * 行为：尊重已有的合法值；只对非法值归一成 `com.example.<sanitized name>`；
 * 不在 --write 时不改文件，只报 would-repair。
 */
export async function repairAppScopeBundleName(ohosDir, projectName, { doWrite } = {}) {
  const p = path.join(ohosDir, 'AppScope', 'app.json5');
  if (!(await exists(p))) return { action: 'skip', reason: 'AppScope/app.json5 不存在' };
  const text = await readText(p);
  const m = text.match(/"bundleName"\s*:\s*"([^"]*)"/);
  const current = m ? m[1] : null;
  if (current == null) return { action: 'skip', reason: '未找到 bundleName 字段' };
  if (isValidBundleName(current)) return { action: 'ok', bundleName: current };
  const fixed = `com.example.${String(projectName).toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
  if (doWrite) {
    const next = text.replace(/"bundleName"\s*:\s*"[^"]*"/, `"bundleName": "${fixed}"`);
    await writeFile(p, next, 'utf8');
  }
  return { action: doWrite ? 'repaired' : 'would-repair', before: current, after: fixed };
}

/**
 * `flutter create` 会顺手补齐默认脚手架文件。
 *
 * 【真机/审计】上游快照里没有 `test/` 时，`flutter create . --platforms ohos` 会新建
 * `test/widget_test.dart`。它不是人工修改，但 eval_report 只认 provenance ——
 * 不登记就会被记成「人工修复 1 处」，把干净树的整轮 accept 打成 reject
 * （2026-11-26 clean tree 全量跑实测：manualEdits=1 / 文件=test/widget_test.dart）。
 *
 * 判据：只登记「调用前后新增的未跟踪文件」。调用前就存在的未跟踪文件一律不动 ——
 * 那是用户自己的东西，不能因为跑了一次脚手架就归因给 agent。
 *
 * @param {string} beforePorcelain `git status --porcelain -uall` 调用前输出
 * @param {string} afterPorcelain  调用后输出
 * @returns {string[]} 新增的未跟踪路径（相对工程根，已去重）
 */
export function newUntrackedPaths(beforePorcelain, afterPorcelain) {
  const parse = (t) => new Set(String(t ?? '').split(/\r?\n/)
    .filter((l) => l.startsWith('?? '))
    .map((l) => l.slice(3).trim())
    .filter(Boolean));
  const before = parse(beforePorcelain);
  return [...parse(afterPorcelain)].filter((p) => !before.has(p));
}

/**
 * 权限 reason 必须走资源引用 `$string:xxx_reason`，不能内联中文。
 *
 * 依据：鸿蒙 module.json5 的 requestPermissions[].reason 字段类型是 string，
 * 但 hvigor 会校验它必须是 `$string:` 资源引用形式（用于多语言）。
 * 内联中文的后果是**构建期报错**，报错文案是"Cannot find resource"，
 * 指向的不是 reason 字段，很难定位。
 *
 * 生成规则：ohos.permission.CAMERA → camera_reason
 */
export function permissionReasonKey(permission) {
  const short = String(permission)
    .replace(/^ohos\.permission\./, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
  return `${short}_reason`;
}

/** 权限用途的默认中文说明（这是给最终用户看的，必须是人话）。 */
const PERMISSION_REASON_TEXT = {
  CAMERA: '用于拍照与扫描二维码',
  MICROPHONE: '用于录音与语音通话',
  LOCATION: '用于获取当前位置以提供附近服务',
  APPROXIMATELY_LOCATION: '用于获取大致位置以提供附近服务',
  VIBRATE: '用于消息提醒时的振动反馈',
  READ_PASTEBOARD: '用于读取剪贴板内容以便快速粘贴',
  WRITE_CONTACTS: '用于保存联系人信息',
  READ_CONTACTS: '用于读取联系人信息',
  GET_NETWORK_INFO: '用于判断当前网络连接状态',
  INTERNET: '用于访问网络数据',
  DISTRIBUTED_DATASYNC: '用于跨设备同步数据',
};

export function permissionReasonText(permission) {
  const short = String(permission).replace(/^ohos\.permission\./, '');
  return PERMISSION_REASON_TEXT[short] ?? `${short} 权限（用途待补充）`;
}

/**
 * 从 `openIdx` 处的 `[`（或 `{`）出发，找到与之配对的闭合括号下标。
 *
 * ★ 为什么不能用 `/\[([\s\S]*?)\]/` 这种惰性正则定位数组结尾：
 *   惰性匹配遇到**第一个** `]` 就停，而 requestPermissions 的条目里天生
 *   就有嵌套数组（`"abilities": ["EntryAbility"]`）。第一次跑只声明一个
 *   无 usedScene 的权限时看不出问题，等第二次追加权限时定位点已经落在
 *   abilities 数组内部，新条目被塞进 `["EntryAbility",` 后面 → JSON5 结构
 *   被破坏 → hvigor 报 `Schema validate failed: usedScene.abilities[1]
 *   must be string`。这个报错指向的是被写坏的那一位，完全看不出是 patch
 *   脚本干的，排查成本极高。
 *
 * 扫描时跳过字符串字面量与注释，保证 `]` 出现在字符串里（如 `"a]b"`）不会误判。
 */
export function findMatchingBracket(text, openIdx) {
  const stack = [];
  let inStr = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    // JSON5 行注释
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      if (nl === -1) return -1;
      i = nl;
      continue;
    }
    // JSON5 块注释
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch);
    } else if (ch === ']' || ch === '}') {
      const want = ch === ']' ? '[' : '{';
      if (stack.pop() !== want) return -1; // 括号交叉，结构已坏
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/**
 * 把权限列表写进 module.json5 的 requestPermissions。
 *
 * ★ 这是**合并**不是覆盖：已有的 INTERNET 不能因为"这次没传"就被删掉。
 *   覆盖会让用户第二次跑脚本时丢掉第一次声明的权限，
 *   而症状是"加了新功能后原来能用的功能不能用了"，极难归因。
 */
export function mergePermissions(moduleJsonText, permissions) {
  if (!permissions?.length) return { text: moduleJsonText, added: [], reasonKeys: [] };

  // module.json5 是 JSON5（允许尾逗号、注释）。这里做保守的文本级合并：
  // 用括号配对扫描定位 requestPermissions 数组的真实范围，再在末尾追加缺失项。
  // 不用 JSON.parse 是因为一旦 JSON5 里有注释/尾逗号，parse 会失败，
  // 而失败就无法幂等合并。
  const head = moduleJsonText.match(/"?requestPermissions"?\s*:\s*\[/);
  let arrStart = -1;
  let arrEnd = -1;
  let body = null;
  if (head) {
    arrStart = head.index + head[0].length - 1; // 指向 '['
    arrEnd = findMatchingBracket(moduleJsonText, arrStart);
    if (arrEnd === -1) {
      // 结构已经坏了：绝不能在上面继续拼字符串，否则越修越烂。
      return {
        text: moduleJsonText,
        added: [],
        reasonKeys: [],
        error: 'module.json5 的 requestPermissions 数组括号不配对，已跳过权限写入（请先手工修复该文件）',
      };
    }
    body = moduleJsonText.slice(arrStart + 1, arrEnd);
  }

  const existing = new Set();
  const nameRe = /"?name"?\s*:\s*"([^"]+)"/g;
  if (body != null) {
    let m;
    while ((m = nameRe.exec(body)) !== null) existing.add(m[1]);
  }

  const added = [];
  const reasonKeys = [];
  const entries = [];
  for (const p of permissions) {
    if (existing.has(p)) continue;
    added.push(p);
    const key = permissionReasonKey(p);
    reasonKeys.push({ permission: p, key, text: permissionReasonText(p) });
    entries.push(`      {\n        "name": "${p}",\n        "reason": "$string:${key}",\n        "usedScene": {\n          "abilities": ["EntryAbility"],\n          "when": "inuse"\n        }\n      }`);
  }
  if (!added.length) return { text: moduleJsonText, added, reasonKeys };

  let text;
  if (body != null) {
    // 去掉尾部空白与尾逗号后再补 `,`，避免生成 `\n    ,` 这种畸形排版
    const trimmed = body.replace(/\s+$/, '').replace(/,$/, '');
    const newBody = `${trimmed}${trimmed.trim() ? ',\n' : '\n'}${entries.join(',\n')}\n    `;
    text = moduleJsonText.slice(0, arrStart + 1) + newBody + moduleJsonText.slice(arrEnd);
  } else {
    // 没有 requestPermissions 字段：插在 module 对象末尾（最后一个 } 之前）
    const insert = `    "requestPermissions": [\n${entries.join(',\n')}\n    ],\n`;
    const lastBrace = moduleJsonText.lastIndexOf('}');
    const moduleClose = moduleJsonText.lastIndexOf('}', lastBrace - 1);
    if (moduleClose === -1) {
      return { text: moduleJsonText, added: [], reasonKeys: [], error: 'module.json5 结构异常，找不到 module 对象闭合位置' };
    }
    text = `${moduleJsonText.slice(0, moduleClose)}${insert}${moduleJsonText.slice(moduleClose)}`;
  }

  // ★ 写后自证：重新扫描一遍，确认数组能正确闭合，且新权限都在数组体内。
  //   上面那段拼接逻辑一旦被后来的改动破坏，这里会立刻发现，不会把坏文件落盘。
  const reHead = text.match(/"?requestPermissions"?\s*:\s*\[/);
  const reEnd = reHead ? findMatchingBracket(text, reHead.index + reHead[0].length - 1) : -1;
  if (reEnd === -1) {
    return { text: moduleJsonText, added: [], reasonKeys: [], error: '写入后回读校验失败：requestPermissions 数组括号不配对' };
  }
  const reBody = text.slice(reHead.index + reHead[0].length, reEnd);
  for (const p of added) {
    if (!reBody.includes(`"${p}"`)) {
      return { text: moduleJsonText, added: [], reasonKeys: [], error: `写入后回读校验失败：${p} 未落在 requestPermissions 数组体内` };
    }
  }

  return { text, added, reasonKeys };
}

/**
 * 把权限 reason 文本写进 string.json（三语言：base / zh_CN / en_US）。
 *
 * ★ 为什么必须写三份：
 *   module.json5 引用了 `$string:camera_reason`，任何一份语言文件缺失该键，
 *   构建时就报 "Cannot find resource"。而 base 缺失是硬错，zh_CN/en_US 缺失
 *   在对应语言环境下崩。所以三份都要写。
 */
export function mergeStringResources(existingJsonText, reasonKeys) {
  if (!reasonKeys.length) return { text: existingJsonText, added: [] };
  let doc;
  try {
    doc = existingJsonText ? JSON.parse(existingJsonText) : { string: [] };
  } catch {
    // 解析失败不静默：返回带错误的形态，由上层决定是否阻断
    return { text: existingJsonText, added: [], error: 'JSON 解析失败，未合并' };
  }
  if (!Array.isArray(doc.string)) doc.string = [];
  const has = new Set(doc.string.map((s) => s.name));
  const added = [];
  for (const r of reasonKeys) {
    if (has.has(r.key)) continue;
    doc.string.push({ name: r.key, value: r.text });
    added.push(r.key);
  }
  return { text: `${JSON.stringify(doc, null, 2)}\n`, added };
}

// ─────────────────────────────────────────────────────────────
// 三、har 归集校验（三件事，只校验不实现）
// ─────────────────────────────────────────────────────────────

/**
 * 校验 har 归集结果。这三件事错了的表现都是"hvigor 编不出来但说不清为什么"。
 *
 * 依据：flutter_tools/lib/src/ohos/ohos_plugins_manager.dart
 *   checkOhosPluginsDependencies:24      写 <主模块>/oh-package.json5 的 file: 依赖
 *   addPluginsModules:84                 写工程级 build-profile.json5 的 modules
 *   addFlutterModuleAndPluginsOverrides:187  写工程级 oh-package.json5 的 overrides
 */
export async function checkHarCollected(ohosDir, expectedPlugins = []) {
  const checks = [];

  // ── 检查 1：har/ 产物齐全，且 debug/release 未混用 ──
  const harDir = path.join(ohosDir, 'har');
  const harFiles = (await isDir(harDir))
    ? (await readdir(harDir)).filter((f) => f.endsWith('.har'))
    : [];
  const expectHar = ['flutter.har', ...expectedPlugins.map((p) => `${p}.har`)];
  const missing = expectHar.filter((f) => !harFiles.includes(f));

  // debug/release 混用的判别：har 文件名本身不带模式，但 flutter.har 是符号链接或
  // 从 bin/cache/artifacts/engine/ohos-*/ 复制来的。检查是否有多个来源痕迹：
  // 若 har 目录里出现 flutter_embedding_debug.har 与 flutter_embedding_release.har 并存 → 混用。
  const mixedEngine = harFiles.some((f) => /debug/i.test(f)) && harFiles.some((f) => /release/i.test(f));

  checks.push({
    id: 'H1',
    name: 'har/ 产物齐全且 debug/release 引擎未混用',
    pass: missing.length === 0 && !mixedEngine,
    detail: missing.length
      ? `缺失：${missing.join(', ')}（在 ohos/ 目录跑一次 flutter build hap 会自动归集）`
      : (mixedEngine ? 'har/ 下同时存在 debug 与 release 引擎产物，会导致链接期符号冲突' : `${harFiles.length} 个 har，齐全`),
    harFiles,
  });

  // ── 检查 2：工程级 oh-package.json5 的 overrides 无残留绝对路径 ──
  const rootPkgPath = path.join(ohosDir, 'oh-package.json5');
  const rootPkgText = await readText(rootPkgPath);
  let overridesOk = true;
  let overridesDetail = '文件不存在，跳过';
  let absPaths = [];
  if (rootPkgText != null) {
    // overrides 里出现 /Users/... 或 C:\... 说明 useAbsolutePathOfHar 被设成了 true，
    // 这只在 module 模式下正确，app 模式下会让整个工程换机器就编不过。
    const ov = rootPkgText.match(/"?overrides"?\s*:\s*\{([\s\S]*?)\}/);
    if (ov) {
      absPaths = (ov[1].match(/file:\s*["']?(\/[^"',\n]+|[A-Za-z]:[\\/][^"',\n]+)/g) ?? [])
        .map((s) => s.replace(/^file:\s*["']?/, ''));
      overridesOk = absPaths.length === 0;
      overridesDetail = overridesOk ? 'overrides 全为相对路径' : `发现 ${absPaths.length} 个绝对路径：${absPaths.slice(0, 3).join(', ')}`;
    } else {
      overridesDetail = '无 overrides 段落（首次构建前正常）';
    }
  }
  checks.push({ id: 'H2', name: 'oh-package.json5 的 overrides 无残留绝对路径', pass: overridesOk, detail: overridesDetail, absolutePaths: absPaths });

  // ── 检查 3：工程级 build-profile.json5 的 modules 无重复 ──
  const buildProfileText = await readText(path.join(ohosDir, 'build-profile.json5'));
  let modulesOk = true;
  let modulesDetail = '文件不存在，跳过';
  let dupNames = [];
  if (buildProfileText != null) {
    const modsBlock = buildProfileText.match(/"?modules"?\s*:\s*\[([\s\S]*)\]/);
    if (modsBlock) {
      const names = [...modsBlock[1].matchAll(/"?name"?\s*:\s*"([^"]+)"/g)].map((x) => x[1]);
      const counts = new Map();
      for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
      dupNames = [...counts].filter(([, c]) => c > 1).map(([n]) => n);
      modulesOk = dupNames.length === 0;
      modulesDetail = modulesOk ? `${names.length} 个 module，无重复` : `重复：${dupNames.join(', ')}`;
    }
  }
  checks.push({ id: 'H3', name: 'build-profile.json5 的 modules 无重复', pass: modulesOk, detail: modulesDetail, duplicates: dupNames });

  return { checks, open: checks.every((c) => c.pass) };
}

// ─────────────────────────────────────────────────────────────
// 四、签名前置检查（不自研签名）
// ─────────────────────────────────────────────────────────────

/**
 * 签名前置检查。
 *
 * ★ 为什么不自研签名：SDK 内有 ensureOhosSignedInfo，它知道 AGC 的真实流程、
 *   profile 模板、证书链要求。自己拼命令行一定会漏，而且漏的表现是
 *   "签名成功但装不上"（真机报 9568289 或 install failed）。
 *
 * ★ 为什么签名一致性不能用 keytool 比指纹：
 *   .p12 里是**自签名证书**（自己的密钥签自己），
 *   .cer 是 **AGC CA 签发**的证书（CA 密钥签你的公钥）。
 *   签发者不同，SHA-256 指纹**永远不可能相等**。
 *   要比对的是 **SPKI 公钥**——同一对密钥派生出的两张证书，公钥必须一致。
 */
export async function checkSigningPrereq({ projectDir, hdc }) {
  const checks = [];

  // ── S1 ~/.ohos/config 存在 ──
  // 依据：DevEco Studio 保存签名配置时才创建该目录；
  //       hap-sign-tool **不能创建缺失的父目录**，所以纯命令行首次构建必卡在这里。
  const osConfig = path.join(os.homedir(), '.ohos', 'config');
  const osConfigExists = await isDir(osConfig);
  checks.push({
    id: 'S1',
    name: '~/.ohos/config 存在',
    pass: osConfigExists,
    detail: osConfigExists
      ? `${osConfig} 已存在`
      : `${osConfig} 不存在。DevEco Studio 保存签名配置时才会创建它；纯命令行首次构建会卡在签名。解决：打开 DevEco Studio → File > Project Structure > Signing Configs → 勾选 Automatically generate signature → 保存一次`,
  });

  // ── S2 hdc 可用 ──
  checks.push({
    id: 'S2',
    name: 'hdc 可执行',
    pass: !!hdc,
    detail: hdc ? hdc.path : '未找到 hdc（在 DevEco 的 sdk/default/openharmony/toolchains/ 下，或加入 PATH）',
  });

  // ── S3 工程内签名材料是否齐（有则校验，无则不阻断）──
  // 首次构建前 signingConfigs 是空的，这不算失败 —— 由 ensureOhosSignedInfo 自动补。
  // P-242：module 的构建配置在 `.ohos/build-profile.json5`
  const signingPlatform = await resolveOhosPlatformDir(projectDir);
  const buildProfile = await readText(path.join(signingPlatform.dir, 'build-profile.json5'));
  if (buildProfile != null) {
    const hasCert = /\.cer/.test(buildProfile);
    const hasP12 = /\.p12/.test(buildProfile);
    const hasProfile = /\.p7b/.test(buildProfile);
    const signingConfigsEmpty = /"?signingConfigs"?\s*:\s*\[\s*\]/.test(buildProfile);
    checks.push({
      id: 'S3',
      name: '签名材料完整性（无材料时由 SDK 自动生成，不阻断）',
      pass: true,
      detail: signingConfigsEmpty
        ? 'signingConfigs 为空：首次 build 会进入 AutoSigner（macOS 上可能要求 AGC 登录）。'
          + '仅验证编译可用 `flutter build hap --no-codesign`；正式装机需在 DevEco Studio 保存 Signing Configs 或完成 AGC 登录'
        : `材料：cer=${hasCert} p12=${hasP12} p7b=${hasProfile}`,
      info: true,
    });
  }

  return { checks, open: checks.filter((c) => !c.info).every((c) => c.pass) };
}

/**
 * 判断 ohos/ 骨架是否已经完整生成。
 *
 * ★ 为什么需要这个函数（来自一次实测卡顿）：
 *   `flutter create . --platforms ohos` 的骨架生成只要几秒，但它在收尾时会触发 pub 解析，
 *   弱网下那一步能挂十分钟以上、且不打印任何进度。
 *   如果只看退出码，这时会判"失败"→ 降级到内置模板，
 *   而内置模板恰恰会与 SDK 版本漂移（正是本脚本第 ① 方案要避开的问题）。
 *   所以要复核骨架本身：产物齐备就认定这一步的目标已达成。
 *
 * 检查的是"缺了就一定跑不起来"的文件，不是全部文件 ——
 * 全部文件清单随 SDK 版本变，写死会误判。
 */
/** 读一份 pubspec.lock 快照；文件不存在返回 null（没有 lock 就没什么可复原）。 */
export async function snapshotPubspecLock(projectDir) {
  return readFile(path.join(projectDir, 'pubspec.lock'), 'utf8').catch(() => null);
}

/**
 * `flutter create` 之后复原上游 pubspec.lock（P-209）。
 *
 * 实测依据（flutter_tools `commands/create.dart` 的 `_generatePubspecLock`）：
 *   create 会把 pubspec.lock 重写成 **只含 SDK 包的 JSON 骨架**（注释原文：
 *   "We are writing json which is valid yaml. Pub will rewrite this file as pretty
 *   yaml after resolution."），上游已锁版本因此全部丢失。
 *   实测后果（sidekick）：S1 必须整图重新求解，耗时 4m12s；
 *   上游若靠 lock 兜底一个自身不可解的约束图，则会直接被判 build 失败。
 *
 * 返回 true = 确实覆写过并已复原；false = 前后一致（或本来就没有 lock）。
 */
export async function restorePubspecLock(projectDir, lockBefore) {
  if (lockBefore == null) return false;
  const lockPath = path.join(projectDir, 'pubspec.lock');
  const after = await readFile(lockPath, 'utf8').catch(() => null);
  if (after === lockBefore) return false;
  await writeFile(lockPath, lockBefore, 'utf8');
  return true;
}

/**
 * 骨架完整性核查：返回 `{ ok, missing }`。
 *
 * ★ 为什么不能只查"app.json5 在不在"（P-231，l2_v2ex 实测）：
 *   该工程的 ohos/ 是降级模板（内置最小集）留下的**残缺骨架**，8 个基础文件都在，
 *   于是 `ohos/ 已存在 → 跳过生成`，一路 skip 到阶段 4，hvigor 报
 *   `00304004 Not Found: hvigor/hvigor-config.json5 does not exist`。
 *   根因有两层：
 *     ① 必需清单漏了 hvigor 自己的配置（hvigor-config.json5 / hvigorconfig.ts）；
 *     ② `ohos/ 已存在` 被当成 `骨架完整`，从不复核，残缺目录永远修不好。
 *   所以这里把"缺了 hvigor 就一定起不来"的文件列进来，并让调用方按 missing 决定是否补齐。
 *
 * 资源类文件按 module.json5 的实际引用条件化要求：用户改过资源布局的工程
 * 只要 module.json5 不引用 $string/$media/$color，就不该被判残缺（避免误报触发重建）。
 */
export async function inspectOhosSkeleton(ohosDir) {
  const required = [
    'build-profile.json5',
    'oh-package.json5',
    'hvigorfile.ts',
    'hvigorconfig.ts',
    'hvigor/hvigor-config.json5',
    'AppScope/app.json5',
    'entry/build-profile.json5',
    'entry/oh-package.json5',
    'entry/src/main/module.json5',
    'entry/src/main/ets/entryability/EntryAbility.ets',
    'entry/src/main/ets/pages/Index.ets',
    'entry/src/main/resources/base/profile/main_pages.json',
  ];
  const missing = [];
  for (const rel of required) {
    if (!(await isFile(path.join(ohosDir, rel)))) missing.push(rel);
  }
  // 条件项：module.json5 引用哪个资源域，就要求对应资源文件存在
  const moduleText = await readText(path.join(ohosDir, 'entry/src/main/module.json5'));
  if (moduleText != null) {
    if (/\$string:/.test(moduleText) && !(await isFile(path.join(ohosDir, 'entry/src/main/resources/base/element/string.json')))) {
      missing.push('entry/src/main/resources/base/element/string.json');
    }
    if (/\$color:/.test(moduleText) && !(await isFile(path.join(ohosDir, 'entry/src/main/resources/base/element/color.json')))) {
      missing.push('entry/src/main/resources/base/element/color.json');
    }
    if (/\$media:/.test(moduleText) && !(await isFile(path.join(ohosDir, 'entry/src/main/resources/base/media/icon.png')))) {
      missing.push('entry/src/main/resources/base/media/icon.png');
    }
  }
  // AppScope/app.json5 的 $media:app_icon 同理（缺了同样编译期失败）
  const appScopeText = await readText(path.join(ohosDir, 'AppScope/app.json5'));
  if (appScopeText != null && /\$media:/.test(appScopeText)
    && !(await isFile(path.join(ohosDir, 'AppScope/resources/base/media/app_icon.png')))) {
    missing.push('AppScope/resources/base/media/app_icon.png');
  }
  return { ok: missing.length === 0, missing };
}

async function hasOhosSkeleton(ohosDir) {
  return (await inspectOhosSkeleton(ohosDir)).ok;
}

// ─────────────────────────────────────────────────────────────
// 五、主流程
// ─────────────────────────────────────────────────────────────

/**
 * 从 hvigor 的 ArkTS 编译告警里提取"这段代码需要哪些权限"。
 *
 * ════════════════════════════════════════════════════════════
 * 为什么要做这件事
 * ════════════════════════════════════════════════════════════
 * ArkTS 编译器会对每个需要权限的 API 打一条告警：
 *   "To use this API, you need to apply for the permissions: ohos.permission.GET_NETWORK_INFO"
 * 这条信息是**机器可读且精确的**，但它混在几百条 WARN 里，
 * 而构建只要 0 error 就算成功 —— 于是没人看，运行时才炸。
 *
 * 实测事故：加了 connectivity_plus_ohos 之后构建全绿、装机成功、界面正常，
 * 但 checkConnectivity() **永久挂起**（Promise 永不 resolve），
 * 表现为 E2E 流程卡在第 3 项、日志里一条错误都没有。
 * 原因就是缺 ohos.permission.GET_NETWORK_INFO。
 *
 * ★ 为什么只"提取并报告"，不自动写进 module.json5：
 *   同一份日志里还会出现 PRIVACY_WINDOW / READ_PASTEBOARD / VIBRATE 这类
 *   来自框架（flutter_ohos 核心）的可选权限。全自动加会**过度声明**，
 *   上架审核会因此被拒。所以默认只把提示列出来，由人决定加哪些。
 */
export function extractPermissionHints(logText) {
  const hints = new Map();
  if (!logText) return hints;
  // 去掉 ANSI 颜色码，否则正则会被 \x1b[33m 之类打断
  const clean = String(logText).replace(/\x1b\[[0-9;]*m/g, '');
  const re = /need to apply for the permissions?:?\s*([A-Za-z0-9_. ,]+)/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    for (const raw of m[1].split(/[,\s]+/)) {
      const p = raw.trim();
      if (p.startsWith('ohos.permission')) hints.set(p, (hints.get(p) ?? 0) + 1);
    }
  }
  return hints;
}

/**
 * Gate3 的硬失败项。抽成纯函数是为了能被 runPatchSelfTest 直接断言。
 * ★ 刻意不包含 "har 尚未下载"：新装 SDK 第一次跑时 har 必然不存在，
 *   而它要靠 flutter precache --ohos / 首次 flutter build hap 才会产生。
 *   把 har 放进硬失败会让从零安装死锁：patch 等 har → har 等 build → build 排在 patch 之后。
 */
export function computeGateHardFailures({
  signingChecks = [],
  scaffoldPath = null,
  compatibleSdkVersion = null,
  versionBlocker = null,
} = {}) {
  return [
    ...signingChecks.filter((c) => !c.info && !c.pass).map((c) => `签名前置 ${c.id}：${c.name}`),
    ...(scaffoldPath === null ? ['脚手架未生成'] : []),
    ...(compatibleSdkVersion === null ? ['未能从 sdk-pkg.json 读到 compatibleSdkVersion'] : []),
    ...(versionBlocker ? [versionBlocker] : []),
  ];
}

async function mainFn() {
  const args = parseArgs();
  const projectDir = path.resolve(args.project ?? args._[0] ?? '.');
  const planPath = args.plan ?? null;
  const outDir = resolveOutDir(projectDir, args.out);
  // T0 联邦插件依赖注入的事实源：默认取阶段 2 产出的 triage.json
  const triagePath = args.triage ?? path.join(outDir, 'triage.json');
  const doWrite = args.write === true || args.write === 'true';
  const force = args.force === true;
  const bundleNameOverride = args['bundle-name'] ?? null;
  const selfTest = args['self-test'] === true;

  // ── 自检：只验纯函数 ──
  if (selfTest) {
    const cases = await runPatchSelfTest();
    const ok = cases.every((c) => c.pass);
    await emit({
      schema: 'flutter-ohos-expert/patch-ohos-selftest@1',
      ok,
      pass: cases.filter((c) => c.pass).length,
      total: cases.length,
      failures: cases.filter((c) => !c.pass),
      cases,
    }, { exitCode: ok ? 0 : 2 });
    return;
  }

  if (!(await isFile(path.join(projectDir, 'pubspec.yaml')))) {
    await emit({
      schema: 'flutter-ohos-expert/patch-ohos@1',
      ok: false,
      error: `${projectDir} 下没有 pubspec.yaml，不是 Flutter 工程`,
    }, { exitCode: 2 });
    return;
  }

  const evidence = [];
  const pubspec = await readText(path.join(projectDir, 'pubspec.yaml'));
  const projectName = readProjectName(pubspec);
  let bundleName = toBundleName(projectName, bundleNameOverride);

  // ── SDK 版本：必须从 SDK 元数据读，不猜 ──
  const sdk = await resolveSdkRoot({ cwd: projectDir });
  // ★ 字段名易错：resolveSdkRoot 返回 { resolved, hitLayer, layers, evidence }，
  //   不是 { root, level }。doctor.mjs 用的是对的，patch_ohos 第一版写成 sdk.root
  //   导致 sdkEvidence 恒为 null、compatibleSdkVersion 读不到，闸门误报。
  //
  // 跨所有候选根收集（SDK 可能分散在多个安装位置），按 apiVersion 升序。
  const collected = await collectSdkAcrossRoots(sdk.resolved);
  const allUsable = collected.versions;

  // ★ embedding har 的硬下限（实跑 l1_ollama 撞出）：当前 Flutter engine 的 flutter.har
  //   用 API 24 编译，工程 compatibleSdkVersion 若取机器上最低的 API 20，hvigor 必报
  //   00306004。所以正确下限不是"最低 SDK"，而是 max(最低 SDK, har 实际要求 API)。
  //   先定位 har 源并读出它要求的 API。
  const flutterForVersion = await resolveFlutter({ cwd: projectDir }).catch(() => null);
  const harCandidatesForApi = flutterHarCandidates(flutterForVersion?.path ?? null, 'release');
  // ★ 下限优先只看「将被采用的」SDK har（评审 P3）：
  //   步骤 5 会把工程内旧 har 换成 SDK har；若旧 har 要求 API 24、SDK har 只要 20，
  //   先按 max(SDK, 旧工程 har) 会把本可用的 SDK 24 以下版本拦掉。
  //   → SDK 侧能读到 API 时只按 SDK har 取下限；工程 har 仅在 SDK 侧读不到时兜底
  //     （macOS 上 3.50.0+ohos-1.0.0 的 SDK 工件未下载时就是这条兜底路径）。
  const projectHarCandidates = [
    path.join(projectDir, 'ohos', 'har', 'flutter.har'),
    path.join(projectDir, '.ohos', 'har', 'flutter.har'),
  ];
  const sdkHarProbes = [];
  for (const hp of harCandidatesForApi) {
    if (!(await isFile(hp))) continue;
    sdkHarProbes.push({ path: hp, source: 'sdk', api: await readHarRequiredApi(hp) });
  }
  const projectHarProbes = [];
  for (const hp of projectHarCandidates) {
    if (!(await isFile(hp))) continue;
    projectHarProbes.push({ path: hp, source: 'project', api: await readHarRequiredApi(hp) });
  }
  const harProbes = selectHarProbesForLimit(sdkHarProbes, projectHarProbes);
  const harRequiredApi = maxRequiredApi(harProbes);
  const harSourceInfo = harProbes.find((p) => p.api != null && p.api === harRequiredApi) ?? null;

  let compatibleSdkVersion = null;
  let sdkEvidence = null;
  let versionBlocker = null;
  // 满足 har 硬下限的候选里取最低（覆盖最多设备），否则整个候选集最低
  const eligible = harRequiredApi == null
    ? allUsable
    : allUsable.filter((r) => Number(r.apiVersion) >= harRequiredApi);
  if (eligible[0]) {
    const picked = eligible[0]; // 已按 apiVersion 升序，[0] 即满足硬下限的最低支持版本
    compatibleSdkVersion = picked.compatibleSdkVersion;
    sdkEvidence = {
      sdkRoot: sdk.resolved,
      hitLayer: sdk.hitLayer,
      picked: picked.path,
      pickedRoot: picked.root,
      harRequiredApi,
      harSource: harSourceInfo?.path ?? null,
      harSources: harProbes,
      selectionRule: harRequiredApi == null
        ? '跨全部候选根取最低 API'
        : `max(候选 SDK 最低 API, embedding har 要求 API ${harRequiredApi})；har 下限取自 ${harSourceInfo?.source === 'project' ? '工程旧 har（SDK 侧读不到，兜底）' : 'SDK har（工程旧 har 随后会被替换，不参与）'}，在满足硬下限的候选里取最低`,
      compatibleSdkVersion,
      displayName: picked.displayName,
      candidates: allUsable.map((r) => ({
        root: r.root, apiDir: r.apiDir, api: r.apiVersion,
        compatible: r.compatibleSdkVersion, displayName: r.displayName,
        eligible: harRequiredApi == null || Number(r.apiVersion) >= harRequiredApi,
      })),
    };
  } else if (allUsable[0] && harRequiredApi != null) {
    // 装了 SDK 但没有一个满足 har 硬下限 —— 缺对应 SDK，明确报阻塞，不许静默取最低
    versionBlocker = `embedding har 要求 API ${harRequiredApi}，但本机可用 SDK 最高仅 API `
      + `${allUsable[allUsable.length - 1].apiVersion}；需先安装 API ${harRequiredApi}+ 的 SDK`;
  }
  evidence.push(`SDK 根：${sdk.resolved ?? '(未解析到)'}（命中层级 ${sdk.hitLayer ?? 'none'}）；跨 ${collected.roots.length} 个候选根找到 ${allUsable.length} 个可用版本；har 要求 API=${harRequiredApi ?? '(读不到)'}；compatibleSdkVersion=${compatibleSdkVersion ?? '(未知)'}`);

  // ── 计划：需要哪些权限 / 哪些插件 ──
  let plan = null;
  if (planPath && await exists(planPath)) {
    plan = (await readJson(planPath)).value;
  }
  const permissions = new Set();
  for (const p of plan?.permissions ?? []) permissions.add(typeof p === 'string' ? p : p.name);
  for (const p of plan?.packages ?? []) {
    for (const perm of p.permissions ?? []) permissions.add(perm);
  }

  // ── 构建日志里的权限提示（只报告，不自动加）──
  // 见 extractPermissionHints() 的注释：这些提示精确但淹没在几百条 WARN 里，
  // 而且混着框架的可选权限，自动全加会导致过度声明。
  let permissionHints = new Map();
  if (args['build-log']) {
    const logText = await readText(args['build-log']);
    if (logText) permissionHints = extractPermissionHints(logText);
  }

  const expectedPlugins = (plan?.packages ?? [])
    .filter((p) => p.type === 'T2' || p.type === 'T0')
    .map((p) => p.package);

  // ── 步骤 1：OHOS 平台目录是否已存在（P-242）──
  // Flutter module 的平台目录是 `.ohos/` 而不是 `ohos/`。这里必须用共享解析器，
  // 否则会对着 module 误判"没有骨架"，再 `flutter create` 生成一个空的 `ohos/`，
  // 后续构建全指向这个空壳（实测报 Cannot find module 'flutter-hvigor-plugin'）。
  const platform = await resolveOhosPlatformDir(projectDir);
  const ohosDir = platform.dir;
  const ohosExists = platform.exists;
  evidence.push(`OHOS 平台目录：${platform.rel}（${platform.isModule ? 'Flutter module' : '普通工程'}，${ohosExists ? '已存在' : '待生成'}）`);
  const steps = [];
  // 版本校准过程中产生的"必须让人看见"的告警，最后并入 payload.warnings。
  const versionWarnings = [];

  // ── 步骤 1.5：T0 适配包（未整合式联邦 / 非联合）—— 自动追加 ohos 实现包依赖 ──
  // 手动实例：shared_preferences 主包 platforms 无 ohos，需工程依赖 shared_preferences_ohos；
  // battery_plus（非联合）同样只在宿主 pubspec 加 battery_plus_ohos，不改 pub-cache 主包。
  // 这里把 triage 的 patch-main-pubspec 动作自动落地，消除手工改 pubspec。
  let workingPubspec = pubspec;
  const triageLoaded = triagePath && await isFile(triagePath)
    ? (await readJson(triagePath)).value
    : null;
  const t0Deps = collectT0PubspecDeps(triageLoaded);
  // legacy-sdk 适配包被跳过时必须显式记账：静默不注入与"忘了注入"在下游无法区分。
  for (const sk of legacySkipsFromTriage(triageLoaded)) {
    versionWarnings.push(`T0 适配包 ${sk.dependency} ${sk.version} 是 legacy-sdk（sdk ${sk.sdk}），`
      + `Dart 3 下不可解析，未注入：${sk.main} 在 OHOS 上无实现，需同代适配包或 T2/T3 降级`
      + (sk.why ? `（${sk.why}）` : ''));
  }
  // 已解析包集合：主包可能只是传递依赖（P-223），删/换适配包要看全图而不是只看 pubspec。
  const resolvedPackages = new Set((triageLoaded?.packages ?? []).map((p) => p.package).filter(Boolean));
  const injected = [];
  for (const dep of t0Deps) {
    const r = ensurePubspecDependency(workingPubspec, dep.dependency, dep.version);
    workingPubspec = r.text;
    if (r.changed) injected.push(`${dep.dependency}: ${dep.version}（来自 ${dep.source}）`);
  }
  // ── 步骤 1.6：已实测的 pubspec 依赖兼容修正 ──
  // 两处都来自 l1_ollama API 26 真机闭环：simple_icons 14.x 在 Dart 3.14 下
  // extends final class IconData；file_picker_ohos 与 bitsdojo_window 的 win32
  // 约束无交集。写成规则后，干净工程重跑不需要人手改 pubspec。
  const depFixes = applyKnownPubspecFixes(workingPubspec, { resolvedPackages });
  workingPubspec = depFixes.text;
  for (const w of depFixes.warnings ?? []) versionWarnings.push(`依赖轨道：${w}`);
  if ((injected.length || depFixes.changed) && doWrite) {
    await writeFile(path.join(projectDir, 'pubspec.yaml'), workingPubspec, 'utf8');
  }
  // 写盘留痕：eval_report 的"人工修复数"靠 provenance 区分"工具改的"与"人改的"。
  // 没有这条记录，工具自己注入的依赖会被算成人工修复 —— 那是把功劳记反了。
  //
  // ★ 条件不能写成"只有本次真写了才登记"：第二次重跑时依赖已在，injected 为空、
  //   不写盘，于是没有 provenance，pubspec 相对基线仍是 M → 人工修复数从 0 变 1。
  //   "这次没改"不等于"这个文件不属于工具" —— 只要 T0 有候选且已就位，归属就成立，
  //   登记是幂等的（path#by 去重），重复跑不会产生第二条。
  //   写失败不阻断（provenance 是旁证，不是判据）。
  if (doWrite && t0Deps.length) {
    try {
      await recordProvenance(projectDir, outDir, [{
        path: 'pubspec.yaml',
        by: 'patch_ohos/t0-ohos-deps',
        reason: injected.length
          ? `注入 ${injected.length} 个 T0 ohos 依赖`
          : `确认 ${t0Deps.length} 个 T0 依赖已就位（本轮未改写）`,
        // ★ 行级白名单：同一个 pubspec 里还可能有手工升级/override。
        //   只凭"工具写过这个文件"会把人工改动一并吞掉（l1_ollama 实测）。
        // ★ 回读最终文本取实际声明行（缩进随原文件）。被 dependency-fixes
        //   后续移除的依赖在最终文本里不存在，自然不进白名单 —— 它的删除由
        //   allowedReplacements 覆盖，不会漏判。
        allowedAdds: t0Deps
          .map((d) => findDependencyDeclarationLine(workingPubspec, d.dependency))
          .filter(Boolean),
      }]);
    } catch { /* 旁证丢失时 eval 会保守按人工计，不静默免检 */ }
  }
  if (doWrite && depFixes.matched.length) {
    try {
      await recordProvenance(projectDir, outDir, [{
        path: 'pubspec.yaml',
        by: 'patch_ohos/dependency-fixes',
        reason: depFixes.applied.length
          ? `应用 ${depFixes.applied.length} 条依赖兼容修正`
          : `确认 ${depFixes.matched.length} 条依赖兼容修正已就位（本轮未改写）`,
        ...(depFixes.allowedAdds.length ? { allowedAdds: depFixes.allowedAdds } : {}),
        ...(depFixes.allowedReplacements.length ? { allowedReplacements: depFixes.allowedReplacements } : {}),
      }]);
    } catch { /* 旁证丢失时 eval 会保守按人工计，不静默免检 */ }
  }
  steps.push({
    step: 'dependency-fixes',
    action: '应用有双证据的 pubspec 依赖兼容修正',
    ok: true,
    detail: (depFixes.applied.length
      ? `应用 ${depFixes.applied.length} 条：${depFixes.applied.join('；')}${doWrite ? '' : '（dry-run，未写盘）'}`
      : `无新增（命中 ${depFixes.matched.length} 条规则且均已就位）`)
      + ((depFixes.warnings ?? []).length ? `；告警：${depFixes.warnings.join('；')}` : ''),
  });
  steps.push({
    step: 't0-ohos-deps',
    action: '按 triage 追加 T0 适配包依赖（未整合式/非联合）',
    ok: true,
    detail: injected.length
      ? `注入 ${injected.length} 个：${injected.join('；')}${doWrite ? '' : '（dry-run，未写盘，加 --write 生效）'}`
      : `无新增（${t0Deps.length} 个 T0 依赖均已存在或 triage 无 patch-main-pubspec 动作）`,
  });
  evidence.push(`T0 依赖注入：triage=${triageLoaded ? triagePath : '(未找到)'}；候选 ${t0Deps.length}，实际注入 ${injected.length}`);

  // ── 步骤 2：生成骨架（或降级）──
  let scaffoldPath = null; // 'flutter-create' | 'builtin-template' | 'existing'
  // ★ P-231：「ohos/ 已存在」≠「骨架完整」。必须先核查必需文件，残缺就补齐。
  //   实测（l2_v2ex）：残缺骨架一路 skip 到阶段 4，hvigor 报 00304004
  //   `hvigor/hvigor-config.json5 does not exist`，而阶段 2′ 的报告却写着 scaffold ok。
  const skeletonBefore = ohosExists ? await inspectOhosSkeleton(ohosDir) : { ok: false, missing: [] };
  if (ohosExists && !force && skeletonBefore.ok) {
    scaffoldPath = 'existing';
    steps.push({ step: 'scaffold', action: 'skip', detail: 'ohos/ 已存在且骨架完整（必需文件复核通过），跳过生成（--force 可强制重建）' });
  } else {
    if (ohosExists && !force) {
      steps.push({
        step: 'scaffold',
        action: 'repair',
        ok: false,
        detail: `ohos/ 已存在但骨架不完整：缺 ${skeletonBefore.missing.length} 个必需文件，不跳过生成`,
        missing: skeletonBefore.missing,
      });
      evidence.push(`骨架残缺复核：${skeletonBefore.missing.join(', ')}`);
    }
    const flutter = await resolveFlutter({ cwd: projectDir });
    if (flutter?.path) {
      // 优先走官方工具：版本自洽
      //
      // ★ 超时为什么是 120s 而不是 300s（实测调整）：
      //   `flutter create` 的**骨架生成**只要几秒，真正耗时的是它在收尾阶段触发的
      //   pub 解析 —— 那一步在弱网/镜像不通时可以无声挂起十分钟以上。
      //   原本设 300s，实测结果是：ohos/ 早已建完（33 个文件俱全），进程却还挂着，
      //   整个阶段 2′ 被这一步白等 5 分钟，而它等的是一个**与骨架无关**的网络操作。
      //
      //   所以超时后不能直接判失败，必须先看骨架到底建成了没有：
      //   建成了 → 骨架目标已达成，pub 那步留给阶段 4 的 build.mjs（那里有独立证据）。
      const gitSnapshot = async () => {
        const g = await run('git', ['-C', projectDir, 'status', '--porcelain', '--untracked-files=all'],
          { timeoutMs: 30_000 });
        return g.ok ? String(g.stdout ?? '') : null; // 非 git 工程返回 null：跳过登记，不判失败
      };
      const untrackedBefore = await gitSnapshot();
      // ★ P-209：`flutter create` 会用 SDK 自带版本**重写 pubspec.lock**（见 flutter_tools
      //   create.dart 的 _generatePubspecLock：JSON 形态、只含 SDK 包），上游已锁版本全部丢失。
      //   后果是阶段 4 的 S1 必须整图重新求解（实测 sidekick 4m12s），而且上游若靠 lock
      //   兜底一个 pubspec 约束本身解不出来的图，就直接判 build 失败 —— 那是我们造成的。
      //   修法：create 前快照 lock，create 后逐字节复原；新增的 ohos 适配包由 S1 增量求解。
      const lockBefore = doWrite ? await snapshotPubspecLock(projectDir) : null;
      const res = await run(flutter.path, ['create', '.', '--platforms', 'ohos'], {
        cwd: projectDir, timeoutMs: 120_000,
      });
      const lockRestored = await restorePubspecLock(projectDir, lockBefore);
      evidence.push(evidenceFromRun(res, { maxLines: 8 }));

      // 超时/失败后复核骨架完整性：不靠退出码单独下结论
      const skeletonOk = await hasOhosSkeleton(ohosDir);

      // flutter create 补齐的默认文件（实测 test/widget_test.dart）必须登记，
      // 否则干净树上被记成人工修复。只收 test/ 与 web/ —— 这两个目录只可能来自模板；
      // ohos/ 与 pubspec.lock 等由既有生成物规则处理，不在这里扩大归因面。
      if (doWrite && (res.code === 0 || skeletonOk) && untrackedBefore != null) {
        const untrackedAfter = await gitSnapshot();
        if (untrackedAfter != null) {
          const created = newUntrackedPaths(untrackedBefore, untrackedAfter)
            .filter((p) => p.startsWith('test/') || p.startsWith('web/'));
          const entries = [];
          for (const rel of created) {
            const txt = await readFile(path.join(projectDir, rel), 'utf8').catch(() => null);
            if (txt == null) continue;
            entries.push({
              path: rel,
              by: 'patch_ohos/flutter-create',
              reason: 'flutter create 补默认脚手架文件',
              sha256: createHash('sha256').update(txt, 'utf8').digest('hex'),
            });
          }
          if (entries.length) {
            await recordProvenance(projectDir, outDir, entries);
            evidence.push(`flutter create 补默认文件登记：${entries.map((e) => e.path).join(', ')}`);
          }
        }
      }

      const lockNote = lockRestored
        ? '；已复原上游 pubspec.lock（create 会用 SDK 骨架覆写它）'
        : (lockBefore != null ? '；pubspec.lock 未被 create 改动' : '');
      if (lockRestored) {
        evidence.push('pubspec.lock 复原：create 前后内容不同 → 已写回上游已锁版本（S1 只需增量求解）');
      } else if (lockBefore != null) {
        evidence.push('pubspec.lock 复核：create 前后逐字节相同，上游锁定未被破坏');
      }
      // ★ 退出码 0 不代表骨架完整（P-231）：必须同时看必需文件复核结果，
      //   否则"create 成功但模板少文件"会一路绿灯到阶段 4 才炸。
      if (res.code === 0 && skeletonOk) {
        scaffoldPath = 'flutter-create';
        steps.push({ step: 'scaffold', action: 'flutter create . --platforms ohos', ok: true, detail: `由 flutter 工具生成，版本自洽${lockNote}` });
      } else if (skeletonOk) {
        // ★ 关键分支：骨架已建成，只是 flutter 自己在收尾的 pub 阶段没退出来。
        //   这**不是**失败，判失败会让每个弱网环境都误判，进而降级到内置模板 ——
        //   而降级模板恰恰是我们想避免的（会与 SDK 版本漂移）。
        scaffoldPath = 'flutter-create';
        steps.push({
          step: 'scaffold',
          action: 'flutter create . --platforms ohos（超时但骨架已建成）',
          ok: true,
          detail: `flutter 未正常退出（exit=${res.code}${res.timedOut ? ',超时' : ''}），但 ohos/ 骨架已完整生成。`
            + '卡住的是它在收尾阶段触发的 pub 解析，属网络问题；'
            + `骨架产物可用，pub 依赖留待阶段 4 的 build.mjs 单独验证${lockNote}。`,
        });
        evidence.push('骨架完整性复核：通过（必需文件齐备）');
      } else {
        scaffoldPath = 'builtin-template';
        const skeletonNow = await inspectOhosSkeleton(ohosDir);
        steps.push({
          step: 'scaffold', action: 'fallback', ok: false,
          detail: `flutter create ${res.code === 0 ? '退出码 0 但' : '失败（exit=' + res.code + (res.timedOut ? ',超时' : '') + '）且'}骨架不完整，降级到内置模板`,
          ...(skeletonNow.missing.length ? { missing: skeletonNow.missing } : {}),
        });
      }
    } else {
      scaffoldPath = 'builtin-template';
      steps.push({ step: 'scaffold', action: 'fallback', detail: '未找到 flutter，降级到内置模板' });
    }

    if (scaffoldPath === 'builtin-template' && doWrite) {
      // 降级路径：只用能保证正确的最小集
      const vars = { bundleName, projectName, compatibleSdkVersion: compatibleSdkVersion ?? '5.0.0(12)' };
      const written = [];
      for (const [rel, render] of Object.entries(TEMPLATES)) {
        const full = path.join(ohosDir, rel);
        if ((await exists(full)) && !force) continue;
        await ensureDir(path.dirname(full));
        await writeFile(full, render(vars), 'utf8');
        written.push(rel);
      }
      // ★ 写完必须回读复核：降级路径最容易"报告说 ok、实际缺文件"。
      const skeletonAfter = await inspectOhosSkeleton(ohosDir);
      steps.push({
        step: 'scaffold-files',
        action: 'builtin-template',
        ok: skeletonAfter.ok,
        written,
        // ★ 必须说清降级的代价，不能让用户以为骨架完整
        caveat: '内置模板等价于"能构建的最小集"：含占位图标（1×1 PNG）、含 hvigor 配置，'
          + '但**不含** ohosTest 测试工程与多语言资源。'
          + '建议后续在有 flutter 工具的机器上重跑一次拿到官方骨架。'
          + (skeletonAfter.ok ? '' : ` 回读复核仍缺：${skeletonAfter.missing.join(', ')}`),
        ...(skeletonAfter.ok ? {} : { missing: skeletonAfter.missing }),
      });
    }
  }

  // ── 步骤 3：compatibleSdkVersion 校准 ──
  // 无论哪条路径生成，都要按 sdk-pkg.json 校准 —— 官方模板里写死 26.0.0 可能与本机不符
  const bpPath = path.join(ohosDir, 'build-profile.json5');
  if (compatibleSdkVersion && await exists(bpPath)) {
    const bpText = await readText(bpPath);
    // ★ 必须兼容 JSON5 的三种写法，不能只认 "key": "value"。
    //   实测：`devecocli signature generate` 会把整个 build-profile.json5
    //   重写成 **无引号键 + 单引号值**（`compatibleSdkVersion: '26.0.0',`）。
    //   而本脚本原来的正则只匹配双引号形态 → `current` 恒为 null，
    //   于是走"需要 patch"分支、`.replace` 又匹配不到、文件一字未改，
    //   却仍然在报告里写 `action: patched`。
    //   **这是最坏的一种缺陷：报告说改了，实际没改。**
    //   所以读写两侧都改用同一套宽松正则，并且下面用"回读校验"兜底。
    const VER_RE = (key) => new RegExp(
      `(['"]?${key}['"]?\\s*:\\s*)(['"])([^'"]*)\\2`,
    );
    const readVer = (key) => bpText.match(VER_RE(key))?.[3] ?? null;
    const current = readVer('compatibleSdkVersion');
    // ★ 这里**不能**再"统一成一种形态"。第一版注释写的是
    //   "统一写 `26.0.0(26)` 形态，hvigor 两者都接受" —— 这句是错的，
    //   实测直接 BUILD FAILED：
    //     hvigor ERROR: api version parameter is illegal!
    //   原因见 shared/utils.formatSdkVersion：API≥26 起 DevEco 把版本串从
    //   `5.0.5(17)` 改成了纯点分 `26.0.0`，带括号会被 oldVersionReg 从第 2 个
    //   字符起匹配，major 被截成单位数，随后 new ApiVersion() 抛异常。
    //   所以档位判断只能落在 formatSdkVersion 里一处，这里原样使用。
    const normalized = compatibleSdkVersion;
    if (current !== normalized) {
      let patched = bpText;
      if (doWrite) {
        for (const key of ['compatibleSdkVersion', 'targetSdkVersion']) {
          const re = VER_RE(key);
          if (re.test(patched)) {
            // 保留原有的引号风格（单引号文件就继续用单引号），避免整文件风格突变
            patched = patched.replace(re, (_m, head, q) => `${head}${q}${normalized}${q}`);
          }
        }
        await writeFile(bpPath, patched, 'utf8');
      }
      // ★ 回读校验：写完之后必须能从磁盘读回目标值，
      //   否则"已修改"这个结论就是编的。
      const afterText = doWrite ? await readText(bpPath) : patched;
      const wrote = doWrite
        ? (afterText?.match(VER_RE('compatibleSdkVersion'))?.[3] ?? null) === normalized
        : true;
      if (doWrite && !wrote) {
        steps.push({
          step: 'compatibleSdkVersion',
          action: 'failed',
          from: current,
          to: normalized,
          detail: '写入后回读不一致 —— 正则与实际文件格式不匹配，版本字段未被修改。',
        });
        versionWarnings.push('compatibleSdkVersion 写入失败：回读值与目标值不一致，构建很可能仍会报 api version illegal。');
      } else {
        steps.push({
          step: 'compatibleSdkVersion',
          action: doWrite ? 'patched' : 'would-patch',
          from: current,
          to: normalized,
          detail: `依据 ${sdkEvidence?.picked}（${sdkEvidence?.displayName}）。此字段不可猜——实测三种猜法三种报错：18 cannot be lower than 24 / 00303083 / 通过`,
        });
      }
    } else {
      steps.push({ step: 'compatibleSdkVersion', action: 'skip', detail: `已是 ${normalized}` });
    }
  }

  // ── 步骤 4：权限 + reason 资源 ──
  const permList = [...permissions].sort();
  let permResult = { added: [], reasonKeys: [] };
  if (permList.length) {
    const moduleJsonPath = path.join(ohosDir, 'entry', 'src', 'main', 'module.json5');
    const moduleJson = await readText(moduleJsonPath);
    if (moduleJson != null) {
      const merged = mergePermissions(moduleJson, permList);
      permResult = { added: merged.added, reasonKeys: merged.reasonKeys };
      if (merged.error) {
        // 结构自检没过：一个字都不写，直接判失败并说清是哪一步
        steps.push({ step: 'permissions', action: 'failed', added: [], detail: merged.error });
        versionWarnings.push(merged.error);
      } else if (doWrite && merged.added.length) {
        await writeFile(moduleJsonPath, merged.text, 'utf8');
        // reason 资源写三语言
        const langs = ['base', 'zh_CN', 'en_US'];
        const strWritten = {};
        for (const lang of langs) {
          const strPath = path.join(ohosDir, 'entry', 'src', 'main', 'resources', lang, 'element', 'string.json');
          const existingText = await readText(strPath);
          const r = mergeStringResources(existingText, merged.reasonKeys);
          if (r.added?.length) {
            await ensureDir(path.dirname(strPath));
            await writeFile(strPath, r.text, 'utf8');
            strWritten[lang] = r.added;
          }
        }
        steps.push({
          step: 'permissions',
          action: 'patched',
          added: merged.added,
          reasonResources: strWritten,
          detail: 'reason 用 $string:xxx_reason 引用，不内联中文（内联会导致构建期 "Cannot find resource"）',
        });
      } else {
        steps.push({ step: 'permissions', action: merged.added.length ? 'would-patch' : 'skip', added: merged.added, detail: merged.added.length ? '' : '全部已声明' });
      }
    } else {
      steps.push({ step: 'permissions', action: 'skip', detail: `module.json5 不存在（${moduleJsonPath}）` });
    }
  }

  // ── 步骤 5：har 归集（先归集，再校验）──
  // build.mjs S2 把 ohos/har/flutter.har 当硬前置；接线阶段不补，
  // 真实项目第一次跑全链就会在 S2 断，而 Gate3 却还写着"har 为空是正常的"。
  const harTarget = harTargetPath(ohosDir);
  const flutterForHar = await resolveFlutter({ cwd: projectDir }).catch(() => null);
  const harSources = flutterHarCandidates(flutterForHar?.path ?? null, 'release');
  let harSource = null;
  for (const c of harSources) {
    if (await isFile(c)) { harSource = c; break; }
  }
  let harCollection;
  if (await isFile(harTarget)) {
    // ★ 工程里已有的 har 可能来自另一版 Flutter（实测 l1_ollama：3.47 留下的
    //   har 与 3.50 的插件不兼容，报 “has no exported member 'MessageHandler'”）。
    //   SDK 侧有同名 har 时比较内容；不同则替换，并把旧文件备份到
    //   .flutter-ohos/backups/，不静默丢掉上一版资产。
    const sdkDigest = harSource ? await fileDigest(harSource) : null;
    const targetDigest = await fileDigest(harTarget);
    const beforeApi = await readHarRequiredApi(harTarget);
    const action = harReconcileAction({ sdkDigest, targetDigest, doWrite });
    if (action === 'replaced-stale') {
      const backupDir = path.join(projectDir, '.flutter-ohos', 'backups');
      await ensureDir(backupDir);
      const backup = path.join(backupDir, `flutter.har.${Date.now()}.bak`);
      await copyFile(harTarget, backup);
      await copyFile(harSource, harTarget);
      harCollection = {
        action: 'replaced-stale',
        source: harSource,
        target: harTarget,
        backup,
        before: { sha256: targetDigest, api: beforeApi },
        after: { sha256: sdkDigest, api: await readHarRequiredApi(harSource) },
      };
      evidence.push(`har 替换：工程内旧 ${targetDigest.slice(0, 12)} → SDK ${sdkDigest.slice(0, 12)}（备份 ${backup}）`);
    } else if (action === 'would-replace') {
      harCollection = { action: 'would-replace', source: harSource, target: harTarget, detail: '工程内 har 与当前 SDK 不一致，加 --write 替换' };
    } else {
      harCollection = { action: 'already-present', detail: harTarget, sha256: targetDigest };
    }
  } else if (harSource) {
    if (doWrite) {
      await ensureDir(path.dirname(harTarget));
      await copyFile(harSource, harTarget);
      harCollection = { action: 'copied', source: harSource, target: harTarget, ok: true };
      evidence.push(`har 归集：${harSource} → ${harTarget}`);
    } else {
      harCollection = { action: 'would-copy', source: harSource, target: harTarget };
    }
  } else {
    // 找不到就明说找不到 —— 不把"没归集"伪装成"阶段 4 再补"
    harCollection = {
      action: 'unresolved',
      detail: `SDK engine 下未找到 flutter.har（候选 ${harSources.length} 个）；build.mjs S2 会拦截`,
      ok: false,
    };
  }
  steps.push({ step: 'har-collection', ...harCollection });

  // ── 步骤 5b：bundleName schema 复核与修复 ──
  // 已存在的 ohos/ 配置（真实开源项目遗留）可能带非法 bundleName（仅 2 段），
  // 它绕过 toBundleName、留到 S4 才被 hvigor 拦下。这里主动修掉。
  const bundleRepair = await repairAppScopeBundleName(ohosDir, projectName, { doWrite });
  if (bundleRepair.bundleName) bundleName = bundleRepair.bundleName;
  else if (bundleRepair.after) bundleName = bundleRepair.after;
  steps.push({ step: 'bundleName', ...bundleRepair });

  const harCheck = await checkHarCollected(ohosDir, expectedPlugins);

  // ── 步骤 6：签名前置 ──
  const hdc = await resolveTool('hdc', { cwd: projectDir }).catch(() => null);
  const signing = await checkSigningPrereq({ projectDir, hdc });

  // ── Gate 3 判定 ──
  // ★ 闸门只卡"骨架与签名前置"，不卡 har —— 首次跑时 har 必然还没有，
  //   那是 flutter precache --ohos / 首次 flutter build hap 的产物，属于阶段 4。
  //   卡在这里会让流程死锁：patch 等 har → har 等 build → build 又排在 patch 之后。
  //   实测复现：新装 3.47.9-ohos-1.0.0 + flutter create 出来的工程 → har=unresolved，Gate3=false。
  const hardFailures = computeGateHardFailures({
    signingChecks: signing.checks,
    scaffoldPath,
    compatibleSdkVersion,
    versionBlocker,
  });

  const payload = {
    schema: 'flutter-ohos-expert/patch-ohos@1',
    ok: true,
    generatedAt: new Date().toISOString(),
    projectDir,
    projectName,
    bundleName,
    scaffoldPath,
    dryRun: !doWrite,
    sdk: sdkEvidence,
    steps,
    permissions: permResult,
    // 构建日志里出现过的权限需求。已声明的标 declared=true，其余需人工判断是否加。
    permissionHints: [...permissionHints.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([permission, count]) => ({
        permission,
        count,
        declared: permResult.added.includes(permission),
      })),
    harCollection: harCheck,
    harCollectionStep: harCollection,
    signing,
    evidence,
    gate: {
      id: 'Gate3(scaffold)',
      name: '脚手架',
      open: hardFailures.length === 0,
      reason: hardFailures.length ? hardFailures.join('；') : '骨架合法 + 版本自洽 + 签名前置就绪',
      nextAction: hardFailures.length
        ? '按 steps / signing.checks 的 detail 修复；签名问题优先用 DevEco Studio 保存一次 Signing Configs'
        : (harCollection.action === 'unresolved'
          ? '先执行 flutter precache --ohos 补齐 engine 产物（实测约 8s），再进入阶段 3'
          : '进入阶段 3：node scripts/build_api_index.mjs 然后 node scripts/gen_bridge.mjs'),
      note: harCollection.action === 'unresolved'
        ? '新装 SDK 尚未下载 engine 产物（flutter.har）：执行 flutter precache --ohos 或首次 flutter build hap 会自动补齐；不阻塞脚手架，S2 在构建后校验'
        : `har 归集在接线阶段完成（${harCollection.action}）；S2 以它为硬前置，不再留到阶段 4`,
    },
    warnings: [
      ...versionWarnings,
      ...(scaffoldPath === 'builtin-template'
        ? ['使用了内置降级模板：不含图标二进制 / ohosTest / hvigor-config.json5。建议在装有 flutter 工具的机器上重跑以获取官方骨架。']
        : []),
      ...(harCollection.action === 'unresolved'
        ? ['新装 Flutter SDK 不自带 flutter.har：先执行 `flutter precache --ohos`（实测 8s 补齐 6 个变体），否则 build.mjs S2 会拦截。']
        : []),
      ...(harRequiredApi == null
        ? [`当前 Flutter（${flutterForVersion?.source ?? 'unknown'}，${flutterForVersion?.path ?? '未解析'}）下读不到 flutter.har：compatibleSdkVersion 只能按候选最低 API 选择（本次 ${compatibleSdkVersion ?? '未知'}）。请确认每条命令的 PATH 都指向目标 Flutter（宿主可能每次工具调用都是新 shell），或执行 flutter precache --ohos 后重跑。`]
        : []),
      ...(harCheck.open ? [] : [`har 归集仍有 ${harCheck.checks.filter((c) => !c.pass).length} 项未通过（本轮动作：${harCollection.action}）；S2 会拦截，需按 steps.har-collection 修完再构建。`]),
      // ★ 真实项目遗留的非法 bundleName 会被静默带到 S4 才炸（hvigor 00303038）。
      //   修复了就必须喊出来，并说明原值为什么不行。
      ...(bundleRepair.action === 'repaired' || bundleRepair.action === 'would-repair'
        ? [`AppScope/app.json5 的 bundleName 原值为 ${bundleRepair.before ?? '?'}（仅 2 段，不满足鸿蒙 ≥3 段反向域名 schema），${bundleRepair.action === 'repaired' ? `已修复为 ${bundleRepair.after}` : `预览将修复为 ${bundleRepair.after}`}。该非法值若不被修，S4 会报 hvigor 00303038 Schema validate failed。`,]
        : []),
      // ★ 缺权限是"构建全绿、运行必炸"的典型：不报错，只是功能永久挂起。
      //   所以有提示就必须喊出来，而且要指明"这是提示不是自动加"。
      ...(() => {
        const missing = [...permissionHints.keys()].filter((p) => !permResult.added.includes(p));
        return missing.length
          ? [`构建日志提示以下权限被 ArkTS 代码使用但未声明：${missing.join('、')}。`
            + '其中框架（flutter_ohos 核心）的可选权限（如 PRIVACY_WINDOW / READ_PASTEBOARD）不必加，'
            + '但插件实际调用的（如 GET_NETWORK_INFO）必须加，否则运行时表现为 Promise 永久挂起、日志无报错。'
            + '确认后把要加的写进 migration-plan.json 的 packages[].permissions 再跑一次。']
          : [];
      })(),
    ].filter(Boolean),
  };

  await writeJson(path.join(outDir, ARTIFACTS.migrationPlan.replace('.json', '') + '-scaffold.json'), payload);
  await emit(payload, { outPath: path.join(outDir, 'scaffold-report.json'), exitCode: 0 });
}

// ─────────────────────────────────────────────────────────────
// 六、纯函数自检
// ─────────────────────────────────────────────────────────────

/**
 * SDK engine 里的 flutter.har 候选位置。
 *
 * 实测背景：真实基准项目走 `flutter create . --platforms ohos` 后，
 * `ohos/har/` 是空的、`oh-package.json5` 的 dependencies 也是空的；
 * 而 build.mjs 的 S2 把 `ohos/har/flutter.har` 当硬前置，于是全链在 S2 就断。
 * 之前 9 轮自造对照工程都由外部脚手架偷偷补了 har，把这个洞盖住了。
 * har 属于接线资产，就该由 patch_ohos --write 自己归集。
 */
export function flutterHarCandidates(flutterBinPath, mode = 'release') {
  if (!flutterBinPath) return [];
  // <sdk>/bin/flutter → <sdk>
  const sdk = path.resolve(path.dirname(path.dirname(flutterBinPath)));
  const engine = path.join(sdk, 'bin', 'cache', 'artifacts', 'engine');
  const m = ['debug', 'profile', 'release'].includes(mode) ? mode : 'release';
  return [
    path.join(engine, `ohos-arm64-${m}`, 'flutter.har'),
    path.join(engine, `ohos-x64-${m}`, 'flutter.har'),
  ];
}

export function harTargetPath(ohosDir) {
  return path.join(ohosDir, 'har', 'flutter.har');
}

/**
 * 从多份 har 探针里取最高要求 API（纯函数，便于负向单测）。
 * null / 非数字一律忽略；空集合返回 null（不猜）。
 */
/**
 * 选出参与 `compatibleSdkVersion` 下限计算的 har 探针（纯函数）。
 *
 * ★ 评审 P3：工程内旧 har 稍后会被 SDK har 替换（步骤 5），先把它算进下限会出现
 *   "替换后明明可用，却在选 SDK 时被旧 har 的 API 24 拦下"。
 *   规则：SDK 侧能读到 API → 只用 SDK 探针；SDK 侧一份都读不到 → 用工程 har 兜底。
 */
export function selectHarProbesForLimit(sdkProbes = [], projectProbes = []) {
  const usable = (list) => (Array.isArray(list) ? list.filter((p) => p?.api != null) : []);
  const sdk = usable(sdkProbes);
  return sdk.length ? sdk : usable(projectProbes);
}

export function maxRequiredApi(probes = []) {
  const apis = probes
    .map((p) => (typeof p === 'number' ? p : p?.api))
    .filter((v) => v != null && Number.isFinite(Number(v)))
    .map((v) => Number(v));
  return apis.length ? Math.max(...apis) : null;
}

/**
 * 工程内已有 har 与 SDK har 的处置（纯函数，便于负向单测）。
 * - 目标不存在且 SDK 有 → copied / would-copy（由调用方在 else 分支处理）
 * - 目标存在且内容相同 / SDK 缺失 → already-present（不得误删）
 * - 内容不同 → replaced-stale / would-replace（必须换成本版 SDK 的 har）
 */
export function harReconcileAction({ sdkDigest = null, targetDigest = null, doWrite = false } = {}) {
  if (!targetDigest) return sdkDigest ? (doWrite ? 'copied' : 'would-copy') : 'unresolved';
  if (!sdkDigest || sdkDigest === targetDigest) return 'already-present';
  return doWrite ? 'replaced-stale' : 'would-replace';
}

/** 文件 sha256；读不到返回 null（不猜）。 */
export async function fileDigest(p) {
  try {
    return createHash('sha256').update(await readFile(p)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * 读取 Flutter engine har 实际编译要求的 API 版本（实跑 l1_ollama 撞出）。
 *
 * har 是 gzip tar，package/oh-package.json5 里的 "compatibleSdkVersion":24 以明文
 * 嵌在 gunzip 后的 tar 流里，无需解析 tar 头。这是 embedding 的**硬下限**：
 * 工程 compatibleSdkVersion 低于它，hvigor 必报 00306004，与"最低支持版本"取最低
 * 的直觉相反——正确下限是 max(候选 SDK 最低 API, har 要求 API)。
 *
 * @returns {Promise<number|null>} 读不到返回 null（不猜，交由构建验证）
 */
export async function readHarRequiredApi(harPath) {
  if (!harPath || !(await isFile(harPath))) return null;
  try {
    const gz = await readFile(harPath);
    const tarText = zlib.gunzipSync(gz).toString('latin1');
    const m = tarText.match(/"compatibleSdkVersion"\s*:\s*"?(\d+)"?/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export async function runPatchSelfTest() {
  const cases = [];

  // P1 bundleName 必须含点
  {
    const r = toBundleName('sample_app');
    cases.push({ id: 'P1', name: 'bundleName 必须含点（鸿蒙要求）', pass: r.includes('.'), got: r });
  }

  // P2 已有 bundleName 时不重复加前缀
  {
    const r = toBundleName('sample_app', 'com.acme.demo');
    cases.push({ id: 'P2', name: '显式指定 bundleName 时原样使用', pass: r === 'com.acme.demo', got: r });
  }

  // P3 权限 reason key 生成
  {
    const k = permissionReasonKey('ohos.permission.CAMERA');
    cases.push({ id: 'P3', name: 'permission → reason key', pass: k === 'camera_reason', got: k });
  }

  // P4 ★ 权限合并必须保留已有项，不能被覆盖掉
  {
    const before = `{
  "module": {
    "requestPermissions": [
      { "name": "ohos.permission.INTERNET" }
    ]
  }
}`;
    const r = mergePermissions(before, ['ohos.permission.CAMERA']);
    const kept = r.text.includes('ohos.permission.INTERNET');
    const added = r.text.includes('ohos.permission.CAMERA');
    cases.push({
      id: 'P4',
      name: '合并权限时保留已有项（覆盖会导致已有功能失效，极难归因）',
      pass: kept && added && r.added.length === 1,
      got: `kept=${kept} added=${added} addedCount=${r.added.length}`,
    });
  }

  // P5 重复权限不得重复追加（幂等）
  {
    const doc = `{"module":{"requestPermissions":[{"name":"ohos.permission.CAMERA"}]}}`;
    const r = mergePermissions(doc, ['ohos.permission.CAMERA']);
    cases.push({ id: 'P5', name: '权限合并幂等（已声明的不重复加）', pass: r.added.length === 0, got: JSON.stringify(r.added) });
  }

  // P6 reason 资源写三语言且不覆盖已有键
  {
    const existing = `{"string":[{"name":"app_name","value":"demo"}]}`;
    const r = mergeStringResources(existing, [{ key: 'camera_reason', text: '用于拍照' }]);
    const parsed = JSON.parse(r.text);
    const ok = parsed.string.some((s) => s.name === 'app_name')
      && parsed.string.some((s) => s.name === 'camera_reason');
    cases.push({ id: 'P6', name: 'string 资源合并保留已有键', pass: ok, got: `${parsed.string.length} 个键` });
  }

  // P7 没有 requestPermissions 字段时能插入
  {
    const doc = `{"module":{"name":"entry","type":"entry"}}`;
    const r = mergePermissions(doc, ['ohos.permission.VIBRATE']);
    cases.push({
      id: 'P7',
      name: '无 requestPermissions 字段时能插入',
      pass: r.text.includes('requestPermissions') && r.text.includes('ohos.permission.VIBRATE'),
      got: r.added.join(','),
    });
  }

  // ── P8/P9：build-profile.json5 的版本字段替换必须兼容 JSON5 两种风格 ──
  // 这条来自实测：`devecocli signature generate` 会把整个文件重写成
  // **无引号键 + 单引号值**，而旧正则只认 `"key": "value"`，
  // 结果 from=null、.replace 无命中、文件未改，报告却写 patched。
  // 判据：两种风格都必须被认出来并替换掉，且不能破坏其它行。
  {
    const VER_RE = (key) => new RegExp(`(['"]?${key}['"]?\\s*:\\s*)(['"])([^'"]*)\\2`);
    const styleA = `{\n  app: {\n    products: [{ compatibleSdkVersion: '5.0.5(17)', targetSdkVersion: '5.0.5(17)' }]\n  }\n}`;
    const styleB = `{\n  "app": {\n    "products": [{ "compatibleSdkVersion": "5.0.5(17)", "targetSdkVersion": "5.0.5(17)" }]\n  }\n}`;
    const patchAll = (text, v) => {
      let out = text;
      for (const k of ['compatibleSdkVersion', 'targetSdkVersion']) {
        const re = VER_RE(k);
        if (re.test(out)) out = out.replace(re, (_m, head, q) => `${head}${q}${v}${q}`);
      }
      return out;
    };
    cases.push({
      id: 'P8',
      name: 'JSON5（无引号键 + 单引号值）也能读出并替换版本字段',
      pass: (styleA.match(VER_RE('compatibleSdkVersion'))?.[3] === '5.0.5(17)')
        && (patchAll(styleA, '26.0.0').match(VER_RE('compatibleSdkVersion'))?.[3] === '26.0.0'),
      got: patchAll(styleA, '26.0.0').match(VER_RE('compatibleSdkVersion'))?.[3] ?? null,
    });
    cases.push({
      id: 'P9',
      name: '标准 JSON（双引号）同样有效，且引号风格保持不变',
      pass: (patchAll(styleB, '26.0.0').match(VER_RE('compatibleSdkVersion'))?.[3] === '26.0.0')
        && /"compatibleSdkVersion":\s*"26\.0\.0"/.test(patchAll(styleB, '26.0.0')),
      got: patchAll(styleB, '26.0.0').match(/compatibleSdkVersion[^,]*/)?.[0] ?? null,
    });
  }

  // ── P10：从构建日志提取权限提示（含 ANSI 颜色码的场景）──
  // 实测日志长这样（带转义）：
  //   "\x1b[33m384 WARN: \x1b[33m...ets:49:40\n To use this API, you need to apply
  //    for the permissions: ohos.permission.GET_NETWORK_INFO\x1b[39m"
  // 不去 ANSI 会导致正则被打断，所以必须先剥色再匹配。
  {
    const log = '\x1b[33m384 WARN: ArkTS:WARN File: /x/ConnectivityPlusOhosPlugin.ets:49:40\n'
      + ' To use this API, you need to apply for the permissions: ohos.permission.GET_NETWORK_INFO\x1b[39m\n'
      + '\x1b[33m385 WARN: ...\n To use this API, you need to apply for the permissions: ohos.permission.VIBRATE\x1b[0m\n'
      + '\x1b[33m386 WARN: ...\n To use this API, you need to apply for the permissions: ohos.permission.GET_NETWORK_INFO\x1b[0m';
    const hints = extractPermissionHints(log);
    cases.push({
      id: 'P10',
      name: '从构建日志提取权限提示：去 ANSI 后能识别，且相同权限合并计数',
      pass: hints.get('ohos.permission.GET_NETWORK_INFO') === 2
        && hints.get('ohos.permission.VIBRATE') === 1
        && hints.size === 2,
      got: JSON.stringify([...hints.entries()]),
    });
  }

  // ── P11/P12/P13：requestPermissions 的定位必须用括号配对，不能用惰性正则 ──
  // 这条来自实测事故：权限条目里天生带嵌套数组 `"abilities": ["EntryAbility"]`，
  // 惰性正则 `\[([\s\S]*?)\]` 会停在 abilities 的那个 `]` 上，于是第二次追加权限时
  // 新条目被塞进 `["EntryAbility",` 后面，产物变成：
  //   "abilities": ["EntryAbility", { "name": "ohos.permission.GET_NETWORK_INFO", ...
  // hvigor 的报错是 `Schema validate failed: usedScene.abilities[1] must be string`，
  // 指向被写坏的那一位，完全看不出是 patch 脚本干的。
  // 判据：追加后整个文件仍能被 JSON.parse 解析，且原 abilities 数组长度不变。
  {
    const doc = JSON.stringify({
      module: {
        requestPermissions: [
          { name: 'ohos.permission.INTERNET' },
          {
            name: 'ohos.permission.CAMERA',
            reason: '$string:camera_reason',
            usedScene: { abilities: ['EntryAbility'], when: 'inuse' },
          },
        ],
      },
    }, null, 2);
    const r = mergePermissions(doc, ['ohos.permission.GET_NETWORK_INFO']);
    let ok = false;
    let got = '';
    try {
      const j = JSON.parse(r.text);
      const perms = j.module.requestPermissions;
      const cam = perms.find((p) => p.name === 'ohos.permission.CAMERA');
      ok = perms.length === 3
        && Array.isArray(cam?.usedScene?.abilities)
        && cam.usedScene.abilities.length === 1
        && cam.usedScene.abilities[0] === 'EntryAbility'
        && perms.some((p) => p.name === 'ohos.permission.GET_NETWORK_INFO');
      got = `perms=${perms.length} abilities=${JSON.stringify(cam?.usedScene?.abilities)}`;
    } catch (e) {
      got = `产物已损坏，JSON.parse 失败：${e.message}`;
    }
    cases.push({
      id: 'P11',
      name: '条目内含嵌套数组时，新权限必须追加在数组末尾而非插进 usedScene.abilities',
      pass: ok,
      got,
    });
  }

  // P12 幂等：连续两次合并，第二次不得改动任何字节
  {
    const doc = `{
  "module": {
    "requestPermissions": [
      { "name": "ohos.permission.INTERNET" },
      { "name": "ohos.permission.CAMERA", "usedScene": { "abilities": ["EntryAbility"] } }
    ]
  }
}`;
    const once = mergePermissions(doc, ['ohos.permission.VIBRATE']);
    const twice = mergePermissions(once.text, ['ohos.permission.VIBRATE']);
    cases.push({
      id: 'P12',
      name: '连续两次合并幂等（第二次 added 为空且文本零改动）',
      pass: once.added.length === 1 && twice.added.length === 0 && twice.text === once.text,
      got: `first=${once.added.length} second=${twice.added.length} same=${twice.text === once.text}`,
    });
  }

  // P13 结构已坏（数组不闭合）时必须拒绝写入，而不是在坏文件上继续拼字符串
  {
    const broken = `{"module":{"requestPermissions":[{"name":"ohos.permission.CAMERA"}`;
    const r = mergePermissions(broken, ['ohos.permission.VIBRATE']);
    cases.push({
      id: 'P13',
      name: '括号不配对时拒绝写入并给出 error（越修越烂比不修更糟）',
      pass: Boolean(r.error) && r.text === broken && r.added.length === 0,
      got: r.error ?? `无 error，text 被改成 ${r.text.length} 字符`,
    });
  }

  // ── P14–P16：har 归集前置（真实基准项目 S2 断裂暴露）──
  {
    const flutterBin = path.join(path.resolve('/opt/flutter'), 'bin', 'flutter');
    const c = flutterHarCandidates(flutterBin, 'release');
    cases.push({
      id: 'P14',
      name: 'release 模式优先取 ohos-arm64-release/flutter.har，并保留 x64 备选',
      pass: c.length === 2
        && c[0] === path.join(path.resolve('/opt/flutter'), 'bin', 'cache', 'artifacts', 'engine', 'ohos-arm64-release', 'flutter.har')
        && c[1].includes('ohos-x64-release'),
      got: JSON.stringify(c),
    });
  }
  {
    const flutterBin = path.join(path.resolve('/opt/flutter'), 'bin', 'flutter');
    const d = flutterHarCandidates(flutterBin, 'debug');
    const p = flutterHarCandidates(flutterBin, 'profile');
    const other = flutterHarCandidates(flutterBin, 'weird');
    cases.push({
      id: 'P15',
      name: 'debug/profile 目录随之切换，非法 mode 回落 release',
      pass: d[0].includes('ohos-arm64-debug') && p[0].includes('ohos-arm64-profile')
        && other[0].includes('ohos-arm64-release'),
      got: `${d[0]} | ${p[0]}`,
    });
  }
  {
    cases.push({
      id: 'P16',
      name: '解析不到 flutter 可执行文件时返回空候选，不许伪造 har 来源',
      pass: flutterHarCandidates(null).length === 0
        && flutterHarCandidates('').length === 0
        && harTargetPath(path.resolve('/tmp/app/ohos')) === path.join(path.resolve('/tmp/app/ohos'), 'har', 'flutter.har'),
      got: JSON.stringify(flutterHarCandidates(null)),
    });
  }

  // P17 ★ 2 段 bundleName 非法（实测：opensource.pikapika 被 hvigor 00303038 拦下）
  {
    cases.push({
      id: 'P17',
      name: '2 段 bundleName 不合法（鸿蒙要求 ≥3 段反向域名）',
      pass: isValidBundleName('opensource.pikapika') === false
        && isValidBundleName('com.example.foo') === true
        && isValidBundleName('com.opensource.pikapika') === true,
      got: `${isValidBundleName('opensource.pikapika')}/${isValidBundleName('com.example.foo')}`,
    });
  }

  // P18 ★ 无 override 时，2 段工程名必须补足到合法 3 段（不保留非法的 2 段）
  {
    const r = toBundleName('opensource.pikapika');
    cases.push({
      id: 'P18',
      name: 'toBundleName 对 2 段名兜底为合法 3 段',
      pass: isValidBundleName(r) && r.startsWith('com.example.'),
      got: r,
    });
  }

  // P19 ★ 普通工程名 → com.example.<name>
  {
    const r = toBundleName('pikapika');
    cases.push({
      id: 'P19',
      name: 'toBundleName 普通名产出 com.example.<name>',
      pass: r === 'com.example.pikapika' && isValidBundleName(r),
      got: r,
    });
  }

  // P20 ★ 显式 override 若是非法 2 段，也要兜底成合法值，不能原样放行
  {
    const r = toBundleName('pikapika', 'opensource.pikapika');
    cases.push({
      id: 'P20',
      name: 'override 非法 2 段时归一成有效值',
      pass: r === 'com.example.pikapika' && isValidBundleName(r),
      got: r,
    });
  }

  // P21 readHarRequiredApi：从 gzip har 里抠出 embedding 硬下限 API
  {
    const tmpHar = path.join(os.tmpdir(), `selftest-har-${process.pid}.gz`);
    const payload = Buffer.from('xxx "compatibleSdkVersion":24, yyy', 'latin1');
    await writeFile(tmpHar, zlib.gzipSync(payload));
    const got = await readHarRequiredApi(tmpHar);
    await rm(tmpHar, { force: true });
    cases.push({
      id: 'P21',
      name: 'gzip har 必须读出 embedding 要求的 API 24',
      pass: got === 24,
      got: String(got),
    });
  }

  // P22 负向：文件不存在 / 无该字段都返回 null，不许猜
  {
    const missing = await readHarRequiredApi(path.join(os.tmpdir(), 'no-such-har-xyz.gz'));
    const tmpHar = path.join(os.tmpdir(), `selftest-har-empty-${process.pid}.gz`);
    await writeFile(tmpHar, zlib.gzipSync(Buffer.from('no api here')));
    const empty = await readHarRequiredApi(tmpHar);
    await rm(tmpHar, { force: true });
    cases.push({
      id: 'P22',
      name: 'har 缺失或抠不到 API 时必须返回 null（不猜）',
      pass: missing === null && empty === null,
      got: `missing=${missing} empty=${empty}`,
    });
  }

  // P23 ensurePubspecDependency 追加新依赖到 dependencies 段
  {
    const base = 'name: demo\n\ndependencies:\n  foo: 1.0.0\n';
    const r = ensurePubspecDependency(base, 'shared_preferences_ohos', '2.2.0');
    const ok = r.changed
      && /^  shared_preferences_ohos: 2\.2\.0$/m.test(r.text)
      && r.text.includes('  foo: 1.0.0');
    cases.push({ id: 'P23', name: '新依赖被正确插入且保留原有依赖', pass: ok, got: r.text });
  }

  // P24 负向：已存在同名依赖时幂等，不产生重复行
  {
    const base = 'dependencies:\n  shared_preferences_ohos: 2.2.0\n';
    const r = ensurePubspecDependency(base, 'shared_preferences_ohos', '2.2.0');
    const count = (r.text.match(/shared_preferences_ohos/g) || []).length;
    cases.push({ id: 'P24', name: '依赖已存在时不重复写入（幂等）', pass: !r.changed && count === 1, got: `changed=${r.changed} count=${count}` });
  }

  // P24b 4 空格缩进的 pubspec：插入必须跟随 4 空格，否则 YAML 把下一行当嵌套映射
  {
    const base = 'name: demo\ndependencies:\n    flutter:\n        sdk: flutter\n    foo: ^1.0.0\n';
    const r = ensurePubspecDependency(base, 'path_provider_ohos', '2.2.1');
    const again = ensurePubspecDependency(r.text, 'path_provider_ohos', '2.2.1');
    const lines = r.text.split('\n');
    const ok = r.changed
      && lines.includes('    path_provider_ohos: 2.2.1')
      && !lines.includes('  path_provider_ohos: 2.2.1')
      && lines.includes('    flutter:')
      && r.line === '    path_provider_ohos: 2.2.1'
      && again.changed === false;
    cases.push({ id: 'P24b', name: '4 空格缩进的 pubspec 注入依赖必须沿用 4 空格（负向：2 空格会破坏 YAML）', pass: ok, got: r.text });
  }

  // P24c dependency_overrides 注入同样跟随原文件缩进
  {
    const base = 'dependency_overrides:\n    foo: 1.0.0\n\nflutter:\n';
    const r = ensureDependencyOverride(base, 'bar', '2.0.0');
    const ok = r.changed && /^    bar: 2\.0\.0$/m.test(r.text) && !/^  bar:/m.test(r.text);
    cases.push({ id: 'P24c', name: 'dependency_overrides 注入跟随原文件缩进（负向：不得写成 2 空格）', pass: ok, got: r.text });
  }

  // P25 collectT0PubspecDeps：只收 T0 + patch-main-pubspec，且去重
  {
    const triage = {
      packages: [
        { package: 'shared_preferences', type: 'T0', actions: [{ op: 'patch-main-pubspec', dependency: 'shared_preferences_ohos', version: '2.2.0' }] },
        { package: 'shared_preferences', type: 'T0', actions: [{ op: 'patch-main-pubspec', dependency: 'shared_preferences_ohos', version: '2.2.0' }] },
        { package: 'some_t2', type: 'T2', actions: [{ op: 'patch-main-pubspec', dependency: 'should_not_collect', version: '1.0.0' }] },
        { package: 'other_t0', type: 'T0', actions: [{ op: 'other-op', dependency: 'x', version: '1.0.0' }] },
      ],
    };
    const deps = collectT0PubspecDeps(triage);
    const ok = deps.length === 1 && deps[0].dependency === 'shared_preferences_ohos' && deps[0].source === 'shared_preferences';
    cases.push({ id: 'P25', name: 'T0 依赖提取：过滤非 T0/其它 op 且去重', pass: ok, got: JSON.stringify(deps) });
  }

  // P26 provenance 追加必须幂等：同一 (path, by) 重复登记不产生第二条
  {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'foa-prov-'));
    const e = [{ path: 'pubspec.yaml', by: 'patch_ohos/t0-ohos-deps', reason: '注入依赖', allowedAdds: ['  a: 1.0.0'] }];
    const r1 = await recordProvenance(tmp, '.flutter-ohos', e);
    const r2 = await recordProvenance(tmp, '.flutter-ohos', [{ ...e[0], allowedAdds: ['  b: 2.0.0'] }]);
    const prov = (await readJson(path.join(tmp, '.flutter-ohos/provenance.json'))).value;
    const allows = prov.written[0]?.allowedAdds ?? [];
    const pass = r1.added.length === 1 && r2.added.length === 0 && prov.written.length === 1
      && allows.length === 2 && allows.includes('  a: 1.0.0') && allows.includes('  b: 2.0.0');
    cases.push({ id: 'P26', name: 'provenance 重复登记幂等，且 allowedAdds 增量合并', pass, got: `first=${r1.added.length} second=${r2.added.length} total=${prov.written.length} allows=${JSON.stringify(allows)}` });
    await rm(tmp, { recursive: true, force: true });
  }

  // ── P27/P28：Gate3 不得因"新装 SDK 还没有 har"而死锁 ──
  // 实测复现：新装 3.47.9-ohos SDK + flutter create → SDK 下无 flutter.har；
  // 旧实现把它列为硬失败，于是 patch 等 har、har 等 build、build 又排在 patch 之后。
  {
    const f = computeGateHardFailures({
      signingChecks: [],
      scaffoldPath: '/x/ohos',
      compatibleSdkVersion: '26.0.0',
    });
    cases.push({
      id: 'P27',
      name: '正向：har 尚未下载不得单独关闭 Gate3（从零安装不得死锁）',
      pass: f.length === 0,
      got: JSON.stringify(f),
    });
  }
  {
    const f = computeGateHardFailures({
      signingChecks: [{ id: 'S1', name: '签名材料', pass: false }],
      scaffoldPath: '/x/ohos',
      compatibleSdkVersion: '26.0.0',
    });
    cases.push({
      id: 'P28',
      name: '负向：签名前置失败仍必须关闭 Gate3（放宽 har 不能顺带放过真错误）',
      pass: f.length === 1 && f[0].includes('签名前置 S1'),
      got: JSON.stringify(f),
    });
  }

  // P29 simple_icons 14.x → 16.23.0：只改版本约束，保留其它依赖
  {
    const base = 'name: demo\ndependencies:\n  simple_icons: ^14.6.1\n  http: ^1.2.1\n';
    const r = applyKnownPubspecFixes(base);
    const ok = r.changed
      && r.text.includes('  simple_icons: ^16.23.0')
      && r.text.includes('  http: ^1.2.1')
      && r.allowedReplacements.some((x) => x.from === '  simple_icons: ^14.6.1' && x.to === '  simple_icons: ^16.23.0');
    cases.push({ id: 'P29', name: 'simple_icons 14.x 自动升到 16.23.0，并登记替换证据', pass: ok, got: r.text });
  }

  // P30 负向：没有 file_picker_ohos + bitsdojo_window 组合时，不得凭空加 win32 override
  {
    const base = 'name: demo\ndependencies:\n  file_picker_ohos: 1.0.1\n';
    const r = applyKnownPubspecFixes(base);
    const ok = !r.changed && !/dependency_overrides/.test(r.text);
    cases.push({ id: 'P30', name: '负向：缺冲突组合时不加 win32 override', pass: ok, got: r.text });
  }

  // P31 win32 override 幂等：已有段/条目时不重复写
  {
    const base = 'name: demo\ndependencies:\n  file_picker_ohos: 1.0.1\n  bitsdojo_window: ^0.1.6\n';
    const first = applyKnownPubspecFixes(base);
    const second = applyKnownPubspecFixes(first.text);
    const count = (second.text.match(/^  win32: \^5\.15\.0$/gm) || []).length;
    const ok = first.changed && !second.changed && count === 1
      && second.allowedAdds.includes('  win32: ^5.15.0');
    cases.push({ id: 'P31', name: 'win32 override 首次写入、二次幂等且登记 allowedAdds', pass: ok, got: `changed=${first.changed}/${second.changed} count=${count}` });
  }

  // ── P38–P45：适配包轨道选择（P-215 / P-216） ──
  // 实测：l2_deer 里 device_info_plus 13.3.0 + device_info_plus_ohos 0.0.8 在
  // flutter pub get 直接 version solving failed（接口包 ^7.0.0 vs ^8.1.0）。
  // 同代 device_info_plus_harmonyos 13.3.0 解析通过；加 vibration 后必须整组降到
  // legacy-0x（device_info_plus 13.0.0 + _harmonyos 0.0.5 + vibration_harmonyos 0.0.1）。
  {
    const base = 'name: demo\ndependencies:\n  device_info_plus: 13.3.0\n'
      + '  device_info_plus_ohos: 0.0.8\n  http: ^1.2.1\n';
    const r = applyKnownPubspecFixes(base);
    const ok = r.changed
      && r.text.includes('  device_info_plus_harmonyos: 13.3.0')
      && !r.text.includes('device_info_plus_ohos')
      && r.text.includes('  device_info_plus: 13.3.0')          // 同代轨主包版本不得动
      && r.text.includes('  http: ^1.2.1')
      && r.matched.includes('adapter-track:same-generation:device_info_plus')
      && r.allowedReplacements.some((x) => x.from === '  device_info_plus_ohos: 0.0.8' && x.to === '');
    cases.push({
      id: 'P38',
      name: '正向：device_info_plus 13.3 + _ohos 0.0.8 → 同代换源 _harmonyos 13.3.0，主包不动',
      pass: ok,
      got: r.text,
    });
  }
  {
    // 12.x 不能换同代包：13.3.0 适配包要求 device_info_plus ^13.3.0。
    // 兼容轨 0.0.5 允许 >=11 <14，所以主包保持 12.4.0 不动，只换适配包。
    const base = 'name: demo\ndependencies:\n  device_info_plus: 12.4.0\n'
      + '  device_info_plus_ohos: 0.0.8\n';
    const r = applyKnownPubspecFixes(base);
    const ok = r.changed
      && r.text.includes('  device_info_plus: 12.4.0')
      && r.text.includes('  device_info_plus_harmonyos: 0.0.5')
      && !r.text.includes('13.3.0')
      && !r.text.includes('device_info_plus_ohos');
    cases.push({
      id: 'P39',
      name: '正向：主包 12.x 降 legacy-0x（_harmonyos 0.0.5），不得写 13.3.0',
      pass: ok,
      got: r.text,
    });
  }
  {
    // 负向：没有主包时不得凭空添加适配包（孤儿适配包不替使用者做决定）
    const base = 'name: demo\ndependencies:\n  device_info_plus_ohos: 0.0.8\n';
    const r = applyKnownPubspecFixes(base);
    const ok = !r.changed && !r.text.includes('device_info_plus_harmonyos');
    cases.push({
      id: 'P40',
      name: '负向：缺主包时不得凭适配包名单独换源或删包',
      pass: ok,
      got: r.text,
    });
  }
  {
    // 幂等 + 重复行清理：两套适配包并存时删旧行，第二次调用不再改动
    const base = 'name: demo\ndependencies:\n  device_info_plus: ^13.3.0\n'
      + '  device_info_plus_ohos: 0.0.8\n  device_info_plus_harmonyos: 13.3.0\n';
    const first = applyKnownPubspecFixes(base);
    const second = applyKnownPubspecFixes(first.text);
    const count = (second.text.match(/device_info_plus_harmonyos/g) || []).length;
    const ok = first.changed && !second.changed && count === 1
      && !second.text.includes('device_info_plus_ohos');
    cases.push({
      id: 'P41',
      name: '重复行清理：并存时删旧行，第二次调用幂等',
      pass: ok,
      got: `changed=${first.changed}/${second.changed} count=${count}`,
    });
  }
  {
    // 整组兼容轨：vibration 只有 0.0.x 适配包 → device_info 必须同步降到 0.0.5
    // 且主包钉 13.0.0（13.3 的接口包 8.1.0 与兼容轨 <=8.0.0 无交集）。
    const base = 'name: demo\ndependencies:\n  device_info_plus: 13.3.0\n'
      + '  device_info_plus_ohos: 0.0.8\n  vibration: 3.2.1\n  vibration_ohos: 0.0.3\n';
    const first = applyKnownPubspecFixes(base);
    const second = applyKnownPubspecFixes(first.text);
    const ok = first.changed && !second.changed
      && first.text.includes('  device_info_plus: 13.0.0')
      && first.text.includes('  device_info_plus_harmonyos: 0.0.5')
      && first.text.includes('  vibration: 3.2.1')
      && first.text.includes('  vibration_harmonyos: 0.0.1')
      && !first.text.includes('device_info_plus_ohos')
      && !first.text.includes('vibration_ohos')
      && first.matched.includes('adapter-track:legacy-0x:vibration')
      && first.matched.includes('adapter-track:legacy-0x:device_info_plus');
    cases.push({
      id: 'P42',
      name: '整组兼容轨：vibration 出现时 device_info 同步降 0.0.5 + 主包钉 13.0.0，幂等',
      pass: ok,
      got: `changed=${first.changed}/${second.changed}\n${first.text}`,
    });
  }
  {
    // 负向：只有 vibration + vibration_ohos、没有 device_info 主包时，
    // 只能换 vibration 适配包，不得凭空注入 device_info 适配包。
    const base = 'name: demo\ndependencies:\n  vibration: 3.2.1\n  vibration_ohos: 0.0.3\n';
    const r = applyKnownPubspecFixes(base);
    const ok = r.changed
      && r.text.includes('  vibration_harmonyos: 0.0.1')
      && !r.text.includes('vibration_ohos')
      && !r.text.includes('device_info_plus_harmonyos');
    cases.push({
      id: 'P43',
      name: '负向：无 device_info 主包时不得注入 device_info 适配包',
      pass: ok,
      got: r.text,
    });
  }
  {
    // 负向：主包 >=14 时没有任何已验证适配包，必须只告警不改写（交给 T2）。
    const base = 'name: demo\ndependencies:\n  device_info_plus: 14.2.0\n'
      + '  device_info_plus_ohos: 0.0.8\n';
    const r = applyKnownPubspecFixes(base);
    // 主包版本不许猜（>=14 保持 14.2.0）；但 legacy-sdk 适配包（sdk<3.0.0）必须删掉 ——
    // 它不是"猜版本"，是"这行在 Dart 3 下必然解析失败"。
    const ok = r.warnings.some((w) => w.includes('>=14'))
      && r.text.includes('device_info_plus: 14.2.0')
      && !r.text.includes('device_info_plus_ohos')
      && r.matched.includes('adapter-legacy-sdk:device_info_plus_ohos');
    cases.push({
      id: 'P44',
      name: '负向：主包 >=14 不猜版本（保持 14.2.0），但 legacy-sdk 适配包必须移除',
      pass: ok,
      got: JSON.stringify(r.warnings),
    });
  }
  {
    // 约束解析器本身：caret / exact / 区间 / 不满足 四种情况
    const ok = constraintAdmits('^13.3.0', '13.3.0') === true
      && constraintAdmits('13.3.0', '13.3.0') === true
      && constraintAdmits('^13.0.0', '13.3.0') === true
      && constraintAdmits('12.4.0', '13.3.0') === false
      && constraintAdmits('>=11.0.0 <14.0.0', '13.3.0') === true
      && constraintAdmits('^2.0.0', '13.3.0') === false;
    cases.push({
      id: 'P45',
      name: '版本约束判定：caret/exact/区间/不满足 四类均正确',
      pass: ok,
      got: ['^13.3.0', '13.3.0', '^13.0.0', '12.4.0', '>=11.0.0 <14.0.0', '^2.0.0']
        .map((c) => `${c}=${constraintAdmits(c, '13.3.0')}`).join(' '),
    });
  }

  {
    // ★ issue #9：带引号的约束是合法 YAML，必须与裸值同判；引号内空格不得被截断。
    const q = readDependencyConstraint('dependencies:\n  device_info_plus: "^13.0.0"\n', 'device_info_plus');
    const qSpaced = readDependencyConstraint('dependencies:\n  device_info_plus: ">=3.0.0 <4.0.0"\n', 'device_info_plus');
    const track = resolveAdapterTrack('dependencies:\n  device_info_plus: "^13.0.0"\n');
    const ok = q?.raw === '^13.0.0'
      && qSpaced?.raw === '>=3.0.0 <4.0.0'
      && constraintAdmits('"^13.0.0"', '13.3.0') === true
      && constraintAdmits("'^13.0.0'", '13.3.0') === true
      && track.id === 'same-generation';
    cases.push({
      id: 'P67',
      name: '带引号的版本约束与裸值同判，引号内空格不得截断',
      pass: ok,
      got: JSON.stringify({ raw: q?.raw, spaced: qSpaced?.raw, quotedAdmits: constraintAdmits('"^13.0.0"', '13.3.0'), track: track.id }),
    });
  }

  // ── P46–P48：适配包传递依赖冲突的宿主区间放宽（P-219） ──
  // 实测：l1_xiaozhi 的 uuid ^4.5.1 vs record_ohos 1.0.0 的 uuid ^3.0.7，
  // 首错是 S1 的 version solving failed（P-198 语义），不是编译错误。
  {
    const base = 'name: demo\ndependencies:\n  record_ohos: 1.0.0\n  uuid: ^4.5.1\n  http: ^1.2.1\n';
    const r = applyAdapterTransitiveConflictFixes(base);
    const second = applyAdapterTransitiveConflictFixes(r.text);
    const ok = r.changed
      && r.text.includes('  uuid: ">=3.0.7 <5.0.0"')
      && r.text.includes('  http: ^1.2.1')
      && r.matched.includes('adapter-transitive:record_ohos:uuid')
      && r.allowedReplacements.some((x) => x.from === '  uuid: ^4.5.1' && x.to === '  uuid: ">=3.0.7 <5.0.0"')
      && !second.changed;
    cases.push({
      id: 'P46',
      name: '正向：record_ohos 1.0.0 + uuid ^4.5.1 → 宿主放宽为带引号的 ">=3.0.7 <5.0.0"，二次幂等',
      pass: ok,
      got: `changed=${r.changed}/${second.changed}\n${r.text}`,
    });
  }
  {
    // 负向：没有适配包时不得凭表里规则去动宿主依赖
    const base = 'name: demo\ndependencies:\n  uuid: ^4.5.1\n';
    const r = applyAdapterTransitiveConflictFixes(base);
    const ok = !r.changed && r.text.includes('  uuid: ^4.5.1') && r.matched.length === 0;
    cases.push({
      id: 'P47',
      name: '负向：适配包不在工程里时不得放宽宿主依赖',
      pass: ok,
      got: r.text,
    });
  }
  {
    // 负向：宿主区间本就允许适配包下界 → 命中但不改写；
    // 适配包版本未验证 → 只告警不改写。
    const ok1 = (() => {
      const r = applyAdapterTransitiveConflictFixes('name: demo\ndependencies:\n  record_ohos: 1.0.0\n  uuid: ^3.0.7\n');
      return !r.changed && r.matched.includes('adapter-transitive:record_ohos:uuid');
    })();
    const r2 = applyAdapterTransitiveConflictFixes('name: demo\ndependencies:\n  record_ohos: 9.9.9\n  uuid: ^4.5.1\n');
    const ok = ok1 && !r2.changed && r2.warnings.some((w) => w.includes('9.9.9'));
    cases.push({
      id: 'P48',
      name: '负向：已兼容区间不改写；未验证的适配包版本只告警',
      pass: ok,
      got: JSON.stringify(r2.warnings),
    });
  }

  {
    // P-220：YAML 指示符开头的约束必须加引号（实测 `uuid: >=3.0.7 <5.0.0` 让 flutter pub get
    // 抛 YAMLException：Error on line 52, column 9）。负向：普通 caret 不得被加引号。
    const ok = quoteYamlConstraint('>=3.0.7 <5.0.0') === '">=3.0.7 <5.0.0"'
      && quoteYamlConstraint('>1.0.0') === '">1.0.0"'
      && quoteYamlConstraint('*1.0.0') === '"*1.0.0"'
      && quoteYamlConstraint('^4.5.1') === '^4.5.1'
      && quoteYamlConstraint('2.2.0') === '2.2.0'
      && quoteYamlConstraint('any') === 'any'
      && quoteYamlConstraint('') === '';
    cases.push({
      id: 'P49',
      name: 'YAML 约束引号：>=/*/> 开头必须加引号，caret/精确版本/any 保持原样',
      pass: ok,
      got: ['>=3.0.7 <5.0.0', '>1.0.0', '*1.0.0', '^4.5.1', '2.2.0', 'any']
        .map((c) => `${c}=${quoteYamlConstraint(c)}`).join(' | '),
    });
  }

  // ── P50–P53：适配包选择（P-221 legacy-sdk 删除 / 同代换源；P-222 主包前移） ──
  {
    const base = 'name: demo\ndependencies:\n  shared_preferences: ^2.5.2\n'
      + '  shared_preferences_ohos: 2.2.0\n';
    const first = applyAdapterSelection(base);
    const second = applyAdapterSelection(first.text);
    const ok = first.changed && !second.changed
      && first.text.includes('  shared_preferences_harmonyos: 2.5.6')
      && !first.text.includes('shared_preferences_ohos')
      && first.text.includes('  shared_preferences: ^2.5.2')   // 主包不动
      && first.matched.includes('adapter-preferred:shared_preferences');
    cases.push({
      id: 'P50',
      name: '同代换源：shared_preferences 2.5.x + _ohos 2.2.0 → _harmonyos 2.5.6，主包不动，幂等',
      pass: ok,
      got: `changed=${first.changed}/${second.changed}\n${first.text}`,
    });
  }
  {
    const base = 'name: demo\ndependencies:\n  permission_handler: ^11.4.0\n'
      + '  permission_handler_ohos: 0.0.8\n';
    const r = applyAdapterSelection(base);
    const ok = r.changed
      && r.text.includes('  permission_handler_harmonyos: 13.0.2')
      && !r.text.includes('permission_handler_ohos')
      && r.text.includes('  permission_handler: ^11.4.0');
    cases.push({
      id: 'P51',
      name: 'P-221：permission_handler_ohos 0.0.8(sdk<3) 移除并换 _harmonyos 13.0.2',
      pass: ok,
      got: r.text,
    });
  }
  {
    const base = 'name: demo\ndependencies:\n  audio_session: ^0.1.18\n'
      + '  audio_session_harmonyos: 0.0.1\n  just_audio: ^0.9.36\n  just_audio_harmonyos: 0.0.1\n';
    const first = applyAdapterSelection(base);
    const second = applyAdapterSelection(first.text);
    const ok = first.changed && !second.changed
      && first.text.includes('  audio_session: ^0.2.4')
      && first.text.includes('  just_audio: ^0.10.6')
      && first.matched.includes('adapter-main-upgrade:audio_session')
      && first.matched.includes('adapter-main-upgrade:just_audio')
      && first.allowedReplacements.some((x) => x.from === '  audio_session: ^0.1.18');
    cases.push({
      id: 'P52',
      name: 'P-222：audio_session 0.1 + just_audio 0.9 整组前移到 0.2.4/0.10.6，幂等且登记替换',
      pass: ok,
      got: `changed=${first.changed}/${second.changed}\n${first.text}`,
    });
  }
  {
    // 负向：主包不在时不得凭空注入适配包；主包已是目标线时不得再改
    const r1 = applyAdapterSelection('name: demo\ndependencies:\n  shared_preferences_ohos: 2.2.0\n');
    const r2 = applyAdapterSelection('name: demo\ndependencies:\n  audio_session: ^0.2.4\n  audio_session_harmonyos: 0.0.1\n');
    const ok = !r1.changed && !r1.text.includes('_harmonyos')
      && !r2.changed && r2.matched.includes('adapter-main-upgrade:audio_session');
    cases.push({
      id: 'P53',
      name: '负向：无主包不注入适配包；主包已在前移目标线时不再改写',
      pass: ok,
      got: `${r1.text} || ${r2.text}`,
    });
  }

  // ── P54–P55：connectivity_plus_ohos 0.0.3 是 legacy-sdk 适配包（P-223，l2_wonderous 实测） ──
  {
    const triage = { packages: [
      { package: 'connectivity_plus', type: 'T0', actions: [
        { op: 'patch-main-pubspec', dependency: 'connectivity_plus_ohos', version: '0.0.3' }] },
      { package: 'shared_preferences', type: 'T0', actions: [
        { op: 'patch-main-pubspec', dependency: 'shared_preferences_harmonyos', version: '2.5.6' }] },
    ] };
    const deps = collectT0PubspecDeps(triage);
    const skips = legacySkipsFromTriage(triage);
    const r = applyAdapterSelection(
      'name: demo\ndependencies:\n  connectivity_plus_ohos: 0.0.3\n',
      { resolvedPackages: new Set(['connectivity_plus']) });
    const ok = deps.length === 1 && deps[0].dependency === 'shared_preferences_harmonyos'
      && skips.length === 1 && skips[0].dependency === 'connectivity_plus_ohos'
      && skips[0].main === 'connectivity_plus' && /<3\.0\.0/.test(String(skips[0].sdk))
      && r.changed && !r.text.includes('connectivity_plus_ohos')
      && r.matched.includes('adapter-legacy-sdk:connectivity_plus_ohos');
    cases.push({
      id: 'P54',
      name: 'P-223：T0 里的 connectivity_plus_ohos 0.0.3 不注入；已存在的行在主包为传递依赖时也删除',
      pass: ok,
      got: `deps=${JSON.stringify(deps)} skips=${JSON.stringify(skips)} text=${r.text}`,
    });
  }
  {
    // 负向：拿不到已解析包集合时不得误删孤儿适配包（P40 的既有约束不能被 P-223 打穿）
    const r = applyAdapterSelection('name: demo\ndependencies:\n  connectivity_plus_ohos: 0.0.3\n');
    const ok = !r.changed && r.text.includes('connectivity_plus_ohos')
      && r.warnings.some((w) => w.includes('保留原样交由人工判断'));
    cases.push({
      id: 'P55',
      name: '负向：无已解析包集合时，legacy 适配包仍按孤儿保留并告警（不被 P-223 顺带删）',
      pass: ok,
      got: `changed=${r.changed} warnings=${JSON.stringify(r.warnings)}`,
    });
  }

  // ── P32/P33：--out 相对路径解析不得把结果目录写进工程内嵌套 ──
  // 实测事故见 resolveOutDir 注释：工程根下不存在、cwd 下存在的结果目录，
  // 必须按 shell 约定解析到 cwd，否则归档 provenance 落错位置。
  {
    const cwd = path.resolve('/repo');
    const projectDir = path.join(cwd, 'benchmarks', '_cache', 'l1_ollama');
    const expected = path.join(cwd, 'benchmarks', 'results', 'bench-x', 'l1');
    const existing = new Set([path.dirname(expected), projectDir]);
    const r = resolveOutDir(projectDir, 'benchmarks/results/bench-x/l1', {
      cwd,
      existsFn: (p) => existing.has(p),
    });
    cases.push({
      id: 'P32',
      name: '负向：工程根下不存在、cwd 下存在的结果目录按 cwd 解析（不得嵌套写进工程）',
      pass: r === expected,
      got: r,
    });
  }
  {
    const cwd = path.resolve('/repo');
    const projectDir = path.join(cwd, 'benchmarks', '_cache', 'l1_ollama');
    const r = resolveOutDir(projectDir, '.flutter-ohos', {
      cwd,
      existsFn: (p) => p === projectDir /* 工程目录存在，.flutter-ohos 尚未创建 */,
    });
    cases.push({
      id: 'P33',
      name: '正向：默认 .flutter-ohos 仍落在工程根（不会被 cwd 抢走）',
      pass: r === path.join(projectDir, '.flutter-ohos'),
      got: r,
    });
  }
  {
    const abs = path.resolve('/abs/results');
    const r = resolveOutDir(path.resolve('/repo/p'), abs, { cwd: path.resolve('/repo'), existsFn: () => false });
    cases.push({ id: 'P34', name: '绝对 --out 原样使用', pass: r === abs, got: r });
  }
  // P35 ★ flutter create 补的默认文件必须能单独识别出来（负向：调用前已存在的未跟踪文件不算）
  {
    const before = '?? test/legacy_test.dart\n M pubspec.yaml\n';
    const after = '?? test/legacy_test.dart\n?? test/widget_test.dart\n M pubspec.yaml\n?? ohos/AppScope/app.json5\n';
    const created = newUntrackedPaths(before, after);
    const none = newUntrackedPaths('', '');
    cases.push({
      id: 'P35',
      name: '只登记 flutter create 新增的未跟踪文件（负向：调用前已存在的未跟踪文件不得被归因）',
      pass: JSON.stringify(created) === JSON.stringify(['test/widget_test.dart', 'ohos/AppScope/app.json5'])
        && !created.includes('test/legacy_test.dart') && none.length === 0,
      got: JSON.stringify({ created, none }),
    });
  }
  // P36 ★ P-209：flutter create 覆写 lock 后必须逐字节复原
  {
    const root = await mkdtemp(path.join(os.tmpdir(), 'foa-lock-'));
    const lockPath = path.join(root, 'pubspec.lock');
    const upstream = '# Generated by pub\npackages:\n  intl:\n    version: "0.20.3"\n';
    await writeFile(lockPath, upstream, 'utf8');
    const snap = await snapshotPubspecLock(root);
    // 模拟 flutter create 把它覆写成 SDK-only JSON 骨架
    await writeFile(lockPath, '{\n  "packages": {}\n}\n', 'utf8');
    const restored = await restorePubspecLock(root, snap);
    const now = await readFile(lockPath, 'utf8');
    const again = await restorePubspecLock(root, snap);
    cases.push({
      id: 'P36',
      name: 'P-209 正向：create 覆写 lock 后复原成上游原文，第二次调用不再改动（幂等）',
      pass: restored === true && now === upstream && again === false,
      got: `restored=${restored} again=${again} same=${now === upstream}`,
    });
    await rm(root, { recursive: true, force: true });
  }
  // P37 负向：本来没有 lock（或 create 没碰它）时不得凭空创建/改写
  {
    const root = await mkdtemp(path.join(os.tmpdir(), 'foa-lock-'));
    const nothing = await restorePubspecLock(root, null);
    await writeFile(path.join(root, 'pubspec.lock'), 'x: 1\n', 'utf8');
    const unchanged = await restorePubspecLock(root, 'x: 1\n');
    const stillThere = await readFile(path.join(root, 'pubspec.lock'), 'utf8');
    cases.push({
      id: 'P37',
      name: 'P-209 负向：无 lock 快照时不创建文件；内容一致时不改写',
      pass: nothing === false && unchanged === false && stillThere === 'x: 1\n' && !existsSync(path.join(root, 'no-lock-created')),
      got: `nothing=${nothing} unchanged=${unchanged}`,
    });
    await rm(root, { recursive: true, force: true });
  }

  // ── P56–P58：4 空格缩进 + 不兼容代次 + 工具链耦合前移（P-229 / P-230，l2_v2ex 实测） ──
  {
    const text = 'name: demo\ndependencies:\n    share_plus_ohos: 1.0.0\n    share_plus: ^12.0.1\n';
    const r = applyAdapterSelection(text);
    const keep = applyAdapterSelection('name: demo\ndependencies:\n  share_plus_ohos: 1.0.0\n  share_plus: ^13.0.0\n');
    const ok = r.changed && !r.text.includes('share_plus_ohos') && r.text.includes('share_plus: ^12.0.1')
      && r.matched.includes('adapter-incompatible-generation:share_plus_ohos')
      && !keep.changed && keep.text.includes('share_plus_ohos'); // 主包 >=13 时保留
    cases.push({
      id: 'P56',
      name: 'P-229：share_plus_ohos 1.0.0 在 share_plus<13 时移除、>=13 时保留（4 空格缩进可读）',
      pass: ok,
      got: `drop.changed=${r.changed} keep.changed=${keep.changed} text=${r.text}`,
    });
  }
  {
    const bump = applyAdapterSelection('name: demo\ndependencies:\n    extended_text_field: ^16.0.2\n');
    const old = applyAdapterSelection('name: demo\ndependencies:\n  extended_text_field: ^15.0.0\n');
    const already = applyAdapterSelection('name: demo\ndependencies:\n  extended_text_field: ^17.0.0\n');
    const ok = bump.changed && bump.text.includes('extended_text_field: ^17.0.0')
      && bump.matched.includes('toolchain-bump:extended_text_field')
      && !old.changed && old.text.includes('^15.0.0')
      && !already.changed && already.matched.includes('toolchain-bump-ok:extended_text_field');
    cases.push({
      id: 'P57',
      name: 'P-230：extended_text_field ^16.x→^17.0.0；^15.x 与已放行 17 均不动',
      pass: ok,
      got: `bump=${bump.text} old.changed=${old.changed} already.changed=${already.changed}`,
    });
  }
  {
    // 回归：4 空格工程的 mainUpgrades 仍要生效（配合 \s+ 改动）
    const text = 'name: demo\ndependencies:\n    audio_session: ^0.1.18\n    audio_session_harmonyos: 0.0.1\n';
    const r = applyAdapterSelection(text);
    const ok = r.changed && r.text.includes('audio_session: ^0.2.4') && !r.text.includes('^0.1.18')
      && r.matched.includes('adapter-main-upgrade:audio_session');
    cases.push({
      id: 'P58',
      name: '回归：4 空格缩进下 mainUpgrades 仍能读到主包并前移（\\s+ 兼容）',
      pass: ok,
      got: r.text,
    });
  }

  // P61 ★ P-233：provenance.allowedAdds 必须记录实际写入行（含缩进），
  //   否则 4 空格工程回读时对不上 diff，工具写入被 eval 判成人工修复（l2_v2ex 实测）。
  {
    const text = 'name: demo\ndependencies:\n    device_info_plus: ^11.1.0\n    device_info_plus_ohos: 0.0.5\n';
    const r = applyKnownPubspecFixes(text);
    const added = r.allowedAdds.filter((l) => l.includes('device_info_plus_harmonyos'));
    const lineInText = r.text.split('\n').find((l) => l.includes('device_info_plus_harmonyos')) ?? null;
    const ok = r.changed && added.length === 1 && added[0] === lineInText && added[0].startsWith('    ');
    cases.push({
      id: 'P61',
      name: 'P-233：4 空格工程 allowedAdds 记录实际写入行（负向：固定 2 空格会与 diff 对不上）',
      pass: ok,
      got: `allowedAdds=${JSON.stringify(added)} lineInText=${JSON.stringify(lineInText)}`,
    });
  }
  {
    const text = 'dependencies:\n    path_provider_harmonyos: 2.1.6\n    flutter:\n        sdk: flutter\n';
    const got = findDependencyDeclarationLine(text, 'path_provider_harmonyos');
    const missing = findDependencyDeclarationLine(text, 'no_such_pkg');
    const ok = got === '    path_provider_harmonyos: 2.1.6' && missing === null;
    cases.push({
      id: 'P62',
      name: 'P-233：findDependencyDeclarationLine 回读真实缩进，缺失依赖返回 null（负向）',
      pass: ok,
      got: `got=${JSON.stringify(got)} missing=${JSON.stringify(missing)}`,
    });
  }

  // P63 ★ P-233 回归：preferred 规则下适配包已就位（重跑）也必须登记实际行。
  {
    const text = 'name: demo\ndependencies:\n    path_provider: ^2.1.1\n    path_provider_harmonyos: 2.1.6\n';
    const r = applyAdapterSelection(text);
    const ok = !r.changed && r.allowedAdds.includes('    path_provider_harmonyos: 2.1.6');
    cases.push({
      id: 'P63',
      name: 'P-233：preferred 适配包已就位时 allowedAdds 仍登记实际行（重跑归因）',
      pass: ok,
      got: `changed=${r.changed} allowedAdds=${JSON.stringify(r.allowedAdds)}`,
    });
  }

  // ── P59–P60：骨架完整性复核（P-231，l2_v2ex 实测 00304004） ──
  {
    const root = await mkdtemp(path.join(os.tmpdir(), 'foa-skel-'));
    const builtin = renderBuiltinTemplates('26.0.0', 'com.example.demo');
    for (const [rel, content] of Object.entries(builtin)) {
      const full = path.join(root, rel);
      await ensureDir(path.dirname(full));
      await writeFile(full, content);
    }
    const full = await inspectOhosSkeleton(root);
    // 删掉 hvigor 配置 → 必须判残缺并点名该文件
    await rm(path.join(root, 'hvigor/hvigor-config.json5'));
    const bad = await inspectOhosSkeleton(root);
    // 再删 entry 资源 → 条件项也要点名（module.json5 引用了 $string/$media/$color）
    await rm(path.join(root, 'entry/src/main/resources/base/element/string.json'));
    const bad2 = await inspectOhosSkeleton(root);
    const ok = full.ok === true
      && bad.ok === false && bad.missing.includes('hvigor/hvigor-config.json5')
      && bad2.ok === false && bad2.missing.includes('entry/src/main/resources/base/element/string.json');
    cases.push({
      id: 'P59',
      name: 'P-231：内置模板落盘后骨架复核通过；缺 hvigor-config.json5 / entry 资源必须判残缺',
      pass: ok,
      got: `full.ok=${full.ok} bad.missing=${JSON.stringify(bad.missing)} bad2.missing=${JSON.stringify(bad2.missing)}`,
    });
    await rm(root, { recursive: true, force: true });
  }
  {
    // 负向：module.json5 不引用资源时，不得因资源缺失误判残缺（避免误触发重建）
    const root = await mkdtemp(path.join(os.tmpdir(), 'foa-skel2-'));
    const builtin = renderBuiltinTemplates('26.0.0', 'com.example.demo');
    for (const [rel, content] of Object.entries(builtin)) {
      const full = path.join(root, rel);
      await ensureDir(path.dirname(full));
      await writeFile(full, content);
    }
    await writeFile(path.join(root, 'entry/src/main/module.json5'), '{\n  "module": { "name": "entry", "type": "entry" }\n}\n');
    await writeFile(path.join(root, 'AppScope/app.json5'), '{\n  "app": { "bundleName": "com.example.demo" }\n}\n');
    await rm(path.join(root, 'entry/src/main/resources/base/element/string.json'));
    await rm(path.join(root, 'AppScope/resources/base/media/app_icon.png'));
    const r = await inspectOhosSkeleton(root);
    cases.push({
      id: 'P60',
      name: 'P-231 负向：module.json5/app.json5 不引用资源时，资源缺失不算骨架残缺',
      pass: r.ok === true,
      got: `ok=${r.ok} missing=${JSON.stringify(r.missing)}`,
    });
    await rm(root, { recursive: true, force: true });
  }

  // P64 ★ har 下限必须取多来源最大 API（SDK + 工程内已有 har）
  {
    const mixed = maxRequiredApi([
      { path: '/sdk/har', source: 'sdk', api: 20 },
      { path: '/proj/ohos/har/flutter.har', source: 'project', api: 24 },
      { path: '/broken', source: 'sdk', api: null },
      { path: '/missing-api', source: 'sdk' },
    ]);
    const onlyNull = maxRequiredApi([{ api: null }, {}]);
    const empty = maxRequiredApi([]);
    cases.push({
      id: 'P64',
      name: 'maxRequiredApi：SDK 20 + 工程 24 取 24；null/缺字段忽略；空集合返回 null（负向）',
      pass: mixed === 24 && onlyNull === null && empty === null,
      got: `mixed=${mixed} onlyNull=${onlyNull} empty=${empty}`,
    });
  }

  // P66 ★ har 下限来源：SDK 可读时不得被工程旧 har 抬高（评审 P3 的负向锁）
  {
    const sdk20 = [{ path: '/sdk/ohos-arm64-release/flutter.har', source: 'sdk', api: 20 }];
    const proj24 = [{ path: '/proj/ohos/har/flutter.har', source: 'project', api: 24 }];
    const sdkUnreadable = [{ path: '/sdk/broken.har', source: 'sdk', api: null }];
    const sdkWins = selectHarProbesForLimit(sdk20, proj24);
    const fallback = selectHarProbesForLimit(sdkUnreadable, proj24);
    const noSdk = selectHarProbesForLimit([], proj24);
    cases.push({
      id: 'P66',
      name: 'selectHarProbesForLimit：SDK har 可读时只按 SDK 取下限（不被工程旧 har 抬高）；SDK 读不到才用工程 har 兜底（负向）',
      pass: maxRequiredApi(sdkWins) === 20 && sdkWins.every((p) => p.source === 'sdk')
        && maxRequiredApi(fallback) === 24 && fallback.every((p) => p.source === 'project')
        && maxRequiredApi(noSdk) === 24,
      got: `sdkWins=${maxRequiredApi(sdkWins)} fallback=${maxRequiredApi(fallback)} noSdk=${maxRequiredApi(noSdk)}`,
    });
  }

  // P65 ★ 工程内 har 与 SDK har 不一致时必须替换（负向：相同内容不得重写）
  {
    const stale = harReconcileAction({ sdkDigest: 'new', targetDigest: 'old', doWrite: true });
    const staleDry = harReconcileAction({ sdkDigest: 'new', targetDigest: 'old', doWrite: false });
    const same = harReconcileAction({ sdkDigest: 'same', targetDigest: 'same', doWrite: true });
    const sdkMissing = harReconcileAction({ sdkDigest: null, targetDigest: 'old', doWrite: true });
    cases.push({
      id: 'P65',
      name: 'harReconcileAction：内容不同 → replaced-stale / would-replace；相同或 SDK 缺失 → already-present（负向）',
      pass: stale === 'replaced-stale' && staleDry === 'would-replace'
        && same === 'already-present' && sdkMissing === 'already-present',
      got: `stale=${stale} dry=${staleDry} same=${same} sdkMissing=${sdkMissing}`,
    });
  }

  return cases;
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('patch_ohos', mainFn);