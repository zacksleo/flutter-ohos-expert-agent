#!/usr/bin/env node
/**
 * doctor.mjs — 阶段 1 · 环境就绪
 *
 * 九类检测 + 6 项 ★ 判据（本 Skill 独有，常规环境脚本不查）。
 * 每项输出 { id, cls, title, status, critical, detail, evidence, autofix }。
 *
 * 实测口径：共 25 项检查，其中 ★ 6 项（九类内 3 项 + 独立 3 项）。
 * 旧注释写"5 项"，与代码不符；`--self-test` 的 D2 断言已锁死为 6。
 *
 * Gate 1 = 空工程也能 `flutter build hap` 并装机冷启。
 * 只要任何 critical 项 fail，`summary.gateOpen` 即为 false，不允许进入阶段 2。
 *
 * 为什么每项都要 evidence：环境问题的成本全在"爆发点离根因太远"——
 * 报 `No Hmos SDK found` 时，真实原因是路径填深了一层；报依赖解析失败时，
 * 真实原因是 ohpm 不在 PATH。只给 ✅/❌ 无法定位，必须留下可复核的原始证据。
 *
 * 用法：
 *   node doctor.mjs [--project <dir>] [--out <path>] [--json-only] [--fix]
 */

import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { statfsSync, unlinkSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  ARTIFACTS, HOME, ProbeReport, exists, isDir, isFile, readText, readJson,
  run, emit, parseArgs, main, probePlatform, classifyHost, resolveSdkRoot, readSdkPkgVersions,
  collectSdkAcrossRoots,
  resolveTool, resolveFlutter, walk, isUsableShell, ohosArtifactStatus, choosePathHit,
  evidenceFromRun, headLines, probeFileLock, classifyPathShadow, linuxCliPathEnv,
} from './shared/utils.mjs';
import { patchSemanticsRoleSlider } from './fix_flutter_sdk.mjs';
import {
  detect as detectDevecoCli, install as installDevecoCli,
  probeGlobalWritable, inferChannel, DEVECO_CLI_PKG, DEVECO_CLI_BIN,
  INSTALL_DEFAULT_TIMEOUT_MS,
} from './shared/deveco-cli.mjs';

const SEMVER_MIN_JDK = 17;

/**
 * 解析 `df -k <dir>` 的可用空间（第 4 列，KB）。
 *
 * HarmonyOS / toybox 的 df 只打表头、不打数据行（实测本机 API 26 2in1），
 * 这时必须返回 null 让调用方走 statfs 兜底，而不是把 NaN 当成"读到了"。
 */
export function parseDfAvailKb(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null; // 只有表头（HarmonyOS toybox 实测）或空输出
  const cols = lines[1].split(/\s+/);
  const n = Number(cols[3]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** statfs 兜底：df 不可用时用 Node 原生 statfs 读同一块盘。 */
export function statfsAvailGb(dir) {
  try {
    const st = statfsSync(dir);
    const bytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    return bytes / 1024 ** 3;
  } catch {
    return null;
  }
}

/** flutter_tools/pubspec.yaml 是否含 SSH 形式的 git 依赖（E2 的真正根因）。 */
export function pubspecHasSshGit(text) {
  if (text == null) return null; // 文件不可读 = 未知，不等于"有"
  return String(text)
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .some((l) => /git@|ssh:\/\//.test(l));
}

/**
 * SDK 来源判定 —— 区分"依赖解析会不会炸"和"换台机器能不能复现"。
 *
 * 实测（2026-11-24，HarmonyOS PC / Flutter 3.50.0+ohos-1.3.2）：
 *   repositoryUrl = git@atomgit.com:...（SSH），但
 *   packages/flutter_tools/pubspec.yaml 内**没有**任何 SSH 依赖，
 *   flutter pub get / flutter build hap 全部成功。
 * 旧实现只看 repositoryUrl 就判 critical fail，等于用代理指标替代根因，
 * 会把能正常构建的环境锁死在 Gate 1 之外。
 *
 * @returns {{status:'pass'|'warn'|'fail'|'skip', critical:boolean, reason:string}}
 */
export function classifyFlutterSource({ repositoryUrl, pubspecText } = {}) {
  const repo = repositoryUrl ?? null;
  if (!repo) {
    return { status: 'skip', critical: false, reason: 'repositoryUrl 未记录（老版本 SDK 无此字段 或 版本文件不可读）' };
  }
  const sshInPubspec = pubspecHasSshGit(pubspecText);
  if (sshInPubspec === true) {
    return {
      status: 'fail',
      critical: true,
      reason: `flutter_tools/pubspec.yaml 含 SSH 形式 git 依赖，依赖解析会卡在 Resolving dependencies（E2 根因）`,
    };
  }
  if (/^git@|^ssh:\/\//.test(repo)) {
    return {
      status: 'warn',
      critical: false,
      reason: sshInPubspec == null
        ? `repositoryUrl 是 SSH（${repo}），且 flutter_tools/pubspec.yaml 不可读 —— 无法确认 E2 根因；当前不阻塞`
        : `repositoryUrl 是 SSH（${repo}），但 flutter_tools/pubspec.yaml 无 SSH 依赖 —— 依赖解析不受影响；仅换机时需凭据`,
    };
  }
  return { status: 'pass', critical: false, reason: `repositoryUrl 是 HTTPS（${repo}）` };
}

// ─────────────────────────────────────────────────────────────
// 缺环境时的人工指引 —— 统一指回 references/env-matrix.md §9
//
// ★ 为什么抽成纯函数：本机环境永远齐全，这些失败分支平时一次都跑不到；
//   抽出来才能被自检直接验证，而不是把指引只写进 evidence 文案
//   （文案一改断言就失效，见 P-59 同族教训）。
// ★ nextActions 是 ProbeReport 的白名单字段，utils.mjs 必须同步转发。
// ─────────────────────────────────────────────────────────────
export const ENV_SETUP_DOC = 'references/env-matrix.md';
export const ENV_SETUP_SECTION = '9';
/** --fix 真正会执行安装的检查项 id 白名单。加项必须同步改安装分支与 D17。 */
export const AUTOFIX_INSTALLABLE_IDS = Object.freeze(['env.tool.devecocli']);

export function envSetupRef() {
  return `${ENV_SETUP_DOC} §${ENV_SETUP_SECTION}`;
}
export function envSetupActions(detail) {
  return [
    `按 ${envSetupRef()} 准备：${detail}`,
    '本 Skill 不会自动下载安装 SDK，也不会改写 shell 配置；只有 devecocli 可用 --fix 补装',
    '备好后重跑 node "$SKILL_DIR"/scripts/doctor.mjs --project . --json-only，确认 gate.open === true',
  ];
}
/** 缺组件时的统一失败检查项（真实分支与自检共用，不许各写一份）。 */
export function missingEnvCheck({ detail, evidence, critical = true }) {
  return {
    status: 'fail',
    critical,
    detail,
    evidence,
    nextActions: envSetupActions(detail),
  };
}

// ─────────────────────────────────────────────────────────────
// 九类检测
// ─────────────────────────────────────────────────────────────

/** ① 架构 —— 决定"目标设备从哪来"：本机即设备 / 官方模拟器 / 无处运行 */
async function checkArchitecture(rep) {
  const p = probePlatform();
  const host = classifyHost(p);
  await rep.guarded('env.arch', 'arch', '主机架构与目标设备可用性', async () => {
    const detail = {
      'native-ohos': `HarmonyOS 主机（${p.arch}）本身即目标设备（ohos-local），无需模拟器`,
      emulator: `${p.platform}/${p.arch} 支持官方模拟器`,
      'cross-build': `Linux ${p.arch} 可交叉构建 HAP（实测 debug 出包）；无官方模拟器，设备验证需连接真机或第三方设备`,
      unsupported: `${p.platform}/${p.arch} 既非 HarmonyOS 本机、也不支持官方模拟器，且未验证可交叉构建`,
    }[host.mode];
    return {
      status: host.ok ? 'pass' : 'fail',
      critical: host.critical,
      detail,
      evidence: [
        `process.platform=${p.platform} process.arch=${p.arch}`,
        `hostMode=${host.mode}`,
        '判据：先看宿主能否直接承载目标设备，再看模拟器；两者是并列路径，不是替代关系',
        '  native-ohos：flutter devices 报 ohos-local，build hap 产物直接装宿主',
        '  emulator：官方仅 macOS(arm64) / Windows(x64)；ohos-3.22+ 要求 ARM 模拟器',
        '  cross-build：Linux x64 可 flutter build hap（2026-12-04 WSL2 实测），但无官方模拟器；设备验证需外部真机',
        p.emulatorNote ?? '',
        host.mode === 'native-ohos' ? '本机为 HarmonyOS PC（2in1），模拟器支持与否与本机运行无关' : '',
        host.mode === 'cross-build' ? 'Linux 构建能力与模拟器可用性并列：只缺模拟器，不缺交叉编译' : '',
      ].filter(Boolean).join('\n'),
    };
  });
}

/** ② 磁盘 —— 构建产物与 oh_modules 都很占地方 */
async function checkDisk(rep, projectDir) {
  await rep.guarded('env.disk', 'disk', '磁盘可用空间', async () => {
    // Node 无跨平台 df，用 statfs 不可移植；改为不阻塞的软提示，仅报工程所在盘
    const r = await run(process.platform === 'win32' ? 'wmic' : 'df', process.platform === 'win32'
      ? ['logicaldisk', 'get', 'size,freespace,caption']
      : ['-k', projectDir], { timeoutMs: 8_000 });
    // df -k 第二行是目标盘，第 4 列是可用 KB。
    // HarmonyOS toybox 的 df 只打表头（实测 API 26 2in1），此时用 statfsSync 兜底 ——
    // 同一块盘、同一个口径，不需要再依赖某条外部命令的输出格式。
    const availKb = r.ok ? parseDfAvailKb(r.stdout) : null;
    let availGb = availKb == null ? null : availKb / 1024 / 1024;
    let source = 'df';
    if (availGb == null) {
      availGb = statfsAvailGb(projectDir);
      source = 'statfs';
    }
    if (availGb == null) {
      return {
        status: 'skip',
        detail: '无法读取磁盘信息（df 与 statfs 均失败，不影响构建）',
        evidence: evidenceFromRun(r, { maxLines: 4 }),
      };
    }
    // 一次 release 构建 + oh_modules 大约需要 3–5 GB 余量
    const ok = availGb >= 5;
    return {
      status: ok ? 'pass' : 'warn',
      critical: false,
      detail: `可用 ${availGb.toFixed(1)} GB（来源：${source}）${ok ? '' : '（低于建议的 5 GB）'}`,
      evidence: [
        evidenceFromRun(r, { maxLines: 4 }),
        `fallback=${source}`,
        source === 'statfs'
          ? '说明：df 输出无数据行（HarmonyOS toybox 实测），已改用 Node fs.statfsSync 读取同一目录所在盘'
          : '',
      ].filter(Boolean).join('\n'),
    };
  });
}

/** ③ JDK —— ≥ 17，不是恰好 17 */
async function checkJdk(rep) {
  await rep.guarded('env.jdk', 'jdk', 'JDK 版本 ≥ 17', async () => {
    const r = await run('java', ['-version']);
    const text = `${r.stdout}\n${r.stderr}`;
    if (!r.ok && !text.trim()) {
      return {
        status: 'fail',
        critical: true,
        detail: 'java 不在 PATH',
        evidence: evidenceFromRun(r, { maxLines: 4 }),
        autofix: null,
      };
    }
    // 形如 openjdk version "25.0.2" 2026-01-20
    const m = text.match(/(?:openjdk|java)\s+version\s+"([^"]+)"/i) || text.match(/version\s+"([^"]+)"/i);
    const raw = m?.[1] ?? null;
    if (!raw) {
      return { status: 'warn', detail: '无法解析 JDK 版本字符串', evidence: headLines(text, 4) };
    }
    // 兼容 1.8.0_x 老格式
    const major = raw.startsWith('1.') ? Number(raw.split('.')[1]) : Number(raw.split('.')[0]);
    const ok = Number.isFinite(major) && major >= SEMVER_MIN_JDK;
    return {
      status: ok ? 'pass' : 'fail',
      critical: !ok,
      detail: `JDK ${raw}（major=${major}，要求 ≥ ${SEMVER_MIN_JDK}）`,
      evidence: [
        evidenceFromRun(r, { maxLines: 4 }),
        `判据：≥ ${SEMVER_MIN_JDK} 即可，不要求恰好是 17`,
        `本机 JBR 由 DevEco Studio 自带，必要时可切换到该 JBR`,
      ].join('\n'),
    };
  });
}

/**
 * ④b 工程所在卷是否支持文件锁。
 *
 * 【真机】HarmonyOS PC（API 26）：`/tmp`（hmfs）上 `RandomAccessFile.lockSync()` 返回
 *   FileSystemException (OS Error: Permission denied, errno = 13)。flutter_tools 的
 *   `runLocked()` 只对 UnimplementedError/UnsupportedError 放行，对 FileSystemException
 *   **每 50ms 重试且没有超时** → `flutter pub get` 永久挂在
 *   "Waiting for another flutter command to release the Swift Package Manager lock..."。
 *   这个检查把"工程放在不支持的卷上"从无限挂起变成 Gate 1 的一条 fail。
 */
async function checkProjectVolumeLock(rep, ctx) {
  await rep.guarded('env.project.lock', 'env', '工程目录支持文件锁（flutter 的 SwiftPM 锁依赖 flock）', async () => {
    const f = ctx.flutter ?? await resolveFlutter({ cwd: ctx.projectDir });
    const dartBin = f?.sdkRoot
      ? path.join(f.sdkRoot, 'bin', 'cache', 'dart-sdk', 'bin', 'dart')
      : null;
    if (!dartBin || !(await isFile(dartBin))) {
      return {
        status: 'skip',
        detail: 'Flutter/Dart 未就位，无法探测文件锁（不代表通过）',
        evidence: `dartBin=${dartBin ?? '(null)'}`,
      };
    }
    const dir = path.join(ctx.projectDir, '.flutter-ohos');
    const r = await probeFileLock({ dartBin, dir });
    if (r.ok === true) return { status: 'pass', detail: r.detail, evidence: r.evidence };
    if (r.ok === false) {
      return {
        status: 'fail',
        critical: true,
        detail: r.detail,
        evidence: `${r.evidence}\n工程目录：${ctx.projectDir}`,
        nextActions: [
          '把工程迁到支持文件锁的卷（如 ~/projects/<工程>）后重跑 doctor',
          '迁移后应看到 env.project.lock=pass 且 evidence 里出现 LOCK_OK',
        ],
      };
    }
    return { status: 'warn', detail: r.detail, evidence: r.evidence };
  });
}

/** ④ Flutter —— 是否 ohos 分支 + 版本权威来源 + 来源可复现性 */
async function checkFlutter(rep, ctx) {
  // 4.1 二进制可用性与分支标识 —— 定位会回填 ctx.flutter
  await rep.guarded('env.flutter.bin', 'flutter', 'Flutter 可用且为 ohos 分支', async () => {
    const f = await resolveFlutter({ cwd: ctx.projectDir });
    ctx.flutter = f;
    if (!f.path) {
      return missingEnvCheck({
        detail: '找不到 Flutter SDK（PATH / fvm / 常见路径均未命中）',
        evidence: [
          '已尝试的查找路径：',
          '  1. PATH（which flutter）',
          '  2. ~/fvm/versions/<fork>/<version>/bin/flutter',
          '  3. /usr/local/flutter、~/flutter、~/dev/flutter',
          '',
          '修法：fvm 装一个 ohos 分叉的正式版；详见 ' + envSetupRef(),
        ].join('\n'),
      });
    }

    const r = await run(f.path, ['--version'], { timeoutMs: 120_000 });
    if (!r.ok) {
      return missingEnvCheck({
        detail: `找到 ${f.path} 但执行失败`,
        evidence: [
          `source=${f.source}`,
          evidenceFromRun(r, { maxLines: 10 }),
        ].join('\n'),
      });
    }
    const text = `${r.stdout}\n${r.stderr}`;
    const isOhos = /ohos/i.test(text);

    // 把候选清单也报出来 —— "选了哪个版本、为什么"必须可复核
    const candLines = f.candidates.map((c, i) => {
      const sel = i === 0 ? '← 选中' : '';
      const flags = [
        c.setup ? 'setup' : 'not-setup',
        /^https:/.test(c.repositoryUrl ?? '') ? 'https' : /^git@|^ssh:/.test(c.repositoryUrl ?? '') ? '⚠️ssh' : 'repo?',
        c.version ?? 'version?',
      ].join('/');
      return `  ${i + 1}. ${c.source} [${flags}] priority=${c.sourcePriority ?? '?'} reason=${c.priorityReason ?? '?'} ${sel}`;
    });

    return {
      status: isOhos ? 'pass' : 'fail',
      critical: !isOhos,
      nextActions: isOhos ? [] : envSetupActions('当前 Flutter 不是 ohos 分叉，无法构建 hap'),
      detail: isOhos
        ? `flutter --version 含 ohos 标识（来源：${f.source}）`
        : `flutter --version 不含 ohos 标识 —— 这不是 ohos 版 SDK，无法构建 hap`,
      evidence: [
        `path=${f.path}`,
        `source=${f.source}`,
        `preferredFromFvmrc=${f.preferredFromFvmrc ?? '(none)'}`,
        '',
        '候选与选取理由（.fvmrc 指定 > CPF 稳定版 > CPF 预发布 > 其它稳定版 > 预发布 / HTTPS > SSH）：',
        ...candLines,
        '',
        evidenceFromRun(r, { maxLines: 8 }),
        isOhos ? '' : '修法：fvm fork add ohos <repo> && fvm install ohos/<分支或tag>；详见 references/env-matrix.md',
      ].filter(Boolean).join('\n'),
    };
  });

  // 4.2 版本权威来源 —— 读 flutter.version.json，不读分支名/目录名
  await rep.guarded('env.flutter.version_json', 'flutter', 'Flutter 版本（权威来源 flutter.version.json）', async () => {
    const f = ctx.flutter ?? await resolveFlutter();
    if (!f.sdkRoot) {
      return {
        status: 'skip',
        detail: 'Flutter SDK 未定位，无法读取版本文件',
        evidence: `resolveFlutter 未找到可用 SDK（候选数=${f.candidates?.length ?? 0}），已尝试：\n${(f.candidates ?? []).map((c) => `${c.source}: ${c.path ?? '(无路径)'}`).join('\n') || '(无候选记录)'}`,
      };
    }
    const vjPath = path.join(f.sdkRoot, 'bin', 'cache', 'flutter.version.json');
    const { value, error } = await readJson(vjPath);
    if (error || !value) {
      return {
        status: 'warn',
        detail: 'flutter.version.json 不可读（可能尚未首次初始化）',
        evidence: `path=${vjPath}\nerror=${error}\n修法：跑一次 "${f.path}" --version 触发首次初始化`,
      };
    }
    const fv = value.frameworkVersion ?? null;
    const dart = value.dartSdkVersion ?? null;
    const repo = value.repositoryUrl ?? null;
    ctx.flutterVersion = value;
    return {
      status: 'pass',
      detail: `frameworkVersion=${fv} dartSdkVersion=${dart}`,
      evidence: [
        `path=${vjPath}`,
        `frameworkVersion=${fv}`,
        `dartSdkVersion=${dart}`,
        `channel=${value.channel ?? '(none)'}`,
        `repositoryUrl=${repo ?? '(none)'}`,
        `engineRevision=${value.engineRevision ?? '(none)'}`,
        '判据：版本以本文件为准，不看分支名与目录名',
        '  （用 type == "release" 判断装成功与否会误判：分支装的版本 type 显示 unknownRef，但完全可用）',
      ].join('\n'),
    };
  });

  // 4.2b OHOS 引擎工件完整性 —— `flutter test` / `build hap` 真正要用的 debug/release har（profile 可选）
  //
  // ★ macOS 实测（2026-11-28，3.50.0+ohos-1.0.0）：
  //   `bin/internal/dart-sdk-url.ohos` 把 tag 里的 `+` 写成 `%252B`，AtomGit 当前
  //   路由要 `%2B`，`flutter precache --ohos` 三档工件全部 404。表现是
  //   `flutter test` 第一步 “Failed to download ...” 而退出码只给 1，很容易被
  //   误判成工程问题。这里在 Gate 1 就把“缺哪档、URL 是否双重编码”说清楚。
  await rep.guarded('env.flutter.ohos_artifacts', 'flutter', 'OHOS 引擎工件完整（build/test 前置）', async () => {
    const f = ctx.flutter ?? await resolveFlutter({ cwd: ctx.projectDir });
    if (!f.sdkRoot) {
      return {
        status: 'skip',
        detail: 'Flutter SDK 未定位，无法检查 OHOS 引擎工件',
        evidence: 'resolveFlutter 未找到 SDK；先修 env.flutter.bin',
      };
    }
    const st = await ohosArtifactStatus(f.sdkRoot);
    const fixLines = [
      '# 1) 仅当 URL 被双重编码时：把 dart-sdk-url.ohos 里的 %252B 改回 %2B',
      `node -e "const f='${path.join(f.sdkRoot, 'bin', 'internal', 'dart-sdk-url.ohos').replace(/'/g, "\\'")}';const fs=require('fs');let s=fs.readFileSync(f,'utf8');fs.writeFileSync(f,s.replace(/%252B/g,'%2B'))"`,
      `# 2) 重新下载缺失的 OHOS 引擎工件（debug/release 必需，profile 可选）`,
      `"${f.path}" precache --ohos`,
    ].join('\n');

    const verdict = judgeOhosArtifacts(st);
    const evidence = [
      `sdkRoot=${f.sdkRoot}`,
      `version=${st.version ?? '(unknown)'}`,
      `missingCritical=${(st.missingCritical ?? []).map((m) => `${m.mode}: ${m.path}`).join(' | ') || '(none)'}`,
      `missingOptional=${(st.missingOptional ?? []).map((m) => m.mode).join(' | ') || '(none)'}`,
      `brokenUrls=${st.brokenUrls.map((b) => `${b.key} -> ${b.url}`).join(' | ') || '(none)'}`,
      `checked=debug[ohos-arm64|ohos-x64] release[ohos-arm64|ohos-x64] profile[ohos-arm64|ohos-x64]`,
      `config=${st.configPath}`,
    ];
    if (verdict.status === 'pass' || verdict.status === 'warn') {
      return {
        status: verdict.status,
        critical: verdict.critical,
        detail: verdict.detail,
        evidence: evidence.join('\n'),
      };
    }
    return {
      status: verdict.status,
      critical: verdict.critical,
      detail: `${verdict.detail} —— build/test 会在这里失败`,
      evidence: [
        ...evidence,
        '根因（实测）：AtomGit releases/download 路由对 `+` 解码两层；tag 含 + 时 %252B 会 404，%2B 可用',
        '修法：',
        fixLines,
      ].join('\n'),
      autofix: {
        applied: false,
        available: verdict.autofixAvailable === true,
        action: fixLines,
        skipReason: '修改 Flutter SDK 内部配置并下载工件必须由用户显式执行（doctor --fix 不碰 SDK）',
      },
    };
  });

  // 4.2c 3.50.0+ohos-1.0.0 的 SemanticsRole.slider 穷尽匹配缺口
  //
  // ★ macOS 实测：新 engine 的 dart:ui 已含 SemanticsRole.slider，但 framework
  //   仍留着 TODO(ohos) 注释、switch 少一个分支，Dart 3.14 直接判“非穷尽”编译失败。
  //   `fix_flutter_sdk.mjs` 是显式修复入口；这里只判定，不在 doctor 里偷偷改 SDK。
  await rep.guarded('env.flutter.semantics_slider', 'flutter', 'SemanticsRole.slider 穷尽匹配（按 engine 枚举判定）', async () => {
    const f = ctx.flutter ?? await resolveFlutter({ cwd: ctx.projectDir });
    if (!f.sdkRoot) {
      return { status: 'skip', detail: 'Flutter SDK 未定位', evidence: '先修 env.flutter.bin' };
    }
    const file = path.join(f.sdkRoot, 'packages', 'flutter', 'lib', 'src', 'semantics', 'semantics.dart');
    const text = await readText(file);
    if (text == null) {
      return { status: 'skip', detail: 'framework 源码不存在（非源码安装）', evidence: `checked ${file}` };
    }
    const engineText = await readText(path.join(f.sdkRoot, 'bin', 'cache', 'pkg', 'sky_engine', 'lib', 'ui', 'semantics.dart'));
    const enumBody = engineText == null
      ? null
      : /enum\s+SemanticsRole\s*\{([\s\S]*?)\n\}/.exec(engineText)?.[1] ?? null;
    const hasSliderMember = enumBody == null ? true : /\bslider\b/.test(enumBody);
    const fix = patchSemanticsRoleSlider(text, { hasSliderMember });
    const verdict = judgeSemanticsSlider(fix);
    if (verdict.status === 'pass') {
      return { status: 'pass', critical: false, detail: verdict.detail, evidence: `file=${file} status=${fix.status}` };
    }
    if (verdict.status === 'fail') {
      const action = 'node "$SKILL_DIR"/scripts/fix_flutter_sdk.mjs --project . --apply';
      return {
        status: 'fail',
        critical: true,
        detail: verdict.detail,
        evidence: [
          `file=${file}`,
          `status=${fix.status}`,
          '实测错误：The type \'SemanticsRole\' is not exhaustively matched ... \'SemanticsRole.slider\'',
          'DEBUG 风险：补 `_unimplemented` 会在 assert 中抛 FlutterError；必须补 `_noCheckRequired`',
          '修法（只加一行，不动其它分支）：',
          action,
        ].join('\n'),
        autofix: {
          applied: false,
          available: verdict.autofixAvailable === true,
          action,
          skipReason: '修改 Flutter SDK 源码必须由用户显式执行（doctor --fix 不碰 SDK）',
        },
      };
    }
    return { status: 'skip', critical: false, detail: verdict.detail, evidence: `file=${file} status=${fix.status}` };
  });

  // 4.3 来源可复现性 / E2 根因 —— 判据必须是 pubspec 里的 SSH 依赖，不是 remote 的显示形式
  //
  // ★ 实测反例（2026-11-24，HarmonyOS PC）：
  //   origin = git@atomgit.com:oh-flutter/flutter_flutter.git，
  //   但 packages/flutter_tools/pubspec.yaml 无任何 SSH 依赖，
  //   flutter pub get / flutter build hap 均成功。
  //   → 「repositoryUrl 是 SSH」只是**代理指标**；真正的炸点是 flutter_tools 的 git 依赖 URL。
  //   继续用代理指标判 critical，会把能构建的环境锁死在 Gate 1 外（本次测试的真实发现）。
  await rep.guarded('env.flutter.source', 'flutter', 'SDK 来源可复现 / E2 根因', async () => {
    const v = ctx.flutterVersion;
    const repo = v?.repositoryUrl ?? null;
    const f = ctx.flutter ?? await resolveFlutter();
    let pubspecText = null;
    let pubspecPath = null;
    if (f.sdkRoot) {
      pubspecPath = path.join(f.sdkRoot, 'packages', 'flutter_tools', 'pubspec.yaml');
      pubspecText = await readText(pubspecPath).catch(() => null);
    }
    const verdict = classifyFlutterSource({ repositoryUrl: repo, pubspecText });
    return {
      status: verdict.status,
      critical: verdict.critical,
      detail: verdict.reason,
      evidence: [
        `repositoryUrl=${repo ?? '(none)'}`,
        `flutter_tools/pubspec.yaml=${pubspecPath ?? '(flutter SDK 未定位)'}`,
        `pubspecReadable=${pubspecText != null}`,
        `pubspecHasSshGit=${pubspecHasSshGit(pubspecText)}`,
        verdict.status === 'skipped' || verdict.status === 'skip'
          ? '检查项依赖 env.flutter.version_json 的结果'
          : '',
        verdict.status === 'fail'
          ? '修法：把 flutter_tools/pubspec.yaml 里的 git 依赖 URL 改为 HTTPS，删 bin/cache/flutter_tools.stamp 后重跑'
          : '',
        verdict.status === 'warn'
          ? '判据依据（实测）：repositoryUrl 只是 SDK 仓库的 remote 显示，不等于依赖解析输入；以 pubspec 内容为准'
          : '',
      ].filter(Boolean).join('\n'),
    };
  });

  // 4.4 .fvmrc 别名可移植性
  await rep.guarded('env.fvmrc', 'flutter', '.fvmrc 使用标准别名', async () => {
    const cwd = process.cwd();
    const fvmrcPath = path.join(cwd, '.fvmrc');
    if (!(await isFile(fvmrcPath))) {
      return { status: 'skip', detail: '工程无 .fvmrc（未使用 fvm，可忽略）', evidence: `checked ${fvmrcPath}` };
    }
    const { value, error } = await readJson(fvmrcPath);
    if (error) {
      return { status: 'warn', detail: '.fvmrc 解析失败', evidence: `path=${fvmrcPath}\nerror=${error}` };
    }
    const spec = value.flutter ?? value.fvm ?? JSON.stringify(value);
    // 标准别名是 ohos / flutter_ohos；本机自建别名（如 nutpi）在别人机器上不存在
    const m = String(spec).match(/^([a-zA-Z0-9_-]+)\//);
    const alias = m?.[1] ?? null;
    const isStandard = alias == null || ['ohos', 'flutter_ohos'].includes(alias);
    return {
      status: isStandard ? 'pass' : 'warn',
      critical: false,
      detail: isStandard
        ? `.fvmrc 别名可移植（${spec}）`
        : `.fvmrc 使用本机自建别名 "${alias}"，别人机器上不存在，fvm install 会直接失败`,
      evidence: [
        `path=${fvmrcPath}`,
        `flutter=${spec}`,
        isStandard ? '' : '修法：改为标准别名 ohos / flutter_ohos；benchmarks 里记录 frameworkVersion（权威）而非别名',
      ].filter(Boolean).join('\n'),
    };
  });
}

/** ⑤ DevEco / SDK —— 含 ★「路径来源分级」与「DEVECO_SDK_HOME 层级正确性」 */
async function checkDeveco(rep) {
  // ★ 判据 1：SDK 路径的实际命中层级（官方只查 env，不查优先级）
  let sdk = null;
  await rep.guarded('env.sdk.priority', 'deveco', '★ SDK 路径来源与命中层级', async () => {
    sdk = await resolveSdkRoot();
    if (!sdk.resolved) {
      return missingEnvCheck({
        detail: '四级来源全部未命中，找不到 SDK 根目录',
        evidence: sdk.evidence,
      });
    }
    // 命中 PATH 反推层说明 env 没设对 —— 能跑但不可复现
    const viaEnv = ['flutter config --ohos-sdk', 'OHOS_HOME', 'OHOS_SDK_HOME'].includes(sdk.hitLayer);
    return {
      status: viaEnv ? 'pass' : 'warn',
      critical: false,
      detail: `SDK 根 = ${sdk.resolved}（命中层：${sdk.hitLayer}）`,
      evidence: [
        sdk.evidence,
        '',
        `resolved=${sdk.resolved}`,
        `hitLayer=${sdk.hitLayer}`,
        viaEnv
          ? '配置层生效，可复现'
          : `⚠️ 靠「${sdk.hitLayer}」命中而非显式配置：当前机器能跑，但换机器/换 shell 会失效。建议显式设置 HOS_SDK_HOME 或 flutter config --ohos-sdk`,
        sdk.overriddenByHigherPriority.length
          ? `被更高优先级覆盖的候选：\n${sdk.overriddenByHigherPriority.map((o) => `  ${o.layer}=${o.value}`).join('\n')}`
          : '',
      ].filter(Boolean).join('\n'),
    };
  });

  // ★ 判据 2：DEVECO_SDK_HOME 层级正确性
  await rep.guarded('env.sdk.level', 'deveco', '★ DEVECO_SDK_HOME 层级正确', async () => {
    const raw = process.env.DEVECO_SDK_HOME ?? null;
    const hmosHome = process.env.HOS_SDK_HOME ?? null;
    const lines = [];
    lines.push(`DEVECO_SDK_HOME=${raw ?? '(not set)'}`);
    lines.push(`HOS_SDK_HOME=${hmosHome ?? '(not set)'}`);

    const candidate = raw ?? hmosHome;
    if (!candidate) {
      return {
        status: 'warn',
        critical: false,
        detail: `DEVECO_SDK_HOME / HOS_SDK_HOME 均未设置（当前靠「${sdk?.hitLayer ?? '未知层'}」命中，能跑但不可复现）`,
        evidence: [...lines, `实际解析到的 SDK 根：${sdk?.resolved ?? '(null)'}`].join('\n'),
      };
    }
    // 正确值 = $TOOL_HOME/sdk；错误值 = .../sdk/default（填深一层）
    const tooDeep = /[\\/]sdk[\\/](default|openharmony|hms)\/?$/.test(candidate);
    if (tooDeep) {
      const fixed = path.dirname(candidate);
      return {
        status: 'fail',
        critical: true,
        detail: `填深了一层：应为 "$TOOL_HOME/sdk"，当前是 ".../sdk/${path.basename(candidate)}"`,
        evidence: [
          ...lines,
          `判定：路径以 /sdk/${path.basename(candidate)} 结尾 —— 这是猜错层级的典型形态`,
          `正确值应为：${fixed}`,
          '症状：报 "No Hmos SDK found. Try setting HOS_SDK_HOME"，而错的是路径层级不是配置项名',
        ].join('\n'),
        autofix: { applied: false, action: `export DEVECO_SDK_HOME="${fixed}"`, ok: false },
      };
    }
    // 检查该层下是否真有 default/openharmony 或 default/hms
    const hasDefault = await isDir(path.join(candidate, 'default'));
    const hasOh = hasDefault && await isDir(path.join(candidate, 'default', 'openharmony'));
    const hasHms = hasDefault && await isDir(path.join(candidate, 'default', 'hms'));
    lines.push(`存在 ${candidate}/default = ${hasDefault}`);
    lines.push(`存在 ${candidate}/default/openharmony = ${hasOh}`);
    lines.push(`存在 ${candidate}/default/hms = ${hasHms}`);
    return {
      status: (hasOh || hasHms) ? 'pass' : 'fail',
      critical: !(hasOh || hasHms),
      detail: (hasOh || hasHms)
        ? `层级正确，含 ${[hasOh && 'openharmony', hasHms && 'hms'].filter(Boolean).join(' + ')}`
        : '目录存在但缺少 default/openharmony 与 default/hms',
      evidence: lines.join('\n'),
    };
  });

  // ★ 判据 3：读 sdk-pkg.json 取 compatibleSdkVersion（不可猜）
  await rep.guarded('env.sdk.pkg_version', 'deveco', '★ compatibleSdkVersion 来自 sdk-pkg.json', async () => {
    if (!sdk?.resolved) {
      return {
        status: 'skip',
        detail: 'SDK 根未解析，跳过',
        evidence: `resolveSdkRoot.resolved=null\n各层探测结果：\n${sdk?.evidence ?? '(sdk 对象为空)'}`,
      };
    }
    const r = await readSdkPkgVersions(sdk.resolved);
    if (!r.results.length) {
      return {
        status: 'fail',
        critical: true,
        detail: '未找到 sdk-pkg.json —— compatibleSdkVersion 将无法确定',
        evidence: r.evidence,
      };
    }
    const lowest = r.lowest;
    return {
      status: 'pass',
      critical: false,
      detail: `可用版本 ${r.results.length} 个；最低 API ${lowest.apiVersion} ⇒ compatibleSdkVersion="${lowest.compatibleSdkVersion}"`,
      evidence: [
        r.evidence,
        '',
        '判据：此字段不可猜。实测三种猜法三种报错：',
        '  "5.1.0(18)" → 18 cannot be lower than 24（低于工具链下限）',
        '  "5.0.5(24)" → 00303083（API 号对了，但版本名与 API 号的组合不对）',
        '  读出来的值 → 通过',
        '',
        '⚠️ 两个字段陷阱（本机实测）：',
        '  1. 字段嵌套在 data 下，顶层取值会拿到 meta.version=1.0.0',
        '  2. data.version 是 26.0.0.105（带构建号），不能直接用；要 data.platformVersion=26.0.0',
      ].join('\n'),
    };
  });

  // SDK API 版本覆盖度 —— 跨所有候选根聚合（SDK 可能分散在多个安装位置，
  // 只读命中的单一根会漏掉别处的 API 26，把已装齐的双版本误报成 warn）
  await rep.guarded('env.sdk.api_versions', 'deveco', 'SDK API 版本数量', async () => {
    // 跨所有候选根聚合（collectSdkAcrossRoots 已去重、按 apiVersion 排序）
    const collected = await collectSdkAcrossRoots(sdk?.resolved ?? null);

    // apiVersion → 该版本所在的根（同一 api 多根时都记录）
    const apiToRoots = new Map();
    for (const v of collected.versions) {
      const a = Number(v.apiVersion);
      if (!apiToRoots.has(a)) apiToRoots.set(a, new Set());
      apiToRoots.get(a).add(v.root);
    }
    const apis = [...apiToRoots.keys()].sort((a, b) => a - b);
    if (!apis.length) {
      return {
        status: 'skip',
        detail: '所有候选根均无可用 SDK 元数据',
        evidence: `扫描了 ${collected.roots.length} 个候选根：\n${collected.evidence}`,
      };
    }
    // 设计目标是 API 20 与 API 26 双版本（跨版本兼容性验证）
    const has20 = apis.some((a) => a === 20);
    const has26 = apis.some((a) => a >= 26);
    const status = (has20 && has26) ? 'pass' : 'warn';
    return {
      status,
      critical: false,
      detail: `已安装 API：${apis.join(', ')}${has20 ? '' : '（缺 API 20）'}${has26 ? '' : '（缺 API 26+）'}`,
      evidence: [
        '逐根扫描结果：',
        ...collected.evidence.split('\n').map((l) => `  ${l}`),
        '',
        ...apis.map((a) => `API ${a} 位于：${[...apiToRoots.get(a)].join('；')}`),
        '',
        has20 ? 'API 20 存在' : '⚠️ 缺 API 20：无法验证跨版本兼容性',
        has26 ? 'API 26+ 存在' : '⚠️ 缺 API 26+',
      ].join('\n'),
    };
  });

  // DevEco Studio 安装位置
  await rep.guarded('env.deveco.app', 'deveco', 'DevEco Studio 安装位置', async () => {
    const guesses = process.platform === 'darwin'
      ? ['/Applications/DevEco-Studio.app']
      : process.platform === 'win32'
        ? ['C:\\Program Files\\Huawei\\DevEco Studio']
        : [`${HOME}/deveco-studio`];
    const found = [];
    for (const g of guesses) if (await isDir(g)) found.push(g);
    return {
      status: found.length ? 'pass' : 'warn',
      nextActions: found.length ? [] : envSetupActions('未在常见位置找到 DevEco Studio'),
      detail: found.length ? found.join(', ') : '未在常见位置找到 DevEco Studio（可能装在别处）',
      evidence: `已探测：${guesses.join('\n         ')}\n命中：${found.join(', ') || '(none)'}`,
    };
  });
}

/** ⑥ 工具链 —— ohpm / hvigorw / hdc / node（PATH 未命中时自动找 DevEco 内置工具） */
async function checkToolchain(rep, ctx) {
  const tools = [
    { id: 'env.tool.ohpm', name: 'ohpm', args: ['-v'], critical: true, title: 'ohpm 可用' },
    { id: 'env.tool.hvigorw', name: 'hvigorw', args: ['--version'], critical: true, title: 'hvigorw 可用' },
    { id: 'env.tool.hdc', name: 'hdc', args: ['-v'], critical: false, title: 'hdc 可用（设备操作需要）' },
    { id: 'env.tool.node', name: 'node', args: ['-v'], critical: true, title: 'Node ≥ 22' },
  ];

  for (const t of tools) {
    await rep.guarded(t.id, 'toolchain', t.title, async () => {
      // node 是宿主运行时，只在 PATH 里找（自带 node 与宿主 node 混用会出问题）
      const loc = t.name === 'node'
        ? { path: null, source: 'PATH', tried: [] }
        : await resolveTool(t.name, { sdkRoot: ctx.sdkRoot ?? undefined });

      // hdc / ohpm 等若不在 PATH，用绝对路径执行
      const cmd = loc.path ?? t.name;
      const r = await run(cmd, t.args, { timeoutMs: 20_000 });

      if (!r.ok) {
        return {
          status: t.critical ? 'fail' : 'warn',
          critical: t.critical,
          nextActions: envSetupActions(`${t.name} 不可用`),
          detail: `${t.name} 既不在 PATH，也未在 DevEco 内置工具目录找到`,
          evidence: [
            evidenceFromRun(r, { maxLines: 4 }),
            '',
            '已尝试的位置：',
            ...(loc.tried.length ? loc.tried.map((p) => `  ${p}`) : ['  （仅 PATH）']),
            '',
            `DevEco 内置工具位置参考：<DEVECO>/sdk/default/openharmony/toolchains/${t.name}`,
            `                        <DEVECO>/tools/{ohpm,hvigor}/bin/${t.name}`,
            `hdc 装在 SDK toolchains 下，不会自动进 PATH —— 这是最常见的"工具不可用"假警报来源`,
          ].join('\n'),
        };
      }

      const ver = headLines(`${r.stdout}${r.stderr}`.trim(), 2);
      const viaBuiltin = loc.source === 'deveco-builtin';
      const viaCliSibling = loc.source === 'cli-sibling';
      let extra = '';
      if (t.name === 'node') {
        const major = Number((r.stdout.match(/v(\d+)/) ?? [])[1]);
        if (Number.isFinite(major) && major < 22) {
          return {
            status: 'fail',
            critical: true,
            detail: `Node ${ver} 低于 22 —— 本 Skill 与 DevEco Code 都要求 ≥ 22`,
            evidence: evidenceFromRun(r, { maxLines: 2 }),
          };
        }
        extra = '（Node ≥ 22 是 DevEco Code 自身前置，本 Skill 不额外增加负担）';
      }
      if (viaBuiltin) extra += `（经 DevEco 内置路径命中，未在 PATH：${loc.path}）`;
      else if (viaCliSibling) extra += `（经 SDK 同级命令行工具目录命中，未在 PATH：${loc.path}）`;
      else if (loc.source === 'PATH-WSL') extra += `（注意：命中的是 WSL Windows 互操作路径；若执行异常，请安装 Linux 原生 command-line-tools）`;

      // 记录 hdc 绝对路径供设备检测复用
      if (t.name === 'hdc') ctx.hdc = loc.path;

      return {
        status: 'pass',
        detail: `${t.name} ${ver}${extra}`,
        evidence: [
          `resolved=${loc.path ?? t.name}`,
          `source=${loc.source}`,
          evidenceFromRun(r, { maxLines: 2 }),
        ].join('\n'),
      };
    });
  }

  // ── PATH 遮蔽（WSL）──
  //
  // ★ 这是「doctor 全绿、构建却失败」的那条缝：
  //   resolveTool 会把 /mnt/<drive>/ 路径延后，于是 env.tool.hvigorw 命中原生版、pass；
  //   但 `flutter build hap` 不经过 resolveTool，它按 PATH 直接 spawn `hvigorw`，
  //   命中的是 Windows DevEco 里的 6.26.8，构建报 00303312。
  //   所以必须单独看「PATH 第一个是谁」，不能只看「机器上有没有」。
  await rep.guarded('env.tool.path_shadow', 'toolchain', 'PATH 上的 hvigorw/ohpm 不得被 WSL Windows 版本遮蔽', async () => {
    if (process.platform !== 'linux') {
      return { status: 'skip', detail: '非 Linux 宿主，不适用', evidence: `process.platform=${process.platform}` };
    }
    const which = {};
    const lines = {};
    for (const name of ['hvigorw', 'ohpm']) {
      const r = await run('which', [name], { timeoutMs: 6_000 });
      const list = r.ok ? r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : [];
      which[name] = list[0] ?? null;
      lines[name] = list;
    }
    const verdict = classifyPathShadow({ platform: process.platform, which });
    const whichEvidence = [
      '$ which hvigorw', ...(lines.hvigorw.length ? lines.hvigorw : ['(none)']),
      '$ which ohpm', ...(lines.ohpm.length ? lines.ohpm : ['(none)']),
    ];
    if (verdict.ok) {
      return {
        status: 'pass',
        detail: 'PATH 首个命中均为原生路径（flutter 子进程会用到）',
        evidence: whichEvidence.join('\n'),
      };
    }
    const nativeFix = await linuxCliPathEnv({ sdkRoot: ctx.sdkRoot ?? undefined });
    const evidence = [
      ...whichEvidence,
      `遮蔽项：${verdict.shadowed.map((x) => `${x.name}=${x.path}`).join(' | ')}`,
      `原生 CLI 探测：${nativeFix.dir ? `${nativeFix.dir}（${nativeFix.reason}）` : nativeFix.reason}`,
      '实测（2026-12-04 WSL2 x64）：PATH 首位 hvigorw =',
      '  /mnt/d/Program Files/Huawei/DevEco Studio/tools/hvigor/bin/hvigorw（6.26.8）时，',
      '  flutter build hap 报 hvigor 00303312 "Cannot find the corresponding SDK version"；',
      '  同一工程改用 ~/command-line-tools/bin/hvigorw（6.26.22）后 debug 与 release 均构建通过。',
    ].join('\n');
    if (!nativeFix.dir) {
      return {
        status: 'fail',
        critical: true,
        detail: 'PATH 只有 WSL Windows 版 hvigorw，且未找到 Linux 原生 command-line-tools —— flutter build hap 必然失败',
        nextActions: ['安装 Linux 版 DevEco Command Line Tools（含 ohpm/hvigorw），并把 <TOOL_HOME>/bin 写进 PATH'],
        evidence,
      };
    }
    return {
      status: 'warn',
      detail: `PATH 首位 hvigorw 是 WSL Windows 版本：直接 flutter build hap 会报 00303312；本 Skill 的 build.mjs 会自动前置 ${nativeFix.dir}，但建议写进 shell 配置`,
      nextActions: [`写入 shell 配置后重开终端：export PATH="${nativeFix.dir}:$PATH"`],
      evidence,
    };
  });

  // ── devecocli ──
  //
  // ★ 为什么它是工具链里**必查**的一项，而不是可选：
  //   鸿蒙侧的签名 / 打包 / 装机 / 看日志**全部委托给它**（本 Skill 不重实现）。
  //   而它不是 DevEco Studio 的附属品 —— 是独立的 npm 全局包 `@deveco/deveco-cli`。
  //   只装过 DevEco Studio 的机器上它**不存在**，于是"前置检查发现没有 → 用户卡住"
  //   成了最常见的第一道坎。这一步就是要把这道坎显式化，并提供自动跨过去的手段。
  //
  // ★ critical 的取值要分清：
  //   "能不能构建出 hap" 不依赖它（hvigorw 就够），所以**不该卡 Gate 1**；
  //   但"签名/装机/上架"依赖它，缺了就必须让用户立刻知道。
  //   取 warn + 明确的 autofix，而不是 fail —— 卡死闸门会让只想先跑通构建的人无法继续。
  await rep.guarded('env.tool.devecocli', 'toolchain', 'devecocli 可用（签名/装机/分发依赖它）', async () => {
    const info = await detectDevecoCli();
    ctx.devecoCli = info;

    if (info.found) {
      const ch = info.channel === 'stable' ? '稳定通道' : info.channel;
      return {
        status: 'pass',
        critical: false,
        detail: `${info.version}（${ch}，来源 ${info.source}）`,
        evidence: info.evidence,
      };
    }

    const w = await probeGlobalWritable();
    return {
      status: 'warn',
      critical: false,
      detail: `${DEVECO_CLI_BIN} 未安装 —— 签名/装机/上架会做不了（构建本身不受影响）`,
      evidence: [
        info.evidence,
        '',
        `npm 全局目录：${w.prefix ?? '(读不到)'}｜${w.writable ? '可写，可自动安装' : w.reason}`,
        '',
        '本 Skill 可以直接补上这一步（不会用 sudo）：',
        '  node scripts/doctor.mjs --fix',
      ].join('\n'),
      // ★ autofix 只声明"能不能自动修"，**不在这里真的去装**。
      //   探测必须是只读的：用户可能只是在体检别人的机器，
      //   "跑一次 doctor 就偷偷装了个全局包"不可接受。真正动手在 --fix 分支里。
      autofix: {
        applied: false,
        action: `npm i -g ${DEVECO_CLI_PKG}@stable`,
        ok: false,
        available: w.writable,
        skipReason: w.writable ? null : w.reason,
      },
    };
  });
}

/** ⑦ 环境变量 —— 镜像源与关键变量 */
/**
 * 探测 AF_UNIX（UDS）能不能在指定目录建起来。
 *
 * 为什么需要：hdc 的 server 必须在固定路径建 Unix socket（/tmp 下）。
 * Codex 这类沙箱会按目录分别放行 —— 实测同一进程里
 *   /tmp            → EACCES(13)   （hdc 用的就是这类系统路径）
 *   $HOME           → EPERM(1)
 *   应用 cache 目录 → OK
 * 结果就是 `hdc -m` 永远停在 `SetUdsListen: bind uds addr fail! ret:-13`，
 * 而所有依赖 hdc 的步骤（安装 HAP、uitest、hilog）全部不可用 ——
 * 报错却只出现在 hdc 自己的日志里，外层看到的是"没有设备"。
 */
export async function probeUnixSocket(dirPath) {
  const sock = path.join(dirPath, `foh-uds-probe-${process.pid}-${Date.now()}.sock`);
  return await new Promise((resolve) => {
    const srv = net.createServer();
    const done = (ok, code, message) => {
      try { srv.close(); } catch { /* 已关闭 */ }
      try { unlinkSync(sock); } catch { /* 不存在则忽略 */ }
      resolve({ ok, dir: dirPath, path: sock, code: code ?? null, message: message ?? null });
    };
    srv.once('error', (e) => done(false, e.code, e.message));
    srv.listen(sock, () => done(true));
  });
}

async function checkEnvVars(rep) {
  // ★ 沙箱能力：hdc server 需要 UDS。放行与否直接决定"能不能连设备"，
  //   而失败时 hdc 只输出 00306053/无设备，极易被误判成"无线调试没开"。
  await rep.guarded('env.sandbox.af_unix', 'envvars', 'AF_UNIX socket 可用（hdc server 前置）', async () => {
    const tmpDir = os.tmpdir();
    const tmp = await probeUnixSocket('/tmp');
    const appCache = await probeUnixSocket(tmpDir);
    const hdcUsable = tmp.ok;         // hdc 的 server socket 固定在 /tmp 这类系统路径
    return {
      status: hdcUsable ? 'pass' : 'warn',
      // 不阻塞：外部已有 hdc server 时本进程不需要自建 UDS
      critical: false,
      detail: hdcUsable
        ? '可以在 /tmp 建 UDS，hdc server 可本进程拉起'
        : `/tmp 建 UDS 失败(${tmp.code ?? '?'})—— hdc server 无法在本进程启动；需外部 hdc server（应用 cache 目录${appCache.ok ? '可用' : '也不可用'}）`,
      evidence: [
        `/tmp: ok=${tmp.ok} code=${tmp.code ?? '-'} msg=${tmp.message ?? '-'}`,
        `${tmpDir}: ok=${appCache.ok} code=${appCache.code ?? '-'} msg=${appCache.message ?? '-'}`,
        'hdc 日志原文：SetUdsListen:279 bind uds addr fail! ret:-13 / Initial:386 SetUdsListen failed',
        '外层症状：hdc list targets 为空、devecocli device list 报 No active devices、ai 安装 HAP 失败',
        '修法：在沙箱外用同一账号执行一次 `hdc start`（或 `devecocli device list`）拉起 server；客户端会走 TCP 回连',
      ].join('\n'),
    };
  });

  await rep.guarded('env.vars.mirror', 'envvars', 'Flutter 镜像源配置', async () => {
    const base = process.env.FLUTTER_STORAGE_BASE_URL ?? null;
    const pub = process.env.PUB_HOSTED_URL ?? null;
    return {
      status: (base || pub) ? 'pass' : 'warn',
      critical: false,
      detail: base || pub
        ? `已配置镜像（FLUTTER_STORAGE_BASE_URL=${base ?? '-'} PUB_HOSTED_URL=${pub ?? '-'}）`
        : '未配置镜像源 —— 国内网络下首次构建可能卡在产物下载',
      evidence: [
        `FLUTTER_STORAGE_BASE_URL=${base ?? '(not set)'}`,
        `PUB_HOSTED_URL=${pub ?? '(not set)'}`,
        '官方推荐值现为 https://storage.flutter-io.cn（国内镜像）',
        '旧值 https://flutter-ohos.obs.cn-south-1.myhuaweicloud.com 仍可用',
        '缺失时的症状：Error while initializing the Dart VM（配合 cache 污染）',
      ].join('\n'),
    };
  });

  // ★ 真机事故（2026-11-27）：HarmonyOS PC 的 $SHELL 指向 App 沙箱内 bash 的绝对路径，
  //   普通进程不可执行。hvigor 用 `spawnSync($SHELL, ['-c', 'ohpm i ...'])` 派生安装，
  //   失败只报 00306053 / "ohpm install failed"，与项目无关却让每个工程都停在 ohpm。
  //   判据必须是"可执行"，只看字符串非空会把最坏情况判成通过。
  await rep.guarded('env.vars.shell', 'envvars', '$SHELL 可被 hvigor 派生', async () => {
    const shell = process.env.SHELL ?? null;
    if (process.platform === 'win32') {
      const comspec = process.env.ComSpec ?? null;
      return {
        status: comspec ? 'pass' : 'warn',
        critical: false,
        detail: `win32 由 ComSpec 接管：${comspec ?? '(未设置)'}`,
        evidence: `ComSpec=${comspec ?? '(not set)'}`,
      };
    }
    const ok = isUsableShell(shell);
    const fallback = ['/bin/sh', '/usr/bin/sh'].find(isUsableShell) ?? null;
    return {
      status: ok ? 'pass' : (fallback ? 'fail' : 'warn'),
      // 不可执行且没有回退 = 所有 hap 构建都会停在 ohpm install，必须 blocking
      critical: !ok && Boolean(fallback),
      detail: ok
        ? `SHELL=${shell} 可执行`
        : `SHELL=${shell ?? '(未设置)'} 不可执行 —— hvigor 派生 ohpm install 会失败；已确认回退 ${fallback ?? '无'}`,
      evidence: [
        `SHELL=${shell ?? '(not set)'}`,
        `isUsableShell=${ok} fallback=${fallback ?? '(none)'}`,
        'hvigor-ohos-plugin/src/utils/run-command-util.js: spawnSync(process.env.SHELL, ["-c", cmd])',
        '症状：hvigor ERROR 00306053 Specification Limit Violation / ohpm install failed，而手工执行同一条 ohpm 命令成功',
        '修法：run_pipeline 启动时把不可执行的 SHELL 归一为 /bin/sh（见 env.shell 记录）',
      ].join('\n'),
    };
  });

  await rep.guarded('env.vars.deveco_home', 'envvars', 'DEVECO_HOME 已设置', async () => {
    const v = process.env.DEVECO_HOME ?? null;
    // 注意：DevEcoRequiredSkills 在 DEVECO_HOME 未设时加载会直接抛错。
    // 我们不进 DevEcoRequiredSkills 集合，所以未设不阻塞，但仍应提示。
    return {
      status: v ? 'pass' : 'warn',
      critical: false,
      detail: v ? `DEVECO_HOME=${v}` : 'DEVECO_HOME 未设置（本 Skill 不属 DevEcoRequiredSkills，不阻塞；但 IDE 侧部分功能需要）',
      evidence: [
        `DEVECO_HOME=${v ?? '(not set)'}`,
        '判据来源：skill.ts:16-19 DevEcoRequiredSkills —— 集合内 Skill 在未设时抛错',
        '本 Skill 不在该集合内，故未设置为 warn 而非 fail',
      ].join('\n'),
    };
  });

  await rep.guarded('env.vars.path_tools', 'envvars', '关键工具均在 PATH', async () => {
    const need = ['ohpm', 'hvigorw', 'node'];
    const results = [];
    for (const n of need) {
      const r = await run(process.platform === 'win32' ? 'where' : 'which', [n], { timeoutMs: 6_000 });
      results.push({ name: n, ok: r.ok, path: r.ok ? choosePathHit(r.stdout.split(/\r?\n/)) : null });
    }
    const missing = results.filter((x) => !x.ok).map((x) => x.name);
    return {
      status: missing.length ? 'fail' : 'pass',
      critical: missing.length > 0,
      detail: missing.length ? `缺：${missing.join(', ')}` : '全部在 PATH',
      evidence: results.map((x) => `${x.name}: ${x.path ?? '(NOT FOUND)'}`).join('\n'),
    };
  });
}

/** ⑧ 签名 —— 只做前置检查，不自研签名（详见 §9 R4） */
async function checkSigning(rep) {
  const cfgDir = path.join(HOME, '.ohos', 'config');
  await rep.guarded('env.signing.config_dir', 'signing', '签名材料目录存在', async () => {
    if (!(await isDir(cfgDir))) {
      // 可自愈：直接建目录并 chmod 700
      return {
        status: 'fail',
        critical: false,
        detail: `~/.ohos/config 不存在 —— 纯命令行首次构建会卡在签名`,
        evidence: [
          `path=${cfgDir}`,
          '根因（源码实证）：AutoSigner._generate 里 hap-sign-tool 不能创建缺失的父目录；',
          '             DevEco Studio 保存签名配置时才创建该目录，只跑过 Flutter 的机器没有它',
          '修法：mkdir -p ~/.ohos/config && chmod 700 ~/.ohos/config，或跑一次 DevEco 保存签名配置',
          '注意：本 Skill 不做自研签名，实际签名交给 SDK 内置 ensureOhosSignedInfo',
        ].join('\n'),
        autofix: { applied: false, action: `mkdir -p "${cfgDir}" && chmod 700 "${cfgDir}"`, ok: false },
      };
    }
    // 权限必须是 0700
    const st = await run('stat', ['-f', '%Lp', cfgDir]);
    const mode = st.ok ? st.stdout.trim() : null;
    const ok = mode == null || mode === '700';
    return {
      status: ok ? 'pass' : 'warn',
      detail: ok ? `~/.ohos/config 存在（权限 ${mode ?? 'unknown'}）` : `权限是 ${mode}，建议 700`,
      evidence: [
        `path=${cfgDir}`,
        `mode=${mode ?? 'unknown'}`,
        '判据：hap-sign-tool 要求目录存在；权限 0700 是官方建议',
      ].join('\n'),
    };
  });

  await rep.guarded('env.signing.materials', 'signing', '签名材料文件', async () => {
    if (!(await isDir(cfgDir))) {
      return { status: 'skip', detail: '目录不存在，跳过', evidence: `path=${cfgDir}` };
    }
    const r = await run('ls', ['-1', cfgDir]);
    const files = r.ok ? r.stdout.split(/\r?\n/).filter(Boolean) : [];
    const p12 = files.filter((f) => /\.p12$/i.test(f));
    const cer = files.filter((f) => /\.cer$/i.test(f));
    const p7b = files.filter((f) => /\.p7b$/i.test(f));
    const complete = p12.length && cer.length && p7b.length;
    return {
      status: complete ? 'pass' : 'warn',
      critical: false,
      detail: complete
        ? `材料齐全：${p12.length} 个 .p12 / ${cer.length} 个 .cer / ${p7b.length} 个 .p7b`
        : `材料不全（.p12=${p12.length} .cer=${cer.length} .p7b=${p7b.length}）`,
      evidence: [
        `path=${cfgDir}`,
        `files=${files.join(', ') || '(empty)'}`,
        '注意：~/.ohos/config 是按机器生成的，不可随仓库分发；换机器需重新自动签名',
        '校验签名一致性要比对 SPKI 公钥，不能用 keytool 比证书指纹',
        '  原因：.p12 里是自签名证书，.cer 是 AGC CA 签发的，签发者不同 → 指纹永远不可能相等',
      ].join('\n'),
    };
  });
}

/** ⑨ 设备 —— hdc list targets */
async function checkDevice(rep, ctx) {
  await rep.guarded('env.device.targets', 'device', '已连接设备/模拟器', async () => {
    const hdc = ctx.hdc ?? (await resolveTool('hdc', { sdkRoot: ctx.sdkRoot ?? undefined })).path ?? 'hdc';
    const r = await run(hdc, ['list', 'targets'], { timeoutMs: 20_000 });
    if (!r.ok) {
      return {
        status: 'warn',
        critical: false,
        detail: 'hdc 不可用，无法检查设备',
        evidence: evidenceFromRun(r, { maxLines: 6 }),
      };
    }
    const targets = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      .filter((s) => !/^\[Empty\]$/i.test(s));
    return {
      status: targets.length ? 'pass' : 'warn',
      critical: false,
      detail: targets.length ? `在线设备：${targets.join(', ')}` : '无在线设备（构建可继续，装机验证需要设备）',
      evidence: [
        `cmd=${hdc}`,
        evidenceFromRun(r, { maxLines: 8 }),
        targets.length ? '' : '修法：启动模拟器（ohos-3.22+ 必须 ARM 模拟器）或连接真机并开启调试',
        targets.length ? '' : '注意：hdc 装在 SDK toolchains 下，不会自动进 PATH；本脚本已自动定位',
      ].filter(Boolean).join('\n'),
    };
  });
}

// ─────────────────────────────────────────────────────────────
// ★ 判据：独立于九类之外的 3 项（另 3 项 ★1–★3 在 checkDeveco 内，合计 6 项）
// ─────────────────────────────────────────────────────────────

async function checkStarCriteria(rep, projectDir, sdk, ctx) {
  // ★4：Invalid SDK hash 预判 —— host dart-sdk 与 dart-sdk-ohos 的 build ID 是否可比对
  await rep.guarded('star.invalid_sdk_hash', 'star', '★ Invalid SDK hash 风险预判', async () => {
    const f = ctx.flutter ?? await resolveFlutter();
    if (!f.sdkRoot) {
      return {
        status: 'skip',
        detail: 'Flutter SDK 未定位，无法比对两套 dart-sdk',
        evidence: `resolveFlutter 未找到可用 SDK（候选数=${f.candidates?.length ?? 0}），已尝试：\n${(f.candidates ?? []).map((c) => `${c.source}: ${c.path ?? '(无路径)'}`).join('\n') || '(无候选记录)'}`,
      };
    }
    const sdkRoot = f.sdkRoot;
    const hostDart = path.join(sdkRoot, 'bin', 'cache', 'dart-sdk');
    // ohos 版把 dart-sdk-ohos 放在 cache 或 artifacts 下，两种都探
    const candidates = [
      path.join(sdkRoot, 'bin', 'cache', 'dart-sdk-ohos'),
      path.join(sdkRoot, 'bin', 'cache', 'artifacts', 'engine', 'dart-sdk-ohos'),
      path.join(sdkRoot, 'bin', 'cache', 'artifacts', 'engine', 'darwin-arm64', 'dart-sdk-ohos'),
    ];
    const lines = [`flutter sdkRoot: ${sdkRoot}`, `host dart-sdk: ${hostDart} (exists=${await isDir(hostDart)})`];
    let foundOhos = null;
    for (const c of candidates) {
      const e = await isDir(c);
      lines.push(`dart-sdk-ohos candidate: ${c} (exists=${e})`);
      if (e && !foundOhos) foundOhos = c;
    }
    if (!foundOhos) {
      // 再宽一点找：cache 下任意名为 dart-sdk-ohos 的目录
      const hits = await walk(path.join(sdkRoot, 'bin', 'cache'), {
        maxDepth: 5,
        filter: (p) => p.endsWith(`${path.sep}dart-sdk-ohos`),
      });
      for (const h of hits) { lines.push(`dart-sdk-ohos (deep): ${h}`); if (!foundOhos) foundOhos = h; }
    }
    // 读两边 version/build id 文件比对
    let hostId = null;
    let ohosId = null;
    for (const [label, dir] of [['host', hostDart], ['ohos', foundOhos]]) {
      if (!dir) continue;
      for (const fname of ['version', 'VERSION', 'build_id', 'snapshot_blob.bin']) {
        const p = path.join(dir, fname);
        const t = await readText(p);
        if (t) {
          lines.push(`${label}/${fname}: ${headLines(t, 1)}`);
          if (label === 'host' && !hostId) hostId = t.trim();
          if (label === 'ohos' && !ohosId) ohosId = t.trim();
          break;
        }
      }
    }
    const comparable = hostId != null && ohosId != null;
    const willMismatch = comparable ? hostId !== ohosId : true;
    lines.push('');
    lines.push(`host buildId=${hostId ?? '(unreadable)'}`);
    lines.push(`ohos buildId=${ohosId ?? '(unreadable)'}`);
    lines.push(`dart-sdk-ohos 目录=${foundOhos ?? '(not found)'}`);
    lines.push(`可比对=${comparable}，预计不匹配=${willMismatch}`);
    return {
      status: willMismatch ? 'warn' : 'pass',
      critical: false,
      detail: willMismatch
        ? '预计会触发 Invalid SDK hash —— S4 阶段必须带 --no-tree-shake-icons'
        : '两套 dart-sdk 的 build ID 一致，理论上不会触发',
      evidence: [
        ...lines,
        '',
        '根因：aot_ohos_asset_bundle 的 IconTreeShaker 用 host 侧 dart-sdk 去校验 dart-sdk-ohos 的产物，',
        '      两边 build ID 不可能一致。属 oh-flutter 工具链自身缺陷，加入自动签名之前就存在。',
        '结论：这不是项目的错。修法是加参数，不是改项目代码。',
        '  ✅ flutter build hap --release --no-tree-shake-icons',
        '  ❌ 禁止用 patch_text 改项目代码规避',
        '  ❌ 禁止降级为 --debug（release 语义必须保留）',
        '为什么必须默认带：等失败再重试，每个项目白烧 20 秒 AOT，10 个项目 3 分钟以上，还污染指纹命中统计',
      ].join('\n'),
    };
  });

  // ★5：双 Dart SDK 的实际形态 —— 用于解释 Invalid SDK hash 的成因
  //
  // 更正记录（本机实测，2026-11）：早期版本这条判据写成「String.allMatches 参数类型是否为 Pattern」，
  // **是错的**。`Pattern.allMatches(String string, [int start])` 里的 `String` 是**被搜索的 haystack**，
  // 不是 pattern 类型；所有 Dart 版本的签名都是这样（本机两个 SDK 的 Dart 均为 3.13.4，签名逐字相同）。
  // 拿它当"不兼容"证据属于把标准签名误读成差异。
  //
  // 现在改为检查**两套 SDK 的真实形态差异**——这既是 Invalid SDK hash 的直接成因，
  // 也是写桥接时需要知道的事实：dart-sdk-ohos 只是一个 24M 的 AOT 运行时子集，
  // 不含 version/revision，无法与 host 的 624M 完整 SDK 比对 build ID。
  await rep.guarded('star.dual_dart_sdk', 'star', '★ 双 Dart SDK 形态（Invalid SDK hash 的成因）', async () => {
    const f = ctx.flutter ?? await resolveFlutter();
    if (!f.sdkRoot) {
      return {
        status: 'skip',
        detail: 'Flutter SDK 未定位',
        evidence: `resolveFlutter 未找到可用 SDK（候选数=${f.candidates?.length ?? 0}），已尝试：\n${(f.candidates ?? []).map((c) => `${c.source}: ${c.path ?? '(无路径)'}`).join('\n') || '(无候选记录)'}`,
      };
    }

    const hostDart = path.join(f.sdkRoot, 'bin', 'cache', 'dart-sdk');
    const ohosDart = path.join(f.sdkRoot, 'bin', 'cache', 'dart-sdk-ohos');
    const lines = [];
    const facts = {};

    for (const [label, dir] of [['host', hostDart], ['ohos', ohosDart]]) {
      const ok = await isDir(dir);
      lines.push(`${label}: ${dir} (exists=${ok})`);
      if (!ok) continue;
      // 关键文件：version / revision 是 host SDK 才有的构建标识
      for (const fname of ['version', 'revision']) {
        const p = path.join(dir, fname);
        const t = await readText(p);
        facts[`${label}_${fname}`] = t ? t.trim() : null;
        lines.push(`  ${fname}=${t ? t.trim() : '(absent)'}`);
      }
      // 可执行入口
      const rt = path.join(dir, 'bin', 'dartaotruntime');
      facts[`${label}_dartaotruntime`] = await isFile(rt);
      lines.push(`  bin/dartaotruntime=${facts[`${label}_dartaotruntime`]}`);
    }

    if (!facts.host_version && !facts.ohos_dartaotruntime) {
      return {
        status: 'skip',
        detail: '两套 dart-sdk 均未就位（可能尚未首次构建）',
        evidence: lines.join('\n'),
      };
    }

    const hostHasId = facts.host_version != null && facts.host_revision != null;
    const ohosHasId = facts.ohos_version != null && facts.ohos_revision != null;
    // 判定：ohos 侧缺构建标识 → 两边 build ID 无从比对 → IconTreeShaker 必然报 Invalid SDK hash
    const cannotCompare = !ohosHasId;

    lines.push('');
    lines.push(`host 带构建标识（version+revision）=${hostHasId}`);
    lines.push(`ohos 带构建标识（version+revision）=${ohosHasId}`);
    lines.push(`两边可比对 build ID = ${!cannotCompare}`);

    return {
      status: cannotCompare ? 'warn' : 'pass',
      critical: false,
      detail: cannotCompare
        ? 'dart-sdk-ohos 是 AOT 运行时子集，无 version/revision —— 与 host 无法比对，S4 必带 --no-tree-shake-icons'
        : '两套 SDK 均带构建标识，可实际比对',
      evidence: [
        ...lines,
        '',
        '判据来源（本机实测）：',
        '  host bin/cache/dart-sdk       624 MB，含 bin/{dart,dartvm} + version + revision',
        '  host bin/cache/dart-sdk-ohos   24 MB，仅含 bin/dartaotruntime + bin/snapshots/frontend_server_aot.dart.snapshot',
        '  → ohos 侧没有任何构建标识文件，IconTreeShaker 拿什么去比对 host 的 SDK hash？必然失败。',
        '',
        '这解释了 Invalid SDK hash 为什么"必现且与业务无关"：',
        '  它不是配置错、不是代码错，是两套 SDK 的形态本身不具备可比性。',
        '处置：S4 阶段默认带 --no-tree-shake-icons（见 star.invalid_sdk_hash）。',
        '',
        '⚠️ 早期版本的这条判据曾写成「String.allMatches 参数类型是否为 Pattern」，已核实为错：',
        '   Pattern.allMatches(String string, [int start]) 的 String 是被搜索的字符串，不是 pattern 类型，',
        '   所有 Dart 版本签名都如此。把标准签名误读成"SDK 差异"，会让判据自己变成噪音源。',
      ].join('\n'),
    };
  });

  // ★ 签名一致性校验的正确做法（作为方法论进入 doctor 报告，供 verify_device 实施）
  await rep.guarded('star.signing_spki', 'star', '★ 签名一致性校验方法（SPKI 而非指纹）', async () => {
    return {
      status: 'pass',
      critical: false,
      detail: '校验方法已固化：比对 SPKI 公钥，不比 keytool 证书指纹',
      evidence: [
        '为什么不能用 keytool 比指纹：',
        '  .p12 里是自签名证书（自己签自己）',
        '  .cer 是由 AGC CA 签发的证书',
        '  两者签发者不同 → 指纹永远不可能相等',
        '  类比：拿两张不同银行发的身份证比照片尺寸',
        '',
        '正确做法：比对 SPKI（Subject Public Key Info）公钥。',
        '  同一对密钥派生出的自签名证书与 CA 签发证书，公钥必须一致。',
        '实现参照：SDK 内置 signing/x509.dart（ASN.1 + PEM + CSR + SPKI 解析，221 行）',
        '实施位置：verify_device.mjs 的签名校验项',
      ].join('\n'),
    };
  });
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

/**
 * 跑完整的九类 + ★ 判据探测，返回报告 payload（不写盘、不 emit）。
 *
 * 抽出来是为了让 `--self-test` 能对**真实探测结果**做结构断言：
 * 不管这台机器环境好不好，检查项必须齐全。这样 "九类覆盖 + N 项 ★"
 * 这句话才不是 README 里的自述，而是可执行断言。
 */
async function probeEnv(projectDir) {
  const rep = new ProbeReport({
    script: 'doctor.mjs',
    stage: '1-env-ready',
    project: projectDir,
  });

  // 跨检测项的共享上下文（SDK 根 / flutter / hdc 等，避免重复探测）
  const ctx = { projectDir, sdkRoot: null, flutter: null, flutterVersion: null, hdc: null };

  // 先解析一次 SDK 根，供 toolchain / device / ★ 判据复用
  const sdk = await resolveSdkRoot({ cwd: projectDir });
  ctx.sdkRoot = sdk.resolved;

  // 九类，串行执行；单项失败不中断整轮（由 guarded 保证）
  await checkArchitecture(rep);
  await checkDisk(rep, projectDir);
  await checkJdk(rep);
  await checkFlutter(rep, ctx);
  await checkProjectVolumeLock(rep, ctx);
  await checkDeveco(rep);
  await checkToolchain(rep, ctx);
  await checkEnvVars(rep);
  await checkSigning(rep);
  await checkDevice(rep, ctx);

  await checkStarCriteria(rep, projectDir, sdk, ctx);

  const payload = rep.toJSON();
  const summary = payload.summary;

  // 把定位到的关键路径写进报告，下游脚本可直接复用而不必重复探测
  payload.resolved = {
    sdkRoot: ctx.sdkRoot,
    flutter: ctx.flutter?.path ?? null,
    flutterSource: ctx.flutter?.source ?? null,
    flutterSdkRoot: ctx.flutter?.sdkRoot ?? null,
    hdc: ctx.hdc,
    frameworkVersion: ctx.flutterVersion?.frameworkVersion ?? null,
    dartSdkVersion: ctx.flutterVersion?.dartSdkVersion ?? null,
  };

  // Gate 1 结论写进报告，下游可直接读
  payload.gate = {
    id: 'Gate1',
    name: '环境就绪',
    open: summary.gateOpen,
    reason: summary.gateOpen
      ? '全部 critical 项通过 —— 可进入阶段 2'
      : `critical 项未通过：${summary.criticalFailed.join(', ')}`,
    nextAction: summary.gateOpen
      ? 'node scripts/scan_project.mjs --project <dir>'
      : '先修复 critical 项，再重跑 doctor.mjs',
  };

  return payload;
}

/**
 * 九类检测的分类集合 —— 这是"九类覆盖"这句话的定义。
 * 少一类就少一类探测，而报告看起来仍然完整，所以必须锁死。
 */
const EXPECTED_CATEGORIES = [
  'arch', 'disk', 'jdk', 'flutter', 'deveco', 'toolchain', 'envvars', 'signing', 'device',
];

/**
 * ★ 判据的实际条数。
 *
 * ★ 注意：这个数字曾经和文档对不上 —— 代码注释与 README 都写"5 项 ★"，
 *   实测是 **6 项**（前 3 项在 checkDeveco 内，后 3 项在 checkStarCriteria 内）。
 *   断言取实测值，文档已同步改为 6；若将来增减，这条断言会立刻红。
 */
const EXPECTED_STAR_COUNT = 6;

/**
 * 判定一条检查项是否"没跑成"（内部抛异常），而不是"跑完发现有问题"。
 *
 * 这两件事必须分开：前者意味着报告里那一行是**假的** —— 它看起来做了检测、
 * 给出了结论，实际上代码在到达结论之前就炸了，`guarded` 只是把异常兜成了 fail。
 *
 * 抽成纯函数是为了让这条判据本身可被合成用例验证：本机标准路径就能找到
 * dart-sdk-ohos，真实数据里永远不出现崩溃项，只靠真实数据这条断言恒真。
 */
function isCrashedCheck(c) {
  const CRASH = /抛出异常|is not defined|ReferenceError|TypeError|is not a function/;
  return CRASH.test(`${c?.evidence ?? ''}${c?.detail ?? ''}`);
}

/**
 * `ohosArtifactStatus` → 检查项结论的纯映射。
 *
 * ★ 为什么单独抽出来：这两条新 Gate 1 判定原先只写在 `rep.guarded()` 的闭包里，
 *   `doctor --self-test` 只能看到"检查项存在"，看不到"缺 har / 缺 slider 分支时
 *   真的会 fail 且 critical"。评审指出：判据没有负向断言 = 没有判据。
 *   抽成纯函数后可用合成 st/fix 直接钉死 fail/pass 两侧，且锁住
 *   `autofix.available=false`（doctor --fix 刻意不碰 SDK，这条是设计约束）。
 */
export function judgeOhosArtifacts(st) {
  const broken = st?.brokenUrls ?? [];
  // 兼容旧形状（只有 missing、没有分级字段）：把 missing 当作 critical，
  // 宁可误报也不放过缺 har —— 判据函数被单独调用时也要保持这个方向。
  const criticalMissing = st?.missingCritical
    ?? (st?.missing ?? []).filter((m) => m?.critical !== false);
  const optionalMissing = st?.missingOptional ?? [];
  const criticalProblems = [];
  if (criticalMissing.length) {
    criticalProblems.push(`缺 ${criticalMissing.length} 档必需 har：${criticalMissing.map((m) => m.mode).join(', ')}`);
  }
  if (broken.length) criticalProblems.push(`${broken.length} 条下载 URL 被双重编码（%252B）`);
  if (criticalProblems.length) {
    // autofixAvailable 是设计约束：doctor --fix 只装 devecocli，绝不改 Flutter SDK。
    return { status: 'fail', critical: true, autofixAvailable: false, detail: criticalProblems.join('；') };
  }
  if (optionalMissing.length) {
    return {
      status: 'warn',
      critical: false,
      detail: `profile har 缺失（${optionalMissing.map((m) => m.mode).join(', ')}）—— 本流水线只用 debug/release，不阻塞 Gate 1`,
    };
  }
  return { status: 'pass', critical: false, detail: 'debug/release har 齐全，下载 URL 无双重编码' };
}

/** `patchSemanticsRoleSlider` 的结果 → 检查项结论（纯函数，供 doctor 自检做负向断言）。 */
export function judgeSemanticsSlider(fix) {
  if (fix?.status === 'patched') {
    return { status: 'fail', critical: true, autofixAvailable: false, detail: 'switch(node.role) 缺 SemanticsRole.slider —— Dart 3.14 编译必报“非穷尽”' };
  }
  if (fix?.status === 'replaced-unimplemented') {
    return { status: 'fail', critical: true, autofixAvailable: false, detail: 'switch 里是旧脚本补的 `_unimplemented` —— debug/test 下 slider 语义节点会抛 FlutterError，需改为 `_noCheckRequired`' };
  }
  if (fix?.status === 'already-patched') {
    return { status: 'pass', critical: false, detail: 'switch 已包含 SemanticsRole.slider' };
  }
  if (fix?.status === 'not-required') {
    return { status: 'pass', critical: false, detail: 'engine 的 dart:ui 无 SemanticsRole.slider 枚举，本版本无需补分支' };
  }
  return { status: 'skip', critical: false, detail: '未找到可判定的 switch 锚点（可能已升级到修复版）' };
}

async function mainFn() {
  if (process.argv.includes('--self-test')) {
    const results = [];
    const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

    // 结构断言必须跑真实探测：只有真实跑一遍，才能证明"检查项确实被执行了"，
    // 而不是只证明"注册表里写了"。环境好坏不影响这些断言。
    const payload = await probeEnv(process.cwd());
    const checks = payload.checks ?? [];

    // D1 九类必须全部出现
    {
      const cats = [...new Set(checks.map((c) => c.cls).filter(Boolean))];
      const missing = EXPECTED_CATEGORIES.filter((c) => !cats.includes(c));
      push('D1', '九类检测必须全部出现（缺一类就是缺口，报告仍会看起来完整）',
        missing.length === 0, `实际 ${cats.length} 类：${cats.join(',')}；缺：${missing.join(',') || '无'}`);
    }

    // D2 ★ 判据条数必须与声明一致
    {
      const star = checks.filter((c) => /^★/.test(c.title ?? ''));
      push('D2', `★ 判据必须恰好 ${EXPECTED_STAR_COUNT} 项`,
        star.length === EXPECTED_STAR_COUNT,
        `${star.length} 项：${star.map((c) => c.id).join(',')}`);
    }

    // D3 每条检查必须有可复核的 evidence
    {
      const bad = checks.filter((c) => typeof c.evidence !== 'string' || c.evidence.trim().length === 0);
      push('D3', '每条检查都必须带 evidence（人读文本无法被验收方复核）',
        bad.length === 0, bad.length ? `缺 evidence：${bad.map((c) => c.id).join(',')}` : `${checks.length} 条全有`);
    }

    // D4 status 只能是四个合法值
    {
      const LEGAL = new Set(['pass', 'warn', 'fail', 'skip']);
      const bad = checks.filter((c) => !LEGAL.has(c.status));
      push('D4', 'status 只能取 pass/warn/fail/skip', bad.length === 0,
        bad.length ? `非法：${bad.map((c) => `${c.id}=${c.status}`).join(',')}` : '全部合法');
    }

    // D5 gate 必须与 critical 项的实际结果一致（不能自相矛盾）
    {
      const critFailed = checks.filter((c) => c.critical === true && c.status === 'fail');
      const expectOpen = critFailed.length === 0;
      push('D5', 'Gate1 开合必须与 critical 项结果一致',
        payload.gate?.open === expectOpen,
        `gate.open=${payload.gate?.open}，critical 失败 ${critFailed.length} 项`);
    }

    // D6 id 必须唯一（重复 id 会让后一条静默覆盖前一条）
    {
      const ids = checks.map((c) => c.id);
      const dup = ids.filter((v, i) => ids.indexOf(v) !== i);
      push('D6', '检查项 id 必须唯一', dup.length === 0,
        dup.length ? `重复：${[...new Set(dup)].join(',')}` : `${ids.length} 个 id 全唯一`);
    }

    // D13 ★ 任何检查项都不得以"检测过程抛出异常"收场
    //
    //   真实事故（2026-11-12 在 l1_ollama 上抓到）：
    //   `star.invalid_sdk_hash` 调用了 `walk()`，但 doctor.mjs 的 import 列表里没有它。
    //   于是这条 ★ 判据**一次都没真正执行过**，`guarded` 把 ReferenceError 兜成了一个
    //   `fail: 检测过程抛出异常：walk is not defined`。
    //
    //   为什么 D1–D6 全绿却抓不到：它们只检查"检查项有没有注册、id 唯不唯一、evidence 有没有"，
    //   全都是**结构**断言。一条判据内部炸掉，结构上一应俱全 —— 照样 PASS。
    //   这是"断言检查了外壳、没检查内核"的典型。
    //
    //   判据：evidence 里出现 "抛出异常" / "is not defined" / "TypeError" / "ReferenceError"
    //   就是"这条检查没跑成"，必须红。**"没跑成"和"跑了发现有问题"是两件事**，
    //   前者意味着报告里那一行是假的。
    {
      const crashed = checks.filter((c) => isCrashedCheck(c));
      // ★ 正例不够：本机标准路径就能找到 dart-sdk-ohos，`walk` 兜底分支根本不执行，
      //   所以"删掉 walk 的 import"在本机仍然全绿 —— 变异测试当场揭穿了这一点。
      //   必须补一个**合成崩溃项**，证明这条断言真的会红，否则它只是又一个恒真断言。
      const synthetic = isCrashedCheck({
        id: 'synthetic.crash', status: 'fail',
        detail: '检测过程抛出异常：walk is not defined',
        evidence: 'ReferenceError: walk is not defined',
      });
      push('D13', '任何检查项都不得以"检测过程抛出异常"收场（那是没跑成，不是跑出了问题）',
        crashed.length === 0 && synthetic === true,
        crashed.length
          ? `${crashed.length} 项内部崩溃：${crashed.map((c) => `${c.id}(${(c.detail ?? '').slice(0, 60)})`).join(' | ')}`
          : `${checks.length} 项检查全部正常执行完成；合成崩溃项可被识别=${synthetic}`);
    }

    // ── D7–D11 devecocli 探测/安装链路 ──
    //
    // ★ 这一组必须存在，因为**本机永远是"已安装"**，未安装分支
    //   平时一次都不会被走到。而它恰恰是新用户遇到的第一条分支 ——
    //   不写断言就等于把最常触发的那条路径留成未测代码。
    //   手段是直接调 shared/deveco-cli.mjs 的纯函数/注入参数，不依赖本机环境。

    // D7 devecocli 必须是工具链里的独立检查项（不能悄悄没有）
    {
      const c = checks.find((x) => x.id === 'env.tool.devecocli');
      push('D7', 'devecocli 必须是独立的检查项（签名/装机/分发全依赖它，缺了必须显式报）',
        Boolean(c), c ? `status=${c.status} critical=${c.critical}` : '缺失该项');
    }

    // D8 devecocli 不得阻塞 Gate 1（构建本身不依赖它，卡死闸门会挡住"只想先跑通构建"的人）
    {
      const c = checks.find((x) => x.id === 'env.tool.devecocli');
      push('D8', 'devecocli 缺了也不能卡 Gate 1（它只影响签名/分发，不影响 build hap）',
        c ? c.critical === false : false,
        c ? `critical=${c.critical}` : '缺失该项');
    }

    // D9 channel 推断：stable / latest / prerelease / unknown 四档都要对
    {
      const cases = [
        ['1.3.0-stable', 'stable'],
        ['1.3.12', 'latest'],
        ['1.2.0-beta.1', 'prerelease'],
        ['1.0.0-rc1', 'prerelease'],
        ['', 'unknown'],
      ];
      const bad = cases.filter(([v, want]) => inferChannel(v) !== want);
      push('D9', 'inferChannel 正确区分 stable/latest/prerelease/unknown',
        bad.length === 0,
        bad.length ? `错：${bad.map(([v, w]) => `${v}→${inferChannel(v)}(期望${w})`).join(',')}` : `${cases.length} 例全对`);
    }

    // D10 ★ 安装入口必须拒绝"全局目录不可写"，且**不 fallback 到 sudo**
    //
    //   这是最重要的一条负向断言：提权安装会留下"root 所有 → 后续 update 失败"的僵局，
    //   比不装更难排查。断言方式：注入一个不可写的 prefix 观察返回值。
    {
      const r = await installDevecoCli({ channel: 'stable', _forceUnwritable: true });
      push('D10', '全局目录不可写时拒绝自动安装，且绝不 sudo 提权',
        r.ok === false && /不提权|不用 sudo|放弃自动安装/.test(r.evidence),
        `ok=${r.ok} evidence首行=${(r.evidence || '').split('\n')[0]}`);
    }

    // D11 版本读取必须走 package.json（毫秒级），不能默认执行 `--version`（实测 4.8s）
    //
    //   ★ 用隔离 fixture 覆盖 Windows 与 POSIX 的 npm 全局布局，不读取宿主真实安装：
    //     Windows: <prefix>\devecocli.cmd + <prefix>\node_modules\@deveco\deveco-cli
    //     POSIX:   <prefix>/bin/devecocli + <prefix>/lib/node_modules/@deveco/deveco-cli
    //   注入的 _run 一旦被调用就说明实现退回了 `--version`，即使它能返回版本也必须红。
    {
      const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'foh-devecocli-d11-'));
      try {
        const npmPrefix = path.join(fixtureRoot, 'npm');
        const fixtureExe = path.join(npmPrefix, 'devecocli.cmd');
        const fixturePkg = path.join(npmPrefix, 'node_modules', '@deveco', 'deveco-cli', 'package.json');
        await mkdir(path.dirname(fixturePkg), { recursive: true });
        await writeFile(fixtureExe, 'fixture executable; package.json must win before this is run\n');
        await writeFile(fixturePkg, JSON.stringify({ name: DEVECO_CLI_PKG, version: '9.9.9-stable' }));
        const executed = [];
        const info = await detectDevecoCli({
          _testCandidatePath: fixtureExe,
          _run: async (cmd, args) => {
            executed.push(`${path.basename(cmd)} ${args.join(' ')}`);
            return { ok: true, code: 0, stdout: '9.9.9-stable\n', stderr: '', spawnError: null };
          },
        });
        push('D11', '已安装时优先从 npm package.json 取版本（Windows node_modules / POSIX lib 布局），不执行 CLI',
          info.found === true && info.version === '9.9.9-stable' && info.versionSource === 'package.json'
            && info.executedCli === false && executed.length === 0,
          `found=${info.found} version=${info.version} versionSource=${info.versionSource} executedCli=${info.executedCli} runCalls=${executed.length}`);
      } finally {
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    }

    // D12 ★ 自动安装的超时不许改小
    //
    //   实测 npm 冷装 **138s / 252 个包**。上一版默认 180s，注释还写"实测远小于此"——
    //   138 对 180 已经贴脸，网络稍慢就撞超时，而超时的表现是"安装失败"，
    //   会被误读成"这个包装不上 / 不存在"。这条断言守的就是"别再凭印象把数调小"。
    {
      const MIN = 240_000;
      const t = INSTALL_DEFAULT_TIMEOUT_MS;
      push('D12', '自动安装默认超时必须 ≥240s（实测冷装 138s，180s 会撞线）',
        typeof t === 'number' && t >= MIN,
        `默认=${t}ms，下限=${MIN}ms`);
    }

    // ── D14–D17 缺环境指引与自动安装边界 ──
    //
    // ★ 本机环境永远齐全，缺组件分支平时一次都跑不到。这一组全部走
    //   纯函数 / 合成 ProbeReport，不依赖本机装了什么。
    {
      // D14 引用不许悬空：文档必须存在，且真的有 §9 这一节
      const docPath = path.resolve(import.meta.dirname, '..', ENV_SETUP_DOC);
      const docText = await readFile(docPath, 'utf8').catch(() => '');
      const sectionRe = new RegExp(`^##\\s*${ENV_SETUP_SECTION}\\.`, 'm');
      const hasSection = sectionRe.test(docText);
      push('D14', 'nextActions 指向的环境指引文档与章节必须真实存在（不许悬空引用）',
        docText.length > 0 && hasSection,
        `doc=${ENV_SETUP_DOC} size=${docText.length} section=${ENV_SETUP_SECTION} found=${hasSection}`);
    }
    {
      // D15 缺组件检查项必须给可操作指引，并明确「不会自动装 SDK」
      const c = missingEnvCheck({ detail: '找不到 Flutter SDK', evidence: '(合成)' });
      const acts = c.nextActions ?? [];
      const hasRef = acts.some((a) => a.includes(envSetupRef()));
      const hasBoundary = acts.some((a) => a.includes('不会自动下载安装 SDK'));
      // ★ every() 在空集合上恒真，先钉死集合非空（D13 的教训）
      push('D15', '缺组件检查项必须带非空 nextActions，回指 §9，并声明本 Skill 不自动装 SDK',
        acts.length >= 2 && acts.every((a) => typeof a === 'string' && a.length > 0) && hasRef && hasBoundary,
        `count=${acts.length} ref=${hasRef} boundary=${hasBoundary}`);
    }
    {
      // D16 ★ ProbeReport.add() 是字段白名单，新字段必须真的透出来
      // 走完整链路 missingEnvCheck → guarded → add，而不是只测 add 一层
      const probe = new ProbeReport({});
      const rec = await probe.guarded('synthetic.missing', 'test', '合成缺环境项',
        async () => missingEnvCheck({ detail: 'x', evidence: 'x' }));
      push('D16', '缺组件指引必须穿过 ProbeReport.guarded 与 add 两层白名单（字段白名单回归）',
        Array.isArray(rec.nextActions) && rec.nextActions.length >= 2
          && rec.nextActions.some((a) => a.includes(envSetupRef())),
        `nextActions=${JSON.stringify(rec.nextActions)}`);
    }
    {
      // D17 ★ 只有 devecocli 可被 --fix 真装；任何 SDK/环境变量项都不得进白名单
      const ids = [...AUTOFIX_INSTALLABLE_IDS];
      const sdkLike = ids.filter((id) => /^env\.(sdk|flutter|deveco|vars|tool\.(ohpm|hvigorw|hdc|node))/.test(id));
      push('D17', '--fix 可安装白名单只含 devecocli，不得包含任何 SDK / 环境变量 / 工具链项',
        ids.length === 1 && ids[0] === 'env.tool.devecocli' && sdkLike.length === 0,
        `ids=${JSON.stringify(ids)} sdkLike=${JSON.stringify(sdkLike)}`);
    }

    // D18 ★ 主机形态：HarmonyOS 本机 / 官方模拟器 / Linux x64 交叉构建必须通过，
    //   未验证组合（Linux arm64、macOS-x86、Windows arm64）仍必须红。
    //
    //   真实事故一（2026-11-24，HarmonyOS PC API 26 2in1）：
    //   旧实现把 `emulatorSupported` 当 Gate 1 唯一判据 → openharmony/arm64 恒 fail。
    //   真实事故二（2026-12-04，WSL2 Linux x64）：
    //   Linux 明明能 `flutter build hap --debug` 出包，却因无官方模拟器被判 unsupported。
    //   这条断言把「本机 / 模拟器 / Linux 交叉构建 / 不支持」四分法钉死，
    //   并保留负例防止放宽成"永远 pass"。
    {
      const cases = [
        [{ platform: 'openharmony', arch: 'arm64' }, 'native-ohos', true],
        [{ platform: 'openharmony', arch: 'x64' }, 'native-ohos', true],
        [{ platform: 'darwin', arch: 'arm64' }, 'emulator', true],
        [{ platform: 'win32', arch: 'x64' }, 'emulator', true],
        [{ platform: 'linux', arch: 'x64' }, 'cross-build', true],
        [{ platform: 'linux', arch: 'arm64' }, 'unsupported', false],
        [{ platform: 'darwin', arch: 'x64' }, 'unsupported', false],
        [{ platform: 'win32', arch: 'arm64' }, 'unsupported', false],
      ];
      const bad = cases.filter(([inp, mode, ok]) => {
        const r = classifyHost(inp);
        return r.mode !== mode || r.ok !== ok;
      });
      push('D18', '主机形态四分法：HarmonyOS 本机 / 官方模拟器 / Linux x64 交叉构建 通过，其余未验证组合必须红',
        bad.length === 0,
        bad.length ? `错：${bad.map(([i]) => `${i.platform}/${i.arch}→${classifyHost(i).mode}`).join(',')}` : `${cases.length} 例全对`);
    }

    // D19 ★ 磁盘兜底：HarmonyOS 只打表头的 df 必须被判为"没读到"，并走 statfs
    //
    //   实测 `df -k` 在 HarmonyOS PC 上只输出表头 → 旧实现 status=skip。
    //   这里同时钉住两件事：解析器不把表头当数据（负例），statfs 真能读到数（正例）。
    {
      const headerOnly = 'Filesystem     1K-blocks Used Available Use% Mounted on';
      const normal = 'Filesystem     1K-blocks     Used Available Use% Mounted on\n/dev/sda1       1000000   500000    250000  67% /';
      const parsedHeader = parseDfAvailKb(headerOnly);
      const parsedNormal = parseDfAvailKb(normal);
      const fallbackGb = statfsAvailGb(os.tmpdir());
      push('D19', '磁盘检测：df 只有表头时必须回退 statfs（HarmonyOS toybox 实测），正常 df 仍按第 4 列解析',
        parsedHeader === null && parsedNormal === 250000 && typeof fallbackGb === 'number' && fallbackGb > 0,
        `headerOnly=${parsedHeader} normal=${parsedNormal} statfsGb=${typeof fallbackGb === 'number' ? fallbackGb.toFixed(1) : fallbackGb}`);
    }

    // D20 ★ E2 判据：认 pubspec 里的 SSH 依赖，不认 remote 的显示形式
    //
    //   正例（本机实测）：repositoryUrl=SSH 但 pubspec 干净 → warn 非阻塞，构建成功。
    //   负例：pubspec 里真有 `url: git@...` → fail critical，防止把真正的 E2 放过去。
    {
      const sshRepo = 'git@git.example.com:org/flutter_flutter.git';
      const httpsRepo = 'https://git.example.com/org/flutter_flutter.git';
      const clean = 'dependencies:\n  meta: ^1.0.0\n';
      const dirty = 'dependencies:\n  foo:\n    git:\n      url: git@git.example.com:foo/bar.git\n';
      const a = classifyFlutterSource({ repositoryUrl: sshRepo, pubspecText: clean });
      const b = classifyFlutterSource({ repositoryUrl: sshRepo, pubspecText: dirty });
      const c = classifyFlutterSource({ repositoryUrl: httpsRepo, pubspecText: clean });
      const d = classifyFlutterSource({ repositoryUrl: sshRepo, pubspecText: null });
      push('D20', 'E2 根因只看 flutter_tools/pubspec.yaml 的 SSH 依赖：SSH remote + 干净 pubspec 不得阻塞 Gate 1',
        a.status === 'warn' && a.critical === false
          && b.status === 'fail' && b.critical === true
          && c.status === 'pass' && c.critical === false
          && d.status === 'warn' && d.critical === false,
        `ssh+clean=${a.status}/${a.critical} ssh+dirty=${b.status}/${b.critical} https+clean=${c.status}/${c.critical} ssh+unreadable=${d.status}/${d.critical}`);
    }

    // D21 ★ 新 Gate 1「OHOS 引擎工件」的判定映射必须有可执行断言
    //
    //   `utils --self-test` 的 U25–U29 只锁住 ohosArtifactStatus 返回什么；
    //   "缺 har → doctor 判 fail+critical""缺 profile 只 warn""fail 项不得被
    //   --fix 自动改 SDK"是 doctor 自己的映射，必须单独钉死。
    {
      const missingHar = judgeOhosArtifacts({
        complete: false, criticalComplete: false,
        missingCritical: [{ tier: 'release', critical: true, mode: 'ohos-arm64-release' }],
        missingOptional: [], brokenUrls: [],
      });
      const broken = judgeOhosArtifacts({
        complete: false, criticalComplete: false,
        missingCritical: [], missingOptional: [],
        brokenUrls: [{ key: 'k', url: 'https://x/3.50.0%252Bohos/a.zip' }],
      });
      const profileOnly = judgeOhosArtifacts({
        complete: false, criticalComplete: true,
        missingCritical: [],
        missingOptional: [{ tier: 'profile', critical: false, mode: 'ohos-arm64-profile' }],
        brokenUrls: [],
      });
      const good = judgeOhosArtifacts({
        complete: true, criticalComplete: true,
        missingCritical: [], missingOptional: [], brokenUrls: [],
      });
      // 旧形状（只有 missing、没有分级字段）也必须判 fail，不能被兼容分支悄悄放行。
      const legacyShape = judgeOhosArtifacts({
        complete: false,
        missing: [{ mode: 'ohos-arm64-release' }],
        brokenUrls: [],
      });
      push('D21', '缺 debug/release har 或 URL 双重编码 → fail+critical 且 autofix 不可用；缺 profile 只 warn；齐全 pass',
        missingHar.status === 'fail' && missingHar.critical === true && missingHar.autofixAvailable === false
          && broken.status === 'fail' && broken.critical === true && broken.autofixAvailable === false
          && profileOnly.status === 'warn' && profileOnly.critical === false
          && good.status === 'pass' && good.critical === false
          && legacyShape.status === 'fail' && legacyShape.critical === true,
        `missing=${missingHar.status}/${missingHar.critical}/autofix=${missingHar.autofixAvailable} broken=${broken.status}/${broken.critical}/autofix=${broken.autofixAvailable} profile=${profileOnly.status}/${profileOnly.critical} good=${good.status}/${good.critical} legacy=${legacyShape.status}/${legacyShape.critical}`);
    }

    // D22 ★ 新 Gate 1「SemanticsRole.slider」必须区分"缺分支 / 旧版补错 / 已修"
    //
    //   旧脚本补的是 `_unimplemented`，编译能过但 debug 下必抛 —— 这种"看起来已修"
    //   的状态最容易骗过只看"slider 行存在不存在"的检查，必须有专门负例。
    {
      const src = '      SemanticsRole.dragHandle => _unimplemented,\n';
      const legacy = '      SemanticsRole.slider => _unimplemented,\n';
      const fixed = '      SemanticsRole.slider => _noCheckRequired,\n';
      const a = judgeSemanticsSlider(patchSemanticsRoleSlider(src));
      const b = judgeSemanticsSlider(patchSemanticsRoleSlider(legacy));
      const c = judgeSemanticsSlider(patchSemanticsRoleSlider(fixed));
      const d = judgeSemanticsSlider(patchSemanticsRoleSlider(src, { hasSliderMember: false }));
      push('D22', 'slider：缺分支与旧版 `_unimplemented` 均 fail+critical；engine 无 slider 枚举时 pass；`_noCheckRequired` 才 pass（负向）',
        a.status === 'fail' && a.critical === true && a.autofixAvailable === false
          && b.status === 'fail' && b.critical === true && b.autofixAvailable === false
          && c.status === 'pass' && c.critical === false
          && d.status === 'pass' && d.critical === false,
        `missing=${a.status}/${a.critical}/autofix=${a.autofixAvailable} legacy=${b.status}/${b.critical}/autofix=${b.autofixAvailable} fixed=${c.status}/${c.critical} notRequired=${d.status}/${d.critical}`);
    }

    // D23 ★ PATH 遮蔽判据必须真实执行，不能只注册不跑
    //
    //   本机（WSL2）的标准形态就是"PATH 首位是 /mnt/d 的 Windows hvigorw"，
    //   这条断言要求 evidence 里留下 `which hvigorw` 的原始输出 ——
    //   只断言"检查项存在"会放过一条永远返回 pass 的空壳。
    {
      const c = checks.find((x) => x.id === 'env.tool.path_shadow');
      const onLinux = process.platform === 'linux';
      const ok = Boolean(c) && (onLinux
        ? c.evidence.includes('which hvigorw') && ['pass', 'warn', 'fail'].includes(c.status)
        : c.status === 'skip');
      push('D23', 'PATH 遮蔽判据必须真实执行：Linux 上 evidence 含 which 原始输出，非 Linux 为 skip',
        ok,
        c ? `${c.id}=${c.status} evidence=${String(c.evidence).slice(0, 90).replace(/\n/g, ' / ')}` : '检查项缺失');
    }

    const failed = results.filter((r) => !r.pass);
    await emit({
      schema: 'flutter-ohos-expert/doctor-selftest@1',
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
  const projectDir = path.resolve(args.project ?? process.cwd());
  const outPath = args.out ? path.resolve(args.out) : path.join(projectDir, '.flutter-ohos', ARTIFACTS.doctor);

  const payload = await probeEnv(projectDir);

  // ── --fix：只处理"声明了 autofix 且真的可修"的项 ──
  //
  // ★ 为什么修复逻辑放在 probeEnv **之后**、而不是检测过程中：
  //   探测必须保持只读（可能只是在体检别人的机器，不能有副作用）。
  //   `--fix` 是用户显式要求"改变这台机器"，此时才允许动手。
  //
  // ★ 修复后**必须复验**，不能装完就报成功。
  //   实测教训：`npm i -g` 成功 ≠ `devecocli` 可用。
  //   典型反例是 PATH 里没有该 bin 目录 —— 装是装上了，
  //   `which devecocli` 仍然找不到。不复验就会给出一个假的"已修复"。
  if (args.fix === true) {
    const fixes = [];

    for (const c of payload.checks ?? []) {
      if (!c.autofix || c.autofix.available === false) {
        if (c.autofix) {
          fixes.push({
            id: c.id,
            applied: false,
            ok: false,
            action: c.autofix.action,
            detail: `跳过：${c.autofix.skipReason ?? '不可自动修复'}`,
          });
        }
        continue;
      }

      // 目前只有 devecocli 一项有自动安装能力。
      // 其余项即便声明了 autofix 也只输出建议（例如 DEVECO_SDK_HOME 的 export，
      // 那是 shell 会话级动作，脚本替用户改 shell 配置属于越界）。
      if (AUTOFIX_INSTALLABLE_IDS.includes(c.id) && c.status !== 'pass') {
        const inst = await installDevecoCli({ channel: 'stable' });
        let reverified = null;
        if (inst.ok) {
          reverified = await detectDevecoCli();
        }
        fixes.push({
          id: c.id,
          applied: inst.ok,
          // ok 表示"修完且复验通过"，不是"命令没报错"
          ok: Boolean(inst.ok && reverified?.found),
          action: `npm i -g ${DEVECO_CLI_PKG}@stable`,
          detail: inst.ok
            ? (reverified?.found
              ? `已安装 ${reverified.version}（${reverified.source}）`
              : `安装命令成功，但仍探测不到 —— ${reverified?.evidence ?? ''}`)
            : inst.evidence,
          nextActions: inst.ok && reverified?.found ? [] : (inst.nextActions ?? []),
        });
        continue;
      }

      fixes.push({
        id: c.id,
        applied: false,
        ok: false,
        action: c.autofix.action,
        detail: '该项只有建议动作，本脚本不代为执行（避免改动用户的 shell / 工程配置）',
      });
    }

    payload.fixes = fixes;
    payload.fixSummary = {
      attempted: fixes.length,
      applied: fixes.filter((f) => f.applied).length,
      verified: fixes.filter((f) => f.ok).length,
      // ★ 区分"装上了"和"装上了且能用"：只有 verified 才算真的修好
      note: 'applied=命令执行成功；verified=修完复验通过。只有 verified 才算修好。',
      // ★ 0 项也要说清楚为什么 —— 否则用户看到空记录会以为 --fix 没生效
      verdict: fixes.length === 0
        ? '没有需要修复的项（所有可自动修复的检查均已通过，未做任何改动）'
        : (fixes.every((f) => f.ok) ? '全部修复并复验通过' : '部分项未修好，见 fixes[].detail'),
    };

    // 修完重新探测一次，让报告的结论反映**修复后**的真实状态，
    // 而不是把修复前的结论原样带出去。
    if (fixes.some((f) => f.applied)) {
      const again = await probeEnv(projectDir);
      payload.checks = again.checks;
      payload.summary = again.summary;
      payload.gate = again.gate;
      payload.resolved = again.resolved;
      payload.fixes = fixes; // 保留修复记录
      payload.fixSummary = {
        attempted: fixes.length,
        applied: fixes.filter((f) => f.applied).length,
        verified: fixes.filter((f) => f.ok).length,
        note: 'applied=命令执行成功；verified=修完复验通过。只有 verified 才算修好。',
        verdict: fixes.length === 0
          ? '没有需要修复的项（所有可自动修复的检查均已通过，未做任何改动）'
          : (fixes.every((f) => f.ok) ? '全部修复并复验通过' : '部分项未修好，见 fixes[].detail'),
        rechecked: true,
      };
    }
  }

  await emit(payload, { outPath, exitCode: payload.gate?.open ? 0 : 1 });
}

main('doctor', mainFn);