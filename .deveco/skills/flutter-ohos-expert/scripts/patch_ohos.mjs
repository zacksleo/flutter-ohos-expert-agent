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
import { writeFile, readdir } from 'node:fs/promises';
import {
  ARTIFACTS, main, emit, parseArgs, readText, readJson, writeJson,
  exists, isDir, isFile, ensureDir, run, evidenceFromRun,
  resolveSdkRoot, readSdkPkgVersions, resolveFlutter, resolveTool,
} from './shared/utils.mjs';

// ─────────────────────────────────────────────────────────────
// 一、内置骨架模板（降级路径用；逐字取自 flutter_tools/templates/app/ohos.tmpl）
// ─────────────────────────────────────────────────────────────

/**
 * 注意：这里的模板**故意只保留最小可用集**。
 * 完整模板有 30+ 文件（含 icon.png、test runner、AppScope 资源），
 * 二进制资源没法内联进脚本，所以降级路径生成的工程**不含图标**——
 * 这在 hvigor 构建时会有告警但能通过（图标缺失走系统默认）。
 * 输出里必须显式说明这一点，不能让用户以为骨架是完整的。
 */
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

// ─────────────────────────────────────────────────────────────
// 二、工具函数
// ─────────────────────────────────────────────────────────────

/** 读项目 pubspec 的 name，用作 bundleName 与模块名的兜底。 */
export function readProjectName(pubspecText) {
  const m = pubspecText?.match(/^name\s*:\s*([A-Za-z0-9_]+)/m);
  return m ? m[1] : 'flutter_app';
}

/**
 * bundleName 生成规则。
 * 鸿蒙要求 7~128 字符、必须含至少一个点、只能小写字母数字下划线和点。
 * 直接把 pubspec name（可能是 `sample_app`）当 bundleName 不行，必须加点。
 */
export function toBundleName(projectName, override) {
  if (override) return override;
  const clean = String(projectName).toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return clean.includes('.') ? clean : `com.example.${clean}`;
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
 * 把权限列表写进 module.json5 的 requestPermissions。
 *
 * ★ 这是**合并**不是覆盖：已有的 INTERNET 不能因为"这次没传"就被删掉。
 *   覆盖会让用户第二次跑脚本时丢掉第一次声明的权限，
 *   而症状是"加了新功能后原来能用的功能不能用了"，极难归因。
 */
export function mergePermissions(moduleJsonText, permissions) {
  if (!permissions?.length) return { text: moduleJsonText, added: [], reasonKeys: [] };

  // module.json5 是 JSON5（允许尾逗号、注释）。这里做保守的文本级合并：
  // 找到 requestPermissions 数组，在末尾追加缺失项。不用 JSON.parse 是因为
  // 一旦 JSON5 里有注释/尾逗号，parse 会失败，而失败就无法幂等合并。
  const existing = new Set();
  const nameRe = /"?name"?\s*:\s*"([^"]+)"/g;
  const blockMatch = moduleJsonText.match(/"?requestPermissions"?\s*:\s*\[([\s\S]*?)\]/);
  if (blockMatch) {
    let m;
    while ((m = nameRe.exec(blockMatch[1])) !== null) existing.add(m[1]);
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

  let text = moduleJsonText;
  if (blockMatch) {
    // 在已有数组末尾追加（保持原缩进风格：6 空格）
    const arrBody = blockMatch[1].replace(/,\s*$/, '');
    const newBody = `${arrBody}${arrBody.trim() ? ',' : ''}\n${entries.join(',\n')}\n    `;
    text = text.replace(blockMatch[0], `"requestPermissions": [${newBody}]`);
  } else {
    // 没有 requestPermissions 字段：插在 module 对象里（abilities 之后、最后一个 } 之前）
    const insert = `    "requestPermissions": [\n${entries.join(',\n')}\n    ],\n`;
    const lastBrace = text.lastIndexOf('}');
    const moduleClose = text.lastIndexOf('}', lastBrace - 1);
    text = `${text.slice(0, moduleClose)}${insert}${text.slice(moduleClose)}`;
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
  const osConfig = path.join(process.env.HOME ?? '', '.ohos', 'config');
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
  const buildProfile = await readText(path.join(projectDir, 'ohos', 'build-profile.json5'));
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
        ? 'signingConfigs 为空，将由 ensureOhosSignedInfo 自动补齐（首次构建正常）'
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
async function hasOhosSkeleton(ohosDir) {
  const required = [
    'build-profile.json5',
    'oh-package.json5',
    'hvigorfile.ts',
    'AppScope/app.json5',
    'entry/build-profile.json5',
    'entry/oh-package.json5',
    'entry/src/main/module.json5',
    'entry/src/main/ets/entryability/EntryAbility.ets',
  ];
  for (const rel of required) {
    if (!(await isFile(path.join(ohosDir, rel)))) return false;
  }
  return true;
}

// ─────────────────────────────────────────────────────────────
// 五、主流程
// ─────────────────────────────────────────────────────────────

async function mainFn() {
  const args = parseArgs();
  const projectDir = path.resolve(args.project ?? args._[0] ?? '.');
  const planPath = args.plan ?? null;
  const outDir = args.out ?? path.join(projectDir, '.flutter-ohos');
  const doWrite = args.write === true || args.write === 'true';
  const force = args.force === true;
  const bundleNameOverride = args['bundle-name'] ?? null;
  const selfTest = args['self-test'] === true;

  // ── 自检：只验纯函数 ──
  if (selfTest) {
    const cases = runPatchSelfTest();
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
  const bundleName = toBundleName(projectName, bundleNameOverride);

  // ── SDK 版本：必须从 sdk-pkg.json 读，不猜 ──
  const sdk = await resolveSdkRoot({ cwd: projectDir });
  // ★ 字段名易错：resolveSdkRoot 返回 { resolved, hitLayer, layers, evidence }，
  //   不是 { root, level }。doctor.mjs 用的是对的，patch_ohos 第一版写成 sdk.root
  //   导致 sdkEvidence 恒为 null、compatibleSdkVersion 读不到，闸门误报。
  let compatibleSdkVersion = null;
  let sdkEvidence = null;
  if (sdk.resolved) {
    const pkg = await readSdkPkgVersions(sdk.resolved);
    const usable = (pkg.results ?? []).filter((r) => r.compatibleSdkVersion);
    // 取 API 最高的那个
    usable.sort((a, b) => Number(b.apiVersion ?? 0) - Number(a.apiVersion ?? 0));
    if (usable[0]) {
      compatibleSdkVersion = usable[0].compatibleSdkVersion;
      sdkEvidence = {
        sdkRoot: sdk.resolved,
        hitLayer: sdk.hitLayer,
        picked: usable[0].path,
        compatibleSdkVersion,
        displayName: usable[0].displayName,
        candidates: usable.map((r) => ({ apiDir: r.apiDir, compatible: r.compatibleSdkVersion, displayName: r.displayName })),
      };
    }
  }
  evidence.push(`SDK 根：${sdk.resolved ?? '(未解析到)'}（命中层级 ${sdk.hitLayer ?? 'none'}）；compatibleSdkVersion=${compatibleSdkVersion ?? '(未知)'}`);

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

  const expectedPlugins = (plan?.packages ?? [])
    .filter((p) => p.type === 'T2' || p.type === 'T0')
    .map((p) => p.package);

  // ── 步骤 1：ohos/ 是否已存在 ──
  const ohosDir = path.join(projectDir, 'ohos');
  const ohosExists = await isDir(ohosDir);
  const steps = [];

  // ── 步骤 2：生成骨架（或降级）──
  let scaffoldPath = null; // 'flutter-create' | 'builtin-template' | 'existing'
  if (ohosExists && !force) {
    scaffoldPath = 'existing';
    steps.push({ step: 'scaffold', action: 'skip', detail: 'ohos/ 已存在，跳过生成（--force 可强制重建）' });
  } else {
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
      const res = await run(flutter.path, ['create', '.', '--platforms', 'ohos'], {
        cwd: projectDir, timeoutMs: 120_000,
      });
      evidence.push(evidenceFromRun(res, { maxLines: 8 }));

      // 超时/失败后复核骨架完整性：不靠退出码单独下结论
      const skeletonOk = await hasOhosSkeleton(ohosDir);

      if (res.code === 0) {
        scaffoldPath = 'flutter-create';
        steps.push({ step: 'scaffold', action: 'flutter create . --platforms ohos', ok: true, detail: '由 flutter 工具生成，版本自洽' });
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
            + '骨架产物可用，pub 依赖留待阶段 4 的 build.mjs 单独验证。',
        });
        evidence.push('骨架完整性复核：通过（必需文件齐备）');
      } else {
        scaffoldPath = 'builtin-template';
        steps.push({
          step: 'scaffold', action: 'fallback', ok: false,
          detail: `flutter create 失败（exit=${res.code}${res.timedOut ? ',超时' : ''}）且骨架不完整，降级到内置模板`,
        });
      }
    } else {
      scaffoldPath = 'builtin-template';
      steps.push({ step: 'scaffold', action: 'fallback', detail: '未找到 flutter，降级到内置模板' });
    }

    if (scaffoldPath === 'builtin-template' && doWrite) {
      // 降级路径：只用能保证正确的最小集
      const vars = { bundleName, compatibleSdkVersion: compatibleSdkVersion ?? '5.0.0(12)' };
      const written = [];
      for (const [rel, render] of Object.entries(TEMPLATES)) {
        const full = path.join(ohosDir, rel);
        if ((await exists(full)) && !force) continue;
        await ensureDir(path.dirname(full));
        await writeFile(full, render(vars), 'utf8');
        written.push(rel);
      }
      steps.push({
        step: 'scaffold-files',
        action: 'builtin-template',
        ok: true,
        written,
        // ★ 必须说清降级的代价，不能让用户以为骨架完整
        caveat: '内置模板只含最小可用集：不含图标二进制、不含 ohosTest、不含 hvigor-config.json5。'
          + '缺少图标会有构建告警（走系统默认图标），不影响安装。'
          + '建议后续在有 flutter 工具的机器上重跑一次拿到官方骨架。',
      });
    }
  }

  // ── 步骤 3：compatibleSdkVersion 校准 ──
  // 无论哪条路径生成，都要按 sdk-pkg.json 校准 —— 官方模板里写死 26.0.0 可能与本机不符
  const bpPath = path.join(ohosDir, 'build-profile.json5');
  if (compatibleSdkVersion && await exists(bpPath)) {
    const bpText = await readText(bpPath);
    const current = bpText.match(/"compatibleSdkVersion"\s*:\s*"([^"]+)"/)?.[1] ?? null;
    // 允许三种可接受形态：带 API 的 `26.0.0(26)`、纯 `26.0.0`、`5.0.0(12)`
    const normalized = compatibleSdkVersion; // 统一写 `26.0.0(26)` 形态，hvigor 两者都接受
    if (current !== normalized) {
      if (doWrite) {
        const patched = bpText
          .replace(/("compatibleSdkVersion"\s*:\s*)"[^"]*"/, `$1"${normalized}"`)
          .replace(/("targetSdkVersion"\s*:\s*)"[^"]*"/, `$1"${normalized}"`);
        await writeFile(bpPath, patched, 'utf8');
      }
      steps.push({
        step: 'compatibleSdkVersion',
        action: doWrite ? 'patched' : 'would-patch',
        from: current,
        to: normalized,
        detail: `依据 ${sdkEvidence?.picked}（${sdkEvidence?.displayName}）。此字段不可猜——实测三种猜法三种报错：18 cannot be lower than 24 / 00303083 / 通过`,
      });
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
      if (doWrite && merged.added.length) {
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

  // ── 步骤 5：har 归集校验 ──
  const harCheck = await checkHarCollected(ohosDir, expectedPlugins);

  // ── 步骤 6：签名前置 ──
  const hdc = await resolveTool('hdc', { cwd: projectDir }).catch(() => null);
  const signing = await checkSigningPrereq({ projectDir, hdc });

  // ── Gate 3 判定 ──
  // ★ 闸门只卡"骨架与签名前置"，不卡 har —— 首次跑时 har 必然还没有，
  //   那是 flutter build hap 的产物，属于阶段 4。卡在这里会让流程死锁。
  const hardFailures = [
    ...signing.checks.filter((c) => !c.info && !c.pass).map((c) => `签名前置 ${c.id}：${c.name}`),
    ...(scaffoldPath === null ? ['脚手架未生成'] : []),
    ...(compatibleSdkVersion === null ? ['未能从 sdk-pkg.json 读到 compatibleSdkVersion'] : []),
  ];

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
    harCollection: harCheck,
    signing,
    evidence,
    gate: {
      id: 'Gate3(scaffold)',
      name: '脚手架',
      open: hardFailures.length === 0,
      reason: hardFailures.length ? hardFailures.join('；') : '骨架合法 + 版本自洽 + 签名前置就绪',
      nextAction: hardFailures.length
        ? '按 steps / signing.checks 的 detail 修复；签名问题优先用 DevEco Studio 保存一次 Signing Configs'
        : '进入阶段 3：node scripts/build_api_index.mjs 然后 node scripts/gen_bridge.mjs',
      note: 'har 归集校验不阻断首次执行 —— har 是阶段 4 的产物，此时为空是正常的',
    },
    warnings: [
      ...(scaffoldPath === 'builtin-template'
        ? ['使用了内置降级模板：不含图标二进制 / ohosTest / hvigor-config.json5。建议在装有 flutter 工具的机器上重跑以获取官方骨架。']
        : []),
      ...(harCheck.open ? [] : [`har 归集有 ${harCheck.checks.filter((c) => !c.pass).length} 项未通过，首次构建前为空属正常；构建后再跑一次本脚本即可复核。`]),
    ].filter(Boolean),
  };

  await writeJson(path.join(outDir, ARTIFACTS.migrationPlan.replace('.json', '') + '-scaffold.json'), payload);
  await emit(payload, { outPath: path.join(outDir, 'scaffold-report.json'), exitCode: 0 });
}

// ─────────────────────────────────────────────────────────────
// 六、纯函数自检
// ─────────────────────────────────────────────────────────────

export function runPatchSelfTest() {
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

  return cases;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntry) main('patch_ohos', mainFn);