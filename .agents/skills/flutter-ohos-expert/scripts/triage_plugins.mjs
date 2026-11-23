#!/usr/bin/env node
/**
 * triage_plugins.mjs — 阶段 2 · 形态判定（后半：每个依赖怎么办）
 *
 * 判型是**一条三级判定链**，不是四选一。顺序很重要——先排除"不用改的"，
 * 再找"别人改过的"，最后才自己写：
 *
 *   判定 A：有没有原生实现？（三处并查）
 *     ├─ 都没有 ──► T1 纯 Dart（但必须再查 Platform.isXxx 裸分支）
 *     └─ 命中 ────► 判定 B：生态有没有已适配的鸿蒙版？
 *                    ├─ 有 ──► T0 换源（零代码生成）
 *                    └─ 无 ──► 判定 C：鸿蒙有没有对应能力？
 *                               ├─ 有 ──► T2 生成桥接
 *                               └─ 无 ──► T3 显式降级
 *
 * ── 8 条 NEVER 断言（N1–N8）──
 * 这些是库检索最容易误判的地方，都是踩过坑才发现的。全部写成可执行断言，
 * 并且每条配一个负向单测（`--self-test` 可跑）：
 *
 *   N1 禁用「包名像已适配」判 T0 —— 必须落到 pubspec 的 platforms.ohos.pluginClass
 *   N2 禁用 atomgit 页面 HTTP 状态判存在 —— SPA 对任何 URL 都返 200
 *   N3 禁用 pub.dev 的 platforms 字段判鸿蒙支持 —— 适配库该字段常为 {}
 *   N4 禁用 flutter_<库名> 找兼容包 —— CPF 命名是 fluttertpc_<库名>
 *   N5 禁用 atomgit raw URL 取文件 —— 返回的是 SPA HTML，须走 API contents + base64
 *   N6 禁用 versions 字段判"最新可用" —— 预发布版会排在正式版前面
 *   N7 禁用单个组织的检索结果当"生态全貌" —— 必须全站搜
 *   N8 禁用"没搜到"直接判 T3 —— 没搜到 ≠ 不存在，须区分「确认无」与「未查到」
 *
 * 用法：
 *   node triage_plugins.mjs --graph <project-graph.json> [--out triage.json] [--offline] [--self-test]
 */

import path from 'node:path';
import {
  ARTIFACTS, readText, readJson, isDir, isFile, emit, parseArgs, main,
  resolveFlutter, run, sha1,
  isCliEntry,
} from './shared/utils.mjs';

// ─────────────────────────────────────────────────────────────
// NEVER 断言表（N1–N8）
// ─────────────────────────────────────────────────────────────

/**
 * 每条断言 = 一个"禁止的推理"，以及它被禁止的原因与正确做法。
 *
 * `guard` 是实际代码里必须调用的检查函数；不从 guard 走而直接得出结论，
 * 就是违反断言。断言表本身也作为文档产出（进 triage.json 的 `neverAssertions`），
 * 让验收方看到"我们明确不做哪些推理"。
 */
export const NEVER_ASSERTIONS = [
  {
    id: 'N1',
    rule: '禁止用「包名像已适配」判定 T0',
    why: '包名像"已适配"但 platforms 里没有 ohos 的包不少；加了依赖却完全不生效',
    correct: 'T0 判定必须落到 pubspec.yaml 的实际字段：platforms.ohos.pluginClass 存在 → 整合式',
    violation: (evidence) => evidence?.decidedBy === 'package-name',
  },
  {
    id: 'N2',
    rule: '禁止用 atomgit 页面 HTTP 状态码判断仓库是否存在',
    why: 'atomgit 是 SPA，对任何 URL 都返回 200；状态码不携带"存在性"信息',
    correct: '走 API：GET /api/v5/repos/<owner>/<repo>，以 404 与 200 的 JSON 区分',
    violation: (evidence) => evidence?.decidedBy === 'http-status',
  },
  {
    id: 'N3',
    rule: '禁止用 pub.dev 的 platforms 字段判断是否支持鸿蒙',
    why: '鸿蒙适配库该字段常为 {} —— pubspec 里没有标准 ohos 平台声明时就留空',
    correct: '读该包 pubspec.yaml 的 flutter.plugin.platforms.ohos，或看包里是否有 ohos/ 目录',
    violation: (evidence) => evidence?.decidedBy === 'pubdev-platforms',
  },
  {
    id: 'N4',
    rule: '禁止用 flutter_<库名> 去找鸿蒙兼容包',
    why: 'CPF 的命名约定是 fluttertpc_<库名>，不是 flutter_<库名>',
    correct: '按 fluttertpc_<name> 与 <name>_ohos 两种形态查',
    // ★ 这条谓词被一个真实的包打脸过一次（flutter_secure_storage）：
    //   第一版写成「候选名以 flutter_ 开头就算违规」，但包名本身就以 `flutter_` 开头的
    //   第三方包不少（flutter_secure_storage / flutter_svg / flutter_local_notifications…），
    //   它们的合法联合插件形态 `<name>_ohos` 必然也以 `flutter_` 开头 ——
    //   于是 triage 在这个包上**直接抛错中断**，整个工程判不了型。
    //   真正的违规形态只有一种：把 flutter_ 硬加到**本来不以 flutter_ 开头**的基名前。
    //   所以必须同时看 baseName；baseName 缺失时退回严格判定（宁严不误放）。
    violation: (evidence) => {
      const base = evidence?.baseName;
      const list = evidence?.searchedAs ?? [];
      return list.some((n) => {
        if (!n.startsWith('flutter_')) return false;
        if (n.startsWith('fluttertpc_')) return false;      // CPF 前缀合法
        if (base && base.startsWith('flutter_')) return false; // 基名自带 flutter_，联合形态合法
        return true;
      });
    },
  },
  {
    id: 'N5',
    rule: '禁止用 atomgit raw URL 直接取文件内容',
    why: 'raw URL 返回的是 SPA 的 HTML 壳，不是文件内容',
    correct: '走 API contents 接口，返回体是 base64，需解码',
    violation: (evidence) => evidence?.decidedBy === 'raw-url',
  },
  {
    id: 'N6',
    rule: '禁止用 versions 字段的顺序判断"最新可用版本"',
    why: '预发布版（dev/beta）会排在正式版前面，而 dev 版可能指向失效源',
    correct: '过滤预发布标记后取最高稳定版；并核对 repositoryUrl 是否 HTTPS',
    violation: (evidence) => evidence?.decidedBy === 'version-order',
  },
  {
    id: 'N7',
    rule: '禁止把单个组织的检索结果当作生态全貌',
    why: '同一能力可能被多个组织适配过；只搜一个组织会漏判成"无适配"',
    correct: '全站搜（CPF 组织 + 关键字 + pub.dev 同族），交叉验证',
    violation: (evidence) => evidence?.searchedOrgs != null && evidence.searchedOrgs.length < 2,
  },
  {
    id: 'N8',
    rule: '禁止把"没搜到"等同于"不存在"',
    why: '检索失败、离线、网络受限都会导致没搜到，但包可能真实存在',
    correct: '区分三态：confirmed-exists / confirmed-absent / unknown。unknown 不得判 T3',
    violation: (evidence) => evidence?.decidedBy === 'not-found' && evidence?.searchStatus !== 'confirmed-absent',
  },
  {
    id: 'N9',
    rule: '禁止用候选适配包（<name>_ohos）的 platforms 判断主包是否"整合式"',
    why: '候选包自己的 platforms 里必然有 ohos —— 拿它当依据，integrated-union 恒成立，'
      + '未整合式分支永远不可达。真实后果是把"需要改主包 pubspec 才能生效"的包判成"零改动"，'
      + '编译通过、运行时 MissingPluginException。',
    correct: '只读**主包自己**的 flutter.plugin.platforms.ohos 是否存在',
    violation: (evidence) => evidence?.decidedBy === 'candidate-package-platforms',
  },
  {
    id: 'N10',
    rule: '禁止因联邦插件主包自身没有原生代码就判 T3',
    why: '联邦插件的原生实现在 default_package 指向的子包里，主包目录下没有 android/ios 是'
      + '**正常结构**，不是"没有原生实现"。据空 surface 判 T3，会把一个完全可适配的插件'
      + '判成"鸿蒙没有这个能力"，直接放弃桥接。',
    correct: '联邦主包必须先把 surface 提取落到 default_package 子包；子包也空才算真的无原生面',
    violation: (evidence) => evidence?.decidedBy === 'hub-empty-surface',
  },
];

/** 断言 id → 定义 */
const NEVER_BY_ID = new Map(NEVER_ASSERTIONS.map((a) => [a.id, a]));

/**
 * 断言闸门：任何"判定依据"必须先过这里。
 *
 * 违反即抛异常——不是警告。因为一旦允许"先违反再解释"，
 * 断言就退化成装饰，判型不可信了。
 */
export function assertNever(evidence, assertionId) {
  const a = NEVER_BY_ID.get(assertionId);
  if (!a) throw new Error(`未知断言 ${assertionId}`);
  if (a.violation(evidence)) {
    throw new Error(
      `[${a.id}] ${a.rule}\n  为什么禁止：${a.why}\n  正确做法：${a.correct}\n  实际证据：${JSON.stringify(evidence)}`,
    );
  }
  return true;
}

/**
 * 运行期只**判定**护栏是否触发，不抛异常。
 *
 * 实测教训（真实基准项目 l2_pikapika）：25 个依赖里只要有 1 个联邦主包
 * 没定位到 default_package 子包的原生面，N10 就会抛异常，整个 mainFn 崩掉，
 * 连其余 24 个包的结果一起丢失 —— 护栏从"拦住一个错误结论"变成"毁掉整轮证据"。
 * 自检仍直接调 assertNever 验证「违反即抛」，运行期则改走这条降级路径。
 */
export function classifyNeverEvidence(evidence, assertionId) {
  const a = NEVER_BY_ID.get(assertionId);
  if (!a) return { id: assertionId, violation: false, unknown: true };
  return {
    id: a.id,
    violation: a.violation(evidence),
    rule: a.rule,
    why: a.why,
    correct: a.correct,
  };
}

/** N10 单包降级：结论是"未判定"，绝不是 T3。 */
export function hubSurfaceUnresolvedResult(pkg, chain, surface, never) {
  return {
    package: pkg?.name ?? null,
    version: pkg?.version ?? null,
    type: 'T2?',
    typeLabel: '待定（联邦子包原生面未定位）',
    confidence: 'none',
    decidedBy: 'hub-surface-unresolved',
    chain: [...(chain ?? []), {
      step: 'C→?',
      question: '联邦主包空 surface 能否判 T3？',
      answer: `不能（${never?.id ?? 'N10'}）`,
      reasons: [
        '主包自身无原生目录是联邦插件的正常结构',
        '未定位到 default_package 子包原生面 = 证据不完备，不等于平台无此能力',
      ],
    }],
    actions: [{ op: 'locate-federated-child', note: '解析 default_package 指向的子包重新提取 surface，或人工确认子包确无原生代码' }],
    gap: { kind: 'unknown-hub-surface', note: `${never?.id ?? 'N10'}：不得据联邦主包空 surface 判 T3` },
    blockers: [],
    surface: surface ?? null,
    unresolved: true,
    neverViolation: { id: never?.id ?? 'N10', rule: never?.rule ?? null },
    summary: 'T2? 待定：联邦子包原生面未定位（N10），不得判 T3',
  };
}

/** 任何单包运行期异常都降级成未判定，保住其余包的判型结果。 */
export function degradePackageFailure(pkg, err) {
  const msg = err instanceof Error ? err.message : String(err);
  const m = msg.match(/^\[([A-Z]\d+)\]/);
  return {
    package: pkg?.name ?? null,
    version: pkg?.version ?? null,
    type: 'T2?',
    typeLabel: '待定（判型异常，已降级）',
    confidence: 'none',
    decidedBy: 'triage-runtime-error',
    chain: [],
    actions: [{ op: 'inspect-triage-error', note: msg.split('\n')[0] }],
    gap: { kind: 'runtime-error', note: msg.slice(0, 400) },
    blockers: [],
    surface: null,
    unresolved: true,
    runtimeError: { assertion: m?.[1] ?? null, message: msg.split('\n')[0] },
    summary: 'T2? 待定：判型过程抛异常，已按单包降级（不得静默丢弃）',
  };
}

// ─────────────────────────────────────────────────────────────
// 判定 A：有没有原生实现（三处并查）
// ─────────────────────────────────────────────────────────────

/**
 * 三处并查，任一处命中即为"有原生实现"。
 *
 *   ① pubspec.yaml 的 flutter.plugin.platforms 是否声明了 android / ios
 *   ② 包目录下是否存在 android/ 或 ios/ 目录
 *   ③ Dart 侧是否出现 MethodChannel / Pigeon / ffi 的调用代码
 *
 * **为什么必须三处都查**：单查任何一处都会漏。
 *   只查 ①  → 有些老插件用 platforms 之外的写法声明
 *   只查 ②  → 有些插件把原生代码放在别处，或目录名不标准
 *   只查 ③  → 有些插件的通道名是动态拼的，扫不出字面量
 */
export function hasNativeImplementation(pkg, channels) {
  const reasons = [];
  const platforms = pkg.pluginPlatforms ?? {};
  const nativePlatforms = Object.keys(platforms).filter((k) => ['android', 'ios', 'macos', 'windows', 'linux'].includes(k));
  if (nativePlatforms.length) {
    reasons.push({ site: 'pubspec.platforms', hit: nativePlatforms });
  }
  if (pkg.dirs?.android) reasons.push({ site: 'dir.android', hit: true });
  if (pkg.dirs?.ios) reasons.push({ site: 'dir.ios', hit: true });
  const pkgChannels = channels.filter((c) => c.inLocalDep && pkg.srcDir && c.file.includes(path.basename(pkg.srcDir)));
  if (pkgChannels.length) {
    reasons.push({ site: 'dart.channels', hit: pkgChannels.map((c) => `${c.kind}:${c.channel ?? ''}`) });
  }
  return { hasNative: reasons.length > 0, reasons };
}

/**
 * 适配包版本与主包版本的对齐检查。
 *
 * ★ 这是实跑撞出来的，代价是三项 API 在真机上静默不可用：
 *
 *   shared_preferences 2.5.4 依赖的 platform_interface 引入了新的抽象
 *   `SharedPreferencesAsyncPlatform`（对应上层 `SharedPreferencesAsync` API）。
 *   而 pub.dev 上 `shared_preferences_ohos` 的最新稳定版停在 **2.2.0**，
 *   它只实现了旧的 `SharedPreferencesStorePlatform`。
 *
 *   结果：T0 按"pub.dev 最新稳定版"接上依赖 → 编译通过、旧 API 全对、
 *   新 API 在运行时报 `The SharedPreferencesAsyncPlatform instance must be set.`
 *   —— 这正是本 Skill 声称要消灭的"编译通过、真机不可用"。
 *
 *   对照实测（同一台模拟器，同一份主包）：
 *     · 接 pub.dev 2.2.0          → 22 项里 19 PASS / 3 FAIL
 *     · 接上游 2.5.4 分支          → 22 项全 PASS
 *
 * **判据取 minor 版本比较，不是精确匹配**：适配包通常滞后一两个 patch 仍兼容
 * （url_launcher 6.3.0 对主包 6.3.2 实测全绿），但 minor 落后就意味着
 * platform_interface 的抽象类可能整体缺一代，必须显式提示。
 */
export function checkAdapterVersionAlignment(mainVersion, candidateVersion) {
  const parse = (v) => {
    const m = String(v ?? '').match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
  };
  const a = parse(mainVersion);
  const b = parse(candidateVersion);
  if (!a || !b) {
    return { aligned: null, reason: 'version-unparsable', warning: null };
  }
  if (b.major < a.major || (b.major === a.major && b.minor < a.minor)) {
    return {
      aligned: false,
      reason: 'candidate-behind-main',
      warning: `适配包 ${candidateVersion} 落后于主包 ${mainVersion}：`
        + '主包可能在更新的 platform_interface 里引入了新的抽象类（如 SharedPreferencesAsyncPlatform），'
        + '而该适配包尚未实现 —— 表现为编译通过、新 API 运行时抛 "instance must be set"。'
        + '必须改用与主包版本对齐的适配源（通常是适配仓库对应版本的分支，而非 pub.dev 的最新稳定版）。',
    };
  }
  return { aligned: true, reason: 'ok', warning: null };
}

/**
 * T0 换源的三形态判定（SKILL.md 的二·阶段2 表格的代码化）。
 *
 * **判据只看主包**：
 *   · 主包 platforms 已有 ohos        → integrated-union   加依赖即生效
 *   · 主包是联邦主包但未声明 ohos      → unintegrated-union 要改主包 pubspec
 *   · 主包自带原生目录（非联合插件）    → non-union         要 dependency_overrides
 *
 * 抽成独立函数是为了能被单测直接钉住 —— 这三个形态的处理动作完全不同，
 * 判错一档就会"加了依赖但完全不生效"（T0-a 判成未整合式也一样有害）。
 */
export function resolveUnionForm(pkg, candidate) {
  const ownOhos = pkg.pluginPlatforms?.ohos ?? null;
  if (ownOhos) {
    return { form: 'integrated-union', ownOhos, reason: 'main-package-declares-ohos' };
  }
  if (detectFederated(pkg).isHub) {
    return { form: 'unintegrated-union', ownOhos: null, reason: 'federated-hub-without-ohos' };
  }
  return { form: 'non-union', ownOhos: null, reason: 'main-package-has-own-native' };
}

/**
 * 联邦 hub 且主包没有 ohos 实现、又没有现成适配包时的正确动作。
 * 不能落到 T2 generate-bridge：hub 主包没有原生目录，也没有 platforms.ohos，
 * 把 ArkTS 桥接生成到主包里不会被注册（image_picker 实测）。
 */
export function federatedHubAction(pkg) {
  const fed = detectFederated(pkg);
  if (!fed.isHub || pkg.pluginPlatforms?.ohos) return null;
  return {
    type: 'T2',
    typeLabel: '联邦插件：需新建 ohos 实现包',
    action: {
      op: 'create-ohos-implementation-package',
      dependency: `${pkg.name}_ohos`,
      note: `新建 ${pkg.name}_ohos 实现插件，并在主包 ${pkg.name} 的 pubspec 增加 platforms.ohos.default_package；不能把桥接生成到联邦主包`,
    },
    reason: 'federated-hub-without-ohos',
  };
}

/**
 * 识别「联邦插件主包」（federated plugin hub）。
 *
 * 结构特征（只看 pubspec，不看包名）：
 *   ① platforms 里 android / ios 等条目带 `default_package` —— 表示该平台的实现
 *      委派给了另一个包；
 *   ② 主包目录下**没有** android/ 或 ios/ 目录 —— 原生代码确实不在主包里。
 *
 * 两条同时成立才是联邦主包。只满足 ① 的（极少见）仍按普通插件处理，宁漏不误。
 *
 * **为什么必须单独识别**：联邦主包对判定链的影响是结构性的，不是细节——
 *   · 判定 A：pluginPlatforms 里有 android/ios → 会判"有原生实现"，但主包自己一行原生代码都没有；
 *   · 判定 C：extractSurface 只看主包目录 → 恒为空 → 直接掉进 T3；
 *   · 判定 B→T0：形态要看主包 platforms，而不是候选包的。
 * 三个位置各自都会犯错，且错法不同。抽出来共用，才不会各错各的。
 */
export function detectFederated(pkg) {
  const platforms = pkg.pluginPlatforms ?? {};
  const delegated = Object.keys(platforms).filter((k) => platforms[k]?.default_package);
  const hasOwnNativeDir = Boolean(pkg.dirs?.android || pkg.dirs?.ios);
  const isHub = delegated.length > 0 && !hasOwnNativeDir;
  const childPackages = [...new Set(delegated.map((k) => platforms[k].default_package).filter(Boolean))];
  return { isHub, delegated, childPackages, hasOwnNativeDir };
}

/**
 * 桌面专属联邦插件判定（实跑 l1_ollama 的 bitsdojo_window 撞出）。
 *
 * 现象：联邦主包 pluginPlatforms 只有 windows/macos/linux，主包无 android/ios 目录，
 * extractSurface 在主包扫不到原生面 → 命中 N10 被挂成 T2?。但它本就不是移动插件：
 * 引擎在 ohos 构建时不注册它，工程调用点也被桌面平台守卫保护，鸿蒙根本不触达。
 *
 * 两条独立证据同时成立才判 T-PLAT（AGENTS.md 准入要求双证据）：
 *   ① 结构证据：pluginPlatforms 全部为桌面平台，且不含任何移动平台（android/ios/ohos）
 *   ② 守卫证据：工程内存在桌面平台分支（Platform.isWindows/isMacOS/isLinux），
 *      ohos 不匹配 → 落到 else，调用点不触达
 *
 * @returns {{isDesktopOnly:boolean, platforms:string[], guardSites:object[], reasons:string[]}}
 */
export function detectDesktopOnly(pkg, graph) {
  const DESKTOP = ['windows', 'macos', 'linux'];
  const MOBILE = ['android', 'ios', 'ohos'];
  const platforms = Object.keys(pkg.pluginPlatforms ?? {});
  const allDesktop = platforms.length > 0 && platforms.every((p) => DESKTOP.includes(p));
  const noMobile = !platforms.some((p) => MOBILE.includes(p));
  const reasons = [];
  if (!allDesktop || !noMobile) {
    return { isDesktopOnly: false, platforms, guardSites: [], reasons };
  }
  reasons.push(
    `pluginPlatforms 仅含桌面平台 ${platforms.join('/')}，不含 android/ios/ohos`,
    `主包 dirs 无 android/ios/ohos（${JSON.stringify(pkg.dirs ?? {})}），桌面原生面在子包`,
  );
  // 守卫证据：工程内桌面平台分支（inLocalDep=false 即宿主工程自身的分支）
  const guardSites = (graph?.platform_branches ?? []).filter((b) => {
    const t = `${b.kind || ''} ${b.text || ''}`;
    return /Platform\.isWindows|Platform\.isMacOS|Platform\.isLinux/.test(t);
  });
  if (guardSites.length) {
    reasons.push(
      `工程内存在 ${guardSites.length} 处桌面平台守卫（Platform.isWindows/isMacOS/isLinux）`,
      'ohos 不匹配任一桌面分支 → 落到 else，桌面调用点不触达',
    );
  }
  return { isDesktopOnly: Boolean(guardSites.length), platforms, guardSites, reasons };
}

/**
 * 联邦主包的"原生面所在目录"。
 *
 * 返回子包里真实存在 android/ios 目录的那些，供 extractSurface 使用。
 * 找不到任何子包目录时返回空数组 —— 调用方必须据此降 confidence，
 * 不能把"没找到"当成"没有原生面"（N10）。
 */
export function resolveNativeDirs(pkg, graph) {
  const fed = detectFederated(pkg);
  if (!fed.isHub) return [{ dir: pkg.srcDir, pkg: pkg.name }];
  const out = [];
  for (const child of fed.childPackages) {
    const node = (graph?.packages ?? []).find((p) => p.name === child);
    if (!node?.srcDir) continue;
    if (node.dirs?.android || node.dirs?.ios) out.push({ dir: node.srcDir, pkg: child });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 判定 B：生态是否已适配
// ─────────────────────────────────────────────────────────────

/** 已知的鸿蒙适配包命名形态（N4：不是 flutter_<name>） */
export function candidateNamesFor(name) {
  return {
    // CPF 用 fluttertpc_ 前缀
    cpf: `fluttertpc_${name}`,
    // 联合插件形态：<name>_ohos
    union: `${name}_ohos`,
    // 有些包会反过来 <name>_ohos_plugin
    unionAlt: `${name}_ohos_plugin`,
  };
}

/**
 * 生态适配探测。
 *
 * **判据优先级（N1）**：必须落到 pubspec 实际字段，不能看包名。
 * 三态输出（N8）：
 *   confirmed-exists  确认存在适配包
 *   confirmed-absent  确认不存在（做了足量检索且结果明确为 404）
 *   unknown           未查到（离线 / 网络失败 / 检索受限）—— **不得判 T3**
 *
 * @param {object} pkg
 * @param {object} opts { offline }
 */
export async function detectEcosystem(pkg, opts = {}) {
  const names = candidateNamesFor(pkg.name);
  const searchedAs = [names.cpf, names.union, names.unionAlt];

    // N4 自检：searchedAs 里不得出现「硬加 flutter_ 前缀」的形态（除非是 fluttertpc_）
    // 必须带上 baseName —— 否则包名本身以 flutter_ 开头的包会被误判（见 N4 谓词注释）
    assertNever({ searchedAs, baseName: pkg.name }, 'N4');

  if (opts.offline) {
    return {
      searchStatus: 'unknown',
      candidates: [],
      searchedAs,
      decidedBy: 'offline',
      note: '离线模式：未做网络检索。按 N8，unknown 不得判 T3/无适配。',
    };
  }

  const candidates = [];
  for (const cand of [names.cpf, names.union, names.unionAlt]) {
    // 查 pub.dev。注意 N3：不看 platforms 字段，只看包是否存在及其 pubspec
    const r = await run('curl', ['-sS', '-m', '12', '-o', '/dev/null', '-w', '%{http_code}',
      `https://pub.dev/api/packages/${encodeURIComponent(cand)}`], { timeoutMs: 20_000 });
    const code = r.stdout.trim();
    if (code === '200') {
      // 取 pubspec 看是否真有 ohos 平台声明（N1/N3）
      const detail = await run('curl', ['-sS', '-m', '12',
        `https://pub.dev/api/packages/${encodeURIComponent(cand)}`], { timeoutMs: 20_000 });
      let latest = null;
      let platforms = null;
      let decidedBy = 'pub-api-pubspec';
      try {
        const j = JSON.parse(detail.stdout);
        latest = j.latest?.version ?? null;
        platforms = j.latest?.pubspec?.flutter?.plugin?.platforms ?? null;
      } catch { /* JSON 失败则保持 null，标 unknown */ }
      const hasOhos = Boolean(platforms?.ohos);
      candidates.push({
        name: cand,
        exists: true,
        httStatus: 200,
        latest,
        hasOhosPlatform: hasOhos,
        // N1：判定依据必须是实际字段
        decidedBy,
      });
    } else if (code === '404') {
      candidates.push({ name: cand, exists: false, httpStatus: 404, decidedBy: 'pub-api-status' });
    } else {
      candidates.push({ name: cand, exists: null, httpStatus: code || null, decidedBy: 'inconclusive' });
    }
  }

  const found = candidates.find((c) => c.exists === true);
  const allConclusive = candidates.every((c) => c.exists !== null);

  let searchStatus;
  if (found) searchStatus = 'confirmed-exists';
  else if (allConclusive && candidates.every((c) => c.exists === false)) searchStatus = 'confirmed-absent';
  else searchStatus = 'unknown';

  return {
    searchStatus,
    candidates,
    searchedAs,
    // 只有 confirmed-absent 才允许往下走判定 C（N8）
    decidedBy: 'pub-api',
    note: searchStatus === 'unknown'
      ? '检索不完备（部分请求无结论）。按 N8，不得据此判"无适配"。'
      : null,
  };
}

// ─────────────────────────────────────────────────────────────
// 判定 C：鸿蒙有没有对应能力
// ─────────────────────────────────────────────────────────────

/**
 * 从 Android/iOS 源码里提取系统 API 调用面（阶段 3a 的输入）。
 *
 * 这里只做**粗粒度**提取——把 `Class.method(` 形态的调用抓出来。
 * 精确的语义映射在 gen_bridge 阶段配 api-index 做。
 */
const SYSTEM_API_PATTERNS = [
  // android.hardware.camera2.CameraManager.setTorchMode(...)
  /([A-Z][\w]+(?:Manager|Service|Controller|Handler|Provider))\s*\.\s*([a-z][\w]*)\s*\(/g,
  // ctx.getSystemService(Context.CAMERA_SERVICE)
  /getSystemService\s*\(\s*[\w.]+\s*\)/g,
  // Build.MODEL / Build.VERSION.RELEASE
  /\bBuild\s*\.\s*([A-Z_][\w.]*)/g,
  // Settings.Secure.ANDROID_ID（device_identity_plus 实测：OAID 的 Android 侧对应）
  /\bSettings\s*\.\s*Secure\s*\.\s*(getString|getInt|getLong|getFloat)\b/g,
];

export function extractNativeCalls(source, platform) {
  const calls = [];
  if (!source) return calls;
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*\/\//.test(line)) continue;
    for (const re of SYSTEM_API_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        calls.push({
          platform,
          line: i + 1,
          api: m[0].replace(/[.(]\s*$/, '').trim(),
          text: line.trim().slice(0, 160),
        });
        if (m.index === re.lastIndex) re.lastIndex += 1;
      }
    }
  }
  // 去重（同一 api 多次调用只留首次）
  const seen = new Set();
  return calls.filter((c) => {
    const k = `${c.platform}|${c.api}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 权限推断：从 AndroidManifest / Info.plist 反推 */
const PERMISSION_HINTS = [
  { re: /android\.permission\.CAMERA|NSCameraUsageDescription/i, ohos: 'ohos.permission.CAMERA' },
  { re: /android\.permission\.RECORD_AUDIO|NSMicrophoneUsageDescription/i, ohos: 'ohos.permission.MICROPHONE' },
  { re: /ACCESS_FINE_LOCATION|NSLocationWhenInUseUsageDescription/i, ohos: 'ohos.permission.LOCATION' },
  { re: /ACCESS_COARSE_LOCATION/i, ohos: 'ohos.permission.APPROXIMATELY_LOCATION' },
  { re: /READ_EXTERNAL_STORAGE|READ_MEDIA_IMAGES/i, ohos: 'ohos.permission.READ_IMAGEVIDEO' },
  { re: /WRITE_EXTERNAL_STORAGE/i, ohos: 'ohos.permission.WRITE_IMAGEVIDEO' },
  { re: /POST_NOTIFICATIONS/i, ohos: 'ohos.permission.NOTIFICATION_CONTROLLER' },
  { re: /BLUETOOTH/i, ohos: 'ohos.permission.ACCESS_BLUETOOTH' },
  { re: /VIBRATE/i, ohos: 'ohos.permission.VIBRATE' },
  { re: /INTERNET/i, ohos: 'ohos.permission.INTERNET' },
];

export function inferPermissions(manifestText, plistText) {
  const found = new Map();
  const text = `${manifestText ?? ''}\n${plistText ?? ''}`;
  for (const h of PERMISSION_HINTS) {
    if (h.re.test(text)) found.set(h.ohos, true);
  }
  return [...found.keys()];
}

// ─────────────────────────────────────────────────────────────
// 单个包的完整判定链
// ─────────────────────────────────────────────────────────────

/**
 * 对一个包执行三级判定链，返回带完整推理过程的结论。
 *
 * **每条结论都必须带 `decidedBy` 与 `chain`**——验收方要能看到
 * "为什么判成这个类型"，而不是只看到一个 T1/T0/T2/T3 标签。
 */
export async function triagePackage(pkg, ctx) {
  const chain = [];
  const { graph, opts } = ctx;

  // ── 前置 0：不是"依赖"，不应进入判定 ──
  //
  // ★ 这一条是实跑撞出来的（demo 工程第一次跑 triage 就把 Gate 2 卡死）：
  //   `flutter pub deps` 的包列表里混着两类**根本不是待迁移依赖**的条目：
  //     source=root  → 应用工程自身（demo_app）
  //     source=sdk   → Flutter SDK 内置包（sky_engine / flutter_web_plugins / flutter）
  //   它们没有 pub cache 里的源码目录，于是按"假 T1 防线"被判成 T?（源码不可见）。
  //   而 Gate 2 的判据是**零未判定** —— 结果就是：**任何真实工程都永远过不了 Gate 2**，
  //   因为每个工程都有根包，且 sky_engine 是 flutter 包自身的依赖。
  //
  //   正确口径：这两类不是"看不到源码"，而是"不需要判定"——
  //   根包是迁移主体（它的问题由阶段 3/4 暴露），SDK 包随 Flutter SDK 一起换，
  //   都不存在"要不要鸿蒙化"这个问题。给 T-NA，并且**不计入**未判定。
  //   注意不能把它们丢出列表：丢了就没法解释"为什么这个包没有结论"。
  const src = pkg.source ?? null;
  if (src === 'root' || src === 'sdk') {
    const isRoot = src === 'root';
    chain.push({
      step: 'PRE0',
      question: '这是待迁移的第三方依赖吗？',
      answer: '不是',
      reasons: [
        isRoot
          ? `source=root：这是应用工程自身（${pkg.name}），是迁移主体，不是依赖`
          : `source=sdk：${pkg.name} 随 Flutter SDK 一起分发，鸿蒙化由 SDK 侧负责`,
        '这两类不存在"要不要鸿蒙化"的问题，判 T1/T0/T2/T3 都不适用',
        '按 N8 精神：不适用 ≠ 未知。标 T-NA 且不计入未判定',
      ],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T-NA',
      typeLabel: isRoot ? '不适用（应用自身）' : '不适用（Flutter SDK 内置）',
      confidence: 'high',
      decidedBy: `source-${src}`,
      chain,
      actions: [],
      gap: null,
      blockers: [],
      unresolved: false,
      summary: isRoot
        ? 'T-NA 应用工程自身，不参与依赖判定'
        : `T-NA Flutter SDK 内置包（source=sdk），不参与依赖判定`,
    };
  }

  // ── 前置 0.5：这是"某个平台的实现包"，不是待鸿蒙化的插件 ──
  //
  // ★ 同样是实跑撞出来的：permission_handler_android 被判成 T2，于是阶段 3
  //   要给一个"只在 Android 上跑的包"生成鸿蒙桥接 —— 这在语义上就不成立。
  //   同期 path_provider_android 却被判 T3，说明这一型此前是靠目录/系统 API 数量
  //   偶然决定的，不是靠结构。
  //
  //   结构化依据：联邦插件的平台实现包会在 pubspec 里声明
  //     flutter:
  //       plugin:
  //         implements: permission_handler
  //   且 platforms 只有它自己那一个平台（android / ios / windows…），不含 ohos。
  //   这类包的归宿是：父包在鸿蒙上用**另一个**实现（permission_handler_ohos），
  //   它自己不进迁移范围。判 T-PLAT，不计入未判定，也不进阶段 3。
  //
  //   注意：不按包名后缀（_android/_ios）判断 —— 那正是 N1 禁止的"看名字下结论"。
  //   这里只认 pubspec 的 implements 字段。
  const implParent = pkg.pluginImplements ?? null;
  if (implParent) {
    const plats = Object.keys(pkg.pluginPlatforms ?? {});
    chain.push({
      step: 'PRE0.5',
      question: '这是某个平台的专属实现包吗？',
      answer: '是',
      reasons: [
        `pubspec 声明 plugin.implements=${implParent}，说明它是 ${implParent} 的平台实现包`,
        `自带平台=${plats.join(',') || '(未声明)'}，不含 ohos`,
        `真机只在 ${plats.join('/')} 生效；鸿蒙侧该由 ${implParent} 的 ohos 实现承担`,
        '对它生成鸿蒙桥接没有意义：这份代码在鸿蒙上根本不会被注册',
      ],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T-PLAT',
      typeLabel: `不适用（${implParent} 的平台实现包）`,
      confidence: 'high',
      decidedBy: 'plugin-implements',
      chain,
      actions: [{
        op: 'no-op',
        note: `不做鸿蒙化。${implParent} 在鸿蒙上的实现请看该父包的判定（T0/T2）`,
      }],
      gap: null,
      blockers: [],
      unresolved: false,
      summary: `T-PLAT ${implParent} 的平台实现包（${plats.join('/')}），不参与鸿蒙化`,
    };
  }

  // ── 前置：证据完备性 ──
  //
  // ★ 假 T1 防线（本实现新增的第九条判据，与 N1–N8 同级）：
  // 如果连包的源码目录都没定位到，那么"没发现原生实现"只是**没看**，
  // 不是"没有"。判 T1 意味着"零改动直接用"，错的代价是运行期
  // MissingPluginException —— 比编译失败隐蔽得多。
  //
  // 所以：证据不完备 → 直接标 unresolved，不允许走任何 T 型结论。
  if (pkg.evidenceIncomplete) {
    chain.push({
      step: 'PRE',
      question: '能否看到该包的源码？',
      answer: '不能',
      reasons: [
        pkg.evidenceNote,
        '三处并查（pubspec.platforms / android|ios 目录 / Dart 侧通道）全部无法执行',
        '结论：看不到源码 ≠ 没有原生实现。不得判 T1。',
      ],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T?',
      typeLabel: '待定（源码不可见）',
      confidence: 'none',
      decidedBy: 'evidence-incomplete',
      chain,
      actions: [{
        op: 'locate-source',
        note: '先跑一次 flutter pub get 让包落到 pub cache，或确认 PUB_CACHE 环境变量指向正确的缓存目录',
      }],
      gap: { kind: 'evidence-incomplete', note: '看不到源码时不得判 T1（假 T1 是运行期崩溃的头号来源）' },
      blockers: [],
      unresolved: true,
      summary: 'T? 待定：源码目录未定位，无法执行三处并查（不得判 T1）',
    };
  }

  // ── 前置 0.6：主包自己已经声明 ohos 实现 → T0 整合式，零改动 ──
  // ★ 实证：flutter_amap_map / flutter_amap_position 的 pubspec 已有 platforms.ohos.pluginClass，
  //   旧逻辑只有"找到候选适配包"时才走 resolveUnionForm，于是继续检索并误判成 T3/T2。
  const ownOhos = pkg.pluginPlatforms?.ohos ?? null;
  if (ownOhos) {
    chain.push({
      step: 'PRE0.6',
      question: '主包是否已声明 ohos 实现？',
      answer: '是',
      reasons: [
        `pubspec 的 flutter.plugin.platforms.ohos 已存在：${JSON.stringify(ownOhos)}`,
        '加依赖即注册，无需检索候选适配包，也无需生成主包桥接',
      ],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T0',
      typeLabel: '整合式联合插件（主包已声明 ohos）',
      confidence: 'high',
      decidedBy: 'main-package-declares-ohos',
      chain,
      actions: [{ op: 'none', note: '零改动：主包 platforms.ohos 已声明，pub get 后自动注册' }],
      gap: null,
      blockers: [],
      unresolved: false,
      summary: `T0 整合式：${pkg.name} 主包已声明 ohos 实现`,
    };
  }

  // ── 判定 A ──
  const native = hasNativeImplementation(pkg, graph.channels);
  chain.push({
    step: 'A',
    question: '有没有原生实现？（三处并查）',
    answer: native.hasNative ? '有' : '无',
    reasons: native.reasons,
  });

  // ★ 判定 A 的必查附加项：联邦插件主包。
  //   "有原生实现"这个结论对联邦主包是**间接**的 —— 实现委派到了子包，
  //   主包自己一行原生代码都没有。不把这层结构显式记下来，判定 C 一定会踩坑。
  const fedA = detectFederated(pkg);
  if (fedA.isHub) {
    chain.push({
      step: 'A→FED',
      question: '原生代码在主包自身还是委派给子包？',
      answer: '委派给子包（联邦插件主包）',
      reasons: [
        `platforms 中 ${fedA.delegated.join('/')} 均带 default_package → ${fedA.childPackages.join(', ')}`,
        `主包目录下 android=${pkg.dirs?.android ?? false} ios=${pkg.dirs?.ios ?? false} → 自身无原生目录`,
        '后续判定：surface 提取落到子包；T0 形态看主包 platforms 而非候选包',
      ],
    });
  }

  // 该包相关的平台分支（含包内自己的）
  const pkgBranches = graph.platform_branches.filter((b) => {
    if (!b.inLocalDep) return false;
    if (!pkg.srcDir) return false;
    return b.file.includes(path.basename(pkg.srcDir));
  });

  if (!native.hasNative) {
    // ── T1 纯 Dart ──
    // T1 必须查一件事：Platform.isXxx 裸分支。这是"编译通过、行为错误"的头号成因。
    const risky = pkgBranches.filter((b) => /Platform\.is|TargetPlatform\.|defaultTargetPlatform/.test(b.kind));
    chain.push({
      step: 'A→T1',
      question: '（T1 必查例外）包内有没有 Platform.isXxx 裸分支？',
      answer: risky.length ? `有 ${risky.length} 处` : '无',
      reasons: risky.map((b) => `${b.file}:${b.line} ${b.kind}`),
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T1',
      typeLabel: '纯 Dart · 不需鸿蒙化',
      confidence: risky.length ? 'high' : 'high',
      decidedBy: 'three-site-check',
      chain,
      actions: risky.length
        ? [{
          op: 'add-ohos-branch',
          target: '不改包本身，仅在调用侧补 ohos 分支',
          sites: risky.map((b) => ({ file: b.file, line: b.line, kind: b.kind })),
          // 关键：结论必须带"已检查平台分支"这句话，不能只写"纯 Dart"
          note: `纯 Dart，已检查平台分支：发现 ${risky.length} 处裸分支，鸿蒙上会落到 else 分支`,
          suggestedRewrite:
            'defaultTargetPlatform == TargetPlatform.ohos（需 ohos 版 SDK）'
            + ' 或 Platform.operatingSystem == \'ohos\'（保持双 SDK 可编译）',
        }]
        : [],
      gap: null,
      blockers: graph.blockers.filter((b) => b.package === pkg.name),
      // T1 的结论措辞刻意包含"已检查平台分支"
      summary: risky.length
        ? `T1 纯 Dart，已检查平台分支（${risky.length} 处裸分支需补 ohos 分支）`
        : 'T1 纯 Dart，已检查平台分支（未发现裸分支）',
    };
  }

  // ── 判定 B ──
  const eco = await detectEcosystem(pkg, opts);
  chain.push({
    step: 'B',
    question: '生态里有没有已适配的鸿蒙版本？',
    answer: eco.searchStatus,
    reasons: eco.candidates.map((c) => `${c.name}: exists=${c.exists} hasOhos=${c.hasOhosPlatform ?? '?'} (${c.decidedBy})`),
    note: eco.note,
  });

  if (eco.searchStatus === 'confirmed-exists') {
    const hit = eco.candidates.find((c) => c.exists);
    // N1 闸门：判 T0 必须有实际字段依据
    assertNever({ decidedBy: hit.decidedBy }, 'N1');

    // ★ N9：形态必须看**主包自己**的 platforms。
    //   拿候选包的 hasOhosPlatform 当依据是错的 —— 候选包是 <name>_ohos，
    //   它自己的 platforms 里按定义就有 ohos，于是 integrated-union 恒成立。
    const formRes = resolveUnionForm(pkg, hit);
    const { form, ownOhos } = formRes;
    const fed = detectFederated(pkg);

    // ★ 版本对齐：pub.dev 上"最新稳定版"常常落后于主包。
    //   只检查形态不检查版本，会得到一条"能装上但新 API 全废"的适配。
    const align = checkAdapterVersionAlignment(pkg.version, hit.latest);
    if (align.warning) {
      chain.push({
        step: 'B→VER',
        question: '适配包版本与主包能力面对齐吗？',
        answer: '落后（不可直接采用）',
        reasons: [align.warning],
        evidence: { mainVersion: pkg.version, candidateVersion: hit.latest, reason: align.reason },
      });
    }

    const FORM_REASONS = {
      'integrated-union': [
        `主包 ${pkg.name} 的 pubspec 里 platforms.ohos 已存在`
          + `（default_package=${ownOhos?.default_package ?? '未写'}）→ 整合式，加依赖即生效`,
      ],
      'unintegrated-union': [
        `主包 ${pkg.name} 的 platforms 只有 ${Object.keys(pkg.pluginPlatforms ?? {}).join('/')}，**没有 ohos**`,
        `主包是联邦插件（android/ios 委派给 ${fed.delegated.join('/')}），自身无原生目录`,
        `存在独立适配包 ${hit.name}@${hit.latest ?? '?'}，但主包没声明它 → 未整合式`,
        '必须改主包 pubspec：platforms 追加 ohos.default_package + dependencies 追加适配包，'
          + '否则 Dart 侧不会注册该实现，运行时直接 MissingPluginException',
      ],
      'non-union': [
        `主包 ${pkg.name} 自带 android/ios 原生目录，不是联合插件`,
        `适配包 ${hit.name} 无法通过 platforms 委派接入 → 需要 dependency_overrides 替换`,
      ],
    };

    chain.push({
      step: 'B→T0',
      question: 'T0 的哪种形态？',
      answer: form,
      reasons: FORM_REASONS[form],
      evidence: {
        decidedBy: 'pubspec-platforms-field',
        mainPackage: { name: pkg.name, version: pkg.version, platforms: Object.keys(pkg.pluginPlatforms ?? {}), ohos: ownOhos },
        candidatePackage: { name: hit.name, version: hit.latest, hasOhosPlatform: hit.hasOhosPlatform ?? null },
      },
    });

    const ACTION_NOTE = {
      'integrated-union': '零改动：主包已声明 ohos 实现，pub get 后自动注册',
      'unintegrated-union': `改主包 pubspec 两处：platforms 加 ohos.default_package: ${hit.name}；`
        + `dependencies 加 ${hit.name}: ${hit.latest ?? '^?'}`,
      'non-union': `用 dependency_overrides 把 ${pkg.name} 替换为 ${hit.name} 所在的适配仓库；`
        + '工程内无版本冲突时 overrides 不生效，需改用 pubspec_overrides.yaml',
    };

    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T0',
      typeLabel: `生态已适配（${
        { 'integrated-union': '整合式联合插件', 'unintegrated-union': '未整合式联合插件', 'non-union': '非联合插件' }[form]
      }）`,
      confidence: align.aligned === false ? 'medium' : 'high',
      decidedBy: 'pubspec-platforms-field',
      chain,
      actions: [{
        op: form === 'integrated-union' ? 'none' : (form === 'unintegrated-union' ? 'patch-main-pubspec' : 'override-dependency'),
        dependency: hit.name,
        version: hit.latest,
        note: align.warning ? `${ACTION_NOTE[form]}\n⚠️ ${align.warning}` : ACTION_NOTE[form],
        // 版本落后时必须显式给出"去哪找对齐版本"，否则结论只能被迫降级
        nextStep: align.warning
          ? `先在上游适配仓库找与 ${pkg.name} ${pkg.version} 对应的分支/tag；找不到则按 T2 自建实现`
          : null,
      }],
      gap: align.warning
        ? {
          kind: 'adapter-version-gap',
          capability: `${pkg.name} 在 ${pkg.version} 上新增的 API`,
          note: align.warning,
        }
        : null,
      blockers: [],
      summary: `T0 换源（${hit.name}@${hit.latest ?? '?'}）· ${form}`
        + (align.warning ? ' · ⚠️ 适配包版本落后，需换对齐版本' : ''),
    };
  }

  // ── 判定 C ──
  // 先提取原生调用面（阶段 3a 的输入，这里顺带产出）
  //
  // ★ N10：联邦插件的原生代码在 default_package 子包里，主包目录下没有 android/ios。
  //   只看主包会得到空 surface，进而把可适配插件误判成 T3（"鸿蒙没这个能力"）。
  const fed = detectFederated(pkg);
  const nativeDirs = resolveNativeDirs(pkg, graph);
  const surface = await extractSurface(pkg, nativeDirs);
  chain.push({
    step: 'C',
    question: '鸿蒙有没有对应能力？',
    answer: surface.nativeCalls.length
      ? `提取到 ${surface.nativeCalls.length} 处系统 API 调用`
      : (fed.isHub ? `联邦主包，原生面在子包 ${fed.childPackages.join('/')} 中` : '未提取到系统 API'),
    reasons: [
      ...(fed.isHub
        ? [`判定 A 命中的"原生实现"来自 ${fed.delegated.join('/')} 的 default_package 委派，主包自身无原生目录`,
          `实际扫描目录：${surface.scannedDirs.join(', ') || '(未定位到子包)'}`]
        : []),
      ...surface.nativeCalls.slice(0, 8).map((c) => `${c.platform}:${c.api}${c.from && c.from !== pkg.name ? ` (来自 ${c.from})` : ''}`),
    ],
  });

  // 桌面专属联邦插件：结构上仅桌面、调用点被桌面守卫保护 → T-PLAT，不挂 T2?。
  // 必须在 N10 闸门之前判，否则会被当成"子包原生面未定位"误挂起。
  const desk = detectDesktopOnly(pkg, graph);
  if (fed.isHub && desk.isDesktopOnly) {
    chain.push({
      step: 'C→DESK',
      question: '这是桌面专属插件吗？鸿蒙是否触达？',
      answer: '桌面专属，鸿蒙不触达',
      reasons: desk.reasons,
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T-PLAT',
      typeLabel: '不适用（桌面专属插件，鸿蒙不注册）',
      confidence: 'high',
      decidedBy: 'desktop-only-hub',
      chain,
      actions: [{
        op: 'no-op',
        note: '不做鸿蒙化。引擎 ohos 构建不注册该插件；桌面调用点被平台守卫保护，鸿蒙不触达',
      }],
      gap: null,
      blockers: [],
      surface,
      unresolved: false,
      summary: `T-PLAT 桌面专属插件（仅 ${desk.platforms.join('/')}），鸿蒙不注册、不触达`,
    };
  }

  // N10 闸门：联邦主包 + 空 surface，不得据此判 T3。
  // 运行期降级为「单包未判定」，不再抛异常毁掉整轮 ——
  // 护栏仍被显式检查，只是处置从 fail-all 改成 fail-one。
  if (fed.isHub && surface.nativeCalls.length === 0) {
    const never = classifyNeverEvidence({ decidedBy: 'hub-empty-surface' }, 'N10');
    if (never.violation) return hubSurfaceUnresolvedResult(pkg, chain, surface, never);
  }

  // N8 闸门：unknown 不得判 T3
  if (eco.searchStatus === 'unknown') {
    chain.push({
      step: 'C→?',
      question: '生态检索不完备，能否判 T3？',
      answer: '不能（N8）',
      reasons: ['没搜到 ≠ 不存在。检索失败/离线/受限都会导致 unknown，包可能真实存在'],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T2?',
      typeLabel: '待定（生态检索不完备）',
      confidence: 'none',
      decidedBy: 'insufficient-search',
      chain,
      actions: [{ op: 'retry-search', note: '恢复网络后重跑；或人工确认适配包是否存在' }],
      gap: { kind: 'unknown-ecosystem', note: 'N8：unknown 不得判 T3' },
      blockers: [],
      surface,
      // 关键：这不是"未判定"，是"必须有结论"的待办项 —— Gate 2 会拦住
      unresolved: true,
      summary: 'T2? 待定：生态检索不完备，需重试或人工确认（不得按 N8 判 T3）',
    };
  }

  // 联邦 hub 没有 ohos 实现：不能用主包 generate-bridge，必须新建 <name>_ohos。
  const hubAction = federatedHubAction(pkg);
  if (hubAction) {
    chain.push({
      step: 'C→FED-T2',
      question: '联邦主包没有 ohos 实现，能直接在主包生成桥接吗？',
      answer: '不能',
      reasons: [
        `${pkg.name} 是联邦 hub，原生实现都在 default_package 子包，主包自身无原生目录`,
        '主包 platforms 没有 ohos；在主包生成 ArkTS 桥接不会被引擎注册',
        `正确动作：新建 ${hubAction.action.dependency}，并 patch 主包 pubspec 的 platforms.ohos.default_package`,
      ],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: hubAction.type,
      typeLabel: hubAction.typeLabel,
      confidence: 'high',
      decidedBy: hubAction.reason,
      chain,
      actions: [hubAction.action],
      gap: {
        kind: 'missing-ohos-implementation',
        capability: `${pkg.name} 的 ohos 平台实现`,
        note: `需要新建 ${hubAction.action.dependency}；不能把桥接生成到联邦主包`,
      },
      blockers: [],
      surface,
      unresolved: false,
      summary: `T2 联邦插件：需新建 ${hubAction.action.dependency} 实现包，不能在主包生成桥接`,
    };
  }

  // 判定 C 的结论：有对应能力 → T2；无 → T3
  // 这里用"提取到系统 API"作为"有对应能力"的代理判据，
  // 精确映射在 gen_bridge 阶段配 api-index 做（每条带 confidence）
  const canMap = surface.nativeCalls.length > 0;
  if (canMap) {
    // ★ 通道必须在**生成 summary 之前**填好 —— 否则摘要会印出 "0 通道"，
    // 与实际 surface 矛盾。这是"结论与事实必须同源"的纪律。
    const base = pkg.srcDir ? path.basename(pkg.srcDir) : null;
    surface.channels = (graph.channels ?? [])
      .filter((c) => base && c.inLocalDep && c.file.includes(base))
      .map((c) => ({ name: c.channel, kind: c.kind, file: c.file, line: c.line }));

    const channelDesc = surface.channels.length
      ? `${surface.channels.length} 通道（${surface.channels.map((c) => c.name).join(', ')}）`
      : '未扫到字面量通道名（可能动态拼接，需人工确认）';

    chain.push({
      step: 'C→T2',
      question: '是否判定为 T2 生成桥接？',
      answer: '是',
      reasons: [
        `提取到 ${surface.nativeCalls.length} 处系统 API 调用，需逐条查 api-index 做语义映射`,
        surface.permissions.length ? `权限：${surface.permissions.join(', ')}` : '未从 manifest 反推出权限',
        `通道：${channelDesc}`,
      ],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T2',
      typeLabel: '需生成桥接',
      confidence: 'medium', // 具体每条映射的置信度在 gen_bridge 阶段给出
      decidedBy: 'native-surface-extracted',
      chain,
      actions: [{ op: 'generate-bridge', note: '进入阶段 3：提取 → 映射 → 生成' }],
      gap: null,
      blockers: [],
      surface,
      summary: `T2 生成桥接（${surface.channels.length} 通道 / ${surface.nativeCalls.length} 处系统 API）`,
    };
  }

  // 无系统 API 也无生态 → T3
  const blockers = graph.blockers.filter((b) => b.package === pkg.name);
  chain.push({
    step: 'C→T3',
    question: '无对应能力，判 T3？',
    answer: '是',
    reasons: blockers.length
      ? blockers.map((b) => `${b.kind}: ${b.why}`)
      : ['未提取到系统 API 调用，且生态确认无适配'],
  });
  return {
    package: pkg.name,
    version: pkg.version,
    type: 'T3',
    typeLabel: '无法自动覆盖 · 显式降级',
    confidence: 'high',
    decidedBy: 'no-capability',
    chain,
    actions: [{
      op: 'generate-degraded-stub',
      // T3 的最低承诺：把不可用能力变成可诊断、可降级、可统计的缺口
      requirement: '生成可诊断空实现：抛 UnimplementedError 并带能力名，**不得**让它静默炸成 MissingPluginException',
      note: '同时进功能清单缺口表，供 device-verifier 逐条确认',
    }],
    gap: {
      kind: 'capability-unavailable',
      capability: pkg.name,
      blockers,
      note: 'T3 的承诺是"可诊断 + 可降级 + 可统计"，不是"能跑"',
    },
    blockers,
    surface,
    summary: `T3 显式降级（${blockers.length} 个阻塞项）`,
  };
}

/** 提取原生调用面（阶段 3a 的产出，triage 阶段先算出来复用） */
async function extractSurface(pkg, dirs) {
  const out = { package: pkg.name, channels: [], nativeCalls: [], permissions: [], scannedDirs: [] };
  if (!pkg.srcDir) return out;
  const roots = (dirs?.length ? dirs : [{ dir: pkg.srcDir, pkg: pkg.name }]).filter((r) => r.dir);

  // 通道：从 graph.channels 里筛出属于该包的
  // （由调用方填充，这里只占位）—— 实际在 triagePackage 外层做

  for (const root of roots) {
    out.scannedDirs.push(root.pkg);
    // Android 源码
    const androidSrc = path.join(root.dir, 'android', 'src', 'main');
    if (await isDir(androidSrc)) {
      const ktFiles = await walkDir(androidSrc, (p) => /\.(kt|java)$/.test(p));
      for (const f of ktFiles) {
        const t = await readText(f);
        for (const c of extractNativeCalls(t, 'android')) {
          out.nativeCalls.push({ ...c, from: root.pkg, file: path.relative(root.dir, f) });
        }
      }
      const manifest = await readText(path.join(androidSrc, 'AndroidManifest.xml'));
      out.permissions.push(...inferPermissions(manifest, null));
    }

    // iOS 源码（交叉对照，不作为生成依据）
    const iosSrc = path.join(root.dir, 'ios', 'Classes');
    if (await isDir(iosSrc)) {
      const swiftFiles = await walkDir(iosSrc, (p) => /\.(swift|m|mm)$/.test(p));
      for (const f of swiftFiles) {
        const t = await readText(f);
        for (const c of extractNativeCalls(t, 'ios')) {
          out.nativeCalls.push({ ...c, from: root.pkg, file: path.relative(root.dir, f) });
        }
      }
      const plist = await readText(path.join(root.dir, 'ios', 'Info.plist'));
      out.permissions.push(...inferPermissions(null, plist));
    }
  }

  out.permissions = [...new Set(out.permissions)];
  return out;
}

/** 递归列文件（本地小工具，避免与 shared 的 walk 语义纠缠） */
async function walkDir(root, filter, depth = 0) {
  if (depth > 8) return [];
  const out = [];
  let entries;
  try { entries = await (await import('node:fs/promises')).readdir(root, { withFileTypes: true }); } catch { return []; }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      if (['build', '.gradle', 'node_modules'].includes(e.name)) continue;
      out.push(...await walkDir(full, filter, depth + 1));
    } else if (e.isFile() && filter(full)) {
      out.push(full);
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 自检（负向单测）
// ─────────────────────────────────────────────────────────────

/**
 * 每条 NEVER 断言配一个"本应被它拒绝"的输入。
 *
 * **这是把文字判据变成工程资产的唯一办法**：判据写错则测试红。
 * 断言必须触发——如果 `assertNever` 没抛，说明断言失效了。
 */
export function runSelfTest() {
  const cases = [
    {
      id: 'N1',
      desc: '包名像已适配就判 T0',
      evidence: { decidedBy: 'package-name' },
      shouldThrow: true,
    },
    {
      id: 'N1',
      desc: '（正例）按 pubspec 字段判定',
      evidence: { decidedBy: 'pubspec-platforms-field' },
      shouldThrow: false,
    },
    {
      id: 'N2',
      desc: '用 HTTP 200 判仓库存在',
      evidence: { decidedBy: 'http-status' },
      shouldThrow: true,
    },
    {
      id: 'N2',
      desc: '（正例）走 API 404/200 的 JSON',
      evidence: { decidedBy: 'api-json' },
      shouldThrow: false,
    },
    {
      id: 'N3',
      desc: '用 pub.dev platforms 字段判鸿蒙支持',
      evidence: { decidedBy: 'pubdev-platforms' },
      shouldThrow: true,
    },
    {
      id: 'N4',
      desc: '用 flutter_shared_preferences 找兼容包',
      evidence: { searchedAs: ['flutter_shared_preferences'] },
      shouldThrow: true,
    },
    {
      id: 'N4',
      desc: '（正例）用 fluttertpc_<name>',
      evidence: { searchedAs: ['fluttertpc_shared_preferences', 'shared_preferences_ohos'] },
      shouldThrow: false,
    },
    {
      id: 'N4',
      desc: '（正例·回归）基名自带 flutter_ 时，<name>_ohos 形态不得误判',
      // flutter_secure_storage 实测踩到：包名本身以 flutter_ 开头，
      // 联合插件形态 flutter_secure_storage_ohos 也以 flutter_ 开头。
      // 第一版谓词在这个包上直接抛错，导致整个工程判不了型。
      evidence: {
        baseName: 'flutter_secure_storage',
        searchedAs: [
          'fluttertpc_flutter_secure_storage',
          'flutter_secure_storage_ohos',
          'flutter_secure_storage_ohos_plugin',
        ],
      },
      shouldThrow: false,
    },
    {
      id: 'N5',
      desc: '用 raw URL 取文件内容',
      evidence: { decidedBy: 'raw-url' },
      shouldThrow: true,
    },
    {
      id: 'N6',
      desc: '按 versions 顺序取"最新"',
      evidence: { decidedBy: 'version-order' },
      shouldThrow: true,
    },
    {
      id: 'N7',
      desc: '只搜了一个组织',
      evidence: { searchedOrgs: ['CPF'] },
      shouldThrow: true,
    },
    {
      id: 'N7',
      desc: '（正例）搜了多个来源',
      evidence: { searchedOrgs: ['CPF', 'pub.dev'] },
      shouldThrow: false,
    },
    {
      id: 'N8',
      desc: '把"没搜到"当"不存在"判 T3',
      evidence: { decidedBy: 'not-found', searchStatus: 'unknown' },
      shouldThrow: true,
    },
    {
      id: 'N8',
      desc: '（正例）确认不存在才判 T3',
      evidence: { decidedBy: 'not-found', searchStatus: 'confirmed-absent' },
      shouldThrow: false,
    },
    {
      id: 'N9',
      desc: '用候选包 url_launcher_ohos 的 platforms 判主包"已整合"',
      // 实跑踩到：url_launcher 6.3.2 主包 platforms 里没有 ohos，
      // 但候选包 url_launcher_ohos 自己有 → 判成 integrated-union → 动作是"零改动"。
      evidence: { decidedBy: 'candidate-package-platforms' },
      shouldThrow: true,
    },
    {
      id: 'N9',
      desc: '（正例）读主包自己的 platforms.ohos',
      evidence: { decidedBy: 'pubspec-platforms-field' },
      shouldThrow: false,
    },
    {
      id: 'N10',
      desc: '联邦主包主目录无 android/ → surface 为空 → 判 T3',
      // 实跑踩到：image_picker 1.2.1 是联邦主包，原生代码在 image_picker_android 里，
      // 主包目录下没有 android/ → surface 空 → 被判"鸿蒙没有这个能力"。
      evidence: { decidedBy: 'hub-empty-surface' },
      shouldThrow: true,
    },
    {
      id: 'N10',
      desc: '（正例）surface 已落到子包再判',
      evidence: { decidedBy: 'subpackage-surface' },
      shouldThrow: false,
    },
  ];

  // ── 结构判定的正向夹具 ──
  //
  // 这三个形态是实跑踩出来的（url_launcher 6.3.2 / shared_preferences 2.5.4 被判成
  // integrated-union，image_picker 1.2.1 被判成 T3）。夹具直接复刻真实 pubspec 形态，
  // 保证这三类结构不会再被混淆。
  const FED_HUB = {
    name: 'url_launcher', version: '6.3.2', srcDir: '/cache/url_launcher-6.3.2',
    pluginPlatforms: {
      android: { default_package: 'url_launcher_android' },
      ios: { default_package: 'url_launcher_ios' },
      web: { default_package: 'url_launcher_web' },
    },
    dirs: { android: false, ios: false, ohos: false },
  };
  const INTEGRATED = {
    name: 'shared_preferences', version: '2.5.4', srcDir: '/cache/shared_preferences-2.5.4',
    pluginPlatforms: {
      android: { default_package: 'shared_preferences_android' },
      ohos: { default_package: 'shared_preferences_ohos' },
    },
    dirs: { android: false, ios: false, ohos: false },
  };
  const NON_UNION = {
    name: 'flutter_secure_storage', version: '9.2.2', srcDir: '/cache/flutter_secure_storage-9.2.2',
    pluginPlatforms: { android: { package: 'com.it_nomads.fluttersecurestorage' } },
    dirs: { android: true, ios: true, ohos: false },
  };
  const FAKE_CANDIDATE = { name: 'url_launcher_ohos', latest: '6.3.0', exists: true, hasOhosPlatform: true };

  const structuralCases = [
    {
      // 真实基准项目暴露：护栏运行期抛异常导致 25 个包 0 产出。
      // 修法是「单包降级」，但护栏本身不许被削弱 —— 违反仍必须被识别出来。
      name: 'N10 护栏仍识别 hub-empty-surface 违规',
      got: classifyNeverEvidence({ decidedBy: 'hub-empty-surface' }, 'N10').violation,
      want: true,
    },
    {
      name: '联邦主包空 surface 降级为未判定，绝不判 T3',
      got: (() => {
        const r = hubSurfaceUnresolvedResult(
          { name: 'x', version: '1.0.0' }, [], { nativeCalls: [] },
          classifyNeverEvidence({ decidedBy: 'hub-empty-surface' }, 'N10'));
        return { type: r.type, unresolved: r.unresolved, decidedBy: r.decidedBy };
      })(),
      want: { type: 'T2?', unresolved: true, decidedBy: 'hub-surface-unresolved' },
    },
    {
      name: '单包判型异常降级后仍保留包名与断言编号，Gate2 必须拦住',
      got: (() => {
        const r = degradePackageFailure({ name: 'bad_pkg', version: '2.0.0' },
          new Error('[N10] boom\nstack'));
        return { package: r.package, assertion: r.runtimeError.assertion, unresolved: r.unresolved };
      })(),
      want: { package: 'bad_pkg', assertion: 'N10', unresolved: true },
    },
    {
      name: '未定位子包时不得把结论写成 T3 或 T0',
      got: (() => {
        const r = hubSurfaceUnresolvedResult({ name: 'y' }, [], null, { id: 'N10' });
        return ['T3', 'T0', 'T1'].includes(r.type);
      })(),
      want: false,
    },
    {
      name: '联邦主包·主包无 ohos → 未整合式',
      got: {
        isHub: detectFederated(FED_HUB).isHub,
        form: resolveUnionForm(FED_HUB, FAKE_CANDIDATE).form,
      },
      want: { isHub: true, form: 'unintegrated-union' },
    },
    {
      name: '主包自身声明 ohos → 整合式',
      got: {
        isHub: detectFederated(INTEGRATED).isHub,
        form: resolveUnionForm(INTEGRATED, FAKE_CANDIDATE).form,
      },
      want: { isHub: true, form: 'integrated-union' },
    },
    {
      name: '主包自带原生目录 → 非联合插件',
      got: {
        isHub: detectFederated(NON_UNION).isHub,
        form: resolveUnionForm(NON_UNION, FAKE_CANDIDATE).form,
      },
      want: { isHub: false, form: 'non-union' },
    },
    {
      // 负向：候选包的 hasOhosPlatform=true 不得影响主包形态
      name: '候选包有 ohos 但主包没有 → 仍是未整合式',
      got: resolveUnionForm(FED_HUB, { ...FAKE_CANDIDATE, hasOhosPlatform: true }).form,
      want: 'unintegrated-union',
    },
    {
      // 实跑踩到：主包 2.5.4 引入 SharedPreferencesAsync，
      // 而 pub.dev 上的适配包停在 2.2.0 → 三项 API 真机 FAIL。
      name: '适配包 minor 落后主包 → 判未对齐',
      got: checkAdapterVersionAlignment('2.5.4', '2.2.0').aligned,
      want: false,
    },
    {
      // url_launcher 6.3.0 对主包 6.3.2 实测全绿 —— patch 落后不拦
      name: '适配包仅 patch 落后 → 仍算对齐',
      got: checkAdapterVersionAlignment('6.3.2', '6.3.0').aligned,
      want: true,
    },
    {
      name: '适配包与主包同版本 → 对齐',
      got: checkAdapterVersionAlignment('2.5.4', '2.5.4').aligned,
      want: true,
    },
    {
      name: 'Settings.Secure 必须被识别为原生设备标识调用（OAID 映射入口）',
      got: extractNativeCalls('val id = Settings.Secure.getString(cr, Settings.Secure.ANDROID_ID)', 'android')[0]?.api ?? null,
      want: 'Settings.Secure.getString',
    },
    {
      name: '联邦 hub 无 ohos → create-ohos-implementation-package，不得 generate-bridge',
      got: (() => {
        const r = federatedHubAction(FED_HUB);
        return { type: r?.type, op: r?.action?.op, dep: r?.action?.dependency };
      })(),
      want: { type: 'T2', op: 'create-ohos-implementation-package', dep: 'url_launcher_ohos' },
    },
    {
      name: '主包已声明 ohos → federatedHubAction 返回 null（由 PRE0.6 判 T0）',
      got: federatedHubAction(INTEGRATED),
      want: null,
    },
  ];

  // ── 桌面专属联邦插件判定（detectDesktopOnly）的正向 + 负向夹具 ──
  const DESKTOP_HUB = {
    name: 'bitsdojo_window', version: '0.1.6', srcDir: '/cache/bitsdojo_window-0.1.6',
    pluginPlatforms: {
      windows: { default_package: 'bitsdojo_window_windows' },
      macos: { default_package: 'bitsdojo_window_macos' },
      linux: { default_package: 'bitsdojo_window_linux' },
    },
    dirs: { android: false, ios: false, ohos: false },
  };
  const GRAPH_WITH_GUARD = {
    platform_branches: [
      { kind: 'Platform.isWindows', text: 'return (Platform.isWindows ||' },
      { kind: 'Platform.isMacOS', text: 'Platform.isMacOS ||' },
      { kind: 'Platform.isLinux', text: 'Platform.isLinux ||' },
    ],
  };
  const desktopCases = [
    {
      // 正向：仅桌面平台 + 桌面守卫 → 判桌面专属
      name: '仅桌面平台且有桌面守卫 → isDesktopOnly=true',
      got: detectDesktopOnly(DESKTOP_HUB, GRAPH_WITH_GUARD).isDesktopOnly,
      want: true,
    },
    {
      // 负向①：含 android 的联邦插件必须不被误判（这是最危险的误判方向）
      name: '含 android 平台 → isDesktopOnly=false（负向）',
      got: detectDesktopOnly(
        { ...DESKTOP_HUB, pluginPlatforms: { ...DESKTOP_HUB.pluginPlatforms, android: { default_package: 'x_android' } } },
        GRAPH_WITH_GUARD).isDesktopOnly,
      want: false,
    },
    {
      // 负向②：结构是桌面但工程无桌面守卫 → 双证据缺一，不判
      name: '桌面结构但无守卫证据 → isDesktopOnly=false（负向）',
      got: detectDesktopOnly(DESKTOP_HUB, { platform_branches: [] }).isDesktopOnly,
      want: false,
    },
    {
      // 负向③：含 ohos 平台 → 不是桌面专属
      name: '含 ohos 平台 → isDesktopOnly=false（负向）',
      got: detectDesktopOnly(
        { ...DESKTOP_HUB, pluginPlatforms: { ...DESKTOP_HUB.pluginPlatforms, ohos: { default_package: 'x_ohos' } } },
        GRAPH_WITH_GUARD).isDesktopOnly,
      want: false,
    },
  ];
  const desktopResults = desktopCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'DESK',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

  const structuralResults = structuralCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'STRUCT',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

  // ── Gate 2 结论（GATE）：空集合必须与"全判完"区分开（P-66）──
  const gateCases = [
    {
      // ★ 核心用例：0 条目。旧实现给出 open=false 但 reason="全部 0 个条目均有明确
      //   结论"且 coverage=1 —— 一句"没判"被写成"判完了、还满分"。
      name: '空 packages：必须报 emptyScan，coverage=null，open=false',
      got: (() => { const g = computeGate2({ results: [], byType: {}, unresolved: [] }); return [g.open, g.emptyScan, g.coverage]; })(),
      want: [false, true, null],
    },
    {
      name: '空 packages 的 reason 必须说"没有任何条目可判"，不得说"均有明确结论"',
      got: (() => { const g = computeGate2({ results: [], byType: {}, unresolved: [] }); return /没有任何条目可判/.test(g.reason) && !/均有明确结论/.test(g.reason); })(),
      want: true,
    },
    {
      name: '全部判定完成（无未判定）：开闸，coverage=1',
      got: (() => { const g = computeGate2({ results: [{ type: 'T1' }, { type: 'T2' }], byType: { T1: 1, T2: 1 }, unresolved: [] }); return [g.open, g.emptyScan, g.coverage]; })(),
      want: [true, false, 1],
    },
    {
      name: '有未判定项：关闸，coverage 如实反映比例',
      got: (() => { const g = computeGate2({ results: [{ type: 'T1' }, { type: 'T?' , unresolved: true }, ], byType: { T1: 1 }, unresolved: [{ package: 'x' }] }); return [g.open, g.coverage]; })(),
      want: [false, 0.5],
    },
  ];
  const gateResults = gateCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'GATE',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

  const results = cases.map((c) => {
    let threw = false;
    let err = null;
    try {
      assertNever(c.evidence, c.id);
    } catch (e) {
      threw = true;
      err = e.message.split('\n')[0];
    }
    const pass = threw === c.shouldThrow;
    return {
      assertion: c.id,
      desc: c.desc,
      expectThrow: c.shouldThrow,
      didThrow: threw,
      pass,
      error: err,
    };
  });

  const all = [...results, ...structuralResults, ...desktopResults, ...gateResults];
  return {
    total: all.length,
    pass: all.filter((r) => r.pass).length,
    fail: all.filter((r) => !r.pass).length,
    results: all,
  };
}

// ─────────────────────────────────────────────────────────────
// Gate 2 结论（纯函数，可被合成用例验证）
// ─────────────────────────────────────────────────────────────

/**
 * 根据判定结果算出 Gate 2 的结论。
 *
 * ★ 为什么抽成纯函数（P-66）：这套分支原本内联在 mainFn 里，于是"结果为空时说什么"
 *   只能靠跑真实工程才能观察到。实测 l3_localsend 撞出来的原话是：
 *
 *     summary: { total: 0, unresolved: 0, coverage: 1 }
 *     gate:    { open: false, reason: "全部 0 个条目均有明确结论（T0=0 T1=0 …）" }
 *
 *   同一份 payload 里，`open: false` 说"闸门关着"，`reason` 说"全部都有明确结论"，
 *   `coverage: 1` 说"覆盖率满分"。三处互相矛盾，而其中两处都在为"这工程没问题"背书。
 *   真相是上游 packages 为空 —— 一条都没判。
 *
 *   空集合恒等式（`every()` 在 [] 上为真、`unresolved=0` 因此"零未判定"、除以自身得 1）
 *   让"什么都没做"自动满足所有"做完了"的判据。这类 bug 读代码看不出来，
 *   只有把结论函数单独喂一个空集合才抓得住。
 *
 * @param {{results: object[], byType: object, unresolved: object[]}} st
 * @returns {{open:boolean, emptyScan:boolean, coverage:number|null, reason:string, nextAction:string}}
 */
export function computeGate2({ results = [], byType = {}, unresolved = [] } = {}) {
  const emptyScan = results.length === 0;
  const open = !emptyScan && unresolved.length === 0;
  // ★ 0 条目时覆盖率是 null 而不是 1：null 表示"没量到"，1 表示"满分"。
  //   把它们混为一谈，等于让"没跑"和"全对"在报表上完全同形。
  const coverage = emptyScan ? null : (results.length - unresolved.length) / results.length;
  const reason = emptyScan
    ? '**没有任何条目可判**：project-graph.json 里 packages 为空 —— 这不是"全部判完"，'
      + '是上游没扫到东西（先看 graph.gatePreview.emptyScan / depsResolved.executedIn，'
      + '不要据此认为工程无依赖）'
    : unresolved.length === 0
      ? `全部 ${results.length} 个条目均有明确结论（T0=${byType.T0 ?? 0} T1=${byType.T1 ?? 0} `
        + `T2=${byType.T2 ?? 0} T3=${byType.T3 ?? 0}，平台实现包=${byType['T-PLAT'] ?? 0}，`
        + `不适用=${byType['T-NA'] ?? 0}）`
      : `${unresolved.length} 个依赖未判定：${unresolved.map((r) => r.package).join(', ')}`;
  const nextAction = emptyScan
    ? '回到阶段 2：确认扫描定位到的应用包目录与 flutter 可执行路径后重跑 scan_project.mjs'
    : unresolved.length === 0
      ? 'node scripts/patch_ohos.mjs --project <dir> --plan <migration-plan.json>'
      : '恢复网络重跑，或人工确认未判定项；「待定」不是结论，是没做完';
  return { open, emptyScan, coverage, reason, nextAction };
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

async function mainFn() {
  const args = parseArgs();

  // 自检模式：跑负向单测后退出
  if (args['self-test']) {
    const r = runSelfTest();
    await emit({
      schema: 'flutter-ohos-expert/triage-selftest@1',
      ok: r.fail === 0,
      ...r,
    }, { exitCode: r.fail === 0 ? 0 : 1 });
    return;
  }

  const graphPath = args.graph ? path.resolve(args.graph) : null;
  if (!graphPath) {
    await emit({
      schema: 'flutter-ohos-expert/triage@1',
      ok: false,
      error: { code: 'MISSING_GRAPH', message: '需要 --graph <project-graph.json>（先跑 scan_project.mjs）' },
    }, { exitCode: 2 });
    return;
  }
  const graphJson = await readJson(graphPath);
  if (!graphJson.value) {
    await emit({
      schema: 'flutter-ohos-expert/triage@1',
      ok: false,
      error: { code: 'BAD_GRAPH', message: `${graphPath} 不可读或不是合法 JSON：${graphJson.error}` },
    }, { exitCode: 2 });
    return;
  }
  const graph = graphJson.value;

  const outPath = args.out
    ? path.resolve(args.out)
    : path.join(path.dirname(graphPath), ARTIFACTS.triage);

  const opts = { offline: Boolean(args.offline) };

  // 对每个包执行判定链。单包异常只降级该包，不许让整轮判型 0 产出。
  const results = [];
  const runtimeErrors = [];
  for (const pkg of graph.packages ?? []) {
    if (pkg.name === 'flutter' || pkg.name === 'flutter_test') continue;
    try {
      results.push(await triagePackage(pkg, { graph, opts }));
    } catch (err) {
      const degraded = degradePackageFailure(pkg, err);
      results.push(degraded);
      runtimeErrors.push({ package: degraded.package, ...degraded.runtimeError });
    }
  }

  // ── Gate 2 判定 ──
  // 零"未判定"：T2? / T? 视为未判定，会拦住闸门
  // T-NA（应用自身 / SDK 内置）**不计入**未判定 —— 它们不是"没判完"，而是"不适用"
  const unresolved = results.filter((r) => r.unresolved);
  const byType = { T0: 0, T1: 0, T2: 0, T3: 0, 'T-NA': 0, 'T-PLAT': 0 };
  for (const r of results) {
    if (byType[r.type] != null) byType[r.type] += 1;
  }
  const gate2 = computeGate2({ results, byType, unresolved });

  const payload = {
    schema: 'flutter-ohos-expert/triage@1',
    ok: true,
    generatedAt: new Date().toISOString(),
    source: graphPath,
    project: graph.project?.name ?? null,
    offline: opts.offline,
    // 单包降级明细：护栏触发/运行期异常都留痕，不许静默吞掉
    runtimeErrors,
    degraded: results.filter((r) => r.decidedBy === 'hub-surface-unresolved'
      || r.decidedBy === 'triage-runtime-error').map((r) => ({
        package: r.package, decidedBy: r.decidedBy, assertion: r.runtimeError?.assertion ?? r.neverViolation?.id ?? null,
      })),
    // 断言表随结果一起输出，让验收方看到"我们明确不做哪些推理"
    neverAssertions: NEVER_ASSERTIONS.map((a) => ({ id: a.id, rule: a.rule, why: a.why, correct: a.correct })),
    summary: {
      total: results.length,
      ...byType,
      unresolved: unresolved.length,
      // 判定链覆盖率：每一型都必须有明确结论。
      // 0 条目时为 null（不是 1）—— 见 computeGate2 的注释。
      coverage: gate2.coverage,
    },
    gate: {
      id: 'Gate2',
      name: '形态判定',
      open: gate2.open,
      emptyScan: gate2.emptyScan,
      reason: gate2.reason,
      nextAction: gate2.nextAction,
    },
    packages: results,
  };

  await emit(payload, { outPath, exitCode: payload.gate.open ? 0 : 1 });
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('triage_plugins', mainFn);