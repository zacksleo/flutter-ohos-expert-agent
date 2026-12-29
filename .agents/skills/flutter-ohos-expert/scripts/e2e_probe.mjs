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
  HOME, capabilityFields, emit, exists, isCliEntry, main, parseArgs, parseScreenLockDump, readJson, run,
  resolveFlutter, resolveSdkRoot, resolveTool, unlockDeviceIfLocked,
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

/** `hdc list targets` 的空态与多设备都显式表达；`[Empty]` 不是设备名，不许当目标用。 */
export function parseHdcTargets(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\[?empty\]?$/i.test(l) && !/^(?:error|fail|unknown)/i.test(l));
}

/**
 * 解析 `flutter devices --machine`（JSON 数组）或人类可读输出。
 *
 * ★ 命名空间实测差异（macOS 模拟器 vs HarmonyOS PC）：
 *   · macOS 模拟器：flutter device id = `127.0.0.1:5555`（恰好等于 hdc target）
 *   · HarmonyOS PC：flutter device id = `ohos-local`（不等 HDC target）
 *   所以不能把 hdc target 直接当 flutter device，也不能只认 `ohos-local`。
 */
export function parseFlutterDevices(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr)
        ? arr.filter((d) => d && d.id).map((d) => ({
          id: String(d.id),
          name: d.name ?? null,
          targetPlatform: d.targetPlatform ?? d.platform ?? null,
          emulator: d.emulator ?? null,
          sdk: d.sdk ?? null,
        }))
        : [];
    } catch { /* 不是合法 JSON 数组，按行解析 */ }
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        const d = JSON.parse(t);
        if (d?.id) out.push({ id: String(d.id), name: d.name ?? null, targetPlatform: d.targetPlatform ?? null, emulator: d.emulator ?? null, sdk: d.sdk ?? null });
        continue;
      } catch { /* 普通文本行 */ }
    }
    // HarmonyOS (desktop) • ohos-local • ohos-arm64 • HarmonyOS 7.0.0.109 (API 26) ohos-arm64
    const parts = t.split('•').map((x) => x.trim());
    if (parts.length >= 2 && parts[1]) {
      out.push({ id: parts[1], name: parts[0] || null, targetPlatform: parts[2] || null, emulator: null, sdk: parts[3] || null });
    }
  }
  const seen = new Set();
  return out.filter((d) => (seen.has(d.id) ? false : (seen.add(d.id), true)));
}

/**
 * 选择传给 `flutter test -d` 的设备 id。
 *
 * 优先级：显式 --device > 唯一 OHOS 设备 > 与 hdc target 同 id 的设备 >
 * 唯一 hdc target > `ohos-local` 兜底。多台 OHOS 设备时给出 candidates 并要求
 * 调用方显式指定，绝不悄悄猜一台。
 *
 * @returns {{id:string, source:string, device?:object, candidates?:object[], needsExplicit?:boolean}}
 */
export function chooseFlutterDevice({ requested = null, devices = [], hdcTargets = [] } = {}) {
  if (requested) return { id: String(requested), source: 'cli' };
  const ohos = devices.filter((d) => /ohos|harmony/i.test(`${d.targetPlatform ?? ''} ${d.id ?? ''} ${d.name ?? ''}`));
  if (ohos.length === 1) return { id: ohos[0].id, source: 'flutter-devices', device: ohos[0] };
  if (ohos.length > 1) {
    const byHdc = ohos.find((d) => hdcTargets.includes(d.id));
    if (byHdc) return { id: byHdc.id, source: 'hdc-match', device: byHdc, candidates: ohos };
    return { id: ohos[0].id, source: 'flutter-devices-first-of-many', device: ohos[0], candidates: ohos, needsExplicit: true };
  }
  const byHdc = devices.find((d) => hdcTargets.includes(d.id));
  if (byHdc) return { id: byHdc.id, source: 'hdc-match', device: byHdc };
  if (hdcTargets.length === 1) return { id: hdcTargets[0], source: 'hdc-only' };
  return { id: 'ohos-local', source: 'default', candidates: devices };
}

/**
 * hdc 候选路径（纯函数，便于跨平台负向单测）。
 *
 * 不直接返回“找到的路径”，只给候选清单；真正存在性判断由 resolveTool 做。
 * macOS 的两套布局都要覆盖：DevEco 内置 `Contents/sdk` 与 SDK Manager 的
 * `~/Library/OpenHarmony/Sdk/<api>/toolchains`（后者由 resolveTool 枚举）。
 */
// ★ home 默认取 $HOME：生产调用 resolveHdcExec() 只传 sdkRoot，
//   若默认 null，HarmonyOS PC 的 command-line-tools 候选会恒为空 ——
//   T26 只测“显式传 home”的形状，发现不了这个断档（评审 P3）。
export function hdcCandidates({ sdkRoot = null, devecoRoot = null, env = {}, home = HOME, platform = process.platform } = {}) {
  const exe = platform === 'win32' ? 'hdc.exe' : 'hdc';
  // 纯函数按“目标平台”的路径语义拼候选；这样在 Windows 上跑 Darwin /
  // HarmonyOS 的负向单测时，不会把反斜杠误当成目标平台的路径。
  const pjoin = platform === 'win32' ? path.win32.join : path.posix.join;
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  if (env.HDC) push(env.HDC);
  if (sdkRoot) {
    push(pjoin(sdkRoot, 'default', 'openharmony', 'toolchains', exe));
    push(pjoin(sdkRoot, 'default', 'hms', 'toolchains', exe));
  }
  if (env.DEVECO_SDK_HOME) {
    push(pjoin(env.DEVECO_SDK_HOME, 'default', 'openharmony', 'toolchains', exe));
    push(pjoin(env.DEVECO_SDK_HOME, 'default', 'hms', 'toolchains', exe));
  }
  const root = devecoRoot ?? (platform === 'darwin'
    ? '/Applications/DevEco-Studio.app/Contents'
    : platform === 'win32'
      ? 'C:\\Program Files\\Huawei\\DevEco Studio'
      : platform === 'linux' && home
        ? pjoin(home, 'deveco-studio')
        : null);
  if (root) push(pjoin(root, 'sdk', 'default', 'openharmony', 'toolchains', exe));
  // ★ 不写作者机器的绝对路径：其他 HarmonyOS PC 上 command-line-tools 可能装在别处，
  //   而且 T26 曾把这个字面量锁成期望值（等于把硬编码焊死）。按 $HOME 拼布局即可。
  if (platform === 'openharmony' && home) {
    push(pjoin(home, 'command-line-tools', 'sdk', 'default', 'openharmony', 'toolchains', exe));
  }
  return out;
}

/**
 * 解析 hdc 可执行文件：显式 --hdc / $HDC → PATH+DevEco（resolveTool）→ 候选路径 → PATH 探测。
 * 返回 {path, source, tried}，永不抛异常。
 */
async function resolveHdcExec({ projectDir, requested = null } = {}) {
  if (requested) return { path: String(requested), source: 'cli', tried: [] };
  if (process.env.HDC) return { path: process.env.HDC, source: 'env:HDC', tried: [] };

  const sdk = await resolveSdkRoot({ cwd: projectDir });
  const tool = await resolveTool('hdc', { cwd: projectDir, sdkRoot: sdk.resolved ?? undefined });
  if (tool.path) return { path: tool.path, source: tool.source, tried: tool.tried };

  for (const c of hdcCandidates({ sdkRoot: sdk.resolved })) {
    if (await exists(c)) return { path: c, source: 'candidate', tried: [...(tool.tried ?? []), c] };
  }
  const probe = await run('hdc', ['list', 'targets'], { cwd: projectDir, timeoutMs: 15_000 });
  if (!probe.spawnError) return { path: 'hdc', source: 'PATH-probe', tried: tool.tried ?? [] };
  return { path: null, source: 'not-found', tried: tool.tried ?? [] };
}

/**
 * 设备前置动作计划（纯函数，便于负向单测）。
 *
 * ★ 为什么必须有（HarmonyOS PC 实测）：跑测约 14 秒后，窗口转后台/息屏会让
 *   FlutterAbility 收到 onBackground，AppDfr 报 THREAD_BLOCK_6S，E2E 卡死在第 4 条
 *   （F04 等 6 秒超时）。手工执行 `power-shell timeout -o` + `power-shell wakeup`
 *   之后同一条用例从 FAIL 变 PASS。这个前置是真实的平台适配能力，不能靠人肉记。
 *
 * 拿不到 hdc 或没有设备时返回 skipped —— 绝不把“没做”写成“已保持前台”。
 */
export function planPreflight({ hdc, targets }) {
  const list = (Array.isArray(targets) ? targets : []).filter(Boolean);
  if (!hdc) {
    return {
      status: 'skipped',
      reason: 'hdc-not-found',
      steps: [],
      note: '未提供 hdc，无法覆盖息屏时间；长时跑测可能被系统挂起（表现为 E_TEST_ABORT 卡在中途）',
    };
  }
  if (!list.length) {
    return {
      status: 'skipped',
      reason: 'no-device',
      steps: [],
      note: 'hdc list targets 为空，跳过设备前置；不冒充已保持前台',
    };
  }
  return {
    status: 'planned',
    target: list[0],
    steps: [
      { id: 'P1', args: ['shell', 'power-shell timeout -o 3600000'], confirm: /Override screen off time/i, why: '跑测期间禁止息屏' },
      { id: 'P2', args: ['shell', 'power-shell wakeup'], confirm: /WakeupDevice/i, why: '唤醒屏幕并保持可见' },
      {
        id: 'P3',
        args: ['shell', "hidumper -s WindowManagerService -a '-a'"],
        confirm: /ScreenGroup|WindowName/i,
        // ★ 不能按『出现 SCBScreenLock 即锁屏』判：PC 解锁态也会列出预分配的隐藏锁屏窗口（ZOrd=-1）。
        judge: detectScreenLockDump,
        judgeReason: 'screen-locked',
        why: '检测锁屏：锁屏下 App 起不到前台，VM Service 连不上，会被误判成“启动即崩溃”',
      },
    ],
    // 锁屏时按回车解锁（无密码锁屏；有密码时回车只弹密码框，仍是安全动作）。
    // 解锁动作本身不产生"通过"，最终结论只看解锁后的窗口表复核。
    unlock: { keyEvent: 2054, maxAttempts: 2 },
    restore: { id: 'P9', args: ['shell', 'power-shell timeout -r'] },
  };
}

/**
 * 锁屏判定：只看窗口名出现与否是不够的。
 *
 * 【真机】HarmonyOS PC（API 26）**解锁态**下执行
 *   hdc shell "hidumper -s WindowManagerService -a '-a'"
 * 仍会列出两行锁屏窗口：
 *   SCBScreenLock13      0  4490  18  2110 1 0  -1  0  ...
 *   SCBScreenLockWifiPan 0  4490  19  2127 1 0  -1  0  ...
 * 它们是预分配的**隐藏**窗口（ZOrd = -1）。旧实现「出现 SCBScreenLock 即锁屏」
 * 在这台机器上一律误判锁屏，把正常设备挡在 E2E 门外。
 *
 * 判据：只有 ZOrd >= 0（真正可见/参与合成）的锁屏窗口才算锁屏。
 * 表头列序：WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation，ZOrd 为第 8 列。
 *
 * @param {string} output hidumper 原始输出
 * @returns {{locked:boolean, found:number, visible:string[], hidden:string[]}}
 *
 * 实现收敛在 shared/utils.mjs（run_pipeline 与 e2e_probe 两个消费者必须同一判据，
 * 各写一份必然漂移）；这里保留同名导出，历史调用点与自检不用改。
 */
export function detectScreenLockDump(output) {
  return parseScreenLockDump(output);
}

/**
 * 收敛前置执行结果：rc=0 不够，必须出现确认串才算生效。
 * 负向：rc=0 但输出没有确认串 → 记 no-confirm-output，不许算 applied。
 */
export function judgePreflight(plan, ran) {
  const steps = plan?.steps ?? [];
  const results = Array.isArray(ran) ? ran : [];
  const failed = [];
  const evidence = [];
  for (const st of steps) {
    const r = results.find((x) => x.id === st.id);
    if (!r) { failed.push({ id: st.id, reason: 'not-run' }); continue; }
    evidence.push({
      id: st.id,
      why: st.why,
      command: 'hdc' + (plan.target ? ' -t ' + plan.target : '') + ' ' + st.args.join(' '),
      code: r.code ?? null,
      output: String(r.output ?? '').trim().slice(0, 200),
    });
    if (!r.ok) { failed.push({ id: st.id, reason: 'exit-' + (r.code ?? 'null') }); continue; }
    if (st.confirm && !st.confirm.test(String(r.output ?? ''))) {
      failed.push({ id: st.id, reason: 'no-confirm-output' });
      continue;
    }
    // 负向条件：命中即拦。锁屏下 power-shell wakeup 只点亮锁屏界面，App 无法到前台，
    // flutter test 只会报“应用已启动但立即退出”，把设备状态误归因成应用崩溃。
    if (st.forbid && st.forbid.test(String(r.output ?? ''))) {
      failed.push({ id: st.id, reason: st.forbidReason ?? 'forbidden-output' });
      continue;
    }
    // 结构化判据：把『窗口名出现』升级成『窗口可见』，避免 PC 预分配隐藏窗口造成误判。
    if (typeof st.judge === 'function') {
      const v = st.judge(String(r.output ?? ''));
      if (v && v.locked) {
        failed.push({ id: st.id, reason: st.judgeReason ?? 'judge-failed', evidence: v });
      }
    }
  }
  return { status: failed.length ? 'partial' : 'applied', failed, evidence };
}

/** 真正执行前置动作；单步失败不抛异常，交给 judgePreflight 归因。 */
async function runPreflight(hdc, plan) {
  if (plan.status !== 'planned') return { ...plan, steps: plan.steps.map((st) => ({ id: st.id, why: st.why })) };
  const ran = [];
  for (const st of plan.steps) {
    const r = await run(hdc, ['-t', plan.target, ...st.args], { timeoutMs: 30_000 });
    ran.push({ id: st.id, ok: r.ok, code: r.code ?? null, output: (r.stdout || '') + (r.stderr || '') });
  }
  let judged = judgePreflight(plan, ran);
  // 锁屏自愈：设备锁着时先按回车解锁，再读一次窗口表复核。
  // 只有复核确认不再锁屏才撤销 screen-locked；按键 rc=0 但设备仍锁着 → 保留失败（负向）。
  let unlock = null;
  if (plan.unlock && judged.failed.some((f) => f.reason === 'screen-locked')) {
    unlock = await unlockDeviceIfLocked({
      hdc, device: plan.target, run, keyEvent: plan.unlock.keyEvent, maxAttempts: plan.unlock.maxAttempts,
    });
    // 复核结论以「窗口表里 ZOrd 是否 < 0」为准：探测时若已不锁（例如解锁动作之外的因素），
    // 恢复同样成立，不应因为 attempts=0 继续判失败。
    if (unlock.status === 'unlocked') {
      judged = {
        ...judged,
        status: 'applied',
        failed: judged.failed.filter((f) => f.reason !== 'screen-locked'),
        recovered: judged.failed.filter((f) => f.reason === 'screen-locked'),
      };
    } else {
      judged = {
        ...judged,
        failed: judged.failed.map((f) => (f.reason === 'screen-locked' ? { ...f, unlock } : f)),
      };
    }
  }
  return {
    status: judged.status,
    target: plan.target,
    failed: judged.failed,
    ...(unlock ? { unlock } : {}),
    ...(judged.recovered ? { recovered: judged.recovered } : {}),
    evidence: judged.evidence,
    steps: plan.steps.map((st) => ({ id: st.id, why: st.why })),
  };
}

/** 测试结束后把息屏时间还原；失败只记证据，不改整轮结论。 */
async function restorePreflight(hdc, plan) {
  if (plan.status !== 'planned' || !plan.restore) return null;
  const r = await run(hdc, ['-t', plan.target, ...plan.restore.args], { timeoutMs: 30_000 });
  return { command: 'hdc -t ' + plan.target + ' ' + plan.restore.args.join(' '), code: r.code ?? null, output: ((r.stdout || '') + (r.stderr || '')).trim().slice(0, 200) };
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
  _declaredHome = ((m['homeTexts'] as List?) ?? const []).map((x) => x.toString()).toList();
  _dismissButtons = ((m['dismissButtons'] as List?) ?? const []).map((x) => x.toString()).toList();
  final feats = (m['features'] as List).cast<Map<String, dynamic>>();
  testWidgets('flutter_ohos_e2e_features', (WidgetTester tester) async {
    await _guarded(() async {
    // 只挂载一次（见文件头 ②）。之后每个 feature 前用 _reset 回到首页。
    app.main();
    await _waitFirstFrame(tester);
    await _settle(tester);
    await _ensureHome(tester);
    // App.main() 在 runApp 之前抛出的平台异常发生在 feature 循环之前。
    // 旧实现进入循环第一件事就是 _asyncErrors.clear()，把启动失败证据清掉，
    // 于是只能看到"Test starting..."，看不到真正的 MissingPluginException。
    final startupErrors = <String>[..._asyncErrors];
    if (startupErrors.isNotEmpty) {
      debugPrint('[E2E] startup-async-errors: ' + startupErrors.join(' | '));
    }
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
      final errs = <String>[...startupErrors, ..._asyncErrors];
      if (errs.isNotEmpty && status == 'FAIL') {
        // 步骤失败时也把异步平台异常附上：否则只能看到"缺少文本"，
        // 看不到 App.main() 在 runApp 之前就被 MissingPluginException 打断。
        detail = detail + ' || 异步平台异常: ' + errs.join(' | ');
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
  // ★ 启动阻断页优先于 AppBar 判定（真机实测 sidekick）：
  //   compatibility check 页（缺少 Git 等组件）自带 AppBar，但它是**阻断页**，
  //   不是首页。旧实现看到 AppBar 就 return，后续每个 feature 都找不到
  //   Dashboard/Projects/Explore，整轮被判业务缺失。
  //   清单里的 dismissButtons 是真实用户路径上的按钮（Ignore / Skip / 忽略），
  //   点击由被测应用自己的 onPressed 推进状态，不改业务代码。
  for (var i = 0; i < 6; i += 1) {
    var dismissed = false;
    for (final label in _dismissButtons) {
      final b = _findText(label);
      if (b.evaluate().isNotEmpty) {
        await t.tap(b.first);
        await _pumpSafe(t, const Duration(milliseconds: 350));
        await _pumpSafe(t, const Duration(milliseconds: 350));
        _drainAsync(t);
        dismissed = true;
        break;
      }
    }
    if (dismissed) continue;
    if (find.byType(AppBar).evaluate().isNotEmpty) return;
    // 欢迎引导页（ScreenWelcome）只有图片 + 右下角 FAB，没有 Text。
    // 新装/清数据后 welcomeFinished=false 会先落在这里，主界面功能全部找不到控件。
    // 按 App 自己的流程点 FAB 前进 3 页 -> 置 welcomeFinished -> 进 MainApp（不直接改业务）。
    final fab = find.byType(FloatingActionButton);
    if (fab.evaluate().isEmpty) break;
    await t.tap(fab.first);
    await _pumpSafe(t, const Duration(milliseconds: 350));
    await _pumpSafe(t, const Duration(milliseconds: 350));
  }
  await _settle(t);
}

/// 清单声明的首页文本：全部在场才算回到首页。
/// 为空时退化为"没有应用内返回控件即根页" —— 桌面 App（NavigationRail）没有
/// BackButton，硬编码某个 App 的分类标题会把第二个 App 的根页永远判成"不在首页"，
/// 于是每条 feature 结束都按系统返回，把 Ability 收到后台。
List<String> _declaredHome = <String>[];

/// 启动阻断页上的关闭按钮文案（清单声明，例如 sidekick 的 compatibility check「Ignore」）。
/// 必须在内置 AppBar 判定之前点击，否则阻断页会被当成首页（见 _ensureHome）。
List<String> _dismissButtons = <String>[];

bool _atHome() {
  if (_declaredHome.isNotEmpty) {
    for (final s0 in _declaredHome) {
      if (find.text(s0).evaluate().isEmpty) return false;
    }
    return true;
  }
  return _backAffordance() == null;
}

/// 找应用内的返回控件（真实用户路径）。
/// 优先用它而不是平台返回键：App 自己的返回按钮走 go_router 的 context.pop()，
/// 而 handlePopRoute 在根路由会落到 SystemNavigator.pop()，把 Ability 收到后台。
Finder? _backAffordance() {
  final direct = find.byType(BackButton);
  if (direct.evaluate().isNotEmpty) return direct;
  final icon = find.byWidgetPredicate((w) {
    if (w is! IconButton) return false;
    final i = w.icon;
    if (i is! Icon) return false;
    return i.icon == Icons.arrow_back || i.icon == Icons.arrow_back_ios || i.icon == Icons.arrow_back_ios_new;
  });
  return icon.evaluate().isNotEmpty ? icon : null;
}

/// pump 的硬护栏：App 被系统切到后台后引擎不再出帧，裸 pump 会永久挂起 ——
/// 实测 l1_patterns：SystemNavigator.pop 把 Ability 收到后台后整轮静默卡死
/// 10 分钟以上（无 FAIL、无超时、Dart 侧只有 3 个线程在 FUTEX 上休眠）。
Future<void> _pumpSafe(WidgetTester t, [Duration d = const Duration(milliseconds: 150)]) async {
  try {
    await t.pump(d).timeout(const Duration(seconds: 8));
  } on TimeoutException {
    throw StateError('E_FRAME_STALL: 应用可能已退到后台，引擎不再出帧（检查是否触发了 SystemNavigator.pop / 锁屏）');
  }
}

/// 返回上一页：优先点应用内返回按钮；只有找不到时才用平台返回通道，
/// 且**禁止 await t.binding.handlePopRoute()** —— 它的 Future 只在退场动画
/// 走完后 complete，动画又要等 pump，await 即死锁。
Future<void> _popRoute(WidgetTester t) async {
  // 已在根页时绝不能按返回：handlePopRoute 兜底会落到 SystemNavigator.pop()，
  // OHOS 把 Ability 收到后台（实测 l1_patterns F06：应用直接最小化、整轮卡死）。
  if (_atHome()) return;
  final btn = _backAffordance();
  if (btn != null) {
    await t.tap(btn.first);
  } else {
    try {
      t.binding.handlePopRoute().ignore();
    } catch (_) {
      return;
    }
  }
  for (var i = 0; i < 8; i += 1) {
    await _pumpSafe(t, const Duration(milliseconds: 120));
    _drainAsync(t);
  }
}

Future<void> _reset(WidgetTester t) async {
  // 关抽屉：Drawer 不是 Navigator 路由，返回键管不到。
  try {
    final scaf = find.byType(Scaffold);
    if (scaf.evaluate().isNotEmpty) {
      t.state<ScaffoldState>(scaf.first).closeDrawer();
    }
  } catch (_) {}

  // ★ 禁止 NavigatorState.popUntil —— go_router / Router 的页面是声明式的：
  //   pop() 要等 delegate 重建后 _history 才变化，popUntil 的 while 条件
  //   下一轮立刻又看到同一页 → 无限循环 → 主线程 100% 阻塞。
  //   实测 l1_patterns：F04 PASS 之后卡死 4 分钟，界面停在详情页，
  //   AppDfr 连续报 THREAD_BLOCK_3S/6S，进程存活但一帧都不出。
  //   改走平台返回键路径（GoRouterDelegate.popRoute），次数有界，且不 await（见 _popRoute）。
  for (var i = 0; i < 4; i += 1) {
    if (_atHome()) break;
    await _popRoute(t);
  }
  try {
    await _settle(t);
  } catch (_) {}
}

/// 等异步 main() 完成第一帧（最多 6s）。
/// 实测 sidekick：main() 是 async，要先 await Hive 初始化再 runApp；
/// 固定 pump 11 次只有 ~1.7s，慢设备上会在"测试起始页"就断言，误报成业务缺失。
Future<void> _waitFirstFrame(WidgetTester t) async {
  for (var i = 0; i < 60; i += 1) {
    // flutter_test 在 test 开始时会 runApp 一个 "Test starting..." 占位树；
    // 只有 App 真正 runApp 之后它才会消失。控件数量会骗人（占位树自身就有节点），
    // 文案不会。最多等 9s。
    final placeholder = find.text('Test starting...').evaluate().isNotEmpty;
    if (!placeholder && t.allWidgets.length > 6) return;
    await _pumpSafe(t, const Duration(milliseconds: 150));
    _drainAsync(t);
  }
}

Future<void> _settle(WidgetTester t) async {
  // 固定步进：该 App 主界面有 indeterminate LinearProgressIndicator，pumpAndSettle 永远等不到静止。
  await _pumpSafe(t);
  _drainAsync(t);
  for (var i = 0; i < 10; i += 1) {
    await _pumpSafe(t);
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
    await _popRoute(t);
    await _settle(t);
    return 'back';
  }
  if (a == 'inputText') {
    // ★ index 指定第 n 个 EditableText（0 起）。表单页有多个输入框时，
    //   「永远写第一个」会把坐标校验测成搜索框输入，结果看似 PASS 实则没测对字段。
    //   越界/缺控件必须显式失败，绝不静默回退到第一个输入框。
    final ix = st['index'];
    final target = ix is num
        ? find.byType(EditableText).at(ix.toInt())
        : find.byType(EditableText).first;
    if (target.evaluate().isEmpty) {
      throw StateError('输入框不存在:index=' + _s(ix));
    }
    await t.enterText(target, _s(st['text']));
    await _settle(t);
    return 'input[' + (ix is num ? ix.toString() : '0') + ']:' + _s(st['text']);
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

  // T16 ★ 启动阻断页：compatibility check 自带 AppBar，"看到 AppBar 就当首页"
  //    会让后续 feature 全部找不到控件（真机 sidekick）。清单声明的 dismissButtons
  //    必须在 AppBar 判定之前点击；未声明时不得硬编码任何按钮文案。
  {
    const withBtns = renderProbe({ features: [{ id: 'X', steps: [] }], dismissButtons: ['Ignore'] }, 'package:d/main.dart');
    const without = renderProbe({ features: [{ id: 'X', steps: [] }] }, 'package:d/main.dart');
    const home = withBtns.slice(withBtns.indexOf('Future<void> _ensureHome'));
    const iTap = home.indexOf('_findText(label)');
    const iAppbar = home.indexOf('find.byType(AppBar)');
    push('T22', '启动阻断页：dismissButtons 在 AppBar 判定前点击（负向：未声明时不硬编码 Ignore）',
      withBtns.includes('"Ignore"') && iTap > 0 && iAppbar > iTap && !without.includes('"dismissButtons"'),
      JSON.stringify({ iTap, iAppbar }));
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

  // T13 设备列表解析：空态 "[Empty]" 不是设备；多设备取第一个且去空行
  {
    const empty = parseHdcTargets('[Empty]\n');
    const two = parseHdcTargets('\n127.0.0.1:38381\n127.0.0.1:38382\n');
    push('T13', 'hdc 设备解析：[Empty] 不算设备；多设备取第一个',
      empty.length === 0 && two.length === 2 && two[0] === '127.0.0.1:38381',
      JSON.stringify({ empty, two }));
  }

  // T14 负向：没有 hdc / 没有设备时必须 skipped，绝不能写成 applied（不许假装已保持前台）
  {
    const a = planPreflight({ hdc: null, targets: ['127.0.0.1:38381'] });
    const b = planPreflight({ hdc: '/bin/hdc', targets: [] });
    const c = planPreflight({ hdc: '/bin/hdc', targets: ['127.0.0.1:38381'] });
    push('T14', '前置缺 hdc/设备 → skipped 且带原因；有计划时才 planned 且有息屏+唤醒两步',
      a.status === 'skipped' && a.reason === 'hdc-not-found'
      && b.status === 'skipped' && b.reason === 'no-device'
      && c.status === 'planned' && c.steps.length === 3
      && c.steps.some((x) => /timeout -o/.test(x.args.join(' ')))
      && c.steps.some((x) => /wakeup/.test(x.args.join(' ')))
      && c.steps.some((x) => typeof x.judge === 'function'),
      JSON.stringify({ a: a.status + '/' + a.reason, b: b.status + '/' + b.reason, c: c.steps.length }));
  }

  // T15 负向：rc=0 但没有确认串 / 某步没跑 → partial 且点名失败步骤，不许算 applied
  {
    const plan = planPreflight({ hdc: '/bin/hdc', targets: ['d1'] });
    const unlockedWin = 'WindowName DisplayId\nSCBDesktop4 0 4490 9';
    const ok = judgePreflight(plan, [
      { id: 'P1', ok: true, code: 0, output: 'Override screen off time to 3600000' },
      { id: 'P2', ok: true, code: 0, output: 'WakeupDevice is called' },
      { id: 'P3', ok: true, code: 0, output: unlockedWin },
    ]);
    const noConfirm = judgePreflight(plan, [
      { id: 'P1', ok: true, code: 0, output: '' },
      { id: 'P2', ok: true, code: 0, output: 'WakeupDevice is called' },
      { id: 'P3', ok: true, code: 0, output: unlockedWin },
    ]);
    const notRun = judgePreflight(plan, [{ id: 'P1', ok: true, code: 0, output: 'Override screen off time to 3600000' }]);
    push('T15', '前置判定：确认串缺失或步骤未执行 → partial 并点名，不许冒充 applied',
      ok.status === 'applied'
      && noConfirm.status === 'partial' && noConfirm.failed[0].reason === 'no-confirm-output'
      && notRun.status === 'partial' && notRun.failed[0].reason === 'not-run',
      JSON.stringify({ ok: ok.status, noConfirm: noConfirm.failed, notRun: notRun.failed }));
  }

  // T16 ★ 负向回归：生成源码里不许出现 popUntil。
  //    go_router 页面是声明式的，pop() 不会立刻改 _history，popUntil 会死循环
  //    （实测 l1_patterns F04 之后主线程 100% 阻塞、AppDfr THREAD_BLOCK_3S/6S）。
  //    必须走 handlePopRoute + 有界次数。
  {
    const src = renderProbe({ features: [{ id: 'X', steps: [] }] }, 'package:d/main.dart');
    push('T16', '生成源码：回到首页不得用 popUntil（go_router 下会死循环），必须 handlePopRoute + 有界',
      !/\.popUntil\s*\(/.test(src) && src.includes('handlePopRoute()') && /for \(var i = 0; i < \d+;/.test(src),
      'popUntilCall=' + /\.popUntil\s*\(/.test(src) + ' handlePopRoute=' + src.includes('handlePopRoute()'));
    // T18 ★ 负向回归：handlePopRoute 的 Future 只在退场动画后 complete，
    //   动画又要等 pump —— `await t.binding.handlePopRoute()` 必然死锁。
    //   【真机】l1_patterns F05 PASS 后整轮无输出挂死 10+ 分钟，设备进程存活但不产帧。
    // 注释里会写反例（"禁止 await handlePopRoute()"），判据只看代码行。
    const codeOnly = src.split('\n').filter((l) => !l.trim().startsWith('///') && !l.trim().startsWith('//')).join('\n');
    const awaited = /await\s+[\s\S]{0,40}?handlePopRoute\s*\(\s*\)/.test(codeOnly);
    const helper = /Future<void> _popRoute\(WidgetTester t\) async \{[\s\S]*?handlePopRoute\(\)\.ignore\(\)/.test(src);
    const backStep = /if \(a == 'back'\) \{\s*await _popRoute\(t\);/.test(src);
    push('T18', '生成源码：handlePopRoute 必须丢 Future（.ignore()）后再 pump，禁止 await（必然死锁）',
      !awaited && helper && backStep,
      JSON.stringify({ awaited, helper, backStep }));
    // T19 ★ 负向回归：根路由上 handlePopRoute 会落到 SystemNavigator.pop()，
    //   OHOS 把 Ability 收到后台 → 引擎不再出帧 → 后续 pump 永久挂起。
    //   返回必须优先点应用内返回控件，平台通道只做兜底。
    const prefersInApp = (x) => /Finder\? _backAffordance\(\)/.test(x)
      && /final btn = _backAffordance\(\);/.test(x)
      && /if \(btn != null\) \{\s*\n\s*await t\.tap\(btn\.first\);/.test(x);
    const noInApp = src.replace('final btn = _backAffordance();', 'final btn = null;');
    // 根页必须直接 return：否则平台通道兜底会 SystemNavigator.pop() 把 Ability 收到后台。
    const homeGuard = (x) => /_popRoute\(WidgetTester t\) async \{\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(_atHome\(\)\) return;/.test(x);
    const noGuard = src.replace('if (_atHome()) return;', '// guard removed');
    push('T19', '生成源码：返回优先点应用内返回控件、根页直接 no-op，handlePopRoute 只作兜底（根路由会退到后台）',
      prefersInApp(src) && !prefersInApp(noInApp) && homeGuard(src) && !homeGuard(noGuard),
      JSON.stringify({ real: prefersInApp(src), mutated: prefersInApp(noInApp), guard: homeGuard(src), guardMutated: homeGuard(noGuard) }));
    // T20 ★ 负向回归：裸 pump 在 Ability 后台化后永不返回（实测整轮静默挂死）。
    //   所有 pump 必须经 _pumpSafe（带 timeout 护栏）。用变异测试证明判据会红。
    const pumpGuarded = (x) => /await t\.pump\(d\)\.timeout\(const Duration\(seconds: 8\)\)/.test(x)
      && !/await t\.pump\(const Duration/.test(x)
      && !/await t\.pump\(\);/.test(x)
      && /await _pumpSafe\(t/.test(x);
    const naked = src.replace('await _pumpSafe(t);', 'await t.pump();');
    push('T20', '生成源码：所有 pump 必须走 _pumpSafe（后台化后裸 pump 永不返回）',
      pumpGuarded(src) && !pumpGuarded(naked),
      JSON.stringify({ real: pumpGuarded(src), mutated: pumpGuarded(naked) }));
  }

  // T17 ★ 锁屏判定必须看「窗口是否可见」，不能只看「窗口名出现」
  //   【真机】HarmonyOS PC(API 26) 解锁态下 hidumper 仍列出 SCBScreenLock13 / SCBScreenLockWifiPan，
  //   它们是预分配的隐藏窗口（ZOrd=-1）。按名字判会把正常设备一律判成锁屏，E2E 永远跑不起来。
  {
    const plan = planPreflight({ hdc: "/bin/hdc", targets: ["d1"] });
    const lockStep = plan.steps.find((x) => x.id === "P3");
    const header = "WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation";
    const runP3 = (out) => judgePreflight(plan, [
      { id: "P1", ok: true, code: 0, output: "Override screen off time to 3600000" },
      { id: "P2", ok: true, code: 0, output: "WakeupDevice is called" },
      { id: "P3", ok: true, code: 0, output: out },
    ]);
    const lockedVisible = runP3([header, "SCBScreenLock13 0 4490 18 2110 1 0 5 0"].join("\n"));
    const unlockedPc = runP3([header,
      "SCBDesktop4 0 4490 9 2001 1 0 2 0",
      "SCBScreenLock13 0 4490 18 2110 1 0 -1 0",
      "SCBScreenLockWifiPan 0 4490 19 2127 1 0 -1 0",
    ].join("\n"));
    const noLockRow = runP3([header, "SCBDesktop4 0 4490 9 2001 1 0 2 0"].join("\n"));
    push("T17", "锁屏检测：仅可见锁屏窗口(ZOrd>=0)算锁屏；PC 预分配隐藏窗口(ZOrd=-1)必须放行",
      lockedVisible.status === "partial" && lockedVisible.failed.some((f) => f.reason === "screen-locked")
      && unlockedPc.status === "applied" && noLockRow.status === "applied" && !!lockStep,
      JSON.stringify({ locked: lockedVisible.status, unlockedPc: unlockedPc.failed, noLockRow: noLockRow.status }));
    const d1 = detectScreenLockDump("SCBScreenLock13 0 4490 18 2110 1 0 -1 0");
    const d2 = detectScreenLockDump("SCBScreenLock13 0 4490 18 2110 1 0 3 0");
    const d3 = detectScreenLockDump("SCBDesktop4 0 4490 9 2001 1 0 2 0");
    push("T17b", "detectScreenLockDump：隐藏 -1 放行 / 可见 3 判锁屏 / 无锁屏行放行（三条负向）",
      d1.locked === false && d1.hidden.length === 1
      && d2.locked === true && d2.visible.length === 1
      && d3.locked === false && d3.found === 0,
      JSON.stringify({ d1, d2, d3 }));
  }

  // T21 ★ 锁屏自愈：解锁必须「按回车 → 复核窗口表」，不许拿按键 rc=0 当解锁成功
  //   【真机】PC 构建 4–6 分钟期间自动锁屏，wakeup 只点亮锁屏，e2e 假失败。
  {
    const header = "WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation";
    const lockedDump = [header, "SCBScreenLock13 0 4490 18 2110 1 0 2000 0"].join("\n");
    const unlockedDump = [header, "SCBScreenLock13 0 4490 18 2110 1 0 -1 0"].join("\n");
    const fakeRun = (sequence) => {
      const calls = [];
      let locked = sequence.locked;
      const fn = async (cmd, argv) => {
        const cmdline = argv.join(" ");
        calls.push(cmdline);
        if (cmdline.includes("uidumper")) throw new Error("unreachable");
        if (cmdline.includes("uitest uiInput keyEvent")) {
          if (sequence.unlocksAfter) locked = false;
          return { ok: true, code: 0, stdout: "No Error\n", stderr: "" };
        }
        if (cmdline.includes("hidumper")) {
          return { ok: true, code: 0, stdout: locked ? lockedDump : unlockedDump, stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      };
      return { fn, calls };
    };
    const healed = fakeRun({ locked: true, unlocksAfter: true });
    const hopeless = fakeRun({ locked: true, unlocksAfter: false });
    const already = fakeRun({ locked: false, unlocksAfter: true });
    const r1 = await unlockDeviceIfLocked({ hdc: "/bin/hdc", device: "d1", run: healed.fn, maxAttempts: 2 });
    const r2 = await unlockDeviceIfLocked({ hdc: "/bin/hdc", device: "d1", run: hopeless.fn, maxAttempts: 2 });
    const r3 = await unlockDeviceIfLocked({ hdc: "/bin/hdc", device: "d1", run: already.fn, maxAttempts: 2 });
    const noHdc = await unlockDeviceIfLocked({});
    push("T21", "锁屏自愈：锁屏→回车→复核解锁；复核仍锁→still-locked；未锁屏不得发按键（三条负向）",
      r1.status === "unlocked" && r1.attempts.length === 1 && r1.attempts[0].lockedAfter === false
      && healed.calls.filter((c) => c.includes("keyEvent")).length === 1
      && r2.status === "still-locked" && r2.attempts.length === 2 && r2.attempts.every((a) => a.lockedAfter === true)
      && r3.status === "unlocked" && r3.attempts.length === 0 && !already.calls.some((c) => c.includes("keyEvent"))
      && noHdc.status === "skipped"
      && planPreflight({ hdc: "/bin/hdc", targets: ["d1"] }).unlock?.keyEvent === 2054,
      JSON.stringify({ healed: r1.status + "/" + r1.attempts.length, hopeless: r2.status + "/" + r2.attempts.length, already: r3.status + "/" + r3.attempts.length }));
    // planPreflight 的 unlock 配置必须真的会被 runPreflight 用上：锁屏判定失败项为 screen-locked
    const plan = planPreflight({ hdc: "/bin/hdc", targets: ["d1"] });
    const judged = judgePreflight(plan, [
      { id: "P1", ok: true, code: 0, output: "Override screen off time to 3600000" },
      { id: "P2", ok: true, code: 0, output: "WakeupDevice is called" },
      { id: "P3", ok: true, code: 0, output: lockedDump },
    ]);
    push("T21b", "锁屏失败项必须命名为 screen-locked（runPreflight 的解锁分支依赖这个 reason）",
      judged.status === "partial" && judged.failed.some((f) => f.reason === "screen-locked"),
      JSON.stringify(judged.failed));
  }

  // T23 输入：index 指定第 n 个输入框；越界显式报错，不回退到第一个（负向）
  {
    const src = renderProbe({ features: [{ id: 'X', steps: [{ action: 'inputText', index: 2, text: 'abc' }] }] }, 'package:d/main.dart');
    const noIx = renderProbe({ features: [{ id: 'X', steps: [{ action: 'inputText', text: 'abc' }] }] }, 'package:d/main.dart');
    push('T23', '输入：index 指定第 n 个输入框；越界报错而非回退到第一个',
      src.includes('find.byType(EditableText).at(ix.toInt())')
      && src.includes('输入框不存在:index=')
      && noIx.includes('find.byType(EditableText).first'),
      'ok');
  }

  // T24 依赖解析：镜像推断 + package_config 真判据（负向：失败输出不得当成功）
  {
    const cfg = JSON.stringify({ packages: [
      { name: 'flutter', rootUri: 'file:///opt/flutter/packages/flutter' },
      { name: 'rain', rootUri: '../' },
      { name: 'geolocator', rootUri: 'file:///home/u/.pub-cache/hosted/pub.flutter-io.cn/geolocator-11.1.0' },
    ] });
    const cfg2 = JSON.stringify({ packages: [
      { name: 'flutter', rootUri: 'file:///opt/flutter/packages/flutter' },
      { name: 'x', rootUri: 'file:///home/u/.pub-cache/hosted/pub.dev/x-1.0.0' },
    ] });
    const withIt = JSON.stringify({ packages: [{ name: 'integration_test', rootUri: 'file:///opt/flutter/packages/integration_test' }] });
    push('T24', '依赖解析：从缓存 rootUri 推断镜像；integration_test 必须以 package_config 为准（负向：坏 JSON/缺包都判否）',
      inferHostedUrl(cfg) === 'https://pub.flutter-io.cn'
      && inferHostedUrl(cfg2) === 'https://pub.dev'
      && inferHostedUrl('not json') === null
      && packageConfigHasPkg(withIt, 'integration_test') === true
      && packageConfigHasPkg(cfg, 'integration_test') === false
      && packageConfigHasPkg('not json', 'integration_test') === false,
      JSON.stringify({ mirror: inferHostedUrl(cfg), has: packageConfigHasPkg(cfg, 'integration_test') }));
  }

  // T25 设备选择：显式优先、macOS 模拟器 id 与 ohos-local 两种命名都要认；
  //     多台 OHOS 设备不得静默猜测（标记 needsExplicit）
  {
    const macDevices = parseFlutterDevices(JSON.stringify([
      { id: '127.0.0.1:5555', name: 'emulator', targetPlatform: 'ohos-arm64' },
      { id: 'macos', name: 'macOS', targetPlatform: 'darwin' },
    ]));
    const pcDevices = parseFlutterDevices('HarmonyOS (desktop) • ohos-local • ohos-arm64 • HarmonyOS 7.0.0 (API 26)');
    const onlyMac = chooseFlutterDevice({ devices: macDevices, hdcTargets: ['127.0.0.1:5555'] });
    const onlyPc = chooseFlutterDevice({ devices: pcDevices, hdcTargets: ['127.0.0.1:38381'] });
    const explicit = chooseFlutterDevice({ requested: 'FMR123', devices: macDevices, hdcTargets: [] });
    const multi = chooseFlutterDevice({
      devices: [
        { id: '127.0.0.1:5555', targetPlatform: 'ohos-arm64' },
        { id: '127.0.0.1:5556', targetPlatform: 'ohos-arm64' },
      ],
      hdcTargets: [],
    });
    push('T25', '设备选择：显式 --device 最优先；macOS 模拟器 id 与 ohos-local 均能选中；多台 OHOS 标记 needsExplicit（负向）',
      explicit.id === 'FMR123' && explicit.source === 'cli'
      && onlyMac.id === '127.0.0.1:5555' && onlyPc.id === 'ohos-local'
      && multi.needsExplicit === true && multi.candidates.length === 2,
      JSON.stringify({ explicit: explicit.id, mac: onlyMac.id, pc: onlyPc.id, multi: multi.needsExplicit }));
  }

  // T26 hdc 候选：macOS/Windows/HarmonyOS PC 各自的默认布局都要在；
  //     负向：未配置 sdkRoot 时不得凭空造出 macOS 路径之外的平台路径
  {
    const mac = hdcCandidates({ platform: 'darwin', home: '/Users/u' });
    const win = hdcCandidates({ platform: 'win32', home: 'C:\\Users\\u' });
    const pc = hdcCandidates({ platform: 'openharmony', home: '/home/u' });
    // 生产调用不传 home 也必须命中 $HOME 下的 command-line-tools（评审 P3 的负向锁）。
    const pcDefaultHome = hdcCandidates({ platform: 'openharmony' });
    const linuxNoHome = hdcCandidates({ platform: 'linux', home: null });
    push('T26', 'hdc 候选：macOS 含 DevEco Contents/sdk，Windows 用 hdc.exe，HarmonyOS PC 按 $HOME 拼 command-line-tools（默认 home 也要命中、不得硬编码作者路径）；Linux 显式 home=null 不造路径（负向）',
      mac.some((p) => p.includes('DevEco-Studio.app/Contents/sdk')) && mac.every((p) => !p.endsWith('.exe'))
      && win.some((p) => p.endsWith('hdc.exe'))
      && pc.includes(path.posix.join('/home/u', 'command-line-tools', 'sdk', 'default', 'openharmony', 'toolchains', 'hdc'))
      && pc.every((p) => !p.startsWith('/storage/Users/'))
      && pcDefaultHome.includes(path.posix.join(HOME, 'command-line-tools', 'sdk', 'default', 'openharmony', 'toolchains', 'hdc'))
      && linuxNoHome.length === 0,
      JSON.stringify({ mac: mac.length, win: win.length, pc: pc.length, linux: linuxNoHome.length }));
  }

  // T27 --device 白名单：合法 id 放行（含 mac 模拟器冒号），shell 元字符拒绝
  {
    const good = ['ohos-local', 'FMR123', '127.0.0.1:5555', 'emulator-5554'];
    const bad = ['ohos-local" & whoami & rem "', 'x&whoami', 'a|b', 'a;b', '../x', 'a b'];
    let rejected = 0;
    let lastErr = '';
    for (const v of bad) {
      try { assertDeviceId(v); } catch (e) { rejected += 1; lastErr = e.message; }
    }
    let okAll = true;
    for (const v of good) {
      try { if (assertDeviceId(v) !== v) okAll = false; } catch { okAll = false; }
    }
    push('T27', '--device 只放行 [A-Za-z0-9._:-]（含 mac 模拟器冒号 id），shell 元字符拒绝（负向）',
      okAll && rejected === bad.length && assertDeviceId(null) === null,
      `ok=${okAll} rejected=${rejected}/${bad.length} ${lastErr}`);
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

/** 从现有 .dart_tool/package_config.json 的 rootUri 推断本机 pub 缓存所用的镜像。
 *  ★ 实测（HarmonyOS PC + oh-flutter）：离线缓存来自 pub.flutter-io.cn，而 pub get
 *    默认走 pub.dev —— `--offline` 找不到任何版本，却仍以退出码 0 结束。
 *    继续跑 flutter test 只会得到「没有 dependency on package:integration_test」，
 *    把"依赖没解析"误报成"探针不可用"。这里按已有缓存目录回填 PUB_HOSTED_URL，
 *    只在环境变量未显式设置时生效，绝不覆盖用户配置。 */
export function inferHostedUrl(packageConfigText) {
  try {
    const j = JSON.parse(String(packageConfigText));
    for (const p of (j.packages || [])) {
      const m = /\/hosted\/([^/\\]+)\//.exec(String(p.rootUri || ''));
      if (m) return 'https://' + m[1];
    }
  } catch { /* 解析失败按"无从推断"处理 */ }
  return null;
}

/** pub get 之后必须能在 package_config 里看到 integration_test —— 这是唯一可信的判据。
 *  该工具链版本求解失败时退出码仍为 0（实测），只信退出码会带着无效依赖去跑测试。 */
export function packageConfigHasPkg(packageConfigText, name) {
  try {
    const j = JSON.parse(String(packageConfigText));
    return (j.packages || []).some((p) => p && p.name === name);
  } catch {
    return false;
  }
}

const SAFE_DEVICE_ID = /^[A-Za-z0-9._:-]+$/;

/**
 * `--device` 会进入 `flutter test -d <id>` 并最终经 Windows 上 flutter.bat 的
 * ComSpec 串；只放行设备 id 的常见字符（含 macOS 模拟器 `127.0.0.1:5555` 的冒号）。
 */
export function assertDeviceId(raw) {
  if (raw == null || raw === '') return null;
  const value = String(raw);
  if (!SAFE_DEVICE_ID.test(value)) throw new Error('--device 含非法字符：' + JSON.stringify(value));
  return value;
}

async function runProbe(args) {
  const projectDir = path.resolve(s(args.project));
  const featPath = path.resolve(s(args.features));
  const outDir = path.resolve(s(args.out));
  let device = assertDeviceId(s(args.device)) || null;
  const requestedDevice = device;
  const manifest = (await readJson(featPath)).value;
  if (!manifest || !Array.isArray(manifest.features) || !manifest.features.length) {
    throw new Error('功能清单无效或为空: ' + featPath);
  }
  if (manifest.features.some((f) => !Array.isArray(f.steps))) {
    throw new Error('功能清单里有 feature 缺 steps —— 这是期望清单，不能直接执行');
  }
  const ids = manifest.features.map((f) => f.id);
  if (ids.some((id) => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
    throw new Error('功能清单里的 ID 必须非空且唯一: ' + featPath);
  }
  const pubspecPath = path.join(projectDir, 'pubspec.yaml');
  const pubspec = await readFile(pubspecPath, 'utf8');
  const importUri = entrypointOf(pubspec, s(args.target) || 'lib/main.dart');
  const probePath = path.join(projectDir, PROBE_REL);
  const fullSource = renderProbe(manifest, importUri);

  // ★ 工具与设备解析必须在跑 flutter 之前完成：
  //   · macOS 用 fvm 时 `flutter` 不在 PATH；只写裸命令会 spawn ENOENT。
  //   · macOS 模拟器的 flutter device id 是 `127.0.0.1:5555`，不是 `ohos-local`。
  //   · hdc 在 macOS 的 DevEco 内置 SDK 里，不在 PATH。
  const flutterRes = await resolveFlutter({ cwd: projectDir });
  const flutterCmd = s(args.flutter) || flutterRes.path || 'flutter';
  const hdcRes = await resolveHdcExec({ projectDir, requested: s(args.hdc) });
  const hdcPath = hdcRes.path;
  const listedTargets = hdcPath
    ? await run(hdcPath, ['list', 'targets'], { cwd: projectDir, timeoutMs: 20_000 })
    : null;
  const hdcTargetOverride = s(args['hdc-target']);
  const hdcTargets = hdcPath
    ? (hdcTargetOverride ? [hdcTargetOverride] : parseHdcTargets((listedTargets?.stdout || '') + (listedTargets?.stderr || '')))
    : [];
  const devicesRun = await run(flutterCmd, ['devices', '--machine'], { cwd: projectDir, timeoutMs: 60_000 });
  const devices = parseFlutterDevices(devicesRun.stdout || '');
  const deviceDecision = chooseFlutterDevice({ requested: requestedDevice, devices, hdcTargets });
  device = deviceDecision.id;
  if (deviceDecision.needsExplicit && !requestedDevice) {
    throw new Error(`检测到多台 OHOS 设备，拒绝自动猜一台：${deviceDecision.candidates.map((d) => d.id).join(', ')}。`
      + '请用 --device <id> 显式指定。');
  }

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
  const pkgCfgRel = path.join('.dart_tool', 'package_config.json');
  const pkgCfgPath = path.join(projectDir, pkgCfgRel);
  const pkgCfgBefore = await readFile(pkgCfgPath, 'utf8').catch(() => '');
  const pubEnv = { ...process.env };
  const hosted = inferHostedUrl(pkgCfgBefore);
  if (!pubEnv.PUB_HOSTED_URL && hosted) pubEnv.PUB_HOSTED_URL = hosted;
  const pub = await run(flutterCmd, ['pub', 'get', '--offline'], { cwd: projectDir, timeoutMs: 300_000, env: pubEnv });
  const pubOut = (pub.stderr || '') + '\n' + (pub.stdout || '');
  const pkgCfgAfter = await readFile(pkgCfgPath, 'utf8').catch(() => '');
  if (!pub.ok || !packageConfigHasPkg(pkgCfgAfter, 'integration_test')) {
    throw new Error('flutter pub get --offline 未解析出 integration_test'
      + (hosted ? '（推断镜像 ' + hosted + '）' : '')
      + '。该工具链在版本求解失败时仍可能返回 0，故以 package_config.json 为准: '
      + pubOut.trim().replace(/\s+/g, ' ').slice(-400));
  }

  // 设备前置（★ 实测必需）：HarmonyOS PC 跑测约 14s 后窗口转后台/息屏 →
  // FlutterAbility onBackground → AppDfr THREAD_BLOCK_6S → E2E 卡死在中途，
  // 进程仍存活所以不会报崩溃。先覆盖息屏时间 + 唤醒，跑完再还原。
  const targets = hdcTargets;
  const preflightPlan = planPreflight({ hdc: hdcPath, targets });
  const preflight = await runPreflight(hdcPath, preflightPlan);
  // 锁屏是"设备状态"不是"应用缺陷"：必须在跑 feature 之前拦下，否则
  // flutter test 的“应用已启动但立即退出”会被记成启动崩溃，归因全错。
  if ((preflight.failed || []).some((f) => f.reason === 'screen-locked')) {
    throw new Error('设备处于锁屏状态（可见 SCBScreenLock，ZOrd>=0）：已自动回车解锁并复核，仍未解锁。'
      + '有密码/安全策略的机器需要人工解锁后重跑；本轮未产生任何 feature 结果，不占分母。'
      + `解锁证据：${JSON.stringify(preflight.unlock ?? null).slice(0, 400)}`);
  }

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
    const r = await run(flutterCmd, ['test', PROBE_REL, '-d', device], {
      cwd: projectDir, timeoutMs: Number(args['timeout-ms'] ?? 1_500_000), env: process.env,
      // 签名材料不完整时 flutter test 会转去 AGC 登录并打开浏览器；不拦会挂满 25 分钟。
      abortOn: /Auto-signing: AGC login required|Opening browser for AGC login/i,
    });
    if (r.aborted) {
      throw new Error(`flutter test 被 AGC 登录交互中止（${r.abortReason}）：先配好 signingConfigs，`
        + '或在 macOS 模拟器上改用 probeBackend=app + --no-codesign（unsigned HAP 实测可安装）');
    }
    const ms = Date.now() - t0;
    last = r;
    const fullText = (r.stdout || '') + '\n' + (r.stderr || '');
    const parsed = parseE2E(fullText);
    const devHint = deviceResolutionHint(fullText);
    unknownStatus = unknownStatus.concat(parsed.unknownStatus);
    const requested = new Set(pending.map((f) => f.id));
    const recorded = parsed.features.filter((f) => requested.has(f.id));
    for (const f of recorded) resultsById.set(f.id, f);
    const done = new Set(recorded.map((f) => f.id));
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
  const preflightRestore = await restorePreflight(hdcPath, preflightPlan);

  // 恢复完整清单源码，保证磁盘上的探针与 provenance 登记的 sha256 一致。
  if (args.apply) await writeFile(probePath, fullSource, 'utf8');

  const features = manifest.features
    .map((f) => {
      const got = resultsById.get(f.id);
      if (!got) return null;
      return { ...got, name: f.name ?? got.name, category: f.category ?? 'ui', ...capabilityFields(f, 'integration') };
    })
    .filter(Boolean);
  const unmeasured = manifest.features.filter((f) => !resultsById.has(f.id)).map((f) => f.id);
  const sum = summarize(features);
  const ok = last?.ok === true && unmeasured.length === 0 && unknownStatus.length === 0;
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
      deviceResolution: deviceDecision,
      tools: {
        flutter: { path: flutterCmd, source: s(args.flutter) ? 'cli' : (flutterRes.source ?? 'default') },
        hdc: { path: hdcPath, source: hdcRes.source, tried: hdcRes.tried },
      },
      ok,
      attempts: attempts.length,
      exitCode: last?.code ?? null,
      unmeasured,
      manifest: featPath,
      generatedSourceSha256: sha256(fullSource),
      applied,
      preflight,
    },
    features,
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'features.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  await writeFile(path.join(outDir, 'e2e-probe.json'), JSON.stringify({
    schema: 'flutter-ohos-expert/e2e-probe@1',
    generatedAt,
    ok,
    command: [flutterCmd, 'test', PROBE_REL, '-d', device],
    tools: {
      flutter: { path: flutterCmd, source: s(args.flutter) ? 'cli' : (flutterRes.source ?? 'default'), candidates: flutterRes.candidates?.map((c) => c.source) ?? [] },
      hdc: { path: hdcPath, source: hdcRes.source, tried: hdcRes.tried },
    },
    device,
    deviceResolution: deviceDecision,
    attempts,
    unmeasured,
    unknownStatus,
    preflight,
    preflightRestore,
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
      preflight,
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
      error: { message: '需要 --project <dir> --features <manifest.json> --out <results>/<id> [--device <flutter-device-id>] [--hdc <hdc>] [--apply] [--flutter <path>]。不传 --device 时按 flutter devices --machine 自动选 OHOS 设备' },
    }, { exitCode: 2 });
    return 2;
  }
  return runProbe(args);
}

if (isCliEntry(import.meta.url)) {
  await main('e2e-probe', cli);
}

export default { parseE2E, summarize, renderProbe, ensureIntegrationTestDep, entrypointOf, parseHdcTargets, parseFlutterDevices, chooseFlutterDevice, hdcCandidates, assertDeviceId };
