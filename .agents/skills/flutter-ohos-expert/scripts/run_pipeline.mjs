#!/usr/bin/env node
/**
 * 一条命令重跑四阶段，产出可复核的 pipeline.json。
 *
 * 为什么必须有这个脚本（而不是把命令贴进文档）：
 *   验收要的是"第三方重跑能复现"，不是"我们跑过一次"。命令贴进文档有三个失效点：
 *   ① 环境变量（flutter 的 bin 目录、DEVECO_SDK_HOME、ohpm/hvigor 的 PATH）漏一个，
 *      失败现象与迁移能力无关，却会被当成本工具链跑不通；
 *   ② 中间产物的落盘位置与文件名靠人记，复核时对不上号；
 *   ③ 每一阶段的 rc / 耗时 / 闸门没有统一记录，回看时分不清"当时到底跑到哪一步"。
 *   这三件事都是确定性的，交给脚本。
 *
 * 它只做编排，不做判定：每一步的判据仍在各阶段脚本里。本脚本产出的
 * pipeline.json 只是"谁跑了、跑成什么样、产物在哪"的可核对账本。
 *
 * 用法：
 *   node scripts/run_pipeline.mjs \
 *     --project benchmarks/_cache/l1_ollama --id l1_ollama \
 *     --results benchmarks/results/l1_ollama-accept-20261110 \
 *     --manifest benchmarks/features/l1_ollama.json \
 *     --sdk-home /Applications/DevEco-Studio.app/Contents/sdk
 */

import path from 'node:path';
import { statSync, unlinkSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  ensureDir,
  isFile,
  isDir,
  parseArgs,
  readJson,
  resolveFlutter,
  normalizeShellEnv,
  resolveSdkRoot,
  resolveTool,
  run,
  unlockDeviceIfLocked,
  writeJson,
} from './shared/utils.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** <repo>/.agents/skills/flutter-ohos-expert/scripts → 上四级是仓库根。 */
const REPO_ROOT = path.resolve(HERE, '../../../..');

/**
 * 阶段表。顺序与 SKILL.md 的流水线一致，不可颠倒。
 *
 * artifacts 里列的是"该阶段应当落盘的产物"。缺失不判失败（有的阶段在特定
 * 输入下合法地不产出），但会写进 missingArtifacts 让人看见 —— 静默缺失
 * 比明确缺失危险得多。
 */
/**
 * 内层 `flutter pub deps` 的超时（scan_project.mjs 的 resolveDeps 用 180s）。
 * ★ 外层 scan 阶段必须严格长于它，否则外层先被杀，内层那条"结构化超时结论"
 *   永远写不出来 —— 实测 l2_pikapika：两者都是 180s，结果 scan 阶段 rc=null、
 *   stdoutBytes=0，项目在账本里退化成"没跑到分型"，而不是"依赖下载超时"。
 *   归因方向错了，下一刀就会切向代码而不是网络。
 */
const SCAN_INNER_PUB_DEPS_TIMEOUT_MS = 180_000;
/** 外层留 120s 余量：内层超时后 scan 还要落 JSON、process 退出。 */
const SCAN_STAGE_TIMEOUT_MS = SCAN_INNER_PUB_DEPS_TIMEOUT_MS + 120_000;

/**
 * 阶段 2 分型（triage）的生态检索最坏耗时估算（P-235 实测）。
 * 30 个原生插件 × 4 个候选名 / 8 并发 × 12s 单请求 ≈ 180s；另有命中后取 pubspec 详情的请求。
 * 旧值 240s 让 120 次串行 curl 直接顶到超时（stdoutBytes=0，看不到任何判定）。
 * 外层 420s = 最坏 180s + 详情余量 120s + JSON/退出余量 120s。
 */
const TRIAGE_PROBE_WORST_CASE_MS = 180_000;
const TRIAGE_STAGE_TIMEOUT_MS = 420_000;

const STAGES = [
  {
    id: 'doctor',
    label: '阶段 1 环境就绪',
    script: 'doctor.mjs',
    timeoutMs: 180_000,
    artifacts: ['doctor.json'],
    argv: (ctx) => ['--project', ctx.projectDir],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'scan',
    label: '阶段 2 形态扫描',
    script: 'scan_project.mjs',
    timeoutMs: SCAN_STAGE_TIMEOUT_MS,
    artifacts: ['project-graph.json'],
    argv: (ctx) => ['--project', ctx.projectDir],
    gateOf: () => null,
  },
  {
    id: 'triage',
    label: '阶段 2 插件分型',
    script: 'triage_plugins.mjs',
    timeoutMs: TRIAGE_STAGE_TIMEOUT_MS,
    artifacts: ['triage.json'],
    argv: (ctx) => ['--graph', ctx.artifactPath('project-graph.json')],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'community',
    label: '阶段 3 前置 社区适配检索（只读）',
    script: 'search_ohos_adaptation.mjs',
    timeoutMs: 600_000,
    artifacts: ['community-adaptation-search.json'],
    // ★ 本阶段**永远只读**：只检索、只出候选与决策问题，不改任何工程文件。
    //   换源必须由操作人员确认后单独跑 apply_community_override.mjs —— 全自动流水线
    //   里绝不允许替人做这个决定（用户明确要求「要先询问操作人员」）。
    //   --offline 时三源标 degraded 但仍产出结构化结果，流水线不会因此中断。
    argv: (ctx) => ['--from-triage', ctx.triagePath, '--out', ctx.ohosStateDir,
      ...(ctx.offline ? ['--offline'] : [])],
    gateOf: () => null, // 只读阶段不设闸门：搜不到适配版是完全合法的结果
  },
  {
    id: 'patch',
    label: '阶段 2′ 脚手架 + T0 依赖注入',
    script: 'patch_ohos.mjs',
    timeoutMs: 420_000,
    // --write 才会真正落盘。默认 dry-run 等于"只报告不干活"，验收场景下没有意义。
    artifacts: ['scaffold-report.json', 'migration-plan-scaffold.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--write',
      ...(ctx.triagePath && isFileSync(ctx.triagePath) ? ['--triage', ctx.triagePath] : [])],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'adapters',
    label: '阶段 3 已实测适配资产安装',
    script: 'apply_adapter_asset.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前：资产写的是插件 ohos/ 实现与 pubspec 的 ohos.pluginClass，
    //   晚于 build 就只能等下一轮，等于"报告里说装了、产物里没有"。
    //   必须在 patch 之后：patch 负责依赖注入与脚手架，资产只覆盖已存在的插件目录。
    artifacts: ['adapter-assets.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--write', '--out', ctx.ohosStateDir],
    // 无匹配资产是合法结果（不是所有工程都用这三个包）；只有哈希不符/版本不符才关门。
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'adapter-assets', open: j.ok } : null),
  },
  {
    id: 'enum-dep',
    label: '阶段 4 修复算子 枚举扩展补丁',
    script: 'patch_enum_dep.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前、patch/adapters 之后：它要把 material_ui / cupertino_ui 这类
    //   做 TargetPlatform 穷尽 switch 的纯 Dart 包 fork 出 ohos 分支，否则 build 的
    //   kernel_snapshot 阶段必然报 not exhaustively matched 'TargetPlatform.ohos'。
    //   默认 dry-run，流水线里必须 --apply 才落盘；无受害者时 ok=true（幂等，不阻塞）。
    //   写 .flutter-ohos/forks + pubspec_overrides.yaml；--include-project 额外补工程 lib/
    //   自己的 TargetPlatform 穷尽 switch（实测 deer 3 处 / proxypin 1 处），只插入 ohos 分支。
    artifacts: [],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply', '--include-project'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'enum-dep', open: j.ok } : null),
  },
  {
    id: 'arkts-api',
    label: '阶段 4 修复算子 ArkTS 接口缺口',
    script: 'patch_arkts_api.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前：插件 ArkTS 实现落后于 @ohos 接口声明时，编译在 ArkTS 阶段就断，
    //   Dart 侧怎么改都没用。实测 just_audio_harmonyos 0.0.1 缺 API 26 MediaSource.getID，
    //   补齐 enableOfflineCache/getID 后 S1–S7 全过。缺口集合以 SDK 的 d.ts 声明为准。
    //   fork 到 .flutter-ohos/forks + pubspec_overrides.yaml path 覆盖，不改 pub cache。
    artifacts: [],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply',
      ...(ctx.sdkHome ? ['--sdk-home', ctx.sdkHome] : [])],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'arkts-api', open: j.ok } : null),
  },
  {
    id: 'adapter-pin',
    label: '阶段 4 修复算子 平台接口钉版',
    script: 'patch_adapter_pin.mjs',
    timeoutMs: 120_000,
    // ★ 和 enum-dep 同类，但补的是单行 dependency_overrides 版本钉版：适配包的 caret 下界
    //   不承诺 minor 升级兼容（record_platform_interface 1.6.0 vs 1.2.0 系接口）。
    //   实测不钉版时 pub get 能过、编译必败；钉 1.2.0 后 S1–S7 全过。
    //   必须晚于 patch（依赖已注入）且早于 build。
    artifacts: [],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'adapter-pin', open: j.ok } : null),
  },
  {
    id: 'platform-gate',
    label: '阶段 4 修复算子 平台门禁补丁',
    script: 'patch_platform_gate.mjs',
    timeoutMs: 60_000,
    // ★ 和 enum-dep 同类：纯 Dart 源码里的确定性缺口，必须在 build 之前补。
    //   实测 sidekick：lib/main.dart 用 `!(Platform.isWindows||isLinux||isMacOS)` 做整机
    //   门禁，OHOS 上直接 exit(0)，runApp 永不执行；进程仍被 Ability 托管存活，
    //   只看进程/截图会误判通过。算子只补"否定式平台白名单 + exit"这一个形态。
    artifacts: ['platform-gate-patch.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'platform-gate', open: j.ok } : null),
  },
  {
    id: 'platform-os-alias',
    label: '阶段 4 修复算子 纯 Dart 平台 OS 别名',
    script: 'patch_platform_os_alias.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前：system_info2 的 getRawKernelArchitecture 按
    //   Platform.operatingSystem 做白名单，OHOS 直接抛 Unsupported operating system，
    //   Sidekick 的 Explore 页 provider 进 error 后整页空白。只补调用方点名的函数。
    artifacts: ['platform-os-alias.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'platform-os-alias', open: j.ok } : null),
  },
  {
    id: 'desktop-window',
    label: '阶段 4 修复算子 桌面窗口实现',
    script: 'patch_desktop_window.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前：bitsdojo_window 0.1.6 不认 OHOS，退到只实现 dragAppWindow
    //   的默认通道类，appWindow 在标题栏 build 时抛 UnimplementedError。fork 内新增的
    //   Dart 实现复用 window_manager 通道，不注册第二个原生插件。
    artifacts: ['desktop-window.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'desktop-window', open: j.ok } : null),
  },
  {
    id: 'sdk-drift-l10n',
    label: '阶段 4 修复算子 flutter_gen 合成包移除',
    script: 'patch_l10n_synthetic.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前：Flutter 3.29+ 不再生成 `flutter_gen` 合成包，
    //   老工程的 `package:flutter_gen/gen_l10n/...` 会编译期报 URI 不存在
    //   （l3_gallery 实测 88 文件 89 处，级联 300 条未定义）。
    //   目标目录没有生成文件时算子自行关门（先 flutter gen-l10n），不猜文件。
    artifacts: ['l10n-synthetic.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply', '--gen'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'l10n-synthetic', open: j.ok } : null),
  },
  {
    id: 'sdk-drift-material',
    label: '阶段 4 修复算子 Material 主题类改名',
    script: 'patch_material_api_rename.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前：Flutter 3.29 起 BottomAppBarTheme 更名 BottomAppBarThemeData，
    //   老代码 3 处构造调用 + 1 条 const 连带错误（l3_gallery 实测）。
    artifacts: ['material-api-rename.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'material-api-rename', open: j.ok } : null),
  },
  {
    id: 'optional-init',
    label: '阶段 4 修复算子 可选插件启动期降级',
    script: 'patch_optional_init.mjs',
    timeoutMs: 120_000,
    // ★ 必须在 build 之前：main() 在 runApp() 前 await 一个没有 OHOS 实现的插件，
    //   会让 runApp 永不执行、整窗白屏（l2_vernet 实测）。
    //   ★ 必须在 patch 之后：要读 package_config 判断该插件是否真有 ohos 平台声明。
    artifacts: ['optional-init.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--apply'],
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'optional-init', open: j.ok } : null),
  },
  {
    id: 'build',
    label: '阶段 4 构建 S1–S8',
    script: 'build.mjs',
    timeoutMs: 900_000,
    artifacts: ['build.json', 'build-artifacts.json'],
    argv: (ctx) => ['--project', ctx.projectDir,
      // ★ P-238：main.dart 可能只是入口选择器（smooth_app 非 Android 直接 exit(2)），
      //   入口必须由调用方显式给出并原样透传，否则表现为装机后秒退。
      ...(ctx.dartEntrypoint ? ['--dart-entrypoint', ctx.dartEntrypoint] : []),
      // macOS 无签名材料时避免 AGC 浏览器登录；产物 unsigned，不能进设备验证。
      ...(ctx.noCodesign ? ['--no-codesign'] : [])],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'verify',
    label: '阶段 4 设备验证 + 外部探针',
    script: 'verify_device.mjs',
    timeoutMs: 900_000,
    artifacts: ['verification-report.json', 'features.json'],
    argv: (ctx) => ['--project', ctx.projectDir,
      ...(shouldDeferFeatures(ctx) ? ['--manifest', ctx.manifest, '--defer-features']
        : (ctx.manifest ? ['--manifest', ctx.manifest] : [])),
      ...(ctx.hap ? ['--hap', ctx.hap] : [])],
    // --defer-features：外部探针在 HarmonyOS PC 上必然全 SKIP（语义树不可见）。
    // 声明后 V10 降为非关键，由紧随其后的 e2e 阶段提供真实测量；没有清单时
    // e2e 会被跳过，此时 verify 仍按 critical 处理 —— 不会无替代地放行。
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'e2e',
    label: '阶段 4 应用内 E2E 探针',
    script: 'e2e_probe.mjs',
    timeoutMs: 1_500_000,
    // ★ 必须在 verify 之后：verify 负责安装、冷启与外部探针；e2e 用 integration_test
    //   在应用进程内逐项点击/断言，能覆盖 HarmonyOS PC 上拿不到的 Flutter 语义树。
    //   必须在 eval 之前：eval 读的就是 e2e 写出的 features.json。
    artifacts: ['features.json', 'e2e-probe.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--features', ctx.manifest,
      '--out', ctx.ohosStateDir,
      // 只在调用方显式指定时传 -d；否则交给 e2e 按 flutter devices 自动解析
      // （macOS 模拟器 id 是 127.0.0.1:5555，HarmonyOS PC 是 ohos-local）。
      ...(ctx.device ? ['--device', ctx.device] : []),
      // e2e 内部 preflight 的息屏/唤醒/解锁也要打同一台 hdc 设备；
      // 不传时它自己取 hdcTargets[0]，多设备时会和流水线层打到不同机器。
      ...(ctx.hdcTarget ? ['--hdc-target', ctx.hdcTarget] : []),
      ...(ctx.flutter ? ['--flutter', ctx.flutter] : []),
      '--apply'],
    // 无功能清单时跳过：E2E 的输入就是功能清单，没有清单就无法执行（不是失败）。
    // probeBackend=uitest 的清单把功能测量交给 verify 的外部探针，e2e 不跑：
    // 两条探针对同一功能点重复测量会互相覆盖 features.json，后跑的赢。
    enabled: (ctx) => Boolean(ctx.manifest) && ctx.probeBackend !== 'uitest' && ctx.probeBackend !== 'app',
    skipReason: '未提供 --manifest，或清单声明 probeBackend=uitest/app（由对应探针负责测量）',
    // ok=false 表示有功能点没测到/状态未知；FAIL 仍是有效测量，由 eval 的完备度判定。
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'e2e-probe', open: j.ok } : null),
  },
  {
    id: 'app-probe',
    label: '阶段 4 应用内自检入口（release，不依赖 VM Service）',
    script: 'e2e_app_probe.mjs',
    timeoutMs: 1_800_000,
    // ★ 背景（P-283）：uitest 看不到 Flutter 语义树；flutter test 需要 VM Service，
    //   受限沙箱里拿不到。probeBackend=app 的清单走这条路：把清单编译成 App 入口，
    //   进程内遍历 Element 树断言 → [E2E] 行 → features.json。
    artifacts: ['features.json', 'e2e-app-probe.json'],
    // ★ 必须 --build：build 阶段构建的是生产入口 lib/main.dart，装上去不会有 [E2E]。
    //   探针会自己用 `-t lib/e2e_main.dart` 重新构建 HAP（2026-11-28 实测）。
    argv: (ctx) => ['--project', ctx.projectDir, '--features', ctx.manifest,
      '--out', ctx.ohosStateDir,
      // ★ 不能无条件拼 `--device`：ctx.device 为 null 时 spawn 会把它变成字符串
      //   "null"，features.json 的 probe.device 就被写成 "null"（实测）。
      ...(ctx.device ? ['--device', ctx.device] : []),
      ...(ctx.flutterBin ? ['--build', '--flutter', ctx.flutterBin] : []),
      ...(ctx.sdkHome ? ['--sdk-home', ctx.sdkHome] : []),
      ...(ctx.noCodesign ? ['--no-codesign'] : []),
      ...(!ctx.flutterBin && ctx.hap ? ['--hap', ctx.hap] : []), '--apply', '--run'],
    enabled: (ctx) => Boolean(ctx.manifest) && ctx.probeBackend === 'app',
    skipReason: '清单未声明 probeBackend=app',
    gateOf: (j) => (j && typeof j.ok === 'boolean' ? { id: 'app-probe', open: j.ok } : null),
  },
  {
    id: 'eval',
    label: '汇总 三个数字',
    script: 'eval_report.mjs',
    timeoutMs: 180_000,
    // project 传工程目录：人工修复数靠 git status 审计，指错目录会把"不可审计"当成通过。
    //
    // ★ 这里**不能**再把 --manifest 传给 eval（实测撞出，直接导致完备度报 0/15）：
    //   eval_report 的 --manifest 读的是"探针结果 features.json"，默认取 <dir>/features.json；
    //   而本脚本的 --manifest 是"功能清单（期望）"。传错文件后 eval 找不到带 status 的
    //   功能点，退回旧的 [E2E] 口径（V6/V7/V9 恒 skip）→ 完备度 0%。
    argv: (ctx) => ['--dir', ctx.ohosStateDir, '--project', ctx.projectDir],
    // ★ provenance.json 必须一起归档：它是"人工修复数"的归因依据。
    //   只归档 eval-report 而不归档 provenance 时，从结果目录复算会把工具的改动
    //   全算成人工（实测复算出 1 处，与 accept 时的 0 处矛盾）—— 证据链断在最后一步。
    artifacts: ['eval-report.json', 'provenance.json'],
    gateOf: () => null,
  },
];

/** isFile 是异步的，argv 构造是纯同步的 —— 这里需要一个同步判定。 */
function isFileSync(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 从子进程 stdout 里取 JSON。
 * 拿不到就返回 null —— 不能"猜"一个空对象，那会让下游把失败当成功。
 */
function parseJsonOutput(stdout) {
  const s = String(stdout ?? '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    // 有些脚本会在 JSON 前打印一行提示；退一步取最后一个完整 JSON 块
    const start = s.indexOf('{');
    if (start === -1) return null;
    try {
      return JSON.parse(s.slice(start));
    } catch {
      return null;
    }
  }
}

/**
 * 从 Flutter SDK 自带的 bin/cache/flutter.version.json 读工具链事实。
 *
 * 为什么必须记：pipeline.json 的 env 过去只记 flutter 可执行文件路径，
 * 于是"用哪一版 fork 跑出来的 accept"在账本里查不到。实测撞到的漂移：
 * projects.yaml 声明 frameworkVersion 3.47.9-ohos-1.0.0，本机实际跑的是
 * 3.50.0+ohos-1.3.2 —— 声明与实测矛盾却没有任何断言会红。
 *
 * 读文件而不是跑 `flutter --version`：不打子进程、不引入 shell、结果逐字节确定。
 * 读不到就返回 null 字段，不猜。
 */
export function toolchainFromVersionJson(obj) {
  if (!obj || typeof obj !== 'object') {
    return { frameworkVersion: null, dartSdkVersion: null, frameworkRevision: null, channel: null };
  }
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    frameworkVersion: str(obj.frameworkVersion ?? obj.flutterVersion),
    dartSdkVersion: str(obj.dartSdkVersion),
    frameworkRevision: str(obj.frameworkRevision),
    channel: str(obj.channel),
  };
}

/** flutter 可执行文件 → <sdk>/bin/cache/flutter.version.json 的工具链事实。 */
export async function readToolchainFacts(flutterPath) {
  if (!flutterPath) return toolchainFromVersionJson(null);
  const sdkRoot = path.resolve(path.dirname(flutterPath), '..');
  const file = path.join(sdkRoot, 'bin/cache/flutter.version.json');
  try {
    return toolchainFromVersionJson(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return toolchainFromVersionJson(null);
  }
}

/** 仓库状态：commit + 是否有未提交改动。两者都是"这次结果对应哪份代码"的证据。 */
async function repoFacts() {
  const head = await run('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { timeoutMs: 20_000 });
  const status = await run('git', ['-C', REPO_ROOT, 'status', '--porcelain'], { timeoutMs: 20_000 });
  return {
    commit: head.ok ? head.stdout.trim() : null,
    dirty: status.ok ? status.stdout.trim().length > 0 : null,
  };
}

/** 相对仓库根展示路径，避免把本机绝对路径写进可提交的产物。 */
function relToRepo(p) {
  if (!p) return null;
  const abs = path.resolve(p);
  const rel = path.relative(REPO_ROOT, abs);
  return rel.startsWith('..') ? abs : rel;
}

/**
 * 结果目录互斥锁（P-173）。
 *
 * 实测事故：两个 run_pipeline 同时写同一个 --results 目录，后结束的进程用
 * 自己的旧快照覆盖了先结束进程的 pipeline.json —— 磁盘上留下"7 个阶段全跑过"
 * 的产物，配上"只跑了 build 就失败"的结论，两者互相矛盾且无法察觉。
 * pipeline.json 是验收账本，绝不能由并发写入决定内容。
 *
 * 规则：O_EXCL 建锁；持锁进程仍存活且锁未超时 → 拒绝启动并报出持有者；
 * 进程退出即删除锁；超过 6 小时的锁视为残留（进程被 kill -9 时的兜底）。
 */
const LOCK_TTL_MS = 6 * 3600 * 1000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

async function acquireResultsLock(dir, projectId) {
  const lockPath = path.join(dir, '.pipeline.lock');
  const body = JSON.stringify({ pid: process.pid, projectId, startedAt: new Date().toISOString() });
  const write = () => writeFile(lockPath, body, { flag: 'wx' });
  try {
    await write();
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
    let info = null;
    try { info = JSON.parse(await readFile(lockPath, 'utf8')); } catch { info = null; }
    const ageMs = info?.startedAt ? Date.now() - Date.parse(info.startedAt) : Infinity;
    if (info && pidAlive(info.pid) && ageMs < LOCK_TTL_MS) {
      return { ok: false, holder: info, lockPath };
    }
    // 残留锁：覆盖并继续（覆盖前先删，wx 语义要求文件不存在）
    try { unlinkSync(lockPath); } catch {}
    await write();
  }
  process.on('exit', () => { try { unlinkSync(lockPath); } catch {} });
  return { ok: true, lockPath };
}

/**
 * resolveTool 的检索参数：把已解出的 SDK 根透传下去。
 *
 * ★ 不透传时 resolveTool 会回落到默认安装路径（~/deveco-studio/sdk），
 *   非默认安装的机器上 hdc 解析为 null —— 防锁屏整段被静默跳过，
 *   设备照常锁屏，e2e 再次假失败。P18 锁定这个透传。
 */
export function toolLookupOpts({ sdkRoot } = {}) {
  return typeof sdkRoot === 'string' && sdkRoot.trim() ? { sdkRoot } : {};
}

/**
 * 设备防锁屏计划（纯函数，P17 锁定）。
 *
 * ★ 为什么必须在**第一个阶段之前**执行：实测 l1_patterns 第一次全量跑，
 *   构建花了 4–6 分钟，HarmonyOS PC 静置期间自动锁屏；等 e2e 自己的 preflight
 *   去覆盖息屏时间时，屏幕早就锁上了，e2e 只能判「设备处于锁屏状态」——
 *   一次本来能过的真机验收被环境细节假失败。覆盖息屏时间必须早于 build。
 *
 * 没有 hdc（未装 / 未连设备）时返回空计划：流水线的构建与离线阶段照样能跑，
 * 不能因为"顺手想护一下设备"把没有设备的环境拦死。
 */
/**
 * 解析 hdc 用的目标设备（与 flutter 的 `-d` 是两套命名空间）。
 *
 * 真实事故：HarmonyOS PC 上 flutter device id 是 `ohos-local`，hdc target 是
 * `127.0.0.1:38381`。把 `--device ohos-local` 原样传给 `hdc -t`，防息屏/解锁
 * 全部静默失败 → 约 14s 后 THREAD_BLOCK_6S。macOS 模拟器上 `127.0.0.1:5555`
 * 恰好两边同名，所以手工验证发现不了。
 *
 * 规则（纯函数，便于负向单测）：
 *   1. 显式 `--hdc-target` 优先；
 *   2. `--device` 只有当它确实出现在 `hdc list targets` 里时才沿用（多设备选对那台）；
 *   3. 否则固定取第一个 hdc target；没有 target 则为 null（不猜、不硬塞 flutter id）。
 */
export function resolveHdcDevice({ requestedDevice = null, requestedHdcTarget = null, hdcTargets = [] } = {}) {
  const targets = Array.isArray(hdcTargets) ? hdcTargets : [];
  const device = requestedHdcTarget
    ?? (requestedDevice && targets.includes(requestedDevice) ? requestedDevice : null)
    ?? targets[0]
    ?? null;
  const source = requestedHdcTarget
    ? 'cli:hdc-target'
    : (device && device === requestedDevice ? 'cli:device-is-hdc-target' : (device ? 'hdc' : 'none'));
  return { device, source };
}

export function keepAwakePlan({ hdc, device, ms = 3600000 } = {}) {
  if (!hdc) return { setup: [], restore: [], why: 'no-hdc' };
  const target = device ? ['-t', String(device)] : [];
  return {
    setup: [
      { id: 'screen-timeout-override', cmd: hdc, args: [...target, 'shell', `power-shell timeout -o ${Number(ms)}`] },
      { id: 'screen-wakeup', cmd: hdc, args: [...target, 'shell', 'power-shell wakeup'] },
    ],
    // 还原必须只还原、不再带 -o：把 -o 和 -r 写在同一句会静默把覆盖留下。
    restore: [{ id: 'screen-timeout-restore', cmd: hdc, args: [...target, 'shell', 'power-shell timeout -r'] }],
    why: 'ok',
  };
}

async function mainFn() {
  const args = parseArgs();

  // 用法说明要先于工程校验给出：首次使用时最可能的动作就是 --help 或参数写错，
  // 此时回一句"不是 Flutter 工程"会把参数问题误导成工程问题。
  if (args['self-test'] === true) {
    const cases = await runPipelineSelfTest();
    const ok = cases.every((c) => c.pass);
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline-selftest@1',
      ok, pass: cases.filter((c) => c.pass).length, total: cases.length,
      fail: cases.filter((c) => !c.pass).length,
      failures: cases.filter((c) => !c.pass), cases,
    }, null, 2));
    return ok ? 0 : 2;
  }

  if (args.help || args.h) {
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      usage: 'node scripts/run_pipeline.mjs --project <工程目录> --id <条目id> --results <结果目录> [选项]',
      stages: STAGES.map((s) => `${s.id}(${s.script})`),
      options: {
        '--project': 'Flutter 工程目录（必须含 pubspec.yaml）',
        '--id': '基准条目 id，默认取工程目录名',
        '--results': '结果目录（必填，不自动猜；会进 git）',
        '--manifest': '功能清单（期望），传给 verify_device 用，不是 eval 的清单',
        '--flutter-bin': 'flutter 可执行文件所在目录，会前置进 PATH',
        '--sdk-home': 'DevEco sdk 根（$TOOL_HOME/sdk），会设 DEVECO_SDK_HOME 并派生 tools PATH',
        '--dart-entrypoint': 'Dart 入口（flutter -t 的值，相对工程根）；用于 main.dart 只是入口选择器的工程',
        '--no-codesign': '仅验证编译：给 build 阶段加 --no-codesign，避免 macOS 无签名时等 AGC 登录（产物 unsigned，不能进设备验证）',
    '--device': '显式 flutter device id（默认按 flutter devices --machine 自动选；macOS 模拟器常为 127.0.0.1:5555）',
        '--hdc-target': '显式 hdc target（防息屏/解锁用；默认取 hdc list targets 第一台。与 --device 是两套命名空间）',
        '--only': '只跑指定阶段（逗号分隔）',
        '--keep-going': '阶段失败不中断（默认遇错即停）',
        '--offline': '社区适配检索跳过网络（三源标 degraded，仍产出结构化结果）',
        '--self-test': '只跑本脚本的纯函数自检，不碰工程、不跑子进程',
      },
      exitCode: '跑了 eval → accept?0:1；未跑 eval（--only 分段）→ failed 为空则 0，否则 1',
      note: 'accept 仅在全部阶段全过且 eval.ok 时为 true；未跑 eval 时 metrics 为 null 而非满分',
    }, null, 2));
    return 0;
  }

  const projectDir = path.resolve(args.project ?? '.');
  if (!(await isFile(path.join(projectDir, 'pubspec.yaml')))) {
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      ok: false,
      error: `${projectDir} 下没有 pubspec.yaml，不是 Flutter 工程`,
    }, null, 2));
    return 2;
  }

  const projectId = String(args.id ?? path.basename(projectDir));
  if (!args.results) {
    // 不自动猜目录：结果目录会进 git，猜错就是把产物写到了别处。
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      ok: false,
      error: '需要 --results <目录>（本脚本不替你决定结果往哪写）',
    }, null, 2));
    return 2;
  }
  const resultsDir = path.resolve(args.results);
  const outProjectDir = path.join(resultsDir, projectId);
  await ensureDir(outProjectDir);
  const lock = await acquireResultsLock(resultsDir, projectId);
  if (!lock.ok) {
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      ok: false,
      error: `结果目录已被另一个 run_pipeline 占用：${lock.lockPath}`,
      holder: lock.holder,
      fix: '等它结束再跑；若是被 kill -9 留下的残留锁，超过 6 小时后会自动忽略，或手工删除该锁文件',
    }, null, 2));
    return 2;
  }

  const ohosStateDir = path.join(projectDir, '.flutter-ohos');
  const manifest = args.manifest ? path.resolve(args.manifest) : null;
  // 清单可声明 probeBackend=uitest：由 verify 的外部探针提供功能测量，e2e 让位。
  const manifestDoc = manifest ? await readJson(manifest) : { value: null };
  const probeBackend = manifestDoc?.value?.probeBackend ?? null;
  const hapArg = args.hap ? path.resolve(args.hap) : null;
  const requestedDevice = args.device ? String(args.device) : null;
  const requestedHdcTarget = args['hdc-target'] ? String(args['hdc-target']) : null;
  const keepGoing = args['keep-going'] === true;
  const only = args.only ? String(args.only).split(',').map((s) => s.trim().toLowerCase()) : null;
  // 社区适配检索默认联网；--offline 用于无网/受限环境（结果仍结构化，只是三源标 degraded）
  const offline = args.offline === true;
  // ★ P-238：显式 Dart 入口，相对路径按工程根解析后透传给 build.mjs
  const dartEntrypoint = args['dart-entrypoint'] ? String(args['dart-entrypoint']) : null;
  const noCodesign = args['no-codesign'] === true;

  // ── 环境：把"必须先配好"的东西集中到一处 ──
  // PATH 里只加了 flutter bin 与 DevEco 的 ohpm/hvigor；
  // 真正的 SDK 路径判定仍由 doctor 做，这里不做第二套判据。
  const envPatch = {};
  const pathParts = [];

  // ★ 先解析 Flutter/ SDK，再把 flutter bin 放回 PATH：
  //   macOS 用 fvm 时 `flutter` 通常不在 PATH；只给子进程传 envPatch 而不注入
  //   bin 目录，e2e 里任何裸 `flutter` 调用都会 ENOENT。显式 --flutter-bin 优先。
  const flutterResolved = await resolveFlutter({ cwd: projectDir });
  const sdkResolved = await resolveSdkRoot({ cwd: projectDir });
  const flutterBinDir = args['flutter-bin']
    ? path.resolve(args['flutter-bin'])
    : (flutterResolved?.path ? path.dirname(flutterResolved.path) : null);
  if (flutterBinDir) pathParts.push(flutterBinDir);

  if (args['sdk-home']) {
    const sdkHome = path.resolve(args['sdk-home']);
    envPatch.DEVECO_SDK_HOME = sdkHome;
    const toolHome = path.dirname(sdkHome);
    for (const sub of ['tools/ohpm/bin', 'tools/hvigor/bin']) {
      const p = path.join(toolHome, sub);
      if (await isDir(p)) pathParts.push(p);
    }
    // hdc 在 SDK 的 toolchains 下，不在 tools/。少加这一段，doctor 的
    // env.vars.path_tools 会把"没配 PATH"判成 critical —— 与迁移能力无关的红灯。
    for (const sub of ['default/openharmony/toolchains', 'default/hms/toolchains']) {
      const p = path.join(sdkHome, sub);
      if (await isDir(p)) pathParts.push(p);
    }
  }
  if (pathParts.length) {
    envPatch.PATH = [...new Set(pathParts), process.env.PATH ?? ''].join(path.delimiter);
  }

  // hdc 是「找设备」用的，不是 flutter 的 device id：
  // HarmonyOS PC 上 hdc target 是 127.0.0.1:38381，而 flutter -d 要 ohos-local。
  // 这里只给防锁屏/解锁用；e2e 的 -d 由它自己按 flutter devices 再解析。
  const hdcPath = (await resolveTool('hdc', {
    cwd: projectDir, ...toolLookupOpts({ sdkRoot: sdkResolved?.resolved }),
  }))?.path ?? null;
  const hdcTargetsRun = hdcPath
    ? await run(hdcPath, ['list', 'targets'], { cwd: projectDir, timeoutMs: 20_000 })
    : null;
  const hdcTargets = hdcTargetsRun
    ? String(hdcTargetsRun.stdout ?? '')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x && !/^\[?empty\]?$/i.test(x) && !/^(?:error|fail|unknown)/i.test(x))
    : [];
  // ★ 两套设备命名空间不能混用（评审 P2）：规则见 resolveHdcDevice。
  const { device, source: deviceSource } = resolveHdcDevice({
    requestedDevice,
    requestedHdcTarget,
    hdcTargets,
  });

  // ★ 真机事故（2026-11-27，l2_vernet / l3_gallery）：
  //   HarmonyOS PC 上 $SHELL 指向 App 沙箱内 bash 的绝对路径，普通进程不可执行。
  //   hvigor 的 ohpm install 走 `spawnSync($SHELL, ['-c', 'ohpm i ...'])`，
  //   spawn 失败只会抛 `00306053 / ohpm install failed`，手工跑同一条 ohpm 命令却成功。
  //   两个项目都卡在同一处；改成 /bin/sh 后分别用 392.7s / 154.6s 出 HAP。
  //   在这里统一归一，命令子进程继承 process.env 即可生效。
  const shellFix = normalizeShellEnv(process.env);

  const envFacts = {
    node: process.version,
    flutter: flutterResolved?.path ?? null,
    flutterBinInPath: flutterBinDir,
    // 工具链版本：accept 结果必须能回答"哪一版 fork / 哪一版 Dart"。
    toolchain: await readToolchainFacts(flutterResolved?.path),
    sdkRoot: sdkResolved?.resolved ?? null,
    sdkHitLayer: sdkResolved?.hitLayer ?? null,
    // ★ 必须把解出的 SDK 根透传给 resolveTool：不透传会回落到 ~/deveco-studio/sdk，
    //   非默认安装的机器上 hdc 直接解析成 null，防锁屏静默失效（实测 keepAwake=[]）。
    hdc: hdcPath,
    device: {
      requested: requestedDevice,
      requestedHdcTarget,
      hdcTarget: hdcTargets[0] ?? null,
      hdcTargets,
      effectiveForHdc: device,
      // source 说明 effectiveForHdc 从哪来，避免"--device 给了但 hdc 没用它"看起来像 bug。
      source: deviceSource,
    },
    DEVECO_SDK_HOME: envPatch.DEVECO_SDK_HOME ?? process.env.DEVECO_SDK_HOME ?? null,
    // $SHELL 归一是 hvigor 能派生出 ohpm 的前提；留下改前/改后值供复核
    shell: { value: shellFix.shell, changed: shellFix.changed, previous: shellFix.previous ?? null, reason: shellFix.reason },
    // 入口影响产物内容（不是环境变量，但复核时必须知道用了哪个 -t）
    dartEntrypoint,
    ...(await repoFacts()),
  };
  // 防锁屏动作会填进 envFacts.deviceKeepAwake（见阶段循环前的那段）。

  const ctx = {
    projectDir,
    ohosStateDir,
    manifest,
    probeBackend,
    // 只有本轮真的会跑 e2e 时才允许 verify 降级 V10；--only verify 不含 e2e 时
    // 仍按 critical 处理，避免"没测=放行"。
    e2eScheduled: !only || only.includes('e2e') || only.includes('app-probe'),
    offline,
    hap: hapArg ?? (await guessHap(projectDir)),
    // e2e 的 -d 不传 hdc target；为空时由 e2e_probe 按 flutter devices 自动解析。
    device: requestedDevice,
    // e2e 内部 preflight 用 hdc -t；与 device 分开，避免两套命名空间再次混用。
    hdcTarget: device,
    flutter: flutterResolved?.path ?? null,
    triagePath: path.join(ohosStateDir, 'triage.json'),
    dartEntrypoint,
    noCodesign,
    sdkHome: sdkResolved?.resolved ?? null,
    // 探针 HAP 必须用同一套工具链重建；解析失败时 app-probe 会退回 --hap。
    flutterBin: flutterResolved?.path ?? null,
    artifactPath: (name) => path.join(ohosStateDir, name),
  };

  // ── 防锁屏：早于 build，避免"构建期间自动锁屏 → e2e 假失败" ──
  //   只在本次真的要构建或跑 e2e 时动设备；--only scan 这类只读分段不碰设备状态。
  const scheduledIds = new Set(STAGES.filter((st) => !only || only.includes(st.id)).map((st) => st.id));
  // 引用同一个数组：先挂到 envFacts 上，跑完恢复动作追加的条目也会出现在证据里。
  const deviceKeepAwake = [];
  envFacts.deviceKeepAwake = deviceKeepAwake;
  const devicePlan = keepAwakePlan({
    hdc: envFacts.hdc,
    device,
    ms: 3_600_000,
  });
  if ((scheduledIds.has('build') || scheduledIds.has('e2e')) && devicePlan.setup.length) {
    for (const step of devicePlan.setup) {
      const r = await run(step.cmd, step.args, { timeoutMs: 20_000 });
      deviceKeepAwake.push({ id: step.id, ok: r.ok, tail: String(r.stdout ?? r.stderr ?? '').trim().slice(0, 160) });
    }
    // ★ wakeup 只点亮锁屏界面，不会解锁。设备起跑前就是锁着的（上一轮结束后自动回锁）
    //   时，整轮构建都停在锁屏上，e2e 必判 screen-locked。这里先按回车解锁并复核；
    //   未锁屏则一个按键都不发（避免误触用户前台应用）。证据进 deviceKeepAwake。
    const unlock = await unlockDeviceIfLocked({
      hdc: envFacts.hdc,
      device,
      run,
      timeoutMs: 20_000,
    });
    deviceKeepAwake.push({
      id: 'screen-unlock',
      ok: unlock.status === 'unlocked',
      status: unlock.status,
      attempts: unlock.attempts,
      lockedBefore: unlock.first?.locked ?? null,
    });
  }

  // ★ 本轮起点：产物新鲜度的基线是「整轮开始」而不是「本阶段开始」。
  //   实测反例（干净树全量跑）：provenance.json 由 scaffold 阶段写出，
  //   eval 阶段把它列为本阶段产物时 mtime 早于 eval 的 startedAt，
  //   被误判成「上一轮遗留」→ 结果目录缺 provenance，证据链断掉。
  //   跨阶段产物属于本轮；只有早于整轮起点的才是上一轮遗留。
  const roundStartedAt = Date.now();

  const stages = [];
  const failed = [];
  let stoppedAt = null;

  for (const stage of STAGES) {
    if (only && !only.includes(stage.id)) continue;
    if (stage.enabled && !stage.enabled(ctx)) {
      stages.push({
        id: stage.id,
        label: stage.label,
        status: 'skipped',
        reason: stage.skipReason ?? '前置条件不满足，未执行',
      });
      continue;
    }
    if (stoppedAt) {
      stages.push({ id: stage.id, label: stage.label, status: 'skipped', reason: `前序阶段 ${stoppedAt} 失败，未执行（--keep-going 可忽略）` });
      continue;
    }

    const startedAt = Date.now();
    const res = await run(process.execPath, [path.join(HERE, stage.script), ...stage.argv(ctx)], {
      cwd: REPO_ROOT,
      timeoutMs: stage.timeoutMs,
      env: envPatch,
    });
    const seconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    const parsed = parseJsonOutput(res.stdout);
    const gate = stage.gateOf(parsed);

    // 产物收集：先记录期望与实际，再复制。复制失败不隐瞒。
    const artifacts = [];
    const missingArtifacts = [];
    const staleArtifacts = [];
    for (const name of stage.artifacts) {
      const src = path.join(ohosStateDir, name);
      if (!(await isFile(src))) { missingArtifacts.push(name); continue; }
      // ★ 产物新鲜度：上一轮遗留的同名报告不能当本轮的证据。
      //   实测反例：同一结果目录重跑时，verify 阶段提前失败，目录里仍留着上一轮
      //   的 verification-report.json，复制过去后看起来"验证跑过了"。
      //   只认 mtime 不早于整轮开始（容 1s 时钟粒度）的产物；前序阶段为本轮
      //   产出的跨阶段产物（如 scaffold 写、eval 收集的 provenance.json）不算遗留。
      const mtimeMs = statSync(src).mtimeMs;
      if (!isArtifactFresh(mtimeMs, roundStartedAt)) {
        staleArtifacts.push(`${name}（mtime ${new Date(mtimeMs).toISOString()} 早于本轮开始 ${new Date(roundStartedAt).toISOString()}）`);
        missingArtifacts.push(`${name}（上一轮遗留，未复制）`);
        continue;
      }
      const dst = path.join(outProjectDir, name);
      try {
        await copyFile(src, dst);
        artifacts.push(name);
      } catch (e) {
        missingArtifacts.push(`${name}（复制失败：${e.message ?? e}）`);
      }
    }

    const ok = res.ok && res.code === 0;
    if (!ok) failed.push(stage.id);
    stages.push({
      id: stage.id,
      label: stage.label,
      status: ok ? 'pass' : 'fail',
      rc: res.code,
      seconds,
      stdoutBytes: String(res.stdout ?? '').length,
      gate,
      parsed: parsed ? summarize(parsed) : null,
      startedAt: new Date(startedAt).toISOString(),
      artifacts,
      missingArtifacts,
      ...(staleArtifacts.length ? { staleArtifacts } : {}),
      // 失败时留原文尾巴：这是唯一能判断"是脚本 bug 还是环境问题"的信息
      stdoutTail: ok ? undefined : String(res.stdout ?? '').slice(-1500),
      stderrTail: ok ? undefined : String(res.stderr ?? '').slice(-1500),
    });

    // 闸门明确关闭 = 该阶段判据没过，后续阶段没有意义。只认显式 false，
    // 不把"没给 gate"当失败 —— 缺字段不等于关门。
    if (!ok || (gate && gate.open === false)) {
      stoppedAt = stage.id;
      if (!keepGoing) continue;
      stoppedAt = null;
    }
  }

  // 还原息屏时间：跑完就把设备的省电策略还给用户，不留下副作用。
  if (deviceKeepAwake.length) {
    for (const step of devicePlan.restore) {
      const r = await run(step.cmd, step.args, { timeoutMs: 20_000 });
      deviceKeepAwake.push({ id: step.id, ok: r.ok, tail: String(r.stdout ?? r.stderr ?? '').trim().slice(0, 160) });
    }
  }

  const evalStage = stages.find((s) => s.id === 'eval');
  // ★ eval 以非零码退出（结论 reject）时它**仍然写了完整的 eval-report.json**。
  //   早先只认 rc===0，导致"编译成功=true、人工修复=2"这些真实数字被丢成 null，
  //   下游记分卡只能看到"没跑"，把编译成功漏算。这里只要报告是本轮产出就要取数；
  //   accept 另由 failed.length===0 把关，不因为读到报告就变成通过。
  const evalReportRaw = evalStage
    ? (await readJson(path.join(ohosStateDir, 'eval-report.json'))).value
    : null;
  const evalReportFresh = isFreshProof(evalReportRaw, evalStage);
  const evalJson = evalStage?.parsed?.schema === 'flutter-ohos-expert/eval-report@1' && evalReportFresh
    ? evalReportRaw
    : null;

  const payload = {
    schema: 'flutter-ohos-expert/pipeline@1',
    runId: path.basename(resultsDir),
    generatedAt: new Date().toISOString(),
    project: {
      id: projectId,
      root: relToRepo(projectDir),
      stateDir: relToRepo(ohosStateDir),
      evidenceDir: relToRepo(outProjectDir),
    },
    env: envFacts,
    stages,
    summary: {
      stagesRun: stages.filter((s) => s.status !== 'skipped').length,
      failed,
      stoppedAt,
      gates: summarizeGates(stages),
      // 三个数字只在 eval 阶段真的跑过时才写；否则 null（不拿"没算"当"满分"）
      metrics: evalJson ? {
        compileSuccess: evalJson.metrics?.compileSuccess?.value ?? null,
        featureCompleteness: evalJson.metrics?.featureCompleteness?.display ?? null,
        // ★ 取 value，不是 ratio。eval-report 的完备度数值字段叫 value
        //   （原生 ratio 只在自检内部用），取错就等于把"数字"这一栏留空 ——
        //   实测表现为 pipeline.json 里 featureRatio=null 而 eval-report 里是 1，
        //   accept 却仍为 true：一个空的数字配一个通过结论，复核的人无法重算。
        featureRatio: evalJson.metrics?.featureCompleteness?.value ?? null,
        manualEdits: evalJson.metrics?.manualEdits?.value ?? null,
        blockers: evalJson.blockers ?? [],
      } : null,
      ...(() => {
        const a = acceptOf({ evalOk: evalJson?.ok, failed, stages });
        return { accept: a.accept, missingStages: a.missingStages };
      })(),
    },
  };

  await writeJson(path.join(resultsDir, 'pipeline.json'), payload);
  console.log(JSON.stringify(payload, null, 2));

  return decideExitCode({ evalRan: Boolean(evalStage), accept: payload.summary.accept, failed });
}

/**
 * 流水线退出码（纯函数，P5/P6/P7 锁定）。
 *
 * ★ 曾经一律 `accept ? 0 : 1`，把"部分跑通"判成失败：
 *   accept 的定义是「全阶段全过 且 eval.ok」，只在 eval 阶段真跑过时才有意义。
 *   用 `--only doctor,scan,triage,community` 做分段集成测试时 eval 根本没跑，
 *   accept 恒 false → 4 个阶段全 pass、failed=[] 却 exit=1。
 *   集成测试/CI 会把"完全正常"读成"失败"，比不报错更坏（假红比漏报更误导人）。
 *
 * 故：跑了 eval → 用 accept 定生死；没跑 eval → 只看 failed 是否为空。
 * ★ 这不放宽标准：全量跑（不给 --only）时 eval 必在其中，走的仍是 accept 分支；
 *   而"没跑 eval"的分支依然要求 failed 为空，任何一个阶段失败照样非 0。
 */
/**
 * accept 的完整判据：eval 通过 + 无失败阶段 + **必需的六个阶段都真跑过**。
 *
 * ★ 为什么必须查"跑过"：`--only eval` 也能让 evalJson 有值、failed 为空，
 *   旧式 `eval.ok && failed.length===0` 会给出 accept=true —— 一份只有 eval 一行的
 *   账本却声称整条链路通过。这正是记分卡 C2/C3 最容易被误读的地方。
 *   分段跑（--only）仍然合法，但它只能证明"这几个阶段没问题"，不能证明项目 accept。
 */
export const REQUIRED_ACCEPT_STAGES = ['doctor', 'scan', 'triage', 'build', 'verify', 'eval'];

export function acceptOf({ evalOk, failed, stages } = {}) {
  const passIds = new Set((Array.isArray(stages) ? stages : [])
    .filter((s) => s && s.status === 'pass').map((s) => s.id));
  const missingStages = REQUIRED_ACCEPT_STAGES.filter((id) => !passIds.has(id));
  const ok = Boolean(evalOk) && Array.isArray(failed) && failed.length === 0 && missingStages.length === 0;
  return { accept: ok, missingStages };
}

export function decideExitCode({ evalRan, accept, failed }) {
  if (evalRan) return accept ? 0 : 1;
  return Array.isArray(failed) && failed.length === 0 ? 0 : 1;
}

/**
 * 阶段顺序约束（P10）。
 * ★ 为什么单独成函数：adapters 必须夹在 patch 与 build 之间。顺序写错时脚本
 *   各自的 rc 仍然是 0（资产装到了、构建也成功了，只是构建用的是旧插件实现），
 *   流水线账本会显示全绿而产物里没有适配 —— 只能靠结构断言拦住。
 */
export const REQUIRED_STAGE_ORDER = ['patch', 'adapters', 'arkts-api', 'adapter-pin', 'sdk-drift-l10n', 'sdk-drift-material', 'build'];
export const REQUIRED_E2E_ORDER = ['verify', 'e2e', 'app-probe', 'eval'];

function requiredOrderOk(ids, required) {
  if (!Array.isArray(ids)) return false;
  const idx = required.map((id) => ids.indexOf(id));
  if (idx.some((i) => i < 0)) return false;
  return idx.every((v, i) => i === 0 || idx[i - 1] < v);
}

export function pipelineOrderOk(ids) {
  return requiredOrderOk(ids, REQUIRED_STAGE_ORDER);
}

/**
 * verify 是否可以把 V10 降级为"由 e2e 接管"。
 * 三个条件缺一不可：有功能清单、本轮确实会跑 e2e、e2e 在 verify 之后紧接着执行。
 * --only 分段跑（例如只跑 verify）时 e2e 不在计划内 —— 此时降级就是无替代放行。
 */
export function shouldDeferFeatures({ manifest, e2eScheduled, probeBackend } = {}) {
  // ★ probeBackend=uitest：功能测量由 verify 的外部 uitest 探针完成，
  //   e2e 阶段会被跳过（见 STAGES.e2e.enabled）。此时若继续降级 V10，
  //   等于"两个人都不测"—— V10 非关键 + e2e 跳过 = 功能完备度无人负责。
  //   因此 uitest 后端必须让 V10 保持 critical，全 SKIP 照常关门。
  if (probeBackend === 'uitest') return false;
  // probeBackend=app：功能测量由 app-probe 阶段（应用内自检入口）完成，
  // verify 必须降级，否则两套测量互相覆盖。
  if (probeBackend !== 'app') return Boolean(manifest) && e2eScheduled === true;
  return Boolean(manifest) && e2eScheduled === true;
}

/** E2E 必须夹在 verify 与 eval 之间：早了拿不到已安装产物，晚了 eval 读到的是外部探针的空结果。 */
export function pipelineE2EOrderOk(ids) {
  return requiredOrderOk(ids, REQUIRED_E2E_ORDER);
}

/**
 * 把各阶段的闸门压成账本字段。
 * ★ 三条 null 语义必须一致：阶段没跑（跳过）→ null；阶段跑了但没给 gate → null；
 *   只有 gate.open 明确为 boolean 时才落库。绝不用 `?? true` 把缺失当放行。
 */
export function summarizeGates(stages) {
  const open = (id) => {
    const g = (Array.isArray(stages) ? stages : []).find((s) => s?.id === id)?.gate;
    return g && typeof g.open === 'boolean' ? g.open : null;
  };
  return {
    gate1: open('doctor'),
    gate3: open('patch'),
    buildGate: open('build'),
    deviceGate: open('verify'),
    e2eGate: open('e2e'),
  };
}

/** run_pipeline 自检：只测纯函数与参数校验，不真的跑子进程。 */
/**
 * 产物新鲜度：mtime 早于整轮开始（容 1s 时钟粒度）判为上一轮遗留。
 * 基线必须是整轮起点而非阶段起点：provenance.json 由 scaffold 阶段产出、
 * eval 阶段收集，拿 eval 起点当基线会把本轮跨阶段产物误杀。
 * 纯函数，供 P7 负向单测直接喂时间戳。
 */
export function isArtifactFresh(mtimeMs, roundStartedAtMs) {
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(roundStartedAtMs)) return false;
  return mtimeMs + 1000 >= roundStartedAtMs;
}

/**
 * 归档报告是否属于本轮：报告的 generatedAt 不早于该阶段开始时间。
 * 少了这条，"上一轮 eval-report.json" 会在本轮 eval 提前崩溃时被当成本轮结论。
 */
export function isFreshProof(doc, stage) {
  const gen = Date.parse(doc?.generatedAt ?? '');
  const start = Date.parse(stage?.startedAt ?? '');
  if (!Number.isFinite(gen) || !Number.isFinite(start)) return false;
  return gen + 1000 >= start;
}

export async function runPipelineSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  // P1 跑了 eval 且 accept → 0
  push('P1', 'eval 跑了且 accept=true → 0',
    decideExitCode({ evalRan: true, accept: true, failed: [] }) === 0,
    decideExitCode({ evalRan: true, accept: true, failed: [] }));

  // P2 ★ 跑了 eval 但 accept=false → 1（即使 failed 为空，eval 不 ok 也不许放行）
  push('P2', 'eval 跑了但 accept=false → 1',
    decideExitCode({ evalRan: true, accept: false, failed: [] }) === 1,
    decideExitCode({ evalRan: true, accept: false, failed: [] }));

  // P3 ★ 回归：--only 分段跑、eval 未跑、全阶段 pass → 必须 0
  //    （这就是逼出这次修复的真实场景：4 阶段全 pass 却 exit=1）
  push('P3', '未跑 eval 且无失败 → 0（分段集成测试不再假红）',
    decideExitCode({ evalRan: false, accept: false, failed: [] }) === 0,
    decideExitCode({ evalRan: false, accept: false, failed: [] }));

  // P4 ★ 负向：未跑 eval 但有阶段失败 → 必须 1（修复不得放宽标准）
  push('P4', '未跑 eval 但有阶段失败 → 1（负向）',
    decideExitCode({ evalRan: false, accept: false, failed: ['doctor'] }) === 1,
    decideExitCode({ evalRan: false, accept: false, failed: ['doctor'] }));

  // P5 ★ 负向：failed 不是数组（异常输入）→ 1，不许当"无失败"放行
  push('P5', 'failed 非数组按失败处理（负向）',
    decideExitCode({ evalRan: false, accept: false, failed: null }) === 1
    && decideExitCode({ evalRan: false, accept: false, failed: undefined }) === 1,
    'null/undefined → 1');

  // P16 ★ 负向：--only eval 的账本不得 accept（阶段没跑 ≠ 通过）
  {
    const onlyEval = acceptOf({
      evalOk: true, failed: [],
      stages: [{ id: 'eval', status: 'pass' }],
    });
    const full = acceptOf({
      evalOk: true, failed: [],
      stages: REQUIRED_ACCEPT_STAGES.map((id) => ({ id, status: 'pass' })),
    });
    const evalBad = acceptOf({
      evalOk: false, failed: [],
      stages: REQUIRED_ACCEPT_STAGES.map((id) => ({ id, status: 'pass' })),
    });
    push('P16', 'accept 需要六个必需阶段都真跑过（负向：--only eval / eval 不 ok 都不得 accept）',
      onlyEval.accept === false && onlyEval.missingStages.join(',') === 'doctor,scan,triage,build,verify'
      && full.accept === true && full.missingStages.length === 0
      && evalBad.accept === false,
      `onlyEval=${onlyEval.accept} missing=${onlyEval.missingStages.join(',')} full=${full.accept} evalBad=${evalBad.accept}`);
  }

  // P18 ★ SDK 根必须透传给工具检索（负向：空值不得造出 sdkRoot:''）
  {
    const full = toolLookupOpts({ sdkRoot: '/opt/sdk' });
    const empty = toolLookupOpts({ sdkRoot: '' });
    const none = toolLookupOpts();
    push('P18', '工具检索参数：SDK 根必须透传（负向：空串/缺省不得造出 sdkRoot 参数）',
      full.sdkRoot === '/opt/sdk' && !('sdkRoot' in empty) && !('sdkRoot' in none),
      `full=${JSON.stringify(full)} empty=${JSON.stringify(empty)}`);
  }

  // P17 ★ 防锁屏计划：无 hdc 不得碰设备；有设备必须 -t 定向；还原只还原
  {
    const none = keepAwakePlan({});
    const noDev = keepAwakePlan({ hdc: '/bin/hdc' });
    const withDev = keepAwakePlan({ hdc: '/bin/hdc', device: '127.0.0.1:38381', ms: 7200000 });
    const restoreFlat = withDev.restore.flatMap((x) => x.args).join(' ');
    push('P17', '防锁屏计划：无 hdc 返回空计划（负向，不碰设备）；有设备用 -t 定向；还原只做 -r 不带 -o',
      none.setup.length === 0 && none.restore.length === 0
      && noDev.setup.every((x) => x.args[0] === 'shell')
      && withDev.setup.every((x) => x.args[0] === '-t' && x.args[1] === '127.0.0.1:38381')
      && withDev.setup.some((x) => x.args.join(' ').includes('timeout -o 7200000'))
      && withDev.restore.length === 1 && restoreFlat.includes('timeout -r') && !restoreFlat.includes('-o'),
      `none=${none.setup.length} noDevShell=${noDev.setup.every((x) => x.args[0] === 'shell')} restore=${restoreFlat}`);
  }
  // P20 ★ hdc 目标位不得混用 flutter 的 device id（负向：ohos-local 不得进 hdc -t）
  {
    const pc = resolveHdcDevice({
      requestedDevice: 'ohos-local',
      hdcTargets: ['127.0.0.1:38381'],
    });
    const both = resolveHdcDevice({
      requestedDevice: 'ohos-local',
      requestedHdcTarget: '127.0.0.1:38381',
      hdcTargets: ['127.0.0.1:38381'],
    });
    const sameNs = resolveHdcDevice({
      requestedDevice: '127.0.0.1:5555',
      hdcTargets: ['127.0.0.1:5555'],
    });
    const multi = resolveHdcDevice({
      requestedDevice: 'ohos-local',
      hdcTargets: ['127.0.0.1:38381', '127.0.0.1:4444'],
    });
    const none = resolveHdcDevice({ requestedDevice: 'ohos-local', hdcTargets: [] });
    push('P20', 'hdc 目标位：--device 只在确属 hdc target 时沿用；--hdc-target 优先；无 target 不硬塞 flutter id（负向）',
      pc.device === '127.0.0.1:38381' && pc.source === 'hdc'
      && both.device === '127.0.0.1:38381' && both.source === 'cli:hdc-target'
      && sameNs.device === '127.0.0.1:5555' && sameNs.source === 'cli:device-is-hdc-target'
      && multi.device === '127.0.0.1:38381'
      && none.device === null && none.source === 'none',
      `pc=${pc.device}/${pc.source} both=${both.device}/${both.source} sameNs=${sameNs.device}/${sameNs.source} multi=${multi.device} none=${none.device}/${none.source}`);
  }

  // P21 ★ app-probe 的参数里，device 为空时不得拼出字符串 "null"（spawn 会把 null 变成 "null"）
  {
    const stage = STAGES.find((s) => s.id === 'app-probe');
    const base = {
      projectDir: '/p', manifest: '/m/features.json', ohosStateDir: '/o',
      flutterBin: '/f/bin/flutter', sdkHome: '/sdk', hap: null,
    };
    const none = stage.argv({ ...base, device: null });
    const withDev = stage.argv({ ...base, device: 'ohos-local' });
    push('P21', 'app-probe argv：device 为空时不出现 --device（负向：不得把 null 串给子进程）',
      !none.includes('--device') && !none.includes('null') && !none.includes('undefined')
      && withDev.join(' ').includes('--device ohos-local'),
      `none=${JSON.stringify(none.filter((x) => x === '--device' || x === 'null'))} withDev=${withDev.join(' ')}`);
  }

  // P22 ★ e2e 阶段必须继承流水线解析出的 hdc target（多设备时 preflight 不跑错机器）
  {
    const stage = STAGES.find((s) => s.id === 'e2e');
    const base = {
      projectDir: '/p', manifest: '/m/features.json', ohosStateDir: '/o',
      flutter: '/f/bin/flutter', device: 'ohos-local', hap: null,
    };
    const withTarget = stage.argv({ ...base, hdcTarget: '127.0.0.1:38381' });
    const noTarget = stage.argv({ ...base, hdcTarget: null });
    push('P22', 'e2e argv：ctx.hdcTarget 存在时透传 --hdc-target；为空时不出现（负向）',
      withTarget.join(' ').includes('--hdc-target 127.0.0.1:38381')
      && !noTarget.includes('--hdc-target'),
      `withTarget=${withTarget.join(' ')} noTarget=${noTarget.join(' ')}`);
  }

  // P19 ★ 起跑前解锁：锁屏才发回车，解锁后必须复核；未锁屏不得发按键（负向）
  {
    const header = 'WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation';
    const lockedDump = [header, 'SCBScreenLock13 0 4490 18 2110 1 0 2000 0'].join('\n');
    const unlockedDump = [header, 'SCBScreenLock13 0 4490 18 2110 1 0 -1 0'].join('\n');
    const makeRun = ({ locked, unlocksAfter }) => {
      const calls = [];
      let isLocked = locked;
      const fn = async (cmd, argv) => {
        const cmdline = argv.join(' ');
        calls.push(cmdline);
        if (cmdline.includes('uitest uiInput keyEvent')) {
          if (unlocksAfter) isLocked = false;
          return { ok: true, code: 0, stdout: 'No Error', stderr: '' };
        }
        if (cmdline.includes('hidumper')) {
          return { ok: true, code: 0, stdout: isLocked ? lockedDump : unlockedDump, stderr: '' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      };
      return { fn, calls };
    };
    const healed = makeRun({ locked: true, unlocksAfter: true });
    const hopeless = makeRun({ locked: true, unlocksAfter: false });
    const already = makeRun({ locked: false, unlocksAfter: false });
    const r1 = await unlockDeviceIfLocked({ hdc: '/bin/hdc', device: 'd1', run: healed.fn, maxAttempts: 2 });
    const r2 = await unlockDeviceIfLocked({ hdc: '/bin/hdc', device: 'd1', run: hopeless.fn, maxAttempts: 2 });
    const r3 = await unlockDeviceIfLocked({ hdc: '/bin/hdc', device: 'd1', run: already.fn, maxAttempts: 2 });
    push('P19', '起跑前解锁：锁屏→回车→复核变 -1 才算解锁；复核仍锁记为 still-locked；未锁屏不发按键（三条负向）',
      r1.status === 'unlocked' && r1.attempts.length === 1 && r1.attempts[0].lockedAfter === false
      && r2.status === 'still-locked' && r2.attempts.length === 2
      && r3.status === 'unlocked' && r3.attempts.length === 0
      && !already.calls.some((c) => c.includes('keyEvent'))
      && healed.calls.every((c) => c === 'hidumper -s WindowManagerService -a \'-a\'' || c.includes('uitest uiInput keyEvent 2054') || c.startsWith('-t d1')),
      JSON.stringify({ healed: r1.status + '/' + r1.attempts.length, hopeless: r2.status + '/' + r2.attempts.length, already: r3.status + '/' + r3.attempts.length }));
  }

  // P6 ★ 负向：同一结果目录的第二个 run_pipeline 必须被锁拒绝
  //    实测事故：两个进程写同一 --results，后结束者用旧快照覆盖了 pipeline.json，
  //    磁盘上出现"产物是全跑的、结论只跑了 build"的自相矛盾账本。
  {
    const os = await import('node:os');
    const fsp = await import('node:fs/promises');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pipeline-lock-'));
    const first = await acquireResultsLock(tmp, 'p1');
    const second = await acquireResultsLock(tmp, 'p1');
    push('P6', '结果目录互斥：第二个并发进程必须被拒绝（负向）',
      first.ok === true && second.ok === false,
      `first=${first.ok} second=${second.ok}`);
    try { unlinkSync(first.lockPath); } catch {}
    try { await fsp.rm(tmp, { recursive: true, force: true }); } catch {}
  }

  // P7 ★ 产物新鲜度：上一轮遗留的同名报告不得算本轮产物（负向）
  //   同时锁住回归：前序阶段在本轮写出的跨阶段产物（mtime 晚于整轮起点、
  //   早于收集阶段起点）必须判有效 —— 干净树全量跑里 provenance.json 就栽在这。
  {
    const roundStart = Date.parse('2026-11-25T01:31:00Z');
    const staleMtime = Date.parse('2026-11-25T01:26:00Z');
    const freshMtime = Date.parse('2026-11-25T01:33:00Z');
    const crossStageMtime = Date.parse('2026-11-25T01:32:00Z');
    push('P7', '产物新鲜度：早于整轮开始的报告判为遗留（负向），本轮含跨阶段产物判有效',
      isArtifactFresh(staleMtime, roundStart) === false
      && isArtifactFresh(freshMtime, roundStart) === true
      && isArtifactFresh(crossStageMtime, roundStart) === true
      && isArtifactFresh(NaN, roundStart) === false,
      `stale=${isArtifactFresh(staleMtime, roundStart)} fresh=${isArtifactFresh(freshMtime, roundStart)} cross=${isArtifactFresh(crossStageMtime, roundStart)} nan=${isArtifactFresh(NaN, roundStart)}`);
  }

  // P8 ★ 归档报告同源性：generatedAt 早于阶段开始 / 缺失时间戳都必须拒绝（负向）
  {
    const stage = { startedAt: '2026-11-25T01:31:00.000Z' };
    const stale = { generatedAt: '2026-11-25T01:26:00.000Z' };
    const fresh = { generatedAt: '2026-11-25T01:32:10.000Z' };
    push('P8', 'eval 报告同源性：旧报告/无时间戳拒绝，本轮报告接受（负向）',
      isFreshProof(stale, stage) === false
      && isFreshProof(fresh, stage) === true
      && isFreshProof({}, stage) === false
      && isFreshProof(fresh, {}) === false,
      `stale=${isFreshProof(stale, stage)} fresh=${isFreshProof(fresh, stage)} empty=${isFreshProof({}, stage)}`);
  }

  // P9 ★ 回归：外层 scan 超时必须严格大于内层 pub deps 超时。
  //   实测事故（l2_pikapika）：两者都是 180s → 外层先杀 → scan 阶段 rc=null、
  //   stdoutBytes=0，内层那条"依赖下载超时(timeout)"的结构化结论永远写不出来，
  //   项目在账本里退化成"没跑到分型"。归因错了，下一刀就会切向代码而非网络。
  {
    const scanStage = STAGES.find((s) => s.id === 'scan');
    const outerGreater = (outer, inner) =>
      Number.isFinite(outer) && Number.isFinite(inner) && outer > inner;
    push('P9', 'scan 外层超时严格大于内层 pub deps 超时（负向：两者相等即红）',
      outerGreater(scanStage?.timeoutMs, SCAN_INNER_PUB_DEPS_TIMEOUT_MS) === true
      && outerGreater(180_000, 180_000) === false,
      `outer=${scanStage?.timeoutMs} inner=${SCAN_INNER_PUB_DEPS_TIMEOUT_MS} equalCase=${outerGreater(180_000, 180_000)}`);
  }

  // P16 ★ 回归（P-235）：triage 外层超时必须严格大于生态检索最坏耗时。
  //   实测事故（l3_proxypin git-r3）：30 插件 × 4 候选串行探测 pub.dev，240s 顶满被外杀，
  //   triage.json 未产出、后续阶段全部 skipped，账本退化成"没跑到分型"。
  {
    const triageStage = STAGES.find((s) => s.id === 'triage');
    const outerGreater = (outer, inner) =>
      Number.isFinite(outer) && Number.isFinite(inner) && outer > inner;
    push('P16', 'triage 外层超时严格大于生态检索最坏耗时（负向：两者相等即红）',
      outerGreater(triageStage?.timeoutMs, TRIAGE_PROBE_WORST_CASE_MS) === true
      && outerGreater(180_000, 180_000) === false,
      `outer=${triageStage?.timeoutMs} worst=${TRIAGE_PROBE_WORST_CASE_MS} equalCase=${outerGreater(180_000, 180_000)}`);
  }

  // P10 ★ adapters 必须夹在 patch 与 build 之间（负向：顺序颠倒必须红）
  //   实测风险：顺序颠倒时各阶段 rc 都是 0，只有"构建产物是否包含资产实现"这一事实
  //   不对；账本会全绿而实际没生效。
  {
    const ids = STAGES.map((s) => s.id);
    const swapped = ids.filter((id) => id !== 'adapters');
    swapped.splice(swapped.indexOf('build') + 1, 0, 'adapters');
    const pinLate = ids.filter((id) => id !== 'adapter-pin');
    pinLate.splice(pinLate.indexOf('build') + 1, 0, 'adapter-pin');
    const arktsLate = ids.filter((id) => id !== 'arkts-api');
    arktsLate.splice(arktsLate.indexOf('build') + 1, 0, 'arkts-api');
    push('P10', '阶段顺序 patch→adapters→arkts-api→adapter-pin→build 成立（负向：任一修复算子放到 build 之后即红）',
      pipelineOrderOk(ids) === true && pipelineOrderOk(swapped) === false
      && pipelineOrderOk(pinLate) === false && pipelineOrderOk(arktsLate) === false
      && pipelineOrderOk(['patch', 'build']) === false,
      `real=${pipelineOrderOk(ids)} adaptersLate=${pipelineOrderOk(swapped)} pinLate=${pipelineOrderOk(pinLate)} arktsLate=${pipelineOrderOk(arktsLate)}`);
  }

  // P11 ★ e2e 必须夹在 verify 与 eval 之间（负向：e2e 挪到 eval 之后必须红）
  {
    const ids = STAGES.map((s) => s.id);
    const swapped = ids.filter((id) => id !== 'e2e');
    swapped.splice(swapped.indexOf('eval') + 1, 0, 'e2e');
    push('P11', '阶段顺序 verify→e2e→eval 成立（负向：e2e 放到 eval 之后即红）',
      pipelineE2EOrderOk(ids) === true && pipelineE2EOrderOk(swapped) === false
      && pipelineE2EOrderOk(['verify', 'eval']) === false,
      `real=${pipelineE2EOrderOk(ids)} swapped=${pipelineE2EOrderOk(swapped)}`);
  }

  // P12 ★ 账本必须记录 e2eGate，且缺失阶段不得被默认成 true
  //   负向：e2e 闸门关闭时若账本写 true / 缺失时若写 true，都说明"没测=放行"。
  {
    const closed = summarizeGates([
      { id: 'e2e', gate: { id: 'e2e-probe', open: false } },
      { id: 'verify', gate: { id: 'device', open: true } },
    ]);
    const skipped = summarizeGates([{ id: 'verify', gate: { id: 'device', open: true } }]);
    const noGate = summarizeGates([{ id: 'e2e' }]);
    push('P12', 'gates.e2eGate 反映真实结论（负向：关闭记 true、缺失记 true 即红）',
      closed.e2eGate === false && skipped.e2eGate === null && noGate.e2eGate === null
      && closed.buildGate === null && closed.deviceGate === true,
      `closed=${closed.e2eGate} skipped=${skipped.e2eGate} noGate=${noGate.e2eGate} build=${closed.buildGate}`);
  }

  // P13 ★ 没有 e2e 接管时不得降级 V10（负向：--only verify 也降级即红）
  {
    push('P13', 'V10 降级必须同时满足有清单 + 本轮跑 e2e + 非 uitest 后端（负向：只跑 verify 或 uitest 后端也降级即红）',
      shouldDeferFeatures({ manifest: 'm.json', e2eScheduled: true }) === true
      && shouldDeferFeatures({ manifest: 'm.json', e2eScheduled: false }) === false
      && shouldDeferFeatures({ manifest: null, e2eScheduled: true }) === false
      && shouldDeferFeatures({ manifest: 'm.json', e2eScheduled: true, probeBackend: 'uitest' }) === false,
      'true/false/false/uitest=false');
  }

  // P14 ★ 工具链版本必须进账本，且解析不出来时给 null 而不是空串/猜测
  //   实测漂移：projects.yaml 声明 3.47.9-ohos-1.0.0，本机实际 3.50.0+ohos-1.3.2，
  //   旧账本只记 flutter 路径，查不到版本 —— 声明与实测矛盾却无人发现。
  {
    const ok = toolchainFromVersionJson({
      frameworkVersion: '3.50.0+ohos-1.3.2', dartSdkVersion: '3.14.0',
      frameworkRevision: 'efa62dbe3b', channel: '[user-branch]',
    });
    const empty = toolchainFromVersionJson(null);
    const blank = toolchainFromVersionJson({ frameworkVersion: '   ' });
    push('P14', '工具链事实：完整版本 JSON 解析出 framework/dart 版本；缺失或空白一律 null（负向）',
      ok.frameworkVersion === '3.50.0+ohos-1.3.2' && ok.dartSdkVersion === '3.14.0'
      && empty.frameworkVersion === null && blank.frameworkVersion === null
      && empty.dartSdkVersion === null,
      `ok=${ok.frameworkVersion}/${ok.dartSdkVersion} empty=${empty.frameworkVersion} blank=${blank.frameworkVersion}`);
  }

  // P15 ★ 从 flutter 可执行文件定位并解析 bin/cache/flutter.version.json。
  //   ★ 不许把"本机没装 flutter"当成自检失败：selftest_all 要在任何机器上确定性通过。
  //   有真 flutter 就用真的；没有就用临时 fixture 造一个同构的 version.json，
  //   两条路径都真实走 readToolchainFacts 的文件定位 + 解析逻辑。
  {
    const realBin = process.env.FLUTTER_BIN_FOR_SELFTEST
      || (process.env.PATH ?? '').split(path.delimiter)
        .map((d) => path.join(d, 'flutter'))
        .find((c) => isFileSync(c));
    let flutterBin = realBin;
    let mode = 'real';
    if (!realBin) {
      mode = 'fixture';
      const root = await mkdtemp(path.join(tmpdir(), 'fl-ver-'));
      const binDir = path.join(root, 'bin');
      const cacheDir = path.join(binDir, 'cache');
      await mkdir(cacheDir, { recursive: true });
      await writeFile(path.join(cacheDir, 'flutter.version.json'), JSON.stringify({
        frameworkVersion: '9.9.9+fixture', dartSdkVersion: '9.8.7', frameworkRevision: 'fixture', channel: 'fixture',
      }));
      flutterBin = path.join(binDir, 'flutter');
    }
    const facts = await readToolchainFacts(flutterBin);
    const expected = mode === 'real' ? null : '9.9.9+fixture';
    const ok = Boolean(facts.frameworkVersion && facts.dartSdkVersion)
      && (expected === null || facts.frameworkVersion === expected);
    push('P15', '从 flutter 可执行文件定位并读取 bin/cache/flutter.version.json（无真机 flutter 时用 fixture 覆盖同一路径）',
      ok, `mode=${mode} flutterBin=${flutterBin ?? 'null'} version=${facts.frameworkVersion}/${facts.dartSdkVersion}`);
  }

  return cases;
}

/** 只留做账本用的字段，避免把整个 triage/build JSON 再抄一遍。 */
function summarize(j) {
  return {
    ok: j?.ok ?? null,
    schema: j?.schema ?? null,
    gateId: j?.gate?.id ?? null,
    gateOpen: j?.gate?.open ?? null,
    blockers: j?.blockers ?? null,
    error: j?.error ? (typeof j.error === 'string' ? j.error : j.error.message ?? null) : null,
  };
}

/** 猜 hap：与 verify_device 同源规则，避免两处判据漂移时验收口径不一致。 */
async function guessHap(projectDir) {
  const candidates = [
    path.join(projectDir, 'build/ohos/hap/entry-default-signed.hap'),
    path.join(projectDir, 'ohos/entry/build/default/outputs/default/entry-default-signed.hap'),
    // P-242：Flutter module 的平台目录是 `.ohos/`
    path.join(projectDir, '.ohos/entry/build/default/outputs/default/entry-default-signed.hap'),
  ];
  for (const c of candidates) if (await isFile(c)) return c;
  return null;
}

await mainFn().then((code) => { process.exitCode = code; });
