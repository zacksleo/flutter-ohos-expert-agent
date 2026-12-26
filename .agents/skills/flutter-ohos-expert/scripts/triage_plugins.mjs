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
import { assessPubEnv, readFlutterCacheVersion } from './shared/runtime-match.mjs';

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
/**
 * T1「纯 Dart」必查项：包内平台分支（P-152）。
 *
 * ★ 旧版正则只有 `Platform.is|TargetPlatform.|defaultTargetPlatform`，
 *   漏掉 `Platform.operatingSystem` —— 而 system_info2 4.2.0 的**全部** 19 处
 *   平台分支都是 `switch (Platform.operatingSystem)`，于是判型输出
 *   "T1 纯 Dart，已检查平台分支（未发现裸分支）"，真机 `UnsupportedError`。
 *
 * 漏检方向最危险：结论写的是"已检查"，读的人不会再查。
 */
export const RISKY_BRANCH_RE = /Platform\.is|TargetPlatform|defaultTargetPlatform|operatingSystem/;

/** switch 形态是硬失败（整包不可用），要与"落到 else"区分开 */
export const PACKAGE_BREAKING_BRANCH_KINDS = new Set([
  'switch (Platform.operatingSystem)',
  // P-196：TargetPlatform 是枚举，OHOS SDK 多一个 ohos 值 → 没有 default 的 switch 编译失败
  'switch (TargetPlatform)',
]);

export function selectRiskyPlatformBranches(branches) {
  return (branches ?? []).filter((b) => RISKY_BRANCH_RE.test(String(b?.kind ?? '')));
}

function siteBelongsToPackage(site, pkg) {
  if (site.package !== undefined) return site.package === pkg.name;
  if (!site.inLocalDep || !pkg.srcDir) return false;
  const subdir = path.basename(pkg.srcDir);
  return String(site.file ?? '').split(/[\\/]/).some((segment) => segment === subdir);
}

export function hasNativeImplementation(pkg, channels = []) {
  const reasons = [];
  const platforms = pkg.pluginPlatforms ?? {};
  const nativePlatforms = Object.keys(platforms).filter((k) => ['android', 'ios', 'macos', 'windows', 'linux'].includes(k));
  if (nativePlatforms.length) {
    reasons.push({ site: 'pubspec.platforms', hit: nativePlatforms });
  }
  if (pkg.dirs?.android) reasons.push({ site: 'dir.android', hit: true });
  if (pkg.dirs?.ios) reasons.push({ site: 'dir.ios', hit: true });
  const pkgChannels = channels.filter((c) => siteBelongsToPackage(c, pkg));
  if (pkgChannels.length) {
    reasons.push({ site: 'dart.channels', hit: pkgChannels.map((c) => `${c.kind}:${c.channel ?? ''}`) });
  }
  return { hasNative: reasons.length > 0, reasons };
}

/**
 * 适配包版本与主包版本的对齐检查。
 *
 * ★ 真机对照（同一台 HarmonyOS PC、同一份主包）证明：**版本号没有判别力**。
 *
 *   · battery_plus 7.1.2 + battery_plus_ohos 0.0.3
 *     → 版本号差一个大版本，适配包 Dart 侧甚至是 0 字节，但 ArkTS 注册了
 *       同名 MethodChannel，真机 getBatteryLevel=100 / state=full —— 完全可用。
 *   · shared_preferences 2.5.6 + shared_preferences_ohos 2.2.0
 *     → minor 落后，旧 API 全绿，新 API `SharedPreferencesAsync` 抛
 *       "The SharedPreferencesAsyncPlatform instance must be set."。
 *
 * 所以本函数只产出**风险提示**，绝不直接阻断 T0：
 *   · 同一 major 且 candidate minor 落后 → `aligned:false`（需审计，不可直接断定不可用）
 *   · major 不同（适配包独立发版的常态）→ `aligned:null`（版本号不可比）
 *   · 同 major 同 minor → 仅说明版本号未报警，仍需按接口覆盖审计
 * 真正的判据是 `audit_adapter_surface.mjs` 的接口覆盖 / 通道兼容。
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
  if (b.major !== a.major) {
    return {
      aligned: null,
      reason: 'version-series-incomparable',
      warning: `适配包 ${candidateVersion} 与主包 ${mainVersion} 不在同一版本序列`
        + '（适配包通常独立发版，跨 major 不代表不可用；真机实例：battery_plus_ohos 0.0.3 对 battery_plus 7.1.2 实测可用）。'
        + '版本号本身不能说明能力面，必须跑 scripts/audit_adapter_surface.mjs：'
        + '接口全覆盖/通道同名 → 可用；缺抽象类或安装约束冲突 → 按 T2 换源或自建。',
    };
  }
  if (b.minor < a.minor) {
    return {
      aligned: false,
      reason: 'candidate-in-same-series-behind',
      warning: `适配包 ${candidateVersion} 在同一 major 系列里落后主包 ${mainVersion} 的 minor：`
        + '存在"主包新增抽象类、适配包未实现"的风险（真机实例：shared_preferences 2.5.6 + '
        + 'shared_preferences_ohos 2.2.0 缺 SharedPreferencesAsyncPlatform）。'
        + '这不是阻断结论 —— 必须跑 scripts/audit_adapter_surface.mjs 确认缺的是哪个接口面。',
    };
  }
  return { aligned: true, reason: 'ok', warning: null };
}

/**
 * 识别"鸿蒙适配实现包"（不是主包、也不是其它平台的实现包）。
 *
 * 结构证据两条，任一即可：
 *   · pubspec `plugin.implements: <parent>` 且自身 platforms 含 ohos
 *   · 包名 `<parent>_ohos`，且 graph 里确实存在 parent、而 parent 自己**不含** ohos
 *
 * 之所以要单独判：这类包是阶段 2 的 T0 输入，但旧逻辑把它们当成
 *   · `plugin-implements` → T-PLAT（"非参与平台的实现包"，完全反了）
 *   · `main-package-declares-ohos` → "整合式联合插件"（它根本不是主包）
 * 结果真机可用的适配包被标成"不用管"，排查方向直接跑偏。
 */
export function detectOhosAdapter(pkg, packages = []) {
  const plats = Object.keys(pkg?.pluginPlatforms ?? {});
  if (!plats.includes('ohos')) return null;
  const parentName = pkg.pluginImplements
    ?? (pkg.name && pkg.name.endsWith('_ohos') ? pkg.name.slice(0, -5) : null);
  if (!parentName) return null;
  const parent = packages.find((p) => p?.name === parentName);
  if (!parent) return null;
  if (parent.pluginPlatforms?.ohos) return null;
  return {
    parent: parentName,
    evidence: pkg.pluginImplements ? 'plugin-implements' : 'name-sibling-parent-without-ohos',
  };
}

/**
 * T0 换源的三形态判定（SKILL.md 的二·阶段2 表格的代码化）。
 *
 * **判据只看主包**：
 *   · 主包 platforms 已有 ohos        → integrated-union   加依赖即生效
 *   · 主包是联邦主包但未声明 ohos      → unintegrated-union 宿主 pubspec 加适配包依赖
 *   · 主包自带原生目录（非联合插件）    → non-union         宿主 pubspec 加适配包依赖（主包不动）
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
 * T0 的接入动作：**只在宿主 pubspec 加适配包依赖**，不改 pub-cache 主包。
 *
 * 真机对照（flutter_ohos_plugin_lab）：
 *   · battery_plus_ohos（非联合）：Dart 侧 0 字节，ArkTS 注册同名 MethodChannel → 可用；
 *   · url_launcher_ohos（未整合式）：适配包 dartPluginClass 由注册器设平台实例 → 可用。
 * 旧动作 `override-dependency` 会改写 pub-cache，下一次 pub get 即被覆盖，且真机并不需要。
 * 抽成函数是为了让单测能钉住"不得回退成 override-dependency"。
 */
export function adapterIntegrationAction(form, candidate) {
  return {
    op: form === 'integrated-union' ? 'none' : 'patch-main-pubspec',
    dependency: candidate.name,
    version: candidate.latest,
  };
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

/**
 * 读取某个包 `lib/` 下的全部 Dart 源码（相对包根路径 + 文本）。
 *
 * 只读 `lib/`：原生面审计（FFI / 平台接口默认实现）看的是 Dart 侧契约，
 * 原生目录已由 extractSurface 处理。返回空数组表示"没读到"，调用方不得据此下结论。
 */
async function readPackageDartSources(srcDir) {
  if (!srcDir) return [];
  const libDir = path.join(srcDir, 'lib');
  if (!(await isDir(libDir))) return [];
  const files = await walkDir(libDir, (p) => p.endsWith('.dart'));
  const out = [];
  for (const f of files) out.push({ file: path.relative(srcDir, f), text: await readText(f) });
  return out;
}

/**
 * FFI 原生面识别（纯函数，可直接单测）。
 *
 * 判据：源码出现 `import 'dart:ffi'`，或 `DynamicLibrary.open/process(...)`。
 *
 * **为什么需要它**：联邦 hub 的系统 API 提取为空有两种完全不同的原因——
 *   ① 子包真的没有原生实现（N10：未定位，不得判 T3）；
 *   ② 原生面在 FFI 层（`DynamicLibrary.open('libfoo.so')`），不在 MethodChannel 层。
 * 把 ② 当成 ① 会永远挂起；把 ② 判成 T3 会漏掉"交叉编译原生库"这条正确路径。
 *
 * @param {Array<{file?:string,text?:string,pkg?:string}>} sources
 * @returns {{hasFfi:boolean, hits:Array<{file:string|null,pkg:string|null,kind:string}>}}
 */
export function detectFfiSources(sources) {
  const hits = [];
  for (const s of sources ?? []) {
    // 去掉块注释与整行注释，避免"注释里提了一句 DynamicLibrary"被当成真实 FFI 依赖。
    const text = String(s?.text ?? '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(/\r?\n/)
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n');
    const importsFfi = /import\s+['"]dart:ffi['"]/.test(text);
    const dynamicOpen = /DynamicLibrary\.(open|process)\s*\(/.test(text);
    if (importsFfi || dynamicOpen) {
      hits.push({
        file: s?.file ?? null,
        pkg: s?.pkg ?? null,
        kind: dynamicOpen ? 'dynamic-library' : 'dart-ffi-import',
      });
    }
  }
  return { hasFfi: hits.length > 0, hits };
}

/**
 * 平台接口默认实现审计（纯函数，可直接单测）。
 *
 * 联邦 hub 在 OHOS 上没有 ohos 平台实现注册时，会落到 platform_interface 的
 * `static ... _instance = <Default>()` 默认值。默认实现决定"能否零改动跑"：
 *
 *   · 默认实现体抛 UnsupportedError / UnimplementedError → 该平台不被支持，
 *     运行即抛（opus_flutter 的 OpusFlutterPlatformUnsupported）→ 不能判 T1；
 *   · 默认实现体不抛、直接 return（pointer_interceptor 的 DefaultPointerInterceptor
 *     返回 child）→ 纯 Dart 可用，且与 Android 同构（Android 也无原生实现）。
 *
 * 两条独立证据同时成立才给结论：① 存在静态默认实例赋值；② 默认类的方法体不抛。
 * 缺任一条（found=false / throws=null）时调用方必须退回"未判定"，不得猜。
 *
 * @param {Array<{file?:string,text?:string}>} sources 平台接口包的全部 Dart 源码
 */
export function auditPlatformDefault(sources) {
  const files = (sources ?? []).filter((s) => s?.text);
  const all = files.map((s) => s.text).join('\n');
  const assign = all.match(/static\s+[\w<>,?.]+\s+_instance\s*=\s*(?:new\s+)?([A-Z]\w*)\s*\(/);
  if (!assign) {
    return { found: false, defaultClass: null, throws: null, evidence: ['platform-interface-no-static-default'] };
  }
  const defaultClass = assign[1];
  const clsIdx = all.search(new RegExp(`class\\s+${defaultClass}\\b`));
  if (clsIdx < 0) {
    return {
      found: true, defaultClass, throws: null,
      evidence: [`default-class=${defaultClass}`, 'default-class-body-not-found'],
    };
  }
  const braceStart = all.indexOf('{', clsIdx);
  let depth = 0;
  let braceEnd = -1;
  for (let i = braceStart; i < all.length; i += 1) {
    if (all[i] === '{') depth += 1;
    else if (all[i] === '}') {
      depth -= 1;
      if (depth === 0) { braceEnd = i; break; }
    }
  }
  const body = braceEnd > braceStart ? all.slice(braceStart, braceEnd + 1) : '';
  const throws = /throw\s+(?:new\s+)?(UnsupportedError|UnimplementedError|StateError)\b/.test(body);
  return {
    found: true,
    defaultClass,
    throws,
    evidence: [`default-class=${defaultClass}`, throws ? 'default-body-throws' : 'default-body-returns'],
  };
}

/**
 * 联邦 hub 空 surface 的**唯一判型入口**：把证据映射成结论，四条互斥分支。
 *
 * 分支顺序即优先级，且每条都要求证据完备：
 *   ① 默认实现存在且不抛 → T1（纯 Dart，与 Android 同构）
 *   ② 存在 FFI 原生库 → T2-FFI（交叉编译 + 新建实现），比 ③ 更具体，故排在前
 *   ③ 默认实现存在但抛异常 → T2-NOIMPL（默认是占位桩，必须新建实现）
 *   ④ 其余（found=false / throws=null / 无 FFI）→ UNRESOLVED（证据不全，不得给结论）
 *
 * ★ 为什么把 ④ 单列：实测 l1_xiaozhi(opus_flutter) 与 l2_wonderous(pointer_interceptor)
 *   都是联邦 hub + 空 surface，成因却相反。把「证据不全」与「需要实现」混成同一个 T2?，
 *   会让 Gate 2 永远关不上，也会把「没做完」伪装成结论。
 *
 * @param {{found:boolean,throws:(boolean|null),defaultClass:string|null,evidence:string[]}} def
 * @param {{hasFfi:boolean}} ffi
 * @returns {"T1"|"T2-FFI"|"T2-NOIMPL"|"UNRESOLVED"}
 */
export function decideHubEmptySurface(def, ffi) {
  if (def?.found && def.throws === false) return "T1";
  if (ffi?.hasFfi) return "T2-FFI";
  if (def?.found && def.throws === true) return "T2-NOIMPL";
  return "UNRESOLVED";
}
/**
 * 为"联邦 hub + 空 surface"的审计收集证据：平台接口源码 + hub/子包 FFI 源码。
 *
 * 平台接口包按 `<hub>_platform_interface` 定位；找不到再退回 hub 的
 * `*_platform_interface` 直接依赖。两者都拿不到时 piSources 为空，
 * auditPlatformDefault 会返回 found=false，从而不会误判 T1。
 */
async function gatherFederatedAuditSources(pkg, graph, fed, edges) {
  const packages = graph?.packages ?? [];
  const depNames = edges?.get?.(pkg.name) ?? [];
  const piCandidates = [
    `${pkg.name}_platform_interface`,
    ...depNames.filter((n) => /_platform_interface$/.test(n)),
  ];
  let piPkg = null;
  for (const name of piCandidates) {
    piPkg = packages.find((p) => p.name === name) ?? null;
    if (piPkg) break;
  }
  const piSources = piPkg?.srcDir ? await readPackageDartSources(piPkg.srcDir) : [];

  const roots = [{ pkg: pkg.name, dir: pkg.srcDir }];
  for (const child of fed.childPackages) {
    const node = packages.find((p) => p.name === child);
    if (node?.srcDir) roots.push({ pkg: child, dir: node.srcDir });
  }
  if (piPkg?.srcDir) roots.push({ pkg: piPkg.name, dir: piPkg.srcDir });

  const ffiSources = [];
  for (const r of roots) {
    if (!r.dir) continue;
    for (const f of await readPackageDartSources(r.dir)) ffiSources.push({ ...f, pkg: r.pkg });
  }
  return { piPkg, piSources, ffiSources };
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
    // 社区 `_harmonyos` 系列（image_picker_harmonyos / shared_preferences_harmonyos /
    // path_provider_harmonyos / url_launcher_harmonyos 实测存在）。search_ohos_adaptation
    // 早已按 `_harmonyos` 后缀检索，但 triage 的候选名漏了这一形态，导致
    // image_picker 这类联邦 hub 明明有现成 `_harmonyos` 实现却被判"需新建 image_picker_ohos"。
    harmonyos: `${name}_harmonyos`,
  };
}

/**
 * pub 检索 API 的基础地址。
 *
 * ★ 为什么可配置（真机实测）：
 *   候选适配包探测走的是 `https://pub.dev/api/packages/<name>`。在 HarmonyOS PC
 *   真机上单次请求约 2.8s，而 `PUB_HOSTED_URL=https://pub.flutter-io.cn` 镜像
 *   同接口约 0.16s（相差约 17 倍）。l3_proxypin 实测：30 个原生插件 × 4 个候选名
 *   顺序探测，240s 的 triage 阶段超时被杀，stdoutBytes=0，整条流水线在阶段 2 断掉。
 *   复用用户已经设好的 PUB_HOSTED_URL 是最小改动：pub get 与生态检索走同一个源，
 *   不会出现"包装上了、适配包探测却超时"的半连通状态。
 *
 * 优先级：FOH_PUB_API_BASE（显式覆盖）> PUB_HOSTED_URL（镜像）> https://pub.dev。
 * 末尾斜杠会被去掉，避免拼出 `//api/packages`。
 */
export function resolvePubApiBase(env = process.env) {
  const raw = String(env?.FOH_PUB_API_BASE || env?.PUB_HOSTED_URL || 'https://pub.dev').trim();
  const base = raw.replace(/\/+$/, '');
  return base || 'https://pub.dev';
}

/**
 * 候选探测的并发度。默认 8，可用 FOH_PUB_PROBE_CONCURRENCY 调整，上限 16。
 *
 * 4 个候选名之间没有依赖，串行探测纯属浪费。并发后单个包的探测时延从
 * `4 × 单次请求` 降到约 `1 × 单次请求`；并发上限 16 是防止把镜像/网络打满。
 * 非法值（空串、0、负数、非数字）一律回落默认 8 —— 不静默变成"串行"。
 */
export function resolvePubProbeConcurrency(env = process.env) {
  const n = Number.parseInt(String(env?.FOH_PUB_PROBE_CONCURRENCY ?? ''), 10);
  if (!Number.isFinite(n) || n < 1) return 8;
  return Math.min(n, 16);
}

/**
 * 有界并发 map：结果按输入顺序返回（不按完成顺序），保证 triage.json 逐字节可复现。
 */
/**
 * 把检索口径（源 base + 并发度）落进 B 步骤的 evidence，便于验收时逐条复核。
 * 离线模式没有 pubApiBase，返回空对象，JSON 里就不出现这两个字段。
 */
export function ecosystemChainEvidence(eco) {
  if (!eco || !eco.pubApiBase) return {};
  return { evidence: { pubApiBase: eco.pubApiBase, probeConcurrency: eco.probeConcurrency } };
}

export async function mapLimit(items = [], limit = 8, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const width = Math.max(1, Math.min(limit, items.length));
  const worker = async () => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  return out;
}

/**
 * 从版本号里取 major。解析不出来（null / 非数字 / 缺失）返回 null —— 不做猜测。
 */
export function parseMajorVersion(version) {
  const m = /^\s*v?(\d+)\./.exec(String(version ?? ''));
  if (!m) return null;
  return Number(m[1]);
}

/**
 * 从检索候选里挑出**真正可用**的适配包：必须 exists===true 且 hasOhosPlatform===true。
 *
 * ★ 只按"包存在"挑选是错的：同名包可能存在却没声明 platforms.ohos（或 pubspec 解析失败），
 *   拿它当"已适配"会让结论变成假的。hasOhosPlatform 缺失（解析失败）同样不接受 ——
 *   这时正确结论是 unknown（N8），不是 confirmed-exists。
 *
 * ★ 同代优先（l2_deer 实测）：`device_info_plus_ohos 0.0.8` 与 `device_info_plus_harmonyos
 *   13.3.0` 同时存在时，候选检索顺序（_ohos 先于 _harmonyos）会挑中 0.0.8；而 0.0.8 的
 *   接口包约束停在 7.x，与主包 13.x 要求的 8.1.0 无交集，`flutter pub get` 直接报
 *   version solving failed。把"候选 major 与主包 major 相同"的候选优先，可以不改主包版本
 *   就落到同代适配包（同代 = 适配包按主包版本序列发版，接口代际天然一致）。
 *   major 拿不到时保持原顺序（不臆断），battery_plus 7.1.2 + battery_plus_ohos 0.0.3
 *   这种"独立发版序列但真机可用"的实例因此不受影响。
 *
 * 抽成纯函数是为了能被单测直接钉住"存在但无 ohos ≠ 适配"与"同代优先"。
 */
export function pickEcosystemHit(candidates = [], mainVersion = null) {
  const usable = (candidates ?? []).filter((c) => c.exists === true && c.hasOhosPlatform === true);
  if (!usable.length) return null;
  const mainMajor = parseMajorVersion(mainVersion);
  if (mainMajor !== null) {
    const aligned = usable.find((c) => parseMajorVersion(c.latest ?? c.version) === mainMajor);
    if (aligned) return aligned;
  }
  return usable[0];
}

/**
 * 候选选择的可复核证据：列出生效候选与每个候选被判为"可用/不可用"的原因。
 * 下游（triage 报告、patch_ohos 注入）据此说明为什么是这个包而不是另一个。
 */
export function explainEcosystemPick(candidates = [], mainVersion = null) {
  const usable = (candidates ?? []).filter((c) => c.exists === true && c.hasOhosPlatform === true);
  const picked = pickEcosystemHit(candidates, mainVersion);
  const mainMajor = parseMajorVersion(mainVersion);
  return {
    mainVersion: mainVersion ?? null,
    mainMajor,
    picked: picked?.name ?? null,
    pickedVersion: picked?.latest ?? picked?.version ?? null,
    reason: !picked
      ? 'no-usable-candidate'
      : (mainMajor !== null && parseMajorVersion(picked.latest ?? picked.version) === mainMajor
        ? 'same-generation-preferred'
        : 'first-usable-by-search-order'),
    considered: (candidates ?? []).map((c) => ({
      name: c.name,
      version: c.latest ?? c.version ?? null,
      usable: c.exists === true && c.hasOhosPlatform === true,
      exists: c.exists ?? null,
      hasOhosPlatform: c.hasOhosPlatform ?? null,
    })),
    rejected: usable
      .filter((c) => c !== picked)
      .map((c) => `${c.name}@${c.latest ?? c.version ?? '?'}：${
        mainMajor !== null
          ? `major≠${mainMajor}，排在同代候选之后`
          : '检索顺序靠后'
      }`),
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
  const searchedAs = [names.cpf, names.union, names.unionAlt, names.harmonyos];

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

  const apiBase = resolvePubApiBase(opts.env ?? process.env);
  const probeConcurrency = resolvePubProbeConcurrency(opts.env ?? process.env);
  const probe = async (cand) => {
    // 查 pub 检索 API。注意 N3：不看 platforms 字段，只看包是否存在及其 pubspec
    const url = `${apiBase}/api/packages/${encodeURIComponent(cand)}`;
    const r = await run('curl', ['-sS', '-m', '12', '-o', '/dev/null', '-w', '%{http_code}', url],
      { timeoutMs: 20_000 });
    const code = r.stdout.trim();
    if (code === '200') {
      // 取 pubspec 看是否真有 ohos 平台声明（N1/N3）
      const detail = await run('curl', ['-sS', '-m', '12', url], { timeoutMs: 20_000 });
      let latest = null;
      let platforms = null;
      try {
        const j = JSON.parse(detail.stdout);
        latest = j.latest?.version ?? null;
        platforms = j.latest?.pubspec?.flutter?.plugin?.platforms ?? null;
      } catch { /* JSON 失败则保持 null，标 unknown */ }
      const hasOhos = Boolean(platforms?.ohos);
      return {
        name: cand,
        exists: true,
        httStatus: 200,
        latest,
        hasOhosPlatform: hasOhos,
        // N1：判定依据必须是实际字段
        decidedBy: 'pub-api-pubspec',
      };
    }
    if (code === '404') {
      return { name: cand, exists: false, httpStatus: 404, decidedBy: 'pub-api-status' };
    }
    return { name: cand, exists: null, httpStatus: code || null, decidedBy: 'inconclusive' };
  };
  // 4 个候选名互相独立：有界并发探测，结果仍按候选顺序回填（见 mapLimit 注释）。
  const candidates = await mapLimit(
    [names.cpf, names.union, names.unionAlt, names.harmonyos], probeConcurrency, probe);

  const found = pickEcosystemHit(candidates, pkg.version);
  const allConclusive = candidates.every((c) => c.exists !== null);

  let searchStatus;
  if (found) searchStatus = 'confirmed-exists';
  else if (allConclusive && candidates.every((c) => c.exists === false)) searchStatus = 'confirmed-absent';
  else searchStatus = 'unknown';

  return {
    searchStatus,
    candidates,
    searchedAs,
    pubApiBase: apiBase,
    probeConcurrency,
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
  const { graph, opts, packageEdges } = ctx;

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

  // ── 前置 0.4：这是鸿蒙适配实现包 → T0，不是 T-PLAT、也不是"整合式主包" ──
  const ohosAdapter = detectOhosAdapter(pkg, graph.packages ?? []);
  if (ohosAdapter) {
    chain.push({
      step: 'PRE0.4',
      question: '这是某个主包的鸿蒙适配实现包吗？',
      answer: '是',
      reasons: [
        `适配包 ${pkg.name} 自身 platforms 含 ohos`,
        `父包 ${ohosAdapter.parent} 存在于依赖图且自身不含 ohos（证据：${ohosAdapter.evidence}）`,
        '它正是鸿蒙侧要集成的实现包：按 T0 接入，但必须审计它是否覆盖主包当前版本的全部接口面',
      ],
    });
    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T0',
      typeLabel: `鸿蒙适配实现包（${ohosAdapter.parent} 的 ohos 实现）`,
      confidence: 'high',
      decidedBy: 'ohos-adapter-package',
      chain,
      actions: [{
        op: 'none',
        note: `保留 ${pkg.name} 依赖；随后跑 scripts/audit_adapter_surface.mjs 校验接口覆盖，`
          + '不要因包名/版本号落后就跳过',
      }],
      gap: null,
      blockers: [],
      unresolved: false,
      summary: `T0 鸿蒙适配实现包 ${pkg.name}（父包 ${ohosAdapter.parent}）`,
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

  // 该包相关的平台分支（含包内自己的）。必须在 ownOhos 快捷出口之前算好：
  // 声明了 platforms.ohos 只证明“注册路径存在”，不证明包内平台分支与传递依赖
  // 已经适配鸿蒙。快捷出口若绕过这两类审计，就会制造假 T0。
  const pkgBranches = (graph.platform_branches ?? []).filter((b) => {
    if (!b.inLocalDep) return false;
    if (!pkg.srcDir) return false;
    return b.file.includes(path.basename(pkg.srcDir));
  });

  // ── 前置 0.6：主包自己已经声明 ohos 实现 → 审计后判 T0/T1/T2 ──
  // ★ 实证：flutter_amap_map / flutter_amap_position 的 pubspec 已有 platforms.ohos.pluginClass，
  //   旧逻辑只有"找到候选适配包"时才走 resolveUnionForm，于是继续检索并误判成 T3/T2。
  const ownOhos = pkg.pluginPlatforms?.ohos ?? null;
  if (ownOhos) {
    const audit = auditOwnOhosShortcut({
      pkg,
      graph,
      packageEdges: packageEdges ?? new Map(),
      branches: pkgBranches,
      ownOhos,
    });
    chain.push({
      step: 'PRE0.6',
      question: '主包是否已声明 ohos 实现？',
      answer: '是',
      reasons: [
        `pubspec 的 flutter.plugin.platforms.ohos 已存在：${JSON.stringify(ownOhos)}`,
        '注册路径存在，但仍须检查包内平台分支、传递依赖与预编译 FFI core，不能直接判零改动',
        `审计结论：${audit.type}（${audit.typeLabel}）`,
      ],
    });
    chain.push(...audit.chain);
    return {
      package: pkg.name,
      version: pkg.version,
      type: audit.type,
      typeLabel: audit.typeLabel,
      confidence: 'high',
      decidedBy: audit.decidedBy,
      chain,
      actions: audit.actions,
      gap: audit.gap,
      blockers: [],
      unresolved: false,
      summary: audit.summary,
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

  const ffi = (graph.ffi_sites ?? []).filter((site) => siteBelongsToPackage(site, pkg));
  if (ffi.length && !native.reasons.some((r) => r.site === 'dart.channels') && !fedA.isHub) {
    chain.push({ step: 'A→FFI', question: '需要目标平台的动态库吗？', answer: '是', reasons: ffi });
    return {
      package: pkg.name, version: pkg.version, type: 'T2', typeLabel: 'FFI 动态库需适配',
      confidence: 'high', decidedBy: 'ffi-native-library', chain, unresolved: false,
      actions: [{ op: 'cross-compile-ffi', target: pkg.name, note: '核对鸿蒙 ABI 与动态库产物' }],
      gap: null, blockers: [], ffiEvidence: ffi,
      summary: 'T2 FFI 动态库需为鸿蒙构建',
    };
  }

  if (!native.hasNative) {
    // ── T1 纯 Dart ──
    // T1 必须查一件事：Platform.isXxx 裸分支。这是"编译通过、行为错误"的头号成因。
    const risky = selectRiskyPlatformBranches(pkgBranches);
    // P-152：switch 无 ohos 分支 → default 抛异常，是"整包不可用"，不是"落到 else"
    const breaking = risky.filter((b) => PACKAGE_BREAKING_BRANCH_KINDS.has(b.kind));
    chain.push({
      step: 'A→T1',
      question: '（T1 必查例外）包内有没有 Platform.isXxx 裸分支？',
      answer: risky.length ? `有 ${risky.length} 处` : '无',
      reasons: risky.map((b) => `${b.file}:${b.line} ${b.kind}`),
    });
    // P-153 / P-154：纯 Dart 也要看传递依赖 —— 聚合包"无原生目录"不等于"免适配"。
    const trans = auditPureDartTransitiveDeps(pkg, {
      packages: graph.packages ?? [],
      edges: packageEdges ?? new Map(),
    });
    if (trans.desktopFfi.length) {
      chain.push({
        step: 'A→T1→FFI',
        question: '（T1 必查）传递依赖里有没有桌面 FFI？',
        answer: `有：${trans.desktopFfi.join(', ')}`,
        reasons: ['桌面 libsqlite3.so 依赖 glibc 加载器 ld-linux-aarch64.so.1，OHOS 加载必失败，应改用 sqflite_ohos 原生实现'],
      });
    }
    if (trans.missingNative.length) {
      chain.push({
        step: 'A→T1→DEP',
        question: '（T1 必查）传递依赖里的原生插件有没有 ohos 实现？',
        answer: `缺：${trans.missingNative.join(', ')}`,
        reasons: trans.missingNative.map((n) => `${n}：pluginPlatforms 无 ohos，且图中无 pluginImplements=${n} 的 ohos 子包`),
      });
    }

    // P-155：自带预编译 FFI core（isar）——"三处并查皆无"但真机必挂
    const ffiCore = detectPrebuiltFfiCore(pkg, {
      packages: graph.packages ?? [],
      edges: packageEdges ?? new Map(),
    });
    if (ffiCore.length) {
      chain.push({
        step: 'A→T1→CORE',
        question: '（T1 必查）包或其传递依赖有没有自带预编译 FFI core？',
        answer: `有：${ffiCore.join(', ')}`,
        reasons: ffiCore.map((n) => `${n}：core 为预编译 .so（linux/macos/windows/android/ios），无 ohos_arm64 变体；真机报 Unsupported processor architecture "ohos_arm64"`),
      });
    }

    let typeLabel;
    const tpSwitchCount = breaking.filter((b) => b.kind === 'switch (TargetPlatform)').length;
    const osSwitchCount = breaking.length - tpSwitchCount;
    if (trans.desktopFfi.length) typeLabel = '纯 Dart · 桌面 FFI 不兼容（需换 sqflite_ohos）';
    else if (ffiCore.length) typeLabel = '纯 Dart · 自带预编译 core 无 ohos_arm64（需自编或换库）';
    else if (tpSwitchCount) typeLabel = '纯 Dart · 需 fork（TargetPlatform.ohos 未覆盖，编译失败）';
    else if (osSwitchCount) typeLabel = '纯 Dart · 需 fork（平台 switch 缺 ohos）';
    else if (trans.missingNative.length) typeLabel = '纯 Dart · 需补齐传递依赖（缺 ohos 实现）';
    else if (risky.length) typeLabel = '纯 Dart · 需补 ohos 分支（编译通过但行为可能错误）';
    else typeLabel = '纯 Dart · 不需鸿蒙化';

    const actions = [];
    if (risky.length) {
      actions.push({
        op: 'add-ohos-branch',
        // switch 缺 ohos case 是包内逻辑，调用侧补不了 —— 必须 fork 包本身
        target: breaking.length
          ? 'fork 包本身：把 ohos 映射到 linux 分支（或给每个 switch 补 case）'
          : '不改包本身，仅在调用侧补 ohos 分支',
        sites: risky.map((b) => ({ file: b.file, line: b.line, kind: b.kind })),
        // 关键：结论必须带"已检查平台分支"这句话，不能只写"纯 Dart"
        note: breaking.length
          ? '纯 Dart，已检查平台分支：'
            + (tpSwitchCount
              ? `${tpSwitchCount} 处 switch(TargetPlatform) 未覆盖 TargetPlatform.ohos（OHOS SDK 下编译失败）`
              : '')
            + (tpSwitchCount && osSwitchCount ? '；' : '')
            + (osSwitchCount
              ? `${osSwitchCount} 处 switch(Platform.operatingSystem) 缺 ohos case（落 default，常见 throw UnsupportedError）`
              : '')
            + ' → 必须 fork 包本身或换用已在 switch 中覆盖 ohos 的版本'
          : `纯 Dart，已检查平台分支：发现 ${risky.length} 处裸分支，鸿蒙上会落到 else 分支`,
        suggestedRewrite:
          'defaultTargetPlatform == TargetPlatform.ohos（需 ohos 版 SDK）'
          + ' 或 Platform.operatingSystem == \'ohos\'（保持双 SDK 可编译）',
      });
    }
    if (trans.desktopFfi.length) {
      actions.push({
        op: 'replace-desktop-ffi',
        target: `移除 ${trans.desktopFfi.join('/')}，改用 sqflite_ohos 原生实现`,
        note: '桌面 FFI 动态库依赖 glibc 加载器，OHOS 不兼容；真机 lab31 sqflite_common_ffi 2.4.7 实测加载 libsqlite3.so 失败',
      });
    }
    if (ffiCore.length) {
      actions.push({
        op: 'replace-prebuilt-ffi-core',
        target: `换掉 ${ffiCore.join(', ')}（无 ohos_arm64 core），或换成可移植存储（sqflite_ohos / hive）`,
        note: '真机 lab32 isar 3.1.0+1 实测：initializeIsarCore(download:true) 直接抛 Unsupported processor architecture "ohos_arm64"；'
          + 'core 是随包分发的预编译 so，没有源码构建路径，prepareForCall / 重试都无效',
      });
    }
    if (trans.missingNative.length) {
      actions.push({
        op: 'add-transitive-ohos-impl',
        target: `为传递依赖 ${trans.missingNative.join(', ')} 补 ohos 实现（如 path_provider → path_provider_ohos）`,
        note: '纯 Dart 聚合包自身无原生代码，但传递依赖是原生插件；缺 ohos 实现会在运行时 MissingPluginException 或静默挂起',
      });
    }

    let summary;
    if (trans.desktopFfi.length) {
      summary = `T1 纯 Dart，但传递依赖 ${trans.desktopFfi.join(', ')} 为桌面 FFI，OHOS 加载 libsqlite3.so 必失败，需改用 sqflite_ohos`;
    } else if (ffiCore.length) {
      summary = `T1 纯 Dart，但 ${ffiCore.join(', ')} 自带预编译 FFI core，无 ohos_arm64 变体（真机 IsarError: Unsupported processor architecture），需自编 core 或换库`;
    } else if (breaking.length) {
      const parts = [];
      if (tpSwitchCount) parts.push(`${tpSwitchCount} 处 switch(TargetPlatform) 穷尽匹配未覆盖 TargetPlatform.ohos，OHOS SDK 下编译失败`);
      if (osSwitchCount) parts.push(`${osSwitchCount} 处 switch(Platform.operatingSystem) 缺 ohos case`);
      summary = `T1 纯 Dart，已检查平台分支（${parts.join('；')}，需 fork）`;
    } else if (trans.missingNative.length) {
      summary = `T1 纯 Dart，但传递依赖 ${trans.missingNative.join(', ')} 缺 ohos 实现，需补齐（否则运行时 MissingPluginException/挂起）`;
    } else if (risky.length) {
      summary = `T1 纯 Dart，已检查平台分支（${risky.length} 处裸分支需补 ohos 分支）`;
    } else {
      summary = 'T1 纯 Dart，已检查平台分支（未发现裸分支）';
    }

    return {
      package: pkg.name,
      version: pkg.version,
      type: 'T1',
      typeLabel,
      confidence: 'high',
      decidedBy: 'three-site-check',
      chain,
      actions,
      gap: null,
      blockers: graph.blockers.filter((b) => b.package === pkg.name),
      summary,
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
    ...ecosystemChainEvidence(eco),
  });

  if (eco.searchStatus === 'confirmed-exists') {
    // 与 detectEcosystem 同源：只认 exists 且已声明 platforms.ohos 的候选包。
    // ★ 同代优先：主包 13.x 时必须先看 13.x 的适配包，而不是检索顺序上更靠前的 0.0.x。
    const hit = pickEcosystemHit(eco.candidates, pkg.version);
    // N1 闸门：判 T0 必须有实际字段依据
    assertNever({ decidedBy: hit.decidedBy }, 'N1');

    // 候选选择留痕：多个可用候选并存时，说明为什么挑这一个（含每个被排除候选的理由）。
    const pickEvidence = explainEcosystemPick(eco.candidates, pkg.version);
    if (pickEvidence.considered.filter((c) => c.usable).length > 1) {
      chain.push({
        step: 'B→PICK',
        question: '多个可用候选，为什么选这一个？',
        answer: `${hit.name}@${hit.latest ?? '?'}（${pickEvidence.reason}）`,
        reasons: [
          `主包 ${pkg.name}@${pkg.version} 的 major=${pickEvidence.mainMajor}`,
          ...pickEvidence.rejected,
        ],
        evidence: pickEvidence,
      });
    }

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
        question: '适配包版本号能证明能力面覆盖吗？',
        answer: '不能（版本号无判别力，需适配面审计）',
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
        '宿主 pubspec 追加适配包依赖即可：适配包自己的 platforms.ohos（dartPluginClass/pluginClass）'
          + '会进入 GeneratedPluginRegistrant，Dart 侧平台实例由注册器设置；不要改 pub-cache 里的主包',
      ],
      'non-union': [
        `主包 ${pkg.name} 自带 android/ios 原生目录，不是联合插件`,
        `宿主 pubspec 追加适配包 ${hit.name} 依赖；主包 ${pkg.name} 继续调用默认 MethodChannel，`
          + '适配包在 ArkTS 侧注册同名通道，前提是 audit_adapter_surface 判 channel-compatible',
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

    // ★ 真机验证过的接入方式：**在宿主 pubspec 加适配包依赖**，不改 pub-cache 里的主包。
    //   · shared_preferences_ohos 声明了 dartPluginClass → 生成注册项时设置平台实例；
    //   · battery_plus_ohos 只在 ArkTS 侧注册同名 MethodChannel → 主包默认通道直接可用。
    //   旧文案让用户 dependency_overrides 替换主包 / 改主包 platforms，均非必需，
    //   而且改 pub-cache 会在下一次 pub get 时被覆盖。
    //   op 名沿用 patch-main-pubspec 以兼容 patch_ohos 的 T0 依赖注入器。
    const ACTION_NOTE = {
      'integrated-union': '零改动：主包已声明 ohos 实现，pub get 后自动注册',
      'unintegrated-union': `宿主 pubspec 追加依赖 ${hit.name}: ${hit.latest ?? '^?'}；`
        + '不要改 pub-cache 里的主包。适配包的 platforms.ohos（dartPluginClass/pluginClass）'
        + '会进入生成注册项，Dart 侧平台实例由注册器设置。',
      'non-union': `宿主 pubspec 追加依赖 ${hit.name}: ${hit.latest ?? '^?'}；`
        + `主包 ${pkg.name} 的 Dart 代码保持不动，它继续调用默认 MethodChannel/平台接口。`
        + '前提是 audit_adapter_surface 判定通道兼容或接口覆盖完整。',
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
        ...adapterIntegrationAction(form, hit),
        note: align.warning ? `${ACTION_NOTE[form]}\n⚠️ ${align.warning}` : ACTION_NOTE[form],
        // 版本落后时必须显式给出"去哪找对齐版本"，否则结论只能被迫降级
        nextStep: align.warning
          ? `跑 node scripts/audit_adapter_surface.mjs --project <工程根>；`
            + '若判 surface-gap/install-blocked，再换对齐源或按 T2 自建实现'
          : null,
      }],
      gap: align.warning
        ? {
          kind: 'adapter-surface-unverified',
          capability: `${pkg.name} ${pkg.version} 暴露的完整 platform_interface 面`,
          note: align.warning,
        }
        : null,
      blockers: [],
      summary: `T0 引入适配包（${hit.name}@${hit.latest ?? '?'}）· ${form}`
        + (align.warning ? ' · ⚠️ 适配面待审计（版本号不作结论）' : ''),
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
    if (never.violation) {
      // N10 只禁止"据空 surface 直接判 T3"，不是禁止给结论。
      // 空 surface 有三种成因，必须先区分再决定：FFI 层原生面 / 纯 Dart 默认实现 / 真的未定位。
      const audit = await gatherFederatedAuditSources(pkg, graph, fed, packageEdges);
      const def = auditPlatformDefault(audit.piSources);
      const ffi = detectFfiSources(audit.ffiSources);
      const kind = decideHubEmptySurface(def, ffi);

      // ① 平台接口默认实现"不抛异常" → 纯 Dart 默认可用，与 Android 同构 → T1
      if (kind === "T1") {
        chain.push({
          step: 'C→T1',
          question: '联邦主包空 surface，但平台接口默认实现可用吗？',
          answer: '可用（默认实现不抛异常）',
          reasons: [
            `platform_interface 的静态默认实例指向 ${def.defaultClass}（${def.evidence.join(' / ')}）`,
            `${def.defaultClass} 的方法体不抛 UnsupportedError/UnimplementedError，直接返回`,
            'OHOS 无 ohos 平台实现时落到该默认实现 —— 与 Android 同构（Android 亦无原生实现）',
          ],
        });
        return {
          package: pkg.name,
          version: pkg.version,
          type: 'T1',
          typeLabel: '纯 Dart（平台接口默认实现可用，与 Android 同构）',
          confidence: 'high',
          decidedBy: 'platform-interface-default',
          chain,
          actions: [{
            op: 'no-op',
            note: `无需原生实现：OHOS 落到 ${def.defaultClass}（与 Android 同构）。`
              + '若工程在 OHOS 上使用 PlatformView，需另评估该默认实现的语义是否足够（可能是 no-op）',
          }],
          gap: null,
          blockers: [],
          surface,
          unresolved: false,
          summary: `T1 纯 Dart 默认实现（${def.defaultClass} 不抛异常），与 Android 同构`,
        };
      }

      // ② 存在 FFI 原生库 → T2：交叉编译 + 新建 <name>_ohos 平台实现
      if (kind === "T2-FFI") {
        const hitDesc = ffi.hits.slice(0, 6).map((h) => `${h.pkg ?? '?'}:${h.file}(${h.kind})`);
        chain.push({
          step: 'C→T2-FFI',
          question: '联邦主包空 surface，但存在 FFI 原生库吗？',
          answer: '存在',
          reasons: [
            `在 ${ffi.hits.length} 处源码命中 dart:ffi / DynamicLibrary：${hitDesc.join(', ')}`,
            '原生面在 FFI 层而不是 MethodChannel 层，所以系统 API 提取为空不代表没有原生依赖',
            '需为 OHOS 交叉编译该原生库，并新建 <name>_ohos 平台实现加载它',
          ],
        });
        return {
          package: pkg.name,
          version: pkg.version,
          type: 'T2',
          typeLabel: 'FFI 原生库（需 OHOS 交叉编译 + 新建平台实现）',
          confidence: 'medium',
          decidedBy: 'ffi-native-library',
          chain,
          actions: [
            {
              op: 'create-ohos-implementation-package',
              dependency: `${pkg.name}_ohos`,
              note: `新建 ${pkg.name}_ohos，并在主包 pubspec 增加 platforms.ohos.default_package；`
                + "实现里用 DynamicLibrary.open('lib<name>.so') 加载 OHOS 交叉编译产物",
            },
            {
              op: 'cross-compile-native-lib',
              target: [...new Set(ffi.hits.map((h) => h.pkg).filter(Boolean))].join(', ') || pkg.name,
              note: '用 OHOS NDK（arm64）交叉编译原生库，产物随 har 打包；不得沿用 Android 预编译 .so',
            },
          ],
          gap: {
            kind: 'ffi-native-library',
            capability: `${pkg.name} 的 FFI 原生库`,
            note: '空 surface 是 FFI 层，不是"无原生能力"；需交叉编译 + 新建 ohos 实现',
          },
          blockers: [],
          surface,
          ffiEvidence: ffi.hits,
          unresolved: false,
          summary: `T2 FFI 原生库：需交叉编译 + 新建 ${pkg.name}_ohos 实现`,
        };
      }

      // ③ 平台接口默认实现「抛异常」→ 默认只是占位桩，OHOS 上无可用实现 → T2：新建 <name>_ohos。
      //    与 ② 的 FFI 不同：缺的是 MethodChannel 层实现，不需要交叉编译原生库。
      //    throws=null / found=false 仍走未判定 —— 证据不全不得给结论（宁待定不误判）。
      if (kind === "T2-NOIMPL") {
        const hubAction = federatedHubAction(pkg);
        chain.push({
          step: "C→T2-NOIMPL",
          question: "联邦主包空 surface，平台接口默认实现可用吗？",
          answer: "不可用（默认实现直接抛异常）",
          reasons: [
            `platform_interface 的静态默认实例指向 ${def.defaultClass}（${def.evidence.join(" / ")}）`,
            `${def.defaultClass} 的方法体抛 UnsupportedError/UnimplementedError/StateError`,
            "默认实现只是占位桩：没有 ohos 平台实现时调用即抛，必须新建实现包",
          ],
        });
        return {
          package: pkg.name,
          version: pkg.version,
          type: "T2",
          typeLabel: "联邦插件：需新建 ohos 实现包（默认实现为抛异常桩）",
          confidence: "high",
          decidedBy: "platform-interface-throws",
          chain,
          actions: [hubAction?.action ?? {
            op: "create-ohos-implementation-package",
            dependency: `${pkg.name}_ohos`,
            note: `新建 ${pkg.name}_ohos，并在主包 pubspec 增加 platforms.ohos.default_package`,
          }],
          gap: {
            kind: "missing-ohos-implementation",
            capability: `${pkg.name} 的 ohos 平台实现`,
            note: `${def.defaultClass} 是抛异常桩，OHOS 上无实现可用`,
          },
          blockers: [],
          surface,
          platformDefault: { class: def.defaultClass, throws: true, evidence: def.evidence },
          unresolved: false,
          summary: `T2 联邦插件：默认实现 ${def.defaultClass} 抛异常，需新建 ${pkg.name}_ohos`,
        };
      }

      return hubSurfaceUnresolvedResult(pkg, chain, surface, never);
    }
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
    surface.channels = (graph.channels ?? [])
      .filter((c) => siteBelongsToPackage(c, pkg))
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

  // ── T1 平台分支必查项（P-152）──
  //   真机：system_info2 4.2.0 全部 19 处平台分支都是 switch(Platform.operatingSystem)，
  //   旧正则一个都没抓到，结论却写"已检查平台分支（未发现裸分支）"。
  const t1BranchCases = [
    {
      name: 'switch(Platform.operatingSystem) 必须进入 T1 必查项（P-152 正向）',
      got: selectRiskyPlatformBranches([
        { kind: 'switch (Platform.operatingSystem)', file: 'memory.dart', line: 9 },
      ]).length,
      want: 1,
    },
    {
      name: '普通 Platform.operatingSystem 条件判断也必须被抓到',
      got: selectRiskyPlatformBranches([
        { kind: 'Platform.operatingSystem', file: 'utils.dart', line: 12 },
      ]).length,
      want: 1,
    },
    {
      name: 'switch 形态必须被标成包级硬失败（不是"落到 else"）',
      got: (() => {
        const r = selectRiskyPlatformBranches([
          { kind: 'switch (Platform.operatingSystem)', file: 'a.dart', line: 1 },
        ]);
        return r.some((b) => PACKAGE_BREAKING_BRANCH_KINDS.has(b.kind));
      })(),
      want: true,
    },
    {
      name: 'switch(TargetPlatform) 缺 ohos 必须进入 T1 必查项（P-196 正向）',
      got: selectRiskyPlatformBranches([
        { kind: 'switch (TargetPlatform)', file: 'text_field.dart', line: 1142 },
      ]).length,
      want: 1,
    },
    {
      name: 'TargetPlatform 枚举 switch 必须标为包级硬失败（编译错误，不是落到 else）',
      got: PACKAGE_BREAKING_BRANCH_KINDS.has('switch (TargetPlatform)'),
      want: true,
    },
    {
      name: '有 default 的 TargetPlatform.xxx 普通条件分支仍只算软提示（负向：不得升级为硬失败）',
      got: PACKAGE_BREAKING_BRANCH_KINDS.has('TargetPlatform.xxx'),
      want: false,
    },
    {
      name: 'kIsWeb 单独出现不算平台裸分支（负向，避免把 Web 守卫当鸿蒙风险）',
      got: selectRiskyPlatformBranches([{ kind: 'kIsWeb', file: 'a.dart', line: 3 }]).length,
      want: 0,
    },
  ];
  const t1BranchResults = t1BranchCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'T1BR',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

  // ── P-153 / P-154：纯 Dart 聚合包的传递依赖审计 ──
  // 真机 lab31：flutter_cache_manager 3.5.0 自身无原生，但 path_provider 无 ohos 实现
  // → getSingleFile 挂 30s；补 path_provider_ohos 2.2.1 后立即成功。
  const mkPkg = (name, extra = {}) => ({ name, pluginPlatforms: {}, dirs: {}, isPluginAnyPlatform: false, ...extra });
  const edgesOf = (obj) => new Map(Object.entries(obj));
  const t1TransCases = [
    {
      name: '聚合包传递依赖 path_provider 无 ohos → 必须被标记（P-154 正向）',
      got: auditPureDartTransitiveDeps(
        mkPkg('flutter_cache_manager'),
        {
          packages: [
            mkPkg('flutter_cache_manager'),
            mkPkg('path_provider', { isPluginAnyPlatform: true, pluginPlatforms: { android: {}, ios: {}, linux: {} } }),
          ],
          edges: edgesOf({ flutter_cache_manager: ['path_provider', 'http'], http: [] }),
        },
      ).missingNative,
      want: ['path_provider'],
    },
    {
      name: '补了 path_provider_ohos（pluginImplements=path_provider 且带 ohos）→ 不得再报缺',
      got: auditPureDartTransitiveDeps(
        mkPkg('flutter_cache_manager'),
        {
          packages: [
            mkPkg('flutter_cache_manager'),
            mkPkg('path_provider', { isPluginAnyPlatform: true, pluginPlatforms: { android: {} } }),
            mkPkg('path_provider_ohos', { isPluginAnyPlatform: true, pluginImplements: 'path_provider', pluginPlatforms: { ohos: {} } }),
          ],
          edges: edgesOf({ flutter_cache_manager: ['path_provider'], path_provider: ['path_provider_ohos'] }),
        },
      ).missingNative,
      want: [],
    },
    {
      name: '平台实现包（pluginImplements 非空）不得被当成 hub 误报',
      got: auditPureDartTransitiveDeps(
        mkPkg('agg'),
        {
          packages: [
            mkPkg('agg'),
            mkPkg('x_android', { isPluginAnyPlatform: true, pluginImplements: 'x', pluginPlatforms: { android: {} } }),
          ],
          edges: edgesOf({ agg: ['x_android'], x_android: [] }),
        },
      ).missingNative,
      want: [],
    },
    {
      name: 'default_package 关联的非 ohos 实现包（sqflite_android）及其子依赖不得误报',
      got: auditPureDartTransitiveDeps(
        mkPkg('agg'),
        {
          packages: [
            mkPkg('agg'),
            mkPkg('sqflite', { isPluginAnyPlatform: true, pluginPlatforms: { android: { default_package: 'sqflite_android' }, ohos: { default_package: 'sqflite_ohos' } } }),
            mkPkg('sqflite_android', { isPluginAnyPlatform: true, pluginPlatforms: { android: {} } }),
            mkPkg('sqflite_ohos', { isPluginAnyPlatform: true, pluginPlatforms: { ohos: {} } }),
            mkPkg('jni', { isPluginAnyPlatform: true, pluginPlatforms: { android: {} } }),
          ],
          edges: edgesOf({ agg: ['sqflite'], sqflite: ['sqflite_android', 'sqflite_ohos'], sqflite_android: ['jni'], sqflite_ohos: [] }),
        },
      ).missingNative,
      want: [],
    },
    {
      name: 'hub 自身带 ohos 平台 → 不算缺实现',
      got: auditPureDartTransitiveDeps(
        mkPkg('agg'),
        {
          packages: [mkPkg('agg'), mkPkg('ok_plugin', { isPluginAnyPlatform: true, pluginPlatforms: { ohos: {}, android: {} } })],
          edges: edgesOf({ agg: ['ok_plugin'] }),
        },
      ).missingNative,
      want: [],
    },
    {
      name: 'sqflite_common_ffi 传递依赖 → 必须归入 desktopFfi（P-153 正向）',
      got: auditPureDartTransitiveDeps(
        mkPkg('agg'),
        {
          packages: [
            mkPkg('agg'),
            mkPkg('sqflite_common_ffi'),
          ],
          edges: edgesOf({ agg: ['sqflite_common_ffi'], sqflite_common_ffi: ['sqlite3'] }),
        },
      ).desktopFfi,
      // sqflite_common_ffi 自身 + 其依赖 sqlite3 都是桌面 FFI，一并归类
      want: ['sqflite_common_ffi', 'sqlite3'],
    },
    {
      name: '被审计包自身就是 sqflite_common_ffi → desktopFfi 必须包含自己',
      got: auditPureDartTransitiveDeps(mkPkg('sqflite_common_ffi'), { packages: [mkPkg('sqflite_common_ffi')], edges: new Map() }).desktopFfi,
      want: ['sqflite_common_ffi'],
    },
    {
      name: '纯 Dart 但依赖全为纯 Dart → 两项都为空（负向，避免全量误报）',
      got: (() => {
        const r = auditPureDartTransitiveDeps(mkPkg('agg'), {
          packages: [mkPkg('agg'), mkPkg('http'), mkPkg('uuid')],
          edges: edgesOf({ agg: ['http', 'uuid'], http: [], uuid: [] }),
        });
        return { missingNative: r.missingNative, desktopFfi: r.desktopFfi, hasIssue: r.missingNative.length + r.desktopFfi.length > 0 };
      })(),
      want: { missingNative: [], desktopFfi: [], hasIssue: false },
    },
  ];
  const t1TransResults = t1TransCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'T1TD',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

  const t1FfiCases = [
    {
      name: 'isar 自身无平台/目录/通道，但必须被识别为预编译 FFI core（P-155 正向）',
      got: detectPrebuiltFfiCore(mkPkg('isar'), { packages: [mkPkg('isar')], edges: new Map() }),
      want: ['isar'],
    },
    {
      name: '聚合包传递依赖 isar → 同样必须命中（传递依赖也要看）',
      got: detectPrebuiltFfiCore(mkPkg('agg'), {
        packages: [mkPkg('agg'), mkPkg('isar')],
        edges: edgesOf({ agg: ['isar'], isar: [] }),
      }),
      want: ['isar'],
    },
    {
      name: '普通纯 Dart 包（http/uuid）不得误报',
      got: detectPrebuiltFfiCore(mkPkg('agg'), {
        packages: [mkPkg('agg'), mkPkg('http'), mkPkg('uuid')],
        edges: edgesOf({ agg: ['http', 'uuid'], http: [], uuid: [] }),
      }),
      want: [],
    },
    {
      name: 'objectbox 同类命中（真机 Unsupported operation: Could not load ObjectBox dynamic database library. Platform: ohos）',
      got: detectPrebuiltFfiCore(mkPkg('objectbox'), { packages: [mkPkg('objectbox')], edges: new Map() }),
      want: ['objectbox'],
    },
    {
      name: '聚合包同时依赖 isar 与 objectbox → 两个都要报，且排序稳定',
      got: detectPrebuiltFfiCore(mkPkg('agg'), {
        packages: [mkPkg('agg'), mkPkg('objectbox'), mkPkg('isar')],
        edges: edgesOf({ agg: ['objectbox', 'isar'], objectbox: [], isar: [] }),
      }),
      want: ['isar', 'objectbox'],
    },
    {
      name: '存在 isar_ohos（pluginImplements=isar 且带 ohos）→ 不再报缺 core（负向，防未来适配包误报）',
      got: detectPrebuiltFfiCore(mkPkg('isar'), {
        packages: [
          mkPkg('isar'),
          mkPkg('isar_ohos', { isPluginAnyPlatform: true, pluginImplements: 'isar', pluginPlatforms: { ohos: {} } }),
        ],
        edges: new Map(),
      }),
      want: [],
    },
  ];
  const t1FfiResults = t1FfiCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'T1FF',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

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
    {
      // 真机形状：battery_plus_ohos 没有 implements，但 <parent>_ohos 且父包无 ohos
      name: 'battery_plus_ohos 识别为鸿蒙适配包（父包 battery_plus）',
      got: detectOhosAdapter(
        { name: 'battery_plus_ohos', pluginPlatforms: { ohos: {} } },
        [
          { name: 'battery_plus', pluginPlatforms: { android: {} } },
          { name: 'battery_plus_ohos', pluginPlatforms: { ohos: {} } },
        ],
      )?.parent ?? null,
      want: 'battery_plus',
    },
    {
      // 真机形状：shared_preferences_ohos 有 implements，旧逻辑误判 T-PLAT
      name: 'pluginImplements + ohos → 识别为鸿蒙适配包而非 T-PLAT',
      got: detectOhosAdapter(
        { name: 'shared_preferences_ohos', pluginImplements: 'shared_preferences', pluginPlatforms: { ohos: {} } },
        [{ name: 'shared_preferences', pluginPlatforms: { android: {} } }],
      )?.evidence ?? null,
      want: 'plugin-implements',
    },
    {
      // 负向：父包自己已经有 ohos → 不是"适配包"，不得重复判 T0 适配
      name: '父包自带 ohos → detectOhosAdapter=null（负向）',
      got: detectOhosAdapter(
        { name: 'foo_ohos', pluginPlatforms: { ohos: {} } },
        [{ name: 'foo', pluginPlatforms: { ohos: {} } }],
      ),
      want: null,
    },
    {
      // battery_plus 真实形状：7.1.2 主包 + 0.0.3 适配包，版本号不可比但真机可用
      name: '跨 major 的适配包版本 → aligned=null（版本号不可比，负向不阻断）',
      got: checkAdapterVersionAlignment('7.1.2', '0.0.3').aligned,
      want: null,
    },
    {
      // 真机结论：非联合插件的适配包只需宿主 pubspec 加依赖，不改 pub-cache
      name: '非联合适配包 → 接入动作是 patch-main-pubspec（不得是 override-dependency）',
      got: adapterIntegrationAction('non-union', { name: 'battery_plus_ohos', latest: '0.0.3' }),
      want: { op: 'patch-main-pubspec', dependency: 'battery_plus_ohos', version: '0.0.3' },
    },
    {
      // 未整合式联邦适配包同样只在宿主 pubspec 加依赖（url_launcher_ohos 实测可用）
      name: '未整合式适配包 → 接入动作是 patch-main-pubspec（不得改主包）',
      got: adapterIntegrationAction('unintegrated-union', { name: 'url_launcher_ohos', latest: '6.3.0' }).op,
      want: 'patch-main-pubspec',
    },
    {
      // 负向：整合式主包已声明 ohos，不应再让宿主加依赖
      name: '整合式联合插件 → 接入动作 none（负向）',
      got: adapterIntegrationAction('integrated-union', { name: 'foo_ohos', latest: '1.0.0' }).op,
      want: 'none',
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

  // ── 生态候选命中（HIT）：_harmonyos 形态 + "存在但无 ohos ≠ 适配" ──
  //
  // ★ image_picker 实跑：pub.dev 上只有 image_picker_harmonyos（implements: image_picker,
  //   platforms.ohos），但 triage 候选名只查 _ohos/_ohos_plugin，于是判"需新建 image_picker_ohos"。
  //   把 _harmonyos 纳入候选、并钉死"存在且声明 ohos 才算命中"。
  const candidateCases = [
    {
      name: 'image_picker 的候选名必须包含 image_picker_harmonyos（_harmonyos 形态）',
      got: candidateNamesFor('image_picker').harmonyos,
      want: 'image_picker_harmonyos',
    },
    {
      name: '存在但未声明 ohos 的同名包不得被当作适配命中（负向）',
      got: pickEcosystemHit([
        { name: 'image_picker_harmonyos', exists: true, hasOhosPlatform: false },
      ]),
      want: null,
    },
    {
      name: '多个候选时优先命中已声明 ohos 的那个',
      got: pickEcosystemHit([
        { name: 'image_picker_ohos', exists: true, hasOhosPlatform: false },
        { name: 'image_picker_harmonyos', exists: true, hasOhosPlatform: true },
      ])?.name ?? null,
      want: 'image_picker_harmonyos',
    },
    {
      name: '命中包必须携带 latest 版本供 patch-main-pubspec 使用（正例）',
      got: (() => {
        const h = pickEcosystemHit([{ name: 'x_harmonyos', exists: true, hasOhosPlatform: true, latest: '1.2.4' }]);
        return [h?.name, h?.latest];
      })(),
      want: ['x_harmonyos', '1.2.4'],
    },
    {
      // l2_deer 实测：device_info_plus 13.3.0 + device_info_plus_ohos 0.0.8 安装期 version
      // solving failed（接口包 7.x vs 8.1.0）；同代的 device_info_plus_harmonyos 13.3.0
      // 与主包同 major。检索顺序里 _ohos 在前，必须靠"同代优先"才能挑中可用的那个。
      name: '同代优先：主包 13.x 时跳过检索顺序更靠前的 0.0.x，选同 major 候选',
      got: pickEcosystemHit([
        { name: 'device_info_plus_ohos', exists: true, hasOhosPlatform: true, latest: '0.0.8' },
        { name: 'device_info_plus_harmonyos', exists: true, hasOhosPlatform: true, latest: '13.3.0' },
      ], '13.3.0')?.name ?? null,
      want: 'device_info_plus_harmonyos',
    },
    {
      // 负向：不能因为"有 major 匹配"就把真机实测可用的独立发版序列判死。
      // battery_plus 7.1.2 + battery_plus_ohos 0.0.3 真机全绿，无同代候选时必须回落首个。
      name: '负向：没有同代候选时保持检索顺序（battery_plus 0.0.3 实例不得被跳过）',
      got: pickEcosystemHit([
        { name: 'battery_plus_ohos', exists: true, hasOhosPlatform: true, latest: '0.0.3' },
      ], '7.1.2')?.name ?? null,
      want: 'battery_plus_ohos',
    },
    {
      // 负向：主包版本缺失/不可解析时不做代际推断，保持检索顺序
      name: '负向：主包版本不可解析时不臆断同代，保持检索顺序',
      got: (() => {
        const cands = [
          { name: 'p_ohos', exists: true, hasOhosPlatform: true, latest: '0.0.9' },
          { name: 'p_harmonyos', exists: true, hasOhosPlatform: true, latest: '9.0.0' },
        ];
        return [pickEcosystemHit(cands)?.name ?? null, pickEcosystemHit(cands, 'latest')?.name ?? null];
      })(),
      want: ['p_ohos', 'p_ohos'],
    },
    {
      // 证据：被跳过的候选必须写明理由，否则"为什么不是另一个"无法复核
      name: '候选选择证据：记下 selected 与每个被排除候选的理由',
      got: (() => {
        const e = explainEcosystemPick([
          { name: 'device_info_plus_ohos', exists: true, hasOhosPlatform: true, latest: '0.0.8' },
          { name: 'device_info_plus_harmonyos', exists: true, hasOhosPlatform: true, latest: '13.3.0' },
          { name: 'device_info_plus_ohos_plugin', exists: false, hasOhosPlatform: null },
        ], '13.3.0');
        return {
          picked: e.picked,
          reason: e.reason,
          usable: e.considered.filter((c) => c.usable).length,
          rejected: e.rejected,
        };
      })(),
      want: {
        picked: 'device_info_plus_harmonyos',
        reason: 'same-generation-preferred',
        usable: 2,
        rejected: ['device_info_plus_ohos@0.0.8：major≠13，排在同代候选之后'],
      },
    },
    {
      // l3_proxypin 实测：pub.dev 2.8s/次、镜像 0.16s/次；顺序探测 120 次直接耗尽 240s。
      name: '检索源：未配置时回落 pub.dev（正例）',
      got: resolvePubApiBase({}),
      want: 'https://pub.dev',
    },
    {
      name: '检索源：PUB_HOSTED_URL 生效且去掉末尾斜杠',
      got: resolvePubApiBase({ PUB_HOSTED_URL: 'https://pub.flutter-io.cn/' }),
      want: 'https://pub.flutter-io.cn',
    },
    {
      name: '检索源：FOH_PUB_API_BASE 优先于 PUB_HOSTED_URL',
      got: resolvePubApiBase({ FOH_PUB_API_BASE: 'https://mirror.example', PUB_HOSTED_URL: 'https://pub.flutter-io.cn' }),
      want: 'https://mirror.example',
    },
    {
      name: '检索源：显式空串不得覆盖成空 base（负向）',
      got: resolvePubApiBase({ FOH_PUB_API_BASE: '  ', PUB_HOSTED_URL: '' }),
      want: 'https://pub.dev',
    },
    {
      name: '探测并发：缺省 8、合法值生效、超上限截断、非法值回落（负向：0 不得变串行）',
      got: [
        resolvePubProbeConcurrency({}),
        resolvePubProbeConcurrency({ FOH_PUB_PROBE_CONCURRENCY: '3' }),
        resolvePubProbeConcurrency({ FOH_PUB_PROBE_CONCURRENCY: '99' }),
        resolvePubProbeConcurrency({ FOH_PUB_PROBE_CONCURRENCY: '0' }),
      ],
      want: [8, 3, 16, 8],
    },
    {
      name: 'B 步骤 evidence：在线检索带 pubApiBase/probeConcurrency',
      got: ecosystemChainEvidence({ pubApiBase: 'https://pub.flutter-io.cn', probeConcurrency: 8 }),
      want: { evidence: { pubApiBase: 'https://pub.flutter-io.cn', probeConcurrency: 8 } },
    },
    {
      name: 'B 步骤 evidence：离线无 pubApiBase 时不得伪造字段（负向）',
      got: [ecosystemChainEvidence(null), ecosystemChainEvidence({ searchStatus: 'unknown' })],
      want: [{}, {}],
    },
  ];
  const candidateResults = candidateCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'HIT',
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
    {
      // ★ 实测 l2_mhabit：pub 依赖求解失败，triage 只能按 pubspec 约束判型。
      //   即便恰好全部判完（unresolved=0），闸门也不得开 —— 证据来自约束而非解析结果。
      name: '依赖求解失败：即使 unresolved=0 也必须关闸，并标为上游（version-solving）',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }, { type: 'T2' }], byType: { T1: 1, T2: 1 }, unresolved: [] }),
          { ok: false, reason: 'pub-version-solving-failed',
            evidence: 'So, because mhabit depends on both test ^1.21.4 and analyzer ^12.1.0, version solving failed.' },
        );
        return [g.open, g.dependencyResolution.kind, g.dependencyResolution.upstream, /version solving failed/.test(g.reason)];
      })(),
      want: [false, 'version-solving', true, true],
    },
    {
      // ★ 实测 l3_smoothapp：求解失败链里点名的全是注入的 *_ohos 适配包 —— 必须归到适配侧，
      //   不能写成"上游不兼容"（那会把适配问题从准入分母里摘掉）。
      name: '求解失败点名 *_ohos 适配包 → 归为适配侧（adapter-version-conflict），upstream=false',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'pub-version-solving-failed',
            evidence: 'Because package_info_plus >=10.1.0 depends on win32 ^6.0.1 and every version of '
              + 'file_picker_ohos depends on win32 ^4.1.3, package_info_plus >=10.1.0 is incompatible with file_picker_ohos.\n'
              + 'So, because smooth_app depends on both file_picker_ohos 1.0.1 and package_info_plus 10.2.2, version solving failed.' },
        );
        return [g.open, g.dependencyResolution.kind, g.dependencyResolution.upstream,
          /适配包/.test(g.dependencyResolution.reason), /适配包/.test(g.nextAction)];
      })(),
      want: [false, 'adapter-version-conflict', false, true, true],
    },
    {
      // 负向：求解失败但文本里没有适配包 → 仍按上游 version-solving 记档（既有分支不许被吃掉）
      name: '（负向）求解失败未点名适配包 → 仍是 upstream=true 的 version-solving',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'pub-version-solving-failed',
            evidence: 'Because foo ^1.0.0 depends on bar ^3.0.0 and baz ^1.0.0 depends on bar ^1.0.0, version solving failed.' },
        );
        return [g.dependencyResolution.kind, g.dependencyResolution.upstream];
      })(),
      want: ['version-solving', true],
    },
    {
      // 实测 l1_osc：空安全下界错误也走 exit=0 + 空 stdout，但归因是上游而非工具链
      name: 'pub deps 空安全下界错误：归为上游不兼容，不是"工具没拿到 JSON"',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'no-json',
            evidence: 'The lower bound of "sdk: \'>=2.0.0-dev.68.0 <3.0.0\'" must be 2.12.0 or higher to enable null safety.\n\nThe current Dart SDK (3.14.0) only supports null safety.' },
        );
        return [g.open, g.dependencyResolution.kind, g.dependencyResolution.upstream, /鸿蒙适配之前/.test(g.reason)];
      })(),
      want: [false, 'dart-sdk-null-safety-floor', true, true],
    },
    {
      name: 'flutter 可执行文件没起来：归因到工具链，不能让人去查工程依赖',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'spawn-error', evidence: 'spawn flutter ENOENT' },
        );
        return [g.open, g.dependencyResolution.kind, /flutter 路径/.test(g.nextAction)];
      })(),
      want: [false, 'toolchain', true],
    },
    {
      // 实测 l2_folio：git:// 依赖拉取失败 → 环境归因（git-source），不是"上游不兼容"
      name: 'git 依赖拉取失败：归为环境（git-source），不得算上游不兼容',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'no-json',
            evidence: 'Git error. Command: `git clone --mirror -- git://github.com/gskinnerTeam/auto_size_text.git /tmp/x`\n'
              + 'fatal: unable to connect to github.com: errno=Operation timed out\nexit code: 128' },
        );
        return [g.open, g.dependencyResolution.kind, g.dependencyResolution.upstream, /镜像/.test(g.nextAction)];
      })(),
      want: [false, 'git-source', false, true],
    },
    {
      // ★ 实测 l3_localsend（P-201）：工程 sdk ^3.11.0 / flutter ^3.47.0 在 3.50.0 上**是满足的**，
      //   冲突来自 SDK 钉死 matcher 0.12.20 → analyzer>=13，而 dart_mappable_builder 4.8.0 要 <13。
      //   此时必须判"换库"，且 upstream=false —— 记成上游不兼容等于把适配问题从分母里摘掉。
      name: '求解失败但工程约束已被当前运行时满足 → dependency-conflict（换库），upstream=false',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'pub-version-solving-failed',
            evidence: 'So, because localsend_app depends on dart_mappable_builder 4.8.0 which depends on analyzer >=10.0.0 <13.0.0, version solving failed.' },
          { env: { sdk: '^3.11.0', flutter: '^3.47.0' },
            current: { frameworkVersion: '3.50.0+ohos-1.3.2', dartVersion: '3.14.0' },
            runtimes: [{ ohosTag: '3.47.9-ohos-1.0.0', frameworkVersion: '3.47.9', dartVersion: '3.13.4', flutterTestPins: { testApi: '0.7.12', matcher: '0.12.20' } }] },
        );
        return [g.open, g.dependencyResolution.kind, g.dependencyResolution.upstream,
          /analyzer 13/.test(g.nextAction), /换运行时无法解除/.test(g.dependencyResolution.reason)];
      })(),
      want: [false, 'dependency-conflict', false, true, true],
    },
    {
      // ★ 实测 l1_osc：sdk 下界 2.0.0-dev.68 在当前 Dart 3.14 上必然失败，
      //   但矩阵里有 Dart 2 运行时（3.7.12）—— 这是"版本没对上"，不是"上游写错"。
      name: '空安全下界失败且矩阵有 Dart2 运行时 → runtime-version-mismatch（须先 probe），upstream=false',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'pub-null-safety-floor',
            evidence: 'The lower bound of "sdk: \'>=2.0.0-dev.68.0 <3.0.0\'" must be 2.12.0 or higher to enable null safety.\nThe current Dart SDK (3.14.0) only supports null safety.' },
          { env: { sdk: '>=2.0.0-dev.68.0 <3.0.0' },
            current: { frameworkVersion: '3.50.0', dartVersion: '3.14.0' },
            runtimes: [{ ohosTag: '3.7.12-ohos-1.1.7', frameworkVersion: '3.7.12', dartVersion: null, dartMajor: 2, probeCommand: 'bin/flutter --version' }] },
        );
        return [g.dependencyResolution.kind, g.dependencyResolution.upstream,
          /3\.7\.12/.test(g.nextAction), /probe|flutter --version/.test(g.nextAction)];
      })(),
      want: ['runtime-version-mismatch', false, true, true],
    },
    {
      // 负向：矩阵里没有任何运行时能满足 → 只能说"运行时救不了"，不许编造候选 tag
      name: '（负向）矩阵无候选 → runtime-version-unavailable，不得点名任何 tag',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'pub-version-solving-failed', evidence: 'version solving failed.' },
          { env: { sdk: '>=4.0.0 <5.0.0' },
            current: { frameworkVersion: '3.50.0', dartVersion: '3.14.0' },
            runtimes: [{ ohosTag: '3.50.0+ohos-1.3.2', frameworkVersion: '3.50.0', dartVersion: '3.14.0' }] },
        );
        return [g.dependencyResolution.kind, g.dependencyResolution.upstream,
          /3\.50\.0\+ohos/.test(g.nextAction), /换掉该工程/.test(g.nextAction)];
      })(),
      want: ['runtime-version-unavailable', false, false, true],
    },
    {
      // 负向：没有 environment 时不得改判（沿用旧结论），否则等于凭空猜运行时
      name: '（负向）无 environment → 仍是 legacy version-solving（upstream=true）',
      got: (() => {
        const g = applyDependencyGate(
          computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] }),
          { ok: false, reason: 'pub-version-solving-failed', evidence: 'version solving failed.' },
          { env: {}, current: { frameworkVersion: '3.50.0', dartVersion: '3.14.0' }, runtimes: [] },
        );
        return [g.dependencyResolution.kind, g.dependencyResolution.upstream];
      })(),
      want: ['version-solving', true],
    },
    {
      // 负向：依赖解析正常时，闸门结论一个字都不许改
      name: '（负向）depsResolved.ok=true → Gate2 原样返回，不注入 dependencyResolution',
      got: (() => {
        const base = computeGate2({ results: [{ type: 'T1' }], byType: { T1: 1 }, unresolved: [] });
        const g = applyDependencyGate(base, { ok: true, evidence: '解析到 12 个包' });
        return [g.open, Object.prototype.hasOwnProperty.call(g, 'dependencyResolution'), g.reason === base.reason];
      })(),
      want: [true, false, true],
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

  // ── 鸿蒙可达性（UNREACH）：实跑 plugin_lab 撞出的 Gate 2 误杀（P-81）──
  //
  // 现场：path_provider_android 判 T-PLAT 正确，但它的子依赖 jni_flutter
  // 被挂成 T2?（待定）→ Gate 2 关闭。jni_flutter 只会跑在 Android 上，
  // 鸿蒙构建里根本没有它。判据必须区分"没查完"与"鸿蒙侧不存在"。
  const REACH_PKGS = [
    { name: 'plugin_lab', isDirect: true, pluginPlatforms: {} },
    { name: 'path_provider', isDirect: true, pluginPlatforms: { android: { default_package: 'path_provider_android' } } },
    {
      name: 'path_provider_android', isDirect: false,
      pluginPlatforms: { android: { pluginClass: 'PathProviderAndroid' } },
      pluginImplements: 'path_provider',
    },
    {
      name: 'path_provider_ohos', isDirect: true,
      pluginPlatforms: { ohos: { pluginClass: 'PathProviderOhos' } },
      pluginImplements: 'path_provider',
    },
    { name: 'jni', isDirect: false, pluginPlatforms: { android: {} } },
    { name: 'jni_flutter', isDirect: false, pluginPlatforms: { android: {}, linux: {} } },
    { name: 'battery_plus', isDirect: true, pluginPlatforms: { android: {} } },
  ];
  const REACH_EDGES = new Map([
    ['plugin_lab', ['path_provider', 'path_provider_ohos', 'battery_plus']],
    ['path_provider', ['path_provider_android']],
    ['path_provider_android', ['jni', 'jni_flutter']],
    ['jni_flutter', ['jni']],
  ]);
  const REACH_RESULTS = [
    { package: 'plugin_lab', type: 'T-NA', unresolved: false },
    { package: 'path_provider', type: 'T0', unresolved: false },
    { package: 'path_provider_android', type: 'T-PLAT', unresolved: false },
    { package: 'path_provider_ohos', type: 'T-PLAT', unresolved: false },
    { package: 'jni', type: 'T3', unresolved: false },
    { package: 'jni_flutter', type: 'T2?', unresolved: true },
    { package: 'battery_plus', type: 'T0', unresolved: false },
  ];
  const reachOf = (results, packages = REACH_PKGS) =>
    computeOhosReachable({ packages, edges: REACH_EDGES, results });
  const gateOf = (rs) => {
    const unresolved = rs.filter((r) => r.unresolved);
    const byType = {};
    for (const r of rs) byType[r.type] = (byType[r.type] ?? 0) + 1;
    return computeGate2({ results: rs, byType, unresolved });
  };

  const unreachCases = [
    {
      // ★ 核心：只经 Android 实现包引入的未判定项必须改判 T-UNREACH 并放行闸门
      name: '仅经非鸿蒙实现包引入的未判定项 → T-UNREACH 且 Gate 2 开闸',
      got: (() => {
        const { results: rs } = reclassifyUnreachable({ results: REACH_RESULTS, reach: reachOf(REACH_RESULTS) });
        const jf = rs.find((r) => r.package === 'jni_flutter');
        return [jf.type, jf.unresolved, gateOf(rs).open];
      })(),
      want: ['T-UNREACH', false, true],
    },
    {
      // 证据：必须留下引用链，不能只写一句"不可达"
      name: 'T-UNREACH 必须带 blockedPath 引用链',
      got: (() => {
        const { results: rs } = reclassifyUnreachable({ results: REACH_RESULTS, reach: reachOf(REACH_RESULTS) });
        return rs.find((r) => r.package === 'jni_flutter').blockedPath;
      })(),
      want: ['path_provider', 'path_provider_android', 'jni_flutter'],
    },
    {
      // 负向①：直接依赖（鸿蒙可达）的未判定项仍必须拦住闸门
      name: '（负向）鸿蒙可达的未判定项仍拦 Gate 2',
      got: (() => {
        const base = REACH_RESULTS.map((r) => (r.package === 'battery_plus'
          ? { ...r, type: 'T2?', unresolved: true } : r));
        const { results: rs, reclassified } = reclassifyUnreachable({ results: base, reach: reachOf(base) });
        const bat = rs.find((r) => r.package === 'battery_plus');
        return [bat.type, bat.unresolved, reclassified.includes('battery_plus'), gateOf(rs).open];
      })(),
      want: ['T2?', true, false, false],
    },
    {
      // 负向②：老图没有 isDirect 时不许"一刀切成不可达"放行闸门
      name: '（负向）无 isDirect 信息 → 不重分类，闸门保持关闭',
      got: (() => {
        const pkgs = REACH_PKGS.map(({ isDirect, ...rest }) => rest);
        const reach = computeOhosReachable({ packages: pkgs, edges: REACH_EDGES, results: REACH_RESULTS });
        const { results: rs, reclassified } = reclassifyUnreachable({ results: REACH_RESULTS, reach });
        return [reach.hasDirectInfo, reclassified.length, gateOf(rs).open];
      })(),
      want: [false, 0, false],
    },
    {
      // 负向③：带 ohos 平台的 T-PLAT 是鸿蒙侧实现，不能当"外来实现"挡掉
      name: '（负向）T-PLAT 带 ohos 平台仍算鸿蒙可达',
      got: (() => {
        const reach = reachOf(REACH_RESULTS);
        return [reach.reachable.has('path_provider_ohos'), reach.blockedPaths.has('path_provider_ohos')];
      })(),
      want: [true, false],
    },
    {
      // 线上重跑实测：jni_flutter 曾被判 T3"鸿蒙无此能力·显式降级"，
      // 而它只跑在 Android 上 —— T3 会把一个不存在的包排进阶段 3
      name: '不可达的 T3 必须改判 T-UNREACH，不得留在阶段 3 排期',
      got: (() => {
        const { results: rs } = reclassifyUnreachable({ results: REACH_RESULTS, reach: reachOf(REACH_RESULTS) });
        const jni = rs.find((r) => r.package === 'jni');
        return [jni.type, jni.superseded?.type, jni.blockers.length, (jni.actions ?? []).map((a) => a.op)];
      })(),
      want: ['T-UNREACH', 'T3', 0, ['no-op']],
    },
    {
      // 负向④：平台实现包自己是原因不是结论，类型不许被改掉
      name: '（负向）T-PLAT 平台实现包保持 T-PLAT，只补 ohosReachable=false',
      got: (() => {
        const { results: rs } = reclassifyUnreachable({ results: REACH_RESULTS, reach: reachOf(REACH_RESULTS) });
        const pa = rs.find((r) => r.package === 'path_provider_android');
        return [pa.type, pa.ohosReachable];
      })(),
      want: ['T-PLAT', false],
    },
    {
      // 负向⑤：边不全（某包 pubspec 读不到）时不得推断可达性
      name: '（负向）edgesComplete=false → 不做推断，闸门保持关闭',
      got: (() => {
        const reach = computeOhosReachable({
          packages: REACH_PKGS, edges: REACH_EDGES, results: REACH_RESULTS, edgesComplete: false,
        });
        const { results: rs, reclassified } = reclassifyUnreachable({ results: REACH_RESULTS, reach });
        return [reach.hasDirectInfo, reclassified.length, gateOf(rs).open];
      })(),
      want: [false, 0, false],
    },
    {
      // 边解析：只认 dependencies 段，dev_dependencies 与子字段都不算边
      name: 'pubspec 边只取 dependencies 段（忽略 dev_dependencies/子字段）',
      got: parsePubspecDependencyNames([
        'name: demo',
        'dependencies:',
        '  flutter:',
        '    sdk: flutter',
        '  path: ^1.9.0',
        '  # 注释不算',
        'dev_dependencies:',
        '  flutter_test:',
        '    sdk: flutter',
        '',
      ].join('\n')),
      want: ['flutter', 'path'],
    },
  ];
  const unreachResults = unreachCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'UNREACH',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

  // ── 联邦 hub 空 surface 审计（HUB）：纯 Dart 默认 / FFI / 未定位 三分 ──
  //
  // ★ 实跑 l1_xiaozhi（opus_flutter）与 l2_wonderous（pointer_interceptor）暴露：
  //   两者都是联邦 hub 且系统 API 提取为空，但成因完全不同 —— 一个要交叉编译原生库，
  //   一个纯 Dart 默认实现即可。把两者都挂成 T2? 会让 Gate 2 永远关不上。
  const HUB_DEFAULT_OK = [
    'abstract class PointerInterceptorPlatform extends PlatformInterface {',
    '  static PointerInterceptorPlatform _instance = DefaultPointerInterceptor();',
    '}',
    'class DefaultPointerInterceptor extends PointerInterceptorPlatform {',
    '  Widget buildWidget({required Widget child, bool debug = false, Key? key}) {',
    '    return child;',
    '  }',
    '}',
  ].join('\n');
  const HUB_DEFAULT_THROWS = [
    'abstract class OpusFlutterPlatform extends PlatformInterface {',
    '  static OpusFlutterPlatform _instance = new OpusFlutterPlatformUnsupported();',
    '  Future<dynamic> load() { throw UnimplementedError("load() has not been implemented."); }',
    '}',
    'class OpusFlutterPlatformUnsupported extends OpusFlutterPlatform {',
    '  Future<dynamic> load() { throw new UnsupportedError("Automatic loading is not supported!"); }',
    '}',
  ].join('\n');
  const hubAuditCases = [
    {
      name: '平台接口默认实现不抛异常 → throws=false（pointer_interceptor 形状）',
      got: (() => { const d = auditPlatformDefault([{ file: 'pi.dart', text: HUB_DEFAULT_OK }]); return [d.found, d.defaultClass, d.throws]; })(),
      want: [true, 'DefaultPointerInterceptor', false],
    },
    {
      name: '平台接口默认实现抛 UnsupportedError → throws=true（opus_flutter 形状）',
      got: (() => { const d = auditPlatformDefault([{ file: 'pi.dart', text: HUB_DEFAULT_THROWS }]); return [d.found, d.defaultClass, d.throws]; })(),
      want: [true, 'OpusFlutterPlatformUnsupported', true],
    },
    {
      name: '无静态默认实例 → found=false，throws=null（不得据此判 T1，负向）',
      got: (() => { const d = auditPlatformDefault([{ file: 'pi.dart', text: 'class Foo { void x() {} }' }]); return [d.found, d.throws]; })(),
      want: [false, null],
    },
    {
      name: '默认类体找不到 → throws=null（证据不全，不得当 false 用，负向）',
      got: (() => { const d = auditPlatformDefault([{ file: 'pi.dart', text: 'static Foo _instance = new Bar();' }]); return [d.found, d.throws]; })(),
      want: [true, null],
    },
    {
      name: 'DynamicLibrary.open 命中 FFI（opus_flutter_windows 形状）',
      got: detectFfiSources([{ file: 'w.dart', text: "return DynamicLibrary.open('libopus.so');" }]).hasFfi,
      want: true,
    },
    {
      name: "import 'dart:ffi' + DynamicLibrary.process 命中 FFI（opus_flutter_ios 形状）",
      got: detectFfiSources([{ file: 'i.dart', text: "import 'dart:ffi';\nFuture<dynamic> load() async { return DynamicLibrary.process(); }" }]).hasFfi,
      want: true,
    },
    {
      name: '普通 Dart 文件无 FFI → hasFfi=false（负向）',
      got: detectFfiSources([{ file: 'x.dart', text: "import 'package:flutter/widgets.dart';\nclass A {}" }]).hasFfi,
      want: false,
    },
    {
      name: '注释里的 DynamicLibrary 不算 FFI（负向，防误判 T2）',
      got: detectFfiSources([{ file: 'c.dart', text: "// 旧实现曾用 DynamicLibrary.open('libx.so')\nclass A {}" }]).hasFfi,
      want: false,
    },
    {
      // 判型入口必须与 4 个 helper 连起来测：只测 helper 不测分支，等于没测。
      name: `判型：默认实现可用 + 无 FFI → T1（${decideHubEmptySurface({ found: true, throws: false }, { hasFfi: false })}）`,
      got: decideHubEmptySurface({ found: true, throws: false, defaultClass: "D", evidence: [] }, { hasFfi: false }),
      want: "T1",
    },
    {
      name: `判型：默认抛异常但存在 FFI → T2-FFI 优先（${decideHubEmptySurface({ found: true, throws: true }, { hasFfi: true })}）`,
      got: decideHubEmptySurface({ found: true, throws: true, defaultClass: "D", evidence: [] }, { hasFfi: true }),
      want: "T2-FFI",
    },
    {
      name: `判型：默认抛异常且无 FFI → T2-NOIMPL（${decideHubEmptySurface({ found: true, throws: true }, { hasFfi: false })}）`,
      got: decideHubEmptySurface({ found: true, throws: true, defaultClass: "D", evidence: [] }, { hasFfi: false }),
      want: "T2-NOIMPL",
    },
    {
      name: `判型：found=false 且无 FFI → UNRESOLVED（负向：证据不全不得给结论）`,
      got: decideHubEmptySurface({ found: false, throws: null, defaultClass: null, evidence: [] }, { hasFfi: false }),
      want: "UNRESOLVED",
    },
    {
      name: `判型：throws=null 且无 FFI → UNRESOLVED（负向：默认类体找不到不得当 false）`,
      got: decideHubEmptySurface({ found: true, throws: null, defaultClass: "D", evidence: [] }, { hasFfi: false }),
      want: "UNRESOLVED",
    },
    {
      name: `判型：缺 def 参数也不得崩、按证据不全处理（负向）`,
      got: decideHubEmptySurface(undefined, undefined),
      want: "UNRESOLVED",
    },
  ];
  const hubAuditResults = hubAuditCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'HUB',
      desc: c.name,
      expectThrow: false,
      didThrow: false,
      pass,
      error: pass ? null : `got=${JSON.stringify(c.got)} want=${JSON.stringify(c.want)}`,
    };
  });

  // ── #30：主包自声明 platforms.ohos 的快捷出口审计（T0AUDIT）──
  //   声明 ohos 只证明注册路径存在，不证明包内平台分支与传递依赖已适配。
  //   旧实现直接 return T0 + actions:[{op:'none'}]，于是自带风险分支的包被当成
  //   零改动；这里把三类审计（分支 / 传递依赖 / FFI core）分别钉成断言。
  const t0Pkg = (name, extra = {}) => mkPkg(name, {
    pluginPlatforms: { ohos: { pluginClass: `${name}.OhosPlugin` } },
    ...extra,
  });
  const t0Run = ({ pkg, packages = [pkg], edges = edgesOf({}), branches = [] }) =>
    auditOwnOhosShortcut({ pkg, graph: { packages }, packageEdges: edges, branches, ownOhos: pkg.pluginPlatforms.ohos });

  const t0RiskySqflite = t0Run({ pkg: t0Pkg('sqflite_common_ffi') });
  const t0RiskySqlite3 = t0Run({ pkg: t0Pkg('sqlite3') });
  const t0RiskyIsar = t0Run({ pkg: t0Pkg('isar') });
  const t0RiskyObjectBox = t0Run({ pkg: t0Pkg('objectbox') });

  const t0AuditCases = [
    {
      name: '主包已声明 ohos 且审计干净 → T0，唯一动作 none（正例）',
      got: (() => {
        const r = t0Run({ pkg: t0Pkg('flutter_amap_map') });
        return [r.type, r.actions.map((a) => a.op)];
      })(),
      want: ['T0', ['none']],
    },
    {
      name: '声明 ohos 但包内 Platform.isXxx 裸分支 → 不得判 T0（T1 + add-ohos-branch）',
      got: (() => {
        const r = t0Run({
          pkg: t0Pkg('plugin_with_branch'),
          branches: [{ kind: 'Platform.isAndroid', file: 'lib/branch.dart', line: 7 }],
        });
        return [r.type, r.actions.map((a) => a.op)];
      })(),
      want: ['T1', ['add-ohos-branch']],
    },
    {
      name: '声明 ohos 但传递依赖缺 ohos 实现 → T1 + add-transitive-ohos-impl（负向）',
      got: (() => {
        const pkg = t0Pkg('agg_with_dep');
        const dep = mkPkg('path_provider', { isPluginAnyPlatform: true, pluginPlatforms: { android: {}, ios: {} } });
        const r = t0Run({ pkg, packages: [pkg, dep], edges: edgesOf({ agg_with_dep: ['path_provider'], path_provider: [] }) });
        return [r.type, r.actions.map((a) => a.op), r.gap?.kind];
      })(),
      want: ['T1', ['add-transitive-ohos-impl'], 'ohos-declared-but-platform-risk'],
    },
    {
      name: '声明 ohos 但依赖 sqflite_common_ffi（桌面 FFI）→ T2 + replace-desktop-ffi',
      got: [t0RiskySqflite.type, t0RiskySqflite.actions.map((a) => a.op)],
      want: ['T2', ['replace-desktop-ffi']],
    },
    {
      name: '声明 ohos 但依赖 sqlite3（桌面 FFI）→ T2（负向，不得 T0）',
      got: t0RiskySqlite3.type,
      want: 'T2',
    },
    {
      name: '声明 ohos 但依赖 isar（预编译 FFI core）→ T2 + replace-prebuilt-ffi-core',
      got: [t0RiskyIsar.type, t0RiskyIsar.actions.map((a) => a.op)],
      want: ['T2', ['replace-prebuilt-ffi-core']],
    },
    {
      name: '声明 ohos 但依赖 objectbox（预编译 FFI core）→ T2（负向，不得 T0）',
      got: t0RiskyObjectBox.type,
      want: 'T2',
    },
    {
      name: '任一侧有风险时不得出现 op:none（负向，防止假 T0 动作）',
      got: [t0RiskySqflite, t0RiskySqlite3, t0RiskyIsar, t0RiskyObjectBox]
        .some((r) => r.actions.some((a) => a.op === 'none')),
      want: false,
    },
  ];
  const t0AuditResults = t0AuditCases.map((c) => {
    const pass = JSON.stringify(c.got) === JSON.stringify(c.want);
    return {
      assertion: 'T0AUDIT',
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

  const all = [...results, ...structuralResults, ...candidateResults, ...t1BranchResults, ...t1TransResults, ...t1FfiResults, ...desktopResults, ...hubAuditResults, ...gateResults, ...unreachResults, ...t0AuditResults];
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
/**
 * P-201：把 assessPubEnv 的结论翻成依赖闸门的归因。
 *
 * 只有当"工程的 environment 能落到矩阵上"时才返回；判不了（unknown）返回 null，
 * 让调用方走原有分支 —— 宁可沿用旧结论，也不许凭空说"换某个版本就好了"。
 */
export function runtimeVerdict(assessment, evidenceLine = '') {
  if (!assessment || !assessment.decision || assessment.decision === 'unknown') return null;
  const ev = String(evidenceLine || '').slice(0, 300);
  const pins = (assessment.candidates ?? [])
    .find((c) => c.pins)?.pins ?? null;
  switch (assessment.decision) {
    case 'library-swap-required':
      return {
        kind: 'dependency-conflict',
        upstream: false,
        reason: assessment.reason
          + (pins ? `；候选运行时同样钉 test_api ${pins.testApi} / matcher ${pins.matcher}，换运行时无法解除 SDK 侧约束` : ''),
        evidenceLine: ev,
        nextAction: '把冲突的构建器/分析器包整体升到 analyzer 13 世代（例如 dart_mappable_builder ≥4.9.1、freezed ≥4.0.1），'
          + '而不是换 Flutter 版本；升级后用 node scripts/runtime_matrix.mjs --match --pubspec <pubspec> 复核',
        runtimeAssessment: assessment,
      };
    case 'runtime-switch-possible':
      return {
        kind: 'runtime-version-mismatch',
        upstream: false,
        reason: assessment.reason,
        evidenceLine: ev,
        nextAction: `切到 ${assessment.candidates[0].ohosTag}（Dart ${assessment.candidates[0].dartVersion}）后重跑 pub get；`
          + '该运行时在 API 26 上的构建是否验证过见 references/runtimes.json 的 apiLevelsVerified',
        runtimeAssessment: assessment,
      };
    case 'runtime-switch-needs-probe':
      return {
        kind: 'runtime-version-mismatch',
        upstream: false,
        reason: assessment.reason,
        evidenceLine: ev,
        nextAction: `先 probe 候选运行时拿到准确 Dart 版本（${assessment.candidates[0]?.probeCommand ?? 'bin/flutter --version'}），`
          + `满足约束后再切到 ${assessment.candidates[0].ohosTag}`,
        runtimeAssessment: assessment,
      };
    case 'runtime-unavailable':
      return {
        kind: 'runtime-version-unavailable',
        upstream: false,
        reason: assessment.reason + ' —— 这是"没有可用运行时"，不是"上游代码写错了"',
        evidenceLine: ev,
        nextAction: '换用同能力但约束更宽的库版本，或把上游 SDK 约束收窄到矩阵覆盖范围；'
          + '若确认无法替换，须在基准集里换掉该工程，不得记成上游不兼容从分母里摘掉',
        runtimeAssessment: assessment,
      };
    default:
      return null;
  }
}

export function explainDependencyBlock(deps, ctx = {}) {
  if (!deps || deps.ok !== false) return null;
  // ★ P-201：求解失败到底该"换运行时"还是"换库"，由工程自己的 environment 决定。
  //   实测 l3_localsend：sdk ^3.11.0 / flutter ^3.47.0 在 3.50.0(Dart 3.14.0) 上是满足的，
  //   冲突来自 SDK 钉死的 matcher 0.12.20 → test>=1.31.2 → analyzer>=13，而
  //   dart_mappable_builder 4.8.0 要 analyzer<13。此时换 3.47.9 也没用（同样钉 matcher 0.12.20），
  //   唯一出路是把 codegen 升到 analyzer 13 世代 —— 所以不能一律记"上游不兼容"。
  const assessment = ctx.env || ctx.runtimes
    ? assessPubEnv({ env: ctx.env ?? {}, current: ctx.current ?? {}, runtimes: ctx.runtimes ?? [] })
    : null;
  const ev = String(deps.evidence ?? '');
  const lastLine = ev.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? '';
  // ★ P-200：求解失败原文点名了 *_ohos / *_harmonyos 适配包 —— 冲突发生在适配包与主包之间，
  //   属"适配侧"而非"上游源码不兼容"。实测 l3_smoothapp 的 gate.reason 写着"失败发生在鸿蒙适配之前"，
  //   而 evidenceLine 却是 'Because package_info_plus … file_picker_ohos … version solving failed' ——
  //   自证矛盾，且 upstream:true 会把适配问题从"准入分母"里摘出去（洗绿速率）。
  const ADAPTER_PKG_RE = /\b[a-z0-9]+(?:_[a-z0-9]+)*_(?:ohos|harmonyos)\b/g;
  const adapterHits = [...new Set(ev.match(ADAPTER_PKG_RE) ?? [])];
  if ((deps.reason === 'pub-version-solving-failed' || /version solving failed/i.test(ev)) && adapterHits.length > 0) {
    return {
      kind: 'adapter-version-conflict',
      upstream: false,
      reason: '依赖求解失败（version solving failed），冲突文本点名鸿蒙适配包（'
        + adapterHits.join('、') + '）—— 适配包与主包/传递依赖的版本区间不相交，属适配侧问题，'
        + '不是上游源码在当前 SDK 上编不过',
      evidenceLine: lastLine.slice(0, 300),
      nextAction: '把主包固定到与适配包同代的版本，或换用与当前主包兼容的适配包版本；'
        + '若冲突的是平台无关的传递依赖（如 win32 / platform_interface）可用 dependency_overrides 固定一侧，'
        + '但要确认该实现不会被编进 ohos 目标（build.mjs 的 S1 归因会给出具体冲突链）',
    };
  }
  if (deps.reason === 'pub-version-solving-failed' || /version solving failed/i.test(ev)) {
    const resolved = runtimeVerdict(assessment, lastLine);
    if (resolved) return resolved;
    return {
      kind: 'version-solving',
      upstream: true,
      reason: '依赖求解失败（version solving failed）：工程声明的依赖约束与当前 Flutter/Dart SDK 冲突，失败发生在鸿蒙适配之前',
      evidenceLine: lastLine.slice(0, 300),
      nextAction: '按上游不兼容记档（不计适配失败）；要真正构建需换用工程声明的 Flutter 版本或由人调整 pubspec —— 阶段 2 只读，不自动改依赖',
    };
  }
  // ★ 实测 l1_osc：pub deps 同样 exit=0 + 空 stdout，但 stderr 是空安全下界错误：
  //   The lower bound of "sdk: '>=2.0.0-dev.68.0 <3.0.0'" must be 2.12.0 or higher…
  //   The current Dart SDK (3.14.0) only supports null safety.
  //   这与 version solving 是两类上游问题，但都属于"鸿蒙适配之前就编不过"。
  if (deps.reason === 'pub-null-safety-floor' || /only supports null safety|must be 2\.12\.0/i.test(ev)) {
    const resolved = runtimeVerdict(assessment, ev.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' '));
    if (resolved) return resolved;
    return {
      kind: 'dart-sdk-null-safety-floor',
      upstream: true,
      reason: '依赖解析失败：工程 SDK 下界低于 2.12（未启用空安全），当前 Dart 只支持空安全 —— 失败发生在鸿蒙适配之前',
      evidenceLine: ev.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' ').slice(0, 300),
      nextAction: '按上游不兼容记档（不计适配失败）；要构建需上游把 SDK 下界提到 >=2.12 并完成空安全迁移',
    };
  }
  // ★ 实测 l2_folio：依赖声明了 git:// 协议，受限网络下 clone 超时 —— 这是环境/网络问题，
  //   不是上游源码不兼容，也不能让人去"恢复 PUB_CACHE"。
  if (deps.reason === 'pub-git-source-failed' || /Git error\. Command: `git clone/i.test(ev)) {
    return {
      kind: 'git-source',
      upstream: false,
      reason: '依赖树未解析：工程含 git 协议依赖且拉取失败（网络不可达），失败发生在鸿蒙适配之前，但归因是环境而非上游代码',
      evidenceLine: ev.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-4).join(' ').slice(0, 300),
      nextAction: '给 git 配置镜像（url.<镜像>.insteadOf 覆盖 git://github.com 与 https://github.com）后重跑；不要把结论记成上游不兼容',
    };
  }
  if (deps.reason === 'spawn-error') {
    return {
      kind: 'toolchain',
      upstream: false,
      reason: 'flutter 可执行文件未能启动，依赖树无从解析',
      evidenceLine: lastLine.slice(0, 300),
      nextAction: '先修环境：确认 flutter 路径 / PATH（node scripts/doctor.mjs），不要据此判定工程依赖有问题',
    };
  }
  if (deps.reason === 'timeout') {
    return {
      kind: 'timeout',
      upstream: false,
      reason: 'flutter pub deps 超时，依赖树未取到',
      evidenceLine: lastLine.slice(0, 300),
      nextAction: '重跑（首次初始化 / 网络阻塞）；仍超时再查 PUB_HOSTED_URL 与网络',
    };
  }
  return {
    kind: deps.reason ?? 'unknown',
    upstream: false,
    reason: `依赖树未解析（${deps.error ?? '未知原因'}）`,
    evidenceLine: lastLine.slice(0, 300),
    nextAction: '先恢复依赖解析再判型：确认网络 / PUB_CACHE 后由操作人员执行 flutter pub get（阶段 2 只读，不自动写）',
  };
}

/**
 * 把依赖解析状态并入 Gate2。
 *
 * ★ 依赖没解析出来时，triage 拿到的是 pubspec **约束**而不是真实解析版本，
 *   判型证据天然不足 —— 此时闸门一律不得开，且原因必须指向真正的失败类别，
 *   不能让人去"恢复网络重跑"（实测 l2_mhabit 的网络是好的，失败是版本冲突）。
 */
export function applyDependencyGate(gate, deps, ctx = {}) {
  const block = explainDependencyBlock(deps, ctx);
  if (!block) return gate;
  return {
    ...gate,
    open: false,
    reason: `${block.reason}；${gate.reason}`,
    nextAction: block.nextAction,
    dependencyResolution: block,
  };
}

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
        + `不适用=${byType['T-NA'] ?? 0}，鸿蒙不可达=${byType['T-UNREACH'] ?? 0}）`
      : `${unresolved.length} 个依赖未判定：${unresolved.map((r) => r.package).join(', ')}`;
  const nextAction = emptyScan
    ? '回到阶段 2：确认扫描定位到的应用包目录与 flutter 可执行路径后重跑 scan_project.mjs'
    : unresolved.length === 0
      ? 'node scripts/patch_ohos.mjs --project <dir> --plan <migration-plan.json>'
      : '恢复网络重跑，或人工确认未判定项；「待定」不是结论，是没做完';
  return { open, emptyScan, coverage, reason, nextAction };
}

// ─────────────────────────────────────────────────────────────
// 鸿蒙可达性（纯函数，可被合成用例验证）
// ─────────────────────────────────────────────────────────────

/**
 * 从 pubspec.yaml 抽出 `dependencies:` 段的包名。
 *
 * 只认顶层 `dependencies:` 之下、两个空格缩进的条目：四空格缩进是某个依赖的
 * 子字段（`sdk: flutter` / `version: ...`），`dev_dependencies` 与
 * `dependency_overrides` 都不进构建图，一律不算边。
 *
 * 不引 YAML 库（AGENTS.md ①）：pub 上每个包都是同一种缩进风格，
 * 这里要的是"边"，不是一份通用 YAML 文档。
 */
export function parsePubspecDependencyNames(text) {
  if (typeof text !== 'string' || text === '') return [];
  const out = [];
  let inDeps = false;
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^dependencies:\s*(#.*)?$/.test(rawLine)) { inDeps = true; continue; }
    if (!inDeps) continue;
    if (/^\s*$/.test(rawLine) || /^\s*#/.test(rawLine)) continue;
    if (/^\S/.test(rawLine)) break;                     // 顶层键：dependencies 段结束
    const m = /^ {1,2}([A-Za-z0-9_]+)\s*:/.exec(rawLine);
    if (m) out.push(m[1]);
  }
  return out;
}

/**
 * 为图里每个包读一次 pubspec.yaml，得到 `包名 → 依赖包名[]` 的边。
 *
 * 读不到的包必须记进 `missing`：把"没读到"当成"没有依赖"，会让它的整棵子树
 * 在可达性计算里凭空消失，然后被改判成 T-UNREACH —— 一个静默的假结论。
 */
export async function collectPackageEdges(packages = [], readTextFn = readText) {
  const edges = new Map();
  const missing = [];
  for (const pkg of packages) {
    if (!pkg?.name) continue;
    if (!pkg.srcDir) { missing.push(pkg.name); continue; }
    const text = await readTextFn(path.join(pkg.srcDir, 'pubspec.yaml'));
    if (text == null) { missing.push(pkg.name); continue; }
    edges.set(pkg.name, parsePubspecDependencyNames(text));
  }
  return { edges, missing };
}

/**
 * 算出"鸿蒙构建真的会把哪些包拉进来"。
 *
 * ★ 实跑撞出来的（插件实验工程 plugin_lab）：path_provider_android 被正确判成
 *   T-PLAT（不参与鸿蒙化），但它的子依赖 jni_flutter 被挂成 T2?（待定），
 *   于是 Gate 2 关闭 —— 而 jni_flutter 只经由一个**只会跑在 Android 上**的实现包
 *   引入，鸿蒙构建根本不注册它。这就是拿"整张依赖图"当"鸿蒙可达图"用。
 *
 *   规则：从应用直接依赖出发做 BFS；平台实现包（T-PLAT 且 platforms 不含 ohos）
 *   自身不进鸿蒙构建，也不许穿过它继续遍历。被它挡住的分支记进 blockedPaths，
 *   作为 T-UNREACH 的可复核证据（引用链），而不是一句"没查到"。
 *
 *   hasDirectInfo=false（老图没有 isDirect 字段）时不做任何重分类：
 *   拿不准可达性时保持原判定，比悄悄放行安全。
 */
export function computeOhosReachable({
  packages = [], edges = new Map(), results = [], edgesComplete = true,
} = {}) {
  const typeOf = new Map(results.map((r) => [r.package, r.type]));
  const hasDirectInfo = packages.some((p) => p.isDirect === true);
  const reachable = new Set();
  const blockedPaths = new Map();
  // 边不全时不做任何推断：缺一条边就可能把整棵子树误判成"不触达"，
  // 而 T-UNREACH 是个结论，错了比"待定"更危险。
  if (!hasDirectInfo || !edgesComplete) {
    return { hasDirectInfo: false, reachable, blockedPaths, edgesComplete };
  }

  const isForeignImpl = new Set(packages
    .filter((p) => typeOf.get(p.name) === 'T-PLAT'
      && !Object.prototype.hasOwnProperty.call(p.pluginPlatforms ?? {}, 'ohos'))
    .map((p) => p.name));

  const queue = [];
  for (const p of packages) {
    if (p.isDirect === true && !isForeignImpl.has(p.name)) {
      reachable.add(p.name);
      queue.push([p.name, [p.name]]);
    }
  }

  while (queue.length > 0) {
    const [name, from] = queue.shift();
    for (const dep of edges.get(name) ?? []) {
      const via = [...from, dep];
      if (!isForeignImpl.has(dep)) {
        if (reachable.has(dep)) continue;
        reachable.add(dep);
        queue.push([dep, via]);
        continue;
      }
      // 撞上非鸿蒙实现包：它和它独占的子依赖都进不了鸿蒙构建
      if (!blockedPaths.has(dep)) blockedPaths.set(dep, via);
      const stack = [[dep, via]];
      while (stack.length > 0) {
        const [node, base] = stack.pop();
        for (const d of edges.get(node) ?? []) {
          if (reachable.has(d) || isForeignImpl.has(d)) continue;
          if (blockedPaths.has(d)) continue;
          const path2 = [...base, d];
          blockedPaths.set(d, path2);
          stack.push([d, path2]);
        }
      }
    }
  }
  return { hasDirectInfo: true, reachable, blockedPaths, edgesComplete: true };
}

// ─────────────────────────────────────────────────────────────
// 纯 Dart 聚合包的传递依赖审计（P-153 / P-154）
// ─────────────────────────────────────────────────────────────

// 桌面 FFI：在 OHOS 上加载 glibc 版动态库（`libsqlite3.so` 依赖 `ld-linux-aarch64.so.1`），
// 运行期必失败。真机 lab31：`sqflite_common_ffi 2.4.7` 抛
// `Failed to load dynamic library 'libsqlite3.so': Error loading shared library ld-linux-aarch64.so.1`。
// OHOS 上必须改用原生 `sqflite_ohos`（走 MethodChannel），不能用桌面 FFI。
const DESKTOP_FFI_PACKAGES = new Set(['sqflite_common_ffi', 'sqlite3']);

function isPluginHub(p) {
  if (p.pluginImplements) return false; // 平台实现包不是 hub（T-PLAT）
  if (p.isPluginAnyPlatform) return true;
  if (Object.keys(p.pluginPlatforms ?? {}).length > 0) return true;
  return Boolean(p.dirs?.android || p.dirs?.ios);
}

function hasOhosCoverage(p) {
  if (Object.prototype.hasOwnProperty.call(p.pluginPlatforms ?? {}, 'ohos')) return true;
  return Boolean(p.dirs?.ohos);
}

/**
 * 审计一个"纯 Dart"包的传递依赖（P-154）。
 *
 * ★ 为什么需要（真机 lab31）：`flutter_cache_manager 3.5.0` 自身没有原生目录、
 *   没有 MethodChannel，按"纯 Dart → 不需鸿蒙化"判型会被放过；但它的传递依赖
 *   `path_provider` 没有 ohos 实现，`getSingleFile` 会**挂 30s 超时**（不是抛
 *   MissingPluginException，而是下载流永远不完成），补 `path_provider_ohos 2.2.1`
 *   后 size=65536 立即成功。所以"纯 Dart ≠ 免适配"，还要看它拉进来的原生插件。
 *
 * 另：`sqflite_common_ffi` / `sqlite3` 是纯 Dart FFI，不走插件通道，但桌面版动态库
 *   在 OHOS 加载器上必失败，单独归类为 desktopFfi（P-153）。
 *
 * 规则：
 *  - 只把"插件 hub"计入 missingNative（跳过 pluginImplements 平台实现包）；
 *  - hub 自身 pluginPlatforms/dirs 带 ohos，或有 `pluginImplements=<hub>` 的 ohos 子包 → 已覆盖；
 *  - 结果只用于把"不需鸿蒙化"这顶帽子摘掉，绝不据此判 T0/T3。
 *
 * @returns {{missingNative: string[], desktopFfi: string[]}}
 */
export function auditPureDartTransitiveDeps(pkg, { packages = [], edges = new Map() } = {}) {
  const byName = new Map(packages.map((p) => [p?.name, p]));
  const missingNative = [];
  const desktopFfi = [];
  // hub → 是否存在带 ohos 的实现子包
  const coveredByChild = new Set();
  for (const p of packages) {
    if (p?.pluginImplements && hasOhosCoverage(p)) coveredByChild.add(p.pluginImplements);
  }
  if (pkg?.name && DESKTOP_FFI_PACKAGES.has(pkg.name)) desktopFfi.push(pkg.name);

  // 识别"非鸿蒙平台实现包"：两条来源
  //   ① 自声明 `plugin.implements: <hub>` 且自身无 ohos（如 path_provider_android）
  //   ② 被某个 hub 在**非 ohos** 平台下声明为 `default_package`（如 sqflite 的 android → sqflite_android）
  //      —— 这类包不再写 implements，只靠父包的 default_package 关联，漏掉②就会把
  //      sqflite_android/sqflite_darwin 当成"缺 ohos"来误报。
  const foreignDefaultPackages = new Set();
  for (const p of packages) {
    for (const [plat, cfg] of Object.entries(p?.pluginPlatforms ?? {})) {
      if (plat === 'ohos') continue;
      const dp = cfg?.default_package;
      if (dp) foreignDefaultPackages.add(dp);
    }
  }
  const isForeignImpl = (p) => Boolean(p && (
    (p.pluginImplements && !hasOhosCoverage(p))
    || foreignDefaultPackages.has(p.name)
  ));

  const seen = new Set([pkg?.name]);
  const queue = [pkg?.name];
  while (queue.length > 0) {
    const name = queue.shift();
    for (const dep of edges.get(name) ?? []) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      if (DESKTOP_FFI_PACKAGES.has(dep)) desktopFfi.push(dep);
      const d = byName.get(dep);
      // 撞上非鸿蒙平台实现包：它和它独占的子依赖都不参与鸿蒙构建，跳过不报警
      if (d && isForeignImpl(d)) continue;
      queue.push(dep);
      if (!d || !isPluginHub(d)) continue;
      if (!hasOhosCoverage(d) && !coveredByChild.has(dep)) missingNative.push(dep);
    }
  }
  return {
    missingNative: [...new Set(missingNative)].sort(),
    desktopFfi: [...new Set(desktopFfi)].sort(),
  };
}

/**
 * 自带**预编译 FFI core** 的纯 Dart 包（P-155）。
 *
 * ★ 为什么单列一类（真机 lab32）：`isar 3.1.0+1` 没有 pluginPlatforms、没有原生目录、
 *   没有 MethodChannel —— 三处并查全部为"无"，T1 判型会输出「不需鸿蒙化」；但真机
 *   `Isar.initializeIsarCore(download: true)` 第一句就抛
 *   `IsarError: Unsupported processor architecture "ohos_arm64"`：core 是随包分发的
 *   **预编译 .so**（linux/macos/windows/android/ios 五个变体），没有源码构建路径，
 *   连 download:true 也救不了。这类包的适配成本不是"补个平台分支"，而是要自编 core
 *   或换存储库，必须在判型阶段就摘掉「免适配」的帽子。
 *
 * 真机 lab33 追加：`objectbox 4.3.1` 同类 —— `Store(...)` 抛
 *   `Unsupported operation: Could not load ObjectBox dynamic database library. Platform: ohos`，
 *   包内先做平台预检再 dlopen，ohos 不在白名单。两者同属"预编译 FFI core 缺 ohos"。
 *
 * 准入：只收**真机实测过**的包名。未实测的候选留在 pitfall-catalog「待验证清单」里，
 *   不得进这个集合。
 */
export const PREBUILT_FFI_CORE_PACKAGES = new Set(['isar', 'objectbox']);

/**
 * 沿依赖边找"自带预编译 FFI core"的包；存在 `pluginImplements=<pkg>` 且带 ohos 的实现包时不报
 * （将来若出现 isar_ohos 之类适配包，不该继续报警）。
 *
 * @returns {string[]} 命中的包名（排序去重）
 */
export function detectPrebuiltFfiCore(pkg, { packages = [], edges = new Map() } = {}) {
  const covered = new Set(
    packages.filter((p) => p?.pluginImplements && hasOhosCoverage(p)).map((p) => p.pluginImplements),
  );
  const hits = [];
  const seen = new Set([pkg?.name]);
  const queue = [pkg?.name];
  if (pkg?.name && PREBUILT_FFI_CORE_PACKAGES.has(pkg.name)) hits.push(pkg.name);
  while (queue.length > 0) {
    const name = queue.shift();
    for (const dep of edges.get(name) ?? []) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      if (PREBUILT_FFI_CORE_PACKAGES.has(dep)) hits.push(dep);
      queue.push(dep);
    }
  }
  return [...new Set(hits)].filter((n) => !covered.has(n)).sort();
}

/**
 * `platforms.ohos` 只回答“注册路径是否存在”，不回答“这个包是否真的适配完成”。
 *
 * T0 快捷出口必须继续跑与 T1 相同的三类审计：
 *   ① 包内裸平台分支（尤其无 default 的 switch 会直接编译失败）；
 *   ② 传递依赖里的原生插件是否缺 ohos 实现；
 *   ③ 包或其依赖是否自带无 ohos_arm64 变体的预编译 FFI core。
 *
 * 结论分流：
 *   · 干净                          → T0，允许唯一动作 `none`
 *   · 平台分支 / 传递依赖风险        → T1，给出修复动作
 *   · 桌面 FFI / 预编译 core 风险    → T2，给出替换或交叉编译动作
 */
export function auditOwnOhosShortcut({
  pkg,
  graph = {},
  packageEdges = new Map(),
  branches = [],
  ownOhos = null,
} = {}) {
  const risky = selectRiskyPlatformBranches(branches);
  const trans = auditPureDartTransitiveDeps(pkg, {
    packages: graph.packages ?? [],
    edges: packageEdges,
  });
  const ffiCore = detectPrebuiltFfiCore(pkg, {
    packages: graph.packages ?? [],
    edges: packageEdges,
  });
  const ffiRisks = [...new Set([...trans.desktopFfi, ...ffiCore])].sort();
  const chain = [];

  if (risky.length) {
    chain.push({
      step: 'PRE0.6→BRANCH',
      question: '声明 ohos 后，包内平台分支是否完整？',
      answer: `发现 ${risky.length} 处风险分支`,
      reasons: risky.map((b) => `${b.file}:${b.line} ${b.kind}`),
    });
  }
  if (trans.missingNative.length) {
    chain.push({
      step: 'PRE0.6→DEP',
      question: '声明 ohos 后，传递依赖是否都有 ohos 实现？',
      answer: `缺：${trans.missingNative.join(', ')}`,
      reasons: trans.missingNative.map((n) => `${n}：pluginPlatforms 无 ohos，且图中无对应 ohos 实现包`),
    });
  }
  if (trans.desktopFfi.length) {
    chain.push({
      step: 'PRE0.6→FFI',
      question: '传递依赖里有没有桌面 FFI？',
      answer: `有：${trans.desktopFfi.join(', ')}`,
      reasons: ['桌面动态库依赖 glibc 加载器，OHOS 不兼容'],
    });
  }
  if (ffiCore.length) {
    chain.push({
      step: 'PRE0.6→CORE',
      question: '包或其传递依赖有没有预编译 FFI core？',
      answer: `有：${ffiCore.join(', ')}`,
      reasons: ffiCore.map((n) => `${n}：预编译 core 无 ohos_arm64 变体`),
    });
  }

  const branchActions = [];
  if (risky.length) {
    branchActions.push({
      op: 'add-ohos-branch',
      target: `fork ${pkg.name}：为平台分支补 ohos 路径`,
      sites: risky.map((b) => ({ file: b.file, line: b.line, kind: b.kind })),
      note: '仅声明 platforms.ohos 不会修复包内 switch/Platform.isXxx；缺分支仍会在 OHOS SDK 下编译失败或落到错误逻辑',
    });
  }
  if (trans.missingNative.length) {
    branchActions.push({
      op: 'add-transitive-ohos-impl',
      target: `为传递依赖 ${trans.missingNative.join(', ')} 补 ohos 实现`,
      note: '主包声明 ohos 不代表其传递原生插件自动具备鸿蒙实现，缺实现会在运行时 MissingPluginException 或挂起',
    });
  }

  if (ffiRisks.length) {
    const ffiActions = [];
    if (trans.desktopFfi.length) {
      ffiActions.push({
        op: 'replace-desktop-ffi',
        target: `移除 ${trans.desktopFfi.join('/')}，改用 OHOS 原生实现`,
        note: '桌面 FFI 动态库不能直接加载到 OHOS',
      });
    }
    if (ffiCore.length) {
      ffiActions.push({
        op: 'replace-prebuilt-ffi-core',
        target: `交叉编译或替换 ${ffiCore.join(', ')} 的 core`,
        note: '预编译 core 没有 ohos_arm64 变体，必须自编或换库',
      });
    }
    return {
      type: 'T2',
      typeLabel: '主包已声明 ohos · FFI core 仍需处理',
      decidedBy: 'main-package-ohos-with-ffi-risk',
      chain,
      actions: [...ffiActions, ...branchActions],
      gap: {
        kind: 'ohos-declared-but-ffi-risk',
        note: `主包虽有 platforms.ohos，但 FFI 依赖仍不兼容：${ffiRisks.join(', ')}`,
      },
      summary: `T2 主包已声明 ohos，但 ${ffiRisks.join(', ')} 的 FFI core 需替换或交叉编译`,
    };
  }

  if (risky.length || trans.missingNative.length) {
    const reasons = [];
    if (risky.length) reasons.push(`${risky.length} 处平台分支风险`);
    if (trans.missingNative.length) reasons.push(`传递依赖 ${trans.missingNative.join(', ')} 缺 ohos 实现`);
    return {
      type: 'T1',
      typeLabel: '主包已声明 ohos · 仍需修分支或传递依赖',
      decidedBy: 'main-package-ohos-with-platform-risk',
      chain,
      actions: branchActions,
      gap: {
        kind: 'ohos-declared-but-platform-risk',
        note: reasons.join('；'),
      },
      summary: `T1 主包已声明 ohos，但${reasons.join('；')}，不能判零改动`,
    };
  }

  return {
    type: 'T0',
    typeLabel: '整合式联合插件（主包已声明 ohos，审计通过）',
    decidedBy: 'main-package-declares-ohos',
    chain: [{
      step: 'PRE0.6→AUDIT',
      question: '注册路径存在后，平台分支与传递依赖是否干净？',
      answer: '是',
      reasons: [
        `platforms.ohos=${JSON.stringify(ownOhos)}`,
        '未发现包内风险平台分支、缺 ohos 实现的传递插件、桌面 FFI 或预编译 FFI core',
      ],
    }],
    actions: [{ op: 'none', note: '零改动：主包 platforms.ohos 已声明，且平台分支与传递依赖审计通过' }],
    gap: null,
    summary: `T0 整合式：${pkg.name} 主包已声明 ohos 实现，审计未发现额外风险`,
  };
}

/**
 * 把"未判定但在鸿蒙侧不可达"的条目改判为 T-UNREACH。
 *
 * 为什么是改判而不是"从列表里删掉"：删掉就没人能解释"这个包为什么没有结论"；
 * 改判保留原判定（superseded 字段）+ 引用链（blockedPath），
 * 让验收方能复核这是"不触达"而不是"没查完"。
 */
export function reclassifyUnreachable({ results = [], reach } = {}) {
  if (!reach?.hasDirectInfo) return { results, reclassified: [] };
  const reclassified = [];
  const out = results.map((r) => {
    const reachable = reach.reachable.has(r.package);
    // 三类不改判，只补可达性标记：
    //   T-PLAT 平台实现包 / T-NA 应用自身与 SDK 内置 —— 已经是"不参与鸿蒙化"的结论，
    //          再改判一次只会把"原因"和"结果"搅在一起；
    //   T1 纯 Dart —— 结论与动作（no-op）跟"不触达"完全一致，改判只是制造报表噪声
    //          （实测 dev/test 依赖链一次就带来 11 条 T1→T-UNREACH 的无意义涨落）。
    if (reachable || ['T-PLAT', 'T-NA', 'T1'].includes(r.type)) {
      return { ...r, ohosReachable: reachable };
    }

    const blockedPath = reach.blockedPaths.get(r.package) ?? null;
    reclassified.push(r.package);
    return {
      ...r,
      type: 'T-UNREACH',
      typeLabel: '不适用（鸿蒙构建不触达）',
      confidence: r.confidence === 'none' ? 'medium' : r.confidence,
      decidedBy: 'unreachable-for-ohos',
      chain: [
        ...(r.chain ?? []),
        {
          step: 'PRE0.6',
          question: '这个包会不会进入鸿蒙构建？',
          answer: '不会',
          reasons: [
            blockedPath
              ? `引用链 ${blockedPath.join(' → ')} 上存在非鸿蒙平台实现包；鸿蒙构建不注册它，也就不会把它拉进来`
              : '它不在"从应用直接依赖出发、跳过非鸿蒙平台实现包"能走到的集合里',
            '不可达 ≠ 待定，也不是 T3："鸿蒙没有这个能力"的前提是鸿蒙构建里有它',
            `原判定 ${r.type}（${r.decidedBy}）连同 gap/blockers 保留在 superseded 里，便于复核没有偷换概念`,
          ],
        },
      ],
      actions: [{ op: 'no-op', note: '不做鸿蒙化：鸿蒙构建图里没有它，阶段 3 不排期' }],
      superseded: {
        type: r.type,
        decidedBy: r.decidedBy,
        gap: r.gap ?? null,
        blockers: r.blockers ?? [],
        summary: r.summary ?? null,
      },
      gap: null,
      blockers: [],
      unresolved: false,
      ohosReachable: false,
      blockedPath,
      summary: `T-UNREACH 鸿蒙构建不触达${blockedPath ? `（${blockedPath.join(' → ')}）` : ''}`,
    };
  });
  return { results: out, reclassified };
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

  // 依赖边先算出来：T1 传递依赖审计（P-153/P-154）与后面的鸿蒙可达性都要用。
  const { edges, missing: edgesMissing } = await collectPackageEdges(graph.packages ?? []);

  // 对每个包执行判定链。单包异常只降级该包，不许让整轮判型 0 产出。
  const rawResults = [];
  const runtimeErrors = [];
  for (const pkg of graph.packages ?? []) {
    if (pkg.name === 'flutter' || pkg.name === 'flutter_test') continue;
    try {
      rawResults.push(await triagePackage(pkg, { graph, opts, packageEdges: edges }));
    } catch (err) {
      const degraded = degradePackageFailure(pkg, err);
      rawResults.push(degraded);
      runtimeErrors.push({ package: degraded.package, ...degraded.runtimeError });
    }
  }

  // ── 鸿蒙可达性修正 ──
  // 先按整张依赖图判型，再把"只经由非鸿蒙平台实现包引入"的未判定条目改判
  // T-UNREACH —— 否则 Gate 2 会为一个永远进不了鸿蒙构建的包关闸（P-81）。
  // `edges` / `edgesMissing` 已在判定循环之前算好，这里直接复用。
  const reach = computeOhosReachable({
    packages: graph.packages ?? [],
    edges,
    results: rawResults,
    edgesComplete: edgesMissing.length === 0,
  });
  const { results, reclassified } = reclassifyUnreachable({ results: rawResults, reach });

  // ── Gate 2 判定 ──
  // 零"未判定"：T2? / T? 视为未判定，会拦住闸门
  // T-NA（应用自身 / SDK 内置）**不计入**未判定 —— 它们不是"没判完"，而是"不适用"
  const unresolved = results.filter((r) => r.unresolved);
  const byType = { T0: 0, T1: 0, T2: 0, T3: 0, 'T-NA': 0, 'T-PLAT': 0, 'T-UNREACH': 0 };
  for (const r of results) {
    if (byType[r.type] != null) byType[r.type] += 1;
  }
  // ★ P-201：把工程自己的 environment 与当前运行时交给依赖闸门 —— 只有这两样都在，
  //   "该换运行时还是该换库"才有依据；缺任何一样就退回旧结论，不许猜。
  const runtimeDoc = await readJson(path.join(import.meta.dirname, '..', 'references', 'runtimes.json'));
  // graph 里的 flutter 版本可能因为 doctor 闸门未开而是 null（实测 l3_localsend 的存档就是），
  // 这时从 Flutter 安装目录已落盘的 bin/cache/flutter.version.json 兜底 —— 仍是只读。
  let currentDart = graph.flutter?.dartSdkVersion ?? null;
  let currentFw = graph.flutter?.frameworkVersion ?? null;
  let versionSource = currentDart ? 'project-graph' : null;
  if (!currentDart) {
    let binPath = graph.flutter?.path ?? null;
    if (!binPath) {
      const rf = await resolveFlutter({ cwd: graph.project?.dir ?? process.cwd() });
      binPath = rf?.path ?? null;
      if (rf?.path) versionSource = 'resolveFlutter';
    }
    const cacheVer = await readFlutterCacheVersion(binPath);
    currentFw = currentFw ?? cacheVer?.frameworkVersion ?? null;
    currentDart = currentDart ?? cacheVer?.dartVersion ?? null;
    versionSource = versionSource ?? cacheVer?.source ?? null;
  }
  const runtimeCtx = {
    env: graph.project?.environment ?? {},
    current: {
      frameworkVersion: currentFw,
      dartVersion: currentDart,
      versionSource,
    },
    runtimes: runtimeDoc?.value?.runtimes ?? [],
  };
  const gate2 = applyDependencyGate(computeGate2({ results, byType, unresolved }), graph.depsResolved, runtimeCtx);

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
    // 可达性证据：哪些包被判"鸿蒙构建不触达"，以及挡住它们的引用链
    reachability: {
      hasDirectInfo: reach.hasDirectInfo,
      edgesComplete: edgesMissing.length === 0,
      edgesMissing,
      reachable: reach.reachable.size,
      reclassified,
      blocked: [...reach.blockedPaths.entries()].map(([pkg, chain]) => ({ package: pkg, chain })),
    },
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
      dependencyResolution: gate2.dependencyResolution ?? null,
    },
    packages: results,
  };

  await emit(payload, { outPath, exitCode: payload.gate.open ? 0 : 1 });
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('triage_plugins', mainFn);
