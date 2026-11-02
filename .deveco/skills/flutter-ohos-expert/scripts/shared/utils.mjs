#!/usr/bin/env node
/**
 * shared/utils.mjs — 全脚本共用底座
 *
 * 三条不可违背的约束（来自设计方案 §4.2 与 §M0 实现约束）：
 *   1. 不用 shell：一律 spawn(command, argsArray, { shell: false })。
 *      Windows 上 .sh 不可用，且 shell 会引入引号转义与 PATH 展开的平台差异。
 *   2. 一切结论带 evidence：每个判定必须留下可复核的原始证据
 *      （实际执行的命令 / 原始输出片段 / 读到的文件路径与取值），
 *      不允许只给 true/false。
 *   3. 输出结构化 JSON：人读文本无法被下游消费，也无法在验收时逐条复核。
 *
 * 本文件不依赖任何第三方包，Node >= 22 可直接运行。
 */

import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, stat, readdir, access } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────

/** 单条外部命令的默认超时。环境探针里有 DeviceManager 之类会卡住的命令。 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** 全流程唯一事实源文件名，散落各处以常量引用，避免拼写漂移。 */
export const ARTIFACTS = {
  doctor: 'doctor.json',
  projectGraph: 'project-graph.json',
  triage: 'triage.json',
  migrationPlan: 'migration-plan.json',
  nativeSurface: 'native-surface.json',
  apiIndex: 'api-index',
  verification: 'verification-report.json',
  buildLog: 'build-log',
};

/** 平台三元组，与 Node 的 process.platform 对齐，另外区分模拟器需求（见 env-matrix）。 */
export function probePlatform() {
  const platform = process.platform; // darwin | linux | win32
  const arch = process.arch;         // arm64 | x64
  return {
    platform,
    arch,
    isMac: platform === 'darwin',
    isWin: platform === 'win32',
    isLinux: platform === 'linux',
    // 官方：模拟器仅 macOS(arm64) / Windows(x64) 受支持，不支持 macOS x86。
    // ohos-3.22+ 另有硬约束「必须 ARM 模拟器」。两者合并后的可用性结论。
    emulatorSupported:
      (platform === 'darwin' && arch === 'arm64') || (platform === 'win32' && arch === 'x64'),
    emulatorNote:
      platform === 'darwin' && arch === 'x64'
        ? 'macOS x86 不受支持：官方不支持该组合，且 ohos-3.22+ 要求 ARM 模拟器'
        : null,
  };
}

// ─────────────────────────────────────────────────────────────
// 命令执行（不用 shell）
// ─────────────────────────────────────────────────────────────

/**
 * 执行一条外部命令，永不抛异常——失败也返回结构化结果。
 *
 * 返回值里刻意保留 stdout/stderr 的**原始片段**（不是只留 exitCode），
 * 因为 evidence 的价值就在于"验收方能亲眼看到当时的输出"。
 *
 * @param {string} command 可执行文件名或绝对路径
 * @param {string[]} args  参数数组（逐项传，不做字符串拼接，避免转义问题）
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {number} [opts.timeoutMs]
 * @param {Record<string,string>} [opts.env] 增量覆盖，不替换整个 env
 * @param {string} [opts.stdin] 需要喂入标准输入时使用
 * @returns {Promise<{ok:boolean, command:string, argv:string[], code:number|null, signal:string|null,
 *                    stdout:string, stderr:string, durationMs:number, timedOut:boolean,
 *                    spawnError:string|null}>}
 */
export async function run(command, args = [], opts = {}) {
  const {
    cwd = process.cwd(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env = {},
    stdin = null,
  } = opts;

  const argv = [...args];
  const started = Date.now();

  return await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(command, argv, {
      cwd,
      shell: false,                       // ← 硬约束：绝不经过 shell
      env: { ...process.env, ...env },
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* 已退出则忽略 */ }
    }, timeoutMs);

    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });

    if (stdin != null) {
      try { child.stdin?.end(stdin); } catch { /* 管道已关闭 */ }
    }

    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: !spawnError && !timedOut && code === 0,
        command,
        argv,
        code: code ?? null,
        signal: signal ?? null,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
        spawnError: spawnError ?? null,
      });
    };

    child.on('error', (err) => finish(null, null, `${err.code || 'ERROR'}: ${err.message}`));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

/** 取输出前 N 行，用于塞进 evidence 而不让 JSON 膨胀。 */
export function headLines(text, n = 12) {
  if (!text) return '';
  return text.split(/\r?\n/).slice(0, n).join('\n');
}

/** 把命令结果压缩成一条可复核的 evidence。 */
export function evidenceFromRun(result, { maxLines = 12 } = {}) {
  const parts = [`$ ${result.command} ${result.argv.join(' ')}`.trim()];
  parts.push(`exit=${result.code}${result.timedOut ? ' (timeout)' : ''}${result.spawnError ? ` (${result.spawnError})` : ''}`);
  const out = headLines(result.stdout.trim(), maxLines);
  const err = headLines(result.stderr.trim(), maxLines);
  if (out) parts.push(`stdout: ${out}`);
  if (err) parts.push(`stderr: ${err}`);
  return parts.join('\n');
}

// ─────────────────────────────────────────────────────────────
// 文件系统
// ─────────────────────────────────────────────────────────────

export async function exists(p) {
  try { await access(p, FS.F_OK); return true; } catch { return false; }
}

export async function isDir(p) {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

export async function isFile(p) {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

/** 读文件；不存在返回 null 而非抛异常（探针里大量"存在才读"的场景）。 */
export async function readText(p) {
  try { return await readFile(p, 'utf8'); } catch { return null; }
}

/** 读 JSON；解析失败返回 null，并把原因放进第二个返回值供 evidence 使用。 */
export async function readJson(p) {
  const text = await readText(p);
  if (text == null) return { value: null, error: 'ENOENT', path: p };
  try {
    return { value: JSON.parse(text), error: null, path: p };
  } catch (e) {
    return { value: null, error: `PARSE_ERROR: ${e.message}`, path: p };
  }
}

/** 递归列目录（默认不进 node_modules / .git / oh_modules / build）。 */
export async function walk(root, opts = {}) {
  const {
    maxDepth = 12,
    skip = new Set(['node_modules', '.git', 'oh_modules', 'build', '.dart_tool', '.hvigor', '.idea']),
    filter = null,
  } = opts;

  const out = [];
  async function rec(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (skip.has(e.name)) continue;
        await rec(full, depth + 1);
      } else if (e.isFile()) {
        if (!filter || filter(full)) out.push(full);
      }
    }
  }
  await rec(root, 0);
  return out;
}

export async function ensureDir(p) {
  await mkdir(p, { recursive: true });
  return p;
}

export async function writeJson(p, value) {
  await ensureDir(path.dirname(p));
  await writeFile(p, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return p;
}

// ─────────────────────────────────────────────────────────────
// 哈希与归一化
// ─────────────────────────────────────────────────────────────

export function sha1(text) {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

/**
 * 报错归一化 —— 指纹化的第一步（设计 §M4）。
 *
 * 去绝对路径 / 行号 / 随机 hash / 时间戳，否则同一错误在不同机器上永远不同指纹，
 * 指纹库的"第 1 个项目积累、第 10 个项目提速"就不成立。
 */
export function normalizeMessage(text, { cwd = process.cwd() } = {}) {
  if (!text) return '';
  let s = text;
  // 绝对路径 → <path>（先后处理 cwd 与常见根，避免被通用规则吃掉）
  if (cwd) s = s.split(cwd).join('<cwd>');
  s = s.replace(/(?:[A-Za-z]:\\|\/)(?:[\w.@-]+[\\/]){2,}[\w.@-]+/g, '<path>');
  s = s.replace(/\b[0-9a-f]{8,}\b/gi, '<hex>');            // 随机 hash / build id
  s = s.replace(/:\d+:\d+/g, ':<line>:<col>');             // file:line:col
  s = s.replace(/\bline \d+\b/gi, 'line <n>');
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>');
  s = s.replace(/\b\d+ms\b/g, '<n>ms');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** 指纹 = sha1(stage | error_code | normalized_message | file_pattern) */
export function fingerprint({ stage, code, message, filePattern = '' }) {
  return sha1([stage || '', code || '', normalizeMessage(message), filePattern].join('|'));
}

// ─────────────────────────────────────────────────────────────
// 检测项收集器
// ─────────────────────────────────────────────────────────────

/**
 * 九类检测项的容器（设计 §M0）。
 *
 * 每个检测项统一 schema：
 *   { id, cls, title, status: 'pass'|'warn'|'fail'|'skip',
 *     detail, evidence, autofix: {applied, action, ok}|null, critical }
 *
 * `critical: true` 表示该项 fail 会直接卡住阶段闸门，不允许进入下一阶段。
 */
export class ProbeReport {
  constructor(meta = {}) {
    this.meta = {
      schema: 'flutter-ohos-expert/doctor@1',
      generatedAt: new Date().toISOString(),
      platform: probePlatform(),
      ...meta,
    };
    this.checks = [];
  }

  /**
   * 记录一项检测结果。
   * @param {object} check
   */
  add(check) {
    const normalized = {
      id: check.id,
      cls: check.cls,
      title: check.title,
      status: check.status,
      critical: Boolean(check.critical),
      detail: check.detail ?? '',
      evidence: check.evidence ?? '',
      autofix: check.autofix ?? null,
      durationMs: check.durationMs ?? null,
    };
    this.checks.push(normalized);
    return normalized;
  }

  /** 单项失败不中断整轮：包一层 try/catch，异常也变成一条 fail 检测项。 */
  async guarded(id, cls, title, fn, opts = {}) {
    const started = Date.now();
    try {
      const r = await fn();
      return this.add({
        id, cls, title,
        status: r.status ?? 'pass',
        critical: r.critical ?? opts.critical ?? false,
        detail: r.detail ?? '',
        evidence: r.evidence ?? '',
        autofix: r.autofix ?? null,
        durationMs: Date.now() - started,
      });
    } catch (e) {
      return this.add({
        id, cls, title,
        status: 'fail',
        critical: opts.critical ?? false,
        detail: `检测过程抛出异常：${e.message}`,
        evidence: `stack: ${headLines(e.stack || '', 6)}`,
        autofix: null,
        durationMs: Date.now() - started,
      });
    }
  }

  summary() {
    const by = (s) => this.checks.filter((c) => c.status === s).length;
    const failedCritical = this.checks.filter((c) => c.status === 'fail' && c.critical);
    return {
      total: this.checks.length,
      pass: by('pass'),
      warn: by('warn'),
      fail: by('fail'),
      skip: by('skip'),
      criticalFailed: failedCritical.map((c) => c.id),
      // 阶段闸门：任一 critical 项 fail 即不允许进入下一阶段
      gateOpen: failedCritical.length === 0,
    };
  }

  toJSON() {
    return { ...this.meta, summary: this.summary(), checks: this.checks };
  }
}

// ─────────────────────────────────────────────────────────────
// SDK 路径解析（★ 判据：优先级必须真实报告，不能只查存在性）
// ─────────────────────────────────────────────────────────────

/**
 * 按 flutter config → OHOS_HOME → OHOS_SDK_HOME → PATH 反推 的优先级解析 SDK 根。
 *
 * 设计要点（★ 本机补的判据）：官方脚本只查 env 是否设置，不查**哪一层生效**。
 * 环境变量设了但不生效，是本课题最典型的"报了错但看不出原因"场景，
 * 所以这里必须报告"实际命中的是哪一层"，以及被更高优先级覆盖掉的候选值。
 *
 * 注意：`DEVECO_SDK_HOME` 的正确值是 `$TOOL_HOME/sdk`，不是 `.../sdk/default`。
 */
export async function resolveSdkRoot({ cwd = process.cwd(), env = process.env } = {}) {
  const layers = [];
  const push = (layer, rawValue, note = '') => {
    if (!rawValue) { layers.push({ layer, value: null, note: note || 'not set' }); return; }
    // 常见错误：填深一层（sdk/default）。这里显式纠正并记录。
    const corrected = /[\\/]sdk[\\/](default|openharmony|hms)$/.test(rawValue)
      ? path.dirname(rawValue)
      : rawValue;
    layers.push({
      layer,
      value: rawValue,
      corrected: corrected !== rawValue ? corrected : null,
      note: corrected !== rawValue
        ? '疑似填深一层（应为 $TOOL_HOME/sdk，不是 .../sdk/default），已按上层纠正'
        : note,
    });
  };

  // 第 1 层：flutter config --ohos-sdk（权威，但需要 flutter 可用）
  const flutterCfg = await run('flutter', ['config', '--list'], { cwd, timeoutMs: 20_000 });
  let fromConfig = null;
  if (flutterCfg.ok) {
    const m = flutterCfg.stdout.match(/ohos-sdk:\s*(.+)/i) || flutterCfg.stdout.match(/ohos_sdk:\s*(.+)/i);
    if (m && m[1].trim() && !/not set|\(empty\)/i.test(m[1])) fromConfig = m[1].trim();
  }

  push('flutter config --ohos-sdk', fromConfig, flutterCfg.ok ? '' : 'flutter 不可用，跳过该层');
  push('OHOS_HOME', env.OHOS_HOME);
  push('OHOS_SDK_HOME', env.OHOS_SDK_HOME);

  // 第 4 层：PATH 反推 —— 从 hvigorw / ohpm 的位置上溯找 sdk
  let fromPath = null;
  const toolProbeNames = process.platform === 'win32' ? ['hvigorw.bat', 'hvigorw.cmd'] : ['hvigorw'];
  for (const name of toolProbeNames) {
    const r = await run(process.platform === 'win32' ? 'where' : 'which', [name], { timeoutMs: 8_000 });
    if (r.ok && r.stdout.trim()) {
      // <TOOL_HOME>/sdk/default/openharmony/toolchains/hvigorw → 上溯到 <TOOL_HOME>
      let p = path.dirname(r.stdout.trim().split(/\r?\n/)[0]);
      for (let i = 0; i < 6; i += 1) {
        if (await exists(path.join(p, 'sdk'))) { fromPath = path.join(p, 'sdk'); break; }
        const parent = path.dirname(p);
        if (parent === p) break;
        p = parent;
      }
      if (fromPath) break;
    }
  }
  push('PATH 反推（hvigorw 上溯）', fromPath);

  // 选取第一个真实存在的
  let hit = null;
  for (const l of layers) {
    const candidate = l.corrected || l.value;
    if (!candidate) continue;
    if (await isDir(candidate)) { hit = { ...l, resolved: candidate }; break; }
  }

  const overridden = layers
    .filter((l) => {
      const c = l.corrected || l.value;
      return c && hit && c !== hit.resolved;
    })
    .map((l) => ({ layer: l.layer, value: l.corrected || l.value }));

  return {
    resolved: hit?.resolved ?? null,
    hitLayer: hit?.layer ?? null,
    layers,
    overriddenByHigherPriority: overridden,
    // evidence 直接给出"哪层生效、哪些被覆盖"，这是判据可复核的关键
    evidence: layers
      .map((l) => `${l.layer}=${l.corrected ?? l.value ?? '(not set)'}${l.corrected ? ' [已纠正]' : ''}${l.note ? ` (${l.note})` : ''}`)
      .join('\n'),
  };
}

/**
 * 读 `sdk-pkg.json` 取权威的 (version, apiVersion) 组合。
 *
 * ★ 本机补的判据：`compatibleSdkVersion` 不可猜，必须读这个文件。
 * 实测三种猜测值各自的报错（§M4）：低于下限 / API 号对但组合不对 / 读出来的才通过。
 *
 * ── 本机实测到的真实目录布局（与"每 API 一个目录"的直觉不同，必须按实际适配）──
 *
 *   <TOOL_HOME>/sdk/
 *     └── default/                       ← 版本目录名是 default，不是 "26"
 *           ├── sdk-pkg.json             ← 权威版本信息在这里
 *           ├── openharmony/             ← 开源能力（ets/js/native/previewer/toolchains）
 *           └── hms/                     ← HMS 能力
 *
 *   也兼容旧布局 `<sdk>/<apiVersion>/<module>/sdk-pkg.json`（多版本并存时）。
 *
 * ── 关键字段（实测，`default/sdk-pkg.json`）──
 *   { "data": { "apiVersion": "26", "platformVersion": "26.0.0",
 *               "version": "26.0.0.105", "displayName": "HarmonyOS 26.0.0" } }
 *
 *   ⚠️ 两个陷阱：
 *   1. 字段嵌套在 `data` 下，不在顶层。顶层取 `version` 会拿到 `1.0.0`（meta 版本，无意义）。
 *   2. `version` 是 `26.0.0.105`（带构建号），**不能直接塞进 `compatibleSdkVersion`**。
 *      要的是 `platformVersion` = `26.0.0`，组装成 `26.0.0(26)`。
 *
 * @param {string} sdkRoot `$TOOL_HOME/sdk` 这一层
 */
export async function readSdkPkgVersions(sdkRoot) {
  const results = [];
  if (!sdkRoot || !(await isDir(sdkRoot))) {
    return { results, evidence: `SDK 根目录不可用：${sdkRoot ?? '(null)'}` };
  }
  let versionDirs = [];
  try {
    versionDirs = (await readdir(sdkRoot, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name);
  } catch (e) {
    return { results, evidence: `列目录失败：${e.message}` };
  }

  const candidates = [];
  for (const vDir of versionDirs) {
    const base = path.join(sdkRoot, vDir);
    candidates.push({ apiDir: vDir, file: path.join(base, 'sdk-pkg.json') });
    // 旧布局：<sdk>/<api>/<module>/sdk-pkg.json
    try {
      const subs = (await readdir(base, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
      for (const s of subs) {
        candidates.push({ apiDir: vDir, file: path.join(base, s, 'sdk-pkg.json') });
      }
    } catch { /* 无权限或已删除，跳过 */ }
  }

  const seen = new Set();
  for (const { apiDir, file } of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    const { value, error } = await readJson(file);
    if (!value || error) continue;

    // 优先 data 层；无 data 时退回顶层（兼容其它 DevEco 版本）
    const d = value.data ?? value;
    const apiVersion = d.apiVersion ?? d.api ?? null;
    // platformVersion 才是能进 compatibleSdkVersion 的形态；version 带构建号，不能直接用
    const platformVersion = d.platformVersion ?? null;
    const buildVersion = d.version ?? d.sdkVersion ?? null;

    let compatible = null;
    if (apiVersion && platformVersion) compatible = `${platformVersion}(${apiVersion})`;
    else if (apiVersion && buildVersion) {
      // 兜底：把四段版本砍成三段（26.0.0.105 → 26.0.0）
      const trimmed = String(buildVersion).split('.').slice(0, 3).join('.');
      compatible = `${trimmed}(${apiVersion})`;
    }

    results.push({
      path: file,
      apiDir,
      displayName: d.displayName ?? null,
      platformVersion,
      buildVersion,
      apiVersion,
      compatibleSdkVersion: compatible,
      // 该版本目录下是否真的是可用的 SDK（而非残留空壳）
      hasOpenHarmony: await isDir(path.join(path.dirname(file), 'openharmony'))
        || await isDir(path.join(path.dirname(file), 'ets'))
        || await isDir(path.join(path.dirname(file), 'js')),
    });
  }

  // 按 apiVersion 数值升序，便于"最低/最高"判断
  results.sort((a, b) => Number(a.apiVersion ?? 0) - Number(b.apiVersion ?? 0));

  const evidence = results.length
    ? results
      .map((r) => `${r.path}\n  apiVersion=${r.apiVersion} platformVersion=${r.platformVersion} buildVersion=${r.buildVersion}`
        + `\n  ⇒ compatibleSdkVersion="${r.compatibleSdkVersion}"${r.hasOpenHarmony ? '' : ' ⚠️ 该目录下无 openharmony/ets/js'}`
        + `${r.displayName ? `\n  displayName=${r.displayName}` : ''}`)
      .join('\n')
    : `在 ${sdkRoot} 下未找到任何 sdk-pkg.json（已检查 ${versionDirs.length} 个版本目录：${versionDirs.join(', ') || '无'}）`;

  return {
    results,
    evidence,
    // 便利字段：最低 / 最高 API 版本，`compatibleSdkVersion` 应取最低可用版本
    lowest: results[0] ?? null,
    highest: results[results.length - 1] ?? null,
  };
}

// ─────────────────────────────────────────────────────────────
// 工具定位（PATH 之外的自愈：DevEco 内置工具 / fvm 安装的 Flutter）
// ─────────────────────────────────────────────────────────────

/**
 * 定位一个外部工具，按「PATH → DevEco 内置工具目录」两级查找。
 *
 * **为什么必须有第二级**：DevEco Studio 的 `hdc` 装在
 * `<DEVECO>/sdk/default/openharmony/toolchains/hdc`，**不会**自动进 PATH。
 * 只查 PATH 会得到"设备探测不可用"的假警报，而实际工具就在机器上。
 *
 * @param {string} name 工具名（不带扩展名）
 * @param {object} [opts]
 * @param {string} [opts.devecoRoot] DevEco Studio 安装根，默认按平台猜
 * @param {string} [opts.sdkRoot] SDK 根（$TOOL_HOME/sdk），用于找 toolchains
 * @returns {Promise<{path:string|null, source:string, tried:string[]}>}
 */
export async function resolveTool(name, opts = {}) {
  const tried = [];
  const exe = process.platform === 'win32' ? `${name}.exe` : name;

  // 第 1 级：PATH
  const where = await run(process.platform === 'win32' ? 'where' : 'which', [name], { timeoutMs: 6_000 });
  tried.push(`PATH (${process.platform === 'win32' ? 'where' : 'which'} ${name})`);
  if (where.ok && where.stdout.trim()) {
    return { path: where.stdout.trim().split(/\r?\n/)[0], source: 'PATH', tried };
  }

  // 第 2 级：DevEco 内置工具目录
  const devecoRoot = opts.devecoRoot ?? (process.platform === 'darwin'
    ? '/Applications/DevEco-Studio.app/Contents'
    : process.platform === 'win32'
      ? 'C:\\Program Files\\Huawei\\DevEco Studio'
      : `${HOME}/deveco-studio`);

  const sdkRoot = opts.sdkRoot ?? path.join(devecoRoot, 'sdk');
  const candidates = [
    // SDK toolchains：hdc / restool / syscapcheck 等
    path.join(sdkRoot, 'default', 'openharmony', 'toolchains', exe),
    path.join(sdkRoot, 'default', 'hms', 'toolchains', exe),
    // DevEco 自带工具：ohpm / hvigor / node
    path.join(devecoRoot, 'tools', 'ohpm', 'bin', exe),
    path.join(devecoRoot, 'tools', 'hvigor', 'bin', exe),
    path.join(devecoRoot, 'tools', 'node', 'bin', exe),
    path.join(devecoRoot, 'tools', 'hvigorw'),
  ];
  for (const c of candidates) {
    tried.push(c);
    if (await isFile(c)) {
      try { await access(c, FS.X_OK); } catch { /* 不具可执行位也返回，交由调用方判定 */ }
      return { path: c, source: 'deveco-builtin', tried };
    }
  }
  return { path: null, source: 'not-found', tried };
}

/**
 * 定位 Flutter SDK 的 `bin/flutter`。
 *
 * 三级：PATH → fvm 已装版本 → 常见 clone 位置。
 *
 * **为什么必须查 fvm**：用 fvm 管理的机器上，`fvm use` 只改工程配置，
 * 不会把某个版本的 bin 加进 PATH。此时全局 `flutter` 可能根本不存在，
 * 但 SDK 完全可用——只查 PATH 会误判为"没装 Flutter"。
 *
 * **排序不能只按版本号字符串**，有三条优先级（本机实测踩到过）：
 *   1. 正式发布版优先于 dev/preview/beta —— `3.47.9-ohos-dev` 的版本号字符串
 *      比 `3.47.9-ohos-1.0.0` 大（"d" > "1"），纯字典序会错选 dev。
 *   2. `repositoryUrl` 是 HTTPS 的优先于 SSH —— SSH 会让 flutter_tools 依赖解析失败。
 *   3. 工程有 `.fvmrc` 时，其中指定的版本优先（工程自己说了算）。
 *
 * @param {object} [opts]
 * @param {string} [opts.cwd] 用于读取工程级 `.fvmrc`
 * @returns {Promise<{path:string|null, sdkRoot:string|null, source:string, candidates:object[]}>}
 */
export async function resolveFlutter(opts = {}) {
  const { cwd = process.cwd() } = opts;
  const candidates = [];

  // 先读工程级 .fvmrc，拿到它要求的别名/版本（最高优先级）
  let preferred = null;
  const fvmrc = await readJson(path.join(cwd, '.fvmrc'));
  if (fvmrc.value) {
    const spec = fvmrc.value.flutter ?? fvmrc.value.fvm ?? null;
    if (typeof spec === 'string') preferred = spec;
  }

  // 预稳定版标记：这些不是正式发布，优先级最低
  const isPrerelease = (v) => /-(dev|preview|beta|alpha|master|main)\b/i.test(v);

  /** 给候选打分（越大越优先） */
  const score = (c) => {
    let s = 0;
    // ① 工程 .fvmrc 指定
    if (preferred && (c.source.includes(preferred) || c.version === preferred)) s += 1000;
    // ② 正式版 > 预发布版
    if (!isPrerelease(c.version ?? '')) s += 100;
    // ③ HTTPS > SSH > 未知
    if (c.repositoryUrl) {
      s += /^https:\/\//.test(c.repositoryUrl) ? 30 : /^git@|^ssh:/.test(c.repositoryUrl) ? 0 : 15;
    } else {
      s += 10;
    }
    // ④ 已初始化（有 flutter.version.json）> 未初始化
    if (c.setup) s += 50;
    // ⑤ PATH 命中略优先（用户显式配置过）
    if (c.source === 'PATH') s += 40;
    // ⑥ 同条件下版本号大的优先
    return s;
  };

  // 第 1 级：PATH
  const w = await run(process.platform === 'win32' ? 'where' : 'which', ['flutter'], { timeoutMs: 8_000 });
  if (w.ok && w.stdout.trim()) {
    const p = w.stdout.trim().split(/\r?\n/)[0];
    const root = path.dirname(path.dirname(p));
    const meta = await readJson(path.join(root, 'bin', 'cache', 'flutter.version.json'));
    candidates.push({
      path: p,
      source: 'PATH',
      version: meta.value?.frameworkVersion ?? null,
      repositoryUrl: meta.value?.repositoryUrl ?? null,
      setup: meta.value != null,
    });
  }

  // 第 2 级：fvm 已装版本
  const fvmVersions = path.join(HOME, 'fvm', 'versions');
  if (await isDir(fvmVersions)) {
    const forks = (await readdir(fvmVersions, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const fork of forks) {
      const forkDir = path.join(fvmVersions, fork);
      let versions = [];
      try {
        versions = (await readdir(forkDir, { withFileTypes: true }))
          .filter((d) => d.isDirectory())
          .map((d) => d.name);
      } catch { continue; }
      for (const v of versions) {
        const bin = path.join(forkDir, v, 'bin', process.platform === 'win32' ? 'flutter.bat' : 'flutter');
        if (!(await isFile(bin))) continue;
        const meta = await readJson(path.join(forkDir, v, 'bin', 'cache', 'flutter.version.json'));
        candidates.push({
          path: bin,
          source: `fvm:${fork}/${v}`,
          version: meta.value?.frameworkVersion ?? v,
          repositoryUrl: meta.value?.repositoryUrl ?? null,
          setup: meta.value != null,
        });
      }
    }
  }

  // 第 3 级：常见 clone 位置
  for (const p of ['/usr/local/flutter', path.join(HOME, 'flutter'), path.join(HOME, 'dev', 'flutter')]) {
    const bin = path.join(p, 'bin', process.platform === 'win32' ? 'flutter.bat' : 'flutter');
    if (await isFile(bin)) {
      const meta = await readJson(path.join(p, 'bin', 'cache', 'flutter.version.json'));
      candidates.push({
        path: bin,
        source: 'common-path',
        version: meta.value?.frameworkVersion ?? null,
        repositoryUrl: meta.value?.repositoryUrl ?? null,
        setup: meta.value != null,
      });
    }
  }

  // 同分时按版本号降序兜底（用 numeric 比较，不是纯字典序）
  candidates.sort((a, b) => {
    const d = score(b) - score(a);
    if (d !== 0) return d;
    return String(b.version ?? '').localeCompare(String(a.version ?? ''), undefined, { numeric: true });
  });

  const chosen = candidates[0] ?? null;

  return {
    path: chosen?.path ?? null,
    sdkRoot: chosen?.path ? path.dirname(path.dirname(chosen.path)) : null,
    source: chosen?.source ?? 'not-found',
    candidates,
    preferredFromFvmrc: preferred,
  };
}

// ─────────────────────────────────────────────────────────────
// CLI 收尾
// ─────────────────────────────────────────────────────────────

/**
 * 统一的脚本收尾：打印 JSON 到 stdout、可写入文件、按结论决定退出码。
 *
 * 退出码约定：
 *   0 通过  1 有 critical 失败  2 用法错误  3 内部异常
 */
export async function emit(payload, { outPath = null, exitCode = 0 } = {}) {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  if (outPath) {
    await ensureDir(path.dirname(outPath));
    await writeFile(outPath, text, 'utf8');
  }
  process.stdout.write(text);
  process.exitCode = exitCode;
  return text;
}

/** 解析 `--key value` 与 `--flag` 形式的参数，避免引入依赖。 */
export function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else {
      out._.push(a);
    }
  }
  return out;
}

/** 统一的最外层错误兜底，保证任何脚本都不会吐半截堆栈给下游。 */
export async function main(scriptName, fn) {
  try {
    const code = await fn();
    if (typeof code === 'number') process.exitCode = code;
  } catch (e) {
    await emit(
      {
        schema: `flutter-ohos-expert/${scriptName}@1`,
        ok: false,
        error: { message: e.message, stack: headLines(e.stack || '', 20) },
      },
      { exitCode: 3 },
    );
  }
}

export const HOME = os.homedir();

export default {
  ARTIFACTS, DEFAULT_TIMEOUT_MS, HOME,
  probePlatform, run, headLines, evidenceFromRun,
  exists, isDir, isFile, readText, readJson, walk, ensureDir, writeJson,
  sha1, normalizeMessage, fingerprint,
  ProbeReport, resolveSdkRoot, readSdkPkgVersions,
  resolveTool, resolveFlutter,
  emit, parseArgs, main,
};