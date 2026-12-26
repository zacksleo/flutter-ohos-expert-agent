#!/usr/bin/env node
/**
 * 阶段 4a：构建（S1–S8）
 *
 * 职责边界（★ 这个边界是从真实失败里划出来的）：
 *   本脚本**只负责"把命令跑对"**——按正确顺序、带正确参数、在正确目录、给出可读证据。
 *   它**不负责"猜怎么修"**。修错属于 parse_errors.mjs + 指纹库 + build-fixer 子智能体。
 *   混在一起会出现最坏的结果：构建器"顺手"改了几处文件，构建过了，
 *   但没人知道改了什么、下次换个项目又在同一处栽倒。
 *
 * 为什么 S4 默认带 --no-tree-shake-icons：
 *   字体 tree-shaking 在鸿蒙 target 上会报
 *   "tree-shake-icons is not supported for target ..." 或静默产出空字体导致图标全白。
 *   这不是用户项目的错，是构建参数的默认值不适合。第一版不带这个参数，
 *   结果是每个项目都要人工加一次，违反 Gate 4「人工修复数为 0」。
 *
 * 为什么每步都要单独留证据：
 *   Gate 4 要求"三个数字可被第三方重跑复现"。如果只留最后一行的 "BUILD SUCCESSFUL"，
 *   第三方无法知道用的是哪个 flutter、哪个 SDK、哪份 pubspec.lock。
 *   所以每步都记 command + exit + 关键输出，且记 flutter --version 全文。
 */

import path from 'node:path';
import { blankComments, skipNonCode } from './scan_project.mjs';
import { matchingDelimiter } from './build_api_index.mjs';
import os from 'node:os';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  isCliEntry,
  ARTIFACTS,
  ProbeReport,
  emit,
  ensureDir,
  evidenceFromRun,
  exists,
  isDir,
  isFile,
  judgeLockProbeOutput,
  parseArgs,
  probeFileLock,
  readJson,
  readText,
  resolveFlutter,
  resolveSdkRoot,
  resolveTool,
  resolveOhosPlatformDir,
  run,
  walk,
  writeJson,
  findMissingGeneratedParts,
  decideCodegen,
  parsePackageConfigMap,
  linuxCliPathEnv,
} from './shared/utils.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 构建超时：首次构建要下 har、跑 hvigor、编译 ArkTS，5 分钟不够。 */
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * S1 在线 `flutter pub get` 的墙钟上限。
 *
 * 为什么单独设而不是共用 BUILD_TIMEOUT_MS（deer 实测）：
 *   镜像源（pub.flutter-io.cn）抖动时，`pub get` 会在联网校验阶段**静默挂起**，
 *   既不输出也不退出，一路耗掉 15 分钟全量构建预算，最后才被判超时。
 *   依赖已经全部在本地缓存（package_config.json 存在）时，在线阶段等 4 分钟
 *   足够区分"慢"和"挂"；超时后回退 `--offline` 几秒就能完成解析。
 */
const PUB_GET_TIMEOUT_MS = 4 * 60 * 1000;
/** S1 回退 `--offline` 的上限：纯本地解析，正常几秒，给足 3 分钟防大工程。 */
const PUB_GET_OFFLINE_TIMEOUT_MS = 3 * 60 * 1000;

/** S1b codegen 上限：build_runner 在大工程上要扫全量源码，给足 15 分钟。 */
const CODEGEN_TIMEOUT_MS = 15 * 60 * 1000;

/** ★ P-234：S1 撤注入后重解的上限。一次求解冲突通常只点名 1–2 个注入包，
 *  设上限是为了防止"撤了又冲突、冲突又撤"把构建预算烧光。 */
const MAX_ADAPTER_DROPS = 3;

/**
 * 构建步骤定义。
 *
 * `stage` 有两层含义，容易混：
 *   - 'flutter'：在**项目根**跑 flutter 命令（pub get / build hap）
 *   - 'ohos'   ：在**ohos/ 目录**跑 hvigor 命令
 * 目录错了的表现是 "No pubspec.yaml found" 或 "hvigorfile.ts not found"，
 * 这类错看起来像项目坏了，其实只是 cwd 不对，所以必须显式建模。
 */
/**
 * flutter build hap 的参数装配（纯函数，便于断言）。
 *
 * ★ P-238 实测 l3_smoothapp：Flutter 工程的默认 `lib/main.dart` 可能只是
 *   "入口选择器"，真入口在 `lib/entrypoints/...`。smooth_app 的 main.dart 在非
 *   Android 上直接 `exit(2)`，日志只有一句
 *   "The app must not be started using the main.dart file"。
 *   这种情况下 hap 能装、能 start，但进程 0.5s 内就退出 —— 设备侧表现为
 *   "启动即崩溃"，根因却在构建入口。必须允许把 `-t <target>` 透传给
 *   `flutter build hap`，否则这类工程永远过不了 V5。
 */
/**
 * macOS 上 signingConfigs 为空时，flutter 会打开浏览器等待 AGC 登录。
 * 这个提示出现后进程不再输出、也不会退出；必须立刻杀进程组，否则要白等
 * BUILD_TIMEOUT_MS（15 分钟）才拿到一个假的「超时」结论。
 */
const AGC_LOGIN_RE = /Auto-signing: AGC login required|Opening browser for AGC login/i;

/**
 * `--target-platform` 白名单。这个值最终经 Windows 上 flutter.bat 的 ComSpec
 * 命令行串传递，必须收敛到工具链真实支持的枚举（CWE-78）。
 * null / '' 表示不指定、用项目默认值。
 */
export const TARGET_PLATFORMS = Object.freeze(['ohos-arm64', 'ohos-x64']);

export function normalizeTargetPlatform(raw) {
  if (raw == null || raw === '') return null;
  const value = String(raw);
  if (!TARGET_PLATFORMS.includes(value)) {
    throw new Error(`--target-platform 只接受 ${TARGET_PLATFORMS.join(' / ')}，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function hapBuildArgs({ mode = 'release', targetPlatform = null, dartEntrypoint = null, noCodesign = false } = {}) {
  const args = ['build', 'hap'];
  if (mode === 'debug') args.push('--debug');
  else if (mode === 'profile') args.push('--profile');
  else args.push('--release');
  // ★ 见文件头注释：不加这条会出现"图标全白"或直接报不支持
  args.push('--no-tree-shake-icons');
  // 只在显式给了 target-platform 时才传，否则用项目默认
  if (targetPlatform) args.push('--target-platform', String(targetPlatform));
  // 显式入口：参数值必须原样透传（绝对/相对路径都由 flutter 自己解析）
  if (dartEntrypoint) args.push('-t', String(dartEntrypoint));
  // 仅编译验证：macOS 无签名材料时用 --no-codesign 避免触发 AGC 浏览器登录。
  // 产物是 unsigned，不能进设备验证，必须在报告里如实标出 signedOk=false。
  if (noCodesign) args.push('--no-codesign');
  return args;
}

const STEPS = [
  {
    id: 'S1',
    name: 'flutter pub get',
    stage: 'flutter',
    cwd: (p) => p.project,
    build: (ctx) => ({ args: ['pub', 'get'] }),
    critical: true,
    skipIf: null,
  },
  {
    id: 'S1b',
    name: 'Dart codegen 补全（缺 part 文件时跑 build_runner）',
    stage: 'internal',
    critical: true,
  },
  {
    id: 'S2',
    name: 'har 归集确认（flutter.har / flutter_embedding.har 可解析）',
    stage: 'internal',
    critical: true,
  },
  {
    id: 'S2b',
    name: '依赖与 SDK 兼容性预检（har 版本冲突 / 插件 har 存在性）',
    stage: 'internal',
    critical: true,
  },
  {
    id: 'S3',
    name: 'ohpm install',
    stage: 'ohos',
    cwd: (p) => p.ohos,
    build: (ctx) => ({ args: ['install', '--all'] }),
    // ohpm 首次会从远端拉 @ohos/flutter_ohos，网络不通是环境问题不是项目问题，
    // 所以 critical=false，但要 warn —— 它几乎必然导致 S4 失败。
    critical: false,
    skipIf: (ctx) => (ctx.tools.ohpm ? null : '找不到 ohpm 可执行文件'),
  },
  {
    id: 'S4',
    name: 'flutter build hap（含 --no-tree-shake-icons）',
    stage: 'flutter',
    cwd: (p) => p.project,
    build: (ctx) => ({ args: hapBuildArgs(ctx), abortOn: AGC_LOGIN_RE }),
    critical: true,
    skipIf: null,
  },
  {
    id: 'S5',
    name: 'hap 产物存在性',
    stage: 'internal',
    critical: true,
  },
  {
    id: 'S6',
    name: '产物可解析（未签名的 hap 也是合法 zip）',
    stage: 'internal',
    critical: false,
  },
  {
    id: 'S7',
    name: '构建产物清单落盘（供 parse_errors / verify_device 复用）',
    stage: 'internal',
    critical: false,
  },
];

/**
 * 在 ohos/ 下找 hap 产物。
 *
 * 真实布局有三种（版本与构建方式不同）：
 *   ohos/entry/build/default/outputs/default/entry-default-signed.hap
 *   ohos/entry/build/default/outputs/default/entry-default-unsigned.hap
 *   ohos/build/default/outputs/default/*.hap
 * 所以不能用固定路径，只能按目录扫。
 */
/**
 * 找 .hap 产物。
 *
 * ★ 必须搜**多个根**，不能只搜 ohos/：
 *   `flutter build hap` 的实际产物落在 `<工程根>/build/ohos/hap/entry-default-signed.hap`，
 *   而不是 `ohos/` 里（hvigor 自己的 outputs 才在 ohos/entry/build 下）。
 *   第一版只 walk(ohosDir)，于是在构建**成功**的工程上报
 *   "ohos/ 下没有任何 .hap 产物"，把人引向"是不是 hvigor 输出路径变了"的死胡同。
 *   rel 统一相对 relBase 计算，报告里给的是人能直接 cd 过去的路径。
 */
/**
 * 纯判定：S2 的 har 归集状态。
 * 首次构建（har/模块都没有）= skip，已有 har 不可解析 = fail，正常 = pass。
 * 抽成纯函数是为了让"干净 clone 不该红"这条判据有负向单测（B40）。
 */
export function judgeHarPresence({ found = [], moduleHits = [] } = {}) {
  if (found.length === 0 && moduleHits.length === 0) {
    return { status: 'skip', reason: 'first-build', bad: [] };
  }
  const bad = found.filter((f) => !f.ok);
  if (bad.length > 0) return { status: 'fail', reason: 'unreadable', bad };
  return { status: 'pass', reason: 'present', bad: [] };
}

async function findHapArtifacts(dirs, relBase) {
  const { walk, HAP_WALK_SKIP } = await import('./shared/utils.mjs');
  const seen = new Set();
  const out = [];
  for (const dir of [].concat(dirs)) {
    if (!(await isDir(dir))) continue;
    const all = await walk(dir, { maxDepth: 8, skip: HAP_WALK_SKIP });
    for (const f of all) {
      if (!f.endsWith('.hap') || seen.has(f)) continue;
      seen.add(f);
      out.push({
        path: f,
        rel: path.relative(relBase ?? dir, f),
        bytes: 0, // 下面补
        signed: /-signed\.hap$/.test(f),
      });
    }
  }
  return out.sort((a, b) => (a.signed === b.signed ? 0 : a.signed ? -1 : 1));
}

/** 读文件大小，失败返回 0（不因为拿不到 size 就把整步判失败）。 */
async function sizeOf(p) {
  try {
    const { stat } = await import('node:fs/promises');
    const st = await stat(p);
    return st.size;
  } catch {
    return 0;
  }
}

/**
 * 校验 har 是否可被解包。
 *
 * ★ 为什么不能只看文件在不在：
 *   har 是 gzip tar（不是 zip）。`unzip` 对它会静默产出空目录且**不报失败**，
 *   于是"har 在、但里面是空的"这种状态会一路传到编译期，报一个毫不相关的错。
 *   这里用 tar -tzf 真的列一遍内容，能列出 entry 才算数。
 */
/**
 * 列目录项名字；目录不存在时抛错（调用方用 try/catch 当"这层没有"处理）。
 * 单独写一个而不是用 readdir(..., {withFileTypes})，是因为这里只关心名字，
 * 且 ohpm 的 .ohpm 目录里全是 `@ohos+包名@base64hash` 这种怪名字。
 */
async function readdirNames(dir) {
  const { readdir } = await import('node:fs/promises');
  return readdir(dir);
}

async function checkHarReadable(harPath) {
  if (!(await isFile(harPath))) {
    return { ok: false, detail: `文件不存在：${harPath}`, entries: 0 };
  }
  const r = await run('tar', ['-tzf', harPath], { timeoutMs: 20_000 });
  if (!r.ok) {
    return {
      ok: false,
      detail: `tar -tzf 失败（exit=${r.code}）—— 可能不是合法的 gzip tar，或文件损坏`,
      entries: 0,
      evidence: evidenceFromRun(r, { maxLines: 6 }),
    };
  }
  const entries = r.stdout.split('\n').filter((l) => l.trim()).length;
  return {
    ok: entries > 0,
    detail: `tar 可列出 ${entries} 个条目`,
    entries,
  };
}

// ── S2b 预检（来自第二轮对照实测：这些冲突本可以在 S4 之前就拦下） ──
//
// 实测缺陷 1（SDK 版本冲突）：nutpi 3.47.9 嵌入层 har 的 oh-package 声明
//   compatibleSdkVersion: 24，工程 build-profile 写 5.0.5(17)，hvigor 报 00306004。
//   第一轮能过纯属侥幸——当时用的旧 SDK 嵌入层只要求 12。SDK 一升级就是隐雷，
//   等构建失败再排，错误信息里还混着 "Modify the compatibleSdkVersion ... of the
//   dependency" 这种指向错误修法的提示。
// 实测缺陷 2（har 缺失静默回落 registry）：插件 oh-package 声明 file:./har/flutter.har
//   而文件不存在时，ohpm 不报错，改从 registry 拉一个版本装上——构建结果取决于
//   registry 上那个版本声明了什么 SDK。缺失必须在安装前报出来。

/**
 * 从工程 build-profile 的 compatibleSdkVersion 提取 API 数字。
 * 两种实测形态："5.0.5(17)" → 17（括号里的 API 版本）；
 * "26.0.0" → 26（新版本格式没有括号，取主版本段）。
 * 取不到数字返回 null（由调用方决定如何处置，这里不猜）。
 */
export function extractApiNumber(sdkVersionText) {
  const s = String(sdkVersionText ?? '');
  const paren = s.match(/\((\d+)\)/);
  if (paren) return Number(paren[1]);
  const head = s.match(/^\s*(\d+)\./);
  return head ? Number(head[1]) : null;
}

/**
 * 从 DevEco 自带工具（ohpm/hvigor）路径反推配套 SDK 根（实跑 l1_ollama 撞出）。
 * 工具布局：<studio>/Contents/tools/ohpm/bin/ohpm；SDK 布局：<studio>/Contents/sdk。
 * 当前 DevEco 的 hvigor 只认与它配套的这个 SDK（实测 ark-cli 的同结构 SDK 报 00303312），
 * 所以构建用 SDK home 必须优先取工具同源的那个。
 *
 * @returns {string|null} 路径里没有 Contents 段时返回 null（不猜）
 */
export function deriveStudioSdkHome(toolPath) {
  const s = String(toolPath ?? '');
  const m = s.match(/^(.*[/\\]Contents)[/\\]/);
  return m ? path.join(m[1], 'sdk') : null;
}

/**
 * 从 har 的 tar 内容（已 gunzip 的文本）里抠 oh-package 的 compatibleSdkVersion。
 * har 是 gzip tar，目标文件 package/oh-package.json5 的内容以明文嵌在 tar 流里，
 * 只抠数字不需要解析 tar 头。
 */
export function extractHarSdkApi(tarText) {
  const m = String(tarText ?? '').match(/"compatibleSdkVersion"\s*:\s*"?(\d+)"?/);
  return m ? Number(m[1]) : null;
}

/**
 * 判定兼容性。返回 { ok, detail }。
 * projectApi 为 null（解析不出）时不判失败——没有证据不下结论，交由构建本身验证。
 */
export function judgeSdkCompatibility(projectApi, harApi, { harLabel = 'embedding har' } = {}) {
  if (projectApi == null || harApi == null) {
    return { ok: true, detail: `无法比对（工程=${projectApi} har=${harApi}），交由构建验证` };
  }
  if (harApi > projectApi) {
    return {
      ok: false,
      detail: `${harLabel} 要求 API ${harApi}，工程 compatibleSdkVersion 折算为 API ${projectApi} `
        + '—— 构建必报 00306004。修法：提高工程 compatibleSdkVersion 到 >= ' + harApi
        + '（需确认目标设备/模拟器系统版本支持），不要去改依赖的 har',
    };
  }
  return { ok: true, detail: `工程 API ${projectApi} >= ${harLabel} 要求的 ${harApi}` };
}

/**
 * ★ P-199：注入 `*_ohos` 适配包后版本求解失败时，必须**点名是注入引入的冲突**。
 *   patch_ohos 按规则表注入的适配包通常比主包落后一两个大版本，
 *   于是 platform_interface / win32 这类传递依赖出现"两头都要、区间不相交"。
 *   实测 l3_smoothapp：`file_picker_ohos 1.0.1`(win32 ^4.1.3) 与应用自身
 *   `package_info_plus 10.2.2`(win32 ^6.0.1) 冲突；把 win32 降到 4.1.3 后
 *   又出现 `connectivity_plus_ohos 0.0.3`(interface ^1.2.4) 与 `connectivity_plus 7.3.2`(^2.1.0) 冲突。
 *   判定只做归因，不替人改版本 —— 选哪一侧由人决定。
 */
export function attributeSolverConflict({ solverText = '', injected = [] } = {}) {
  const text = String(solverText);
  const esc = (n) => String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hit = injected.filter((n) => new RegExp(`\\b${esc(n)}\\b`).test(text));
  // pub 的求解失败是一段链式说明：「Because A … and B …, A is incompatible with B.」
  // 「So, because C …, version solving failed.」—— 这段原文才是可复核的证据，原样贴出。
  const pairLine = text.split('\n').map((l) => l.trim())
    .filter((l) => /^(Because |So, because )/.test(l) || /version solving failed/i.test(l))
    .slice(0, 3).join(' ');
  return {
    injectedHit: hit,
    attributed: hit.length > 0,
    pairLine,
    detail: hit.length > 0
      ? `求解冲突命中阶段 2′ 注入的适配包（${hit.join('、')}）—— 适配包与主包/传递依赖版本区间不相交。`
        + '两条路二选一：① 把主包固定到与适配包同代的版本；② 换用与当前主包兼容的适配包版本。'
        + '若冲突的是平台无关的传递依赖（如 win32），也可用 dependency_overrides 固定一侧，'
        + '但须确认该实现不会被编进 ohos 目标'
      : '',
  };
}

/**
 * ★ P-234：冲突点名的是"我们自己注入的"适配包时，先撤掉**那一行注入**再重解。
 *
 * 与 P-199 的分界线：P-199 禁止"替人在两侧之间选版本"（那会改写上游语义）。
 * 撤掉一行由阶段 2′ 自己加进去的 `*_ohos` 依赖不是选边 —— 撤掉之后工程回到上游原状，
 * 上游 pubspec 一个字节没动，`upstreamHasOhos` 的前置条件（G3）仍然成立。
 *
 * 实测 l3_proxypin（2026-11-26，HarmonyOS 7 / API 26，flutter 3.50.0+ohos-1.3.2）：
 *   proxypin 依赖 `flutter_js ^0.8.7`（要求 http ^1.0.0），而 pub 上每个
 *   `flutter_js_ohos` 都要求 http ^0.13.4 —— 两个区间不相交，任何版本组合都无解。
 *   不撤注入只剩两条错路：降级上游主包（违反基准集「不许为评测改上游依赖」），
 *   或让 S1 永远红、把一个依赖版本问题记成"工具编译不了这个工程"。
 *
 * 返回 `{ drop, reason, solverPair }`；`drop=null` 表示不该由本算子处理。
 */
export function planAdapterDrop({ solverText = '', injected = [], dropped = [] } = {}) {
  const attr = attributeSolverConflict({ solverText, injected });
  if (!attr.attributed) {
    return { drop: null, reason: '冲突文本没有点名任何注入的适配包，不做猜测', solverPair: attr.pairLine };
  }
  const rest = attr.injectedHit.filter((n) => !dropped.includes(n));
  if (rest.length === 0) {
    return { drop: null, reason: `命中的注入包已全部撤过（${dropped.join('、')}），不再重试`, solverPair: attr.pairLine };
  }
  return {
    drop: rest[0],
    reason: `求解冲突点名注入包 ${rest[0]} —— 先撤掉该注入行再重解（工程回到上游原状）`,
    solverPair: attr.pairLine,
  };
}

/**
 * 从 pubspec 文本里删掉 `dependencies:` / `dependency_overrides:` 下的一个条目。
 *
 * 为什么不用 YAML 库：本仓库不引第三方依赖（AGENTS ②）。删条目只需要按缩进识别
 * "键行 + 其后更深缩进的块"，这两种写法都要覆盖：
 *   `  flutter_js_ohos: ^0.6.8`
 *   `  flutter_js_ohos:\n    git:\n      url: ...`
 * 返回被删的原始行与行号，供 provenance 留证。
 */
export function removeDependency(pubspecText, pkg) {
  const lines = String(pubspecText).split('\n');
  const kept = [];
  const removed = [];
  const SECTIONS = new Set(['dependencies', 'dependency_overrides']);
  let section = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const top = /^([A-Za-z_][\w-]*)\s*:/.exec(line);
    if (top) { section = top[1]; kept.push(line); continue; }
    const m = SECTIONS.has(section) ? /^(\s+)([A-Za-z0-9_]+)\s*:(.*)$/.exec(line) : null;
    if (m && m[2] === pkg) {
      const indent = m[1].length;
      removed.push({ section, line: i + 1, text: line });
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim()) { j += 1; continue; }
        const ind = next.match(/^\s*/)[0].length;
        if (ind <= indent) break;
        removed.push({ section, line: j + 1, text: next });
        j += 1;
      }
      i = j - 1;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), removed };
}

/**
 * ★ P-198：`flutter pub get` 的 exit 0 **不等于**依赖解出来了。
 *   实测 l3_smoothapp：注入 file_picker_ohos 1.0.1 后（要求 win32 ^4.1.3）与
 *   应用自身的 package_info_plus 10.2.2（要求 win32 ^6.0.1）冲突，
 *   `flutter pub get` 打印一行 "Resolving dependencies..." 后 exit 0，
 *   pubspec.lock 与 .dart_tool/package_config.json 的 mtime 都没变
 *   （package_config 里根本没有 file_picker_ohos）。S4 于是拿**旧的依赖图**编译，
 *   把"依赖没解出来"伪装成 material_ui 的编译错误。
 *
 *   健康路径的对照（同一台机器）：l1_ollama 的 pub get 会打印 "Got dependencies!"。
 *   所以判据是：exit 0 且（输出含 Got dependencies 或 lock/package_config mtime 前进）才算通过；
 *   两者都不满足 → 静默失败，必须由 S1 拦下并回查 `flutter pub deps` 的真实原因。
 */
export function judgePubGetOutcome({
  ok, output, lockBefore = null, lockAfter = null, cfgBefore = null, cfgAfter = null,
} = {}) {
  const text = String(output ?? '');
  const got = /Got dependencies/i.test(text);
  const lockBumped = typeof lockBefore === 'number' && typeof lockAfter === 'number' && lockAfter > lockBefore;
  const cfgBumped = typeof cfgBefore === 'number' && typeof cfgAfter === 'number' && cfgAfter > cfgBefore;
  const fresh = got || lockBumped || cfgBumped;
  // ★ 真实样本（l3_smoothapp）：求解失败时 flutter pub get **exit 0**，错误只写在输出里。
  //   所以判据不能只看退出码/mtime —— 必须先认显式失败标记，并把原文留给归因。
  const explicitFailure = /version solving failed/i.test(text) || /Because .+incompatible with/i.test(text);
  const solverText = text.split('\n').map((l) => l.trim())
    .filter((l) => /^(Because |So, because )/.test(l) || /version solving failed/i.test(l))
    .join('\n').slice(0, 1200);
  if (!ok) {
    return {
      ok: false, silent: false, fresh, explicitFailure, solverText,
      detail: 'pub get 非零退出，按原样交给 parse_errors',
    };
  }
  if (explicitFailure && !got) {
    return {
      ok: false, silent: true, fresh, explicitFailure: true, solverText,
      detail: 'flutter pub get 返回 exit 0，但输出里有依赖求解失败（P-198）—— pubspec.lock / '
        + '.dart_tool/package_config.json 未变动，S4 会拿旧依赖图编译，'
        + '真实原因（版本求解冲突）会被伪装成编译错误。',
    };
  }
  if (fresh) {
    return {
      ok: true, silent: false, fresh: true, explicitFailure: false, solverText: '',
      detail: got
        ? 'pub get 输出含 Got dependencies'
        : `pub get 未打印 Got dependencies，但 ${lockBumped ? 'pubspec.lock' : ''}`
          + `${lockBumped && cfgBumped ? ' 与 ' : ''}${cfgBumped ? 'package_config.json' : ''} 已更新`,
    };
  }
  return {
    ok: false, silent: true, fresh: false, explicitFailure: false, solverText: '',
    detail: 'flutter pub get 返回 exit 0，但既没有打印 "Got dependencies"，也没有更新 '
      + 'pubspec.lock / .dart_tool/package_config.json —— 依赖图实际未刷新（P-198）。'
      + '后续 S4 会用上一次的旧依赖图编译，真实原因（多半是版本求解冲突）会被伪装成编译错误。',
  };
}

/**
 * 判断 S1 在线 `flutter pub get` 失败后是否回退 `--offline`。
 *
 * 适用面（deer 实测两次）：
 *   - 在线阶段超时（`timedOut=true`），或输出里有连接类错误（SocketException /
 *     Failed host lookup / Connection closed|refused|reset|timed out / 502|503|504）；
 *   - 且 `.dart_tool/package_config.json` 已存在（本地缓存能支撑离线解析）。
 * 不适用面：
 *   - 版本求解冲突（`version solving failed` / `Because ... incompatible`）——
 *     离线重试只会原样复现，还多花一次时间，必须直接把求解原文交给 parse_errors；
 *   - 没有 package_config（冷缓存），离线必然失败，不许假装能修。
 *
 * 返回 `{ retry, reason }`，reason 会原样进 evidence，保证"为什么回退"可复核。
 */
export function decidePubGetFallback({ result, hasPackageConfig } = {}) {
  if (!result || result.ok) return { retry: false, reason: '在线 pub get 未失败' };
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (/version solving failed/i.test(text) || /Because .+incompatible with/i.test(text)) {
    return { retry: false, reason: '版本求解冲突，回退 --offline 无意义' };
  }
  if (!hasPackageConfig) {
    return { retry: false, reason: '没有 .dart_tool/package_config.json，本地缓存不足以离线解析' };
  }
  if (result.timedOut) return { retry: true, reason: '在线 pub get 超时（镜像源挂起）' };
  const net = text.match(/SocketException|Failed host lookup|Connection (?:closed|refused|reset|timed out)|TimeoutException|OS Error: Connection|(?:^|\D)(?:502|503|504)(?:\D|$)/i);
  if (net) return { retry: true, reason: `在线 pub get 网络失败（${net[0].trim()}）` };
  return { retry: false, reason: '非网络类失败，不猜' };
}

/**
 * 判断 `flutter build hap` 失败后是否值得**原样重跑一次**（P-218）。
 *
 * 实测（HarmonyOS PC 7.0.0.109 / API 26，l2_deer）：
 *   AGC 自动签名在 provision/add 偶发返回非 UTF-8 响应体，flutter_tools 解码抛
 *   `Auto-signing failed: FormatException: Missing extension byte (at offset 4)`；
 *   同一条命令立即重跑即成功并产出 signed hap（32.2MB，201.8s）。
 *   这是服务端瞬态 + 客户端解码不宽容，重跑是唯一不需要改工具链的确定性动作。
 *
 * 只在**且仅在**以下条件同时成立时重试：
 *   - 命中签名网络层瞬态信号（Auto-signing failed + Format/Socket/Handshake/Client/Http Exception）；
 *   - 输出里没有 ArkTS / hvigor / Dart 的真实编译错误（有真错时重跑只是浪费 3 分钟）。
 * 不适用：签名配置缺失（signingConfigs not configured）—— 重跑不会改变结果。
 */
export function decideHapSigningRetry({ result } = {}) {
  if (!result || result.ok) return { retry: false, reason: '构建未失败' };
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const transient = text.match(/Auto-signing failed:\s*(FormatException|SocketException|HandshakeException|ClientException|HttpException)/i);
  if (!transient) return { retry: false, reason: '不是签名网络层瞬态失败' };
  if (/ArkTS:ERROR|BUILD FAILED|Cannot find module '@ohos\//i.test(text)) {
    return { retry: false, reason: '输出里同时存在编译/打包错误，重跑不会改变结果' };
  }
  return { retry: true, reason: `AGC 自动签名瞬态失败（${transient[1]}）` };
}

/**
 * 插件 har 依赖存在性判定。输入 [{ plugin, spec, harExists }]，
 * 返回 { severity, detail } 清单。只有 file: 引用且指名 *.har 的才检查。
 *
 * ★ 为什么要区分 severity（l1_ollama 实跑推翻的旧判据）：
 *   旧版把"插件包内没有 har"一律判致命，理由是 ohpm 会回落 registry。
 *   实测 l1_ollama 的 4 个 T0 联邦插件（hosted 包，且被复制进 entry/oh_modules）
 *   包内都没有 har，而 `flutter build hap` 正常出 29.7MB hap；
 *   `ohos/oh_modules/.ohpm/` 里存在 `@ohos+flutter_ohos@<hash>=`，说明 ohpm 是从
 *   **工程根的 ohos/har/flutter.har** 本地装入的，没有回落 registry（锁文件里也没有
 *   任何 registry 版本的 flutter_ohos）。
 *   所以致命条件应改成：**全工程没有任何本地提供者**（根 har 缺失 + ohpm 未本地装入）。
 *   有根提供者时只是 note —— 插件自身不携带 har 是 Flutter ohos 工具的常态布局。
 */
export function judgePluginHarDeps(entries, { rootProvider = false, rootHarPresent = false } = {}) {
  return (entries ?? [])
    .filter((e) => /^file:.*\.har/i.test(e.spec ?? '') && e.harExists === false)
    .map((e) => {
      // ★ 三态（P-197）：首次构建前 ohpm 缓存**必然**不存在，不能把
      //   "还没装" 判成 "装不上"。根 har 已就位 → pending，交给 S3/S4 证实。
      //   只有根 har 也不在时，才是真正的 fatal（ohpm 会回落 registry）。
      // ★ 2026-11-30 干净 clone 实测：工程根 har 由 `flutter build hap` 在 S4 归集，
      //   首次构建前它**一定**不存在。旧逻辑把"根 har 还没生成"判成 fatal，
      //   于是干净工程在 S2b 就被拦下（vernet 实测 10 条 fatal），永远到不了 S4。
      //   根 har 缺失只能算 pending；真正装不上由 S3/S4 的退出码证实。
      const severity = rootProvider ? 'note' : 'pending';
      let detail;
      if (rootProvider) {
        detail = `${e.plugin} 的 oh-package 声明 ${e.spec} 但包内无 har —— 工程根 har/flutter.har `
          + '已提供 @ohos/flutter_ohos（ohpm 本地装入并 hoist），各插件共享同一份即可';
      } else if (rootHarPresent) {
        detail = `${e.plugin} 的 oh-package 声明 ${e.spec} 但包内无 har —— 工程根 har/flutter.har `
          + '已就位；ohpm install 在 S3 会把它装入并 hoist。S2b 发生在安装前，'
          + '无法据此判定失败，交由 S3/S4 证实（旧版在此误报致命，导致首次构建无法起跑）';
      } else {
        detail = `${e.plugin} 的 oh-package 声明 ${e.spec} 但包内无 har —— 干净 clone 首次构建时，`
          + '工程根 har 尚未由 flutter build 归集（S4 生成后再装）；S3 若先失败属时序问题，'
          + '不据此判死，交由 S4 证实';
      }
      return { plugin: e.plugin, spec: e.spec, severity, detail };
    });
}

/**
 * ohpm 是否已把**本地** flutter har 装进缓存。缓存键形如
 * `@ohos+flutter_ohos@<hash>=` —— 带 hash 说明来源是 file: 本地文件而非 registry 版本。
 *
 * 返回命中的目录名（作为证据），没有则 null。读不到目录不抛，按"没有提供者"处理。
 */
export async function findOhpmFlutterHarInstall(ohosDir) {
  const cacheDir = path.join(ohosDir, 'oh_modules', '.ohpm');
  let names = [];
  try {
    names = await readdir(cacheDir);
  } catch {
    return null;
  }
  return names.find((n) => /^@ohos\+flutter_ohos@/.test(n)) ?? null;
}

/**
 * 从 pubspec 的 environment.sdk 里抠"上限版本号"。
 *
 * 实测背景（pikapika 基准项目）：pubspec 声明 `sdk: ">=2.12.0 <3.0.0"`，
 * 但工具链用的是 Dart 3.13。`pub get` **不校验根工程自身的 SDK 上限**
 * （只校验依赖），于是项目能解析、能进入构建，直到 S4 编译时才因为
 * "Type 'DecoderCallback' not found" 这种**已移除 API** 炸掉。
 * 这类错在 S4 之前没有任何提示，是"构建全绿→突然失败"的典型。
 *
 * 返回 null 表示抠不到（不下结论）。格式支持 `>=x <y` 与 `^x` 等常见写法。
 */
export function parseSdkUpperBound(pubspecText) {
  // sdk 值三种实测写法都要兼容：带双引号 / 带单引号 / 无引号（^3.0.0）
  const env = String(pubspecText ?? '')
    .match(/environment\s*:[\s\S]*?sdk\s*:\s*["']?([^"'\n#]+)/);
  if (!env) return null;
  const spec = env[1].trim();
  // 取所有 < 上限（多个时用最小的那个）；也兼容 ^x（上限约为 x 的主版本+1）
  const lt = [...spec.matchAll(/<\s*(\d+)\.(\d+)(?:\.(\d+))?/g)]
    .map((m) => [Number(m[1]), Number(m[2])]);
  if (lt.length) {
    lt.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    return lt[0];
  }
  const caret = spec.match(/\^?\s*(\d+)\.(\d+)(?:\.(\d+))?/);
  // caret（^x.y）的实际上限是 <(x+1).0；^3.0.0 兼容整个 3.x，不能对 Dart 3.13 误报。
  if (caret) return [Number(caret[1]) + 1, 0];
  return null;
}

/**
 * 从 `flutter --version` 输出里抠 Dart 版本 [major, minor]。
 * 形如 "Flutter 3.47.9-ohos-1.0.0 • Dart 3.13.4"。抠不到返回 null。
 */
export function parseDartVersion(flutterVersionText) {
  const m = String(flutterVersionText ?? '').match(/Dart\s+(\d+)\.(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * 比对"声明 SDK 上限"与"实际 Dart 版本"。
 * 关键边界：Dart 3.0 移除了大量 API（DecoderCallback、ImageProvider.load 旧签名等）。
 * 工程声明 `<3.0.0` 却跑在 Dart ≥3.0 上，源码几乎必然用到已移除 API。
 * 返回 { warn, detail }：warn=true 时必须预警（且给出"需人工迁移源码"的明确指向）。
 */
export function judgeDeclaredSdkVsActual(upper, actual) {
  if (!upper || !actual) {
    return { warn: false, detail: `无法比对（声明=${upper} 实际=${actual}），交由构建验证` };
  }
  const behind = (actual[0] - upper[0]) || (actual[1] - upper[1]);
  if (behind <= 0) {
    return { warn: false, detail: `声明上限 ${upper[0]}.${upper[1]} ≥ 实际 Dart ${actual[0]}.${actual[1]}` };
  }
  return {
    warn: true,
    detail: `工程 pubspec 声明 sdk 上限 ${upper[0]}.${upper[1]}（Dart 2 时代），但当前 SDK 是 Dart `
      + `${actual[0]}.${actual[1]}。Dart 3.0 移除了大量 API（如 ImageProvider.load 的 DecoderCallback 参数），`
      + `源码会在 S4 报 "Type 'X' not found" 或 "The method 'load' requires X"。`
      + `这是源码级不兼容，工具链不擅自改写业务代码，需人工迁移源码后再构建。`,
  };
}

/**
 * 隐式 flutter_ohos 依赖识别（第七轮实测，P-27）。
 * 输入 [{ plugin, declaresDep, importsFlutterOhos }]，返回「ArkTS import 了
 * @ohos/flutter_ohos、但 oh-package.json5 没声明该依赖」的包名。
 * 这类包靠工程级 oh_modules 透传侥幸编译；换目录结构/独立发布就会找不到模块。
 * 只给 note 不拉闸门：它确实能编译，但必须把「侥幸」显式记录下来。
 */
export function findImplicitFlutterOhosDeps(pkgs) {
  return (pkgs ?? [])
    .filter((p) => p.importsFlutterOhos === true && p.declaresDep === false)
    .map((p) => p.plugin);
}

/**
 * lib 下相对 import/export/part 的目标文件存在性（第八轮实测，P-28）。
 * 输入 [{ file, source }]（file 为相对包根的路径）与可用文件清单，
 * 返回引用了但找不到的目标。`package:` / `dart:` 等带冒号的引用跳过。
 *
 * 背景：flutter_secure_storage_ohos 把生产源码放在
 * lib/test/test_flutter_secure_storage_platform.dart，被 lib 主入口 import；
 * 接线脚本若按目录名全局忽略 test/，S4 会报
 * "Error when reading ...: No such file or directory"。
 */
export function findMissingRelativeDartImports(files, available) {
  const have = new Set((available ?? []).map((p) => String(p).replace(/\\/g, '/')));
  const out = [];
  for (const f of files ?? []) {
    const file = String(f.file ?? '').replace(/\\/g, '/');
    const code = blankComments(String(f.source ?? ''));
    const directive = /(?:import|export|part)\s+(['"])([^\r\n]+?)\1/y;
    for (let i = 0; i < code.length; i += 1) {
      const skipped = skipNonCode(code, i);
      if (skipped !== null) { i = skipped - 1; continue; }
      if (/[\w$.]/.test(code[i - 1] ?? '')) continue;
      directive.lastIndex = i;
      const m = directive.exec(code);
      if (!m) continue;
      i = directive.lastIndex - 1;
      const uri = m[2];
      if (/^[A-Za-z][\w+.-]*:/.test(uri)) continue;
      let relative;
      try { relative = decodeURIComponent(uri); } catch { relative = uri; }
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), relative));
      if (!have.has(target)) out.push({ file, target });
    }
  }
  return out;
}

export function flutterHarDependency(text) {
  const code = blankComments(text);
  const property = /(?:^|[{,])\s*(?:dependencies|['"]dependencies['"])\s*:\s*\{/.exec(code);
  if (!property) return null;
  const open = property.index + property[0].length - 1;
  const end = matchingDelimiter(code, open, '{', '}');
  return end < 0 ? null
    : /(?:^|,)\s*(['"])@ohos\/flutter_ohos\1\s*:\s*(['"])([^'"\r\n]+)\2/.exec(code.slice(open + 1, end))?.[3] ?? null;
}

function importsFlutterHar(source) {
  const code = blankComments(source);
  const decl = /import\s+(?:[^;'"]*?\bfrom\s*)?(['"])@ohos\/flutter_ohos(?:\/[^'"\r\n]+)?\1/y;
  for (let i = 0; i < code.length; i += 1) {
    const skipped = skipNonCode(code, i);
    if (skipped !== null) { i = skipped - 1; continue; }
    if (/[\w$.]/.test(code[i - 1] ?? '')) continue;
    decl.lastIndex = i;
    if (decl.test(code)) return true;
  }
  return false;
}

/**
 * ArkTS MethodChannel handler 的两类「回复契约」风险（第九轮实测，P-31/P-32）。
 * 输入 [{ plugin, file, source }]，返回 [{ plugin, file, kind, detail }]。
 *
 * ① unknown-method-masked：`onMethodCall` 的 default 分支用
 *    `result.success(把业务失败塞进返回值)` 而不是 `result.notImplemented()`。
 *    调用方看到的是**成功 reply**，无法区分「方法不存在」与「方法执行后业务失败」；
 *    联邦插件换版本时，旧方法名会被静默吞掉（对照 P-30）。
 *    实测：saver_gallery 5.1.0 的 default 分支返回
 *    `SaveResultModel.toHashMap(false, 'Method is false')`；
 *    同工程的 advertising_id_flutter 用 `result.notImplemented()`，是正确对照。
 *
 * ② interactive-await-no-fallback：handler 链路里 await 了**需要用户交互**的系统
 *    授权 API（showAssetsCreationDialog / requestPermissionsFromUser），却没有
 *    `result.error` / 超时 / 取消 / notImplemented 之类的回复兜底。
 *    无人值守时该 Future 永不 settle；连续两次调用还会叠出两个授权弹窗。
 *    实测：saver_gallery SG-01/SG-02 各弹一个「允许保存 1 张图片？」，
 *    用例 15s 超时判 HANG；点击放行后链路才继续。
 *
 * 只给 note 不拉闸门：两者都能编译通过，静态判定有误报可能；
 * 但在构建前把风险显式列出来，才能交给 E2E 用例去证实或证伪。
 * 注意 `try { } catch` **不算**兜底 —— 等待用户交互本身不抛异常。
 */
export function findUnsafeMethodChannelHandlers(files) {
  const interactiveRe = /(showAssetsCreationDialog|requestPermissionsFromUser)\s*\(/;
  const guardRe = /(result\.error\s*\(|Promise\.race\s*\(|\.timeout\s*\(|setTimeout\s*\(|AbortController|notImplemented\s*\()/;
  const out = [];
  for (const f of files ?? []) {
    const src = String(f.source ?? '');
    const at = src.search(/onMethodCall\s*\(/);
    if (at < 0) continue; // 不是 MethodChannel handler
    const plugin = String(f.plugin ?? '-');
    const file = String(f.file ?? '-');
    const handler = src.slice(at);

    const def = /default\s*:\s*([\s\S]{0,320})/.exec(handler);
    if (def && /result\.(success|error)\s*\(/.test(def[1]) &&
        !/notImplemented\s*\(/.test(def[1])) {
      out.push({
        plugin, file, kind: 'unknown-method-masked',
        detail: 'default 分支把未知方法编码成业务返回值而非 result.notImplemented()',
      });
    }

    if (interactiveRe.test(handler) && !guardRe.test(handler)) {
      out.push({
        plugin, file, kind: 'interactive-await-no-fallback',
        detail: 'await 交互式授权弹窗但无 result.error/超时/取消兜底，无人值守会静默挂起',
      });
    }
  }
  return out;
}

/**
 * 判定 hap 产物。
 *
 * ★ 这里有一条容易做错的分工：**"构建成功"与"产物已签名"是两件事**。
 *   S5 判的是前者，签名归 eval_report 的 C3 管。若把签名塞进构建闸门，
 *   编译成功率会被低估（编过了却报构建失败），指标口径就坏了。
 *
 *   但只报"pass"也不够 —— 实测踩过：signingConfigs 为空时 CLI 照样 exit=0
 *   并产出 unsigned hap，此时 nextAction 若指向"进入设备验证"，
 *   下一步必然安装失败。所以这里要把"有没有签名"如实带回，让后续指引改道。
 */
function judgeHapArtifacts(found) {
  if (!found || found.length === 0) {
    return {
      status: 'fail',
      critical: true,
      signedOk: false,
      detail: '没有任何 .hap 产物。看 S4 的输出，或确认 hvigor 的 outputs 路径',
      evidence: '扫描 .hap 结果为空',
    };
  }
  const list = found
    .map((f) => `${f.rel}(${Math.round((f.bytes ?? 0) / 1024)}KB${f.signed ? ',已签' : ',未签'})`)
    .join('、');
  const signed = found.filter((f) => f.signed);
  if (signed.length === 0) {
    return {
      status: 'pass',
      critical: true,
      signedOk: false,
      detail: `编译通过，但 ${found.length} 个产物全部未签名（${list}）—— 装上真机会被拒。`
        + '修法：填 ohos/build-profile.json5 的 signingConfigs（或用 deveco-cli 自动签名），再重跑本脚本',
      evidence: found.map((f) => f.path).join('\n'),
    };
  }
  return {
    status: 'pass',
    critical: true,
    signedOk: true,
    detail: `${found.length} 个产物（${signed.length} 个已签）：${list}`,
    evidence: found.map((f) => f.path).join('\n'),
  };
}

/**
 * 决定下一步动作。
 *
 * ★ 单独抽出来是因为它出过"指错路"的问题：产物未签名时仍然让用户
 *   去跑设备验证，而安装必然失败，于是人会在错误的方向上排查半天。
 *   指引必须与证据一致。
 */
/**
 * AOT 产物架构判定（纯函数，便于负向单测）。
 *
 * 2026-11-30 macOS arm64 实测：3.50.0+ohos-1.0.0 / 1.3.2 / 1.3.3 的
 * `ohos-arm64-release/darwin-x64/gen_snapshot` 都是 x86_64 Mach-O，
 * 且不接受 `--target_arch`；构建能成功，但 HAP 里的 libapp.so 是 x86-64，
 * 装到 arm64 模拟器后 CreateRootIsolate 报 snapshot 架构不匹配。
 * 这类错误必须在构建期拦下，不能等到设备启动才暴露。
 */
export function judgeAotElfArch({ dirName, machine }) {
  const expected = dirName === 'arm64-v8a' ? 0xb7 : dirName === 'x86_64' ? 0x3e : null;
  if (expected == null) return { ok: true, skip: true, detail: `未知 ABI 目录 ${dirName}` };
  const name = machine === 0xb7 ? 'aarch64' : machine === 0x3e ? 'x86-64' : `e_machine=0x${Number(machine).toString(16)}`;
  const want = expected === 0xb7 ? 'aarch64' : 'x86-64';
  return {
    ok: machine === expected,
    skip: false,
    expected: want,
    actual: name,
    detail: machine === expected
      ? `${dirName}/app.so=${name}（匹配）`
      : `${dirName}/app.so=${name}，期望 ${want} —— AOT 快照目标架构错误`,
  };
}

async function checkAotArtifactArch(projectDir) {
  const root = path.join(projectDir, '.dart_tool', 'flutter_build');
  const files = await walk(root, {
    skip: new Set(),
    filter: (f) => /[\\/](arm64-v8a|x86_64)[\\/]app\.so$/.test(f),
  }).catch(() => []);
  if (!files.length) return { ok: true, skip: true, evidence: '未找到 app.so（debug 构建或未走 AOT）' };
  const rows = [];
  for (const f of files) {
    // 必须检查所有 arm64-v8a/x86_64 目录下的 app.so，不能只看本轮 mtime：
    // `flutter build hap` 增量构建可能复用旧 app.so 并把它重新打进 HAP
    // （2026-11-30 实测：mtime 过滤让 x86-64 产物被漏检，Gate 误判通过）。
    let machine = null;
    try {
      const fd = await (await import('node:fs/promises')).open(f, 'r');
      const buf = Buffer.alloc(20);
      await fd.read(buf, 0, 20, 0);
      await fd.close();
      // ELF e_ident[0..3]=0x7fELF，e_machine 在 18..19（小端）
      machine = buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46
        ? buf.readUInt16LE(18) : null;
    } catch { /* 读不到就不猜 */ }
    const dirName = path.basename(path.dirname(f));
    const judged = machine == null
      ? { ok: false, skip: false, detail: `${f} 不是可读 ELF` }
      : judgeAotElfArch({ dirName, machine });
    rows.push({ file: f, ...judged });
  }
  const bad = rows.filter((r) => !r.ok && !r.skip);
  return {
    ok: bad.length === 0,
    skip: false,
    evidence: rows.map((r) => r.detail).join('\n'),
    bad,
  };
}

function planNextAction({ gateOpen, signedOk, criticalFailed, projectDir, buildJsonPath, signingBlocked = false, aotArchBlocked = false }) {
  if (!gateOpen && aotArchBlocked) {
    return {
      hint: '更换与目标架构一致的 Flutter 引擎工件（macOS arm64 需要 arm64 的 gen_snapshot/libapp 链路）；不要跑 parse_errors，构建本身没有编译错误',
      reason: `S4 AOT 产物架构不匹配（${(criticalFailed ?? []).join('、')}）—— 这是工具链工件问题，不是工程代码问题`,
    };
  }
  if (!gateOpen && signingBlocked) {
    return {
      hint: '在 DevEco Studio 配好 signingConfigs 后重跑；只验证编译可加 --no-codesign（产物 unsigned，不能进设备验证）',
      reason: `S4 被 AGC 登录交互中止（${(criticalFailed ?? []).join('、')}）—— 这是签名材料缺失，不是编译错误，不要跑 parse_errors`,
    };
  }
  if (!gateOpen) {
    return {
      hint: `node scripts/parse_errors.mjs --build ${buildJsonPath}`,
      reason: `关键步骤失败：${(criticalFailed ?? []).join('、')}。下一步：node scripts/parse_errors.mjs --build <本文件>`,
    };
  }
  if (!signedOk) {
    return {
      hint: '配置签名后重跑 build.mjs（当前无需跑 parse_errors，因为并没有编译错误）',
      reason: '构建通过但产物未签名 —— 不能进入设备验证（安装必被拒）。'
        + '先补 signingConfigs 或用 deveco-cli 自动签名',
    };
  }
  return {
    hint: `node scripts/verify_device.mjs --project ${projectDir}`,
    reason: '关键步骤全部通过且产物已签名',
  };
}

async function mainFn() {
  if (process.argv.includes('--self-test')) {
    const results = [];
    const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

    // B1 无产物必须判失败（不能因为"没找到"就放过）
    {
      const r = judgeHapArtifacts([]);
      push('B1', '没有任何 .hap 时必须 fail', r.status === 'fail' && r.critical === true, JSON.stringify(r));
    }

    // B2 只有 unsigned：编译算过，但必须点名未签名并给出修法
    {
      const r = judgeHapArtifacts([{ rel: 'entry-default-unsigned.hap', bytes: 2048, signed: false, path: '/x/a.hap' }]);
      const pass = r.status === 'pass' && r.signedOk === false
        && r.detail.includes('未签名') && r.detail.includes('signingConfigs');
      push('B2', '只有 unsigned 产物：判 pass 但必须点名未签名并给出签名修法', pass, r.detail);
    }

    // B3 有 signed 时必须 signedOk 且不误报
    {
      const r = judgeHapArtifacts([
        { rel: 'entry-default-signed.hap', bytes: 4096, signed: true, path: '/x/s.hap' },
        { rel: 'entry-default-unsigned.hap', bytes: 4096, signed: false, path: '/x/u.hap' },
      ]);
      const pass = r.status === 'pass' && r.signedOk === true && r.detail.includes('1 个已签');
      push('B3', '存在签名产物时 signedOk=true 且如实计数', pass, r.detail);
    }

    // B4 未签名时下一步绝不能指向设备验证（会让人在错误方向上排查）
    {
      const a = planNextAction({ gateOpen: true, signedOk: false, criticalFailed: [], projectDir: '/p', buildJsonPath: '/p/build.json' });
      push('B4', '产物未签名时 nextAction 不得指向 verify_device', !a.hint.includes('verify_device'), a.hint);
    }

    // B5 全绿且已签才允许进入设备验证
    {
      const a = planNextAction({ gateOpen: true, signedOk: true, criticalFailed: [], projectDir: '/p', buildJsonPath: '/p/build.json' });
      push('B5', '全绿且已签名时下一步才是设备验证', a.hint.includes('verify_device'), a.hint);
    }

    // B6 闸门关闭时下一步必须是 parse_errors，且点名失败项
    {
      const a = planNextAction({ gateOpen: false, signedOk: false, criticalFailed: ['S4'], projectDir: '/p', buildJsonPath: '/p/build.json' });
      push('B6', '闸门关闭时必须指向 parse_errors 并点名失败步骤',
        a.hint.includes('parse_errors') && a.reason.includes('S4'), `${a.hint} | ${a.reason}`);
    }

    // B7 SDK 版本号折算：括号格式取括号内 API
    {
      push('B7', '"5.0.5(17)" 折算为 API 17', extractApiNumber('5.0.5(17)') === 17, extractApiNumber('5.0.5(17)'));
    }

    // B8 SDK 版本号折算：无括号的新格式取主版本段
    {
      push('B8', '"26.0.0" 折算为 API 26', extractApiNumber('26.0.0') === 26, extractApiNumber('26.0.0'));
    }

    // B9 兼容性判定：har 要求高于工程必须拦，且点名正确修法
    {
      const bad = judgeSdkCompatibility(17, 24, { harLabel: 'ohos/har/flutter.har' });
      const good = judgeSdkCompatibility(26, 24, { harLabel: 'ohos/har/flutter.har' });
      const nullCase = judgeSdkCompatibility(null, 24);
      push('B9', 'har API 高于工程 API 必须拦（且修法指向工程而非 har）；反过来与解析不出时都放行',
        bad.ok === false && bad.detail.includes('00306004') && bad.detail.includes('提高工程 compatibleSdkVersion')
        && good.ok === true && nullCase.ok === true,
        JSON.stringify({ bad: bad.detail, good: good.detail }));
    }

    // B10 从 tar 明文里抠 compatibleSdkVersion
    {
      const tarText = 'xxxx' + '{"license":"Apache-2.0","name":"@ohos/flutter_ohos","compatibleSdkVersion":24,"compatibleSdkType":"HarmonyOS"}' + '\0\0';
      push('B10', 'har tar 流里的 compatibleSdkVersion 必须能抠出 24',
        extractHarSdkApi(tarText) === 24 && extractHarSdkApi('no field here') === null,
        String(extractHarSdkApi(tarText)));
    }

    // B11 插件 har 缺失：无根提供者时致命，有根提供者时降级为提示；
    //     存在或非 file:har 引用一律不报（负向）
    {
      const missing = judgePluginHarDeps([{ plugin: 'a_ohos', spec: 'file:./har/flutter.har', harExists: false }]);
      const exempt = judgePluginHarDeps([{ plugin: 'a_ohos', spec: 'file:./har/flutter.har', harExists: false }], { rootProvider: true });
      const pending = judgePluginHarDeps([{ plugin: 'a_ohos', spec: 'file:./har/flutter.har', harExists: false }], { rootHarPresent: true });
      const existing = judgePluginHarDeps([{ plugin: 'a_ohos', spec: 'file:./har/flutter.har', harExists: true }]);
      const nonFile = judgePluginHarDeps([{ plugin: 'a_ohos', spec: '^1.0.0', harExists: false }]);
      push('B11', '插件 har 缺失三态：无根 har=待构建（不得判死，干净 clone 必经）、已装入=提示、根 har 就位=待安装；存在/非 har 不报',
        missing.length === 1 && missing[0].severity === 'pending' && missing[0].detail.includes('S4 生成后再装')
        && exempt.length === 1 && exempt[0].severity === 'note' && !exempt[0].detail.includes('S4 生成后再装')
        && pending.length === 1 && pending[0].severity === 'pending' && !pending[0].detail.includes('S4 生成后再装')
        && existing.length === 0 && nonFile.length === 0,
        JSON.stringify({ missing: missing[0]?.severity, exempt: exempt[0]?.severity, pending: pending[0]?.severity }));
    }

    // B12 P-27：只有「import 了但没声明」才算隐式依赖，显式声明/纯 Dart 包不误报
    {
      const pkgs = [
        { plugin: 'screen_brightness_ohos', declaresDep: false, importsFlutterOhos: true },
        { plugin: 'sensors_plus_ohos', declaresDep: true, importsFlutterOhos: true },
        { plugin: 'wakelock_plus_ohos', declaresDep: true, importsFlutterOhos: true },
        { plugin: 'pure_dart', declaresDep: false, importsFlutterOhos: false },
      ];
      const got = findImplicitFlutterOhosDeps(pkgs);
      push('B12', 'ArkTS import 但未声明 flutter_ohos 依赖必须被点名，显式声明的不误报',
        got.length === 1 && got[0] === 'screen_brightness_ohos', JSON.stringify(got));
    }

    // B13 P-28：lib 下相对 import/part 的目标必须存在；带冒号的外部引用不误报
    {
      const files = [{
        file: 'lib/flutter_secure_storage_ohos.dart',
        source: "import 'package:flutter/services.dart';\n"
          + "import 'test/test_flutter_secure_storage_platform.dart';\n"
          + "part './options/ohos_options.dart';",
      }];
      const partial = ['lib/flutter_secure_storage_ohos.dart', 'lib/options/ohos_options.dart'];
      const complete = [...partial, 'lib/test/test_flutter_secure_storage_platform.dart'];
      const missing = findMissingRelativeDartImports(files, partial);
      const ok = findMissingRelativeDartImports(files, complete);
      push('B13', 'lib/test/ 下的生产源码被误删时必须拦下，且 package: 引用不误报',
        missing.length === 1
        && missing[0].target === 'lib/test/test_flutter_secure_storage_platform.dart'
        && ok.length === 0,
        JSON.stringify({ missing, ok }));

      // 14) 第九轮：ArkTS 回复契约风险（P-31/P-32）
      const masked = [{
        plugin: 'saver_gallery', file: 'ohos/.../SaverGalleryPlugin.ets',
        source: 'async onMethodCall(call: MethodCall, result: MethodResult) {\n'
          + '  switch (call.method) {\n'
          + '    case "saveImageToGallery": return result.success(await this.save());\n'
          + "    default: return result.success(SaveResultModel.toHashMap(false, 'Method is false'));\n"
          + '  }\n}\n'
          + 'async save() {\n'
          + '  let u = await phAccessHelper.showAssetsCreationDialog(src, cfg);\n'
          + '  try { fs.copyFile(); } catch (err) { return SaveResultModel.toHashMap(false, "err"); }\n'
          + '}',
      }];
      const safe = [{
        plugin: 'advertising_id_flutter', file: 'ohos/.../FlutterAdvertisingIdPlugin.ets',
        source: 'async onMethodCall(call: MethodCall, result: MethodResult) {\n'
          + '  if (call.method !== "getAdvertisingId") { result.notImplemented(); return; }\n'
          + '  try { await atManager.requestPermissionsFromUser(ctx, [perm]); result.success(true); }\n'
          + '  catch (error) { result.error("PERMISSION_ERROR", "failed", null); }\n}',
      }];
      const risky = findUnsafeMethodChannelHandlers(masked);
      push('B14', 'default 伪装未知方法 + await 交互式授权无兜底必须同时点名，'
        + '有 notImplemented/result.error 的对照包不误报',
        risky.length === 2
        && risky.some((x) => x.kind === 'unknown-method-masked')
        && risky.some((x) => x.kind === 'interactive-await-no-fallback')
        && findUnsafeMethodChannelHandlers(safe).length === 0,
        JSON.stringify({ risky, safe: findUnsafeMethodChannelHandlers(safe) }));

      const edges = [
        { plugin: 'p', file: 'a.ets', source: 'class X { foo() { showAssetsCreationDialog(); } }' },
        { plugin: 'p', file: 'b.ets', source: 'async onMethodCall(c, r) { switch (c.method) { default: result.notImplemented(); } }' },
        { plugin: 'p', file: 'c.ets', source: 'async onMethodCall(c, r) { await requestPermissionsFromUser(); try { r.success(1); } catch (e) { result.error("E", "m", null); } }' },
      ];
      push('B15', '非 handler、default 用 notImplemented、交互 API 有 result.error 兜底均不误报',
        findUnsafeMethodChannelHandlers(edges).length === 0,
        JSON.stringify(findUnsafeMethodChannelHandlers(edges)));

      // B16 ★ pubspec 声明 SDK 上限解析（含 <3.0.0 这种 Dart 2 时代写法）
      {
        const a = parseSdkUpperBound('environment:\n  sdk: ">=2.12.0 <3.0.0"');
        const b = parseSdkUpperBound('environment:\n  sdk: ^3.0.0');
        const c = parseSdkUpperBound('name: x');
        push('B16', '声明 SDK 上限解析：<3.0.0 → [3,0]，^3.0.0 → [4,0]，无 environment → null',
          JSON.stringify(a) === '[3,0]' && JSON.stringify(b) === '[4,0]' && c === null,
          JSON.stringify({ a, b, c }));
      }

      // B17 ★ flutter --version 里的 Dart 版本解析
      {
        const v = parseDartVersion('Flutter 3.47.9-ohos-1.0.0 • Dart 3.13.4 (stable)');
        push('B17', '从 flutter --version 抠出 Dart [3,13]', JSON.stringify(v) === '[3,13]', JSON.stringify(v));
      }

      // B18 ★ 声明上限 < 实际 Dart 必须预警（Dart 3.0 移除 API），同向或反向不误报
      {
        const bad = judgeDeclaredSdkVsActual([2, 12], [3, 13]);
        const same = judgeDeclaredSdkVsActual([3, 13], [3, 13]);
        const ahead = judgeDeclaredSdkVsActual([3, 20], [3, 13]);
        const nullC = judgeDeclaredSdkVsActual(null, [3, 13]);
        push('B18', '声明上限低于实际 Dart 必须 warn；相等/超出/解析不出都不 warn',
          bad.warn === true && bad.detail.includes('DecoderCallback')
          && same.warn === false && ahead.warn === false && nullC.warn === false,
          JSON.stringify({ bad: bad.warn, same: same.warn, ahead: ahead.warn, nullC: nullC.warn }));
      }
    }

    // B19 从 ohpm 路径反推配套 SDK 根（DevEco 工具与 SDK 同处 Contents 下）
    {
      const got = deriveStudioSdkHome('/Applications/DevEco-Studio.app/Contents/tools/ohpm/bin/ohpm');
      push('B19', 'ohpm 路径必须反推出 Contents/sdk',
        got === path.join('/Applications/DevEco-Studio.app/Contents', 'sdk'), got);
    }

    // B21–B24 ★ P-198：pub get 的 exit 0 不等于依赖解出来了
    {
      const healthy = judgePubGetOutcome({ ok: true, output: 'Resolving dependencies...\nGot dependencies!' });
      push('B21', 'pub get 输出 Got dependencies 判通过（健康路径）',
        healthy.ok === true && healthy.silent === false, JSON.stringify(healthy));

      const silent = judgePubGetOutcome({
        ok: true,
        output: 'Resolving dependencies...',
        lockBefore: 1000, lockAfter: 1000, cfgBefore: 2000, cfgAfter: 2000,
      });
      push('B22', '（负向）exit 0 但无 Got dependencies 且 lock/package_config 未更新 → 必须判静默失败',
        silent.ok === false && silent.silent === true, JSON.stringify(silent));

      const bumped = judgePubGetOutcome({
        ok: true, output: 'Resolving dependencies...',
        lockBefore: 1000, lockAfter: 1200, cfgBefore: 2000, cfgAfter: 2000,
      });
      push('B23', 'lock 已更新但没有 Got dependencies 仍判通过（避免把首次解析误杀）',
        bumped.ok === true && bumped.fresh === true, JSON.stringify(bumped));

      const failed = judgePubGetOutcome({ ok: false, output: 'version solving failed' });
      push('B24', '非零退出必须如实失败，且不得被当成静默失败（交由 parse_errors）',
        failed.ok === false && failed.silent === false, JSON.stringify(failed));

      // B25 ★ exit 0 + 输出里带求解失败原文（l3_smoothapp 实测形态）必须判失败并原样留证
      const real = 'Resolving dependencies...\n'
        + 'Because package_info_plus >=10.1.0 depends on win32 ^6.0.1 and every version of '
        + 'file_picker_ohos depends on win32 ^4.1.3, package_info_plus >=10.1.0 is incompatible with file_picker_ohos.\n'
        + 'So, because smooth_app depends on both file_picker_ohos 1.0.1 and package_info_plus 10.2.2, '
        + 'version solving failed.';
      const silentSolver = judgePubGetOutcome({
        ok: true, output: real,
        lockBefore: 1000, lockAfter: 1000, cfgBefore: 2000, cfgAfter: 2000,
      });
      push('B25', '（P-198）exit 0 但输出含 "version solving failed" 必须判失败，且 solverText 保留 Because 原文',
        silentSolver.ok === false && silentSolver.explicitFailure === true
        && /Because package_info_plus/.test(silentSolver.solverText),
        JSON.stringify({ ok: silentSolver.ok, explicit: silentSolver.explicitFailure }));
    }

    // B26–B27 ★ P-199：求解冲突必须归因到阶段 2′ 注入的适配包，且不得乱归因
    {
      const solverText = 'Because package_info_plus >=10.1.0 depends on win32 ^6.0.1 and every version of '
        + 'file_picker_ohos depends on win32 ^4.1.3, package_info_plus >=10.1.0 is incompatible with file_picker_ohos.\n'
        + 'So, because smooth_app depends on both file_picker_ohos 1.0.1 and package_info_plus 10.2.2, '
        + 'version solving failed.';
      const hit = attributeSolverConflict({
        solverText, injected: ['file_picker_ohos', 'connectivity_plus_ohos'],
      });
      push('B26', '命中注入的 *_ohos 包必须 attributed=true、点名该包，并原样贴出 Because 链',
        hit.attributed === true && hit.injectedHit.length === 1 && hit.injectedHit[0] === 'file_picker_ohos'
        && /^Because package_info_plus/.test(hit.pairLine) && /version solving failed/.test(hit.pairLine)
        && hit.detail.includes('file_picker_ohos'),
        JSON.stringify({ hit: hit.injectedHit, pairLine: hit.pairLine.slice(0, 60) }));

      // 负向：冲突完全来自上游主包之间（注入包没出现在说明里），不许把锅甩给注入
      const unrelated = attributeSolverConflict({
        solverText: 'Because foo ^2.0.0 depends on bar ^3.0.0 and baz ^1.0.0 depends on bar ^1.0.0, '
          + 'version solving failed.',
        injected: ['file_picker_ohos'],
      });
      push('B27', '（负向）冲突文本没提到注入包时 attributed 必须为 false，detail 为空（不乱归因）',
        unrelated.attributed === false && unrelated.detail === '' && unrelated.pairLine.length > 0,
        JSON.stringify({ attributed: unrelated.attributed }));
    }

    // B28–B29 ★ deer 实测：在线 pub get 挂起 12 分钟，本地缓存其实完整
    {
      const timedOut = decidePubGetFallback({
        result: { ok: false, timedOut: true, stdout: '', stderr: '' }, hasPackageConfig: true,
      });
      const netErr = decidePubGetFallback({
        result: { ok: false, timedOut: false, stdout: '', stderr: 'SocketException: Failed host lookup: pub.flutter-io.cn' },
        hasPackageConfig: true,
      });
      const solver = decidePubGetFallback({
        result: { ok: false, timedOut: false, stdout: 'Because foo ^2.0.0 depends on bar ^1.0.0, version solving failed.', stderr: '' },
        hasPackageConfig: true,
      });
      const cold = decidePubGetFallback({
        result: { ok: false, timedOut: true, stdout: '', stderr: '' }, hasPackageConfig: false,
      });
      push('B28', '在线 pub get 超时/网络失败且缓存完整时必须回退 --offline，reason 可复核',
        timedOut.retry === true && netErr.retry === true
        && /超时/.test(timedOut.reason), JSON.stringify({ timedOut, netErr }));
      push('B29', '（负向）版本求解冲突或冷缓存时不得回退 --offline（不猜，直接交给 parse_errors）',
        solver.retry === false && cold.retry === false,
        JSON.stringify({ solver: solver.reason, cold: cold.reason }));
    }

    // B30 ★ HarmonyOS PC 真机：/tmp 不支持 flock → flutter 的 SwiftPM 锁无限重试
    {
      const okR = judgeLockProbeOutput('LOCK_OK /tmp/x/.foh-lock-probe.lock');
      const unsup = judgeLockProbeOutput('LOCK_UNSUPPORTED /tmp/x :: Unsupported operation: lockSync');
      const bad = judgeLockProbeOutput(
        "LOCK_FAIL /tmp/x/.foh-lock-probe.lock :: FileSystemException: lock failed, path = '/tmp/x' (OS Error: Permission denied, errno = 13)",
      );
      const none = judgeLockProbeOutput('some unrelated output');
      push('B30', '锁探测三态可分：OK/UNSUPPORTED/FAIL/未知；errno=13 必须落在 fail（flutter 会无限重试）',
        okR.kind === 'ok' && unsup.kind === 'unsupported' && bad.kind === 'fail' && none.kind === 'unknown',
        JSON.stringify({ ok: okR.kind, unsup: unsup.kind, bad: bad.kind, none: none.kind }));
    }

    // B31–B32 ★ P-218：AGC 自动签名瞬态失败可重跑，编译错误不许重跑
    {
      const transient = decideHapSigningRetry({
        result: {
          ok: false, code: 1, stdout: 'Auto-signing: requesting debug provisioning profile from AGC...\n',
          stderr: 'Auto-signing failed: FormatException: Missing extension byte (at offset 4)\n'
            + '请通过DevEco Studio打开ohos工程后配置调试签名',
        },
      });
      const compile = decideHapSigningRetry({
        result: {
          ok: false, code: 1, stdout: 'Auto-signing: done.\nRunning Hvigor task assembleHap...\n',
          stderr: "ERROR: ArkTS:ERROR File: ohos/entry/src/main/ets/Foo.ets:12:5\nProperty 'x' does not exist",
        },
      });
      const noProfile = decideHapSigningRetry({
        result: { ok: false, code: 1, stdout: '', stderr: 'ERROR: The signingConfig is not configured' },
      });
      push('B31', '（P-218）AGC 自动签名 FormatException 判定可重跑一次，reason 带上异常类型',
        transient.retry === true && transient.reason.includes('FormatException'), JSON.stringify(transient));
      push('B32', '（P-218 负向）编译错误/签名配置缺失都不许重跑（重跑不改变结果）',
        compile.retry === false && noProfile.retry === false,
        JSON.stringify({ compile: compile.reason, noProfile: noProfile.reason }));
    }

    // B33–B36 ★ P-234：求解冲突点名注入的 *_ohos 包时，撤掉自己注入的那一行再重解
    {
      // proxypin 实测原文（flutter_js 0.8.7 要 http ^1.0.0，每个 flutter_js_ohos 要 http ^0.13.4）
      const real = 'Because no versions of flutter_js match >0.8.7 <0.9.0 and flutter_js 0.8.7 depends on '
        + 'http ^1.0.0, flutter_js ^0.8.7 requires http ^1.0.0.\n'
        + 'And because every version of flutter_js_ohos depends on http ^0.13.4, flutter_js ^0.8.7 '
        + 'is incompatible with flutter_js_ohos.\n'
        + 'So, because proxypin depends on both flutter_js_ohos 0.6.8 and flutter_js ^0.8.7, '
        + 'version solving failed.';
      const plan = planAdapterDrop({ solverText: real, injected: ['flutter_js_ohos'] });
      push('B33', '（P-234）冲突点名注入包时 drop 必须等于该包，且带上 Because 原文',
        plan.drop === 'flutter_js_ohos' && /^Because no versions of flutter_js/.test(plan.solverPair),
        JSON.stringify({ drop: plan.drop, solverPair: plan.solverPair.slice(0, 80) }));

      // 负向①：同一个包撤过一次就不再撤（防"撤了又冲突"死循环）
      const again = planAdapterDrop({ solverText: real, injected: ['flutter_js_ohos'], dropped: ['flutter_js_ohos'] });
      // 负向②：冲突文本没点名注入包时不许撤任何依赖（P-199：不替人在两侧选版本）
      const unrelated = planAdapterDrop({
        solverText: 'Because foo ^2.0.0 depends on bar ^3.0.0 and baz ^1.0.0 depends on bar ^1.0.0, '
          + 'version solving failed.',
        injected: ['file_picker_ohos'],
      });
      push('B34', '（P-234 负向）已撤过的包不再撤；未点名注入包的冲突一律不撤（不猜）',
        again.drop === null && unrelated.drop === null,
        JSON.stringify({ again: again.reason, unrelated: unrelated.reason }));

      const pubspec = [
        'name: demo',
        'environment:',
        '  sdk: ^3.0.0',
        'dependencies:',
        '  flutter:',
        '    sdk: flutter',
        '  flutter_js: ^0.8.7',
        '  flutter_js_ohos: ^0.6.8',
        '  path: ^1.9.0',
        'dependency_overrides:',
        '  flutter_js_ohos:',
        '    git:',
        '      url: https://example.invalid/flutter_js_ohos.git',
        '  win32: ^4.1.3',
        'flutter:',
        '  uses-material-design: true',
        '',
      ].join('\n');
      const rm = removeDependency(pubspec, 'flutter_js_ohos');
      push('B35', 'removeDependency 必须删掉 dependencies 的单行条目与 overrides 的整块（键行 + 更深缩进的 3 行），且不动邻居',
        rm.removed.length === 4
        && !/flutter_js_ohos/.test(rm.text)
        && /\n  flutter_js: \^0\.8\.7\n/.test(rm.text)
        && /\n  path: \^1\.9\.0\n/.test(rm.text)
        && /\n  win32: \^4\.1\.3\n/.test(rm.text)
        && /uses-material-design: true/.test(rm.text),
        JSON.stringify(rm.removed));

      // 负向③：只改 dependencies 同名键之外的段落 —— dev_dependencies / flutter 段不许被误删
      const other = [
        'dev_dependencies:',
        '  flutter_js_ohos: ^0.6.8',
        'flutter:',
        '  assets:',
        '    - flutter_js_ohos/',
        '',
      ].join('\n');
      const keep = removeDependency(other, 'flutter_js_ohos');
      push('B36', '（负向）dev_dependencies / flutter 段里的同名键不在删除范围内（只动 dependencies 与 overrides）',
        keep.removed.length === 0 && keep.text === other,
        JSON.stringify(keep.removed));
    }

    // B37–B38 ★ P-238：显式 Dart 入口透传（l3_smoothapp 的 main.dart 是入口选择器）
    {
      const withT = hapBuildArgs({ mode: 'release', dartEntrypoint: 'lib/entrypoints/dev/main_dev.dart' });
      const without = hapBuildArgs({ mode: 'debug' });
      const tIdx = withT.indexOf('-t');
      push('B37', '--dart-entrypoint 必须以 -t <path> 透传，且不覆盖 --no-tree-shake-icons',
        tIdx > 0
        && withT[tIdx + 1] === 'lib/entrypoints/dev/main_dev.dart'
        && withT.includes('--no-tree-shake-icons')
        && tIdx > withT.indexOf('--no-tree-shake-icons')
        && withT.filter((x) => x === '-t').length === 1,
        JSON.stringify(withT));
      push('B38', '（负向）未给入口时不得凭空插入 -t，且 --debug/--release 只出现一个',
        !without.includes('-t')
        && without.includes('--debug')
        && !without.includes('--release')
        && withT.includes('--release')
        && !withT.includes('--debug'),
        JSON.stringify({ without, withT }));
    }

    // B39 ★ S1b 必须存在且排在 S1 之后、S4 之前：codegen 要在构建前补齐 part 文件。
    {
      const ids = STEPS.map((x) => x.id);
      const i1 = ids.indexOf('S1');
      const ib = ids.indexOf('S1b');
      const i4 = ids.indexOf('S4');
      const step = STEPS.find((x) => x.id === 'S1b');
      push('B39', 'S1b（codegen）必须位于 S1 与 S4 之间且 critical=true —— 顺序错了等于没补',
        i1 >= 0 && ib > i1 && i4 > ib && step?.critical === true,
        `order=${ids.join('>')}`);
    }

    // B40 ★ 干净 clone 首次构建：har 尚不存在必须 skip 而非 fail；已有但不可解析仍 fail
    {
      const none = judgeHarPresence({ found: [], moduleHits: [] });
      const bad = judgeHarPresence({ found: [{ name: 'flutter.har', ok: false }], moduleHits: [] });
      const good = judgeHarPresence({ found: [{ name: 'flutter.har', ok: true, entries: 188 }], moduleHits: [] });
      push('B40', 'S2 har 判定三态：首建无 har=skip、har 不可解析=fail、正常=pass（干净 clone 不许红）',
        none.status === 'skip' && bad.status === 'fail' && good.status === 'pass',
        `none=${none.status} bad=${bad.status} good=${good.status}`);
    }


    // B41–B46：macOS 签名/AOT 边界（2026-11-30 模拟器实测）
    {
      const withNo = hapBuildArgs({ mode: 'release', noCodesign: true });
      const withoutNo = hapBuildArgs({ mode: 'release' });
      push('B41', '--no-codesign 只在显式开启时追加，且保留 --release/--no-tree-shake-icons（负向：默认不得静默降级）',
        withNo.includes('--no-codesign')
        && withNo.includes('--release')
        && withNo.includes('--no-tree-shake-icons')
        && !withoutNo.includes('--no-codesign'),
        JSON.stringify({ withNo, withoutNo }));
      push('B42', 'AGC 登录提示必须能被识别（正例含 Auto-signing/Opening browser，负向格式串不误杀）',
        AGC_LOGIN_RE.test('Auto-signing: AGC login required for HarmonyOS apps.')
        && AGC_LOGIN_RE.test('Opening browser for AGC login (HarmonyOS auto-signing)...')
        && !AGC_LOGIN_RE.test('Auto-signing failed: FormatException'),
        String(AGC_LOGIN_RE));
      const agcNext = planNextAction({
        gateOpen: false, signedOk: false, criticalFailed: ['S4'],
        projectDir: '/p', buildJsonPath: '/p/build.json', signingBlocked: true,
      });
      const compileNext = planNextAction({
        gateOpen: false, signedOk: false, criticalFailed: ['S4'],
        projectDir: '/p', buildJsonPath: '/p/build.json', signingBlocked: false,
      });
      const aotNext = planNextAction({
        gateOpen: false, signedOk: false, criticalFailed: ['S4'],
        projectDir: '/p', buildJsonPath: '/p/build.json', aotArchBlocked: true,
      });
      push('B46', 'AOT 架构失败时 nextAction 不得指向 parse_errors（负向：这是工具链工件问题）',
        !/^node scripts\/parse_errors/.test(aotNext.hint) && /gen_snapshot|引擎工件/.test(aotNext.hint),
        aotNext.hint);
      push('B43', 'AOT 架构判定：arm64-v8a 必须是 aarch64；x86-64 快照必须红（负向），x86_64 目录接受 x86-64',
        judgeAotElfArch({ dirName: 'arm64-v8a', machine: 0xb7 }).ok === true
        && judgeAotElfArch({ dirName: 'arm64-v8a', machine: 0x3e }).ok === false
        && judgeAotElfArch({ dirName: 'x86_64', machine: 0x3e }).ok === true
        && judgeAotElfArch({ dirName: 'arm64-v8a', machine: 0x3e }).actual === 'x86-64',
        JSON.stringify(judgeAotElfArch({ dirName: 'arm64-v8a', machine: 0x3e })));

      // B44：增量构建会复用旧 app.so 并重新打包；mtime 过滤曾导致 Gate 假绿。
      {
        const tmp = await mkdtemp(path.join(os.tmpdir(), 'foh-aot-arch-'));
        try {
          const dir = path.join(tmp, '.dart_tool', 'flutter_build', 'hash', 'arm64-v8a');
          await mkdir(dir, { recursive: true });
          const f = path.join(dir, 'app.so');
          const buf = Buffer.alloc(20);
          buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
          buf.writeUInt16LE(0x3e, 18); // x86-64
          await writeFile(f, buf);
          const old = new Date(Date.now() - 3600_000);
          await utimes(f, old, old);
          const bad = await checkAotArtifactArch(tmp);
          buf.writeUInt16LE(0xb7, 18); // aarch64
          await writeFile(f, buf);
          const good = await checkAotArtifactArch(tmp);
          push('B44', 'AOT 架构检查必须覆盖陈旧的 x86-64 app.so（增量构建复用旧产物也要红）；aarch64 才放行',
            bad.ok === false && bad.bad?.length === 1 && /x86-64/.test(bad.bad[0].detail)
            && good.ok === true,
            JSON.stringify({ bad: bad.bad?.map((b) => b.detail), good: good.ok }));
        } finally {
          await rm(tmp, { recursive: true, force: true }).catch(() => {});
        }
      }
      push('B45', 'AGC 登录中止时 nextAction 不得指向 parse_errors，必须指向签名配置/--no-codesign（负向：真实编译失败仍走 parse_errors）',
        /--no-codesign/.test(agcNext.hint)
        && !/parse_errors/.test(agcNext.hint)
        && /parse_errors/.test(compileNext.hint),
        JSON.stringify({ agcNext: agcNext.hint, compileNext: compileNext.hint }));
    }

    // B20 负向：没有 Contents 段的路径不许猜，返回 null
    {
      const got = deriveStudioSdkHome('/usr/local/bin/ohpm');
      push('B20', '无 Contents 段的工具路径必须返回 null（不猜）', got === null, String(got));
    }

    // B47 --target-platform 白名单：只认 ohos-arm64 / ohos-x64
    {
      const okArm = normalizeTargetPlatform('ohos-arm64');
      const okX64 = normalizeTargetPlatform('ohos-x64');
      const okEmpty = normalizeTargetPlatform(null);
      const bad = ['ohos-arm64" & whoami & rem "', 'ohos-arm32', '../x', 'ohos-arm64 '];
      let rejected = 0;
      let lastErr = '';
      for (const v of bad) {
        try { normalizeTargetPlatform(v); } catch (e) { rejected += 1; lastErr = e.message; }
      }
      push('B47', '--target-platform 仅接受 ohos-arm64/ohos-x64；注入串、未知平台与尾随空格必须拒绝（负向）',
        okArm === 'ohos-arm64' && okX64 === 'ohos-x64' && okEmpty === null && rejected === bad.length,
        JSON.stringify({ okArm, okX64, okEmpty, rejected, lastErr }));
    }

    const failed = results.filter((r) => !r.pass);
    await emit({
      schema: 'flutter-ohos-expert/build-selftest@1',
      ok: failed.length === 0,
      total: results.length,
      pass: results.length - failed.length,
      fail: failed.length,
      failures: failed.map((r) => r.assertion),
      results,
    }, { exitCode: failed.length === 0 ? 0 : 1 });
    return;
  }

  const args = parseArgs();
  const projectDir = path.resolve(args.project ?? '.');
  const outDir = path.resolve(args.out ?? path.join(projectDir, '.flutter-ohos'));
  const mode = args.mode ?? 'release';
  const targetPlatform = normalizeTargetPlatform(args['target-platform'] ?? null);
  // ★ P-238：显式 Dart 入口。相对路径按**工程根**解析（与 flutter -t 的语义一致）。
  const dartEntrypointArg = args['dart-entrypoint'] ? String(args['dart-entrypoint']) : null;
  const dartEntrypoint = dartEntrypointArg
    ? (path.isAbsolute(dartEntrypointArg) ? dartEntrypointArg : path.join(projectDir, dartEntrypointArg))
    : null;
  const dryRun = args['dry-run'] === true;
  const noCodesign = args['no-codesign'] === true;
  const only = args.only ? String(args.only).split(',').map((s) => s.trim().toUpperCase()) : null;

  // P-242：Flutter module 的平台目录是 `.ohos/`，不能硬编码 `ohos/`
  const platform = await resolveOhosPlatformDir(projectDir);
  const ohosDir = platform.dir;
  const paths = { project: projectDir, ohos: ohosDir };

  const report = new ProbeReport({
    schema: 'flutter-ohos-expert/build@1',
    project: projectDir,
    mode,
    targetPlatform,
    dartEntrypoint,
    noCodesign,
    dryRun,
  });

  // ── 前置：flutter / ohpm 是否可用 ──
  // 这里不用 doctors 的完整探测，只要"能不能跑"。完整探测是阶段 1 的事。
  //
  // ★ 字段名易错（同类事故第二次）：resolveFlutter 返回 `{ path, sdkRoot, source }`，
  //   **不是** `{ command }`；resolveTool 返回 `{ command, ... }`。
  //   第一版统一写成 `.command`，导致 flutter 恒判"未解析"、实际用的是系统默认 flutter，
  //   而系统默认的那个很可能不是 oh-flutter 分叉 —— 构建会以一个毫不相关的错失败。
  //   两个函数的返回形状不同，这里分开取。
  const flutterRes = await resolveFlutter({ cwd: projectDir });
  const flutterCmd = flutterRes?.path ?? 'flutter';
  const ohpmRes = await resolveTool('ohpm', { cwd: projectDir });
  const ohpmCmd = ohpmRes?.command ?? null;

  // ── 构建用 SDK home（实跑 l1_ollama 撞出）：hvigor 靠 DEVECO_SDK_HOME 定位 SDK，
  //   环境变量缺失报 00303217；指向非配套 SDK 报 00303312。优先级：
  //   ① 已设且有效的 DEVECO_SDK_HOME ② ohpm 同源反推的 DevEco SDK ③ 兜底不设
  const sdkHomeValid = async (p) => Boolean(p) && (
    await isFile(path.join(p, 'default', 'sdk-pkg.json'))
    || await isFile(path.join(p, 'default', 'oh-uni-package.json'))
  );
  let buildSdkHome = null;
  let buildSdkHomeSource = null;
  if (await sdkHomeValid(process.env.DEVECO_SDK_HOME)) {
    buildSdkHome = process.env.DEVECO_SDK_HOME;
    buildSdkHomeSource = 'env:DEVECO_SDK_HOME';
  } else {
    const studioHome = deriveStudioSdkHome(ohpmCmd);
    if (await sdkHomeValid(studioHome)) {
      buildSdkHome = studioHome;
      buildSdkHomeSource = 'ohpm 同源反推';
    }
  }

  // ★ Linux/WSL：`flutter build hap` 不经过 resolveTool，它按 PATH 直接 spawn hvigorw。
  //   WSL 的 PATH 里通常先命中 Windows DevEco 的 hvigorw（实测 6.26.8），
  //   对本机 command-line-tools SDK（26.0.1）报 hvigor 00303312，构建必失败。
  //   这里把「确实含 hvigorw 的原生 bin 目录」前置到子进程 PATH，用户不必先改 shell 配置。
  const cliPath = await linuxCliPathEnv({ sdkRoot: buildSdkHome ?? undefined });
  const baseRunEnv = {
    ...(buildSdkHome ? { DEVECO_SDK_HOME: buildSdkHome } : {}),
    ...cliPath.env,
  };

  const ctx = {
    mode,
    targetPlatform,
    dartEntrypoint,
    noCodesign,
    project: projectDir,
    ohos: ohosDir,
    buildSdkHome,
    cliPath,
    tools: { flutter: flutterCmd, ohpm: ohpmCmd },
  };

  report.meta.tools = {
    flutter: {
      command: flutterCmd,
      resolved: Boolean(flutterRes?.path),
      source: flutterRes?.source ?? null,
    },
    ohpm: { command: ohpmCmd, resolved: Boolean(ohpmCmd) },
  };
  report.meta.buildSdkHome = buildSdkHome
    ? { path: buildSdkHome, source: buildSdkHomeSource }
    : { path: null, source: null, note: '未解析到有效 SDK home，依赖外部已设环境变量' };
  report.meta.cliPath = { changed: cliPath.changed, dir: cliPath.dir, reason: cliPath.reason };

  if (!(await isDir(ohosDir))) {
    await emit({
      schema: 'flutter-ohos-expert/build@1',
      ok: false,
      error: `找不到 ${ohosDir}。先跑阶段 2′：node scripts/patch_ohos.mjs --project ${projectDir}`,
      project: projectDir,
    }, { exitCode: 2 });
    return;
  }

  // ── S4 前置：显式入口存在性 ──
  // 传错 -t 时 flutter 的报错是 "Target file ... was not found" 之外还可能是
  // 更早的 "No pubspec.yaml" 类误导信息；这里先给出可复核的候选清单。
  if (dartEntrypoint && !dryRun && !(await isFile(dartEntrypoint))) {
    const candidates = [];
    const entriesRoot = path.join(projectDir, 'lib', 'entrypoints');
    if (await isDir(entriesRoot)) {
      let subs = [];
      try { subs = await readdirNames(entriesRoot); } catch { subs = []; }
      for (const d of subs) {
        let files = [];
        try { files = await readdirNames(path.join(entriesRoot, d)); } catch { files = []; }
        for (const f of files) {
          if (f.endsWith('.dart')) candidates.push(`lib/entrypoints/${d}/${f}`);
        }
      }
    }
    await emit({
      schema: 'flutter-ohos-expert/build@1',
      ok: false,
      error: `--dart-entrypoint 指向的文件不存在：${dartEntrypoint}`,
      project: projectDir,
      dartEntrypoint,
      evidence: {
        resolved: dartEntrypoint,
        exists: false,
        candidates: candidates.sort(),
      },
      nextActions: [
        candidates.length
          ? `可用的入口（按项目结构扫描得到）：${candidates.sort().join(', ')}`
          : '该项目 lib/entrypoints/ 下没有扫描到入口；确认应传哪个 -t',
      ],
    }, { exitCode: 2 });
    return;
  }

  // flutter --version 全文留证：Gate 4 要求第三方能复现同样的数字
  const verRun = await run(flutterCmd, ['--version'], { cwd: projectDir, timeoutMs: 60_000 });
  report.meta.flutterVersion = verRun.stdout.trim() || verRun.stderr.trim() || '(取不到)';

  // SDK 版本也留证（compatibleSdkVersion 的取值源自它）
  const sdk = await resolveSdkRoot({ cwd: projectDir });
  report.meta.sdk = {
    root: sdk.resolved ?? null,
    hitLayer: sdk.hitLayer ?? null,
  };

  const stepResults = [];
  const hapArtifacts = [];
  /** ★ P-234：S1 撤掉的注入适配包（含求解冲突原文与 pubspec 行号），进 build.json。 */
  const adapterDrops = [];

  // ── S0 文件锁预检（HarmonyOS PC 真机实测）──
  // /tmp（hmfs）上 flock 返回 errno=13，而 flutter_tools 的 runLocked() 对
  // FileSystemException **每 50ms 重试、永不超时**：pub get / build hap 永久挂在
  // "Waiting for another flutter command to release the Swift Package Manager lock..."。
  // 这一步把"工程放在不支持的卷上"从 15 分钟静默挂起变成 1 秒内的带修法失败。
  const dartBin = flutterRes?.sdkRoot
    ? path.join(flutterRes.sdkRoot, 'bin', 'cache', 'dart-sdk', 'bin', 'dart')
    : null;
  const lockProbe = await probeFileLock({ dartBin, dir: outDir });
  report.meta.fileLockProbe = {
    ok: lockProbe.ok,
    detail: lockProbe.detail,
    probedDir: outDir,
    dart: dartBin,
  };
  if (lockProbe.ok === false && !dryRun) {
    const blocked = report.add({
      id: 'S0', cls: 'build', title: '工程目录文件锁预检（flock）',
      status: 'fail', critical: true, detail: lockProbe.detail, evidence: lockProbe.evidence,
      nextActions: [
        '把工程迁到支持文件锁的卷（如 ~/projects/<工程>）后重跑；不要放在 /tmp 这类受限挂载点',
        '重跑本脚本确认 S0 转为 pass（evidence 里应出现 LOCK_OK）',
      ],
    });
    stepResults.push({ id: 'S0', name: blocked.title, status: 'fail', detail: blocked.detail });
    stepResults.push({
      id: 'STOP', name: '(中止)', status: 'skip',
      detail: 'S0 失败：此卷上构建会永久挂起在 SwiftPM 文件锁重试里，先换卷再重跑',
    });
  }

  // ★ 注意：only 列表在解析时已统一 toUpperCase，比较时 step.id 也必须 toUpperCase，
  //   否则 'S2b' 这类混合大小写 id 永远匹配不上（实测踩过：--only S2b 全部被判"未在列表中"）。
  const stepsToRun = lockProbe.ok === false && !dryRun ? [] : STEPS;
  for (const step of stepsToRun) {
    if (only && !only.includes(step.id.toUpperCase())) {
      stepResults.push({ id: step.id, name: step.name, status: 'skip', detail: '未在 --only 列表中' });
      continue;
    }

    // 内部步骤直接内联处理
    if (step.stage === 'internal') {
      // ★ dry-run 也要跳过内部检查，否则预演会必然报失败：
      //   内部检查读的是"上一步的产物"（har、hap），dry-run 根本没跑构建，
      //   产物必然不存在，于是 S2/S5 全红 —— 预演输出的全是假失败信号。
      //   预演的目的只是让人看清"会按什么顺序跑哪些命令"，不该产出任何结论。
      if (dryRun) {
        const r = report.add({
          id: step.id, cls: 'build', title: step.name,
          status: 'skip', critical: false,
          detail: 'dry-run：跳过产物检查（产物由前置命令生成，预演时必然不存在）',
        });
        stepResults.push({ id: step.id, name: step.name, status: 'skip', detail: r.detail });
        continue;
      }

      const r = await report.guarded(step.id, 'build', step.name, async () => {
        if (step.id === 'S1b') {
          // 干净 clone 的工程里，*.g.dart / *.freezed.dart 等 codegen 产物通常不入库；
          // `flutter pub get` 不会生成它们，S4 会报 part 文件缺失。
          // 判据：lib/ 下 `part 'x';` 指向的文件是否存在 —— 缺了就必须先跑 build_runner。
          const scan = await findMissingGeneratedParts(projectDir);
          let hasBuildRunner = false;
          const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
          if (await isFile(cfgPath)) {
            try {
              const map = parsePackageConfigMap(await readText(cfgPath), path.dirname(cfgPath));
              hasBuildRunner = map.has('build_runner');
            } catch { hasBuildRunner = false; }
          }
          if (!hasBuildRunner) {
            const pubText = await readText(path.join(projectDir, 'pubspec.yaml'));
            hasBuildRunner = /^\s*build_runner\s*:/m.test(pubText);
          }
          const decided = decideCodegen({ hasBuildRunner, missing: scan.missing });
          report.meta.codegen = {
            scanned: scan.scanned,
            parts: scan.parts,
            missing: scan.missing.slice(0, 20),
            missingCount: scan.missing.length,
            hasBuildRunner,
            action: decided.action,
          };
          if (decided.action === 'skip') {
            // 扫过了、确认没有缺失 —— 这是"检查通过"，不是"没检查"。
            // 返回 skip 会被 gate 当成 criticalSkipped 关闸（干净工程反而过不了）。
            return { status: 'pass', detail: decided.detail, evidence: scan.evidence };
          }
          if (decided.action === 'fail') {
            return {
              status: 'fail',
              critical: true,
              detail: decided.detail,
              evidence: [
                scan.evidence,
                ...scan.missing.slice(0, 10).map((m) => `${m.owner} -> ${m.part}`),
                '修法：在 pubspec.yaml 的 dev_dependencies 加 build_runner（并保留对应 generator），或提交生成文件',
              ].join('\n'),
            };
          }
          if (!dartBin || !(await isFile(dartBin))) {
            return {
              status: 'fail',
              critical: true,
              detail: '缺 part 文件且找不到 dart 可执行文件，无法跑 build_runner',
              evidence: `dartBin=${dartBin ?? '(null)'}`,
            };
          }
          const started = Date.now();
          const cr = await run(dartBin, ['run', 'build_runner', 'build', '--delete-conflicting-outputs'], {
            cwd: projectDir,
            timeoutMs: CODEGEN_TIMEOUT_MS,
            env: baseRunEnv,
          });
          const after = await findMissingGeneratedParts(projectDir);
          const tail = String(cr.stdout || cr.stderr || '').trim().split(/\r?\n/).slice(-5).join('\n');
          const evidence = [
            '$ dart run build_runner build --delete-conflicting-outputs',
            `exit=${cr.code ?? '?'}${cr.timedOut ? ' (timeout)' : ''} 耗时=${Date.now() - started}ms`,
            `before: ${scan.evidence}`,
            `after:  ${after.evidence}`,
            tail,
          ].join('\n');
          if (!cr.ok || after.missing.length > 0) {
            return {
              status: 'fail',
              critical: true,
              detail: `codegen 未完成：仍缺 ${after.missing.length} 个 part 文件（exit=${cr.code ?? '?'}）`,
              evidence,
            };
          }
          return {
            status: 'pass',
            detail: `codegen 完成：补齐 ${scan.missing.length} 个 part 文件`,
            evidence,
          };
        }

        if (step.id === 'S2') {
          const harDir = path.join(ohosDir, 'har');
          const candidates = ['flutter.har', 'flutter_embedding.har', 'arm64_v8a_debug.har', 'arm64_v8a_release.har'];
          const found = [];
          for (const c of candidates) {
            const p = path.join(harDir, c);
            if (await isFile(p)) found.push({ name: c, ...(await checkHarReadable(p)) });
          }

          // ★ 布局因 SDK 版本而异，必须两条路都认：
          //   (a) 旧版：flutter 工具把 har 复制到 ohos/har/ 下（上面已查）
          //   (b) 新版（本机 SDK 实测）：不落 ohos/har/，而是由 ohpm 解析成模块目录
          //         ohos/oh_modules/.ohpm/@ohos+flutter_ohos@<hash>/oh_modules/@ohos/flutter_ohos
          //       再由 ohos/entry/oh_modules/@ohos/flutter_ohos 软链过去。
          //   第一版只查 (a)，于是在一个**构建完全成功**的工程上报
          //   "ohos/har/ 下没有可用的 har"，把一个已经通过的阶段判成失败。
          //   判据：该目录是不是真的 har 模块 —— oh-package.json5 与 src 都在。
          const moduleHits = [];
          const scanRoots = [
            path.join(ohosDir, 'oh_modules', '.ohpm'),
            path.join(ohosDir, 'oh_modules', '@ohos'),
            path.join(ohosDir, 'entry', 'oh_modules', '@ohos'),
          ];
          for (const root of scanRoots) {
            let names = [];
            try { names = await readdirNames(root); } catch { continue; }
            for (const n of names) {
              // 既覆盖 .ohpm 里的 @ohos+flutter_ohos@hash，也覆盖普通 @ohos 下的 flutter_ohos
              if (!/^@?ohos\+flutter_ohos@/.test(n) && n !== 'flutter_ohos') continue;
              const dir = path.join(root, n);
              const inner = n === 'flutter_ohos'
                ? dir
                : path.join(dir, 'oh_modules', '@ohos', 'flutter_ohos');
              const hasPkg = await isFile(path.join(inner, 'oh-package.json5'));
              const hasSrc = await isDir(path.join(inner, 'src'));
              if (hasPkg && hasSrc) moduleHits.push(inner);
            }
          }

          const harJudged = judgeHarPresence({ found, moduleHits });
          if (harJudged.status === 'skip') {
            // ★ 2026-11-30 干净 clone 实测：首次构建前 har 由 `flutter build hap` 在 S4
            //   的构建期归集，pub get 不会产出；此时 S2 必然什么都找不到。
            //   旧逻辑直接判 fail，会让"从没构建过的干净工程"永远过不了 S2 ——
            //   而它本来的职责是"已有 har 时必须可解析"，不是"必须已经构建过"。
            //   缺 har 不阻断；har 存在但不可解析、或 ohpm 模块残缺仍然判 fail（见下）。
            return {
              status: 'skip',
              critical: true,
              detail: '首次构建：ohos/har 与 ohpm 模块均未生成（由 S4 构建期归集），preflight 顺延；已有 har 但不可解析时仍会 fail',
              evidence: `已查目录：${harDir}；${scanRoots.join('；')}`,
            };
          }
          const bad = harJudged.bad;
          const parts = [];
          if (found.length) parts.push(`${found.length} 个 har：${found.map((f) => `${f.name}(${f.entries} 项)`).join('、')}`);
          if (moduleHits.length) parts.push(`ohpm 模块：${moduleHits.map((m) => path.relative(ohosDir, m)).join('、')}`);
          return {
            status: bad.length === 0 ? 'pass' : 'fail',
            critical: true,
            detail: `${parts.join('；')}${bad.length ? `；${bad.length} 个 har 不可解析` : ''}`,
            evidence: [
              bad.map((b) => `${b.name}: ${b.detail}`).join('\n'),
              moduleHits.length ? `har 模块含 oh-package.json5 + src，可被 hvigor 解析` : '',
            ].filter(Boolean).join('\n'),
          };
        }

        if (step.id === 'S2b') {
          const zlib = (await import('node:zlib')).default;
          const problems = [];
          const notes = [];

          // ① 工程折算 API
          const profileText = await readText(path.join(ohosDir, 'build-profile.json5'));
          const profMatch = profileText?.match(/"compatibleSdkVersion"\s*:\s*"([^"]+)"/);
          const projectApi = profMatch ? extractApiNumber(profMatch[1]) : null;
          if (!profMatch) {
            notes.push(`ohos/build-profile.json5 里没读到 compatibleSdkVersion，SDK 版本比对跳过`);
          }

          // ② 本地 *_ohos 插件包扫描：har 依赖存在性 + har 路径收集（供版本比对）
          //    插件包的 flutter.har 与根 har 一样声明了 compatibleSdkVersion，
          //    一样能把构建炸掉 —— 候选必须两处都收。
          //
          //    ★ 根提供者判定（两项证据都要，缺一不算）：
          //      ① 工程根的 ohos/har/flutter.har 存在 —— 文件层面的提供者；
          //      ② ohpm 缓存里有 @ohos+flutter_ohos@<hash>= —— 证明 ohpm 确实是从本地
          //         file: 装入的（带 hash 的键名只在本地文件依赖上出现）。
          //      只有①没有②时，可能只是文件躺在那里没被装，不能拿它给插件豁免。
          const ohpmFlutterHar = await findOhpmFlutterHarInstall(ohosDir);
          const rootHarPresent = await isFile(path.join(ohosDir, 'har', 'flutter.har'));
          const rootProvider = rootHarPresent && Boolean(ohpmFlutterHar);
          const pluginHarPaths = [];
          const cfgRaw = await readText(path.join(projectDir, '.dart_tool', 'package_config.json'));
          if (cfgRaw) {
            const { resolveLocalOhosPackages } = await import('./audit_ohos_plugins.mjs');
            const pkgList = resolveLocalOhosPackages(cfgRaw, path.join(projectDir, '.dart_tool'));
            const entries = [];
            const implicitEntries = [];
            for (const pkg of pkgList) {
              const ohPkgPath = path.join(pkg.dir, 'ohos', 'oh-package.json5');
              const ohPkg = await readText(ohPkgPath);
              if (!ohPkg) continue;
              // P-27：ArkTS 源码引用了 @ohos/flutter_ohos 却没在 oh-package 声明依赖。
              const declaredFlutterHar = flutterHarDependency(ohPkg);
              const declaresDep = declaredFlutterHar !== null;
              const etsDir = path.join(pkg.dir, 'ohos', 'src', 'main', 'ets');
              let importsFlutterOhos = false;
              if (await isDir(etsDir)) {
                const etsFiles = await walk(etsDir, { filter: (p) => p.endsWith('.ets') });
                const etsPairs = await Promise.all(etsFiles.map(async (p) => ({
                  plugin: pkg.name,
                  file: path.relative(pkg.dir, p).split(path.sep).join('/'),
                  source: (await readText(p)) ?? '',
                })));
                importsFlutterOhos = etsPairs.some((x) => importsFlutterHar(x.source));
                // 第九轮（P-31/P-32）：arkTS 回复契约风险在 S4 之前显式列出，
                // 不拉闸门，但必须由 E2E 负向/超时用例去证实或证伪。
                for (const r of findUnsafeMethodChannelHandlers(etsPairs)) {
                  notes.push(`⚠ ${r.plugin} 的 ${r.file}：${r.kind} —— ${r.detail}`
                    + '（P-31/P-32，交由 E2E 用例证实）');
                }
              }
              implicitEntries.push({ plugin: pkg.name, declaresDep, importsFlutterOhos });
              // P-28：接线时按目录名裁掉 test/ 会连 lib/test/ 下的生产源码一起删掉。
              // 在 S4 编译之前把 lib 下相对 import/part 的目标文件逐个核对一遍。
              const libDir = path.join(pkg.dir, 'lib');
              if (await isDir(libDir)) {
                const dartFiles = await walk(libDir, { filter: (p) => p.endsWith('.dart') });
                const relOf = (p) => path.relative(pkg.dir, p).split(path.sep).join('/');
                const available = dartFiles.map(relOf);
                const pairs = await Promise.all(dartFiles.map(async (p) => ({
                  file: relOf(p), source: (await readText(p)) ?? '',
                })));
                for (const x of findMissingRelativeDartImports(pairs, available)) {
                  problems.push(`${pkg.name} 的 ${x.file} 引用了不存在的 ${x.target}`
                    + ' —— 多半是接线时按目录名裁掉了 lib/ 下的生产源码子目录（P-28）');
                }
              }
              if (/^file:.*\.har$/i.test(declaredFlutterHar ?? '')) {
                const spec = declaredFlutterHar;
                const harPath = path.resolve(path.dirname(ohPkgPath), spec.slice('file:'.length));
                const harExists = await isFile(harPath);
                entries.push({ plugin: pkg.name, spec, harPath, harExists });
                if (harExists) pluginHarPaths.push(harPath);
              }
            }
            const harJudgement = judgePluginHarDeps(entries, { rootProvider, rootHarPresent });
            problems.push(...harJudgement.filter((x) => x.severity === 'fatal').map((x) => x.detail));
            const harNotes = harJudgement.filter((x) => x.severity === 'note');
            const harPending = harJudgement.filter((x) => x.severity === 'pending');
            if (harNotes.length > 0) {
              notes.push(...harNotes.map((x) => `⚠ ${x.detail}`));
              notes.push(`根提供者已生效：ohos/har/flutter.har + ohpm 本地装入 ${ohpmFlutterHar}`
                + '（各插件共享该 har，不需要各自再带一份）');
            }
            if (harPending.length > 0) {
              notes.push(...harPending.map((x) => `⚠ ${x.detail}`));
              notes.push(`根 har 已就位但 ohpm 尚未本地装入（首次构建的正常时序）：`
                + `${harPending.length} 个插件的 har 依赖待 S3 ohpm install 证实`);
            }
            if (entries.length === 0) {
              notes.push('本地 *_ohos 包没有 file: 引用的 har 依赖，存在性检查跳过');
            } else {
              notes.push(`检查了 ${entries.length} 个插件 har 依赖：${entries.map((e) => `${e.plugin}(${e.harExists ? '存在' : '缺失'})`).join('、')}`);
            }
            const implicit = findImplicitFlutterOhosDeps(implicitEntries);
            if (implicit.length > 0) {
              notes.push(`⚠ ${implicit.length} 个插件的 ArkTS import @ohos/flutter_ohos 但 `
                + `oh-package.json5 未声明依赖（${implicit.join('、')}）：本次靠工程级 `
                + 'oh_modules 透传编译通过，换工程结构/独立发布会找不到模块（P-27）');
            }
          } else {
            notes.push('没有 .dart_tool/package_config.json，插件 har 依赖检查跳过');
          }

          // ③ 嵌入层 har 的 compatibleSdkVersion 比对（根 har + 插件包 har）
          //    har 是 gzip tar：gunzip 后目标 oh-package 内容以明文嵌在流里，直接抠值。
          const harCandidates = [];
          const harDir = path.join(ohosDir, 'har');
          for (const name of ['flutter.har', 'flutter_embedding_release.har', 'flutter_embedding_debug.har']) {
            const p = path.join(harDir, name);
            if (await isFile(p)) harCandidates.push(p);
          }
          harCandidates.push(...pluginHarPaths.filter((p) => !harCandidates.includes(p)));
          let sdkChecked = 0;
          for (const harPath of harCandidates) {
            try {
              const gz = await (await import('node:fs/promises')).readFile(harPath);
              const tarText = zlib.gunzipSync(gz).toString('latin1');
              const harApi = extractHarSdkApi(tarText);
              if (harApi == null) continue;
              sdkChecked += 1;
              const judged = judgeSdkCompatibility(projectApi, harApi, {
                harLabel: path.relative(projectDir, harPath),
              });
              if (!judged.ok) problems.push(judged.detail);
            } catch (e) {
              notes.push(`${path.relative(projectDir, harPath)} 无法 gunzip（${e.message.slice(0, 60)}），版本比对跳过`);
            }
          }
          if (harCandidates.length === 0) {
            notes.push('本地没有任何 har（首次构建时尚未由工具链复制），SDK 版本比对跳过');
          } else if (sdkChecked === 0) {
            notes.push(`${harCandidates.length} 个 har 里都抠不到 compatibleSdkVersion，版本比对跳过`);
          }

          // ④ 声明 SDK 上限 vs 实际 Dart 版本（预测源码级 API 移除）
          //    pub get 不校验根工程自身的 SDK 上限，于是 <3.0.0 的工程能在 Dart 3.13 上
          //    解析并进入构建，直到 S4 才因已移除 API（DecoderCallback 等）炸。提前预警。
          {
            const pubText = await readText(path.join(projectDir, 'pubspec.yaml'));
            const upper = parseSdkUpperBound(pubText);
            const actual = parseDartVersion(report.meta.flutterVersion);
            const j = judgeDeclaredSdkVsActual(upper, actual);
            if (j.warn) {
              // 这是"几乎必然 S4 失败"的强信号：归为 problem（critical），
              // 但明确说清"需人工改源码"，不暗示工具链能自修。
              problems.push(j.detail);
              notes.push('★ 声明 SDK 上限远低于实际 Dart 版本：源码大概率用到已移除 API（见上方 problem）');
            } else {
              notes.push(j.detail);
            }
          }

          if (problems.length > 0) {
            return {
              status: 'fail',
              critical: true,
              detail: `预检发现 ${problems.length} 个必炸问题（S4 之前拦下）：${problems.join(' | ')}`,
              evidence: problems.join('\n') + '\n' + notes.join('\n'),
            };
          }
          return {
            status: 'pass',
            detail: `预检通过${notes.length ? '：' + notes.join('；') : ''}`,
            evidence: notes.join('\n') || '(无候选检查项)',
          };
        }

        if (step.id === 'S5') {
          const found = await findHapArtifacts(
            // P-243：module 的 hvigor 输出在 `.ohos/build/...`，兜底扫描两种平台目录
            [ohosDir, path.join(projectDir, 'ohos'), path.join(projectDir, '.ohos'), path.join(projectDir, 'build')],
            projectDir,
          );
          for (const f of found) f.bytes = await sizeOf(f.path);
          const judged = judgeHapArtifacts(found);
          if (found.length > 0) hapArtifacts.push(...found);
          return judged;
        }

        if (step.id === 'S6') {
          if (hapArtifacts.length === 0) {
            return { status: 'skip', detail: 'S5 没产出可校验的文件' };
          }
          // hap 是 zip，用 unzip -l 列内容。签名过的能列出更多条目。
          const r2 = await run('unzip', ['-l', hapArtifacts[0].path], { timeoutMs: 30_000 });
          const entries = (r2.stdout.match(/^\s+\d+\s+/gm) ?? []).length;
          return {
            status: r2.ok ? 'pass' : 'warn',
            critical: false,
            detail: r2.ok ? `可解析，${entries} 个条目` : `unzip 失败（exit=${r2.code}）—— 产物可能损坏`,
            evidence: evidenceFromRun(r2, { maxLines: 8 }),
          };
        }

        if (step.id === 'S7') {
          const outPath = path.join(outDir, ARTIFACTS.buildResult ?? 'build-result.json');
          await ensureDir(outDir);
          await writeJson(outPath, {
            schema: 'flutter-ohos-expert/build-artifacts@1',
            generatedAt: new Date().toISOString(),
            project: projectDir,
            mode,
            flutterVersion: report.meta.flutterVersion,
            sdk: report.meta.sdk,
            hapArtifacts,
          });
          return {
            status: 'pass',
            detail: `产物清单写入 ${path.relative(projectDir, outPath)}`,
            evidence: outPath,
          };
        }

        return { status: 'skip', detail: '未实现的内部步骤' };
      }, { critical: step.critical });
      stepResults.push({ id: step.id, name: step.name, status: r.status, detail: r.detail });
      if (r.status === 'fail' && step.critical) break;
      continue;
    }

    // 外部命令步骤
    const skipReason = step.skipIf?.(ctx);
    if (skipReason) {
      const r = report.add({
        id: step.id, cls: 'build', title: step.name,
        status: 'skip', critical: false, detail: skipReason,
      });
      stepResults.push({ id: step.id, name: step.name, status: 'skip', detail: skipReason });
      continue;
    }

    const cwd = step.cwd(paths);
    const { args: cmdArgs, abortOn } = step.build(ctx);

    if (dryRun) {
      const r = report.add({
        id: step.id, cls: 'build', title: step.name,
        status: 'skip', critical: false,
        detail: `dry-run：将执行 cd ${cwd} && ${ctx.tools[step.stage === 'ohos' ? 'ohpm' : 'flutter']} ${cmdArgs.join(' ')}`,
      });
      stepResults.push({ id: step.id, name: step.name, status: 'skip', detail: r.detail });
      continue;
    }

    const r = await report.guarded(step.id, 'build', step.name, async () => {
      const bin = step.stage === 'ohos' ? ctx.tools.ohpm : ctx.tools.flutter;
      if (!bin) {
        return { status: 'fail', critical: step.critical, detail: `找不到 ${step.stage === 'ohos' ? 'ohpm' : 'flutter'} 可执行文件` };
      }
      const started = Date.now();
      // ★ P-198：S1 前后各取一次 lock / package_config 的 mtime，
      //   用于识别 "exit 0 但依赖图没刷新" 的静默失败。
      const mtimeOf = async (f) => {
        try { return (await (await import('node:fs/promises')).stat(f)).mtimeMs; } catch { return null; }
      };
      const lockPath = path.join(cwd, 'pubspec.lock');
      const cfgPath = path.join(cwd, '.dart_tool', 'package_config.json');
      const stamps = step.id === 'S1'
        ? { lockBefore: await mtimeOf(lockPath), cfgBefore: await mtimeOf(cfgPath) }
        : null;

      const runEnv = baseRunEnv;
      // S1 的在线阶段用较短上限（镜像源挂起时不必烧完整份构建预算），
      // 只有在本地已有 package_config 时才这么做 —— 冷缓存必须给足时间下载。
      const warmCache = step.id === 'S1' && typeof stamps?.cfgBefore === 'number';
      // 在线 pub get 因网络/超时失败时回退 `--offline`（缓存在本地的工程秒级完成）。
      // 回退是否成立由纯函数判定，reason 原样进 evidence。
      // 抽成函数是因为 P-234 撤掉注入行之后要重新求解一次（见下）。
      const pubGetOnce = async () => {
        const online = await run(bin, cmdArgs, {
          cwd,
          timeoutMs: warmCache ? PUB_GET_TIMEOUT_MS : BUILD_TIMEOUT_MS,
          env: runEnv,
          abortOn,
        });
        if (step.id !== 'S1') return { rr: online, pubFallback: null };
        const decision = decidePubGetFallback({ result: online, hasPackageConfig: warmCache });
        if (!decision.retry) return { rr: online, pubFallback: null };
        const offline = await run(bin, ['pub', 'get', '--offline'], {
          cwd, timeoutMs: PUB_GET_OFFLINE_TIMEOUT_MS, env: runEnv,
        });
        return { rr: offline, pubFallback: { reason: decision.reason, online, offline } };
      };
      let attemptRes = await pubGetOnce();
      let rr = attemptRes.rr;
      let pubFallback = attemptRes.pubFallback;
      // ★ P-218：S4 的签名网络层瞬态失败允许原样重跑一次（两个回合都留证）。
      let signRetry = null;
      if (step.id === 'S4' && !rr.ok) {
        const decision = decideHapSigningRetry({ result: rr });
        if (decision.retry) {
          const first = rr;
          rr = await run(bin, cmdArgs, { cwd, timeoutMs: BUILD_TIMEOUT_MS, env: runEnv, abortOn });
          signRetry = { reason: decision.reason, first, second: rr };
        }
      }
      const dur = Date.now() - started;

      // ★ P-198：S1 的通过条件不是 exit 0，而是依赖图真的刷新了。
      //   静默失败时必须回查 `flutter pub deps`，把真实的求解冲突贴进证据，
      //   否则调用方只能看到下游的编译错误，永远找不到根因。
      if (step.id === 'S1') {
        const pubspecPath = path.join(cwd, 'pubspec.yaml');
        // ★ P-199：冲突是否由阶段 2′ 注入的适配包引入 —— 读 scaffold 报告里的注入清单
        let injected = [];
        const scaffoldRaw = await readText(path.join(projectDir, '.flutter-ohos', 'scaffold-report.json'));
        if (scaffoldRaw) {
          try {
            const sc = JSON.parse(scaffoldRaw);
            const texts = (sc.steps ?? []).map((x) => String(x?.detail ?? '')).join('\n');
            injected = [...new Set((texts.match(/[a-z0-9_]+_ohos|image_picker_harmonyos/g) ?? []))];
          } catch { /* 报告损坏时不做归因，不影响失败结论 */ }
        }
        for (;;) {
          const judged = judgePubGetOutcome({
            ok: rr.ok,
            output: `${rr.stdout ?? ''}\n${rr.stderr ?? ''}`,
            lockBefore: stamps.lockBefore,
            lockAfter: await mtimeOf(lockPath),
            cfgBefore: stamps.cfgBefore,
            cfgAfter: await mtimeOf(cfgPath),
          });
          if (judged.ok) break;
          // 输出里已经带着求解失败原文时直接用；只有"完全静默"才值得再跑一次 pub deps 回查
          // （pub deps 会重新求解，耗时可达数分钟）。
          let solveDetail = judged.solverText || '';
          let solveSource = solveDetail ? 'pub get 输出' : '';
          if (!solveDetail && judged.silent && !judged.explicitFailure) {
            const depsRun = await run(bin, ['pub', 'deps', '--json'], {
              cwd, timeoutMs: 180_000, env: baseRunEnv,
            });
            solveDetail = (depsRun.stderr || depsRun.stdout || '').trim().slice(0, 1200);
            solveSource = 'flutter pub deps';
          }
          const attr = attributeSolverConflict({ solverText: solveDetail, injected });
          const plan = planAdapterDrop({
            solverText: solveDetail, injected, dropped: adapterDrops.map((d) => d.package),
          });
          const atLimit = Boolean(plan.drop) && adapterDrops.length >= MAX_ADAPTER_DROPS;
          if (!plan.drop || atLimit) {
            return {
              status: 'fail',
              critical: true,
              detail: judged.detail
                + (solveDetail ? ` 真实原因（${solveSource}）：${solveDetail.split('\n').slice(-3).join(' ')}` : '')
                + (attr.detail ? ` ${attr.detail}` : '')
                + (atLimit ? ` 已撤注入 ${adapterDrops.length} 次达上限，不再继续 —— ${plan.reason}` : ''),
              evidence: [
                evidenceFromRun(rr, { maxLines: 20 }),
                pubFallback
                  ? `--- S1 在线失败 → 回退 --offline（${pubFallback.reason}）---\n`
                    + `${evidenceFromRun(pubFallback.online, { maxLines: 6 })}\n${evidenceFromRun(pubFallback.offline, { maxLines: 6 })}`
                  : '',
                solveDetail ? `--- 求解失败原文（${solveSource}） ---\n${solveDetail}` : '',
                attr.attributed ? `--- 注入清单命中 ---\n${attr.injectedHit.join(', ')}\n${attr.pairLine}` : '',
                adapterDrops.length
                  ? `--- 本轮已撤的注入（${adapterDrops.length} 处）---\n`
                    + adapterDrops.map((d) => `${d.package}（第 ${d.round} 轮）：pubspec.yaml 第 ${d.removed.map((x) => x.line).join('/')} 行`).join('\n')
                  : '',
              ].filter(Boolean).join('\n'),
              durationMs: Date.now() - started,
            };
          }
          // ★ P-234：撤掉自己注入的那一行，工程回到上游原状后重解。
          const before = await readText(pubspecPath);
          const removal = removeDependency(before, plan.drop);
          if (removal.removed.length === 0) {
            return {
              status: 'fail',
              critical: true,
              detail: judged.detail
                + ` 求解冲突点名注入包 ${plan.drop}，但 pubspec.yaml 的 dependencies / dependency_overrides 里`
                + '找不到该声明 —— 注入记录与实际文件不一致，先修阶段 2′',
              evidence: [
                evidenceFromRun(rr, { maxLines: 20 }),
                solveDetail ? `--- 求解失败原文（${solveSource}） ---\n${solveDetail}` : '',
                `--- 注入清单 ---\n${injected.join(', ') || '(空)'}`,
              ].filter(Boolean).join('\n'),
              durationMs: Date.now() - started,
            };
          }
          await writeFile(pubspecPath, removal.text, 'utf8');
          adapterDrops.push({
            package: plan.drop,
            round: adapterDrops.length + 1,
            reason: plan.reason,
            solverPair: plan.solverPair,
            removed: removal.removed,
          });
          const retried = await pubGetOnce();
          rr = retried.rr;
          pubFallback = retried.pubFallback;
        }
      }

      // ★ 只截前 40 行 + 后 20 行：全量输出可能几千行，塞进 JSON 会让报告不可读，
      //   但只看开头会漏掉最后的错误汇总（hvigor 的错都在结尾）。
      const keep = (t) => {
        if (!t) return '';
        const ls = t.split(/\r?\n/);
        if (ls.length <= 60) return t;
        return [...ls.slice(0, 40), `... (省略 ${ls.length - 60} 行) ...`, ...ls.slice(-20)].join('\n');
      };

      const aotArch = step.id === 'S4' && rr.ok
    ? await checkAotArtifactArch(projectDir) : null;
      const aotBad = aotArch && aotArch.ok === false;
      const fallbackTrail = pubFallback
        ? `\n--- S1 在线失败 → 回退 --offline（${pubFallback.reason}）---\n`
          + `${evidenceFromRun(pubFallback.online, { maxLines: 6 })}\n${evidenceFromRun(pubFallback.offline, { maxLines: 6 })}`
        : '';
      return {
        status: rr.ok && !aotBad ? 'pass' : 'fail',
        critical: step.critical,
        detail: (aotBad
          ? `AOT 架构不匹配：${aotArch.bad.map((b) => b.detail).join('；')}。构建本身 exit=0，但产物不能在该 ABI 设备上启动；换用与目标架构一致的 gen_snapshot/引擎工件`
          : rr.ok
          ? `exit=0，耗时 ${(dur / 1000).toFixed(1)}s`
          : rr.aborted
            ? `已中止（命中 ${rr.abortReason}）：签名材料不完整时会打开浏览器等 AGC 登录，进程不会自行退出；改用 --no-codesign 仅验证编译，或在 DevEco Studio 配好 signingConfigs`
            : `exit=${rr.code}${rr.timedOut ? '（超时）' : ''}，耗时 ${(dur / 1000).toFixed(1)}s；后续用 parse_errors.mjs 解析`)
          + (pubFallback ? `（在线失败后回退 --offline：${pubFallback.reason}）` : '')
          + (adapterDrops.length
            ? `（撤注入 ${adapterDrops.length} 处：${adapterDrops.map((d) => d.package).join('、')}，`
              + '该能力按无实现降级，见 adapterDrops）'
            : '')
          + (signRetry
            ? `（${signRetry.reason}，原样重跑 1 次后 ${signRetry.second.ok ? '成功' : '仍失败'}）`
            : ''),
        evidence: `${evidenceFromRun(rr, { maxLines: 40 })}\n--- 完整输出尾部 ---\n${keep(rr.stderr || rr.stdout)}${fallbackTrail}`
          + (rr.aborted ? `\n--- 已中止的交互式签名提示 ---\n${rr.abortReason}` : '')
          + (aotArch && !aotArch.skip ? `\n--- AOT 产物架构 ---\n${aotArch.evidence}` : '')
          + (adapterDrops.length
            ? `\n--- P-234 已撤注入（重解后通过）---\n`
              + adapterDrops.map((d) => `- ${d.package}（第 ${d.round} 轮）：${d.reason}\n`
                + `  冲突原文：${d.solverPair}\n`
                + `  删除行：${d.removed.map((x) => `${x.section}:${x.line} ${x.text.trim()}`).join(' | ')}`).join('\n')
            : '')
          + (signRetry
            ? `\n--- S4 首次失败（${signRetry.reason}）→ 原样重跑 ---\n`
              + `${evidenceFromRun(signRetry.first, { maxLines: 8 })}`
            : ''),
        durationMs: dur,
      };
    }, {
      critical: step.critical,
      // 首次构建时 S2 必然 skip（har 由本次构建生成）；S4 成功即证明 har 归集可用。
      substitutes: step.id === 'S4' ? ['S2'] : [],
    });

    stepResults.push({ id: step.id, name: step.name, status: r.status, detail: r.detail });

    // 关键步骤失败就停：继续跑后面的步骤只会产生一串从属错误，把真正的首错埋掉
    if (r.status === 'fail' && step.critical) {
      stepResults.push({
        id: 'STOP', name: '(中止)', status: 'skip',
        detail: `${step.id} 是关键步骤，失败后不再执行后续步骤 —— 从属错误会掩盖首错`,
      });
      break;
    }
  }

  const summary = report.summary();
  const signedOk = hapArtifacts.some((h) => h.signed);
  const signingBlocked = stepResults.some((s) => s.id === 'S4'
    && /AGC 登录|Auto-signing: AGC login/.test(String(s.detail ?? '')));
  const aotArchBlocked = stepResults.some((s) => s.id === 'S4'
    && /^AOT 架构不匹配/.test(String(s.detail ?? '')));
  const next = planNextAction({
    gateOpen: summary.gateOpen,
    signedOk,
    criticalFailed: summary.criticalFailed,
    projectDir,
    buildJsonPath: path.join(outDir, 'build.json'),
    signingBlocked,
    aotArchBlocked,
  });
  const payload = {
    ...report.toJSON(),
    steps: stepResults,
    hapArtifacts,
    adapterDrops,
    gate: {
      id: 'Gate4(build)',
      name: '构建',
      open: summary.gateOpen,
      reason: next.reason
        + (adapterDrops.length
          ? `；已撤注入 ${adapterDrops.length} 处（${adapterDrops.map((d) => d.package).join('、')}）`
            + '：这些插件在 ohos 上按无实现降级，构建可过但对应能力不成立'
          : ''),
      nextAction: next.hint,
      // 产物签名是 eval_report 的 C3 判据；这里只如实透出，不影响构建闸门口径
      signedArtifacts: hapArtifacts.filter((h) => h.signed).length,
      unsignedArtifacts: hapArtifacts.filter((h) => !h.signed).length,
    },
  };

  const outPath = args.output ?? path.join(outDir, 'build.json');
  await ensureDir(path.dirname(outPath));
  await writeJson(outPath, payload);

  await emit(payload, { exitCode: summary.gateOpen ? 0 : 1 });
}

if (isCliEntry(import.meta.url)) mainFn().catch(async (e) => {
  await emit({
    schema: 'flutter-ohos-expert/build@1',
    ok: false,
    error: e?.message ?? String(e),
    stack: e?.stack ?? '',
  }, { exitCode: 2 });
});